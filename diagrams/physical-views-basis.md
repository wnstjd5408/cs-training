# Physical 뷰 세 장의 근거와 미확정 사항

기준일은 2026-12-09이다. 세 그림 모두 계획을 그린 것이며, 이날 조회했을 때 서울 리전에 Aurora 자원은 없었다.

| 그림 | 보여 주는 것 | 상태 |
|---|---|---|
| `meg306-pgvector-physical` | 원문은 Supabase에 두고 Aurora에 벡터만 저장하는 1단계 | 설계 v0.3 수락. PR #254는 2026-12-09에 staging에 병합됐고 AWS 적용은 전이다. PR과 같이 writer 하나만 둠 |
| `aws-migration-1-standalone-physical` | Supabase와 Vercel을 AWS로 옮긴 첫 구성. React는 S3와 CloudFront에 두고, FastAPI 태스크, NAT, Aurora는 한 AZ에 하나씩 둠 | 목표안. 이전 착수는 승인되지 않음 |
| `aws-migration-2-ha-physical` | Standalone을 AZ 두 곳으로 늘린 구성 | 목표안. 늘리는 시점은 미정 |

## 1단계 그림의 근거

- VPC, 서브넷, writer, 시크릿, 경보는 PR #254의 `infra/nrag-aurora/main.tf`를 따랐다.
- 질문과 동기화 흐름은 MEG-306의 PRD v0.4와 Aurora 설계 v0.3을 따랐다.
- 앱과 동기화 작업의 IAM 권한은 PR #254에 없다. 동기화 작업과 벡터 검색 코드도 아직 없다.
- AZ 이름은 예시다. Terraform은 사용할 수 있는 첫 두 AZ를 고른다.

## React와 FastAPI를 두는 곳

사용자는 2026-12-09에 두 그림 모두 React를 S3와 CloudFront로 옮기기로 했다.

- **React:** 빌드 결과가 정적 파일이라 비공개 S3 버킷에 두고 CloudFront로 내보낸다. 버킷은 [OAC](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html)로 CloudFront만 읽게 한다.
- **FastAPI:** ECS Fargate에 둔다. 태스크마다 [ENI와 사설 IP](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html)가 생기므로 프라이빗 서브넷 안에 그렸다. 서버는 AWS가 관리해 그리지 않았다.
- **ALB:** Fargate 태스크에는 [대상 유형 `ip`](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/alb.html)를 써야 한다. ALB는 하나이며 AZ마다 노드가 있다.
- **S3 게이트웨이 엔드포인트(제안):** [추가 요금이 없고](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html) S3 트래픽이 NAT를 거치지 않는다. [ECR 이미지 레이어](https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html)도 AWS가 관리하는 S3 버킷에서 받으므로, 엔드포인트 정책을 좁힐 때 이 버킷도 허용해야 한다.
- **옮길 때 할 일:** 화면의 깊은 주소를 `index.html`로 보내는 규칙과 배포 후 캐시 갱신이 필요하다. AI 답변 스트리밍은 CloudFront를 거쳐 시험해야 한다.
- **CloudFront의 API 경로:** `/api/*`는 [캐시를 끄고](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-cache-policies.html) 쿠키, `Origin`, `Idempotency-Key`, 쿼리를 FastAPI까지 전달해야 한다. 최소 TTL이 0보다 크면 CloudFront는 `no-store` 응답도 캐시한다.
- **응답 시간:** CloudFront는 기본으로 [응답을 30초까지 기다린다](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/DownloadDistValuesOrigin.html). 스트리밍하지 않는 AI 요청은 재시도하면 이보다 길어질 수 있어 시간 제한을 함께 정해야 한다.
- MEG-331에서 만든 React용 nginx 이미지는 이 구성에서 쓰지 않는다.

## Standalone에서 HA로 늘리기

사용자는 2026-12-09에 Standalone으로 먼저 해 보고 HA로 늘리기로 했다. 아래 순서는 제안이다.

| 순서 | 추가하는 것 | 이유 | 추가 비용(추정) |
|---|---|---|---|
| 1 | 2b에 Aurora Reader | DB 복구 시간이 보통 10분 이내에서 60초 이내로 줄어든다 | 월 약 73달러 (0.5 ACU) |
| 2 | 2b에 앱 서브넷과 FastAPI 태스크 | 2a가 멈춰도 앱이 남는다 | 태스크 크기가 정해지지 않아 계산하지 않음 |
| 3 | 2b에 NAT와 전용 라우팅 | NAT 하나를 함께 쓰면 2a가 멈출 때 2b 앱도 외부로 나가지 못한다 | 월 약 43달러와 처리량·공인 IP 요금 |

- NAT는 서울에서 시간당 0.059달러, 처리량 GB당 0.059달러다. 2026-12-09에 AWS 가격 API로 조회했다.
- AWS는 AZ마다 NAT를 두고 같은 AZ의 NAT를 쓰도록 권한다. ([NAT 게이트웨이 기본](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-basics.html))
- Standalone에도 AZ 두 곳의 서브넷은 필요하다. [ALB](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/application-load-balancers.html)와 [DB 서브넷 그룹](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/USER_VPC.WorkingWithRDSInstanceinaVPC.html)의 필수 조건이다.

## Reader(standby)를 추가할 때 달라지는 것

- Aurora에서는 다른 AZ의 Reader가 standby 역할을 한다. writer에 장애가 나면 Reader가 writer로 승격한다. ([Aurora 고가용성](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.AuroraHighAvailability.html))
- Data API는 writer에서만 실행된다. 따라서 1단계의 Reader는 장애에 대비할 뿐 검색 처리량을 늘리지 않는다. ([Data API 제한](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/data-api.limitations.html))
- 최소 용량 0.5 ACU로 계산하면 컴퓨트 비용이 월 약 73달러에서 약 146달러로 늘어난다. 추정치다.
- PR #254와 설계 v0.3은 Reader를 두지 않는다. 1단계 그림도 이에 맞췄으므로 PR을 고칠 필요가 없다.

## 목표안에서 사람이 결정할 것

- 운영 AWS 계정과 리전, 이전 순서 (MEG-329)
- 로그인 방식: 사용자는 2026-12-09에 Cognito를 쓰겠다고 했다. 기존 사용자 이전과 계정 발급 방식은 미정이다(MEG-303).
- 원문과 벡터를 같은 Aurora 클러스터에 둘지 여부
- 용어 사전 이미지의 공개 방식과 S3 게이트웨이 엔드포인트 도입 여부
- ALB를 CloudFront에서 온 요청만 받게 하는 방법: [비밀 헤더와 CloudFront 주소 목록, 또는 내부 ALB와 VPC origin](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/restrict-access-to-load-balancer.html)
- 운영 DB의 백업 기간과 복구 목표

FastAPI를 ECS Fargate에, React를 S3와 CloudFront에 두는 구성은 이 그림을 그리며 사용자가 골랐다. 2026-12-09에 MEG-302 댓글로 기록했다.

## 검증

- 겹침 검사: 세 그림 모두 ERROR 0건. 남은 WARN은 렌더링한 이미지로 확인했다.
- 1단계 그림은 초안만 별도 AI 검토를 받아 지적을 반영했다.
- Standalone과 HA 그림은 CloudFront 구성으로 바꾼 뒤 별도 AI 검토를 받았다. 지적 네 건을 고치고 렌더링으로 확인했으며, 이어서 Codex(`gpt-6-astra`)가 고친 그림을 검토했고, 흐름 번호와 범례가 어긋난 곳은 찾지 못했다.
- `.drawio.svg`가 GitHub에서 제대로 보이는지는 확인하지 않았다.

그림을 고칠 때는 `.spec.json`을 수정해 다시 생성한다. `.drawio`를 직접 고치면 명세와 달라진다.

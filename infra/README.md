# infra — AWS 운영 설정

AWS 계정의 비용 경보, 감사 로그, 감사 이벤트 알림을 Terraform으로 관리한다(MEG-99). AI는 코드와 PR을 만들고 `init`·`plan`까지 실행할 수 있다. `apply`와 상태 버킷 생성, 시험 이벤트는 사람이 한다(2026-10-26 결정). `main`에 병합한 뒤의 변경은 GitHub Actions가 plan을 만들고 사람이 승인하면 적용한다("CD로 적용" 절, MEG-100).

공개 저장소라서 계정 ID·이메일·예산 금액·버킷 이름은 커밋하지 않는다. 이 값은 `terraform.tfvars`와 `backend.hcl`에만 둔다. 두 파일은 `.gitignore`에 들어 있다. 상태 파일과 plan 파일에도 이 값이 평문으로 들어가므로 상태 버킷을 읽을 수 있는 사람은 비공개 값도 볼 수 있다.

## 공용 실습 계정 규칙

이 계정은 메가존클라우드가 여러 명에게 함께 준 실습 계정이고, 비용이 실제로 청구된다. `infra/`로 만들거나 바꾸는 리소스는 아래 규칙을 지킨다.

- **Owner 태그:** 모든 리소스에 `Owner = 이메일 @ 앞부분` 태그를 단다. provider의 `default_tags`가 `var.owner` 값으로 자동으로 붙인다. Terraform 밖에서 만든 상태 버킷은 사람이 직접 태그를 단다("처음 한 번" 절).
- **이름 접두사:** 새로 만드는 리소스 이름 앞에 `<owner>-`를 붙여 다른 사람 리소스와 구분한다. 콘솔에서 만들어 가져온 예산·이상 탐지 구독·트레일·로그 버킷은 이름을 바꾸면 새로 만들어지므로 이름을 그대로 두고 Owner 태그로 구분한다.
- **정리:** 수업이 끝나면 직접 만든 리소스를 지운다. 절차와 확인 방법은 "정리(삭제) 방법" 절에 있다.
- **시간 과금 리소스:** 이 폴더의 리소스(예산, 비용 이상 탐지, CloudTrail 관리 이벤트 트레일, S3, SNS, EventBridge, IAM OIDC 공급자·역할)는 시간당 과금이 없다. EC2·NAT 게이트웨이·탄력적 IP·RDS·OpenSearch·SageMaker 엔드포인트처럼 켜 두는 동안 과금되는 리소스를 추가할 때는 쓴 직후 지우는 절차를 함께 적는다. EC2는 중지가 아니라 종료한다. 중지만 하면 EBS 볼륨과 탄력적 IP는 계속 과금된다. 예외로 `nrag-aurora/`의 Aurora 클러스터는 켜 두는 동안 과금된다. 비용과 삭제 절차는 "NRAG Aurora" 절에 있다. `app/`의 ALB·Fargate 태스크·공인 IPv4 주소·호스팅 영역도 켜 두는 동안 과금된다. 삭제 절차는 "정리(삭제) 방법"에 있다.
- **사용 금지:** AWS Marketplace 유료 구독, Support 플랜 변경, Shield Advanced 같은 고비용 구독 서비스는 만들지 않는다. 계획에 들어 있으면 만들기 전에 알린다.
- **정기 점검:** 운영 담당자가 계정을 정기 점검한다. `Owner` 태그가 없거나 오래 쓰지 않은 리소스는 안내 없이 삭제될 수 있다. 보관할 데이터(예: CloudTrail 로그)는 따로 백업한다.

## 관리하는 것

| 파일 | 리소스 | 리전 | 출처 |
|---|---|---|---|
| `budget.tf` | 월 예산 `cs-learning-monthly`와 경보 4개(실제 50·80·100%, 예상 100%), 비용 이상 탐지 모니터 `<owner>-cs-learning-cost-monitor`·구독 `daily-cost-anomaly` | 글로벌 | 콘솔에서 만든 것을 가져옴 |
| `cloudtrail.tf` | 트레일 `cs-learning-audit`, 로그 버킷과 공개 차단·암호화·소유권·정책 | ap-northeast-2 | 콘솔에서 만든 것을 가져옴 |
| `alerts.tf` | SNS 토픽 `<owner>-cs-learning-audit-alerts`·이메일 구독, EventBridge 규칙 `<owner>-cs-learning-…`·대상 | ap-northeast-1(STS), us-east-1(IAM) | 새로 만듦 |
| `github-oidc/` | GitHub OIDC 공급자, IAM 역할 `<owner>-infra-plan`·`<owner>-infra-apply` | 글로벌 | 새로 만듦. CD 전용이며 상태 파일이 따로다. CD가 아니라 사람이 로컬에서 적용한다 |
| `vercel-oidc/` | Vercel OIDC 공급자(team issuer), IAM 역할 `<owner>-vercel-bedrock-prd`·`<owner>-vercel-bedrock-preview`와 Bedrock 호출 정책, NRAG 질의 정책 `nrag-query`(`nrag.tf`) | 글로벌(호출 리전 ap-northeast-1, NRAG는 ap-northeast-2) | 새로 만듦(MEG-119, NRAG는 MEG-306). 상태 파일이 따로이고 사람이 로컬에서 적용한다. "Vercel OIDC 역할"·"NRAG 앱·동기화 권한" 절 참고 |
| `db-backup/` | 백업 버킷 `<owner>-cs-learning-db-backup`(공개 차단·SSE-S3·TLS 강제·버전 관리·수명 주기), IAM 역할 `<owner>-db-backup`과 업로드 정책 | ap-northeast-2(역할은 글로벌) | 새로 만듦(MEG-94). 상태 파일이 따로이고 사람이 로컬에서 적용한다. "DB·이미지 백업" 절 참고 |
| `nrag-aurora/` | VPC `<owner>-nrag-aurora`(사설 서브넷 2개, 이 폴더에서는 규칙을 두지 않는 보안 그룹), Aurora PostgreSQL Serverless v2 클러스터 `<owner>-nrag-aurora`·writer 1대·파라미터 그룹, 시크릿 `<owner>-nrag-{reader,writer}-{stg,prd}`, ACU 경보·SNS 토픽 `<owner>-nrag-aurora-alerts`, 원본 DB 로그인 역할 시크릿 `<owner>-cs-db-{owner,authenticator,backup}-{stg,prd}`, AWS Backup 볼트·계획 `<owner>-nrag-aurora-weekly`와 역할 `<owner>-nrag-aurora-backup` | ap-northeast-2(역할은 글로벌) | 새로 만듦(MEG-306, 원본 DB 준비는 MEG-358). **시간 과금.** 상태 파일이 따로이고 사람이 로컬에서 적용한다. DB 안의 스키마는 `nrag-db/`. "NRAG Aurora" 절 참고 |
| `nrag-sync/` | IAM 역할 `<owner>-nrag-sync-stg`·`<owner>-nrag-sync-prd`(GitHub OIDC)와 동기화 정책 | 글로벌(조회·호출 리전 ap-northeast-2) | 새로 만듦(MEG-306). 상태 파일이 따로이고 사람이 로컬에서 적용한다. "NRAG 앱·동기화 권한" 절 참고 |
| `app/` | `nrag-aurora` VPC 안의 인터넷 게이트웨이·공개 서브넷 4개·보안 그룹 3개(ALB·앱·DB 작업)와 Aurora 5432 규칙 4개, Route 53 호스팅 영역, ACM 인증서, ALB `<owner>-cs-app`, ECR `<owner>-cs-app-<env>-{backend,frontend}`, ECS 클러스터·서비스, 로그 그룹, 시크릿 `<owner>-cs-app-<env>`, IAM 역할 `<owner>-cs-app-<env>-{execution,task,deploy}` | ap-northeast-2(역할은 글로벌) | 새로 만듦(MEG-345). **시간 과금.** 상태 파일이 따로이고 사람이 로컬에서 적용한다. "앱 기반" 절 참고 |
| `db-job/` | 일회성 DB 작업(마이그레이션 적용·복원·대조): ECR·작업 정의 `<owner>-cs-db-job-<env>`, 로그 그룹, IAM 역할 `<owner>-cs-db-job-<env>-execution`, `app/`의 DB 작업 보안 그룹에 더하는 443 아웃바운드 규칙. 데이터를 옮기는 동안에만 만드는 덤프 버킷과 읽기 역할(MEG-370, 기본 꺼짐) | ap-northeast-2(역할은 글로벌) | 새로 만듦(MEG-363). 상태 파일이 따로이고 사람이 로컬에서 적용한다. "일회성 DB 작업" 절 참고 |
| `app-images/` | 이미지 버킷 `<owner>-cs-learning-{note,glossary}-images-<env>`(공개 차단·SSE-S3·TLS 강제·버전 관리·14일 보관), `app/` 태스크 역할에 붙이는 이미지 권한 정책 `app-images` | ap-northeast-2(정책은 글로벌) | 새로 만듦(MEG-349). 상태 파일이 따로이고 사람이 로컬에서 적용한다. "앱 이미지 버킷" 절 참고 |
| `app-auth/` | Cognito 사용자 풀 `<owner>-cs-app-<env>`(Essentials, 자체 가입 끔, 삭제 보호), 앱 클라이언트 `<owner>-cs-app-<env>-backend`(비밀 없음), `app/` 태스크 역할에 붙이는 Cognito 권한 정책 `app-auth`, 계정 가져오기 로그 그룹과 역할 `<owner>-cs-app-<env>-user-import` | ap-northeast-2(역할과 정책은 글로벌) | 새로 만듦(MEG-354, 가져오기는 MEG-361). 상태 파일이 따로이고 사람이 로컬에서 적용한다. "앱 인증 사용자 풀" 절 참고 |
| `app-postgrest/` | PostgREST 이미지 저장소 ECR `<owner>-cs-app-<env>-postgrest`, `app/` 실행 역할에 붙이는 이미지·DB 비밀번호 읽기 정책 `app-postgrest` | ap-northeast-2(정책은 글로벌) | 새로 만듦(MEG-364). 상태 파일이 따로이고 사람이 로컬에서 적용한다. "PostgREST 컨테이너" 절 참고 |

`imports.tf`의 `import` 블록이 콘솔 리소스를 상태로 가져온다. 가져온 리소스는 `plan`에서 변경·삭제가 0건이어야 한다.

알림 규칙은 2개다.

- OIDC 역할 전환 실패: `sts:AssumeRoleWithWebIdentity` 중 `errorCode`가 있는 이벤트. 백엔드가 STS를 부르는 리전(`sts_event_region`, 기본 ap-northeast-1)에 기록된다.
- 서비스 전용 자격증명 생성: `iam:CreateServiceSpecificCredential`. IAM은 us-east-1에만 기록된다.

EventBridge 규칙은 같은 리전의 SNS 토픽에만 보낼 수 있어서 리전마다 토픽과 이메일 구독을 하나씩 둔다. 확인 메일도 2통 온다. STS 호출은 읽기 전용 관리 이벤트라서 규칙 상태를 `ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS`로 둔다. 이 상태는 콘솔에서 고를 수 없다.

## 처음 한 번: 상태 버킷 만들기 (사람)

상태 파일 전용 S3 버킷을 만든다. 이름은 전역에서 겹치지 않아야 하므로 owner 접두사와 계정 ID를 붙인다(예: `<owner>-cs-learning-tfstate-<계정 ID>`). 이 버킷은 Terraform 밖에서 만들므로 Owner 태그도 직접 단다. PowerShell 기준이다.

```powershell
$b = "<상태 버킷 이름>"
$o = "<owner>"
aws s3api create-bucket --bucket $b --region ap-northeast-2 --create-bucket-configuration LocationConstraint=ap-northeast-2
aws s3api put-bucket-versioning --bucket $b --versioning-configuration Status=Enabled
aws s3api put-public-access-block --bucket $b --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-tagging --bucket $b --tagging "TagSet=[{Key=Owner,Value=$o}]"
```

새 버킷은 기본으로 SSE-S3 암호화가 켜진다. 네 설정을 확인한다.

```powershell
aws s3api get-bucket-versioning --bucket $b      # Status: Enabled
aws s3api get-public-access-block --bucket $b    # 네 항목 모두 true
aws s3api get-bucket-encryption --bucket $b      # SSEAlgorithm: AES256
aws s3api get-bucket-tagging --bucket $b         # Owner 태그
```

잠금은 S3 잠금 파일(`use_lockfile`)을 쓰므로 DynamoDB 테이블은 만들지 않는다.

## 적용 순서

1. 설정 파일 두 개를 복사하고 실제 값을 채운다.
   ```powershell
   cd infra
   Copy-Item backend.hcl.example backend.hcl
   Copy-Item terraform.tfvars.example terraform.tfvars
   ```
   `owner`에는 이메일 @ 앞부분을 적는다. 모니터·구독 ID는 ARN의 마지막 UUID다.
2. 초기화한다.
   ```powershell
   terraform init -backend-config=backend.hcl
   ```
3. 계획을 만든다.
   ```powershell
   terraform plan -out=plan.tfplan
   ```
   처음에는 `Plan: 9 to import, 10 to add, 2 to change, 0 to destroy.`가 나와야 한다. 바뀌는 2건은 예산과 비용 이상 탐지 구독이다. 이메일·금액 변수가 `sensitive`라서 가져온 값에 가림 표시가 붙는 것뿐이며 실제 값은 같다(`limit_amount`에 "The value is unchanged"가 보인다). 2026-10-26 `sensitive`를 잠시 끄고 돌린 plan은 `0 to change`였다. 이 2건 말고 가져오는 리소스에 `~`(변경)나 `-`(삭제)가 보이면 적용하지 말고 해당 부분 출력을 이슈에 남긴다. 출력을 옮길 때는 계정 ID, 이메일, 로그 버킷 이름을 가린다. ARN에도 계정 ID가 들어 있다. 코드를 고친 뒤 다시 `plan`한다.

   plan 파일(`plan.tfplan`)에는 이메일·금액·계정 ID가 평문으로 들어간다. `.gitignore`가 막지만 적용 뒤에는 지운다.
4. 적용한다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
5. 받은편지함에서 `AWS Notification - Subscription Confirmation` 메일 2통의 확인 링크를 누른다.
6. 다시 `terraform plan`을 실행해 `No changes.`인지 확인한다.

## 시험 이벤트

적용과 구독 확인이 끝난 뒤 실행한다. 메일은 보통 몇 분 안에 오지만 늦을 수 있다. 15분이 지나도 안 오면 해당 리전의 CloudTrail 이벤트 기록에서 이벤트가 기록됐는지부터 본다.

**1. OIDC 역할 전환 실패 (ap-northeast-1)**

형식이 틀린 토큰으로는 시험할 수 없다. 2026-10-26 `--web-identity-token invalid`로 호출하면 `InvalidIdentityToken`("not a valid JWT")이 났지만, 이틀 뒤까지 CloudTrail 기록이 없었고 규칙도 반응하지 않았다. 토큰 형식부터 틀린 요청은 CloudTrail에 남지 않는 것으로 보인다.

이 규칙은 OIDC 공급자와 역할이 있는 상태에서 실제 토큰이 거부될 때(예: 2026-10-22에 기록된 `AccessDenied`) 반응한다. 지금 계정에는 OIDC 역할이 없어서 이 시험은 역할을 다시 만들 때 한다. 그 전에는 규칙 상태(`ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS`)와 구독 확인, 아래 2번 시험으로 SNS 전달 경로를 확인한다(2026-10-28 결정).

**2. 서비스 전용 자격증명 생성 후 삭제 (us-east-1)**

권한 없는 임시 사용자(owner 접두사와 Owner 태그를 붙인다)에 1일짜리 키를 만들고 바로 지운다. `--query`로 ID만 받아서 키 값은 화면에 나오지 않는다. 그래도 Claude Code의 `!` 대신 별도 PowerShell 창에서 실행한다.

PowerShell은 명령이 실패해도 다음 줄로 넘어가므로 아래 블록은 실패하면 바로 멈춘다. `--tags` 값은 따옴표로 감싼다. 감싸지 않으면 PowerShell이 쉼표를 배열 구분자로 읽어 `ValidationError`가 난다.

```powershell
$o = "<owner>"; $u = "$o-meg99-alert-test"
& {
  aws iam create-user --user-name $u --tags "Key=Owner,Value=$o" | Out-Null
  if ($LASTEXITCODE) { "실패: 사용자 생성"; return }
  $id = aws iam create-service-specific-credential --user-name $u --service-name bedrock.amazonaws.com --credential-age-days 1 --query ServiceSpecificCredential.ServiceSpecificCredentialId --output text
  if ($LASTEXITCODE -or -not $id) { "실패: 키 생성 — 사용자만 지움"; aws iam delete-user --user-name $u; return }
  aws iam delete-service-specific-credential --user-name $u --service-specific-credential-id $id
  if ($LASTEXITCODE) { "실패: 키 삭제 — 아래 명령으로 정리"; return }
  aws iam delete-user --user-name $u
  if ($LASTEXITCODE) { "실패: 사용자 삭제 — 아래 명령으로 정리"; return }
  "정리 완료"
}
aws iam get-user --user-name $u   # NoSuchEntity 오류가 나야 정리된 것이다
```

이 규칙은 키 생성이 실패한 시도(예: 없는 사용자)에도 알림을 보낸다.

중간에 실패했으면 아래로 남은 키를 찾아 지운 뒤 사용자를 지운다.

```powershell
aws iam list-service-specific-credentials --user-name $u --query "ServiceSpecificCredentials[].ServiceSpecificCredentialId" --output text
```

메일 수신 시각을 이슈에 남긴다.

## 되돌리기

- **알림만 끄기:** `alerts.tf`를 지우고 `plan`→`apply`한다. 토픽·구독·규칙 10개가 삭제된다.
- **가져오기 PR(MEG-99)은 revert하지 않는다.** revert하면 가져온 예산·트레일·버킷 설정이 삭제 대상이 된다. 가져온 리소스는 아래 `removed` 블록으로만 관리에서 뺀다.
- **이후 변경 되돌리기:** 가져오기 이후의 변경 PR은 revert한 뒤 `plan`으로 차이를 확인하고 `apply`한다. `plan`에 가져온 리소스의 삭제가 보이면 적용하지 않는다.
- **가져온 리소스를 Terraform 관리에서 빼기:** 리소스 블록을 지우고 아래 블록을 넣어 `apply`한다. AWS에서는 지워지지 않는다.
  ```hcl
  removed {
    from = aws_cloudtrail.audit
    lifecycle {
      destroy = false
    }
  }
  ```
- 수업 중에는 `terraform destroy`를 쓰지 않는다. 로그 버킷은 `prevent_destroy`로 막아 두었다. 수업이 끝난 뒤의 삭제는 아래 "정리(삭제) 방법"을 따른다.

## CD로 적용 (MEG-100)

`infra/` 변경을 `main`에 병합하면 `.github/workflows/infra-cd.yml`이 plan을 만들고, 사람이 승인한 뒤에 같은 plan을 적용한다. 로컬 AWS 자격증명이 없어도 `infra/`를 바꿀 수 있다. 첫 적용과 `infra/github-oidc/`·`infra/vercel-oidc/` 변경은 CD 대상이 아니고 사람이 로컬에서 한다.

**흐름**

1. `infra/*.tf`나 `infra/.terraform.lock.hcl`을 바꾼 PR이 `main`에 병합된다. README·예시 파일만 바꾼 병합과 하위 폴더(`infra/github-oidc/`, `infra/vercel-oidc/`)는 실행하지 않는다. 수동 실행(`workflow_dispatch`)도 된다. PR 단계에서는 plan이 돌지 않는다. PR 검토 때는 로컬 `plan`을 쓴다.
2. **Plan** job(Environment `infra-plan`)이 OIDC로 읽기 전용 역할 `<owner>-infra-plan`을 맡아 `plan`을 만든다. 로그에는 `Plan: …` 줄과 바뀌는 리소스 주소·동작 목록만 남는다. 바뀔 것이 없으면 여기서 끝난다.
3. plan 파일을 상태 버킷의 `plans/<실행 번호>.tfplan`에 올린다. 공개 저장소의 Actions 아티팩트는 쓰지 않는다.
4. **Apply** job(Environment `infra-apply`)은 필수 승인자가 승인하기 전에는 시작하지 않는다. 승인하면 역할 `<owner>-infra-apply`를 맡아 올린 plan 파일만 적용하고 파일을 지운다. 그 사이 상태가 바뀌었으면 Terraform이 적용을 거부한다.
5. 같은 시각에 실행은 하나만 돈다(`concurrency`).

**처음 한 번 (사람)**

1. **plan 파일 만료 규칙:** 상태 버킷은 버전 관리가 켜져 있어 지워도 이전 버전이 남는다. `plans/` 아래만 하루 뒤 지우는 규칙을 건다. 승인을 거절해 남은 plan 파일도 이 규칙으로 사라진다. 이 명령은 버킷의 기존 수명 주기 규칙을 덮어쓴다(새 버킷에는 규칙이 없다).
   ```powershell
   $b = "<상태 버킷 이름>"
   '{"Rules":[{"ID":"expire-plans","Status":"Enabled","Filter":{"Prefix":"plans/"},"Expiration":{"Days":1},"NoncurrentVersionExpiration":{"NoncurrentDays":1}}]}' | Set-Content -Encoding ascii lifecycle.json
   aws s3api put-bucket-lifecycle-configuration --bucket $b --lifecycle-configuration file://lifecycle.json
   Remove-Item lifecycle.json
   aws s3api get-bucket-lifecycle-configuration --bucket $b   # expire-plans 규칙이 보여야 한다
   ```
2. **역할 만들기:** `infra/github-oidc/`에서 사람이 로컬에서 적용한다. `owner`·버킷 이름은 `infra/`와 같은 값을 쓴다. OIDC 공급자는 계정에 하나만 만들 수 있다. 이미 있으면 `apply`가 `EntityAlreadyExists`로 실패하므로 먼저 `aws iam list-open-id-connect-providers`로 확인한다(2026-10-28 이 계정에는 없었다).
   ```powershell
   cd infra\github-oidc
   Copy-Item terraform.tfvars.example terraform.tfvars   # 값을 채운다
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform output
   ```
   `plan`은 `Plan: 5 to add, 0 to change, 0 to destroy.`가 나와야 한다(공급자 1, 역할 2, 역할 정책 2). 출력된 역할 ARN 두 개를 다음 단계에서 쓴다. ARN에는 계정 ID가 있으므로 이슈나 PR에 옮기지 않는다.
3. **GitHub Environment 만들기:** 저장소 Settings → Environments에서 두 개를 만든다.
   - `infra-plan`: Deployment branches and tags를 **Selected branches and tags**로 하고 `main`만 넣는다.
   - `infra-apply`: 같은 배포 브랜치 규칙에 **Required reviewers**로 승인자를 넣는다. 승인자가 병합한 사람과 같아서 "Prevent self-review"는 끈다. 승인은 여전히 별도 클릭이다.
   - 이 브랜치 규칙이 `main` 밖의 브랜치가 두 역할을 맡지 못하게 하는 장치다. 역할 신뢰 정책은 저장소와 Environment 이름만 보고 브랜치는 보지 않는다.
   - 신뢰 정책의 `sub`는 이 저장소의 불변 형식(`repo:<owner>@<소유자 ID>/<name>@<저장소 ID>:environment:<이름>`)이다. 이름만 쓴 `repo:<owner>/<name>:environment:…`로는 역할 전환이 거부된다(`Not authorized to perform sts:AssumeRoleWithWebIdentity`). 값은 `gh api repos/<owner>/<name>/actions/oidc/customization/sub`의 `sub_claim_prefix`에서 확인하고, `variables.tf`의 `github_subject_repository`에 있다. 저장소를 다른 소유자로 넘기거나 새로 만들면 ID가 바뀌므로 이 값을 고쳐 다시 적용한다.
4. **비밀값 넣기:** 저장소 비밀값이 아니라 각 Environment의 Secrets에 넣는다. 저장소 비밀값은 `main` 밖의 브랜치 워크플로도 읽을 수 있다.

   | Environment | 이름 | 값 |
   |---|---|---|
   | `infra-plan` | `AWS_ROLE_ARN` | `terraform output`의 `plan_role_arn` |
   | `infra-plan` | `TF_STATE_BUCKET` | 상태 버킷 이름 |
   | `infra-plan` | `TF_VARS_JSON` | 아래 한 줄 JSON |
   | `infra-apply` | `AWS_ROLE_ARN` | `terraform output`의 `apply_role_arn` |
   | `infra-apply` | `TF_STATE_BUCKET` | 상태 버킷 이름 |

   `TF_VARS_JSON`은 `infra/terraform.tfvars`의 변수를 한 줄 JSON으로 합친 값이다. 값마다 비밀값으로 두면 예산 같은 짧은 숫자가 로그의 다른 숫자까지 `***`로 가린다. 아래 명령이 클립보드에 복사하므로 그대로 붙여 넣는다.
   ```powershell
   @{
     owner                   = "<owner>"
     alert_email             = "<알림 이메일>"
     monthly_budget_usd      = "<월 예산>"
     cloudtrail_bucket_name  = "<로그 버킷 이름>"
     anomaly_monitor_id      = "<모니터 UUID>"
     anomaly_subscription_id = "<구독 UUID>"
   } | ConvertTo-Json -Compress | Set-Clipboard
   ```
   `infra/`에 변수를 추가하면 이 JSON에도 키를 추가해야 plan이 돈다. `budget_start`·`home_region`·`sts_event_region`은 기본값을 쓰면 넣지 않는다.

**승인하는 법**

1. 저장소 Actions 탭에서 `Infra CD` 실행을 연다. Plan job 로그의 `Plan: …` 줄과 "승인할 변경" 목록을 병합한 PR과 비교한다. 목록에는 `create`, `update`, `delete`, `import+no-op` 같은 동작과 리소스 주소만 있다. 값은 없다. 값 변경은 PR diff로 확인한다.
2. `delete`가 있거나 PR에 없는 리소스가 보이면 승인하지 않고 거절한다.
3. 이상이 없으면 **Review deployments**에서 `infra-apply`를 승인한다.
4. Apply job 로그의 `Apply complete!` 줄을 확인한다. 이어서 로컬 또는 다음 CD 실행의 `plan`이 `No changes.`인지 본다.

**실패했을 때**

- **plan·init·apply가 실패:** 공개 로그라서 Terraform 출력을 남기지 않는다. 종료 코드만 보인다. 같은 커밋을 로컬에서 `plan`해 원인을 본다.
- **plan 단계가 인증 뒤에 실패:** 공개 로그에는 출력이 없어서 어떤 호출이 거부됐는지 보이지 않는다. 읽기 호출은 CloudTrail 이벤트 기록에 남으므로 실행 시각 전후로 `GitHubActions` 세션의 거부 기록을 찾는다. 서울(`ap-northeast-2`), 도쿄(`ap-northeast-1`), 버지니아(`us-east-1`)를 모두 본다.
  ```powershell
  aws cloudtrail lookup-events --region us-east-1 --lookup-attributes AttributeKey=Username,AttributeValue=GitHubActions --start-time <UTC 시작 시각> --query "Events[].CloudTrailEvent" --output text
  ```
  결과 중 `errorCode`가 `AccessDenied`인 이벤트의 `errorMessage`에 거부된 동작과 리소스가 있다. 이벤트가 도착하는 데 몇 분 걸릴 수 있다. 2026-10-28 첫 실행은 `sns:GetSubscriptionAttributes`(SNS는 구독이 아니라 토픽 ARN으로 검사한다)와 `s3:ListTagsForResource`(로그 버킷 태그)가 빠져 있었다. 이 방법으로 찾았다. 권한을 더한 뒤 사람이 `infra/github-oidc`를 다시 적용한다.
- **apply가 `AccessDenied`:** `infra/`에 새 리소스 종류를 추가했는데 apply 역할이 모르는 것이다. `infra/github-oidc/main.tf`의 정책에 권한을 더하는 PR을 올리고, 병합 뒤 사람이 로컬에서 `infra/github-oidc`를 적용한다. 의도적으로 뺀 권한(트레일·로그 버킷·로그 버킷 정책 삭제, IAM 쓰기)이 필요한 plan은 로컬에서 직접 적용한다.
- **apply가 중간에 실패:** 일부 리소스는 이미 바뀌었을 수 있다. 상태를 믿고 로컬에서 `plan`해 차이를 본 뒤 다시 `main`에 고치는 PR을 올리거나 로컬에서 적용한다. 상태 파일은 apply가 실패해도 쓴 곳까지 기록된다.
- **승인을 거절했거나 시간이 지났다:** plan 파일은 하루 안에 만료 규칙으로 사라진다. 다시 적용하려면 Actions에서 `Infra CD`를 `main`에서 수동 실행하거나 실행을 다시 돌린다. 오래된 plan은 상태가 바뀌었으면 적용되지 않는다.

**되돌리기**

- 변경을 되돌리려면 변경 PR을 revert하는 PR을 올려 병합하고 CD 승인을 거친다. 가져온 리소스를 삭제하는 revert는 위 "되돌리기" 절의 주의를 따른다.
- CD를 끄려면 `.github/workflows/infra-cd.yml`을 지우는 PR을 올린다. AWS 쪽 역할은 "정리(삭제) 방법"의 10단계에서 지운다. 비상 때는 `infra-apply` Environment를 지우거나 역할 정책을 비워도 apply가 멈춘다.

**알아 둘 것**

- 로그에는 리소스 주소가 나온다. `for_each` 키나 이름에 이메일·계정 ID 같은 비공개 값을 넣지 않는다.
- plan 파일에는 변수 값이 평문으로 들어 있다. 파일은 비공개·암호화된 상태 버킷에만 있고 하루 안에 지워진다. 그동안은 상태 버킷을 읽을 수 있는 사람이 볼 수 있다. plan 역할은 `plans/`에 쓰기만 하고 읽지 못한다. apply 역할만 읽는다.
- Environment 비밀값은 저장소 관리자가 덮어쓸 수 있다. 비밀값을 바꾼 이력은 GitHub 감사 기록에 남는다.
- OIDC 역할 전환이 거부되면 `infra/alerts.tf`의 STS 알림 규칙이 반응한다. 워크플로는 이 규칙이 보는 리전(`ap-northeast-1`)으로 역할을 요청한다.
- IAM 역할의 `description`에는 한글을 쓰지 못한다(ASCII·Latin-1만). 한글이 있으면 `plan`·`validate`는 통과하고 `apply`의 `CreateRole`에서 `ValidationError`가 난다(2026-10-28 MEG-100 첫 `apply`에서 겪음). 중간에 실패한 `apply`는 이미 만든 리소스(OIDC 공급자)를 상태에 남기므로 코드를 고친 뒤 `plan`을 다시 만들어 적용한다.

## Vercel OIDC 역할 (MEG-119)

Vercel 배포의 FastAPI가 장기 키 없이 Bedrock을 부를 때 맡는 역할이다. 백엔드는 요청 헤더의 Vercel OIDC 토큰을 STS(`ap-northeast-1`)에 넘겨 임시 자격증명을 받는다(`backend/app/bedrock.py`, `docs/ai-credentials.md`). 운영 결정과 검증은 MEG-118에서 추적한다.

![Vercel OIDC로 Bedrock을 호출하는 구성: FastAPI → STS → OIDC 공급자·역할 → Bedrock](vercel-oidc/architecture.drawio.svg)

그림의 원본은 `vercel-oidc/architecture.spec.json`이다. `~/.claude/skills/aws-k8s-architecture-diagram`의 생성기(`build_diagram.js`)로 `.drawio`를 만들고 draw.io CLI로 `.drawio.svg`를 내보낸다. `.drawio.svg`를 draw.io에서 직접 고치면 명세와 어긋나므로 명세를 고쳐 다시 만든다.

**구성**

- 공급자: Vercel 프로젝트가 team issuer 모드라서 URL은 `https://oidc.vercel.com/<team>`, audience는 기본값 `https://vercel.com/<team>`이다. 프로젝트 설정에서 issuer 모드를 바꾸면 공급자 URL도 바뀌어 역할 전환이 거부된다.
- 역할 2개: 신뢰 정책이 `aud`와 `sub`(`owner:<team>:project:<project>:environment:<env>`)를 `StringEquals`로 고정한다. `prd`는 `production`, `preview`는 `preview` 토큰만 받는다. Preview 토큰으로 운영 역할을 맡을 수 없다.
- 권한: 두 역할 모두 글로벌 추론 프로필 `global.<모델>`의 `bedrock:InvokeModel`만 있다. 추론 프로필·호출 리전 기반 모델·글로벌 기반 모델 3문장이며, 모델 문장은 이 추론 프로필을 거칠 때만 허용한다(AWS 문서 "Global cross-Region inference"의 IAM 예시와 같은 구조).
- **한계:** Vercel 토큰 `sub`에는 브랜치가 없다. 그래서 Preview 역할은 `staging`뿐 아니라 PR 미리보기 배포도 맡을 수 있다. 빌드 단계에도 토큰이 나오므로 PR이 바꾼 빌드 스크립트·의존성 설치 스크립트도 포함된다.
  - 장치 1: `AWS_ROLE_ARN`을 Preview의 Git Branch `staging` 범위에만 넣는다. Vercel 프로젝트의 Git Fork Protection이 켜져 있어 외부 fork PR은 사람 승인 전에 배포되지 않는다(2026-10-29 확인).
  - 장치 2: 백엔드가 `staging` 밖의 Preview에서는 STS 호출 전에 거부한다(MEG-120, `backend/app/bedrock.py`의 `ai_allowed_in_environment`, `docs/ai-credentials.md` "배포 환경 제한" 절).
  - 남는 위험: 팀원·AI가 올린 PR의 코드가 역할 ARN을 직접 넣어 STS를 부르는 경우는 막지 못한다. 2026-10-29에 수용했다(MEG-118). 비용 피해는 `budget.tf`의 월 예산 경보로 알 수 있다.
- 팀 슬러그에는 개인 식별 정보가 들어 있을 수 있어 `terraform.tfvars`로만 넘긴다. `for_each` 키와 리소스 이름에도 넣지 않는다.
- IAM 조건은 팀·프로젝트의 불변 ID가 아니라 슬러그와 이름을 본다. Vercel 팀이나 프로젝트 이름을 바꾸면 역할 전환이 거부되고, 풀린 옛 슬러그를 다른 팀이 가져갈 수도 있다. 이름을 바꿨으면 이 폴더를 `destroy`한 뒤 새 값으로 다시 적용한다.
- 모델·리전은 백엔드와 짝이다. `bedrock_model_id`에 `global.`을 붙인 값이 백엔드 `BEDROCK_MODEL_ID`, `bedrock_region`이 `BEDROCK_REGION`·`infra/`의 `sts_event_region`과 같아야 한다. 한쪽만 바꾸면 `AccessDeniedException`이 난다. 스트리밍 호출을 쓰게 되면 `bedrock:InvokeModelWithResponseStream`을 더해야 한다.

**적용 순서 (사람, 로컬)**

`infra/*`만 보는 Infra CD는 이 폴더를 실행하지 않고, apply 역할에는 IAM 쓰기 권한도 없다.

1. Vercel 공급자가 이미 있는지 확인한다. `oidc.vercel.com/<team>`이 있으면 `apply`가 `EntityAlreadyExists`로 실패한다(2026-10-29 이 계정에는 없었다).
   ```powershell
   aws iam list-open-id-connect-providers
   ```
2. 설정 파일을 복사해 값을 채우고 계획을 만든다. `owner`는 `infra/`와 같은 값, 상태 버킷은 `infra/backend.hcl`을 그대로 쓴다.
   ```powershell
   cd infra\vercel-oidc
   Copy-Item terraform.tfvars.example terraform.tfvars   # 값을 채운다
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 5 to add, 0 to change, 0 to destroy.`가 나와야 한다(공급자 1, 역할 2, 역할 정책 2). 이 개수는 `nrag_enabled = false`일 때다. 기본값 `true`면 NRAG 질의 정책 2개가 더해져 7개가 되고, `nrag-aurora/`의 클러스터·시크릿이 있어야 plan이 된다("NRAG 앱·동기화 권한" 절). 처음 만들 때 Aurora가 아직 없으면 `terraform.tfvars`에 `nrag_enabled = false`를 넣는다.
3. 적용하고 역할 ARN을 확인한다. ARN에는 계정 ID가 있으므로 이슈나 PR에 옮기지 않는다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform output role_arns
   ```
4. Vercel 환경변수 `AWS_ROLE_ARN`에 넣는다. `prd`는 Production, `preview`는 Preview의 Git Branch `staging`에만 넣는다. Preview 공통값으로 넣지 않는다. `AI_AUTH_MODE`는 `oidc`로 두고, 환경변수를 바꾼 뒤에는 각 환경을 다시 배포한다.

**확인과 되돌리기**

- 적용 뒤 `terraform plan`이 `No changes.`여야 한다.
- 실제 호출 확인과 STS 실패 알림 시험은 MEG-118에서 한다. 알림 규칙(`alerts.tf`)은 역할을 구분하지 않으므로 메일은 CloudTrail 이벤트 ID·시각·대상 역할과 대조한다.
- 되돌리려면 Vercel의 `AWS_ROLE_ARN`을 지운 뒤 이 폴더에서 `terraform destroy`한다("정리(삭제) 방법" 5단계). `AI_AUTH_MODE` 기본값이 `oidc`라서 그 뒤의 AI 호출은 설정 오류로 실패한다. AI 기능이 이미 배포돼 있으면 먼저 `docs/ai-credentials.md`의 대체 경로(`api_key`)로 바꾸거나 AI 기능을 끈다.

## DB·이미지 백업 (MEG-94)

GitHub Actions `DB Backup`(`.github/workflows/db-backup.yml`)이 매주 월요일 03:00 KST에 운영 Supabase DB를 덤프해 이 버킷에 올린다. 2026-10-30 Q6 결정은 주 1회 자동 실행, 사전 대량 수정 전 수동 1회, RPO 7일, 최근 8개 보관이다.

**구성**

- 버킷 `<owner>-cs-learning-db-backup`(ap-northeast-2): 공개 차단, 기본 암호화 SSE-S3, TLS가 아닌 요청 거부, 버전 관리.
  - `db/latest/backup.tar`: `roles.sql.gz`, `schema.sql.gz`, `data.sql.gz`, `counts.txt`(표별 행 수), `backup-info.json`(백업 ID·커밋)을 묶은 파일. 데이터 덤프에는 `auth` 스키마(계정·비밀번호 해시·세션)와 `storage` 메타데이터도 들어 있다.
  - `glossary-images/latest/images.tar`: 사전 이미지 `files/`, `manifest.json`(파일·행 대조 결과), `backup-info.json`을 묶은 파일
  - `note-images/<백업 ID>/images.tar`: 노트 이미지. Notion 가져오기 직후 수동 실행으로 한 번 만든다.
- 백업 하나는 tar 파일 하나다. 그래서 S3 버전 하나가 백업 하나이고, 이전 백업을 고를 때 파일끼리 버전을 맞출 필요가 없다. 이미지 tar는 그 시점의 스냅숏이라 Storage에서 지운 이미지는 다음 백업에서 빠진다.
- 보관 개수: 두 `latest` 키는 실행마다 덮어쓰고, 버전 관리가 이전 백업을 이전 버전으로 남긴다. 수명 주기는 최근 `retention_count`(기본 8)개보다 오래되고 이전 버전이 된 지 14일이 지난 버전만 지운다. 그래서 평소에는 9~10개가 있다. 날짜가 아니라 개수로 세므로 예약 실행이 멈춰도 백업은 남는다. 수동 실행도 1개로 센다. `note-images/`는 지우지 않는다.
- 접근 제한(2026-10-30 결정): 덤프에 비밀번호 해시와 세션 토큰이 있다. 공용 실습 계정이라 S3 권한이 넓은 다른 사용자도 SSE-S3 객체는 읽을 수 있어서, 버킷 정책이 `backup_admin_arns`(김준성) 밖의 주체를 거부한다. 거부하는 것은 객체 읽기(복제용 읽기 포함)·지우기, 수명 주기·버전 관리·복제·Object Lock 설정 변경, 업로드(백업 역할은 허용)다. 계정 관리자가 버킷 정책을 바꾸면 우회할 수 있고, 그 변경은 CloudTrail에 남는다. ARN을 잘못 넣어도 고칠 수 있게 버킷 정책 변경은 막지 않는다.
- 역할 `<owner>-db-backup`: GitHub Environment `db-backup`에서 온 토큰만 받는다. 권한은 위 세 위치의 `s3:PutObject`뿐이다. 이 역할로는 백업을 읽거나 지울 수 없다. 덮어쓴 백업은 이전 버전으로 남고, 짧은 시간에 8번 넘게 덮어써도 밀려난 백업은 14일 동안 남는다.
- 행 수(`counts.txt`)는 데이터 덤프의 `COPY` 블록을 세어 만든다. 덤프와 같은 시점이고 모든 표가 들어간다. 그래서 복원 시험은 "덤프를 빠짐없이 되돌릴 수 있다"를 확인하고, "덤프가 운영 DB와 같다"는 확인하지 않는다.
- 이미지 대조: 행을 먼저 읽고 파일 목록을 받는다. 행은 있는데 파일이 없으면 백업이 빠진 것이라 실패로 끝낸다. 파일은 있는데 행이 없으면 경고만 한다. 이미지 행을 지운 뒤 Storage 객체는 삭제 작업(`storage_delete_jobs`)이 나중에 지우므로 그 사이에는 정상적으로 생긴다. 목록을 받은 뒤 지워져 다운로드가 404인 파일은 건너뛰고 개수만 남긴다. 행을 읽은 뒤 백업 도중 삭제 작업이 파일을 지우면 "파일 없는 행"으로 거짓 실패할 수 있다. 실패하면 한 번 더 실행해 재현되는지 본다. 대시보드가 폴더를 만들 때 생기는 `.emptyFolderPlaceholder`는 이미지로 세지 않는다. 사전 이미지와 노트 이미지가 한 버킷을 나눠 쓰면 서로의 파일이 "행 없는 파일"로 잡힌다.
- 이미지 버킷은 아직 없다. 이미지 버킷 이름을 정하는 이슈(MEG-81·MEG-85)가 끝나면 Environment 변수를 넣는다. 사전 이미지 변수가 없으면 이미지 단계는 건너뛴다. 노트 이미지를 요청했는데 변수가 없으면 실패한다.
- 공개 로그에는 파일 이름·크기·백업 ID와 이미지 대조 개수만 찍는다. 행 수(사용자 수 포함), CLI·AWS 오류 원문(계정 ID가 들어 있다)은 찍지 않는다.

**적용 순서 (사람, 로컬)**

1. 계획을 만든다. `owner`는 `infra/`와 같은 값, 상태 버킷은 `infra/backend.hcl`을 그대로 쓴다. GitHub OIDC 공급자는 `infra/github-oidc/`가 이미 만들었다(이 폴더는 조회만 한다).
   ```powershell
   cd infra\db-backup
   Copy-Item terraform.tfvars.example terraform.tfvars   # owner와 backup_admin_arns를 채운다
   aws sts get-caller-identity --query Arn --output text  # backup_admin_arns에 넣을 내 ARN
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 9 to add, 0 to change, 0 to destroy.`가 나와야 한다(버킷과 설정 7, 역할 1, 역할 정책 1). `get-caller-identity` 결과가 `assumed-role/<역할>/<세션>`(SSO 등)이면 `aws iam get-role --role-name <역할> --query Role.Arn --output text`의 결과를 넣는다. SSO 역할 ARN에는 `aws-reserved/sso.amazonaws.com/...` 경로가 들어 있고, 경로가 빠지면 본인도 거부돼 apply가 버전 관리 설정에서 실패한다. 세션 ARN을 넣으면 변수 검증에서 거부한다.
2. 적용하고 출력값을 확인한다. 역할 ARN에는 계정 ID가 있으므로 이슈나 PR에 옮기지 않는다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform plan    # No changes.여야 한다. 수명 주기 규칙에 계속 차이가 잡히면 알린다
   terraform output
   ```
3. Supabase 대시보드 **Project Settings → API Keys**에서 백업 전용 secret key를 새로 만든다. 백엔드 키를 같이 쓰면 이 Environment에서 키가 샐 때 백엔드 키도 바꿔야 한다(용도별 키, `docs/architecture.md` 8절·D-070). 이미지 버킷이 생기기 전에는 이 단계를 미뤄도 된다.
4. GitHub 저장소 **Settings → Environments**에서 `db-backup`을 만든다. **Deployment branches and tags**는 `main`만 허용한다. 예약 실행이 멈추지 않도록 필수 승인자는 두지 않는다.
5. `db-backup` Environment에 비밀값을 넣는다.

   | 이름 | 값 |
   |---|---|
   | `AWS_ROLE_ARN` | `terraform output role_arn` |
   | `BACKUP_BUCKET` | `terraform output bucket_name` |
   | `SUPABASE_DB_URL` | Supabase 대시보드 **Connect → Session pooler** 연결 문자열. GitHub 호스트 러너는 IPv6를 지원하지 않아 직접 연결(IPv6)은 실패한다. 비밀번호의 특수문자는 퍼센트 인코딩한다 |
   | `SUPABASE_URL` | 운영 Supabase 주소. 이미지 백업용 |
   | `SUPABASE_SECRET_KEY` | 3단계의 백업 전용 secret key. 이미지 백업용 |

   이미지 버킷이 생기면 같은 Environment의 **변수**(Variables)에 `GLOSSARY_IMAGE_BUCKET`·`NOTE_IMAGE_BUCKET`을 넣는다.
6. **Actions → DB Backup → Run workflow**로 한 번 실행해 로그에서 `DB 백업 …` 줄과 파일 크기를 확인한다.

워크플로 파일은 AI 계정이 push할 수 없다(토큰에 `workflow` 권한 없음, MEG-100). PR 브랜치에 사람이 웹에서 올린다. `home_region`을 바꾸면 워크플로의 `BACKUP_REGION`도 같이 바꾼다.

**수동 실행이 필요한 때**

이미지 대조 기준은 같은 실행에서 만든 DB 데이터 덤프다. `backup_images.py`에는 반드시 `--dump <data.sql 또는 data.sql.gz>`를 전달한다. 워크플로는 S3에 올린 DB 백업과 같은 `backup/db/data.sql.gz`를 넘긴다. 현재 DB의 이미지 행은 다시 조회하지 않으므로, 덤프 이후 행과 객체가 삭제돼도 `manifest.json`에 누락이 남고 종료 코드 3으로 실패한다. 대상 표의 COPY 블록이 없거나 불완전한 덤프도 실패한다. 덤프 이후 추가된 파일은 경고(행 없는 파일)이며 실패로 보지 않는다. 이 검사는 누락을 감지하는 장치이며, 삭제된 파일 자체를 복구하지는 않는다.

사람이 PR 브랜치에 올릴 `.github/workflows/db-backup.yml`에도 이 `--dump` 인수가 포함돼야 한다. 이전 호출은 필수 인수가 없어 실패한다.

- 사전을 대량으로 고치기 전: **Run workflow**를 기본값으로 실행한다.
- Notion 가져오기 직후: `note_images`를 체크하고 실행한다. `note-images/`에 만료 없이 남는다.

**실패 알림**

덤프 실패 진단은 `backend/scripts/diagnose_backup.py`가 고정 코드만 출력한다. URL·사용자명·비밀번호·호스트·오류 원문은 출력하지 않는다. `DB_URL_*`·`DB_PASSWORD_*`는 접속 문자열 형식, `DB_SESSION_POOLER_REQUIRED`는 Session pooler와 5432 포트 선택, `DB_AUTH_FAILED`는 인증, `DB_USER_OR_PROJECT_INVALID`는 사용자·프로젝트 지정, `DB_PERMISSION_DENIED`는 DB 권한을 확인한다. `DB_DNS_FAILED`·`DB_CONNECTION_*`·`DB_TLS_FAILED`는 네트워크, `DB_VERSION_MISMATCH`는 덤프 도구 버전, `DOCKER_UNAVAILABLE`·`CONTAINER_IMAGE_FAILED`는 컨테이너 실행 환경을 확인한다. 분류할 수 없으면 `DUMP_FAILURE_UNCLASSIFIED`만 출력하며 원문을 공개 로그에 붙이지 않는다. 형식 검사 통과는 비밀번호나 대상 프로젝트가 맞다는 증거가 아니다.

예약 실행이 실패하면 GitHub이 워크플로의 예약(cron)을 마지막으로 바꾼 사람에게 메일을 보낸다. 이미지 행에 파일이 없으면 받은 파일은 올린 뒤 실패로 끝난다. 공개 저장소의 예약 실행은 60일 동안 저장소 활동이 없으면 GitHub이 꺼 버린다. 꺼져 있는 동안 새 백업은 생기지 않지만 마지막 8개는 남는다. **Actions → DB Backup → Enable workflow**로 다시 켠다.

**백업 확인 (AC-2, 사람)**

사람 자격증명으로 버전 목록과 크기를 본다. 역할에는 목록 권한이 없다. `$bucket`은 `terraform output -raw bucket_name`(`infra\db-backup`에서 실행)이다.

```powershell
$bucket = terraform output -raw bucket_name
aws s3api list-object-versions --bucket $bucket --prefix db/latest/backup.tar --query "Versions[].[LastModified,Size,VersionId]" --output table
```

**복원 시험 (AC-4, 사람, 로컬)**

운영 DB에 복원하지 않는다. 로컬 Supabase에 데이터 덤프를 넣어 `counts.txt`와 비교한다. 2026-10-30 합성 데이터(표 58개, 이미지 행 1007개)로 이 절차를 시험해 모든 표의 행 수가 같음을 확인했다.

1. 백업을 내려받아 tar를 푼다. 실제 사용자 데이터라 저장소 폴더 밖에 받고 시험 뒤 지운다. 이전 백업을 쓰려면 위 버전 목록의 `VersionId`를 `get-object`에 넘긴다.
   ```powershell
   New-Item -ItemType Directory -Force $env:TEMP\restore | Out-Null
   aws s3 cp "s3://$bucket/db/latest/backup.tar" $env:TEMP\restore\backup.tar
   # 이전 백업: aws s3api get-object --bucket $bucket --key db/latest/backup.tar --version-id <VersionId> $env:TEMP\restore\backup.tar
   tar -xf $env:TEMP\restore\backup.tar -C $env:TEMP\restore
   ```
2. `backup-info.json`의 커밋에서 로컬 DB를 마이그레이션만 적용한 빈 상태로 만든다. 시드를 넣으면 행 수가 달라지므로 `--no-seed`를 쓴다.
   ```powershell
   npx supabase start
   npx supabase db reset --no-seed
   ```
3. 데이터 덤프를 넣는다. `postgres` 역할로 넣으면 `storage.buckets_vectors`에서 권한 오류가 난다. 로컬 슈퍼유저 `supabase_admin`으로 넣는다. PowerShell 파이프는 한글 인코딩을 바꿀 수 있어 파일을 컨테이너에 복사해 그 안에서 압축을 푼다.
   ```powershell
   docker cp $env:TEMP\restore\data.sql.gz supabase_db_cs-class:/tmp/data.sql.gz
   docker exec supabase_db_cs-class sh -c "gunzip -c /tmp/data.sql.gz | psql -U supabase_admin -d postgres -X -q --single-transaction -v ON_ERROR_STOP=1; rm /tmp/data.sql.gz"
   ```
4. 행 수를 `counts.txt`와 비교한다. 마지막 줄이 `불일치 0개`여야 한다.
   ```powershell
   $bad = 0
   Get-Content $env:TEMP\restore\counts.txt | ForEach-Object {
     $table, $expected = $_ -split ' '
     $actual = docker exec supabase_db_cs-class psql -U supabase_admin -d postgres -X -A -t -c "select count(*) from $table"
     if ($actual -ne $expected) { "불일치: $table 백업 $expected, 복원 $actual"; $bad++ }
   }
   "비교한 표 $((Get-Content $env:TEMP\restore\counts.txt).Count)개, 불일치 $($bad)개"
   ```
5. 내려받은 파일을 지우고 `npx supabase db reset`으로 로컬 DB를 되돌린다.

새 Supabase 프로젝트로 옮겨야 할 때는 Supabase 문서 "Backup and restore using CLI"의 순서(roles → schema → data)를 따른다. 이미지는 `images.tar`를 풀어 `files/` 폴더를 같은 경로로 다시 올린다.

## 이미지 S3 이전·대조 (MEG-352)

**사람이 로컬에서 `copy` 미리 보기 → `copy --apply` → `verify` 순서로 실행한다.** 스크립트는 `backend/scripts/copy_images.py`다. S3 버킷과 권한(MEG-349)을 적용한 뒤에 쓸 수 있고, 2026-12-23 현재 실제 저장소에서 실행한 적은 없다.

스크립트가 지키는 것은 다음과 같다.

- `--apply`가 없으면 아무것도 쓰지 않는다.
- 대상에 없는 파일만 올린다. 내용이나 Content-Type이 다른 파일은 덮어쓰지 않고 개수로 알린다. 어느 쪽에서도 파일을 지우지 않는다.
- 중간에 멈춰도 다시 실행하면 남은 파일만 올린다.
- 출력에는 표 이름과 개수, 크기만 남긴다.

**준비**

1. 이미지 행이 든 데이터 덤프를 만든다. 파일의 경로와 대조할 기준이다. 이미지 표는 `public`에만 있으므로 비밀번호 해시가 든 `auth` 스키마는 받지 않는다. `public`에도 사용자 데이터가 있으므로 저장소 폴더 밖에 두고, 끝나면 지운다.
   ```powershell
   npx supabase db dump --db-url $env:SUPABASE_DB_URL --data-only --use-copy --schema public -f $env:TEMP\images-data.sql
   ```
   되돌릴 때처럼 앱이 다른 Postgres를 쓰고 있으면 그 DB를 `pg_dump --data-only --schema=public`(COPY 형식)으로 덤프한다.
2. 환경변수를 넣는다. 값은 이슈, PR, 채팅에 옮기지 않는다.

   | 이름 | 내용 |
   |---|---|
   | `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | 옮길 환경의 Supabase 주소와 secret key |
   | `SUPABASE_DB_URL` | 1번 덤프에만 쓰는 연결 문자열 |
   | `AWS_PROFILE` | 같은 환경의 이미지 버킷에 `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`를 할 수 있는 관리자 프로필. 앱의 태스크 역할에는 목록 권한이 없어 쓸 수 없다 |

   **Supabase와 S3가 같은 환경인지 직접 확인한다.** 스크립트는 stg와 prd를 구분하지 못한다.

**Supabase → S3**

노트와 사전은 표와 버킷이 다르므로 따로 실행한다. 아래 짝을 섞지 않는다.

| 표 | Supabase 버킷 | S3 버킷 | 파일 위치 |
|---|---|---|---|
| `note_images` | 노트(비공개) | 노트 | `notes/` |
| `glossary_images` | 사전(**공개 읽기**) | 사전 | `terms/` |

**`--apply` 전에 표와 버킷 두 개의 짝을 눈으로 확인한다.** 어느 한쪽에라도 다른 위치의 파일이 있으면 스크립트가 쓰지 않고 멈춘다. 그러나 대상 버킷이 비어 있으면 잘못 짝지은 것을 알아내지 못한다. 되돌릴 때 짝을 섞으면 비공개 노트 이미지가 공개 버킷에 올라갈 수 있다.

```powershell
cd backend
$target = "--table", "note_images", "--supabase-bucket", "<Supabase 노트 버킷>", "--s3-bucket", "<S3 노트 버킷>", "--dump", "$env:TEMP\images-data.sql"
uv run python -m scripts.copy_images copy --to s3 @target          # 미리 보기
uv run python -m scripts.copy_images copy --to s3 @target --apply  # 복사한 뒤 양쪽을 다시 읽어 대조
uv run python -m scripts.copy_images verify @target                # 대조만 다시
```

전환일에는 쓰기를 멈추고 `storage_delete_jobs`의 `pending` 작업을 모두 처리한 다음 덤프를 새로 만들고 실행한다. 쓰기가 계속되거나 삭제 작업이 남아 있으면 "행 없는 파일"로 실패할 수 있다.

**결과 읽기**

| 종료 코드 | 뜻 |
|---|---|
| 0 | `verify`와 `--apply`는 양쪽 파일과 DB 행이 모두 같다. 미리 보기는 복사를 막을 것이 없다는 뜻일 뿐이며, 대조 통과가 아니다 |
| 3 | 다른 것이 있다. 미리 보기에서는 내용이 다른 파일이나 앱이 읽는 위치 밖의 파일이 있다 |
| 1, 2 | 실행 실패. 1은 연결, 권한, 덤프 오류이고 2는 인수나 환경변수 오류다 |

| 출력 | 확인할 것 |
|---|---|
| 파일 없는 행 | 화면에서 깨질 이미지다. 원본에 파일이 있는지 본다 |
| 행 없는 파일 | 남은 삭제 작업이나 덤프 뒤에 올린 파일인지 본다 |
| 대상에만 있는 파일, S3에만 n개 | **전날 복사한 뒤 앱에서 지운 이미지**인지 본다. Supabase에서만 지워지고 S3에는 남는다. 미리 보기는 0이어도 `--apply`와 `verify`는 3으로 끝난다. 아래 방법으로 경로를 찾아 사람이 S3에서 지운다 |
| 내용이나 형식이 다름 | 어느 쪽이 맞는지 사람이 정한다. 아래 방법으로 경로를 찾아 맞지 않는 파일을 사람이 지우고 다시 실행한다 |
| 앱이 읽는 위치 밖의 파일 | 표와 버킷을 잘못 짝지었는지 먼저 본다. 짝이 맞는데도 있으면 앱 역할이 S3에서 읽을 수 없는 파일이므로, 까닭을 확인해 정리해야 복사할 수 있다 |
| 모두 0개 | 환경이나 버킷을 잘못 골랐는지 본다. 비어 있는 것끼리도 "일치"로 끝나므로 개수를 예상한 값과 비교한다 |

**어느 파일이 다른지 찾기**

스크립트는 경로를 출력하지 않는다. 양쪽을 로컬에 내려받아 비교한다. 결과에 경로가 나오므로 이슈, PR, 채팅에 옮기지 않는다.

```powershell
# backend 폴더에서 실행한다. $check는 새 폴더여야 한다.
$check = "$env:TEMP\images-check"
uv run python -m scripts.backup_images --bucket "<Supabase 노트 버킷>" --table note_images --dump "$env:TEMP\images-data.sql" --out "$check\supabase"
aws s3 cp "s3://<S3 노트 버킷>/" "$check\s3\files" --recursive --only-show-errors
function Get-Images($folder) {
  Push-Location $folder
  Get-ChildItem -Recurse -File | ForEach-Object { [pscustomobject]@{ Path = Resolve-Path -Relative -LiteralPath $_.FullName; Hash = (Get-FileHash -LiteralPath $_.FullName).Hash } }
  Pop-Location
}
Compare-Object @(Get-Images "$check\supabase\files") @(Get-Images "$check\s3\files") -Property Path, Hash | Sort-Object Path | Format-Table Path, SideIndicator
```

- `<=`는 Supabase에만, `=>`는 S3에만 있는 파일이다. 같은 경로가 두 번 나오면 내용이 다른 파일이다.
- DB 행과 Supabase 파일의 차이는 `$check\supabase\manifest.json`의 `missing_files`(파일 없는 행)와 `extra_files`(행 없는 파일)에 있다.
- 여기에 나오지 않는데 "내용이나 형식이 다름"이 있으면 Content-Type만 다른 것이다. Supabase 값은 SQL Editor에서 `select name, metadata->>'mimetype' from storage.objects where bucket_id = '<버킷>'`으로, S3 값은 `aws s3api head-object --bucket <버킷> --key <경로> --query ContentType`으로 본다.
- 확인이 끝나면 `$check` 폴더를 지운다.

`verify`가 0이어도 앱의 읽기 권한까지 확인한 것은 아니다. 전환한 뒤 화면에서 이미지를 열어 본다.

**되돌리기 (S3 → Supabase)**

1. 쓰기를 멈추고, 지금 앱이 쓰는 DB를 새로 덤프한다.
2. `--to supabase`로 바꿔 미리 보기와 `--apply`를 차례로 실행한다. 전환 뒤 S3에 새로 올린 이미지가 Supabase에 복사된다.
3. 전환 뒤 S3에서 지운 이미지는 Supabase에 남아 있어 "Supabase에만 n개"로 실패한다. `storage_delete_jobs`에서 전환 뒤 `done`이 된 경로를 확인해 사람이 Supabase에서도 지운다. 스크립트는 지우지 않는다.
4. `verify`가 0인지 확인한다.

## NRAG Aurora (MEG-306)

CS Agent가 노트 문단을 의미로 찾을 때 쓰는 벡터 저장소다. 설계는 MEG-306 "Aurora 아키텍처 설계 v0.3"(결정 A1~A10)을 따른다. 동기화 작업이 Supabase 노트를 문단으로 나눠 임베딩을 넣고, FastAPI가 질의할 때 읽는다. 앱·동기화의 IAM 권한은 아래 "NRAG 앱·동기화 권한" 절에 있고, 앱·동기화 코드는 이 폴더에 없다.

**구성**

- 클러스터: Aurora PostgreSQL 17.9(pgvector 0.8.1), Serverless v2 0.5~2 ACU, 자동 일시정지 없음, writer 1대. 엔진 마이너 버전 자동 업그레이드와 유료 연장 지원은 끈다(A3·A4).
- 접속: 노트 검색은 RDS Data API만 쓴다(A1). Vercel 함수는 VPC에 사설로 붙지 못해서 공개 HTTPS인 Data API로 부른다. 그래서 이 폴더는 인터넷 게이트웨이·NAT를 만들지 않고 보안 그룹에 규칙을 두지 않는다. 원본 DB용 5432 규칙은 `app/`이 더한다(아래 "원본 DB 준비"). 네트워크 시간 과금도 없다. `app/`(MEG-345)이 같은 VPC에 인터넷 게이트웨이와 앱용 공개 서브넷을 더하지만, DB 서브넷은 기본 라우팅 테이블을 써서 인터넷 경로가 없다.
- DB: 클러스터 하나에 `nrag_stg`·`nrag_prd` 둘(A2). 다른 환경 DB에는 접속 권한이 없다.
- DB 사용자와 시크릿: 환경마다 질의용 `nrag_reader_<env>`(SELECT만)와 동기화용 `nrag_writer_<env>`(SELECT·INSERT·DELETE)를 둔다. Data API는 시크릿으로 DB 사용자를 고르므로, 시크릿 ARN을 나눠 IAM에서 환경·용도별로 권한을 준다. Terraform은 빈 시크릿만 만들고 값은 사람이 `nrag-db/set-password.ps1`로 넣는다. 그래서 상태 파일에 비밀번호가 남지 않는다. 마스터 비밀번호는 RDS가 관리하는 시크릿에 있고 스키마 적용에만 쓴다.
- 비밀번호 암호화: Data API는 scram-sha-256으로 저장된 비밀번호만 받는다. 클러스터 파라미터 그룹이 `password_encryption`을 `scram-sha-256`으로 고정한다.
- 백업과 삭제 보호: 시점 복구 7일, 삭제 보호 켬, 지울 때 최종 스냅숏 `<owner>-nrag-aurora-final`을 남긴다. AWS Backup이 주 1회 백업해 58일 동안 보관한다. 8개가 항상 남고 새 백업 뒤 이틀은 9개다(MEG-358, MEG-327 D2). MEG-358 전에는 백업 1일에 최종 스냅숏이 없었다(A9).
- 클러스터 파라미터: `password_encryption`과 `shared_preload_libraries`(`pg_stat_statements,pg_cron`)를 정한다. 뒤의 것은 재시작해야 반영된다(아래 "원본 DB 준비").
- 경보: `ServerlessDatabaseCapacity` 최댓값이 1 ACU를 넘는 상태가 30분(5분 × 6) 이어지면 SNS로 메일을 보낸다. 내려오면 OK 메일도 온다. 경보를 만든 직후 첫 평가에서도 OK 알림이 한 번 나가는데, 보통 구독 확인 전이라 메일로 오지 않는다.

**비용 (서울, 2026-12 기준 추정)**

| 항목 | 월 비용 |
|---|---|
| 0.5 ACU 상시 | 약 USD 73 |
| 시크릿 5개(마스터 1, 사용자 4) | 약 USD 2 |
| 저장 공간·I/O·Data API 호출(노트 685문단 규모) | USD 1 미만 |
| 원본 DB 로그인 역할 시크릿 6개(MEG-358) | 약 USD 2.4 |
| 주간 백업 8개와 7일 시점 복구의 백업 저장 공간(MEG-358, DB 5GB 이하로 가정) | USD 1 미만 |
| **합계** | **약 USD 79** |
| 최악(2 ACU로 한 달 내내) | 약 USD 292 |

전체 비용은 `budget.tf`의 월 예산 경보가 본다. 쓰지 않는 기간에는 아래 "정리" 순서로 지운다. 클러스터를 멈춰도(stop) 7일 뒤 AWS가 자동으로 다시 켠다.

**적용 순서 (사람, 로컬)**

Infra CD는 이 폴더를 실행하지 않는다. AI는 `plan`·`apply`·스키마 적용을 하지 않는다.

1. 계획을 만든다. `owner`는 `infra/`와 같은 값, 상태 버킷은 `infra/backend.hcl`을 그대로 쓴다.
   ```powershell
   cd infra\nrag-aurora
   Copy-Item terraform.tfvars.example terraform.tfvars   # owner와 alert_email을 채운다
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   처음 만들 때는 `Plan: 27 to add, 0 to change, 0 to destroy.`가 나와야 한다(VPC 1, 기본 보안 그룹 1, 서브넷 2, DB 서브넷 그룹 1, 보안 그룹 1, 파라미터 그룹 1, 클러스터 1, 인스턴스 1, 시크릿 10, SNS 토픽 1, 구독 1, 경보 1, 백업 볼트 1, 백업 역할 1, 정책 연결 1, 백업 계획 1, 백업 대상 1). 개수가 다르면 적용하지 말고 PR에 알린다. 이미 적용한 클러스터에 MEG-358만 더할 때의 개수는 아래 "원본 DB 준비"에 있다.
2. 적용한다. 클러스터와 인스턴스를 만드는 데 10~15분 걸린다. **이 시점부터 과금된다.**
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform plan    # No changes.여야 한다
   ```
3. 받은편지함에서 `AWS Notification - Subscription Confirmation` 메일의 확인 링크를 누른다. 누르지 않으면 경보 메일이 오지 않는다.
   ```powershell
   aws sns list-subscriptions-by-topic --region ap-northeast-2 --topic-arn (terraform output -raw alerts_topic_arn) --query "Subscriptions[].SubscriptionArn" --output text
   ```
   `PendingConfirmation`이 아니라 ARN이 나와야 한다.
4. RDS가 만든 마스터 시크릿(`rds!cluster-…`)은 Terraform 밖에서 생겨 `default_tags`가 붙지 않을 수 있다. Owner 태그가 없으면 직접 단다. 이 시크릿은 클러스터를 지울 때 함께 지워진다.
   ```powershell
   $m = terraform output -raw master_secret_arn
   aws secretsmanager describe-secret --region ap-northeast-2 --secret-id $m --query "Tags[?Key=='Owner']"
   aws secretsmanager tag-resource --region ap-northeast-2 --secret-id $m --tags Key=Owner,Value=<owner>   # 위 결과가 빈 목록일 때만
   ```
5. 아래 "스키마 적용"을 한다.

**스키마 적용 (사람, `nrag-db/`)**

PowerShell 7.3 이상에서 실행한다. SQL 파일은 `apply.ps1`이 문장마다 Data API로 보낸다. 먼저 `-DryRun`으로 보낼 문장을 확인할 수 있다. ARN에는 계정 ID가 있으므로 출력을 이슈나 PR에 옮기지 않는다.

공용 계정이라 다른 사람의 클러스터나 시크릿을 넣는 실수를 막는다. `apply.ps1`(`-DryRun` 제외)과 `set-password.ps1`은 아무것도 보내기 전에 `nrag-target.ps1`로 대상을 확인한다. 클러스터 이름이 `-Owner`로 준 `<owner>-nrag-aurora`인지, 마스터 시크릿이 그 클러스터의 시크릿인지(`describe-db-clusters`, 읽기 전용) 본다. `set-password.ps1`은 사용자 시크릿이 같은 주인의 `<owner>-nrag-<kind>-<env>`인지도 본다. `-Owner`는 `nrag-aurora/terraform.tfvars`의 `owner` 값이다.

위 적용 순서에 이어 `infra\nrag-aurora`에서 시작한다.

```powershell
cd ..\nrag-db
$o       = "<owner>"   # nrag-aurora/terraform.tfvars의 owner
$cluster = terraform -chdir=..\nrag-aurora output -raw cluster_arn
$master  = terraform -chdir=..\nrag-aurora output -raw master_secret_arn
$secrets = terraform -chdir=..\nrag-aurora output -json db_user_secret_arns | ConvertFrom-Json
$common  = @{ Owner = $o; ClusterArn = $cluster; SecretArn = $master }

# 1) DB 두 개. 한 번만 실행한다.
./apply.ps1 -File 00_databases.sql -Database postgres @common
# 2) 환경별 DB 사용자와 접속 권한
foreach ($e in 'stg', 'prd') { ./apply.ps1 -File 01_roles.sql -Environment $e -Database postgres @common }
# 3) 환경별 확장·표·권한. 다시 실행해도 결과가 같다.
foreach ($e in 'stg', 'prd') { ./apply.ps1 -File 02_schema.sql -Environment $e -Database "nrag_$e" @common }
# 4) 비밀번호를 만들어 DB와 시크릿에 넣고 접속을 확인한다. 4번 모두 "3/3 Data API 접속 확인"이 나와야 한다.
foreach ($e in 'stg', 'prd') { foreach ($k in 'reader', 'writer') {
  ./set-password.ps1 -Kind $k -Environment $e -Owner $o -ClusterArn $cluster -MasterSecretArn $master -UserSecretArn $secrets."$k-$e"
} }
# 5) 확인(읽기 전용)
foreach ($e in 'stg', 'prd') { ./apply.ps1 -File 90_verify.sql -Environment $e -Database "nrag_$e" @common }
```

`set-password.ps1`은 비밀번호를 화면이나 파일에 쓰지 않는다. 다만 aws CLI 인수로 넘기므로 실행하는 동안 이 PC의 프로세스 목록에서 보일 수 있다. 공용 PC에서는 실행하지 않는다. AWS CLI v2 설치본(`aws.exe`)이 필요하다. 비밀번호를 바꿀 때도 같은 명령을 다시 실행한다. 바꾸는 동안 잠깐 DB 비밀번호와 시크릿이 어긋나므로 앱·동기화가 쉬는 시간에 바꾼다.

`90_verify.sql` 기대값 (`stg`·`prd` 각각):

| 확인 | 기대값 |
|---|---|
| 1) pgvector 버전 | `0.8.1` |
| 2) 열 목록 | 8개: `note_id`, `chunk_index`, `revision`, `text_hash`, `chunk_rule`, `model_id`, `embedding`, `updated_at`. 원문·제목·절 이름 열이 없다 |
| 3) 표 권한 | reader는 `SELECT`만 true. writer는 `SELECT`·`INSERT`·`DELETE`만 true. 둘 다 `UPDATE`·`TRUNCATE`는 false |
| 4) DB 접속 권한 | `nrag_<kind>_stg`는 `nrag_stg`만, `nrag_<kind>_prd`는 `nrag_prd`만 true. 데이터가 없는 `postgres` DB에는 PostgreSQL 기본값대로 모든 사용자가 접속할 수 있다. RDS 관리 계정도 쓰는 DB라서 권한을 걷지 않는다 |
| 5) 행 수 | `0`(동기화 전) |

다르면 동기화를 시작하지 말고 PR이나 MEG-306에 어느 항목이 다른지 남긴다. 값 자체에는 비공개 정보가 없다.

**아직 확인하지 않은 것**

실제 적용 전이라 아래는 문서로만 확인했다. 적용할 때 실패하면 그 자리에서 멈추고 MEG-306에 남긴다.

- Data API가 `CREATE DATABASE`(트랜잭션 밖 실행)를 받는지. 실패하면 이 단계만 다른 방법을 정한다.
- Data API가 RDS 관리형 마스터 시크릿을 그대로 받는지.
- `ALTER ROLE … PASSWORD` 문장이 CloudTrail 데이터 이벤트나 PostgreSQL 로그에 남는지. 이 클러스터는 로그를 CloudWatch로 보내지 않고, 이 계정의 트레일은 관리 이벤트만 기록한다. 다만 `ALTER ROLE`이 실패하면 PostgreSQL은 기본 설정에서 실패한 문장을 비밀번호째 오류 로그(RDS 콘솔의 로그)에 남긴다. `set-password.ps1`은 가장 흔한 원인(사용자 없음)을 먼저 확인해 막는다. `set-password.ps1`의 1단계가 실패했으면 원인을 고친 뒤 다시 실행해 비밀번호를 바꾸고, 그 로그는 이슈나 PR에 옮기지 않는다.

**원본 DB 준비 (MEG-358, 사람, 승인 뒤)**

앱의 원본 DB를 이 클러스터로 옮기기 전에 백업, `pg_cron`, 5432 경로, DB 로그인 역할 시크릿을 준비한다. 설계는 MEG-327 "Aurora 이전 설계 보고서 v1" 4절과 6절 2번이다. **적용과 재시작은 사람이 승인한 뒤에 한다.** 이 변경만으로는 앱 동작이 바뀌지 않는다. DB 역할·스키마(3번 이슈)와 PostgREST(4번 이슈)는 들어 있지 않다.

| 바뀌는 것 | 폴더 | 내용 |
|---|---|---|
| 시점 복구 | `nrag-aurora/` | 자동 백업 보존 1일 → 7일 |
| 최종 스냅숏 | `nrag-aurora/` | 클러스터를 지울 때 `<owner>-nrag-aurora-final` 스냅숏을 남긴다 |
| `pg_cron` | `nrag-aurora/` | 클러스터 파라미터 `shared_preload_libraries = pg_stat_statements,pg_cron`. **writer를 재시작해야 반영된다** |
| 주간 백업 | `nrag-aurora/` | AWS Backup 볼트·계획 `<owner>-nrag-aurora-weekly`, 역할 `<owner>-nrag-aurora-backup`. 일요일 10:00(KST)에 이 클러스터만 백업하고 58일 보관한다(8개와 이틀 여유. 딱 56일이면 새 백업이 끝나기 전에 8주 전 백업이 만료돼 잠깐 7개가 된다) |
| 시크릿 | `nrag-aurora/` | 빈 시크릿 `<owner>-cs-db-{owner,authenticator,backup}-{stg,prd}` 6개 |
| 5432 규칙 | `app/` | 보안 그룹 `<owner>-cs-app-db-job`과 규칙 4개 |

- **5432 경계:** 클러스터 보안 그룹은 앱 태스크 보안 그룹(`<owner>-cs-app-app`)과 일회성 DB 작업 보안 그룹(`<owner>-cs-app-db-job`)에서 오는 TCP 5432만 받는다. CIDR로는 열지 않는다. 두 그룹은 나가는 5432도 클러스터 보안 그룹으로만 연다.
- **규칙을 `app/`에 둔 까닭:** `app/`은 이미 `nrag-aurora/`의 VPC와 클러스터를 이름으로 조회한다. `nrag-aurora/`가 앱 보안 그룹을 조회하면 두 폴더가 서로를 먼저 적용해야 하는 관계가 된다. 그래서 클러스터 쪽 인바운드 규칙까지 `app/`이 갖는다. `nrag-aurora/main.tf`의 클러스터 보안 그룹에는 인라인 규칙을 넣지 않는다. 넣으면 `app/`이 더한 규칙을 지운다.
- **보안 그룹 설명 문구:** 클러스터 보안 그룹의 설명은 `no inbound, Data API only`인 채로 둔다. 이름이나 설명을 바꾸면 Terraform이 그룹을 새로 만들려고 한다.
- **DB 작업 보안 그룹:** 그룹과 5432 규칙만 여기서 만든다. 이 그룹을 쓰는 작업 정의, 이미지·로그·시크릿용 443 규칙은 `db-job/`이 더한다("일회성 DB 작업" 절). 쓰는 태스크가 없는 동안 과금은 없다.
- **환경 구분:** 앱 보안 그룹은 stg와 prd가 함께 쓴다. 보안 그룹으로는 환경을 나누지 못하고, DB 역할과 DB 접속 권한이 나눈다(`db/README.md`).
- **시크릿을 읽는 쪽:** 이 변경은 어느 역할에도 읽기 권한을 주지 않는다. 권한은 쓰는 이슈가 준다.

  | 시크릿 | DB 역할 | 읽을 쪽(예정) |
  |---|---|---|
  | `<owner>-cs-db-owner-<env>` | `cs_owner_<env>` | 일회성 DB 작업의 실행 역할(`db-job/`, 마이그레이션 적용과 복원) |
  | `<owner>-cs-db-authenticator-<env>` | `cs_authenticator_<env>` | 앱 실행 역할 `<owner>-cs-app-<env>-execution`(4번, PostgREST 컨테이너) |
  | `<owner>-cs-db-backup-<env>` | `cs_backup_<env>` | 일회성 DB 작업의 실행 역할(`db-job/`, 대조) |

  값은 사람이 넣는다. DB 역할을 만든 뒤(`db/migrations/cluster/00_roles.sql`) 비밀번호를 정한다. 넣는 절차는 "일회성 DB 작업" 절의 준비 2단계다. Terraform은 시크릿 값을 만들지 않아 상태 파일에 비밀번호가 남지 않는다.
- **백업 역할 권한:** AWS 관리형 정책 `AWSBackupServiceRolePolicyForBackup`을 붙인다. 이 정책은 리소스를 좁히지 않는다. 백업 대상은 계획의 대상 지정이 클러스터 ARN 하나로 정한다. 복원 정책은 붙이지 않았다. 복원 시험은 7번 이슈에서 한다.
- **복원:** 복원 시험과 손상 복구는 [Aurora 복원](../docs/aurora-restore.md)을 따른다. 시험 절차와 2026-12-28 stg 시험 결과는 [Aurora 복원 시험](../docs/aurora-restore-drill.md)에 있다.
- **비용(추정):** 시크릿 6개 약 USD 2.4, 백업 저장 공간 USD 1 미만(DB 5GB 이하 가정)으로 월 약 USD 3~4가 늘어난다. 보안 그룹·규칙·볼트·계획은 과금이 없다. 실제 금액은 적용 뒤 청구서에서 확인한다.
- **시험:** `nrag-aurora/tests/backup.tftest.hcl`과 `app/tests/boundaries.tftest.hcl`의 `aurora_port_boundaries`가 모의 공급자로 확인한다. AWS를 부르지 않는다. 실제 plan에 교체가 없는지와 백업 작업이 성공하는지는 아래 절차에서 사람이 확인한다.
- **시험의 한계:** 규칙 경계는 `.tf` 파일의 리소스 수와 참조 수를 세어 확인한다. 기존 규칙을 지우면서 같은 종류의 규칙을 더하고 개수를 맞추면 통과한다. 모의 공급자라서 `app/`이 클러스터 보안 그룹을 틀린 이름으로 조회해도 통과한다. 실제 규칙은 아래 7단계의 조회로만 확인된다. 그 주 백업이 실패하면 남는 백업은 7개가 된다. 실패 알림은 아직 없다.
- **로컬 `terraform.tfvars`:** `backup_retention_days = 1`이 적혀 있으면 plan이 변수 검사에서 멈춘다. 그 줄을 지운다.

저장소 루트에서 시작한다. `$o`는 owner다.

1. **지금 값을 확인한다(읽기 전용).** `shared_preload_libraries`를 정하면 기본값이 통째로 바뀐다. 지금 값에 `pg_stat_statements` 말고 다른 라이브러리가 있으면 `nrag-aurora/terraform.tfvars`의 `shared_preload_libraries`에 그것까지 넣는다. 기본값이 `pg_stat_statements`라는 것은 문서 검색으로만 확인했고 이 클러스터에서 조회하지는 않았다.
   ```powershell
   $o = "<owner>"
   aws rds describe-db-cluster-parameters --region ap-northeast-2 --db-cluster-parameter-group-name "$o-nrag-aurora-pg17" --query "Parameters[?ParameterName=='shared_preload_libraries'].[ParameterValue,Source,ApplyType]" --output text
   # 자동 백업 시간대와 유지 관리 시간대(UTC). 주간 백업은 일요일 01:00~02:00 UTC(10:00~11:00 KST)에 시작한다.
   aws rds describe-db-clusters --region ap-northeast-2 --db-cluster-identifier "$o-nrag-aurora" --query "DBClusters[0].[PreferredBackupWindow,PreferredMaintenanceWindow]" --output text
   # AWS Backup이 이 리전에서 Aurora를 다루도록 켜져 있어야 한다. True여야 한다.
   aws backup describe-region-settings --region ap-northeast-2 --query "ResourceTypeOptInPreference.Aurora"
   ```
   - 두 시간대 가운데 하나가 일요일 01:00~02:00 UTC와 겹치면 `weekly_backup_schedule`을 다른 시각으로 정한다. 기본 시각은 서울 리전의 기본 시간대로 알려진 13:00~21:00 UTC를 피해 잡았지만, 그 구간은 문서로 다시 확인하지 않았으므로 이 조회 결과를 따른다. 겹칠 때 Aurora 백업이 실패하는지는 확인하지 못했다(RDS 인스턴스에는 이 제한이 있다).
   - 마지막 값이 `False`면 적용해도 백업이 만들어지지 않는다. 계정 전체 설정이므로 직접 바꾸지 말고 계정 담당자와 먼저 정한다.
2. **`nrag-aurora/`의 plan을 확인한다.**
   ```powershell
   cd infra\nrag-aurora
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 11 to add, 2 to change, 0 to destroy.`가 나와야 한다.
   - add 11: 시크릿 6, 백업 볼트 1, 백업 역할 1, 정책 연결 1, 백업 계획 1, 백업 대상 1.
   - change 2(제자리 변경): 클러스터(`backup_retention_period` 1 → 7, `skip_final_snapshot` true → false, `final_snapshot_identifier` 추가), 파라미터 그룹(`shared_preload_libraries` 추가).
   - **destroy나 교체(`-/+`, `must be replaced`)가 하나라도 있으면 적용하지 말고 PR에 알린다(AC-1).** 클러스터·writer·보안 그룹·파라미터 그룹·기존 시크릿 4개가 그 대상이면 안 된다.
3. **적용한다.** 이 단계는 DB를 멈추지 않는다. 파라미터는 재시작 대기 상태로 남는다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform plan    # No changes.여야 한다
   aws rds describe-db-clusters --region ap-northeast-2 --db-cluster-identifier "$o-nrag-aurora" --query "DBClusters[0].[BackupRetentionPeriod,DBClusterMembers[0].DBClusterParameterGroupStatus]" --output text
   ```
   마지막 명령이 `7`과 `pending-reboot`을 내야 한다.
4. **writer를 재시작한다(따로 승인받은 시각에).**
   - **영향:** writer가 한 대라 재시작하는 동안 DB 접속과 Data API 호출이 모두 실패한다. 그동안 CS Agent의 노트 의미 검색은 키워드 검색으로 대체된다. 걸리는 시간은 재 보지 않았으므로 아래 명령으로 잰다.
   - **피할 시간:** 노트 동기화 워크플로가 도는 시간. 재시작과 겹치면 그 실행이 실패하고, 다음 실행에서 다시 맞춰진다.
   ```powershell
   Measure-Command {
     aws rds reboot-db-instance --region ap-northeast-2 --db-instance-identifier "$o-nrag-aurora-writer" --query DBInstance.DBInstanceStatus
     aws rds wait db-instance-available --region ap-northeast-2 --db-instance-identifier "$o-nrag-aurora-writer"
   } | Select-Object TotalSeconds
   aws rds describe-db-clusters --region ap-northeast-2 --db-cluster-identifier "$o-nrag-aurora" --query "DBClusters[0].DBClusterMembers[0].DBClusterParameterGroupStatus" --output text   # in-sync
   $cluster = terraform output -raw cluster_arn
   $master  = terraform output -raw master_secret_arn
   aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql "SHOW shared_preload_libraries" --query "records[0][0].stringValue" --output text
   ```
   마지막 명령의 결과에 `pg_cron`이 있어야 한다. 확장 설치(`CREATE EXTENSION pg_cron`)와 예약은 `db/migrations/cluster/02_purge_schedule.sql`이 하고, "일회성 DB 작업" 절에서 적용한다.
5. **노트 검색이 그대로 되는지 확인한다(AC-3).**
   ```powershell
   cd ..\nrag-db
   $common = @{ Owner = $o; ClusterArn = $cluster; SecretArn = $master }
   foreach ($e in 'stg', 'prd') { ./apply.ps1 -File 90_verify.sql -Environment $e -Database "nrag_$e" @common }
   ```
   pgvector 버전, 열, 권한이 위 "스키마 적용"의 표와 같고 행 수가 재시작 전과 같아야 한다. 그다음 노트 동기화 워크플로를 한 번 실행해 성공하는지, stg에서 CS Agent 질의가 의미 검색으로 답하는지 본다.
6. **`app/`의 plan을 확인하고 적용한다.** `infra/app`을 apply하기 전에 앱 시크릿에 넣어야 하는 값("앱 기반" 5단계)이 빠지지 않았는지 먼저 본다.
   ```powershell
   cd ..\app
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   이 변경만이면 `Plan: 5 to add, 0 to change, 0 to destroy.`다(보안 그룹 1, 규칙 4). 아직 적용하지 않은 다른 변경이 있으면 그만큼 더 나온다. **기존 보안 그룹(`-alb`, `-app`)의 교체나 삭제가 있으면 적용하지 않는다(AC-1).**
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
7. **5432 규칙을 읽기 전용으로 확인한다(AC-2).** 모의 시험은 이 폴더 밖에서 손으로 더한 규칙을 보지 못한다.
   ```powershell
   $sg = aws ec2 describe-security-groups --region ap-northeast-2 --filters "Name=group-name,Values=$o-nrag-aurora-cluster" --query "SecurityGroups[0].GroupId" --output text
   aws ec2 describe-security-group-rules --region ap-northeast-2 --filters "Name=group-id,Values=$sg" --query "SecurityGroupRules[].[IsEgress,IpProtocol,FromPort,ToPort,CidrIpv4,CidrIpv6,ReferencedGroupInfo.GroupId]" --output text
   ```
   두 줄만 나와야 한다. 둘 다 `False tcp 5432 5432 None None sg-…`이고, 끝의 그룹 ID는 `$o-cs-app-app`과 `$o-cs-app-db-job`의 것이어야 한다. CIDR이 있는 줄이나 다른 포트가 있으면 PR에 알린다.
8. **두 폴더에서 `terraform plan`이 `No changes.`인지 본다.** `nrag-aurora/`의 plan이 클러스터 보안 그룹의 규칙을 지우려 하면 적용하지 말고 PR에 알린다.
9. **첫 주간 백업을 확인한다.** 다음 일요일 10:00(KST) 뒤에 아래 명령이 `COMPLETED` 한 줄을 내야 한다. 기다리지 않고 역할 권한을 확인하려면 AWS Backup 콘솔에서 이 볼트로 주문형 백업을 한 번 만든다(역할은 `<owner>-nrag-aurora-backup`, 보관 58일).
   ```powershell
   aws backup list-recovery-points-by-backup-vault --region ap-northeast-2 --backup-vault-name "$o-nrag-aurora-weekly" --query "RecoveryPoints[].[CreationDate,Status]" --output text
   ```

**원본 DB 준비 되돌리기**

원본 DB를 옮기기 전(3·4번 이슈 적용 전)에만 그대로 되돌릴 수 있다. 되돌리는 코드 변경은 PR로 올리고 사람이 적용한다.

| 되돌릴 것 | 방법 | 주의 |
|---|---|---|
| 5432 규칙 | `app/`에서 규칙 4개와 `db_job` 그룹을 뺀 코드로 apply(`5 to destroy`) | PostgREST나 DB 작업이 쓰고 있으면 접속이 끊긴다 |
| `pg_cron` 파라미터 | `shared_preload_libraries` 블록을 뺀 코드로 apply한 뒤 writer를 다시 재시작한다 | 먼저 `cron.unschedule`로 예약을 지우고 `DROP EXTENSION pg_cron`을 한다. 재시작 동안 4단계와 같은 영향이 있다 |
| 백업 보존 7일 | 값을 낮춘 코드로 apply(제자리 변경) | 낮춘 날수보다 오래된 시점으로는 복구할 수 없게 된다. 변수 검사가 7 미만을 막으므로 검사도 함께 고쳐야 한다 |
| 주간 백업 | 볼트의 복구 지점을 먼저 지우고 `backup.tf`를 뺀 코드로 apply | 볼트는 복구 지점이 남아 있으면 지워지지 않는다. 지운 백업은 되살릴 수 없다 |
| 시크릿 6개 | `main.tf`의 `prevent_destroy`를 로컬에서만 지우고 apply | 7일 복구 기간 동안 같은 이름으로 다시 만들 수 없다 |

**정리 (사람)**

두 장치가 실수로 지우는 것을 막는다. `app/`을 적용했다면 그 폴더부터 지운다("정리(삭제) 방법" 7단계). 같은 VPC에 서브넷과 게이트웨이가 있어 VPC를 지울 수 없다. 동기화 작업과 앱의 Aurora 경로를 먼저 끈다. 그다음 "NRAG 앱·동기화 권한" 절의 "되돌리기"대로 권한을 먼저 걷는다. 클러스터·시크릿이 사라지면 `nrag-sync/`와 `vercel-oidc/`의 plan이 이름 조회에서 실패하기 때문이다.

- **`prevent_destroy`:** `main.tf`의 클러스터·writer 인스턴스·사용자 시크릿(NRAG, 원본 DB 로그인 역할)에 있다. 이것이 있으면 `terraform destroy`가 plan 단계에서 멈추고 아무것도 지우지 않는다. 지울 때만 `main.tf`에서 `lifecycle { prevent_destroy = true }` 블록 4개를 로컬에서 지운다. 이 수정은 커밋하지 않는다.
- **클러스터 삭제 보호:** 클러스터만 막고 인스턴스는 막지 않는다(AWS 문서 "Deleting Aurora DB clusters and DB instances"). 그래서 위 `prevent_destroy`를 함께 둔다. 아래 첫 명령으로 끈다.

- **주간 백업 볼트:** 복구 지점이 남아 있으면 볼트가 지워지지 않아 `destroy`가 중간에 멈춘다. 보관할 백업이 없는지 확인하고 AWS Backup 콘솔에서 볼트 `<owner>-nrag-aurora-weekly`의 복구 지점을 먼저 모두 지운다. **지운 백업은 되살릴 수 없다.**

저장소 루트에서 시작한다.

```powershell
cd infra\nrag-aurora
$o = "<owner>"
aws backup list-recovery-points-by-backup-vault --region ap-northeast-2 --backup-vault-name "$o-nrag-aurora-weekly" --query "length(RecoveryPoints)"   # 0이어야 한다
terraform plan -destroy   # prevent_destroy 블록을 지운 뒤. 27 to destroy여야 한다
aws rds modify-db-cluster --region ap-northeast-2 --db-cluster-identifier "$o-nrag-aurora" --no-deletion-protection --apply-immediately --query DBCluster.DeletionProtection
terraform destroy
```

`plan -destroy`가 `prevent_destroy` 오류로 멈추면 삭제 보호를 끄지 않는다. 블록을 먼저 지우고 다시 확인한다. 삭제 보호를 끄는 명령은 `false`를 출력해야 한다. `destroy`는 마지막 줄이 `Destroy complete! Resources: 27 destroyed.`여야 하고 10분 넘게 걸릴 수 있다.

클러스터를 지울 때 최종 스냅숏 `<owner>-nrag-aurora-final`이 생기고 자동 백업은 함께 지워진다. 이 스냅숏은 Terraform이 관리하지 않아 `destroy` 뒤에도 남고 저장 공간이 과금된다. 같은 이름의 스냅숏이 이미 있으면 클러스터 삭제가 실패한다. 데이터를 보관할 필요가 없어지면 직접 지운다.

```powershell
aws rds describe-db-cluster-snapshots --region ap-northeast-2 --db-cluster-snapshot-identifier "$o-nrag-aurora-final" --query "DBClusterSnapshots[].[DBClusterSnapshotIdentifier,SnapshotCreateTime]" --output text
aws rds delete-db-cluster-snapshot --region ap-northeast-2 --db-cluster-snapshot-identifier "$o-nrag-aurora-final" --query DBClusterSnapshot.Status   # 되돌릴 수 없다
```

끝나면 `main.tf`를 되돌린다(`git checkout -- main.tf`).

시크릿은 7일 복구 기간 뒤에 지워진다. 그동안 같은 이름으로 다시 만들 수 없다. 바로 다시 만들어야 할 때만 아래처럼 영구 삭제한다. **되돌릴 수 없다.** 리전과 전체 ARN을 꼭 넣는다. 리전을 빼면 CLI 기본 리전에서 같은 이름의 다른 시크릿을 지울 수 있다.

```powershell
# 1) 서울에서 삭제 예정 상태인 이 주인의 NRAG 시크릿 전체 ARN을 확인한다(DeletedDate가 있어야 한다)
aws secretsmanager list-secrets --region ap-northeast-2 --include-planned-deletion --filters "Key=name,Values=$o-nrag-" --query "SecretList[].[ARN,DeletedDate]" --output text
#    원본 DB 로그인 역할 시크릿은 "Key=name,Values=$o-cs-db-"로 찾는다
# 2) 확인한 ARN 하나씩 영구 삭제한다
$arn = '<위에서 확인한 전체 ARN>'
aws secretsmanager delete-secret --region ap-northeast-2 --secret-id $arn --force-delete-without-recovery
```

영구 삭제는 뒤에서 비동기로 끝난다(AWS DeleteSecret 문서). 1)을 다시 실행해 목록에서 사라진 것을 본 뒤에 같은 이름으로 다시 만든다.

## 일회성 DB 작업 (MEG-363)

사설망에 있는 Aurora에 마이그레이션을 적용하고, 덤프를 복원하고, 표를 대조하는 Fargate 작업이다. 사람이 필요할 때 `run-task`로 한 번씩 실행한다. 설계는 MEG-327 "Aurora 이전 설계 보고서 v1" 4.3절과 6절 3번이다. **이미지 push, apply, 실행은 사람이 승인한 뒤에 한다.** 배포 워크플로는 이 작업을 실행하지 않고, 배포 역할에는 그럴 권한도 없다.

**구성**

| 무엇 | 어디 |
|---|---|
| 이미지와 명령(`status`·`migrate`·`restore`·`verify`) | `db/Dockerfile`, `db/job/db-job.sh`. 명령과 규칙은 [db/README.md](../db/README.md) |
| ECR `<owner>-cs-db-job-<env>`, 작업 정의(같은 이름), 로그 그룹 `/ecs/<owner>-cs-db-job-<env>`(30일), 실행 역할 `<owner>-cs-db-job-<env>-execution` | `db-job/` |
| 보안 그룹 `<owner>-cs-app-db-job`과 5432 규칙 | `app/`(MEG-358). `db-job/`은 나가는 443 규칙 하나만 더한다 |
| DB·역할·예약을 만드는 SQL(`db/migrations/cluster/`)과 비밀번호 설정 | `nrag-db/apply.ps1`, `nrag-db/set-password.ps1` |

- **폴더를 나눈 까닭:** `app/`에 두면 앱을 적용할 때 이 변경이 plan에 섞인다. 따로 두면 앱을 건드리지 않고 만들고 지울 수 있다.
- **시크릿:** 실행 역할은 자기 환경의 `<owner>-cs-db-owner-<env>`와 `<owner>-cs-db-backup-<env>`만 읽는다. 마스터와 `authenticator` 시크릿은 읽지 못한다. 컨테이너에는 AWS 자격증명이 없다. 데이터를 옮기는 동안에만 덤프 버킷을 읽는 태스크 역할이 붙는다("데이터 이전"의 "덤프 버킷").
- **네트워크:** 들어오는 규칙과 포트가 없다. DB 서브넷에는 인터넷 경로가 없어 앱 서브넷에서 공인 IP로 실행하고, 이미지·시크릿·로그를 443으로 받는다.
- **TLS:** `verify-full`로 고정했다. 이미지에 넣은 서울 리전 RDS 인증서 묶음으로 서버를 확인한다.
- **비용(추정):** 실행하지 않을 때는 ECR 저장 공간(이미지당 약 0.2GB, USD 0.1 미만/월)뿐이다. 0.25 vCPU·0.5GB 태스크라 한 번 실행하는 비용은 1센트보다 작다.
- **시험:** `db-job/`의 `terraform test`(모의 공급자)와 `db/tests/test_db_job.py`(로컬 PostgreSQL 17). 실제 Aurora·ECS에서는 아직 실행하지 않았다.

**준비 (사람, 환경마다 한 번, 승인 뒤)**

먼저 "원본 DB 준비"(MEG-358)와 `pg_cron` 재시작이 끝나 있어야 한다. PowerShell 7.3 이상, 저장소 루트에서 시작한다. 출력에는 계정 ID가 있으므로 이슈나 PR에 옮기지 않는다.

1. **역할과 DB를 만든다.** `-DryRun`을 붙이면 보낼 문장만 볼 수 있다.
   ```powershell
   $o = "<owner>"; $e = "stg"
   $cluster = terraform -chdir=infra\nrag-aurora output -raw cluster_arn
   $master  = terraform -chdir=infra\nrag-aurora output -raw master_secret_arn
   $secrets = terraform -chdir=infra\nrag-aurora output -json app_db_user_secret_arns | ConvertFrom-Json
   $common  = @{ Environment = $e; Database = "postgres"; Owner = $o; ClusterArn = $cluster; SecretArn = $master }
   ./infra/nrag-db/apply.ps1 -File ../../db/migrations/cluster/00_roles.sql @common
   ./infra/nrag-db/apply.ps1 -File ../../db/migrations/cluster/01_database.sql @common
   ```
   두 파일은 문장마다 바로 확정되고, 다시 실행하면 "이미 있다"는 오류로 멈춘다. `[번호] 실패`가 나오면 원인을 고친 뒤, 그 문장부터 파일 순서대로 하나씩 보낸다. `{{env}}`는 환경 이름으로 바꾼다. 예:
   ```powershell
   aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql "REVOKE CONNECT, TEMPORARY ON DATABASE cs_$e FROM PUBLIC"
   ```
   끝나면 다른 환경의 역할이 이 DB에 접속할 수 없는지 확인한다. `false`가 나와야 한다. `true`면 위 `REVOKE`가 빠진 것이다.
   ```powershell
   aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql "SELECT has_database_privilege('public', 'cs_$e', 'CONNECT')" --query "records[0][0].booleanValue"
   ```
2. **비밀번호를 만들어 DB와 시크릿에 넣는다.** 세 번 모두 `3/3 Data API 접속 확인`이 나와야 한다.
   ```powershell
   foreach ($k in 'owner', 'authenticator', 'backup') {
     ./infra/nrag-db/set-password.ps1 -Kind $k -Environment $e -Owner $o -ClusterArn $cluster -MasterSecretArn $master -UserSecretArn $secrets."$k-$e"
   }
   ```
   비밀번호를 바꿀 때도 같은 명령을 쓴다. 앱이 PostgREST로 접속하기 시작한 뒤(4번 이슈)에 `authenticator`를 바꾸면 앱을 새로 배포해야 한다.
3. **AWS 리소스를 만든다.** `terraform.tfvars`에 `owner`와, 이미지를 만들 커밋(아래 "이미지 올리기"의 조건을 따른다)의 SHA 40자(`git rev-parse HEAD`)를 `image_tag`로 넣는다.
   ```powershell
   cd infra\db-job
   Copy-Item terraform.tfvars.example terraform.tfvars
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 7 to add, 0 to change, 0 to destroy.`가 나와야 한다(stg만일 때. ECR 1, 보관 규칙 1, 로그 그룹 1, 역할 1, 정책 1, 작업 정의 1, 443 규칙 1). 다르면 적용하지 말고 PR에 알린다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
4. **보안 그룹 규칙을 확인한다(읽기 전용).** 두 줄이 나와야 한다: 클러스터 보안 그룹으로 나가는 5432, `0.0.0.0/0`으로 나가는 443. 첫 열이 `False`(들어오는 규칙)인 줄이 있으면 실행하지 않는다.
   ```powershell
   $sg = (terraform output -raw network_configuration | ConvertFrom-Json).awsvpcConfiguration.securityGroups[0]
   aws ec2 describe-security-group-rules --region ap-northeast-2 --filters "Name=group-id,Values=$sg" --query "SecurityGroupRules[].[IsEgress,IpProtocol,FromPort,ToPort,CidrIpv4,ReferencedGroupInfo.GroupId]" --output text
   cd ..\..
   ```

**이미지 올리기 (사람, 마이그레이션이 바뀔 때마다)**

이미지에는 빌드한 커밋의 `db/migrations/*.sql`이 들어 있다. **`origin/staging`에 병합된 커밋에서만 만든다.** 병합 전 파일을 적용한 뒤 리뷰에서 내용이 바뀌면 해시가 달라져 이후 `migrate`가 모두 멈춘다. 커밋하지 않은 변경도 섞이지 않아야 한다. 태그는 덮어쓸 수 없다. 저장소 루트에서 실행한다.

```powershell
$o = "<owner>"; $e = "stg"   # 새 창이면 다시 정한다
git fetch origin staging
if ($LASTEXITCODE) { throw "origin/staging을 가져오지 못했다." }
git merge-base --is-ancestor HEAD origin/staging
if ($LASTEXITCODE) { throw "origin/staging에 병합된 커밋이 아니다." }
if (git status --porcelain db) { throw "db/에 커밋하지 않은 변경이 있다." }
$tag  = git rev-parse HEAD
$repo = (terraform -chdir=infra\db-job output -json ecr_repository_urls | ConvertFrom-Json).$e
aws ecr get-login-password --region ap-northeast-2 | docker login --username AWS --password-stdin $repo.Split('/')[0]
docker build --platform linux/amd64 --provenance=false -t "${repo}:$tag" db
docker push "${repo}:$tag"
```

`image_tag`가 `$tag`와 다르면 `terraform.tfvars`를 고쳐 다시 apply한다. 작업 정의 하나가 교체된다(`1 to add, 0 to change, 1 to destroy`). **덤프 버킷을 켠 동안에는 plan에 `aws_s3_bucket.dump`의 삭제나 새로 만들기가 없는지 본다.** `terraform.tfvars`는 작업 폴더마다 따로 있어, `dump_environments`가 없는 폴더에서 apply하면 버킷과 파일이 함께 지워진다. 인증서 묶음의 체크섬이 달라 빌드가 멈추면 `db/Dockerfile`의 설명을 따른다.

**실행 (사람)**

아래 함수를 붙여 넣고 명령을 하나씩 실행한다. 태스크가 끝날 때까지 기다린 뒤 로그와 종료 코드를 보여 준다. 비밀값을 명령이나 `overrides`에 넣지 않는다. CloudTrail과 태스크 정보에 남는다. 저장소 루트에서 실행한다.

```powershell
$o = "<owner>"; $e = "stg"   # 새 창이면 다시 정한다

function Invoke-DbJob([string[]] $Command) {
  $name = (terraform -chdir=infra\db-job output -json task_families | ConvertFrom-Json).$e
  $net  = terraform -chdir=infra\db-job output -raw network_configuration
  $over = @{ containerOverrides = @(@{ name = "db-job"; command = $Command }) } | ConvertTo-Json -Depth 5 -Compress
  $task = aws ecs run-task --region ap-northeast-2 --cluster "$o-cs-app" --launch-type FARGATE --task-definition $name `
    --network-configuration $net --overrides $over --query "tasks[0].taskArn" --output text
  if ($LASTEXITCODE -or $task -eq 'None') { throw "작업을 시작하지 못했다." }
  aws ecs wait tasks-stopped --region ap-northeast-2 --cluster "$o-cs-app" --tasks $task   # 최대 10분
  $waited = $LASTEXITCODE
  aws logs get-log-events --region ap-northeast-2 --log-group-name "/ecs/$name" --log-stream-name "job/db-job/$($task.Split('/')[-1])" `
    --start-from-head --query "events[].message" --output json | ConvertFrom-Json
  if ($waited) { throw "10분 안에 끝나지 않았다. 다시 실행하지 말고 ECS 콘솔에서 태스크 상태를 본다." }
  aws ecs describe-tasks --region ap-northeast-2 --cluster "$o-cs-app" --tasks $task --query "tasks[0].[containers[0].exitCode,stoppedReason]" --output text
}

Invoke-DbJob status    # 남은 파일을 먼저 본다
Invoke-DbJob migrate   # 끝에 "완료: 이력 N개", 종료 코드 0
Invoke-DbJob migrate   # "적용할 파일이 없다."
Invoke-DbJob verify    # 표 이름, 행 수, 체크섬
```

처음 `migrate`가 끝나면 7일 지난 대화를 지우는 예약을 만든다. 마지막 문장의 결과에 `agent-purge-expired-<env>` 한 행이 있고 `database`가 `cs_<env>`, `active`가 참이어야 한다. 아니면 대화가 지워지지 않고 계속 쌓인다. 새 창이면 준비 1단계에서 `$o`부터 `$common`까지 정하는 줄을 먼저 다시 실행한다(`apply.ps1` 두 줄은 빼고).

```powershell
./infra/nrag-db/apply.ps1 -File ../../db/migrations/cluster/02_purge_schedule.sql @common
```

**실패했을 때**

| 보이는 것 | 할 일 |
|---|---|
| `이 파일의 변경은 모두 취소됐고 이력에도 없다` | 취소를 DB에서 확인한 결과다. 아직 적용되지 않은 파일이므로 PR로 고치고, 새 이미지를 올려 다시 실행한다 |
| `변경이 일부나 전부 확정됐을 수 있다` | **다시 실행하지 않는다.** 아래 "확정됐을 수 있다고 나올 때"를 따른다 |
| `아무것도 보내지 않았다` | DB에 접속하지 못했다. 함께 나온 원인을 고치고 다시 실행한다 |
| `다른 실행이 먼저 적용했다` | 두 작업이 겹쳤다. `status`로 이력을 확인한다 |
| `쓸 수 없는 것이 있다` | 아무것도 적용되지 않았다. [db/README.md](../db/README.md)의 "쓸 수 없는 것"을 보고 PR로 고친다 |
| `적용한 뒤 내용이 바뀌었다` | 아무것도 적용되지 않았다. 파일을 되돌리고 바꿀 내용은 새 마이그레이션으로 만든다. 이력 표를 손으로 고치지 않는다(예외는 아래 절차의 4번뿐이다) |
| `이미지에 없다` | DB보다 오래된 이미지다. 최신 커밋의 이미지를 쓴다 |
| 로그가 없고 `stoppedReason`이 `CannotPullContainerError`·`ResourceInitializationError` | 이미지 태그, 시크릿 값, 443 규칙을 차례로 본다 |

**확정됐을 수 있다고 나올 때**

파일이 중간에 트랜잭션을 끝냈거나, `COMMIT` 무렵 연결이 끊긴 경우다. 원인을 확인할 때까지 `migrate`를 실행하지 않고 새 이미지도 올리지 않는다.

1. **도는 작업이 없는지 본다.** ECS 콘솔에서 이 작업의 태스크가 모두 멈췄는지 확인한다. 태스크가 멈춰도 DB 세션은 잠시 남아 뒤늦게 확정할 수 있으므로 세션도 본다. `0`이 나올 때까지 기다린 뒤 2번으로 간다. `$cluster`와 `$secrets`는 준비 1단계에서 정한 값이다.
   ```powershell
   aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $secrets."owner-$e" --database "cs_$e" --sql "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'cs-db-job' AND datname = current_database()" --query "records[0][0].longValue"
   ```
2. **이력을 본다.** `Invoke-DbJob status`에서 그 파일이 "적용함"에 있는지 적어 둔다. 이력만으로 결론을 내리지 않는다. 이력이 없어도 일부가 남았을 수 있다.
3. **파일이 만든 것이 DB에 있는지 모두 대조한다(읽기 전용).** 파일의 문장을 처음부터 보며 표·열·함수·권한·데이터를 하나씩 조회한다.
   ```powershell
   aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $secrets."owner-$e" --database "cs_$e" --sql "SELECT to_regclass('public.<표>') IS NOT NULL" --query "records[0][0].booleanValue"
   ```
4. **결과에 따라 처리한다.**

   | 이력 | 파일이 만든 것 | 할 일 |
   |---|---|---|
   | 있음 | 모두 있음 | 전부 확정됐다. 그대로 두고 `status`가 정상인지 본 뒤 다음 작업을 한다 |
   | 없음 | 하나도 없음 | 모두 취소됐다. 원인을 고치고 다시 실행한다 |
   | 어느 쪽이든 | 일부만 있음, 또는 이력과 맞지 않음 | 멈춘다. 확인한 내용을 이슈에 적고, 남은 것을 지우고 이력 한 줄도 지우는 SQL을 만들어 사람의 승인을 받은 뒤 실행한다. 한꺼번에 취소될 수 있게 `DO` 블록 하나로 쓴다. 그다음 파일을 PR로 고쳐 새 이미지로 적용한다 |

적용한 마이그레이션을 되돌리는 명령은 없다. 되돌리는 SQL을 새 마이그레이션으로 만든다.

**복원의 한계:** `restore`는 `/work`에 있는 `pg_dump -Fc --data-only --schema=public` 파일을 읽는다. `restore`는 버킷에서 파일을 받지 않으므로 Fargate에서는 아직 쓸 수 없고, 로컬 시험으로만 확인했다. 버킷에서 받는 명령은 `load`와 `verify <파일>`뿐이다. Supabase 데이터는 `restore`가 아니라 아래 "데이터 이전"으로 옮긴다.

**되돌리기:** 실행 중인 태스크가 없는지 보고 "정리(삭제) 방법" 7단계의 `db-job/` 부분을 따른다. DB에 적용한 내용은 남는다.

### 데이터 이전 (MEG-365)

> **아직 실제로 실행한 적이 없다.** 파일은 전용 비공개 S3 버킷에 암호화해 잠깐 두고 DB 작업이 받아 간다(2026-12-28 결정, MEG-370). 코드는 있지만 **버킷과 읽기 권한을 만드는 apply는 plan과 비용을 보고 따로 승인받는다.** 지금까지는 로컬 PostgreSQL 17, 가짜 S3, 합성 데이터로만 확인했다.

Supabase의 데이터를 사용자 ID를 바꿔 Aurora로 옮기고 대조한다. 사람이 승인된 전환일(또는 stg 연습일)에 순서대로 실행한다. 설계는 MEG-327 "Aurora 이전 설계 보고서 v1" 4.6절이고, 명령의 규칙은 [db/README.md](../db/README.md)의 "데이터 이전"에 있다.

**시작 조건**

1. Vercel 앱이 점검 모드다(MEG-356). [배포 가이드](../docs/deployment-guide.md#전환용-점검-모드-meg-356)의 "적용 확인(점검 모드)"과 "켠 뒤 기다리기"를 마쳤다. 5분은 켠 시각이 아니라 새 배포가 현재 배포가 된 때부터 센다.
2. 이미지 삭제 작업이 남지 않았다. 권한을 거두면 처리 결과를 기록할 수 없다. Supabase에서 `select count(*) from public.storage_delete_jobs where status <> 'done';`이 0이거나, 남은 것을 어떻게 할지 정했다.
3. Aurora에 `migrate`가 끝났고 `status`의 "남음"이 0개다. `rate_limit_counters`를 뺀 표가 모두 비어 있다.
4. 계정 이전의 `verify --mark`가 0으로 끝나 `mapping.csv`와 `mapping-env.txt`가 있다("계정 이전"). 그 뒤로 계정을 만들거나 지우지 않았고, 전환이 끝날 때까지 하지 않는다.

**파일**

"계정 이전"에서 권한을 본인만으로 줄인 폴더 `backend/.account-import/<env>/`에 둔다. 저장소, 이슈, PR, 채팅에 올리지 않는다.

| 파일 | 내용 | 지우는 때 |
|---|---|---|
| `data.dump` | `public`의 모든 데이터. 사용자 데이터가 들어 있다 | 대조가 맞고 AWS를 공개한 직후. 연습이나 이전을 중단하면 그날 |
| `source.txt` | 표 이름, 행 수, 체크섬 | `data.dump`와 같이 |
| `mapping.csv`, `mapping-env.txt` | 옛 ID와 새 ID, 대응표의 환경과 해시 | "계정 이전"의 표를 따른다(되돌리기 기간이 끝난 뒤) |
| S3 버킷에 올린 사본 | 위 파일 네 개 | 대조가 맞은 직후. 연습이나 이전을 중단하면 그날("덤프 버킷"의 "지우기") |
| Aurora의 `cs_import` 스키마 | 덤프와 대응표의 사본 | 공개한 뒤 `drop-import`로 |

**덤프 버킷 (MEG-370)**

데이터를 옮기는 동안에만 만들고, 끝나면 지운다. 환경마다 버킷이 하나이고 파일은 `<env>/` 아래에 둔다.

- **올리기, 지우기:** `dump_admin_arns`에 든 관리자만 한다. 다른 주체와 TLS가 아닌 요청은 버킷 정책이 거부한다. 파일 이름, 크기, 시각의 목록은 막지 않으므로 S3 권한이 넓은 계정 안의 다른 사용자가 볼 수 있다.
- **읽기:** 그 환경의 DB 작업 역할만 한다. 이 역할은 목록을 보거나 쓰거나 지울 수 없다.
- **받는 파일:** `load`는 `data.dump`, `mapping.csv`, `mapping-env.txt`를, `verify source.txt`는 `source.txt`를 받는다. 이름은 바꿀 수 없다.
- **자동 삭제:** 1일이 지나면 S3가 지운다. 실제로 지워지기까지 하루 넘게 더 걸릴 수 있으므로 직접 지우는 것을 대신하지 않는다.
- **남는 위험:** 공용 실습 계정이라 IAM이나 S3 권한이 넓은 다른 관리자는 버킷 정책을 바꾸거나 DB 작업의 태스크 역할을 써서 덤프를 읽을 수 있다. 정책 변경, 역할 변경, 태스크 실행은 CloudTrail에 남지만 **파일을 읽은 기록은 남지 않는다.** 그래서 대조가 끝나면 바로 지운다.

만들기 (사람이 승인한 뒤, 저장소 루트에서)

1. AWS CLI가 든 이미지를 올린다. MEG-370이 병합된 커밋으로 "이미지 올리기"를 실행하고 `terraform.tfvars`의 `image_tag`를 바꾼다. 이전 이미지는 버킷에서 파일을 받지 못한다.
2. `infra/db-job/terraform.tfvars`에 아래 두 줄을 더한다. ARN은 파일을 올리고 지울 본인의 것이다. SSO로 로그인했으면 "DB·이미지 백업" 절의 `backup_admin_arns`처럼 경로가 들어간 역할 ARN을 넣는다.
   ```hcl
   dump_environments = ["stg"]
   dump_admin_arns   = ["<내 ARN>"]
   ```
3. 계획을 보고 적용한다.
   ```powershell
   cd infra\db-job
   terraform plan "-out=plan.tfplan"
   ```
   DB 작업이 한 환경에만 있으면 `Plan: 10 to add, 0 to change, 1 to destroy.`가 나와야 한다. 더하는 것은 버킷과 설정 7개, 역할과 정책 2개, 새 작업 정의 1개이고, 지우는 것은 이전 작업 정의다. DB 작업이 두 환경에 있고 `image_tag`도 함께 바꾸면 다른 환경의 작업 정의도 교체되어 `11 to add, 0 to change, 2 to destroy`다. 그 밖의 리소스가 바뀌거나 지워지면 적용하지 않는다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   cd ..\..
   ```
4. 버킷 설정을 확인한다(읽기 전용). `$b`는 이슈, PR, 채팅에 옮기지 않는다.
   ```powershell
   $e = "stg"
   $b = (terraform -chdir=infra\db-job output -json dump_bucket_names | ConvertFrom-Json).$e
   if (-not $b) { throw "이 환경의 덤프 버킷이 없다." }
   aws s3api get-public-access-block --bucket $b                # 네 값이 모두 true
   aws s3api get-bucket-policy-status --bucket $b               # IsPublic이 false
   aws s3api get-bucket-encryption --bucket $b                  # AES256
   aws s3api get-bucket-versioning --bucket $b                  # Enabled가 나오지 않는다
   aws s3api get-bucket-lifecycle-configuration --bucket $b     # Days 1, DaysAfterInitiation 1
   aws s3api list-objects-v2 --bucket $b --region ap-northeast-2 --endpoint-url http://s3.ap-northeast-2.amazonaws.com   # AccessDenied여야 한다(TLS가 아닌 요청)
   aws s3api list-objects-v2 --bucket $b --query "length(Contents || ``[]``)"      # 0
   ```
   DB 작업 역할의 권한도 계산해 본다. 파일마다 `GetObject`, `PutObject`, `DeleteObject` 순서로 나온다. **`allowed`는 첫 파일의 `GetObject` 하나뿐이고 나머지는 모두 `implicitDeny`여야 한다.** 이 명령은 역할의 IAM 정책만 보고 버킷 정책은 보지 않는다.
   ```powershell
   $o = "<owner>"; $other = if ($e -eq "stg") { "prd" } else { "stg" }
   $role = aws iam get-role --role-name "$o-cs-db-job-$e-task" --query Role.Arn --output text
   foreach ($key in "$b/$e/data.dump", "$o-cs-db-dump-$other/$other/data.dump") {
     aws iam simulate-principal-policy --policy-source-arn $role --action-names s3:GetObject s3:PutObject s3:DeleteObject `
       --resource-arns "arn:aws:s3:::$key" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text
   }
   aws iam simulate-principal-policy --policy-source-arn $role --action-names s3:ListBucket `
     --resource-arns "arn:aws:s3:::$b" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text
   ```
5. **실제 덤프를 올리기 전에** 합성 파일로 DB 작업이 읽는지 본다. `verify`는 DB를 바꾸지 않는다. `Invoke-DbJob`은 "일회성 DB 작업"의 "실행"에 있는 함수다.
   ```powershell
   Invoke-DbJob verify, source.txt      # "받지 못했다", 종료 코드 1. 로그에 버킷 이름이 없어야 한다
   Set-Content "$env:TEMP\source.txt" "notes|0|-"
   aws s3 cp "$env:TEMP\source.txt" "s3://$b/$e/source.txt" --only-show-errors
   Invoke-DbJob verify, source.txt      # "받음: source.txt". 합성 파일이라 대조는 틀리고 종료 코드는 1이다
   aws s3 rm "s3://$b/$e/source.txt"; Remove-Item "$env:TEMP\source.txt"
   ```

지우기 (대조가 맞은 직후. 연습이나 이전을 중단하면 그날)

```powershell
$e = "stg"
$b = (terraform -chdir=infra\db-job output -json dump_bucket_names | ConvertFrom-Json).$e
if (-not $b) { throw "이 환경의 덤프 버킷이 없다." }
aws s3 rm "s3://$b/$e/" --recursive
aws s3api list-objects-v2 --bucket $b --query "length(Contents || ``[]``)"          # 0
aws s3api list-multipart-uploads --bucket $b --query "length(Uploads || ``[]``)"    # 0. 아니면 abort-multipart-upload로 지운다. 그대로 두면 1일 뒤 자동 삭제 대상이 된다
```

리소스 정리 (이전이나 연습이 끝난 뒤)

1. **위 "지우기"를 먼저 실행해 파일이 0개인지 본다.** 정리할 때는 버킷 정책이 버킷보다 먼저 지워진다. 파일이 남아 있으면 버킷이 비워질 때까지 S3 권한이 넓은 계정 안의 다른 사용자가 읽을 수 있고, 도중에 apply가 실패하면 그 상태가 이어진다.
2. 실행 중인 DB 작업이 없는지 본다.
3. `terraform.tfvars`에서 `dump_environments`와 `dump_admin_arns`를 지운 뒤 plan과 apply를 다시 한다. 한 환경만 켰다면 `Plan: 1 to add, 0 to change, 10 to destroy.`가 나와야 한다. **삭제 목록에 `aws_s3_bucket.dump`가 없으면 적용하지 않는다.** DB 작업, 로그, 이미지는 남는다.
4. `aws s3api head-bucket --bucket $b`로 확인한다. `404`면 끝난 것이다. `403`이나 정상 응답이면 버킷이 남아 있다.

파일을 지우는 것을 잊어도 버킷과 함께 지워지게 해 두었다(`force_destroy`). 잊었을 때의 대비일 뿐이므로 1번을 건너뛰지 않는다. `load`나 대조가 끝나기 전에 정리했다면 처음부터 다시 만들고 PC의 원본을 올린다.

**실행 순서**

저장소 루트의 PowerShell 7.3 이상에서 실행한다. `$env:SUPABASE_DB_URL`은 옮길 환경의 `postgres` 역할 연결 문자열이다. **어느 환경의 것인지 스크립트는 알 수 없으므로 직접 확인한다.**

```powershell
$o = "<owner>"; $e = "stg"
$dir = "$PWD\backend\.account-import\$e"
function Invoke-Source([string] $Command) {
  docker run --rm -e SUPABASE_DB_URL -v "${dir}:/out" -v "$PWD\db:/db:ro" postgres:17 sh -c $Command
  if ($LASTEXITCODE) { throw "실패했다. 다음 단계로 가지 않는다." }
}
function Show-LocalHash([string[]] $Names) {   # 지금 PC에 있는 파일의 sha256 앞 12자리
  foreach ($f in $Names) { "$f $((Get-FileHash "$dir\$f").Hash.Substring(0, 12).ToLower())" }
}
```

1. **Supabase의 쓰기를 막는다.** 결과는 `거둔 권한 수|끈 예약 수`다. 예약 수가 1 이상이어야 한다. 0이면 대화 정리 예약을 찾지 못한 것이므로 멈추고 확인한다.
   ```powershell
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -v ON_ERROR_STOP=1 -f /db/supabase/freeze.sql'
   ```
   잠금을 10초 안에 얻지 못했다는 오류가 나면 아무것도 바뀌지 않은 것이다. 잠시 뒤 다시 실행한다. 이제부터 아래 셋을 하지 않는다. 이 SQL은 이것들을 막지 못한다.
   - `postgres` 역할로 쓰기(SQL Editor, 노트 가져오기 등)
   - Supabase 대시보드나 API에서 Auth 계정 지우기. `public`의 그 사용자 행도 함께 지워진다
   - 되돌리기 기간에 Supabase의 권한 바꾸기. `unfreeze.sql`이 `freeze.sql`을 실행할 때의 쓰기 권한으로 되돌린다
2. **원본의 체크섬을 뽑는다(읽기 전용).** 표 26줄이 나와야 한다. 원격 Supabase에는 웹 검색 스키마(MEG-388)를 넣지 않으므로 이 이전에는 그 전 커밋으로 만든 `db-job` 이미지만 쓴다. 뒤에 만든 이미지는 구조가 달라 `load`가 멈춘다.
   ```powershell
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -f /db/job/checksums.sql -o /out/source.txt'
   (Get-Content "$dir\source.txt").Count
   ```
3. **데이터를 덤프한다.** 옛 비밀번호 해시가 든 `auth`는 넣지 않는다. 다른 스키마가 섞인 덤프는 `load`가 거부한다.
   ```powershell
   Invoke-Source 'pg_dump "$SUPABASE_DB_URL" -Fc --data-only --schema=public --exclude-table-data=public.rate_limit_counters -f /out/data.dump'
   ```
4. **파일 네 개를 덤프 버킷에 올린다.** 버킷은 위 "덤프 버킷"에서 미리 만든다. 1일이 지나면 지워지므로 6단계까지 같은 날 끝낸다. 넘겼으면 다시 올린다. **덤프나 대응표를 새로 만들었을 때도 네 파일을 모두 다시 올린다.**
   ```powershell
   $b = (terraform -chdir=infra\db-job output -json dump_bucket_names | ConvertFrom-Json).$e
   if (-not $b) { throw "이 환경의 덤프 버킷이 없다." }
   foreach ($f in 'data.dump', 'mapping.csv', 'mapping-env.txt', 'source.txt') {
     aws s3 cp "$dir\$f" "s3://$b/$e/$f" --only-show-errors
     if ($LASTEXITCODE) { throw "$f 을 올리지 못했다." }
     $size = aws s3api head-object --bucket $b --key "$e/$f" --query ContentLength --output text
     if ($size -ne (Get-Item "$dir\$f").Length) { throw "$f 의 크기가 다르다." }
   }
   ```
5. **Aurora의 대화 정리 예약을 끄고, 넣고 옮긴다.** 예약은 매일 03:00 KST에 7일 지난 대화를 지운다. `move`와 `verify` 사이에 돌면 대조가 틀린다. `$common`은 "일회성 DB 작업"의 준비 1단계에서 정한 값이고, `Invoke-DbJob`은 위 "실행"의 함수다. `$common`의 환경이 `$e`와 같은지 먼저 본다.
   ```powershell
   ./infra/nrag-db/apply.ps1 -File ../../db/aurora/purge-off.sql @common    # active가 false인 한 행
   Invoke-DbJob load, data.dump, mapping.csv    # "임시 스키마에 넣었다."
   Show-LocalHash data.dump, mapping.csv, mapping-env.txt
   ```
   **여기서 멈추고 `load` 로그의 `받음:` 세 줄과 `Show-LocalHash`의 값이 같은지 본다.** 다르면 새로 만든 파일을 올리지 않은 것이다. `drop-import`를 실행하고 4단계부터 다시 한다. 버킷의 옛 파일끼리는 서로 맞아 `대조 일치`까지 나오므로, 올릴 때가 아니라 지금 PC에 있는 파일과 비교해야 한다. 같으면 옮긴다.
   ```powershell
   Invoke-DbJob move                            # 표마다 행 수, 옮기지 않은 표, "이전 완료."
   ```

   `updated 0 rows` 오류면 예약이 아직 없는 것이다. 그대로 진행하고, 6단계 뒤에 `purge-on.sql` 대신 `db/migrations/cluster/02_purge_schedule.sql`로 예약을 만든다.
6. **대조한다.** `대조 일치`와 종료 코드 0이 나와야 하고, `받음: source.txt`의 값도 지금 PC에 있는 파일의 값과 같아야 한다. 다르면 공개하지 않는다. **맞으면 예약을 다시 켠다.** 켜지 않으면 7일 지난 대화가 계속 쌓인다. 이전을 중단할 때도 켠다.
   ```powershell
   Invoke-DbJob verify, source.txt
   Show-LocalHash source.txt                    # 로그의 "받음: source.txt"와 같은지 본다
   ```
   ```powershell
   ./infra/nrag-db/apply.ps1 -File ../../db/aurora/purge-on.sql @common     # active가 true인 한 행
   ```
   **대조가 맞으면 버킷의 파일을 바로 지운다**("덤프 버킷"의 "지우기"). 다시 옮겨야 하면 PC의 원본을 다시 올린다.
7. **사람이 결과를 확인하고 AWS를 공개한다.** 공개한 뒤에는 `verify`가 원본과 달라지는 것이 정상이다.
8. **임시 스키마와 파일을 지운다.** 6단계가 끝나기 전에는 지우지 않는다. 지우면 ID를 되돌려 비교할 수 없다.
   ```powershell
   Invoke-DbJob drop-import
   Remove-Item "$dir\data.dump", "$dir\source.txt"
   ```
   **버킷과 읽기 역할도 지운다.** "덤프 버킷"의 "리소스 정리"를 따른다.

**멈췄을 때**

`모두 취소됐다`가 나오면 `public`은 그대로다. 문제에는 표·열 이름과 개수만 나온다. **아래에서 덤프나 대응표를 새로 만들었으면 `load` 전에 4단계로 네 파일을 모두 다시 올린다.** 올리지 않으면 버킷의 옛 파일이 들어간다.

| 보이는 것 | 할 일 |
|---|---|
| 파일을 올리거나 지울 때 `AccessDenied` | `dump_admin_arns`에 내 ARN이 없거나 틀렸다. `terraform.tfvars`의 ARN을 고쳐 plan과 apply를 다시 한다. plan은 버킷 정책 하나를 고치는 것(`1 to change`)이어야 한다 |
| `… 을 버킷에서 받지 못했다` | DB에는 접속하지 않았다. 파일을 올렸는지, 1일이 지나 지워졌는지, `$e`가 맞는지 본다. 파일이 있으면 "덤프 버킷"의 apply가 끝났는지 본다. 파일이 없을 때와 권한이 없을 때를 로그로는 구분할 수 없다 |
| `버킷에서는 … 만 받는다` | 파일 이름을 바꾸지 않고 `load, data.dump, mapping.csv`와 `verify, source.txt`로 실행한다 |
| `/work 에 그 파일이 없다` | 버킷을 쓰지 않는 작업 정의이거나 이전 이미지다. "덤프 버킷"의 만들기 1~3단계를 확인한다 |
| `대응표에 …`(중복, 형식, 머리글) | `mapping.csv`를 손으로 고치지 않는다. "계정 이전"의 `map`과 `verify --mark`를 다시 실행한다 |
| `대응표는 … 환경의 것인데 …` | 다른 환경의 파일이다. `$e`, `$dir`, 올린 파일을 확인한다. 표지를 손으로 고치지 않는다 |
| `환경 표지…가 없다`, `이 대응표의 것이 아니다` | "계정 이전"의 `verify --mark`를 다시 실행하고 4단계로 네 파일을 모두 다시 올린다 |
| `덤프에만 있는 …`, `대상에만 있는 …` | 두 DB의 구조가 다르다. 빠진 마이그레이션을 찾아 적용하고 덤프부터 다시 한다 |
| `임시 스키마 cs_import가 이미 있다` | 먼저 넣은 것이 맞으면 `move`로 간다. 새 덤프나 대응표로 바꾸려면 `drop-import` 뒤 `load`를 다시 한다 |
| `대응표에 없는 사용자`, `대응표에만 있고 덤프에 없는 사용자` | 대응표와 덤프의 시점이나 환경이 다르다. 계정 이전의 `export`부터 다시 해 대응표를 만들고, **4단계로 네 파일을 모두 다시 올린 뒤** `drop-import` → `load` → `move`를 실행한다 |
| `대상 표가 비어 있지 않다` | 이미 옮겼는지 `verify`로 먼저 확인한다. `move`가 넣은 것이면 아래 "다시 옮기기"를 따른다. 다른 행이 있으면 누가 넣었는지 찾는다. 지우는 것은 사람이 승인한다 |
| `형식이 예상과 다른 값`, `앞부분이 그 행의 사용자와 다른 값` | 앱이 만들지 않은 원장 행이다. Supabase에서 그 행을 읽어 출처를 확인하고 이슈에 개수를 남긴다. 처리 방법은 사람이 정한다 |
| `계정이 지워진 사용자 N명의 옛 ID` | 계정을 지우면 원장의 `user_id`는 비지만 키에는 옛 ID가 남는다. Supabase에서 아래 SQL로 N을 확인하고, 맞으면 `Invoke-DbJob move, N`으로 실행한다. 그 사람들의 ID는 아무 계정과도 이어지지 않는 임의의 값으로 바뀐다 |
| `옛 사용자 ID가 든 행 …` | 노트 본문처럼 바꾸는 방법이 정해지지 않은 자리에 ID가 있다. 값을 읽어 보고 원본을 고칠지, 변환을 더할지 사람이 정한다 |
| `load 뒤에 바뀐 열` | `drop-import` 뒤 덤프부터 다시 한다 |
| `트리거나 규칙`, `시퀀스`, `서로 참조해` | 새 마이그레이션이 이 도구의 가정을 깼다. PR로 `db/job/move.sql`을 고친다 |
| `확정됐는지 알 수 없다` | 위 "확정됐을 수 있다고 나올 때" 1단계로 도는 세션이 없는지 본 뒤 `verify`를 실행한다. 트랜잭션이 하나라 일부만 남는 경우는 없다. 행이 모두 0이면 취소된 것이므로 다시 실행하고, 행이 있으면 옮긴 것이므로 6단계로 간다. `load`였다면 다시 실행한다. 이미 들어갔으면 `이미 있다`로 멈춘다 |
| `대조 값이 다르다` | 공개하지 않는다. `다른 표`를 이슈에 적는다. 1단계 뒤에 원본이 바뀌었는지 보려면 2단계를 다시 실행해 두 `source.txt`를 비교한다. `ai_conversations`, `ai_conversation_selections`, `ai_turns`, `ai_turn_sources`만 다르면 5단계에서 Aurora의 정리 예약을 끄지 않았는지 본다. 원인을 고친 뒤 "다시 옮기기"를 따른다 |
| `다음 번호가 이미 있는 번호와 겹친다` | 새 행을 넣으면 번호가 겹쳐 실패한다. 공개하지 않는다. 옮긴 뒤 누가 시퀀스를 바꿨는지 확인하고 "다시 옮기기"를 따른다 |

**다시 옮기기 (공개하기 전에만)**

`move`가 확정된 뒤 대조가 틀렸거나, stg에서 다시 연습할 때 쓴다. **옮긴 데이터를 지우므로 사람이 승인한 뒤 실행한다. AWS를 공개한 뒤에는 쓰지 않는다.** 앱이 쓴 데이터까지 지워지고 되돌릴 수 없다.

1. AWS를 공개하지 않았는지 확인한다. 이슈에 승인한 사람과 까닭을 남긴다.
2. 환경 이름을 직접 적어 실행한다. `move`가 넣은 표를 비우고 시퀀스를 처음으로 돌린다. 마이그레이션 이력은 남는다.
   ```powershell
   Invoke-DbJob empty-target, stg
   ```
3. 같은 덤프로 다시 하면 5단계의 `move`부터 한다. 버킷의 파일을 이미 지웠으면 `verify` 전에 4단계로 다시 올린다. 덤프나 대응표를 바꾸면 **4단계로 네 파일을 모두 다시 올리고**, `Invoke-DbJob drop-import`를 실행한 뒤 `load`부터 한다. 올리지 않으면 버킷의 옛 파일이 들어가고 `대조 일치`까지 나올 수 있다. **순서를 바꾸지 않는다.** `cs_import`를 먼저 지우면 `empty-target`을 쓸 수 없다.

| 보이는 것 | 할 일 |
|---|---|
| `move 뒤에 생기거나 고쳐진 행` | 앱이나 사람이 쓴 데이터일 수 있다. 비우지 않는다. 로그인만 해도 `rate_limit_counters`에 나온다. 어떤 행인지 확인하고 처리 방법은 사람이 정한다 |
| `move가 넣은 기록이 없다`, `cs_import가 없다` | 이 작업이 넣은 데이터인지 알 수 없어 멈춘 것이다. 처리 방법은 사람이 정한다 |

지워진 계정 수를 확인하는 SQL(Supabase, 읽기 전용):

```sql
select count(distinct left(l.idempotency_key, 36)) from public.ai_usage_ledger l
where l.user_id is null and not exists (select from public.profiles p where p.user_id::text = left(l.idempotency_key, 36));
```

**되돌리기 (Supabase로 돌아가기)**

1. AWS 앱을 점검 모드로 바꿔 쓰기를 막는다. 전환 뒤 AWS에 쌓인 기록은 Supabase로 돌아가지 않는다.
2. Supabase의 권한과 예약을 되살린다. `t`가 나와야 한다. 오류가 나면 모두 취소되고 적어 둔 권한이 남으므로 원인을 고쳐 다시 실행한다.
   ```powershell
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -v ON_ERROR_STOP=1 -f /db/supabase/unfreeze.sql'
   ```
3. 예약이 켜졌는지 본다. `agent-purge-expired`가 `t`여야 한다.
   ```powershell
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -c "select jobname, active from cron.job"'
   ```
4. Vercel 점검 모드를 푼다. Supabase에는 옛 사용자 ID가 그대로 있어 ID를 되돌리지 않는다.

`freeze.sql`은 원래 권한을 Supabase의 `cs_freeze` 스키마에 적어 둔다. 되돌리기 기간(2주)이 끝날 때까지 지우지 않는다. 연습에서는 두 SQL을 모두 실행해 본다.

> **사람 결정 필요: 되돌리기 기간의 대화 보관.** `freeze.sql`이 Supabase의 정리 예약을 끄므로, 되돌리기 기간(2주) 동안 Supabase에 남은 CS Agent 대화는 7일 보관 기준을 넘긴다. 받아들일지, 따로 지울지 아직 정하지 않았다. 코드와 문서로만 확인했다.

## NRAG 앱·동기화 권한 (MEG-306)

노트 의미 검색의 IAM 권한이다. 설계 v0.3 5절과 결정 A1·A8을 따른다. 기존 앱 역할에는 질의 권한을 더하고(`vercel-oidc/nrag.tf`), 동기화 작업용 역할은 새 폴더 `nrag-sync/`에 둔다. 동기화 작업과 검색기 코드는 이 절에 없고 다음 PR에서 따로 올린다.

**구성**

| 주체 | 허용 | 리소스 |
|---|---|---|
| 앱 prd 역할 `<owner>-vercel-bedrock-prd` | `rds-data:ExecuteStatement`, `secretsmanager:GetSecretValue`, `bedrock:InvokeModel` | 클러스터, 시크릿 `<owner>-nrag-reader-prd`, 서울 Titan V2 |
| 앱 preview 역할 `<owner>-vercel-bedrock-preview` | 같음 | 클러스터, 시크릿 `<owner>-nrag-reader-stg`, 서울 Titan V2 |
| 동기화 역할 `<owner>-nrag-sync-<env>` | `rds-data:ExecuteStatement`·`BatchExecuteStatement`, `secretsmanager:GetSecretValue`, `bedrock:InvokeModel` | 클러스터, 시크릿 `<owner>-nrag-writer-<env>`, 서울 Titan V2 |

- **경계:** Data API 권한은 클러스터 단위다. 어느 DB·DB 사용자로 실행할지는 시크릿이 정하므로 시크릿을 나눠 준다. 앱 역할에는 writer 시크릿이 없고, 동기화 역할에는 reader 시크릿과 다른 환경 시크릿이 없다.
- **Preview 한계(A8):** Preview 역할은 PR 미리보기 배포도 맡을 수 있다("Vercel OIDC 역할" 절). 그래서 stg 질의 시크릿만 준다. 노출되는 것은 공개 노트의 벡터와 해시뿐이다.
- **동기화 역할 신뢰:** 이 저장소의 GitHub Environment `nrag-sync-<env>`에서 온 토큰만 받는다(`sub` = `repo:<owner@ID/name@ID>:environment:nrag-sync-<env>`). GitHub OIDC 공급자는 `github-oidc/`가 만든 것을 조회해 쓴다.
- **Titan:** 서울(`ap-northeast-2`) 기반 모델 ARN 하나만, `aws:RequestedRegion` 조건과 함께 준다(A1). 생성 모델(도쿄 글로벌 추론 프로필) 권한은 바뀌지 않는다.
- **ARN 참조:** 클러스터·시크릿·GitHub 공급자를 이름으로 찾는 data source로 읽는다. ARN에 계정 ID가 있어 변수나 커밋에 두지 않는다. 그래서 `nrag-aurora/`를 적용한 뒤에만 두 폴더의 plan이 된다. 정책에는 apply 때 찾은 시크릿 ARN(끝의 임의 6자 포함)이 들어간다. NRAG 시크릿을 지우고 다시 만들었으면 두 폴더를 다시 plan·apply한다. 그러지 않으면 Data API 호출이 `AccessDeniedException`으로 실패한다.
- 트랜잭션 API(`BeginTransaction` 등)는 주지 않았다. 동기화는 없는 문단만 넣고 사라진 문단만 지워 다시 실행해도 결과가 같다(설계 4.2절).

**적용 순서 (사람, 로컬)**

`nrag-aurora/` 적용, 스키마 적용, 비밀번호 설정이 끝나 있어야 한다. Infra CD는 두 폴더를 실행하지 않는다. 저장소 루트에서 시작한다.

1. 앱 역할에 질의 권한을 더한다.
   ```powershell
   cd infra\vercel-oidc
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 2 to add, 0 to change, 0 to destroy.`(역할 정책 `nrag-query` 2개)가 나와야 한다. change나 destroy가 있으면 적용하지 말고 PR에 알린다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   cd ..
   ```
2. **역할을 만들기 전에** GitHub Environment `nrag-sync-stg`·`nrag-sync-prd`를 만들고 배포 브랜치 규칙을 건다(필수). 역할 신뢰 정책은 Environment 이름만 본다. 브랜치는 이 규칙이 막는다. 워크플로가 없는 Environment를 가리키면 GitHub가 보호 없이 새로 만든다. 그래서 규칙 없이 역할부터 있으면 아무 브랜치의 워크플로나 prd writer 권한을 얻는다.
   - 저장소 **Settings → Environments → New environment**로 둘을 만든다.
   - **Deployment branches and tags**를 **Selected branches and tags**로 바꾼다. `nrag-sync-prd`는 `main`만, `nrag-sync-stg`는 `main`·`staging`만 넣는다. 예약 실행은 기본 브랜치(`main`)에서만 돈다.
   - 필수 승인자는 두지 않는다. 두면 하루 1회 실행이 승인을 기다리며 멈춘다.
   - 확인: 아래 두 명령이 각각 `main` 한 줄, `main`·`staging` 두 줄만 내야 한다. 빈 결과면 규칙이 없는 것이니 다음 단계로 가지 않는다.
   ```powershell
   gh api repos/wnstjd5408/cs-training/environments/nrag-sync-prd/deployment-branch-policies --jq '.branch_policies[].name'
   gh api repos/wnstjd5408/cs-training/environments/nrag-sync-stg/deployment-branch-policies --jq '.branch_policies[].name'
   ```
3. 동기화 역할을 만든다.
   ```powershell
   cd nrag-sync
   Copy-Item terraform.tfvars.example terraform.tfvars   # owner를 채운다
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 4 to add, 0 to change, 0 to destroy.`(역할 2, 역할 정책 2)가 나와야 한다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform output role_arns   # GitHub Environment의 AWS_ROLE_ARN. 이슈·PR에 옮기지 않는다
   cd ..
   ```
4. 경계를 확인한다(읽기 전용). 역할마다 자기 시크릿만 `allowed`이고 나머지 셋은 `implicitDeny`여야 한다. 시크릿 하나씩 따로 시험하므로 결과 순서에 기대지 않는다. 출력에는 ARN이 없고, 명령 안에서만 ARN을 쓴다.
   ```powershell
   $o = "<owner>"
   $acct = aws sts get-caller-identity --query Account --output text
   $names = 'reader-stg', 'reader-prd', 'writer-stg', 'writer-prd'
   $s = @{}; foreach ($n in $names) { $s[$n] = aws secretsmanager describe-secret --region ap-northeast-2 --secret-id "$o-nrag-$n" --query ARN --output text }
   if (-not $acct -or ($names | Where-Object { -not $s[$_] })) { throw "계정이나 시크릿 ARN을 읽지 못했다" }
   # 역할 이름 접미사 = allowed여야 하는 시크릿
   $own = [ordered]@{ 'vercel-bedrock-prd' = 'reader-prd'; 'vercel-bedrock-preview' = 'reader-stg'; 'nrag-sync-stg' = 'writer-stg'; 'nrag-sync-prd' = 'writer-prd' }
   foreach ($role in $own.Keys) {
     $line = foreach ($n in $names) {
       $d = aws iam simulate-principal-policy --policy-source-arn "arn:aws:iam::${acct}:role/$o-$role" --action-names secretsmanager:GetSecretValue `
         --resource-arns $s[$n] --query "EvaluationResults[0].EvalDecision" --output text
       $ok = if ($n -eq $own[$role]) { $d -eq 'allowed' } else { $d -ne 'allowed' }
       "$n=$d$(if (-not $ok) { ' (틀림)' })"
     }
     "${role}: $($line -join ', ')"
   }
   ```
   `(틀림)`이 하나라도 있으면 Vercel·GitHub 값을 넣지 말고 PR에 알린다.
5. GitHub Environment 2개에 비밀값·변수를 넣는다(아래 표). `AWS_ROLE_ARN`은 3단계 `role_arns` 출력에서 가져온다.
6. Vercel 환경변수를 넣는다(아래 표). Production에는 prd 값, Preview에는 Git Branch `staging`에만 stg 값을 넣는다. Preview 공통값으로 넣지 않는다. 앱은 검색기 PR이 배포된 뒤에 이 값을 읽는다.
7. 두 폴더에서 `terraform plan`이 `No changes.`인지 확인한다.

**Vercel 환경변수 (검색기가 읽는다)**

| 이름 | Production | Preview(Git Branch `staging`만) | 값 얻는 곳 |
|---|---|---|---|
| `NRAG_CLUSTER_ARN` | 클러스터 ARN | 같은 값 | `terraform -chdir=infra/nrag-aurora output -raw cluster_arn` |
| `NRAG_SECRET_ARN` | `reader-prd` 시크릿 ARN | `reader-stg` 시크릿 ARN | `terraform -chdir=infra/nrag-aurora output -json db_user_secret_arns` |
| `NRAG_DATABASE` | `nrag_prd` | `nrag_stg` | 고정 |
| `NRAG_REGION` | `ap-northeast-2` | `ap-northeast-2` | 고정(`nrag_region`) |

- 임베딩 모델 ID는 환경변수로 두지 않는다. 코드 상수 `amazon.titan-embed-text-v2:0`이 IAM의 `nrag_embedding_model_id`와 같아야 하고, 문단 임베딩과도 같아야 한다(A1). 바꾸려면 IAM·코드·동기화를 함께 바꾼다.
- 기능 플래그 이름은 검색기 PR이 정한다. 역할 전환은 기존 `AWS_ROLE_ARN`을 그대로 쓴다.
- 값을 넣거나 바꾼 뒤에는 그 환경을 다시 배포한다.

**GitHub Environment (동기화 워크플로가 읽는다)**

| 이름 | 종류 | `nrag-sync-stg` | `nrag-sync-prd` |
|---|---|---|---|
| `AWS_ROLE_ARN` | 비밀값 | `role_arns` 출력의 `stg` | `role_arns` 출력의 `prd` |
| `NRAG_CLUSTER_ARN` | 비밀값 | 클러스터 ARN | 같은 값 |
| `NRAG_SECRET_ARN` | 비밀값 | `writer-stg` 시크릿 ARN | `writer-prd` 시크릿 ARN |
| `NRAG_DATABASE` | 변수 | `nrag_stg` | `nrag_prd` |
| `NRAG_REGION` | 변수 | `ap-northeast-2` | `ap-northeast-2` |
| `NRAG_NOTES_API_URL` | 변수 | staging 앱의 공개 노트 API 기준 주소 | 운영 앱의 공개 노트 API 기준 주소 |
| `NRAG_NOTES_BYPASS_TOKEN` | 비밀값 | Vercel Protection Bypass for Automation 값(AWS 전환 뒤에는 staging nginx의 `SITE_BYPASS_TOKEN`) | 넣지 않는다 |

- ARN은 변수가 아니라 비밀값으로 넣는다. 공개 저장소의 Actions 로그는 누구나 볼 수 있는데, 변수 값은 로그에서 가려지지 않고 비밀값은 가려진다. ARN에는 계정 ID가 있다.
- `NRAG_NOTES_API_URL`은 공개 노트 읽기 API(E04·E05, A7)의 기준 주소다(`scheme://host`). 경로는 동기화 코드가 붙인다.
- `NRAG_NOTES_BYPASS_TOKEN`은 staging 앱 주소의 Vercel 배포 보호를 지나는 값이다. 만드는 곳과 주의점은 `backend/nrag_sync/README.md` "Vercel 배포 보호와 우회 토큰" 절에 있다.
- 배포 브랜치 규칙은 필수다(적용 순서 2단계). `nrag-sync-prd`는 `main`만, `nrag-sync-stg`는 `main`·`staging`만 허용한다. 규칙을 지우거나 넓히면 그 브랜치에 워크플로를 올릴 수 있는 사람이 writer 권한을 얻는다. 첫 실행의 임베딩 호출 승인은 동기화 PR에서 따로 받는다.

**되돌리기**

권한만 걷고 Aurora는 남길 때도, Aurora를 지우기 전에도 이 순서로 한다. 저장소 루트에서 시작한다.

1. Vercel의 `NRAG_*` 환경변수와 GitHub Environment `nrag-sync-stg`·`nrag-sync-prd`를 지운다. 동기화 워크플로가 있으면 먼저 끈다.
2. 동기화 역할을 지운다. `Destroy complete! Resources: 4 destroyed.`여야 한다.
   ```powershell
   cd infra\nrag-sync
   terraform destroy
   cd ..
   ```
3. 앱 역할의 질의 권한을 걷는다. `vercel-oidc/terraform.tfvars`에 `nrag_enabled = false`를 넣고 plan이 `0 to add, 0 to change, 2 to destroy.`인지 본 뒤 적용한다. 이 값은 Aurora를 다시 쓸 때 `true`로 돌린다.
   ```powershell
   cd vercel-oidc
   terraform plan "-out=plan.tfplan"
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   cd ..
   ```

## 앱 기반 (MEG-345)

앱을 ECS Fargate에서 띄울 AWS 기반이다. MEG-302 분할안 v4의 4번 이슈이고, 사람 결정(2026-12-17·18)을 따른다. 공통 기반과 stg를 먼저 만든다. prd는 따로 승인받은 뒤 `environments = ["stg", "prd"]`로 바꿔 적용한다. stg와 prd는 같은 코드를 쓰고 변수만 다르다.

**구성**

| 묶음 | 리소스 | 비고 |
|---|---|---|
| 네트워크 | `<owner>-nrag-aurora` VPC 안에 인터넷 게이트웨이, ALB 서브넷 2개(`10.86.10.0/24`·`11`), 앱 서브넷 2개(`10.86.20.0/24`·`21`), 공개 라우팅 테이블, 보안 그룹 `<owner>-cs-app-alb`·`<owner>-cs-app-app` | NAT 게이트웨이 없음. 태스크가 공인 IP로 직접 나간다 |
| 입구 | Route 53 호스팅 영역(`domain_name`), ACM 인증서(루트·`stg.` 주소), ALB `<owner>-cs-app`, 리스너 2개, 환경별 대상 그룹·규칙과 주소 레코드 | 루트 주소(prd)는 2026-12-29 전환(MEG-369) 때 연결했다 |
| 실행 | ECR `<owner>-cs-app-<env>-{backend,frontend}`, ECS 클러스터 `<owner>-cs-app`, 서비스·태스크 정의 `<owner>-cs-app-<env>`, 로그 그룹 `/ecs/<owner>-cs-app-<env>`(30일), 시크릿 `<owner>-cs-app-<env>` | 서비스는 0개로 시작한다 |
| 역할 | `<owner>-cs-app-<env>-execution`·`-task`·`-deploy` | 배포 역할은 GitHub Environment `app-deploy-<env>`의 토큰만 받는다 |

- **네트워크 경계:** 공개 라우팅 테이블은 ALB·앱 서브넷에만 연결한다. DB 서브넷은 기본 라우팅 테이블을 그대로 써서 인터넷 경로가 없다. 앱 보안 그룹은 ALB 보안 그룹에서 오는 8080(nginx)만 받는다. 나가는 연결은 인터넷으로 443, Aurora 클러스터 보안 그룹으로 5432만 연다(5432는 MEG-358, "NRAG Aurora" 절의 "원본 DB 준비"). FastAPI(8000)는 같은 태스크의 nginx만 부른다.
- **ALB:** HTTP는 HTTPS로 돌린다. 주소(Host 헤더)가 맞지 않으면 403이다. 유휴 시간은 120초이고(AI 설명 최악 약 65초), `X-Forwarded-For`는 덧붙이기·포트 없음이다(MEG-339). 상태 확인은 nginx `/health`다. stg에서는 `/api/health`가 401이라 쓰지 않는다(MEG-344).
- **태스크:** nginx(frontend)와 FastAPI(backend) 두 컨테이너, 종료 대기 120초. 백엔드는 `AI_AUTH_MODE=task_role`(D-082)로 태스크 역할을 쓴다. stg nginx는 `SITE_ACCESS=password`, prd는 `public`이다(D-083). ECS Exec는 끈다. 켜면 태스크 안에서 시크릿을 볼 수 있다.
- **배포와 Terraform의 경계:** 서비스가 쓰는 태스크 정의 버전과 태스크 수는 배포 워크플로(6번 이슈)만 바꾼다. Terraform은 둘의 차이를 무시한다. Terraform으로 환경변수를 바꾸면 새 태스크 정의 버전만 생기고, 다음 배포 때 반영된다.
- **역할 경계:** 실행 역할은 자기 환경의 이미지·로그·앱 시크릿만 다룬다. 태스크 역할은 Bedrock 생성 모델(글로벌 추론 프로필), 서울 Titan, Data API, 자기 환경의 NRAG reader 시크릿, 도쿄의 AWS 웹 검색 도구(`web-search.v1`, MEG-388)만 쓴다. 이미지 버킷 권한은 `app-images/`가, Cognito 사용자 풀 권한은 `app-auth/`가 따로 붙인다. 배포 역할은 자기 환경의 ECR 저장소에 올리고, 자기 환경의 서비스만 바꾸고, 자기 환경의 두 역할만 넘길 수 있다. 태스크 정의 등록은 자기 환경 패밀리(`<owner>-cs-app-<env>`)에만 할 수 있고, 서비스에는 그 패밀리 버전만 올릴 수 있다. 조회·목록은 리소스를 지정할 수 없어 모든 패밀리에 열려 있다.
- **실행 역할 신뢰:** AWS 문서 예시대로 조건 없이 `ecs-tasks.amazonaws.com`만 받는다. 태스크 역할은 이 계정 ECS 리소스(`aws:SourceAccount`·`aws:SourceArn`)로 좁힌다.
- **app_settings:** 허용한 이름 17개만 받는다(`variables.tf`). `MAINTENANCE_MODE`(전환용 점검 모드, MEG-356)는 선택 값이고 비우거나 `0`, `1`만 된다. 바꾼 값은 다음 배포부터 반영되고, MEG-356이 들어간 앱만 이 값을 읽는다. **`AUTH_PROVIDER`는 필수다**(MEG-360). 켜진 환경에 없거나 비어 있으면 plan이 멈춘다. 이미 적용한 stg에는 아래 "`AUTH_PROVIDER`를 stg에 넣을 때"를 먼저 한다. `COGNITO_REGION`, `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`는 선택 값이고 `cognito`일 때만 앱이 읽는다. `AUTH_PROVIDER`는 `supabase`와 `cognito`를 받는다. `cognito`는 그 환경의 PostgREST(`postgrest_image_tags`)를 켜고 `COGNITO_*` 세 개를 넣었을 때만 되고, 풀과 클라이언트가 그 환경 것이 아니면 plan이 멈춘다(MEG-367). **prd는 S3, Cognito, PostgREST를 모두 켜거나 모두 끈 상태만 받는다.** 운영에 AWS와 Supabase를 섞지 않기 위해서다. stg는 하나씩 켤 수 있다. stg와 prd의 `SUPABASE_URL`이 같은 호스트여도 멈춘다. 두 주소를 서로 바꿔 넣은 것은 막지 못하므로 사람이 확인한다. 이 값은 plan 출력·상태 파일·태스크 정의에 평문으로 남으므로 비밀값을 넣지 못하게 막는다. 켜진 환경마다 필수 9개가 있어야 하고, 예시의 `<...>` 값이 남으면 plan이 멈춘다. `IMAGE_STORAGE`는 `supabase`와 `s3`를 받는다. `s3`는 이미지 버킷과 권한(`app-images/`)을 적용한 환경에서만 쓴다. 적용했는지는 plan이 확인하지 않는다. 저장소와 버킷 이름 두 개는 함께 바꿔야 한다. `s3`인데 버킷 이름이 `<owner>-cs-learning-{note,glossary}-images-<env>`가 아니거나, `supabase`인데 버킷 이름이 S3 이름(어느 환경 것이든)이면 plan이 멈춘다. 바꾸는 절차는 "stg에서 S3를 단독으로 켜 보기" 절에 있다. 이미 적용한 stg에는 아래 "`IMAGE_STORAGE`를 stg에 넣을 때"를 먼저 한다(MEG-350).
- **ARN 참조:** VPC(`Name` 태그), 클러스터, NRAG reader 시크릿, GitHub OIDC 공급자를 이름으로 찾는다. `nrag-aurora/`와 `github-oidc/`를 적용한 뒤에만 plan이 된다.
- **시간 과금:** ALB, 실행 중인 Fargate 태스크, 공인 IPv4 주소(ALB·태스크), 호스팅 영역, 시크릿이 과금된다. stg 태스크는 쓰지 않을 때 0개로 둘 수 있다. ALB와 호스팅 영역은 0개여도 과금되므로 수업이 끝나면 "정리(삭제) 방법"대로 지운다.
- **시험:** `tests/boundaries.tftest.hcl`이 모의 공급자로 위 경계를 확인한다. AWS를 부르지 않는다.
  ```powershell
  cd infra\app
  terraform init -backend=false
  terraform test
  ```

**적용 순서 (사람, 로컬)**

`nrag-aurora/`·`github-oidc/` 적용과 도메인 구매가 끝나 있어야 한다. Infra CD는 이 폴더를 실행하지 않는다. 저장소 루트에서 시작한다.

1. **역할을 만들기 전에** GitHub Environment `app-deploy-stg`를 만들고 배포 브랜치 규칙을 건다(필수). 역할 신뢰 정책은 Environment 이름만 본다. 규칙 없이 역할부터 있으면 아무 브랜치의 워크플로나 stg 배포 권한을 얻는다.
   - 저장소 **Settings → Environments → New environment**로 `app-deploy-stg`를 만든다.
   - **Deployment branches and tags**를 **Selected branches and tags**로 바꾸고 `staging`만 넣는다.
   - 확인: 아래 명령이 `staging` 한 줄만 내야 한다.
   ```powershell
   gh api repos/wnstjd5408/cs-training/environments/app-deploy-stg/deployment-branch-policies --jq '.branch_policies[].name'
   ```
2. 호스팅 영역만 먼저 만든다. 인증서 확인은 네임서버를 넘긴 뒤에야 끝나기 때문이다.
   ```powershell
   cd infra\app
   Copy-Item terraform.tfvars.example terraform.tfvars   # owner, domain_name, app_settings를 채운다
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-target=aws_route53_zone.main" "-out=plan.tfplan"
   ```
   `Plan: 1 to add, 0 to change, 0 to destroy.`가 나와야 한다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform output name_servers
   ```
3. 도메인을 산 등록업체 화면에서 네임서버를 위 4개로 바꾼다. 반영에는 몇 분에서 길게는 하루가 걸린다. 아래 명령이 같은 4개를 내면 다음으로 간다.
   ```powershell
   Resolve-DnsName -Type NS <domain_name>
   ```
4. 나머지를 만든다. 인증서 확인을 기다리느라 apply가 몇 분 걸린다.
   ```powershell
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 48 to add, 0 to change, 0 to destroy.`가 나와야 한다(stg만일 때. MEG-358의 DB 작업 보안 그룹 1개와 5432 규칙 4개 포함). change나 destroy가 있으면 적용하지 말고 PR에 알린다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
5. 앱 시크릿 값을 넣는다. 값은 저장소 밖 임시 파일로 넣고 바로 지운다. 키는 아래 넷이다(stg). prd는 `SUPABASE_SECRET_KEY`와 `SESSION_SIGNING_KEY`만 넣는다.
   - `SUPABASE_SECRET_KEY`: stg Supabase의 secret key(`sb_secret_`로 시작). 지금 Vercel staging 값과 같은 것을 쓴다. 공개 키(`sb_publishable_`)를 넣으면 태스크는 시작하지만 DB 함수 호출이 거부돼 노트 목록 등이 500(`SupabaseConfigError`)이 된다(MEG-348).
   - `SESSION_SIGNING_KEY`: 세션 쿠키 서명과 속도 제한 키 해시에 쓰는 무작위 값(MEG-353). 32자 이상이고 환경마다 다르게 만든다. 비었거나 짧으면 앱이 시작하지 않는다. 아래 명령은 값을 화면에 내지 않고 클립보드에 넣는다.
     ```powershell
     python -c "import secrets; print(secrets.token_urlsafe(32))" | Set-Clipboard
     ```
   - `SITE_PASSWORD`: 스테이징 공용 비밀번호. 한 줄, 16~128자(사용자 이름은 `cs`).
   - `SITE_BYPASS_TOKEN`: 노트 동기화 우회 값. 한 줄, 32~128자의 `A-Z a-z 0-9 _ -`.
   ```powershell
   $name = terraform output -json app_secret_names | ConvertFrom-Json
   # 저장소 밖에 {"SUPABASE_SECRET_KEY":"...","SESSION_SIGNING_KEY":"...","SITE_PASSWORD":"...","SITE_BYPASS_TOKEN":"..."} 형식의 파일을 만든다
   aws secretsmanager put-secret-value --region ap-northeast-2 --secret-id $name.stg --secret-string "file://$env:TEMP\cs-app-stg.json" --query Name
   Remove-Item "$env:TEMP\cs-app-stg.json"
   ```
   키가 하나라도 없으면 ECS가 태스크를 시작하지 않는다. nginx는 형식이 틀린 값이면 시작하지 않는다(MEG-344).
   시크릿은 태스크가 시작할 때만 읽는다. 값을 바꾼 뒤에는 같은 태스크 정의로 태스크를 새로 띄운다. 태스크 정의 버전은 바뀌지 않아 배포 파이프라인과 겹치지 않는다.
   ```powershell
   aws ecs update-service --region ap-northeast-2 --cluster <owner>-cs-app --service <owner>-cs-app-stg --force-new-deployment --query "service.deployments[0].rolloutState"
   ```
   **이미 도는 환경에 새 키를 더할 때**(예: `SESSION_SIGNING_KEY`)는 아래 순서를 지킨다. 값이 없는데 태스크 정의가 그 키를 참조하면 새 태스크가 시작하지 않는다.
   MEG-353이 병합된 뒤에는 **어떤 이유로 `infra/app`을 apply하든 그 전에** 시크릿에 `SESSION_SIGNING_KEY` 값부터 넣는다. 다른 설정만 바꾸는 apply에도 이 키의 참조가 함께 들어간다.

   1. **시크릿에 값을 넣는다.** 위 명령은 JSON 전체를 바꾼다. 새 키만 넣지 말고 기존 키와 값도 모두 넣는다.
   2. **plan을 확인하고 apply한다.** 태스크 정의가 교체되므로 `Plan: 1 to add, 0 to change, 1 to destroy.`가 나올 수 있다(환경 하나 기준). destroy 1은 Terraform이 만든 옛 태스크 정의 버전의 등록 해제이고, 실행 중인 서비스는 바뀌지 않는다. **그 밖의 destroy가 있으면 적용하지 말고 멈춘다.**
   3. **배포한다.** 다음 `staging` 병합을 기다리거나, 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다([AWS 앱 배포](../docs/app-deploy.md)). 위의 `--force-new-deployment`는 옛 태스크 정의를 다시 쓰므로 새 키가 연결되지 않는다.

   `SESSION_SIGNING_KEY`를 처음 연결하거나 값을 바꾸면 사용자는 다시 로그인해야 한다. 이미 받은 액세스 쿠키는 만료될 때까지(최대 1시간) 쓸 수 있고, 그 뒤 옛 리프레시 쿠키가 거절되고 지워진다. 속도 제한 횟수도 새로 센다. 이 키를 연결하기 전 버전으로 되돌려도 다시 로그인해야 한다.
6. 적용 뒤 읽기 전용으로 확인한다. 모의 시험은 이 폴더 밖에서 더한 규칙·경로를 보지 못하므로 아래로 본다.
   ```powershell
   $o   = "<owner>"
   $vpc = aws ec2 describe-vpcs --region ap-northeast-2 --filters "Name=tag:Name,Values=$o-nrag-aurora" --query "Vpcs[0].VpcId" --output text
   # 기본 라우팅 테이블(DB 서브넷)에 0.0.0.0/0 경로가 없어야 한다. []가 나와야 한다.
   aws ec2 describe-route-tables --region ap-northeast-2 --filters "Name=vpc-id,Values=$vpc" "Name=association.main,Values=true" --query "RouteTables[].Routes[] | [?DestinationCidrBlock=='0.0.0.0/0']"
   # 앱 보안 그룹 규칙은 3개(ALB에서 8080, 밖으로 443, 클러스터 보안 그룹으로 5432), ALB 보안 그룹 규칙은 3개(80, 443, 앱으로 8080),
   # DB 작업 보안 그룹 규칙은 1개(클러스터 보안 그룹으로 5432)여야 한다. `db-job/`을 적용한 뒤에는 밖으로 443까지 2개다. 5432 규칙은 MEG-358을 적용한 뒤에 있다.
   foreach ($g in "$o-cs-app-app", "$o-cs-app-alb", "$o-cs-app-db-job") {
     $id = aws ec2 describe-security-groups --region ap-northeast-2 --filters "Name=group-name,Values=$g" --query "SecurityGroups[0].GroupId" --output text
     aws ec2 describe-security-group-rules --region ap-northeast-2 --filters "Name=group-id,Values=$id" --query "SecurityGroupRules[].[IsEgress,IpProtocol,FromPort,ToPort,CidrIpv4,ReferencedGroupInfo.GroupId]" --output text
   }
   ```
   `terraform plan`도 `db_subnets_have_no_internet_route` 검사로 기본 라우팅 테이블의 인터넷 경로를 경고한다.
7. 배포 역할 ARN 등을 GitHub Environment에 넣고 배포를 켠다. 절차는 [AWS 앱 배포](../docs/app-deploy.md)의 "사람이 할 설정"을 따른다(MEG-347). 첫 배포 전까지 서비스는 태스크 0개이고, 태스크 정의의 이미지 태그 `bootstrap`은 아직 없다.

**첫 stg 배포에서 확인한 것** (2026-12-22, MEG-347·MEG-348)

- 배포 워크플로는 자기 환경 패밀리의 최신 버전을 바탕으로 두 이미지(backend·frontend)를 바꿔 새 버전을 등록한다. 그래야 Terraform으로 바꾼 환경변수·시크릿 키·크기가 다음 배포에 반영된다. 등록 전에 실행·태스크 역할 ARN이 자기 환경 것인지 확인한다.
- 배포 역할의 태스크 정의 등록을 자기 패밀리 ARN으로 좁힌 권한으로 등록과 서비스 변경이 됐다.
- 실행 역할로 첫 태스크가 시작됐고, 태스크 역할로 Bedrock 호출이 됐다.
- 태스크 공인 IP로는 바로 접속할 수 없다(ALB에서 오는 연결만 허용).
- ALB는 사용자가 보낸 `X-Forwarded-For`가 두 줄이어도 한 줄로 합친 뒤 실제 주소를 덧붙인다. 그래서 앱은 위조 값과 상관없이 실제 주소로 로그인 제한을 센다.
- 5MB가 넘는 요청은 길이를 알리든 안 알리든 413으로 끝난다(502가 아니다).
- 태스크를 바꿀 때 옛 태스크는 ALB 연결 비우기(120초)를 마친 뒤 종료된다.

**`IMAGE_STORAGE`를 stg에 넣을 때** (MEG-350, 사람, **PR을 병합하기 전**)

앱은 stg·prd에서 `IMAGE_STORAGE`가 없으면 시작하지 않는다. 빠뜨리고 병합하면 stg 자동 배포가 실패하고 옛 태스크가 계속 돈다. stg 태스크가 0개였으면 도는 태스크가 없고 stg가 열리지 않는다. 병합 전 `staging`의 Terraform은 이 이름을 거부하므로 PR 브랜치에서 적용한다.

1. PR 브랜치 `meg-350-image-storage-select`를 받은 작업 폴더에서 `infra\app`으로 간다. `terraform.tfvars`는 커밋하지 않는 파일이라, stg를 적용할 때 쓴 것을 이 폴더에 둔다. `infra/backend.hcl`도 stg 적용 때 쓴 파일을 이 worktree의 `infra/`에 둔다(커밋하지 않는다).
2. `terraform.tfvars`의 `app_settings.stg`에 `IMAGE_STORAGE = "supabase"`를 넣는다. 버킷 이름은 그대로 둔다.
3. plan을 만든다.
   ```powershell
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `aws_ecs_task_definition.app["stg"]` 교체 하나, `Plan: 1 to add, 0 to change, 1 to destroy.`가 나와야 한다(stg만일 때). 백엔드 환경변수에 `IMAGE_STORAGE`가 더해지는 것 말고 다른 변경이 있으면 적용하지 말고 PR에 알린다.
4. 적용한다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
   새 태스크 정의 버전만 생긴다. 실행 중인 태스크와 서비스는 바뀌지 않는다.
5. PR을 병합한다. 자동 배포가 최신 태스크 정의를 바탕으로 새 버전을 등록하므로 값이 함께 들어간다.

빠뜨리고 병합했으면 최신 `staging`에서 2~4번을 하고, 실패한 배포 작업을 **Re-run failed jobs**로 다시 돌린다. 이때 `staging`에 MEG-353이 들어 있으면 5단계대로 시크릿에 `SESSION_SIGNING_KEY` 값부터 넣는다. plan에는 백엔드 시크릿 `SESSION_SIGNING_KEY`도 함께 더해진다.

**`AUTH_PROVIDER`를 stg에 넣을 때** (MEG-360, 사람, **PR을 병합하기 전**)

앱은 stg·prd에서 `AUTH_PROVIDER`가 없으면 시작하지 않는다. 빠뜨리고 병합하면 stg 자동 배포가 실패한다. 이 이름은 병합 전 `staging`의 Terraform도 받으므로 PR 브랜치가 아니라 최신 `staging`에서 적용한다. 다만 병합 전 `staging`은 이 값을 빠뜨려도 plan이 통과하므로, 2단계에서 `AUTH_PROVIDER`가 더해지는지 꼭 확인한다. 병합한 뒤에는 이 값이 없으면 `infra\app`의 모든 plan이 멈춘다.

1. `infra\app`의 `terraform.tfvars`에서 `app_settings.stg`에 `AUTH_PROVIDER = "supabase"`를 넣는다. 앞뒤 공백 없이 소문자로 적는다.
2. 위 `IMAGE_STORAGE` 절차의 3~4번과 같은 명령으로 plan을 만들고 적용한다. `aws_ecs_task_definition.app["stg"]` 교체 하나, `Plan: 1 to add, 0 to change, 1 to destroy.`가 나와야 한다(stg만일 때). 백엔드 환경변수에 `AUTH_PROVIDER`가 더해지는 것 말고 다른 변경이 있으면 적용하지 말고 PR에 알린다.
3. PR을 병합한다. 자동 배포가 새 태스크 정의의 값을 함께 가져간다.

빠뜨리고 병합했으면 최신 `staging`에서 1~2번을 하고, 실패한 배포 작업을 **Re-run failed jobs**로 다시 돌린다.

**prd를 더할 때** (MEG-367, 사람, 리소스 생성과 비용을 따로 승인받은 뒤)

먼저 알아 둘 것:

- **만들기만 하면 prd 태스크는 0개다.** 저장소 변수 `APP_DEPLOY_PRD_ENABLED`를 `true`로 바꾸고 `main`에 push가 있어야 첫 태스크가 뜬다. PR 병합으로는 리소스가 생기지 않는다. Infra CD는 `infra/` 바로 아래의 `.tf`만 다루고 아래 폴더들은 실행하지 않는다.
- **prd를 더하면 루트 주소도 ALB에 연결된다(MEG-369).** 전환 전에는 이 레코드를 만들지 않았다. 태스크가 뜰 때까지 루트 주소는 503이다.
- **`main` push는 Vercel 운영을 배포하지 않는다(MEG-369).** `vercel.json`이 `main`과 `staging`의 자동 배포를 모두 끈다.
- **태스크가 뜨면 prd는 비밀번호 없이 열린다(D-083).** DNS를 바꾸기 전이라도 ALB 주소와 서비스 주소를 아는 사람은 Host를 지정해 들어올 수 있다. 배포를 켜는 시점은 따로 정한다.
- **prd를 더한 뒤에는 `terraform.tfvars`에 prd가 없는 작업 폴더에서 apply하지 않는다.** `environments`에 prd가 빠진 폴더의 plan은 prd를 지우려 한다. destroy가 보이면 멈춘다.

순서와 예상 plan(지금 stg의 plan이 폴더마다 `No changes.`일 때):

| 순서 | 할 일 | 예상 plan |
|---|---|---|
| 1 | GitHub Environment `app-deploy-prd`를 만들고 `main`만 허용한다([AWS 앱 배포](../docs/app-deploy.md) "prd를 켤 때" 1단계). **2번보다 먼저 한다.** 규칙이 없으면 아무 브랜치나 prd 배포 역할을 쓸 수 있다 | 없음 |
| 2 | `app/`: `environments = ["stg", "prd"]`와 `app_settings.prd`를 넣는다. 이때 `AUTH_PROVIDER`는 `supabase`로 두고 `postgrest_image_tags`에 prd를 넣지 않는다. 풀과 이미지가 아직 없어서다. `IMAGE_STORAGE`도 `supabase`로 시작한다 | `17 to add, 0 to change, 0 to destroy` |
| 3 | `app-images/`: `environments`에 prd를 더한다 | `15 to add, 0 to change, 0 to destroy` |
| 4 | `app-auth/`: 같다. 만든 뒤 바꿀 수 없는 설정 표를 먼저 본다 | `6 to add, 0 to change, 0 to destroy` |
| 5 | `app-postgrest/`: 같다. 적용한 뒤 PostgREST 이미지를 prd 저장소에 올린다. "PostgREST 컨테이너" 켜는 순서 2단계의 명령에서 끝의 `.stg`를 `.prd`로 바꾼다. 이미지가 없으면 8번 plan이 멈춘다 | `3 to add, 0 to change, 0 to destroy` |
| 6 | `db-job/`: 같다. `image_tag` 하나를 두 환경이 함께 쓰므로 바꾸지 않는다. 같은 태그의 이미지를 prd 저장소에도 올린다 | `6 to add, 0 to change, 0 to destroy` |
| 7 | 시크릿 값을 넣는다(아래 표) | 없음 |
| 8 | `app/`: prd의 S3, Cognito, PostgREST를 켠다. **데이터를 옮기고 대조한 뒤, 첫 배포 전에 한다** | `1 to add, 1 to change, 1 to destroy`(prd 태스크 정의 교체, prd 서비스 유예 시간 60 → 180) |

**stg나 공유 리소스(ALB, 리스너, 인증서, 클러스터, 보안 그룹, 서브넷)의 교체나 삭제가 하나라도 있으면 적용하지 않는다.** `nrag-aurora/`는 바꾸지 않는다. prd 시크릿은 이미 그 폴더에 선언돼 있다.

| 시크릿 | 사람이 넣는 키 | 언제 |
|---|---|---|
| `<owner>-cs-app-prd` | `SUPABASE_SECRET_KEY`, `SESSION_SIGNING_KEY`(5단계와 같은 방법, stg와 다른 값) | 첫 배포 전 |
| `<owner>-cs-app-prd` | `PGRST_JWT_SECRET`, `DB_REST_JWT`("PostgREST 컨테이너" 3단계, `add_db_jwt.py prd`) | 8번 전 |
| `<owner>-cs-db-{owner,authenticator,backup}-prd` | `username`, `password`("일회성 DB 작업" 준비 2단계, `$e = "prd"`) | `db-job`을 prd에서 쓰기 전 |

8번에서 `app_settings.prd`에 넣는 값은 `terraform.tfvars.example`의 prd 예시를 따른다. 셋 가운데 일부만 켜면 plan이 멈춘다. **셋 다 끈 상태는 plan이 막지 못한다.** 그래서 첫 배포 전에 [AWS 앱 배포](../docs/app-deploy.md) "prd를 켤 때" 5번으로 태스크 정의를 확인한다. 서비스가 0개일 때 켜면 배포 스크립트의 "도는 태스크가 있으면 PostgREST를 더하지 않는다"는 검사에 걸리지 않는다(코드로 확인, 실제 환경 미검증). 첫 배포 뒤에 prd 스위치를 바꾸는 방법은 아직 정하지 않았다.

전환 전에 prd를 확인하는 방법은 [AWS 앱 배포](../docs/app-deploy.md)의 "전환 전에 prd 확인하기"에 있다.

**더한 prd만 되돌릴 때** (첫 배포와 데이터 이전 전): 만든 순서의 반대로 한다. 데이터가 들어간 뒤에는 이 절차를 쓰지 않는다. 모든 폴더에서 plan에 stg가 없는지 본 뒤 적용한다. PowerShell 7.3 이상에서 실행한다. 더 낮은 버전은 `-target` 안의 따옴표를 빼고 넘길 수 있다.

먼저 저장소 변수 `APP_DEPLOY_PRD_ENABLED`가 `true`면 `false`로 바꾼다. 켜 둔 채 정리하면 그사이의 `main` push가 AWS prd를 운영 Supabase에 연결해 띄울 수 있다.

8번까지 했다면 그다음 `app/`에서 prd의 S3, Cognito, PostgREST를 모두 끄고 버킷 이름도 Supabase 것으로 되돌려 적용한다. 그대로 두면 4번에서 이미 지운 이미지와 사용자 풀을 조회하다 plan이 실패할 수 있다.

1. `db-job/`, `app-postgrest/`: prd ECR 저장소의 이미지를 콘솔에서 모두 지우고, `environments`에서 prd를 빼 적용한다(각각 `6 to destroy`, `3 to destroy`).
2. `app-auth/`: `prevent_destroy` 때문에 그대로는 plan이 멈춘다. `main.tf`를 로컬에서만 고친다(커밋하지 않는다).
   - `deletion_protection`을 `"INACTIVE"`로 바꾸고 prd 풀에만 적용한다. `0 to add, 1 to change, 0 to destroy`여야 한다.
     ```powershell
     terraform apply '-target=aws_cognito_user_pool.app["prd"]'
     ```
   - `git checkout -- main.tf`로 되돌린 뒤 `prevent_destroy` 블록만 지운다. `environments`에서 prd를 빼면 `0 to add, 0 to change, 6 to destroy`다. stg 풀의 변경이 보이면 멈춘다. 끝나면 `git checkout -- main.tf`를 한다.
3. `app-images/`: prd 버킷 두 개를 콘솔에서 비우고, `prevent_destroy` 블록을 로컬에서만 지운 뒤 prd를 빼 적용한다(`15 to destroy`). 끝나면 `git checkout -- main.tf`를 한다.
4. `app/`: prd ECR 저장소를 비우고 `environments`, `app_settings`, `postgrest_image_tags`에서 prd를 뺀다(`17 to destroy`). **루트 주소 레코드도 지워져 서비스 주소가 끊긴다.** 시크릿 `<owner>-cs-app-prd`는 7일 뒤에 지워지고, 그동안 같은 이름으로 다시 만들 수 없다.
5. Environment `app-deploy-prd`를 지운다.

**되돌리기:** "정리(삭제) 방법"의 앱 기반 단계를 따른다.

## 앱 이미지 버킷 (MEG-349)

노트·사전 이미지를 담을 비공개 S3 버킷과, 앱 태스크 역할이 그 버킷을 쓰는 권한이다. 설계는 MEG-336 "이미지 S3 이전 설계 점검 v4"의 4절과 6절 A를 따른다. stg만 승인했다(2026-12-23). **이 폴더를 적용해도 앱은 계속 Supabase Storage를 쓴다.** 앱을 S3로 바꾸는 일은 아래 "앱을 S3로 바꿀 때"에서 따로 한다.

**구성**

- **버킷:** 환경마다 `<owner>-cs-learning-note-images-<env>`와 `<owner>-cs-learning-glossary-images-<env>`. 공개 차단 4개, ACL 끔, SSE-S3, 버전 관리를 켠다.
- **보관:** 지우거나 덮어쓴 이미지는 14일 동안 이전 버전으로 남고 그 뒤에는 복구할 수 없다(2026-12-16 결정). 별도 백업은 없다. 끊긴 업로드 조각은 1일 뒤 지운다.
- **버킷 정책:** TLS가 아닌 요청을 거부한다. 객체는 `image_admin_arns`(관리자)와 그 환경의 태스크 역할만 다룬다. 이전 버전을 읽거나 지우는 일, 수명 주기·버전 관리·복제·Object Lock 설정을 바꾸는 일은 관리자만 한다. 다른 사용자가 파일 이름 목록을 보는 것(`ListBucket`)은 막지 않는다. 버킷 정책 변경도 `db-backup/`과 같은 까닭으로 막지 않는다.
- **`prevent_destroy`:** 버킷에 켜 두었다. `environments`에서 환경을 빼거나 `terraform destroy`를 실행하면 plan 단계에서 멈춘다.

| 태스크 역할 권한 | 노트 버킷 `notes/*` | 사전 버킷 `terms/*` |
|---|---|---|
| `s3:GetObject` | 허용 | 허용 |
| `s3:PutObject` | `notes/uploads/*`만 허용(MEG-435) | 허용 |
| `s3:DeleteObject` | 허용 | 허용 |
| `s3:ListBucket`, `s3:DeleteObjectVersion` | 없음 | 없음 |

`ListBucket`이 없어 앱이 없는 파일을 열면 404가 아니라 403이 나온다. 403을 곧바로 권한 문제로 판단하지 않는다.

**적용 순서 (사람, 로컬)**

`app/`을 같은 환경에 먼저 적용해야 한다(stg는 적용했다). 이 폴더는 태스크 역할을 조회하지 않고 이름으로 가리킨다. 그래서 역할이 없거나 `owner`가 `app/`과 달라도 plan은 되고, 정책을 붙이는 apply에서 `NoSuchEntity`로 실패한다. 이때 버킷은 이미 만들어졌을 수 있다. `owner`가 틀렸다면 값만 고쳐 다시 적용하지 말고, 만들어진 버킷을 어떻게 할지 먼저 확인한다.

1. 계획을 만든다. `owner`는 `app/`과 같은 값이다. `image_admin_arns`에는 apply하는 본인의 ARN을 넣는다. SSO로 로그인했으면 "DB·이미지 백업" 절의 `backup_admin_arns`처럼 경로가 들어간 역할 ARN을 넣는다.
   ```powershell
   cd infra\app-images
   Copy-Item terraform.tfvars.example terraform.tfvars   # owner와 image_admin_arns를 채운다
   aws sts get-caller-identity --query Arn --output text
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 15 to add, 0 to change, 0 to destroy.`가 나와야 한다(stg만일 때. 버킷 2개에 설정까지 7개씩, 역할 정책 1개).
2. 적용하고 다시 plan한다. 버킷 이름은 이슈나 PR에 옮기지 않는다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform plan     # No changes.여야 한다
   terraform output bucket_names
   ```
3. 관리자가 아닌 자격증명이 있으면 객체 읽기가 거부되는지 확인한다. 없으면 이슈에 미검증으로 남긴다.

**이미 적용한 환경에 노트 이미지 올리기 권한을 더할 때** (MEG-435, 사람이 로컬에서)

앱이 `notes/uploads/*`에 파일을 저장할 수 있게 한다. 바뀌는 자원은 환경마다 태스크 역할의 인라인 정책 `app-images` 하나이고, 추가 요금은 없다. 버킷, 버킷 정책, 이미 저장된 이미지는 바뀌지 않는다. 올리기 API를 배포하기 전에는 이 권한을 쓰는 코드가 없다.

1. 최신 코드와 지금 쓰는 `terraform.tfvars`로 plan한다. 두 환경을 함께 관리하면 stg만 먼저 적용한다. PowerShell 7.3 이상에서 실행한다. 더 낮은 버전은 `-target` 안의 따옴표를 빼고 넘길 수 있다.
   ```powershell
   cd infra\app-images
   terraform init "-backend-config=../backend.hcl"
   terraform plan '-target=aws_iam_role_policy.image["stg"]' "-out=plan.tfplan"
   ```
   `0 to add, 1 to change, 0 to destroy`여야 한다. 바뀌는 내용은 `NoteUploads` 문장이 더해지는 것뿐이어야 한다. 다르면 적용하지 않는다.
2. 적용한다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
3. prd는 따로 승인받은 뒤 `-target` 없이 plan한다. 다시 `0 to add, 1 to change, 0 to destroy`여야 한다. 적용한 뒤 한 번 더 plan해 `No changes.`를 확인한다.

되돌릴 때는 이 변경 앞의 코드로 plan·apply한다. 정책에서 `NoteUploads`만 빠지고, 이미 올린 파일은 남는다.

**앱을 S3로 바꿀 때** (MEG-336 분할안 E, 이 폴더를 적용한 뒤)

`app/variables.tf`는 `IMAGE_STORAGE = "s3"`를 받는다(stg는 MEG-359, prd는 MEG-367). 버킷 이름은 자기 환경 것이어야 한다. stg를 바꾸는 순서는 아래 "stg에서 S3를 단독으로 켜 보기" 절을 따른다.

**prd를 더할 때** (따로 승인받은 뒤): `app/`의 prd를 먼저 적용하고 `environments = ["stg", "prd"]`로 바꿔 plan·apply한다. `15 to add, 0 to change, 0 to destroy`여야 한다. 전체 순서는 "앱 기반" 절의 "prd를 더할 때"를 따른다.

**이미지는 남기고 `app/`만 지울 때:** 이 폴더가 붙인 정책이 남아 있으면 태스크 역할을 지울 수 없다. 앱 기반을 지우기 전에 정책만 뗀다.

```powershell
cd infra\app-images
terraform destroy "-target=aws_iam_role_policy.image"   # stg만이면 1 to destroy
```

태스크 역할이 없는 동안 이 폴더의 plan에는 정책 추가(stg만이면 `1 to add`)가 계속 나온다. 이때는 그대로 apply하지 않는다. 버킷 정책의 관리자 ARN처럼 버킷 쪽만 바꿀 때는 `"-target=aws_s3_bucket_policy.image"`로 좁혀 적용한다. `app/`을 다시 적용한 뒤 이 폴더를 적용하면 정책이 다시 붙는다.

버킷까지 지울 때는 "정리(삭제) 방법" 7단계의 앞부분(`app-images/`)을 따른다. 태스크 역할이 이미 없어도 된다. 정책을 먼저 뗐으므로 지워지는 리소스는 15개가 아니라 14개다(stg만일 때).

## 앱 인증 사용자 풀 (MEG-354)

앱 로그인에 쓸 Cognito 사용자 풀과 앱 클라이언트, 앱 태스크 역할이 그 풀을 부르는 권한이다. 설계는 MEG-303 "Cognito 이전 설계 보고서 v1"의 3.2절·4절·6절 ③을 따른다. stg만 만든다. **이 폴더를 적용해도 앱은 계속 Supabase Auth를 쓴다.** 앱을 Cognito로 바꾸는 일은 아래 "앱을 Cognito로 바꿀 때"에서 따로 한다.

**적용은 사람이 사용자 풀 생성을 승인한 뒤에 한다.** PR 병합은 생성 승인이 아니다.

**구성**

- **풀 `<owner>-cs-app-<env>`:** Essentials 요금제(월 활성 사용자 1만 명까지 무료, 공용 계정의 다른 풀과 무료 구간을 나눠 쓴다). 자체 가입을 끄고 운영자만 계정을 만든다. 계정 복구는 `admin_only`라 밖에서 재설정 메일을 보내게 할 수 없다. MFA는 끈다. 비밀번호는 8자 이상이고 문자 종류를 강제하지 않는다(사람 결정 2026-12-23). 삭제 보호와 `prevent_destroy`를 켠다.
- **메일:** 메일 설정(`email_configuration`)은 두지 않았다. 그렇다고 메일이 안 나가는 것은 아니다. Cognito 기본 발송은 살아 있고 `AdminCreateUser`는 `MessageAction=SUPPRESS`가 없으면 초대 메일을 보낸다. 앱과 운영자가 `SUPPRESS`로 계정을 만드는 동안에만 메일이 나가지 않는다. 콘솔에서 계정을 만들 때도 초대 메일을 보내지 않도록 고른다. 앱 쪽 조건은 앱 구현 이슈(MEG-303 설계 6절 ④)의 AC로 넣는다.
- **이메일 자동 확인(MEG-362):** `auto_verified_attributes = ["email"]`을 켠다. AWS 문서에 따르면 자동 확인 속성이 없는 풀에서는 CSV 계정 가져오기 작업이 시작되지 않는다([Importing users from a CSV file](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-using-import-tool-csv-header.html)). 만든 뒤에도 바꿀 수 있는 설정이라 풀을 교체하지 않는다. 켰을 때 메일이 나가는지는 아래와 같다.

  | 동작 | 메일 | 근거 |
  |---|---|---|
  | 앱·운영자가 `AdminCreateUser`로 계정 생성(`SUPPRESS`, `email_verified=true`) | 나가지 않는다 | [AdminCreateUser](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminCreateUser.html): `SUPPRESS`면 메일을 보내지 않는다 |
  | CSV 가져오기(`email_verified=TRUE`) | **나가지 않을 것으로 본다(미검증).** 첫 연습은 본인이 받을 수 있는 주소 한두 개로 확인한다 | 가져오기 안내 문서는 가져올 때 메일이 나가는지 적지 않는다. 문서가 말하는 메일은 비밀번호 재설정 코드뿐이고, 이 풀은 재설정이 `admin_only`다 |
  | 운영자가 `AdminUpdateUserAttributes`로 이메일 변경 | **같은 요청에 `email_verified=true`를 넣지 않으면 확인 코드 메일이 나갈 수 있다.** 그동안 새 이메일은 확인되지 않은 상태가 된다. 이 풀은 변경 전 확인(`attributes_require_verification_before_update`)을 켜지 않았으므로, 사용자는 새 이메일로도 원래 이메일로도 로그인하지 못할 수 있다. 복구는 운영자가 `email_verified=true`로 다시 설정한다 | [AdminUpdateUserAttributes](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminUpdateUserAttributes.html): `email_verified=true`를 함께 넣으면 확인 메시지를 보내지 않는다. 넣지 않았을 때 메일이 꼭 나가는지는 이 문서에 없다 |
  | 사용자가 자기 토큰으로 이메일 변경 | 할 수 없다 | 클라이언트 쓰기 속성이 `locale` 하나다(아래) |
  | 사용자가 자기 토큰으로 확인 코드 요청(`GetUserAttributeVerificationCode`) | 자기 이메일로 나갈 수 있다 | 아래 "알려진 남은 위험"과 같은 길이다. 다른 사람에게는 보낼 수 없다. 다만 기본 발송 한도는 계정 단위로 알려져 있어(미검증), 한 사용자가 거듭 요청하면 공용 계정의 다른 풀이 쓸 몫을 줄일 수 있다 |

  운영자가 이메일을 바꿀 때는 항상 `email_verified=true`를 함께 넣는다. 기본 발송은 하루 발송 수 한도가 낮으므로 대량 메일 경로로 쓰지 않는다.
- **로그인 이름:** `Username`은 앱이 만든 UUID이고 사용자는 이메일(별칭)로 로그인한다. 대소문자를 구분하지 않는다. 별칭은 확인된 이메일에만 동작하므로 계정을 만들 때 `email_verified=true`를 함께 넣는다.
- **클라이언트 `<owner>-cs-app-<env>-backend`:** 비밀이 없다. 로그인 흐름은 `ADMIN_USER_PASSWORD_AUTH` 하나다. IAM 서명이 필요해 밖에서 부를 수 없다. 토큰 회전을 켜고(유예 60초) 토큰 폐기를 켠다. 없는 계정도 비밀번호가 틀린 것과 같은 오류를 낸다. 액세스·ID 토큰은 1시간, 리프레시 토큰은 7일이다.
- **`REFRESH_TOKEN_AUTH`를 넣지 않은 까닭:** AWS 문서는 토큰 회전을 켜면 이 흐름을 끄라고 한다. 갱신은 `GetTokensFromRefreshToken`으로 한다.
- **쓰기 속성:** 클라이언트의 쓰기 속성은 `locale` 하나다. 지정하지 않으면 사용자가 자기 토큰으로 이메일(로그인 별칭)을 바꿀 수 있다. `locale`은 앱이 쓰지 않는 속성이고, 빈 목록을 줄 수 없어 하나를 남겼다.
- **태그:** 풀에는 `Owner`(provider 기본 태그)와 `Environment` 태그가 붙는다. 앱 클라이언트와 인라인 정책은 AWS가 태그를 지원하지 않아 이름의 `<owner>-` 접두사와 붙은 역할 이름으로 구분한다.

| 태스크 역할 권한(정책 `app-auth`) | 자기 환경의 풀 | 다른 풀 |
|---|---|---|
| `cognito-idp:AdminInitiateAuth`, `AdminCreateUser`, `AdminSetUserPassword`, `AdminDeleteUser` | 허용 | 없음 |
| 사용자 목록 조회, 속성 수정, 가져오기, 풀 설정 변경 | 없음 | 없음 |

`GetUser`, `GetTokensFromRefreshToken`, `RevokeToken`은 토큰이나 클라이언트 ID로 인가하므로 IAM 권한이 필요 없다. 계정 가져오기 작업이 결과 로그를 쓰는 역할 `<owner>-cs-app-<env>-user-import`와 로그 그룹(30일 보관)은 `import.tf`에 있다. 이 역할은 Cognito만 맡을 수 있고 자기 환경 풀의 로그 그룹에만 쓴다. 쓰는 방법은 아래 "계정 이전"에 있다.

**알려진 남은 위험: 사용자가 자기 액세스 토큰으로 Cognito를 직접 부를 수 있다**

- **무엇이 되는가:** `AdminInitiateAuth`로 받은 액세스 토큰에는 `aws.cognito.signin.user.admin` 범위가 들어 있다(AWS 문서: API 인증으로 받은 토큰은 이 범위를 갖는다). 이 범위의 토큰으로는 IAM 서명 없이 자기 계정의 `ChangePassword`, `DeleteUser`, `GlobalSignOut`을 부를 수 있다. 쓰기 속성 제한은 `UpdateUserAttributes`만 막고 이 호출들은 막지 않는다.
- **영향:** 모두 토큰 주인의 계정에만 미친다. 다른 사람의 계정은 건드릴 수 없다. 비밀번호를 바꿔도 풀의 비밀번호 규칙은 적용된다. 자기 계정을 지우면 `profiles`와 학습 기록은 DB에 남고 그 계정으로는 로그인할 수 없다. 복구는 운영자가 한다.
- **토큰이 있는 곳:** 앱은 액세스·리프레시 토큰을 `HttpOnly`·`Secure`·`SameSite=Lax` 쿠키로만 내려 준다(`backend/app/session.py`의 `_COOKIE_FLAGS`). 페이지의 스크립트는 토큰을 읽지 못하므로 XSS로는 이 길을 쓸 수 없다. 사용자가 자기 브라우저의 개발자 도구에서 쿠키 값을 꺼내는 것은 막을 수 없다.
- **설정으로 막지 못하는 까닭:** 리소스 서버와 허용 범위(`allowed_oauth_scopes`)는 관리형 로그인(OAuth 엔드포인트)에만 적용되고 `AdminInitiateAuth` 토큰의 범위를 바꾸지 않는다. 토큰 생성 전 Lambda 트리거로 범위를 빼는 길은 쓰지 않는다. AWS 문서("Troubleshoot Amazon Cognito")는 `GetUser`도 이 범위가 있어야 한다고 하는데, 앱은 요청마다 `GetUser`로 세션을 확인한다(설계 4.3절). 그래서 범위를 빼면 세션 확인이 거절될 것으로 본다. 실제로 해 보지는 않았다.
- **앱의 처리(MEG-360):** 사용자가 Cognito에서 직접 지운 계정은 `GetUser`와 갱신이 거절되므로 앱이 세션 없음으로 보고 쿠키를 지운다. 로그인은 비밀번호가 틀린 것과 같은 401이다. 직접 바꾼 비밀번호는 다음 로그인부터 그대로 쓰이고 앱은 바뀐 사실을 알지 못한다. 모의 응답으로만 확인했고 실제 풀로는 확인하지 않았다.
- **남은 일:** 직접 지운 계정을 되살리는 운영 절차는 정하지 않았다. 다시 발급하면 `sub`가 달라져 예전 학습 기록과 이어지지 않는다. Cognito를 켜기 전에 사람이 정한다.

**한계**

- 모의 시험(`tests/boundaries.tftest.hcl`)은 이 폴더가 선언한 리소스의 값만 본다. Cognito가 그 설정을 받아들이는지는 apply 때 드러나고, 이 폴더에 새 리소스(예: 두 번째 정책)를 더하는 변경은 시험이 알아채지 못한다.
- 공용 실습 계정에서 Cognito 사용자 풀 생성이 허용되는지(조직 정책)는 확인하지 않았다. 막혀 있으면 apply의 첫 리소스에서 `AccessDenied`가 난다.
- `app/variables.tf`의 `IMAGE_STORAGE` 검사는 앞뒤 공백을 떼고 비교하지만 컨테이너에는 적은 값이 그대로 간다. `AUTH_PROVIDER`는 공백을 떼지 않고 비교하도록 했고, `IMAGE_STORAGE`는 MEG-350의 범위라 이 이슈에서 바꾸지 않았다. tfvars에는 공백 없이 적는다.

**만든 뒤 바꿀 수 없는 설정**

아래 값을 바꾸려면 풀(또는 클라이언트)을 새로 만들어야 한다. 풀을 새로 만들면 계정을 다시 옮기고 사용자 ID(`sub`)도 모두 바뀐다. **apply 전에 이 표를 확인한다.**

| 설정 | 이 폴더의 값 | 바꾸려면 |
|---|---|---|
| 풀 ID | AWS가 정한다 | 새 풀 |
| 로그인 방식(`alias_attributes`·`username_attributes`) | 이메일 별칭. `Username`은 앱이 만든 UUID | 새 풀 |
| `Username` 대소문자 구분 | 구분하지 않음 | 새 풀 |
| 필수 속성 | 없음(`schema` 블록 없음). `email`도 필수가 아니며 앱이 항상 넣는다 | 새 풀 |
| 사용자 지정 속성 | 없음. 더할 수는 있지만 더한 뒤에는 지울 수 없다 | 새 풀 |
| 클라이언트 비밀 | 없음 | 같은 풀에 새 클라이언트. 모두 다시 로그인한다 |
| 클라이언트 ID | AWS가 정한다 | 같은 풀에 새 클라이언트 |

요금제, 비밀번호 규칙, 복구 방식, 삭제 보호, MFA, 이메일 자동 확인, 토큰 수명, 회전, 로그인 흐름, 쓰기 속성은 나중에 바꿀 수 있다. 풀의 리전은 바꿀 수 없다.

**적용 순서 (사람, 로컬, 생성 승인 뒤)**

`app/`을 같은 환경에 먼저 적용해야 한다(stg는 적용했다). 이 폴더는 태스크 역할을 조회하지 않고 이름으로 가리킨다. 그래서 역할이 없거나 `owner`가 `app/`과 달라도 plan은 되고, 정책을 붙이는 apply에서 `NoSuchEntity`로 실패한다. 이때 풀은 이미 만들어졌을 수 있다. `owner`가 틀렸다면 값만 고쳐 다시 적용하지 말고, 만들어진 풀을 어떻게 할지 먼저 확인한다.

1. 계획을 만든다. `owner`는 `app/`과 같은 값이다.
   ```powershell
   cd infra\app-auth
   Copy-Item terraform.tfvars.example terraform.tfvars   # owner를 채운다
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   처음이면 `Plan: 6 to add, 0 to change, 0 to destroy.`가 나와야 한다(stg만일 때. 풀, 클라이언트, 태스크 역할 정책, 가져오기 로그 그룹·역할·역할 정책이 하나씩).
   **stg 풀은 이미 있다(2026-12-23, MEG-354 적용).** 그 위에 가져오기용 3개(MEG-361)와 이메일 자동 확인(MEG-362)을 더하면 `Plan: 3 to add, 1 to change, 0 to destroy.`이고, 바뀌는 1개는 `aws_cognito_user_pool.app["stg"]`의 `update in-place`여야 한다. 가져오기용 3개를 이미 적용했다면 `0 to add, 1 to change`다. **풀에 `must be replaced`나 삭제가 보이면 적용하지 않는다.**
2. 적용하고 다시 plan한다. 풀 ID와 클라이언트 ID는 이슈나 PR에 옮기지 않는다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   terraform plan     # No changes.여야 한다
   ```
   클라이언트를 만들다 실패하면 풀은 이미 만들어진 상태다. 풀을 지우거나 다시 만들지 말고 오류 문구(ID는 가린다)를 이슈에 남긴다.
3. 적용 뒤 읽기 전용으로 확인한다. 모의 시험은 Cognito가 이 설정을 받아들이는지 확인하지 못한다. 아래 세 가지는 문서로만 확인했다.
   ```powershell
   $pool   = (terraform output -json user_pool_ids | ConvertFrom-Json).stg
   $client = (terraform output -json client_ids | ConvertFrom-Json).stg
   aws cognito-idp describe-user-pool-client --region ap-northeast-2 --user-pool-id $pool --client-id $client --query "UserPoolClient.[ExplicitAuthFlows,WriteAttributes,RefreshTokenRotation,EnableTokenRevocation,PreventUserExistenceErrors]"
   aws cognito-idp describe-user-pool --region ap-northeast-2 --user-pool-id $pool --query "UserPool.[UserPoolTier,DeletionProtection,AliasAttributes,UsernameConfiguration.CaseSensitive,AdminCreateUserConfig.AllowAdminCreateUserOnly,AccountRecoverySetting.RecoveryMechanisms[].Name,AutoVerifiedAttributes]"
   ```
   - 로그인 흐름이 `ALLOW_ADMIN_USER_PASSWORD_AUTH` 하나다. AWS가 `ALLOW_REFRESH_TOKEN_AUTH`를 더했다면 두 번째 plan에 변경이 나온다.
   - 쓰기 속성이 `locale` 하나다(MEG-303 설계 9절 8번).
   - 풀의 자동 확인 속성이 `email` 하나다(MEG-362).
   - 두 번째 plan이 `No changes.`다.

   하나라도 다르면 값을 고쳐 다시 적용하지 말고 이슈에 남긴다.

**앱을 Cognito로 바꿀 때** (이 폴더를 적용한 뒤, 별도 이슈)

`app/variables.tf`는 그 환경의 PostgREST(Aurora)를 켰을 때만 `AUTH_PROVIDER = "cognito"`를 받는다(MEG-367). DB가 Supabase인 동안 켜면 새 사용자 ID에 맞는 프로필이 없어 모든 로그인이 401이 된다. 다음 순서로 켠다.

1. Aurora 전환 준비(MEG-327)가 끝난다. 앱 시크릿에 `SESSION_SIGNING_KEY`(32자 이상)가 있어야 한다. `cognito`에서는 없으면 앱이 시작하지 않는다.
2. `app/terraform.tfvars`의 `app_settings.<env>`에 `AUTH_PROVIDER`, `COGNITO_REGION`(`terraform output region`), `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`(위 output 값)를 넣어 적용한다. `cognito`는 Aurora 전환과 같은 배포에서만 켠다.
3. plan은 ID로 풀과 클라이언트를 조회해 이름이 그 환경 것인지 확인한다. 다른 환경의 ID를 넣으면 `이 환경의 사용자 풀이 아니다`로 멈춘다. output에서 그 환경의 값을 다시 가져온다.

`COGNITO_*` 세 개는 지금도 `AUTH_PROVIDER = "supabase"`와 함께 미리 넣어 둘 수 있다. `supabase`인 동안 앱은 이 세 개를 읽지 않는다.

**prd를 더할 때** (따로 승인받은 뒤): `app/`의 prd를 먼저 적용하고 `environments = ["stg", "prd"]`로 바꿔 plan·apply한다. `6 to add, 0 to change, 0 to destroy`여야 한다. 전체 순서는 "앱 기반" 절의 "prd를 더할 때"를 따른다. stg 계정이나 비밀번호 해시를 prd 풀에 넣지 않고, 운영 해시를 stg 풀에 넣지 않는다.

**계정은 남기고 `app/`만 지울 때:** 이 폴더가 붙인 정책이 남아 있으면 태스크 역할을 지울 수 없다. 앱 기반을 지우기 전에 정책만 뗀다.

```powershell
cd infra\app-auth
terraform destroy "-target=aws_iam_role_policy.auth"   # stg만이면 1 to destroy
```

태스크 역할이 없는 동안 이 폴더의 plan에는 정책 추가(stg만이면 `1 to add`)가 계속 나온다. 이때는 그대로 apply하지 않는다. 풀 설정만 바꿀 때는 `"-target=aws_cognito_user_pool.app"`으로, 클라이언트만 바꿀 때는 `"-target=aws_cognito_user_pool_client.app"`으로 좁혀 적용한다. `app/`을 다시 적용한 뒤 이 폴더를 적용하면 정책이 다시 붙는다.

풀까지 지울 때는 "정리(삭제) 방법" 7단계의 `app-auth/` 부분을 따른다.

### 계정 이전 (MEG-361)

**사람이 로컬에서 `export` → 가져오기 작업 → `retry` → `map` → `verify` 순서로 실행한다.** Supabase Auth 계정을 비밀번호 해시째 Cognito로 옮기고, 옛 ID와 새 ID(`sub`)의 대응표를 만든다. 스크립트는 `backend/scripts/import_accounts.py`다. 2026-12-23 현재 스크립트를 실제 Supabase와 Cognito에서 실행한 적은 없다. stg 풀은 AWS CLI로 설정과 CSV 머리글만 조회했다(읽기 전용).

> **가져오기를 시작하려면 풀에 자동 확인 속성이 있어야 한다.** AWS 문서는 자동 확인 속성(`auto_verified_attributes`)이 하나도 없는 풀에서는 가져오기 작업이 시작되지 않는다고 한다. 2026-12-23에 조회한 stg 풀의 `AutoVerifiedAttributes`는 없음(`null`)이었다. 이 폴더는 MEG-362부터 `auto_verified_attributes = ["email"]`을 둔다. 적용했는지는 아래 시작 조건 1에서 확인한다.

**스크립트가 지키는 것**

- 화면에는 개수와 오류 코드만 나온다. 이메일, 해시, 비밀번호, ID는 나오지 않는다.
- 결과 파일은 git이 무시하는 `backend/.account-import/<env>/`에만 쓴다.
- 같은 명령을 다시 실행해도 계정이 중복되지 않는다. 로그인할 수 있는 계정은 `retry`가 건너뛰고, 이미 있는 `Username`은 Cognito 가져오기도 건너뛴다.
- 풀 이름이 `-cs-app-<env>`로 끝나지 않으면 멈춘다. **덤프가 어느 환경의 것인지는 스크립트가 알 수 없으므로 직접 확인한다.** 운영 해시를 stg 풀에 넣지 않는다.

**파일의 보관 위치와 삭제 시점**

모두 운영자 PC의 `backend/.account-import/<env>/`에만 둔다. 저장소 폴더가 OneDrive 같은 클라우드에 동기화되지 않는지 먼저 확인한다. worktree를 지우거나 `git clean -x`를 실행하면 이 폴더도 사라지므로 오래 둘 저장소 폴더에서 실행한다. 이슈, PR, 채팅에는 어떤 파일도 올리지 않는다.

**Windows에서는 폴더 권한이 파일을 보호한다.** 스크립트는 파일을 `0o600`으로 만들지만 Windows에서는 이 값이 다른 사용자의 읽기를 막지 못한다. `source.sql`은 스크립트가 만들지도 않는다. 그래서 1번에서 덤프를 받기 전에 `icacls`로 이 폴더를 본인만 쓸 수 있게 바꾼다. PC 관리자는 권한을 되돌릴 수 있으므로 공용 PC에서는 실행하지 않는다.

| 파일 | 내용 | 지우는 때 |
|---|---|---|
| `source.sql` | 덤프 원본. 해시와 사용자 데이터 | `export`가 0으로 끝난 직후 |
| `import.csv`, `import-retry.csv` | 이메일, **비밀번호 해시** | `verify`가 0으로 끝난 직후. 이전을 중단하면 그날 |
| `*.tmp`(예: `import.csv.tmp`) | 쓰는 도중 스크립트가 죽으면 남는 임시 파일. **비밀번호 해시나 초기 비밀번호가 들어 있을 수 있다** | 스크립트가 중간에 죽은 것을 안 직후. 늦어도 해시 파일을 지울 때 |
| `initial-passwords.csv` | 새로 준 초기 비밀번호 | 각 사용자에게 전달한 직후 |
| `accounts.json`, `mapping.csv`, `mapping-env.txt` | 옛 ID, 이메일, 대응표와 그 환경 표지(비밀번호 해시 없음) | 되돌리기 기간(전환 뒤 2주)이 끝난 뒤. stg 연습이면 연습이 끝난 뒤 |

**시작 조건**

1. 풀의 자동 확인 속성에 `email`이 있다(MEG-362). `aws cognito-idp describe-user-pool --region ap-northeast-2 --user-pool-id $pool --query "UserPool.AutoVerifiedAttributes"`가 `["email"]`이어야 한다. 2026-12-23 조회에서는 없음(`null`)이었다.
2. `import.tf`의 로그 역할과 로그 그룹이 적용돼 있다. 위 \"적용 순서\" 1의 plan 기대값을 따른다. 다르면 적용하지 않는다.
3. 앱의 쓰기와 계정 발급, 비밀번호 변경을 멈췄다. 덤프 뒤에 만든 계정과 바꾼 비밀번호는 옮겨지지 않는다. 아래 "한계"도 읽는다.
4. `AWS_PROFILE`이 이 풀에 `cognito-idp`의 `DescribeUserPool`, `GetCSVHeader`, `ListUsers`, `AdminCreateUser`, `AdminSetUserPassword`와 가져오기 작업(`*UserImportJob*`), 로그 역할의 `iam:PassRole`, 로그 읽기를 할 수 있는 관리자 프로필이다.
5. `aws cognito-idp create-user-import-job help`에 `--password-hashing-algorithm`이 나온다. 없으면 AWS CLI를 올린다. 2026년 7월에 나온 기능이라 예전 CLI에는 없다.

**한계: 다시 덤프해도 이미 가져온 계정의 비밀번호는 바뀌지 않는다.** Cognito 가져오기는 이미 있는 계정을 건너뛴다. 첫 가져오기 뒤 Supabase에서 비밀번호를 바꾼 사용자는 Cognito에 옛 비밀번호로만 로그인할 수 있다. `verify`는 해시를 비교할 수 없어 이 경우에도 0으로 끝난다. 그래서 첫 가져오기부터 전환이 끝날 때까지 Supabase의 비밀번호 변경을 계속 막는다. 덤프를 다시 만드는 것은 아직 옮기지 않은 계정을 더할 때만 쓰고, 비밀번호 변경을 반영하는 방법으로 쓰지 않는다. 그 사이 비밀번호를 바꾼 사용자가 있으면 운영자가 Cognito에서 새 비밀번호를 정해 준다. 이 스크립트에는 그 기능이 없다.

**1. 덤프와 내보내기**

`$env:SUPABASE_DB_URL`에는 옮길 환경의 연결 문자열을 넣는다.

```powershell
cd infra\app-auth
$pool = (terraform output -json user_pool_ids | ConvertFrom-Json).stg
$role = (terraform output -json user_import_role_arns | ConvertFrom-Json).stg
cd ..\..
$dir = "$PWD\backend\.account-import\stg"
New-Item -ItemType Directory -Force $dir | Out-Null
icacls $dir /inheritance:r /grant:r "$(whoami):(OI)(CI)F"     # 상속 권한을 없애고 본인만 허용한다
icacls $dir                                                   # 본인 한 줄만 나와야 한다. 다르면 덤프를 받지 않는다
npx supabase db dump --db-url $env:SUPABASE_DB_URL --data-only --use-copy --schema auth,public -x auth.sessions,auth.refresh_tokens,auth.identities,auth.audit_log_entries,auth.one_time_tokens,auth.flow_state -f "$dir\source.sql"
cd backend
$target = "--env", "stg", "--pool-id", $pool
uv run python -m scripts.import_accounts export @target --dump "$dir\source.sql"
```

- **0으로 끝나면** `Remove-Item "$dir\source.sql"`로 덤프를 지운다.
- **3으로 끝나면** "사람이 확인할 계정"이 있다. 아래 표를 보고 원본을 고친 뒤 덤프부터 다시 만든다.

| 출력 | 할 일 |
|---|---|
| 새 비밀번호를 줄 계정 | 해시가 없거나, bcrypt가 아니거나, cost가 12를 넘는다. 3번의 `retry`가 초기 비밀번호를 준다 |
| `profiles`가 없어 옮기지 않는 계정 | 옮기지 않는다. 옛 ID는 `accounts.json`의 `without_profile`에 있다 |
| 비활성 계정 | 함께 옮긴다. `profiles.is_active=false`가 로그인을 막는다 |
| 확인할 계정(이메일 미확인, 로그인 차단) | Supabase에서는 로그인할 수 없지만 그대로 옮기면 로그인된다. 옮길 계정이면 Supabase에서 확인 처리하거나 차단을 풀고, 막을 계정이면 `profiles`를 비활성으로 바꾸고 차단을 푼다 |
| 확인할 계정(이메일 중복, 쓸 수 없는 이메일, 삭제 표시) | 옛 ID는 `accounts.json`의 `blocked`에 있다. 어느 계정을 남길지 정해 Supabase에서 고친다 |

**2. 가져오기 작업**

작업은 계정 전체에서 한 번에 하나만 돌 수 있다. 업로드 주소는 15분 뒤 만료된다. 늦었으면 작업을 새로 만든다.

```powershell
$csv = "$dir\import.csv"     # 다시 가져올 때는 import-retry.csv
$job = aws cognito-idp create-user-import-job --region ap-northeast-2 --user-pool-id $pool --job-name "accounts-$(Get-Date -Format yyyyMMddHHmmss)" --cloud-watch-logs-role-arn $role --password-hashing-algorithm BCRYPT --query UserImportJob --output json | ConvertFrom-Json
curl.exe -sS -o NUL -w "%{http_code}" -T $csv -H "x-amz-server-side-encryption:aws:kms" $job.PreSignedUrl     # 200이어야 한다
aws cognito-idp start-user-import-job --region ap-northeast-2 --user-pool-id $pool --job-id $job.JobId --query UserImportJob.Status
aws cognito-idp describe-user-import-job --region ap-northeast-2 --user-pool-id $pool --job-id $job.JobId --query "UserImportJob.[Status,ImportedUsers,SkippedUsers,FailedUsers,CompletionMessage]"
```

마지막 명령은 `Succeeded`, `Failed`, `Stopped` 중 하나가 나올 때까지 다시 실행한다. `Succeeded`여도 실패한 계정이 있을 수 있으니 `FailedUsers`를 본다. 실패가 있으면 원인을 로그에서 찾는다. 로그에는 CSV 줄 번호와 까닭만 있고 사용자 데이터는 없다.

```powershell
$group = "/aws/cognito/userpools/$pool/" + (aws cognito-idp describe-user-pool --region ap-northeast-2 --user-pool-id $pool --query UserPool.Name --output text)
aws logs filter-log-events --region ap-northeast-2 --log-group-name $group --log-stream-name-prefix $job.JobId --query "events[].[message]" --output text | Select-String "FAILED"
```

작업이 시작되지 않거나 로그 역할 오류가 나면 역할의 권한을 넓히지 말고 오류 코드를 이슈에 남긴다. AWS 문서의 역할은 `/aws/cognito/*` 전체를 허용하지만 우리 역할은 이 풀의 로그 그룹만 허용한다. 좁힌 권한으로도 작업이 도는지는 확인하지 못했다.

**3. 실패한 계정만 다시 처리**

```powershell
uv run python -m scripts.import_accounts retry @target          # 미리 보기
uv run python -m scripts.import_accounts retry @target --apply
```

- **해시가 있는 계정:** `import-retry.csv`에 빠진 계정만 쓰고 3으로 끝난다. 이 파일로 2번을 다시 한다.
- **해시가 없는 계정:** 메일을 보내지 않고 계정을 만들어 초기 비밀번호를 정한다. 비밀번호는 `initial-passwords.csv`에 남는다. **`retry`가 0으로 끝난 뒤** 사용자마다 따로 전달한다. 서버 오류(5xx)처럼 적용됐는지 알 수 없는 실패는 비밀번호를 목록에 남겨 두므로, 그 전에는 아직 쓸 수 없는 비밀번호가 섞여 있을 수 있다.
- **다시 가져와도 실패하는 계정:** 로그에서 까닭을 확인한 뒤 `--new-passwords --apply`로 초기 비밀번호를 준다. **아직 가져오지 않은 모든 계정에 적용되므로 미리 보기의 개수를 먼저 확인한다.**
- **`AliasExistsException`:** 같은 이메일을 쓰는 다른 계정이 풀에 있다. 어느 쪽을 남길지 사람이 정한다.
- 중간에 멈췄으면 같은 명령을 다시 실행한다. 0으로 끝날 때까지 되풀이한다.

**4. 대응표와 대조**

```powershell
uv run python -m scripts.import_accounts map @target
uv run python -m scripts.import_accounts verify @target --mark
```

`--mark`는 대조가 일치할 때만 `mapping-env.txt`에 환경 이름과 대응표의 해시를 적는다. 데이터 이전의 `load`가 이 파일로 다른 환경의 대응표를 거부한다. `map`을 다시 실행했으면 `verify --mark`도 다시 한다.

`verify`가 0이면 옮길 계정 수, Cognito 계정 수, 대응표 줄 수가 같고 모두 로그인할 수 있는 상태다. 0이 나오면 해시 파일을 지운다.

```powershell
Remove-Item "$dir\import.csv", "$dir\import-retry.csv", "$dir\source.sql", "$dir\*.tmp" -ErrorAction SilentlyContinue
Get-ChildItem $dir -Name     # accounts.json, mapping.csv, mapping-env.txt(와 전달 전의 initial-passwords.csv)만 남아야 한다
```

| 출력 | 할 일 |
|---|---|
| **전환을 멈춘다: 새 ID(`sub`)가 UUID 모양이 아닌 계정** | **전환을 중단하고 MEG-303에 개수를 남긴다.** DB의 `uuid` 열에 넣을 수 없다. AWS는 `sub`가 UUID 표준을 따른다고 보장하지 않는다. 풀을 다시 만들거나 값을 바꿔 넣지 않는다 |
| 빠진 계정, 로그인할 수 없는 상태 | 3번을 다시 한다. 방금 만든 계정은 목록에 늦게 나올 수 있으니 몇 분 뒤 다시 대조한다 |
| 목록에 없는 계정 | 풀에서 직접 만든 시험 계정인지 본다. 지울지는 사람이 정한다 |
| 내보낼 때 사람이 확인할 것으로 남긴 계정 | 1번의 표대로 원본을 고치고 덤프부터 다시 한다 |
| 대응표가 현재 계정과 다름 | `map`을 다시 실행한다. 풀을 새로 만들었거나 계정을 지웠다가 다시 만들면 `sub`가 바뀐다 |

`mapping.csv`(`old_id,new_id`)는 DB 이전(MEG-327)에서 사용자 ID를 바꿀 때 쓴다. `verify`가 0이 아니면 넘기지 않는다.

**확인한 것**

- 풀의 CSV 머리글에 `password_hash` 열이 있다: 확인함(2026-12-23, stg 풀 `get-csv-header` 응답에 `password_hash` 있음). 머리글은 22개이고 마지막이 `password_hash`이며 `cognito:username`도 있다. AWS 문서의 응답 예시에는 이 열이 없어 직접 조회했다. 열이 없으면 `export`는 해시 파일을 만들기 전에 멈춘다.

**아직 확인하지 못한 것** (stg 연습에서 확인한다)

- 자동 확인을 켠 뒤 관리자가 만들거나 가져온 계정에 메일이 가지 않는지. 문서에는 사용자가 직접 가입할 때 코드를 보낸다고만 적혀 있다.
- 좁힌 로그 역할로 작업이 시작되는지. Cognito가 역할을 맡을 때 `aws:SourceArn`을 보내는지는 문서에 없어, 값이 오면 이 풀인지 확인하고 오지 않으면 통과시키는 조건(`ArnEqualsIfExists`)을 썼다.
- 로그의 줄 번호가 머리글 줄을 세는지.
- 비밀번호 해시 가져오기가 Essentials 요금제에서 되는지. 요금제 표에는 사용자 가져오기가 모든 요금제에 있지만, 해시에 관한 설명은 따로 없다.
- 운영 해시의 형식과 cost, 공백이 든 기존 비밀번호로 로그인되는지(MEG-303 설계 9절 1·7번).

근거: AWS 문서 [Importing users into user pools from a CSV file](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-using-import-tool.html), [CreateUserImportJob](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_CreateUserImportJob.html), [Working with user attributes](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html)(2026-12-23 확인).

## stg에서 S3를 단독으로 켜 보기 (MEG-359)

**사람이 복사 → 전환 → 확인 → 되돌리기 → 정리 순서로 한다.** stg ECS 앱의 이미지 저장소만 S3로 잠깐 바꿔 권한, 서명 URL, 업로드, 삭제를 확인하고 Supabase로 되돌리는 절차다. DB와 인증은 그대로 Supabase를 쓴다. 설계는 MEG-336 "이미지 S3 이전 설계 점검 v4" 6절 E다. 2026-12-23 현재 실행한 적은 없다.

**시작하기 전에 알아 둘 것**

- **apply만으로는 앱이 바뀌지 않는다.** 새 태스크 정의 버전만 생기고, 다음 배포 때 반영된다.
- **시험용 용어만 만들고 지운다.** stg ECS와 Vercel 스테이징은 Supabase 스테이징 DB를 함께 쓴다. S3에만 올린 이미지는 Vercel 스테이징 화면에서 깨진다.
- **기존 노트와 용어는 지우거나 고치지 않는다.** 전환 중에 지우면 S3의 복사본만 지워지고 Supabase에 파일이 남는다.
- 전환해 둔 동안 Vercel 스테이징에서 새로 올린 사전 이미지는 S3에 없어 stg ECS 화면에서 깨진다. 확인하는 동안에는 Vercel 스테이징에서 이미지를 올리지 않는다.
- 버킷 이름과 파일 경로, 서명 URL은 이슈, PR, 채팅에 옮기지 않는다.

**1. 복사**

위 "이미지 S3 이전·대조" 절대로 stg의 노트와 사전을 각각 복사하고 `verify`가 0인지 확인한다. 덤프 → `copy` 미리 보기 → `copy --apply` → `verify` 순서다. 이 절차에서는 쓰기를 멈추지 않으므로, 복사한 뒤에 Vercel 스테이징에서 올린 이미지는 S3에 없다.

**2. S3로 전환**

1. `app-images/`에서 버킷 이름을 확인한다.
   ```powershell
   cd infra\app-images
   terraform output bucket_names
   ```
2. `app/terraform.tfvars`의 `app_settings.stg`에서 세 값을 함께 바꾼다. **지금 값(Supabase 버킷 이름 두 개)은 되돌릴 때 쓰므로 저장소 밖에 적어 둔다.**

   | 이름 | 바꿀 값 |
   |---|---|
   | `IMAGE_STORAGE` | `s3` |
   | `NOTE_IMAGE_BUCKET` | `bucket_names`의 `note` |
   | `GLOSSARY_IMAGE_BUCKET` | `bucket_names`의 `glossary` |

   하나만 바꾸거나 노트와 사전을 뒤바꾸면 plan이 `app_settings` 검사에서 멈춘다.
3. **지금 서비스가 쓰는 태스크 정의 버전 번호를 적어 둔다.** 급하게 되돌릴 때 이 번호가 필요하다. 아래 명령이 내는 ARN의 맨 끝 `:` 뒤 숫자다.
   ```powershell
   aws ecs describe-services --region ap-northeast-2 --cluster <owner>-cs-app --services <owner>-cs-app-stg --query "services[0].taskDefinition" --output text
   ```
4. plan을 만든다.
   ```powershell
   cd ..\app
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `aws_ecs_task_definition.app["stg"]` 교체 하나, `Plan: 1 to add, 0 to change, 1 to destroy.`가 나와야 한다(stg만일 때). 백엔드 환경변수 세 개가 바뀌는 것 말고 다른 변경이 있으면 적용하지 말고 이슈에 알린다.
5. 적용한다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
6. 배포한다. 다음 `staging` 병합을 기다리거나, 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다([AWS 앱 배포](../docs/app-deploy.md)). `aws ecs update-service --force-new-deployment`는 옛 태스크 정의를 다시 쓰므로 반영되지 않는다.
7. 배포가 끝나면 stg 화면에서 노트를 열고, 브라우저 개발자 도구의 Network 탭에서 이미지 주소가 `s3.ap-northeast-2.amazonaws.com`으로 끝나는 호스트인지 본다. Supabase 주소면 아직 옛 태스크다.

**3. 확인 (AC-1~4)**

화면은 사람이 보고, 로그와 버킷은 AI가 읽기 전용으로 볼 수 있다. 결과는 MEG-359 작업 기록에 AC별로 남긴다.

| AC | 확인할 것 | 방법 |
|---|---|---|
| AC-1 | 노트, 사전, AI 설명 화면에서 이미지가 열린다 | 이미지가 있는 노트, 사전 용어, AI 설명을 각각 연다 |
| AC-2 | 5분이 지난 URL은 열리지 않고, 화면이 새 URL을 받는다 | Network 탭에서 이미지 주소를 복사해 두고 5분 넘게 기다린 뒤 아래 `curl.exe` 명령으로 연다. 403이어야 한다. 화면 쪽은 이미지가 여러 개인 긴 노트를 열고 아래쪽 이미지까지 내리지 않은 채 5분 넘게 기다린 뒤 내려 본다. 이미지가 깨진 채 남지 않고 보여야 한다. 사전 용어도 5분 뒤에 다시 열어 본다 |
| AC-3 | 시험용 용어로 업로드와 삭제가 되고, 삭제 작업이 `done`이 된다 | 운영자 화면에서 시험용 용어를 새로 만들고 이미지를 올려 보이는지 본다. 그 이미지와 용어를 지운 뒤 아래 SQL로 작업 상태를 본다 |
| AC-4 | 버킷 주소로 직접 열면 거부된다 | 이미지 주소에서 `?` 뒤를 모두 지우고 새 탭에서 연다. 403(`AccessDenied`)이어야 한다 |

AC-2의 만료는 브라우저 새 탭으로 확인하지 않는다. 브라우저가 앞서 받은 이미지를 캐시에서 다시 보여 주면 만료된 주소도 열린 것처럼 보일 수 있다(추정이며 stg에서 확인한 적은 없다). 캐시를 쓰지 않는 `curl.exe`로 상태 코드만 본다. 서명 URL이 터미널 기록에 남지 않게 클립보드에서 바로 읽는다.

```powershell
curl.exe -s -o NUL -w "%{http_code}" (Get-Clipboard)
```

5분 안에는 200, 5분이 지나면 403이 나와야 한다. `curl.exe`를 쓸 수 없으면 시크릿 창에서 열거나 개발자 도구의 **Disable cache**를 켠 채 연다.

AC-3의 삭제 작업은 Supabase SQL Editor에서 읽기 전용으로 본다. 경로는 출력하지 않는다.

```sql
select status, count(*), max(done_at) as last_done
from storage_delete_jobs
where bucket in ('<S3 노트 버킷>', '<S3 사전 버킷>')
group by status;
```

`done`만 있어야 한다. 태스크 역할에는 `ListBucket`이 없어 없는 파일을 열면 404가 아니라 403이 나온다("앱 이미지 버킷" 절).

**`pending`이 남으면 AC-3은 실패다.** 화면에서는 삭제가 성공으로 보여도 S3의 파일은 남아 있다. 사전 이미지 삭제는 S3 요청이 실패해도 204를 돌려주고 작업만 `pending`으로 남긴다(`backend/app/admin_glossary.py`의 `_remove_objects`). **이 작업은 다시 시도되지 않는다.** 자동 재시도는 노트 버킷에만 있다(`backend/app/supabase.py`의 `retry_note_image_deletions`). 업로드가 중간에 끊겨 남은 `pending`도 같다. 아래 순서로 사람이 정리한다.

1. 원인을 본다. CloudWatch 로그 그룹 `/ecs/<owner>-cs-app-stg`에서 `object_delete_failed`를 찾는다. `kind`가 `SupabaseConfigError`면 권한이나 설정 문제이고, `SupabaseUnavailable`이면 연결 문제다. 원인은 MEG-359 작업 기록에 남긴다.
2. 남은 작업의 경로를 Supabase SQL Editor에서 본다. 결과에 경로가 나오므로 이슈, PR, 채팅에 옮기지 않는다.
   ```sql
   select id, object_path from storage_delete_jobs
   where bucket = '<S3 사전 버킷>' and status = 'pending';
   ```
3. **이미지 관리자**(`app-images/`의 `image_admin_arns`에 든 사람)가 S3 객체를 직접 지운다. 버킷 정책이 다른 사용자의 객체 접근을 거부한다.
   ```powershell
   aws s3 rm "s3://<S3 사전 버킷>/<경로>"
   ```
   지우지 않으면 파일이 현재 버전으로 남는다. 14일 뒤 지우는 규칙은 이전 버전에만 걸리므로, 현재 버전은 기간이 지나도 지워지지 않는다. 지운 뒤에는 이전 버전이 되어 14일 뒤 없어진다.
4. 작업을 닫는다. 앱에는 사전 작업을 닫는 길이 없어 **사람이 DB를 직접 고쳐야 한다.** 아래 SQL은 사람이 Supabase SQL Editor에서 실행한다(AI는 원격 DB에 쓰지 않는다). 3번에서 지운 작업의 `id`만 넣는다.
   ```sql
   update storage_delete_jobs set status = 'done', done_at = now()
   where id in (<2번의 id>) and bucket = '<S3 사전 버킷>' and status = 'pending';
   ```
   앱이 삭제에 성공했을 때 쓰는 값과 같다(`remove_glossary_objects`). 바뀐 행 수가 넣은 `id` 수와 같은지 본다.

이미지가 열리지 않으면 CloudWatch 로그 그룹 `/ecs/<owner>-cs-app-stg`에서 `app.image_storage` 로그를 본다. 화면이 쓸 수 없는 상태면 아래 "급할 때"로 먼저 되돌린다.

**4. 되돌리기 (AC-5)**

1. **시험용 용어를 먼저 지운다.** S3로 전환해 둔 동안에 지워야 앱이 S3의 파일도 지운다. 3단계의 SQL에 `pending`이 없는지 다시 본다. 있으면 3단계의 정리 순서를 먼저 끝낸다. S3 버킷 이름으로 남은 `pending`은 되돌린 뒤에도 처리되지 않는다. 사전 작업은 재시도가 없고, 노트 재시도는 지금 설정된 버킷의 작업만 본다.
2. `app/terraform.tfvars`의 세 값을 원래대로 바꾼다. `IMAGE_STORAGE = "supabase"`, 버킷 이름 두 개는 적어 둔 Supabase 버킷 이름이다. 버킷 이름을 S3 그대로 두면 plan이 멈춘다.
3. 2단계의 4~6번처럼 plan(`1 to add, 0 to change, 1 to destroy`), apply, 배포를 한다.
4. stg 화면에서 노트, 사전, AI 설명의 이미지가 다시 열리는지 본다(AC-5). 이미지 주소가 Supabase 주소여야 한다.

**급할 때** (화면을 쓸 수 없어 위 순서를 기다릴 수 없을 때)

1. `staging` 병합을 멈춘다.
2. Actions → **App ops** → **Run workflow**에서 브랜치 `staging`, `environment`는 `stg`, `action`은 `rollback`을 고르고, **`revision`에 2단계 3번에서 적어 둔 번호를 넣는다**([AWS 앱 배포](../docs/app-deploy.md)의 "되돌리기"). 로그 끝의 `ROLLED_BACK stg to revision <번호>`를 확인한다.
3. **여기서 끝내지 않는다.** 위 2~3번(tfvars 되돌리기, apply, 배포)을 바로 한다. 하지 않으면 다음 배포가 최신 태스크 정의의 S3 설정을 다시 가져온다.

**`revision`을 비우지 않는다.** 비우면 지금 버전과 이미지가 다른 가장 최근 버전을 고른다(`.github/scripts/ecs_deploy.py`의 `rollback_target`). 이 절차에서는 그 버전이 되돌아갈 곳이 아니다.

| 전환을 배포한 방법 | `revision`을 비우면 |
|---|---|
| 같은 커밋을 **Re-run all jobs**로 다시 배포 | 이미지가 같은 직전 버전(Supabase 설정)을 건너뛴다. 더 옛 커밋의 버전으로 가거나, 그런 버전이 없으면 `No earlier released revision with different images`로 멈춘다 |
| 새 병합으로 배포 | 직전 버전으로 가지만, 맞는 것은 그 뒤 다른 배포가 없었을 때뿐이다 |
| 전환한 뒤 새 병합이 한 번 더 배포됨 | 그 앞의 버전, 곧 S3 설정이 든 버전으로 간다. 되돌려지지 않는다 |

전환한 뒤 새 병합이 배포됐으면 적어 둔 번호의 버전은 그 병합보다 옛 코드다. 번호를 넣어 되돌리면 코드도 함께 옛것이 되고, 3번의 배포가 최신 코드를 Supabase 설정으로 다시 올린다. 적어 둔 번호가 없으면 ECS 콘솔에서 서비스의 배포 기록을 보고 S3로 바꾸기 직전 버전을 찾는다.

**5. 정리**

- 시험용 용어가 사전에 남아 있지 않은지 stg ECS 화면과 Vercel 스테이징 화면에서 본다.
- 시험으로 올렸다 지운 파일은 삭제 작업이 `done`이면 S3에 이전 버전으로 14일 남았다가 지워진다. 따로 지우지 않는다. `pending`으로 남았던 작업은 3단계의 정리 순서로 끝냈는지 본다.
- 1단계에서 복사한 이미지는 S3에 그대로 둔다. 8번(stg 전체 이전 연습)에서 다시 복사하면 없는 파일만 올라간다. 그 사이 Supabase에서 지운 이미지는 "S3에만 n개"로 나오므로 "이미지 S3 이전·대조" 절대로 사람이 정리한다.
- **시험 뒤에도 S3 설정이 든 태스크 정의 버전이 남는다.** 배포로 등록된 버전은 Terraform이 지우지 않는다. 그 뒤 새 병합이 배포된 다음 App ops `rollback`을 `revision` 없이 실행하면 이 버전을 골라 stg가 다시 S3를 쓸 수 있다. 그래서 **이후 stg 되돌리기에는 `revision` 번호를 넣는다.** 되돌린 뒤에는 이미지 주소가 Supabase 주소인지 본다. S3 설정 버전의 번호(2단계 3번에서 적은 번호보다 크고, 4단계에서 되돌려 배포한 버전보다 작은 번호)를 MEG-359 작업 기록에 남긴다. 그 버전들을 등록 해제(deregister)해 후보에서 빼는 방법도 있다. 할지는 사람이 정한다.
- 덤프 파일과 적어 둔 버킷 이름을 지운다. 버전 번호는 비밀이 아니므로 작업 기록에 남겨도 된다.
- AC별 결과, 걸린 시간, 발견한 문제를 MEG-359 작업 기록에 남긴다.

## PostgREST 컨테이너 (MEG-364)

앱 태스크에 PostgREST 컨테이너를 더해 앱의 DB 요청을 Supabase 대신 Aurora(`cs_<env>`)로 보내는 스위치다. 설계는 MEG-327 "Aurora 이전 설계 보고서 v1" 4.2절이다. **기본은 꺼짐이고, 꺼져 있으면 `infra\app`의 plan은 바뀌지 않는다.** 켠 적은 아직 없다.

**켜기 전에 알아 둘 것**

- **켜면 앱이 다른 DB를 본다.** Aurora에 스키마와 데이터를 옮기고 대조한 뒤, 사람이 승인했을 때만 켠다.
- **apply만으로는 앱이 바뀌지 않는다.** 다음 배포부터 바뀐다. apply한 뒤의 `staging` 배포는 태스크가 0개면 앱을 Aurora로 넘기고, 태스크가 남아 있으면 실패한다. 그래서 켜고 끄는 동안 다른 병합을 멈춘다.
- **옛 태스크와 새 태스크를 함께 돌리지 않는다.** 배포 중에는 둘이 겹쳐, 옛 태스크는 Supabase에 쓰고 새 태스크는 Aurora에 쓴다. 켜거나 끄기 전에 stg를 0개로 멈춘다. 태스크가 남아 있으면 배포와 되돌리기가 `Stop the service (0 tasks) first`로 멈춘다. 배포가 실패한 뒤 아직 도는 옛 태스크의 버전으로 돌아가는 것만 예외다.
- **도는 prd에서 켜고 끄는 방법은 아직 정하지 않았다.** 첫 배포 전(태스크 0개)에 켜는 순서는 "앱 기반" 절의 "prd를 더할 때"에 있다. App ops는 prd를 0개로 만들 수 없어서, 지금은 prd의 스위치를 바꾸는 배포가 위 검사에서 멈춘다. 서비스를 잠깐 멈추는 방법과 시점을 사람이 정한 뒤 이 절에 더한다. 아래 켜고 끄는 순서는 stg용이다.
- **켠 뒤에는 `infra\app`의 모든 plan에서 `postgrest` 컨테이너가 사라지지 않는지 본다.** `terraform.tfvars`는 커밋하지 않고 작업 폴더마다 따로 둔다. `postgrest_image_tags`가 없는 폴더에서 apply하면 스위치가 꺼진다. 이때 plan에 유예 시간 180 → 60이 보인다.

**구성**

| 항목 | 값 | 이유 |
|---|---|---|
| 접속 경로 | 앱 → `127.0.0.1:3000`, 관리 포트 `127.0.0.1:3001` | 같은 태스크의 컨테이너만 닿는다. 포트 등록과 보안 그룹 규칙은 더하지 않는다 |
| DB 접속 | `cs_authenticator_<env>`, `verify-full` | 비밀번호는 `PGPASSWORD`로 따로 넘겨 특수문자가 있어도 된다 |
| 시작 순서 | PostgREST가 DB에 붙은 뒤 앱이 시작 | 배포가 30초쯤 길어진다. 켠 환경은 ALB 유예 시간을 60초에서 180초로 늘린다 |
| 프로세스가 죽을 때 | 태스크 전체를 바꾼다(`essential`) | 앱은 PostgREST 없이는 503만 낸다 |
| DB가 끊길 때 | 약 5분까지는 태스크를 그대로 두고, DB가 돌아오면 스스로 다시 붙는다 | 30초 간격으로 10번 실패해야 비정상이 된다. **5분을 넘기면 태스크를 바꾼다.** 새 태스크도 DB에 붙어야 앱을 시작하므로, DB가 돌아올 때까지 실패하고 다시 뜨기를 반복할 것으로 보인다(추정, Fargate 미검증). 이대로 받아들일지는 사람이 정한다(미결정) |
| DB 연결 수 | 태스크마다 최대 11개(풀 10, 알림 1) | 배포로 겹치면 환경마다 22개, stg와 prd가 동시에 겹치면 44개 |
| CPU·메모리 | 그대로(0.5 vCPU, 1GB) | 로컬에서 잰 PostgREST 메모리는 12MB 이하다. Fargate에서는 아직 재지 않았다 |

태스크 안의 통신은 암호화하지 않는다. 그래서 컨테이너에 프록시 환경변수(`HTTP_PROXY` 등)를 넣지 않는다. `app_settings`는 그런 이름을 거부한다.

**켜는 순서 (사람, 승인받은 뒤)**

**먼저 확인: PR #295(앱이 `DB_REST_URL`을 읽는 변경)가 들어간 커밋이 stg에 배포돼 있어야 한다.** 없으면 앱은 새 설정을 무시하고 계속 Supabase에 쓴다. 이때도 PostgREST는 정상이라 배포와 smoke가 통과한다. 마지막으로 성공한 stg 배포의 커밋 SHA로 확인한다. 한 줄 이상 나와야 하고, 아무것도 나오지 않으면 켜지 않는다.

```powershell
git fetch origin staging
git grep -n "DB_REST_URL" <배포된 커밋 SHA> -- backend/app/config.py
```

1~3단계는 한 작업 폴더에서 이어서 한다. 최신 `staging`을 받은 깨끗한 폴더를 쓴다. 폴더를 바꾸면 `terraform init`을 다시 해야 2단계의 `terraform output`이 된다.

1. **저장소와 권한을 만든다.** `owner`는 `app/`과 같은 값이다. `app/`과 `nrag-aurora/`를 먼저 적용해 두어야 한다.
   ```powershell
   cd infra\app-postgrest
   Copy-Item terraform.tfvars.example terraform.tfvars   # owner를 채운다
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 3 to add, 0 to change, 0 to destroy.`가 나와야 한다(stg만일 때. 저장소, 수명 주기, 역할 정책).
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
2. **이미지를 올린다.** 1단계와 같은 폴더의 저장소 루트에서 실행한다(`cd ..\..`). 태그는 커밋 SHA 40자다. 배포 워크플로는 이 이미지를 만들지 않는다.
   ```powershell
   git status --short   # 아무것도 나오지 않아야 한다
   $sha  = git rev-parse HEAD
   $repo = (terraform -chdir=infra/app-postgrest output -json repository_urls | ConvertFrom-Json).stg
   aws ecr get-login-password --region ap-northeast-2 | docker login --username AWS --password-stdin $repo.Split('/')[0]
   docker build --provenance=false --platform linux/amd64 -t "${repo}:$sha" db/postgrest
   docker push "${repo}:$sha"
   $sha
   ```
3. **시크릿에 값을 넣는다.** 값이 없으면 새 태스크가 시작하지 않는다.
   - `<owner>-cs-db-authenticator-stg`: `cs_authenticator_stg`의 비밀번호. `{"username":"...","password":"..."}` 형식이고, DB 역할의 비밀번호와 같아야 한다.
   - 앱 시크릿: 아래 명령이 지금 값에 `PGRST_JWT_SECRET`과 `DB_REST_JWT`를 더한다. 값은 화면에 나오지 않는다. 이미 있는 키는 그대로 남는다.
   ```powershell
   $file = "$env:TEMP\cs-app-stg.json"
   aws secretsmanager get-secret-value --region ap-northeast-2 --secret-id <owner>-cs-app-stg --query SecretString --output text | Set-Content -Encoding utf8 $file
   python -X utf8 db/postgrest/add_db_jwt.py stg $file
   if ($LASTEXITCODE -eq 0) { aws secretsmanager put-secret-value --region ap-northeast-2 --secret-id <owner>-cs-app-stg --secret-string "file://$file" --query Name }
   Remove-Item $file
   ```
   끝에 시크릿 이름이 나와야 한다. 나오지 않으면 시크릿은 바뀌지 않았다. 원인을 고칠 때까지 다음 단계로 가지 않는다.
4. **지금 버전 번호를 적고 stg를 멈춘다.** 번호는 "stg에서 S3를 단독으로 켜 보기" 2단계의 3번 명령으로 확인한다. 그다음 App ops에서 stg를 0개로 만든다([AWS 앱 배포](../docs/app-deploy.md)). ECS 콘솔에서 이 서비스의 태스크가 모두 `STOPPED`인지 본 뒤 다음 단계로 간다. 멈추는 중인 태스크는 이미 받은 요청을 옛 DB에 쓸 수 있고, 배포 스크립트가 이를 걸러 내는지는 확인하지 못했다. Vercel 스테이징도 같은 Supabase DB를 쓰므로 그쪽에서 쓰지 않도록 알린다.
5. **스위치를 켠다.** `infra\app\terraform.tfvars`에 2단계의 SHA를 넣는다.
   ```hcl
   postgrest_image_tags = { stg = "<커밋 SHA 40자>" }
   ```
   ```powershell
   cd infra\app
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   `Plan: 1 to add, 1 to change, 1 to destroy.`가 나와야 한다. 태스크 정의 교체 하나와, 서비스의 `health_check_grace_period_seconds` 60 → 180이다. 다른 변경이 있으면 적용하지 않는다. 이미지가 없거나 태그가 틀리면 plan이 멈춘다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   ```
6. **배포한다.** 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다. 로그에 `postgrest container: present`가 나와야 한다. 이 문구는 컨테이너가 있다는 뜻일 뿐, 앱이 Aurora를 쓴다는 증거가 아니다.
7. **화면과 접속을 확인한다.** 로그인, 노트 목록, 용어 검색, 저장이 되는지 본다. 로그 그룹 `/ecs/<owner>-cs-app-stg`의 `postgrest` 스트림에 `Successfully connected`가 있어야 한다. ECS 콘솔에서 태스크의 메모리 사용률도 적어 둔다.
8. **앱이 Aurora에 썼는지 확인한다.** 7단계가 모두 통과해도 앱이 Supabase를 쓰고 있을 수 있으므로 건너뛰지 않는다. 이 확인만 하는 도구는 없어서 운영자 화면과 Data API로 본다.
   1. 용어를 만들기 전에 Aurora에서 아래 SQL을 실행한다. `0`이 나와야 한다. `0`이 아니면 전에 만든 시험용 용어가 남은 것이다. 이때는 이 단계의 용어 이름과 SQL의 이름을 함께 다른 것으로 바꾸고 다시 `0`인지 본다.
      ```powershell
      $cluster = terraform -chdir=infra/nrag-aurora output -raw cluster_arn
      $secrets = terraform -chdir=infra/nrag-aurora output -json app_db_user_secret_arns | ConvertFrom-Json
      aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $secrets.'owner-stg' --database cs_stg --sql "SELECT count(*) FROM public.terms WHERE label = 'meg364check' AND source = 'glossary'" --query "records[0][0].longValue"
      ```
      저장소 루트에서 실행한다. `infra/nrag-aurora`를 init하지 않은 폴더면 먼저 `terraform -chdir=infra/nrag-aurora init "-backend-config=../backend.hcl"`을 한다. `owner` 시크릿에 값이 있어야 한다. 용어를 지워도 `terms` 행은 `source = 'ai'`로 남으므로 `source` 조건을 빼지 않는다.
   2. stg ECS의 운영자 화면에서 이름이 `meg364check`인 시험용 용어를 만든다.
   3. 같은 SQL을 다시 실행한다. `1`이 나와야 한다. `0`이면 앱이 Aurora에 쓰지 않은 것이므로 "끄는 순서"로 되돌린다.
   4. Vercel 스테이징 화면에는 이 용어가 없어야 한다. Vercel은 계속 Supabase를 쓴다.
   5. stg ECS의 운영자 화면에서 시험용 용어를 지운다.

**끄는 순서**

1. App ops에서 stg를 0개로 만들고, ECS 콘솔에서 이 서비스의 태스크가 모두 `STOPPED`인지 본 뒤 다음 단계로 간다. 켠 동안 Aurora에 쓴 내용은 Supabase로 돌아가지 않는다. 남길 것이 있는지 먼저 정한다.
2. `terraform.tfvars`에서 `postgrest_image_tags`를 지우고 plan·apply한다. 켤 때와 같이 `Plan: 1 to add, 1 to change, 1 to destroy.`다(유예 시간 180 → 60).
3. 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다. 로그에 `postgrest container: absent`가 나와야 한다.

급하면 1단계대로 stg를 0개로 만들고 태스크가 모두 `STOPPED`인지까지 본 뒤, 2·3단계 대신 App ops 되돌리기에 켜기 전 버전 번호를 넣는다. 되돌리기가 태스크를 다시 1개로 올린다. 0개로 멈추지 않으면 되돌리기가 거절된다. 번호를 비우면 PostgREST를 켜고 끈 경계를 넘는 버전은 고르지 않는다. 되돌린 뒤에는 바로 2단계를 한다. 하지 않으면 다음 배포가 다시 PostgREST를 켜려고 한다.

`app-postgrest/`와 시크릿 값은 지우지 않는다. PostgREST가 있던 버전으로 되돌리거나 그 버전의 태스크를 새로 띄울 때 필요하다.

**값이나 이미지를 바꿀 때**

- **DB 비밀번호:** DB 역할의 비밀번호를 바꾸면 도는 태스크가 곧 내려간다. PostgREST는 비밀번호가 틀리면 다시 시도하지 않고 끝나기 때문이다(로컬에서 확인). 그래서 환경마다 순서가 다르다.
  - **stg:** App ops에서 0개로 멈춘다 → DB 역할과 시크릿을 같은 비밀번호로 바꾼다 → App ops에서 1개로 켠다. 새 태스크가 시작할 때 새 시크릿을 읽는다.
  - **prd(미검증):** 0개로 멈출 수 없다. 시크릿을 먼저 바꾼다 → DB 역할을 바꾼다 → 곧바로 `--force-new-deployment`로 태스크를 새로 띄운다("앱 기반" 5단계). 새 태스크가 뜰 때까지 서비스가 잠깐 중단된다. 중단 시간은 재지 않았다. 시크릿이 옛 값이면 새 태스크도 시작하지 못하므로 순서를 바꾸지 않는다.
- **JWT 값:** 위 3단계를 다시 하고 태스크를 새로 띄운다. 두 값은 짝이라 하나만 바꾸면 모든 DB 요청이 401이 된다.
- **이미지:** `db/postgrest/Dockerfile`을 고쳐 병합한 뒤 2단계와 5·6단계를 한다. 이때 plan은 `1 to add, 0 to change, 1 to destroy.`다. 저장소에는 최근 이미지 10개만 남는다.

**로컬 검사:** `infra/app-postgrest/`와 `infra/app/`에서 `terraform init -backend=false`, `terraform validate`, `terraform test`(모의 공급자)를 돌린다. 이미지는 저장소 루트에서 `python -X utf8 db/tests/test_postgrest_image.py`로 확인한다(Docker 필요). 둘 다 PR CI에서는 돌지 않는다.

## 정리(삭제) 방법

수업이 끝나면 이 폴더가 만든 리소스와 상태 버킷을 모두 지운다. 사람이 PowerShell에서 실행한다. `$o`는 owner, `$log`는 로그 버킷 이름, `$state`는 상태 버킷 이름이다.

1. **백업:** 보관할 CloudTrail 로그가 있으면 내려받는다.
   ```powershell
   aws s3 sync "s3://$log" .\cloudtrail-backup
   ```
2. **트레일부터 지운다.** 트레일이 남아 있으면 로그가 계속 쌓여 버킷을 비울 수 없다.
   ```powershell
   terraform destroy -target="aws_cloudtrail.audit"
   ```
3. **로그 버킷을 비운다.** 로그 버킷은 버전 관리가 꺼져 있어 객체만 지우면 된다.
   ```powershell
   aws s3 rm "s3://$log" --recursive
   ```
4. **나머지를 지운다.** `cloudtrail.tf`에서 `prevent_destroy = true` 줄을 로컬에서만 지운 뒤 실행한다. 이 수정은 커밋하지 않는다.
   ```powershell
   terraform destroy
   ```
   마지막 줄이 `Destroy complete!`이고 오류가 없어야 한다.
5. **Vercel AI 역할을 지운다.** 먼저 Vercel 프로젝트의 `AWS_ROLE_ARN`·`AI_AUTH_MODE`를 Production과 Preview(`staging`)에서 지운다(임시 확인 API는 MEG-121에서 이미 지웠다). Vercel 공급자(`oidc.vercel.com/<team>`)는 계정에 하나뿐이라 같은 팀의 다른 프로젝트 역할도 쓸 수 있다. 지우기 전에 아래 첫 명령으로 이 공급자를 신뢰하는 역할을 찾고, 이 폴더의 역할 2개 말고 다른 역할이 나오면 공급자는 남기고 담당자와 먼저 정한다. 그다음 이 폴더를 지운다. 상태 버킷을 쓰므로 상태 버킷을 지우기 전에 실행한다.
   ```powershell
   aws iam list-roles --query "Roles[?contains(to_string(AssumeRolePolicyDocument), 'oidc.vercel.com')].RoleName" --output text
   cd vercel-oidc
   terraform destroy
   cd ..
   ```
   마지막 줄이 `Destroy complete! Resources: 7 destroyed.`여야 한다(NRAG 질의 정책 2개 포함). `nrag_enabled = false`로 이미 걷었다면 5개다. Aurora 클러스터·시크릿을 이미 지웠다면 먼저 `nrag_enabled = false`를 넣는다.
6. **백업 버킷과 역할을 지운다.** 먼저 GitHub에서 **Actions → DB Backup → Disable workflow**로 예약 실행을 끄고 `db-backup` Environment를 지운다(비밀값도 함께 지워진다). Supabase의 백업 전용 secret key도 지운다. 보관할 백업이 있으면 내려받는다. 버전 관리가 켜져 있어 이전 버전까지 지워야 하므로 S3 콘솔에서 백업 버킷을 고르고 **비우기(Empty)** 를 누른다. 그다음 이 폴더를 지운다. GitHub OIDC 공급자를 조회하므로 10단계보다 먼저 실행한다.
   ```powershell
   cd db-backup
   terraform destroy
   cd ..
   ```
   마지막 줄이 `Destroy complete! Resources: 9 destroyed.`여야 한다.
7. **DB 작업, 앱 이미지 버킷, 앱 기반을 지운다.** `db-job/`을 적용했다면 가장 먼저 지운다. 이 폴더는 `app/`의 보안 그룹과 `nrag-aurora/`의 시크릿을 조회하므로 그 둘을 먼저 지우면 plan이 실패한다. ECR 저장소 `<owner>-cs-db-job-<env>`의 이미지를 콘솔에서 모두 지운 뒤 실행한다.
   ```powershell
   cd db-job
   terraform destroy
   cd ..
   ```
   마지막 줄이 `Destroy complete! Resources: 7 destroyed.`여야 한다(stg만일 때). 덤프 버킷을 켜 둔 채라면 버킷에 남은 파일까지 함께 지워지고 환경마다 9개가 더해진다.

   `app-images/`를 적용했다면 먼저 지운다. 이 폴더가 붙인 정책이 남아 있으면 태스크 역할이 지워지지 않는다. 앱이 S3를 쓰고 있었다면 서비스를 먼저 멈추고, 보관할 이미지를 내려받는다. 버전 관리가 켜져 있으므로 S3 콘솔에서 이미지 버킷마다 **비우기(Empty)** 를 누른다. `app-images/main.tf`의 `prevent_destroy` 블록을 로컬에서만 지우고(커밋하지 않는다) 실행한다.
   ```powershell
   cd app-images
   terraform destroy
   git checkout -- main.tf
   cd ..
   ```
   마지막 줄이 `Destroy complete! Resources: 15 destroyed.`여야 한다(stg만일 때). `app/`을 먼저 지워 정책을 이미 뗐다면 14개다.

   `app-auth/`를 적용했다면 이것도 앱 기반보다 먼저 지운다. 이 폴더가 붙인 정책도 태스크 역할 삭제를 막는다. **풀을 지우면 계정과 비밀번호를 되살릴 수 없다.** 앱이 Cognito를 쓰고 있었다면 서비스를 먼저 멈춘다. `app-auth/main.tf`에서 `deletion_protection`을 `"INACTIVE"`로 바꾸고 `prevent_destroy` 블록을 지운 뒤(둘 다 로컬에서만, 커밋하지 않는다) 삭제 보호부터 끄고 지운다. AWS CLI의 `update-user-pool`로 삭제 보호를 끄지 않는다. 그 명령은 함께 넘기지 않은 설정을 기본값으로 되돌린다.
   ```powershell
   cd app-auth
   terraform apply "-target=aws_cognito_user_pool.app"   # 풀마다 삭제 보호만 바뀐다. stg만이면 0 to add, 1 to change, 0 to destroy
   terraform destroy
   git checkout -- main.tf
   cd ..
   ```
   삭제 보호를 끄는 apply는 반드시 `-target`으로 풀만 고른다. 정책을 이미 뗐거나 `app/`을 먼저 지워 태스크 역할이 없으면, 대상을 고르지 않은 `terraform apply`는 정책을 다시 붙이려다(`1 to add, 1 to change`) `NoSuchEntity`로 실패한다. `-target`을 쓰면 역할이 있든 없든 plan은 `0 to add, 1 to change, 0 to destroy`다(stg만일 때). `-target` 경고(`Resource targeting is in effect`)는 무시해도 된다.

   `terraform destroy`의 마지막 줄은 `Destroy complete! Resources: 6 destroyed.`여야 한다(stg만일 때. 풀, 클라이언트, 태스크 역할 정책, 가져오기 로그 그룹·역할·역할 정책). 태스크 역할 정책을 이미 뗐거나 `app/`을 먼저 지웠다면 5개다. 가져오기용 3개를 적용하지 않았다면 각각 3개, 2개다. destroy는 아무것도 새로 만들지 않으므로 역할이 없어도 된다.

   `app-postgrest/`를 적용했다면 이것도 앱 기반보다 먼저 지운다. 이 폴더가 붙인 정책이 남아 있으면 실행 역할이 지워지지 않는다. 콘솔에서 `<owner>-cs-app-<env>-postgrest` 저장소의 이미지를 모두 지운 뒤 실행한다.
   ```powershell
   cd app-postgrest
   terraform destroy
   cd ..
   ```
   마지막 줄이 `Destroy complete! Resources: 3 destroyed.`여야 한다(stg만일 때).

   그다음 앱 기반을 지운다. 설정을 바꾸기 전에 GitHub에서 배포 워크플로를 끄고 `app-deploy-stg`·`app-deploy-prd` Environment를 지운다. PostgREST나 Cognito를 켠 환경이 있었다면 먼저 `app/terraform.tfvars`에서 `postgrest_image_tags`를 지우고 `AUTH_PROVIDER`를 `supabase`로 바꾼다. prd는 `IMAGE_STORAGE`와 버킷 이름 두 개도 Supabase 것으로 함께 바꿔야 plan이 된다. 그대로 두면 이미 지운 이미지와 사용자 풀을 조회하다 plan이 실패한다. 클러스터·시크릿·VPC와 GitHub OIDC 공급자를 조회하므로 8~10단계보다 먼저 실행한다. 루트 주소가 이미 ALB를 가리킨다면(전환 뒤) 서비스를 다른 곳으로 옮겼는지 확인한다. ECR 저장소는 이미지가 있으면 지워지지 않으므로 콘솔에서 저장소마다 이미지를 모두 지운다. `app/edge.tf`의 `prevent_destroy` 블록을 로컬에서만 지우고(커밋하지 않는다) 실행한다.
   ```powershell
   cd app
   aws ecs update-service --region ap-northeast-2 --cluster "$o-cs-app" --service "$o-cs-app-stg" --desired-count 0 --query service.desiredCount
   terraform destroy
   git checkout -- edge.tf
   cd ..
   ```
   마지막 줄이 `Destroy complete!`여야 한다(stg만이면 49개. 클러스터 보안 그룹에 붙인 5432 규칙도 여기서 지워진다). 등록업체의 네임서버는 지운 호스팅 영역을 가리키므로 도메인을 계속 쓰려면 등록업체 기본 네임서버로 되돌린다. 시크릿은 7일 뒤 삭제된다. 배포 워크플로가 등록한 태스크 정의 버전은 `destroy` 뒤에도 남는다(과금 없음). 지우려면 콘솔에서 `<owner>-cs-app-<env>` 패밀리의 버전을 등록 해제한 뒤 삭제한다.
8. **NRAG 동기화 역할을 지운다.** 먼저 GitHub에서 동기화 워크플로를 끄고 `nrag-sync-stg`·`nrag-sync-prd` Environment를 지운다. 이 폴더는 클러스터·시크릿과 GitHub OIDC 공급자를 조회하므로 9·10단계보다 먼저 실행한다.
   ```powershell
   cd nrag-sync
   terraform destroy
   cd ..
   ```
   마지막 줄이 `Destroy complete! Resources: 4 destroyed.`여야 한다.
9. **NRAG Aurora를 지운다.** 먼저 동기화 작업과 앱의 Aurora 경로를 끈다. `nrag-aurora/main.tf`의 `prevent_destroy` 블록 4개를 로컬에서만 지우고(커밋하지 않는다) 주간 백업 볼트의 복구 지점을 지운 다음, 삭제 보호를 끄고 이 폴더를 지운다. 상태 버킷을 쓰므로 상태 버킷을 지우기 전에 실행한다. 클러스터를 지우면 최종 스냅숏이 남는다. 볼트를 비우는 방법과 스냅숏을 지우는 방법은 "NRAG Aurora" 절의 "정리"에 있다.
   ```powershell
   cd nrag-aurora
   terraform plan -destroy   # 27 to destroy여야 한다. prevent_destroy 오류가 나면 블록부터 지운다
   aws rds modify-db-cluster --region ap-northeast-2 --db-cluster-identifier "$o-nrag-aurora" --no-deletion-protection --apply-immediately --query DBCluster.DeletionProtection
   terraform destroy
   git checkout -- main.tf
   cd ..
   ```
   마지막 줄이 `Destroy complete! Resources: 27 destroyed.`여야 한다.
10. **CD 역할을 지운다.** GitHub Environment 비밀값과 워크플로는 저장소에서 따로 지운다. 이 폴더는 상태 버킷을 쓰므로 상태 버킷을 지우기 전에 실행한다.
   ```powershell
   cd github-oidc
   terraform destroy
   ```
   마지막 줄이 `Destroy complete! Resources: 5 destroyed.`여야 한다.
11. **상태 버킷을 지운다.** 버전 관리가 켜져 있어 이전 버전까지 지워야 한다. S3 콘솔에서 상태 버킷을 고르고 **비우기(Empty)** 다음 **삭제(Delete)** 를 누른다.
12. **삭제 확인:** 아래 명령이 모두 빈 결과나 NotFound(404) 오류를 내야 한다.
   ```powershell
   aws budgets describe-budgets --account-id (aws sts get-caller-identity --query Account --output text) --query "Budgets[?BudgetName=='cs-learning-monthly']"
   aws ce get-anomaly-monitors --query "AnomalyMonitors[?contains(MonitorName, '$o')]"
   aws cloudtrail describe-trails --region ap-northeast-2 --query "trailList[?Name=='cs-learning-audit']"
   aws sns list-topics --region ap-northeast-1 --query "Topics[?contains(TopicArn, '$o-')]"
   aws sns list-topics --region us-east-1 --query "Topics[?contains(TopicArn, '$o-')]"
   aws events list-rules --region ap-northeast-1 --name-prefix "$o-"
   aws events list-rules --region us-east-1 --name-prefix "$o-"
   aws s3api head-bucket --bucket $log     # 404
   aws s3api head-bucket --bucket $state   # 404
   aws iam list-open-id-connect-providers  # token.actions.githubusercontent.com과 oidc.vercel.com이 없어야 한다
   aws iam get-role --role-name "$o-infra-plan"    # NoSuchEntity
   aws iam get-role --role-name "$o-infra-apply"   # NoSuchEntity
   aws iam get-role --role-name "$o-vercel-bedrock-prd"       # NoSuchEntity
   aws iam get-role --role-name "$o-vercel-bedrock-preview"   # NoSuchEntity
   aws s3api head-bucket --bucket "$o-cs-learning-db-backup"  # 404
   aws iam get-role --role-name "$o-db-backup"                # NoSuchEntity
   aws iam get-role --role-name "$o-nrag-sync-stg"            # NoSuchEntity
   aws iam get-role --role-name "$o-nrag-sync-prd"            # NoSuchEntity
   aws elbv2 describe-load-balancers --region ap-northeast-2 --names "$o-cs-app"   # LoadBalancerNotFound
   aws ecs describe-clusters --region ap-northeast-2 --clusters "$o-cs-app" --query "clusters[?status=='ACTIVE'].clusterName"
   aws ecr describe-repositories --region ap-northeast-2 --query "repositories[?starts_with(repositoryName, '$o-cs-app-')].repositoryName"
   aws iam get-role --role-name "$o-cs-app-stg-deploy"      # NoSuchEntity
   aws iam get-role --role-name "$o-cs-app-stg-execution"   # NoSuchEntity
   aws iam get-role --role-name "$o-cs-app-stg-task"        # NoSuchEntity
   aws iam get-role --role-name "$o-cs-app-stg-user-import" # NoSuchEntity
   aws iam get-role --role-name "$o-cs-db-job-stg-execution" # NoSuchEntity
   aws ecr describe-repositories --region ap-northeast-2 --query "repositories[?starts_with(repositoryName, '$o-cs-db-job-')].repositoryName"
   aws logs describe-log-groups --region ap-northeast-2 --log-group-name-prefix "/ecs/$o-cs-db-job-" --query "logGroups[].logGroupName"
   aws s3api head-bucket --bucket "$o-cs-learning-note-images-stg"       # 404
   aws s3api head-bucket --bucket "$o-cs-learning-glossary-images-stg"   # 404
   aws cognito-idp list-user-pools --region ap-northeast-2 --max-results 60 --query "UserPools[?starts_with(Name, '$o-cs-app-')].Name"
   aws route53 list-hosted-zones --query "HostedZones[].Name"   # 앱 도메인이 없어야 한다
   aws secretsmanager list-secrets --region ap-northeast-2 --include-planned-deletion --filters "Key=name,Values=$o-cs-app-" --query "SecretList[].[Name,DeletedDate]" --output text   # 모두 DeletedDate가 있어야 한다
   aws logs describe-log-groups --region ap-northeast-2 --log-group-name-prefix "/ecs/$o-cs-app-" --query "logGroups[].logGroupName"
   aws acm list-certificates --region ap-northeast-2 --query "CertificateSummaryList[].DomainName"   # 앱 도메인이 없어야 한다
   aws rds describe-db-clusters --region ap-northeast-2 --db-cluster-identifier "$o-nrag-aurora"   # DBClusterNotFoundFault
   aws ec2 describe-vpcs --region ap-northeast-2 --filters "Name=tag:Name,Values=$o-nrag-aurora" --query "Vpcs[].VpcId"
   aws secretsmanager list-secrets --region ap-northeast-2 --include-planned-deletion --filters "Key=name,Values=$o-nrag-" --query "SecretList[].[Name,DeletedDate]" --output text   # 모두 DeletedDate가 있어야 한다
   aws sns list-topics --region ap-northeast-2 --query "Topics[?contains(TopicArn, '$o-nrag-')]"
   aws cloudwatch describe-alarms --region ap-northeast-2 --alarm-name-prefix "$o-nrag-" --query "MetricAlarms[].AlarmName"
   aws secretsmanager list-secrets --region ap-northeast-2 --include-planned-deletion --filters "Key=name,Values=$o-cs-db-" --query "SecretList[].[Name,DeletedDate]" --output text   # 모두 DeletedDate가 있어야 한다
   aws backup describe-backup-vault --region ap-northeast-2 --backup-vault-name "$o-nrag-aurora-weekly"   # ResourceNotFoundException
   aws iam get-role --role-name "$o-nrag-aurora-backup"   # NoSuchEntity
   aws rds describe-db-cluster-snapshots --region ap-northeast-2 --db-cluster-identifier "$o-nrag-aurora" --query "DBClusterSnapshots[].DBClusterSnapshotIdentifier"   # 보관하기로 한 최종 스냅숏만 남아야 한다
   ```

## 알아 둘 것

- 비용 이상 탐지 모니터 이름은 콘솔에서 `Daily summaries`로 잘못 저장돼 있었다. 가져오기가 끝난 뒤 `<owner>-cs-learning-cost-monitor`로 고쳤다(제자리 변경).
- `alerts.tf` 리소스 이름을 바꾸면 토픽과 구독이 새로 만들어지므로 확인 메일 2통을 다시 눌러야 한다.
- `sts_event_region`은 백엔드 `BEDROCK_REGION`과 같아야 한다. 백엔드 리전을 바꾸면 이 값도 바꾼다.
- 로컬 검사: `terraform fmt -check -recursive`, `terraform init -backend=false`, `terraform validate`. `infra/`, `infra/github-oidc/`, `infra/vercel-oidc/`, `infra/db-backup/`, `infra/nrag-aurora/`, `infra/nrag-sync/`, `infra/app/`, `infra/app-images/`, `infra/app-auth/`, `infra/db-job/`에서 각각 실행한다. `infra/app/`, `infra/app-images/`, `infra/app-auth/`, `infra/db-job/`은 `terraform test`(모의 공급자)도 돌린다. PR CI에서는 Terraform을 실행하지 않는다. `main` 병합 뒤의 CD만 실행한다.
- provider를 올릴 때는 `terraform providers lock -platform=windows_amd64 -platform=linux_amd64 -platform=darwin_arm64 -platform=darwin_amd64`로 잠금 파일을 갱신해 커밋한다.

### 백업 이미지 다운로드 진단 보완 (MEG-94)

`backend/scripts/dump_database.sh`는 CLI 2.121.0 / PostgreSQL 17에 맞는
`17.11.0.004` 이미지를 ECR에서 먼저 받고, 실패하면 공식 GHCR 미러에서 받는다.
두 레지스트리가 모두 실패하면 DB에 연결하지 않고 중단한다. CLI를 올릴 때 이 이미지
핀도 함께 확인한다. 로그 원문은 출력하거나 아티팩트로 올리지 않는다.

워크플로 `Dump database` 단계는 다음과 같이 연결한다. 기존 `run: |` 아래의
덤프 함수와 중복 블록 전체를 교체해야 한다.

```yaml
      - name: Dump database
        env:
          SUPABASE_DB_URL: ${{ secrets.SUPABASE_DB_URL }}
        run: bash backend/scripts/dump_database.sh
```

진단 코드 `IMAGE_RATE_LIMITED`는 요청 제한, `IMAGE_MANIFEST_MISSING`은 태그/플랫폼
매니페스트 없음, `IMAGE_ACCESS_DENIED`는 이미지 접근 거부다. 이전
`CONTAINER_IMAGE_FAILED` 코드만으로는 이 셋을 구분할 수 없다.

### roles 덤프 실패 분리 진단

`roles` 덤프가 실패하면 `CLI_EXIT_<숫자>`와 고정 오류 코드가 출력된다.
이어 `probe_backup.py`가 준비된 동일 이미지로 세 단계를 검사한다.

- `CONTAINER_TOOL`: pg_dumpall 실행 가능 여부.
- `CONNECTION`: psql의 읽기 전용 `SELECT 1` 연결 검사.
- `ROLES`: 동일 역할 옵션의 pg_dumpall 실행. 비밀번호 해시를 제외하고 결과 전체를 버린다.

실패한 단계에서 검사를 멈춘다. 각 검사에는 30초 제한이 있고 타임아웃 컨테이너는
정리한다. 연결 값은 Docker 명령 인수가 아닌 환경변수로 전달한다. stdout은 버리고
stderr는 메모리에서 고정 코드로 분류하며, 원문이나 예외를 출력하지 않는다.
세 단계가 모두 성공하면 `CLI_DUMP_PATH_FAILED`로 CLI 실행 경로와 DB 연결/권한
문제를 구분한다. probe 성공은 백업 성공을 뜻하지 않으며 원래 워크플로는 실패로 끝난다.

`sslmode`, `channel_binding` 이외 URL 쿼리 옵션은 잘못된 조건으로 검사하지 않도록
`PROBE_URL_UNSUPPORTED`로 표시한다. 정상 CLI 덤프의 옵션과 동작은 변경하지 않는다.

### 비밀번호·SSL·풀러 오류 구분

연결 진단은 덤프와 다른 시작 옵션을 넣지 않는다. `PGOPTIONS`로 전달하던
읽기 전용/타임아웃 설정은 제거했고, 연결 검사는 SQL의
`BEGIN READ ONLY; SELECT 1; ROLLBACK;`으로 수행한다. 프로세스 시간 제한은 유지한다.

`TLS` probe는 PostgreSQL SSLRequest 뒤 인증서와 호스트 이름을 검증하며 사용자명이나
비밀번호를 전송하지 않는다. runner의 CA 저장소를 쓰므로 컨테이너 libpq의 SSL 정책과
완전히 같지는 않다. TLS probe 성공만으로 비밀번호나 풀러 정상 여부를 판단하지 않는다.
TLS probe가 실패해도 기존 psql 검사를 수행해 각각의 결과를 남긴다.

| 진단 코드 | 확인된 범위 |
|---|---|
| `DB_AUTH_FAILED` | 서버의 비밀번호 인증 거절. 사용자명·프로젝트 연결 대상도 확인해야 한다 |
| `DB_TLS_CERTIFICATE_FAILED`, `TLS_CERTIFICATE_FAILED` | 인증서/호스트 이름 검증 실패 |
| `DB_TLS_NEGOTIATION_FAILED`, `TLS_HANDSHAKE_FAILED` | TLS 협상 실패 |
| `DB_POOLER_AUTH_LOOKUP_FAILED` | 풀러가 내부 인증 정보를 조회하지 못함. 사용자 비밀번호 오류로 단정하지 않는다 |
| `DB_POOLER_UPSTREAM_UNAVAILABLE` | 풀러에서 상위 DB 연결 실패 |
| `DB_POOLER_AUTH_BLOCKED` | 인증 실패 누적으로 일시 차단 |
| `DB_POOLER_CIRCUIT_OPEN` | 풀러 보호 회로 차단. 이 코드만으로 세부 원인은 불명 |
| `DB_NETWORK_RESTRICTED` | 풀러 네트워크 허용 목록에서 거절 |
| `DB_STARTUP_OPTIONS_REJECTED` | 시작 메시지/옵션 거절 |
| `PSQL_FAILED` | 아직 분류되지 않은 오류. 비밀번호·SSL·풀러 중 하나로 추정하지 않는다 |

고정 코드의 근거는 [공식 Supavisor 오류 정의](https://github.com/supabase/supavisor/tree/main/lib/supavisor/errors)와
[회로 차단 설명](https://github.com/supabase/supavisor/blob/main/lib/supavisor/circuit_breaker.ex)이다.
원문이나 호스트·사용자명·비밀번호는 출력하지 않는다. 이 진단은 비밀번호 초기화,
SSL 검증 해제, 풀러/서버 설정 변경을 자동 수행하지 않는다.

### Supabase CA를 사용하는 TLS 진단

2026-10-30 실제 관리형 세션 풀러에서 시스템 CA만 사용한 검증은 실패했지만,
대시보드가 제공하는 Supabase CA를 로드한 뒤 인증서 체인과 호스트 이름 검증이
성공했다. `probe_backup.py`는 이제 `scripts/certs/supabase-prod-ca-2021.crt`를
시스템 신뢰 저장소에 추가한다. `CERT_REQUIRED`와 호스트 이름 검증은 유지한다.

이 변경은 TLS 진단의 누락된 CA를 고친다. DB 비밀번호, CLI 컨테이너의 SSL 정책,
Supabase Network Restrictions는 변경하지 않는다. 네트워크 제한은 별도 해결이
필요하며, 표준 GitHub-hosted runner 주소는 고정되어 있지 않으므로 일회성 IP 추가를
주간 자동 백업의 영구 해결로 취급하지 않는다.

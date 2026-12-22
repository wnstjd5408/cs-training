# AWS 앱 배포(ECS)

`staging`에 병합된 코드를 AWS 스테이징(ECS)에 배포하고, STG에서 수락한 트리만 운영에 배포하는 절차다(MEG-347). 수동 되돌리기와 stg 멈추기·켜기도 여기서 다룬다. 앱 기반(네트워크·ALB·ECS·ECR·역할)은 [infra/README.md](../infra/README.md)의 "앱 기반" 절에서 사람이 만든다.

전환(MEG-302 분할안 9번) 전까지 Vercel 배포는 그대로 돈다. 이 워크플로는 Vercel과 따로, 나란히 돈다.

## 무엇이 언제 도는가

| 워크플로 | 실행 조건 | 하는 일 |
|---|---|---|
| [Product tests](../.github/workflows/product-ci.yml)의 `App deploy (stg)` | `staging` push, 같은 실행의 `Product CI` 성공, 저장소 변수 `APP_DEPLOY_STG_ENABLED`가 `true` | 아래 배포 단계(stg) |
| [App deploy (prd)](../.github/workflows/app-prd-deploy.yml) | `main` push, 같은 워크플로의 Release tree check 통과, 저장소 변수 `APP_DEPLOY_PRD_ENABLED`가 `true` | 아래 배포 단계(prd). 승인 단계는 없다(D-084) |
| [App ops](../.github/workflows/app-ops.yml) | 사람이 수동 실행 | 이전 버전으로 되돌리기, stg 태스크 수 0·1 |

배포 단계([App deploy](../.github/workflows/app-deploy.yml), 재사용 워크플로)는 다음 순서로 돈다.

1. GitHub OIDC로 환경별 배포 역할을 맡는다. 장기 키는 없다.
2. 커밋의 backend·frontend 운영 이미지(`--target prod`)를 빌드해 그 환경의 ECR 저장소에 커밋 SHA 태그로 올린다. 태그는 덮어쓸 수 없으므로, 다시 실행하면 이미 올린 이미지를 그대로 쓴다.
3. 태스크 정의 패밀리의 최신 버전을 바탕으로 두 이미지만 바꿔 새 버전을 등록한다. Terraform이 바꾼 환경변수·시크릿 키·크기가 이렇게 반영된다.
4. 등록 전후에 패밀리·실행 역할·태스크 역할·이미지 저장소·시크릿·로그 그룹이 모두 그 환경 것인지 확인한다. 하나라도 다르면 등록하지 않고 멈춘다.
5. 서비스를 새 버전으로 바꾸고, 태스크 수를 1개 이상으로 올린다(stg를 0개로 멈춰 두었어도 E2E 전에 켜진다).
6. 서비스가 새 버전 하나만 원하는 수만큼 돌릴 때까지 최대 25분 기다린다. 회로 차단기가 배포를 멈추거나, 다른 배포가 끼어들거나, 시간이 지나면 실패한다.
7. ALB를 거쳐 smoke를 한다. `/health`가 200 `{"status":"ok"}`와 HSTS 헤더를 내야 한다. stg는 `/api/health`가 비밀번호 없이 401, 우회 헤더(`X-Staging-Access`)로 200이어야 한다. prd는 `/api/health`가 200이어야 한다.

배포 워크플로는 DB 마이그레이션을 실행하지 않는다(D-008). 마이그레이션이 필요한 변경은 배포 전에 사람이 적용한다.

같은 환경의 배포·되돌리기·태스크 수 변경은 한 번에 하나만 돈다(동시 실행 그룹 `app-deploy-<env>`, 진행 중인 실행은 취소하지 않는다). 기다리는 실행이 있을 때 새 실행이 들어오면 기다리던 것은 취소되고 새 것이 남는다.

## 사람이 할 설정 (stg)

앱 기반 적용(infra/README 1~6단계)이 끝난 뒤에 한다. 값은 `infra\app`에서 `terraform output`으로 확인한다. 값을 이슈·PR·채팅에 붙이지 않는다.

1. 저장소 **Settings → Environments → `app-deploy-stg`**에 아래를 넣는다. 이 Environment는 앱 기반 1단계에서 `staging` 브랜치만 허용하도록 만들었다. 승인자(Required reviewers)는 두지 않는다.

   | 종류 | 이름 | 값 |
   |---|---|---|
   | Secret | `AWS_DEPLOY_ROLE_ARN` | `terraform output -json deploy_role_arns`의 `stg` |
   | Secret | `APP_PREFIX` | `<owner>-cs-app` (`terraform output ecs_cluster_name`과 같다) |
   | Secret | `APP_HOST` | `terraform output -json hostnames`의 `stg` |
   | Secret | `SITE_BYPASS_TOKEN` | 앱 시크릿에 넣은 `SITE_BYPASS_TOKEN`과 같은 값 |
   | Variable | `AWS_REGION` | `ap-northeast-2` |
   | Variable | `VITE_CS_AGENT_DISABLED`, `VITE_CS_AGENT_WIKI_ENABLED`, `VITE_GUIDES_ENABLED` | Vercel staging의 같은 이름 값. 없으면 만들지 않는다 |

   - `APP_PREFIX`와 `APP_HOST`를 Variable이 아닌 Secret으로 두는 이유: 공개 로그에서 가려진다. 계정 ID는 워크플로가 따로 가린다.
   - 화면 플래그(`VITE_*`)는 빌드할 때 화면에 들어간다. 백엔드 짝 플래그(`terraform.tfvars`의 `app_settings`)와 같은 값으로 맞춘다.
2. 확인: 아래 명령이 이름 4개와 1개 이상을 내야 한다(값은 나오지 않는다).
   ```powershell
   gh secret list --env app-deploy-stg --repo wnstjd5408/cs-training
   gh variable list --env app-deploy-stg --repo wnstjd5408/cs-training
   ```
3. 저장소 **Settings → Secrets and variables → Actions → Variables**에서 저장소 변수 `APP_DEPLOY_STG_ENABLED`를 `true`로 만든다. 이때부터 `staging` 병합마다 배포가 돈다.
4. 첫 배포는 다음 `staging` 병합 때 돈다. Actions의 `Product tests` 실행에서 `App deploy (stg) / Deploy stg` 작업을 본다.
5. 끝나면 `https://<APP_HOST>/health`가 `{"status":"ok"}`를 내고, 화면 주소는 사용자 이름 `cs`와 `SITE_PASSWORD`를 묻는다.

**첫 배포가 실패하면**

- 등록 단계에서 `AccessDenied ... RegisterTaskDefinition`이 나오면 배포 역할의 등록 권한 범위 문제다. infra/README "첫 배포 전에 남은 일"의 대체 방법을 따른다.
- 서비스가 안정되지 않으면(`did not become stable`, `circuit breaker`) 로그의 ECS 이벤트 요약을 본다. 시크릿 키가 빠졌거나 형식이 틀리면 태스크가 시작하지 않는다(infra/README 5단계). 자세한 컨테이너 로그는 CloudWatch 로그 그룹 `/ecs/<owner>-cs-app-stg`에서 본다.
- 첫 배포 전에는 되돌릴 버전이 없다. 원인을 고친 뒤 다시 실행(`Re-run failed jobs`)한다.

## 되돌리기

**App ops**를 실행한다. stg는 `staging`, prd는 `main` 브랜치를 골라야 한다(Environment가 다른 브랜치를 막는다).

1. Actions → **App ops** → **Run workflow**.
2. `environment`를 고르고 `action`은 `rollback`.
3. `revision`을 비우면 지금 도는 버전보다 낮은 버전 가운데, 두 이미지가 모두 커밋 SHA 태그인 가장 최근 버전으로 간다. 특정 버전으로 가려면 번호를 넣는다.
4. 서비스가 그 버전으로 안정되고 smoke가 통과하면 끝이다.

되돌리기는 태스크 정의 버전 전체(이미지와 그때의 환경변수·시크릿 키)를 되돌린다. DB는 되돌리지 않는다. 다음 `staging`(또는 `main`) 병합이 다시 최신 코드를 배포하므로, 문제를 고친 커밋이 들어오기 전까지 병합을 멈춘다.

## stg 멈추기·켜기 (비용 절약)

**App ops**에서 `environment`는 `stg`, `action`은 `scale`, `count`는 `0`(멈춤) 또는 `1`(켜기)로 실행한다. 브랜치는 `staging`이다.

- 멈춰 두어도 다음 `staging` 배포가 태스크를 1개로 올린다.
- 켜기(`1`)는 한 번이라도 배포된 버전에서만 된다. 처음 만든 상태(`bootstrap` 태그)에서는 먼저 배포한다.
- prd에는 쓰지 않는다. prd를 멈추면 서비스가 중단된다.

## prd를 켤 때 (따로 승인받은 뒤)

1. 앱 기반에 prd를 더한다(infra/README "prd를 더할 때").
2. Environment `app-deploy-prd`를 만들고 배포 브랜치를 `main`만 허용한다. 승인자는 두지 않는다(D-084).
3. stg 표와 같은 이름으로 값을 넣는다. `SITE_BYPASS_TOKEN`은 넣지 않는다. 값은 `prd` 키에서 가져온다.
4. 저장소 변수 `APP_DEPLOY_PRD_ENABLED`를 `true`로 만든다. 이때부터 `main` push가 Release tree check를 통과하면 운영에 배포된다.

운영 배포는 STG 묶음 E2E에서 수락한 것과 같은 트리를 `main`에서 다시 빌드한다(D-084). Release tree check가 트리가 같은지 확인하고, 다르면 배포하지 않는다. 제품 테스트는 같은 트리로 `staging`에서 이미 돌았다.

## 공개 로그에 남기지 않는 것

저장소가 공개라 Actions 로그도 공개다. 워크플로는 아래를 지킨다. 실패 출력을 이슈나 PR에 옮길 때도 같다.

- 계정 ID: 자격 증명 단계와 ECR 로그인 단계가 가리고, 스크립트도 12자리 숫자를 `<account>`로 바꾼다.
- owner 접두사와 주소: Secret이라 가려진다.
- 태스크 정의·서비스 설명 전체, 응답 본문, 우회 값: 스크립트가 출력하지 않는다.

## 로컬 시험

배포 스크립트는 가짜 AWS로 시험한다. 실제 AWS를 부르지 않는다.

```bash
python3 -m unittest discover -s .github/scripts -p 'test_app_*.py' -v
```

`Product tests`의 backend unit 작업도 같은 시험을 돌린다.

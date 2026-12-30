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
2. 커밋의 backend·frontend 운영 이미지(`--target prod`)를 빌드해 그 환경의 ECR 저장소에 커밋 SHA 태그로 올린다. 태그는 덮어쓸 수 없으므로, 다시 실행하면 이미 올린 이미지를 그대로 쓴다. 그래서 화면 플래그(`VITE_*`)를 바꾼 뒤에는 다시 실행이 아니라 새 커밋이 필요하다.
3. 태스크 정의 패밀리의 최신 버전을 바탕으로 두 이미지만 바꿔 새 버전을 등록한다. Terraform이 바꾼 환경변수·시크릿 키·크기가 이렇게 반영된다. PostgREST 컨테이너(MEG-364, 기본 꺼짐)가 있으면 그 이미지는 바꾸지 않고 Terraform이 정한 것을 그대로 쓴다. 로그의 `postgrest container:`는 이 컨테이너가 있는지만 알려 준다. 앱이 실제로 쓰는 DB는 알려 주지 않는다. PostgREST를 더하거나 빼는 배포는 태스크가 하나라도 남아 있거나 다른 배포가 진행 중이면 등록하기 전에 멈춘다(infra/README "PostgREST 컨테이너").
4. 등록 전후에 패밀리·실행 역할·태스크 역할·이미지 저장소·시크릿·로그 그룹이 모두 그 환경 것인지 확인한다. 하나라도 다르면 등록하지 않고 멈춘다.
5. 이 커밋이 아직 브랜치의 최신 커밋인지 GitHub에서 확인한다(등록 전과 서비스 변경 직전 두 번). 아니면 `STALE`로 멈춘다. 옛 실행을 다시 실행하거나, 빌드하는 동안 새 push가 들어온 경우다. 새 push는 자기 실행에서 배포된다. 의도한 되돌리기는 App ops로만 한다.
6. 서비스를 새 버전으로 바꾸고, 태스크 수를 1개 이상으로 올린다(stg를 0개로 멈춰 두었어도 E2E 전에 켜진다).
7. 서비스가 새 버전 하나만 원하는 수만큼 돌릴 때까지 최대 25분 기다린다. 회로 차단기가 배포를 멈추거나, 다른 배포가 끼어들거나, 시간이 지나면 실패한다.
8. ALB에 직접 접속해 smoke를 한다. TLS 이름 확인과 Host는 서비스 주소(`APP_HOST`)로 보내므로, 주소가 다른 곳을 가리켜도 ECS를 확인한다. `/health`가 200 `{"status":"ok"}`와 HSTS 헤더를 내야 한다. stg는 `/api/health`가 비밀번호 없이 401, 우회 헤더(`X-Staging-Access`)로 200이어야 한다. prd는 `/api/health`가 200이어야 한다.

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
   | Secret | `ALB_DNS_NAME` | 아래 명령의 결과(`<owner>-cs-app-<숫자>.ap-northeast-2.elb.amazonaws.com`) |
   | Secret | `SITE_BYPASS_TOKEN` | 앱 시크릿에 넣은 `SITE_BYPASS_TOKEN`과 같은 값 |
   | Variable | `AWS_REGION` | `ap-northeast-2` |
   | Variable | `VITE_CS_AGENT_DISABLED`, `VITE_CS_AGENT_WIKI_ENABLED`, `VITE_GUIDES_ENABLED` | Vercel staging의 같은 이름 값. 없으면 만들지 않는다 |

   - `ALB_DNS_NAME` 확인(`<owner>`를 바꾼다):
     ```powershell
     aws elbv2 describe-load-balancers --region ap-northeast-2 --names <owner>-cs-app --query "LoadBalancers[0].DNSName" --output text
     ```
   - `APP_PREFIX`·`APP_HOST`·`ALB_DNS_NAME`을 Variable이 아닌 Secret으로 두는 이유: 공개 로그에서 가려진다. 계정 ID와 ARN은 워크플로와 스크립트가 따로 가린다.
   - 화면 플래그(`VITE_*`)는 빌드할 때 화면에 들어간다. 백엔드 짝 플래그(`terraform.tfvars`의 `app_settings`)와 같은 값으로 맞춘다.
2. 확인: 첫 명령은 이름 5개, 둘째 명령은 1개 이상을 내야 한다(값은 나오지 않는다).
   ```powershell
   gh secret list --env app-deploy-stg --repo wnstjd5408/cs-training
   gh variable list --env app-deploy-stg --repo wnstjd5408/cs-training
   ```
3. 저장소 **Settings → Secrets and variables → Actions → Variables**에서 저장소 변수 `APP_DEPLOY_STG_ENABLED`를 `true`로 만든다. 이때부터 `staging` 병합마다 배포가 돈다.
4. 첫 배포는 다음 `staging` 병합 때 돈다. Actions의 `Product tests` 실행에서 `App deploy (stg) / Deploy stg` 작업을 본다. 기다리지 않으려면 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌려도 된다(그 커밋이 아직 `staging`의 최신일 때). 이때 Vercel `Staging CD`도 같은 커밋으로 다시 돈다.
5. 끝나면 `https://<APP_HOST>/health`가 `{"status":"ok"}`를 내고, 화면 주소는 사용자 이름 `cs`와 `SITE_PASSWORD`를 묻는다.

**첫 배포가 실패하면**

- 등록 단계에서 `AccessDenied ... RegisterTaskDefinition`이 나오면 배포 역할의 등록 권한 문제다. 첫 stg 배포는 지금 권한(자기 패밀리로 좁힘)으로 등록이 됐다. 역할 정책을 바꾼 뒤라면 `infra/app/`의 배포 역할 정책을 본다.
- 서비스가 안정되지 않으면(`did not become stable`, `circuit breaker`) 로그의 ECS 이벤트 요약을 본다. 시크릿 키가 빠졌거나 형식이 틀리면 태스크가 시작하지 않는다(infra/README 5단계). 자세한 컨테이너 로그는 CloudWatch 로그 그룹 `/ecs/<owner>-cs-app-stg`에서 본다.
- 배포는 성공했는데 화면의 노트 목록이 500이면, 앱 시크릿의 `SUPABASE_SECRET_KEY`가 secret key(`sb_secret_`)인지 본다. 공개 키(`sb_publishable_`)가 들어가면 태스크는 시작하지만 DB 함수 호출이 거부된다(MEG-348). 값을 고친 뒤 태스크를 새로 띄운다(infra/README 5단계).
- 첫 배포 전에는 되돌릴 버전이 없다. 설정을 고쳤으면 다시 실행(`Re-run failed jobs`)한다. 다시 실행은 그 커밋이 아직 브랜치의 최신일 때만 배포한다. 코드를 고쳤으면 새 커밋을 병합한다.

## 되돌리기

**먼저 해당 브랜치(stg는 `staging`, prd는 `main`)의 병합을 멈춘다.** 다음 병합이 다시 최신 코드를 배포하고, 기다리던 되돌리기는 새 배포가 들어오면 취소된다. 저장소 변수(`APP_DEPLOY_*_ENABLED`)는 끄지 않는다. prd 변수를 끄면 App ops의 prd 되돌리기도 건너뛴다.

1. Actions → **App ops** → **Run workflow**. 브랜치는 stg면 `staging`, prd면 `main`을 고른다(Environment가 다른 브랜치를 막는다).
2. `environment`를 고르고 `action`은 `rollback`.
3. `revision`을 비우면 이렇게 고른다.
   - 직전 배포가 실패해 옛 태스크가 아직 돌고 있으면, 그 옛 버전으로 간다.
   - 아니면 지금 버전보다 낮은 버전 가운데, 모든 이미지(있으면 PostgREST 포함)가 커밋 SHA 태그이고 그중 하나라도 지금과 다른 가장 최근 버전으로 간다. 같은 커밋을 다시 배포해 생긴 버전은 건너뛴다.
   - PostgREST를 켜거나 끈 경계를 넘는 버전은 고르지 않는다. 앱이 보는 DB가 바뀌기 때문이다. DB까지 바꿔 되돌리려면 stg를 0개로 멈춘 뒤 번호를 넣는다. 태스크가 남아 있으면 거절된다. prd는 0개로 만들 수 없어 방법을 아직 정하지 않았다. 첫 항목(배포 실패)은 예외로, 멈추지 않아도 옛 태스크의 버전으로 간다.
   - **점검 중에는 `revision`을 꼭 넣는다.** 비우면 `MAINTENANCE_MODE`가 없는 버전을 골라 점검이 풀리고 앱이 다시 DB에 쓸 수 있다(MEG-356).
   - 실패 이력은 태스크 정의만으로 알 수 없다. 확실하지 않으면 로그나 ECS 콘솔에서 번호를 확인해 넣는다.
4. 서비스가 그 버전으로 안정되고 smoke가 통과하면 끝이다. 로그 끝의 `ROLLED_BACK ... revision N`을 확인한다.

주의할 점:

- `revision`을 비운 되돌리기를 다시 실행하면 한 버전 더 내려간다. 다시 실행하지 말고 번호를 넣어 새로 실행한다.
- 배포는 됐는데 smoke만 실패하면 새 버전이 계속 서비스된다. 원인이 앱이면 바로 되돌린다.
- 되돌리기는 태스크 정의 버전 전체(이미지와 그때의 환경변수·시크릿 키)를 되돌린다. DB는 되돌리지 않는다.
- 문제를 고친 커밋을 병합하면 다시 정상 배포된다.

## stg 멈추기·켜기 (비용 절약)

**App ops**에서 `environment`는 `stg`, `action`은 `scale`, `count`는 `0`(멈춤) 또는 `1`(켜기)로 실행한다. 브랜치는 `staging`이다.

- 멈춰 두어도 다음 `staging` 배포가 태스크를 1개로 올린다.
- 켜기(`1`)는 한 번이라도 배포된 버전에서만 된다. 처음 만든 상태(`bootstrap` 태그)에서는 먼저 배포한다.
- prd에는 쓰지 않는다. prd를 멈추면 서비스가 중단된다.

## prd를 켤 때 (따로 승인받은 뒤)

1. Environment `app-deploy-prd`를 **prd 역할을 만들기 전에** 만들고 배포 브랜치를 `main`만 허용한다. 승인자는 두지 않는다(D-084). 아래 명령이 `main` 한 줄만 내야 한다.
   ```powershell
   gh api repos/wnstjd5408/cs-training/environments/app-deploy-prd/deployment-branch-policies --jq '.branch_policies[].name'
   ```
   App ops는 `APP_DEPLOY_PRD_ENABLED`가 켜지기 전에는 prd를 받지 않는다. 없는 Environment를 가리키는 실행이 규칙 없는 Environment를 만들지 않게 하려는 것이다.
2. 앱 기반에 prd를 더한다(infra/README "prd를 더할 때"). 이때 prd 배포 역할이 생긴다.
3. stg 표와 같은 이름으로 값을 넣는다. `SITE_BYPASS_TOKEN`은 넣지 않는다. 값은 `prd` 키에서 가져온다. `ALB_DNS_NAME`은 stg와 같다(ALB 공유).
4. 첫 배포 전에 prd의 S3, Cognito, PostgREST를 함께 켠다(infra/README "prd를 더할 때" 8번). 태스크가 뜬 뒤에는 PostgREST를 켜는 배포가 멈춘다.
5. **최신 태스크 정의에 셋이 모두 켜졌는지 확인한다.** 배포는 이 버전에서 이미지만 바꾼다. 모두 끈 상태는 Terraform도 배포 스크립트도 막지 않는다. 그대로 배포하면 AWS prd가 운영 Supabase에 쓰고, 문서에 있는 방법으로는 PostgREST를 켤 수 없다.
   ```powershell
   $td = aws ecs describe-task-definition --region ap-northeast-2 --task-definition <owner>-cs-app-prd --query "taskDefinition.containerDefinitions" --output json | ConvertFrom-Json
   $td.name
   ($td | Where-Object name -eq "backend").environment | Where-Object name -in "IMAGE_STORAGE", "AUTH_PROVIDER", "DB_REST_URL"
   ```
   이름 3개(`backend`, `frontend`, `postgrest`)와 `IMAGE_STORAGE` `s3`, `AUTH_PROVIDER` `cognito`, `DB_REST_URL` `http://127.0.0.1:3000`이 모두 나와야 한다. 하나라도 다르면 6번으로 가지 않는다.
6. `main`에 push해도 Vercel 운영은 배포되지 않는다(`vercel.json`의 `git.deploymentEnabled.main`, MEG-369). 옛 주소 `vibecoding-project-4.vercel.app`은 Vercel 프로젝트의 라우팅 규칙이 서비스 주소로 넘긴다. 이 규칙은 저장소가 아니라 Vercel에 있다.
7. 저장소 변수 `APP_DEPLOY_PRD_ENABLED`를 `true`로 만든다. 이때부터 `main` push가 Release tree check를 통과하면 운영에 배포된다. **첫 배포가 끝나면 prd는 비밀번호 없이 열린다(D-083).** DNS를 바꾸기 전이라도 ALB 주소와 서비스 주소를 아는 사람은 들어올 수 있다.

1~5번을 해도 태스크는 0개다. **2번을 적용하면 루트 주소가 곧바로 ALB를 가리킨다(MEG-369).** 첫 배포가 끝날 때까지 루트 주소는 503이다.

운영 배포는 STG 묶음 E2E에서 수락한 것과 같은 트리를 `main`에서 다시 빌드한다(D-084). Release tree check가 트리가 같은지 확인하고, 다르면 배포하지 않는다. 제품 테스트는 같은 트리로 `staging`에서 이미 돌았다.

### 전환 전에 prd 확인하기

DNS를 거치지 않고 ALB에 직접 접속한다. TLS 이름과 Host는 서비스 주소로 보낸다. 인증서에 루트 주소가 이미 들어 있어 경고 없이 연결돼야 한다. 배포 워크플로의 smoke도 같은 방식이다.

```powershell
$h   = "<루트 도메인>"
$alb = aws elbv2 describe-load-balancers --region ap-northeast-2 --names <owner>-cs-app --query "LoadBalancers[0].DNSName" --output text
curl.exe -sS -o NUL -w "%{http_code}`n" --connect-to "${h}:443:${alb}:443" "https://$h/health"
Resolve-DnsName $h -Type A   # ALB의 IP가 나와야 한다
```

- `200`: prd 태스크가 응답했다.
- `503`: 규칙은 있고 태스크가 없다. 첫 배포 전에는 이것이 정상이다.
- `403`: Host에 맞는 규칙이 없다. `infra/app`에 prd를 적용했는지 본다.

브라우저로 볼 때는 그 PC의 `hosts` 파일에 ALB의 IP와 루트 도메인을 잠시 적는다. ALB의 IP는 바뀔 수 있으므로 확인할 때마다 `Resolve-DnsName $alb`로 다시 찾고, 끝나면 그 줄을 지운다. 이때 만든 데이터는 prd에 남는다.

## 공개 로그에 남기지 않는 것

저장소가 공개라 Actions 로그도 공개다. 워크플로는 아래를 지킨다. 실패 출력을 이슈나 PR에 옮길 때도 같다.

- 계정 ID: 자격 증명 단계와 ECR 로그인 단계가 가리고, 스크립트도 12자리 숫자를 `<account>`로 바꾼다.
- owner 이름과 주소: Secret이라 가려진다. ECS 이벤트에 든 ARN과 owner 이름(대상 그룹 이름 등)은 스크립트가 `<arn>`·`<owner>`로 바꾼 뒤 출력한다.
- 태스크 정의·서비스 설명 전체, 응답 본문, 우회 값: 스크립트가 출력하지 않는다.

## 로컬 시험

배포 스크립트는 가짜 AWS로 시험한다. 실제 AWS를 부르지 않는다.

```bash
python3 -m unittest discover -s .github/scripts -p 'test_app_*.py' -v
```

`Product tests`의 backend unit 작업도 같은 시험을 돌린다.

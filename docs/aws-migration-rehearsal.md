# AWS 전체 이전 연습 순서표

**아직 시작할 수 없다.** 아래 "시작 전 조건"에 "없음"이 남아 있다(2026-12-28 기준). 이 순서로 실행한 적도 없다.

stg의 데이터, 계정, 이미지를 Supabase에서 AWS로 모두 옮기고, 확인한 뒤 되돌리는 연습이다(MEG-368). 전환일에도 같은 순서를 쓸 수 있게 환경을 `<env>`로 적었다. 전환일에 달라지는 점은 맨 끝에 있다.

## 한눈에 보기

| 단계 | 하는 일 | 누가 | 예상 시간 | 되돌릴 수 있는가 |
|---|---|---|---|---|
| 0 | 조건 확인, 승인, 지금 설정 적어 두기 | 사람만 | 전날까지 | 예 |
| 1 | 앱을 점검 모드로 바꾸고 ECS를 0개로 멈추기 | 사람만(설정·병합), 사람 승인 뒤 AI(apply) | 재지 않음. ECS 배포 대기는 최대 25분 | 예 |
| 2 | 진행 중인 작업이 끝나기를 기다리고 이미지 삭제 작업 정리 | 사람만 | 5분 넘게 + 정리 시간 | 예 |
| 3 | 계정을 Cognito로 옮기고 대응표 만들기 | 사람만 | 재지 않음. 업로드 주소는 15분 뒤 만료 | 일부. 가져온 계정은 풀에 남는다 |
| 4 | Supabase 쓰기 막기, 체크섬, 덤프 | 사람만 | 재지 않음 | 예. `unfreeze.sql` |
| 5 | 이미지를 S3로 복사하고 대조 | 사람만 | 재지 않음 | 예. 원본은 그대로다 |
| 6 | 덤프를 Aurora에 넣고 새 ID로 옮기기 | 사람만(파일 올리기), 사람 승인 뒤 AI(DB 작업) | 재지 않음. DB 작업은 하나에 10분까지 기다린다 | 예. `empty-target`(사람 승인) |
| 7 | 원본과 대조 | AI 실행, 사람 판정 | 재지 않음 | 예 |
| 8 | 점검 모드인 채로 앱을 Aurora·Cognito·S3에 연결 | 사람 승인 뒤 AI(apply), 사람만(재실행) | 재지 않음. 배포 대기는 최대 25분 | 예 |
| **9** | **점검 모드를 풀고 AWS stg 열기** | **사람 승인 뒤 AI(apply), 사람만(재실행)** | 위와 같음 | **아니요. 여기부터 다시 옮길 수 없다** |
| 10 | 화면, 동시성, 장애 확인 | 사람(화면), 사람 승인 뒤 AI(장애 시험) | 재지 않음 | 해당 없음 |
| 11 | 만료 대화 삭제 예약 확인 | AI 실행(읽기) | 다음 날 03:00 KST 뒤 | **아니요. 지운 대화는 Aurora에 돌아오지 않는다** |
| 12 | ACU 측정 | AI 실행(읽기), 사람 승인(부하) | 7일 | 해당 없음 |
| 13 | Supabase로 되돌리기 | 사람만(Supabase·Vercel·병합), 사람 승인 뒤 AI(apply) | 재지 않음 | 해당 없음 |
| 14 | 사본 지우기, 기록 마무리 | 사람만 | 재지 않음 | **아니요** |

- **예상 시간:** 문서나 코드에 근거가 있는 값만 적었다. 나머지는 이번 연습에서 처음 잰다.
- **누가:** `사람만`은 비밀값, 개인정보, 원격 Supabase, 병합을 다루는 일이다. `사람 승인 뒤 AI`는 그 단계의 승인을 그때 받아야 한다. 앞 단계의 승인을 이어 쓰지 않는다.
- **멈춤 기준:** 7일 평균이 0.75 ACU를 넘으면 멈춘다(사람 결정, 2026-12-28).

## 되돌릴 수 없는 지점

1. **9단계에서 점검 모드를 푼 순간.** 로그인만 해도 Aurora에 행이 생겨 `empty-target`이 거부한다. 거부하지 않더라도 공개한 뒤에는 쓰지 않는다. 그 뒤 AWS에 쌓인 기록은 Supabase로 돌아가지 않는다.
2. **예약이 켜진 채 맞는 첫 03:00 KST.** 7일 지난 대화가 Aurora에서 지워진다. Supabase에는 남아 있다.
3. **`drop-import`와 `source.txt` 삭제.** 그 뒤에는 원본과 대조할 수 없다. 그래서 7단계가 끝나기 전에는 지우지 않는다.
4. **13단계의 `unfreeze.sql`.** Supabase에 새 기록이 쌓이므로 가지고 있던 덤프는 낡은 것이 된다. 다시 연습하려면 처음부터 한다. 이미 공개한 `cs_<env>`를 비우는 방법은 아직 문서에 없다.

3단계도 조심한다. 이미 가져온 계정은 다시 가져와도 비밀번호가 바뀌지 않는다. 그래서 첫 가져오기부터 연습이 끝날 때까지 비밀번호 변경, 계정 생성·삭제를 막는다.

## 시작 전 조건

하나라도 "없음"이나 "미확인"이면 1단계로 가지 않는다.

| 조건 | 상태(2026-12-28) | 해야 할 일 |
|---|---|---|
| `cs_stg` DB, 역할, 빈 표 26개, 대화 삭제 예약 | 있음 | 시작 직전에 `Invoke-DbJob status`의 "남음"이 0인지 다시 본다 |
| S3 이미지 버킷 2개, Cognito 사용자 풀 | 있음 | 없음 |
| PostgREST 이미지 저장소 | 있음 | 없음 |
| 덤프를 잠깐 두는 비공개 버킷 | **없음** | 버킷, 접근 정책, 자동 삭제를 만든다 |
| DB 작업이 그 버킷을 읽는 권한 | **없음** | DB 작업에 태스크 역할을 붙이고 읽기만 허용한다 |
| 파일을 `/work`로 가져오는 코드 | **없음** | `db/job/db-job.sh`와 이미지에 더한다. `load`와 `verify`는 서로 다른 태스크라 각각 파일을 가져와야 한다 |
| 위 코드와 `load`·`move`가 든 DB 작업 이미지 | **없음** | 병합한 커밋으로 새로 만들어 올리고 `image_tag`를 바꾼다 |
| 점검 모드 코드(MEG-356)와 점검 안내 화면 | **없음**(병합 전) | 병합하고 stg의 Vercel과 ECS에 배포한다 |
| PostgREST 이미지 | **없음** | [infra/README.md](../infra/README.md) "PostgREST 컨테이너" 켜는 순서 2단계 |
| `cs-db-authenticator` 시크릿 값 | 미확인 | 같은 절 3단계. DB 역할의 비밀번호와 같아야 한다 |
| 앱 시크릿의 `PGRST_JWT_SECRET`, `DB_REST_JWT` | 미확인 | 같은 절 3단계(`add_db_jwt.py`) |
| 앱 시크릿의 `SESSION_SIGNING_KEY` | 미확인 | [infra/README.md](../infra/README.md) "앱 기반" 5단계 |
| 동시성 계약을 실제 stg에서 시험하는 도구 | **없음** | 지금 시험은 로컬 컨테이너에만 붙는다 |
| AI를 가짜 응답으로 바꿔 부하를 주는 도구 | **없음** | 새로 만든다. 없으면 12단계의 부하 시험을 할 수 없다 |

**시작하기 전에 사람이 정하거나 할 일**

- [ ] 연습 기간을 정한다. 12단계가 끝날 때까지 **Vercel 스테이징은 점검 상태이고 Supabase stg에는 쓸 수 없다.** 그동안 운영 릴리스 확인을 어디서 할지도 정한다.
- [ ] 연습하는 동안 `staging` 병합을 멈춘다. 필요한 병합은 1단계와 13단계에 하나씩, **두 개**다. 미리 준비해 둔다.
- [ ] stg 사용자 풀의 시험용 계정을 정리한다. 하나라도 남으면 `verify`가 "목록에 없는 계정"으로 실패한다.
- [ ] 지워진 계정의 옛 ID가 원장에 있는지 [infra/README.md](../infra/README.md) "다시 옮기기" 아래의 SQL로 세고, 임의의 값으로 바꿔도 되는지 정한다.
- [ ] 되돌릴 때 쓸 값을 저장소 밖에 적는다: 지금 태스크 정의 버전 번호, Supabase 버킷 이름 두 개, 지금 `app_settings.<env>`.
- [ ] 03:30 KST 노트 동기화를 어떻게 할지 정한다. 점검 중인 Vercel 주소를 읽으면 실패한다. 실패해도 색인은 지워지지 않는다.

## 공통 준비

PowerShell 7.3 이상, 저장소 루트에서 실행한다. worktree를 지우면 계정 파일도 사라지므로 오래 둘 폴더에서 한다. 아래 변수는 모든 단계에서 쓴다.

```powershell
$env:AWS_PROFILE = "<프로필>"
$o = "<owner>"; $e = "stg"
$dir = "$PWD\backend\.account-import\$e"
$cluster = terraform -chdir=infra\nrag-aurora output -raw cluster_arn
$master  = terraform -chdir=infra\nrag-aurora output -raw master_secret_arn
$secrets = terraform -chdir=infra\nrag-aurora output -json app_db_user_secret_arns | ConvertFrom-Json
$common  = @{ Environment = $e; Database = "postgres"; Owner = $o; ClusterArn = $cluster; SecretArn = $master }
```

- 함수 `Invoke-DbJob`은 [infra/README.md](../infra/README.md) "일회성 DB 작업"의 "실행"에서, `Invoke-Source`는 "데이터 이전"의 "실행 순서"에서 복사해 붙인다. 새 창을 열 때마다 다시 한다.
- `$env:SUPABASE_DB_URL`은 사람이 넣는다. **스크립트는 어느 환경의 주소인지 알 수 없으므로 사람이 직접 확인한다.**
- `terraform.tfvars`는 폴더마다 따로다. `infra\app`은 한 폴더에서만 적용하고, `postgrest_image_tags`가 없는 다른 폴더에서는 적용하지 않는다.
- 출력에 든 계정 번호, ARN, 버킷 이름, 이메일을 이슈·PR·채팅에 옮기지 않는다.
- **`[새 명령, 미검증]`** 표시는 기존 문서에 없어 이 문서에서 처음 쓴 명령이다. 처음 쓸 때 결과를 한 줄씩 확인한다.

**시간 기록:** 단계마다 시작과 끝 시각을 KST로 적는다. 채운 표는 저장소가 아니라 MEG-368 작업 기록에 남긴다.

| 단계 | 시작 | 끝 | 걸린 시간 | 멈춘 이유나 메모 |
|---|---|---|---|---|
| 1 점검 모드 | | | | |
| 2 기다리기 | | | | |
| 3 계정 | | | | |
| 4 쓰기 막기와 덤프 | | | | |
| 5 이미지 | | | | |
| 6 `load` / `move` | | | | |
| 7 대조 | | | | |
| 8 연결 | | | | |
| 9 열기 | | | | |
| 10 확인 | | | | |
| 11 예약 확인 | | | | |
| 12 ACU | | | | |
| 13 되돌리기 | | | | |
| 14 정리 | | | | |

**사용자가 앱을 쓰지 못하는 시간**은 1단계에서 점검 모드가 켜진 시각부터 9단계에서 풀린 시각까지다. 따로 적는다.

## 1. 점검 모드로 바꾼다

**순서가 중요하다.** Vercel 스테이징의 새 배포는 `staging`에 새 커밋이 병합될 때만 생긴다. **Re-run all jobs**는 이미 있는 배포를 확인할 뿐이다(`.github/scripts/staging_cd.py`). 그래서 설정을 먼저 바꾸고 병합한다.

1. Vercel Preview의 Git Branch `staging`에 `MAINTENANCE_MODE`를 `1`로 등록한다(사람만).
2. `infra\app\terraform.tfvars`의 `app_settings.<env>`에 `MAINTENANCE_MODE = "1"`을 넣고 적용한다(사람 승인 뒤).
   ```powershell
   cd infra\app
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"     # 1 to add, 0 to change, 1 to destroy
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   cd ..\..
   ```
3. 준비한 첫 번째 PR을 사람이 `staging`에 병합한다. Vercel과 ECS가 모두 배포된다.
4. 배포 로그의 `DEPLOYED ... revision N`에서 번호를 적는다. 점검 중에 되돌릴 때는 이 번호를 넣는다.
5. 두 주소의 화면을 각각 열고 브라우저 콘솔에서 확인한다.
   ```js
   await fetch('/api/notes').then(async (r) => [r.status, (await r.json()).error?.code])
   ```
6. Actions → **App ops**에서 브랜치 `staging`, `environment` `stg`, `action` `scale`, `count` `0`으로 실행한다. ECS 콘솔에서 이 서비스의 태스크가 모두 `STOPPED`인지 본다. ECS stg도 Supabase stg에 쓰기 때문에 함께 멈춘다.

- **나와야 하는 결과:** 5번이 두 주소에서 `[503, 'maintenance']`다. 6번 뒤 태스크가 0개다.
- **멈출 조건:** plan에 다른 변경이나 prd 변경이 있다. 5번이 `200`이거나 `service_unavailable`이다. `/api/health`의 200은 점검 모드의 근거가 아니다.
- **되돌리는 방법:** Vercel 변수를 지우고 `app_settings`의 그 줄을 지워 적용한 뒤, 두 번째 PR을 병합한다. 다시 연습하려면 병합할 PR이 새로 필요하다.

## 2. 진행 중인 작업이 끝나기를 기다린다

1. Vercel의 새 배포가 현재 배포가 된 시각과 ECS 태스크가 0개가 된 시각을 적는다. **늦은 쪽부터 5분 넘게** 기다린다.
2. Supabase SQL Editor에서 남은 이미지 삭제 작업을 센다(사람만, 읽기).
   ```sql
   select count(*) from public.storage_delete_jobs where status <> 'done';
   ```
3. 0이 아니면 [infra/README.md](../infra/README.md) "stg에서 S3를 단독으로 켜 보기" 3단계의 `pending` 정리 순서를 따른다. 버킷 이름은 지금 쓰는 저장소의 것으로 바꾼다.

- **나와야 하는 결과:** `0`.
- **멈출 조건:** 0으로 만들지 못했고, 남은 것을 어떻게 할지도 정하지 않았다.
- **되돌리는 방법:** 1단계와 같다.

## 3. 계정을 옮긴다

자세한 설명과 오류별 할 일은 [infra/README.md](../infra/README.md) "계정 이전"에 있다. 해시와 이메일을 다루므로 **사람만** 한다. 개인정보가 나오지 않는 개수와 종료 코드만 기록한다.

1. 폴더 권한을 본인만으로 줄이고 덤프를 받는다.
   ```powershell
   $pool = (terraform -chdir=infra\app-auth output -json user_pool_ids | ConvertFrom-Json).$e
   $role = (terraform -chdir=infra\app-auth output -json user_import_role_arns | ConvertFrom-Json).$e
   aws cognito-idp describe-user-pool --region ap-northeast-2 --user-pool-id $pool --query "UserPool.AutoVerifiedAttributes"   # ["email"]
   New-Item -ItemType Directory -Force $dir | Out-Null
   icacls $dir /inheritance:r /grant:r "$(whoami):(OI)(CI)F"
   icacls $dir     # 본인 한 줄만 나와야 한다
   npx supabase db dump --db-url $env:SUPABASE_DB_URL --data-only --use-copy --schema auth,public -x auth.sessions,auth.refresh_tokens,auth.identities,auth.audit_log_entries,auth.one_time_tokens,auth.flow_state -f "$dir\source.sql"
   cd backend
   $target = "--env", $e, "--pool-id", $pool
   uv run python -m scripts.import_accounts export @target --dump "$dir\source.sql"
   ```
   0으로 끝나면 `Remove-Item "$dir\source.sql"`로 덤프를 바로 지운다.
2. 가져오기 작업을 돌린다. 명령은 "계정 이전" 2번에 있다. 끝나면 `Succeeded`와 `FailedUsers`를 확인한다.
3. 빠진 계정을 처리하고 대응표를 만든다.
   ```powershell
   uv run python -m scripts.import_accounts retry @target          # 미리 보기
   uv run python -m scripts.import_accounts retry @target --apply  # 0으로 끝날 때까지
   uv run python -m scripts.import_accounts map @target
   uv run python -m scripts.import_accounts verify @target --mark
   ```
4. `verify`가 0이면 해시 파일을 지운다.
   ```powershell
   Remove-Item "$dir\import.csv", "$dir\import-retry.csv", "$dir\source.sql", "$dir\*.tmp" -ErrorAction SilentlyContinue
   cd ..
   ```

- **나와야 하는 결과:** `verify`가 `대조 결과: 일치`와 종료 코드 0. `$dir`에 `mapping.csv`와 `mapping-env.txt`가 있다.
- **멈출 조건:** 새 ID(`sub`)가 UUID 모양이 아닌 계정이 있다. 이때는 연습을 중단하고 MEG-303에 개수를 남긴다. `verify`가 0이 아니어도 4단계로 가지 않는다.
- **되돌리는 방법:** 앱이 아직 Supabase Auth를 쓰므로 서비스에는 영향이 없다. 연습을 중단하면 해시 파일을 그날 지운다. 가져온 계정을 풀에서 지울지는 사람이 정한다.

**함께 확인할 것:** 본인이 받을 수 있는 주소로 메일이 오지 않는지, 옮긴 계정 한 개의 옛 비밀번호가 9단계 뒤에 그대로 되는지.

## 4. Supabase 쓰기를 막고 덤프한다

**사람만** 한다. 끝날 때까지 SQL Editor 쓰기, 노트 가져오기, Auth 계정 삭제, Supabase 권한 변경을 하지 않는다. `freeze.sql`은 이것들을 막지 못한다.

```powershell
# 1) 쓰기 막기
Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -v ON_ERROR_STOP=1 -f /db/supabase/freeze.sql'
# 2) 원본 체크섬
Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -f /db/job/checksums.sql -o /out/source.txt'
(Get-Content "$dir\source.txt").Count
# 3) 데이터 덤프
Invoke-Source 'pg_dump "$SUPABASE_DB_URL" -Fc --data-only --schema=public --exclude-table-data=public.rate_limit_counters -f /out/data.dump'
```

- **나와야 하는 결과:** 1번은 `거둔 권한 수|끈 예약 수`이고 예약 수가 1 이상이다. 2번은 26줄이다. 3번은 오류 없이 끝난다.
- **멈출 조건:** 예약 수가 0이다. 줄 수가 26이 아니다. 잠금을 10초 안에 얻지 못했다는 오류는 아무것도 바뀌지 않은 것이므로 잠시 뒤 다시 실행한다.
- **되돌리는 방법:** 13단계의 2번(`unfreeze.sql`)을 실행한 뒤 1단계를 되돌린다.

## 5. 이미지를 옮긴다

자세한 설명은 [infra/README.md](../infra/README.md) "이미지 S3 이전·대조"에 있다. 비밀키를 쓰므로 **사람만** 한다. 전날 미리 복사해 두면 여기서는 빠진 파일만 올라간다.

```powershell
npx supabase db dump --db-url $env:SUPABASE_DB_URL --data-only --use-copy --schema public -f $env:TEMP\images-data.sql
cd backend
$target = "--table", "note_images", "--supabase-bucket", "<Supabase 노트 버킷>", "--s3-bucket", "<S3 노트 버킷>", "--dump", "$env:TEMP\images-data.sql"
uv run python -m scripts.copy_images copy --to s3 @target          # 미리 보기
uv run python -m scripts.copy_images copy --to s3 @target --apply
uv run python -m scripts.copy_images verify @target
cd ..
```

사전 이미지도 `glossary_images`와 사전 버킷 두 개로 바꿔 똑같이 한다. **`--apply` 전에 표와 버킷의 짝을 눈으로 확인한다.** 노트 버킷은 비공개이고 Supabase의 사전 버킷은 공개다.

- **나와야 하는 결과:** 노트와 사전의 `verify`가 모두 0이고, 파일 수가 예상과 맞는다. 빈 버킷끼리도 "일치"로 끝나므로 개수를 꼭 본다.
- **멈출 조건:** 종료 코드가 0이 아니다. "S3에만 n개"는 앞서 복사한 뒤 Supabase에서 지운 이미지인지 확인하고 사람이 정리한다.
- **되돌리는 방법:** 원본은 바뀌지 않았으므로 할 일이 없다.

끝나면 `Remove-Item $env:TEMP\images-data.sql`로 덤프를 지운다.

## 6. Aurora에 넣고 옮긴다

> **지금은 1번에서 멈춘다.** 버킷, 읽기 권한, 가져오는 코드가 없다. 만든 뒤 1번을 실제 명령으로 바꾼다.

1. 파일 네 개를 비공개 버킷에 올린다(사람만). DB 작업이 어떤 방법으로 가져올지는 정해지지 않았다.
   ```powershell
   # [새 명령, 미검증] 버킷이 생긴 뒤에만 쓸 수 있다
   foreach ($f in "data.dump", "source.txt", "mapping.csv", "mapping-env.txt") {
     aws s3 cp "$dir\$f" "s3://<덤프 버킷>/$e/$f" --only-show-errors
     if ($LASTEXITCODE) { throw "$f 를 올리지 못했다." }
   }
   ```
2. 대상이 비어 있는지 보고, 정리 예약을 끈 뒤 넣고 옮긴다(사람 승인 뒤).
   ```powershell
   Invoke-DbJob status                          # "남음" 0개
   Invoke-DbJob verify                          # rate_limit_counters를 뺀 모든 표가 0행
   ./infra/nrag-db/apply.ps1 -File ../../db/aurora/purge-off.sql @common    # active가 false인 한 행
   Invoke-DbJob load, data.dump, mapping.csv    # "임시 스키마에 넣었다."
   Invoke-DbJob move                            # "이전 완료."
   ```

- **나와야 하는 결과:** 각 작업의 종료 코드가 0이다. `move`가 표마다 행 수와 옮기지 않은 표를 보여 준다. 옮기지 않는 표는 `rate_limit_counters` 하나다.
- **멈출 조건:** 0이 아닌 종료 코드, `모두 취소됐다`, `확정됐는지 알 수 없다`. [infra/README.md](../infra/README.md) "데이터 이전"의 "멈췄을 때" 표를 따른다. `계정이 지워진 사용자 N명`이면 Supabase에서 N을 확인하고 승인받은 뒤 `Invoke-DbJob move, N`으로 실행한다.
- **되돌리는 방법:** 사람이 승인하면 `Invoke-DbJob empty-target, stg`로 비운다. 덤프나 대응표를 바꿀 때만 그다음에 `Invoke-DbJob drop-import`를 한다. **순서를 바꾸지 않는다.** 연습을 중단하면 `purge-on.sql`도 실행한다.

03:00 KST 앞뒤에는 이 단계와 7단계를 하지 않는다.

## 7. 대조한다

```powershell
Invoke-DbJob verify, source.txt
./infra/nrag-db/apply.ps1 -File ../../db/aurora/purge-on.sql @common     # 대조가 맞은 뒤에. active가 true인 한 행
```

- **나와야 하는 결과:** `대조 일치`, 종료 코드 0. 표 이름과 결과, 옮기지 않은 표를 MEG-368에 남긴다(AC-1).
- **멈출 조건:** `대조 값이 다르다`, `다음 번호가 이미 있는 번호와 겹친다`. AWS를 열지 않는다. 원인을 찾은 뒤 6단계의 되돌리는 방법으로 비우고 다시 옮긴다.
- **되돌리는 방법:** 6단계와 같다.

대조가 맞으면 S3에 올린 사본 네 개를 바로 지운다(사람만).

```powershell
# [새 명령, 미검증]
foreach ($f in "data.dump", "source.txt", "mapping.csv", "mapping-env.txt") { aws s3 rm "s3://<덤프 버킷>/$e/$f" }
```

내 PC의 파일은 9단계까지 남긴다. 덤프가 있어야 다시 옮길 수 있다.

## 8. 점검 모드인 채로 AWS에 연결한다

아직 열지 않는다. 새 컨테이너가 Aurora에 접속하는지만 본다. 여기서 실패하면 아직 되돌릴 수 있다.

1. `infra\app\terraform.tfvars`를 한꺼번에 바꾼다. `MAINTENANCE_MODE = "1"`은 그대로 둔다.

   | 이름 | 값 |
   |---|---|
   | `postgrest_image_tags.<env>` | PostgREST 이미지를 만든 커밋 SHA 40자 |
   | `IMAGE_STORAGE` | `s3` |
   | `NOTE_IMAGE_BUCKET`, `GLOSSARY_IMAGE_BUCKET` | `infra\app-images`의 `terraform output bucket_names` |
   | `AUTH_PROVIDER` | `cognito` |
   | `COGNITO_REGION`, `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID` | `infra\app-auth`의 `terraform output` |

2. ECS 태스크가 여전히 0개인지 보고 적용한다(사람 승인 뒤). 명령은 1단계 2번과 같다. plan은 `1 to add, 1 to change, 1 to destroy`이고, 바뀌는 것은 태스크 정의와 유예 시간 60 → 180뿐이어야 한다.
3. 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다(사람만). Vercel에는 새 배포가 생기지 않아 점검 상태가 이어진다.
4. 확인한다.
   - 배포 로그에 `postgrest container: present`가 있다.
   - 로그 그룹 `/ecs/<owner>-cs-app-<env>`의 `postgrest` 스트림에 `Successfully connected`가 있다. 태스크 정의가 `PGSSLMODE=verify-full`이므로 실제 Aurora의 `verify-full` 접속도 여기서 확인된다.
   - 1단계 5번의 콘솔 확인이 ECS stg에서 `[503, 'maintenance']`다.

- **멈출 조건:** plan에 다른 변경이나 prd 변경이 있다. 배포가 안정되지 않는다. 위 확인 중 하나라도 다르다.
- **되돌리는 방법:** App ops로 stg를 0개로 만든다. 1번의 값을 원래대로 바꾸고 `MAINTENANCE_MODE = "1"`은 둔 채 적용한다. 이어서 6단계의 되돌리는 방법이나 13단계로 간다. App ops `rollback`을 쓸 때는 `revision`에 **점검 모드가 켜진 버전 번호**를 꼭 넣는다.

## 9. AWS stg를 연다

> **되돌릴 수 없는 지점 1.** 7단계의 `대조 일치`와 8단계의 확인 결과를 사람이 보고 승인한 뒤에만 한다. 승인한 사람과 시각을 MEG-368에 남긴다.

1. `infra\app\terraform.tfvars`의 `app_settings.<env>`에서 `MAINTENANCE_MODE`만 지우고 적용한다. plan은 `1 to add, 0 to change, 1 to destroy`여야 한다. **Vercel의 `MAINTENANCE_MODE`는 지우지 않는다.**
2. 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다.
3. ECS stg의 콘솔 확인이 `[200, undefined]`인지, Vercel 스테이징은 여전히 `[503, 'maintenance']`인지 본다.
4. 앱이 Aurora에 쓰는지 확인한다. [infra/README.md](../infra/README.md) "PostgREST 컨테이너" 켜는 순서 8단계대로 시험용 용어 `meg364check`를 만들고 Aurora의 개수가 0에서 1로 바뀌는지 본다. 끝나면 용어를 지운다.
5. 4번이 맞으면 임시 스키마와 내 PC의 덤프를 지운다. **지우면 원본과 다시 대조할 수 없다.**
   ```powershell
   Invoke-DbJob drop-import
   Remove-Item "$dir\data.dump", "$dir\source.txt"
   ```

- **멈출 조건:** 4번의 개수가 0이다. 앱이 Aurora를 쓰지 않는 것이므로 13단계로 간다.
- **되돌리는 방법:** 13단계로 Supabase에 돌아간다. 그동안 AWS에 쓴 기록은 버린다.

## 10. 기능과 장애를 확인한다

### 화면 (AC-2)

사람이 ECS stg에서 본다. 옮긴 계정으로 로그인해 항목마다 **옛 기록이 보이는지, 새 기록이 저장되고 새로 고쳐도 남는지** 둘 다 적는다. AI 항목은 실제 모델을 부른다.

| 항목 | 옛 기록 | 새 기록 |
|---|---|---|
| 로그인(옛 비밀번호) | | |
| 노트 | | |
| 사전 | | |
| 즐겨찾기 | | |
| 퀴즈 | | |
| AI 설명 | | |
| CS Agent | | |
| 운영자 화면 | | |

### 앞선 이슈에서 남은 것 (AC-4)

| 확인할 것 | 방법 | 통과 기준 |
|---|---|---|
| 노트 이미지, AI 설명 이미지 | 이미지가 있는 노트와 AI 설명을 연다 | 이미지가 보이고 주소가 S3다 |
| 화면을 연 채 만료 주소 다시 받기 | [infra/README.md](../infra/README.md) "stg에서 S3를 단독으로 켜 보기" 3단계 AC-2 | `curl.exe`로 5분 안 200, 뒤 403. 화면은 이미지가 깨진 채 남지 않는다 |
| `mode=hybrid` 검색 | `CS_AGENT_NOTE_HYBRID_ENABLED`가 켜졌는지 보고 질문을 하나 보낸 뒤 ECS 로그를 본다 | `stage=retrieve mode=hybrid`. `hybrid_fallback`이면 실패 |
| 10초 넘는 긴 답 | CS Agent에 긴 답이 나올 질문을 보내고 시간을 잰다 | 10초를 넘긴 답이 끊기지 않고 끝나며, 새로 고쳐도 남는다 |
| 긴 답 도중 배포 | 답이 나오는 동안 **Re-run all jobs**로 배포한다(사람 승인) | 답이 저장되거나 만료 뒤 실패로 정리된다. backend가 PostgREST보다 먼저 끝나는지 로그 시각으로 본다 |
| PostgREST가 죽으면 태스크 교체 | 아래 "태스크 교체 시험" | 새 태스크가 저절로 뜨고 화면이 돌아온다 |
| 태스크 밖에서 연결 차단 | 아래 "밖에서 연결해 보기" | 3000·3001번 포트 모두 연결 실패 |
| 실제 Aurora `verify-full` 접속 | 8단계 4번에서 확인 | `Successfully connected` |

**태스크 교체 시험 (사람 승인 뒤).** 컨테이너에 들어가는 기능(ECS Exec)은 꺼져 있어 프로세스를 직접 끝낼 수 없다. 대신 DB 비밀번호를 바꾼다. 비밀번호가 맞지 않으면 PostgREST가 끝나는 성질을 로컬에서 확인했다. 아래 명령은 DB와 시크릿을 함께 바꾸므로 새 태스크는 새 비밀번호로 뜬다. 이미 연결된 PostgREST가 언제 끝나는지는 모른다.

```powershell
./infra/nrag-db/set-password.ps1 -Kind authenticator -Environment $e -Owner $o -ClusterArn $cluster -MasterSecretArn $master -UserSecretArn $secrets."authenticator-$e"
# [새 명령, 미검증] 최근 이벤트와 태스크 수를 본다. 이벤트의 ARN은 옮기지 않는다
aws ecs describe-services --region ap-northeast-2 --cluster "$o-cs-app" --services "$o-cs-app-$e" --query "services[0].[runningCount,events[:5].[createdAt,message]]"
```

15분이 지나도 화면이 돌아오지 않거나 태스크가 끝나지 않으면 결과를 "확인 못 함"으로 적고, App ops에서 stg를 0개로 만든 뒤 1개로 켠다. 15분은 이 문서에서 정한 값이다.

**밖에서 연결해 보기.** 내 PC에서 태스크의 공인 IP로 연결한다. 인터넷에서 막히는지만 알 수 있고, 같은 VPC 안에서 막히는지는 알 수 없다. 두 번째 확인으로 PostgREST가 `127.0.0.1`에만 열려 있고 등록된 포트가 없는지 본다.

```powershell
# [새 명령, 미검증]
$task = aws ecs list-tasks --region ap-northeast-2 --cluster "$o-cs-app" --service-name "$o-cs-app-$e" --query "taskArns[0]" --output text
$eni  = aws ecs describe-tasks --region ap-northeast-2 --cluster "$o-cs-app" --tasks $task --query "tasks[0].attachments[0].details[?name=='networkInterfaceId'].value | [0]" --output text
$ip   = aws ec2 describe-network-interfaces --region ap-northeast-2 --network-interface-ids $eni --query "NetworkInterfaces[0].Association.PublicIp" --output text
foreach ($p in 3000, 3001) { curl.exe -s -o NUL -m 5 -w "$p %{http_code}`n" "http://${ip}:$p/" }     # 둘 다 000
aws ecs describe-task-definition --region ap-northeast-2 --task-definition "$o-cs-app-$e" --query "taskDefinition.containerDefinitions[?name=='postgrest'].[portMappings,environment[?name=='PGRST_SERVER_HOST'].value]"
```

### 동시성 계약 (AC-3)

**실제 stg에서 시험하는 도구가 아직 없다.** 같은 계약의 로컬 시험은 `backend/tests/integration/test_postgrest_client.py`에 있지만 자기가 띄운 컨테이너에만 붙는다. 도구를 만들기 전에는 AC-3을 통과로 적지 않는다.

| 계약 | 통과 기준 |
|---|---|
| AI 비용 예약(`ai_reserve`) | 동시에 예약해도 합계가 한도를 넘지 않는다 |
| 퀴즈 세트 선점 | 동시에 요청해도 하나만 생성한다. 원장에도 한 번만 남는다 |
| 대화 턴 선점 | 같은 대화에 동시에 보내면 하나만 진행된다. 없는 대화는 `MEG02`가 응답 본문의 `code`로 온다 |
| 속도 제한(`rate_limit_hit`) | 동시에 보낸 요청 수와 센 수가 같다 |

속도 제한만은 밖에서 볼 수 있다. 공개 노트 목록은 IP마다 1분에 120번까지 받는다. **정각이 막 지난 때(초가 00~05일 때)** 실행하고, 같은 네트워크에서 stg 화면을 닫아 둔다. 우회 값은 사람이 환경변수로 넣고 끝나면 지운다.

```powershell
# [새 명령, 미검증] 1분 안에 끝나야 한다
$url = "https://<stg 주소>/api/notes"
Measure-Command {
  $codes = 1..130 | ForEach-Object -Parallel { curl.exe -s -o NUL -w "%{http_code}" -H "X-Staging-Access: $env:SITE_BYPASS_TOKEN" $using:url } -ThrottleLimit 50
} | Select-Object TotalSeconds
$codes | Group-Object | Select-Object Name, Count     # 200이 120개, 429가 10개
Remove-Item Env:SITE_BYPASS_TOKEN
```

우회 값은 실행하는 동안 이 PC의 프로세스 목록에 보일 수 있다. 공용 PC에서는 하지 않는다.

## 11. 만료 대화 삭제 예약을 확인한다 (AC-5)

7단계에서 예약을 다시 켰고, 그 뒤 03:00 KST가 한 번 지나야 한다. 다음 날 아침에 본다.

```powershell
# [새 명령, 미검증] 읽기만 한다
$sql = "SELECT d.status, d.return_message, CAST(d.start_time AS text) FROM cron.job_run_details d JOIN cron.job j ON j.jobid = d.jobid WHERE j.jobname = 'agent-purge-expired-$e' ORDER BY d.start_time DESC LIMIT 5"
aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql $sql --query "records[].[[0].stringValue,[1].stringValue,[2].stringValue]" --output text
```

- **나와야 하는 결과:** 공개한 뒤의 실행이 `succeeded`다. `return_message`의 행 수가 지운 대화 수다. 이전 전 빈 표에서 성공한 기록은 증거로 쓰지 않는다.
- **멈출 조건:** `failed`이거나 새 실행 기록이 없다. `purge-on.sql`을 실행했는지 먼저 본다.
- 지울 대화가 없어 0행일 수도 있다. 이때는 예약이 돈 것만 확인됐다고 적는다.

## 12. ACU를 7일 잰다 (AC-7)

**7일 전체 평균이 0.75 ACU 이하이면 통과다.** 넘으면 멈추고 사람이 정한다. 비교할 기준값은 앱 DB가 없을 때 잰 0.501 ACU다. stg, prd, 노트 검색이 클러스터 하나를 함께 쓰므로 이 값은 **세 가지를 합친 값**이다.

### 재는 순서

1. 9단계 다음 날 00:00 KST부터 7일을 꽉 채워 잰다. 이 기간에는 앱 DB를 Aurora에 둔 채로 둔다. ACU에 영향을 주는 다른 작업(복원 시험, 다시 옮기기)을 하지 않는다.
2. 부하 양을 정한다. Vercel 운영 로그에서 **가장 바쁜 1시간**의 요청 수를 경로별로 센다. 로그 보관 기간이 짧을 수 있으므로 연습 전에 미리 센다.
3. 같은 비율의 요청을 stg에 보낸다. **AI는 가짜 응답으로 바꾸고**, prd가 쓰지 않는 시간에 한다. 도구가 없으면 부하 시험은 "하지 못함"으로 적는다. 부하 없는 7일 평균만으로 통과라고 판정하지 않는다.
4. 매일 아침 아래 명령으로 전날까지의 평균을 본다. 0.75에 맞춘 경보는 없다. 지금 있는 경보는 5분 최댓값이 정한 값(기본 1 ACU)을 30분 동안 넘을 때만 울린다.

```powershell
# [새 명령, 미검증] 하루씩 나눠 5분 간격으로 읽는다
$from = [datetimeoffset]"<시작일 yyyy-MM-dd>T00:00:00+09:00"
$fmt = "yyyy-MM-dd'T'HH:mm:ss'Z'"
$rows = foreach ($d in 0..6) {
  $json = aws cloudwatch get-metric-statistics --region ap-northeast-2 --namespace AWS/RDS --metric-name ServerlessDatabaseCapacity `
    --dimensions "Name=DBClusterIdentifier,Value=$o-nrag-aurora" --period 300 --statistics Average Maximum `
    --start-time $from.AddDays($d).UtcDateTime.ToString($fmt) --end-time $from.AddDays($d + 1).UtcDateTime.ToString($fmt) --output json
  if ($LASTEXITCODE) { throw "지표를 읽지 못했다." }
  foreach ($p in ($json | ConvertFrom-Json).Datapoints) {
    [pscustomobject]@{ Hour = ([datetimeoffset]$p.Timestamp).ToOffset([timespan]::FromHours(9)).Hour; Average = $p.Average; Maximum = $p.Maximum }
  }
}
"점 $($rows.Count)개(7일이면 2016개), 전체 평균 $([math]::Round(($rows | Measure-Object Average -Average).Average, 3)) ACU"
$rows | Group-Object Hour | Sort-Object { [int]$_.Name } | ForEach-Object {
  [pscustomobject]@{ "시(KST)" = $_.Name; "평균" = [math]::Round(($_.Group | Measure-Object Average -Average).Average, 3); "최댓값" = ($_.Group | Measure-Object Maximum -Maximum).Maximum }
} | Format-Table
```

점이 2016개보다 적으면 빠진 시간을 적는다. 빠진 시간을 0으로 채우지 않는다.

### 함께 적을 것

| 값 | 어디서 보는가 |
|---|---|
| 단계별 걸린 시간, 앱을 쓰지 못한 시간 | 위 시간 기록 |
| DB 연결 수, CPU | CloudWatch `AWS/RDS`의 `DatabaseConnections`, `CPUUtilization` |
| I/O 건수 | CloudWatch `AWS/RDS`의 `VolumeReadIOPs`, `VolumeWriteIOPs` |
| API 응답 시간 | CloudWatch `AWS/ApplicationELB`의 `TargetResponseTime`(stg 대상 그룹) |
| PostgREST 메모리 | ECS 콘솔의 태스크 메모리 사용률 |
| 부하를 준 시각과 요청 수, 노트 동기화가 돈 시각 | 직접 적는다 |

7일이 끝나면 전체 평균, 시간대별 최댓값, 부하를 준 1시간의 평균을 MEG-368에 남기고 사람이 전환을 진행할지 정한다.

## 13. Supabase로 되돌린다 (AC-6)

**12단계가 끝난 뒤에 한다.** 되돌리면 앱이 Aurora를 쓰지 않아 ACU를 더 잴 수 없다. 문제가 커서 연습을 중단할 때도 이 순서를 쓴다. AWS에 쌓인 기록은 돌아가지 않는다. 남길 것이 있는지 먼저 정한다.

1. **AWS의 쓰기를 멈춘다.** `app_settings.<env>`에 `MAINTENANCE_MODE = "1"`을 넣어 적용하고 **Re-run all jobs**로 배포한다. `[503, 'maintenance']`를 확인하고, 옛 태스크가 없어진 뒤 5분 넘게 기다린다. 그다음 App ops로 stg를 0개로 만들고 모두 `STOPPED`인지 본다.
2. **Supabase의 권한과 예약을 되살린다**(사람만).
   ```powershell
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -v ON_ERROR_STOP=1 -f /db/supabase/unfreeze.sql'                    # t
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -c "select jobname, active from cron.job"'      # agent-purge-expired|t
   ```
3. **ECS 설정을 Supabase로 되돌린다.** `infra\app\terraform.tfvars`에서 `postgrest_image_tags`의 stg를 지우고, `AUTH_PROVIDER`와 `IMAGE_STORAGE`를 `supabase`로, 버킷 이름 두 개를 적어 둔 값으로 바꾸고, `MAINTENANCE_MODE`를 지운다. plan은 `1 to add, 1 to change, 1 to destroy`(유예 시간 180 → 60)여야 한다.
4. **Vercel의 `MAINTENANCE_MODE`를 지운다**(사람만).
5. **준비한 두 번째 PR을 `staging`에 병합한다**(사람만). Vercel과 ECS가 새로 배포된다. 로그에 `postgrest container: absent`가 있어야 한다.
6. 두 주소에서 콘솔 확인이 `[200, undefined]`인지 본다. Vercel 스테이징에서 로그인하고 즐겨찾기를 하나 바꾼 뒤 새로 고쳐 남는지 본다.

- **나와야 하는 결과:** 6번에서 새 기록이 저장된다.
- **멈출 조건:** `unfreeze.sql`이 `t`를 내지 않는다. 오류가 나면 모두 취소되고 적어 둔 권한은 남으므로, 원인을 고쳐 다시 실행한다. **권한을 되살리기 전에는 4번으로 가지 않는다.**
- **이미지:** Supabase DB도 쓰기를 막은 시점으로 돌아가므로 S3의 이미지를 Supabase로 복사하지 않는다. 복사하면 DB에 없는 파일이 생긴다.
- **주의:** AWS 설정이 든 태스크 정의 버전이 남는다. 이후 stg를 되돌릴 때는 `revision` 번호를 꼭 넣는다.

## 14. 정리한다

- [ ] 비공개 버킷이 비었는지 본다(7단계에서 지웠다).
- [ ] 내 PC에 `data.dump`, `source.txt`, 해시 파일이 없는지 본다.
- [ ] `accounts.json`, `mapping.csv`, `mapping-env.txt`를 지운다. stg는 연습이 끝난 뒤, prd는 되돌리기 기간 2주가 끝난 뒤다. `initial-passwords.csv`는 전달한 직후 지운다.
- [ ] 시험용 용어와 시험 도구가 넣은 행이 남았는지 본다.
- [ ] stg를 쓰지 않으면 App ops로 0개로 만든다.
- [ ] Aurora `cs_stg`에 남은 데이터와 stg 풀의 계정을 언제 지울지 사람이 정한다.
- [ ] 아래 표의 결과를 MEG-368에 옮긴다. 못 한 것은 이유와 함께 "미검증"으로 남긴다.

## 완료 조건과 확인 단계

| 조건 | 확인하는 단계 | 지금 막는 것 |
|---|---|---|
| AC-1 모든 표의 행 수·체크섬 일치, 옮기지 않은 표 목록 | 6, 7 | 버킷, 읽기 권한, 가져오는 코드 |
| AC-2 화면 8가지에서 옛 기록과 새 기록 | 10 | PostgREST 이미지, 점검 모드 병합 |
| AC-3 동시성 계약 네 가지 | 10 | 실제 stg용 시험 도구 |
| AC-4 앞선 이슈에서 남은 것 기록 | 8, 10 | 없음. 결과가 실패여도 기록하면 된다 |
| AC-5 만료 대화 삭제 예약 성공 | 11 | 없음 |
| AC-6 되돌린 뒤 Supabase stg에 쓰기 | 13 | 없음 |
| AC-7 ACU 평균·시간대별 최댓값·단계별 시간, 사람 결정 | 12 | 부하 도구, 가짜 AI 응답 |

| 앞선 이슈에서 확인하지 못한 것 | 이슈 | 확인하는 단계 |
|---|---|---|
| PostgREST가 죽을 때 태스크 교체 | MEG-364 | 10 |
| 태스크 밖에서 연결 차단 | MEG-364 | 10(인터넷에서만) |
| 실제 Aurora `verify-full` 접속 | MEG-364 | 8 |
| 노트 이미지, AI 설명 이미지 | MEG-359 | 10 |
| 화면을 연 채 만료 주소 다시 받기 | MEG-359 | 10 |
| `mode=hybrid` 검색 | MEG-348 | 10 |
| 10초 넘는 긴 답 | MEG-348 | 10 |
| 계정을 가져올 때 메일이 가는지, 좁힌 로그 역할과 해시 가져오기가 되는지 | MEG-361 | 3 |
| 실제 Vercel과 ECS에서 점검 모드 켜고 끄기 | MEG-356 | 1, 9, 13 |

## 전환일(prd)에 달라지는 점

이 문서만으로 prd를 전환하지 않는다. 아래를 MEG-369에서 먼저 정한다.

| 항목 | stg 연습 | prd |
|---|---|---|
| 새 배포를 만드는 방법 | `staging` 병합 | Vercel 운영은 같은 커밋으로 다시 배포, ECS는 `main` push |
| ECS의 처음 상태 | 돌고 있어 0개로 멈춘다 | 처음부터 0개다. 1단계의 ECS 부분은 필요 없다 |
| ECS를 0개로 멈추기 | App ops | **방법이 없다.** 8단계 뒤 PostgREST를 끄는 방법도 정하지 않았다 |
| AWS를 여는 순간 | 9단계 | ECS가 뜨면 비밀번호 없이 열린다. 루트 주소를 바꾸는 일이 더 있다 |
| 첫 `main` push | 해당 없음 | Vercel 운영도 새 코드로 바뀐다. Vercel 자동 배포를 언제 멈출지 정해야 한다 |
| 되돌리기 기간 | 연습이 끝날 때까지 | 2주. 그동안 Supabase의 대화가 7일 보관 기준을 넘긴다(미결정) |
| 파일 | stg 계정과 해시 | 운영 계정과 해시. stg 풀에 넣지 않는다 |

## 관련 문서

- [infra/README.md](../infra/README.md): 명령의 원본, 오류별 할 일
- [db/README.md](../db/README.md): 데이터 이전 명령의 규칙
- [AWS 앱 배포](app-deploy.md): 배포, App ops, 되돌리기
- [Aurora 데이터가 손상됐을 때](aurora-restore.md): 시점 복구
- 점검 모드 절차는 `docs/deployment-guide.md`에 들어올 예정이다(MEG-356, 병합 전)

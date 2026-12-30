# AWS 전체 이전 연습 순서표

**stg는 2026-12-29에 줄인 방식으로 옮겼고, 지금 AWS를 쓴다.** 아래 "실제로 한 방법"이 실행한 순서다. 그 뒤의 0~14단계는 실행 전에 쓴 전체 순서이며, 그대로 실행한 적은 없다. Vercel staging 배포 job과 그 문서는 2026-12-30에 지웠으므로(MEG-385) 본문에서 이를 쓰는 단계는 지금 실행할 수 없다. "시작 전 조건"의 상태도 옮기기 전의 것이다.

stg의 데이터, 계정, 이미지를 Supabase에서 AWS로 모두 옮기고, 확인한 뒤 되돌리는 연습이다(MEG-368). 전환일에도 같은 순서를 쓸 수 있게 환경을 `<env>`로 적었다. 전환일에 달라지는 점은 맨 끝에 있다.

## 실제로 한 방법 (stg, 2026-12-29)

계정과 데이터가 적어 사람이 절차를 줄이기로 했다. 점검 화면을 띄우지 않았고, Supabase로 되돌리지 않고 AWS를 계속 쓴다.

1. 계정을 Cognito로 옮기고 `verify --mark`로 대조한다(3단계).
2. Supabase 쓰기를 막고, 체크섬과 덤프를 만들어 덤프 버킷에 올린다(4단계, 6단계 1번).
3. 정리 예약을 끄고 `load`, `move`, `verify`를 실행한다. 일치하면 버킷의 덤프를 지우고 예약을 다시 켠다(6~7단계).
4. 이미지를 S3와 대조한다(5단계).
5. `infra/app`에 PostgREST 이미지 태그와 S3·Cognito 설정을 한꺼번에 적용한다(8단계).
6. **stg 태스크를 0개로 만든 뒤** 배포한다.
7. 화면, 쓰기, 동시 요청을 확인하고 덤프 버킷을 지운다(9~10단계).

### 결과

| 항목 | 결과 |
|---|---|
| 계정 | 6개 일치. 시험 계정 2개가 옛 비밀번호로 로그인됨 |
| DB | 표 25개 `대조 일치`. 지워진 계정 1명의 옛 ID는 임의의 ID로 바꿈 |
| 이미지 | 사전 1개 일치. 노트 이미지는 0개 |
| 화면과 쓰기 | 공개 노트 15개, 운영자 화면, 용어·이미지·즐겨찾기·노트 쓰기, 퀴즈, AI 설명, CS Agent 통과 |
| 동시 요청 | `check --run` 7개 항목 모두 통과 |

### 순서표와 달랐던 점

- **앱에 없는 표가 원본에 있을 수 있다.** stg에는 AI 평가 도구의 `eval_approvals`, `eval_attempts`가 있어 `source.txt`가 28줄이었다. 덤프에 `--exclude-table`로 두 표를 빼고, `source.txt`에서도 두 줄을 뺀 뒤 26줄인지 확인했다.
- **실행 중인 태스크가 있으면 PostgREST를 켜는 배포가 거부된다.** 배포 전에 태스크를 0개로 만들어야 한다.
- **`App ops`는 워크플로 파일이 `main`에 있어야 실행된다.** 이때는 `main`에 없어 AWS CLI의 `update-service --desired-count 0`으로 멈췄다. 배포가 태스크를 다시 1개로 올린다.
- **옮기는 동안 `staging`에 병합하면 배포가 `STALE`로 거부된다.** stg가 멈춘 채 새 커밋의 시험이 끝나기를 기다려야 한다.

### 확인하지 못한 것

노트 이미지, 만료된 이미지 주소를 새로 받는 동작, 노트 의미 검색, 장애 확인, 7일 평균 ACU.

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
| **9** | **점검 모드를 풀고 AWS stg 열기, 덤프 버킷 정리** | **사람 승인 뒤 AI(apply), 사람만(재실행)** | 위와 같음 | **아니요. 여기부터 다시 옮길 수 없다** |
| 10 | 화면, 동시성, 장애 확인 | 사람(화면), 사람 승인 뒤 AI(동시 요청·장애 시험) | 재지 않음 | 해당 없음 |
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
4. **13단계의 `unfreeze.sql`.** Supabase에 새 기록이 쌓이므로 가지고 있던 덤프는 낡은 것이 된다. 다시 연습하려면 "[처음부터 다시 연습하기](#처음부터-다시-연습하기)"로 stg를 비우고 1단계부터 한다.

3단계도 조심한다. 이미 가져온 계정은 다시 가져와도 비밀번호가 바뀌지 않는다. 그래서 첫 가져오기부터 연습이 끝날 때까지 비밀번호 변경, 계정 생성·삭제를 막는다.

## 시작 전 조건

### 준비물

굵게 쓴 항목이 끝나기 전에는 1단계로 가지 않는다. "처음 쓰는 단계"가 있는 것은 있기만 확인했고, 제대로 되는지는 그 단계에서 처음 안다.

| 조건 | 상태(2026-12-29) | 시작 전에 할 일이나 처음 쓰는 단계 |
|---|---|---|
| `cs_stg` DB, 역할, 빈 표 26개 | 있음 | 시작 직전에 `Invoke-DbJob status`의 "남음"이 0인지 다시 본다 |
| 만료 대화 삭제 예약 | 있음. 2026-12-29 03:00 KST 첫 실행 성공(대상 0행) | 실제 대화로는 11단계에서 처음 본다 |
| S3 이미지 버킷 2개 | 있음 | 없음 |
| stg Cognito 사용자 풀 | 있음. 2026-12-29에 사용자 0명 | 시작 직전에 다시 센다("공통 준비") |
| 덤프 버킷과 DB 작업의 읽기 역할(stg) | 있음. 합성 파일로 받기까지 확인 | 실제 덤프와 `load`는 6단계 |
| 파일 받는 코드가 든 DB 작업 이미지 | 있음(stg, prd 저장소) | 6단계 |
| 점검 모드와 점검 안내 화면 | 병합됨(#301), stg에 배포됨 | 실제 Vercel과 ECS에서 켜는 것은 1단계가 처음이다 |
| **Vercel `staging` 브랜치 주소** | **2026-12-17에 연결된 옛 배포를 가리킨다.** 점검 모드 코드가 없는 배포다 | 병합해도 주소가 저절로 옮겨지지 않는다. 1단계와 13단계에서 사람이 새 배포로 옮기고 확인한다 |
| **Supabase stg 프로젝트의 요금제** | **미확인** | 사람이 Supabase에서 확인한다. Free면 연습 중에 프로젝트가 정지될 수 있다(아래 "Supabase 요금제가 Free일 때") |
| `DB Backup` 워크플로 | 꺼져 있음 | 없음. 연습 중에 운영 DB를 읽지 않는다 |
| 03:30 KST 노트 동기화의 예약 | 저장소 변수 `NRAG_SYNC_SCHEDULE`이 없어 아무 환경도 돌지 않는다 | 시작 직전에 여전히 없는지 다시 본다 |
| stg 앱의 `CS_AGENT_DISABLED` | 태스크 정의에 없음. 없으면 CS Agent가 켜진다(`backend/app/agent.py`) | 없음. 10·12단계의 시험에 필요한 상태다 |
| stg 앱의 `CS_AGENT_NOTE_HYBRID_ENABLED` | 태스크 정의에 없음. 없으면 의미 검색이 꺼지고 키워드로 찾는다(`backend/app/agent_retrieval.py`) | 10단계의 `mode=hybrid` 확인은 이 값을 켜야 할 수 있다. 켤지는 아래에서 정한다 |
| PostgREST 이미지(stg) | 있음. 태그 `31d6784a26e11c2c1c10078377b0e7e099a9e561` | 켠 적 없음. 8단계 |
| `cs-db-authenticator` 시크릿(stg) | 2026-12-28에 DB 역할의 비밀번호와 함께 넣음 | PostgREST로 접속하는 것은 8단계 |
| 앱 시크릿의 `PGRST_JWT_SECRET`, `DB_REST_JWT`(stg) | 2026-12-29에 넣음 | 8단계 |
| 앱 시크릿의 `SESSION_SIGNING_KEY`(stg) | 있음. 지금 stg 앱이 쓴다 | 없음 |
| **동시 요청·부하 도구** | 병합됨(#304). **stg 배포 진행 중** | 배포가 끝났는지 본다. stg에서 실행하는 것은 8단계가 처음이다 |

**적용하는 폴더를 바꾸지 않는다.** `infra/db-job/terraform.tfvars`에 `dump_environments`가 든 작업 폴더는 하나뿐이다. 다른 폴더에서 `infra/db-job`을 적용하면 덤프 버킷과 그 안의 파일이 지워진다.

#### Supabase 요금제가 Free일 때

Supabase는 7일 동안 DB 활동이 적은 Free 프로젝트를 정지한다([Project Pausing](https://supabase.com/docs/guides/platform/free-project-pausing)). 연습은 최소 8일이고, 4단계부터 13단계까지 앱이 Supabase stg에 보내는 요청이 거의 없다. 정지되면 13단계의 `unfreeze.sql`이 접속하지 못해 되돌리기가 늦어진다. 유료 프로젝트는 정지되지 않는다.

| 선택지 | 할 일 | 남는 위험 |
|---|---|---|
| 날마다 읽기 쿼리 보내기(추천) | 사람이 SQL Editor에서 `select count(*) from public.notes;` 같은 읽기 쿼리를 하루 몇 번 보낸다 | 문서는 보통 하루 몇 번이면 충분하다고만 하고 정확한 기준은 적지 않았다. 정지 약 1주일 전에 프로젝트 소유자에게 오는 경고 메일도 본다 |
| 유료 요금제로 올리기 | 비용을 승인받고 시작 전에 바꾼다 | 없음. 비용이 든다 |
| 정지를 받아들이기 | 13단계 전에 Supabase 화면에서 복원한다. 정지된 뒤 1년까지 된다 | 복원에 걸리는 시간만큼 되돌리기가 늦어진다. 시간은 재지 않았다 |

어느 쪽이든 13단계를 시작하기 전에 프로젝트가 켜져 있는지 본다.

### 정해진 것 (사람 결정, 2026-12-28~29)

- 연습 기간은 최소 1주일이다. 그동안 Vercel 스테이징은 점검 상태로 두고, Supabase stg에는 쓰지 못한다.
- `staging` 병합과 운영 릴리스를 멈춘다. 연습에 필요한 병합 두 개만 예외다. 팀원에게 먼저 알린다.
- 7일 평균이 0.75 ACU를 넘으면 멈춘다.
- 덤프를 읽은 기록은 남기지 않는다. 그 대신 대조가 끝나면 버킷의 덤프를 바로 지운다.
- 버킷을 정리할 때 남은 덤프가 있으면 함께 지운다.
- 동시 요청·부하 도구는 운영 전환이 끝난 뒤 이미지에서 뺀다.

### 아직 정하지 않은 것

세 가지를 모두 정하기 전에는 시작하지 않는다.

| 정할 것 | 추천 | 이유 |
|---|---|---|
| 시작일 | 다음 날부터 7일을 꽉 채울 수 있는 평일 | 1~9단계는 같은 날 끝낸다. 덤프는 버킷에서 1일 뒤 자동 삭제 대상이 되고, 03:00 KST에는 삭제 예약이 돈다. ACU는 다음 날 00:00부터 7일을 재므로 되돌리기는 빨라야 **시작일에서 8일 뒤**다 |
| "지워진 계정의 옛 ID" 처리 | 수를 확인한 뒤 임의의 값으로 바꾼다(`move, N`) | 계정을 지워도 원장의 키에는 옛 ID가 남는다. 수가 맞지 않으면 `move`가 멈춘다. [infra/README.md](../infra/README.md) "다시 옮기기" 아래의 SQL로 센다 |
| 노트 의미 검색을 stg에서 켤지 | 8단계에서 `CS_AGENT_NOTE_HYBRID_ENABLED = "1"`을 함께 넣고 13단계에서 지운다 | 켜지 않으면 AC-4의 `mode=hybrid` 검색은 "미검증"으로 남는다. 켜면 질문마다 임베딩을 한 번 더 부른다. 조건은 [배포 가이드](deployment-guide.md#cs-agent-노트-의미-검색-플래그-meg-306) "켜기 전 조건"에 있다 |

Supabase 요금제가 Free로 확인되면 위 표의 선택지도 시작 전에 정한다.

### `staging`에 병합할 PR 두 개

Vercel 스테이징은 `staging`에 새 커밋이 병합돼야 새 배포를 만든다. 그래서 점검 모드를 켤 때와 끌 때 하나씩 필요하다.

**지금 정할 수 있는 조건**

- 앱 동작, DB 구조, 배포 워크플로를 바꾸지 않는 문서 PR이면 된다. PR에서는 화면 E2E를 건너뛰어도, 병합한 뒤에는 모든 시험과 배포가 돈다(`product-ci.yml`).
- 다른 PR처럼 이슈 하나에 연결하고 사람이 승인해 병합한다. 병합하는 시점은 1단계와 13단계의 순서를 따른다. 설정을 바꾸기 전에 병합하면 점검 모드가 켜지거나 꺼지지 않은 배포가 나오고, 병합할 PR이 하나 더 필요하다.
- 두 번째 PR은 **시작하기 전에** 병합할 수 있는 상태로 만들어 둔다. 중간에 연습을 멈추고 되돌릴 때도 필요하다.

**사람이 정할 것**

| PR | 추천 | 다른 선택 |
|---|---|---|
| 첫 번째(1단계) | 이 순서표를 고치는 PR. 승인까지 받아 두고 1단계에서 병합한다 | 순서표를 먼저 병합하고 다른 문서 PR을 새로 만든다 |
| 두 번째(13단계) | MEG-368 연습 기록 문서. 시작 전에 틀만 만든 PR을 열어 두고, 연습하며 공개할 수 있는 결과를 채운다 | MEG-368의 다른 작은 문서 수정 |

### 시작 직전에 할 일

- [ ] 팀원에게 시작일과 끝나는 날, 병합과 운영 릴리스를 멈추는 것, Vercel 스테이징을 쓸 수 없는 것을 알린다.
- [ ] 되돌릴 때 쓸 값을 저장소 밖에 적는다: 지금 태스크 정의 버전 번호, Supabase 버킷 이름 두 개, 지금 `app_settings.<env>`.
- [ ] 저장소 변수 `NRAG_SYNC_SCHEDULE`이 여전히 없는지 본다. 생겼고 `stg`가 들어 있으면 시작하지 않고 어떻게 할지 정한다. 점검 중인 Vercel을 읽는 동기화는 실패한다.
- [ ] Supabase stg의 요금제를 확인하고, Free면 정한 방법을 준비한다(사람만).
- [ ] stg 사용자 풀이 여전히 0명인지 센다. 다른 계정이 하나라도 있으면 3단계의 `verify`가 "목록에 없는 계정"으로 실패한다. 지울지는 사람이 정한다.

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

- 함수 `Invoke-DbJob`은 [infra/README.md](../infra/README.md) "일회성 DB 작업"의 "실행"에서, `Invoke-Source`와 `Show-LocalHash`는 "데이터 이전"의 "실행 순서"에서 복사해 붙인다. 함수만 붙이고 그 아래의 실행 명령은 붙이지 않는다. 새 창을 열 때마다 다시 한다.
- **동시 요청·부하 도구는 다른 PowerShell 창에서 쓴다.** `Invoke-StgRehearsal`은 [stg-rehearsal-tools.md](stg-rehearsal-tools.md) "실행"에서 복사한다. 그 코드는 `$cluster`에 ECS 클러스터 이름을 넣으므로, 같은 창에 붙이면 위의 Aurora ARN이 지워져 10·11단계의 명령이 실패한다. 이 문서에서는 이 창을 "도구 창"이라고 부른다.
- `$env:SUPABASE_DB_URL`은 사람이 넣는다. **스크립트는 어느 환경의 주소인지 알 수 없으므로 사람이 직접 확인한다.**
- `terraform.tfvars`는 폴더마다 따로다. `infra\app`은 한 폴더에서만 적용하고, `postgrest_image_tags`가 없는 다른 폴더에서는 적용하지 않는다. `infra\db-job`도 `dump_environments`가 든 폴더에서만 적용한다.
- 시작 직전에 stg 사용자 풀의 사용자 수를 센다. `0`이어야 한다.
  ```powershell
  # [새 명령, 미검증] 수만 나온다
  $pool = (terraform -chdir=infra\app-auth output -json user_pool_ids | ConvertFrom-Json).$e
  aws cognito-idp list-users --region ap-northeast-2 --user-pool-id $pool --query "length(Users)" --output json
  ```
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

점검 모드의 동작과 주의할 점은 [배포 가이드](deployment-guide.md#전환용-점검-모드-meg-356)에 있다.

**순서가 중요하다.** Vercel 스테이징의 새 배포는 `staging`에 새 커밋이 병합될 때만 생긴다. **Re-run all jobs**는 이미 있는 배포를 확인할 뿐이다. 그래서 설정을 먼저 바꾸고 병합한다.

1. Vercel Preview의 Git Branch `staging`에 `MAINTENANCE_MODE`를 `1`로 등록한다(사람만). 타입은 Config다.
2. `infra\app\terraform.tfvars`의 `app_settings.<env>`에 `MAINTENANCE_MODE = "1"`을 넣고 적용한다(사람 승인 뒤).
   ```powershell
   cd infra\app
   terraform init "-backend-config=../backend.hcl"
   terraform plan "-out=plan.tfplan"
   ```
   **여기서 멈추고 plan을 읽는다.** `1 to add, 0 to change, 1 to destroy`이고, 바뀌는 것이 stg 태스크 정의뿐이어야 한다. 다르면 적용하지 않는다. 저장한 plan의 apply는 확인을 묻지 않으므로, 사람이 plan을 보고 승인한 뒤에만 아래를 실행한다.
   ```powershell
   terraform apply plan.tfplan
   Remove-Item plan.tfplan
   cd ..\..
   ```
3. 준비한 첫 번째 PR을 사람이 `staging`에 병합한다. Vercel과 ECS가 모두 배포된다.
4. 배포 로그의 `DEPLOYED ... revision N`에서 번호를 적는다. 점검 중에 되돌릴 때는 이 번호를 넣는다.
5. **사람이 Vercel에서 `staging` 브랜치 주소를 방금 만든 배포로 옮긴다.** 병합만으로는 옮겨지지 않고, 옮기기 전에는 점검 모드 코드가 없는 옛 배포가 계속 Supabase에 쓴다. 주소가 새 배포를 가리키는지 확인한 뒤 두 주소의 화면을 각각 열어 점검 안내가 보이는지 보고, 브라우저 콘솔에서 확인한다.
   ```js
   await fetch('/api/notes').then(async (r) => [r.status, (await r.json()).error?.code])
   ```
6. Actions → **App ops**에서 브랜치 `staging`, `environment` `stg`, `action` `scale`, `count` `0`으로 실행한다. ECS 콘솔에서 이 서비스의 태스크가 모두 `STOPPED`인지 본다. ECS stg도 Supabase stg에 쓰기 때문에 함께 멈춘다.

- **나와야 하는 결과:** 5번이 두 주소에서 `[503, 'maintenance']`다. 6번 뒤 태스크가 0개다.
- **멈출 조건:** plan에 다른 변경이나 prd 변경이 있다. 5번이 `200`이거나 `service_unavailable`이다. `/api/health`의 200은 점검 모드의 근거가 아니다.
- **되돌리는 방법:** "[중간에 멈췄을 때](#중간에-멈췄을-때)"의 "1~3단계" 줄을 따른다. 다시 연습하려면 병합할 PR이 새로 필요하다.

## 2. 진행 중인 작업이 끝나기를 기다린다

1. Vercel의 브랜치 주소가 새 배포를 가리키기 시작한 시각과 ECS 태스크가 0개가 된 시각을 적는다. **늦은 쪽부터 5분 넘게** 기다린다. Vercel의 옛 배포는 고유 주소로 계속 열려 있다. 그쪽에서 `public`에 쓰는 것은 4단계의 `freeze.sql`이 막지만, `auth`와 `storage`에 쓰는 것은 막지 못한다. 그래서 13단계가 끝날 때까지 옛 주소로 계정을 발급하거나 이미지를 올리지 않는다. 계정 발급은 Auth 계정을 먼저 만들기 때문에, 막힌 뒤에도 `profiles` 없는 계정이 남을 수 있다.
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

1. 폴더 권한을 본인만으로 줄인다.
   ```powershell
   $pool = (terraform -chdir=infra\app-auth output -json user_pool_ids | ConvertFrom-Json).$e
   $role = (terraform -chdir=infra\app-auth output -json user_import_role_arns | ConvertFrom-Json).$e
   aws cognito-idp describe-user-pool --region ap-northeast-2 --user-pool-id $pool --query "UserPool.AutoVerifiedAttributes"   # ["email"]
   New-Item -ItemType Directory -Force $dir | Out-Null
   icacls $dir /inheritance:r /grant:r "$(whoami):(OI)(CI)F"
   icacls $dir
   ```
   **마지막 명령에 본인 한 줄만 나와야 한다.** 다른 줄이 있으면 덤프를 받지 않는다. 맞으면 받는다.
   ```powershell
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
- **되돌리는 방법:** "[중간에 멈췄을 때](#중간에-멈췄을-때)"의 "1~3단계" 줄을 따른다. 앱이 아직 Supabase Auth를 쓰므로 가져온 계정은 서비스에 영향을 주지 않는다.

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
- **되돌리는 방법:** "[중간에 멈췄을 때](#중간에-멈췄을-때)"의 "4~7단계" 줄을 따른다. **`unfreeze.sql`이 점검 모드 해제보다 먼저다.**

## 5. 이미지를 옮긴다

자세한 설명은 [infra/README.md](../infra/README.md) "이미지 S3 이전·대조"에 있다. 비밀키를 쓰므로 **사람만** 한다. 전날 미리 복사해 두면 여기서는 빠진 파일만 올라간다.

먼저 이 창에 Supabase 주소와 비밀키를 넣는다. 없으면 `copy_images`가 종료 코드 2로 끝난다. **두 값이 `$env:SUPABASE_DB_URL`, S3 버킷과 같은 환경의 것인지 사람이 확인한다.** 스크립트는 stg와 prd를 구분하지 못한다.

```powershell
# [새 명령, 미검증] 비밀키는 화면과 명령 기록에 남지 않는다
$env:SUPABASE_URL = "<Supabase 주소>"
$env:SUPABASE_SECRET_KEY = Read-Host "Supabase secret key" -MaskInput
```

```powershell
npx supabase db dump --db-url $env:SUPABASE_DB_URL --data-only --use-copy --schema public -f $env:TEMP\images-data.sql
cd backend
$images = "--table", "note_images", "--supabase-bucket", "<Supabase 노트 버킷>", "--s3-bucket", "<S3 노트 버킷>", "--dump", "$env:TEMP\images-data.sql"
uv run python -m scripts.copy_images copy --to s3 @images          # 미리 보기
```

미리 보기의 개수와 버킷의 짝을 확인한 뒤 복사한다.

```powershell
uv run python -m scripts.copy_images copy --to s3 @images --apply
uv run python -m scripts.copy_images verify @images
cd ..
```

사전 이미지도 `glossary_images`와 사전 버킷 두 개로 바꿔 똑같이 한다. **`--apply` 전에 표와 버킷의 짝을 눈으로 확인한다.** 노트 버킷은 비공개이고 Supabase의 사전 버킷은 공개다.

- **나와야 하는 결과:** 노트와 사전의 `verify`가 모두 0이고, 파일 수가 예상과 맞는다. 빈 버킷끼리도 "일치"로 끝나므로 개수를 꼭 본다.
- **멈출 조건:** 종료 코드가 0이 아니다. "S3에만 n개"는 앞서 복사한 뒤 Supabase에서 지운 이미지인지 확인하고 사람이 정리한다.
- **되돌리는 방법:** 이미지 원본은 바뀌지 않았으므로 되돌릴 것이 없다. 연습을 중단하면 4단계에서 막은 쓰기를 되살려야 하므로 "[중간에 멈췄을 때](#중간에-멈췄을-때)"의 "4~7단계" 줄을 따른다.

노트와 사전이 모두 끝나면 덤프와 비밀키를 지운다.

```powershell
Remove-Item $env:TEMP\images-data.sql
Remove-Item Env:SUPABASE_SECRET_KEY, Env:SUPABASE_URL
```

## 6. Aurora에 넣고 옮긴다

DB 작업은 버킷의 `<env>/`에서 필요한 파일만 받는다. `load`는 `data.dump`, `mapping.csv`, `mapping-env.txt`를, 7단계의 `verify`는 `source.txt`를 받는다. 파일 이름은 바꿀 수 없다. 올린 파일은 1일이 지나면 자동 삭제 대상이 되므로 **7단계까지 같은 날 끝낸다.**

1. 파일 네 개를 덤프 버킷에 올린다(사람만). `infra/db-job`의 `dump_admin_arns`에 든 사람만 올릴 수 있다.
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
2. 대상이 비어 있는지 보고, 정리 예약을 끈 뒤 임시 스키마에 넣는다(사람 승인 뒤).
   ```powershell
   Invoke-DbJob status                          # "남음" 0개
   Invoke-DbJob verify                          # rate_limit_counters를 뺀 모든 표가 0행
   ./infra/nrag-db/apply.ps1 -File ../../db/aurora/purge-off.sql @common    # active가 false인 한 행
   Invoke-DbJob load, data.dump, mapping.csv    # "받음:" 세 줄, "임시 스키마에 넣었다."
   Show-LocalHash data.dump, mapping.csv, mapping-env.txt
   ```
3. **`load` 로그의 `받음:` 세 줄과 `Show-LocalHash`의 값이 같은지 본다.** 같을 때만 옮긴다. 버킷에 남은 옛 파일끼리는 서로 맞아 7단계에서 `대조 일치`까지 나오므로, 옛 파일인지는 이 값으로만 알 수 있다.
   ```powershell
   Invoke-DbJob move                            # "이전 완료."
   ```

- **나와야 하는 결과:** 각 작업의 종료 코드가 0이다. `move`가 표마다 행 수와 옮기지 않은 표를 보여 준다. 옮기지 않는 표는 `rate_limit_counters` 하나다.
- **멈출 조건:**
  - 0이 아닌 종료 코드, `버킷에서 받지 못했다`, `모두 취소됐다`, `확정됐는지 알 수 없다`: [infra/README.md](../infra/README.md) "데이터 이전"의 "멈췄을 때" 표를 따른다.
  - `받음:` 값이 다름: `Invoke-DbJob drop-import`를 실행하고 1번부터 다시 한다.
  - `계정이 지워진 사용자 N명`: Supabase에서 N을 확인하고 승인받은 뒤 `Invoke-DbJob move, N`으로 실행한다. 처리 방법은 아직 정하지 않았다("시작 전 조건").
  - `10분 안에 끝나지 않았다`: 다시 실행하지 않고 ECS 콘솔에서 태스크 상태를 본다. DB 작업의 메모리는 512MB이고 실제 덤프로는 돌려 본 적이 없다.
- **다시 옮기는 방법:** 사람이 승인하면 아래 순서로 한다. **`empty-target`보다 `drop-import`를 먼저 하지 않는다.** 먼저 지우면 `empty-target`을 쓸 수 없다.
  1. 7단계에서 예약을 다시 켰으면 `purge-off.sql`부터 실행한다. 켜 두면 `move`와 `verify` 사이에 대화가 지워져 대조가 틀릴 수 있다.
  2. `Invoke-DbJob empty-target, stg`로 비운다.
  3. **같은 덤프와 대응표를 쓰면** `Invoke-DbJob move`부터 한다. 버킷의 파일을 이미 지웠으면 7단계의 `verify` 전에 네 파일을 다시 올린다.
  4. **덤프나 대응표를 바꾸면** 네 파일을 모두 다시 올리고, `Invoke-DbJob drop-import`를 한 뒤 `load`부터 한다.
- **연습을 중단할 때:** "[중간에 멈췄을 때](#중간에-멈췄을-때)"의 "4~7단계" 줄을 따른다. Supabase가 쓰기 금지 상태이므로 **1단계만 되돌리면 앱은 열리지만 쓰기가 모두 실패한다.**

03:00 KST 앞뒤에는 이 단계와 7단계를 하지 않는다.

## 7. 대조한다

```powershell
Invoke-DbJob verify, source.txt
Show-LocalHash source.txt      # 로그의 "받음: source.txt"와 같은지 본다
```

`대조 일치`와 `받음:` 값을 모두 확인한 뒤에 예약을 다시 켠다.

```powershell
./infra/nrag-db/apply.ps1 -File ../../db/aurora/purge-on.sql @common     # active가 true인 한 행
```

- **나와야 하는 결과:** `대조 일치`, 종료 코드 0, `받음: source.txt`의 값이 내 PC의 파일과 같다. 표 이름과 결과, 옮기지 않은 표를 MEG-368에 남긴다(AC-1).
- **멈출 조건:** `대조 값이 다르다`, `다음 번호가 이미 있는 번호와 겹친다`, `받음:` 값이 다름. AWS를 열지 않는다. 원인을 찾은 뒤 6단계의 "다시 옮기는 방법"을 따른다.
- **연습을 중단할 때:** 6단계와 같이 "[중간에 멈췄을 때](#중간에-멈췄을-때)"의 "4~7단계" 줄을 따른다.

**대조가 맞으면 버킷의 덤프를 바로 지운다**(사람만). 덤프를 읽은 기록이 남지 않으므로 미루지 않는다.

```powershell
if (-not $b) { throw "6단계의 `$b를 다시 정한다." }
aws s3 rm "s3://$b/$e/" --recursive
aws s3api list-objects-v2 --bucket $b --query "length(Contents || ``[]``)"          # 0
aws s3api list-multipart-uploads --bucket $b --query "length(Uploads || ``[]``)"    # 0
```

버킷 자체는 9단계에서 지운다. 내 PC의 파일은 9단계까지 남긴다. 덤프가 있어야 다시 옮길 수 있다.

## 8. 점검 모드인 채로 AWS에 연결한다

아직 열지 않는다. 새 컨테이너가 Aurora에 접속하는지만 본다. 여기서 실패하면 아직 되돌릴 수 있다.

1. `infra\app\terraform.tfvars`를 한꺼번에 바꾼다. `MAINTENANCE_MODE = "1"`은 그대로 둔다.

   | 이름 | 값 |
   |---|---|
   | `postgrest_image_tags.<env>` | PostgREST 이미지를 만든 커밋 SHA 40자. stg는 "준비물" 표의 태그 |
   | `IMAGE_STORAGE` | `s3` |
   | `NOTE_IMAGE_BUCKET`, `GLOSSARY_IMAGE_BUCKET` | `infra\app-images`의 `terraform output bucket_names` |
   | `AUTH_PROVIDER` | `cognito` |
   | `COGNITO_REGION`, `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID` | `infra\app-auth`의 `terraform output` |
   | `CS_AGENT_NOTE_HYBRID_ENABLED` | 의미 검색을 켜기로 정했을 때만 `1` |

2. ECS 태스크가 여전히 0개인지 보고 적용한다. 명령은 1단계 2번과 같고, 여기서도 plan을 먼저 읽고 승인받은 뒤 apply한다. plan은 `1 to add, 1 to change, 1 to destroy`이고, 바뀌는 것은 태스크 정의와 유예 시간 60 → 180뿐이어야 한다.
3. 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다(사람만). Vercel에는 새 배포가 생기지 않아 점검 상태가 이어진다.
4. 확인한다.
   - 배포 로그에 `postgrest container: present`가 있다.
   - 로그 그룹 `/ecs/<owner>-cs-app-<env>`의 `postgrest` 스트림에 `Successfully connected`가 있다. 태스크 정의가 `PGSSLMODE=verify-full`이므로 실제 Aurora의 `verify-full` 접속도 여기서 확인된다.
   - 1단계 5번의 콘솔 확인이 ECS stg에서 `[503, 'maintenance']`다.
   - 도구 창에서 `Invoke-StgRehearsal status`가 `남은 시험 데이터: 없음`과 종료 코드 0으로 끝난다(사람 승인 뒤). 앱의 `DB_REST_JWT`로 PostgREST를 거쳐 Aurora를 읽는다. 읽기만 하므로 다시 옮기는 데 영향이 없다. `Successfully connected`는 DB 비밀번호만 확인하고, 앱과 PostgREST의 JWT 값이 서로 맞는지는 이 명령이 확인한다. 종료 코드 2면 도구가 stg 설정이 아니라고 본 것이고, `401`이면 JWT 값의 짝이 맞지 않는 것이다.

- **멈출 조건:** plan에 다른 변경이나 prd 변경이 있다. 배포가 안정되지 않는다. 위 확인 중 하나라도 다르다.
- **다시 옮기려면:** App ops로 stg를 0개로 만들고 모두 `STOPPED`인지 본다. 1번의 값을 원래대로 바꾸고 `MAINTENANCE_MODE = "1"`은 둔 채 적용한다. 이어서 6단계의 "다시 옮기는 방법"을 따른다.
- **연습을 중단할 때:** "[중간에 멈췄을 때](#중간에-멈췄을-때)"의 "8단계" 줄을 따른다.
- App ops `rollback`을 쓸 때는 `revision`에 **점검 모드가 켜진 버전 번호**를 꼭 넣는다.

## 9. AWS stg를 연다

> **되돌릴 수 없는 지점 1.** 7단계의 `대조 일치`와 8단계의 확인 결과를 사람이 보고 승인한 뒤에만 한다. 승인한 사람과 시각을 MEG-368에 남긴다.

1. `infra\app\terraform.tfvars`의 `app_settings.<env>`에서 `MAINTENANCE_MODE`만 지운다. 명령은 1단계 2번과 같고, plan이 `1 to add, 0 to change, 1 to destroy`인 것을 보고 승인받은 뒤 apply한다. **Vercel의 `MAINTENANCE_MODE`는 지우지 않는다.**
2. 마지막 `staging` 실행을 **Re-run all jobs**로 다시 돌린다.
3. ECS stg의 콘솔 확인이 `[200, undefined]`인지, Vercel 스테이징은 여전히 `[503, 'maintenance']`인지 본다.
4. 앱이 Aurora에 쓰는지 확인한다. [infra/README.md](../infra/README.md) "PostgREST 컨테이너" 켜는 순서 8단계대로 시험용 용어 `meg364check`를 만들고 Aurora의 개수가 0에서 1로 바뀌는지 본다. 끝나면 용어를 지운다.
5. 4번이 맞으면 임시 스키마와 내 PC의 덤프를 지운다. **지우면 원본과 다시 대조할 수 없다.**
   ```powershell
   Invoke-DbJob drop-import
   Remove-Item "$dir\data.dump", "$dir\source.txt"
   ```
6. 덤프 버킷과 읽기 역할을 지운다(사람 승인 뒤). 자세한 순서는 [infra/README.md](../infra/README.md) "덤프 버킷"의 "리소스 정리"에 있다.
   - 7단계에서 파일이 0개인 것을 봤는지, 도는 DB 작업이 없는지 먼저 확인한다. 남은 덤프가 있으면 버킷과 함께 지워진다. 버킷 정책이 버킷보다 먼저 지워지므로, 파일을 남긴 채 정리하지 않는다.
   - **적용하기 전에 이 창의 `$b`에 값이 있는지 본다.** 비었으면 6단계 1번의 첫 줄로 다시 정한다. 정리한 뒤에는 `dump_bucket_names`에서 이름을 읽을 수 없어 삭제를 확인하지 못한다.
   - `infra/db-job/terraform.tfvars`에서 `dump_environments`와 `dump_admin_arns`를 지우고 plan을 본 뒤, 승인받고 apply한다. stg만 켰으면 plan은 `1 to add, 0 to change, 10 to destroy`이고, 삭제 목록에 `aws_s3_bucket.dump`가 있어야 한다.
   - `aws s3api head-bucket --bucket $b`가 `404`면 끝난 것이다.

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
| 노트 이미지(MEG-359) | 이미지가 있는 노트를 열고 개발자 도구의 Network 탭에서 이미지 주소를 본다 | 이미지가 보이고, 주소의 호스트가 `s3.ap-northeast-2.amazonaws.com`으로 끝난다 |
| AI 설명의 이미지(MEG-359) | 이미지가 나오는 AI 설명을 열고 같은 방법으로 본다 | 위와 같다 |
| 화면을 열어 둔 채 만료된 주소를 새로 받기(MEG-359) | 이미지가 여러 개인 긴 노트를 열고, 아래쪽 이미지까지 내리지 않은 채 5분 넘게 기다린 뒤 내려 본다. 이미지 주소 하나는 복사해 `curl.exe`로 연다. 명령은 [infra/README.md](../infra/README.md) "stg에서 S3를 단독으로 켜 보기" 3단계 AC-2에 있다 | 아래쪽 이미지가 깨진 채 남지 않고 보인다. 복사한 주소는 5분 안에는 200, 지나면 403이다 |
| `mode=hybrid` 검색 | 8단계에서 `CS_AGENT_NOTE_HYBRID_ENABLED`를 켰을 때만 한다. 질문을 하나 보낸 뒤 ECS 로그를 본다 | `stage=retrieve mode=hybrid`. `hybrid_fallback`이면 실패. 켜지 않았으면 "미검증"으로 적는다. 이때 로그에는 `mode=` 없이 `stage=retrieve notes=…`가 나온다 |
| 10초 넘는 긴 답 | CS Agent에 긴 답이 나올 질문을 보내고 시간을 잰다 | 10초를 넘긴 답이 끊기지 않고 끝나며, 새로 고쳐도 남는다 |
| 긴 답 도중 배포 | **Re-run all jobs**로 배포한다(사람 승인). 제품 시험이 먼저 돌므로 바로 질문하지 않는다. 배포 로그에 `Registered …`가 나온 뒤부터 옛 태스크가 멈출 때까지 긴 답이 나올 질문을 이어서 보낸다 | 답이 저장되거나 만료 뒤 실패로 정리된다. backend가 PostgREST보다 먼저 끝나는지 로그 시각으로 본다 |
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

**사람 승인 뒤** 도구 창에서 실행한다. 동작과 한계는 [stg-rehearsal-tools.md](stg-rehearsal-tools.md)에 있다. stg에서 실행한 적은 없다.

```powershell
Invoke-StgRehearsal status           # "남은 시험 데이터: 없음"
Invoke-StgRehearsal check            # 미리 보기. DB에 요청을 보내지 않는다
Invoke-StgRehearsal check, --run     # "결과: 통과", 종료 코드 0
Invoke-StgRehearsal status           # "남은 시험 데이터: 없음"
```

- **실행하는 때:** 9단계에서 점검 모드를 푼 뒤에 한다. `CS_AGENT_DISABLED`가 켜져 있으면 실패한다. 00:00과 09:00 KST를 넘기지 않게 하고, 다른 도구 실행이나 배포, 태스크 교체 시험과 겹치지 않게 한다.

| 계약 | 도구가 출력하는 단계 | 통과 기준 |
|---|---|---|
| AI 비용 예약(`ai_reserve`) | AI 비용 예약 | 5건만 들어갈 한도에 8건을 보내면 5건만 예약되고 원장도 5행이다 |
| 퀴즈 세트 선점 | 퀴즈 세트 처음 만들기, 다시 만들기 | 하나만 만든다. 원장에는 시도마다 한 줄만 남는다 |
| 대화 턴 선점 | 대화 턴 선점(서로 다른 키, 같은 키, API) | 같은 대화에 동시에 보내면 하나만 진행된다. 없는 대화는 `MEG02`로 답한다 |
| 속도 제한(`rate_limit_hit`) | 속도 제한 | 동시에 보낸 요청 수와 센 수가 같다 |

- **AC-3에 적는 법:** 모든 단계가 `[통과]`일 때만 통과로 적는다. `[판정 못 함]`은 통과가 아니다. 통과해도 드문 위반까지 없다는 증명은 아니므로, 단계별 횟수와 겹친 횟수를 함께 남긴다.
- **중간에 끊겼을 때:** 출력에 `결과:` 줄이 없고 종료 코드가 0, 1, 2가 아니면 강제로 끝난 것이다. `status`로 확인하고 `Invoke-StgRehearsal clean, --run`으로 시험 데이터를 지운다.

## 11. 만료 대화 삭제 예약을 확인한다 (AC-5)

7단계에서 예약을 다시 켰고, 그 뒤 03:00 KST가 한 번 지나야 한다. 다음 날 아침에 본다.

```powershell
# [새 명령, 미검증] 읽기만 한다
$sql = "SELECT d.status, d.return_message, CAST(d.start_time AS text) FROM cron.job_run_details d JOIN cron.job j ON j.jobid = d.jobid WHERE j.jobname = 'agent-purge-expired-$e' ORDER BY d.start_time DESC LIMIT 5"
aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql $sql --query "records[].[[0].stringValue,[1].stringValue,[2].stringValue]" --output text
```

- **나와야 하는 결과:** 공개한 뒤의 실행이 `succeeded`다. `return_message`의 행 수가 지운 대화 수다. 2026-12-29 03:00 KST의 첫 실행처럼 이전 전 빈 표에서 성공한 기록은 증거로 쓰지 않는다.
- **멈출 조건:** `failed`이거나 새 실행 기록이 없다. `purge-on.sql`을 실행했는지 먼저 본다.
- 지울 대화가 없어 0행일 수도 있다. 이때는 예약이 돈 것만 확인됐다고 적는다.

## 12. ACU를 7일 잰다 (AC-7)

**7일 전체 평균이 0.75 ACU 이하이면 통과다.** 넘으면 멈추고 사람이 정한다. 비교할 기준값은 앱 DB가 없을 때 잰 0.501 ACU다. stg, prd, 노트 검색이 클러스터 하나를 함께 쓰므로 이 값은 **세 가지를 합친 값**이다.

**이 평균은 상시 용량만 판정한다.** 앱이 DB에 계속 연결해 두어도 용량이 최저값 근처에 머무는지를 본다. 부하의 영향은 드러나지 않는다. 1시간 내내 최댓값인 2 ACU를 써도 7일 평균은 `(2 - 0.5) / 168`, 약 0.009만 오른다. 이 기간에 prd 앱은 Aurora를 쓰지 않으므로 운영 전환 뒤의 용량도 보여 주지 않는다. 그래서 부하는 아래 "부하를 넣은 예상 평균"으로 따로 본다.

### 재는 순서

1. 9단계 다음 날 00:00 KST부터 7일을 꽉 채워 잰다. 이 기간에는 앱 DB를 Aurora에 둔 채로 둔다. ACU에 영향을 주는 다른 작업(복원 시험, 다시 옮기기)을 하지 않는다. 10단계의 동시성 시험과 태스크 교체 시험은 측정을 시작하기 전에 끝낸다. 측정 기간에 했다면 시각을 적어 두고, 부하 없는 평균을 계산할 때 그 시간을 뺀다.
2. 부하 양을 정한다. Vercel 운영 로그에서 **가장 바쁜 1시간**의 요청 수를 경로별로 센다. 로그 보관 기간이 짧을 수 있으므로 연습 전에 미리 센다. 도구의 기본 비율은 실제 사용량이 아니라 임시값이므로 그대로 쓰지 않는다.
3. 측정 기간에 같은 비율의 요청을 1시간 동안 보낸다(사람 승인 뒤, 도구 창). prd를 쓰지 않는 시간에 하고, 배포나 다른 도구 실행과 겹치지 않게 한다. AI 응답은 도구가 가짜로 바꾼다.
   ```powershell
   $mix = "notes=<수>,note=<수>,term=<수>,view=<수>,favorite=<수>,talk=<수>,ask=<수>"
   Invoke-StgRehearsal load, --requests, <1시간 요청 수>, --seconds, 3600, --mix, $mix          # 미리 보기. 동작별 횟수를 본다
   Invoke-StgRehearsal load, --run, --requests, <1시간 요청 수>, --seconds, 3600, --mix, $mix   # "결과: 통과", 종료 코드 0
   ```
   - `--mix`의 숫자는 요청 수가 아니라 **동작의 비율**이다. `ask` 하나는 요청 두 개(대화 만들기와 질문)를 보내므로 질문 수로 적는다.
   - 요청은 20,000개, 질문은 한 번에 600개까지다. 넘으면 종료 코드 2로 끝나고 보내지 않는다.
   - 출력의 "부하 시작"과 "부하 끝" 시각을 적는다. 새 용어를 만드는 AI 설명, 퀴즈, 운영자 화면은 이 부하에 들어가지 않는다.
   - 부하를 주지 못했으면 "하지 못함"으로 적는다. 이때는 상시 용량만 확인한 것이므로 AC-7을 통과로 적지 않는다.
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
    $time = ([datetimeoffset]$p.Timestamp).ToOffset([timespan]::FromHours(9))
    [pscustomobject]@{ Time = $time; Hour = $time.Hour; Average = $p.Average; Maximum = $p.Maximum }
  }
}
"점 $($rows.Count)개(7일이면 2016개), 전체 평균 $([math]::Round(($rows | Measure-Object Average -Average).Average, 3)) ACU"
$rows | Group-Object Hour | Sort-Object { [int]$_.Name } | ForEach-Object {
  [pscustomobject]@{ "시(KST)" = $_.Name; "평균" = [math]::Round(($_.Group | Measure-Object Average -Average).Average, 3); "최댓값" = ($_.Group | Measure-Object Maximum -Maximum).Maximum }
} | Format-Table
```

점이 2016개보다 적으면 빠진 시간을 적는다. 빠진 시간을 0으로 채우지 않는다.

### 부하를 넣은 예상 평균

> **제안(사람 결정 전).** 0.75 ACU 기준은 바꾸지 않는다. 이 예상값을 전환 판단에 쓸지, 쓴다면 같은 0.75와 비교할지는 사람이 정한다.

부하 1시간의 평균과 최댓값을 7일 평균과 함께 적고, 바쁜 시간이 매주 되풀이된다고 보고 계산한다.

`예상 평균 = 부하 없는 평균 + (부하 1시간 평균 - 부하 없는 평균) × 주당 바쁜 시간 / 168`

"주당 바쁜 시간"은 2번에서 본 운영 로그에서 가장 바쁜 1시간과 비슷한 시간이 일주일에 몇 번인지 세어 넣는다. 위 명령과 같은 창에서 실행한다.

```powershell
# [새 명령, 미검증] 도구가 출력한 "부하 시작"과 "부하 끝" 시각(KST)을 넣는다
$loadFrom = [datetimeoffset]"<yyyy-MM-ddTHH:mm:ss>+09:00"
$loadTo   = [datetimeoffset]"<yyyy-MM-ddTHH:mm:ss>+09:00"
$busy     = <주당 바쁜 시간>
$load = @($rows | Where-Object { $_.Time -ge $loadFrom -and $_.Time -lt $loadTo })
$idle = @($rows | Where-Object { $_.Time -lt $loadFrom -or $_.Time -ge $loadTo })
if (-not $load.Count) { throw "부하 시간의 점이 없다. 시각을 확인한다." }
$loadAvg = ($load | Measure-Object Average -Average).Average
$idleAvg = ($idle | Measure-Object Average -Average).Average
"부하 시간: 점 $($load.Count)개, 평균 $([math]::Round($loadAvg, 3)), 최댓값 $(($load | Measure-Object Maximum -Maximum).Maximum) ACU"
"부하 없는 평균 $([math]::Round($idleAvg, 3)), 예상 평균 $([math]::Round($idleAvg + ($loadAvg - $idleAvg) * $busy / 168, 3)) ACU"
```

- **부하 시간의 최댓값이 2 ACU에 닿으면** 클러스터 상한에 걸린 것이다. 실제로 필요한 용량은 더 클 수 있으므로 예상 평균만으로 판단하지 않고 사람에게 알린다.
- 부하가 끝난 뒤 용량이 천천히 내려오는 시간은 "부하 없는 평균"에 들어간다.
- 부하에 넣지 않은 동작(새 용어를 만드는 AI 설명, 퀴즈, 운영자 화면)은 예상 평균에도 없다.

### 함께 적을 것

| 값 | 어디서 보는가 |
|---|---|
| 단계별 걸린 시간, 앱을 쓰지 못한 시간 | 위 시간 기록 |
| DB 연결 수, CPU | CloudWatch `AWS/RDS`의 `DatabaseConnections`, `CPUUtilization` |
| I/O 건수 | CloudWatch `AWS/RDS`의 `VolumeReadIOPs`, `VolumeWriteIOPs` |
| 사람이 쓴 요청의 응답 시간 | CloudWatch `AWS/ApplicationELB`의 `TargetResponseTime`(stg 대상 그룹). 부하 도구의 요청은 로드밸런서를 지나지 않아 여기에 나오지 않는다 |
| 부하 때의 앱 처리 시간 | 부하 도구가 출력하는 동작별 중앙값과 95% 값. 로드밸런서, nginx, 로그인 확인이 빠진 시간이다 |
| PostgREST 메모리 | ECS 콘솔의 태스크 메모리 사용률 |
| 부하를 준 시각과 요청 수 | 직접 적는다. 노트 동기화를 손으로 돌렸으면 그 시각도 적는다 |

7일이 끝나면 전체 평균, 시간대별 최댓값, 부하 1시간의 평균과 최댓값, 예상 평균을 MEG-368에 남기고 사람이 전환을 진행할지 정한다.

## 중간에 멈췄을 때

연습을 중단하고 Supabase로 돌아갈 때 쓴다. 멈춘 단계의 줄을 찾아 **①부터 차례로** 한다. "13-2"는 13단계의 2번이라는 뜻이다. 1~12단계를 모두 마쳤으면 이 표 대신 13단계를 처음부터 한다.

**4단계를 시작했으면 언제나 `unfreeze.sql`(13-2)이 점검 모드 해제(13-4)보다 먼저다.** 거꾸로 하면 앱은 열리지만 Supabase에 쓰는 요청이 모두 실패한다.

| 멈춘 곳 | 할 일과 순서 | 13-3의 plan |
|---|---|---|
| 1단계에서 첫 번째 PR을 병합하기 전 | Vercel 변수와 `app_settings`의 `MAINTENANCE_MODE`를 지우고 적용한다. 점검 모드가 배포되지 않았으므로 PR은 병합하지 않는다 | 1단계 2번을 적용했으면 `1 to add, 0 to change, 1 to destroy`. 적용하기 전이면 변경 없음 |
| 1~3단계(첫 번째 PR 병합 뒤) | ① 13-3에서 `MAINTENANCE_MODE`만 지운다 ② 13-4 ③ 13-5 ④ 13-6 ⑤ 13-7 | `1 to add, 0 to change, 1 to destroy` |
| 4~7단계 | ① **13-2** ② 6단계에서 정리 예약을 껐으면 `purge-on.sql` ③ 13-3에서 `MAINTENANCE_MODE`만 지운다 ④ 13-4 ⑤ 13-5 ⑥ 13-6 ⑦ 13-7 | `1 to add, 0 to change, 1 to destroy`. PostgREST를 켠 적이 없어 유예 시간은 바뀌지 않는다 |
| 8단계, 또는 9단계 2번의 재실행을 시작하기 전 | ① App ops로 stg를 0개로 만들고 모두 `STOPPED`인지 본다 ② **13-2** ③ 13-3 ④ 13-4 ⑤ 13-5 ⑥ 13-6 ⑦ 13-7 | 8단계의 apply를 했으면 `1 to add, 1 to change, 1 to destroy`(유예 시간 180 → 60). 하지 않았으면 `1 to add, 0 to change, 1 to destroy` |
| 9단계 2번의 재실행을 시작한 뒤(배포가 실패했어도) | 13단계를 처음부터 차례로 한다. AWS에 쓴 기록은 버린다 | `1 to add, 1 to change, 1 to destroy` |

- **`Invoke-StgRehearsal status`는 9단계 2번의 재실행을 시작한 뒤에 멈췄을 때만 한다.** 앱이 Supabase를 쓰는 동안에는 도구가 종료 코드 2로 거부한다. 8단계에서는 시험 데이터를 만들지 않는다.
- **그날 지울 것:** 해시 파일(3단계), PC의 `data.dump`와 `source.txt`(4단계), `images-data.sql`과 비밀키(5단계), 버킷의 덤프(7단계의 명령). 덤프 버킷은 9단계 6번으로 정리한다.
- **Aurora에 옮긴 데이터:** 공개하기 전에 멈췄으면 사람이 승인한 뒤 `Invoke-DbJob empty-target, stg`, `Invoke-DbJob drop-import` 순서로 비울 수 있다. `load`만 하고 `move`를 하지 않았으면 `empty-target`이 `move가 넣은 기록이 없다`로 멈추므로 `drop-import`만 한다. 공개한 뒤에는 `empty-target`을 쓰지 않는다.
- **다시 연습하려면** "[처음부터 다시 연습하기](#처음부터-다시-연습하기)"로 간다. 가져온 계정은 어느 단계에서 멈췄든 풀에 남는다.

## 13. Supabase로 되돌린다 (AC-6)

**12단계가 끝난 뒤에 한다.** 되돌리면 앱이 Aurora를 쓰지 않아 ACU를 더 잴 수 없다. 그 전에 연습을 중단할 때는 위 "[중간에 멈췄을 때](#중간에-멈췄을-때)" 표에서 할 번호를 고른다. AWS에 쌓인 기록은 돌아가지 않는다. 남길 것이 있는지 먼저 정한다.

**시작하기 전에** 도구 창에서 `Invoke-StgRehearsal status`가 `남은 시험 데이터: 없음`인지 본다. 남았으면 `Invoke-StgRehearsal clean, --run`으로 지운다. 앱이 Supabase로 돌아가면 도구가 실행을 거부해 지울 수 없다. Supabase 프로젝트가 정지되지 않았는지도 본다.

1. **AWS의 쓰기를 멈춘다.** `app_settings.<env>`에 `MAINTENANCE_MODE = "1"`을 넣어 적용하고(plan은 `1 to add, 0 to change, 1 to destroy`) **Re-run all jobs**로 배포한다. `[503, 'maintenance']`를 확인하고, 옛 태스크가 없어진 뒤 5분 넘게 기다린다. 그다음 App ops로 stg를 0개로 만들고 모두 `STOPPED`인지 본다.
2. **Supabase의 권한과 예약을 되살린다**(사람만).
   ```powershell
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -v ON_ERROR_STOP=1 -f /db/supabase/unfreeze.sql'                    # t
   Invoke-Source 'psql "$SUPABASE_DB_URL" -X -qAt -c "select jobname, active from cron.job"'      # agent-purge-expired|t
   ```
3. **ECS 설정을 Supabase로 되돌린다.** `infra\app\terraform.tfvars`에서 `postgrest_image_tags`의 stg를 지우고, `AUTH_PROVIDER`와 `IMAGE_STORAGE`를 `supabase`로, 버킷 이름 두 개를 적어 둔 값으로 바꾸고, `MAINTENANCE_MODE`를 지운다. 8단계에서 `CS_AGENT_NOTE_HYBRID_ENABLED`를 넣었으면 함께 지운다. 명령은 1단계 2번과 같고, plan을 보고 승인받은 뒤 apply한다.
   - PostgREST를 켰으면 `1 to add, 1 to change, 1 to destroy`(유예 시간 180 → 60)여야 한다.
   - 켠 적이 없으면 `1 to add, 0 to change, 1 to destroy`여야 한다.
4. **Vercel의 `MAINTENANCE_MODE`를 지운다**(사람만).
5. **준비한 두 번째 PR을 `staging`에 병합한다**(사람만). Vercel과 ECS가 새로 배포된다. 로그에 `postgrest container: absent`가 있어야 한다.
6. **Vercel의 `staging` 브랜치 주소를 사람이 새 배포로 옮긴다.** 1단계 5번처럼 확인한다. 옮기지 않으면 그 주소는 점검 상태인 배포를 계속 가리킨다. 두 주소에서 콘솔 확인이 `[200, undefined]`인지 본 뒤 쓰기를 양쪽에서 확인한다.
   - Vercel 스테이징에서 로그인해 즐겨찾기를 하나 바꾸고, 새로 고쳐도 남는지 본다.
   - ECS stg에서 같은 계정으로 로그인해 다른 즐겨찾기를 하나 바꾸고, **Vercel 스테이징 화면에도 보이는지** 본다. 보여야 ECS도 Supabase에 쓰는 것이다.
7. `staging` 병합과 운영 릴리스를 다시 연다고 팀원에게 알린다(사람만).

- **나와야 하는 결과:** 6번에서 두 주소의 새 기록이 모두 Supabase에 저장된다.
- **멈출 조건:** `unfreeze.sql`이 `t`를 내지 않는다. 오류가 나면 모두 취소되고 적어 둔 권한은 남으므로, 원인을 고쳐 다시 실행한다. **권한을 되살리기 전에는 4번으로 가지 않는다.**
- **이미지:** Supabase DB도 쓰기를 막은 시점으로 돌아가므로 S3의 이미지를 Supabase로 복사하지 않는다. 복사하면 DB에 없는 파일이 생긴다.
- **주의:** AWS 설정이 든 태스크 정의 버전이 남는다. 이후 stg를 되돌릴 때는 `revision` 번호를 꼭 넣는다.

## 14. 정리한다

- [ ] 덤프 버킷과 읽기 역할이 없는지 본다(9단계에서 지웠다). 연습을 중간에 멈췄으면 파일을 먼저 지운 뒤 9단계 6번을 한다.
- [ ] 내 PC에 `data.dump`, `source.txt`, 해시 파일이 없는지 본다.
- [ ] `accounts.json`, `mapping.csv`, `mapping-env.txt`를 지운다. stg는 연습이 끝난 뒤, prd는 되돌리기 기간 2주가 끝난 뒤다. `initial-passwords.csv`는 전달한 직후 지운다.
- [ ] 시험용 용어가 남았는지 본다. 시험 도구가 넣은 행은 13단계를 시작하기 전에 확인했다.
- [ ] 동시 요청·부하 도구는 아직 빼지 않는다. 운영 전환이 끝난 뒤 [stg-rehearsal-tools.md](stg-rehearsal-tools.md) "도구 빼기"를 따른다.
- [ ] stg를 쓰지 않으면 App ops로 0개로 만든다.
- [ ] Aurora `cs_stg`에 남은 데이터와 stg 풀의 계정을 언제 지울지 사람이 정한다. 지우는 방법은 아래 "처음부터 다시 연습하기"에 있다. **풀의 계정을 지울 생각이면 그때까지 `accounts.json`을 남긴다.**
- [ ] 아래 표의 결과를 MEG-368에 옮긴다. 못 한 것은 이유와 함께 "미검증"으로 남긴다.

## 처음부터 다시 연습하기

> **한 번도 실행하지 않았다. stg에서만 한다.** AWS stg를 공개한 뒤에 쌓인 데이터와 옮긴 계정을 지우고, 되돌릴 수 없다. A와 B는 지울 것을 확인한 결과를 사람이 보고 **각각 승인한 뒤** 실행한다. 승인한 사람과 시각을 MEG-368에 남긴다.

13단계는 앱을 Supabase로 돌려놓을 뿐 Aurora, 사용자 풀, S3를 연습 전으로 되돌리지 않는다. 그대로 다시 시작하면 아래에서 막힌다.

| 남는 것 | 막히는 곳 | 비우는 방법 |
|---|---|---|
| `cs_stg`의 행과 `cs_import` | 6단계의 `move`가 `대상 표가 비어 있지 않다`로, `load`가 `이미 있다`로 멈춘다 | A. DB를 지우고 다시 만든다. `cs_import`도 이 DB 안에 있어 함께 지워진다 |
| stg 풀의 계정 | 옛 비밀번호가 남고, 목록에 없는 계정이 섞이면 3단계의 `verify`가 실패한다 | B. 계정만 지운다. 풀은 지우지 않는다 |
| S3에만 남은 이미지 | 5단계의 `verify`가 3으로 끝난다 | C. 사람이 찾아 지운다 |

**시작 조건**

1. 13단계나 "중간에 멈췄을 때"를 마쳤다. 두 주소의 콘솔 확인이 `[200, undefined]`이고, 마지막 배포 로그에 `postgrest container: absent`가 있다. **앱이 아직 Aurora를 쓰면 하지 않는다.**
2. AWS stg에 남길 기록이 없다고 사람이 확인했다.
3. "공통 준비"의 변수와 함수를 새로 넣었다. `$e`와 `$common`의 환경이 모두 `stg`다.

**A와 B의 블록은 `. {`부터 `}`까지 통째로 붙여 넣는다.** 한 줄씩 넣으면 확인에 실패해도 다음 줄이 실행될 수 있다.

**공개하기 전에 멈췄으면** A 대신 `empty-target`과 `drop-import`로 비울 수 있다("중간에 멈췄을 때"). B와 C는 똑같이 한다.

### A. `cs_stg`를 지우고 다시 만든다

1. 지워질 것을 확인한다(읽기만 한다).
   ```powershell
   . {
     # [새 명령, 미검증]
     if ($e -cne 'stg' -or $common.Environment -cne 'stg') { throw "stg에서만 한다." }
     Invoke-DbJob verify     # 지워질 표와 행 수
     $sql = "SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = 'cs_stg'), (SELECT count(*) FROM cron.job WHERE jobname = 'agent-purge-expired-stg' AND database = 'cs_stg')"
     aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql $sql --query "records[0][].longValue" --output text     # 접속 0, 예약 1
   }
   ```
   접속 수가 0이 아니면 기다렸다가 다시 본다. 앞에서 `cs_stg`를 조회한 Data API의 접속이 잠시 남을 수 있다. 계속 남으면 앱이나 DB 작업이 쓰고 있는 것이므로 지우지 않는다.
2. **행 수를 사람이 보고 승인한 뒤** 지운다. 접속을 강제로 끊는 `WITH (FORCE)`는 쓰지 않는다. 누가 쓰고 있으면 실패하는 편이 안전하다.
   ```powershell
   . {
     # [새 명령, 미검증] 되돌릴 수 없다
     if ($e -cne 'stg') { throw "stg에서만 한다." }
     . .\infra\nrag-db\nrag-target.ps1
     Assert-NragTarget -Owner $o -ClusterArn $cluster -MasterSecretArn $master -Region ap-northeast-2     # 우리 클러스터가 아니면 멈춘다
     aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql "DROP DATABASE cs_stg"
     if ($LASTEXITCODE) { throw "지우지 못했다. 다음으로 가지 않는다." }
   }
   ```
3. 빈 DB와 스키마를 만든다. **`00_roles.sql`은 실행하지 않는다.** 역할과 비밀번호는 클러스터에 있어 DB를 지워도 남고, 다시 실행하면 이미 있는 역할이라 오류로 멈춘다.
   ```powershell
   . {
     # [새 명령, 미검증] 파일과 함수는 기존 것이다. DB를 지운 뒤 실행한 적은 없다
     if ($e -cne 'stg' -or $common.Environment -cne 'stg') { throw "stg에서만 한다." }
     ./infra/nrag-db/apply.ps1 -File ../../db/migrations/cluster/01_database.sql @common     # 세 문장 모두 OK
     Invoke-DbJob migrate    # "완료: 이력 N개"
     Invoke-DbJob status     # "남음" 0개
     Invoke-DbJob verify     # 표 26개가 모두 0행
     ./infra/nrag-db/apply.ps1 -File ../../db/migrations/cluster/02_purge_schedule.sql @common     # database가 cs_stg, active가 true인 한 행
     aws rds-data execute-statement --region ap-northeast-2 --resource-arn $cluster --secret-arn $master --database postgres --sql "SELECT has_database_privilege('public', 'cs_stg', 'CONNECT')" --query "records[0][0].booleanValue"     # false
   }
   ```

- **멈출 조건:** 위 결과 가운데 하나라도 다르다. 오류별로 할 일은 [infra/README.md](../infra/README.md) "일회성 DB 작업"에 있다. 예약의 `active`가 `false`면 `purge-on.sql`로 켠다.
- 예약은 `postgres` DB에 있어 `cs_stg`를 지워도 남는다. 지운 뒤 다시 만들기 전에 03:00 KST가 되면 그날 실행만 실패한다. 그래서 1~3번을 이어서 한다.

### B. stg 사용자 풀의 계정을 지운다

풀 자체는 지우지 않는다. 삭제 보호가 걸려 있고, 새로 만들면 풀 ID가 바뀐다. Supabase Auth의 원본 계정에는 영향이 없다.

1. 지워질 계정을 확인한다(읽기만 한다). 개수만 나온다.
   ```powershell
   . {
     # [새 명령, 미검증]
     if ($e -cne 'stg') { throw "stg에서만 한다." }
     $pool = (terraform -chdir=infra\app-auth output -json user_pool_ids | ConvertFrom-Json).stg
     $name = aws cognito-idp describe-user-pool --region ap-northeast-2 --user-pool-id $pool --query UserPool.Name --output text
     if ($LASTEXITCODE -or $name -cne "$o-cs-app-stg") { throw "stg 사용자 풀이 아니다." }
     $users = @(aws cognito-idp list-users --region ap-northeast-2 --user-pool-id $pool --query "Users[].Username" --output json | ConvertFrom-Json)
     if ($LASTEXITCODE) { throw "계정을 읽지 못했다." }
     if (-not (Test-Path "$dir\accounts.json")) { throw "accounts.json이 없어 옮긴 계정인지 가릴 수 없다." }
     $known = @((Get-Content "$dir\accounts.json" -Raw -Encoding utf8 | ConvertFrom-Json).accounts.id)
     "계정 $($users.Count)개, 그중 옮긴 목록에 없는 계정 $(@($users | Where-Object { $_ -notin $known }).Count)개"
   }
   ```
   목록에 없는 계정은 연습 중에 운영자 화면에서 만든 것일 수 있다. 무엇인지 확인하기 전에는 지우지 않는다. `accounts.json`이 없으면 전부 지워도 되는지 사람이 풀을 직접 보고 정한다.
2. **개수를 사람이 보고 승인한 뒤** 같은 창에서 지운다.
   ```powershell
   . {
     # [새 명령, 미검증] 되돌릴 수 없다. 1번에서 읽은 계정만 지운다
     if ($e -cne 'stg' -or $name -cne "$o-cs-app-stg") { throw "stg에서만 한다." }
     foreach ($u in $users) {
       aws cognito-idp admin-delete-user --region ap-northeast-2 --user-pool-id $pool --username $u
       if ($LASTEXITCODE) { throw "계정 하나를 지우지 못했다. 1번부터 다시 한다." }
     }
     aws cognito-idp list-users --region ap-northeast-2 --user-pool-id $pool --query "length(Users)" --output json     # 0
   }
   ```
   목록에는 늦게 반영될 수 있다. 0이 아니면 몇 분 뒤 다시 센다.
3. 낡은 파일을 지운다. 계정을 다시 가져오면 새 ID가 달라지므로 옛 대응표를 쓸 수 없다.
   ```powershell
   . {
     if ($e -cne 'stg' -or $dir -notlike '*\.account-import\stg') { throw "stg에서만 한다." }
     Remove-Item "$dir\accounts.json", "$dir\mapping.csv", "$dir\mapping-env.txt", "$dir\initial-passwords.csv", "$dir\data.dump", "$dir\source.txt" -ErrorAction SilentlyContinue
   }
   ```

### C. S3에만 남은 이미지를 정리한다

5단계의 준비와 `verify`를 노트와 사전에 각각 다시 실행한다. "S3에만 n개"가 있으면 [infra/README.md](../infra/README.md) "이미지 S3 이전·대조"의 "어느 파일이 다른지 찾기"로 경로를 찾고, 이미지 관리자가 승인받은 뒤 S3에서 지운다. **지우기 전에 버킷 이름이 stg 것인지 본다.** `(terraform -chdir=infra\app-images output -json bucket_names | ConvertFrom-Json).stg`에 나온 두 이름 가운데 하나여야 한다. 경로는 이슈나 채팅에 옮기지 않는다. 지운 파일은 14일 동안 이전 버전으로 남는다.

### 다시 시작하기 전에

- [ ] `staging`에 병합할 PR 두 개를 새로 준비한다.
- [ ] 덤프 버킷을 다시 만든다. 순서와 예상 plan은 [infra/README.md](../infra/README.md) "덤프 버킷"의 "만들기"에 있고, 승인도 다시 받는다.
- [ ] "시작 전 조건"을 처음부터 다시 본 뒤 1단계로 간다. 덤프와 대응표는 모두 새로 만든다.

### 아직 없는 것

| 없는 것 | 지금 할 수 있는 것 | 제안 |
|---|---|---|
| `cs_stg`와 풀의 계정을 비우는 스크립트와 그 시험 | 위 명령을 한 단계씩 손으로 실행한다 | 후속 이슈: 확인, 승인, 삭제를 나누고 stg만 받는 도구를 만든다 |
| prd를 연 뒤 Supabase로 돌아갔다가 다시 전환하는 절차 | 없음. 위 명령을 prd로 바꿔 쓰지 않는다 | MEG-369에서 정한다. 그 전에 이 절차를 stg에서 한 번 실행해 본다 |

## 완료 조건과 확인 단계

모두 아직 미검증이다.

| 조건 | 확인하는 단계 | 시작 전에 남은 것 |
|---|---|---|
| AC-1 모든 표의 행 수·체크섬 일치, 옮기지 않은 표 목록 | 6, 7 | "지워진 계정의 옛 ID" 처리 결정 |
| AC-2 화면 8가지에서 옛 기록과 새 기록 | 10 | 없음 |
| AC-3 동시성 계약 네 가지 | 10 | 도구의 stg 배포 완료 |
| AC-4 앞선 이슈에서 남은 것 기록 | 8, 10 | 의미 검색을 켤지 결정. 결과가 실패여도 기록하면 된다 |
| AC-5 만료 대화 삭제 예약 성공 | 11 | 없음 |
| AC-6 되돌린 뒤 Supabase stg에 쓰기 | 13 | 두 번째 PR, Supabase 요금제 확인 |
| AC-7 ACU 평균·시간대별 최댓값·단계별 시간, 사람 결정 | 12 | 도구의 stg 배포 완료, 운영 로그에서 센 요청 수 |

| 앞선 이슈에서 확인하지 못한 것 | 이슈 | 확인하는 단계 |
|---|---|---|
| PostgREST가 죽을 때 태스크 교체 | MEG-364 | 10 |
| 태스크 밖에서 연결 차단 | MEG-364 | 10(인터넷에서만) |
| 실제 Aurora `verify-full` 접속 | MEG-364 | 8 |
| 노트 이미지가 S3에서 열리는지 | MEG-359 | 10 |
| AI 설명의 이미지 | MEG-359 | 10 |
| 화면을 열어 둔 채 만료된 주소를 새로 받는지 | MEG-359 | 10 |
| `mode=hybrid` 검색 | MEG-348 | 10 |
| 10초 넘는 긴 답 | MEG-348 | 10 |
| 계정을 가져올 때 메일이 가는지, 좁힌 로그 역할과 해시 가져오기가 되는지 | MEG-361 | 3 |
| 실제 Vercel과 ECS에서 점검 모드 켜고 끄기 | MEG-356 | 1, 9, 13 |
| 실제 덤프를 버킷에서 받아 `load` | MEG-370 | 6 |
| 동시 요청·부하 도구를 stg에서 실행 | MEG-371 | 8, 10, 12 |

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
| PostgREST 이미지 | stg 저장소에 있음 | 저장소에 아직 없다. 8단계 전에 올린다 |
| 덤프 버킷 | 있음. 9단계에서 지운다 | 따로 만들어야 한다. plan과 비용을 보고 승인받는다 |
| 동시 요청·부하 도구 | 8, 10, 12, 13단계에서 쓴다 | 쓰지 않는다. stg가 아니면 도구가 실행을 거부한다 |
| **8단계의 JWT 확인** | `Invoke-StgRehearsal status`로 `PGRST_JWT_SECRET`과 `DB_REST_JWT`의 짝을 확인한다 | **방법이 없다.** 점검 모드는 DB를 부르지 않고 `Successfully connected`는 DB 비밀번호만 확인한다. 이대로면 짝이 틀린 것을 되돌릴 수 없는 9단계 뒤에야 안다 |
| Aurora, 시크릿, 사용자 풀, 이미지 버킷 준비 | 있음 | 따로 준비한다. `cs_prd`의 DB와 역할, `migrate`, 정리 예약은 [infra/README.md](../infra/README.md) "일회성 DB 작업"에, prd 시크릿 값과 사용자 풀, 이미지 버킷은 "앱 기반"의 "prd를 더할 때"에 있다 |
| 되돌린 뒤 다시 전환하기 | "처음부터 다시 연습하기"(미검증) | **절차가 없다** |
| Supabase 정지 | 요금제를 시작 전에 확인한다 | 되돌리기 기간 2주에도 같은 위험이 있다. prd 프로젝트의 요금제도 확인하지 않았다 |

**MEG-369에서 정할 것: prd의 JWT를 9단계 전에 확인하는 방법.** 아래 둘 다 아직 없고, 쓰기는 하지 않는다.

| 선택지 | 확인할 수 있는 것 | 필요한 일 |
|---|---|---|
| 일회성 prd 태스크에서 PostgREST로 읽기 요청 한 번 보내기(추천) | 앱의 토큰으로 Aurora를 읽는 경로 전체 | 상태 코드만 출력하는 명령을 만들고 stg에서 먼저 시험한다 |
| 시크릿의 두 값으로 서명과 역할만 계산해 맞춰 보기 | 두 값의 짝과 역할 이름. PostgREST와 DB 권한은 확인하지 못한다 | 값을 출력하지 않는 스크립트를 만든다. 사람이 실행한다 |

## 관련 문서

- [infra/README.md](../infra/README.md): 명령의 원본, 오류별 할 일
- [db/README.md](../db/README.md): 데이터 이전 명령의 규칙
- [AWS 앱 배포](app-deploy.md): 배포, App ops, 되돌리기
- [Aurora 데이터가 손상됐을 때](aurora-restore.md): 시점 복구
- [배포 가이드](deployment-guide.md#전환용-점검-모드-meg-356): 점검 모드를 켜고 끄는 절차와 주의할 점
- [stg 동시 요청·부하 시험 도구](stg-rehearsal-tools.md): 10·12단계에서 쓰는 도구의 실행 방법과 한계

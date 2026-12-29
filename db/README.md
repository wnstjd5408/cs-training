# Aurora DB 스키마

**DB 구조를 바꾸는 PR은 `supabase/migrations/`와 `db/migrations/`를 함께 고친다.** 한쪽만 고치면 CI의 `Product backend SQL`이 실패한다. 이 규칙은 Aurora 이전의 마지막 연습 전까지 적용한다(MEG-327 결정 D4).

지금 운영하는 DB는 Supabase다. 이 폴더는 옮겨 갈 Aurora용 스키마이고 아직 원격 DB에 적용하지 않았다(MEG-355). 적용하는 도구도 여기에 있다(아래 "일회성 DB 작업").

## 스키마를 바꿀 때

1. 평소처럼 `supabase/migrations/`에 새 파일을 만든다.
2. 같은 변경을 `db/migrations/<같은 시각>_<이름>.sql`로 만든다. 다음 네 가지가 다르다.
   - `service_role` 대신 `cs_api_{{env}}`에 권한을 준다.
   - RLS를 켜지 않고 정책도 만들지 않는다.
   - `auth`·`storage` 스키마를 참조하지 않는다.
   - 새 표·시퀀스·함수의 `cs_api_{{env}}` 권한을 그 파일에 직접 적는다. 빠뜨리면 앱이 `permission denied`를 받는다. 백업 역할의 읽기 권한은 자동으로 붙는다.
3. 두 스키마에서 SQL 시험을 돌린다. 방법은 [로컬 백엔드 안내](../docs/backend-local-guide.md)의 "로컬 PostgreSQL로 SQL만 확인할 때"에 있다.

`{{env}}`는 `stg` 또는 `prd`로 바꾸는 자리다. 역할은 클러스터 전체가 공유하므로 이름에 환경을 넣는다.

## 비교 시험이 실패할 때

실패 메시지에 종류, 이름, 양쪽의 값이 나온다. 대부분은 한쪽 폴더에 빠진 변경을 더하면 된다.

일부러 다르게 둔 것이면 `schema-diff-allowlist.json`에 항목을 더한다.

| 필드 | 내용 |
|---|---|
| `kind`, `name` | 실패 메시지의 종류와 이름. `name`에만 `*`를 쓸 수 있다 |
| `old`, `new` | `supabase/migrations`와 `db/migrations`의 값을 그대로 적는다. 없는 쪽은 `null` |
| `reason` | 다르게 두는 이유. 비우면 실패한다 |

맞는 차이가 더는 없는 항목도 실패하므로 지운다.

**비교하는 것**

- `public` 스키마의 표, 열, 제약, 인덱스, 함수 본문, 트리거, 규칙, 확장 통계, 시퀀스, 뷰, 타입, RLS와 정책, 주석, 권한
- 설치된 확장
- 다른 스키마의 이름. 시험 준비가 만드는 `auth`는 뺀다

비교와 별도로 RLS가 Supabase 쪽의 모든 표에서 켜져 있고 Aurora 쪽의 모든 표에서 꺼져 있는지도 확인한다.

**비교하지 못하는 것.** 이런 변경은 PR에서 사람이 확인한다.

- 마이그레이션 안의 데이터 변경(`insert`·`update`), `storage` 버킷, `pg_cron` 예약
- `public` 밖 스키마 안의 객체
- 함수 소유자, `replica identity`, 열 저장 방식(`set storage`)
- 외래 키 트리거의 비활성화(`disable trigger all`). 직접 만든 트리거의 비활성화는 비교한다

## 파일과 실행 순서

환경마다 아래 순서로 한 번씩 실행한다. **원격 적용은 사람이 한다.** 명령은 [infra/README.md](../infra/README.md)의 "일회성 DB 작업"에 있다.

| 순서 | 파일 | 접속 DB | 실행 역할 | 도구 |
|---|---|---|---|---|
| 1 | `migrations/cluster/00_roles.sql` | `postgres` | 마스터 | `infra/nrag-db/apply.ps1` |
| 2 | `migrations/cluster/01_database.sql` | `postgres` | 마스터 | `infra/nrag-db/apply.ps1` |
| 3 | `migrations/*.sql`(이름순, 파일마다 트랜잭션 하나) | `cs_<env>` | `cs_owner_<env>` | 일회성 DB 작업 `migrate` |
| 4 | `migrations/cluster/02_purge_schedule.sql` | `postgres` | 마스터 | `infra/nrag-db/apply.ps1` |

- 2번의 `CREATE DATABASE`는 트랜잭션 안에서 실행할 수 없다. 문장마다 따로 보낸다.
- 4번은 클러스터 파라미터 `shared_preload_libraries`에 `pg_cron`이 있어야 한다. 없으면 오류로 멈춘다.
- LOGIN 역할의 비밀번호는 파일에 넣지 않고 `infra/nrag-db/set-password.ps1`로 설정한다.
- PostgREST가 새 구조를 읽게 하는 `NOTIFY pgrst`는 이 파일들에 없다. `migrate`가 파일마다 보낸다.

## 일회성 DB 작업 (MEG-363)

`Dockerfile`과 `job/db-job.sh`는 `psql` 17, `migrations/*.sql`, 덤프를 받는 AWS CLI를 담은 이미지를 만든다. 기본 명령은 아래 넷이고, Supabase 데이터를 옮기는 명령 셋은 "데이터 이전"에 있다.

| 명령 | 하는 일 | DB 역할 |
|---|---|---|
| `status`(기본) | 적용한 파일과 남은 파일을 보여 준다. 바꾸지 않는다 | `cs_owner_<env>` |
| `migrate` | 남은 파일을 이름순으로 적용한다 | `cs_owner_<env>` |
| `restore <파일>` | `/work`의 덤프를 비어 있는 표에 넣는다. 사용자 ID를 바꾸지 않으므로 Aurora에서 받은 덤프를 되돌릴 때만 쓴다 | `cs_owner_<env>` |
| `verify [파일]` | 표마다 행 수와 체크섬을 낸다. `/work`의 예전 출력이나 원본의 `checksums.sql` 출력과 비교할 수 있다 | `cs_backup_<env>` |

**`migrate`의 규칙**

- **이력:** 적용한 파일 이름과 sha256을 `db_job.schema_migrations`에 남긴다. 해시는 `{{env}}`를 바꾸기 전 원본 파일의 값이다.
- **변경 검사:** 적용한 파일의 내용이 바뀌었거나 이미지에 없으면 아무것도 적용하지 않고 멈춘다. 바꿀 내용은 새 파일로 만든다.
- **트랜잭션:** 파일 본문과 이력 한 줄이 트랜잭션 하나다. 실패한 파일은 흔적이 남지 않고, 앞서 성공한 파일은 그대로 있다. 고친 뒤 다시 실행하면 남은 파일부터 이어진다.
- **실패 안내:** 실패하면 새로 접속해 그 트랜잭션의 결과와 이력을 다시 묻는다. 취소를 확인했을 때만 "모두 취소됐다"고 알린다. 파일이 중간에 트랜잭션을 끝냈거나, `COMMIT` 무렵 연결이 끊겨 결과를 확인하지 못하면 "확정됐을 수 있다"고 알린다. 이때는 다시 실행하지 말고 [infra/README.md](../infra/README.md)의 "확정됐을 수 있다고 나올 때"를 따른다.
- **쓸 수 없는 것:** 아래가 있으면 시작하기 전에 멈춘다. 해석이 애매한 글은 뜻을 추측하지 않고 거부하므로, 문제없는 SQL이 걸리면 다르게 쓴다.
  - 문장 첫머리의 `BEGIN`·`COMMIT`·`END`·`ROLLBACK`·`ABORT`·`SAVEPOINT`·`RELEASE`·`START`·`PREPARE`·`COPY`. 함수 본문은 `BEGIN ATOMIC` 대신 달러 인용(`$$`)으로 쓴다.
  - psql 메타 명령(`\`)과 변수(`:이름`). 배열 범위는 `[a : b]`처럼 띄어 쓴다.
  - UTF-8 BOM, CR 줄바꿈, 중첩 주석, 줄을 넘겨 이은 문자열, `$`가 든 이름, `standard_conforming_strings`나 `client_encoding`이라는 글자, `SET NAMES`.
- **검사의 한계:** 이름을 이어 붙여 설정을 바꾸는 SQL(`set_config('standard_conforming' || '_strings', …)`)까지는 막지 않는다. 검사가 놓친 중간 `COMMIT`은 취소할 수 없다. 작업은 실패로 끝나고 "확정됐을 수 있다"고 알린다. 조회 결과 한 줄이 `COMMIT` 같은 명령 이름과 똑같을 때도 같은 안내가 나온다.
- **트랜잭션 안에서 실행할 수 없는 문장:** `CREATE DATABASE`나 `CREATE INDEX CONCURRENTLY`처럼 트랜잭션 안에서 실행할 수 없는 문장은 실행 중 오류(SQLSTATE 25001)로 멈추고 취소된다. 꼭 필요하면 `cluster/`에 두고 `apply.ps1`로 적용한다.

**로그:** 오류는 SQLSTATE와 줄 번호만 나온다. 원문에는 접속 주소나 행 내용이 섞일 수 있어 버린다. SQLSTATE의 뜻은 PostgreSQL 문서의 "PostgreSQL Error Codes"에서 찾는다.

**시험:** Docker가 필요하고 1분쯤 걸린다. CI에는 아직 연결하지 않았으므로 `db/job/`이나 `db/Dockerfile`을 고치면 직접 돌린다.

```powershell
python -X utf8 db/tests/test_db_job.py
```

시험은 세 묶음으로 나눠 컨테이너를 6개까지 띄운다. 메모리가 부족하면 `$env:DB_JOB_TEST_GROUPS = "1"`로 두 개만 띄운다.

## 데이터 이전 (MEG-365)

Supabase의 데이터를 사용자 ID를 바꿔 Aurora로 옮긴다. **실행 순서와 멈췄을 때 할 일은 [infra/README.md](../infra/README.md)의 "데이터 이전"에 있다.** 여기에는 규칙만 적는다.

| 파일이나 명령 | 하는 일 | 실행하는 곳 |
|---|---|---|
| `supabase/freeze.sql` | 앱 역할의 쓰기·시퀀스·함수 권한을 거두고 `pg_cron` 예약을 끈다. 읽기는 남긴다 | Supabase, `postgres` 역할 |
| `supabase/unfreeze.sql` | 위에서 거둔 권한과 끈 예약을 그대로 되살린다 | Supabase, `postgres` 역할 |
| `job/checksums.sql` | 표마다 행 수와 체크섬을 낸다. 읽기만 한다 | Supabase에서는 사람이 `psql`로, Aurora에서는 `verify`가 |
| `aurora/purge-off.sql`, `purge-on.sql` | 옮기고 대조하는 동안 Aurora의 대화 정리 예약을 끄고, 끝나면 켠다 | `infra/nrag-db/apply.ps1`, 마스터 |
| `load <덤프> <대응표>` | `/work`의 덤프와 `mapping.csv`를 임시 스키마 `cs_import`에 넣는다. 대응표의 환경을 먼저 확인한다 | 일회성 DB 작업, `cs_owner_<env>` |
| `move [N]` | `cs_import`의 데이터를 새 ID로 바꿔 `public`에 넣고 시퀀스를 맞춘다. 트랜잭션 하나다 | 일회성 DB 작업, `cs_owner_<env>` |
| `empty-target <env>` | `move`가 넣은 데이터를 비우고 시퀀스를 처음으로 돌린다. **공개하기 전에 다시 옮길 때만, 사람이 승인한 뒤 쓴다** | 일회성 DB 작업, `cs_owner_<env>` |
| `drop-import` | `cs_import`를 지운다. 다른 명령은 스스로 지우지 않는다 | 일회성 DB 작업, `cs_owner_<env>` |

**`move`가 `public`에 쓰기 전에 멈추는 경우**

- 대응표에 없는 사용자가 있거나, 대응표에만 있는 사용자가 있다. 대응표의 중복과 형식 오류는 그 전에 `load`가 거부한다.
- 대상 표에 이미 행이 있다.
- `ai_usage_ledger.idempotency_key`의 형식이 `backend/app/ai_ledger.py`의 다섯 형식과 다르거나, 앞부분이 그 행의 사용자와 다르다.
- 사용자 ID 열이 아닌 곳에 옛 ID가 있다. 모든 열을 글자로 바꿔 찾으며, 대문자로 적거나 하이픈을 뺀 것도 찾는다.
- 계정이 지워진 사용자의 옛 ID가 원장 키에 남아 있는데 `N`이 그 수와 다르다(기본 0).
- `load` 뒤에 표 구조가 바뀌었거나, 넣을 때 값을 바꿀 수 있는 트리거가 있거나, 표끼리 서로 참조해 순서를 정할 수 없다.

**`load`가 DB에 접속하기 전에 환경을 확인하는 방법**

- `import_accounts verify --mark`는 사용자 풀의 이름으로 환경을 확인하고, 대조가 일치할 때만 `mapping-env.txt`에 환경과 `mapping.csv`의 sha256을 적는다. `load`는 이 파일이 없거나, 환경이 `DB_ENV`와 다르거나, 해시가 다르면 멈춘다.
- 덤프와 `source.txt`에는 따로 표시하지 않는다. `move`는 덤프의 사용자와 대응표의 옛 ID가 양쪽 모두 빠짐없이 같아야 실행되고, `verify`는 옮긴 데이터를 `source.txt`와 비교한다. 그래서 대응표의 환경이 맞으면 두 파일도 같은 환경의 것이어야 통과한다.
- 막지 못하는 것: 계정 이전의 `export`에 다른 환경의 덤프를 넣은 경우. 그 덤프는 사람이 확인한다("계정 이전").

**`load`와 `verify <파일>`이 파일을 얻는 방법 (MEG-370)**

- `DUMP_BUCKET`이 있으면 필요한 파일만 그 버킷의 `<env>/`에서 `/work`로 받는다. `data.dump`, `mapping.csv`, `mapping-env.txt`, `source.txt`만 받고, 하나라도 받지 못하면 DB에 접속하기 전에 멈춘다. AWS CLI의 오류에는 버킷 이름이 들어갈 수 있어 고정 문구만 남긴다.
- 받은 파일마다 sha256의 앞 12자리를 낸다. 사람이 **지금 PC에 있는 파일**의 값과 비교한다. 올릴 때 적어 둔 값과 비교하면 다시 올리기를 잊은 것을 알 수 없다. 버킷에 옛 덤프와 옛 `source.txt`가 함께 남아 있으면 둘이 서로 맞아 `대조 일치`가 나오므로, 옛 파일은 이 값으로만 알 수 있다.
- `DUMP_BUCKET`이 없으면 `/work`에 이미 있는 파일을 쓴다. 로컬 시험이 이 방식이고 이름도 자유다. `restore`는 언제나 `/work`만 본다.
- AWS CLI의 버전을 올릴 때는 `Dockerfile`의 설명대로 PGP 서명을 확인하고 체크섬을 다시 계산한다.

**`empty-target`이 멈추는 경우**

- 적은 환경이 `DB_ENV`와 다르다. `cs_import`가 없다. `move`가 넣은 기록이 없다.
- 옮긴 표에 `move`의 트랜잭션이 넣지 않은 행이 하나라도 있다. `move`보다 먼저 시작해 나중에 쓴 트랜잭션의 행도 걸린다.
- 옮기지 않는 표에 `move`의 트랜잭션보다 나중에 생기거나 고쳐진 행이 있다. 로그인하면 `rate_limit_counters`에 행이 생긴다. 옮기기 전부터 있던 카운터는 막지 않는다.
- 다른 세션이 표에 쓰는 중이면 끝나기를 기다렸다가 위 조건을 확인한다.
- **알 수 없는 것:** 공개한 뒤 읽기만 했거나, 행을 지우기만 했거나, 카운터가 이미 지워진 경우. 이 검사만 믿지 않고 공개한 뒤에는 쓰지 않는다.
- 마이그레이션 이력(`db_job`), `rate_limit_counters`, `cs_import`의 덤프 사본은 지우지 않는다.

**알아 둘 것**

- **사용자 ID 열은 외래 키로 찾는다.** `profiles.user_id`와, 그 값을 직접 또는 다른 표를 거쳐 참조하는 열이다. 글자 안에 ID가 섞인 열은 `idempotency_key` 하나이고 `move.sql`이 따로 바꾼다.
- **열을 추가하면** `backend/tests/integration/test_data_move_columns_sql.py`가 CI에서 실패한다. 그 열에 사용자 ID가 들어갈 수 있는지 확인하고 목록에 더한다.
- **시퀀스**는 가장 큰 번호의 다음과 원본의 다음 번호 중 큰 쪽으로 맞춘다. 원본에서 지운 노트의 번호를 새 노트가 다시 쓰지 않는다.
- **옮기지 않는 표**는 `rate_limit_counters` 하나다. `move`와 `verify`가 이유와 함께 출력한다.
- **`cs_import`**는 앱 역할이 볼 수 없다. 대조와 백업에 쓰는 `cs_backup_<env>`만 읽는다. 이 스키마가 있는 동안 전체 덤프를 뜨면 옮긴 데이터가 두 번 들어간다.
- **체크섬**은 `psql`로만 뽑을 수 있다(`\gexec`). 열 순서, 행 순서, 정렬 규칙, 시간대·날짜·숫자 표시 설정이 달라도 같은 데이터면 같은 값이 나온다. ID는 대응표로 되돌려 계산하므로 `drop-import` 전에만 원본과 비교할 수 있다. MEG-365 전의 `verify`와는 계산 방식이 달라, 그때 저장한 출력과 비교하지 않고 새로 뽑는다.
- **`verify`는 시퀀스도 본다.** 다음 번호가 이미 있는 가장 큰 번호 이하이면 실패한다. 원본의 다음 번호와 같은지는 비교하지 않는다.
- **로그**에는 표·열 이름과 개수만 나온다.

**시험:** Docker가 필요하고 CI에는 연결하지 않았다. `db/job/`, `db/supabase/`, `db/aurora/`를 고치면 직접 돌린다. 합성 데이터(`tests/move_seed.sql`)만 쓴다.

```powershell
python -X utf8 db/tests/test_data_move.py   # 1분쯤, 컨테이너 2개(파일 가져오기 시험은 가짜 S3까지 3개)
python -X utf8 db/tests/test_freeze.py      # 30초 안쪽, 컨테이너 1개
```

`test_freeze.py`는 `pg_cron`을 흉내 낸다. 실제 `pg_cron`과 Supabase의 기본 권한으로 확인하려면 파일 머리말대로 로컬 Supabase 이미지를 지정한다.

## 역할

| 역할 | 로그인 | 할 수 있는 일 |
|---|---|---|
| `cs_owner_<env>` | 예 | DB와 모든 객체를 소유한다. 마이그레이션 적용에만 쓴다 |
| `cs_authenticator_<env>` | 예 | `cs_api_<env>`로 전환만 한다. PostgREST가 접속할 때 쓴다 |
| `cs_api_<env>` | 아니요 | 표 읽기·쓰기와 함수 실행. 구조 변경과 `TRUNCATE`는 못 한다 |
| `cs_backup_<env>` | 예 | 표와 시퀀스 읽기만 한다 |

각 역할은 다른 환경의 앱 DB에 접속할 수 없다. 공용 `postgres` DB의 접속 권한은 여기서 바꾸지 않는다.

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

`Dockerfile`과 `job/db-job.sh`는 `psql` 17과 `migrations/*.sql`을 담은 이미지를 만든다. 명령은 넷이다.

| 명령 | 하는 일 | DB 역할 |
|---|---|---|
| `status`(기본) | 적용한 파일과 남은 파일을 보여 준다. 바꾸지 않는다 | `cs_owner_<env>` |
| `migrate` | 남은 파일을 이름순으로 적용한다 | `cs_owner_<env>` |
| `restore <파일>` | `/work`의 덤프를 비어 있는 표에 넣는다 | `cs_owner_<env>` |
| `verify [파일]` | 표마다 행 수와 체크섬을 낸다. `/work`의 예전 출력과 비교할 수 있다 | `cs_backup_<env>` |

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

## 역할

| 역할 | 로그인 | 할 수 있는 일 |
|---|---|---|
| `cs_owner_<env>` | 예 | DB와 모든 객체를 소유한다. 마이그레이션 적용에만 쓴다 |
| `cs_authenticator_<env>` | 예 | `cs_api_<env>`로 전환만 한다. PostgREST가 접속할 때 쓴다 |
| `cs_api_<env>` | 아니요 | 표 읽기·쓰기와 함수 실행. 구조 변경과 `TRUNCATE`는 못 한다 |
| `cs_backup_<env>` | 예 | 표와 시퀀스 읽기만 한다 |

각 역할은 다른 환경의 앱 DB에 접속할 수 없다. 공용 `postgres` DB의 접속 권한은 여기서 바꾸지 않는다.

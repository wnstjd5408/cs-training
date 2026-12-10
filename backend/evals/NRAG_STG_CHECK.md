# NRAG STG 코사인 대조·지연 측정 (MEG-306)

노트 의미 검색 플래그를 스테이징에서 켜기 전에 두 가지를 한 번의 승인된 실행으로 잰다. 실행 위치와 기준은 2026-12-09 MEG-306에서 사람이 정했다.

| 측정 | 묻는 것 | 방법 |
| --- | --- | --- |
| 코사인 대조 | Aurora의 `1 - (embedding <=> q)`가 기준값 0.35를 고른 척도(`evals.note_retrieval._cosine`)와 같은가 | 질의 10개마다 운영 SQL에 `embedding::text` 열만 더한 진단 SQL로 상위 20행을 받는다. 저장 벡터와 질의 벡터로 로컬 코사인을 다시 계산해 Aurora 점수와 비교한다(200쌍) |
| 지연 | 질의 임베딩 + Data API 조회가 3초 예산 안에서 얼마나 걸리는가 | 운영 코드 경로(`app.agent_hybrid_search`: 호출마다 새 클라이언트, 연결 1초·읽기 2초·전체 3초, 재시도 없음)로 유휴 뒤 첫 호출 1회와 따뜻한 상태 50회(질의 10개 × 5바퀴)를 잰다 |

결과는 언제나 `MEASURED`·`NOT_JUDGED`다. 도구는 정한 기준을 충족했는지만 적고, 판정은 사람이 한다. HOLD 자료는 쓰지 않는다.

## 재지 않는 것

- **STS 호출.** 앱은 Vercel OIDC 토큰으로 역할을 맡는다. 로컬에는 그 토큰이 없다.
- **도쿄 → 서울 구간.** 앱은 도쿄 함수에서 서울로 부른다. 로컬 실행은 이 구간을 지나지 않는다.

- **앱 안의 다른 일.** 앱은 의미 검색을 스레드에서 돌리면서 Supabase 노트 읽기와 키워드 순위를 함께 한다.

반대로 유휴 뒤 첫 호출에는 이 프로세스가 boto3 클라이언트를 처음 만드는 시간이 들어간다. Aurora 유휴만의 영향은 아니다.

그래서 지연 결과는 서비스 쪽 지연의 하한이다. 통과 기준을 3,000 ms가 아니라 1,500 ms로 둔 이유다. 실제 경로는 스테이징에서 플래그를 켠 뒤 `stage=retrieve … ms=` 로그로 따로 확인한다(`docs/deployment-guide.md` "CS Agent 노트 의미 검색 플래그" 절).

## 실행 (backend에서 PowerShell)

```powershell
uv run python -m evals.nrag_stg_check plan --questions C:/private/nrag-stg/questions.jsonl
uv run python -m evals.nrag_stg_check run --questions C:/private/nrag-stg/questions.jsonl --approval C:/private/nrag-stg/approval-1.json --run-id NRAG-STG-CHECK-1 --output C:/private/nrag-stg/result-1.json --profile meg --idle-minutes 45
uv run pytest tests/test_eval_nrag_stg_check.py -q
```

- `plan`: 호출 수, 예약 토큰·비용, `identity_sha256`을 출력한다. **AWS를 부르지 않는다.** 이 출력으로 승인을 요청한다.
- `run`: **AWS를 부르는 유일한 명령이다.** 아래 승인 절차를 거친 뒤에만 돈다.
- 종료 코드: 끝까지 쟀으면 0, 멈췄거나 입력·파일 오류면 1, 인자 오류면 2. 오류는 고정 코드만 출력한다.
- 질문 파일, 승인 파일, 결과 파일은 Git 작업 폴더 밖에 둔다. 안에 있으면 거부한다. 결과 파일은 덮어쓰지 않는다.

`run`은 그 셸의 환경변수 `NRAG_CLUSTER_ARN`·`NRAG_SECRET_ARN`·`NRAG_DATABASE`·`NRAG_REGION`을 읽는다. 스테이징 값(`reader-stg` 시크릿, `nrag_stg`)을 넣는다. 값을 구하는 법은 `infra/README.md` "NRAG 앱·동기화 권한" 절에 있다. ARN에는 계정 ID가 들어 있으므로 저장소·이슈·PR에 적지 않는다.

## 질문 파일

한 줄에 객체 하나인 JSONL이다. 필드는 `id`와 `question` 둘뿐이다.

```json
{"id": "case-01", "question": "<질문 원문>"}
```

- 질문은 CSA-DEV에서만 고른다. `id` 오름차순으로 앞에서 10개를 쓴다(10개보다 적으면 거부).
- 질문은 임베딩 요청 본문으로만 나간다. 결과 파일과 출력에는 `id`와 질문의 SHA-256만 남는다.
- CSA-DEV 노트와 스테이징 노트는 다를 수 있다. 이 측정은 정답률이 아니라 척도와 지연만 본다.

## 승인 절차

1. `plan`으로 `identity_sha256`, 호출 수, `reserved_cost_usd`를 얻는다.
2. MEG-306 댓글로 `run_id`, 임베딩 호출 상한, Data API 호출 상한, 비용 상한을 적고 사람의 승인을 받는다.
3. 승인 파일을 저장소 밖에 만든다.

```json
{"format": "nrag-stg-check-approval-v1", "run_id": "NRAG-STG-CHECK-1", "identity_sha256": "<plan 값>",
 "max_embed_calls": 60, "max_data_api_calls": 80, "max_cost_usd": "0.01", "approved_by": "<승인자>",
 "approved_at": "<일시>", "approval_ref": "<MEG-306 댓글 링크>"}
```

4. 사람이 `aws sso login --profile meg`로 로그인하고, 그 Aurora 클러스터에 마지막 호출(동기화·다른 측정 포함)이 있은 뒤 30분 넘게 지났는지 확인한다. 지난 분을 `--idle-minutes`로 넘긴다. 도구는 이 값을 기록만 한다.
5. `run`을 실행하고 결과 파일의 호출 수·예약 토큰·추정 비용을 같은 MEG-306 댓글 스레드에 남긴다.

`run`이 지키는 것:

- 승인 파일의 `run_id`와 `identity_sha256`이 맞아야 한다. 질문, 모델 설정, SQL, 측정 구성, 단가 버전 중 하나라도 바뀌면 identity가 달라진다.
- 계획은 임베딩 51회, Data API 62회다. 상한은 임베딩 60회, Data API 80회, USD 0.01이고 승인 파일 값은 이보다 클 수 없다. 생성 모델은 부르지 않는다.
- 비용은 예약으로 센다. 입력의 UTF-8 바이트 수에 16을 더해 토큰 수로 본다. 다음 호출의 예약액을 더한 값이 상한을 넘으면 그 호출 전에 멈춘다.
- 승인 하나에 실행 하나다. 첫 호출 전에 결과 파일 옆에 `<run_id>.started`와 결과 파일을 만들고, 둘 중 하나라도 이미 있으면 돌지 않는다. 중간에 멈춰도 결과 파일에 그때까지의 호출 수와 오류 코드가 남는다. 다시 돌리려면 새 `run_id`와 새 승인이 필요하다. 표시 파일은 결과 폴더에 생기므로 한 승인의 결과는 한 폴더에만 쓴다.
- 스테이징만 잰다. `NRAG_DATABASE`가 `nrag_stg`가 아니면 한 번도 부르지 않고 끝낸다. 결과 파일에는 DB 이름만 남긴다.
- 자동 재시도가 없다. 권한 거부·리소스 없음·응답 모양 오류면 바로 멈춘다. 시간 초과, 스로틀링, 그 밖의 오류는 세고 이어 간다. 시간 초과가 아닌 실패가 따뜻한 회차에서 5건이 되면 멈춘다.
- Aurora에는 SELECT만 보낸다(질의 시크릿).

## 실행 순서와 호출 수

| 순서 | 하는 일 | 임베딩 | Data API |
| --- | --- | --- | --- |
| 1 | 유휴 뒤 첫 호출: 첫 질문을 임베딩하고 운영 SQL로 조회 | 1 | 1 |
| 2 | 인덱스 행 수 확인(`count(*)`). 0행이면 멈춘다 | 0 | 1 |
| 3 | 따뜻한 상태 50회: 질문 10개 × 5바퀴, 호출 사이 0.2초 | 50 | 50 |
| 4 | 진단 SQL: 질문마다 1회, 3번에서 얻은 질의 벡터를 다시 쓴다 | 0 | 10 |
| 합계 | | 51 | 62 |

행 수 확인을 첫 호출 뒤에 두는 이유는, 먼저 부르면 Aurora와 Data API가 데워져 "유휴 뒤 첫 호출"을 잴 수 없기 때문이다. 그래서 로컬 프로필에 Data API 권한이 없으면 임베딩 1회를 쓴 뒤에 멈춘다.

## 기준 (2026-12-09 사람 결정)

| 결과 파일 `criteria_met` | 충족 조건 |
| --- | --- |
| `warm_p95_within_limit` | 따뜻한 50회의 합계(임베딩 + 조회) p95 ≤ 1,500 ms |
| `warm_no_timeouts` | 따뜻한 50회에 시간 초과와 그 밖의 실패가 0건 |
| `cosine_within_tolerance` | 200쌍 모두 \|Aurora 점수 − 로컬 코사인\| ≤ 1e-4, 진단 결과의 순서가 운영 SQL 결과와 같음(점수 차 1e-6 이내 동점은 바뀌어도 됨), 건너뛴 질의 없음 |
| `after_idle_within_limit` | 유휴 뒤 첫 호출이 성공하고 합계 ≤ 2,500 ms. 넘으면 "유휴 뒤 첫 턴은 키워드로 대체된다"로 기록한다(턴 실패는 아니다) |

- 값이 `null`이면 그 측정까지 가지 못했다는 뜻이다.
- 코사인 차이가 1e-3을 넘는 쌍 수는 `cosine.over_fail`에 따로 있다. 1e-4와 1e-3 사이는 원인을 확인한 뒤 사람이 판정한다.
- 백분위는 최근접 순위 방식이다(50개의 p95 = 48번째로 작은 값). 실패한 회차는 백분위에서 빼고 건수로 센다.
- 한 회차의 합계가 3,000 ms를 넘으면 호출이 성공했어도 시간 초과로 센다(앱이 그때 결과를 버리기 때문이다).

## 결과 파일에 있는 것

- 호출 수, 예약 토큰, 추정 비용, 시작·종료 시각, 상태(`completed`·`stopped`·`aborted`)와 오류 코드
- 유휴 뒤 첫 호출과 회차별 `embed_ms`·`query_ms`·`total_ms`, p50·p95·최대, 3,000 ms 대비 여유(`margin_ms`)
- 질의별 행 수, 최대 점수 차이, 기준 초과 쌍 수, 순서 일치 여부, 0.35 이상 행 수
- 인덱스 행 수, `--idle-minutes`로 받은 값, 재지 않은 항목

질문 원문, 노트 원문, 벡터, ARN, 자격증명은 없다. 비용은 예약 기준 추정이며 AWS 청구 확정액이 아니다.

## 검증 상태

도구는 가짜 클라이언트를 쓴 단위 테스트(`tests/test_eval_nrag_stg_check.py`)로만 확인했다. 실제 AWS로 돌린 적은 아직 없다. 로컬 `meg` 프로필에 서울 Titan 호출, `rds-data:ExecuteStatement`, 스테이징 질의 시크릿 읽기 권한이 있는지도 첫 실행에서 확인된다.

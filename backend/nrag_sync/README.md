# 노트 동기화 작업 (MEG-306 ②)

공개 노트 문단의 임베딩을 서울 Aurora `public.nrag_chunk`와 맞춘다. 설계는 MEG-306 "Aurora 아키텍처 설계 v0.3" 3.2·3.3·4.2절이다. 앱(FastAPI)은 이 폴더를 import하지 않는다. 실행은 GitHub Actions `NRAG Sync`(`.github/workflows/nrag-sync.yml`)가 한다.

## 하는 일

1. 앱의 공개 노트 API를 로그인 없이 읽는다(E04 목록 → 노트마다 E05, 결정 A7). 비공개 노트는 API가 주지 않는다.
2. `app.agent_note_search.note_chunks`로 나눠 `(note_id, text_hash)` 목록을 만든다.
3. Data API(writer 시크릿)로 지금 행의 키를 읽는다.
4. 사라진 문단을 지우고, 없는 문단만 서울 Titan V2로 임베딩해 넣는다. 바뀌지 않은 문단은 다시 임베딩하지 않는다. 다시 실행해도 결과가 같다.
5. 개수만 담은 JSON 보고를 출력한다. 노트 원문·제목·ARN·AWS 오류 원문은 남기지 않는다.

## 검색기(③)·측정 도구와 맞춘 계약

| 항목 | 값 |
|---|---|
| `text_hash` | `note_chunks`가 만든 문단 원문(`NoteChunk.text`)의 SHA-256. UTF-8, 소문자 16진수 64자 |
| 임베딩 입력 | `제목\n절 이름\n\n문단 원문`(`title-section-text-v1`). 절이 없으면 절 이름 자리가 빈 줄이다 |
| `model_id` | `amazon.titan-embed-text-v2:0`, 1,024차원, `normalize: true`, 리전 `ap-northeast-2` |
| `chunk_rule` | `note-chunks-v1`(`app.agent_wiki_search.CHUNK_RULE_VERSION`) |
| 후보 노트 | 제목이 비지 않은 공개 노트(검색기 `_candidates`와 같은 규칙) |
| 벡터 전달 | TEXT(`[0.1,0.2,…]`)로 넘기고 SQL에서 `CAST(:embedding AS vector)` |

`tests/test_nrag_sync.py`가 해시·입력 형식·모델 설정이 측정 도구(`evals/note_retrieval.py`)와 같은지 본다.

**알아 둘 것**

- 키가 `(note_id, text_hash)`라서 노트 제목이나 절 이름만 바뀌면 다시 임베딩하지 않는다. 벡터는 옛 제목·절 이름으로 만든 것이 남는다. `chunk_index`·`revision`도 넣을 때 값이 남는다(진단용 열, 설계 3.2). 다시 만들려면 그 노트의 행을 지우고 동기화한다.
- 같은 노트 안에서 원문이 같은 문단은 처음 것 하나만 넣고 `duplicates`로 센다.
- `chunk_rule`이나 `model_id`가 지금 값과 다른 행은 낡은 것으로 본다(`stale`). 그 문단이 아직 있어야 하면 새 임베딩을 받은 뒤에 옛 행을 지우고 넣는다(`to_replace`). 임베딩이 실패하거나 호출 상한에 닿아도 옛 행이 남아 검색이 비지 않는다. 표에 열이 없는 설정(차원, 정규화, 입력 형식)을 바꾸면 이 판정에 걸리지 않으므로 `model_id`·`chunk_rule` 값도 함께 바꾼다.
- 한 번에 지금 행의 절반 넘게(그리고 20개 넘게) 지우려 하면 `delete_ratio_over_limit`로 멈춘다. 노트 API가 일부만 돌려줬을 때 인덱스를 비우지 않기 위한 장치다. plan 결과를 사람이 확인한 뒤 `--allow-large-delete`로 넘긴다.
- 공개 문단이 0개인데 표에 행이 있으면 행 수와 관계없이 `no_public_paragraphs`로 멈춘다. 노트 API 주소가 틀렸거나 빈 응답을 받은 경우다. 정말 비우려면 `--allow-large-delete`를 쓴다.
- Data API 호출은 일시 오류에 3회까지 다시 시도한다. 첫 시도가 성공했는데 응답만 잃으면 `inserted`·`deleted`가 실제보다 1 적게 나올 수 있다. 끝난 뒤 `plan`의 `to_add: 0`, `to_delete: 0`이 확인 기준이다. 임베딩 호출은 다시 시도하지 않는다.
- 있어야 할 문단이 아닌 행(`to_delete`)을 먼저 지우고, 넣기를 나중에 한다. 임베딩 하나를 받으면 바로 넣으므로 중간에 멈춰도 다음 실행이 이어서 한다.
- 임베딩을 부르기 전에 쓰지 않는 확인 문장 하나로 `CAST(:embedding AS vector)`가 1024차원으로 바뀌는지 본다. 안 되면 `db_preflight_invalid`나 AWS 오류 코드로 멈추고 임베딩 비용은 들지 않는다. `plan`도 같은 확인을 한다.
- 노트 하나를 읽을 때 404는 앱이 준 것(`error.code`가 `not_found`)만 "그 사이 비공개·삭제"로 본다. 그 밖의 404는 `note_http_404`로 멈춘다.
- 노트 목록이 1,000개 이상이면 `notes_list_too_long`으로 멈춘다. E04에 페이지가 없어 PostgREST 행 상한(1,000)에서 잘렸을 수 있기 때문이다.
- 워크플로의 apply는 다시 실행(Re-run)하면 멈춘다. 승인 하나에 실행 하나이므로 새 승인을 받아 새로 실행한다.
- 예약 실행과 수동 실행은 워크플로 파일이 기본 브랜치(`main`)에 올라간 뒤에만 쓸 수 있다. `staging`에만 있을 때는 Actions 화면에 나타나지 않는다.

## 모드

| 모드 | 부르는 것 | 하는 일 |
|---|---|---|
| `dry-run`(기본) | 공개 노트 API만 | 노트·문단·중복 개수와, 표가 비어 있을 때의 최대 임베딩 호출 수·예약 비용. AWS를 부르지 않는다 |
| `plan` | 노트 API, Data API 읽기 | 형 변환 확인과, 지금 행과 비교한 추가·교체·삭제 개수. 임베딩 호출과 쓰기는 없다 |
| `apply` | 노트 API, Data API, Titan | 지우고 임베딩해 넣는다. `--max-calls`(0~1000)와 `--run-id`가 필수다 |

종료 코드: 0 끝남, 1 실패, 2 설정 오류, 3 호출 상한에 닿아 일부만 함(`remaining`에 남은 개수).

```bash
cd backend
NRAG_NOTES_API_URL=http://localhost:8000 uv run python -m nrag_sync --mode dry-run
```

## 환경변수

| 이름 | 쓰는 모드 | 값 |
|---|---|---|
| `NRAG_NOTES_API_URL` | 전부 | 앱 주소(`scheme://host`). 경로는 코드가 `/api/notes`를 붙인다. 로컬 밖에서는 https만 받는다 |
| `NRAG_NOTES_BYPASS_TOKEN` | 전부(선택) | 스테이징 보호 우회 값. 있으면 노트 API 요청에 `x-vercel-protection-bypass`(Vercel)와 `x-staging-access`(AWS nginx, MEG-344) 헤더로 같은 값을 붙인다. 없으면 붙이지 않는다 |
| `NRAG_CLUSTER_ARN` | plan·apply | Aurora 클러스터 ARN |
| `NRAG_SECRET_ARN` | plan·apply | 그 환경의 **writer** 시크릿 ARN |
| `NRAG_DATABASE` | plan·apply | `nrag_stg` 또는 `nrag_prd` |
| `NRAG_REGION` | plan·apply | `ap-northeast-2`만 받는다(A1) |

GitHub Environment `nrag-sync-stg`·`nrag-sync-prd`에 넣는 방법은 `infra/README.md` "NRAG 앱·동기화 권한" 절에 있다(cs-training#258). ARN은 비밀값으로, 나머지는 변수로 넣는다.

### Vercel 배포 보호와 우회 토큰 (stg)

staging 앱 주소에는 Vercel 배포 보호가 걸려 있다. 로그인 없이 `/api/notes`를 부르면 401(또는 `vercel.com` 로그인으로 가는 302)이 오고, 동기화는 `notes_list_vercel_protection`으로 멈춘다(토큰을 보냈는데도 막히면 `notes_list_vercel_protection_token_rejected`). 운영 주소는 보호가 없다.

Vercel의 [Protection Bypass for Automation](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation) 값을 `x-vercel-protection-bypass` 헤더로 보내면 통과한다. 쿠키는 필요 없다.

사람이 할 일:

1. Vercel 프로젝트 **Settings → Deployment Protection → Protection Bypass for Automation**에서 값을 만든다.
2. GitHub Environment `nrag-sync-stg`의 **비밀값** `NRAG_NOTES_BYPASS_TOKEN`으로 넣는다. `nrag-sync-prd`에는 넣지 않는다.
3. `mode: dry-run`을 돌려 보고의 `notes_bypass: true`와 노트 개수를 본다.

알아 둘 것:

- 이 값은 프로젝트의 보호된 배포 전체를 여는 값이다. 변수가 아니라 비밀값으로만 둔다. 값을 지우거나 다시 만들면 동기화가 `notes_list_vercel_protection_token_rejected`로 멈춘다.
- Vercel은 값을 만들면 배포에 `VERCEL_AUTOMATION_BYPASS_SECRET` 시스템 환경변수로도 넣어 준다(Vercel 문서). 동기화는 이 환경변수를 쓰지 않고 GitHub 비밀값만 읽는다.
- AWS로 옮기면 staging은 nginx의 공용 비밀번호로 보호되고, nginx의 우회 값(`SITE_BYPASS_TOKEN`)을 `x-staging-access` 헤더로 보내야 통과한다. 동기화는 두 헤더를 함께 보내므로 코드는 그대로 두고, 전환할 때 이 비밀값만 nginx의 값으로 바꾼다(MEG-302 분할안 9번). nginx에 막히면 `notes_list_http_401`로 멈춘다.
- 동기화는 이 헤더를 `NRAG_NOTES_API_URL` 호스트로 가는 요청에만 붙이고, 리다이렉트를 따라가지 않는다. http 주소에는 붙이지 않는다(`notes_bypass_token_needs_https`). 값은 보고·오류에 나오지 않는다.
- 워크플로는 stg 실행에만 이 비밀값을 넘긴다. prd에 넣어도 쓰이지 않는다.
- 값의 글자가 영문·숫자·`_`·`-` 16~128자가 아니면 `notes_bypass_token_invalid`로 멈춘다.

## 실행과 승인 (사람)

임베딩 호출은 실행마다 사람 승인이 필요하다(거버넌스 8절). AI는 apply를 실행하지 않는다.

1. **Actions → NRAG Sync → Run workflow**에서 `mode: dry-run`으로 문단 수를 본다. AWS를 부르지 않는다.
2. `mode: plan`으로 추가·교체·삭제 개수(`to_add`·`to_replace`·`to_delete`)와 예약 비용(`reserved_cost_usd`)을 본다. `to_add`가 임베딩 호출 수다(`to_replace`는 그 안에 들어 있다). 이 단계가 통과하면 Data API의 벡터 형 변환도 확인된 것이다.
3. 승인 기록(run_id, 최대 호출 수, 비용 상한, 승인자·날짜)을 MEG-306에 남긴다.
4. `mode: apply`, `max_calls`, `run_id`를 넣어 실행한다. 보고의 `embedding_calls`·`input_tokens`·`inserted`·`deleted`를 기록한다. 실패하면 Re-run하지 않고 새 승인으로 새로 실행한다.
5. 다시 `plan`을 돌려 `to_add: 0`, `to_delete: 0`인지 본다.

**예약 실행:** 매일 03:30 KST다. 저장소 변수 `NRAG_SYNC_SCHEDULE`이 비어 있으면 아무 환경도 돌지 않는다. `stg`, `prd`, `stg,prd` 가운데 하나를 넣으면 그 환경만 돈다. 예약 실행 한 번의 호출 상한은 워크플로의 `SCHEDULE_MAX_CALLS`(100)이고, 넘으면 일부만 넣고 실패로 끝난다. 변수를 넣는 것이 하루 100회 이하 호출의 상시 승인이므로 사람이 정한다. 끄려면 변수를 비운다.

## 미검증 (STG 첫 실행에서 확인)

- Data API가 `CAST(:embedding AS vector)`와 문자열 매개변수(`text_hash` char(64))를 받는지. `plan`의 확인 문장이 먼저 알려 주지만, 그 문장(`vector_dims`) 자체도 실제 DB에서 돌려 보지 못했다
- 우회 토큰을 넣은 요청이 staging 공개 API에서 200 JSON을 받는지. 토큰 없이 401이 오는 것만 확인했다(2026-12-09). 헤더 방식은 Vercel 문서를 따랐다
- GitHub 러너 IP에서 공개 읽기 속도 제한(분당 120회)과 서명 URL 제한(분당 60회)에 닿는지. 요청 사이를 1.1초 띄운다
- Data API 호출 속도 제한과 첫 실행(약 685문단) 소요 시간

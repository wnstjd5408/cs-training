# NRAG-DEV 노트 검색 사전 측정 (MEG-306 1.5단계)

CS Agent 노트 검색에 의미 검색을 더할 가치가 있는지, Knowledge Base 인프라를 만들기 전에 잰다. 고정한 공개 노트 스냅숏에서 세 가지 순위를 나란히 비교한다.

| 줄 | 방식 |
| --- | --- |
| `keyword` | 지금 앱 검색 `note-keyword-v1`(`app.agent_note_search`). 앱 코드를 그대로 쓴다 |
| `semantic` | Titan Text Embeddings V2 벡터의 코사인 유사도. KB를 거치지 않는다 |
| `hybrid` | 두 줄의 상위 20을 RRF(k=60)로 합친 결과 |

결과는 언제나 `MEASURED`·`NOT_JUDGED`다. **수치가 좋다는 것이 KB 인프라로 가도 된다는 뜻은 아니다.** 판단 관문(기술 검토 3.1절)은 사람이 검사 분할로 판단한다. HOLD 자료는 쓰지 않는다.

## 실행 (backend에서 PowerShell)

```powershell
uv run python -m evals.note_retrieval validate --snapshot C:/private/nrag/snapshot.json --cases C:/private/nrag/cases.jsonl
uv run python -m evals.note_retrieval embed --snapshot C:/private/nrag/snapshot.json --cases C:/private/nrag/cases.jsonl --store C:/private/nrag/store --dry-run
uv run python -m evals.note_retrieval embed --snapshot C:/private/nrag/snapshot.json --cases C:/private/nrag/cases.jsonl --store C:/private/nrag/store --approval C:/private/nrag/approval-R1.json --run-id R1 --profile meg
uv run python -m evals.note_retrieval run --snapshot C:/private/nrag/snapshot.json --cases C:/private/nrag/cases.jsonl --store C:/private/nrag/store --output C:/private/nrag/result-R1.json --threshold 0.3 --threshold 0.4
uv run pytest tests/test_eval_note_retrieval.py -q
```

- `validate`: 형식과 스냅숏 대조만 한다. 검수 완료나 품질 판단이 아니다.
- `embed --dry-run`: 부를 횟수, 최악 비용, identity 해시를 출력한다. **AWS를 부르지 않는다.** 이 출력으로 승인을 요청한다.
- `embed`: **AWS를 부르는 유일한 명령이다.** 아래 승인 절차를 거친 뒤에만 돈다.
- `run`: 네트워크 없이 저장된 벡터로 잰다. `--threshold`(의미 점수 기준)를 여러 번 주면 기준값마다 결과를 낸다. 기준이 없으면 의미 검색은 관계없는 질문에도 문단을 돌려준다.
- 종료 코드: 성공 0, 자료·파일·호출 오류 1, 인자 오류 2. 오류는 행 번호와 고정 코드만 출력한다. 질문·노트 원문은 출력하지 않는다.
- 스냅숏·사례·벡터 저장소·결과는 Git 작업 폴더 밖에 둔다. `curated` 자료가 Git 안에 있거나 출력·저장소 경로가 Git 안이면 거부한다. 결과 파일은 덮어쓰지 않는다.

## 승인 절차 (거버넌스 8절, 8.1 예외 2026-11-30)

1. `embed --dry-run`으로 `identity_sha256`, `calls`, `reserved_cost_usd`를 얻는다. 기본이 아닌 질의 형식을 쓰는 회차(예: R2 `question-only-v1`)는 `embed --dry-run`, `embed`, `run`에 같은 `--query-format`을 준다. dry-run 출력의 `query_format`으로 확인한다.
2. MEG-306 댓글로 `run_id`, 최대 호출 수, 비용 상한을 적고 사람의 승인을 받는다.
3. 승인 파일을 저장소 밖에 만든다.

```json
{"format": "nrag-embed-approval-v1", "run_id": "R1", "identity_sha256": "<dry-run 값>", "store": "C:/private/nrag/store",
 "max_calls": 1000, "max_cost_usd": "0.05", "approved_by": "<승인자>", "approved_at": "<일시>",
 "approval_ref": "<MEG-306 댓글 링크>"}
```

4. `embed`를 실행한 뒤, 실행 기록 `store/runs/<run_id>.json`의 호출 수·토큰·추정 비용을 같은 MEG-306 댓글 스레드에 남긴다.

`embed`가 지키는 것:

- 승인 파일의 `run_id`와 `identity_sha256`이 맞아야 한다. 스냅숏·사례·모델 설정·단가 버전 중 하나라도 바뀌면 identity가 달라져 이전 승인으로 돌지 않는다.
- 회당 상한은 호출 1,000회, USD 0.05다. 승인 파일 값은 이보다 클 수 없다.
- 부르기 전에 최악 비용을 예약한다. 입력의 UTF-8 바이트 수에 입력마다 16토큰을 더해 토큰 수로 본다(토크나이저 추정이 아니라 넉넉한 예약이다). 예약액이 승인 상한을 넘으면 한 번도 부르지 않는다. 실행 중에도 "지금까지 쓴 금액 + 다음 입력 예약액"이 상한을 넘으면 그 호출 전에 멈춘다.
- 한 저장소에서는 한 번에 하나만 돈다(`store/.embed.lock`). 프로세스가 강제로 끝나 잠금이 남으면, 실행 기록을 확인한 뒤 사람이 지운다.
- 자동 재시도가 없다(botocore `total_max_attempts` 1). 첫 오류에서 멈추고 오류 코드만 남긴다.
- 초당 5건 이하로 보낸다.
- 승인은 `store`에 적은 저장소 하나에만 쓸 수 있다. 같은 `run_id`는 그 저장소에서 한 번만 쓸 수 있다(`runs/<run_id>.started`). 중간에 멈춘 실행은 사람이 확인한 뒤 새 `run_id`와 새 승인으로 다시 돌린다. 이미 저장된 벡터는 다시 부르지 않는다.
- 실행 기록(`runs/<run_id>.json`)은 중간에 멈추거나 예외로 끝나도 남긴다(`status`: completed / stopped / aborted). 사용량을 모르는 호출은 예약액으로 계산한다.
- 비용은 응답의 `inputTextTokenCount`와 단가 버전으로 계산한 추정이며 AWS 청구 확정액이 아니다.

## 임베딩 설정

| 항목 | 값 |
| --- | --- |
| 모델 | `amazon.titan-embed-text-v2:0`, 리전 `ap-northeast-2`(서울) |
| 요청 본문 | `{"inputText", "dimensions": 1024, "normalize": true}`. 필드 이름은 AWS 문서 "Amazon Titan Embeddings" 요청 형식(2026-11-30 확인) |
| 문단 입력 | `제목\n절 이름\n\n문단 원문`(PRD 5.2, KB 파일 본문과 같은 모양) |
| 질의 입력 | 기본 `question-topic-v1`: `질문\n주제 이름`(PRD 5.4). `--query-format question-only-v1`이면 의미 검색 질의에 질문만 쓴다(기술 검토 T6 ①). `--query-format question-alias-v1`이면 아래 "별칭 확장 실험"처럼 넓힌 질문을 쓴다. 키워드 검색은 형식과 관계없이 주제를 문맥으로 쓴다. 형식은 identity에 들어가 승인과 묶인다. 선택 문맥은 어느 형식에도 넣지 않는다 |
| 단가 | 서울 USD 0.0000246/1K 입력 토큰(MEG-306 Price List API 조회, 2026-11-27). 바뀌면 `PRICE_VERSION`을 올린다 |
| 캐시 | `store/vectors.jsonl`. 키는 모델 설정과 입력 글의 SHA-256이다. 입력 글은 저장하지 않는다 |

## 별칭 확장 실험 (`question-alias-v1`, MEG-306 후보 A′, 2026-12-16)

노트는 용어를 `문맥 교환(Context Switch)`처럼 한글과 영문으로 함께 적는 일이 많다. 이 실험은 그런 병기에서 별칭 쌍을 뽑고, 질문이 한쪽 표기만 쓰면 다른 표기를 덧붙여 검색한다. 측정 도구에서만 쓰는 실험이고 앱 검색은 바꾸지 않는다.

```powershell
uv run python -m evals.note_aliases extract --snapshot C:/private/nrag/snapshot.json --output C:/private/nrag-qx/aliases-draft.json
uv run python -m evals.note_aliases check --aliases C:/private/nrag-qx/aliases-reviewed.json
uv run python -m evals.note_retrieval embed --snapshot ... --cases ... --store ... --dry-run --query-format question-alias-v1 --aliases C:/private/nrag-qx/aliases-reviewed.json
```

- **추출(`extract`)**: 스냅숏 노트 본문에서 `한글(English)`·`English(한글)` 병기를 뽑아 초안(`review_status: draft`)을 쓴다. 규칙 이름은 `paren-ko-en-v5`다. **질문은 보지 않는다.** 그래야 별칭이 측정 사례에 맞춰지지 않는다.
  - 괄호 바로 앞(또는 괄호 안)의 3낱말까지만 용어로 본다. 앞 문장이 길어도 쌍을 잃지 않는다.
  - 낱말 안의 `/`·`-`·`.`·`+`·`#`·`_`는 용어의 일부다(`TCP/IP 모델`, `3-Way Handshake`, `TIME_WAIT`). 낱말은 글자나 숫자로 끝나야 한다(`비싸다.`는 앞 문장의 끝이다).
  - 한글 쪽은 조사(은·는·을·를·에·에서·에게·으로·와·및·이란·라는)로 끝나는 마지막 낱말 뒤부터 용어로 본다(`운영체제는 문맥 교환` → `문맥 교환`, `분산된 환경에서 확장성` → `확장성`). 이·가·의·도·로·과·한·할·만은 명사가 흔히 끝나는 글자이고(`속도 제한`, `권한 부여`), 뜻을 뒤집는 `없는`과 `된`은 용어의 일부라(`상태 없는 프로토콜`, `정렬된 배열`) 떼지 않는다. 하는·되는·있는 같은 꾸밈말은 노트에서 대개 앞말이라(`관리하는 커널 공간`) 떼며, 그런 꾸밈말이 든 용어(`공유하는 메모리`)는 검수에서 고친다.
  - 한글 쪽에 영문 쪽 첫 낱말이 있으면 거기서 시작한다(`목적지 IP 주소(IP Address)` → `IP 주소`). 영문 쪽 앞의 불용어(the, using 등)와 목록 번호(`1.`)도 뗀다. `3-Way`·`2PC`처럼 숫자로 시작하는 용어는 남긴다.
  - 코드 블록(Mermaid 포함)은 보지 않는다. 코드 위치는 앱의 `glossary_spans.fenced_mask`·`code_mask`로 정한다(목록·인용 안의 블록, 닫히지 않은 블록, 긴 백틱 묶음). 노트는 용어를 강조하려고 인라인 코드를 쓰므로 인라인 코드는 산문으로 읽되, 소문자나 점·밑줄이 든 이름 바로 뒤의 `(`(`print(사용자)`)는 코드로 보고 건너뛴다. 인라인 코드의 백틱은 용어의 시작과 끝이라 그 너머까지 읽지 않는다. 괄호에 맞닿은 백틱(`` `캐시`(Cache) ``, `` 캐시(`Cache`) ``)은 강조로만 본다.
  - 강조 기호(`*`, `~~`, 낱말 가장자리의 `_`), 링크 괄호, 줄바꿈 없는 공백은 낱말 경계로 본다. 링크 주소(`[글](주소)`)는 괄호 속 용어로 보지 않는다. 붙은 목록 번호(`1.캐시`)는 뗀다.
  - 한 글자 한글(`(즉, …)`), 파일 이름(`.sys` 등), 수치(`100ms`, `4KB`, `10 Gbps`, `60fps`, `10MB/s`), 영문 글자 2개 미만은 뺀다. 대소문자·띄어쓰기·영문 `-`/`_`만 다른 쌍은 하나로 센다.
  - 남는 잘못(`필요한 문맥 교환` 같은 앞말, `데이터베이스(MySQL, Redis)` 같은 예시 목록, 뜻이 다른 쌍)은 검수에서 거른다. 추출 규칙이 바뀌면 이전 규칙의 파일은 `aliases: old_extract_rule`로 거부되므로 다시 뽑고 다시 검수한다.
- **검수**: 초안 그대로는 쓸 수 없다. 사람이 고르면 `approved`, AI가 고르고 사람이 표본만 확인하면 `ai_reviewed`로 바꾸고 `reviewer`를 적는다. 검수는 쌍만 보고 질문은 보지 않는다.
- **별칭 파일 `nrag-aliases-v1`**: `{"format", "provenance", "extract_rule", "source_snapshot_sha256", "review_status", "reviewer", "pairs": [{"ko", "en"}]}`. 한글 쪽에는 한글 2글자 이상이, 영문 쪽에는 영문이 있어야 하고 앞뒤 공백·중복 쌍·깨진 유니코드는 실패한다.
  - `source_snapshot_sha256`은 `extract`가 적는 원본 스냅숏 해시다. 실행에 쓰는 스냅숏과 다르면 `aliases: snapshot_mismatch`로 멈춘다.
  - 실제 노트에서 뽑은 파일(`curated`)은 Git 작업 폴더 밖에 둔다. `embed`·`run`·`check`가 모두 확인하고, `extract`는 작업 폴더 안의 `curated` 스냅숏을 거부한다. 스냅숏이 `curated`면 별칭 파일도 `curated`여야 한다(`aliases: provenance_mismatch`).
- **확장 규칙 `direct-partner-v2`**: 쌍의 한쪽만 질문에 있으면 다른 쪽을 `질문\n표기1, 표기2`로 덧붙인다. 주제 이름은 붙이지 않는다(`question-only-v1`과 같은 바탕).
  - 직접 짝지어진 표기만 덧붙이고 이어서 퍼뜨리지 않는다(IP=인터넷 프로토콜과 IP=지식재산이 있어도 인터넷 프로토콜 질문에는 IP만 붙는다).
  - 질문이 한 낱말을 그 짝과 함께 이미 밝히면 그 낱말로는 넓히지 않는다(`인터넷 프로토콜(IP)이란?`에 지식재산이 붙지 않는다). 그래서 `시스템 콜(System Call)`에 `시스템 호출`도 붙지 않는다. 비교 기준은 쌍 중복 판정과 같다.
  - 한글 표기: 낱말 시작에서 찾고, 뒤에는 조사·어미가 3개까지만 올 수 있다(`인증을`·`인증인가요`·`인증하려면`·`서버마다`·`서버들에서는`은 맞고, `인증서`·`서버리스`·`포트폴리오`·`리포트`는 아니다). 조사·어미 목록에 없는 말투는 놓친다. `인`이 어미로 들어 있어 `로그` 같은 짧은 용어는 `로그인`에도 맞는다. 띄어쓰기는 어느 쪽이든 무시한다(`문맥교환` = `문맥 교환`).
  - 영문 표기: 대소문자를 무시하고 낱말 단위로만 찾는다(SHIP 속 IP, c++ 속 C는 아니다). 낱말 사이의 공백·`-`·`_`는 같다(`context-switch`). 전각 문자는 NFKC로 맞춘다.
- **두 줄 모두 확장**: 의미 검색 질의와 키워드 검색 질문이 모두 넓힌 질문을 쓴다. 키워드 줄의 `search_notes` 대조도 넓힌 질문으로 한다. 이 대조는 순위 복제본의 차이만 잡으며, 확장이 옳다는 근거는 아니다.
- **identity**: 별칭 쌍 전체의 해시(`aliases.aliases_sha256`), 검수 상태, 원본 스냅숏 해시, 추출기가 이 스냅숏에서 뽑은 쌍 수(`extracted_pairs`), 손으로 쓴 쌍 수(`manual_pairs`: 추출기가 만들지 않은 쌍, 검수에서 고친 쌍 포함)가 identity에 들어간다. dry-run이 이 값을 보여 주므로 승인자는 손으로 쓴 쌍이 몇 개인지 본다. 다른 형식의 identity는 바뀌지 않는다(R1·R2 승인 해시 유지).
- **결과**: 사례마다 덧붙인 표기 개수(`alias_terms_added`)와 그중 앱 키워드 낱말로 실제 남은 수(`keyword_words_added`)를 남긴다. 앱 키워드 추출은 `I/O`, `C` 같은 낱말을 버리므로 표기를 덧붙여도 키워드 줄은 그대로일 수 있다. 0이면 `question-only-v1`과 똑같이 검색한 사례다. 별칭·질문 원문은 남기지 않는다.

## 스냅숏 `nrag-snapshot-v1`

`{"format": "nrag-snapshot-v1", "provenance": "synthetic"|"curated", "notes": [행...]}`. 행은 `SupabaseClient.list_published_note_bodies` 응답과 같은 모양이다: `id`, `revision`, `title`, `body_markdown`. 공개 노트(`is_published = true`)만 넣는다. 문단은 앱과 같은 `note_chunks`(`note-chunks-v1`)로 나누고, 제목이 빈 노트는 앱처럼 뺀다.

## 사례 `nrag-dev-v1` (JSONL)

줄마다 객체 하나. 모든 필드가 필수이고 알 수 없는 필드·중복 키·NaN은 실패한다.

| 필드 | 형식/의미 |
| --- | --- |
| case_id | 고유 ID. 영문/숫자로 시작, 이후 영문/숫자/._-, 최대 100자 |
| provenance | synthetic / curated |
| author, reviewer, review_status | 작성자, 검수자, draft / approved / ai_reviewed. approved·ai_reviewed는 reviewer 필수. ai_reviewed(독립 AI 검수, 기술 검토 2.2절 예외)는 tune 분할에만 쓸 수 있다. 관문은 사람이 approved한 check 분할로만 판단하고, 점수 기준은 tune 분할의 approved·ai_reviewed 사례로 고른다. 도구는 이 규칙을 강제하지 않으므로 결과의 `review_status_by_split`에서 check 분할이 모두 approved인지 확인한다 |
| text | 질문(최대 1,000자) |
| topic_label | 대화 주제(빈 문자열 가능). 키워드 검색의 문맥 낱말과 의미 검색 질의에 쓴다 |
| type | A 바꿔 말한 질문 / B 다른 노트에 답 / C 같은 노트 다른 절 / D 정확한 용어 / E 한영 혼용 / F 근거가 없어야 하는 질문 / prototype(DEV 07·17·05·09 원형) |
| split | tune(점수 기준 고르기) / check(관문 판단) |
| gold | 정답 문단 `[{"note_id", "section", "text_sha256"}]`. 해시는 `note_chunks`로 나눈 문단 원문의 SHA-256. F는 빈 목록, 나머지는 하나 이상 |
| origin_ref | prototype이면 원 사례 표시(예: CSA-DEV 턴 번호), 나머지는 null |

정답 문단 기준: 그 문단만 읽어도 질문의 핵심 답(정의나 조건 한 문장)을 말할 수 있어야 한다. 낱말만 겹치는 문단은 정답이 아니다. 노트 본문이 바뀌면 해시가 달라지므로 사례를 다시 검수한다.

## 지표 (k = 5)

| 지표 | 분모 | 판정 |
| --- | --- | --- |
| `recall_at_5` | F가 아닌 사례 | 정답 문단이 하나라도 상위 5 안에 있다 |
| `mrr_at_5` | F가 아닌 사례 | 첫 정답 문단 순위의 역수 평균. 상위 5 밖이면 0 |
| `f_zero_returned` | F 사례 | 결과가 0개다 |
| `recall_at_5_by_type` | 유형마다 | 위 Recall을 유형별로 |
| `prototype_ranks` | prototype 사례 | 사례별 첫 정답 순위(없으면 null) |

모든 비율은 분자·분모를 함께 낸다. 지표는 전체(`all`), `tune`, `check`로 따로 낸다. 작은 개발 셋의 결과로 목표 달성을 말하지 않는다.

`keyword` 줄은 앱의 `search_notes`와 같은 점수 함수로 상위 20까지 만들고, 상위 5가 `search_notes` 결과와 같은지 매번 확인한다. 다르면 `run: keyword_ranking_drift`로 멈춘다(앱 검색이 바뀌었다는 뜻이다).

## 결과 `nrag-retrieval-eval-v1`

- `identity`: 모델에 보내는 입력 전체의 해시(`inputs_sha256`), 스냅숏(노트 수, 문단 수, 해시), 사례 셋(개수, 해시, 유형·분할·검수 상태 개수), 임베딩 설정, `chunk_rule_version`, 키워드 검색 버전, k, RRF k, 후보 수, 문맥 가중치, 사용한 벡터 값의 해시.
- `results`: 점수 기준값마다 지표(`all`·`tune`·`check` × 세 줄)와 사례별 상위 5(순위, note_id, 원문 해시). 의미 줄은 점수도 남긴다.
- 질문·노트 원문·절 이름은 넣지 않는다.

# stg 동시 요청·부하 시험 도구

**stg에서만, 사람이 승인한 뒤 실행한다.** 도구는 `backend/scripts/stg_rehearsal.py`다. 앱과 같은 구성(FastAPI, PostgREST, Aurora)에서 두 가지를 확인한다.

- `check`: 동시에 들어온 요청이 약속한 대로 처리되는가 (MEG-327 설계 3.4절의 네 가지)
- `load`: 가짜 AI 응답으로 부하를 줄 때 Aurora 용량(ACU)이 얼마나 오르는가

## 실행하기 전에

1. 이 도구가 들어간 이미지가 stg에 배포돼 있어야 한다.
2. stg 앱의 DB가 Aurora여야 한다. Supabase를 쓰고 있으면 도구가 실행을 거부한다.
3. **한 번에 하나만 실행한다.** `check`, `load`, `clean`이 서로 겹치면 안 된다. 시험 사용자가 같아서, 한쪽의 정리가 다른 쪽이 쓰는 데이터를 지운다. 이 시험과 앱 배포도 겹치지 않는다.
4. stg 앱에 `MAINTENANCE_MODE`(점검 모드)와 `CS_AGENT_DISABLED`가 켜져 있지 않아야 한다. 켜져 있으면 대화를 만들 수 없어 `check`가 마지막 시험에서 실패하고, `load`도 실패한다.
5. `load`는 stg 앱의 `IMAGE_STORAGE`가 `s3`여야 한다. 아니면 시작하지 않는다. Supabase에 있는 이미지는 주소를 만들 때 쓰기 검사에 막혀, 이미지가 있는 노트가 모두 500이 된다.
6. `check`는 KST 00:00과 09:00을 넘기지 않게 한다. AI 한도와 속도 제한의 하루가 바뀌어 거짓 실패가 나올 수 있다.
7. `load`는 prd를 쓰지 않는 시간에 한다. stg와 prd가 Aurora 클러스터 하나를 함께 쓴다.

## 실행

앱의 태스크 정의를 일회성 태스크로 띄우고 backend 명령만 바꾼다. 아래 함수를 **PowerShell 7.3 이상**에 붙여 넣는다. Windows에 기본으로 든 PowerShell 5.1은 JSON의 따옴표를 없애 명령이 실패한다. 버전은 `$PSVersionTable.PSVersion`으로 본다. 저장소 루트에서 실행하고, 비밀값을 인자에 넣지 않는다.

```powershell
# [새 명령, AWS에서는 미검증]
$o = "<owner>"; $cluster = "$o-cs-app"; $family = "$o-cs-app-stg"

function Invoke-StgRehearsal([string[]] $Arguments) {
  $service = (terraform -chdir=infra\app output -json ecs_services | ConvertFrom-Json).stg.service
  $live = aws ecs describe-services --region ap-northeast-2 --cluster $cluster --services $service --query "services[0].[taskDefinition,networkConfiguration]" --output json | ConvertFrom-Json
  if ($LASTEXITCODE -or $live[0] -notlike "*/${family}:*") { throw "stg 서비스의 태스크 정의를 읽지 못했다." }
  $net  = $live[1] | ConvertTo-Json -Depth 5 -Compress
  $over = @{ containerOverrides = @(@{ name = "backend"; command = @("python", "-m", "scripts.stg_rehearsal") + $Arguments }) } | ConvertTo-Json -Depth 5 -Compress
  $task = aws ecs run-task --region ap-northeast-2 --cluster $cluster --launch-type FARGATE --task-definition $live[0] `
    --propagate-tags TASK_DEFINITION --network-configuration $net --overrides $over --query "tasks[0].taskArn" --output text
  if ($LASTEXITCODE -or $task -eq 'None') { throw "작업을 시작하지 못했다." }
  "태스크: $($task.Split('/')[-1])"
  do {
    Start-Sleep 15
    $status = aws ecs describe-tasks --region ap-northeast-2 --cluster $cluster --tasks $task --query "tasks[0].lastStatus" --output text
    if ($LASTEXITCODE) { throw "상태를 읽지 못했다. 태스크는 계속 돌고 있을 수 있다. ECS 콘솔에서 본다." }
  } until ($status -eq 'STOPPED')
  aws logs get-log-events --region ap-northeast-2 --log-group-name "/ecs/$family" --log-stream-name "backend/backend/$($task.Split('/')[-1])" `
    --start-from-head --query "events[].message" --output json | ConvertFrom-Json
  aws ecs describe-tasks --region ap-northeast-2 --cluster $cluster --tasks $task --query "tasks[0].[containers[?name=='backend'].exitCode|[0],stoppedReason]" --output text
}

Invoke-StgRehearsal status                 # 남은 시험 데이터 세기. 쓰지 않는다
Invoke-StgRehearsal check                  # 미리 보기. DB에 요청을 보내지 않는다
Invoke-StgRehearsal check, --run           # 동시 요청 시험
Invoke-StgRehearsal load, --run, --requests, 600, --seconds, 600
Invoke-StgRehearsal clean, --run           # 시험 데이터 지우기
```

| 종료 코드 | 뜻 |
|---|---|
| 0 | 통과. 미리 보기와 `status`도 0이다 |
| 1 | 실패. 약속이 깨졌거나, 판정하지 못했거나, 요청이 실패했거나, 시험 데이터가 남았다 |
| 2 | 실행하지 않음. 환경이나 인자가 맞지 않거나 앞 실행이 남긴 데이터가 있다 |

중간에 멈추려면 ECS 콘솔에서 그 태스크를 중지한다. 도구가 새 요청을 멈추고, 이미 보낸 요청을 기다린 뒤 시험 데이터를 지우고 끝낸다. 결과는 "실패"로 나오고, 횟수를 채우지 못한 단계는 "판정 못 함"이다. DB가 느려 신호 뒤 80초가 지나면 정리를 그만두고 지우지 못했다고 알린다.

**`check --run`이나 `load --run`의 출력에 `결과:` 줄이 없고 종료 코드가 0, 1, 2가 아니면 강제로 끝난 것이다**(보통 137). 시험 데이터가 남았을 수 있으므로 `status`로 확인하고 `clean --run`을 실행한다.

### 이 방법이 되는 이유

- PostgREST가 준비될 때까지 기다리는 설정은 태스크 정의에 이미 있다(`dependsOn`의 `HEALTHY`).
- 서비스에 속하지 않은 태스크라 로드밸런서에 등록되지 않는다. 사용자 요청을 받지 않는다.
- 도구가 태스크 안에서만 `/api/health`에 답한다. 그래야 nginx 컨테이너가 backend를 기다리다 태스크가 멈추는 일을 피한다. 시험용으로 로그인을 바꾼 앱은 포트를 열지 않고 프로세스 안에서만 부른다.
- backend가 끝나면 나머지 컨테이너도 끝난다. 세 컨테이너가 모두 `essential`이다.

## 동시 요청 시험 (`check`)

요청 8개를 동시에 보내기를 기본 30번 반복한다(`--rounds`, 최대 100). 위반이 드물게 드러나는 두 단계는 세 배로 반복한다. 단계마다 결과를 따로 판정하고, 끝나는 대로 출력한다.

| 단계 | 기본 횟수 | 통과 조건 |
|---|---|---|
| AI 비용 예약 | 30 | 5건만 들어갈 한도에 8건을 보내면 5건만 예약되고 원장도 5행이다 |
| 퀴즈 세트 처음 만들기 | 30 | 하나만 만들고 원장도 한 줄이다 |
| 퀴즈 세트 다시 만들기 | 90 | 실패한 세트를 하나만 다시 만들고, 원장은 시도마다 한 줄이다 |
| 대화 턴 선점(서로 다른 키) | 30 | 하나만 진행한다. 없는 대화는 `MEG02`로 답한다 |
| 대화 턴 선점(같은 키) | 90 | 하나만 진행하고 나머지는 그 턴을 돌려받는다 |
| 속도 제한 | 30 | 센 수가 보낸 수와 같다 |
| 대화 턴 선점(API) | 3 | FastAPI로 보내도 하나만 200이고 나머지는 409다 |

**통과해도 위반이 없다는 증명은 아니다.** 로컬 시험은 DB 잠금을 직접 쥐고 요청을 줄 세우지만, stg의 앱 역할로는 그렇게 할 수 없다. 그래서 반복으로 대신하며, 드물게 일어나는 위반은 놓칠 수 있다. 한 단계에서 여덟 요청이 모두 겹친 회차가 절반보다 적으면 그 단계는 통과 대신 "판정 못 함"이고, 전체 결과도 실패다.

2026-12-28에 로컬 DB에서 잠금을 하나씩 없애고 기본 횟수로 돌렸을 때 위반이 나온 회차는 다음과 같다.

| 없앤 것 | 단계 | 위반이 나온 회차 |
|---|---|---|
| AI 비용 예약의 잠금 | AI 비용 예약 | 30회 중 30회 |
| 퀴즈 세트의 행 잠금 | 퀴즈 세트 다시 만들기 | 90회 중 18회 |
| 대화의 행 잠금 | 대화 턴 선점(서로 다른 키) | 30회 중 30회 |
| 대화의 행 잠금 | 대화 턴 선점(같은 키) | 90회 중 3회 |
| 속도 제한의 한 문장 갱신 | 속도 제한 | 30회 중 30회 |

퀴즈 세트의 행 잠금은 처음 만드는 단계에서는 드러나지 않았다. 다시 만드는 단계에서만 잡힌다.

**놓칠 확률(추정).** 회차마다 위반이 나올 확률이 같고 서로 영향을 주지 않는다고 보면, 모든 회차에서 놓칠 확률은 다음과 같다.

| 회차마다 위반이 나올 확률 | 30번 반복 | 90번 반복 |
|---|---|---|
| 20% (로컬의 퀴즈 다시 만들기) | 0.1% | 0.0001% 미만 |
| 5% | 21% | 1% |
| 3% (로컬의 같은 키) | 40% | 6% |
| 1% | 74% | 40% |

같은 키 단계가 가장 잡기 어렵다. 같은 키의 턴이 두 개 생기는 것은 유일 제약이 따로 막기 때문이다. 잠금을 없앴을 때 드물게 어긋난 것은 응답 하나이고, 턴은 언제나 한 행이었다. 그래서 이 단계의 통과는 "턴이 하나만 생겼고 나머지는 그 턴을 돌려받았다"는 뜻이며, 행 잠금이 있다는 근거로는 약하다. 잠금은 서로 다른 키 단계로 본다. 로컬에서 잠금을 없앴을 때 이 단계는 거의 매번 실패로 나왔다. Aurora에서는 확률이 다를 수 있고, 아직 재지 않았다. `--rounds`를 줄이지 않는다. 더 확실히 보려면 `--rounds 100`으로 늘린다.

전체 하루 한도와 월 한도에 동시에 닿는 경우는 시험하지 않는다. stg의 실제 한도를 막을 수 있기 때문이다. 사용자 한 명의 몫으로만 시험하며, 두 한도는 같은 잠금 아래에서 같은 함수가 판정한다.

## 부하 (`load`)

| 인자 | 기본값 | 상한 |
|---|---|---|
| `--requests` 요청 수 | 300 | 20,000 |
| `--concurrency` 동시에 진행할 동작 수 | 5 | 20 |
| `--seconds` 나눠 보낼 시간 | 120 | 3,600 |
| `--mix` 동작별 비율 | 아래 | 질문은 한 번에 600개까지 |

질문은 시험 사용자 30명에게 고르게 나눈다. 앱이 사용자마다 질문을 하루 20번까지만 받으므로, 한 사람 몫이 20번을 넘으면 시작하지 않는다. 앱은 실패한 질문에도 200으로 답할 수 있다. 그래서 답이 끝까지 나오지 않은 질문은 응답 코드가 200이어도 실패로 센다.

시간이 끝나면 새 요청을 시작하지 않고, 이미 보낸 요청만 기다린다. 서버 오류(5xx)와 끝나지 않은 답이 합쳐 20번 나오거나, 요청을 보내지 못하면 새 요청을 멈춘다.

동작은 `notes`(노트 목록), `note`(노트 하나), `term`(사전 용어), `view`(용어 열람 기록), `favorite`(즐겨찾기), `talk`(대화 읽기), `ask`(대화를 만들고 질문, 요청 2개)다. 기본 비율은 **실제 사용량이 아니라 임시값**이다.

### ACU 7일 측정에 쓰기

1. 운영 로그에서 가장 바쁜 1시간의 요청 수를 경로별로 센다.
2. 그 수를 `--mix`와 `--requests`에 넣고 `--seconds 3600`으로 실행한다.
3. 출력의 "부하 시작"과 "부하 끝" 시각을 적는다.
4. 그 시간의 `ServerlessDatabaseCapacity` 평균과 최댓값을 7일 평균과 함께 남긴다.

### 이 부하가 재지 않는 것

- 요청을 태스크 안에서 앱에 바로 넣는다. **로드밸런서와 nginx를 지나지 않으므로** 응답 시간은 사용자가 느끼는 시간이 아니고, 로드밸런서 지표에도 나오지 않는다.
- 로그인 확인(Cognito)을 건너뛴다. 사용자 정보는 앱처럼 요청마다 DB에서 읽는다.
- 요청을 만드는 쪽과 앱이 같은 CPU를 나눠 쓴다. 최대 처리량을 재는 용도로 쓰지 않는다.
- 새 용어를 만드는 AI 설명, 퀴즈, 운영자 화면은 넣지 않았다.
- 의미 검색을 켠 stg에서는 질문의 임베딩만 가짜다. 벡터 조회는 실제 Aurora로 간다.

## 안전장치

**stg 확인.** 아래가 하나라도 어긋나면 요청을 보내기 전에 끝낸다. 이유에는 변수 이름만 나온다.

- `APP_ENV`가 `stg`이고 Vercel 환경이 아니다
- `DB_REST_URL`이 같은 태스크의 주소(127.0.0.1)이고, `DB_REST_JWT`의 역할이 `cs_api_stg`다
- `NRAG_DATABASE`가 `nrag_stg`이고, `ALLOWED_ORIGINS`가 모두 `https://stg.`로 시작한다
- 비밀값을 뺀 어떤 환경변수에도 `prd`, `prod`, `production`이라는 낱말이 없다

**AI.** 모델을 가짜 응답으로 바꾼다. 그래도 Bedrock 호출이 나오면 보내기 전에 막고 실패로 끝낸다. 원장에는 시험 사용자 이름으로 한 건에 0.000001달러만 적는다. 실제 사용자의 하루 한도에 주는 영향은 가장 많이 돌려도 0.001달러보다 작고, 끝나면 그 행도 지운다.

**쓰기.** DB로 가는 요청을 보내기 직전에 모두 검사한다. 시험용 사용자나 시험용 키를 가리키지 않는 추가, 수정, 삭제는 보내지 않는다.

- 시험용 사용자: `00000371-0000-4000-8000-`으로 시작하는 고정 ID 30개, 이름은 `MEG-371 시험 사용자`. 로그인할 수 있는 계정은 만들지 않는다. ID는 인자로 바꿀 수 없다.
- 시험용 속도 제한 키: `:meg371:`이 들어간 키
- 같은 ID를 다른 이름의 사용자나 이름이 비어 있는 사용자가 쓰고 있으면 아무것도 지우지 않고 실패한다.

**정리.** 시험 사용자를 추가하지 못한 실행은 아무것도 지우지 않는다. 거의 동시에 시작한 다른 실행의 데이터일 수 있기 때문이다. 이때는 `status`로 확인하고, 다른 실행이 없을 때만 `clean --run`을 한다. 그 밖에는 `check`와 `load`가 실패해도 끝에 시험 데이터를 지우고 남은 행을 표별로 센다. 하나라도 남으면 실패다. 원장을 먼저 지우고 사용자를 지운다. 대화, 퀴즈, 열람 기록은 사용자와 함께 지워진다. 지운 행이 쓰던 번호(ID)는 되돌아오지 않으므로 이후 번호가 건너뛴다.

앱 함수가 원래 하는 두 가지 정리는 시험 중에도 일어난다. 10분 넘게 예약 상태인 원장 행을 정산하고, 하루 지난 속도 제한 기록을 지운다. 실제 요청이 들어올 때와 같은 동작이다.

## 도구 빼기

운영 전환이 끝나고 `status`에 남은 시험 데이터가 없으면, `backend/Dockerfile`의 `COPY scripts ./scripts`와 그 위 주석, `backend/.dockerignore`의 `!scripts/` 두 줄, `backend/scripts/stg_rehearsal.py`, 시험 파일 두 개(`backend/tests/test_stg_rehearsal.py`, `backend/tests/integration/test_stg_rehearsal_postgrest.py`)와 그 파일을 가리키는 `backend/tests/integration/conftest.py`의 `collect_ignore`, 이 문서를 PR 하나로 지운다.

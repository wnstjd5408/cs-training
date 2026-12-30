# 배포 환경과 헬스체크 가이드

공개 가능한 설정 방법을 정리한 문서다. 실제 프로젝트 주소·배포 ID·커밋별 검증 결과는 접근이 제한된 내부 배포 기록에서 확인한다. 아래 `<production-origin>`, `<staging-origin>`, `<preview-origin>`은 `https://호스트` 형태의 실제 출처로 바꿔 사용한다. 요구사항과 완료 판단의 원본은 승인된 Linear 명세와 작업 기록이다.

## 환경 구분

| 용도 | Git 브랜치 | Vercel 환경 | 주소 표기 |
|---|---|---|---|
| 운영 | `main` | Production | `<production-origin>` |
| 프론트·백엔드 통합 테스트 | `staging` | Preview, 브랜치 지정 | `<staging-origin>` |
| 변경 사항별 리뷰 | 이슈별 작업 브랜치·PR | Preview | `<preview-origin>` |

Staging은 Hobby에서 제공하는 Preview 배포에 `staging` 브랜치를 연결한 구성이다. 별도 Custom Environment를 만들지 않는다. 운영 브랜치가 `main`인지 프로젝트 설정에서 확인한다. Staging의 고정 브랜치 URL은 브랜치의 최신 배포로 바뀌므로, 검증 기록에는 배포 고유 URL과 커밋 SHA도 남긴다.

Vercel은 기본 Production·Preview 환경을 제공하며, Preview 브랜치와 브랜치별 환경변수로 테스트 환경을 구성할 수 있다. Custom Environments는 Pro·Enterprise 대상이다. [Vercel 환경 구성](https://vercel.com/docs/deployments/environments), [배포 URL](https://vercel.com/docs/deployments/generated-urls)

Hobby는 비상업적 개인 용도에 한정된다. 환경 분리 기능 지원 여부와 실제 프로젝트의 이용 조건 충족 여부는 각각 확인한다. 이 문서는 상업적 운영을 무료 플랜으로 승인하는 근거가 아니다. [Vercel Fair Use Guidelines](https://vercel.com/docs/limits/fair-use-guidelines#commercial-usage)

## 환경변수 설정

Vercel 프로젝트의 **Settings → Environment Variables**에서 환경을 선택해 등록한다. 값은 저장소·PR·로그에 복사하지 않는다. 전체 변수 이름과 용도는 [아키텍처의 환경변수 목록](architecture.md#8-외부-의존성--환경변수)을 따른다.

| 이름 | Production | Preview의 `staging` 브랜치 | PR Preview |
|---|---|---|---|
| `ALLOWED_ORIGINS` | `<production-origin>` | `<staging-origin>` | 등록하지 않는다([아래 절](#pr-미리보기-배포에서는-로그인하지-않는다-meg-330)) |
| `VITE_API_MOCK` | 미설정 또는 `false` | 미설정 또는 `false` | 실제 연동 검증은 미설정 또는 `false` |
| `SUPABASE_URL` | 운영 프로젝트 URL | 스테이징 프로젝트 URL | 필요한 경우 승인된 테스트 프로젝트만 사용 |
| `SUPABASE_SECRET_KEY` | 운영 프로젝트 Secret Key | 스테이징 프로젝트 Secret Key | 운영 키 사용 금지 |
| `AI_AUTH_MODE` | `oidc` | `oidc` | 등록하지 않는다 |
| `AWS_ROLE_ARN` | 운영 역할(`<owner>-vercel-bedrock-prd`) ARN | Preview 역할(`<owner>-vercel-bedrock-preview`) ARN | 등록하지 않는다 |
| `BEDROCK_REGION`·`BEDROCK_MODEL_ID` | 미설정(기본값 `ap-northeast-1`, `global.openai.gpt-6-luna`) | 미설정 | 미설정 |
| `BEDROCK_AGENT_MODEL_ID`·`BEDROCK_AGENT_REGION`·`AI_AGENT_INPUT_USD_PER_MTOK`·`AI_AGENT_OUTPUT_USD_PER_MTOK` | 미설정(CS Agent도 기본 모델·단가, MEG-313은 로컬 eval 전용) | 미설정 | 미설정 |
| `AWS_BEARER_TOKEN_BEDROCK` | 미설정 | 미설정 | 사용 금지 |

1. Production의 `ALLOWED_ORIGINS`를 설정한다.
2. Preview를 선택하고 Git Branch를 `staging`으로 지정해 같은 이름의 변수를 등록한다. 같은 이름의 Preview 공통값보다 브랜치별 값이 우선한다.
3. 운영 비밀값을 Preview 공통값으로 복사하지 않는다. 브랜치·배포 분리만으로 DB·Auth·AI 자원이 분리되는 것은 아니다. 테스트 자원과 권한은 별도로 준비하고 검증한다.
4. 변경한 환경과 브랜치를 대상으로 새 배포를 만든다. 환경변수 변경은 기존 배포에 소급 적용되지 않는다. [Vercel 환경변수](https://vercel.com/docs/environment-variables)

`ALLOWED_ORIGINS`는 `scheme://host[:port]` 목록을 쉼표로 구분한다. 경로·질의 문자열·와일드카드는 허용하지 않는다. 상태 변경 요청의 Origin 검사와 CORS에 사용된다. Production에서 누락하면 서버 시작 자체가 실패한다. Preview에서 누락하면 로컬 개발 출처가 기본값이므로, GET 헬스체크 성공만으로 Preview의 상태 변경 API가 정상이라고 판단하지 않는다. 기준 구현은 [`backend/app/config.py`](../backend/app/config.py)다.

AI 변수는 Vercel OIDC로 Bedrock을 부를 때 쓴다(MEG-118). `AI_AUTH_MODE`·`AWS_ROLE_ARN`은 타입 Config로 Production과 Preview(Git Branch `staging`)에만 등록하고 Preview 공통값은 두지 않는다. 역할 ARN은 비밀값은 아니지만 계정 ID가 들어 있어 저장소·PR·이슈에 적지 않는다. 역할은 `infra/vercel-oidc/`가 만들고, 각 역할은 같은 환경의 Vercel OIDC 토큰만 받는다(`infra/README.md` "Vercel OIDC 역할" 절). 백엔드는 `staging` 밖의 Preview에서 AI를 STS 전에 막는다([ai-credentials.md](ai-credentials.md) "배포 환경 제한" 절). `AWS_BEARER_TOKEN_BEDROCK`은 OIDC가 막혔을 때만 쓰는 대체 경로라 평소에는 등록하지 않는다. `/api/health` 200은 AI 연결 근거가 아니다.

### PR 미리보기 배포에서는 로그인하지 않는다 (MEG-330)

PR 미리보기 주소(`<preview-origin>`)에서는 로그인할 수 없다. 로그인이 필요한 화면은 병합 전에 로컬 가짜 응답 모드로 확인한다(2026-12-09 결정).

- **막히는 이유:** PR 미리보기 주소는 브랜치마다 달라서 `ALLOWED_ORIGINS`에 없다. 서버는 로그인 같은 상태 변경 요청을 `403 origin_not_allowed`로 거부한다. 미리보기 배포는 스테이징 자원을 쓸 수 있으므로 리뷰 전 코드가 그 데이터를 바꾸지 못하게 주소를 넓히지 않는다.
- **화면 안내:** 이때 로그인 화면은 「이 주소에서는 로그인할 수 없어요」라고 알린다. 비밀번호가 틀렸거나 서버가 잠시 응답하지 않는 경우와 다른 문구다. 다시 시도해도 결과는 같다.
- **미리보기에서 볼 수 있는 것:** `GET /api/health`와 로그인 없이 열리는 화면. 과목·노트처럼 DB를 읽는 화면은 그 미리보기에 Supabase 변수가 등록된 경우에만 열린다.

로그인이 필요한 화면(운영자 화면 포함)을 병합 전에 확인하는 순서:

1. PR 브랜치를 받은 폴더에서 `frontend/.env.local`에 `VITE_API_MOCK=true`를 둔다. 이 파일은 커밋하지 않는다.
2. `frontend/`에서 `npm install`, `npm run dev`를 실행하고 `http://localhost:5173/login`을 연다.
3. 합성 계정으로 로그인한다. 운영자는 `operator@example.test`, 사용자는 `member@example.test`이고 비밀번호는 둘 다 `example-password`다. 실제 계정이 아니며 [`frontend/src/api/mocks/handlers.ts`](../frontend/src/api/mocks/handlers.ts)에 있다.
4. 화면 안의 링크와 버튼으로만 이동한다. 가짜 로그인 상태는 메모리에만 있어서, 주소를 직접 입력하거나 새로 고치면 로그아웃된다.

가짜 응답 모드에서 본 것은 화면 모양과 흐름의 근거일 뿐이다. 실제 DB·Auth 동작은 `staging`에 병합된 뒤 `<staging-origin>`에서 확인하고, 그 전에는 미검증으로 남긴다.

### Supabase 운영·스테이징 연결

Supabase는 서울(`ap-northeast-2`)의 별도 프로젝트 두 개로 운영과 스테이징을 구분한다. Vercel 함수 지역은 기존 도쿄(`hnd1`) 설정을 유지한다. Supabase 프로젝트를 분리하면 DB·Auth·Storage도 각각 별도로 관리되며, 환경변수 등록만으로 스키마나 데이터가 복제되지는 않는다.

1. 각 Supabase 프로젝트의 **Settings → API Keys**에서 백엔드용 Secret Key를 확인하거나 생성한다. Supabase 키의 표시 이름은 용도를 구분하는 이름으로 정한다(예: `vercel-production-backend`, `vercel-staging-backend`).
2. Vercel에는 두 항목 모두 **동일한 변수 이름 `SUPABASE_SECRET_KEY`**로 등록한다. 운영 키는 **Production만**, 스테이징 키는 **Preview Branches → staging만** 선택한다. 스테이징 항목에 Production이 함께 선택되어 있지 않은지 확인한다. 표시 이름과 애플리케이션이 읽는 환경변수 이름은 서로 다르다.
3. 키는 사람이 Vercel에 직접 입력하고 타입은 **Secret**으로 저장한다. `SUPABASE_URL`은 각 키와 같은 프로젝트의 URL을 **Config**로 등록한다. 키 값은 채팅·이슈·PR·로그에 기록하지 않고, 프론트엔드 변수로 전달하지 않는다.
4. 변수 이름·타입·환경·브랜치 범위를 확인한 뒤 각 환경을 재배포한다. Secret Key를 읽어 확인하는 대신 실제 백엔드 요청의 성공 여부로 인증과 연결을 검증한다. [Supabase API Keys](https://supabase.com/docs/guides/getting-started/api-keys)

이전할 때는 원본의 테이블별 행 수, Auth 사용자, Storage 버킷·파일과 마이그레이션 이력을 먼저 확인한다. 사용자 데이터가 없더라도 스키마 적용 후 테이블·RLS·함수·제약을 대조한다. 데이터가 있으면 승인된 백업·복원 절차와 별도 Storage 파일 이전이 필요하다. 운영 사용자 데이터를 스테이징에 자동 복제하지 않는다. 원본은 이전 검증과 사람의 전환 수락 전까지 보존한다.

검증은 다음 세 단계로 나누어 기록한다.

| 단계 | 확인하는 것 | 성공만으로 보장하지 않는 것 |
|---|---|---|
| 설정 | 변수 이름·타입·환경 범위, 스키마 대조 | 입력한 키의 유효성, 실제 DB 연결 |
| 서버 기동 | 배포 Ready 및 `/api/health`의 200 JSON 응답 | DB·Auth·AI 연결 |
| 실제 연동 | 해당 환경 백엔드에서 승인된 DB 조회와 Auth 흐름 수행 | 다른 환경의 정상 동작 |

DB 조회 엔드포인트가 아직 없으면 실제 연결 검증은 미완료로 남긴다. 헬스체크 계약을 외부 의존성 검사로 바꾸거나, 키 등록만으로 연결 성공을 선언하지 않는다.

## 배포와 운영 반영

staging의 CI 이후 배포 구성·활성화 설정·전환/실패 절차는 [staging CD](staging-cd.md)를 따른다. 해당 구성은 `main`과 `staging`의 Git 자동 배포를 끄며, 활성화 변수와 Environment를 준비하기 전에는 새 staging 배포를 만들지 않는다. Production 및 PR Preview와 구분한다.

루트 [`vercel.json`](../vercel.json)은 Services(Beta)로 `frontend/`의 Vite와 `backend/`의 FastAPI를 함께 배포한다. 함수 지역 설정값은 `hnd1`이며 실제 실행 지역은 배포·런타임 정보로 별도 확인한다. `/api/*` 경로는 그대로 백엔드에 전달한다. `/health`도 백엔드로, 나머지는 프론트로 연결한다. 프론트의 깊은 경로는 `index.html`로 연결한다.

### 함수 최대 실행 시간 (MEG-153, 2026-11-02 확인)

AI 설명(E09)은 요청 하나에서 Bedrock을 최대 두 번 부른다(호출당 30초, 호출 안 재시도 1회, 스로틀링이면 1초 대기). 최악은 약 61~65초다. Vercel 문서의 "Duration limits" 표(Fluid compute 사용 시, 문서 갱신일 2026-08-24)는 Hobby의 기본·최대를 모두 300초로 적는다. 65초는 이 안에 들어서 `vercel.json`에 `maxDuration`을 넣지 않았다. 출처: https://vercel.com/docs/functions/configuring-functions/duration

이 판정은 두 가지를 전제로 한다. 둘 다 Vercel 대시보드의 **Settings → Functions**에서 사람이 확인한다. 저장소와 Vercel 연결 도구로는 읽지 못했다.

- Fluid compute가 켜져 있다. 2025-04-23 이후 새 프로젝트는 기본으로 켜지고, 이 프로젝트는 2026-10-28에 만들었다.
- **Function Max Duration**의 Default Max Duration을 65초 아래로 낮추지 않았다.

플랜을 Pro로 올려도 기본값은 같고(300초), 이 값보다 짧게 바꾸면 E09 호출이 중간에 끊긴다. 끊기면 원장 행이 `reserved`로 10분 남고, 같은 `Idempotency-Key`로 다시 보내면 409 `in_progress`나 `result_unavailable`이 나온다. E09의 호출 시간 초과나 재시도 횟수를 늘리면 이 판정을 다시 확인한다. 이 절은 Services(Beta)로 배포되는 `backend`에 같은 제한이 적용되는지는 별도로 검증하지 않았다.

1. 이슈별 브랜치에서 PR을 열고 코드·문서 검증 결과를 기록한다. PR Preview에서 해당 변경을 확인한다.
2. 사람의 검토를 거쳐 테스트할 변경을 `staging`에 반영한다. PR 병합은 사람이 수행하며 에이전트는 병합·auto-merge·우회 병합을 하지 않는다. 테스트 브랜치를 강제로 덮어쓰지 않는다.
3. Vercel에서 대상이 Preview이고 Git 브랜치가 `staging`인지 확인한 뒤 아래 절차로 검증한다.
4. `main` 반영 PR은 저장소 규칙에 맞는 이슈 ID 브랜치에서 만든다. `staging`에서 `main`으로 직접 PR을 만들면 브랜치 메타데이터 규칙을 충족하지 못한다. 사람 Code Owner가 검토·승인한 PR을 병합한다. Staging에서 검증한 커밋과 PR head가 다르면 같은 코드가 검증됐다고 간주하지 않고 변경분을 확인·재검증한다. Production 배포의 커밋이 병합 결과와 일치하는지 확인하고 운영에서도 재검증한다.
5. 환경·브랜치·커밋·배포 ID·검증 시각·결과·미검증 항목·사람의 출시 수락을 내부 배포 기록에 남긴다.

Vercel의 Git 연동 배포와 GitHub Actions 검사는 서로 다른 작업이다. 빌드 Ready나 PR 메타데이터 검사 성공만으로 제품 테스트 통과를 뜻하지 않는다. 현재 자동화 범위와 수동 검증 명령은 [GitHub Actions 가이드](github-actions.md)를 따른다.

## 전환용 점검 모드 (MEG-356)

DB를 옮기는 날처럼 앱의 모든 쓰기와 DB 호출을 멈춰야 할 때 환경변수 `MAINTENANCE_MODE`를 `1`로 켠다. `/api/health`를 뺀 모든 `/api` 요청이 DB·인증·AI·이미지 저장소를 부르지 않고 503 `maintenance`를 받는다. 정적 화면과 `/health`는 그대로 나온다.

- **켜고 끄는 사람:** Vercel 환경변수를 바꾸거나 Terraform을 적용하고 새 배포를 만들 수 있는 사람. 평소에는 등록하지 않는다.
- **값은 `1`만 쓴다.** 끌 때는 값을 지운다. 모르는 값이면 앱이 시작하지 않는다. 이때 ECS는 옛 태스크가 계속 요청을 받고, Vercel은 `/api` 전체가 일반 오류로 실패할 것으로 본다(미검증).
- **기준 구현:** [`backend/app/config.py`](../backend/app/config.py)의 `maintenance_mode()`와 [`backend/app/middleware.py`](../backend/app/middleware.py)의 `CommonMiddleware`. 앱이 시작할 때 한 번 읽으므로 켜고 끌 때마다 새 배포가 필요하다.

### 켜기 전 조건

1. 점검 모드 코드(MEG-356)가 그 환경에 이미 배포돼 있다. 옛 코드는 이 변수를 모르므로 값을 넣어도 계속 DB에 쓴다.
2. 점검 안내 화면(MEG-356 AC-3)이 배포돼 있다. 없으면 사용자는 일반 오류를 본다.
3. ECS라면 `infra/app/variables.tf`의 `app_settings` 허용 목록에 `MAINTENANCE_MODE`가 있다. 없으면 plan이 멈춘다.
4. 이미지 삭제 작업(`storage_delete_jobs`)의 `pending` 건수를 보고 미리 줄여 둔다. 노트 이미지 작업의 자동 재시도는 노트 삭제 요청에 붙어 있어 점검 중에는 돌지 않는다.
5. 점검 시간이 03:30 KST와 겹치는지 본다. 그때 도는 노트 동기화(`NRAG Sync`)는 노트 API가 503이면 실패한다. 빈 목록으로 보고 색인을 지우지는 않는다. 겹쳤으면 점검이 끝난 뒤 다시 돌린다.
6. 점검 시간이 03:00 KST와 겹치는지 본다. 그때 도는 대화 정리 예약(`pg_cron`의 `agent-purge-expired`)은 DB 안에서 대화를 지우므로 점검 모드가 막지 못한다. 데이터를 옮기는 날에는 Supabase는 `db/supabase/freeze.sql`, Aurora는 `db/aurora/purge-off.sql`로 끈다. 순서는 [infra/README.md](../infra/README.md)의 "데이터 이전 (MEG-365)"을 따른다.

### 켜는 순서(점검 시작)

**Vercel**

1. **Settings → Environment Variables**에서 대상 환경에 `MAINTENANCE_MODE`를 `1`로 등록한다. 타입은 Config다. 운영은 **Production**, 스테이징은 **Preview**의 Git Branch `staging`이다.
2. 그 환경의 새 배포를 만든다.
   - Production: 지금 운영 중인 배포와 같은 커밋으로 다시 배포한다.
   - **staging: `staging`에 새 커밋이 병합돼야 한다.** CD는 같은 커밋의 배포가 이미 있으면 새로 만들지 않고 그 배포를 다시 쓴다(`.github/scripts/staging_cd.py`). 환경변수만 바꾸고 CD를 다시 실행하면 성공으로 끝나도 점검 모드는 켜지지 않는다.

**ECS**

1. `infra/app/terraform.tfvars`의 `app_settings`에서 그 환경에 `MAINTENANCE_MODE = "1"`을 넣고, 사람이 plan을 확인한 뒤 apply한다.
2. 앱을 새로 배포한다([AWS 앱 배포](app-deploy.md)). apply만으로는 도는 태스크가 바뀌지 않는다.
3. 배포 로그의 `DEPLOYED ... revision N`에서 버전 번호를 적어 둔다. 점검 중에 되돌릴 때 쓴다.

### 적용 확인(점검 모드)

그 환경의 화면을 연 브라우저의 개발자 도구 콘솔에서 확인한다.

```js
// 켜짐이면 503 'maintenance', 꺼짐이면 200 undefined
await fetch('/api/notes').then(async (r) => [r.status, (await r.json()).error?.code])
```

**배포 스모크 통과와 `/api/health` 200은 점검 모드가 켜졌다는 근거가 아니다.** 둘 다 점검 중에도 성공한다. `service_unavailable`이 나오면 점검 모드가 아니라 장애다.

### 켠 뒤 기다리기

옛 프로세스가 받아 둔 요청은 끊지 않는다. 끝까지 가서 DB에 쓰므로, 아래를 확인하기 전에는 DB 쓰기 권한을 회수하거나 덤프하지 않는다.

1. **ECS는 옛 태스크가 0개가 될 때까지 기다린다.** 교체 중에는 옛 태스크와 새 태스크가 함께 요청을 받는다. ECS 콘솔에서 위에 적어 둔 버전의 태스크만 남았는지 본다. Vercel은 새 배포가 그 환경의 현재 배포가 된 시각을 적는다.
2. **그때부터 5분 넘게 기다린다.** 켠 시각부터 세지 않는다.
   - CS Agent 대화 턴의 실행 만료는 120초지만, 단계가 바뀔 때마다 그때부터 다시 120초로 늘어난다. 시작한 지 120초가 지났다고 끝난 것이 아니다.
   - 퀴즈 생성의 선점은 300초 뒤에 만료된다. Vercel 함수의 최대 실행 시간도 300초다.
   - 옛 ECS 태스크가 강제로 꺼져 끝내지 못한 턴도 이 시간이 지나면 만료된다.
3. **이미지 삭제 작업을 처리한다.** DB 쓰기 권한을 회수하기 전에 `pending`을 0건으로 만든다. 사람이 저장소와 SQL에서 직접 하므로 점검 모드에 막히지 않는다. SQL 예시는 [infra/README.md](../infra/README.md)의 "stg에서 S3를 단독으로 켜 보기" 3번에 있다. 버킷 이름은 지금 쓰는 저장소의 것으로 바꾼다.

Vercel의 옛 배포는 고유 주소로 계속 열려 있다. 그 주소로 들어오는 쓰기는 점검 모드로 막지 못하고, DB 쓰기 권한을 회수해야 막힌다.

### 점검 중 되돌리기

**점검 모드가 켜진 버전으로만 되돌린다.** 되돌리면 환경변수도 그 버전의 값으로 돌아간다. 점검 모드가 없던 버전으로 가면 앱이 다시 DB에 쓴다.

- **ECS:** App ops의 `rollback`은 `revision`에 점검 모드가 켜진 버전 번호를 꼭 넣는다. 비우면 환경변수를 보지 않고 이전 버전을 고른다.
- **Vercel:** 점검 모드를 켜기 전에 만든 배포로 되돌리지 않는다.
- 되돌린 뒤에는 "적용 확인(점검 모드)"과 "켠 뒤 기다리기"를 처음부터 다시 한다.

### 끄는 순서(점검 끝)

1. 사람이 다시 열기로 정한다.
2. Vercel은 `MAINTENANCE_MODE`를 지우고 새 배포를 만든다. staging은 켤 때처럼 새 커밋이 필요하다. ECS는 `app_settings`에서 그 줄을 지우고 plan, apply, 앱 배포를 차례로 한다.
3. "적용 확인(점검 모드)"에서 200이 나오는지 본다. 이어서 로그인과 노트 읽기를 확인한다.
4. 켜고 끈 시각, 배포 ID나 버전 번호, 확인 결과를 내부 배포 기록에 남긴다.

**검증 상태:** 점검 모드는 단위 테스트(`backend/tests/test_maintenance_mode.py`)로만 확인했다. 실제 Vercel과 ECS에서 켜고 끈 기록은 아직 없다.

## CS Agent 노출 중단 (MEG-236)

권한 누출처럼 CS Agent "AI에게 질문"을 바로 막아야 할 때 환경변수 `CS_AGENT_DISABLED`를 켠다(API spec v0.2 Q11, 기술 검토 v0.4 6절). 새 대화와 새 질문만 막고, 이미 있는 대화 읽기와 중단은 남긴다.

- **끄는 사람:** 김준성. Vercel 프로젝트의 환경변수를 바꾸고 새 배포를 만들 수 있는 사람이어야 한다.
- **다시 여는 시점:** 원인을 조치한 뒤 사람이 정한다.
- **기준 구현:** [`backend/app/agent.py`](../backend/app/agent.py)의 `agent_disabled()`. E27과 E29가 요청을 받을 때 이 함수를 본다.

### 켜면 바뀌는 것

| 엔드포인트 | 플래그를 켠 동안 |
|---|---|
| E27 `POST /api/ai/conversations` | 503 `service_unavailable`. 대화를 만들지 않는다 |
| E29 `POST /api/ai/conversations/{conversation_id}/turns` | 503 `service_unavailable`. 턴을 선점하지 않고 원장 예약·모델 호출도 하지 않는다. 같은 `Idempotency-Key`로 다시 보내도(재생) 503이다 |
| E28 대화 읽기, E30 턴 읽기 | 그대로 동작한다. 가림 함수도 그대로 적용된다 |
| E31 중단 | 그대로 동작한다 |
| E32 출처 보기 | 그대로 동작한다(읽기, 기술 검토 6절). 가림 함수와 노트 공개 여부 확인도 그대로다 |

- Origin 검사(403)와 로그인 확인(401), 요청 본문 형식 검사(422)는 플래그보다 먼저다. 로그인하지 않은 요청은 플래그와 관계없이 401이다.
- 플래그는 요청을 받을 때 한 번만 본다. 켜기 전에 시작한 E29 실행은 그 요청 안에서 끝까지 가서 결과를 저장한다. 진행 중인 답변을 즉시 끊는 장치는 아니다.

### 값 규칙

- 비우거나 `0`·`false`·`no`·`off`이면 꺼져 있다. 대소문자와 앞뒤 공백은 무시한다.
- 그 밖의 값은 모두 켜짐이다. 잘못 쓴 값도 켜짐으로 보아 기능을 막는 쪽으로 동작한다. 켤 때는 `1`을 쓴다.
- 평소에는 등록하지 않는다.

### 켜는 순서(노출 중단)

1. Vercel 프로젝트의 **Settings → Environment Variables**에서 `CS_AGENT_DISABLED`를 `1`로 등록한다. 비밀값이 아니므로 타입은 Config로 둔다.
   - 같은 환경에 화면용 `VITE_CS_AGENT_DISABLED`도 `1`로 등록한다(MEG-259). 노트 선택 버튼이 "AI 설명"으로 돌아가고, 다시 열 때도 두 값을 함께 바꾼다. 화면 값을 빠뜨려도 E27·E29의 503을 받으면 화면이 새 질문 입구를 닫는다.
2. 막을 환경을 고른다. 운영은 **Production**, 스테이징은 **Preview**의 Git Branch `staging`이다. 두 환경은 따로 켜고 끈다. Preview 공통값만 바꾸면 운영에는 반영되지 않는다.
3. 그 환경의 새 배포를 만든다. 환경변수 변경은 기존 배포에 소급 적용되지 않는다(위 "환경변수 설정" 4번).
   - Production: 지금 운영 중인 배포와 같은 커밋으로 다시 배포한다.
   - staging: 배포는 [staging CD](staging-cd.md)의 규칙을 따른다. 대시보드에서 수동으로 만든 배포는 CD가 사람 확인 대상으로 본다(같은 문서 "실행 계약").
4. 아래 "적용 확인"을 한다.
5. 환경, 시각, 배포 ID, 확인 결과를 내부 배포 기록에 남긴다. 값과 쿠키는 기록하지 않는다.

### 끄는 순서(다시 열기)

1. 사람이 다시 열기로 정한다.
2. 같은 환경에서 `CS_AGENT_DISABLED`와 `VITE_CS_AGENT_DISABLED`를 지우거나 `0`으로 바꾼다.
3. 켜는 순서의 3~5번을 똑같이 한다. 이번에는 아래 확인에서 꺼짐 결과가 나와야 한다.

### 적용 확인

새 배포가 그 환경의 현재 배포가 됐는지 Vercel에서 먼저 확인한다. 그다음 그 환경에 로그인한 브라우저의 개발자 도구 콘솔에서 아래 두 요청을 보낸다. 둘 다 대화나 턴을 만들지 않고 모델도 부르지 않는다.

```js
const post = (path, body) =>
  fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then((r) => r.status)
// E27: 켜짐이면 503, 꺼짐이면 422(wiki_ref 없는 origin wiki는 위키 플래그와 관계없이 형식 오류다)
await post('/api/ai/conversations', { origin: 'wiki' })
// E29: 없는 대화 id에 Idempotency-Key 없이 보낸다. 켜짐이면 503, 꺼짐이면 400(idempotency_key_required)
await post('/api/ai/conversations/00000000-0000-4000-8000-000000000000/turns', { question: { kind: 'free', text: '확인' } })
```

- 둘 다 401이면 로그인하지 않은 것이다. 403이면 접속한 주소가 그 환경의 `ALLOWED_ORIGINS`에 없는 것이다. 어느 쪽도 플래그 확인 결과가 아니다.
- 켠 동안 이미 있는 대화를 열어 E28·E30이 200인지도 확인한다.
- `/api/health` 200은 플래그 적용의 근거가 아니다.

**검증 상태:** 플래그 동작은 단위 테스트(`backend/tests/test_agent.py`, `backend/tests/test_agent_turns.py`)로만 확인했다. 실제 Vercel 배포에서 켜고 끈 기록은 아직 없다.

## CS Agent 위키 플래그 (MEG-252)

CS Agent "AI에게 질문"의 근거를 노트 임시 검색(D1)에서 위키(사전 항목) 검색으로 바꾸는 환경변수 `CS_AGENT_WIKI_ENABLED`다. **기본은 꺼짐이고, 꺼진 동안은 지금 동작 그대로다.** 위키 경로 전체(E27 `origin: wiki`, 위키에서 연 대화, 위키 검색)를 이 플래그 하나로 함께 켜고 끈다(MEG-163 내부 위키 우선 RAG 설계 4.1절, 독립 리뷰 R1).

- **켤지 정하는 곳:** MEG-253(T4d). 사람이 검색 평가 결과를 보고 정한다(MEG-163 W3). 그 결정 없이 켜지 않는다.
- **바꾸는 사람:** Vercel 프로젝트의 환경변수를 바꾸고 새 배포를 만들 수 있는 사람.
- **기준 구현:** [`backend/app/agent_retrieval.py`](../backend/app/agent_retrieval.py)의 `wiki_enabled()`. E27, 공통 권한 검사(`agent_access.check_conversation`), 검색 선택(`get_retriever`)이 요청마다 이 함수를 본다.

### 켜기 전 조건

1. 그 환경의 DB에 T4a 마이그레이션 `20261119180000_glossary_revision.sql`(MEG-249)이 적용돼 있다. 없으면 위키 검색의 사전 조회가 실패해 질문이 모두 `failed`(`internal_error`)가 된다.
2. 사전 항목은 E20(사전 저장 함수)으로만 등록했다(PR #188 결정). E20을 거치지 않고 넣은 항목은 개정 번호가 오르지 않는다.
3. MEG-253에서 사람이 켜기로 정했다.

### 켜면 바뀌는 것

| 대상 | 꺼짐(기본) | 켜짐 |
|---|---|---|
| E27 `origin: wiki` | 422 `origin` `invalid_value` | `wiki_ref`가 `glossary:{term_id}`이고 그 항목이 지금 있으면 대화를 만든다. 형식·필드 조합이 틀리면 422, 항목이 없으면 404 |
| E29 근거 검색 | 공개 노트 임시 검색(`note-keyword-v1`) | 위키 검색(`wiki-keyword-v1`). 모든 대화(`note`·`wiki`·`none`)에 적용한다. 노트는 질문 문맥으로만 쓴다(W2) |
| 위키에서 연 대화(`origin: wiki`)의 E28~E32 | 404(대화 전체를 닫는다) | 그 항목이 지금 있으면 열린다. 항목을 지우면 404 |
| 위키 출처(`source_kind: "wiki"`)의 가림·E32 | 플래그와 관계없이 항목이 지금 있으면 보인다 | 같다 |
| 용어 시트의 'AI에게 질문' 진입점(화면) | 보이지 않는다 | MEG-254에서 같은 플래그를 따르게 만든다(이 PR 범위 밖) |

- 노출 중단 `CS_AGENT_DISABLED`가 먼저다. 그것이 켜져 있으면 위키 플래그와 관계없이 E27·E29가 503이다.
- 끄면(되돌리면) 위키에서 연 대화는 다시 404가 된다. 꺼진 동안 그 대화에 질문하면 노트로 답하게 되기 때문이다. 노트에서 연 대화가 위키를 인용한 턴은 항목이 있는 한 계속 보인다.
- 플래그는 요청마다 본다. 바꾼 값은 새 배포부터 반영된다.

### 값 규칙

- `1`·`true`·`yes`·`on`일 때만 켜짐이다. 대소문자와 앞뒤 공백은 무시한다. 켤 때는 `1`을 쓴다.
- 비우거나 그 밖의 값(잘못 쓴 값 포함)은 모두 꺼짐이다. 꺼진 쪽이 지금 동작이라 잘못 쓴 값이 위키 경로를 열지 않는다. 노출 중단 플래그와 방향이 반대다.

### 켜는 순서

1. 위 "켜기 전 조건"을 확인한다.
2. Vercel 프로젝트의 **Settings → Environment Variables**에서 `CS_AGENT_WIKI_ENABLED`를 `1`로 등록한다. 비밀값이 아니므로 타입은 Config로 둔다.
   - 같은 환경에 화면용 `VITE_CS_AGENT_WIKI_ENABLED`도 `1`로 등록한다(MEG-254). 위키 출처에서 연 용어 시트에 'AI에게 질문'이 생긴다. 끌 때도 두 값을 함께 바꾼다. 화면 값만 켜져 있으면 E27이 422를 돌려주고, 화면은 그 탭에서 위키 질문 입구를 닫는다.
3. 환경을 고른다. 운영은 **Production**, 스테이징은 **Preview**의 Git Branch `staging`이다. 두 환경은 따로 켜고 끈다. 스테이징에서 먼저 켜고 확인한다.
4. 그 환경의 새 배포를 만든다(위 "CS Agent 노출 중단"의 켜는 순서 3번과 같다).
5. 아래 "적용 확인"을 한다.
6. 환경, 시각, 배포 ID, 확인 결과를 내부 배포 기록과 MEG-253에 남긴다. 값과 쿠키는 기록하지 않는다.

### 끄는 순서

1. 같은 환경에서 `CS_AGENT_WIKI_ENABLED`와 `VITE_CS_AGENT_WIKI_ENABLED`를 지우거나 `0`으로 바꾼다.
2. 켜는 순서의 4~6번을 똑같이 한다. 이번에는 아래 확인에서 꺼짐 결과가 나와야 한다.

### 적용 확인

새 배포가 그 환경의 현재 배포가 됐는지 Vercel에서 먼저 확인한다. 그다음 그 환경에 로그인한 브라우저의 개발자 도구 콘솔에서 아래 요청을 보낸다. `glossary:0`은 형식이 틀린 값(term_id는 1부터)이라 대화를 만들지 않고 DB와 모델도 부르지 않는다.

```js
const r = await fetch('/api/ai/conversations', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ origin: 'wiki', wiki_ref: 'glossary:0' }),
})
// 둘 다 422다. 켜짐이면 "wiki_ref", 꺼짐이면 "origin"이 나온다.
console.log(r.status, (await r.json()).error.fields.map((f) => f.name))
```

- 503이면 노출 중단 플래그가 켜져 있는 것이다. 401·403은 로그인·접속 주소 문제이고 플래그 확인 결과가 아니다.
- 켠 뒤에는 공개 사전 항목 하나로 위키 대화를 만들고 질문해, 출처가 모두 `source_kind: "wiki"`인지 본다. 이 확인은 모델을 한 번 부르므로 AI 사용 한도를 쓴다.

**검증 상태:** 플래그 동작은 단위 테스트(`backend/tests/test_agent_wiki.py`)로만 확인했다. 실제 Vercel 배포와 실제 DB에서 켜고 끈 기록은 아직 없다.

## CS Agent 노트 의미 검색 플래그 (MEG-306)

CS Agent "AI에게 질문"의 노트 근거 검색을 키워드(`note-keyword-v1`)에서 하이브리드(`note-hybrid-v1`, 키워드 + Aurora 의미 검색)로 바꾸는 환경변수 `CS_AGENT_NOTE_HYBRID_ENABLED`다. **기본은 꺼짐이고, 꺼진 동안은 지금 동작 그대로다.** 화면과 E27~E32 응답 모양은 바뀌지 않는다(CS Agent 근거 확장 PRD v0.4 14·15절, MEG-306 Aurora 아키텍처 설계 v0.3 4.1절).

- **켤지 정하는 곳:** MEG-306. 스테이징은 동기화와 확인 순서를 따라 켜고, 운영은 L1 평가와 G-PR 뒤에 사람이 정한다(PRD 6.3절).
- **바꾸는 사람:** Vercel 프로젝트의 환경변수를 바꾸고 새 배포를 만들 수 있는 사람.
- **기준 구현:** [`backend/app/agent_retrieval.py`](../backend/app/agent_retrieval.py)의 `note_hybrid_enabled()`와 `get_retriever`, [`backend/app/agent_hybrid_search.py`](../backend/app/agent_hybrid_search.py).

### 켜기 전 조건

1. 그 환경의 앱 역할에 Aurora Data API·질의 시크릿·서울 Titan 권한이 적용돼 있다([인프라 가이드](../infra/README.md) "NRAG 앱·동기화 권한" 절).
2. 같은 환경에 `NRAG_CLUSTER_ARN`·`NRAG_SECRET_ARN`·`NRAG_DATABASE`·`NRAG_REGION`이 등록돼 있다. 값은 위 절의 표를 따른다. Preview에는 Git Branch `staging`에만 stg 값을 넣는다.
3. 그 환경의 Aurora DB에 동기화 작업이 공개 노트 문단을 넣었다. 인덱스가 비어 있으면 모든 질문이 키워드로 대체된다.
4. `AI_AUTH_MODE`가 `oidc`다(비워 두면 `oidc`). AWS(ECS)에서는 `task_role`이다. `api_key` 모드에서는 Data API를 부를 수 없어 키워드로 대체된다.
5. MEG-306에서 사람이 켜기로 정했다.

조건이 빠져도 질문은 실패하지 않는다. 키워드 결과로 답하고 실행 기록에 `note-hybrid-v1:fallback`이 남는다.

### 켜면 바뀌는 것

| 대상 | 꺼짐(기본) | 켜짐 |
|---|---|---|
| E29 노트 근거 검색 | 키워드(`note-keyword-v1`) | 질문 원문만 서울 Titan V2로 임베딩해 Aurora에서 가까운 문단 20개를 받고, 키워드 상위 20과 합쳐 상위 5를 고른다(`note-hybrid-v1`). 코사인 유사도 0.35 미만인 의미 후보는 버린다 |
| 모델에 보내는 문단 원문 | Supabase의 지금 공개 노트 문단 | 같다. Aurora에는 원문이 없다. 의미 후보의 `(note_id, text_hash)`가 지금 문단과 맞지 않으면 버린다 |
| 의미 검색 실패(3초 초과, 스로틀링, 권한·설정 누락, 빈 인덱스) | 해당 없음 | 키워드 결과로 답한다. 턴은 실패하지 않고 `note-hybrid-v1:fallback`이 기록된다 |
| 턴 실행 기록 `ai_turns.retrieval_version` | `note-keyword-v1` | `note-hybrid-v1` 또는 `note-hybrid-v1:fallback` |
| 응답(E27~E32)과 화면 | 변화 없음 | 변화 없음 |

- 위키 플래그 `CS_AGENT_WIKI_ENABLED`가 켜져 있으면 위키 검색이 이긴다. 이 플래그는 무시하고 로그에 `note_hybrid_flag=ignored`를 남긴다(기술 검토 T7).
- 노출 중단 `CS_AGENT_DISABLED`가 먼저다. 그것이 켜져 있으면 E27·E29가 503이다.
- PR 미리보기 배포(Preview인데 브랜치가 `staging`이 아님)는 플래그가 켜져 있어도 AWS를 부르지 않고 키워드로 대체한다.
- 대화 주제와 선택 문맥 원문은 의미 검색 질의에 넣지 않는다. 키워드 검색은 지금처럼 주제를 쓴다.
- 플래그는 요청마다 본다. 바꾼 값은 새 배포부터 반영된다.

### 값 규칙

- `1`·`true`·`yes`·`on`일 때만 켜짐이다. 대소문자와 앞뒤 공백은 무시한다. 켤 때는 `1`을 쓴다.
- 비우거나 그 밖의 값(잘못 쓴 값 포함)은 모두 꺼짐이다. 위키 플래그와 같은 규칙이다.

### 켜는 순서

1. 위 "켜기 전 조건"을 확인한다.
2. Vercel 프로젝트의 **Settings → Environment Variables**에서 `CS_AGENT_NOTE_HYBRID_ENABLED`를 `1`로 등록한다. 비밀값이 아니므로 타입은 Config로 둔다. 화면용 값은 없다.
3. 환경을 고른다. 운영은 **Production**, 스테이징은 **Preview**의 Git Branch `staging`이다. 스테이징에서 먼저 켜고 확인한다.
4. 그 환경의 새 배포를 만든다(위 "CS Agent 노출 중단"의 켜는 순서 3번과 같다).
5. 아래 "적용 확인"을 한다.
6. 환경, 시각, 배포 ID, 확인 결과를 내부 배포 기록과 MEG-306에 남긴다. 값과 쿠키는 기록하지 않는다.

### 끄는 순서

1. 같은 환경에서 `CS_AGENT_NOTE_HYBRID_ENABLED`를 지우거나 `0`으로 바꾼다. `NRAG_*` 값은 그대로 둬도 된다(플래그가 꺼져 있으면 읽지 않는다).
2. 켜는 순서의 4~6번을 똑같이 한다. 이번에는 아래 확인에서 꺼짐 결과가 나와야 한다.

### 적용 확인

응답에는 검색 방식이 나오지 않는다. 그래서 질문을 하나 보낸 뒤 서버 쪽 기록으로 확인한다. 이 확인은 생성 모델을 한 번 부르므로 AI 사용 한도를 쓴다.

1. 새 배포가 그 환경의 현재 배포가 됐는지 Vercel에서 확인한다.
2. 그 환경에 로그인해 공개 노트에서 "AI에게 질문"으로 질문을 하나 보낸다.
3. Vercel 런타임 로그에서 그 요청의 `stage=retrieve` 줄을 본다.

| 로그 | 뜻 |
|---|---|
| `stage=retrieve mode=hybrid … rows=… stale=… below=… semantic=… paragraphs=… ms=…` | 켜짐. 의미 검색이 됐다. `stale`은 지금 노트와 맞지 않아 버린 수, `below`는 기준값 미만이라 버린 수다 |
| `stage=retrieve mode=hybrid_fallback reason=… step=… code=…` | 켜짐. 의미 검색이 안 돼 키워드로 답했다. `reason`은 `timeout`·`throttled`·`access_denied`·`not_found`·`config_missing`·`blocked_environment`·`empty`·`stale`·`invalid_response`·`error` 중 하나다 |
| `stage=retrieve notes=… paragraphs=…`(`mode` 없음) | 꺼짐. 키워드 검색이다 |

- 로그에는 개수·시간·오류 코드만 있다. 질문·문단 원문·ARN은 남지 않는다.
- DB로 볼 때는 `ai_turns.retrieval_version`의 개수만 센다. 원문 열은 읽지 않는다.

**검증 상태:** 플래그와 대체 경로는 단위 테스트(`backend/tests/test_agent_hybrid_search.py`)로만 확인했다. 실제 Data API의 `vector` 캐스팅, Aurora `<=>` 코사인 값이 로컬 측정과 같은지, 도쿄 → 서울 지연은 스테이징에서 확인해야 한다(Aurora 설계 v0.3 9절).


## 프론트 헬스체크 사용법

동일 출처의 상대경로 `GET /api/health`를 호출한다. 인증 쿠키나 DB·Auth·AI 자격증명은 필요하지 않다. 단, Production의 서버 기동 설정은 충족해야 한다.

```ts
const response = await fetch('/api/health', { cache: 'no-store' })
const body = await response.json()
const healthy = response.status === 200 && body.status === 'ok'
```

기존 프론트 코드에서는 공통 `apiFetch`를 사용한다.

```ts
apiFetch<{ status: string }>('/api/health')
```

정상 응답은 `200 {"status":"ok"}`, `Cache-Control: private, no-store`다. API 서버가 응답한다는 의미이며 DB·Auth·AI 연결, 로그인, 제품 API의 정상 동작을 보장하지 않는다. 기존 `/health`는 호환용이고 신규 연동은 `/api/health`를 사용한다.

### 실제 배포 확인

1. 내부 배포 기록에서 검증할 환경의 주소와 커밋을 확인한다.
2. 보호된 배포는 Vercel 로그인 또는 권한자가 발급한 공유 링크로 접근한다. 공유 링크·우회 토큰을 공개 저장소나 로그에 남기지 않는다. 접근 권한이 없다는 이유로 보호 설정을 해제하지 않는다.
3. `<staging-origin>/dev/foundation` 또는 검증 대상 출처의 같은 경로를 연다.
4. 응답 출처가 **실제 백엔드**인지 확인한다. `VITE_API_MOCK=true`의 가짜 `ok`는 연결 증거가 아니다. Vite 환경변수는 빌드에 반영되므로 변경 후 새 빌드가 필요하다.
5. 브라우저 Network에서 `/api/health`의 요청 출처, HTTP 200, JSON 본문, 캐시 헤더를 확인한다. 인증 페이지 HTML을 성공 응답으로 세지 않는다.
6. 첫 화면과 `/dev/foundation` 새로고침도 확인한다. 화면 렌더링을 확인하지 못했다면 HTTP 확인과 구분해 기록한다. 데모의 다른 미구현 API에서 발생하는 오류는 헬스체크와 별도로 기록한다.

로그인 보호가 없는 주소 또는 별도로 접근이 승인된 환경에서는 다음처럼 HTTP 응답을 확인할 수 있다. 일반 `curl`에는 브라우저의 Vercel 로그인 세션이 전달되지 않는다.

```bash
curl -i '<staging-origin>/api/health'
```

### 실패 시 확인 순서

| 증상 | 확인할 항목 |
|---|---|
| 로그인 화면·리다이렉트·접근 거부 | Vercel 배포 보호와 접근 권한. 앱의 인증 오류와 구분 |
| 500 / `FUNCTION_INVOCATION_FAILED` | 함수 Runtime Logs와 서버 시작 오류. Production의 `ALLOWED_ORIGINS` 누락·형식 검사 |
| `/api/health`에서 404 또는 HTML | 배포 커밋, 루트 `vercel.json`, `/api` 경로 보존, 실제 요청 주소 |
| 헬스체크는 성공하나 상태 변경 API 실패 | 해당 환경의 `ALLOWED_ORIGINS`, 실제 Origin, API별 인증·외부 의존성 |
| 화면만 `ok`, 네트워크 요청 없음 | `VITE_API_MOCK`와 현재 빌드의 응답 출처 |

Ready 상태는 빌드 완료를 나타내며 함수 호출 성공을 보장하지 않는다. 설정을 수정한 뒤 올바른 환경으로 재배포하고 동일 검증을 반복한다. 장애 시 사람 운영자가 알려진 정상 배포와 변경 내용을 확인해 복구를 결정하며, 프론트·백엔드 배포 복구가 DB 변경까지 되돌리지는 않는다.

## 검증 상태와 남은 작업

2026-10-29 내부 작업 기록 기준으로 운영·스테이징의 Supabase 스키마 구성과 `ALLOWED_ORIGINS`·`SUPABASE_URL`·`SUPABASE_SECRET_KEY`의 환경별 등록이 확인됐다. 재배포 후 두 환경 모두 Ready 및 `/api/health`의 200 JSON 응답을 확인했다. 이전에 기록된 Production의 `ALLOWED_ORIGINS` 누락 장애는 해소됐다.

실제 Vercel 백엔드의 DB 조회, Secret Key 유효성, Auth 설정·로그인 흐름 및 AI 필수 환경변수·연결은 아직 검증 완료로 기록하지 않았다. 전체 완료 여부는 이 항목들과 사람의 수락을 포함해 판단한다.

이 문서의 작성 또는 병합은 위 작업의 완료 선언이 아니다. 최신 상태는 내부 배포 기록에서 확인하고, 운영 설정과 재배포 후 검증 증거가 모인 뒤 사람이 해당 이슈의 완료를 수락한다. 플랫폼 정책의 공식 문서는 Context7과 원문으로 2026-10-28 확인했다.

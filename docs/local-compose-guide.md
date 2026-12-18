# Docker Compose로 로컬 앱 실행하기

프런트·백엔드 담당자 공통 안내다. 기존 Supabase CLI가 Auth·REST·Postgres와 DB 볼륨을 관리하고, Compose는 React(Vite)·FastAPI만 관리한다. PostgreSQL을 별도 설치하거나 Supabase를 중복 실행하지 않는다. 운영·Preview 배포용 구성은 아니다.

## 처음 준비

Git, Node.js 24(npx), uv(Python 3.12), Docker Desktop Linux 컨테이너와 Docker Compose가 필요하다. 앱 의존성은 이미지 안에 설치하지만 DB 준비 도구에는 호스트 Node·uv가 필요하다. 원격 Supabase 계정·키는 필요 없다. 본인 티켓의 전용 clone/worktree에서 진행한다.

```powershell
# 저장소 루트
docker compose version
cd backend
uv sync --frozen --python 3.12
uv run python -m scripts.local_compose setup
```

setup은 새 폴더에서 격리된 DB 설정·서비스 시작·합성 fixture·연결 점검을 수행하고 앱을 빌드한다. 첫 빌드는 다운로드 때문에 몇 분 걸릴 수 있다. 이미 로컬 환경 파일이 있는 폴더에서는 fixture를 덮어쓰지 않는다. DB 포트를 바꾸려면 **새 작업 폴더에서만** `setup --base-port 57320`처럼 지정한다. 기존 설정의 포트는 변경하지 않는다.

준비 후 **http://localhost:5173/login**을 연다. 기존 [합성 계정 안내](backend-local-guide.md)의 operator@example.test와 `.local-backend/.env`의 LOCAL_TEST_PASSWORD로 로그인한다. 키·비밀번호·쿠키·환경 파일을 로그나 채팅에 붙이지 않는다.

## 실제 연결 확인

브라우저 → Vite → Compose backend → 같은 worktree의 Supabase로 연결된다. 공개 앱 포트는 127.0.0.1:5173뿐이며 backend 8000은 Docker 내부에서만 사용한다. /api 프록시·Origin localhost:5173·Secure/HttpOnly 쿠키를 유지한다. 브라우저 주소를 127.0.0.1로 바꾸지 않는다.

1. 로그인 후 `/api/me`의 authenticated=true와 역할을 확인한다. health 성공만으로 DB/Auth 정상으로 판단하지 않는다.
2. 담당 기능의 승인된 AC를 실제 API로 확인한다. 계정 발급 화면은 그 화면이 구현된 커밋이 필요하다. mock 성공이나 다른 PR의 화면을 현재 main 검증으로 기록하지 않는다.
3. 초기 데이터·행 수는 기존 공통 가이드를 따른다. API로 추가한 데이터가 아래 종료·재시작 후에도 남는지 확인한다.

## 수정·재시작·종료

아래 명령은 모두 backend 폴더에서 실행한다.

```powershell
# 소스 변경 후 재빌드·실행, 멈춘 DB도 시작
uv run python -m scripts.local_compose up
# 앱만 종료, DB는 계속 실행
uv run python -m scripts.local_compose down
# 앱과 이 작업 폴더의 Supabase 종료, DB 데이터 유지
uv run python -m scripts.local_compose stop
```

소스를 이미지에 복사하므로 저장만으로 컨테이너에 반영되지 않는다. 수정 후 up을 실행한다. stop → up은 데이터를 초기화하지 않는다. Compose는 Supabase 네트워크·DB 볼륨을 소유하지 않는다. `down -v`, Docker 전체 정리, 원격 `db reset --linked`는 사용하지 않는다.

데이터 초기화는 별도 작업이다. 결과를 먼저 기록한 뒤 기존 `local_backend fixture → check`를 실행한다. fixture는 예약 데이터와 기본 네 계정을 복원하지만 E24 추가 계정을 지우지 않는다. 추가 계정은 공통 계정 정리 가이드가 포함된 커밋에서 지정 UUID로 정리하거나 기존 가이드의 새 worktree 재생성 절차를 따른다. 고객 자료는 넣지 않는다.

## 운영 이미지 확인 (MEG-331)

`backend/Dockerfile`과 `frontend/Dockerfile`은 단계가 둘이다. Compose의 기본 앱은 `dev` 단계를 쓰고, 배포에 쓸 수 있는 운영 이미지는 `prod` 단계다. 배포 대상(ECS·App Runner 등)과 배포 절차는 아직 정하지 않았다(MEG-302). 운영은 지금도 Vercel이 소스에서 빌드한다.

| 단계 | 백엔드 | 프런트엔드 |
|---|---|---|
| `dev` | uvicorn, 이전 `Dockerfile.local`과 같다 | Vite 개발 서버, 이전 `Dockerfile.dev`와 같다 |
| `prod` | 가상환경만 옮긴 python slim, uid 10001로 실행, 8000 포트 | 빌드 결과를 nginx(비root, 8080 포트)로 낸다. `/api/*`·`/health`는 `API_UPSTREAM`으로 넘기고 나머지 깊은 경로는 `index.html`이다(`vercel.json`과 같은 규칙) |

backend 폴더에서 실행한다.

```powershell
# dev 앱은 그대로 두고, 같은 Supabase에 붙은 운영 이미지를 127.0.0.1:8080에 띄운다
uv run python -m scripts.local_compose prod
```

http://localhost:8080/login 에서 dev와 같은 합성 계정으로 로그인한다. localhost 쿠키는 포트를 가리지 않아 dev(5173)와 prod(8080)가 세션을 공유하고, 한쪽 로그인이 다른 쪽 세션을 바꾼다. prod 확인은 별도 브라우저 프로필(또는 시크릿 창)에서 하고, `/api/me`를 보기 전에 prod 로그인 요청이 성공했는지 먼저 본다. 운영 이미지 백엔드는 출처 `http://localhost:8080`만 받는다. `APP_ENV`를 정하지 않으면 시작하지 않으므로 Compose가 `local`을 넣는다(MEG-338). `down`과 `stop`은 운영 이미지도 함께 내린다.

프런트 운영 이미지는 `API_UPSTREAM`을 `http://host[:port]` 형식으로만 받는다. https 업스트림은 인증서 검증을 붙이기 전까지 받지 않는다. 끝에 `/`나 경로가 있으면 nginx가 `/api/` 접두어를 잘라 내므로 컨테이너가 시작하지 않는다. nginx는 시작할 때 백엔드 주소를 한 번 찾으므로, Compose는 백엔드가 새로 만들어지면 프런트도 다시 시작한다.

프런트 운영 이미지는 접근 방식 `SITE_ACCESS`를 반드시 정해야 시작한다(MEG-344). 기본값을 두지 않아, 빠뜨렸을 때 스테이징이 누구에게나 열리지 않는다.

| `SITE_ACCESS` | 쓰는 곳 | 동작 |
|---|---|---|
| `public` | 운영, 로컬 Compose | 비밀번호를 묻지 않는다 |
| `password` | 스테이징 | 화면과 `/api/*`에 공용 비밀번호를 묻는다(사용자 이름 `cs`). `/health`는 묻지 않는다(ALB 상태 확인) |

- nginx 앞의 상태 확인(ALB, ECS, Compose)은 `/health`를 쓴다. 스테이징에서 `/api/health`는 401이다.

- `password`에는 `SITE_PASSWORD`(16\~128자, 한 줄)와 `SITE_BYPASS_TOKEN`(영문·숫자·`_`·`-` 32\~128자)이 있어야 한다. 둘 다 비밀값이다. AWS에서는 Secrets Manager에서 넣는다(MEG-302 분할안 4번).
- `X-Staging-Access` 헤더에 우회 값을 보낸 요청은 비밀번호 없이 통과한다. 노트 동기화가 쓴다. 비교는 대소문자를 가린다.
- 비밀번호는 시작할 때 SHA-512 crypt로 바꿔 컨테이너 안 파일에만 둔다. 우회 값은 비교를 위해 nginx 설정(`conf.d/00-site-access.conf`, 권한 0600)에 평문으로 들어간다. 컨테이너 안에서 `nginx -T`를 실행하거나 ECS Exec로 들어가면 보인다. 비밀번호·우회 값·`Authorization`은 백엔드로 넘기지 않는다.
- `/health`는 비밀번호를 묻지 않는 대신 백엔드에 늘 `/health`로만 넘긴다. `/api/x/../../health` 같은 주소로 다른 API를 부를 수 없다.
- 모든 응답에 보안 헤더(HSTS, `nosniff`, `frame-ancestors 'none'`·`X-Frame-Options`, Referrer·권한 정책)를 붙인다(`frontend/nginx/snippets/security-headers.conf`).
- 화면은 배포로 옛 화면 조각을 찾지 못하면 한 번만 새로고침한다(`frontend/src/staleChunkReload.ts`). Vercel 운영에도 같이 들어간다. 저장하지 않은 변경이 있는 화면(노트 편집)은 새로고침하지 않고 화면의 기존 오류 처리에 맡긴다.
- 시험: `backend/tests/test_nginx_prod.py`가 Dockerfile의 `nginx` 단계(화면 파일을 뺀 운영 nginx)를 빌드해 실제 컨테이너로 확인한다. Docker가 없으면 건너뛴다.

- 비밀값은 이미지에 없다. 백엔드는 실행할 때 환경변수로 받고(`.local-backend/compose-backend.env`), 프런트의 `VITE_*`는 빌드 인자로 받아 브라우저에 그대로 노출된다. 비밀값을 `VITE_*`에 넣지 않는다.
- 프런트 플래그(`VITE_CS_AGENT_DISABLED`·`VITE_CS_AGENT_WIKI_ENABLED`·`VITE_GUIDES_ENABLED`)는 빌드 인자다. 값을 바꾸면 이미지를 다시 빌드한다.
- Vercel 밖이라 생기는 차이: 이 이미지에는 Vercel OIDC 토큰도 ECS 태스크 역할도 없어 AI 호출은 확인하지 못한다. 백엔드는 nginx 뒤에 있어 요청 제한이 모든 사용자를 nginx 주소 하나로 센다. 실제 배포 전에 MEG-302에서 처리한다.

## 설정과 문제 해결

- `.local-backend/compose-backend.env`는 검증한 로컬 연결에서 생성한다. backend용 URL·키·Origin만 들어가고 테스트 비밀번호는 전달하지 않는다. 직접 편집하지 않는다.
- `docker compose config`, `docker inspect` 전체 출력에는 키가 포함될 수 있다. 공유하지 않는다. 보조 도구는 실패 원문을 숨긴다.
- Docker 실패: Desktop 실행·Linux 모드·로컬 context를 확인한다. 원격 DOCKER_HOST/DOCKER_CONTEXT는 거부한다.
- 빌드 실패: 레지스트리 연결·디스크 여유를 확인한다. 키 없는 빌드 단계만 별도 진단할 수 있다. 루트에서 `docker build --target dev backend` 또는 `docker build --target dev frontend`를 실행한다. 운영 이미지는 `--target prod`다.
- 시작 실패: 5173 충돌·Docker 자원을 확인한다. 다른 세션의 서버는 강제 종료하지 않는다. 부분 시작은 down으로 이 프로젝트 앱만 정리한다.
- DB/네트워크 불일치: 현재 worktree에서 local_backend check를 실행한다. 다른 폴더의 .env를 복사하지 않는다.
- 스키마 변경: prepare는 마이그레이션을 복사한다. 새 worktree에서 setup으로 다시 준비한다. 앱 up만으로 스키마를 갱신하지 않는다.
- 403/세션 문제: localhost:5173과 실제 API 모드를 확인하고 쿠키 보안 속성을 끄지 않는다.

OS·버전·커밋, setup·로그인·기능 시험·stop/up 데이터 보존 결과를 Linear에 기록한다. 팀원 PC 재현과 Codex 환경 검증은 구분한다.

이번 환경의 직접 검증 결과와 미검증 범위는 [검증 기록](local-compose-verification.md)을 참고한다.

설계 참고: [Compose 외부 네트워크](https://docs.docker.com/compose/how-tos/networking/), [환경 파일](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/). 환경 파일은 backend 런타임에만 전달하고 이미지 빌드 문맥에서 비밀 파일을 제외한다.

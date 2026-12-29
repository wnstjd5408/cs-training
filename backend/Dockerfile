# 백엔드(FastAPI) 이미지. 단계별 용도(MEG-331):
# - dev: compose.yaml이 쓰는 로컬 실행용. 이전 Dockerfile.local과 같은 동작이다.
# - prod: 배포 대상과 무관한 운영용. uv와 빌드 도구 없이 가상환경만 옮기고 root가 아닌 사용자로 실행한다.
# 비밀값은 이미지에 넣지 않는다. SUPABASE_* 등은 실행할 때 환경변수로 받는다(.dockerignore가 .env를 막는다).
FROM ghcr.io/astral-sh/uv:0.12.23 AS uv

FROM python:3.12-slim AS base
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev
COPY app ./app
COPY evals ./evals
# stg 시험 도구만 넣는다(.dockerignore). stg가 아니면 실행을 거부한다(MEG-371).
COPY scripts ./scripts
ENV PATH="/app/.venv/bin:$PATH"

FROM base AS dev
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]

FROM python:3.12-slim AS prod
# APP_ENV의 빈 값은 앱이 거부한다(app/config.py). 실행할 때 local·stg·prd를 넣지 않으면 시작하지 않는다(MEG-338).
ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    APP_ENV=""
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin app
WORKDIR /app
COPY --from=base /app /app
USER 10001
EXPOSE 8000
# 헬스체크는 /api/health다. 컨테이너 오케스트레이터(Compose·ECS 등)에서 이 경로를 쓴다.
# uvicorn 접근 로그는 사용자 IP와 전체 주소를 남기므로 끈다. 접근 로그는 앱이 경로 틀로 남긴다(app/middleware.py).
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-server-header", "--no-access-log"]

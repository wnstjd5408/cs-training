# 프런트엔드(React, Vite) 이미지. 단계별 용도(MEG-331):
# - dev: compose.yaml이 쓰는 로컬 개발 서버. 이전 Dockerfile.dev와 같은 동작이다.
# - prod: 빌드 결과를 nginx(root가 아닌 사용자, 8080 포트)로 내보내는 운영용. /api는 API_UPSTREAM으로 넘긴다.
#   SITE_ACCESS(public|password)를 반드시 정해야 시작한다(nginx/16-site-access.sh, MEG-344).
# - nginx: prod에서 화면 파일만 뺀 단계. nginx 설정 시험(backend/tests/test_nginx_prod.py)이 빠르게 빌드해 쓴다.
# VITE_* 값은 빌드할 때 화면 코드에 그대로 들어가 브라우저에 노출된다. 비밀값을 넣지 않는다.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS dev
COPY . .
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "5173", "--strictPort"]

FROM deps AS build
COPY . .
# 운영 빌드는 실제 API를 쓴다. 플래그는 환경마다 백엔드 짝과 같은 값으로 넘긴다(docs/architecture.md 환경변수 표).
ARG VITE_CS_AGENT_DISABLED=
ARG VITE_CS_AGENT_WIKI_ENABLED=
ARG VITE_GUIDES_ENABLED=
ENV VITE_API_MOCK=false \
    VITE_CS_AGENT_DISABLED=${VITE_CS_AGENT_DISABLED} \
    VITE_CS_AGENT_WIKI_ENABLED=${VITE_CS_AGENT_WIKI_ENABLED} \
    VITE_GUIDES_ENABLED=${VITE_GUIDES_ENABLED}
RUN npm run build

FROM nginxinc/nginx-unprivileged:stable-alpine AS nginx
# 이미지 기본 설정 대신 templates의 설정을 쓴다. 시작할 때 API_UPSTREAM 값을 채워 conf.d에 쓴다.
RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
# API_UPSTREAM 형식 검사. 템플릿 치환(20-envsubst) 전에 실행되고, 실패하면 컨테이너가 시작하지 않는다.
COPY --chmod=0755 nginx/15-check-api-upstream.sh /docker-entrypoint.d/15-check-api-upstream.sh
# 접근 방식(스테이징 비밀번호) 설정. 15와 같이 템플릿 치환 전에 실행되고, 실패하면 컨테이너가 시작하지 않는다.
COPY --chmod=0755 nginx/16-site-access.sh /docker-entrypoint.d/16-site-access.sh
COPY nginx/snippets/ /etc/nginx/snippets/
ENV API_UPSTREAM=http://backend:8000
EXPOSE 8080

FROM nginx AS prod
COPY --from=build /app/dist /usr/share/nginx/html

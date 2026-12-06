#!/bin/sh
# API_UPSTREAM은 scheme://host[:port]만 받는다(MEG-331).
# 끝에 /나 경로가 붙으면 nginx가 그것을 바꿀 URI로 보고 /api/ 접두어를 잘라 낸다.
# 그러면 /api/me가 /me로 가고, 헬스체크만 /health로 통과해 잘못된 설정을 놓친다. 시작 단계에서 막는다.
set -eu
case "${API_UPSTREAM:-}" in
  http://*|https://*) ;;
  *) echo "API_UPSTREAM must start with http:// or https://" >&2; exit 1 ;;
esac
rest="${API_UPSTREAM#*://}"
case "$rest" in
  ""|*/*|*\?*|*#*) echo "API_UPSTREAM must be scheme://host[:port] without a path or trailing slash" >&2; exit 1 ;;
esac

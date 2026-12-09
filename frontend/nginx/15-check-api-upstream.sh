#!/bin/sh
# API_UPSTREAM은 http://host[:port]만 받는다(MEG-331).
# 끝에 /나 경로가 붙으면 nginx가 그것을 바꿀 URI로 보고 /api/ 접두어를 잘라 낸다.
# 그러면 /api/me가 /me로 가고, 헬스체크만 /health로 통과해 잘못된 설정을 놓친다. 시작 단계에서 막는다.
set -eu
# https는 받지 않는다. nginx는 기본으로 업스트림 인증서를 검증하지 않아, 검증 설정 없이 https를 쓰면
# 로그인 정보와 세션 쿠키를 확인되지 않은 상대에게 보낼 수 있다. 검증을 붙일 때 함께 연다(MEG-302).
# 여러 줄 값은 grep이 한 줄만 맞아도 통과하므로 먼저 막는다.
case "${API_UPSTREAM:-}" in
  *'
'*) echo "API_UPSTREAM must be a single line" >&2; exit 1 ;;
esac
case "${API_UPSTREAM:-}" in
  http://*) ;;
  *) echo "API_UPSTREAM must start with http:// (https upstream is not supported yet)" >&2; exit 1 ;;
esac
# 나머지는 host[:port]만 허용한다. 경로·끝 슬래시·쿼리와 함께 user:password@도 여기서 막는다.
# 오류 메시지에 값을 넣지 않는다(잘못 넣은 비밀번호가 로그에 남지 않게 한다).
hostport="${API_UPSTREAM#http://}"
if ! printf '%s' "$hostport" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$'; then
  echo "API_UPSTREAM must be http://host[:port] without credentials, a path or a trailing slash" >&2
  exit 1
fi

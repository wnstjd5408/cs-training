#!/bin/sh
# 접근 방식(MEG-344). SITE_ACCESS는 반드시 정한다. 빠뜨렸을 때 스테이징이 누구에게나 열리지 않게 기본값을 두지 않는다.
# - public: 비밀번호를 묻지 않는다(운영, 로컬).
# - password: 공용 비밀번호(SITE_PASSWORD)를 묻는다(스테이징). 사용자 이름은 cs다.
#   우회 값(SITE_BYPASS_TOKEN)을 X-Staging-Access 헤더로 보낸 요청은 비밀번호 없이 통과한다(노트 동기화).
# 결과는 nginx가 http 단계에서 읽는 conf.d/00-site-access.conf와 비밀번호 파일이다. 오류 메시지에 값을 넣지 않는다.
set -eu
conf=/etc/nginx/conf.d/00-site-access.conf
users=/etc/nginx/site-access.htpasswd
rm -f "$conf" "$users"

fail() {
  echo "$1" >&2
  exit 1
}

case "${SITE_ACCESS:-}" in
  public)
    # $site_auth_realm이 off면 auth_basic이 아무것도 묻지 않는다.
    printf 'map $uri $site_auth_realm {\n    default off;\n}\n' > "$conf"
    ;;
  password)
    password="${SITE_PASSWORD:-}"
    token="${SITE_BYPASS_TOKEN:-}"
    case "$password" in
      *'
'*) fail "SITE_PASSWORD must be a single line" ;;
    esac
    if [ "${#password}" -lt 16 ] || [ "${#password}" -gt 128 ]; then
      fail "SITE_PASSWORD must be 16 to 128 characters"
    fi
    # 우회 값은 nginx 설정에 그대로 들어가므로 따옴표·공백·세미콜론이 없는 글자만 받는다.
    # grep은 한 줄만 맞아도 통과하므로 여러 줄 값(끝의 줄바꿈 포함)을 먼저 막는다.
    case "$token" in
      *'
'*) fail "SITE_BYPASS_TOKEN must be a single line" ;;
    esac
    if ! printf '%s' "$token" | grep -Eq '^[A-Za-z0-9_-]{32,128}$'; then
      fail "SITE_BYPASS_TOKEN must be 32 to 128 characters of A-Z, a-z, 0-9, _ or -"
    fi
    # 비밀번호는 SHA-512 crypt로만 저장한다. 표준 입력으로 넘겨 명령 인자(프로세스 목록)에 남지 않게 한다.
    hash="$(printf '%s' "$password" | mkpasswd -m sha512 -P 0)" || fail "could not hash SITE_PASSWORD"
    case "$hash" in
      '$6$'*) ;;
      *) fail "could not hash SITE_PASSWORD" ;;
    esac
    (umask 077 && printf 'cs:%s\n' "$hash" > "$users")
    # map의 일반 문자열 비교는 대소문자를 가리지 않는다. 대소문자를 가리는 정규식(~)으로 값 전체를 비교한다.
    (umask 077 && printf 'map $http_x_staging_access $site_auth_realm {\n    default "CS Training staging";\n    "~^%s$" off;\n}\n' "$token" > "$conf")
    ;;
  *)
    fail "SITE_ACCESS must be public or password"
    ;;
esac

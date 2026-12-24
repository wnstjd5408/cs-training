"""세션 만료 시각 서명과 속도 제한 키 해시 (MEG-353).

SESSION_SIGNING_KEY로 서명한다. 값이 없으면 SUPABASE_SECRET_KEY를 쓴다(분리하기 전과 같은 결과).
AUTH_PROVIDER=cognito면 대신하지 않고 오류를 낸다(MEG-360).
키를 바꾸면 옛 키로 서명한 리프레시 쿠키는 거절되고, 속도 제한도 새로 센다.
키는 부를 때 환경변수에서 읽고 보관하지 않는다. 오류에는 변수 이름만 쓴다.
"""

import hashlib
import hmac
import os

from app.config import AUTH_PROVIDER_COGNITO, ConfigError, auth_provider_name, deployed_outside_vercel

SESSION_SIGNING_KEY = "SESSION_SIGNING_KEY"
_FALLBACK_KEY = "SUPABASE_SECRET_KEY"
# 무작위 32바이트를 hex나 base64로 적으면 43자 이상이다. 자기 쿠키로 키를 추측해 볼 수 있으므로 짧은 값은 막는다.
_MIN_KEY_LENGTH = 32


def _signing_key() -> str:
    # 시크릿에 값을 넣을 때 붙은 줄바꿈으로 키가 달라지지 않게 앞뒤 공백을 뺀다.
    key = os.environ.get(SESSION_SIGNING_KEY, "").strip()
    if not key and auth_provider_name() == AUTH_PROVIDER_COGNITO:
        raise ConfigError(f"{SESSION_SIGNING_KEY} is not set")
    key = key or os.environ.get(_FALLBACK_KEY)
    if not key:
        raise ConfigError(f"{SESSION_SIGNING_KEY} or {_FALLBACK_KEY} is not set")
    return key


def keyed_hash(value: str) -> str:
    """이메일·IP 같은 원문 대신 저장할 키이자 세션 쿠키의 서명. 서버만 아는 키를 쓰므로 값을 되돌려 추측하기 어렵다."""
    return hmac.new(_signing_key().encode(), value.encode(), hashlib.sha256).hexdigest()[:32]


def check_signing_key() -> None:
    """stg·prd에서 SESSION_SIGNING_KEY가 있는데 비었거나 짧으면 시작을 막는다. cognito면 어느 환경에서든 확인한다.

    변수가 아예 없으면 통과한다(기존 키를 쓴다). 빈 값까지 통과시키면 시크릿을 잘못 넣어도 옛 키로 조용히 돈다.
    cognito에서 변수가 없는 경우는 check_required_settings가 막는다.
    """
    key = os.environ.get(SESSION_SIGNING_KEY)
    checked = deployed_outside_vercel() or auth_provider_name() == AUTH_PROVIDER_COGNITO
    if key is not None and checked and len(key.strip()) < _MIN_KEY_LENGTH:
        raise ConfigError(f"{SESSION_SIGNING_KEY} must have at least {_MIN_KEY_LENGTH} characters")

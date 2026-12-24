"""세션·활성·역할 의존성 (API spec v0.2 1.2, 기술 검토 3절).

사용자 식별자는 세션에서만 꺼낸다. 권한 판단은 profiles 표가 원본이고, 쿠키나
user_metadata 같은 사용자가 고칠 수 있는 값은 쓰지 않는다.
"""

import logging
from dataclasses import dataclass

from fastapi import Depends, Request

from app.auth_provider import AuthProvider, AuthSession, SessionTokens
from app.cognito_auth import get_cognito_provider
from app.config import AUTH_PROVIDER_COGNITO, REFRESH_COOKIE, SESSION_COOKIE, auth_provider_name
from app.errors import ApiError
from app.net import UNKNOWN_IP, client_ip
from app.session import RefreshCookie, decode_refresh_cookie, has_session_cookie, stage_clear, stage_session
from app.signing import keyed_hash
from app.supabase import SupabaseClient, get_supabase

OPERATOR_ROLE = "operator"

logger = logging.getLogger("app.auth")


@dataclass(frozen=True)
class SessionUser:
    user_id: str
    role: str
    display_name: str | None = None

    @property
    def is_operator(self) -> bool:
        return self.role == OPERATOR_ROLE


def forwarded_ip(request: Request) -> str | None:
    """Auth에 넘길 사용자 IP(Sb-Forwarded-For). 알 수 없으면 넘기지 않는다."""
    ip = client_ip(request)
    return None if ip == UNKNOWN_IP else ip


def get_auth_provider(supabase: SupabaseClient = Depends(get_supabase)) -> AuthProvider:
    """FastAPI 의존성. AUTH_PROVIDER로 고른다(기본 Supabase Auth). Supabase Auth는 DB 클라이언트의 연결을 함께 쓴다.

    get_supabase를 바꿔 끼운 시험은 그 가짜의 auth를 받는다.
    """
    if auth_provider_name() == AUTH_PROVIDER_COGNITO:
        return get_cognito_provider()
    return supabase.auth


def revoke_quietly(auth: AuthProvider, tokens: SessionTokens) -> None:
    """Auth 세션을 끊어 본다. 실패해도 응답은 바꾸지 않고 종류만 남긴다."""
    try:
        auth.revoke_session(tokens)
    except Exception as exc:  # noqa: BLE001 — 응답은 이미 정해졌다
        logger.warning("stage=auth revoke failed: %s", type(exc).__name__)


def refresh_cookie_of(request: Request) -> RefreshCookie | None:
    """이 요청의 리프레시 쿠키. 없거나 서명·만료가 틀리면 None이다."""
    return decode_refresh_cookie(keyed_hash, request.cookies.get(REFRESH_COOKIE))


def refresh_token_to_revoke(request: Request) -> str | None:
    """세션을 끊을 때 액세스 토큰과 함께 넘길 리프레시 토큰. 없으면 None이다.

    쿠키를 읽다 난 오류는 종류만 남기고 None으로 돌린다. 이 값이 없어도 끊을 수 있는 공급자(Supabase)의
    폐기 호출이 쿠키 해석 때문에 빠지지 않게 한다.
    """
    try:
        cookie = refresh_cookie_of(request)
    except Exception as exc:  # noqa: BLE001 — 폐기는 계속한다
        logger.warning("stage=auth refresh cookie unreadable: %s", type(exc).__name__)
        return None
    return cookie.refresh_token if cookie else None


def _refreshed_session(request: Request, auth: AuthProvider) -> AuthSession | None:
    """액세스 토큰이 없거나 거절됐을 때 리프레시 쿠키로 세션을 이어 간다.

    리프레시 쿠키가 없거나 서명·만료가 틀리거나 Auth가 거절하면 None이다. 새 토큰은 같은 만료 시각으로
    쿠키에 다시 싣는다(로그인부터 7일 고정). Auth 장애(SupabaseUnavailable)는 그대로 올려 503이 되고,
    이때 쿠키는 지우지 않는다(다음 요청이 다시 시도한다).
    """
    cookie = refresh_cookie_of(request)
    if cookie is None:
        return None
    session = auth.refresh_session(cookie.refresh_token, forwarded_ip(request))
    if session is None:
        return None
    stage_session(
        request, keyed_hash, session.access_token, session.refresh_token, session.expires_in, cookie.deadline
    )
    return session


def get_session_user(
    request: Request,
    supabase: SupabaseClient = Depends(get_supabase),
    auth: AuthProvider = Depends(get_auth_provider),
) -> SessionUser | None:
    """살아 있는 세션 + 활성 계정이면 사용자를, 아니면 None을 돌려준다.

    세션 없음·만료·무효, 비활성 계정, profiles 없음을 구분하지 않는다. 로그인이 필요 없는
    요청은 이 값이 None이면 비로그인으로 다룬다. 활성 여부는 요청마다 DB로 확인한다.
    액세스 토큰이 만료됐으면 리프레시 쿠키로 한 번 갱신하고, 갱신도 안 되면 세션 쿠키를 지운다.
    비활성·profiles 없음이면 쿠키를 지우고 Auth 세션을 끊는다.
    FastAPI가 한 요청 안에서 이 의존성 결과를 재사용하므로 갱신은 요청당 최대 한 번이다.
    """
    token = request.cookies.get(SESSION_COOKIE)
    user_id = auth.get_auth_user_id(token) if token else None
    refreshed = None
    if user_id is None:
        refreshed = _refreshed_session(request, auth)
        if refreshed is not None:
            token, user_id = refreshed.access_token, refreshed.user_id
    if user_id is None:
        if has_session_cookie(request):
            stage_clear(request)
        return None
    profile = supabase.get_profile(user_id)
    if profile is None or not profile.is_active:
        # 앱 계정이 아니게 됐다(비활성·profiles 없음). 갱신한 쿠키를 싣지 않고 지우며 Auth 세션도 끊는다.
        # 그대로 두면 다시 활성화될 때 옛 세션이 새 로그인 없이 살아난다.
        stage_clear(request)
        refresh_token = refreshed.refresh_token if refreshed is not None else refresh_token_to_revoke(request)
        revoke_quietly(auth, SessionTokens(access_token=token, refresh_token=refresh_token))
        return None
    return SessionUser(user_id=user_id, role=profile.role, display_name=profile.display_name)


def require_login(user: SessionUser | None = Depends(get_session_user)) -> SessionUser:
    if user is None:
        raise ApiError("login_required", stage="auth")
    return user


def require_operator(user: SessionUser = Depends(require_login)) -> SessionUser:
    # 방문자는 위에서 항상 401이고, 로그인한 일반 사용자가 운영자 API를 부르면 403이다.
    if not user.is_operator:
        raise ApiError("forbidden", stage="auth")
    return user

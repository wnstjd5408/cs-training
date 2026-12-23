"""인증 공급자: 로그인·갱신·세션 폐기·사용자 확인·계정 생성·삭제 (MEG-357).

AuthProvider가 인터페이스이고, 구현은 여기의 Supabase Auth와 cognito_auth.py의 Cognito(MEG-360) 둘이다.
AUTH_PROVIDER로 고른다(config.py, auth.py). 세션 타입과 예외는 두 구현이 함께 쓴다.
profiles와 요청 수 제한 카운터는 DB의 일이라 여기에 넣지 않는다(supabase.py).
토큰·이메일·비밀번호·외부 응답 원문은 예외와 로그에 쓰지 않는다.
"""

import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Protocol

import httpx

from app.backend_errors import SupabaseConfigError, SupabaseUnavailable

# Supabase 액세스 토큰(JWT) 모양: base64url 세 구간을 점으로 이은 것. 이 밖의 쿠키 값은 Auth를 부르기 전에
# 무효로 본다. 비ASCII 값은 HTTP 헤더로 만들 수 없어 예외가 되고, 쓰레기 값마다 Auth 왕복이 생기는 것도 막는다.
# 길이 4096은 브라우저 쿠키 크기 한계(약 4KB)와 맞춘 값이다.
_TOKEN_SHAPE = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
_MAX_TOKEN_LENGTH = 4096


class AuthCreationUncertain(SupabaseUnavailable):
    """Auth 생성 결과를 확인하지 못했다. 이 요청이 정한 ID만 복구 대상으로 쓴다."""

    def __init__(self, user_id: str):
        self.user_id = user_id
        super().__init__("auth creation outcome unknown")


class CreatedUserId(str):
    """새 계정의 앱 사용자 ID. 지울 때 쓰는 이름이 다른 공급자(Cognito의 Username)는 그 이름을 cleanup_id에 담는다."""

    cleanup_id: str

    def __new__(cls, user_id: str, *, cleanup_id: str) -> "CreatedUserId":
        value = super().__new__(cls, user_id)
        value.cleanup_id = cleanup_id
        return value


def cleanup_id_of(user_id: str) -> str:
    """create_auth_user가 돌려준 값으로 그 계정을 지울 때 넘길 ID. Supabase는 사용자 ID와 같다."""
    return user_id.cleanup_id if isinstance(user_id, CreatedUserId) else user_id


class AuthRateLimited(Exception):
    """Auth의 호출 한도에 걸렸다. 몇 초 뒤에 다시 해 볼지는 공급자 구현이 정해 넘긴다."""

    def __init__(self, retry_after_seconds: int):
        self.retry_after_seconds = retry_after_seconds
        super().__init__("auth rate limited")


class EmailExists(Exception):
    """Auth가 같은 이메일의 기존 계정을 확인했다."""


class AccountInputRejected(Exception):
    """Auth의 입력 거절. 외부 오류 원문 대신 필드 이름만 보관한다."""

    def __init__(self, field: str):
        self.field = field
        super().__init__(field)


@dataclass(frozen=True)
class AuthSession:
    """Auth가 발급한 세션. 토큰은 쿠키에만 담고 응답 본문·로그에는 남기지 않는다."""

    # 토큰은 repr에서 뺀다. 로그·오류 추적에 값이 찍히지 않게 한다.
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    user_id: str
    # 액세스 토큰이 유효한 초
    expires_in: int


@dataclass(frozen=True)
class SessionTokens:
    """폐기할 세션의 토큰. 쿠키에서 읽은 값이라 하나가 없을 수 있다.

    공급자마다 폐기에 쓰는 토큰이 다르다. Supabase는 액세스 토큰으로, Cognito(RevokeToken)는 리프레시 토큰으로 끊는다.
    """

    access_token: str | None
    refresh_token: str | None

    def __repr__(self) -> str:
        # 토큰이 로그·오류 추적에 찍히지 않게 유무만 보인다.
        return f"SessionTokens(access={self.access_token is not None}, refresh={self.refresh_token is not None})"


class AuthProvider(Protocol):
    """장애는 SupabaseUnavailable(503), 설정 오류는 SupabaseConfigError(500)로 낸다(backend_errors.py)."""

    # revoke_session이 리프레시 토큰으로 끊는지. True면 액세스 토큰이 만료됐어도 갱신하지 않고 바로 끊는다.
    revokes_by_refresh_token: bool

    def sign_in_with_password(self, email: str, password: str, forwarded_for: str | None = None) -> AuthSession | None:
        """맞으면 새 세션, 계정 없음·비밀번호 틀림이면 None이다. 둘을 구분하지 않는다."""

    def refresh_session(self, refresh_token: str, forwarded_for: str | None = None) -> AuthSession | None:
        """리프레시 토큰으로 새 세션을 받는다. 만료·폐기된 토큰이면 None이다."""

    def revoke_session(self, tokens: SessionTokens) -> bool:
        """이 세션 하나만 끊는다. 다른 기기의 세션은 그대로다. 끊지 못했으면(이미 끊겼거나 토큰이 무효·없음) False다."""

    def get_auth_user_id(self, access_token: str) -> str | None:
        """토큰이 살아 있는 세션이면 사용자 id를, 아니면 None을 돌려준다."""

    def create_auth_user(self, email: str, password: str) -> str:
        """운영자 발급 계정을 만들고 사용자 id를 돌려준다. 메일은 보내지 않는다. 지울 때는 cleanup_id_of로 바꿔 쓴다.

        이메일 중복은 EmailExists, 입력 거절은 AccountInputRejected, 호출 한도는 AuthRateLimited,
        결과를 알 수 없으면 AuthCreationUncertain(지울 ID를 담는다)을 낸다.
        """

    def delete_auth_user(self, user_id: str) -> None:
        """발급 중 부분 실패를 보상한다. create_auth_user 결과의 cleanup_id_of나 AuthCreationUncertain에 담은 id만 받는다."""


# 사용자 쪽 거절(비밀번호 틀림·무효 토큰·끊긴 세션)이 올 수 있는 상태. 404는 넣지 않는다(주소 설정 오류).
_AUTH_REJECTED = frozenset({400, 401, 403, 422})
# 거절 상태로 오지만 사용자 잘못이 아니라 프로젝트 설정 문제인 Auth 오류 코드.
# 예: 이메일 로그인이 꺼져 있으면 422 email_provider_disabled가 온다(supabase/config.toml [auth.email]).
_AUTH_CONFIG_ERRORS = frozenset({"email_provider_disabled", "provider_disabled"})


def _auth_error_code(response: httpx.Response) -> str | None:
    """Auth 오류 본문의 error_code. 메시지 원문은 쓰지 않는다. 본문이 JSON 객체가 아니거나 값이 문자열이 아니면 None이다."""
    try:
        value = response.json().get("error_code")
    except (ValueError, AttributeError):
        return None
    return value if isinstance(value, str) else None


def _is_user_rejection(response: httpx.Response, operation: str, extra: frozenset[int] = frozenset()) -> bool:
    """Auth가 이 사용자·토큰을 거절했으면 True, 거절이 아니면 False다. 설정 오류면 예외를 낸다.

    Auth 서버의 거절에는 늘 error_code가 있다(invalid_credentials, bad_jwt, session_not_found,
    refresh_token_not_found 등, 2026-10-29 로컬 Auth로 확인). 게이트웨이가 API 키를 거절하면
    error_code 없이 401 {"message": "Invalid API key"}가 온다(staging으로 확인). 이것을 사용자 거절로
    보면 키가 틀렸을 때 모든 로그인이 "비밀번호 틀림"이 되고 모든 세션 쿠키가 지워지므로 설정 오류로 낸다.
    """
    if response.status_code not in _AUTH_REJECTED and response.status_code not in extra:
        return False
    code = _auth_error_code(response)
    if code is None or code in _AUTH_CONFIG_ERRORS:
        raise SupabaseConfigError(f"auth {operation} status {response.status_code} error_code {code or '-'}")
    return True


class SupabaseAuthProvider:
    """Supabase Auth(/auth/v1). 요청과 공통 오류 처리는 SupabaseClient의 것을 쓴다(secret key, D-007)."""

    revokes_by_refresh_token = False

    def __init__(self, request: Callable[..., httpx.Response], headers: Callable[..., dict[str, str]]):
        self._request = request
        self._headers = headers

    def get_auth_user_id(self, access_token: str) -> str | None:
        """토큰이 살아 있는 세션이면 사용자 id를, 아니면 None을 돌려준다.

        Auth 서버가 세션 유무까지 확인하므로 로그아웃·회수로 끊은 세션이 바로 거부된다.
        """
        if len(access_token) > _MAX_TOKEN_LENGTH or not _TOKEN_SHAPE.fullmatch(access_token):
            return None
        response = self._request("GET", "/auth/v1/user", headers=self._headers(access_token))
        if _is_user_rejection(response, "user"):
            return None
        if response.status_code != 200:
            raise SupabaseUnavailable(f"status {response.status_code}")
        try:
            return str(uuid.UUID(str(response.json().get("id"))))
        except (ValueError, AttributeError):
            return None

    def _token_grant(self, grant_type: str, body: dict[str, str], forwarded_for: str | None) -> AuthSession | None:
        headers = self._headers()
        if forwarded_for:
            # Auth의 IP별 제한이 서버 IP 하나에 몰리지 않게 사용자 IP를 넘긴다. secret key로 부를 때만 쓰이고,
            # 프로젝트 설정(Authentication > Rate Limits > IP Address Forwarding)을 켜야 반영된다.
            headers["Sb-Forwarded-For"] = forwarded_for
        response = self._request("POST", "/auth/v1/token", params={"grant_type": grant_type}, json=body, headers=headers)
        if _is_user_rejection(response, f"token {grant_type}"):
            return None
        if response.status_code != 200:
            # 5xx·일시 상태는 _request가 이미 SupabaseUnavailable로 바꿨다. 남은 4xx는 키·주소 설정 오류다.
            raise SupabaseConfigError(f"auth token {grant_type} status {response.status_code}")
        try:
            data = response.json()
            return AuthSession(
                access_token=str(data["access_token"]),
                refresh_token=str(data["refresh_token"]),
                user_id=str(uuid.UUID(str(data["user"]["id"]))),
                expires_in=int(data["expires_in"]),
            )
        except (ValueError, KeyError, TypeError):
            # 200인데 세션 모양이 아니면 Auth 쪽 이상이다. 본문 원문은 남기지 않는다.
            raise SupabaseUnavailable("malformed auth response") from None

    def sign_in_with_password(
        self, email: str, password: str, forwarded_for: str | None = None
    ) -> AuthSession | None:
        """맞으면 새 세션, 계정 없음·비밀번호 틀림이면 None이다. 둘을 구분하지 않는다."""
        return self._token_grant("password", {"email": email, "password": password}, forwarded_for)

    def refresh_session(self, refresh_token: str, forwarded_for: str | None = None) -> AuthSession | None:
        """리프레시 토큰으로 새 세션을 받는다. 만료·폐기된 토큰이면 None이다.

        Auth는 리프레시 토큰을 한 번 쓰면 새 토큰으로 바꾼다. 새 토큰을 쿠키에 저장하지 못하고 옛 토큰을
        다시 쓰면 Auth가 재사용으로 보고 세션 전체를 끊을 수 있다.
        """
        return self._token_grant("refresh_token", {"refresh_token": refresh_token}, forwarded_for)

    def revoke_session(self, tokens: SessionTokens) -> bool:
        """이 세션 하나(scope=local)를 액세스 토큰으로 끊는다. 리프레시 토큰은 쓰지 않는다.

        이미 끊겼거나 액세스 토큰이 없거나 무효면 False다.
        """
        access_token = tokens.access_token
        if not access_token or len(access_token) > _MAX_TOKEN_LENGTH or not _TOKEN_SHAPE.fullmatch(access_token):
            return False
        response = self._request(
            "POST", "/auth/v1/logout", params={"scope": "local"}, headers=self._headers(access_token)
        )
        if response.status_code in (200, 204):
            return True
        # 404: 사용자가 이미 없다(user_not_found)
        if _is_user_rejection(response, "logout", extra=frozenset({404})):
            return False
        raise SupabaseConfigError(f"auth logout status {response.status_code}")

    def create_auth_user(self, email: str, password: str) -> str:
        """운영자 발급 계정을 만든다. 이메일 확인 메일·초대 메일은 보내지 않는다."""
        user_id = str(uuid.uuid4())
        try:
            response = self._request(
                "POST", "/auth/v1/admin/users", headers=self._headers(), preserve_rate_limit=True,
                json={"id": user_id, "email": email, "password": password, "email_confirm": True},
            )
        except SupabaseUnavailable:
            # 5xx·응답 유실은 서버에서 커밋됐을 수 있다. 새 POST를 자동 재시도하지 않는다.
            raise AuthCreationUncertain(user_id) from None
        if response.status_code in (400, 422):
            code = _auth_error_code(response)
            if code == "email_exists":
                raise EmailExists()
            if code in ("email_address_invalid", "email_address_not_authorized"):
                raise AccountInputRejected("email")
            if code == "weak_password":
                raise AccountInputRejected("initial_password")
        if response.status_code in (401, 403):
            raise SupabaseConfigError("auth create permission denied")
        if response.status_code not in (200, 201):
            raise SupabaseUnavailable(f"auth create status {response.status_code}")
        try:
            returned_id = str(uuid.UUID(str(response.json()["id"])))
            if returned_id != user_id:
                raise ValueError("unexpected user id")
            return user_id
        except (ValueError, KeyError, TypeError):
            raise AuthCreationUncertain(user_id) from None

    def delete_auth_user(self, user_id: str) -> None:
        """발급 중 부분 실패를 보상한다. 일반 계정 회수 API로 노출하지 않는다."""
        response = self._request(
            "DELETE", f"/auth/v1/admin/users/{uuid.UUID(user_id)}",
            headers=self._headers(), json={"should_soft_delete": False},
        )
        if response.status_code not in (200, 204):
            raise SupabaseUnavailable(f"auth delete status {response.status_code}")

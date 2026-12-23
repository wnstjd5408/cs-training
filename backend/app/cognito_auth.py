"""Amazon Cognito 사용자 풀로 하는 인증 (MEG-360). AUTH_PROVIDER=cognito일 때만 쓴다(config.py).

앱의 사용자 ID는 항상 토큰의 `sub`다. `Username`은 앱이 만든 UUID이고 발급 실패를 치울 때만 쓴다.
로그인·계정 생성·삭제는 ECS 태스크 역할로 서명한다. 사용자 확인·갱신·폐기는 토큰이 곧 인가라서 서명하지 않는다.
사용자 잘못으로 확인된 오류만 None·False로 바꾸고, 모르는 오류는 설정 오류로 낸다. 섞이면 설정이 틀렸을 때 모든
로그인이 "비밀번호 틀림"이 되고 세션 쿠키가 모두 지워진다.
토큰·이메일·비밀번호·풀 ID·외부 메시지 원문은 예외와 로그에 쓰지 않는다. 오류 코드만 남긴다.
"""

import base64
import json
import logging
import os
import re
import threading
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, NoReturn

import boto3
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, ParamValidationError

from app.auth_provider import (
    AccountInputRejected,
    AuthCreationUncertain,
    AuthRateLimited,
    AuthSession,
    CreatedUserId,
    EmailExists,
    SessionTokens,
)
from app.backend_errors import AuthConfigError, AuthUnavailable
from app.bedrock import AiCallError, task_role_credentials
from app.config import COGNITO_CLIENT_ID, COGNITO_REGION, COGNITO_USER_POOL_ID, ConfigError

logger = logging.getLogger("app.cognito_auth")

_CONNECT_SECONDS = 3
_READ_SECONDS = 5
# Cognito는 얼마나 기다릴지 알려 주지 않는다. Supabase 구현이 Retry-After가 없을 때 쓰는 값과 같다.
_RATE_LIMIT_RETRY_SECONDS = 60

_REGION_SHAPE = re.compile(r"[a-z]{2}(-[a-z]+)+-[0-9]")
_CLIENT_ID_SHAPE = re.compile(r"[A-Za-z0-9_+]{1,128}")
# 액세스 토큰(JWT) 모양과 길이 상한. auth_provider.py의 Supabase 검사와 같다.
_TOKEN_SHAPE = re.compile(r"[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+")
_MAX_TOKEN_LENGTH = 4096
_CODE_SHAPE = re.compile(r"[A-Za-z0-9._-]{1,80}")

_NOT_AUTHORIZED = "NotAuthorizedException"
# 비밀번호가 맞아도 로그인할 수 없는 계정. 운영자가 손봐야 하므로 종류를 로그에 남긴다.
_ACCOUNT_NOT_READY = frozenset({"UserNotConfirmedException", "PasswordResetRequiredException"})
# 계정이 없다. 클라이언트가 계정 유무를 숨기면(PreventUserExistenceErrors) 로그인에서는 NotAuthorizedException으로 온다.
_USER_GONE = "UserNotFoundException"
_SESSION_ENDED = frozenset({_NOT_AUTHORIZED, _USER_GONE, "RefreshTokenReuseException"})
# RevokeToken은 무효한 토큰에 NotAuthorizedException이 아니라 UnauthorizedException을 낸다.
_NOTHING_TO_REVOKE = frozenset({"UnauthorizedException", _NOT_AUTHORIZED, "UnsupportedTokenTypeException"})
_EMAIL_TAKEN = frozenset({"AliasExistsException", "UsernameExistsException"})
_PASSWORD_REJECTED = frozenset({"InvalidPasswordException", "PasswordHistoryPolicyViolationException"})
# InvalidParameterException은 이메일 형식 거절과 풀 설정 오류에 함께 쓰인다. 문구 전체가 이것일 때만 입력 거절로 본다.
# AWS 문서에 없는 문구라 바뀔 수 있다. 그때는 422 대신 설정 오류(500)로 드러난다.
_EMAIL_FORMAT_REJECTED = re.compile(r"\s*invalid email address format\.?\s*", re.IGNORECASE)

_RATE_LIMIT_CODES = frozenset({"TooManyRequestsException", "ThrottlingException", "Throttling"})
# 자격증명이 만료됐거나 무효다. 요청은 처리되지 않았고 새 자격증명을 받으면 풀린다.
_CREDENTIAL_CODES = frozenset({"ExpiredTokenException", "ExpiredToken", "UnrecognizedClientException"})

# 오류의 큰 갈래
_RATE_LIMITED = "rate_limited"
_NO_CREDENTIALS = "credentials"
_UNAVAILABLE = "unavailable"  # 시간 초과·5xx. 서버에서 처리됐을 수도 있다
_CONFIG = "config"


@dataclass(frozen=True)
class CognitoSettings:
    region: str
    user_pool_id: str = field(repr=False)
    client_id: str = field(repr=False)

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> "CognitoSettings":
        """앞뒤 공백을 떼고 모양을 확인한다. 오류에는 변수 이름만 쓴다."""
        env = os.environ if environ is None else environ
        region, pool, client = (
            env.get(name, "").strip() for name in (COGNITO_REGION, COGNITO_USER_POOL_ID, COGNITO_CLIENT_ID)
        )
        if not _REGION_SHAPE.fullmatch(region):
            raise ConfigError(f"{COGNITO_REGION} is not set or invalid")
        # 풀 ID는 "<리전>_<영숫자>"다. 리전이 다르면 다른 환경의 값을 섞어 넣은 것이다.
        if not re.fullmatch(rf"{re.escape(region)}_[A-Za-z0-9]+", pool):
            raise ConfigError(f"{COGNITO_USER_POOL_ID} is not set or does not match {COGNITO_REGION}")
        if not _CLIENT_ID_SHAPE.fullmatch(client):
            raise ConfigError(f"{COGNITO_CLIENT_ID} is not set or invalid")
        return cls(region=region, user_pool_id=pool, client_id=client)

    @property
    def issuers(self) -> tuple[str, ...]:
        """우리 풀의 토큰에 올 수 있는 `iss`. 풀 설정(IssuerConfiguration)에 따라 둘 중 하나이고, 둘 다 풀 ID가 들어 있다."""
        return tuple(
            f"https://{host}.{self.region}.amazonaws.com/{self.user_pool_id}"
            for host in ("cognito-idp", "issuer-cognito-idp")
        )


def _error_code(error: Exception) -> str:
    if isinstance(error, ClientError):
        code = str(error.response.get("Error", {}).get("Code", ""))
        return code if _CODE_SHAPE.fullmatch(code) else "-"
    return type(error).__name__


def _email_rejected(error: Exception) -> bool:
    """문구는 비교만 하고 예외나 로그에 옮기지 않는다."""
    if not isinstance(error, ClientError) or _error_code(error) != "InvalidParameterException":
        return False
    return _EMAIL_FORMAT_REJECTED.fullmatch(str(error.response["Error"].get("Message", ""))) is not None


def _kind(error: Exception) -> str:
    if not isinstance(error, ClientError):
        return _CONFIG if isinstance(error, ParamValidationError) else _UNAVAILABLE
    code = _error_code(error)
    status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
    if code in _RATE_LIMIT_CODES or status == 429:
        return _RATE_LIMITED
    if code in _CREDENTIAL_CODES:
        return _NO_CREDENTIALS
    if status >= 500 or status == 408 or code == "InternalErrorException":
        return _UNAVAILABLE
    return _CONFIG


def _failure(operation: str, error: Exception) -> AuthUnavailable | AuthConfigError:
    """사용자 잘못이 아닌 오류를 503(다시 해 볼 만함)과 500(설정 오류)으로 나눈다."""
    code = _error_code(error)
    logger.warning("stage=auth cognito %s failed code=%s", operation, code)
    return (AuthConfigError if _kind(error) == _CONFIG else AuthUnavailable)(f"cognito {operation} {code}")


def _claims(access_token: str) -> dict[str, Any] | None:
    """액세스 토큰의 내용. 서명은 확인하지 않으므로, Cognito가 준 토큰이거나 GetUser가 받아들인 토큰일 때만 믿는다."""
    match = _TOKEN_SHAPE.fullmatch(access_token) if len(access_token) <= _MAX_TOKEN_LENGTH else None
    if match is None:
        return None
    payload = match.group(1)
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except (ValueError, RecursionError):
        return None
    return claims if isinstance(claims, dict) else None


def _user_id(sub: Any) -> str:
    """DB의 uuid 열에 넣을 사용자 ID. AWS는 sub가 UUID라고 보장하지 않으므로, 아니면 로그인 실패가 아니라 오류로 드러낸다."""
    try:
        return str(uuid.UUID(str(sub)))
    except ValueError:
        logger.error("stage=auth cognito sub is not a uuid")
        raise AuthConfigError("cognito sub is not a uuid") from None


def _attribute(attributes: Any, name: str) -> str | None:
    for item in attributes or []:
        if item.get("Name") == name:
            return item.get("Value")
    return None


def _make_client(region: str, credentials: Mapping[str, str | None] | None) -> Any:
    """credentials가 None이면 서명하지 않는 클라이언트를 만든다."""
    keys = {} if credentials is None else {
        "aws_access_key_id": credentials["AccessKeyId"],
        "aws_secret_access_key": credentials["SecretAccessKey"],
        "aws_session_token": credentials["SessionToken"],
    }
    # boto3.client()는 여러 스레드가 함께 쓰는 기본 세션으로 만들어 안전하지 않다. 전용 세션을 쓴다.
    return boto3.session.Session().client(
        "cognito-idp",
        region_name=region,
        config=Config(
            signature_version=UNSIGNED if credentials is None else "v4",
            connect_timeout=_CONNECT_SECONDS,
            read_timeout=_READ_SECONDS,
            # 요청마다 GetUser를 부른다. FastAPI의 스레드 수(40)보다 적으면 연결을 버리고 새로 맺는다.
            max_pool_connections=50,
            # 첫 요청만 보낸다. 응답을 잃은 계정 생성을 다시 보내면 자기가 만든 계정이 중복으로 보인다.
            retries={"total_max_attempts": 1},
        ),
        **keys,
    )


class CognitoAuthProvider:
    """AuthProvider의 Cognito 구현. 사용자 IP(forwarded_for)는 넘기지 않는다. IP별 제한은 앱이 한다(rate_limit.py)."""

    revokes_by_refresh_token = True

    def __init__(
        self,
        settings: CognitoSettings,
        credentials: Callable[[], Mapping[str, str | None]] = task_role_credentials,
    ):
        self._settings = settings
        self._credentials = credentials
        self._lock = threading.Lock()
        self._token_client: Any = None
        self._cached_admin: tuple[Mapping[str, str | None], Any] | None = None
        # botocore는 DEBUG에서 요청·응답 본문(비밀번호·토큰)을 남긴다. 루트 로거를 DEBUG로 낮춰도 나오지 않게 한다.
        logging.getLogger("botocore").setLevel(logging.WARNING)

    def _tokens(self) -> Any:
        """토큰으로 인가하는 호출용. 자격증명을 읽지 않으므로 태스크 역할 조회가 막혀도 세션 확인은 된다."""
        with self._lock:
            if self._token_client is None:
                self._token_client = _make_client(self._settings.region, None)
            return self._token_client

    def _admin(self) -> Any:
        """태스크 역할로 서명하는 호출용. 자격증명이 바뀔 때만 새로 만든다."""
        try:
            credentials = self._credentials()
        except AiCallError as error:
            logger.warning("stage=auth cognito credentials failed code=%s", error.code)
            raise AuthUnavailable(f"cognito credentials {error.code}") from None
        with self._lock:
            if self._cached_admin is None or self._cached_admin[0] != credentials:
                self._cached_admin = (credentials, _make_client(self._settings.region, credentials))
            return self._cached_admin[1]

    def _is_ours(self, claims: Mapping[str, Any]) -> bool:
        """우리 풀의 우리 클라이언트가 받은 액세스 토큰인지. GetUser 요청에는 풀을 적는 자리가 없어 앱이 확인한다."""
        return (
            claims.get("iss") in self._settings.issuers
            and claims.get("client_id") == self._settings.client_id
            and claims.get("token_use") == "access"
        )

    def _session(self, result: Mapping[str, Any], refresh_token: str | None = None) -> AuthSession:
        """AuthenticationResult를 세션으로 바꾼다. 새 리프레시 토큰이 없으면(회전 꺼짐) 쓰던 것을 이어 쓴다."""
        try:
            access_token = str(result["AccessToken"])
            new_refresh_token = str(result.get("RefreshToken") or refresh_token or "")
            expires_in = int(result["ExpiresIn"])
        except (KeyError, TypeError, ValueError):
            raise AuthUnavailable("malformed cognito response") from None
        claims = _claims(access_token)
        if claims is None or not new_refresh_token:
            raise AuthUnavailable("malformed cognito response")
        if not self._is_ours(claims):
            # 방금 우리 설정으로 받은 토큰이다. 풀과 클라이언트 설정이 서로 맞지 않는다.
            logger.error("stage=auth cognito issued token does not match the settings")
            raise AuthConfigError("cognito token does not match the settings")
        return AuthSession(
            access_token=access_token,
            refresh_token=new_refresh_token,
            user_id=_user_id(claims.get("sub")),
            expires_in=expires_in,
        )

    def sign_in_with_password(
        self, email: str, password: str, forwarded_for: str | None = None
    ) -> AuthSession | None:
        # Cognito는 Username(UUID)으로도 로그인시킨다. 이메일만 받아 계정별 로그인 제한을 다른 이름으로 피하지 못하게 한다.
        if "@" not in email:
            return None
        client = self._admin()
        try:
            response = client.admin_initiate_auth(
                UserPoolId=self._settings.user_pool_id,
                ClientId=self._settings.client_id,
                AuthFlow="ADMIN_USER_PASSWORD_AUTH",
                AuthParameters={"USERNAME": email, "PASSWORD": password},
            )
        except (ClientError, BotoCoreError) as error:
            code = _error_code(error)
            if code in _ACCOUNT_NOT_READY:
                logger.warning("stage=auth cognito sign_in account not ready code=%s", code)
                return None
            if code in (_NOT_AUTHORIZED, _USER_GONE):
                return None
            raise _failure("sign_in", error) from None
        challenge = response.get("ChallengeName")
        if challenge == "NEW_PASSWORD_REQUIRED":
            # 발급이 비밀번호 확정 전에 멈춘 계정이다.
            logger.warning("stage=auth cognito sign_in account not ready code=NEW_PASSWORD_REQUIRED")
            return None
        if challenge:
            logger.error("stage=auth cognito sign_in unexpected challenge")
            raise AuthConfigError("cognito sign_in unexpected challenge")
        return self._session(response.get("AuthenticationResult") or {})

    def refresh_session(self, refresh_token: str, forwarded_for: str | None = None) -> AuthSession | None:
        """새 토큰을 받는다. 회전을 켠 풀은 새 리프레시 토큰을 주고, 옛 토큰은 유예 시간(60초) 뒤에 거절한다."""
        try:
            response = self._tokens().get_tokens_from_refresh_token(
                RefreshToken=refresh_token, ClientId=self._settings.client_id
            )
        except (ClientError, BotoCoreError) as error:
            if self._session_ended("refresh", error):
                return None
            raise _failure("refresh", error) from None
        return self._session(response.get("AuthenticationResult") or {}, refresh_token)

    def _session_ended(self, operation: str, error: Exception) -> bool:
        code = _error_code(error)
        if code in _ACCOUNT_NOT_READY:
            logger.warning("stage=auth cognito %s account not ready code=%s", operation, code)
            return True
        return code in _SESSION_ENDED

    def revoke_session(self, tokens: SessionTokens) -> bool:
        """리프레시 토큰으로 이 세션을 끊는다. 그 토큰과 함께 나온 액세스 토큰도 끊긴다.

        리프레시 토큰이 없으면 이 세션만 골라 끊을 방법이 없어 False다. 액세스 토큰은 최대 1시간 뒤 만료된다.
        """
        if not tokens.refresh_token:
            return False
        try:
            self._tokens().revoke_token(Token=tokens.refresh_token, ClientId=self._settings.client_id)
        except (ClientError, BotoCoreError) as error:
            if _error_code(error) in _NOTHING_TO_REVOKE:
                return False
            raise _failure("revoke", error) from None
        return True

    def get_auth_user_id(self, access_token: str) -> str | None:
        """우리 풀·클라이언트의 토큰이고 Cognito가 살아 있다고 하면 `sub`를 돌려준다.

        내용을 먼저 보고 아니면 부르지 않는다. 위조한 내용은 이어지는 GetUser가 서명으로 거절한다.
        """
        claims = _claims(access_token)
        if claims is None or not self._is_ours(claims):
            return None
        try:
            response = self._tokens().get_user(AccessToken=access_token)
        except (ClientError, BotoCoreError) as error:
            if self._session_ended("get_user", error):
                return None
            raise _failure("get_user", error) from None
        sub = claims.get("sub")
        if _attribute(response.get("UserAttributes"), "sub") not in (None, sub):
            return None
        return _user_id(sub)

    def create_auth_user(self, email: str, password: str) -> CreatedUserId:
        """AdminCreateUser로 만들고 AdminSetUserPassword로 비밀번호를 확정한다. 메일은 보내지 않는다."""
        if any(char.isspace() for char in password):
            # Cognito는 공백이 든 비밀번호를 받지 않고, 규칙 위반이 아닌 "잘못된 인자"로 답한다.
            raise AccountInputRejected("initial_password")
        username = str(uuid.uuid4())
        pool = self._settings.user_pool_id
        client = self._admin()
        try:
            response = client.admin_create_user(
                UserPoolId=pool,
                Username=username,
                # 규칙에 어긋난 비밀번호가 계정을 만들기 전에 드러나게 임시 비밀번호로도 넘긴다.
                TemporaryPassword=password,
                UserAttributes=[{"Name": "email", "Value": email}, {"Name": "email_verified", "Value": "true"}],
                MessageAction="SUPPRESS",
                # True면 같은 이메일을 쓰던 계정에서 별칭을 빼앗는다.
                ForceAliasCreation=False,
            )
        except (ClientError, BotoCoreError) as error:
            code, kind = _error_code(error), _kind(error)
            if code in _EMAIL_TAKEN:
                raise EmailExists() from None
            if _email_rejected(error):
                raise AccountInputRejected("email") from None
            if code in _PASSWORD_REJECTED:
                raise AccountInputRejected("initial_password") from None
            if kind == _RATE_LIMITED:
                raise AuthRateLimited(_RATE_LIMIT_RETRY_SECONDS) from None
            failure = _failure("create", error)
            if kind == _UNAVAILABLE:
                raise AuthCreationUncertain(username) from None
            raise failure from None
        # 여기부터는 계정이 있다. 실패하면 username으로 지운다.
        try:
            client.admin_set_user_password(UserPoolId=pool, Username=username, Password=password, Permanent=True)
        except (ClientError, BotoCoreError) as error:
            kind, failure = _kind(error), _failure("set_password", error)
            if kind == _UNAVAILABLE:
                raise AuthCreationUncertain(username) from None
            if _error_code(error) in _PASSWORD_REJECTED:
                self._discard(username, AccountInputRejected("initial_password"))
            if kind == _RATE_LIMITED:
                self._discard(username, AuthRateLimited(_RATE_LIMIT_RETRY_SECONDS))
            self._discard(username, failure)
        try:
            user_id = _user_id(_attribute((response.get("User") or {}).get("Attributes"), "sub"))
        except AuthConfigError as error:
            self._discard(username, error)
        return CreatedUserId(user_id, cleanup_id=username)

    def _discard(self, username: str, reason: Exception) -> NoReturn:
        """방금 만든 계정을 지우고 reason을 낸다. 지우지 못하면 호출하는 쪽이 다시 지우고 ID를 남기게 한다."""
        try:
            self.delete_auth_user(username)
        except (AuthUnavailable, AuthConfigError):
            raise AuthCreationUncertain(username) from None
        raise reason from None

    def delete_auth_user(self, user_id: str) -> None:
        """user_id는 `sub`가 아니라 create_auth_user가 정한 Username이다(cleanup_id_of).

        없는 계정도 실패로 낸다. 결과를 모르는 생성이 뒤늦게 반영될 수 있어 ID를 로그에 남겨야 한다.
        """
        username = str(uuid.UUID(user_id))
        client = self._admin()
        try:
            client.admin_delete_user(UserPoolId=self._settings.user_pool_id, Username=username)
        except (ClientError, BotoCoreError) as error:
            raise _failure("delete", error) from None


_provider: CognitoAuthProvider | None = None
_provider_lock = threading.Lock()


def get_cognito_provider() -> CognitoAuthProvider:
    """프로세스에 하나만 둔다. 설정은 처음 부를 때 읽는다(시작 검사가 이미 확인했다)."""
    global _provider
    with _provider_lock:
        if _provider is None:
            _provider = CognitoAuthProvider(CognitoSettings.from_env())
        return _provider

"""Cognito 인증 공급자와 공급자 선택 (MEG-360).

실제 botocore로 요청을 만들고, 네트워크로 나가기 직전에 가로채 답을 준다. AWS에는 요청이 가지 않는다.
실제 풀이 이 답을 주는지는 여기서 확인하지 않는다.
"""

import base64
import json
import logging
import uuid

import pytest
from botocore.awsrequest import AWSResponse
from botocore.exceptions import ConnectTimeoutError, EndpointConnectionError, ReadTimeoutError
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import cognito_auth
from app.auth import get_auth_provider
from app.auth_provider import (
    AccountInputRejected,
    AuthCreationUncertain,
    AuthProvider,
    AuthRateLimited,
    EmailExists,
    SessionTokens,
    cleanup_id_of,
)
from app.backend_errors import AuthConfigError, AuthUnavailable, SupabaseConfigError, SupabaseUnavailable
from app.bedrock import AiCallError
from app.cognito_auth import CognitoAuthProvider, CognitoSettings
from app.common import install_common_layer
from app.config import REFRESH_COOKIE, REQUIRED_WHEN_DEPLOYED, SESSION_COOKIE, ConfigError, auth_provider_name
from app.session import decode_refresh_cookie, encode_refresh_cookie, new_deadline
from app.signing import keyed_hash
from app.supabase import Profile
from support import FakeSupabase, build_accounts_app, cookie, origin
from test_bedrock import RawBody

REGION = "ap-northeast-2"
POOL = f"{REGION}_SYNTHETICPOOL"
CLIENT_ID = "syntheticclientid0000"
SETTINGS = CognitoSettings(region=REGION, user_pool_id=POOL, client_id=CLIENT_ID)
CREDENTIALS = {"AccessKeyId": "synthetic-id", "SecretAccessKey": "synthetic-secret", "SessionToken": "synthetic-session"}
SUB = "00000000-0000-0000-0000-0000000000a1"
OPERATOR = "00000000-0000-0000-0000-0000000000b2"
EMAIL = "member@example.com"
PASSWORD = "synthetic-pass-phrase"
REFRESH = "synthetic-refresh-one"
PRIVATE_TEXT = "private upstream text"
BODY = {"email": EMAIL, "display_name": "새 사용자", "initial_password": PASSWORD}


def segment(data) -> str:
    raw = data if isinstance(data, bytes) else json.dumps(data).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def token(**changes) -> str:
    """액세스 토큰 모양의 가짜 값. 머리와 서명은 실제 JWT가 아니다(비밀 검사기가 오탐하지 않게 한다)."""
    claims = {
        "iss": f"https://cognito-idp.{REGION}.amazonaws.com/{POOL}",
        "client_id": CLIENT_ID,
        "token_use": "access",
        "sub": SUB,
        **changes,
    }
    return f"header-part.{segment({k: v for k, v in claims.items() if v is not None})}.signature_part"


def error(code: str, status: int = 400) -> tuple[int, dict]:
    return status, {"__type": code, "message": f"{PRIVATE_TEXT} {POOL} {EMAIL}"}


def issued(access: str | None = None, refresh: str | None = REFRESH) -> tuple[int, dict]:
    result = {"AccessToken": access or token(), "ExpiresIn": 3600, "IdToken": "unused", "TokenType": "Bearer"}
    return 200, {"AuthenticationResult": result if refresh is None else {**result, "RefreshToken": refresh}}


USER = (200, {"Username": "u", "UserAttributes": [{"Name": "sub", "Value": SUB}]})
CREATED = (200, {"User": {"Attributes": [{"Name": "sub", "Value": SUB}, {"Name": "email", "Value": EMAIL}]}})
OK = (200, {})
TIMEOUT = ReadTimeoutError(endpoint_url=f"https://{PRIVATE_TEXT}")


class FakeCognito:
    """나가는 요청을 (동작, 본문)으로 모으고 answers를 차례로 준다. 답은 (상태, 본문) 또는 예외다."""

    def __init__(self):
        self.answers: list = []
        self.calls: list[tuple[str, dict]] = []
        self.signed: dict[str, bool] = {}
        self.clients = 0

    def send(self, request, **_):
        headers = {k.lower(): v.decode() if isinstance(v, bytes) else v for k, v in request.headers.items()}
        assert request.url == f"https://cognito-idp.{REGION}.amazonaws.com/"
        operation = headers["x-amz-target"].rsplit(".", 1)[1]
        self.calls.append((operation, json.loads(request.body)))
        self.signed[operation] = "authorization" in headers
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        status, body = answer
        content = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        return AWSResponse(request.url, status, {"Content-Type": "application/x-amz-json-1.1"}, RawBody(content))

    @property
    def operations(self) -> list[str]:
        return [name for name, _ in self.calls]


@pytest.fixture(scope="module")
def real_clients():
    """서명하는 것과 하지 않는 것 하나씩. 만드는 데 1초 가까이 걸려 시험끼리 함께 쓴다."""
    return {signed: cognito_auth._make_client(REGION, CREDENTIALS if signed else None) for signed in (True, False)}


@pytest.fixture
def aws(monkeypatch, real_clients) -> FakeCognito:
    fake = FakeCognito()
    event = "before-send.cognito-identity-provider"

    def shared(region, credentials):
        assert region == REGION
        fake.clients += 1
        return real_clients[credentials is not None]

    for client in real_clients.values():
        client.meta.events.register(event, fake.send, unique_id="fake")
    monkeypatch.setattr(cognito_auth, "_make_client", shared)
    yield fake
    for client in real_clients.values():
        client.meta.events.unregister(event, unique_id="fake")


@pytest.fixture
def provider(aws) -> CognitoAuthProvider:
    return CognitoAuthProvider(SETTINGS, lambda: CREDENTIALS)


@pytest.fixture(autouse=True)
def nothing_private_is_logged(caplog):
    """AC-8: 모든 시험에서, 루트 로거를 DEBUG로 낮춰도 토큰·비밀번호·풀 ID·이메일·외부 원문이 로그에 없다."""
    caplog.set_level(logging.DEBUG)
    yield
    logged = "\n".join(r.getMessage() + str(r.exc_text or "") for r in caplog.get_records("call"))
    for private in (PASSWORD, REFRESH, POOL, CLIENT_ID, EMAIL, PRIVATE_TEXT, "signature_part", "synthetic-secret"):
        assert private not in logged


def assert_clean(exc: BaseException) -> None:
    for text in (str(exc), repr(exc)):
        for private in (PASSWORD, REFRESH, POOL, CLIENT_ID, EMAIL, PRIVATE_TEXT, "signature_part"):
            assert private not in text


def sign_in(provider):
    return provider.sign_in_with_password(EMAIL, PASSWORD)


def refresh(provider):
    return provider.refresh_session(REFRESH)


def get_user(provider):
    return provider.get_auth_user_id(token())


def revoke(provider):
    return provider.revoke_session(SessionTokens(access_token=token(), refresh_token=REFRESH))


def create(provider):
    return provider.create_auth_user(EMAIL, PASSWORD)


def delete(provider):
    return provider.delete_auth_user(SUB)


# --- 여섯 동작의 요청과 결과 ---


def test_provider_exposes_only_the_interface():
    def public(cls):
        return {name for name in vars(cls) if not name.startswith("_")}

    # 값이 없는 속성 선언은 vars에 나오지 않아 따로 더한다.
    assert public(CognitoAuthProvider) == public(AuthProvider) | {"revokes_by_refresh_token"}
    assert CognitoAuthProvider.revokes_by_refresh_token is True


def test_sign_in_uses_the_admin_flow_and_takes_the_user_id_from_sub(aws, provider):
    aws.answers = [issued()]

    session = provider.sign_in_with_password(EMAIL, PASSWORD, "203.0.113.1")

    assert (session.access_token, session.refresh_token, session.user_id, session.expires_in) == (
        token(), REFRESH, SUB, 3600)
    assert aws.calls == [("AdminInitiateAuth", {
        "UserPoolId": POOL, "ClientId": CLIENT_ID, "AuthFlow": "ADMIN_USER_PASSWORD_AUTH",
        "AuthParameters": {"USERNAME": EMAIL, "PASSWORD": PASSWORD},
    })]
    assert aws.signed == {"AdminInitiateAuth": True}


@pytest.mark.parametrize("name", [SUB, "", "member"])
def test_sign_in_accepts_emails_only(aws, provider, name):
    """Username(UUID)으로 로그인하면 이메일로 세는 계정별 제한을 피할 수 있다."""
    assert provider.sign_in_with_password(name, PASSWORD) is None
    assert aws.calls == []


@pytest.mark.parametrize(("rotated", "kept"), [("synthetic-refresh-two", "synthetic-refresh-two"), (None, REFRESH)])
def test_refresh_returns_the_rotated_token_or_keeps_the_old_one(aws, provider, rotated, kept):
    aws.answers = [issued(refresh=rotated)]

    session = refresh(provider)

    assert (session.user_id, session.refresh_token) == (SUB, kept)
    assert aws.calls == [("GetTokensFromRefreshToken", {"RefreshToken": REFRESH, "ClientId": CLIENT_ID})]


def test_revoke_uses_only_the_refresh_token(aws, provider):
    aws.answers = [OK]

    assert revoke(provider) is True
    assert aws.calls == [("RevokeToken", {"Token": REFRESH, "ClientId": CLIENT_ID})]


@pytest.mark.parametrize("refresh_token", [None, ""])
def test_revoke_without_a_refresh_token_sends_nothing(aws, provider, refresh_token):
    assert provider.revoke_session(SessionTokens(access_token=token(), refresh_token=refresh_token)) is False
    assert aws.calls == []


def test_get_user_confirms_the_token_with_cognito(aws, provider):
    aws.answers = [USER]

    assert get_user(provider) == SUB
    assert aws.calls == [("GetUser", {"AccessToken": token()})]


def test_create_sends_no_mail_and_makes_the_password_permanent(aws, provider):
    aws.answers = [CREATED, OK]

    user_id = create(provider)

    username = aws.calls[0][1]["Username"]
    assert str(uuid.UUID(username)) == username and username != SUB
    assert user_id == SUB and cleanup_id_of(user_id) == username
    assert json.dumps({"id": user_id}) == json.dumps({"id": SUB})
    assert aws.calls == [
        ("AdminCreateUser", {
            "UserPoolId": POOL, "Username": username, "TemporaryPassword": PASSWORD, "MessageAction": "SUPPRESS",
            "ForceAliasCreation": False,
            "UserAttributes": [{"Name": "email", "Value": EMAIL}, {"Name": "email_verified", "Value": "true"}],
        }),
        ("AdminSetUserPassword", {"UserPoolId": POOL, "Username": username, "Password": PASSWORD, "Permanent": True}),
    ]


def test_delete_targets_our_pool(aws, provider):
    aws.answers = [OK]

    delete(provider)

    assert aws.calls == [("AdminDeleteUser", {"UserPoolId": POOL, "Username": SUB})]


@pytest.mark.parametrize("call", [refresh, get_user, revoke])
def test_token_calls_are_unsigned_and_do_not_need_the_task_role(aws, call):
    def no_credentials():
        raise AssertionError("자격증명을 읽으면 안 된다")

    aws.answers = [{refresh: issued(), get_user: USER, revoke: OK}[call]]

    assert call(CognitoAuthProvider(SETTINGS, no_credentials))
    assert list(aws.signed.values()) == [False]


def test_clients_are_reused_until_the_credentials_change(aws):
    current = [CREDENTIALS]
    provider = CognitoAuthProvider(SETTINGS, lambda: dict(current[0]))
    aws.answers = [OK, OK, USER, USER, OK]
    delete(provider), delete(provider), get_user(provider), get_user(provider)
    assert aws.clients == 2

    current[0] = {**CREDENTIALS, "SessionToken": "synthetic-session-2"}
    delete(provider)

    assert aws.clients == 3


# --- AC-4: 설계 3.3절 오류 분류표 ---


# 1줄: 비밀번호 틀림·없는 계정·잠금·비활성화. 네 경우를 구분하지 않는다. UserNotFound는 계정 유무 숨기기가 꺼졌을 때다.
@pytest.mark.parametrize("code", ["NotAuthorizedException", "UserNotFoundException"])
def test_rejected_password_is_none(aws, provider, code, caplog):
    aws.answers = [error(code)]

    assert sign_in(provider) is None
    assert not [r for r in caplog.records if r.name.startswith("app.")]


# 2줄: 미확인 계정, 비밀번호 재설정 필요
@pytest.mark.parametrize("code", ["UserNotConfirmedException", "PasswordResetRequiredException"])
@pytest.mark.parametrize("call", [sign_in, refresh, get_user])
def test_accounts_that_are_not_ready_are_rejected_and_named_in_the_log(aws, provider, call, code, caplog):
    aws.answers = [error(code)]

    assert call(provider) is None
    assert f"account not ready code={code}" in caplog.text


# 3줄: 비밀번호 변경 요구
def test_new_password_challenge_is_rejected_and_logged(aws, provider, caplog):
    aws.answers = [(200, {"ChallengeName": "NEW_PASSWORD_REQUIRED", "Session": "x" * 30, "ChallengeParameters": {}})]

    assert sign_in(provider) is None
    assert "code=NEW_PASSWORD_REQUIRED" in caplog.text


def test_any_other_challenge_is_a_config_error(aws, provider):
    aws.answers = [(200, {"ChallengeName": "SOFTWARE_TOKEN_MFA", "Session": "x" * 30, "ChallengeParameters": {}})]

    with pytest.raises(AuthConfigError):
        sign_in(provider)


# 4줄: 만료·폐기된 토큰, 회전 뒤 재사용
@pytest.mark.parametrize(
    ("call", "code"),
    [(refresh, "NotAuthorizedException"), (refresh, "RefreshTokenReuseException"), (refresh, "UserNotFoundException"),
     (get_user, "NotAuthorizedException"), (get_user, "UserNotFoundException")],
)
def test_ended_sessions_are_none(aws, provider, call, code):
    aws.answers = [error(code)]

    assert call(provider) is None


@pytest.mark.parametrize("code", ["UnauthorizedException", "NotAuthorizedException", "UnsupportedTokenTypeException"])
def test_revoking_an_ended_session_is_false(aws, provider, code):
    aws.answers = [error(code)]

    assert revoke(provider) is False


# 5줄: 이메일 중복
@pytest.mark.parametrize("code", ["AliasExistsException", "UsernameExistsException"])
def test_duplicate_email(aws, provider, code):
    aws.answers = [error(code)]

    with pytest.raises(EmailExists):
        create(provider)
    assert aws.operations == ["AdminCreateUser"]


# 6줄: 비밀번호 규칙 위반
def test_rejected_password_stops_before_an_account_exists(aws, provider):
    aws.answers = [error("InvalidPasswordException")]

    with pytest.raises(AccountInputRejected) as info:
        create(provider)
    assert info.value.field == "initial_password"
    assert aws.operations == ["AdminCreateUser"]


@pytest.mark.parametrize("password", ["with space", "tab\tinside", "넓은\u3000공백여덟자"])
def test_passwords_with_whitespace_never_reach_cognito(aws, provider, password):
    with pytest.raises(AccountInputRejected) as info:
        provider.create_auth_user(EMAIL, password)
    assert info.value.field == "initial_password"
    assert aws.calls == []


# InvalidParameterException: 이메일 형식 거절만 입력 오류다
def invalid_parameter(message: str, **extra) -> tuple[int, dict]:
    return 400, {"__type": "InvalidParameterException", "message": message, **extra}


@pytest.mark.parametrize("message", ["Invalid email address format.", "Invalid email address format"])
def test_a_rejected_email_format_is_an_input_error(aws, provider, message):
    aws.answers = [invalid_parameter(message)]

    with pytest.raises(AccountInputRejected) as info:
        create(provider)
    assert info.value.field == "email"
    assert aws.operations == ["AdminCreateUser"]


@pytest.mark.parametrize(
    "answer",
    [
        # 풀의 로그인 방식이나 필수 속성이 앱과 맞지 않을 때의 문구. 이메일을 말해도 설정 오류다.
        invalid_parameter("Username should be an email."),
        invalid_parameter("Attributes did not conform to the schema: email: The attribute is required"),
        invalid_parameter("1 validation error detected: Value at 'userPoolId' failed to satisfy constraint"),
        invalid_parameter("Invalid email address format. Check the user pool configuration."),
        # 문서에 뜻이 없는 reasonCode로는 판단하지 않는다.
        invalid_parameter("Something else", reasonCode="Invalid email address format."),
        (400, {"__type": "InvalidParameterException"}),
        # 같은 문구라도 오류 종류가 다르면 입력 오류가 아니다.
        (400, {"__type": "ResourceNotFoundException", "message": "Invalid email address format."}),
    ],
)
def test_other_invalid_parameters_stay_config_errors(aws, provider, answer):
    aws.answers = [answer]

    with pytest.raises(AuthConfigError) as info:
        create(provider)
    assert_clean(info.value)
    assert aws.operations == ["AdminCreateUser"]


# 7줄: 호출 한도 초과
@pytest.mark.parametrize("call", [sign_in, refresh, get_user, revoke, delete])
def test_throttling_is_unavailable(aws, provider, call):
    aws.answers = [error("TooManyRequestsException")]

    with pytest.raises(SupabaseUnavailable) as info:
        call(provider)
    assert info.value.stage == "auth"
    assert_clean(info.value)


def test_throttled_creation_is_rate_limited(aws, provider):
    aws.answers = [error("TooManyRequestsException")]

    with pytest.raises(AuthRateLimited) as info:
        create(provider)
    assert info.value.retry_after_seconds == 60
    assert aws.operations == ["AdminCreateUser"]


# 8줄: IAM 거부, 풀·클라이언트 없음, 잘못된 인자. 모르는 오류도 사용자 잘못으로 보지 않는다.
@pytest.mark.parametrize(
    "code", ["AccessDeniedException", "ResourceNotFoundException", "InvalidParameterException",
             "UnsupportedOperationException", "ForbiddenException", "BrandNewException"],
)
@pytest.mark.parametrize("call", [sign_in, refresh, get_user, revoke, create, delete])
def test_setup_problems_are_config_errors(aws, provider, call, code, caplog):
    aws.answers = [error(code)]

    with pytest.raises(SupabaseConfigError) as info:
        call(provider)
    assert_clean(info.value)
    assert f"failed code={code}" in caplog.text
    assert len(aws.calls) == 1


@pytest.mark.parametrize("call", [sign_in, create, delete])
def test_admin_not_authorized_is_only_a_user_error_for_sign_in(aws, provider, call):
    aws.answers = [error("NotAuthorizedException")]

    if call is sign_in:
        assert call(provider) is None
    else:
        with pytest.raises(AuthConfigError):
            call(provider)


# 9줄: 시간 초과, 5xx
OUTAGES = [
    TIMEOUT,
    ConnectTimeoutError(endpoint_url=f"https://{PRIVATE_TEXT}"),
    EndpointConnectionError(endpoint_url=f"https://{PRIVATE_TEXT}"),
    error("InternalErrorException", 500),
    (503, "<html>not json</html>"),
]


@pytest.mark.parametrize("outage", OUTAGES, ids=lambda o: type(o).__name__ if isinstance(o, Exception) else str(o[0]))
@pytest.mark.parametrize("call", [sign_in, refresh, get_user, revoke, delete])
def test_outages_are_unavailable_and_not_retried(aws, provider, call, outage):
    aws.answers = [outage]

    with pytest.raises(AuthUnavailable) as info:
        call(provider)
    assert_clean(info.value)
    assert len(aws.calls) == 1


@pytest.mark.parametrize("outage", OUTAGES, ids=lambda o: type(o).__name__ if isinstance(o, Exception) else str(o[0]))
def test_an_outage_during_creation_is_uncertain(aws, provider, outage):
    aws.answers = [outage]

    with pytest.raises(AuthCreationUncertain) as info:
        create(provider)
    assert aws.operations == ["AdminCreateUser"]
    assert info.value.user_id == aws.calls[0][1]["Username"]


@pytest.mark.parametrize("code", ["ExpiredTokenException", "UnrecognizedClientException"])
def test_expired_task_credentials_are_unavailable_and_created_nothing(aws, provider, code):
    aws.answers = [error(code)] * 2

    for call in (sign_in, create):
        with pytest.raises(AuthUnavailable):
            call(provider)


def test_missing_task_credentials_are_unavailable(aws):
    def failed():
        raise AiCallError("credentials", "CredentialRetrievalError")

    provider = CognitoAuthProvider(SETTINGS, failed)
    for call in (sign_in, create, delete):
        with pytest.raises(AuthUnavailable):
            call(provider)
    assert aws.calls == []


@pytest.mark.parametrize(
    "body", [{}, {"AuthenticationResult": {}}, {"AuthenticationResult": {"AccessToken": "x", "ExpiresIn": 1, "RefreshToken": "r"}},
             {"AuthenticationResult": {"AccessToken": token(), "ExpiresIn": 3600}}],
)
def test_a_malformed_sign_in_answer_is_unavailable(aws, provider, body):
    aws.answers = [(200, body)]

    with pytest.raises(AuthUnavailable):
        sign_in(provider)


# --- AC-5: 다른 풀·클라이언트의 토큰 ---

FOREIGN = [
    {"iss": f"https://cognito-idp.{REGION}.amazonaws.com/{REGION}_OTHERPOOL"},
    {"iss": f"https://cognito-idp.us-east-1.amazonaws.com/{POOL}"},
    {"iss": f"https://attacker.example/{POOL}"},
    {"iss": None},
    {"iss": ["x"]},
    {"client_id": "otherclient"},
    {"client_id": None},
    {"token_use": "id"},
]


@pytest.mark.parametrize("changes", FOREIGN)
def test_foreign_tokens_are_rejected(aws, provider, changes):
    # Cognito가 받아들이는 토큰이어도 앱이 거절한다. 답을 준비해 두고 결과만 본다.
    aws.answers = [USER]

    assert provider.get_auth_user_id(token(**changes)) is None


def test_a_forged_token_with_our_claims_is_rejected_by_cognito(aws, provider):
    aws.answers = [error("NotAuthorizedException")]

    assert get_user(provider) is None
    assert aws.operations == ["GetUser"]


def test_the_updated_issuer_of_our_pool_is_accepted(aws, provider):
    aws.answers = [USER]

    assert provider.get_auth_user_id(token(iss=f"https://issuer-cognito-idp.{REGION}.amazonaws.com/{POOL}")) == SUB


@pytest.mark.parametrize(
    "value", ["", "not a token", "access.1.sig", "header-part.payload-part.signature_part", "a.b", "토큰.토큰.토큰",
              f"a.{segment([1])}.c", f"a.{segment(b'[' * 2000)}.c", "a." + "b" * 5000 + ".c"],
)
def test_values_that_are_not_cognito_tokens_send_nothing(aws, provider, value):
    assert provider.get_auth_user_id(value) is None
    assert aws.calls == []


def test_a_user_answer_for_another_sub_is_rejected(aws, provider):
    aws.answers = [(200, {"Username": "u", "UserAttributes": [{"Name": "sub", "Value": OPERATOR}]})]

    assert get_user(provider) is None


@pytest.mark.parametrize("call", [sign_in, refresh])
@pytest.mark.parametrize("changes", [{"iss": f"https://cognito-idp.{REGION}.amazonaws.com/{REGION}_OTHERPOOL"},
                                     {"client_id": "otherclient"}, {"sub": "not-a-uuid"}])
def test_issued_tokens_that_do_not_match_the_settings_are_config_errors(aws, provider, call, changes):
    aws.answers = [issued(token(**changes))]

    with pytest.raises(AuthConfigError) as info:
        call(provider)
    assert_clean(info.value)


# --- AC-6: 발급의 단계별 실패 ---


@pytest.mark.parametrize(
    ("answer", "expected"),
    [(error("InvalidPasswordException"), AccountInputRejected), (error("TooManyRequestsException"), AuthRateLimited),
     (error("AccessDeniedException"), AuthConfigError), (error("ExpiredTokenException"), AuthUnavailable)],
)
def test_a_refused_password_step_deletes_the_new_username(aws, provider, answer, expected):
    aws.answers = [CREATED, answer, OK]

    with pytest.raises(expected) as info:
        create(provider)
    assert not isinstance(info.value, AuthCreationUncertain)
    assert aws.operations == ["AdminCreateUser", "AdminSetUserPassword", "AdminDeleteUser"]
    assert aws.calls[2][1] == {"UserPoolId": POOL, "Username": aws.calls[0][1]["Username"]}


def test_a_failed_cleanup_is_handed_to_the_caller(aws, provider):
    aws.answers = [CREATED, error("AccessDeniedException"), error("AccessDeniedException")]

    with pytest.raises(AuthCreationUncertain) as info:
        create(provider)
    assert info.value.user_id == aws.calls[0][1]["Username"]


@pytest.mark.parametrize("attributes", [[], [{"Name": "sub", "Value": "not-a-uuid"}]])
def test_an_account_without_a_usable_sub_is_deleted(aws, provider, attributes):
    aws.answers = [(200, {"User": {"Attributes": attributes}}), OK, OK]

    with pytest.raises(AuthConfigError):
        create(provider)
    assert aws.calls[2] == ("AdminDeleteUser", {"UserPoolId": POOL, "Username": aws.calls[0][1]["Username"]})


def test_deleting_a_missing_user_is_not_a_success(aws, provider):
    """결과를 모르는 생성이 뒤늦게 반영될 수 있다. 호출하는 쪽이 ID를 로그에 남긴다."""
    aws.answers = [error("UserNotFoundException")]

    with pytest.raises(SupabaseConfigError):
        delete(provider)


# --- 앱 전체: AUTH_PROVIDER=cognito로 API를 부른다 ---


class ProfileStore(FakeSupabase):
    fail_profile = False

    @property
    def auth(self):
        raise AssertionError("cognito에서 Supabase Auth를 부르면 안 된다")

    def create_member_profile(self, user_id, display_name):
        if self.fail_profile:
            raise SupabaseUnavailable("down")
        self.profiles[user_id] = Profile("member", True, display_name)


@pytest.fixture
def cognito_env(monkeypatch):
    for name, value in {
        "AUTH_PROVIDER": "cognito", "COGNITO_REGION": REGION, "COGNITO_USER_POOL_ID": POOL, "COGNITO_CLIENT_ID": CLIENT_ID,
        "SESSION_SIGNING_KEY": "synthetic-signing-key-for-all-tests",
    }.items():
        monkeypatch.setenv(name, value)


@pytest.fixture
def api(monkeypatch, aws, provider, cognito_env):
    db = ProfileStore()
    db.profiles[SUB] = Profile("member", True, "Member")
    db.profiles[OPERATOR] = Profile("operator", True, "Operator")
    monkeypatch.setattr(cognito_auth, "_provider", provider)
    with TestClient(build_accounts_app(db), base_url="https://testserver", cookies=None) as client:
        yield db, client


def cookies_of(refresh_token=REFRESH, access=None) -> dict:
    values = {SESSION_COOKIE: access} if access else {}
    if refresh_token:
        values[REFRESH_COOKIE] = encode_refresh_cookie(keyed_hash, refresh_token, new_deadline())
    return {"Cookie": "; ".join(f"{name}={value}" for name, value in values.items())}


def cleared(response) -> bool:
    lines = response.headers.get_list("set-cookie")
    return len(lines) == 2 and all("Max-Age=0" in line for line in lines)


def issue(client):
    # 운영자의 GetUser 답이 첫 번째다.
    return client.post("/api/admin/users", json=BODY, headers={**origin(), **cookie(token(sub=OPERATOR))})


OPERATOR_USER = (200, {"Username": "o", "UserAttributes": [{"Name": "sub", "Value": OPERATOR}]})


def login(client):
    return client.post("/api/auth/login", json={"email": f" {EMAIL.upper()} ", "password": PASSWORD}, headers=origin())


def test_login_sets_cookies_that_the_next_request_can_use(aws, api):
    _, client = api
    long_refresh = "r" * 2500
    aws.answers = [issued(refresh=long_refresh), USER]

    response = login(client)

    assert response.status_code == 200
    assert response.json() == {"user": {"role": "member", "display_name": "Member"}}
    assert aws.calls[0][1]["AuthParameters"]["USERNAME"] == EMAIL
    stored = {name: response.cookies[name].strip('"') for name in (SESSION_COOKIE, REFRESH_COOKIE)}
    assert decode_refresh_cookie(keyed_hash, stored[REFRESH_COOKIE]).refresh_token == long_refresh
    client.cookies.clear()
    me = client.get("/api/me", headers={"Cookie": f"{SESSION_COOKIE}={stored[SESSION_COOKIE]}"})
    assert me.json() == {"authenticated": True, "role": "member", "display_name": "Member"}


@pytest.mark.parametrize(
    ("answer", "status", "code"),
    [(error("NotAuthorizedException"), 401, "invalid_credentials"),
     (error("PasswordResetRequiredException"), 401, "invalid_credentials"),
     (error("TooManyRequestsException"), 503, "service_unavailable"),
     (error("AccessDeniedException"), 500, "internal_error"),
     (TIMEOUT, 503, "service_unavailable")],
)
def test_login_failures(aws, api, answer, status, code):
    _, client = api
    aws.answers = [answer]

    response = login(client)

    assert (response.status_code, response.json()["error"]["code"]) == (status, code)
    assert "set-cookie" not in response.headers
    assert PRIVATE_TEXT not in response.text and POOL not in response.text


def test_an_expired_access_token_is_refreshed_and_both_cookies_are_replaced(aws, api):
    _, client = api
    aws.answers = [error("NotAuthorizedException"), issued(refresh="synthetic-refresh-two")]

    response = client.get("/api/me", headers=cookies_of(access=token()))

    assert response.json()["authenticated"] is True
    assert aws.operations == ["GetUser", "GetTokensFromRefreshToken"]
    assert decode_refresh_cookie(keyed_hash, response.cookies[REFRESH_COOKIE].strip('"')).refresh_token == "synthetic-refresh-two"


@pytest.mark.parametrize(
    ("answer", "status", "clears"),
    [(error("NotAuthorizedException"), 200, True), (error("RefreshTokenReuseException"), 200, True),
     (error("TooManyRequestsException"), 503, False), (error("ResourceNotFoundException"), 500, False),
     (error("InternalErrorException", 500), 503, False)],
)
def test_only_an_ended_session_clears_the_cookies(aws, api, answer, status, clears):
    _, client = api
    aws.answers = [answer]

    response = client.get("/api/me", headers=cookies_of())

    assert response.status_code == status
    assert cleared(response) is clears


def test_a_foreign_token_is_a_visitor_and_its_cookie_is_cleared(aws, api):
    _, client = api

    response = client.get("/api/me", headers=cookies_of(refresh_token=None, access=token(client_id="otherclient")))

    assert response.json() == {"authenticated": False}
    assert cleared(response)
    assert aws.calls == []


@pytest.mark.parametrize("access", [None, "expired"])
def test_logout_revokes_the_cookie_token_without_refreshing_first(aws, api, access):
    """먼저 갱신하면 쿠키의 옛 토큰이 회전 유예 시간 동안 살아남는다."""
    _, client = api
    aws.answers = [OK]

    response = client.post("/api/auth/logout", headers={**origin(), **cookies_of(access=access and token())})

    assert response.status_code == 204 and cleared(response)
    assert aws.calls == [("RevokeToken", {"Token": REFRESH, "ClientId": CLIENT_ID})]


def test_logout_clears_the_cookies_even_when_cognito_is_down(aws, api):
    _, client = api
    aws.answers = [TIMEOUT]

    response = client.post("/api/auth/logout", headers={**origin(), **cookies_of()})

    assert response.status_code == 204 and cleared(response)


def test_an_inactive_account_loses_its_session(aws, api):
    db, client = api
    db.profiles[SUB] = Profile("member", False, "Member")
    aws.answers = [USER, OK]

    response = client.get("/api/me", headers=cookies_of(access=token()))

    assert response.json() == {"authenticated": False} and cleared(response)
    assert aws.calls[1] == ("RevokeToken", {"Token": REFRESH, "ClientId": CLIENT_ID})


def test_issuing_an_account_stores_the_sub(aws, api):
    db, client = api
    aws.answers = [OPERATOR_USER, CREATED, OK]
    del db.profiles[SUB]

    response = issue(client)

    assert (response.status_code, response.json()) == (201, {"id": SUB, "role": "member"})
    assert db.profiles[SUB].role == "member"


@pytest.mark.parametrize("deleted", [True, False])
def test_a_profile_failure_deletes_the_username_not_the_sub(aws, api, caplog, deleted):
    db, client = api
    db.fail_profile = True
    aws.answers = [OPERATOR_USER, CREATED, OK, OK if deleted else TIMEOUT]

    response = issue(client)

    username = aws.calls[1][1]["Username"]
    assert response.status_code == 500
    assert aws.calls[3] == ("AdminDeleteUser", {"UserPoolId": POOL, "Username": username})
    assert (f"cleanup_failed auth_user_id={username}" in caplog.text) is not deleted


@pytest.mark.parametrize("step", [1, 2])
def test_an_uncertain_step_deletes_only_the_username(aws, api, caplog, step):
    db, client = api
    aws.answers = [OPERATOR_USER, *([TIMEOUT] if step == 1 else [CREATED, TIMEOUT]), error("UserNotFoundException")]

    response = issue(client)

    username = aws.calls[1][1]["Username"]
    assert response.status_code == 503
    assert [call for call in aws.calls if call[0] == "AdminDeleteUser"] == [
        ("AdminDeleteUser", {"UserPoolId": POOL, "Username": username})]
    assert f"cleanup_unconfirmed auth_user_id={username}" in caplog.text
    assert username not in response.text


@pytest.mark.parametrize(
    ("code", "status", "expected"),
    [("AliasExistsException", 409, "conflict"), ("InvalidPasswordException", 422, "validation_failed"),
     ("TooManyRequestsException", 429, "rate_limited"), ("AccessDeniedException", 500, "internal_error")],
)
def test_refused_issuance_deletes_nothing(aws, api, code, status, expected):
    _, client = api
    aws.answers = [OPERATOR_USER, error(code)]

    response = issue(client)

    assert (response.status_code, response.json()["error"]["code"]) == (status, expected)
    assert aws.operations == ["GetUser", "AdminCreateUser"]


def test_a_rejected_email_names_the_field_without_the_upstream_text(aws, api, caplog):
    _, client = api
    message = "Invalid email address format."
    aws.answers = [OPERATOR_USER, invalid_parameter(message)]

    response = issue(client)

    assert response.status_code == 422
    assert [(f["name"], f["reason"]) for f in response.json()["error"]["fields"]] == [("email", "invalid_value")]
    assert message not in response.text and message not in caplog.text
    assert aws.operations == ["GetUser", "AdminCreateUser"]


# --- 공급자 선택과 시작 검사 ---


@pytest.fixture
def deployed(monkeypatch):
    """stg·prd의 공통 필수 값이 모두 있는 상태."""
    for name in ("VERCEL", "VERCEL_ENV"):
        monkeypatch.delenv(name, raising=False)
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.setenv(name, "1")
    monkeypatch.setenv("ALLOWED_ORIGINS", "https://app.example.com")
    monkeypatch.setenv("IMAGE_STORAGE", "supabase")
    monkeypatch.setenv("AUTH_PROVIDER", "supabase")
    monkeypatch.setenv("AI_AUTH_MODE", "task_role")


def startup_error() -> str:
    with pytest.raises(ConfigError) as info:
        install_common_layer(FastAPI())
    return str(info.value)


# AC-1
@pytest.mark.parametrize("settings", [{"APP_ENV": "local"}, {"VERCEL": "1", "VERCEL_ENV": "preview"}])
@pytest.mark.parametrize("value", [None, "", "  ", "supabase", " supabase\n"])
def test_local_and_vercel_default_to_supabase(monkeypatch, settings, value):
    for name, item in {**settings, **({} if value is None else {"AUTH_PROVIDER": value})}.items():
        monkeypatch.setenv(name, item)
    db = FakeSupabase()

    install_common_layer(FastAPI())

    assert auth_provider_name() == "supabase"
    assert get_auth_provider(db) is db.auth


def test_cognito_replaces_the_supabase_provider(monkeypatch, cognito_env):
    monkeypatch.setattr(cognito_auth, "_provider", None)

    first, second = get_auth_provider(FakeSupabase()), get_auth_provider(FakeSupabase())

    assert isinstance(first, CognitoAuthProvider) and first is second


# AC-2
@pytest.mark.parametrize("env", ["stg", "prd"])
@pytest.mark.parametrize("value", [None, "", "  "])
def test_deployed_environments_need_an_explicit_provider(monkeypatch, deployed, env, value):
    monkeypatch.setenv("APP_ENV", env)
    if value is None:
        monkeypatch.delenv("AUTH_PROVIDER")
    else:
        monkeypatch.setenv("AUTH_PROVIDER", value)

    assert startup_error() == "missing required settings: AUTH_PROVIDER"


@pytest.mark.parametrize("env", ["stg", "prd"])
def test_supabase_needs_no_cognito_settings(monkeypatch, deployed, env):
    monkeypatch.setenv("APP_ENV", env)

    install_common_layer(FastAPI())


# AC-2, AC-3
@pytest.mark.parametrize("env", ["stg", "prd", "local"])
@pytest.mark.parametrize("name", ["COGNITO_REGION", "COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID", "SESSION_SIGNING_KEY"])
@pytest.mark.parametrize("value", [None, "", "  "])
def test_cognito_needs_each_of_its_settings(monkeypatch, deployed, cognito_env, env, name, value):
    monkeypatch.setenv("APP_ENV", env)
    if value is None:
        monkeypatch.delenv(name)
    else:
        monkeypatch.setenv(name, value)

    assert startup_error() == f"missing required settings: {name}"


@pytest.mark.parametrize("env", ["stg", "prd", "local"])
def test_cognito_starts_with_complete_settings_and_surrounding_spaces(monkeypatch, deployed, cognito_env, env):
    monkeypatch.setenv("APP_ENV", env)
    for name, value in {"AUTH_PROVIDER": " cognito\n", "COGNITO_REGION": f" {REGION}", "COGNITO_USER_POOL_ID": f"{POOL}\r\n",
                        "COGNITO_CLIENT_ID": f" {CLIENT_ID} "}.items():
        monkeypatch.setenv(name, value)

    install_common_layer(FastAPI())

    assert CognitoSettings.from_env() == SETTINGS


@pytest.mark.parametrize(
    ("name", "value"),
    [("AUTH_PROVIDER", "Cognito-secret"), ("COGNITO_REGION", "seoul-secret"), ("COGNITO_USER_POOL_ID", "us-east-1_secret"),
     ("COGNITO_USER_POOL_ID", f"{REGION}_a/secret"), ("COGNITO_CLIENT_ID", "client secret"),
     ("SESSION_SIGNING_KEY", "short-secret")],
)
def test_unusable_values_stop_startup_without_being_shown(monkeypatch, cognito_env, name, value):
    monkeypatch.setenv(name, value)

    message = startup_error()

    assert name in message and "secret" not in message


# AC-3
def test_cognito_never_signs_with_the_supabase_key(monkeypatch, cognito_env):
    monkeypatch.setenv("SUPABASE_SECRET_KEY", "synthetic-supabase-key-for-signing-tests")
    monkeypatch.delenv("SESSION_SIGNING_KEY")

    with pytest.raises(ConfigError) as info:
        keyed_hash("x")
    assert str(info.value) == "SESSION_SIGNING_KEY is not set"


# AC-8
def test_settings_and_provider_do_not_show_the_pool(provider):
    for text in (repr(SETTINGS), str(SETTINGS), repr(provider)):
        assert POOL not in text and CLIENT_ID not in text


# --- 새 비밀번호 규칙: 8자 이상, 문자 종류는 강제하지 않는다 ---


@pytest.mark.parametrize(
    ("password", "reason"),
    [("", "required"), ("a" * 7, "out_of_range"), ("가" * 7, "out_of_range"), ("a" * 73, "too_long"), ("가" * 25, "too_long")],
)
def test_password_length_is_checked_before_cognito(aws, api, password, reason):
    _, client = api
    aws.answers = [OPERATOR_USER]

    response = client.post("/api/admin/users", json={**BODY, "initial_password": password},
                           headers={**origin(), **cookie(token(sub=OPERATOR))})

    assert response.status_code == 422
    assert [(f["name"], f["reason"]) for f in response.json()["error"]["fields"]] == [("initial_password", reason)]
    assert aws.operations == ["GetUser"]


@pytest.mark.parametrize("password", ["a" * 8, "가" * 8, "12345678"])
def test_eight_characters_of_any_kind_are_enough(aws, api, password):
    _, client = api
    aws.answers = [OPERATOR_USER, CREATED, OK]

    response = client.post("/api/admin/users", json={**BODY, "initial_password": password},
                           headers={**origin(), **cookie(token(sub=OPERATOR))})

    assert response.status_code == 201

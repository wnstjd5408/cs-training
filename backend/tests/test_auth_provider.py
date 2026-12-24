"""인증 공급자 인터페이스 (MEG-357). 로그인·갱신·발급의 동작은 기존 시험(test_accounts, test_supabase_client,
test_account_issuance)이 그대로 확인한다. 여기서는 새로 생긴 경계만 본다: 인터페이스의 범위, 세션 폐기가 받는 토큰,
옮기기 전 import 경로."""

import httpx
import pytest
from fastapi.testclient import TestClient

from app import auth_provider, supabase
from app.auth_provider import AuthProvider, AuthSession, SessionTokens, SupabaseAuthProvider
from app.config import REFRESH_COOKIE, SESSION_COOKIE
from app.supabase import Profile, SupabaseClient
from support import FakeAuth, FakeSupabase, build_accounts_app, origin

MEMBER = "00000000-0000-0000-0000-00000000000a"
INACTIVE = "00000000-0000-0000-0000-00000000000c"
# 구조만 맞춘 가짜 값(base64url 세 구간). 실제 JWT처럼 보이는 값은 비밀 검사기가 오탐하므로 쓰지 않는다.
ACCESS = "header-part.payload-part.signature_part"

OPERATIONS = {
    "sign_in_with_password",
    "refresh_session",
    "revoke_session",
    "get_auth_user_id",
    "create_auth_user",
    "delete_auth_user",
}


def public_names(cls) -> set[str]:
    return {name for name in vars(cls) if not name.startswith("_")}


# --- AC-3: 인터페이스의 범위 ---


def test_interface_has_the_six_auth_operations_and_nothing_about_profiles_or_counters():
    assert public_names(AuthProvider) == OPERATIONS


def test_supabase_provider_exposes_only_the_interface():
    # 값이 없는 속성 선언은 vars에 나오지 않아 따로 더한다.
    assert public_names(SupabaseAuthProvider) == OPERATIONS | {"revokes_by_refresh_token"}
    assert SupabaseAuthProvider.revokes_by_refresh_token is False


@pytest.mark.parametrize("implementation", [SupabaseAuthProvider, FakeAuth, FakeSupabase])
def test_every_implementation_has_all_operations(implementation):
    assert all(callable(getattr(implementation, name, None)) for name in OPERATIONS)


def test_fake_auth_alone_knows_nothing_about_profiles_or_counters():
    assert not {"profiles", "get_profile", "create_member_profile", "rpc"} & set(dir(FakeAuth()))


# --- 세션 폐기: Supabase 구현은 액세스 토큰으로 이 세션만 끊는다 ---


def provider_with(handler) -> SupabaseAuthProvider:
    http = httpx.Client(transport=httpx.MockTransport(handler))
    return SupabaseClient("https://project.supabase.co/", "sb_secret_test", http).auth


def test_supabase_revoke_uses_the_access_token_and_never_sends_the_refresh_token():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"], seen["url"] = request.method, str(request.url)
        seen["authorization"] = request.headers["authorization"]
        seen["sent"] = str(request.url) + request.content.decode() + str(dict(request.headers))
        return httpx.Response(204)

    tokens = SessionTokens(access_token=ACCESS, refresh_token="refresh-token-value")

    assert provider_with(handler).revoke_session(tokens) is True
    assert seen["method"] == "POST"
    assert seen["url"] == "https://project.supabase.co/auth/v1/logout?scope=local"
    assert seen["authorization"] == f"Bearer {ACCESS}"
    assert "refresh-token-value" not in seen["sent"]


@pytest.mark.parametrize("access_token", [None, "", "not a token"])
def test_supabase_revoke_without_a_usable_access_token_sends_nothing(access_token):
    calls = []
    provider = provider_with(lambda r: calls.append(r) or httpx.Response(204))

    assert provider.revoke_session(SessionTokens(access_token=access_token, refresh_token="refresh-token-value")) is False
    assert calls == []


def test_client_sign_out_goes_through_the_provider():
    client = SupabaseClient(
        "https://project.supabase.co/",
        "sb_secret_test",
        httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(204))),
    )
    seen = []
    client.auth.revoke_session = lambda tokens: seen.append(tokens) or True

    assert client.sign_out(ACCESS) is True
    assert seen == [SessionTokens(access_token=ACCESS, refresh_token=None)]


def test_session_tokens_do_not_show_token_values_when_printed():
    tokens = SessionTokens(access_token=ACCESS, refresh_token="refresh-token-value")

    assert ACCESS not in repr(tokens) and "refresh-token-value" not in repr(tokens)
    assert repr(SessionTokens(access_token=None, refresh_token="x")) == "SessionTokens(access=False, refresh=True)"


def test_auth_session_does_not_show_token_values_when_printed():
    session = AuthSession(access_token=ACCESS, refresh_token="refresh-token-value", user_id=MEMBER, expires_in=3600)

    for text in (repr(session), str(session), f"{session}"):
        assert ACCESS not in text and "refresh-token-value" not in text
    assert repr(session) == f"AuthSession(user_id='{MEMBER}', expires_in=3600)"
    # 값과 비교는 그대로다. repr만 가린다.
    assert (session.access_token, session.refresh_token) == (ACCESS, "refresh-token-value")
    assert session == AuthSession(ACCESS, "refresh-token-value", MEMBER, 3600)
    assert session != AuthSession("other.access.token", "refresh-token-value", MEMBER, 3600)


# --- 앱은 폐기할 때 세션 전체(액세스·리프레시 토큰)를 넘긴다 ---


class RecordingFake(FakeSupabase):
    def revoke_session(self, tokens: SessionTokens) -> bool:
        self.revoke_args.append(tokens)
        return super().revoke_session(tokens)


@pytest.fixture
def fake(monkeypatch) -> RecordingFake:
    fake = RecordingFake()
    fake.revoke_args = []
    fake.add_account("member@example.test", "right-pw", MEMBER)
    fake.add_account("inactive@example.test", "inactive-pw", INACTIVE, is_active=False)
    monkeypatch.setattr("app.session.now", lambda: fake.now)
    monkeypatch.setenv("VERCEL", "1")
    return fake


@pytest.fixture
def client(fake) -> TestClient:
    return TestClient(build_accounts_app(fake))


def login(client, email="member@example.test", password="right-pw"):
    return client.post("/api/auth/login", json={"email": email, "password": password}, headers=origin())


def session_of(response) -> tuple[dict[str, str], SessionTokens]:
    """로그인 응답의 쿠키(다음 요청에 실을 헤더)와 그 안의 토큰."""
    cookies = {name: response.cookies[name].strip('"') for name in (SESSION_COOKIE, REFRESH_COOKIE)}
    header = {"Cookie": "; ".join(f'{name}="{value}"' for name, value in cookies.items())}
    tokens = SessionTokens(
        access_token=cookies[SESSION_COOKIE], refresh_token=cookies[REFRESH_COOKIE].split(".", 2)[2]
    )
    return header, tokens


def fresh_client(fake) -> TestClient:
    """쿠키를 기억하지 않는 클라이언트. 요청마다 Cookie 헤더로만 보낸다."""
    return TestClient(build_accounts_app(fake), cookies=None)


def test_logout_revokes_with_both_tokens_of_the_browser_session(fake):
    header, tokens = session_of(login(fresh_client(fake)))

    response = fresh_client(fake).post("/api/auth/logout", headers={**origin(), **header})

    assert response.status_code == 204
    assert fake.revoke_args == [tokens]
    assert tokens.access_token and tokens.refresh_token


def test_logout_never_refreshes_first_when_the_provider_revokes_by_refresh_token(fake):
    """구현 클래스가 아니라 공급자의 속성으로 정한다. Cognito를 감싸거나 대신하는 구현도 같은 경로를 탄다."""
    header, tokens = session_of(login(fresh_client(fake)))
    fake.revokes_by_refresh_token = True
    fake.expire_access(tokens.access_token)

    response = fresh_client(fake).post("/api/auth/logout", headers={**origin(), **header})

    assert response.status_code == 204
    assert fake.revoke_args == [tokens]
    assert "refresh" not in fake.auth_calls


def test_logout_with_an_expired_access_token_revokes_the_refreshed_session(fake):
    header, tokens = session_of(login(fresh_client(fake)))
    fake.expire_access(tokens.access_token)

    fresh_client(fake).post("/api/auth/logout", headers={**origin(), **header})

    first, second = fake.revoke_args
    assert first == tokens
    # 갱신으로 받은 새 토큰 쌍이다. 옛 쌍으로는 끊을 수 없다.
    assert second.access_token not in (None, tokens.access_token)
    assert second.refresh_token not in (None, tokens.refresh_token)
    assert not fake.session_alive(tokens.refresh_token)


def test_logout_with_only_a_refresh_cookie_does_not_revoke_before_refreshing(fake):
    header, tokens = session_of(login(fresh_client(fake)))
    refresh_only = {"Cookie": header["Cookie"].split("; ")[1]}
    fake.auth_calls.clear()

    fresh_client(fake).post("/api/auth/logout", headers={**origin(), **refresh_only})

    assert fake.auth_calls == ["refresh", "logout"]
    assert len(fake.revoke_args) == 1 and fake.revoke_args[0].refresh_token != tokens.refresh_token
    assert not fake.session_alive(tokens.refresh_token)


def test_logout_with_only_an_access_cookie_that_auth_rejects_stops_quietly(fake, caplog):
    header, tokens = session_of(login(fresh_client(fake)))
    access_only = {"Cookie": header["Cookie"].split("; ")[0]}
    fake.expire_access(tokens.access_token)
    fake.auth_calls.clear()

    with caplog.at_level("WARNING"):
        response = fresh_client(fake).post("/api/auth/logout", headers={**origin(), **access_only})

    assert response.status_code == 204
    # 리프레시 쿠키가 없으니 갱신하지 않고 끝낸다. 오류를 삼켜 경고를 남기지도 않는다.
    assert fake.auth_calls == ["logout"]
    assert fake.revoke_args == [SessionTokens(access_token=tokens.access_token, refresh_token=None)]
    assert [record for record in caplog.records if record.levelname in ("WARNING", "ERROR")] == []


def broken_signing_key(monkeypatch):
    def broken(value: str) -> str:
        raise RuntimeError("signing key unavailable")

    monkeypatch.setattr("app.auth.keyed_hash", broken)


def test_logout_still_revokes_when_the_refresh_cookie_cannot_be_read(fake, monkeypatch, caplog):
    header, tokens = session_of(login(fresh_client(fake)))
    broken_signing_key(monkeypatch)

    with caplog.at_level("WARNING"):
        response = fresh_client(fake).post("/api/auth/logout", headers={**origin(), **header})

    assert response.status_code == 204
    # 쿠키 해석이 실패해도 액세스 토큰으로 하는 폐기는 빠지지 않는다.
    assert fake.revoke_args == [SessionTokens(access_token=tokens.access_token, refresh_token=None)]
    assert not fake.session_alive(tokens.access_token)
    messages = [record.getMessage() for record in caplog.records]
    assert "stage=auth refresh cookie unreadable: RuntimeError" in messages
    assert not any(tokens.refresh_token in message for message in messages)


def test_deactivated_user_is_still_revoked_when_the_refresh_cookie_cannot_be_read(fake, monkeypatch):
    header, tokens = session_of(login(fresh_client(fake)))
    fake.profiles[MEMBER] = Profile(role="member", is_active=False)
    broken_signing_key(monkeypatch)

    response = fresh_client(fake).get("/api/me", headers=header)

    assert response.json() == {"authenticated": False}
    assert fake.revoke_args == [SessionTokens(access_token=tokens.access_token, refresh_token=None)]
    assert not fake.session_alive(tokens.access_token)


def test_login_to_an_inactive_account_revokes_the_whole_new_session(fake):
    response = login(fresh_client(fake), email="inactive@example.test", password="inactive-pw")

    assert response.status_code == 401
    (tokens,) = fake.revoke_args
    assert tokens.access_token and tokens.refresh_token
    assert not fake.session_alive(tokens.access_token)


def test_deactivated_user_is_revoked_with_the_tokens_from_the_cookies(fake):
    header, tokens = session_of(login(fresh_client(fake)))
    fake.profiles[MEMBER] = Profile(role="member", is_active=False)

    response = fresh_client(fake).get("/api/me", headers=header)

    assert response.json() == {"authenticated": False}
    assert fake.revoke_args == [tokens]


def test_deactivated_user_after_a_refresh_is_revoked_with_the_refreshed_tokens(fake):
    header, tokens = session_of(login(fresh_client(fake)))
    fake.expire_access(tokens.access_token)
    fake.profiles[MEMBER] = Profile(role="member", is_active=False)

    fresh_client(fake).get("/api/me", headers=header)

    (revoked,) = fake.revoke_args
    assert revoked.access_token not in (None, tokens.access_token)
    assert revoked.refresh_token not in (None, tokens.refresh_token)
    assert fake.sessions == {}


def test_deactivated_user_without_a_refresh_cookie_is_revoked_with_the_access_token_only(fake):
    header, tokens = session_of(login(fresh_client(fake)))
    access_only = {"Cookie": header["Cookie"].split("; ")[0]}
    fake.profiles[MEMBER] = Profile(role="member", is_active=False)

    fresh_client(fake).get("/api/me", headers=access_only)

    assert fake.revoke_args == [SessionTokens(access_token=tokens.access_token, refresh_token=None)]


# --- 옮기기 전 import 경로 ---


@pytest.mark.parametrize(
    "name", ["AuthSession", "AuthCreationUncertain", "AuthRateLimited", "EmailExists", "AccountInputRejected"]
)
def test_moved_names_are_still_importable_from_app_supabase(name):
    assert getattr(supabase, name) is getattr(auth_provider, name)

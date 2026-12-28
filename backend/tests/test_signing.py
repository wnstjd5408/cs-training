"""세션 서명 키 분리 (MEG-353). 새 키가 없으면 Supabase 키, 있으면 새 키로만 서명한다."""

import hashlib
import hmac
import logging

import pytest
from fastapi import FastAPI

from app import session
from app.common import install_common_layer
from app.config import REFRESH_COOKIE, REQUIRED_WHEN_DEPLOYED, SESSION_COOKIE, ConfigError
from app.signing import check_signing_key, keyed_hash
from support import origin
from test_accounts import client, cookie_header, fake, login, me, set_cookies  # noqa: F401 — client·fake는 fixture다

SUPABASE_KEY = "synthetic-supabase-key-for-signing-tests"
NEW_KEY = "synthetic-session-key-for-signing-tests"


def legacy_hash(value: str) -> str:
    """분리하기 전 SupabaseClient.keyed_hash의 계산을 앱 코드와 따로 적은 것."""
    return hmac.new(SUPABASE_KEY.encode(), value.encode(), hashlib.sha256).hexdigest()[:32]


@pytest.fixture(autouse=True)
def _only_the_supabase_key(monkeypatch):
    monkeypatch.setenv("SUPABASE_SECRET_KEY", SUPABASE_KEY)
    monkeypatch.delenv("SESSION_SIGNING_KEY", raising=False)


def legacy_cookies(fake) -> tuple[dict, str]:  # noqa: F811
    """분리하기 전 코드가 만든 쿠키. 액세스 쿠키는 이미 만료돼 리프레시 쿠키로 이어 가야 한다."""
    auth = fake.sign_in_with_password("member@example.test", "right-pw")
    fake.expire_access(auth.access_token)
    fake.auth_calls.clear()
    value = session.encode_refresh_cookie(legacy_hash, auth.refresh_token, session.new_deadline())
    return {SESSION_COOKIE: {"value": auth.access_token}, REFRESH_COOKIE: {"value": value}}, auth.refresh_token


def test_hash_is_stable_and_hides_the_input():
    one = keyed_hash("203.0.113.1")

    assert one == keyed_hash("203.0.113.1")
    assert one != keyed_hash("203.0.113.2")
    assert "203.0.113.1" not in one and len(one) == 32


# --- AC-1: 새 값이 없으면 기존 쿠키와 제한 키가 그대로다 ---


@pytest.mark.parametrize("value", [None, "", "  "])
def test_without_the_new_key_the_hash_is_unchanged(monkeypatch, value):
    if value is not None:
        monkeypatch.setenv("SESSION_SIGNING_KEY", value)

    assert keyed_hash("email:member@example.test") == legacy_hash("email:member@example.test")


def test_without_the_new_key_an_existing_cookie_still_refreshes(client, fake):  # noqa: F811
    cookies, _ = legacy_cookies(fake)

    response = me(client, cookies)

    assert response.json()["authenticated"] is True
    deadline, signature, refresh = set_cookies(response)[REFRESH_COOKIE]["value"].split(".", 2)
    assert signature == legacy_hash(f"session_deadline:{deadline}:{refresh}")


def test_without_the_new_key_login_limits_use_the_same_counter(client, fake):  # noqa: F811
    login(client, password="wrong-pw")

    assert fake.hits(f"login_failure:{legacy_hash('email:member@example.test')}", 15 * 60) == 1
    assert fake.hits(f"login_ip:{legacy_hash('ip:203.0.113.1')}", 15 * 60) == 1


# --- AC-2: 새 값이 있으면 Supabase 키로 서명한 쿠키를 거절하고 지운다 ---


def test_new_key_rejects_and_clears_a_cookie_signed_with_the_supabase_key(client, fake, monkeypatch):  # noqa: F811
    cookies, refresh_token = legacy_cookies(fake)
    monkeypatch.setenv("SESSION_SIGNING_KEY", NEW_KEY)

    response = me(client, cookies)

    assert response.json() == {"authenticated": False}
    cleared = set_cookies(response)
    assert set(cleared) == {SESSION_COOKIE, REFRESH_COOKIE}
    assert all(c["max-age"] == "0" for c in cleared.values())
    # 서명에서 거절했다. 리프레시 토큰은 Auth로 보내지 않았다.
    assert "refresh" not in fake.auth_calls
    assert fake.session_alive(refresh_token)


def test_new_key_signs_and_accepts_its_own_cookies(client, fake, monkeypatch):  # noqa: F811
    monkeypatch.setenv("SESSION_SIGNING_KEY", NEW_KEY)
    cookies = set_cookies(login(client))
    fake.expire_access(cookies[SESSION_COOKIE]["value"])

    assert me(client, cookies).json()["authenticated"] is True
    assert keyed_hash("x") != legacy_hash("x")


def test_surrounding_whitespace_does_not_change_the_new_key(monkeypatch):
    monkeypatch.setenv("SESSION_SIGNING_KEY", NEW_KEY)
    expected = keyed_hash("x")
    monkeypatch.setenv("SESSION_SIGNING_KEY", f" {NEW_KEY}\r\n")

    assert keyed_hash("x") == expected


# --- AC-3: 키 값이 로그·응답·오류에 나오지 않는다 ---


def test_rejecting_a_cookie_leaks_no_key(client, fake, monkeypatch, caplog):  # noqa: F811
    caplog.set_level(logging.DEBUG)
    cookies, _ = legacy_cookies(fake)
    monkeypatch.setenv("SESSION_SIGNING_KEY", NEW_KEY)

    rejected = me(client, cookies)
    logout = client.post("/api/auth/logout", headers={**origin(), **cookie_header(cookies)})
    wrong = login(client, password="wrong-pw")

    seen = caplog.text + "".join(r.text + str(r.headers) for r in (rejected, logout, wrong))
    assert caplog.records
    assert NEW_KEY not in seen and SUPABASE_KEY not in seen


def test_missing_keys_name_only_the_variables(monkeypatch):
    monkeypatch.delenv("SUPABASE_SECRET_KEY")

    with pytest.raises(ConfigError) as info:
        keyed_hash("x")

    assert str(info.value) == "SESSION_SIGNING_KEY or SUPABASE_SECRET_KEY is not set"


@pytest.mark.parametrize("env", ["stg", "prd"])
@pytest.mark.parametrize("value", ["", "   ", "short-secret-value", "a" * 31 + "\n"])
def test_blank_or_short_key_stops_startup_without_showing_it(monkeypatch, env, value):
    for name in ("VERCEL", "VERCEL_ENV"):
        monkeypatch.delenv(name, raising=False)
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.setenv(name, "1")
    monkeypatch.setenv("AUTH_PROVIDER", "supabase")
    monkeypatch.setenv("APP_ENV", env)
    monkeypatch.setenv("SESSION_SIGNING_KEY", value)

    with pytest.raises(ConfigError) as info:
        install_common_layer(FastAPI())

    assert str(info.value) == "SESSION_SIGNING_KEY must have at least 32 characters"


@pytest.mark.parametrize(("env", "value"), [("stg", None), ("stg", NEW_KEY), ("prd", "a" * 32), ("local", "short")])
def test_absent_long_or_local_key_passes_the_startup_check(monkeypatch, env, value):
    for name in ("VERCEL", "VERCEL_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("APP_ENV", env)
    if value is not None:
        monkeypatch.setenv("SESSION_SIGNING_KEY", value)

    check_signing_key()

"""DB 주소 분리(DB_REST_URL·DB_REST_JWT) 시험 (MEG-364). 네트워크 없이 돈다.

실제 PostgREST와 Postgres에 붙이는 시험은 integration/test_postgrest_client.py에 있다.
"""

import ast
import logging
import traceback
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

import app.supabase
from app.auth_provider import SessionTokens
from app.common import install_common_layer
from app.config import REQUIRED_WHEN_DEPLOYED, ConfigError, DbRestSettings, db_rest_settings
from app.supabase import SupabaseClient, SupabaseConfigError, SupabaseUnavailable

URL = "http://127.0.0.1:3000"
JWT = "synthetic-header.synthetic-payload.synthetic-signature"
SUPABASE = "https://project.supabase.co"
SECRET = "sb_secret_test"
USER = "11111111-1111-4111-8111-111111111111"


@pytest.fixture(autouse=True)
def _not_on_vercel(monkeypatch):
    for name in ("VERCEL", "VERCEL_ENV", "VERCEL_TARGET_ENV", "VERCEL_GIT_COMMIT_REF"):
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def supabase_env(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", SUPABASE)
    monkeypatch.setenv("SUPABASE_SECRET_KEY", SECRET)


@pytest.fixture
def deployed(monkeypatch):
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.setenv(name, "1" if name.startswith("AI_") else "synthetic")
    monkeypatch.setenv("ALLOWED_ORIGINS", "https://app.example.com")
    monkeypatch.setenv("IMAGE_STORAGE", "supabase")
    monkeypatch.setenv("AUTH_PROVIDER", "supabase")
    monkeypatch.setenv("AI_AUTH_MODE", "task_role")


# --- 설정 읽기 ---


@pytest.mark.parametrize("env", [{}, {"DB_REST_URL": "", "DB_REST_JWT": " "}])
def test_no_settings_mean_supabase(env):
    assert db_rest_settings(env) is None


@pytest.mark.parametrize(("url", "expected"), [
    (URL, URL),
    (f" {URL}/\n", URL),
    ("https://db.example.com/rest/v1/", "https://db.example.com/rest/v1"),
    ("http://localhost:3000", "http://localhost:3000"),
    (f"https://{'a' * 63}.db-1.example/v1.2", f"https://{'a' * 63}.db-1.example/v1.2"),
])
def test_both_settings_are_read(url, expected):
    settings = db_rest_settings({"APP_ENV": "stg", "DB_REST_URL": url, "DB_REST_JWT": f"{JWT}\n"})
    assert (settings.url, settings.jwt) == (expected, JWT)


@pytest.mark.parametrize("env", [
    {"DB_REST_URL": URL}, {"DB_REST_JWT": JWT}, {"DB_REST_URL": URL, "DB_REST_JWT": " "}, {"DB_REST_URL": "", "DB_REST_JWT": JWT},
])
def test_half_of_the_settings_is_an_error(env):
    with pytest.raises(ConfigError) as info:
        db_rest_settings(env)
    assert str(info.value) == "DB_REST_URL and DB_REST_JWT must be set together"


@pytest.mark.parametrize("url", [
    "127.0.0.1:3000", "ftp://127.0.0.1", "http://", "http://user:private@127.0.0.1", "http://127.0.0.1:0",
    "http://127.0.0.1:70000", "http://127.0.0.1:3000?private=1", "http://127.0.0.1:3000/#private", "http://127.0.0.1:3000//x",
    # 호스트 라벨: 빈 라벨, 앞뒤 하이픈, 63자 초과, punycode, 없는 IPv4
    "https://a..b", "https://.", "https://a.example.", "https://-a.example", "https://a-.example",
    f"https://{'a' * 64}.example", "https://xn--zz--private", "https://a.XN--private", "https://1.2.3.999", "https://1.2.3",
    # 경로의 . 과 ..
    "http://127.0.0.1/../x", "http://127.0.0.1/x/..", "http://127.0.0.1/./x",
])
def test_a_malformed_url_is_an_error_without_the_value(url):
    with pytest.raises(ConfigError) as info:
        db_rest_settings({"DB_REST_URL": url, "DB_REST_JWT": JWT})
    assert str(info.value) == "DB_REST_URL is invalid: expected scheme://host[:port][/path]"


@pytest.mark.parametrize("jwt", ["private", "a.b", "a.b.c.d", "a.b.c d", "a.b.한글", "Bearer a.b.c"])
def test_a_malformed_token_is_an_error_without_the_value(jwt):
    with pytest.raises(ConfigError) as info:
        db_rest_settings({"DB_REST_URL": URL, "DB_REST_JWT": jwt})
    assert str(info.value) == "DB_REST_JWT is not a JWT"


@pytest.mark.parametrize("env", [{"APP_ENV": "stg"}, {"APP_ENV": "prd"}, {"VERCEL": "1"}])
def test_plain_http_stays_inside_the_task_when_deployed(env):
    settings = {"DB_REST_URL": "http://postgrest.internal:3000", "DB_REST_JWT": JWT}
    with pytest.raises(ConfigError, match="must use https unless it is a loopback address"):
        db_rest_settings({**env, **settings})
    assert db_rest_settings(settings).url == "http://postgrest.internal:3000"  # local


# --- 시작 검사 ---


@pytest.mark.parametrize("settings", [{"APP_ENV": "local"}, {"APP_ENV": "stg"}, {"APP_ENV": "prd"}, {"VERCEL": "1"}])
def test_startup_needs_neither_setting_but_rejects_half(monkeypatch, deployed, settings):
    for name, value in settings.items():
        monkeypatch.setenv(name, value)
    install_common_layer(FastAPI())

    monkeypatch.setenv("DB_REST_URL", URL)
    with pytest.raises(ConfigError, match="must be set together"):
        install_common_layer(FastAPI())

    monkeypatch.setenv("DB_REST_JWT", JWT)
    install_common_layer(FastAPI())


# --- 요청이 가는 곳 ---


class Seen:
    """받은 요청을 모으고 경로에 맞는 답을 준다."""

    def __init__(self):
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        if path == "/auth/v1/user":
            return httpx.Response(200, json={"id": USER})
        if path == "/auth/v1/logout":
            return httpx.Response(204)
        if path.startswith("/storage/v1/object/sign/"):
            return httpx.Response(200, json=[{"path": "a.png", "signedURL": "/object/sign/notes/a.png?token=t"}])
        if path.endswith("/rpc/agent_claim_turn"):
            return httpx.Response(200, json=[{"outcome": "claimed"}])
        if path.endswith("/profiles") and request.method == "POST":
            return httpx.Response(201)
        return httpx.Response(200, json=[])


def from_env(handler) -> SupabaseClient:
    client = SupabaseClient.from_env()
    client._http = httpx.Client(transport=httpx.MockTransport(handler))
    return client


def call_db(client: SupabaseClient) -> None:
    client.list_subjects()
    client.create_member_profile(USER, "name")
    client.rpc("rate_limit_release", {})
    client.claim_agent_turn({})


DB_PATHS = ["/subjects", "/profiles", "/rpc/rate_limit_release", "/rpc/agent_claim_turn"]


def test_without_settings_db_requests_go_to_supabase_as_before(supabase_env):
    seen = Seen()
    call_db(from_env(seen))

    assert [str(r.url.copy_with(query=None)) for r in seen.requests] == [f"{SUPABASE}/rest/v1{path}" for path in DB_PATHS]
    for request in seen.requests:
        assert request.headers["apikey"] == SECRET
        assert request.headers["authorization"] == f"Bearer {SECRET}"


@pytest.mark.parametrize("prefix", ["", "/rest/v1"])
def test_with_settings_only_db_requests_move(monkeypatch, supabase_env, prefix):
    monkeypatch.setenv("DB_REST_URL", URL + prefix)
    monkeypatch.setenv("DB_REST_JWT", JWT)
    monkeypatch.setenv("NOTE_IMAGE_BUCKET", "notes")
    monkeypatch.setenv("GLOSSARY_IMAGE_BUCKET", "glossary")
    seen = Seen()
    client = from_env(seen)

    call_db(client)
    assert [str(r.url.copy_with(query=None)) for r in seen.requests] == [f"{URL}{prefix}{path}" for path in DB_PATHS]
    for request in seen.requests:
        assert request.headers["authorization"] == f"Bearer {JWT}"
        # Supabase 키는 새 DB로 보내지 않는다.
        assert "apikey" not in request.headers
        assert SECRET not in str(request.headers.raw)

    seen.requests.clear()
    assert client.auth.get_auth_user_id("a.b.c") == USER
    client.auth.revoke_session(SessionTokens(access_token="a.b.c", refresh_token=None))
    assert client.sign_note_images(["a.png"], 300)["a.png"].startswith(f"{SUPABASE}/storage/v1/")
    # 사전 이미지의 공개 주소는 요청 없이 만든다.
    assert client.glossary_image_url("a.png") == f"{SUPABASE}/storage/v1/object/public/glossary/a.png"
    assert len(seen.requests) == 3
    for request in seen.requests:
        assert request.url.host == "project.supabase.co"
        assert request.headers["apikey"] == SECRET
        # DB 토큰은 Supabase로 보내지 않는다.
        assert JWT not in str(request.headers.raw)


def rest_v1_strings(node: ast.AST, where: str = "") -> list[str]:
    """`rest/v1`이 들어간 문자열이 있는 함수 이름. 주석은 AST에 없고, docstring은 뺀다."""
    found = []
    for child in ast.iter_child_nodes(node):
        if isinstance(child, ast.Expr) and isinstance(child.value, ast.Constant):
            continue
        if isinstance(child, ast.Constant) and "rest/v1" in str(child.value):
            found.append(where)
        named = isinstance(child, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
        found += rest_v1_strings(child, f"{where}.{child.name}" if named else where)
    return found


def test_only_the_client_constructor_knows_the_supabase_rest_path():
    # 옛 모양의 호출(_request("GET", "/rest/v1/..."))은 새 설정을 켜도 옛 Supabase DB로 조용히 간다.
    package = Path(app.supabase.__file__).parent
    found = [f"{path.relative_to(package).as_posix()}{where}" for path in sorted(package.rglob("*.py"))
             for where in rest_v1_strings(ast.parse(path.read_text(encoding="utf-8")))]
    assert found == ["supabase.py.SupabaseClient.__init__"], "DB 요청은 _db_request나 _select, rpc로 보낸다"


# --- 값이 새지 않는다 ---


def test_repr_hides_the_address_and_the_token():
    settings = DbRestSettings(url=URL, jwt=JWT)
    client = SupabaseClient(SUPABASE, SECRET, db=settings)
    for text in (repr(settings), str(settings), repr(client), f"{[settings]}"):
        assert "127.0.0.1" not in text and JWT not in text


def refuse(request):
    raise httpx.ConnectError(f"refused {request.url} {request.headers}", request=request)


@pytest.mark.parametrize(("handler", "error"), [
    (refuse, SupabaseUnavailable),
    (lambda request: httpx.Response(504, json={"code": "PGRST003", "message": f"{URL} {JWT}"}), SupabaseUnavailable),
    (lambda request: httpx.Response(401, json={"code": "PGRST301", "message": f"{URL} {JWT}"}), SupabaseConfigError),
])
def test_errors_and_logs_hide_the_address_and_the_token(caplog, handler, error):
    caplog.set_level(logging.DEBUG, logger="app")
    client = SupabaseClient(SUPABASE, SECRET, httpx.Client(transport=httpx.MockTransport(handler)),
                            db=DbRestSettings(url=URL, jwt=JWT))
    with pytest.raises(error) as info:
        client.list_subjects()

    text = "".join(traceback.format_exception(info.value)) + "\n".join(
        record.getMessage() for record in caplog.records if record.name.startswith("app"))
    assert "127.0.0.1" not in text and JWT not in text

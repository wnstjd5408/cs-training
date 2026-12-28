"""전환용 점검 모드 (MEG-356). 실제 앱의 라우터를 모두 붙이고 네트워크를 막은 채로 본다."""

import json
import os
import re
import socket
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import supabase as supabase_module
from app.common import install_common_layer
from app.config import MAINTENANCE_MODE, ConfigError, maintenance_mode
from app.main import app
from app.middleware import MAX_REQUEST_BYTES
from support import ALLOWED_ORIGIN, FakeSupabase, build_app, cookie, origin

MESSAGE = "Service is under maintenance; retry later"


@pytest.fixture
def network(monkeypatch):
    """바깥으로 나가려 한 횟수를 센다. DB·인증·AI·이미지 저장소는 모두 이름을 찾거나 연결을 만들어야 한다."""
    attempts = []

    def refuse(*args, **kwargs):
        attempts.append(args[:1])
        raise OSError("network is blocked in this test")

    monkeypatch.setattr(socket, "getaddrinfo", refuse)
    monkeypatch.setattr(socket, "create_connection", refuse)
    # 클라이언트를 만들 수 있게 합성 값을 넣는다. 설정이 없어서 못 부른 것을 '부르지 않았다'로 보지 않게 한다.
    monkeypatch.setenv("SUPABASE_URL", "https://synthetic.example")
    monkeypatch.setenv("SUPABASE_SECRET_KEY", "synthetic-secret")
    monkeypatch.setattr(supabase_module, "_client", None)
    return attempts


@pytest.fixture
def client(monkeypatch, network):
    monkeypatch.setattr(app.state, "maintenance", True)
    return TestClient(app, raise_server_exceptions=False)


def assert_maintenance(response):
    assert response.status_code == 503
    request_id = response.headers["X-Request-Id"]
    assert response.json() == {"error": {"code": "maintenance", "message": MESSAGE, "request_id": request_id}}
    assert response.headers["Cache-Control"] == "private, no-store"
    assert "Retry-After" not in response.headers
    # 세션 쿠키를 지우지 않는다. 점검이 끝나면 로그인이 이어진다.
    assert "Set-Cookie" not in response.headers


def api_operations():
    for path, methods in app.openapi()["paths"].items():
        if path.startswith("/api") and path != "/api/health":
            for method in methods:
                yield method.upper(), re.sub(r"\{[^}]+\}", "1", path)


# AC-1
def test_every_api_operation_is_503_without_leaving_the_process(client, network):
    operations = list(api_operations())
    assert len(operations) > 25

    for method, path in operations:
        assert_maintenance(client.request(method, path, headers=origin() | cookie("access.token.sig")))

    assert network == []


def test_the_same_request_reaches_the_database_when_off(network):
    # 위 시험의 '부르지 않았다'가 뜻이 있는지 보는 대조군이다.
    response = TestClient(app, raise_server_exceptions=False).get("/api/notes")

    assert response.json()["error"]["code"] != "maintenance"
    assert network


@pytest.mark.parametrize(
    ("method", "path", "headers"),
    [
        ("GET", "/api/no-such-path", {}),
        ("GET", "/api", {}),
        ("GET", "/api/", {}),
        ("DELETE", "/api/me", origin()),  # 잘못된 메서드
        ("GET", "/api/me", {}),  # 로그인하지 않음
        ("GET", "/api/admin/notes", {}),
        ("GET", "/api/internal/evals/status", {}),  # OpenAPI 목록에 없는 경로
        ("POST", "/api/auth/login", {}),  # Origin 없음
        ("POST", "/api/auth/login", origin("https://evil.example")),
        ("PROPFIND", "/api/notes", {}),
        ("OPTIONS", "/api/notes", {}),
        # 상태 확인 경로와 비슷한 주소로 빠져나가지 못한다.
        ("GET", "/api/health/", {}),
        ("GET", "/api/health%3Fx", {}),
        ("GET", "/api/health/../notes", {}),
        ("GET", "/api/notes?next=/api/health", {}),
        ("GET", "/api/notes", {"Host": "x/api/health?"}),
    ],
)
def test_unusual_requests_are_503_too(client, network, method, path, headers):
    assert_maintenance(client.request(method, path, headers=headers))
    assert network == []


def test_head_is_503(client):
    assert client.head("/api/notes").status_code == 503


def test_large_and_broken_bodies_are_503(client, network):
    too_large = b"x" * (MAX_REQUEST_BYTES + 1)

    def chunks():
        for _ in range(6):
            yield b"x" * (1024 * 1024)

    assert_maintenance(client.post("/api/auth/login", headers=origin(), content=too_large))
    assert_maintenance(client.post("/api/auth/login", headers=origin(), content=chunks()))
    assert_maintenance(client.post("/api/auth/login", headers=origin(), content=b"{"))
    assert network == []


@pytest.mark.parametrize("path", ["/health", "/api/health"])
def test_health_stays_ok(client, network, path):
    # ECS 컨테이너·ALB 상태 확인과 배포 스모크가 보는 응답이다. 실패하면 태스크가 바뀐다.
    response = client.get(path)

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    assert network == []


def test_allowed_cross_origin_page_can_read_the_error(client):
    response = client.get("/api/notes", headers=origin())

    assert_maintenance(response)
    assert response.headers["Access-Control-Allow-Origin"] == ALLOWED_ORIGIN


def test_access_log_tells_maintenance(client, caplog):
    with caplog.at_level("INFO", logger="app.access"):
        client.get("/api/notes/123")

    line = next(r.getMessage() for r in caplog.records if r.name == "app.access")
    assert "status=503 code=maintenance" in line and "stage=maintenance" in line
    assert "123" not in line.split("path=")[1].split(" ")[0]


# AC-2: 환경변수 하나로 켜고 끈다. Vercel과 ECS 모두 같은 app.main을 환경변수만 바꿔 띄운다.
@pytest.mark.parametrize("value", ["1", "true", "YES", " On "])
def test_values_that_turn_it_on(value):
    assert maintenance_mode({MAINTENANCE_MODE: value}) is True


@pytest.mark.parametrize("environ", [{}, *({MAINTENANCE_MODE: v} for v in ("", "  ", "0", "False", "no", "OFF"))])
def test_values_that_leave_it_off(environ):
    assert maintenance_mode(environ) is False


@pytest.mark.parametrize("value", ["2", "enabled", "점검", "true;", "o n"])
def test_unknown_value_stops_the_app_without_showing_it(monkeypatch, value):
    monkeypatch.setenv(MAINTENANCE_MODE, value)

    with pytest.raises(ConfigError) as info:
        install_common_layer(FastAPI())

    assert MAINTENANCE_MODE in str(info.value)
    assert value not in str(info.value)


def test_off_keeps_the_current_behaviour():
    client = TestClient(build_app(FakeSupabase()))

    assert client.get("/api/ping").status_code == 200
    assert client.get("/api/missing").status_code == 404
    assert client.post("/api/write").json()["error"]["code"] == "origin_not_allowed"


def test_mode_is_fixed_when_the_app_is_built(monkeypatch):
    # 도는 프로세스는 바뀌지 않는다. 켜고 끄려면 새 배포가 필요하고, 진행 중이던 답은 옛 프로세스가 끝낸다.
    client = TestClient(build_app(FakeSupabase()))
    monkeypatch.setenv(MAINTENANCE_MODE, "1")

    assert client.get("/api/ping").status_code == 200


_STARTUP = """
import json, socket
def refuse(*args, **kwargs):
    raise SystemExit("startup tried to use the network")
socket.getaddrinfo = socket.create_connection = refuse
from fastapi.testclient import TestClient
from app.main import app
client = TestClient(app)
print(json.dumps([client.get(p).status_code for p in ("/api/notes", "/api/health", "/health")]))
"""

_ECS = {
    "APP_ENV": "stg",
    "ALLOWED_ORIGINS": "https://app.example.com",
    "NOTE_IMAGE_BUCKET": "notes",
    "GLOSSARY_IMAGE_BUCKET": "glossary",
    "IMAGE_STORAGE": "supabase",
    "AUTH_PROVIDER": "supabase",
    "AI_DAILY_BUDGET_USD": "1",
    "AI_MONTHLY_BUDGET_USD": "1",
    "AI_INPUT_USD_PER_MTOK": "1",
    "AI_OUTPUT_USD_PER_MTOK": "1",
    "AI_AUTH_MODE": "task_role",
}
_VERCEL = {"VERCEL": "1", "VERCEL_ENV": "production", "ALLOWED_ORIGINS": "https://app.example.com"}


@pytest.mark.parametrize("platform", [_ECS, _VERCEL], ids=["ecs", "vercel"])
def test_real_app_starts_in_maintenance_from_the_environment(platform):
    keep = {k: v for k, v in os.environ.items() if k.upper() in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE")}
    env = keep | {
        "SUPABASE_URL": "https://synthetic.example",
        "SUPABASE_SECRET_KEY": "synthetic-secret",
        "SESSION_SIGNING_KEY": "synthetic-signing-key-for-all-tests",
        MAINTENANCE_MODE: "1",
    } | platform
    result = subprocess.run(
        [sys.executable, "-c", _STARTUP],
        cwd=Path(__file__).parents[1], env=env, capture_output=True, text=True, timeout=60,
    )

    assert result.returncode == 0, result.stderr[-1500:]
    assert json.loads(result.stdout.splitlines()[-1]) == [503, 200, 200]

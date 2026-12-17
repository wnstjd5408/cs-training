"""CloudFront 뒤의 사용자 IP, 요청 본문 상한, uvicorn 접근 로그 (MEG-339)."""

import asyncio
import json
import logging
from pathlib import Path

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from app.middleware import MAX_REQUEST_BYTES, BodyLimitMiddleware
from app.net import client_ip
from support import FakeSupabase, build_app
from test_common_rate_limit import request_with

HEADER = "CloudFront-Viewer-Address"
SOCKET_IP = "203.0.113.50"


@pytest.fixture
def on_aws(monkeypatch):
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("VERCEL_ENV", raising=False)
    monkeypatch.setenv("APP_ENV", "prd")


# AC-1
@pytest.mark.parametrize("env", ["stg", "prd"])
@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("198.51.100.10:46532", "198.51.100.10"),
        ("2001:DB8:0:0:0:0:0:1:46532", "2001:db8::1"),
        ("2001:db8::1:46532", "2001:db8::1"),
        ("[2001:db8::1]:46532", "2001:db8::1"),
    ],
)
def test_viewer_address_is_used_on_aws(monkeypatch, on_aws, env, value, expected):
    monkeypatch.setenv("APP_ENV", env)

    assert client_ip(request_with({HEADER: value})) == expected


@pytest.mark.parametrize("value", ["", "not-an-ip-secret", "198.51.100.10", "198.51.100.10:", "198.51.100.10:x", ":443"])
def test_invalid_viewer_address_falls_back_and_logs_without_the_value(caplog, on_aws, value):
    with caplog.at_level(logging.ERROR, logger="app.net"):
        assert client_ip(request_with({HEADER: value})) == SOCKET_IP

    assert "viewer address header is missing or invalid" in caplog.text
    assert "198.51.100.10" not in caplog.text
    assert "secret" not in caplog.text
    assert SOCKET_IP not in caplog.text


def test_missing_viewer_address_falls_back_and_logs(caplog, on_aws):
    with caplog.at_level(logging.ERROR, logger="app.net"):
        assert client_ip(request_with({})) == SOCKET_IP

    assert "viewer address header is missing or invalid" in caplog.text


def test_repeated_viewer_address_is_not_trusted(on_aws):
    request = request_with({HEADER: "198.51.100.1:1"})
    request.scope["headers"].append((HEADER.lower().encode(), b"198.51.100.2:1"))

    assert client_ip(Request(request.scope)) == SOCKET_IP


def test_vercel_header_is_not_trusted_on_aws(on_aws):
    headers = {HEADER: "198.51.100.1:1", "x-vercel-forwarded-for": "198.51.100.99"}

    assert client_ip(request_with(headers)) == "198.51.100.1"


# AC-2
@pytest.mark.parametrize("env", [{}, {"APP_ENV": "local"}, {"VERCEL": "1"}, {"VERCEL_ENV": "production"}])
def test_viewer_address_is_ignored_outside_aws(monkeypatch, caplog, env):
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("VERCEL_ENV", raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)

    with caplog.at_level(logging.ERROR, logger="app.net"):
        assert client_ip(request_with({HEADER: "198.51.100.10:46532"})) == SOCKET_IP

    assert caplog.text == ""


def test_different_viewers_use_different_rate_limit_buckets(monkeypatch):
    client = TestClient(build_app(FakeSupabase()))
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("VERCEL_ENV", raising=False)
    monkeypatch.setenv("APP_ENV", "prd")

    def call(value):
        return client.get("/api/limited", headers={HEADER: value}).status_code

    # 같은 주소는 포트가 달라도 한 제한을 쓰고, 다른 주소는 영향을 받지 않는다.
    assert [call(f"198.51.100.1:{port}") for port in (1, 2, 3)] == [200, 200, 429]
    assert call("198.51.100.2:1") == 200
    assert call("2001:db8::1:443") == 200


# AC-3
def body_app():
    app = build_app(FakeSupabase())

    @app.post("/api/body-size")
    async def body_size(request: Request):
        return {"size": len(await request.body())}

    return TestClient(app)


def chunks(total, size=64 * 1024):
    while total > 0:
        yield b"x" * min(size, total)
        total -= size


@pytest.mark.parametrize("chunked", [False, True])
def test_body_at_the_limit_reaches_the_app_whole(chunked):
    content = chunks(MAX_REQUEST_BYTES) if chunked else b"x" * MAX_REQUEST_BYTES

    response = body_app().post("/api/body-size", content=content, headers={"Origin": "http://localhost:5173"})

    assert response.status_code == 200
    assert response.json() == {"size": MAX_REQUEST_BYTES}


@pytest.mark.parametrize("chunked", [False, True])
def test_body_over_the_limit_is_413_in_the_common_format(chunked):
    content = chunks(MAX_REQUEST_BYTES + 1) if chunked else b"x" * (MAX_REQUEST_BYTES + 1)

    response = body_app().post("/api/body-size", content=content, headers={"Origin": "http://localhost:5173"})

    assert response.status_code == 413
    error = response.json()["error"]
    assert error["code"] == "payload_too_large"
    assert error["request_id"]
    assert response.headers["Cache-Control"] == "private, no-store"


def run_limit(headers, received, max_bytes=10):
    """미들웨어만 ASGI로 부른다. (앱이 받은 메시지, 보낸 상태, 읽은 횟수)를 준다."""
    seen, sent, reads = [], [], 0

    async def app(scope, receive, send):
        for _ in received:
            seen.append(await receive())

    async def receive():
        nonlocal reads
        reads += 1
        return received[reads - 1]

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "method": "POST", "path": "/", "query_string": b"", "headers": headers}
    asyncio.run(BodyLimitMiddleware(app, max_bytes)(scope, receive, send))
    status = next((m["status"] for m in sent if m["type"] == "http.response.start"), None)
    return seen, status, reads


def part(size, more):
    return {"type": "http.request", "body": b"x" * size, "more_body": more}


def test_declared_length_over_the_limit_is_rejected_without_reading():
    seen, status, reads = run_limit([(b"content-length", b"11")], [part(11, False)])

    assert (seen, status, reads) == ([], 413, 0)


def test_reading_stops_once_the_limit_is_passed():
    seen, status, reads = run_limit([], [part(6, True), part(6, True), part(6, False)])

    assert (seen, status, reads) == ([], 413, 2)


def test_small_declared_length_does_not_hide_a_chunked_body():
    headers = [(b"content-length", b"1"), (b"transfer-encoding", b"chunked")]

    assert run_limit(headers, [part(11, False)])[1] == 413


def test_disconnect_after_the_body_still_reaches_the_app():
    # SSE(E29)는 본문 뒤의 http.disconnect로 연결 끊김을 안다.
    received = [part(4, True), part(4, False), {"type": "http.disconnect"}]

    assert run_limit([], received)[0] == received


def test_disconnect_while_reading_reaches_the_app():
    received = [part(4, True), {"type": "http.disconnect"}]

    assert run_limit([], received)[0] == received


# AC-4
def test_production_image_turns_off_the_uvicorn_access_log():
    dockerfile = (Path(__file__).resolve().parents[1] / "Dockerfile").read_text(encoding="utf-8")
    command = [line for line in dockerfile.splitlines() if line.startswith("CMD ")][-1]

    assert "--no-access-log" in json.loads(command.removeprefix("CMD "))

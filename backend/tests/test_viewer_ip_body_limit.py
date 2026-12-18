"""로드밸런서 뒤의 사용자 IP, 요청 본문 상한, uvicorn 접근 로그 (MEG-339)."""

import asyncio
import json
import logging
import socket
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

from app.middleware import MAX_REQUEST_BYTES, BodyLimitMiddleware
from app.net import UNKNOWN_IP, client_ip
from support import ALLOWED_ORIGIN, FakeSupabase, build_app
from test_common_rate_limit import request_with

HEADER = "X-Forwarded-For"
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
        ("198.51.100.10", "198.51.100.10"),
        ("2001:DB8:0:0:0:0:0:1", "2001:db8::1"),
        # 앞쪽은 사용자가 보낸 값이다. 로드밸런서가 덧붙인 맨 끝만 쓴다.
        ("203.0.113.99, 198.51.100.10", "198.51.100.10"),
        ("127.0.0.1,junk, 198.51.100.10", "198.51.100.10"),
    ],
)
def test_last_forwarded_address_is_used_on_aws(monkeypatch, on_aws, env, value, expected):
    monkeypatch.setenv("APP_ENV", env)

    assert client_ip(request_with({HEADER: value})) == expected


@pytest.mark.parametrize("value", ["", "not-an-ip-secret", "198.51.100.10,", "198.51.100.10, junk", "198.51.100.10:443"])
def test_invalid_forwarded_address_is_unknown_and_logged_without_the_value(caplog, on_aws, value):
    with caplog.at_level(logging.ERROR, logger="app.net"):
        assert client_ip(request_with({HEADER: value})) == UNKNOWN_IP

    assert "x-forwarded-for is missing or invalid" in caplog.text
    assert "198.51.100.10" not in caplog.text
    assert "secret" not in caplog.text
    assert SOCKET_IP not in caplog.text


def test_missing_forwarded_address_is_unknown_and_logged(caplog, on_aws):
    with caplog.at_level(logging.ERROR, logger="app.net"):
        assert client_ip(request_with({})) == UNKNOWN_IP

    assert "x-forwarded-for is missing or invalid" in caplog.text


def test_two_forwarded_headers_are_not_trusted(caplog, on_aws):
    request = request_with({HEADER: "198.51.100.1"})
    request.scope["headers"].append((HEADER.lower().encode(), b"198.51.100.2"))

    with caplog.at_level(logging.WARNING, logger="app.net"):
        assert client_ip(Request(request.scope)) == UNKNOWN_IP

    # 사용자가 보낼 수 있는 모양이라 설정 오류(ERROR)로 남기지 않는다.
    assert [record.levelname for record in caplog.records] == ["WARNING"]
    assert "198.51.100" not in caplog.text


def test_vercel_header_is_not_trusted_on_aws(on_aws):
    headers = {HEADER: "198.51.100.1", "x-vercel-forwarded-for": "198.51.100.99"}

    assert client_ip(request_with(headers)) == "198.51.100.1"


# AC-2
@pytest.mark.parametrize("env", [{}, {"APP_ENV": "local"}, {"VERCEL": "1"}, {"VERCEL_ENV": "production"}])
def test_forwarded_address_is_ignored_outside_aws(monkeypatch, caplog, env):
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("VERCEL_ENV", raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)

    with caplog.at_level(logging.ERROR, logger="app.net"):
        assert client_ip(request_with({HEADER: "198.51.100.10"})) == SOCKET_IP

    assert caplog.text == ""


def test_different_viewers_use_different_rate_limit_buckets(monkeypatch):
    client = TestClient(build_app(FakeSupabase()))
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("VERCEL_ENV", raising=False)
    # 앱을 만든 뒤에 바꾼다. 시작할 때의 필수 설정 검사(MEG-338)는 여기서 보지 않는다.
    monkeypatch.setenv("APP_ENV", "prd")

    def call(value):
        return client.get("/api/limited", headers={HEADER: value}).status_code

    # 사용자가 앞쪽 값을 바꿔 보내도 같은 제한을 쓰고, 다른 주소는 영향을 받지 않는다.
    assert [call(f"203.0.113.{n}, 198.51.100.1") for n in (1, 2, 3)] == [200, 200, 429]
    assert call("198.51.100.2") == 200
    assert [call(f"203.0.113.{n}, 2001:db8:0:1::1") for n in (1, 2, 3)] == [200, 200, 429]
    assert call("2001:db8:0:2::1") == 200


def test_nginx_passes_the_forwarded_address_through():
    # nginx가 자기가 본 주소를 덧붙이면 맨 끝 값이 로드밸런서 주소가 된다.
    template = Path(__file__).resolve().parents[2] / "frontend/nginx/default.conf.template"
    directives = [line for line in template.read_text(encoding="utf-8").splitlines() if not line.strip().startswith("#")]

    assert "x-forwarded-for" not in "\n".join(directives).lower()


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

    response = body_app().post("/api/body-size", content=content, headers={"Origin": ALLOWED_ORIGIN})

    assert response.status_code == 200
    assert response.json() == {"size": MAX_REQUEST_BYTES}


@pytest.mark.parametrize("chunked", [False, True])
def test_body_over_the_limit_is_413_in_the_common_format(chunked):
    content = chunks(MAX_REQUEST_BYTES + 1) if chunked else b"x" * (MAX_REQUEST_BYTES + 1)

    response = body_app().post("/api/body-size", content=content, headers={"Origin": ALLOWED_ORIGIN})

    assert response.status_code == 413
    error = response.json()["error"]
    assert error["code"] == "payload_too_large"
    assert error["request_id"]
    assert response.headers["Cache-Control"] == "private, no-store"


def run_limit(headers, received, max_bytes=10):
    """미들웨어만 ASGI로 부른다. (앱이 받은 메시지, 응답 상태, 읽은 횟수)를 준다."""
    seen, sent, reads = [], [], 0

    async def app(scope, receive, send):
        try:
            for _ in received:
                seen.append(await receive())
        except HTTPException as exc:
            sent.append({"type": "http.response.start", "status": exc.status_code})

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


@pytest.mark.parametrize("length", [b"11", b"0" * 5000 + b"11", b"9" * 5000])
def test_declared_length_over_the_limit_is_rejected_without_reading(length):
    assert run_limit([(b"content-length", length)], [part(11, False)]) == ([], 413, 0)


def test_zero_padded_length_within_the_limit_is_accepted():
    received = [part(5, False)]

    assert run_limit([(b"content-length", b"0" * 5000 + b"5")], received) == (received, None, 1)


def test_reading_stops_once_the_limit_is_passed():
    first = part(6, True)

    assert run_limit([], [first, part(6, True), part(6, False)]) == ([first], 413, 2)


def test_small_declared_length_does_not_hide_a_chunked_body():
    headers = [(b"content-length", b"1"), (b"transfer-encoding", b"chunked")]

    assert run_limit(headers, [part(11, False)])[1] == 413


@pytest.mark.parametrize("received", [[part(4, False), {"type": "http.disconnect"}], [part(4, True), {"type": "http.disconnect"}]])
def test_disconnect_reaches_the_app(received):
    # SSE(E29)는 http.disconnect로 연결 끊김을 안다.
    assert run_limit([], received)[0] == received


@pytest.mark.parametrize("chunked", [False, True])
def test_client_still_sending_gets_the_413_from_a_real_server(chunked):
    # TestClient에는 소켓이 없다. 서버가 응답 직후 연결을 닫으면 보내는 쪽은 413 대신 연결 끊김을 받는다.
    server = uvicorn.Server(uvicorn.Config(body_app().app, port=0, log_level="critical", lifespan="off"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 10
        while not server.started and time.monotonic() < deadline:
            time.sleep(0.01)
        address = server.servers[0].sockets[0].getsockname()
        total = MAX_REQUEST_BYTES * 2
        framing = "Transfer-Encoding: chunked" if chunked else f"Content-Length: {total}"
        with socket.create_connection(address, timeout=10) as client:
            client.sendall(f"POST /api/body-size HTTP/1.1\r\nHost: x\r\nOrigin: {ALLOWED_ORIGIN}\r\n{framing}\r\n\r\n".encode())
            for block in chunks(total):
                client.sendall(f"{len(block):x}\r\n".encode() + block + b"\r\n" if chunked else block)
            if chunked:
                client.sendall(b"0\r\n\r\n")
            assert client.recv(4096).startswith(b"HTTP/1.1 413 ")
    finally:
        server.should_exit = True
        thread.join(timeout=10)


# AC-4
def test_production_image_turns_off_the_uvicorn_access_log():
    dockerfile = (Path(__file__).resolve().parents[1] / "Dockerfile").read_text(encoding="utf-8")
    command = [line for line in dockerfile.splitlines() if line.startswith("CMD ")][-1]

    assert "--no-access-log" in json.loads(command.removeprefix("CMD "))

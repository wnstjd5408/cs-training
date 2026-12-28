"""stg 시험 도구의 안전장치 (MEG-371 AC-2·3·4). 네트워크를 쓰지 않는다. DB에 붙인 시험은 integration에 있다."""

import asyncio
import base64
import json
import time
from collections import Counter
from decimal import Decimal
from pathlib import Path

import httpx
import pytest

from app.ai_ledger import CALL_SPECS, KIND_AGENT
from scripts import stg_rehearsal as tool


def jwt(role):
    body = base64.urlsafe_b64encode(json.dumps({"role": role}).encode()).rstrip(b"=").decode()
    return f"header.{body}.signature"


STG = {
    "APP_ENV": "stg", "DB_REST_URL": "http://127.0.0.1:3000", "DB_REST_JWT": jwt("cs_api_stg"), "NRAG_DATABASE": "nrag_stg",
    "ALLOWED_ORIGINS": "https://stg.example.com", "NOTE_IMAGE_BUCKET": "example-images-stg",
}


@pytest.fixture
def no_requests(monkeypatch):
    """DB를 열려고 하면 실패한다."""
    monkeypatch.setattr(tool, "open_database", lambda: pytest.fail("opened the database"))


def use_environment(monkeypatch, values):
    for name in list(tool.os.environ):
        if name.startswith(("APP_", "DB_", "NRAG_", "VERCEL", "ALLOWED_")):
            monkeypatch.delenv(name)
    for name, value in values.items():
        monkeypatch.setenv(name, value)


# --- AC-3: stg가 아니면 요청 전에 멈춘다 ---


def test_the_stg_task_environment_is_accepted():
    assert tool.environment_problems(STG) == []


@pytest.mark.parametrize("change", [
    {"APP_ENV": "prd"}, {"APP_ENV": "local"}, {"APP_ENV": ""}, {"APP_ENV": "STG"},
    {"VERCEL": "1"}, {"VERCEL_ENV": "preview"},
    {"DB_REST_URL": ""}, {"DB_REST_URL": "https://db.example.com"}, {"DB_REST_URL": "http://127.0.0.1"},
    {"DB_REST_URL": "http://127.0.0.1:x"}, {"DB_REST_URL": "http://127.0.0.1@db.example.com:3000"},
    {"DB_REST_JWT": ""}, {"DB_REST_JWT": "a.b"}, {"DB_REST_JWT": jwt("cs_api_prd")}, {"DB_REST_JWT": jwt("service_role")},
    {"NRAG_DATABASE": "nrag_prd"}, {"NRAG_DATABASE": ""},
    {"ALLOWED_ORIGINS": "https://example.com"}, {"ALLOWED_ORIGINS": ""},
    {"ALLOWED_ORIGINS": "https://stg.example.com,https://example.com"},
    {"NOTE_IMAGE_BUCKET": "example-images-prd"}, {"NRAG_SECRET_ARN": "arn:example:nrag-reader-prd-AbCd"},
    {"ANYTHING": "PRODUCTION"},
], ids=lambda change: "-".join(f"{name}={value[:24]}" for name, value in change.items()))
@pytest.mark.parametrize("command", ["status", "check", "load", "clean"])
def test_anything_else_is_refused_before_a_request(monkeypatch, capsys, no_requests, command, change):
    use_environment(monkeypatch, {**STG, **change})
    assert tool.main([command, *([] if command == "status" else ["--run"])]) == 2
    out = capsys.readouterr().out
    assert "실행하지 않음" in out
    # 이유에는 변수 이름만 있고 값은 없다.
    assert not any(value and value in out for value in change.values() if len(value) > 4)


@pytest.mark.parametrize("command", ["check", "load", "clean"])
def test_without_run_it_only_previews(monkeypatch, capsys, no_requests, command):
    use_environment(monkeypatch, STG)
    assert tool.main([command]) == 0
    assert "요청을 보내지 않았다" in capsys.readouterr().out


def test_only_this_tool_goes_into_the_image():
    # `!scripts/`를 적으면 폴더가 통째로 들어간다. 다른 스크립트는 운영 이미지에 넣지 않는다.
    lines = (Path(__file__).resolve().parents[1] / ".dockerignore").read_text(encoding="utf-8").split()
    assert [line for line in lines if "scripts" in line] == ["!scripts/__init__.py", "!scripts/stg_rehearsal.py"]


# --- 시험용이 아닌 행에 쓰지 않는다 ---

OTHER = "7b0f4f9e-6a55-4c1c-9a55-0d6b3c0f8a11"
MINE = tool.USERS[0]


def request(method, path, body=None, **params):
    return httpx.Request(method, f"http://127.0.0.1:3000/{path}", params=params, json=body)


@pytest.mark.parametrize("bad", [
    request("DELETE", "profiles"),
    request("DELETE", "profiles", user_id=f"eq.{OTHER}"),
    request("DELETE", "profiles", user_id=f"neq.{MINE}"),
    request("DELETE", "profiles", user_id=f"in.({MINE},{OTHER})"),
    request("DELETE", "ai_usage_ledger", idempotency_key="like.*"),
    request("DELETE", "rate_limit_counters", key="like.*"),
    request("DELETE", "profiles", **{"or": f"(user_id.eq.{MINE},user_id.eq.{OTHER})"}),
    request("PATCH", "quiz_sets", {"status": "failed"}, id="eq.1"),
    request("PUT", "profiles", {"user_id": MINE}),
    request("POST", "notes", {"title": "x"}),
    request("POST", "terms", {"user_id": MINE}),
    request("POST", "profiles", {"user_id": OTHER}),
    request("POST", "profiles", [{"user_id": MINE}, {"user_id": OTHER}]),
    request("POST", "profiles", []),
    request("POST", "rpc/ai_reserve", {"p_user_id": OTHER}),
    request("POST", "rpc/ai_settle", {"p_ledger_id": 8}),
    request("POST", "rpc/rate_limit_hit", {"p_key": "write:0123abcd"}),
    request("POST", "rpc/note_write", {"p_user_id": MINE}),
], ids=lambda item: f"{item.method} {item.url.raw_path.decode()[:60]}")
def test_writes_to_other_rows_are_blocked(bad):
    with pytest.raises(tool.Refused) as error:
        tool.check_write(bad, ledger_ids={7})
    assert OTHER not in str(error.value)


@pytest.mark.parametrize("good", [
    request("GET", "notes"), request("HEAD", "profiles"),
    *(request("DELETE", table, **params) for table, params in tool.DELETES),
    request("PATCH", "ai_turns", {"step": "compose"}, id="eq.1", user_id=f"eq.{MINE}"),
    request("POST", "profiles", [{"user_id": user} for user in tool.USERS]),
    request("POST", "rpc/ai_reserve", {"p_user_id": MINE}),
    request("POST", "rpc/ai_settle", {"p_ledger_id": 7}),
    request("POST", "rpc/rate_limit_hit", {"p_key": f"write{tool.KEY_MARK}user"}),
], ids=lambda item: f"{item.method} {item.url.path}")
def test_writes_to_test_rows_pass(good):
    tool.check_write(good, ledger_ids={7})


# --- AC-2: 실제 AI 0회, 상한 ---


def test_a_real_bedrock_call_is_blocked_and_counted():
    import boto3

    guard = tool.AiGuard()
    remove = guard.install()
    try:
        client = boto3.client("bedrock-runtime", region_name="us-east-1", aws_access_key_id="x", aws_secret_access_key="x")
        with pytest.raises(tool.ToolError, match="실제 AI 호출을 막았다"):
            client.converse(modelId="m", messages=[])
    finally:
        remove()
    assert guard.calls == 1


def test_one_question_costs_one_millionth_of_a_dollar():
    spec = CALL_SPECS[KIND_AGENT]
    assert tool.BUDGET.cost(200_000, spec.max_tokens) == tool.STEP_USD == Decimal("0.000001")
    assert spec.daily_count_limit == tool.AGENT_DAILY_TURNS


@pytest.mark.parametrize("args", [
    ["load", "--requests", str(tool.MAX_REQUESTS + 1)], ["load", "--concurrency", str(tool.MAX_CONCURRENCY + 1)],
    ["load", "--seconds", str(tool.MAX_SECONDS + 1)], ["load", "--requests", "0"], ["check", "--rounds", "101"],
    ["load", "--mix", "notes=0"], ["load", "--mix", "explain=1"], ["load", "--mix", "notes=1,notes=2"],
])
def test_arguments_over_the_limits_are_refused(args, capsys):
    with pytest.raises(SystemExit) as error:
        tool.build_parser().parse_args(args)
    assert error.value.code == 2


def test_the_plan_never_exceeds_the_request_count():
    for requests in (1, 2, 7, 500):
        plan = tool.plan_load(requests, tool.DEFAULT_MIX)
        assert sum(tool.COSTS[name] for name in plan) == requests
    assert tool.plan_load(1, {"ask": 1}) == []


def test_too_many_questions_are_refused_before_a_request(monkeypatch, capsys, no_requests):
    use_environment(monkeypatch, STG)
    assert tool.main(["load", "--run", "--requests", "2000", "--mix", "ask=1"]) == 2
    assert "하루 상한" in capsys.readouterr().out


class SlowApp:
    def __init__(self, seconds=0.0, status=200):
        self.seconds, self.status = seconds, status

    async def call(self, _user, _method, _path, **_kwargs):
        await asyncio.sleep(self.seconds)
        if self.status is None:
            raise httpx.ConnectError("secret-host")
        return httpx.Response(self.status, json={})


def run_load(app, plan, seconds, concurrency):
    return asyncio.run(tool.Load(app, [(1, "제목")], [1]).run(plan, seconds, concurrency))


def test_load_stops_at_the_time_and_concurrency_limits():
    started = time.monotonic()
    report = run_load(SlowApp(seconds=0.3), ["notes"] * 200, 1, 3)
    assert time.monotonic() - started < 3
    assert report.peak == 3 and report.sent < 200
    assert "시간 상한" in report.stopped


def test_load_stops_after_repeated_server_errors_or_a_lost_connection():
    report = run_load(SlowApp(status=500), ["notes"] * 200, 1, 2)
    assert tool.MAX_SERVER_ERRORS <= report.sent <= tool.MAX_SERVER_ERRORS + 2 and "서버 오류" in report.stopped
    report = run_load(SlowApp(status=None), ["notes"] * 200, 1, 2)
    assert report.sent <= 3 and "ConnectError" in report.stopped and "secret-host" not in report.stopped


# --- 판정 ---


def test_requests_that_did_not_overlap_are_not_a_pass():
    contract = tool.Contract("x")
    assert contract.verdict == "판정 못 함"
    for raced in (True, False, False):
        contract.add(None, raced)
    assert contract.verdict == "판정 못 함"
    contract.add(None, True)
    assert contract.verdict == "통과"
    contract.add("응답: {}", True)
    assert contract.verdict == "실패"


def test_race_counts_errors_without_their_text():
    def fail():
        raise RuntimeError("secret")

    outcomes, _ = tool.race([fail, lambda: "ok"])
    assert outcomes == Counter({"error:RuntimeError": 1, "ok": 1})


# --- AC-4: 정리 ---


class FakeDatabase:
    def __init__(self, after_clean):
        self.after_clean, self.cleaned = after_clean, 0

    def leftovers(self):
        return {}

    def add_users(self):
        pass

    def clean(self):
        self.cleaned += 1
        return self.after_clean


@pytest.mark.parametrize("outcome, left, code", [
    (True, {}, 0), (True, {"profiles": 2}, 1), (False, {}, 1), (tool.ToolError("x"), {}, 1), (tool.Interrupted(), {}, 1),
])
def test_the_run_always_cleans_up_and_reports_what_is_left(monkeypatch, capsys, outcome, left, code):
    use_environment(monkeypatch, STG)
    db = FakeDatabase(left)

    async def work(*_args):
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(tool, "open_database", lambda: db)
    monkeypatch.setattr(tool, "run_check", work)
    monkeypatch.setattr(tool.signal, "signal", lambda *_args: None)
    assert tool.main(["check", "--run", "--health-port", "0"]) == code
    out = capsys.readouterr().out
    assert db.cleaned == 1
    assert ("profiles 2행" in out and "clean --run" in out) if left else "남은 시험 데이터: 없음" in out


def test_the_health_check_answers_only_its_own_path():
    server = tool.serve_health(0)
    assert server is None
    import socket

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    server = tool.serve_health(port)
    try:
        assert httpx.get(f"http://127.0.0.1:{port}/api/health").status_code == 200
        assert httpx.get(f"http://127.0.0.1:{port}/api/notes").status_code == 503
    finally:
        server.shutdown()
        server.server_close()

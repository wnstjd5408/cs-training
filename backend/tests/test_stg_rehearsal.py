"""stg 시험 도구의 안전장치 (MEG-371 AC-2·3·4). 네트워크를 쓰지 않는다. DB에 붙인 시험은 integration에 있다."""

import asyncio
import base64
import json
import time
from collections import Counter
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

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
    "IMAGE_STORAGE": "s3",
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


class AskApp:
    """질문에 정한 상태로 답한다. 사용자별 질문 수를 센다."""

    def __init__(self, status="completed"):
        self.status, self.asked = status, Counter()

    async def call(self, user, _method, path, **_kwargs):
        if path == "/api/ai/conversations":
            return httpx.Response(201, json={"conversation_id": "c"})
        if path.endswith("/turns"):
            self.asked[user] += 1
            return httpx.Response(200, json={"status": self.status})
        return httpx.Response(200, json={})


@pytest.mark.parametrize("mix", ["notes=1,ask=1", "notes=5,talk=5,ask=3", "ask=1"])
def test_questions_are_spread_evenly_over_the_users(mix):
    plan = tool.plan_load(900, tool.parse_mix(mix))
    planned = Counter(user for name, user in zip(plan, tool.assign_users(plan), strict=True) if name == "ask")
    assert sum(planned.values()) == plan.count("ask")
    assert max(planned.values()) - min(planned.values()) <= 1 and max(planned.values()) <= tool.AGENT_DAILY_TURNS
    app = AskApp()
    run_load(app, plan, 0.5, 20)
    # 느린 기계에서는 시간 상한에 닿아 뒤쪽 질문을 보내지 못할 수 있다. 어디서 끊겨도 고르게 나뉘어 있어야 한다.
    asked = [app.asked[user] for user in range(len(tool.USERS))]
    assert max(asked) >= 1 and max(asked) - min(asked) <= 1


@pytest.mark.parametrize("status, unfinished", [("completed", 0), ("failed", 3), ("running", 3), (None, 3)])
def test_a_question_without_a_finished_answer_is_a_failure(status, unfinished):
    report = run_load(AskApp(status), ["ask"] * 3, 0.1, 1)
    assert report.unfinished == unfinished
    assert (report.failed == 0) is (unfinished == 0)


def test_unfinished_answers_fail_the_whole_load(monkeypatch, capsys, signals):
    use_environment(monkeypatch, STG)
    app = AskApp("failed")
    notes = app.call

    async def call(user, method, path, **kwargs):
        if path == "/api/notes":
            return httpx.Response(200, json={"notes": [{"id": 1, "title": "제목"}]})
        return await notes(user, method, path, **kwargs)

    async def close():
        pass

    app.call, app.close = call, close
    monkeypatch.setattr(tool, "open_database", FakeDatabase)
    monkeypatch.setattr(tool, "TestApp", lambda *_args: app)
    assert tool.main(["load", "--run", "--health-port", "0", "--requests", "4", "--seconds", "1", "--mix", "ask=1"]) == 1
    assert "답을 끝내지 못한 질문 2개" in capsys.readouterr().out


@pytest.mark.parametrize("storage", ["supabase", "", None])
@pytest.mark.parametrize("run", [["--run"], []])
def test_load_needs_s3_images(monkeypatch, capsys, no_requests, storage, run):
    use_environment(monkeypatch, STG)
    monkeypatch.setenv("IMAGE_STORAGE", storage) if storage is not None else monkeypatch.delenv("IMAGE_STORAGE")
    assert tool.main(["load", *run]) == 2
    assert "IMAGE_STORAGE" in capsys.readouterr().out


# --- 판정 ---


def contracts_with(monkeypatch, check, raced):
    """DB 없이 겹침만 정해 계약 시험을 돌린다. raced는 회차 번호를 받아 겹쳤는지 답한다."""
    calls = []

    def race(_calls):
        calls.append(None)
        return Counter(), raced(len(calls))

    monkeypatch.setattr(tool, "race", race)
    monkeypatch.setattr(tool, "_mismatch", lambda *_args: None)
    return check(FakeContractDatabase(), 4)


class FakeContractDatabase:
    """항상 맞는 값을 돌려주는 대역. 여기서는 겹침 판정만 본다."""

    def __init__(self):
        self.client = self.http = self
        self._settings = tool.DbRestSettings(url="http://127.0.0.1:3000", jwt="x")

    def rows(self, *_args):
        return []

    def count(self, *_args):
        return 1

    def request(self, *_args, **_kwargs):
        pass

    def rpc(self, *_args):
        return [{"outcome": "claimed", "set_id": 1, "attempt": 1, "ledger_id": 1}]

    def create_agent_conversation(self, _fields):
        return {"id": "c"}

    def post(self, *_args, **_kwargs):
        return httpx.Response(400, json={"code": "MEG02"})


@pytest.mark.parametrize("check", [tool.check_quiz_claims, tool.check_turn_claims])
def test_a_step_that_never_overlapped_is_not_hidden_by_the_other_step(monkeypatch, signals, check):
    # 두 단계가 번갈아 돈다. 앞 단계만 겹치면 합쳐서는 절반이라 예전에는 통과였다.
    first, second = contracts_with(monkeypatch, check, lambda n: n % 2 == 1 and n < 8)
    assert (first.verdict, second.verdict) == ("통과", "판정 못 함") and first.name != second.name


@pytest.mark.parametrize("check", [tool.check_quiz_claims, tool.check_turn_claims])
def test_the_steps_that_miss_violations_easily_are_repeated_more(monkeypatch, signals, check):
    first, second = contracts_with(monkeypatch, check, lambda n: True)
    assert (first.rounds, second.rounds) == (4, 4 * tool.HARD_STEP_FACTOR) and tool.HARD_STEP_FACTOR > 1


def test_requests_that_did_not_overlap_are_not_a_pass():
    contract = tool.Contract("x", 4)
    assert contract.verdict == "판정 못 함"
    for raced in (True, False, False):
        contract.add(None, raced)
    assert contract.verdict == "판정 못 함"
    contract.add(None, True)
    assert contract.verdict == "통과"
    contract.add("응답: {}", True)
    assert contract.verdict == "실패"


def test_a_step_that_was_cut_short_is_not_a_pass():
    contract = tool.Contract("x", 90)
    for _ in range(4):
        contract.add(None, True)
    assert contract.verdict == "판정 못 함"
    contract.add("응답: {}", True)
    assert contract.verdict == "실패"


def test_cleanup_gives_up_before_the_forced_stop(monkeypatch, signals):
    sent = []

    class Http:
        def request(self, *args, **_kwargs):
            sent.append(args)
            return httpx.Response(200)

    db = object.__new__(tool.Database)
    db.http, db._settings = Http(), SimpleNamespace(url="http://db", jwt="x")
    now = [1000.0]
    monkeypatch.setattr(tool, "time", SimpleNamespace(monotonic=lambda: now[0]))
    db.request("GET", "profiles", {})
    now[0] += 500  # 신호가 없으면 오래 걸려도 막지 않는다
    db.request("GET", "profiles", {})
    tool._on_signal()
    now[0] += tool.CLEANUP_SECONDS - 1
    tool._on_signal()  # 두 번째 신호가 시간을 늘리지 않는다
    db.request("GET", "profiles", {})
    now[0] += 2
    with pytest.raises(tool.ToolError, match="정리할 시간"):
        db.request("GET", "profiles", {})
    assert len(sent) == 3 and tool.CLEANUP_SECONDS + 30 < 120


def test_race_counts_errors_without_their_text():
    def fail():
        raise RuntimeError("secret")

    outcomes, _ = tool.race([fail, lambda: "ok"])
    assert outcomes == Counter({"error:RuntimeError": 1, "ok": 1})


# --- AC-4: 정리 ---


class FakeDatabase:
    """DB 대역. at에 적은 단계에서 실제 중지 신호를 보낸다."""

    def __init__(self, after_clean=None, at=None, add_error=None):
        self.after_clean, self.at, self.add_error, self.cleaned, self.added = after_clean or {}, at, add_error, 0, False
        self.client = self

    def _step(self, name):
        if self.at == name:
            tool.signal.raise_signal(tool.signal.SIGTERM)

    def leftovers(self):
        self._step("leftovers")
        return {}

    def add_users(self):
        if self.add_error:
            raise self.add_error
        self.added = True
        self._step("add_users")

    def clean(self):
        self._step("clean")
        self.cleaned += 1
        return self.after_clean

    def list_glossary_terms(self):
        return [{"id": 1}]


@pytest.fixture
def signals():
    """도구가 바꾼 신호 처리기와 중지 표시를 되돌린다."""
    before = {name: tool.signal.getsignal(name) for name in (tool.signal.SIGTERM, tool.signal.SIGINT)}
    tool.STOPPING.clear()
    tool._stopped_at = None
    yield
    tool.STOPPING.clear()
    tool._stopped_at = None
    for name, handler in before.items():
        tool.signal.signal(name, handler)


@pytest.mark.parametrize("outcome, left, code", [
    (True, {}, 0), (True, {"profiles": 2}, 1), (False, {}, 1), (tool.ToolError("x"), {}, 1), (tool.Refused("x"), {}, 1),
    (KeyError("secret-value"), {}, 1), (BaseExceptionGroup("x", [asyncio.CancelledError("secret-value")]), {}, 1),
])
def test_the_run_always_cleans_up_and_reports_what_is_left(monkeypatch, capsys, signals, outcome, left, code):
    use_environment(monkeypatch, STG)
    db = FakeDatabase(left)

    async def work(*_args):
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(tool, "open_database", lambda: db)
    monkeypatch.setattr(tool, "run_check", work)
    assert tool.main(["check", "--run", "--health-port", "0"]) == code
    out = capsys.readouterr().out
    assert db.cleaned == 1
    assert ("profiles 2행" in out and "clean --run" in out) if left else "남은 시험 데이터: 없음" in out
    assert ("결과: 통과" if code == 0 else "결과: 실패") in out and "secret-value" not in out


def test_a_run_that_could_not_add_its_users_deletes_nothing(monkeypatch, capsys, signals):
    use_environment(monkeypatch, STG)
    db = FakeDatabase(add_error=tool.ToolError("DB 요청 실패: POST profiles 409"))
    monkeypatch.setattr(tool, "open_database", lambda: db)
    assert tool.main(["check", "--run", "--health-port", "0"]) == 1
    out = capsys.readouterr().out
    assert db.cleaned == 0
    assert "409" in out and "지우지 않았다" in out and "결과: 실패" in out


# --- 중지 신호 ---


class LoadApp:
    """앱 대역. 세 번째 요청에서 실제 중지 신호를 보낸다. where가 callback이면 asyncio 콜백 안에서 온다."""

    def __init__(self, where):
        self.where, self.calls = where, 0

    async def call(self, _user, _method, _path, **_kwargs):
        self.calls += 1
        if self.calls == 3:
            def send():
                tool.signal.raise_signal(tool.signal.SIGTERM)

            asyncio.get_running_loop().call_soon(send) if self.where == "callback" else send()
        return httpx.Response(200, json={"notes": [{"id": 1, "title": "제목"}]})

    async def close(self):
        pass


@pytest.mark.parametrize("where", ["callback", "task"])
def test_a_stop_signal_during_load_ends_it_and_cleans_up(monkeypatch, capsys, signals, where):
    use_environment(monkeypatch, STG)
    db, app = FakeDatabase(), LoadApp(where)
    monkeypatch.setattr(tool, "open_database", lambda: db)
    monkeypatch.setattr(tool, "TestApp", lambda *_args: app)
    started = time.monotonic()
    code = tool.main(["load", "--run", "--health-port", "0", "--requests", "40", "--seconds", "4", "--mix", "notes=1"])
    out = capsys.readouterr().out
    assert code == 1 and db.cleaned == 1
    assert app.calls < 10 and time.monotonic() - started < 3
    assert "멈추라는 신호" in out and "결과: 실패" in out


def test_a_stop_signal_is_noticed_while_waiting_for_the_next_request(monkeypatch, signals):
    # 요청 사이 간격이 길어도 SIGKILL(120초) 전에 멈춘다.
    async def scenario():
        asyncio.get_running_loop().call_later(0.2, tool.STOPPING.set)
        return await tool.Load(SlowApp(), [(1, "제목")], [1]).run(["notes"] * 2, 6, 1)

    started = time.monotonic()
    report = asyncio.run(scenario())
    assert time.monotonic() - started < 2 and report.sent == 1 and "신호" in report.stopped


@pytest.mark.parametrize("command, at, code, cleaned, text", [
    ("clean", "leftovers", 0, 1, "남은 시험 데이터: 없음"),
    ("clean", "clean", 0, 1, "남은 시험 데이터: 없음"),
    ("check", "leftovers", 2, 0, "실행하지 않음"),
    ("check", "add_users", 1, 1, "결과: 실패"),
    # 시험이 끝난 뒤의 신호는 결과를 바꾸지 않는다. 정리도 끝까지 한다.
    ("check", "clean", 0, 1, "결과: 통과"),
])
def test_a_stop_signal_at_any_step_still_ends_with_a_result(monkeypatch, capsys, signals, command, at, code, cleaned, text):
    use_environment(monkeypatch, STG)
    db = FakeDatabase(at=at)

    async def work(*_args):
        return not tool.STOPPING.is_set()

    monkeypatch.setattr(tool, "open_database", lambda: db)
    monkeypatch.setattr(tool, "run_check", work)
    assert tool.main([command, "--run", *(["--health-port", "0"] if command == "check" else [])]) == code
    out = capsys.readouterr().out
    assert db.cleaned == cleaned and text in out
    assert "신호" in out or code == 0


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

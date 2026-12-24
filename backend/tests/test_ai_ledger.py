"""AI 한도 예약 → 호출 → 정산 (MEG-86). 네트워크·DB 없이 가짜 원장과 가짜 Bedrock으로 돈다.

SQL 함수 자체의 한도·동시성은 tests/integration/test_ai_ledger_sql.py가 실제 PostgreSQL로 확인한다.
"""

import io
import json
from dataclasses import dataclass, field, replace
from decimal import Decimal

import pytest
from botocore.awsrequest import AWSResponse
from botocore.exceptions import (
    ClientError,
    ConnectionClosedError,
    ConnectTimeoutError,
    EndpointConnectionError,
    NoCredentialsError,
    ReadTimeoutError,
)

from app import ai_ledger
from app.ai_ledger import (
    CALL_SPECS,
    AiBudget,
    AiLimitReached,
    AiSettlementFailed,
    LedgerKeyExists,
    Reservation,
    SupabaseLedgerStore,
    api_error_for,
    estimate_input_tokens,
    run_ai_call,
)
from app.bedrock import AiCallError, AiConfigError, BedrockSettings
from app.errors import CATALOG
from app.supabase import SupabaseUnavailable

USER = "00000000-0000-4000-8000-000000000001"
BUDGET = AiBudget(
    daily_usd=Decimal("0.9"),
    monthly_usd=Decimal("7"),
    input_usd_per_mtok=Decimal("2"),
    output_usd_per_mtok=Decimal("8"),
)
API_KEY = BedrockSettings(auth_mode="api_key")
OK = {
    "output": {"message": {"content": [{"text": "설명"}]}},
    "stopReason": "end_turn",
    "usage": {"inputTokens": 100, "outputTokens": 50},
}


@dataclass
class FakeStore:
    """예약 결과를 미리 정해 두는 가짜 원장. 호출 기록만 남긴다."""

    limit_from_attempt: int | None = None
    existing_status: str | None = None
    settle_fails: bool = False
    reserve_down: bool = False
    reserved: list[dict] = field(default_factory=list)
    settled: list[tuple] = field(default_factory=list)

    def reserve(self, **kwargs):
        if self.reserve_down:
            raise SupabaseUnavailable("status 503")
        if self.existing_status:
            raise LedgerKeyExists(self.existing_status)
        if self.limit_from_attempt is not None and kwargs["attempt_no"] >= self.limit_from_attempt:
            raise AiLimitReached()
        self.reserved.append(kwargs)
        return Reservation(ledger_id=100 + len(self.reserved), attempt_no=kwargs["attempt_no"])

    def settle(self, ledger_id, outcome, **values):
        if self.settle_fails:
            raise SupabaseUnavailable("status 503")
        self.settled.append((ledger_id, outcome, values))
        return True


class FakeBedrock:
    """응답이나 예외를 차례로 돌려준다. 호출 수를 센다."""

    def __init__(self, *steps):
        self.steps = list(steps)
        self.calls = 0

    def converse(self, **kwargs):
        self.calls += 1
        step = self.steps.pop(0)
        if isinstance(step, Exception):
            raise step
        return step


class RawBody(io.BytesIO):
    def stream(self, *args, **kwargs):
        yield self.getvalue()


def client_error(code):
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "Converse")


def timeout():
    return ReadTimeoutError(endpoint_url="https://bedrock-runtime.example")


def run(store, bedrock, *, settings=API_KEY, **kwargs):
    """가짜 Bedrock으로 run_ai_call을 부른다. 클라이언트를 만든 횟수는 run.factory_calls에 남긴다."""
    run.factory_calls = []

    def factory(settings, token):
        run.factory_calls.append(settings)
        return bedrock

    params = dict(kind="explain", request_key=f"{USER}:key-1", prompt="자료: 문장")
    params.update(kwargs)
    return run_ai_call(store, settings, BUDGET, user_id=USER, client_factory=factory, **params)


@pytest.fixture(autouse=True)
def local_environment(monkeypatch):
    for name in ("VERCEL", "VERCEL_ENV", "VERCEL_TARGET_ENV", "VERCEL_GIT_COMMIT_REF"):
        monkeypatch.delenv(name, raising=False)


# --- 예산 설정 ---


def test_budget_comes_from_env_and_needs_every_value():
    env = {
        "AI_DAILY_BUDGET_USD": "1.5",
        "AI_MONTHLY_BUDGET_USD": "20",
        "AI_INPUT_USD_PER_MTOK": "0.1",
        "AI_OUTPUT_USD_PER_MTOK": "0.4",
    }

    budget = AiBudget.from_env(env)

    assert budget.daily_usd == Decimal("1.5")
    for name in env:
        for bad in ("", "abc", "0", "-1", "NaN", "Infinity"):
            with pytest.raises(AiConfigError) as error:
                AiBudget.from_env({**env, name: bad})
            assert name in str(error.value)
            assert bad not in str(error.value) or bad == ""


def test_cost_rounds_up_to_micro_dollars():
    assert BUDGET.cost(100, 50) == Decimal("0.000600")
    assert BUDGET.cost(1, 0) == Decimal("0.000002")
    assert BUDGET.cost(0, 0) == Decimal("0")


def test_cache_write_tokens_cost_a_quarter_more_than_plain_input():
    """MEG-275 4-A 보수적 고정 규칙: 캐시 읽기는 일반 입력 단가, 캐시 쓰기는 1.25배."""
    # 캐시 없음은 지금과 같다.
    assert BUDGET.cost(100, 50, 0) == BUDGET.cost(100, 50)
    # 입력 1,000(캐시 읽기 포함)은 1,000 × $2, 그 가운데 쓰기 400에 0.25배 웃돈 → (1,000 + 100) × $2 / 1M
    assert BUDGET.cost(1000, 0, 400) == Decimal("0.002200")
    # 1토큰 웃돈(0.25 × $2 / 1M)도 올림으로 남는다.
    assert BUDGET.cost(0, 0, 1) == Decimal("0.000001")


def test_input_estimate_is_conservative_for_korean_and_english():
    assert estimate_input_tokens("") == 64
    # 한글 한 글자 3바이트 → 1.5토큰, 영문 한 글자 → 0.5토큰
    assert estimate_input_tokens("가" * 100) == 150 + 64
    assert estimate_input_tokens("a" * 100) == 50 + 64


def test_reserve_amount_uses_estimate_plus_output_cap():
    prompt = "가" * 100
    assert BUDGET.reserve_amount(prompt, 600) == BUDGET.cost(214, 600)


# --- AC-1: 한도 예약 실패면 AI 호출 0건 ---


def test_limit_reached_makes_no_ai_call_and_no_settlement():
    store = FakeStore(limit_from_attempt=1)
    bedrock = FakeBedrock(OK)

    with pytest.raises(AiLimitReached) as error:
        run(store, bedrock)

    assert bedrock.calls == 0
    assert run.factory_calls == []
    assert store.settled == []
    api_error = api_error_for(error.value)
    assert CATALOG[(api_error.code, api_error.detail)][0] == 429
    assert api_error.code == "ai_limit_reached"


def test_config_errors_stop_before_reservation(monkeypatch):
    store = FakeStore()
    bedrock = FakeBedrock(OK)

    with pytest.raises(AiConfigError) as error:
        run(store, bedrock, settings=BedrockSettings(role_arn="role"), oidc_token=None)

    assert store.reserved == [] and bedrock.calls == 0
    assert api_error_for(error.value).code == "internal_error"


def test_blocked_environment_stops_before_reservation(monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("VERCEL_ENV", "preview")
    store = FakeStore()
    bedrock = FakeBedrock(OK)

    with pytest.raises(AiCallError) as error:
        run(store, bedrock)

    assert error.value.step == "environment"
    assert store.reserved == [] and bedrock.calls == 0


def test_reservation_db_outage_before_the_call_stays_a_db_outage():
    """AI 호출 전의 DB 장애는 공통 처리기가 503으로 바꾼다(1.4.4)."""
    store = FakeStore(reserve_down=True)
    bedrock = FakeBedrock(OK)

    with pytest.raises(SupabaseUnavailable):
        run(store, bedrock)

    assert bedrock.calls == 0


def test_existing_key_is_reported_to_the_endpoint():
    store = FakeStore(existing_status="reserved")
    bedrock = FakeBedrock(OK)

    with pytest.raises(LedgerKeyExists) as error:
        run(store, bedrock)

    assert error.value.status == "reserved"
    assert bedrock.calls == 0


# --- 성공 ---


def test_success_settles_with_usage_and_reserves_with_kind_limits():
    store = FakeStore()
    bedrock = FakeBedrock(OK)

    outcome = run(store, bedrock)

    assert (outcome.text, outcome.ledger_id, outcome.attempt_no) == ("설명", 101, 1)
    [reserve] = store.reserved
    assert reserve["key"] == f"{USER}:key-1:1"
    assert (reserve["kind"], reserve["attempt_no"], reserve["daily_count_limit"]) == ("explain", 1, 20)
    assert reserve["reserved_usd"] == BUDGET.reserve_amount("자료: 문장", 600)
    assert store.settled == [
        (101, "usage", {"actual_usd": Decimal("0.000600"), "input_tokens": 100, "output_tokens": 50})
    ]


def test_success_without_usage_settles_with_reserved_fallback():
    store = FakeStore()
    no_usage = {k: v for k, v in OK.items() if k != "usage"}

    outcome = run(store, FakeBedrock(no_usage))

    assert outcome.text == "설명"
    assert store.settled == [(101, "reserved_fallback", {})]


@pytest.mark.parametrize(("kind", "max_tokens", "effort", "limit"), [("quiz", 3000, "low", None), ("followup", 400, "none", None)])
def test_kind_sets_tokens_effort_and_count_limit(kind, max_tokens, effort, limit):
    seen = {}
    store = FakeStore()

    class Recording(FakeBedrock):
        def converse(self, **kwargs):
            seen.update(kwargs)
            return super().converse(**kwargs)

    run(store, Recording(OK), kind=kind)

    assert seen["inferenceConfig"] == {"maxTokens": max_tokens}
    assert seen["additionalModelRequestFields"] == {"reasoning": {"effort": effort}}
    assert store.reserved[0]["daily_count_limit"] is limit


# --- AC-3: 실패 주입 → 원장 상태와 응답 ---


def test_timeout_retries_once_with_a_new_reservation_and_both_settle_as_fallback():
    store = FakeStore()
    bedrock = FakeBedrock(timeout(), timeout())

    with pytest.raises(AiCallError) as error:
        run(store, bedrock)

    assert bedrock.calls == 2
    assert [r["key"] for r in store.reserved] == [f"{USER}:key-1:1", f"{USER}:key-1:2"]
    assert [r["attempt_no"] for r in store.reserved] == [1, 2]
    assert store.settled == [(101, "reserved_fallback", {}), (102, "reserved_fallback", {})]
    api_error = api_error_for(error.value)
    assert (api_error.code, CATALOG[(api_error.code, None)][0]) == ("ai_unavailable", 502)


def test_retry_success_returns_second_attempt():
    store = FakeStore()

    outcome = run(store, FakeBedrock(client_error("ThrottlingException"), OK))

    assert outcome.attempt_no == 2 and outcome.ledger_id == 102
    assert [s[1] for s in store.settled] == ["released", "usage"]


def test_missing_content_settles_usage_and_does_not_retry():
    store = FakeStore()
    bedrock = FakeBedrock({"stopReason": "end_turn", "usage": {"inputTokens": 30, "outputTokens": 0}})

    with pytest.raises(AiCallError) as error:
        run(store, bedrock)

    assert (error.value.code, bedrock.calls) == ("NoContent", 1)
    assert store.settled == [(101, "usage", {"actual_usd": BUDGET.cost(30, 0), "input_tokens": 30, "output_tokens": 0})]
    assert api_error_for(error.value).code == "ai_unavailable"


def test_success_with_prompt_cache_records_full_input_and_cost():
    """MEG-275 AC-11. 캐시 토큰을 원장 입력 토큰과 비용에 넣는다. E09·퀴즈·agent 모두 run_ai_call로 같은 규칙이다."""
    store = FakeStore()
    cached = {
        **OK,
        "usage": {"inputTokens": 2, "outputTokens": 180, "cacheReadInputTokens": 3000, "cacheWriteInputTokens": 400},
    }

    run(store, FakeBedrock(cached), kind="agent")

    # 입력 3,402 × $2 + 쓰기 웃돈 100 × $2 + 출력 180 × $8 = $0.008444
    assert store.settled == [
        (101, "usage", {"actual_usd": Decimal("0.008444"), "input_tokens": 3402, "output_tokens": 180})
    ]


def test_success_without_prompt_cache_is_recorded_as_before():
    store = FakeStore()

    run(store, FakeBedrock(OK))

    assert store.settled == [(101, "usage", {"actual_usd": Decimal("0.000600"), "input_tokens": 100, "output_tokens": 50})]


def test_incomplete_answer_with_prompt_cache_settles_full_usage():
    store = FakeStore()
    truncated = {
        "output": {"message": {"content": [{"reasoningContent": {}}]}},
        "stopReason": "max_tokens",
        "usage": {"inputTokens": 2, "outputTokens": 1500, "cacheWriteInputTokens": 1000},
    }

    with pytest.raises(AiCallError):
        run(store, FakeBedrock(truncated), kind="agent")

    # 입력 1,002 × $2 + 쓰기 웃돈 250 × $2 + 출력 1,500 × $8 = $0.014504
    assert store.settled == [
        (101, "usage", {"actual_usd": Decimal("0.014504"), "input_tokens": 1002, "output_tokens": 1500})
    ]


def test_throttle_retry_settles_the_second_attempt_with_cache_tokens():
    """스로틀링으로 다시 부른 두 번째 시도도 캐시 읽기를 포함해 정산한다. 첫 시도는 usage 없이 풀린다."""
    store = FakeStore()
    cached_ok = {**OK, "usage": {"inputTokens": 2, "outputTokens": 50, "cacheReadInputTokens": 98}}

    outcome = run(store, FakeBedrock(client_error("ThrottlingException"), cached_ok), kind="agent")

    assert outcome.attempt_no == 2
    assert store.settled == [
        (101, "released", {}),
        (102, "usage", {"actual_usd": BUDGET.cost(100, 50), "input_tokens": 100, "output_tokens": 50}),
    ]


def test_malformed_cache_usage_settles_with_reserved_fallback():
    store = FakeStore()
    bad = {**OK, "usage": {"inputTokens": 2, "outputTokens": 180, "cacheReadInputTokens": -5}}

    run(store, FakeBedrock(bad))

    assert store.settled == [(101, "reserved_fallback", {})]


def test_missing_content_without_usage_settles_with_fallback():
    store = FakeStore()

    with pytest.raises(AiCallError):
        run(store, FakeBedrock({"stopReason": "end_turn"}))

    assert store.settled == [(101, "reserved_fallback", {})]


def test_known_rejection_releases_and_does_not_retry():
    store = FakeStore()
    bedrock = FakeBedrock(client_error("AccessDeniedException"))

    with pytest.raises(AiCallError):
        run(store, bedrock)

    assert bedrock.calls == 1
    assert store.settled == [(101, "released", {})]


@pytest.mark.parametrize(
    "code",
    [
        "UnrecognizedClientException",
        "ExpiredTokenException",
        "InvalidSignatureException",
        "InvalidClientTokenId",
        "IncompleteSignature",
        "RequestExpired",
        "NotAuthorized",
    ],
)
def test_auth_rejection_releases_without_retry_and_is_a_502(code):
    store = FakeStore()
    bedrock = FakeBedrock(client_error(code))

    with pytest.raises(AiCallError) as error:
        run(store, bedrock)

    assert bedrock.calls == 1
    assert store.settled == [(101, "released", {})]
    assert api_error_for(error.value).code == "ai_unavailable"


@pytest.mark.parametrize("error_type", [ConnectTimeoutError, EndpointConnectionError])
def test_connection_failure_that_never_sent_the_request_releases_both_attempts(error_type):
    store = FakeStore()
    failure = error_type(endpoint_url="https://bedrock-runtime.example")
    bedrock = FakeBedrock(failure, failure)

    with pytest.raises(AiCallError) as error:
        run(store, bedrock, sleep=lambda _: None)

    # 한 번 다시 부르고(새 예약), 두 예약 모두 푼다. 응답은 502
    assert bedrock.calls == 2
    assert store.settled == [(101, "released", {}), (102, "released", {})]
    assert api_error_for(error.value).code == "ai_unavailable"


def test_missing_credentials_fail_before_the_request_is_sent_and_release_without_retry():
    store = FakeStore()
    bedrock = FakeBedrock(NoCredentialsError())

    with pytest.raises(AiCallError) as error:
        run(store, bedrock)

    assert (error.value.code, bedrock.calls) == ("NoCredentialsError", 1)
    assert store.settled == [(101, "released", {})]
    assert api_error_for(error.value).code == "ai_unavailable"


def test_connection_failure_after_the_request_may_have_been_sent_still_counts_as_billed():
    store = FakeStore()
    bedrock = FakeBedrock(ConnectionClosedError(endpoint_url="https://bedrock-runtime.example"),
                          ConnectionClosedError(endpoint_url="https://bedrock-runtime.example"))

    with pytest.raises(AiCallError):
        run(store, bedrock, sleep=lambda _: None)

    assert store.settled == [(101, "reserved_fallback", {}), (102, "reserved_fallback", {})]


def test_sts_failure_releases_without_retry():
    store = FakeStore()

    def factory(settings, token):
        raise AiCallError("sts", "AccessDenied")

    with pytest.raises(AiCallError) as error:
        run_ai_call(
            store, API_KEY, BUDGET, user_id=USER, kind="explain", request_key="k", prompt="p", client_factory=factory
        )

    assert error.value.step == "sts"
    assert len(store.reserved) == 1
    assert store.settled == [(101, "released", {})]


def test_retry_blocked_by_limit_reports_the_first_failure():
    store = FakeStore(limit_from_attempt=2)
    bedrock = FakeBedrock(timeout(), OK)

    with pytest.raises(AiCallError) as error:
        run(store, bedrock)

    assert error.value.code == "ReadTimeoutError"
    assert bedrock.calls == 1
    assert store.settled == [(101, "reserved_fallback", {})]


def test_settlement_failure_after_the_call_is_a_500_not_a_503():
    store = FakeStore(settle_fails=True)

    with pytest.raises(AiSettlementFailed) as error:
        run(store, FakeBedrock(OK))

    api_error = api_error_for(error.value)
    assert (api_error.code, CATALOG[(api_error.code, None)][0]) == ("internal_error", 500)


def test_first_reservation_from_quiz_claim_is_used_for_attempt_one():
    store = FakeStore()
    bedrock = FakeBedrock(timeout(), OK)

    outcome = run(
        store, bedrock, kind="quiz", request_key=f"{USER}:quiz:7:1", first_reservation=Reservation(55, 1)
    )

    assert [r["key"] for r in store.reserved] == [f"{USER}:quiz:7:1:2"]
    assert [s[:2] for s in store.settled] == [(55, "reserved_fallback"), (101, "usage")]
    assert outcome.attempt_no == 2


def test_quiz_first_reservation_is_released_when_the_pre_check_fails(monkeypatch):
    """선점 함수가 넣은 첫 예약은 호출 전 검사가 실패하면 풀린다. 남기면 10분 뒤 과금으로 정산된다."""
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("VERCEL_ENV", "preview")
    store = FakeStore()
    bedrock = FakeBedrock(OK)

    with pytest.raises(AiCallError):
        run(store, bedrock, kind="quiz", request_key="q", first_reservation=Reservation(55, 1))
    monkeypatch.delenv("VERCEL")
    monkeypatch.delenv("VERCEL_ENV")
    with pytest.raises(AiConfigError):
        run(store, bedrock, kind="quiz", request_key="q", first_reservation=Reservation(56, 1),
            settings=BedrockSettings(role_arn="role"), oidc_token=None)

    assert store.settled == [(55, "released", {}), (56, "released", {})]
    assert store.reserved == [] and bedrock.calls == 0


def test_unexpected_exception_still_settles_the_reservation():
    store = FakeStore()

    class Boom(FakeBedrock):
        def converse(self, **kwargs):
            self.calls += 1
            raise RuntimeError("unexpected")

    with pytest.raises(RuntimeError):
        run(store, Boom())

    assert store.settled == [(101, "reserved_fallback", {})]
    assert len(store.reserved) == 1


def test_unexpected_exception_from_client_creation_releases():
    """클라이언트를 만들다 난 예외는 Bedrock에 닿지 않았으므로 과금으로 세지 않는다."""
    store = FakeStore()

    def factory(settings, token):
        raise KeyError("Credentials")

    with pytest.raises(KeyError):
        run_ai_call(
            store, API_KEY, BUDGET, user_id=USER, kind="explain", request_key="k", prompt="p", client_factory=factory
        )

    assert store.settled == [(101, "released", {})]


def test_retry_reservation_db_failure_after_a_call_is_a_500():
    class DownOnRetry(FakeStore):
        def reserve(self, **kwargs):
            if kwargs["attempt_no"] == 2:
                raise SupabaseUnavailable("status 503")
            return super().reserve(**kwargs)

    store = DownOnRetry()

    with pytest.raises(AiSettlementFailed) as error:
        run(store, FakeBedrock(timeout(), OK))

    assert api_error_for(error.value).code == "internal_error"
    assert store.settled == [(101, "reserved_fallback", {})]


class _Boom(FakeBedrock):
    def converse(self, **kwargs):
        self.calls += 1
        raise RuntimeError("unexpected")


class _DownOnRetry(FakeStore):
    def reserve(self, **kwargs):
        if kwargs["attempt_no"] == 2:
            raise SupabaseUnavailable("status 503")
        return super().reserve(**kwargs)


@pytest.mark.parametrize(
    "store, bedrock, raised, ledger_id",
    [
        # 재시도까지 실패하면 마지막(두 번째) 예약 행이다.
        (FakeStore(), FakeBedrock(timeout(), timeout()), AiCallError, 102),
        # 재시도 예약이 한도로 막혀 첫 실패를 그대로 낼 때는 첫 예약 행이다.
        (FakeStore(limit_from_attempt=2), FakeBedrock(timeout(), OK), AiCallError, 101),
        (FakeStore(settle_fails=True), FakeBedrock(OK), AiSettlementFailed, 101),
        (_DownOnRetry(), FakeBedrock(timeout(), OK), AiSettlementFailed, 101),
        (FakeStore(), _Boom(), RuntimeError, 101),
    ],
)
def test_a_failure_after_a_reservation_carries_the_last_ledger_id(store, bedrock, raised, ledger_id):
    """MEG-236: 돈을 쓴 뒤의 실패도 그 원장 행을 턴에 이을 수 있게 마지막 예약의 ledger_id를 예외에 싣는다."""
    with pytest.raises(raised) as error:
        run(store, bedrock)
    assert ai_ledger.ledger_id_of(error.value) == ledger_id


@pytest.mark.parametrize(
    "store, raised",
    [
        (FakeStore(limit_from_attempt=1), AiLimitReached),
        (FakeStore(existing_status="reserved"), LedgerKeyExists),
        (FakeStore(reserve_down=True), SupabaseUnavailable),
    ],
)
def test_a_failure_before_any_reservation_carries_no_ledger_id(store, raised):
    with pytest.raises(raised) as error:
        run(store, FakeBedrock(OK))
    assert ai_ledger.ledger_id_of(error.value) is None


def test_throttling_waits_before_the_retry_but_timeouts_do_not():
    waits = []

    run(FakeStore(), FakeBedrock(client_error("ThrottlingException"), OK), sleep=waits.append)
    run(FakeStore(), FakeBedrock(timeout(), OK), sleep=waits.append)

    assert waits == [1.0]


def test_already_settled_row_is_logged_not_failed(caplog):
    class Swept(FakeStore):
        def settle(self, ledger_id, outcome, **values):
            super().settle(ledger_id, outcome, **values)
            return False

    outcome = run(Swept(), FakeBedrock(OK))

    assert outcome.text == "설명"
    assert "already settled" in caplog.text


def test_failure_log_has_codes_only(caplog):
    store = FakeStore()

    with pytest.raises(AiCallError):
        run(store, FakeBedrock(client_error("AccessDeniedException")), prompt="비밀 노트 문장")

    text = caplog.text
    assert "AccessDeniedException" in text
    assert "비밀 노트 문장" not in text


def test_real_boto3_client_makes_at_most_two_bedrock_requests(monkeypatch):
    """botocore 자동 재시도를 끈 실제 클라이언트로, 스로틀링이 이어져도 Bedrock 요청은 첫 호출 + 앱 재시도 1회다."""
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", "fake-api-key-for-tests")
    sent = []

    def factory(settings, token):
        client = ai_ledger.make_client(settings, token)

        def throttled(request, **_):
            sent.append(1)
            body = json.dumps({"message": "slow down"}).encode()
            return AWSResponse(request.url, 429, {"x-amzn-ErrorType": "ThrottlingException"}, RawBody(body))

        client.meta.events.register("before-send.bedrock-runtime.Converse", throttled)
        return client

    store = FakeStore()
    with pytest.raises(AiCallError):
        run_ai_call(
            store, API_KEY, BUDGET, user_id=USER, kind="explain", request_key="k", prompt="p", client_factory=factory
        )

    assert len(sent) == 2
    assert [s[1] for s in store.settled] == ["released", "released"]


# --- RPC 인자 모양 ---


@dataclass
class RecordingSupabase:
    rows: dict
    calls: list = field(default_factory=list)

    def rpc(self, name, payload):
        self.calls.append((name, payload))
        return self.rows[name]


def test_supabase_store_sends_amounts_as_strings_and_maps_outcomes():
    supabase = RecordingSupabase({"ai_reserve": [{"outcome": "reserved", "ledger_id": 9, "ledger_status": "reserved"}]})
    store = SupabaseLedgerStore(supabase)

    reservation = store.reserve(
        user_id=USER,
        kind="explain",
        key="k:1",
        attempt_no=1,
        reserved_usd=Decimal("0.004952"),
        budget=BUDGET,
        daily_count_limit=20,
    )

    assert reservation == Reservation(9, 1)
    name, payload = supabase.calls[0]
    assert name == "ai_reserve"
    assert payload == {
        "p_user_id": USER,
        "p_kind": "explain",
        "p_idempotency_key": "k:1",
        "p_attempt_no": 1,
        "p_reserved_usd": "0.004952",
        "p_user_daily_count_limit": 20,
        "p_daily_budget_usd": "0.9",
        "p_monthly_budget_usd": "7",
        "p_user_daily_share": "0.5",
    }

    supabase.rows["ai_reserve"] = [{"outcome": "limit_reached", "ledger_id": None, "ledger_status": None}]
    with pytest.raises(AiLimitReached):
        store.reserve(user_id=USER, kind="explain", key="k:2", attempt_no=1, reserved_usd=Decimal(0), budget=BUDGET, daily_count_limit=20)

    supabase.rows["ai_reserve"] = [{"outcome": "exists", "ledger_id": 3, "ledger_status": "settled"}]
    with pytest.raises(LedgerKeyExists) as error:
        store.reserve(user_id=USER, kind="explain", key="k:1", attempt_no=1, reserved_usd=Decimal(0), budget=BUDGET, daily_count_limit=20)
    assert error.value.status == "settled"


def test_supabase_store_check_limit_is_read_only_and_counts_as_a_first_attempt():
    """E29 사전 확인(MEG-236). 예약하지 않는 ai_check_limit을 부르고, true일 때만 한도 안으로 본다."""
    supabase = RecordingSupabase({"ai_check_limit": True})
    store = SupabaseLedgerStore(supabase)
    args = dict(user_id=USER, kind="agent", reserved_usd=Decimal("0.07"), budget=BUDGET, daily_count_limit=20)

    assert store.check_limit(**args) is True
    assert supabase.calls == [
        (
            "ai_check_limit",
            {
                "p_user_id": USER,
                "p_kind": "agent",
                "p_reserved_usd": "0.07",
                "p_user_daily_count_limit": 20,
                "p_attempt_no": 1,
                "p_daily_budget_usd": "0.9",
                "p_monthly_budget_usd": "7",
                "p_user_daily_share": "0.5",
            },
        )
    ]
    for value in (False, None, "true"):
        supabase.rows["ai_check_limit"] = value
        assert store.check_limit(**args) is False


def test_supabase_store_settle_and_quiz_claim():
    supabase = RecordingSupabase(
        {
            "ai_settle": True,
            "ai_claim_quiz_set": [{"outcome": "claimed", "set_id": 4, "attempt": 1, "ledger_id": 12}],
        }
    )
    store = SupabaseLedgerStore(supabase)

    assert store.settle(12, "usage", actual_usd=Decimal("0.0006"), input_tokens=100, output_tokens=50) is True
    assert supabase.calls[-1] == (
        "ai_settle",
        {"p_ledger_id": 12, "p_outcome": "usage", "p_actual_usd": "0.0006", "p_input_tokens": 100, "p_output_tokens": 50},
    )

    claim = store.claim_quiz_set(
        user_id=USER, quiz_date="2026-11-03", source_date="2026-11-02", reserved_usd=Decimal("0.03"), budget=BUDGET
    )
    assert (claim.outcome, claim.set_id, claim.attempt, claim.reservation) == ("claimed", 4, 1, Reservation(12, 1))
    assert supabase.calls[-1][1]["p_lease_seconds"] == 300
    assert supabase.calls[-1][1]["p_max_attempts"] == 2

    supabase.rows["ai_claim_quiz_set"] = [{"outcome": "generating", "set_id": 4, "attempt": 1, "ledger_id": None}]
    claim = store.claim_quiz_set(
        user_id=USER, quiz_date="2026-11-03", source_date="2026-11-02", reserved_usd=Decimal("0.03"), budget=BUDGET
    )
    assert (claim.outcome, claim.reservation) == ("generating", None)

    supabase.rows["ai_claim_quiz_set"] = [{"outcome": "limit_reached", "set_id": None, "attempt": None, "ledger_id": None}]
    with pytest.raises(AiLimitReached):
        store.claim_quiz_set(
            user_id=USER, quiz_date="2026-11-03", source_date="2026-11-02", reserved_usd=Decimal("0.03"), budget=BUDGET
        )


def test_api_error_for_rejects_other_exceptions():
    with pytest.raises(TypeError):
        api_error_for(ValueError("x"))


# --- MEG-313: CS Agent 전용 모델·리전·단가 ---

SOLAR_ARN = "arn:aws:sagemaker:ap-northeast-2:111122223333:endpoint/owner-solar-mini-quant"
BASE_ENV = {"AI_DAILY_BUDGET_USD": "1", "AI_MONTHLY_BUDGET_USD": "5", "AI_INPUT_USD_PER_MTOK": "0.1",
            "AI_OUTPUT_USD_PER_MTOK": "0.5"}
SOLAR = replace(API_KEY, agent_model_id=SOLAR_ARN, agent_region="ap-northeast-2")
ZERO_PRICED = replace(BUDGET, agent_input_usd_per_mtok=Decimal("0"), agent_output_usd_per_mtok=Decimal("0"))


class Recording(FakeBedrock):
    def __init__(self, response, seen):
        super().__init__(response)
        self.seen = seen

    def converse(self, **kwargs):
        self.seen.update(kwargs)
        return super().converse(**kwargs)


def test_agent_prices_are_optional_may_be_zero_and_must_come_in_pairs():
    budget = AiBudget.from_env(BASE_ENV)
    assert budget.agent_input_usd_per_mtok is None and budget.for_kind("agent") is budget
    both = AiBudget.from_env({**BASE_ENV, "AI_AGENT_INPUT_USD_PER_MTOK": "2", "AI_AGENT_OUTPUT_USD_PER_MTOK": "10"})
    agent = both.for_kind("agent")
    assert (agent.input_usd_per_mtok, agent.output_usd_per_mtok) == (Decimal("2"), Decimal("10"))
    # 하루·월 예산은 모든 kind가 함께 쓴다. E09·퀴즈·꼬리 질문은 기본 단가다.
    assert agent.daily_usd == both.daily_usd and agent.monthly_usd == both.monthly_usd
    for kind in ("explain", "quiz", "followup"):
        assert both.for_kind(kind).input_usd_per_mtok == Decimal("0.1")
    # Marketplace 엔드포인트처럼 시간 과금인 모델은 토큰 단가 0을 넣을 수 있다.
    zero = AiBudget.from_env({**BASE_ENV, "AI_AGENT_INPUT_USD_PER_MTOK": "0", "AI_AGENT_OUTPUT_USD_PER_MTOK": "0"})
    assert zero.for_kind("agent").cost(1000, 1000) == Decimal("0")
    for bad in ({"AI_AGENT_INPUT_USD_PER_MTOK": "2"}, {"AI_AGENT_OUTPUT_USD_PER_MTOK": "10"},
                {"AI_AGENT_INPUT_USD_PER_MTOK": "-1", "AI_AGENT_OUTPUT_USD_PER_MTOK": "10"},
                {"AI_AGENT_INPUT_USD_PER_MTOK": "x", "AI_AGENT_OUTPUT_USD_PER_MTOK": "10"}):
        # 잘못된 CS Agent 단가는 CS Agent kind만 막는다. 다른 kind는 기본 단가로 그대로 돈다.
        broken = AiBudget.from_env({**BASE_ENV, **bad})
        with pytest.raises(AiConfigError):
            broken.for_kind("agent")
        assert broken.for_kind("explain").input_usd_per_mtok == Decimal("0.1")
    with pytest.raises(ValueError):
        replace(BUDGET, agent_input_usd_per_mtok=Decimal("2"))


def test_the_agent_model_and_prices_must_be_set_together():
    from app.ai_ledger import validate_kind

    priced = replace(BUDGET, agent_input_usd_per_mtok=Decimal("2"), agent_output_usd_per_mtok=Decimal("10"))
    for settings, budget in ((SOLAR, BUDGET), (API_KEY, priced)):
        with pytest.raises(AiConfigError):
            validate_kind(settings, budget, "agent")
        for kind in ("explain", "quiz", "followup"):
            validate_kind(settings, budget, kind)
    validate_kind(SOLAR, ZERO_PRICED, "agent")
    validate_kind(API_KEY, BUDGET, "agent")
    # 기본 모델과 같은 값은 바꾼 것으로 보지 않는다. 리전만 바꾸는 것도 단가 없이 된다.
    validate_kind(replace(API_KEY, agent_model_id=API_KEY.model_id), BUDGET, "agent")
    validate_kind(replace(API_KEY, agent_region="ap-northeast-2"), BUDGET, "agent")


def test_a_mismatched_agent_config_fails_before_any_reservation():
    store = FakeStore()
    with pytest.raises(AiConfigError):
        run_ai_call(store, SOLAR, BUDGET, user_id=USER, kind="agent", request_key=f"{USER}:k", prompt="p",
                    client_factory=lambda s, t: FakeBedrock(OK))
    assert store.reserved == [] and store.settled == []


def test_settings_for_kind_swaps_model_and_region_only_for_the_agent():
    from app.ai_ledger import model_id_for, settings_for_kind

    agent = settings_for_kind(SOLAR, "agent")
    assert (agent.model_id, agent.region) == (SOLAR_ARN, "ap-northeast-2")
    assert agent.auth_mode == SOLAR.auth_mode
    for kind in ("explain", "quiz", "followup"):
        assert settings_for_kind(SOLAR, kind) is SOLAR
        assert model_id_for(SOLAR, kind) == "global.openai.gpt-6-luna"
    assert settings_for_kind(API_KEY, "agent") is API_KEY
    region_only = settings_for_kind(replace(API_KEY, agent_region="ap-northeast-2"), "agent")
    assert (region_only.model_id, region_only.region) == (API_KEY.model_id, "ap-northeast-2")


def test_the_agent_call_uses_the_agent_model_region_and_price_from_reservation_to_settlement():
    seen, factories = {}, []
    store = FakeStore()

    def factory(settings, token):
        factories.append(settings)
        return Recording(OK, seen)

    run_ai_call(store, SOLAR, ZERO_PRICED, user_id=USER, kind="agent", request_key=f"{USER}:k", prompt="자료: 문장",
                client_factory=factory)
    # 클라이언트는 전용 리전, 호출은 전용 모델이고 OpenAI 전용 추론 필드가 없다.
    assert [s.region for s in factories] == ["ap-northeast-2"]
    assert seen["modelId"] == SOLAR_ARN and "additionalModelRequestFields" not in seen
    # 예약액·정산액은 전용 단가(0)다.
    assert store.reserved[0]["reserved_usd"] == Decimal("0")
    [(_, basis, values)] = store.settled
    assert basis == "usage" and values["actual_usd"] == Decimal("0")


@pytest.mark.parametrize("kind", ["quiz", "followup", "explain"])
def test_other_kinds_keep_the_default_model_region_and_fields_when_the_agent_model_is_set(kind):
    seen, factories = {}, []
    store = FakeStore()

    def factory(settings, token):
        factories.append(settings)
        return Recording(OK, seen)

    run_ai_call(store, SOLAR, ZERO_PRICED, user_id=USER, kind=kind, request_key=f"{USER}:{kind}", prompt="p",
                client_factory=factory)
    assert [s.region for s in factories] == [API_KEY.region]
    assert seen["modelId"] == API_KEY.model_id
    assert seen["additionalModelRequestFields"] == {"reasoning": {"effort": CALL_SPECS[kind].effort}}
    assert store.reserved[0]["reserved_usd"] == BUDGET.reserve_amount("p", CALL_SPECS[kind].max_tokens)


def test_a_bad_agent_config_releases_a_claimed_first_reservation():
    store = FakeStore()
    claimed = Reservation(ledger_id=7, attempt_no=1)
    with pytest.raises(AiConfigError):
        run_ai_call(store, SOLAR, BUDGET, user_id=USER, kind="agent", request_key=f"{USER}:k", prompt="p",
                    first_reservation=claimed, client_factory=lambda s, t: FakeBedrock(OK))
    assert [(lid, outcome) for lid, outcome, _ in store.settled] == [(7, "released")]


def test_an_endpoint_arn_must_match_the_call_region():
    from app.ai_ledger import validate_kind

    # ARN은 서울인데 리전을 빠뜨리면 기본 리전(도쿄)으로 부르게 된다. 예약 전에 막는다.
    wrong = replace(API_KEY, agent_model_id=SOLAR_ARN)
    with pytest.raises(AiConfigError):
        validate_kind(wrong, ZERO_PRICED, "agent")
    validate_kind(SOLAR, ZERO_PRICED, "agent")
    # 리전이 빈 foundation-model ARN은 보지 않는다.
    fm = replace(API_KEY, agent_model_id="arn:aws:bedrock:::foundation-model/openai.gpt-6-luna")
    validate_kind(fm, ZERO_PRICED, "agent")


def test_an_invalid_agent_price_reports_the_price_error_not_the_pairing_error():
    from app.ai_ledger import validate_kind

    broken = AiBudget.from_env({**BASE_ENV, "AI_AGENT_INPUT_USD_PER_MTOK": "-1", "AI_AGENT_OUTPUT_USD_PER_MTOK": "0"})
    with pytest.raises(AiConfigError, match="0 이상"):
        validate_kind(SOLAR, broken, "agent")

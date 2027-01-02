"""stg에서 동시 요청과 Aurora 부하를 재는 도구 (MEG-371). 사람이 승인한 뒤 일회성 태스크로 실행한다.

앱의 태스크 정의에서 backend 명령만 이 도구로 바꿔 띄운다. 같은 태스크의 PostgREST를 거쳐 실제 Aurora에 붙는다.
실행 방법과 한계는 docs/stg-rehearsal-tools.md에 있다.

    python -m scripts.stg_rehearsal status           # 남은 시험 데이터를 센다(읽기만)
    python -m scripts.stg_rehearsal check [--run]    # 동시성 계약 네 가지(MEG-327 설계 3.4절)
    python -m scripts.stg_rehearsal load [--run]     # 가짜 AI 응답으로 부하
    python -m scripts.stg_rehearsal clean [--run]    # 시험 데이터 지우기

--run이 없으면 환경만 확인하고 할 일을 보여 준다. 요청은 보내지 않는다.

지키는 것
- stg가 아니거나 prd를 가리키는 값이 하나라도 있으면 요청을 보내기 전에 멈춘다(environment_problems).
- DB에 쓰는 요청은 모두 check_write를 지난다. 시험용 사용자나 시험용 키가 아니면 보내지 않는다. 앱 코드가 보내는 요청도 같다.
- 실제 AI는 부르지 않는다. 가짜 응답으로 바꾸고, Bedrock 호출이 새어 나오면 막고 실패로 끝낸다(block_ai).
- AI 원장에는 시험용 사용자 이름으로 한 건에 0.000001달러만 적고 끝나면 지운다. 한도도 그 사용자 몫으로만 건다.
- 값(주소, 토큰, 노트 내용)은 출력하지 않는다. 이름과 개수, 시간만 출력한다.

종료 코드: 0 통과, 1 실패(계약 위반, 오류, 남은 데이터), 2 실행하지 않음(환경이나 인자).
"""

import argparse
import asyncio
import base64
import json
import logging
import os
import random
import re
import signal
import sys
import threading
import time
import traceback
import uuid
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta, timezone
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import httpx

from app.ai_ledger import AiBudget, SupabaseLedgerStore
from app.config import DbRestSettings
from app.rate_limit import SupabaseCounterStore
from app.supabase import SupabaseClient

KST = timezone(timedelta(hours=9))

# --- 시험 데이터의 표시 ---

# 고정한 가짜 사용자 ID다. Cognito와 Supabase가 만드는 ID(무작위)와 겹치지 않고, 로그인할 수 있는 계정도 없다.
# 목록이 고정이라 중간에 끊겨도 같은 명령으로 찾아 지울 수 있다.
USER_PREFIX = "00000371-0000-4000-8000-"
USERS = tuple(f"{USER_PREFIX}{n:012d}" for n in range(1, 31))
DISPLAY_NAME = "MEG-371 시험 사용자"
# 속도 제한 키의 표시. 앱의 키는 `규칙:해시(16진수)`라 이 글자가 들어갈 수 없다.
KEY_MARK = ":meg371:"

_ALL_USERS = f"in.({','.join(USERS)})"
_LEDGER_KEYS = f"like.{USER_PREFIX}*"
_COUNTER_KEYS = f"like.*{KEY_MARK}*"

# 남은 것을 셀 곳: (표, 조건). profiles를 참조하는 표를 모두 적는다(시험이 스키마와 대조한다).
# 나머지 표(대화의 출처, 퀴즈 문항 등)는 이 행들이 지워질 때 함께 지워진다.
TRACES = (
    ("ai_usage_ledger", {"user_id": _ALL_USERS}),
    # 사용자가 먼저 지워지면 원장의 user_id는 비고 키에만 ID가 남는다.
    ("ai_usage_ledger", {"idempotency_key": _LEDGER_KEYS}),
    # 이 도구는 웹 검색을 예약하지 않으므로 언제나 0이다. 앱 역할은 이 표를 지울 수 없다(MEG-388).
    ("ai_web_searches", {"user_id": _ALL_USERS}),
    ("term_views", {"user_id": _ALL_USERS}),
    ("note_views", {"user_id": _ALL_USERS}),
    ("favorites", {"user_id": _ALL_USERS}),
    ("favorite_events", {"user_id": _ALL_USERS}),
    ("note_favorites", {"user_id": _ALL_USERS}),
    # 이 도구는 이미지를 올리지 않으므로 언제나 0이다.
    ("note_image_drafts", {"owner_id": _ALL_USERS}),
    ("note_image_uploads", {"owner_id": _ALL_USERS}),
    ("quiz_sets", {"user_id": _ALL_USERS}),
    ("quiz_item_progress", {"user_id": _ALL_USERS}),
    ("quiz_days", {"user_id": _ALL_USERS}),
    ("reports", {"user_id": _ALL_USERS}),
    ("ai_turns", {"user_id": _ALL_USERS}),
    ("ai_conversations", {"user_id": _ALL_USERS}),
    ("profiles", {"user_id": _ALL_USERS}),
    ("rate_limit_counters", {"key": _COUNTER_KEYS}),
)
# 지우는 순서. 원장을 사용자보다 먼저 지운다. 나머지는 사용자를 지울 때 함께 지워진다(on delete cascade).
DELETES = (
    ("ai_usage_ledger", {"idempotency_key": _LEDGER_KEYS}),
    ("ai_usage_ledger", {"user_id": _ALL_USERS}),
    ("profiles", {"user_id": _ALL_USERS, "display_name": f"eq.{DISPLAY_NAME}"}),
    ("rate_limit_counters", {"key": _COUNTER_KEYS}),
)

# --- 상한 ---

RACERS = 8  # 한 번에 겨루는 요청 수. PostgREST 연결 풀(10)보다 작아야 모두 DB 안에서 만난다.
DEFAULT_ROUNDS, MAX_ROUNDS = 30, 100
HARD_STEP_FACTOR = 3  # 위반이 드물게 드러나는 두 단계(퀴즈 다시 만들기, 같은 키의 대화 턴)는 이 배수만큼 더 되풀이한다
MAX_REQUESTS, MAX_CONCURRENCY, MAX_SECONDS = 20_000, 20, 3600
MAX_SERVER_ERRORS = 20  # 5xx가 이만큼 쌓이면 부하를 멈춘다
MIN_RACED_SHARE = 0.5  # 여덟 요청이 모두 겹친 회차가 이보다 적으면 판정하지 않는다

# --- 원장 ---

STEP_USD = Decimal("0.000001")  # 원장이 담을 수 있는 가장 작은 금액
# 전체 한도를 아주 크게 두면 다른 사용자의 기록은 판정에 영향을 주지 않는다. 한도는 시험 사용자의 몫(share)으로만 건다.
FAKE_DAILY_USD = Decimal(1_000_000)
FAKE_MONTHLY_USD = Decimal(100_000_000)
BUDGET = AiBudget(FAKE_DAILY_USD, FAKE_MONTHLY_USD, STEP_USD, STEP_USD)
RESERVE_SLOTS = 5  # 여덟 요청 중 이만큼만 예약돼야 한다
AGENT_DAILY_TURNS = 20  # app.ai_ledger.CALL_SPECS의 사용자별 하루 횟수(시험이 대조한다)

SECRET_NAMES = frozenset({"DB_REST_JWT", "SESSION_SIGNING_KEY", "SUPABASE_SECRET_KEY"})
_PRD_WORD = re.compile(r"(?<![a-z0-9])(prd|prod|production)(?![a-z0-9])", re.IGNORECASE)


class Refused(Exception):
    """실행하지 않는다(종료 코드 2). 문구에는 값을 넣지 않는다."""


class ToolError(Exception):
    """실행하다 실패했다(종료 코드 1). 문구에는 값을 넣지 않는다."""


# ECS가 태스크를 멈추려고 신호를 보내면 켠다. 회차와 부하는 이 표시를 보고 새 요청을 시작하지 않는다. 평소에는
# 몇 초 안에 정리까지 끝난다. DB가 느리면 아래 시간에서 정리를 그만두고 결과를 남긴다. 그러지 않으면 강제 종료(120초)로 결과 없이 끝난다.
# 신호 처리기에서 예외를 던지지 않는 이유는 asyncio가 콜백 안의 예외를 삼켜 부하가 계속 돌기 때문이다.
STOPPING = threading.Event()
STOP_POLL_SECONDS = 0.2
CLEANUP_SECONDS = 80  # 신호 뒤 이만큼 지나면 새 DB 요청을 보내지 않는다. 마지막 요청의 제한 30초를 더해도 120초 안이다.
_stopped_at: float | None = None


def _on_signal(*_args) -> None:
    global _stopped_at
    if _stopped_at is None:
        _stopped_at = time.monotonic()
    STOPPING.set()


async def _wait_until(moment: float) -> None:
    """time.monotonic()이 moment가 될 때까지 기다린다. 중지 신호가 오면 바로 돌아온다."""
    while not STOPPING.is_set() and (left := moment - time.monotonic()) > 0:
        await asyncio.sleep(min(left, STOP_POLL_SECONDS))


def _describe_error(error: BaseException) -> str:
    """오류 글에는 값이 섞일 수 있어 종류와 위치만 적는다."""
    while isinstance(error, BaseExceptionGroup):
        error = error.exceptions[0]
    frames = traceback.extract_tb(error.__traceback__)
    where = f" ({os.path.basename(frames[-1].filename)}:{frames[-1].lineno})" if frames else ""
    return f"예상하지 못한 오류 {type(error).__name__}{where}"


def _rounds(count: int):
    for number in range(count):
        if STOPPING.is_set():
            return
        yield number


# ---------------------------------------------------------------------------
# 환경 확인
# ---------------------------------------------------------------------------


def _jwt_role(token: str) -> str | None:
    """서명은 PostgREST가 확인한다. 여기서는 어느 환경의 역할인지만 읽는다."""
    try:
        body = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        return claims.get("role") if isinstance(claims, dict) else None
    except (IndexError, ValueError):
        return None


def environment_problems(environ: Mapping[str, str]) -> list[str]:
    """stg라고 볼 수 없는 이유. 비어 있을 때만 요청을 보낸다. 값은 넣지 않고 변수 이름만 적는다."""
    problems = []
    if environ.get("APP_ENV") != "stg":
        problems.append("APP_ENV가 stg가 아니다")
    if environ.get("VERCEL") or environ.get("VERCEL_ENV"):
        problems.append("Vercel 환경이다")
    try:
        url = urlsplit(environ.get("DB_REST_URL", ""))
        loopback = url.scheme == "http" and url.hostname == "127.0.0.1" and url.port is not None
    except ValueError:
        loopback = False
    if not loopback:
        problems.append("DB_REST_URL이 같은 태스크의 PostgREST가 아니다")
    if _jwt_role(environ.get("DB_REST_JWT", "")) != "cs_api_stg":
        problems.append("DB_REST_JWT의 역할이 stg의 앱 역할이 아니다")
    if environ.get("NRAG_DATABASE") != "nrag_stg":
        problems.append("NRAG_DATABASE가 stg의 검색 DB가 아니다")
    origins = [item.strip() for item in environ.get("ALLOWED_ORIGINS", "").split(",") if item.strip()]
    if not origins or not all(item.startswith("https://stg.") for item in origins):
        problems.append("ALLOWED_ORIGINS가 stg 주소가 아니다")
    for name, value in sorted(environ.items()):
        if name not in SECRET_NAMES and _PRD_WORD.search(value):
            problems.append(f"{name}에 prd를 가리키는 값이 있다")
    return problems


# ---------------------------------------------------------------------------
# DB: 쓰기 검사, 세기, 지우기
# ---------------------------------------------------------------------------

# 시험이 부를 수 있는 함수와, 시험용인지 확인할 인자. 여기에 없는 함수는 부르지 않는다.
_RPC_USER = frozenset({"ai_check_limit", "ai_reserve", "ai_claim_quiz_set", "agent_claim_turn", "agent_finish_turn"})
_RPC_KEY = frozenset({"rate_limit_hit", "rate_limit_release"})
_INSERTS = frozenset({"profiles", "term_views", "favorites", "favorite_events", "ai_conversations"})
_OWN_FILTERS = (
    ("user_id", frozenset({_ALL_USERS, *(f"eq.{user}" for user in USERS)})),
    ("idempotency_key", frozenset({_LEDGER_KEYS})),
    ("key", frozenset({_COUNTER_KEYS})),
)


def check_write(request: httpx.Request, base_path: str = "", ledger_ids: frozenset[int] | set[int] = frozenset()) -> None:
    """시험용이 아닌 행을 바꿀 수 있는 요청이면 Refused. DB로 가는 모든 요청이 보내기 직전에 지난다."""
    if request.method in ("GET", "HEAD"):
        return
    target = request.url.path.removeprefix(base_path).strip("/")
    refused = Refused(f"시험용이 아닌 쓰기를 막았다: {request.method} {target}")
    if request.method == "POST":
        try:
            body = json.loads(request.read() or b"null")
        except ValueError:
            raise refused from None
        name = target.removeprefix("rpc/")
        if target.startswith("rpc/"):
            allowed = isinstance(body, dict) and (
                (name in _RPC_USER and body.get("p_user_id") in USERS)
                or (name in _RPC_KEY and KEY_MARK in str(body.get("p_key")))
                or (name == "ai_settle" and body.get("p_ledger_id") in ledger_ids)
            )
        else:
            rows = body if isinstance(body, list) else [body]
            allowed = target in _INSERTS and bool(rows) and all(
                isinstance(row, dict) and row.get("user_id") in USERS for row in rows
            )
    elif request.method in ("PATCH", "DELETE"):
        params = request.url.params
        # 조건은 모두 AND로 묶이므로 하나만 시험용이어도 다른 행에는 닿지 않는다. 같은 이름이 두 번 와도 더 좁아질 뿐이다.
        allowed = any(params.get(column) in values for column, values in _OWN_FILTERS)
    else:
        allowed = False
    if not allowed:
        raise refused


class Database:
    """앱의 DB 클라이언트에 쓰기 검사를 붙인 것."""

    def __init__(self, settings: DbRestSettings, base: SupabaseClient | None = None):
        self._settings = settings
        base_path = urlsplit(settings.url).path.rstrip("/")
        self._ledger_ids: set[int] = set()
        # 시간 제한은 앱과 같다. 정리는 지울 행이 많을 수 있어 따로 늘린다.
        from app.supabase import _TIMEOUT

        self.http = httpx.Client(
            timeout=_TIMEOUT,
            event_hooks={
                "request": [lambda request: check_write(request, base_path, self._ledger_ids)],
                "response": [self._remember_ledger],
            },
        )
        self.client = base or SupabaseClient("http://127.0.0.1:9", "unused", self.http, db=settings)
        self.client._http = self.http

    def _remember_ledger(self, response: httpx.Response) -> None:
        """이 도구가 예약한 원장 행만 정산할 수 있게 번호를 적어 둔다."""
        if response.request.url.path.endswith(("/rpc/ai_reserve", "/rpc/ai_claim_quiz_set")) and response.is_success:
            for row in json.loads(response.read()):
                # 이미 있던 행(exists)의 번호는 적지 않는다.
                if row.get("outcome") in ("reserved", "claimed") and row.get("ledger_id") is not None:
                    self._ledger_ids.add(row["ledger_id"])

    def request(self, method: str, table: str, params: Mapping[str, str], **kwargs) -> httpx.Response:
        if _stopped_at is not None and time.monotonic() - _stopped_at > CLEANUP_SECONDS:
            raise ToolError("중지 신호를 받은 뒤 정리할 시간이 지났다")
        headers = {"Authorization": f"Bearer {self._settings.jwt}", **kwargs.pop("headers", {})}
        try:
            response = self.http.request(
                method, f"{self._settings.url}/{table}", params=params, headers=headers, timeout=30, **kwargs
            )
        except httpx.HTTPError as error:
            raise ToolError(f"DB 요청 실패: {method} {table} {type(error).__name__}") from None
        if not response.is_success:
            raise ToolError(f"DB 요청 실패: {method} {table} {response.status_code}")
        return response

    def count(self, table: str, params: Mapping[str, str]) -> int:
        response = self.request("HEAD", table, params, headers={"Prefer": "count=exact"})
        try:
            return int(response.headers["Content-Range"].rpartition("/")[2])
        except (KeyError, ValueError):
            raise ToolError(f"행 수를 읽지 못했다: {table}") from None

    def rows(self, table: str, params: Mapping[str, str]) -> list[dict]:
        return self.request("GET", table, params).json()

    def leftovers(self) -> dict[str, int]:
        """남은 시험 데이터. 0인 표는 뺀다. 원장은 두 조건 중 큰 쪽이다."""
        found: dict[str, int] = {}
        for table, params in TRACES:
            count = self.count(table, params)
            if count:
                found[table] = max(count, found.get(table, 0))
        return found

    def clean(self) -> dict[str, int]:
        """시험 데이터를 지우고 남은 것을 돌려준다. 끝나 가던 요청이 뒤늦게 쓴 행이 있을 수 있어 몇 번 더 본다."""
        # neq는 이름이 NULL인 행을 놓친다. isdistinct는 NULL도 다른 이름으로 본다.
        foreign = self.count("profiles", {"user_id": _ALL_USERS, "display_name": f"isdistinct.{DISPLAY_NAME}"})
        if foreign:
            # 이 도구가 만들지 않은 행이면 지우지 않는다.
            raise ToolError("시험용 ID를 다른 이름의 사용자가 쓰고 있다. 지우지 않았다")
        for attempt in range(3):
            if attempt:
                time.sleep(1)
            for table, params in DELETES:
                self.request("DELETE", table, params, headers={"Prefer": "return=minimal"})
            left = self.leftovers()
            if not left:
                break
        return left

    def add_users(self) -> None:
        rows = [{"user_id": user, "role": "member", "is_active": True, "display_name": DISPLAY_NAME} for user in USERS]
        self.request("POST", "profiles", {}, json=rows, headers={"Prefer": "return=minimal"})


# ---------------------------------------------------------------------------
# 동시성 계약
# ---------------------------------------------------------------------------


@dataclass
class Contract:
    """계약의 한 단계. 겹침이 부족한 단계가 다른 단계에 가려지지 않게 단계마다 하나씩 만들어 따로 판정한다."""

    name: str
    planned: int  # 하기로 한 회차. 중간에 멈춰 다 채우지 못하면 판정하지 않는다
    rounds: int = 0
    raced: int = 0  # 요청이 모두 겹친 회차
    broken: list[str] = field(default_factory=list)

    @property
    def verdict(self) -> str:
        if self.broken:
            return "실패"
        if not self.rounds or self.rounds < self.planned or self.raced < self.rounds * MIN_RACED_SHARE:
            return "판정 못 함"
        return "통과"

    def add(self, problem: str | None, raced: bool) -> None:
        self.rounds += 1
        self.raced += raced
        if problem:
            self.broken.append(problem)


def race(calls: Sequence[Callable[[], str]]) -> tuple[Counter, bool]:
    """동시에 부르고 결과를 센다. 두 번째 값은 모든 요청이 한순간에 함께 진행 중이었는지다.

    클라이언트에서 잰 시간이라, 겹쳤다고 해서 DB 안에서도 꼭 부딪쳤다는 뜻은 아니다.
    """
    gate = threading.Barrier(len(calls))

    def run(call):
        gate.wait(timeout=30)
        started = time.perf_counter()
        try:
            outcome = call()
        except Refused:
            raise
        except Exception as error:  # noqa: BLE001 - 어떤 오류든 계약 위반으로 센다. 내용은 남기지 않는다.
            outcome = f"error:{type(error).__name__}"
        return outcome, started, time.perf_counter()

    with ThreadPoolExecutor(len(calls)) as pool:
        results = list(pool.map(run, calls))
    raced = max(started for _, started, _ in results) < min(ended for _, _, ended in results)
    return Counter(outcome for outcome, _, _ in results), raced


def _mismatch(what: str, got, expected) -> str | None:
    if got == expected:
        return None
    shown = dict(sorted(got.items())) if isinstance(got, Counter) else got
    return f"{what}: {shown}"


def check_reservations(db: Database, rounds: int) -> list[Contract]:
    """동시에 예약해도 합계가 한도를 넘지 않는다. 한도는 시험 사용자 한 명의 몫으로 건다."""
    result, user = Contract("AI 비용 예약", rounds), USERS[0]
    store = SupabaseLedgerStore(db.client)
    share = STEP_USD * RESERVE_SLOTS / FAKE_DAILY_USD
    for _ in _rounds(rounds):
        prefix = f"{user}:meg371:{uuid.uuid4()}"

        def reserve(number: int) -> str:
            rows = db.client.rpc("ai_reserve", {
                "p_user_id": user, "p_kind": "explain", "p_idempotency_key": f"{prefix}:{number}", "p_attempt_no": 1,
                "p_reserved_usd": str(STEP_USD), "p_daily_budget_usd": str(FAKE_DAILY_USD),
                "p_monthly_budget_usd": str(FAKE_MONTHLY_USD), "p_user_daily_share": format(share, "f"),
                "p_user_daily_count_limit": None,
            })
            return rows[0]["outcome"]

        outcomes, raced = race([lambda number=number: reserve(number) for number in range(RACERS)])
        rows = db.rows("ai_usage_ledger", {"idempotency_key": f"like.{prefix}*", "select": "id"})
        # 다음 회차의 합계에 들어가지 않게 푼다.
        for row in rows:
            store.settle(row["id"], "released")
        expected = Counter(reserved=RESERVE_SLOTS, limit_reached=RACERS - RESERVE_SLOTS)
        result.add(_mismatch("응답", outcomes, expected) or _mismatch("원장 행", len(rows), RESERVE_SLOTS), raced)
    return [result]


def check_quiz_claims(db: Database, rounds: int) -> list[Contract]:
    """같은 날 세트를 하나만 만든다. 처음 만들 때와, 실패한 세트를 다시 만들 때를 따로 본다."""
    steps, user = {1: Contract("퀴즈 세트 처음 만들기", rounds), 2: Contract("퀴즈 세트 다시 만들기", rounds * HARD_STEP_FACTOR)}, USERS[1]
    store = SupabaseLedgerStore(db.client)
    expected = Counter(claimed=1, generating=RACERS - 1)
    for number in _rounds(rounds * HARD_STEP_FACTOR):
        day = date(2000, 1, 1) + timedelta(days=number)  # 실제 세트와 겹치지 않는 옛 날짜
        own = {"user_id": f"eq.{user}", "quiz_date": f"eq.{day}"}

        def claim() -> str:
            return store.claim_quiz_set(user_id=user, quiz_date=str(day), source_date=str(day - timedelta(days=1)),
                                        reserved_usd=STEP_USD, budget=BUDGET).outcome

        for attempt, step in steps.items():
            if attempt == 1 and number >= rounds:
                # 남은 회차는 다시 만들기만 본다. 겨루지 않고 한 번에 만들어 실패로 바꾼다.
                claim()
                db.request("PATCH", "quiz_sets", own, json={"status": "failed", "lease_expires_at": None})
                continue
            outcomes, raced = race([claim] * RACERS)
            sets =db.rows("quiz_sets", {**own, "select": "id,attempt"})
            ledger = sum(db.count("ai_usage_ledger", {"idempotency_key": f"eq.{user}:quiz:{row['id']}:{n}:1"})
                         for row in sets for n in range(1, attempt + 1))
            step.add(_mismatch("응답", outcomes, expected)
                     or _mismatch("세트의 시도 번호", [row["attempt"] for row in sets], [attempt])
                     or _mismatch("원장 행", ledger, attempt), raced)
            db.request("PATCH", "quiz_sets", own, json={"status": "failed", "lease_expires_at": None})
    return list(steps.values())


def _claim_payload(user: str, conversation: str, key: str) -> dict:
    return {"p_user_id": user, "p_conversation_id": conversation, "p_idempotency_key": key, "p_question_kind": "free",
            "p_question_text": "시험 질문", "p_lease_seconds": 120, "p_preset": None, "p_from_turn_id": None,
            "p_reply": None, "p_retry_of_turn_id": None}


def check_turn_claims(db: Database, rounds: int) -> list[Contract]:
    """같은 대화에 동시에 보내면 하나만 진행한다. 없는 대화는 MEG02가 본문의 code로 온다(첫 단계에 함께 적는다)."""
    different, user = Contract("대화 턴 선점(서로 다른 키)", rounds), USERS[2]
    same = Contract("대화 턴 선점(같은 키)", rounds * HARD_STEP_FACTOR)
    for number in _rounds(rounds * HARD_STEP_FACTOR):
        for step, same_key, loser in ((different, False, "in_progress"), (same, True, "existing")):
            if not same_key and number >= rounds:
                continue
            conversation = db.client.create_agent_conversation({"user_id": user, "origin": "none", "topic_label": ""})["id"]
            keys = [str(uuid.uuid4())] * RACERS if same_key else [str(uuid.uuid4()) for _ in range(RACERS)]
            outcomes, raced = race([
                lambda key=key: (db.client.claim_agent_turn(_claim_payload(user, conversation, key)) or {}).get("outcome", "없음")
                for key in keys
            ])
            turns = db.count("ai_turns", {"user_id": f"eq.{user}", "conversation_id": f"eq.{conversation}"})
            step.add(_mismatch("응답", outcomes, Counter({"claimed": 1, loser: RACERS - 1}))
                     or _mismatch("턴 행", turns, 1), raced)
    payload = _claim_payload(user, str(uuid.uuid4()), str(uuid.uuid4()))
    response = db.http.post(f"{db._settings.url}/rpc/agent_claim_turn", json=payload,
                            headers={"Authorization": f"Bearer {db._settings.jwt}"})
    code = response.json().get("code") if response.status_code == 400 else response.status_code
    if problem := _mismatch("없는 대화의 오류 코드", code, "MEG02"):
        different.broken.append(problem)
    return [different, same]


def check_rate_limit(db: Database, rounds: int) -> list[Contract]:
    """동시에 보낸 수와 센 수가 같다."""
    result, store, limit = Contract("속도 제한", rounds), SupabaseCounterStore(db.client), 5
    for _ in _rounds(rounds):
        key = f"check{KEY_MARK}{uuid.uuid4()}"
        outcomes, raced = race([lambda: "허용" if store.hit(key, limit, 86400).allowed else "거절"] * RACERS)
        hits = sum(row["hits"] for row in db.rows("rate_limit_counters", {"key": f"eq.{key}", "select": "hits"}))
        result.add(_mismatch("응답", outcomes, Counter({"허용": limit, "거절": RACERS - limit}))
                   or _mismatch("센 수", hits, RACERS), raced)
    return [result]


async def check_turns_over_http(db: Database, app_: "TestApp", rounds: int = 3) -> list[Contract]:
    """FastAPI의 질문 API로 같은 대화에 동시에 보낸다. 하나만 200이고 나머지는 409다."""
    from app.agent_retrieval import FixedRetriever, get_retriever

    result = Contract("대화 턴 선점(API)", rounds)
    # 이긴 요청이 끝나기 전에 나머지가 모두 도착하도록 검색에서 기다린다. 근거가 없으므로 AI 단계까지 가지 않는다.
    app_.app.dependency_overrides[get_retriever] = lambda: FixedRetriever((), on_retrieve=lambda: time.sleep(2))
    try:
        for number in _rounds(rounds):
            user = 10 + number
            created = await app_.call(user, "POST", "/api/ai/conversations", json={"origin": "none"})
            if created.status_code != 201:
                raise ToolError(f"대화를 만들지 못했다({created.status_code}). 503이면 MAINTENANCE_MODE와 CS_AGENT_DISABLED를 본다")
            conversation = created.json()["conversation_id"]
            started = time.perf_counter()

            async def ask() -> tuple[int, float, float]:
                sent = time.perf_counter()
                response = await app_.ask(user, conversation, "시험 질문")
                return response.status_code, sent - started, time.perf_counter() - started

            answers = await asyncio.gather(*(ask() for _ in range(RACERS)))
            turns = await asyncio.to_thread(
                db.count, "ai_turns", {"user_id": f"eq.{USERS[user]}", "conversation_id": f"eq.{conversation}"})
            raced = max(sent for _, sent, _ in answers) < min(ended for _, _, ended in answers)
            result.add(_mismatch("응답", Counter(status for status, _, _ in answers), Counter({200: 1, 409: RACERS - 1}))
                       or _mismatch("턴 행", turns, 1), raced)
    finally:
        app_.app.dependency_overrides.pop(get_retriever, None)
    return [result]


# ---------------------------------------------------------------------------
# 앱을 프로세스 안에서 부르기, 가짜 AI
# ---------------------------------------------------------------------------


class FakeModel:
    """Bedrock Converse와 질문 임베딩을 흉내 낸다. 네트워크를 쓰지 않는다."""

    def __init__(self, seconds: float = 0.5):
        self.answers = self.embeddings = 0
        self._seconds, self._lock = seconds, threading.Lock()

    def converse(self, **_kwargs):
        with self._lock:
            self.answers += 1
        time.sleep(self._seconds)
        text = json.dumps({"state": "answered", "suggestions": ["시험 추천 질문"],
                           "sections": [{"heading": "시험 답변", "body": "시험용 가짜 답변입니다 [1]."}]}, ensure_ascii=False)
        return {"stopReason": "end_turn", "output": {"message": {"content": [{"text": text}]}},
                "usage": {"inputTokens": 200, "outputTokens": 60}}

    def invoke_model(self, **_kwargs):
        import io

        from app.agent_hybrid_search import DIMENSIONS

        with self._lock:
            self.embeddings += 1
        return {"body": io.BytesIO(json.dumps({"embedding": [1.0] + [0.0] * (DIMENSIONS - 1)}).encode())}


class AiGuard:
    """실제 Bedrock 호출을 막고 센다. boto3로 만든 모든 클라이언트가 지나는 곳에 건다."""

    def __init__(self):
        self.calls = 0

    def install(self) -> Callable[[], None]:
        from botocore.client import BaseClient

        original = BaseClient._make_api_call

        def guarded(client, operation, kwargs):
            if client.meta.service_model.service_name.startswith("bedrock"):
                self.calls += 1
                raise ToolError("실제 AI 호출을 막았다")
            return original(client, operation, kwargs)

        BaseClient._make_api_call = guarded
        return lambda: setattr(BaseClient, "_make_api_call", original)


class TestApp:
    """앱을 포트 없이 프로세스 안에서 부른다. 로그인만 시험 사용자로 바꾸고 나머지는 앱 코드 그대로다."""

    __test__ = False  # pytest가 시험 클래스로 모으지 않게 한다

    def __init__(self, db: Database, fake: FakeModel):
        # 원장에 실제 단가로 적지 않게 한다. 이 프로세스의 환경변수만 바뀐다.
        os.environ.update({
            "AI_DAILY_BUDGET_USD": str(FAKE_DAILY_USD), "AI_MONTHLY_BUDGET_USD": str(FAKE_MONTHLY_USD),
            "AI_INPUT_USD_PER_MTOK": str(STEP_USD), "AI_OUTPUT_USD_PER_MTOK": str(STEP_USD),
        })
        from fastapi import Request

        from app import agent_hybrid_search
        from app.ai_explain import AiRuntime, get_ai_runtime
        from app.auth import SessionUser, get_session_user
        from app.main import app
        from app.rate_limit import RateLimiter, get_rate_limiter
        from app.supabase import get_supabase

        logging.getLogger("app").setLevel(logging.ERROR)  # 요청마다 남는 접근 로그를 끈다
        store = SupabaseLedgerStore(db.client)
        limiter = RateLimiter(SupabaseCounterStore(db.client), lambda subject: f"{KEY_MARK.strip(':')}:{subject}")

        def session(request: Request) -> SessionUser:
            # 앱처럼 요청마다 profiles를 읽는다. Cognito 확인만 빠진다.
            user = USERS[int(request.headers["x-rehearsal-user"])]
            profile = db.client.get_profile(user)
            if profile is None:
                raise ToolError("시험 사용자가 없다")
            return SessionUser(user_id=user, role=profile.role, display_name=profile.display_name)

        # 의미 검색을 켠 환경에서는 임베딩만 가짜로 바꾼다. 벡터 조회는 같은 클러스터를 쓰므로 그대로 보낸다.
        real_client = agent_hybrid_search._boto_client
        agent_hybrid_search._boto_client = lambda service, *args: (
            fake if service == "bedrock-runtime" else real_client(service, *args))
        app.dependency_overrides.update({
            get_supabase: lambda: db.client,
            get_session_user: session,
            get_rate_limiter: lambda: limiter,
            get_ai_runtime: lambda: AiRuntime(store=store, client_factory=lambda *_a, **_k: fake, sleep=lambda _s: None),
        })
        self.app = app
        origin = os.environ.get("ALLOWED_ORIGINS", "").split(",")[0].strip()
        self._http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
                                       base_url="http://rehearsal", headers={"Origin": origin}, timeout=60)

    async def call(self, user: int, method: str, path: str, **kwargs) -> httpx.Response:
        # 사용자마다 다른 문서용 IP(RFC 5737)를 준다. 앱은 stg에서 이 헤더의 마지막 값으로 IP 제한을 센다.
        headers = {"X-Rehearsal-User": str(user), "X-Forwarded-For": f"198.51.100.{user + 1}", **kwargs.pop("headers", {})}
        return await self._http.request(method, path, headers=headers, **kwargs)

    async def ask(self, user: int, conversation: str, text: str) -> httpx.Response:
        return await self.call(user, "POST", f"/api/ai/conversations/{conversation}/turns",
                               json={"question": {"kind": "free", "text": text}},
                               headers={"Idempotency-Key": str(uuid.uuid4()), "Accept": "application/json"})

    async def close(self) -> None:
        await self._http.aclose()


# ---------------------------------------------------------------------------
# 부하
# ---------------------------------------------------------------------------

# 동작과 그 동작이 보내는 요청 수. 새 용어나 AI 설명을 만드는 화면은 뺐다. 모두에게 보이는 행이 생기기 때문이다.
COSTS = {"notes": 1, "note": 1, "term": 1, "view": 1, "favorite": 1, "talk": 1, "ask": 2}
# 임시 비율이다. 운영 로그에서 센 값이 있으면 --mix로 바꾼다.
DEFAULT_MIX = {"notes": 25, "note": 40, "term": 20, "view": 8, "favorite": 2, "talk": 3, "ask": 2}


def parse_mix(text: str) -> dict[str, int]:
    mix = {}
    for part in text.split(","):
        name, _, weight = part.strip().partition("=")
        if name not in COSTS or not weight.isdigit() or name in mix:
            raise argparse.ArgumentTypeError(f"동작은 {', '.join(COSTS)}이고 `이름=정수`로 적는다")
        mix[name] = int(weight)
    if not sum(mix.values()):
        raise argparse.ArgumentTypeError("비율의 합이 0이다")
    return mix


def plan_load(requests: int, mix: Mapping[str, int]) -> list[str]:
    """보낼 동작의 순서. 요청 수의 합이 requests를 넘지 않는다. 같은 인자면 순서도 같다."""
    names = [name for name, weight in mix.items() if weight]
    pick = random.Random(371)
    plan, left = [], requests
    while left >= min(COSTS[name] for name in names):
        name = pick.choices(names, [mix[name] for name in names])[0]
        if COSTS[name] <= left:
            plan.append(name)
            left -= COSTS[name]
    return plan


def assign_users(plan: Sequence[str]) -> list[int]:
    """동작마다 사용자(USERS의 순번)를 정한다. 질문은 사용자별 하루 상한이 있어 질문끼리 따로 돌려 가며 고르게 나눈다."""
    asked, users = 0, []
    for number, name in enumerate(plan):
        users.append((asked if name == "ask" else number) % len(USERS))
        asked += name == "ask"
    return users


def most_questions_per_user(plan: Sequence[str]) -> int:
    return max(Counter(user for name, user in zip(plan, assign_users(plan), strict=True) if name == "ask").values(), default=0)


@dataclass
class LoadReport:
    statuses: Counter = field(default_factory=Counter)
    times: dict[str, list[float]] = field(default_factory=dict)
    sent: int = 0
    peak: int = 0
    unfinished: int = 0  # 응답은 200인데 답이 끝나지 않은 질문. 앱은 실패한 질문도 200으로 답한다
    stopped: str | None = None

    @property
    def server_errors(self) -> int:
        return sum(count for status, count in self.statuses.items() if status >= 500) + self.unfinished

    @property
    def failed(self) -> int:
        return sum(count for status, count in self.statuses.items() if status >= 400) + self.unfinished


class Load:
    def __init__(self, app_: TestApp, notes: Sequence[tuple[int, str]], terms: Sequence[int]):
        self._app, self._notes, self._terms = app_, notes, terms
        self._talks: dict[int, str] = {}
        self.report = LoadReport()
        self._active = 0

    async def _send(self, name: str, user: int, method: str, path: str, **kwargs) -> httpx.Response:
        self.report.sent += 1
        started = time.perf_counter()
        response = await self._app.call(user, method, path, **kwargs)
        self.report.times.setdefault(name, []).append(time.perf_counter() - started)
        self.report.statuses[response.status_code] += 1
        return response

    async def _act(self, name: str, number: int, user: int) -> None:
        term = self._terms[number % len(self._terms)]
        note, title = self._notes[number % len(self._notes)]
        if name == "notes":
            await self._send(name, user, "GET", "/api/notes")
        elif name == "note":
            await self._send(name, user, "GET", f"/api/notes/{note}")
        elif name == "term":
            await self._send(name, user, "GET", f"/api/glossary/{term}")
        elif name == "view":
            await self._send(name, user, "POST", "/api/term-views", json={"term_id": term})
        elif name == "favorite":
            await self._send(name, user, "PUT", f"/api/favorites/{term}", json={"favorited": number % 2 == 0})
        elif name == "talk" and self._talks:
            owner, conversation = list(self._talks.items())[number % len(self._talks)]
            await self._send(name, owner, "GET", f"/api/ai/conversations/{conversation}")
        elif name == "talk":  # 아직 만든 대화가 없다
            await self._send("notes", user, "GET", "/api/notes")
        else:
            created = await self._send("ask(대화)", user, "POST", "/api/ai/conversations", json={"origin": "none"})
            if created.status_code != 201:
                return
            conversation = created.json()["conversation_id"]
            # 노트 제목으로 물어 앱이 근거를 찾고 모델(가짜)까지 부르게 한다.
            answer = await self._send("ask(질문)", user, "POST", f"/api/ai/conversations/{conversation}/turns",
                                      json={"question": {"kind": "free", "text": f"{title[:100]} 설명해 줘"}},
                                      headers={"Idempotency-Key": str(uuid.uuid4()), "Accept": "application/json"})
            if answer.status_code == 200 and answer.json().get("status") != "completed":
                self.report.unfinished += 1
            self._talks[user] = conversation

    async def run(self, plan: Sequence[str], seconds: float, concurrency: int) -> LoadReport:
        """plan을 seconds에 고르게 나눠 보낸다. 시간이 끝나거나 중지 신호가 오면 새 요청을 시작하지 않는다.

        이미 보낸 요청은 끝날 때까지 기다린다. 앱의 작업 스레드는 취소되지 않아, 먼저 정리하면 뒤늦게 쓴 행이 남는다.
        """
        slots, started = asyncio.Semaphore(concurrency), time.monotonic()
        failures: list[BaseException] = []
        users = assign_users(plan)

        async def one(name: str, number: int) -> None:
            self._active += 1
            self.report.peak = max(self.report.peak, self._active)
            try:
                await self._act(name, number, users[number])
            except Exception as error:  # noqa: BLE001 - 종류만 남기고 멈춘다
                failures.append(error)
            finally:
                self._active -= 1
                slots.release()

        async with asyncio.TaskGroup() as group:
            for number, name in enumerate(plan):
                await _wait_until(started + seconds * number / len(plan))
                try:
                    await asyncio.wait_for(slots.acquire(), max(0.001, started + seconds - time.monotonic()))
                except TimeoutError:
                    self.report.stopped = f"시간 상한 {seconds:g}초에 닿았다"
                    break
                if STOPPING.is_set():
                    self.report.stopped = "중지 신호를 받았다"
                    break
                if failures or self.report.server_errors >= MAX_SERVER_ERRORS:
                    self.report.stopped = (f"요청을 보내지 못했다({type(failures[0]).__name__})" if failures
                                           else f"서버 오류나 끝나지 않은 답이 {MAX_SERVER_ERRORS}번 나왔다")
                    break
                group.create_task(one(name, number))
        if failures and not self.report.stopped:
            self.report.stopped = f"요청을 보내지 못했다({type(failures[0]).__name__})"
        return self.report


def _percentile(values: Sequence[float], share: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * share))]


# ---------------------------------------------------------------------------
# 명령
# ---------------------------------------------------------------------------


def serve_health(port: int) -> ThreadingHTTPServer | None:
    """태스크 정의의 상태 확인에 답한다. 답이 없으면 nginx 컨테이너가 backend를 기다리다 태스크가 멈출 수 있다."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - 표준 라이브러리의 이름
            self.send_response(200 if self.path == "/api/health" else 503)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *_args):
            pass

    if not port:
        return None
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    except OSError:
        raise Refused(f"127.0.0.1:{port}을 이미 쓰고 있다. 앱이 도는 컨테이너에서는 실행하지 않는다") from None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _say(text: str) -> None:
    print(text, flush=True)


def _now() -> str:
    return datetime.now(UTC).astimezone(KST).strftime("%Y-%m-%d %H:%M:%S KST")


def _print_leftovers(left: Mapping[str, int]) -> None:
    if left:
        _say("남은 시험 데이터: " + ", ".join(f"{table} {count}행" for table, count in left.items()))
    else:
        _say("남은 시험 데이터: 없음")


def open_database() -> Database:
    from app.config import db_rest_settings

    return Database(db_rest_settings(), SupabaseClient.from_env())


async def run_check(db: Database, rounds: int) -> bool:
    fake = FakeModel()
    app_ = TestApp(db, fake)
    verdicts = []

    def report(contracts: Sequence[Contract]) -> None:
        # 뒤의 시험이 실패해도 앞의 결과가 남게 끝나는 대로 출력한다.
        for item in contracts:
            verdicts.append(item.verdict)
            short = f" (계획한 {item.planned}회를 채우지 못함)" if item.rounds < item.planned else ""
            _say(f"[{item.verdict}] {item.name}: {item.rounds}회 중 어긋남 {len(item.broken)}회, 요청 {RACERS}개가 모두 겹침 {item.raced}회{short}")
            for problem, count in Counter(item.broken).most_common(3):
                _say(f"    {problem} ({count}회)")

    try:
        for check in (check_reservations, check_quiz_claims, check_turn_claims, check_rate_limit):
            if not STOPPING.is_set():
                report(await asyncio.to_thread(check, db, rounds))
        if not STOPPING.is_set():
            report(await check_turns_over_http(db, app_))
    finally:
        await app_.close()
    _say("이 시험은 DB 잠금을 쥐지 않고 반복한다. 드물게 일어나는 위반은 놓칠 수 있다.")
    return not STOPPING.is_set() and all(verdict == "통과" for verdict in verdicts)


async def run_load(db: Database, plan: Sequence[str], seconds: int, concurrency: int) -> bool:
    fake = FakeModel()
    app_ = TestApp(db, fake)
    try:
        first = await app_.call(0, "GET", "/api/notes")
        if first.status_code != 200:
            raise ToolError(f"첫 요청이 {first.status_code}이다. 부하를 시작하지 않았다")
        notes = [(row["id"], row["title"]) for row in first.json()["notes"]]
        terms = [row["id"] for row in await asyncio.to_thread(db.client.list_glossary_terms)]
        if not notes or not terms:
            raise ToolError("공개 노트나 사전 용어가 없다. 부하를 시작하지 않았다")
        _say(f"부하 시작: {_now()}")
        started = time.monotonic()
        report = await Load(app_, notes, terms).run(plan, seconds, concurrency)
        elapsed = time.monotonic() - started
    finally:
        await app_.close()
    _say(f"부하 끝: {_now()} ({elapsed:.0f}초, 분당 {report.sent / max(elapsed, 1) * 60:.0f}개)")
    _say(f"보낸 요청 {report.sent}개, 동시에 진행한 동작 최대 {report.peak}개")
    _say("응답 코드: " + ", ".join(f"{status} {count}개" for status, count in sorted(report.statuses.items())))
    for name, values in sorted(report.times.items()):
        _say(f"    {name}: {len(values)}개, 중앙값 {_percentile(values, 0.5) * 1000:.0f}ms, 95% {_percentile(values, 0.95) * 1000:.0f}ms")
    _say(f"가짜 AI 응답: 답변 {fake.answers}회, 임베딩 {fake.embeddings}회")
    if report.stopped:
        _say(f"중간에 멈춤: {report.stopped}")
    if report.unfinished:
        _say(f"답을 끝내지 못한 질문 {report.unfinished}개. 응답 코드는 200이지만 실패로 센다")
    if report.failed:
        _say(f"실패한 요청이 {report.failed}개 있다. 429는 앱의 속도 제한이나 AI 횟수 제한이다")
    return not report.failed and not report.stopped


def build_parser() -> argparse.ArgumentParser:
    def between(low: int, high: int):
        def parse(text: str) -> int:
            if not text.isdigit() or not low <= int(text) <= high:
                raise argparse.ArgumentTypeError(f"{low}~{high} 사이의 정수여야 한다")
            return int(text)

        return parse

    parser = argparse.ArgumentParser(prog="scripts.stg_rehearsal", description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="남은 시험 데이터를 센다(읽기만)")
    check = commands.add_parser("check", help="동시성 계약 네 가지를 시험한다")
    load = commands.add_parser("load", help="가짜 AI 응답으로 부하를 준다")
    clean = commands.add_parser("clean", help="시험 데이터를 지운다")
    for command in (check, load, clean):
        command.add_argument("--run", action="store_true", help="실제로 실행한다. 없으면 할 일만 보여 준다")
    for command in (check, load):
        command.add_argument("--health-port", type=between(0, 65535), default=8000, help="상태 확인에 답할 포트. 0이면 열지 않는다")
    check.add_argument("--rounds", type=between(1, MAX_ROUNDS), default=DEFAULT_ROUNDS)
    load.add_argument("--requests", type=between(1, MAX_REQUESTS), default=300)
    load.add_argument("--concurrency", type=between(1, MAX_CONCURRENCY), default=5)
    load.add_argument("--seconds", type=between(1, MAX_SECONDS), default=120)
    load.add_argument("--mix", type=parse_mix, default=DEFAULT_MIX, help="예: notes=25,note=40,term=20,ask=2")
    return parser


def _describe(args: argparse.Namespace, plan: Sequence[str]) -> None:
    if args.command == "check":
        _say(f"할 일: 계약마다 요청 {RACERS}개를 동시에 보내기를 {args.rounds}번(퀴즈 다시 만들기와 같은 키의 대화 턴은 {args.rounds * HARD_STEP_FACTOR}번) 반복하고, 시험 데이터를 지운다")
    elif args.command == "load":
        _say(f"할 일: 요청 {sum(COSTS[name] for name in plan)}개를 {args.seconds}초에 나눠 최대 {args.concurrency}개씩 보내고, 시험 데이터를 지운다")
        _say("동작: " + ", ".join(f"{name} {count}번" for name, count in Counter(plan).items()))
    else:
        _say("할 일: 시험 사용자와 그 기록, 시험용 속도 제한 기록을 지운다")


def execute(args: argparse.Namespace, plan: Sequence[str]) -> int:
    db = open_database()
    left = db.leftovers()
    if args.command == "status":
        _print_leftovers(left)
        return 0
    if args.command == "clean":
        left = db.clean()
        if STOPPING.is_set():
            _say("중지 신호를 받았지만 정리는 끝까지 했다")
        _print_leftovers(left)
        return 1 if left else 0
    if STOPPING.is_set():
        raise Refused("시작하기 전에 중지 신호를 받았다")
    if left:
        _print_leftovers(left)
        raise Refused("앞 실행이 남긴 것이 있거나 다른 실행이 돌고 있다. 도는 것이 없으면 clean --run을 먼저 한다")

    server, guard = serve_health(args.health_port), AiGuard()
    remove_guard = guard.install()
    passed = added = False
    try:
        db.add_users()
        added = True
        work = run_check(db, args.rounds) if args.command == "check" else run_load(db, plan, args.seconds, args.concurrency)
        passed = asyncio.run(work)
    except (ToolError, Refused) as error:
        _say(f"실패: {error}")
    except BaseException as error:  # noqa: BLE001 - 무엇이 나도 정리하고 결과를 남긴다
        _say(f"실패: {_describe_error(error)}")
    remove_guard()
    if server:
        server.shutdown()
    if STOPPING.is_set():
        _say("멈추라는 신호를 받았다. 정리하고 끝낸다")
    _say(f"막은 실제 AI 호출: {guard.calls}회")
    if added:
        # 신호 처리기는 표시만 켜므로 정리하는 동안 신호가 와도 끊기지 않는다.
        try:
            left = db.clean()
            _print_leftovers(left)
        except Exception as error:  # noqa: BLE001
            left = {"확인 못 함": 1}
            _say(f"시험 데이터를 지우지 못했다: {error if isinstance(error, ToolError) else _describe_error(error)}")
        if left:
            _say("clean --run으로 다시 지운다")
    else:
        # 거의 동시에 시작한 다른 실행의 데이터일 수 있다.
        _say("시험 사용자를 추가하지 못해 아무것도 지우지 않았다. status로 확인하고, 다른 실행이 없을 때만 clean --run을 한다")
    passed = passed and added and not guard.calls and not left
    _say("결과: 통과" if passed else "결과: 실패")
    return 0 if passed else 1


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if problems := environment_problems(os.environ):
            raise Refused("stg로 확인되지 않는다. " + "; ".join(problems))
        plan = plan_load(args.requests, args.mix) if args.command == "load" else []
        if most_questions_per_user(plan) > AGENT_DAILY_TURNS:
            raise Refused(f"질문이 사용자별 하루 상한({AGENT_DAILY_TURNS}번)을 넘는다. --requests나 ask 비율을 줄인다")
        if args.command == "load" and os.environ.get("IMAGE_STORAGE", "").strip() != "s3":
            # Supabase 이미지 주소는 POST로 서명해 쓰기 검사에 막힌다. 이미지가 있는 노트가 모두 500이 된다.
            raise Refused("IMAGE_STORAGE가 s3가 아니다. load는 이미지를 S3로 옮긴 stg에서만 한다")
        if args.command != "status":
            _describe(args, plan)
            if not args.run:
                _say("미리 보기다. 요청을 보내지 않았다. 실행하려면 --run을 더한다")
                return 0
        for name in (signal.SIGTERM, signal.SIGINT):
            signal.signal(name, _on_signal)
        return execute(args, plan)
    except Refused as error:
        _say(f"실행하지 않음: {error}")
        return 2
    except ToolError as error:
        _say(f"실패: {error}")
        return 1
    except Exception as error:  # noqa: BLE001 - traceback에는 값이 섞일 수 있다
        _say(f"실패: {_describe_error(error)}")
        return 1


if __name__ == "__main__":
    sys.exit(main())

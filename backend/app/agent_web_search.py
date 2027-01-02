"""CS Agent 웹 검색 한 번 (MEG-389, 웹 근거 답변 API spec v0.3 2.2·2.4·6·8절, 기술 검토 v0.2).

턴 하나에 많아야 한 번 도쿄의 AgentCore InvokeWebSearch를 부른다. 순서와 맡는 곳은 이렇다.

1. plan_search: 플래그·질문 종류·길이로 검색할지 정한다. 외부로 나가는 글은 여기서 만든 query뿐이다.
2. start_search(턴 스레드): ai_web_reserve로 1회를 예약하고, 예약했을 때만 검색 스레드를 시작한다. 예약한 뒤에는 실패해도
   1회로 센다.
3. 검색 스레드는 AWS만 부르고 DB를 쓰지 않는다. 시작한 때부터 5초가 지나면 결과를 버린다. SDK 재시도는 끈다.
4. collect_search(턴 스레드): 남은 시간만 기다리고, 결과를 거르고, 검색 기록을 끝낸다. 기록은 턴 스레드만 쓰므로 늦게 온
   결과가 덮어쓰지 못한다.

검색의 문제로 턴을 실패시키지 않는다. 노트로 답을 이어 간다(spec 3.1절).
로그에는 턴 id·개수·오류 종류만 남긴다. 검색어·제목·주소·발췌는 남기지 않는다(spec 6.1절).
"""

import hashlib
import logging
import os
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import Future
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from urllib.parse import urlsplit

from app import session
from app.agent_hybrid_search import REASON_CONFIG_MISSING, REASON_INVALID_RESPONSE, REASON_TIMEOUT, _aws_code, _reason_for
from app.agent_retrieval import _ON_VALUES, Paragraph, wiki_enabled
from app.agent_web_filter import MAX_QUERY_CHARS, MAX_WEB_RESULTS, WebResult, filter_results, search_query
from app.bedrock import AUTH_TASK_ROLE, AiConfigError, BedrockSettings, ai_allowed_in_environment, task_role_credentials
from app.supabase import SupabaseClient, SupabaseConfigError, SupabaseUnavailable

logger = logging.getLogger("app.agent")

# 웹 검색 플래그. 값 규칙은 위키 플래그와 같다. 빈 값·잘못 쓴 값은 꺼짐이다.
WEB_SEARCH_ENV = "CS_AGENT_WEB_SEARCH_ENABLED"

# 아래 값은 환경변수로 두지 않는다. 바꾸려면 PR 검토를 거친다(spec 8절). 도쿄 사용은 PRD D14가 승인했다.
REGION = "ap-northeast-1"
WEB_SEARCH_ID = "web-search.v1"
MAX_RESULTS = 10
COUNTRY = "KR"
INCLUDE_DOMAINS = (
    "rfc-editor.org",
    "developer.mozilla.org",
    "kubernetes.io",
    "postgresql.org",
    "oauth.net",
    "docs.aws.amazon.com",
    "aws.amazon.com",
    "docs.oracle.com",
    "learn.microsoft.com",
    "dev.mysql.com",
    "w3.org",
    "whatwg.org",
    "cloudflare.com",
    "web.dev",
    "man7.org",
    "docs.python.org",
    "redis.io",
    "docs.docker.com",
    "nginx.org",
)
USER_DAILY_LIMIT = 10
MONTHLY_LIMIT = 3000
COST_USD = Decimal("0.007")

TOTAL_TIMEOUT_SECONDS = 5.0
CONNECT_TIMEOUT_SECONDS = 1.0
# 남은 시간이 이보다 짧으면 AWS를 부르지 않고 시간 초과로 끝낸다.
MIN_CALL_SECONDS = 0.05

SKIP_UNAVAILABLE = "unavailable"
SKIP_PRESET = "preset"
SKIP_TOO_LONG = "too_long"
SKIP_EMPTY_QUERY = "empty_query"
SKIP_DAILY_LIMIT = "daily_limit"
SKIP_MONTHLY_LIMIT = "monthly_limit"


def web_search_enabled() -> bool:
    """웹 검색 플래그가 켜졌는가. 요청마다 환경변수를 읽는다."""
    return os.environ.get(WEB_SEARCH_ENV, "").strip().lower() in _ON_VALUES


def _can_call_aws() -> bool:
    """이 배포가 검색을 부를 수 있는가. 권한은 앱의 태스크 역할에만 있다. AI를 부르면 안 되는 배포(PR 미리보기)도 부르지 않는다."""
    if not ai_allowed_in_environment():
        return False
    try:
        return BedrockSettings.from_env().auth_mode == AUTH_TASK_ROLE
    except AiConfigError:
        return False


def web_search_available() -> bool:
    """이 배포에서 웹 검색을 쓸 수 있는가. 위키 플래그가 켜져 있으면 쓰지 않는다(spec 2.2절 1번).

    부를 수 없는 배포도 unavailable이다. 예약한 뒤에 실패하면 쓰지도 못한 횟수가 줄기 때문이다.
    """
    return web_search_enabled() and not wiki_enabled() and _can_call_aws()


# --- 검색할지 정하기 (spec 2.2절 1~4번) ---


@dataclass(frozen=True)
class SearchPlan:
    """켠 질문 하나의 검색 계획. skip이 있으면 검색하지 않는다. 한도(5·6번)는 예약할 때 정해진다."""

    query: str = ""
    skip: str | None = None


def plan_search(*, origin: str, kind: str, question: str) -> SearchPlan:
    """question은 학습자의 질문 원문이다. 되묻기에 답한 턴이면 서버에 저장된 원래 질문을 넘긴다(spec 2.3절)."""
    if not web_search_available() or origin == "wiki":
        return SearchPlan(skip=SKIP_UNAVAILABLE)
    if kind == "preset":
        return SearchPlan(skip=SKIP_PRESET)
    if len(question) > MAX_QUERY_CHARS:
        return SearchPlan(skip=SKIP_TOO_LONG)
    query = search_query(question)
    return SearchPlan(query=query) if query else SearchPlan(skip=SKIP_EMPTY_QUERY)


# --- 외부 호출 (검색 스레드) ---


class WebSearchFailed(Exception):
    """검색을 쓸 수 없다. reason은 이유 코드, code는 AWS 오류 코드(없으면 빈 값)다. 검색어나 응답은 담지 않는다."""

    def __init__(self, reason: str, code: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.code = code


# (검색어, 마감 시각 time.monotonic 기준) → 검색 순위대로의 원본 결과. 쓸 수 없으면 WebSearchFailed.
WebSearch = Callable[[str, float], Sequence[Any]]


def _boto_client(credentials: Mapping[str, Any], remaining: float):
    """재시도 없는 도쿄 클라이언트. 시간 초과는 남은 시간 안으로 줄인다."""
    import boto3
    from botocore.config import Config

    config = Config(
        connect_timeout=min(CONNECT_TIMEOUT_SECONDS, remaining),
        read_timeout=remaining,
        # 첫 요청만 보낸다. 재시도하면 예약 1회로 두 번 검색할 수 있다.
        retries={"total_max_attempts": 1},
        # Bedrock API 키가 환경에 남아 있어도 태스크 역할로 서명한다(agent_hybrid_search._boto_client와 같다).
        signature_version="v4",
    )
    return boto3.session.Session().client(
        "bedrock-agentcore",
        region_name=REGION,
        aws_access_key_id=credentials["AccessKeyId"],
        aws_secret_access_key=credentials["SecretAccessKey"],
        aws_session_token=credentials["SessionToken"],
        config=config,
    )


def search_request(query: str) -> dict[str, Any]:
    return {
        "webSearchId": WEB_SEARCH_ID,
        "searchQuery": query,
        "maxResults": MAX_RESULTS,
        "filters": {"domainFilter": {"include": list(INCLUDE_DOMAINS)}},
        "userLocation": {"country": COUNTRY},
    }


def agentcore_web_search(query: str, deadline: float) -> Sequence[Any]:
    """AgentCore InvokeWebSearch를 한 번 부른다. 앱의 태스크 역할에만 권한이 있어 다른 인증 방식은 쓰지 않는다."""
    if not _can_call_aws():
        raise WebSearchFailed(REASON_CONFIG_MISSING)
    try:
        credentials = task_role_credentials()
        remaining = deadline - time.monotonic()
        if remaining < MIN_CALL_SECONDS:
            raise WebSearchFailed(REASON_TIMEOUT)
        response = _boto_client(credentials, remaining).invoke_web_search(**search_request(query))
    except WebSearchFailed:
        raise
    except Exception as error:  # noqa: BLE001 - 어떤 실패든 노트로 답한다. 메시지에는 검색어가 들어갈 수 있어 코드만 남긴다.
        code = _aws_code(error)
        raise WebSearchFailed(_reason_for(code), code) from None
    results = response.get("results") if isinstance(response, Mapping) else None
    if not isinstance(results, list):
        raise WebSearchFailed(REASON_INVALID_RESPONSE)
    return results


def get_web_search() -> WebSearch:
    """FastAPI 의존성. 시험은 dependency_overrides로 가짜를 넣는다."""
    return agentcore_web_search


# --- 턴 스레드 ---


class TurnNotRunning(Exception):
    """예약하기 전에 턴이 중단됐다. 검색하지 않고, 턴은 지금의 중단 처리로 끝난다."""


@dataclass(frozen=True)
class WebEvidence:
    """검색을 마친 결과. paragraphs는 모델에 주는 웹 발췌다(최대 MAX_WEB_RESULTS개)."""

    failed: bool = False
    skip: str | None = None
    paragraphs: Sequence[Paragraph] = ()

    def event(self) -> dict[str, Any]:
        """spec 3.3절 web 이벤트의 끝 상태."""
        if self.skip is not None:
            return {"status": "skipped", "reason": self.skip}
        if self.failed:
            return {"status": "failed"}
        return {
            "status": "done",
            "results": [{"title": p.title, "url": p.url, "site": site_name(p.url)} for p in self.paragraphs],
        }

    def turn_status(self, cited: bool) -> tuple[str, str | None]:
        """턴에 저장할 (web_status, web_reason). cited는 답이 웹 발췌를 하나라도 인용했는가다."""
        if self.skip is not None:
            return "skipped", self.skip
        if self.failed:
            return "failed", None
        return ("cited" if cited else "not_found"), None


@dataclass
class PendingSearch:
    turn_id: str
    deadline: float
    # (끝난 시각 time.monotonic, 원본 결과)
    future: "Future[tuple[float, Sequence[Any]]]" = field(default_factory=Future)


def site_name(url: str | None) -> str:
    """저장한 웹 주소의 호스트. filter_results를 통과한 주소라 앞부분의 모양이 정해져 있다."""
    return urlsplit(url or "").hostname or ""


def _web_paragraph(result: WebResult, retrieved_at: str) -> Paragraph:
    return Paragraph(
        source_kind="web",
        source_id="web:" + hashlib.sha256(result.url.encode("utf-8")).hexdigest(),
        revision=retrieved_at,
        title=result.title,
        text=result.text,
        url=result.url,
    )


def _now(fmt: str) -> str:
    return datetime.fromtimestamp(session.now(), UTC).strftime(fmt)


def start_search(
    plan: SearchPlan,
    *,
    user_id: str,
    turn_id: str,
    supabase: SupabaseClient,
    search: WebSearch,
    emit: Callable[[dict[str, Any]], None],
) -> PendingSearch | WebEvidence:
    """검색을 예약하고 시작한다. 검색하지 않으면 끝난 WebEvidence를 돌려준다. 중단된 턴이면 TurnNotRunning이다."""
    if plan.skip is not None:
        return WebEvidence(skip=plan.skip)
    try:
        outcome = supabase.reserve_web_search(user_id, turn_id, USER_DAILY_LIMIT, MONTHLY_LIMIT, COST_USD)
    except (SupabaseUnavailable, SupabaseConfigError) as error:
        # 예약을 확인하지 못했으면 보내지 않는다.
        logger.warning("stage=web turn_id=%s reserve_failed=%s", turn_id, type(error).__name__)
        return WebEvidence(failed=True)
    if outcome == "not_running":
        raise TurnNotRunning()
    if outcome in (SKIP_DAILY_LIMIT, SKIP_MONTHLY_LIMIT):
        return WebEvidence(skip=outcome)
    if outcome != "reserved":
        # exists: 이 턴은 이미 검색을 예약했다. 다시 보내지 않고 기록도 건드리지 않는다.
        logger.error("stage=web turn_id=%s reserve_outcome=%s", turn_id, outcome)
        return WebEvidence(failed=True)

    emit({"status": "searching"})
    pending = PendingSearch(turn_id, time.monotonic() + TOTAL_TIMEOUT_SECONDS)

    def work() -> None:
        try:
            results = search(plan.query, pending.deadline)
            pending.future.set_result((time.monotonic(), results))
        except BaseException as error:  # noqa: BLE001 - 턴 스레드에서 분류한다.
            pending.future.set_exception(error)

    try:
        # 공용 스레드 풀을 쓰지 않는다. 자리를 기다리는 시간이 5초에서 빠지기 때문이다(agent_hybrid_search._start와 같다).
        threading.Thread(target=work, name="agent-web-search", daemon=True).start()
    except RuntimeError as error:
        pending.future.set_exception(error)
    return pending


def collect_search(pending: PendingSearch, supabase: SupabaseClient, *, wait: bool = True) -> WebEvidence:
    """마감까지 남은 시간만 기다려 결과를 거르고 검색 기록을 끝낸다. wait가 False면(턴이 실패할 때) 기다리지 않는다."""
    status, received, kept, reason, code = "failed", None, None, "", ""
    paragraphs: list[Paragraph] = []
    try:
        remaining = max(pending.deadline - time.monotonic(), 0) if wait else 0
        finished, raw = pending.future.result(timeout=remaining)
        if finished > pending.deadline:
            # 노트 검색이 5초보다 오래 걸리는 동안 늦게 온 결과다.
            raise WebSearchFailed(REASON_TIMEOUT)
        results = filter_results(raw)
        retrieved_at = _now("%Y-%m-%dT%H:%M:%SZ")
        paragraphs = [_web_paragraph(result, retrieved_at) for result in results[:MAX_WEB_RESULTS]]
        received, kept = len(raw), len(results)
        status = "ok" if kept else "empty"
    except FutureTimeout:
        reason = REASON_TIMEOUT
    except WebSearchFailed as error:
        reason, code = error.reason, error.code
    except Exception as error:  # noqa: BLE001 - 검색의 문제로 턴을 실패시키지 않는다.
        reason = type(error).__name__
    logger.info(
        "stage=web turn_id=%s status=%s results=%s kept=%s reason=%s code=%s",
        pending.turn_id, status, received, kept, reason, code,
    )
    try:
        supabase.finish_web_search(pending.turn_id, status, received, kept, _now("%Y-%m-%dT%H:%M:%S.%fZ"))
    except (SupabaseUnavailable, SupabaseConfigError) as error:
        # 끝내지 못한 기록은 reserved로 남고 1회로 센다(spec 6.2절).
        logger.warning("stage=web turn_id=%s record_not_finished=%s", pending.turn_id, type(error).__name__)
    return WebEvidence(failed=status == "failed", paragraphs=paragraphs)

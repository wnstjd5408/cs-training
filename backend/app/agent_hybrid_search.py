"""CS Agent 노트 하이브리드 검색 (MEG-306 1단계, PRD v0.4 14·15절, Aurora 설계 v0.3 4.1절, 기술 검토 T7·T8·T10·8절).

노트 의미 검색 플래그(agent_retrieval.NOTE_HYBRID_ENV)를 켰을 때만 쓴다. retrieve 인터페이스(agent_retrieval)의 구현이고,
Paragraph 모양과 E27~E32 응답 모양은 바꾸지 않는다. 플래그가 꺼져 있으면 이 모듈은 불리지 않는다(note-keyword-v1 그대로).

한 턴의 흐름(설계 4.1절):
1. 질문 원문만 서울 Titan V2로 임베딩한다(question-only-v1). 대화 주제와 선택 문맥 원문은 의미 검색 질의에 넣지 않는다
   (선택 문장은 비공개 노트에서 고른 것일 수 있다, PRD AC-14). 키워드 검색은 지금처럼 주제·선택·직전 질문을 문맥으로 쓴다.
2. RDS Data API ExecuteStatement(질의 시크릿, SELECT만)로 가까운 문단 20개의 (note_id, chunk_index, text_hash, 점수)를
   받는다. 벡터는 TEXT로 넘겨 SQL에서 vector로 바꾼다. Aurora에는 원문이 없다.
3. 같은 때 Supabase의 지금 공개 노트로 문단을 다시 만들고 키워드 상위 20을 고른다.
4. 의미 후보는 (note_id, text_hash)가 지금 문단과 맞는 것만 남기고 버린 수를 센다. 모델에 보내는 원문은 언제나 지금 DB
   문단이다(PRD AC-6). 코사인 유사도 0.35 미만과 선택 문맥에 쓰인 문단도 뺀다.
5. 의미 후보와 키워드 후보를 RRF(k=60)로 합쳐 상위 5를 돌려준다.

대체 경로(PRD AC-8): 1~2가 3초 안에 끝나지 않거나 실패하면 키워드 결과만 쓴다. 턴은 실패하지 않는다. 그 턴의 version은
note-hybrid-v1:fallback이다. 검색기는 요청마다 새로 만들고(get_retriever) 파이프라인은 retrieve 다음에 version을 읽으므로,
version을 인스턴스 속성으로 두고 retrieve가 그 턴의 값을 써 넣는다(기술 검토 8절).

AWS 호출은 botocore 재시도 없이 한 번씩이다(연결 1초, 읽기 2초, 전체 3초, T10). 자격증명은 bedrock.py와 같은 경로로
받는다(oidc는 Vercel OIDC → STS, task_role은 실행 환경의 태스크 역할). PR 미리보기 배포는 AWS를 부르지 않는다
(bedrock.ai_allowed_in_environment). STS·Titan·Data API 호출 코드는 이 파일 안에 따로 둔다(동기화 작업과 나중에 합친다,
MEG-306 범위 결정 2026-12-09).

로그에는 단계·개수·버린 수·걸린 시간·오류 코드만 남긴다. 질문·문단 원문·벡터·ARN은 남기지 않는다.
"""

import hashlib
import json
import logging
import math
import os
import re
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import Future
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from typing import Any

from app.agent_note_search import (
    MAX_RESULTS,
    SOURCE_KIND,
    _Candidate,
    _candidates,
    rank_candidates,
    selections_by_note,
)
from app.agent_retrieval import Paragraph, RetrievalContext
from app.auth import SessionUser
from app.bedrock import (
    AUTH_API_KEY,
    AUTH_OIDC,
    AUTH_REJECTED_CODES,
    AUTH_TASK_ROLE,
    AiCallError,
    AiConfigError,
    BedrockSettings,
    ai_allowed_in_environment,
    task_role_credentials,
)
from app.supabase import SupabaseClient

logger = logging.getLogger("app.agent")

RETRIEVAL_VERSION = "note-hybrid-v1"
FALLBACK_VERSION = f"{RETRIEVAL_VERSION}:fallback"

# 임베딩 설정. 문단 임베딩(동기화 작업)·측정 도구(evals/note_retrieval.py)와 같아야 한다(설계 원칙 5, A1). 모델 ID는 IAM의
# nrag_embedding_model_id와도 같아야 해서 환경변수로 두지 않는다(infra/README.md "NRAG 앱·동기화 권한").
MODEL_ID = "amazon.titan-embed-text-v2:0"
DIMENSIONS = 1024
NORMALIZE = True
QUERY_FORMAT = "question-only-v1"
# Aurora 행의 chunk_rule. agent_note_search.note_chunks의 분할 규칙 이름이다. 규칙이 바뀌면 인덱스를 다시 만든다.
CHUNK_RULE = "note-chunks-v1"

# 관문 측정(NRAG-DEV R2)에서 채택한 값(PRD v0.4 15.2절, 기술 검토 T8). 바꾸려면 다시 측정하고 사람이 정한다.
THRESHOLD = 0.35  # 코사인 유사도 = 1 - (embedding <=> 질문 벡터). 이 값 미만의 의미 후보는 버린다.
RRF_K = 60
CANDIDATES = 20  # 합치기 전에 의미·키워드 쪽에서 각각 받는 수

# 시간 초과(T10). botocore의 읽기 시간 초과는 소켓 읽기마다 걸려 전체 상한이 아니다. 그래서 전체 3초는 따로 잰다.
CONNECT_TIMEOUT_SECONDS = 1.0
READ_TIMEOUT_SECONDS = 2.0
TOTAL_TIMEOUT_SECONDS = 3.0
# 남은 시간이 이보다 짧으면 AWS를 부르지 않고 시간 초과로 끝낸다.
MIN_CALL_SECONDS = 0.05

# Vercel 환경변수(cs-training#258이 정한 이름). 하나라도 비어 있으면 대체 경로다.
CLUSTER_ARN_ENV = "NRAG_CLUSTER_ARN"
SECRET_ARN_ENV = "NRAG_SECRET_ARN"
DATABASE_ENV = "NRAG_DATABASE"
REGION_ENV = "NRAG_REGION"

# 대체 경로의 이유 코드(기술 검토 8절). 로그에만 남긴다.
REASON_TIMEOUT = "timeout"
REASON_THROTTLED = "throttled"
REASON_ACCESS_DENIED = "access_denied"
REASON_NOT_FOUND = "not_found"
REASON_CONFIG_MISSING = "config_missing"
REASON_BLOCKED_ENVIRONMENT = "blocked_environment"
REASON_EMPTY = "empty"  # 인덱스가 0행을 돌려줬다(동기화 전이거나 지워졌다)
REASON_STALE = "stale"  # 행은 왔는데 지금 공개 노트 문단과 맞는 것이 하나도 없다
REASON_INVALID_RESPONSE = "invalid_response"
REASON_NO_QUESTION = "no_question"
REASON_ERROR = "error"

_THROTTLED_CODES = frozenset({"ThrottlingException", "TooManyRequestsException", "ServiceQuotaExceededException"})
_ACCESS_DENIED_CODES = AUTH_REJECTED_CODES | frozenset(
    {"AccessDeniedException", "AccessDenied", "ForbiddenException", "InvalidIdentityToken", "ExpiredToken"}
)
_NOT_FOUND_CODES = frozenset(
    {"ResourceNotFoundException", "DatabaseNotFoundException", "HttpEndpointNotEnabledException"}
)
_TIMEOUT_CODES = frozenset(
    {"ReadTimeoutError", "ConnectTimeoutError", "StatementTimeoutException", "ModelTimeoutException"}
)
_ERROR_CODE = re.compile(r"[A-Za-z][A-Za-z0-9.]{0,63}")
_TEXT_HASH = re.compile(r"[0-9a-f]{64}")

# 가까운 순으로 CANDIDATES개. 같은 거리면 노트 id, 문단 순서로 정한다. 모델·분할 규칙이 다른 행은 척도가 달라 빼고 본다.
# 기준값은 앱에서 건다. 0행(빈 인덱스)과 "기준값을 넘는 문단이 없음"을 나눠 보기 위해서다.
_QUERY_SQL = (
    "SELECT note_id, chunk_index, text_hash, 1 - (embedding <=> CAST(:q AS vector)) AS score "
    "FROM public.nrag_chunk "
    "WHERE model_id = :model_id AND chunk_rule = :chunk_rule "
    "ORDER BY embedding <=> CAST(:q AS vector), note_id, chunk_index "
    f"LIMIT {CANDIDATES}"
)


def text_hash(text: str) -> str:
    """문단 원문의 SHA-256(UTF-8, 소문자 16진 64자). Aurora nrag_chunk.text_hash, 측정 도구의 text_sha256과 같은 계산이다."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class SemanticUnavailable(Exception):
    """의미 검색을 쓸 수 없다. reason은 이유 코드, step은 실패한 단계, code는 AWS 오류 코드(없으면 빈 값)다."""

    def __init__(self, reason: str, step: str = "", code: str = "") -> None:
        super().__init__(f"{step}: {reason}")
        self.reason = reason
        self.step = step
        self.code = code


@dataclass(frozen=True)
class SemanticHit:
    """의미 검색 결과 한 줄. 원문은 없다. score는 코사인 유사도다."""

    note_id: int
    text_hash: str
    score: float


# 의미 검색 함수: (질문 원문, 마감 시각 time.monotonic 기준) → 가까운 순 SemanticHit. 쓸 수 없으면 SemanticUnavailable.
SemanticSearch = Callable[[str, float], Sequence[SemanticHit]]


# --- AWS 호출 (STS → Titan → Data API) ---


@dataclass(frozen=True)
class NragSettings:
    cluster_arn: str
    secret_arn: str
    database: str
    region: str

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> "NragSettings | None":
        """네 값이 모두 있을 때만 설정을 돌려준다. 빈 값은 없는 것으로 본다."""
        env = os.environ if environ is None else environ
        values = [(env.get(name) or "").strip() for name in (CLUSTER_ARN_ENV, SECRET_ARN_ENV, DATABASE_ENV, REGION_ENV)]
        if not all(values):
            return None
        return cls(*values)


def _boto_client(service: str, region: str, credentials: Mapping[str, str] | None, remaining: float):
    """재시도 없는 boto3 클라이언트. 시간 초과는 남은 시간 안으로 줄인다. credentials가 None이면 서명 없이 부른다(STS)."""
    import boto3
    from botocore import UNSIGNED
    from botocore.config import Config

    config = Config(
        connect_timeout=min(CONNECT_TIMEOUT_SECONDS, remaining),
        read_timeout=min(READ_TIMEOUT_SECONDS, remaining),
        # total_max_attempts 1 = 첫 요청만 보낸다(bedrock.py와 같은 방침). 재시도는 3초 예산을 넘긴다.
        retries={"total_max_attempts": 1},
        # AWS_BEARER_TOKEN_BEDROCK이 환경에 남아 있어도 임시 자격증명으로 서명하게 고정한다(bedrock.make_client와 같다).
        signature_version=UNSIGNED if credentials is None else "v4",
    )
    # 기본 세션을 스레드 사이에 함께 쓰지 않도록 호출마다 세션을 만든다.
    session = boto3.session.Session()
    if credentials is None:
        return session.client(service, region_name=region, config=config)
    return session.client(
        service,
        region_name=region,
        aws_access_key_id=credentials["AccessKeyId"],
        aws_secret_access_key=credentials["SecretAccessKey"],
        aws_session_token=credentials["SessionToken"],
        config=config,
    )


ClientFactory = Callable[[str, str, Mapping[str, str] | None, float], Any]


def _aws_code(error: Exception) -> str:
    """AWS 오류 코드나 예외 종류. 메시지에는 ARN이 들어갈 수 있어 쓰지 않는다."""
    # AiCallError는 코드를 이미 담고 있다(태스크 역할의 자격증명 조회 실패).
    code = error.code if isinstance(error, AiCallError) else None
    response = getattr(error, "response", None)
    if isinstance(response, Mapping):
        code = (response.get("Error") or {}).get("Code")
    if not isinstance(code, str) or not _ERROR_CODE.fullmatch(code):
        code = type(error).__name__
    return code if _ERROR_CODE.fullmatch(code) else "UnknownError"


def _reason_for(code: str) -> str:
    if code in _TIMEOUT_CODES:
        return REASON_TIMEOUT
    if code in _THROTTLED_CODES:
        return REASON_THROTTLED
    if code in _ACCESS_DENIED_CODES:
        return REASON_ACCESS_DENIED
    if code in _NOT_FOUND_CODES:
        return REASON_NOT_FOUND
    return REASON_ERROR


def _valid_vector(vector: Any) -> bool:
    return (
        isinstance(vector, list)
        and len(vector) == DIMENSIONS
        and all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in vector)
    )


def vector_literal(vector: Sequence[float]) -> str:
    """pgvector 입력 글 형식([x1,x2,...]). Data API가 vector 형식을 모르므로 TEXT로 넘기고 SQL에서 바꾼다(설계 4.1절 3번)."""
    return "[" + ",".join(repr(float(x)) for x in vector) + "]"


def _field(field: Any, *names: str) -> Any:
    if not isinstance(field, Mapping):
        return None
    for name in names:
        if name in field:
            return field[name]
    return None


def _parse_hits(response: Any) -> list[SemanticHit]:
    """ExecuteStatement 응답의 records를 SemanticHit으로 바꾼다. 모양이 다르면 통째로 버린다(반쯤 읽은 결과를 쓰지 않는다)."""
    records = response.get("records") if isinstance(response, Mapping) else None
    if records is None:
        records = []
    if not isinstance(records, list):
        raise SemanticUnavailable(REASON_INVALID_RESPONSE, "query")
    hits = []
    for record in records:
        if not isinstance(record, list) or len(record) != 4:
            raise SemanticUnavailable(REASON_INVALID_RESPONSE, "query")
        note_id = _field(record[0], "longValue")
        digest = _field(record[2], "stringValue")
        score = _field(record[3], "doubleValue", "longValue", "stringValue")
        try:
            score = float(score)
        except (TypeError, ValueError):
            raise SemanticUnavailable(REASON_INVALID_RESPONSE, "query") from None
        digest = digest.strip().lower() if isinstance(digest, str) else ""
        if not isinstance(note_id, int) or isinstance(note_id, bool) or not _TEXT_HASH.fullmatch(digest):
            raise SemanticUnavailable(REASON_INVALID_RESPONSE, "query")
        hits.append(SemanticHit(note_id, digest, score))
    return hits


class AuroraSemanticSearch:
    """질문을 서울 Titan V2로 임베딩하고 Aurora(Data API)에서 가까운 문단 키를 받는다. 실패는 SemanticUnavailable로 낸다."""

    def __init__(
        self,
        oidc_token: str | None,
        *,
        environ: Mapping[str, str] | None = None,
        client_factory: ClientFactory | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._oidc_token = oidc_token
        self._environ = environ
        # 부를 때 모듈의 _boto_client를 찾는다(시험이 모듈 함수를 바꿔 실제 호출을 막을 수 있게).
        self._factory = client_factory
        self._clock = clock

    def __call__(self, question: str, deadline: float) -> list[SemanticHit]:
        env = os.environ if self._environ is None else self._environ
        # PR 미리보기 배포는 AWS를 부르지 않는다. Preview 역할을 staging과 PR 미리보기가 함께 맡을 수 있다(MEG-120, A8).
        if not ai_allowed_in_environment(env):
            raise SemanticUnavailable(REASON_BLOCKED_ENVIRONMENT, "environment")
        settings = NragSettings.from_env(env)
        if settings is None:
            raise SemanticUnavailable(REASON_CONFIG_MISSING, "environment")
        try:
            aws = BedrockSettings.from_env(env)
        except AiConfigError:
            raise SemanticUnavailable(REASON_CONFIG_MISSING, "environment") from None
        # Data API는 SigV4만 받는다. Bedrock API 키(api_key 모드)로는 부를 수 없어 키워드로 대체한다.
        if aws.auth_mode == AUTH_API_KEY or (aws.auth_mode == AUTH_OIDC and not self._oidc_token):
            raise SemanticUnavailable(REASON_CONFIG_MISSING, "environment")
        if not question.strip():
            raise SemanticUnavailable(REASON_NO_QUESTION, "question")

        if aws.auth_mode == AUTH_TASK_ROLE:
            credentials = self._call("credentials", deadline, lambda _: task_role_credentials())
        else:
            credentials = self._call("sts", deadline, lambda remaining: self._assume_role(aws, remaining))
        vector = self._call("embed", deadline, lambda remaining: self._embed(settings, credentials, question, remaining))
        return self._call("query", deadline, lambda remaining: self._query(settings, credentials, vector, remaining))

    def _client_factory(self, service: str, region: str, credentials: Mapping[str, str] | None, remaining: float):
        return (self._factory or _boto_client)(service, region, credentials, remaining)

    def _call(self, step: str, deadline: float, work: Callable[[float], Any]) -> Any:
        remaining = deadline - self._clock()
        if remaining < MIN_CALL_SECONDS:
            raise SemanticUnavailable(REASON_TIMEOUT, step)
        try:
            return work(remaining)
        except SemanticUnavailable:
            raise
        except Exception as error:  # noqa: BLE001 - 어떤 실패든 키워드로 대체한다. 코드만 남긴다.
            code = _aws_code(error)
            raise SemanticUnavailable(_reason_for(code), step, code) from None

    def _assume_role(self, aws: BedrockSettings, remaining: float) -> Mapping[str, str]:
        return self._client_factory("sts", aws.region, None, remaining).assume_role_with_web_identity(
            RoleArn=aws.role_arn,
            RoleSessionName="cs-learning-nrag",
            WebIdentityToken=self._oidc_token,
            DurationSeconds=900,
        )["Credentials"]

    def _embed(
        self, settings: NragSettings, credentials: Mapping[str, str], question: str, remaining: float
    ) -> list[float]:
        client = self._client_factory("bedrock-runtime", settings.region, credentials, remaining)
        response = client.invoke_model(
            modelId=MODEL_ID,
            contentType="application/json",
            accept="application/json",
            # question-only-v1: 질문 원문만 보낸다. 주제·선택 문맥·직전 질문은 넣지 않는다.
            body=json.dumps({"inputText": question, "dimensions": DIMENSIONS, "normalize": NORMALIZE}),
        )
        try:
            vector = json.loads(response["body"].read()).get("embedding")
        except (KeyError, TypeError, ValueError, AttributeError):
            raise SemanticUnavailable(REASON_INVALID_RESPONSE, "embed") from None
        if not _valid_vector(vector):
            raise SemanticUnavailable(REASON_INVALID_RESPONSE, "embed")
        return vector

    def _query(
        self, settings: NragSettings, credentials: Mapping[str, str], vector: Sequence[float], remaining: float
    ) -> list[SemanticHit]:
        client = self._client_factory("rds-data", settings.region, credentials, remaining)
        response = client.execute_statement(
            resourceArn=settings.cluster_arn,
            secretArn=settings.secret_arn,
            database=settings.database,
            sql=_QUERY_SQL,
            parameters=[
                {"name": "q", "value": {"stringValue": vector_literal(vector)}},
                {"name": "model_id", "value": {"stringValue": MODEL_ID}},
                {"name": "chunk_rule", "value": {"stringValue": CHUNK_RULE}},
            ],
        )
        return _parse_hits(response)


# --- 합치기 ---


def rrf(keyword: Sequence[_Candidate], semantic: Sequence[_Candidate], k: int = RRF_K) -> list[_Candidate]:
    """순위 목록 둘을 RRF로 합친다. 점수가 같으면 노트 id, 문단 순서로 정한다(측정 도구 evals.note_retrieval.rrf와 같다)."""
    scores: dict[tuple[int, int], float] = {}
    by_id: dict[tuple[int, int], _Candidate] = {}
    for ranked in (keyword[:CANDIDATES], semantic[:CANDIDATES]):
        for rank, candidate in enumerate(ranked, 1):
            ident = (candidate.note_id, candidate.index)
            by_id[ident] = candidate
            scores[ident] = scores.get(ident, 0.0) + 1.0 / (k + rank)
    ordered = sorted(scores, key=lambda ident: (-scores[ident], ident))
    return [by_id[ident] for ident in ordered]


@dataclass(frozen=True)
class _Matched:
    """의미 후보를 지금 문단과 맞춰 본 결과. 개수는 로그용이다."""

    ranked: list[_Candidate]
    rows: int
    stale: int  # 지금 공개 노트 문단과 (note_id, text_hash)가 맞지 않아 버린 수
    below: int  # 기준값 미만이라 버린 수
    selected: int  # 선택 문맥에 쓰인 문단이라 뺀 수


def match_hits(hits: Sequence[SemanticHit], candidates: Sequence[_Candidate]) -> _Matched:
    """의미 검색 결과를 지금 공개 노트 문단과 맞춘다. 맞는 문단의 원문은 candidates(지금 DB)에서 온다.

    같은 노트에 원문이 같은 문단이 둘이면 Aurora에는 한 행뿐이다(PK). 그때는 선택 문맥에 쓰이지 않은 첫 문단을 쓴다.
    """
    by_key: dict[tuple[int, str], list[_Candidate]] = {}
    for candidate in candidates:
        by_key.setdefault((candidate.note_id, text_hash(candidate.paragraph.text)), []).append(candidate)

    scored: list[tuple[float, int, int, _Candidate]] = []
    seen: set[tuple[int, int]] = set()
    stale = below = selected = 0
    for hit in hits:
        same = by_key.get((hit.note_id, hit.text_hash))
        if not same:
            stale += 1
            continue
        # NaN도 여기서 걸러진다(비교가 거짓이다).
        if not hit.score >= THRESHOLD:
            below += 1
            continue
        usable = next((candidate for candidate in same if not candidate.selected), None)
        if usable is None:
            selected += 1
            continue
        ident = (usable.note_id, usable.index)
        if ident in seen:
            continue
        seen.add(ident)
        scored.append((-hit.score, usable.note_id, usable.index, usable))
    scored.sort(key=lambda row: row[:3])
    return _Matched([row[3] for row in scored[:CANDIDATES]], len(hits), stale, below, selected)


# --- 검색기 ---


def _start(semantic: SemanticSearch, question: str, deadline: float) -> "Future[Sequence[SemanticHit]]":
    """의미 검색을 따로 스레드에서 돌린다. 마감이 지나면 결과를 버리고 턴을 이어 가기 위해서다.

    공용 스레드 풀을 쓰지 않는다. 동시에 온 요청이 풀 자리를 기다리면 그 시간이 3초 예산에서 빠진다. 데몬 스레드라 버려진
    호출이 프로세스 종료를 막지 않는다. 버려진 호출도 클라이언트 시간 초과 안에 끝난다
    (태스크 역할 조회가 막히면 보통 9초, 만료 10분 전 경계에서 앞선 갱신과 겹치면 18초쯤이다).
    """
    future: Future[Sequence[SemanticHit]] = Future()

    def work() -> None:
        try:
            future.set_result(semantic(question, deadline))
        except BaseException as error:  # noqa: BLE001 - 스레드 밖(retrieve)에서 분류한다.
            future.set_exception(error)

    try:
        threading.Thread(target=work, name="nrag-semantic", daemon=True).start()
    except RuntimeError:
        future.set_exception(SemanticUnavailable(REASON_ERROR, "thread"))
    return future


class HybridRetriever:
    """노트 하이브리드 검색. 공개 노트만 읽는다(역할 무관). 의미 검색이 안 되면 키워드 결과로 끝낸다."""

    source_kind = SOURCE_KIND

    def __init__(
        self,
        supabase: SupabaseClient,
        semantic: SemanticSearch,
        *,
        timeout: float = TOTAL_TIMEOUT_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._supabase = supabase
        self._semantic = semantic
        self._timeout = timeout
        self._clock = clock
        # 그 턴에 실제로 쓴 검색 방식. retrieve가 끝날 때 정한다(대체 경로면 FALLBACK_VERSION).
        self.version = RETRIEVAL_VERSION

    def retrieve(self, user: SessionUser, question: str, context: RetrievalContext) -> Sequence[Paragraph]:
        started = self._clock()
        deadline = started + self._timeout
        # 의미 검색에는 질문 원문만 넘긴다. context(주제·선택 문맥·직전 질문)는 넘기지 않는다(AC-14).
        future = _start(self._semantic, question, deadline)

        notes = self._supabase.list_published_note_bodies()
        # 선택 문맥에 쓰인 문단도 표시만 하고 남긴다. "지금 노트에 없는 문단"과 "선택 문맥이라 빼는 문단"을 나눠 센다.
        candidates = _candidates(notes, selections_by_note(context), keep_selected=True)
        usable = [candidate for candidate in candidates if not candidate.selected]
        keyword = rank_candidates(usable, question, context, CANDIDATES)

        reason = step = code = ""
        matched: _Matched | None = None
        try:
            hits = future.result(timeout=max(0.0, deadline - self._clock()))
        except FutureTimeout:
            reason, step = REASON_TIMEOUT, "wait"
        except SemanticUnavailable as error:
            reason, step, code = error.reason, error.step, error.code
        except BaseException as error:  # noqa: BLE001 - 의미 검색 스레드의 어떤 실패도 턴을 실패시키지 않는다.
            reason, step, code = REASON_ERROR, "semantic", _aws_code(error)
        else:
            try:
                matched = match_hits(hits, candidates)
                fused = rrf(keyword, matched.ranked)
            except Exception as error:  # noqa: BLE001 - 모양이 다른 결과가 와도 키워드로 끝낸다.
                matched = None
                reason, step, code = REASON_ERROR, "match", _aws_code(error)
        if matched is not None:
            if matched.rows == 0:
                reason, step = REASON_EMPTY, "query"
            elif matched.stale == matched.rows:
                reason, step = REASON_STALE, "match"

        elapsed_ms = int((self._clock() - started) * 1000)
        if reason:
            self.version = FALLBACK_VERSION
            paragraphs = [candidate.paragraph for candidate in keyword[:MAX_RESULTS]]
            logger.warning(
                "stage=retrieve mode=hybrid_fallback reason=%s step=%s code=%s notes=%d keyword=%d rows=%d stale=%d "
                "paragraphs=%d ms=%d",
                reason, step or "-", code or "-", len(notes), len(keyword),
                matched.rows if matched else 0, matched.stale if matched else 0, len(paragraphs), elapsed_ms,
            )
            return paragraphs

        self.version = RETRIEVAL_VERSION
        paragraphs = [candidate.paragraph for candidate in fused[:MAX_RESULTS]]
        logger.info(
            "stage=retrieve mode=hybrid notes=%d keyword=%d rows=%d stale=%d below=%d selected=%d semantic=%d "
            "paragraphs=%d ms=%d",
            len(notes), len(keyword), matched.rows, matched.stale, matched.below, matched.selected,
            len(matched.ranked), len(paragraphs), elapsed_ms,
        )
        return paragraphs

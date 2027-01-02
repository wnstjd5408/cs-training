"""CS Agent 노트 하이브리드 검색과 플래그 (MEG-306 1단계 L0, PRD v0.4 AC-6·8·9·13·14, 기술 검토 T7·T8·T10·8절).

AWS·DB·모델 없이 돈다. STS·Titan·Data API는 가짜 클라이언트이고 데이터는 모두 합성이다. 실제 Data API의 vector 캐스팅,
`<=>` 코사인 값, 도쿄 → 서울 지연은 여기서 확인하지 않는다(STG에서 확인한다).
"""

import io
import json
import logging
import threading
import time

import pytest
from botocore.exceptions import ClientError, ConnectTimeoutError, ReadTimeoutError

from app import agent_hybrid_search as hybrid
from app.agent_hybrid_search import (
    CANDIDATES,
    FALLBACK_VERSION,
    RETRIEVAL_VERSION,
    THRESHOLD,
    AuroraSemanticSearch,
    HybridRetriever,
    SemanticHit,
    SemanticUnavailable,
    text_hash,
)
from app.agent_note_search import MAX_RESULTS, NoteRetriever, note_chunks, search_notes
from app.agent_retrieval import NOTE_HYBRID_ENV, WIKI_ENV, RetrievalContext, get_retriever, note_hybrid_enabled
from app.agent_wiki_search import WikiRetriever
from app.auth import SessionUser
from evals import note_retrieval as measured

USER = SessionUser(user_id="u1", role="learner")
QUESTION = "DB 앞에 따로 저장해 두는 방식이 뭐야?"
# 질문과 겹치는 낱말이 없는 문단. 키워드 검색은 못 찾고 의미 검색만 찾는다(바꿔 말한 질문, DEV 07형).
CACHE = "자주 읽는 값을 메모리에 잠시 두면 응답이 빨라진다. 만료 시간은 TTL로 정한다."
STORE = "DB 앞에 버퍼를 두면 쓰기 부하를 줄일 수 있다."
TOPIC_MARK = "주제표시낱말"
SELECTION_MARK = "선택문맥표시문장"


def context(**overrides) -> RetrievalContext:
    values = {"conversation_id": "c", "origin": "note", "note_id": 1, "topic_label": "", **overrides}
    return RetrievalContext(**values)


def note(note_id: int, body: str, title: str = "합성 노트", revision: int = 3) -> dict:
    return {"id": note_id, "revision": revision, "title": title, "body_markdown": body}


NOTES = [note(1, f"# 캐시\n{CACHE}\n\n# 버퍼\n{STORE}"), note(2, "# 무관\n로드 밸런서는 요청을 나눈다.")]


class FakeSupabase:
    def __init__(self, notes):
        self.notes = notes
        self.calls = 0

    def list_published_note_bodies(self):
        self.calls += 1
        return [dict(row) for row in self.notes]


class FakeSemantic:
    """정해 둔 결과를 돌려주거나 예외를 낸다. 받은 인자를 기록한다."""

    def __init__(self, result):
        self.result = result
        self.calls: list[tuple[str, float]] = []

    def __call__(self, question, deadline):
        self.calls.append((question, deadline))
        if isinstance(self.result, BaseException):
            raise self.result
        return list(self.result)


def hit(note_id: int, text: str, score: float) -> SemanticHit:
    return SemanticHit(note_id, text_hash(text), score)


def retrieve(notes, semantic, question=QUESTION, ctx=None, **kwargs):
    retriever = HybridRetriever(FakeSupabase(notes), semantic, **kwargs)
    return retriever, list(retriever.retrieve(USER, question, ctx or context()))


# --- 합치기 (AC-13) ---


def test_semantic_and_keyword_results_are_fused_and_the_version_is_hybrid():
    assert [p.text for p in search_notes(NOTES, QUESTION, context())] == [STORE]  # 키워드만으로는 캐시 문단을 못 찾는다
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, CACHE, 0.61)]))
    assert {p.text for p in found} == {CACHE, STORE}
    assert retriever.version == RETRIEVAL_VERSION == "note-hybrid-v1"
    assert retriever.source_kind == "note"
    cache = next(p for p in found if p.text == CACHE)
    assert (cache.source_kind, cache.source_id, cache.revision, cache.title, cache.section) == (
        "note", "1", "3", "합성 노트", "캐시"
    )


def test_a_paragraph_found_by_both_sides_ranks_first():
    body = "\n\n".join(f"# 절 {n}\n버퍼 설명 {n}번 문단이다." for n in range(1, 9))
    notes = [note(1, body)]
    chunks = note_chunks(body)
    # 키워드 순위는 문단 순서(점수 같음)다. 의미 검색은 6번 문단을 1위로 준다.
    semantic = FakeSemantic([hit(1, chunks[5].text, 0.9)])
    _, found = retrieve(notes, semantic, question="버퍼")
    assert found[0].text == chunks[5].text and len(found) == MAX_RESULTS


def test_fusion_matches_the_measurement_tool():
    body = "\n\n".join(f"# 절 {n}\n버퍼 설명 {n}번 문단이다." for n in range(1, 31))
    notes = [note(1, body)]
    chunks = note_chunks(body)
    order = [29, 3, 17, 0, 22, 8]
    hits = [hit(1, chunks[index].text, 0.9 - rank * 0.05) for rank, index in enumerate(order)]
    _, found = retrieve(notes, FakeSemantic(hits), question="버퍼")

    passages = [measured.Passage(1, index, chunk.section, chunk.text, "합성 노트") for index, chunk in enumerate(chunks)]
    expected = measured.rrf(passages[: measured.CANDIDATES], [passages[index] for index in order])[: measured.K]
    assert [p.text for p in found] == [p.text for p in expected]
    assert (hybrid.RRF_K, CANDIDATES, THRESHOLD) == (measured.RRF_K, measured.CANDIDATES, 0.35)
    assert (hybrid.MODEL_ID, hybrid.DIMENSIONS, hybrid.NORMALIZE) == (
        measured.MODEL_ID, measured.DIMENSIONS, measured.NORMALIZE
    )
    assert hybrid.QUERY_FORMAT in measured.QUERY_FORMATS


def test_at_most_twenty_candidates_per_side_and_five_results():
    body = "\n\n".join(f"# 절 {n}\n버퍼 설명 {n}번 문단이다." for n in range(1, 41))
    chunks = note_chunks(body)
    # 의미 검색이 20개 넘게 돌려줘도 앞의 20개만 쓴다. 21번째부터는 키워드 20위 밖 문단이라 결과에 없어야 한다.
    hits = [hit(1, chunks[index].text, 0.9 - index * 0.001) for index in range(39, 14, -1)]
    _, found = retrieve([note(1, body)], FakeSemantic(sorted(hits, key=lambda h: -h.score)), question="버퍼")
    assert len(found) == MAX_RESULTS
    semantic_top = {chunks[index].text for index in range(15, 15 + CANDIDATES)}
    keyword_top = {chunk.text for chunk in chunks[:CANDIDATES]}
    assert all(p.text in semantic_top | keyword_top for p in found)


def test_semantic_only_results_are_returned_when_keywords_find_nothing():
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, CACHE, 0.5)]), question="뭐야?")
    assert [p.text for p in found] == [CACHE] and retriever.version == RETRIEVAL_VERSION


def test_a_follow_up_question_finds_the_previous_topic_on_the_keyword_side():
    # 의미 검색에는 지금도 질문 원문만 보낸다(AC-14). 앞 주제는 키워드 쪽이 찾는다(MEG-444).
    semantic = FakeSemantic([])
    _, found = retrieve(NOTES, semantic, question="그건 왜 그래요?", ctx=context(recent_questions=(QUESTION,)))
    assert [p.text for p in found] == [STORE]
    assert [question for question, _ in semantic.calls] == ["그건 왜 그래요?"]


# --- 기준값 (T8) ---


def test_semantic_candidates_below_the_threshold_are_dropped(caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    other = "로드 밸런서는 요청을 나눈다."
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, CACHE, 0.35), hit(2, other, 0.3499)]))
    assert {p.text for p in found} == {CACHE, STORE}
    assert retriever.version == RETRIEVAL_VERSION
    assert "below=1" in caplog.text and "semantic=1" in caplog.text


def test_all_candidates_below_the_threshold_is_still_a_hybrid_turn():
    # 의미 검색은 됐고 관련 문단이 없다고 답한 것이다. 대체 경로가 아니다.
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, CACHE, 0.2)]))
    assert [p.text for p in found] == [STORE] and retriever.version == RETRIEVAL_VERSION


def test_a_nan_score_is_dropped():
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, CACHE, float("nan")), hit(1, STORE, 0.5)]))
    assert [p.text for p in found] == [STORE] and retriever.version == RETRIEVAL_VERSION


# --- 해시 대조 (AC-6) ---


def test_a_candidate_whose_hash_is_not_in_the_current_notes_is_dropped_and_counted(caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    old = "고치기 전의 옛 문단이다."
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, old, 0.9), hit(1, CACHE, 0.6)]))
    assert old not in {p.text for p in found} and CACHE in {p.text for p in found}
    assert retriever.version == RETRIEVAL_VERSION
    assert "rows=2" in caplog.text and "stale=1" in caplog.text


def test_the_same_hash_in_another_note_does_not_match():
    # 해시가 같아도 노트가 다르면 맞지 않는다. 키는 (note_id, text_hash)다.
    retriever, found = retrieve(NOTES, FakeSemantic([hit(2, CACHE, 0.9), hit(1, STORE, 0.5)]))
    assert [p.text for p in found] == [STORE]


def test_the_text_sent_on_is_the_current_note_paragraph_with_its_current_revision():
    edited = [note(1, f"# 캐시\n{CACHE}", title="새 제목", revision=9)]
    _, found = retrieve(edited, FakeSemantic([hit(1, CACHE, 0.7)]))
    assert [(p.text, p.revision, p.title) for p in found] == [(CACHE, "9", "새 제목")]


def test_a_note_that_was_unpublished_or_deleted_is_never_returned():
    # Supabase가 공개 노트만 돌려준다. 인덱스에 남은 행은 맞는 문단이 없어 버려진다(동기화 전에도 옛 문단이 안 나온다).
    retriever, found = retrieve([NOTES[1]], FakeSemantic([hit(1, CACHE, 0.9), hit(1, STORE, 0.8)]))
    assert found == [] and retriever.version == FALLBACK_VERSION


def test_text_hash_is_the_sha256_of_the_chunk_text_like_the_measurement_tool():
    assert text_hash(CACHE) == measured.sha256(CACHE)
    assert len(text_hash("")) == 64


def test_duplicate_paragraphs_in_one_note_use_the_first_one():
    body = f"# 가\n{CACHE}\n\n# 나\n{CACHE}"
    _, found = retrieve([note(1, body)], FakeSemantic([hit(1, CACHE, 0.7)]))
    assert [(p.section, p.text) for p in found] == [("가", CACHE)]


# --- 선택 문맥 ---


def test_a_paragraph_used_as_selection_context_is_excluded_from_both_sides(caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    ctx = context(selection_note_ids=(1,), selection_texts=(CACHE,))
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, CACHE, 0.9)]), ctx=ctx)
    assert CACHE not in {p.text for p in found}
    # 지금 노트에 있는 문단이므로 버린 수(stale)로 세지 않는다. 대체 경로도 아니다.
    assert retriever.version == RETRIEVAL_VERSION
    assert "stale=0" in caplog.text and "selected=1" in caplog.text


def test_a_duplicate_of_the_selected_paragraph_elsewhere_in_the_note_is_still_usable():
    body = f"# 가\n{CACHE}\n\n# 나\n{CACHE}"
    chunks = note_chunks(body)
    ctx = context(
        selection_note_ids=(1,), selection_texts=("자주 읽는 값",),
        selection_spans=((1, 3, chunks[0].start, chunks[0].end),),
    )
    _, found = retrieve([note(1, body)], FakeSemantic([hit(1, CACHE, 0.7)]), ctx=ctx)
    assert [(p.section, p.text) for p in found] == [("나", CACHE)]


# --- 질의 구성 (AC-14) ---


def test_the_semantic_query_is_the_question_only():
    semantic = FakeSemantic([hit(1, CACHE, 0.6)])
    ctx = context(
        topic_label=TOPIC_MARK, selection_note_ids=(2,), selection_texts=(SELECTION_MARK,),
        recent_questions=("직전질문표시",),
    )
    retrieve(NOTES, semantic, ctx=ctx)
    assert [question for question, _ in semantic.calls] == [QUESTION]


def test_keyword_search_still_uses_the_topic():
    # 질문에 낱말이 없으면 키워드 검색은 주제 낱말로 찾는다(지금 규칙). 의미 검색 질의에는 주제가 없다.
    semantic = FakeSemantic([hit(1, CACHE, 0.2)])
    _, found = retrieve(NOTES, semantic, question="뭐야?", ctx=context(topic_label="버퍼"))
    assert [p.text for p in found] == [STORE]
    assert semantic.calls[0][0] == "뭐야?"


# --- 대체 경로 (AC-8) ---


@pytest.mark.parametrize(
    "failure",
    [
        SemanticUnavailable(hybrid.REASON_TIMEOUT, "embed", "ReadTimeoutError"),
        SemanticUnavailable(hybrid.REASON_THROTTLED, "embed", "ThrottlingException"),
        SemanticUnavailable(hybrid.REASON_ACCESS_DENIED, "query", "AccessDeniedException"),
        SemanticUnavailable(hybrid.REASON_NOT_FOUND, "query", "ResourceNotFoundException"),
        SemanticUnavailable(hybrid.REASON_CONFIG_MISSING, "environment"),
        SemanticUnavailable(hybrid.REASON_BLOCKED_ENVIRONMENT, "environment"),
        SemanticUnavailable(hybrid.REASON_INVALID_RESPONSE, "query"),
        RuntimeError("arn:aws:secret-value"),
    ],
)
def test_a_semantic_failure_ends_the_turn_with_keyword_results(failure, caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    retriever, found = retrieve(NOTES, FakeSemantic(failure))
    assert found == search_notes(NOTES, QUESTION, context())
    assert retriever.version == FALLBACK_VERSION == "note-hybrid-v1:fallback"
    assert "mode=hybrid_fallback" in caplog.text
    reason = failure.reason if isinstance(failure, SemanticUnavailable) else hybrid.REASON_ERROR
    assert f"reason={reason} " in caplog.text
    assert "arn:aws" not in caplog.text


def test_an_empty_index_falls_back(caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    retriever, found = retrieve(NOTES, FakeSemantic([]))
    assert found == search_notes(NOTES, QUESTION, context()) and retriever.version == FALLBACK_VERSION
    assert "reason=empty " in caplog.text


def test_rows_that_all_fail_the_hash_check_fall_back(caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, "옛 문단 하나", 0.9), hit(1, "옛 문단 둘", 0.8)]))
    assert found == search_notes(NOTES, QUESTION, context()) and retriever.version == FALLBACK_VERSION
    assert "reason=stale " in caplog.text and "stale=2" in caplog.text


def test_a_semantic_search_slower_than_the_deadline_is_abandoned(caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    release = threading.Event()

    def slow(question, deadline):
        release.wait(5)
        return [hit(1, CACHE, 0.9)]

    try:
        retriever, found = retrieve(NOTES, slow, timeout=0.05)
    finally:
        release.set()
    assert found == search_notes(NOTES, QUESTION, context())
    assert retriever.version == FALLBACK_VERSION and "reason=timeout " in caplog.text


def test_the_fallback_keeps_the_keyword_cap_and_the_selection_rule():
    body = "\n\n".join(f"# 절 {n}\n버퍼 설명 {n}번 문단이다." for n in range(1, 31))
    chunks = note_chunks(body)
    ctx = context(selection_note_ids=(1,), selection_texts=(chunks[0].text,))
    _, found = retrieve([note(1, body)], FakeSemantic(SemanticUnavailable(hybrid.REASON_TIMEOUT)), question="버퍼", ctx=ctx)
    assert found == search_notes([note(1, body)], "버퍼", ctx) and len(found) == MAX_RESULTS
    assert chunks[0].text not in {p.text for p in found}


def test_a_supabase_failure_still_fails_the_turn_like_the_keyword_search():
    class Broken:
        def list_published_note_bodies(self):
            raise RuntimeError("db down")

    with pytest.raises(RuntimeError):
        HybridRetriever(Broken(), FakeSemantic([])).retrieve(USER, QUESTION, context())


def test_logs_have_counts_only(caplog):
    caplog.set_level(logging.DEBUG)
    ctx = context(topic_label=TOPIC_MARK, selection_note_ids=(2,), selection_texts=(SELECTION_MARK,))
    retrieve(NOTES, FakeSemantic([hit(1, CACHE, 0.6)]), ctx=ctx)
    retrieve(NOTES, FakeSemantic(SemanticUnavailable(hybrid.REASON_TIMEOUT, "embed", "ReadTimeoutError")), ctx=ctx)
    assert caplog.text
    for secret in (QUESTION, "DB 앞에", CACHE[:10], STORE[:10], TOPIC_MARK, SELECTION_MARK, text_hash(CACHE)):
        assert secret not in caplog.text


# --- AWS 호출: STS → Titan → Data API (가짜 클라이언트) ---

ROLE = "test-role-arn"
OIDC = "test-oidc-token"
ENV = {
    "AWS_ROLE_ARN": ROLE,
    "NRAG_CLUSTER_ARN": "test-cluster-arn",
    "NRAG_SECRET_ARN": "test-reader-secret-arn",
    "NRAG_DATABASE": "nrag_stg",
    "NRAG_REGION": "ap-northeast-2",
}
VECTOR = [0.5] + [0.0] * 1023


def embedding_response(vector=None):
    body = json.dumps({"embedding": VECTOR if vector is None else vector, "inputTextTokenCount": 12})
    return {"body": io.BytesIO(body.encode())}


def record(note_id, digest, score, index=0):
    return [{"longValue": note_id}, {"longValue": index}, {"stringValue": digest}, {"doubleValue": score}]


def client_error(code, operation="InvokeModel"):
    return ClientError({"Error": {"Code": code, "Message": "arn:aws:iam::secret-value"}}, operation)


class FakeAws:
    """서비스 이름별 가짜 클라이언트. 만든 클라이언트와 받은 호출을 기록한다. 결과가 예외면 그 예외를 낸다."""

    def __init__(self, embed=None, query=None, sts=None):
        self.results = {
            "sts": sts if sts is not None else {
                "Credentials": {"AccessKeyId": "test-key-id", "SecretAccessKey": "test-secret", "SessionToken": "test-session"}
            },
            "bedrock-runtime": embed if embed is not None else embedding_response(),
            "rds-data": query if query is not None else {"records": []},
        }
        self.created: list[tuple[str, str, object, float]] = []
        self.calls: list[tuple[str, dict]] = []

    def factory(self, service, region, credentials, remaining):
        self.created.append((service, region, credentials, remaining))
        return self

    def _answer(self, service, kwargs):
        self.calls.append((service, kwargs))
        result = self.results[service]
        if isinstance(result, BaseException):
            raise result
        return result

    def assume_role_with_web_identity(self, **kwargs):
        return self._answer("sts", kwargs)

    def invoke_model(self, **kwargs):
        return self._answer("bedrock-runtime", kwargs)

    def execute_statement(self, **kwargs):
        return self._answer("rds-data", kwargs)


def search(aws, env=None, token=OIDC, question=QUESTION, deadline=1000.0, now=0.0):
    semantic = AuroraSemanticSearch(token, environ=ENV if env is None else env, client_factory=aws.factory,
                                    clock=lambda: now)
    return semantic(question, deadline)


def unavailable(aws, **kwargs) -> SemanticUnavailable:
    with pytest.raises(SemanticUnavailable) as caught:
        search(aws, **kwargs)
    return caught.value


def test_the_question_is_embedded_in_seoul_and_the_nearest_rows_are_read_with_the_reader_secret():
    digest = text_hash(CACHE)
    aws = FakeAws(query={"records": [record(1, digest, 0.61, index=4), record(2, "A" * 64, 0.4)]})
    hits = search(aws)
    assert hits == [SemanticHit(1, digest, 0.61), SemanticHit(2, "a" * 64, 0.4)]

    assert [service for service, _ in aws.calls] == ["sts", "bedrock-runtime", "rds-data"]
    # STS는 생성 모델과 같은 리전(도쿄 기본값)·역할·토큰으로, Titan과 Data API는 서울로 부른다.
    assert [(service, region) for service, region, _, _ in aws.created] == [
        ("sts", "ap-northeast-1"), ("bedrock-runtime", "ap-northeast-2"), ("rds-data", "ap-northeast-2")
    ]
    assert aws.created[0][2] is None and aws.created[1][2]["SessionToken"] == "test-session"
    sts = aws.calls[0][1]
    assert (sts["RoleArn"], sts["WebIdentityToken"]) == (ROLE, OIDC)

    embed = aws.calls[1][1]
    assert embed["modelId"] == "amazon.titan-embed-text-v2:0"
    assert json.loads(embed["body"]) == {"inputText": QUESTION, "dimensions": 1024, "normalize": True}

    query = aws.calls[2][1]
    assert (query["resourceArn"], query["secretArn"], query["database"]) == (
        "test-cluster-arn", "test-reader-secret-arn", "nrag_stg"
    )
    sql = query["sql"]
    assert sql.lstrip().upper().startswith("SELECT") and "public.nrag_chunk" in sql
    assert "CAST(:q AS vector)" in sql and "<=>" in sql and sql.rstrip().endswith("LIMIT 20")
    for column in ("note_id", "chunk_index", "text_hash"):
        assert column in sql
    assert "embedding," not in sql.split("FROM")[0]  # 벡터는 받지 않는다
    params = {p["name"]: p["value"] for p in query["parameters"]}
    assert set(params) == {"q", "model_id", "chunk_rule"}
    assert params["model_id"] == {"stringValue": "amazon.titan-embed-text-v2:0"}
    assert params["chunk_rule"] == {"stringValue": "note-chunks-v1"}
    literal = params["q"]["stringValue"]
    assert literal.startswith("[0.5,0.0,") and literal.endswith("]") and literal.count(",") == 1023


def test_topic_selection_and_recent_questions_never_reach_aws():
    # 검색기 전체를 가짜 AWS에 물려, AWS로 나가는 모든 인자를 본다(AC-14).
    aws = FakeAws(query={"records": [record(1, text_hash(CACHE), 0.6)]})
    semantic = AuroraSemanticSearch(OIDC, environ=ENV, client_factory=aws.factory)
    ctx = context(
        topic_label=TOPIC_MARK, selection_note_ids=(2,), selection_texts=(SELECTION_MARK,),
        recent_questions=("직전질문표시",),
    )
    retriever, found = retrieve(NOTES, semantic, ctx=ctx)
    assert retriever.version == RETRIEVAL_VERSION and CACHE in {p.text for p in found}

    sent = []
    for _, kwargs in aws.calls:
        body = kwargs.pop("body", None)
        sent.append(json.dumps(kwargs, ensure_ascii=False))
        if body is not None:
            sent.append(json.dumps(json.loads(body), ensure_ascii=False))
    sent = "\n".join(sent)
    assert sent.count(QUESTION) == 1
    for mark in (TOPIC_MARK, SELECTION_MARK, "직전질문표시", CACHE[:10], STORE[:10]):
        assert mark not in sent


@pytest.mark.parametrize(
    ("service", "error", "reason"),
    [
        ("bedrock-runtime", client_error("ThrottlingException"), "throttled"),
        ("bedrock-runtime", client_error("AccessDeniedException"), "access_denied"),
        ("bedrock-runtime", ReadTimeoutError(endpoint_url="https://example.invalid"), "timeout"),
        ("bedrock-runtime", ConnectTimeoutError(endpoint_url="https://example.invalid"), "timeout"),
        ("rds-data", client_error("ThrottlingException", "ExecuteStatement"), "throttled"),
        ("rds-data", client_error("AccessDeniedException", "ExecuteStatement"), "access_denied"),
        ("rds-data", client_error("ForbiddenException", "ExecuteStatement"), "access_denied"),
        ("rds-data", client_error("ResourceNotFoundException", "ExecuteStatement"), "not_found"),
        ("rds-data", client_error("StatementTimeoutException", "ExecuteStatement"), "timeout"),
        ("rds-data", client_error("BadRequestException", "ExecuteStatement"), "error"),
        ("rds-data", ReadTimeoutError(endpoint_url="https://example.invalid"), "timeout"),
        ("sts", client_error("AccessDenied", "AssumeRoleWithWebIdentity"), "access_denied"),
        ("sts", client_error("InvalidIdentityToken", "AssumeRoleWithWebIdentity"), "access_denied"),
        ("sts", ValueError("unexpected"), "error"),
    ],
)
def test_aws_errors_become_reason_codes_without_messages(service, error, reason):
    names = {"sts": "sts", "bedrock-runtime": "embed", "rds-data": "query"}
    kwargs = {names[service]: error}
    failure = unavailable(FakeAws(**kwargs))
    assert (failure.reason, failure.step) == (reason, names[service])
    assert "arn:aws" not in str(failure) and "arn:aws" not in failure.code
    # 원래 예외(메시지에 ARN이 있을 수 있다)를 이어 붙이지 않는다.
    assert failure.__cause__ is None and failure.__suppress_context__


def test_a_failed_step_stops_the_later_calls():
    aws = FakeAws(embed=client_error("ThrottlingException"))
    unavailable(aws)
    assert [service for service, _ in aws.calls] == ["sts", "bedrock-runtime"]


@pytest.mark.parametrize("missing", ["NRAG_CLUSTER_ARN", "NRAG_SECRET_ARN", "NRAG_DATABASE", "NRAG_REGION", "AWS_ROLE_ARN"])
@pytest.mark.parametrize("value", [None, "", "   "])
def test_a_missing_setting_falls_back_without_calling_aws(missing, value):
    env = {k: v for k, v in ENV.items() if k != missing}
    if value is not None and missing != "AWS_ROLE_ARN":
        env[missing] = value
    aws = FakeAws()
    assert unavailable(aws, env=env).reason == "config_missing"
    assert aws.created == [] and aws.calls == []


def test_without_an_oidc_token_or_in_api_key_mode_aws_is_not_called():
    aws = FakeAws()
    assert unavailable(aws, token=None).reason == "config_missing"
    api_key = {**ENV, "AI_AUTH_MODE": "api_key", "AWS_BEARER_TOKEN_BEDROCK": "test-bedrock-key"}
    assert unavailable(aws, env=api_key).reason == "config_missing"
    assert aws.created == []


@pytest.mark.parametrize(
    ("vercel", "allowed"),
    [
        ({}, True),
        ({"VERCEL": "1", "VERCEL_ENV": "production"}, True),
        ({"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "staging"}, True),
        ({"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "meg-1-some-pr"}, False),
        ({"VERCEL": "1"}, False),
    ],
)
def test_pr_previews_never_call_aws(vercel, allowed):
    aws = FakeAws(query={"records": [record(1, text_hash(CACHE), 0.6)]})
    if allowed:
        assert len(search(aws, env={**ENV, **vercel})) == 1
    else:
        assert unavailable(aws, env={**ENV, **vercel}).reason == "blocked_environment"
        assert aws.created == []


def test_a_blank_question_is_not_embedded():
    aws = FakeAws()
    assert unavailable(aws, question="  \n").reason == "no_question"
    assert aws.created == []


def test_no_call_starts_after_the_deadline():
    aws = FakeAws()
    failure = unavailable(aws, deadline=10.0, now=10.0)
    assert (failure.reason, failure.step) == ("timeout", "sts") and aws.created == []


def test_each_call_gets_only_the_time_that_is_left():
    aws = FakeAws()
    ticks = iter([0.0, 1.5, 2.6])
    AuroraSemanticSearch(OIDC, environ=ENV, client_factory=aws.factory, clock=lambda: next(ticks))(QUESTION, 3.0)
    assert [round(remaining, 3) for *_, remaining in aws.created] == [3.0, 1.5, 0.4]


@pytest.mark.parametrize(
    "embed",
    [
        embedding_response([0.1] * 1023),
        embedding_response([0.1] * 1023 + ["x"]),
        embedding_response([float("nan")] + [0.1] * 1023),
        {"body": io.BytesIO(b"not json")},
        {"body": io.BytesIO(b"{}")},
        {},
    ],
)
def test_an_unusable_embedding_is_not_sent_to_the_database(embed):
    aws = FakeAws(embed=embed)
    failure = unavailable(aws)
    assert (failure.reason, failure.step) == ("invalid_response", "embed")
    assert [service for service, _ in aws.calls] == ["sts", "bedrock-runtime"]


@pytest.mark.parametrize(
    "response",
    [
        {"records": "x"},
        {"records": [[{"longValue": 1}]]},
        {"records": [record("1", "a" * 64, 0.5)]},
        {"records": [record(1, "short", 0.5)]},
        {"records": [[{"longValue": 1}, {"longValue": 0}, {"stringValue": "a" * 64}, {"isNull": True}]]},
    ],
)
def test_a_malformed_query_response_is_rejected_whole(response):
    failure = unavailable(FakeAws(query=response))
    assert (failure.reason, failure.step) == ("invalid_response", "query")


def test_a_response_without_records_is_an_empty_index():
    assert search(FakeAws(query={})) == []


def test_boto_clients_do_not_retry_and_use_the_t10_timeouts():
    credentials = {"AccessKeyId": "test-key-id", "SecretAccessKey": "test-secret", "SessionToken": "test-session"}
    client = hybrid._boto_client("rds-data", "ap-northeast-2", credentials, 3.0)
    config = client.meta.config
    assert client.meta.region_name == "ap-northeast-2"
    assert config.retries["total_max_attempts"] == 1
    assert (config.connect_timeout, config.read_timeout) == (1.0, 2.0)
    assert config.signature_version == "v4"
    short = hybrid._boto_client("bedrock-runtime", "ap-northeast-2", credentials, 0.4).meta.config
    assert (short.connect_timeout, short.read_timeout) == (0.4, 0.4)
    assert (hybrid.CONNECT_TIMEOUT_SECONDS, hybrid.READ_TIMEOUT_SECONDS, hybrid.TOTAL_TIMEOUT_SECONDS) == (1.0, 2.0, 3.0)


# --- 플래그 (AC-9, T7) ---


@pytest.fixture
def flags(monkeypatch):
    for name in (NOTE_HYBRID_ENV, WIKI_ENV):
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def test_the_flag_name_and_default(flags):
    assert NOTE_HYBRID_ENV == "CS_AGENT_NOTE_HYBRID_ENABLED"
    assert not note_hybrid_enabled()
    retriever = get_retriever(FakeSupabase(NOTES))
    assert isinstance(retriever, NoteRetriever) and retriever.version == "note-keyword-v2"


@pytest.mark.parametrize("value", ["1", "true", "TRUE", " yes ", "on"])
def test_on_values_turn_the_hybrid_search_on(flags, value):
    flags.setenv(NOTE_HYBRID_ENV, value)
    assert note_hybrid_enabled()
    assert isinstance(get_retriever(FakeSupabase(NOTES)), HybridRetriever)


@pytest.mark.parametrize("value", ["", "0", "false", "no", "off", "enabled", "2", "켜짐"])
def test_any_other_value_keeps_the_keyword_search(flags, value):
    flags.setenv(NOTE_HYBRID_ENV, value)
    assert not note_hybrid_enabled()
    assert isinstance(get_retriever(FakeSupabase(NOTES)), NoteRetriever)


def test_the_wiki_flag_wins_over_the_hybrid_flag(flags, caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    flags.setenv(NOTE_HYBRID_ENV, "1")
    flags.setenv(WIKI_ENV, "1")
    retriever = get_retriever(FakeSupabase(NOTES))
    assert isinstance(retriever, WikiRetriever) and retriever.version == "wiki-keyword-v2"
    assert "note_hybrid_flag=ignored" in caplog.text


def test_with_the_flag_off_results_are_the_keyword_search_and_no_semantic_code_runs(flags, monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("semantic search must not run with the flag off")

    monkeypatch.setattr(hybrid.AuroraSemanticSearch, "__call__", forbidden)
    monkeypatch.setattr(hybrid, "_boto_client", forbidden)
    retriever = get_retriever(FakeSupabase(NOTES))
    assert list(retriever.retrieve(USER, QUESTION, context())) == search_notes(NOTES, QUESTION, context())
    assert retriever.version == "note-keyword-v2"


def test_the_flag_on_without_settings_ends_with_keyword_results(flags, monkeypatch):
    flags.setenv(NOTE_HYBRID_ENV, "1")
    for name in ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(hybrid, "_boto_client", lambda *a, **k: pytest.fail("AWS must not be called"))
    retriever = get_retriever(FakeSupabase(NOTES), "test-oidc-token")
    assert list(retriever.retrieve(USER, QUESTION, context())) == search_notes(NOTES, QUESTION, context())
    assert retriever.version == FALLBACK_VERSION


def test_each_request_gets_its_own_retriever_so_versions_do_not_leak(flags):
    flags.setenv(NOTE_HYBRID_ENV, "1")
    first, second = get_retriever(FakeSupabase(NOTES)), get_retriever(FakeSupabase(NOTES))
    assert first is not second
    first.retrieve(USER, QUESTION, context())  # 설정이 없어 대체 경로다
    assert first.version == FALLBACK_VERSION and second.version == RETRIEVAL_VERSION


# --- E29를 거쳐: 실행 기록과 응답 모양 (AC-8·AC-9·AC-13, 기술 검토 8절) ---

from test_agent import A, SOURCE_NOTE  # noqa: E402
from test_agent_sources import DEFINITION, asked_turn, bedrock, client, fake, store  # noqa: E402, F401


def shape(value):
    """값을 뺀 모양(키 집합). 플래그를 켜고 끌 때 응답 모양이 같은지 비교한다."""
    if isinstance(value, dict):
        return {key: shape(item) for key, item in sorted(value.items())}
    if isinstance(value, list):
        return [shape(item) for item in value]
    return type(value).__name__


def test_e29_with_the_flag_on_records_the_hybrid_version(client, fake, flags):  # noqa: F811
    flags.setenv(NOTE_HYBRID_ENV, "1")
    semantic = FakeSemantic([SemanticHit(SOURCE_NOTE, text_hash(DEFINITION), 0.8)])
    client.app.dependency_overrides[get_retriever] = lambda: HybridRetriever(fake, semantic)
    result, parsed = asked_turn(client, fake, fake.conversation(A))
    assert fake.finishes[-1]["p_retrieval_version"] == "note-hybrid-v1"
    assert {"step": "retrieve", "state": "done", "paragraph_count": 2, "source_kind": "note"} in [
        data for name, data in parsed if name == "step"
    ]
    assert result["result"]["sources"][0]["excerpt"] == DEFINITION
    # 의미 검색에는 질문만 갔다. 대화 주제("멱등성")는 따로 붙지 않는다.
    assert [question for question, _ in semantic.calls] == ["멱등성이 뭐야?"]


def test_e29_with_the_flag_on_and_no_settings_completes_with_the_fallback_version(client, fake, flags):  # noqa: F811
    flags.setenv(NOTE_HYBRID_ENV, "1")
    for name in ENV:
        flags.delenv(name, raising=False)
    flags.setattr(hybrid, "_boto_client", lambda *a, **k: pytest.fail("AWS must not be called"))
    result, _ = asked_turn(client, fake, fake.conversation(A))
    assert result["status"] == "completed" and result["result"]["state"] == "answered"
    assert fake.finishes[-1]["p_retrieval_version"] == "note-hybrid-v1:fallback"


def test_e29_events_and_result_have_the_same_shape_with_the_flag_on_and_off(client, fake, flags):  # noqa: F811
    _, off = asked_turn(client, fake, fake.conversation(A))
    assert fake.finishes[-1]["p_retrieval_version"] == "note-keyword-v2"

    flags.setenv(NOTE_HYBRID_ENV, "1")
    semantic = FakeSemantic([SemanticHit(SOURCE_NOTE, text_hash(DEFINITION), 0.8)])
    client.app.dependency_overrides[get_retriever] = lambda: HybridRetriever(fake, semantic)
    _, on = asked_turn(client, fake, fake.conversation(A))
    assert fake.finishes[-1]["p_retrieval_version"] == "note-hybrid-v1"

    assert [name for name, _ in on] == [name for name, _ in off]
    assert [shape(data) for _, data in on] == [shape(data) for _, data in off]
    assert "retrieval_version" not in json.dumps([data for _, data in on])


# --- 리뷰 반영 (대체 경로 보강) ---


def test_malformed_hits_from_another_implementation_fall_back(caplog):
    caplog.set_level(logging.INFO, logger="app.agent")
    retriever, found = retrieve(NOTES, FakeSemantic([object()]))
    assert found == search_notes(NOTES, QUESTION, context()) and retriever.version == FALLBACK_VERSION
    assert "reason=error step=match " in caplog.text


def test_a_non_exception_raised_in_the_semantic_thread_does_not_fail_the_turn():
    retriever, found = retrieve(NOTES, FakeSemantic(SystemExit(1)))
    assert found == search_notes(NOTES, QUESTION, context()) and retriever.version == FALLBACK_VERSION


def test_patching_the_module_client_function_reaches_the_default_search(monkeypatch):
    """시험의 "AWS를 부르지 않는다" 가드가 실제로 걸리는지 본다(기본 factory는 부를 때 모듈 함수를 찾는다)."""
    seen = []

    def fake(service, region, credentials, remaining):
        seen.append(service)
        raise RuntimeError("stop")

    monkeypatch.setattr(hybrid, "_boto_client", fake)
    with pytest.raises(hybrid.SemanticUnavailable) as caught:
        AuroraSemanticSearch(OIDC, environ=ENV)(QUESTION, time.monotonic() + 3.0)
    assert seen == ["sts"] and caught.value.step == "sts"


def test_a_thread_that_cannot_start_falls_back(monkeypatch, caplog):
    caplog.set_level(logging.INFO, logger="app.agent")

    def refuse(self):
        raise RuntimeError("can't start new thread")

    monkeypatch.setattr(threading.Thread, "start", refuse)
    retriever, found = retrieve(NOTES, FakeSemantic([hit(1, STORE, 0.9)]))
    assert found == search_notes(NOTES, QUESTION, context()) and retriever.version == FALLBACK_VERSION
    assert "reason=error step=thread " in caplog.text


def test_a_result_that_is_ready_is_used_even_when_the_note_read_passed_the_deadline():
    """Supabase 읽기가 3초를 넘겨도, 그사이 끝난 의미 검색 결과는 버리지 않는다."""
    done = threading.Event()

    class Semantic(FakeSemantic):
        def __call__(self, question, deadline):
            try:
                return super().__call__(question, deadline)
            finally:
                done.set()

    class SlowSupabase(FakeSupabase):
        def list_published_note_bodies(self):
            assert done.wait(5)
            now[0] += 10.0
            return super().list_published_note_bodies()

    now = [0.0]
    retriever = HybridRetriever(SlowSupabase(NOTES), Semantic([hit(1, CACHE, 0.9)]), clock=lambda: now[0])
    found = list(retriever.retrieve(USER, QUESTION, context()))
    assert retriever.version == RETRIEVAL_VERSION and CACHE in [p.text for p in found]


def test_the_unsigned_sts_client_needs_no_local_credentials(monkeypatch):
    """STS는 서명 없이 부른다. 자격증명이 어디에도 없어도(Vercel 함수와 같다) 클라이언트가 만들어진다."""
    for name in ("AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", "no-such-config-file")
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", "no-such-credentials-file")
    try:
        client = hybrid._boto_client("sts", "ap-northeast-1", None, 3.0)
    except Exception as error:  # noqa: BLE001
        pytest.fail(f"unsigned client creation failed: {type(error).__name__}")
    assert client.meta.config.retries["total_max_attempts"] == 1

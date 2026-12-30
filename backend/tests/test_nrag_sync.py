"""노트 동기화 작업(MEG-306 ②, Aurora 설계 v0.3 3.2·3.3·4.2절) L0 테스트.

합성 노트와 가짜 클라이언트(노트 API·Titan·Data API)로 맞추기 로직과 오류 처리를 본다. 소켓을 막는다.
실제 AWS·임베딩·DB·배포된 앱을 부르지 않는다. Data API가 vector 캐스팅을 실제로 받는지는 여기서 볼 수 없다.
"""

import io
import json
import socket
from pathlib import Path

import httpx
import pytest

from app.agent_note_search import note_chunks
from evals import note_retrieval as nr
from nrag_sync import clients, sync
from nrag_sync.__main__ import main

SNAPSHOT = Path(__file__).parent / "fixtures" / "nrag_dev" / "snapshot.json"
CLUSTER = "arn:aws:rds:ap-northeast-2:000000000000:cluster:fake-cluster"
SECRET = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:fake-writer"
ENV = {
    "NRAG_NOTES_API_URL": "https://app.example.test",
    "NRAG_CLUSTER_ARN": CLUSTER,
    "NRAG_SECRET_ARN": SECRET,
    "NRAG_DATABASE": "nrag_stg",
    "NRAG_REGION": "ap-northeast-2",
}


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def blocked(*args, **kwargs):
        raise AssertionError("network is blocked in this test")

    monkeypatch.setattr(socket.socket, "connect", blocked)


def note(note_id: int, body: str, *, title: str = "제목", revision: int = 1) -> dict:
    return {"id": note_id, "revision": revision, "title": title, "body_markdown": body}


NOTES = [
    note(1, "# 캐시\n\n캐시는 자주 쓰는 값을 가까이에 둔다.\n\n# TTL\n\nTTL은 유효 시간이다.", title="캐시 노트"),
    note(2, "# CIDR\n\nCIDR은 IP 주소 범위를 적는 방법이다.", title="네트워크 노트", revision=7),
]


class FakeDb:
    """표를 dict로 흉내 낸다. 키는 (note_id, text_hash), 값은 넣을 때의 행이다."""

    def __init__(self, rows=None, fail_on=None):
        self.rows = dict(rows or {})
        self.fail_on = fail_on  # ("insert" | "delete", 몇 번째 호출에서)
        self.calls = {"list": 0, "insert": 0, "delete": 0, "preflight": 0}
        self.log = []

    def _maybe_fail(self, kind):
        self.calls[kind] += 1
        if self.fail_on == (kind, self.calls[kind]):
            raise RuntimeError(f"secret detail {SECRET}")

    def preflight(self):
        self._maybe_fail("preflight")

    def list_existing(self):
        self.calls["list"] += 1
        return [sync.Existing(k[0], k[1], v["chunk_rule"], v["model_id"]) for k, v in sorted(self.rows.items())]

    def insert(self, item, vector_text):
        self._maybe_fail("insert")
        self.log.append(("insert", item.key))
        if item.key in self.rows:
            return 0
        self.rows[item.key] = {
            "chunk_index": item.chunk_index, "revision": item.revision, "chunk_rule": sync.CHUNK_RULE,
            "model_id": sync.MODEL_ID, "embedding": vector_text,
        }
        return 1

    def delete(self, note_id, text_hash):
        self._maybe_fail("delete")
        self.log.append(("delete", (note_id, text_hash)))
        return 1 if self.rows.pop((note_id, text_hash), None) is not None else 0


DEFAULT_VECTOR = object()


class FakeEmbedder:
    def __init__(self, fail_at=None, error=None, vector=DEFAULT_VECTOR):
        self.inputs = []
        self.fail_at, self.error, self.vector = fail_at, error, vector

    def embed(self, text):
        self.inputs.append(text)
        if self.fail_at == len(self.inputs):
            raise self.error
        vector = [0.0] * sync.DIMENSIONS if self.vector is DEFAULT_VECTOR else self.vector
        return vector, len(text)


class FakeClock:
    def __init__(self):
        self.now, self.sleeps = 0.0, []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def run_apply(notes, db, embedder=None, **kwargs):
    clock = FakeClock()
    kwargs.setdefault("max_calls", 100)
    report = sync.apply(sync.build_corpus(notes), db, embedder or FakeEmbedder(), clock=clock, sleep=clock.sleep,
                        **kwargs)
    return report


# --- ③·측정 도구와 맞춰야 하는 계약 ---


def test_contract_matches_measurement_tool():
    assert (sync.MODEL_ID, sync.REGION, sync.DIMENSIONS, sync.NORMALIZE) == (
        nr.MODEL_ID, nr.REGION, nr.DIMENSIONS, nr.NORMALIZE)
    assert sync.PASSAGE_FORMAT == nr.PASSAGE_FORMAT
    assert sync.CHUNK_RULE == "note-chunks-v1"
    assert sync.PRICE_PER_1K_TOKENS == nr.PRICE_PER_1K_TOKENS

    snapshot = nr.load_snapshot(SNAPSHOT)
    passages = {(p.note_id, nr.sha256(p.text)): p for p in reversed(nr.corpus(snapshot))}
    corpus = sync.build_corpus(snapshot["notes"])
    assert corpus.wanted
    assert {item.key for item in corpus.wanted} == set(passages)
    for item in corpus.wanted:
        passage = passages[item.key]
        assert item.input_text == nr.passage_input(passage)
        assert item.chunk_index == passage.index
        assert sync.reserved_tokens(item.input_text) == nr.reserved_tokens(item.input_text)


def test_text_hash_is_sha256_of_chunk_text():
    chunk = note_chunks(NOTES[1]["body_markdown"])[0]
    item = sync.build_corpus([NOTES[1]]).wanted[0]
    assert chunk.text == "CIDR은 IP 주소 범위를 적는 방법이다."
    assert len(item.text_hash) == 64 and item.text_hash == item.text_hash.lower()
    assert item.text_hash == sync.text_hash(chunk.text)
    assert item.input_text == "네트워크 노트\nCIDR\n\nCIDR은 IP 주소 범위를 적는 방법이다."
    assert (item.note_id, item.chunk_index, item.revision) == (2, 0, 7)


# --- 있어야 할 문단 ---


def test_duplicate_text_in_one_note_kept_once_and_counted():
    body = "# 가\n\n같은 문단이다.\n\n# 나\n\n같은 문단이다.\n\n# 다\n\n다른 문단이다."
    corpus = sync.build_corpus([note(1, body), note(2, "같은 문단이다.")])
    assert corpus.duplicates == 1
    assert [(item.note_id, item.chunk_index) for item in corpus.wanted] == [(1, 0), (1, 2), (2, 0)]
    # 남는 것은 처음 문단이다(절 이름 "가").
    assert corpus.wanted[0].input_text == "제목\n가\n\n같은 문단이다."
    # 다른 노트의 같은 원문은 따로 남는다.
    assert corpus.wanted[0].text_hash == corpus.wanted[2].text_hash


def test_untitled_notes_are_skipped_like_the_retriever():
    corpus = sync.build_corpus([note(1, "본문이다.", title="  "), note(2, "본문이다.")])
    assert (corpus.notes, corpus.skipped_notes, len(corpus.wanted)) == (2, 1, 1)


def test_too_long_input_is_skipped(monkeypatch):
    monkeypatch.setattr(sync, "MAX_INPUT_CHARS", 20)
    corpus = sync.build_corpus([note(1, "# 가\n\n짧다.\n\n# 나\n\n" + "긴 문단이다. " * 5)])
    assert (len(corpus.wanted), corpus.too_long) == (1, 1)


@pytest.mark.parametrize("row", [
    {"id": 1, "revision": 1, "title": "t"},
    {"id": "1", "revision": 1, "title": "t", "body_markdown": "b"},
    {"id": 1, "revision": True, "title": "t", "body_markdown": "b"},
    {"id": 0, "revision": 1, "title": "t", "body_markdown": "b"},
    "note",
])
def test_invalid_note_row_stops(row):
    with pytest.raises(sync.SyncError, match="notes_invalid_row"):
        sync.build_corpus([row])


# --- 맞추기: 추가·삭제·재실행 ---


def test_first_run_inserts_everything_then_rerun_does_nothing():
    db, embedder = FakeDb(), FakeEmbedder()
    first = run_apply(NOTES, db, embedder)
    assert (first["status"], first["to_add"], first["inserted"], first["embedding_calls"]) == ("completed", 3, 3, 3)
    assert (first["deleted"], first["remaining"], first["existing"]) == (0, 0, 0)
    assert first["input_tokens"] == sum(len(text) for text in embedder.inputs)
    assert len(db.rows) == 3
    snapshot = dict(db.rows)

    again_embedder = FakeEmbedder()
    again = run_apply(NOTES, db, again_embedder)
    assert (again["status"], again["to_add"], again["to_delete"], again["unchanged"]) == ("completed", 0, 0, 3)
    assert again_embedder.inputs == [] and db.rows == snapshot
    assert (db.calls["insert"], db.calls["delete"]) == (3, 0)


def test_edited_paragraph_is_replaced_and_others_untouched():
    db = FakeDb()
    run_apply(NOTES, db)
    before = dict(db.rows)
    edited = [note(1, "# 캐시\n\n캐시는 자주 쓰는 값을 가까이에 둔다.\n\n# TTL\n\nTTL은 만료까지 남은 시간이다.",
                   title="캐시 노트", revision=2), NOTES[1]]
    embedder = FakeEmbedder()
    report = run_apply(edited, db, embedder)
    assert (report["to_add"], report["to_delete"], report["unchanged"]) == (1, 1, 2)
    assert (report["inserted"], report["deleted"], report["embedding_calls"]) == (1, 1, 1)
    assert embedder.inputs == ["캐시 노트\nTTL\n\nTTL은 만료까지 남은 시간이다."]
    kept = set(before) & set(db.rows)
    assert len(kept) == 2 and all(db.rows[key] == before[key] for key in kept)
    assert {item.key for item in sync.build_corpus(edited).wanted} == set(db.rows)


def test_unpublished_note_rows_are_deleted_without_embedding():
    db = FakeDb()
    run_apply(NOTES, db)
    embedder = FakeEmbedder()
    report = run_apply(NOTES[:1], db, embedder)
    assert (report["deleted"], report["inserted"], embedder.inputs) == (1, 0, [])
    assert {key[0] for key in db.rows} == {1}


def test_rows_from_another_model_or_rule_are_replaced():
    db = FakeDb()
    run_apply(NOTES, db)
    keys = sorted(db.rows)
    db.rows[keys[0]]["model_id"] = "amazon.titan-embed-text-v1"
    db.rows[keys[1]]["chunk_rule"] = "note-chunks-v0"
    report = run_apply(NOTES, db)
    assert (report["stale"], report["to_replace"], report["to_delete"], report["to_add"], report["unchanged"]) == (
        2, 2, 0, 2, 1)
    assert (report["deleted"], report["inserted"]) == (2, 2)
    assert all((row["chunk_rule"], row["model_id"]) == (sync.CHUNK_RULE, sync.MODEL_ID) for row in db.rows.values())


def test_vector_is_passed_as_text_literal():
    db = FakeDb()
    vector = [0.5, -1e-05] + [0.0] * (sync.DIMENSIONS - 2)
    run_apply(NOTES[1:], db, FakeEmbedder(vector=vector))
    text = next(iter(db.rows.values()))["embedding"]
    assert text.startswith("[0.5,-1e-05,0.0,") and text.endswith(",0.0]")
    assert len(json.loads(text)) == sync.DIMENSIONS


# --- 호출 상한 ---


def test_max_calls_stops_as_partial_and_next_run_continues():
    db, embedder = FakeDb(), FakeEmbedder()
    first = run_apply(NOTES, db, embedder, max_calls=2)
    assert (first["status"], first["error"]) == ("partial", "max_calls_reached")
    assert (first["embedding_calls"], first["inserted"], first["remaining"]) == (2, 2, 1)
    assert sync.exit_code(first) == 3

    second = run_apply(NOTES, db, max_calls=2)
    assert (second["status"], second["embedding_calls"], second["inserted"], second["unchanged"]) == (
        "completed", 1, 1, 2)
    assert sync.exit_code(second) == 0 and len(db.rows) == 3


def test_max_calls_zero_only_deletes():
    db = FakeDb()
    run_apply(NOTES, db)
    embedder = FakeEmbedder()
    edited = [NOTES[0], note(2, "# CIDR\n\n새 문단이다.", title="네트워크 노트")]
    report = run_apply(edited, db, embedder, max_calls=0)
    assert (report["status"], report["deleted"], report["embedding_calls"], embedder.inputs) == ("partial", 1, 0, [])


@pytest.mark.parametrize("value", [-1, sync.MAX_CALLS_LIMIT + 1, True, 1.5])
def test_max_calls_out_of_range(value):
    with pytest.raises(sync.SyncError, match="max_calls_out_of_range"):
        run_apply(NOTES, FakeDb(), max_calls=value)


def test_embedding_calls_are_spaced():
    clock = FakeClock()
    sync.apply(sync.build_corpus(NOTES), FakeDb(), FakeEmbedder(), max_calls=10, clock=clock, sleep=clock.sleep)
    assert clock.sleeps == [sync.MIN_INTERVAL_SECONDS] * 2


# --- 오류 처리 ---


class FakeClientError(Exception):
    def __init__(self, code):
        super().__init__(f"An error occurred ({code}) for {SECRET}")
        self.response = {"Error": {"Code": code, "Message": f"role {SECRET} is not authorized"}}


def test_embed_error_stops_without_retry_and_keeps_earlier_rows():
    db = FakeDb()
    embedder = FakeEmbedder(fail_at=2, error=FakeClientError("ThrottlingException"))
    report = run_apply(NOTES, db, embedder)
    assert (report["status"], report["error"]) == ("failed", "ThrottlingException")
    assert (report["embedding_calls"], report["inserted"], report["remaining"]) == (2, 1, 2)
    assert len(embedder.inputs) == 2 and len(db.rows) == 1
    assert sync.exit_code(report) == 1
    # 실패한 호출은 사용량을 모르므로 예약 토큰으로 셈한다.
    reserved = sync.reserved_tokens(embedder.inputs[1])
    assert report["cost_estimate_usd"] == sync._usd(sync.cost_usd(len(embedder.inputs[0]) + reserved))
    assert SECRET not in json.dumps(report, ensure_ascii=False)


@pytest.mark.parametrize("vector", [
    [0.0] * 10, [float("nan")] * 1024, ["0"] * 1024, None, [True] * 1024,
])
def test_invalid_embedding_is_not_inserted(vector):
    db = FakeDb()
    report = run_apply(NOTES, db, FakeEmbedder(vector=vector))
    assert (report["status"], report["error"], report["inserted"]) == ("failed", "embed_invalid_response", 0)
    assert db.rows == {}


def test_db_error_reports_code_only():
    db = FakeDb(fail_on=("insert", 2))
    report = run_apply(NOTES, db)
    assert (report["status"], report["error"], report["inserted"]) == ("failed", "RuntimeError", 1)
    assert SECRET not in json.dumps(report, ensure_ascii=False)

    db = FakeDb(fail_on=("delete", 1))
    db.rows = {(9, "a" * 64): {"chunk_rule": sync.CHUNK_RULE, "model_id": sync.MODEL_ID}}
    embedder = FakeEmbedder()
    report = run_apply(NOTES, db, embedder)
    # 지우기가 실패하면 임베딩을 시작하지 않는다.
    assert (report["status"], report["error"], embedder.inputs) == ("failed", "RuntimeError", [])


def test_error_code_never_returns_message_text():
    assert sync.error_code(FakeClientError("AccessDeniedException")) == "AccessDeniedException"
    assert sync.error_code(FakeClientError("bad code with spaces")) == "FakeClientError"
    assert sync.error_code(sync.SyncError("note_http_401")) == "note_http_401"
    assert sync.error_code(sync.SyncError(f"leak {SECRET}")) == "UnknownError"


def _many_rows(count):
    return {(50, f"{index:064x}"): {"chunk_rule": sync.CHUNK_RULE, "model_id": sync.MODEL_ID} for index in range(count)}


def test_large_delete_is_blocked_unless_allowed():
    db = FakeDb(_many_rows(40))
    embedder = FakeEmbedder()
    report = run_apply(NOTES, db, embedder)
    assert (report["status"], report["error"]) == ("failed", "delete_ratio_over_limit")
    assert (report["to_delete"], report["deleted"], embedder.inputs, len(db.rows)) == (40, 0, [], 40)

    allowed = run_apply(NOTES, db, allow_large_delete=True)
    assert (allowed["status"], allowed["deleted"], allowed["inserted"]) == ("completed", 40, 3)


def _extra_rows(db, count):
    for index in range(count):
        db.rows[(60, f"{index:064x}")] = {"chunk_rule": sync.CHUNK_RULE, "model_id": sync.MODEL_ID}


def test_delete_guard_floor_and_ratio():
    # 행이 적은 표: 비율은 넘지만 MIN_GUARDED_DELETES 이하라 지운다.
    report = run_apply(NOTES, FakeDb(_many_rows(sync.MIN_GUARDED_DELETES)))
    assert (report["status"], report["deleted"]) == ("completed", sync.MIN_GUARDED_DELETES)
    blocked = run_apply(NOTES, FakeDb(_many_rows(sync.MIN_GUARDED_DELETES + 1)))
    assert (blocked["status"], blocked["error"], blocked["deleted"]) == ("failed", "delete_ratio_over_limit", 0)

    # 행이 많은 표(문단 60개): 20개를 넘어도 절반 이하면 지우고, 절반을 넘으면 멈춘다.
    big = [note(1, "\n\n".join(f"# 절 {index}\n\n문단 {index}이다." for index in range(60)))]
    db = FakeDb()
    assert run_apply(big, db)["inserted"] == 60
    _extra_rows(db, 60)  # 120행 가운데 60개 삭제 = 정확히 절반
    half = run_apply(big, db)
    assert (half["status"], half["to_delete"], half["deleted"], len(db.rows)) == ("completed", 60, 60, 60)
    _extra_rows(db, 61)  # 121행 가운데 61개 삭제 = 절반 초과
    over = run_apply(big, db)
    assert (over["status"], over["error"], over["deleted"], len(db.rows)) == (
        "failed", "delete_ratio_over_limit", 0, 121)


@pytest.mark.parametrize("rows", [1, 40])
def test_empty_notes_never_wipe_the_table(rows):
    # 공개 문단이 0개면 행이 몇 개든 멈춘다(노트 API 주소·응답이 잘못된 경우).
    db = FakeDb(_many_rows(rows))
    embedder = FakeEmbedder()
    report = run_apply([], db, embedder)
    assert (report["status"], report["error"], len(db.rows)) == ("failed", "no_public_paragraphs", rows)
    assert (db.calls["delete"], embedder.inputs) == (0, [])
    # 제목이 빈 노트뿐이어도 같다.
    assert run_apply([note(1, "본문이다.", title="")], db)["error"] == "no_public_paragraphs"

    allowed = run_apply([], db, allow_large_delete=True)
    assert (allowed["status"], allowed["deleted"], db.rows) == ("completed", rows, {})


def test_empty_notes_and_empty_table_complete():
    report = run_apply([], FakeDb())
    assert (report["status"], report["to_add"], report["to_delete"]) == ("completed", 0, 0)


def test_duplicate_db_keys_stop():
    row = sync.Existing(1, "a" * 64, sync.CHUNK_RULE, sync.MODEL_ID)
    with pytest.raises(sync.SyncError, match="db_duplicate_key"):
        sync.make_plan([], [row, row])


# --- 보고에 원문이 없다 ---


def test_reports_hold_counts_only():
    corpus = sync.build_corpus(NOTES)
    db = FakeDb()
    reports = [sync.dry_run_report(corpus), sync.plan_report(corpus, db), run_apply(NOTES, db)]
    dumped = json.dumps(reports, ensure_ascii=False)
    for text in ("캐시", "TTL은", "CIDR", "네트워크 노트", "유효 시간"):
        assert text not in dumped
    assert reports[0]["max_embedding_calls"] == 3 and reports[1]["to_add"] == 3
    assert reports[0]["reserved_cost_usd"] == sync._usd(
        sync.cost_usd(sum(sync.reserved_tokens(item.input_text) for item in corpus.wanted)))
    assert db.calls["list"] == 2 and db.calls["insert"] == 3


def test_plan_report_does_not_write():
    db = FakeDb()
    report = sync.plan_report(sync.build_corpus(NOTES), db)
    assert (report["mode"], report["to_add"], report["to_delete"]) == ("plan", 3, 0)
    assert (db.calls["insert"], db.calls["delete"], db.rows) == (0, 0, {})


# --- 공개 노트 API ---


def notes_api(handler, **kwargs):
    seen = []

    def wrapped(request):
        seen.append(request)
        return handler(request)

    clock = FakeClock()
    client = httpx.Client(transport=httpx.MockTransport(wrapped), follow_redirects=False)
    api = clients.NotesApi("https://app.example.test/", client, clock=clock, sleep=clock.sleep, **kwargs)
    return api, seen, clock


def public_handler(request):
    if request.url.path == "/api/notes":
        return httpx.Response(200, json={"subjects": [], "notes": [{"id": 2, "title": "x"}, {"id": 1, "title": "y"}]})
    note_id = int(request.url.path.rsplit("/", 1)[1])
    row = NOTES[note_id - 1]
    return httpx.Response(200, json={**row, "images": {}, "glossary_spans": [], "studied_on": None})


def test_notes_api_reads_list_then_each_note_without_credentials():
    api, seen, clock = notes_api(public_handler)
    assert api.read_public_notes() == NOTES
    assert [request.url.path for request in seen] == ["/api/notes", "/api/notes/1", "/api/notes/2"]
    assert all(request.url.host == "app.example.test" and not request.url.query for request in seen)
    assert all("cookie" not in request.headers and "authorization" not in request.headers for request in seen)
    assert (api.requests, api.gone) == (3, 0)
    assert clock.sleeps == [clients.NOTES_MIN_INTERVAL_SECONDS] * 2


def test_note_gone_between_list_and_read_is_skipped():
    def handler(request):
        return httpx.Response(404, json={"error": {"code": "not_found"}}) if request.url.path.endswith("/2") \
            else public_handler(request)

    api, _, _ = notes_api(handler)
    assert api.read_public_notes() == NOTES[:1]
    assert api.gone == 1


@pytest.mark.parametrize(("status", "body", "code"), [
    (401, "<html>login</html>", "notes_list_http_401"),
    (302, "", "notes_list_http_302"),
    (500, "{}", "notes_list_http_500"),
    (200, "<html>", "notes_list_not_json"),
    (200, "[]", "notes_list_invalid_shape"),
    (200, '{"notes": [{"id": "1"}]}', "notes_list_invalid_shape"),
    (200, '{"notes": [{"id": 1}, {"id": 1}]}', "notes_list_duplicate_id"),
])
def test_notes_list_errors_stop_with_fixed_code(status, body, code):
    api, _, _ = notes_api(lambda request: httpx.Response(status, text=body))
    with pytest.raises(sync.SyncError) as error:
        api.read_public_notes()
    assert str(error.value) == code


@pytest.mark.parametrize(("status", "payload", "code"), [
    (500, {}, "note_http_500"),
    (403, {}, "note_http_403"),
    (200, {"id": 9, "revision": 1, "title": "t", "body_markdown": "b"}, "note_invalid_shape"),
    (200, {"id": 1, "revision": 1, "title": "t"}, "note_invalid_shape"),
    (200, {"id": 1, "revision": "1", "title": "t", "body_markdown": "b"}, "note_invalid_shape"),
])
def test_one_unreadable_note_stops_the_whole_read(status, payload, code):
    def handler(request):
        return public_handler(request) if request.url.path == "/api/notes" else httpx.Response(status, json=payload)

    api, _, _ = notes_api(handler)
    with pytest.raises(sync.SyncError) as error:
        api.read_public_notes()
    assert str(error.value) == code


def test_rate_limited_request_waits_once_then_fails():
    answers = iter([httpx.Response(429, headers={"retry-after": "7"}), httpx.Response(200, json={"notes": []})])
    api, seen, clock = notes_api(lambda request: next(answers))
    assert api.list_note_ids() == []
    assert len(seen) == 2 and 7 in clock.sleeps

    api, seen, clock = notes_api(lambda request: httpx.Response(429, headers={"retry-after": "9999"}))
    with pytest.raises(sync.SyncError, match="notes_list_http_429"):
        api.list_note_ids()
    assert len(seen) == 2 and clients.MAX_RETRY_AFTER_SECONDS in clock.sleeps


def test_connection_error_has_fixed_code():
    def handler(request):
        raise httpx.ConnectError("could not resolve app.example.test")

    api, _, _ = notes_api(handler)
    with pytest.raises(sync.SyncError) as error:
        api.list_note_ids()
    assert str(error.value) == "notes_list_request_failed"


@pytest.mark.parametrize(("value", "expected"), [
    ("https://app.example.test", "https://app.example.test"),
    (" https://app.example.test/ ", "https://app.example.test"),
    ("http://localhost:8000", "http://localhost:8000"),
])
def test_notes_base_url_accepts_origin_only(value, expected):
    assert clients.notes_base_url(value) == expected


@pytest.mark.parametrize(("value", "code"), [
    ("http://app.example.test", "notes_url_not_https"),
    ("https://app.example.test/api/notes", "notes_url_has_path"),
    ("https://app.example.test?x=1", "notes_url_has_path"),
    ("https://user:pw@app.example.test", "notes_url_invalid"),
    ("app.example.test", "notes_url_invalid"),
    ("ftp://app.example.test", "notes_url_invalid"),
    ("https://app.example.test:port", "notes_url_invalid"),
    ("", "notes_url_invalid"),
])
def test_notes_base_url_rejects(value, code):
    with pytest.raises(sync.SyncError) as error:
        clients.notes_base_url(value)
    assert str(error.value) == code


# --- Titan·Data API 요청 모양 ---


class FakeBody:
    def __init__(self, payload):
        self._payload = payload

    def read(self):
        return self._payload


class FakeBedrock:
    def __init__(self, payload):
        self.payload, self.calls = payload, []

    def invoke_model(self, **kwargs):
        self.calls.append(kwargs)
        return {"body": FakeBody(self.payload)}


def test_titan_request_matches_measurement_settings():
    payload = json.dumps({"embedding": [0.25] * 1024, "inputTextTokenCount": 12}).encode()
    bedrock = FakeBedrock(payload)
    vector, tokens = clients.TitanEmbedder(bedrock).embed("제목\n절\n\n문단")
    assert (len(vector), vector[0], tokens) == (1024, 0.25, 12)
    call = bedrock.calls[0]
    assert call["modelId"] == "amazon.titan-embed-text-v2:0"
    assert json.loads(call["body"]) == {"inputText": "제목\n절\n\n문단", "dimensions": 1024, "normalize": True}


@pytest.mark.parametrize("payload", [
    b"not json", b"[]", json.dumps({"embedding": [0.1] * 3, "inputTextTokenCount": 1}).encode(),
    json.dumps({"embedding": [0.1] * 1024}).encode(),
    json.dumps({"embedding": [0.1] * 1024, "inputTextTokenCount": -1}).encode(),
])
def test_titan_invalid_response(payload):
    with pytest.raises(sync.SyncError, match="embed_invalid_response"):
        clients.TitanEmbedder(FakeBedrock(payload)).embed("x")


class FakeRdsData:
    def __init__(self, pages=None, updated=1):
        self.pages, self.updated, self.calls = list(pages or []), updated, []

    def execute_statement(self, **kwargs):
        self.calls.append(kwargs)
        if kwargs["sql"].startswith("SELECT"):
            return {"records": self.pages.pop(0)}
        return {"numberOfRecordsUpdated": self.updated}


def record(note_id, text_hash, rule=sync.CHUNK_RULE, model=sync.MODEL_ID):
    return [{"longValue": note_id}, {"stringValue": text_hash}, {"stringValue": rule}, {"stringValue": model}]


def test_data_api_insert_casts_text_to_vector():
    rds = FakeRdsData()
    api = clients.DataApi(CLUSTER, SECRET, "nrag_stg", rds)
    item = sync.build_corpus(NOTES[1:]).wanted[0]
    assert api.insert(item, "[0.5,0.25]") == 1
    call = rds.calls[0]
    assert (call["resourceArn"], call["secretArn"], call["database"]) == (CLUSTER, SECRET, "nrag_stg")
    assert "CAST(:embedding AS vector)" in call["sql"] and "ON CONFLICT (note_id, text_hash) DO NOTHING" in call["sql"]
    assert "UPDATE" not in call["sql"].replace("DO NOTHING", "")
    values = {p["name"]: p["value"] for p in call["parameters"]}
    assert values == {
        "note_id": {"longValue": 2}, "chunk_index": {"longValue": 0}, "revision": {"longValue": 7},
        "text_hash": {"stringValue": item.text_hash}, "chunk_rule": {"stringValue": "note-chunks-v1"},
        "model_id": {"stringValue": "amazon.titan-embed-text-v2:0"}, "embedding": {"stringValue": "[0.5,0.25]"},
    }
    # 원문·제목은 어떤 문장에도 실리지 않는다(AC-14).
    assert "CIDR" not in json.dumps(call, ensure_ascii=False)


def test_data_api_delete_and_conflict_counts():
    rds = FakeRdsData(updated=0)
    api = clients.DataApi(CLUSTER, SECRET, "nrag_prd", rds)
    assert api.delete(3, "b" * 64) == 0
    call = rds.calls[0]
    assert call["sql"] == "DELETE FROM public.nrag_chunk WHERE note_id = :note_id AND text_hash = :text_hash"
    assert {p["name"]: p["value"] for p in call["parameters"]} == {
        "note_id": {"longValue": 3}, "text_hash": {"stringValue": "b" * 64}}
    assert api.statements == 1


def test_data_api_reads_keys_in_pages(monkeypatch):
    monkeypatch.setattr(clients, "PAGE_SIZE", 2)
    pages = [[record(1, "a" * 64), record(1, "b" * 64 + "  ")], [record(2, "c" * 64, model="other")]]
    rds = FakeRdsData(pages)
    rows = clients.DataApi(CLUSTER, SECRET, "nrag_stg", rds).list_existing()
    assert [(row.note_id, row.text_hash, row.model_id) for row in rows] == [
        (1, "a" * 64, sync.MODEL_ID), (1, "b" * 64, sync.MODEL_ID), (2, "c" * 64, "other")]
    offsets = [{p["name"]: p["value"]["longValue"] for p in call["parameters"]} for call in rds.calls]
    assert offsets == [{"limit": 2, "offset": 0}, {"limit": 2, "offset": 2}]
    assert all("embedding" not in call["sql"] for call in rds.calls)


def test_data_api_full_last_page_reads_one_more(monkeypatch):
    monkeypatch.setattr(clients, "PAGE_SIZE", 1)
    rds = FakeRdsData([[record(1, "a" * 64)], []])
    assert len(clients.DataApi(CLUSTER, SECRET, "nrag_stg", rds).list_existing()) == 1
    assert len(rds.calls) == 2


def test_data_api_stops_instead_of_reading_partially(monkeypatch):
    monkeypatch.setattr(clients, "PAGE_SIZE", 1)
    monkeypatch.setattr(clients, "MAX_PAGES", 2)
    rds = FakeRdsData([[record(1, "a" * 64)], [record(1, "b" * 64)]])
    with pytest.raises(sync.SyncError, match="db_too_many_rows"):
        clients.DataApi(CLUSTER, SECRET, "nrag_stg", rds).list_existing()


@pytest.mark.parametrize("bad", [
    [{"stringValue": "1"}, {"stringValue": "a"}, {"stringValue": "r"}, {"stringValue": "m"}],
    [{"longValue": 1}, {"isNull": True}, {"stringValue": "r"}, {"stringValue": "m"}],
    [{"longValue": 1}],
])
def test_data_api_invalid_row(bad):
    with pytest.raises(sync.SyncError, match="db_invalid_row"):
        clients.DataApi(CLUSTER, SECRET, "nrag_stg", FakeRdsData([[bad]])).list_existing()


# --- 실행 진입점 ---


class FakeNotes:
    requests, gone = 3, 0

    def __init__(self, notes=NOTES):
        self._notes = notes

    def read_public_notes(self):
        return self._notes


def run_main(argv, env=ENV, **fakes):
    out = io.StringIO()
    fakes.setdefault("notes_api", FakeNotes())
    code = main(argv, env=env, out=out, **fakes)
    return code, json.loads(out.getvalue()), out.getvalue()


def test_dry_run_needs_no_aws_settings_and_builds_no_aws_client(monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("dry-run must not build an AWS client")

    monkeypatch.setattr(clients, "_boto_client", forbidden)
    code, report, text = run_main([], env={"NRAG_NOTES_API_URL": "https://app.example.test"})
    assert code == 0
    assert (report["mode"], report["paragraphs"], report["max_embedding_calls"]) == ("dry-run", 3, 3)
    assert (report["notes"], report["duplicates"], report["notes_requests"]) == (2, 0, 3)
    assert "캐시" not in text and "arn:" not in text


def test_plan_and_apply_through_main():
    db = FakeDb()
    code, report, text = run_main(["--mode", "plan"], database=db)
    assert (code, report["to_add"], report["database"], db.rows) == (0, 3, "nrag_stg", {})

    embedder = FakeEmbedder()
    code, report, text = run_main(["--mode", "apply", "--max-calls", "2", "--run-id", "NRAG-SYNC-STG-1"],
                                  database=db, embedder=embedder)
    assert (code, report["status"], report["inserted"], report["run_id"]) == (3, "partial", 2, "NRAG-SYNC-STG-1")
    assert "arn:" not in text and CLUSTER not in text and "캐시" not in text

    code, report, _ = run_main(["--mode", "apply", "--max-calls", "5", "--run-id", "NRAG-SYNC-STG-2"],
                               database=db, embedder=FakeEmbedder())
    assert (code, report["status"], report["inserted"], len(db.rows)) == (0, "completed", 1, 3)


@pytest.mark.parametrize(("argv", "env_change", "error"), [
    (["--mode", "apply", "--run-id", "r1"], {}, "max_calls_required"),
    (["--mode", "apply", "--max-calls", "5"], {}, "run_id_required"),
    (["--mode", "apply", "--max-calls", "5", "--run-id", "bad id"], {}, "run_id_required"),
    (["--mode", "plan"], {"NRAG_SECRET_ARN": ""}, "missing_NRAG_SECRET_ARN"),
    (["--mode", "plan"], {"NRAG_CLUSTER_ARN": " "}, "missing_NRAG_CLUSTER_ARN"),
    (["--mode", "plan"], {"NRAG_DATABASE": "postgres"}, "database_not_allowed"),
    (["--mode", "plan"], {"NRAG_REGION": "ap-northeast-1"}, "region_not_allowed"),
])
def test_config_errors_exit_2_before_any_call(argv, env_change, error, monkeypatch):
    class Unused:
        requests = gone = 0

        def read_public_notes(self):
            raise AssertionError("notes API must not be called on a config error")

    monkeypatch.setattr(clients, "_boto_client", lambda *args, **kwargs: object())
    code, report, text = run_main(argv, env={**ENV, **env_change}, notes_api=Unused())
    assert (code, report["status"], report["error"]) == (2, "failed", error)
    assert "arn:" not in text


def test_missing_notes_url_and_bad_max_calls_exit_2():
    out = io.StringIO()
    assert main([], env={}, out=out) == 2
    assert json.loads(out.getvalue())["error"] == "missing_NRAG_NOTES_API_URL"

    code, report, _ = run_main(["--mode", "apply", "--max-calls", "1001", "--run-id", "r1"], database=FakeDb())
    assert (code, report["error"]) == (2, "max_calls_out_of_range")


def test_notes_api_failure_exits_1_without_touching_db():
    class Broken:
        requests = gone = 0

        def read_public_notes(self):
            raise sync.SyncError("note_http_401")

    db = FakeDb(_many_rows(3))
    code, report, _ = run_main(["--mode", "apply", "--max-calls", "5", "--run-id", "r1"], database=db,
                               notes_api=Broken(), embedder=FakeEmbedder())
    assert (code, report["error"], len(db.rows), db.calls["list"]) == (1, "note_http_401", 3, 0)


def test_unexpected_error_prints_code_only():
    class Exploding:
        requests = gone = 0

        def read_public_notes(self):
            raise RuntimeError(f"boom {SECRET}")

    code, report, text = run_main([], notes_api=Exploding())
    assert (code, report["error"]) == (1, "RuntimeError")
    assert SECRET not in text


# --- 독립 리뷰 뒤에 더한 확인 ---


def test_stale_wanted_row_is_kept_until_its_new_embedding_arrives():
    db = FakeDb()
    run_apply(NOTES, db)
    for row in db.rows.values():
        row["model_id"] = "amazon.titan-embed-text-v1"
    before = dict(db.rows)
    db.log.clear()

    failed = run_apply(NOTES, db, FakeEmbedder(fail_at=1, error=FakeClientError("ThrottlingException")))
    assert (failed["status"], failed["to_replace"], failed["to_delete"], failed["deleted"]) == ("failed", 3, 0, 0)
    assert db.rows == before and db.log == []

    done = run_apply(NOTES, db)
    assert (done["status"], done["deleted"], done["inserted"]) == ("completed", 3, 3)
    kinds = [kind for kind, _ in db.log]
    assert kinds == ["delete", "insert"] * 3
    assert all(db.log[i][1] == db.log[i + 1][1] for i in (0, 2, 4))
    assert all(row["model_id"] == sync.MODEL_ID for row in db.rows.values())


def test_model_change_does_not_trip_the_delete_guard():
    notes = [note(1, "\n\n".join(f"# 절 {i}\n\n문단 {i}이다." for i in range(30)))]
    db = FakeDb()
    run_apply(notes, db)
    for row in db.rows.values():
        row["chunk_rule"] = "note-chunks-v0"
    report = run_apply(notes, db, max_calls=10)
    assert (report["status"], report["error"], report["to_delete"], report["to_replace"]) == (
        "partial", "max_calls_reached", 0, 30)
    assert (report["deleted"], report["inserted"], len(db.rows)) == (10, 10, 30)


def test_preflight_runs_before_any_embedding_and_stops_on_failure():
    db, embedder = FakeDb(fail_on=("preflight", 1)), FakeEmbedder()
    report = run_apply(NOTES, db, embedder)
    assert (report["status"], report["error"], embedder.inputs) == ("failed", "RuntimeError", [])
    # 넣을 것이 없으면 확인 문장도 돌리지 않는다.
    db = FakeDb()
    run_apply(NOTES, db)
    run_apply(NOTES, db)
    assert db.calls["preflight"] == 1


def test_plan_runs_preflight():
    db = FakeDb()
    sync.plan_report(sync.build_corpus(NOTES), db)
    assert db.calls["preflight"] == 1


class FakePreflight:
    def __init__(self, response):
        self.response, self.calls = response, []

    def execute_statement(self, **kwargs):
        self.calls.append(kwargs)
        return self.response


def test_data_api_preflight_checks_dimensions_without_writing():
    rds = FakePreflight({"records": [[{"longValue": 1024}, {"longValue": 0}]]})
    clients.DataApi(CLUSTER, SECRET, "nrag_stg", rds).preflight()
    call = rds.calls[0]
    assert call["sql"].startswith("SELECT vector_dims(CAST(:embedding AS vector))")
    assert "INSERT" not in call["sql"] and "DELETE" not in call["sql"]
    values = {p["name"]: p["value"] for p in call["parameters"]}
    assert len(json.loads(values["embedding"]["stringValue"])) == 1024
    assert values["text_hash"] == {"stringValue": "0" * 64}


@pytest.mark.parametrize("response", [
    {"records": [[{"longValue": 3}, {"longValue": 0}]]}, {"records": []}, {}, {"records": [[{"isNull": True}]]},
])
def test_data_api_preflight_invalid(response):
    with pytest.raises(sync.SyncError, match="db_preflight_invalid"):
        clients.DataApi(CLUSTER, SECRET, "nrag_stg", FakePreflight(response)).preflight()


@pytest.mark.parametrize("response", [
    httpx.Response(404, text="<html>not found</html>"),
    httpx.Response(404, json={"error": {"code": "something_else"}}),
    httpx.Response(404, json=[]),
])
def test_404_that_is_not_the_app_not_found_stops(response):
    def handler(request):
        return public_handler(request) if request.url.path == "/api/notes" else response

    api, _, _ = notes_api(handler)
    with pytest.raises(sync.SyncError) as error:
        api.read_public_notes()
    assert str(error.value) == "note_http_404" and api.gone == 0


def test_list_at_the_row_cap_is_treated_as_truncated(monkeypatch):
    monkeypatch.setattr(clients, "MAX_NOTES", 3)
    rows = [{"id": i} for i in (1, 2, 3)]
    api, _, _ = notes_api(lambda request: httpx.Response(200, json={"notes": rows}))
    with pytest.raises(sync.SyncError, match="notes_list_too_long"):
        api.list_note_ids()
    api, _, _ = notes_api(lambda request: httpx.Response(200, json={"notes": rows[:2]}))
    assert api.list_note_ids() == [1, 2]


def test_null_title_is_read_as_untitled_and_skipped():
    def handler(request):
        if request.url.path == "/api/notes":
            return httpx.Response(200, json={"notes": [{"id": 1}]})
        return httpx.Response(200, json={"id": 1, "revision": 1, "title": None, "body_markdown": "b"})

    api, _, _ = notes_api(handler)
    notes = api.read_public_notes()
    assert notes == [{"id": 1, "revision": 1, "title": "", "body_markdown": "b"}]
    corpus = sync.build_corpus(notes)
    assert (corpus.skipped_notes, corpus.wanted) == (1, [])


def test_non_ascii_retry_after_falls_back_to_the_cap():
    answers = iter([httpx.Response(429, headers=[(b"retry-after", bytes([0xB2]))]), httpx.Response(200, json={"notes": []})])
    api, _, clock = notes_api(lambda request: next(answers))
    assert api.list_note_ids() == []
    assert clients.MAX_RETRY_AFTER_SECONDS in clock.sleeps


def test_default_clients_do_not_retry_embeddings_or_follow_redirects(monkeypatch):
    seen = []

    def fake_boto(service, region, **kwargs):
        seen.append((service, region, kwargs))
        return object()

    monkeypatch.setattr(clients, "_boto_client", fake_boto)
    clients.TitanEmbedder()
    clients.DataApi(CLUSTER, SECRET, "nrag_stg")
    assert seen[0][:2] == ("bedrock-runtime", "ap-northeast-2") and seen[0][2]["attempts"] == 1
    assert seen[1][:2] == ("rds-data", "ap-northeast-2")
    api = clients.NotesApi("https://app.example.test")
    assert api._client.follow_redirects is False
    assert "authorization" not in api._client.headers and "cookie" not in api._client.headers


# --- Vercel 배포 보호 우회 토큰 ---

BYPASS = "fake-bypass-token-0123456789abcd"


def test_bypass_header_is_sent_only_when_a_token_is_set():
    api, seen, _ = notes_api(public_handler, bypass_token=BYPASS)
    assert api.read_public_notes() == NOTES and api.bypass is True
    assert len(seen) == 3
    assert all(request.headers["x-vercel-protection-bypass"] == BYPASS for request in seen)
    # AWS 스테이징 nginx의 우회 헤더(MEG-344)에도 같은 값을 붙인다.
    assert all(request.headers["x-staging-access"] == BYPASS for request in seen)
    assert all(request.url.host == "app.example.test" and not request.url.query for request in seen)
    assert all("x-vercel-set-bypass-cookie" not in request.headers and "cookie" not in request.headers
               for request in seen)

    for empty in (None, "", "   "):
        api, seen, _ = notes_api(public_handler, bypass_token=empty)
        api.read_public_notes()
        assert api.bypass is False
        assert all("x-vercel-protection-bypass" not in request.headers for request in seen)
        assert all("x-staging-access" not in request.headers for request in seen)


def test_bypass_token_is_not_a_client_default_header():
    api = clients.NotesApi("https://app.example.test", bypass_token=BYPASS)
    assert "x-vercel-protection-bypass" not in api._client.headers
    assert "x-staging-access" not in api._client.headers


def test_redirect_is_not_followed_so_the_token_stays_on_the_notes_host():
    hosts = []

    def handler(request):
        hosts.append(request.url.host)
        return httpx.Response(302, headers={"location": "https://other.example.test/api/notes"})

    # 클라이언트가 리다이렉트를 따르게 만들어져 있어도 요청마다 끈다.
    client = httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True)
    clock = FakeClock()
    api = clients.NotesApi("https://app.example.test", client, bypass_token=BYPASS, clock=clock, sleep=clock.sleep)
    with pytest.raises(sync.SyncError) as error:
        api.read_public_notes()
    assert str(error.value) == "notes_list_http_302" and hosts == ["app.example.test"]


@pytest.mark.parametrize("response", [
    httpx.Response(302, headers={"location": "https://vercel.com/sso-api?url=x&nonce=y"}),
    httpx.Response(401, headers={"set-cookie": "_vercel_sso_nonce=abc; Path=/; Secure"}, json={}),
    httpx.Response(307, headers={"location": "https://sso.vercel.com/login"}),
])
def test_vercel_protection_block_has_its_own_code(response):
    api, seen, _ = notes_api(lambda request: response, bypass_token=BYPASS)
    with pytest.raises(sync.SyncError) as error:
        api.read_public_notes()
    assert str(error.value) == "notes_list_vercel_protection_token_rejected" and len(seen) == 1
    api, _, _ = notes_api(lambda request: response)
    with pytest.raises(sync.SyncError) as error:
        api.read_public_notes()
    assert str(error.value) == "notes_list_vercel_protection"


def test_vercel_protection_on_a_single_note_stops_instead_of_counting_it_gone():
    blocked = httpx.Response(401, headers={"set-cookie": "_vercel_sso_nonce=abc"}, json={})

    def handler(request):
        return public_handler(request) if request.url.path == "/api/notes" else blocked

    api, _, _ = notes_api(handler)
    with pytest.raises(sync.SyncError) as error:
        api.read_public_notes()
    assert str(error.value) == "note_vercel_protection"
    assert api.gone == 0


def test_plain_redirect_or_401_keeps_the_http_code():
    api, _, _ = notes_api(lambda request: httpx.Response(302, headers={"location": "https://evilvercel.com/x"}))
    with pytest.raises(sync.SyncError, match="notes_list_http_302"):
        api.list_note_ids()
    api, _, _ = notes_api(lambda request: httpx.Response(401, json={}))
    with pytest.raises(sync.SyncError, match="notes_list_http_401"):
        api.list_note_ids()


@pytest.mark.parametrize("value", ["short", "has space in the token value", "line\nbreak-in-token-value",
                                   "x" * 129, "non-ascii-é-token-value"])
def test_invalid_bypass_token_stops_without_echoing_it(value):
    with pytest.raises(sync.SyncError) as error:
        clients.NotesApi("https://app.example.test", bypass_token=value)
    assert str(error.value) == "notes_bypass_token_invalid"


def test_bypass_token_is_refused_over_plain_http():
    with pytest.raises(sync.SyncError, match="notes_bypass_token_needs_https"):
        clients.NotesApi("http://localhost:8000", bypass_token=BYPASS)


def test_main_passes_the_token_to_the_notes_client_and_never_prints_it(monkeypatch):
    made = {}

    class Recorder(FakeNotes):
        def __init__(self, base_url, *, bypass_token=None):
            super().__init__()
            made["url"], made["token"] = base_url, bypass_token
            self.bypass = bool(bypass_token)

    monkeypatch.setattr("nrag_sync.__main__.NotesApi", Recorder)
    out = io.StringIO()
    assert main(["--mode", "dry-run"], env={**ENV, "NRAG_NOTES_BYPASS_TOKEN": BYPASS}, out=out) == 0
    assert made == {"url": ENV["NRAG_NOTES_API_URL"], "token": BYPASS}
    report = json.loads(out.getvalue())
    assert report["notes_bypass"] is True and BYPASS not in out.getvalue()

    out = io.StringIO()
    assert main(["--mode", "dry-run"], env=ENV, out=out) == 0
    assert made["token"] is None and json.loads(out.getvalue())["notes_bypass"] is False


def test_main_reports_a_bad_token_as_a_config_error_without_the_value(capsys):
    out = io.StringIO()
    bad = "bad token value with spaces"
    assert main(["--mode", "dry-run"], env={**ENV, "NRAG_NOTES_BYPASS_TOKEN": bad}, out=out) == 2
    assert json.loads(out.getvalue())["error"] == "notes_bypass_token_invalid"
    captured = capsys.readouterr()
    assert bad not in out.getvalue() + captured.out + captured.err


def test_rate_limit_retry_sends_the_bypass_header_again():
    answers = iter([httpx.Response(429, headers={"retry-after": "1"}), httpx.Response(200, json={"notes": []})])
    api, seen, _ = notes_api(lambda request: next(answers), bypass_token=BYPASS)
    assert api.list_note_ids() == []
    assert [request.headers.get("x-vercel-protection-bypass") for request in seen] == [BYPASS, BYPASS]


def test_connection_failure_reports_a_fixed_code_without_the_token(monkeypatch, capsys):
    def handler(request):
        raise httpx.ConnectError(f"cannot connect with {request.headers['x-vercel-protection-bypass']}", request=request)

    client = httpx.Client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr("nrag_sync.__main__.NotesApi",
                        lambda url, *, bypass_token=None: clients.NotesApi(url, client, bypass_token=bypass_token))
    out = io.StringIO()
    assert main(["--mode", "dry-run"], env={**ENV, "NRAG_NOTES_BYPASS_TOKEN": BYPASS}, out=out) == 1
    assert json.loads(out.getvalue())["error"] == "notes_list_request_failed"
    captured = capsys.readouterr()
    assert BYPASS not in out.getvalue() + captured.out + captured.err


# --- 검색기(③, app/agent_hybrid_search.py)와 맞춰야 하는 계약 ---


def test_contract_matches_the_hybrid_retriever():
    from app import agent_hybrid_search as hybrid

    assert (sync.MODEL_ID, sync.DIMENSIONS, sync.NORMALIZE, sync.CHUNK_RULE) == (
        hybrid.MODEL_ID, hybrid.DIMENSIONS, hybrid.NORMALIZE, hybrid.CHUNK_RULE)
    assert sync.text_hash("문단 원문이다.") == hybrid.text_hash("문단 원문이다.")
    assert (hybrid.CLUSTER_ARN_ENV, hybrid.SECRET_ARN_ENV, hybrid.DATABASE_ENV, hybrid.REGION_ENV) == (
        "NRAG_CLUSTER_ARN", "NRAG_SECRET_ARN", "NRAG_DATABASE", "NRAG_REGION")
    # 검색기는 model_id·chunk_rule이 같은 행만 읽는다. 동기화가 넣는 값과 같아야 한다.
    assert "model_id = :model_id AND chunk_rule = :chunk_rule" in hybrid._QUERY_SQL
    assert "public.nrag_chunk" in hybrid._QUERY_SQL and "CAST(:q AS vector)" in hybrid._QUERY_SQL

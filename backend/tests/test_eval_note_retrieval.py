"""NRAG-DEV 노트 검색 사전 측정 도구(MEG-306 PRD v0.2 1.5단계, 기술 검토 v0.2 1.2~1.4·2.3·5절).

합성 자료(tests/fixtures/nrag_dev)와 가짜 Bedrock 클라이언트로 validate·embed·run을 본다. 소켓을 막는다.
실제 AWS·모델·DB를 부르지 않는다. 가짜 임베딩은 개념 낱말 묶음으로 만든 시험값이며 품질 근거가 아니다.
"""

import copy
import io
import json
import socket
from decimal import Decimal
from pathlib import Path

import pytest

from evals import note_retrieval as nr
from evals.schema import DatasetError

FIXTURES = Path(__file__).parent / "fixtures" / "nrag_dev"
SNAPSHOT = FIXTURES / "snapshot.json"
CASES = FIXTURES / "cases.jsonl"
# run_identity of the fixtures under the default query format, from the tool before --query-format.
DEFAULT_FIXTURE_IDENTITY = "55761c596efd0b0a13a71c86dd9530356032540248662f189ddab2b8807279b7"

# 가짜 임베딩의 개념 묶음. 글에 묶음 낱말이 나오면 그 차원 값이 오른다. 바꿔 말한 질문을 의미 검색이 찾는지 보려는 장치다.
CONCEPTS = (
    ("캐시", "속도", "빠르"),
    ("CIDR", "IP 주소 범위", "네트워크 대역"),
    ("TTL", "유효 시간", "만료"),
    ("JWT", "토큰", "서명"),
)


def fake_vector(text: str) -> list[float]:
    vector = [0.0] * nr.DIMENSIONS
    for dim, words in enumerate(CONCEPTS):
        vector[dim] = float(sum(text.count(word) for word in words))
    # 아무 개념이 없어도 영벡터가 되지 않게, 글마다 다른 차원에 작은 값을 둔다(개념 없는 글끼리는 거의 직교).
    spare = len(CONCEPTS) + int(nr.sha256(text)[:8], 16) % (nr.DIMENSIONS - len(CONCEPTS))
    vector[spare] = 0.01
    norm = sum(x * x for x in vector) ** 0.5
    return [x / norm for x in vector]


class FakeClient:
    def __init__(self, fail_at: int | None = None, bad_response_at: int | None = None):
        self.calls: list[dict] = []
        self.fail_at = fail_at
        self.bad_response_at = bad_response_at

    def invoke_model(self, **kwargs):
        self.calls.append(kwargs)
        if self.fail_at is not None and len(self.calls) == self.fail_at:
            error = RuntimeError("boom")
            error.response = {"Error": {"Code": "ThrottlingException", "Message": "secret detail"}}
            raise error
        body = json.loads(kwargs["body"])
        payload = {"embedding": fake_vector(body["inputText"]), "inputTextTokenCount": len(body["inputText"])}
        if self.bad_response_at is not None and len(self.calls) == self.bad_response_at:
            payload = {"embedding": [1.0, 2.0], "inputTextTokenCount": 3}
        return {"body": io.BytesIO(json.dumps(payload).encode("utf-8"))}


class FakeTime:
    def __init__(self):
        self.now = 100.0
        self.sleeps: list[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def denied(*args, **kwargs):
        raise AssertionError("network forbidden")
    monkeypatch.setattr(socket, "socket", denied)
    monkeypatch.setattr(socket, "create_connection", denied)
    monkeypatch.setattr(socket, "getaddrinfo", denied)


@pytest.fixture
def snapshot():
    return nr.load_snapshot(SNAPSHOT)


@pytest.fixture
def cases():
    return [case for _, case in nr.load_cases(CASES)]


def numbered(cases):
    return list(enumerate(cases, 1))


def approval(snapshot, cases, run_id="R1", store="store", **overrides):
    data = {
        "format": nr.APPROVAL_FORMAT, "run_id": run_id,
        "identity_sha256": nr.run_identity(snapshot, cases)["identity_sha256"], "store": str(store),
        "max_calls": 50, "max_cost_usd": "0.05", "approved_by": "tester", "approved_at": "2026-11-30",
        "approval_ref": "synthetic-test",
    }
    data.update(overrides)
    return data


def _strings(value):
    """Every string value in a JSON-like structure (keys excluded)."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


def write_json(path: Path, value) -> Path:
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    return path


def embed_all(snapshot, cases, store: Path, client=None, run_id="R1", **overrides):
    store.mkdir(parents=True, exist_ok=True)
    data = nr.load_approval(write_json(store.parent / f"{run_id}.approval.json",
                                       approval(snapshot, cases, run_id, store, **overrides)))
    fake_time = FakeTime()
    log = nr.embed(snapshot, cases, store, data, run_id, client or FakeClient(),
                   clock=fake_time.clock, sleep=fake_time.sleep)
    return log, fake_time


# --- 형식 ---


def test_the_repository_fixture_is_synthetic_and_valid(snapshot, cases):
    assert snapshot["provenance"] == "synthetic" and {case["provenance"] for case in cases} == {"synthetic"}
    assert nr.validate(snapshot, numbered(cases)) == []
    assert {case["type"] for case in cases} >= {"A", "D", "F", "prototype"}


def test_the_corpus_follows_the_app_candidate_rule(snapshot):
    passages = nr.corpus(snapshot)
    # 제목이 빈 노트(14)는 앱 검색 후보가 아니므로 측정 대상도 아니다.
    assert {p.note_id for p in passages} == {11, 12, 13}
    assert len(passages) == 5


@pytest.mark.parametrize(
    ("change", "code"),
    [
        (lambda c: c.update(extra=1), "unknown_field"),
        (lambda c: c.pop("split"), "missing_field"),
        (lambda c: c.update(type="Z"), "invalid_type"),
        (lambda c: c.update(split="holdout"), "invalid_split"),
        (lambda c: c.update(type="F"), "type_gold_mismatch"),
        (lambda c: c.update(type="prototype"), "prototype_needs_origin_ref"),
        (lambda c: c.update(origin_ref="x"), "origin_ref_only_for_prototype"),
        (lambda c: c.update(review_status="approved", reviewer=" "), "approved_without_reviewer"),
        (lambda c: c.update(review_status="ai_reviewed", reviewer=" "), "ai_reviewed_without_reviewer"),
        (lambda c: c.update(review_status="ai_reviewed", reviewer="ai", split="holdout"), "invalid_split"),
        (lambda c: c.update(review_status="ai_reviewed", reviewer="ai", split="check"), "ai_reviewed_outside_tune"),
        (lambda c: c.update(review_status="reviewed"), "invalid_review"),
        (lambda c: c.update(text="가" * 1001), "question_too_long"),
        (lambda c: c["gold"][0].update(text_sha256="0" * 64), "gold_not_in_snapshot"),
        (lambda c: c.update(gold=c["gold"] * 2), "duplicate_gold"),
    ],
)
def test_validation_reports_fixed_codes_without_case_text(snapshot, cases, change, code):
    broken = copy.deepcopy(cases[0])
    change(broken)
    errors = nr.validate(snapshot, numbered([broken]))
    assert errors == [f"line 1: {code}"]
    assert cases[0]["text"] not in errors[0]


def test_ai_reviewed_tune_case_passes_and_is_counted(snapshot, cases):
    # tech review 2.2 exception: tune cases checked by an independent AI reviewer pass the format check.
    reviewed = copy.deepcopy(cases[0])
    assert reviewed["split"] == "tune"
    reviewed.update(review_status="ai_reviewed", reviewer="independent-ai-reviewer")
    assert nr.validate(snapshot, numbered([reviewed])) == []
    assert nr.dataset_identity([reviewed])["review_status"] == {"ai_reviewed": 1}


def test_curated_material_inside_git_is_refused(snapshot, cases):
    curated = dict(snapshot, provenance="curated")
    with pytest.raises(DatasetError, match="snapshot: curated_inside_git"):
        nr.check_private_inputs(curated, numbered(cases), SNAPSHOT, CASES)
    curated_case = [dict(cases[0], provenance="curated")]
    with pytest.raises(DatasetError, match="cases: curated_inside_git"):
        nr.check_private_inputs(snapshot, numbered(curated_case), SNAPSHOT, CASES)


# --- 승인과 계획 ---


@pytest.mark.parametrize(
    ("override", "code"),
    [
        ({"max_calls": nr.MAX_CALLS + 1}, "approval: max_calls_out_of_range"),
        ({"max_calls": 0}, "approval: max_calls_out_of_range"),
        ({"max_cost_usd": "0.06"}, "approval: max_cost_out_of_range"),
        ({"max_cost_usd": "NaN"}, "approval: max_cost_out_of_range"),
        ({"max_cost_usd": 0.01}, "approval: max_cost_out_of_range"),
        ({"approval_ref": " "}, "approval: missing_approval_ref"),
        ({"store": ""}, "approval: missing_store"),
        ({"run_id": "../x"}, "approval: invalid_run_id"),
    ],
)
def test_the_approval_file_enforces_the_per_run_caps(tmp_path, snapshot, cases, override, code):
    path = write_json(tmp_path / "a.json", approval(snapshot, cases, **override))
    with pytest.raises(DatasetError, match=code):
        nr.load_approval(path)


def test_the_plan_counts_calls_and_reserves_worst_case_cost_without_aws(tmp_path, snapshot, cases):
    planned = nr.plan(snapshot, cases, tmp_path / "store")
    assert planned["inputs"] == 10 and planned["cached"] == 0 and planned["calls"] == 10
    texts = [nr.passage_input(p) for p in nr.corpus(snapshot)] + [nr.query_input(c) for c in cases]
    assert planned["reserved_tokens"] == sum(len(t.encode("utf-8")) + nr.TOKEN_OVERHEAD for t in texts)
    assert Decimal(planned["reserved_cost_usd"]) <= nr.MAX_COST_USD


def test_question_only_format_drops_the_topic_and_reuses_unchanged_query_vectors(tmp_path, snapshot, cases):
    # tech review T6 step 1 (R2): the question alone. Cases without a topic keep the same input and vector.
    with_topic = [c for c in cases if c["topic_label"].strip()]
    without_topic = [c for c in cases if not c["topic_label"].strip()]
    assert with_topic and without_topic
    for case in with_topic:
        assert nr.query_input(case) == f"{case['text']}\n{case['topic_label'].strip()}"
        assert nr.query_input(case, "question-only-v1") == case["text"]
    for case in without_topic:
        assert nr.query_input(case, "question-only-v1") == nr.query_input(case) == case["text"]
    with pytest.raises(DatasetError, match="query_format: unknown"):
        nr.query_input(cases[0], "question-topic-v2")

    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    planned = nr.plan(snapshot, cases, store, query_format="question-only-v1")
    assert planned["calls"] == len({c["text"] for c in with_topic})
    assert planned["identity"]["embedding"]["query_format"] == "question-only-v1"


def test_the_identity_binds_the_query_format(tmp_path, snapshot, cases):
    default = nr.run_identity(snapshot, cases)
    assert default == nr.run_identity(snapshot, cases, query_format=nr.QUERY_FORMAT)
    question_only = nr.run_identity(snapshot, cases, query_format="question-only-v1")
    assert question_only["identity_sha256"] != default["identity_sha256"]
    # An approval for the default format does not run the question-only plan.
    store = tmp_path / "store"
    store.mkdir()
    data = nr.load_approval(write_json(tmp_path / "a.json", approval(snapshot, cases, "R1", store)))
    with pytest.raises(DatasetError, match="identity_mismatch"):
        nr.embed(snapshot, cases, store, data, "R1", FakeClient(), query_format="question-only-v1")
    # ...and the reverse: a question-only approval does not run the default plan.
    reverse = nr.load_approval(write_json(tmp_path / "b.json", approval(
        snapshot, cases, "R2", store, identity_sha256=question_only["identity_sha256"])))
    with pytest.raises(DatasetError, match="identity_mismatch"):
        nr.embed(snapshot, cases, store, reverse, "R2", FakeClient())
    with pytest.raises(DatasetError, match="query_format: unknown"):
        nr.embedding_identity("question-topic-v2")


def test_the_default_query_format_keeps_the_pre_option_identity(snapshot, cases):
    # R1 was approved against the default format. Adding the option must not move the default hash
    # (value computed with the tool before --query-format existed, staging 87966a9).
    assert nr.run_identity(snapshot, cases)["identity_sha256"] == DEFAULT_FIXTURE_IDENTITY


def test_the_cli_rejects_an_unknown_query_format(tmp_path):
    args = ["--snapshot", str(SNAPSHOT), "--cases", str(CASES), "--store", str(tmp_path)]
    with pytest.raises(SystemExit) as exit_info:
        nr.main(["embed", *args, "--dry-run", "--query-format", "question-topic-v2"])
    assert exit_info.value.code == 2


def test_a_question_only_run_logs_its_format_and_measures(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    data = nr.load_approval(write_json(tmp_path / "r2.json", approval(
        snapshot, cases, "R2", store,
        identity_sha256=nr.run_identity(snapshot, cases, query_format="question-only-v1")["identity_sha256"])))
    fake_time = FakeTime()
    log = nr.embed(snapshot, cases, store, data, "R2", FakeClient(), clock=fake_time.clock, sleep=fake_time.sleep,
                   query_format="question-only-v1")
    assert log["status"] == "completed" and log["embedding"]["query_format"] == "question-only-v1"
    result = nr.evaluate(snapshot, cases, nr.load_vectors(store), [None], query_format="question-only-v1")
    assert result["identity"]["embedding"]["query_format"] == "question-only-v1"
    # The default-format vectors are still in the store, so the default run keeps working.
    assert nr.evaluate(snapshot, cases, nr.load_vectors(store), [None])["identity"]["embedding"]["query_format"] \
        == nr.QUERY_FORMAT


def test_the_identity_changes_with_the_snapshot_cases_or_model_settings(snapshot, cases, monkeypatch):
    base = nr.run_identity(snapshot, cases)["identity_sha256"]
    changed_note = copy.deepcopy(snapshot)
    changed_note["notes"][0]["revision"] += 1
    assert nr.run_identity(changed_note, cases)["identity_sha256"] != base
    assert nr.run_identity(snapshot, cases[:-1])["identity_sha256"] != base
    monkeypatch.setattr(nr, "DIMENSIONS", 512)
    assert nr.run_identity(snapshot, cases)["identity_sha256"] != base


# --- embed ---


def test_embed_calls_titan_once_per_new_input_and_caches_by_hash(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    client = FakeClient()
    log, fake_time = embed_all(snapshot, cases, store, client)
    assert log["status"] == "completed" and log["calls"] == 10 and log["error"] is None
    first = json.loads(client.calls[0]["body"])
    assert set(first) == {"inputText", "dimensions", "normalize"}
    assert first["dimensions"] == 1024 and first["normalize"] is True
    assert {call["modelId"] for call in client.calls} == {nr.MODEL_ID}
    # 초당 5건 이하: 두 번째 호출부터 0.2초 간격을 맞춘다.
    assert len(fake_time.sleeps) == 9 and all(abs(s - nr.MIN_INTERVAL_SECONDS) < 1e-9 for s in fake_time.sleeps)
    assert len(nr.load_vectors(store)) == 10
    # 같은 입력으로 다시 돌리면 부르지 않는다(새 run_id, 새 승인).
    again = FakeClient()
    log2, _ = embed_all(snapshot, cases, store, again, run_id="R2")
    assert log2["calls"] == 0 and again.calls == [] and log2["status"] == "completed"


def test_embed_files_hold_no_note_or_question_text(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    written = "".join(path.read_text(encoding="utf-8") for path in store.rglob("*") if path.is_file())
    for passage in nr.corpus(snapshot):
        assert passage.text not in written and passage.title not in written
    for case in cases:
        assert case["text"] not in written


def test_an_approval_is_single_use(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    with pytest.raises(DatasetError, match="embed: run_already_started"):
        embed_all(snapshot, cases, store)


@pytest.mark.parametrize(
    ("override", "code"),
    [
        ({"identity_sha256": "0" * 64}, "embed: identity_mismatch"),
        ({"max_calls": 3}, "embed: calls_over_approval"),
        ({"max_cost_usd": "0.0000001"}, "embed: cost_over_approval"),
    ],
)
def test_embed_refuses_before_any_call_when_the_approval_does_not_cover_the_plan(
    tmp_path, snapshot, cases, override, code
):
    client = FakeClient()
    with pytest.raises(DatasetError, match=code):
        embed_all(snapshot, cases, tmp_path / "store", client, **override)
    assert client.calls == []


def test_embed_refuses_a_different_run_id(tmp_path, snapshot, cases):
    data = nr.load_approval(write_json(tmp_path / "a.json", approval(snapshot, cases, "R1", tmp_path / "store")))
    client = FakeClient()
    with pytest.raises(DatasetError, match="embed: run_id_mismatch"):
        nr.embed(snapshot, cases, tmp_path / "store", data, "R9", client)
    assert client.calls == []


def test_embed_stops_at_the_first_error_without_retrying_and_keeps_only_the_code(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    client = FakeClient(fail_at=3)
    log, _ = embed_all(snapshot, cases, store, client)
    assert log["status"] == "stopped" and log["error"] == "ThrottlingException"
    assert len(client.calls) == 3  # 실패한 요청을 다시 보내지 않는다
    assert len(nr.load_vectors(store)) == 2  # 앞의 성공분은 남는다
    run_log = (store / "runs" / "R1.json").read_text(encoding="utf-8")
    assert "secret detail" not in run_log
    assert (store / "runs" / "R1.started").exists()


def test_embed_rejects_a_malformed_model_response(tmp_path, snapshot, cases):
    log, _ = embed_all(snapshot, cases, tmp_path / "store", FakeClient(bad_response_at=1))
    assert log["status"] == "stopped" and log["error"] == "embed: invalid_model_response"


# --- run ---


def test_keyword_line_is_exactly_the_app_search(snapshot, cases):
    from app.agent_note_search import search_notes

    by_id = {(p.note_id, p.index): p for p in nr.corpus(snapshot)}
    for case in cases:
        ranked = nr.rank_keyword(snapshot, case, by_id)
        app = search_notes(snapshot["notes"], case["text"], nr._context(case))
        assert [(str(p.note_id), p.section, p.text) for p in ranked[:5]] == [(p.source_id, p.section, p.text) for p in app]


def test_a_change_in_the_app_ranking_is_caught(snapshot, cases, monkeypatch):
    monkeypatch.setattr(nr, "search_notes", lambda notes, question, context: [])
    by_id = {(p.note_id, p.index): p for p in nr.corpus(snapshot)}
    with pytest.raises(DatasetError, match="run: keyword_ranking_drift"):
        nr.rank_keyword(snapshot, cases[1], by_id)  # TTL 질문은 키워드로 찾는다


def test_run_measures_three_lines_and_is_not_judged(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    result = nr.evaluate(snapshot, cases, nr.load_vectors(store), [None, 0.5])
    assert result["status"] == "MEASURED" and result["verdict"] == "NOT_JUDGED" and result["model_calls"] == 0
    assert result["identity"]["rrf_k"] == 60 and result["identity"]["k"] == 5
    by_split = result["review_status_by_split"]
    assert set(by_split) == {"tune", "check"}
    assert sum(sum(counts.values()) for counts in by_split.values()) == len(cases)

    no_cut, cut = result["results"]
    overall = no_cut["metrics"]["all"]
    assert overall["keyword"]["recall_at_5"] == {"numerator": 2, "denominator": 4, "rate": 0.5}
    assert overall["semantic"]["recall_at_5"]["numerator"] == 4
    assert overall["hybrid"]["recall_at_5"]["numerator"] == 4
    assert overall["keyword"]["prototype_ranks"] == {"NRAG-DEV-003": None}
    assert overall["hybrid"]["prototype_ranks"] == {"NRAG-DEV-003": 1}
    # 점수 기준이 없으면 의미 검색은 근거 없는 질문에도 무언가를 돌려준다. 기준을 걸면 0개가 된다.
    assert overall["semantic"]["f_zero_returned"]["numerator"] == 0
    assert cut["metrics"]["all"]["semantic"]["f_zero_returned"] == {"numerator": 1, "denominator": 1, "rate": 1.0}
    assert overall["keyword"]["f_zero_returned"]["numerator"] == 1
    assert set(no_cut["metrics"]) == {"all", "tune", "check"}
    assert no_cut["metrics"]["check"]["keyword"]["recall_at_5"]["denominator"] == 2
    assert overall["hybrid"]["recall_at_5_by_type"]["A"] == {"numerator": 1, "denominator": 1, "rate": 1.0}

    dumped = json.dumps(result, ensure_ascii=False)
    for case in cases:
        assert case["text"] not in dumped
    values = set(_strings(result))
    for passage in nr.corpus(snapshot):
        assert passage.text not in dumped and passage.title not in values
        if passage.section is not None:
            assert passage.section not in values


def test_rrf_adds_reciprocal_ranks_and_breaks_ties_by_order(snapshot):
    passages = nr.corpus(snapshot)
    a, b, c = passages[0], passages[2], passages[4]
    fused = nr.rrf([a, b], [b, c])
    assert fused[0] == b  # 양쪽에 있는 문단이 앞선다
    assert fused[1:] == [a, c]  # 같은 점수(1/61)는 노트 id 순


def test_run_refuses_missing_vectors(tmp_path, snapshot, cases):
    with pytest.raises(DatasetError, match="run: vectors_missing count=10"):
        nr.evaluate(snapshot, cases, {}, [None])


# --- 명령 ---


def test_the_cli_validates_plans_embeds_and_runs_outside_git(tmp_path, snapshot, cases, capsys):
    args = ["--snapshot", str(SNAPSHOT), "--cases", str(CASES)]
    assert nr.main(["validate", *args]) == 0

    store = tmp_path / "store"
    assert nr.main(["embed", *args, "--store", str(store), "--dry-run"]) == 0
    printed = capsys.readouterr().out
    assert nr.main(["embed", *args, "--store", str(store), "--dry-run", "--query-format", "question-only-v1"]) == 0
    question_only = capsys.readouterr().out
    def plan_line(out):
        return json.loads(next(line for line in out.splitlines() if line.startswith("{")))

    assert plan_line(question_only)["identity_sha256"] != plan_line(printed)["identity_sha256"]
    assert '"calls": 10' in printed and "no AWS call made" in printed

    path = write_json(tmp_path / "approval.json", approval(snapshot, cases, store=store))
    calls = []

    def factory(profile):
        calls.append(profile)
        return FakeClient()

    nr.MIN_INTERVAL_SECONDS, saved = 0.0, nr.MIN_INTERVAL_SECONDS
    try:
        code = nr.main(["embed", *args, "--store", str(store), "--approval", str(path), "--run-id", "R1",
                        "--profile", "meg"], client_factory=factory)
    finally:
        nr.MIN_INTERVAL_SECONDS = saved
    assert code == 0 and calls == ["meg"]

    output = tmp_path / "result.json"
    assert nr.main(["run", *args, "--store", str(store), "--output", str(output), "--threshold", "0.5"]) == 0
    assert json.loads(output.read_text(encoding="utf-8"))["verdict"] == "NOT_JUDGED"
    assert nr.main(["run", *args, "--store", str(store), "--output", str(output)]) == 1  # 덮어쓰지 않는다


def test_the_cli_refuses_outputs_inside_git(tmp_path):
    args = ["--snapshot", str(SNAPSHOT), "--cases", str(CASES)]
    inside = Path(__file__).parent / "nrag-out.json"
    assert nr.main(["run", *args, "--store", str(tmp_path), "--output", str(inside)]) == 1
    assert not inside.exists()
    assert nr.main(["embed", *args, "--store", str(Path(__file__).parent / "nrag-store"), "--dry-run"]) == 1


def test_embed_without_approval_is_an_argument_error():
    with pytest.raises(SystemExit) as raised:
        nr.main(["embed", "--snapshot", str(SNAPSHOT), "--cases", str(CASES), "--store", "x"])
    assert raised.value.code == 2


def test_a_second_embed_on_the_same_store_is_refused_while_one_runs(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    store.mkdir()
    (store / ".embed.lock").write_text("", encoding="utf-8")
    client = FakeClient()
    with pytest.raises(DatasetError, match="embed: store_locked"):
        embed_all(snapshot, cases, store, client)
    assert client.calls == []


def test_the_lock_is_released_after_a_run(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    assert not (store / ".embed.lock").exists()


def test_embed_stops_before_a_call_that_could_pass_the_cost_cap(tmp_path, snapshot, cases, monkeypatch):
    # 실제 사용량이 예약보다 큰 경우를 만든다: 응답 토큰 수를 입력 길이의 10배로 돌려준다.
    class Heavy(FakeClient):
        def invoke_model(self, **kwargs):
            response = super().invoke_model(**kwargs)
            payload = json.loads(response["body"].read())
            payload["inputTextTokenCount"] *= 10
            return {"body": io.BytesIO(json.dumps(payload).encode("utf-8"))}

    planned = nr.plan(snapshot, cases, tmp_path / "store")
    cap = planned["reserved_cost"] * 2
    client = Heavy()
    log, _ = embed_all(snapshot, cases, tmp_path / "store", client, max_cost_usd=str(cap))
    assert log["status"] == "stopped" and log["error"] == "max_cost_reached"
    assert len(client.calls) < planned["calls"]


def test_the_result_identity_binds_vector_values(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    vectors = nr.load_vectors(store)
    first = nr.evaluate(snapshot, cases, vectors, [None])["identity"]["vectors_sha256"]
    changed = {key: list(value) for key, value in vectors.items()}
    key = next(iter(changed))
    changed[key][0] += 0.001
    assert nr.evaluate(snapshot, cases, changed, [None])["identity"]["vectors_sha256"] != first


def test_an_approval_cannot_be_replayed_against_another_store(tmp_path, snapshot, cases):
    embed_all(snapshot, cases, tmp_path / "store")
    data = nr.load_approval(tmp_path / "R1.approval.json")  # names tmp_path/store
    client = FakeClient()
    with pytest.raises(DatasetError, match="embed: store_mismatch"):
        nr.embed(snapshot, cases, tmp_path / "other", data, "R1", client)
    assert client.calls == []


def test_the_run_log_is_written_when_the_loop_dies(tmp_path, snapshot, cases):
    class Interrupting(FakeClient):
        def invoke_model(self, **kwargs):
            if len(self.calls) == 2:
                self.calls.append(kwargs)
                raise KeyboardInterrupt
            return super().invoke_model(**kwargs)

    store = tmp_path / "store"
    with pytest.raises(KeyboardInterrupt):
        embed_all(snapshot, cases, store, Interrupting())
    log = json.loads((store / "runs" / "R1.json").read_text(encoding="utf-8"))
    assert log["status"] == "aborted" and log["error"] == "KeyboardInterrupt" and log["calls"] == 3
    assert Decimal(log["cost_estimate_usd"]) > 0
    assert not (store / ".embed.lock").exists()


def test_the_identity_binds_the_exact_model_inputs(snapshot, cases, monkeypatch):
    base = nr.run_identity(snapshot, cases)["identity_sha256"]
    monkeypatch.setattr(nr, "passage_input", lambda passage: passage.text)  # no label bump
    assert nr.run_identity(snapshot, cases)["identity_sha256"] != base


def test_conflicting_duplicate_vectors_are_refused(tmp_path, snapshot, cases):
    store = tmp_path / "store"
    embed_all(snapshot, cases, store)
    path = store / "vectors.jsonl"
    first = json.loads(path.read_text(encoding="utf-8").splitlines()[0])
    first["vector"] = [-x for x in first["vector"]]
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(first) + "\n")
    with pytest.raises(DatasetError, match="conflicting_duplicate"):
        nr.load_vectors(store)


def test_the_keyword_top_20_matches_the_app_search_beyond_rank_5(snapshot, cases, monkeypatch):
    """RRF uses keyword ranks 6-20. Lift the app cap and compare the whole list with search_notes."""
    import app.agent_note_search as ans

    monkeypatch.setattr(ans, "MAX_RESULTS", nr.CANDIDATES)
    wide = copy.deepcopy(snapshot)
    # Enough matching paragraphs to go past rank 5.
    wide["notes"].append({"id": 20, "revision": 1, "title": "TTL 모음", "body_markdown": "\n\n".join(
        f"## TTL {i}\nTTL 예시 {i}" for i in range(12))})
    by_id = {(p.note_id, p.index): p for p in nr.corpus(wide)}
    case = dict(cases[1])  # "TTL이 뭐야?"
    mine = [by_id[item] for item in nr.keyword_ranking(wide, case, nr.CANDIDATES)]
    app_rows = ans.search_notes(wide["notes"], case["text"], nr._context(case))
    assert len(mine) > 5
    assert [(str(p.note_id), p.section, p.text) for p in mine] == [(p.source_id, p.section, p.text) for p in app_rows]

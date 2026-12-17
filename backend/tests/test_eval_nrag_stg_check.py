"""evals.nrag_stg_check (MEG-306 STG 코사인 대조·지연 측정)의 L0 시험. AWS를 부르지 않는다(가짜 클라이언트와 가짜 시계)."""

import io
import json
import math
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

from app import agent_hybrid_search as hybrid
from evals import nrag_stg_check as check
from evals.note_retrieval import _cosine, cost_usd, reserved_tokens

QUESTIONS = [{"id": f"case-{n:02d}", "question": f"합성 질문 {n}번은 무엇을 묻는가?"} for n in range(1, 13)]
ENV = {
    hybrid.CLUSTER_ARN_ENV: "test-cluster-ref",
    hybrid.SECRET_ARN_ENV: "test-secret-ref",
    hybrid.DATABASE_ENV: "nrag_stg",
    hybrid.REGION_ENV: "ap-northeast-2",
}
CREDENTIALS = {"AccessKeyId": "test-access-key", "SecretAccessKey": "test-secret-key", "SessionToken": "test-session"}
QUERY_VECTOR = [1.0] + [0.0] * (hybrid.DIMENSIONS - 1)


def stored(index: int) -> list[float]:
    angle = 0.1 + index * 0.05
    return [math.cos(angle), math.sin(angle)] + [0.0] * (hybrid.DIMENSIONS - 2)


def key(index: int) -> tuple[int, str]:
    return index + 1, f"{index:064x}"


class World:
    """가짜 AWS와 가짜 시계. 호출마다 정해 둔 시간만큼 시계를 민다."""

    def __init__(self):
        self.now = 0.0
        self.embed_seconds = 0.2
        self.query_seconds = 0.1
        self.first_query_seconds = None
        self.score_offset = 0.0
        self.diagnostic_order = list(range(hybrid.CANDIDATES))
        self.index_rows = 316
        self.query_error = None
        self.query_errors_left = 0
        self.embed_bodies: list[str] = []
        self.statements: list[str] = []
        self.clients: list[str] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds

    def credentials(self, profile):
        assert profile == "test-profile"
        return dict(CREDENTIALS)

    def factory(self, service, region, credentials, remaining):
        assert region == "ap-northeast-2" and credentials == CREDENTIALS and 0 < remaining <= 3.001
        self.clients.append(service)
        return self

    def diagnostic(self, region, credentials):
        assert region == "ap-northeast-2" and credentials == CREDENTIALS
        self.clients.append("diagnostic")
        return self

    def invoke_model(self, *, modelId, body, **_):
        assert modelId == hybrid.MODEL_ID
        self.embed_bodies.append(body)
        self.now += self.embed_seconds
        return {"body": io.BytesIO(json.dumps({"embedding": QUERY_VECTOR, "inputTextTokenCount": 9}).encode())}

    def _record(self, index: int, with_vector: bool) -> list[dict]:
        note_id, digest = key(index)
        row = [{"longValue": note_id}, {"longValue": index}, {"stringValue": digest},
               {"doubleValue": _cosine(QUERY_VECTOR, stored(index)) + self.score_offset}]
        if with_vector:
            row.append({"stringValue": "[" + ",".join(repr(x) for x in stored(index)) + "]"})
        return row

    def execute_statement(self, *, resourceArn, secretArn, database, sql, parameters):
        assert (resourceArn, secretArn, database) == ("test-cluster-ref", "test-secret-ref", "nrag_stg")
        self.statements.append(sql)
        if self.query_error and sql == hybrid._QUERY_SQL and self.query_errors_left != 0:
            self.query_errors_left -= 1
            raise self.query_error
        if sql == check.COUNT_SQL:
            assert [p["name"] for p in parameters] == ["model_id", "chunk_rule"]
            return {"records": [[{"longValue": self.index_rows}]]}
        assert [p["name"] for p in parameters] == ["q", "model_id", "chunk_rule"]
        if sql == hybrid._QUERY_SQL:
            first = self.statements.count(sql) == 1 and self.first_query_seconds is not None
            self.now += self.first_query_seconds if first else self.query_seconds
            return {"records": [self._record(i, False) for i in range(hybrid.CANDIDATES)]}
        assert sql == check.DIAGNOSTIC_SQL
        return {"records": [self._record(i, True) for i in self.diagnostic_order]}


def write_questions(path: Path, rows=None) -> Path:
    path.write_text("\n".join(json.dumps(row, ensure_ascii=False) for row in (QUESTIONS if rows is None else rows)),
                    encoding="utf-8")
    return path


def approval_for(questions_path: Path, **overrides) -> dict:
    planned = check.plan(check.load_questions(questions_path))
    return {"format": check.APPROVAL_FORMAT, "run_id": "NRAG-STG-CHECK-1", "identity_sha256": planned["identity_sha256"],
            "max_embed_calls": 60, "max_data_api_calls": 80, "max_cost_usd": "0.01", "approved_by": "tester",
            "approved_at": "2026-12-09T00:00:00+09:00", "approval_ref": "test-approval-ref", **overrides}


def run(tmp_path: Path, world: World, *, env=None, approval=None, questions=None, capsys=None):
    questions_path = write_questions(tmp_path / "questions.jsonl", questions)
    approval_path = tmp_path / "approval.json"
    approval_path.write_text(json.dumps(approval or approval_for(questions_path)), encoding="utf-8")
    output = tmp_path / "result.json"
    code = check.main(
        ["run", "--questions", str(questions_path), "--approval", str(approval_path), "--run-id", "NRAG-STG-CHECK-1",
         "--output", str(output), "--profile", "test-profile", "--idle-minutes", "45"],
        environ=ENV if env is None else env, credentials_factory=world.credentials, client_factory=world.factory,
        diagnostic_factory=world.diagnostic, clock=world.clock, sleep=world.sleep,
    )
    return code, (json.loads(output.read_text(encoding="utf-8")) if output.exists() else None)


# --- 계획 ---


def test_the_plan_counts_calls_and_cost_without_aws(tmp_path, capsys):
    path = write_questions(tmp_path / "q.jsonl")
    assert check.main(["plan", "--questions", str(path)], credentials_factory=lambda _: pytest.fail("no AWS")) == 0
    shown = json.loads(capsys.readouterr().out.splitlines()[0])
    used = check.load_questions(path)
    tokens = reserved_tokens(used[0]["question"]) + 5 * sum(reserved_tokens(row["question"]) for row in used)
    assert shown["embed_calls"] == 51 and shown["data_api_calls"] == 62 and shown["generation_calls"] == 0
    assert shown["reserved_tokens"] == tokens and shown["reserved_cost_usd"] == str(cost_usd(tokens))
    assert set(shown) == {"identity_sha256", "embed_calls", "data_api_calls", "generation_calls", "reserved_tokens",
                          "reserved_cost_usd"}


def test_the_first_ten_questions_by_id_are_used(tmp_path):
    used = check.load_questions(write_questions(tmp_path / "q.jsonl", list(reversed(QUESTIONS))))
    assert [row["id"] for row in used] == [f"case-{n:02d}" for n in range(1, 11)]


def test_the_identity_changes_with_a_question(tmp_path):
    before = check.plan(check.load_questions(write_questions(tmp_path / "a.jsonl")))["identity_sha256"]
    changed = [dict(QUESTIONS[0], question="다른 합성 질문"), *QUESTIONS[1:]]
    after = check.plan(check.load_questions(write_questions(tmp_path / "b.jsonl", changed)))["identity_sha256"]
    assert before != after


@pytest.mark.parametrize(("rows", "code"), [
    (QUESTIONS[:9], "questions: too_few"),
    ([*QUESTIONS, dict(QUESTIONS[0])], "line 13: duplicate_id"),
    ([{"id": "a", "question": "  "}], "line 1: invalid_question"),
    ([{"id": "a b", "question": "합성"}], "line 1: invalid_id"),
    ([{"id": "a", "question": "합성", "extra": 1}], "line 1: invalid_shape"),
    ([{"id": "a", "question": "가" * 1001}], "line 1: invalid_question"),
])
def test_bad_question_files_are_refused_with_fixed_codes(tmp_path, rows, code):
    with pytest.raises(check.DatasetError, match=code):
        check.load_questions(write_questions(tmp_path / "q.jsonl", rows))


def test_a_questions_file_inside_the_repository_is_refused(capsys):
    inside = Path(__file__).parent / "fixtures" / "nrag_dev" / "cases.jsonl"
    assert check.main(["plan", "--questions", str(inside)]) == 1
    assert "questions: inside_git_worktree" in capsys.readouterr().err


def test_the_diagnostic_query_is_the_production_query_plus_the_stored_vector():
    assert check.DIAGNOSTIC_SQL.replace(", embedding::text AS embedding", "") == hybrid._QUERY_SQL
    assert check.DIAGNOSTIC_SQL.count("embedding::text AS embedding") == 1


# --- 정상 실행 ---


def test_a_run_measures_latency_and_cosine_and_meets_the_criteria(tmp_path, capsys):
    world = World()
    code, result = run(tmp_path, world)
    out = capsys.readouterr().out
    assert code == 0 and result["status"] == "completed" and result["verdict"] == "NOT_JUDGED"
    assert result["embed_calls"] == 51 and result["data_api_calls"] == 62 and result["generation_calls"] == 0
    assert len(world.embed_bodies) == 51 and len(world.statements) == 62
    assert result["after_idle"] == {"embed_ms": 200, "query_ms": 100, "total_ms": 300, "outcome": "ok", "step": "",
                                    "code": ""}
    warm = result["warm"]
    assert warm["count"] == 50 and warm["ok"] == 50 and warm["timeouts"] == 0 and warm["other"] == 0
    assert warm["total_ms"] == {"p50": 300, "p95": 300, "max": 300} and warm["margin_ms"] == 2700
    cosine = result["cosine"]
    assert cosine["pairs"] == 200 and cosine["over_tolerance"] == 0 and cosine["order_mismatches"] == 0
    assert cosine["max_abs_diff"] < 1e-9
    assert all(query["rows_at_threshold"] == 20 for query in cosine["queries"])
    assert result["index_rows"] == 316 and result["idle_minutes_reported"] == 45
    assert result["criteria_met"] == {"warm_p95_within_limit": True, "warm_no_timeouts": True,
                                      "cosine_within_tolerance": True, "after_idle_within_limit": True}
    assert "COMPLETED: embed_calls=51 data_api_calls=62" in out


def test_the_production_path_is_used_with_new_clients_per_call(tmp_path):
    world = World()
    run(tmp_path, world)
    # 유휴 뒤 1회 + 50회: 호출마다 bedrock-runtime, rds-data 클라이언트를 새로 만든다. 진단용은 하나를 함께 쓴다.
    assert world.clients.count("bedrock-runtime") == 51 and world.clients.count("rds-data") == 51
    assert world.clients.count("diagnostic") == 1
    assert world.statements.count(hybrid._QUERY_SQL) == 51 and world.statements.count(check.DIAGNOSTIC_SQL) == 10
    assert world.statements.count(check.COUNT_SQL) == 1 and world.statements[1] == check.COUNT_SQL


def test_only_the_question_is_sent_and_nothing_private_is_written(tmp_path, capsys):
    world = World()
    _, result = run(tmp_path, world)
    used = check.load_questions(tmp_path / "questions.jsonl")
    assert json.loads(world.embed_bodies[0]) == {"inputText": used[0]["question"], "dimensions": 1024, "normalize": True}
    written = (tmp_path / "result.json").read_text(encoding="utf-8") + "".join(capsys.readouterr())
    private = [ENV[hybrid.CLUSTER_ARN_ENV], ENV[hybrid.SECRET_ARN_ENV], *CREDENTIALS.values(), "test-profile"]
    for secret in ("합성 질문", *private):
        assert secret not in written
    assert [row["id"] for row in result["identity"]["questions"]] == [row["id"] for row in used]


# --- 기준 ---


def test_a_score_offset_beyond_the_tolerance_fails_the_cosine_criterion(tmp_path):
    world = World()
    world.score_offset = 5e-4
    code, result = run(tmp_path, world)
    assert code == 0 and result["cosine"]["over_tolerance"] == 200 and result["cosine"]["over_fail"] == 0
    assert result["cosine"]["max_abs_diff"] == pytest.approx(5e-4, abs=1e-9)
    assert result["criteria_met"]["cosine_within_tolerance"] is False


def test_a_different_row_order_fails_the_cosine_criterion(tmp_path):
    world = World()
    world.diagnostic_order = [1, 0, *range(2, hybrid.CANDIDATES)]
    _, result = run(tmp_path, world)
    assert result["cosine"]["order_mismatches"] == 10 and result["criteria_met"]["cosine_within_tolerance"] is False


def test_rows_that_tie_may_swap():
    rows = [{"key": key(0), "score": 0.5}, {"key": key(1), "score": 0.5 + 5e-7}]
    assert check.same_order([key(1), key(0)], rows)
    assert not check.same_order([key(1), key(0)], [rows[0], {"key": key(1), "score": 0.6}])
    assert not check.same_order([key(0)], rows)


def test_a_slow_warm_p95_fails_the_latency_criterion(tmp_path):
    world = World()
    world.embed_seconds = 1.5
    _, result = run(tmp_path, world)
    assert result["warm"]["total_ms"]["p95"] == 1600 and result["warm"]["margin_ms"] == 1400
    assert result["criteria_met"]["warm_p95_within_limit"] is False
    assert result["criteria_met"]["warm_no_timeouts"] is True


def test_iterations_over_the_three_second_budget_count_as_timeouts(tmp_path):
    world = World()
    world.embed_seconds, world.query_seconds = 2.0, 1.2
    code, result = run(tmp_path, world)
    assert code == 0 and result["warm"]["timeouts"] == 50 and result["warm"]["ok"] == 0
    assert result["warm"]["total_ms"]["p95"] is None
    assert result["criteria_met"]["warm_no_timeouts"] is False and result["criteria_met"]["warm_p95_within_limit"] is False
    # 벡터를 얻지 못한 질의는 진단을 건너뛴다. 그 경우 코사인 기준도 충족으로 보지 않는다.
    assert result["cosine"]["skipped"] == 10 and result["criteria_met"]["cosine_within_tolerance"] is False


def test_a_slow_first_call_is_recorded_separately(tmp_path):
    world = World()
    world.first_query_seconds = 2.6
    _, result = run(tmp_path, world)
    assert result["after_idle"]["total_ms"] == 2800 and result["after_idle"]["outcome"] == "ok"
    assert result["criteria_met"]["after_idle_within_limit"] is False
    assert result["criteria_met"]["warm_p95_within_limit"] is True


def test_percentile_is_nearest_rank():
    values = list(range(1, 51))
    assert check.percentile(values, 95) == 48 and check.percentile(values, 50) == 25
    assert check.percentile([7], 95) == 7 and check.percentile([], 95) is None


# --- 멈춤 ---


def test_an_access_error_stops_after_one_embedding_call(tmp_path, capsys):
    world = World()
    world.query_error = ClientError({"Error": {"Code": "AccessDeniedException", "Message": "test-secret-ref"}},
                                    "ExecuteStatement")
    world.query_errors_left = -1
    code, result = run(tmp_path, world)
    assert code == 1 and result["status"] == "stopped" and result["error"] == "after_idle_access_denied"
    assert result["embed_calls"] == 1 and result["data_api_calls"] == 1
    assert result["after_idle"]["code"] == "AccessDeniedException"
    assert "test-secret-ref" not in json.dumps(result) + "".join(capsys.readouterr())
    assert result["criteria_met"]["warm_p95_within_limit"] is None


def test_an_empty_index_stops_the_run(tmp_path):
    world = World()
    world.index_rows = 0
    code, result = run(tmp_path, world)
    assert code == 1 and result["error"] == "empty_index" and result["embed_calls"] == 1


def test_missing_credentials_stop_before_any_call(tmp_path):
    world = World()

    def none(profile):
        raise check.Stop("no_credentials")

    world.credentials = none
    code, result = run(tmp_path, world)
    assert code == 1 and result["error"] == "no_credentials"
    assert result["embed_calls"] == 0 and result["data_api_calls"] == 0 and world.clients == []


def test_missing_settings_end_before_any_call_or_output(tmp_path, capsys):
    world = World()
    code, result = run(tmp_path, world, env={**ENV, hybrid.SECRET_ARN_ENV: " "})
    assert code == 1 and result is None and world.clients == []
    assert "environment: nrag_settings_missing" in capsys.readouterr().err


def test_an_existing_output_is_never_overwritten(tmp_path, capsys):
    world = World()
    (tmp_path / "result.json").write_text("kept", encoding="utf-8")
    questions_path = write_questions(tmp_path / "questions.jsonl")
    (tmp_path / "approval.json").write_text(json.dumps(approval_for(questions_path)), encoding="utf-8")
    code = check.main(
        ["run", "--questions", str(questions_path), "--approval", str(tmp_path / "approval.json"), "--run-id",
         "NRAG-STG-CHECK-1", "--output", str(tmp_path / "result.json"), "--profile", "test-profile",
         "--idle-minutes", "45"],
        environ=ENV, credentials_factory=world.credentials, client_factory=world.factory,
        diagnostic_factory=world.diagnostic, clock=world.clock, sleep=world.sleep,
    )
    assert code == 1 and "run: output_exists" in capsys.readouterr().err and world.clients == []
    assert (tmp_path / "result.json").read_text(encoding="utf-8") == "kept"


@pytest.mark.parametrize(("override", "code"), [
    ({"identity_sha256": "0" * 64}, "approval: identity_mismatch"),
    ({"run_id": "OTHER"}, "approval: run_id_mismatch"),
    ({"max_embed_calls": 61}, "approval: max_embed_calls_out_of_range"),
    ({"max_embed_calls": 50}, "approval: max_embed_calls_out_of_range"),
    ({"max_data_api_calls": 81}, "approval: max_data_api_calls_out_of_range"),
    ({"max_data_api_calls": 61}, "approval: max_data_api_calls_out_of_range"),
    ({"max_cost_usd": "0.02"}, "approval: max_cost_out_of_range"),
    ({"max_cost_usd": 0.01}, "approval: max_cost_out_of_range"),
    ({"approval_ref": ""}, "approval: missing_approval_ref"),
    ({"format": "other"}, "approval: invalid_shape"),
])
def test_the_approval_must_match_the_plan_and_the_caps(tmp_path, capsys, override, code):
    world = World()
    questions_path = write_questions(tmp_path / "questions.jsonl")
    exit_code, result = run(tmp_path, world, approval=approval_for(questions_path, **override))
    assert exit_code == 1 and result is None and world.clients == []
    assert code in capsys.readouterr().err


def test_a_cost_cap_below_the_reservation_is_refused_before_any_call(tmp_path, capsys):
    world = World()
    questions_path = write_questions(tmp_path / "questions.jsonl")
    exit_code, result = run(tmp_path, world, approval=approval_for(questions_path, max_cost_usd="0.00000001"))
    assert exit_code == 1 and result is None and world.clients == []
    assert "approval: reserved_cost_over_cap" in capsys.readouterr().err


@pytest.mark.parametrize("records", [
    None,
    [[{"longValue": 1}, {"longValue": 0}, {"stringValue": "0" * 64}, {"doubleValue": 0.5}]],
    [[{"longValue": 1}, {"longValue": 0}, {"stringValue": "0" * 64}, {"doubleValue": 0.5}, {"stringValue": "[1,2]"}]],
    [[{"longValue": 1}, {"longValue": 0}, {"stringValue": "short"}, {"doubleValue": 0.5},
      {"stringValue": "[" + ",".join(["0.0"] * 1024) + "]"}]],
    [[{"longValue": 1}, {"longValue": 0}, {"stringValue": "0" * 64}, {"doubleValue": 0.5},
      {"stringValue": "[" + ",".join(["nan"] * 1024) + "]"}]],
    [[{"longValue": 1}, {"longValue": 0}, {"stringValue": "0" * 64}, {"stringValue": "NaN"},
      {"stringValue": "[" + ",".join(["0.0"] * 1024) + "]"}]],
])
def test_a_malformed_diagnostic_response_is_rejected(records):
    with pytest.raises(check.Stop, match="invalid_response"):
        check.parse_diagnostic({"records": records})


def test_the_output_must_be_outside_the_repository(tmp_path, capsys):
    world = World()
    questions_path = write_questions(tmp_path / "questions.jsonl")
    (tmp_path / "approval.json").write_text(json.dumps(approval_for(questions_path)), encoding="utf-8")
    inside = Path(__file__).parent / "never-written-result.json"
    code = check.main(
        ["run", "--questions", str(questions_path), "--approval", str(tmp_path / "approval.json"), "--run-id",
         "NRAG-STG-CHECK-1", "--output", str(inside), "--profile", "test-profile", "--idle-minutes", "45"],
        environ=ENV, credentials_factory=world.credentials, client_factory=world.factory,
        diagnostic_factory=world.diagnostic, clock=world.clock, sleep=world.sleep,
    )
    assert code == 1 and "output: inside_git_worktree" in capsys.readouterr().err
    assert not inside.exists() and world.clients == []


def test_an_approval_file_inside_the_repository_is_refused(tmp_path, capsys):
    world = World()
    questions_path = write_questions(tmp_path / "questions.jsonl")
    inside = Path(__file__).parent / "fixtures" / "nrag_dev" / "snapshot.json"
    code = check.main(
        ["run", "--questions", str(questions_path), "--approval", str(inside), "--run-id", "NRAG-STG-CHECK-1",
         "--output", str(tmp_path / "result.json"), "--profile", "test-profile", "--idle-minutes", "45"],
        environ=ENV, credentials_factory=world.credentials, client_factory=world.factory,
        diagnostic_factory=world.diagnostic, clock=world.clock, sleep=world.sleep,
    )
    assert code == 1 and "approval: inside_git_worktree" in capsys.readouterr().err
    assert not (tmp_path / "result.json").exists() and world.clients == []


def transient():
    return ClientError({"Error": {"Code": "InternalServerErrorException", "Message": "test-cluster-ref"}},
                       "ExecuteStatement")


def test_a_transient_error_is_counted_and_the_run_goes_on(tmp_path):
    world = World()
    world.query_error, world.query_errors_left = transient(), 2
    code, result = run(tmp_path, world)
    assert code == 0 and result["status"] == "completed"
    assert result["after_idle"]["outcome"] == "error" and result["after_idle"]["code"] == "InternalServerErrorException"
    assert result["warm"]["other"] == 1 and result["warm"]["ok"] == 49
    assert result["criteria_met"]["warm_no_timeouts"] is False
    assert result["criteria_met"]["after_idle_within_limit"] is False
    assert "test-cluster-ref" not in json.dumps(result)


def test_repeated_errors_stop_the_run(tmp_path):
    world = World()
    world.query_error, world.query_errors_left = transient(), -1
    code, result = run(tmp_path, world)
    # 유휴 뒤 1회 + 따뜻한 5회에서 멈춘다. 행 수 확인은 진단 클라이언트라 성공한다.
    assert code == 1 and result["error"] == "too_many_errors" and result["embed_calls"] == 6
    assert result["warm"]["iterations"][-1]["outcome"] == "error"


def test_a_run_id_is_used_once_even_with_another_output(tmp_path, capsys):
    world = World()
    assert run(tmp_path, world)[0] == 0
    calls = len(world.clients)
    questions_path = tmp_path / "questions.jsonl"
    code = check.main(
        ["run", "--questions", str(questions_path), "--approval", str(tmp_path / "approval.json"), "--run-id",
         "NRAG-STG-CHECK-1", "--output", str(tmp_path / "second.json"), "--profile", "test-profile",
         "--idle-minutes", "45"],
        environ=ENV, credentials_factory=world.credentials, client_factory=world.factory,
        diagnostic_factory=world.diagnostic, clock=world.clock, sleep=world.sleep,
    )
    assert code == 1 and "run_id: already_used" in capsys.readouterr().err
    assert not (tmp_path / "second.json").exists() and len(world.clients) == calls


def test_another_database_is_refused_before_any_call(tmp_path, capsys):
    world = World()
    code, result = run(tmp_path, world, env={**ENV, hybrid.DATABASE_ENV: "nrag_prd"})
    assert code == 1 and result is None and world.clients == []
    assert "environment: not_the_stg_database" in capsys.readouterr().err


def test_the_result_names_the_database_only(tmp_path):
    _, result = run(tmp_path, World())
    assert result["database"] == "nrag_stg"


# --- 기준 경계 ---


def measured(p95=300, timeouts=0, other=0, over_tolerance=0, pairs=200, mismatches=0, skipped=0, first=300,
             first_outcome="ok"):
    return {
        "warm": {"count": 50, "timeouts": timeouts, "other": other, "total_ms": {"p95": p95}},
        "cosine": {"pairs": pairs, "over_tolerance": over_tolerance, "order_mismatches": mismatches,
                   "skipped": skipped},
        "after_idle": {"outcome": first_outcome, "total_ms": first},
    }


@pytest.mark.parametrize(("result", "name", "met"), [
    (measured(p95=1500), "warm_p95_within_limit", True),
    (measured(p95=1501), "warm_p95_within_limit", False),
    (measured(timeouts=1), "warm_no_timeouts", False),
    (measured(other=1), "warm_no_timeouts", False),
    (measured(first=2500), "after_idle_within_limit", True),
    (measured(first=2501), "after_idle_within_limit", False),
    (measured(first=300, first_outcome="timeout"), "after_idle_within_limit", False),
    (measured(over_tolerance=1), "cosine_within_tolerance", False),
    (measured(pairs=199), "cosine_within_tolerance", False),
    (measured(mismatches=1), "cosine_within_tolerance", False),
    (measured(skipped=1), "cosine_within_tolerance", False),
    (measured(), "cosine_within_tolerance", True),
])
def test_each_criterion_turns_at_its_limit(result, name, met):
    assert check.criteria(result)[name] is met


def test_criteria_are_unknown_until_measured():
    assert set(check.criteria({}).values()) == {None}
    partial = {"warm": {"count": 7, "timeouts": 0, "other": 0, "total_ms": {"p95": 300}}}
    assert check.criteria(partial)["warm_p95_within_limit"] is None


@pytest.mark.parametrize(("offset", "over"), [(9e-5, 0), (1.1e-4, 200)])
def test_the_cosine_tolerance_is_one_in_ten_thousand(tmp_path, offset, over):
    world = World()
    world.score_offset = offset
    _, result = run(tmp_path, world)
    assert result["cosine"]["over_tolerance"] == over


def test_stopped_runs_report_the_calls_they_made(tmp_path, capsys):
    world = World()
    world.index_rows = 0
    code, result = run(tmp_path, world)
    assert (result["embed_calls"], result["data_api_calls"]) == (1, 2)
    assert "STOPPED: embed_calls=1 data_api_calls=2" in capsys.readouterr().out


def test_an_access_error_during_the_warm_iterations_stops_there(tmp_path):
    world = World()
    world.query_error = ClientError({"Error": {"Code": "AccessDeniedException", "Message": "x"}}, "ExecuteStatement")

    original = world.execute_statement

    def after_three(**kwargs):
        world.query_errors_left = -1 if world.statements.count(hybrid._QUERY_SQL) >= 3 else 0
        return original(**kwargs)

    world.execute_statement = after_three
    code, result = run(tmp_path, world)
    assert code == 1 and result["error"] == "warm_access_denied"
    # 유휴 뒤 1 + 따뜻한 2회 성공 + 거부된 1회. Data API는 행 수 확인 1회가 더 있다.
    assert (result["embed_calls"], result["data_api_calls"]) == (4, 5)


def test_an_unexpected_failure_is_recorded_as_aborted(tmp_path):
    world = World()

    def broken(seconds):
        raise RuntimeError("test-secret-ref")

    world.sleep = broken
    code, result = run(tmp_path, world)
    assert code == 1 and result["status"] == "aborted" and result["error"] == "RuntimeError"
    assert (result["embed_calls"], result["data_api_calls"]) == (1, 2) and "test-secret-ref" not in json.dumps(result)


def test_an_invalid_run_id_is_refused(tmp_path, capsys):
    world = World()
    questions_path = write_questions(tmp_path / "questions.jsonl")
    (tmp_path / "approval.json").write_text(json.dumps(approval_for(questions_path, run_id="bad id")), encoding="utf-8")
    code = check.main(
        ["run", "--questions", str(questions_path), "--approval", str(tmp_path / "approval.json"), "--run-id",
         "bad id", "--output", str(tmp_path / "result.json"), "--profile", "test-profile", "--idle-minutes", "45"],
        environ=ENV, credentials_factory=world.credentials, client_factory=world.factory,
        diagnostic_factory=world.diagnostic, clock=world.clock, sleep=world.sleep,
    )
    assert code == 1 and "run_id: invalid" in capsys.readouterr().err and world.clients == []


def test_an_existing_output_does_not_use_up_the_run_id(tmp_path):
    world = World()
    (tmp_path / "result.json").write_text("kept", encoding="utf-8")
    questions_path = write_questions(tmp_path / "questions.jsonl")
    (tmp_path / "approval.json").write_text(json.dumps(approval_for(questions_path)), encoding="utf-8")
    args = ["run", "--questions", str(questions_path), "--approval", str(tmp_path / "approval.json"), "--run-id",
            "NRAG-STG-CHECK-1", "--profile", "test-profile", "--idle-minutes", "45", "--output"]
    kwargs = dict(environ=ENV, credentials_factory=world.credentials, client_factory=world.factory,
                  diagnostic_factory=world.diagnostic, clock=world.clock, sleep=world.sleep)
    assert check.main([*args, str(tmp_path / "result.json")], **kwargs) == 1
    assert not (tmp_path / "NRAG-STG-CHECK-1.started").exists()
    assert check.main([*args, str(tmp_path / "other.json")], **kwargs) == 0

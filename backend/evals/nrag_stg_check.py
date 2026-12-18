"""STG check for the note hybrid search: cosine scale and latency (MEG-306, decisions of 2026-12-09).

Two questions, answered with one approved local run against the STG Aurora index (reader secret, SELECT only):

1. Scale. Is Aurora's `1 - (embedding <=> q)` the same number as the local cosine (`evals.note_retrieval._cosine`)
   that the 0.35 threshold was chosen on? For 10 queries x top 20 rows, the stored vector is read back as text and the
   cosine is recomputed locally.
2. Latency. One call after idle, then 50 warm iterations of embed -> query through the production code path
   (`app.agent_hybrid_search`: a new client per call, connect 1 s, read 2 s, 3 s in total, no retries).

`plan` makes no AWS call. `run` needs an approval file. The result is MEASURED / NOT_JUDGED: it reports whether the
agreed criteria were met, and a human judges. Not measured here: the STS call (it needs a Vercel OIDC token) and the
Tokyo -> Seoul hop. Output carries counts, milliseconds, score differences and error codes only: no question text, no
note text, no ARN. See NRAG_STG_CHECK.md.
"""

import argparse
import json
import math
import os
import re
import sys
import time
from collections.abc import Callable, Mapping
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

from app import agent_hybrid_search as hybrid
from evals.note_retrieval import (
    MAX_QUESTION_CHARS,
    PRICE_PER_1K_TOKENS,
    PRICE_VERSION,
    _RUN_ID,
    _cosine,
    _inside_git,
    _is_int,
    _strict_json,
    canonical,
    cost_usd,
    reserved_tokens,
    sha256,
)
from evals.schema import DatasetError

QUESTIONS_FORMAT = "nrag-stg-questions-v1"
APPROVAL_FORMAT = "nrag-stg-check-approval-v1"
RESULT_FORMAT = "nrag-stg-check-v1"

QUERIES = 10
ROUNDS = 5
WARM_ITERATIONS = QUERIES * ROUNDS
EMBED_CALLS = 1 + WARM_ITERATIONS  # one call after idle + warm iterations
DATA_API_CALLS = 1 + 1 + WARM_ITERATIONS + QUERIES  # after idle + row count + warm + diagnostics
MAX_EMBED_CALLS = 60
MAX_DATA_API_CALLS = 80
MAX_COST_USD = Decimal("0.01")
MIN_INTERVAL_SECONDS = 0.2
# This tool measures staging only. The database name is not a secret; the ARNs are.
STG_DATABASE = "nrag_stg"
# Stop when this many warm iterations failed for a reason other than a timeout: the numbers would not mean much.
MAX_OTHER_FAILURES = 5

# Criteria agreed on MEG-306 (2026-12-09). The run reports them; a human judges.
COSINE_TOLERANCE = 1e-4
COSINE_FAIL = 1e-3
TIE = 1e-6
WARM_P95_MS = 1500
AFTER_IDLE_MS = 2500
BUDGET_MS = int(hybrid.TOTAL_TIMEOUT_SECONDS * 1000)

DIAGNOSTIC_READ_TIMEOUT_SECONDS = 30
DIAGNOSTIC_CONNECT_TIMEOUT_SECONDS = 5

_SCORE = " AS score "
if hybrid._QUERY_SQL.count(_SCORE) != 1:  # pragma: no cover - guards a change in the production SQL
    raise RuntimeError("nrag_stg_check: production query changed shape")
# The production query plus the stored vector as text. Same filter, order and limit.
DIAGNOSTIC_SQL = hybrid._QUERY_SQL.replace(_SCORE, " AS score, embedding::text AS embedding ")
COUNT_SQL = "SELECT count(*) FROM public.nrag_chunk WHERE model_id = :model_id AND chunk_rule = :chunk_rule"

_QUESTION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")


class Stop(Exception):
    """The run cannot go on. `code` is a fixed word; nothing from AWS messages is kept."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


# --- inputs ---


def load_questions(path: Path) -> list[dict[str, str]]:
    """JSONL, one object per line with exactly `id` and `question`. The first QUERIES by id are used."""
    rows: dict[str, str] = {}
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeError):
        raise DatasetError("questions: unreadable_utf8_file") from None
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            data = _strict_json(line)
        except (ValueError, TypeError, RecursionError):
            raise DatasetError(f"line {number}: invalid_json") from None
        if not isinstance(data, dict) or set(data) != {"id", "question"}:
            raise DatasetError(f"line {number}: invalid_shape")
        ident, question = data["id"], data["question"]
        if not isinstance(ident, str) or not _QUESTION_ID.fullmatch(ident):
            raise DatasetError(f"line {number}: invalid_id")
        if not isinstance(question, str) or not question.strip() or len(question) > MAX_QUESTION_CHARS:
            raise DatasetError(f"line {number}: invalid_question")
        if ident in rows:
            raise DatasetError(f"line {number}: duplicate_id")
        rows[ident] = question
    if len(rows) < QUERIES:
        raise DatasetError("questions: too_few")
    return [{"id": ident, "question": rows[ident]} for ident in sorted(rows)[:QUERIES]]


def identity(questions: list[dict[str, str]]) -> dict[str, Any]:
    """What an approval stands for. Any change to the questions, the model settings, the SQL or the plan changes it."""
    return {
        "format": RESULT_FORMAT,
        "questions": [{"id": row["id"], "sha256": sha256(row["question"])} for row in questions],
        "embedding": {
            "model_id": hybrid.MODEL_ID, "dimensions": hybrid.DIMENSIONS, "normalize": hybrid.NORMALIZE,
            "query_format": hybrid.QUERY_FORMAT, "chunk_rule": hybrid.CHUNK_RULE,
        },
        "sql_sha256": sha256(hybrid._QUERY_SQL + "\n" + DIAGNOSTIC_SQL + "\n" + COUNT_SQL),
        "plan": {"queries": QUERIES, "rounds": ROUNDS, "embed_calls": EMBED_CALLS, "data_api_calls": DATA_API_CALLS},
        "timeouts": {
            "connect": hybrid.CONNECT_TIMEOUT_SECONDS, "read": hybrid.READ_TIMEOUT_SECONDS,
            "total": hybrid.TOTAL_TIMEOUT_SECONDS,
        },
        "price_version": PRICE_VERSION,
    }


def plan(questions: list[dict[str, str]]) -> dict[str, Any]:
    per_round = sum(reserved_tokens(row["question"]) for row in questions)
    tokens = reserved_tokens(questions[0]["question"]) + ROUNDS * per_round
    ident = identity(questions)
    return {
        "identity": ident,
        "identity_sha256": sha256(canonical(ident)),
        "embed_calls": EMBED_CALLS,
        "data_api_calls": DATA_API_CALLS,
        "generation_calls": 0,
        "reserved_tokens": tokens,
        "reserved_cost_usd": str(cost_usd(tokens)),
    }


def load_approval(path: Path) -> dict[str, Any]:
    try:
        data = _strict_json(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError):
        raise DatasetError("approval: unreadable_utf8_file") from None
    except (ValueError, TypeError, RecursionError):
        raise DatasetError("approval: invalid_json") from None
    fields = {"format", "run_id", "identity_sha256", "max_embed_calls", "max_data_api_calls", "max_cost_usd",
              "approved_by", "approved_at", "approval_ref"}
    if not isinstance(data, dict) or set(data) != fields or data["format"] != APPROVAL_FORMAT:
        raise DatasetError("approval: invalid_shape")
    for name in ("run_id", "identity_sha256", "approved_by", "approved_at", "approval_ref"):
        if not isinstance(data[name], str) or not data[name].strip():
            raise DatasetError(f"approval: missing_{name}")
    if not _is_int(data["max_embed_calls"]) or not EMBED_CALLS <= data["max_embed_calls"] <= MAX_EMBED_CALLS:
        raise DatasetError("approval: max_embed_calls_out_of_range")
    if not _is_int(data["max_data_api_calls"]) or not DATA_API_CALLS <= data["max_data_api_calls"] <= MAX_DATA_API_CALLS:
        raise DatasetError("approval: max_data_api_calls_out_of_range")
    try:
        max_cost = Decimal(data["max_cost_usd"]) if isinstance(data["max_cost_usd"], str) else None
    except ArithmeticError:
        max_cost = None
    if max_cost is None or not max_cost.is_finite() or not Decimal(0) < max_cost <= MAX_COST_USD:
        raise DatasetError("approval: max_cost_out_of_range")
    return {**data, "max_cost": max_cost}


def private_path(path: Path) -> Path:
    if _inside_git(path.parent):
        raise DatasetError("output: inside_git_worktree")
    return path


# --- AWS ---


def load_credentials(profile: str) -> dict[str, str | None]:
    """Temporary credentials of the local profile (a human signs in first). Never printed or stored."""
    import boto3

    try:
        found = boto3.session.Session(profile_name=profile).get_credentials()
        frozen = found.get_frozen_credentials() if found else None
    except Exception:  # noqa: BLE001 - any profile or sign-in problem ends the run before a call
        frozen = None
    if frozen is None or not frozen.access_key or not frozen.secret_key:
        raise Stop("no_credentials")
    return {"AccessKeyId": frozen.access_key, "SecretAccessKey": frozen.secret_key, "SessionToken": frozen.token}


def diagnostic_client(region: str, credentials: Mapping[str, str | None]):
    """rds-data client for the two diagnostic statements. Longer read timeout: the stored vectors are ~0.25 MB."""
    import boto3
    from botocore.config import Config

    return boto3.session.Session().client(
        "rds-data",
        region_name=region,
        aws_access_key_id=credentials["AccessKeyId"],
        aws_secret_access_key=credentials["SecretAccessKey"],
        aws_session_token=credentials["SessionToken"],
        config=Config(connect_timeout=DIAGNOSTIC_CONNECT_TIMEOUT_SECONDS,
                      read_timeout=DIAGNOSTIC_READ_TIMEOUT_SECONDS, retries={"total_max_attempts": 1}),
    )


def _parameters(vector_text: str | None) -> list[dict[str, Any]]:
    parameters = [
        {"name": "model_id", "value": {"stringValue": hybrid.MODEL_ID}},
        {"name": "chunk_rule", "value": {"stringValue": hybrid.CHUNK_RULE}},
    ]
    if vector_text is not None:
        parameters.insert(0, {"name": "q", "value": {"stringValue": vector_text}})
    return parameters


def _stored_vector(text: Any) -> list[float]:
    if not isinstance(text, str) or not text.startswith("[") or not text.endswith("]"):
        raise Stop("invalid_response")
    try:
        vector = [float(part) for part in text[1:-1].split(",")]
    except ValueError:
        raise Stop("invalid_response") from None
    if len(vector) != hybrid.DIMENSIONS or not all(math.isfinite(x) for x in vector):
        raise Stop("invalid_response")
    return vector


def parse_diagnostic(response: Any) -> list[dict[str, Any]]:
    records = response.get("records") if isinstance(response, Mapping) else None
    if not isinstance(records, list):
        raise Stop("invalid_response")
    rows = []
    for record in records:
        if not isinstance(record, list) or len(record) != 5:
            raise Stop("invalid_response")
        try:
            hit = hybrid._parse_hits({"records": [record[:4]]})[0]
        except hybrid.SemanticUnavailable:
            raise Stop("invalid_response") from None
        # A NaN score would compare false against every limit and read as "within tolerance".
        if not math.isfinite(hit.score):
            raise Stop("invalid_response")
        rows.append({"key": (hit.note_id, hit.text_hash), "score": hit.score,
                     "vector": _stored_vector(hybrid._field(record[4], "stringValue"))})
    return rows


def same_order(production: list[tuple[int, str]], rows: list[dict[str, Any]]) -> bool:
    """The diagnostic rows come back in the production order. Rows whose scores tie within TIE may swap."""
    if len(production) != len(rows) or sorted(production) != sorted(row["key"] for row in rows):
        return False
    score = {row["key"]: row["score"] for row in rows}
    return all(key == row["key"] or abs(score[key] - row["score"]) <= TIE for key, row in zip(production, rows))


# --- measuring ---


def percentile(values: list[int], percent: int) -> int | None:
    """Nearest rank. None when there is nothing to rank."""
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(percent / 100 * len(ordered)) - 1)]


def _summary(values: list[int]) -> dict[str, int | None]:
    return {"p50": percentile(values, 50), "p95": percentile(values, 95), "max": max(values) if values else None}


class _Run:
    """One approved run. Keeps the counters that the caps are checked against."""

    def __init__(self, approval, settings, credentials, client_factory, diagnostic_factory, clock, sleep) -> None:
        self.approval = approval
        self.settings = settings
        self.credentials = credentials
        self.diagnostic_factory = diagnostic_factory
        self.clock = clock
        self.sleep = sleep
        self.search = hybrid.AuroraSemanticSearch(None, client_factory=client_factory, clock=clock)
        self.embed_calls = 0
        self.data_api_calls = 0
        self.tokens = 0
        self._diagnostic = None

    def _reserve_embed(self, question: str) -> None:
        tokens = reserved_tokens(question)
        if self.embed_calls + 1 > self.approval["max_embed_calls"]:
            raise Stop("embed_call_cap")
        if cost_usd(self.tokens + tokens) > self.approval["max_cost"]:
            raise Stop("cost_cap")
        self.embed_calls += 1
        self.tokens += tokens

    def _reserve_data_api(self) -> None:
        if self.data_api_calls + 1 > self.approval["max_data_api_calls"]:
            raise Stop("data_api_call_cap")
        self.data_api_calls += 1

    def iteration(self, question: str) -> dict[str, Any]:
        """embed -> query the way a turn does it: new clients, production timeouts, one 3 s budget."""
        row: dict[str, Any] = {"embed_ms": None, "query_ms": None, "total_ms": None, "outcome": "ok", "step": "",
                               "code": "", "vector": None, "keys": None}
        started = self.clock()
        deadline = started + hybrid.TOTAL_TIMEOUT_SECONDS
        step = "embed"
        try:
            self._reserve_embed(question)
            vector = self._timed(step, deadline, lambda left: self.search._embed(
                self.settings, self.credentials, question, left))
            row["embed_ms"] = round((self.clock() - started) * 1000)
            step = "query"
            self._reserve_data_api()
            at = self.clock()
            hits = self._timed(step, deadline, lambda left: self.search._query(
                self.settings, self.credentials, vector, left))
            row["query_ms"] = round((self.clock() - at) * 1000)
            row["vector"], row["keys"] = vector, [(hit.note_id, hit.text_hash) for hit in hits]
        except hybrid.SemanticUnavailable as error:
            row.update(outcome=error.reason, step=step, code=error.code)
        row["total_ms"] = round((self.clock() - started) * 1000)
        if row["outcome"] == "ok" and row["total_ms"] > BUDGET_MS:
            row.update(outcome=hybrid.REASON_TIMEOUT, step="total")
        return row

    def _timed(self, step: str, deadline: float, work: Callable[[float], Any]) -> Any:
        return self.search._call(step, deadline, work)

    def _statement(self, sql: str, vector_text: str | None) -> Any:
        self._reserve_data_api()
        if self._diagnostic is None:
            self._diagnostic = self.diagnostic_factory(self.settings.region, self.credentials)
        try:
            return self._diagnostic.execute_statement(
                resourceArn=self.settings.cluster_arn, secretArn=self.settings.secret_arn,
                database=self.settings.database, sql=sql, parameters=_parameters(vector_text),
            )
        except Exception as error:  # noqa: BLE001 - keep the code only
            raise Stop(f"diagnostic_{hybrid._reason_for(hybrid._aws_code(error))}") from None

    def index_rows(self) -> int:
        response = self._statement(COUNT_SQL, None)
        try:
            count = response["records"][0][0]["longValue"]
        except (KeyError, IndexError, TypeError):
            raise Stop("invalid_response") from None
        if not _is_int(count):
            raise Stop("invalid_response")
        return count

    def diagnose(self, vector: list[float], production: list[tuple[int, str]]) -> dict[str, Any]:
        rows = parse_diagnostic(self._statement(DIAGNOSTIC_SQL, hybrid.vector_literal(vector)))
        diffs = [abs(row["score"] - _cosine(vector, row["vector"])) for row in rows]
        return {
            "rows": len(rows),
            "max_abs_diff": max(diffs) if diffs else None,
            "over_tolerance": sum(not diff <= COSINE_TOLERANCE for diff in diffs),
            "over_fail": sum(not diff <= COSINE_FAIL for diff in diffs),
            "same_order": same_order(production, rows),
            "rows_at_threshold": sum(row["score"] >= hybrid.THRESHOLD for row in rows),
        }


# These will not get better by trying again. Timeouts, throttling and unclassified errors are counted instead.
_FATAL = frozenset({hybrid.REASON_ACCESS_DENIED, hybrid.REASON_NOT_FOUND, hybrid.REASON_INVALID_RESPONSE})


def _public(row: dict[str, Any]) -> dict[str, Any]:
    return {key: row[key] for key in ("embed_ms", "query_ms", "total_ms", "outcome", "step", "code")}


def measure(questions: list[dict[str, str]], run: _Run, result: dict[str, Any]) -> None:
    """Fills `result` as it goes, so an aborted run still reports what it did."""
    first = run.iteration(questions[0]["question"])
    result["after_idle"] = _public(first)
    if first["outcome"] in _FATAL:
        raise Stop(f"after_idle_{first['outcome']}")
    result["index_rows"] = run.index_rows()
    if result["index_rows"] == 0:
        raise Stop("empty_index")

    warm: list[dict[str, Any]] = []
    vectors: dict[int, tuple[list[float], list[tuple[int, str]]]] = {}
    result["warm"] = {"iterations": warm}
    for _round in range(ROUNDS):
        for index, row in enumerate(questions):
            run.sleep(MIN_INTERVAL_SECONDS)
            measured = run.iteration(row["question"])
            warm.append(_public(measured))
            if measured["outcome"] in _FATAL:
                raise Stop(f"warm_{measured['outcome']}")
            if sum(done["outcome"] not in ("ok", hybrid.REASON_TIMEOUT) for done in warm) >= MAX_OTHER_FAILURES:
                raise Stop("too_many_errors")
            if measured["outcome"] == "ok" and index not in vectors:
                vectors[index] = (measured["vector"], measured["keys"])

    ok = [row for row in warm if row["outcome"] == "ok"]
    result["warm"].update(
        count=len(warm), ok=len(ok),
        timeouts=sum(row["outcome"] == hybrid.REASON_TIMEOUT for row in warm),
        other=sum(row["outcome"] not in ("ok", hybrid.REASON_TIMEOUT) for row in warm),
        embed_ms=_summary([row["embed_ms"] for row in ok]),
        query_ms=_summary([row["query_ms"] for row in ok]),
        total_ms=_summary([row["total_ms"] for row in ok]),
    )
    p95 = result["warm"]["total_ms"]["p95"]
    result["warm"]["margin_ms"] = None if p95 is None else BUDGET_MS - p95

    queries = []
    result["cosine"] = {"queries": queries}
    for index, row in enumerate(questions):
        if index not in vectors:
            queries.append({"id": row["id"], "rows": 0, "skipped": True})
            continue
        queries.append({"id": row["id"], "skipped": False, **run.diagnose(*vectors[index])})
    done = [query for query in queries if not query["skipped"]]
    diffs = [query["max_abs_diff"] for query in done if query["max_abs_diff"] is not None]
    result["cosine"].update(
        pairs=sum(query["rows"] for query in done),
        max_abs_diff=max(diffs) if diffs else None,
        over_tolerance=sum(query["over_tolerance"] for query in done),
        over_fail=sum(query["over_fail"] for query in done),
        order_mismatches=sum(not query["same_order"] for query in done),
        skipped=len(queries) - len(done),
    )


def criteria(result: dict[str, Any]) -> dict[str, bool | None]:
    """Whether each agreed criterion was met. None = not measured. This is a report, not a verdict."""
    warm, cosine, first = result.get("warm") or {}, result.get("cosine") or {}, result.get("after_idle") or {}
    complete = warm.get("count") == WARM_ITERATIONS
    p95 = (warm.get("total_ms") or {}).get("p95")
    pairs = cosine.get("pairs")
    return {
        "warm_p95_within_limit": (p95 is not None and p95 <= WARM_P95_MS) if complete else None,
        "warm_no_timeouts": (warm.get("timeouts") == 0 and warm.get("other") == 0) if complete else None,
        "cosine_within_tolerance": (
            pairs == QUERIES * hybrid.CANDIDATES and cosine.get("over_tolerance") == 0
            and cosine.get("order_mismatches") == 0 and cosine.get("skipped") == 0
        ) if pairs is not None else None,
        "after_idle_within_limit": (
            first.get("outcome") == "ok" and first.get("total_ms") <= AFTER_IDLE_MS
        ) if first else None,
    }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def execute(questions, approval, run_id, idle_minutes, output: Path, *, environ, profile, credentials_factory,
            client_factory, diagnostic_factory, clock, sleep) -> dict[str, Any]:
    planned = plan(questions)
    if not _RUN_ID.fullmatch(run_id):
        raise DatasetError("run_id: invalid")
    if approval["run_id"] != run_id:
        raise DatasetError("approval: run_id_mismatch")
    if approval["identity_sha256"] != planned["identity_sha256"]:
        raise DatasetError("approval: identity_mismatch")
    if cost_usd(planned["reserved_tokens"]) > approval["max_cost"]:
        raise DatasetError("approval: reserved_cost_over_cap")
    settings = hybrid.NragSettings.from_env(environ)
    if settings is None:
        raise DatasetError("environment: nrag_settings_missing")
    if settings.database != STG_DATABASE:
        raise DatasetError("environment: not_the_stg_database")
    # One approval, one run: the run_id is claimed next to the output before the first call, and the output is
    # never overwritten. A stopped run needs a new run_id and a new approval.
    marker = output.parent / f"{run_id}.started"
    if marker.exists():
        raise DatasetError("run_id: already_used")
    stream = output.open("x", encoding="utf-8")
    try:
        marker.open("x", encoding="utf-8").close()
    except OSError:
        stream.close()
        output.unlink()
        raise DatasetError("run_id: already_used") from None
    result: dict[str, Any] = {
        "format": RESULT_FORMAT, "run_id": run_id, "identity_sha256": planned["identity_sha256"],
        "identity": planned["identity"], "approval_ref": approval["approval_ref"], "database": settings.database,
        "idle_minutes_reported": idle_minutes, "started_at": _now(), "status": "aborted", "error": None,
        "measured": "MEASURED", "verdict": "NOT_JUDGED",
        "limits": {"warm_p95_ms": WARM_P95_MS, "after_idle_ms": AFTER_IDLE_MS, "budget_ms": BUDGET_MS,
                   "cosine_tolerance": COSINE_TOLERANCE, "cosine_fail": COSINE_FAIL},
        "not_measured": ["sts_assume_role_with_web_identity", "tokyo_to_seoul_network"],
    }
    run = None
    try:
        run = _Run(approval, settings, credentials_factory(profile), client_factory, diagnostic_factory, clock, sleep)
        measure(questions, run, result)
        result["status"] = "completed"
    except Stop as stop:
        result["status"], result["error"] = "stopped", stop.code
    except Exception as error:  # noqa: BLE001 - the record is written whatever happened; the code only
        result["error"] = hybrid._aws_code(error)
    finally:
        with stream:
            tokens = run.tokens if run else 0
            result.update(
                finished_at=_now(), embed_calls=run.embed_calls if run else 0,
                data_api_calls=run.data_api_calls if run else 0, generation_calls=0, reserved_tokens=tokens,
                cost_estimate_usd=str(cost_usd(tokens)), price_per_1k_tokens_usd=str(PRICE_PER_1K_TOKENS),
                criteria_met=criteria(result),
            )
            json.dump(result, stream, ensure_ascii=False, allow_nan=False, indent=2)
    return result


def main(
    argv: list[str] | None = None,
    *,
    environ: Mapping[str, str] | None = None,
    credentials_factory: Callable[[str], Mapping[str, str | None]] = load_credentials,
    client_factory: hybrid.ClientFactory | None = None,
    diagnostic_factory: Callable[[str, Mapping[str, str | None]], Any] = diagnostic_client,
    clock: Callable[[], float] = time.perf_counter,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    parser = argparse.ArgumentParser(description="NRAG STG cosine and latency check (MEG-306)")
    subs = parser.add_subparsers(dest="command", required=True)
    for name in ("plan", "run"):
        sub = subs.add_parser(name)
        sub.add_argument("--questions", type=Path, required=True, help="private JSONL: id and question per line")
        if name == "run":
            sub.add_argument("--approval", type=Path, required=True)
            sub.add_argument("--run-id", required=True)
            sub.add_argument("--output", type=Path, required=True, help="result file outside the Git worktree")
            sub.add_argument("--profile", required=True, help="AWS CLI profile a human has signed in to")
            sub.add_argument("--idle-minutes", type=int, required=True,
                             help="minutes since the last call to this Aurora cluster, as checked by a human")
    args = parser.parse_args(argv)
    try:
        if _inside_git(args.questions.parent):
            raise DatasetError("questions: inside_git_worktree")
        if args.command == "run" and _inside_git(args.approval.parent):
            raise DatasetError("approval: inside_git_worktree")
        questions = load_questions(args.questions)
        if args.command == "plan":
            planned = plan(questions)
            print(json.dumps({key: planned[key] for key in (
                "identity_sha256", "embed_calls", "data_api_calls", "generation_calls", "reserved_tokens",
                "reserved_cost_usd")}))
            print(f"caps: max_embed_calls<={MAX_EMBED_CALLS}, max_data_api_calls<={MAX_DATA_API_CALLS}, "
                  f"max_cost_usd<={MAX_COST_USD}; no AWS call made")
            return 0
        if args.idle_minutes < 0:
            raise DatasetError("idle_minutes: negative")
        result = execute(
            questions, load_approval(args.approval), args.run_id, args.idle_minutes, private_path(args.output),
            environ=os.environ if environ is None else environ, profile=args.profile,
            credentials_factory=credentials_factory, client_factory=client_factory,
            diagnostic_factory=diagnostic_factory, clock=clock, sleep=sleep,
        )
    except DatasetError as error:
        print(str(error), file=sys.stderr)
        return 1
    except FileExistsError:
        print("run: output_exists", file=sys.stderr)
        return 1
    except OSError:
        print("run: file_error", file=sys.stderr)
        return 1
    print(f"{result['status'].upper()}: embed_calls={result['embed_calls']} data_api_calls={result['data_api_calls']} "
          f"cost_estimate_usd={result['cost_estimate_usd']} error={result['error']} verdict=NOT_JUDGED")
    return 0 if result["status"] == "completed" else 1


if __name__ == "__main__":
    raise SystemExit(main())

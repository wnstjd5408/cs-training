"""NRAG-DEV note retrieval pre-measurement (MEG-306 PRD v0.2 step 1.5, tech review v0.2 sections 1.2-1.4, 2.3, 5).

Compares three rankings of public note paragraphs over a frozen snapshot:
  keyword  - the app's note-keyword-v1 ranking (app.agent_note_search), unchanged
  semantic - cosine similarity of Titan Text Embeddings V2 vectors (no Knowledge Base)
  hybrid   - reciprocal rank fusion (RRF, k=60) of the keyword and semantic top 20

Commands:
  validate  format and snapshot checks only (no network)
  embed     the ONLY command that calls AWS (bedrock-runtime InvokeModel, Seoul). It runs only with an
            approval file whose run_id and identity hash match, reserves the worst-case cost before any call,
            never retries, sends at most 5 requests per second and caches vectors by sha256 key.
            `--dry-run` prints the plan (calls, reserved cost, identity hash) without AWS.
  run       offline measurement from cached vectors. Results are MEASURED / NOT_JUDGED.

Errors and logs print only line numbers, fixed codes and counts, never note or question text.
See NOTE_RETRIEVAL.md for formats, metrics and the approval procedure.
"""

import argparse
import hashlib
import json
import math
import re
import sys
import time
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

from app.agent_note_search import (
    CONTEXT_WEIGHT,
    MAX_CHUNK_CHARS,
    MAX_RESULTS,
    _candidates,
    _score,
    keywords,
    note_chunks,
    search_notes,
)
from app.agent_note_search import (
    RETRIEVAL_VERSION as KEYWORD_VERSION,
)
from app.agent_retrieval import Paragraph, RetrievalContext
from app.agent_wiki_search import CHUNK_RULE_VERSION

from . import note_aliases
from .dataset import _invalid_constant, _no_duplicates
from .runner import private_path
from .schema import DatasetError

CASE_FORMAT = "nrag-dev-v1"
SNAPSHOT_FORMAT = "nrag-snapshot-v1"
APPROVAL_FORMAT = "nrag-embed-approval-v1"
VECTOR_FORMAT = "nrag-vector-v1"
RUN_LOG_FORMAT = "nrag-embed-run-v1"
RESULT_FORMAT = "nrag-retrieval-eval-v1"

# Embedding settings (AWS docs "Amazon Titan Text Embeddings V2" request body, checked 2026-11-30).
MODEL_ID = "amazon.titan-embed-text-v2:0"
REGION = "ap-northeast-2"
DIMENSIONS = 1024
NORMALIZE = True
# Titan V2 input limit: 8,192 tokens or 50,000 characters (AWS docs, checked 2026-11-29).
MAX_INPUT_CHARS = 50000
PASSAGE_FORMAT = "title-section-text-v1"  # PRD 5.2: "title\nsection\n\nparagraph"
QUERY_FORMAT = "question-topic-v1"  # PRD 5.4: question + topic name, never the selection text
# question-only-v1: the question alone, no topic name (tech review T6 step 1, R2 2026-12-03). Opt-in via
# --query-format; the default stays the PRD format. Part of the identity, so approvals bind to it.
# question-alias-v1: the question plus the partner of each note alias pair whose other side it names (MEG-306
# candidate A', 2026-12-16). Needs a reviewed alias file (--aliases); both the keyword and the semantic line use the expanded text.
ALIAS_QUERY_FORMAT = "question-alias-v1"
QUERY_FORMATS = (QUERY_FORMAT, "question-only-v1", ALIAS_QUERY_FORMAT)
# Formats that need nothing but the case itself (validate checks their length up front).
_PLAIN_FORMATS = (QUERY_FORMAT, "question-only-v1")
# Seoul on-demand price per 1K input tokens (MEG-306 Price List API, 2026-11-27). Changing it changes the identity.
PRICE_PER_1K_TOKENS = Decimal("0.0000246")
PRICE_VERSION = "titan-v2-apne2-2026-11-27"

# Per-run caps (tech review T2, governance 8.1 exception recorded 2026-11-30).
MAX_CALLS = 1000
MAX_COST_USD = Decimal("0.05")
MIN_INTERVAL_SECONDS = 0.2  # at most 5 requests per second
CONNECT_TIMEOUT_SECONDS = 5
READ_TIMEOUT_SECONDS = 30

RRF_K = 60  # tech review T8: fixed, not tuned on NRAG-DEV
CANDIDATES = 20  # per side before fusion (PRD 5.4)
K = MAX_RESULTS  # evidence paragraph cap (5)

TYPES = ("A", "B", "C", "D", "E", "F", "prototype")
SPLITS = ("tune", "check")
PROVENANCES = ("synthetic", "curated")
# ai_reviewed: checked by an independent AI reviewer instead of a human (tech review 2.2 exception, 2026-12-02).
# Allowed only in the tune split; the gate reads the check split, which a human approves.
REVIEW_STATUSES = ("draft", "approved", "ai_reviewed")
MAX_QUESTION_CHARS = 1000
FIELDS = (
    "case_id", "provenance", "author", "reviewer", "review_status", "text", "topic_label", "type", "split",
    "gold", "origin_ref",
)
_CASE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_RUN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_ERROR_CODE = re.compile(r"[A-Za-z][A-Za-z0-9.]{0,63}")


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _strict_json(text: str) -> Any:
    return json.loads(text, object_pairs_hook=_no_duplicates, parse_constant=_invalid_constant)


def _inside_git(path: Path) -> bool:
    path = path.resolve()
    return any((parent / ".git").exists() for parent in (path, *path.parents))


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


# --- loading ---


def load_snapshot(path: Path) -> dict[str, Any]:
    try:
        data = _strict_json(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError):
        raise DatasetError("snapshot: unreadable_utf8_file") from None
    except (ValueError, TypeError, RecursionError) as error:
        raise DatasetError(str(error) if isinstance(error, DatasetError) else "snapshot: invalid_json") from None
    if not isinstance(data, dict) or set(data) != {"format", "provenance", "notes"}:
        raise DatasetError("snapshot: invalid_shape")
    if data["format"] != SNAPSHOT_FORMAT:
        raise DatasetError("snapshot: unknown_format")
    if data["provenance"] not in PROVENANCES:
        raise DatasetError("snapshot: invalid_provenance")
    notes = data["notes"]
    # Rows have the shape of SupabaseClient.list_published_note_bodies (public notes only).
    if not isinstance(notes, list) or not all(
        isinstance(row, dict) and set(row) == {"id", "revision", "title", "body_markdown"}
        and _is_int(row["id"]) and row["id"] > 0 and _is_int(row["revision"])
        and isinstance(row["title"], str) and isinstance(row["body_markdown"], str)
        for row in notes
    ):
        raise DatasetError("snapshot: invalid_notes")
    if len({row["id"] for row in notes}) != len(notes):
        raise DatasetError("snapshot: duplicate_note_id")
    return data


def load_cases(path: Path) -> list[tuple[int, dict[str, Any]]]:
    cases = []
    try:
        with path.open(encoding="utf-8-sig") as stream:
            for number, line in enumerate(stream, 1):
                if not line.strip():
                    continue
                try:
                    data = _strict_json(line)
                except (ValueError, TypeError, RecursionError) as error:
                    reason = str(error) if isinstance(error, DatasetError) else "invalid_json"
                    raise DatasetError(f"line {number}: {reason}") from None
                cases.append((number, data))
    except (OSError, UnicodeError):
        raise DatasetError("cases: unreadable_utf8_file") from None
    return cases


def check_private_inputs(snapshot: dict[str, Any], cases, snapshot_path: Path, cases_path: Path) -> None:
    """Curated (real) material must live outside any git work tree (backend/evals/README.md rule)."""
    if snapshot["provenance"] == "curated" and _inside_git(snapshot_path):
        raise DatasetError("snapshot: curated_inside_git")
    if any(isinstance(case, dict) and case.get("provenance") == "curated" for _, case in cases) and _inside_git(cases_path):
        raise DatasetError("cases: curated_inside_git")


# --- corpus ---


@dataclass(frozen=True)
class Passage:
    """One paragraph the app's note search could return: note_chunks of a public note with a title."""

    note_id: int
    index: int
    section: str | None
    text: str
    title: str

    @property
    def key(self) -> tuple[int, str | None, str]:
        return (self.note_id, self.section, sha256(self.text))


def corpus(snapshot: dict[str, Any]) -> list[Passage]:
    """Same candidate rule as agent_note_search._candidates: notes need a non-blank title and a string body."""
    out = []
    for note in snapshot["notes"]:
        title = note["title"]
        if not title.strip():
            continue
        for index, chunk in enumerate(note_chunks(note["body_markdown"])):
            out.append(Passage(note["id"], index, chunk.section, chunk.text, title))
    return out


def passage_input(passage: Passage) -> str:
    return f"{passage.title}\n{passage.section or ''}\n\n{passage.text}"


def _check_aliases(query_format: str, aliases: dict[str, Any] | None) -> None:
    if query_format not in QUERY_FORMATS:
        raise DatasetError("query_format: unknown")
    if query_format == ALIAS_QUERY_FORMAT:
        if aliases is None:
            raise DatasetError("aliases: required_for_alias_format")
        note_aliases.require_usable(aliases)
    elif aliases is not None:
        raise DatasetError("aliases: only_with_alias_format")


def question_text(case: dict[str, Any], query_format: str = QUERY_FORMAT,
                  aliases: dict[str, Any] | None = None) -> str:
    """The question both lines search with: expanded under the alias format, the case text otherwise."""
    _check_aliases(query_format, aliases)
    if query_format == ALIAS_QUERY_FORMAT:
        return note_aliases.expand(case["text"], aliases)[0]
    return case["text"]


def query_input(case: dict[str, Any], query_format: str = QUERY_FORMAT,
                aliases: dict[str, Any] | None = None) -> str:
    _check_aliases(query_format, aliases)
    if query_format == ALIAS_QUERY_FORMAT:
        return question_text(case, query_format, aliases)
    topic = case["topic_label"].strip()
    if query_format == "question-only-v1" or not topic:
        return case["text"]
    return f"{case['text']}\n{topic}"


def vector_key(text: str) -> str:
    """Cache key: model settings and the exact input text. The text itself is never stored."""
    return sha256(canonical([MODEL_ID, DIMENSIONS, NORMALIZE, text]))


# --- validation ---


def _case_shape(case: Any) -> str | None:
    if not isinstance(case, dict):
        return "not_an_object"
    if any(name not in case for name in FIELDS):
        return "missing_field"
    if set(case) - set(FIELDS):
        return "unknown_field"
    if not isinstance(case["case_id"], str) or not _CASE_ID.fullmatch(case["case_id"]):
        return "invalid_case_id"
    if case["provenance"] not in PROVENANCES:
        return "invalid_provenance"
    if not isinstance(case["author"], str) or not case["author"].strip():
        return "invalid_author"
    if case["review_status"] not in REVIEW_STATUSES or not isinstance(case["reviewer"], str):
        return "invalid_review"
    if case["review_status"] == "approved" and not case["reviewer"].strip():
        return "approved_without_reviewer"
    if case["review_status"] == "ai_reviewed" and not case["reviewer"].strip():
        return "ai_reviewed_without_reviewer"
    if not isinstance(case["text"], str) or not case["text"].strip():
        return "invalid_text"
    if len(case["text"]) > MAX_QUESTION_CHARS:
        return "question_too_long"
    if not isinstance(case["topic_label"], str):
        return "invalid_topic_label"
    if case["type"] not in TYPES:
        return "invalid_type"
    if case["split"] not in SPLITS:
        return "invalid_split"
    if case["review_status"] == "ai_reviewed" and case["split"] != "tune":
        return "ai_reviewed_outside_tune"
    gold = case["gold"]
    if not isinstance(gold, list) or not all(
        isinstance(item, dict) and set(item) == {"note_id", "section", "text_sha256"}
        and _is_int(item["note_id"]) and item["note_id"] > 0
        and (item["section"] is None or isinstance(item["section"], str))
        and isinstance(item["text_sha256"], str) and _SHA256.fullmatch(item["text_sha256"])
        for item in gold
    ):
        return "invalid_gold"
    if len({canonical(item) for item in gold}) != len(gold):
        return "duplicate_gold"
    if (case["type"] == "F") == bool(gold):
        return "type_gold_mismatch"  # F (no evidence expected) has no gold; every other type has gold
    origin = case["origin_ref"]
    if case["type"] == "prototype":
        if not isinstance(origin, str) or not origin.strip():
            return "prototype_needs_origin_ref"
    elif origin is not None:
        return "origin_ref_only_for_prototype"
    return None


def validate(snapshot: dict[str, Any], cases: list[tuple[int, dict[str, Any]]]) -> list[str]:
    """Fixed-code errors (no case text). Gold paragraphs must exist in the snapshot."""
    if not cases:
        return ["cases: empty"]
    known = {passage.key for passage in corpus(snapshot)}
    errors, seen = [], set()
    for number, case in cases:
        code = _case_shape(case)
        if code is None and case["case_id"] in seen:
            code = "duplicate_case_id"
        if code is None and any((g["note_id"], g["section"], g["text_sha256"]) not in known for g in case["gold"]):
            code = "gold_not_in_snapshot"
        if code is None and max(len(query_input(case, fmt)) for fmt in _PLAIN_FORMATS) > MAX_INPUT_CHARS:
            code = "query_too_long_for_model"
        if code is not None:
            errors.append(f"line {number}: {code}")
            continue
        seen.add(case["case_id"])
    if not errors and any(len(passage_input(p)) > MAX_INPUT_CHARS for p in corpus(snapshot)):
        errors.append("snapshot: passage_too_long_for_model")
    return errors


# --- identity ---


def snapshot_identity(snapshot: dict[str, Any], passages: list[Passage]) -> dict[str, Any]:
    return {
        "format": SNAPSHOT_FORMAT,
        "provenance": snapshot["provenance"],
        "notes": len(snapshot["notes"]),
        "paragraphs": len(passages),
        "snapshot_sha256": sha256(canonical(sorted(snapshot["notes"], key=lambda row: row["id"]))),
    }


def dataset_identity(cases: list[dict[str, Any]]) -> dict[str, Any]:
    ordered = sorted(cases, key=lambda case: case["case_id"])
    return {
        "format": CASE_FORMAT,
        "cases": len(cases),
        "dataset_sha256": sha256(canonical(ordered)),
        "provenance": dict(sorted(Counter(case["provenance"] for case in cases).items())),
        "review_status": dict(sorted(Counter(case["review_status"] for case in cases).items())),
        "types": dict(sorted(Counter(case["type"] for case in cases).items())),
        "splits": dict(sorted(Counter(case["split"] for case in cases).items())),
    }


def embedding_identity(query_format: str = QUERY_FORMAT) -> dict[str, Any]:
    if query_format not in QUERY_FORMATS:
        raise DatasetError("query_format: unknown")
    return {
        "model_id": MODEL_ID, "region": REGION, "dimensions": DIMENSIONS, "normalize": NORMALIZE,
        "passage_format": PASSAGE_FORMAT, "query_format": query_format, "price_version": PRICE_VERSION,
        "price_per_1k_tokens_usd": str(PRICE_PER_1K_TOKENS),
    }


def run_identity(snapshot: dict[str, Any], cases: list[dict[str, Any]], *,
                 query_format: str = QUERY_FORMAT, aliases: dict[str, Any] | None = None) -> dict[str, Any]:
    _check_aliases(query_format, aliases)
    passages = corpus(snapshot)
    identity = {
        "snapshot": snapshot_identity(snapshot, passages),
        "dataset": dataset_identity(cases),
        "embedding": embedding_identity(query_format),
        "chunk_rule_version": CHUNK_RULE_VERSION,
        # Hash of every vector key (model settings + exact input text). A change in how inputs are built
        # (passage_input, query_input, the app's note_chunks) changes this even if no label was bumped.
        "inputs_sha256": sha256(canonical(sorted(planned_inputs(snapshot, cases, query_format=query_format,
                                                                aliases=aliases)))),
    }
    if aliases is not None:
        # The keyword line also searches with the expanded question, which no vector key covers: bind the pairs.
        identity["aliases"] = note_aliases.alias_identity(aliases, snapshot)
    return {**identity, "identity_sha256": sha256(canonical(identity))}


# --- embed ---


def planned_inputs(snapshot: dict[str, Any], cases: list[dict[str, Any]], *,
                   query_format: str = QUERY_FORMAT, aliases: dict[str, Any] | None = None) -> dict[str, str]:
    """vector key -> input text for every passage and query. Duplicate texts are embedded once."""
    out: dict[str, str] = {}
    for passage in corpus(snapshot):
        text = passage_input(passage)
        out.setdefault(vector_key(text), text)
    for case in cases:
        text = query_input(case, query_format, aliases)
        if len(text) > MAX_INPUT_CHARS:
            raise DatasetError("plan: query_too_long_for_model")
        out.setdefault(vector_key(text), text)
    return out


# Margin for tokens a tokenizer may add around the text (start/end markers). Keeps very short inputs covered.
TOKEN_OVERHEAD = 16


def reserved_tokens(text: str) -> int:
    """Reservation, not a tokenizer estimate: UTF-8 bytes plus a fixed per-input margin."""
    return len(text.encode("utf-8")) + TOKEN_OVERHEAD


def cost_usd(tokens: int) -> Decimal:
    return PRICE_PER_1K_TOKENS * tokens / 1000


def load_vectors(store: Path) -> dict[str, list[float]]:
    path = store / "vectors.jsonl"
    vectors: dict[str, list[float]] = {}
    if not path.exists():
        return vectors
    try:
        with path.open(encoding="utf-8") as stream:
            for number, line in enumerate(stream, 1):
                if not line.strip():
                    continue
                try:
                    row = _strict_json(line)
                except (ValueError, TypeError, RecursionError):
                    raise DatasetError(f"vectors line {number}: invalid_json") from None
                if not (
                    isinstance(row, dict) and set(row) == {"format", "key", "model_id", "dimensions", "normalize",
                                                           "input_tokens", "vector"}
                    and row["format"] == VECTOR_FORMAT and isinstance(row["key"], str) and _SHA256.fullmatch(row["key"])
                    and _is_int(row["input_tokens"]) and _valid_vector(row["vector"], row["dimensions"])
                ):
                    raise DatasetError(f"vectors line {number}: invalid_row")
                if (row["model_id"], row["dimensions"], row["normalize"]) == (MODEL_ID, DIMENSIONS, NORMALIZE):
                    if row["key"] in vectors and vectors[row["key"]] != row["vector"]:
                        raise DatasetError(f"vectors line {number}: conflicting_duplicate")
                    vectors[row["key"]] = row["vector"]
    except OSError:
        raise DatasetError("vectors: unreadable_file") from None
    return vectors


def _valid_vector(vector: Any, dimensions: Any) -> bool:
    return (
        _is_int(dimensions) and isinstance(vector, list) and len(vector) == dimensions
        and all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in vector)
    )


def load_approval(path: Path) -> dict[str, Any]:
    try:
        data = _strict_json(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError):
        raise DatasetError("approval: unreadable_utf8_file") from None
    except (ValueError, TypeError, RecursionError):
        raise DatasetError("approval: invalid_json") from None
    fields = {"format", "run_id", "identity_sha256", "store", "max_calls", "max_cost_usd", "approved_by",
              "approved_at", "approval_ref"}
    if not isinstance(data, dict) or set(data) != fields or data["format"] != APPROVAL_FORMAT:
        raise DatasetError("approval: invalid_shape")
    if not isinstance(data["run_id"], str) or not _RUN_ID.fullmatch(data["run_id"]):
        raise DatasetError("approval: invalid_run_id")
    if not isinstance(data["identity_sha256"], str) or not _SHA256.fullmatch(data["identity_sha256"]):
        raise DatasetError("approval: invalid_identity")
    if not _is_int(data["max_calls"]) or not 1 <= data["max_calls"] <= MAX_CALLS:
        raise DatasetError("approval: max_calls_out_of_range")
    try:
        max_cost = Decimal(data["max_cost_usd"]) if isinstance(data["max_cost_usd"], str) else None
    except ArithmeticError:
        max_cost = None
    if max_cost is None or not max_cost.is_finite() or not Decimal(0) < max_cost <= MAX_COST_USD:
        raise DatasetError("approval: max_cost_out_of_range")
    for name in ("store", "approved_by", "approved_at", "approval_ref"):
        if not isinstance(data[name], str) or not data[name].strip():
            raise DatasetError(f"approval: missing_{name}")
    return {**data, "max_cost": max_cost}


def make_client(profile: str | None):
    """bedrock-runtime client in Seoul without botocore retries (same policy as app/bedrock.py)."""
    import boto3
    from botocore.config import Config

    session = boto3.Session(profile_name=profile) if profile else boto3.Session()
    return session.client(
        "bedrock-runtime",
        region_name=REGION,
        config=Config(connect_timeout=CONNECT_TIMEOUT_SECONDS, read_timeout=READ_TIMEOUT_SECONDS,
                      retries={"total_max_attempts": 1}),
    )


def _error_code(error: Exception) -> str:
    code = None
    response = getattr(error, "response", None)
    if isinstance(response, dict):
        code = (response.get("Error") or {}).get("Code")
    if not isinstance(code, str) or not _ERROR_CODE.fullmatch(code):
        code = type(error).__name__
    return code if _ERROR_CODE.fullmatch(code) else "UnknownError"


def _parse_embedding(response: Any) -> tuple[list[float], int]:
    body = response["body"].read()
    data = json.loads(body)
    vector = data.get("embedding")
    tokens = data.get("inputTextTokenCount")
    if not _valid_vector(vector, DIMENSIONS) or not _is_int(tokens) or tokens < 0:
        raise DatasetError("embed: invalid_model_response")
    return [float(x) for x in vector], tokens


def plan(snapshot: dict[str, Any], cases: list[dict[str, Any]], store: Path, *,
         query_format: str = QUERY_FORMAT, aliases: dict[str, Any] | None = None) -> dict[str, Any]:
    inputs = planned_inputs(snapshot, cases, query_format=query_format, aliases=aliases)
    cached = load_vectors(store) if store.exists() else {}
    missing = {key: text for key, text in inputs.items() if key not in cached}
    tokens = sum(reserved_tokens(text) for text in missing.values())
    identity = run_identity(snapshot, cases, query_format=query_format, aliases=aliases)
    return {
        "identity_sha256": identity["identity_sha256"],
        "identity": identity,
        "inputs": len(inputs),
        "cached": len(inputs) - len(missing),
        "calls": len(missing),
        "reserved_tokens": tokens,
        "reserved_cost": cost_usd(tokens),
        # Display only (rounded). Cap checks use the unrounded reserved_cost.
        "reserved_cost_usd": str(cost_usd(tokens).quantize(Decimal("0.000001"))),
        "missing": missing,
    }


def embed(
    snapshot: dict[str, Any],
    cases: list[dict[str, Any]],
    store: Path,
    approval: dict[str, Any],
    run_id: str,
    client: Any,
    *,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
    query_format: str = QUERY_FORMAT,
    aliases: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Embed every passage/query not yet cached. One approval = one run; stops at the first error."""
    if approval["run_id"] != run_id:
        raise DatasetError("embed: run_id_mismatch")
    # The single-use marker lives in the store, so the approval names its store: the same approval cannot be
    # replayed against another directory.
    if Path(approval["store"]).resolve() != store.resolve():
        raise DatasetError("embed: store_mismatch")
    planned = plan(snapshot, cases, store, query_format=query_format, aliases=aliases)
    if approval["identity_sha256"] != planned["identity_sha256"]:
        raise DatasetError("embed: identity_mismatch")
    if planned["calls"] > approval["max_calls"]:
        raise DatasetError("embed: calls_over_approval")
    if planned["reserved_cost"] > approval["max_cost"]:
        raise DatasetError("embed: cost_over_approval")

    runs = store / "runs"
    runs.mkdir(parents=True, exist_ok=True)
    # One embed at a time per store: two runs planned from the same cache would pay twice for the same inputs.
    # A lock left by a killed process must be removed by a human after checking the run log.
    lock = store / ".embed.lock"
    try:
        lock.open("x", encoding="utf-8").close()
    except FileExistsError:
        raise DatasetError("embed: store_locked") from None
    try:
        return _embed_locked(planned, store, runs, approval, run_id, client, clock, sleep)
    finally:
        lock.unlink(missing_ok=True)


def _embed_locked(planned, store, runs, approval, run_id, client, clock, sleep) -> dict[str, Any]:
    # A started marker makes an approval single-use. A crashed run leaves it behind for a human to inspect.
    try:
        with (runs / f"{run_id}.started").open("x", encoding="utf-8") as marker:
            marker.write(planned["identity_sha256"])
    except FileExistsError:
        raise DatasetError("embed: run_already_started") from None

    log = {
        "format": RUN_LOG_FORMAT, "run_id": run_id, "identity_sha256": planned["identity_sha256"],
        "approval_ref": approval["approval_ref"], "started_at": _now(), "planned_calls": planned["calls"],
        "reserved_cost_usd": planned["reserved_cost_usd"], "calls": 0, "input_tokens": 0, "status": "running",
        "error": None, "embedding": planned["identity"]["embedding"],
    }
    state = {"spent": Decimal(0), "in_flight": None}
    try:
        _embed_loop(planned, store, approval, client, clock, sleep, log, state)
    except BaseException as error:  # disk full, KeyboardInterrupt, ...: record what was spent, then re-raise
        log["status"], log["error"] = "aborted", _error_code(error)
        if state["in_flight"] is not None:
            # The call may have been billed but its usage is unknown: settle at the reservation.
            state["spent"] += cost_usd(reserved_tokens(state["in_flight"]))
        raise
    finally:
        spent = state["spent"]
        log["cost_estimate_usd"] = str(spent.quantize(Decimal("0.000001")))
        log["cost_note"] = "estimate from inputTextTokenCount and the price version; not an AWS invoice"
        log["finished_at"] = _now()
        with (runs / f"{run_id}.json").open("x", encoding="utf-8") as stream:
            json.dump(log, stream, ensure_ascii=False, allow_nan=False, indent=2)
    return log


def _embed_loop(planned, store, approval, client, clock, sleep, log, state) -> None:
    last = None
    with (store / "vectors.jsonl").open("a", encoding="utf-8") as out:
        for key, text in planned["missing"].items():
            if log["calls"] >= approval["max_calls"]:
                log["status"], log["error"] = "stopped", "max_calls_reached"
                return
            # Check the cap before each call, not only after it.
            if state["spent"] + cost_usd(reserved_tokens(text)) > approval["max_cost"]:
                log["status"], log["error"] = "stopped", "max_cost_reached"
                return
            if last is not None:
                wait = MIN_INTERVAL_SECONDS - (clock() - last)
                if wait > 0:
                    sleep(wait)
            last = clock()
            log["calls"] += 1
            state["in_flight"] = text
            try:
                response = client.invoke_model(
                    modelId=MODEL_ID,
                    contentType="application/json",
                    accept="application/json",
                    body=json.dumps({"inputText": text, "dimensions": DIMENSIONS, "normalize": NORMALIZE}),
                )
                vector, tokens = _parse_embedding(response)
            except DatasetError as error:
                log["status"], log["error"] = "stopped", str(error)
                # Usage unknown: settle at the reservation for this input (governance 8.1).
                state["spent"] += cost_usd(reserved_tokens(text))
                state["in_flight"] = None
                return
            except Exception as error:  # botocore ClientError / BotoCoreError and anything unexpected
                log["status"], log["error"] = "stopped", _error_code(error)
                state["spent"] += cost_usd(reserved_tokens(text))
                state["in_flight"] = None
                return
            log["input_tokens"] += tokens
            state["spent"] += cost_usd(tokens)
            state["in_flight"] = None
            out.write(canonical({
                "format": VECTOR_FORMAT, "key": key, "model_id": MODEL_ID, "dimensions": DIMENSIONS,
                "normalize": NORMALIZE, "input_tokens": tokens, "vector": vector,
            }) + "\n")
            out.flush()
            if state["spent"] > approval["max_cost"]:
                log["status"], log["error"] = "stopped", "max_cost_reached"
                return
    log["status"] = "completed"


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# --- rankings ---


def _context(case: dict[str, Any]) -> RetrievalContext:
    return RetrievalContext(conversation_id=f"nrag-{case['case_id']}", origin="none", note_id=None,
                            topic_label=case["topic_label"])


def keyword_ranking(snapshot: dict[str, Any], case: dict[str, Any], limit: int,
                    question: str | None = None) -> list[tuple[int, int]]:
    """(note_id, chunk index) of the note-keyword-v1 ranking, up to `limit`.

    search_notes stops at 5, so this repeats its scoring loop with the app's own helpers to get the top 20.
    rank_keyword checks that its first 5 equal search_notes, so a change in the app is caught, not hidden.
    `question` replaces the case text (the alias format searches with the expanded question).
    """
    context = _context(case)
    asked = keywords(case["text"] if question is None else question)
    context_text = "\n".join([*context.selection_texts, context.topic_label, *context.recent_questions[-1:]])
    around = [word for word in keywords(context_text) if word not in asked]
    if not asked:
        asked, around = around, []
    if not asked:
        return []
    scored = []
    for candidate in _candidates(snapshot["notes"], {}):
        main = _score(asked, candidate.body, candidate.head)
        if main <= 0:
            continue
        total = main + CONTEXT_WEIGHT * _score(around, candidate.body, candidate.head)
        scored.append((-total, candidate.note_id, candidate.index))
    scored.sort()
    return [(note_id, index) for _, note_id, index in scored[:limit]]


def _same_paragraphs(left: Iterable[Paragraph], right: Iterable[Paragraph]) -> bool:
    return [(p.source_id, p.section, p.text) for p in left] == [(p.source_id, p.section, p.text) for p in right]


def rank_keyword(snapshot: dict[str, Any], case: dict[str, Any], by_id: dict[tuple[int, int], Passage],
                 question: str | None = None) -> list[Passage]:
    asked = case["text"] if question is None else question
    ranked = [by_id[item] for item in keyword_ranking(snapshot, case, CANDIDATES, asked)]
    app = search_notes(snapshot["notes"], asked, _context(case))
    mine = [Paragraph("note", str(p.note_id), "", p.title, p.text, p.section) for p in ranked[:K]]
    if not _same_paragraphs(mine, app):
        raise DatasetError("run: keyword_ranking_drift")
    return ranked


def _cosine(left: list[float], right: list[float]) -> float:
    dot = sum(a * b for a, b in zip(left, right, strict=True))
    norm = math.sqrt(sum(a * a for a in left)) * math.sqrt(sum(b * b for b in right))
    return 0.0 if norm == 0 else dot / norm


def rank_semantic(query: list[float], passages: list[Passage], vectors: dict[str, list[float]],
                  threshold: float | None) -> list[tuple[Passage, float]]:
    scored = []
    for passage in passages:
        score = _cosine(query, vectors[vector_key(passage_input(passage))])
        if threshold is None or score >= threshold:
            scored.append((-score, passage.note_id, passage.index, passage))
    scored.sort(key=lambda row: row[:3])
    return [(row[3], -row[0]) for row in scored[:CANDIDATES]]


def rrf(keyword: list[Passage], semantic: list[Passage], k: int = RRF_K) -> list[Passage]:
    """Reciprocal rank fusion of two ranked lists. Ties break by note id and paragraph order."""
    scores: dict[tuple[int, int], float] = {}
    by_id: dict[tuple[int, int], Passage] = {}
    for ranked in (keyword[:CANDIDATES], semantic[:CANDIDATES]):
        for rank, passage in enumerate(ranked, 1):
            ident = (passage.note_id, passage.index)
            by_id[ident] = passage
            scores[ident] = scores.get(ident, 0.0) + 1.0 / (k + rank)
    ordered = sorted(scores, key=lambda ident: (-scores[ident], ident))
    return [by_id[ident] for ident in ordered]


# --- run ---


def _ratio(numerator: int, denominator: int) -> dict[str, Any]:
    return {"numerator": numerator, "denominator": denominator,
            "rate": None if denominator == 0 else round(numerator / denominator, 4)}


def _first_gold_rank(top: list[Passage], gold: set[tuple[int, str | None, str]]) -> int | None:
    for rank, passage in enumerate(top, 1):
        if passage.key in gold:
            return rank
    return None


def _metrics(rows: list[dict[str, Any]], line: str) -> dict[str, Any]:
    with_gold = [row for row in rows if row["type"] != "F"]
    hits = [row for row in with_gold if row[line]["first_gold_rank"] is not None]
    mrr = sum(1 / row[line]["first_gold_rank"] for row in hits)
    no_evidence = [row for row in rows if row["type"] == "F"]
    per_type = {}
    for kind in TYPES:
        if kind == "F":
            continue
        typed = [row for row in with_gold if row["type"] == kind]
        if typed:
            per_type[kind] = _ratio(sum(row[line]["first_gold_rank"] is not None for row in typed), len(typed))
    return {
        f"recall_at_{K}": _ratio(len(hits), len(with_gold)),
        f"mrr_at_{K}": {"sum": round(mrr, 4), "denominator": len(with_gold),
                        "value": None if not with_gold else round(mrr / len(with_gold), 4)},
        "f_zero_returned": _ratio(sum(row[line]["returned"] == 0 for row in no_evidence), len(no_evidence)),
        f"recall_at_{K}_by_type": per_type,
        "prototype_ranks": {row["case_id"]: row[line]["first_gold_rank"] for row in rows if row["type"] == "prototype"},
    }


def evaluate(snapshot: dict[str, Any], cases: list[dict[str, Any]], vectors: dict[str, list[float]],
             thresholds: list[float | None], *, query_format: str = QUERY_FORMAT,
             aliases: dict[str, Any] | None = None) -> dict[str, Any]:
    """Measure keyword / semantic / hybrid for already validated cases. Ids, hashes and counts only."""
    _check_aliases(query_format, aliases)
    passages = corpus(snapshot)
    by_id = {(p.note_id, p.index): p for p in passages}
    queries = {case["case_id"]: query_input(case, query_format, aliases) for case in cases}
    needed = {vector_key(passage_input(p)) for p in passages} | {vector_key(text) for text in queries.values()}
    missing = needed - set(vectors)
    if missing:
        raise DatasetError(f"run: vectors_missing count={len(missing)}")

    keyword = {case["case_id"]: rank_keyword(snapshot, case, by_id, question_text(case, query_format, aliases))
               for case in cases}
    # Under the alias format: how many alias terms each case gained (0 = searched exactly like question-only-v1), and
    # how many new words the app's keyword tokenizer actually kept (it drops some, such as "I/O" or "C").
    expanded = None
    if aliases is not None:
        expanded = {}
        for case in cases:
            text, added = note_aliases.expand(case["text"], aliases)
            new_words = set(keywords(text)) - set(keywords(case["text"]))
            expanded[case["case_id"]] = (len(added), len(new_words))
    by_threshold = []
    for threshold in thresholds:
        rows = []
        for case in cases:
            gold = {(g["note_id"], g["section"], g["text_sha256"]) for g in case["gold"]}
            semantic_scored = rank_semantic(vectors[vector_key(queries[case["case_id"]])], passages, vectors, threshold)
            semantic = [passage for passage, _ in semantic_scored]
            hybrid = rrf(keyword[case["case_id"]], semantic)
            row: dict[str, Any] = {"case_id": case["case_id"], "type": case["type"], "split": case["split"],
                                   "review_status": case["review_status"]}
            if expanded is not None:
                row["alias_terms_added"], row["keyword_words_added"] = expanded[case["case_id"]]
            for line, ranked in (("keyword", keyword[case["case_id"]]), ("semantic", semantic), ("hybrid", hybrid)):
                top = ranked[:K]
                row[line] = {
                    "returned": len(top),
                    "first_gold_rank": _first_gold_rank(top, gold) if gold else None,
                    "top": [{"rank": rank, "note_id": p.note_id, "text_sha256": sha256(p.text)}
                            for rank, p in enumerate(top, 1)],
                }
            row["semantic"]["top_scores"] = [round(score, 4) for _, score in semantic_scored[:K]]
            rows.append(row)
        by_split = {
            split: {line: _metrics([r for r in rows if split == "all" or r["split"] == split], line)
                    for line in ("keyword", "semantic", "hybrid")}
            for split in ("all", *SPLITS)
        }
        by_threshold.append({"threshold": threshold, "metrics": by_split, "cases": rows})

    identity = run_identity(snapshot, cases, query_format=query_format, aliases=aliases)
    identity.update({
        "keyword_retriever_version": KEYWORD_VERSION,
        "max_chunk_chars": MAX_CHUNK_CHARS,
        "k": K, "rrf_k": RRF_K, "candidates_per_side": CANDIDATES, "context_weight": CONTEXT_WEIGHT,
        # Binds the vector values actually used, not only their keys.
        "vectors_sha256": sha256(canonical([[key, sha256(canonical(vectors[key]))] for key in sorted(needed)])),
    })
    return {
        "format": RESULT_FORMAT,
        "created_at": _now(),
        "status": "MEASURED",
        # The gate (tech review 3.1) is judged by a human on the check split. No pass/fail here.
        "verdict": "NOT_JUDGED",
        "model_calls": 0,
        "identity": identity,
        # The gate counts only human-approved check cases (tech review 2.2); show what each split holds.
        "review_status_by_split": {
            split: dict(sorted(Counter(c["review_status"] for c in cases if c["split"] == split).items()))
            for split in SPLITS
        },
        "results": by_threshold,
    }


# --- CLI ---


def _load_inputs(args) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    snapshot = load_snapshot(args.snapshot)
    numbered = load_cases(args.cases)
    check_private_inputs(snapshot, numbered, args.snapshot, args.cases)
    errors = validate(snapshot, numbered)
    if errors:
        raise _ValidationFailed(errors)
    return snapshot, [case for _, case in numbered]


def _load_alias_file(path: Path | None) -> dict[str, Any] | None:
    if path is None:
        return None
    aliases = note_aliases.load_aliases(path)
    # Pairs extracted from real notes are curated material: they stay outside any git work tree.
    if aliases["provenance"] == "curated" and _inside_git(path):
        raise DatasetError("aliases: curated_inside_git")
    return aliases


class _ValidationFailed(Exception):
    def __init__(self, errors: list[str]):
        super().__init__("validation failed")
        self.errors = errors


def _threshold(text: str) -> float:
    value = float(text)
    if not math.isfinite(value) or not -1.0 <= value <= 1.0:
        raise argparse.ArgumentTypeError("threshold must be between -1 and 1")
    return value


def main(argv: list[str] | None = None, *, client_factory: Callable[[str | None], Any] = make_client) -> int:
    parser = argparse.ArgumentParser(description="NRAG-DEV note retrieval pre-measurement (MEG-306 step 1.5)")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("validate", "embed", "run"):
        sub = commands.add_parser(name)
        sub.add_argument("--snapshot", type=Path, required=True)
        sub.add_argument("--cases", type=Path, required=True)
        if name in ("embed", "run"):
            sub.add_argument("--store", type=Path, required=True, help="private vector cache directory")
            sub.add_argument("--query-format", choices=QUERY_FORMATS, default=QUERY_FORMAT,
                             help="how a case becomes the query text (part of the identity)")
            sub.add_argument("--aliases", type=Path,
                             help=f"reviewed alias file; required with --query-format {ALIAS_QUERY_FORMAT}")
        if name == "embed":
            sub.add_argument("--dry-run", action="store_true", help="print the plan; no AWS call")
            sub.add_argument("--approval", type=Path)
            sub.add_argument("--run-id")
            sub.add_argument("--profile", help="AWS CLI profile name")
        if name == "run":
            sub.add_argument("--output", type=Path, required=True)
            sub.add_argument("--threshold", type=_threshold, action="append",
                             help="semantic score cutoff; repeat to compare several")
    args = parser.parse_args(argv)
    if args.command == "embed" and not args.dry_run and (args.approval is None or args.run_id is None):
        parser.error("embed needs --approval and --run-id unless --dry-run")
    try:
        snapshot, cases = _load_inputs(args)
        if args.command == "validate":
            print(f"OK: {len(cases)} cases; format only, not a quality judgement")
            return 0
        store = private_path(args.store)
        aliases = _load_alias_file(args.aliases)
        # Pairs come from the notes they are used with: real notes give curated pairs. The file's own label is not
        # trusted to keep real note text out of a work tree.
        if aliases is not None and snapshot["provenance"] == "curated" and aliases["provenance"] != "curated":
            raise DatasetError("aliases: provenance_mismatch")
        _check_aliases(args.query_format, aliases)
        if args.command == "embed":
            if args.dry_run:
                planned = plan(snapshot, cases, store, query_format=args.query_format, aliases=aliases)
                shown = {key: planned[key] for key in
                         ("identity_sha256", "inputs", "cached", "calls", "reserved_tokens", "reserved_cost_usd")}
                # The approver signs the hash; show which query format it stands for.
                shown["query_format"] = planned["identity"]["embedding"]["query_format"]
                if aliases is not None:
                    shown["aliases"] = planned["identity"]["aliases"]
                    shown["cases_expanded"] = sum(bool(note_aliases.expand(c["text"], aliases)[1]) for c in cases)
                print(json.dumps(shown, ensure_ascii=False))
                print(f"caps: max_calls<={MAX_CALLS}, max_cost_usd<={MAX_COST_USD}; no AWS call made")
                return 0
            approval = load_approval(args.approval)
            store.mkdir(parents=True, exist_ok=True)
            log = embed(snapshot, cases, store, approval, args.run_id, client_factory(args.profile),
                        query_format=args.query_format, aliases=aliases)
            print(f"{log['status'].upper()}: calls={log['calls']} input_tokens={log['input_tokens']} "
                  f"cost_estimate_usd={log['cost_estimate_usd']} error={log['error']}")
            return 0 if log["status"] == "completed" else 1
        output = private_path(args.output)
        result = evaluate(snapshot, cases, load_vectors(store), args.threshold or [None],
                          query_format=args.query_format, aliases=aliases)
        with output.open("x", encoding="utf-8") as stream:
            json.dump(result, stream, ensure_ascii=False, allow_nan=False, indent=2)
    except _ValidationFailed as failed:
        for error in failed.errors:
            print(error, file=sys.stderr)
        return 1
    except DatasetError as error:
        print(str(error), file=sys.stderr)
        return 1
    except FileExistsError:
        print(f"{args.command}: output_exists", file=sys.stderr)
        return 1
    except OSError:
        print(f"{args.command}: file_error", file=sys.stderr)
        return 1
    print(f"SAVED: {len(cases)} cases measured; model calls: 0; verdict: NOT_JUDGED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""공개 노트 문단과 Aurora `nrag_chunk`를 맞추는 로직(MEG-306 ②, Aurora 설계 v0.3 3.2·3.3·4.2절).

- 원본은 공개 노트다. Aurora에는 키·해시·벡터만 넣는다. 원문·제목·절 이름은 넣지 않는다(설계 원칙 1).
- 키는 `(note_id, text_hash)`다. text_hash는 `note_chunks`가 만든 문단 원문의 SHA-256(UTF-8, 소문자 16진수)이다.
  검색기(③)가 Supabase에서 다시 만든 문단과 이 키로 대조하므로 계산이 같아야 한다.
- 임베딩 입력은 측정 도구(evals/note_retrieval.py `passage_input`)와 같은 `제목\\n절 이름\\n\\n문단 원문`이다.
  tests/test_nrag_sync.py가 두 구현이 같은 값을 내는지 본다.
- 맞추기: 없는 문단만 임베딩해 넣고, 사라진 문단은 지운다. 바뀌지 않은 문단은 다시 임베딩하지 않는다. 그래서 다시
  실행해도 결과가 같다. chunk_rule·model_id가 지금 값과 다른 행은 낡은 것으로 보고 지운 뒤 다시 넣는다.
- 같은 노트 안에서 원문이 같은 문단은 처음 것 하나만 남기고 개수를 센다(설계 3.2).

출력과 오류에는 개수와 고정 코드만 둔다. 노트 원문·제목·ARN·AWS 오류 원문은 남기지 않는다(공개 저장소의 Actions 로그).
"""

import hashlib
import math
import re
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Protocol

from app.agent_note_search import note_chunks
from app.agent_wiki_search import CHUNK_RULE_VERSION

# 임베딩 설정. 측정 도구·검색기(③)·IAM(`nrag_embedding_model_id`)과 같아야 한다(A1). 바꾸려면 함께 바꾼다.
MODEL_ID = "amazon.titan-embed-text-v2:0"
REGION = "ap-northeast-2"
DIMENSIONS = 1024
NORMALIZE = True
PASSAGE_FORMAT = "title-section-text-v1"
CHUNK_RULE = CHUNK_RULE_VERSION  # note-chunks-v1
# Titan V2 입력 상한(AWS 문서, 2026-11-29 확인): 8,192토큰 또는 50,000자.
MAX_INPUT_CHARS = 50000
# 서울 온디맨드 입력 1K 토큰 단가(MEG-306 Price List API, 2026-11-27). 추정값 계산에만 쓴다.
PRICE_PER_1K_TOKENS = Decimal("0.0000246")
PRICE_VERSION = "titan-v2-apne2-2026-11-27"
# 예약 토큰: 토크나이저 추정이 아니라 넉넉한 상한이다(UTF-8 바이트 + 입력마다 여유분). 측정 도구와 같은 식이다.
TOKEN_OVERHEAD = 16

# 한 번 실행의 임베딩 호출 상한의 상한. 이보다 큰 --max-calls는 받지 않는다.
MAX_CALLS_LIMIT = 1000
MIN_INTERVAL_SECONDS = 0.2  # 임베딩 호출은 초당 5회 이하
# 한 번에 지금 행의 이 비율을 넘게 지우려 하면 멈춘다. 노트 API가 일부만 돌려줬을 때 인덱스를 비우지 않게 한다.
MAX_DELETE_RATIO = 0.5
# 이 개수까지는 비율과 관계없이 지운다(행이 몇 개뿐인 표에서 노트 하나를 고쳐도 멈추지 않게).
MIN_GUARDED_DELETES = 20

MODES = ("dry-run", "plan", "apply")
_ERROR_CODE = re.compile(r"[A-Za-z][A-Za-z0-9._]{0,63}")


class SyncError(Exception):
    """고정 코드만 담는 오류. 메시지에 원문·ARN을 넣지 않는다."""


def error_code(error: BaseException) -> str:
    """로그에 남길 오류 코드. AWS 오류는 Error.Code, 그 밖은 예외 형 이름이다. 오류 원문은 쓰지 않는다."""
    if isinstance(error, SyncError):
        code = str(error)
    else:
        response = getattr(error, "response", None)
        code = (response.get("Error") or {}).get("Code") if isinstance(response, dict) else None
        if not isinstance(code, str) or not _ERROR_CODE.fullmatch(code):
            code = type(error).__name__
    return code if _ERROR_CODE.fullmatch(code) else "UnknownError"


def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def passage_input(title: str, section: str | None, text: str) -> str:
    return f"{title}\n{section or ''}\n\n{text}"


def reserved_tokens(text: str) -> int:
    return len(text.encode("utf-8")) + TOKEN_OVERHEAD


def cost_usd(tokens: int) -> Decimal:
    return PRICE_PER_1K_TOKENS * tokens / 1000


def _usd(value: Decimal) -> str:
    return str(value.quantize(Decimal("0.000001")))


def vector_literal(vector: Sequence[float]) -> str:
    """pgvector 글자 표현. Data API에는 TEXT로 넘기고 SQL에서 CAST(:embedding AS vector)로 바꾼다."""
    return "[" + ",".join(repr(float(x)) for x in vector) + "]"


def valid_vector(vector: Any) -> bool:
    return (
        isinstance(vector, list) and len(vector) == DIMENSIONS
        and all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in vector)
    )


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


# --- 있어야 할 문단 ---


@dataclass(frozen=True)
class Wanted:
    """Aurora에 있어야 할 문단 하나. input_text는 임베딩 입력이며 로그·DB에 남기지 않는다."""

    note_id: int
    chunk_index: int
    revision: int
    text_hash: str
    input_text: str

    @property
    def key(self) -> tuple[int, str]:
        return (self.note_id, self.text_hash)


@dataclass(frozen=True)
class Corpus:
    wanted: list[Wanted]
    notes: int
    skipped_notes: int  # 제목이 빈 노트(검색기도 근거로 쓰지 않는다)
    duplicates: int  # 같은 노트 안에서 원문이 같아 뺀 문단
    too_long: int  # 임베딩 입력 상한을 넘어 뺀 문단


def build_corpus(notes: Iterable[dict[str, Any]]) -> Corpus:
    """공개 노트 행(id·revision·title·body_markdown)에서 있어야 할 문단 목록을 만든다.

    후보 규칙은 검색기와 같다(agent_note_search._candidates): 제목이 비지 않은 노트의 note_chunks 결과다.
    """
    wanted: list[Wanted] = []
    seen: set[tuple[int, str]] = set()
    count = skipped = duplicates = too_long = 0
    for note in notes:
        if not (
            isinstance(note, dict) and _is_int(note.get("id")) and note["id"] > 0 and _is_int(note.get("revision"))
            and isinstance(note.get("title"), str) and isinstance(note.get("body_markdown"), str)
        ):
            raise SyncError("notes_invalid_row")
        count += 1
        title = note["title"]
        if not title.strip():
            skipped += 1
            continue
        for index, chunk in enumerate(note_chunks(note["body_markdown"])):
            item = Wanted(note["id"], index, note["revision"], text_hash(chunk.text),
                          passage_input(title, chunk.section, chunk.text))
            if item.key in seen:
                duplicates += 1
                continue
            # 중복 판정 뒤에 길이를 본다. 같은 원문의 첫 문단이 빠졌으면 뒤 문단이 대신 들어간다.
            if len(item.input_text) > MAX_INPUT_CHARS:
                too_long += 1
                continue
            seen.add(item.key)
            wanted.append(item)
    wanted.sort(key=lambda item: (item.note_id, item.chunk_index))
    return Corpus(wanted, count, skipped, duplicates, too_long)


# --- 맞추기 ---


@dataclass(frozen=True)
class Existing:
    """지금 Aurora 행의 키와 판정에 쓰는 열."""

    note_id: int
    text_hash: str
    chunk_rule: str
    model_id: str

    @property
    def key(self) -> tuple[int, str]:
        return (self.note_id, self.text_hash)


@dataclass(frozen=True)
class Plan:
    add: list[Wanted]
    delete: list[tuple[int, str]]  # 있어야 할 문단이 아닌 행. 먼저 지운다
    replace: frozenset[tuple[int, str]]  # 있어야 하지만 chunk_rule·model_id가 다른 행. 새 임베딩을 받은 뒤에 바꾼다
    unchanged: int
    stale: int  # chunk_rule·model_id가 다른 행 전체(delete와 replace에 나뉘어 들어 있다)
    existing: int


def make_plan(wanted: Sequence[Wanted], existing: Sequence[Existing]) -> Plan:
    keys = [row.key for row in existing]
    if len(set(keys)) != len(keys):
        raise SyncError("db_duplicate_key")  # 기본 키가 있어 나올 수 없다. 나오면 읽기가 잘못된 것이다
    current = {row.key for row in existing if (row.chunk_rule, row.model_id) == (CHUNK_RULE, MODEL_ID)}
    wanted_keys = {item.key for item in wanted}
    add = [item for item in wanted if item.key not in current]
    delete = sorted(key for key in keys if key not in wanted_keys)
    replace = frozenset(key for key in keys if key in wanted_keys and key not in current)
    return Plan(add, delete, replace, len(wanted_keys & current), len(keys) - len(current), len(keys))


class Database(Protocol):
    def preflight(self) -> None: ...

    def list_existing(self) -> list[Existing]: ...

    def insert(self, item: Wanted, vector_text: str) -> int: ...

    def delete(self, note_id: int, text_hash: str) -> int: ...


class Embedder(Protocol):
    def embed(self, text: str) -> tuple[list[float], int]: ...


def _base_report(mode: str, corpus: Corpus) -> dict[str, Any]:
    return {
        "format": "nrag-sync-report-v1",
        "mode": mode,
        "status": "completed",
        "error": None,
        "model_id": MODEL_ID,
        "chunk_rule": CHUNK_RULE,
        "passage_format": PASSAGE_FORMAT,
        "notes": corpus.notes,
        "skipped_notes": corpus.skipped_notes,
        "paragraphs": len(corpus.wanted),
        "duplicates": corpus.duplicates,
        "too_long": corpus.too_long,
    }


def dry_run_report(corpus: Corpus) -> dict[str, Any]:
    """AWS를 부르지 않는다. 지금 행을 모르므로 호출 수는 표가 비어 있을 때의 최댓값이다."""
    tokens = sum(reserved_tokens(item.input_text) for item in corpus.wanted)
    return {
        **_base_report("dry-run", corpus),
        "max_embedding_calls": len(corpus.wanted),
        "reserved_tokens": tokens,
        "reserved_cost_usd": _usd(cost_usd(tokens)),
        "price_version": PRICE_VERSION,
    }


def _plan_fields(plan: Plan) -> dict[str, Any]:
    tokens = sum(reserved_tokens(item.input_text) for item in plan.add)
    return {
        "existing": plan.existing,
        "unchanged": plan.unchanged,
        "stale": plan.stale,
        "to_add": len(plan.add),
        "to_replace": len(plan.replace),
        "to_delete": len(plan.delete),
        "reserved_tokens": tokens,
        "reserved_cost_usd": _usd(cost_usd(tokens)),
        "price_version": PRICE_VERSION,
    }


def plan_report(corpus: Corpus, database: Database) -> dict[str, Any]:
    """Data API로 형 변환을 확인하고 지금 키만 읽는다. 임베딩 호출과 쓰기는 없다."""
    database.preflight()
    return {**_base_report("plan", corpus), **_plan_fields(make_plan(corpus.wanted, database.list_existing()))}


def apply(
    corpus: Corpus,
    database: Database,
    embedder: Embedder,
    *,
    max_calls: int,
    allow_large_delete: bool = False,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """없어질 행 지우기 → 임베딩해 넣기(낡은 행은 이때 교체) 순서로 맞춘다. 첫 오류에서 멈추고, 그때까지 한 일을 보고에 남긴다.

    임베딩 하나를 받으면 바로 넣는다. 중간에 멈춰도 이미 넣은 문단은 다음 실행에서 다시 임베딩하지 않는다.
    임베딩 호출은 재시도하지 않는다(거버넌스 8절). 상한에 닿으면 status가 partial이고 남은 개수를 적는다.
    """
    if not _is_int(max_calls) or not 0 <= max_calls <= MAX_CALLS_LIMIT:
        raise SyncError("max_calls_out_of_range")
    plan = make_plan(corpus.wanted, database.list_existing())
    report = {
        **_base_report("apply", corpus), **_plan_fields(plan),
        "max_calls": max_calls, "deleted": 0, "inserted": 0, "embedding_calls": 0, "input_tokens": 0,
        "remaining": len(plan.add),
    }
    # 지금 행의 절반 넘게 지우는 것은 노트가 한꺼번에 비공개가 됐거나 노트 API가 일부만 준 경우다. 사람이 확인한다.
    # 공개 문단이 하나도 없는데 표에 행이 있으면 노트 API 주소나 응답이 잘못됐을 가능성이 크다. 행 수와 관계없이 멈춘다.
    if not corpus.wanted and plan.existing and not allow_large_delete:
        return {**report, "status": "failed", "error": "no_public_paragraphs"}
    limit = max(MIN_GUARDED_DELETES, plan.existing * MAX_DELETE_RATIO)
    if len(plan.delete) > limit and not allow_large_delete:
        return {**report, "status": "failed", "error": "delete_ratio_over_limit"}

    spent_tokens = 0
    try:
        for note_id, hash_value in plan.delete:
            report["deleted"] += database.delete(note_id, hash_value)
        if plan.add:
            # 돈이 드는 임베딩 호출 전에 벡터 형 변환과 키 비교가 되는지 무료 문장으로 확인한다.
            database.preflight()
        last = None
        for item in plan.add:
            if report["embedding_calls"] >= max_calls:
                report["status"], report["error"] = "partial", "max_calls_reached"
                break
            if last is not None:
                wait = MIN_INTERVAL_SECONDS - (clock() - last)
                if wait > 0:
                    sleep(wait)
            last = clock()
            report["embedding_calls"] += 1
            # 응답을 받기 전에는 사용량을 모른다. 실패하면 예약 토큰으로 셈한다.
            pending = reserved_tokens(item.input_text)
            spent_tokens += pending
            vector, tokens = embedder.embed(item.input_text)
            if not valid_vector(vector) or not _is_int(tokens) or tokens < 0:
                raise SyncError("embed_invalid_response")
            spent_tokens += tokens - pending
            report["input_tokens"] += tokens
            if item.key in plan.replace:
                # 옛 규칙·모델의 행은 새 임베딩을 받은 뒤에 지운다. 임베딩이 실패해도 검색에 쓰던 행이 남는다.
                report["deleted"] += database.delete(*item.key)
            report["inserted"] += database.insert(item, vector_literal(vector))
            report["remaining"] -= 1
    except Exception as error:  # botocore 오류와 예상 못 한 오류. 원문 대신 코드만 남긴다
        report["status"], report["error"] = "failed", error_code(error)
    report["cost_estimate_usd"] = _usd(cost_usd(spent_tokens))
    report["cost_note"] = "estimate from inputTextTokenCount and the price version; not an AWS invoice"
    return report


def exit_code(report: dict[str, Any]) -> int:
    """0 끝남, 1 실패, 3 호출 상한에 닿아 일부만 함."""
    return {"completed": 0, "partial": 3}.get(report["status"], 1)

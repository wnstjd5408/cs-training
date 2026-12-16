"""Note alias pairs for the NRAG-DEV query expansion experiment (MEG-306 candidate A', 2026-12-16).

Public notes often write a term in Hangul and English side by side, for example "문맥 교환(Context Switch)". This module
  - extracts such pairs from a note snapshot (`extract`), never from questions, so the dictionary is not tuned on cases,
  - loads a reviewed alias file (`nrag-aliases-v1`) and
  - expands a question: when a question names one member of a synonym group, the other members are appended.

The expansion is an experiment of the measurement tool only (query format `question-alias-v1` in note_retrieval). The
app does not use it. Errors and output carry fixed codes and counts, never note or question text.
"""

import argparse
import json
import re
import sys
import unicodedata
from collections import Counter
from pathlib import Path
from typing import Any

from .runner import private_path
from .schema import DatasetError

ALIAS_FORMAT = "nrag-aliases-v1"
EXTRACT_RULE = "paren-ko-en-v1"
PROVENANCES = ("synthetic", "curated")
# draft: raw extract output. A run needs reviewed pairs: ai_reviewed (AI review, a human checks a sample) or approved.
REVIEW_STATUSES = ("draft", "ai_reviewed", "approved")
USABLE_STATUSES = ("ai_reviewed", "approved")

MAX_PAIRS = 2000
MAX_KO_CHARS = 30
MAX_EN_CHARS = 60
# Extraction filters (deterministic). A Hangul side with more than this many words is usually a sentence fragment
# ("이때 필요한 문맥 교환"), not a term.
MAX_KO_WORDS = 3
MAX_EN_WORDS = 5

_HANGUL = re.compile(r"[가-힣]")
_HANGUL_TERM = r"[가-힣](?:[가-힣 ]{0,28}[가-힣])?"
_LATIN_TERM = r"[A-Za-z][A-Za-z0-9 .+/-]{0,58}[A-Za-z0-9]"
# 한글(English) / 한글 (English, ...) and English(한글) / English (한글, ...)
_KO_EN = re.compile(rf"({_HANGUL_TERM})[ \t]?\([ \t]*({_LATIN_TERM})[ \t]*[,)]")
_EN_KO = re.compile(rf"({_LATIN_TERM})[ \t]?\([ \t]*({_HANGUL_TERM})[ \t]*[,)]")
# A file name such as VMBUS.sys or Disk.sys names a file, not a concept.
_FILE_NAME = re.compile(r"\.[A-Za-z]{2,4}$")
_ASCII_TERM = re.compile(r"[A-Za-z][A-Za-z0-9 .+/-]*[A-Za-z0-9]|[A-Za-z]")
_SPACES = re.compile(r"\s+")


def _nfc(text: str) -> str:
    return unicodedata.normalize("NFC", text)


def _clean(text: str) -> str:
    return _SPACES.sub(" ", _nfc(text)).strip()


def _fold(text: str) -> str:
    """Comparison key: NFC, single spaces, ASCII letters lowered (Hangul has no case)."""
    return _clean(text).lower()


# --- extract ---


def _keep(ko: str, en: str) -> bool:
    return (
        2 <= len(ko) <= MAX_KO_CHARS and len(ko.split(" ")) <= MAX_KO_WORDS
        and 2 <= len(en) <= MAX_EN_CHARS and len(en.split(" ")) <= MAX_EN_WORDS
        and sum(ch.isalpha() for ch in en) >= 2 and not _FILE_NAME.search(en)
    )


def extract(snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    """Candidate pairs from note bodies, most frequent first. Same snapshot -> same list."""
    counts: Counter[tuple[str, str]] = Counter()
    for note in snapshot["notes"]:
        body = _nfc(note["body_markdown"])
        found = [(ko, en) for ko, en in _KO_EN.findall(body)] + [(ko, en) for en, ko in _EN_KO.findall(body)]
        for ko, en in found:
            ko, en = _clean(ko), _clean(en)
            if _keep(ko, en):
                counts[(ko, en)] += 1
    ordered = sorted(counts.items(), key=lambda item: (-item[1], _fold(item[0][1]), item[0][0]))
    return [{"ko": ko, "en": en, "count": count} for (ko, en), count in ordered]


# --- load ---


def _strict_json(text: str) -> Any:
    def no_duplicates(pairs):
        keys = [key for key, _ in pairs]
        if len(keys) != len(set(keys)):
            raise DatasetError("aliases: duplicate_key")
        return dict(pairs)

    def no_constant(name):
        raise DatasetError("aliases: invalid_number")

    return json.loads(text, object_pairs_hook=no_duplicates, parse_constant=no_constant)


def _pair_shape(pair: Any) -> bool:
    if not (isinstance(pair, dict) and set(pair) == {"ko", "en"}
            and isinstance(pair["ko"], str) and isinstance(pair["en"], str)):
        return False
    ko, en = _clean(pair["ko"]), _clean(pair["en"])
    return (
        ko == pair["ko"] and en == pair["en"] and 1 <= len(ko) <= MAX_KO_CHARS and 1 <= len(en) <= MAX_EN_CHARS
        and _HANGUL.search(ko) is not None and _ASCII_TERM.fullmatch(en) is not None
    )


def load_aliases(path: Path) -> dict[str, Any]:
    try:
        data = _strict_json(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError):
        raise DatasetError("aliases: unreadable_utf8_file") from None
    except DatasetError:
        raise
    except (ValueError, TypeError, RecursionError):
        raise DatasetError("aliases: invalid_json") from None
    fields = {"format", "provenance", "extract_rule", "review_status", "reviewer", "pairs"}
    if not isinstance(data, dict) or set(data) != fields or data["format"] != ALIAS_FORMAT:
        raise DatasetError("aliases: invalid_shape")
    if data["provenance"] not in PROVENANCES or data["extract_rule"] != EXTRACT_RULE:
        raise DatasetError("aliases: invalid_shape")
    if data["review_status"] not in REVIEW_STATUSES or not isinstance(data["reviewer"], str):
        raise DatasetError("aliases: invalid_review")
    if data["review_status"] != "draft" and not data["reviewer"].strip():
        raise DatasetError("aliases: reviewed_without_reviewer")
    pairs = data["pairs"]
    if not isinstance(pairs, list) or not 1 <= len(pairs) <= MAX_PAIRS or not all(_pair_shape(p) for p in pairs):
        raise DatasetError("aliases: invalid_pairs")
    if len({(_fold(p["ko"]), _fold(p["en"])) for p in pairs}) != len(pairs):
        raise DatasetError("aliases: duplicate_pair")
    return data


def require_usable(aliases: dict[str, Any]) -> None:
    if aliases["review_status"] not in USABLE_STATUSES:
        raise DatasetError("aliases: not_reviewed")


def canonical_pairs(aliases: dict[str, Any]) -> list[list[str]]:
    return sorted([p["ko"], p["en"]] for p in aliases["pairs"])


# --- expand ---


def _pattern(term: str) -> re.Pattern[str]:
    folded = _fold(term)
    if _HANGUL.search(folded):
        # Hangul: a substring (particles attach: "문맥 교환이"), spaces optional ("문맥교환").
        parts = [re.escape(part) for part in folded.split(" ")]
        return re.compile(r"\s*".join(parts))
    # Latin: whole word, case-insensitive (SHIP does not contain IP), any run of spaces.
    parts = [re.escape(part) for part in folded.split(" ")]
    return re.compile(r"(?<![a-z0-9])" + r"\s+".join(parts) + r"(?![a-z0-9])")


def groups(aliases: dict[str, Any]) -> list[list[str]]:
    """Synonym groups: pairs that share a member (case-insensitive) join one group. Deterministic order."""
    parent: dict[str, str] = {}
    shown: dict[str, str] = {}

    def find(key: str) -> str:
        while parent[key] != key:
            parent[key] = parent[parent[key]]
            key = parent[key]
        return key

    for ko, en in canonical_pairs(aliases):
        for term in (ko, en):
            key = _fold(term)
            parent.setdefault(key, key)
            shown.setdefault(key, term)
        a, b = find(_fold(ko)), find(_fold(en))
        if a != b:
            parent[max(a, b)] = min(a, b)
    members: dict[str, list[str]] = {}
    for key in parent:
        members.setdefault(find(key), []).append(key)
    return sorted([sorted(shown[key] for key in keys) for keys in members.values()])


def expand(question: str, aliases: dict[str, Any]) -> tuple[str, list[str]]:
    """(query text, added terms). Unchanged question when no group member is named or nothing is missing."""
    text = _fold(question)
    added: list[str] = []
    for group in groups(aliases):
        named = [term for term in group if _pattern(term).search(text)]
        if named:
            added.extend(term for term in group if term not in named and term not in added)
    if not added:
        return question, []
    return f"{question}\n{', '.join(added)}", added


def alias_identity(aliases: dict[str, Any]) -> dict[str, Any]:
    from .note_retrieval import canonical, sha256

    return {
        "format": ALIAS_FORMAT, "extract_rule": EXTRACT_RULE, "provenance": aliases["provenance"],
        "review_status": aliases["review_status"], "pairs": len(aliases["pairs"]),
        "groups": len(groups(aliases)), "aliases_sha256": sha256(canonical(canonical_pairs(aliases))),
    }


# --- CLI ---


def main(argv: list[str] | None = None) -> int:
    from .note_retrieval import load_snapshot

    parser = argparse.ArgumentParser(description="NRAG-DEV alias pairs from note bodies (MEG-306 candidate A')")
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("extract", help="write a draft alias file from a note snapshot; no network")
    sub.add_argument("--snapshot", type=Path, required=True)
    sub.add_argument("--output", type=Path, required=True)
    check = commands.add_parser("check", help="format check of an alias file")
    check.add_argument("--aliases", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "check":
            aliases = load_aliases(args.aliases)
            print(f"OK: {len(aliases['pairs'])} pairs, {len(groups(aliases))} groups, "
                  f"review_status={aliases['review_status']}; format only")
            return 0
        snapshot = load_snapshot(args.snapshot)
        output = private_path(args.output)
        candidates = extract(snapshot)
        draft = {
            "format": ALIAS_FORMAT, "provenance": snapshot["provenance"], "extract_rule": EXTRACT_RULE,
            "review_status": "draft", "reviewer": "",
            "pairs": [{"ko": c["ko"], "en": c["en"]} for c in candidates],
        }
        if not draft["pairs"]:
            raise DatasetError("aliases: nothing_extracted")
        with output.open("x", encoding="utf-8") as stream:
            json.dump(draft, stream, ensure_ascii=False, indent=1)
    except DatasetError as error:
        print(str(error), file=sys.stderr)
        return 1
    except FileExistsError:
        print(f"{args.command}: output_exists", file=sys.stderr)
        return 1
    except OSError:
        print(f"{args.command}: file_error", file=sys.stderr)
        return 1
    print(f"SAVED: {len(draft['pairs'])} draft pairs; review before use")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

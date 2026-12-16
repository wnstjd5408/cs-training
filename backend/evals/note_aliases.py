"""Note alias pairs for the NRAG-DEV query expansion experiment (MEG-306 candidate A', 2026-12-16).

Public notes often write a term in Hangul and English side by side, for example "문맥 교환(Context Switch)". This module
  - extracts such pairs from a note snapshot (`extract`), never from questions, so the dictionary is not tuned on cases,
  - loads a reviewed alias file (`nrag-aliases-v1`) that names the snapshot it was extracted from, and
  - expands a question: when a question names one side of a pair and not the other, the other side is appended.
    Only direct partners are added. Pairs are not chained, and a term the question already pairs with its partner
    ("인터넷 프로토콜(IP)") is not expanded through other pairs (IP=지식재산).

The expansion is an experiment of the measurement tool only (query format `question-alias-v1` in note_retrieval). The
app does not use it. Errors and output carry fixed codes and counts, never note or question text.
"""

import argparse
import functools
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
EXTRACT_RULE = "paren-ko-en-v3"
EXPAND_RULE = "direct-partner-v2"
PROVENANCES = ("synthetic", "curated")
# draft: raw extract output. A run needs reviewed pairs: ai_reviewed (AI review, a human checks a sample) or approved.
REVIEW_STATUSES = ("draft", "ai_reviewed", "approved")
USABLE_STATUSES = ("ai_reviewed", "approved")

MAX_PAIRS = 2000
MAX_KO_CHARS = 30
MAX_EN_CHARS = 60
MIN_KO_CHARS = 2
# Extraction looks at most this many words right before or inside the parenthesis. A longer run is a sentence.
MAX_WORDS = 3

_HANGUL = re.compile(r"[가-힣]")
# Words may carry "/", "-", ".", "+", "#", "_" inside ("TCP/IP 모델", "3-Way Handshake", "TIME_WAIT"), but end in a
# letter or digit: "비싸다." ends a sentence and is not part of the next term. English may end in "+" or "#" (C++).
_KO_TOKEN = re.compile(r"[가-힣A-Za-z0-9](?:[가-힣A-Za-z0-9/.+#_-]*[가-힣A-Za-z0-9])?")
_EN_TOKEN = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.+#/_-]*[A-Za-z0-9+#])?")
_ASCII_TERM = re.compile(r"[A-Za-z0-9][A-Za-z0-9 .+#/_-]*")
# "(" with its content up to "," or ")" on the same line.
_PAREN = re.compile(r"\([ \t]*([^\n(),]{1,80}?)[ \t]*[,)]")
# A Hangul word ending in one of these is a phrase before the term, not part of it ("운영체제는 문맥 교환").
# Only endings that nouns and term modifiers rarely have. 이·가·의·도·로·과·한·할·만 end nouns (차이, 평가, 정의, 속도,
# 회로, 결과, 권한, 역할) and 된·하는 start terms ("정렬된 배열"); leftover phrases are dropped in review.
_PARTICLE_END = re.compile(r"(?:은|는|을|를|에|에서|에게|으로|와|및|이란|라는)$")
_LIST_NUMBER = re.compile(r"\d{1,3}[.)]")
_EN_STOP = {"the", "a", "an", "of", "to", "in", "for", "and", "or", "with", "using", "by", "on", "at", "is", "are"}
# A file name such as VMBUS.sys or Disk.sys names a file, not a concept.
_FILE_NAME = re.compile(r"\.[A-Za-z]{2,4}$")
# Emphasis marks hide word starts ("**시스템 콜**(System Call)"). "_" stays: it is part of names such as TIME_WAIT.
_EMPHASIS = re.compile(r"\*+|~~")
_OPENERS = re.compile(r"[\[\]\"'“”‘’<>|]")
# Code is not prose: "print(사용자)" or a Mermaid node "API(서버)" is not an alias.
_FENCE = re.compile(r"^[ \t]*(```|~~~).*?^[ \t]*\1[^\n]*$", re.DOTALL | re.MULTILINE)
_INLINE_CODE = re.compile(r"`([^`\n]*)`")
# Notes also use inline code to highlight a term ("` 비순차 실행(Out-of-Order Execution) `"). Only a call shape such as
# "print(사용자)" is code.
_CALL = re.compile(r"[A-Za-z_][\w.]*\(")
_SPACES = re.compile(r"\s+")
# Endings that may follow a Hangul term in a question ("인증을", "서버들", "캐시된"). Anything else after the term means
# a longer word ("인증서", "서버리스", "포트폴리오") and is not a match.
_JOSA = (
    "이|가|은|는|을|를|의|에|에서|에게|와|과|도|로|으로|만|란|이란|라는|부터|까지|처럼|보다|하고|이나|나|랑|이랑|"
    "야|이야|요|이다|입니다|인|이면|면|들|하는|하다|한|할|해|했|함|하면|되는|되다|된|될|돼|됐|됨|되면"
)


def _clean(text: str) -> str:
    return _SPACES.sub(" ", unicodedata.normalize("NFC", text)).strip()


def _fold(text: str) -> str:
    """Comparison key: NFKC (fullwidth ＩＰ = IP), single spaces, lower case."""
    return _SPACES.sub(" ", unicodedata.normalize("NFKC", text)).strip().lower()


def _pair_key(ko: str, en: str) -> tuple[str, str]:
    """Pairs that differ only in case, spacing or "-"/"_" between English words are one pair."""
    return _fold(ko).replace(" ", ""), re.sub(r"[\s_-]+", " ", _fold(en))


def snapshot_sha256(snapshot: dict[str, Any]) -> str:
    """Same value as note_retrieval.snapshot_identity()["snapshot_sha256"]."""
    from .note_retrieval import canonical, sha256

    return sha256(canonical(sorted(snapshot["notes"], key=lambda row: row["id"])))


# --- extract ---


def _without_code(body: str) -> str:
    body = _FENCE.sub(lambda m: "\n" * m.group(0).count("\n"), body)
    return _INLINE_CODE.sub(lambda m: " " if _CALL.search(m.group(1)) else f" {m.group(1)} ", body)


def _ko_before(before: str) -> str | None:
    """The Hangul-side term that ends right before "(": at most MAX_WORDS words, the last one with Hangul."""
    words = before.rstrip().split(" ")
    taken: list[str] = []
    for word in reversed(words):
        if len(taken) == MAX_WORDS or not _KO_TOKEN.fullmatch(word):
            break
        taken.insert(0, word)
    # The term starts after the last word that ends in a particle ("분산된 환경에서 확장성" → "확장성").
    for index in range(len(taken) - 2, -1, -1):
        if _HANGUL.search(taken[index]) and _PARTICLE_END.search(taken[index]):
            taken = taken[index + 1:]
            break
    if not taken or not _HANGUL.search(taken[-1]):
        return None
    return " ".join(taken)


def _en_before(before: str) -> str | None:
    """The English-side term that ends right before "(": at most MAX_WORDS words."""
    words = before.rstrip().split(" ")
    taken: list[str] = []
    for word in reversed(words):
        if len(taken) == MAX_WORDS or not _EN_TOKEN.fullmatch(word):
            break
        taken.insert(0, word)
    # Leading stop words and list numbers ("1. ALU") are not part of the term. "3-Way" is.
    while taken and (taken[0].lower() in _EN_STOP or _LIST_NUMBER.fullmatch(taken[0])):
        taken.pop(0)
    return " ".join(taken) or None


def _is_ko_term(text: str) -> bool:
    words = text.split(" ")
    # At least two characters: "(즉, ...)" or "(예, ...)" is a remark, not a term.
    return (len(words) <= MAX_WORDS and len(text) >= MIN_KO_CHARS and all(_KO_TOKEN.fullmatch(w) for w in words)
            and bool(_HANGUL.search(text)))


def _is_en_term(text: str) -> bool:
    words = text.split(" ")
    return (len(words) <= MAX_WORDS and all(_EN_TOKEN.fullmatch(w) for w in words) and not _HANGUL.search(text)
            and not _LIST_NUMBER.fullmatch(words[0]) and sum(ch.isalpha() for ch in text) >= 2
            and not _FILE_NAME.search(text))


def extract(snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    """Candidate pairs from note bodies, most frequent first. Same snapshot -> same list.

    Pairs that differ only in case or spacing are one pair; the first spelling seen is kept.
    """
    counts: Counter[tuple[str, str]] = Counter()
    shown: dict[tuple[str, str], tuple[str, str]] = {}
    for note in snapshot["notes"]:
        body = _EMPHASIS.sub("", _without_code(unicodedata.normalize("NFC", note["body_markdown"])))
        for match in _PAREN.finditer(body):
            if match.start() > 0 and body[match.start() - 1] == "]":
                continue  # a markdown link target "[label](slug)", not a term in parentheses
            inner = _clean(match.group(1))
            line_start = body.rfind("\n", 0, match.start()) + 1
            # Link brackets and quotes ("\xa0[인공 지능(AI)") and any space kind separate words like a plain space.
            before = _SPACES.sub(" ", _OPENERS.sub(" ", body[line_start:match.start()]))
            if _is_en_term(inner):
                ko, en = _ko_before(before), inner
            elif _is_ko_term(inner):
                ko, en = inner, _en_before(before)
            else:
                continue
            if not ko or not en or not _is_ko_term(ko) or not _is_en_term(en):
                continue
            # When the Hangul side carries the English side's first word ("목적지 IP 주소(IP Address)"), the term
            # starts there.
            words = ko.split(" ")
            first_en = en.split(" ")[0].lower()
            for index, word in enumerate(words[:-1]):
                if word.lower() == first_en:
                    ko = " ".join(words[index:])
                    break
            if len(ko) > MAX_KO_CHARS or len(en) > MAX_EN_CHARS:
                continue
            key = _pair_key(ko, en)
            shown.setdefault(key, (ko, en))
            counts[key] += 1
    ordered = sorted(counts.items(), key=lambda item: (-item[1], item[0][1], item[0][0]))
    return [{"ko": shown[key][0], "en": shown[key][1], "count": count} for key, count in ordered]


def manual_pairs(aliases: dict[str, Any], snapshot: dict[str, Any]) -> int:
    """How many pairs the extractor did not produce from this snapshot (hand-written or fixed in review)."""
    extracted = {_pair_key(c["ko"], c["en"]) for c in extract(snapshot)}
    return sum(_pair_key(p["ko"], p["en"]) not in extracted for p in aliases["pairs"])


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


def _encodable(text: str) -> bool:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:  # a lone surrogate from a "\\ud800" escape
        return False
    return True


def _pair_shape(pair: Any) -> bool:
    if not (isinstance(pair, dict) and set(pair) == {"ko", "en"}
            and isinstance(pair["ko"], str) and isinstance(pair["en"], str)
            and _encodable(pair["ko"]) and _encodable(pair["en"])):
        return False
    ko, en = _clean(pair["ko"]), _clean(pair["en"])
    return (
        ko == pair["ko"] and en == pair["en"] and MIN_KO_CHARS <= len(ko) <= MAX_KO_CHARS
        and 1 <= len(en) <= MAX_EN_CHARS and _HANGUL.search(ko) is not None and _ASCII_TERM.fullmatch(en) is not None
    )


_SHA256 = re.compile(r"[0-9a-f]{64}")


def load_aliases(path: Path) -> dict[str, Any]:
    try:
        data = _strict_json(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError):
        raise DatasetError("aliases: unreadable_utf8_file") from None
    except DatasetError:
        raise
    except (ValueError, TypeError, RecursionError):
        raise DatasetError("aliases: invalid_json") from None
    fields = {"format", "provenance", "extract_rule", "source_snapshot_sha256", "review_status", "reviewer", "pairs"}
    if not isinstance(data, dict) or data.get("format") != ALIAS_FORMAT:
        raise DatasetError("aliases: invalid_shape")
    if data.get("extract_rule") != EXTRACT_RULE:
        # Pairs from an older rule were extracted (and reviewed) differently: extract and review again.
        raise DatasetError("aliases: old_extract_rule")
    if set(data) != fields or data["provenance"] not in PROVENANCES:
        raise DatasetError("aliases: invalid_shape")
    if not isinstance(data["source_snapshot_sha256"], str) or not _SHA256.fullmatch(data["source_snapshot_sha256"]):
        raise DatasetError("aliases: invalid_source_snapshot")
    if data["review_status"] not in REVIEW_STATUSES or not isinstance(data["reviewer"], str):
        raise DatasetError("aliases: invalid_review")
    if data["review_status"] != "draft" and not data["reviewer"].strip():
        raise DatasetError("aliases: reviewed_without_reviewer")
    pairs = data["pairs"]
    if not isinstance(pairs, list) or not 1 <= len(pairs) <= MAX_PAIRS or not all(_pair_shape(p) for p in pairs):
        raise DatasetError("aliases: invalid_pairs")
    if len({_pair_key(p["ko"], p["en"]) for p in pairs}) != len(pairs):
        raise DatasetError("aliases: duplicate_pair")
    return data


def require_usable(aliases: dict[str, Any]) -> None:
    if aliases["review_status"] not in USABLE_STATUSES:
        raise DatasetError("aliases: not_reviewed")


def canonical_pairs(aliases: dict[str, Any]) -> tuple[tuple[str, str], ...]:
    return tuple(sorted((p["ko"], p["en"]) for p in aliases["pairs"]))


# --- expand ---


def _pattern(term: str) -> re.Pattern[str]:
    folded = _fold(term)
    if _HANGUL.search(folded):
        # Hangul (or Hangul with Latin, "IP 주소"): spaces are optional anywhere ("문맥교환" = "문맥 교환"). It starts at a
        # word start ("리포트" does not contain "포트") and only particles may follow ("인증을" yes, "인증서" no).
        chars = [re.escape(ch) for ch in folded.replace(" ", "")]
        return re.compile(r"(?<![가-힣a-z0-9])" + r"\s*".join(chars) + rf"(?=(?:{_JOSA}){{0,2}}(?![가-힣a-z0-9]))")
    # Latin: whole word (SHIP does not contain IP; C does not match c++ or c#). Spaces, "-" and "_" between words are
    # the same ("context-switch" = "Context Switch").
    body = r"[\s_-]+".join(re.escape(part) for part in re.split(r"[\s_-]+", folded))
    return re.compile(r"(?<![a-z0-9])" + body + r"(?![a-z0-9+#])")


@functools.lru_cache(maxsize=8)
def _compiled(pairs: tuple[tuple[str, str], ...]) -> tuple[tuple[str, re.Pattern[str], str, re.Pattern[str]], ...]:
    return tuple((ko, _pattern(ko), en, _pattern(en)) for ko, en in pairs)


def expand(question: str, aliases: dict[str, Any]) -> tuple[str, list[str]]:
    """(query text, added terms). Unchanged question when no pair has exactly one side named."""
    text = _fold(question)
    found = [(ko, ko_pattern.search(text) is not None, en, en_pattern.search(text) is not None)
             for ko, ko_pattern, en, en_pattern in _compiled(canonical_pairs(aliases))]
    # A term the question already pairs with its partner is settled: "인터넷 프로토콜(IP)" does not gain IP=지식재산.
    settled = {_fold(term) for ko, has_ko, en, has_en in found if has_ko and has_en for term in (ko, en)}
    added: list[str] = []
    seen: set[str] = set()
    for ko, has_ko, en, has_en in found:
        if has_ko == has_en:
            continue
        named, term = (ko, en) if has_ko else (en, ko)
        key = _fold(term)
        if _fold(named) in settled or key in seen:
            continue
        seen.add(key)
        added.append(term)
    if not added:
        return question, []
    return f"{question}\n{', '.join(added)}", added


def alias_identity(aliases: dict[str, Any], snapshot: dict[str, Any]) -> dict[str, Any]:
    from .note_retrieval import canonical, sha256

    if aliases["source_snapshot_sha256"] != snapshot_sha256(snapshot):
        raise DatasetError("aliases: snapshot_mismatch")
    return {
        "format": ALIAS_FORMAT, "extract_rule": EXTRACT_RULE, "expand_rule": EXPAND_RULE,
        "provenance": aliases["provenance"], "review_status": aliases["review_status"],
        "source_snapshot_sha256": aliases["source_snapshot_sha256"], "pairs": len(aliases["pairs"]),
        # Pairs the extractor did not produce from the snapshot: the approver sees how much was written by hand.
        "manual_pairs": manual_pairs(aliases, snapshot),
        "aliases_sha256": sha256(canonical(list(canonical_pairs(aliases)))),
    }


# --- CLI ---


def _inside_git(path: Path) -> bool:
    path = path.resolve()
    return any((parent / ".git").exists() for parent in (path, *path.parents))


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
            if aliases["provenance"] == "curated" and _inside_git(args.aliases):
                raise DatasetError("aliases: curated_inside_git")
            print(f"OK: {len(aliases['pairs'])} pairs, review_status={aliases['review_status']}; format only")
            return 0
        snapshot = load_snapshot(args.snapshot)
        if snapshot["provenance"] == "curated" and _inside_git(args.snapshot):
            raise DatasetError("snapshot: curated_inside_git")
        output = private_path(args.output)
        candidates = extract(snapshot)
        draft = {
            "format": ALIAS_FORMAT, "provenance": snapshot["provenance"], "extract_rule": EXTRACT_RULE,
            "source_snapshot_sha256": snapshot_sha256(snapshot), "review_status": "draft", "reviewer": "",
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

"""E05 glossary_spans 위치 계산 (MEG-73 AC-2). 위치로 본문을 자르면 그 용어 글자가 나와야 한다.

본문은 모두 합성 데이터다. 위치는 파이썬 문자열 인덱스(= 유니코드 코드포인트)로 자른다.
"""

import json
import re
import time
import unicodedata
from pathlib import Path
from unittest.mock import Mock

import pytest

from app.glossary_spans import Span, code_mask, find_spans, hidden_ranges, markup_mask, normalize_key, visible_text
from scripts.notion_content import convert
from support import unescape_markdown

TERMS = [(1, "해시"), (2, "해시테이블"), (3, "hashtable"), (4, "ip"), (5, "tcp/ip"), (6, "round robin"), (7, "exampleterm")]


def cut(body: str, spans: list[Span]) -> list[tuple[int, str]]:
    return [(span.term_id, body[span.start : span.end]) for span in spans]


def test_spec_example_1_positions():
    body = "이 노트는 ExampleTerm 을 설명합니다. UnknownWord 는 사전에 없습니다. ![그림](note-image:blk-1)"

    assert find_spans(body, [(7, "exampleterm")]) == [Span(term_id=7, start=6, end=17)]


def test_mixed_korean_english_emoji_body_cuts_back_to_the_terms():
    # 이모지(😀, 👍🏽)는 코드포인트 1~2개지만 UTF-16으로는 2~4칸이다. 위치가 코드포인트 기준인지 확인한다.
    body = "😀 해시테이블은 👍🏽 HashTable과 같다. TCP/IP 위의 IP 주소, Round  Robin 스케줄링 🚀 해시"

    spans = find_spans(body, TERMS)

    assert cut(body, spans) == [
        (2, "해시테이블"),
        (3, "HashTable"),
        (5, "TCP/IP"),
        (4, "IP"),
        (6, "Round  Robin"),
        (1, "해시"),
    ]
    assert body.index("해시테이블") == 2
    # UTF-16 위치였다면 😀 때문에 3이 된다.
    assert spans[0] == Span(term_id=2, start=2, end=7)


def test_longer_term_wins_when_terms_overlap():
    body = "해시테이블"

    assert cut(body, find_spans(body, [(1, "해시"), (2, "해시테이블")])) == [(2, "해시테이블")]


def test_english_term_needs_word_boundaries_but_korean_particles_are_fine():
    body = "SHIP과 zip은 IP가 아니다. ip6도 아니다. 해시는 해시를 해시로"

    assert cut(body, find_spans(body, [(4, "ip"), (1, "해시")])) == [(4, "IP"), (1, "해시"), (1, "해시"), (1, "해시")]


def test_case_and_whitespace_are_normalized_on_both_sides():
    body = "ROUND \t robin 과 round robin"

    spans = find_spans(body, [(6, "  Round   ROBIN ")])

    assert cut(body, spans) == [(6, "ROUND \t robin"), (6, "round robin")]


@pytest.mark.parametrize(
    "body", ["## Round\n\nRobin 문단", "round\nrobin", "round \r\n robin", "round\rrobin", "round\u2028robin", "round\u2029robin", "round\x85robin"]
)
def test_terms_do_not_match_across_line_breaks(body):
    # 제목과 다음 문단처럼 다른 블록에 걸친 강조를 만들지 않는다.
    assert find_spans(body, [(6, "round robin")]) == []


def test_overlapping_occurrences_of_the_same_term_are_all_candidates():
    # 앞쪽 "가나가"(2~5)가 더 긴 용어에 밀려도, 겹쳐 있던 뒤쪽 "가나가"(4~7)는 남는다.
    assert find_spans("다라가나가나가", [(1, "가나가"), (2, "다라가나")]) == [
        Span(term_id=2, start=0, end=4),
        Span(term_id=1, start=4, end=7),
    ]


def test_link_addresses_and_bare_urls_are_not_matched():
    body = "[IP 문서](https://example.test/ip?q=ip) 참고: https://ip.example.test/a 그리고 IP"

    # 링크 글자(IP 문서)와 본문 끝의 IP만 찾는다. 링크 주소·맨 URL 안은 화면에 글자로 보이지 않는다.
    assert cut(body, find_spans(body, [(4, "ip")])) == [(4, "IP"), (4, "IP")]
    assert find_spans(body, [(4, "ip")])[-1].end == len(body)


ESCAPED_TERMS = [(21, "A*"), (22, "__init__"), (23, "std::vector<T>")]


def test_markdown_escaped_terms_match_and_cut_includes_the_backslashes():
    # Notion 가져오기는 A* 를 "A\*"로, __init__ 을 "\_\_init\_\_"로 저장한다(scripts/notion_content.py escaped).
    body = "알고리즘 A\\* 와 \\_\\_init\\_\\_ 그리고 std::vector\\<T\\> 끝"

    spans = find_spans(body, ESCAPED_TERMS)

    assert cut(body, spans) == [(21, "A\\*"), (22, "\\_\\_init\\_\\_"), (23, "std::vector\\<T\\>")]
    # 원문 구간에서 이스케이프를 풀면 용어 글자다(AC-2의 원문 기준).
    assert [unescape_markdown(text) for _, text in cut(body, spans)] == ["A*", "__init__", "std::vector<T>"]


def test_escaped_and_plain_forms_in_one_body_are_both_found():
    body = "직접 쓴 A* 와 가져온 A\\* 둘 다"

    assert cut(body, find_spans(body, [(21, "A*")])) == [(21, "A*"), (21, "A\\*")]


def test_escape_inside_an_nfd_body_maps_back_to_the_original_text():
    # NFC 위치 대응과 이스케이프 위치 대응이 겹치는 경우. "해시"와 "테이블"은 NFD(자모 분리)다.
    body = unicodedata.normalize("NFD", "앞 해시") + "\\*" + unicodedata.normalize("NFD", "테이블 뒤")

    [span] = find_spans(body, [(1, "해시*테이블")])

    assert unicodedata.normalize("NFC", unescape_markdown(body[span.start : span.end])) == "해시*테이블"
    # "앞"은 자모 3개 + 공백이라 4번째 코드포인트부터다. 끝 뒤에는 공백 + "뒤"(자모 2개) 3칸이 남는다.
    assert (span.start, span.end) == (4, len(body) - 3)


def test_escaped_backslash_and_escaped_bracket():
    # "\\"는 백슬래시 한 글자다. "\](" 는 이스케이프된 ] 라서 링크 주소가 아니다.
    assert cut("a\\\\b", find_spans("a\\\\b", [(1, "a\\b")])) == [(1, "a\\\\b")]
    assert cut("x\\](ip) ip", find_spans("x\\](ip) ip", [(4, "ip")])) == [(4, "ip"), (4, "ip")]


def test_link_after_an_escaped_backslash_still_hides_its_address():
    # "[dir\\](ip/route)"의 링크 글자는 "dir\"이고 ]는 진짜 링크 닫힘이다. 주소 안의 ip는 찾지 않는다.
    body = "[dir\\\\](ip/route) ip"

    assert [span.start for span in find_spans(body, [(4, "ip")])] == [len(body) - 2]


@pytest.mark.parametrize(
    "body",
    [
        "코드 `a\\*b` 끝",
        "코드 ``a\\*b`` 끝",
        "```\nx = a\\*b\n```",
        "~~~~\nx = a\\*b\n~~~~",
        "```python\nx = a\\*b",  # 닫히지 않은 코드 블록은 끝까지 코드다
        "```\r\nx = a\\*b\r\n```\r\n",  # CRLF
        "  - ```\n    x = a\\*b\n    ```",  # 가져오기가 토글 안 코드 블록을 쓰는 모양
        "1. ~~~\n   x = a\\*b\n   ~~~",
        "\\``a\\*b`",  # 첫 백틱만 이스케이프되고 나머지 `가 인라인 코드를 연다
    ],
)
def test_backslashes_inside_code_are_literal(body):
    # 가져오기는 코드를 이스케이프하지 않는다. 코드 속 "a\*b"는 화면에 a\*b로 보이므로 용어 a*b가 아니다.
    assert find_spans(body, [(1, "a*b")]) == []
    # 반대로 백슬래시가 든 용어는 코드 안에서 그대로 찾는다.
    assert cut(body, find_spans(body, [(2, "a\\*b")])) == [(2, "a\\*b")]


def test_escaped_backtick_does_not_open_code():
    body = "글자 \\` 다음 A\\* 와 \\` 끝"

    assert cut(body, find_spans(body, [(21, "A*")])) == [(21, "A\\*")]


@pytest.mark.parametrize(
    "body",
    [
        # 코드 블록이 닫힌 뒤의 글은 코드가 아니다(CRLF·토글 안 코드 블록 포함).
        "```\r\nx\r\n```\r\n뒤 A\\*",
        "**t**\n\n  - ```\n    x = 1\n    ```\n\n뒤 A\\*",
        # 줄 머리의 ``` a``b ```는 info에 백틱이 있어 코드 블록이 아니라 인라인 코드다(가져오기가 이렇게 쓴다).
        "``` a``b ``` 다음\n\n뒤 A\\*",
        # 짝 없는 백틱은 다음 문단의 백틱과 짝짓지 않는다.
        "`혼자\n\n뒤 A\\*\n\n끝`",
    ],
)
def test_text_after_or_beside_code_is_still_unescaped(body):
    assert cut(body, find_spans(body, [(21, "A*")])) == [(21, "A\\*")]


def test_code_block_opened_in_a_list_item_ends_with_the_item():
    # 목록 항목 첫 줄이 "- ~~~1 약~~"이면 CommonMark에서는 목록 항목 안의 코드 블록이라 항목이 끝나면 함께 끝난다.
    # 뒤 문단까지 코드로 보면 A\*를 놓친다. (MEG-142 이후 변환기는 일반 텍스트의 ~를 \~로 저장해 이 모양을 만들지 않으므로
    # 위치 계산이 이 입력을 처리하는지 원문을 직접 넣어 확인한다.)
    body = "- ~~~1 약~~\n\n뒤 문단 A\\*"
    assert body.startswith("- ~~~1")

    assert cut(body, find_spans(body, [(21, "A*")])) == [(21, "A\\*")]


@pytest.mark.parametrize(
    "body",
    [
        # 목록 자식으로 4칸 들여쓴 닫힌 코드 블록, 그다음 문단
        "- 부모\n    ```\n    x = a\\*b\n    ```\n\n뒤 A\\*",
        # 닫히지 않은 목록 안 코드 블록 뒤의 형제 목록 항목
        "- ```\n  x = a\\*b\n- 형제 A\\*",
    ],
)
def test_list_contained_code_blocks_end_at_the_right_line(body):
    assert cut(body, find_spans(body, [(21, "A*"), (22, "a*b")])) == [(21, "A\\*")]


def test_many_unmatched_backtick_runs_stay_fast():
    # 이스케이프된 백틱 묶음("\``")은 여는 쪽 폭 1, 닫는 쪽 폭 2라 짝이 없다. 문단 끝까지 훑으면 O(n^2)였다.
    body = "\\`` " * 50_000 + "A\\*"

    started = time.perf_counter()
    spans = find_spans(body, [(21, "A*")])

    assert cut(body, spans) == [(21, "A\\*")]
    assert time.perf_counter() - started < 5


def test_toggle_code_block_from_the_notion_import():
    # 실제 가져오기 변환(convert)으로 토글 > 코드 블록, 그다음 문단을 만든다. 데이터는 합성이다.
    page, toggle = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"
    tree = {
        page: [
            {"id": toggle, "type": "toggle", "has_children": True, "toggle": {"rich_text": [{"plain_text": "t"}]}},
            {"id": "00000000-0000-4000-8000-000000000003", "type": "paragraph",
             "paragraph": {"rich_text": [{"plain_text": "뒤 문단 A*"}]}},
        ],
        toggle: [
            {"id": "00000000-0000-4000-8000-000000000004", "type": "code",
             "code": {"rich_text": [{"plain_text": "x = a\\*b"}]}},
        ],
    }
    notion = Mock()
    notion.children.side_effect = lambda block_id: tree[block_id]
    body = convert(notion, page).markdown

    spans = find_spans(body, [(1, "a*"), (2, "a*b")])

    # 코드 속 a\*b는 용어 a*b가 아니고, 문단의 A*(A\*)만 찾는다.
    assert cut(body, spans) == [(1, "A\\*")]


def test_image_tokens_are_never_matched():
    body = "![ip](note-image:blk-ip-hashtable) 본문의 ip"

    spans = find_spans(body, [(4, "ip"), (3, "hashtable")])

    # 대체 글자(alt)의 ip는 글자라 찾고, 토큰 안의 ip·hashtable은 찾지 않는다.
    assert cut(body, spans) == [(4, "ip"), (4, "ip")]
    assert all(span.start < body.index("note-image:") or span.start > body.index(")") for span in spans)


def test_nfd_body_positions_point_into_the_original_text():
    # macOS 등에서 온 NFD 본문(한글 자모 분리)도 NFC 용어와 맞추고, 위치는 원문(NFD) 기준으로 준다.
    body = unicodedata.normalize("NFD", "앞 해시테이블 뒤") + " 😀 café"

    spans = find_spans(body, [(2, "해시테이블"), (8, "café")])

    assert [unicodedata.normalize("NFC", text) for _, text in cut(body, spans)] == ["해시테이블", "café"]
    # NFD로 "앞"은 자모 3개(ㅇㅏㅍ) + 공백이라 해시테이블은 원문 4번째 코드포인트부터다.
    # 해·시·테·이는 자모 2개씩, 블은 3개(ㅂㅡㄹ)라 11칸을 차지한다.
    assert spans[0] == Span(term_id=2, start=4, end=15)
    assert spans[1].end == len(body)


def test_match_inside_a_composed_character_is_dropped():
    # "한"(ㅎ+ㅏ+ㄴ)의 앞부분 "하"는 원문에서 글자 경계가 아니라 자를 수 없다.
    body = unicodedata.normalize("NFD", "한글")

    assert find_spans(body, [(9, "하")]) == []


def test_combining_mark_blocks_a_match_whether_or_not_the_body_is_nfc():
    # 합쳐지지 않는 결합 문자(밑줄 U+0332) 앞은 자를 수 없다. 본문의 다른 곳이 NFD여도 결과가 같아야 한다.
    nfc_body = "cafe̲"
    mixed_body = nfc_body + " " + unicodedata.normalize("NFD", "한")

    assert find_spans(nfc_body, [(1, "cafe")]) == find_spans(mixed_body, [(1, "cafe")]) == []


def test_starter_that_composes_under_nfc_is_handled():
    # 오리야 문자 U+0B47 + U+0B3E는 결합 등급이 둘 다 0이지만 NFC에서 U+0B4B 하나가 된다.
    body = "ୋ"

    assert find_spans(body, [(1, "ୋ")]) == [Span(term_id=1, start=0, end=2)]


def test_long_body_with_many_terms_stays_fast():
    # 명세의 본문 상한(20만 자, 임시)과 PostgREST 최대 행(1000)에 가까운 경우. O(n^2)였을 때는 90초가 넘었다.
    terms = [(i, f"용어{i}") for i in range(1000)] + [(5000, "ai"), (5001, "db"), (5002, "큐")]
    body = ("ai와 db와 큐를 쓰는 노트 " * 15_000)[:200_000]

    started = time.perf_counter()
    spans = find_spans(body, terms)

    assert len(spans) > 30_000
    assert time.perf_counter() - started < 5


def test_keys_that_normalize_the_same_use_the_smaller_term_id():
    body = "TCP"

    assert find_spans(body, [(12, "TCP"), (11, "tcp")]) == [Span(term_id=11, start=0, end=3)]


@pytest.mark.parametrize("key", ["", "   "])
def test_empty_keys_are_ignored(key):
    assert find_spans("  아무 본문  ", [(1, key)]) == []


def test_normalize_key_matches_the_tr_rules():
    assert normalize_key("  Round\tROBIN ") == "round robin"
    assert normalize_key(unicodedata.normalize("NFD", "해시")) == "해시"
    # 영문만 소문자로 바꾼다. 다른 문자는 길이가 바뀌지 않게 그대로 둔다.
    assert normalize_key("İP") == "İp"


def test_empty_body_has_no_spans():
    assert find_spans("", TERMS) == []


# --- visible_text (MEG-87): AI에 보낼 글 ---

BS = chr(92)
NL = chr(10)


def _visible(text: str, low: int = 0, high: int | None = None) -> str:
    from app.glossary_spans import code_mask, hidden_ranges, visible_text

    return visible_text(text, low, len(text) if high is None else high, code_mask(text), hidden_ranges(text))


def test_visible_text_unescapes_outside_code_and_keeps_backslashes_inside_code():
    text = f'a{BS}+b 와 `a{BS}+b` 와 {BS}{BS} 끝'
    assert _visible(text) == f'a+b 와 `a{BS}+b` 와 {BS} 끝'


def test_visible_text_inside_a_fenced_block_is_literal():
    fence = '```'
    text = NL.join(['앞', fence, f'{BS}d+{BS}.', fence, f'뒤 {BS}*'])
    assert _visible(text) == NL.join(['앞', fence, f'{BS}d+{BS}.', fence, '뒤 *'])


def test_visible_text_drops_image_tokens_and_urls_and_respects_the_slice():
    text = '그림 ![x](note-image:abc123) 과 https://example.test/a?b=1 끝'
    assert 'abc123' not in _visible(text) and 'example.test' not in _visible(text)
    assert _visible(text, text.index('과'), len(text)) == '과  끝'


# ---- MEG-143: 마크다운 강조 `*`와 화면에 보이는 글자 `*`를 구분한다 ----
STAR_TERMS = [(1, "A*"), (2, "A")]
BS = "\\"


@pytest.mark.parametrize(
    "body,expected",
    [
        # 강조 구분 문자는 보이지 않는 글자라 `A*`와 일치하면 안 되고, 강조된 A는 짧은 용어 A로 연결된다(AC-1).
        ("**A**", [(2, "A")]),
        ("*A* 설명", [(2, "A")]),
        ("앞 **A** 뒤", [(2, "A")]),
        ("***A***", [(2, "A")]),
        ("*A**", [(2, "A")]),
        ("_A_ *A*", [(2, "A"), (2, "A")]),
        ("**가A** 😀 **A**", [(2, "A"), (2, "A")]),
        # 글자로 보이는 별표는 그대로 찾는다(AC-2): 짝 없는 `*`, 공백에 둘러싸인 `*`, 이스케이프, 코드 안.
        ("A* 설명", [(1, "A*")]),
        ("2 * 3 그리고 A*", [(1, "A*")]),
        (f"A{BS}* 설명", [(1, f"A{BS}*")]),
        ("`A*` 와 **A**", [(1, "A*"), (2, "A")]),
        ("```\nA*\n```\n\n**A**", [(1, "A*"), (2, "A")]),
        # 굵게 안에 글자 별표: 이스케이프된 별표는 글자라 `A*`가 일치한다.
        (f"**A{BS}***", [(1, f"A{BS}*")]),
        # 한글·이모지 사이의 강조
        ("😀 *A* 한글 A* 끝", [(2, "A"), (1, "A*")]),
    ],
)
def test_emphasis_stars_are_not_text_but_literal_stars_are(body, expected):
    assert cut(body, find_spans(body, STAR_TERMS)) == expected


def test_positions_stay_original_code_points_around_emphasis_korean_and_emoji():
    body = "**가A** 😀 **A** 끝"
    spans = find_spans(body, STAR_TERMS)

    assert [(span.start, span.end) for span in spans] == [(3, 4), (body.rindex("A"), body.rindex("A") + 1)]
    assert all(body[span.start : span.end] == "A" for span in spans)


def test_a_star_term_inside_a_term_with_other_text_is_unaffected_by_emphasis_elsewhere():
    body = "**굵게** 그리고 A* 와 *기울임*"

    assert cut(body, find_spans(body, STAR_TERMS)) == [(1, "A*")]


def test_unmatched_runs_between_a_pair_stay_literal():
    # `**A* B**`: 가운데 `*`는 짝이 맞는 구분 문자로 쓰이든 글자로 남든 용어 A는 찾아진다.
    body = "**A* B**"

    assert [term for term, _ in cut(body, find_spans(body, STAR_TERMS))] == [2]


def test_notion_import_of_bold_a_and_literal_a_star_gives_the_right_spans():
    # 실제 가져오기 변환: Notion 굵게 서식은 `**A**`, 글자 별표는 `A\*`로 저장된다.
    page = "00000000-0000-4000-8000-000000000001"
    tree = {page: [
        {"id": "00000000-0000-4000-8000-000000000002", "type": "paragraph", "paragraph": {"rich_text": [
            {"plain_text": "A", "annotations": {"bold": True}}, {"plain_text": " 그리고 A*"}]}},
    ]}
    notion = Mock()
    notion.children.side_effect = lambda block_id: tree[block_id]
    body = convert(notion, page).markdown

    assert body == f"**A** 그리고 A{BS}*"
    assert cut(body, find_spans(body, STAR_TERMS)) == [(2, "A"), (1, f"A{BS}*")]


def test_emphasis_pairing_with_the_rule_of_three_and_far_openers_stays_fast():
    # 길이 1 묶음(열고 닫을 수 있음)과 길이 2 묶음의 합이 3이라 짝이 안 되는 줄이 길게 이어져도 느려지지 않는다.
    body = "x*x**" * 20000 + " A* 끝"
    started = time.perf_counter()
    spans = find_spans(body, STAR_TERMS)

    assert time.perf_counter() - started < 3
    assert any(term == 1 for term, _ in cut(body, spans))


# ---- MEG-143 후속(Dustin 리뷰 2026-11-03): 한 묶음이 닫는 쪽과 여는 쪽으로 나뉘어 쓰이는 경우 ----
def test_adjacent_bold_then_italic_hides_the_remaining_opening_star():
    # Notion에서 굵은 B 바로 뒤에 기울임 A를 가져오면 `**B***A*`가 된다. 가운데 `***`는 앞 2개로 굵게를 닫고 남은 1개로 기울임을 연다.
    body = "**B***A*"
    spans = find_spans(body, [(1, "*A"), (2, "A")])

    assert cut(body, spans) == [(2, "A")]
    assert [(span.start, span.end) for span in spans] == [(6, 7)]


def test_adjacent_italic_then_bold_does_not_match_a_star_prefixed_term():
    body = "*A***B**"

    assert cut(body, find_spans(body, [(1, "*B"), (2, "B")])) == [(2, "B")]


def test_notion_import_of_adjacent_bold_and_italic_matches_the_plain_term():
    page = "00000000-0000-4000-8000-000000000001"
    tree = {page: [
        {"id": "00000000-0000-4000-8000-000000000002", "type": "paragraph", "paragraph": {"rich_text": [
            {"plain_text": "B", "annotations": {"bold": True}}, {"plain_text": "A", "annotations": {"italic": True}}]}},
    ]}
    notion = Mock()
    notion.children.side_effect = lambda block_id: tree[block_id]
    body = convert(notion, page).markdown

    assert body == "**B***A*"
    assert cut(body, find_spans(body, [(1, "*A"), (2, "A")])) == [(2, "A")]


@pytest.mark.parametrize(
    "source,delimiters",
    [
        # 실제 파서(mdast-util-from-markdown = 화면과 같은 파서)가 강조 구분 문자로 본 `*` 위치(앞의 "q "는 줄 첫머리 목록 표시를 피하려는 접두).
        # 3의 배수 규칙은 앞서 일부를 쓰고 남은 길이로 센다(처음 길이로 세면 아래가 어긋난다).
        ("q **A*.*.", [2, 3, 5, 7]),
        ("q *A***A*", [2, 4]),
        ("q *.***.*", [2, 4]),
        ("q .*.*A**", [3, 5, 7, 8]),
        ("q **B***A*", [2, 3, 5, 6, 7, 9]),
        ("q ***A***", [2, 3, 4, 6, 7, 8]),
    ],
)
def test_emphasis_delimiters_match_the_real_markdown_parser(source, delimiters):
    from app.glossary_spans import _emphasis_delimiters

    assert sorted(set(_emphasis_delimiters(source, lambda index: False))) == delimiters


# ---- MEG-430: `**출처(Origin)**는`처럼 문장부호로 끝나는 굵은 글자에 한글이 붙는 경우 ----
# 화면 시험(frontend/tests/hangulStrong.spec.ts)과 같은 문장을 쓴다. 기대값의 <>는 굵게, {}는 기울임이다.
HANGUL_STRONG = json.loads((Path(__file__).parent / "hangul_strong_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("body,shown", HANGUL_STRONG["changed"] + HANGUL_STRONG["same"])
def test_the_server_hides_the_same_bold_stars_as_the_screen(body, shown):
    text = visible_text(body, 0, len(body), code_mask(body), hidden_ranges(body), markup_mask(body))

    assert text == re.sub("[<>{}`]", "", shown)


def test_terms_in_and_around_bold_with_a_particle_keep_their_positions():
    body = "😀 **출처(Origin)**는 😀 이것은**(출처)** 입니다 😀 출처"
    spans = find_spans(body, [(1, "출처"), (2, "Origin"), (3, "**는"), (4, "은**")])

    assert cut(body, spans) == [(1, "출처"), (2, "Origin"), (1, "출처"), (1, "출처")]
    assert [span.start for span in spans] == [4, 7, 26, 38]



def test_line_breaks_in_table_cells_do_not_move_term_positions():
    # 표 칸 안의 <br>은 화면에서만 줄바꿈이다(MEG-434). 서버 위치는 원문 그대로라 앞뒤 용어가 제자리이고, 줄을 넘어 한 용어로 잇지 않는다.
    body = "😀 표\n\n| 이름 | 일 |\n| - | -- |\n| 해시<br>**TCP/IP**<br/>는 | 해<br>시 |\n\n해시"
    spans = find_spans(body, TERMS)

    assert cut(body, spans) == [(1, "해시"), (5, "TCP/IP"), (1, "해시")]


# --- MEG-272: markup_mask (E09가 고른 용어를 화면 글자로 맞출 때 지우는 표시) ---


def _shown(text: str) -> str:
    markup = markup_mask(text)
    return "".join(char for index, char in enumerate(text) if not markup[index])


@pytest.mark.parametrize(
    ("text", "shown"),
    [
        ("` 하이퍼바이저 `는", "하이퍼바이저는"),  # 앞뒤가 모두 공백이면 한 칸씩 지운다(CommonMark)
        ("` 하이퍼바이저`는", " 하이퍼바이저는"),  # 한쪽만 공백이면 그대로다
        ("`  `는", "  는"),  # 공백만 있는 코드는 공백을 지우지 않는다
        ("``a`b``는", "a`b는"),  # 긴 묶음으로 연 코드 안의 백틱은 글자다
        ("\\`a` 글", "\\`a` 글"),  # 이스케이프된 백틱은 코드를 열지 못한다
        ("**굵게**는 *기울임*도", "굵게는 기울임도"),
        ("2 * 3 과 A*", "2 * 3 과 A*"),  # 짝이 없는 `*`는 글자다
        ("[링크](https://x.example/**a**) 끝", "[링크](https://x.example/**a**) 끝"),  # 링크 주소 안은 강조가 아니다
        ("`**x**` 코드", "**x** 코드"),
    ],
)
def test_markup_mask_hides_only_what_the_screen_does_not_show(text, shown):
    assert _shown(text) == shown

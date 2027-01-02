"""CS Agent 노트 임시 검색의 문단 분할·전처리·선택 문맥 제외·키워드 검색 (MEG-237 AC-4, 기술 검토 v0.4 4절).

DB와 모델 없이 도는 단위 시험이다. 데이터는 모두 합성이다. 공개 노트만 읽는지(AC-1)는 test_agent_sources.py가
E29를 거쳐 보고, 실제 래퍼의 is_published 필터는 test_supabase_agent_client.py가 본다.
"""

import pytest

from app.agent_note_search import (
    MAX_CHUNK_CHARS,
    MAX_RESULTS,
    NoteRetriever,
    keywords,
    note_chunks,
    replace_images,
    search_notes,
)
from app.agent_output import usable_paragraphs
from app.agent_retrieval import RetrievalContext
from app.auth import SessionUser


def context(**overrides) -> RetrievalContext:
    values = {"conversation_id": "c", "origin": "note", "note_id": 1, "topic_label": "", **overrides}
    return RetrievalContext(**values)


def note(note_id: int, body: str, title: str = "합성 노트", revision: int = 3) -> dict:
    return {"id": note_id, "revision": revision, "title": title, "body_markdown": body}


# --- 문단 분할 ---


def test_sections_are_split_by_heading_and_keep_the_heading_as_section():
    body = "머리말 문장.\n\n# 정의\n멱등성은 같은 결과를 낸다.\n\n## 재시도 ##\n재시도는 안전하다.\n"
    assert [(c.section, c.text) for c in note_chunks(body)] == [
        (None, "머리말 문장."),
        ("정의", "멱등성은 같은 결과를 낸다."),
        ("재시도", "재시도는 안전하다."),
    ]


def test_a_section_over_the_limit_is_split_at_paragraph_boundaries_without_cutting():
    paragraphs = [f"{n}번 단락 " + "가" * 590 for n in range(1, 6)]  # 단락마다 약 597자
    body = "# 긴 절\n" + "\n\n".join(paragraphs)
    chunks = note_chunks(body)
    assert len(chunks) > 1 and all(c.section == "긴 절" for c in chunks)
    assert all(len(c.text) <= MAX_CHUNK_CHARS for c in chunks)
    # 자르지 않는다: 단락이 모두 온전히, 순서대로 남는다.
    rebuilt = [p for c in chunks for p in c.text.split("\n\n")]
    assert rebuilt == paragraphs
    # 저장 전 거르기(usable_paragraphs)에서도 잘리지 않는다.
    found = search_notes([note(1, body)], "단락", context())
    assert found and usable_paragraphs(found) == found


def test_a_single_paragraph_over_the_limit_is_split_at_line_boundaries():
    lines = [f"줄 {n} " + "나" * 300 for n in range(8)]
    chunks = note_chunks("# 절\n" + "\n".join(lines))
    assert len(chunks) > 1 and all(len(c.text) <= MAX_CHUNK_CHARS for c in chunks)
    assert [line for c in chunks for line in c.text.split("\n")] == lines


def test_a_single_line_over_the_limit_is_split_by_length():
    chunks = note_chunks("다" * (MAX_CHUNK_CHARS * 2 + 10))
    assert [len(c.text) for c in chunks] == [MAX_CHUNK_CHARS, MAX_CHUNK_CHARS, 10]


def test_headings_and_blank_lines_inside_code_blocks_are_not_boundaries():
    body = "# 코드\n설명.\n\n```python\n# 주석\n\nx = 1\n```\n\n```mermaid\nflowchart LR\n\n  A --> B\n```"
    chunks = note_chunks(body)
    assert [c.section for c in chunks] == ["코드"]
    assert "```python\n# 주석\n\nx = 1\n```" in chunks[0].text
    assert "```mermaid\nflowchart LR\n\n  A --> B\n```" in chunks[0].text


def test_splitting_is_deterministic_and_ignores_carriage_returns():
    body = "# 정의\r\n멱등성 문단.\r\n\r\n둘째 단락."
    def shape(text):
        return [(c.section, c.text) for c in note_chunks(text)]

    # 글은 같고, 위치는 원래 본문 기준이라 \r만큼 다르다.
    assert shape(body) == shape(body.replace("\r\n", "\n")) == shape(body)
    assert note_chunks(body)[0].end == len(body)


def test_empty_sections_and_blank_bodies_make_no_chunks():
    assert note_chunks("") == []
    assert note_chunks("# 빈 절\n\n\n# 또 빈 절\n") == []


# --- 전처리 ---


def test_image_syntax_becomes_alt_text_and_code_is_kept():
    text = "앞 ![구조 그림](note-image:abc) 뒤 ![](note-image:b2)\n\n```\n![x](note-image:keep)\n```\n`![y](note-image:inline)`"
    replaced = replace_images(text)
    assert replaced.startswith("앞 [그림: 구조 그림] 뒤 [그림]")
    assert "![x](note-image:keep)" in replaced and "`![y](note-image:inline)`" in replaced


def test_multiline_alt_text_is_folded_and_bare_tokens_are_removed():
    assert replace_images("![여러\n줄 설명](note-image:a1) 그리고 note-image:zz 끝") == "[그림: 여러 줄 설명] 그리고  끝"


def test_chunks_carry_the_replaced_text():
    [chunk] = note_chunks("# 절\n그림 ![흐름도](note-image:k1) 설명")
    assert chunk.text == "그림 [그림: 흐름도] 설명" and "note-image:" not in chunk.text


# --- 키워드 ---


def test_keywords_strip_particles_and_skip_common_words():
    assert keywords("멱등성이란 뭐야? HTTP 재시도는 어떻게 동작해?") == ["멱등성", "http", "재시도", "동작"]
    assert keywords("방금 설명을 더 자세히 설명해 주세요.") == []
    # 떼고 남는 말이 1글자면 떼지 않는다.
    assert keywords("차이") == ["차이"]


# --- 검색과 선택 문맥 제외 ---


NOTES = [
    note(1, "# 정의\n멱등성은 같은 요청을 여러 번 보내도 결과가 같다.\n\n# 예시\nPUT은 멱등하고 POST는 아니다.", "HTTP 노트"),
    note(2, "# 재시도\n재시도는 멱등성이 있는 요청에만 안전하다.", "재시도 노트"),
    note(3, "# 무관\n스레드는 프로세스 안의 실행 단위다.", "운영체제"),
]


def test_only_paragraphs_with_question_keywords_are_returned_in_score_order():
    found = search_notes(NOTES, "멱등성이 뭐야?", context())
    assert [(p.source_id, p.section) for p in found] == [("1", "정의"), ("2", "재시도")]
    first = found[0]
    assert (first.source_kind, first.revision, first.title) == ("note", "3", "HTTP 노트")


def test_a_paragraph_holding_the_selection_is_excluded_but_other_paragraphs_of_that_note_stay():
    selected = "멱등성은 같은 요청을 여러 번 보내도"
    query = context(selection_note_ids=(1,), selection_texts=(selected,))
    assert ("1", "정의") in [(p.source_id, p.section) for p in search_notes(NOTES, "멱등 PUT", context())]
    # 선택 문장이 든 문단(1번 노트 정의)만 빠진다. 같은 노트의 다른 문단과 다른 노트는 근거로 쓴다.
    found = search_notes(NOTES, "멱등 PUT", query)
    assert [(p.source_id, p.section) for p in found] == [("1", "예시"), ("2", "재시도")]


def test_the_same_text_in_another_note_is_not_excluded():
    selected = "멱등성"
    found = search_notes(NOTES, "멱등성", context(selection_note_ids=(1,), selection_texts=(selected,)))
    assert [p.source_id for p in found] == ["2"]


def test_a_selection_spanning_paragraphs_excludes_each_paragraph_it_covers():
    selected = "멱등성은 같은 요청을 여러 번 보내도 결과가 같다.\n\n# 예시\nPUT은 멱등하고 POST는 아니다."
    found = search_notes(NOTES, "멱등성 PUT", context(selection_note_ids=(1,), selection_texts=(selected,)))
    assert all(p.source_id != "1" for p in found)


def test_a_selection_with_an_image_matches_the_replaced_paragraph():
    notes = [note(5, "# 그림\n흐름 ![도식](note-image:k) 멱등성 설명 문장")]
    found = search_notes(
        notes, "멱등성", context(selection_note_ids=(5,), selection_texts=("흐름 ![도식](note-image:k) 멱등성",))
    )
    assert found == []


def test_context_words_only_reorder_and_are_used_when_the_question_has_none():
    # 질문 낱말이 없으면(빠른 질문 칩) 주제·직전 질문 낱말로 찾는다.
    found = search_notes(NOTES, "방금 설명을 더 쉽게 설명해 주세요.", context(topic_label="스레드"))
    assert [p.source_id for p in found] == ["3"]
    # 질문 낱말이 있으면 질문 낱말이 든 문단만 후보다. 문맥 낱말만 든 문단은 나오지 않는다.
    found = search_notes(NOTES, "멱등성", context(topic_label="스레드"))
    assert "3" not in [p.source_id for p in found]


# --- 앞말을 가리키는 후속 질문 (MEG-444) ---


FOLLOW_NOTES = [
    note(1, "# TCP\nTCP는 연결을 맺고 순서를 지킨다.\n\n# UDP\nUDP는 연결 없이 보낸다.", "전송 계층"),
    note(2, "# 저장 방식\n이 방식은 언제 써도 되는지 요약한다. 단점과 이유를 적는다. 둘 중 빨라요.", "스토리지"),
    note(3, "# 인덱스\n인덱스는 조회를 빠르게 한다.", "데이터베이스"),
]
ASKED = ("TCP와 UDP의 차이가 뭐예요?",)


def sources(question: str, **overrides) -> list[str]:
    return sorted({p.source_id for p in search_notes(FOLLOW_NOTES, question, context(**overrides))})


@pytest.mark.parametrize(
    "question",
    [
        "그건 왜 그래요?", "왜요?", "그럼 단점은요?", "둘 중 뭐가 더 빨라요?", "그 방식은 언제 써요?",
        "좀 더 짧게 요약해 줘", "왜 그쪽이 더 좋아요?", "이해하기 쉽게 설명해 주세요",
        "그럼 사용하기 좋아요?", "그 두 개는 뭐가 달라요?", "이게 무슨 뜻이에요?", "방금 설명을 더 쉽게 설명해 주세요.",
    ],
)
def test_a_follow_up_question_searches_the_previous_topic(question):
    assert sources(question, recent_questions=ASKED) == ["1"]


def test_a_chain_of_follow_ups_goes_back_to_the_question_that_named_the_topic():
    assert sources("그럼 단점은요?", recent_questions=(*ASKED, "그건 왜 그래요?", "왜요?")) == ["1"]
    # 대화 중에 주제가 바뀌었으면 처음 주제가 아니라 마지막에 말한 주제를 잇는다.
    recent = (*ASKED, "인덱스가 뭐예요?")
    assert sources("그건 왜 그래요?", recent_questions=recent, topic_label="TCP와 UDP의 차이가 뭐예요?") == ["3"]


@pytest.mark.parametrize(
    "question", ["그럼 인덱스는요?", "인덱스가 뭐예요?", "그건 알겠고 인덱스는 뭐예요?", "이 노트에서 인덱스는 왜 나와요?",
                 "이 말이 맞는지 봐줘. 인덱스는 공짜다",
                 "인덱스를 만들면, 그걸 어디에 둬요?", "그거 말고 인덱스 알려 주세요", "그건 알겠어요 인덱스는 뭐예요?",
                 "이 문제 말고 인덱스는 어떻게 동작해요?", "인덱스와 캐시 둘 중 뭐가 좋아요?", "인덱스 두 개의 차이는요?",
                 "두 개의 인덱스가 있으면 어떻게 돼요?", "저게 아니라 인덱스는요?", "그거랑 별개로 인덱스는 뭐예요?"]
)
def test_a_question_that_names_a_new_topic_does_not_bring_the_old_one(question):
    assert sources(question, recent_questions=ASKED, topic_label="TCP") == ["3"]


@pytest.mark.parametrize(
    "question", ["그거랑 인덱스는 무슨 관계예요?", "그거하고 인덱스는 무슨 관계예요?", "인덱스.js는 그거랑 뭐가 달라요?"]
)
def test_a_follow_up_that_also_names_something_new_searches_both(question):
    assert sources(question, recent_questions=ASKED) == ["1", "3"]


def test_many_earlier_paragraphs_do_not_push_out_the_new_word():
    many = [note(n, "# TCP\nTCP와 UDP 이야기", "TCP UDP") for n in range(11, 18)]
    many += [note(n, "# TCP UDP\n" + "TCP UDP " * 5, "TCP UDP") for n in range(21, 28)]
    for question in ("그거랑 인덱스는 무슨 관계예요?", "그게 인덱스랑 뭐가 달라요?", "그런 인덱스는 언제 써요?"):
        found = search_notes([*many, *FOLLOW_NOTES], question, context(recent_questions=ASKED))
        assert len(found) == MAX_RESULTS and {"3", "21"} <= {p.source_id for p in found}


@pytest.mark.parametrize("question", ["그건 어떻게 동작해요?", "그건 실무에서 언제 써요?", "그 전체 흐름은요?", "그건 핵심이 뭐예요?"])
def test_ordinary_words_in_a_follow_up_do_not_bring_unrelated_notes(question):
    tcp = [note(n, "# TCP\nTCP TCP TCP", "TCP") for n in range(1, 8)]
    other = [note(20, "# 세탁기\n세탁기가 동작한다.", "가전"), note(21, "# 회의\n실무 회의를 한다.", "회사"),
             note(22, "# 동작 방식\n이름을 주소로 바꾼다.", "DNS"), note(23, "# 실무 핵심\n캐시를 둔다.", "캐시"),
             note(24, "# 전체 흐름\n동작 원리를 본다.", "TLS")]
    found = search_notes([*tcp, *other], question, context(recent_questions=("TCP가 뭐예요?",)))
    assert [p.title for p in found] == ["TCP"] * MAX_RESULTS


@pytest.mark.parametrize("word", ["쓰기", "한도", "해지", "하한", "역할", "사용자", "구조체", "비교기", "추천기", "흐름도"])
def test_short_cs_words_are_topics_of_their_own(word):
    notes = [*FOLLOW_NOTES, note(8, f"# {word}\n{word} 문단", "다른 노트")]
    for question in (f"{word}는 뭐예요?", f"그럼 {word}는요?"):
        assert {p.source_id for p in search_notes(notes, question, context(recent_questions=ASKED))} == {"8"}


def test_a_term_made_of_ordinary_words_stays_whole_through_a_chain():
    notes = [note(n, f"# {name} 제어\n제어 제어 제어", f"{name} 제어") for n, name in enumerate(("혼잡", "접근", "동시성", "병행", "전송"), 1)]
    notes.append(note(9, "# 흐름 제어\n흐름 제어", "흐름 제어"))
    for recent in (("흐름 제어가 뭐예요?",), ("흐름 제어가 뭐예요?", "그건 왜 필요해요?")):
        assert search_notes(notes, "왜요?", context(recent_questions=recent))[0].source_id == "9"
    # 후속 질문의 "동작"은 앞 질문에 주제어가 있어도 주제가 아니다.
    notes = [*FOLLOW_NOTES, note(8, "# 동작 방식\n이름을 주소로 바꾼다.", "DNS")]
    found = search_notes(notes, "왜요?", context(recent_questions=(*ASKED, "그건 어떻게 동작해요?")))
    assert {p.source_id for p in found} == {"1"}


def test_an_ordinary_word_does_not_take_the_place_of_the_compared_topic():
    notes = [note(n, "# TCP\nTCP TCP TCP", "TCP") for n in range(1, 8)]
    notes += [note(n, "# 동작 방식\n동작 방식을 본다.", "다른 주제") for n in (20, 21)]
    notes.append(note(30, "# 인덱스\n인덱스", "DB"))
    found = search_notes(notes, "그거랑 인덱스는 동작 방식이 뭐가 달라요?", context(recent_questions=("TCP가 뭐예요?",)))
    assert "30" in {p.source_id for p in found}


def test_thanks_between_questions_do_not_cut_the_topic():
    assert sources("그건 왜 그래요?", recent_questions=(*ASKED, "감사합니다")) == ["1"]


def test_an_old_selection_does_not_take_over_a_later_topic_but_a_new_one_does():
    picked = {"selection_note_ids": (9,), "selection_texts": ("UDP 데이터그램",)}
    asked = ("인덱스가 뭐예요?",)
    assert sources("그건 왜 그래요?", recent_questions=asked, **picked) == ["3"]
    new = {**picked, "asked_selection_texts": ("UDP 데이터그램",)}
    assert sources("이게 무슨 뜻이에요?", recent_questions=asked, **new) == ["1"]


def test_a_follow_up_without_earlier_questions_uses_the_selection_and_topic():
    assert sources("이게 무슨 뜻이에요?", topic_label="인덱스") == ["3"]
    picked = {"selection_note_ids": (9,), "selection_texts": ("UDP 데이터그램",)}
    assert sources("이건 왜 그래요?", **picked) == ["1"]
    assert sources("이건 왜 그래요?") == []


def test_results_are_capped_and_fit_the_saved_shape():
    notes = [note(n, f"# 절 {n}\n멱등성 문단 {n}") for n in range(1, 10)]
    found = search_notes(notes, "멱등성", context())
    assert len(found) == MAX_RESULTS
    assert usable_paragraphs(found) == found


def test_notes_without_title_or_body_are_skipped():
    notes = [note(1, "멱등성", title=" "), {"id": 2, "revision": 1, "title": "t", "body_markdown": None}]
    assert search_notes(notes, "멱등성", context()) == []


@pytest.mark.parametrize("question", ["", "   ", "?!"])
def test_a_question_without_words_and_no_context_finds_nothing(question):
    assert search_notes(NOTES, question, context()) == []


def test_the_retriever_reads_only_published_note_bodies_and_reports_its_kind():
    class Store:
        calls = 0

        def list_published_note_bodies(self):
            self.calls += 1
            return NOTES

    store = Store()
    retriever = NoteRetriever(store)
    user = SessionUser(user_id="u", role="operator")
    assert [p.source_id for p in retriever.retrieve(user, "멱등성", context())] == ["1", "2"]
    assert store.calls == 1 and retriever.source_kind == "note" and retriever.version == "note-keyword-v2"


# --- 리뷰 지적 재현 (code-review high, 2026-11-18) ---


def test_latin_keywords_match_whole_words_only():
    notes = [note(1, "# a\nPUT 요청은 멱등하다."), note(2, "# b\noutput 과 input 을 본다.")]
    assert [p.source_id for p in search_notes(notes, "PUT", context())] == ["1"]


def test_image_syntax_with_a_title_or_escaped_bracket_becomes_alt_text():
    assert replace_images('앞 ![구조](note-image:k "그림 제목") 뒤') == "앞 [그림: 구조] 뒤"
    assert replace_images(r"![a\]b](note-image:k)") == r"[그림: a\]b]"


# --- 독립 리뷰 지적 재현 (sdd code-reviewer, 2026-11-18) ---

STACK_BODY = "# 스택\n스택은 나중에 넣은 것을 먼저 뺀다.\n\n# 큐\n큐는 스택과 달리 먼저 넣은 것을 먼저 뺀다.\n\n# 덱\n덱은 스택과 큐를 합친 것이다."


def test_a_short_selection_excludes_only_the_paragraph_it_was_selected_in():
    start = STACK_BODY.index("스택은")
    query = context(selection_note_ids=(7,), selection_texts=("스택",), selection_spans=((7, 3, start, start + 2),))
    found = search_notes([note(7, STACK_BODY)], "스택이 뭐야", query)
    # 선택한 위치의 문단(# 스택)만 빠지고, 같은 낱말이 든 다른 문단은 근거로 남는다.
    assert [p.section for p in found] == ["큐", "덱"]


def test_a_selection_on_an_older_revision_falls_back_to_the_text_test():
    start = STACK_BODY.index("스택은")
    query = context(selection_note_ids=(7,), selection_texts=("스택은 나중에 넣은",),
                    selection_spans=((7, 2, start, start + 10),))
    found = search_notes([note(7, STACK_BODY, revision=3)], "스택", query)
    assert [p.section for p in found] == ["큐", "덱"]


def test_selection_spans_follow_carriage_returns_in_the_raw_body():
    body = STACK_BODY.replace("\n", "\r\n")
    start = body.index("큐는")
    query = context(selection_note_ids=(7,), selection_texts=("큐는",), selection_spans=((7, 3, start, start + 2),))
    assert [p.section for p in search_notes([note(7, body)], "스택", query)] == ["스택", "덱"]


def test_inline_code_crossing_a_line_does_not_hide_the_next_heading():
    body = "a `b\n# 제목 c` d\n\n본문"
    assert [c.section for c in note_chunks(body)] == [None, "제목 c` d"]


@pytest.mark.parametrize(
    "body",
    ["![ " * 20000, "# a" + " " * 50000 + "b", "#" + " " * 50000 + "x#"],
    ids=["image_brackets", "heading_spaces", "closing_hashes"],
)
def test_splitting_pathological_bodies_is_fast(body):
    import time

    started = time.perf_counter()
    note_chunks(body)
    assert time.perf_counter() - started < 2

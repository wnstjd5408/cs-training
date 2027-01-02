"""떠올려 보기 E11·E12·E40~E45 (MEG-424). 가짜 Supabase·원장·Bedrock으로 네트워크 없이 돈다. 데이터는 모두 합성이다.

SQL 함수의 규칙과 동시성은 tests/integration/test_quiz_recall_sql.py가, 실제 PostgREST를 거친 호출은
test_postgrest_client.py가 확인한다.
"""

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import quiz, quiz_answers, quiz_recall
from app.ai_explain import get_ai_runtime
from app.common import install_common_layer
from app.rate_limit import QUIZ_READ, WRITE
from app.supabase import get_supabase
from support import cookie, origin
from test_quiz import (  # noqa: F401 - 픽스처를 함께 쓴다
    MEMBER, OPEN, OTHER, TODAY, TWO_DAYS_AGO, YESTERDAY, assert_error, bedrock, clock, fake, kst, runtime, settings, store, today,
)

TOMORROW = "2026-11-04"
EARLY = kst(2026, 11, 3, 8, 29, 59)


@pytest.fixture
def client(fake, runtime) -> TestClient:  # noqa: F811
    app = FastAPI()
    install_common_layer(app)
    app.dependency_overrides[get_supabase] = lambda: fake
    app.dependency_overrides[get_ai_runtime] = lambda: runtime
    for module in (quiz, quiz_answers, quiz_recall):
        app.include_router(module.router)
    return TestClient(app)


def call(client, method, path, body=None, token="member-token", headers=None):
    headers = {**origin(), **(cookie(token) if token else {})} if headers is None else headers
    return client.request(method, f"/api/quiz{path}", headers=headers, **({} if body is None else {"json": body}))


def prompt(client, **kw):
    return call(client, "GET", "/prompt", **kw)


def choose(client, choice="later", quiz_date=TODAY, **kw):
    return call(client, "PUT", "/prompt", {"quiz_date": quiz_date, "choice": choice}, **kw)


def reveal(client, item_id, **kw):
    return call(client, "POST", f"/items/{item_id}/reveal", **kw)


def rate(client, item_id, rating="review_again", **kw):
    return call(client, "PUT", f"/items/{item_id}/rating", {"rating": rating}, **kw)


def answer(client, item_id, text="내 답", **kw):
    return call(client, "POST", f"/items/{item_id}/answer", {"answer": text}, **kw)


def reviews(client, **kw):
    response = call(client, "GET", "/reviews", **kw)
    assert response.status_code == 200, response.text
    return response.json()["items"]


def remove(client, item_id, **kw):
    return call(client, "DELETE", f"/reviews/{item_id}", **kw)


def old_item(fake, item_id, due=None, *, rating="review_again", term=None, user=MEMBER, rated="2026-10-20T00:00:00+00:00"):  # noqa: F811
    """예전 세트의 문항. due가 있으면 다시 나올 날이 정해진 문제다."""
    day = f"2026-09-{item_id % 28 + 1:02d}"
    set_id = 1000 + item_id
    fake.quiz_sets.append({"id": set_id, "user_id": user, "quiz_date": day, "source_date": day, "status": "ready", "attempt": 1, "lease": None})
    term_id = term or 100 + item_id
    if term_id not in fake.terms:
        fake.add_term(term_id, f"T{term_id}", glossary="합성 설명")
    fake.quiz_items.append({"id": item_id, "set_id": set_id, "term_id": term_id, "question": f"예전 문제 {item_id}", "answer": f"예전 답 {item_id}",
                            "explanation": f"예전 해설 {item_id}", "difficulty": "하"})
    if due:
        fake.quiz_item_progress[item_id] = {"user_id": user, "revealed_at": "2026-10-20T00:00:00+00:00", "rating": rating,
                                            "rated_at": rated, "next_review_on": due}
    return item_id


def no_new_terms(fake):  # noqa: F811
    fake.term_views.clear()
    fake.favorite_events.clear()


# --- E11: 구성과 가리기 ---


def test_reviews_come_first_and_new_items_fill_only_the_rest_of_five(client, fake, bedrock):  # noqa: F811
    for item_id, due in ((501, TODAY), (502, YESTERDAY), (503, TODAY), (504, TODAY)):
        old_item(fake, item_id, due)
    for term_id in (4, 5):
        fake.add_term(term_id, f"N{term_id}", glossary="합성")
        fake.view(MEMBER, term_id, YESTERDAY)

    body = today(client).json()

    assert body["status"] == "ready" and body["carried_over"] is False and body["quiz_date"] == TODAY
    assert [(i["kind"], i["id"]) for i in body["items"][:3]] == [("review", 502), ("review", 501), ("review", 503)]
    assert [i["kind"] for i in body["items"][3:]] == ["new", "new"]
    assert bedrock.calls == 1 and "모두 2개입니다" in bedrock.sent[0]["messages"][0]["content"][0]["text"]
    assert body["items"][3]["term"] == {"id": 3, "label": "HTTP", "has_entry": False}


def test_an_unseen_review_hides_the_answers_it_already_has(client, fake):  # noqa: F811
    no_new_terms(fake)
    old_item(fake, 501, TODAY)
    fake.quiz_answers[501], fake.answered_at[501] = "처음 쓴 답", "2026-10-19T15:30:00+00:00"  # KST로 10월 20일
    fake.quiz_item_progress[501]["revealed_at"] = "2026-10-25T00:00:00+00:00"  # 본 날과 답한 날을 가른다
    fake.quiz_items[-1].update(usage_note="쓰이는 곳", pitfall_note=None)
    fake.quiz_followups.append({"item_id": 501, "seq": 1, "question": "예전 꼬리 질문", "user_answer": "꼬리 답"})

    response = today(client)
    (item,) = response.json()["items"]

    for hidden in ("your_answer", "answered_on", "correct_answer", "explanation", "usage_note", "pitfall_note"):
        assert hidden not in item
    for text in ("처음 쓴 답", "예전 답", "예전 해설", "쓰이는 곳", "예전 꼬리 질문"):
        assert text not in response.text
    assert (item["revealed"], item["answered"], item["rating"], item["next_review_on"]) == (False, True, None, TODAY)

    reveal(client, 501)
    (item,) = today(client).json()["items"]
    assert item["your_answer"] == "처음 쓴 답" and item["answered_on"] == "2026-10-20"
    assert item["usage_note"] == "쓰이는 곳" and "pitfall_note" not in item
    # 오늘 고르지 않고 넘기면 다음 날 다시 나온다. 꼬리 질문은 다루지 않는다.
    assert (item["rating"], item["next_review_on"], item["followups"], item["can_request_followup"]) == (None, TOMORROW, [], False)


def test_reviews_alone_are_ready_without_ai_and_nothing_at_all_is_none(client, fake, store, bedrock):  # noqa: F811
    no_new_terms(fake)
    assert today(client, token="other-token").json() == {"status": "none"}
    old_item(fake, 501, TODAY)
    assert [i["id"] for i in today(client).json()["items"]] == [501]
    assert (store.claim_calls, bedrock.calls) == (0, 0)


def test_terms_of_todays_and_yesterdays_reviews_get_no_new_item(client, fake):  # noqa: F811
    old_item(fake, 501, TODAY, term=1)
    old_item(fake, 502, None, term=2)
    fake.quiz_day_reviews.append({"user_id": MEMBER, "quiz_date": YESTERDAY, "item_id": 502, "revealed_at": None, "rating": None})

    items = today(client).json()["items"]

    assert [(i["kind"], i["term"]["id"]) for i in items] == [("review", 1), ("new", 3)]


def test_reviews_are_chosen_once_a_day_and_skipped_ones_do_not_take_every_place(client, fake, monkeypatch):  # noqa: F811
    no_new_terms(fake)
    for item_id in (501, 502, 503):
        old_item(fake, item_id, TODAY)
    assert [i["id"] for i in today(client).json()["items"]] == [501, 502, 503]
    old_item(fake, 504, TODAY)
    assert [i["id"] for i in today(client).json()["items"]] == [501, 502, 503]

    clock(monkeypatch, kst(2026, 11, 4, 8, 30))
    assert [i["id"] for i in today(client).json()["items"]] == [504, 501, 502]


def test_a_set_made_before_this_feature_is_shown_whole(client, fake, bedrock):  # noqa: F811
    fake.quiz_sets.append({"id": 7, "user_id": MEMBER, "quiz_date": TODAY, "source_date": YESTERDAY, "status": "ready", "attempt": 1, "lease": None})
    for n in range(1, 9):
        fake.quiz_items.append({"id": n, "set_id": 7, "term_id": None, "question": "q", "answer": "a", "explanation": "e", "difficulty": "하"})
    fake.quiz_answers[1] = "본 기록이 없는 예전 답"

    items = today(client).json()["items"]

    assert len(items) == 8 and bedrock.calls == 0
    assert items[0]["revealed"] is True and items[0]["term"] is None and items[1]["revealed"] is False


def test_the_other_states_are_unchanged_when_there_are_reviews(client, fake, store, bedrock):  # noqa: F811
    old_item(fake, 501, TODAY)
    store.limit = True
    assert today(client).json() == {"status": "ai_limit_reached"}
    fake.quiz_sets.append({"id": 9, "user_id": MEMBER, "quiz_date": TODAY, "source_date": YESTERDAY, "status": "failed", "attempt": 2, "lease": None})
    assert today(client).json() == {"status": "failed"}
    assert bedrock.calls == 0


# --- 08:30과 이어 풀기 (AC-2, PRD AC-6·AC-12) ---


@pytest.mark.parametrize("when", [kst(2026, 11, 4, 0, 0), kst(2026, 11, 4, 8, 29, 59)])
def test_before_0830_yesterdays_quiz_continues_until_every_item_was_seen(client, fake, store, bedrock, monkeypatch, when):  # noqa: F811
    ids = [i["id"] for i in today(client).json()["items"]]
    assert reveal(client, ids[0]).status_code == 200
    claims, calls, writes = store.claim_calls, bedrock.calls, fake.recall_writes
    clock(monkeypatch, when)

    body = today(client).json()
    assert (body["status"], body["quiz_date"], body["carried_over"]) == ("ready", TODAY, True)
    assert [(i["id"], i["revealed"]) for i in body["items"]] == [(ids[0], True), (ids[1], False), (ids[2], False)]
    assert (store.claim_calls, bedrock.calls, fake.recall_writes) == (claims, calls, writes)

    for item_id in ids[1:]:
        reveal(client, item_id)
    assert today(client).json() == {"status": "not_open"}


def test_an_unseen_review_of_yesterday_also_continues_and_revealing_it_counts_for_yesterday(client, fake, monkeypatch):  # noqa: F811
    no_new_terms(fake)
    old_item(fake, 501, TODAY)
    today(client)
    clock(monkeypatch, kst(2026, 11, 4, 1, 0))

    assert today(client).json()["carried_over"] is True
    assert reveal(client, 501).json()["next_review_on"] == TOMORROW
    assert today(client).json() == {"status": "not_open"}
    # 다시 나올 날은 퀴즈 날짜가 아니라 고른 달력 날짜로부터 센다.
    assert rate(client, 501).json()["next_review_on"] == "2026-11-06"


def test_from_0830_yesterdays_unseen_new_items_are_gone_but_can_still_be_finished(client, fake, monkeypatch):  # noqa: F811
    item_id = today(client).json()["items"][0]["id"]
    clock(monkeypatch, kst(2026, 11, 4, 8, 30))

    assert today(client).json() == {"status": "none"}
    assert answer(client, item_id).status_code == 200
    assert rate(client, item_id).json()["next_review_on"] == "2026-11-06"


@pytest.mark.parametrize("rating,returns_on", [("review_again", 5), ("confused", 8), ("can_explain", None)])
def test_a_rated_item_returns_after_two_or_five_days_without_ai(client, fake, bedrock, monkeypatch, rating, returns_on):  # noqa: F811
    first = today(client).json()["items"][0]["id"]
    reveal(client, first)
    assert rate(client, first, rating).status_code == 200
    no_new_terms(fake)
    calls = bedrock.calls
    for day in (4, 5, 7, 8):  # 1, 2, 4, 5일 뒤
        fresh = (dict(fake.quiz_days), list(fake.quiz_day_reviews))
        clock(monkeypatch, kst(2026, 11, day, 8, 30))
        body = today(client).json()
        if returns_on is not None and day >= returns_on:
            assert [(i["id"], i["kind"]) for i in body["items"]] == [(first, "review")]
        else:
            assert body == {"status": "none"}
        fake.quiz_days, fake.quiz_day_reviews = fresh
    assert bedrock.calls == calls


# --- E40·E41 모달 ---


def test_the_prompt_is_shown_from_0830_until_the_user_chooses(client, fake, bedrock, monkeypatch):  # noqa: F811
    clock(monkeypatch, EARLY)
    assert prompt(client).json() == {"show": False, "quiz_date": YESTERDAY, "kind": None}
    clock(monkeypatch, OPEN)
    assert prompt(client).json() == {"show": True, "quiz_date": TODAY, "kind": "new"}
    assert prompt(client).json()["show"] is True  # 보기만 해서는 닫히지 않는다

    assert choose(client, "later").json() == {"quiz_date": TODAY}
    assert choose(client, "start").status_code == 200
    assert fake.quiz_days[(MEMBER, TODAY)]["prompt_choice"] == "later"
    assert prompt(client).json() == {"show": False, "quiz_date": TODAY, "kind": None}
    assert bedrock.calls == 0


def test_the_prompt_kind_is_review_when_only_reviews_are_left(client, fake):  # noqa: F811
    old_item(fake, 501, TODAY, term=3)
    fake.term_views.clear()
    assert prompt(client).json()["kind"] == "review"
    fake.quiz_item_progress[501]["next_review_on"] = TOMORROW
    assert prompt(client).json()["kind"] == "new"
    no_new_terms(fake)
    assert prompt(client).json() == {"show": False, "quiz_date": TODAY, "kind": None}


def test_opening_the_quiz_ends_the_prompt_for_the_day_even_if_making_it_failed(client, fake, store):  # noqa: F811
    store.limit = True
    today(client)
    assert prompt(client).json()["show"] is False


def test_a_quiz_opened_before_this_feature_was_deployed_ends_the_prompt(client, fake):  # noqa: F811
    fake.quiz_sets.append({"id": 9, "user_id": MEMBER, "quiz_date": TODAY, "source_date": YESTERDAY, "status": "ready", "attempt": 1, "lease": None})
    assert prompt(client).json()["show"] is False


@pytest.mark.parametrize("body", [
    {"quiz_date": TODAY}, {"quiz_date": TODAY, "choice": "no"}, {"quiz_date": YESTERDAY, "choice": "later"},
    {"quiz_date": TOMORROW, "choice": "later"}, {"quiz_date": "", "choice": "later"}, {"quiz_date": TODAY, "choice": "later", "x": 1},
])
def test_invalid_prompt_choices_are_422_and_write_nothing(client, fake, body):  # noqa: F811
    assert_error(call(client, "PUT", "/prompt", body), 422, "validation_failed")
    assert fake.quiz_days == {}


def test_a_choice_after_midnight_still_belongs_to_the_quiz_day(client, monkeypatch):
    clock(monkeypatch, kst(2026, 11, 4, 0, 1))
    assert choose(client, quiz_date=TODAY).status_code == 200


# --- E42·E12·E43 ---


def test_revealing_without_an_answer_gives_the_explanation_and_blocks_a_late_answer(client, fake, bedrock):  # noqa: F811
    item_id = today(client).json()["items"][0]["id"]
    calls = bedrock.calls

    first = reveal(client, item_id)
    assert first.json() == {
        "item_id": item_id, "correct_answer": "합성 답 1", "explanation": "합성 해설 1",
        "your_answer": None, "answered_on": None, "rating": None, "next_review_on": None,
    }
    assert reveal(client, item_id).json() == first.json()
    late = answer(client, item_id, "보고 나서 쓴 답")
    assert_error(late, 409, "conflict")
    assert late.json()["error"]["detail"] == "already_revealed" and fake.quiz_answers == {}
    item = today(client).json()["items"][0]
    assert (item["revealed"], item["answered"], item["your_answer"], item["can_request_followup"]) == (True, False, None, False)
    assert bedrock.calls == calls


def test_answering_reveals_and_the_first_answer_wins(client, fake):  # noqa: F811
    item_id = today(client).json()["items"][0]["id"]
    fake.quiz_items[0].update(usage_note="쓰이는 곳", pitfall_note="헷갈리는 점")
    body = answer(client, item_id).json()
    assert (body["usage_note"], body["pitfall_note"]) == ("쓰이는 곳", "헷갈리는 점")
    assert answer(client, item_id).status_code == 200
    assert answer(client, item_id, "다른 답").json()["error"]["detail"] == "already_answered"
    assert reveal(client, item_id).json()["your_answer"] == "내 답"
    assert today(client).json()["items"][0]["answered_on"] == TODAY


def test_rating_needs_the_explanation_first_and_can_be_changed(client, fake):  # noqa: F811
    item_id = today(client).json()["items"][0]["id"]
    early = rate(client, item_id)
    assert_error(early, 409, "conflict")
    assert early.json()["error"]["detail"] == "reveal_first"
    reveal(client, item_id)
    assert rate(client, item_id).json() == {"item_id": item_id, "rating": "review_again", "next_review_on": "2026-11-05"}
    assert rate(client, item_id).json()["next_review_on"] == "2026-11-05"
    assert rate(client, item_id, "can_explain").json() == {"item_id": item_id, "rating": "can_explain", "next_review_on": None}
    item = today(client).json()["items"][0]
    assert (item["rating"], item["next_review_on"]) == ("can_explain", None)
    assert_error(rate(client, item_id, "bad"), 422, "validation_failed")


def test_a_returned_item_must_be_seen_again_before_rating(client, fake):  # noqa: F811
    no_new_terms(fake)
    old_item(fake, 501, TODAY)
    today(client)
    assert rate(client, 501).json()["error"]["detail"] == "reveal_first"
    assert reveal(client, 501).json()["rating"] is None
    rate(client, 501, "confused")
    (item,) = today(client).json()["items"]
    assert (item["rating"], item["next_review_on"]) == ("confused", "2026-11-08")


def test_crossing_0830_with_an_unseen_review_keeps_it_in_yesterdays_quiz(client, fake, monkeypatch):  # noqa: F811
    no_new_terms(fake)
    old_item(fake, 501, TODAY)
    today(client)
    clock(monkeypatch, kst(2026, 11, 4, 8, 31))

    for _ in range(2):  # 다시 눌러도 지난번에 고른 값이 나오지 않는다
        shown = reveal(client, 501).json()
        assert (shown["rating"], shown["next_review_on"]) == (None, TOMORROW)
    assert reviews(client)[0]["skipped"] is True


def test_crossing_0830_after_seeing_a_review_can_still_be_rated_when_it_came_up_again(client, fake, monkeypatch):  # noqa: F811
    no_new_terms(fake)
    old_item(fake, 501, TODAY)
    today(client)
    reveal(client, 501)
    clock(monkeypatch, kst(2026, 11, 4, 8, 31))
    assert [i["revealed"] for i in today(client).json()["items"]] == [False]
    # 오늘 퀴즈를 연 뒤에도 넘긴 문제로 보인다.
    assert reviews(client)[0]["skipped"] is True

    assert rate(client, 501).json()["next_review_on"] == "2026-11-06"
    (item,) = today(client).json()["items"]
    assert (item["revealed"], item["rating"]) == (True, "review_again") and reviews(client)[0]["skipped"] is False


def test_sending_the_first_answer_again_for_a_returned_item_counts_as_seeing_it(client, fake):  # noqa: F811
    no_new_terms(fake)
    old_item(fake, 501, TODAY)
    fake.quiz_answers[501] = "내 답"
    today(client)
    assert answer(client, 501).status_code == 200
    assert today(client).json()["items"][0]["revealed"] is True
    assert rate(client, 501).status_code == 200


def test_rating_just_before_midnight_counts_from_that_day(client, fake, monkeypatch):  # noqa: F811
    item_id = today(client).json()["items"][0]["id"]
    reveal(client, item_id)
    clock(monkeypatch, kst(2026, 11, 3, 23, 59, 59))
    assert rate(client, item_id).json()["next_review_on"] == "2026-11-05"
    clock(monkeypatch, kst(2026, 11, 4, 0, 0))
    assert rate(client, item_id).json()["next_review_on"] == "2026-11-06"


def test_an_answer_saved_while_revealing_is_in_the_response(client, fake, monkeypatch):  # noqa: F811
    item_id = today(client).json()["items"][0]["id"]
    save = fake.reveal_quiz_item

    def answer_lands_first(user_id, target, quiz_date):
        fake.save_quiz_answer(user_id, target, "방금 쓴 답")
        return save(user_id, target, quiz_date)

    monkeypatch.setattr(fake, "reveal_quiz_item", answer_lands_first)
    assert reveal(client, item_id).json()["your_answer"] == "방금 쓴 답"


# --- E44·E45 다시 볼 문제 ---


def test_the_list_is_ordered_by_the_day_an_item_can_really_return(client, fake, bedrock):  # noqa: F811
    no_new_terms(fake)
    old_item(fake, 504, "2026-11-05")
    old_item(fake, 503, TODAY)
    old_item(fake, 502, TWO_DAYS_AGO, rating="confused")
    old_item(fake, 501, None)
    old_item(fake, 505, TODAY, user=OTHER)

    items = reviews(client)

    assert [(i["id"], i["next_review_on"]) for i in items] == [(502, TODAY), (503, TODAY), (504, "2026-11-05")]
    assert items[0] == {
        "id": 502, "question": "예전 문제 502", "term": {"id": 602, "label": "T602", "has_entry": True},
        "rating": "confused", "skipped": False, "next_review_on": TODAY,
    }
    assert "예전 답" not in json.dumps(items, ensure_ascii=False) and bedrock.calls == 0


def test_items_left_out_or_skipped_today_return_tomorrow(client, fake, monkeypatch):  # noqa: F811
    no_new_terms(fake)
    for item_id in (501, 502, 503, 504):
        old_item(fake, item_id, TODAY)
    today(client)
    reveal(client, 501)

    listed = {i["id"]: (i["skipped"], i["next_review_on"]) for i in reviews(client)}
    # 501은 보고 고르지 않음, 502·503은 오늘 아직 안 봄, 504는 하루 3개를 넘어 밀림
    assert listed == {501: (True, TOMORROW), 502: (False, TODAY), 503: (False, TODAY), 504: (False, TOMORROW)}

    clock(monkeypatch, kst(2026, 11, 4, 7, 0))
    assert {i["next_review_on"] for i in reviews(client)} == {TOMORROW}
    clock(monkeypatch, kst(2026, 11, 4, 9, 0))
    # 오늘 퀴즈를 열기 전에 목록에서 고르면 더는 넘긴 문제가 아니다.
    rate(client, 501)
    assert {i["id"]: i["skipped"] for i in reviews(client)}[501] is False


def test_previewing_from_the_list_keeps_the_date_and_the_rating(client, fake):  # noqa: F811
    old_item(fake, 501, "2026-11-05", rating="confused")
    shown = reveal(client, 501).json()
    assert (shown["rating"], shown["next_review_on"]) == ("confused", "2026-11-05")
    assert reviews(client)[0]["skipped"] is False


@pytest.mark.parametrize("opened,expected", [(False, TODAY), (True, TOMORROW)])
def test_previewing_an_overdue_item_gives_the_same_date_as_the_list(client, fake, opened, expected):  # noqa: F811
    old_item(fake, 501, YESTERDAY)
    if opened:
        fake._day(MEMBER, TODAY)["opened_at"] = fake.timestamp()
    assert reveal(client, 501).json()["next_review_on"] == expected == reviews(client)[0]["next_review_on"]


def test_removing_keeps_the_first_answer_and_drops_an_unseen_item_from_today(client, fake):  # noqa: F811
    no_new_terms(fake)
    for item_id in (501, 502):
        old_item(fake, item_id, TODAY)
        fake.quiz_answers[item_id] = "처음 쓴 답"
    today(client)
    reveal(client, 502)

    for _ in range(2):
        assert remove(client, 501).json() == {"item_id": 501}
    rate(client, 502, "confused")
    remove(client, 502)

    assert reviews(client) == [] and fake.quiz_answers == {501: "처음 쓴 답", 502: "처음 쓴 답"}
    # 이미 본 문제는 오늘 퀴즈에 남는다.
    assert [(i["id"], i["rating"], i["next_review_on"]) for i in today(client).json()["items"]] == [(502, None, None)]
    assert reveal(client, 502).json()["rating"] is None


# --- 권한·제한 (AC-4) ---

ITEM_CALLS = [reveal, rate, answer, remove]


@pytest.mark.parametrize("send", ITEM_CALLS, ids=lambda f: f.__name__)
def test_other_users_items_look_missing_and_change_nothing(client, fake, send):  # noqa: F811
    old_item(fake, 501, TODAY)
    before = json.dumps([fake.quiz_item_progress, fake.quiz_answers, fake.quiz_day_reviews])
    strip = lambda r: {k: v for k, v in r.json()["error"].items() if k != "request_id"}  # noqa: E731
    foreign, missing = send(client, 501, token="other-token"), send(client, 999, token="other-token")
    assert_error(foreign, 404, "not_found")
    assert foreign.status_code == missing.status_code and strip(foreign) == strip(missing)
    assert json.dumps([fake.quiz_item_progress, fake.quiz_answers, fake.quiz_day_reviews]) == before
    assert reviews(client, token="other-token") == []


@pytest.mark.parametrize("item_id", ["abc", "0", "9223372036854775808"])
@pytest.mark.parametrize("send", ITEM_CALLS, ids=lambda f: f.__name__)
def test_malformed_ids_are_404(client, send, item_id):
    assert_error(send(client, item_id), 404, "not_found")


@pytest.mark.parametrize("send", [
    prompt, choose, lambda c, **kw: call(c, "GET", "/reviews", **kw), *(lambda c, f=f, **kw: f(c, 1, **kw) for f in ITEM_CALLS),
])
def test_visitors_are_401_and_writes_need_an_allowed_origin(client, fake, send):  # noqa: F811
    assert_error(send(client, token=None), 401, "login_required")
    response = send(client, headers=cookie("member-token"))
    if response.request.method != "GET":
        assert_error(response, 403, "origin_not_allowed")
    assert fake.recall_writes == 0


def test_reads_and_writes_have_separate_limits(client, fake):  # noqa: F811
    for _ in range(WRITE.limit):
        assert choose(client).status_code == 200
    assert_error(choose(client), 429, "rate_limited")
    for _ in range(QUIZ_READ.limit):
        assert prompt(client).status_code == 200
    assert_error(call(client, "GET", "/reviews"), 429, "rate_limited")


def test_a_database_outage_is_503(client, fake):  # noqa: F811
    fake.down = True
    for response in (prompt(client), choose(client), reveal(client, 1), rate(client, 1), remove(client, 1)):
        assert_error(response, 503, "service_unavailable")

"""오늘의 퀴즈 떠올려 보기의 표와 함수 SQL 시험 (MEG-423 AC-2, AC-3, AC-4).

전용·네트워크 격리 일회용 PostgreSQL 컨테이너에서만 돈다. AI 원장 시험과 같은 컨테이너 변수(AI_LEDGER_TEST_CONTAINER)를 쓴다.
앱이 하는 일은 모두 앱 역할(service_role, Aurora에서는 cs_api_test)로 부른다.
"""

import os
from concurrent.futures import ThreadPoolExecutor

import pytest

import schema_support
from test_quiz_sql import claimed_set, item, new_terms, new_user, sql, sql_error, store

CONTAINER = os.environ.get("AI_LEDGER_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")

D1, D2, D3, D4, D5 = (f"2027-01-0{n}" for n in range(1, 6))


@pytest.fixture(scope="module")
def database():
    with schema_support.seeded_database(CONTAINER, "meg423") as name:
        yield name


@pytest.fixture
def user(database):
    return new_user(database)


def app(database, query):
    return sql(database, f"set role service_role; {query}")


def new_items(database, user, count, day=D1):
    rows = sql(database, f"""with s as (insert into public.quiz_sets (user_id, quiz_date, source_date, status)
        values ('{user}', '{day}', date '{day}' - 1, 'ready') returning id)
      insert into public.quiz_items (set_id, question, answer, explanation, difficulty)
      select s.id, '문제', '답', '해설', '중' from s, generate_series(1, {count}) returning id;""")
    return [int(row) for row in rows.split()]


def open_day(database, user, day):
    app(database, f"select public.quiz_open_day('{user}', '{day}');")


def shown(database, user, day):
    rows = sql(database, f"select item_id from public.quiz_day_reviews where user_id = '{user}' and quiz_date = '{day}' order by position;")
    return [int(row) for row in rows.split()]


def reveal(database, user, item_id, day=D1):
    return app(database, f"select public.quiz_reveal_item('{user}', {item_id}, '{day}');")


def answer(database, user, item_id, text="내 답"):
    return app(database, f"select public.quiz_answer_item('{user}', {item_id}, '{text}');")


def rate(database, user, item_id, rating, day=D1, today=None):
    return app(database, f"select * from public.quiz_rate_item('{user}', {item_id}, '{rating}', '{today or day}', '{day}');")


def remove(database, user, item_id, day=D1):
    return app(database, f"select public.quiz_remove_review('{user}', {item_id}, '{day}');")


def progress(database, item_id, columns):
    return sql(database, f"select {columns} from public.quiz_item_progress where item_id = {item_id};")


# --- 설명 보기와 답 제출 ---


def test_the_first_reveal_time_is_kept(database, user):
    target = new_items(database, user, 1)[0]
    assert reveal(database, user, target) == "revealed"
    first = progress(database, target, "revealed_at")
    assert reveal(database, user, target) == "revealed"
    assert progress(database, target, "revealed_at") == first


def test_answering_also_reveals_and_only_the_same_answer_is_accepted_again(database, user):
    target = new_items(database, user, 1)[0]
    assert [answer(database, user, target), answer(database, user, target), answer(database, user, target, "다른 답")] \
        == ["stored", "same", "already_answered"]
    assert progress(database, target, "count(*)") == "1"


def test_an_answer_after_the_reveal_is_not_stored(database, user):
    target = new_items(database, user, 1)[0]
    reveal(database, user, target)
    assert answer(database, user, target) == "already_revealed"
    assert sql(database, f"select count(*) from public.quiz_answers where item_id = {target};") == "0"


def test_answer_and_reveal_at_the_same_time_agree_on_one_outcome(database, user):
    items = new_items(database, user, 8)
    with ThreadPoolExecutor(8) as pool:
        answers = {i: pool.submit(answer, database, user, i) for i in items}
        reveals = [pool.submit(reveal, database, user, i) for i in items]
        assert {r.result() for r in reveals} == {"revealed"}
    for target, outcome in answers.items():
        stored = sql(database, f"select count(*) from public.quiz_answers where item_id = {target};")
        assert (outcome.result(), stored) in {("stored", "1"), ("already_revealed", "0")}
        assert progress(database, target, "count(*)") == "1"


# --- 고르기 ---


def test_rating_needs_a_reveal_and_sets_the_next_date(database, user):
    target = new_items(database, user, 1)[0]
    assert rate(database, user, target, "confused") == "reveal_first|"
    reveal(database, user, target)
    assert rate(database, user, target, "review_again") == f"rated|{D3}"
    assert rate(database, user, target, "confused") == "rated|2027-01-06"
    assert rate(database, user, target, "can_explain") == "rated|"
    assert progress(database, target, "rating || ':' || (next_review_on is null)") == "can_explain:true"


def test_the_next_date_counts_from_the_calendar_day_after_midnight(database, user):
    target = new_items(database, user, 1)[0]
    reveal(database, user, target)
    # 0시가 지나 어제의 퀴즈를 이어 푸는 경우다. 퀴즈 날짜는 1일, 달력 날짜는 2일이다.
    assert rate(database, user, target, "review_again", day=D1, today=D2) == f"rated|{D4}"


def test_an_item_answered_before_this_feature_can_be_rated(database, user):
    target = new_items(database, user, 1)[0]
    sql(database, f"insert into public.quiz_answers (item_id, user_answer) values ({target}, '예전 답');")
    assert rate(database, user, target, "confused") == "rated|2027-01-06"


@pytest.mark.parametrize("rating", ["good", ""])
def test_an_unknown_rating_is_rejected(database, user, rating):
    target = new_items(database, user, 1)[0]
    assert "invalid quiz rating arguments" in sql_error(
        database, f"set role service_role; select * from public.quiz_rate_item('{user}', {target}, '{rating}', '{D1}', '{D1}');")


# --- 다시 볼 문제 ---


def test_due_items_are_chosen_once_even_when_opened_at_the_same_time(database, user):
    items = new_items(database, user, 4)
    for target in items:
        reveal(database, user, target)
        rate(database, user, target, "review_again")
    open_day(database, user, D2)
    assert shown(database, user, D2) == []
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda _: open_day(database, user, D3), range(8)))
    assert shown(database, user, D3) == items[:3]


def test_items_passed_without_a_rating_go_behind_the_ones_never_shown(database, user):
    items = new_items(database, user, 4)
    for target in items:
        reveal(database, user, target)
        rate(database, user, target, "review_again")
    open_day(database, user, D3)
    open_day(database, user, D4)
    assert shown(database, user, D4) == [items[3], items[0], items[1]]


def test_a_returned_item_needs_a_reveal_again_that_day(database, user):
    target = new_items(database, user, 1)[0]
    reveal(database, user, target)
    rate(database, user, target, "review_again")
    open_day(database, user, D3)
    assert rate(database, user, target, "confused", day=D3) == "reveal_first|"
    reveal(database, user, target, D3)
    assert progress(database, target, "next_review_on") == D3  # 보기만 하면 날짜는 그대로다.
    assert rate(database, user, target, "confused", day=D3) == "rated|2027-01-08"
    assert sql(database, f"select rating from public.quiz_day_reviews where item_id = {target};") == "confused"


def test_removing_clears_the_date_and_only_an_unseen_item_of_today(database, user):
    seen, unseen = new_items(database, user, 2)
    answer(database, user, seen)
    reveal(database, user, unseen)
    for target in (seen, unseen):
        rate(database, user, target, "review_again")
    open_day(database, user, D3)
    reveal(database, user, seen, D3)
    for target in (seen, unseen, unseen):  # 이미 뺀 문제를 다시 빼도 오류가 아니다.
        assert remove(database, user, target, D3) == "removed"
    assert shown(database, user, D3) == [seen]
    assert progress(database, unseen, "(revealed_at is not null) || ':' || (rating is null) || ':' || (next_review_on is null)") == "true:true:true"
    assert sql(database, f"select user_answer from public.quiz_answers where item_id = {seen};") == "내 답"
    open_day(database, user, D5)
    assert shown(database, user, D5) == []


# --- 주인, 삭제, 권한 ---


def test_another_users_item_is_not_found_and_unchanged(database, user):
    other = new_user(database)
    target = new_items(database, user, 1)[0]
    assert [reveal(database, other, target), answer(database, other, target), remove(database, other, target),
            rate(database, other, target, "confused")] == ["not_found", "not_found", "not_found", "not_found|"]
    assert progress(database, target, "count(*)") == "0"


def test_rows_follow_the_account(database, user):
    target = new_items(database, user, 1)[0]
    reveal(database, user, target)
    rate(database, user, target, "review_again")
    open_day(database, user, D3)
    sql(database, f"delete from public.profiles where user_id = '{user}';")
    for table in ("quiz_item_progress", "quiz_days", "quiz_day_reviews"):
        assert sql(database, f"select count(*) from public.{table} where user_id = '{user}';") == "0"


def test_the_app_role_has_only_the_needed_privileges(database):
    grants = sql(database, "select table_name || ':' || string_agg(privilege_type, ',' order by privilege_type) "
                           "from information_schema.role_table_grants where grantee = 'service_role' "
                           "and table_name in ('quiz_item_progress', 'quiz_days', 'quiz_day_reviews') group by table_name order by table_name;")
    assert grants.split() == ["quiz_day_reviews:DELETE,INSERT,SELECT,UPDATE", "quiz_days:INSERT,SELECT,UPDATE",
                              "quiz_item_progress:INSERT,SELECT,UPDATE"]


@schema_support.supabase_only(reason="Aurora에는 브라우저용 역할이 없다")
@pytest.mark.parametrize("role", ["anon", "authenticated"])
def test_browser_roles_have_no_access(database, role):
    for table in ("quiz_item_progress", "quiz_days", "quiz_day_reviews"):
        assert "permission denied" in sql_error(database, f"set role {role}; select 1 from public.{table};")
    assert "permission denied" in sql_error(database, f"set role {role}; select public.quiz_open_day(gen_random_uuid(), '{D1}');")


# --- 설명의 나머지 두 항목 ---


def test_the_two_notes_are_optional_when_storing_items(database, user):
    terms = new_terms(database, 3)
    set_id = claimed_set(database, user)
    items = [item(terms[0], 1),  # 지금 배포된 코드가 보내는 모양
             {**item(terms[1], 2), "usage_note": "쓰이는 곳", "pitfall_note": None},
             {**item(terms[2], 3), "usage_note": "  ", "pitfall_note": "헷갈리기 쉬운 점"}]
    assert store(database, set_id, 1, items) == "stored"
    assert sql(database, "select string_agg(coalesce(usage_note, '-') || ':' || coalesce(pitfall_note, '-'), '|' order by id) "
                         f"from public.quiz_items where set_id = {set_id};") == "-:-|쓰이는 곳:-|-:헷갈리기 쉬운 점"

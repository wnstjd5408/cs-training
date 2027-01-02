"""CS Agent 웹 검색의 저장, 횟수 한도, 30일 정리 SQL 시험 (MEG-388 AC-2~AC-4).

전용·네트워크 격리 일회용 PostgreSQL 컨테이너에서만 돈다. AI 원장 시험과 같은 컨테이너 변수(AI_LEDGER_TEST_CONTAINER)를 쓴다.
앱이 하는 일은 모두 앱 역할(service_role, Aurora에서는 cs_api_test)로 부른다.
"""

import hashlib
import json
import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

import schema_support
from test_agent_sql import claim, last, new_conversation, new_user, sql, sql_error, turn

CONTAINER = os.environ.get("AI_LEDGER_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")

DAILY, MONTHLY = 10, 3000  # 결정 D23, D24
KST_TODAY = "(now() at time zone 'Asia/Seoul')::date"
URL = "https://docs.aws.amazon.com/elasticloadbalancing/" + "a" * 300  # source_id(200자)에는 들어가지 않는 길이
NOTE = {"ref": 1, "source_kind": "note", "source_id": "12", "cited_revision": "3", "title": "노트", "section": "s",
        "excerpt": "앞부분", "paragraph_snapshot": "노트 원문"}
WEB = {"ref": 2, "source_kind": "web", "source_id": "web:" + hashlib.sha256(URL.encode()).hexdigest(),
       "cited_revision": "2026-12-30T08:00:00Z", "title": "What is an ALB?", "excerpt": "웹 발췌", "url": URL}


@pytest.fixture(scope="module")
def database():
    with schema_support.seeded_database(CONTAINER, "meg388") as name:
        yield name


@pytest.fixture
def clean(database):
    sql(database, "delete from public.ai_conversations; delete from public.ai_web_searches;")
    return database


def app(database, query):
    return last(sql(database, f"set role service_role; {query}"))


def app_error(database, query):
    return sql_error(database, f"set role service_role; {query}")


def running_turn(database, user):
    """대화마다 진행 중인 턴은 하나라 대화도 새로 만든다."""
    return claim(database, user, new_conversation(database, user))[1]


def running_turns(database, user, count):
    """진행 중인 턴을 대화 하나에 하나씩 한 번에 만든다."""
    return sql(database, f"""with c as (insert into public.ai_conversations (user_id, origin)
        select '{user}', 'none' from generate_series(1, {count}) returning id)
      insert into public.ai_turns (conversation_id, user_id, seq, idempotency_key, question_kind, question_text, lease_expires_at)
        select id, '{user}', 1, gen_random_uuid(), 'free', 'q', now() + interval '2 minutes' from c returning id;""").splitlines()


def reserve(database, user, turn_id, *, daily=DAILY, monthly=MONTHLY):
    return app(database, f"select public.ai_web_reserve('{user}', '{turn_id}', {daily}, {monthly}, 0.007);")


def fill(database, count, *, user="null", date=KST_TODAY):
    sql(database, "insert into public.ai_web_searches (turn_id, user_id, kst_date, cost_usd) "
                  f"select gen_random_uuid(), {user}, {date}, 0.007 from generate_series(1, {count});")


def searches(database, where="true"):
    return int(sql(database, f"select count(*) from public.ai_web_searches where {where};"))


def finish_call(user, turn_id, sources, extra=""):
    payload = json.dumps(sources, ensure_ascii=False)
    return (f"select public.agent_finish_turn(p_user_id => '{user}', p_turn_id => '{turn_id}', p_status => 'completed', "
            f"p_result => '{{\"state\": \"answered\"}}', p_sources => $s${payload}$s${extra});")


def web_state(database, turn_id):
    return turn(database, turn_id, "status, web_requested, coalesce(web_status, '-'), coalesce(web_reason, '-')")


# --- AC-2: 예전 인자와 새 인자로 모두 저장된다 ---


def test_finish_with_the_old_arguments_still_saves(clean):
    a = new_user(clean)
    by_name, by_position = running_turn(clean, a), running_turn(clean, a)
    assert app(clean, finish_call(a, by_name, [NOTE])) == "t"
    assert app(clean, f"select public.agent_finish_turn('{a}', '{by_position}', 'completed', null, '{{}}', '[]', null, 0, "
                      "'model', 'agent-v5', 'note-keyword-v1');") == "t"
    for turn_id in (by_name, by_position):
        assert web_state(clean, turn_id) == "completed|f|-|-"
    assert sql(clean, "select source_kind, paragraph_snapshot, url is null from public.ai_turn_sources;") == "note|노트 원문|t"
    # 같은 이름의 함수가 둘이면 어느 쪽을 부를지 정할 수 없다.
    assert sql(clean, "select count(*) from pg_proc where proname = 'agent_finish_turn';") == "1"


def test_finish_with_the_new_arguments_saves_web_sources_and_status(clean):
    a = new_user(clean)
    first = running_turn(clean, a)
    assert app(clean, finish_call(a, first, [NOTE, WEB], ", p_web_status => 'cited'")) == "t"
    assert web_state(clean, first) == "completed|t|cited|-"
    assert sql(clean, "select ref, source_kind, excerpt, coalesce(paragraph_snapshot, '-'), coalesce(url, '-'), cited_revision "
                      "from public.ai_turn_sources order by ref;").splitlines() == [
        "1|note|앞부분|노트 원문|-|3", f"2|web|웹 발췌|-|{URL}|2026-12-30T08:00:00Z"]


@pytest.mark.parametrize(("status", "reason"), [
    ("not_found", None), ("failed", None), *(("skipped", reason) for reason in
                                           ("unavailable", "preset", "too_long", "empty_query", "daily_limit", "monthly_limit"))])
def test_finish_saves_every_web_status_and_reason(clean, status, reason):
    a = new_user(clean)
    first = running_turn(clean, a)
    extra = f", p_web_status => '{status}'" + (f", p_web_reason => '{reason}'" if reason else "")
    assert app(clean, finish_call(a, first, [NOTE], extra)) == "t"
    assert web_state(clean, first) == f"completed|t|{status}|{reason or '-'}"


def test_finish_keeps_the_web_state_the_app_wrote_earlier(clean):
    """앱은 선점한 뒤 web_requested를, 건너뛰면 이유까지 바로 적을 수 있다. 중단해도 그 값이 남는다."""
    a = new_user(clean)
    first, second = running_turn(clean, a), running_turn(clean, a)
    app(clean, f"update public.ai_turns set web_requested = true where id = '{first}';")
    app(clean, "update public.ai_turns set web_requested = true, web_status = 'skipped', web_reason = 'too_long' "
               f"where id = '{second}';")
    for turn_id in (first, second):
        assert app(clean, f"select public.agent_finish_turn('{a}', '{turn_id}', 'cancelled');") == "t"
    assert web_state(clean, first) == "cancelled|t|-|-"
    assert web_state(clean, second) == "cancelled|t|skipped|too_long"


def test_a_turn_stopped_without_the_request_mark_stays_unrequested(clean):
    """앱이 web_requested를 적지 못한 턴이 먼저 중단되면, 늦은 저장은 아무것도 바꾸지 않는다(MEG-389)."""
    a = new_user(clean)
    first = running_turn(clean, a)
    assert app(clean, f"select public.agent_finish_turn('{a}', '{first}', 'cancelled');") == "t"
    assert app(clean, finish_call(a, first, [NOTE, WEB], ", p_web_status => 'cited'")) == "f"
    assert web_state(clean, first) == "cancelled|f|-|-"


@pytest.mark.parametrize("change", [
    {"url": None}, {"excerpt": None}, {"excerpt": ""}, {"paragraph_snapshot": "발췌를 두 곳에 저장"},
    {"source_kind": "note"}, {"source_kind": "note", "url": None}, {"source_kind": "other"},
])
def test_finish_rejects_malformed_sources_before_changing_the_turn(clean, change):
    a = new_user(clean)
    first = running_turn(clean, a)
    call = finish_call(a, first, [{**WEB, **change}], ", p_web_status => 'cited'")
    assert "invalid agent finish arguments" in app_error(clean, call)
    assert web_state(clean, first) == "running|f|-|-"


@pytest.mark.parametrize("change", [
    {"url": "http://docs.aws.amazon.com/"}, {"url": "javascript:alert(1)"}, {"source_id": URL[:200]}, {"source_id": "web:abc"},
    {"excerpt": "가" * 1501},
])
def test_table_rejects_web_sources_outside_the_spec(clean, change):
    a = new_user(clean)
    first = running_turn(clean, a)
    call = finish_call(a, first, [{**WEB, **change}], ", p_web_status => 'cited'")
    assert "ai_turn_sources_web_check" in app_error(clean, call)
    assert web_state(clean, first) == "running|f|-|-"


def test_web_status_and_reason_must_agree(clean):
    a = new_user(clean)
    first = running_turn(clean, a)
    for extra in ("p_web_status => 'skipped'", "p_web_status => 'cited', p_web_reason => 'preset'", "p_web_reason => 'preset'"):
        assert "invalid agent finish arguments" in app_error(clean, finish_call(a, first, [], f", {extra}"))
    assert "ai_turns_web_status_check" in app_error(clean, finish_call(a, first, [], ", p_web_status => 'searching'"))
    assert "ai_turns_web_reason_check" in app_error(
        clean, finish_call(a, first, [], ", p_web_status => 'skipped', p_web_reason => 'other'"))
    for change in ("web_status = 'cited'", "web_requested = true, web_status = 'skipped'", "web_requested = true, web_reason = 'preset'"):
        assert "ai_turns_web_check" in app_error(clean, f"update public.ai_turns set {change} where id = '{first}';")


# --- AC-3: 하루 10회와 월 3,000회 ---


def test_reservation_is_recorded_once_per_turn(clean):
    a = new_user(clean)
    first = running_turn(clean, a)
    assert reserve(clean, a, first) == "reserved"
    assert reserve(clean, a, first) == "exists"
    assert sql(clean, f"select turn_id, user_id, kst_date = {KST_TODAY}, status, cost_usd, finished_at is null "
                      "from public.ai_web_searches;") == f"{first}|{a}|t|reserved|0.007000|t"
    # 이미 예약한 턴은 한도에 닿아도, 끝난 뒤에도 exists다. 다시 보내지 않는다.
    assert app(clean, f"select public.agent_finish_turn('{a}', '{first}', 'cancelled');") == "t"
    assert reserve(clean, a, first, daily=1) == "exists"


def test_only_the_users_own_running_turn_can_reserve(clean):
    a, b = new_user(clean), new_user(clean)
    stopped, mine = running_turn(clean, a), running_turn(clean, a)
    assert app(clean, f"select public.agent_finish_turn('{a}', '{stopped}', 'cancelled');") == "t"
    assert reserve(clean, a, stopped) == "not_running"
    assert reserve(clean, b, mine) == "not_running"
    assert reserve(clean, a, uuid.uuid4()) == "not_running"
    assert searches(clean) == 0


def test_every_status_counts_toward_the_daily_limit(clean):
    a, b = new_user(clean), new_user(clean)
    turns = running_turns(clean, a, DAILY + 1)
    for turn_id in turns[:DAILY]:
        assert reserve(clean, a, turn_id) == "reserved"
    # 빈 결과와 실패도 1회다. 나머지는 서버가 멈춘 것처럼 reserved로 남긴다.
    for turn_id, status in zip(turns, ("ok", "empty", "failed")):
        app(clean, f"update public.ai_web_searches set status = '{status}', result_count = 0, kept_count = 0, finished_at = now() "
                   f"where turn_id = '{turn_id}' and status = 'reserved';")
    assert reserve(clean, a, turns[DAILY]) == "daily_limit"
    assert searches(clean) == DAILY
    assert reserve(clean, b, running_turn(clean, b)) == "reserved"


def test_days_and_months_follow_seoul_time(clean):
    a = new_user(clean)
    month_start = f"date_trunc('month', {KST_TODAY})::date"
    fill(clean, DAILY, user=f"'{a}'", date=f"{KST_TODAY} - 1")
    fill(clean, MONTHLY, date=f"{month_start} - 1")
    fill(clean, MONTHLY, date=f"({month_start} + interval '1 month')::date")
    assert reserve(clean, a, running_turn(clean, a)) == "reserved"
    assert searches(clean, f"user_id = '{a}' and kst_date = {KST_TODAY}") == 1
    # 한국 시각 09시부터 24시까지는 UTC와 날짜가 같아 위 확인만으로는 시간대가 틀려도 통과한다.
    source = sql(clean, "select pg_get_functiondef('public.ai_web_reserve'::regproc);")
    assert "clock_timestamp() at time zone 'Asia/Seoul'" in source


def test_month_counts_every_day_of_the_month(clean):
    a = new_user(clean)
    month_start = f"date_trunc('month', {KST_TODAY})::date"
    fill(clean, MONTHLY - 2, date=month_start)
    fill(clean, 1, date=f"({month_start} + interval '1 month')::date - 1")
    turns = running_turns(clean, a, 2)
    assert reserve(clean, a, turns[0]) == "reserved"
    assert reserve(clean, a, turns[1]) == "monthly_limit"


def concurrently(database, pairs):
    """예약한 트랜잭션을 1초 열어 둔 채 겹치게 부른다. 잠금이 없으면 서로 커밋 전의 예약을 보지 못해 한도를 넘는다."""
    def call(pair):
        user, turn_id = pair
        return app(database, f"begin; select public.ai_web_reserve('{user}', '{turn_id}', {DAILY}, {MONTHLY}, 0.007); "
                             "do $$ begin perform pg_sleep(1); end $$; commit;")

    with ThreadPoolExecutor(max_workers=len(pairs)) as pool:
        return sorted(pool.map(call, pairs))


def test_concurrent_reservations_never_exceed_the_daily_limit(clean):
    a = new_user(clean)
    fill(clean, DAILY - 2, user=f"'{a}'")
    outcomes = concurrently(clean, [(a, turn_id) for turn_id in running_turns(clean, a, 6)])
    assert outcomes == ["daily_limit"] * 4 + ["reserved"] * 2
    assert searches(clean, f"user_id = '{a}'") == DAILY


def test_concurrent_reservations_never_exceed_the_monthly_limit(clean):
    fill(clean, MONTHLY - 2)
    users = [new_user(clean) for _ in range(6)]
    outcomes = concurrently(clean, [(user, running_turn(clean, user)) for user in users])
    assert outcomes == ["monthly_limit"] * 4 + ["reserved"] * 2
    assert searches(clean) == MONTHLY


def test_concurrent_reservations_of_one_turn_leave_one_row(clean):
    a = new_user(clean)
    first = running_turn(clean, a)
    assert concurrently(clean, [(a, first)] * 4) == ["exists"] * 3 + ["reserved"]
    assert searches(clean) == 1


def test_deleting_the_conversation_or_the_user_keeps_the_monthly_count(clean):
    a, b = new_user(clean), new_user(clean)
    turns = running_turns(clean, a, 2)
    for turn_id in turns:
        assert reserve(clean, a, turn_id) == "reserved"
    app(clean, f"delete from public.ai_conversations where user_id = '{a}';")
    assert sql(clean, "select count(*) from public.ai_turns;") == "0"
    assert searches(clean, f"user_id = '{a}'") == 2
    app(clean, f"delete from public.profiles where user_id = '{a}';")
    assert searches(clean, "user_id is null") == 2
    assert reserve(clean, b, running_turn(clean, b), monthly=2) == "monthly_limit"


def test_invalid_reservation_arguments_are_rejected(clean):
    a = new_user(clean)
    first = running_turn(clean, a)
    for args in (f"null, '{first}', 10, 3000, 0.007", f"'{a}', null, 10, 3000, 0.007", f"'{a}', '{first}', 0, 3000, 0.007",
                 f"'{a}', '{first}', 10, null, 0.007", f"'{a}', '{first}', 10, 3000, -1"):
        assert "invalid web reservation arguments" in app_error(clean, f"select public.ai_web_reserve({args});")


def test_search_rows_stay_consistent_and_cannot_be_deleted_by_the_app(clean):
    a = new_user(clean)
    first = running_turn(clean, a)
    assert reserve(clean, a, first) == "reserved"
    for change in ("status = 'ok'", "finished_at = now()", "kept_count = 1", "result_count = 1, kept_count = 2",
                   "status = 'other', finished_at = now()"):
        assert "check constraint" in app_error(clean, f"update public.ai_web_searches set {change};")
    # 앱이 지우면 월 횟수가 줄어든다.
    assert "permission denied" in app_error(clean, "delete from public.ai_web_searches;")


# --- AC-4: 30일이 지난 웹 발췌만 비운다 ---


def test_purge_clears_only_web_excerpts_older_than_thirty_days(clean):
    a = new_user(clean)
    conversation = new_conversation(clean, a)
    turns = []
    for _ in range(2):
        turns.append(claim(clean, a, conversation)[1])
        assert app(clean, finish_call(a, turns[-1], [NOTE, WEB], ", p_web_status => 'cited'")) == "t"
    old, recent = turns
    sql(clean, f"update public.ai_turns set finished_at = now() - interval '30 days 1 minute' where id = '{old}';"
               f"update public.ai_turns set finished_at = now() - interval '29 days 23 hours' where id = '{recent}';")
    rows = ("select source_kind, title, coalesce(excerpt, '-'), coalesce(paragraph_snapshot, '-'), coalesce(url, '-') "
            "from public.ai_turn_sources where turn_id = '{}' order by ref;")
    before = sql(clean, rows.format(old)).splitlines()

    # 돌려주는 값은 지운 대화 수다. 발췌만 비운 날은 0이다.
    assert app(clean, "select public.agent_purge_expired();") == "0"
    assert sql(clean, rows.format(old)).splitlines() == [before[0], f"web|{WEB['title']}|-|-|{URL}"]
    assert sql(clean, rows.format(recent)).splitlines() == before
    assert web_state(clean, old) == "completed|t|cited|-"

    # 다시 돌려도 같고, 7일 지난 대화는 지금처럼 지운 수로 돌려준다.
    sql(clean, f"update public.ai_conversations set last_active_at = now() - interval '8 days' where id = '{conversation}';")
    assert app(clean, "select public.agent_purge_expired();") == "1"


# --- 권한 ---


def test_other_roles_cannot_use_the_new_table_and_function(clean):
    a = new_user(clean)
    for role in ("anon", "authenticated"):
        for call in ("select * from public.ai_web_searches;",
                     f"select public.ai_web_reserve('{a}', '{uuid.uuid4()}', 10, 3000, 0.007);",
                     f"select public.agent_finish_turn('{a}', '{uuid.uuid4()}', 'cancelled', p_web_status => 'failed');"):
            assert "permission denied" in sql_error(clean, f"set role {role}; {call}"), (role, call)
    assert sql(clean, "select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants "
                      "where table_name = 'ai_web_searches' and grantee = 'service_role';") == "INSERT,SELECT,UPDATE"

"""최근 본 노트의 저장 SQL 시험 (MEG-415 AC-1~AC-5).

전용·네트워크 격리 일회용 PostgreSQL 컨테이너에서만 돈다. AI 원장 시험과 같은 컨테이너 변수(AI_LEDGER_TEST_CONTAINER)를 쓴다.
앱이 하는 일은 모두 앱 역할(service_role, Aurora에서는 cs_api_test)로 부른다.
"""

import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

import schema_support
from test_agent_sql import last, new_user, sql, sql_error

CONTAINER = os.environ.get("AI_LEDGER_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")

KEEP = 20  # PRD AC-3
CHANGED = 415  # 노트를 바꿨고 아직 커밋하지 않았다는 표시(advisory 잠금 번호)


@pytest.fixture(scope="module")
def database():
    with schema_support.seeded_database(CONTAINER, "meg415") as name:
        yield name


@pytest.fixture
def clean(database):
    sql(database, "delete from public.note_views; delete from public.notes;")
    return database


def app(database, query):
    return last(sql(database, f"set role service_role; {query}"))


def new_notes(database, count, *, published=True):
    return [int(value) for value in sql(
        database, f"insert into public.notes (title, body_markdown, is_published) select 'n' || n, 'body', {published} "
                  f"from generate_series(1, {count}) n returning id;").splitlines()]


def call(user, note, keep=KEEP):
    return f"select public.note_view_record('{user}', {note}, {keep});"


def record(database, user, note, keep=KEEP):
    return app(database, call(user, note, keep))


def viewed(database, user):
    """앱이 목록을 읽는 순서로 준다."""
    return [int(value) for value in sql(
        database, f"select note_id from public.note_views where user_id = '{user}' order by viewed_at desc, note_id desc;").splitlines()]


# --- AC-1: 같은 노트는 한 행, 최근 20개 ---


def test_the_21st_note_removes_only_the_oldest_record(clean):
    user, other = new_user(clean), new_user(clean)
    notes = new_notes(clean, KEEP + 1)
    record(clean, other, notes[0])
    for note in notes[:KEEP]:
        assert record(clean, user, note) == "t"
    assert viewed(clean, user) == notes[:KEEP][::-1]

    assert record(clean, user, notes[KEEP]) == "t"
    assert viewed(clean, user) == notes[1:][::-1]
    assert viewed(clean, other) == [notes[0]]  # 다른 사용자의 기록은 그대로다


def test_viewing_again_moves_the_note_to_the_top_without_a_second_row(clean):
    user = new_user(clean)
    a, b = new_notes(clean, 2)
    for note in (a, b, a):
        record(clean, user, note)
    assert viewed(clean, user) == [a, b]


def test_viewing_a_kept_note_again_at_the_limit_removes_nothing(clean):
    user = new_user(clean)
    a, b, c = new_notes(clean, 3)
    for note in (a, b, c, a):
        record(clean, user, note, keep=3)
    assert viewed(clean, user) == [a, c, b]


def test_invalid_arguments_are_rejected(clean):
    user, note = new_user(clean), new_notes(clean, 1)[0]
    for arguments in (f"null, {note}, 20", f"'{user}', null, 20", f"'{user}', {note}, null", f"'{user}', {note}, 0"):
        assert "invalid note view arguments" in sql_error(clean, f"set role service_role; select public.note_view_record({arguments});")
    assert viewed(clean, user) == []


# --- AC-2: 동시에 기록해도 20개 ---


def test_concurrent_records_never_exceed_the_limit(clean):
    user = new_user(clean)
    notes = new_notes(clean, 40)

    def run(worker):
        # 연결마다 순서를 다르게 한다. 문장마다 트랜잭션이 따로라 서로 끼어든다.
        order = notes[worker * 5:] + notes[:worker * 5]
        return sql(clean, "set role service_role; " + "\n".join(call(user, note) for note in order)).splitlines()

    with ThreadPoolExecutor(8) as pool:
        results = list(pool.map(run, range(8)))
    assert [set(result) for result in results] == [{"t"}] * 8
    assert len(viewed(clean, user)) == KEEP


def test_records_of_one_user_wait_for_each_other(clean):
    """위 시험은 끝난 뒤의 개수만 본다. 여기서는 같은 사용자의 기록이 앞선 기록의 커밋을 실제로 기다리는지 본다."""
    user = new_user(clean)
    notes = new_notes(clean, KEEP + 2)
    for note in notes[:KEEP]:
        record(clean, user, note)
    hold = f"""begin; {call(user, notes[KEEP])} select pg_advisory_xact_lock({CHANGED});
      do $$ begin
        for i in 1..600 loop
          if exists (select 1 from pg_locks where locktype = 'advisory' and not granted) then return; end if;
          perform pg_sleep(0.05);
        end loop;
        raise exception 'the second record did not wait for the first';
      end $$; commit;"""
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(sql, clean, hold)
        while not first.done() and sql(clean, "select count(*) from pg_locks where locktype = 'advisory' and granted "
                                              f"and classid = 0 and objid = {CHANGED};") == "0":
            time.sleep(0.05)
        assert record(clean, user, notes[KEEP + 1]) == "t"
        first.result()
    assert viewed(clean, user) == notes[2:][::-1]


# --- AC-3: 비공개·없는 노트, 삭제·비공개 전환과 겹친 기록 ---


def test_private_and_missing_notes_are_not_recorded(clean):
    user = new_user(clean)
    private = new_notes(clean, 1, published=False)[0]
    assert record(clean, user, private) == "f"
    assert record(clean, user, private + 1000) == "f"
    assert viewed(clean, user) == []


def test_unpublishing_keeps_the_record(clean):
    """비공개가 된 노트도 20개에 센다(T3). 다시 공개하면 목록에 돌아온다."""
    user = new_user(clean)
    note = new_notes(clean, 1)[0]
    record(clean, user, note)
    sql(clean, f"update public.notes set is_published = false where id = {note};")
    assert viewed(clean, user) == [note]


@pytest.mark.parametrize("change", ["delete from public.notes where id = {note};",
                                    "update public.notes set is_published = false where id = {note};"])
def test_a_record_waits_for_a_concurrent_change_and_then_skips(clean, change):
    """바꾸는 쪽은 기록 요청이 자기를 기다리는 것을 본 뒤에 커밋한다. 시간에 기대지 않아 느린 PC에서도 같은 순서로 겹친다."""
    user = new_user(clean)
    note = new_notes(clean, 1)[0]
    hold = f"""begin; {change.format(note=note)} select pg_advisory_xact_lock({CHANGED});
      do $$ begin
        for i in 1..600 loop
          if exists (select 1 from pg_locks where locktype = 'transactionid' and not granted
                       and transactionid = pg_current_xact_id()::xid) then return; end if;
          perform pg_sleep(0.05);
        end loop;
        raise exception 'the record did not wait for the change';
      end $$; commit;"""
    with ThreadPoolExecutor(1) as pool:
        changing = pool.submit(sql, clean, hold)
        while not changing.done() and sql(clean, "select count(*) from pg_locks where locktype = 'advisory' and granted "
                                                 f"and classid = 0 and objid = {CHANGED};") == "0":
            time.sleep(0.05)
        assert record(clean, user, note) == "f"
        changing.result()
    assert viewed(clean, user) == []


# --- AC-4: 노트·계정 삭제 ---


def test_deleting_a_note_or_an_account_deletes_its_records(clean):
    a, b = new_user(clean), new_user(clean)
    first, second = new_notes(clean, 2)
    for user in (a, b):
        for note in (first, second):
            record(clean, user, note)
    sql(clean, f"delete from public.notes where id = {first};")
    assert viewed(clean, a) == viewed(clean, b) == [second]
    sql(clean, f"delete from public.profiles where user_id = '{a}';")
    assert viewed(clean, a) == [] and viewed(clean, b) == [second]


# --- AC-5: 권한 ---


def test_only_the_app_role_can_use_the_table_and_function(clean):
    user, note = new_user(clean), new_notes(clean, 1)[0]
    record(clean, user, note)
    for role in ("anon", "authenticated"):
        for query in ("select * from public.note_views;", call(user, note)):
            assert "permission denied" in sql_error(clean, f"set role {role}; {query}"), (role, query)
        # 함수 안에서 막힌 것이 아니라 실행 권한 자체가 없다.
        assert sql(clean, f"select has_function_privilege('{role}', 'public.note_view_record(uuid,bigint,integer)', 'execute');") == "f"
    assert sql(clean, "select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants "
                      "where table_name = 'note_views' and grantee = 'service_role';") == "DELETE,INSERT,SELECT,UPDATE"
    # 앱이 목록에서 하나를 지우는 경로
    app(clean, f"delete from public.note_views where user_id = '{user}' and note_id = {note};")
    assert viewed(clean, user) == []


def test_an_unknown_user_is_rejected_by_the_foreign_key(clean):
    note = new_notes(clean, 1)[0]
    assert "foreign key" in sql_error(clean, f"set role service_role; {call(uuid.uuid4(), note)}")

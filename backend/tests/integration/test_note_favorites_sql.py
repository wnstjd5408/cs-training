"""노트 즐겨찾기 표의 중복, 함께 삭제, 권한 SQL 시험 (MEG-418 AC-2, AC-3).

전용·네트워크 격리 일회용 PostgreSQL 컨테이너에서만 돈다. AI 원장 시험과 같은 컨테이너 변수(AI_LEDGER_TEST_CONTAINER)를 쓴다.
앱이 하는 일은 모두 앱 역할(service_role, Aurora에서는 cs_api_test)로 부른다.
"""

import os

import pytest

import schema_support
from test_agent_sql import last, new_note, new_user, sql, sql_error

CONTAINER = os.environ.get("AI_LEDGER_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")


@pytest.fixture(scope="module")
def database():
    with schema_support.seeded_database(CONTAINER, "meg418") as name:
        yield name


def app(database, query):
    return sql(database, f"set role service_role; {query}")


def save(database, user, note, at="now()"):
    # 앱이 PostgREST로 보내는 on_conflict=user_id,note_id, ignore-duplicates와 같은 문장이다.
    app(database, f"insert into public.note_favorites (user_id, note_id, created_at) values ('{user}', {note}, {at}) "
                  "on conflict (user_id, note_id) do nothing;")


def saved(database, user):
    return last(sql(database, "select coalesce(string_agg(note_id::text, ',' order by note_id), '') "
                              f"from public.note_favorites where user_id = '{user}';"))


def test_saving_again_keeps_one_row_and_the_first_time(database):
    user, note = new_user(database), new_note(database)
    save(database, user, note, "'2026-12-01T00:00:00Z'")
    save(database, user, note, "'2026-12-02T00:00:00Z'")
    assert last(sql(database, "select count(*) || ' ' || bool_and(created_at = '2026-12-01T00:00:00Z') "
                              f"from public.note_favorites where user_id = '{user}';")) == "1 true"


def test_removing_touches_only_that_users_row(database):
    user, other, first, second = new_user(database), new_user(database), new_note(database), new_note(database)
    for who, note in ((user, first), (user, second), (other, first)):
        save(database, who, note)
    for _ in range(2):  # 이미 없는 기록을 지워도 오류가 아니다.
        app(database, f"delete from public.note_favorites where user_id = '{user}' and note_id = {first};")
    assert (saved(database, user), saved(database, other)) == (second, first)


def test_a_missing_note_is_rejected_by_its_own_foreign_key(database):
    user, note = new_user(database), new_note(database)
    sql(database, f"delete from public.notes where id = {note};")
    # 서버는 이 이름으로 "노트 없음(404)"과 사용자 쪽 오류를 구분한다.
    assert "note_favorites_note_id_fkey" in sql_error(
        database, f"set role service_role; insert into public.note_favorites (user_id, note_id) values ('{user}', {note});")


def test_rows_follow_the_note_and_the_account_but_not_publishing(database):
    user, other, first, second = new_user(database), new_user(database), new_note(database), new_note(database)
    for who in (user, other):
        for note in (first, second):
            save(database, who, note)
    sql(database, f"update public.notes set is_published = false where id = {first};")
    assert saved(database, user) == f"{first},{second}"  # 다시 공개하면 목록에 돌아온다.
    sql(database, f"delete from public.notes where id = {first};")
    assert (saved(database, user), saved(database, other)) == (second, second)
    sql(database, f"delete from public.profiles where user_id = '{user}';")
    assert (saved(database, user), saved(database, other)) == ("", second)


def test_the_app_role_has_only_the_three_privileges(database):
    assert sql(database, "select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants "
                         "where table_name = 'note_favorites' and grantee = 'service_role';") == "DELETE,INSERT,SELECT"
    assert "permission denied" in sql_error(database, "set role service_role; update public.note_favorites set created_at = now();")


@schema_support.supabase_only(reason="Aurora에는 브라우저용 역할이 없다")
@pytest.mark.parametrize("role", ["anon", "authenticated"])
def test_browser_roles_have_no_access(database, role):
    assert "permission denied" in sql_error(database, f"set role {role}; select 1 from public.note_favorites;")

"""Aurora 기준 스키마(db/migrations/)와 Supabase 마이그레이션의 구조 비교 (MEG-355 AC-1, AC-2).

두 폴더를 각각 빈 PostgreSQL 17 DB에 적용하고 비교한다. db/schema-diff-allowlist.json에 없는 차이가 있으면 실패한다.
전용·네트워크 격리 일회용 컨테이너에서만 돈다.
"""

import os

import pytest

import schema_catalog
import schema_support

CONTAINER = os.environ.get("AI_LEDGER_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")


@pytest.fixture(scope="module")
def supabase_db():
    with schema_support.schema_database(CONTAINER, "meg355_old", schema_support.SUPABASE) as name:
        yield name


@pytest.fixture(scope="module")
def aurora_db():
    with schema_support.schema_database(CONTAINER, "meg355_new", schema_support.AURORA) as name:
        yield name


@pytest.fixture(scope="module")
def old(supabase_db):
    return schema_catalog.snapshot(CONTAINER, supabase_db)


@pytest.fixture(scope="module")
def new(aurora_db):
    return schema_catalog.snapshot(CONTAINER, aurora_db)


def names(catalog, kind):
    return {name for item_kind, name in catalog if item_kind == kind}


# --- AC-1: 빈 PostgreSQL 17에 표와 함수가 모두 생긴다 ---


def test_baseline_creates_every_table_and_function(aurora_db, old, new):
    # 표를 더하면 이 수도 바꾼다. 두 폴더에서 같은 표가 함께 빠지는 실수를 막는다.
    assert len(names(new, "table")) == 26
    assert len(names(new, "function")) == 23
    assert names(new, "table") == names(old, "table")
    assert names(new, "function") == names(old, "function")
    # Supabase 전용 스키마는 만들지 않는다.
    assert schema_support.run(CONTAINER, aurora_db, "select string_agg(nspname, ',' order by nspname) from pg_namespace "
                                                    "where nspname !~ '^pg_' and nspname <> 'information_schema';") == "public"


def test_profiles_user_id_is_a_uuid_primary_key_without_foreign_key(new):
    assert new["column", "profiles.user_id"] == "#1 uuid not null"
    assert new["constraint", "profiles.profiles_pkey"] == "PRIMARY KEY (user_id)"
    assert not [name for name in names(new, "constraint")
                if name.startswith("profiles.") and new["constraint", name].startswith("FOREIGN KEY")]


# --- AC-2: 허용 목록에 없는 차이가 있으면 실패한다 ---


def test_schemas_differ_only_as_allowed(old, new):
    unexpected, unused = schema_catalog.compare(old, new, schema_catalog.load_allowlist())
    assert not unexpected and not unused, schema_catalog.describe(unexpected, unused)


def wrong_rls(catalog, expected):
    """RLS 값이 기대와 다른 표. 양쪽 값이 같으면 차이가 없어 비교로는 드러나지 않으므로 폴더마다 따로 본다."""
    return {name: catalog.get(("rls", name)) for name in names(catalog, "table") if catalog.get(("rls", name)) != expected}


def test_every_supabase_table_has_rls_enabled(old):
    """운영 중인 Supabase에서는 RLS가 보안 기본값이다."""
    assert wrong_rls(old, "on") == {}


def test_no_aurora_table_has_rls_enabled(new):
    """앱 역할은 BYPASSRLS가 없어, 정책 없이 RLS를 켜면 오류 없이 0행을 받는다."""
    assert wrong_rls(new, "off") == {}


@pytest.mark.parametrize(("change", "value"), [("enable", "on"), ("force", "off forced")])
def test_rls_turned_on_in_aurora_is_detected(aurora_db, change, value):
    new = schema_catalog.snapshot(CONTAINER, aurora_db, f"alter table public.notes {change} row level security;")
    assert wrong_rls(new, "off") == {"notes": value}


def test_rls_missing_in_supabase_is_detected(supabase_db):
    old = schema_catalog.snapshot(CONTAINER, supabase_db, "alter table public.notes disable row level security;")
    assert wrong_rls(old, "on") == {"notes": "off"}


CHANGES = [
    ("create schema private; create table private.t (id integer);", ("schema", "private")),
    ("create rule keep as on delete to public.notes do instead nothing;", ("rule", "notes.keep")),
    ("create statistics public.extra on title, memo from public.notes;", ("statistics", "notes.extra")),
    ("create table public.extra (id bigint);", ("table", "extra")),
    ("alter table public.notes add column extra text;", ("column", "notes.extra")),
    ("alter table public.notes alter column memo type varchar(10);", ("column", "notes.memo")),
    ("alter table public.notes alter column memo set default '';", ("column", "notes.memo")),
    ("alter table public.notes alter column title drop not null;", ("column", "notes.title")),
    ("alter table public.notes drop constraint notes_title_check;", ("constraint", "notes.notes_title_check")),
    ("alter table public.reports drop constraint reports_user_id_fkey;", ("constraint", "reports.reports_user_id_fkey")),
    ("drop index public.notes_parent_note_id_idx;", ("index", "notes_parent_note_id_idx")),
    ("drop trigger notes_bump_revision on public.notes;", ("trigger", "notes.notes_bump_revision")),
    ("alter table public.notes disable trigger notes_bump_revision;", ("trigger", "notes.notes_bump_revision")),
    ("create or replace function public.agent_purge_expired() returns integer language plpgsql set search_path = '' "
     "as $$ begin return 0; end; $$;", ("function", "agent_purge_expired()")),
    ("alter function public.agent_purge_expired() security definer;", ("function", "agent_purge_expired()")),
    ("alter sequence public.notes_id_seq increment by 2;", ("sequence", "notes_id_seq")),
    ("create view public.extra as select 1 as one;", ("view", "extra")),
    ("create type public.extra as enum ('a');", ("type", "extra")),
    ("comment on column public.terms.glossary_revision is 'changed';", ("comment", "table column public.terms.glossary_revision")),
    ("grant truncate on public.notes to {app};", ("grant", "table notes to app")),
    ("revoke select on public.notes from {app};", ("grant", "table notes to app")),
    ("revoke usage on sequence public.notes_id_seq from {app};", ("grant", "sequence notes_id_seq to app")),
    ("revoke execute on function public.agent_purge_expired() from {app};", ("grant", "function agent_purge_expired() to app")),
    ("grant execute on function public.agent_purge_expired() to public;", ("grant", "function agent_purge_expired() to public")),
]


@pytest.mark.parametrize("side", [schema_support.SUPABASE, schema_support.AURORA])
@pytest.mark.parametrize(("change", "expected"), CHANGES, ids=[f"{kind}-{index}" for index, (_, (kind, _)) in enumerate(CHANGES)])
def test_a_change_in_only_one_folder_is_detected(supabase_db, aurora_db, old, new, side, change, expected):
    if side == schema_support.SUPABASE:
        old = schema_catalog.snapshot(CONTAINER, supabase_db, change.format(app="service_role"))
    else:
        new = schema_catalog.snapshot(CONTAINER, aurora_db, change.format(app=schema_support.APP_ROLE))
    unexpected, _ = schema_catalog.compare(old, new, schema_catalog.load_allowlist())
    assert expected in {(kind, name) for kind, name, _, _ in unexpected}


def test_the_same_change_in_both_folders_passes(supabase_db, aurora_db):
    change = ("create table public.extra (id bigint primary key); "
              "grant select, insert, update, delete on public.extra to {app};")
    old = schema_catalog.snapshot(CONTAINER, supabase_db, change.format(app="service_role")
                                  + "alter table public.extra enable row level security;")
    # 실제 마이그레이션처럼 소유자 역할로 만든다. 그래야 백업 역할의 기본 권한이 붙는다.
    new = schema_catalog.snapshot(CONTAINER, aurora_db, f"set local role {schema_support.OWNER_ROLE};"
                                  + change.format(app=schema_support.APP_ROLE))
    unexpected, unused = schema_catalog.compare(old, new, schema_catalog.load_allowlist())
    assert not unexpected and not unused, schema_catalog.describe(unexpected, unused)


def test_allowlist_entry_without_a_matching_difference_is_reported(old, new):
    stale = {"kind": "index", "name": "gone_idx", "old": "x", "new": None, "reason": "시험용"}
    unexpected, unused = schema_catalog.compare(old, new, [*schema_catalog.load_allowlist(), stale])
    assert not unexpected and unused == [stale]

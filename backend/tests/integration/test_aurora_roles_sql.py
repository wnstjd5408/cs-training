"""Aurora 역할·DB 생성 SQL(db/migrations/cluster/) 시험 (MEG-355 AC-3).

Aurora의 마스터처럼 슈퍼유저가 아닌 역할로 실행해 stg·prd 두 환경을 만들고, 실제로 접속해 권한을 확인한다.
컨테이너가 trust 인증이라 비밀번호는 쓰지 않는다. 전용·네트워크 격리 일회용 컨테이너에서만 돈다.
"""

import os
import uuid

import pytest

import schema_support
from schema_support import CLUSTER_SQL, render

CONTAINER = os.environ.get("AI_LEDGER_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")

MASTER = "cs_test_master"
ENVS = ("stg", "prd")
ROLES = [f"cs_{kind}_{env}" for env in ENVS for kind in ("owner", "authenticator", "api", "backup")]


def sql(database, query, user="postgres", options=()):
    return schema_support.run(CONTAINER, database, query, user=user, options=options)


def sql_error(database, query, user):
    result = schema_support.psql(CONTAINER, database, query, user=user)
    assert result.returncode != 0, "expected failure"
    return result.stderr


def as_api(query, env="stg"):
    """PostgREST처럼 접속 역할로 들어가 앱 역할로 바꾼다."""
    return f"set role cs_api_{env}; {query}"


def _drop_all():
    for env in ENVS:
        sql("postgres", f"drop database if exists cs_{env} with (force);")
    for role in [*ROLES, MASTER]:
        sql("postgres", f"drop role if exists {role};")


@pytest.fixture(scope="module")
def cluster():
    schema_support.require_isolated(CONTAINER)
    _drop_all()
    try:
        sql("postgres", f"create role {MASTER} login createrole createdb;")
        for env in ENVS:
            for name in ("00_roles.sql", "01_database.sql"):
                sql("postgres", render(CLUSTER_SQL / name, env), user=MASTER)
            for migration in sorted(schema_support.AURORA_MIGRATIONS.glob("*.sql")):
                sql(f"cs_{env}", render(migration, env), user=f"cs_owner_{env}", options=["-1"])
        yield
    finally:
        _drop_all()


def test_role_attributes(cluster):
    rows = sql("postgres", "select rolname || ':' || rolcanlogin || ':' || rolinherit from pg_roles "
                           f"where rolname = any(array{ROLES}) order by 1;").splitlines()
    assert rows == [f"cs_{kind}_{env}:{login}:{inherit}"
                    for kind, login, inherit in (("api", "false", "true"), ("authenticator", "true", "false"),
                                                 ("backup", "true", "true"), ("owner", "true", "true"))
                    for env in sorted(ENVS)]
    assert sql("postgres", "select count(*) from pg_roles where (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls "
                           f"or rolreplication) and rolname = any(array{ROLES});") == "0"


# --- AC-3: 다른 환경 DB에 접속할 수 없다 ---


@pytest.mark.parametrize(("env", "other"), [("stg", "prd"), ("prd", "stg")])
@pytest.mark.parametrize("kind", ["owner", "authenticator", "backup"])
def test_login_roles_connect_only_to_their_own_database(cluster, env, other, kind):
    role = f"cs_{kind}_{env}"
    assert sql(f"cs_{env}", "select current_database();", user=role) == f"cs_{env}"
    assert "permission denied for database" in sql_error(f"cs_{other}", "select 1;", user=role)


@pytest.mark.parametrize(("env", "other"), [("stg", "prd"), ("prd", "stg")])
def test_api_role_has_no_path_to_the_other_environment(cluster, env, other):
    assert "not permitted to log in" in sql_error(f"cs_{env}", "select 1;", user=f"cs_api_{env}")
    assert sql("postgres", f"select has_database_privilege('cs_api_{env}', 'cs_{other}', 'connect');") == "f"
    assert "permission denied to set role" in sql_error(f"cs_{env}", f"set role cs_api_{other};", user=f"cs_authenticator_{env}")
    assert "permission denied to set role" in sql_error(f"cs_{env}", f"set role cs_owner_{env};", user=f"cs_authenticator_{env}")


# --- AC-3: 앱 역할은 표 구조를 바꿀 수 없다 ---


@pytest.mark.parametrize("statement", [
    "create table public.extra (id bigint);",
    "create temporary table extra (id bigint);",
    "create schema extra;",
    "create function public.extra() returns integer language sql as 'select 1';",
    "alter table public.notes add column extra text;",
    "alter table public.notes disable trigger all;",
    "alter function public.agent_purge_expired() security definer;",
    "create index extra on public.notes (title);",
    "drop table public.reports;",
    "drop function public.agent_purge_expired();",
    "truncate public.reports;",
])
def test_api_role_cannot_change_the_structure(cluster, statement):
    error = sql_error("cs_stg", as_api(statement), user="cs_authenticator_stg")
    assert "permission denied" in error or "must be owner" in error, error


def test_api_role_reads_writes_and_calls_functions(cluster):
    user = uuid.uuid4()
    output = sql("cs_stg", as_api(f"""begin;
      insert into public.profiles (user_id, role) values ('{user}', 'member');
      insert into public.notes (title) values ('n');
      update public.notes set title = 'm';
      select revision from public.notes;
      select allowed from public.rate_limit_hit('k', 1, 60);
      delete from public.notes;
      select count(*) from public.profiles;
      rollback;"""), user="cs_authenticator_stg")
    assert output.splitlines() == ["2", "t", "1"]


def test_authenticator_has_no_privileges_of_its_own(cluster):
    assert "permission denied" in sql_error("cs_stg", "select * from public.notes;", user="cs_authenticator_stg")


# --- 백업 역할은 읽기만 한다 ---


def test_backup_role_only_reads_including_later_tables(cluster):
    sql("cs_stg", "create table public.later (id bigint generated always as identity);", user="cs_owner_stg")
    try:
        assert sql("cs_stg", "select count(*) from public.later; select count(*) from public.notes; "
                             "select last_value from public.later_id_seq;", user="cs_backup_stg").splitlines() == ["0", "0", "1"]
        # 앱 역할은 마이그레이션이 권한을 줄 때까지 새 표를 읽지 못한다.
        assert "permission denied" in sql_error("cs_stg", as_api("select * from public.later;"), user="cs_authenticator_stg")
        for statement in ("insert into public.notes (title) values ('n');", "delete from public.notes;",
                          "select public.agent_purge_expired();", "create table public.extra (id bigint);"):
            assert "permission denied" in sql_error("cs_stg", statement, user="cs_backup_stg")
    finally:
        sql("cs_stg", "drop table public.later;", user="cs_owner_stg")


# --- 7일 지난 대화 정리 예약 ---


EXTENSION_LINE = "CREATE EXTENSION IF NOT EXISTS pg_cron;"


def test_purge_schedule_fails_loudly_without_pg_cron(cluster):
    """기존 Supabase 예약 파일은 경고만 내고 건너뛴다. Aurora용 파일은 멈춰야 예약이 빠진 것을 알 수 있다."""
    assert "pg_cron" in sql_error("postgres", render(CLUSTER_SQL / "02_purge_schedule.sql", "stg"), user=MASTER)


def test_purge_schedule_targets_the_app_database_and_the_master_can_run_it(cluster):
    """일반 PostgreSQL에는 pg_cron이 없어 인자를 받아 적는 대역을 쓴다. 실제 pg_cron 시험은 aurora_purge_cron_local.py에 있다."""
    text = render(CLUSTER_SQL / "02_purge_schedule.sql", "stg")
    assert text.count(EXTENSION_LINE) == 1
    stub = f"meg355_cron_{uuid.uuid4().hex}"
    sql("postgres", f"create database {stub} owner {MASTER};")
    try:
        sql(stub, """
          create schema cron;
          create table cron.job (jobid bigserial, jobname text, schedule text, command text,
            database text default current_database(), active boolean default true);
          create function cron.schedule(job_name text, schedule text, command text) returns bigint
            language sql as 'insert into cron.job (jobname, schedule, command) values ($1, $2, $3) returning jobid';
        """, user=MASTER)
        output = sql(stub, text.replace(EXTENSION_LINE, ""), user=MASTER)
        assert output.splitlines()[-1] == "agent-purge-expired-stg|0 18 * * *|cs_stg|t"
        command = sql(stub, "select command from cron.job;")
        # 다른 환경의 예약을 더해도 먼저 만든 예약의 DB는 그대로다.
        sql(stub, render(CLUSTER_SQL / "02_purge_schedule.sql", "prd").replace(EXTENSION_LINE, ""), user=MASTER)
        assert sql(stub, "select jobname || '|' || database from cron.job order by jobname;").splitlines() == [
            "agent-purge-expired-prd|cs_prd", "agent-purge-expired-stg|cs_stg"]
        # 앱 DB가 없으면 예약을 만들지 않고 멈춘다.
        missing = text.replace(EXTENSION_LINE, "").replace("cs_stg", "cs_missing").replace("expired-stg", "expired-missing")
        assert "cs_missing" in sql_error(stub, missing, user=MASTER)
        assert sql(stub, "select count(*) from cron.job;") == "2"
    finally:
        sql("postgres", f"drop database {stub} with (force);")

    user = uuid.uuid4()
    sql("cs_stg", f"""insert into public.profiles (user_id, role) values ('{user}', 'member');
      insert into public.ai_conversations (user_id, origin, last_active_at) values
        ('{user}', 'none', now() - interval '8 days'), ('{user}', 'none', now() - interval '9 days'), ('{user}', 'none', now());""")
    try:
        # 지운 대화 수만큼 빈 행이 나온다. psql은 그 수를 상태 줄로 알려 주지 않으므로 행을 센다.
        counted = command.replace("select from", "select count(*) from", 1)
        assert sql("cs_stg", counted + ";", user=MASTER) == "2"
        assert sql("cs_stg", "select count(*) from public.ai_conversations;") == "1"
    finally:
        sql("cs_stg", f"delete from public.profiles where user_id = '{user}';")

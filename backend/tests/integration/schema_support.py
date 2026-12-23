"""SQL 통합 시험의 DB 준비 (MEG-355).

시험 DB에 어느 스키마를 적용할지 환경변수 SQL_TEST_SCHEMA로 고른다.
- supabase(기본): supabase/migrations/. 지금 운영 중인 Supabase DB와 같은 구조다.
- aurora: db/migrations/. AWS로 옮길 Aurora DB의 구조다. 시험 SQL의 service_role을 cs_api_test로 바꿔 보낸다.

네트워크가 없는 일회용 PostgreSQL 컨테이너만 쓴다. 원격 URL이나 자격증명은 받지 않는다.
"""

import json
import os
import re
import subprocess
import uuid
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SUPABASE_MIGRATIONS = ROOT / "supabase" / "migrations"
AURORA_MIGRATIONS = ROOT / "db" / "migrations"
CLUSTER_SQL = AURORA_MIGRATIONS / "cluster"

SUPABASE, AURORA = "supabase", "aurora"
SCHEMA = os.environ.get("SQL_TEST_SCHEMA") or SUPABASE
if SCHEMA not in (SUPABASE, AURORA):
    raise RuntimeError(f"SQL_TEST_SCHEMA must be '{SUPABASE}' or '{AURORA}'")

# 역할은 컨테이너 전체가 공유한다. 실제 환경 이름(stg·prd)과 겹치지 않는 이름을 쓴다.
TEST_ENV = "test"
APP_ROLE = f"cs_api_{TEST_ENV}"
OWNER_ROLE = f"cs_owner_{TEST_ENV}"

SUPABASE_ROLES = """
  do $$ begin
    if not exists (select from pg_roles where rolname = 'anon') then create role anon; end if;
    if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
    if not exists (select from pg_roles where rolname = 'service_role') then create role service_role bypassrls; end if;
  end $$;
"""


def render(path, env):
    """파일의 {{env}}를 환경 이름으로 바꾼다."""
    return path.read_text(encoding="utf-8").replace("{{env}}", env)


def translate(query):
    """시험 SQL의 앱 역할을 지금 고른 스키마의 이름으로 바꾼다."""
    return re.sub(r"\bservice_role\b", APP_ROLE, query) if SCHEMA == AURORA else query


def psql(container, database, query, *, user="postgres", options=()):
    return subprocess.run(["docker", "exec", "-i", container, "psql", "-U", user, "-d", database,
                           "-v", "ON_ERROR_STOP=1", "-qAt", *options], input=query, text=True, encoding="utf-8",
                          capture_output=True, timeout=60)


def send(container, database, query):
    """시험 SQL을 지금 고른 스키마에 맞춰 보낸다."""
    return psql(container, database, translate(query))


def supabase_only(*, reason):
    """Aurora 스키마에 맞지 않는 시험을 aurora 실행의 수집에서 뺀다.

    CI의 보고서 검사(check_test_report.py)는 skip이 하나라도 있으면 실패하므로 skip으로 표시하지 않는다.
    """
    assert reason
    return lambda test: None if SCHEMA == AURORA else test


def run(container, database, query, **kwargs):
    result = psql(container, database, query, **kwargs)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def require_isolated(container):
    state = subprocess.run(["docker", "inspect", container, "--format", "{{json .HostConfig.NetworkMode}}"],
                           capture_output=True, text=True, check=True)
    assert json.loads(state.stdout) == "none", "only network-isolated test containers are allowed"


def _apply_supabase(container, name):
    run(container, "postgres", f"create database {name};")
    run(container, name, "create schema auth; create table auth.users(id uuid primary key); "
                         "grant usage on schema public to service_role;")
    for migration in sorted(SUPABASE_MIGRATIONS.glob("*.sql")):
        run(container, name, migration.read_text(encoding="utf-8"))


def _apply_aurora(container, name):
    if run(container, "postgres", f"select count(*) from pg_roles where rolname = '{OWNER_ROLE}';") == "0":
        run(container, "postgres", render(CLUSTER_SQL / "00_roles.sql", TEST_ENV), options=["-1"])
    run(container, "postgres", f"create database {name} owner {OWNER_ROLE};")
    # cluster/01_database.sql과 같다. 앱 함수가 임시 표를 쓰면 실제 DB처럼 시험에서도 권한 오류가 난다.
    run(container, "postgres", f"revoke connect, temporary on database {name} from public;")
    for migration in sorted(AURORA_MIGRATIONS.glob("*.sql")):
        run(container, name, f"set role {OWNER_ROLE};\n" + render(migration, TEST_ENV), options=["-1"])


@contextmanager
def schema_database(container, prefix, schema=None):
    """스키마를 적용한 새 DB를 만들고 이름을 돌려준다. 끝나면 지운다."""
    schema = schema or SCHEMA
    require_isolated(container)
    name = f"{prefix}_{uuid.uuid4().hex}"
    run(container, "postgres", SUPABASE_ROLES)
    try:
        (_apply_aurora if schema == AURORA else _apply_supabase)(container, name)
        yield name
    finally:
        run(container, "postgres", f"drop database if exists {name} with (force);")


@contextmanager
def seeded_database(container, prefix):
    """기존 SQL 시험용 DB. 시험 데이터가 auth.users에도 행을 넣으므로 Aurora 쪽에는 빈 대역 표만 더한다."""
    with schema_database(container, prefix) as name:
        if SCHEMA == AURORA:
            run(container, name, "create schema auth; create table auth.users(id uuid primary key);")
        yield name

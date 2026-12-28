"""Aurora용 대화 정리 예약(db/migrations/cluster/02_purge_schedule.sql)을 실제 pg_cron으로 돌리는 시험 (MEG-355). 로컬 전용이다.

일반 PostgreSQL 이미지에는 pg_cron이 없어 Supabase Postgres 이미지를 쓴다. CI가 모으지 않으므로 파일 경로를 직접 넘긴다:

    docker run -d --rm --name aurora-cron-test --network none -e POSTGRES_PASSWORD=<로컬 시험용 아무 값> public.ecr.aws/supabase/postgres:17.11.0.004
    $env:PG_CRON_TEST_CONTAINER = "aurora-cron-test"
    uv run pytest tests/integration/aurora_purge_cron_local.py -v

컨테이너는 실행할 때마다 새로 띄운다. Aurora의 마스터(rds_superuser)는 이 이미지에 없으므로, 슈퍼유저가 아닌 역할에
pg_cron 권한만 줘서 흉내 낸다. 권한은 2026-12-28 stg 클러스터에서 조회한 것과 같게 맞춘다: schedule과 cron.job 수정은 되고
schedule_in_database와 alter_job은 안 된다.
"""

import os
import time
import uuid

import pytest

import schema_support
from schema_support import CLUSTER_SQL, render

CONTAINER = os.environ.get("PG_CRON_TEST_CONTAINER")
MASTER = "cs_test_master"
JOB = "agent-purge-expired-stg"


def sql(database, query, user=MASTER, options=()):
    # Supabase 이미지는 TCP(localhost)로 들어가야 비밀번호 없이 접속된다. 연결은 컨테이너 안에서만 열린다.
    return schema_support.run(CONTAINER, database, query, user=user, options=["-h", "localhost", *options])


@pytest.fixture(scope="module")
def cluster():
    if not CONTAINER:
        pytest.skip("dedicated Supabase Postgres container not selected")
    schema_support.require_isolated(CONTAINER)
    sql("postgres", f"""
      create role {MASTER} login createrole createdb;
      create extension if not exists pg_cron;
      grant usage on schema cron to {MASTER};
      revoke execute on all functions in schema cron from public, {MASTER};
      grant execute on function cron.schedule(text, text, text) to {MASTER};
      grant select, update on cron.job to {MASTER};
      grant select on cron.job_run_details to {MASTER};""", user="supabase_admin")
    for name in ("00_roles.sql", "01_database.sql"):
        sql("postgres", render(CLUSTER_SQL / name, "stg"))
    for migration in sorted(schema_support.AURORA_MIGRATIONS.glob("*.sql")):
        sql("cs_stg", render(migration, "stg"), user="cs_owner_stg", options=["-1"])


def test_scheduler_purges_the_app_database_as_the_master(cluster):
    assert sql("postgres", "select has_function_privilege(oid, 'execute') from pg_proc where proname = 'schedule_in_database';") == "f"
    schedule = render(CLUSTER_SQL / "02_purge_schedule.sql", "stg")
    # DB를 바꾸는 단계가 실패하면 예약도 남지 않는다.
    sql("postgres", f"revoke update on cron.job from {MASTER};", user="supabase_admin")
    result = schema_support.psql(CONTAINER, "postgres", schedule, user=MASTER, options=["-h", "localhost"])
    assert result.returncode != 0 and "permission denied" in result.stderr
    assert sql("postgres", f"select count(*) from cron.job where jobname = '{JOB}';") == "0"
    sql("postgres", f"grant update on cron.job to {MASTER};", user="supabase_admin")
    assert sql("postgres", schedule).splitlines()[-1] == f"{JOB}|0 18 * * *|cs_stg|t"
    # 다시 실행해도 예약은 하나다.
    sql("postgres", schedule)
    assert sql("postgres", f"select count(*) from cron.job where jobname = '{JOB}';") == "1"

    user = uuid.uuid4()
    sql("cs_stg", f"""insert into public.profiles (user_id, role) values ('{user}', 'member');
      insert into public.ai_conversations (user_id, origin, last_active_at) values
        ('{user}', 'none', now() - interval '8 days'), ('{user}', 'none', now() - interval '9 days'), ('{user}', 'none', now());""")

    # 스케줄러가 실제로 돌리는지 보려고 1초 간격으로 바꾼다.
    jobid = sql("postgres", f"select jobid from cron.job where jobname = '{JOB}';")
    sql("postgres", f"select cron.alter_job({jobid}, schedule => '1 seconds');", user="supabase_admin")
    row, deadline = "", time.monotonic() + 20
    while not row and time.monotonic() < deadline:
        time.sleep(0.5)
        row = sql("postgres", "select status || '|' || return_message || '|' || username || '|' || database from cron.job_run_details "
                              f"where jobid = {jobid} and status in ('succeeded', 'failed') order by start_time limit 1;", user="supabase_admin")
    assert row == f"succeeded|2 rows|{MASTER}|cs_stg"
    assert sql("cs_stg", "select count(*) from public.ai_conversations;") == "1"

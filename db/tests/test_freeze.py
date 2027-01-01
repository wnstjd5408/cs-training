"""Supabase 쓰기 권한 회수·복구 SQL(db/supabase/freeze.sql, unfreeze.sql) 시험 (MEG-365 AC-5).

실행(저장소 루트): python -X utf8 db/tests/test_freeze.py
필요한 것: Docker. 원격 DB는 부르지 않는다. 컨테이너는 하나만 뜨고 이름은 meg365로 시작한다. 끝나면 지운다.

기본은 postgres:17이고 pg_cron은 같은 모양의 표와 함수로 흉내 낸다. 실제 pg_cron과 Supabase의 역할로도 확인하려면
로컬 Supabase 이미지를 지정한다(PowerShell):
    $env:FREEZE_TEST_IMAGE = "public.ecr.aws/supabase/postgres:17.11.0.004"; python -X utf8 db/tests/test_freeze.py
"""

import os
import re
import subprocess
import time
import unittest
import uuid

os.environ.setdefault("DB_JOB_TEST_PREFIX", "meg365")
import test_db_job as base  # noqa: E402
from test_db_job import DB, docker  # noqa: E402

IMAGE = os.environ.get("FREEZE_TEST_IMAGE") or base.BASE
REAL = "supabase" in IMAGE
SERVER = f"{base.RUN}-freeze"
FREEZE, UNFREEZE = ((DB / "supabase" / name).read_text(encoding="utf-8") for name in ("freeze.sql", "unfreeze.sql"))
USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

# 일반 PostgreSQL에서 Supabase를 흉내 낸다: 앱 역할, 새 객체에 자동으로 붙는 권한, pg_cron의 표와 함수.
IMITATION = """
create role anon; create role authenticated; create role service_role bypassrls;
create schema auth; create table auth.users (id uuid primary key);
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create schema cron;
create table cron.job (jobid bigint generated always as identity primary key, jobname text, active boolean not null default true);
create function cron.alter_job(job_id bigint, schedule text default null, command text default null, database text default null,
  username text default null, active boolean default null) returns void language sql
  as 'update cron.job set active = coalesce($6, active) where jobid = $1';
insert into cron.job (jobname) values ('agent-purge-expired');
"""
STOPPED_JOB = ("select cron.alter_job(cron.schedule('stopped', '0 0 1 1 *', 'select 1'), active => false);" if REAL
               else "insert into cron.job (jobname, active) values ('stopped', false);")

# 권한 전체. acl이 비어 있으면 기본값으로 바꿔 뜻이 같은 것을 같게 본다. 순서는 보지 않는다.
CATALOG = """
select x from (
  select format('%s %s %s', c.relkind, c.relname, a::text) as x from pg_class c
    cross join lateral aclexplode(coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's' else 'r' end::"char", c.relowner))) a
   where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'S', 'v')
  union all select format('column %s.%s %s', attrelid::regclass, attname, attacl) from pg_attribute
   where attacl is not null and attrelid in (select oid from pg_class where relnamespace = 'public'::regnamespace)
  union all select format('function %s %s', p.oid::regprocedure, a::text) from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.pronamespace = 'public'::regnamespace
  union all select format('schema %s %s', nspname, nspacl) from pg_namespace where nspname !~ '^pg_(toast_)?temp'
  union all select format('default %s %s', defaclobjtype, defaclacl) from pg_default_acl
  union all select format('cron %s %s %s', jobid, jobname, active) from cron.job
) s order by x collate "C";
"""

# service_role이 무엇을 할 수 있는지 실제로 해 본다. 표마다 읽기와 쓰기 네 가지, 시퀀스마다 nextval.
ATTEMPTS = """
create temp table attempt (what text, state text);
grant all on attempt to service_role;
set role service_role;
do $$
declare
  t record;
  s text;
begin
  for t in select c.relname, c.relkind, (select quote_ident(attname) from pg_attribute where attrelid = c.oid and attnum > 0
                                               and attidentity = '' and not attisdropped order by attnum limit 1) as col
             from pg_class c where relnamespace = 'public'::regnamespace and relkind in ('r', 'S') loop
    foreach s in array case t.relkind when 'S' then array['select nextval(''public.%1$I'')'] else array[
      'select count(*) from public.%1$I', 'explain insert into public.%1$I default values',
      'update public.%1$I set %2$s = %2$s where false', 'delete from public.%1$I where false', 'truncate public.%1$I cascade'] end loop
      begin
        execute format(replace(s, '%2$s', t.col), t.relname);
        raise exception using errcode = 'ZZ001';  -- 되면 바로 취소한다.
      exception when others then
        insert into attempt values (split_part(replace(s, 'explain ', ''), ' ', 1) || case when s like '%nextval%' then ' nextval' else '' end, sqlstate);
      end;
    end loop;
  end loop;
end $$;
reset role;
select what, state, count(*) from attempt group by 1, 2 order by 1, 2;
"""


def psql(query, user="postgres", check=True):
    # Supabase 이미지는 TCP(localhost)로 들어가야 비밀번호 없이 접속된다.
    return docker("exec", "-i", SERVER, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", user, "-d", "postgres",
                  input=query.encode(), check=check)


def sql(query, **kwargs):
    return psql(query, **kwargs).stdout.decode().strip()


class FreezeTest(unittest.TestCase):
    maxDiff = None

    @classmethod
    def setUpClass(cls):
        cls.addClassCleanup(docker, "rm", "-f", "-v", SERVER, check=False)
        cls.addClassCleanup(base.Shell.close_all)
        docker("run", "-d", "--name", SERVER, "--network", "none", "-e", f"POSTGRES_PASSWORD={uuid.uuid4().hex}",
               "-e", "POSTGRES_HOST_AUTH_METHOD=trust", IMAGE)
        for _ in range(120):
            if psql("select 1;", check=False).returncode == 0:
                break
            time.sleep(0.5)
        else:
            raise AssertionError("PostgreSQL did not start")
        if not REAL:
            sql(IMITATION)
        for path in sorted((DB.parent / "supabase" / "migrations").glob("*.sql")):
            sql(path.read_text(encoding="utf-8"))
        sql(STOPPED_JOB)
        sql(f"insert into auth.users (id) values ('{USER}'); insert into public.profiles (user_id, role) values ('{USER}', 'member');")
        # 뷰, 다시 줄 수 있는 권한, PUBLIC에 실행이 열린 함수(기본값)도 그대로 돌아와야 한다.
        sql("""create view public.names as select display_name from public.profiles;
          grant insert on public.subjects to authenticated with grant option;
          create function public."Odd name"(a text default ',', b integer[] default '{}') returns integer language sql as 'select 1';
          grant execute on function public."Odd name" to public;""")

    def setUp(self):
        sql(UNFREEZE)
        self.before = sql(CATALOG)

    def tearDown(self):
        sql(UNFREEZE)

    def attempts(self):
        return {what: (state, int(n)) for what, state, n in (line.split("|") for line in sql(ATTEMPTS).splitlines())}

    def test_writes_stop_and_come_back(self):
        allowed = self.attempts()
        numbers = int(sql("select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'S';"))
        self.assertEqual(allowed, {**dict.fromkeys(("select", "insert", "update", "delete", "truncate"), ("ZZ001", 29)),
                                   "select nextval": ("ZZ001", numbers)})
        for _ in range(2):  # 두 번 실행해도 원래 권한을 잃지 않는다.
            grants, jobs = sql(FREEZE).split("|")
            self.assertGreater(int(grants), 100)
            self.assertEqual(jobs, "1")
        denied = self.attempts()
        self.assertEqual(denied["select"], ("ZZ001", 29), "reads must keep working")
        for what in allowed.keys() - {"select"}:
            self.assertEqual(denied[what], ("42501", allowed[what][1]), what)
        self.assertEqual(sql("select count(*) from pg_proc p, pg_roles r where p.pronamespace = 'public'::regnamespace "
                             "and r.rolname in ('anon', 'authenticated', 'service_role') and has_function_privilege(r.oid, p.oid, 'execute');"), "0")
        call = "set role service_role; select public.rate_limit_hit('k', 5, 60);"
        self.assertIn("permission denied", psql(call, check=False).stderr.decode())
        self.assertEqual(sql("select count(*) from cron.job where active;"), "0")

        for _ in range(2):
            self.assertEqual(sql(UNFREEZE), "t")
        self.assertEqual(sql(CATALOG), self.before)
        self.assertEqual(self.attempts(), allowed)
        sql(call)
        sql("set role service_role; insert into public.subjects (name) values ('다시 된다');")
        self.assertEqual(sql("select jobname from cron.job where active;"), "agent-purge-expired")

    def test_a_grant_added_between_two_runs_is_also_kept(self):
        sql(FREEZE)
        sql("grant update on public.terms to anon;")
        sql(FREEZE)
        self.assertEqual(sql("select has_table_privilege('anon', 'public.terms', 'update');"), "f")
        sql(UNFREEZE)
        self.assertEqual(sql("select has_table_privilege('anon', 'public.terms', 'update');"), "t")
        sql("revoke update on public.terms from anon;")
        self.assertEqual(sql(CATALOG), self.before)

    def test_freeze_waits_for_a_running_write(self):
        """회수 전에 시작한 쓰기는 freeze가 끝나기 전에 확정된다. 그래서 그 뒤의 덤프에 빠지지 않는다."""
        writer = subprocess.Popen(["docker", "exec", "-i", SERVER, "psql", "-X", "-qAt", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres"],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        writer.stdin.write(b"set role service_role; begin; insert into public.subjects (name) values ('in flight'); select pg_sleep(4); commit;\n")
        writer.stdin.close()
        for _ in range(100):
            if sql("select count(*) from pg_stat_activity where wait_event = 'PgSleep';") == "1":
                break
            time.sleep(0.05)
        else:
            self.fail("the writer did not start")
        self.assertEqual(sql("select count(*) from public.subjects where name = 'in flight';"), "0")
        sql(FREEZE)
        self.assertEqual(sql("select count(*) from public.subjects where name = 'in flight';"), "1")
        writer.stdout.read()
        writer.wait(timeout=30)
        writer.stdout.close()

    def test_aurora_purge_schedule_is_paused_and_resumed(self):
        """Aurora에서 마스터로 실행하는 db/aurora/purge-off.sql과 purge-on.sql. 여기서는 pg_cron 표를 고칠 수 있는 슈퍼유저로 본다."""
        user = "supabase_admin" if REAL else "postgres"
        off, on = ((DB / "aurora" / f"purge-{name}.sql").read_text(encoding="utf-8") for name in ("off", "on"))
        name = "agent-purge-expired-stg"
        self.assertIn("updated 0 rows", psql(off.replace("{{env}}", "stg"), user=user, check=False).stderr.decode())
        sql(f"select cron.schedule('{name}', '0 18 * * *', 'select 1');" if REAL else f"insert into cron.job (jobname) values ('{name}');")
        others = "select jobname, active from cron.job where jobname <> 'agent-purge-expired-stg' order by jobid;"
        before = sql(others)
        try:
            for script, active in ((off, "f"), (off, "f"), (on, "t"), (on, "t")):
                self.assertEqual(sql(script.replace("{{env}}", "stg"), user=user), f"{name}|{active}")
                self.assertEqual(sql(others), before)
        finally:
            sql(f"delete from cron.job where jobname = '{name}';", user=user)

    def test_unsupported_grants_and_failures_change_nothing(self):
        cases = {
            "column-level write grants": ("grant update (title) on public.notes to anon;", "revoke update (title) on public.notes from anon;"),
            "other than the owner": ("set role authenticated; grant insert on public.subjects to anon;",
                                     "set role authenticated; revoke insert on public.subjects from anon;"),
            # anon이 소유 역할의 구성원이면 권한을 거둬도 쓸 수 있다.
            "write privileges remain": ("create role helper; grant helper to anon; grant usage, create on schema public to helper; "
                                        "alter view public.names owner to helper;",
                                        "alter view public.names owner to postgres; revoke all on schema public from helper; drop role helper;"),
        }
        for message, (prepare, undo) in cases.items():
            if REAL and message == "write privileges remain":
                continue  # Supabase의 postgres는 슈퍼유저가 아니라 이 준비를 할 수 없다.
            with self.subTest(message):
                sql(prepare)
                before = sql(CATALOG)
                try:
                    result = psql(FREEZE, check=False)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(message, result.stderr.decode())
                    self.assertEqual(sql(CATALOG), before)
                finally:
                    sql(undo)
        # 되살리는 도중 실패하면 적어 둔 권한이 남아 있어 다시 실행할 수 있다.
        sql(FREEZE)
        frozen = sql(CATALOG)
        sql("alter table public.subjects rename to moved;")
        self.assertNotEqual(psql(UNFREEZE, check=False).returncode, 0)
        sql("alter table public.moved rename to subjects;")
        self.assertEqual(sql(CATALOG), frozen)
        sql(UNFREEZE)
        self.assertEqual(sql(CATALOG), self.before)


if __name__ == "__main__":
    unittest.main()

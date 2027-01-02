"""일회성 DB 작업 이미지(db/Dockerfile) 시험 (MEG-363 AC-1~4).

실행(저장소 루트): python -X utf8 db/tests/test_db_job.py (하나만: … -v JobTest.<시험 이름>)
필요한 것: Docker, 첫 빌드 때 인터넷(RDS 인증서 묶음). 원격 DB나 AWS는 부르지 않는다.
비밀번호가 켜진 TLS PostgreSQL 17을 전용 네트워크에 띄우고, 실제 이미지를 그 네트워크에서 실행한다.
호스트 포트는 열지 않는다. 컨테이너·네트워크·이미지 이름은 meg363으로 시작하고, 끝나면 여기서 만든 것만 지운다.
"""

import base64
import hashlib
import io
import os
import re
import shlex
import subprocess
import sys
import tarfile
import time
import unittest
import uuid
from pathlib import Path

DB = Path(__file__).resolve().parents[1]
BASE = re.search(r"^FROM (postgres:\S+)", (DB / "Dockerfile").read_text(encoding="utf-8"), re.M).group(1)
RUN = f"{os.environ.get('DB_JOB_TEST_PREFIX', 'meg363')}-{uuid.uuid4().hex[:8]}"
SERVER, JOBS, HOST = f"{RUN}-db", f"{RUN}-job", "aurora.meg363.test"
OWNER_PW, BACKUP_PW = f"ownerpw{uuid.uuid4().hex}", f"backuppw{uuid.uuid4().hex}"
ROW = "row-content-marker"  # 로그에 나오면 안 되는 행 내용
BASELINE = sorted(p.name for p in (DB / "migrations").glob("*.sql"))
ENV = {"DB_ENV": "stg", "DB_HOST": HOST, "DB_OWNER_PASSWORD": OWNER_PW, "DB_BACKUP_PASSWORD": BACKUP_PW}
JOB = "/opt/db-job"
X_FILE = f"{JOB}/migrations/29990101000000_x.sql"

# 문자열이나 주석처럼 보이지만 psql은 실행하는 commit. 모두 public.x를 확정한다.
_X = "create table public.x (id int);\n"
HIDDEN_COMMITS = {
    "nested comment": _X + "/* /* */ ' */ commit; --'",
    "dollar in a name": _X + "select 1 as a$b$; commit; select 2 as a$b$;",
    "E string continued on the next line": _X + "select e'a'\n'\\'' ; commit; --'",
    "standard_conforming_strings off": _X + "set standard_conforming_strings = off;\nselect '\\'' ; commit; --'",
    "BOM": "\ufeffcommit;\n" + _X,
    "CR ends a line comment": _X + "-- c\rcommit;",
    "COPY data": _X + "create table public.c (v text);\ncopy public.c from stdin;\n'\n\\.\ncommit; --'",
    # \udc95는 archive가 바이트 0x95로 쓴다. SJIS에서 0x95 0x5C는 한 글자라 \가 따옴표를 가리지 않는다.
    "SET NAMES": _X + "set names 'SJIS';\nselect e'\udc95\\' ; commit; --'",
}

# 시험용 인증 기관과, HOST 이름의 서버 인증서를 컨테이너 안에서 만든다.
SERVER_START = f"""
set -e; mkdir /tls; cd /tls
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=meg363-ca -keyout ca.key -out ca.pem
openssl req -newkey rsa:2048 -nodes -subj /CN={HOST} -keyout server.key -out server.csr
printf 'subjectAltName=DNS:{HOST}' > ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile ext -out server.pem
chown postgres server.key; chmod 600 server.key
exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.pem -c ssl_key_file=/tls/server.key
"""


class Shell:
    """컨테이너마다 열어 두는 bash 하나. docker exec는 부를 때마다 1초쯤 걸려 명령마다 새로 부르지 않는다."""

    opened = {}

    def __init__(self, container):
        self.process = subprocess.Popen(["docker", "exec", "-i", container, "bash"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL)

    def run(self, command, data):
        script = (f"base64 -d <<'@' >/tmp/shell.in\n{base64.encodebytes(data).decode()}@\n"
                  f"timeout 300 {shlex.join(command)} </tmp/shell.in >/tmp/shell.out 2>/tmp/shell.err\n"
                  "echo $? $(stat -c %s /tmp/shell.out /tmp/shell.err); cat /tmp/shell.out /tmp/shell.err\n")
        self.process.stdin.write(script.encode())
        self.process.stdin.flush()
        header = self.process.stdout.readline().split()
        if len(header) != 3:
            raise AssertionError("the container shell was lost")
        code, out, err = map(int, header)
        output = self.process.stdout.read(out + err)
        return subprocess.CompletedProcess(command, code, output[:out], output[out:])

    @classmethod
    def exec(cls, *args, input=b""):
        """docker exec의 인자(-i, -u root, -e 이름=값, 컨테이너, 명령)를 그대로 받는다. 컨테이너의 기본 사용자는 모두 root다."""
        args, variables = list(args), []
        while args[0].startswith("-"):
            option = args.pop(0)
            if option == "-e":
                variables.append(args.pop(0))
            elif option == "-u":
                assert args.pop(0) == "root"
            else:
                assert option == "-i", option
        container, *command = args
        if container not in cls.opened:
            cls.opened[container] = cls(container)
        return cls.opened[container].run(["env", *variables, *command], input)

    @classmethod
    def close_all(cls):
        for shell in cls.opened.values():
            shell.process.kill()
            shell.process.communicate()
        cls.opened.clear()


def docker(*args, check=True, **kwargs):
    if args[0] == "exec":
        result = Shell.exec(*args[1:], **kwargs)
    else:
        result = subprocess.run(["docker", *args], capture_output=True, timeout=300, **kwargs)
    if check and result.returncode:
        raise AssertionError(f"docker {args[0]}: {result.stderr.decode(errors='replace')}")
    return result


def sql(database, query):
    """시험 준비와 확인용. 서버 컨테이너 안에서 슈퍼유저로 접속한다."""
    result = docker("exec", "-i", SERVER, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database,
                    input=query.encode())
    return result.stdout.decode().strip()


def cluster_sql(name):
    return (DB / "migrations" / "cluster" / name).read_text(encoding="utf-8").replace("{{env}}", "stg")


# 작업 컨테이너 하나를 이미지 원본 상태로 되돌린 뒤 파일을 넣고, 이미지의 사용자로 진입점을 실행한다.
# 실행마다 컨테이너를 새로 만들면 시험이 몇 분 걸린다. 실제 진입점은 test_image_and_arguments가 docker run으로 확인한다.
RESET = "rm -rf /opt/db-job /work/*; cp -a /original /opt/db-job; tar -x -C /; "
EXEC = f'export HOME=/var/lib/postgresql; exec setpriv --reuid=postgres --regid=postgres --clear-groups {JOB}/db-job.sh "$@"'


def archive(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for path, content in files.items():
            content = content.encode(errors="surrogateescape") if isinstance(content, str) else content
            info = tarfile.TarInfo(path.lstrip("/"))
            info.size, info.mode, info.uid, info.gid = len(content), 0o755 if path.endswith(".sh") else 0o644, 999, 999
            tar.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


def options(env):
    return [arg for key, value in {**ENV, **(env or {})}.items() for arg in ("-e", f"{key}={value}")]


class JobCase(unittest.TestCase):
    """서버와 작업 컨테이너를 띄우고 작업을 실행하는 도구. test_data_move.py도 쓴다."""

    maxDiff = None

    @classmethod
    def setUpClass(cls):
        cls.addClassCleanup(docker, "network", "rm", RUN, check=False)
        cls.addClassCleanup(docker, "image", "rm", RUN, check=False)
        cls.addClassCleanup(docker, "rm", "-f", "-v", SERVER, JOBS, check=False)
        cls.addClassCleanup(Shell.close_all)
        docker("build", "-q", "-t", RUN, str(DB))
        docker("network", "create", "--internal", RUN)
        docker("run", "-d", "--init", "--name", JOBS, "--network", RUN, "-u", "root", "--entrypoint", "bash", RUN,
               "-c", f"cp -a {JOB} /original; exec sleep infinity")
        docker("run", "-d", "--name", SERVER, "--network", RUN, "--network-alias", HOST, "--network-alias", "wrong.meg363.test",
               "-e", f"POSTGRES_PASSWORD={uuid.uuid4().hex}", "--entrypoint", "bash", BASE, "-c", SERVER_START)
        for _ in range(60):
            # 초기화용 임시 서버는 TCP를 열지 않으므로 TCP로 확인한다.
            if docker("exec", SERVER, "pg_isready", "-h", "127.0.0.1", check=False).returncode == 0:
                break
            time.sleep(0.5)
        else:
            raise AssertionError("PostgreSQL did not start")
        cls.ca = docker("exec", SERVER, "cat", "/tls/ca.pem").stdout
        sql("postgres", cluster_sql("00_roles.sql"))
        sql("postgres", f"alter role cs_owner_stg password '{OWNER_PW}'; alter role cs_backup_stg password '{BACKUP_PW}';")

    def setUp(self):
        sql("postgres", "drop database if exists cs_stg with (force);")
        sql("postgres", cluster_sql("01_database.sql"))

    def job(self, *command, files=None, env=None, ca=None):
        """작업을 한 번 실행한다. files는 이미지의 파일을 덮거나 더한다."""
        files = {f"{JOB}/rds-ca.pem": ca or self.ca, **(files or {})}
        return self.check(docker("exec", "-i", "-u", "root", *options(env), JOBS, "bash", "-c", RESET + EXEC, "job", *command,
                                 input=archive(files), check=False))

    def check(self, result):
        output = (result.stdout + result.stderr).decode()
        # AC-4: 모든 실행의 로그 전체를 검사한다. DB 서버 주소와 IP, 비밀번호, 접속 문자열, 행 내용.
        for secret in (OWNER_PW, BACKUP_PW, "wrong-password", HOST, "wrong.meg363.test", ROW, "postgres://", "postgresql://", "password="):
            self.assertNotIn(secret, output)
        self.assertNotRegex(output, r"\b\d+\.\d+\.\d+\.\d+\b")
        self.assertNotRegex(output, r"DETAIL|CONTEXT|STATEMENT")
        return result.returncode, output

    def migrate_each(self, steps, files=None):
        """steps의 (파일 이름, 내용)을 하나씩 더하며 migrate를 이어서 실행한다. docker exec 한 번으로 끝내 빠르다."""
        files = {f"{JOB}/rds-ca.pem": self.ca, **(files or {})}
        files |= {f"/work/steps/{i:03}/{name}": body for i, (name, body) in enumerate(steps)}
        loop = (f"for step in /work/steps/*; do cp $step/* {JOB}/migrations/; code=0; "
                f'(set -- migrate; {EXEC}) 2>&1 || code=$?; echo "@@$code@@"; done')
        result = docker("exec", "-i", "-u", "root", *options(None), JOBS, "bash", "-c", RESET + loop, input=archive(files))
        parts = re.split(r"@@(\d+)@@\n", result.stdout.decode())
        self.assertEqual((len(parts), parts[-1]), (2 * len(steps) + 1, ""), result.stdout.decode())
        for i in range(len(steps)):
            yield self.check(subprocess.CompletedProcess([], int(parts[2 * i + 1]), parts[2 * i].encode(), b""))

    def ok(self, *command, **kwargs):
        code, output = self.job(*command, **kwargs)
        self.assertEqual(code, 0, output)
        return output

    def fails(self, *command, **kwargs):
        code, output = self.job(*command, **kwargs)
        self.assertEqual(code, 1, output)
        return output

    def history(self):
        return sql("cs_stg", "select filename, sha256, applied_at, applied_by from db_job.schema_migrations order by 1;")

    def structure(self):
        dump = docker("exec", SERVER, "pg_dump", "-U", "postgres", "--schema-only", "cs_stg").stdout.decode()
        return re.sub(r"(?m)^\\(un)?restrict .*$", "", dump)  # 실행마다 다른 임의 값


class JobTest(JobCase):
    # --- AC-1 ---

    def test_second_run_changes_nothing(self):
        self.assertIn(f"남음: {len(BASELINE)}개", self.ok("status"))
        self.assertEqual(sql("cs_stg", "select to_regnamespace('db_job') is null;"), "t", "status must not write")
        first = self.ok("migrate")
        self.assertEqual([line.split()[1] for line in first.splitlines() if line.startswith("적용: ")], BASELINE)
        history, structure = self.history(), self.structure()
        for name, line in zip(BASELINE, history.splitlines(), strict=True):
            digest = hashlib.sha256((DB / "migrations" / name).read_bytes()).hexdigest()
            self.assertTrue(line.startswith(f"{name}|{digest}|") and line.endswith("|cs_owner_stg"), line)
        self.assertIn("적용할 파일이 없다", self.ok("migrate"))
        self.assertEqual((self.history(), self.structure()), (history, structure))
        self.assertIn("남음: 0개", self.ok("status"))
        # 앱 역할은 이력을 볼 수 없다.
        self.assertEqual(sql("cs_stg", "select has_schema_privilege('cs_api_stg', 'db_job', 'usage');"), "f")

    def test_two_jobs_at_once_apply_once(self):
        slow = {f"{JOB}/migrations/29990101000000_slow.sql": "create table public.slow (id int); select pg_sleep(2);"}
        self.ok("status", files=slow)  # 파일만 넣어 둔다.
        workers = [subprocess.Popen(["docker", "exec", "-u", "root", *options(None), JOBS, "bash", "-c", EXEC, "job", "migrate"],
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT) for _ in range(2)]
        results = []
        for worker in workers:
            output = worker.communicate(timeout=60)[0]
            results.append(self.check(subprocess.CompletedProcess([], worker.returncode, output, b"")))
        self.assertEqual(sorted(code for code, _ in results), [0, 1], results)
        self.assertIn("같은 파일을 다른 실행이 먼저 적용했다", "".join(output for _, output in results))
        self.assertEqual(sql("cs_stg", "select count(*) from db_job.schema_migrations where filename like '%slow.sql';"), "1")

    # --- AC-2 ---

    def test_failed_file_is_rolled_back_and_not_recorded(self):
        files = {
            f"{JOB}/migrations/29990101000000_good.sql": "create table public.good (id int);",
            f"{JOB}/migrations/29990102000000_bad.sql":
                "create table public.half (id int primary key);\ninsert into public.half values (1);\ninsert into public.half values (1);",
            f"{JOB}/migrations/29990103000000_later.sql": "create table public.later (id int);",
        }
        output = self.fails("migrate", files=files)
        self.assertIn("실패: 29990102000000_bad.sql", output)
        self.assertIn("SQLSTATE 23505 (파일 3번째 줄에서 끝나는 문장)", output)
        tables = "select to_regclass('public.good') is not null, to_regclass('public.half') is null, to_regclass('public.later') is null;"
        self.assertEqual(sql("cs_stg", tables), "t|t|t")
        self.assertEqual(sql("cs_stg", "select filename from db_job.schema_migrations order by 1;").splitlines(),
                         [*BASELINE, "29990101000000_good.sql"])
        # 고친 뒤 다시 실행하면 남은 파일부터 이어진다.
        files[f"{JOB}/migrations/29990102000000_bad.sql"] = "create table public.half (id int);"
        self.ok("migrate", files=files)
        self.assertEqual(sql("cs_stg", tables), "t|f|f")

    def test_failure_at_commit_is_rolled_back(self):
        self.fails("migrate", files={f"{JOB}/migrations/29990101000000_deferred.sql":
                   "create table public.a (id int unique deferrable initially deferred); insert into public.a values (1), (1);"})
        self.assertEqual(sql("cs_stg", "select to_regclass('public.a') is null;"), "t")
        self.assertEqual(sql("cs_stg", "select count(*) from db_job.schema_migrations;"), str(len(BASELINE)))

    def test_statement_that_cannot_run_in_a_transaction_stops(self):
        output = self.fails("migrate", files={f"{JOB}/migrations/29990101000000_db.sql":
                            "create table public.half (id int);\ncreate database cs_extra;"})
        self.assertIn("SQLSTATE 25001", output)
        self.assertEqual(sql("cs_stg", "select to_regclass('public.half') is null;"), "t")

    def test_files_that_control_the_transaction_are_refused_before_anything_runs(self):
        plain = ("commit;", "-- c\nCOMMIT AND CHAIN;", "select 1; /* x */ rollback;", "begin;", "end;", "start  transaction;",
                 "savepoint s;", "\\! id", "select 1 \\gexec", "select 'it''s'; commit;", "select $a$ ; $a$; commit;",
                 r"select e'\'; commit; --';" + "\nabort;", "select :'x';", "select 'open", "select $1$a$;",
                 "SET /* x */ LOCAL\nNAMES 'SJIS';", "set session names default;")
        bodies = [*(f"create table public.x (id int);\n{statement}\n" for statement in plain), *HIDDEN_COMMITS.values()]
        results = self.migrate_each([(Path(X_FILE).name, body) for body in bodies])
        for body, (code, output) in zip(bodies, results, strict=True):
            with self.subTest(body):
                self.assertEqual(code, 1, output)
                self.assertIn("29990101000000_x.sql 에 쓸 수 없는 것이 있다", output)
        # 하나라도 실행됐으면 이력 스키마가 생긴다.
        self.assertEqual(sql("cs_stg", "select to_regnamespace('db_job') is null;"), "t")

    def test_hidden_commit_is_never_reported_as_rolled_back(self):
        """검사가 놓쳤다고 가정하고(검사를 끈 스크립트) 실행 뒤의 판단만 본다."""
        script = (DB / "job" / "db-job.sh").read_text(encoding="utf-8")
        check = 'reason=$(render "$name" | reject_reason)'
        self.assertEqual(script.count(check), 1)
        unchecked = {f"{JOB}/db-job.sh": script.replace(check, "reason=$(true)")}
        cases = {f"{name}, then error": f"{body}\nselect 1/0;" for name, body in HIDDEN_COMMITS.items()}
        cases |= {"commit, no error": "create table public.x (id int);\ncommit;\ncreate table public.y (id int);",
                  "commit and begin": "create table public.x (id int);\ncommit;\nbegin;",
                  "forged transaction id": "create table public.x (id int);\ncommit;\nbegin;\n"
                                           "select set_config('db_job.xid', pg_current_xact_id()::text, false);",
                  # 이력은 취소되고 뒤의 표만 남는다. 이력만 보면 "모두 취소"로 잘못 안다.
                  "rollback": "rollback;\ncreate table public.x (id int);\nselect 1/0;"}
        # 확정된 파일은 이력에 남으므로 파일과 표 이름을 사례마다 다르게 한다. 이력에 없는 rollback은 마지막이다.
        steps = [(f"299901{i + 1:02}000000_x.sql", body.replace("public.x", f"public.x{i}")) for i, body in enumerate(cases.values())]
        results = list(self.migrate_each(steps, files=unchecked))
        committed = sql("cs_stg", "select relname from pg_class where relname ~ '^x[0-9]+$';").split()
        self.assertEqual(sorted(committed), sorted(f"x{i}" for i in range(len(cases))), "test setup: every x must be committed")
        for name, (code, output) in zip(cases, results, strict=True):
            with self.subTest(name):
                self.assertEqual(code, 1, output)
                self.assertIn("확정됐을 수 있다", output)
                self.assertNotIn("모두 취소", output)
                self.assertIn("이 파일이 없다" if name == "rollback" else "이 파일이 있다", output)

    def test_connection_lost_around_commit(self):
        self.ok("migrate")
        waiting = "select count(*) from pg_stat_activity where usename = 'cs_owner_stg' and wait_event = '{}';"
        kill = "select count(pg_terminate_backend(pid)) from pg_stat_activity where usename = 'cs_owner_stg';"
        # 확정 전에 끊긴다: 지연 트리거가 COMMIT 처리 안에서 기다린다.
        before = """create table public.x (id int);
            create function public.wait() returns trigger language plpgsql as $$ begin perform pg_sleep(60); return null; end $$;
            create constraint trigger wait after insert on public.x deferrable initially deferred for each row execute function public.wait();
            insert into public.x values (1);"""
        # 확정한 뒤 응답 전에 끊긴다: 없는 대기 서버의 확인을 기다린다.
        after = "set local synchronous_commit = on; create table public.x (id int);"
        self.addCleanup(sql, "postgres", "alter system reset synchronous_standby_names;")
        self.addCleanup(sql, "postgres", "alter role cs_owner_stg login;")
        for name, body, event, prepare in (("before", before, "PgSleep", ""), ("after", after, "SyncRep", ""),
                                           ("after, no reconnect", after, "SyncRep", "alter role cs_owner_stg nologin;")):
            with self.subTest(name):
                self.setUp()
                sql("postgres", "alter database cs_stg set synchronous_commit = local;")
                if event == "SyncRep":
                    sql("postgres", "alter system set synchronous_standby_names = 'missing';\nselect pg_reload_conf();")
                self.job("status", files={X_FILE: body})  # 파일만 넣어 둔다.
                worker = subprocess.Popen(["docker", "exec", "-u", "root", *options(None), JOBS, "bash", "-c", EXEC, "job", "migrate"],
                                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                try:
                    for _ in range(100):
                        if sql("postgres", waiting.format(event)) == "1":
                            break
                        time.sleep(0.1)
                    else:
                        self.fail("the job did not reach the commit")
                    sql("postgres", "set synchronous_commit = local;\n" + prepare + kill)
                finally:
                    output = worker.communicate(timeout=60)[0]
                    sql("postgres", "set synchronous_commit = local;\nalter role cs_owner_stg login;")
                    sql("postgres", "alter system reset synchronous_standby_names;\nselect pg_reload_conf();")
                code, output = self.check(subprocess.CompletedProcess([], worker.returncode, output, b""))
                self.assertEqual(code, 1)
                self.assertEqual(sql("cs_stg", "select to_regclass('public.x') is not null;"), "f" if name == "before" else "t")
                expected = {"before": "모두 취소됐고 이력에도 없다", "after": "이력: 이 파일이 있다", "after, no reconnect": "다시 조회하지 못했다"}[name]
                self.assertIn(expected, output)
                self.assertEqual("확정됐을 수 있다" in output, name != "before", output)

    def test_failed_connection_is_told_apart_from_a_lost_one(self):
        # 첫 파일이 새 접속을 막아, 다음 파일의 트랜잭션만 접속하지 못한다.
        files = {f"{JOB}/migrations/29990101000000_a.sql": "alter database cs_stg connection limit 0;",
                 f"{JOB}/migrations/29990102000000_b.sql": "create table public.b (id int);"}
        output = self.fails("migrate", files=files)
        self.assertIn("적용: 29990101000000_a.sql", output)
        self.assertIn("실패: 29990102000000_b.sql", output)
        self.assertIn("아무것도 보내지 않았다", output)
        self.assertNotIn("확정됐을 수 있다", output)
        self.assertEqual(sql("cs_stg", "select to_regclass('public.b') is null;"), "t")

        # 접속한 뒤 첫 결과를 받기 전에 끊기면 종료 코드와 빈 출력은 같다. 때를 맞추기 어려워 psql이 남기는 문구로 흉내 낸다.
        self.setUp()
        script = (DB / "job" / "db-job.sh").read_text(encoding="utf-8")
        call = '  db -1 -At -v QUIET=off -o "$tmp/out" \\\n'
        self.assertEqual(script.count(call), 1)
        lost = "  lost() { echo 'psql: error: connection to server was lost' >\"$tmp/err\"; return 2; }\n  lost \\\n"
        output = self.fails("migrate", files={f"{JOB}/db-job.sh": script.replace(call, lost)})
        self.assertIn("연결이 끊겼다", output)
        self.assertIn("확정됐을 수 있다", output)
        self.assertNotIn("보내지 않았다", output)

    def test_transaction_words_inside_bodies_strings_and_comments_are_allowed(self):
        self.ok("migrate", files={f"{JOB}/migrations/29990101000000_ok.sql": """
            -- commit; \\q
            create function public.f() returns int language plpgsql as $f$ begin; perform 1; return 1; end; $f$;
            /* ' commit; */ select '; commit; \\ ', e'\\'; commit;', 1 as "; end", date '2026-01-01', (array[1,2])[1:2], '1'::int;
            create table public.n (names text); update public.n set names = 'a'; set local work_mem = '8MB';
            do $$ begin execute $q$ select '$$x' $q$; end $$;""".replace("begin;", "begin").replace("$$x", "$x")})

    # --- AC-3 ---

    def test_changed_or_missing_applied_file_stops_everything(self):
        self.ok("migrate")
        before = self.history(), self.structure()
        new = {f"{JOB}/migrations/29990101000000_new.sql": "create table public.new_table (id int);"}
        changed = {**new, f"{JOB}/migrations/{BASELINE[0]}": (DB / "migrations" / BASELINE[0]).read_bytes() + b"-- changed\n"}
        for command in ("migrate", "status"):
            output = self.fails(command, files=changed)
            self.assertIn(f"내용이 바뀌었다: {BASELINE[0]}", output)
        self.assertEqual((self.history(), self.structure()), before)
        # 이미지가 DB보다 오래된 경우: 적용한 파일이 이미지에 없다.
        self.ok("migrate", files=new)
        self.assertIn("이미지에 없다: 29990101000000_new.sql", self.fails("migrate"))

    # --- AC-4 --- (모든 시험이 finish에서 로그를 검사한다. 여기서는 새기 쉬운 경우를 일부러 만든다.)

    def test_row_content_never_reaches_the_log(self):
        cases = {
            "unique": f"create table public.t (v text primary key); insert into public.t values ('{ROW}'), ('{ROW}');",
            "cast": f"select '{ROW}'::int;",
            "raise": f"do $$ begin raise exception '{ROW}' using detail = '{ROW}', hint = '{ROW}'; end $$;",
            "multiline": f"do $$ begin raise exception E'x\\nERROR:  {ROW}\\npsql:a:1: ERROR:  {ROW}'; end $$;",
        }
        for name, statement in cases.items():
            with self.subTest(name):
                self.assertIn("SQLSTATE", self.fails("migrate", files={f"{JOB}/migrations/29990101000000_{name}.sql": statement}))
        # 성공하는 파일의 조회 결과와 알림도 나오지 않는다.
        self.ok("migrate", files={f"{JOB}/migrations/29990101000000_out.sql":
                f"set client_min_messages = debug1; select '{ROW}'; do $$ begin raise notice '{ROW}'; raise warning '{ROW}'; end $$;"})

    def test_connection_failures_are_classified_without_details(self):
        self.assertIn("비밀번호가 맞지 않는다", self.fails("migrate", env={"DB_OWNER_PASSWORD": "wrong-password"}))
        self.assertIn("비밀번호가 비어 있다", self.fails("migrate", env={"DB_OWNER_PASSWORD": ""}))
        self.assertIn("닿지 못했다", self.fails("migrate", env={"DB_HOST": "missing.meg363.test"}))
        sql("postgres", "drop database cs_stg with (force);")
        self.assertIn("DB가 없거나", self.fails("migrate"))

    def test_server_certificate_is_verified(self):
        self.assertIn("인증서", self.fails("migrate", env={"DB_HOST": "wrong.meg363.test"}))  # 이름이 다르다
        real_bundle = docker("run", "--rm", "--entrypoint", "cat", RUN, f"{JOB}/rds-ca.pem").stdout
        self.assertIn("인증서", self.fails("migrate", ca=real_bundle))  # 이 서버를 서명하지 않은 기관
        # 밖에서 넣은 libpq 설정으로 검증을 끌 수 없다.
        self.assertIn("인증서", self.fails("migrate", ca=real_bundle, env={"PGSSLMODE": "require", "PGSSLROOTCERT": "/dev/null"}))

    def test_image_and_arguments(self):
        config = docker("image", "inspect", RUN, "--format", "{{json .Config}}").stdout.decode()
        self.assertIn('"User":"postgres"', config)
        history = docker("history", "--no-trunc", RUN).stdout.decode()
        for secret in (OWNER_PW, BACKUP_PW):
            self.assertNotIn(secret, config + history)
        for command in (("unknown",), ("restore",), ("restore", "../etc/passwd"), ("verify", "missing"), ("migrate", "extra")):
            with self.subTest(command):
                self.fails(*command)
        self.fails("migrate", env={"DB_ENV": "dev"})
        # 이미지를 그대로 실행한다. 기본 명령은 status이고, 이미지에 든 실제 RDS 인증서로는 시험 서버를 믿지 않는다.
        code, output = self.check(docker("run", "--rm", "--network", RUN, *options(None), RUN, check=False))
        self.assertEqual(code, 1)
        self.assertIn("작업: status, 환경: stg", output)
        self.assertIn("인증서", output)

    # --- 복원과 대조 ---

    def test_restore_and_verify(self):
        self.ok("migrate")
        user = uuid.uuid4()
        sql("cs_stg", f"""insert into public.profiles (user_id, role) values ('{user}', 'member');
          insert into public.subjects (name) values ('{ROW}');
          insert into public.notes (title, body_markdown) values ('{ROW}', E'a\\tb\\n\\\\.');
          insert into public.notes (title, parent_note_id) values ('child', 1);
          insert into public.note_subjects values (1, 1);""")
        source = self.ok("verify")
        self.assertRegex(source, r"(?m)^notes\|2\|[0-9a-f]{32}$")
        self.assertRegex(source, r"(?m)^reports\|0\|-$")
        dump = docker("exec", SERVER, "pg_dump", "-U", "postgres", "-Fc", "--data-only", "--schema=public", "cs_stg").stdout

        self.assertIn("아무것도 보내지 않았다", self.fails("restore", "d.dump", files={"/work/d.dump": dump}, env={"DB_HOST": "missing.meg363.test"}))
        # 비어 있지 않으면 덮어쓰지 않는다.
        self.assertIn("비어 있지 않다", self.fails("restore", "d.dump", files={"/work/d.dump": dump}))
        self.assertEqual(sql("cs_stg", "select count(*) from public.notes;"), "2")

        self.setUp()
        self.ok("migrate")
        self.fails("restore", "d.dump", files={"/work/d.dump": dump[: len(dump) // 2]})
        # 중간에 행이 거부되면 모두 취소되고, COPY가 붙이는 행 내용은 로그에 없다.
        sql("cs_stg", f"alter table public.subjects add constraint no_marker check (name <> '{ROW}');")
        self.assertIn("SQLSTATE 23514", self.fails("restore", "d.dump", files={"/work/d.dump": dump}))
        self.assertEqual(sql("cs_stg", "select (select count(*) from public.notes) + (select count(*) from public.profiles);"), "0")
        sql("cs_stg", "alter table public.subjects drop constraint no_marker;")

        self.ok("restore", "d.dump", files={"/work/d.dump": dump})
        self.assertIn("대조 일치", self.ok("verify", "source.txt", files={"/work/source.txt": source}))
        self.assertEqual(sql("cs_stg", "insert into public.notes (title) values ('next') returning id;"), "3")
        output = self.fails("verify", "source.txt", files={"/work/source.txt": source})
        self.assertIn("다른 표:\n  notes\n", output)


def run_in_parallel(groups=int(os.environ.get("DB_JOB_TEST_GROUPS", "3"))):  # 묶음마다 컨테이너가 두 개 뜬다
    """시험을 나눠 프로세스마다 전용 서버에서 동시에 돌린다. 한 묶음이라도 실패하면 1을 돌려준다."""
    docker("build", "-q", str(DB))  # 묶음들이 같은 빌드 캐시를 쓰게 먼저 한 번 만든다.
    names = [f"JobTest.{name}" for name in unittest.defaultTestLoader.getTestCaseNames(JobTest)]
    workers = [subprocess.Popen([sys.executable, "-X", "utf8", __file__, "-v", *names[i::groups]],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT) for i in range(groups)]
    outputs = [worker.communicate()[0].decode("utf-8", "replace") for worker in workers]
    print("\n".join(outputs))
    print(f"시험 {len(names)}개, 실패한 묶음 {sum(worker.returncode != 0 for worker in workers)}개")
    return int(any(worker.returncode for worker in workers))


if __name__ == "__main__":
    if len(sys.argv) > 1:
        unittest.main()
    sys.exit(run_in_parallel())

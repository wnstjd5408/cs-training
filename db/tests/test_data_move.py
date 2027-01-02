"""Supabase → Aurora 데이터 이전(load·move·verify·empty-target·drop-import) 시험 (MEG-365 AC-1~4). AC-5는 test_freeze.py다.

실행(저장소 루트): python -X utf8 db/tests/test_data_move.py (하나만: … -v MoveTest.<시험 이름>)
필요한 것: Docker, 첫 빌드 때 인터넷(RDS 인증서 묶음). 원격 DB나 AWS는 부르지 않는다. 합성 데이터(move_seed.sql)만 쓴다.
컨테이너는 test_db_job.py와 같은 방식으로 두 개만 띄운다. 이름은 meg365로 시작하고, 끝나면 여기서 만든 것만 지운다.

원본은 supabase/migrations를, 대상은 db/migrations를 적용한 DB다. 원본 DB는 정렬 규칙·시간대·날짜·숫자 표시 설정과
일부 표의 열 순서를 일부러 대상과 다르게 둔다. 시험마다 준비해 둔 DB를 복제해 쓴다.

파일 가져오기(MEG-370 AC-1·2)는 이미지의 실제 AWS CLI로 같은 네트워크의 가짜 S3(fake_s3.py, python:3.12-slim)에서 받는다.
"""

import hashlib
import os
import re
import subprocess
import time
import unittest
from pathlib import Path

os.environ.setdefault("DB_JOB_TEST_PREFIX", "meg365")
import test_db_job as base  # noqa: E402
from test_db_job import DB, JOB, ROW, RUN, SERVER, docker, sql  # noqa: E402

A, B, C = (f"{x * 8}-aaaa-4aaa-8aaa-{x * 12}" for x in "abc")
OLD = {"A": A, "B": B, "C": C}
NEW = {A: "11111111-1111-4111-9111-111111111111", B: "22222222-2222-4222-9222-222222222222", C: "33333333-3333-4333-9333-333333333333"}
DELETED = "dddddddd-aaaa-4aaa-8aaa-dddddddddddd"  # 계정이 지워져 대응표에 없는 사용자
MAPPING = "old_id,new_id\n" + "".join(f"{old},{new}\n" for old, new in NEW.items())
SEED = (DB / "tests" / "move_seed.sql").read_text(encoding="utf-8")
CHECKSUMS = (DB / "job" / "checksums.sql").read_bytes()


def mark(mapping, env="stg"):
    """import_accounts verify --mark가 쓰는 환경 표지(backend/tests/test_import_accounts.py가 형식을 확인한다)"""
    return f"{env} {hashlib.sha256(mapping.encode()).hexdigest()}\n"


S3, S3_HOST, BUCKET = f"{RUN}-s3", "s3.meg370.test", "meg370-secret-bucket"
S3_ENV = {"DUMP_BUCKET": BUCKET, "AWS_REGION": "ap-northeast-2", "AWS_ENDPOINT_URL": f"http://{S3_HOST}",
          "AWS_ACCESS_KEY_ID": "test-only", "AWS_SECRET_ACCESS_KEY": "test-only"}
FILES = {"/work/mapping.csv": MAPPING, "/work/mapping-env.txt": mark(MAPPING)}

# Supabase가 새 객체에 자동으로 주는 권한까지 흉내 낸다(로컬 Supabase 이미지의 pg_default_acl).
SOURCE_SETUP = """
create role anon; create role authenticated; create role service_role bypassrls;
"""
SOURCE_SCHEMA = """
create schema auth; create table auth.users (id uuid primary key, encrypted_password text);
grant usage on schema public to anon, authenticated, service_role;
"""
# 대상과 다른 순서로 만들어도(열을 지웠다 다시 더함) 같은 체크섬이 나와야 한다.
REORDER = """
alter table public.storage_delete_jobs drop column last_error_kind;
alter table public.storage_delete_jobs add column last_error_kind text;
alter table public.glossary_images drop column storage_path;
alter table public.glossary_images add column storage_path text not null;
"""
SOURCE_SETTINGS = """
alter database {db} set timezone = 'Asia/Seoul'; alter database {db} set datestyle = 'SQL, DMY';
alter database {db} set extra_float_digits = 0; alter database {db} set bytea_output = 'escape';
"""


def tables(database):
    return sql(database, "select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname collate \"C\";").split()


def pg_dump(database, *args):
    return docker("exec", SERVER, "pg_dump", "-U", "postgres", "-Fc", "--data-only", *(args or ("--schema=public",)), database).stdout


def source_checksums(database):
    """사람이 Supabase에서 하는 것과 같이 checksums.sql을 psql로 읽기 전용으로 실행한다."""
    return docker("exec", "-i", "-e", "PGOPTIONS=-c default_transaction_read_only=on", SERVER, "psql", "-X", "-qAt", "-U", "postgres",
                  "-d", database, "-f", "-", input=CHECKSUMS).stdout.decode()


def rows(database):
    """표마다 모든 행을 {열: 글자} 글자로 읽는다. 체크섬 SQL과 따로 만든 대조다. 열은 이름순으로 놓는다."""
    query = """set timezone = 'UTC'; set datestyle = 'ISO, YMD'; set extra_float_digits = 1;
      select format('select %L || e''\\t'' || jsonb_build_object(%s)::text from public.%I;', c.relname,
                    string_agg(format('%L, %I::text', a.attname, a.attname), ', '), c.relname)
        from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' group by c.relname \\gexec"""
    found = {name: [] for name in tables(database)}
    for line in sql(database, query).splitlines():
        name, row = line.split("\t", 1)
        found[name].append(row)
    return {name: sorted(lines) for name, lines in found.items()}


def sequences(database):
    query = """select format('select %L, last_value, is_called from public.%I;', relname, relname) from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'S' order by relname collate "C" \\gexec"""
    return {name: int(last) + (called == "t") for name, last, called in (line.split("|") for line in sql(database, query).splitlines())}


class MoveTest(base.JobCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        sql("postgres", "alter system set fsync = off;\nselect pg_reload_conf();")  # 버릴 DB라 디스크에 확정하지 않는다.
        sql("postgres", base.cluster_sql("01_database.sql"))
        runner = cls("run_setup")
        runner.ok("migrate")
        cls.clone("target", "cs_stg")

        sql("postgres", SOURCE_SETUP)
        sql("postgres", "create database source_empty template template0 encoding 'UTF8' locale 'C';")
        sql("source_empty", SOURCE_SCHEMA)
        for path in sorted((DB.parent / "supabase" / "migrations").glob("*.sql")):
            sql("source_empty", path.read_text(encoding="utf-8"))
        sql("source_empty", REORDER)
        cls.clone("source", "source_empty")
        sql("source", re.sub(r"\{(A|B|C|ROW)\}", lambda m: {**OLD, "ROW": ROW}[m[1]], SEED))
        sql("postgres", SOURCE_SETTINGS.format(db="source"))
        cls.dump, cls.checksums = pg_dump("source"), source_checksums("source")
        cls.source_rows, cls.source_sequences = rows("source"), sequences("source")

        cls.use("target")
        runner.ok("load", "d.dump", "mapping.csv", files={**FILES, "/work/d.dump": cls.dump})
        cls.clone("loaded", "cs_stg")

    def run_setup(self):
        """setUpClass에서 작업을 실행할 때 쓰는 빈 자리"""

    def setUp(self):
        self.use("target")

    @staticmethod
    def clone(name, template, after=""):
        owner = "cs_owner_stg" if template in ("cs_stg", "target", "loaded", "moved") else "postgres"
        sql("postgres", f"drop database if exists {name} with (force);\ncreate database {name} template {template} owner {owner};\n{after}")

    @classmethod
    def use(cls, template):
        """cs_stg를 준비해 둔 DB의 복제본으로 바꾼다. DB 접속 권한은 복제되지 않아 다시 준다."""
        grants = [line for line in base.cluster_sql("01_database.sql").splitlines() if line.startswith(("REVOKE", "GRANT"))]
        assert len(grants) == 2
        cls.clone("cs_stg", template, "\n".join(grants))

    def check(self, result):
        code, output = super().check(result)
        # 사용자 ID는 옛 것도 새 것도 로그에 나오지 않는다.
        self.assertNotRegex(output, r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-")
        return code, output

    def load(self, dump=None, mapping=MAPPING):
        return self.job("load", "d.dump", "mapping.csv", files={
            "/work/d.dump": self.dump if dump is None else dump, "/work/mapping.csv": mapping, "/work/mapping-env.txt": mark(mapping)})

    def verify(self, **kwargs):
        return self.job("verify", "source.txt", files={"/work/source.txt": self.checksums, **kwargs})

    def assert_public_untouched(self):
        self.assertEqual({name: lines for name, lines in rows("cs_stg").items() if lines}, {})
        self.assertEqual(set(sequences("cs_stg").values()), {1})

    # --- AC-1, AC-3, AC-4: 처음부터 끝까지 ---

    def test_every_row_arrives_with_new_ids(self):
        self.assertEqual([name for name, lines in self.source_rows.items() if not lines], [], "every source table needs a row")
        code, output = self.load()
        self.assertEqual(code, 0, output)
        self.assert_public_untouched()
        # 임시 스키마는 앱 역할이 볼 수 없다.
        for role in ("cs_api_stg", "cs_authenticator_stg", "public"):
            self.assertEqual(sql("cs_stg", f"select has_schema_privilege('{role}', 'cs_import', 'usage, create');"), "f")
        self.assertIn("이미 있다", self.load()[1])

        output = self.ok("move")
        counts = {name: len(lines) for name, lines in self.source_rows.items() if name != "rate_limit_counters"}
        self.assertEqual(dict(re.findall(r"(?m)^([a-z_]+)\|(\d+)$", output)), {name: str(n) for name, n in counts.items()})
        self.assertIn("옮기지 않은 표: rate_limit_counters", output)

        # AC-1: 작업의 대조와, 따로 만든 대조가 모두 맞는다.
        code, output = self.verify()
        self.assertEqual(code, 0, output)
        self.assertIn("대조 일치", output)
        self.assertIn("표 34개", output)
        self.assertIn("옮기지 않은 표: rate_limit_counters", output)
        expected = {name: sorted(re.sub("|".join(NEW), lambda m: NEW[m[0]], line) for line in lines) for name, lines in self.source_rows.items()}
        expected["rate_limit_counters"] = []
        self.assertEqual(rows("cs_stg"), expected)

        # AC-3: public 데이터 전체에 옛 ID가 없다. 대문자와 하이픈 없는 모양도 본다.
        text = docker("exec", SERVER, "pg_dump", "-U", "postgres", "--data-only", "--schema=public", "cs_stg").stdout.decode().lower()
        for old, new in NEW.items():
            self.assertNotIn(old.replace("-", ""), text.replace("-", ""))
            self.assertIn(new, text)

        # AC-4: 다음 번호가 있는 번호와 겹치지 않고, 원본에서 지운 행의 번호도 다시 쓰지 않는다.
        self.assertEqual(sequences("cs_stg"), self.source_sequences)
        self.assertEqual(self.source_sequences["notes_id_seq"], 6)
        self.assertEqual(sql("cs_stg", f"""set role cs_api_stg;
          insert into public.notes (title) values ('새 노트') returning id;
          insert into public.terms (key, label, source) values ('new', 'new', 'ai') returning id;
          select outcome, set_id, ledger_id from public.ai_claim_quiz_set('{NEW[C]}', '2026-12-31', '2026-12-30', 1, 100, 100, 0.5, 60, 3);
          """), "6\n4\nclaimed|3|6")

        # 다시 옮기지 않는다. 임시 스키마는 명령을 줄 때만 지워지고, 두 번 지워도 된다.
        before = rows("cs_stg")
        self.assertIn("비어 있지 않다", self.fails("move"))
        self.assertEqual(rows("cs_stg"), before)
        self.assertEqual(sql("cs_stg", "select to_regnamespace('cs_import') is null;"), "f")
        for _ in range(2):
            self.ok("drop-import")
        self.assertEqual(sql("cs_stg", "select to_regnamespace('cs_import') is null;"), "t")
        self.assertEqual(rows("cs_stg"), before)
        self.assertIn("load를 먼저", self.fails("move"))

    def test_sequences_of_empty_tables(self):
        self.clone("changed", "source")
        sql("changed", "delete from public.note_sources; truncate public.reports restart identity; "
                       "delete from public.note_subjects where subject_id = 1; delete from public.subjects where id = 1; alter sequence public.subjects_id_seq restart with 1;")
        self.assertEqual(self.load(pg_dump("changed"))[0], 0)
        self.ok("move")
        found = sequences("cs_stg")
        # 비웠지만 쓴 적이 있는 시퀀스는 이어서, 쓴 적 없는 시퀀스는 1부터. 원본의 시퀀스가 뒤처졌으면 가장 큰 번호의 다음부터.
        self.assertEqual((found["note_sources_id_seq"], found["reports_id_seq"], found["subjects_id_seq"]), (3, 1, 3))
        self.assertEqual(sql("cs_stg", "set role cs_api_stg; insert into public.subjects (name) values ('next') returning id;"), "3")

    # --- AC-1: 대조가 차이를 찾는다 ---

    def test_verify_finds_any_difference(self):
        self.use("loaded")
        self.ok("move")
        self.clone("moved", "cs_stg")
        a, b = NEW[A], NEW[B]
        cases = {
            "notes": "alter table public.notes disable trigger user; update public.notes set updated_at = updated_at + interval '1 microsecond' where id = 2;",
            "quiz_followups": "update public.quiz_followups set question = '' where question is null;",
            "profiles": "update public.profiles set display_name = null where display_name = 'NULL';",
            "favorites": f"update public.favorites set user_id = '{b}' where user_id = '{a}';",
            "glossary_entries": "update public.glossary_entries set updated_by = null;",
            "ai_usage_ledger": f"update public.ai_usage_ledger set idempotency_key = replace(idempotency_key, '{a}', '{b}') where id = 1;",
            "ai_turns": "update public.ai_turns set result = jsonb_set(result, '{a}', '1') where result is not null;",
            "note_subjects": "delete from public.note_subjects where note_id = 3;",
        }
        for table, change in cases.items():
            with self.subTest(table):
                self.use("moved")
                sql("cs_stg", change)
                code, output = self.verify()
                self.assertEqual(code, 1, output)
                self.assertIn(f"다른 표:\n  {table}\n", output)
                self.assertNotIn("대조 일치", output)
        with self.subTest("an old id is left"):
            self.use("moved")
            sql("cs_stg", f"update public.notes set memo = 'x{A.upper()}' where id = 2;")
            code, output = self.verify()
            self.assertEqual(code, 1, output)
            self.assertIn("notes.memo - 옛 사용자 ID가 남은 행 1개", output)
        with self.subTest("a sequence is behind"):
            self.use("moved")
            sql("cs_stg", "alter sequence public.notes_id_seq restart with 3; alter sequence public.subjects_id_seq restart with 3;")
            for command in (("verify",), ("verify", "source.txt")):
                output = self.fails(*command, files={"/work/source.txt": self.checksums})
                self.assertIn("notes.id - 다음 번호가 이미 있는 번호와 겹친다", output)
                self.assertEqual(output.count("문제: "), 1, output)  # subjects는 2번까지 있어 3이 맞다
                self.assertNotIn("대조 일치", output)
        with self.subTest("windows line endings"):
            self.use("moved")
            self.assertEqual(self.verify(**{"/work/source.txt": self.checksums.replace("\n", "\r\n")})[0], 0)

    def test_source_checksums_never_hide_rows(self):
        """RLS에 가려 0행이 되는 역할로 실행하면 값을 내지 않고 오류로 멈춘다."""
        self.clone("changed", "source")
        sql("changed", "create role limited login; grant select on all tables in schema public to limited;")
        self.addCleanup(sql, "postgres", "drop database if exists changed with (force);\ndrop role limited;")
        result = docker("exec", "-i", SERVER, "psql", "-X", "-qAt", "-U", "limited", "-d", "changed", "-f", "-", input=CHECKSUMS, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("row-level security", result.stderr.decode())
        self.assertNotRegex(result.stdout.decode(), r"\|0\|")

    # --- AC-2: 대응표 ---

    def test_a_user_missing_from_the_map_stops_before_writing(self):
        extra = f"{MAPPING}{DELETED},44444444-4444-4444-9444-444444444444\n"
        for user, places in ((A, "profiles.user_id"), (B, "ai_turns.user_id"), (C, "favorites.user_id"), (None, None)):
            with self.subTest(user):
                self.use("target")
                mapping = extra if user is None else re.sub(rf"(?m)^{user},.*\n", "", MAPPING)
                self.assertEqual(self.load(mapping=mapping)[0], 0)
                output = self.fails("move")
                self.assertIn("profiles.user_id - 대응표에만 있고 덤프에 없는 사용자 1명" if user is None
                              else f"{places} - 대응표에 없는 사용자 1명", output)
                self.assertIn("모두 취소됐다", output)
                self.assert_public_untouched()

    def test_a_bad_map_is_refused_before_connecting(self):
        lines = MAPPING.splitlines(keepends=True)
        cases = {
            "머리글이": MAPPING.replace("old_id,new_id", "old_user_id,new_user_id"),
            "머리글이 ": "\ufeff" + MAPPING,
            "비어 있다": lines[0],
            "형식이 틀린 줄이 1개": MAPPING + "\n",
            "형식이 틀린 줄이 2개": MAPPING + f"{DELETED},\nnot-a-uuid,{DELETED}\n",
            "중복된 옛 ID가 1개": MAPPING + f"{A.upper()},{DELETED}\n",
            "중복된 새 ID가 1개": MAPPING + f"{DELETED},{NEW[A]}\n",
            "옛 ID이면서 새 ID인 값이 1개": MAPPING.replace(NEW[A], B),
        }
        for message, mapping in cases.items():
            with self.subTest(message):
                code, output = self.load(mapping=mapping)
                self.assertEqual(code, 1, output)
                self.assertIn(message.strip(), output)
                self.assertIn("아무것도 넣지 않았다", output)
        self.assertEqual(sql("cs_stg", "select to_regnamespace('cs_import') is null;"), "t")

    def test_files_of_another_environment_are_refused_before_connecting(self):
        files = {**FILES, "/work/d.dump": self.dump}
        other = MAPPING.replace(NEW[C], DELETED)
        cases = {
            "대응표는 stg 환경의 것인데 이 작업은 prd": (files, {"DB_ENV": "prd"}),
            "대응표는 prd 환경의 것인데 이 작업은 stg": ({**files, "/work/mapping-env.txt": mark(MAPPING, "prd")}, {}),
            "이 대응표의 것이 아니다": ({**files, "/work/mapping.csv": other}, {}),
            "환경 표지(mapping-env.txt)가 없다": ({name: body for name, body in files.items() if not name.endswith("-env.txt")}, {}),
            "환경 표지의 형식이 다르다": ({**files, "/work/mapping-env.txt": "stg\n"}, {}),
        }
        for message, (given, env) in cases.items():
            with self.subTest(message):
                # 닿지 않는 주소를 주어도 같은 이유로 멈춘다. 접속하기 전에 본다는 뜻이다.
                output = self.fails("load", "d.dump", "mapping.csv", files=given, env={**env, "DB_HOST": "missing.meg363.test"})
                self.assertIn(message, output)
                self.assertIn("아무것도 넣지 않았다", output)
                self.assertNotIn("원인:", output)

    # --- 다시 옮기기 ---

    def test_empty_target_allows_a_second_move(self):
        self.clone("changed", "source")
        sql("changed", f"insert into auth.users values ('{DELETED}'); insert into public.profiles (user_id, role) values ('{DELETED}', 'member');"
                       "insert into public.ai_usage_ledger (user_id, kind, idempotency_key, reserved_usd, kst_date) values "
                       f"('{DELETED}', 'quiz', '{DELETED}:quiz:9:1:1', 1, '2026-10-13'); delete from auth.users where id = '{DELETED}';")
        checksums = {"/work/source.txt": source_checksums("changed")}
        self.assertEqual(self.load(pg_dump("changed"))[0], 0)
        history = "select * from db_job.schema_migrations;"
        before = sql("cs_stg", history)
        self.assertTrue(before)
        self.assertIn("move가 넣은 기록이 없다", self.fails("empty-target", "stg"))
        self.ok("move", "1")
        # 만료 대화 정리가 돌아 행이 지워진 것은 막지 않는다. 이 경우 대조가 틀려 다시 옮겨야 한다.
        sql("cs_stg", "update cs_import.ai_conversations set last_active_at = last_active_at; delete from public.ai_conversations;")
        code, output = self.verify(**checksums)
        self.assertEqual(code, 1, output)
        moved = rows("cs_stg")

        for argument in ("prd", "STG", "", "cs_stg"):
            with self.subTest(argument):
                self.assertIn("다르다. 아무것도 지우지 않았다", self.fails("empty-target", argument))
        self.assertIn("다르다", self.fails("empty-target", "stg", env={"DB_ENV": "prd"}))
        self.assertIn("사용법", self.fails("empty-target"))
        self.assertEqual(rows("cs_stg"), moved)

        output = self.ok("empty-target", "stg")
        self.assertIn("공개한 뒤에는 쓰지 않는다", output)
        self.assertRegex(output, r"(?m)^notes\|3$")
        self.assert_public_untouched()
        self.assertEqual(sql("cs_stg", history), before)
        self.assertIn("move가 넣은 기록이 없다", self.fails("empty-target", "stg"))

        # 사람이 확인한 지워진 계정 수도 처음과 같이 다시 받는다.
        self.assertIn("계정이 지워진 사용자 1명", self.fails("move"))
        self.ok("move", "1")
        code, output = self.verify(**checksums)
        self.assertEqual(code, 0, output)

        self.ok("drop-import")
        moved = rows("cs_stg")
        self.assertIn("임시 스키마 cs_import가 없다", self.fails("empty-target", "stg"))
        self.assertEqual(rows("cs_stg"), moved)

    def test_empty_target_keeps_data_written_after_the_move(self):
        self.use("loaded")
        self.ok("move")
        self.clone("moved", "cs_stg")
        cases = {
            "notes - move 뒤에 생기거나 고쳐진 행 1개": "set role cs_api_stg; insert into public.notes (title) values ('새 노트');",
            "reports - move 뒤에 생기거나 고쳐진 행 1개": "update public.reports set body = body where id = 1;",
            # 로그인하면 옮기지 않는 표에만 행이 생긴다.
            "rate_limit_counters - move 뒤에 생기거나 고쳐진 행 1개": "set role cs_api_stg; select public.rate_limit_hit('k', 5, 60);",
        }
        for message, change in cases.items():
            with self.subTest(message):
                self.use("moved")
                sql("cs_stg", change)
                before, numbers = rows("cs_stg"), sequences("cs_stg")
                output = self.fails("empty-target", "stg")
                self.assertIn(message, output)
                self.assertIn("모두 취소됐다. public의 데이터는 그대로다", output)
                self.assertEqual((rows("cs_stg"), sequences("cs_stg")), (before, numbers))
        # 옮기기 전부터 있던 카운터는 막지 않는다. 카운터 표는 비우지 않는다.
        self.use("loaded")
        sql("cs_stg", "select public.rate_limit_hit('k', 5, 60);")
        self.ok("move")
        self.ok("empty-target", "stg")
        self.assertEqual({name: len(lines) for name, lines in rows("cs_stg").items() if lines}, {"rate_limit_counters": 1})

    # --- 덤프와 대상의 구조 ---

    def test_a_dump_that_does_not_match_the_target_is_refused(self):
        cases = {
            "extra - 덤프에만 있는 표": "create table public.extra (id bigint);",
            "note_images - 대상에만 있는 표": "drop table public.note_images;",
            "notes.extra - 덤프에만 있는 열": "alter table public.notes add extra text;",
            "notes.memo - 대상에만 있는 열": "alter table public.notes drop memo;",
            "extra_seq - 덤프에만 있는 시퀀스": "create sequence public.extra_seq;",
            "subjects_id_seq - 대상에만 있는 시퀀스": "alter table public.subjects alter id drop identity;",
        }
        for message, change in cases.items():
            with self.subTest(message):
                self.clone("changed", "source")
                sql("changed", change)
                code, output = self.load(pg_dump("changed"))
                self.assertEqual(code, 1, output)
                self.assertIn(message, output)
                self.assertIn("모두 취소됐다", output)
        for name, dump in {
            "잘린 덤프": self.dump[: len(self.dump) // 2],
            "INSERT 형식": pg_dump("source", "--schema=public", "--inserts"),
            "public 밖의 표": pg_dump("source", "--schema=public", "--schema=auth"),
        }.items():
            with self.subTest(name):
                code, output = self.load(dump)
                self.assertEqual(code, 1, output)
        self.assertEqual(sql("cs_stg", "select to_regnamespace('cs_import') is null;"), "t")
        # 카운터의 데이터는 덤프에 없어도 된다.
        code, output = self.load(pg_dump("source", "--schema=public", "--exclude-table-data=public.rate_limit_counters"))
        self.assertEqual(code, 0, output)

    # --- 옮기기 전에 멈추는 경우 ---

    def test_unexpected_data_or_target_stops_before_writing(self):
        key = "ai_usage_ledger.idempotency_key"
        cases = {
            f"{key} - 형식이 예상과 다른 값 2개":
                f"update cs_import.ai_usage_ledger set idempotency_key = case id when 1 then '{A}:other:1:1' else 'shared-eval-1' end where id < 3;",
            f"{key} - 형식이 예상과 다른 값 1개": "update cs_import.ai_usage_ledger set idempotency_key = upper(idempotency_key) where id = 1;",
            f"{key} - 앞부분이 그 행의 사용자와 다른 값 1개": f"update cs_import.ai_usage_ledger set user_id = '{B}' where id = 1;",
            f"{key} - 옛 사용자 ID가 든 행 1개": f"update cs_import.ai_usage_ledger set idempotency_key = '{A}:agent:{B}:1' where id = 1;",
            f"{key} - 계정이 지워진 사용자 1명": f"update cs_import.ai_usage_ledger set user_id = null, idempotency_key = '{DELETED}:quiz:1:2:1' where id = 2;",
            "notes.body_markdown - 옛 사용자 ID가 든 행 2개":
                f"update cs_import.notes set body_markdown = case id when 1 then 'a{A.upper()}b' else '{B.replace('-', '')}' end where id < 3;",
            "ai_turns.result - 옛 사용자 ID가 든 행 1개":
                f"""update cs_import.ai_turns set result = '{{"a": [{{"{C}": 1}}]}}' where result is not null;""",
            "ai_turns.idempotency_key - 옛 사용자 ID가 든 행 1개": f"update cs_import.ai_turns set idempotency_key = '{B}' where seq = 2;",
            "subjects - 대상 표가 비어 있지 않다. 행 1개": "insert into public.subjects (name) values ('x');",
            "notes.stamp - 넣을 때 값을 바꿀 수 있는 트리거": "create trigger stamp before insert on public.notes for each row execute function public.set_updated_at();",
            "notes.memo - load 뒤에 바뀐 열": "alter table public.notes drop memo;",
            "notes.extra - load 뒤에 바뀐 열": "alter table public.notes add extra text;",
            "notes.study_minutes - load 뒤에 바뀐 열": "alter table public.notes alter study_minutes type bigint;",
            "ai_usage_ledger.reserved_usd - load 뒤에 바뀐 열": "alter table public.ai_usage_ledger alter reserved_usd type numeric(20, 3);",
            "notes_id_seq - 표의 열에 딸리지": "alter sequence public.notes_id_seq increment by 2;",
            "quiz_sets - 서로 참조해": "alter table public.quiz_sets add foreign key (id) references public.quiz_items (id);",
        }
        for message, change in cases.items():
            with self.subTest(message):
                self.use("loaded")
                sql("cs_stg", change)
                before, numbers = rows("cs_stg"), sequences("cs_stg")
                output = self.fails("move")
                self.assertIn(message, output)
                self.assertEqual(output.count("문제: "), 8 if "quiz_sets" in message else 1, output)  # 그 표를 참조하는 표도 나온다
                self.assertIn("모두 취소됐다", output)
                self.assertEqual((rows("cs_stg"), sequences("cs_stg")), (before, numbers))

    def start_writer(self, query, state):
        """다른 세션에서 query를 보내고, pg_stat_activity에서 state가 될 때까지 기다린다."""
        writer = subprocess.Popen(["docker", "exec", "-i", SERVER, "psql", "-X", "-qAt", "-U", "postgres", "-d", "cs_stg"],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(writer.kill)
        writer.stdin.write(query.encode() + b"\n")
        writer.stdin.flush()
        for _ in range(100):
            if sql("cs_stg", f"select count(*) from pg_stat_activity where datname = 'cs_stg' and {state};") == "1":
                return writer
            time.sleep(0.05)
        self.fail("the writer did not start")

    def finish_writer(self, writer, query=""):
        """query를 더 보내고 세션을 닫는다. 쓰기가 오류 없이 끝났는지 확인한다."""
        output, _ = writer.communicate(query.encode(), timeout=30)
        self.assertEqual((writer.returncode, output.strip()), (0, b""))

    def test_empty_target_keeps_rows_of_a_transaction_older_than_the_move(self):
        """move보다 먼저 시작해 나중에 쓴 트랜잭션의 행은 번호가 move보다 작다."""
        self.use("loaded")
        writer = self.start_writer("begin; insert into public.rate_limit_counters values ('k', now(), 1);",
                                   "state = 'idle in transaction' and backend_xid is not null")
        self.ok("move")
        self.finish_writer(writer, "insert into public.notes (title) values ('늦은 노트'); commit;\n")
        # 이 시험이 보려는 상태가 맞는지 먼저 확인한다.
        self.assertEqual(sql("cs_stg", "select age(n.xmin) > age(m.xid) from public.notes n, cs_import._move m where n.title = '늦은 노트';"), "t")
        before, numbers = rows("cs_stg"), sequences("cs_stg")
        self.assertIn("notes - move 뒤에 생기거나 고쳐진 행 1개", self.fails("empty-target", "stg"))
        self.assertEqual((rows("cs_stg"), sequences("cs_stg")), (before, numbers))

    def test_empty_target_waits_for_a_running_write(self):
        """다른 세션이 쓰는 중이면 확정되기를 기다렸다가 그 행을 보고 멈춘다."""
        self.use("loaded")
        self.ok("move")
        writer = self.start_writer("begin; insert into public.notes (title) values ('쓰는 중'); select pg_sleep(4); commit;", "wait_event = 'PgSleep'")
        output = self.fails("empty-target", "stg")
        self.finish_writer(writer)
        self.assertIn("notes - move 뒤에 생기거나 고쳐진 행 1개", output)
        self.assertEqual(sql("cs_stg", "select count(*) from public.notes;"), "4")

    def test_move_waits_for_a_running_write(self):
        """옮기기 직전에 시작한 다른 쓰기가 확정되기를 기다렸다가 비어 있지 않은 것을 본다."""
        self.use("loaded")
        # 옮길 행과 번호나 이름이 겹치지 않아, 잠금이 없으면 이 행이 섞인 채로 이전이 끝난다.
        writer = self.start_writer("begin; insert into public.storage_delete_jobs (id, bucket, object_path) overriding system value values (900, 'x', 'y');"
                                   " select pg_sleep(4); commit;", "wait_event = 'PgSleep'")
        output = self.fails("move")
        self.assertIn("storage_delete_jobs - 대상 표가 비어 있지 않다. 행 1개", output)
        self.finish_writer(writer)
        self.assertEqual({name: len(lines) for name, lines in rows("cs_stg").items() if lines}, {"storage_delete_jobs": 1})

    def test_an_old_id_left_after_writing_is_rolled_back(self):
        """변환이 빠진 move.sql을 넣어, 옮긴 뒤의 확인만으로도 멈추는지 본다."""
        self.use("loaded")
        source = (DB / "job" / "move.sql").read_text(encoding="utf-8")
        broken = source.replace("when u.column_name is not null then", "when false then")
        self.assertNotEqual(broken, source)
        output = self.fails("move", files={f"{JOB}/move.sql": broken})
        self.assertIn("profiles.user_id - 옛 사용자 ID가 남은 행 3개", output)
        self.assertIn("모두 취소됐다", output)
        self.assert_public_untouched()

    def test_failure_while_writing_leaves_nothing(self):
        """마지막 표에서 실패해도 앞서 넣은 표와 시퀀스가 모두 원래대로다."""
        cases = {"23514": "alter table public.ai_turn_sources add constraint stop check (ref > 1);",
                 "23503": "delete from cs_import.ai_turns where seq = 1;"}
        for state, change in cases.items():
            with self.subTest(state):
                self.use("loaded")
                sql("cs_stg", change)
                output = self.fails("move")
                self.assertIn(f"SQLSTATE {state}", output)
                self.assertIn("모두 취소됐다", output)
                self.assert_public_untouched()
        # 시퀀스를 맞춘 뒤에 실패하는 경우: 이 실행만 마지막에 오류를 낸다.
        self.use("loaded")
        late = (DB / "job" / "move.sql").read_text(encoding="utf-8") + "\nselect 1/0;\n"
        self.assertIn("SQLSTATE 22012", self.fails("move", files={f"{JOB}/move.sql": late}))
        self.assert_public_untouched()
        self.ok("move")  # 고친 뒤 다시 실행하면 된다.

    def test_ledger_of_deleted_accounts_needs_a_confirmed_count(self):
        """계정을 지우면 원장의 user_id는 비지만 키에는 옛 ID가 남는다. 사람이 확인한 수를 줄 때만 임의의 새 ID로 바꾼다."""
        self.clone("changed", "source")
        sql("changed", f"insert into auth.users values ('{DELETED}'); insert into public.profiles (user_id, role) values ('{DELETED}', 'member');"
                       "insert into public.ai_usage_ledger (user_id, kind, idempotency_key, reserved_usd, kst_date) values "
                       f"('{DELETED}', 'quiz', '{DELETED}:quiz:9:1:1', 1, '2026-10-13'), ('{DELETED}', 'quiz', '{DELETED}:quiz:9:1:2', 1, '2026-10-13');"
                       f"delete from auth.users where id = '{DELETED}';")
        checksums = source_checksums("changed")
        self.assertEqual(self.load(pg_dump("changed"))[0], 0)
        for command in (("move",), ("move", "2")):
            self.assertIn("계정이 지워진 사용자 1명", self.fails(*command))
            self.assert_public_untouched()
        self.fails("move", "one")
        self.ok("move", "1")
        self.assertEqual(sql("cs_stg", f"select count(*), count(distinct left(idempotency_key, 36)), bool_or(idempotency_key like '{DELETED}%') "
                                       "from public.ai_usage_ledger where user_id is null;"), "2|1|f")
        code, output = self.verify(**{"/work/source.txt": checksums})
        self.assertEqual(code, 0, output)

    def test_connection_failure_and_arguments(self):
        files = {**FILES, "/work/d.dump": self.dump}
        self.assertIn("아무것도 보내지 않았다", self.fails("load", "d.dump", "mapping.csv", files=files, env={"DB_HOST": "missing.meg363.test"}))
        for command in (("load", "d.dump"), ("load", "../d.dump", "mapping.csv"), ("load", "d.dump", "missing.csv"), ("move", "-1"), ("drop-import", "x")):
            with self.subTest(command):
                self.fails(*command, files=files)

    # --- 파일 가져오기 (MEG-370) ---

    def start_s3(self):
        self.addCleanup(docker, "rm", "-f", "-v", S3, check=False)
        docker("run", "-d", "--name", S3, "--network", RUN, "--network-alias", S3_HOST, "--network-alias", f"{BUCKET}.{S3_HOST}",
               "-v", f"{DB / 'tests' / 'fake_s3.py'}:/fake_s3.py:ro", "python:3.12-slim", "sh", "-c", "mkdir /objects && exec python /fake_s3.py")
        for _ in range(60):
            if docker("exec", S3, "python", "-c", "import socket; socket.create_connection(('127.0.0.1', 80))", check=False).returncode == 0:
                return
            time.sleep(0.5)
        self.fail("the fake S3 did not start")

    def put(self, objects):
        """버킷의 내용과 요청 기록을 통째로 바꾼다. 이름은 "<환경>/<파일>"이다."""
        docker("exec", "-i", S3, "sh", "-c", "rm -rf /objects/*; tar -x -C /", input=base.archive(
            {f"/objects/{BUCKET}/{name}": body for name, body in objects.items()}))

    def requests(self):
        """마지막으로 부른 뒤의 요청. 모두 이 버킷에 보낸 것이어야 한다."""
        lines = docker("exec", S3, "sh", "-c", "cat /objects/requests 2>/dev/null; rm -f /objects/requests").stdout.decode().splitlines()
        self.assertEqual({line.split()[1] for line in lines} - {BUCKET}, set())
        return [" ".join(line.split()[::2]) for line in lines]

    def fetch(self, *command, env=None):
        code, output = self.job(*command, env={**S3_ENV, **(env or {})})
        for secret in (BUCKET, S3_HOST, "arn:", "AccessDenied", "test-only"):
            self.assertNotIn(secret, output)
        return code, output

    def test_files_come_from_the_bucket(self):
        self.start_s3()
        objects = {"stg/data.dump": self.dump, "stg/mapping.csv": MAPPING, "stg/mapping-env.txt": mark(MAPPING), "stg/source.txt": self.checksums}
        self.put(objects)
        with self.subTest("load, move, verify"):
            for command, files in ((("load", "data.dump", "mapping.csv"), ["data.dump", "mapping.csv", "mapping-env.txt"]),
                                   (("move",), []), (("verify",), []), (("verify", "source.txt"), ["source.txt"])):
                code, output = self.fetch(*command)
                self.assertEqual(code, 0, output)
                # 필요한 파일만 한 번씩, 읽기로만 받는다.
                self.assertEqual(self.requests(), [f"GET stg/{name}" for name in files])
                # 올린 파일과 같은 것인지 사람이 비교할 값을 낸다.
                bodies = [(name, objects[f"stg/{name}"]) for name in files]
                self.assertEqual(re.findall(r"(?m)^받음: (\S+) \(sha256 ([0-9a-f]{12})\)$", output), [
                    (name, hashlib.sha256(body if isinstance(body, bytes) else body.encode()).hexdigest()[:12]) for name, body in bodies])
            self.assertIn("대조 일치", output)
            self.assertEqual(len(rows("cs_stg")["notes"]), len(self.source_rows["notes"]))

        # 여기부터는 모두 DB에 접속하기 전에 멈춰야 한다. 닿지 않는 주소를 주어도 접속 오류("원인:")가 나오지 않는다.
        self.use("target")

        def stops(message, *command, env=None):
            code, output = self.fetch(*command, env={"DB_HOST": "missing.meg363.test", **(env or {})})
            self.assertEqual(code, 1, output)
            self.assertIn(message, output)
            self.assertIn("DB에는 접속하지 않았다", output)
            self.assertNotIn("원인:", output)

        load = ("load", "data.dump", "mapping.csv")
        for missing in ("data.dump", "mapping.csv", "mapping-env.txt"):
            with self.subTest(f"{missing} is missing"):
                self.put({name: body for name, body in objects.items() if name != f"stg/{missing}"})
                stops(f"{missing} 을 버킷에서 받지 못했다", *load)
        with self.subTest("source.txt is missing"):
            self.put({})
            stops("source.txt 을 버킷에서 받지 못했다", "verify", "source.txt")
        with self.subTest("the download is cut"):
            self.put({**objects, "stg/data.dump.cut": ""})
            stops("data.dump 을 버킷에서 받지 못했다", *load)
        with self.subTest("another environment"):
            self.put(objects)
            stops("data.dump 을 버킷에서 받지 못했다", *load, env={"DB_ENV": "prd"})
            self.assertEqual(self.requests(), ["GET prd/data.dump"])
        with self.subTest("no credentials"):
            stops("data.dump 을 버킷에서 받지 못했다", *load, env={"AWS_ACCESS_KEY_ID": "", "AWS_SECRET_ACCESS_KEY": "", "AWS_EC2_METADATA_DISABLED": "true"})
        with self.subTest("no route to the bucket"):
            stops("data.dump 을 버킷에서 받지 못했다", *load, env={"AWS_ENDPOINT_URL": "http://missing.meg370.test"})
        self.requests()
        for command in (("load", "other.dump", "mapping.csv"), ("load", "data.dump", "other.csv"), ("verify", "../source.txt"), ("verify", "")):
            with self.subTest(command):
                stops("만 받는다", *command)
                self.assertEqual(self.requests(), [])
        self.assert_public_untouched()
        self.assertEqual(sql("cs_stg", "select to_regnamespace('cs_import') is null;"), "t")

    # --- 사용자 ID가 들어가는 열 ---

    def test_user_columns_are_found_by_foreign_key(self):
        self.use("loaded")
        query = "select table_name || '.' || column_name from cs_import._user_columns order by 1;"
        self.assertEqual(sql("cs_stg", query).split(), [
            "ai_conversations.user_id", "ai_turns.user_id", "ai_usage_ledger.user_id", "ai_web_searches.user_id",
            "favorite_events.user_id", "favorites.user_id",
            "glossary_entries.updated_by", "note_favorites.user_id", "note_image_drafts.owner_id", "note_image_uploads.owner_id", "note_views.user_id", "profiles.user_id", "quiz_day_reviews.user_id", "quiz_days.user_id",
            "quiz_item_progress.user_id", "quiz_sets.user_id", "reports.user_id", "term_views.user_id"])
        # 이름이 달라도, 다른 표를 거쳐도 찾는다.
        sql("cs_stg", "create table public.x (who uuid unique references public.profiles); create table public.y (via uuid references public.x (who));")
        self.assertLessEqual({"x.who", "y.via"}, set(sql("cs_stg", query).split()))


if __name__ == "__main__":
    unittest.main()

"""앱의 DB 메서드 전부를 실제 PostgREST와 Postgres에 붙여 시험한다 (MEG-364 AC-2~AC-5).

일회용 postgres:17에 db/migrations/를 적용하고 PostgREST를 같은 네트워크 네임스페이스에 띄운다(ECS 태스크와 같은 모양).
컨테이너는 이 파일이 만들고 지운다. 원격 주소나 자격증명은 받지 않는다.
POSTGREST_CLIENT_TEST=1일 때만 돌고, 켰는데 Docker가 없으면 실패한다. CI는 "Product backend SQL (Aurora)" 작업에서만 돌린다.

맨 끝의 시험이 "모든 메서드를 실제로 불렀는지" 확인하므로 파일 전체를 돌린다. 일부만 고르면(-k) 그 시험이 실패한다.
"""

import ast
import base64
import hashlib
import hmac
import inspect
import json
import os
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

import schema_support
from app import quiz
from app import supabase as supabase_module
from app.ai_ledger import AiBudget, AiLimitReached, LedgerKeyExists, SupabaseLedgerStore
from app.auth import SessionUser, require_login
from app.config import DbRestSettings
from app.image_storage import DELETE_UNAVAILABLE
from app.main import app
from app.rate_limit import SupabaseCounterStore
from app.supabase import SupabaseClient, SupabaseConfigError, SupabaseUnavailable, get_supabase
from support import origin
from schema_support import AURORA_MIGRATIONS, CLUSTER_SQL, OWNER_ROLE, TEST_ENV, render

# CI의 다른 SQL 작업과 같은 이미지다(product-ci.yml).
POSTGRES_IMAGE = "postgres:17@sha256:31ba9c94a03ada9988f2bb493a22a75eef3a185884533e5cdbcd498ea835b08f"
# v16 계열의 최신 안정판(2026-12-10, https://github.com/PostgREST/postgrest/releases/tag/v16.8).
# 로컬 Supabase가 쓰는 v16.5와 같은 메이저다. v18.0(2026-12-25)은 나온 지 며칠 안 된 새 메이저라 쓰지 않았다.
POSTGREST_IMAGE = "postgrest/postgrest:v16.8@sha256:ffef8afee67c1496cf617f21720073295ea5cf8809e8b9b9c1adbb58853f68fe"

DATABASE = f"cs_{TEST_ENV}"
API_ROLE = f"cs_api_{TEST_ENV}"
JWT_SECRET = "synthetic-postgrest-jwt-secret-for-tests"
# MEG-327 설계 4.2절의 값이다. 호스트 포트로 열어야 해서 server-host만 다르다(운영은 127.0.0.1).
POOL_SIZE, POOL_WAIT_SECONDS = 10, 3
POSTGREST_ENV = {
    "PGRST_DB_URI": f"postgres://cs_authenticator_{TEST_ENV}@127.0.0.1:5432/{DATABASE}",
    "PGRST_DB_SCHEMAS": "public",
    "PGRST_DB_MAX_ROWS": "1000",
    "PGRST_DB_POOL": str(POOL_SIZE),
    "PGRST_DB_POOL_ACQUISITION_TIMEOUT": str(POOL_WAIT_SECONDS),
    "PGRST_JWT_SECRET": JWT_SECRET,
    "PGRST_OPENAPI_MODE": "disabled",
    "PGRST_SERVER_HOST": "0.0.0.0",
    "PGRST_SERVER_PORT": "3000",
}

NOTE_BUCKET, GLOSSARY_BUCKET = "test-notes", "test-glossary"
BUDGET = AiBudget(daily_usd=Decimal("1"), monthly_usd=Decimal("7"),
                  input_usd_per_mtok=Decimal("1"), output_usd_per_mtok=Decimal("1"))


def docker(*args, timeout=180, check=True):
    return subprocess.run(["docker", *args], capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout, check=check)


# 켰는데 Docker가 없으면 건너뛰지 않고 stack fixture에서 실패한다.
pytestmark = pytest.mark.skipif(os.environ.get("POSTGREST_CLIENT_TEST") != "1", reason="PostgREST client test not selected")


def token(role=API_ROLE, secret=JWT_SECRET, **claims):
    def encode(raw):
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    body = ".".join(encode(json.dumps(part).encode()) for part in ({"alg": "HS256", "typ": "JWT"}, {"role": role, **claims}))
    return f"{body}.{encode(hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest())}"


def wait_until(ready, what, seconds=60):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if ready():
            return
        time.sleep(0.1)
    pytest.fail(f"{what} did not become ready")


class Stack:
    def __init__(self, env=TEST_ENV):
        self.env, self.database = env, f"cs_{env}"
        tag = uuid.uuid4().hex[:8]
        self.postgres, self.postgrest = f"meg364-pg-{tag}", f"meg364-rest-{tag}"
        self.url = ""

    def start(self):
        docker("run", "-d", "--name", self.postgres, "-p", "127.0.0.1::3000",
               "-e", "POSTGRES_HOST_AUTH_METHOD=trust", POSTGRES_IMAGE)
        self.url = "http://" + docker("port", self.postgres, "3000").stdout.strip().splitlines()[0]
        # 초기화용 임시 서버는 TCP를 열지 않는다. TCP로 확인해야 진짜 서버를 기다린다.
        wait_until(lambda: docker("exec", self.postgres, "pg_isready", "-h", "127.0.0.1", "-U", "postgres",
                                  check=False).returncode == 0, "PostgreSQL")
        for name in ("00_roles.sql", "01_database.sql"):
            schema_support.run(self.postgres, "postgres", render(CLUSTER_SQL / name, self.env))
        for migration in sorted(AURORA_MIGRATIONS.glob("*.sql")):
            schema_support.run(self.postgres, self.database, render(migration, self.env), user=f"cs_owner_{self.env}", options=["-1"])
        settings = {**POSTGREST_ENV, "PGRST_DB_URI": f"postgres://cs_authenticator_{self.env}@127.0.0.1:5432/{self.database}"}
        env = [arg for name, value in settings.items() for arg in ("-e", f"{name}={value}")]
        docker("run", "-d", "--name", self.postgrest, "--network", f"container:{self.postgres}", *env, POSTGREST_IMAGE)
        self.wait_for_postgrest()

    def wait_for_postgrest(self):
        def ready():
            try:
                return self.get("/subjects", token(f"cs_api_{self.env}")).status_code == 200
            except httpx.HTTPError:
                return False

        wait_until(ready, "PostgREST")

    def remove(self):
        docker("rm", "-f", "-v", self.postgrest, self.postgres, check=False)

    def get(self, path, jwt=None):
        return httpx.get(self.url + path, headers={"Authorization": f"Bearer {jwt}"} if jwt else {}, timeout=5)

    def sql(self, query):
        return schema_support.run(self.postgres, self.database, query)

    def value(self, query):
        return self.sql(query).splitlines()[-1]

    @contextmanager
    def hold(self, lock):
        """다른 접속에서 잠금을 쥔다. 넘겨주는 함수를 부르면 요청 n개가 모두 DB 안에서 기다릴 때까지 본 뒤 놓는다."""
        process = subprocess.Popen(
            ["docker", "exec", "-i", self.postgres, "psql", "-U", "postgres", "-d", self.database, "-v", "ON_ERROR_STOP=1", "-qAt"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")

        def release_after(count):
            waiting = "select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock';"
            wait_until(lambda: int(self.value(waiting)) >= count, f"{count} blocked requests", seconds=10)
            process.stdin.write("rollback;\n")
            process.stdin.flush()

        try:
            process.stdin.write(f"begin;\n{lock}\n\\echo held\n")
            process.stdin.flush()
            while (line := process.stdout.readline()).strip() != "held":
                assert line, "lock holder stopped"
            yield release_after
        finally:
            process.stdin.close()
            process.wait(timeout=20)


@pytest.fixture(scope="module")
def stack():
    value = Stack()
    try:
        value.start()
        yield value
    finally:
        value.remove()


# --- 모든 메서드를 불렀는지 세는 장치 ---

_DB_ENTRY = {"_db_request", "_select", "rpc"}


def db_methods(cls):
    """DB를 부르는 공개 메서드 이름. 소스를 읽어 정하므로 메서드를 더하면 저절로 늘어난다."""
    tree = ast.parse(inspect.getsource(cls))
    uses = {node.name: {part.attr for part in ast.walk(node) if isinstance(part, ast.Attribute)}
            for node in tree.body[0].body if isinstance(node, ast.FunctionDef)}
    reached = set(_DB_ENTRY)
    while found := {name for name, attributes in uses.items() if attributes & reached} - reached:
        reached |= found
    return {name for name in reached & uses.keys() if not name.startswith("_")} - _DB_ENTRY


CLASSES = (SupabaseClient, SupabaseLedgerStore, SupabaseCounterStore)
EXPECTED = {f"{cls.__name__}.{name}" for cls in CLASSES for name in db_methods(cls)}
_covered: set[str] = set()
_calls = threading.local()


def _count_response(response):
    _calls.responses = getattr(_calls, "responses", 0) + 1


def record(instance):
    """시험이 직접 불러 PostgREST의 답을 받고 정상으로 끝난 메서드를 적는다. 메서드 안에서 부른 다른 메서드는 세지 않는다."""

    def wrap(name, method):
        def call(*args, **kwargs):
            if getattr(_calls, "inside", False):
                return method(*args, **kwargs)
            _calls.inside, before = True, getattr(_calls, "responses", 0)
            try:
                result = method(*args, **kwargs)
            finally:
                _calls.inside = False
            if getattr(_calls, "responses", 0) > before:
                _covered.add(f"{type(instance).__name__}.{name}")
            return result

        return call

    for name in db_methods(type(instance)):
        setattr(instance, name, wrap(name, getattr(instance, name)))
    return instance


class FakeImages:
    """이미지 저장소 대역. DB 시험이라 파일은 다루지 않는다."""

    def __init__(self):
        self.failed: dict[str, str] = {}
        self.deleted: list[tuple[str, list[str]]] = []

    def delete(self, bucket, paths):
        self.deleted.append((bucket, paths))
        return {path: kind for path, kind in self.failed.items() if path in paths}


def make_client(stack, jwt=None, timeout=supabase_module._TIMEOUT):
    http = httpx.Client(timeout=timeout, event_hooks={"response": [_count_response]})
    # Supabase 주소는 닫힌 포트다. DB 요청이 하나라도 옛 주소로 가면 실패한다.
    return record(SupabaseClient("http://127.0.0.1:9", "sb_secret_unused", http, note_image_bucket=NOTE_BUCKET,
                                 glossary_image_bucket=GLOSSARY_BUCKET, images=FakeImages(),
                                 db=DbRestSettings(url=stack.url, jwt=jwt or token())))


@pytest.fixture
def client(stack):
    return make_client(stack)


@pytest.fixture
def ledger(client):
    return record(SupabaseLedgerStore(client))


@pytest.fixture(autouse=True)
def _clean(stack):
    stack.sql("do $$ begin execute (select 'truncate ' || string_agg(format('public.%I', tablename), ', ') || ' cascade' "
              "from pg_tables where schemaname = 'public'); end $$;")


def text(value):
    return "'" + value.replace("'", "''") + "'"


def new_user(stack, role="member"):
    user = str(uuid.uuid4())
    stack.sql(f"insert into public.profiles (user_id, role, display_name) values ('{user}', '{role}', '이름');")
    return user


def new_note(stack, title="노트", published=True):
    return int(stack.value(f"insert into public.notes (title, body_markdown, is_published, studied_on) values "
                           f"({text(title)}, '본문 {title}', {published}, '2026-12-01') returning id;"))


def new_term(stack, key, source="glossary"):
    term = int(stack.value(f"insert into public.terms (key, label, source) values ({text(key)}, {text(key.upper())}, '{source}') returning id;"))
    if source == "glossary":
        stack.sql(f"insert into public.glossary_entries (term_id, body_markdown) values ({term}, '설명 {key}');")
    return term


def in_utc(**delta):
    return (datetime.now(UTC) + timedelta(**delta)).isoformat()


# --- AC-2: 메서드 전부 ---


def test_profiles(client):
    user = str(uuid.uuid4())
    assert client.get_profile(user) is None
    client.create_member_profile(user, "홍 길동")
    profile = client.get_profile(user)
    assert (profile.role, profile.is_active, profile.display_name) == ("member", True, "홍 길동")
    with pytest.raises(SupabaseConfigError, match="^profiles insert status 409$"):
        client.create_member_profile(user, "again")


def test_note_reads(stack, client):
    public, private = new_note(stack, "공개"), new_note(stack, "비공개", published=False)
    subject = int(stack.value("insert into public.subjects (name) values ('네트워크') returning id;"))
    stack.sql(f"insert into public.note_subjects values ({public}, {subject});"
              f"insert into public.note_sources (note_id, url, label) values ({public}, 'https://example.com', '출처');"
              f"insert into public.note_images (note_id, notion_block_id, storage_path, alt) values ({public}, 'b', 'n/a.png', '그림');")

    assert client.list_subjects() == [{"id": subject, "name": "네트워크"}]
    assert client.list_notes(False) == [{"id": public, "title": "공개", "studied_on": "2026-12-01", "parent_note_id": None,
                                         "note_subjects": [{"subject_id": subject}]}]
    assert [(row["id"], row["is_published"], row["revision"]) for row in client.list_notes(True)] == [
        (private, False, 1), (public, True, 1)]

    note = client.get_note(public, False)
    assert note["note_subjects"] == [{"subjects": {"id": subject, "name": "네트워크"}}]
    assert note["note_sources"][0]["url"] == "https://example.com"
    assert note["note_images"] == [{"notion_block_id": "b", "storage_path": "n/a.png", "alt": "그림"}]
    for read in (client.get_note, client.get_note_for_explain, client.get_note_for_agent):
        assert read(private, False) is None
        assert read(private, True)["body_markdown"] == "본문 비공개"
    assert client.get_admin_note(private)["is_published"] is False
    assert client.get_admin_note(private + 100) is None
    assert client.get_note_states([public, private, private + 100]) == {
        public: {"id": public, "revision": 1, "title": "공개", "is_published": True},
        private: {"id": private, "revision": 1, "title": "비공개", "is_published": False}}
    assert client.list_published_note_bodies() == [{"id": public, "revision": 1, "title": "공개", "body_markdown": "본문 공개"}]


def new_upload(stack, owner, draft, letter):
    """올리기를 마쳤지만 아직 노트에 연결되지 않은 이미지."""
    key = "up-" + letter * 32
    stack.sql(f"insert into public.note_image_drafts (draft_id, owner_id, expires_at) values ('{draft}', '{owner}', now() + interval '7 days') on conflict do nothing;"
              "insert into public.note_image_uploads (image_key, owner_id, request_id, draft_id, storage_path, source_sha256, status, expires_at) "
              f"values ('{key}', '{owner}', '{uuid.uuid4()}', '{draft}', 'notes/uploads/{key}.png', '{letter * 64}', 'ready', now() + interval '7 days');")
    return key


def test_note_saves_link_uploaded_images(stack, client):
    owner, draft, other_draft = new_user(stack, "operator"), str(uuid.uuid4()), str(uuid.uuid4())
    mine, other = new_upload(stack, owner, draft, "a"), new_upload(stack, owner, other_draft, "b")
    body = f"![](note-image:{mine}) ![](note-image:{other})"
    linked = lambda note: sorted(row["notion_block_id"] for row in client.get_note(note, True)["note_images"])

    # null: 연결하지 않고 저장한다.
    unlinked = client.create_note({"title": "연결 안 함", "body_markdown": body}, owner_id=owner, draft_id=None, any_draft=False)
    assert unlinked["status"] == "ok" and sorted(unlinked["missing_images"]) == [mine, other]
    assert linked(unlinked["id"]) == []

    # 번호: 그 초안의 이미지만 연결하고, 같은 초안으로 다시 만들면 기존 노트를 준다.
    saved = client.create_note({"title": "초안", "body_markdown": body}, owner_id=owner, draft_id=draft, any_draft=False)
    assert saved["missing_images"] == [other]
    assert linked(saved["id"]) == [mine]
    assert client.create_note({"title": "다시"}, owner_id=owner, draft_id=draft, any_draft=False) == {
        "status": "already_saved", "id": saved["id"], "revision": 1}

    # 고치기: null이면 연결하지 않고, 번호를 주면 그 초안의 이미지를 연결한다.
    updated = client.update_note(saved["id"], {"title": "null"}, 1, owner_id=owner, draft_id=None, any_draft=False)
    assert updated["missing_images"] == [other]
    updated = client.update_note(saved["id"], {"title": "번호"}, None, owner_id=owner, draft_id=other_draft, any_draft=False)
    assert updated["missing_images"] == []
    assert linked(saved["id"]) == [mine, other]

    # 값 없음: 초안 번호를 모르는 화면이 저장해도 같은 운영자의 이미지만 연결한다.
    late = new_upload(stack, owner, draft, "c")
    foreign = new_upload(stack, new_user(stack, "operator"), str(uuid.uuid4()), "d")
    fields = {"body_markdown": f"{body} ![](note-image:{late}) ![](note-image:{foreign})"}
    updated = client.update_note(saved["id"], fields, None, owner_id=owner, draft_id=None, any_draft=True)
    assert updated["missing_images"] == [foreign]
    assert linked(saved["id"]) == [mine, other, late]


def test_note_writes_and_image_deletion_jobs(stack, client):
    old_screen = {"owner_id": new_user(stack, "operator"), "draft_id": None, "any_draft": True}
    created = client.create_note({"title": "새 노트", "body_markdown": "처음"}, **old_screen)
    note = created["id"]
    assert created == {"status": "ok", "id": note, "revision": 1, "missing_images": []}
    assert client.update_note(note, {"body_markdown": "둘", "is_published": True}, 1, **old_screen) == {
        "status": "ok", "id": note, "revision": 2, "is_published": True, "missing_images": []}
    assert client.update_note(note, {"title": "x"}, 1, **old_screen) == {"status": "stale_revision"}
    assert client.update_note(note + 100, {"title": "x"}, None, **old_screen) == {"status": "not_found"}

    stack.sql("insert into public.note_images (note_id, notion_block_id, storage_path) values "
              f"({note}, 'a', 'n/a.png'), ({note}, 'b', 'n/b.png');")
    assert [job["path"] for job in client.delete_note(note)["jobs"]] == ["n/a.png", "n/b.png"]
    assert client.delete_note(note) == {"status": "not_found"}

    client._images.failed = {"n/b.png": DELETE_UNAVAILABLE}
    with pytest.raises(SupabaseUnavailable):
        client.retry_note_image_deletions()
    jobs = "select string_agg(object_path || ':' || status || ':' || attempts, ' ' order by id) from public.storage_delete_jobs;"
    assert stack.value(jobs) == "n/a.png:done:0 n/b.png:pending:1"
    client._images.failed = {}
    client.retry_note_image_deletions()
    assert stack.value(jobs) == "n/a.png:done:0 n/b.png:done:1"
    assert client._images.deleted == [(NOTE_BUCKET, ["n/a.png", "n/b.png"]), (NOTE_BUCKET, ["n/b.png"])]


def test_glossary_admin(stack, client):
    operator = new_user(stack, "operator")
    entry = client.upsert_glossary_entry("tcp", "TCP", "본문", operator)
    term = entry["id"]
    assert entry == {"id": term, "key": "tcp", "label": "TCP", "created": True}
    assert client.upsert_glossary_entry("tcp", "TCP", "본문 2", operator)["created"] is False
    other = client.upsert_glossary_entry("udp", "UDP", "본문", operator)["id"]
    ai_only = new_term(stack, "arp", "ai")

    assert client.list_admin_glossary_terms(10, None) == [{"id": other, "key": "udp", "label": "UDP"},
                                                          {"id": term, "key": "tcp", "label": "TCP"}]
    assert [row["id"] for row in client.list_admin_glossary_terms(10, other)] == [term]
    assert client.glossary_entry_exists(term) and not client.glossary_entry_exists(ai_only)

    job = client.create_glossary_upload_job("g/a.png")
    image = client.add_glossary_image(term, "g/a.png", "그림", job)
    assert client.add_glossary_image(ai_only, "g/x.png", None, job) is None
    with pytest.raises(SupabaseConfigError, match="^rpc glossary_add_image status 400$"):
        client.add_glossary_image(term, "g/a.png", None, job)  # 이미 처리한 작업

    row = client.get_glossary_entry(term)
    assert row["glossary_entries"] == {"body_markdown": "본문 2"}
    assert row["glossary_images"] == [{"id": image, "storage_path": "g/a.png", "alt": "그림"}]
    assert client.get_glossary_entry(ai_only) is None

    assert [item["id"] for item in client.list_wiki_entries()] == [term, other]
    assert client.list_wiki_entries()[0]["glossary_revision"] == 2
    assert client.get_wiki_entry_states([term, ai_only]) == {term: {"id": term, "label": "TCP"}}
    assert client.get_wiki_entry(term)["glossary_entries"] == {"body_markdown": "본문 2"}
    assert client.get_wiki_entry(ai_only) is None

    deleted = client.delete_glossary_image(term, image)
    assert deleted["object_path"] == "g/a.png"
    assert client.delete_glossary_image(term, image) is None
    client.remove_glossary_objects([deleted])
    assert stack.value(f"select status || ':' || (done_at is not null) from public.storage_delete_jobs where id = {deleted['job_id']};") == "done:true"
    assert client.delete_glossary_entry(term) == []
    assert client.delete_glossary_entry(term) is None


def test_glossary_paging_matches_the_row_limit(stack, client, monkeypatch):
    # 1,000행에서 잘리는 서버에서 쪽을 넘겨 끝까지 읽는다.
    stack.sql("with t as (insert into public.terms (key, label, source) select 'k' || n, 'K', 'glossary' "
              "from generate_series(1, 1001) n returning id) insert into public.glossary_entries (term_id) select id from t;")
    assert len(client._select("terms", {"select": "id"})) == 1000
    rows = client.list_glossary_terms()
    assert len({row["id"] for row in rows}) == 1001
    assert rows == sorted(rows, key=lambda row: row["id"])
    monkeypatch.setattr(supabase_module, "GLOSSARY_MAX_PAGES", 1)
    with pytest.raises(SupabaseConfigError, match="glossary terms exceed 1000"):
        client.list_glossary_terms()


def test_views_and_favorites(stack, client):
    user, term = new_user(stack), new_term(stack, "tcp")
    for _ in range(2):  # 다시 보내도 같다
        assert client.record_term_view(user, term, "2026-12-01") is True
        assert client.favorite_term(user, term, "2026-12-01") is True
    assert stack.value("select (select count(*) from public.term_views) || ':' || (select count(*) from public.favorites) "
                       "|| ':' || (select count(*) from public.favorite_events);") == "1:1:1"
    assert client.get_glossary_entry(term, user)["favorites"] == [{"term_id": term}]
    assert client.get_glossary_entry(term, new_user(stack))["favorites"] == []

    # 없는 용어는 외래 키 이름으로 가린다. 없는 사용자는 설정 오류다.
    assert client.record_term_view(user, term + 100, "2026-12-01") is False
    assert client.favorite_term(user, term + 100, "2026-12-01") is False
    for write in (client.record_term_view, client.favorite_term):
        with pytest.raises(SupabaseConfigError, match="insert status 409$"):
            write(str(uuid.uuid4()), term, "2026-12-01")

    assert client.unfavorite_term(user, term) is True
    assert client.unfavorite_term(user, term) is True
    assert client.unfavorite_term(user, term + 100) is False


def test_favorites_list(stack, client):
    user, other = new_user(stack), new_user(stack)
    old, tie, new = (new_term(stack, key) for key in ("old", "tie", "new"))
    ai_only = new_term(stack, "ai-only", source="ai")
    for term in (old, tie, new, ai_only):
        assert client.favorite_term(user, term, "2026-12-01") is True
    assert client.favorite_term(other, old, "2026-12-01") is True
    stack.sql(f"update public.favorites set created_at = '2026-12-01T00:00:00Z' where user_id = '{user}' and term_id = {old};"
              f"update public.favorites set created_at = '2026-12-02T00:00:00.5Z' where user_id = '{user}' and term_id <> {old};")

    def ids(who):
        return [row["terms"]["id"] for row in client.list_favorites(who)]

    # 최근 순, 같은 시각이면 id가 큰 순. AI 설명만 있는 용어와 다른 사용자의 행은 없다.
    assert ids(user) == [new, tie, old]
    assert ids(other) == [old]
    assert ids(new_user(stack)) == []
    assert client.list_favorites(user)[0]["created_at"].startswith("2026-12-02T00:00:00.5")

    # 사전 설명을 지우면 빠지고 다시 넣으면 돌아온다. 즐겨찾기 행은 그대로다.
    body = stack.value(f"select body_markdown from public.glossary_entries where term_id = {tie};")
    stack.sql(f"delete from public.glossary_entries where term_id = {tie};")
    assert ids(user) == [new, old]
    stack.sql(f"insert into public.glossary_entries (term_id, body_markdown) values ({tie}, {text(body)});")
    assert ids(user) == [new, tie, old]
    assert client.unfavorite_term(user, new) is True
    assert ids(user) == [tie, old]
    # 다시 추가하면 그때 시각이 새로 남아 맨 위로 온다.
    assert client.unfavorite_term(user, old) is True
    assert client.favorite_term(user, old, "2026-12-03") is True
    assert ids(user) == [old, tie]


def test_note_favorites(stack, client):
    user, other, operator = new_user(stack), new_user(stack), new_user(stack, "operator")
    old, tie, new = (new_note(stack, title) for title in ("old", "tie", "new"))
    private = new_note(stack, "private", published=False)
    subjects = [int(stack.value(f"insert into public.subjects (name) values ('{name}') returning id;")) for name in ("s1", "s2")]
    stack.sql(f"insert into public.note_subjects values ({new}, {subjects[0]}), ({new}, {subjects[1]});")

    def ids(who):
        return [row["notes"]["id"] for row in client.list_note_favorites(who)]

    def saved(note, who, include_unpublished=False):
        return client.get_note(note, include_unpublished, who)["note_favorites"]

    assert ids(user) == [] and saved(old, user) == []
    for note in (old, tie, new):
        assert client.favorite_note(user, note) is True
    assert client.favorite_note(other, old) is True
    stack.sql(f"update public.note_favorites set created_at = '2026-12-01T00:00:00Z' where user_id = '{user}' and note_id = {old};"
              f"update public.note_favorites set created_at = '2026-12-02T00:00:00.5Z' where user_id = '{user}' and note_id <> {old};")

    # 최근 순, 같은 시각이면 id가 큰 순. 다시 저장해도 처음 시각이 남아 순서가 그대로다. 다른 사용자의 행은 섞이지 않는다.
    assert client.favorite_note(user, old) is True
    assert ids(user) == [new, tie, old] and ids(other) == [old]
    first = client.list_note_favorites(user)[0]
    assert first["created_at"].startswith("2026-12-02T00:00:00.5") and first["notes"]["title"] == "new"
    assert sorted(link["subjects"]["name"] for link in first["notes"]["note_subjects"]) == ["s1", "s2"]
    assert saved(new, user) == [{"note_id": new}] and saved(new, other) == []
    assert "note_favorites" not in client.get_note(new, False)

    # 비공개·없는 노트는 저장되지 않는다. 운영자도 같다. 없는 사용자는 설정 오류다.
    for who in (user, operator):
        assert client.favorite_note(who, private) is False
        assert client.favorite_note(who, private + 100) is False
    with pytest.raises(SupabaseConfigError, match="insert status 409$"):
        client.favorite_note(str(uuid.uuid4()), old)

    # 비공개가 되면 목록에서 빠지고 다시 공개하면 돌아온다. 노트 읽기는 공개 여부를 값으로 준다.
    assert client.favorite_note(operator, tie) is True
    stack.sql(f"update public.notes set is_published = false where id = {tie};")
    assert ids(user) == [new, old] and ids(operator) == []
    assert client.get_note(tie, True, operator)["is_published"] is False and saved(tie, operator, True) == [{"note_id": tie}]
    stack.sql(f"update public.notes set is_published = true where id = {tie};")
    assert ids(user) == [new, tie, old] and ids(operator) == [tie]
    # 비공개 노트도 해제할 수 있다.
    stack.sql(f"update public.notes set is_published = false where id = {tie};")
    client.unfavorite_note(user, tie)
    stack.sql(f"update public.notes set is_published = true where id = {tie};")
    assert ids(user) == [new, old] and ids(operator) == [tie]

    # 해제는 다시 해도 되고, 다시 저장하면 맨 위로 온다. 노트를 지우면 목록에서 사라진다.
    for _ in range(2):
        client.unfavorite_note(user, old)
    client.unfavorite_note(user, private + 100)
    assert ids(user) == [new] and ids(other) == [old]
    assert client.favorite_note(user, old) is True
    assert ids(user) == [old, new]
    stack.sql(f"delete from public.notes where id = {old};")
    assert ids(user) == [new] and ids(other) == []
    # 용어 즐겨찾기와 퀴즈 후보 기록에는 쓰지 않는다.
    assert stack.value("select (select count(*) from public.favorites) + (select count(*) from public.favorite_events) "
                       "+ (select count(*) from public.term_views);") == "0"


def test_recent_notes(stack, client):
    user, other = new_user(stack), new_user(stack)
    old, tie, new = (new_note(stack, title) for title in ("오래된 노트", "같은 시각", "새 노트"))
    hidden = new_note(stack, "비공개 노트", published=False)
    for note in (old, tie, new):
        assert client.record_note_view(user, note, 20) is True
    assert client.record_note_view(other, old, 20) is True
    # 비공개이거나 없는 노트는 기록하지 않는다.
    assert client.record_note_view(user, hidden, 20) is False
    assert client.record_note_view(user, new + 100, 20) is False
    stack.sql(f"update public.note_views set viewed_at = '2026-12-01T00:00:00Z' where user_id = '{user}' and note_id = {old};"
              f"update public.note_views set viewed_at = '2026-12-02T00:00:00Z' where user_id = '{user}' and note_id <> {old};")

    def ids(who):
        return [row["notes"]["id"] for row in client.list_recent_notes(who)]

    # 최근 순, 같은 시각이면 id가 큰 순. 다른 사용자의 기록은 없다.
    assert client.list_recent_notes(user)[0] == {"notes": {"id": new, "title": "새 노트"}}
    assert ids(user) == [new, tie, old]
    assert (ids(other), ids(new_user(stack))) == ([old], [])

    # 비공개가 되면 빠지고 다시 공개하면 돌아온다.
    stack.sql(f"update public.notes set is_published = false where id = {tie};")
    assert ids(user) == [new, old]
    stack.sql(f"update public.notes set is_published = true where id = {tie};")
    assert ids(user) == [new, tie, old]

    # 다시 보면 맨 위로 온다. 보관 개수를 넘은 오래된 기록은 없어진다.
    assert client.record_note_view(user, old, 2) is True
    assert ids(user) == [old, new]

    # 기록과 노트 즐겨찾기는 서로 따로다. 기록을 지워도 즐겨찾기가 남고, 즐겨찾기를 해제해도 기록이 남는다.
    assert client.favorite_note(user, old) is True and client.favorite_note(user, new) is True
    for _ in range(2):  # 다시 지워도 같다
        assert client.delete_note_view(user, old) is None
    assert (ids(user), ids(other)) == ([new], [old])
    client.unfavorite_note(user, new)
    assert ids(user) == [new]
    assert [row["notes"]["id"] for row in client.list_note_favorites(user)] == [old]
    assert client.get_note(old, False, user)["note_favorites"] == [{"note_id": old}]

    # 퀴즈 후보를 고르는 표에는 쓰지 않는다.
    assert stack.value("select (select count(*) from public.term_views) || ':' || (select count(*) from public.favorites) "
                       "|| ':' || (select count(*) from public.favorite_events);") == "0:0:0"


def store_explanation(client, note, key="arp"):
    return client.store_ai_explanation(note_id=note, note_revision=1, term_key=key, term_label=key.upper(), sentence_hash="h",
                                       body="AI 설명", model="m", prompt_version="p")


def test_explanations_and_reports(stack, client):
    user, note = new_user(stack), new_note(stack)
    stored = store_explanation(client, note)
    explanation = stored["explanation_id"]
    assert (stored["outcome"], stored["body"], stored["review_status"]) == ("stored", "AI 설명", "pending")
    assert store_explanation(client, note)["outcome"] == "existing"
    found = client.find_term_for_explain("arp", user)
    assert found["glossary_entries"] is None and found["favorites"] == []
    assert found["ai_explanations"] == [{"id": explanation, "body": "AI 설명", "review_status": "pending"}]
    assert client.find_term_for_explain("없는, (용어).\"", user) is None

    assert client.report_target_exists("ai_explanation", explanation, user)
    assert not client.report_target_exists("quiz_item", 1, user)
    report, created = client.create_report(user, "ai_explanation", explanation, "틀림")
    assert created and report["status"] == "open"
    assert client.create_report(user, "ai_explanation", explanation, "다시") == (report, False)
    assert client.create_report(user, "ai_explanation", explanation + 100, "없음") is None
    assert client.list_admin_reports("open", 10, None) == [{
        "id": report["id"], "status": "open", "body": "틀림",
        "target": {"type": "ai_explanation", "id": explanation, "term_key_snapshot": "arp", "body": "AI 설명"}}]
    assert client.list_admin_reports("open", 10, report["id"]) == []
    assert client.get_admin_report(report["id"]) == {"id": report["id"], "status": "open", "ai_explanation_id": explanation}
    assert client.invalidate_ai_explanation(explanation) == 1
    assert client.invalidate_ai_explanation(explanation) == 0
    assert client.mark_report_resolved(report["id"], in_utc()) is True
    assert client.mark_report_resolved(report["id"], in_utc()) is False


def claim_quiz(ledger, user, amount="0.1"):
    return ledger.claim_quiz_set(user_id=user, quiz_date="2026-12-02", source_date="2026-12-01",
                                 reserved_usd=Decimal(amount), budget=BUDGET)


def test_quiz(stack, client, ledger):
    user, other = new_user(stack), new_user(stack)
    first, second = new_term(stack, "tcp"), new_term(stack, "udp")
    client.record_term_view(user, first, "2026-12-01")
    client.favorite_term(user, second, "2026-12-01")
    assert client.list_quiz_source_terms(user, "2026-12-01", "2026-12-01") == {
        "viewed": [first], "favorited": [second], "excluded": []}
    assert [(row["key"], row["glossary_entries"], row["ai_explanations"]) for row in client.list_quiz_terms([second, first])] == [
        ("tcp", {"body_markdown": "설명 tcp"}, []), ("udp", {"body_markdown": "설명 udp"}, [])]

    assert client.get_quiz_set(user, "2026-12-02") is None
    claim = claim_quiz(ledger, user)
    assert (claim.outcome, claim.attempt) == ("claimed", 1) and claim.reservation.ledger_id
    client.release_quiz_claim(claim.set_id, 1)
    assert client.get_quiz_set(user, "2026-12-02") == {"id": claim.set_id, "status": "failed", "attempt": 1, "lease_expires_at": None}
    assert claim_quiz(ledger, user).attempt == 2
    items = [{"term_id": term, "reason": reason, "question": f"문제 {term}", "answer": "답", "explanation": "해설", "difficulty": "중"}
             for term, reason in ((second, "favorited"), (first, "viewed"))]
    assert client.store_quiz_items(claim.set_id, 1, items) == "stale"
    assert client.store_quiz_items(claim.set_id, 2, items) == "stored"
    assert client.list_quiz_source_terms(user, "2026-12-01", "2026-12-02")["excluded"] == [first, second]

    rows = client.list_quiz_items(claim.set_id)
    assert [row["question"] for row in rows] == [f"문제 {second}", f"문제 {first}"]
    assert rows[0]["quiz_answers"] is None and rows[0]["quiz_followups"] == []
    item = rows[0]["id"]
    assert client.report_target_exists("quiz_item", item, user) and not client.report_target_exists("quiz_item", item, other)
    assert client.create_report(user, "quiz_item", item, "신고")[1] is True
    assert client.list_admin_reports("open", 1, None)[0]["target"]["type"] == "quiz_item"

    assert client.save_quiz_answer(user, item, "내 답") == "stored"
    assert client.save_quiz_answer(user, item, "내 답") == "same"
    assert client.save_quiz_answer(user, item, "다른 답") == "already_answered"
    assert client.save_quiz_answer(other, item, "답") == client.save_quiz_answer(user, item + 100, "답") == "not_found"
    assert client.get_quiz_item_for_answer(other, item) is None
    assert client.get_quiz_item_for_answer(user, item)["quiz_answers"]["user_answer"] == "내 답"

    assert client.reserve_followup_slot(item, 1) is True
    assert client.reserve_followup_slot(item, 1) is False
    assert client.reserve_followup_slot(item + 100, 1) is None
    assert client.save_followup_answer(item, 1, "이르다") is None
    assert client.fill_followup_slot(item, 1, "꼬리 질문") is True
    assert client.fill_followup_slot(item, 1, "또") is False
    assert client.save_followup_answer(item, 1, "꼬리 답") == "꼬리 답"
    assert client.save_followup_answer(item, 1, "다른 답") == "꼬리 답"
    client.reserve_followup_slot(item, 2)
    client.release_followup_slot(item, 1)  # 채워진 슬롯은 지우지 않는다
    assert client.delete_stale_followup_slot(item, 2, in_utc(minutes=-5)) is False
    assert client.delete_stale_followup_slot(item, 2, in_utc(minutes=5)) is True
    client.reserve_followup_slot(item, 2)
    client.release_followup_slot(item, 2)
    slots = client.get_quiz_item_for_followup(user, item)["quiz_followups"]
    assert [(slot["seq"], slot["question"], slot["user_answer"]) for slot in slots] == [(1, "꼬리 질문", "꼬리 답")]


def test_quiz_recall(stack, client, ledger, monkeypatch):
    """떠올려 보기(MEG-424). 래퍼의 조회·함수 호출을 실제 DB로 확인하고, E11·E40~E45의 응답까지 이어서 본다."""
    user, other = new_user(stack), new_user(stack)
    terms = [new_term(stack, name) for name in ("arp", "nat", "vpn")]
    claim = claim_quiz(ledger, user)
    items = [{"term_id": term, "reason": "viewed", "question": f"문제 {term}", "answer": "답", "explanation": "해설",
              "difficulty": "중", "usage_note": "쓰이는 곳" if n == 0 else None} for n, term in enumerate(terms)]
    assert client.store_quiz_items(claim.set_id, 1, items) == "stored"
    first, second, third = (row["id"] for row in client.list_quiz_items(claim.set_id))

    # 모달에서 처음 고른 값만 남고, 퀴즈를 먼저 연 날에도 빈 칸은 채워진다.
    assert client.get_quiz_day(user, "2026-12-02") is None
    client.save_quiz_prompt(user, "2026-12-02", "later", "2026-12-02T00:00:00+00:00")
    client.save_quiz_prompt(user, "2026-12-02", "start", "2026-12-02T01:00:00+00:00")
    client.quiz_open_day(user, "2026-12-03")
    client.save_quiz_prompt(user, "2026-12-03", "start", "2026-12-03T00:00:00+00:00")
    assert stack.value(f"select string_agg(prompt_choice, ',' order by quiz_date) from public.quiz_days where user_id='{user}';") == "later,start"
    assert client.get_quiz_day(user, "2026-12-02")["opened_at"] is None
    assert client.get_quiz_day(user, "2026-12-03")["opened_at"] is not None

    assert client.rate_quiz_item(user, first, "confused", "2026-12-02", "2026-12-02") == ("reveal_first", None)
    assert client.reveal_quiz_item(other, first, "2026-12-02") is False
    assert all(client.reveal_quiz_item(user, item, "2026-12-02") for item in (first, second, third))
    assert client.save_quiz_answer(user, first, "늦은 답") == "already_revealed"
    assert client.rate_quiz_item(other, first, "confused", "2026-12-02", "2026-12-02") == ("not_found", None)
    assert client.rate_quiz_item(user, first, "review_again", "2026-12-02", "2026-12-02") == ("rated", "2026-12-04")
    assert client.rate_quiz_item(user, second, "confused", "2026-12-02", "2026-12-02") == ("rated", "2026-12-07")
    assert client.rate_quiz_item(user, third, "can_explain", "2026-12-02", "2026-12-02") == ("rated", None)

    client.quiz_open_day(user, "2026-12-04")
    (review,) = client.list_quiz_day_reviews(user, "2026-12-04")
    row = review["quiz_items"]
    assert (review["revealed_at"], row["id"]) == (None, first)
    assert row["terms"] == {"id": terms[0], "label": row["terms"]["label"], "glossary_entries": {"term_id": terms[0]}}
    assert (row["usage_note"], row["pitfall_note"]) == ("쓰이는 곳", None)
    assert row["quiz_item_progress"]["next_review_on"] == "2026-12-04"
    listed = client.list_quiz_reviews(user)
    assert [(entry["quiz_items"]["id"], entry["next_review_on"]) for entry in listed] == [(first, "2026-12-04"), (second, "2026-12-07")]
    assert [shown["quiz_date"] for shown in listed[0]["quiz_items"]["quiz_day_reviews"]] == ["2026-12-04"]
    assert listed[1]["quiz_items"]["quiz_day_reviews"] == [] and client.list_quiz_reviews(other) == []

    # 엔드포인트까지 이어 본다. 2026-12-04 12:00 KST.
    monkeypatch.setitem(app.dependency_overrides, get_supabase, lambda: client)
    monkeypatch.setitem(app.dependency_overrides, require_login, lambda: SessionUser(user_id=user, role="member", display_name="t"))
    monkeypatch.setattr(quiz, "kst_now", lambda: datetime(2026, 12, 4, 12, tzinfo=timezone(timedelta(hours=9))))
    web = TestClient(app, base_url="https://testserver", headers=origin())
    (item,) = web.post("/api/quiz/today").json()["items"]
    assert (item["id"], item["kind"], item["revealed"]) == (first, "review", False) and "correct_answer" not in item
    shown = web.post(f"/api/quiz/items/{first}/reveal").json()
    assert (shown["correct_answer"], shown["usage_note"], shown["next_review_on"]) == ("답", "쓰이는 곳", "2026-12-05")
    reviews = web.get("/api/quiz/reviews").json()["items"]
    assert [(r["id"], r["skipped"], r["next_review_on"]) for r in reviews] == [(first, True, "2026-12-05"), (second, False, "2026-12-07")]
    assert web.put(f"/api/quiz/items/{first}/rating", json={"rating": "confused"}).json()["next_review_on"] == "2026-12-09"
    assert web.delete(f"/api/quiz/reviews/{second}").json() == {"item_id": second}
    assert [r["id"] for r in web.get("/api/quiz/reviews").json()["items"]] == [first]
    assert web.get("/api/quiz/prompt").json() == {"show": False, "quiz_date": "2026-12-04", "kind": None}
    assert client.remove_quiz_review(other, first, "2026-12-04") is False

    # 두 문제가 다시 나오면 정한 순서(position)대로 오고, 답한 날은 본 날과 따로 읽는다.
    stack.value(f"update public.quiz_item_progress set rating='confused', rated_at=now(), next_review_on='2026-12-04' where item_id in ({second},{third}) returning 1;")
    stack.value(f"insert into public.quiz_answers (item_id, user_answer, answered_at) values ({third}, '옛 답', '2026-11-30T15:30:00Z') returning 1;")
    client.quiz_open_day(user, "2026-12-05")
    assert [row["quiz_items"]["id"] for row in client.list_quiz_day_reviews(user, "2026-12-05")] == [second, third]
    monkeypatch.setattr(quiz, "kst_now", lambda: datetime(2026, 12, 5, 12, tzinfo=timezone(timedelta(hours=9))))
    shown = web.post(f"/api/quiz/items/{third}/reveal").json()
    assert (shown["your_answer"], shown["answered_on"], shown["rating"]) == ("옛 답", "2026-12-01", None)


def claim_payload(user, conversation, key=None):
    return {"p_user_id": user, "p_conversation_id": conversation, "p_idempotency_key": key or str(uuid.uuid4()),
            "p_question_kind": "free", "p_question_text": "질문", "p_lease_seconds": 120, "p_preset": None,
            "p_from_turn_id": None, "p_reply": None, "p_retry_of_turn_id": None}


def new_conversation(client, user):
    return client.create_agent_conversation({"user_id": user, "origin": "none"})["id"]


def test_agent_conversation(stack, client):
    user, other, note = new_user(stack), new_user(stack), new_note(stack)
    fields = {"user_id": user, "origin": "note", "note_id": note, "note_revision": 1}
    assert client.create_agent_conversation({**fields, "note_id": note + 100}) is None
    conversation = client.create_agent_conversation(fields)["id"]
    selections = [client.add_agent_selection({"conversation_id": conversation, "note_id": note, "note_revision": 1,
                                              "start": n, "end": n + 2, "text_snapshot": "본문"})["id"] for n in range(2)]
    client.set_agent_topic_label(user, conversation, "주제")
    client.set_agent_topic_label(user, conversation, "덮어쓰지 않는다")
    client.exclude_agent_selections(conversation, selections[:1], in_utc())
    row = client.get_agent_conversation(user, conversation)
    assert row["topic_label"] == "주제"
    assert {item["id"]: item["excluded_at"] is not None for item in row["ai_conversation_selections"]} == {
        selections[0]: True, selections[1]: False}
    assert client.get_agent_conversation(other, conversation) is None
    client.delete_agent_conversation(other, conversation)
    assert client.get_agent_conversation(user, conversation)
    client.delete_agent_conversation(user, conversation)
    assert client.get_agent_conversation(user, conversation) is None


def test_agent_turns(stack, client):
    user, other = new_user(stack), new_user(stack)
    conversation, key = new_conversation(client, user), str(uuid.uuid4())
    claim = client.claim_agent_turn(claim_payload(user, conversation, key))
    turn = claim["turn_id"]
    assert claim == {"outcome": "claimed", "turn_id": turn, "seq": 1, "turn_status": "running"}
    assert client.find_agent_turn_by_key(user, key)["id"] == turn
    assert client.find_agent_turn_by_key(other, key) is None
    assert client.touch_agent_turn(user, turn, "compose", in_utc(minutes=2), 3) is True
    source = {"ref": 1, "source_kind": "note", "source_id": "1", "cited_revision": "1", "title": "제목",
              "paragraph_snapshot": "원문", "section": None, "excerpt": "발췌"}
    finish = {"p_user_id": user, "p_turn_id": turn, "p_status": "completed", "p_result": {"답": ["값"]}, "p_sources": [source]}
    assert client.finish_agent_turn(finish) is True
    assert client.finish_agent_turn(finish) is False
    assert client.touch_agent_turn(user, turn, "compose", in_utc(minutes=2)) is False
    assert client.cancel_agent_turn(user, turn) is False
    assert client.get_agent_turn(user, turn)["status"] == "completed"
    assert client.get_agent_turn(other, turn) is None
    assert client.get_agent_turn_source(turn, 1)["paragraph_snapshot"] == "원문"
    assert client.get_agent_turn_source(turn, 2) is None

    second = client.claim_agent_turn(claim_payload(user, conversation))["turn_id"]
    assert client.cancel_agent_turn(user, second) is True
    third = client.claim_agent_turn(claim_payload(user, conversation))["turn_id"]
    assert client.expire_agent_turns(user, conversation, in_utc(), in_utc()) == 0
    assert client.expire_agent_turns(user, conversation, in_utc(hours=1), in_utc()) == 1
    fourth = client.claim_agent_turn(claim_payload(user, conversation))["turn_id"]
    client.delete_running_agent_turn(other, fourth)
    client.delete_running_agent_turn(user, third)  # 끝난 턴은 지우지 않는다
    client.delete_running_agent_turn(user, fourth)
    turns = client.list_agent_turns(user, conversation)
    assert [(row["id"], row["status"], row["failure"]) for row in turns] == [
        (turn, "completed", None), (second, "cancelled", None), (third, "failed", "interrupted")]
    assert turns[0]["result"] == {"답": ["값"]} and turns[0]["paragraph_count"] == 3
    assert turns[0]["ai_turn_sources"][0]["title"] == "제목"
    assert [row["seq"] for row in client.list_agent_turns(user, conversation, 2)] == [1, 2]


def test_agent_web_search(stack, client):
    """웹 검색 예약·기록·세기와 웹 출처 저장(MEG-389)."""
    user, other = new_user(stack), new_user(stack)
    conversation = new_conversation(client, user)
    turn = client.claim_agent_turn(claim_payload(user, conversation))["turn_id"]
    client.request_agent_turn_web(other, turn)
    assert client.list_agent_turns(user, conversation)[0]["web_requested"] is False
    client.request_agent_turn_web(user, turn)
    [row] = client.list_agent_turns(user, conversation)
    assert (row["web_requested"], row["web_status"], row["web_reason"]) == (True, None, None)

    today = datetime.fromisoformat(stack.value("select (now() at time zone 'Asia/Seoul')::date")).date()
    tomorrow = today + timedelta(days=1)
    total = client.count_web_searches(today, tomorrow)
    assert client.reserve_web_search(other, turn, 10, 3000, Decimal("0.007")) == "not_running"
    assert client.reserve_web_search(user, turn, 10, 3000, Decimal("0.007")) == "reserved"
    assert client.reserve_web_search(user, turn, 10, 3000, Decimal("0.007")) == "exists"
    assert client.count_web_searches(today, tomorrow) == total + 1
    assert client.count_web_searches(today, tomorrow, user_id=user) == 1
    assert client.count_web_searches(today, tomorrow, user_id=other) == 0
    assert client.count_web_searches(tomorrow, tomorrow + timedelta(days=1), user_id=user) == 0
    client.finish_web_search(turn, "ok", 10, 3, in_utc())
    client.finish_web_search(turn, "failed", None, None, in_utc())  # 끝난 기록은 그대로다
    assert stack.value(f"select concat_ws(',', status, result_count, kept_count, cost_usd, finished_at is not null) "
                       f"from public.ai_web_searches where turn_id = '{turn}'") == "ok,10,3,0.007000,t"

    source = {"ref": 1, "source_kind": "web", "source_id": "web:" + "0" * 64, "cited_revision": "2026-12-30T00:00:00Z",
              "title": "제목", "excerpt": "발췌", "url": "https://web.dev/a"}
    assert client.finish_agent_turn({"p_user_id": user, "p_turn_id": turn, "p_status": "completed", "p_result": {"답": 1},
                                     "p_sources": [source], "p_web_status": "cited", "p_web_reason": None}) is True
    [row] = client.list_agent_turns(user, conversation)
    assert (row["web_status"], row["web_reason"]) == ("cited", None)
    assert (row["ai_turn_sources"][0]["url"], row["ai_turn_sources"][0]["excerpt"]) == ("https://web.dev/a", "발췌")

    second = client.claim_agent_turn(claim_payload(user, conversation))["turn_id"]
    assert client.reserve_web_search(user, second, 1, 3000, Decimal("0.007")) == "daily_limit"
    assert client.reserve_web_search(user, second, 10, 1, Decimal("0.007")) == "monthly_limit"


def test_a_custom_error_code_arrives_in_the_body(stack, client):
    """설계 9절의 미확인 항목: 함수가 올린 MEG02가 PostgREST를 지나도 본문 code로 온다."""
    payload = claim_payload(new_user(stack), str(uuid.uuid4()))
    response = httpx.post(f"{stack.url}/rpc/agent_claim_turn", json=payload, headers={"Authorization": f"Bearer {token()}"})
    assert response.status_code == 400
    assert response.json() == {"code": "MEG02", "message": "conversation_not_found", "details": None, "hint": None}
    assert client.claim_agent_turn(payload) is None


def reserve(ledger, user, key, amount="0.1"):
    return ledger.reserve(user_id=user, kind="explain", key=key, attempt_no=1, reserved_usd=Decimal(amount),
                          budget=BUDGET, daily_count_limit=None)


def test_ledger(stack, client, ledger):
    user = new_user(stack)
    request = f"{user}:{uuid.uuid4()}"
    reservation = reserve(ledger, user, f"{request}:1", "0.123456")
    with pytest.raises(LedgerKeyExists):
        reserve(ledger, user, f"{request}:1")
    check = {"user_id": user, "kind": "explain", "budget": BUDGET, "daily_count_limit": None}
    assert ledger.check_limit(reserved_usd=Decimal("0.3"), **check) is True
    assert ledger.check_limit(reserved_usd=Decimal("0.4"), **check) is False
    with pytest.raises(AiLimitReached):
        reserve(ledger, user, f"{request}:2", "0.4")
    assert ledger.settle(reservation.ledger_id, "usage", actual_usd=Decimal("0.000001"), input_tokens=1, output_tokens=2) is True
    assert ledger.settle(reservation.ledger_id, "released") is False
    rows = client.list_ledger_rows(user, request)
    assert [(row["status"], row["attempt_no"]) for row in rows] == [("settled", 1)]
    # 금액이 부동소수로 바뀌지 않는다.
    assert stack.value("select reserved_usd || ':' || actual_usd from public.ai_usage_ledger;") == "0.123456:0.000001"


def test_rate_limit_counter(stack, client):
    store = record(SupabaseCounterStore(client))
    assert [store.hit("k", 2, 86400).allowed for _ in range(3)] == [True, True, False]
    store.release("k", 86400)
    assert stack.value("select hits from public.rate_limit_counters;") == "2"


# --- AC-3: 동시성 계약 네 가지 ---
# 잠금을 먼저 쥐어 요청 N개가 모두 DB 안에서 기다리는 것을 확인한 뒤 놓는다. 그래야 정말 동시에 겨룬다.

N = 8


def race(stack, lock, calls):
    with ThreadPoolExecutor(len(calls)) as pool, stack.hold(lock) as release_after:
        futures = [pool.submit(call) for call in calls]
        release_after(len(calls))
        return [future.result(timeout=30) for future in futures]


@pytest.fixture
def patient(stack):
    """잠금을 기다리는 동안 읽기 제한에 걸리지 않게 시간만 늘린 클라이언트."""
    return make_client(stack, timeout=30)


def test_concurrent_reservations_stay_inside_the_budget(stack, patient):
    users, store = [new_user(stack) for _ in range(N)], SupabaseLedgerStore(patient)

    def attempt(user):
        try:
            reserve(store, user, f"{user}:1", "0.2")
            return "reserved"
        except AiLimitReached:
            return "limit"

    results = race(stack, "select pg_advisory_xact_lock(hashtextextended('public.ai_reserve', 0));",
                   [lambda user=user: attempt(user) for user in users])

    assert sorted(results) == ["limit"] * 3 + ["reserved"] * 5  # 하루 1달러에 0.2달러씩
    assert stack.value("select count(*) || ':' || sum(reserved_usd) from public.ai_usage_ledger;") == "5:1.000000"


def test_concurrent_quiz_claims_have_one_winner(stack, patient):
    user, store = new_user(stack), SupabaseLedgerStore(patient)
    # 같은 날짜의 행을 넣고 커밋하지 않는다. 모두 첫 INSERT에서 기다리다가 취소되면 겨룬다.
    lock = f"insert into public.quiz_sets (user_id, quiz_date, source_date) values ('{user}', '2026-12-02', '2026-12-01');"
    results = race(stack, lock, [lambda: claim_quiz(store, user)] * N)

    assert sorted(claim.outcome for claim in results) == ["claimed"] + ["generating"] * (N - 1)
    assert len({claim.set_id for claim in results}) == 1
    assert stack.value("select (select attempt from public.quiz_sets) || ':' || (select count(*) from public.ai_usage_ledger);") == "1:1"


@pytest.mark.parametrize(("same_key", "loser"), [(False, "in_progress"), (True, "existing")])
def test_concurrent_turn_claims_have_one_winner(stack, patient, same_key, loser):
    user = new_user(stack)
    conversation, key = new_conversation(patient, user), str(uuid.uuid4())
    payloads = [claim_payload(user, conversation, key if same_key else None) for _ in range(N)]
    results = race(stack, f"select 1 from public.ai_conversations where id = '{conversation}' for update;",
                   [lambda payload=payload: patient.claim_agent_turn(payload) for payload in payloads])

    assert sorted(claim["outcome"] for claim in results) == sorted(["claimed"] + [loser] * (N - 1))
    assert len({claim["turn_id"] for claim in results}) == 1
    assert stack.value("select count(*) from public.ai_turns;") == "1"


def test_concurrent_hits_are_all_counted(stack, patient):
    store = SupabaseCounterStore(patient)
    assert store.hit("k", 5, 86400).allowed
    results = race(stack, "select 1 from public.rate_limit_counters where key = 'k' for update;",
                   [lambda: store.hit("k", 5, 86400).allowed] * N)

    assert results.count(True) == 4  # 먼저 센 한 번을 더해 한도 5
    assert stack.value("select sum(hits) from public.rate_limit_counters where key = 'k';") == str(N + 1)


# --- AC-4: 토큰 ---


@pytest.mark.parametrize("path", ["/", "/notes", "/rpc/agent_purge_expired"])
@pytest.mark.parametrize(("jwt", "status"), [
    (None, 401),
    (token(secret="another-environment-secret-0123456789"), 401),
    (token(exp=1), 401),
    # 서명이 맞아도 앱 역할이 아니면 전환하지 못한다.
    (token(role=OWNER_ROLE), 403),
    (token(role="postgres"), 403),
], ids=["none", "wrong-secret", "expired", "owner-role", "superuser"])
def test_requests_without_a_valid_token_are_rejected(stack, path, jwt, status):
    if path == "/" and status == 403:
        path = "/subjects"  # OpenAPI를 껐으므로 루트는 역할과 관계없이 404다
    assert stack.get(path, jwt).status_code == status


def test_a_wrong_token_is_a_config_error_without_the_token(stack):
    jwt = token(secret="another-environment-secret-0123456789")
    with pytest.raises(SupabaseConfigError) as info:
        make_client(stack, jwt=jwt).list_subjects()
    assert str(info.value) == "subjects select status 401"


# --- AC-5: PostgREST 장애 ---


@pytest.fixture
def api(client):
    app.dependency_overrides[get_supabase] = lambda: client
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.pop(get_supabase)


def test_the_app_answers_503_while_postgrest_is_down_and_recovers(stack, api):
    note = new_note(stack)
    assert [row["id"] for row in api.get("/api/notes").json()["notes"]] == [note]

    docker("kill", stack.postgrest)
    try:
        response = api.get("/api/notes")
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "service_unavailable"
        assert api.get("/api/health").status_code == 200
    finally:
        docker("start", stack.postgrest)
        stack.wait_for_postgrest()

    assert api.get("/api/notes").status_code == 200


def test_a_full_pool_fails_before_the_read_timeout(stack, client, patient):
    """풀 대기(3초)가 앱의 읽기 제한(5초)보다 짧아 PostgREST가 먼저 504를 준다. 앱은 503으로 낸다."""
    store = SupabaseCounterStore(patient)
    store.hit("k", 1, 86400)
    with ThreadPoolExecutor(POOL_SIZE) as pool, stack.hold(
            "select 1 from public.rate_limit_counters where key = 'k' for update;") as release_after:
        futures = [pool.submit(store.hit, "k", 1, 86400) for _ in range(POOL_SIZE)]
        # 연결 10개가 모두 잠금을 기다리는 동안 하나를 더 보낸다.
        waiting = "select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock';"
        wait_until(lambda: int(stack.value(waiting)) >= POOL_SIZE, "full pool", seconds=10)
        with pytest.raises(SupabaseUnavailable, match="^status 504$"):
            client.list_subjects()
        release_after(POOL_SIZE)
        for future in futures:
            future.result(timeout=30)


# --- AC-2: 빠진 메서드가 없는지. 반드시 맨 끝에 둔다 ---


def test_db_calls_live_only_in_the_counted_classes():
    package = Path(supabase_module.__file__).parent
    users = {path.name for path in package.glob("**/*.py")
             if any(isinstance(node, ast.Attribute) and node.attr in _DB_ENTRY
                    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))))}
    assert users == {"supabase.py", "ai_ledger.py", "rate_limit.py"}


def test_every_db_method_was_called_against_postgrest():
    assert len(EXPECTED) >= 70  # 소스를 읽는 방식이 망가져 빈 목록으로 통과하지 않게 한다
    assert EXPECTED - _covered == set(), "이 메서드를 부르는 시험을 더한다(파일 전체를 돌렸는지도 확인한다)"

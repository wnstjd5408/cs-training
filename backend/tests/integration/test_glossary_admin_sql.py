"""운영자 사전 SQL 함수 시험 (MEG-81 E20~E23). 전용·네트워크 격리 일회용 PostgreSQL 컨테이너에서만 돈다.

원격 URL이나 자격증명은 받지 않는다. 컨테이너는 실행하는 사람이 만들고 지운다(test_ai_ledger_sql.py와 같은 방식).
GLOSSARY_SQL_TEST_CONTAINER에 컨테이너 이름을 넣지 않으면 건너뛴다. 예:
    docker run -d --name meg81-sql-test --network none -e POSTGRES_PASSWORD=<임의 값> postgres:17
"""

import json
import os
import subprocess
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

import schema_support

CONTAINER = os.environ.get("GLOSSARY_SQL_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")
BUCKET = "glossary-images"
# run_sessions가 쓰는 데이터베이스 이름. 각 시험이 시작할 때 넣는다.
DATABASE_FOR_SESSIONS: list[str] = []


def run_sql(database, query, *, expect_ok=True):
    result = schema_support.send(CONTAINER, database, query)
    if expect_ok:
        assert result.returncode == 0, result.stderr
        return result.stdout.strip()
    assert result.returncode != 0, "expected failure"
    return result.stderr


def sql(database, query):
    return run_sql(database, query)


def as_service(query):
    """FastAPI가 쓰는 service_role 권한으로 실행한다."""
    return f"set role service_role; {query}"


@pytest.fixture(scope="module")
def database():
    with schema_support.seeded_database(CONTAINER, "meg81") as name:
        yield name


@pytest.fixture
def db(database):
    sql(database, """
      delete from public.ai_explanations; delete from public.quiz_sets; delete from public.storage_delete_jobs;
      delete from public.term_views; delete from public.favorites; delete from public.favorite_events;
      delete from public.terms; delete from public.notes where title = 'meg81 race note'; delete from public.profiles; delete from auth.users;
    """)
    return database


def new_user(database, role="operator"):
    user = str(uuid.uuid4())
    sql(database, f"insert into auth.users values ('{user}'); insert into public.profiles (user_id, role) values ('{user}', '{role}');")
    return user


def upsert(database, key, label, body, user):
    out = sql(database, as_service(
        f"select public.glossary_upsert_entry('{key}', '{label}', '{body}', '{user}')::text;"))
    return json.loads(out)


def add_ai_explanation(database, term_id, key):
    return int(sql(database, f"""
      insert into public.ai_explanations (term_id, term_key_snapshot, body, model, prompt_version)
      values ({term_id}, '{key}', 'synthetic ai body', 'test-model', 'v1') returning id;
    """))


def valid_ai_count(database, term_id):
    return int(sql(database, f"select count(*) from public.ai_explanations where term_id = {term_id} and invalidated_at is null;"))


# --- E20 / AC-2: 사전 등록이 AI 설명보다 우선한다 ---


def test_new_key_creates_glossary_term_and_entry(db):
    user = new_user(db)
    result = upsert(db, "exampleterm", "ExampleTerm", "synthetic body", user)
    assert result["created"] is True and result["key"] == "exampleterm" and result["label"] == "ExampleTerm"
    row = sql(db, f"select t.source || '|' || e.body_markdown || '|' || e.updated_by from public.terms t "
                  f"join public.glossary_entries e on e.term_id = t.id where t.id = {result['id']};")
    assert row == f"glossary|synthetic body|{user}"


def test_ai_term_becomes_glossary_and_its_explanations_are_invalidated(db):
    user = new_user(db)
    term_id = int(sql(db, "insert into public.terms (key, label, source) values ('aiterm', 'aiterm', 'ai') returning id;"))
    # 용어당 유효한 설명은 하나다(ai_explanations_active_term_idx). 이미 무효화된 설명 하나를 더 둔다.
    old = add_ai_explanation(db, term_id, "aiterm")
    sql(db, f"update public.ai_explanations set invalidated_at = now() - interval '1 day' where id = {old};")
    add_ai_explanation(db, term_id, "aiterm")
    other = int(sql(db, "insert into public.terms (key, label, source) values ('other', 'other', 'ai') returning id;"))
    add_ai_explanation(db, other, "other")

    result = upsert(db, "aiterm", "AiTerm", "dictionary body", user)

    assert result == {"id": term_id, "key": "aiterm", "label": "AiTerm", "created": True}
    assert sql(db, f"select source from public.terms where id = {term_id};") == "glossary"
    assert valid_ai_count(db, term_id) == 0
    # 무효화는 행을 지우지 않는다. 다른 용어의 설명은 그대로다.
    assert sql(db, f"select count(*) from public.ai_explanations where term_id = {term_id};") == "2"
    assert valid_ai_count(db, other) == 1


def test_second_upsert_updates_and_reports_not_created(db):
    user = new_user(db)
    first = upsert(db, "exampleterm", "ExampleTerm", "old", user)
    second = upsert(db, "exampleterm", "EXAMPLETERM", "new", user)
    assert second == {"id": first["id"], "key": "exampleterm", "label": "EXAMPLETERM", "created": False}
    assert sql(db, f"select body_markdown from public.glossary_entries where term_id = {first['id']};") == "new"
    assert sql(db, "select count(*) from public.terms;") == "1"


def test_unnormalized_key_is_rejected_by_the_schema(db):
    user = new_user(db)
    error = run_sql(db, as_service(f"select public.glossary_upsert_entry('Upper', 'Upper', '', '{user}');"),
                    expect_ok=False)
    assert "terms_key_normalized_check" in error


def test_concurrent_upserts_of_the_same_key_make_one_term(db):
    user = new_user(db)
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda i: upsert(db, "race", f"Race{i}", f"b{i}", user), range(6)))
    assert len({r["id"] for r in results}) == 1
    assert sum(r["created"] for r in results) == 1
    assert sql(db, "select count(*) from public.glossary_entries;") == "1"


# --- E21 / AC-3: 사전 설명·이미지만 지우고 용어와 사용자 데이터는 남는다 ---


def seed_glossary_with_user_data(db):
    user = new_user(db, "member")
    operator = new_user(db)
    term_id = upsert(db, "keepme", "KeepMe", "body", operator)["id"]
    sql(db, f"""
      insert into public.glossary_images (term_id, storage_path, alt) values
        ({term_id}, 'terms/{term_id}/a.png', null), ({term_id}, 'terms/{term_id}/b.png', 'b');
      insert into public.favorites (user_id, term_id) values ('{user}', {term_id});
      insert into public.favorite_events (user_id, term_id, study_date) values ('{user}', {term_id}, '2026-10-30');
      insert into public.term_views (user_id, term_id, study_date) values ('{user}', {term_id}, '2026-10-30');
      insert into public.quiz_sets (user_id, quiz_date, source_date) values ('{user}', '2026-10-31', '2026-10-30');
      insert into public.quiz_set_terms (set_id, term_id, reason)
        select id, {term_id}, 'favorited' from public.quiz_sets where user_id = '{user}';
    """)
    return term_id


def test_delete_entry_keeps_term_and_user_data_and_sets_source_ai(db):
    term_id = seed_glossary_with_user_data(db)

    out = json.loads(sql(db, as_service(f"select public.glossary_delete_entry({term_id}, '{BUCKET}')::text;")))

    assert [job["object_path"] for job in out["jobs"]] == [f"terms/{term_id}/a.png", f"terms/{term_id}/b.png"]
    assert sql(db, f"select source from public.terms where id = {term_id};") == "ai"
    assert sql(db, f"select count(*) from public.glossary_entries where term_id = {term_id};") == "0"
    assert sql(db, f"select count(*) from public.glossary_images where term_id = {term_id};") == "0"
    counts = sql(db, f"""select (select count(*) from public.favorites where term_id = {term_id}) || ',' ||
                               (select count(*) from public.favorite_events where term_id = {term_id}) || ',' ||
                               (select count(*) from public.term_views where term_id = {term_id}) || ',' ||
                               (select count(*) from public.quiz_set_terms where term_id = {term_id});""")
    assert counts == "1,1,1,1"
    jobs = sql(db, "select bucket || ':' || object_path || ':' || status from public.storage_delete_jobs order by id;")
    assert jobs.splitlines() == [f"{BUCKET}:terms/{term_id}/a.png:pending", f"{BUCKET}:terms/{term_id}/b.png:pending"]


def test_delete_entry_of_ai_or_missing_term_changes_nothing(db):
    term_id = int(sql(db, "insert into public.terms (key, label, source) values ('aionly', 'aionly', 'ai') returning id;"))
    assert sql(db, as_service(f"select public.glossary_delete_entry({term_id}, '{BUCKET}') is null;")) == "t"
    assert sql(db, as_service(f"select public.glossary_delete_entry(987654, '{BUCKET}') is null;")) == "t"
    assert sql(db, "select count(*) from public.storage_delete_jobs;") == "0"


def test_entry_can_be_registered_again_after_delete(db):
    term_id = seed_glossary_with_user_data(db)
    sql(db, as_service(f"select public.glossary_delete_entry({term_id}, '{BUCKET}');"))
    again = upsert(db, "keepme", "KeepMe", "again", new_user(db))
    assert again["id"] == term_id and again["created"] is True


# --- E22·E23 ---


def test_add_image_inserts_row_and_removes_its_upload_job(db):
    term_id = upsert(db, "pic", "Pic", "", new_user(db))["id"]
    job = sql(db, f"insert into public.storage_delete_jobs (bucket, object_path) values ('{BUCKET}', 'terms/{term_id}/x.png') returning id;")
    image_id = sql(db, as_service(f"select public.glossary_add_image({term_id}, 'terms/{term_id}/x.png', 'alt', {job});"))
    assert sql(db, f"select term_id || ':' || storage_path || ':' || alt from public.glossary_images where id = {image_id};") \
        == f"{term_id}:terms/{term_id}/x.png:alt"
    assert sql(db, "select count(*) from public.storage_delete_jobs;") == "0"


def test_add_image_to_term_without_entry_returns_null_and_keeps_job(db):
    term_id = int(sql(db, "insert into public.terms (key, label, source) values ('noentry', 'noentry', 'ai') returning id;"))
    job = sql(db, f"insert into public.storage_delete_jobs (bucket, object_path) values ('{BUCKET}', 'terms/{term_id}/y.png') returning id;")
    assert sql(db, as_service(f"select public.glossary_add_image({term_id}, 'terms/{term_id}/y.png', null, {job}) is null;")) == "t"
    assert sql(db, "select count(*) from public.glossary_images;") == "0"
    assert sql(db, f"select status from public.storage_delete_jobs where id = {job};") == "pending"


def test_delete_image_checks_owner_term_and_records_a_job(db):
    operator = new_user(db)
    term_id = upsert(db, "one", "One", "", operator)["id"]
    other_id = upsert(db, "two", "Two", "", operator)["id"]
    image_id = sql(db, f"insert into public.glossary_images (term_id, storage_path) values ({term_id}, 'terms/{term_id}/z.png') returning id;")

    assert sql(db, as_service(f"select public.glossary_delete_image({other_id}, {image_id}, '{BUCKET}') is null;")) == "t"
    out = json.loads(sql(db, as_service(f"select public.glossary_delete_image({term_id}, {image_id}, '{BUCKET}')::text;")))

    assert out["object_path"] == f"terms/{term_id}/z.png"
    assert sql(db, "select count(*) from public.glossary_images;") == "0"
    assert sql(db, f"select status from public.storage_delete_jobs where id = {out['job_id']};") == "pending"


CALLS = [
    "select public.glossary_upsert_entry('k', 'k', '', '00000000-0000-0000-0000-000000000000')",
    f"select public.glossary_delete_entry(1, '{BUCKET}')",
    "select public.glossary_add_image(1, 'p', null, 1)",
    f"select public.glossary_delete_image(1, 1, '{BUCKET}')",
]


@pytest.mark.parametrize("role", ["anon", "authenticated"])
@pytest.mark.parametrize("call", CALLS, ids=["upsert", "delete_entry", "add_image", "delete_image"])
def test_only_service_role_can_execute(db, role, call):
    error = run_sql(db, f"set role {role}; {call};", expect_ok=False)
    assert "permission denied" in error


# --- 리뷰 지적 회귀 ---


def test_add_image_fails_and_rolls_back_when_the_upload_job_is_gone_or_mismatched(db):
    term_id = upsert(db, "guard", "Guard", "", new_user(db))["id"]
    done = sql(db, f"insert into public.storage_delete_jobs (bucket, object_path, status) values ('{BUCKET}', 'terms/{term_id}/d.png', 'done') returning id;")
    pending = sql(db, f"insert into public.storage_delete_jobs (bucket, object_path) values ('{BUCKET}', 'terms/{term_id}/other.png') returning id;")
    for job, path in ((done, f"terms/{term_id}/d.png"), (pending, f"terms/{term_id}/d.png"), (999999, f"terms/{term_id}/d.png")):
        error = run_sql(db, as_service(f"select public.glossary_add_image({term_id}, '{path}', null, {job});"), expect_ok=False)
        assert "missing or already processed" in error
    assert sql(db, "select count(*) from public.glossary_images;") == "0"
    assert sql(db, f"select status from public.storage_delete_jobs where id = {pending};") == "pending"


def open_psql(database):
    return subprocess.Popen(["docker", "exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", database,
                             "-v", "ON_ERROR_STOP=1", "-qAt"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, encoding="utf-8")


def run_sessions(first_sql, second_sql, delay=1.0):
    """첫 세션을 먼저 시작하고 delay초 뒤 둘째 세션을 시작한다. 각 세션의 (종료 코드, 출력, 오류)를 돌려준다."""
    first, second = open_psql(DATABASE_FOR_SESSIONS[0]), open_psql(DATABASE_FOR_SESSIONS[0])
    first.stdin.write(schema_support.translate(first_sql))
    first.stdin.close()
    time.sleep(delay)
    second.stdin.write(schema_support.translate(second_sql))
    second.stdin.close()
    return [(proc.wait(timeout=60), proc.stdout.read(), proc.stderr.read()) for proc in (first, second)]


def new_published_note(database):
    row = sql(database, "insert into public.notes (title, is_published) values ('meg81 race note', true) returning id || ',' || revision;")
    note_id, revision = row.split(",")
    return int(note_id), int(revision)


def store_call(note, key, label):
    note_id, revision = note
    return (f"select out_outcome from public.ai_store_explanation({note_id}, {revision}, '{key}', '{label}', "
            f"'{'h' * 64}', 'synthetic ai body', 'test-model', 'v1');")


# --- 리뷰 지적(2026-11-02 P2): 사전 등록(E20)과 AI 설명 저장(E09)이 겹쳐도 AI 설명이 무효화를 피하지 못한다 ---


def test_ai_store_waits_for_an_uncommitted_dictionary_registration_and_stores_nothing(db):
    """E20이 커밋 전일 때 E09가 오면, E09는 E20이 끝나길 기다린 뒤 사전 용어임을 보고 저장하지 않는다."""
    operator = new_user(db)
    note = new_published_note(db)
    sql(db, "insert into public.terms (key, label, source) values ('racea', 'RaceA', 'ai');")
    DATABASE_FOR_SESSIONS[:] = [db]
    e20, e09 = run_sessions(
        f"""set role service_role; begin;
            select public.glossary_upsert_entry('racea', 'RaceA', 'dictionary', '{operator}');
            select pg_sleep(2.5); commit;""",
        "set role service_role; " + store_call(note, "racea", "RaceA"),
    )
    assert e20[0] == 0 and e09[0] == 0, (e20, e09)
    assert e09[1].strip() == "glossary", e09
    assert sql(db, "select count(*) from public.ai_explanations where term_key_snapshot = 'racea' and invalidated_at is null;") == "0"
    assert sql(db, "select source from public.terms where key = 'racea';") == "glossary"


def test_dictionary_registration_waits_for_an_uncommitted_ai_store_and_invalidates_it(db):
    """E09가 커밋 전일 때 E20이 오면, E20은 E09가 끝나길 기다린 뒤 방금 저장된 설명까지 무효화한다."""
    operator = new_user(db)
    note = new_published_note(db)
    sql(db, "insert into public.terms (key, label, source) values ('raceb', 'RaceB', 'ai');")
    DATABASE_FOR_SESSIONS[:] = [db]
    e09, e20 = run_sessions(
        "set role service_role; begin; " + store_call(note, "raceb", "RaceB") + " select pg_sleep(2.5); commit;",
        f"set role service_role; select public.glossary_upsert_entry('raceb', 'RaceB', 'dictionary', '{operator}');",
    )
    assert e09[0] == 0 and e20[0] == 0, (e09, e20)
    assert e09[1].split()[0] == "stored", e09
    assert sql(db, "select count(*) from public.ai_explanations where term_key_snapshot = 'raceb' and invalidated_at is null;") == "0"
    assert sql(db, "select count(*) from public.ai_explanations where term_key_snapshot = 'raceb';") == "1"
    assert sql(db, "select source from public.terms where key = 'raceb';") == "glossary"


def test_new_term_created_by_ai_store_and_dictionary_registration_at_once_ends_without_a_valid_ai_explanation(db):
    """용어 행이 아직 없을 때 두 쪽이 동시에 만들려 해도, 사전 용어에 유효한 AI 설명이 남지 않는다."""
    operator = new_user(db)
    note = new_published_note(db)
    DATABASE_FOR_SESSIONS[:] = [db]
    e09, e20 = run_sessions(
        "set role service_role; begin; " + store_call(note, "racec", "RaceC") + " select pg_sleep(2.5); commit;",
        f"set role service_role; select public.glossary_upsert_entry('racec', 'RaceC', 'dictionary', '{operator}');",
    )
    assert e09[0] == 0 and e20[0] == 0, (e09, e20)
    assert sql(db, "select count(*) from public.ai_explanations where term_key_snapshot = 'racec' and invalidated_at is null;") == "0"
    assert sql(db, "select source from public.terms where key = 'racec';") == "glossary"


def test_delete_entry_takes_locks_in_the_same_order_as_upsert(db):
    """E20은 terms → glossary_entries 순서로 잠근다. E21이 반대로 잡으면 서로를 기다린다(교착).

    세션 1이 E20의 첫 단계(terms 행 잠금)를 흉내 내 쥐고 있는 동안 E21을 부르고, 세션 1이 E20의 둘째 단계
    (glossary_entries 갱신)로 넘어간다. E21이 terms를 먼저 잠그면 E21이 기다리기만 하고 둘 다 끝난다.
    """
    term_id = upsert(db, "ordering", "Ordering", "", new_user(db))["id"]

    holder = open_psql(db)
    deleter = open_psql(db)
    holder.stdin.write(f"""begin;
      update public.terms set label = label where id = {term_id};
      select pg_sleep(2.5);
      update public.glossary_entries set body_markdown = 'x' where term_id = {term_id};
      commit;""")
    holder.stdin.close()
    time.sleep(1)
    deleter.stdin.write(schema_support.translate(as_service(f"select public.glossary_delete_entry({term_id}, '{BUCKET}');")))
    deleter.stdin.close()
    results = {name: (proc.wait(timeout=60), proc.stderr.read()) for name, proc in (("holder", holder), ("deleter", deleter))}
    assert results["holder"][0] == 0 and results["deleter"][0] == 0, results
    assert not any("deadlock" in err for _, err in results.values())


def test_concurrent_upsert_delete_and_add_image_keep_a_consistent_state(db):
    operator = new_user(db)
    term_id = upsert(db, "contend", "Contend", "", operator)["id"]

    def work(i):
        if i % 3 == 0:
            return sql(db, as_service(f"select public.glossary_upsert_entry('contend', 'Contend', 'b{i}', '{operator}');"))
        if i % 3 == 1:
            return sql(db, as_service(f"select public.glossary_delete_entry({term_id}, '{BUCKET}');"))
        job = sql(db, f"insert into public.storage_delete_jobs (bucket, object_path) values ('{BUCKET}', 'terms/{term_id}/{i}.png') returning id;")
        return sql(db, as_service(f"select public.glossary_add_image({term_id}, 'terms/{term_id}/{i}.png', null, {job});"))

    with ThreadPoolExecutor(max_workers=9) as pool:
        list(pool.map(work, range(18)))
    # 사전 설명이 없는데 이미지가 남는 일은 없다(E21과 E22의 잠금이 순서를 정한다).
    assert sql(db, f"""select exists (select 1 from public.glossary_images i
                                       where i.term_id = {term_id}
                                         and not exists (select 1 from public.glossary_entries e where e.term_id = i.term_id));""") == "f"


# --- MEG-249 (T4a): 사전 저장마다 오르는 개정 번호 terms.glossary_revision ---


def revision(database, term_id):
    return int(sql(database, f"select glossary_revision from public.terms where id = {term_id};"))


def test_each_save_increments_glossary_revision_by_one(db):
    """AC-1. 처음 등록하면 1이고, 같은 key를 다시 저장할 때마다 1씩 오른다. 응답 모양은 그대로다."""
    user = new_user(db)
    first = upsert(db, "revterm", "RevTerm", "v1", user)
    assert set(first) == {"id", "key", "label", "created"}
    assert revision(db, first["id"]) == 1
    for expected in (2, 3):
        again = upsert(db, "revterm", "RevTerm", f"v{expected}", user)
        assert again["id"] == first["id"] and again["created"] is False
        assert revision(db, first["id"]) == expected


def test_revision_continues_after_delete_and_registering_the_same_key_again(db):
    """AC-2. E21은 번호를 건드리지 않고, 같은 key로 다시 등록하면 0이나 1로 돌아가지 않고 이어서 오른다."""
    operator = new_user(db)
    term_id = upsert(db, "comeback", "Comeback", "first", operator)["id"]
    upsert(db, "comeback", "Comeback", "second", operator)
    assert revision(db, term_id) == 2

    sql(db, as_service(f"select public.glossary_delete_entry({term_id}, '{BUCKET}');"))
    assert sql(db, f"select source from public.terms where id = {term_id};") == "ai"
    assert revision(db, term_id) == 2

    again = upsert(db, "comeback", "Comeback", "third", operator)
    assert again["id"] == term_id and again["created"] is True
    assert revision(db, term_id) == 3
    upsert(db, "comeback", "Comeback", "fourth", operator)
    assert revision(db, term_id) == 4


def test_ai_term_starts_at_zero_and_ai_store_does_not_change_the_revision(db):
    """AI 설명 저장(E09)이 만든 용어는 0이고, 사전으로 처음 등록하면 1이다. 다른 용어의 번호는 그대로다."""
    note = new_published_note(db)
    out = sql(db, as_service(store_call(note, "aifirst", "AiFirst")))
    assert out.split()[0] == "stored"
    term_id = int(sql(db, "select id from public.terms where key = 'aifirst';"))
    assert revision(db, term_id) == 0

    other = upsert(db, "bystander", "Bystander", "body", new_user(db))["id"]
    upsert(db, "aifirst", "AiFirst", "dictionary", new_user(db))
    assert revision(db, term_id) == 1
    assert revision(db, other) == 1

    # 사전에서 지워 AI 용어로 돌아간 뒤 E09가 설명을 저장해도 번호는 그대로다.
    sql(db, as_service(f"select public.glossary_delete_entry({term_id}, '{BUCKET}');"))
    out = sql(db, as_service(store_call(note, "aifirst", "AiFirst")))
    assert out.split()[0] == "stored"
    assert revision(db, term_id) == 1


def test_concurrent_saves_of_the_same_key_increment_once_each(db):
    """동시에 저장해도 저장 하나에 번호 하나씩 오른다(갱신이 terms 행을 잠근다)."""
    user = new_user(db)
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda i: upsert(db, "racerev", f"RaceRev{i}", f"b{i}", user), range(6)))
    assert len({r["id"] for r in results}) == 1
    assert revision(db, results[0]["id"]) == 6


def test_negative_revision_is_rejected_by_the_schema(db):
    term_id = upsert(db, "guardrev", "GuardRev", "", new_user(db))["id"]
    error = run_sql(db, f"update public.terms set glossary_revision = -1 where id = {term_id};", expect_ok=False)
    assert "terms_glossary_revision_check" in error


@schema_support.supabase_only(reason="Supabase 마이그레이션 하나의 적용 전후를 비교한다. 기준 스키마에는 이전 상태가 없다(MEG-355)")
def test_migration_keeps_existing_rows_and_starts_them_at_zero(database):
    """추가만 하는 마이그레이션이다. 이전 마이그레이션까지 적용한 DB의 사전 항목은 값이 그대로이고 번호는 0이다.

    그 뒤 처음 저장하면 1이 된다. database 고정물은 역할(anon·authenticated·service_role)을 만들려고 받는다.
    """
    name = "meg249_" + uuid.uuid4().hex
    migrations = sorted(schema_support.SUPABASE_MIGRATIONS.glob("*.sql"))
    target = next(m for m in migrations if m.name.endswith("_glossary_revision.sql"))
    sql("postgres", f"create database {name};")
    try:
        sql(name, "create schema auth; create table auth.users(id uuid primary key); grant usage on schema public to service_role;")
        for migration in migrations:
            if migration.name >= target.name:
                break
            sql(name, migration.read_text(encoding="utf-8"))
        operator = new_user(name)
        old = upsert(name, "legacy", "Legacy", "legacy body", operator)
        sql(name, "insert into public.terms (key, label, source) values ('legacyai', 'legacyai', 'ai');")
        before = sql(name, "select string_agg(t.id || ':' || t.key || ':' || t.label || ':' || t.source || ':' || "
                           "coalesce(e.body_markdown, '-'), ',' order by t.id) from public.terms t "
                           "left join public.glossary_entries e on e.term_id = t.id;")

        for migration in migrations:
            if migration.name >= target.name:
                sql(name, migration.read_text(encoding="utf-8"))

        after = sql(name, "select string_agg(t.id || ':' || t.key || ':' || t.label || ':' || t.source || ':' || "
                          "coalesce(e.body_markdown, '-'), ',' order by t.id) from public.terms t "
                          "left join public.glossary_entries e on e.term_id = t.id;")
        assert after == before
        assert sql(name, "select string_agg(glossary_revision::text, ',' order by id) from public.terms;") == "0,0"
        upsert(name, "legacy", "Legacy", "edited", operator)
        assert revision(name, old["id"]) == 1
    finally:
        sql("postgres", f"drop database {name} with (force);")

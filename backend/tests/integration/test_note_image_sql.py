"""올린 노트 이미지의 표와 함수 SQL 시험 (MEG-436 AC-1~AC-5).

전용·네트워크 격리 일회용 PostgreSQL 컨테이너에서만 돈다. 노트 저장 시험과 같은 컨테이너 변수(NOTE_WRITE_TEST_CONTAINER)를 쓴다.
앱이 하는 일은 모두 앱 역할(service_role, Aurora에서는 cs_api_test)로 부른다.
"""

import json
import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

import schema_support

CONTAINER = os.environ.get("NOTE_WRITE_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")

HELD, RELEASE = 436436, 436437
PURGE = "select public.note_images_purge('bucket', 30, 100);"
TABLES = ("note_image_drafts", "note_image_uploads", "note_image_cleanup")


def sql(database, query):
    result = schema_support.send(CONTAINER, database, query)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def sql_error(database, query):
    result = schema_support.send(CONTAINER, database, query)
    assert result.returncode != 0, "expected failure"
    return result.stderr


@pytest.fixture(scope="module")
def database():
    with schema_support.seeded_database(CONTAINER, "meg436") as name:
        yield name


@pytest.fixture
def db(database):
    sql(database, "delete from public.notes; delete from public.note_image_uploads; delete from public.note_image_drafts; "
                  "delete from public.note_image_cleanup; delete from public.storage_delete_jobs;")
    return database


def operator(database):
    user = str(uuid.uuid4())
    sql(database, f"insert into auth.users values ('{user}'); insert into public.profiles (user_id, role) values ('{user}', 'operator');")
    return user


@pytest.fixture
def owner(db):
    return operator(db)


def app(database, query):
    return sql(database, f"set role service_role; {query}")


def call(database, query):
    return json.loads(app(database, query))


def text(value):
    return "null" if value is None else "'" + str(value).replace("'", "''") + "'"


def begin(database, owner, request=None, draft=None, sha="a" * 64):
    return call(database, f"select public.note_image_upload_begin('{owner}', '{request or uuid.uuid4()}', {text(draft)}, '{sha}', 'png');")


def finish(database, owner, image):
    return app(database, f"select public.note_image_upload_finish('{owner}', '{image['draft_id']}', '{image['image_key']}', "
                         f"'{image['storage_path']}', 'bucket', 7);")


def keep_sql(owner, draft):
    return f"select image_key from public.note_image_draft_keep('{owner}', '{draft}', 7);"


def upload(database, owner, draft=None):
    image = begin(database, owner, draft=draft)
    assert finish(database, owner, image) == "ready"
    return image


def body(*images):
    return "본문 " + " ".join(f"![그림](note-image:{image['image_key']})" for image in images)


def create_sql(owner, draft, markdown, any_draft=False):
    fields = json.dumps({"title": "제목", "body_markdown": markdown})
    return f"select public.note_create_with_images({text(fields)}, '{owner}', {text(draft)}, {any_draft});"


def update_sql(note, owner, draft, markdown, any_draft=False, revision=None):
    fields = json.dumps({"body_markdown": markdown})
    return (f"select public.note_update_with_images({note}, {text(fields)}, {'null' if revision is None else revision}, "
            f"'{owner}', {text(draft)}, {any_draft});")


def create(database, *args, **kwargs):
    return call(database, create_sql(*args, **kwargs))


def update(database, *args, **kwargs):
    return call(database, update_sql(*args, **kwargs))


def purge(database):
    return call(database, PURGE)


def attached(database, image):
    """연결된 노트 번호와, 본문에서 빠졌다는 표시가 있는지."""
    return sql(database, f"select note_id || ' ' || (unused_since is not null) from public.note_images where notion_block_id = '{image['image_key']}';")


def waiting(database, image):
    return sql(database, f"select count(*) from public.note_image_uploads where image_key = '{image['image_key']}';") == "1"


def queued(database, image):
    return int(sql(database, f"select count(*) from public.storage_delete_jobs where bucket = 'bucket' and object_path = '{image['storage_path']}';"))


def expire(database, image):
    sql(database, f"update public.note_image_uploads set expires_at = now() - interval '1 hour' where image_key = '{image['image_key']}';")


def unused_for(database, image, days):
    sql(database, f"update public.note_images set unused_since = now() - interval '{days} days' where notion_block_id = '{image['image_key']}';")


def during(database, held, other, *, waits, then=""):
    """held를 실행하고 커밋하지 않은 동안 other를 보낸다. (held의 결과, other의 결과)를 준다.

    waits=True면 other가 held를 기다리는 것을 확인한 뒤 커밋한다. False면 other가 기다리지 않고 끝난 뒤에 커밋한다.
    then은 커밋하기 직전에 held와 같은 트랜잭션에서 실행한다.
    """
    done = (f"exists (select from pg_stat_activity a where pg_backend_pid() = any(pg_blocking_pids(a.pid)))" if waits else
            f"exists (select from pg_locks where locktype = 'advisory' and granted and classid = 0 and objid = {RELEASE} "
            "and database = (select oid from pg_database where datname = current_database()))")
    hold = f"""begin; {held} select pg_advisory_xact_lock({HELD});
      do $$ begin
        for i in 1..600 loop
          perform pg_stat_clear_snapshot();
          if {done} then return; end if;
          perform pg_sleep(0.05);
        end loop;
        raise exception 'the other request did not behave as expected';
      end $$; {then} commit;"""
    with ThreadPoolExecutor(3) as pool:
        first = pool.submit(app, database, hold)
        while not first.done() and sql(database, "select count(*) from pg_locks where locktype = 'advisory' and granted and classid = 0 "
                                                 f"and objid = {HELD} and database = (select oid from pg_database "
                                                 "where datname = current_database());") == "0":
            time.sleep(0.05)
        second = pool.submit(call, database, other)
        if not waits:
            try:
                second.result(timeout=25)
            finally:
                sql(database, f"select pg_advisory_lock({RELEASE}); select pg_sleep(0.5);")
        held_result = first.result().splitlines()
        return held_result[0] if held_result else "", second.result()


# --- 올리기 ---


def test_a_retry_returns_the_same_key_and_another_file_is_refused(db, owner):
    request = str(uuid.uuid4())
    first = begin(db, owner, request)
    assert begin(db, owner, request) == first
    assert sql(db, "select count(*) from public.note_image_uploads;") == "1"
    assert begin(db, owner, request, sha="b" * 64) == {"status": "request_reused"}


def test_a_retry_extends_an_upload_that_was_about_to_be_cleaned(db, owner):
    request = str(uuid.uuid4())
    image = begin(db, owner, request)
    expire(db, image)
    begin(db, owner, request)
    assert purge(db)["expired"] == 0
    assert waiting(db, image)


def test_a_file_that_arrives_after_cleanup_is_queued_for_deletion(db, owner):
    image = begin(db, owner)
    expire(db, image)
    assert purge(db)["expired"] == 1
    assert queued(db, image) == 1
    assert finish(db, owner, image) == "gone"
    assert queued(db, image) == 2


def test_an_upload_that_is_not_ready_is_never_attached(db, owner):
    image = begin(db, owner)
    saved = create(db, owner, image["draft_id"], body(image))
    assert saved["missing_images"] == [image["image_key"]]
    assert attached(db, image) == ""


def test_finishing_again_after_the_save_does_not_queue_a_deletion(db, owner):
    image = upload(db, owner)
    create(db, owner, image["draft_id"], body(image))
    assert finish(db, owner, image) == "attached"
    assert queued(db, image) == 0


def test_a_cleaned_draft_is_opened_again_with_the_same_id(db, owner):
    draft = str(uuid.uuid4())
    assert begin(db, owner, draft=draft)["draft_id"] == draft


@pytest.mark.parametrize("extension", ["gif", "svg", "../png"])
def test_other_file_types_are_refused(db, owner, extension):
    assert "invalid note image upload arguments" in sql_error(
        db, f"select public.note_image_upload_begin('{owner}', gen_random_uuid(), null, repeat('a', 64), '{extension}');")


def test_finishing_with_the_wrong_draft_does_not_delete_a_live_file(db, owner):
    image = upload(db, owner)
    for wrong in (f"'{uuid.uuid4()}'", "null"):
        assert "note image upload does not match" in sql_error(
            db, f"set role service_role; select public.note_image_upload_finish('{owner}', {wrong}, '{image['image_key']}', '{image['storage_path']}', 'bucket', 7);")
    assert waiting(db, image)
    assert queued(db, image) == 0


# --- 저장과 연결 ---


def test_create_attaches_only_the_images_in_the_body(db, owner):
    used = upload(db, owner)
    left = upload(db, owner, used["draft_id"])
    saved = create(db, owner, used["draft_id"], body(used))
    assert (saved["status"], saved["missing_images"]) == ("ok", [])
    assert attached(db, used) == f"{saved['id']} false"
    assert waiting(db, left)
    later = update(db, saved["id"], owner, used["draft_id"], body(used, left))
    assert later["missing_images"] == []
    assert attached(db, left) == f"{saved['id']} false"


def test_a_lost_create_response_is_recognised(db, owner):
    image = upload(db, owner)
    first = create(db, owner, image["draft_id"], body(image))
    assert create(db, owner, image["draft_id"], "이미지를 모두 뺀 글") == {
        "status": "already_saved", "id": first["id"], "revision": first["revision"]}
    assert sql(db, "select count(*) from public.notes;") == "1"


def test_extending_a_saved_draft_keeps_its_thirty_days(db, owner):
    image = upload(db, owner)
    left = upload(db, owner, image["draft_id"])
    create(db, owner, image["draft_id"], body(image))
    assert app(db, keep_sql(owner, image["draft_id"])) == left["image_key"]
    assert finish(db, owner, left) == "ready"
    assert sql(db, "select expires_at > now() + interval '29 days' from public.note_image_drafts;") == "t"


def test_deleting_the_note_keeps_the_draft_that_another_tab_is_using(db, owner):
    image = upload(db, owner)
    left = upload(db, owner, image["draft_id"])
    note = create(db, owner, image["draft_id"], body(image))["id"]
    app(db, f"select public.note_delete({note}, 'bucket');")
    assert app(db, keep_sql(owner, image["draft_id"])) == left["image_key"]
    saved = create(db, owner, image["draft_id"], body(left))
    assert (saved["status"], saved["missing_images"]) == ("ok", [])


def test_another_operator_cannot_use_the_draft_or_its_images(db, owner):
    other = operator(db)
    image = upload(db, owner)
    assert begin(db, other, draft=image["draft_id"]) == {"status": "draft_not_found"}
    assert app(db, keep_sql(other, image["draft_id"])) == ""
    for draft, any_draft in ((image["draft_id"], False), (None, True)):
        assert create(db, other, draft, body(image), any_draft=any_draft)["missing_images"] == [image["image_key"]]
    assert waiting(db, image)


def test_a_screen_without_a_draft_id_attaches_only_when_it_says_so(db, owner):
    image = upload(db, owner)
    saved = create(db, owner, None, body(image))
    assert saved["missing_images"] == [image["image_key"]]
    assert update(db, saved["id"], owner, None, body(image), any_draft=True)["missing_images"] == []
    assert attached(db, image) == f"{saved['id']} false"


def test_a_refused_save_attaches_nothing(db, owner):
    image = upload(db, owner)
    note = create(db, owner, None, "글")["id"]
    assert update(db, note, owner, image["draft_id"], body(image), revision=99)["status"] == "stale_revision"
    fields = text(json.dumps({"body_markdown": body(image)}))
    assert "title" in sql_error(db, f"set role service_role; select public.note_create_with_images({fields}, '{owner}', '{image['draft_id']}', false);")
    assert waiting(db, image)
    assert sql(db, "select count(*) from public.notes;") == "1"


def test_create_keeps_every_field_and_the_defaults(db, owner):
    fields = {"title": "제목", "body_markdown": "글", "studied_on": "2027-01-02", "study_minutes": 30, "memo": "메모", "is_published": True}
    saved = call(db, f"select public.note_create_with_images({text(json.dumps(fields))}, '{owner}', null, false);")
    plain = create(db, owner, None, "글")
    columns = "title, body_markdown, studied_on, study_minutes, memo, is_published, needs_review, revision"
    assert sql(db, f"select {columns} from public.notes where id = {saved['id']};") == "제목|글|2027-01-02|30|메모|t|f|" + str(saved["revision"])
    assert sql(db, f"select is_published, needs_review from public.notes where id = {plain['id']};") == "f|f"


def test_the_existing_save_and_imported_images_are_untouched(db, owner):
    note = create(db, owner, None, "글")["id"]
    sql(db, f"insert into public.note_images (note_id, notion_block_id, storage_path) values ({note}, 'block', 'notes/1/a.png');")
    assert call(db, f"select public.note_update({note}, '{{\"body_markdown\": \"바꾼 글\"}}', null);")["status"] == "ok"
    update(db, note, owner, None, "이미지가 없는 글")
    purge(db)
    assert sql(db, f"select source, unused_since is null from public.note_images where note_id = {note};") == "import|t"


# --- 정리 ---


def test_the_thirty_days_restart_when_an_image_comes_back(db, owner):
    image = upload(db, owner)
    note = create(db, owner, image["draft_id"], body(image))["id"]
    update(db, note, owner, None, "뺐다")
    assert attached(db, image) == f"{note} true"
    unused_for(db, image, 31)
    update(db, note, owner, None, body(image))
    assert attached(db, image) == f"{note} false"
    update(db, note, owner, None, "다시 뺐다")
    assert purge(db)["unused"] == 0
    assert attached(db, image) == f"{note} true"


def test_cleanup_deletes_only_old_unused_uploads(db, owner):
    old = upload(db, owner)
    recent, used = upload(db, owner, old["draft_id"]), upload(db, owner, old["draft_id"])
    note = create(db, owner, old["draft_id"], body(old, recent, used))["id"]
    update(db, note, owner, None, body(used))
    unused_for(db, old, 31)
    unused_for(db, recent, 29)
    assert purge(db) == {"expired": 0, "unused": 1, "held": 0}
    assert (attached(db, old), queued(db, old)) == ("", 1)
    assert attached(db, recent) == f"{note} true"
    assert attached(db, used) == f"{note} false"


def test_cleanup_keeps_an_image_that_the_existing_save_put_back(db, owner):
    """새 화면을 되돌린 동안 옛 화면으로 되살린 이미지는 빠진 시각이 남아 있어도 지우지 않는다."""
    image = upload(db, owner)
    note = create(db, owner, image["draft_id"], body(image))["id"]
    update(db, note, owner, None, "뺐다")
    call(db, f"select public.note_update({note}, {text(json.dumps({'body_markdown': body(image)}))}, null);")
    unused_for(db, image, 31)
    assert purge(db)["unused"] == 0
    assert (attached(db, image), queued(db, image)) == (f"{note} false", 0)


def test_an_image_in_a_saved_body_is_held_until_it_is_attached(db, owner):
    """새 화면을 되돌린 동안 옛 화면이 저장하면 본문에는 키가 있고 연결은 없다."""
    image = upload(db, owner)
    note = create(db, owner, None, "글")["id"]
    call(db, f"select public.note_update({note}, {text(json.dumps({'body_markdown': body(image)}))}, null);")
    expire(db, image)
    assert purge(db) == {"expired": 0, "unused": 0, "held": 1}
    assert update(db, note, owner, None, body(image), any_draft=True)["missing_images"] == []


def test_cleanup_is_claimed_once_a_day(db):
    claim = "select public.note_image_cleanup_claim();"
    assert [app(db, claim), app(db, claim)] == ["t", "f"]
    sql(db, "update public.note_image_cleanup set started_at = now() - interval '21 hours';")
    assert [app(db, claim), app(db, claim)] == ["t", "f"]


def test_a_deleted_account_leaves_its_files_for_cleanup(db, owner):
    image = upload(db, owner)
    sql(db, f"delete from public.profiles where user_id = '{owner}';")
    expire(db, image)
    assert purge(db)["expired"] == 1
    assert queued(db, image) == 1


# --- 동시에 실행될 때 ---


def test_cleanup_skips_a_note_that_is_being_saved(db, owner):
    image, expired = upload(db, owner), upload(db, owner)
    note = create(db, owner, image["draft_id"], body(image))["id"]
    update(db, note, owner, None, "뺐다")
    unused_for(db, image, 31)
    expire(db, expired)
    _, cleaned = during(db, update_sql(note, owner, expired["draft_id"], body(image, expired)), PURGE, waits=False)
    assert (cleaned["expired"], cleaned["unused"]) == (0, 0)
    assert [attached(db, image), attached(db, expired)] == [f"{note} false"] * 2


def test_a_save_during_cleanup_succeeds_and_reports_the_lost_image(db, owner):
    image = upload(db, owner)
    note = create(db, owner, None, "글")["id"]
    expire(db, image)
    _, saved = during(db, PURGE, update_sql(note, owner, image["draft_id"], body(image)), waits=True)
    assert (saved["status"], saved["missing_images"]) == ("ok", [image["image_key"]])
    assert queued(db, image) == 1


def test_two_creates_from_one_draft_make_one_note(db, owner):
    image = upload(db, owner)
    query = create_sql(owner, image["draft_id"], body(image))
    first, second = during(db, query, query, waits=True)
    assert second["status"] == "already_saved"
    assert second["id"] == json.loads(first)["id"]
    assert sql(db, "select count(*) from public.notes;") == "1"


@pytest.mark.parametrize("action", ["keep", "finish", "save", "save without a draft id"])
def test_every_function_locks_images_in_key_order(db, owner, action):
    """첫 키를 다른 요청이 쥐고 있으면 뒤의 키를 잠그지 않은 채 기다려야 한다. 순서가 어긋난 함수가 있으면 서로 교착한다."""
    first = upload(db, owner)
    images = sorted([first] + [upload(db, owner, first["draft_id"]) for _ in range(3)], key=lambda image: image["image_key"])
    last, draft = images[-1], first["draft_id"]
    markdown = body(*reversed(images))
    query = {
        "keep": f"select to_json(count(*)) from public.note_image_draft_keep('{owner}', '{draft}', 7);",
        "finish": f"select to_json(public.note_image_upload_finish('{owner}', '{draft}', '{last['image_key']}', '{last['storage_path']}', 'bucket', 7));",
        "save": create_sql(owner, draft, markdown),
        "save without a draft id": create_sql(owner, None, markdown, any_draft=True),
    }[action]
    lock = "select image_key from public.note_image_uploads where image_key = '{}' for update"
    others = " ".join(f"{lock.format(image['image_key'])} nowait;" for image in images[1:])
    during(db, lock.format(images[0]["image_key"]) + ";", query, waits=True, then=others)


def test_adding_an_image_to_an_expired_draft_protects_it_from_cleanup(db, owner):
    draft = upload(db, owner)["draft_id"]
    sql(db, "delete from public.note_image_uploads; update public.note_image_drafts set expires_at = now() - interval '1 hour';")
    held, _ = during(db, f"select public.note_image_upload_begin('{owner}', gen_random_uuid(), '{draft}', repeat('a', 64), 'png');", PURGE, waits=False)
    assert json.loads(held)["draft_id"] == draft
    assert sql(db, f"select expires_at > now() from public.note_image_drafts where draft_id = '{draft}';") == "t"


@pytest.mark.parametrize("any_draft", [False, True])
def test_extending_a_draft_and_saving_it_both_succeed(db, owner, any_draft):
    images = [upload(db, owner)]
    images += [upload(db, owner, images[0]["draft_id"]) for _ in range(2)]
    draft = None if any_draft else images[0]["draft_id"]
    _, saved = during(db, keep_sql(owner, images[0]["draft_id"]), create_sql(owner, draft, body(*reversed(images)), any_draft=any_draft), waits=True)
    assert saved["missing_images"] == []


def test_two_notes_that_share_images_give_each_image_one_note(db, owner):
    images = [upload(db, owner), upload(db, owner)]
    note = create(db, owner, None, "글")["id"]
    first, second = during(db, update_sql(note, owner, None, body(*images), any_draft=True),
                           create_sql(owner, None, body(*reversed(images)), any_draft=True), waits=True)
    assert json.loads(first)["missing_images"] == []
    assert sorted(second["missing_images"]) == sorted(image["image_key"] for image in images)


@pytest.mark.parametrize("cleanup_first", [False, True])
def test_cleanup_and_note_deletion_queue_the_file_once(db, owner, cleanup_first):
    image = upload(db, owner)
    note = create(db, owner, image["draft_id"], body(image))["id"]
    update(db, note, owner, None, "뺐다")
    unused_for(db, image, 31)
    delete = f"select public.note_delete({note}, 'bucket');"
    during(db, PURGE if cleanup_first else delete, delete if cleanup_first else PURGE, waits=cleanup_first)
    assert sql(db, f"select count(*) from public.notes where id = {note};") == "0"
    assert queued(db, image) == 1


@pytest.mark.parametrize("save_first", [True, False])
def test_saving_and_deleting_the_note_do_not_lose_or_leak_the_file(db, owner, save_first):
    image = upload(db, owner)
    note = create(db, owner, None, "글")["id"]
    save = update_sql(note, owner, image["draft_id"], body(image))
    delete = f"select public.note_delete({note}, 'bucket');"
    during(db, save if save_first else delete, delete if save_first else save, waits=True)
    assert sql(db, f"select count(*) from public.notes where id = {note};") == "0"
    # 저장이 먼저면 노트와 함께 지울 목록에 들어가고, 삭제가 먼저면 저장이 거절돼 초안에 남는다.
    assert (queued(db, image), waiting(db, image)) == ((1, False) if save_first else (0, True))


# --- 권한 ---


@schema_support.supabase_only(reason="Aurora에는 anon과 authenticated 역할이 없다")
def test_browser_roles_cannot_use_the_tables_or_functions(db, owner):
    for role in ("anon", "authenticated"):
        for table in TABLES:
            assert "permission denied" in sql_error(db, f"set role {role}; select * from public.{table};")
        for query in (PURGE, "select public.note_image_cleanup_claim();", create_sql(owner, None, "글"), update_sql(1, owner, None, "글"),
                      keep_sql(owner, uuid.uuid4()), "select public.note_images_attach(1, '', null, null, false);",
                      f"select public.note_image_upload_begin('{owner}', gen_random_uuid(), null, repeat('a', 64), 'png');",
                      f"select public.note_image_upload_finish('{owner}', gen_random_uuid(), 'a', 'b', 'c', 7);"):
            assert "permission denied" in sql_error(db, f"set role {role}; {query}")


def test_functions_are_not_open_to_every_role(db):
    assert sql(db, "select string_agg(p.proname, ' ') from pg_proc p where p.pronamespace = 'public'::regnamespace "
                   "and p.proname like 'note\\_%image%' and has_function_privilege('public', p.oid, 'execute');") == ""


def test_only_the_app_can_change_the_tables(db):
    """표 주인과 앱 역할 말고는 아무도 쓰지 못한다. Aurora의 백업 역할은 읽기만 한다."""
    others = sql(db, "select string_agg(distinct coalesce(r.rolname, 'public') || ':' || a.privilege_type, ' ') from pg_class c "
                     "cross join lateral aclexplode(c.relacl) a left join pg_roles r on r.oid = a.grantee "
                     f"where c.oid = any(array{[f'public.{table}' for table in TABLES]}::regclass[]) and a.grantee <> c.relowner "
                     "and coalesce(r.rolname, '') <> 'service_role' and coalesce(r.rolname, '') not like 'cs\\_api\\_%';")
    assert all(grant.startswith("cs_backup_") and grant.endswith(":SELECT") for grant in others.split())

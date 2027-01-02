"""데이터 이전(MEG-365)이 사용자 ID를 바꿀 열의 목록을 최신 스키마와 대조한다.

이전 작업(db/job/load.sql, move.sql)은 사용자 ID 열을 외래 키로 찾아 바꾸고, 나머지 열에 옛 ID가 있으면 멈춘다.
새 열이 생기면 여기서 실패한다. 그 열에 사용자 ID가 들어갈 수 있는지 사람이 확인하고 목록에 더한다.
- 사용자 ID가 들어가면 profiles를 참조하는 외래 키를 둔다. 글자 안에 섞어 넣으면 move.sql이 바꾸도록 함께 고친다.
- 들어가지 않으면 OTHER_COLUMNS에 더한다.
두 스키마에서 모두 돈다. 이전이 끝나면 이 시험과 db/job의 이전 SQL을 함께 지운다.
"""

import os
import re

import pytest

import schema_support

CONTAINER = os.environ.get("AI_LEDGER_TEST_CONTAINER")
pytestmark = pytest.mark.skipif(not CONTAINER, reason="dedicated local PostgreSQL container not selected")

# profiles.user_id와 그 값을 참조하는 외래 키의 열. 이전할 때 새 ID로 바꾼다.
USER_COLUMNS = {
    "ai_conversations.user_id", "ai_turns.user_id", "ai_usage_ledger.user_id", "ai_web_searches.user_id", "favorite_events.user_id",
    "favorites.user_id", "glossary_entries.updated_by", "note_favorites.user_id", "note_image_drafts.owner_id", "note_image_uploads.owner_id", "note_views.user_id", "profiles.user_id", "quiz_day_reviews.user_id", "quiz_days.user_id",
    "quiz_item_progress.user_id", "quiz_sets.user_id", "reports.user_id", "term_views.user_id",
}
# 글자 안에 사용자 ID가 섞인 열. move.sql이 앞부분을 바꾼다.
USER_ID_IN_TEXT = {"ai_usage_ledger.idempotency_key"}
# 사용자 ID를 담을 수 있는 타입이지만 담지 않는 열. 실제 데이터에 있으면 move가 멈춘다.
OTHER_COLUMNS = {
    "ai_conversation_selections": "conversation_id id text_snapshot",
    "ai_conversations": "id origin topic_label wiki_ref",
    "ai_explanations": "body model prompt_version review_status sentence_hash term_key_snapshot",
    "ai_turn_sources": "cited_revision excerpt paragraph_snapshot section source_id source_kind title turn_id url",
    "ai_turns": "conversation_id failure from_turn_id id idempotency_key model_id preset prompt_version question_kind question_text "
                "reply result retrieval_version retry_of_turn_id status step web_reason web_status",
    "ai_usage_ledger": "kind settle_basis status",
    "ai_web_searches": "status turn_id",
    "glossary_entries": "body_markdown",
    "glossary_images": "alt storage_path",
    "note_image_drafts": "draft_id",
    "note_image_uploads": "draft_id image_key request_id source_sha256 status storage_path",
    "note_images": "alt notion_block_id source storage_path",
    "note_sources": "label url",
    "notes": "body_markdown importance memo notion_page_id title",
    "profiles": "display_name role",
    "quiz_answers": "user_answer",
    "quiz_followups": "question user_answer",
    "quiz_day_reviews": "rating",
    "quiz_days": "prompt_choice",
    "quiz_item_progress": "rating",
    "quiz_items": "answer difficulty explanation pitfall_note question usage_note",
    "quiz_set_terms": "reason",
    "quiz_sets": "status",
    "rate_limit_counters": "key",
    "reports": "body status",
    "storage_delete_jobs": "bucket last_error_kind object_path status",
    "subjects": "name",
    "terms": "key label source",
}
# 사용자 ID가 들어갈 수 없는 타입. 이 밖의 타입은 모두 목록에 있어야 한다.
SAFE_TYPES = "bigint integer smallint numeric boolean date".split() + ["timestamp with time zone"]


@pytest.fixture(scope="module")
def database():
    with schema_support.schema_database(CONTAINER, "meg365_columns") as name:
        yield name


def query(database, sql):
    return set(schema_support.run(CONTAINER, database, sql).split())


def risky_columns(database):
    safe = ", ".join(f"'{name}'::regtype" for name in SAFE_TYPES)
    return query(database, f"""select c.relname || '.' || a.attname from pg_class c join pg_attribute a on a.attrelid = c.oid
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
        and a.atttypid not in ({safe});""")


def user_columns(database, change=""):
    """이전 작업이 실제로 쓰는 뷰의 정의를 그대로 실행한다."""
    source = (schema_support.ROOT / "db" / "job" / "load.sql").read_text(encoding="utf-8")
    view = re.search(r"^create view cs_import\._user_columns as\n(.*?;)$", source, re.S | re.M)
    assert view, "cs_import._user_columns is missing in db/job/load.sql"
    return query(database, f"begin; {change} create temp view user_columns as {view[1]} "
                           "select table_name || '.' || column_name from user_columns; rollback;")


def test_every_column_that_can_hold_a_user_id_is_listed(database):
    listed = USER_COLUMNS | USER_ID_IN_TEXT | {f"{table}.{name}" for table, names in OTHER_COLUMNS.items() for name in names.split()}
    found = risky_columns(database)
    assert found == listed, f"new: {sorted(found - listed)}, gone: {sorted(listed - found)}"


def test_user_columns_are_the_ones_that_reference_profiles(database):
    assert user_columns(database) == USER_COLUMNS


def test_a_new_reference_to_profiles_is_found(database):
    change = ("create table public.x (who uuid unique references public.profiles (user_id)); "
              "create table public.y (via uuid references public.x (who));")
    assert user_columns(database, change) == USER_COLUMNS | {"x.who", "y.via"}

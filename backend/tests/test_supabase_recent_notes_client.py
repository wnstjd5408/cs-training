"""최근 본 노트(MEG-416) Supabase 래퍼의 HTTP 모양. 네트워크 없이 돈다. 실제 DB에서의 동작은 integration/test_postgrest_client.py가 본다."""

import json

import httpx
import pytest

from app.supabase import SupabaseConfigError, SupabaseUnavailable
from test_supabase_favorites_client import USER_ID, recording_client


def test_list_joins_only_published_notes_newest_first():
    rows = [{"notes": {"id": 41, "title": "합성 노트"}}]
    client, seen = recording_client([httpx.Response(200, json=rows)])
    assert client.list_recent_notes(USER_ID) == rows
    assert seen[0].method == "GET" and seen[0].url.path == "/rest/v1/note_views"
    assert dict(seen[0].url.params) == {
        "user_id": f"eq.{USER_ID}",
        "notes.is_published": "eq.true",
        "select": "notes!inner(id,title)",
        "order": "viewed_at.desc,note_id.desc",
    }


@pytest.mark.parametrize("recorded", [True, False])
def test_record_calls_the_function_with_the_session_user(recorded):
    client, seen = recording_client([httpx.Response(200, json=recorded)])
    assert client.record_note_view(USER_ID, 41, 20) is recorded
    assert seen[0].method == "POST" and seen[0].url.path == "/rest/v1/rpc/note_view_record"
    assert json.loads(seen[0].content) == {"p_user_id": USER_ID, "p_note_id": 41, "p_keep": 20}


def test_record_without_a_boolean_answer_is_a_configuration_error():
    client, _ = recording_client([httpx.Response(204)])
    with pytest.raises(SupabaseConfigError):
        client.record_note_view(USER_ID, 41, 20)


def test_delete_removes_only_that_users_record():
    client, seen = recording_client([httpx.Response(204)])
    assert client.delete_note_view(USER_ID, 41) is None
    assert seen[0].method == "DELETE" and seen[0].url.path == "/rest/v1/note_views"
    assert dict(seen[0].url.params) == {"user_id": f"eq.{USER_ID}", "note_id": "eq.41"}


@pytest.mark.parametrize("status,error", [(401, SupabaseConfigError), (404, SupabaseConfigError), (503, SupabaseUnavailable)])
def test_failures_keep_the_common_kinds_without_details(status, error):
    for call in (lambda c: c.list_recent_notes(USER_ID), lambda c: c.record_note_view(USER_ID, 41, 20), lambda c: c.delete_note_view(USER_ID, 41)):
        client, _ = recording_client([httpx.Response(status, json={"message": "secret-detail"})])
        with pytest.raises(error) as caught:
            call(client)
        assert "secret-detail" not in str(caught.value)

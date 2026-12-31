"""CS Agent 대화·턴(MEG-234) Supabase 래퍼의 HTTP 모양. 요청 주소·필터·헤더·본문과 오류 판정을 고정한다. 네트워크 없이 돈다.

남의 행을 읽지 못하게 하는 user_id 필터와, 끝난 턴을 건드리지 않는 조건부 갱신 필터가 빠지지 않는지를 특히 본다.
"""

import json
from datetime import date
from decimal import Decimal

import httpx
import pytest

from app.supabase import WIKI_PAGE_SIZE, SupabaseClient, SupabaseConfigError, SupabaseUnavailable

USER_ID = "00000000-0000-4000-8000-00000000000a"
CONVERSATION = "11111111-1111-4111-8111-111111111111"
TURN = "22222222-2222-4222-8222-222222222222"


def recording_client(responses):
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responses[len(seen) - 1]

    http = httpx.Client(transport=httpx.MockTransport(handler))
    return SupabaseClient("https://project.supabase.co/", "sb_secret_test", http), seen


def test_creating_a_conversation_posts_the_row_and_returns_it():
    row = {"id": CONVERSATION, "user_id": USER_ID, "origin": "none"}
    client, seen = recording_client([httpx.Response(201, json=[row])])
    assert client.create_agent_conversation({"user_id": USER_ID, "origin": "none", "topic_label": ""}) == row
    request = seen[0]
    assert request.method == "POST" and request.url.path == "/rest/v1/ai_conversations"
    assert request.headers["Prefer"] == "return=representation"
    assert json.loads(request.content) == {"user_id": USER_ID, "origin": "none", "topic_label": ""}
    assert "user_id" in dict(request.url.params)["select"]


def test_adding_a_selection_posts_the_snapshot():
    client, seen = recording_client([httpx.Response(201, json=[{"id": "s"}])])
    fields = {"conversation_id": CONVERSATION, "note_id": 1, "note_revision": 3, "start": 0, "end": 3,
              "text_snapshot": "abc"}
    assert client.add_agent_selection(fields) == {"id": "s"}
    assert seen[0].url.path == "/rest/v1/ai_conversation_selections"
    assert json.loads(seen[0].content) == fields
    assert '"end"' in dict(seen[0].url.params)["select"]


def test_a_note_deleted_before_the_insert_is_none():
    body = {"code": "23503", "message": "violates foreign key constraint"}
    client, _ = recording_client([httpx.Response(409, json=body)])
    assert client.create_agent_conversation({"note_id": 1}) is None


@pytest.mark.parametrize("method", ["create_agent_conversation", "add_agent_selection"])
def test_a_rejected_insert_is_a_config_error(method):
    client, _ = recording_client([httpx.Response(400, json={"code": "23514"})])
    with pytest.raises(SupabaseConfigError):
        getattr(client, method)({})


def test_deleting_a_conversation_filters_by_owner():
    client, seen = recording_client([httpx.Response(204)])
    client.delete_agent_conversation(USER_ID, CONVERSATION)
    params = dict(seen[0].url.params)
    assert seen[0].method == "DELETE" and seen[0].url.path == "/rest/v1/ai_conversations"
    assert params == {"id": f"eq.{CONVERSATION}", "user_id": f"eq.{USER_ID}"}


def test_reading_a_conversation_filters_by_owner_and_embeds_selections_in_order():
    row = {"id": CONVERSATION, "ai_conversation_selections": []}
    client, seen = recording_client([httpx.Response(200, json=[row])])
    assert client.get_agent_conversation(USER_ID, CONVERSATION) == row
    params = dict(seen[0].url.params)
    assert seen[0].method == "GET" and seen[0].url.path == "/rest/v1/ai_conversations"
    assert params["id"] == f"eq.{CONVERSATION}" and params["user_id"] == f"eq.{USER_ID}"
    assert "ai_conversation_selections(" in params["select"] and "excluded_at" in params["select"]
    assert params["ai_conversation_selections.order"] == "created_at.asc,id.asc" and params["limit"] == "1"


def test_another_users_conversation_or_turn_is_none():
    client, _ = recording_client([httpx.Response(200, json=[]), httpx.Response(200, json=[])])
    assert client.get_agent_conversation(USER_ID, CONVERSATION) is None
    assert client.get_agent_turn(USER_ID, TURN) is None


def test_ids_that_are_not_uuids_are_refused_before_any_request():
    client, seen = recording_client([])
    with pytest.raises(ValueError):
        client.get_agent_turn(USER_ID, "1 or 1=1")
    assert seen == []


def test_reading_a_turn_filters_by_owner():
    client, seen = recording_client([httpx.Response(200, json=[{"id": TURN}])])
    assert client.get_agent_turn(USER_ID, TURN) == {"id": TURN}
    params = dict(seen[0].url.params)
    assert seen[0].url.path == "/rest/v1/ai_turns"
    assert params["id"] == f"eq.{TURN}" and params["user_id"] == f"eq.{USER_ID}"
    assert "question_text" in params["select"] and "ledger_id" not in params["select"]


def test_listing_turns_reads_sources_without_internal_columns():
    client, seen = recording_client([httpx.Response(200, json=[]), httpx.Response(200, json=[])])
    client.list_agent_turns(USER_ID, CONVERSATION)
    client.list_agent_turns(USER_ID, CONVERSATION, max_seq=4)
    first, second = (dict(r.url.params) for r in seen)
    assert first["conversation_id"] == f"eq.{CONVERSATION}" and first["user_id"] == f"eq.{USER_ID}"
    assert first["order"] == "seq.asc" and first["ai_turn_sources.order"] == "ref.asc"
    assert "seq" not in first and second["seq"] == "lte.4"
    select = first["select"]
    assert "ai_turn_sources(ref,source_kind,source_id,cited_revision,title,section,excerpt,url)" in select
    assert "web_requested,web_status,web_reason" in select
    for internal in ("ledger_id", "model_id", "prompt_version", "retrieval_version", "paragraph_snapshot",
                     "idempotency_key", "reply"):
        assert internal not in select


def test_expiring_turns_is_a_conditional_update_on_running_and_lapsed_leases():
    client, seen = recording_client([httpx.Response(200, json=[{"id": TURN}])])
    cutoff, now = "2026-11-18T05:59:55.500000Z", "2026-11-18T06:00:00.500000Z"
    assert client.expire_agent_turns(USER_ID, CONVERSATION, cutoff, now) == 1
    request = seen[0]
    params = dict(request.url.params)
    assert request.method == "PATCH" and request.url.path == "/rest/v1/ai_turns"
    assert params["status"] == "eq.running" and params["lease_expires_at"] == f"lte.{cutoff}"
    assert params["conversation_id"] == f"eq.{CONVERSATION}" and params["user_id"] == f"eq.{USER_ID}"
    assert json.loads(request.content) == {"status": "failed", "failure": "interrupted", "finished_at": now}
    assert request.headers["Prefer"] == "return=representation"


def test_cancelling_calls_the_conditional_finish_function():
    client, seen = recording_client([httpx.Response(200, json=True), httpx.Response(200, json=False)])
    assert client.cancel_agent_turn(USER_ID, TURN) is True
    assert client.cancel_agent_turn(USER_ID, TURN) is False
    assert seen[0].url.path == "/rest/v1/rpc/agent_finish_turn"
    assert json.loads(seen[0].content) == {"p_user_id": USER_ID, "p_turn_id": TURN, "p_status": "cancelled"}


def test_note_states_are_read_in_one_query_including_unpublished_notes():
    rows = [{"id": 1, "revision": 2, "title": "t", "is_published": False}]
    client, seen = recording_client([httpx.Response(200, json=rows)])
    assert client.get_note_states([3, 1, 1]) == {1: rows[0]}
    params = dict(seen[0].url.params)
    assert params == {"id": "in.(1,3)", "select": "id,revision,title,is_published"}


def test_no_note_ids_means_no_request():
    client, seen = recording_client([])
    assert client.get_note_states([]) == {}
    assert seen == []


def test_note_search_reads_only_published_note_bodies():
    rows = [{"id": 1, "revision": 2, "title": "t", "body_markdown": "b"}]
    client, seen = recording_client([httpx.Response(200, json=rows)])
    assert client.list_published_note_bodies() == rows
    request = seen[0]
    assert request.method == "GET" and request.url.path == "/rest/v1/notes"
    # 역할과 관계없이 공개 노트만 읽는다(MEG-237 AC-1). 비공개 열(memo 등)은 읽지 않는다.
    assert dict(request.url.params) == {
        "is_published": "eq.true", "select": "id,revision,title,body_markdown", "order": "id.asc",
    }


def test_wiki_search_reads_only_current_dictionary_entries_with_their_revision():
    rows = [{"id": 1, "key": "dns", "label": "DNS", "source": "glossary", "glossary_revision": 3,
             "glossary_entries": {"body_markdown": "b"}}]
    client, seen = recording_client([httpx.Response(200, json=rows)])
    assert client.list_wiki_entries() == rows
    request = seen[0]
    assert request.method == "GET" and request.url.path == "/rest/v1/terms"
    # 항목이 있다는 판정(MEG-251 AC-1): glossary_entries 행(!inner)과 source = glossary. 개정은 T4a 열이다.
    assert dict(request.url.params) == {
        "select": "id,key,label,source,glossary_revision,glossary_entries!inner(body_markdown)",
        "source": "eq.glossary", "order": "id.asc", "limit": str(WIKI_PAGE_SIZE),
    }


def test_wiki_search_pages_by_id_and_refuses_a_partial_list(monkeypatch):
    monkeypatch.setattr("app.supabase.WIKI_PAGE_SIZE", 2)
    monkeypatch.setattr("app.supabase.WIKI_MAX_PAGES", 2)
    page = lambda *ids: httpx.Response(200, json=[{"id": i} for i in ids])  # noqa: E731
    client, seen = recording_client([page(1, 2), page(3)])
    assert [row["id"] for row in client.list_wiki_entries()] == [1, 2, 3]
    assert dict(seen[1].url.params)["id"] == "gt.2"

    client, seen = recording_client([page(1, 2), page(3, 4), page()])
    assert [row["id"] for row in client.list_wiki_entries()] == [1, 2, 3, 4]
    probe = dict(seen[2].url.params)
    assert probe["id"] == "gt.4" and probe["limit"] == "1" and "glossary_entries!inner" in probe["select"]

    client, _ = recording_client([page(1, 2), page(3, 4), page(5)])
    with pytest.raises(SupabaseConfigError):
        client.list_wiki_entries()


def test_reading_a_cited_source_reads_the_snapshot_of_that_turn_and_ref():
    row = {"ref": 2, "source_kind": "note", "paragraph_snapshot": "p"}
    client, seen = recording_client([httpx.Response(200, json=[row]), httpx.Response(200, json=[])])
    assert client.get_agent_turn_source(TURN, 2) == row
    assert client.get_agent_turn_source(TURN, 3) is None
    params = dict(seen[0].url.params)
    assert seen[0].url.path == "/rest/v1/ai_turn_sources"
    assert params["turn_id"] == f"eq.{TURN}" and params["ref"] == "eq.2" and params["limit"] == "1"
    assert "paragraph_snapshot" in params["select"] and "source_id" in params["select"]


def test_reading_a_source_of_a_turn_id_that_is_not_a_uuid_is_refused_before_any_request():
    client, seen = recording_client([])
    with pytest.raises(ValueError):
        client.get_agent_turn_source("not-a-uuid", 1)
    assert seen == []


def test_reading_a_note_for_a_conversation_hides_unpublished_notes_from_members():
    client, seen = recording_client([httpx.Response(200, json=[]), httpx.Response(200, json=[{"id": 1}])])
    assert client.get_note_for_agent(1, include_unpublished=False) is None
    assert client.get_note_for_agent(1, include_unpublished=True) == {"id": 1}
    member, operator = (dict(r.url.params) for r in seen)
    assert member["is_published"] == "eq.true" and "is_published" not in operator
    assert "title" in member["select"] and "body_markdown" in member["select"]


def test_a_down_database_is_unavailable():
    client, _ = recording_client([httpx.Response(503)])
    with pytest.raises(SupabaseUnavailable):
        client.list_agent_turns(USER_ID, CONVERSATION)


# --- E29 질문 실행(MEG-236) ---

CLAIM_FIELDS = {
    "p_user_id": USER_ID,
    "p_conversation_id": CONVERSATION,
    "p_idempotency_key": "33333333-3333-4333-8333-333333333333",
    "p_question_kind": "free",
    "p_question_text": "q",
    "p_lease_seconds": 120,
    "p_preset": None,
    "p_from_turn_id": None,
    "p_reply": None,
    "p_retry_of_turn_id": None,
}


def test_claiming_a_turn_calls_the_claim_function_and_returns_its_row():
    row = {"outcome": "claimed", "turn_id": TURN, "seq": 1, "turn_status": "running"}
    client, seen = recording_client([httpx.Response(200, json=[row])])
    assert client.claim_agent_turn(CLAIM_FIELDS) == row
    assert seen[0].method == "POST" and seen[0].url.path == "/rest/v1/rpc/agent_claim_turn"
    assert json.loads(seen[0].content) == CLAIM_FIELDS


def test_a_claim_for_a_missing_or_foreign_conversation_is_none_and_other_errors_are_config_errors():
    client, _ = recording_client(
        [httpx.Response(400, json={"code": "MEG02"}), httpx.Response(400, json={"code": "P0001"})]
    )
    assert client.claim_agent_turn(CLAIM_FIELDS) is None
    with pytest.raises(SupabaseConfigError):
        client.claim_agent_turn(CLAIM_FIELDS)


def test_finding_a_turn_by_key_filters_by_owner_and_key_and_reads_only_the_resend_columns():
    key = CLAIM_FIELDS["p_idempotency_key"]
    row = {"id": TURN, "conversation_id": CONVERSATION, "seq": 1, "status": "running",
           "lease_expires_at": "2026-11-18T06:02:00+00:00"}
    client, seen = recording_client([httpx.Response(200, json=[row]), httpx.Response(200, json=[])])
    assert client.find_agent_turn_by_key(USER_ID, key) == row
    assert client.find_agent_turn_by_key(USER_ID, key) is None
    params = dict(seen[0].url.params)
    assert seen[0].method == "GET" and seen[0].url.path == "/rest/v1/ai_turns"
    assert params == {
        "user_id": f"eq.{USER_ID}",
        "idempotency_key": f"eq.{key}",
        "select": "id,conversation_id,seq,status,lease_expires_at",
        "limit": "1",
    }


def test_finding_a_turn_by_a_key_that_is_not_a_uuid_is_refused_before_any_request():
    client, seen = recording_client([])
    with pytest.raises(ValueError):
        client.find_agent_turn_by_key(USER_ID, "k,or(user_id.neq.x)")
    assert seen == []


def test_deleting_a_claimed_turn_only_touches_the_owners_running_turn():
    client, seen = recording_client([httpx.Response(204)])
    client.delete_running_agent_turn(USER_ID, TURN)
    params = dict(seen[0].url.params)
    assert seen[0].method == "DELETE" and seen[0].url.path == "/rest/v1/ai_turns"
    assert params == {"id": f"eq.{TURN}", "user_id": f"eq.{USER_ID}", "status": "eq.running"}


def test_touching_a_turn_is_a_conditional_update_on_running():
    client, seen = recording_client([httpx.Response(200, json=[{"id": TURN}]), httpx.Response(200, json=[])])
    lease = "2026-11-18T06:02:00.000000Z"
    assert client.touch_agent_turn(USER_ID, TURN, "retrieve", lease, 2) is True
    assert client.touch_agent_turn(USER_ID, TURN, "compose", lease) is False
    first, second = seen
    params = dict(first.url.params)
    assert first.method == "PATCH" and first.url.path == "/rest/v1/ai_turns"
    assert params["id"] == f"eq.{TURN}" and params["user_id"] == f"eq.{USER_ID}" and params["status"] == "eq.running"
    assert first.headers["Prefer"] == "return=representation"
    assert json.loads(first.content) == {"step": "retrieve", "lease_expires_at": lease, "paragraph_count": 2}
    # 문단 수를 모르는 단계에서는 이미 적은 값을 지우지 않는다.
    assert json.loads(second.content) == {"step": "compose", "lease_expires_at": lease}


def test_marking_a_turn_as_a_web_question_updates_only_the_running_turn():
    client, seen = recording_client([httpx.Response(204), httpx.Response(500)])
    client.request_agent_turn_web(USER_ID, TURN)
    params = dict(seen[0].url.params)
    assert seen[0].method == "PATCH" and seen[0].url.path == "/rest/v1/ai_turns"
    assert params == {"id": f"eq.{TURN}", "user_id": f"eq.{USER_ID}", "status": "eq.running"}
    assert json.loads(seen[0].content) == {"web_requested": True}
    with pytest.raises((SupabaseConfigError, SupabaseUnavailable)):
        client.request_agent_turn_web(USER_ID, TURN)


def test_reserving_a_web_search_passes_the_limits_and_the_exact_cost():
    client, seen = recording_client([httpx.Response(200, json="reserved")])
    assert client.reserve_web_search(USER_ID, TURN, 10, 3000, Decimal("0.007")) == "reserved"
    assert seen[0].url.path == "/rest/v1/rpc/ai_web_reserve"
    assert json.loads(seen[0].content) == {
        "p_user_id": USER_ID, "p_turn_id": TURN, "p_user_daily_limit": 10, "p_monthly_limit": 3000, "p_cost_usd": "0.007",
    }


def test_finishing_a_web_search_never_overwrites_a_finished_record():
    client, seen = recording_client([httpx.Response(204), httpx.Response(400)])
    client.finish_web_search(TURN, "ok", 10, 3, "2026-12-30T00:00:00.000000Z")
    assert seen[0].method == "PATCH" and seen[0].url.path == "/rest/v1/ai_web_searches"
    assert dict(seen[0].url.params) == {"turn_id": f"eq.{TURN}", "status": "eq.reserved"}
    assert json.loads(seen[0].content) == {
        "status": "ok", "result_count": 10, "kept_count": 3, "finished_at": "2026-12-30T00:00:00.000000Z",
    }
    with pytest.raises(SupabaseConfigError):
        client.finish_web_search(TURN, "failed", None, None, "2026-12-30T00:00:00.000000Z")


def test_counting_web_searches_uses_the_exact_total_and_not_the_returned_rows():
    client, seen = recording_client([
        httpx.Response(206, json=[{"turn_id": TURN}], headers={"Content-Range": "0-0/2999"}),
        httpx.Response(200, json=[], headers={"Content-Range": "*/0"}),
        httpx.Response(200, json=[]),
    ])
    first, end = date(2026, 12, 1), date(2027, 1, 1)
    assert client.count_web_searches(first, end) == 2999
    assert client.count_web_searches(first, end, user_id=USER_ID) == 0
    params = dict(seen[0].url.params)
    assert params == {"select": "turn_id", "and": "(kst_date.gte.2026-12-01,kst_date.lt.2027-01-01)", "limit": "1"}
    assert seen[0].headers["Prefer"] == "count=exact"
    assert dict(seen[1].url.params)["user_id"] == f"eq.{USER_ID}"
    # 전체 수를 읽지 못하면 0으로 보지 않는다.
    with pytest.raises(SupabaseConfigError):
        client.count_web_searches(first, end)


def test_finishing_a_turn_calls_the_conditional_finish_function():
    client, seen = recording_client([httpx.Response(200, json=True), httpx.Response(200, json=False)])
    payload = {"p_user_id": USER_ID, "p_turn_id": TURN, "p_status": "failed", "p_failure": "error"}
    assert client.finish_agent_turn(payload) is True
    assert client.finish_agent_turn(payload) is False
    assert seen[0].url.path == "/rest/v1/rpc/agent_finish_turn" and json.loads(seen[0].content) == payload


def test_excluding_selections_filters_by_conversation_and_keeps_earlier_exclusions():
    other = "44444444-4444-4444-8444-444444444444"
    client, seen = recording_client([httpx.Response(204)])
    now = "2026-11-18T06:00:00.500000Z"
    client.exclude_agent_selections(CONVERSATION, [TURN, other], now)
    client.exclude_agent_selections(CONVERSATION, [], now)
    assert len(seen) == 1
    params = dict(seen[0].url.params)
    assert seen[0].method == "PATCH" and seen[0].url.path == "/rest/v1/ai_conversation_selections"
    assert params == {"conversation_id": f"eq.{CONVERSATION}", "id": f"in.({TURN},{other})", "excluded_at": "is.null"}
    assert json.loads(seen[0].content) == {"excluded_at": now}


def test_the_topic_label_is_only_set_on_the_owners_empty_label():
    client, seen = recording_client([httpx.Response(204)])
    client.set_agent_topic_label(USER_ID, CONVERSATION, "TCP")
    params = dict(seen[0].url.params)
    assert seen[0].method == "PATCH" and seen[0].url.path == "/rest/v1/ai_conversations"
    assert params == {"id": f"eq.{CONVERSATION}", "user_id": f"eq.{USER_ID}", "topic_label": "eq."}
    assert json.loads(seen[0].content) == {"topic_label": "TCP"}


@pytest.mark.parametrize(
    "call",
    [
        lambda c: c.delete_running_agent_turn(USER_ID, TURN),
        lambda c: c.touch_agent_turn(USER_ID, TURN, "understand", "2026-11-18T06:02:00.000000Z"),
        lambda c: c.exclude_agent_selections(CONVERSATION, [TURN], "2026-11-18T06:00:00.500000Z"),
        lambda c: c.set_agent_topic_label(USER_ID, CONVERSATION, "TCP"),
    ],
)
def test_rejected_e29_writes_are_config_errors(call):
    client, _ = recording_client([httpx.Response(400, json={"code": "23514"})])
    with pytest.raises(SupabaseConfigError):
        call(client)


def test_wiki_entry_states_read_only_current_entries_without_their_body():
    rows = [{"id": 3, "label": "DNS", "glossary_entries": {"term_id": 3}},
            {"id": 7, "label": "멱등성", "glossary_entries": {"term_id": 7}}]
    client, seen = recording_client([httpx.Response(200, json=rows)])
    assert client.get_wiki_entry_states([7, 3, 7]) == {3: {"id": 3, "label": "DNS"}, 7: {"id": 7, "label": "멱등성"}}
    request = seen[0]
    assert request.method == "GET" and request.url.path == "/rest/v1/terms"
    # 항목이 있다는 판정(MEG-252, 설계 3.2): glossary_entries 행(!inner)과 source = glossary. 본문은 읽지 않는다.
    assert dict(request.url.params) == {
        "id": "in.(3,7)", "source": "eq.glossary", "select": "id,label,glossary_entries!inner(term_id)",
    }


def test_wiki_entry_states_of_no_ids_do_not_call_the_db():
    client, seen = recording_client([])
    assert client.get_wiki_entry_states([]) == {} and seen == []


def test_reading_one_wiki_entry_for_e32_reads_its_body_only_if_it_exists_now():
    row = {"id": 7, "label": "멱등성", "glossary_entries": {"body_markdown": "b"}}
    client, seen = recording_client([httpx.Response(200, json=[row]), httpx.Response(200, json=[])])
    assert client.get_wiki_entry(7) == row
    assert dict(seen[0].url.params) == {
        "id": "eq.7", "source": "eq.glossary", "select": "id,label,glossary_entries!inner(body_markdown)",
        "limit": "1",
    }
    assert client.get_wiki_entry(8) is None

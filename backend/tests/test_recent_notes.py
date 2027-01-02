"""E37 최근 본 노트 목록, E38 기록, E39 지우기 (MEG-416). 가짜 Supabase로 네트워크 없이 돈다. 데이터는 모두 합성이다.

정렬·비공개 제외·20개 보관·동시 기록은 실제 DB 시험(integration/test_note_views_sql.py, test_postgrest_client.py)이 본다.
여기서는 권한, 검사 순서, 응답 모양, 사용자 분리, 속도 제한, 오류를 본다.
"""

from dataclasses import dataclass, field

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import recent_notes
from app.common import install_common_layer
from app.rate_limit import NOTE_VIEW, NOTE_VIEWS_READ
from app.supabase import SupabaseConfigError, SupabaseUnavailable, get_supabase
from support import FakeSupabase, cookie, origin

A = "00000000-0000-0000-0000-00000000000a"
B = "00000000-0000-0000-0000-00000000000b"
INACTIVE = "00000000-0000-0000-0000-00000000000c"
OPERATOR = "00000000-0000-0000-0000-00000000000d"
NOTE, OTHER_NOTE, PRIVATE, MISSING = 41, 17, 5, 99
TITLES = {NOTE: "합성 노트 A", OTHER_NOTE: "합성 노트 B"}


@dataclass
class FakeRecentSupabase(FakeSupabase):
    # 사용자별 기록. 앞이 가장 최근이다.
    views: dict[str, list[int]] = field(default_factory=dict)
    calls: list[tuple] = field(default_factory=list)

    def list_recent_notes(self, user_id: str) -> list[dict]:
        self.calls.append(("list", user_id))
        return [{"notes": {"id": note, "title": TITLES[note]}} for note in self.views.get(user_id, [])]

    def record_note_view(self, user_id: str, note_id: int, keep: int) -> bool:
        self.calls.append(("record", user_id, note_id, keep))
        if note_id not in TITLES:
            return False
        self.views[user_id] = [note_id, *(n for n in self.views.get(user_id, []) if n != note_id)][:keep]
        return True

    def delete_note_view(self, user_id: str, note_id: int) -> None:
        self.calls.append(("delete", user_id, note_id))
        self.views[user_id] = [n for n in self.views.get(user_id, []) if n != note_id]


@pytest.fixture
def fake() -> FakeRecentSupabase:
    fake = FakeRecentSupabase()
    fake.add_user("a-token", A)
    fake.add_user("b-token", B)
    fake.add_user("inactive-token", INACTIVE, is_active=False)
    fake.add_user("operator-token", OPERATOR, role="operator")
    return fake


@pytest.fixture
def client(fake) -> TestClient:
    app = FastAPI()
    install_common_layer(app)
    app.dependency_overrides[get_supabase] = lambda: fake
    app.include_router(recent_notes.router)
    return TestClient(app)


def call(client, method: str, note_id=None, token: str | None = "a-token", headers: dict | None = None):
    path = "/api/recent-notes" + ("" if note_id is None else f"/{note_id}")
    return client.request(method, path, headers={**(origin() if headers is None else headers), **(cookie(token) if token else {})})


def listed(client, token="a-token"):
    response = call(client, "GET", token=token)
    assert response.status_code == 200, response.text
    return [note["id"] for note in response.json()["notes"]]


def assert_error(response, status: int, code: str):
    assert response.status_code == status, response.text
    assert response.json()["error"]["code"] == code


def test_recording_returns_204_without_a_body_and_keeps_20(client, fake):
    response = call(client, "PUT", NOTE)
    assert (response.status_code, response.content) == (204, b"")
    assert response.headers["cache-control"] == "private, no-store"
    assert fake.calls == [("record", A, NOTE, 20)]


def test_list_gives_id_and_title_newest_first(client):
    assert call(client, "GET").json() == {"notes": []}
    for note in (NOTE, OTHER_NOTE, NOTE):
        assert call(client, "PUT", note).status_code == 204
    response = call(client, "GET")
    assert response.json() == {"notes": [{"id": NOTE, "title": "합성 노트 A"}, {"id": OTHER_NOTE, "title": "합성 노트 B"}]}
    assert response.headers["cache-control"] == "private, no-store"


def test_deleting_removes_one_record_and_repeating_it_is_still_204(client):
    for note in (NOTE, OTHER_NOTE):
        call(client, "PUT", note)
    for _ in range(2):
        response = call(client, "DELETE", NOTE)
        assert (response.status_code, response.content) == (204, b"")
    assert listed(client) == [OTHER_NOTE]


def test_users_only_see_and_delete_their_own_records(client):
    for token in ("a-token", "b-token"):
        call(client, "PUT", NOTE, token)
    call(client, "DELETE", NOTE, "a-token")
    assert listed(client, "a-token") == []
    assert listed(client, "b-token") == [NOTE]


@pytest.mark.parametrize("token", ["a-token", "operator-token"])
@pytest.mark.parametrize("note_id", [PRIVATE, MISSING])
def test_notes_that_are_not_public_are_404_even_for_operators(client, fake, token, note_id):
    assert_error(call(client, "PUT", note_id, token), 404, "not_found")
    assert not any(fake.views.values())


@pytest.mark.parametrize("token", [None, "inactive-token", "unknown-token"])
@pytest.mark.parametrize("method,note_id", [("GET", None), ("PUT", NOTE), ("DELETE", NOTE)])
def test_an_active_login_is_required(client, fake, token, method, note_id):
    assert_error(call(client, method, note_id, token), 401, "login_required")
    assert fake.calls == [] and fake.rpc_calls == []


@pytest.mark.parametrize("headers", [{"Origin": "https://evil.example"}, {"Origin": "null"}, {}])
@pytest.mark.parametrize("method", ["PUT", "DELETE"])
def test_writes_need_an_allowed_origin(client, fake, method, headers):
    assert_error(call(client, method, NOTE, headers=headers), 403, "origin_not_allowed")
    assert fake.calls == []


@pytest.mark.parametrize("method", ["PUT", "DELETE"])
@pytest.mark.parametrize("note_id", ["abc", "0", "-1", "1.5", "007", "9223372036854775808", "99999999999999999999"])
def test_malformed_note_ids_are_404_without_db_calls_or_rate_count(client, fake, method, note_id):
    assert_error(call(client, method, note_id), 404, "not_found")
    assert fake.calls == [] and fake.rpc_calls == []


def test_recording_and_deleting_share_one_limit_apart_from_the_list(client, fake):
    assert (NOTE_VIEW.limit, NOTE_VIEW.window_seconds, NOTE_VIEWS_READ.limit) == (60, 60, 120)
    for number in range(NOTE_VIEW.limit):
        response = call(client, "DELETE", NOTE) if number % 2 else call(client, "PUT", MISSING)
        assert response.status_code == (204 if number % 2 else 404)
    before = len(fake.calls)
    assert_error(call(client, "PUT", NOTE), 429, "rate_limited")
    assert_error(call(client, "DELETE", NOTE), 429, "rate_limited")
    assert len(fake.calls) == before  # 한도를 넘은 요청은 DB에 쓰지 않는다
    assert listed(client) == []
    assert call(client, "PUT", NOTE, "b-token").status_code == 204


def test_the_list_has_its_own_limit_per_user(client):
    for _ in range(NOTE_VIEWS_READ.limit):
        assert call(client, "GET").status_code == 200
    assert_error(call(client, "GET"), 429, "rate_limited")
    assert call(client, "GET", token="b-token").status_code == 200
    assert call(client, "PUT", NOTE).status_code == 204


@pytest.mark.parametrize("error,status,code", [
    (SupabaseUnavailable("down"), 503, "service_unavailable"),
    (SupabaseConfigError("status 401 secret-detail"), 500, "internal_error"),
])
@pytest.mark.parametrize("name,method,note_id", [
    ("list_recent_notes", "GET", None), ("record_note_view", "PUT", NOTE), ("delete_note_view", "DELETE", NOTE),
])
def test_database_failures_use_the_common_errors(client, fake, monkeypatch, name, method, note_id, error, status, code):
    def broken(*args, **kwargs):
        raise error

    monkeypatch.setattr(fake, name, broken)
    response = call(client, method, note_id)
    assert_error(response, status, code)
    assert "secret-detail" not in response.text

"""E35 노트 즐겨찾기 목록과 E36 저장·해제 (MEG-420). 가짜 Supabase로 네트워크 없이 돈다. 데이터는 모두 합성이다.

조인·정렬·비공개 제외는 실제 PostgREST 시험(integration/test_postgrest_client.py)이 본다.
"""

from dataclasses import dataclass, field

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import favorites
from app.common import install_common_layer
from app.rate_limit import FAVORITES_READ, WRITE
from app.supabase import SupabaseConfigError, SupabaseUnavailable, get_supabase
from support import FakeSupabase, cookie, origin

A = "00000000-0000-0000-0000-00000000000a"
B = "00000000-0000-0000-0000-00000000000b"
OPERATOR = "00000000-0000-0000-0000-00000000000d"
INACTIVE = "00000000-0000-0000-0000-00000000000c"
NOTE = 41
PRIVATE = 42
MISSING = 99


@dataclass
class FakeNoteFavorites(FakeSupabase):
    writes: list[tuple] = field(default_factory=list)
    rows: dict[str, list[dict]] = field(default_factory=dict)

    def list_note_favorites(self, user_id: str) -> list[dict]:
        return self.rows.get(user_id, [])

    def favorite_note(self, user_id: str, note_id: int) -> bool:
        self.writes.append(("save", user_id, note_id))
        if not any(n["id"] == note_id and n["is_published"] for n in self.notes):
            return False
        self.note_favorites.add((user_id, note_id))
        return True

    def unfavorite_note(self, user_id: str, note_id: int) -> None:
        self.writes.append(("remove", user_id, note_id))
        self.note_favorites.discard((user_id, note_id))


@pytest.fixture
def fake() -> FakeNoteFavorites:
    fake = FakeNoteFavorites()
    fake.add_user("a-token", A)
    fake.add_user("b-token", B)
    fake.add_user("operator-token", OPERATOR, role="operator")
    fake.add_user("inactive-token", INACTIVE, is_active=False)
    fake.add_note(NOTE, "공개", "2026-12-01", [])
    fake.add_note(PRIVATE, "비공개", "2026-12-01", [], is_published=False)
    fake.note_favorites = {(B, NOTE)}
    return fake


@pytest.fixture
def client(fake) -> TestClient:
    app = FastAPI()
    install_common_layer(app)
    app.dependency_overrides[get_supabase] = lambda: fake
    app.include_router(favorites.router)
    return TestClient(app)


def put(client, note_id, body, token: str | None = "a-token", headers: dict | None = None):
    sent = {**origin(), **(cookie(token) if token else {}), **(headers or {})}
    return client.put(f"/api/note-favorites/{note_id}", json=body, headers=sent)


def get_list(client, token: str | None = "a-token"):
    return client.get("/api/note-favorites", headers=cookie(token) if token else {})


def assert_error(response, status: int, code: str):
    assert response.status_code == status, response.text
    assert response.json()["error"]["code"] == code


def test_saving_and_removing_are_idempotent_and_touch_only_my_row(client, fake):
    for _ in range(2):
        response = put(client, NOTE, {"favorited": True})
        assert response.status_code == 200 and response.json() == {"note_id": NOTE, "is_favorite": True}
        assert response.headers["cache-control"] == "private, no-store"
    assert fake.note_favorites == {(A, NOTE), (B, NOTE)}
    for _ in range(2):
        response = put(client, NOTE, {"favorited": False})
        assert response.status_code == 200 and response.json() == {"note_id": NOTE, "is_favorite": False}
    assert fake.note_favorites == {(B, NOTE)}


def test_saving_a_note_never_touches_term_favorites_or_views(client, fake):
    # 가짜에는 favorite_term이 없어 부르면 200이 아니다.
    assert put(client, NOTE, {"favorited": True}).status_code == 200
    assert fake.favorites == set() and fake.view_inserts == []


@pytest.mark.parametrize("token", ["a-token", "operator-token"])
def test_private_and_missing_notes_answer_the_same_404_when_saving(client, fake, token):
    private, missing = (put(client, note, {"favorited": True}, token) for note in (PRIVATE, MISSING))
    for response in (private, missing):
        assert_error(response, 404, "not_found")
    assert private.json()["error"]["message"] == missing.json()["error"]["message"]
    assert fake.note_favorites == {(B, NOTE)}


def test_removing_is_200_even_for_a_private_or_missing_note(client, fake):
    fake.note_favorites.add((A, PRIVATE))
    for note in (PRIVATE, MISSING):
        assert put(client, note, {"favorited": False}).json() == {"note_id": note, "is_favorite": False}
    assert fake.note_favorites == {(B, NOTE)}


@pytest.mark.parametrize("token", [None, "inactive-token", "unknown-token"])
def test_login_is_required(client, fake, token):
    assert_error(get_list(client, token), 401, "login_required")
    for favorited in (True, False):
        assert_error(put(client, NOTE, {"favorited": favorited}, token), 401, "login_required")
    assert fake.writes == [] and fake.rpc_calls == []


def test_a_foreign_origin_is_403_without_writes(client, fake):
    assert_error(put(client, NOTE, {"favorited": True}, headers={"Origin": "https://evil.example"}), 403, "origin_not_allowed")
    assert fake.writes == []


@pytest.mark.parametrize("favorited", [True, False])
@pytest.mark.parametrize("note_id", ["abc", "0", "-1", "1.5", "007", "9223372036854775808"])
def test_malformed_ids_are_404_before_the_limit_and_the_database(client, fake, note_id, favorited):
    assert_error(put(client, note_id, {"favorited": favorited}), 404, "not_found")
    assert fake.writes == [] and fake.rpc_calls == []


@pytest.mark.parametrize("body", [{}, {"favorited": "true"}, {"favorited": 1}, {"favorited": None},
                                  {"favorited": True, "user_id": B}])
def test_malformed_bodies_are_422_without_writes(client, fake, body):
    assert_error(put(client, NOTE, body), 422, "validation_failed")
    assert fake.writes == [] and fake.rpc_calls == []


def test_writes_share_the_write_limit_per_user(client, fake):
    for _ in range(WRITE.limit):
        assert put(client, MISSING, {"favorited": True}).status_code == 404
    assert_error(put(client, NOTE, {"favorited": True}), 429, "rate_limited")
    assert (A, NOTE) not in fake.note_favorites
    assert put(client, NOTE, {"favorited": True}, "b-token").status_code == 200


def favorite_row(note_id: int, title: str, created_at: str, subjects: list[tuple[int, str]]) -> dict:
    return {"created_at": created_at, "notes": {
        "id": note_id, "title": title, "note_subjects": [{"subjects": {"id": i, "name": name}} for i, name in subjects]}}


def test_list_returns_my_notes_with_subjects_by_id_and_utc_seconds(client, fake):
    fake.rows = {
        A: [favorite_row(43, "둘", "2026-12-31T02:10:00.123456+00:00", [(5, "보안"), (2, "AI")]),
            favorite_row(NOTE, "하나", "2026-12-31T02:10:00+09:00", [])],
        B: [favorite_row(44, "남의 노트", "2026-12-31T02:10:00+00:00", [])],
    }
    response = get_list(client)
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    assert response.json() == {"notes": [
        {"note": {"id": 43, "title": "둘", "subjects": [{"id": 2, "name": "AI"}, {"id": 5, "name": "보안"}]},
         "favorited_at": "2026-12-31T02:10:00Z"},
        {"note": {"id": NOTE, "title": "하나", "subjects": []}, "favorited_at": "2026-12-30T17:10:00Z"},
    ]}
    assert [item["note"]["id"] for item in get_list(client, "b-token").json()["notes"]] == [44]
    assert get_list(client, "operator-token").json() == {"notes": []}


def test_list_shares_the_favorites_read_limit_per_user(client):
    for _ in range(FAVORITES_READ.limit):
        assert get_list(client).status_code == 200
    assert_error(get_list(client), 429, "rate_limited")
    assert get_list(client, "b-token").status_code == 200


@pytest.mark.parametrize("failure,status,code", [
    (SupabaseUnavailable("down"), 503, "service_unavailable"),
    (SupabaseConfigError("status 401 secret-detail"), 500, "internal_error"),
])
def test_database_failures_use_the_common_errors(client, fake, failure, status, code):
    def broken(*args):
        raise failure

    fake.list_note_favorites = fake.favorite_note = fake.unfavorite_note = broken
    for response in (get_list(client), put(client, NOTE, {"favorited": True}), put(client, NOTE, {"favorited": False})):
        assert_error(response, status, code)
        assert "secret-detail" not in response.text

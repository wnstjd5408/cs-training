"""MEG-69: real local API permission matrix. See permission_matrix_README.md.

Run this file explicitly; the default unit suite has no local Supabase stack.
Missing environment is reported as skipped, never as successful verification.
"""

import os

import pytest

from app.main import app
from permission_local import (
    EXPLANATION, IMAGE, NOTE, NOTE_BUCKET, PRIVATE, REPORT, TERM,
    LocalMatrix, install,
)
from permission_matrix import BY_ID, ENDPOINTS, ROLES, expected


@pytest.fixture(scope="module")
def local():
    if os.environ.get("MEG69_LOCAL") != "1":
        pytest.skip("MEG69_LOCAL=1 and this worktree's disposable Supabase stack required")
    matrix = LocalMatrix()
    with pytest.MonkeyPatch.context() as patch:
        install(matrix, patch)
        try:
            matrix.setup()
            yield matrix
        finally:
            matrix.close()


@pytest.fixture
def case(request):
    endpoint = request.getfixturevalue("endpoint") if "endpoint" in request.fixturenames else None
    if endpoint and endpoint.pending:
        pytest.skip(f"{endpoint.id}: {endpoint.pending} route not implemented on main")
    matrix = request.getfixturevalue("local")
    matrix.seed()
    return matrix


def verify_response(response, status, code):
    actual = response.json().get("error", {}).get("code") if response.content else None
    assert (response.status_code, actual) == (status, code)
    assert response.headers["Cache-Control"] == "private, no-store"


@pytest.mark.parametrize("endpoint", ENDPOINTS, ids=lambda e: e.id)
@pytest.mark.parametrize("role", ROLES)
def test_role_matrix(endpoint, role, case):
    path, kwargs = case.prepare_request(endpoint, role)
    status, code = expected(endpoint, role)
    before, offset = case.snapshot(), len(case.calls)
    with case.client(role) as client:
        response = client.request(endpoint.method, path, **kwargs)
        # Track a created account before asserting the response, so cleanup also runs on failure.
        if endpoint.id == "E24" and response.status_code == 201:
            case.created.append(response.json()["id"])
        verify_response(response, status, code)
        if code:
            case.assert_no_effect(before, offset)
            return
        body = response.json() if response.content else {}
        if endpoint.id == "E01":
            assert client.get("/api/me").json()["authenticated"] is True
        elif endpoint.id == "E02":
            assert client.get("/api/me").json() == {"authenticated": False}
            if role != "visitor":
                case.renew(role)
        elif endpoint.id == "E03":
            assert body["authenticated"] is (role != "visitor")
            if role != "visitor":
                assert body["role"] == role
        elif endpoint.id == "E04":
            ids = {n["id"] for n in body["notes"]}
            assert NOTE in ids and (PRIVATE in ids) == (role == "operator")
        elif endpoint.id == "E05":
            assert body["id"] == NOTE
        elif endpoint.id == "E06":
            assert body["term"]["id"] == TERM
        elif endpoint.id == "E07":
            assert body == {"recorded": role != "visitor"}
            if role == "visitor":
                case.assert_no_effect(before, offset)
            else:
                uid = case.users[role]["id"]
                assert case.sql(f"select count(*) from term_views where user_id='{uid}' and term_id={TERM};") == "1"
        elif endpoint.id == "E08":
            assert body == {"term_id": TERM, "is_favorite": True}
        elif endpoint.id == "E35":
            assert body == {"notes": []}
        elif endpoint.id == "E36":
            assert body == {"note_id": NOTE, "is_favorite": True}
            uid = case.users[role]["id"]
            assert case.sql(f"select count(*) from note_favorites where user_id='{uid}' and note_id={NOTE};") == "1"
        elif endpoint.id == "E09":
            assert body["source"] == "ai" and body["explanation"]["cached"] is True
        elif endpoint.id == "E10":
            assert body["status"] == "open"
        elif endpoint.id == "E11":
            assert body["status"] == "ready"
            assert [item["id"] for item in body["items"]] == [case.users[role]["item"]]
        elif endpoint.id == "E12":
            assert body["your_answer"] == "Synthetic answer"
        elif endpoint.id == "E13":
            assert body["question"] == "Synthetic followup"
        elif endpoint.id == "E14":
            assert body["answered"] is True
        elif endpoint.id == "E15":
            assert body["id"] == PRIVATE and body["is_published"] is False
            assert body["images"], "operator must get private note image URLs"
        elif endpoint.id == "E16":
            assert body["revision"] == 1
            assert case.sql(f"select count(*) from notes where id={int(body['id'])} and title='meg69 {case.tag} new note' and not is_published;") == "1"
        elif endpoint.id == "E17":
            assert body["id"] == PRIVATE and body["is_published"] is True
            assert case.sql(f"select is_published from notes where id={PRIVATE};") == "t"
            with case.client("visitor") as visitor:
                assert visitor.get(f"/api/notes/{PRIVATE}").status_code == 200
        elif endpoint.id == "E18":
            assert case.sql(f"select count(*) from notes where id={PRIVATE};") == "0"
            assert case.sql(f"select count(*) from note_images where note_id={PRIVATE};") == "0"
            assert case.sql(f"select count(*) from storage.objects where bucket_id='{NOTE_BUCKET}' and name='fixture.png';") == "0"
        elif endpoint.id == "E19":
            assert TERM in {term["id"] for term in body["terms"]}
        elif endpoint.id == "E20":
            assert body["term"]["label"].startswith("meg69 ")
        elif endpoint.id == "E21":
            assert case.sql(f"select count(*) from glossary_entries where term_id={TERM};") == "0"
        elif endpoint.id == "E22":
            assert case.sql(f"select count(*) from glossary_images where term_id={TERM};") == "2"
        elif endpoint.id == "E23":
            assert case.sql(f"select count(*) from glossary_images where id={IMAGE};") == "0"
        elif endpoint.id == "E24":
            assert body["role"] == "member" and case.db.get_profile(body["id"]).is_active
        elif endpoint.id == "E25":
            assert REPORT in {report["id"] for report in body["reports"]}
        elif endpoint.id == "E37":
            assert body == {"notes": []}
        elif endpoint.id == "E38":
            assert client.get("/api/recent-notes").json()["notes"][0]["id"] == NOTE
        elif endpoint.id == "E39":
            assert client.get("/api/recent-notes").json() == {"notes": []}
        elif endpoint.id == "E26":
            assert body == {"id": REPORT, "status": "resolved"}
            assert case.sql(f"select invalidated_at is not null from ai_explanations where id={EXPLANATION};") == "t"
        elif endpoint.id == "E40":
            # 합성 세트가 이미 있으므로 오늘 퀴즈를 연 것으로 본다.
            assert body == {"show": False, "quiz_date": "2026-11-03", "kind": None}
        elif endpoint.id == "E41":
            assert body == {"quiz_date": "2026-11-03"}
            assert case.sql("select prompt_choice from quiz_days "
                            f"where user_id='{case.users[role]['id']}' and quiz_date='2026-11-03';") == "later"
        elif endpoint.id == "E42":
            assert body["correct_answer"] == "Synthetic answer" and body["your_answer"] is None
        elif endpoint.id == "E43":
            assert body["rating"] == "confused" and body["next_review_on"] == "2026-11-08"
        elif endpoint.id == "E44":
            assert [(i["id"], i["rating"], i["next_review_on"]) for i in body["items"]] == [
                (case.users[role]["item"], "confused", "2026-11-10")]
        elif endpoint.id == "E45":
            item = case.users[role]["item"]
            assert body == {"item_id": item}
            left = case.sql("select item_id from quiz_item_progress where next_review_on is not null order by 1;")
            assert left.split() == [str(i) for i in range(69101, 69104) if i != item]


@pytest.mark.parametrize("endpoint", [e for e in ENDPOINTS if e.access != "public" or e.id in ("E03", "E07")], ids=lambda e: e.id)
@pytest.mark.parametrize("role", ("expired", "inactive"))
def test_lost_session(endpoint, role, case):
    path, kwargs = case.prepare_request(endpoint, role)
    before, offset = case.snapshot(), len(case.calls)
    with case.client(role) as client:
        response = client.request(endpoint.method, path, **kwargs)
        status, code = expected(endpoint, role)
        verify_response(response, status, code)
        if endpoint.id == "E03":
            assert response.json() == {"authenticated": False}
        elif endpoint.id == "E07":
            assert response.json() == {"recorded": False}
        case.assert_no_effect(before, offset)
        assert client.get("/api/me").json() == {"authenticated": False}


@pytest.mark.parametrize("endpoint", [BY_ID["E05"], BY_ID["E09"]], ids=lambda e: e.id)
@pytest.mark.parametrize("role", ROLES)
def test_private_note(endpoint, role, case):
    path, kwargs = case.prepare_request(endpoint, role, private=True)
    before, offset = case.snapshot(), len(case.calls)
    status = 200 if role == "operator" else 401 if endpoint.id == "E09" and role == "visitor" else 404
    code = {200: None, 401: "login_required", 404: "not_found"}[status]
    with case.client(role) as client:
        response = client.request(endpoint.method, path, **kwargs)
    verify_response(response, status, code)
    if code:
        case.assert_no_effect(before, offset)
        assert not any("/object/sign/" in path for _, path in case.calls[offset:])
    elif endpoint.id == "E05":
        assert response.json()["images"], "operator must get the private image URL"


@pytest.mark.parametrize("endpoint", [BY_ID[e] for e in ("E10", "E12", "E13", "E14", "E42", "E43", "E45")], ids=lambda e: e.id)
@pytest.mark.parametrize("role", ("member", "operator"))
def test_foreign_quiz(endpoint, role, case):
    path, kwargs = case.prepare_request(endpoint, role, foreign=True)
    before, offset = case.snapshot(), len(case.calls)
    with case.client(role) as client:
        response = client.request(endpoint.method, path, **kwargs)
    verify_response(response, 404, "not_found")
    # 이 두 API는 문항의 주인을 SQL 함수가 확인하므로 함수를 부르는 것까지는 정상이다. 데이터가 그대로인지는 똑같이 본다.
    owner_checked = {"E43": ("quiz_rate_item",), "E45": ("quiz_remove_review",)}.get(endpoint.id, ())
    case.assert_no_effect(before, offset, owner_checked_rpcs=owner_checked)


@pytest.mark.parametrize("endpoint", [e for e in ENDPOINTS if e.method != "GET"], ids=lambda e: e.id)
@pytest.mark.parametrize("origin", (None, "https://untrusted.example"), ids=("missing", "foreign"))
def test_origin_is_distinct_from_role_denial(endpoint, origin, case):
    path, kwargs = case.prepare_request(endpoint, "operator")
    kwargs["headers"].pop("Origin")
    if origin:
        kwargs["headers"]["Origin"] = origin
    before, offset = case.snapshot(), len(case.calls)
    with case.client("operator") as client:
        response = client.request(endpoint.method, path, **kwargs)
    verify_response(response, 403, "origin_not_allowed")
    case.assert_no_effect(before, offset)

"""이미지 저장소 선택과 S3 구현 (MEG-350). AWS를 부르지 않는다.

실제 boto3 클라이언트가 만든 요청을 보내기 직전에 가로채 합성 응답을 준다. 실제 S3 권한은 여기서 확인하지 않는다.
Supabase 구현의 요청 모양은 기존 시험(test_supabase_client, test_supabase_admin_*_client)이 지킨다.
"""

import json
import logging
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import boto3
import httpx
import pytest
from botocore.awsrequest import AWSResponse
from botocore.exceptions import ConnectTimeoutError, EndpointConnectionError, ReadTimeoutError
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import admin_glossary, admin_notes, bedrock, glossary, image_storage, notes
from app.ai_explain import _glossary_response
from app.bedrock import AiCallError
from app.common import install_common_layer
from app.image_storage import S3ImageStorage, SupabaseImageStorage
from app.supabase import SupabaseClient, SupabaseConfigError, SupabaseUnavailable, get_supabase
from support import cookie, origin
from test_admin_glossary import FakeAdminSupabase, image_bytes
from test_bedrock import RawBody

CREDENTIALS = {"AccessKeyId": "key-1", "SecretAccessKey": "secret-1", "SessionToken": "session-1"}
NOTE_BUCKET = "private-notes"
GLOSSARY_BUCKET = "private-glossary"
NOTE_PATH = "notes/11/hidden-note.png"
TERM_PATH = "terms/7/hidden-term.png"
OPERATOR = "00000000-0000-0000-0000-0000000000a1"
ROLE_ARN = "arn:aws:iam::000000000000:role/secret-role"


class FakeS3:
    """S3로 나가는 요청을 모으고 answers를 차례로 준다. 답은 (상태, XML 본문) 또는 예외다."""

    def __init__(self):
        self.answers: list = []
        self.requests: list = []
        self.clients = 0

    def send(self, request, **_):
        self.requests.append(request)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        status, body = answer
        return AWSResponse(request.url, status, {"Content-Type": "application/xml"}, RawBody(body.encode()))


@pytest.fixture
def s3(monkeypatch) -> FakeS3:
    fake = FakeS3()
    make = image_storage._make_s3_client

    def wrapped(credentials):
        fake.clients += 1
        client = make(credentials)
        client.meta.events.register("before-send.s3", fake.send)
        return client

    monkeypatch.setattr(image_storage, "_make_s3_client", wrapped)
    return fake


class Rest:
    """PostgREST 흉내. 삭제 작업 조회에는 jobs를, 나머지 쓰기에는 204를 준다."""

    def __init__(self, jobs=()):
        self.jobs = list(jobs)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert not request.url.path.startswith("/storage/"), "S3를 고르면 Supabase Storage를 부르지 않는다"
        self.requests.append(request)
        return httpx.Response(200, json=self.jobs) if request.method == "GET" else httpx.Response(204)

    def results(self) -> list[tuple]:
        """note_image_delete_result에 넘긴 (작업 id, 분류)"""
        bodies = [json.loads(r.content) for r in self.requests if r.url.path.endswith("/rpc/note_image_delete_result")]
        assert all(body["p_bucket"] == NOTE_BUCKET for body in bodies)
        return [(body["p_job_ids"], body["p_error_kind"]) for body in bodies]


def s3_client(rest=None, credentials=lambda: CREDENTIALS) -> SupabaseClient:
    return SupabaseClient(
        "https://project.supabase.co", "sb_secret_test",
        httpx.Client(transport=httpx.MockTransport(rest or Rest())),
        note_image_bucket=NOTE_BUCKET, glossary_image_bucket=GLOSSARY_BUCKET, images=S3ImageStorage(credentials),
    )


def failed_credentials():
    raise AiCallError("credentials", "CredentialRetrievalError")


def error_xml(code: str) -> str:
    return f"<Error><Code>{code}</Code><Message>private text {NOTE_BUCKET} {ROLE_ARN}</Message></Error>"


def delete_xml(deleted=(), errors=()) -> str:
    done = "".join(f"<Deleted><Key>{key}</Key></Deleted>" for key in deleted)
    left = "".join(f"<Error><Key>{key}</Key><Code>{code}</Code><Message>private text</Message></Error>" for key, code in errors)
    return f'<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">{done}{left}</DeleteResult>'


# --- AC-1: 고르기 ---


@pytest.mark.parametrize(
    ("value", "expected"),
    [(None, SupabaseImageStorage), ("", SupabaseImageStorage), ("  ", SupabaseImageStorage),
     ("supabase", SupabaseImageStorage), ("s3", S3ImageStorage)],
)
def test_the_setting_picks_the_storage(monkeypatch, value, expected):
    monkeypatch.setenv("SUPABASE_URL", "https://project.supabase.co")
    monkeypatch.setenv("SUPABASE_SECRET_KEY", "sb_secret_test")
    if value is None:
        monkeypatch.delenv("IMAGE_STORAGE", raising=False)
    else:
        monkeypatch.setenv("IMAGE_STORAGE", value)

    assert type(SupabaseClient.from_env()._images) is expected


# --- AC-2: 서울 리전 주소, 5분 ---


def assert_signed(url: str, bucket: str, raw_path: str):
    parts = urlsplit(url)
    query = parse_qs(parts.query)
    assert (parts.scheme, parts.netloc) == ("https", f"{bucket}.s3.ap-northeast-2.amazonaws.com")
    assert parts.path == raw_path
    assert query["X-Amz-Expires"] == ["300"]
    assert query["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"]
    assert "/ap-northeast-2/s3/aws4_request" in query["X-Amz-Credential"][0]
    assert query["X-Amz-Security-Token"] == ["session-1"]


def test_note_and_glossary_urls_are_signed_for_seoul_without_a_request(s3):
    client = s3_client()

    signed = client.sign_note_images(["notes/11/a b+(1)?.png", NOTE_PATH], image_storage.SIGNED_URL_SECONDS)

    assert set(signed) == {"notes/11/a b+(1)?.png", NOTE_PATH}
    assert_signed(signed["notes/11/a b+(1)?.png"], NOTE_BUCKET, "/notes/11/a%20b%2B%281%29%3F.png")
    assert_signed(signed[NOTE_PATH], NOTE_BUCKET, f"/{NOTE_PATH}")
    assert_signed(client.glossary_image_url(TERM_PATH), GLOSSARY_BUCKET, f"/{TERM_PATH}")
    assert s3.requests == []


def test_bucket_and_path_checks_also_apply_to_s3(s3):
    client = s3_client()
    with pytest.raises(SupabaseConfigError):
        client.glossary_image_url("terms/../a.png")
    client._note_image_bucket = client._glossary_image_bucket = "bad/bucket"
    for call in (lambda: client.sign_note_images(["a.png"], 300), lambda: client.glossary_image_url("a.png")):
        with pytest.raises(SupabaseConfigError):
            call()


def test_the_client_is_rebuilt_only_when_the_credentials_change(s3):
    current = [CREDENTIALS]
    client = s3_client(credentials=lambda: dict(current[0]))
    for _ in range(3):
        client.glossary_image_url(TERM_PATH)
    assert s3.clients == 1

    current[0] = {**CREDENTIALS, "SessionToken": "session-2"}

    assert "X-Amz-Security-Token=session-2" in client.glossary_image_url(TERM_PATH)
    assert s3.clients == 2


def test_the_client_does_not_use_the_shared_default_session(s3, monkeypatch):
    # 기본 세션은 스레드 안전하지 않다. boto3.client()를 쓰면 여기에 세션이 생긴다.
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)

    s3_client().glossary_image_url(TERM_PATH)

    assert s3.clients == 1
    assert boto3.DEFAULT_SESSION is None


# --- 업로드 ---


def test_upload_never_overwrites_and_keeps_the_content_type(s3):
    s3.answers = [(200, "")]

    s3_client().upload_glossary_image("terms/7/a b.png", b"PNGDATA", "image/png")

    request = s3.requests[0]
    assert request.method == "PUT"
    assert request.url == f"https://{GLOSSARY_BUCKET}.s3.ap-northeast-2.amazonaws.com/terms/7/a%20b.png"
    headers = {name.lower(): value.decode() if isinstance(value, bytes) else value for name, value in request.headers.items()}
    assert headers["if-none-match"] == "*"
    assert headers["content-type"] == "image/png"


@pytest.mark.parametrize(
    ("answer", "expected"),
    [
        ((500, error_xml("InternalError")), SupabaseUnavailable),
        ((503, error_xml("SlowDown")), SupabaseUnavailable),
        ((502, "not xml"), SupabaseUnavailable),
        ((400, error_xml("ExpiredToken")), SupabaseUnavailable),
        ((409, error_xml("ConditionalRequestConflict")), SupabaseUnavailable),
        (ReadTimeoutError(endpoint_url="https://private-notes"), SupabaseUnavailable),
        (ConnectTimeoutError(endpoint_url="https://private-notes"), SupabaseUnavailable),
        (EndpointConnectionError(endpoint_url="https://private-notes"), SupabaseUnavailable),
        ((403, error_xml("AccessDenied")), SupabaseConfigError),
        ((404, error_xml("NoSuchBucket")), SupabaseConfigError),
        ((412, error_xml("PreconditionFailed")), SupabaseConfigError),
    ],
)
def test_s3_failures_are_split_without_a_retry_or_private_text(s3, caplog, answer, expected):
    caplog.set_level(logging.INFO)
    s3.answers = [answer]

    with pytest.raises(expected) as error:
        s3_client().upload_glossary_image(TERM_PATH, b"x", "image/png")

    assert len(s3.requests) == 1
    assert "stage=storage s3 upload failed code=" in caplog.text
    for private in (GLOSSARY_BUCKET, NOTE_BUCKET, TERM_PATH, ROLE_ARN, "private text", "https://"):
        assert private not in caplog.text + str(error.value)


# --- AC-3: 일부만 지워지면 따로 기록한다 ---


def note_jobs(*paths):
    return [{"id": index, "object_path": path} for index, path in enumerate(paths, start=1)]


def test_deleted_notes_images_are_recorded_as_done(s3):
    rest = Rest(note_jobs("a.png", "b.png", "a.png"))
    s3.answers = [(200, delete_xml(["a.png", "b.png"]))]

    s3_client(rest).retry_note_image_deletions()

    assert rest.results() == [([1, 2, 3], None)]
    assert s3.requests[0].url == f"https://{NOTE_BUCKET}.s3.ap-northeast-2.amazonaws.com/?delete"


def test_a_partial_delete_records_success_and_each_failure_kind(s3, caplog):
    caplog.set_level(logging.INFO)
    rest = Rest(note_jobs("ok.png", "busy.png", "denied.png", "ok.png", "unreported.png"))
    s3.answers = [(200, delete_xml(["ok.png"], [("busy.png", "InternalError"), ("denied.png", "AccessDenied")]))]

    with pytest.raises(SupabaseConfigError) as error:
        s3_client(rest).retry_note_image_deletions()

    assert rest.results() == [([1, 4], None), ([2, 5], "storage_unavailable"), ([3], "storage_rejected")]
    assert "left=3 codes=AccessDenied,InternalError" in caplog.text
    assert ".png" not in caplog.text + str(error.value)


def test_a_partial_delete_with_only_transient_failures_is_unavailable(s3):
    rest = Rest(note_jobs("ok.png", "busy.png"))
    s3.answers = [(200, delete_xml(["ok.png"], [("busy.png", "SlowDown")]))]

    with pytest.raises(SupabaseUnavailable):
        s3_client(rest).retry_note_image_deletions()

    assert rest.results() == [([1], None), ([2], "storage_unavailable")]


@pytest.mark.parametrize(
    ("answer", "kind", "expected"),
    [((503, error_xml("SlowDown")), "storage_unavailable", SupabaseUnavailable),
     ((403, error_xml("AccessDenied")), "storage_rejected", SupabaseConfigError)],
)
def test_a_failed_delete_request_fails_every_job(s3, answer, kind, expected):
    rest = Rest(note_jobs("a.png", "b.png"))
    s3.answers = [answer]

    with pytest.raises(expected):
        s3_client(rest).retry_note_image_deletions()

    assert rest.results() == [([1, 2], kind)]


def test_missing_credentials_count_as_an_unavailable_delete(s3):
    rest = Rest(note_jobs("a.png"))

    with pytest.raises(SupabaseUnavailable):
        s3_client(rest, failed_credentials).retry_note_image_deletions()

    assert rest.results() == [([1], "storage_unavailable")]


TERM_JOBS = [{"job_id": 3, "object_path": "terms/7/a.png"}, {"job_id": 4, "object_path": "terms/7/b.png"}]


def test_glossary_partial_delete_marks_only_the_deleted_job_done(s3):
    rest = Rest()
    s3.answers = [(200, delete_xml(["terms/7/b.png"], [("terms/7/a.png", "InternalError")]))]

    with pytest.raises(SupabaseUnavailable):
        s3_client(rest).remove_glossary_objects(TERM_JOBS)

    (patch,) = rest.requests
    assert dict(patch.url.params) == {"id": "in.(4)", "status": "eq.pending"}
    assert json.loads(patch.content)["status"] == "done"


def test_glossary_delete_with_nothing_deleted_leaves_the_jobs_alone(s3):
    rest = Rest()
    s3.answers = [(200, delete_xml((), [(job["object_path"], "AccessDenied") for job in TERM_JOBS]))]

    with pytest.raises(SupabaseConfigError):
        s3_client(rest).remove_glossary_objects(TERM_JOBS)

    assert rest.requests == []


# --- AC-4와 응답 모양: 실제 엔드포인트 ---


@pytest.fixture
def call(monkeypatch, s3):
    """이미지 메서드만 진짜(S3)이고 나머지는 가짜인 앱. credentials를 바꿔 실패를 만든다."""
    for name in ("VERCEL", "VERCEL_ENV"):
        monkeypatch.delenv(name, raising=False)
    credentials = Mock(return_value=CREDENTIALS)
    rest = Rest(note_jobs(NOTE_PATH))
    real = s3_client(rest, credentials)
    fake = FakeAdminSupabase()
    fake.add_user("operator-token", OPERATOR, role="operator")
    fake.add_note(11, "합성 노트", None, [], body_markdown="![x](note-image:b1)",
                  images=[{"notion_block_id": "b1", "storage_path": NOTE_PATH, "alt": "그림"}])
    fake.add_glossary_term(7, "term", "Term", body_markdown="설명", images=[{"id": 3, "storage_path": TERM_PATH, "alt": None}])
    fake.entries = {7: {"body_markdown": "설명"}}
    columns = ("study_minutes", "importance", "understanding", "needs_review", "memo", "is_published",
               "parent_note_id", "created_at", "updated_at")
    fake.get_admin_note = lambda note_id: {**dict.fromkeys(columns), **fake.get_note(note_id, True)}
    fake.delete_note = Mock(return_value={"status": "ok"})
    for name in ("sign_note_images", "glossary_image_url", "upload_glossary_image", "retry_note_image_deletions"):
        setattr(fake, name, getattr(real, name))
    app = FastAPI()
    install_common_layer(app)
    app.dependency_overrides[get_supabase] = lambda: fake
    for module in (notes, glossary, admin_notes, admin_glossary):
        app.include_router(module.router)
    client = TestClient(app)

    def send(method, path, **kwargs):
        return client.request(method, path, headers={**origin(), **cookie("operator-token")}, **kwargs)

    send.credentials, send.rest = credentials, rest
    return send


def upload(call):
    return call("POST", "/api/admin/glossary/7/images", files={"file": ("x.png", image_bytes(), "image/png")})


def test_responses_keep_their_shape_with_signed_urls(call):
    for path in ("/api/notes/11", "/api/admin/notes/11"):
        images = call("GET", path).json()["images"]
        assert set(images["b1"]) == {"url", "alt", "expires_at"}
        assert_signed(images["b1"]["url"], NOTE_BUCKET, f"/{NOTE_PATH}")

    (image,) = call("GET", "/api/glossary/7").json()["images"]
    assert set(image) == {"id", "url", "alt"}
    assert_signed(image["url"], GLOSSARY_BUCKET, f"/{TERM_PATH}")


def test_the_ai_explanation_of_a_glossary_term_uses_the_same_signed_url():
    row = {"id": 7, "key": "term", "label": "Term", "glossary_entries": {"body_markdown": "설명"},
           "glossary_images": [{"id": 3, "storage_path": TERM_PATH, "alt": None}], "favorites": []}

    (image,) = _glossary_response(row, s3_client())["images"]

    assert_signed(image["url"], GLOSSARY_BUCKET, f"/{TERM_PATH}")


@pytest.mark.parametrize("path", ["/api/notes/11", "/api/admin/notes/11", "/api/glossary/7", "upload"])
def test_a_credential_failure_is_503_without_private_values(call, s3, caplog, path):
    caplog.set_level(logging.INFO)
    call.credentials.side_effect = failed_credentials

    response = upload(call) if path == "upload" else call("GET", path)

    assert response.status_code == 503
    assert response.json()["error"]["code"] == "service_unavailable"
    assert s3.requests == []
    assert "stage=storage s3 credentials failed code=CredentialRetrievalError" in caplog.text
    assert "stage=db" not in caplog.text
    for private in (NOTE_BUCKET, GLOSSARY_BUCKET, "hidden-", "amazonaws", ROLE_ARN):
        assert private not in caplog.text + response.text


@pytest.mark.parametrize(
    ("answer", "status"),
    [((503, error_xml("SlowDown")), 503), ((500, error_xml("InternalError")), 503),
     (ReadTimeoutError(endpoint_url="https://private-glossary"), 503), ((403, error_xml("AccessDenied")), 500)],
)
def test_upload_failures_reach_the_client_as_503_or_500(call, s3, caplog, answer, status):
    caplog.set_level(logging.INFO)
    s3.answers = [answer]

    response = upload(call)

    assert response.status_code == status
    for private in (NOTE_BUCKET, GLOSSARY_BUCKET, "terms/", "amazonaws", ROLE_ARN, "private text"):
        assert private not in caplog.text + response.text


def test_deleting_a_note_succeeds_even_if_s3_keeps_the_file(call, s3, caplog):
    caplog.set_level(logging.INFO)
    s3.answers = [(503, error_xml("SlowDown"))]

    assert call("DELETE", "/api/admin/notes/11").status_code == 204

    assert call.rest.results() == [([1], "storage_unavailable")]
    assert "note_delete_retry_failed" in caplog.text
    assert "hidden-" not in caplog.text


def test_reads_and_uploads_leave_no_url_in_the_logs(call, s3, caplog):
    caplog.set_level(logging.INFO)
    s3.answers = [(200, "")]

    assert upload(call).status_code == 201
    for path in ("/api/notes/11", "/api/glossary/7"):
        assert call("GET", path).status_code == 200

    for private in ("X-Amz", "amazonaws", "hidden-", "terms/"):
        assert private not in caplog.text


def test_the_default_credentials_are_the_task_role_ones(monkeypatch, tmp_path):
    """자격증명이 하나도 없는 환경에서 bedrock.py의 실패가 저장소 오류로 바뀐다."""
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_DEFAULT_PROFILE",
                 "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
                 "AWS_CONTAINER_CREDENTIALS_FULL_URI"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setattr(bedrock, "_task_role_source", None)
    monkeypatch.setattr(bedrock, "_task_role_failed_at", 0.0)

    with pytest.raises(SupabaseUnavailable, match="NoCredentialsError"):
        S3ImageStorage().sign("bucket", ["a.png"], 300)

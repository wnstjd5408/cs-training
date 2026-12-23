"""이미지 이전·대조 스크립트 (MEG-352). Supabase와 AWS를 부르지 않는다.

스크립트의 main을 그대로 부르고, 나가는 HTTP 요청만 메모리 저장소로 돌린다. 실제 S3 권한은 여기서 확인하지 않는다.
"""

import json
from urllib.parse import parse_qs, quote, unquote, urlsplit
from xml.sax.saxutils import escape

import boto3
import httpx
import pytest
from botocore.awsrequest import AWSResponse

from app.bedrock import AiCallError
from app.supabase import SupabaseClient
from scripts import backup_images, copy_images
from scripts.backup_images import BackupError
from test_bedrock import RawBody

SECRET = "sb_secret_hidden"
URL = "https://hidden-project.example.test"
SUPABASE_BUCKET = "hidden-supabase-bucket"
S3_BUCKET = "hidden-s3-bucket"
PNG = "image/png"
WEBP = "image/webp"
A, B, KOREAN = "notes/1/aaa", "notes/2/bbb", "notes/3/한글 이름+1&2.png"


class FakeSupabase:
    """목록·다운로드(backup_images의 fetch)와 올리기(SupabaseClient의 httpx)."""

    def __init__(self, files):
        self.files = dict(files)
        self.writes = []
        self.gone = set()  # 목록에는 있지만 다운로드하면 404

    def fetch(self, method, url, body):
        if "/object/list/" in url:
            return json.dumps(self._list(body["prefix"], body["offset"], body["limit"])).encode()
        path = unquote(url.split("/", 6)[6])
        if path in self.gone:
            raise BackupError("Supabase 응답 404", status=404)
        return self.files[path][0]

    def _list(self, prefix, offset, limit):
        entries = {}
        for path, (data, content_type) in sorted(self.files.items()):
            if path.startswith(prefix):
                head, folder, _ = path[len(prefix):].partition("/")
                entries[head] = (
                    {"name": head, "id": None, "metadata": None}
                    if folder
                    else {"name": head, "id": "x", "metadata": {"size": len(data), "mimetype": content_type}}
                )
        return list(entries.values())[offset : offset + limit]

    def upload(self, request):
        assert request.method == "POST" and request.headers["x-upsert"] == "false"
        path = unquote(request.url.raw_path.decode().split("/", 5)[5])
        if path in self.files:
            return httpx.Response(400, json={"statusCode": "409"})
        self.files[path] = (request.content, request.headers["content-type"])
        self.writes.append(path)
        return httpx.Response(200, json={})


class FakeS3:
    """boto3가 보내기 직전의 요청에 답한다. 목록은 두 개씩 나눠 준다."""

    def __init__(self, files):
        self.files = dict(files)
        self.writes = []
        self.fail_put_after = None
        self.list_error = None

    def send(self, request, **_):
        url = urlsplit(request.url)
        assert url.netloc == f"{S3_BUCKET}.s3.ap-northeast-2.amazonaws.com"
        path = unquote(url.path[1:])
        if request.method == "GET" and not path:
            return self._list(request, parse_qs(url.query))
        if request.method == "GET":
            if path not in self.files:
                return self._answer(request, 404, self._error("NoSuchKey"))
            data, content_type = self.files[path]
            return self._answer(request, 200, data, content_type)
        assert request.method == "PUT", "지우는 요청은 보내지 않는다"
        assert self._header(request, "If-None-Match") == "*"
        if self.fail_put_after is not None and len(self.writes) >= self.fail_put_after:
            return self._answer(request, 503, self._error("SlowDown"))
        if path in self.files:
            return self._answer(request, 412, self._error("PreconditionFailed"))
        self.files[path] = (self._sent_body(request), self._header(request, "Content-Type"))
        self.writes.append(path)
        return self._answer(request, 200, b"")

    def _list(self, request, query):
        if self.list_error:
            return self._answer(request, 403, self._error(self.list_error))
        keys = sorted(self.files)
        start = int(query.get("continuation-token", ["0"])[0])
        page = keys[start : start + 2]
        more = start + 2 < len(keys)
        items = "".join(
            f"<Contents><Key>{quote(key)}</Key><Size>{len(self.files[key][0])}</Size></Contents>" for key in page
        )
        token = f"<NextContinuationToken>{start + 2}</NextContinuationToken>" if more else ""
        xml = (
            '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><EncodingType>url</EncodingType>'
            f"<IsTruncated>{str(more).lower()}</IsTruncated>{token}{items}</ListBucketResult>"
        )
        return self._answer(request, 200, xml.encode())

    @staticmethod
    def _sent_body(request):
        """boto3는 https로 올릴 때 본문을 aws-chunked(크기, 내용, 체크섬)로 감싼다. S3처럼 풀어서 저장한다."""
        assert FakeS3._header(request, "Content-Encoding") == "aws-chunked"
        raw, body = request.body.read(), b""
        while True:
            size, _, raw = raw.partition(b"\r\n")
            if int(size, 16) == 0:
                return body
            body, raw = body + raw[: int(size, 16)], raw[int(size, 16) + 2 :]

    @staticmethod
    def _header(request, name):
        value = request.headers[name]
        return value.decode() if isinstance(value, bytes) else value

    @staticmethod
    def _error(code):
        return f"<Error><Code>{code}</Code><Message>{escape(S3_BUCKET + ' ' + A)}</Message></Error>".encode()

    @staticmethod
    def _answer(request, status, body, content_type="application/xml"):
        headers = {"Content-Type": content_type, "Content-Length": str(len(body))}
        return AWSResponse(request.url, status, headers, RawBody(body))


# 클라이언트 하나를 만드는 데 1초쯤 걸려 시험끼리 나눠 쓴다. 요청은 지금 시험의 가짜 S3로 보낸다.
_clients: dict[str, object] = {}
_current: dict[str, FakeS3] = {}


class World:
    def __init__(self, monkeypatch, tmp_path, capsys, supabase, s3, rows, table="note_images"):
        self.supabase, self.s3 = FakeSupabase(supabase), FakeS3(s3)
        self.table, self.dump, self.capsys = table, tmp_path / "data.sql", capsys
        self.set_rows(rows)
        self.output = ""
        monkeypatch.setenv("SUPABASE_URL", URL)
        monkeypatch.setenv("SUPABASE_SECRET_KEY", SECRET)
        monkeypatch.setenv("AWS_ACCESS_KEY_ID", "hidden-key-id")
        monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "hidden-aws-secret")
        monkeypatch.delenv("AWS_PROFILE", raising=False)
        monkeypatch.setattr(
            copy_images,
            "task_role_credentials",
            lambda: {"AccessKeyId": "hidden-key-id", "SecretAccessKey": "hidden-aws-secret", "SessionToken": None},
        )
        monkeypatch.setattr(backup_images, "make_fetch", lambda url, key: self.supabase.fetch)
        transport = httpx.Client(transport=httpx.MockTransport(self.supabase.upload))
        monkeypatch.setattr(copy_images, "SupabaseClient", lambda url, key: SupabaseClient(url, key, transport))
        make_client = boto3.session.Session.client

        def client(session, *args, **kwargs):
            shared = repr((args, sorted((name, str(vars(value)) if name == "config" else value)
                                        for name, value in kwargs.items())))
            if shared not in _clients:
                made = make_client(session, *args, **kwargs)
                made.meta.events.register("before-send.s3", lambda request, **_: _current["s3"].send(request))
                _clients[shared] = made
            return _clients[shared]

        _current["s3"] = self.s3

        monkeypatch.setattr(boto3.session.Session, "client", client)

    def set_rows(self, rows):
        lines = "".join(f"{index}\t{path}\n" for index, path in enumerate(rows))
        self.dump.write_text(
            f"COPY public.{self.table} (id, storage_path) FROM stdin;\n{lines}\\.\n", encoding="utf-8"
        )

    def run(self, *command) -> int:
        code = copy_images.main(
            [*command, "--table", self.table, "--supabase-bucket", SUPABASE_BUCKET, "--s3-bucket", S3_BUCKET,
             "--dump", str(self.dump)]
        )
        captured = self.capsys.readouterr()
        self.output = captured.out + captured.err
        # AC-4: 어떤 결과에서도 경로·버킷·주소·비밀값이 출력에 없다.
        for hidden in ("hidden", "aaa", "bbb", "한글", "notes/", "terms/", "http", "Traceback"):
            assert hidden not in self.output
        return code


@pytest.fixture
def world(monkeypatch, tmp_path, capsys):
    return lambda supabase=(), s3=(), rows=(), **kwargs: World(
        monkeypatch, tmp_path, capsys, dict(supabase), dict(s3), rows, **kwargs
    )


FILES = {A: (b"one", PNG), B: (b"second", WEBP), KOREAN: (b"third", PNG)}


# --- AC-1: 기본은 미리 보기 ---


@pytest.mark.parametrize("to", ["s3", "supabase"])
def test_copy_without_apply_writes_nothing(world, to):
    w = world(supabase=FILES if to == "s3" else {}, s3=FILES if to == "supabase" else {}, rows=FILES)

    assert w.run("copy", "--to", to) == 0

    assert w.supabase.writes == w.s3.writes == []
    assert "복사할 파일 3개(14바이트)" in w.output
    assert "미리 보기" in w.output


def test_preview_counts_files_the_app_cannot_read(world):
    w = world(supabase={A: (b"1", PNG), "old/x.png": (b"2", PNG)}, rows=[A])

    assert w.run("copy", "--to", "s3") == copy_images.EXIT_DIFFERENT

    assert "밖의 파일: 원본 1개, 대상 0개" in w.output
    assert "DB 행이 없는 원본 파일 1개" in w.output


TERM_FILES = {"terms/7/x.webp": (b"term", WEBP)}


@pytest.mark.parametrize("to", ["s3", "supabase"])
def test_apply_refuses_a_target_bucket_of_the_other_table(world, to):
    """비공개 노트 이미지를 공개인 사전 버킷에 올리지 않는다."""
    w = world(
        supabase=FILES if to == "s3" else TERM_FILES, s3=TERM_FILES if to == "s3" else FILES, rows=FILES
    )

    assert w.run("copy", "--to", to) == copy_images.EXIT_DIFFERENT
    assert w.run("copy", "--to", to, "--apply") == copy_images.EXIT_DIFFERENT

    assert "원본 0개, 대상 1개" in w.output and "복사할 수 없다" in w.output
    assert w.supabase.writes == w.s3.writes == []


@pytest.mark.parametrize("to", ["s3", "supabase"])
def test_apply_refuses_a_source_that_does_not_fit_the_table(world, to):
    w = world(
        supabase=FILES if to == "s3" else {}, s3={} if to == "s3" else FILES, rows=TERM_FILES, table="glossary_images"
    )

    assert w.run("copy", "--to", to, "--apply") == copy_images.EXIT_DIFFERENT

    assert "원본 3개, 대상 0개" in w.output
    assert w.supabase.writes == w.s3.writes == []


def test_an_empty_comparison_asks_to_check_the_settings(world):
    w = world()

    assert w.run("verify") == 0
    assert "모두 0개" in w.output
    assert w.run("copy", "--to", "s3") == 0
    assert "모두 0개" in w.output


# --- AC-2: 다시 실행해도 같고, 다른 파일은 덮어쓰지 않는다 ---


@pytest.mark.parametrize("to", ["s3", "supabase"])
def test_apply_copies_both_ways_and_repeats_safely(world, to):
    w = world(supabase=FILES if to == "s3" else {}, s3=FILES if to == "supabase" else {}, rows=FILES)
    target = w.s3 if to == "s3" else w.supabase

    assert w.run("copy", "--to", to, "--apply") == 0
    # AC-4: Content-Type까지 원본과 같다.
    assert target.files == FILES
    assert sorted(target.writes) == sorted(FILES)
    assert "대조 결과: 일치" in w.output

    assert w.run("copy", "--to", to, "--apply") == 0
    assert "복사함: 0개" in w.output
    assert len(target.writes) == 3


@pytest.mark.parametrize("to", ["s3", "supabase"])
@pytest.mark.parametrize("other", [(b"ONE", PNG), (b"longer one", PNG), (b"one", WEBP)])
def test_a_different_file_is_reported_and_kept(world, to, other):
    changed = {A: other}
    w = world(supabase=FILES if to == "s3" else changed, s3=changed if to == "s3" else FILES, rows=FILES)
    target = w.s3 if to == "s3" else w.supabase

    assert w.run("copy", "--to", to) == copy_images.EXIT_DIFFERENT
    assert "덮어쓰지 않는 파일 1개" in w.output

    assert w.run("copy", "--to", to, "--apply") == copy_images.EXIT_DIFFERENT
    assert target.files == {**FILES, A: other}
    assert "다름 1개" in w.output and "불일치" in w.output


def test_an_interrupted_copy_continues_on_the_next_run(world):
    w = world(supabase=FILES, rows=FILES)
    w.s3.fail_put_after = 1

    assert w.run("copy", "--to", "s3", "--apply") == 1
    assert "3개 중 1개를 올린 뒤 멈췄다" in w.output and "SlowDown" in w.output

    w.s3.fail_put_after = None
    assert w.run("copy", "--to", "s3", "--apply") == 0
    assert w.s3.files == FILES


def test_a_source_that_changes_during_the_copy_is_not_uploaded(world, monkeypatch):
    w = world(supabase={A: (b"one", PNG)}, rows=[A])
    inventory = copy_images.inventory

    def then_change(side):
        found = inventory(side)
        w.supabase.files[A] = (b"two", PNG)
        return found

    monkeypatch.setattr(copy_images, "inventory", then_change)

    assert w.run("copy", "--to", "s3", "--apply") == 1
    assert w.s3.writes == []


# --- AC-3: 양쪽과 DB 행 대조 ---


def test_verify_passes_only_when_everything_matches(world):
    w = world(supabase=FILES, s3=FILES, rows=FILES)

    assert w.run("verify") == 0
    assert "Supabase 3개(14바이트), S3 3개(14바이트), DB 행 3개" in w.output
    assert w.supabase.writes == w.s3.writes == []


@pytest.mark.parametrize(
    ("supabase", "s3", "rows", "message"),
    [
        (FILES, {A: FILES[A], B: FILES[B]}, FILES, "Supabase에만 1개, S3에만 0개"),
        ({A: FILES[A], B: FILES[B]}, FILES, FILES, "Supabase에만 0개, S3에만 1개"),
        (FILES, {**FILES, A: (b"ONE", PNG)}, FILES, "다름 1개"),
        (FILES, {**FILES, A: (b"one!", PNG)}, FILES, "다름 1개"),
        (FILES, {**FILES, A: (b"one", WEBP)}, FILES, "다름 1개"),
        (FILES, FILES, [*FILES, "notes/9/none"], "  Supabase: 파일 없는 행 1개, 행 없는 파일 0개\n  S3: 파일 없는 행 1개, 행 없는 파일 0개"),
        (FILES, FILES, [A, B], "  Supabase: 파일 없는 행 0개, 행 없는 파일 1개\n  S3: 파일 없는 행 0개, 행 없는 파일 1개"),
    ],
)
def test_verify_fails_on_any_difference(world, supabase, s3, rows, message):
    w = world(supabase=supabase, s3=s3, rows=rows)

    assert w.run("verify") == copy_images.EXIT_DIFFERENT
    assert message in w.output
    assert "대조 결과: 불일치" in w.output


def test_apply_fails_when_a_row_has_no_file_in_the_source(world):
    w = world(supabase=FILES, rows=[*FILES, "notes/9/none"])

    assert w.run("copy", "--to", "s3", "--apply") == copy_images.EXIT_DIFFERENT
    assert w.s3.files == FILES


def test_a_file_deleted_after_listing_counts_as_missing(world):
    w = world(supabase=FILES, s3=FILES, rows=FILES)
    w.supabase.gone.add(A)

    assert w.run("verify") == copy_images.EXIT_DIFFERENT
    assert "S3에만 1개" in w.output


def test_glossary_uses_its_own_table_and_prefix(world):
    files = {"terms/7/x.webp": (b"1", WEBP)}
    w = world(supabase=files, rows=files, table="glossary_images")

    assert w.run("copy", "--to", "s3", "--apply") == 0
    assert "밖의 파일: 원본 0개, 대상 0개" in w.output


def test_folder_markers_are_not_images(world):
    w = world(
        supabase={**FILES, "notes/.emptyFolderPlaceholder": (b"", PNG)}, s3={**FILES, "notes/": (b"", PNG)}, rows=FILES
    )

    assert w.run("verify") == 0


def test_a_folder_marker_with_content_stops(world):
    """`/`로 끝나도 내용이 있으면 조용히 건너뛰지 않는다."""
    w = world(supabase=FILES, s3={**FILES, "notes/": (b"data", PNG)}, rows=FILES)

    assert w.run("verify") == 1
    assert "허용하지 않는 객체 경로" in w.output


def test_paths_that_differ_only_in_case_stay_separate(world):
    files = {"notes/1/x": (b"lower", PNG), "notes/1/X": (b"UPPER", PNG)}
    w = world(supabase=files, rows=files)

    assert w.run("copy", "--to", "s3", "--apply") == 0
    assert w.s3.files == files


# --- AC-4: 실패해도 출력에 경로·비밀값이 없다 (World.run이 매번 확인한다) ---


def test_unsafe_path_stops_before_any_write(world):
    w = world(s3={A: (b"1", PNG), "notes/../aaa": (b"2", PNG)}, rows=[A])

    assert w.run("copy", "--to", "supabase", "--apply") == 1
    assert w.supabase.writes == []


def test_missing_content_type_stops(world):
    w = world(supabase={A: (b"1", None)}, rows=[A])

    assert w.run("copy", "--to", "s3", "--apply") == 1
    assert w.s3.writes == []


def test_s3_errors_show_only_the_code(world):
    w = world(supabase=FILES, rows=FILES)
    w.s3.list_error = "AccessDenied"

    assert w.run("verify") == 1
    assert "S3 목록 실패: AccessDenied" in w.output


def test_unexpected_errors_show_only_the_type(world, monkeypatch):
    w = world(supabase=FILES, rows=FILES)

    def broken(*_):
        raise RuntimeError(f"{URL}/{A}")

    monkeypatch.setattr(copy_images, "verify", broken)

    assert w.run("verify") == 1
    assert "실행 실패: RuntimeError" in w.output


def test_credential_failure_is_reported(world, monkeypatch):
    w = world(supabase=FILES, rows=FILES)

    def no_credentials():
        raise AiCallError("credentials", "NoCredentialsError")

    monkeypatch.setattr(copy_images, "task_role_credentials", no_credentials)

    assert w.run("copy", "--to", "s3", "--apply") == 1
    assert "NoCredentialsError" in w.output


@pytest.mark.parametrize("option", ["--supabase-bucket", "--s3-bucket"])
@pytest.mark.parametrize("name", ["", ".", "..", ".images", "-images", "_images", "a..b", "a..", "a/b", "a\n"])
def test_unsafe_bucket_names_are_rejected(world, monkeypatch, option, name):
    w = world(supabase=FILES, s3=FILES, rows=FILES)
    monkeypatch.setattr(copy_images, "make_supabase_side", lambda *_: pytest.fail("요청 전에 멈춰야 한다"))
    buckets = {"--supabase-bucket": SUPABASE_BUCKET, "--s3-bucket": S3_BUCKET, option: name}

    code = copy_images.main(
        ["verify", "--table", "note_images", "--dump", str(w.dump), *(f"{key}={value}" for key, value in buckets.items())]
    )

    assert code == 2


@pytest.mark.parametrize("name", ["a", "note-images", "note_images", "Images.v1", "1-images"])
def test_ordinary_bucket_names_are_accepted(name):
    assert copy_images._BUCKET.fullmatch(name)


def test_bad_settings_stop_before_any_request(world, monkeypatch, capsys):
    w = world(supabase=FILES, rows=FILES)
    arguments = ["verify", "--table", "note_images", "--dump", str(w.dump), "--s3-bucket", S3_BUCKET]

    assert copy_images.main([*arguments, "--supabase-bucket", "bad/name"]) == 2
    monkeypatch.delenv("SUPABASE_SECRET_KEY")
    assert copy_images.main([*arguments, "--supabase-bucket", SUPABASE_BUCKET]) == 2
    assert "hidden" not in capsys.readouterr().err

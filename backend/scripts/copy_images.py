"""Supabase Storage와 S3 사이에서 이미지를 복사하고 대조한다(MEG-352). 사람이 실행한다.

backend 폴더에서 실행한다. 순서와 결과 읽는 법은 infra/README.md의 "이미지 S3 이전·대조" 절에 있다.

    uv run python -m scripts.copy_images copy --to s3 --table note_images \
        --supabase-bucket <버킷> --s3-bucket <버킷> --dump <data.sql.gz> [--apply]
    uv run python -m scripts.copy_images verify --table note_images \
        --supabase-bucket <버킷> --s3-bucket <버킷> --dump <data.sql.gz>

copy는 --apply가 없으면 아무것도 쓰지 않는다. --to supabase는 되돌리기용 반대 방향 복사다.
이미 있는 파일은 덮어쓰지 않고, 어느 쪽에서도 지우지 않는다. --apply로 복사한 뒤에는 양쪽을 다시 읽어 대조한다.
대조 기준은 양쪽의 키·크기·SHA-256·Content-Type과 --dump(COPY 형식 데이터 덤프)의 이미지 행이다.

환경변수: SUPABASE_URL, SUPABASE_SECRET_KEY. AWS 자격증명은 boto3 기본 순서로 찾는다(AWS_PROFILE 등).
이 표의 위치(APP_PREFIXES) 밖에 있는 파일이 어느 한쪽에라도 있으면 --apply를 붙여도 쓰지 않는다.
종료 코드: 0 = 정상, 3 = 다른 것이 있거나 위치 밖의 파일 때문에 복사하지 않았다, 그 밖 = 실행 실패.
출력에는 개수와 크기만 남긴다. 경로·버킷 이름·URL·비밀값·외부 오류 원문은 쓰지 않는다.
"""

import argparse
import hashlib
import os
import re
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from app.backend_errors import SupabaseConfigError, SupabaseUnavailable
from app.bedrock import AiCallError, task_role_credentials
from app.image_storage import S3_REGION, S3ImageStorage
from app.supabase import SupabaseClient
from scripts import backup_images
from scripts.backup_images import BackupError, compare, download_all, dump_row_paths, list_entries, safe_target

EXIT_DIFFERENT = 3
# 앱 태스크 역할이 읽을 수 있는 위치(설계 점검 v4 4절). 밖에 있는 파일은 S3로 옮겨도 앱에서 열리지 않는다.
APP_PREFIXES = {"note_images": "notes/", "glossary_images": "terms/"}
# 버킷 이름은 Storage URL 경로에 들어간다. 상위 경로를 뜻하는 "."과 ".."을 받지 않는다.
_BUCKET = re.compile(r"(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*")


class CopyError(Exception):
    """메시지에는 개수·상태·오류 코드만 넣는다."""


@dataclass(frozen=True)
class Image:
    size: int
    sha256: str
    content_type: str


def describe(data: bytes, content_type: str) -> Image:
    return Image(len(data), hashlib.sha256(data).hexdigest(), content_type)


class Side(Protocol):
    def paths(self) -> list[str]:
        """버킷의 모든 파일 경로."""

    def read(self, path: str) -> tuple[bytes, str] | None:
        """내용과 Content-Type. 목록을 받은 뒤 지워졌으면 None. paths()를 먼저 부른다."""

    def write(self, path: str, data: bytes, content_type: str) -> None:
        """같은 경로가 있으면 덮어쓰지 않고 실패한다."""


class SupabaseSide:
    def __init__(self, fetch: backup_images.Fetch, client: SupabaseClient, bucket: str):
        self._fetch = fetch
        self._images = client._images
        self._bucket = bucket
        self._types: dict[str, str] = {}

    def paths(self) -> list[str]:
        self._types = {}
        for path, item in list_entries(self._fetch, self._bucket):
            content_type = (item.get("metadata") or {}).get("mimetype")
            if not content_type:
                raise CopyError("Supabase 목록에 Content-Type이 없는 파일이 있다")
            self._types[path] = content_type
        return list(self._types)

    def read(self, path: str) -> tuple[bytes, str] | None:
        # 파일마다 새 폴더를 쓴다. 한 폴더에 모으면 대소문자만 다른 경로가 Windows에서 서로 덮어쓴다.
        with tempfile.TemporaryDirectory() as folder:
            if not download_all(self._fetch, self._bucket, [path], Path(folder)):
                return None
            return safe_target(Path(folder), path).read_bytes(), self._types[path]

    def write(self, path: str, data: bytes, content_type: str) -> None:
        self._images.upload(self._bucket, path, data, content_type)


class S3Side:
    def __init__(self, client, storage: S3ImageStorage, bucket: str):
        self._client = client
        self._storage = storage
        self._bucket = bucket

    def paths(self) -> list[str]:
        try:
            pages = self._client.get_paginator("list_objects_v2").paginate(Bucket=self._bucket)
            objects = [item for page in pages for item in page.get("Contents", [])]
        except (ClientError, BotoCoreError) as error:
            raise CopyError(f"S3 목록 실패: {_code(error)}") from None
        # S3 콘솔에서 폴더를 만들면 생기는 빈 객체. 이미지가 아니다.
        return [item["Key"] for item in objects if not (item["Key"].endswith("/") and item["Size"] == 0)]

    def read(self, path: str) -> tuple[bytes, str] | None:
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=path)
            return response["Body"].read(), response.get("ContentType", "")
        except ClientError as error:
            if _code(error) == "NoSuchKey":
                return None
            raise CopyError(f"S3 다운로드 실패: {_code(error)}") from None
        except BotoCoreError as error:
            raise CopyError(f"S3 다운로드 실패: {_code(error)}") from None

    def write(self, path: str, data: bytes, content_type: str) -> None:
        self._storage.upload(self._bucket, path, data, content_type)


def _code(error: ClientError | BotoCoreError) -> str:
    """오류 원문에는 버킷·계정이 들어 있어 코드만 쓴다."""
    if isinstance(error, ClientError):
        return str(error.response.get("Error", {}).get("Code", "-"))
    return type(error).__name__


def inventory(side: Side) -> dict[str, Image]:
    """모든 파일을 실제로 읽어 크기와 SHA-256을 잰다. 읽는 중 지워진 파일은 빠진다."""
    paths = side.paths()
    # 읽거나 쓰기 전에 모든 경로를 검사한다. 나쁜 이름이 하나라도 있으면 멈춘다.
    for path in paths:
        safe_target(Path(tempfile.gettempdir()), path)
    found = {}
    for path in paths:
        content = side.read(path)
        if content is not None:
            found[path] = describe(*content)
    return found


@dataclass(frozen=True)
class Difference:
    """양쪽과 DB 행의 차이. 값은 경로 목록이고 출력에는 개수만 쓴다."""

    supabase_only: list[str]
    s3_only: list[str]
    changed: list[str]  # 양쪽에 있지만 크기·SHA-256·Content-Type이 다르다
    rows_without_file: dict[str, list[str]]  # 저장소 이름 -> 경로
    files_without_row: dict[str, list[str]]

    @property
    def same(self) -> bool:
        return not (
            self.supabase_only
            or self.s3_only
            or self.changed
            or any(self.rows_without_file.values())
            or any(self.files_without_row.values())
        )


def difference(supabase: dict[str, Image], s3: dict[str, Image], rows: list[str]) -> Difference:
    between = compare(list(supabase), list(s3))
    against_rows = {"Supabase": compare(list(supabase), rows), "S3": compare(list(s3), rows)}
    return Difference(
        supabase_only=between.extra_files,
        s3_only=between.missing_files,
        changed=conflicts(supabase, s3),
        rows_without_file={name: result.missing_files for name, result in against_rows.items()},
        files_without_row={name: result.extra_files for name, result in against_rows.items()},
    )


def conflicts(one: dict[str, Image], other: dict[str, Image]) -> list[str]:
    return sorted(path for path in one.keys() & other.keys() if one[path] != other[path])


def copy_missing(source: Side, target: Side, expected: dict[str, Image], paths: list[str]) -> int:
    """target에 없는 파일만 올리고 올린 개수를 돌려준다. 중간에 실패해도 다시 실행하면 이어서 끝난다."""
    copied = 0
    try:
        for path in paths:
            content = source.read(path)
            if content is None:
                continue  # 그 사이 지워졌다. 행이 남아 있으면 대조에서 잡힌다.
            if describe(*content) != expected[path]:
                raise CopyError("복사하는 동안 원본이 바뀌었다")
            target.write(path, *content)
            copied += 1
    except Exception:
        print(f"복사 중단: {len(paths)}개 중 {copied}개를 올린 뒤 멈췄다", file=sys.stderr)
        raise
    return copied


def _total(images: dict[str, Image], paths: list[str] | None = None) -> str:
    chosen = list(images) if paths is None else paths
    return f"{len(chosen)}개({sum(images[path].size for path in chosen)}바이트)"


def _warn_if_empty(images: dict[str, Image], rows: list[str]) -> None:
    if not images and not rows:
        print("주의: 파일과 DB 행이 모두 0개다. 환경, 표, 버킷, 덤프를 맞게 골랐는지 확인한다")


def verify(supabase: Side, s3: Side, rows: list[str]) -> int:
    in_supabase, in_s3 = inventory(supabase), inventory(s3)
    result = difference(in_supabase, in_s3, rows)
    print(f"대조: Supabase {_total(in_supabase)}, S3 {_total(in_s3)}, DB 행 {len(rows)}개")
    print(
        f"  Supabase에만 {len(result.supabase_only)}개, S3에만 {len(result.s3_only)}개, "
        f"내용이나 형식이 다름 {len(result.changed)}개"
    )
    for name in ("Supabase", "S3"):
        print(
            f"  {name}: 파일 없는 행 {len(result.rows_without_file[name])}개, "
            f"행 없는 파일 {len(result.files_without_row[name])}개"
        )
    _warn_if_empty({**in_supabase, **in_s3}, rows)
    print("대조 결과: 일치" if result.same else "대조 결과: 불일치")
    return 0 if result.same else EXIT_DIFFERENT


def copy(supabase: Side, s3: Side, to: str, rows: list[str], prefix: str, apply: bool) -> int:
    source, target = (supabase, s3) if to == "s3" else (s3, supabase)
    in_source, in_target = inventory(source), inventory(target)
    missing = sorted(in_source.keys() - in_target.keys())
    differing = conflicts(in_source, in_target)
    against_rows = compare(list(in_source), rows)
    outside_source, outside_target = (
        [path for path in images if not path.startswith(prefix)] for images in (in_source, in_target)
    )
    print(f"원본 {_total(in_source)}, 대상 {_total(in_target)}, DB 행 {len(rows)}개")
    print(
        f"  복사할 파일 {_total(in_source, missing)}, 내용이나 형식이 달라 덮어쓰지 않는 파일 {len(differing)}개, "
        f"대상에만 있는 파일 {len(in_target.keys() - in_source.keys())}개"
    )
    print(
        f"  원본에 파일이 없는 DB 행 {len(against_rows.missing_files)}개, "
        f"DB 행이 없는 원본 파일 {len(against_rows.extra_files)}개"
    )
    print(f"  앱이 읽는 위치 밖의 파일: 원본 {len(outside_source)}개, 대상 {len(outside_target)}개")
    _warn_if_empty(in_source, rows)
    if outside_source or outside_target:
        # 노트와 사전 버킷을 바꿔 넣으면 비공개 노트 이미지가 공개인 사전 버킷에 올라갈 수 있다. 쓰기 전에 멈춘다.
        print("복사할 수 없다: 이 표의 위치 밖에 있는 파일이 있다. 아무것도 쓰지 않았다. 표와 버킷의 짝을 확인한다")
        return EXIT_DIFFERENT
    if not apply:
        print("미리 보기: 아무것도 쓰지 않았다. 복사하려면 --apply를 붙인다")
        return EXIT_DIFFERENT if differing else 0
    print(f"복사함: {copy_missing(source, target, in_source, missing)}개")
    return verify(supabase, s3, rows)


def make_supabase_side(url: str, key: str, bucket: str) -> SupabaseSide:
    return SupabaseSide(backup_images.make_fetch(url, key), SupabaseClient(url, key), bucket)


def make_s3_side(bucket: str) -> S3Side:
    # 읽기는 다시 보내도 안전하므로 재시도한다. 올리기는 앱과 같은 S3ImageStorage(재시도 없음)를 쓴다.
    client = boto3.session.Session().client(
        "s3", region_name=S3_REGION, config=Config(retries={"mode": "standard", "total_max_attempts": 3})
    )
    # 이름과 달리 boto3 기본 순서로 찾으므로 운영자 PC의 AWS_PROFILE도 읽는다.
    return S3Side(client, S3ImageStorage(task_role_credentials), bucket)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    copying = commands.add_parser("copy", help="대상에 없는 파일만 복사한다. 기본은 미리 보기다")
    copying.add_argument("--to", required=True, choices=["s3", "supabase"], help="복사받을 저장소")
    copying.add_argument("--apply", action="store_true", help="실제로 복사하고 대조한다")
    checking = commands.add_parser("verify", help="양쪽 파일과 DB 행을 대조한다. 쓰지 않는다")
    for command in (copying, checking):
        command.add_argument("--table", required=True, choices=sorted(APP_PREFIXES))
        command.add_argument("--supabase-bucket", required=True)
        command.add_argument("--s3-bucket", required=True)
        command.add_argument("--dump", required=True, type=Path, help="COPY 형식 data.sql 또는 data.sql.gz")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    key = os.environ.get("SUPABASE_SECRET_KEY", "").strip()
    if not url or not key:
        print("SUPABASE_URL과 SUPABASE_SECRET_KEY가 필요하다", file=sys.stderr)
        return 2
    if not all(_BUCKET.fullmatch(name) for name in (args.supabase_bucket, args.s3_bucket)):
        print("버킷 이름에 쓸 수 없는 글자가 있다", file=sys.stderr)
        return 2

    try:
        rows = dump_row_paths(args.dump, args.table)
        supabase = make_supabase_side(url, key, args.supabase_bucket)
        s3 = make_s3_side(args.s3_bucket)
        print(f"표 {args.table}")
        if args.command == "verify":
            return verify(supabase, s3, rows)
        return copy(supabase, s3, args.to, rows, APP_PREFIXES[args.table], args.apply)
    except (BackupError, CopyError, SupabaseUnavailable, SupabaseConfigError, AiCallError) as error:
        # 이 예외들의 메시지에는 상태·오류 코드만 들어 있다.
        print(f"실행 실패: {error}", file=sys.stderr)
        return 1
    except Exception as error:  # noqa: BLE001 — traceback이나 원문에 경로가 들어갈 수 있다
        print(f"실행 실패: {type(error).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

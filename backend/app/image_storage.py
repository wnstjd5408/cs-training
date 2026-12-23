"""이미지 저장소: Supabase Storage와 S3 (MEG-350). IMAGE_STORAGE로 고른다(config.py).

파일만 다룬다. 이미지 행과 삭제 작업(storage_delete_jobs)은 supabase.py가 DB에 쓴다.
버킷 이름과 경로는 supabase.py가 검사해 넘긴다. 경로·URL·외부 응답 원문은 예외와 로그에 쓰지 않는다.
"""

import logging
import threading
from collections.abc import Callable
from typing import Any, Protocol
from urllib.parse import quote

import boto3
import httpx
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, ParamValidationError

from app.backend_errors import StorageConfigError, StorageUnavailable, SupabaseConfigError, SupabaseUnavailable
from app.bedrock import AiCallError, task_role_credentials

logger = logging.getLogger("app.image_storage")

# 서명 URL 유효 시간(제안값, 2026-10-30 수락). 읽을 때마다 새로 발급한다.
SIGNED_URL_SECONDS = 5 * 60

# 삭제 실패 분류. SQL 함수 note_image_delete_result가 이 두 값만 받는다.
DELETE_UNAVAILABLE = "storage_unavailable"
DELETE_REJECTED = "storage_rejected"

S3_REGION = "ap-northeast-2"
_S3_CONNECT_SECONDS = 3
_S3_READ_SECONDS = 5

# 다시 보내면 풀릴 수 있는 S3 오류. DeleteObjects의 항목별 오류에는 상태 코드가 없어 5xx에 해당하는 코드도 적는다.
_S3_TRANSIENT_CODES = frozenset(
    {
        "InternalError",
        "ServiceUnavailable",
        "SlowDown",
        "RequestTimeout",
        "OperationAborted",
        "ConditionalRequestConflict",
        # 자격증명이 만료됐거나 무효다. 새 자격증명을 받으면 풀린다.
        "ExpiredToken",
        "InvalidToken",
        "TokenRefreshRequired",
        "InvalidAccessKeyId",
    }
)
_TRANSIENT_STATUSES = frozenset({408, 425, 429})


class ImageStorage(Protocol):
    def sign(self, bucket: str, paths: list[str], expires_in: int) -> dict[str, str]:
        """비공개 이미지의 서명 URL. 발급하지 못한 경로는 결과에서 빠진다."""

    def glossary_url(self, bucket: str, path: str, expires_in: int) -> str:
        """사전 이미지를 여는 주소. Supabase는 만료되지 않는 공개 주소, S3는 서명 URL이다."""

    def upload(self, bucket: str, path: str, data: bytes, content_type: str) -> None:
        """같은 경로가 있으면 덮어쓰지 않고 실패한다."""

    def delete(self, bucket: str, paths: list[str]) -> dict[str, str]:
        """지우지 못한 경로와 분류(DELETE_*)를 준다. 요청 전체가 실패하면 예외를 낸다. 없는 파일은 지운 것으로 본다."""


class SupabaseImageStorage:
    """Supabase Storage. 요청과 오류 처리는 SupabaseClient의 것을 쓴다."""

    def __init__(self, url: str, request: Callable[..., httpx.Response], headers: Callable[[], dict[str, str]]):
        self._url = url
        self._request = request
        self._headers = headers

    def sign(self, bucket: str, paths: list[str], expires_in: int) -> dict[str, str]:
        response = self._request(
            "POST",
            f"/storage/v1/object/sign/{bucket}",
            json={"expiresIn": expires_in, "paths": paths},
            headers=self._headers(),
        )
        if response.status_code != 200:
            # 버킷 없음·키 권한 거부. 5xx·일시 상태는 _request가 이미 SupabaseUnavailable로 바꿨다.
            raise SupabaseConfigError(f"storage sign status {response.status_code}")
        try:
            items = [(item["path"], item.get("signedURL"), item.get("error")) for item in response.json()]
        except (ValueError, KeyError, TypeError, AttributeError):
            raise SupabaseUnavailable("malformed storage response") from None
        signed = {}
        for path, signed_path, error in items:
            url = self._signed_url(signed_path) if not error and isinstance(signed_path, str) else None
            # 발급되지 않았거나 모양이 이상한 항목은 그 이미지만 뺀다. 호출 쪽이 빠진 수를 로그에 남긴다.
            if url is not None:
                signed[path] = url
        return signed

    def _signed_url(self, signed_path: str) -> str | None:
        """Storage의 서명 경로(/object/sign/{버킷}/{경로}?token=...)를 브라우저가 열 수 있는 주소로 만든다.

        Storage는 경로를 인코딩하지 않고 준다(공백·`?`·`&`가 그대로 온다, 2026-10-30 로컬 확인). 토큰 앞의
        마지막 `?`에서 나눠 경로만 인코딩한다. 토큰은 base64url이라 그대로 둔다.
        """
        path, separator, query = signed_path.rpartition("?")
        if not separator or not query.startswith("token="):
            return None
        return f"{self._url}/storage/v1{quote(path, safe='/')}?{query}"

    def glossary_url(self, bucket: str, path: str, expires_in: int) -> str:
        """공개 버킷의 주소(기술 검토 Q7 결정 (a), 2026-11-02). 발급 요청 없이 만들고 만료되지 않는다."""
        return f"{self._url}/storage/v1/object/public/{bucket}/{quote(path, safe='/')}"

    def upload(self, bucket: str, path: str, data: bytes, content_type: str) -> None:
        response = self._request(
            "POST",
            f"/storage/v1/object/{bucket}/{quote(path, safe='/')}",
            content=data,
            headers={**self._headers(), "Content-Type": content_type, "x-upsert": "false"},
        )
        if response.status_code != 200:
            # 버킷 없음·크기·형식 제한·키 권한. 앱이 먼저 검사하므로 나오면 설정 문제다.
            raise SupabaseConfigError(f"storage upload status {response.status_code}")

    def delete(self, bucket: str, paths: list[str]) -> dict[str, str]:
        """항목별 실패를 가리지 않는다. 요청이 성공하면 모두 지운 것으로 본다."""
        response = self._request(
            "DELETE", f"/storage/v1/object/{bucket}", json={"prefixes": paths}, headers=self._headers()
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"storage delete status {response.status_code}")
        return {}


def _s3_error(operation: str, error: ClientError | BotoCoreError) -> StorageUnavailable | StorageConfigError:
    """S3 오류를 503(다시 보내 볼 만함)과 500(설정 오류)으로 나눈다. 메시지 원문에는 버킷·주소가 있어 쓰지 않는다."""
    if isinstance(error, ClientError):
        code = error.response.get("Error", {}).get("Code", "-")
        status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
        transient = status >= 500 or status in _TRANSIENT_STATUSES or code in _S3_TRANSIENT_CODES
    else:
        code = type(error).__name__
        transient = not isinstance(error, ParamValidationError)
    logger.warning("stage=storage s3 %s failed code=%s", operation, code)
    return (StorageUnavailable if transient else StorageConfigError)(f"s3 {operation} {code}")


class S3ImageStorage:
    """S3 비공개 버킷. 실행 환경의 AWS 자격증명(ECS 태스크 역할)으로 서명한다.

    서명은 앱 안에서 하고 S3에 묻지 않는다. 그래서 파일이 없거나 버킷 이름이 틀려도 URL이 나온다.
    서명 URL은 자격증명이 끝나면 함께 끝나지만, 남은 시간이 10분보다 짧으면 새로 받으므로 5분 URL보다 오래 간다.
    """

    def __init__(self, credentials: Callable[[], dict[str, str | None]] = task_role_credentials):
        self._credentials = credentials
        self._lock = threading.Lock()
        self._cached: tuple[dict[str, str | None], Any] | None = None

    def _client(self) -> Any:
        """지금 자격증명으로 만든 클라이언트. 자격증명이 바뀔 때만 새로 만든다."""
        try:
            credentials = self._credentials()
        except AiCallError as error:
            logger.warning("stage=storage s3 credentials failed code=%s", error.code)
            raise StorageUnavailable(f"s3 credentials {error.code}") from None
        with self._lock:
            if self._cached is None or self._cached[0] != credentials:
                self._cached = (credentials, _make_s3_client(credentials))
            return self._cached[1]

    def sign(self, bucket: str, paths: list[str], expires_in: int) -> dict[str, str]:
        client = self._client()
        try:
            return {
                path: client.generate_presigned_url(
                    "get_object", Params={"Bucket": bucket, "Key": path}, ExpiresIn=expires_in
                )
                for path in paths
            }
        except (ClientError, BotoCoreError) as error:
            raise _s3_error("sign", error) from None

    def glossary_url(self, bucket: str, path: str, expires_in: int) -> str:
        return self.sign(bucket, [path], expires_in)[path]

    def upload(self, bucket: str, path: str, data: bytes, content_type: str) -> None:
        client = self._client()
        try:
            client.put_object(Bucket=bucket, Key=path, Body=data, ContentType=content_type, IfNoneMatch="*")
        except (ClientError, BotoCoreError) as error:
            raise _s3_error("upload", error) from None

    def delete(self, bucket: str, paths: list[str]) -> dict[str, str]:
        client = self._client()
        try:
            response = client.delete_objects(Bucket=bucket, Delete={"Objects": [{"Key": path} for path in paths]})
        except (ClientError, BotoCoreError) as error:
            raise _s3_error("delete", error) from None
        deleted = {item.get("Key") for item in response.get("Deleted", [])}
        # 응답에 아예 없는 항목은 지웠는지 모른다. 다시 지워도 안전하므로 일시 실패로 센다.
        failed = {path: DELETE_UNAVAILABLE for path in paths if path not in deleted}
        for item in response.get("Errors", []):
            if item.get("Key") in failed and item.get("Code") not in _S3_TRANSIENT_CODES:
                failed[item["Key"]] = DELETE_REJECTED
        if failed:
            codes = sorted({str(item.get("Code")) for item in response.get("Errors", [])})
            logger.warning("stage=storage s3 delete left=%d codes=%s", len(failed), ",".join(codes) or "-")
        return failed


def _make_s3_client(credentials: dict[str, str | None]) -> Any:
    # boto3.client()는 여러 스레드가 함께 쓰는 기본 세션으로 만들어 안전하지 않다. 전용 세션을 쓴다.
    return boto3.session.Session().client(
        "s3",
        region_name=S3_REGION,
        aws_access_key_id=credentials["AccessKeyId"],
        aws_secret_access_key=credentials["SecretAccessKey"],
        aws_session_token=credentials["SessionToken"],
        config=Config(
            signature_version="s3v4",
            # 정하지 않으면 boto3가 서명 URL에 리전 없는 주소({버킷}.s3.amazonaws.com)를 쓴다(1.43.117에서 확인).
            s3={"addressing_style": "virtual"},
            connect_timeout=_S3_CONNECT_SECONDS,
            read_timeout=_S3_READ_SECONDS,
            # 첫 요청만 보낸다. 업로드 응답을 잃은 뒤 다시 보내면 If-None-Match에 걸려 거짓 실패가 된다.
            retries={"total_max_attempts": 1},
        ),
    )

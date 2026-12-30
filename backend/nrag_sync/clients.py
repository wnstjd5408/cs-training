"""동기화 작업의 바깥 호출: 공개 노트 API(E04·E05), 서울 Titan V2, RDS Data API(MEG-306 ②).

이 PR 안에서만 쓰는 클라이언트다. 검색기(③)의 Titan·Data API 호출과 겹치는 부분은 나중에 합친다(2026-12-09 결정).
오류는 고정 코드만 올린다. 응답 본문·주소·ARN은 오류와 로그에 넣지 않는다.
"""

import json
import re
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import urlsplit

import httpx

from .sync import DIMENSIONS, MODEL_ID, NORMALIZE, REGION, CHUNK_RULE, Existing, SyncError, Wanted, valid_vector

# 공개 읽기 제한은 IP당 분당 120회, 이미지가 있는 노트의 서명 URL 발급은 분당 60회다(app/rate_limit.py).
# 요청 사이를 1.1초 띄워 분당 55회 아래로 둔다.
NOTES_MIN_INTERVAL_SECONDS = 1.1
NOTES_TIMEOUT_SECONDS = 20
MAX_RETRY_AFTER_SECONDS = 60
# 목록이 이보다 길면 설정이나 응답이 잘못된 것으로 본다(2026-11-24 운영 공개 노트 39개). 1,000개를 1.1초 간격으로
# 읽으면 약 18분이라 워크플로 시간 제한(30분) 안이다. 노트가 이만큼 늘면 읽는 방식을 다시 정한다.
MAX_NOTES = 1000
_LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
# Vercel 배포 보호 우회(Protection Bypass for Automation). 헤더 하나로 통과하며 쿠키는 필요 없다.
# https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation
# x-vercel-set-bypass-cookie는 보내지 않는다(브라우저용이고, 쿠키를 심으려고 리다이렉트로 답한다).
BYPASS_HEADER = "x-vercel-protection-bypass"
# AWS 스테이징 nginx의 우회 헤더(MEG-344). 같은 값을 두 헤더로 보내 Vercel과 AWS 어느 쪽이든 통과한다.
# 값은 NRAG_NOTES_API_URL이 가리키는 쪽의 것이어야 한다. 전환할 때 GitHub 비밀값을 바꾼다.
NGINX_BYPASS_HEADER = "x-staging-access"
_BYPASS_TOKEN = re.compile(r"[A-Za-z0-9_-]{16,128}")
# 보호에 막힌 응답의 표시: SSO 논스 쿠키, 또는 vercel.com 로그인으로 보내는 리다이렉트.
_VERCEL_SSO_COOKIE = "_vercel_sso_nonce"

CONNECT_TIMEOUT_SECONDS = 5
BEDROCK_READ_TIMEOUT_SECONDS = 30
# Data API 호출 하나는 45초 안에 끝나야 한다(AWS 문서 "Data API 시간 초과").
DATA_API_READ_TIMEOUT_SECONDS = 50
PAGE_SIZE = 500
MAX_PAGES = 200  # 10만 행. 넘으면 일부만 읽고 맞추지 않게 오류로 끝낸다

SELECT_KEYS = (
    "SELECT note_id, text_hash, chunk_rule, model_id FROM public.nrag_chunk "
    "ORDER BY note_id, text_hash LIMIT :limit OFFSET :offset"
)
# 벡터는 TEXT로 넘기고 SQL에서 vector로 바꾼다(Data API는 vector 형식을 직접 받지 않는다, 설계 1절).
# writer 사용자에게는 UPDATE가 없다. 이미 있는 키는 건드리지 않는다.
INSERT_CHUNK = (
    "INSERT INTO public.nrag_chunk (note_id, chunk_index, revision, text_hash, chunk_rule, model_id, embedding) "
    "VALUES (:note_id, :chunk_index, :revision, :text_hash, :chunk_rule, :model_id, CAST(:embedding AS vector)) "
    "ON CONFLICT (note_id, text_hash) DO NOTHING"
)
# 임베딩 호출 전에 돌리는 무료 확인. 쓰지 않는다. TEXT → vector 변환이 되는지(차원 수), 키 비교 문장이 도는지 본다.
PREFLIGHT = (
    "SELECT vector_dims(CAST(:embedding AS vector)), "
    "(SELECT count(*) FROM public.nrag_chunk WHERE note_id = :note_id AND text_hash = :text_hash)"
)
DELETE_CHUNK = "DELETE FROM public.nrag_chunk WHERE note_id = :note_id AND text_hash = :text_hash"


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def notes_base_url(value: str) -> str:
    """NRAG_NOTES_API_URL(앱 주소, 예: https://host)을 검사해 끝의 /를 뗀 값으로 돌려준다. 경로는 코드가 붙인다."""
    try:
        parts = urlsplit(value.strip())
        _ = parts.port  # 포트가 숫자가 아니면 여기서 ValueError다
    except ValueError:
        raise SyncError("notes_url_invalid") from None
    host = parts.hostname or ""
    if parts.scheme not in ("https", "http") or not host or parts.username or parts.password:
        raise SyncError("notes_url_invalid")
    if parts.scheme == "http" and host not in _LOCAL_HOSTS:
        raise SyncError("notes_url_not_https")
    if parts.path.rstrip("/") or parts.query or parts.fragment:
        raise SyncError("notes_url_has_path")
    return f"{parts.scheme}://{parts.netloc}"


def checked_bypass_token(value: str | None) -> str | None:
    """NRAG_NOTES_BYPASS_TOKEN(선택)을 검사한다. 비어 있으면 None이다. 오류에 값을 넣지 않는다."""
    token = (value or "").strip()
    if not token:
        return None
    if not _BYPASS_TOKEN.fullmatch(token):
        raise SyncError("notes_bypass_token_invalid")
    return token


def _blocked_by_vercel(response: httpx.Response) -> bool:
    if any(_VERCEL_SSO_COOKIE in cookie for cookie in response.headers.get_list("set-cookie")):
        return True
    if 300 <= response.status_code < 400:
        try:
            host = urlsplit(response.headers.get("location", "")).hostname or ""
        except ValueError:
            return False
        return host == "vercel.com" or host.endswith(".vercel.com")
    return False


class NotesApi:
    """로그인 없이 공개 노트를 읽는다(A7). 쿠키·인증 헤더를 보내지 않으므로 API가 공개 노트만 준다."""

    def __init__(
        self,
        base_url: str,
        client: httpx.Client | None = None,
        *,
        bypass_token: str | None = None,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self._base = notes_base_url(base_url)
        # 우회 토큰은 요청마다 붙인다(클라이언트 기본 헤더에 두지 않는다). 주소는 늘 self._base로 시작하고
        # 리다이렉트를 따라가지 않으므로 토큰은 NRAG_NOTES_API_URL의 호스트로만 간다.
        token = checked_bypass_token(bypass_token)
        if token and self._base.startswith("http://"):
            raise SyncError("notes_bypass_token_needs_https")
        self._headers = {BYPASS_HEADER: token, NGINX_BYPASS_HEADER: token} if token else {}
        self.bypass = bool(token)
        # 리다이렉트를 따라가지 않는다. 배포 보호가 로그인 화면으로 보내면 노트가 아닌 응답을 받게 된다.
        self._client = client or httpx.Client(
            timeout=NOTES_TIMEOUT_SECONDS, follow_redirects=False,
            headers={"accept": "application/json", "user-agent": "nrag-sync"},
        )
        self._clock, self._sleep = clock, sleep
        self._last: float | None = None
        self.requests = 0
        self.gone = 0  # 목록에는 있었는데 읽을 때 404인 노트(그 사이 비공개·삭제)

    def _get(self, path: str, stage: str) -> httpx.Response:
        for attempt in (0, 1):
            if self._last is not None:
                wait = NOTES_MIN_INTERVAL_SECONDS - (self._clock() - self._last)
                if wait > 0:
                    self._sleep(wait)
            self._last = self._clock()
            self.requests += 1
            try:
                response = self._client.get(f"{self._base}{path}", headers=self._headers, follow_redirects=False)
            except httpx.HTTPError:
                raise SyncError(f"{stage}_request_failed") from None
            if response.status_code != 429 or attempt:
                return response
            # 속도 제한이면 Retry-After만큼 한 번 기다린다.
            header = response.headers.get("retry-after", "")
            seconds = int(header) if header.isascii() and header.isdigit() else MAX_RETRY_AFTER_SECONDS
            self._sleep(min(seconds, MAX_RETRY_AFTER_SECONDS))
        raise AssertionError("unreachable")

    def _json(self, response: httpx.Response, stage: str) -> dict[str, Any]:
        if response.status_code != 200 and _blocked_by_vercel(response):
            # Vercel 배포 보호에 막혔다. 우회 토큰(NRAG_NOTES_BYPASS_TOKEN)이 없거나 틀렸다.
            raise SyncError(f"{stage}_vercel_protection" + ("_token_rejected" if self.bypass else ""))
        if response.status_code != 200:
            # 401·403·3xx면 배포 보호(Vercel Deployment Protection)나 잘못된 주소일 수 있다.
            raise SyncError(f"{stage}_http_{response.status_code}")
        try:
            data = response.json()
        except ValueError:
            raise SyncError(f"{stage}_not_json") from None
        if not isinstance(data, dict):
            raise SyncError(f"{stage}_invalid_shape")
        return data

    def list_note_ids(self) -> list[int]:
        data = self._json(self._get("/api/notes", "notes_list"), "notes_list")
        notes = data.get("notes")
        if not isinstance(notes, list) or not all(
            isinstance(row, dict) and _is_int(row.get("id")) and row["id"] > 0 for row in notes
        ):
            raise SyncError("notes_list_invalid_shape")
        ids = sorted({row["id"] for row in notes})
        if len(ids) != len(notes):
            raise SyncError("notes_list_duplicate_id")
        # E04는 페이지가 없고 PostgREST 기본 행 상한(1,000)에서 조용히 잘릴 수 있다. 딱 1,000개여도 잘린 것으로 본다.
        if len(ids) >= MAX_NOTES:
            raise SyncError("notes_list_too_long")
        return ids

    def read_note(self, note_id: int) -> dict[str, Any] | None:
        response = self._get(f"/api/notes/{note_id}", "note")
        if response.status_code == 404:
            # 앱이 준 404(오류 봉투의 code가 not_found)만 "그 사이 비공개·삭제"로 본다. 주소가 틀렸거나 앞단이 준
            # 404를 없는 노트로 읽으면 그 노트의 행을 지우게 된다.
            try:
                body = response.json()
                code = body["error"]["code"]
            except (ValueError, KeyError, TypeError):
                code = None
            if code != "not_found":
                raise SyncError("note_http_404")
            self.gone += 1
            return None
        data = self._json(response, "note")
        # 제목이 null이면 빈 제목으로 본다. 빈 제목 노트는 검색기처럼 문단을 만들지 않는다(build_corpus).
        title = "" if data.get("title") is None else data.get("title")
        if not (
            data.get("id") == note_id and _is_int(data.get("revision"))
            and isinstance(title, str) and isinstance(data.get("body_markdown"), str)
        ):
            raise SyncError("note_invalid_shape")
        return {"id": note_id, "revision": data["revision"], "title": title, "body_markdown": data["body_markdown"]}

    def read_public_notes(self) -> list[dict[str, Any]]:
        """E04 목록 → 노트마다 E05. 하나라도 읽지 못하면 SyncError로 끝낸다(일부만 보고 지우지 않게)."""
        notes = []
        for note_id in self.list_note_ids():
            note = self.read_note(note_id)
            if note is not None:
                notes.append(note)
        return notes


def _boto_client(service: str, region: str, *, read_timeout: int, attempts: int, session: Any = None):
    import boto3
    from botocore.config import Config

    return (session or boto3.Session()).client(
        service,
        region_name=region,
        config=Config(connect_timeout=CONNECT_TIMEOUT_SECONDS, read_timeout=read_timeout,
                      retries={"total_max_attempts": attempts, "mode": "standard"}),
    )


class TitanEmbedder:
    """서울 Titan Text Embeddings V2. botocore 재시도를 끈다(호출 수가 승인 상한을 넘지 않게)."""

    def __init__(self, client: Any = None):
        self._client = client or _boto_client(
            "bedrock-runtime", REGION, read_timeout=BEDROCK_READ_TIMEOUT_SECONDS, attempts=1
        )

    def embed(self, text: str) -> tuple[list[float], int]:
        response = self._client.invoke_model(
            modelId=MODEL_ID,
            contentType="application/json",
            accept="application/json",
            body=json.dumps({"inputText": text, "dimensions": DIMENSIONS, "normalize": NORMALIZE}),
        )
        try:
            data = json.loads(response["body"].read())
        except (ValueError, KeyError, TypeError):
            raise SyncError("embed_invalid_response") from None
        if not isinstance(data, dict):
            raise SyncError("embed_invalid_response")
        vector, tokens = data.get("embedding"), data.get("inputTextTokenCount")
        if not valid_vector(vector) or not _is_int(tokens) or tokens < 0:
            raise SyncError("embed_invalid_response")
        return [float(x) for x in vector], tokens


def _long(name: str, value: int) -> dict[str, Any]:
    return {"name": name, "value": {"longValue": value}}


def _string(name: str, value: str) -> dict[str, Any]:
    return {"name": name, "value": {"stringValue": value}}


class DataApi:
    """RDS Data API로 `nrag_chunk`를 읽고 쓴다. DB 사용자는 시크릿이 정한다(동기화는 `nrag_writer_<env>`)."""

    def __init__(self, cluster_arn: str, secret_arn: str, database: str, client: Any = None):
        self._target = {"resourceArn": cluster_arn, "secretArn": secret_arn, "database": database}
        # 모델 호출이 아니라서 스로틀링·일시 오류는 표준 재시도(3회)에 맡긴다. 세 문장 모두 다시 실행해도 결과가 같다.
        self._client = client or _boto_client(
            "rds-data", REGION, read_timeout=DATA_API_READ_TIMEOUT_SECONDS, attempts=3
        )
        self.statements = 0

    def _execute(self, sql: str, parameters: list[dict[str, Any]]) -> dict[str, Any]:
        self.statements += 1
        return self._client.execute_statement(**self._target, sql=sql, parameters=parameters)

    def preflight(self) -> None:
        zero = "[" + ",".join(["0"] * DIMENSIONS) + "]"
        response = self._execute(PREFLIGHT, [
            _string("embedding", zero), _long("note_id", 0), _string("text_hash", "0" * 64),
        ])
        try:
            dims = response["records"][0][0]["longValue"]
        except (KeyError, IndexError, TypeError):
            raise SyncError("db_preflight_invalid") from None
        if dims != DIMENSIONS:
            raise SyncError("db_preflight_invalid")

    def list_existing(self) -> list[Existing]:
        rows: list[Existing] = []
        for page in range(MAX_PAGES):
            response = self._execute(SELECT_KEYS, [_long("limit", PAGE_SIZE), _long("offset", page * PAGE_SIZE)])
            records = response.get("records") or []
            for record in records:
                try:
                    note_id = record[0]["longValue"]
                    # char(64)는 뒤 공백이 붙어 올 수 있어 뗀다.
                    values = [record[index]["stringValue"].strip() for index in (1, 2, 3)]
                except (KeyError, IndexError, TypeError, AttributeError):
                    raise SyncError("db_invalid_row") from None
                if not _is_int(note_id):
                    raise SyncError("db_invalid_row")
                rows.append(Existing(note_id, *values))
            if len(records) < PAGE_SIZE:
                return rows
        raise SyncError("db_too_many_rows")

    def insert(self, item: Wanted, vector_text: str) -> int:
        response = self._execute(INSERT_CHUNK, [
            _long("note_id", item.note_id), _long("chunk_index", item.chunk_index), _long("revision", item.revision),
            _string("text_hash", item.text_hash), _string("chunk_rule", CHUNK_RULE), _string("model_id", MODEL_ID),
            _string("embedding", vector_text),
        ])
        return int(response.get("numberOfRecordsUpdated") or 0)

    def delete(self, note_id: int, text_hash: str) -> int:
        response = self._execute(DELETE_CHUNK, [_long("note_id", note_id), _string("text_hash", text_hash)])
        return int(response.get("numberOfRecordsUpdated") or 0)

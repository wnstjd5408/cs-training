"""Supabase 호출 최소 래퍼. FastAPI만 secret key로 부른다(D-007).

이 파일이 하는 일: profiles·과목·노트·사전 용어 조회와 열람 기록(REST), SQL 함수 호출(RPC), CS Agent 대화·턴 읽기와
쓰기(REST). 이미지 파일은 image_storage.py에 맡기고(Supabase Storage 또는 S3), 여기서는 버킷 이름·경로 검사와 삭제 작업
기록만 한다. 로그인·세션 갱신·로그아웃·세션 토큰 확인·계정 생성과 삭제(Auth)는 auth_provider.py에 맡기고(MEG-357),
여기서는 연결과 공통 오류 처리(_request)만 빌려준다.

DB 요청(_db_request)은 DB_REST_URL·DB_REST_JWT가 있으면 그 PostgREST로, 없으면 Supabase로 간다(MEG-364, config.py).
Auth와 이미지는 이 설정을 따르지 않고 AUTH_PROVIDER와 IMAGE_STORAGE를 따른다.
"""

import logging
import os
import re
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from email.utils import parsedate_to_datetime
from math import ceil
from dataclasses import dataclass
from typing import Any

import httpx

from app.auth_provider import (  # noqa: F401 — 옮기기 전 경로(app.supabase)에서 가져오는 코드가 계속 동작하게 다시 내보낸다
    AccountInputRejected,
    AuthCreationUncertain,
    AuthRateLimited,
    AuthSession,
    EmailExists,
    SessionTokens,
    SupabaseAuthProvider,
)
from app.backend_errors import StorageConfigError, StorageUnavailable, SupabaseConfigError, SupabaseUnavailable
from app.config import IMAGE_STORAGE_S3, DbRestSettings, db_rest_settings, image_storage
from app.image_storage import (
    DELETE_REJECTED,
    DELETE_UNAVAILABLE,
    SIGNED_URL_SECONDS,
    ImageStorage,
    S3ImageStorage,
    SupabaseImageStorage,
)

_TIMEOUT = httpx.Timeout(5.0, connect=3.0)
logger = logging.getLogger("app.supabase")

# E05가 사전 용어를 읽는 한 번의 크기. PostgREST 최대 행(supabase/config.toml max_rows = 1000)과 같아야 한다.
# 직접 띄운 PostgREST(DB_REST_URL)는 db-max-rows를 1000으로 둔다.
# 서버 최대 행이 이보다 작으면 한 쪽이 덜 차서 읽기가 일찍 끝나 용어가 빠진다(MEG-141).
GLOSSARY_PAGE_SIZE = 1000
# 끝나지 않는 반복을 막는 안전장치. 50쪽 = 5만 용어는 이 학습 도구의 사전 규모(수백~수천)보다 10배 이상 큰 값이며,
# 노트를 열 때마다 이만큼 읽으면 응답이 이미 느려지는 규모라 "그 전에 설계를 다시 보라"는 경보 겸 한도다(근거: MEG-141 측정, 5,000개에서 쪽당 약 35ms).
# 넘으면 일부만 돌려주지 않고 오류로 낸다(링크가 조용히 빠지지 않게).
GLOSSARY_MAX_PAGES = 50
# CS Agent 위키 검색(MEG-251)이 사전 본문을 읽는 한 번의 크기와 최대 쪽 수. 본문(최대 200,000자)을 함께 읽으므로 E05보다
# 작게 읽는다. 20쪽 = 2,000항목은 지금 사전 규모(수십 건)보다 훨씬 크다. 넘으면 일부만 돌려주지 않고 오류로 낸다.
# 제안값이며, 턴마다 전부 읽는 방식은 검색 평가(T4d) 뒤 다시 본다(설계 3.5·4.2).
WIKI_PAGE_SIZE = 100
WIKI_MAX_PAGES = 20

# 재시도하면 풀릴 수 있는 응답. 그 밖의 4xx는 키·권한·주소 설정 오류로 본다.
_TRANSIENT_STATUSES = frozenset({408, 425, 429})

# 버킷 이름은 주소 경로에 그대로 들어간다. 영문·숫자·`.`·`_`·`-`만 받고 `.`·`..`는 막는다.
_BUCKET_SHAPE = re.compile(r"(?!\.{1,2}$)[A-Za-z0-9._-]+")


@dataclass(frozen=True)
class Profile:
    role: str
    is_active: bool
    display_name: str | None = None


def _error_field(response: httpx.Response, key: str) -> str | None:
    """오류 본문(JSON 객체)의 문자열 필드 하나. 본문이 JSON 객체가 아니거나 값이 문자열이 아니면 None이다."""
    try:
        value = response.json().get(key)
    except (ValueError, AttributeError):
        return None
    return value if isinstance(value, str) else None


def _retry_after_seconds(retry_after: str | None) -> int:
    """Auth 429 응답의 Retry-After 헤더를 초로 바꾼다."""
    # 초 형식과 HTTP-date 모두 허용한다. 누락·비정상 값은 60초 안내로 대체한다.
    seconds = 60
    if retry_after:
        try:
            seconds = int(retry_after)
        except ValueError:
            try:
                deadline = parsedate_to_datetime(retry_after)
                seconds = ceil((deadline - datetime.now(timezone.utc)).total_seconds())
            except (ValueError, TypeError, OverflowError):
                pass
    return max(1, min(seconds, 2147483647))


# 문항 하나를 화면에 내는 데 필요한 것 전부(E11·E12·E14·E42). 설명을 보기 전에는 quiz.item_view가 정답·해설을 가려낸다.
_QUIZ_ITEM_SELECT = (
    "id,term_id,difficulty,question,answer,explanation,usage_note,pitfall_note,"
    "terms(id,label,glossary_entries(term_id)),quiz_answers(user_answer,answered_at),"
    "quiz_followups(seq,question,user_answer),quiz_item_progress(revealed_at,rating,next_review_on)"
)


class SupabaseClient:
    def __init__(
        self,
        url: str,
        secret_key: str,
        http: httpx.Client | None = None,
        note_image_bucket: str | None = None,
        glossary_image_bucket: str | None = None,
        images: ImageStorage | None = None,
        db: DbRestSettings | None = None,
    ):
        self._url = url.rstrip("/")
        self._secret_key = secret_key
        # db가 없으면 DB도 Supabase다. 직접 띄운 PostgREST에는 /rest/v1 경로가 없다(MEG-364).
        self._db = db
        self._db_url = f"{self._url}/rest/v1" if db is None else db.url
        self._http = http or httpx.Client(timeout=_TIMEOUT)
        self._note_image_bucket = note_image_bucket
        self._glossary_image_bucket = glossary_image_bucket
        self._images = images or SupabaseImageStorage(self._url, self._request, self._headers)
        self._auth = SupabaseAuthProvider(self._request, self._headers)

    @classmethod
    def from_env(cls) -> "SupabaseClient":
        url = os.environ.get("SUPABASE_URL")
        key = os.environ.get("SUPABASE_SECRET_KEY")
        if not url or not key:
            raise SupabaseConfigError("SUPABASE_URL or SUPABASE_SECRET_KEY is not set")
        # 이미지 버킷은 이미지가 있는 노트·용어를 읽을 때만 필요하다. 비어 있어도 앱은 뜨고 그때 500이 된다
        # (노트 2026-10-30 결정, 사전은 같은 방식).
        return cls(
            url,
            key,
            note_image_bucket=os.environ.get("NOTE_IMAGE_BUCKET", "").strip() or None,
            glossary_image_bucket=os.environ.get("GLOSSARY_IMAGE_BUCKET", "").strip() or None,
            images=S3ImageStorage() if image_storage() == IMAGE_STORAGE_S3 else None,
            db=db_rest_settings(),
        )

    def _headers(self, bearer: str | None = None) -> dict[str, str]:
        """Supabase(Auth·이미지)로 보내는 헤더. DB 요청에는 _db_headers를 쓴다."""
        return {"apikey": self._secret_key, "Authorization": f"Bearer {bearer or self._secret_key}"}

    def _db_headers(self) -> dict[str, str]:
        """DB 요청의 헤더. DB 주소를 따로 정했으면 그쪽 JWT만 보내고 Supabase 키는 보내지 않는다."""
        if self._db is None:
            return self._headers()
        return {"Authorization": f"Bearer {self._db.jwt}"}

    def _request(self, method: str, path: str, *, preserve_rate_limit: bool = False, **kwargs: Any) -> httpx.Response:
        """Supabase(Auth·이미지) 요청. path는 SUPABASE_URL 뒤에 붙는다."""
        return self._send(method, f"{self._url}{path}", preserve_rate_limit=preserve_rate_limit, **kwargs)

    def _db_request(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        """DB(PostgREST) 요청. path는 `/표` 또는 `/rpc/함수`다."""
        return self._send(method, f"{self._db_url}{path}", **kwargs)

    def _send(self, method: str, url: str, *, preserve_rate_limit: bool = False, **kwargs: Any) -> httpx.Response:
        try:
            response = self._http.request(method, url, **kwargs)
        except httpx.HTTPError as exc:
            raise SupabaseUnavailable(type(exc).__name__) from None
        if preserve_rate_limit and response.status_code == 429:
            raise AuthRateLimited(_retry_after_seconds(response.headers.get("Retry-After")))
        if response.status_code >= 500 or response.status_code in _TRANSIENT_STATUSES:
            raise SupabaseUnavailable(f"status {response.status_code}")
        return response

    @property
    def auth(self) -> SupabaseAuthProvider:
        """이 클라이언트의 연결과 secret key로 Supabase Auth를 부르는 인증 공급자(auth_provider.py)."""
        return self._auth

    # 아래 Auth 메서드는 옮기기 전 이름을 남긴 것이다. 앱은 인증 공급자(app.auth.get_auth_provider)로 부르고,
    # 이 이름은 시험과 로컬 점검 도구만 쓴다. Supabase Auth 구현을 지울 때 함께 지운다.
    def get_auth_user_id(self, access_token: str) -> str | None:
        return self._auth.get_auth_user_id(access_token)

    def sign_in_with_password(
        self, email: str, password: str, forwarded_for: str | None = None
    ) -> AuthSession | None:
        return self._auth.sign_in_with_password(email, password, forwarded_for)

    def refresh_session(self, refresh_token: str, forwarded_for: str | None = None) -> AuthSession | None:
        return self._auth.refresh_session(refresh_token, forwarded_for)

    def sign_out(self, access_token: str) -> bool:
        """이 세션 하나(scope=local)를 끊는다. 이미 끊겼거나 토큰이 무효면 False다."""
        return self._auth.revoke_session(SessionTokens(access_token=access_token, refresh_token=None))

    def create_auth_user(self, email: str, password: str) -> str:
        return self._auth.create_auth_user(email, password)

    def delete_auth_user(self, user_id: str) -> None:
        self._auth.delete_auth_user(user_id)

    def _select(self, table: str, params: dict[str, str]) -> list[dict[str, Any]]:
        response = self._db_request("GET", f"/{table}", params=params, headers=self._db_headers())
        if response.status_code != 200:
            # 키·권한 설정 오류(RLS·GRANT)는 응답에 원인을 담지 않고 500으로 낸다.
            raise SupabaseConfigError(f"{table} select status {response.status_code}")
        return response.json()

    def create_member_profile(self, user_id: str, display_name: str) -> None:
        response = self._db_request(
            "POST", "/profiles",
            headers={**self._db_headers(), "Prefer": "return=minimal"},
            json={"user_id": str(uuid.UUID(user_id)), "role": "member",
                  "is_active": True, "display_name": display_name},
        )
        if response.status_code != 201:
            raise SupabaseConfigError(f"profiles insert status {response.status_code}")

    def get_profile(self, user_id: str) -> Profile | None:
        """profiles 행이 없으면 None이다. user_id는 UUID 형식으로 검증한 값만 받는다."""
        user_id = str(uuid.UUID(user_id))
        rows = self._select(
            "profiles", {"user_id": f"eq.{user_id}", "select": "role,is_active,display_name", "limit": "1"}
        )
        if not rows:
            return None
        row = rows[0]
        return Profile(role=row["role"], is_active=bool(row["is_active"]), display_name=row.get("display_name"))

    def list_subjects(self) -> list[dict[str, Any]]:
        """과목 전체(id, name)를 id 오름차순으로 준다."""
        return self._select("subjects", {"select": "id,name", "order": "id.asc"})

    def list_notes(self, include_unpublished: bool) -> list[dict[str, Any]]:
        """노트 목록 열과 연결된 과목 id(note_subjects)를 E04 정렬로 준다.

        include_unpublished가 False면 공개 노트만 DB에서 거르고 운영자 열(is_published·revision·needs_review)도
        읽지 않는다. 쪽 나누기가 없어 API 최대 행(config.toml max_rows = 1000)을 넘으면 조용히 잘린다(1.5).
        """
        columns = "id,title,studied_on,parent_note_id,note_subjects(subject_id)"
        params = {"order": "studied_on.desc.nullslast,id.desc"}
        if include_unpublished:
            columns += ",is_published,revision,needs_review"
        else:
            params["is_published"] = "eq.true"
        return self._select("notes", {"select": columns, **params})

    def get_note(self, note_id: int, include_unpublished: bool, user_id: str | None = None) -> dict[str, Any] | None:
        """E05 노트 한 개와 연결된 과목·출처·이미지 행. 없거나 볼 수 없으면 None이다.

        include_unpublished가 False면 공개 노트만 DB에서 거른다. 비공개 열(memo 등)은 읽지 않는다.
        True면 공개 여부를 가릴 수 있게 is_published도 읽는다.
        user_id를 주면 그 사용자의 즐겨찾기 행만 note_favorites 배열로 함께 읽는다(빈 배열이면 저장하지 않음).
        """
        select = (
            "id,revision,title,studied_on,body_markdown,"
            "note_subjects(subjects(id,name)),note_sources(id,url,label),"
            "note_images(notion_block_id,storage_path,alt)"
        )
        params = {"id": f"eq.{int(note_id)}", "limit": "1"}
        if include_unpublished:
            select += ",is_published"
        else:
            params["is_published"] = "eq.true"
        if user_id is not None:
            select += ",note_favorites(note_id)"
            params["note_favorites.user_id"] = f"eq.{uuid.UUID(user_id)}"
        rows = self._select("notes", {**params, "select": select})
        return rows[0] if rows else None

    def get_admin_note(self, note_id: int) -> dict[str, Any] | None:
        """E15 전용 허용 열. 가져오기 식별자·시각은 읽지 않는다."""
        rows = self._select("notes", {
            "id": f"eq.{int(note_id)}", "limit": "1",
            "select": "id,revision,title,body_markdown,studied_on,study_minutes,importance,understanding,"
                      "needs_review,memo,is_published,parent_note_id,created_at,updated_at,"
                      "note_subjects(subjects(id,name)),note_sources(id,url,label),"
                      "note_images(notion_block_id,storage_path,alt)",
        })
        return rows[0] if rows else None

    def create_note(
        self, fields: dict[str, Any], *, owner_id: str, draft_id: str | None, any_draft: bool
    ) -> dict[str, Any]:
        """E16: 노트를 만들고 본문에 있는 올린 이미지를 한 트랜잭션에서 연결한다(MEG-437).

        draft_id가 있으면 그 초안의 이미지만, any_draft면 owner_id가 올린 이미지를 초안과 상관없이 연결한다.
        둘 다 아니면 연결하지 않는다. 이미 노트가 된 초안이면 만들지 않고 status already_saved로 그 노트를 준다.
        """
        result = self.rpc("note_create_with_images", {
            "p_fields": fields, "p_owner_id": str(uuid.UUID(owner_id)), "p_draft_id": draft_id, "p_any_draft": any_draft,
        })
        if not isinstance(result, dict) or result.get("status") not in ("ok", "already_saved"):
            raise SupabaseConfigError("unexpected note_create_with_images result")
        return result

    def update_note(
        self, note_id: int, fields: dict[str, Any], expected_revision: int | None,
        *, owner_id: str, draft_id: str | None, any_draft: bool,
    ) -> dict[str, Any]:
        """E17: 고치기에 성공했을 때만 이미지를 연결한다. draft_id와 any_draft의 뜻은 create_note와 같다."""
        result = self.rpc("note_update_with_images", {
            "p_note_id": int(note_id), "p_fields": fields, "p_expected_revision": expected_revision,
            "p_owner_id": str(uuid.UUID(owner_id)), "p_draft_id": draft_id, "p_any_draft": any_draft,
        })
        if not isinstance(result, dict) or result.get("status") not in ("ok", "not_found", "stale_revision"):
            raise SupabaseConfigError("unexpected note_update_with_images result")
        return result

    def _note_bucket(self) -> str:
        bucket = self._note_image_bucket
        if not bucket or not _BUCKET_SHAPE.fullmatch(bucket):
            raise SupabaseConfigError("NOTE_IMAGE_BUCKET is not set or invalid")
        return bucket

    def delete_note(self, note_id: int) -> dict[str, Any]:
        # 커밋 전에 설정을 확인한다. 삭제 작업이 잘못된 버킷으로 기록돼서는 안 된다.
        result = self.rpc("note_delete", {"p_note_id": int(note_id), "p_bucket": self._note_bucket()})
        if not isinstance(result, dict) or result.get("status") not in ("ok", "not_found"):
            raise SupabaseConfigError("unexpected note_delete result")
        return result

    def retry_note_image_deletions(self) -> None:
        """커밋 뒤 오래된 pending부터 최대 100개. 5회 실패하면 failed로 남겨 SQL 점검 대상으로 둔다.

        노트 버킷만 처리한다. 사전 업로드 보상 작업을 건드리면 진행 중인 업로드를 지울 수 있다.
        한 배치의 Storage 요청이 실패하면 그 배치의 각 작업에 실패 1회를 기록한다. 일부만 지워졌으면(S3) 지운 작업은
        성공으로, 나머지는 분류별로 실패 1회를 기록하고 예외를 낸다.
        한도 5회는 기술 검토 4절의 초기 제안값이며 SQL 함수가 집행한다.
        """
        bucket = self._note_bucket()
        jobs = self._select("storage_delete_jobs", {
            "bucket": f"eq.{bucket}", "status": "eq.pending", "select": "id,object_path",
            "order": "id.asc", "limit": "100",
        })
        if not jobs:
            return
        paths = sorted({job["object_path"] for job in jobs})
        error: SupabaseUnavailable | SupabaseConfigError | None = None
        try:
            failed = self._images.delete(bucket, paths)
        except (SupabaseUnavailable, SupabaseConfigError) as exc:
            # 외부 응답·예외 원문에는 경로·비밀값이 있을 수 있어 고정 분류만 저장한다.
            kind = DELETE_UNAVAILABLE if isinstance(exc, SupabaseUnavailable) else DELETE_REJECTED
            failed, error = dict.fromkeys(paths, kind), exc
        # 성공 기록의 DB 오류를 Storage 실패로 세지 않는다. 다음 요청에서 멱등 삭제를 재시도한다.
        for kind in (None, DELETE_UNAVAILABLE, DELETE_REJECTED):
            job_ids = [int(job["id"]) for job in jobs if failed.get(job["object_path"]) == kind]
            if job_ids:
                self.rpc("note_image_delete_result", {"p_job_ids": job_ids, "p_bucket": bucket, "p_error_kind": kind})
        if error is not None:
            raise error
        self._raise_if_not_deleted(failed)

    @staticmethod
    def _raise_if_not_deleted(failed: dict[str, str]) -> None:
        """일부를 지우지 못했으면 예외를 낸다. 경로 대신 개수만 담는다."""
        if not failed:
            return
        if DELETE_REJECTED in failed.values():
            raise StorageConfigError(f"storage delete left {len(failed)} objects")
        raise StorageUnavailable(f"storage delete left {len(failed)} objects")

    def list_glossary_terms(self) -> list[dict[str, Any]]:
        """사전 용어(glossary_entries 행이 있는 terms, S8)의 id·key·label을 id 오름차순으로 전부 준다.

        id 기준 키셋 페이지네이션이다: 쪽마다 `id=gt.<앞 쪽의 마지막 id>`와 `limit`을 주고, 한 쪽이 덜 차면 끝이다.
        (offset 방식은 쪽 사이에 행이 바뀌면 건너뛰거나 겹친다. 정렬 키가 고유한 id라 키셋은 누락·중복이 없다.)
        쪽은 GLOSSARY_MAX_PAGES까지 읽는다. 상한만큼 꽉 찬 쪽을 읽은 뒤에는 한 건만 더 읽어 남은 용어가 있는지 확인한다.
        남은 용어가 없으면(정확히 상한에서 끝남) 정상이고, 남아 있으면 **일부만 돌려주지 않고** 오류 로그를 남기며
        SupabaseConfigError로 낸다(500). 일부 용어가 조용히 빠진 채 노트가 열리는 것보다 눈에 띄는 오류가 낫다.
        """
        select = "id,key,label,glossary_entries!inner(term_id)"
        rows: list[dict[str, Any]] = []
        for _ in range(GLOSSARY_MAX_PAGES):
            params = {"select": select, "order": "id.asc", "limit": str(GLOSSARY_PAGE_SIZE)}
            if rows:
                params["id"] = f"gt.{rows[-1]['id']}"
            page = self._select("terms", params)
            rows.extend(page)
            if len(page) < GLOSSARY_PAGE_SIZE:
                return rows
        # 상한만큼 꽉 찬 쪽을 읽었다. 뒤에 용어가 더 있는지 한 건만 확인한다.
        probe = self._select("terms", {"select": select, "order": "id.asc", "limit": "1", "id": f"gt.{rows[-1]['id']}"})
        if not probe:
            return rows
        logger.error("stage=db glossary_terms=%d read %d pages and more terms remain; refusing a partial list", len(rows), GLOSSARY_MAX_PAGES)
        raise SupabaseConfigError(f"glossary terms exceed {GLOSSARY_MAX_PAGES * GLOSSARY_PAGE_SIZE}")

    def get_glossary_entry(self, term_id: int, user_id: str | None = None) -> dict[str, Any] | None:
        """E06 사전 용어 하나: terms 열, 사전 설명, 이미지 행(id 오름차순). 사전 용어가 아니면 None이다.

        glossary_entries가 없는 용어(AI로만 설명된 용어 포함)는 !inner 내장이 행을 거른다(S8).
        glossary_entries는 term_id가 기본 키라 내장 결과가 배열이 아니라 객체 하나다(2026-11-02 로컬 확인).
        user_id를 주면 그 사용자의 즐겨찾기 행만 favorites 배열로 함께 읽는다(빈 배열이면 즐겨찾기 아님).
        한 번의 요청으로 끝내 로그인 사용자의 바텀시트 열기가 DB 왕복을 두 번 하지 않게 한다.
        """
        select = "id,key,label,glossary_entries!inner(body_markdown),glossary_images(id,storage_path,alt)"
        params = {"id": f"eq.{int(term_id)}", "glossary_images.order": "id.asc", "limit": "1"}
        if user_id is not None:
            select += ",favorites(term_id)"
            params["favorites.user_id"] = f"eq.{uuid.UUID(user_id)}"
        rows = self._select("terms", {**params, "select": select})
        return rows[0] if rows else None

    def record_term_view(self, user_id: str, term_id: int, study_date: str) -> bool:
        """term_views에 (사용자, 용어, KST 날짜) 한 건을 넣는다. 이미 있으면 그대로 둔다(기본 키 충돌 무시).

        넣었거나 이미 있었으면 True, 용어가 없어 외래 키(term_views_term_id_fkey)에 걸렸으면 False다.
        사용자 쪽 외래 키(profiles 행이 그 사이 지워짐) 같은 다른 거절은 설정 오류(500)로 낸다.
        """
        user_id = str(uuid.UUID(user_id))
        response = self._db_request(
            "POST",
            "/term_views",
            json={"user_id": user_id, "term_id": int(term_id), "study_date": study_date},
            headers={**self._db_headers(), "Prefer": "resolution=ignore-duplicates,return=minimal"},
        )
        if response.status_code in (200, 201, 204):
            return True
        # 제약 이름은 v05 마이그레이션이 만든 기본 이름이다. 마이그레이션에서 이 외래 키 이름을 바꾸면
        # 없는 용어가 404가 아니라 500이 되므로 여기와 시험(TERM_FK)을 함께 고친다.
        if (
            response.status_code == 409
            and _error_field(response, "code") == "23503"
            and "term_views_term_id_fkey" in (_error_field(response, "message") or "")
        ):
            return False
        raise SupabaseConfigError(f"term_views insert status {response.status_code}")

    def favorite_term(self, user_id: str, term_id: int, study_date: str) -> bool:
        """E08 favorited: true. favorite_events(그날 한 건)와 favorites 한 건을 넣는다. 둘 다 기본 키 충돌은 무시한다.

        favorite_events를 먼저 넣는다. 중간에 실패해도 남는 것은 "즐겨찾기가 아닌데 그날 퀴즈 후보에 남는 용어"뿐이라
        해제해도 후보에 남는 규칙(D-043)과 어긋나지 않는다. 반대 순서면 "즐겨찾기인데 후보에 없는 용어"가 생긴다.
        둘 다 충돌을 무시하므로 같은 요청을 다시 보내면 이어서 끝난다.

        넣었거나 이미 있었으면 True, 용어가 없어 외래 키에 걸렸으면 False다. 사용자 쪽 외래 키(profiles 행이 그 사이
        지워짐) 같은 다른 거절은 설정 오류(500)로 낸다. 제약 이름은 v05 마이그레이션의 기본 이름이다. 바꾸면 없는 용어가
        404가 아니라 500이 되므로 여기와 시험을 함께 고친다.
        """
        user_id = str(uuid.UUID(user_id))
        steps = (
            ("favorite_events", {"user_id": user_id, "term_id": int(term_id), "study_date": study_date},
             "favorite_events_term_id_fkey"),
            ("favorites", {"user_id": user_id, "term_id": int(term_id)}, "favorites_term_id_fkey"),
        )
        for table, payload, term_fk in steps:
            response = self._db_request(
                "POST",
                f"/{table}",
                json=payload,
                headers={**self._db_headers(), "Prefer": "resolution=ignore-duplicates,return=minimal"},
            )
            if response.status_code in (200, 201, 204):
                continue
            if (
                response.status_code == 409
                and _error_field(response, "code") == "23503"
                and term_fk in (_error_field(response, "message") or "")
            ):
                return False
            raise SupabaseConfigError(f"{table} insert status {response.status_code}")
        return True

    def list_favorites(self, user_id: str) -> list[dict[str, Any]]:
        """E33: 그 사용자의 즐겨찾기를 최근에 추가한 순서로 읽는다. 행은 {created_at, terms: {id, label, ...}}이다.

        사전 설명이 없는 용어는 뺀다. !inner를 두 단계 모두에 붙여야 한다(안쪽에만 붙이면 그 행이 terms: null로 남는다).
        PostgREST 최대 행(1,000)에 닿으면 뒤가 조용히 잘렸을 수 있어 오류 로그를 남긴다. 사용자 id는 남기지 않는다.
        """
        rows = self._select("favorites", {
            "user_id": f"eq.{uuid.UUID(user_id)}",
            "select": "created_at,terms!inner(id,label,glossary_entries!inner(term_id))",
            "order": "created_at.desc,term_id.desc",
        })
        if len(rows) >= GLOSSARY_PAGE_SIZE:
            logger.error("stage=db favorites=%d reached the row limit; the list may be cut", len(rows))
        return rows

    def unfavorite_term(self, user_id: str, term_id: int) -> bool:
        """E08 favorited: false. favorites에서 그 사용자의 그 용어 행만 지운다. favorite_events는 지우지 않는다.

        용어가 있으면 True다(즐겨찾기가 아니었어도 같다). 없으면 False다. 지운 행이 없을 때만 terms를 읽어 "즐겨찾기가
        아니었던 용어"와 "없는 용어"를 가른다.
        """
        user_id = str(uuid.UUID(user_id))
        response = self._db_request(
            "DELETE",
            "/favorites",
            params={"user_id": f"eq.{user_id}", "term_id": f"eq.{int(term_id)}", "select": "term_id"},
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"favorites delete status {response.status_code}")
        if response.json():
            return True
        return bool(self._select("terms", {"id": f"eq.{int(term_id)}", "select": "id", "limit": "1"}))

    def list_note_favorites(self, user_id: str) -> list[dict[str, Any]]:
        """E35: 그 사용자가 저장한 공개 노트를 최근에 저장한 순서로 읽는다. 행은 {created_at, notes: {id, title, note_subjects}}이다.

        비공개 노트는 !inner와 is_published 필터로 DB에서 뺀다. 행 수가 PostgREST 최대 행에 닿으면 E33처럼 오류 로그를 남긴다.
        """
        rows = self._select("note_favorites", {
            "user_id": f"eq.{uuid.UUID(user_id)}",
            "notes.is_published": "eq.true",
            "select": "created_at,notes!inner(id,title,note_subjects(subjects(id,name)))",
            "order": "created_at.desc,note_id.desc",
        })
        if len(rows) >= GLOSSARY_PAGE_SIZE:
            logger.error("stage=db note_favorites=%d reached the row limit; the list may be cut", len(rows))
        return rows

    def favorite_note(self, user_id: str, note_id: int) -> bool:
        """E36 favorited: true. 공개 노트면 note_favorites 한 건을 넣는다. 이미 있으면 처음 저장한 시각을 그대로 둔다.

        저장됐으면 True, 비공개이거나 없는 노트면 False다. 공개 여부를 확인한 뒤 노트가 지워져 외래 키에 걸려도 False다.
        사용자 쪽 외래 키 같은 다른 거절은 설정 오류(500)로 낸다. 제약 이름은 마이그레이션의 기본 이름이다.
        """
        user_id = str(uuid.UUID(user_id))
        note_id = int(note_id)
        if not self._select("notes", {"id": f"eq.{note_id}", "is_published": "eq.true", "select": "id", "limit": "1"}):
            return False
        response = self._db_request(
            "POST",
            "/note_favorites",
            json={"user_id": user_id, "note_id": note_id},
            headers={**self._db_headers(), "Prefer": "resolution=ignore-duplicates,return=minimal"},
        )
        if response.status_code in (200, 201, 204):
            return True
        if (
            response.status_code == 409
            and _error_field(response, "code") == "23503"
            and "note_favorites_note_id_fkey" in (_error_field(response, "message") or "")
        ):
            return False
        raise SupabaseConfigError(f"note_favorites insert status {response.status_code}")

    def unfavorite_note(self, user_id: str, note_id: int) -> None:
        """E36 favorited: false. 그 사용자의 그 노트 행만 지운다. 지울 행이 없어도 성공이고, 노트가 있는지는 확인하지 않는다."""
        response = self._db_request(
            "DELETE",
            "/note_favorites",
            params={"user_id": f"eq.{uuid.UUID(user_id)}", "note_id": f"eq.{int(note_id)}"},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"note_favorites delete status {response.status_code}")

    def list_recent_notes(self, user_id: str) -> list[dict[str, Any]]:
        """E37: 그 사용자가 본 공개 노트를 최근에 본 순서로 읽는다. 행은 {notes: {id, title}}이다.

        비공개 노트는 기록을 둔 채 목록에서만 뺀다. 보관하는 기록이 20개 이하라 나눠 읽지 않는다.
        """
        return self._select("note_views", {
            "user_id": f"eq.{uuid.UUID(user_id)}",
            "notes.is_published": "eq.true",
            "select": "notes!inner(id,title)",
            "order": "viewed_at.desc,note_id.desc",
        })

    def record_note_view(self, user_id: str, note_id: int, keep: int) -> bool:
        """E38: 본 시각을 지금으로 남기고 최근 keep개만 둔다. 공개 노트가 아니면(비공개·삭제·없음) 기록하지 않고 False다."""
        payload = {"p_user_id": str(uuid.UUID(user_id)), "p_note_id": int(note_id), "p_keep": int(keep)}
        recorded = self.rpc("note_view_record", payload)
        if not isinstance(recorded, bool):
            raise SupabaseConfigError("rpc note_view_record returned an unexpected value")
        return recorded

    def delete_note_view(self, user_id: str, note_id: int) -> None:
        """E39: 그 사용자의 그 노트 기록만 지운다. 기록이 없어도 오류가 아니다."""
        response = self._db_request(
            "DELETE",
            "/note_views",
            params={"user_id": f"eq.{uuid.UUID(user_id)}", "note_id": f"eq.{int(note_id)}"},
            headers=self._db_headers(),
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"note_views delete status {response.status_code}")

    def report_target_exists(self, target_type: str, target_id: int, user_id: str) -> bool:
        """E10: 신고할 수 있는 대상인지. 그 사용자가 신고할 수 있는 것만 True다(없는 것과 볼 수 없는 것을 구분하지 않는다).

        ai_explanation은 지금 유효한(invalidated_at이 null) 공유 설명이다. term_id가 없는 설명은 이미 무효화된 것이다.
        quiz_item은 그 사용자 자신의 퀴즈 세트의 문항이다. 남의 문항은 없는 문항과 같다.
        """
        user_id = str(uuid.UUID(user_id))
        if target_type == "ai_explanation":
            rows = self._select(
                "ai_explanations",
                {"id": f"eq.{int(target_id)}", "invalidated_at": "is.null", "select": "id", "limit": "1"},
            )
        elif target_type == "quiz_item":
            rows = self._select(
                "quiz_items",
                {
                    "id": f"eq.{int(target_id)}",
                    "quiz_sets.user_id": f"eq.{user_id}",
                    "select": "id,quiz_sets!inner(user_id)",
                    "limit": "1",
                },
            )
        else:
            raise ValueError(f"unknown report target type: {target_type}")
        return bool(rows)

    def create_report(
        self, user_id: str, target_type: str, target_id: int, body: str
    ) -> tuple[dict[str, Any], bool] | None:
        """E10: 신고를 한 건 넣는다. (행, 새로 만들었는지)를 돌려준다. 대상이 그 사이 지워졌으면 None이다.

        같은 사용자·같은 대상의 열린 신고가 이미 있으면 부분 유일 인덱스(reports_open_*_idx)가 막는다. 이때 새 행 없이
        기존 열린 신고를 읽어 (행, False)로 돌려준다. 막 처리돼 열린 신고가 사라진 경합이면 한 번 더 넣어 본다.
        제약 이름은 v05·v06 마이그레이션의 이름이다. 바꾸면 이 판정이 틀어지므로 여기와 시험을 함께 고친다.
        """
        user_id = str(uuid.UUID(user_id))
        column = "ai_explanation_id" if target_type == "ai_explanation" else "quiz_item_id"
        payload = {"user_id": user_id, column: int(target_id), "body": body}
        for _ in range(2):
            response = self._db_request(
                "POST",
                "/reports",
                params={"select": "id,status"},
                json=payload,
                headers={**self._db_headers(), "Prefer": "return=representation"},
            )
            if response.status_code == 201:
                return response.json()[0], True
            code, message = _error_field(response, "code"), _error_field(response, "message") or ""
            if response.status_code == 409 and code == "23503" and f"reports_{column}_fkey" in message:
                return None
            if response.status_code == 409 and code == "23505" and "reports_open_" in message:
                rows = self._select(
                    "reports",
                    {"user_id": f"eq.{user_id}", column: f"eq.{int(target_id)}", "status": "eq.open",
                     "select": "id,status", "limit": "1"},
                )
                if rows:
                    return rows[0], False
                continue
            raise SupabaseConfigError(f"reports insert status {response.status_code}")
        # 두 번 연달아 같은 경합이면 사용자 입력이나 설정 문제가 아니다. 다시 보내 볼 수 있게 503으로 낸다.
        raise SupabaseUnavailable("reports insert kept conflicting without an open report")

    def list_admin_reports(self, status: str, limit: int, before_id: int | None) -> list[dict[str, Any]]:
        """E25: status가 같은 신고를 id 내림차순으로 limit개까지 준다. 신고자(user_id)는 읽지도 내지도 않는다(1.9).

        before_id를 주면 그보다 작은 id만 준다(cursor = 앞 쪽의 마지막 id, API spec 1.5). 대상(AI 설명·퀴즈 문항)은
        한 번의 요청으로 함께 읽어 target 요약(종류별 열)으로 바꾼다. 대상 행이 없으면(외래 키가 막는 일이라 생기지 않아야
        한다) 목록을 조용히 줄이지 않고 설정·무결성 오류로 낸다.
        """
        if status not in ("open", "resolved"):
            raise ValueError(f"unknown report status: {status}")
        params = {
            "status": f"eq.{status}",
            "select": "id,status,body,ai_explanation_id,quiz_item_id,"
            "ai_explanations(term_key_snapshot,body),quiz_items(question,answer)",
            "order": "id.desc",
            "limit": str(int(limit)),
        }
        if before_id is not None:
            params["id"] = f"lt.{int(before_id)}"
        reports = []
        for row in self._select("reports", params):
            if row["ai_explanation_id"] is not None:
                explanation = row.get("ai_explanations")
                if not explanation:
                    raise SupabaseConfigError("report without its ai explanation")
                target = {
                    "type": "ai_explanation",
                    "id": row["ai_explanation_id"],
                    "term_key_snapshot": explanation["term_key_snapshot"],
                    "body": explanation["body"],
                }
            else:
                item = row.get("quiz_items")
                if not item:
                    raise SupabaseConfigError("report without its quiz item")
                target = {"type": "quiz_item", "id": row["quiz_item_id"], "question": item["question"], "answer": item["answer"]}
            reports.append({"id": row["id"], "status": row["status"], "body": row["body"], "target": target})
        return reports

    def get_admin_report(self, report_id: int) -> dict[str, Any] | None:
        """E26: 신고의 status와 AI 설명 대상 id만 읽는다. 없으면 None이다(AI 설명이 대상이 아니면 ai_explanation_id는 None)."""
        rows = self._select(
            "reports", {"id": f"eq.{int(report_id)}", "select": "id,status,ai_explanation_id", "limit": "1"}
        )
        return rows[0] if rows else None

    def invalidate_ai_explanation(self, explanation_id: int) -> int:
        """E26: AI 설명 하나를 무효화한다(invalidated_at 채움). 이미 무효화됐으면 0을 돌려준다. 행은 지우지 않는다.

        기존 SQL 함수(ai_invalidate_explanations, 마이그레이션 20261102120000)를 설명 id 하나로 부른다.
        """
        result = self.rpc(
            "ai_invalidate_explanations",
            {"p_note_id": None, "p_term_id": None, "p_explanation_id": int(explanation_id)},
        )
        return int(result or 0)

    def mark_report_resolved(self, report_id: int, resolved_at: str) -> bool:
        """E26: 열린 신고를 처리됨으로 바꾸고 처리 시각을 채운다. 바꾼 행이 있으면 True다.

        status가 open인 행만 조건에 건다. 이미 처리된 신고의 처리 시각을 덮어쓰지 않고, 그때는 False를 돌려준다.
        """
        response = self._db_request(
            "PATCH",
            "/reports",
            params={"id": f"eq.{int(report_id)}", "status": "eq.open", "select": "id"},
            json={"status": "resolved", "resolved_at": resolved_at},
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"reports update status {response.status_code}")
        return bool(response.json())

    def get_note_for_explain(self, note_id: int, include_unpublished: bool) -> dict[str, Any] | None:
        """E09가 읽는 노트의 열(id, revision, is_published, body_markdown). 없거나 볼 수 없으면 None이다.

        include_unpublished가 False면 공개 노트만 DB에서 거른다(비공개 노트는 없는 노트와 같다). 이미지·과목 행은
        읽지 않는다.
        """
        params = {
            "id": f"eq.{int(note_id)}",
            "select": "id,revision,is_published,body_markdown",
            "limit": "1",
        }
        if not include_unpublished:
            params["is_published"] = "eq.true"
        rows = self._select("notes", params)
        return rows[0] if rows else None

    def find_term_for_explain(self, key: str, user_id: str) -> dict[str, Any] | None:
        """E09 5.5절 7·8단계를 한 번에 읽는다: key가 같은 용어와 그 사전 설명·이미지, 유효한 AI 설명, 내 즐겨찾기.

        glossary_entries는 사전 용어일 때만 객체이고 아니면 null이다. ai_explanations는 무효화되지 않은 행만
        배열로 온다(용어당 하나). favorites는 세션 사용자의 행만 온다. 용어가 없으면 None이다.
        """
        select = (
            "id,key,label,source,glossary_entries(body_markdown),glossary_images(id,storage_path,alt),"
            "ai_explanations(id,body,review_status),favorites(term_id)"
        )
        params = {
            "key": f"eq.{key}",
            "select": select,
            "glossary_images.order": "id.asc",
            "ai_explanations.invalidated_at": "is.null",
            "favorites.user_id": f"eq.{uuid.UUID(user_id)}",
            "limit": "1",
        }
        rows = self._select("terms", params)
        return rows[0] if rows else None

    def list_ledger_rows(self, user_id: str, request_key: str) -> list[dict[str, Any]]:
        """한 요청({request_key}:{attempt_no})의 원장 행(status, attempt_no, created_at). E09의 멱등 키 확인에 쓴다.

        request_key는 서버가 UUID 두 개로 만든 값이라 like 패턴의 특수 문자가 들어 있지 않다. user_id로도 거른다
        (남의 행을 보지 않는다).
        """
        return self._select(
            "ai_usage_ledger",
            {
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "idempotency_key": f"like.{request_key}:*",
                "select": "status,attempt_no,created_at",
                "order": "attempt_no.asc",
            },
        )

    def store_ai_explanation(self, **arguments: Any) -> dict[str, Any]:
        """ai_store_explanation 함수를 부른다(5.5절 11~12단계). 결과 한 행을 out_ 접두사 없이 돌려준다."""
        rows = self.rpc("ai_store_explanation", {f"p_{name}": value for name, value in arguments.items()})
        row = rows[0] if isinstance(rows, list) else rows
        return {name.removeprefix("out_"): value for name, value in row.items()}

    def get_quiz_set(self, user_id: str, quiz_date: str) -> dict[str, Any] | None:
        """E11: 그 사용자의 그날 세트 행(id, status, attempt, lease_expires_at). 없으면 None이다. 날짜는 KST ISO 문자열이다."""
        rows = self._select(
            "quiz_sets",
            {
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "quiz_date": f"eq.{quiz_date}",
                "select": "id,status,attempt,lease_expires_at",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def list_quiz_source_terms(self, user_id: str, source_date: str, previous_quiz_date: str) -> dict[str, list[int]]:
        """E11 6.2절 후보의 재료. 어제 연 용어(viewed), 어제 즐겨찾기한 용어(favorited), 전날 세트에 나온 용어(excluded)의 id.

        즐겨찾기는 favorite_events라서 나중에 해제해도 남는다. 전날 세트는 quiz_date = 어제인 그 사용자의 세트다.
        용어가 지워져 term_id가 null인 문항은 건너뛴다. 모두 id 오름차순이다. 쪽 나누기가 없어 API 최대 행(max_rows = 1000)을
        넘으면 조용히 잘린다. 한 사용자가 하루에 그만큼 용어를 여는 일은 예상하지 않는다(1.5와 같은 한계).
        """
        user = f"eq.{uuid.UUID(user_id)}"
        day = {"user_id": user, "study_date": f"eq.{source_date}", "select": "term_id", "order": "term_id.asc"}
        excluded: list[int] = []
        previous_set = self.get_quiz_set(user_id, previous_quiz_date)
        if previous_set is not None:
            excluded = [
                int(row["term_id"])
                for row in self._select(
                    "quiz_items",
                    {
                        "set_id": f"eq.{int(previous_set['id'])}",
                        "term_id": "not.is.null",
                        "select": "term_id",
                        "order": "term_id.asc",
                    },
                )
            ]
        return {
            "viewed": [int(row["term_id"]) for row in self._select("term_views", day)],
            "favorited": [int(row["term_id"]) for row in self._select("favorite_events", day)],
            "excluded": excluded,
        }

    def list_quiz_terms(self, term_ids: list[int]) -> list[dict[str, Any]]:
        """후보 용어와 문항의 자료. 사전 설명(glossary_entries, 사전 용어일 때만 객체)과 유효한 AI 설명(배열)을 함께 준다."""
        if not term_ids:
            return []
        ids = ",".join(str(int(term_id)) for term_id in term_ids)
        return self._select(
            "terms",
            {
                "id": f"in.({ids})",
                "select": "id,key,label,glossary_entries(body_markdown),ai_explanations(body)",
                "ai_explanations.invalidated_at": "is.null",
                "order": "id.asc",
            },
        )

    def list_quiz_items(self, set_id: int) -> list[dict[str, Any]]:
        """한 세트의 문항을 id 순으로 준다. 정답·해설과 이 사용자의 답·꼬리 질문·본 기록을 함께 읽는다(응답에서 가려낸다)."""
        return self._select(
            "quiz_items",
            {
                "set_id": f"eq.{int(set_id)}",
                "select": _QUIZ_ITEM_SELECT,
                "order": "id.asc",
                "quiz_followups.order": "seq.asc",
            },
        )

    def quiz_open_day(self, user_id: str, quiz_date: str) -> None:
        """E11: 그날을 연다. 처음 부른 때만 다시 볼 문제를 최대 3개 정하고, 다시 불러도 바뀌지 않는다."""
        self.rpc("quiz_open_day", {"p_user_id": str(uuid.UUID(user_id)), "p_quiz_date": quiz_date})

    def get_quiz_day(self, user_id: str, quiz_date: str) -> dict[str, Any] | None:
        """그 퀴즈 날짜의 행(opened_at, prompt_closed_at). 퀴즈를 열거나 모달에서 고른 적이 없으면 None이다."""
        rows = self._select(
            "quiz_days",
            {
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "quiz_date": f"eq.{quiz_date}",
                "select": "opened_at,prompt_closed_at",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def save_quiz_prompt(self, user_id: str, quiz_date: str, choice: str, closed_at: str) -> None:
        """E41: 모달에서 처음 고른 값만 남긴다. 행이 이미 있으면(다른 기기가 먼저 고름, 퀴즈를 먼저 엶) 빈 칸일 때만 채운다."""
        values = {"prompt_choice": choice, "prompt_closed_at": closed_at}
        response = self._db_request(
            "POST",
            "/quiz_days",
            params={"select": "quiz_date"},
            json={"user_id": str(uuid.UUID(user_id)), "quiz_date": quiz_date, **values},
            headers={**self._db_headers(), "Prefer": "resolution=ignore-duplicates,return=representation"},
        )
        if response.status_code not in (200, 201):
            raise SupabaseConfigError(f"quiz_days insert status {response.status_code}")
        if response.json():
            return
        response = self._db_request(
            "PATCH",
            "/quiz_days",
            params={"user_id": f"eq.{uuid.UUID(user_id)}", "quiz_date": f"eq.{quiz_date}", "prompt_closed_at": "is.null"},
            json=values,
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"quiz_days update status {response.status_code}")

    def list_quiz_day_reviews(self, user_id: str, quiz_date: str) -> list[dict[str, Any]]:
        """그날 다시 나온 문제를 정한 순서대로 준다. revealed_at은 그날의 값이고 문항은 quiz_items에 들어 있다."""
        return self._select(
            "quiz_day_reviews",
            {
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "quiz_date": f"eq.{quiz_date}",
                "select": f"revealed_at,quiz_items({_QUIZ_ITEM_SELECT})",
                "order": "position.asc",
            },
        )

    def list_quiz_reviews(self, user_id: str) -> list[dict[str, Any]]:
        """E40·E44: 다시 나올 날이 있는 문제 전부. 문항마다 최근에 다시 나온 날의 기록(quiz_day_reviews, 새 것부터 10개)을 함께 준다."""
        return self._select(
            "quiz_item_progress",
            {
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "next_review_on": "not.is.null",
                "select": "rating,next_review_on,quiz_items(id,question,terms(id,label,glossary_entries(term_id)),"
                "quiz_day_reviews(quiz_date,revealed_at))",
                "quiz_items.quiz_day_reviews.order": "quiz_date.desc",
                "quiz_items.quiz_day_reviews.limit": "10",
                "order": "next_review_on.asc,item_id.asc",
            },
        )

    def reveal_quiz_item(self, user_id: str, item_id: int, quiz_date: str) -> bool:
        """E42: 설명을 본 기록을 남긴다. 없는 문항이거나 남의 문항이면 False다."""
        result = self.rpc(
            "quiz_reveal_item", {"p_user_id": str(uuid.UUID(user_id)), "p_item_id": int(item_id), "p_quiz_date": quiz_date}
        )
        if result not in ("revealed", "not_found"):
            raise SupabaseConfigError("rpc quiz_reveal_item returned an unexpected value")
        return result == "revealed"

    def rate_quiz_item(self, user_id: str, item_id: int, rating: str, today: str, quiz_date: str) -> tuple[str, str | None]:
        """E43: 고른 결과를 저장한다. ('rated'|'reveal_first'|'not_found', 다시 나올 날)이다. today는 한국 달력 날짜다."""
        rows = self.rpc(
            "quiz_rate_item",
            {
                "p_user_id": str(uuid.UUID(user_id)),
                "p_item_id": int(item_id),
                "p_rating": rating,
                "p_today": today,
                "p_quiz_date": quiz_date,
            },
        )
        row = rows[0] if isinstance(rows, list) and rows else rows
        if not isinstance(row, dict) or row.get("outcome") not in ("rated", "reveal_first", "not_found"):
            raise SupabaseConfigError("rpc quiz_rate_item returned an unexpected value")
        return row["outcome"], row["next_review_on"]

    def remove_quiz_review(self, user_id: str, item_id: int, quiz_date: str) -> bool:
        """E45: 고른 결과와 다시 나올 날을 지운다. 이미 빠졌어도 True이고, 없는 문항이거나 남의 문항이면 False다."""
        result = self.rpc(
            "quiz_remove_review", {"p_user_id": str(uuid.UUID(user_id)), "p_item_id": int(item_id), "p_quiz_date": quiz_date}
        )
        if result not in ("removed", "not_found"):
            raise SupabaseConfigError("rpc quiz_remove_review returned an unexpected value")
        return result == "removed"

    def store_quiz_items(self, set_id: int, attempt: int, items: list[dict[str, Any]]) -> str:
        """quiz_store_items 함수를 부른다(6.4절 7번). 'stored' 또는 'stale'(선점이 바뀌어 저장하지 않음)이다."""
        result = self.rpc("quiz_store_items", {"p_set_id": set_id, "p_attempt": attempt, "p_items": items})
        if result not in ("stored", "stale"):
            raise SupabaseConfigError("rpc quiz_store_items returned an unexpected value")
        return result

    def get_quiz_item_for_answer(self, user_id: str, item_id: int) -> dict[str, Any] | None:
        """E12·E14·E42: 그 사용자 자신의 퀴즈 세트의 문항. 남의 문항은 없는 문항과 같게 None이다.

        정답·해설과 이 사용자의 답(quiz_answers, 없으면 null), 꼬리 질문 슬롯 전부(seq 순), 본 기록, 최근에 다시 나온 날의
        기록(quiz_day_reviews, 새 것부터 2개)을 함께 읽는다.
        """
        rows = self._select(
            "quiz_items",
            {
                "id": f"eq.{int(item_id)}",
                "quiz_sets.user_id": f"eq.{uuid.UUID(user_id)}",
                "select": f"{_QUIZ_ITEM_SELECT},quiz_sets!inner(user_id),quiz_day_reviews(quiz_date,revealed_at)",
                "quiz_followups.order": "seq.asc",
                "quiz_day_reviews.order": "quiz_date.desc",
                "quiz_day_reviews.limit": "2",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def save_quiz_answer(self, user_id: str, item_id: int, answer: str) -> str:
        """E12: 답과 설명을 본 기록을 함께 저장한다(quiz_answer_item).

        'stored'(저장함), 'same'(같은 답이 이미 있음), 'already_answered'(다른 답이 있음), 'already_revealed'(답 없이 설명을 먼저
        봄), 'not_found' 중 하나다. 앞의 둘이 아니면 아무 행도 바뀌지 않는다.
        """
        result = self.rpc(
            "quiz_answer_item", {"p_user_id": str(uuid.UUID(user_id)), "p_item_id": int(item_id), "p_answer": answer}
        )
        if result not in ("stored", "same", "already_answered", "already_revealed", "not_found"):
            raise SupabaseConfigError("rpc quiz_answer_item returned an unexpected value")
        return result

    def save_followup_answer(self, item_id: int, seq: int, answer: str) -> str | None:
        """E14: 질문이 만들어져 있고 아직 답이 없는 슬롯에만 답을 넣는다. 저장돼 있는 답을 돌려준다.

        조건부 갱신이라 먼저 저장된 답을 덮어쓰지 않는다. 갱신된 행이 없으면 슬롯을 읽어, 이미 답이 있으면 그 답을 돌려주고
        (호출한 쪽이 비교한다), 슬롯이 없거나 질문이 아직 없으면 None이다.
        """
        key = {"item_id": f"eq.{int(item_id)}", "seq": f"eq.{int(seq)}"}
        response = self._db_request(
            "PATCH",
            "/quiz_followups",
            params={**key, "question": "not.is.null", "user_answer": "is.null", "select": "user_answer"},
            json={"user_answer": answer},
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"quiz_followups update status {response.status_code}")
        updated = response.json()
        if updated:
            return updated[0]["user_answer"]
        rows = self._select("quiz_followups", {**key, "select": "question,user_answer", "limit": "1"})
        if not rows or not rows[0]["question"]:
            return None
        if rows[0]["user_answer"] is None:
            # 갱신 조건을 만족하는데 갱신되지 않았다. 다시 보내 볼 수 있게 503으로 낸다.
            raise SupabaseUnavailable("quiz_followups update matched no row for an unanswered slot")
        return rows[0]["user_answer"]

    def get_quiz_item_for_followup(self, user_id: str, item_id: int) -> dict[str, Any] | None:
        """E13: 그 사용자 자신의 퀴즈 문항. 남의 문항은 없는 문항과 같게 None이다.

        꼬리 질문을 만들 재료(문제·정답·해설·내 답)와 꼬리 질문 슬롯 전부(seq 순)를 함께 읽는다. 슬롯에는 예약 시각(created_at)이
        있어 질문이 비어 있는 오래된 슬롯을 가려낼 수 있다(API spec S4).
        """
        rows = self._select(
            "quiz_items",
            {
                "id": f"eq.{int(item_id)}",
                "quiz_sets.user_id": f"eq.{uuid.UUID(user_id)}",
                "select": "id,question,answer,explanation,quiz_sets!inner(user_id),"
                "quiz_answers(user_answer),quiz_followups(seq,question,user_answer,created_at)",
                "quiz_followups.order": "seq.asc",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def reserve_followup_slot(self, item_id: int, seq: int) -> bool | None:
        """E13: (item_id, seq) 슬롯을 비워 둔 채로 넣어 번호를 예약한다. 예약했으면 True다.

        같은 슬롯이 이미 있으면(다른 요청이 먼저 예약) 기본 키 충돌이라 False다. 문항이 그 사이 지워졌으면 None이다.
        제약 이름은 v05 마이그레이션의 기본 이름이다. 바꾸면 이 판정이 틀어지므로 여기와 시험을 함께 고친다.
        """
        response = self._db_request(
            "POST",
            "/quiz_followups",
            json={"item_id": int(item_id), "seq": int(seq)},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code in (200, 201, 204):
            return True
        code, message = _error_field(response, "code"), _error_field(response, "message") or ""
        if response.status_code == 409 and code == "23505" and "quiz_followups_pkey" in message:
            return False
        if response.status_code == 409 and code == "23503" and "quiz_followups_item_id_fkey" in message:
            return None
        raise SupabaseConfigError(f"quiz_followups insert status {response.status_code}")

    def fill_followup_slot(self, item_id: int, seq: int, question: str) -> bool:
        """E13: 예약한 슬롯에 질문을 채운다. 질문이 비어 있는 슬롯에만 하므로 채웠으면 True, 슬롯이 없어졌으면 False다."""
        response = self._db_request(
            "PATCH",
            "/quiz_followups",
            params={"item_id": f"eq.{int(item_id)}", "seq": f"eq.{int(seq)}", "question": "is.null", "select": "seq"},
            json={"question": question},
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"quiz_followups update status {response.status_code}")
        return bool(response.json())

    def release_followup_slot(self, item_id: int, seq: int) -> None:
        """E13: 실패한 예약을 지워 번호를 돌려준다. 질문도 답도 없는 슬롯만 지운다(이미 채워진 슬롯은 건드리지 않는다)."""
        response = self._db_request(
            "DELETE",
            "/quiz_followups",
            params={
                "item_id": f"eq.{int(item_id)}",
                "seq": f"eq.{int(seq)}",
                "question": "is.null",
                "user_answer": "is.null",
            },
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"quiz_followups delete status {response.status_code}")

    def delete_stale_followup_slot(self, item_id: int, seq: int, created_before: str) -> bool:
        """E13(S4): 함수가 죽어 질문 없이 남은 오래된 슬롯을 지운다. created_before(UTC ISO) 이전에 예약한 빈 슬롯만 지운다.

        지웠으면 True다. 그 사이 질문이 채워졌거나 다시 예약됐다면 조건에 맞지 않아 False다.
        """
        response = self._db_request(
            "DELETE",
            "/quiz_followups",
            params={
                "item_id": f"eq.{int(item_id)}",
                "seq": f"eq.{int(seq)}",
                "question": "is.null",
                "user_answer": "is.null",
                "created_at": f"lt.{created_before}",
                "select": "seq",
            },
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"quiz_followups delete status {response.status_code}")
        return bool(response.json())

    def release_quiz_claim(self, set_id: int, attempt: int) -> None:
        """생성에 실패한 선점을 풀어 다음 호출이 바로 다시 선점하게 한다(failed, 선점 만료 시각 없음).

        내 attempt이고 아직 generating인 행만 바꾼다. 그 사이 다른 요청이 다시 선점했거나 ready가 됐다면 건드리지 않는다.
        시도 횟수(attempt)는 그대로라서 2회를 다 쓰면 다음 선점 함수가 failed로 끝낸다.
        """
        response = self._db_request(
            "PATCH",
            "/quiz_sets",
            params={"id": f"eq.{int(set_id)}", "attempt": f"eq.{int(attempt)}", "status": "eq.generating"},
            json={"status": "failed", "lease_expires_at": None},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"quiz_sets update status {response.status_code}")

    def _glossary_bucket(self) -> str:
        bucket = self._glossary_image_bucket
        if not bucket or not _BUCKET_SHAPE.fullmatch(bucket):
            raise SupabaseConfigError("GLOSSARY_IMAGE_BUCKET is not set or invalid")
        return bucket

    def glossary_image_url(self, storage_path: str) -> str:
        """사전 이미지를 여는 주소. Supabase는 공개 버킷 주소(기술 검토 Q7 결정 (a), 2026-11-02), S3는 5분 서명 URL이다
        (MEG-336 결정, 2026-12-16). 둘 다 저장소에 묻지 않고 만든다.

        버킷 이름은 GLOSSARY_IMAGE_BUCKET이다. 없거나 모양이 틀리면 설정 오류(500)다. 주소 안에 버킷 이름과
        경로가 들어가는 것은 E06의 예외로 받아들였다(2026-11-02 김준성, API spec 1.9·10.5).
        경로에 빈 구간·`.`·`..`가 있으면 브라우저가 주소를 정규화해 다른 버킷을 가리킬 수 있어 설정 오류로 막는다.
        """
        bucket = self._glossary_bucket()
        if any(segment in ("", ".", "..") for segment in storage_path.split("/")):
            raise SupabaseConfigError("glossary image storage_path has an empty or dot segment")
        return self._images.glossary_url(bucket, storage_path, SIGNED_URL_SECONDS)

    # --- E19~E23 운영자 사전 (MEG-81). 여러 문장을 묶는 쓰기는 SQL 함수(마이그레이션 20261102160000)로 한다. ---

    def list_admin_glossary_terms(self, limit: int, before_id: int | None) -> list[dict[str, Any]]:
        """사전 용어(glossary_entries 행이 있는 terms)의 id·key·label을 id 내림차순으로 limit개까지 준다.

        before_id를 주면 그보다 작은 id만 준다(cursor = 앞 쪽의 마지막 id, API spec 1.5).
        """
        params = {
            "select": "id,key,label,glossary_entries!inner(term_id)",
            "order": "id.desc",
            "limit": str(int(limit)),
        }
        if before_id is not None:
            params["id"] = f"lt.{int(before_id)}"
        return [{"id": row["id"], "key": row["key"], "label": row["label"]} for row in self._select("terms", params)]

    def glossary_entry_exists(self, term_id: int) -> bool:
        rows = self._select("glossary_entries", {"select": "term_id", "term_id": f"eq.{int(term_id)}", "limit": "1"})
        return bool(rows)

    def upsert_glossary_entry(self, key: str, label: str, body_markdown: str, updated_by: str) -> dict[str, Any]:
        """E20. {"id", "key", "label", "created"}를 준다. 같은 용어의 AI 설명 무효화까지 한 트랜잭션이다."""
        result = self.rpc(
            "glossary_upsert_entry",
            {"p_key": key, "p_label": label, "p_body_markdown": body_markdown,
             "p_updated_by": str(uuid.UUID(updated_by))},
        )
        if not isinstance(result, dict):
            raise SupabaseConfigError("rpc glossary_upsert_entry returned an unexpected shape")
        return result

    def delete_glossary_entry(self, term_id: int) -> list[dict[str, Any]] | None:
        """E21. 사전 용어가 아니면 None, 맞으면 객체를 지울 삭제 작업 목록 [{"job_id", "object_path"}]이다."""
        result = self.rpc("glossary_delete_entry", {"p_term_id": int(term_id), "p_bucket": self._glossary_bucket()})
        if result is None:
            return None
        return list(result["jobs"])

    def delete_glossary_image(self, term_id: int, image_id: int) -> dict[str, Any] | None:
        """E23. 그 용어의 이미지가 아니면 None, 맞으면 삭제 작업 {"job_id", "object_path"}이다."""
        return self.rpc(
            "glossary_delete_image",
            {"p_term_id": int(term_id), "p_image_id": int(image_id), "p_bucket": self._glossary_bucket()},
        )

    def create_glossary_upload_job(self, object_path: str) -> int:
        """E22 1단계. 올리기 전에 삭제 작업(pending)을 넣는다. 도중에 멈추면 이 작업이 남아 객체를 지울 대상이 된다."""
        response = self._db_request(
            "POST",
            "/storage_delete_jobs",
            json={"bucket": self._glossary_bucket(), "object_path": object_path},
            headers={**self._db_headers(), "Prefer": "return=representation"},
            params={"select": "id"},
        )
        if response.status_code != 201:
            raise SupabaseConfigError(f"storage_delete_jobs insert status {response.status_code}")
        return int(response.json()[0]["id"])

    def upload_glossary_image(self, object_path: str, data: bytes, content_type: str) -> None:
        """E22 2단계. 같은 경로가 있으면 덮어쓰지 않고 실패한다. 연결 실패·5xx는 SupabaseUnavailable(503)이다."""
        self._images.upload(self._glossary_bucket(), object_path, data, content_type)

    def add_glossary_image(self, term_id: int, object_path: str, alt: str | None, job_id: int) -> int | None:
        """E22 3단계. 이미지 행을 넣고 1단계 작업을 지운다. 그 사이 사전 설명이 지워졌으면 None이다."""
        result = self.rpc(
            "glossary_add_image",
            {"p_term_id": int(term_id), "p_storage_path": object_path, "p_alt": alt, "p_job_id": int(job_id)},
        )
        return None if result is None else int(result)

    def remove_glossary_objects(self, jobs: list[dict[str, Any]]) -> None:
        """삭제 작업의 객체를 지우고 작업을 done으로 바꾼다. 지우지 못한 작업은 pending으로 남고 예외를 낸다."""
        if not jobs:
            return
        failed = self._images.delete(self._glossary_bucket(), [job["object_path"] for job in jobs])
        ids = ",".join(str(int(job["job_id"])) for job in jobs if job["object_path"] not in failed)
        if ids:
            done = self._db_request(
                "PATCH",
                "/storage_delete_jobs",
                params={"id": f"in.({ids})", "status": "eq.pending"},
                json={"status": "done", "done_at": datetime.now(timezone.utc).isoformat()},
                headers={**self._db_headers(), "Prefer": "return=minimal"},
            )
            if done.status_code not in (200, 204):
                raise SupabaseConfigError(f"storage_delete_jobs update status {done.status_code}")
        self._raise_if_not_deleted(failed)

    def sign_note_images(self, paths: list[str], expires_in: int) -> dict[str, str]:
        """노트 이미지 비공개 버킷의 서명 URL을 한 번에 받는다. 발급되지 않은 경로는 결과에서 빠진다.

        Supabase는 파일이 없으면 발급하지 않는다. S3는 파일이 없어도 발급하고, 그 URL을 열 때 실패한다.
        버킷 이름은 NOTE_IMAGE_BUCKET이다. 없거나 모양이 틀리면 설정 오류(500)다.
        """
        return self._images.sign(self._note_bucket(), paths, expires_in)

    # --- CS Agent 대화·턴 (MEG-234, API spec v0.2 3·4·8절) ---
    # 표는 20261118140000_cs_agent_conversations.sql이 만든다. 남의 행은 없는 행과 같게 None이다(user_id 필터).

    _AGENT_CONVERSATION_COLUMNS = (
        "id,user_id,origin,note_id,note_revision,wiki_ref,topic_label,created_at,"
        'ai_conversation_selections(id,note_id,note_revision,start,"end",text_snapshot,excluded_at,created_at)'
    )
    # 응답과 가림 판정에 쓰는 열만 읽는다. 원장·실행 기록 열(ledger_id·model_id 등)과 출처 원문(paragraph_snapshot)은 읽지 않는다.
    _AGENT_TURN_COLUMNS = (
        "id,conversation_id,seq,question_kind,question_text,preset,from_turn_id,status,failure,step,"
        "paragraph_count,result,lease_expires_at,created_at,finished_at,web_requested,web_status,web_reason,"
        "ai_turn_sources(ref,source_kind,source_id,cited_revision,title,section,excerpt,url)"
    )

    def create_agent_conversation(self, fields: dict[str, Any]) -> dict[str, Any] | None:
        """E27: 대화 행 하나를 넣고 넣은 행을 돌려준다. 참조한 노트가 그 사이 지워졌으면 None이다.

        선택 문맥은 add_agent_selection으로 따로 넣는다.
        """
        response = self._db_request(
            "POST",
            "/ai_conversations",
            params={"select": "id,user_id,origin,note_id,note_revision,wiki_ref,topic_label,created_at"},
            json=fields,
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code == 409 and _error_field(response, "code") == "23503":
            # 확인한 뒤 노트가 지워졌다(외래키 위반). 호출 쪽이 404로 낸다.
            return None
        if response.status_code != 201:
            raise SupabaseConfigError(f"ai_conversations insert status {response.status_code}")
        return response.json()[0]

    def add_agent_selection(self, fields: dict[str, Any]) -> dict[str, Any]:
        """E27: 선택 문맥 행 하나(자른 원문과 그때의 개정)를 넣고 넣은 행을 돌려준다."""
        response = self._db_request(
            "POST",
            "/ai_conversation_selections",
            params={"select": 'id,note_id,note_revision,start,"end",text_snapshot,excluded_at,created_at'},
            json=fields,
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 201:
            raise SupabaseConfigError(f"ai_conversation_selections insert status {response.status_code}")
        return response.json()[0]

    def delete_agent_conversation(self, user_id: str, conversation_id: str) -> None:
        """E27: 선택 문맥을 넣지 못한 대화를 지운다. 하위 행은 외래키 연쇄로 함께 지워진다."""
        response = self._db_request(
            "DELETE",
            "/ai_conversations",
            params={"id": f"eq.{uuid.UUID(conversation_id)}", "user_id": f"eq.{uuid.UUID(user_id)}"},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"ai_conversations delete status {response.status_code}")

    def get_agent_conversation(self, user_id: str, conversation_id: str) -> dict[str, Any] | None:
        """E28~E31: 그 사용자의 대화 한 개와 선택 문맥 전부(제외한 것 포함, 넣은 순서). 없거나 남의 대화면 None이다."""
        rows = self._select(
            "ai_conversations",
            {
                "id": f"eq.{uuid.UUID(conversation_id)}",
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "select": self._AGENT_CONVERSATION_COLUMNS,
                "ai_conversation_selections.order": "created_at.asc,id.asc",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def get_agent_turn(self, user_id: str, turn_id: str) -> dict[str, Any] | None:
        """E30·E31: 그 사용자의 턴 한 개(대화 id·seq·상태·질문). 없거나 남의 턴이면 None이다."""
        rows = self._select(
            "ai_turns",
            {
                "id": f"eq.{uuid.UUID(turn_id)}",
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "select": "id,conversation_id,seq,status,question_kind,question_text,preset,from_turn_id,created_at",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def list_agent_turns(self, user_id: str, conversation_id: str, max_seq: int | None = None) -> list[dict[str, Any]]:
        """E28·E30: 대화의 턴과 각 턴의 인용 출처를 seq 오름차순으로 준다. max_seq를 주면 그 seq까지만 읽는다.

        가림 판정은 앞 턴의 출처를 봐야 하므로 E30도 앞 턴을 함께 읽는다. 한 대화의 턴 수는 7일 보관 안에서 작다고 보고 쪽을
        나누지 않는다(API 최대 행 1,000을 넘으면 잘린다). 가림 함수가 다시 묻기 턴을 알아보도록 retry_of_turn_id도 읽는다.
        """
        params = {
            "conversation_id": f"eq.{uuid.UUID(conversation_id)}",
            "user_id": f"eq.{uuid.UUID(user_id)}",
            "select": f"{self._AGENT_TURN_COLUMNS},retry_of_turn_id",
            "order": "seq.asc",
            "ai_turn_sources.order": "ref.asc",
        }
        if max_seq is not None:
            params["seq"] = f"lte.{int(max_seq)}"
        return self._select("ai_turns", params)

    def expire_agent_turns(self, user_id: str, conversation_id: str, lapsed_before: str, now_iso: str) -> int:
        """E28·E30·E31: 실행 만료 시각(lease_expires_at)이 lapsed_before 이전인 running 턴을 failed(interrupted)로 바꾼다(spec 3.1).

        status = running이고 아직 만료된 턴만 바꾸는 조건부 갱신이다. 그 사이 실행이 갱신했거나 끝낸 턴은 건드리지 않는다.
        바꾼 턴 수를 돌려준다.
        """
        response = self._db_request(
            "PATCH",
            "/ai_turns",
            params={
                "conversation_id": f"eq.{uuid.UUID(conversation_id)}",
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "status": "eq.running",
                "lease_expires_at": f"lte.{lapsed_before}",
                "select": "id",
            },
            json={"status": "failed", "failure": "interrupted", "finished_at": now_iso},
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"ai_turns expire status {response.status_code}")
        return len(response.json())

    def cancel_agent_turn(self, user_id: str, turn_id: str) -> bool:
        """E31: running인 그 사용자의 턴만 cancelled로 바꾼다(agent_finish_turn, 조건부 전이). 바꿨으면 True다."""
        return self.rpc(
            "agent_finish_turn",
            {"p_user_id": str(uuid.UUID(user_id)), "p_turn_id": str(uuid.UUID(turn_id)), "p_status": "cancelled"},
        ) is True

    # --- CS Agent 질문 실행 E29 (MEG-236, API spec v0.2 4절 E29, 기술 검토 v0.4 3절) ---

    def claim_agent_turn(self, fields: dict[str, Any]) -> dict[str, Any] | None:
        """E29 2단계: agent_claim_turn으로 턴을 선점한다. 결과 행(outcome·turn_id·seq·turn_status)을 돌려준다.

        대화가 없거나 그 사용자의 것이 아니면(SQLSTATE MEG02) None이다. 호출 쪽이 404로 낸다.
        """
        response = self._db_request("POST", "/rpc/agent_claim_turn", json=fields, headers=self._db_headers())
        if response.status_code != 200:
            if _error_field(response, "code") == "MEG02":
                return None
            raise SupabaseConfigError(f"rpc agent_claim_turn status {response.status_code}")
        rows = response.json()
        return rows[0] if isinstance(rows, list) else rows

    def find_agent_turn_by_key(self, user_id: str, idempotency_key: str) -> dict[str, Any] | None:
        """E29 1단계: 같은 사용자·같은 Idempotency-Key의 턴(id·대화 id·seq·상태·실행 만료 시각). 없으면 None이다.

        ai_turns의 unique(user_id, idempotency_key)라 많아야 한 행이다. 재전송을 상태 검사 전에 재생·거절하는 데 쓴다.
        """
        rows = self._select(
            "ai_turns",
            {
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "idempotency_key": f"eq.{uuid.UUID(idempotency_key)}",
                "select": "id,conversation_id,seq,status,lease_expires_at",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def delete_running_agent_turn(self, user_id: str, turn_id: str) -> None:
        """E29 3단계: 속도 제한·AI 한도에 걸린 선점 턴을 지운다. running인 그 사용자의 턴만 지운다."""
        response = self._db_request(
            "DELETE",
            "/ai_turns",
            params={"id": f"eq.{uuid.UUID(turn_id)}", "user_id": f"eq.{uuid.UUID(user_id)}", "status": "eq.running"},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"ai_turns delete status {response.status_code}")

    def touch_agent_turn(
        self, user_id: str, turn_id: str, step: str, lease_expires_at: str, paragraph_count: int | None = None
    ) -> bool:
        """E29 실행: running인 턴의 단계와 실행 만료 시각을 갱신한다(조건부, status = running). 바꿨으면 True다.

        False면 턴이 중단·만료·삭제된 것이다. 실행은 거기서 멈춘다.
        """
        fields: dict[str, Any] = {"step": step, "lease_expires_at": lease_expires_at}
        if paragraph_count is not None:
            fields["paragraph_count"] = paragraph_count
        response = self._db_request(
            "PATCH",
            "/ai_turns",
            params={
                "id": f"eq.{uuid.UUID(turn_id)}",
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "status": "eq.running",
                "select": "id",
            },
            json=fields,
            headers={**self._db_headers(), "Prefer": "return=representation"},
        )
        if response.status_code != 200:
            raise SupabaseConfigError(f"ai_turns touch status {response.status_code}")
        return len(response.json()) == 1

    def finish_agent_turn(self, payload: dict[str, Any]) -> bool:
        """E29 10단계: agent_finish_turn(조건부 전이). running이던 턴을 바꿨으면 True, 이미 끝났거나 없으면 False다."""
        return self.rpc("agent_finish_turn", payload) is True

    def request_agent_turn_web(self, user_id: str, turn_id: str) -> None:
        """E29: 웹 검색을 켠 질문이라고 턴에 적는다(MEG-389). 선점 바로 뒤에 부른다. running인 턴만 바꾼다."""
        response = self._db_request(
            "PATCH",
            "/ai_turns",
            params={
                "id": f"eq.{uuid.UUID(turn_id)}",
                "user_id": f"eq.{uuid.UUID(user_id)}",
                "status": "eq.running",
            },
            json={"web_requested": True},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"ai_turns web status {response.status_code}")

    def reserve_web_search(
        self, user_id: str, turn_id: str, daily_limit: int, monthly_limit: int, cost_usd: Decimal
    ) -> str:
        """웹 검색 1회를 예약한다(ai_web_reserve). reserved일 때만 검색을 보낸다."""
        return self.rpc(
            "ai_web_reserve",
            {
                "p_user_id": user_id,
                "p_turn_id": turn_id,
                "p_user_daily_limit": daily_limit,
                "p_monthly_limit": monthly_limit,
                "p_cost_usd": str(cost_usd),
            },
        )

    def finish_web_search(
        self, turn_id: str, status: str, result_count: int | None, kept_count: int | None, now_iso: str
    ) -> None:
        """예약한 검색의 결과를 적는다. reserved인 행만 바꾸므로 끝난 기록을 덮어쓰지 않는다."""
        response = self._db_request(
            "PATCH",
            "/ai_web_searches",
            params={"turn_id": f"eq.{uuid.UUID(turn_id)}", "status": "eq.reserved"},
            json={
                "status": status,
                "result_count": result_count,
                "kept_count": kept_count,
                "finished_at": now_iso,
            },
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"ai_web_searches finish status {response.status_code}")

    def count_web_searches(self, first_day: date, end_day: date, user_id: str | None = None) -> int:
        """한국 날짜가 first_day 이상 end_day 미만인 검색 수(E34). user_id가 없으면 전체를 센다.

        행을 받아 세지 않고 Content-Range의 전체 수를 쓴다. PostgREST가 한 번에 주는 행 수에는 상한이 있다.
        """
        params = {
            "select": "turn_id",
            "and": f"(kst_date.gte.{first_day.isoformat()},kst_date.lt.{end_day.isoformat()})",
            "limit": "1",
        }
        if user_id is not None:
            params["user_id"] = f"eq.{uuid.UUID(user_id)}"
        response = self._db_request(
            "GET", "/ai_web_searches", params=params, headers={**self._db_headers(), "Prefer": "count=exact"}
        )
        total = response.headers.get("Content-Range", "").rpartition("/")[2]
        if response.status_code not in (200, 206) or not total.isdigit():
            raise SupabaseConfigError(f"ai_web_searches count status {response.status_code}")
        return int(total)

    def exclude_agent_selections(self, conversation_id: str, selection_ids: list[str], now_iso: str) -> None:
        """E29 exclude_selection_ids: 대화의 선택 문맥을 이번 턴부터 뺀다. 이미 뺀 선택은 그대로 둔다."""
        if not selection_ids:
            return
        ids = ",".join(str(uuid.UUID(selection_id)) for selection_id in selection_ids)
        response = self._db_request(
            "PATCH",
            "/ai_conversation_selections",
            params={
                "conversation_id": f"eq.{uuid.UUID(conversation_id)}",
                "id": f"in.({ids})",
                "excluded_at": "is.null",
            },
            json={"excluded_at": now_iso},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"ai_conversation_selections exclude status {response.status_code}")

    def set_agent_topic_label(self, user_id: str, conversation_id: str, topic_label: str) -> None:
        """E29: 주제 이름이 비어 있는 대화(origin none)에 첫 질문으로 주제 이름을 넣는다(spec Q9). 이미 있으면 그대로 둔다."""
        response = self._db_request(
            "PATCH",
            "/ai_conversations",
            params={"id": f"eq.{uuid.UUID(conversation_id)}", "user_id": f"eq.{uuid.UUID(user_id)}", "topic_label": "eq."},
            json={"topic_label": topic_label},
            headers={**self._db_headers(), "Prefer": "return=minimal"},
        )
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"ai_conversations topic status {response.status_code}")

    def get_note_for_agent(self, note_id: int, include_unpublished: bool) -> dict[str, Any] | None:
        """E27이 읽는 노트의 열(id, revision, title, is_published, body_markdown). 없거나 볼 수 없으면 None이다.

        include_unpublished가 False면 공개 노트만 DB에서 거른다(비공개 노트는 없는 노트와 같다).
        """
        params = {
            "id": f"eq.{int(note_id)}",
            "select": "id,revision,title,is_published,body_markdown",
            "limit": "1",
        }
        if not include_unpublished:
            params["is_published"] = "eq.true"
        rows = self._select("notes", params)
        return rows[0] if rows else None

    def list_published_note_bodies(self) -> list[dict[str, Any]]:
        """CS Agent 노트 임시 검색(MEG-237): 공개 노트 전부의 id, revision, title, body_markdown을 id 순으로 준다.

        역할과 관계없이 공개 노트만 DB에서 거른다(운영자도 비공개 노트는 근거로 쓰지 않는다, 2026-11-18 결정).
        쪽을 나누지 않는다. prd 공개 노트는 40건(2026-11-18)이고, API 최대 행(1,000)을 넘으면 잘린다. 노트가 늘면 T4에서
        검색 방식과 함께 다시 정한다.
        """
        return self._select(
            "notes",
            {"is_published": "eq.true", "select": "id,revision,title,body_markdown", "order": "id.asc"},
        )

    def list_wiki_entries(self) -> list[dict[str, Any]]:
        """CS Agent 위키 검색(MEG-251): 지금 있는 사전 항목의 id, key, label, source, glossary_revision과 본문을 id 순으로 준다.

        항목이 있다는 판정(설계 3.2): glossary_entries 행이 있고(!inner) terms.source = 'glossary'다. 사전 삭제(E21)로
        terms 행만 남은 용어와 AI로만 설명된 용어는 DB에서 거른다. glossary_revision은 T4a(MEG-249) 마이그레이션이 더하는
        열이다. 그 마이그레이션이 적용되지 않은 DB에서는 이 조회가 실패하므로, 위키 플래그(T4c)는 T4a 적용 뒤에 켠다.
        id 기준 키셋 페이지네이션이며, WIKI_MAX_PAGES를 넘게 남아 있으면 일부만 돌려주지 않고 SupabaseConfigError로 낸다.
        """
        select = "id,key,label,source,glossary_revision,glossary_entries!inner(body_markdown)"
        base = {"select": select, "source": "eq.glossary", "order": "id.asc"}
        rows: list[dict[str, Any]] = []
        for _ in range(WIKI_MAX_PAGES):
            params = {**base, "limit": str(WIKI_PAGE_SIZE)}
            if rows:
                params["id"] = f"gt.{rows[-1]['id']}"
            page = self._select("terms", params)
            rows.extend(page)
            if len(page) < WIKI_PAGE_SIZE:
                return rows
        # 뒤에 항목이 더 있는지 한 건만 확인한다. 같은 내장 필터(!inner)를 써야 본문 없는 terms 행을 세지 않는다.
        probe = self._select("terms", {**base, "limit": "1", "id": f"gt.{rows[-1]['id']}"})
        if not probe:
            return rows
        logger.error("stage=db wiki_entries=%d read %d pages and more entries remain; refusing a partial list", len(rows), WIKI_MAX_PAGES)
        raise SupabaseConfigError(f"wiki entries exceed {WIKI_MAX_PAGES * WIKI_PAGE_SIZE}")

    def get_wiki_entry_states(self, term_ids: list[int]) -> dict[int, dict[str, Any]]:
        """CS Agent 권한·가림 판정용 위키(사전 항목) 상태(id, label). 지금 있는 항목만 결과에 있다(MEG-252).

        항목이 있다는 판정은 list_wiki_entries와 같다(설계 3.2): glossary_entries 행이 있고(!inner) terms.source =
        'glossary'다. 사전 삭제(E21)로 terms 행만 남은 용어는 결과에 없다. 본문과 개정 번호는 읽지 않는다.
        """
        ids = sorted({int(term_id) for term_id in term_ids})
        if not ids:
            return {}
        rows = self._select(
            "terms",
            {
                "id": f"in.({','.join(str(term_id) for term_id in ids)})",
                "source": "eq.glossary",
                "select": "id,label,glossary_entries!inner(term_id)",
            },
        )
        return {row["id"]: {"id": row["id"], "label": row["label"]} for row in rows}

    def get_wiki_entry(self, term_id: int) -> dict[str, Any] | None:
        """E32: 지금 있는 사전 항목 하나의 id, label, 본문(glossary_entries 내장). 없으면 None이다(MEG-252).

        판정은 get_wiki_entry_states와 같다(!inner + source = 'glossary').
        """
        rows = self._select(
            "terms",
            {
                "id": f"eq.{int(term_id)}",
                "source": "eq.glossary",
                "select": "id,label,glossary_entries!inner(body_markdown)",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def get_agent_turn_source(self, turn_id: str, ref: int) -> dict[str, Any] | None:
        """E32: 턴의 인용 출처 한 개와 인용 당시 원문(paragraph_snapshot). 없으면 None이다.

        ai_turn_sources에는 user_id가 없다. 호출하는 쪽(E32)이 같은 요청에서 load_turn으로 턴 주인을 먼저 확인한다.
        """
        rows = self._select(
            "ai_turn_sources",
            {
                "turn_id": f"eq.{uuid.UUID(turn_id)}",
                "ref": f"eq.{int(ref)}",
                "select": "ref,source_kind,source_id,cited_revision,title,section,paragraph_snapshot",
                "limit": "1",
            },
        )
        return rows[0] if rows else None

    def get_note_states(self, note_ids: list[int]) -> dict[int, dict[str, Any]]:
        """CS Agent 권한·가림 판정용 노트 상태(id, revision, title, is_published). 없는 노트는 결과에 없다.

        공개 여부와 상관없이 읽는다. 누가 볼 수 있는지는 호출하는 쪽(agent_access)이 역할을 보고 정한다.
        """
        ids = sorted({int(note_id) for note_id in note_ids})
        if not ids:
            return {}
        rows = self._select(
            "notes",
            {"id": f"in.({','.join(str(note_id) for note_id in ids)})", "select": "id,revision,title,is_published"},
        )
        return {row["id"]: row for row in rows}

    def rpc(self, name: str, payload: dict[str, Any]) -> Any:
        response = self._db_request("POST", f"/rpc/{name}", json=payload, headers=self._db_headers())
        # 반환값이 없는(void) 함수는 PostgREST가 204(본문 없음)나 빈 200으로 응답한다.
        if response.status_code not in (200, 204):
            raise SupabaseConfigError(f"rpc {name} status {response.status_code}")
        if response.status_code == 204 or not response.content:
            return None
        return response.json()


_client: SupabaseClient | None = None


def get_supabase() -> SupabaseClient:
    """FastAPI 의존성. 시험은 dependency_overrides로 바꾼다."""
    global _client
    if _client is None:
        _client = SupabaseClient.from_env()
    return _client

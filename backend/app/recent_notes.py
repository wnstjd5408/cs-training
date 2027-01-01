"""E37 최근 본 노트 목록, E38 기록, E39 지우기 (MEG-416, 최근 본 노트 API spec v0.2).

로그인한 사용자만 쓴다(방문자·비활성 계정 401). 사용자 id는 세션에서만 꺼낸다. 노트 읽기(E05)와 따로 두어, 기록에 실패해도
노트를 읽는 데 영향이 없다. 퀴즈 후보를 고르는 term_views·favorites·favorite_events에는 쓰지 않는다.

기록과 20개 보관은 DB 함수 note_view_record가 한 번에 끝낸다(동시에 기록해도 20개를 넘지 않는다). 비공개 노트는 운영자가 봐도
기록하지 않고, 이미 기록된 노트가 비공개가 되면 목록에서만 뺀다.
"""

import re

from fastapi import APIRouter, Depends, Response

from app.auth import SessionUser, require_login
from app.errors import ApiError
from app.rate_limit import NOTE_VIEW, NOTE_VIEWS_READ, RateLimiter, get_rate_limiter
from app.supabase import SupabaseClient, get_supabase

router = APIRouter(prefix="/api")

# 사용자마다 보관하는 기록 수(PRD AC-3)
KEEP = 20

# notes.id는 bigint다. 경로 값이 틀리면 422가 아니라 없는 노트와 같은 404다(E05·E08과 같은 규칙).
_MAX_BIGINT = 2**63 - 1
_NOTE_ID_SHAPE = re.compile(r"[1-9][0-9]{0,18}")


def _note_id(value: str) -> int:
    if not _NOTE_ID_SHAPE.fullmatch(value) or int(value) > _MAX_BIGINT:
        raise ApiError("not_found", stage="validate")
    return int(value)


@router.get("/recent-notes", summary="E37 list my recently viewed notes")
def list_recent_notes(
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """본 노트를 최근에 본 순서로 모두 준다(많아야 20개). 비공개 노트는 운영자에게도 주지 않는다. 지금 읽는 노트를 빼는 일은 화면이 한다."""
    limiter.check(NOTE_VIEWS_READ, f"user:{user.user_id}")
    return {
        "notes": [
            {"id": row["notes"]["id"], "title": row["notes"]["title"]} for row in supabase.list_recent_notes(user.user_id)
        ]
    }


@router.put("/recent-notes/{note_id}", status_code=204, summary="E38 record a viewed note")
def record_recent_note(
    note_id: str,
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """지금 본 노트를 기록한다. 본문은 없고 본 시각은 서버가 정한다. 비공개·삭제·없는 노트는 구분하지 않고 404다."""
    target = _note_id(note_id)
    limiter.check(NOTE_VIEW, f"user:{user.user_id}")
    if not supabase.record_note_view(user.user_id, target, KEEP):
        raise ApiError("not_found", stage="db")
    return Response(status_code=204)


@router.delete("/recent-notes/{note_id}", status_code=204, summary="E39 delete a viewed note record")
def delete_recent_note(
    note_id: str,
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """그 사용자의 그 노트 기록만 지운다. 기록이 없어도 204라 두 창에서 같은 기록을 지워도 오류가 나지 않는다."""
    target = _note_id(note_id)
    limiter.check(NOTE_VIEW, f"user:{user.user_id}")
    supabase.delete_note_view(user.user_id, target)
    return Response(status_code=204)

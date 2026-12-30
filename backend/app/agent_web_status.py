"""CS Agent 웹 검색 상태 E34 (MEG-389, 웹 근거 답변 API spec v0.3 6.3절).

GET /api/ai/web-search — 화면이 + 메뉴를 열기 전에 부른다. 안내용 값이고, 실제 제한은 E29의 ai_web_reserve가 다시 확인한다.

- 웹 플래그가 꺼졌거나, 위키 플래그가 켜졌거나, 이 배포가 검색을 부를 수 없으면(태스크 역할이 아님) unavailable이다. 이때는 DB를 읽지 않고 횟수도 싣지 않는다.
- 월 한도와 하루 한도에 함께 닿았으면 monthly_limit으로 알린다. resets_at이 실제로 다시 쓸 수 있는 시각이 되게 하기 위해서다.
- 월 전체 사용량은 싣지 않는다.
"""

from datetime import date, datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends

from app import session
from app.agent_web_search import (
    MONTHLY_LIMIT,
    SKIP_DAILY_LIMIT,
    SKIP_MONTHLY_LIMIT,
    SKIP_UNAVAILABLE,
    USER_DAILY_LIMIT,
    web_search_available,
)
from app.auth import SessionUser, require_login
from app.rate_limit import AI_AGENT_READ, RateLimiter, get_rate_limiter
from app.supabase import SupabaseClient, get_supabase

router = APIRouter(prefix="/api")

_KST = timezone(timedelta(hours=9))


def _midnight(day: date) -> str:
    return datetime(day.year, day.month, day.day, tzinfo=_KST).isoformat()


@router.get("/ai/web-search", summary="E34 read whether CS Agent web search can be used now")
def read_web_search_status(
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> dict[str, Any]:
    limiter.check(AI_AGENT_READ, f"user:{user.user_id}")
    if not web_search_available():
        return {"available": False, "reason": SKIP_UNAVAILABLE}
    today = datetime.fromtimestamp(session.now(), _KST).date()
    month_start = today.replace(day=1)
    next_month = (month_start + timedelta(days=32)).replace(day=1)
    used_today = supabase.count_web_searches(today, today + timedelta(days=1), user_id=user.user_id)
    reason, resets_on = None, today + timedelta(days=1)
    if supabase.count_web_searches(month_start, next_month) >= MONTHLY_LIMIT:
        reason, resets_on = SKIP_MONTHLY_LIMIT, next_month
    elif used_today >= USER_DAILY_LIMIT:
        reason = SKIP_DAILY_LIMIT
    return {
        "available": reason is None,
        "reason": reason,
        "remaining_today": max(USER_DAILY_LIMIT - used_today, 0),
        "daily_limit": USER_DAILY_LIMIT,
        "resets_at": _midnight(resets_on),
    }

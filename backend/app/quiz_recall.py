"""떠올려 보기 (MEG-424, 떠올려 보기 API spec v0.3). E37·E38 모달, E39 설명 보기, E40 고르기, E41·E42 다시 볼 문제.

모두 로그인이 필요하고 사용자 id는 세션에서만 꺼낸다. 남의 문항·없는 문항·잘못된 id는 같은 404다. AI를 부르지 않는다.
여러 행을 함께 바꾸는 일(E39·E40·E42)은 SQL 함수가 문항의 주인을 확인하고 한 트랜잭션으로 한다.

쓰기는 퀴즈 날짜가 지났는지 검사하지 않는다. 08:30이 지나도 풀던 문제를 마칠 수 있어야 한다(E38만 예외다).
검사 순서는 E12와 같다: 로그인 → 본문 형식(422) → 경로 형식(404) → 사용자별 요청 제한(429) → 대상 확인(404·409).
"""

from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict

from app import quiz, session
from app.auth import SessionUser, require_login
from app.errors import FIELD_MESSAGES, ApiError
from app.quiz_answers import _item_id
from app.rate_limit import QUIZ_READ, WRITE, RateLimiter, get_rate_limiter
from app.supabase import SupabaseClient, get_supabase

router = APIRouter(prefix="/api")


class PromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    quiz_date: str
    choice: Literal["start", "later"]


class RatingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rating: Literal["can_explain", "confused", "review_again"]


def _prompt_kind(supabase: SupabaseClient, user_id: str, now: datetime) -> str | None:
    """모달 문구의 종류. new(새 문제를 낼 수 있음), review(다시 볼 문제만 있음), None(띄우지 않음)."""
    if not quiz.is_open(now):
        return None
    today = now.date().isoformat()
    day = supabase.get_quiz_day(user_id, today)
    if day is not None and (day["opened_at"] or day["prompt_closed_at"]):
        return None
    if supabase.get_quiz_set(user_id, today) is not None:
        # 이 기능을 배포하기 전에 오늘 퀴즈를 이미 열었다.
        return None
    due = [row for row in supabase.list_quiz_reviews(user_id) if row["next_review_on"] <= today]
    # 예정된 문제가 3개보다 많으면 아직 무엇이 나올지 정해지지 않았다. 모두 빼고 봐도 달라지는 것은 모달 문구뿐이다.
    if quiz.pick_candidates(supabase, user_id, now.date() - timedelta(days=1), limit=1, review_term_ids=quiz.review_terms(due)):
        return "new"
    return "review" if due else None


@router.get("/quiz/prompt", summary="E37 whether to show today's quiz prompt")
def get_prompt(
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """문제를 만들지 않고 만들 수 있는 용어가 있는지만 본다. 그래서 문제 수는 주지 않는다."""
    limiter.check(QUIZ_READ, f"user:{user.user_id}")
    now = quiz.kst_now()
    kind = _prompt_kind(supabase, user.user_id, now)
    return {"show": kind is not None, "quiz_date": quiz.quiz_day(now).isoformat(), "kind": kind}


@router.put("/quiz/prompt", summary="E38 record the choice made in the quiz prompt")
def put_prompt(
    body: PromptRequest,
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """처음 고른 값만 남긴다. 다시 보내도 200이다."""
    limiter.check(WRITE, f"user:{user.user_id}")
    quiz_date = quiz.quiz_day(quiz.kst_now()).isoformat()
    if body.quiz_date != quiz_date:
        raise ApiError(
            "validation_failed",
            fields=[{"name": "quiz_date", "reason": "invalid_value", "message": FIELD_MESSAGES["invalid_value"]}],
            stage="validate",
        )
    closed_at = datetime.fromtimestamp(session.now(), UTC).isoformat()
    supabase.save_quiz_prompt(user.user_id, quiz_date, body.choice, closed_at)
    return {"quiz_date": quiz_date}


@router.post("/quiz/items/{item_id}/reveal", summary="E39 view the explanation without answering")
def reveal_item(
    item_id: str,
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """설명을 본 기록을 남기고 설명을 준다. 다시 눌러도 처음 본 시각과 다시 나올 날은 그대로다."""
    target = _item_id(item_id)
    limiter.check(WRITE, f"user:{user.user_id}")
    now = quiz.kst_now()
    quiz_date = quiz.quiz_day(now).isoformat()
    item = supabase.get_quiz_item_for_answer(user.user_id, target)
    # 읽은 뒤 문항이 지워졌으면 함수가 False를 준다.
    if item is None or not supabase.reveal_quiz_item(user.user_id, target, quiz.review_date(item, now)):
        raise ApiError("not_found", stage="db")
    # 그 사이 저장한 답이나 고른 값을 빠뜨리지 않게 기록한 뒤에 다시 읽는다.
    item = supabase.get_quiz_item_for_answer(user.user_id, target)
    if item is None:
        raise ApiError("not_found", stage="db")

    progress = quiz._one(item.get("quiz_item_progress")) or {}
    shown_on = max((row["quiz_date"] for row in item.get("quiz_day_reviews") or []), default=None)
    due = progress.get("next_review_on")
    opened = shown_on == quiz_date
    if due is not None and due <= now.date().isoformat() and not opened:
        day = supabase.get_quiz_day(user.user_id, quiz_date)
        opened = day is not None and day["opened_at"] is not None
    return {
        "item_id": item["id"],
        **quiz.explanation_view(item),
        **quiz.answer_view(item),
        "rating": quiz.current_rating(progress, shown_on),
        "next_review_on": quiz.next_review_date(due, now, opened=opened),
    }


def _seen_yesterday(supabase: SupabaseClient, user_id: str, item_id: int, now: datetime) -> bool:
    """어제의 퀴즈에서 설명을 보고 고르기 전에 08:30이 지나, 오늘 퀴즈에 같은 문제가 또 나온 경우인가.

    보던 화면에서 마저 고를 수 있어야 하므로 오늘도 본 것으로 친다.
    """
    yesterday = (quiz.quiz_day(now) - timedelta(days=1)).isoformat()
    item = supabase.get_quiz_item_for_answer(user_id, item_id) or {}
    return any(row["quiz_date"] == yesterday and row["revealed_at"] for row in item.get("quiz_day_reviews") or [])


@router.put("/quiz/items/{item_id}/rating", summary="E40 save how well the user could recall the item")
def rate_item(
    item_id: str,
    body: RatingRequest,
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """다시 나올 날은 고른 날(한국 달력 날짜)로부터 센다. 설명을 보기 전이면 409 reveal_first다."""
    target = _item_id(item_id)
    limiter.check(WRITE, f"user:{user.user_id}")
    now = quiz.kst_now()
    quiz_date = quiz.quiz_day(now).isoformat()

    def save() -> tuple[str, str | None]:
        return supabase.rate_quiz_item(user.user_id, target, body.rating, now.date().isoformat(), quiz_date)

    outcome, next_review_on = save()
    if outcome == "reveal_first" and _seen_yesterday(supabase, user.user_id, target, now):
        supabase.reveal_quiz_item(user.user_id, target, quiz_date)
        outcome, next_review_on = save()
    if outcome == "not_found":
        raise ApiError("not_found", stage="db")
    if outcome == "reveal_first":
        raise ApiError("conflict", "reveal_first", stage="validate")
    return {"item_id": target, "rating": body.rating, "next_review_on": next_review_on}


@router.get("/quiz/reviews", summary="E41 items to review again")
def list_reviews(
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """다시 나올 날이 빠른 순서, 같으면 문항 id 순서다. 답과 설명은 넣지 않는다."""
    limiter.check(QUIZ_READ, f"user:{user.user_id}")
    now = quiz.kst_now()
    quiz_date = quiz.quiz_day(now).isoformat()
    day = supabase.get_quiz_day(user.user_id, quiz_date)
    opened = day is not None and day["opened_at"] is not None
    items = []
    for row in supabase.list_quiz_reviews(user.user_id):
        item = quiz._one(row["quiz_items"])
        shown = item.get("quiz_day_reviews") or []
        pending = any(day["quiz_date"] == quiz_date and day["revealed_at"] is None for day in shown)
        items.append(
            {
                "id": item["id"],
                "question": item["question"],
                "term": quiz.term_view(item),
                "rating": row["rating"],
                "skipped": quiz.was_skipped(row, shown),
                "next_review_on": quiz.next_review_date(row["next_review_on"], now, opened=opened, pending=pending),
            }
        )
    return {"items": sorted(items, key=lambda item: (item["next_review_on"], item["id"]))}


@router.delete("/quiz/reviews/{item_id}", summary="E42 remove an item from the review list")
def remove_review(
    item_id: str,
    user: SessionUser = Depends(require_login),
    supabase: SupabaseClient = Depends(get_supabase),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    """고른 결과와 다시 나올 날만 지운다. 처음 쓴 답·꼬리 질문·문항은 남는다. 이미 빠졌어도 200이다."""
    target = _item_id(item_id)
    limiter.check(WRITE, f"user:{user.user_id}")
    if not supabase.remove_quiz_review(user.user_id, target, quiz.quiz_day(quiz.kst_now()).isoformat()):
        raise ApiError("not_found", stage="db")
    return {"item_id": target}

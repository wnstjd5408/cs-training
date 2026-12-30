"""요청 id, Origin 검사, 응답 헤더, 접근 로그 (API spec v0.2 1.2·1.3).

검사 순서 1번(Origin)을 라우팅보다 앞에서 처리한다. 헤더는 오류 응답에도 붙는다.
"""

import logging
import time

from fastapi import HTTPException
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.errors import ApiError, build_error_response, handle_api_error, internal_error_response, new_request_id
from app.session import apply_session_cookies

logger = logging.getLogger("app.access")

# 상태를 바꾸지 않는 메서드. 이 밖의 메서드(POST·PUT·PATCH·DELETE와 낯선 메서드)는 전부 Origin을 검사한다.
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
API_PREFIX = "/api"
# 점검 모드에서도 답하는 경로. ECS의 backend 컨테이너 상태 확인과 배포 스모크가 부른다. ALB가 부르는 /health는 /api 밖이다.
HEALTH_PATH = "/api/health"


def is_api_path(path: str) -> bool:
    return path == API_PREFIX or path.startswith(API_PREFIX + "/")


def origin_allowed(request: Request) -> bool:
    # Origin 헤더가 없거나 허용 목록에 없으면 거부한다. 로그인·로그아웃도 같다.
    origin = request.headers.get("origin")
    if origin is None:
        return False
    # 목록은 앱을 만들 때 한 번 정해 CORS와 같은 값을 쓴다.
    return origin.strip().rstrip("/").lower() in request.app.state.allowed_origins


class CommonMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        started = time.perf_counter()
        # 클라이언트가 보낸 X-Request-Id는 쓰지 않는다.
        request.state.request_id = new_request_id()
        api = is_api_path(request.url.path)

        error = self._rejection(request) if api else None
        if error is not None:
            request.state.error_code, request.state.error_detail, request.state.error_stage = (
                error.code,
                error.detail,
                error.stage,
            )
            response = build_error_response(request.state.request_id, error.code)
        else:
            try:
                response = await call_next(request)
            except Exception as exc:  # 처리기에 닿기 전에 터진 예외도 같은 500 형식으로 낸다.
                response = internal_error_response(request, exc)

        response.headers["X-Request-Id"] = request.state.request_id
        if api:
            # 갱신·로그인·로그아웃으로 바뀐 세션 쿠키를 오류 응답에도 싣는다.
            apply_session_cookies(request, response)
            response.headers["Cache-Control"] = "private, no-store"
            self._log(request, response, started)
        return response

    @staticmethod
    def _rejection(request: Request) -> ApiError | None:
        """라우팅 전에 거부할 /api 요청이면 그 오류."""
        # 점검 모드(MEG-356)는 Origin·본문 크기·인증·속도 제한보다 먼저 본다. 뒤로 가면 DB나 인증을 부르는 요청이 생긴다.
        # 세션 쿠키는 건드리지 않아 점검이 끝나면 로그인이 이어진다. 끝나는 시각을 몰라 Retry-After는 넣지 않는다.
        if request.app.state.maintenance and request.url.path != HEALTH_PATH:
            return ApiError("maintenance", stage="maintenance")
        if request.method.upper() not in SAFE_METHODS and not origin_allowed(request):
            # 허용 목록 밖이었다는 사실만 남기고 Origin 값 원문은 남기지 않는다.
            return ApiError("origin_not_allowed", stage="origin")
        return None

    @staticmethod
    def _log(request: Request, response: Response, started: float) -> None:
        route = request.scope.get("route")
        # 경로는 id가 들어간 실제 주소가 아니라 틀(/api/notes/{note_id})로 남긴다.
        path = getattr(route, "path", None) or "unmatched"
        state = request.state
        logger.info(
            "request_id=%s method=%s path=%s status=%s code=%s detail=%s stage=%s ms=%d",
            state.request_id,
            request.method,
            path,
            response.status_code,
            getattr(state, "error_code", "-"),
            getattr(state, "error_detail", None) or "-",
            getattr(state, "error_stage", None) or "-",
            (time.perf_counter() - started) * 1000,
        )


# 요청 본문 전체의 상한(MEG-339). 사전 이미지 4 MiB(images.py)와 multipart 머리를 담는다. 운영 nginx 설정과 같은 값이다.
# Vercel은 4.5MB에서 먼저 막지만 로드밸런서는 막지 않는다.
MAX_REQUEST_BYTES = 5 * 1024 * 1024


class BodyLimitMiddleware:
    """본문이 상한을 넘으면 413 payload_too_large로 끝낸다.

    길이를 알면(Content-Length) 앱에 넘기지 않고 거부한다. 길이를 모르면(chunked) 앱이 읽는 만큼 세다가 넘는 순간 413을
    던진다. 모아 두지 않으므로 메모리를 더 쓰지 않고, 앱이 읽지 않는 본문은 기다리지 않는다.
    던지는 예외가 ApiError가 아니라 HTTPException인 것은, FastAPI가 본문을 읽다 난 다른 예외를 400으로 바꾸기 때문이다.

    Connection: close는 붙이지 않는다. 붙이면 uvicorn이 소켓을 바로 닫아, 아직 보내는 중인 쪽이 413 대신 연결 끊김을
    받는다. 붙이지 않으면 uvicorn이 남은 본문을 쌓지 않고 버린다.
    CommonMiddleware 안쪽에 두어 413에도 요청 id·Cache-Control·접근 로그가 붙는다.
    """

    def __init__(self, app: ASGIApp, max_bytes: int = MAX_REQUEST_BYTES) -> None:
        self.app = app
        self.max_bytes = max_bytes

    def _declared_too_large(self, scope: Scope) -> bool:
        length = Request(scope).headers.get("content-length", "")
        if not (length.isascii() and length.isdigit()):
            return False
        # int()는 자릿수가 아주 많으면 오류를 낸다. 앞의 0을 떼고 자릿수부터 본다.
        digits = length.lstrip("0") or "0"
        return len(digits) > len(str(self.max_bytes)) or int(digits) > self.max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        if self._declared_too_large(scope):
            response = await handle_api_error(Request(scope), ApiError("payload_too_large", stage="validate"))
            await response(scope, receive, send)
            return

        size = 0

        async def counted() -> Message:
            nonlocal size
            message = await receive()
            if message["type"] == "http.request":
                size += len(message.get("body", b""))
                if size > self.max_bytes:
                    raise HTTPException(413)
            return message

        await self.app(scope, counted, send)

"""공통 계층을 앱에 붙인다: 오류 처리기, 요청 id·Origin·헤더 미들웨어, CORS."""

import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.ai_ledger import AiBudget
from app.bedrock import BedrockSettings
from app.cognito_auth import CognitoSettings
from app.config import (
    AUTH_PROVIDER_COGNITO,
    allowed_origins,
    auth_provider_name,
    check_required_settings,
    db_rest_settings,
    deployed_outside_vercel,
    image_storage,
    maintenance_mode,
)
from app.errors import (
    ApiError,
    handle_api_error,
    handle_http_exception,
    handle_validation_error,
    internal_error_response,
)
from app.middleware import BodyLimitMiddleware, CommonMiddleware
from app.signing import check_signing_key
from app.supabase import SupabaseConfigError, SupabaseUnavailable


def _without_exception(record: logging.LogRecord) -> bool:
    record.exc_info = record.exc_text = None
    return True


def _configure_logging() -> None:
    """app.* 로거의 INFO 접근 로그가 버려지지 않게 한다. 루트 로거 설정이 없을 때만 핸들러를 단다."""
    logger = logging.getLogger("app")
    logger.setLevel(logging.INFO)
    if not logging.getLogger().handlers and not logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(levelname)s %(name)s %(message)s"))
        logger.addHandler(handler)
    # 자격증명 로거의 DEBUG와 예외 정보에는 컨테이너 주소의 응답 원문(역할 ARN이 있을 수 있다)이 들어간다.
    # 갱신이 실패했다는 경고 문장은 남기고 원문만 뺀다.
    credentials_logger = logging.getLogger("botocore.credentials")
    credentials_logger.setLevel(logging.WARNING)
    credentials_logger.addFilter(_without_exception)


# 이 전역 처리기는 요청 처리 중 어디서든 난 Supabase 장애를 503으로 바꾼다.
# API spec 1.4.4: AI 호출이 끝난 뒤의 DB 실패는 503이 아니라 500이다. 그 구간을 가진 엔드포인트는
# 이 예외를 직접 잡아 internal_error로 바꿔야 한다(E09·E11·E13 구현 때).
async def _handle_supabase_unavailable(request: Request, exc: SupabaseUnavailable):
    return await handle_api_error(request, ApiError("service_unavailable", stage=exc.stage))


async def _handle_supabase_config_error(request: Request, exc: SupabaseConfigError):
    return internal_error_response(request, exc)


def install_common_layer(app: FastAPI) -> None:
    _configure_logging()
    # 설정 오류는 여기서 터져 잘못된 환경·허용 출처로 뜨지 않게 한다.
    check_required_settings()
    check_signing_key()
    image_storage()
    db_rest_settings()
    if auth_provider_name() == AUTH_PROVIDER_COGNITO:
        # 풀 ID·클라이언트 ID의 모양까지 본다. AWS에는 묻지 않는다.
        CognitoSettings.from_env()
    if deployed_outside_vercel():
        # 값이 있어도 쓸 수 없으면 AI 요청마다 500이 난다. 오류에는 변수 이름만 나온다(AiConfigError).
        AiBudget.from_env()
        BedrockSettings.from_env()
    app.state.allowed_origins = allowed_origins()
    app.state.maintenance = maintenance_mode()
    app.add_exception_handler(ApiError, handle_api_error)
    app.add_exception_handler(RequestValidationError, handle_validation_error)
    app.add_exception_handler(StarletteHTTPException, handle_http_exception)
    app.add_exception_handler(SupabaseUnavailable, _handle_supabase_unavailable)
    app.add_exception_handler(SupabaseConfigError, _handle_supabase_config_error)

    # 나중에 더한 미들웨어가 바깥이다. 본문 상한은 공통 미들웨어 안쪽에 둔다.
    app.add_middleware(BodyLimitMiddleware)
    app.add_middleware(CommonMiddleware)
    # 허용 출처만 쿠키를 실어 부를 수 있다. 가장 바깥에 둬서 거부 응답에도 CORS 헤더가 붙는다.
    # CORS preflight(OPTIONS) 응답은 이 미들웨어가 직접 내므로 X-Request-Id·Cache-Control과 1.4 오류 형식이
    # 붙지 않는다. 브라우저 보조 요청이고 상태를 바꾸지 않아 규약의 예외로 둔다.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(app.state.allowed_origins),
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        allow_headers=["Content-Type", "Idempotency-Key"],
        expose_headers=["X-Request-Id", "Retry-After"],
    )

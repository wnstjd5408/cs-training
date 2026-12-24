"""Bedrock Converse 호출 모듈 (MEG-44).

인증 방식은 설정으로 고른다. 호출 코드와 결과 형식은 모든 방식이 같다.
- oidc: 요청의 Vercel OIDC 토큰을 STS 임시 자격증명으로 바꿔 SigV4로 서명한다(기본).
- api_key: 환경변수 AWS_BEARER_TOKEN_BEDROCK의 Bedrock 장기 API 키를 Bearer로 보낸다.
- task_role: 실행 환경의 AWS 자격증명(ECS 태스크 역할)으로 서명한다. 요청 토큰이 없다(MEG-340).

키·토큰·자격증명·역할 ARN은 예외 메시지와 로그에 쓰지 않는다. 실패는 단계와 오류 코드만 남긴다.

호출 한 번은 시간 초과 30초이고 botocore 자동 재시도를 끈다(MEG-86, API spec v0.2 5.2). 재시도는 앱이
ai_ledger에서 한 번만 하고 따로 예약·정산한다. botocore가 몰래 다시 부르면 예약 없는 호출이 생긴다.

Vercel의 PR 미리보기 배포는 AI를 부르지 않는다(MEG-120). Vercel OIDC 토큰의 sub에는 브랜치가 없어
Preview 역할을 staging과 PR 미리보기가 함께 맡을 수 있기 때문이다. 이 검사는 앱 안의 장치이고,
PR 코드가 STS를 직접 부르는 경우는 막지 못한다(infra/README.md "Vercel OIDC 역할" 절).
"""

import os
import re
import threading
import time
from collections.abc import Mapping
from dataclasses import dataclass

import boto3
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from app.config import deployed_outside_vercel

AUTH_OIDC = "oidc"
AUTH_API_KEY = "api_key"
AUTH_TASK_ROLE = "task_role"
AUTH_MODES = (AUTH_OIDC, AUTH_API_KEY, AUTH_TASK_ROLE)

API_KEY_ENV = "AWS_BEARER_TOKEN_BEDROCK"
# CS Agent(E29, 원장 kind agent)만 다른 모델·리전으로 부를 때(MEG-313). 비우면 BEDROCK_MODEL_ID·BEDROCK_REGION이다.
AGENT_MODEL_ENV = "BEDROCK_AGENT_MODEL_ID"
AGENT_REGION_ENV = "BEDROCK_AGENT_REGION"

# AI를 부를 수 있는 Preview 배포의 브랜치. 다른 브랜치의 Preview(PR 미리보기)는 막는다.
STAGING_BRANCH = "staging"

# 호출당 시간 초과(API spec 5.2, 제안값). 연결은 따로 짧게 둔다.
CALL_TIMEOUT_SECONDS = 30
CONNECT_TIMEOUT_SECONDS = 5
STS_TIMEOUT_SECONDS = 10


def _no_retry() -> dict:
    """total_max_attempts 1 = 첫 요청만 보내고 botocore는 다시 보내지 않는다.

    botocore가 넘긴 dict에 mode를 써 넣으므로 클라이언트마다 새 dict를 준다.
    """
    return {"total_max_attempts": 1}


# Bedrock이 요청을 거절한 것이 확실한 오류. 과금되지 않은 것으로 보고 예약을 푼다(1.4.4, 과금 여부는 미확인).
REJECTED_CODES = frozenset(
    {"AccessDeniedException", "ThrottlingException", "ValidationException", "ResourceNotFoundException"}
)
# 요청이 서버에 닿기 전에 끝난 실패. 모델이 실행되지 않아 과금되지 않은 것으로 보고 예약을 푼다
# (botocore 매핑으로 확인: 연결 시간 초과·이름 해석·연결 거부만 이 코드로 나온다).
# 요청이 나갔을 수 있는 ReadTimeoutError·ConnectionClosedError는 넣지 않는다(과금 여부를 모르므로 과금으로 센다).
# NoCredentialsError는 서명 단계에서 나므로 요청을 보내기 전에 끝난다(api_key 모드에서 키가 없을 때).
NOT_SENT_CODES = frozenset({"ConnectTimeoutError", "EndpointConnectionError", "NoCredentialsError"})
# 인증·권한이 거절된 오류. 동기 Converse는 모델 실행 전에 거절하므로 과금되지 않은 것으로 본다(AWS의 과금 확인은 없다,
# 기존 REJECTED_CODES와 같은 수준의 근거). 키 만료·서명 오류가 이어지는 동안 한도가 닫히지 않게 한다.
# 뒤 네 개는 Bedrock 문서의 "Troubleshooting Amazon Bedrock API Error Codes"에 나온 코드다.
AUTH_REJECTED_CODES = frozenset(
    {
        "UnrecognizedClientException",
        "ExpiredTokenException",
        "InvalidSignatureException",
        "InvalidClientTokenId",
        "IncompleteSignature",
        "RequestExpired",
        "NotAuthorized",
    }
)
# 한도 예약을 풀어 주는 bedrock 단계 오류 전체
RELEASED_CODES = REJECTED_CODES | NOT_SENT_CODES | AUTH_REJECTED_CODES
# 한 번 더 불러 볼 만한 실패. 앱의 호출 안 재시도 1회만 쓴다(5.2).
RETRYABLE_CODES = frozenset(
    {
        "ThrottlingException",
        "ModelTimeoutException",
        "ModelNotReadyException",
        "InternalServerException",
        "ServiceUnavailableException",
        "ReadTimeoutError",
        "ConnectTimeoutError",
        "EndpointConnectionError",
        "ConnectionClosedError",
    }
)

# 원장 정산 방식(ai_usage_ledger.settle_basis와 released)
SETTLE_USAGE = "usage"
SETTLE_FALLBACK = "reserved_fallback"
SETTLE_RELEASED = "released"


class AiConfigError(ValueError):
    """설정이 잘못됐다. 값은 담지 않고 어떤 설정이 문제인지만 말한다."""


class AiCallError(Exception):
    """AI 호출 실패. step은 environment·sts·credentials·bedrock·response, code는 AWS 오류 코드나 중단 사유.

    불완전 응답에 usage가 있었으면 토큰 수를 담아 정산에 쓴다(5.4). 토큰 수의 뜻은 AiResult와 같다.
    """

    def __init__(
        self,
        step: str,
        code: str,
        *,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        cache_write_tokens: int = 0,
    ) -> None:
        super().__init__(f"{step}: {code}")
        self.step = step
        self.code = code
        self.input_tokens = input_tokens
        self.output_tokens = output_tokens
        self.cache_write_tokens = cache_write_tokens

    @property
    def settlement(self) -> str:
        """원장을 어떻게 끝낼지(API spec 1.4.4). 요청이 Bedrock에 닿지 않았거나 거절(권한·인증 포함)이 확실하면 예약을 푼다."""
        if self.step in ("environment", "sts", "credentials") or (self.step == "bedrock" and self.code in RELEASED_CODES):
            return SETTLE_RELEASED
        if self.input_tokens is not None and self.output_tokens is not None:
            return SETTLE_USAGE
        # 과금 여부를 모르면 과금으로 센다.
        return SETTLE_FALLBACK

    @property
    def retryable(self) -> bool:
        return self.step == "bedrock" and self.code in RETRYABLE_CODES


@dataclass(frozen=True)
class BedrockSettings:
    auth_mode: str = AUTH_OIDC
    region: str = "ap-northeast-1"
    model_id: str = "global.openai.gpt-6-luna"
    role_arn: str | None = None
    # CS Agent 전용 모델·리전(MEG-313). 없으면 model_id·region을 쓴다. E09·퀴즈·꼬리 질문은 늘 기본값이다.
    # Bedrock Marketplace 엔드포인트(예: Upstage Solar)는 엔드포인트 ARN을 모델 ID로 넣는다.
    agent_model_id: str | None = None
    agent_region: str | None = None

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> "BedrockSettings":
        env = os.environ if environ is None else environ
        # .env.example처럼 값이 빈 줄은 설정하지 않은 것으로 본다.
        mode = env.get("AI_AUTH_MODE") or AUTH_OIDC
        if mode not in AUTH_MODES:
            raise AiConfigError(f"AI_AUTH_MODE는 {', '.join(AUTH_MODES)} 중 하나여야 한다")
        if mode == AUTH_OIDC and deployed_outside_vercel(env):
            # 요청에 Vercel 토큰이 없어 시작은 되어도 모든 AI 호출이 실패한다.
            raise AiConfigError("APP_ENV가 stg·prd면 AI_AUTH_MODE에 oidc(기본값)를 쓸 수 없다")

        role_arn = env.get("AWS_ROLE_ARN") or None
        if mode == AUTH_OIDC and not role_arn:
            raise AiConfigError("oidc 모드에는 AWS_ROLE_ARN이 필요하다")
        if mode == AUTH_API_KEY and not env.get(API_KEY_ENV):
            raise AiConfigError(f"api_key 모드에는 {API_KEY_ENV}가 필요하다")

        defaults = cls()
        return cls(
            auth_mode=mode,
            region=env.get("BEDROCK_REGION") or defaults.region,
            model_id=env.get("BEDROCK_MODEL_ID") or defaults.model_id,
            role_arn=role_arn,
            agent_model_id=(env.get(AGENT_MODEL_ENV) or "").strip() or None,
            agent_region=(env.get(AGENT_REGION_ENV) or "").strip() or None,
        )


@dataclass(frozen=True)
class AiResult:
    """input_tokens는 프롬프트 캐시에서 읽거나 캐시에 쓴 토큰까지 더한 전체 입력이다(_usage).

    cache_write_tokens는 그 가운데 캐시에 쓴 토큰이다. 원장 비용에서 웃돈을 붙이는 데만 쓴다.
    """

    text: str
    stop_reason: str
    input_tokens: int | None
    output_tokens: int | None
    cache_write_tokens: int = 0


def _error_code(error: ClientError | BotoCoreError) -> str:
    """메시지에는 ARN이 들어갈 수 있어 코드(또는 예외 종류)만 쓴다."""
    if isinstance(error, ClientError):
        return error.response["Error"]["Code"]
    return type(error).__name__


def _assume_role(settings: BedrockSettings, oidc_token: str) -> dict[str, str]:
    try:
        sts = boto3.client(
            "sts",
            region_name=settings.region,
            config=Config(
                signature_version=UNSIGNED,
                connect_timeout=CONNECT_TIMEOUT_SECONDS,
                read_timeout=STS_TIMEOUT_SECONDS,
                retries=_no_retry(),
            ),
        )
        return sts.assume_role_with_web_identity(
            RoleArn=settings.role_arn,
            RoleSessionName="cs-learning-ai",
            WebIdentityToken=oidc_token,
            DurationSeconds=900,
        )["Credentials"]
    except (ClientError, BotoCoreError) as error:
        raise AiCallError("sts", _error_code(error)) from None


# 태스크 역할의 자격증명. botocore가 만료 전에 새로 받으므로 프로세스에 하나만 둔다.
_task_role_source = None
_task_role_lock = threading.Lock()
_task_role_failed_at = 0.0  # 마지막으로 조회가 실패한 시각(time.monotonic)
# 남은 시간이 이보다 짧으면 botocore가 새로 받을 때까지 모든 요청을 세운다(botocore 기본값과 같다).
MUST_REFRESH_SECONDS = 10 * 60
# 주소가 답하지 않으면 조회 한 번이 실패할 때까지 보통 9초 걸린다(2초 대기와 1초 쉼을 세 번). 다른 요청은 이만큼만 기다린다.
# 첫 시도만 답이 없으면 3초 남짓에 성공하므로 그보다 길게 둔다.
LOOKUP_WAIT_SECONDS = 4


def _must_look_up() -> bool:
    """자격증명이 없거나 만료가 가까워 조회를 기다려야 하는지. 환경변수의 고정 키에는 만료가 없다."""
    if _task_role_source is None:
        return True
    refresh_needed = getattr(_task_role_source, "refresh_needed", None)
    return refresh_needed is not None and refresh_needed(MUST_REFRESH_SECONDS)


def _read_task_role() -> dict[str, str | None]:
    global _task_role_source
    try:
        if _task_role_source is None:
            _task_role_source = boto3.session.Session().get_credentials()
        frozen = _task_role_source.get_frozen_credentials() if _task_role_source else None
    except Exception as error:  # noqa: BLE001 - 응답이 깨졌거나 이미 만료된 값이어도 Bedrock에는 닿지 않았다.
        raise AiCallError("credentials", type(error).__name__) from None
    if frozen is None:
        raise AiCallError("credentials", "NoCredentialsError")
    return {"AccessKeyId": frozen.access_key, "SecretAccessKey": frozen.secret_key, "SessionToken": frozen.token}


def task_role_credentials() -> dict[str, str | None]:
    """실행 환경의 AWS 자격증명을 지금 값으로 읽는다. ECS에서는 컨테이너 주소에서 받은 태스크 역할의 것이다.

    Bedrock을 부르기 전에 따로 읽는다. 그래야 조회 실패가 모델 호출 실패와 섞이지 않고 AI 비용 예약이 풀린다.
    조회가 막히면 요청이 한 줄로 서서 스레드를 다 쓸 수 있다. 그래서 한 번에 하나만 조회하고, 나머지는 잠깐만 기다린다.
    기다리던 조회가 실패하면 그 실패를 함께 받는다. 그 뒤에 온 요청은 새로 조회하므로 주소가 돌아오면 바로 된다.
    """
    global _task_role_failed_at
    if not _must_look_up():
        return _read_task_role()
    started = time.monotonic()
    if not _task_role_lock.acquire(timeout=LOOKUP_WAIT_SECONDS):
        raise AiCallError("credentials", "LookupBusy")
    try:
        if _task_role_failed_at > started:
            raise AiCallError("credentials", "LookupFailed")
        try:
            return _read_task_role()
        except AiCallError:
            _task_role_failed_at = time.monotonic()
            raise
    finally:
        _task_role_lock.release()


def is_staging_preview(environ: Mapping[str, str] | None = None) -> bool:
    """staging 브랜치의 Preview 배포인지. Vercel 시스템 환경변수로 판단한다.

    사용자 지정 환경도 VERCEL_ENV가 preview이고 이름은 VERCEL_TARGET_ENV에 들어가므로, 그것도 확인한다.
    """
    env = os.environ if environ is None else environ
    return (
        env.get("VERCEL_ENV") == "preview"
        and (env.get("VERCEL_TARGET_ENV") or "preview") == "preview"
        and env.get("VERCEL_GIT_COMMIT_REF") == STAGING_BRANCH
    )


def ai_allowed_in_environment(environ: Mapping[str, str] | None = None) -> bool:
    """이 배포에서 AI를 불러도 되는지. VERCEL·VERCEL_ENV·VERCEL_GIT_COMMIT_REF는 Vercel이 런타임에 넣는다.

    운영·vercel dev·로컬(Vercel 밖)은 허용하고, Preview는 staging 브랜치만 허용한다.
    Vercel 위(VERCEL 있음)인데 VERCEL_ENV가 없거나 모르는 값이면 막는다.
    """
    env = os.environ if environ is None else environ
    vercel_env = env.get("VERCEL_ENV") or ""
    if not vercel_env:
        return not env.get("VERCEL")
    if vercel_env in ("production", "development"):
        return True
    return is_staging_preview(env)


def ensure_ready(settings: BedrockSettings, oidc_token: str | None = None) -> None:
    """AWS에 요청하기 전에 알 수 있는 실패를 낸다. 원장 예약 전에 불러 행 없이 끝나게 한다(1.4.4)."""
    if not ai_allowed_in_environment():
        raise AiCallError("environment", "BlockedEnvironment")
    if settings.auth_mode == AUTH_OIDC and not oidc_token:
        raise AiConfigError("oidc 모드에는 요청의 OIDC 토큰이 필요하다")


def _runtime_config(**kwargs) -> Config:
    return Config(
        connect_timeout=CONNECT_TIMEOUT_SECONDS, read_timeout=CALL_TIMEOUT_SECONDS, retries=_no_retry(), **kwargs
    )


def make_client(settings: BedrockSettings, oidc_token: str | None = None):
    """설정에 맞는 bedrock-runtime 클라이언트를 만든다."""
    # 어느 인증 방식이든 AWS에 요청하기 전에 막는다.
    ensure_ready(settings, oidc_token)
    if settings.auth_mode == AUTH_API_KEY:
        # boto3가 환경변수의 키를 읽어 Bearer 인증을 고른다.
        return boto3.client("bedrock-runtime", region_name=settings.region, config=_runtime_config())

    if settings.auth_mode == AUTH_TASK_ROLE:
        credentials = task_role_credentials()
    else:
        credentials = _assume_role(settings, oidc_token)
    return boto3.client(
        "bedrock-runtime",
        region_name=settings.region,
        aws_access_key_id=credentials["AccessKeyId"],
        aws_secret_access_key=credentials["SecretAccessKey"],
        aws_session_token=credentials["SessionToken"],
        # AWS_BEARER_TOKEN_BEDROCK이 환경에 남아 있으면 boto3가 Bearer를 우선한다.
        # 서명 방식을 코드로 고정해 oidc·task_role 모드가 키에 끌려가지 않게 한다.
        config=_runtime_config(signature_version="v4"),
    )


def _is_token_count(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _usage(response: Mapping) -> tuple[int | None, int | None, int]:
    """응답의 (전체 입력, 출력, 캐시 쓰기) 토큰 수.

    Converse의 inputTokens는 캐시를 거치지 않은 입력만 센다. 캐시에서 읽은 토큰(cacheReadInputTokens)과
    캐시에 쓴 토큰(cacheWriteInputTokens)은 따로 온다(MEG-164 실측, MEG-275 4-A). 그래서 전체 입력은 셋의 합이다.
    캐시 필드는 선택 항목이라 없으면 0으로 본다. 어느 값이든 음수·정수 아님이면 usage 전체를 모르는 것으로 보고
    (None, None, 0)을 낸다. 원장은 그때 예약액으로 정산한다(원장 check가 0 이상 정수만 받는다).
    """
    usage = response.get("usage")
    if not isinstance(usage, Mapping):
        return None, None, 0
    input_tokens = usage.get("inputTokens")
    output_tokens = usage.get("outputTokens")
    cache_read = usage.get("cacheReadInputTokens", 0)
    cache_write = usage.get("cacheWriteInputTokens", 0)
    if all(_is_token_count(t) for t in (input_tokens, output_tokens, cache_read, cache_write)):
        return input_tokens + cache_read + cache_write, output_tokens, cache_write
    return None, None, 0


_OPENAI_MODEL = re.compile(r"(?:^|[./])openai\.")


def is_openai_model(model_id: str) -> bool:
    """OpenAI 계열 모델 ID인가. 추론 프로필 접두사(global./jp./apac.)와 ARN(…/openai.…)을 포함해도 된다.

    Bedrock Marketplace 엔드포인트 ARN(arn:aws:sagemaker:…:endpoint/…)·application inference profile처럼
    모델 이름이 드러나지 않는 ID는 OpenAI가 아닌 것으로 본다. 그러면 추론 필드를 보내지 않는다.
    """
    return bool(_OPENAI_MODEL.search(model_id))


def model_request_fields(model_id: str, effort: str) -> dict | None:
    """모델별 additionalModelRequestFields(MEG-282 PR #229 → MEG-313).

    - OpenAI 계열: 지금처럼 추론 강도를 늘 명시한다({"reasoning": {"effort": ...}}).
    - 그 밖(Solar·Claude 등): 이 필드는 OpenAI 전용이라 보내지 않는다. 추론을 켜는 방법이 모델마다 달라
      effort가 none이 아니면 설정 오류로 막는다(조용히 추론 없이 부르지 않는다).
    """
    if is_openai_model(model_id):
        return {"reasoning": {"effort": effort}}
    if effort != "none":
        raise AiConfigError("OpenAI가 아닌 모델에는 추론 강도(effort)를 설정할 수 없다")
    return None


def converse_text(
    client,
    settings: BedrockSettings,
    prompt: str,
    *,
    max_tokens: int,
    effort: str = "none",
) -> AiResult:
    """텍스트 한 번 묻고 답을 받는다. 추론 강도와 maxTokens는 호출마다 명시한다.

    모델은 settings.model_id다. kind별 모델(CS Agent 전용)은 호출하는 쪽이 settings를 바꿔 넘긴다(ai_ledger).
    """
    request: dict = {
        "modelId": settings.model_id,
        "messages": [{"role": "user", "content": [{"text": prompt}]}],
        "inferenceConfig": {"maxTokens": max_tokens},
    }
    fields = model_request_fields(settings.model_id, effort)
    if fields is not None:
        request["additionalModelRequestFields"] = fields
    try:
        response = client.converse(**request)
    except (ClientError, BotoCoreError) as error:
        raise AiCallError("bedrock", _error_code(error)) from None

    stop_reason = response.get("stopReason") or ""
    input_tokens, output_tokens, cache_write_tokens = _usage(response)
    usage = {"input_tokens": input_tokens, "output_tokens": output_tokens, "cache_write_tokens": cache_write_tokens}
    message = (response.get("output") or {}).get("message") or {}
    blocks = message.get("content")
    # content 자체가 없는 응답도 불완전 응답과 같게 502로 끝낸다(1.4.4). usage가 있으면 정산에 쓴다.
    if not isinstance(blocks, list):
        raise AiCallError("response", "NoContent", **usage)
    # text가 문자열이 아닌 블록(null 등)은 버린다. 이런 응답을 예외(500)가 아니라 불완전 응답(502)으로 다룬다.
    text = "".join(
        block["text"] for block in blocks if isinstance(block, Mapping) and isinstance(block.get("text"), str)
    )
    # 응답은 end_turn이고 text가 있을 때만 쓴다. 추론이 예산을 다 쓰면 text 없이 끝난다. 공백뿐인 text도 없는 것이다.
    if stop_reason != "end_turn" or not text.strip():
        raise AiCallError("response", stop_reason or "NoText", **usage)

    # usage가 없으면 토큰 수가 None이다. 원장은 reserved_fallback으로 정산한다(1.4.4).
    return AiResult(text=text, stop_reason=stop_reason, **usage)

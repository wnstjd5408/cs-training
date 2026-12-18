import io
import json
from types import SimpleNamespace

import boto3
import pytest
from botocore.awsrequest import AWSResponse
from botocore.exceptions import ClientError, ConnectTimeoutError

from app import bedrock
from app.bedrock import (
    AiCallError,
    AiConfigError,
    BedrockSettings,
    converse_text,
    is_openai_model,
    make_client,
)

FAKE_KEY = "fake-api-key-for-tests"
FAKE_TOKEN = "fake.oidc.token"
FAKE_CREDENTIALS = {
    "AccessKeyId": "test-access-key-id",
    "SecretAccessKey": "fake-secret",
    "SessionToken": "fake-session",
}
GOOD_RESPONSE = {
    "output": {"message": {"role": "assistant", "content": [{"text": "pong"}]}},
    "stopReason": "end_turn",
    "usage": {"inputTokens": 5, "outputTokens": 2, "totalTokens": 7},
    "metrics": {"latencyMs": 1},
}


def client_error(code: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": "arn:aws:iam::1:role/x"}}, "Op")


class RawBody(io.BytesIO):
    def stream(self, *args, **kwargs):
        yield self.getvalue()


def sent_auth_scheme(client) -> str:
    """네트워크 없이 요청이 어떤 인증 헤더로 나가는지 읽는다."""
    seen = {}

    def before_send(request, **_):
        auth = request.headers.get("Authorization", b"")
        auth = auth.decode() if isinstance(auth, bytes) else auth
        seen["scheme"] = "bearer" if auth.startswith("Bearer") else "sigv4"
        body = json.dumps(GOOD_RESPONSE).encode()
        return AWSResponse(request.url, 200, {}, RawBody(body))

    client.meta.events.register("before-send.bedrock-runtime.Converse", before_send)
    client.converse(modelId="m", messages=[{"role": "user", "content": [{"text": "hi"}]}])
    return seen["scheme"]


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for name in (
        "AI_AUTH_MODE",
        "AWS_ROLE_ARN",
        "AWS_BEARER_TOKEN_BEDROCK",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_PROFILE",
        "BEDROCK_REGION",
        "BEDROCK_MODEL_ID",
        "VERCEL",
        "VERCEL_ENV",
        "VERCEL_TARGET_ENV",
        "VERCEL_GIT_COMMIT_REF",
    ):
        monkeypatch.delenv(name, raising=False)


# --- 설정 ---


def test_defaults_to_oidc_and_needs_role_arn():
    with pytest.raises(AiConfigError, match="AWS_ROLE_ARN"):
        BedrockSettings.from_env({})

    settings = BedrockSettings.from_env({"AWS_ROLE_ARN": "role"})

    assert settings.auth_mode == "oidc"
    assert settings.model_id == "global.openai.gpt-6-luna"
    assert settings.region == "ap-northeast-1"


def test_blank_values_from_env_example_use_defaults():
    settings = BedrockSettings.from_env(
        {
            "AI_AUTH_MODE": "",
            "AWS_ROLE_ARN": "role",
            "BEDROCK_REGION": "",
            "BEDROCK_MODEL_ID": "",
            "AWS_BEARER_TOKEN_BEDROCK": "",
        }
    )

    assert settings.auth_mode == "oidc"
    assert settings.region == "ap-northeast-1"
    assert settings.model_id == "global.openai.gpt-6-luna"


def test_api_key_mode_needs_key_in_env():
    with pytest.raises(AiConfigError, match="AWS_BEARER_TOKEN_BEDROCK"):
        BedrockSettings.from_env({"AI_AUTH_MODE": "api_key"})

    settings = BedrockSettings.from_env(
        {"AI_AUTH_MODE": "api_key", "AWS_BEARER_TOKEN_BEDROCK": FAKE_KEY}
    )

    assert settings.auth_mode == "api_key"


def test_unknown_mode_is_rejected():
    with pytest.raises(AiConfigError, match="AI_AUTH_MODE"):
        BedrockSettings.from_env({"AI_AUTH_MODE": "iam_user", "AWS_ROLE_ARN": "role"})


def test_model_id_comes_from_settings():
    settings = BedrockSettings.from_env(
        {"AWS_ROLE_ARN": "role", "BEDROCK_MODEL_ID": "other.model"}
    )

    assert settings.model_id == "other.model"


def test_config_errors_and_settings_do_not_contain_secrets():
    env = {"AI_AUTH_MODE": "api_key", "AWS_BEARER_TOKEN_BEDROCK": FAKE_KEY}
    settings = BedrockSettings.from_env(env)

    assert FAKE_KEY not in repr(settings)
    with pytest.raises(AiConfigError) as error:
        BedrockSettings.from_env({**env, "AI_AUTH_MODE": "bad"})
    assert FAKE_KEY not in str(error.value)


# --- 클라이언트 생성 (두 모드) ---


def test_api_key_client_has_no_explicit_credentials(monkeypatch):
    captured = {}
    monkeypatch.setattr(
        bedrock.boto3, "client", lambda name, **kwargs: captured.update(name=name, **kwargs)
    )

    make_client(BedrockSettings(auth_mode="api_key"))

    config = captured.pop("config")
    assert captured == {"name": "bedrock-runtime", "region_name": "ap-northeast-1"}
    assert (config.read_timeout, config.retries["total_max_attempts"]) == (30, 1)


def test_oidc_client_uses_exchanged_credentials_and_pins_sigv4(monkeypatch):
    clients = []

    def fake_client(name, **kwargs):
        clients.append((name, kwargs))
        if name == "sts":
            return SimpleNamespace(
                assume_role_with_web_identity=lambda **_: {"Credentials": FAKE_CREDENTIALS}
            )
        return "bedrock-client"

    monkeypatch.setattr(bedrock.boto3, "client", fake_client)

    result = make_client(BedrockSettings(role_arn="role"), FAKE_TOKEN)

    assert result == "bedrock-client"
    name, kwargs = clients[-1]
    assert name == "bedrock-runtime"
    assert kwargs["aws_access_key_id"] == FAKE_CREDENTIALS["AccessKeyId"]
    assert kwargs["config"].signature_version == "v4"
    assert (kwargs["config"].read_timeout, kwargs["config"].retries["total_max_attempts"]) == (30, 1)
    sts_config = clients[0][1]["config"]
    assert (sts_config.read_timeout, sts_config.retries["total_max_attempts"]) == (10, 1)


def test_oidc_mode_without_token_is_a_config_error():
    with pytest.raises(AiConfigError):
        make_client(BedrockSettings(role_arn="role"), None)


def test_oidc_exchange_failure_reports_step_and_code_only(monkeypatch):
    def deny(**_):
        raise client_error("AccessDenied")

    sts = SimpleNamespace(assume_role_with_web_identity=deny)
    monkeypatch.setattr(bedrock.boto3, "client", lambda *a, **k: sts)

    with pytest.raises(AiCallError) as error:
        make_client(BedrockSettings(role_arn="role"), FAKE_TOKEN)

    assert (error.value.step, error.value.code) == ("sts", "AccessDenied")
    assert "arn:" not in str(error.value)
    assert FAKE_TOKEN not in str(error.value)


# --- 배포 환경 차단 (MEG-120) ---


BLOCKED_ENVIRONMENTS = [
    # PR 미리보기
    {"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "meg-1-feature"},
    {"VERCEL": "1", "VERCEL_ENV": "preview"},
    {"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": ""},
    {"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "Staging"},
    # staging 브랜치를 따라가는 사용자 지정 환경(VERCEL_ENV는 preview, 이름은 VERCEL_TARGET_ENV)
    {"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_TARGET_ENV": "qa", "VERCEL_GIT_COMMIT_REF": "staging"},
    # Vercel 위인데 VERCEL_ENV가 빠졌거나 모르는 값
    {"VERCEL": "1"},
    {"VERCEL": "1", "VERCEL_ENV": "qa", "VERCEL_GIT_COMMIT_REF": "staging"},
]


@pytest.mark.parametrize("env", BLOCKED_ENVIRONMENTS)
@pytest.mark.parametrize("settings", [BedrockSettings(role_arn="role"), BedrockSettings(auth_mode="api_key")])
def test_pr_preview_is_blocked_before_sts(monkeypatch, env, settings):
    for name, value in env.items():
        monkeypatch.setenv(name, value)

    def no_aws(*args, **kwargs):
        raise AssertionError("blocked environments must not reach AWS")

    monkeypatch.setattr(bedrock.boto3, "client", no_aws)

    with pytest.raises(AiCallError) as error:
        make_client(settings, FAKE_TOKEN)

    assert (error.value.step, error.value.code) == ("environment", "BlockedEnvironment")


@pytest.mark.parametrize(
    "env",
    [
        {},  # 로컬(Vercel 밖)
        {"VERCEL_ENV": "development"},
        {"VERCEL": "1", "VERCEL_ENV": "production", "VERCEL_GIT_COMMIT_REF": "main"},
        {"VERCEL": "1", "VERCEL_ENV": "production"},
        {"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "staging"},
        {"VERCEL": "1", "VERCEL_ENV": "preview", "VERCEL_TARGET_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "staging"},
    ],
)
def test_production_staging_and_local_still_reach_sts(monkeypatch, env):
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    calls = []
    monkeypatch.setattr(bedrock, "_assume_role", lambda *a: calls.append(a) or FAKE_CREDENTIALS)
    monkeypatch.setattr(bedrock.boto3, "client", lambda name, **kwargs: "bedrock-client")

    assert make_client(BedrockSettings(role_arn="role"), FAKE_TOKEN) == "bedrock-client"
    assert len(calls) == 1


def test_environment_check_reads_given_mapping():
    assert bedrock.ai_allowed_in_environment({}) is True
    assert bedrock.ai_allowed_in_environment({"VERCEL": "1"}) is False
    assert bedrock.ai_allowed_in_environment({"VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "staging"}) is True
    assert bedrock.ai_allowed_in_environment({"VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": "Staging"}) is False
    assert bedrock.is_staging_preview({"VERCEL_ENV": "production", "VERCEL_GIT_COMMIT_REF": "staging"}) is False


# --- 인증 헤더 (실제 boto3, 네트워크 없음) ---


def test_api_key_mode_sends_bearer(monkeypatch):
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", FAKE_KEY)

    client = make_client(BedrockSettings(auth_mode="api_key"))

    assert sent_auth_scheme(client) == "bearer"


def test_oidc_mode_signs_with_sigv4_even_if_api_key_env_is_left_set(monkeypatch):
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", FAKE_KEY)
    monkeypatch.setattr(bedrock, "_assume_role", lambda *a: FAKE_CREDENTIALS)

    client = make_client(BedrockSettings(role_arn="role"), FAKE_TOKEN)

    assert sent_auth_scheme(client) == "sigv4"


def test_plain_boto3_would_pick_bearer_over_explicit_keys(monkeypatch):
    """코드로 서명 방식을 고정하지 않으면 키가 이긴다. 위 고정 코드가 필요한 이유."""
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", FAKE_KEY)
    client = boto3.client(
        "bedrock-runtime",
        region_name="ap-northeast-1",
        aws_access_key_id="test-access-key-id",
        aws_secret_access_key="fake-secret",
    )

    assert sent_auth_scheme(client) == "bearer"


# --- 호출 결과 (두 모드가 같은 코드·같은 형식) ---


def test_converse_returns_text_stop_reason_and_tokens():
    """두 인증 방식은 make_client만 다르고 결과는 converse_text 하나가 만든다(클라이언트 차이는 위 시험들)."""
    result = converse_text(
        SimpleNamespace(converse=lambda **_: GOOD_RESPONSE), BedrockSettings(auth_mode="api_key"), "ping", max_tokens=50
    )

    assert (result.text, result.stop_reason, result.input_tokens, result.output_tokens) == (
        "pong",
        "end_turn",
        5,
        2,
    )


def test_converse_passes_model_limits_and_reasoning_effort():
    seen = {}

    def converse(**kwargs):
        seen.update(kwargs)
        return GOOD_RESPONSE

    settings = BedrockSettings(auth_mode="api_key", model_id="global.openai.other-model")
    converse_text(SimpleNamespace(converse=converse), settings, "ping", max_tokens=40, effort="low")

    assert seen["modelId"] == "global.openai.other-model"
    assert seen["inferenceConfig"] == {"maxTokens": 40}
    assert seen["additionalModelRequestFields"] == {"reasoning": {"effort": "low"}}


# --- MEG-313: 모델별 요청 필드와 CS Agent 전용 모델·리전 ---

SOLAR_ARN = "arn:aws:sagemaker:ap-northeast-2:111122223333:endpoint/owner-solar-mini-quant"


@pytest.mark.parametrize(
    ("model", "openai"),
    [("global.openai.gpt-6-luna", True), ("openai.gpt-6-luna", True), ("jp.openai.x", True),
     ("arn:aws:bedrock:ap-northeast-1:1:inference-profile/global.openai.gpt-6-luna", True),
     ("arn:aws:bedrock:ap-northeast-1::foundation-model/openai.gpt-oss-120b-1:0", True),
     (SOLAR_ARN, False), ("global.anthropic.claude-sonnet-5", False), ("amazon.nova-2-lite-v1:0", False),
     ("openaix.model", False), ("nopenai.model", False)],
)
def test_openai_models_are_recognised_with_any_profile_prefix(model, openai):
    assert is_openai_model(model) is openai


def test_a_marketplace_endpoint_gets_no_reasoning_field_and_rejects_an_effort():
    seen = {}

    def converse(**kwargs):
        seen.clear()
        seen.update(kwargs)
        return GOOD_RESPONSE

    solar = BedrockSettings(auth_mode="api_key", model_id=SOLAR_ARN)
    converse_text(SimpleNamespace(converse=converse), solar, "ping", max_tokens=40, effort="none")
    assert seen["modelId"] == SOLAR_ARN
    # 키 자체가 없어야 한다(빈 객체도 보내지 않는다).
    assert "additionalModelRequestFields" not in seen
    with pytest.raises(AiConfigError):
        converse_text(SimpleNamespace(converse=converse), solar, "ping", max_tokens=40, effort="low")
    # 기본 모델(OpenAI)은 지금처럼 추론 필드를 보낸다.
    converse_text(SimpleNamespace(converse=converse), BedrockSettings(auth_mode="api_key"), "ping", max_tokens=40)
    assert seen["additionalModelRequestFields"] == {"reasoning": {"effort": "none"}}


def test_agent_model_and_region_come_from_their_own_env_and_default_to_none():
    base = {"AI_AUTH_MODE": "api_key", "AWS_BEARER_TOKEN_BEDROCK": "test-only"}
    plain = BedrockSettings.from_env(base)
    assert plain.agent_model_id is None and plain.agent_region is None
    blank = BedrockSettings.from_env({**base, "BEDROCK_AGENT_MODEL_ID": "  ", "BEDROCK_AGENT_REGION": " "})
    assert blank.agent_model_id is None and blank.agent_region is None
    settings = BedrockSettings.from_env(
        {**base, "BEDROCK_AGENT_MODEL_ID": SOLAR_ARN, "BEDROCK_AGENT_REGION": "ap-northeast-2"}
    )
    assert (settings.agent_model_id, settings.agent_region) == (SOLAR_ARN, "ap-northeast-2")
    assert (settings.model_id, settings.region) == ("global.openai.gpt-6-luna", "ap-northeast-1")


# --- 실패 경로 (만료·무효 키 포함) ---


@pytest.mark.parametrize(
    "code", ["ExpiredTokenException", "UnrecognizedClientException", "AccessDeniedException"]
)
def test_bad_or_expired_key_fails_with_code_only(code):
    def deny(**_):
        raise client_error(code)

    with pytest.raises(AiCallError) as error:
        converse_text(
            SimpleNamespace(converse=deny),
            BedrockSettings(auth_mode="api_key"),
            "ping",
            max_tokens=50,
        )

    assert (error.value.step, error.value.code) == ("bedrock", code)
    assert "arn:" not in str(error.value)
    assert error.value.__cause__ is None


def test_network_errors_report_the_exception_type():
    def timeout(**_):
        raise ConnectTimeoutError(endpoint_url="https://bedrock-runtime.example")

    with pytest.raises(AiCallError) as error:
        converse_text(
            SimpleNamespace(converse=timeout),
            BedrockSettings(auth_mode="api_key"),
            "ping",
            max_tokens=50,
        )

    assert error.value.code == "ConnectTimeoutError"
    assert "example" not in str(error.value)


def test_truncated_or_empty_answers_are_not_used():
    truncated = {
        "output": {"message": {"role": "assistant", "content": [{"reasoningContent": {}}]}},
        "stopReason": "max_tokens",
    }

    with pytest.raises(AiCallError) as error:
        converse_text(
            SimpleNamespace(converse=lambda **_: truncated),
            BedrockSettings(auth_mode="api_key"),
            "ping",
            max_tokens=20,
        )

    assert (error.value.step, error.value.code) == ("response", "max_tokens")


# --- 응답 모양과 원장 정산 분류 (MEG-86, API spec 1.4.4) ---


def converse_once(response):
    return converse_text(
        SimpleNamespace(converse=lambda **_: response),
        BedrockSettings(auth_mode="api_key"),
        "ping",
        max_tokens=20,
    )


def test_missing_content_is_a_response_error_with_usage_not_a_key_error():
    with pytest.raises(AiCallError) as error:
        converse_once({"stopReason": "end_turn", "usage": {"inputTokens": 7, "outputTokens": 0}})

    assert (error.value.step, error.value.code) == ("response", "NoContent")
    assert (error.value.input_tokens, error.value.output_tokens) == (7, 0)
    assert error.value.settlement == "usage"


def test_incomplete_answer_keeps_usage_for_settlement():
    truncated = {
        "output": {"message": {"content": [{"reasoningContent": {}}]}},
        "stopReason": "max_tokens",
        "usage": {"inputTokens": 12, "outputTokens": 20},
    }

    with pytest.raises(AiCallError) as error:
        converse_once(truncated)

    assert (error.value.input_tokens, error.value.output_tokens) == (12, 20)
    assert error.value.settlement == "usage"
    assert error.value.retryable is False


def test_null_or_non_text_blocks_are_ignored_not_an_exception():
    response = {
        "output": {"message": {"content": [{"text": None}, "x", {"text": "pong"}, {"text": 3}]}},
        "stopReason": "end_turn",
    }

    assert converse_once(response).text == "pong"
    with pytest.raises(AiCallError) as error:
        converse_once({**response, "output": {"message": {"content": [{"text": None}]}}})
    assert (error.value.step, error.value.code) == ("response", "end_turn")


def test_success_without_usage_returns_no_token_counts():
    result = converse_once({"output": {"message": {"content": [{"text": "pong"}]}}, "stopReason": "end_turn"})

    assert (result.text, result.input_tokens, result.output_tokens) == ("pong", None, None)


@pytest.mark.parametrize("usage", [{"inputTokens": -1, "outputTokens": 2}, {"inputTokens": "5"}, "x"])
def test_malformed_usage_is_treated_as_missing(usage):
    result = converse_once({**GOOD_RESPONSE, "usage": usage})

    assert (result.input_tokens, result.output_tokens) == (None, None)


# --- 프롬프트 캐시 토큰 (MEG-275 4-A) ---
# Converse의 inputTokens는 캐시를 거치지 않은 입력만 센다. 아래 값은 실측 모양을 따른다.
# MEG-236 AC-5·MEG-275 L1의 agent 행은 inputTokens가 2였다. MEG-164 Luna 실측 가운데 v8 6회 실행은 일반 12 + 캐시 쓰기 8,272,
# r3 90회 실행은 일반 180 + 캐시 쓰기 42,732 + 캐시 읽기 99,555였다(둘 다 Converse usage 합계).


def test_usage_without_cache_fields_is_unchanged():
    result = converse_once(GOOD_RESPONSE)

    assert (result.input_tokens, result.output_tokens, result.cache_write_tokens) == (5, 2, 0)


def test_zero_cache_fields_match_a_response_without_them():
    usage = {**GOOD_RESPONSE["usage"], "cacheReadInputTokens": 0, "cacheWriteInputTokens": 0}

    result = converse_once({**GOOD_RESPONSE, "usage": usage})

    assert (result.input_tokens, result.output_tokens, result.cache_write_tokens) == (5, 2, 0)


@pytest.mark.parametrize(
    ("cache", "total_input", "cache_write"),
    [
        ({"cacheReadInputTokens": 3104}, 3106, 0),
        ({"cacheWriteInputTokens": 8272}, 8274, 8272),
        ({"cacheReadInputTokens": 3000, "cacheWriteInputTokens": 400}, 3402, 400),
    ],
)
def test_cache_tokens_are_added_to_input(cache, total_input, cache_write):
    usage = {"inputTokens": 2, "outputTokens": 180, "totalTokens": 182 + sum(cache.values()), **cache}

    result = converse_once({**GOOD_RESPONSE, "usage": usage})

    assert (result.input_tokens, result.output_tokens, result.cache_write_tokens) == (
        total_input,
        180,
        cache_write,
    )


@pytest.mark.parametrize(
    "cache",
    [
        {"cacheReadInputTokens": -1},
        {"cacheWriteInputTokens": "8"},
        {"cacheReadInputTokens": None},
        {"cacheWriteInputTokens": True},
        {"cacheReadInputTokens": 1.5},
    ],
)
def test_malformed_cache_field_makes_usage_unknown(cache):
    """캐시 몫을 모르면 입력을 작게 잡을 수 있으므로 usage 전체를 모르는 것으로 본다(예약액 정산)."""
    result = converse_once({**GOOD_RESPONSE, "usage": {**GOOD_RESPONSE["usage"], **cache}})

    assert (result.input_tokens, result.output_tokens, result.cache_write_tokens) == (None, None, 0)


def test_cache_fields_without_input_or_output_tokens_are_unknown():
    result = converse_once({**GOOD_RESPONSE, "usage": {"outputTokens": 3, "cacheReadInputTokens": 900}})

    assert (result.input_tokens, result.output_tokens) == (None, None)


def test_incomplete_answer_keeps_cache_tokens_for_settlement():
    truncated = {
        "output": {"message": {"content": [{"reasoningContent": {}}]}},
        "stopReason": "max_tokens",
        "usage": {"inputTokens": 2, "outputTokens": 1500, "cacheReadInputTokens": 700, "cacheWriteInputTokens": 50},
    }

    with pytest.raises(AiCallError) as error:
        converse_once(truncated)

    assert (error.value.input_tokens, error.value.output_tokens, error.value.cache_write_tokens) == (752, 1500, 50)
    assert error.value.settlement == "usage"


@pytest.mark.parametrize(
    ("step", "code", "settlement", "retryable"),
    [
        ("environment", "BlockedEnvironment", "released", False),
        ("sts", "AccessDenied", "released", False),
        ("sts", "ReadTimeoutError", "released", False),
        ("bedrock", "AccessDeniedException", "released", False),
        ("bedrock", "ValidationException", "released", False),
        ("bedrock", "ResourceNotFoundException", "released", False),
        ("bedrock", "ThrottlingException", "released", True),
        # 요청이 서버에 닿기 전에 끝난 연결 실패는 과금될 수 없다(MEG-145)
        ("bedrock", "ConnectTimeoutError", "released", True),
        ("bedrock", "EndpointConnectionError", "released", True),
        # 인증 거절은 모델이 실행되지 않았다(MEG-145)
        ("bedrock", "UnrecognizedClientException", "released", False),
        ("bedrock", "ExpiredTokenException", "released", False),
        ("bedrock", "InvalidSignatureException", "released", False),
        ("bedrock", "InvalidClientTokenId", "released", False),
        ("bedrock", "IncompleteSignature", "released", False),
        ("bedrock", "RequestExpired", "released", False),
        ("bedrock", "NotAuthorized", "released", False),
        # 서명 단계에서 끝나 요청이 나가지 않는다(api_key 모드에서 키가 없을 때)
        ("bedrock", "NoCredentialsError", "released", False),
        # 요청이 나갔을 수 있으면 과금으로 센다
        ("bedrock", "ReadTimeoutError", "reserved_fallback", True),
        ("bedrock", "ConnectionClosedError", "reserved_fallback", True),
        ("bedrock", "ModelTimeoutException", "reserved_fallback", True),
        ("bedrock", "InternalServerException", "reserved_fallback", True),
        ("bedrock", "ServiceUnavailableException", "reserved_fallback", True),
        ("bedrock", "SomethingNew", "reserved_fallback", False),
        ("response", "max_tokens", "reserved_fallback", False),
    ],
)
def test_failure_classification(step, code, settlement, retryable):
    error = AiCallError(step, code)

    assert (error.settlement, error.retryable) == (settlement, retryable)


def test_botocore_does_not_retry_on_its_own(monkeypatch):
    """스로틀링을 흉내 내도 botocore는 한 번만 보낸다. 다시 부르는 것은 앱(ai_ledger)의 몫이다."""
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", FAKE_KEY)
    client = make_client(BedrockSettings(auth_mode="api_key"))
    sent = []

    def throttled(request, **_):
        sent.append(request.url)
        body = json.dumps({"message": "slow down"}).encode()
        return AWSResponse(
            request.url, 429, {"x-amzn-ErrorType": "ThrottlingException:http://internal"}, RawBody(body)
        )

    client.meta.events.register("before-send.bedrock-runtime.Converse", throttled)

    with pytest.raises(AiCallError) as error:
        converse_text(client, BedrockSettings(auth_mode="api_key"), "ping", max_tokens=20)

    assert error.value.code == "ThrottlingException"
    assert len(sent) == 1

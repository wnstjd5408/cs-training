"""CS Agent 웹 검색 호출 (MEG-389, 웹 근거 답변 API spec v0.3 2.2·2.4·6·8절). AWS를 부르지 않는다."""

import time
from types import SimpleNamespace

import boto3
import pytest
from botocore.stub import Stubber

from app import agent_web_search as web
from app.agent_web_filter import ALLOWED_HOSTS


def make_boto_client():
    """가짜 자격증명으로 만든 실제 SDK 클라이언트. 만들기만 하고 요청은 보내지 않는다."""
    return boto3.session.Session().client(
        "bedrock-agentcore",
        region_name="ap-northeast-1",
        aws_access_key_id="test",
        aws_secret_access_key="test",
    )


# --- SDK (boto3 하한) ---


def test_the_pinned_sdk_has_the_search_call_with_every_field_we_send():
    """boto3 1.43.125까지는 InvokeWebSearch가 없고, 1.44.10까지는 userLocation이 없다."""
    client = make_boto_client()
    assert callable(client.invoke_web_search)
    assert client.meta.endpoint_url == "https://bedrock-agentcore.ap-northeast-1.amazonaws.com"
    members = client.meta.service_model.operation_model("InvokeWebSearch").input_shape.members
    assert {"webSearchId", "searchQuery", "maxResults", "filters", "userLocation"} <= set(members)


def results_response(count=2):
    text = "The load balancer is the single point of contact for clients and it distributes the traffic to the targets."
    return {"results": [{"title": f"T{n}", "url": f"https://docs.aws.amazon.com/{n}", "text": text} for n in range(count)]}


@pytest.fixture
def task_role(monkeypatch):
    for name in ("VERCEL", "VERCEL_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(web, "BedrockSettings", SimpleNamespace(from_env=lambda: SimpleNamespace(auth_mode="task_role")))
    monkeypatch.setattr(
        web, "task_role_credentials", lambda: {"AccessKeyId": "a", "SecretAccessKey": "s", "SessionToken": "t"}
    )


def test_the_request_is_accepted_by_the_real_sdk_model(task_role, monkeypatch):
    """요청 모양을 실제 SDK 모델로 검사한다(Stubber). 네트워크로 나가지 않는다."""
    client = make_boto_client()
    query = "가" * 200
    with Stubber(client) as stub:
        stub.add_response("invoke_web_search", results_response(), {
            "webSearchId": "web-search.v1", "searchQuery": query, "maxResults": 10,
            "filters": {"domainFilter": {"include": list(web.INCLUDE_DOMAINS)}}, "userLocation": {"country": "KR"},
        })
        monkeypatch.setattr(web, "_boto_client", lambda credentials, remaining: client)
        assert len(web.agentcore_web_search(query, time.monotonic() + 5)) == 2
        stub.assert_no_pending_responses()
    assert len(web.INCLUDE_DOMAINS) == len(set(web.INCLUDE_DOMAINS)) == 19
    # 부탁한 사이트마다 받을 수 있는 호스트가 있고, 허용 호스트는 모두 부탁한 사이트 안에 있다.
    for host in ALLOWED_HOSTS:
        assert any(host == site or host.endswith("." + site) for site in web.INCLUDE_DOMAINS), host


def test_the_client_is_tokyo_without_retries_and_within_the_remaining_time():
    client = web._boto_client({"AccessKeyId": "a", "SecretAccessKey": "s", "SessionToken": "t"}, 3.0)
    assert client.meta.region_name == "ap-northeast-1"
    config = client.meta.config
    assert config.retries["total_max_attempts"] == 1
    assert config.connect_timeout == 1.0 and config.read_timeout == 3.0


@pytest.mark.parametrize(
    "code, reason",
    [("AccessDeniedException", "access_denied"), ("ThrottlingException", "throttled"),
     ("ResourceNotFoundException", "not_found"), ("ValidationException", "error"), ("InternalServerException", "error")],
)
def test_aws_errors_keep_only_the_code(task_role, monkeypatch, code, reason):
    client = make_boto_client()
    with Stubber(client) as stub:
        stub.add_client_error("invoke_web_search", code, "비밀 질문 https://secret.example")
        monkeypatch.setattr(web, "_boto_client", lambda credentials, remaining: client)
        with pytest.raises(web.WebSearchFailed) as raised:
            web.agentcore_web_search("비밀 질문", time.monotonic() + 5)
    assert (raised.value.reason, raised.value.code) == (reason, code)
    assert "비밀" not in str(raised.value) and raised.value.__suppress_context__


def test_no_client_is_made_without_the_task_role_or_time_or_in_a_preview(task_role, monkeypatch):
    def fail(*args):
        raise AssertionError("AWS 클라이언트를 만들었다")

    monkeypatch.setattr(web, "_boto_client", fail)
    with pytest.raises(web.WebSearchFailed, match="timeout"):
        web.agentcore_web_search("q", time.monotonic())
    monkeypatch.setattr(web, "BedrockSettings", SimpleNamespace(from_env=lambda: SimpleNamespace(auth_mode="api_key")))
    with pytest.raises(web.WebSearchFailed, match="config_missing"):
        web.agentcore_web_search("q", time.monotonic() + 5)
    monkeypatch.setenv("VERCEL_ENV", "preview")
    with pytest.raises(web.WebSearchFailed, match="config_missing"):
        web.agentcore_web_search("q", time.monotonic() + 5)


@pytest.mark.parametrize("response", [{}, {"results": None}, {"results": "x"}, None])
def test_a_response_of_another_shape_is_a_failure(task_role, monkeypatch, response):
    monkeypatch.setattr(
        web, "_boto_client", lambda credentials, remaining: SimpleNamespace(invoke_web_search=lambda **kwargs: response)
    )
    with pytest.raises(web.WebSearchFailed, match="invalid_response"):
        web.agentcore_web_search("q", time.monotonic() + 5)


# --- 검색할지 정하기 (AC-2, spec 2.2절 1~4번) ---


@pytest.fixture
def deployed(monkeypatch):
    for name in ("VERCEL", "VERCEL_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AI_AUTH_MODE", "task_role")
    monkeypatch.setenv(web.WEB_SEARCH_ENV, "1")


@pytest.mark.parametrize("env", [
    {"AI_AUTH_MODE": "api_key", "AWS_BEARER_TOKEN_BEDROCK": "x"}, {"AI_AUTH_MODE": "oidc", "AWS_ROLE_ARN": "arn:x"},
    {"AI_AUTH_MODE": ""}, {"AI_AUTH_MODE": "unknown"}, {"VERCEL": "1"}, {"VERCEL": "1", "VERCEL_ENV": "preview"},
])
def test_a_deployment_that_cannot_call_the_search_is_unavailable(deployed, monkeypatch, env):
    assert web.web_search_available() is True
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    assert web.web_search_available() is False
    assert web.plan_search(origin="none", kind="free", question="DNS란?").skip == "unavailable"


@pytest.mark.parametrize("value, on", [("1", True), (" TRUE ", True), ("yes", True), ("on", True), ("", False),
                                        ("0", False), ("enabled", False), ("켜기", False)])
def test_only_the_known_values_turn_the_flag_on(monkeypatch, value, on):
    monkeypatch.setenv(web.WEB_SEARCH_ENV, value)
    assert web.web_search_enabled() is on


def test_skip_reasons_are_checked_in_the_order_of_the_spec(deployed, monkeypatch):
    long, mail = "가" * 201, "a@example.com"

    def plan(origin="none", kind="free", question="DNS란?"):
        return web.plan_search(origin=origin, kind=kind, question=question)

    monkeypatch.delenv(web.WEB_SEARCH_ENV)
    assert plan().skip == "unavailable"
    monkeypatch.setenv(web.WEB_SEARCH_ENV, "1")
    assert plan() == web.SearchPlan(query="DNS란?")
    assert plan(kind="suggested") == web.SearchPlan(query="DNS란?")
    assert plan(origin="wiki", kind="preset", question=long).skip == "unavailable"
    assert plan(kind="preset", question=long).skip == "preset"
    assert plan(question=long).skip == "too_long"
    assert plan(question=mail).skip == "empty_query"
    # 200자는 개인정보 형식을 지우기 전의 원문을 코드 포인트로 센다.
    assert plan(question="😀" * 199 + "가").skip is None
    assert plan(question=mail + "가" * 190).skip == "too_long"
    monkeypatch.setenv("CS_AGENT_WIKI_ENABLED", "1")
    assert plan().skip == "unavailable"

"""ECS 태스크 역할 인증 (MEG-340).

실제 boto3로 자격증명을 읽는다. ECS의 자격증명 주소는 이 PC의 작은 HTTP 서버가 흉내 낸다. Bedrock에는 요청이 나가지 않는다.
실제 ECS 태스크 역할과 AWS 권한은 여기서 확인하지 않는다.
"""

import datetime
import json
import logging
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from botocore.awsrequest import AWSResponse
from botocore.utils import ContainerMetadataFetcher
from fastapi import FastAPI

from app import agent_hybrid_search as hybrid
from app import ai_ledger, bedrock
from app.agent_retrieval import NOTE_HYBRID_ENV, get_retriever
from app.bedrock import AiCallError, AiConfigError, BedrockSettings, make_client
from app.common import install_common_layer
from test_agent_hybrid_search import CACHE, ENV, NOTES, QUESTION, FakeAws, FakeSupabase, context, record, text_hash
from test_agent_hybrid_search import USER as USER_SESSION
from test_ai_ledger import BUDGET, USER, FakeStore
from test_bedrock import FAKE_KEY, GOOD_RESPONSE, RawBody, sent_auth_scheme

TASK_ROLE = BedrockSettings(auth_mode="task_role")
# 아래 준비 코드가 SLEEP_TIME을 바꾸기 전의 값
FIRST_RETRY_SECONDS = ContainerMetadataFetcher.TIMEOUT_SECONDS + ContainerMetadataFetcher.SLEEP_TIME
ROLE_ARN = "arn:aws:iam::000000000000:role/secret-role"


class Endpoint:
    """ECS 자격증명 주소. 받은 요청 수를 세고, status가 200이 아니면 역할 ARN이 든 본문으로 실패한다."""

    def __init__(self):
        self.requests = 0
        self.status = 200
        self.lifetime = datetime.timedelta(hours=6)
        self.drop = None
        self.release = None  # Event를 넣으면 set할 때까지 답하지 않는다

    def expire_in(self, minutes: int) -> None:
        """이미 읽은 자격증명의 남은 시간을 바꾼다."""
        bedrock._task_role_source._expiry_time = datetime.datetime.now(datetime.UTC) + datetime.timedelta(minutes=minutes)

    def body(self) -> dict:
        if self.status != 200:
            return {"message": f"cannot assume {ROLE_ARN}"}
        expires = datetime.datetime.now(datetime.UTC) + self.lifetime
        answer = {
            "AccessKeyId": f"key-{self.requests}",
            "SecretAccessKey": f"secret-{self.requests}",
            "Token": f"session-{self.requests}",
            "Expiration": expires.strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        answer.pop(self.drop, None)
        return answer


@pytest.fixture(autouse=True)
def only_the_container_provider(monkeypatch, tmp_path):
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_DEFAULT_PROFILE",
                 "AWS_BEARER_TOKEN_BEDROCK", "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AI_AUTH_MODE",
                 "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
                 "VERCEL", "VERCEL_ENV", "VERCEL_TARGET_ENV", "VERCEL_GIT_COMMIT_REF"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setattr(bedrock, "_task_role_source", None)
    monkeypatch.setattr(bedrock, "_task_role_failed_at", 0.0)
    monkeypatch.setattr(ContainerMetadataFetcher, "SLEEP_TIME", 0)


@pytest.fixture
def endpoint(monkeypatch):
    state = Endpoint()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            state.requests += 1
            if state.release is not None:
                state.release.wait(5)
            body = json.dumps(state.body()).encode()
            self.send_response(state.status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("AWS_CONTAINER_CREDENTIALS_FULL_URI", f"http://127.0.0.1:{server.server_port}/creds")
    yield state
    server.shutdown()
    server.server_close()


def run(store, **kwargs):
    return ai_ledger.run_ai_call(
        store, TASK_ROLE, BUDGET, user_id=USER, kind="explain", request_key="k", prompt="p", **kwargs
    )


# --- 인증 ---


def test_settings_need_no_role_arn_or_key():
    assert BedrockSettings.from_env({"AI_AUTH_MODE": "task_role"}).auth_mode == "task_role"


def test_the_client_signs_with_the_task_role_and_ignores_a_leftover_api_key(monkeypatch, endpoint):
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", FAKE_KEY)

    client = make_client(TASK_ROLE, None)

    credentials = client._request_signer._credentials
    assert (credentials.access_key, credentials.secret_key, credentials.token) == ("key-1", "secret-1", "session-1")
    assert sent_auth_scheme(client) == "sigv4"
    assert (client.meta.config.read_timeout, client.meta.config.retries["total_max_attempts"]) == (30, 1)


def test_credentials_are_reused_until_they_are_about_to_expire(endpoint):
    for _ in range(3):
        make_client(TASK_ROLE)
    assert endpoint.requests == 1

    endpoint.expire_in(5)

    assert bedrock.task_role_credentials()["AccessKeyId"] == "key-2"
    assert endpoint.requests == 2


def test_a_pr_preview_is_blocked_before_the_credentials_are_read(monkeypatch, endpoint):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("VERCEL_ENV", "preview")

    with pytest.raises(AiCallError, match="BlockedEnvironment"):
        make_client(TASK_ROLE)
    assert endpoint.requests == 0


# --- AC-3: 자격증명을 못 읽으면 예약을 풀고 다시 부르지 않는다 ---


def test_a_failed_lookup_releases_the_reservation_without_leaking_the_role(caplog, endpoint):
    caplog.set_level(logging.INFO)
    endpoint.status = 500
    store = FakeStore()

    with pytest.raises(AiCallError) as error:
        run(store)

    assert (error.value.step, error.value.code) == ("credentials", "CredentialRetrievalError")
    assert store.settled == [(101, "released", {})]
    assert "step=credentials code=CredentialRetrievalError" in caplog.text
    assert ROLE_ARN not in caplog.text + str(error.value)



def test_the_next_request_works_as_soon_as_the_endpoint_is_back(endpoint):
    """실패 뒤에 쉬는 시간을 두지 않는다. 퀴즈는 하루 두 번만 시도하므로 회복된 뒤의 실패가 그날 퀴즈를 잃게 한다."""
    endpoint.status = 500
    with pytest.raises(AiCallError):
        make_client(TASK_ROLE)
    endpoint.status = 200

    assert make_client(TASK_ROLE) is not None


def call_in_threads(endpoint, count):
    """count개를 동시에 부르고 끝난 순서대로 결과(키 ID 또는 오류 코드)를 모은다."""
    results = []

    def call():
        try:
            results.append(bedrock.task_role_credentials()["AccessKeyId"])
        except AiCallError as error:
            results.append(error.code)

    threads = [threading.Thread(target=call) for _ in range(count)]
    for thread in threads:
        thread.start()
    return results, threads


def wait_for(condition):
    deadline = time.monotonic() + 10
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert condition()


def test_requests_that_waited_for_a_failed_lookup_share_the_failure(endpoint):
    endpoint.status = 500
    endpoint.release = threading.Event()
    results, threads = call_in_threads(endpoint, 6)
    wait_for(lambda: endpoint.requests == 1)
    time.sleep(0.3)  # 나머지가 잠금 앞에 설 시간
    endpoint.release.set()
    for thread in threads:
        thread.join(10)

    assert sorted(results) == ["CredentialRetrievalError"] + ["LookupFailed"] * 5
    assert endpoint.requests == 3  # 조회 한 번(botocore가 주소를 세 번 부른다)


def test_a_stuck_early_refresh_does_not_hold_the_other_requests(endpoint):
    """만료 10~15분 전에는 한 요청만 새로 받으러 가고 나머지는 지금 자격증명을 바로 쓴다."""
    make_client(TASK_ROLE)
    endpoint.expire_in(12)
    endpoint.release = threading.Event()
    results, threads = call_in_threads(endpoint, 6)

    wait_for(lambda: len(results) == 5)
    assert results == ["key-1"] * 5
    endpoint.release.set()
    for thread in threads:
        thread.join(10)


def test_waiting_requests_outlast_the_first_retry():
    """첫 시도만 답이 없으면 두 번째 시도에 성공한다. 기다리던 요청이 그 직전에 포기하지 않게 한다."""
    assert bedrock.LOOKUP_WAIT_SECONDS > FIRST_RETRY_SECONDS


def test_fixed_keys_without_an_expiry_can_be_read_again(monkeypatch):
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "fixed-key")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "fixed-secret")

    for _ in range(2):
        assert bedrock.task_role_credentials() == {
            "AccessKeyId": "fixed-key", "SecretAccessKey": "fixed-secret", "SessionToken": None
        }


@pytest.mark.parametrize("loaded", [False, True])
def test_a_stuck_lookup_does_not_queue_the_other_requests(monkeypatch, endpoint, loaded):
    """조회 하나가 막혀도 나머지는 정한 시간만 기다리고 끝난다. 조회를 차례로 되풀이하지 않는다."""
    monkeypatch.setattr(bedrock, "LOOKUP_WAIT_SECONDS", 0.2)
    if loaded:
        make_client(TASK_ROLE)
        endpoint.expire_in(5)
    before = endpoint.requests
    endpoint.status = 500
    endpoint.release = threading.Event()
    results, threads = call_in_threads(endpoint, 6)

    wait_for(lambda: len(results) == 5)
    assert results == ["LookupBusy"] * 5  # 조회가 아직 막혀 있는데도 끝났다
    endpoint.release.set()
    for thread in threads:
        thread.join(10)

    assert results[5:] == ["CredentialRetrievalError"]
    assert endpoint.requests - before == 3


def test_an_early_refresh_failure_keeps_working_and_leaves_a_warning(caplog, endpoint):
    """만료 10~15분 전에는 지금 자격증명으로 계속 부른다. 멈추기 전의 유일한 신호이므로 경고는 남긴다."""
    install_common_layer(FastAPI())
    caplog.set_level(logging.INFO)  # 앞선 시험이 로그를 통째로 꺼 두었어도(logging.disable) 다시 켠다
    make_client(TASK_ROLE)
    endpoint.expire_in(12)
    endpoint.status = 500

    assert bedrock.task_role_credentials()["AccessKeyId"] == "key-1"
    assert "Refreshing temporary credentials failed during advisory refresh period" in caplog.text
    assert ROLE_ARN not in caplog.text


@pytest.mark.parametrize(("broken", "code"), [("expired", "RuntimeError"), ("no_key", "KeyError")])
def test_an_unusable_answer_is_a_credentials_failure(endpoint, broken, code):
    if broken == "expired":
        endpoint.lifetime = datetime.timedelta(minutes=-1)
    else:
        endpoint.drop = "AccessKeyId"
    store = FakeStore()

    with pytest.raises(AiCallError) as error:
        run(store)

    assert (error.value.step, error.value.code) == ("credentials", code)
    assert store.settled == [(101, "released", {})]


def test_a_failed_refresh_releases_the_reservation_without_leaking_the_role(caplog, endpoint):
    install_common_layer(FastAPI())  # botocore의 경고를 끄는 곳
    caplog.set_level(logging.INFO)
    make_client(TASK_ROLE)
    endpoint.expire_in(5)
    endpoint.status = 500
    store = FakeStore()

    with pytest.raises(AiCallError) as error:
        run(store)

    assert (error.value.step, error.value.code) == ("credentials", "CredentialRetrievalError")
    assert store.settled == [(101, "released", {})]
    assert ROLE_ARN not in caplog.text


def test_no_credentials_at_all_releases_the_reservation():
    store = FakeStore()

    with pytest.raises(AiCallError) as error:
        run(store)

    assert (error.value.step, error.value.code) == ("credentials", "NoCredentialsError")
    assert store.settled == [(101, "released", {})]


def test_a_call_goes_from_the_credentials_to_the_settled_cost(endpoint):
    store = FakeStore()

    def factory(settings, token):
        client = make_client(settings, token)
        body = json.dumps(GOOD_RESPONSE).encode()
        client.meta.events.register(
            "before-send.bedrock-runtime.Converse", lambda request, **_: AWSResponse(request.url, 200, {}, RawBody(body))
        )
        return client

    assert run(store, client_factory=factory).text == "pong"
    assert [settled[:2] for settled in store.settled] == [(101, "usage")]


# --- AC-2: 노트 의미 검색 ---

NRAG_ENV = {**{name: value for name, value in ENV.items() if name != "AWS_ROLE_ARN"}, "AI_AUTH_MODE": "task_role"}


def search(aws):
    return hybrid.AuroraSemanticSearch(None, environ=NRAG_ENV, client_factory=aws.factory, clock=lambda: 0.0)(QUESTION, 1000.0)


def test_semantic_search_uses_the_task_role_without_a_request_token(endpoint):
    aws = FakeAws(query={"records": [record(1, text_hash(CACHE), 0.6)]})

    assert len(search(aws)) == 1

    assert [service for service, _ in aws.calls] == ["bedrock-runtime", "rds-data"]  # STS를 부르지 않는다
    assert [credentials["SessionToken"] for _, _, credentials, _ in aws.created] == ["session-1", "session-1"]


def test_the_turn_is_recorded_as_hybrid_not_as_the_keyword_fallback(monkeypatch, endpoint):
    aws = FakeAws(query={"records": [record(1, text_hash(CACHE), 0.6)]})
    monkeypatch.setattr(hybrid, "_boto_client", aws.factory)
    for name, value in {**NRAG_ENV, NOTE_HYBRID_ENV: "1"}.items():
        monkeypatch.setenv(name, value)

    retriever = get_retriever(FakeSupabase(NOTES), None)
    found = retriever.retrieve(USER_SESSION, QUESTION, context())

    assert retriever.version == hybrid.RETRIEVAL_VERSION
    assert CACHE in {paragraph.text for paragraph in found}


def test_semantic_search_falls_back_with_the_credential_error_code(endpoint):
    endpoint.status = 500
    aws = FakeAws()

    with pytest.raises(hybrid.SemanticUnavailable) as error:
        search(aws)

    assert (error.value.reason, error.value.step, error.value.code) == ("error", "credentials", "CredentialRetrievalError")
    assert aws.created == []


# --- stg·prd는 oidc로 시작하지 않는다 ---


@pytest.mark.parametrize("env", ["stg", "prd"])
@pytest.mark.parametrize("mode", [None, "", "oidc"])
def test_deployed_environments_refuse_oidc(env, mode):
    values = {"APP_ENV": env, "AWS_ROLE_ARN": ROLE_ARN, **({} if mode is None else {"AI_AUTH_MODE": mode})}

    with pytest.raises(AiConfigError, match="AI_AUTH_MODE") as error:
        BedrockSettings.from_env(values)
    assert ROLE_ARN not in str(error.value)


@pytest.mark.parametrize("env", ["stg", "prd"])
def test_deployed_environments_accept_the_other_modes(env):
    assert BedrockSettings.from_env({"APP_ENV": env, "AI_AUTH_MODE": "task_role"}).auth_mode == "task_role"
    api_key = {"APP_ENV": env, "AI_AUTH_MODE": "api_key", "AWS_BEARER_TOKEN_BEDROCK": FAKE_KEY}
    assert BedrockSettings.from_env(api_key).auth_mode == "api_key"


def test_vercel_and_local_still_default_to_oidc():
    for environment in ({}, {"APP_ENV": "local"}, {"VERCEL": "1", "VERCEL_ENV": "production"}):
        assert BedrockSettings.from_env({**environment, "AWS_ROLE_ARN": "role"}).auth_mode == "oidc"

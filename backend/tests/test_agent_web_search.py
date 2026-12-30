"""CS Agent 웹 검색 호출 (MEG-389, 웹 근거 답변 API spec v0.3 2.2·2.4·6·8절). AWS를 부르지 않는다."""

import boto3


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

"""모든 시험에 공통인 준비.

위키 플래그(CS_AGENT_WIKI_ENABLED, MEG-252)와 웹 검색 플래그(CS_AGENT_WEB_SEARCH_ENABLED, MEG-389)는 기본 꺼짐이다. 개발자 셸에 켜 둔 값이 있어도 시험은 꺼진 상태에서 시작한다.
켠 상태를 보는 시험은 monkeypatch.setenv로 직접 켠다.
실행 환경(APP_ENV, MEG-338)도 개발자 셸의 값을 따르지 않고 없는 상태(local)에서 시작한다.
세션 서명 키(SESSION_SIGNING_KEY, MEG-353)는 셸 값 대신 합성 값으로 고정한다.
"""

import os

import pytest

# 시험 파일이 app.main을 불러올 때는 fixture보다 먼저라서, 셸의 값은 여기서 지운다.
os.environ.pop("APP_ENV", None)
os.environ["SESSION_SIGNING_KEY"] = "synthetic-signing-key-for-all-tests"
# 이미지 저장소(MEG-350)도 정하지 않은 상태(Supabase)에서 시작한다.
os.environ.pop("IMAGE_STORAGE", None)
# 인증 공급자(MEG-360)도 같다. Cognito 값이 셸에 있어도 쓰지 않는다.
for _name in ("AUTH_PROVIDER", "COGNITO_REGION", "COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID"):
    os.environ.pop(_name, None)
# DB 주소(MEG-364)도 정하지 않은 상태(Supabase)에서 시작한다.
for _name in ("DB_REST_URL", "DB_REST_JWT"):
    os.environ.pop(_name, None)
# 점검 모드(MEG-356)가 셸에 켜져 있으면 모든 /api 시험이 503이 된다.
os.environ.pop("MAINTENANCE_MODE", None)

from app.agent_retrieval import WIKI_ENV  # noqa: E402
from app.agent_web_search import WEB_SEARCH_ENV  # noqa: E402


@pytest.fixture(autouse=True)
def _wiki_flag_off(monkeypatch):
    monkeypatch.delenv(WIKI_ENV, raising=False)
    monkeypatch.delenv(WEB_SEARCH_ENV, raising=False)

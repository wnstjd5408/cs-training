"""CS Agent 근거 검색 인터페이스 (MEG-236, 기술 검토 v0.4 4절, API spec v0.2 E29 6단계).

검색은 `retrieve(user, question, context) -> [Paragraph]` 하나로 둔다. 실행 파이프라인(agent_turns)은 이 인터페이스만 안다.

- 앱 기본값은 노트 임시 검색(D1, T3b MEG-237, agent_note_search.NoteRetriever)이다. 위키 플래그(WIKI_ENV, T4c
  MEG-252)를 켜면 위키 검색(agent_wiki_search.WikiRetriever, T4b MEG-251)으로 바꿔 끼운다. 그때 노트는 질문 문맥으로만
  쓰고 근거로 쓰지 않는다(MEG-163 W2). retrieve의 모양과 E32 응답 모양은 바꾸지 않는다(기술 검토 4절).
- 위키 플래그는 기본 꺼짐이다. 켜는 것은 검색 평가 뒤 사람이 정한다(T4d MEG-253, W3). 같은 플래그가 E27 origin wiki와
  위키에서 연 대화(agent_access)도 함께 켜고 끈다. 절차는 docs/deployment-guide.md "CS Agent 위키 플래그" 절에 있다.
- 노트 의미 검색 플래그(NOTE_HYBRID_ENV, MEG-306)를 켜면 노트 검색을 하이브리드(agent_hybrid_search.HybridRetriever,
  키워드 + Aurora 의미 검색)로 바꾼다. 기본 꺼짐이고, 꺼져 있으면 note-keyword-v2 그대로다. 위키 플래그가 켜져 있으면 위키가
  이긴다(기술 검토 T7). 절차는 docs/deployment-guide.md "CS Agent 노트 의미 검색 플래그" 절에 있다.
- NoEvidenceRetriever는 문단을 돌려주지 않는 구현이다(모든 질문이 모델 호출 없이 no_evidence로 끝난다). 시험용 고정 문단
  (FixedRetriever)을 운영에 쓰면 근거 없는 답이 근거 있는 것처럼 보이므로 기본값으로 두지 않는다.
- 검색은 사용자 권한 안에서만 한다(spec 8절 "위키 근거"). 권한 확인은 구현의 책임이다. 파이프라인은 인용 직전에
  출처(노트·위키)를 한 번 더 확인한다(spec E29 9단계).
"""

import logging
import os
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Protocol

from fastapi import Depends, Header

from app.ai_explain import OIDC_HEADER
from app.auth import SessionUser
from app.supabase import SupabaseClient, get_supabase

logger = logging.getLogger("app.agent")

SOURCE_KINDS = ("note", "wiki")

# 위키 플래그(MEG-252). 켜는 값(1·true·yes·on)일 때만 켠다. 빈 값·잘못 쓴 값은 꺼짐이다. 꺼진 쪽이 지금 동작(노트 임시
# 검색, E27 origin wiki 422)이라 잘못 쓴 값이 위키 경로를 열지 않게 한다. 노출 중단(CS_AGENT_DISABLED)과 방향이 반대다.
WIKI_ENV = "CS_AGENT_WIKI_ENABLED"
_ON_VALUES = frozenset({"1", "true", "yes", "on"})


def wiki_enabled() -> bool:
    """위키 플래그가 켜졌는가. 요청마다 환경변수를 읽는다(배포 환경변수를 바꾸고 재배포하면 반영된다)."""
    return os.environ.get(WIKI_ENV, "").strip().lower() in _ON_VALUES


# 노트 의미 검색 플래그(MEG-306). 값 규칙은 위키 플래그와 같다(켜는 값일 때만 켜짐, 기술 검토 T7). 꺼진 쪽이 지금 동작
# (note-keyword-v2)이라 잘못 쓴 값이 AWS 호출 경로를 열지 않게 한다.
NOTE_HYBRID_ENV = "CS_AGENT_NOTE_HYBRID_ENABLED"


def note_hybrid_enabled() -> bool:
    """노트 의미 검색 플래그가 켜졌는가. 요청마다 환경변수를 읽는다."""
    return os.environ.get(NOTE_HYBRID_ENV, "").strip().lower() in _ON_VALUES


@dataclass(frozen=True)
class Paragraph:
    """근거 문단 하나. source_id·revision은 문자열이다(노트는 id·개정, 위키는 `glossary:{term_id}`·사전 개정 번호, MEG-163 W7).

    text는 모델에 보내고 인용 당시 원문(paragraph_snapshot)으로 저장한다. section은 문단이 속한 제목이다.
    웹 발췌(source_kind web, MEG-389)도 이 모양을 쓴다. 검색 구현은 만들지 않고 agent_web_search만 만든다. source_id는 `web:`과
    주소의 SHA-256, revision은 검색한 시각이고, url은 웹에만 있다.
    """

    source_kind: str
    source_id: str
    revision: str
    title: str
    text: str
    section: str | None = None
    url: str | None = None


@dataclass(frozen=True)
class RetrievalContext:
    """검색에 넘기는 대화 문맥. 노트 문맥(selections)은 검증된 근거가 아니다(PRD 4·11절).

    selection_note_ids·selection_texts는 지금 쓰는 선택 문맥(제외하지 않은 것)이다. 노트 근거 기간에는 선택 문맥에 쓰인
    문단을 검색에서 빼는 데 쓸 수 있다(기술 검토 4절 [제안]).
    """

    conversation_id: str
    origin: str
    note_id: int | None
    topic_label: str
    selection_note_ids: tuple[int, ...] = ()
    selection_texts: tuple[str, ...] = ()
    recent_questions: tuple[str, ...] = field(default=())
    # 이 질문에 새로 붙인 선택 문장. selection_texts에도 들어 있다. "이게 무슨 뜻이에요?"가 가리키는 말을 찾는 데 쓴다.
    asked_selection_texts: tuple[str, ...] = ()
    # 선택 문맥의 위치: (노트 id, 저장한 노트 개정, 시작, 끝). selection_texts와 같은 순서다. 노트 근거 기간에 선택 문장이 든
    # 문단을 위치로 빼는 데 쓴다(MEG-237). 모르면 비워 둔다(그때는 원문 포함 여부로 본다).
    selection_spans: tuple[tuple[int, int, int, int], ...] = ()
    # 위키에서 연 대화(origin wiki)가 가리키는 사전 항목. `glossary:{term_id}` 형식이다(MEG-163 W7). 위키 검색
    # (agent_wiki_search)은 이 항목의 문단에 가산점을 준다. 노트 검색은 쓰지 않는다. 모르면 None이다(MEG-251).
    wiki_ref: str | None = None


class Retriever(Protocol):
    # 턴의 실행 기록(ai_turns.retrieval_version)에 남기는 검색 버전. 응답에는 넣지 않는다(spec 9절). 파이프라인은 retrieve
    # 다음에 읽는다. 턴마다 값이 달라지는 구현(하이브리드의 대체 경로)은 인스턴스 속성으로 두고 retrieve에서 정한다.
    version: str
    # 이 구현이 찾는 근거 종류(note·wiki). 문단이 0개여도 retrieve 완료 step 이벤트의 source_kind로 쓴다(spec 6절).
    # 정할 수 없으면 None이고, 그때는 이벤트에 싣지 않는다.
    source_kind: str | None

    def retrieve(self, user: SessionUser, question: str, context: RetrievalContext) -> Sequence[Paragraph]: ...


class NoEvidenceRetriever:
    """근거를 찾지 않는 구현(T3b 전 기본값이었다). E29는 모델을 부르지 않고 no_evidence로 끝난다(spec E29 6단계)."""

    version = "none-v0"
    source_kind = None

    def retrieve(self, user: SessionUser, question: str, context: RetrievalContext) -> Sequence[Paragraph]:
        return ()


class FixedRetriever:
    """시험용 가짜 검색. 질문과 관계없이 정해 둔 문단을 돌려준다. 호출 기록을 남긴다."""

    version = "fixed-test"

    def __init__(
        self,
        paragraphs: Sequence[Paragraph],
        on_retrieve: Callable[[], None] | None = None,
        source_kind: str | None = "note",
    ):
        self.paragraphs = list(paragraphs)
        self.source_kind = source_kind
        self.calls: list[tuple[str, str, RetrievalContext]] = []
        self._on_retrieve = on_retrieve

    def retrieve(self, user: SessionUser, question: str, context: RetrievalContext) -> Sequence[Paragraph]:
        self.calls.append((user.user_id, question, context))
        if self._on_retrieve is not None:
            self._on_retrieve()
        return list(self.paragraphs)


def get_retriever(
    supabase: SupabaseClient = Depends(get_supabase),
    oidc_token: str | None = Header(default=None, alias=OIDC_HEADER, include_in_schema=False),
) -> Retriever:
    """FastAPI 의존성. 위키 플래그가 켜져 있으면 위키 검색, 아니면 공개 노트 검색이다.

    노트 검색은 기본이 키워드(D1)이고, 노트 의미 검색 플래그를 켜면 하이브리드다. 두 플래그가 함께 켜지면 위키가 이기고
    의미 검색 플래그는 무시한다(기술 검토 T7). 검색기는 요청마다 새로 만든다. 시험은 dependency_overrides로 바꾼다.
    """
    # 구현들이 이 모듈의 Paragraph를 쓰므로 순환 import를 피해 여기서 가져온다.
    if wiki_enabled():
        if note_hybrid_enabled():
            logger.info("stage=retrieve note_hybrid_flag=ignored reason=wiki_enabled")
        from app.agent_wiki_search import WikiRetriever

        return WikiRetriever(supabase)
    if note_hybrid_enabled():
        from app.agent_hybrid_search import AuroraSemanticSearch, HybridRetriever

        # 의존성 주입 없이 직접 부르면 oidc_token이 Header 기본값 객체다. 문자열일 때만 쓴다.
        token = oidc_token if isinstance(oidc_token, str) else None
        return HybridRetriever(supabase, AuroraSemanticSearch(token))
    from app.agent_note_search import NoteRetriever

    return NoteRetriever(supabase)

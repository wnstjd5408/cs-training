"""노트 별칭 질문 확장 실험(MEG-306 후보 A′, 2026-12-16) 도구 테스트.

합성 자료와 가짜 Bedrock 클라이언트만 쓴다. 소켓을 막는다. 실제 AWS·모델·DB를 부르지 않는다.
"""

import copy
import json
import socket
from pathlib import Path

import pytest

from evals import note_aliases as na
from evals import note_retrieval as nr
from evals.schema import DatasetError
from tests.test_eval_note_retrieval import (
    CASES,
    SNAPSHOT,
    FakeClient,
    FakeTime,
    approval,
    write_json,
)

ALIAS = nr.ALIAS_QUERY_FORMAT


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def denied(*args, **kwargs):
        raise AssertionError("network forbidden")
    monkeypatch.setattr(socket, "socket", denied)
    monkeypatch.setattr(socket, "create_connection", denied)
    monkeypatch.setattr(socket, "getaddrinfo", denied)


@pytest.fixture
def snapshot():
    return nr.load_snapshot(SNAPSHOT)


@pytest.fixture
def cases():
    return [case for _, case in nr.load_cases(CASES)]


FIXTURE_SHA = na.snapshot_sha256(nr.load_snapshot(SNAPSHOT))


def one_note(body: str) -> dict:
    return {"format": nr.SNAPSHOT_FORMAT, "provenance": "synthetic",
            "notes": [{"id": 1, "revision": 1, "title": "t", "body_markdown": body}]}


def alias_file(pairs=None, **overrides):
    data = {
        "format": na.ALIAS_FORMAT, "provenance": "synthetic", "extract_rule": na.EXTRACT_RULE,
        "source_snapshot_sha256": FIXTURE_SHA, "review_status": "ai_reviewed", "reviewer": "independent-ai-reviewer",
        "pairs": pairs if pairs is not None else [
            {"ko": "IP 주소 범위", "en": "CIDR"},
            {"ko": "유효 시간", "en": "TTL"},
            {"ko": "캐시", "en": "Cache"},
        ],
    }
    data.update(overrides)
    return data


def load(tmp_path: Path, **kwargs):
    # ASCII escapes so that a lone surrogate ("\ud800") can be written and the loader has to reject it.
    path = tmp_path / "aliases.json"
    path.write_text(json.dumps(alias_file(**kwargs), ensure_ascii=True), encoding="utf-8")
    return na.load_aliases(path)


# --- 추출 ---


def test_extract_takes_hangul_english_pairs_from_notes_only():
    snapshot = {"format": nr.SNAPSHOT_FORMAT, "provenance": "synthetic", "notes": [
        {"id": 1, "revision": 1, "title": "운영체제", "body_markdown":
            "문맥 교환(Context Switch)은 비싸다. 시스템 콜 (System Call, syscall)을 부른다.\n"
            "Hypervisor(하이퍼바이저)가 VM을 돌린다. 문맥 교환(Context Switch)이 또 나온다."},
        {"id": 2, "revision": 1, "title": "잡음", "body_markdown":
            "버스(VMBUS.sys)와 이때 필요한 문맥 교환(Context Switch), 그리고 A(B)."},
    ]}
    pairs = na.extract(snapshot)
    found = {(p["ko"], p["en"]): p["count"] for p in pairs}
    # "이때 필요한 문맥 교환": '한'은 명사(권한·제한)도 끝나는 글자라 떼지 않는다. 이런 앞말은 검수에서 거른다.
    # 파일 이름(VMBUS.sys)과 한 글자(A, B)는 뺀다.
    assert found == {("문맥 교환", "Context Switch"): 2, ("필요한 문맥 교환", "Context Switch"): 1,
                     ("시스템 콜", "System Call"): 1, ("하이퍼바이저", "Hypervisor"): 1}
    assert pairs[0] == {"ko": "문맥 교환", "en": "Context Switch", "count": 2}  # 많이 나온 쌍이 먼저
    assert na.extract(copy.deepcopy(snapshot)) == pairs  # 같은 스냅숏이면 같은 결과


@pytest.mark.parametrize(
    ("body", "pair"),
    [
        # 앞 낱말이 조사로 끝나면 떼어 낸다(리뷰 지적: 운영체제는 문맥 교환).
        ("운영체제는 문맥 교환(Context Switch)을 한다", ("문맥 교환", "Context Switch")),
        # 괄호 바로 앞 3낱말까지만 본다. 앞 문장이 길어도 쌍을 잃지 않는다.
        ("커널이 프로세스를 바꾸는 문맥 교환(Context Switch)", ("문맥 교환", "Context Switch")),
        # 한영이 섞인 용어는 통째로 잡는다(리뷰 지적: IP 주소 → 주소).
        ("목적지 IP 주소(IP Address)를 본다", ("IP 주소", "IP Address")),
        # 영문이 앞이면 앞의 불용어를 뗀다(리뷰 지적: using the Context Switch).
        ("using the Context Switch(문맥 교환) here", ("문맥 교환", "Context Switch")),
        # 굵게 표시가 낱말 앞에 붙어도 낱말이다(**시스템 콜**(System Call) → 시스템 콜, 콜이 아니다).
        ("커널에 **시스템 콜**(System Call)을 보낸다", ("시스템 콜", "System Call")),
        ("핵심은 **운영체제(OS)**다", ("운영체제", "OS")),
        # 링크 괄호와 줄바꿈 없는 공백(NBSP)도 낱말 경계다(\xa0[인공 지능(AI) → 인공 지능, 지능이 아니다).
        ("다음은\xa0[인공 지능(AI)](https://example.com) 이야기", ("인공 지능", "AI")),
        # 명사도 흔히 끝나는 글자(도·한·로·의)는 조사로 보지 않는다(2차 리뷰 지적: 속도 제한 → 제한).
        ("API에 속도 제한(Rate Limiting)", ("속도 제한", "Rate Limiting")),
        ("권한 부여(Authorization) 단계", ("권한 부여", "Authorization")),
        ("회로 차단기(Circuit Breaker)", ("회로 차단기", "Circuit Breaker")),
        # 목록 번호는 떼고 쌍은 살린다.
        ("1. ALU(산술 논리 장치)", ("산술 논리 장치", "ALU")),
        # 적대적 리뷰 지적: `_`·`/`·`-`·숫자로 시작하는 낱말과 관형어가 든 용어를 자르거나 바꾸지 않는다.
        ("대기 상태(TIME_WAIT)가 쌓인다", ("대기 상태", "TIME_WAIT")),
        ("TCP/IP 모델(TCP/IP Model)", ("TCP/IP 모델", "TCP/IP Model")),
        ("읽기/쓰기 잠금(Read/Write Lock)", ("읽기/쓰기 잠금", "Read/Write Lock")),
        ("정렬된 배열(Sorted Array)", ("정렬된 배열", "Sorted Array")),
        ("3-Way Handshake(3방향 핸드셰이크)", ("3방향 핸드셰이크", "3-Way Handshake")),
        ("3방향 핸드셰이크(3-Way Handshake)", ("3방향 핸드셰이크", "3-Way Handshake")),
        ("2단계 커밋(2PC)", ("2단계 커밋", "2PC")),
        # 가운데 낱말이 조사로 끝나도 그 뒤부터가 용어다.
        ("분산된 환경에서 확장성(scalability)", ("확장성", "scalability")),
        # 노트는 강조하려고 인라인 코드를 쓴다. 호출 모양이 아니면 산문으로 읽는다.
        ("먼저 실행하는 ` 비순차 실행(Out-of-Order Execution) ` 활용", ("비순차 실행", "Out-of-Order Execution")),
        # 2차 적대적 리뷰 지적: 대문자로 시작하는 용어는 인라인 코드 안이어도 호출이 아니다.
        ("`Context Switch(문맥 교환)` 비용", ("문맥 교환", "Context Switch")),
        ("`ALU(산술 논리 장치)`", ("산술 논리 장치", "ALU")),
        # "없는"은 뜻을 뒤집으므로 용어에 남긴다. "관리하는" 같은 다른 꾸밈말은 앞말로 보고 뗀다.
        ("상태 없는 프로토콜(Stateless Protocol)", ("상태 없는 프로토콜", "Stateless Protocol")),
        ("커널이 관리하는 커널 공간(Kernel Space)", ("커널 공간", "Kernel Space")),
        # 밑줄 강조와 붙은 목록 번호를 뗀다(TIME_WAIT 같은 이름 속 밑줄은 남긴다).
        ("_문맥 교환_(Context Switch)", ("문맥 교환", "Context Switch")),
        ("__시스템 콜__(System Call)", ("시스템 콜", "System Call")),
        ("1.캐시(Cache)", ("캐시", "Cache")),
        # 3차 적대적 리뷰 지적: 한쪽만 백틱으로 강조한 병기, 한글에 붙은 밑줄 이름.
        ("`캐시`(Cache)", ("캐시", "Cache")),
        ("**`시스템 콜`**(System Call)", ("시스템 콜", "System Call")),
        ("캐시(`Cache`)", ("캐시", "Cache")),
        ("`Cache`(캐시)", ("캐시", "Cache")),
        ("``캐시``(Cache)", ("캐시", "Cache")),  # 4차 리뷰 지적: 이중 백틱
        ("사용자_ID(User_ID) 열", ("사용자_ID", "User_ID")),
    ],
)
def test_extract_keeps_only_the_term_next_to_the_parenthesis(body, pair):
    assert [(p["ko"], p["en"]) for p in na.extract(one_note(body))] == [pair]


@pytest.mark.parametrize(
    "body",
    [
        "Kernel(즉, 핵심 부분)을 본다",  # 한 글자 한글은 용어가 아니다
        "[문맥 교환](context-switch) 문서",  # 링크 주소는 괄호 속 용어가 아니다
        # 적대적 리뷰 지적: 코드는 산문이 아니다(인라인 코드, 코드 블록, Mermaid).
        "예: `print(사용자)` 호출",
        "```python\nprint(사용자)\n```",
        "```mermaid\nflowchart LR\n  A[클라이언트] --> API(서버)\n```",
        # 2차 적대적 리뷰 지적: 목록 안 코드 블록, 닫히지 않은 블록, 4중 백틱, 수치.
        "- 예시\n  ```python\n  print(사용자)\n  ```",
        "```python\nprint(사용자)",
        "````\n```\nprint(사용자)\n```\n````",
        "지연 시간(100ms)과 블록 크기(4KB), 전송 속도(10 Gbps), 화면(60fps), 대역폭(10MB/s)",
    ],
)
def test_extract_skips_remarks_link_targets_and_code(body):
    assert na.extract(one_note(body)) == []


def test_extract_folds_pairs_that_differ_only_in_case_or_spacing():
    snapshot = {"format": nr.SNAPSHOT_FORMAT, "provenance": "synthetic", "notes": [
        {"id": 1, "revision": 1, "title": "t",
         "body_markdown": "문맥 교환(Context Switch)\n문맥교환(Context switch)\n문맥 교환(context switch)"}]}
    assert na.extract(snapshot) == [{"ko": "문맥 교환", "en": "Context Switch", "count": 3}]


def test_extract_cli_writes_a_draft_outside_git(tmp_path, capsys):
    out = tmp_path / "draft.json"
    assert na.main(["extract", "--snapshot", str(SNAPSHOT), "--output", str(out)]) == 1  # 합성 노트에는 병기가 없다
    assert "aliases: nothing_extracted" in capsys.readouterr().err
    note = {"format": nr.SNAPSHOT_FORMAT, "provenance": "synthetic", "notes": [
        {"id": 1, "revision": 1, "title": "t", "body_markdown": "캐시(Cache)를 쓴다."}]}
    snap = write_json(tmp_path / "snap.json", note)
    assert na.main(["extract", "--snapshot", str(snap), "--output", str(out)]) == 0
    draft = json.loads(out.read_text(encoding="utf-8"))
    assert draft["review_status"] == "draft" and draft["pairs"] == [{"ko": "캐시", "en": "Cache"}]
    assert na.main(["extract", "--snapshot", str(snap), "--output", str(out)]) == 1  # 덮어쓰지 않는다
    inside = Path(__file__).parent / "draft-should-not-exist.json"
    assert na.main(["extract", "--snapshot", str(snap), "--output", str(inside)]) == 1
    assert not inside.exists()


# --- 불러오기 ---


@pytest.mark.parametrize(
    ("overrides", "code"),
    [
        ({"extra": 1}, "aliases: invalid_shape"),
        ({"format": "x"}, "aliases: invalid_shape"),
        ({"extract_rule": "paren-ko-en-v1"}, "aliases: old_extract_rule"),
        ({"review_status": "checked"}, "aliases: invalid_review"),
        ({"reviewer": " "}, "aliases: reviewed_without_reviewer"),
        ({"pairs": []}, "aliases: invalid_pairs"),
        ({"pairs": [{"ko": "Cache", "en": "Cache"}]}, "aliases: invalid_pairs"),  # 한글 쪽에 한글이 없다
        ({"pairs": [{"ko": "캐시", "en": "캐시"}]}, "aliases: invalid_pairs"),  # 영문 쪽이 영문이 아니다
        ({"pairs": [{"ko": " 캐시", "en": "Cache"}]}, "aliases: invalid_pairs"),  # 앞뒤 공백
        ({"pairs": [{"ko": "캐시", "en": "Cache", "count": 1}]}, "aliases: invalid_pairs"),
        ({"pairs": [{"ko": "캐시", "en": "Cache"}, {"ko": "캐시", "en": "cache"}]}, "aliases: duplicate_pair"),
        ({"pairs": [{"ko": "캐\ud800시", "en": "Cache"}]}, "aliases: invalid_pairs"),  # 짝 없는 서로게이트
        ({"source_snapshot_sha256": "x"}, "aliases: invalid_source_snapshot"),
    ],
)
def test_the_alias_file_is_checked(tmp_path, overrides, code):
    with pytest.raises(DatasetError, match=code):
        load(tmp_path, **overrides)


def test_a_draft_loads_but_is_not_usable_for_a_run(tmp_path, snapshot, cases):
    draft = load(tmp_path, review_status="draft", reviewer="")
    with pytest.raises(DatasetError, match="aliases: not_reviewed"):
        nr.run_identity(snapshot, cases, query_format=ALIAS, aliases=draft)


# --- 확장 ---


def test_only_direct_partners_are_added_never_a_chain(tmp_path):
    aliases = load(tmp_path, pairs=[
        {"ko": "인터넷 프로토콜", "en": "IP"}, {"ko": "지식재산", "en": "IP"},
        {"ko": "시스템 콜", "en": "System Call"}, {"ko": "시스템 호출", "en": "system call"},
    ])
    # 리뷰 지적: 같은 영문을 공유한다고 다른 뜻(지식재산)을 이어 붙이지 않는다.
    assert na.expand("인터넷 프로토콜 헤더", aliases)[1] == ["IP"]
    # 영문 쪽을 물으면 그 영문과 직접 짝지어진 한글을 모두 덧붙인다(대소문자만 다른 영문은 한 낱말).
    assert na.expand("System Call 비용", aliases)[1] == ["시스템 콜", "시스템 호출"]
    assert na.expand("시스템 호출 비용", aliases)[1] == ["system call"]
    # 적대적 리뷰 지적: 질문이 한 낱말을 그 짝과 함께 이미 밝히면 다른 쌍으로 넓히지 않는다.
    assert na.expand("인터넷 프로토콜(IP)이란?", aliases)[1] == []
    # 이미 밝힌 낱말 판정도 쌍 중복 판정과 같은 기준이다(영문 "-"·"_"·공백은 같다).
    hyphen = load(tmp_path, pairs=[{"ko": "문맥 교환", "en": "Context Switch"}, {"ko": "전환", "en": "Context-Switch"}])
    assert na.expand("문맥 교환(Context Switch) 비용", hyphen)[1] == []


def test_hangul_terms_match_only_with_particles_after_them(tmp_path):
    aliases = load(tmp_path, pairs=[{"ko": "인증", "en": "Authentication"}, {"ko": "포트", "en": "Port"},
                                    {"ko": "서버", "en": "Server"}, {"ko": "문맥교환", "en": "Context Switch"}])
    # 적대적 리뷰 지적: 더 긴 낱말의 앞부분은 용어가 아니다.
    assert na.expand("인증서 만료", aliases)[1] == []
    assert na.expand("포트폴리오 정리", aliases)[1] == []
    assert na.expand("서버리스 함수", aliases)[1] == []
    # 조사·어미는 붙어도 된다.
    assert na.expand("인증을 거친 뒤", aliases)[1] == ["Authentication"]
    assert na.expand("서버들이 느리다", aliases)[1] == ["Server"]
    assert na.expand("인증된 사용자", aliases)[1] == ["Authentication"]
    # 2차 적대적 리뷰 지적: 흔한 질문형과 이어 붙은 조사(최대 3개)도 찾는다.
    for question in ("인증인가요?", "인증이에요?", "인증합니다", "인증하려면", "인증되지 않은"):
        assert na.expand(question, aliases)[1] == ["Authentication"], question
    for question in ("서버마다 다르다", "서버간 통신", "서버별 설정", "서버들에서는"):
        assert na.expand(question, aliases)[1] == ["Server"], question
    # 띄어쓰기는 양쪽으로 무시한다(별칭 "문맥교환"이 질문 "문맥 교환"을 찾는다).
    assert na.expand("문맥 교환 비용", aliases)[1] == ["Context Switch"]
    # 영문의 "-"·"_"는 공백과 같다.
    assert na.expand("context-switch 비용", aliases)[1] == ["문맥교환"]


def test_expand_matches_hangul_with_particles_and_latin_as_whole_words(tmp_path):
    aliases = load(tmp_path, pairs=[{"ko": "문맥 교환", "en": "Context Switch"}, {"ko": "아이피", "en": "IP"}])
    assert na.expand("문맥교환이 왜 느려?", aliases) == ("문맥교환이 왜 느려?\nContext Switch", ["Context Switch"])
    assert na.expand("context  switch 비용", aliases)[1] == ["문맥 교환"]
    assert na.expand("SHIP 일정", aliases) == ("SHIP 일정", [])  # SHIP 속 IP는 낱말이 아니다
    assert na.expand("IP는?", aliases)[1] == ["아이피"]
    assert na.expand("ＩＰ는?", aliases)[1] == ["아이피"]  # 전각 문자도 같은 글자다(NFKC)
    # 두 쪽이 다 있으면 덧붙일 것이 없다.
    assert na.expand("문맥 교환(Context Switch)", aliases) == ("문맥 교환(Context Switch)", [])


def test_hangul_terms_do_not_match_inside_another_word(tmp_path):
    aliases = load(tmp_path, pairs=[{"ko": "포트", "en": "Port"}, {"ko": "IP 주소", "en": "IP Address"},
                                    {"ko": "스택", "en": "Stack"}])
    # 리뷰 지적: 리포트 속 포트, 풀스택 속 스택, SHIP 주소 속 IP 주소는 용어가 아니다.
    assert na.expand("리포트 작성법", aliases)[1] == []
    assert na.expand("풀스택 개발자", aliases)[1] == []
    assert na.expand("SHIP 주소", aliases)[1] == []
    # 조사는 뒤에 붙어도 된다.
    assert na.expand("포트가 열려 있나?", aliases)[1] == ["Port"]
    assert na.expand("IP 주소를 바꾸려면", aliases)[1] == ["IP Address"]


def test_a_one_letter_latin_term_does_not_fire_inside_c_plus_plus(tmp_path):
    aliases = load(tmp_path, pairs=[{"ko": "씨 언어", "en": "C"}])
    assert na.expand("c++ 공부", aliases)[1] == [] and na.expand("C# 문법", aliases)[1] == []
    assert na.expand("C 포인터", aliases)[1] == ["씨 언어"]


# --- 측정 도구 연결 ---


def test_the_alias_format_needs_reviewed_aliases_and_only_that_format_takes_them(tmp_path, snapshot, cases):
    aliases = load(tmp_path)
    with pytest.raises(DatasetError, match="aliases: required_for_alias_format"):
        nr.query_input(cases[0], ALIAS)
    with pytest.raises(DatasetError, match="aliases: only_with_alias_format"):
        nr.run_identity(snapshot, cases, query_format="question-only-v1", aliases=aliases)
    # 확장된 질의에는 주제를 붙이지 않는다(question-only-v1과 같은 바탕).
    with_topic = next(c for c in cases if c["topic_label"].strip())
    assert nr.query_input(with_topic, ALIAS, aliases) == nr.query_input(with_topic, "question-only-v1")


def test_the_identity_binds_the_alias_pairs(tmp_path, snapshot, cases):
    aliases = load(tmp_path)
    base = nr.run_identity(snapshot, cases, query_format=ALIAS, aliases=aliases)
    assert base["aliases"]["pairs"] == 3 and base["aliases"]["format"] == na.ALIAS_FORMAT
    # 질문에 나오지 않는 쌍을 바꿔도 identity가 바뀐다. 키워드 줄은 벡터 키가 덮지 않으므로 쌍 자체를 묶는다.
    changed = load(tmp_path, pairs=[{"ko": "IP 주소 범위", "en": "CIDR"}, {"ko": "유효 시간", "en": "TTL"},
                                    {"ko": "캐시", "en": "Caches"}])
    assert nr.run_identity(snapshot, cases, query_format=ALIAS, aliases=changed)["identity_sha256"] \
        != base["identity_sha256"]
    # 기존 형식의 identity에는 aliases 항목이 없다(R1·R2 승인 해시 유지).
    assert "aliases" not in nr.run_identity(snapshot, cases, query_format="question-only-v1")


def test_aliases_are_bound_to_their_source_snapshot_and_hand_written_pairs_are_counted(tmp_path, snapshot, cases):
    # 적대적 리뷰 지적: "노트에서만 뽑는다"를 실행 때 확인한다. 다른 스냅숏에서 뽑은 별칭은 거부한다.
    other = load(tmp_path, source_snapshot_sha256="0" * 64)
    with pytest.raises(DatasetError, match="aliases: snapshot_mismatch"):
        nr.run_identity(snapshot, cases, query_format=ALIAS, aliases=other)
    # 합성 스냅숏에는 병기가 없으므로 기본 별칭 3쌍은 모두 손으로 쓴 쌍이다. 승인자는 그 수를 본다.
    assert nr.run_identity(snapshot, cases, query_format=ALIAS, aliases=load(tmp_path))["aliases"]["manual_pairs"] == 3
    note = one_note("캐시(Cache)를 쓴다. 유효 시간(TTL)도 있다.")
    extracted = load(tmp_path, pairs=[{"ko": "캐시", "en": "Cache"}, {"ko": "유효 시간", "en": "TTL"},
                                      {"ko": "만료", "en": "Expiry"}], source_snapshot_sha256=na.snapshot_sha256(note))
    assert na.manual_pairs(extracted, note) == 1


def test_only_expanded_questions_need_new_vectors(tmp_path, snapshot, cases):
    aliases = load(tmp_path)
    store = tmp_path / "store"
    store.mkdir()
    question_only = nr.run_identity(snapshot, cases, query_format="question-only-v1")["identity_sha256"]
    data = nr.load_approval(write_json(tmp_path / "r2.json", approval(snapshot, cases, "R2", store,
                                                                      identity_sha256=question_only)))
    fake_time = FakeTime()
    nr.embed(snapshot, cases, store, data, "R2", FakeClient(), clock=fake_time.clock, sleep=fake_time.sleep,
             query_format="question-only-v1")
    planned = nr.plan(snapshot, cases, store, query_format=ALIAS, aliases=aliases)
    expanded = [c for c in cases if na.expand(c["text"], aliases)[1]]
    assert len(expanded) == 2  # TTL 질문(D)과 IP 주소 범위 질문(prototype)
    assert planned["calls"] == len(expanded)


def test_the_keyword_line_searches_with_the_expanded_question(tmp_path, snapshot, cases):
    aliases = load(tmp_path)
    by_id = {(p.note_id, p.index): p for p in nr.corpus(snapshot)}
    prototype = next(c for c in cases if c["type"] == "prototype")
    assert nr.rank_keyword(snapshot, prototype, by_id) == []  # 질문만으로는 CIDR 노트를 못 찾는다
    ranked = nr.rank_keyword(snapshot, prototype, by_id, nr.question_text(prototype, ALIAS, aliases))
    assert ranked and ranked[0].section == "CIDR"


def test_an_alias_run_embeds_measures_and_keeps_no_text(tmp_path, snapshot, cases):
    aliases = load(tmp_path)
    store = tmp_path / "store"
    identity = nr.run_identity(snapshot, cases, query_format=ALIAS, aliases=aliases)["identity_sha256"]
    store.mkdir()
    data = nr.load_approval(write_json(tmp_path / "qx.json", approval(snapshot, cases, "QX1", store,
                                                                      identity_sha256=identity)))
    fake_time = FakeTime()
    log = nr.embed(snapshot, cases, store, data, "QX1", FakeClient(), clock=fake_time.clock, sleep=fake_time.sleep,
                   query_format=ALIAS, aliases=aliases)
    assert log["status"] == "completed"
    result = nr.evaluate(snapshot, cases, nr.load_vectors(store), [None], query_format=ALIAS, aliases=aliases)
    overall = result["results"][0]["metrics"]["all"]
    assert overall["keyword"]["prototype_ranks"] == {"NRAG-DEV-003": 1}
    rows = {row["case_id"]: row for row in result["results"][0]["cases"]}
    assert rows["NRAG-DEV-003"]["alias_terms_added"] == 1 and rows["NRAG-DEV-004"]["alias_terms_added"] == 0
    # 덧붙인 표기 중 앱 키워드 낱말로 실제 남은 수를 따로 센다(적대적 리뷰 지적).
    assert rows["NRAG-DEV-003"]["keyword_words_added"] == 1 and rows["NRAG-DEV-004"]["keyword_words_added"] == 0
    assert result["identity"]["aliases"]["aliases_sha256"]
    dumped = json.dumps(result, ensure_ascii=False)
    for case in cases:
        assert case["text"] not in dumped
    for pair in aliases["pairs"]:
        assert pair["ko"] not in dumped  # 별칭 원문도 결과에 넣지 않는다(개수·해시만)


def test_the_cli_dry_run_shows_the_alias_identity_and_refuses_curated_aliases_in_git(tmp_path, capsys):
    aliases_path = write_json(tmp_path / "aliases.json", alias_file())
    base = ["--snapshot", str(SNAPSHOT), "--cases", str(CASES), "--store", str(tmp_path / "store")]
    assert nr.main(["embed", *base, "--dry-run", "--query-format", ALIAS, "--aliases", str(aliases_path)]) == 0
    shown = json.loads(capsys.readouterr().out.splitlines()[0])
    assert shown["query_format"] == ALIAS and shown["cases_expanded"] == 2 and shown["aliases"]["pairs"] == 3
    # 별칭 없이 별칭 형식, 별칭과 다른 형식은 고정 코드로 실패한다.
    assert nr.main(["embed", *base, "--dry-run", "--query-format", ALIAS]) == 1
    assert "aliases: required_for_alias_format" in capsys.readouterr().err
    assert nr.main(["embed", *base, "--dry-run", "--aliases", str(aliases_path)]) == 1
    assert "aliases: only_with_alias_format" in capsys.readouterr().err
    # 실제 노트 스냅숏에는 실제 노트에서 뽑은(curated) 별칭만 쓴다. 파일의 라벨만 바꿔 저장소 안에 두는 것을 막는다.
    curated_snapshot = write_json(tmp_path / "curated-snapshot.json",
                                  dict(json.loads(SNAPSHOT.read_text(encoding="utf-8")), provenance="curated"))
    curated_base = ["--snapshot", str(curated_snapshot), "--cases", str(CASES), "--store", str(tmp_path / "store")]
    assert nr.main(["embed", *curated_base, "--dry-run", "--query-format", ALIAS, "--aliases", str(aliases_path)]) == 1
    assert "aliases: provenance_mismatch" in capsys.readouterr().err
    inside = Path(__file__).parent / "fixtures" / "nrag_dev" / "curated-aliases-test.json"
    try:
        write_json(inside, alias_file(provenance="curated"))
        assert nr.main(["embed", *base, "--dry-run", "--query-format", ALIAS, "--aliases", str(inside)]) == 1
        assert "aliases: curated_inside_git" in capsys.readouterr().err
        # 적대적 리뷰 지적: check와 extract도 작업 폴더 안의 실제 노트 자료를 거부한다.
        assert na.main(["check", "--aliases", str(inside)]) == 1
        assert "aliases: curated_inside_git" in capsys.readouterr().err
    finally:
        inside.unlink(missing_ok=True)
    inside_snapshot = Path(__file__).parent / "fixtures" / "nrag_dev" / "curated-snapshot-test.json"
    try:
        write_json(inside_snapshot, dict(one_note("캐시(Cache)"), provenance="curated"))
        assert na.main(["extract", "--snapshot", str(inside_snapshot), "--output", str(tmp_path / "d.json")]) == 1
        assert "snapshot: curated_inside_git" in capsys.readouterr().err
    finally:
        inside_snapshot.unlink(missing_ok=True)

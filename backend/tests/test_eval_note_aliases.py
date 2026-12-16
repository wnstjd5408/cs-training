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


def alias_file(pairs=None, **overrides):
    data = {
        "format": na.ALIAS_FORMAT, "provenance": "synthetic", "extract_rule": na.EXTRACT_RULE,
        "review_status": "ai_reviewed", "reviewer": "independent-ai-reviewer",
        "pairs": pairs if pairs is not None else [
            {"ko": "IP 주소 범위", "en": "CIDR"},
            {"ko": "유효 시간", "en": "TTL"},
            {"ko": "캐시", "en": "Cache"},
        ],
    }
    data.update(overrides)
    return data


def load(tmp_path: Path, **kwargs):
    return na.load_aliases(write_json(tmp_path / "aliases.json", alias_file(**kwargs)))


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
    assert found == {("문맥 교환", "Context Switch"): 2, ("시스템 콜", "System Call"): 1, ("하이퍼바이저", "Hypervisor"): 1}
    assert pairs[0] == {"ko": "문맥 교환", "en": "Context Switch", "count": 2}  # 많이 나온 쌍이 먼저
    assert na.extract(copy.deepcopy(snapshot)) == pairs  # 같은 스냅숏이면 같은 결과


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
        ({"extract_rule": "other"}, "aliases: invalid_shape"),
        ({"review_status": "checked"}, "aliases: invalid_review"),
        ({"reviewer": " "}, "aliases: reviewed_without_reviewer"),
        ({"pairs": []}, "aliases: invalid_pairs"),
        ({"pairs": [{"ko": "Cache", "en": "Cache"}]}, "aliases: invalid_pairs"),  # 한글 쪽에 한글이 없다
        ({"pairs": [{"ko": "캐시", "en": "캐시"}]}, "aliases: invalid_pairs"),  # 영문 쪽이 영문이 아니다
        ({"pairs": [{"ko": " 캐시", "en": "Cache"}]}, "aliases: invalid_pairs"),  # 앞뒤 공백
        ({"pairs": [{"ko": "캐시", "en": "Cache", "count": 1}]}, "aliases: invalid_pairs"),
        ({"pairs": [{"ko": "캐시", "en": "Cache"}, {"ko": "캐시", "en": "cache"}]}, "aliases: duplicate_pair"),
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


def test_groups_join_pairs_that_share_a_member(tmp_path):
    aliases = load(tmp_path, pairs=[
        {"ko": "시스템 콜", "en": "System Call"}, {"ko": "시스템 호출", "en": "system call"},
        {"ko": "캐시", "en": "Cache"},
    ])
    # 대소문자만 다른 영문("System Call"·"system call")은 한 낱말이다. 먼저 나온 표기를 쓴다.
    assert na.groups(aliases) == [["Cache", "캐시"], ["System Call", "시스템 콜", "시스템 호출"]]
    assert na.expand("시스템 호출 비용", aliases)[1] == ["System Call", "시스템 콜"]


def test_expand_matches_hangul_with_particles_and_latin_as_whole_words(tmp_path):
    aliases = load(tmp_path, pairs=[{"ko": "문맥 교환", "en": "Context Switch"}, {"ko": "아이피", "en": "IP"}])
    assert na.expand("문맥교환이 왜 느려?", aliases) == ("문맥교환이 왜 느려?\nContext Switch", ["Context Switch"])
    assert na.expand("context  switch 비용", aliases)[1] == ["문맥 교환"]
    assert na.expand("SHIP 일정", aliases) == ("SHIP 일정", [])  # SHIP 속 IP는 낱말이 아니다
    assert na.expand("IP는?", aliases)[1] == ["아이피"]
    # 두 쪽이 다 있으면 덧붙일 것이 없다.
    assert na.expand("문맥 교환(Context Switch)", aliases) == ("문맥 교환(Context Switch)", [])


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
    inside = Path(__file__).parent / "fixtures" / "nrag_dev" / "curated-aliases-test.json"
    try:
        write_json(inside, alias_file(provenance="curated"))
        assert nr.main(["embed", *base, "--dry-run", "--query-format", ALIAS, "--aliases", str(inside)]) == 1
        assert "aliases: curated_inside_git" in capsys.readouterr().err
    finally:
        inside.unlink(missing_ok=True)

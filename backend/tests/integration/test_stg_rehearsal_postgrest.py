"""stg 시험 도구를 실제 PostgREST와 Postgres에 붙여 명령 그대로 실행한다 (MEG-371 AC-1·2·4).

DB는 이 파일이 띄우고 지우는 일회용 컨테이너다. 도구가 stg만 받으므로 이름만 stg로 만든다. 원격 주소는 받지 않는다.
"""

import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

from scripts import stg_rehearsal as tool
from test_postgrest_client import Stack, new_note, new_term, new_user, token

BACKEND = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def stack():
    value = Stack("stg")
    try:
        value.start()
        yield value
    finally:
        value.remove()


@pytest.fixture(autouse=True)
def real_data(stack):
    """시험용이 아닌 행. 도구가 무엇을 하든 그대로여야 한다."""
    stack.sql("do $$ begin execute (select 'truncate ' || string_agg(format('public.%I', tablename), ', ') || ' cascade' "
              "from pg_tables where schemaname = 'public'); end $$;")
    user, note, term = new_user(stack), new_note(stack, "로드 밸런서"), new_term(stack, "alb")
    stack.sql(f"""
      insert into public.ai_usage_ledger (user_id, kind, idempotency_key, reserved_usd, attempt_no, kst_date)
        values ('{user}', 'explain', '{user}:explain:real', 0.9, 1, (now() at time zone 'Asia/Seoul')::date);
      insert into public.rate_limit_counters (key, window_start, hits) values ('write:0123abcd', now(), 7);
      insert into public.term_views (user_id, term_id, study_date) values ('{user}', {term}, '2026-12-01');
      insert into public.favorites (user_id, term_id) values ('{user}', {term});
      insert into public.ai_conversations (user_id, origin, topic_label) values ('{user}', 'none', '실제 대화');
      insert into public.quiz_sets (user_id, quiz_date, source_date) values ('{user}', '2000-01-01', '1999-12-31');
    """)
    before = snapshot(stack)
    yield note, term
    assert snapshot(stack) == before


def snapshot(stack):
    # 질의 한 번으로 모든 표의 내용을 읽는다. 표마다 docker exec를 부르면 시험이 몇 분씩 걸린다.
    return stack.sql("select tablename, query_to_xml(format('select * from public.%I t order by t::text', tablename), true, false, '') "
                     "from pg_tables where schemaname = 'public' order by 1;")


def run(stack, *args, timeout=240, settings=None):
    env = {name: value for name, value in os.environ.items()
           if not name.startswith(("AWS_", "AI_", "CS_AGENT", "NRAG_", "BEDROCK", "VERCEL", "COGNITO", "AUTH_", "IMAGE_"))}
    env |= {
        "PYTHONIOENCODING": "utf-8", "APP_ENV": "stg", "DB_REST_URL": stack.url, "DB_REST_JWT": token("cs_api_stg"),
        "NRAG_DATABASE": "nrag_stg", "ALLOWED_ORIGINS": "https://stg.example.com",
        "SUPABASE_URL": "http://127.0.0.1:9", "SUPABASE_SECRET_KEY": "unused",
        # 앱이 stg에서 시작할 때 요구하는 값. 이 시험은 인증도 이미지도 부르지 않는다.
        "NOTE_IMAGE_BUCKET": "example-notes-stg", "GLOSSARY_IMAGE_BUCKET": "example-glossary-stg",
        "IMAGE_STORAGE": "s3", "AUTH_PROVIDER": "supabase", "AI_AUTH_MODE": "task_role",
        "SESSION_SIGNING_KEY": "synthetic-signing-key-for-all-tests",
        **(settings or {}),
    }
    result = subprocess.run([sys.executable, "-m", "scripts.stg_rehearsal", *args], cwd=BACKEND, env=env,
                            capture_output=True, text=True, encoding="utf-8", timeout=timeout)
    assert "Traceback" not in result.stderr, result.stderr
    print(result.stdout, result.stderr)
    return result.returncode, result.stdout


CHECK = ("check", "--run", "--health-port", "0", "--rounds", "2")


def test_the_contracts_hold_and_nothing_is_left(stack):
    code, out = run(stack, *CHECK)
    # 요청이 충분히 겹치지 않으면 통과가 아니라 "판정 못 함"이다. 느린 CI 기계에서도 위반으로 나오면 안 된다.
    assert "[실패]" not in out and out.count("어긋남 0회") == 7
    assert "막은 실제 AI 호출: 0회" in out and "남은 시험 데이터: 없음" in out
    assert code == (1 if "[판정 못 함]" in out else 0)


# 함수를 일부러 깬다: (함수, 바꿀 글과 새 글, 실패로 나와야 할 계약). 잠깐 쉬게 해 어긋남이 늘 일어나게 한다.
SLEEP = "perform pg_sleep(0.3);\n"
BROKEN = {
    "reservation lock": (
        "ai_reserve", [("perform pg_advisory_xact_lock(hashtextextended('public.ai_reserve', 0));", ""),
                       ("insert into public.ai_usage_ledger", SLEEP + "insert into public.ai_usage_ledger")], "AI 비용 예약"),
    "quiz row lock": (
        "ai_claim_quiz_set", [("for update;", ";"), ("if v_status = 'ready' then", SLEEP + "if v_status = 'ready' then")],
        "퀴즈 세트 다시 만들기"),
    "quiz lease": (
        "ai_claim_quiz_set", [("v_lease > now()", "false")], "퀴즈 세트 처음 만들기"),
    "conversation lock": (
        "agent_claim_turn", [("for update;", ";"), ("insert into public.ai_turns", "perform pg_sleep(0.3);\ninsert into public.ai_turns")],
        "대화 턴 선점(서로 다른 키)"),
    "missing conversation code": ("agent_claim_turn", [("MEG02", "MEG09")], "대화 턴 선점(서로 다른 키)"),
    "counter": (
        "rate_limit_hit",
        [("insert into public.rate_limit_counters as c", "select coalesce(max(r.hits), 0) + 1 into v_hits from public.rate_limit_counters r "
          "where r.key = p_key and r.window_start = v_window_start;\n" + SLEEP + "insert into public.rate_limit_counters as c"),
         ("values (p_key, v_window_start, 1)", "values (p_key, v_window_start, v_hits)"),
         ("set hits = c.hits + 1", "set hits = excluded.hits")], "속도 제한"),
}


# 서로 다른 함수를 깨는 것끼리 묶어 한 번에 돌린다(CI 시간). 퀴즈 함수는 ai_reserve를 부를 수 있어 둘을 함께 깨지 않는다.
@pytest.mark.parametrize("names", [
    ("quiz row lock", "conversation lock", "counter"), ("reservation lock", "missing conversation code"), ("quiz lease",),
], ids=" + ".join)
def test_a_broken_contract_is_reported(stack, names):
    originals = {}
    try:
        for name in names:
            function, changes, _ = BROKEN[name]
            assert function not in originals
            originals[function] = broken = stack.sql(f"select pg_get_functiondef('public.{function}'::regproc);")
            for old, new in changes:
                assert broken.count(old) == 1, old
                broken = broken.replace(old, new)
            stack.sql(broken + ";")
        code, out = run(stack, *CHECK)
    finally:
        for original in originals.values():
            stack.sql(original + ";")
    assert code == 1
    for name in names:
        assert f"[실패] {BROKEN[name][2]}:" in out, name
    assert "남은 시험 데이터: 없음" in out


def test_every_broken_contract_is_tried():
    marks = test_a_broken_contract_is_reported.pytestmark
    assert sorted(name for group in marks[0].args[1] for name in group) == sorted(BROKEN)


def test_load_stays_within_its_limits_and_never_calls_the_real_model(stack, real_data):
    code, out = run(stack, "load", "--run", "--health-port", "0", "--requests", "60", "--seconds", "10",
                    "--concurrency", "4", "--mix", "notes=2,note=2,term=2,view=2,favorite=1,talk=2,ask=4")
    assert code == 0
    assert int(re.search(r"보낸 요청 (\d+)개", out)[1]) <= 60
    assert int(re.search(r"최대 (\d+)개", out)[1]) <= 4
    # 노트에서 근거를 찾아 모델 단계까지 갔고, 그 답은 모두 가짜다.
    assert int(re.search(r"답변 (\d+)회", out)[1]) > 0
    assert "막은 실제 AI 호출: 0회" in out and "남은 시험 데이터: 없음" in out


def test_preview_writes_nothing(stack):
    for command in ("check", "load", "clean"):
        code, out = run(stack, command)
        assert code == 0 and "요청을 보내지 않았다" in out
    assert stack.value("select count(*) from public.profiles;") == "1"


def leave_data(stack):
    """실행이 중간에 끊긴 모양. 사용자가 먼저 지워져 원장에 키만 남은 행도 둔다."""
    user, gone = tool.USERS[0], tool.USERS[1]
    stack.sql(f"""
      insert into public.profiles (user_id, role, display_name) values ('{user}', 'member', '{tool.DISPLAY_NAME}');
      insert into public.ai_conversations (user_id, origin, topic_label) values ('{user}', 'none', '');
      insert into public.ai_usage_ledger (user_id, kind, idempotency_key, reserved_usd, attempt_no, kst_date) values
        ('{user}', 'agent', '{user}:agent:a:1', 0.000001, 1, current_date),
        (null, 'agent', '{gone}:agent:b:1', 0.000001, 1, current_date);
      insert into public.rate_limit_counters (key, window_start, hits) values ('ai_agent{tool.KEY_MARK}x', now(), 1);
    """)


def test_leftovers_are_counted_block_a_new_run_and_can_be_cleaned(stack):
    leave_data(stack)
    code, out = run(stack, "status")
    assert code == 0
    assert "ai_usage_ledger 2행, ai_conversations 1행, profiles 1행, rate_limit_counters 1행" in out
    code, out = run(stack, *CHECK)
    assert code == 2 and "clean --run" in out
    code, out = run(stack, "clean", "--run")
    assert code == 0 and "남은 시험 데이터: 없음" in out


def test_data_that_cannot_be_deleted_is_reported(stack):
    leave_data(stack)
    stack.sql("revoke delete on public.profiles from cs_api_stg;")
    try:
        code, out = run(stack, "clean", "--run")
        assert code == 1 and "DB 요청 실패: DELETE profiles" in out
    finally:
        stack.sql("grant delete on public.profiles to cs_api_stg;")
        assert run(stack, "clean", "--run")[0] == 0


@pytest.mark.parametrize("name", ["'다른 사람'", "null"])
def test_a_reserved_id_used_by_someone_else_is_not_deleted(stack, name):
    stack.sql(f"insert into public.profiles (user_id, role, display_name) values ('{tool.USERS[0]}', 'member', {name});")
    try:
        code, out = run(stack, "clean", "--run")
        assert code == 1 and "지우지 않았다" in out
        assert stack.value(f"select count(*) from public.profiles where user_id = '{tool.USERS[0]}';") == "1"
    finally:
        stack.sql(f"delete from public.profiles where user_id = '{tool.USERS[0]}';")


@pytest.mark.parametrize("setting", ["CS_AGENT_DISABLED", "MAINTENANCE_MODE"])
def test_earlier_results_stay_when_the_app_refuses_conversations(stack, setting):
    code, out = run(stack, *CHECK, settings={setting: "1"})
    assert code == 1
    assert out.count("어긋남 0회") >= 6 and "대화를 만들지 못했다(503)" in out
    assert "남은 시험 데이터: 없음" in out and "결과: 실패" in out


def test_every_table_that_points_at_a_user_is_counted(stack):
    tables = set(stack.sql("select distinct conrelid::regclass::text from pg_constraint "
                           "where confrelid = 'public.profiles'::regclass;").replace("public.", "").split())
    # glossary_entries의 updated_by는 시험이 쓰지 않는다(운영자가 고칠 때만 적힌다).
    assert tables - {"glossary_entries"} == {table for table, _ in tool.TRACES} - {"profiles", "rate_limit_counters"}

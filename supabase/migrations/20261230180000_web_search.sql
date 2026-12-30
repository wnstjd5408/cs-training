-- MEG-388: CS Agent 웹 검색의 출처, 횟수 기록, 30일 정리.
-- 근거: CS Agent 웹 근거 답변 API spec v0.3의 6·7절, 기술 검토 v0.2의 4.1절.
-- db/migrations/20261230180000_web_search.sql과 같은 변경이다. 운영 DB는 Aurora라 이 파일은 CI의 구조 비교에만 쓰고 원격에 적용하지 않는다.

-- ---------------------------------------------------------------------------
-- 1. 턴의 웹 검색 상태 (API spec v0.3 3.1절, 7절)
-- ---------------------------------------------------------------------------
-- 모두 비어 있거나 기본값이 있어 예전 코드가 그대로 동작한다.
-- 진행 중(searching)은 저장하지 않는다. web_requested가 참이고 web_status가 비어 있으면 아직 정해지지 않은 것이다.
alter table public.ai_turns
  add column web_requested boolean not null default false,
  add column web_status text
    constraint ai_turns_web_status_check check (web_status in ('cited', 'not_found', 'failed', 'skipped')),
  add column web_reason text
    constraint ai_turns_web_reason_check check (
      web_reason in ('unavailable', 'preset', 'too_long', 'empty_query', 'daily_limit', 'monthly_limit')
    ),
  add constraint ai_turns_web_check check (
    (web_status is null or web_requested)
    and (web_status is not distinct from 'skipped') = (web_reason is not null)
  );

-- ---------------------------------------------------------------------------
-- 2. 웹 출처 (API spec v0.3 3.2절, 7절)
-- ---------------------------------------------------------------------------
-- 발췌는 excerpt 한 곳에만 둔다. 30일이 지나면 비우므로 웹 출처의 excerpt는 null일 수 있다.
-- 노트와 위키는 지금처럼 paragraph_snapshot이 꼭 있어야 한다.
alter table public.ai_turn_sources
  add column url text,
  alter column paragraph_snapshot drop not null,
  drop constraint ai_turn_sources_source_kind_check,
  add constraint ai_turn_sources_source_kind_check check (source_kind in ('note', 'wiki', 'web')),
  add constraint ai_turn_sources_web_check check (
    case when source_kind = 'web' then
      url is not null and url ~* '^https://'
      and source_id ~ '^web:[0-9a-f]{64}$'
      and paragraph_snapshot is null
      and (excerpt is null or char_length(excerpt) between 1 and 1500)
    else
      url is null and paragraph_snapshot is not null
    end
  );

comment on column public.ai_turn_sources.source_id is
  '노트 id, 위키 key, 또는 web:과 주소의 SHA-256(소문자 16진수)';
comment on column public.ai_turn_sources.cited_revision is
  '인용한 노트·위키의 개정 번호. 웹 출처는 검색한 시각이다';

-- ---------------------------------------------------------------------------
-- 3. 웹 검색 기록 (API spec v0.3 6.1절)
-- ---------------------------------------------------------------------------
-- 턴과 외래 키로 묶지 않는다. 대화는 7일 뒤에 지워지지만 월 횟수는 남아야 한다.
-- 검색어와 결과의 주소·글은 넣지 않는다.
create table public.ai_web_searches (
  turn_id uuid primary key,
  user_id uuid references public.profiles (user_id) on delete set null,
  kst_date date not null,
  status text not null default 'reserved' check (status in ('reserved', 'ok', 'empty', 'failed')),
  result_count integer check (result_count >= 0),
  kept_count integer check (kept_count >= 0),
  cost_usd numeric(12, 6) not null check (cost_usd >= 0),
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint ai_web_searches_finished_check check ((status = 'reserved') = (finished_at is null)),
  constraint ai_web_searches_kept_check check (kept_count is null or (result_count is not null and kept_count <= result_count))
);

comment on table public.ai_web_searches is
  '웹 검색 1회에 한 행. 상태와 관계없이 모든 행을 한도에 센다. 검색어, 주소, 결과 글은 넣지 않는다';
comment on column public.ai_web_searches.turn_id is 'ai_turns.id. 대화를 지워도 횟수가 남도록 외래 키를 걸지 않는다';
comment on column public.ai_web_searches.result_count is '검색이 돌려준 결과 수';
comment on column public.ai_web_searches.kept_count is '주소와 언어로 거른 뒤 남은 결과 수';

create index ai_web_searches_kst_date_idx on public.ai_web_searches (kst_date);
create index ai_web_searches_user_id_kst_date_idx on public.ai_web_searches (user_id, kst_date);

alter table public.ai_web_searches enable row level security;
revoke all on table public.ai_web_searches from anon, authenticated;
-- 앱은 예약하고(insert), 세고(select), 결과를 적는다(update). 지우면 월 횟수가 줄어들므로 delete는 주지 않는다.
grant select, insert, update on table public.ai_web_searches to service_role;

-- ---------------------------------------------------------------------------
-- 4. 웹 검색 예약 (API spec v0.3 6.2절)
-- ---------------------------------------------------------------------------
-- 돌려주는 값: reserved(검색해도 된다), exists(이 턴은 이미 예약했다. 다시 보내지 않는다),
-- daily_limit, monthly_limit, not_running(그 사용자의 진행 중인 턴이 아니다. 중단된 턴도 여기에 든다).
-- reserved가 아니면 행을 만들지 않는다. 한도 숫자와 1회 비용은 ai_reserve처럼 앱이 넘긴다.
create function public.ai_web_reserve(
  p_user_id uuid,
  p_turn_id uuid,
  p_user_daily_limit integer,
  p_monthly_limit integer,
  p_cost_usd numeric
)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_kst_date date;
  v_month_start date;
begin
  if p_user_id is null or p_turn_id is null
     or p_user_daily_limit is null or p_user_daily_limit < 1
     or p_monthly_limit is null or p_monthly_limit < 1
     or p_cost_usd is null or p_cost_usd < 0 then
    raise exception 'invalid web reservation arguments';
  end if;

  -- 모든 예약을 한 줄로 세운다. 세고 넣는 사이에 다른 예약이 끼지 못해 동시 요청이 한도를 함께 넘지 못한다.
  -- 잠금은 트랜잭션이 끝나면 풀린다.
  perform pg_advisory_xact_lock(hashtextextended('public.ai_web_reserve', 0));

  -- 잠금을 기다리는 동안 자정이 지날 수 있어 날짜는 잠금을 잡은 뒤의 시각으로 정한다.
  v_kst_date := (clock_timestamp() at time zone 'Asia/Seoul')::date;
  v_month_start := date_trunc('month', v_kst_date)::date;

  if exists (select 1 from public.ai_web_searches w where w.turn_id = p_turn_id) then
    return 'exists';
  end if;

  if not exists (
       select 1 from public.ai_turns t
        where t.id = p_turn_id and t.user_id = p_user_id and t.status = 'running') then
    return 'not_running';
  end if;

  if (select count(*) from public.ai_web_searches w
       where w.user_id = p_user_id and w.kst_date = v_kst_date) >= p_user_daily_limit then
    return 'daily_limit';
  end if;

  if (select count(*) from public.ai_web_searches w
       where w.kst_date >= v_month_start
         and w.kst_date < (v_month_start + interval '1 month')::date) >= p_monthly_limit then
    return 'monthly_limit';
  end if;

  insert into public.ai_web_searches (turn_id, user_id, kst_date, cost_usd)
  values (p_turn_id, p_user_id, v_kst_date, p_cost_usd);
  return 'reserved';
end;
$$;

revoke execute on function public.ai_web_reserve(uuid, uuid, integer, integer, numeric) from public, anon, authenticated;
grant execute on function public.ai_web_reserve(uuid, uuid, integer, integer, numeric) to service_role;

-- ---------------------------------------------------------------------------
-- 5. 턴 끝내기: 웹 출처와 웹 상태를 함께 저장한다
-- ---------------------------------------------------------------------------
-- 인자가 늘어 create or replace로는 바꿀 수 없다. 예전 함수를 남기면 어느 쪽을 부를지 정할 수 없으므로 지우고 만든다.
-- 새 인자는 맨 뒤에 기본값과 함께 있어 예전 호출이 그대로 동작한다. 잠금 순서와 돌려주는 값도 그대로다.
drop function public.agent_finish_turn(uuid, uuid, text, text, jsonb, jsonb, bigint, integer, text, text, text);

create function public.agent_finish_turn(
  p_user_id uuid,
  p_turn_id uuid,
  p_status text,
  p_failure text default null,
  p_result jsonb default null,
  p_sources jsonb default null,
  p_ledger_id bigint default null,
  p_paragraph_count integer default null,
  p_model_id text default null,
  p_prompt_version text default null,
  p_retrieval_version text default null,
  p_web_status text default null,
  p_web_reason text default null
)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_conversation_id uuid;
begin
  if p_user_id is null or p_turn_id is null
     or p_status is null or p_status not in ('completed', 'cancelled', 'failed')
     or (p_status = 'completed') <> (p_result is not null)
     or (p_status = 'failed') <> (p_failure is not null)
     or (p_sources is not null and (p_status <> 'completed' or jsonb_typeof(p_sources) <> 'array'))
     -- 건너뛴 이유는 skipped일 때만, 그때는 꼭 있어야 한다. 값의 목록은 ai_turns의 제약이 확인한다.
     or (coalesce(p_web_status, '') = 'skipped') <> (p_web_reason is not null) then
    raise exception 'invalid agent finish arguments';
  end if;

  -- 출처 형태(필수 필드, 종류, ref 중복)를 상태를 바꾸기 전에 확인한다. 열 길이 상한은 앱이 먼저 맞춘다(T3).
  if p_sources is not null and exists (
       select 1
         from jsonb_to_recordset(p_sources) as s(ref integer, source_kind text, source_id text,
                                                cited_revision text, title text, excerpt text,
                                                paragraph_snapshot text, url text)
       having count(*) <> count(distinct s.ref)
           or bool_or(s.ref is null or s.source_kind is null or s.source_kind not in ('note', 'wiki', 'web')
                      or s.source_id is null or s.cited_revision is null or s.title is null
                      -- 웹은 발췌를 excerpt에만 넣는다. 30일 뒤에 지울 곳을 하나로 만들기 위해서다.
                      or case when s.source_kind = 'web'
                              then s.url is null or coalesce(s.excerpt, '') = '' or s.paragraph_snapshot is not null
                              else s.url is not null or s.paragraph_snapshot is null end)) then
    raise exception 'invalid agent finish arguments';
  end if;

  -- 원장 연결은 같은 사용자의 agent 행만 받는다.
  if p_ledger_id is not null and not exists (
       select 1 from public.ai_usage_ledger l
        where l.id = p_ledger_id and l.user_id = p_user_id and l.kind = 'agent') then
    raise exception 'invalid agent finish arguments';
  end if;

  -- agent_claim_turn과 같은 순서(대화 행 → 턴 행)로 잠가 교착을 막는다.
  select t.conversation_id into v_conversation_id
    from public.ai_turns t
   where t.id = p_turn_id and t.user_id = p_user_id;
  if not found then
    return false;
  end if;
  perform 1 from public.ai_conversations c where c.id = v_conversation_id for update;

  update public.ai_turns t
     set status = p_status,
         failure = p_failure,
         result = p_result,
         ledger_id = coalesce(p_ledger_id, t.ledger_id),
         paragraph_count = coalesce(p_paragraph_count, t.paragraph_count),
         model_id = coalesce(p_model_id, t.model_id),
         prompt_version = coalesce(p_prompt_version, t.prompt_version),
         retrieval_version = coalesce(p_retrieval_version, t.retrieval_version),
         web_requested = t.web_requested or p_web_status is not null,
         web_status = coalesce(p_web_status, t.web_status),
         web_reason = case when p_web_status is null then t.web_reason else p_web_reason end,
         finished_at = v_now
   where t.id = p_turn_id and t.user_id = p_user_id and t.status = 'running'
  returning t.conversation_id into v_conversation_id;

  if not found then
    if p_ledger_id is not null then
      update public.ai_turns t
         set ledger_id = p_ledger_id
       where t.id = p_turn_id and t.user_id = p_user_id and t.ledger_id is null;
    end if;
    return false;
  end if;

  if p_sources is not null then
    insert into public.ai_turn_sources (
      turn_id, ref, source_kind, source_id, cited_revision, title, section, excerpt, paragraph_snapshot, url
    )
    select p_turn_id, s.ref, s.source_kind, s.source_id, s.cited_revision, s.title, s.section, s.excerpt,
           s.paragraph_snapshot, s.url
      from jsonb_to_recordset(p_sources) as s(
        ref integer, source_kind text, source_id text, cited_revision text, title text, section text,
        excerpt text, paragraph_snapshot text, url text
      );
  end if;

  update public.ai_conversations set last_active_at = v_now where id = v_conversation_id;
  return true;
end;
$$;

-- 함수를 지우면 실행 권한도 사라진다. 빠뜨리면 웹 검색을 꺼도 모든 답변의 저장이 실패한다.
revoke execute on function public.agent_finish_turn(uuid, uuid, text, text, jsonb, jsonb, bigint, integer, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.agent_finish_turn(uuid, uuid, text, text, jsonb, jsonb, bigint, integer, text, text, text, text, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- 6. 매일 정리: 30일이 지난 웹 발췌를 비운다
-- ---------------------------------------------------------------------------
-- 예약(매일 03:00 KST)은 바꾸지 않는다. 돌려주는 값은 지금처럼 지운 대화 수다. 비운 발췌 수는 넣지 않는다.
-- create or replace는 소유자와 권한을 유지한다.
create or replace function public.agent_purge_expired()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
begin
  delete from public.ai_conversations c
   where c.last_active_at < now() - interval '7 days';
  get diagnostics v_count = row_count;

  -- 계속 쓰는 대화는 남으므로 그 안의 오래된 웹 발췌만 비운다. 제목과 주소는 남는다.
  update public.ai_turn_sources s
     set excerpt = null
    from public.ai_turns t
   where t.id = s.turn_id
     and s.source_kind = 'web' and s.excerpt is not null
     and t.finished_at < now() - interval '30 days';

  return v_count;
end;
$$;

-- MEG-355: Aurora용 기준 스키마. supabase/migrations/ 15개를 차례로 적용한 결과와 같은 구조다.
-- 실행: cs_owner_{{env}}, --database cs_{{env}}. {{env}}는 stg 또는 prd로 바꾼 뒤 트랜잭션 하나로 적용한다.
--
-- 의도한 차이는 db/schema-diff-allowlist.json에 이유와 함께 적는다. 그 밖의 차이는 CI가 막는다(db/README.md).
--   - RLS를 켜지 않는다. 정책 없는 RLS를 옮기면 소유자가 아닌 앱 역할은 오류 없이 0행을 받는다. 역할 권한으로 막는다.
--   - profiles.user_id는 auth.users를 참조하지 않는다. 계정과 profiles를 함께 지우는 일은 앱이 맡는다(MEG-303).
--   - service_role의 권한은 cs_api_{{env}}가 받는다. anon·authenticated와 storage 버킷은 없다.
--   - pg_cron 예약은 postgres DB에서 따로 만든다(cluster/02_purge_schedule.sql).

-- ---------------------------------------------------------------------------
-- 0. 앞으로 만들 객체의 기본 권한
-- ---------------------------------------------------------------------------
-- 함수는 만들 때 PUBLIC에 실행 권한이 생긴다. 소유자의 기본값에서 거두고, 필요한 역할에만 명시적으로 준다.
-- 스키마를 지정하면 전역 기본값이 사라지지 않으므로 지정하지 않는다.
alter default privileges revoke execute on functions from public;
-- 백업 역할은 나중에 추가한 표와 시퀀스도 읽는다. 빠지면 백업이 실패하거나 표가 누락된다.
alter default privileges in schema public grant select on tables to cs_backup_{{env}};
alter default privileges in schema public grant select on sequences to cs_backup_{{env}};

-- ---------------------------------------------------------------------------
-- 1. 노트
-- ---------------------------------------------------------------------------
create table public.subjects (
  id bigint generated always as identity primary key,
  name text not null unique check (char_length(name) between 1 and 100),
  created_at timestamptz not null default now()
);

create table public.notes (
  id bigint generated always as identity primary key,
  -- 앱에서 직접 만든 노트는 null. 가져오기를 다시 실행할 때 중복을 막는다.
  notion_page_id text unique,
  title text not null check (char_length(title) between 1 and 300),
  body_markdown text not null default ''
    constraint notes_body_markdown_length_check check (char_length(body_markdown) <= 200000),
  studied_on date,
  study_minutes integer check (study_minutes >= 0),
  importance text check (importance in ('상', '중', '하')),
  understanding smallint check (understanding between 1 and 5),
  needs_review boolean not null default false,
  memo text,
  parent_note_id bigint references public.notes (id) on delete set null,
  imported_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  is_published boolean not null default false,
  -- 제목이나 본문이 바뀔 때마다 1씩 오른다(notes_bump_revision).
  revision integer not null default 1 check (revision >= 1)
);

create index notes_parent_note_id_idx on public.notes (parent_note_id);

create table public.note_subjects (
  note_id bigint not null references public.notes (id) on delete cascade,
  subject_id bigint not null references public.subjects (id) on delete restrict,
  primary key (note_id, subject_id)
);

create index note_subjects_subject_id_idx on public.note_subjects (subject_id);

create table public.note_sources (
  id bigint generated always as identity primary key,
  note_id bigint not null references public.notes (id) on delete cascade,
  url text not null check (url ~* '^https?://'),
  label text,
  created_at timestamptz not null default now(),
  unique (note_id, url)
);

create table public.note_images (
  id bigint generated always as identity primary key,
  note_id bigint not null references public.notes (id) on delete cascade,
  notion_block_id text not null,
  storage_path text not null,
  alt text,
  created_at timestamptz not null default now(),
  unique (note_id, notion_block_id)
);

-- 이미지 저장소에서 지울 객체의 작업 목록
create table public.storage_delete_jobs (
  id bigint generated always as identity primary key,
  bucket text not null,
  object_path text not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  last_error_kind text,
  created_at timestamptz not null default now(),
  done_at timestamptz
);

-- ---------------------------------------------------------------------------
-- 2. 사용자와 용어
-- ---------------------------------------------------------------------------
create table public.profiles (
  -- 로그인 계정(Cognito)의 사용자 ID. DB 밖의 값이라 외래 키가 없다.
  user_id uuid primary key,
  role text not null check (role in ('operator', 'member')),
  is_active boolean not null default true,
  display_name text check (display_name is null or char_length(display_name) between 1 and 100)
);

create table public.terms (
  id bigint generated always as identity primary key,
  key text not null unique check (char_length(key) between 1 and 200),
  label text not null check (char_length(label) between 1 and 200),
  source text not null check (source in ('glossary', 'ai')),
  glossary_revision integer not null default 0 check (glossary_revision >= 0),
  -- 앱의 용어 키 정규화 결과(NFC, ASCII 소문자, 연속 공백 한 칸, 앞뒤 공백 없음)만 받는다.
  constraint terms_key_normalized_check check (
    key = normalize(key, NFC)
    and key = translate(key, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
    and key = btrim(regexp_replace(key, '\s+', ' ', 'g'))
  )
);

comment on column public.terms.glossary_revision is
  '사전 저장(E20 glossary_upsert_entry)마다 1씩 오르는 개정 번호. 사전 삭제(E21) 뒤에도 남아 재등록 시 이어서 오른다. 0은 저장 기록이 없거나 이 열을 추가하기 전에 저장된 항목이다.';

create table public.glossary_entries (
  term_id bigint primary key references public.terms (id) on delete cascade,
  body_markdown text not null default ''
    constraint glossary_entries_body_markdown_length_check check (char_length(body_markdown) <= 200000),
  updated_by uuid references public.profiles (user_id) on delete set null
);

create index glossary_entries_updated_by_idx on public.glossary_entries (updated_by);

create table public.glossary_images (
  id bigint generated always as identity primary key,
  term_id bigint not null references public.terms (id) on delete cascade,
  storage_path text not null,
  alt text
);

create index glossary_images_term_id_idx on public.glossary_images (term_id);

create table public.ai_explanations (
  id bigint generated always as identity primary key,
  term_id bigint references public.terms (id) on delete set null,
  term_key_snapshot text not null,
  note_id bigint references public.notes (id) on delete set null,
  note_revision integer,
  sentence_hash text,
  body text not null constraint ai_explanations_body_length_check check (char_length(body) <= 20000),
  model text not null,
  prompt_version text not null,
  review_status text not null default 'pending' check (review_status in ('pending', 'approved')),
  invalidated_at timestamptz,
  created_at timestamptz not null default now(),
  check (term_id is not null or invalidated_at is not null)
);

-- 용어마다 유효한 공유 설명은 하나다.
create unique index ai_explanations_active_term_idx on public.ai_explanations (term_id)
  where invalidated_at is null and term_id is not null;
create index ai_explanations_note_id_idx on public.ai_explanations (note_id);

create table public.term_views (
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  term_id bigint not null references public.terms (id) on delete cascade,
  study_date date not null,
  primary key (user_id, term_id, study_date)
);

create index term_views_term_id_idx on public.term_views (term_id);

create table public.favorites (
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  term_id bigint not null references public.terms (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, term_id)
);

create index favorites_term_id_idx on public.favorites (term_id);

create table public.favorite_events (
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  term_id bigint not null references public.terms (id) on delete cascade,
  study_date date not null,
  primary key (user_id, term_id, study_date)
);

create index favorite_events_term_id_idx on public.favorite_events (term_id);

-- ---------------------------------------------------------------------------
-- 3. 퀴즈와 신고
-- ---------------------------------------------------------------------------
create table public.quiz_sets (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  quiz_date date not null,
  source_date date not null,
  status text not null default 'generating' check (status in ('generating', 'ready', 'failed')),
  lease_expires_at timestamptz,
  attempt integer not null default 0 check (attempt >= 0),
  unique (user_id, quiz_date),
  check (quiz_date = source_date + 1)
);

create table public.quiz_set_terms (
  set_id bigint not null references public.quiz_sets (id) on delete cascade,
  term_id bigint not null references public.terms (id) on delete cascade,
  reason text not null check (reason in ('viewed', 'favorited')),
  primary key (set_id, term_id)
);

create index quiz_set_terms_term_id_idx on public.quiz_set_terms (term_id);

create table public.quiz_items (
  id bigint generated always as identity primary key,
  set_id bigint not null references public.quiz_sets (id) on delete cascade,
  term_id bigint references public.terms (id) on delete set null,
  question text not null,
  answer text not null,
  explanation text not null,
  difficulty text not null check (difficulty in ('상', '중', '하'))
);

create index quiz_items_set_id_idx on public.quiz_items (set_id);
create unique index quiz_items_set_term_idx on public.quiz_items (set_id, term_id) where term_id is not null;
create index quiz_items_term_id_idx on public.quiz_items (term_id);

create table public.quiz_answers (
  item_id bigint primary key references public.quiz_items (id) on delete cascade,
  user_answer text not null
    constraint quiz_answers_user_answer_length_check check (char_length(user_answer) <= 1000),
  answered_at timestamptz not null default now()
);

create table public.quiz_followups (
  item_id bigint not null references public.quiz_items (id) on delete cascade,
  seq smallint not null check (seq in (1, 2)),
  question text
    constraint quiz_followups_question_length_check check (question is null or char_length(question) <= 1000),
  user_answer text
    constraint quiz_followups_user_answer_length_check check (user_answer is null or char_length(user_answer) <= 1000),
  created_at timestamptz not null default now(),
  primary key (item_id, seq)
);

create table public.reports (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  ai_explanation_id bigint references public.ai_explanations (id) on delete restrict,
  quiz_item_id bigint references public.quiz_items (id) on delete cascade,
  body text not null default '' constraint reports_body_length_check check (char_length(body) <= 1000),
  status text not null default 'open' check (status in ('open', 'resolved')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  -- 신고 대상은 AI 설명과 퀴즈 문항 중 정확히 하나다.
  check ((ai_explanation_id is not null) <> (quiz_item_id is not null))
);

create index reports_user_id_idx on public.reports (user_id);
create index reports_ai_explanation_id_idx on public.reports (ai_explanation_id);
create index reports_quiz_item_id_idx on public.reports (quiz_item_id);
create unique index reports_open_ai_explanation_idx on public.reports (user_id, ai_explanation_id)
  where status = 'open' and ai_explanation_id is not null;
create unique index reports_open_quiz_item_idx on public.reports (user_id, quiz_item_id)
  where status = 'open' and quiz_item_id is not null;

-- ---------------------------------------------------------------------------
-- 4. AI 사용 원장과 속도 제한
-- ---------------------------------------------------------------------------
create table public.ai_usage_ledger (
  id bigint generated always as identity primary key,
  user_id uuid references public.profiles (user_id) on delete set null,
  kind text not null check (kind in ('explain', 'quiz', 'followup', 'agent')),
  idempotency_key text not null unique,
  reserved_usd numeric(12, 6) not null check (reserved_usd >= 0),
  actual_usd numeric(12, 6) check (actual_usd >= 0),
  input_tokens integer check (input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  attempt_no integer not null default 1 check (attempt_no >= 1),
  settle_basis text check (settle_basis in ('usage', 'reserved_fallback')),
  settled_at timestamptz,
  status text not null default 'reserved' check (status in ('reserved', 'settled', 'released')),
  kst_date date not null,
  created_at timestamptz not null default now(),
  constraint ai_usage_ledger_check check (
    status <> 'settled' or (actual_usd is not null and settled_at is not null and settle_basis is not null)
  ),
  constraint ai_usage_ledger_check1 check (
    settle_basis is distinct from 'usage' or (input_tokens is not null and output_tokens is not null)
  )
);

comment on column public.ai_usage_ledger.idempotency_key is
  'E09 {user_id}:{Idempotency-Key}:{attempt_no} / E11 {user_id}:quiz:{set_id}:{quiz_sets.attempt}:{attempt_no} / E13 {user_id}:followup:{서버 요청 id}:{attempt_no} / E29 {user_id}:agent:{Idempotency-Key}:{attempt_no}';
comment on column public.ai_usage_ledger.attempt_no is
  '호출 안 재시도 번호 + 1. 첫 시도가 1이고 사용자별 하루 한도 N은 attempt_no = 1인 행만 센다';

create index ai_usage_ledger_kst_date_idx on public.ai_usage_ledger (kst_date);
create index ai_usage_ledger_user_id_idx on public.ai_usage_ledger (user_id);
create index ai_usage_ledger_reserved_created_at_idx on public.ai_usage_ledger (created_at) where status = 'reserved';

create table public.rate_limit_counters (
  key text not null,
  window_start timestamptz not null,
  hits integer not null check (hits > 0),
  primary key (key, window_start)
);

create index rate_limit_counters_window_start_idx on public.rate_limit_counters (window_start);

-- ---------------------------------------------------------------------------
-- 5. CS Agent 대화
-- ---------------------------------------------------------------------------
create table public.ai_conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  origin text not null check (origin in ('note', 'wiki', 'none')),
  note_id bigint references public.notes (id) on delete cascade,
  note_revision integer check (note_revision >= 1),
  wiki_ref text check (wiki_ref is null or char_length(wiki_ref) between 1 and 1000),
  topic_label text not null default '' check (char_length(topic_label) <= 300),
  created_at timestamptz not null default now(),
  last_active_at timestamptz not null default now(),
  unique (id, user_id),
  check (
    (origin = 'note' and note_id is not null and note_revision is not null and wiki_ref is null)
    or (origin = 'wiki' and note_id is null and note_revision is null and wiki_ref is not null)
    or (origin = 'none' and note_id is null and note_revision is null and wiki_ref is null)
  )
);

create index ai_conversations_user_id_idx on public.ai_conversations (user_id);
create index ai_conversations_note_id_idx on public.ai_conversations (note_id) where note_id is not null;
create index ai_conversations_last_active_at_idx on public.ai_conversations (last_active_at);

create table public.ai_conversation_selections (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.ai_conversations (id) on delete cascade,
  note_id bigint not null references public.notes (id) on delete cascade,
  note_revision integer not null check (note_revision >= 1),
  start integer not null check (start >= 0),
  "end" integer not null,
  text_snapshot text not null check (char_length(text_snapshot) between 1 and 2000),
  excluded_at timestamptz,
  created_at timestamptz not null default now(),
  check ("end" > start)
);

create index ai_conversation_selections_conversation_id_idx on public.ai_conversation_selections (conversation_id);
create index ai_conversation_selections_note_id_idx on public.ai_conversation_selections (note_id);

create table public.ai_turns (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  seq integer not null check (seq >= 1),
  idempotency_key uuid not null,
  question_kind text not null check (question_kind in ('free', 'suggested', 'preset')),
  question_text text not null check (char_length(question_text) between 1 and 1000),
  preset text check (preset in ('detail', 'simple', 'example')),
  from_turn_id uuid references public.ai_turns (id) on delete set null,
  reply jsonb,
  retry_of_turn_id uuid references public.ai_turns (id) on delete set null,
  status text not null default 'running' check (status in ('running', 'completed', 'cancelled', 'failed')),
  failure text check (failure in ('error', 'interrupted', 'limit')),
  step text check (step in ('understand', 'retrieve', 'compose')),
  paragraph_count integer check (paragraph_count >= 0),
  result jsonb,
  ledger_id bigint references public.ai_usage_ledger (id) on delete set null,
  model_id text,
  prompt_version text,
  retrieval_version text,
  lease_expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (conversation_id, seq),
  unique (user_id, idempotency_key),
  -- 턴의 사용자는 대화의 사용자와 같아야 한다.
  foreign key (conversation_id, user_id) references public.ai_conversations (id, user_id) on delete cascade,
  constraint ai_turns_check check ((question_kind = 'preset') = (preset is not null)),
  constraint ai_turns_check1 check ((status = 'failed') = (failure is not null)),
  constraint ai_turns_check2 check ((status = 'completed') = (result is not null)),
  constraint ai_turns_check3 check ((status = 'running') = (finished_at is null))
);

-- 대화마다 진행 중인 턴은 하나다.
create unique index ai_turns_one_running_per_conversation_idx on public.ai_turns (conversation_id)
  where status = 'running';
create index ai_turns_from_turn_id_idx on public.ai_turns (from_turn_id) where from_turn_id is not null;
create index ai_turns_retry_of_turn_id_idx on public.ai_turns (retry_of_turn_id) where retry_of_turn_id is not null;
create index ai_turns_ledger_id_idx on public.ai_turns (ledger_id) where ledger_id is not null;

create table public.ai_turn_sources (
  turn_id uuid not null references public.ai_turns (id) on delete cascade,
  ref integer not null check (ref >= 1),
  source_kind text not null check (source_kind in ('note', 'wiki')),
  source_id text not null check (char_length(source_id) between 1 and 200),
  cited_revision text not null check (char_length(cited_revision) between 1 and 200),
  title text not null check (char_length(title) between 1 and 300),
  section text,
  excerpt text,
  paragraph_snapshot text not null check (char_length(paragraph_snapshot) between 1 and 20000),
  primary key (turn_id, ref)
);

-- ---------------------------------------------------------------------------
-- 6. 노트 함수
-- ---------------------------------------------------------------------------
create function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create function public.bump_note_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.title is distinct from old.title
     or new.body_markdown is distinct from old.body_markdown then
    new.revision := old.revision + 1;
  end if;
  return new;
end;
$$;

create function public.enqueue_note_image_delete_jobs(p_note_id bigint, p_bucket text)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
begin
  insert into public.storage_delete_jobs (bucket, object_path)
  select p_bucket, ni.storage_path
  from public.note_images ni
  where ni.note_id = p_note_id;

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create function public.import_notion_note(
  p_notion_page_id uuid,
  p_title text,
  p_body_markdown text,
  p_studied_on date,
  p_subject_names text[]
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_note_id bigint;
  v_subject_id bigint;
  v_name text;
begin
  if p_notion_page_id is null then
    raise exception using errcode = '22023', message = 'page_id_required';
  end if;

  select id into v_note_id from public.notes
    where notion_page_id = p_notion_page_id::text;
  if found then
    return jsonb_build_object('id', v_note_id, 'created', false);
  end if;

  if p_subject_names is null or cardinality(p_subject_names) > 100
     or exists (select 1 from unnest(p_subject_names) as s(name)
                where name is null or char_length(name) not between 1 and 100) then
    raise exception using errcode = '22023', message = 'invalid_subject_names';
  end if;

  insert into public.notes (notion_page_id, title, body_markdown, studied_on, is_published, imported_at)
    values (p_notion_page_id::text, p_title, p_body_markdown, p_studied_on, false, now())
    on conflict (notion_page_id) do nothing
    returning id into v_note_id;
  if not found then
    select id into v_note_id from public.notes where notion_page_id = p_notion_page_id::text;
    if v_note_id is null then
      raise exception using errcode = '40001', message = 'retry_import';
    end if;
    return jsonb_build_object('id', v_note_id, 'created', false);
  end if;

  -- Stable ordering avoids opposite subject lock ordering across concurrent imports.
  for v_name in select distinct name from unnest(p_subject_names) as s(name) order by name loop
    insert into public.subjects (name) values (v_name) on conflict (name) do nothing;
    select id into v_subject_id from public.subjects where name = v_name;
    insert into public.note_subjects (note_id, subject_id) values (v_note_id, v_subject_id);
  end loop;
  return jsonb_build_object('id', v_note_id, 'created', true);
end;
$$;

create function public.note_update(p_note_id bigint, p_fields jsonb, p_expected_revision integer)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_old public.notes;
  v_new public.notes;
begin
  select * into v_old from public.notes where id = p_note_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if p_expected_revision is not null and p_expected_revision <> v_old.revision then
    return jsonb_build_object('status', 'stale_revision');
  end if;

  update public.notes set
    title = case when p_fields ? 'title' then p_fields ->> 'title' else title end,
    body_markdown = case when p_fields ? 'body_markdown' then p_fields ->> 'body_markdown' else body_markdown end,
    studied_on = case when p_fields ? 'studied_on' then (p_fields ->> 'studied_on')::date else studied_on end,
    study_minutes = case when p_fields ? 'study_minutes' then (p_fields ->> 'study_minutes')::integer else study_minutes end,
    importance = case when p_fields ? 'importance' then p_fields ->> 'importance' else importance end,
    understanding = case when p_fields ? 'understanding' then (p_fields ->> 'understanding')::smallint else understanding end,
    needs_review = case when p_fields ? 'needs_review' then (p_fields ->> 'needs_review')::boolean else needs_review end,
    memo = case when p_fields ? 'memo' then p_fields ->> 'memo' else memo end,
    is_published = case when p_fields ? 'is_published' then (p_fields ->> 'is_published')::boolean else is_published end
  where id = p_note_id
  returning * into v_new;

  if v_new.revision <> v_old.revision or (v_old.is_published and not v_new.is_published) then
    perform public.ai_invalidate_explanations(p_note_id, null, null);
  end if;

  return jsonb_build_object(
    'status', 'ok', 'id', v_new.id, 'revision', v_new.revision, 'is_published', v_new.is_published
  );
end;
$$;

create function public.note_delete(p_note_id bigint, p_bucket text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_jobs jsonb;
begin
  perform 1 from public.notes where id = p_note_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  with inserted as (
    insert into public.storage_delete_jobs (bucket, object_path)
    select p_bucket, ni.storage_path from public.note_images ni where ni.note_id = p_note_id
    returning id, object_path
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'path', j.object_path) order by j.id), '[]'::jsonb)
    into v_jobs
    from inserted j;

  perform public.ai_invalidate_explanations(p_note_id, null, null);
  delete from public.notes where id = p_note_id;

  return jsonb_build_object('status', 'ok', 'jobs', v_jobs);
end;
$$;

create function public.note_image_delete_result(p_job_ids bigint[], p_bucket text, p_error_kind text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_error_kind is not null and p_error_kind not in ('storage_unavailable', 'storage_rejected') then
    raise exception 'unsupported storage error kind';
  end if;

  if p_error_kind is null then
    -- 앞서 pending을 읽은 동시 요청이 뒤늦게 성공한 경우에도 실제 삭제 성공이 우선한다.
    update public.storage_delete_jobs
       set status = 'done', done_at = now(), last_error_kind = null
     where id = any(p_job_ids) and bucket = p_bucket and status in ('pending', 'failed');
  else
    -- 행 잠금 안에서 누적한다. 다른 호출의 성공을 덮거나 실패 횟수를 유실하지 않는다.
    update public.storage_delete_jobs
       set attempts = case when attempts >= 4 then 5 else attempts + 1 end,
           last_error_kind = p_error_kind,
           status = case when attempts >= 4 then 'failed' else 'pending' end
     where id = any(p_job_ids) and bucket = p_bucket and status = 'pending';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. 용어 사전과 AI 설명 함수
-- ---------------------------------------------------------------------------
create function public.ai_invalidate_explanations(p_note_id bigint, p_term_id bigint, p_explanation_id bigint)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
begin
  if num_nonnulls(p_note_id, p_term_id, p_explanation_id) <> 1 then
    raise exception 'exactly one invalidation target is required';
  end if;

  update public.ai_explanations
     set invalidated_at = now()
   where invalidated_at is null
     and (note_id = p_note_id or term_id = p_term_id or id = p_explanation_id);

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create function public.ai_store_explanation(
  p_note_id bigint,
  p_note_revision integer,
  p_term_key text,
  p_term_label text,
  p_sentence_hash text,
  p_body text,
  p_model text,
  p_prompt_version text
)
returns table (
  out_outcome text,
  out_term_id bigint,
  out_explanation_id bigint,
  out_body text,
  out_review_status text
)
language plpgsql
set search_path = ''
as $$
declare
  v_is_published boolean;
  v_revision integer;
  v_term_id bigint;
  v_explanation_id bigint;
begin
  if p_note_id is null or p_note_revision is null
     or p_term_key is null or char_length(p_term_key) not between 1 and 200
     or p_term_label is null or char_length(p_term_label) not between 1 and 200
     or p_body is null or btrim(p_body) = ''
     or p_model is null or p_prompt_version is null then
    raise exception 'invalid ai explanation arguments';
  end if;

  select n.is_published, n.revision
    into v_is_published, v_revision
    from public.notes n
   where n.id = p_note_id
     for share;

  if not found or not v_is_published or v_revision <> p_note_revision then
    out_outcome := 'one_off';
    return next;
    return;
  end if;

  select t.id into v_term_id from public.terms t where t.key = p_term_key;
  if v_term_id is null then
    insert into public.terms (key, label, source)
    values (p_term_key, p_term_label, 'ai')
    on conflict (key) do nothing
    returning id into v_term_id;
    if v_term_id is null then
      -- 같은 용어를 동시에 만든 요청이 먼저 넣었다. 그 행을 다시 읽어 이어간다.
      select t.id into v_term_id from public.terms t where t.key = p_term_key;
    end if;
  end if;

  -- MEG-81: 사전 존재를 확인하기 전에 용어 행을 FOR SHARE로 잠근다. 커밋 전인 사전 등록(E20)이 있으면 그것이 끝날
  -- 때까지 여기서 기다리고, 다음 문장은 새 스냅샷으로 E20이 커밋한 사전 행을 본다. 잠금은 이 함수가 속한 트랜잭션이
  -- 끝날 때까지 유지되므로, 아래에서 설명을 넣는 동안 E20이 끼어들 수 없고 E20은 이 설명이 커밋된 뒤 무효화한다.
  perform 1 from public.terms t where t.id = v_term_id for share;

  if exists (select 1 from public.glossary_entries g where g.term_id = v_term_id) then
    out_outcome := 'glossary';
    out_term_id := v_term_id;
    return next;
    return;
  end if;

  insert into public.ai_explanations
    (term_id, term_key_snapshot, note_id, note_revision, sentence_hash, body, model, prompt_version)
  values
    (v_term_id, p_term_key, p_note_id, p_note_revision, p_sentence_hash, p_body, p_model, p_prompt_version)
  on conflict (term_id) where invalidated_at is null and term_id is not null do nothing
  returning id into v_explanation_id;

  out_term_id := v_term_id;
  if v_explanation_id is null then
    -- 활성 설명이 이미 있다. 그 설명을 돌려준다.
    select e.id, e.body, e.review_status
      into v_explanation_id, out_body, out_review_status
      from public.ai_explanations e
     where e.term_id = v_term_id
       and e.invalidated_at is null;
    out_outcome := 'existing';
    out_explanation_id := v_explanation_id;
  else
    out_outcome := 'stored';
    out_explanation_id := v_explanation_id;
    out_body := p_body;
    out_review_status := 'pending';
  end if;
  return next;
end;
$$;

create function public.glossary_upsert_entry(p_key text, p_label text, p_body_markdown text, p_updated_by uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_term_id bigint;
  v_created boolean;
begin
  -- MEG-249: 새 용어는 1, 이미 있는 용어(AI 용어였거나 사전에서 지운 용어 포함)는 지금 번호 + 1이다.
  insert into public.terms as t (key, label, source, glossary_revision)
  values (p_key, p_label, 'glossary', 1)
  on conflict (key) do update
    set label = excluded.label,
        source = 'glossary',
        glossary_revision = t.glossary_revision + 1
  returning id into v_term_id;

  insert into public.glossary_entries (term_id, body_markdown, updated_by)
  values (v_term_id, p_body_markdown, p_updated_by)
  on conflict on constraint glossary_entries_pkey do update
    set body_markdown = excluded.body_markdown,
        updated_by = excluded.updated_by
  -- 새로 넣은 행은 xmax가 0이다. 충돌로 갱신한 행은 0이 아니다.
  returning (xmax = 0) into v_created;

  perform public.ai_invalidate_explanations(null, v_term_id, null);

  return (
    select jsonb_build_object('id', t.id, 'key', t.key, 'label', t.label, 'created', v_created)
    from public.terms t
    where t.id = v_term_id
  );
end;
$$;

create function public.glossary_delete_entry(p_term_id bigint, p_bucket text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_jobs jsonb;
begin
  -- 잠금 순서는 E20(glossary_upsert_entry)과 같게 terms → glossary_entries다. 반대 순서면 둘이 서로를 기다린다(교착).
  -- terms는 FOR NO KEY UPDATE로 잡는다. glossary_add_image가 glossary_images를 넣을 때 외래 키 확인으로 terms에
  -- FOR KEY SHARE를 거는데, FOR UPDATE면 그것과 충돌해 E22와 교착할 수 있다.
  perform 1 from public.terms where id = p_term_id for no key update;
  -- 같은 용어에 이미지를 붙이는 요청(glossary_add_image의 FOR SHARE)과 순서를 정한다.
  perform 1 from public.glossary_entries where term_id = p_term_id for update;
  if not found then
    return null;
  end if;

  with deleted as (
    delete from public.glossary_images
    where term_id = p_term_id
    returning storage_path
  ), jobs as (
    insert into public.storage_delete_jobs (bucket, object_path)
    select p_bucket, storage_path from deleted
    returning id, object_path
  )
  select coalesce(jsonb_agg(jsonb_build_object('job_id', id, 'object_path', object_path) order by id), '[]'::jsonb)
    into v_jobs
  from jobs;

  delete from public.glossary_entries where term_id = p_term_id;
  update public.terms set source = 'ai' where id = p_term_id;

  return jsonb_build_object('jobs', v_jobs);
end;
$$;

create function public.glossary_add_image(p_term_id bigint, p_storage_path text, p_alt text, p_job_id bigint)
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_image_id bigint;
begin
  -- E21과 동시에 오면 둘 중 하나가 먼저 끝난다. 사전 설명이 없는 용어에 이미지 행이 남지 않게 한다.
  perform 1 from public.glossary_entries where term_id = p_term_id for share;
  if not found then
    return null;
  end if;

  insert into public.glossary_images (term_id, storage_path, alt)
  values (p_term_id, p_storage_path, p_alt)
  returning id into v_image_id;

  delete from public.storage_delete_jobs
  where id = p_job_id and status = 'pending' and object_path = p_storage_path;
  -- 작업이 이미 처리됐거나(객체가 지워졌을 수 있다) 경로가 다르면 이미지 행을 남기지 않는다. 남기면 행이 없는 객체를
  -- 가리키거나, 남은 작업이 나중에 살아 있는 이미지의 객체를 지운다. 예외로 이 트랜잭션 전체를 되돌린다(앱은 500).
  -- 삭제 작업을 처리하는 작업자를 만들 때는 올리는 중인 작업(방금 만든 pending)을 건너뛰는 유예 시간이 필요하다.
  if not found then
    raise exception 'glossary upload job % is missing or already processed', p_job_id;
  end if;

  return v_image_id;
end;
$$;

create function public.glossary_delete_image(p_term_id bigint, p_image_id bigint, p_bucket text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_path text;
  v_job_id bigint;
begin
  delete from public.glossary_images
  where id = p_image_id and term_id = p_term_id
  returning storage_path into v_path;
  if not found then
    return null;
  end if;

  insert into public.storage_delete_jobs (bucket, object_path)
  values (p_bucket, v_path)
  returning id into v_job_id;

  return jsonb_build_object('job_id', v_job_id, 'object_path', v_path);
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. AI 원장, 퀴즈, 속도 제한 함수
-- ---------------------------------------------------------------------------
create function public.ai_check_limit(
  p_user_id uuid,
  p_kind text,
  p_reserved_usd numeric,
  p_daily_budget_usd numeric,
  p_monthly_budget_usd numeric,
  p_user_daily_share numeric,
  p_user_daily_count_limit integer,
  p_kind_daily_share numeric default null,
  p_attempt_no integer default 1
)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  v_kst_date date := (now() at time zone 'Asia/Seoul')::date;
  v_kind_share numeric := coalesce(p_kind_daily_share, case when p_kind = 'agent' then 0.70 end);
  v_month_total numeric;
  v_day_total numeric;
  v_user_total numeric;
  v_kind_total numeric;
  v_user_count integer;
begin
  if p_user_id is null
     or p_kind is null or p_kind not in ('explain', 'quiz', 'followup', 'agent')
     or p_attempt_no is null or p_attempt_no < 1
     or p_reserved_usd is null or p_reserved_usd < 0
     or p_daily_budget_usd is null or p_daily_budget_usd <= 0
     or p_monthly_budget_usd is null or p_monthly_budget_usd <= 0
     or p_user_daily_share is null or p_user_daily_share <= 0 or p_user_daily_share > 1
     or p_kind_daily_share <= 0 or p_kind_daily_share > 1
     or p_user_daily_count_limit < 1 then
    raise exception 'invalid ai limit arguments';
  end if;

  select
    coalesce(sum(coalesce(l.actual_usd, l.reserved_usd)), 0),
    coalesce(sum(coalesce(l.actual_usd, l.reserved_usd)) filter (where l.kst_date = v_kst_date), 0),
    coalesce(sum(coalesce(l.actual_usd, l.reserved_usd))
             filter (where l.kst_date = v_kst_date and l.user_id = p_user_id), 0),
    coalesce(sum(coalesce(l.actual_usd, l.reserved_usd))
             filter (where l.kst_date = v_kst_date and l.kind = p_kind), 0),
    count(*) filter (where l.kst_date = v_kst_date and l.user_id = p_user_id
                       and l.kind = p_kind and l.attempt_no = 1)
    into v_month_total, v_day_total, v_user_total, v_kind_total, v_user_count
    from public.ai_usage_ledger l
   where l.status in ('reserved', 'settled')
     and l.kst_date between date_trunc('month', v_kst_date)::date and v_kst_date;

  return not (
    v_month_total + p_reserved_usd > p_monthly_budget_usd
    or v_day_total + p_reserved_usd > p_daily_budget_usd
    or v_user_total + p_reserved_usd > p_daily_budget_usd * p_user_daily_share
    or (v_kind_share is not null and v_kind_total + p_reserved_usd > p_daily_budget_usd * v_kind_share)
    or (p_user_daily_count_limit is not null and p_attempt_no = 1
        and v_user_count >= p_user_daily_count_limit)
  );
end;
$$;

create function public.ai_reserve(
  p_user_id uuid,
  p_kind text,
  p_idempotency_key text,
  p_attempt_no integer,
  p_reserved_usd numeric,
  p_daily_budget_usd numeric,
  p_monthly_budget_usd numeric,
  p_user_daily_share numeric,
  p_user_daily_count_limit integer,
  p_kind_daily_share numeric default null
)
returns table (outcome text, ledger_id bigint, ledger_status text)
language plpgsql
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_kst_date date := (now() at time zone 'Asia/Seoul')::date;
begin
  if p_user_id is null
     or p_kind is null or p_kind not in ('explain', 'quiz', 'followup', 'agent')
     or p_idempotency_key is null or p_idempotency_key = ''
     or p_attempt_no is null or p_attempt_no < 1
     or p_reserved_usd is null or p_reserved_usd < 0
     or p_daily_budget_usd is null or p_daily_budget_usd <= 0
     or p_monthly_budget_usd is null or p_monthly_budget_usd <= 0
     or p_user_daily_share is null or p_user_daily_share <= 0 or p_user_daily_share > 1
     or p_kind_daily_share <= 0 or p_kind_daily_share > 1
     or p_user_daily_count_limit < 1 then
    raise exception 'invalid ai reservation arguments';
  end if;

  -- 모든 예약을 한 줄로 세운다. 합계를 읽고 넣는 사이에 다른 예약이 끼지 못해 동시 요청이 한도를 함께 넘지 못한다.
  -- 잠금은 트랜잭션이 끝나면 풀린다.
  perform pg_advisory_xact_lock(hashtextextended('public.ai_reserve', 0));

  -- 10분 넘게 reserved로 남은 행은 과금 여부를 모르므로 예약액 그대로 정산한다(spec v0.2 5.3절 6번).
  update public.ai_usage_ledger
     set status = 'settled', settle_basis = 'reserved_fallback', actual_usd = reserved_usd, settled_at = v_now
   where status = 'reserved' and created_at < v_now - interval '10 minutes';

  select l.id, l.status into ledger_id, ledger_status
    from public.ai_usage_ledger l
   where l.idempotency_key = p_idempotency_key;
  if found then
    outcome := 'exists';
    return next;
    return;
  end if;

  -- 잠금을 잡은 뒤의 새 문장이라 다른 트랜잭션이 커밋한 예약까지 보고 판정한다.
  if not public.ai_check_limit(
       p_user_id => p_user_id,
       p_kind => p_kind,
       p_reserved_usd => p_reserved_usd,
       p_daily_budget_usd => p_daily_budget_usd,
       p_monthly_budget_usd => p_monthly_budget_usd,
       p_user_daily_share => p_user_daily_share,
       p_user_daily_count_limit => p_user_daily_count_limit,
       p_kind_daily_share => p_kind_daily_share,
       p_attempt_no => p_attempt_no) then
    outcome := 'limit_reached';
    ledger_id := null;
    ledger_status := null;
    return next;
    return;
  end if;

  insert into public.ai_usage_ledger (user_id, kind, idempotency_key, reserved_usd, attempt_no, kst_date)
  values (p_user_id, p_kind, p_idempotency_key, p_reserved_usd, p_attempt_no, v_kst_date)
  returning id into ledger_id;
  outcome := 'reserved';
  ledger_status := 'reserved';
  return next;
end;
$$;

create function public.ai_settle(
  p_ledger_id bigint,
  p_outcome text,
  p_actual_usd numeric,
  p_input_tokens integer,
  p_output_tokens integer
)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  if p_ledger_id is null or p_outcome is null then
    raise exception 'invalid ai settlement arguments';
  end if;

  if p_outcome = 'usage' then
    if p_actual_usd is null or p_actual_usd < 0
       or p_input_tokens is null or p_input_tokens < 0
       or p_output_tokens is null or p_output_tokens < 0 then
      raise exception 'invalid ai settlement arguments';
    end if;
    update public.ai_usage_ledger
       set status = 'settled', settle_basis = 'usage', actual_usd = p_actual_usd,
           input_tokens = p_input_tokens, output_tokens = p_output_tokens, settled_at = now()
     where id = p_ledger_id and status = 'reserved';
  elsif p_outcome = 'reserved_fallback' then
    update public.ai_usage_ledger
       set status = 'settled', settle_basis = 'reserved_fallback', actual_usd = reserved_usd, settled_at = now()
     where id = p_ledger_id and status = 'reserved';
  elsif p_outcome = 'released' then
    update public.ai_usage_ledger
       set status = 'released'
     where id = p_ledger_id and status = 'reserved';
  else
    raise exception 'invalid ai settlement arguments';
  end if;

  return found;
end;
$$;

create function public.ai_claim_quiz_set(
  p_user_id uuid,
  p_quiz_date date,
  p_source_date date,
  p_reserved_usd numeric,
  p_daily_budget_usd numeric,
  p_monthly_budget_usd numeric,
  p_user_daily_share numeric,
  p_lease_seconds integer,
  p_max_attempts integer
)
returns table (outcome text, set_id bigint, attempt integer, ledger_id bigint)
language plpgsql
set search_path = ''
as $$
declare
  v_status text;
  v_lease timestamptz;
  v_reserve record;
begin
  if p_user_id is null or p_quiz_date is null or p_source_date is null
     or p_lease_seconds is null or p_lease_seconds < 1
     or p_max_attempts is null or p_max_attempts < 1 then
    raise exception 'invalid quiz claim arguments';
  end if;

  begin
    insert into public.quiz_sets (user_id, quiz_date, source_date)
    values (p_user_id, p_quiz_date, p_source_date)
    on conflict (user_id, quiz_date) do nothing;

    select q.id, q.status, q.lease_expires_at, q.attempt
      into set_id, v_status, v_lease, attempt
      from public.quiz_sets q
     where q.user_id = p_user_id and q.quiz_date = p_quiz_date
       for update;

    if v_status = 'ready' then
      outcome := 'ready';
      return next;
      return;
    end if;
    -- 방금 만든 행은 attempt 0에 선점 만료 시각이 없다. 그 밖의 generating은 만료 전이면 다른 요청이 만드는 중이다.
    if v_status = 'generating' and v_lease is not null and v_lease > now() then
      outcome := 'generating';
      return next;
      return;
    end if;
    if attempt >= p_max_attempts then
      update public.quiz_sets set status = 'failed', lease_expires_at = null
       where id = set_id and status <> 'failed';
      outcome := 'failed';
      return next;
      return;
    end if;

    attempt := attempt + 1;
    update public.quiz_sets
       set status = 'generating', lease_expires_at = now() + make_interval(secs => p_lease_seconds),
           attempt = ai_claim_quiz_set.attempt
     where id = set_id;

    select r.outcome, r.ledger_id into v_reserve
      from public.ai_reserve(
        p_user_id => p_user_id,
        p_kind => 'quiz',
        p_idempotency_key => format('%s:quiz:%s:%s:1', p_user_id, set_id, attempt),
        p_attempt_no => 1,
        p_reserved_usd => p_reserved_usd,
        p_daily_budget_usd => p_daily_budget_usd,
        p_monthly_budget_usd => p_monthly_budget_usd,
        p_user_daily_share => p_user_daily_share,
        p_user_daily_count_limit => null,
        p_kind_daily_share => null
      ) r;
    if v_reserve.outcome = 'limit_reached' then
      raise exception using errcode = 'MEG01', message = 'ai_limit_reached';
    end if;
    if v_reserve.outcome <> 'reserved' then
      -- 새 선점 번호의 키가 이미 있을 수 없다. 있으면 상태가 어긋난 것이다.
      raise exception 'quiz reservation key already exists';
    end if;
    ledger_id := v_reserve.ledger_id;
    outcome := 'claimed';
    return next;
  exception
    when sqlstate 'MEG01' then
      outcome := 'limit_reached';
      set_id := null;
      attempt := null;
      ledger_id := null;
      return next;
  end;
end;
$$;

create function public.quiz_store_items(p_set_id bigint, p_attempt integer, p_items jsonb)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_item jsonb;
begin
  if p_set_id is null or p_attempt is null or p_items is null
     or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) not between 1 and 10 then
    raise exception 'invalid quiz items arguments';
  end if;

  perform 1
    from public.quiz_sets q
   where q.id = p_set_id and q.attempt = p_attempt and q.status = 'generating'
     for update;
  if not found then
    return 'stale';
  end if;

  insert into public.quiz_set_terms (set_id, term_id, reason)
  select p_set_id, (e.item ->> 'term_id')::bigint, e.item ->> 'reason'
    from jsonb_array_elements(p_items) as e(item);

  -- 문항은 배열 순서대로 한 행씩 넣는다. INSERT ... SELECT ... ORDER BY의 행 순서는 id 부여 순서를 보장하지 않으므로,
  -- 반복문으로 id가 배열 순서를 따르게 한다(최대 10개).
  for v_item in
    select e.item from jsonb_array_elements(p_items) with ordinality as e(item, n) order by e.n
  loop
    insert into public.quiz_items (set_id, term_id, question, answer, explanation, difficulty)
    values (
      p_set_id,
      (v_item ->> 'term_id')::bigint,
      v_item ->> 'question',
      v_item ->> 'answer',
      v_item ->> 'explanation',
      v_item ->> 'difficulty'
    );
  end loop;

  update public.quiz_sets
     set status = 'ready', lease_expires_at = null
   where id = p_set_id;
  return 'stored';
end;
$$;

create function public.rate_limit_hit(p_key text, p_limit integer, p_window_seconds integer)
returns table (allowed boolean, retry_after_seconds integer)
language plpgsql
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window_start timestamptz;
  v_hits integer;
begin
  -- 창은 하루 이하만 받는다(아래 정리가 하루 넘은 창을 지우므로).
  if p_key is null or p_key = '' or p_limit < 1 or p_window_seconds < 1 or p_window_seconds > 86400 then
    raise exception 'invalid rate limit arguments';
  end if;

  v_window_start := to_timestamp(floor(extract(epoch from v_now) / p_window_seconds) * p_window_seconds);

  insert into public.rate_limit_counters as c (key, window_start, hits)
  values (p_key, v_window_start, 1)
  on conflict (key, window_start) do update set hits = c.hits + 1
  returning c.hits into v_hits;

  if random() < 0.01 then
    delete from public.rate_limit_counters where window_start < v_now - interval '1 day';
  end if;

  allowed := v_hits <= p_limit;
  -- 다음 창이 시작할 때까지 남은 초(올림, 최소 1)
  retry_after_seconds := greatest(
    ceil(extract(epoch from (v_window_start + make_interval(secs => p_window_seconds) - v_now)))::integer,
    1
  );
  return next;
end;
$$;

create function public.rate_limit_release(p_key text, p_window_seconds integer)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_window_start timestamptz;
begin
  if p_key is null or p_key = '' or p_window_seconds < 1 or p_window_seconds > 86400 then
    raise exception 'invalid rate limit arguments';
  end if;

  v_window_start := to_timestamp(floor(extract(epoch from clock_timestamp()) / p_window_seconds) * p_window_seconds);

  -- hits는 1 이상이어야 하므로 1이면 행을 지운다.
  update public.rate_limit_counters set hits = hits - 1
  where key = p_key and window_start = v_window_start and hits > 1;
  if not found then
    delete from public.rate_limit_counters
    where key = p_key and window_start = v_window_start and hits <= 1;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. CS Agent 함수
-- ---------------------------------------------------------------------------
create function public.agent_claim_turn(
  p_user_id uuid,
  p_conversation_id uuid,
  p_idempotency_key uuid,
  p_question_kind text,
  p_question_text text,
  p_lease_seconds integer,
  p_preset text default null,
  p_from_turn_id uuid default null,
  p_reply jsonb default null,
  p_retry_of_turn_id uuid default null
)
returns table (outcome text, turn_id uuid, seq integer, turn_status text)
language plpgsql
set search_path = ''
as $$
declare
  v_now timestamptz := now();
begin
  if p_user_id is null or p_conversation_id is null or p_idempotency_key is null
     or p_question_kind is null or p_question_text is null
     or p_lease_seconds is null or p_lease_seconds < 1 then
    raise exception 'invalid agent claim arguments';
  end if;

  -- 같은 대화의 선점을 한 줄로 세운다. seq와 진행 중 확인이 이 잠금 아래에서 정해진다.
  perform 1
    from public.ai_conversations c
   where c.id = p_conversation_id and c.user_id = p_user_id
     for update;
  if not found then
    raise exception using errcode = 'MEG02', message = 'conversation_not_found';
  end if;

  -- 만료된 running 턴은 실행이 죽은 것으로 보고 끝낸다(spec 3.1). 이 대화의 턴과, 다른 대화에 있을 수 있는
  -- 같은 키의 턴이 대상이다.
  update public.ai_turns t
     set status = 'failed', failure = 'interrupted', finished_at = v_now
   where t.status = 'running' and t.lease_expires_at <= v_now
     and (t.conversation_id = p_conversation_id
          or (t.user_id = p_user_id and t.idempotency_key = p_idempotency_key));

  select t.id, t.seq, t.status into turn_id, seq, turn_status
    from public.ai_turns t
   where t.user_id = p_user_id and t.idempotency_key = p_idempotency_key;
  if found then
    outcome := 'existing';
    return next;
    return;
  end if;

  select t.id, t.seq, t.status into turn_id, seq, turn_status
    from public.ai_turns t
   where t.conversation_id = p_conversation_id and t.status = 'running';
  if found then
    outcome := 'in_progress';
    return next;
    return;
  end if;

  -- 추천 질문의 앞 턴과 다시 묻기 대상 턴은 같은 대화(같은 사용자)의 턴이어야 한다. 다른 사용자의 턴을 문맥으로
  -- 끌어오지 못하게 한다.
  if (p_from_turn_id is not null and not exists (
        select 1 from public.ai_turns t where t.id = p_from_turn_id and t.conversation_id = p_conversation_id))
     or (p_retry_of_turn_id is not null and not exists (
        select 1 from public.ai_turns t where t.id = p_retry_of_turn_id and t.conversation_id = p_conversation_id)) then
    raise exception 'invalid agent claim arguments';
  end if;

  begin
    insert into public.ai_turns (
      conversation_id, user_id, seq, idempotency_key, question_kind, question_text, preset,
      from_turn_id, reply, retry_of_turn_id, lease_expires_at
    )
    values (
      p_conversation_id, p_user_id,
      (select coalesce(max(t.seq), 0) + 1 from public.ai_turns t where t.conversation_id = p_conversation_id),
      p_idempotency_key, p_question_kind, p_question_text, p_preset,
      p_from_turn_id, p_reply, p_retry_of_turn_id, v_now + make_interval(secs => p_lease_seconds)
    )
    returning id, ai_turns.seq, status into turn_id, seq, turn_status;
  exception
    -- 같은 키가 다른 대화에서 동시에 선점된 경우다. 그 트랜잭션이 커밋된 뒤라 새 문장에서 보인다.
    when unique_violation then
      select t.id, t.seq, t.status into turn_id, seq, turn_status
        from public.ai_turns t
       where t.user_id = p_user_id and t.idempotency_key = p_idempotency_key;
      if not found then
        raise;
      end if;
      outcome := 'existing';
      return next;
      return;
  end;

  update public.ai_conversations set last_active_at = v_now where id = p_conversation_id;
  outcome := 'claimed';
  return next;
end;
$$;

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
  p_retrieval_version text default null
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
     or (p_sources is not null and (p_status <> 'completed' or jsonb_typeof(p_sources) <> 'array')) then
    raise exception 'invalid agent finish arguments';
  end if;

  -- 출처 형태(필수 필드, 종류, ref 중복)를 상태를 바꾸기 전에 확인한다. 열 길이 상한은 앱이 먼저 맞춘다(T3).
  if p_sources is not null and exists (
       select 1
         from jsonb_to_recordset(p_sources) as s(ref integer, source_kind text, source_id text,
                                                cited_revision text, title text, paragraph_snapshot text)
       having count(*) <> count(distinct s.ref)
           or bool_or(s.ref is null or s.source_kind is null or s.source_kind not in ('note', 'wiki')
                      or s.source_id is null or s.cited_revision is null or s.title is null
                      or s.paragraph_snapshot is null)) then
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
      turn_id, ref, source_kind, source_id, cited_revision, title, section, excerpt, paragraph_snapshot
    )
    select p_turn_id, s.ref, s.source_kind, s.source_id, s.cited_revision, s.title, s.section, s.excerpt,
           s.paragraph_snapshot
      from jsonb_to_recordset(p_sources) as s(
        ref integer, source_kind text, source_id text, cited_revision text, title text, section text,
        excerpt text, paragraph_snapshot text
      );
  end if;

  update public.ai_conversations set last_active_at = v_now where id = v_conversation_id;
  return true;
end;
$$;

create function public.agent_purge_expired()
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
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. 트리거
-- ---------------------------------------------------------------------------
create trigger notes_set_updated_at
  before update on public.notes
  for each row execute function public.set_updated_at();

create trigger notes_bump_revision
  before update on public.notes
  for each row execute function public.bump_note_revision();

-- ---------------------------------------------------------------------------
-- 11. 권한
-- ---------------------------------------------------------------------------
-- PostgreSQL 15부터 기본값이지만 명시한다. 앱과 백업 역할은 public 스키마에 객체를 만들지 못한다.
revoke create on schema public from public;
grant usage on schema public to cs_api_{{env}}, cs_backup_{{env}};

-- 앱 역할: 기존 service_role과 같은 권한이다. TRUNCATE와 구조 변경 권한은 없다.
-- 뒤에 추가하는 마이그레이션은 새 표·시퀀스·함수의 권한을 그 파일에서 직접 준다(기본 권한으로 주지 않는다).
grant select, insert, update, delete on all tables in schema public to cs_api_{{env}};
grant usage on all sequences in schema public to cs_api_{{env}};
grant execute on all functions in schema public to cs_api_{{env}};
-- 트리거 함수라 직접 부를 일이 없고 service_role에도 주지 않았다.
revoke execute on function public.set_updated_at() from cs_api_{{env}};

-- 백업 역할: 읽기만 한다. 0절의 기본 권한이 위 표에 이미 적용됐고, 여기서는 파일만 읽어도 알 수 있게 다시 적는다.
grant select on all tables in schema public to cs_backup_{{env}};
grant select on all sequences in schema public to cs_backup_{{env}};

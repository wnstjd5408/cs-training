-- MEG-423: 오늘의 퀴즈 떠올려 보기. 설명을 본 기록, 스스로 고른 결과, 다시 나올 날.
-- 근거: 오늘의 퀴즈 떠올려 보기 API spec v0.3의 4절, 기술 검토 v0.1의 3절.
-- db/migrations/20270101190000_quiz_recall.sql과 같은 변경이다. 운영 DB는 Aurora라 이 파일은 CI의 SQL 시험과 로컬 백엔드에만 쓰고 원격에 적용하지 않는다.

-- 앱은 DB 응답을 5초까지만 기다린다. 외래 키와 열을 더하는 동안 quiz_items와 profiles를 쓰는 요청이 기다리므로,
-- 긴 작업이 두 표를 잡고 있으면 2초 만에 물러난다. 그때는 다시 실행한다.
set local lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. 설명의 나머지 두 항목
-- ---------------------------------------------------------------------------
-- 「이유」는 왜 그런가(explanation), 쓰이는 곳, 헷갈리기 쉬운 점으로 나눠 보여 준다. 자료에 없는 항목은 비워 둔다.
-- 예전 문항과 지금 코드가 만드는 문항은 둘 다 비어 있다.
alter table public.quiz_items
  add column usage_note text,
  add column pitfall_note text;

-- 지금 있는 함수에서 두 열을 저장하는 부분만 더했다. 값이 없거나 공백뿐이면 비워 둔다.
create or replace function public.quiz_store_items(p_set_id bigint, p_attempt integer, p_items jsonb)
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
    insert into public.quiz_items (set_id, term_id, question, answer, explanation, usage_note, pitfall_note, difficulty)
    values (
      p_set_id,
      (v_item ->> 'term_id')::bigint,
      v_item ->> 'question',
      v_item ->> 'answer',
      v_item ->> 'explanation',
      nullif(btrim(v_item ->> 'usage_note', E' \t\r\n'), ''),
      nullif(btrim(v_item ->> 'pitfall_note', E' \t\r\n'), ''),
      v_item ->> 'difficulty'
    );
  end loop;

  update public.quiz_sets
     set status = 'ready', lease_expires_at = null
   where id = p_set_id;
  return 'stored';
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. 본 기록과 다시 볼 문제
-- ---------------------------------------------------------------------------
-- 문항마다 한 행. 설명을 처음 본 시각, 마지막으로 고른 결과, 다시 나올 날.
-- user_id는 세트에서도 알 수 있지만 예정일 조회를 사용자별 색인 하나로 끝내려고 함께 둔다. 쓰기는 아래 함수로만 한다.
create table public.quiz_item_progress (
  item_id bigint primary key references public.quiz_items (id) on delete cascade,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  revealed_at timestamptz not null,
  rating text check (rating in ('can_explain', 'confused', 'review_again')),
  rated_at timestamptz,
  next_review_on date,
  check ((rating is null) = (rated_at is null)),
  check ((next_review_on is not null) = (rating is not null and rating <> 'can_explain'))
);
create index quiz_item_progress_due_idx
  on public.quiz_item_progress (user_id, next_review_on) where next_review_on is not null;

-- 사용자와 퀴즈 날짜(8시 30분에 시작하는 하루)마다 한 행. 모달에서 고른 것과 퀴즈를 연 시각.
create table public.quiz_days (
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  quiz_date date not null,
  prompt_choice text check (prompt_choice in ('start', 'later')),
  prompt_closed_at timestamptz,
  opened_at timestamptz,
  primary key (user_id, quiz_date)
);

-- 그날 다시 나온 문제. 예전에 본 기록과 섞이지 않게 그날 본 시각과 고른 결과를 따로 둔다.
create table public.quiz_day_reviews (
  user_id uuid not null,
  quiz_date date not null,
  item_id bigint not null references public.quiz_items (id) on delete cascade,
  position smallint not null check (position between 1 and 3),
  revealed_at timestamptz,
  rating text check (rating in ('can_explain', 'confused', 'review_again')),
  primary key (user_id, quiz_date, item_id),
  unique (user_id, quiz_date, position),
  foreign key (user_id, quiz_date) references public.quiz_days (user_id, quiz_date) on delete cascade
);
create index quiz_day_reviews_item_id_idx on public.quiz_day_reviews (item_id);

alter table public.quiz_item_progress enable row level security;
alter table public.quiz_days enable row level security;
alter table public.quiz_day_reviews enable row level security;
revoke all on table public.quiz_item_progress, public.quiz_days, public.quiz_day_reviews from anon, authenticated;
-- 기록은 문항이나 계정을 지울 때만 함께 지워진다. 앱이 직접 지우는 것은 오늘 다시 나올 문제뿐이다.
grant select, insert, update on table public.quiz_item_progress, public.quiz_days to service_role;
grant select, insert, update, delete on table public.quiz_day_reviews to service_role;

-- ---------------------------------------------------------------------------
-- 3. 함수
-- ---------------------------------------------------------------------------
-- 그날을 연다. 처음 연 요청만 다시 볼 문제를 최대 3개 정한다.
create function public.quiz_open_day(p_user_id uuid, p_quiz_date date)
returns void
language plpgsql
set search_path = ''
as $$
declare v_opened timestamptz;
begin
  if p_user_id is null or p_quiz_date is null then raise exception 'invalid quiz day arguments'; end if;
  insert into public.quiz_days (user_id, quiz_date) values (p_user_id, p_quiz_date)
  on conflict (user_id, quiz_date) do nothing;
  select d.opened_at into v_opened from public.quiz_days d
   where d.user_id = p_user_id and d.quiz_date = p_quiz_date for update;
  if v_opened is not null then return; end if;
  -- 고르기와 빼기는 quiz_items 행을 잠근다. 진행 중인 것이 끝나기를 기다린 뒤, 다음 문장이 바뀐 예정일로 고르게 한다.
  perform 1 from public.quiz_items i join public.quiz_item_progress p on p.item_id = i.id
   where p.user_id = p_user_id and p.next_review_on <= p_quiz_date
   order by i.id for key share of i;
  insert into public.quiz_day_reviews (user_id, quiz_date, item_id, position)
  select p_user_id, p_quiz_date, c.item_id, c.n
    from (
      select p.item_id,
             row_number() over (order by last.shown_on asc nulls first, p.next_review_on, p.item_id) as n
        from public.quiz_item_progress p
        left join lateral (
          select max(r.quiz_date) as shown_on from public.quiz_day_reviews r
           where r.item_id = p.item_id and r.user_id = p.user_id
        ) last on true
       where p.user_id = p_user_id and p.next_review_on <= p_quiz_date
    ) c where c.n <= 3;
  update public.quiz_days set opened_at = now()
   where user_id = p_user_id and quiz_date = p_quiz_date;
end; $$;

-- 문항의 주인을 확인하고 잠근다. 답 제출, 설명 보기, 고르기가 같은 문항에서 겹치지 않는다.
create function public.quiz_reveal_item(p_user_id uuid, p_item_id bigint, p_quiz_date date)
returns text
language plpgsql
set search_path = ''
as $$
begin
  perform 1 from public.quiz_items i join public.quiz_sets s on s.id = i.set_id
   where i.id = p_item_id and s.user_id = p_user_id for update of i;
  if not found then return 'not_found'; end if;
  insert into public.quiz_item_progress (item_id, user_id, revealed_at)
  values (p_item_id, p_user_id,
          coalesce((select a.answered_at from public.quiz_answers a where a.item_id = p_item_id), now()))
  on conflict (item_id) do nothing;
  update public.quiz_day_reviews set revealed_at = now()
   where user_id = p_user_id and quiz_date = p_quiz_date and item_id = p_item_id and revealed_at is null;
  return 'revealed';
end; $$;

create function public.quiz_answer_item(p_user_id uuid, p_item_id bigint, p_answer text)
returns text
language plpgsql
set search_path = ''
as $$
declare v_answer text;
begin
  if p_answer is null or btrim(p_answer, E' \t\r\n') = '' then raise exception 'invalid quiz answer'; end if;
  perform 1 from public.quiz_items i join public.quiz_sets s on s.id = i.set_id
   where i.id = p_item_id and s.user_id = p_user_id for update of i;
  if not found then return 'not_found'; end if;
  select a.user_answer into v_answer from public.quiz_answers a where a.item_id = p_item_id;
  if found then return case when v_answer = p_answer then 'same' else 'already_answered' end; end if;
  perform 1 from public.quiz_item_progress p where p.item_id = p_item_id;
  if found then return 'already_revealed'; end if;
  insert into public.quiz_answers (item_id, user_answer) values (p_item_id, p_answer);
  insert into public.quiz_item_progress (item_id, user_id, revealed_at) values (p_item_id, p_user_id, now());
  return 'stored';
end; $$;

-- p_today는 한국 달력 날짜(다시 나올 날 계산), p_quiz_date는 8시 30분 기준 퀴즈 날짜다.
create function public.quiz_rate_item(p_user_id uuid, p_item_id bigint, p_rating text, p_today date, p_quiz_date date)
returns table (outcome text, next_review_on date)
language plpgsql
set search_path = ''
as $$
#variable_conflict use_column
declare v_next date;
begin
  if p_rating is null or p_rating not in ('can_explain', 'confused', 'review_again')
     or p_today is null or p_quiz_date is null then raise exception 'invalid quiz rating arguments'; end if;
  perform 1 from public.quiz_items i join public.quiz_sets s on s.id = i.set_id
   where i.id = p_item_id and s.user_id = p_user_id for update of i;
  if not found then return query select 'not_found'::text, null::date; return; end if;
  -- 이 기능 전에 답한 문항은 답이 있으면 설명을 본 것으로 친다.
  insert into public.quiz_item_progress (item_id, user_id, revealed_at)
  select a.item_id, p_user_id, a.answered_at from public.quiz_answers a where a.item_id = p_item_id
  on conflict (item_id) do nothing;
  perform 1 from public.quiz_item_progress p where p.item_id = p_item_id;
  if not found then return query select 'reveal_first'::text, null::date; return; end if;
  perform 1 from public.quiz_day_reviews r
   where r.user_id = p_user_id and r.quiz_date = p_quiz_date and r.item_id = p_item_id and r.revealed_at is null;
  if found then return query select 'reveal_first'::text, null::date; return; end if;
  v_next := case p_rating when 'review_again' then p_today + 2 when 'confused' then p_today + 5 end;
  update public.quiz_item_progress p set rating = p_rating, rated_at = now(), next_review_on = v_next
   where p.item_id = p_item_id;
  update public.quiz_day_reviews r set rating = p_rating
   where r.user_id = p_user_id and r.quiz_date = p_quiz_date and r.item_id = p_item_id;
  return query select 'rated'::text, v_next;
end; $$;

create function public.quiz_remove_review(p_user_id uuid, p_item_id bigint, p_quiz_date date)
returns text
language plpgsql
set search_path = ''
as $$
begin
  perform 1 from public.quiz_items i join public.quiz_sets s on s.id = i.set_id
   where i.id = p_item_id and s.user_id = p_user_id for update of i;
  if not found then return 'not_found'; end if;
  update public.quiz_item_progress set rating = null, rated_at = null, next_review_on = null
   where item_id = p_item_id;
  delete from public.quiz_day_reviews
   where user_id = p_user_id and quiz_date = p_quiz_date and item_id = p_item_id and revealed_at is null;
  return 'removed';
end; $$;

revoke execute on function public.quiz_open_day(uuid, date), public.quiz_reveal_item(uuid, bigint, date),
  public.quiz_answer_item(uuid, bigint, text), public.quiz_rate_item(uuid, bigint, text, date, date),
  public.quiz_remove_review(uuid, bigint, date) from public, anon, authenticated;
grant execute on function public.quiz_open_day(uuid, date), public.quiz_reveal_item(uuid, bigint, date),
  public.quiz_answer_item(uuid, bigint, text), public.quiz_rate_item(uuid, bigint, text, date, date),
  public.quiz_remove_review(uuid, bigint, date) to service_role;

-- MEG-415: 사용자마다 최근에 본 노트.
-- 근거: 최근 본 노트 API spec v0.2의 3절(T2, T3).
-- db/migrations/20270101170000_note_views.sql과 같은 변경이다. 운영 DB는 Aurora라 이 파일은 로컬과 CI 시험에만 쓰고 원격에 적용하지 않는다.

-- ---------------------------------------------------------------------------
-- 1. 본 노트 기록
-- ---------------------------------------------------------------------------
create table public.note_views (
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  note_id bigint not null references public.notes (id) on delete cascade,
  viewed_at timestamptz not null,
  primary key (user_id, note_id)
);

comment on table public.note_views is
  '사용자가 최근에 본 노트. 사용자와 노트마다 한 행이고, note_view_record가 사용자마다 최근 것만 남긴다. 퀴즈 후보에는 쓰지 않는다';

-- 한 사용자의 기록은 많아야 20개라 기본 키로 찾은 뒤 정렬한다. 이 색인은 노트를 지울 때 쓴다.
create index note_views_note_id_idx on public.note_views (note_id);

alter table public.note_views enable row level security;
revoke all on table public.note_views from anon, authenticated;
grant select, insert, update, delete on table public.note_views to service_role;

-- ---------------------------------------------------------------------------
-- 2. 기록하고 오래된 것 지우기
-- ---------------------------------------------------------------------------
-- 공개된 노트면 기록하고 true, 비공개이거나 없으면 기록하지 않고 false를 돌려준다.
-- 이미 본 노트는 본 시각만 바꾼다. p_keep개를 넘는 오래된 기록은 지운다. 개수는 앱이 넘긴다.
create function public.note_view_record(p_user_id uuid, p_note_id bigint, p_keep integer)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_user_id is null or p_note_id is null or p_keep is null or p_keep < 1 then
    raise exception 'invalid note view arguments';
  end if;

  -- 같은 사용자의 기록을 한 줄로 세운다. 동시에 기록해도 p_keep개를 넘지 않는다. 잠금은 트랜잭션이 끝나면 풀린다.
  perform pg_advisory_xact_lock(hashtextextended('public.note_view_record:' || p_user_id::text, 0));

  -- 삭제나 비공개 전환이 진행 중이면 끝날 때까지 기다린 뒤 공개 여부를 다시 확인한다.
  perform 1 from public.notes n where n.id = p_note_id and n.is_published for share;
  if not found then
    return false;
  end if;

  insert into public.note_views as v (user_id, note_id, viewed_at)
  values (p_user_id, p_note_id, clock_timestamp())
  on conflict (user_id, note_id) do update set viewed_at = excluded.viewed_at;

  delete from public.note_views v
   where v.user_id = p_user_id
     and v.note_id in (
       select o.note_id from public.note_views o
        where o.user_id = p_user_id
        order by o.viewed_at desc, o.note_id desc
       offset p_keep
     );
  return true;
end;
$$;

revoke execute on function public.note_view_record(uuid, bigint, integer) from public, anon, authenticated;
grant execute on function public.note_view_record(uuid, bigint, integer) to service_role;

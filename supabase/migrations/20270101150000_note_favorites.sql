-- MEG-418: 노트 즐겨찾기를 저장할 표.
-- 근거: 노트 즐겨찾기 API spec v0.2의 3절, 기술 검토 R1.
-- db/migrations/20270101150000_note_favorites.sql과 같은 변경이다. 운영 DB는 Aurora라 이 파일은 CI의 SQL 시험과 로컬 백엔드에만 쓰고 원격에 적용하지 않는다.

-- 앱은 DB 응답을 5초까지만 기다린다. 외래 키를 만드는 동안 notes와 profiles의 쓰기가 기다리므로,
-- 긴 작업이 두 표를 잡고 있으면 2초 만에 물러난다. 그때는 다시 실행한다.
set local lock_timeout = '2s';

-- 기본 키가 한 사용자의 목록 조회와 중복 저장 방지를 함께 맡는다.
create table public.note_favorites (
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  note_id bigint not null references public.notes (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, note_id)
);

comment on table public.note_favorites is
  '사용자가 즐겨찾기한 노트. 노트를 비공개로 바꿔도 지우지 않는다. 용어 즐겨찾기(favorites)나 퀴즈와 관계없다';

-- 노트를 삭제할 때 저장 기록을 찾는다.
create index note_favorites_note_id_idx on public.note_favorites (note_id);

alter table public.note_favorites enable row level security;
revoke all on table public.note_favorites from anon, authenticated;
-- 저장한 행은 고치지 않으므로 update는 주지 않는다.
grant select, insert, delete on table public.note_favorites to service_role;

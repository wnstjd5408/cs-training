-- MEG-436: 운영자가 올린 노트 이미지의 초안, 올리기 기록, 정리.
-- 근거: 노트 이미지 올리기 API 명세와 기술 검토 v0.3의 DB 절.
-- db/migrations/20270102110000_note_image_uploads.sql과 같은 변경이다. 운영 DB는 Aurora라 이 파일은 CI의 SQL 시험과 로컬 백엔드에만 쓰고 원격에 적용하지 않는다.

-- 앱은 DB 응답을 5초까지만 기다린다. 외래 키와 열을 더하는 동안 notes, note_images, profiles를 쓰는 요청이 기다리므로,
-- 긴 작업이 이 표들을 잡고 있으면 2초 만에 물러난다. 그때는 다시 실행한다.
set local lock_timeout = '2s';

-- note_delete와 같은 순서(이미지 -> 노트)로 잠그도록 이 변경을 맨 앞에 둔다.
-- 지금 있는 이미지는 모두 가져온 이미지(import)다. 정리는 올린 이미지(upload)만 지운다.
-- unused_since: 저장한 본문에서 빠진 시각. 다시 넣으면 비운다.
alter table public.note_images
  add column source text not null default 'import' check (source in ('import', 'upload')),
  add column unused_since timestamptz;

-- 함수의 잠금 순서: 노트 -> 초안 -> 이미지(image_key 순서). 정리는 잠긴 행을 기다리지 않고 건너뛴다.

-- 이미지를 올린 초안 하나. 저장 응답을 잃어도 어느 노트가 됐는지 안다.
-- 노트를 지워도 초안은 남긴다. 다른 탭에 쓰던 글이 열려 있을 수 있다.
create table public.note_image_drafts (
  draft_id uuid primary key default gen_random_uuid(),
  owner_id uuid references public.profiles (user_id) on delete set null,
  note_id bigint references public.notes (id) on delete set null,
  note_revision integer,
  expires_at timestamptz not null
);
create index note_image_drafts_note_idx on public.note_image_drafts (note_id);
create index note_image_drafts_expires_idx on public.note_image_drafts (expires_at);

-- 아직 노트에 연결되지 않은 이미지. 저장하면 note_images로 옮긴다.
create table public.note_image_uploads (
  image_key text primary key check (image_key ~ '^up-[0-9a-f]{32}$'),
  owner_id uuid references public.profiles (user_id) on delete set null,
  request_id uuid not null,
  draft_id uuid not null,
  storage_path text not null unique,
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'uploading' check (status in ('uploading', 'ready')),
  expires_at timestamptz not null,
  unique (owner_id, request_id)
);
create index note_image_uploads_draft_idx on public.note_image_uploads (draft_id);
create index note_image_uploads_expires_idx on public.note_image_uploads (expires_at);

-- 마지막 정리 시각 한 행. 앱 태스크가 여러 개여도 하루 한 번만 정리한다.
create table public.note_image_cleanup (
  id boolean primary key default true check (id),
  started_at timestamptz not null
);

alter table public.note_image_drafts enable row level security;
alter table public.note_image_uploads enable row level security;
alter table public.note_image_cleanup enable row level security;
revoke all on table public.note_image_drafts, public.note_image_uploads, public.note_image_cleanup from anon, authenticated;
grant select, insert, update, delete on table public.note_image_drafts, public.note_image_uploads to service_role;
grant select, insert, update on table public.note_image_cleanup to service_role;

-- 올리기 전에 부른다. 같은 request_id로 다시 부르면 같은 키를 준다.
create function public.note_image_upload_begin(
  p_owner_id uuid, p_request_id uuid, p_draft_id uuid, p_sha256 text, p_extension text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_row public.note_image_uploads;
  v_draft uuid := p_draft_id;
  v_key text := 'up-' || replace(gen_random_uuid()::text, '-', '');
begin
  if p_owner_id is null or p_request_id is null or p_extension is null or p_extension not in ('png', 'jpg', 'webp') then
    raise exception 'invalid note image upload arguments';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('public.note_image_upload_begin:' || p_owner_id::text || p_request_id::text, 0));
  select * into v_row from public.note_image_uploads where owner_id = p_owner_id and request_id = p_request_id for update;
  if found then
    if v_row.source_sha256 <> p_sha256 then return jsonb_build_object('status', 'request_reused'); end if;
    update public.note_image_uploads set expires_at = greatest(expires_at, now() + interval '1 day') where image_key = v_row.image_key;
  else
    if v_draft is null then
      insert into public.note_image_drafts (owner_id, expires_at) values (p_owner_id, now() + interval '1 day') returning draft_id into v_draft;
    else
      -- 정리된 초안이면 같은 번호로 다시 만든다. 있으면 잠그고 기한을 늘려 정리와 겹치지 않게 한다. 다른 운영자의 초안은 거절한다.
      insert into public.note_image_drafts as d (draft_id, owner_id, expires_at) values (v_draft, p_owner_id, now() + interval '1 day')
      on conflict (draft_id) do update set expires_at = greatest(d.expires_at, excluded.expires_at) where d.owner_id = excluded.owner_id;
      if not found then return jsonb_build_object('status', 'draft_not_found'); end if;
    end if;
    insert into public.note_image_uploads (image_key, owner_id, request_id, draft_id, storage_path, source_sha256, expires_at)
    values (v_key, p_owner_id, p_request_id, v_draft, 'notes/uploads/' || v_key || '.' || p_extension, p_sha256, now() + interval '1 day')
    returning * into v_row;
  end if;
  return jsonb_build_object('status', v_row.status, 'image_key', v_row.image_key,
                            'storage_path', v_row.storage_path, 'draft_id', v_row.draft_id);
end; $$;

-- 초안과 그 이미지의 기한을 늘리고, 다 올린 이미지를 준다.
create function public.note_image_draft_keep(p_owner_id uuid, p_draft_id uuid, p_keep_days integer)
returns setof public.note_image_uploads language plpgsql security invoker set search_path = '' as $$
begin
  if p_keep_days is null or p_keep_days < 1 then raise exception 'invalid keep days'; end if;
  -- 저장을 마친 초안의 30일은 줄이지 않는다.
  update public.note_image_drafts set expires_at = greatest(expires_at, now() + make_interval(days => p_keep_days))
   where draft_id = p_draft_id and owner_id = p_owner_id;
  if not found then return; end if;
  -- 여러 행을 잡는 함수는 모두 image_key 순서로 잠근다.
  perform 1 from public.note_image_uploads where draft_id = p_draft_id and owner_id = p_owner_id order by image_key for update;
  return query update public.note_image_uploads u set expires_at = now() + make_interval(days => p_keep_days)
     where u.draft_id = p_draft_id and u.owner_id = p_owner_id and u.status = 'ready' returning u.*;
end; $$;

-- 파일을 올린 뒤 부른다. 기록이 이미 정리됐으면 방금 올린 파일을 지울 목록에 넣는다.
create function public.note_image_upload_finish(
  p_owner_id uuid, p_draft_id uuid, p_image_key text, p_storage_path text, p_bucket text, p_keep_days integer)
returns text language plpgsql security invoker set search_path = '' as $$
begin
  if p_bucket is null or p_storage_path is null or p_storage_path !~ '^notes/uploads/up-[0-9a-f]{32}\.(png|jpg|webp)$' then
    raise exception 'invalid note image finish arguments';
  end if;
  perform 1 from public.note_image_drafts where draft_id = p_draft_id and owner_id = p_owner_id for update;
  perform 1 from public.note_image_uploads where draft_id = p_draft_id and owner_id = p_owner_id order by image_key for update;
  update public.note_image_uploads set status = 'ready'
   where image_key = p_image_key and owner_id = p_owner_id and draft_id = p_draft_id and storage_path = p_storage_path;
  if found then
    perform public.note_image_draft_keep(p_owner_id, p_draft_id, p_keep_days);
    return 'ready';
  end if;
  perform 1 from public.note_images where storage_path = p_storage_path;
  if found then return 'attached'; end if;
  -- 기록이 남아 있는데 번호가 맞지 않으면 부르는 쪽의 잘못이다. 쓰고 있는 파일을 지우지 않는다.
  perform 1 from public.note_image_uploads where storage_path = p_storage_path;
  if found then raise exception 'note image upload does not match'; end if;
  insert into public.storage_delete_jobs (bucket, object_path) values (p_bucket, p_storage_path);
  return 'gone';
end; $$;

-- 본문에 있는 임시 이미지를 노트에 연결하고, 본문에서 빠진 시각을 맞춘다. 찾지 못한 키를 준다.
-- 부르는 쪽이 노트를 잠근 상태여야 한다.
create function public.note_images_attach(p_note_id bigint, p_body text, p_owner_id uuid, p_draft_id uuid, p_any_draft boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  if p_draft_id is not null then
    perform 1 from public.note_image_drafts where draft_id = p_draft_id and owner_id = p_owner_id for update;
  end if;
  -- p_any_draft: 초안 번호를 모르는 화면이 저장했다. 올린 운영자가 같으면 어느 초안의 이미지든 연결한다.
  if p_owner_id is not null and (p_draft_id is not null or p_any_draft) then
    perform 1 from public.note_image_uploads u
      where u.owner_id = p_owner_id and (p_any_draft or u.draft_id = p_draft_id)
        and strpos(p_body, 'note-image:' || u.image_key) > 0
      order by u.image_key for update;
    with used as (
      delete from public.note_image_uploads u
       where u.owner_id = p_owner_id and (p_any_draft or u.draft_id = p_draft_id) and u.status = 'ready'
         and strpos(p_body, 'note-image:' || u.image_key) > 0
      returning u.image_key, u.storage_path
    )
    insert into public.note_images (note_id, notion_block_id, storage_path, source)
    select p_note_id, image_key, storage_path, 'upload' from used;
  end if;
  update public.note_images i
     set unused_since = case when i.unused_since is null then now() end
   where i.note_id = p_note_id and i.source = 'upload'
     and (strpos(p_body, 'note-image:' || i.notion_block_id) > 0) = (i.unused_since is not null);
  return coalesce((
    select jsonb_agg(distinct m.k[1]) from regexp_matches(p_body, 'note-image:(up-[0-9a-f]{32})', 'g') as m(k)
     where not exists (select 1 from public.note_images i where i.note_id = p_note_id and i.notion_block_id = m.k[1])
  ), '[]'::jsonb);
end; $$;

create function public.note_create_with_images(p_fields jsonb, p_owner_id uuid, p_draft_id uuid, p_any_draft boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare v_note public.notes; v_draft public.note_image_drafts; v_missing jsonb;
begin
  if p_draft_id is not null then
    select * into v_draft from public.note_image_drafts where draft_id = p_draft_id and owner_id = p_owner_id for update;
    if v_draft.note_id is not null then
      return jsonb_build_object('status', 'already_saved', 'id', v_draft.note_id, 'revision', v_draft.note_revision);
    end if;
  end if;
  insert into public.notes (title, body_markdown, studied_on, study_minutes, importance, understanding, needs_review, memo, is_published)
  select f.title, coalesce(f.body_markdown, ''), f.studied_on, f.study_minutes, f.importance, f.understanding,
         coalesce(f.needs_review, false), f.memo, coalesce(f.is_published, false)
    from jsonb_populate_record(null::public.notes, p_fields) f
  returning * into v_note;
  v_missing := public.note_images_attach(v_note.id, v_note.body_markdown, p_owner_id, p_draft_id, p_any_draft);
  update public.note_image_drafts set note_id = v_note.id, note_revision = v_note.revision, expires_at = now() + interval '30 days'
   where draft_id = p_draft_id and owner_id = p_owner_id;
  return jsonb_build_object('status', 'ok', 'id', v_note.id, 'revision', v_note.revision, 'missing_images', v_missing);
end; $$;

create function public.note_update_with_images(
  p_note_id bigint, p_fields jsonb, p_expected_revision integer, p_owner_id uuid, p_draft_id uuid, p_any_draft boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare v_result jsonb; v_body text;
begin
  v_result := public.note_update(p_note_id, p_fields, p_expected_revision);
  if v_result ->> 'status' <> 'ok' then return v_result; end if;
  select n.body_markdown into v_body from public.notes n where n.id = p_note_id;
  return v_result || jsonb_build_object('missing_images', public.note_images_attach(p_note_id, v_body, p_owner_id, p_draft_id, p_any_draft));
end; $$;

create function public.note_image_cleanup_claim()
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.note_image_cleanup as c (id, started_at) values (true, now())
  on conflict (id) do update set started_at = excluded.started_at where c.started_at < now() - interval '20 hours';
  return found;
end; $$;

-- 기한이 지난 임시 이미지와 본문에서 빠진 지 오래된 올린 이미지를 지울 목록으로 옮긴다.
create function public.note_images_purge(p_bucket text, p_unused_days integer, p_limit integer)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare v_expired integer; v_unused integer := 0; v_held integer; v_count integer; v_note bigint; v_body text;
begin
  if p_bucket is null or p_unused_days is null or p_unused_days < 1 or p_limit is null or p_limit < 1 then
    raise exception 'invalid purge arguments';
  end if;
  -- 저장된 본문이 쓰는 임시 이미지(옛 화면이 저장한 경우)는 지우지 않고 수만 알린다.
  with gone as (
    delete from public.note_image_uploads u
     where u.image_key in (
       select e.image_key from public.note_image_uploads e
        where e.expires_at < now()
          and not exists (select 1 from public.notes n where strpos(n.body_markdown, 'note-image:' || e.image_key) > 0)
        order by e.expires_at limit p_limit for update skip locked)
    returning u.storage_path
  )
  insert into public.storage_delete_jobs (bucket, object_path) select p_bucket, storage_path from gone;
  get diagnostics v_expired = row_count;
  select count(*) into v_held from (
    select 1 from public.note_image_uploads e where e.expires_at < now()
       and exists (select 1 from public.notes n where strpos(n.body_markdown, 'note-image:' || e.image_key) > 0)
     limit p_limit) h;
  delete from public.note_image_drafts d where d.draft_id in (
    select e.draft_id from public.note_image_drafts e where e.expires_at < now()
       and not exists (select 1 from public.note_image_uploads u where u.draft_id = e.draft_id)
     order by e.expires_at limit p_limit for update skip locked);

  for v_note in select distinct i.note_id from public.note_images i join public.notes n on n.id = i.note_id
                 where i.source = 'upload'
                   and (i.unused_since < now() - make_interval(days => p_unused_days)
                        or (strpos(n.body_markdown, 'note-image:' || i.notion_block_id) > 0) = (i.unused_since is not null))
                 order by 1 limit p_limit
  loop
    select n.body_markdown into v_body from public.notes n where n.id = v_note for update skip locked;
    continue when not found;
    perform public.note_images_attach(v_note, v_body, null, null, false);
    with gone as (
      delete from public.note_images i
       where i.note_id = v_note and i.source = 'upload'
         and i.unused_since < now() - make_interval(days => p_unused_days)
      returning i.storage_path
    )
    insert into public.storage_delete_jobs (bucket, object_path) select p_bucket, storage_path from gone;
    get diagnostics v_count = row_count;
    v_unused := v_unused + v_count;
  end loop;
  return jsonb_build_object('expired', v_expired, 'unused', v_unused, 'held', v_held);
end; $$;

revoke execute on function
  public.note_image_upload_begin(uuid, uuid, uuid, text, text), public.note_image_draft_keep(uuid, uuid, integer),
  public.note_image_upload_finish(uuid, uuid, text, text, text, integer),
  public.note_images_attach(bigint, text, uuid, uuid, boolean), public.note_create_with_images(jsonb, uuid, uuid, boolean),
  public.note_update_with_images(bigint, jsonb, integer, uuid, uuid, boolean), public.note_image_cleanup_claim(),
  public.note_images_purge(text, integer, integer)
from public, anon, authenticated;
grant execute on function
  public.note_image_upload_begin(uuid, uuid, uuid, text, text), public.note_image_draft_keep(uuid, uuid, integer),
  public.note_image_upload_finish(uuid, uuid, text, text, text, integer),
  public.note_images_attach(bigint, text, uuid, uuid, boolean), public.note_create_with_images(jsonb, uuid, uuid, boolean),
  public.note_update_with_images(bigint, jsonb, integer, uuid, uuid, boolean), public.note_image_cleanup_claim(),
  public.note_images_purge(text, integer, integer)
to service_role;

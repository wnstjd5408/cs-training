-- 임시 스키마 cs_import를 만든다(MEG-365). db-job.sh load가 트랜잭션 하나로 실행한다. psql 변수: not_moved(빈칸으로 구분한 표 이름).
-- 이미 있으면 42P06으로 멈춘다. 이름이 _로 시작하는 것은 이 작업이 쓰는 표이고, 나머지는 public의 표와 이름이 같다.
-- 스키마 권한을 아무에게도 주지 않으므로 앱 역할은 볼 수 없다. 대조하는 백업 역할의 읽기 권한만 load가 끝에 준다.
set local client_encoding = 'UTF8';
create schema cs_import;

create table cs_import._not_moved as select unnest(string_to_array(:'not_moved', ' ')) as table_name;

-- 옛 ID ↔ 새 ID. deleted는 계정이 이미 지워져 새 ID가 없던 사용자다. move가 임의의 새 ID를 만들어 더한다.
create table cs_import._id_map (
  old_id uuid primary key,
  new_id uuid not null unique,
  deleted boolean not null default false
);
create table cs_import._dump_columns (table_name text, column_name text, primary key (table_name, column_name));
create table cs_import._dump_sequences (sequence_name text primary key, last_value bigint not null, is_called boolean not null);
-- move가 확정한 트랜잭션. empty-target이 그 뒤에 쓴 행을 가려낸다.
create table cs_import._move (xid xid not null);

-- 옮길 표
create view cs_import._tables as
  select c.oid, c.relname::text as table_name
    from pg_catalog.pg_class c
   where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
     and c.relname not in (select table_name from cs_import._not_moved);

-- 사용자 ID가 들어가는 열. 이름이 아니라 외래 키로 찾는다: profiles.user_id와, 그 값을 직접 또는 다른 표를 거쳐 참조하는 열.
create view cs_import._user_columns as
  with recursive found(relid, attnum) as (
    select a.attrelid, a.attnum from pg_catalog.pg_attribute a
     where a.attrelid = 'public.profiles'::regclass and a.attname = 'user_id'
    union
    select k.conrelid, k.con from found f
      join (select c.conrelid, c.confrelid, u.con, u.conf from pg_catalog.pg_constraint c
              cross join lateral unnest(c.conkey, c.confkey) as u(con, conf) where c.contype = 'f') k
        on k.confrelid = f.relid and k.conf = f.attnum
  )
  select c.relname::text as table_name, a.attname::text as column_name
    from found f join pg_catalog.pg_class c on c.oid = f.relid
    join pg_catalog.pg_attribute a on a.attrelid = f.relid and a.attnum = f.attnum;

-- 식의 글자 안에 옛 사용자 ID가 있는 행 수. 대문자로 적거나 하이픈을 뺀 것도 찾는다.
create function cs_import._old_ids(p_table text, p_expression text) returns bigint
language plpgsql stable set search_path = ''
as $$
declare
  v_count bigint;
begin
  execute format(
    'select count(*) from (select replace(lower((%s)::text), ''-'', '''') as value from %s offset 0) s
      where exists (select from cs_import._id_map m where strpos(s.value, replace(m.old_id::text, ''-'', '''')) > 0)',
    p_expression, p_table) into v_count;
  return v_count;
end;
$$;

-- 외래 키·기본값·트리거 없이 열만 같은 표
do $$
declare
  v_table text;
begin
  for v_table in select table_name from cs_import._tables loop
    execute format('create table cs_import.%I (like public.%I)', v_table, v_table);
  end loop;
end $$;

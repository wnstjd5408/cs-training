-- move가 public에 넣은 데이터를 비운다(MEG-365). db-job.sh empty-target이 트랜잭션 하나로 실행한다. 공개하기 전에 다시 옮길 때만 쓴다.
-- 옮긴 표에 move의 트랜잭션이 넣지 않은 행이 있거나, 옮기지 않는 표에 move보다 나중에 생기거나 고쳐진 행이 있으면 앱이나 사람이 쓴 것으로 보고 DBJ03으로 멈춘다.
-- 지워진 행과 읽기는 알 수 없다. 이력 표(db_job)와 임시 스키마의 덤프 사본은 그대로 둔다.
create temp table problem (code text, name text, n bigint) on commit drop;
create temp table emptied (table_name text, n bigint) on commit drop;

do $$
declare
  r record;
  v_move xid;
  v_count bigint;
begin
  select xid into v_move from cs_import._move;
  if v_move is null then
    insert into problem values ('no_move', 'cs_import', 0);
    return;
  end if;
  -- 옮기지 않는 표도 본다. 로그인만 해도 rate_limit_counters에 행이 생긴다.
  for r in select c.relname as table_name from pg_catalog.pg_class c
            where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') order by 1 loop
    execute format('lock table public.%I in access exclusive mode', r.table_name);
    -- 옮긴 표는 비어 있던 곳에 move가 모두 넣었으므로 다른 트랜잭션의 행이 있으면 안 된다. move보다 먼저 시작해 나중에 쓴 행도 걸린다.
    -- 옮기지 않는 표에는 move 전부터 있던 행이 있을 수 있어 나중 것만 센다.
    execute format('select count(*) from public.%I where %s', r.table_name,
                   case when r.table_name in (select t.table_name from cs_import._tables t) then 'xmin <> $1' else 'age(xmin) < age($1)' end)
      into v_count using v_move;
    insert into problem select 'new_row', r.table_name, v_count where v_count > 0;
  end loop;
  for r in select table_name from cs_import._tables loop
    execute format('insert into emptied select %L, count(*) from public.%I', r.table_name, r.table_name);
  end loop;
end $$;

select 'check|' || code || '|' || name || '|' || n from problem order by code, name;
do $$ begin
  if exists (select from pg_temp.problem) then raise exception using errcode = 'DBJ03'; end if;
end $$;

do $$ begin
  -- 한 문장으로 비워 외래 키에 걸리지 않게 한다. cascade를 쓰지 않으므로 목록에 없는 표가 참조하면 멈춘다.
  execute (select 'truncate ' || string_agg(format('public.%I', table_name), ', ') || ' restart identity' from cs_import._tables);
end $$;
delete from cs_import._move;
-- move가 만든 임의의 새 ID. 남겨 두면 다음 move가 지워진 계정 수를 0으로 센다.
delete from cs_import._id_map where deleted;
select 'emptied|' || table_name || '|' || n from emptied order by table_name collate "C";

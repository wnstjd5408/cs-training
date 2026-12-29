-- cs_import의 데이터를 사용자 ID를 바꿔 public으로 옮긴다(MEG-365). db-job.sh move가 트랜잭션 하나로 실행한다.
-- psql 변수: deleted_accounts(계정이 지워진 사용자 수. 사람이 확인하고 넘긴 값).
-- 문제를 모두 모은 뒤 하나라도 있으면 check 줄(표·열 이름과 개수)을 내고 DBJ03으로 멈춘다. 그때까지 public에 쓰지 않는다.
create temp table problem (code text, name text, n bigint) on commit drop;
create temp table move_order (position integer generated always as identity, table_name text) on commit drop;
create temp table moved (table_name text, n bigint) on commit drop;
select set_config('db_job.deleted_accounts', :'deleted_accounts', true);

-- ---------------------------------------------------------------------------
-- 1. 확인
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  v_count bigint;
  v_ready text[];
  -- E09 {id}:{uuid}:n / E11 {id}:quiz:n:n:n / E13 {id}:followup:{32자리}:n / E29 {id}:agent:{uuid}:n, {id}:agent-explain:{uuid}:n
  -- (backend/app/ai_ledger.py의 *_request_key와 idempotency_key 열 주석)
  c_uuid constant text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  c_key constant text := format('^%1$s:(((agent|agent-explain):)?%1$s|quiz:[0-9]+:[0-9]+|followup:[0-9a-f]{32}):[0-9]+$', c_uuid);
begin
  for r in select table_name from cs_import._tables order by table_name loop
    execute format('lock table public.%I in share row exclusive mode', r.table_name);
    execute format('select count(*) from public.%I', r.table_name) into v_count;
    insert into problem select 'target_not_empty', r.table_name, v_count where v_count > 0;
  end loop;

  -- load 뒤에 public의 구조가 바뀌었는가
  insert into problem
    select distinct 'column_changed', coalesce(s.name, t.name), 1
      from (select c.relname || '.' || a.attname as name, a.atttypid, a.atttypmod
              from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
             where c.relnamespace = 'cs_import'::regnamespace and c.relkind = 'r' and c.relname !~ '^_'
               and a.attnum > 0 and not a.attisdropped) s
      full join (select t.table_name || '.' || a.attname as name, a.atttypid, a.atttypmod
              from cs_import._tables t join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped) t
        on t.name = s.name and t.atttypid = s.atttypid and t.atttypmod = s.atttypmod
     where s.name is null or t.name is null;
  -- 구조가 다르면 아래 조회가 "없는 열" 오류로 끝나 까닭을 알 수 없으므로 여기까지만 본다.
  if found then return; end if;

  -- 넣을 때 값을 바꿀 수 있는 트리거와 규칙. 지금 있는 notes의 트리거 둘은 UPDATE에만 돈다.
  insert into problem
    select 'insert_trigger', t.table_name || '.' || g.tgname, 1 from cs_import._tables t
      join pg_catalog.pg_trigger g on g.tgrelid = t.oid
     where not g.tgisinternal and g.tgenabled <> 'D' and g.tgtype::integer & 4 <> 0
    union all
    select 'insert_trigger', t.table_name || '.' || w.rulename, 1 from cs_import._tables t
      join pg_catalog.pg_rewrite w on w.ev_class = t.oid where w.ev_type = '3';

  -- 대응표와 사용자
  for r in select * from cs_import._user_columns order by 1, 2 loop
    execute format('select count(distinct %1$I) from cs_import.%2$I where %1$I not in (select old_id from cs_import._id_map)',
                   r.column_name, r.table_name) into v_count;
    insert into problem select 'user_not_in_map', r.table_name || '.' || r.column_name, v_count where v_count > 0;
  end loop;
  insert into problem
    select 'map_without_profile', 'profiles.user_id', count(*) from cs_import._id_map
     where old_id not in (select user_id from cs_import.profiles) having count(*) > 0;

  -- 원장 키의 앞부분은 사용자 ID다. 사용자를 지우면 user_id는 비지만(on delete set null) 키에는 옛 ID가 남는다.
  insert into problem
    select 'key_format', 'ai_usage_ledger.idempotency_key', count(*) from cs_import.ai_usage_ledger
     where idempotency_key !~ c_key having count(*) > 0
    union all
    select 'key_user_mismatch', 'ai_usage_ledger.idempotency_key', count(*) from cs_import.ai_usage_ledger
     where idempotency_key ~ c_key and user_id::text <> left(idempotency_key, 36) having count(*) > 0;
  create temp table deleted_account on commit drop as
    select distinct left(idempotency_key, 36) as old_id from cs_import.ai_usage_ledger
     where idempotency_key ~ c_key and user_id is null
       and left(idempotency_key, 36) not in (select old_id::text from cs_import._id_map);
  select count(*) into v_count from deleted_account;
  if v_count <> current_setting('db_job.deleted_accounts')::bigint then
    insert into problem values ('deleted_account', 'ai_usage_ledger.idempotency_key', v_count);
  end if;
  insert into cs_import._id_map (old_id, new_id, deleted) select old_id::uuid, gen_random_uuid(), true from deleted_account;

  -- 바꿀 줄 모르는 자리에 옛 ID가 있는가. 사용자 ID 열이 아닌 모든 열과 원장 키의 나머지 부분을 본다.
  for r in
    select t.table_name, a.attname::text as column_name,
           case when t.table_name = 'ai_usage_ledger' and a.attname = 'idempotency_key' then 'substr(idempotency_key, 37)'
                else quote_ident(a.attname) end as expression
      from cs_import._tables t join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
     where (t.table_name, a.attname::text) not in (select table_name, column_name from cs_import._user_columns)
     order by 1, 2
  loop
    v_count := cs_import._old_ids(format('cs_import.%I', r.table_name), r.expression);
    insert into problem select 'old_id_found', r.table_name || '.' || r.column_name, v_count where v_count > 0;
  end loop;

  -- 시퀀스는 1씩 오르고 표의 열에 딸려 있어야 한다.
  insert into problem
    select 'sequence_unsupported', c.relname, 1 from pg_catalog.pg_class c join pg_catalog.pg_sequence s on s.seqrelid = c.oid
     where c.relnamespace = 'public'::regnamespace
       and (s.seqincrement <> 1 or not exists (
         select from pg_catalog.pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid
            and d.refclassid = 'pg_class'::regclass and d.refobjsubid > 0 and d.deptype in ('a', 'i')));

  -- 넣는 순서: 참조하는 표가 모두 들어간 표부터. 자기 참조는 문장이 끝날 때 검사하므로 괜찮다. 서로 참조하면 멈춘다.
  loop
    select array_agg(t.table_name order by t.table_name) into v_ready
      from cs_import._tables t
     where t.table_name not in (select table_name from move_order)
       and not exists (
         select from pg_catalog.pg_constraint k join cs_import._tables p on p.oid = k.confrelid
          where k.contype = 'f' and k.conrelid = t.oid and k.confrelid <> k.conrelid
            and p.table_name not in (select table_name from move_order));
    exit when v_ready is null;
    insert into move_order (table_name) select unnest(v_ready);
  end loop;
  insert into problem select 'fk_cycle', table_name, 1 from cs_import._tables where table_name not in (select table_name from move_order);
end $$;

select 'check|' || code || '|' || name || '|' || n from problem order by code, name;
do $$ begin
  if exists (select from pg_temp.problem) then raise exception using errcode = 'DBJ03'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. 옮기기, 시퀀스 보정, 남은 옛 ID 확인
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  v_columns text;
  v_values text;
  v_count bigint;
  v_next bigint;
begin
  for r in select o.table_name, t.oid from move_order o join cs_import._tables t using (table_name) order by o.position loop
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum),
           string_agg(case
             when u.column_name is not null then
               format('(select m.new_id from cs_import._id_map m where m.old_id = t.%I)', a.attname)
             when r.table_name = 'ai_usage_ledger' and a.attname = 'idempotency_key' then
               '(select m.new_id::text from cs_import._id_map m where m.old_id::text = left(t.idempotency_key, 36))'
               ' || substr(t.idempotency_key, 37)'
             else format('t.%I', a.attname) end, ', ' order by a.attnum)
      into v_columns, v_values
      from pg_catalog.pg_attribute a
      left join cs_import._user_columns u on u.table_name = r.table_name and u.column_name = a.attname
     where a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped;
    -- overriding system value: generated always인 숫자 ID를 원본 값 그대로 넣는다.
    execute format('insert into public.%1$I (%2$s) overriding system value select %3$s from cs_import.%1$I t',
                   r.table_name, v_columns, v_values);
    get diagnostics v_count = row_count;
    insert into moved values (r.table_name, v_count);
  end loop;

  -- 다음 번호는 max(id) + 1과 원본의 다음 번호 중 큰 쪽이다. 원본에서 지운 노트의 번호를 새 노트가 다시 쓰지 않게 한다.
  -- setval과 달리 ALTER SEQUENCE는 트랜잭션이 취소되면 함께 취소된다.
  for r in
    select c.oid::regclass as sequence, k.relname as table_name, a.attname as column_name, s.last_value + s.is_called::integer as source_next
      from pg_catalog.pg_class c
      join pg_catalog.pg_depend d on d.classid = 'pg_class'::regclass and d.objid = c.oid and d.refclassid = 'pg_class'::regclass
       and d.refobjsubid > 0 and d.deptype in ('a', 'i')
      join pg_catalog.pg_class k on k.oid = d.refobjid
      join pg_catalog.pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
      join cs_import._dump_sequences s on s.sequence_name = c.relname
     where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'
  loop
    execute format('select greatest(coalesce(max(%I), 0) + 1, $1) from public.%I', r.column_name, r.table_name) into v_next using r.source_next;
    execute format('alter sequence %s restart with %s', r.sequence, v_next);
  end loop;

  for r in select t.table_name, a.attname::text as column_name
             from cs_import._tables t join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped loop
    v_count := cs_import._old_ids(format('public.%I', r.table_name), quote_ident(r.column_name));
    insert into problem select 'old_id_left', r.table_name || '.' || r.column_name, v_count where v_count > 0;
  end loop;
end $$;

select 'check|' || code || '|' || name || '|' || n from problem order by code, name;
do $$ begin
  if exists (select from pg_temp.problem) then raise exception using errcode = 'DBJ03'; end if;
end $$;
insert into cs_import._move values (pg_current_xact_id()::xid);
select 'moved|' || table_name || '|' || n from moved order by table_name collate "C";

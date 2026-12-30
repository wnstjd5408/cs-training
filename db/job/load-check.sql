-- 덤프의 표·열·시퀀스가 대상과 같은지 본다(MEG-365). db-job.sh load가 데이터를 넣기 전에 실행한다.
-- COPY는 덤프에 없는 열을 오류 없이 NULL로 채우므로 미리 확인한다. 다른 것이 있으면 check 줄을 내고 DBJ03으로 멈춘다.
create temp table problem (code text, name text, n bigint default 1) on commit drop;

insert into problem (code, name)
  select 'dump_only_table', d.table_name from (select distinct table_name from cs_import._dump_columns) d
   where d.table_name not in (select table_name from cs_import._tables)
  union all
  select 'target_only_table', t.table_name from cs_import._tables t
   where t.table_name not in (select table_name from cs_import._dump_columns);

with target as (
  select t.table_name, a.attname::text as column_name, a.attgenerated
    from cs_import._tables t join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
)
insert into problem (code, name)
  select case when target.column_name is null then 'dump_only_column' else 'target_only_column' end,
         table_name || '.' || column_name
    from target full join cs_import._dump_columns d using (table_name, column_name)
   where (target.column_name is null or d.column_name is null)
     and table_name not in (select name from problem)
  union all
  select 'generated_column', table_name || '.' || column_name from target where attgenerated <> '';

with target as (
  select c.relname::text as sequence_name from pg_catalog.pg_class c
   where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'
)
insert into problem (code, name)
  select case when target.sequence_name is null then 'dump_only_sequence' else 'target_only_sequence' end, sequence_name
    from target full join cs_import._dump_sequences d using (sequence_name)
   where target.sequence_name is null or d.sequence_name is null;

select 'check|' || code || '|' || name || '|' || n from problem order by code, name;
do $$ begin
  if exists (select from pg_temp.problem) then raise exception using errcode = 'DBJ03'; end if;
end $$;

-- 표마다 "이름|행 수|체크섬"을 낸다(MEG-365). 읽기만 한다. psql 전용이다(\gexec).
--
-- 원본(Supabase)에서는 사람이 이 파일을 그대로 실행하고, Aurora에서는 db-job.sh verify가 실행한다. 같은 파일이라 계산이 같다.
-- 열 순서, 행 순서, 정렬 규칙, 시간대·날짜·부동소수 표시 설정이 달라도 같은 데이터면 같은 값이 나온다.
--
-- psql 변수 id_map이 있으면(Aurora에서 데이터를 옮긴 뒤) 사용자 ID를 cs_import._id_map으로 옛 ID로 되돌려 계산하고,
-- 옛 ID가 남은 열이 있으면 "check|old_id_left|표.열|행 수"를 낸다.
-- psql 변수 check_sequences가 있으면(Aurora) 다음 번호가 이미 쓴 번호 이하인 시퀀스를 "check|sequence_behind|표.열|1"로 낸다.
\set ON_ERROR_STOP on
\if :{?check_sequences}
\else
\set check_sequences ''
\endif
\if :{?id_map}
\else
\set id_map ''
\endif
begin isolation level repeatable read read only;
set local search_path = pg_catalog;
set local timezone = 'UTC';
set local datestyle = 'ISO, YMD';
set local intervalstyle = 'postgres';
set local extra_float_digits = 1;
set local bytea_output = 'hex';
-- RLS에 가려 행이 빠지면 조용히 줄어든 값 대신 오류를 낸다.
set local row_security = off;
do $$ begin
  if getdatabaseencoding() <> 'UTF8' then raise exception 'the database encoding must be UTF8'; end if;
end $$;

select case when :'id_map' = '' then 'select null::text as table_name, null::text as column_name where false'
            else 'select table_name, column_name from cs_import._user_columns' end as user_columns \gset

-- 한 행은 열 이름순 배열 글자로 만든다. 배열 글자는 NULL과 'NULL', 쉼표·따옴표·줄바꿈을 구분한다.
select format(
  'select %L, count(*), coalesce(md5(string_agg(h, '''' order by h collate "C")), ''-'') from (select md5(array[%s]::text) as h from public.%I t) s',
  c.relname,
  string_agg(format('%L, ', a.attname) || case
    when u.column_name is not null then
      format('coalesce((select m.old_id::text from cs_import._id_map m where m.new_id = t.%1$I), ''unmapped '' || t.%1$I::text)', a.attname)
    when :'id_map' <> '' and c.relname = 'ai_usage_ledger' and a.attname = 'idempotency_key' then
      'coalesce((select m.old_id::text from cs_import._id_map m where m.new_id::text = left(t.idempotency_key, 36))'
      ' || substr(t.idempotency_key, 37), ''unmapped '' || t.idempotency_key)'
    else format('t.%I::text', a.attname) end, ', ' order by a.attname collate "C"),
  c.relname)
from pg_class c
join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
left join (:user_columns) u on u.table_name = c.relname and u.column_name = a.attname
where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
group by c.relname
order by c.relname collate "C" \gexec

select format('select ''check|old_id_left|%s.%s|'' || n from (select cs_import._old_ids(%L, %L) as n) s where n > 0',
              c.relname, a.attname, format('public.%I', c.relname), quote_ident(a.attname))
from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
where :'id_map' <> '' and c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
order by c.relname collate "C", a.attnum \gexec

select format('select ''check|sequence_behind|%1$s.%2$s|1'' from public.%3$I where last_value + is_called::integer <= (select max(%2$I) from public.%1$I)',
              k.relname, a.attname, c.relname)
from pg_class c
join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = c.oid and d.refclassid = 'pg_class'::regclass
 and d.refobjsubid > 0 and d.deptype in ('a', 'i')
join pg_class k on k.oid = d.refobjid
join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
where :'check_sequences' <> '' and c.relnamespace = 'public'::regnamespace and c.relkind = 'S'
order by k.relname collate "C" \gexec
commit;

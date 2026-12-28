-- MEG-365: freeze.sql이 거둔 권한과 끈 예약을 되살린다. 되돌리기(Supabase로 돌아가기)에 쓴다. 순서는 infra/README.md "데이터 이전".
-- 실행: freeze.sql과 같은 역할(postgres)로 실행한다. 여러 번 실행해도 된다. cs_freeze가 없으면 아무것도 하지 않는다.
--
-- cs_freeze에 적어 둔 권한을 그대로 준다. 모두 되살아난 것을 확인한 뒤 cs_freeze를 지운다. 중간에 실패하면 모두 취소된다.

do $unfreeze$
declare
  r record;
  v_missing bigint;
begin
  perform set_config('search_path', '', true);
  perform set_config('lock_timeout', '10s', true);
  if to_regclass('cs_freeze.grants') is null then
    raise notice 'nothing to restore';
    return;
  end if;

  for r in select * from cs_freeze.grants loop
    execute format('grant %s on %s %s to %s%s', r.privilege, r.kind, r.object, r.grantee,
                   case when r.grantable then ' with grant option' else '' end);
  end loop;

  -- GRANT도 권한이 없으면 경고만 낸다. 적어 둔 것이 모두 있는지 본다.
  select count(*) into v_missing from cs_freeze.grants g
   where not exists (
     select from (
       select format('public.%I', c.relname) as object, c.relacl as acl from pg_catalog.pg_class c
        where c.relnamespace = 'public'::regnamespace
       union all
       select p.oid::regprocedure::text, coalesce(p.proacl, acldefault('f', p.proowner)) from pg_catalog.pg_proc p
        where p.pronamespace = 'public'::regnamespace
     ) o
     cross join lateral aclexplode(o.acl) x
     where o.object = g.object and x.privilege_type = g.privilege and x.is_grantable = g.grantable
       and case x.grantee when 0 then 'public' else quote_ident(pg_get_userbyid(x.grantee)) end = g.grantee);
  if v_missing > 0 then
    raise exception '% grants were not restored', v_missing;
  end if;

  if exists (select from cs_freeze.cron_jobs) then
    select count(*) into v_missing from cs_freeze.cron_jobs s where not exists (select from cron.job j where j.jobid = s.jobid);
    if v_missing > 0 then
      raise exception '% cron jobs no longer exist', v_missing;
    end if;
    perform cron.alter_job(job_id => jobid, active => true) from cs_freeze.cron_jobs;
  end if;

  drop table cs_freeze.grants, cs_freeze.cron_jobs;
  drop schema cs_freeze;
end
$unfreeze$;

-- 확인: true여야 한다.
select to_regnamespace('cs_freeze') is null as restored;

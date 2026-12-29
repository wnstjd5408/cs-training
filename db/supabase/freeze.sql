-- MEG-365: 전환일에 Supabase public 스키마의 쓰기를 막는다. 되살리는 짝은 unfreeze.sql이다. 순서는 infra/README.md "데이터 이전".
-- 실행: 사람이 Supabase의 postgres 역할로 실행한다(SQL Editor 또는 psql). 여러 번 실행해도 된다.
--
-- - 거두는 것: 소유자(postgres)가 아닌 모든 역할의 표 쓰기·시퀀스 사용·함수 실행 권한. SELECT는 남긴다.
-- - 끄는 것: 켜져 있는 pg_cron 예약. 지우지 않고 active만 바꾼다.
-- - 원래 권한과 예약은 cs_freeze 스키마에 적어 둔다. unfreeze.sql이 이것을 보고 그대로 되살린다. 손으로 지우지 않는다.
-- - 막지 못하는 것: postgres와 슈퍼유저의 쓰기(SQL Editor 등), auth·storage 스키마.
--   Auth 계정을 지우면 외래 키(on delete cascade)로 public의 그 사용자 행도 지워진다. 실행한 뒤에는 계정을 지우지 않는다.
--
-- DO 블록 하나라 중간에 실패하면 모두 취소된다. 오류에는 객체 이름만 나온다.

do $freeze$
declare
  r record;
  v_names text;
begin
  perform set_config('search_path', '', true);
  perform set_config('lock_timeout', '10s', true);

  -- 이미 쓰고 있는 트랜잭션이 끝나기를 기다린다. 잠금을 기다리던 쓰기는 아래 회수가 확정된 뒤 권한 오류로 끝난다.
  -- 이 잠금이 없으면 회수 직전에 시작한 쓰기가 덤프보다 늦게 확정될 수 있다.
  for r in select c.relname from pg_catalog.pg_class c
           where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') order by c.relname loop
    execute format('lock table public.%I in share mode', r.relname);
  end loop;

  -- 되살릴 수 없는 모양의 권한이 있으면 시작하지 않는다.
  select string_agg(distinct format('%I.%I', c.relname, a.attname), ', ') into v_names
    from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
    cross join lateral aclexplode(a.attacl) x
   where c.relnamespace = 'public'::regnamespace and x.privilege_type <> 'SELECT';
  if v_names is not null then
    raise exception 'column-level write grants are not supported: %', v_names;
  end if;

  create schema if not exists cs_freeze;
  create table if not exists cs_freeze.grants (
    kind text not null, object text not null, grantee text not null, privilege text not null, grantable boolean not null,
    primary key (kind, object, grantee, privilege)
  );
  create table if not exists cs_freeze.cron_jobs (jobid bigint primary key);

  -- 소유자가 아닌 역할의 쓰기 권한. acl이 비어 있으면 PostgreSQL의 기본값(함수는 PUBLIC 실행)이다. 확장이 만든 객체는 뺀다.
  create temp table freeze_target on commit drop as
    select o.kind, o.object, o.owner, x.grantor,
           case x.grantee when 0 then 'public' else quote_ident(pg_get_userbyid(x.grantee)) end as grantee,
           x.privilege_type as privilege, x.is_grantable as grantable
      from (
        select c.tableoid as classid, c.oid, case c.relkind when 'S' then 'sequence' else 'table' end as kind,
               format('public.%I', c.relname) as object, c.relowner as owner,
               coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's' else 'r' end::"char", c.relowner)) as acl
          from pg_catalog.pg_class c
         where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
        union all
        select p.tableoid, p.oid, 'routine', p.oid::regprocedure::text, p.proowner, coalesce(p.proacl, acldefault('f', p.proowner))
          from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace
      ) o
      cross join lateral aclexplode(o.acl) x
     where x.grantee <> o.owner and x.privilege_type <> 'SELECT'
       and not exists (select from pg_catalog.pg_depend d where d.classid = o.classid and d.objid = o.oid and d.deptype = 'e');

  select string_agg(distinct object, ', ') into v_names from pg_temp.freeze_target where grantor <> owner;
  if v_names is not null then
    raise exception 'grants made by a role other than the owner are not supported: %', v_names;
  end if;

  -- 두 번째 실행이면 이미 적은 원래 권한을 그대로 두고, 그 사이 새로 생긴 것만 더한다.
  insert into cs_freeze.grants (kind, object, grantee, privilege, grantable)
    select kind, object, grantee, privilege, grantable from pg_temp.freeze_target on conflict do nothing;
  for r in select * from pg_temp.freeze_target loop
    execute format('revoke %s on %s %s from %s', r.privilege, r.kind, r.object, r.grantee);
  end loop;

  -- 회수가 실제로 됐는지 본다. 소유자가 아니면 REVOKE는 경고만 내고 지나가고, 다른 역할의 구성원이라 남는 권한도 있다.
  select string_agg(distinct format('%s(%s)', c.relname, role.name), ', ') into v_names
    from pg_catalog.pg_class c
    cross join (select rolname as name from pg_catalog.pg_roles where rolname in ('anon', 'authenticated', 'service_role')) role
   where c.relnamespace = 'public'::regnamespace
     and case when c.relkind in ('r', 'p', 'v', 'm', 'f') then has_table_privilege(role.name, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
              when c.relkind = 'S' then has_sequence_privilege(role.name, c.oid, 'USAGE, UPDATE')
              else false end;
  if v_names is not null then
    raise exception 'write privileges remain: %', v_names;
  end if;
  select string_agg(distinct t.object, ', ') into v_names
    from pg_temp.freeze_target t
    cross join (select rolname as name from pg_catalog.pg_roles where rolname in ('anon', 'authenticated', 'service_role')) role
   where t.kind = 'routine' and has_function_privilege(role.name, t.object, 'EXECUTE');
  if v_names is not null then
    raise exception 'execute privileges remain: %', v_names;
  end if;

  if to_regclass('cron.job') is not null then
    insert into cs_freeze.cron_jobs (jobid) select jobid from cron.job where active on conflict do nothing;
    perform cron.alter_job(job_id => jobid, active => false) from cron.job where active;
  end if;
  drop table pg_temp.freeze_target;
end
$freeze$;

-- 확인: 회수한 권한 수와 끈 예약 수. Supabase에서는 예약이 1 이상이어야 한다(agent-purge-expired).
select (select count(*) from cs_freeze.grants) as revoked_grants, (select count(*) from cs_freeze.cron_jobs) as paused_cron_jobs;

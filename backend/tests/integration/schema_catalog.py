"""두 스키마의 구조를 읽어 비교한다 (MEG-355).

pg_catalog에서 public 스키마의 구조를 {(종류, 이름): 값} 으로 읽는다. 함수 본문과 앱 역할의 권한도 읽는다.
다른 스키마는 있는지만 본다.
허용한 차이는 db/schema-diff-allowlist.json에 적는다. 데이터 변경(insert·update)은 비교하지 못한다.
"""

import json
from fnmatch import fnmatchcase

import schema_support

ALLOWLIST = schema_support.ROOT / "db" / "schema-diff-allowlist.json"

# 역할 이름은 두 스키마가 다르므로 하는 일로 바꾼다. 소유자 자신의 권한은 읽지 않는다.
CATALOG_SQL = """
with owner as (
  select relowner as oid from pg_class where oid = 'public.notes'::regclass
), rel as (
  select c.*, c.relname::text as name from pg_class c where c.relnamespace = 'public'::regnamespace
), func as (
  select p.*, p.oid::regprocedure::text as name from pg_proc p where p.pronamespace = 'public'::regnamespace
), acl(name, owner, acl) as (
  select 'table ' || name, relowner, coalesce(relacl, acldefault('r', relowner)) from rel where relkind in ('r', 'p', 'v', 'm')
  union all
  select 'sequence ' || name, relowner, coalesce(relacl, acldefault('s', relowner)) from rel where relkind = 'S'
  union all
  select 'column ' || rel.name || '.' || a.attname, relowner, a.attacl
    from rel join pg_attribute a on a.attrelid = rel.oid where a.attacl is not null
  union all
  select 'function ' || name, proowner, coalesce(proacl, acldefault('f', proowner)) from func
  union all
  select 'schema public', nspowner, coalesce(nspacl, acldefault('n', nspowner)) from pg_namespace where nspname = 'public'
  union all
  -- 앞으로 만들 객체의 기본 권한: 전역 설정(없으면 내장 기본값)과 public 스키마 설정을 합친다.
  select 'default ' || t.label, owner.oid, coalesce(d.defaclacl, acldefault(t.builtin, owner.oid))
    from owner cross join (values ('table', 'r'::"char", 'r'::"char"), ('sequence', 'S', 's'), ('function', 'f', 'f')) as t(label, objtype, builtin)
    left join pg_default_acl d on d.defaclrole = owner.oid and d.defaclnamespace = 0 and d.defaclobjtype = t.objtype
  union all
  select 'default ' || case d.defaclobjtype when 'r' then 'table' when 'S' then 'sequence' when 'f' then 'function' else d.defaclobjtype::text end
         || ' in public', owner.oid, d.defaclacl
    from pg_default_acl d join owner on d.defaclrole = owner.oid where d.defaclnamespace = 'public'::regnamespace
), item(kind, name, value) as (
  -- public 밖에 객체를 만들려면 스키마부터 있어야 하므로 이름만 비교한다. auth는 시험 준비가 만드는 대역이라 뺀다.
  select 'schema', nspname::text, 'exists' from pg_namespace
   where nspname !~ '^pg_' and nspname not in ('information_schema', 'auth')
  union all
  select 'table', name, concat_ws(' ', relkind, relpersistence, array_to_string(reloptions, ','), pg_get_partkeydef(oid))
    from rel where relkind in ('r', 'p', 'f')
  union all
  select 'rls', name, case when relrowsecurity then 'on' else 'off' end || case when relforcerowsecurity then ' forced' else '' end
    from rel where relkind in ('r', 'p')
  union all
  select 'policy', rel.name || '.' || p.polname,
         concat_ws(' | ', p.polcmd, p.polpermissive, p.polroles::regrole[]::text, pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
    from pg_policy p join rel on rel.oid = p.polrelid
  union all
  select 'column', rel.name || '.' || a.attname,
         concat_ws(' ', '#' || row_number() over (partition by rel.oid order by a.attnum), format_type(a.atttypid, a.atttypmod),
                   case when a.attnotnull then 'not null' end,
                   'default ' || pg_get_expr(d.adbin, d.adrelid),
                   'identity ' || nullif(a.attidentity::text, ''), 'generated ' || nullif(a.attgenerated::text, ''),
                   'collate ' || nullif(a.attcollation, 0)::regcollation::text)
    from rel join pg_attribute a on a.attrelid = rel.oid and a.attnum > 0 and not a.attisdropped
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where rel.relkind in ('r', 'p', 'f', 'v', 'm', 'c')
  union all
  select 'constraint', rel.name || '.' || c.conname, pg_get_constraintdef(c.oid)
    from pg_constraint c join rel on rel.oid = c.conrelid
  union all
  select 'index', name, pg_get_indexdef(rel.oid) || case when i.indisvalid then '' else ' invalid' end
    from rel join pg_index i on i.indexrelid = rel.oid
  union all
  select 'function', name, case when prokind = 'a' then 'aggregate' else pg_get_functiondef(oid) end from func
  union all
  select 'trigger', rel.name || '.' || t.tgname, pg_get_triggerdef(t.oid) || ' ' || t.tgenabled::text
    from pg_trigger t join rel on rel.oid = t.tgrelid where not t.tgisinternal
  union all
  -- 뷰의 정의도 _RETURN 규칙으로 저장된다. 뷰는 아래에서 따로 비교한다.
  select 'rule', rel.name || '.' || r.rulename, pg_get_ruledef(r.oid) || ' ' || r.ev_enabled::text
    from pg_rewrite r join rel on rel.oid = r.ev_class where r.rulename <> '_RETURN'
  union all
  select 'statistics', rel.name || '.' || s.stxname, pg_get_statisticsobjdef(s.oid)
    from pg_statistic_ext s join rel on rel.oid = s.stxrelid
  union all
  select 'sequence', name,
         concat_ws(' ', format_type(s.seqtypid, null), s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle,
                   (select concat(d.deptype, ':', d.refobjid::regclass, '.', a.attname)
                      from pg_depend d join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
                     where d.classid = 'pg_class'::regclass and d.objid = rel.oid and d.refclassid = 'pg_class'::regclass
                       and d.deptype in ('a', 'i')))
    from rel join pg_sequence s on s.seqrelid = rel.oid
  union all
  select 'view', name, concat(relkind, ' ', pg_get_viewdef(oid)) from rel where relkind in ('v', 'm')
  union all
  select 'type', t.typname::text,
         concat_ws(' ', t.typtype, case when t.typtype = 'd' then format_type(t.typbasetype, t.typtypmod) end, t.typnotnull, t.typdefault,
                   (select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid),
                   (select string_agg(pg_get_constraintdef(c.oid), ',' order by c.conname) from pg_constraint c where c.contypid = t.oid))
    from pg_type t
   where t.typnamespace = 'public'::regnamespace and t.typelem = 0
     and (t.typrelid = 0 or exists (select 1 from rel where rel.oid = t.typrelid and rel.relkind = 'c'))
  union all
  select 'extension', extname::text, 'installed' from pg_extension
  union all
  -- 16384보다 작은 번호는 PostgreSQL이 처음부터 만든 객체다.
  select 'comment', o.type || ' ' || o.identity, d.description
    from pg_description d cross join lateral pg_identify_object(d.classoid, d.objoid, d.objsubid) o
   where d.objoid >= 16384 and (o.schema = 'public' or o.identity like '% on public.%')
  union all
  select 'grant', acl.name || ' to ' || g.grantee, string_agg(g.privilege, ',' order by g.privilege)
    from acl cross join lateral (
      select case when e.grantee = 0 then 'public'
                  when r.rolname = 'service_role' or r.rolname like 'cs\\_api\\_%' then 'app'
                  when r.rolname like 'cs\\_backup\\_%' then 'backup'
                  else r.rolname::text end as grantee,
             e.privilege_type || case when e.is_grantable then ' with grant option' else '' end as privilege
        from aclexplode(acl.acl) e left join pg_roles r on r.oid = e.grantee
       where e.grantee <> acl.owner
    ) g
   group by acl.name, g.grantee
)
select json_agg(json_build_array(kind, name, value) order by kind, name) from item;
"""


def snapshot(container, database, change=""):
    """구조를 읽는다. change를 주면 그 SQL을 적용한 모습을 읽고 되돌린다."""
    output = schema_support.run(container, database, f"begin;\n{change}\n{CATALOG_SQL}\nrollback;")
    rows = json.loads(output)
    result = {(kind, name): value for kind, name, value in rows}
    assert len(result) == len(rows), "catalog names must be unique"
    return result


def load_allowlist(path=ALLOWLIST):
    entries = json.loads(path.read_text(encoding="utf-8"))
    for entry in entries:
        assert set(entry) == {"kind", "name", "old", "new", "reason"}, f"unexpected allowlist fields: {entry}"
        assert entry["reason"].strip(), f"allowlist entry needs a reason: {entry}"
        # 값까지 열어 두면 무엇이든 통과한다. 이름에만 *를 쓸 수 있다.
        assert entry["old"] != entry["new"], f"allowlist entry allows no difference: {entry}"
    return entries


def differences(old, new):
    return [(kind, name, old.get((kind, name)), new.get((kind, name)))
            for kind, name in sorted(old.keys() | new.keys()) if old.get((kind, name)) != new.get((kind, name))]


def compare(old, new, allowlist):
    """허용하지 않은 차이와, 더는 맞는 차이가 없는 허용 항목을 돌려준다. 둘 다 비어야 통과다."""
    unexpected, used = [], set()
    for kind, name, before, after in differences(old, new):
        matches = [index for index, entry in enumerate(allowlist)
                   if entry["kind"] == kind and fnmatchcase(name, entry["name"])
                   and entry["old"] == before and entry["new"] == after]
        used.update(matches)
        if not matches:
            unexpected.append((kind, name, before, after))
    unused = [entry for index, entry in enumerate(allowlist) if index not in used]
    return unexpected, unused


def describe(unexpected, unused):
    lines = [f"[{kind}] {name}\n  supabase/migrations: {before}\n  db/migrations:       {after}"
             for kind, name, before, after in unexpected]
    lines += [f"[unused allowlist entry] {entry['kind']} {entry['name']}" for entry in unused]
    return "schemas differ (see db/README.md)\n" + "\n".join(lines)

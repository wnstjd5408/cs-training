#!/usr/bin/env bash
# 일회성 DB 작업(MEG-363). 사람이 ECS run-task로만 실행한다. 절차는 infra/README.md "일회성 DB 작업".
#
#   status            적용한 파일과 남은 파일을 보여 준다. 아무것도 바꾸지 않는다.
#   migrate           /opt/db-job/migrations의 남은 파일을 이름순으로 적용한다. 파일마다 트랜잭션 하나.
#   restore <파일>    /work의 덤프(pg_dump -Fc --data-only --schema=public)를 비어 있는 표에 넣는다. 트랜잭션 하나.
#   verify [파일]     public 표마다 행 수와 체크섬을 낸다. /work의 파일(예전 출력)을 주면 비교한다.
#
# 로그 규칙: psql·pg_restore의 출력은 그대로 내보내지 않는다. 오류 원문에는 접속 주소나 행 내용(DETAIL, COPY CONTEXT)이
# 들어갈 수 있다. SQLSTATE와 줄 번호, 여기 적힌 고정 문구만 낸다.
set -euo pipefail
umask 077
# 데비안의 psql 래퍼(pg_wrapper) 대신 17 버전을 바로 부른다.
PATH=/usr/lib/postgresql/17/bin:$PATH

MIGRATIONS=/opt/db-job/migrations
WORK=/work
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

say() { printf '%s\n' "$*"; }
die() { printf '중단: %s\n' "$*"; exit 1; }

# ---------------------------------------------------------------------------
# 접속
# ---------------------------------------------------------------------------

# 역할을 고르고 다른 역할의 비밀번호는 환경에서 지운다. 비밀번호는 환경변수로만 넘긴다(명령 인자에 넣지 않는다).
connect_as() {
  local password
  case "$1" in
    owner) password=${DB_OWNER_PASSWORD:-} ;;
    backup) password=${DB_BACKUP_PASSWORD:-} ;;
  esac
  unset DB_OWNER_PASSWORD DB_BACKUP_PASSWORD
  [ -n "$password" ] || die "cs_$1_$DB_ENV 의 비밀번호가 비어 있다. 시크릿 값을 먼저 넣는다."
  export PGPASSWORD=$password PGUSER="cs_$1_$DB_ENV"
}

setup_connection() {
  case "${DB_ENV:-}" in stg | prd) ;; *) die "DB_ENV는 stg 또는 prd다." ;; esac
  [ -n "${DB_HOST:-}" ] || die "DB_HOST가 없다."
  # 밖에서 넣은 libpq 설정이 아래 값을 바꾸지 못하게 한다.
  local name
  for name in $(compgen -e PG); do unset "$name"; done
  export PGHOST=$DB_HOST PGPORT=5432 PGDATABASE="cs_$DB_ENV" PGCONNECT_TIMEOUT=10 PGAPPNAME=cs-db-job
  export PGSSLMODE=verify-full PGSSLROOTCERT=/opt/db-job/rds-ca.pem
}

# 표준 오류는 파일로만 받는다. VERBOSITY=sqlstate라 서버 오류는 "ERROR:  23505" 꼴만 남는다.
db() {
  psql -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -v SHOW_CONTEXT=never "$@" 2>"$tmp/err"
}

# 정해진 모양의 줄만 옮긴다. 나머지는 버린다.
explain() {
  local found
  found=$(sed -nE \
    -e 's/^psql:[^ ]*:([0-9]+): (ERROR|FATAL|PANIC):  ([0-9A-Z]{5})$/SQLSTATE \3 (파일 \1번째 줄에서 끝나는 문장)/p' \
    -e 's/^(ERROR|FATAL|PANIC):  ([0-9A-Z]{5})$/SQLSTATE \2/p' "$tmp/err" | head -n 1)
  if [ -n "$found" ]; then
    say "  원인: $found"
    case "$found" in
      *DBJ01*) say "  대상 표가 비어 있지 않다. 덮어쓰지 않는다." ;;
      *55P03*) say "  잠금을 10초 안에 얻지 못했다. 다른 작업이 돌고 있는지 본다." ;;
      *DBJ02*) say "  파일이 중간에 트랜잭션을 끝냈다." ;;
      *25001*) say "  트랜잭션 안에서 실행할 수 없는 문장이다(db/README.md)." ;;
    esac
  elif grep -q 'password authentication failed' "$tmp/err"; then
    say "  원인: 비밀번호가 맞지 않는다. set-password.ps1을 다시 실행한다."
  elif grep -qE 'server closed the connection|connection to server was lost' "$tmp/err"; then
    say "  원인: 실행 중에 DB 연결이 끊겼다."
  elif grep -qE 'certificate|SSL' "$tmp/err"; then
    say "  원인: TLS 연결이나 서버 인증서 확인에 실패했다."
  elif grep -qE 'database ".*" does not exist|permission denied for database' "$tmp/err"; then
    say "  원인: DB가 없거나 접속 권한이 없다. cluster/ SQL을 먼저 적용한다."
  elif grep -qE 'timeout expired|Connection refused|could not translate host name|No route to host' "$tmp/err"; then
    say "  원인: DB에 닿지 못했다. 서브넷과 보안 그룹을 본다."
  else
    say "  원인: 분류하지 못했다. 오류 원문은 로그에 남기지 않는다."
  fi
}

# ---------------------------------------------------------------------------
# 마이그레이션
# ---------------------------------------------------------------------------

# 파일이 스스로 트랜잭션을 끝내면 "파일 하나 = 트랜잭션 하나"가 깨진다. 주석·문자열·함수 본문을 건너뛰며 문장의 첫 단어를 본다.
# psql과 해석이 달라질 수 있는 글은 뜻을 추측하지 않고 거부한다(db/README.md "쓸 수 없는 것"). 표준 입력으로 받고, 거부할 이유를 낸다.
# 여기서 놓친 것은 run_transaction의 트랜잭션 ID 비교와 COMMIT 태그 검사가 잡는다.
reject_reason() {
  perl -0777 -ne '
    sub refuse { print shift; exit }
    refuse("UTF-8 BOM") if /^\xEF\xBB\xBF/;
    refuse("CR 줄바꿈이나 NUL 문자") if /[\r\0]/;
    refuse("문자열 해석을 바꾸는 설정") if /standard_conforming_strings|client_encoding/i;
    my ($first, $after_string) = (1, 0);   # 문장의 첫 토큰인가, 바로 앞 토큰이 문자열인가
    my $set = 0;                           # SET [SESSION | LOCAL] 바로 뒤인가
    until (/\G\z/gc) {
      next if /\G[ \t\n\f\x0B]+/gc || /\G--[^\n]*/gc;
      if (m{\G/\*}gc) {
        m{\G(?:(?!/\*|\*/).)*\*/}gcs or refuse("중첩되거나 닫히지 않은 주석");
        next;
      }
      if (/\G;/gc) { ($first, $after_string) = (1, 0); next }
      if (/\G([0-9A-Za-z_\x80-\xFF]+)/gc) {
        my $word = $1;
        refuse("$1 문장") if $first && $word =~ /^(begin|commit|end|rollback|abort|savepoint|release|start|prepare|copy)$/i;
        if ($first) { $set = $word =~ /^set$/i }
        elsif ($set && $word !~ /^(session|local)$/i) { refuse("SET NAMES 문장") if $word =~ /^names$/i; $set = 0 }
        refuse("이름에 쓴 \$") if /\G\$/;
        if (/\G\x27/) {
          refuse("숫자에 붙은 문자열") if $word =~ /^[0-9]/;
          if ($word =~ /^e$/i) { /\G\x27(?:[^\x27\\]|\\.|\x27\x27)*+\x27/gcs or refuse("닫히지 않은 문자열"); $after_string = 1; $first = 0; next }
        }
        ($first, $after_string) = (0, 0);
        next;
      }
      if (/\G\x27/) {
        refuse("줄을 넘겨 이은 문자열") if $after_string;
        /\G\x27(?:[^\x27]|\x27\x27)*+\x27/gcs or refuse("닫히지 않은 문자열");
        ($first, $after_string) = (0, 1);
        next;
      }
      if (/\G\$/) {
        /\G(\$(?:[A-Za-z_\x80-\xFF][0-9A-Za-z_\x80-\xFF]*)?\$)/gc or refuse("해석이 애매한 \$");
        my $end = index($_, $1, pos);
        refuse("닫히지 않은 달러 인용") if $end < 0;
        pos = $end + length $1;
        refuse("달러 인용 뒤에 바로 붙은 글자") if /\G[\$0-9A-Za-z_\x80-\xFF]/;
      }
      elsif (/\G"/) { /\G"(?:[^"]|"")*+"/gcs or refuse("닫히지 않은 이름") }
      elsif (/\G\\/) { refuse("psql 메타 명령") }
      elsif (/\G::/gc) { }
      elsif (/\G:[\x27"{A-Za-z_\x80-\xFF]/) { refuse("psql 변수") }
      else { /\G./gcs }
      ($first, $after_string) = (0, 0);
    }
  '
}

render() { sed "s/{{env}}/$DB_ENV/g" "$MIGRATIONS/$1"; }

# psql 인자(-c, -f)를 트랜잭션 하나(-1)로 실행한다. 다른 작업과 겹치면 10초까지 기다린다.
# 조회 결과와 명령 태그는 파일로만 받는다. 마지막에 처음과 같은 트랜잭션인지 확인해, 오류 없이 끝난 중간 commit도 실패로 만든다.
# 파일이 db_job.xid를 다시 설정하면 이 비교를 속일 수 있어, 성공했을 때도 명령 태그를 본다.
# 접속하지 못해 아무것도 보내지 않은 것이 확실하면 nothing_sent=yes다. 접속한 뒤 끊긴 경우의 오류 문구는 다르므로 no로 남는다.
run_transaction() {
  local code=0
  nothing_sent=no
  : >"$tmp/out"
  db -1 -At -v QUIET=off -o "$tmp/out" \
    -c "select 'db-job-xid ' || set_config('db_job.xid', pg_current_xact_id()::text, false)" \
    -c "set local lock_timeout = '10s'" \
    -c "select pg_advisory_xact_lock(hashtext('cs-db-job'))" \
    "$@" \
    -c "do \$\$ begin
      if pg_catalog.current_setting('db_job.xid', true) is distinct from pg_catalog.pg_current_xact_id()::text then
        raise exception using errcode = 'DBJ02';
      end if;
    end \$\$" >/dev/null || code=$?
  if [ "$code" = 0 ] && ended_midway; then
    echo 'ERROR:  DBJ02' >"$tmp/err"   # explain이 읽는다.
    return 1
  fi
  if [ "$code" = 2 ] && [ ! -s "$tmp/out" ] &&
    sed -n 1p "$tmp/err" | grep -qE '^psql: error: (connection to server (at|on) |could not translate host name )'; then
    nothing_sent=yes
  fi
  return "$code"
}

# 트랜잭션을 여닫는 명령의 태그가 있는가. psql -1이 스스로 보내는 BEGIN과 COMMIT의 태그는 남지 않는다.
ended_midway() {
  grep -qxE 'BEGIN|START TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PREPARE TRANSACTION' "$tmp/out"
}

# 실패한 run_transaction의 변경이 모두 취소됐다고 확인될 때만 참이다. 확인하지 못하면 거짓이다.
# - 중간에 트랜잭션이 끝났으면 COMMIT·ROLLBACK 태그가 남는다. ROLLBACK 뒤의 문장도 따로 확정됐을 수 있다.
# - COMMIT을 보낸 뒤 연결이 끊기면 서버에는 확정됐을 수 있다. 새로 접속해 그 트랜잭션의 결과를 묻는다.
all_rolled_back() {
  local xid result
  if ended_midway; then return 1; fi
  xid=$(sed -nE '1s/^db-job-xid ([0-9]+)$/\1/p' "$tmp/out")
  [ -n "$xid" ] || return 1
  result=$(db -At -c "select pg_xact_status('$xid')") || return 1
  [ "$result" = aborted ]
}

# 이력을 다시 조회한다: yes, no, unknown
recorded() {
  local count
  count=$(db -At -c "select count(*) from db_job.schema_migrations where filename = '$1'") || { echo unknown; return; }
  case "$count" in 0) echo no ;; 1) echo yes ;; *) echo unknown ;; esac
}

hash_of() { sha256sum -- "$1" | cut -d ' ' -f 1; }

# 이력을 "파일 해시" 줄로 읽는다. 이력 표가 없으면 비어 있다.
load_history() {
  local exists
  exists=$(db -At -c "select to_regclass('db_job.schema_migrations') is not null") || { explain; die "이력을 읽지 못했다."; }
  : >"$tmp/history"
  if [ "$exists" = t ]; then
    db -At -F ' ' -c "select filename, sha256 from db_job.schema_migrations order by filename" >"$tmp/history" ||
      { explain; die "이력을 읽지 못했다."; }
  fi
}

# 이미 적용한 파일이 이미지에 같은 내용으로 있는지 모두 확인하고, 남은 파일을 $tmp/pending에 적는다.
plan() {
  local file name recorded changed=0
  : >"$tmp/pending"
  while read -r name recorded; do
    if [ ! -f "$MIGRATIONS/$name" ]; then
      say "이미 적용했지만 이미지에 없다: $name"
      changed=1
    elif [ "$(hash_of "$MIGRATIONS/$name")" != "$recorded" ]; then
      say "적용한 뒤 내용이 바뀌었다: $name"
      changed=1
    fi
  done <"$tmp/history"
  [ "$changed" = 0 ] || die "이력과 이미지가 다르다. 아무것도 적용하지 않았다. 파일을 되돌리고 바꿀 내용은 새 파일로 만든다."

  for file in "$MIGRATIONS"/*.sql; do
    name=${file##*/}
    [[ "$name" =~ ^[0-9]{14}_[a-z0-9_]+\.sql$ ]] || die "마이그레이션 파일 이름이 규칙과 다르다."
    grep -q "^$name " "$tmp/history" || printf '%s\n' "$name" >>"$tmp/pending"
  done
}

status() {
  load_history
  plan
  say "적용함: $(wc -l <"$tmp/history")개"
  sed -E 's/^([^ ]+) (.{12}).*/  \1 (sha256 \2)/' "$tmp/history"
  say "남음: $(wc -l <"$tmp/pending")개"
  sed 's/^/  /' "$tmp/pending"
}

migrate() {
  local name sha reason rolled_back in_history
  load_history
  plan
  if [ ! -s "$tmp/pending" ]; then
    say "적용할 파일이 없다."
    return
  fi
  while read -r name; do
    reason=$(render "$name" | reject_reason) || die "$name 을 검사하지 못했다. 아무것도 적용하지 않았다."
    [ -z "$reason" ] || die "$name 에 쓸 수 없는 것이 있다: $reason. 아무것도 적용하지 않았다(db/README.md)."
  done <"$tmp/pending"

  # 이력 표는 앱이 쓰는 public 밖에 둔다. 백업 역할은 전체 덤프가 막히지 않게 읽기만 준다.
  db -1 -o /dev/null -c "
    set local lock_timeout = '10s';
    select pg_advisory_xact_lock(hashtext('cs-db-job'));
    create schema if not exists db_job;
    create table if not exists db_job.schema_migrations (
      filename text primary key,
      sha256 text not null check (sha256 ~ '^[0-9a-f]{64}\$'),
      applied_at timestamptz not null default now(),
      applied_by text not null default session_user
    );
    grant usage on schema db_job to cs_backup_$DB_ENV;
    grant select on db_job.schema_migrations to cs_backup_$DB_ENV;" || { explain; die "이력 표를 만들지 못했다."; }

  while read -r name <&3; do
    sha=$(hash_of "$MIGRATIONS/$name")
    render "$name" >"$tmp/migration.sql"
    # 이력을 먼저 넣어, 같은 파일을 동시에 적용하면 본문 전에 멈춘다.
    # 이름은 위 정규식, 해시는 sha256sum의 출력이라 SQL에 그대로 넣어도 된다.
    if run_transaction \
      -c "insert into db_job.schema_migrations (filename, sha256) values ('$name', '$sha')" \
      -f "$tmp/migration.sql" \
      -c "notify pgrst, 'reload schema'"; then
      say "적용: $name (sha256 ${sha:0:12})"
      continue
    fi
    say "실패: $name"
    explain
    [ "$nothing_sent" = no ] || die "DB에 접속하지 못해 이 파일은 아무것도 보내지 않았다. 앞에서 \"적용\"으로 나온 파일은 그대로다. 원인을 고치고 다시 실행한다."
    if all_rolled_back; then rolled_back=yes; else rolled_back=no; fi
    in_history=$(recorded "$name")
    case "$rolled_back:$in_history" in
      yes:no) die "이 파일의 변경은 모두 취소됐고 이력에도 없다. 앞에서 \"적용\"으로 나온 파일은 그대로다." ;;
      yes:yes) die "이 실행의 변경은 모두 취소됐다. 같은 파일을 다른 실행이 먼저 적용했다. status로 확인한다." ;;
    esac
    case "$in_history" in
      yes) say "  이력: 이 파일이 있다." ;;
      no) say "  이력: 이 파일이 없다." ;;
      *) say "  이력: 다시 조회하지 못했다." ;;
    esac
    die "이 파일의 변경이 일부나 전부 확정됐을 수 있다. 다시 실행하지 말고 infra/README.md의 \"확정됐을 수 있다고 나올 때\"를 따른다."
  done 3<"$tmp/pending"

  load_history
  plan
  [ ! -s "$tmp/pending" ] || die "적용한 뒤에도 이력에 없는 파일이 있다."
  say "완료: 이력 $(wc -l <"$tmp/history")개"
}

# ---------------------------------------------------------------------------
# 복원과 대조. 덤프를 /work에 가져오는 방법과 ID 변환은 데이터 이전 이슈(Aurora 이전 6번)가 정한다.
# ---------------------------------------------------------------------------

work_file() {
  [[ "${1:-}" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]] || die "파일은 $WORK 안의 이름만 받는다."
  [ -f "$WORK/$1" ] || die "$WORK 에 그 파일이 없다."
}

restore() {
  work_file "${1:-}"
  # 먼저 SQL로 다 풀어 본다. 잘린 덤프면 DB에 접속하기 전에 멈춘다.
  pg_restore --data-only --schema=public --no-owner --no-privileges -f "$tmp/restore.sql" -- "$WORK/$1" >/dev/null 2>"$tmp/err" ||
    die "덤프를 읽지 못했다. pg_dump -Fc로 만든 온전한 파일인지 본다."
  if ! run_transaction \
    -c "do \$\$
      declare t regclass; found boolean;
      begin
        for t in select oid from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') loop
          execute format('select exists (select from %s)', t) into found;
          if found then raise exception using errcode = 'DBJ01'; end if;
        end loop;
      end \$\$" \
    -f "$tmp/restore.sql"; then
    explain
    [ "$nothing_sent" = no ] || die "DB에 접속하지 못해 아무것도 보내지 않았다. 원인을 고치고 다시 실행한다."
    if all_rolled_back; then die "복원하지 못했다. 모두 취소됐다."; fi
    die "복원이 확정됐는지 알 수 없다. 다시 실행하지 말고 verify로 표가 비어 있는지 먼저 본다."
  fi
  say "복원 완료. verify로 대조한다."
}

verify() {
  [ $# -eq 0 ] || work_file "$1"
  # 같은 시점의 값을 보고, 글자로 바꾸는 설정을 고정해 다른 서버의 결과와 비교할 수 있게 한다. 행 순서에는 영향받지 않는다.
  db -At -f - >"$tmp/verify" <<'SQL' || { explain; die "대조 값을 구하지 못했다."; }
begin isolation level repeatable read read only;
set local timezone = 'UTC';
set local datestyle = 'ISO, YMD';
set local intervalstyle = 'postgres';
set local extra_float_digits = 1;
set local bytea_output = 'hex';
select format(
  'select %L, count(*), coalesce(md5(string_agg(h, '''' order by h collate "C")), ''-'') from (select md5(t::text) as h from public.%I t) s',
  relname, relname)
from pg_class
where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
order by relname collate "C" \gexec
commit;
SQL
  say "표|행 수|체크섬"
  cat "$tmp/verify"
  say "표 $(wc -l <"$tmp/verify")개"
  if [ $# -gt 0 ]; then
    grep -E '^[a-z0-9_]+\|[0-9]+\|([0-9a-f]{32}|-)$' "$WORK/$1" >"$tmp/expected" || die "비교할 파일에 대조 값이 없다."
    if ! diff "$tmp/expected" "$tmp/verify" >"$tmp/diff"; then
      say "다른 표:"
      sed -nE 's/^[<>] ([a-z0-9_]+)\|.*/  \1/p' "$tmp/diff" | sort -u
      die "대조 값이 다르다."
    fi
    say "대조 일치"
  fi
}

command=${1:-}
[ $# -eq 0 ] || shift
case "$command:$#" in
  status:0 | migrate:0 | restore:1) role=owner ;;
  verify:0 | verify:1) role=backup ;;
  *) die "사용법: status | migrate | restore <파일> | verify [파일]" ;;
esac
setup_connection
say "작업: $command, 환경: $DB_ENV"
connect_as "$role"
"$command" "$@"

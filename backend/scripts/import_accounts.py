"""Supabase Auth 계정을 비밀번호 해시째 Cognito 사용자 풀로 옮기는 도구(MEG-361). 사람이 실행한다.

backend 폴더에서 실행한다. 순서, 가져오기 작업 실행, 파일 삭제 시점은 infra/README.md의 "계정 이전" 절에 있다.

    uv run python -m scripts.import_accounts export --env stg --pool-id <풀 ID> --dump <data.sql>
    uv run python -m scripts.import_accounts map    --env stg --pool-id <풀 ID>
    uv run python -m scripts.import_accounts verify --env stg --pool-id <풀 ID> [--mark]
    uv run python -m scripts.import_accounts retry  --env stg --pool-id <풀 ID> [--new-passwords] [--apply]

export는 auth.users와 profiles가 든 COPY 형식 덤프로 가져오기 CSV를 만든다. Cognito에서는 풀 설정만 읽는다.
map은 옛 ID → 새 ID(sub) 대응표를 만든다. 빠진 계정이 있거나 sub를 uuid 열에 넣을 수 없으면 만들지 않는다.
verify는 계정 수, 빠진 계정, 중복, 상태, 대응표를 대조한다. 아무것도 쓰지 않는다.
  --mark를 붙이면 대조가 일치할 때만 mapping-env.txt에 환경과 대응표의 해시를 적는다. DB 이전 작업(db/job)이 환경을 확인할 때 쓴다.
retry는 아직 없는 계정만 다시 처리한다. 해시가 있으면 다시 가져올 CSV를, 없으면 새 초기 비밀번호로 계정을 만든다.
--apply가 없으면 아무것도 쓰지 않는다. 로그인할 수 있는 계정은 건드리지 않는다.

결과 파일은 git이 무시하는 backend/.account-import/<env>/에만 쓴다.
  import.csv, import-retry.csv(해시) · accounts.json(옛 ID·이메일) · initial-passwords.csv(비밀번호) · mapping.csv
AWS 자격증명은 boto3 기본 순서로 찾는다(AWS_PROFILE 등).
종료 코드: 0 = 정상, 3 = 사람이 확인할 계정이나 차이가 있다, 그 밖 = 실행 실패.
출력에는 개수만 남긴다. 이메일·해시·비밀번호·ID·외부 오류 원문은 쓰지 않는다.
"""

import argparse
import hashlib
import json
import os
import re
import secrets
import string
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

EXIT_DIFFERENT = 3
OUTPUT = Path(__file__).resolve().parents[1] / ".account-import"

# Cognito가 받는 bcrypt 형식. cost는 12까지다(AWS 문서 "Supported password hashing algorithms").
_BCRYPT = re.compile(r"\$2[abxy]\$(?:0[4-9]|1[0-2])\$[./A-Za-z0-9]{53}")
# 쉼표·공백·역슬래시가 든 이메일은 CSV에서 뜻이 바뀔 수 있어 옮기지 않고 사람에게 알린다.
_EMAIL = re.compile(r"[^\s,\\\"@]+@[^\s,\\\"@]+")
# Postgres uuid 열에 들어가는 모양. AWS는 sub가 UUID 표준을 따른다고 보장하지 않으므로 버전은 보지 않는다.
_UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_POOL_ID = re.compile(r"([a-z]{2}(?:-[a-z]+)+-\d)_[0-9a-zA-Z]+")

_PASSWORD_ALPHABET = string.ascii_letters + string.digits
_PASSWORD_LENGTH = 16
_RUNNING_JOBS = {"Pending", "InProgress", "Stopping"}


class ImportAccountsError(Exception):
    """메시지에는 개수·상태·오류 코드만 넣는다."""


# ---------------------------------------------------------------------------
# 덤프 읽기
# ---------------------------------------------------------------------------

_COPY = re.compile(r'COPY "?(\w+)"?\."?(\w+)"? \((.+)\) FROM stdin;')
_ESCAPE = re.compile(rb"\\([0-7]{1,3}|x[0-9a-fA-F]{1,2}|.)", re.DOTALL)
_ESCAPES = {b"b": b"\b", b"f": b"\f", b"n": b"\n", b"r": b"\r", b"t": b"\t", b"v": b"\v"}


def _unescape(match: re.Match[bytes]) -> bytes:
    token = match[1]
    if token[:1] in b"01234567":
        return bytes([int(token, 8) & 0xFF])
    if token.startswith(b"x") and len(token) > 1:
        return bytes([int(token[1:], 16)])
    return _ESCAPES.get(token, token)


def read_tables(dump: Path, wanted: dict[str, tuple[str, ...]]) -> dict[str, list[dict[str, str | None]]]:
    """COPY 형식 덤프에서 필요한 표의 필요한 열만 읽는다. SQL은 실행하지 않는다."""
    found: dict[str, list[dict[str, str | None]]] = {}
    inside = False
    table = ""
    columns: list[str] = []
    with open(dump, "rb") as source:
        for raw in source:
            line = raw.rstrip(b"\r\n")
            if not inside:
                if line.startswith(b"COPY "):
                    inside = True
                    match = _COPY.fullmatch(line.decode("utf-8"))
                    table = f"{match[1]}.{match[2]}" if match else ""
                    if match and table in wanted:
                        if table in found:
                            raise ImportAccountsError(f"덤프에 {table}이 두 번 있다")
                        columns = [name.strip().strip('"') for name in match[3].split(",")]
                        if not set(wanted[table]) <= set(columns):
                            raise ImportAccountsError(f"덤프의 {table}에 필요한 열이 없다")
                        found[table] = []
                continue
            if line == b"\\.":
                inside = False
                continue
            if table not in wanted:
                continue
            fields = line.split(b"\t")
            if len(fields) != len(columns):
                raise ImportAccountsError(f"덤프의 {table} 행의 열 수가 다르다")
            row = dict(zip(columns, fields, strict=True))
            found[table].append({
                name: None if row[name] == b"\\N" else _ESCAPE.sub(_unescape, row[name]).decode("utf-8")
                for name in wanted[table]
            })
    if inside:
        raise ImportAccountsError("덤프가 중간에 끊겼다")
    for name in wanted:
        if name not in found:
            raise ImportAccountsError(f"덤프에 {name}이 없다")
    return found


_WANTED = {
    "auth.users": ("id", "email", "encrypted_password", "email_confirmed_at", "banned_until", "deleted_at"),
    "public.profiles": ("user_id", "is_active"),
}


# ---------------------------------------------------------------------------
# 계정 분류
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Account:
    """옮길 계정. 해시는 담지 않는다(accounts.json에 그대로 쓴다)."""

    id: str
    email: str
    has_hash: bool


@dataclass(frozen=True)
class Plan:
    accounts: list[Account]
    hashes: dict[str, str]
    inactive: int
    without_profile: list[str]
    blocked: dict[str, list[str]]  # 까닭 -> 옛 ID. 사람이 원본을 고치고 다시 내보낸다

    @property
    def blocked_count(self) -> int:
        return sum(len(ids) for ids in self.blocked.values())


def _is_banned(value: str | None, now: datetime) -> bool:
    if value is None:
        return False
    try:
        until = datetime.fromisoformat(value)
        return (until if until.tzinfo else until.replace(tzinfo=UTC)) > now
    except ValueError:  # infinity
        return True


def plan_accounts(users: list[dict], profiles: list[dict], now: datetime) -> Plan:
    active = {row["user_id"]: row["is_active"] == "t" for row in profiles}
    if active.keys() - {user["id"] for user in users}:
        # 외부 키가 있어 같은 시점의 덤프라면 생기지 않는다.
        raise ImportAccountsError("Auth 계정이 없는 profiles 행이 있다. 덤프를 다시 만든다")
    emails = Counter((user["email"] or "").lower() for user in users if user["id"] in active)
    accounts, hashes, without_profile = [], {}, []
    blocked: dict[str, list[str]] = {}
    for user in users:
        old_id, email, password_hash = user["id"], user["email"] or "", user["encrypted_password"] or ""
        if not _UUID.fullmatch(old_id):
            raise ImportAccountsError("덤프의 계정 ID가 UUID가 아니다")
        if old_id not in active:
            without_profile.append(old_id)
            continue
        # Supabase에서는 로그인할 수 없는데 Cognito로 옮기면 로그인되는 계정을 조용히 옮기지 않는다.
        reason = (
            "삭제 표시" if user["deleted_at"]
            else "쓸 수 없는 이메일" if not _EMAIL.fullmatch(email)
            else "이메일 중복" if emails[email.lower()] > 1
            else "이메일 미확인" if not user["email_confirmed_at"]
            else "로그인 차단" if _is_banned(user["banned_until"], now)
            else None
        )
        if reason:
            blocked.setdefault(reason, []).append(old_id)
            continue
        usable = bool(_BCRYPT.fullmatch(password_hash))
        accounts.append(Account(old_id, email, usable))
        if usable:
            hashes[old_id] = password_hash
    inactive = sum(not active[account.id] for account in accounts)
    return Plan(accounts, hashes, inactive, without_profile, blocked)


# ---------------------------------------------------------------------------
# 결과 파일
# ---------------------------------------------------------------------------


class Files:
    def __init__(self, env: str):
        self.folder = OUTPUT / env
        self.csv = self.folder / "import.csv"
        self.retry_csv = self.folder / "import-retry.csv"
        self.accounts = self.folder / "accounts.json"
        self.passwords = self.folder / "initial-passwords.csv"
        self.mapping = self.folder / "mapping.csv"
        self.mapping_env = self.folder / "mapping-env.txt"

    def write(self, path: Path, lines: list[str]) -> None:
        """다 쓴 뒤에 바꿔 넣는다. BOM 없는 UTF-8이다.

        중간에 죽으면 해시나 비밀번호가 든 .tmp가 남을 수 있어 절차서에서 함께 지운다.
        0o600은 Windows에서 읽기를 막지 못한다. 그때는 폴더 권한이 보호한다(절차서 1번).
        """
        self.folder.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + ".tmp")
        temporary.unlink(missing_ok=True)
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with open(descriptor, "w", encoding="utf-8", newline="\n") as target:
            target.writelines(f"{line}\n" for line in lines)
        os.replace(temporary, path)

    def read_accounts(self) -> tuple[list[Account], int]:
        """옮길 계정과, 내보낼 때 사람이 확인할 것으로 남긴 계정 수."""
        if not self.accounts.exists():
            raise ImportAccountsError("accounts.json이 없다. export를 먼저 실행한다")
        data = json.loads(self.accounts.read_text(encoding="utf-8"))
        return [Account(**item) for item in data["accounts"]], sum(len(ids) for ids in data["blocked"].values())

    def read_rows(self, path: Path) -> list[list[str]]:
        # 이 도구가 쓴 CSV의 값에는 쉼표와 따옴표가 없다.
        return [line.split(",") for line in path.read_text(encoding="utf-8").splitlines()]


def import_lines(header: list[str], accounts: list[Account], hashes: dict[str, str]) -> list[str]:
    """풀이 알려 준 머리글 그대로 쓴다. 쓰지 않는 열은 비운다."""
    lines = [",".join(header)]
    for account in accounts:
        values = {
            "cognito:username": account.id,
            "email": account.email,
            "email_verified": "TRUE",
            "password_hash": hashes[account.id],
        }
        lines.append(",".join(values.get(name, "") for name in header))
    return lines


# ---------------------------------------------------------------------------
# Cognito
# ---------------------------------------------------------------------------


def _code(error: ClientError | BotoCoreError) -> str:
    """오류 원문에는 계정·풀·사용자가 들어 있을 수 있어 코드만 쓴다."""
    if isinstance(error, ClientError):
        return str(error.response.get("Error", {}).get("Code", "-"))
    return type(error).__name__


def _may_have_applied(error: ClientError) -> bool:
    """5xx는 적용됐는지 알 수 없다. 다시 보낸 요청이 4xx로 끝나도 앞의 요청은 적용됐을 수 있다."""
    metadata = error.response.get("ResponseMetadata", {})
    return metadata.get("HTTPStatusCode", 0) >= 500 or metadata.get("RetryAttempts", 0) > 0


@dataclass(frozen=True)
class CognitoUser:
    username: str
    sub: str
    email: str
    email_verified: bool
    status: str
    enabled: bool


class Pool:
    def __init__(self, client, pool_id: str):
        self._client = client
        self._id = pool_id

    def _call(self, operation: str, **arguments) -> dict:
        try:
            return getattr(self._client, operation)(UserPoolId=self._id, **arguments)
        except (ClientError, BotoCoreError) as error:
            raise ImportAccountsError(f"Cognito {operation} 실패: {_code(error)}") from None

    def describe(self, env: str) -> dict:
        """이름으로 환경을 확인한다. 이름은 infra/app-auth가 <owner>-cs-app-<env>로 정한다."""
        pool = self._call("describe_user_pool")["UserPool"]
        if not pool["Name"].endswith(f"-cs-app-{env}"):
            raise ImportAccountsError(f"{env} 환경의 풀이 아니다. 풀 ID와 --env를 확인한다")
        return pool

    def csv_header(self) -> list[str]:
        return self._call("get_csv_header")["CSVHeader"]

    def users(self) -> list[CognitoUser]:
        found, token = [], {}
        while True:
            page = self._call("list_users", **token)
            for user in page["Users"]:
                attributes = {item["Name"]: item.get("Value", "") for item in user.get("Attributes", [])}
                found.append(CognitoUser(
                    # 풀이 대소문자를 구분하지 않는다. 옛 ID는 소문자다.
                    username=user["Username"].lower(),
                    sub=attributes.get("sub", ""),
                    email=attributes.get("email", ""),
                    email_verified=attributes.get("email_verified", "").lower() == "true",
                    status=user.get("UserStatus", ""),
                    enabled=user.get("Enabled", False),
                ))
            if not page.get("PaginationToken"):
                return found
            token = {"PaginationToken": page["PaginationToken"]}

    def import_is_running(self) -> bool:
        # 최근 작업부터 온다. 계정에서 한 번에 하나만 돌 수 있어 첫 쪽이면 충분하다.
        jobs = self._call("list_user_import_jobs", MaxResults=60).get("UserImportJobs", [])
        return any(job.get("Status") in _RUNNING_JOBS for job in jobs)

    def create(self, account: Account, password: str) -> None:
        """메일을 보내지 않고 만든다. 같은 이메일을 쓰는 다른 계정이 있으면 별칭을 빼앗지 않고 실패한다."""
        self._client.admin_create_user(
            UserPoolId=self._id,
            Username=account.id,
            UserAttributes=[
                {"Name": "email", "Value": account.email},
                {"Name": "email_verified", "Value": "true"},
            ],
            TemporaryPassword=password,
            MessageAction="SUPPRESS",
            ForceAliasCreation=False,
        )

    def set_password(self, account: Account, password: str) -> None:
        self._client.admin_set_user_password(
            UserPoolId=self._id, Username=account.id, Password=password, Permanent=True
        )


def open_pool(pool_id: str) -> Pool:
    region = _POOL_ID.fullmatch(pool_id)[1]
    client = boto3.session.Session().client(
        "cognito-idp", region_name=region, config=Config(retries={"mode": "standard", "total_max_attempts": 3})
    )
    return Pool(client, pool_id)


# ---------------------------------------------------------------------------
# 명령
# ---------------------------------------------------------------------------


def export(pool: Pool, env: str, files: Files, dump: Path) -> int:
    settings = pool.describe(env)
    header = pool.csv_header()
    # 해시가 든 파일을 만들기 전에 확인한다.
    if "email" not in settings.get("AutoVerifiedAttributes", []):
        raise ImportAccountsError(
            "풀의 자동 확인 속성에 email이 없어 가져오기 작업을 시작할 수 없다. infra/README.md '계정 이전'의 시작 조건을 본다"
        )
    if not {"cognito:username", "email", "email_verified", "password_hash"} <= set(header):
        raise ImportAccountsError("풀의 CSV 머리글에 필요한 열이 없다")

    tables = read_tables(dump, _WANTED)
    plan = plan_accounts(tables["auth.users"], tables["public.profiles"], datetime.now(UTC))
    with_hash = [account for account in plan.accounts if account.has_hash]
    files.write(files.csv, import_lines(header, with_hash, plan.hashes))
    files.write(files.accounts, [json.dumps({
        "accounts": [asdict(account) for account in plan.accounts],
        "without_profile": plan.without_profile,
        "blocked": plan.blocked,
    }, ensure_ascii=False, indent=2)])

    print(f"Auth 계정 {len(tables['auth.users'])}개, profiles {len(tables['public.profiles'])}개")
    print(f"  옮길 계정 {len(plan.accounts)}개(비활성 {plan.inactive}개 포함)")
    print(f"    해시째 가져올 계정 {len(with_hash)}개")
    print(f"    해시가 없거나 형식이 달라 새 비밀번호를 줄 계정 {len(plan.accounts) - len(with_hash)}개")
    print(f"  profiles가 없어 옮기지 않는 계정 {len(plan.without_profile)}개")
    for reason, ids in sorted(plan.blocked.items()):
        print(f"  사람이 확인할 계정({reason}) {len(ids)}개")
    if not plan.accounts:
        print("주의: 옮길 계정이 0개다. 덤프를 맞게 골랐는지 확인한다")
    if plan.blocked_count:
        print("내보내기 결과: 확인할 계정이 있다. 원본을 고치고 덤프부터 다시 만든다")
        return EXIT_DIFFERENT
    print("내보내기 결과: 정상")
    return 0


@dataclass(frozen=True)
class Difference:
    """옮길 계정과 풀의 차이. 출력에는 개수만 쓴다."""

    missing: list[str]
    extra: list[str]
    duplicates: int  # 같은 Username, 이메일, sub가 두 번 이상 나온 값의 수
    bad_subs: int
    not_confirmed: int
    disabled: int
    wrong_email: int  # 이메일이 다르거나 확인되지 않아 이메일로 로그인할 수 없다

    @property
    def same(self) -> bool:
        return not any((self.missing, self.extra, self.duplicates, self.bad_subs, self.not_confirmed,
                        self.disabled, self.wrong_email))


def compare(accounts: list[Account], users: list[CognitoUser]) -> Difference:
    expected = {account.id: account.email.lower() for account in accounts}
    ours = [user for user in users if user.username in expected]
    repeated = (
        Counter(user.username for user in users),
        Counter(user.sub for user in users if user.sub),
        Counter(user.email.lower() for user in users if user.email),
    )
    return Difference(
        missing=sorted(expected.keys() - {user.username for user in users}),
        extra=sorted({user.username for user in users} - expected.keys()),
        duplicates=sum(count > 1 for counter in repeated for count in counter.values()),
        bad_subs=sum(not _UUID.fullmatch(user.sub) for user in users),
        not_confirmed=sum(user.status != "CONFIRMED" for user in ours),
        disabled=sum(not user.enabled for user in ours),
        wrong_email=sum(user.email.lower() != expected[user.username] or not user.email_verified for user in ours),
    )


def _stop_on_bad_subs(count: int) -> None:
    if count:
        print(f"전환을 멈춘다: 새 ID(sub)가 UUID 모양이 아닌 계정이 {count}개 있다. DB의 uuid 열에 넣을 수 없다")


def make_mapping(pool: Pool, env: str, files: Files) -> int:
    pool.describe(env)
    accounts, _ = files.read_accounts()
    users = pool.users()
    difference = compare(accounts, users)
    print(f"옮길 계정 {len(accounts)}개, Cognito 계정 {len(users)}개")
    print(f"  빠진 계정 {len(difference.missing)}개, 목록에 없는 계정 {len(difference.extra)}개, "
          f"중복 {difference.duplicates}개")
    _stop_on_bad_subs(difference.bad_subs)
    if difference.missing or difference.duplicates or difference.bad_subs:
        # 일부만 든 대응표로 DB를 바꾸면 빠진 사람의 기록이 끊긴다.
        print("대응표를 쓰지 않았다. 전에 만든 대응표가 있으면 그대로 남아 있다")
        return EXIT_DIFFERENT
    new_ids = {user.username: user.sub.lower() for user in users}
    files.write(files.mapping, ["old_id,new_id", *(f"{item.id},{new_ids[item.id]}" for item in accounts)])
    print(f"대응표 {len(accounts)}줄을 썼다")
    return 0


def verify(pool: Pool, env: str, files: Files, mark: bool = False) -> int:
    if mark:
        # 이번 대조가 불일치나 오류로 끝나면 예전 표지도 남지 않아야 한다.
        files.mapping_env.unlink(missing_ok=True)
    pool.describe(env)
    accounts, blocked = files.read_accounts()
    users = pool.users()
    difference = compare(accounts, users)
    rows = files.read_rows(files.mapping)[1:] if files.mapping.exists() else []
    new_ids = {user.username: user.sub.lower() for user in users}
    mapping_matches = sorted(rows) == sorted([item.id, new_ids.get(item.id, "")] for item in accounts)

    print(f"대조: 옮길 계정 {len(accounts)}개, Cognito 계정 {len(users)}개, 대응표 {len(rows)}줄")
    print(f"  빠진 계정 {len(difference.missing)}개, 목록에 없는 계정 {len(difference.extra)}개, "
          f"중복 {difference.duplicates}개")
    print(f"  비밀번호로 로그인할 수 없는 상태 {difference.not_confirmed}개, 사용 중지 {difference.disabled}개, "
          f"이메일이 다르거나 미확인 {difference.wrong_email}개")
    print(f"  내보낼 때 사람이 확인할 것으로 남긴 계정 {blocked}개")
    print(f"  대응표: {'현재 계정과 같음' if mapping_matches else '현재 계정과 다름'}")
    _stop_on_bad_subs(difference.bad_subs)
    if not accounts:
        print("주의: 옮길 계정이 0개다. 덤프를 맞게 골랐는지 확인한다")
    same = difference.same and mapping_matches and not blocked and bool(accounts)
    print("대조 결과: 일치" if same else "대조 결과: 불일치")
    if same and mark:
        # 해시를 함께 적어 다른 환경의 대응표나 나중에 고친 대응표에는 맞지 않게 한다.
        files.write(files.mapping_env, [f"{env} {hashlib.sha256(files.mapping.read_bytes()).hexdigest()}"])
        print("대응표의 환경 표지를 썼다")
    return 0 if same else EXIT_DIFFERENT


def new_password() -> str:
    return "".join(secrets.choice(_PASSWORD_ALPHABET) for _ in range(_PASSWORD_LENGTH))


def issue_passwords(pool: Pool, files: Files, accounts: list[Account], existing: set[str]) -> Counter[str]:
    """계정마다 새 초기 비밀번호를 준다. 실패는 오류 코드별로 세고 다음 계정으로 넘어간다."""
    rows = files.read_rows(files.passwords)[1:] if files.passwords.exists() else []
    issued = {row[0]: row for row in rows}

    def save() -> None:
        files.write(files.passwords, ["old_id,email,initial_password", *(",".join(row) for row in issued.values())])

    failures: Counter[str] = Counter()
    for account in accounts:
        password = new_password()
        # 부르기 전에 남긴다. 응답을 받지 못했는데 Cognito에는 적용됐을 수 있다.
        issued[account.id] = [account.id, account.email, password]
        save()
        try:
            if account.id not in existing:
                pool.create(account, password)
            pool.set_password(account, password)
        except ClientError as error:
            failures[_code(error)] += 1
            # 적용됐다면 계정이 CONFIRMED라 다음 retry가 건너뛴다. 지우면 비밀번호를 아는 사람이 없다.
            # 적용되지 않았다면 다음 retry가 새 비밀번호로 이 줄을 덮어쓴다.
            if not _may_have_applied(error):
                del issued[account.id]
                save()
        except BotoCoreError as error:
            raise ImportAccountsError(f"새 비밀번호 발급 중단: {_code(error)}. 같은 명령을 다시 실행한다") from None
    return failures


def retry(pool: Pool, env: str, files: Files, new_passwords: bool, apply: bool) -> int:
    pool.describe(env)
    accounts, _ = files.read_accounts()
    if pool.import_is_running():
        raise ImportAccountsError("가져오기 작업이 아직 돌고 있다. 끝난 뒤 다시 실행한다")
    status = {user.username: user.status for user in pool.users()}
    missing = [account for account in accounts if account.id not in status]
    # 만들었지만 비밀번호를 확정하지 못한 계정. 이대로는 로그인할 수 없다.
    unfinished = [account for account in accounts if status.get(account.id, "CONFIRMED") != "CONFIRMED"]
    again = [account for account in missing if account.has_hash and not new_passwords]
    issue = [account for account in missing if account not in again] + unfinished

    print(f"옮길 계정 {len(accounts)}개 중 이미 된 계정 {len(accounts) - len(missing) - len(unfinished)}개는 건너뛴다")
    print(f"  해시째 다시 가져올 계정 {len(again)}개")
    print(f"  새 초기 비밀번호를 줄 계정 {len(issue)}개(만들다 만 계정 {len(unfinished)}개 포함)")
    if not apply:
        print("미리 보기: 아무것도 쓰지 않았다. 실행하려면 --apply를 붙인다")
        return 0

    if again:
        if not files.csv.exists():
            raise ImportAccountsError("import.csv가 없다. export부터 다시 실행한다")
        header, *rows = files.read_rows(files.csv)
        column = header.index("cognito:username")
        ids = {account.id for account in again}
        chosen = [row for row in rows if row[column] in ids]
        if len(chosen) != len(again):
            raise ImportAccountsError("import.csv와 accounts.json이 맞지 않는다. export부터 다시 실행한다")
        files.write(files.retry_csv, [",".join(row) for row in (header, *chosen)])
        print(f"다시 가져올 CSV에 {len(chosen)}개를 썼다. 이 파일로 가져오기 작업을 새로 만든다")
    else:
        files.retry_csv.unlink(missing_ok=True)

    failures = issue_passwords(pool, files, issue, set(status)) if issue else Counter()
    print(f"새 초기 비밀번호를 준 계정 {len(issue) - failures.total()}개, 실패 {failures.total()}개")
    for code, count in sorted(failures.items()):
        print(f"  {code} {count}개")
    return EXIT_DIFFERENT if again or failures else 0


class _Parser(argparse.ArgumentParser):
    """argparse의 오류에는 입력값이 그대로 들어 있어 사용법만 보여 준다. 하위 명령에도 이 클래스가 쓰인다."""

    def error(self, message: str):
        self.print_usage(sys.stderr)
        self.exit(2, "명령이나 인수가 맞지 않는다. --help로 사용법을 확인한다\n")


def _parser() -> argparse.ArgumentParser:
    parser = _Parser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    exporting = commands.add_parser("export", help="덤프로 가져오기 CSV를 만든다")
    exporting.add_argument("--dump", required=True, type=Path, help="COPY 형식 data.sql(auth, public)")
    mapping = commands.add_parser("map", help="옛 ID → 새 ID 대응표를 만든다")
    checking = commands.add_parser("verify", help="옮길 계정, 풀, 대응표를 대조한다. --mark가 없으면 쓰지 않는다")
    checking.add_argument("--mark", action="store_true", help="일치하면 대응표의 환경 표지(mapping-env.txt)를 쓴다")
    retrying = commands.add_parser("retry", help="아직 없는 계정만 다시 처리한다. 기본은 미리 보기다")
    retrying.add_argument("--new-passwords", action="store_true",
                          help="해시가 있는 계정도 다시 가져오지 않고 새 초기 비밀번호를 준다")
    retrying.add_argument("--apply", action="store_true", help="실제로 처리한다")
    for command in (exporting, mapping, checking, retrying):
        command.add_argument("--env", required=True, choices=["stg", "prd"])
        command.add_argument("--pool-id", required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    if not _POOL_ID.fullmatch(args.pool_id):
        print("풀 ID의 모양이 맞지 않는다", file=sys.stderr)
        return 2
    files = Files(args.env)
    try:
        pool = open_pool(args.pool_id)
        print(f"환경 {args.env}")
        if args.command == "export":
            return export(pool, args.env, files, args.dump)
        if args.command == "map":
            return make_mapping(pool, args.env, files)
        if args.command == "verify":
            return verify(pool, args.env, files, args.mark)
        return retry(pool, args.env, files, args.new_passwords, args.apply)
    except ImportAccountsError as error:
        # 이 예외의 메시지에는 개수와 오류 코드만 들어 있다.
        print(f"실행 실패: {error}", file=sys.stderr)
        return 1
    except Exception as error:  # noqa: BLE001 — traceback이나 원문에 이메일·해시가 들어갈 수 있다
        print(f"실행 실패: {type(error).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

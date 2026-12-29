"""계정 이전 도구 (MEG-361). Supabase와 AWS를 부르지 않는다. 계정은 모두 합성 데이터다.

스크립트의 main을 그대로 부르고, boto3가 보내기 직전의 요청에 메모리 속 가짜 풀이 답한다.
가짜 풀은 AWS 문서에 적힌 동작만 흉내 낸다. 실제 Cognito가 CSV를 받아들이는지는 여기서 확인하지 않는다.
"""

import hashlib
import json
import subprocess
import uuid
from pathlib import Path

import boto3
import pytest
from botocore.awsrequest import AWSResponse
from botocore.exceptions import EndpointConnectionError

from scripts import import_accounts
from test_bedrock import RawBody

POOL_ID = "ap-northeast-2_FakePool1"
# AWS 문서의 예시와 같은 열. 순서는 풀이 정하므로 일부러 섞었다.
HEADER = [
    "name", "given_name", "family_name", "middle_name", "nickname", "preferred_username", "profile", "picture",
    "website", "email", "email_verified", "gender", "birthdate", "zoneinfo", "locale", "phone_number",
    "phone_number_verified", "address", "updated_at", "cognito:mfa_enabled", "cognito:username", "password_hash",
]
USER_COLUMNS = ("instance_id", "id", "email", "encrypted_password", "email_confirmed_at", "banned_until", "deleted_at")
CONFIRMED_AT = "2026-10-29 03:00:00+00"


def old_id(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def fake_hash(n: int, prefix: str = "$2a$10$") -> str:
    return prefix + f"{n}".rjust(53, "x")


def user(n: int, **changes) -> dict:
    row = {
        "instance_id": old_id(0), "id": old_id(n), "email": f"fake{n}@example.test", "encrypted_password": fake_hash(n),
        "email_confirmed_at": CONFIRMED_AT, "banned_until": None, "deleted_at": None,
    }
    return {**row, **changes}


def write_dump(path: Path, users: list[dict], profiles: list[tuple[str, bool]]) -> None:
    def line(values):
        return "\t".join("\\N" if value is None else value.replace("\\", "\\\\") for value in values) + "\n"

    path.write_text(
        "SET session_replication_role = replica;\n"
        # 읽지 않는 표의 내용은 무시한다.
        'COPY "public"."notes" ("id", "body") FROM stdin;\n1\tCOPY auth.users (id) FROM stdin;\n\\.\n'
        f'COPY "auth"."users" ({", ".join(f"{chr(34)}{name}{chr(34)}" for name in USER_COLUMNS)}) FROM stdin;\n'
        + "".join(line(row[name] for name in USER_COLUMNS) for row in users)
        + '\\.\nCOPY "public"."profiles" ("user_id", "role", "is_active", "display_name") FROM stdin;\n'
        + "".join(line((user_id, "member", "t" if active else "f", None)) for user_id, active in profiles)
        + "\\.\n",
        encoding="utf-8",
        newline="\n",
    )


class FakeCognito:
    def __init__(self):
        self.name = "fake-owner-cs-app-stg"
        self.auto_verified = ["email"]
        self.header = list(HEADER)
        self.users: dict[str, dict] = {}
        self.jobs: list[dict] = []
        self.calls: list[str] = []
        self.fail: dict[tuple[str, str], str] = {}  # (동작, Username) -> 오류 코드. 한 번만 실패한다
        self.drop: set[tuple[str, str]] = set()  # 적용한 뒤 응답을 잃는다
        self.fail_after: dict[tuple[str, str], list[tuple[int, str]]] = {}  # 적용한 뒤 차례로 이 오류를 답한다
        self.passwords: dict[str, str] = {}

    def add(self, username, email, status="CONFIRMED", verified="true", sub=None):
        self.users[username] = {
            "Username": username, "UserStatus": status, "Enabled": True,
            "Attributes": [
                {"Name": "sub", "Value": sub or str(uuid.uuid4())},
                {"Name": "email", "Value": email},
                {"Name": "email_verified", "Value": verified},
            ],
        }

    def run_import(self, path: Path, failing=()) -> dict[str, int]:
        """AWS 문서의 가져오기 규칙: 있는 사용자는 건너뛰고, 실패한 줄은 만들지 않고 넘어간다."""
        data = path.read_bytes()
        assert not data.startswith(b"\xef\xbb\xbf") and b"\r" not in data and b'"' not in data
        header, *rows = [line.split(",") for line in data.decode("utf-8").splitlines()]
        assert header == self.header
        result = {"imported": 0, "skipped": 0, "failed": 0}
        for values in rows:
            assert len(values) == len(header)
            row = dict(zip(header, values, strict=True))
            assert row["email_verified"] == "TRUE" and row["password_hash"]
            if row["cognito:username"] in self.users:
                result["skipped"] += 1
            elif row["cognito:username"] in failing:
                result["failed"] += 1
            else:
                self.add(row["cognito:username"], row["email"])
                result["imported"] += 1
        return result

    def send(self, request):
        operation = request.headers["X-Amz-Target"].decode().rpartition(".")[2]
        body = json.loads(request.body)
        assert body.pop("UserPoolId") == POOL_ID
        self.calls.append(operation)
        key = (operation, body.get("Username", ""))
        code = self.fail.pop(key, None)
        status, answer = (400, code) if code else getattr(self, operation)(**body)
        if self.fail_after.get(key):
            status, answer = self.fail_after[key].pop(0)
        if key in self.drop:
            self.drop.remove(key)
            raise EndpointConnectionError(endpoint_url="https://hidden.example.test")
        if status != 200:
            answer = {"__type": answer, "message": f"secret message {body}"}
        data = json.dumps(answer).encode()
        headers = {"Content-Type": "application/x-amz-json-1.1", "Content-Length": str(len(data))}
        return AWSResponse(request.url, status, headers, RawBody(data))

    def DescribeUserPool(self):
        return 200, {"UserPool": {"Name": self.name, "AutoVerifiedAttributes": self.auto_verified}}

    def GetCSVHeader(self):
        return 200, {"CSVHeader": self.header}

    def ListUserImportJobs(self, MaxResults):
        return 200, {"UserImportJobs": self.jobs}

    def ListUsers(self, PaginationToken="0"):
        """두 명씩 나눠 준다."""
        start, everyone = int(PaginationToken), list(self.users.values())
        more = {"PaginationToken": str(start + 2)} if start + 2 < len(everyone) else {}
        return 200, {"Users": everyone[start : start + 2], **more}

    def AdminCreateUser(self, Username, UserAttributes, TemporaryPassword, MessageAction, ForceAliasCreation):
        assert MessageAction == "SUPPRESS", "초대 메일을 보내지 않는다"
        assert ForceAliasCreation is False, "다른 계정의 이메일을 빼앗지 않는다"
        attributes = {item["Name"]: item["Value"] for item in UserAttributes}
        if Username in self.users:
            return 400, "UsernameExistsException"
        self.add(Username, attributes["email"], "FORCE_CHANGE_PASSWORD", attributes["email_verified"])
        return 200, {"User": self.users[Username]}

    def AdminSetUserPassword(self, Username, Password, Permanent):
        assert Permanent is True
        self.users[Username]["UserStatus"] = "CONFIRMED"
        self.passwords[Username] = Password
        return 200, {}


# 클라이언트 하나를 만드는 데 1초쯤 걸려 시험끼리 나눠 쓴다. 요청은 지금 시험의 가짜 풀로 보낸다.
_clients: dict[str, object] = {}
_current: dict[str, FakeCognito] = {}


class World:
    def __init__(self, monkeypatch, tmp_path, capsys):
        self.cognito = _current["pool"] = FakeCognito()
        self.dump, self.capsys = tmp_path / "data.sql", capsys
        self.output = ""
        monkeypatch.setattr(import_accounts, "OUTPUT", tmp_path / "out")
        self.files = import_accounts.Files("stg")
        monkeypatch.setenv("AWS_ACCESS_KEY_ID", "hidden-key-id")
        monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "hidden-aws-secret")
        monkeypatch.delenv("AWS_PROFILE", raising=False)
        monkeypatch.setattr("time.sleep", lambda _: None)  # botocore 재시도 간격
        make_client = boto3.session.Session.client

        def client(session, service, **kwargs):
            assert service == "cognito-idp" and kwargs["region_name"] == "ap-northeast-2"
            if service not in _clients:
                made = make_client(session, service, **kwargs)
                made.meta.events.register("before-send.cognito-idp", lambda request, **_: _current["pool"].send(request))
                _clients[service] = made
            return _clients[service]

        monkeypatch.setattr(boto3.session.Session, "client", client)

    def source(self, *users, profiles=None):
        self.accounts = users
        write_dump(self.dump, list(users), profiles or [(row["id"], True) for row in users])

    def run(self, command, *options, env="stg") -> int:
        extra = ["--dump", str(self.dump)] if command == "export" else []
        code = import_accounts.main([command, "--env", env, "--pool-id", POOL_ID, *extra, *options])
        captured = self.capsys.readouterr()
        self.output = captured.out + captured.err
        # AC-1: 어떤 결과에서도 이메일·해시·비밀번호·ID·오류 원문이 출력에 없다.
        subs = [item["Value"] for row in self.cognito.users.values() for item in row["Attributes"]
                if item["Name"] == "sub"]
        for secret in ("example.test", "00000000-", "$2", "xxxx", "FakePool", "fake", "hidden", "secret", "Traceback",
                       *subs, *self.cognito.passwords.values()):
            assert secret not in self.output
        return code

    def written(self) -> set[str]:
        return {path.name for path in self.files.folder.glob("*")}

    def issued(self) -> dict[str, str]:
        rows = self.files.read_rows(self.files.passwords)[1:] if self.files.passwords.exists() else []
        return {row[0]: row[2] for row in rows}


@pytest.fixture
def world(monkeypatch, tmp_path, capsys):
    return World(monkeypatch, tmp_path, capsys)


# --- AC-2: 결과 파일의 위치 ---


def test_every_result_file_is_ignored_by_git():
    root = Path(__file__).resolve().parents[2]
    for env in ("stg", "prd"):
        files = import_accounts.Files(env)
        paths = [files.csv, files.retry_csv, files.accounts, files.passwords, files.mapping,
                 files.folder / "source.sql", files.folder / "import.csv.tmp"]
        listed = subprocess.run(
            ["git", "check-ignore", "--stdin"], cwd=root, text=True, capture_output=True, encoding="utf-8",
            input="\n".join(path.relative_to(root).as_posix() for path in paths),
        )
        assert len(listed.stdout.splitlines()) == len(paths)


def test_all_commands_write_only_to_the_output_folder(world, tmp_path):
    world.source(user(1), user(2, encrypted_password=None))
    world.run("export")
    world.cognito.run_import(world.files.csv, failing=[old_id(1)])
    world.run("retry", "--apply")
    world.cognito.run_import(world.files.retry_csv)
    world.run("map")
    world.run("verify")
    assert {path.name for path in tmp_path.iterdir()} == {"data.sql", "out"}
    assert [path.name for path in (tmp_path / "out").iterdir()] == ["stg"]
    assert world.written() == {
        "import.csv", "import-retry.csv", "accounts.json", "initial-passwords.csv", "mapping.csv"
    }


# --- 전체 흐름, AC-3·AC-4 ---


def test_a_clean_move_maps_every_account(world):
    world.source(user(1), user(2), user(3), profiles=[(old_id(1), True), (old_id(2), False), (old_id(3), True)])
    assert world.run("export") == 0
    assert "옮길 계정 3개(비활성 1개 포함)" in world.output
    assert world.cognito.run_import(world.files.csv) == {"imported": 3, "skipped": 0, "failed": 0}
    assert world.run("map") == 0
    assert world.run("verify") == 0
    header, *rows = world.files.read_rows(world.files.mapping)
    assert header == ["old_id", "new_id"]
    assert {old for old, _ in rows} == {old_id(1), old_id(2), old_id(3)}
    for old, new in rows:
        assert {"Name": "sub", "Value": new} in world.cognito.users[old]["Attributes"]


def test_the_csv_keeps_the_hash_and_the_old_id(world):
    world.source(user(1))
    world.run("export")
    header, row = world.files.read_rows(world.files.csv)
    filled = {name: value for name, value in zip(header, row, strict=True) if value}
    assert filled == {
        "cognito:username": old_id(1), "email": "fake1@example.test", "email_verified": "TRUE",
        "password_hash": fake_hash(1),
    }
    # 대조에 쓰는 목록은 CSV를 지운 뒤에도 남으므로 해시가 없어야 한다.
    assert "$2" not in world.files.accounts.read_text(encoding="utf-8")


def test_running_everything_twice_creates_nothing_new(world):
    world.source(user(1), user(2, encrypted_password=""))

    def everything():
        world.run("export")
        world.cognito.run_import(world.files.csv)
        assert world.run("retry", "--apply") == 0
        assert world.run("map") == 0
        assert world.run("verify") == 0
        return json.dumps(world.cognito.users), world.issued(), world.files.mapping.read_bytes()

    assert everything() == everything()
    assert world.cognito.calls.count("AdminCreateUser") == 1
    assert world.cognito.calls.count("AdminSetUserPassword") == 1


def test_a_partly_failed_import_is_finished_with_only_the_failed_accounts(world):
    world.source(*(user(n) for n in range(1, 6)))
    world.run("export")
    world.cognito.run_import(world.files.csv, failing=[old_id(2), old_id(4)])
    assert world.run("map") == import_accounts.EXIT_DIFFERENT
    assert not world.files.mapping.exists()
    assert world.run("verify") == import_accounts.EXIT_DIFFERENT
    assert "빠진 계정 2개" in world.output

    assert world.run("retry", "--apply") == import_accounts.EXIT_DIFFERENT
    assert "이미 된 계정 3개는 건너뛴다" in world.output
    assert world.cognito.run_import(world.files.retry_csv) == {"imported": 2, "skipped": 0, "failed": 0}
    assert "AdminCreateUser" not in world.cognito.calls
    assert (world.run("retry", "--apply"), world.run("map"), world.run("verify")) == (0, 0, 0)
    assert "import-retry.csv" not in world.written()


def test_accounts_that_keep_failing_can_get_a_new_password(world):
    world.source(user(1), user(2))
    world.run("export")
    world.cognito.run_import(world.files.csv, failing=[old_id(2)])
    assert world.run("retry", "--new-passwords", "--apply") == 0
    assert list(world.cognito.passwords) == [old_id(2)]
    assert world.issued() == world.cognito.passwords


@pytest.mark.parametrize("password_hash", [
    None, "", fake_hash(1, "$2a$13$"), fake_hash(1, "$2a$03$"), "$argon2id$v=19$fake", fake_hash(1) + "x", "x" * 60,
])
def test_an_unusable_hash_gets_a_new_password_instead(world, password_hash):
    world.source(user(1, encrypted_password=password_hash), user(2, encrypted_password=fake_hash(2, "$2b$12$")))
    assert world.run("export") == 0
    assert "새 비밀번호를 줄 계정 1개" in world.output
    assert world.cognito.run_import(world.files.csv)["imported"] == 1
    assert world.run("retry", "--apply") == 0
    password = world.issued()[old_id(1)]
    assert world.cognito.passwords == {old_id(1): password}
    assert len(password) == 16 and password.isalnum()
    assert (world.run("map"), world.run("verify")) == (0, 0)


def test_retry_without_apply_changes_nothing(world):
    world.source(user(1), user(2, encrypted_password=None))
    world.run("export")
    before = world.written()
    assert world.run("retry") == 0
    assert "다시 가져올 계정 1개" in world.output and "줄 계정 1개" in world.output
    assert world.written() == before and world.cognito.users == {}


def test_one_failed_account_does_not_stop_the_others(world):
    world.source(*(user(n, encrypted_password=None) for n in (1, 2, 3)))
    world.run("export")
    world.cognito.fail = {
        ("AdminCreateUser", old_id(1)): "AliasExistsException",
        ("AdminSetUserPassword", old_id(2)): "InvalidPasswordException",
    }
    assert world.run("retry", "--apply") == import_accounts.EXIT_DIFFERENT
    assert "AliasExistsException 1개" in world.output and "InvalidPasswordException 1개" in world.output
    # 쓸 수 없는 비밀번호는 전달용 목록에 남기지 않는다.
    assert list(world.issued()) == [old_id(3)]
    kept = world.issued()[old_id(3)]
    assert world.run("retry", "--apply") == 0
    assert "만들다 만 계정 1개" in world.output
    assert world.issued() == world.cognito.passwords and world.issued()[old_id(3)] == kept
    assert (world.run("map"), world.run("verify")) == (0, 0)


def test_a_lost_response_keeps_the_password_that_may_be_in_use(world, monkeypatch):
    # 적용은 됐지만 응답을 잃은 경우. 재시도까지 모두 잃게 set_password를 직접 막는다.
    world.source(user(1, encrypted_password=None), user(2, encrypted_password=None))
    world.run("export")
    original = import_accounts.Pool.set_password

    def lost(pool, account, password):
        original(pool, account, password)
        raise EndpointConnectionError(endpoint_url="https://hidden.example.test")

    monkeypatch.setattr(import_accounts.Pool, "set_password", lost)
    assert world.run("retry", "--apply") == 1
    monkeypatch.setattr(import_accounts.Pool, "set_password", original)
    assert world.run("retry", "--apply") == 0
    assert world.issued() == world.cognito.passwords and len(world.issued()) == 2


@pytest.mark.parametrize("answers", [
    [(500, "InternalErrorException")] * 3,
    [(500, "InternalErrorException")] + [(400, "TooManyRequestsException")] * 2,
])
def test_a_server_error_keeps_the_password_that_may_be_in_use(world, answers):
    world.source(user(1, encrypted_password=None), user(2, encrypted_password=None))
    world.run("export")
    code = answers[-1][1]
    world.cognito.fail_after = {("AdminSetUserPassword", old_id(1)): list(answers)}
    assert world.run("retry", "--apply") == import_accounts.EXIT_DIFFERENT
    assert f"{code} 1개" in world.output
    assert world.cognito.fail_after == {("AdminSetUserPassword", old_id(1)): []}
    # 다음 실행은 적용된 계정을 건너뛰므로 목록의 비밀번호가 실제 비밀번호여야 한다.
    assert world.run("retry", "--apply") == 0
    assert "이미 된 계정 2개는 건너뛴다" in world.output
    assert world.issued() == world.cognito.passwords and len(world.issued()) == 2


def test_a_server_error_before_anything_was_applied_is_finished_on_the_next_run(world):
    world.source(user(1, encrypted_password=None))
    world.run("export")
    world.cognito.AdminCreateUser = lambda **_: (500, "InternalErrorException")
    assert world.run("retry", "--apply") == import_accounts.EXIT_DIFFERENT
    assert world.cognito.users == {}
    del world.cognito.AdminCreateUser
    assert world.run("retry", "--apply") == 0
    assert world.issued() == world.cognito.passwords and len(world.issued()) == 1


def test_a_lost_create_response_is_finished_on_the_next_run(world):
    # botocore가 다시 보내면 "이미 있다"가 온다. 다음 실행이 비밀번호를 정한다.
    world.source(user(1, encrypted_password=None))
    world.run("export")
    world.cognito.drop = {("AdminCreateUser", old_id(1))}
    assert world.run("retry", "--apply") == import_accounts.EXIT_DIFFERENT
    assert world.run("retry", "--apply") == 0
    assert world.issued() == world.cognito.passwords


@pytest.mark.parametrize("status", ["Pending", "InProgress", "Stopping"])
def test_retry_waits_for_a_running_import(world, status):
    world.source(user(1, encrypted_password=None))
    world.run("export")
    world.cognito.jobs = [{"Status": status}, {"Status": "Succeeded"}]
    assert world.run("retry", "--apply") == 1
    assert world.cognito.users == {}


# --- 옮기지 않는 계정 ---


def test_accounts_without_a_profile_are_listed_and_not_moved(world):
    world.source(user(1), user(2), profiles=[(old_id(1), True)])
    assert world.run("export") == 0
    assert "profiles가 없어 옮기지 않는 계정 1개" in world.output
    assert json.loads(world.files.accounts.read_text(encoding="utf-8"))["without_profile"] == [old_id(2)]
    assert world.cognito.run_import(world.files.csv)["imported"] == 1
    assert (world.run("map"), world.run("verify")) == (0, 0)


@pytest.mark.parametrize(("change", "reason"), [
    ({"email": None}, "쓸 수 없는 이메일"),
    ({"email": "fake,comma@example.test"}, "쓸 수 없는 이메일"),
    ({"email": "FAKE1@example.test"}, "이메일 중복"),
    ({"email_confirmed_at": None}, "이메일 미확인"),
    ({"banned_until": "2999-01-01 00:00:00+00"}, "로그인 차단"),
    ({"banned_until": "infinity"}, "로그인 차단"),
    ({"deleted_at": CONFIRMED_AT}, "삭제 표시"),
])
def test_accounts_a_person_must_check_are_not_moved_silently(world, change, reason):
    world.source(user(1), user(2, **change))
    assert world.run("export") == import_accounts.EXIT_DIFFERENT
    assert f"사람이 확인할 계정({reason})" in world.output
    assert old_id(2) not in world.files.csv.read_text(encoding="utf-8")
    world.cognito.run_import(world.files.csv)
    world.run("map")
    assert world.run("verify") == import_accounts.EXIT_DIFFERENT


def test_an_expired_ban_does_not_block(world):
    world.source(user(1, banned_until="2026-01-01 00:00:00+00"))
    assert world.run("export") == 0


# --- 대응표와 대조 ---


@pytest.mark.parametrize("sub", ["not-a-uuid", "0" * 32, old_id(9) + "0"])
def test_a_sub_that_is_not_a_uuid_stops_the_move(world, sub):
    world.source(user(1), user(2))
    world.run("export")
    world.cognito.run_import(world.files.csv)
    world.cognito.add(old_id(2), "fake2@example.test", sub=sub)
    assert world.run("map") == import_accounts.EXIT_DIFFERENT
    assert "전환을 멈춘다" in world.output and not world.files.mapping.exists()
    assert world.run("verify") == import_accounts.EXIT_DIFFERENT
    assert "전환을 멈춘다" in world.output


def moved(world):
    world.source(user(1), user(2))
    world.run("export")
    world.cognito.run_import(world.files.csv)
    world.run("map")


@pytest.mark.parametrize(("change", "message"), [
    (lambda pool: pool.users.pop(old_id(2)), "빠진 계정 1개"),
    (lambda pool: pool.add(old_id(3), "fake3@example.test"), "목록에 없는 계정 1개"),
    (lambda pool: pool.add(old_id(3), "fake1@example.test"), "중복 1개"),
    (lambda pool: pool.users[old_id(1)].update(UserStatus="RESET_REQUIRED"), "로그인할 수 없는 상태 1개"),
    (lambda pool: pool.users[old_id(1)].update(Enabled=False), "사용 중지 1개"),
    (lambda pool: pool.users[old_id(1)]["Attributes"][2].update(Value="false"), "미확인 1개"),
    (lambda pool: pool.users[old_id(1)]["Attributes"][1].update(Value="fake9@example.test"), "미확인 1개"),
    (lambda pool: pool.users[old_id(1)]["Attributes"][0].update(Value=str(uuid.uuid4())), "현재 계정과 다름"),
])
def test_verify_fails_on_any_difference(world, change, message):
    moved(world)
    assert world.run("verify") == 0
    change(world.cognito)
    assert world.run("verify") == import_accounts.EXIT_DIFFERENT
    assert message in world.output


def test_verify_needs_the_mapping(world):
    moved(world)
    world.files.mapping.unlink()
    assert world.run("verify") == import_accounts.EXIT_DIFFERENT


def test_the_mapping_mark_is_written_only_for_a_verified_mapping(world):
    """DB 이전 작업(db/job/db-job.sh load)이 읽는 형식이다. 바꾸면 그쪽도 함께 고친다."""
    moved(world)
    assert world.run("verify") == 0
    assert not world.files.mapping_env.exists()
    mapping = world.files.mapping.read_bytes()
    world.files.mapping.write_bytes(mapping + b"x,y\n")
    assert world.run("verify", "--mark") == import_accounts.EXIT_DIFFERENT
    assert not world.files.mapping_env.exists()
    world.files.mapping.write_bytes(mapping)
    assert world.run("verify", "--mark") == 0
    assert world.files.mapping_env.read_bytes() == f"stg {hashlib.sha256(mapping).hexdigest()}\n".encode()


def test_a_failed_verify_removes_the_earlier_mark(world):
    """대응표가 그대로면 해시도 맞으므로, 남은 표지를 load가 받아들인다."""
    moved(world)
    for name, spoil, code in (
        ("mismatch", lambda: world.cognito.users.pop(next(iter(world.cognito.users))), import_accounts.EXIT_DIFFERENT),
        ("wrong pool", lambda: setattr(world.cognito, "name", "fake-owner-cs-app-prd"), 1),
    ):
        users, pool_name = dict(world.cognito.users), world.cognito.name
        assert world.run("verify", "--mark") == 0, name
        assert world.files.mapping_env.exists(), name
        spoil()
        # --mark가 없으면 파일을 건드리지 않는다.
        assert world.run("verify") == code, name
        assert world.files.mapping_env.exists(), name
        assert world.run("verify", "--mark") == code, name
        assert not world.files.mapping_env.exists(), name
        world.cognito.users, world.cognito.name = users, pool_name


def test_verify_works_after_the_hash_file_is_deleted(world):
    moved(world)
    world.files.csv.unlink()
    assert world.run("verify") == 0


def test_an_empty_move_does_not_pass(world):
    world.source()
    world.run("export")
    world.run("map")
    assert world.run("verify") == import_accounts.EXIT_DIFFERENT
    assert "옮길 계정이 0개" in world.output


# --- 시작 조건과 오류 ---


def test_export_stops_before_writing_hashes_when_the_pool_cannot_import(world):
    world.source(user(1))
    world.cognito.auto_verified = []
    assert world.run("export") == 1
    assert "자동 확인 속성" in world.output and world.written() == set()


def test_export_needs_the_hash_column(world):
    world.source(user(1))
    world.cognito.header.remove("password_hash")
    assert world.run("export") == 1
    assert world.written() == set()


@pytest.mark.parametrize("command", ["export", "map", "verify", "retry"])
def test_the_pool_must_belong_to_the_environment(world, command):
    world.source(user(1))
    world.cognito.name = "fake-owner-cs-app-prd"
    assert world.run(command) == 1
    assert "환경의 풀이 아니다" in world.output and world.written() == set()


@pytest.mark.parametrize("command", ["map", "verify", "retry"])
def test_the_other_commands_need_an_export(world, command):
    assert world.run(command) == 1
    assert "export를 먼저" in world.output


def test_retry_needs_the_csv_only_when_it_uses_hashes(world):
    world.source(user(1))
    world.run("export")
    world.files.csv.unlink()
    assert world.run("retry", "--apply") == 1
    assert "import.csv가 없다" in world.output


@pytest.mark.parametrize("edit", [
    lambda text: text.replace('"auth"."users"', '"auth"."other"'),
    lambda text: text.replace('"deleted_at"', '"other"'),
    lambda text: text.replace('"public"."profiles"', '"public"."other"'),
    lambda text: text.replace("\tmember\t", "\t"),
    lambda text: text.removesuffix("\\.\n"),
    lambda text: text.replace(old_id(1), "hidden", 1),
])
def test_a_broken_dump_writes_nothing(world, edit):
    world.source(user(1))
    world.dump.write_text(edit(world.dump.read_text(encoding="utf-8")), encoding="utf-8", newline="\n")
    assert world.run("export") == 1
    assert world.written() == set()


def test_aws_errors_show_only_the_code(world):
    world.source(user(1))
    world.cognito.fail = {("DescribeUserPool", ""): "AccessDeniedException"}
    assert world.run("export") == 1
    assert "AccessDeniedException" in world.output


def test_unexpected_errors_show_only_the_type(world, monkeypatch):
    def broken(*_):
        raise RuntimeError("fake1@example.test")

    monkeypatch.setattr(import_accounts, "verify", broken)
    assert world.run("verify") == 1
    assert "RuntimeError" in world.output


@pytest.mark.parametrize("argv", [
    ["hidden"],
    ["verify", "--env", "hidden", "--pool-id", POOL_ID],
    ["verify", "--env", "stg", "--pool-id", POOL_ID, "hidden"],
    ["verify", "--env", "stg", "--pool-id", POOL_ID, "--hidden=1"],
    ["retry", "--env", "stg", "--pool-id", POOL_ID, "--apply=hidden"],
])
def test_bad_arguments_are_not_echoed(capsys, argv):
    with pytest.raises(SystemExit) as stopped:
        import_accounts.main(argv)
    captured = capsys.readouterr()
    assert stopped.value.code == 2 and "인수가 맞지 않는다" in captured.err
    assert "hidden" not in captured.out + captured.err and "FakePool" not in captured.out + captured.err


def test_a_bad_pool_id_is_not_echoed(world, capsys):
    assert import_accounts.main(["verify", "--env", "stg", "--pool-id", "hidden value"]) == 2
    assert "hidden" not in capsys.readouterr().err

"""앱 태스크의 PostgREST 이미지(db/postgrest/Dockerfile) 시험 (MEG-364 AC-4, AC-5).

실행(저장소 루트): python -X utf8 db/tests/test_postgrest_image.py
필요한 것: Docker, 첫 빌드 때 인터넷(RDS 인증서 묶음). 원격 DB나 AWS는 부르지 않는다.
비밀번호와 TLS를 켠 PostgreSQL 17에 실제 이미지를 붙인다. 컨테이너 환경변수는 infra/app/ecs.tf에서 읽어 그대로 쓴다.
호스트 포트는 열지 않는다. 이름은 meg364b로 시작하고, 끝나면 여기서 만든 것만 지운다.
"""

import json
import re
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "db" / "postgrest"))
import add_db_jwt  # noqa: E402

# CI의 SQL 시험(product-ci.yml)과 같은 이미지다.
POSTGRES = "postgres:17@sha256:31ba9c94a03ada9988f2bb493a22a75eef3a185884533e5cdbcd498ea835b08f"
PYTHON = "python:3.12-slim"
RUN = f"meg364b-{uuid.uuid4().hex[:8]}"
SERVER, REST = f"{RUN}-db", f"{RUN}-rest"
HOST, WRONG_HOST = "aurora.meg364b.test", "wrong.meg364b.test"
PASSWORD = "p@:/?#%&\" '\\=+ 끝"  # 접속 문자열이나 셸에서 깨질 글자
KEYS = add_db_jwt.add_keys({}, "stg")
SECRET, TOKEN = KEYS["PGRST_JWT_SECRET"], KEYS["DB_REST_JWT"]

# 컨테이너를 멈췄다 다시 켜도 같은 인증서로 뜬다(DB가 끊겼다 돌아오는 시험).
SERVER_START = f"""
set -e
if [ ! -d /tls ]; then
  mkdir /tls; cd /tls
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=meg364b-ca -keyout ca.key -out ca.pem
  openssl req -newkey rsa:2048 -nodes -subj /CN={HOST} -keyout server.key -out server.csr
  printf 'subjectAltName=DNS:{HOST}' > ext
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile ext -out server.pem
  chown postgres server.key; chmod 600 server.key
fi
exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.pem -c ssl_key_file=/tls/server.key
"""

REQUEST = """
import sys, urllib.error, urllib.request
headers = {"Authorization": "Bearer " + sys.argv[2]} if sys.argv[2] else {}
try:
    answer = urllib.request.urlopen(urllib.request.Request(sys.argv[1], headers=headers), timeout=8)
    print(answer.status, answer.read().decode())
except urllib.error.HTTPError as error:
    print(error.code, error.read().decode())
except OSError as error:
    print(0, error)
"""


def docker(*args, check=True, **kwargs):
    result = subprocess.run(["docker", *args], capture_output=True, timeout=300, encoding="utf-8", errors="replace", **kwargs)
    if check and result.returncode:
        raise AssertionError(f"docker {args[0]}: {result.stderr}")
    return result


def sql(database, query):
    return docker("exec", "-i", SERVER, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database,
                  input=query).stdout.strip()


def eventually(check, seconds=30):
    deadline = time.monotonic() + seconds
    while not (done := check()) and time.monotonic() < deadline:
        time.sleep(0.3)
    return done


def terraform_environment():
    """ecs.tf의 postgrest 컨테이너 환경변수. Terraform이 계산하는 값만 시험 값으로 바꾼다."""
    text = (ROOT / "infra" / "app" / "ecs.tf").read_text(encoding="utf-8")
    block = text[text.index('name  = "postgrest"'):]
    block = block[block.index("environment = "):block.index("secrets = ")]
    computed = {
        "data.aws_rds_cluster.nrag.endpoint": HOST,
        '"cs_${env}"': "cs_stg",
        '"cs_authenticator_${env}"': "cs_authenticator_stg",
        "tostring(local.postgrest_port)": "3000",
        "tostring(local.postgrest_admin_port)": "3001",
    }
    return {name: computed.get(value, value.strip('"'))
            for name, value in re.findall(r"^\s*([A-Z_]+)\s*=\s*(\S+)", block, re.M)}


class PostgrestImageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.addClassCleanup(docker, "network", "rm", RUN, check=False)
        cls.addClassCleanup(docker, "image", "rm", RUN, check=False)
        cls.addClassCleanup(docker, "rm", "-f", "-v", SERVER, REST, check=False)
        docker("build", "-q", "-t", RUN, str(ROOT / "db" / "postgrest"))
        docker("network", "create", RUN)
        docker("run", "-d", "--name", SERVER, "--network", RUN, "--network-alias", HOST, "--network-alias", WRONG_HOST,
               "-e", f"POSTGRES_PASSWORD={uuid.uuid4().hex}", "--entrypoint", "bash", POSTGRES, "-c", SERVER_START)
        cls.wait_for_server()
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.ca = Path(folder.name) / "ca.pem"
        cls.ca.write_text(docker("exec", SERVER, "cat", "/tls/ca.pem").stdout, encoding="ascii")
        for name in ("00_roles.sql", "01_database.sql"):
            script = (ROOT / "db" / "migrations" / "cluster" / name).read_text(encoding="utf-8")
            sql("postgres", script.replace("{{env}}", "stg"))
        quoted = PASSWORD.replace("'", "''")
        sql("postgres", f"alter role cs_authenticator_stg password '{quoted}';")
        sql("cs_stg", "create table public.t (id int); insert into public.t values (1); grant select on public.t to cs_api_stg;")
        cls.start(REST)
        if not eventually(lambda: cls.ready(REST)):
            raise AssertionError(cls.logs(REST))

    @staticmethod
    def wait_for_server():
        # 초기화용 임시 서버는 TCP를 열지 않으므로 TCP로 확인한다.
        if not eventually(lambda: docker("exec", SERVER, "pg_isready", "-h", "127.0.0.1", check=False).returncode == 0):
            raise AssertionError("PostgreSQL did not start")

    @classmethod
    def start(cls, name, own_ca=True, **changes):
        env = {**terraform_environment(), "PGPASSWORD": PASSWORD, "PGRST_JWT_SECRET": SECRET, **changes}
        options = [arg for key, value in env.items() for arg in ("-e", f"{key}={value}")]
        # 시험용 인증 기관으로 이미지의 RDS 묶음을 가린다. own_ca=False면 이미지에 든 묶음을 그대로 쓴다.
        mount = ["-v", f"{cls.ca}:/rds-ca.pem:ro"] if own_ca else []
        docker("run", "-d", "--name", name, "--read-only", "--network", RUN, *mount, *options, RUN)

    @staticmethod
    def ready(name):
        """ecs.tf의 healthCheck와 같은 명령."""
        return docker("exec", name, "/bin/postgrest", "--ready", check=False).returncode == 0

    @staticmethod
    def logs(name):
        result = docker("logs", name)
        return result.stdout + result.stderr

    def request(self, path, token="", network=f"container:{REST}", host="127.0.0.1", port=3000):
        """(상태 코드, 본문). 연결이 안 되면 0. 기본은 같은 네트워크 네임스페이스, 곧 같은 태스크의 다른 컨테이너 자리다."""
        output = docker("run", "--rm", "--network", network, PYTHON, "python", "-c", REQUEST,
                        f"http://{host}:{port}{path}", token).stdout
        status, _, body = output.partition(" ")
        return int(status), body.strip()

    def test_connects_with_verify_full_and_a_password_full_of_special_characters(self):
        self.assertEqual(terraform_environment()["PGSSLMODE"], "verify-full")
        self.assertEqual(self.request("/t", TOKEN), (200, '[{"id":1}]'))
        self.assertEqual(sql("postgres", "select bool_and(ssl) from pg_stat_ssl join pg_stat_activity using (pid) "
                                         "where usename = 'cs_authenticator_stg'"), "t")

    def test_refuses_a_server_it_cannot_verify(self):
        cases = (
            ("ca", False, {}, "certificate verify failed"),  # 이미지에 든 진짜 RDS 묶음은 시험용 인증 기관을 믿지 않는다
            ("host", True, {"PGHOST": WRONG_HOST}, "does not match host name"),
        )
        for suffix, own_ca, changes, message in cases:
            with self.subTest(suffix):
                name = f"{RUN}-{suffix}"
                self.addCleanup(docker, "rm", "-f", "-v", name, check=False)
                self.start(name, own_ca=own_ca, **changes)
                self.assertTrue(eventually(lambda: message in self.logs(name)), self.logs(name))
                self.assertFalse(self.ready(name))

    def test_wrong_password_ends_the_process(self):
        # 재시도하지 않고 끝난다. ECS에서는 essential이라 태스크가 바뀐다.
        name = f"{RUN}-password"
        self.addCleanup(docker, "rm", "-f", "-v", name, check=False)
        self.start(name, PGPASSWORD="wrong-password-marker")
        self.assertTrue(eventually(lambda: docker("inspect", "-f", "{{.State.Status}}", name).stdout.strip() == "exited"))
        self.assertNotIn("wrong-password-marker", self.logs(name))

    def test_requests_need_the_token(self):
        self.assertEqual(self.request("/t")[0], 401)
        self.assertEqual(self.request("/t", add_db_jwt.sign("cs_api_stg", "x" * 40))[0], 401)
        # 서명이 맞아도 authenticator가 바꿀 수 없는 역할은 거절한다.
        self.assertIn(self.request("/t", add_db_jwt.sign("cs_owner_stg", SECRET))[0], (401, 403))

    def test_unreachable_from_outside_the_task(self):
        address = json.loads(docker("inspect", REST).stdout)[0]["NetworkSettings"]["Networks"][RUN]["IPAddress"]
        for port in (3000, 3001):
            self.assertEqual(self.request("/", TOKEN, network=RUN, host=address, port=port)[0], 0)
        # 0.0.0.0으로 열면 같은 요청이 닿는다. 위의 실패가 시험 네트워크 탓이 아님을 보인다.
        name = f"{RUN}-open"
        self.addCleanup(docker, "rm", "-f", "-v", name, check=False)
        self.start(name, PGRST_SERVER_HOST="0.0.0.0")
        self.assertTrue(eventually(lambda: self.ready(name)))
        self.assertEqual(self.request("/t", TOKEN, network=RUN, host=name)[0], 200)

    def test_admin_port_does_not_show_the_settings(self):
        self.assertEqual(self.request("/ready", port=3001)[0], 200)
        self.assertEqual(self.request("/config", port=3001)[0], 404)

    def test_short_outage_recovers_without_a_restart_and_logs_no_request(self):
        started = docker("inspect", "-f", "{{.State.StartedAt}}", REST).stdout
        docker("stop", "-t", "5", SERVER)
        try:
            self.assertTrue(eventually(lambda: not self.ready(REST)))
            self.assertEqual(self.request("/t?id=eq.424242", TOKEN)[0], 503)
        finally:
            docker("start", SERVER)
            self.wait_for_server()
        self.assertTrue(eventually(lambda: self.ready(REST), 45), "did not recover")
        self.assertEqual(docker("inspect", "-f", "{{.State.StartedAt}}", REST).stdout, started)
        logs = self.logs(REST)
        for value in ("424242", PASSWORD, SECRET, TOKEN):
            self.assertFalse(value in logs, "a request or a secret reached the log")

    def test_image_carries_no_proxy_setting_and_does_not_run_as_root(self):
        config = json.loads(docker("image", "inspect", RUN).stdout)[0]["Config"]
        self.assertEqual(config["User"], "1000")
        self.assertFalse([v for v in config.get("Env") or [] if "proxy" in v.lower()])


class TokenFileTest(unittest.TestCase):
    def run_script(self, content, env):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "secret.json"
            path.write_text(content, encoding="utf-8")
            result = subprocess.run([sys.executable, "-X", "utf8", str(ROOT / "db/postgrest/add_db_jwt.py"), env, str(path)],
                                    capture_output=True, encoding="utf-8")
            return result, path.read_text(encoding="utf-8")

    def test_adds_two_keys_keeps_the_rest_and_prints_no_value(self):
        # PowerShell이 BOM을 붙여 저장해도 읽는다.
        result, written = self.run_script('\ufeff{"SUPABASE_SECRET_KEY": "keep-me"}', "stg")
        self.assertEqual(result.returncode, 0, result.stderr)
        values = json.loads(written)
        self.assertEqual(sorted(values), ["DB_REST_JWT", "PGRST_JWT_SECRET", "SUPABASE_SECRET_KEY"])
        self.assertEqual(values["SUPABASE_SECRET_KEY"], "keep-me")
        self.assertGreaterEqual(len(values["PGRST_JWT_SECRET"]), 32)
        for value in values.values():
            self.assertFalse(value in result.stdout + result.stderr, "a value was printed")

    def test_refuses_anything_but_the_current_app_secret(self):
        for content, env in (("{}", "stg"), ("not json", "stg"), ('{"SUPABASE_SECRET_KEY": "x"}', "dev")):
            with self.subTest(content):
                result, written = self.run_script(content, env)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(written, content)


if __name__ == "__main__":
    unittest.main(verbosity=2)

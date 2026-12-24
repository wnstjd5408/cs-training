"""운영 nginx 이미지의 접근 방식과 보안 헤더를 실제 컨테이너로 시험한다(MEG-344).

frontend/Dockerfile의 nginx 단계(화면 파일을 뺀 운영 nginx)를 빌드하고, 가짜 백엔드 컨테이너와 같은 네트워크에 띄운다.
가짜 백엔드는 받은 Authorization·우회 헤더를 그대로 돌려준다. Docker가 없으면 건너뛴다.
"""

import base64
import http.client
import re
import shutil
import subprocess
import time
import uuid
from pathlib import Path

import httpx
import pytest

FRONTEND = Path(__file__).resolve().parents[2] / "frontend"
PASSWORD = "fake-staging-password-1234"
TOKEN = "fake-bypass-value-0123456789abcdefghij"
SECURITY_HEADERS = {
    "strict-transport-security": "max-age=31536000",
    "x-content-type-options": "nosniff",
    "content-security-policy": "frame-ancestors 'none'",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
}
# 받은 헤더를 본문(/api/*) 또는 X-Seen 헤더(/health, /api)로 돌려주는 가짜 백엔드. /api/drop은 응답 없이 연결을 끊어 nginx가 502를 만들게 한다.
SEEN = 'uri=[$request_uri] auth=[$http_authorization] access=[$http_x_staging_access] vercel=[$http_x_vercel_protection_bypass]'
# Cognito 토큰을 담은 세션 쿠키 흉내(MEG-360). 두 개를 합치면 6KB가 넘는다.
LONG_COOKIE = "x" * 3100
FAKE_BACKEND = r"""server {
    listen 8080;
    location = /health { add_header X-Seen "@SEEN@" always; return 200 "ok"; }
    location = /api { add_header X-Seen "@SEEN@" always; return 404; }
    location /api/drop { return 444; }
    location = /api/session-cookies {
        add_header Set-Cookie "cs_session=@COOKIE@; Path=/; Secure; HttpOnly" always;
        add_header Set-Cookie "cs_refresh=@COOKIE@; Path=/; Secure; HttpOnly" always;
        return 200 "cookies";
    }
    location /api/ {
        default_type text/plain;
        return 200 "auth=[$http_authorization] access=[$http_x_staging_access] vercel=[$http_x_vercel_protection_bypass]";
    }
}
""".replace("@SEEN@", SEEN).replace("@COOKIE@", LONG_COOKIE)


def docker(*args: str, timeout: float = 120, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["docker", *args], capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout, check=check)


def docker_ready() -> bool:
    if shutil.which("docker") is None:
        return False
    try:
        return docker("info", timeout=90, check=False).returncode == 0
    except subprocess.TimeoutExpired:
        return False


pytestmark = pytest.mark.skipif(not docker_ready(), reason="Docker가 없어 nginx 이미지를 시험할 수 없다")


def basic(password: str) -> str:
    return "Basic " + base64.b64encode(f"cs:{password}".encode()).decode()


@pytest.fixture(scope="module")
def setup():
    """nginx 이미지(+시험용 화면 파일)와 가짜 백엔드를 준비한다."""
    tag = uuid.uuid4().hex[:10]
    base = f"cs-nginx-test:{tag}"
    image = f"cs-nginx-test-html:{tag}"
    network = f"cs-nginx-test-{tag}"
    backend = f"cs-nginx-backend-{tag}"
    docker("build", "-q", "--target", "nginx", "-t", base, str(FRONTEND), timeout=600)
    html = (
        f"FROM {base}\nUSER root\n"
        "RUN mkdir -p /usr/share/nginx/html/assets && printf '<h1>home</h1>' > /usr/share/nginx/html/index.html"
        " && printf 'console.log(1)' > /usr/share/nginx/html/assets/app-abc.js\nUSER 101\n"
    )
    subprocess.run(["docker", "build", "-q", "-t", image, "-"], input=html, capture_output=True, text=True,
                   timeout=300, check=True)
    docker("network", "create", network)
    docker("run", "-d", "--name", backend, "--network", network, "--entrypoint", "sh", base, "-c",
           f"printf '%s' '{FAKE_BACKEND}' > /etc/nginx/conf.d/default.conf && exec nginx -g 'daemon off;'")
    started = []
    yield {"image": image, "network": network, "backend": backend, "started": started}
    for name in [*started, backend]:
        docker("rm", "-f", name, check=False)
    docker("network", "rm", network, check=False)
    docker("rmi", "-f", image, base, check=False)


def start(setup, env: dict[str, str]) -> tuple[str, str]:
    """nginx를 띄우고 (주소, 컨테이너 이름)을 준다. /health가 답할 때까지 기다린다."""
    name = f"cs-nginx-front-{uuid.uuid4().hex[:10]}"
    setup["started"].append(name)
    pairs = [arg for key, value in {"API_UPSTREAM": f"http://{setup['backend']}:8080", **env}.items()
             for arg in ("-e", f"{key}={value}")]
    docker("run", "-d", "--name", name, "--network", setup["network"], "-p", "127.0.0.1::8080", *pairs, setup["image"])
    port = docker("port", name, "8080").stdout.strip().splitlines()[0].rsplit(":", 1)[1]
    url = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            if httpx.get(f"{url}/health", timeout=2).status_code == 200:
                return url, name
        except httpx.HTTPError:
            pass
        time.sleep(0.2)
    pytest.fail("nginx가 시작하지 않았다: " + docker("logs", name, check=False).stderr[-2000:])


@pytest.fixture(scope="module")
def public(setup):
    return start(setup, {"SITE_ACCESS": "public"})


@pytest.fixture(scope="module")
def password(setup):
    return start(setup, {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD, "SITE_BYPASS_TOKEN": TOKEN})


def assert_security_headers(response: httpx.Response) -> None:
    for name, value in SECURITY_HEADERS.items():
        assert response.headers.get_list(name) == [value], (response.request.url, name)


# --- AC-1: 시작 검사 ---


@pytest.mark.parametrize(
    "env",
    [
        {},
        {"SITE_ACCESS": "Public"},
        {"SITE_ACCESS": "open"},
        {"SITE_ACCESS": "password", "SITE_BYPASS_TOKEN": TOKEN},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD[:15], "SITE_BYPASS_TOKEN": TOKEN},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD + "\nsecond", "SITE_BYPASS_TOKEN": TOKEN},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": "x" * 129, "SITE_BYPASS_TOKEN": TOKEN},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD, "SITE_BYPASS_TOKEN": TOKEN[:31]},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD, "SITE_BYPASS_TOKEN": TOKEN + '"; off'},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD, "SITE_BYPASS_TOKEN": TOKEN + '\n" off;\n    "~'},
        {"SITE_ACCESS": "password", "SITE_PASSWORD": PASSWORD, "SITE_BYPASS_TOKEN": TOKEN + "\n"},
    ],
    ids=["missing", "case", "unknown", "no-password", "short-password", "two-lines", "long-password",
         "no-token", "short-token", "token-quote", "token-newline", "token-trailing-newline"],
)
def test_nginx_does_not_start_without_a_safe_access_setting(setup, env):
    pairs = [arg for key, value in env.items() for arg in ("-e", f"{key}={value}")]
    # 잘못 시작해 버리면 60초 뒤 시간 초과가 난다. 그때도 정리되게 이름을 붙여 둔다.
    name = f"cs-nginx-refused-{uuid.uuid4().hex[:10]}"
    setup["started"].append(name)
    result = docker("run", "--rm", "--name", name, "--network", setup["network"], "-e",
                    f"API_UPSTREAM=http://{setup['backend']}:8080", *pairs, setup["image"], timeout=60, check=False)

    assert result.returncode != 0
    assert "SITE_" in result.stderr
    assert PASSWORD[:15] not in result.stdout + result.stderr
    assert TOKEN[:31] not in result.stdout + result.stderr


# --- AC-2: 스테이징 비밀번호 ---


@pytest.mark.parametrize("path", ["/", "/notes/1", "/assets/app-abc.js", "/api/echo", "/api"])
def test_password_mode_asks_for_the_password_everywhere_but_health(password, path):
    url, _ = password
    response = httpx.get(url + path)

    assert response.status_code == 401
    assert response.headers["www-authenticate"] == 'Basic realm="CS Training staging"'
    assert_security_headers(response)


@pytest.mark.parametrize(
    "headers",
    [{"authorization": basic("wrong-password-123456")}, {"x-staging-access": "wrong" + TOKEN},
     {"x-staging-access": TOKEN + "x"},
     {"x-staging-access": TOKEN.upper()}, {"x-staging-access": ""}, {"x-vercel-protection-bypass": TOKEN}],
)
def test_a_wrong_password_or_bypass_value_is_refused(password, headers):
    url, _ = password
    assert httpx.get(url + "/api/echo", headers=headers).status_code == 401


def test_the_password_lets_the_team_in_and_stays_out_of_the_backend(password):
    url, _ = password
    page = httpx.get(url + "/", headers={"authorization": basic(PASSWORD)})
    api = httpx.get(url + "/api/echo", headers={"authorization": basic(PASSWORD)})

    assert page.status_code == 200 and "home" in page.text
    assert api.status_code == 200
    assert_security_headers(page)
    assert_security_headers(api)
    assert api.text == "auth=[] access=[] vercel=[]"


def test_the_bypass_header_lets_the_note_sync_in_and_stays_out_of_the_backend(password):
    url, _ = password
    response = httpx.get(url + "/api/echo", headers={"x-staging-access": TOKEN, "x-vercel-protection-bypass": TOKEN})

    assert response.status_code == 200
    assert response.text == "auth=[] access=[] vercel=[]"


def test_health_needs_no_password_for_the_load_balancer(password):
    url, _ = password
    response = httpx.get(url + "/health")

    assert response.status_code == 200 and response.text == "ok"
    assert_security_headers(response)


def test_the_password_and_bypass_value_stay_out_of_logs_and_files(setup, password):
    url, name = password
    httpx.get(url + "/api/echo", headers={"authorization": basic(PASSWORD)})
    httpx.get(url + "/api/echo", headers={"x-staging-access": TOKEN})
    logs = docker("logs", name)

    assert PASSWORD not in logs.stdout + logs.stderr and TOKEN not in logs.stdout + logs.stderr
    stored = docker("exec", name, "sh", "-c", "cat /etc/nginx/site-access.htpasswd; ls -l /etc/nginx/site-access.htpasswd")
    assert stored.stdout.startswith("cs:$6$") and PASSWORD not in stored.stdout
    assert stored.stdout.splitlines()[1].startswith("-rw-------")
    # 우회 값은 nginx 설정에 들어간다. 그 파일도 nginx 사용자만 읽는다.
    conf = docker("exec", name, "ls", "-l", "/etc/nginx/conf.d/00-site-access.conf")
    assert conf.stdout.startswith("-rw-------")


def raw_get(url: str, path: str, headers: dict[str, str] | None = None) -> http.client.HTTPResponse:
    """주소를 정규화하지 않고 그대로 보낸다(httpx는 ..를 먼저 지운다)."""
    host, port = url.removeprefix("http://").split(":")
    connection = http.client.HTTPConnection(host, int(port), timeout=10)
    connection.request("GET", path, headers=headers or {})
    response = connection.getresponse()
    response.read()
    connection.close()
    return response


@pytest.mark.parametrize(
    ("path", "seen"),
    [("/api/me/../../health", "/health"), ("/api/admin/%2e%2e/%2e%2e/health", "/health"), ("//health", "/health"),
     ("/./health", "/health"), ("/%68ealth", "/health"), ("/health?probe=1", "/health?probe=1")],
)
def test_health_variants_reach_the_backend_only_as_health(password, path, seen):
    """비밀번호를 묻지 않는 /health로 다른 API 주소를 백엔드에 보내지 못한다."""
    url, _ = password
    response = raw_get(url, path)

    if response.status == 200:
        assert response.getheader("x-seen").startswith(f"uri=[{seen}] ")
    else:
        assert response.status == 401


@pytest.mark.parametrize(("path", "credentials"), [("/health", {}), ("/api", {"authorization": basic(PASSWORD)})])
def test_exact_locations_also_strip_the_access_headers(password, path, credentials):
    url, _ = password
    headers = {"x-staging-access": "not-the-token", "x-vercel-protection-bypass": TOKEN, **credentials}
    if not credentials:
        headers["authorization"] = basic(PASSWORD)
    response = httpx.get(url + path, headers=headers)

    assert response.headers["x-seen"].endswith("auth=[] access=[] vercel=[]")


# --- MEG-360: Cognito 토큰을 담은 긴 쿠키 ---


def test_session_cookies_over_6kb_pass_in_both_directions(public):
    url, _ = public
    response = httpx.get(url + "/api/session-cookies")

    assert response.status_code == 200
    cookies = response.headers.get_list("set-cookie")
    assert [cookie.split(";")[0] for cookie in cookies] == [f"cs_session={LONG_COOKIE}", f"cs_refresh={LONG_COOKIE}"]
    assert sum(len(cookie) for cookie in cookies) > 6 * 1024

    # 브라우저는 다음 요청부터 두 쿠키를 한 줄로 돌려보낸다.
    sent = {"cookie": f"cs_session={LONG_COOKIE}; cs_refresh={LONG_COOKIE}"}
    assert httpx.get(url + "/api/echo", headers=sent).status_code == 200


# --- MEG-346: 유휴 연결 시간 ---

EDGE_TF = Path(__file__).resolve().parents[2] / "infra" / "app" / "edge.tf"
NGINX_TIME_UNITS = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800, "M": 2592000, "y": 31536000}


def alb_idle_seconds() -> int:
    """infra/app/edge.tf의 ALB idle_timeout 값을 읽는다."""
    found = re.findall(r"^\s*idle_timeout\s*=\s*(\d+)\s*$", EDGE_TF.read_text(encoding="utf-8"), re.MULTILINE)
    assert len(found) == 1, "edge.tf에서 ALB idle_timeout을 찾지 못했다"
    return int(found[0])


def nginx_seconds(value: str) -> float:
    """nginx 시간 값(30, 130s, 1m30s, 10000ms)을 초로 바꾼다. 읽지 못하면 시험이 실패한다."""
    parts = re.findall(r"(\d+)(ms|[smhdwMy]?)", value)
    assert parts and "".join(n + u for n, u in parts) == value, f"읽지 못한 시간 값: {value}"
    return sum(int(n) * NGINX_TIME_UNITS.get(u, 1) for n, u in parts)


def keepalive_by_file(dump: str) -> dict[str, list[float]]:
    """nginx -T 출력에서 파일별로 주석을 뺀 keepalive_timeout 첫 값(초)을 모은다."""
    found: dict[str, list[float]] = {}
    current = ""
    for line in dump.splitlines():
        marker = re.match(r"# configuration file (.+):$", line)
        if marker:
            current = marker.group(1)
            continue
        for value in re.findall(r"\bkeepalive_timeout\s+([^\s;]+)", line.split("#", 1)[0]):
            found.setdefault(current, []).append(nginx_seconds(value))
    return found


def test_idle_connections_outlive_the_load_balancer(public):
    """실제로 읽힌 설정 전체(include 포함)에서, 기본 nginx.conf 밖의 유휴 연결 시간이 모두 ALB보다 길다."""
    _, name = public
    alb = alb_idle_seconds()
    found = keepalive_by_file(docker("exec", name, "nginx", "-T").stdout)
    server = docker("exec", name, "cat", "/etc/nginx/conf.d/default.conf").stdout
    server = server[server.index("server {"):]

    assert len(keepalive_by_file("# configuration file x:\n" + server[: server.index("location")]).get("x", [])) == 1
    overrides = {path: values for path, values in found.items() if path != "/etc/nginx/nginx.conf"}
    assert overrides, "server 블록에 keepalive_timeout이 없다"
    assert all(value > alb for values in overrides.values() for value in values), overrides


def test_an_idle_connection_survives_past_the_image_default(public):
    """기본 이미지 값(65초)을 넘겨 쉬어도 같은 연결로 다음 요청이 간다. 70초 걸린다."""
    url, _ = public
    host, port = url.removeprefix("http://").split(":")
    connection = http.client.HTTPConnection(host, int(port), timeout=10)
    try:
        connection.request("GET", "/health")
        connection.getresponse().read()
        local = connection.sock.getsockname()
        time.sleep(70)
        connection.request("GET", "/health")
        response = connection.getresponse()
        response.read()

        assert response.status == 200
        assert connection.sock.getsockname() == local
    finally:
        connection.close()


# --- AC-3: 보안 헤더 ---


def test_public_mode_asks_for_nothing_and_still_strips_the_headers(public):
    url, _ = public
    response = httpx.get(url + "/api/echo", headers={"authorization": basic(PASSWORD), "x-staging-access": TOKEN})

    assert response.status_code == 200
    assert response.text == "auth=[] access=[] vercel=[]"
    assert "www-authenticate" not in response.headers


@pytest.mark.parametrize(
    ("method", "path", "status"),
    [("GET", "/", 200), ("GET", "/notes/1", 200), ("GET", "/assets/app-abc.js", 200), ("GET", "/assets/gone.js", 404),
     ("GET", "/api/echo", 200), ("GET", "/api", 404), ("GET", "/health", 200), ("GET", "/api/drop", 503),
     ("POST", "/api/echo", 413)],
)
def test_every_response_carries_the_security_headers(public, method, path, status):
    url, _ = public
    body = b"x" * (6 * 1024 * 1024) if status == 413 else None
    response = httpx.request(method, url + path, content=body, timeout=30)

    assert response.status_code == status
    assert_security_headers(response)
    if path.startswith("/assets/app"):
        assert response.headers["cache-control"] == "public, max-age=31536000, immutable"
    if status in (413, 503):
        assert response.headers["content-type"] == "application/json"
        assert response.json()["error"]["code"] in ("payload_too_large", "service_unavailable")

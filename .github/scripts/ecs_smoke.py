"""Read-only smoke of the ECS app after a deploy, rollback or scale-up (MEG-347).

Checks, through the public load balancer:
- /health answers 200 {"status":"ok"} with HSTS, without any credential;
- stg: /api/health is refused (401) without credentials and answers 200
  {"status":"ok"} with the X-Staging-Access bypass header (nginx, MEG-344);
- prd: /api/health answers 200 {"status":"ok"} without credentials.

Requests go to the load balancer itself (ALB_DNS_NAME) with TLS SNI, certificate
check and Host set to APP_HOST, so the smoke tests ECS even while APP_HOST still
points elsewhere (prd before the cutover). Redirects are never followed.
Response bodies, headers and the bypass value are never printed. Standard
library only.
"""

import http.client
import json
import os
import re
import socket
import ssl
import sys
import time

HOST = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")
ALB = re.compile(r"[a-z0-9-]{1,64}\.[a-z]{2}(?:-[a-z]+)+-[0-9]\.elb\.amazonaws\.com")
TOKEN = re.compile(r"[A-Za-z0-9_-]{32,128}")
ATTEMPTS = 4
RETRY_SECONDS = 10


class Stop(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise Stop(message)


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPS to `address`, while SNI, certificate name and Host are the service host."""

    def __init__(self, host, address):
        super().__init__(host, 443, timeout=10, context=ssl.create_default_context())
        self.address = address

    def connect(self):
        sock = socket.create_connection((self.address, 443), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def fetch(host, address, path, headers=None):
    """Return (status, lower-cased headers, body bytes up to 4 KiB)."""
    connection = PinnedHTTPSConnection(host, address)
    try:
        connection.request("GET", path, headers={"Accept": "application/json", "User-Agent": "cs-app-smoke",
                                                 **(headers or {})})
        response = connection.getresponse()
        return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read(4096)
    except (http.client.HTTPException, ssl.SSLError, OSError):
        raise Stop("Transport or TLS failed or timed out.") from None
    finally:
        connection.close()


def expect_ok(name, status, headers, body):
    require(status == 200, f"{name} returned HTTP {status}, expected 200.")
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise Stop(f"{name} did not return JSON.") from None
    require(parsed == {"status": "ok"}, f"{name} JSON does not match the health contract.")


def check(env, fetch=fetch):
    host = env.get("APP_HOST", "")
    require(HOST.fullmatch(host), "APP_HOST is missing or invalid.")
    address = env.get("ALB_DNS_NAME", "")
    require(ALB.fullmatch(address), "ALB_DNS_NAME is missing or is not a load balancer name.")
    deploy_env = env.get("DEPLOY_ENV")
    require(deploy_env in ("stg", "prd"), "DEPLOY_ENV must be stg or prd.")

    def get(path, headers=None):
        return fetch(host, address, path, headers)

    status, headers, body = get("/health")
    expect_ok("/health", status, headers, body)
    require(headers.get("strict-transport-security", "").startswith("max-age="), "/health has no HSTS header.")

    if deploy_env == "stg":
        token = env.get("SITE_BYPASS_TOKEN", "")
        require(TOKEN.fullmatch(token), "SITE_BYPASS_TOKEN is missing or malformed.")
        status, _, _ = get("/api/health")
        require(status == 401, f"stg /api/health without credentials returned HTTP {status}, expected 401.")
        status, headers, body = get("/api/health", {"X-Staging-Access": token})
        expect_ok("stg /api/health with the bypass header", status, headers, body)
        return "SMOKE_PASSED stg — /health 200, /api/health 401 without credentials and 200 with bypass"
    status, headers, body = get("/api/health")
    expect_ok("prd /api/health", status, headers, body)
    return "SMOKE_PASSED prd — /health 200, /api/health 200"


def main(env=None, fetch=fetch, sleep=time.sleep):
    env = os.environ if env is None else env
    message, code = "SMOKE_FAILED: no attempt ran.", 1
    for attempt in range(1, ATTEMPTS + 1):
        try:
            message, code = check(env, fetch), 0
            break
        except Stop as exc:
            message = f"SMOKE_FAILED: {exc}"
            print(f"Smoke attempt {attempt}/{ATTEMPTS}: {exc}")
        except Exception as exc:  # never echo bodies
            message = f"SMOKE_FAILED: unexpected {type(exc).__name__}."
            print(f"Smoke attempt {attempt}/{ATTEMPTS}: unexpected {type(exc).__name__}.")
        if attempt < ATTEMPTS:
            sleep(RETRY_SECONDS)
    print(message)
    summary = env.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(message + "\n")
    return code


if __name__ == "__main__":
    sys.exit(main())

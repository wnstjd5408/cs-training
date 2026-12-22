"""Read-only smoke of the ECS app after a deploy, rollback or scale-up (MEG-347).

Checks, through the public load balancer:
- /health answers 200 {"status":"ok"} with HSTS, without any credential;
- stg: /api/health is refused (401) without credentials and answers 200
  {"status":"ok"} with the X-Staging-Access bypass header (nginx, MEG-344);
- prd: /api/health answers 200 {"status":"ok"} without credentials.

Redirects are never followed. Response bodies, headers and the bypass value
are never printed. Standard library only.
"""

import json
import os
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

HOST = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")
TOKEN = re.compile(r"[A-Za-z0-9_-]{32,128}")
ATTEMPTS = 4
RETRY_SECONDS = 10


class Stop(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise Stop(message)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = build_opener(NoRedirect)


def fetch(url, headers=None):
    """Return (status, lower-cased headers, body bytes up to 4 KiB)."""
    request = Request(url, headers={"Accept": "application/json", "User-Agent": "cs-app-smoke",
                                    **(headers or {})})
    try:
        with OPENER.open(request, timeout=10) as response:
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read(4096)
    except HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, b""
    except (URLError, TimeoutError, OSError):
        raise Stop("Transport failed or timed out.") from None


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
    deploy_env = env.get("DEPLOY_ENV")
    require(deploy_env in ("stg", "prd"), "DEPLOY_ENV must be stg or prd.")
    base = "https://" + host

    status, headers, body = fetch(base + "/health")
    expect_ok("/health", status, headers, body)
    require(headers.get("strict-transport-security", "").startswith("max-age="), "/health has no HSTS header.")

    if deploy_env == "stg":
        token = env.get("SITE_BYPASS_TOKEN", "")
        require(TOKEN.fullmatch(token), "SITE_BYPASS_TOKEN is missing or malformed.")
        status, _, _ = fetch(base + "/api/health")
        require(status == 401, f"stg /api/health without credentials returned HTTP {status}, expected 401.")
        status, headers, body = fetch(base + "/api/health", {"X-Staging-Access": token})
        expect_ok("stg /api/health with the bypass header", status, headers, body)
        return "SMOKE_PASSED stg — /health 200, /api/health 401 without credentials and 200 with bypass"
    status, headers, body = fetch(base + "/api/health")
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

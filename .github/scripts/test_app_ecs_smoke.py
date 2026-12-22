"""Local tests for ecs_smoke.py with a fake HTTP layer (MEG-347)."""

import io
import json
import unittest
from contextlib import redirect_stdout

import ecs_smoke as s

TOKEN = "t" * 40
ALB = "tester-cs-app-123456.ap-northeast-2.elb.amazonaws.com"
OK = json.dumps({"status": "ok"}).encode()
HSTS = {"strict-transport-security": "max-age=31536000"}


def site(stg=True, health=(200, HSTS, OK), api_open=None, api_bypass=(200, {}, OK)):
    """Return a fake fetch that answers like nginx in front of the app."""
    seen = []

    def fetch(host, address, path, headers=None):
        assert host == "stg.cs.example.test" and address == ALB, (host, address)
        seen.append((path, dict(headers or {})))
        if path == "/health":
            return health
        if path == "/api/health":
            if headers and headers.get("X-Staging-Access") == TOKEN:
                return api_bypass
            if api_open is not None:
                return api_open
            return (401, {}, b"") if stg else (200, {}, OK)
        raise AssertionError(path)

    fetch.seen = seen
    return fetch


def env(deploy_env="stg", **extra):
    values = {"APP_HOST": "stg.cs.example.test", "ALB_DNS_NAME": ALB, "DEPLOY_ENV": deploy_env,
              "SITE_BYPASS_TOKEN": TOKEN}
    values.update(extra)
    return values


class SmokeTest(unittest.TestCase):
    def test_stg_passes_with_password_wall_and_bypass(self):
        fetch = site()
        self.assertIn("SMOKE_PASSED stg", s.check(env(), fetch))
        self.assertEqual([p for p, _ in fetch.seen], ["/health", "/api/health", "/api/health"])

    def test_stg_fails_when_the_api_is_open_without_credentials(self):
        with self.assertRaisesRegex(s.Stop, "expected 401"):
            s.check(env(), site(api_open=(200, {}, OK)))

    def test_stg_fails_when_the_bypass_does_not_reach_the_backend(self):
        with self.assertRaisesRegex(s.Stop, "returned HTTP 503"):
            s.check(env(), site(api_bypass=(503, {}, b"{}")))

    def test_prd_passes_without_credentials(self):
        fetch = site(stg=False)
        self.assertIn("SMOKE_PASSED prd", s.check(env("prd", SITE_BYPASS_TOKEN=""), fetch))
        self.assertTrue(all("X-Staging-Access" not in headers for _, headers in fetch.seen))

    def test_health_needs_hsts(self):
        with self.assertRaisesRegex(s.Stop, "HSTS"):
            s.check(env(), site(health=(200, {}, OK)))

    def test_health_needs_the_exact_contract(self):
        with self.assertRaisesRegex(s.Stop, "contract"):
            s.check(env(), site(health=(200, HSTS, b'{"status":"degraded"}')))

    def test_redirect_is_a_failure(self):
        with self.assertRaisesRegex(s.Stop, "HTTP 301"):
            s.check(env(), site(health=(301, HSTS, b"")))

    def test_rejects_an_invalid_host(self):
        with self.assertRaisesRegex(s.Stop, "APP_HOST"):
            s.check(env(APP_HOST="https://x.test/"), site())

    def test_requires_the_load_balancer_address(self):
        with self.assertRaisesRegex(s.Stop, "ALB_DNS_NAME"):
            s.check(env(ALB_DNS_NAME="stg.cs.example.test"), site())

    def test_stg_needs_a_well_formed_token(self):
        with self.assertRaisesRegex(s.Stop, "SITE_BYPASS_TOKEN"):
            s.check(env(SITE_BYPASS_TOKEN="short"), site())

    def test_main_retries_then_passes_and_never_prints_the_token(self):
        calls = {"n": 0}
        good = site()

        def flaky(host, address, path, headers=None):
            calls["n"] += 1
            if calls["n"] == 1:
                raise s.Stop("Transport or TLS failed or timed out.")
            return good(host, address, path, headers)

        with redirect_stdout(io.StringIO()) as out:
            code = s.main(env(), flaky, sleep=lambda _: None)
        self.assertEqual(code, 0)
        self.assertIn("SMOKE_PASSED", out.getvalue())
        self.assertNotIn(TOKEN, out.getvalue())

    def test_main_fails_after_all_attempts(self):
        slept = []
        with redirect_stdout(io.StringIO()) as out:
            code = s.main(env(), site(health=(503, {}, b"")), sleep=slept.append)
        self.assertEqual(code, 1)
        self.assertEqual(len(slept), s.ATTEMPTS - 1)
        self.assertIn("SMOKE_FAILED", out.getvalue())


if __name__ == "__main__":
    unittest.main()

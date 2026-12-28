"""실행 환경 판단과 stg·prd의 필수 설정 검사 (MEG-338)."""

from pathlib import Path

import pytest
from fastapi import FastAPI

from app.bedrock import AiConfigError, ai_allowed_in_environment
from app.common import install_common_layer
from app.config import REQUIRED_WHEN_DEPLOYED, ConfigError, allowed_origins, app_env, image_storage

SECRET = "do-not-leak-this-value"


@pytest.fixture(autouse=True)
def _not_on_vercel(monkeypatch):
    for name in ("VERCEL", "VERCEL_ENV", "VERCEL_TARGET_ENV", "VERCEL_GIT_COMMIT_REF"):
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def deployed(monkeypatch):
    """필수 설정이 모두 있는 상태. APP_ENV는 각 시험이 정한다."""
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.setenv(name, "1" if name.startswith("AI_") else SECRET)
    monkeypatch.setenv("ALLOWED_ORIGINS", "https://app.example.com")
    monkeypatch.setenv("IMAGE_STORAGE", "supabase")
    monkeypatch.setenv("AUTH_PROVIDER", "supabase")
    monkeypatch.setenv("AI_AUTH_MODE", "task_role")


def test_missing_variable_means_local():
    assert app_env({}) == "local"


@pytest.mark.parametrize("value", ["local", "stg", "prd"])
def test_known_values(value):
    assert app_env({"APP_ENV": value}) == value


# AC-1
@pytest.mark.parametrize("value", ["", " ", "prod", "production", "PRD", "stg "])
def test_blank_or_unknown_value_stops_startup(monkeypatch, deployed, value):
    monkeypatch.setenv("APP_ENV", value)

    with pytest.raises(ConfigError, match="APP_ENV must be one of local, stg, prd"):
        install_common_layer(FastAPI())


# AC-2
@pytest.mark.parametrize("env", ["stg", "prd"])
@pytest.mark.parametrize("name", REQUIRED_WHEN_DEPLOYED)
@pytest.mark.parametrize("value", [None, "", "  "])
def test_each_missing_setting_stops_startup_and_is_named(monkeypatch, deployed, env, name, value):
    monkeypatch.setenv("APP_ENV", env)
    if value is None:
        monkeypatch.delenv(name)
    else:
        monkeypatch.setenv(name, value)

    with pytest.raises(ConfigError) as info:
        install_common_layer(FastAPI())

    assert str(info.value) == f"missing required settings: {name}"


@pytest.mark.parametrize("env", ["stg", "prd"])
def test_complete_settings_start(monkeypatch, deployed, env):
    monkeypatch.setenv("APP_ENV", env)
    app = FastAPI()

    install_common_layer(app)

    assert app.state.allowed_origins == frozenset({"https://app.example.com"})


# MEG-350: stg·prd는 이미지 저장소를 정해야 시작한다. 목록에서 이름이 빠져도 이 시험이 잡도록 이름을 직접 쓴다.
@pytest.mark.parametrize("env", ["stg", "prd"])
@pytest.mark.parametrize("value", [None, "", "  "])
def test_image_storage_is_required_when_deployed(monkeypatch, deployed, env, value):
    monkeypatch.setenv("APP_ENV", env)
    if value is None:
        monkeypatch.delenv("IMAGE_STORAGE")
    else:
        monkeypatch.setenv("IMAGE_STORAGE", value)

    with pytest.raises(ConfigError) as info:
        install_common_layer(FastAPI())

    assert str(info.value) == "missing required settings: IMAGE_STORAGE"


@pytest.mark.parametrize("env", ["stg", "prd"])
@pytest.mark.parametrize("value", ["supabase", "s3"])
def test_deployed_environments_start_with_either_image_storage(monkeypatch, deployed, env, value):
    monkeypatch.setenv("APP_ENV", env)
    monkeypatch.setenv("IMAGE_STORAGE", value)

    install_common_layer(FastAPI())

    assert image_storage() == value


@pytest.mark.parametrize("settings", [{"APP_ENV": "local"}, {"VERCEL": "1"}])
@pytest.mark.parametrize("value", [None, "", "  "])
def test_blank_image_storage_means_supabase_on_local_and_vercel(monkeypatch, settings, value):
    for name, item in settings.items():
        monkeypatch.setenv(name, item)
    if value is None:
        monkeypatch.delenv("IMAGE_STORAGE", raising=False)
    else:
        monkeypatch.setenv("IMAGE_STORAGE", value)

    install_common_layer(FastAPI())

    assert image_storage() == "supabase"


@pytest.mark.parametrize("settings", [{"APP_ENV": "local"}, {"APP_ENV": "stg"}, {"APP_ENV": "prd"}, {"VERCEL": "1"}])
@pytest.mark.parametrize("value", ["S3", "aws-secret", "s3,supabase"])
def test_unknown_image_storage_stops_startup_without_the_value(monkeypatch, deployed, settings, value):
    for name, item in {**settings, "IMAGE_STORAGE": value}.items():
        monkeypatch.setenv(name, item)

    with pytest.raises(ConfigError) as info:
        install_common_layer(FastAPI())

    assert str(info.value) == "IMAGE_STORAGE must be supabase or s3"


@pytest.mark.parametrize("value", ["http://localhost:5173", "https://app.example.com,http://app.example.com"])
def test_deployed_environments_accept_https_origins_only(monkeypatch, deployed, value):
    monkeypatch.setenv("APP_ENV", "prd")
    monkeypatch.setenv("ALLOWED_ORIGINS", value)

    with pytest.raises(ConfigError, match="must use https"):
        install_common_layer(FastAPI())


@pytest.mark.parametrize("env", ["stg", "prd"])
def test_allowed_origins_alone_never_falls_back_to_localhost(monkeypatch, env):
    monkeypatch.setenv("APP_ENV", env)
    monkeypatch.delenv("ALLOWED_ORIGINS", raising=False)

    with pytest.raises(ConfigError):
        allowed_origins()


def test_local_needs_no_settings(monkeypatch):
    monkeypatch.setenv("APP_ENV", "local")
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.delenv(name, raising=False)
    app = FastAPI()

    install_common_layer(app)

    assert app.state.allowed_origins == frozenset({"http://localhost:5173"})


@pytest.mark.parametrize("name", [name for name in REQUIRED_WHEN_DEPLOYED if name.startswith("AI_")])
@pytest.mark.parametrize("value", ["abc-secret", "0", "-1"])
def test_unusable_ai_budget_stops_startup_without_the_value(monkeypatch, deployed, name, value):
    monkeypatch.setenv("APP_ENV", "prd")
    monkeypatch.setenv(name, value)

    with pytest.raises(AiConfigError) as info:
        install_common_layer(FastAPI())

    assert name in str(info.value)
    assert "secret" not in str(info.value)


@pytest.mark.parametrize(
    ("settings", "named"),
    [
        ({"AI_AUTH_MODE": "", "AWS_ROLE_ARN": "role-secret"}, "AI_AUTH_MODE"),
        ({"AI_AUTH_MODE": "oidc", "AWS_ROLE_ARN": "role-secret"}, "AI_AUTH_MODE"),
        ({"AI_AUTH_MODE": "api_key", "AWS_BEARER_TOKEN_BEDROCK": ""}, "AWS_BEARER_TOKEN_BEDROCK"),
        ({"AI_AUTH_MODE": "unknown-secret"}, "AI_AUTH_MODE"),
    ],
)
def test_incomplete_ai_auth_stops_startup(monkeypatch, deployed, settings, named):
    monkeypatch.setenv("APP_ENV", "stg")
    for name, value in settings.items():
        monkeypatch.setenv(name, value)

    with pytest.raises(AiConfigError) as info:
        install_common_layer(FastAPI())

    assert named in str(info.value)
    assert "secret" not in str(info.value)


def test_all_missing_settings_are_named_at_once(monkeypatch):
    monkeypatch.setenv("APP_ENV", "prd")
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.delenv(name, raising=False)

    with pytest.raises(ConfigError) as info:
        install_common_layer(FastAPI())

    assert str(info.value) == "missing required settings: " + ", ".join(REQUIRED_WHEN_DEPLOYED)


# AC-4: APP_ENV가 없으면(지금의 Vercel) 동작이 그대로다. .env.example을 따른 local도 같다.
@pytest.mark.parametrize("value", [None, "local"])
@pytest.mark.parametrize("vercel", [{"VERCEL": "1"}, {"VERCEL_ENV": "preview"}, {"VERCEL": "1", "VERCEL_ENV": "preview"}])
def test_vercel_preview_is_unchanged(monkeypatch, vercel, value):
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.delenv(name, raising=False)
    for name, item in vercel.items():
        monkeypatch.setenv(name, item)
    if value is not None:
        monkeypatch.setenv("APP_ENV", value)
    app = FastAPI()

    install_common_layer(app)

    assert app_env() is None
    assert app.state.allowed_origins == frozenset({"http://localhost:5173"})


def test_vercel_production_is_unchanged(monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("VERCEL_ENV", "production")
    for name in REQUIRED_WHEN_DEPLOYED:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ALLOWED_ORIGINS", "https://app.example.com")
    app = FastAPI()

    install_common_layer(app)

    assert app.state.allowed_origins == frozenset({"https://app.example.com"})


# Vercel 변수를 ECS로 통째로 옮긴 경우. 시작 검사와 운영 이미지의 빈 값을 건너뛰지 못한다.
@pytest.mark.parametrize("value", ["", "stg", "prd", "unknown"])
@pytest.mark.parametrize("vercel", [{"VERCEL": "1"}, {"VERCEL_ENV": "preview"}, {"VERCEL": "1", "VERCEL_ENV": "production"}])
def test_vercel_variables_do_not_bypass_app_env(monkeypatch, deployed, vercel, value):
    for name, item in {**vercel, "APP_ENV": value}.items():
        monkeypatch.setenv(name, item)

    with pytest.raises(ConfigError, match="must not be set together"):
        install_common_layer(FastAPI())


def test_vercel_production_still_requires_origins_when_app_env_is_local(monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("VERCEL_ENV", "production")
    monkeypatch.setenv("APP_ENV", "local")
    monkeypatch.delenv("ALLOWED_ORIGINS", raising=False)

    with pytest.raises(ConfigError, match="production"):
        install_common_layer(FastAPI())


@pytest.mark.parametrize("env", ["stg", "prd"])
def test_ai_stays_allowed_outside_vercel(env):
    assert ai_allowed_in_environment({"APP_ENV": env}) is True


# AC-3: 이 줄이 없으면 운영 이미지가 환경을 정하지 않아도 로컬 설정으로 뜬다.
def test_production_image_requires_an_explicit_environment():
    backend = Path(__file__).resolve().parents[1]
    prod = (backend / "Dockerfile").read_text(encoding="utf-8").split(" AS prod\n")[1]
    service = (backend.parent / "compose.yaml").read_text(encoding="utf-8").split("  backend-prod:\n")[1].split("  frontend-prod:\n")[0]

    assert 'APP_ENV=""' in prod
    assert "APP_ENV: local" in service

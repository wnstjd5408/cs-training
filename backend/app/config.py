"""공통 계층이 읽는 환경변수. 값은 코드·로그·응답에 남기지 않는다."""

import ipaddress
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field

# 세션 쿠키 두 개(Q-N10, 2026-10-29 사람 결정). 액세스 토큰과, 서명한 만료 시각을 붙인 리프레시 토큰이다.
SESSION_COOKIE = "cs_session"
REFRESH_COOKIE = "cs_refresh"
# 세션 최대 수명. 로그인 시점부터 고정이고 갱신해도 늘지 않는다(2026-10-29 사람 결정).
SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60

DEFAULT_ALLOWED_ORIGINS = "http://localhost:5173"

# 출처는 scheme://host[:port]만 받는다. 경로·질의·와일드카드는 받지 않는다.
_ORIGIN_SHAPE = re.compile(r"https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?|https?://\[[0-9A-Fa-f:]+\](:[0-9]{1,5})?")


class ConfigError(Exception):
    """환경변수 값이 잘못됐다. 앱 시작 때 터져서 잘못된 설정으로 뜨지 않게 한다."""


# 실행 환경(MEG-338). Vercel 밖(ECS·로컬)에서 쓴다. Vercel 위에서는 Vercel이 넣는 변수로 판단하므로 넣지 않는다.
APP_ENV = "APP_ENV"
ENV_LOCAL = "local"
ENV_STG = "stg"
ENV_PRD = "prd"
APP_ENVS = (ENV_LOCAL, ENV_STG, ENV_PRD)

# stg·prd가 시작할 때 있어야 하는 값. 없으면 요청을 받은 뒤에야 500이 나는 것들이다.
# IMAGE_STORAGE는 다르다. 빠졌을 때 곧 없앨 Supabase를 조용히 쓰지 않게 한다(MEG-350, 2026-12-23 사람 결정).
# AUTH_PROVIDER도 같은 까닭으로 필수다(MEG-360). cognito면 REQUIRED_WITH_COGNITO도 있어야 한다.
# DB_REST_URL·DB_REST_JWT(MEG-364)는 선택 값이라 넣지 않는다. SUPABASE_*는 DB를 옮겨도 되돌리기 기간에는 둔다.
# Supabase를 완전히 끌 때(MEG-327) 이 목록에서 뺀다.
REQUIRED_WHEN_DEPLOYED = (
    "ALLOWED_ORIGINS",
    "SUPABASE_URL",
    "SUPABASE_SECRET_KEY",
    "NOTE_IMAGE_BUCKET",
    "GLOSSARY_IMAGE_BUCKET",
    "IMAGE_STORAGE",
    "AUTH_PROVIDER",
    "AI_DAILY_BUDGET_USD",
    "AI_MONTHLY_BUDGET_USD",
    "AI_INPUT_USD_PER_MTOK",
    "AI_OUTPUT_USD_PER_MTOK",
)


def on_vercel(environ: Mapping[str, str] | None = None) -> bool:
    env = os.environ if environ is None else environ
    return bool(env.get("VERCEL") or env.get("VERCEL_ENV"))


def app_env(environ: Mapping[str, str] | None = None) -> str | None:
    """local·stg·prd 중 하나. Vercel 위에서는 None이다.

    변수가 없으면 local이다. 빈 값은 다른 변수와 달리 '설정하지 않음'으로 보지 않고 오류로 낸다. 운영 이미지가
    빈 값을 넣어 두므로(Dockerfile prod 단계), 배포할 때 환경을 빠뜨리면 로컬 설정으로 뜨지 않고 멈춘다.

    Vercel 변수와 APP_ENV가 함께 있으면 오류다(local은 예외). Vercel 환경변수를 ECS에 통째로 옮기면 Vercel로 잘못
    판단해 시작 검사를 건너뛰고, 위조할 수 있는 IP 헤더(net.py)까지 믿게 되기 때문이다.
    """
    env = os.environ if environ is None else environ
    value = env.get(APP_ENV, ENV_LOCAL)
    if on_vercel(env):
        if value != ENV_LOCAL:
            raise ConfigError("APP_ENV must not be set together with VERCEL or VERCEL_ENV")
        return None
    if value not in APP_ENVS:
        # 값 자체는 오류 문구에 넣지 않는다.
        raise ConfigError(f"APP_ENV must be one of {', '.join(APP_ENVS)}")
    return value


def deployed_outside_vercel(environ: Mapping[str, str] | None = None) -> bool:
    """Vercel 밖에 배포된 환경(stg·prd)인지."""
    return app_env(environ) in (ENV_STG, ENV_PRD)


# 이미지 저장소(MEG-350). 로컬·Vercel은 비어 있으면 Supabase다. stg·prd는 필수다(REQUIRED_WHEN_DEPLOYED).
IMAGE_STORAGE = "IMAGE_STORAGE"
IMAGE_STORAGE_SUPABASE = "supabase"
IMAGE_STORAGE_S3 = "s3"


def image_storage(environ: Mapping[str, str] | None = None) -> str:
    """supabase 또는 s3. 모르는 값은 오류다. 오타 때문에 조용히 Supabase를 쓰지 않게 한다."""
    env = os.environ if environ is None else environ
    value = env.get(IMAGE_STORAGE, "").strip() or IMAGE_STORAGE_SUPABASE
    if value not in (IMAGE_STORAGE_SUPABASE, IMAGE_STORAGE_S3):
        # 값 자체는 오류 문구에 넣지 않는다.
        raise ConfigError(f"IMAGE_STORAGE must be {IMAGE_STORAGE_SUPABASE} or {IMAGE_STORAGE_S3}")
    return value


# 전환용 점검 모드(MEG-356). 켜면 /api/health를 뺀 모든 /api 요청이 503 maintenance다(middleware.py).
MAINTENANCE_MODE = "MAINTENANCE_MODE"
_MAINTENANCE_ON = ("1", "true", "yes", "on")
_MAINTENANCE_OFF = ("", "0", "false", "no", "off")


def maintenance_mode(environ: Mapping[str, str] | None = None) -> bool:
    """없거나 비면 꺼짐. 모르는 값은 오류다. 켠 줄 알고 옛 DB에 계속 쓰거나, 끈 줄 알고 계속 막는 일을 막는다."""
    env = os.environ if environ is None else environ
    value = env.get(MAINTENANCE_MODE, "").strip().lower()
    if value in _MAINTENANCE_ON:
        return True
    if value in _MAINTENANCE_OFF:
        return False
    # 값 자체는 오류 문구에 넣지 않는다.
    raise ConfigError(f"{MAINTENANCE_MODE} must be 1, true, yes, on, 0, false, no or off")


# 인증 공급자(MEG-360). 로컬·Vercel은 비어 있으면 Supabase다. stg·prd는 필수다(REQUIRED_WHEN_DEPLOYED).
AUTH_PROVIDER = "AUTH_PROVIDER"
AUTH_PROVIDER_SUPABASE = "supabase"
AUTH_PROVIDER_COGNITO = "cognito"
COGNITO_REGION = "COGNITO_REGION"
COGNITO_USER_POOL_ID = "COGNITO_USER_POOL_ID"
COGNITO_CLIENT_ID = "COGNITO_CLIENT_ID"

# cognito일 때 어느 환경에서든 있어야 하는 값. 서명 키를 Supabase 키로 대신하지 않는다(signing.py).
REQUIRED_WITH_COGNITO = (COGNITO_REGION, COGNITO_USER_POOL_ID, COGNITO_CLIENT_ID, "SESSION_SIGNING_KEY")


def auth_provider_name(environ: Mapping[str, str] | None = None) -> str:
    """supabase 또는 cognito. 모르는 값은 오류다."""
    env = os.environ if environ is None else environ
    value = env.get(AUTH_PROVIDER, "").strip() or AUTH_PROVIDER_SUPABASE
    if value not in (AUTH_PROVIDER_SUPABASE, AUTH_PROVIDER_COGNITO):
        # 값 자체는 오류 문구에 넣지 않는다.
        raise ConfigError(f"AUTH_PROVIDER must be {AUTH_PROVIDER_SUPABASE} or {AUTH_PROVIDER_COGNITO}")
    return value


# DB를 부를 PostgREST(MEG-364). 둘 다 비어 있으면 DB는 Supabase다(SUPABASE_URL의 /rest/v1).
# 둘 다 있으면 DB 요청만 그쪽으로 간다. 인증과 이미지는 AUTH_PROVIDER와 IMAGE_STORAGE를 따른다.
DB_REST_URL = "DB_REST_URL"
DB_REST_JWT = "DB_REST_JWT"

_DB_REST_URL_SHAPE = re.compile(r"(https?)://([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?((?:/[A-Za-z0-9._-]+)*)/?")
_HOST_LABEL = re.compile(r"(?!xn--)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", re.IGNORECASE)
_JWT_SHAPE = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
_LOOPBACK_HOSTS = ("127.0.0.1", "localhost")


@dataclass(frozen=True)
class DbRestSettings:
    # 주소와 토큰은 repr에서 뺀다. 로그·오류 추적에 값이 찍히지 않게 한다.
    url: str = field(repr=False)
    jwt: str = field(repr=False)


def _valid_host(host: str) -> bool:
    """httpx가 받지 않을 호스트를 시작할 때 거른다. 요청 때 나는 예외에는 주소가 들어간다."""
    labels = host.split(".")
    if not all(_HOST_LABEL.fullmatch(label) for label in labels):
        return False
    if not labels[-1].isdigit():
        return True
    try:
        ipaddress.IPv4Address(host)
    except ValueError:
        return False
    return True


def db_rest_settings(environ: Mapping[str, str] | None = None) -> DbRestSettings | None:
    """DB_REST_URL과 DB_REST_JWT. 둘 다 비면 None, 하나만 있거나 모양이 틀리면 오류다. 오류에는 변수 이름만 쓴다.

    하나만 있을 때 Supabase를 쓰면 옮긴 DB 대신 옛 DB에 조용히 기록하므로 멈춘다.
    주소는 `/rest/v1` 같은 앞부분까지 적는다. http는 토큰이 평문으로 나가므로 같은 태스크 안의 주소에만 허용한다(local은 예외).
    """
    env = os.environ if environ is None else environ
    url, jwt = env.get(DB_REST_URL, "").strip(), env.get(DB_REST_JWT, "").strip()
    if not url and not jwt:
        return None
    if not url or not jwt:
        raise ConfigError(f"{DB_REST_URL} and {DB_REST_JWT} must be set together")
    match = _DB_REST_URL_SHAPE.fullmatch(url)
    if (
        not match
        or not _valid_host(match[2])
        or not 1 <= int(match[3] or 80) <= 65535
        or {".", ".."} & set(match[4].split("/"))
    ):
        raise ConfigError(f"{DB_REST_URL} is invalid: expected scheme://host[:port][/path]")
    if match[1] == "http" and match[2] not in _LOOPBACK_HOSTS and app_env(env) != ENV_LOCAL:
        raise ConfigError(f"{DB_REST_URL} must use https unless it is a loopback address")
    if not _JWT_SHAPE.fullmatch(jwt):
        raise ConfigError(f"{DB_REST_JWT} is not a JWT")
    return DbRestSettings(url=url.rstrip("/"), jwt=jwt)


def check_required_settings() -> None:
    """stg·prd에서, 그리고 cognito를 고른 모든 환경에서 빠진 설정이 있으면 시작을 막는다. 오류에는 변수 이름만 쓴다."""
    required = REQUIRED_WHEN_DEPLOYED if deployed_outside_vercel() else ()
    if auth_provider_name() == AUTH_PROVIDER_COGNITO:
        required += REQUIRED_WITH_COGNITO
    missing = [name for name in required if not os.environ.get(name, "").strip()]
    if missing:
        raise ConfigError(f"missing required settings: {', '.join(missing)}")


def allowed_origins() -> frozenset[str]:
    """상태를 바꾸는 요청을 받을 출처. 운영 주소는 ALLOWED_ORIGINS로 넣는다.

    Vercel 운영(VERCEL_ENV=production)과 stg·prd에서 비어 있으면 로컬 주소를 대신 허용하지 않고 시작을 막는다.
    stg·prd는 https 출처만 받는다. 세션 쿠키가 Secure라 http 화면에서는 로그인할 수 없다.
    """
    deployed = deployed_outside_vercel()
    raw = os.environ.get("ALLOWED_ORIGINS", "").strip()
    if not raw:
        if deployed or os.environ.get("VERCEL_ENV") == "production":
            raise ConfigError("ALLOWED_ORIGINS must be set in stg, prd and production")
        raw = DEFAULT_ALLOWED_ORIGINS
    origins = set()
    for item in raw.split(","):
        origin = item.strip().rstrip("/").lower()
        if not origin:
            continue
        if not _ORIGIN_SHAPE.fullmatch(origin):
            # 값 자체는 오류 문구에 넣지 않는다.
            raise ConfigError("ALLOWED_ORIGINS has an invalid entry: expected scheme://host[:port]")
        if deployed and not origin.startswith("https://"):
            raise ConfigError("ALLOWED_ORIGINS must use https in stg and prd")
        origins.add(origin)
    if not origins:
        raise ConfigError("ALLOWED_ORIGINS has no usable entry")
    return frozenset(origins)

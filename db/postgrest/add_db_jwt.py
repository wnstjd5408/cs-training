"""앱 시크릿 JSON 파일에 PostgREST용 값 두 개를 넣는다 (MEG-364). 사람이 실행한다.

    python db/postgrest/add_db_jwt.py stg <저장소 밖의 JSON 파일>

PGRST_JWT_SECRET(서명 비밀)과 DB_REST_JWT(그 비밀로 서명한 고정 토큰)를 새로 만들어 함께 바꾼다.
다른 키는 그대로 둔다. 값은 화면에 쓰지 않는다. 파일은 시크릿에 넣은 뒤 바로 지운다(infra/README.md).
"""

import base64
import hashlib
import hmac
import json
import secrets
import sys
from pathlib import Path


def sign(role: str, secret: str) -> str:
    """HS256 JWT. 만료를 두지 않는다. 토큰은 태스크 안에서만 쓰고, 바꿀 때는 비밀과 함께 바꾼다."""

    def encode(raw: bytes) -> str:
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    body = ".".join(encode(json.dumps(part).encode()) for part in ({"alg": "HS256", "typ": "JWT"}, {"role": role}))
    return f"{body}.{encode(hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest())}"


def add_keys(settings: dict, env: str) -> dict:
    secret = secrets.token_urlsafe(48)
    return {**settings, "PGRST_JWT_SECRET": secret, "DB_REST_JWT": sign(f"cs_api_{env}", secret)}


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] not in ("stg", "prd"):
        print("사용법: add_db_jwt.py stg|prd <JSON 파일>", file=sys.stderr)
        return 2
    path = Path(argv[1])
    try:
        settings = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        settings = None
    # 기존 키가 없는 파일로 시크릿 전체를 덮으면 앱이 시작하지 않는다.
    if not isinstance(settings, dict) or "SUPABASE_SECRET_KEY" not in settings:
        print("앱 시크릿의 지금 값을 담은 JSON 파일이 아니다. 아무것도 바꾸지 않았다.", file=sys.stderr)
        return 1
    path.write_text(json.dumps(add_keys(settings, argv[0])), encoding="utf-8")
    print("PGRST_JWT_SECRET과 DB_REST_JWT를 넣었다. 키:", ", ".join(sorted({*settings, "PGRST_JWT_SECRET", "DB_REST_JWT"})))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

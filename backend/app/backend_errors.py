"""DB·Auth·이미지 저장소 호출이 내는 공통 오류. supabase.py·image_storage.py·cognito_auth.py가 함께 쓴다.

메시지에는 상태 코드·오류 코드·설정 이름만 넣는다. 경로·URL·외부 응답 원문은 넣지 않는다.
"""


class SupabaseUnavailable(Exception):
    """연결 실패, 시간 초과, 5xx. common.py의 처리기가 503으로 바꾼다."""

    # 503 로그에 남기는 단계
    stage = "db"


class SupabaseConfigError(Exception):
    """환경변수가 없거나 키 권한이 거부됐다. common.py의 처리기가 500으로 바꾼다."""


class StorageUnavailable(SupabaseUnavailable):
    """S3 장애나 AWS 자격증명 조회 실패. 호출하는 쪽은 Supabase 장애와 똑같이 다룬다(MEG-350)."""

    stage = "storage"


class StorageConfigError(SupabaseConfigError):
    """S3가 권한·버킷·요청을 거절했다. 다시 보내도 풀리지 않는다."""


class AuthUnavailable(SupabaseUnavailable):
    """Cognito 장애·호출 한도·AWS 자격증명 조회 실패. 호출하는 쪽은 Supabase Auth 장애와 똑같이 다룬다(MEG-360)."""

    stage = "auth"


class AuthConfigError(SupabaseConfigError):
    """Cognito가 권한·풀·클라이언트·인자를 거절했다. 다시 보내도 풀리지 않는다."""

# 계정 발급 실패 확인

`POST /api/admin/users`는 Auth 생성 요청마다 서버에서 새 UUID를 정한다. 브라우저는 ID를 지정할 수 없다. Auth 성공 뒤 `profiles` 저장이 실패하면 그 사용자만 삭제하고 500을 반환한다.

Auth 응답이 유실되거나 성공 본문을 확인할 수 없으면 `503 service_unavailable`을 반환하고, 미리 정한 UUID로 삭제를 시도한다. 계정 생성 POST를 자동 재시도하지 않는다. 삭제에 성공하면 운영자가 다시 발급할 수 있다.

## 생성 결과가 불확실할 때

`creation_uncertain` 로그에는 요청 ID와 이 시도에 할당한 Auth 사용자 ID가 남는다. 삭제도 확인하지 못하면 같은 ID로 `cleanup_unconfirmed`가 남는다. 이메일·비밀번호·외부 오류 본문은 로그에 넣지 않는다.

운영자는 해당 요청 ID의 Auth 작업이 끝난 뒤 대시보드에서 기록된 사용자 ID를 확인한다. 그 ID가 남아 있고 앱 프로필이 없다면 수동 삭제한 후 재발급한다. 이메일이 같다는 이유로 다른 ID의 기존 사용자를 삭제하지 않는다. 프로필이 있다면 바로 삭제하지 말고 해당 요청의 결과를 먼저 확인한다.

삭제 요청의 404만으로 생성되지 않았다고 확정하지 않는다. 원래 생성 요청이 뒤늦게 커밋될 수 있기 때문이다. 이 경우도 기록된 ID로 확인해야 한다. 네트워크 단절·프로세스 종료까지 포함한 자동 원자성이나 무조건적인 자동 복구를 보장하지 않는다.

## Cognito를 쓸 때 (MEG-360, 아직 켠 환경 없음)

위 원칙은 같다. 다른 점은 세 가지다.

- **로그의 `auth_user_id`는 앱 사용자 ID가 아니라 Cognito의 `Username`이다.** 앱이 미리 정한 UUID이고, 앱 사용자 ID(`sub`, `profiles`의 ID)와 다르다. 콘솔에서 이 `Username`으로 계정을 찾아 `sub`를 확인하고, 그 `sub`의 프로필이 없을 때만 지운다.
- 계정 생성과 비밀번호 확정이 두 번의 호출이다. 두 번째가 실패하면 방금 만든 `Username`만 지운다. 지우지 못해 남은 계정은 비밀번호가 맞아도 로그인할 수 없고(401), 로그에 `NEW_PASSWORD_REQUIRED`가 남는다.
- 공백이 든 비밀번호는 Cognito가 받지 않으므로 422 `initial_password`로 거절한다.

## 비밀번호 규칙

새로 발급하는 비밀번호는 8자 이상, UTF-8 72바이트 이하다. 문자 종류는 강제하지 않는다. 8자보다 짧으면 422이고 사유는 `out_of_range`다.

## 속도 제한

Auth가 429를 반환하면 API도 `429 rate_limited`와 `Retry-After`, `retry_after_seconds`를 반환한다. 초와 HTTP-date 형식을 처리하며, 헤더가 없거나 해석할 수 없으면 안내값 60초를 사용한다. Cognito는 기다릴 시간을 알려 주지 않아 항상 60초다. 서버가 내부적으로 생성 요청을 재시도하지 않는다.

## 회귀 시험

- `uv run pytest -q tests/test_account_issuance.py`: 실제 HTTP 어댑터에 커밋 후 타임아웃·5xx·잘못된 성공 본문·삭제 실패·429를 주입한다.
- `uv run pytest -q tests/test_cognito_auth.py`: Cognito로 나가는 요청을 가로채 단계별 실패와 삭제 대상을 확인한다. AWS는 부르지 않는다.
- 격리된 로컬 Supabase에 `MEG67_TEST_SUPABASE_URL`, `MEG67_TEST_SUPABASE_KEY`를 설정한 뒤 `uv run pytest -q tests/test_account_issuance_local.py`를 실행한다. 실제 생성 성공 응답을 버리는 시험과 삭제 후 재발급·로그인 시험을 포함한다. 원격 주소는 거부한다.

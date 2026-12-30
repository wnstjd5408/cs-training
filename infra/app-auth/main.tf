# 앱 로그인에 쓰는 환경별 Cognito 사용자 풀과 앱 클라이언트, 앱 태스크 역할이 그 풀을 부르는 권한(MEG-354).
# 설계: MEG-303 "Cognito 이전 설계 보고서 v1" 3.2절·4절·6절 ③. 사람 결정(2026-12-23): Essentials 요금제,
# 비밀번호 8자 이상·문자 종류 강제 없음, 재설정은 운영자 직접. 이 폴더는 사람이 로컬에서만 plan·apply한다.
#
# 이 폴더를 적용해도 앱은 계속 Supabase Auth를 쓴다. 앱이 Cognito를 부르는 코드는 ④에서 만들고,
# AUTH_PROVIDER=cognito는 Aurora 전환과 같은 배포에서만 켠다(설계 7절). infra/app/variables.tf는 그 환경의 PostgREST를 켰을 때만 받는다.
#
# infra/app과 폴더를 나눈 까닭: 앱 기반을 지워도 계정은 남긴다. 태스크 역할은 infra/app이 만들고, 여기서는
# 이름으로 가리켜 정책만 붙인다. 역할을 데이터 소스로 조회하지 않는다. 조회하면 앱 기반을 먼저 지운 뒤에는
# plan·destroy가 실패해 풀을 관리하거나 지울 수 없다. 대신 역할이 없어도 plan은 되고, 정책을 붙이는 apply에서 실패한다.
# 앱 기반을 지울 때는 이 폴더의 정책을 먼저 뗀다. 다른 폴더가 붙인 정책이 남아 있으면 역할을 지울 수 없다
# (infra/README.md "앱 인증 사용자 풀" 절).
#
# 풀 ID와 클라이언트 ID는 AWS가 정한다. 저장소에 적지 않고 output으로만 낸다.
# 정책은 jsonencode로 쓴다. 모의 공급자 시험(tests/)이 내용을 읽어 확인한다.

locals {
  envs = toset(var.environments)

  # infra/app/iam.tf의 aws_iam_role.task와 이름이 같아야 한다.
  task_role_name = { for e in var.environments : e => "${var.owner}-cs-app-${e}-task" }
}

# ---------------------------------------------------------------------------
# 사용자 풀. 아래 표시한 설정은 만든 뒤 바꿀 수 없다. 바꾸려면 풀을 새로 만들고 계정을 다시 옮겨야 한다
# (README "만든 뒤 바꿀 수 없는 설정").
# ---------------------------------------------------------------------------

resource "aws_cognito_user_pool" "app" {
  for_each = local.envs

  name = "${var.owner}-cs-app-${each.key}"

  # 토큰 회전은 Essentials부터 된다. 월 활성 사용자 1만 명까지 무료다(설계 5절 2번).
  user_pool_tier = "ESSENTIALS"

  # [바꿀 수 없음] Username은 앱이 만든 UUID이고, 사용자는 이메일로 로그인한다(별칭).
  # username_attributes(이메일이 곧 Username)를 쓰지 않는 까닭: 계정을 옮길 때 Username에 옛 ID를 넣어
  # 옛 ID → 새 ID(sub) 대응표를 만든다(설계 6절 ⑤).
  # 별칭은 확인된 이메일에만 동작한다. 앱과 가져오기가 email_verified=true로 계정을 만든다.
  # 메일을 보내지 않는 것은 설정이 아니라 부르는 쪽이 지킨다.
  # email_configuration이 없어도 Cognito 기본 발송은 살아 있고, AdminCreateUser는 MessageAction=SUPPRESS가
  # 없으면 초대 메일을 보낸다. 앱(④)과 운영자가 SUPPRESS로 계정을 만드는 동안에만 메일이 나가지 않는다.
  alias_attributes = ["email"]

  # 이메일 자동 확인(MEG-362). AWS 문서: 자동 확인 속성이 없는 풀에서는 CSV 계정 가져오기 작업이 시작되지 않는다
  # (MEG-361). 만든 뒤에도 바꿀 수 있는 설정이다(UpdateUserPool).
  # 켜면 이메일을 바꿀 때 확인 코드 메일이 나갈 수 있다. 같은 요청에 email_verified=true를 넣으면 나가지 않는다
  # (AdminUpdateUserAttributes 문서). 사용자는 클라이언트 쓰기 속성 제한으로 자기 이메일을 바꿀 수 없다.
  # 계정 생성(SUPPRESS)은 메일을 보내지 않는다. CSV 가져오기는 보내지 않을 것으로 보지만 문서에 명시가 없어
  # 첫 연습에서 확인한다(README "앱 인증 사용자 풀").
  auto_verified_attributes = ["email"]

  # [바꿀 수 없음] Username과 이메일 별칭의 대소문자를 구분하지 않는다.
  username_configuration {
    case_sensitive = false
  }

  # [바꿀 수 없음] 필수 속성은 두지 않는다(schema 블록 없음). 필수로 만들면 나중에 풀 수 없고,
  # 클라이언트의 쓰기 속성에서 뺄 수 있는지도 확인되지 않았다(설계 9절 8번).

  # 계정은 운영자만 발급한다(D-016). SignUp API로는 계정을 만들 수 없다.
  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  # 비밀번호 재설정은 운영자가 AWS에서 직접 한다(설계 5절 3번). 밖에서 재설정 메일을 보내게 할 수 없다.
  account_recovery_setting {
    recovery_mechanism {
      name     = "admin_only"
      priority = 1
    }
  }

  mfa_configuration = "OFF"

  # 설계 5절 4번: 8자 이상, 문자 종류는 강제하지 않는다. 해시로 가져온 기존 비밀번호에는 적용되지 않는다.
  password_policy {
    minimum_length    = 8
    require_lowercase = false
    require_uppercase = false
    require_numbers   = false
    require_symbols   = false
  }

  deletion_protection = "ACTIVE"

  tags = {
    Environment = each.key
  }

  # 전환 뒤에는 계정과 비밀번호가 여기에만 있다. AWS의 삭제 보호와 별개로 plan 단계에서 막는다.
  lifecycle {
    prevent_destroy = true
  }
}

# ---------------------------------------------------------------------------
# 앱 클라이언트. FastAPI만 쓴다. 브라우저는 Cognito를 직접 부르지 않는다(D-032).
# 클라이언트에는 태그가 없다(AWS가 지원하지 않는다). 이름의 접두사로 주인을 구분한다.
# ---------------------------------------------------------------------------

resource "aws_cognito_user_pool_client" "app" {
  for_each = local.envs

  name         = "${var.owner}-cs-app-${each.key}-backend"
  user_pool_id = aws_cognito_user_pool.app[each.key].id

  # [바꿀 수 없음] 비밀을 두지 않는다. 로그인은 IAM 서명이 막는다(설계 4.2절). 비밀이 필요해지면 클라이언트를 새로 만든다.
  generate_secret = false

  # 로그인은 AdminInitiateAuth(ADMIN_USER_PASSWORD_AUTH)만 받는다. IAM 서명이 필요해 밖에서 부를 수 없다.
  # ALLOW_REFRESH_TOKEN_AUTH는 넣지 않는다. 토큰 회전을 켜면 그 흐름을 쓸 수 없고, 갱신은
  # GetTokensFromRefreshToken으로 한다(AWS 문서 "Refresh tokens").
  explicit_auth_flows = ["ALLOW_ADMIN_USER_PASSWORD_AUTH"]

  # 갱신할 때마다 새 리프레시 토큰을 준다. 여러 탭이 동시에 갱신해도 끊기지 않게 옛 토큰을 60초 더 받는다(최댓값).
  refresh_token_rotation {
    feature                    = "ENABLED"
    retry_grace_period_seconds = 60
  }

  # 로그아웃은 RevokeToken으로 그 세션만 끊는다(설계 4.4절).
  enable_token_revocation = true

  # 없는 계정도 비밀번호가 틀린 것과 같은 오류를 낸다. API로 만들 때 기본값은 LEGACY(구분됨)다.
  prevent_user_existence_errors = "ENABLED"

  # 세션은 로그인부터 7일 고정이다. 회전해도 처음 7일에서 늘지 않는다.
  access_token_validity  = 1
  id_token_validity      = 1
  refresh_token_validity = 7

  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }

  # 사용자는 자기 액세스 토큰으로 UpdateUserAttributes를 직접 부를 수 있다. 쓰기 속성을 지정하지 않으면
  # 표준 속성을 모두 고칠 수 있어, 이메일(로그인 별칭)을 바꿀 수 있다. email을 빼고 쓰이지 않는 속성 하나만 남긴다.
  # 빈 목록은 "지정하지 않음"과 같아 쓸 수 없다(설계 3.2절).
  #
  # 알려진 남은 위험: 이 제한은 UpdateUserAttributes만 막는다. AdminInitiateAuth로 받은 액세스 토큰에는
  # aws.cognito.signin.user.admin 범위가 들어 있어, 토큰을 가진 사용자는 자기 계정의 ChangePassword·DeleteUser·
  # GlobalSignOut을 IAM 서명 없이 직접 부를 수 있다. 영향은 토큰 주인의 계정에만 미친다.
  # 앱은 토큰을 HttpOnly 쿠키로만 내려 주므로(backend/app/session.py _COOKIE_FLAGS) 페이지 스크립트(XSS)는 읽지 못한다.
  # 사용자가 자기 브라우저에서 쿠키를 꺼내 쓰는 것은 막지 못한다.
  # 설정으로는 막을 수 없다. 리소스 서버와 allowed_oauth_scopes는 관리형 로그인(OAuth)에만 적용되고,
  # AWS 문서("Troubleshoot Amazon Cognito")는 GetUser도 이 범위가 있어야 한다고 하므로, 범위를 빼면 앱이
  # 요청마다 부르는 GetUser도 거절될 것으로 본다(실제로 해 보지는 않았다). 앱 구현 이슈(설계 6절 ④)에서 다룬다
  # (infra/README.md "알려진 남은 위험").
  write_attributes = ["locale"]

  # 관리형 로그인 화면(OAuth)은 쓰지 않는다.
  allowed_oauth_flows_user_pool_client = false
}

# ---------------------------------------------------------------------------
# 태스크 역할 권한(설계 4.7절). 자기 환경의 풀 하나에만 준다.
# GetUser·GetTokensFromRefreshToken·RevokeToken은 토큰이나 클라이언트 ID로 인가하므로 IAM 권한이 필요 없다.
# 사용자 목록 조회, 속성 수정, 가져오기 권한은 앱에 주지 않는다(가져오기 로그용 역할은 import.tf).
# ---------------------------------------------------------------------------

resource "aws_iam_role_policy" "auth" {
  for_each = local.envs

  name = "app-auth"
  role = local.task_role_name[each.key]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "OwnUserPool"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminInitiateAuth",
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminDeleteUser",
        ]
        Resource = aws_cognito_user_pool.app[each.key].arn
      },
    ]
  })
}

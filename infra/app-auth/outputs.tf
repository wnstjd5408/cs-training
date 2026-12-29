# 풀 ID와 클라이언트 ID는 비밀값은 아니지만 저장소·이슈·PR·공개 로그에 옮기지 않는다(MEG-303).
# infra/app/terraform.tfvars(커밋 안 함)의 app_settings에만 넣는다.

output "user_pool_ids" {
  description = "환경별 사용자 풀 ID. 앱 COGNITO_USER_POOL_ID 값이다."
  value       = { for e in var.environments : e => aws_cognito_user_pool.app[e].id }
}

output "client_ids" {
  description = "환경별 앱 클라이언트 ID. 앱 COGNITO_CLIENT_ID 값이다."
  value       = { for e in var.environments : e => aws_cognito_user_pool_client.app[e].id }
}

output "region" {
  description = "사용자 풀 리전. 앱 COGNITO_REGION 값이다."
  value       = var.home_region
}

output "user_import_role_arns" {
  description = "환경별 계정 가져오기 로그 역할 ARN. create-user-import-job의 --cloud-watch-logs-role-arn 값이다. 계정 ID가 들어 있어 저장소·이슈·PR에 옮기지 않는다."
  value       = { for e in var.environments : e => aws_iam_role.user_import[e].arn }
}

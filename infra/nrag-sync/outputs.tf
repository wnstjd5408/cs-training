# 이 값을 GitHub Environment nrag-sync-<env>의 비밀값 AWS_ROLE_ARN에 넣는다.
# 역할 ARN에는 계정 ID가 있어 커밋하거나 이슈·PR에 옮기지 않는다.

output "role_arns" {
  description = "GitHub Environment nrag-sync-<env>의 AWS_ROLE_ARN. 키는 환경(stg, prd)이다."
  value       = { for env, role in aws_iam_role.sync : env => role.arn }
}

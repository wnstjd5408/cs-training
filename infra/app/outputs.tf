# ARN과 저장소 주소에는 계정 ID가 들어 있다. 이슈·PR·공개 로그에 옮기지 않는다.

output "name_servers" {
  description = "도메인 등록업체 화면에 넣을 네임서버 4개"
  value       = aws_route53_zone.main.name_servers
}

output "hostnames" {
  description = "환경별 서비스 주소"
  value       = { for e in var.environments : e => local.hostnames[e] }
}

output "ecr_repository_urls" {
  description = "환경 × 이미지별 ECR 저장소 주소. 키는 <env>-<backend|frontend>."
  value       = { for k, r in aws_ecr_repository.app : k => r.repository_url }
}

output "ecs_cluster_name" {
  description = "ECS 클러스터 이름"
  value       = aws_ecs_cluster.main.name
}

output "ecs_services" {
  description = "환경별 ECS 서비스 이름과 태스크 정의 패밀리"
  value       = { for e in var.environments : e => { service = aws_ecs_service.app[e].name, family = aws_ecs_task_definition.app[e].family } }
}

output "deploy_role_arns" {
  description = "환경별 GitHub 배포 역할. GitHub Environment app-deploy-<env>의 비밀값으로 넣는다."
  value       = { for e, r in aws_iam_role.deploy : e => r.arn }
}

output "app_secret_names" {
  description = "환경별 앱 시크릿 이름. 값은 README 절차로 사람이 넣는다."
  value       = { for e, s in aws_secretsmanager_secret.app : e => s.name }
}

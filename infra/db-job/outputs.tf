# 저장소 주소에는 계정 ID가 들어 있다. 이슈·PR·공개 로그에 옮기지 않는다.

output "ecr_repository_urls" {
  description = "환경별 이미지 저장소 주소"
  value       = { for e, r in aws_ecr_repository.job : e => r.repository_url }
}

output "task_families" {
  description = "환경별 작업 정의 패밀리. run-task --task-definition 값이다."
  value       = { for e, t in aws_ecs_task_definition.job : e => t.family }
}

output "log_group_names" {
  description = "환경별 로그 그룹"
  value       = { for e, g in aws_cloudwatch_log_group.job : e => g.name }
}

output "network_configuration" {
  description = "run-task --network-configuration 값(JSON). 공인 IP는 이미지·시크릿·로그에 닿으려고 붙인다. 들어오는 포트는 없다."
  value = jsonencode({
    awsvpcConfiguration = {
      subnets        = sort(data.aws_subnets.app.ids)
      securityGroups = [data.aws_security_group.db_job.id]
      assignPublicIp = "ENABLED"
    }
  })
}

output "dump_bucket_names" {
  description = "환경별 덤프 버킷 이름. 없으면 비어 있다. 이슈·PR·공개 로그에 옮기지 않는다."
  value       = { for e, b in aws_s3_bucket.dump : e => b.bucket }
}

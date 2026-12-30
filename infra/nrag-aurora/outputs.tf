# ARN에는 계정 ID가 들어 있다. 이슈·PR·공개 로그에 옮기지 않는다.

output "cluster_identifier" {
  description = "클러스터 식별자"
  value       = aws_rds_cluster.nrag.cluster_identifier
}

output "cluster_arn" {
  description = "Data API --resource-arn 값"
  value       = aws_rds_cluster.nrag.arn
}

output "master_secret_arn" {
  description = "RDS가 관리하는 마스터 시크릿. 스키마 적용(infra/nrag-db/)에만 사람이 쓴다."
  value       = aws_rds_cluster.nrag.master_user_secret[0].secret_arn
}

output "db_user_secret_arns" {
  description = "환경별 질의(reader)·동기화(writer) 시크릿. 키는 <kind>-<env>."
  value       = { for k, s in aws_secretsmanager_secret.db_user : k => s.arn }
}

output "alerts_topic_arn" {
  description = "ACU 경보 SNS 토픽. 이메일 구독 확인에 쓴다."
  value       = aws_sns_topic.alerts.arn
}

output "database_names" {
  description = "infra/nrag-db/00_databases.sql로 만들 DB 이름"
  value       = [for e in var.environments : "nrag_${e}"]
}

output "app_db_user_secret_arns" {
  description = "환경별 원본 DB 로그인 역할 시크릿. 키는 <owner|authenticator|backup>-<env>."
  value       = { for k, s in aws_secretsmanager_secret.app_db_user : k => s.arn }
}

output "backup_vault_name" {
  description = "주간 백업이 쌓이는 AWS Backup 볼트"
  value       = aws_backup_vault.weekly.name
}

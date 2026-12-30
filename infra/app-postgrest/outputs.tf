# 저장소 주소에는 계정 ID가 들어 있다. 이슈·PR·공개 로그에 옮기지 않는다.

output "repository_urls" {
  description = "환경별 PostgREST 이미지 저장소 주소"
  value       = { for e, r in aws_ecr_repository.postgrest : e => r.repository_url }
}

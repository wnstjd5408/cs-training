# 앱 태스크의 PostgREST 컨테이너가 쓰는 이미지 저장소와 실행 역할 권한(MEG-364, Aurora 이전 4번).
# 설계: MEG-327 "Aurora 이전 설계 보고서 v1" 4.2절. 컨테이너 자체는 infra/app이 postgrest_image_tags로 켠다.
# 이 폴더는 사람이 로컬에서만 plan·apply한다.
#
# infra/app과 폴더를 나눈 까닭:
# - 켜기 전에 이미지를 올려야 하므로 저장소가 먼저 있어야 한다. 이때 infra/app의 plan은 바뀌지 않는다.
# - infra/app에서 PostgREST를 꺼도 저장소와 권한이 남는다. 함께 지우면 아직 도는 태스크가 바뀔 때 시작하지 못하고,
#   PostgREST가 있던 버전으로 되돌릴 수도 없다.
# 실행 역할은 infra/app이 만들고 여기서는 이름으로 가리켜 정책만 붙인다(infra/app-images와 같은 방식).
# 앱 기반을 지울 때는 이 폴더를 먼저 지운다. 정책이 남아 있으면 역할을 지울 수 없다.

locals {
  envs = toset(var.environments)

  # infra/app/iam.tf의 aws_iam_role.execution과 이름이 같아야 한다.
  execution_role_name = { for e in var.environments : e => "${var.owner}-cs-app-${e}-execution" }
}

# 저장소 이름은 infra/app/ecs.tf와 .github/scripts/ecs_deploy.py가 함께 쓴다.
# 배포 역할에는 이 저장소 권한이 없다. 이미지는 사람이 올리고 배포 워크플로는 바꾸지 않는다.
resource "aws_ecr_repository" "postgrest" {
  for_each = local.envs

  name                 = "${var.owner}-cs-app-${each.key}-postgrest"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }

  tags = {
    Environment = each.key
  }
}

resource "aws_ecr_lifecycle_policy" "postgrest" {
  for_each = local.envs

  repository = aws_ecr_repository.postgrest[each.key].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the latest images for rollback"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 10 }
      action       = { type = "expire" }
    }]
  })
}

data "aws_secretsmanager_secret" "db_authenticator" {
  for_each = local.envs

  name = "${var.owner}-cs-db-authenticator-${each.key}"
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.envs

  name = "app-postgrest"
  role = local.execution_role_name[each.key]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # 로그인 토큰(ecr:GetAuthorizationToken)과 로그 쓰기는 infra/app의 정책 ecs-execution에 있다.
      {
        Sid      = "PullOwnPostgrestImage"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource = aws_ecr_repository.postgrest[each.key].arn
      },
      {
        Sid      = "ReadOwnAuthenticatorSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.db_authenticator[each.key].arn
      },
    ]
  })
}

# 일회성 DB 작업(MEG-363, Aurora 이전 3번): 마이그레이션 적용, 덤프 복원, 대조를 사람이 run-task로 한 번씩 실행한다.
# 설계: MEG-327 "Aurora 이전 설계 보고서 v1" 4.3절·6절 3번. 이미지는 db/Dockerfile, 실행 절차는 infra/README.md "일회성 DB 작업".
# 이 폴더는 사람이 로컬에서만 plan·apply한다. 실행 중인 태스크가 없으면 ECR 저장 공간과 로그 말고는 과금이 없다.
#
# infra/app과 폴더를 나눈 까닭: 앱 기반의 plan·apply에 이 변경이 섞이지 않고, 앱을 건드리지 않고 지울 수 있다.
# infra/app이 만든 VPC 서브넷·보안 그룹·ECS 클러스터와 infra/nrag-aurora가 만든 클러스터·시크릿은 이름으로 가리킨다.
#
# ECS 서비스와 예약은 두지 않는다. 배포 워크플로의 역할(<owner>-cs-app-<env>-deploy)에는 ecs:RunTask가 없고
# 이 폴더의 역할을 넘길(iam:PassRole) 권한도 없어 이 작업을 실행하지 못한다.
# 정책은 jsonencode로 쓴다. 모의 공급자 시험(tests/)이 내용을 읽어 확인한다.

locals {
  name = "${var.owner}-cs-db-job"
  envs = toset(var.environments)

  # 작업이 쓰는 DB 역할. authenticator(PostgREST용)와 마스터 시크릿은 쓰지 않는다. 키는 "<env>-<kind>".
  secrets = {
    for pair in setproduct(var.environments, ["owner", "backup"]) :
    "${pair[0]}-${pair[1]}" => { env = pair[0], kind = pair[1] }
  }
}

data "aws_rds_cluster" "main" {
  cluster_identifier = "${var.owner}-nrag-aurora"
}

data "aws_secretsmanager_secret" "db" {
  for_each = local.secrets

  name = "${var.owner}-cs-db-${each.value.kind}-${each.value.env}"
}

data "aws_vpc" "main" {
  filter {
    name   = "tag:Name"
    values = ["${var.owner}-nrag-aurora"]
  }
}

# 앱 서브넷(인터넷 경로 있음). DB 서브넷에는 인터넷 경로가 없어 이미지·시크릿·로그에 닿지 못한다.
data "aws_subnets" "app" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.main.id]
  }

  filter {
    name   = "tag:Name"
    values = ["${var.owner}-cs-app-app-0", "${var.owner}-cs-app-app-1"]
  }
}

# ---------------------------------------------------------------------------
# 네트워크: 보안 그룹과 5432 규칙은 infra/app/network.tf가 만들었다(MEG-358). 그룹에는 들어오는 규칙이 없다.
# 여기서는 나가는 443 하나만 더한다: ECR·S3(이미지 계층)·Secrets Manager·CloudWatch Logs.
# 그룹의 이름·설명은 그 폴더가 가진다. 이 폴더에 들어오는 규칙을 넣지 않는다.
# ---------------------------------------------------------------------------

data "aws_security_group" "db_job" {
  name   = "${var.owner}-cs-app-db-job"
  vpc_id = data.aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = data.aws_security_group.db_job.id
  description       = "HTTPS to ECR, Secrets Manager and CloudWatch Logs"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

# ---------------------------------------------------------------------------
# 이미지와 로그
# ---------------------------------------------------------------------------

resource "aws_ecr_repository" "job" {
  for_each = local.envs

  name                 = "${local.name}-${each.key}"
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

resource "aws_ecr_lifecycle_policy" "job" {
  for_each = local.envs

  repository = aws_ecr_repository.job[each.key].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the latest images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 10 }
      action       = { type = "expire" }
    }]
  })
}

resource "aws_cloudwatch_log_group" "job" {
  for_each = local.envs

  name              = "/ecs/${local.name}-${each.key}"
  retention_in_days = var.log_retention_days

  tags = {
    Environment = each.key
  }
}

# ---------------------------------------------------------------------------
# 실행 역할: ECS가 이미지를 받고, 로그를 쓰고, 자기 환경의 DB 시크릿 두 개를 컨테이너에 넣을 때 쓴다.
# 태스크 역할은 데이터를 옮기는 동안에만 있다(dump.tf). 그 밖에는 컨테이너 안에 AWS 자격증명이 없다.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "execution" {
  for_each = local.envs

  name                 = "${local.name}-${each.key}-execution"
  description          = "One-off DB job for CS Training ${each.key}: pull image, write logs, read own DB secrets (MEG-363)"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.envs

  name = "db-job-execution"
  role = aws_iam_role.execution[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # GetAuthorizationToken은 리소스를 지정할 수 없다.
      {
        Sid      = "EcrToken"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Sid      = "PullOwnImage"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource = aws_ecr_repository.job[each.key].arn
      },
      {
        Sid      = "WriteOwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.job[each.key].arn}:*"
      },
      {
        Sid      = "ReadOwnDbSecrets"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = [for kind in ["owner", "backup"] : data.aws_secretsmanager_secret.db["${each.key}-${kind}"].arn]
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# 작업 정의. 명령은 run-task의 containerOverrides로 준다. 주지 않으면 아무것도 바꾸지 않는 status다.
# 하나로 두어 status·verify에도 owner 비밀번호가 들어간다. 덤프 읽기 권한(dump.tf)도
# 모든 명령에 들어간다. 이전 기간에만 쓰고 지우므로 읽기용과 쓰기용으로 나누지 않는다.
# ---------------------------------------------------------------------------

resource "aws_ecs_task_definition" "job" {
  for_each = local.envs

  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = contains(local.dump_envs, each.key) ? aws_iam_role.task[each.key].arn : null

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name         = "db-job"
    image        = "${aws_ecr_repository.job[each.key].repository_url}:${var.image_tag}"
    essential    = true
    command      = ["status"]
    portMappings = []

    # DUMP_BUCKET이 있으면 load와 verify <파일>이 버킷에서 파일을 받는다(db/job/db-job.sh).
    environment = concat([
      { name = "DB_ENV", value = each.key },
      { name = "DB_HOST", value = data.aws_rds_cluster.main.endpoint },
      ], [
      for item in [
        { name = "AWS_REGION", value = var.home_region },
        { name = "DUMP_BUCKET", value = lookup(local.dump_buckets, each.key, "") },
      ] : item if contains(local.dump_envs, each.key)
    ])

    # 값은 사람이 infra/nrag-db/set-password.ps1로 넣는다. 키가 없으면 ECS가 태스크를 시작하지 않는다.
    secrets = [
      { name = "DB_OWNER_PASSWORD", valueFrom = "${data.aws_secretsmanager_secret.db["${each.key}-owner"].arn}:password::" },
      { name = "DB_BACKUP_PASSWORD", valueFrom = "${data.aws_secretsmanager_secret.db["${each.key}-backup"].arn}:password::" },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.job[each.key].name
        awslogs-region        = var.home_region
        awslogs-stream-prefix = "job"
      }
    }
  }])

  tags = {
    Environment = each.key
  }
}

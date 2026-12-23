# 실행: ECR, ECS 클러스터·서비스·태스크 정의, 로그, 앱 시크릿(분할안 1절, 2절 7·11·13번).
#
# 한 태스크에 컨테이너 두 개를 둔다. nginx(frontend 이미지, 8080)가 화면을 내보내고 /api/*와 /health를
# 같은 태스크의 FastAPI(backend 이미지, 127.0.0.1:8000)로 넘긴다.
#
# 서비스가 쓰는 태스크 정의 버전과 태스크 수는 배포 워크플로(분할안 6번)만 바꾼다. Terraform은 처음 만들 때만 정하고
# 그 뒤 차이는 무시한다(lifecycle.ignore_changes). Terraform이 환경변수 등을 바꾸면 같은 패밀리에 새 버전을 만들 뿐이고,
# 다음 배포 때 워크플로가 최신 버전을 바탕으로 이미지만 바꿔 등록한다.

locals {
  name       = "${var.owner}-cs-app"
  envs       = toset(var.environments)
  nginx_port = 8080
  api_port   = 8000

  components = ["backend", "frontend"]
  repos = {
    for pair in setproduct(var.environments, local.components) :
    "${pair[0]}-${pair[1]}" => { env = pair[0], component = pair[1] }
  }

  # stg는 비밀번호로 막고, prd는 열어 둔다(D-083).
  site_access = {
    stg = "password"
    prd = "public"
  }

  # 이 폴더가 정하는 백엔드 환경변수. var.app_settings로는 덮을 수 없다(variables.tf 검사).
  fixed_backend_env = {
    for env in var.environments : env => {
      APP_ENV          = env
      AI_AUTH_MODE     = "task_role" # D-082
      ALLOWED_ORIGINS  = "https://${local.hostnames[env]}"
      BEDROCK_REGION   = var.bedrock_region
      BEDROCK_MODEL_ID = "global.${var.bedrock_model_id}"
      NRAG_REGION      = var.home_region
      NRAG_DATABASE    = "nrag_${env}"
      NRAG_CLUSTER_ARN = data.aws_rds_cluster.nrag.arn
      NRAG_SECRET_ARN  = data.aws_secretsmanager_secret.nrag_reader[env].arn
    }
  }

  # 앱 시크릿(값은 사람이 넣는다)의 JSON 키. ECS는 키가 없으면 태스크를 시작하지 않는다.
  # 그래서 이름을 더할 때는 시크릿에 값을 먼저 넣고 apply한 뒤 배포한다(infra/README.md "앱 기반" 5단계).
  backend_secret_keys  = ["SUPABASE_SECRET_KEY", "SESSION_SIGNING_KEY"]
  frontend_secret_keys = { stg = ["SITE_PASSWORD", "SITE_BYPASS_TOKEN"], prd = [] }
}

# ---------------------------------------------------------------------------
# ECR: 환경 × 이미지(backend, frontend)마다 저장소 하나. 환경별로 나눠 stg 배포 역할이 prd 이미지를 올리지 못하게 한다.
# 태그는 커밋 SHA이고 덮어쓰지 못한다.
# ---------------------------------------------------------------------------

resource "aws_ecr_repository" "app" {
  for_each = local.repos

  name                 = "${var.owner}-cs-app-${each.key}"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }

  tags = {
    Environment = each.value.env
  }
}

# 배포 한 번에 이미지가 하나씩 쌓인다고 보고 보관 수를 정했다. 빌드가 출처 증명(provenance) 등을 함께 올리면
# 배포 한 번에 여러 개가 쌓여 되돌릴 수 있는 배포 수가 줄어든다. 배포 워크플로(6번 이슈)에서 확인한다.
resource "aws_ecr_lifecycle_policy" "app" {
  for_each = local.repos

  repository = aws_ecr_repository.app[each.key].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the latest images for rollback"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = var.ecr_keep_images
      }
      action = { type = "expire" }
    }]
  })
}

# ---------------------------------------------------------------------------
# 클러스터·로그
# ---------------------------------------------------------------------------

resource "aws_ecs_cluster" "main" {
  name = local.name

  # Container Insights는 따로 과금된다. 기본 지표(CPU·메모리)로 시작한다.
  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

resource "aws_cloudwatch_log_group" "app" {
  for_each = local.envs

  name              = "/ecs/${local.name}-${each.key}"
  retention_in_days = var.log_retention_days

  tags = {
    Environment = each.key
  }
}

# ---------------------------------------------------------------------------
# 앱 시크릿: 환경마다 하나(JSON). 값은 사람이 README 절차로 넣는다. 상태 파일에 값을 남기지 않으려고 시크릿 버전은 만들지 않는다.
# ---------------------------------------------------------------------------

resource "aws_secretsmanager_secret" "app" {
  for_each = local.envs

  name                    = "${local.name}-${each.key}"
  description             = "CS Training app secrets for ${each.key} (MEG-345). JSON keys are listed in infra/README.md."
  recovery_window_in_days = 7

  tags = {
    Environment = each.key
  }
}

# 노트 의미 검색(MEG-306): 클러스터와 질의(reader) 시크릿은 infra/nrag-aurora가 만든다. 이름으로 찾아 ARN만 읽는다.
data "aws_rds_cluster" "nrag" {
  cluster_identifier = "${var.owner}-nrag-aurora"
}

data "aws_secretsmanager_secret" "nrag_reader" {
  for_each = local.envs

  name = "${var.owner}-nrag-reader-${each.key}"
}

# ---------------------------------------------------------------------------
# 태스크 정의·서비스
# ---------------------------------------------------------------------------

resource "aws_ecs_task_definition" "app" {
  for_each = local.envs

  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = aws_iam_role.task[each.key].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name      = "backend"
      image     = "${aws_ecr_repository.app["${each.key}-backend"].repository_url}:bootstrap"
      essential = true

      # 포트를 등록하지 않는다. nginx만 127.0.0.1:8000으로 부르고 ALB·보안 그룹은 8000을 모른다.
      portMappings = []

      environment = [
        for k, v in merge(lookup(var.app_settings, each.key, {}), local.fixed_backend_env[each.key]) : { name = k, value = v }
      ]
      secrets = [
        for k in local.backend_secret_keys : { name = k, valueFrom = "${aws_secretsmanager_secret.app[each.key].arn}:${k}::" }
      ]

      healthCheck = {
        command     = ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${local.api_port}/api/health')"]
        interval    = 15
        timeout     = 5
        retries     = 3
        startPeriod = 30
      }

      # 분할안 2절 7번: 교체할 때 실행 중인 요청이 끝날 시간을 준다(Fargate 최대 120초).
      stopTimeout = 120

      readonlyRootFilesystem = false

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.app[each.key].name
          awslogs-region        = var.home_region
          awslogs-stream-prefix = "backend"
        }
      }
    },
    {
      name      = "frontend"
      image     = "${aws_ecr_repository.app["${each.key}-frontend"].repository_url}:bootstrap"
      essential = true

      portMappings = [{ containerPort = local.nginx_port, protocol = "tcp" }]

      environment = [
        { name = "API_UPSTREAM", value = "http://127.0.0.1:${local.api_port}" },
        { name = "SITE_ACCESS", value = local.site_access[each.key] },
      ]
      secrets = [
        for k in local.frontend_secret_keys[each.key] : { name = k, valueFrom = "${aws_secretsmanager_secret.app[each.key].arn}:${k}::" }
      ]

      # nginx는 시작할 때 백엔드를 찾지 않지만, 백엔드가 준비되기 전에 ALB가 트래픽을 보내지 않게 순서를 둔다.
      dependsOn = [{ containerName = "backend", condition = "HEALTHY" }]

      healthCheck = {
        command     = ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:${local.nginx_port}/health"]
        interval    = 15
        timeout     = 5
        retries     = 3
        startPeriod = 15
      }

      stopTimeout = 120

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.app[each.key].name
          awslogs-region        = var.home_region
          awslogs-stream-prefix = "frontend"
        }
      }
    },
  ])

  tags = {
    Environment = each.key
  }
}

resource "aws_ecs_service" "app" {
  for_each = local.envs

  name            = "${local.name}-${each.key}"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.app[each.key].arn
  launch_type     = "FARGATE"

  # 처음에는 0개다. 첫 이미지를 올린 뒤 배포 워크플로가 1개로 올린다. stg는 쓰지 않을 때 0개로 둘 수 있다.
  desired_count = 0

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  # 실패한 배포는 멈추지만 자동으로 되돌리지 않는다(분할안 2절 14번).
  deployment_circuit_breaker {
    enable   = true
    rollback = false
  }

  health_check_grace_period_seconds = 60

  # 사람 결정 3: 공인 IP가 있는 앱 전용 서브넷. 들어오는 연결은 보안 그룹이 ALB에서 온 것만 받는다.
  network_configuration {
    subnets          = aws_subnet.app[*].id
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app[each.key].arn
    container_name   = "frontend"
    container_port   = local.nginx_port
  }

  # ECS Exec는 켜지 않는다. 켜면 태스크 안에서 시크릿과 우회 값(nginx 설정)을 볼 수 있다.
  enable_execute_command = false

  propagate_tags = "SERVICE"

  tags = {
    Environment = each.key
  }

  depends_on = [aws_lb_listener_rule.app]

  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }
}

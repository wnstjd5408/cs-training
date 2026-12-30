# 실행: ECR, ECS 클러스터·서비스·태스크 정의, 로그, 앱 시크릿(분할안 1절, 2절 7·11·13번).
#
# 한 태스크에 컨테이너 두 개를 둔다. nginx(frontend 이미지, 8080)가 화면을 내보내고 /api/*와 /health를
# 같은 태스크의 FastAPI(backend 이미지, 127.0.0.1:8000)로 넘긴다.
# var.postgrest_image_tags에 적은 환경에는 PostgREST(127.0.0.1:3000)를 하나 더 두고, 앱의 DB 요청을 그쪽으로 보낸다(MEG-364).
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

  # PostgREST(MEG-364, MEG-327 설계 4.2절). 아래 값은 모두 127.0.0.1에서만 쓴다. 포트를 등록하거나 보안 그룹에 열지 않는다.
  postgrest_envs       = toset(keys(var.postgrest_image_tags))
  postgrest_port       = 3000
  postgrest_admin_port = 3001

  # 켠 환경의 백엔드에만 더하는 값. 앱은 둘 중 하나만 있으면 시작하지 않으므로 컨테이너와 함께 켜고 끈다.
  # DB_REST_URL을 app_settings로 받지 않는 까닭도 같다.
  postgrest_backend_env = { for env in local.postgrest_envs : env => {
    DB_REST_URL = "http://127.0.0.1:${local.postgrest_port}"
  } }
  postgrest_backend_secret_keys = { for env in local.postgrest_envs : env => ["DB_REST_JWT"] }

  # AUTH_PROVIDER = "cognito"인 환경(MEG-367). 기본은 비어 있다.
  cognito_envs = toset([for env in var.environments : env if try(var.app_settings[env].AUTH_PROVIDER, "") == "cognito"])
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

# PostgREST(MEG-364): 저장소와 실행 역할 권한은 infra/app-postgrest가, 시크릿은 infra/nrag-aurora가 만든다. 켠 환경에서만 찾는다.
# 이미지를 올리지 않은 태그로 켜면 여기서 plan이 멈춘다.
data "aws_ecr_image" "postgrest" {
  for_each = local.postgrest_envs

  repository_name = "${local.name}-${each.key}-postgrest"
  image_tag       = var.postgrest_image_tags[each.key]
}

data "aws_secretsmanager_secret" "db_authenticator" {
  for_each = local.postgrest_envs

  name = "${var.owner}-cs-db-authenticator-${each.key}"
}

# Cognito(MEG-367): ID만 봐서는 어느 환경의 풀인지 알 수 없다. cognito를 켠 환경에서만 풀과 클라이언트를 찾아
# 이름이 infra/app-auth/main.tf의 규칙(<owner>-cs-app-<env>, <owner>-cs-app-<env>-backend)과 다르면 plan을 멈춘다.
data "aws_cognito_user_pool" "app" {
  for_each = local.cognito_envs

  user_pool_id = var.app_settings[each.key].COGNITO_USER_POOL_ID

  lifecycle {
    postcondition {
      condition     = self.name == "${local.name}-${each.key}"
      error_message = "${each.key}의 COGNITO_USER_POOL_ID가 이 환경의 사용자 풀이 아니다(infra/app-auth의 user_pool_ids 출력에서 ${each.key} 값을 쓴다)."
    }
  }
}

data "aws_cognito_user_pool_client" "app" {
  for_each = local.cognito_envs

  user_pool_id = var.app_settings[each.key].COGNITO_USER_POOL_ID
  client_id    = var.app_settings[each.key].COGNITO_CLIENT_ID

  lifecycle {
    postcondition {
      condition     = self.name == "${local.name}-${each.key}-backend"
      error_message = "${each.key}의 COGNITO_CLIENT_ID가 이 환경의 앱 클라이언트가 아니다(infra/app-auth의 client_ids 출력에서 ${each.key} 값을 쓴다)."
    }
  }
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

  container_definitions = jsonencode(concat([
    merge({
      name      = "backend"
      image     = "${aws_ecr_repository.app["${each.key}-backend"].repository_url}:bootstrap"
      essential = true

      # 포트를 등록하지 않는다. nginx만 127.0.0.1:8000으로 부르고 ALB·보안 그룹은 8000을 모른다.
      portMappings = []

      environment = [
        for k, v in merge(
          lookup(var.app_settings, each.key, {}), local.fixed_backend_env[each.key], lookup(local.postgrest_backend_env, each.key, {})
        ) : { name = k, value = v }
      ]
      secrets = [
        for k in concat(local.backend_secret_keys, lookup(local.postgrest_backend_secret_keys, each.key, [])) : { name = k, valueFrom = "${aws_secretsmanager_secret.app[each.key].arn}:${k}::" }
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
      # PostgREST가 DB에 붙은 뒤에 앱을 시작한다. 끌 때는 ECS가 순서를 거꾸로 해서 앱이 먼저 끝난다.
      { for k, v in { dependsOn = [{ containerName = "postgrest", condition = "HEALTHY" }] } : k => v if contains(local.postgrest_envs, each.key) }
    ),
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
    ], [
    # PostgREST(MEG-364): 켠 환경에만 있다. 이미지는 db/postgrest/Dockerfile이고 사람이 올린다.
    for env in local.postgrest_envs : {
      name  = "postgrest"
      image = "${local.account_id}.dkr.ecr.${var.home_region}.amazonaws.com/${data.aws_ecr_image.postgrest[env].repository_name}:${data.aws_ecr_image.postgrest[env].image_tag}"

      # 죽으면 태스크 전체를 바꾼다. 앱은 PostgREST 없이는 503만 준다.
      essential    = true
      portMappings = []

      # 접속 정보는 libpq 변수로 준다. 접속 문자열을 만들지 않으므로 비밀번호에 특수문자가 있어도 깨지지 않는다.
      environment = [for k, v in {
        PGHOST        = data.aws_rds_cluster.nrag.endpoint
        PGDATABASE    = "cs_${env}"
        PGUSER        = "cs_authenticator_${env}"
        PGSSLMODE     = "verify-full"
        PGSSLROOTCERT = "/rds-ca.pem" # db/postgrest/Dockerfile

        PGRST_SERVER_HOST       = "127.0.0.1" # 관리 포트도 이 주소를 따른다
        PGRST_SERVER_PORT       = tostring(local.postgrest_port)
        PGRST_ADMIN_SERVER_PORT = tostring(local.postgrest_admin_port)

        # 익명 역할(PGRST_DB_ANON_ROLE)은 두지 않는다. 토큰이 없는 요청은 401이다.
        PGRST_DB_SCHEMAS   = "public"
        PGRST_OPENAPI_MODE = "disabled"
        PGRST_DB_MAX_ROWS  = "1000" # 줄이면 사전 용어가 오류 없이 빠진다

        # 풀 10개에 스키마 변경 알림용 연결 1개를 더해 태스크마다 11개를 쓴다. 대기 3초는 앱의 읽기 제한 5초보다 짧아야 한다.
        PGRST_DB_POOL                     = "10"
        PGRST_DB_POOL_ACQUISITION_TIMEOUT = "3"

        # 기본값 error는 5xx가 난 요청의 주소와 조회 조건(사용자 ID 등)을 남긴다. crit도 시작과 접속 실패는 남긴다.
        PGRST_LOG_LEVEL = "crit"
      } : { name = k, value = v }]

      secrets = [
        { name = "PGPASSWORD", valueFrom = "${data.aws_secretsmanager_secret.db_authenticator[env].arn}:password::" },
        { name = "PGRST_JWT_SECRET", valueFrom = "${aws_secretsmanager_secret.app[env].arn}:PGRST_JWT_SECRET::" },
      ]

      # --ready는 DB가 끊겨도 실패한다. 잠깐 끊겼다고 태스크를 바꾸지 않도록 30초 간격으로 10번(약 5분, ECS의 최대 횟수) 봐준다.
      # 프로세스가 죽으면 이 확인과 상관없이 essential이 바로 태스크를 바꾼다. 첫 확인이 30초 뒤라 배포가 그만큼 길어진다.
      healthCheck = {
        command  = ["CMD", "/bin/postgrest", "--ready"]
        interval = 30
        timeout  = 5
        retries  = 10
      }

      stopTimeout            = 120
      readonlyRootFilesystem = true

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.app[env].name
          awslogs-region        = var.home_region
          awslogs-stream-prefix = "postgrest"
        }
      }
    } if env == each.key
  ]))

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

  # PostgREST를 켠 환경은 세 컨테이너가 차례로 시작해 ALB가 정상으로 볼 때까지 80초쯤 걸릴 수 있다(MEG-364, 계산값).
  # 60초면 그 전에 태스크가 바뀔 수 있어 늘린다. 이 값만 바꾸면 새 배포는 생기지 않는다.
  health_check_grace_period_seconds = contains(local.postgrest_envs, each.key) ? 180 : 60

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

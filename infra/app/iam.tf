# 역할: 환경마다 실행 역할, 태스크 역할, GitHub 배포 역할 세 개(분할안 2절 3·4·13번, 3-1절 5번).
# IAM 역할 description은 한글을 받지 않는다(MEG-100).
# 정책은 jsonencode로 쓴다. tests/의 모의 공급자 시험이 정책 내용을 읽어 경계를 확인한다
# (aws_iam_policy_document 데이터 소스는 모의 공급자에서 임의 문자열이 된다).

locals {
  account_id = data.aws_caller_identity.current.account_id
  oidc_host  = "token.actions.githubusercontent.com"

  # 생성 모델은 글로벌 추론 프로필로 부른다. infra/vercel-oidc/main.tf의 세 문장과 같다.
  profile_arn     = "arn:aws:bedrock:${var.bedrock_region}:${local.account_id}:inference-profile/global.${var.bedrock_model_id}"
  regional_fm_arn = "arn:aws:bedrock:${var.bedrock_region}::foundation-model/${var.bedrock_model_id}"
  global_fm_arn   = "arn:aws:bedrock:::foundation-model/${var.bedrock_model_id}"
  titan_arn       = "arn:aws:bedrock:${var.home_region}::foundation-model/${var.nrag_embedding_model_id}"
  # AWS가 소유한 웹 검색 도구다. 리전은 도쿄로 고정한다(PRD D14). 앱도 코드의 상수로 도쿄만 부른다.
  web_search_arn = "arn:aws:bedrock-agentcore:ap-northeast-1:aws:tool/web-search.v1"

  deploy_environment = { for e in var.environments : e => "app-deploy-${e}" }

  # 환경별 태스크 정의 패밀리(ecs.tf의 family와 같다). 배포 역할은 자기 패밀리에만 등록하고 그 버전만 서비스에 올린다.
  task_family_arn = { for e in var.environments : e => "arn:aws:ecs:${var.home_region}:${local.account_id}:task-definition/${local.name}-${e}:*" }
}

data "aws_caller_identity" "current" {}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://${local.oidc_host}"
}

# ---------------------------------------------------------------------------
# ECS가 맡는 역할의 신뢰 정책.
# 태스크 역할에는 AWS 문서 예시대로 이 계정 ECS 리소스만 맡게 하는 조건(aws:SourceAccount·SourceArn)을 건다.
# 실행 역할 문서 예시에는 조건이 없다. 조건을 걸었을 때 ECS가 값을 보내는지 확인하지 못해 예시대로 둔다.
# 다른 계정이 이 역할을 쓰려면 이 계정의 iam:PassRole이 필요하다.
# ---------------------------------------------------------------------------

locals {
  ecs_execution_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })

  ecs_task_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
        ArnLike      = { "aws:SourceArn" = "arn:aws:ecs:${var.home_region}:${local.account_id}:*" }
      }
    }]
  })
}

# ---------------------------------------------------------------------------
# 실행 역할: 이미지 받기, 로그 쓰기, 앱 시크릿 읽기(ECS가 컨테이너에 넣는다). 앱 코드는 이 역할을 쓰지 않는다.
# PostgREST 이미지와 DB 비밀번호 시크릿 권한은 infra/app-postgrest가 따로 붙인다(정책 app-postgrest, MEG-364).
# 역할 이름을 바꾸거나 경로(path)를 넣으면 infra/app-postgrest의 execution_role_name도 함께 바꾼다.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "execution" {
  for_each = local.envs

  name                 = "${local.name}-${each.key}-execution"
  description          = "ECS task execution for CS Training ${each.key}: pull images, write logs, read app secrets (MEG-345)"
  assume_role_policy   = local.ecs_execution_trust
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.envs

  name = "ecs-execution"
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
        Sid      = "PullOwnImages"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource = [for c in local.components : aws_ecr_repository.app["${each.key}-${c}"].arn]
      },
      {
        Sid      = "WriteOwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.app[each.key].arn}:*"
      },
      {
        Sid      = "ReadOwnAppSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.app[each.key].arn
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# 태스크 역할: 앱(FastAPI)이 AI_AUTH_MODE=task_role로 쓴다(D-082). nginx 컨테이너도 같은 역할을 받지만 AWS를 부르지 않는다.
# 이미지 버킷 권한은 infra/app-images가 이 역할에 따로 붙인다(정책 app-images, MEG-349). DB 권한은 MEG-327에서 더한다.
# Cognito 사용자 풀 권한은 infra/app-auth가 따로 붙인다(정책 app-auth, MEG-354).
# 역할 이름을 바꾸거나 경로(path)를 넣으면 infra/app-images의 task_role_name·task_role_arn, infra/app-auth의 task_role_name도 함께 바꾼다.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "task" {
  for_each = local.envs

  name                 = "${local.name}-${each.key}-task"
  description          = "CS Training ${each.key} app: Bedrock and note search (MEG-345, D-082)"
  assume_role_policy   = local.ecs_task_trust
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "task" {
  for_each = local.envs

  name = "app-runtime"
  role = aws_iam_role.task[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # 글로벌 추론 프로필 호출에 필요한 3문장. 모델 문장은 이 추론 프로필을 거칠 때만 허용한다.
      {
        Sid       = "InferenceProfile"
        Effect    = "Allow"
        Action    = "bedrock:InvokeModel"
        Resource  = local.profile_arn
        Condition = { StringEquals = { "aws:RequestedRegion" = var.bedrock_region } }
      },
      {
        Sid      = "RegionalModel"
        Effect   = "Allow"
        Action   = "bedrock:InvokeModel"
        Resource = local.regional_fm_arn
        Condition = { StringEquals = {
          "aws:RequestedRegion"         = var.bedrock_region
          "bedrock:InferenceProfileArn" = local.profile_arn
        } }
      },
      {
        Sid      = "GlobalModel"
        Effect   = "Allow"
        Action   = "bedrock:InvokeModel"
        Resource = local.global_fm_arn
        Condition = { StringEquals = {
          "aws:RequestedRegion"         = "unspecified"
          "bedrock:InferenceProfileArn" = local.profile_arn
        } }
      },
      # 노트 의미 검색(MEG-306): 자기 환경의 질의(reader) 시크릿만. 동기화(writer) 시크릿은 주지 않는다.
      {
        Sid      = "NragDataApiQuery"
        Effect   = "Allow"
        Action   = "rds-data:ExecuteStatement"
        Resource = data.aws_rds_cluster.nrag.arn
      },
      {
        Sid      = "NragQuerySecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.nrag_reader[each.key].arn
      },
      {
        Sid       = "NragTitanEmbedding"
        Effect    = "Allow"
        Action    = "bedrock:InvokeModel"
        Resource  = local.titan_arn
        Condition = { StringEquals = { "aws:RequestedRegion" = var.home_region } }
      },
      # CS Agent 웹 검색(MEG-388). 켜고 끄는 것은 CS_AGENT_WEB_SEARCH_ENABLED가 맡는다.
      {
        Sid      = "AgentWebSearch"
        Effect   = "Allow"
        Action   = "bedrock-agentcore:InvokeWebSearch"
        Resource = local.web_search_arn
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# GitHub 배포 역할: 이 저장소의 GitHub Environment app-deploy-<env>에서 온 토큰만 받는다.
# 어느 브랜치가 그 Environment를 쓸 수 있는지는 GitHub의 배포 브랜치 규칙이 정한다(stg는 staging, prd는 main).
# Environment와 규칙을 먼저 만들고 이 역할을 적용한다. 없는 Environment는 워크플로가 가리키는 순간 보호 없이 생긴다.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "deploy" {
  for_each = local.envs

  name        = "${local.name}-${each.key}-deploy"
  description = "GitHub Actions deploy for CS Training ${each.key} (environment ${local.deploy_environment[each.key]}, MEG-345)"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github.arn }
      Condition = { StringEquals = {
        "${local.oidc_host}:aud" = "sts.amazonaws.com"
        "${local.oidc_host}:sub" = "repo:${var.github_subject_repository}:environment:${local.deploy_environment[each.key]}"
      } }
    }]
  })
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "deploy" {
  for_each = local.envs

  name = "app-deploy"
  role = aws_iam_role.deploy[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "EcrToken"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      # 자기 환경의 저장소에만 올린다. 태그는 덮어쓸 수 없다(IMMUTABLE).
      {
        Sid    = "PushOwnImages"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:CompleteLayerUpload",
          "ecr:DescribeImages",
          "ecr:GetDownloadUrlForLayer",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart",
        ]
        Resource = [for c in local.components : aws_ecr_repository.app["${each.key}-${c}"].arn]
      },
      # 조회와 목록(되돌리기용)은 리소스를 지정할 수 없다.
      {
        Sid      = "ReadTaskDefinitions"
        Effect   = "Allow"
        Action   = ["ecs:DescribeTaskDefinition", "ecs:ListTaskDefinitions"]
        Resource = "*"
      },
      # 등록은 자기 환경 패밀리에만 한다(서비스 권한 참조의 RegisterTaskDefinition 리소스 task-definition).
      {
        Sid      = "RegisterOwnFamily"
        Effect   = "Allow"
        Action   = "ecs:RegisterTaskDefinition"
        Resource = local.task_family_arn[each.key]
      },
      # 기존 태스크 정의를 복사해 등록하면 태그도 함께 넘어간다. 등록할 때 붙는 태그만 허용한다.
      {
        Sid       = "TagOnRegister"
        Effect    = "Allow"
        Action    = "ecs:TagResource"
        Resource  = local.task_family_arn[each.key]
        Condition = { StringEquals = { "ecs:CreateAction" = "RegisterTaskDefinition" } }
      },
      {
        Sid      = "DescribeOwnService"
        Effect   = "Allow"
        Action   = "ecs:DescribeServices"
        Resource = aws_ecs_service.app[each.key].id
      },
      # 자기 서비스에는 자기 패밀리 버전만 올린다. 태스크 수만 바꾸는 요청에는 태스크 정의가 없어 IfExists를 쓴다.
      {
        Sid       = "UpdateOwnService"
        Effect    = "Allow"
        Action    = "ecs:UpdateService"
        Resource  = aws_ecs_service.app[each.key].id
        Condition = { ArnLikeIfExists = { "ecs:task-definition" = local.task_family_arn[each.key] } }
      },
      # 새 태스크 정의에 자기 환경의 실행·태스크 역할만 넣을 수 있다.
      {
        Sid       = "PassOwnRoles"
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = [aws_iam_role.execution[each.key].arn, aws_iam_role.task[each.key].arn]
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
    ]
  })
}

# MEG-306 노트 동기화 작업(GitHub Actions)이 맡는 역할. 환경(stg·prd)마다 하나다.
# 설계: MEG-306 Aurora 아키텍처 설계 v0.3 4.2절·5절. 이 폴더는 사람이 로컬에서만 plan·apply한다.
# Infra CD는 infra/*.tf만 적용하고, CD의 apply 역할에는 IAM 쓰기 권한이 없다.
#
# 모두 이름으로 찾아 ARN만 읽는다. 아래가 먼저 있어야 plan이 된다.
# - GitHub OIDC 공급자: infra/github-oidc
# - 클러스터 <owner>-nrag-aurora, 시크릿 <owner>-nrag-writer-<env>: infra/nrag-aurora
#
# 경계(A8):
# - 각 역할은 자기 환경의 동기화(writer) 시크릿만 읽는다. 질의(reader) 시크릿과 다른 환경 시크릿은 없다.
# - 신뢰 정책은 이 저장소의 GitHub Environment nrag-sync-<env>에서 온 토큰만 받는다.
#   어느 브랜치에서 그 Environment를 쓸 수 있는지는 GitHub의 배포 브랜치 규칙이 정한다(사람이 설정).
#   이 폴더를 적용하기 전에 두 Environment와 규칙을 먼저 만든다. 없는 Environment는 워크플로가
#   가리키는 순간 보호 없이 생기므로, 규칙 없이 역할부터 두면 아무 브랜치나 이 역할을 맡는다.

locals {
  oidc_host = "token.actions.githubusercontent.com"
  envs      = toset(var.environments)
  titan_arn = "arn:aws:bedrock:${var.nrag_region}::foundation-model/${var.nrag_embedding_model_id}"
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://${local.oidc_host}"
}

data "aws_rds_cluster" "nrag" {
  cluster_identifier = "${var.owner}-nrag-aurora"
}

data "aws_secretsmanager_secret" "writer" {
  for_each = local.envs

  name = "${var.owner}-nrag-writer-${each.key}"
}

data "aws_iam_policy_document" "trust" {
  for_each = local.envs

  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:sub"
      values   = ["repo:${var.github_subject_repository}:environment:nrag-sync-${each.key}"]
    }
  }
}

# IAM 역할 description은 한글을 받지 않는다(MEG-100). 한글을 쓰면 apply의 CreateRole에서 실패한다.
resource "aws_iam_role" "sync" {
  for_each = local.envs

  name                 = "${var.owner}-nrag-sync-${each.key}"
  description          = "NRAG note sync for ${each.key} (GitHub Actions environment nrag-sync-${each.key}, MEG-306)"
  assume_role_policy   = data.aws_iam_policy_document.trust[each.key].json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "sync" {
  for_each = local.envs

  # 키 목록 읽기와 행 추가·삭제. 트랜잭션은 쓰지 않는다(없는 문단만 넣고 사라진 문단만 지워 다시 실행해도 같다).
  statement {
    sid       = "DataApiSync"
    actions   = ["rds-data:ExecuteStatement", "rds-data:BatchExecuteStatement"]
    resources = [data.aws_rds_cluster.nrag.arn]
  }

  # Data API가 호출자 권한으로 이 시크릿을 읽는다(AWS 문서 "Authorizing access to the Amazon RDS Data API").
  statement {
    sid       = "SyncSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [data.aws_secretsmanager_secret.writer[each.key].arn]
  }

  # 문단 임베딩. 질문 임베딩과 같은 모델·리전이다(A1).
  statement {
    sid       = "TitanEmbedding"
    actions   = ["bedrock:InvokeModel"]
    resources = [local.titan_arn]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.nrag_region]
    }
  }
}

resource "aws_iam_role_policy" "sync" {
  for_each = local.envs

  name   = "nrag-sync"
  role   = aws_iam_role.sync[each.key].id
  policy = data.aws_iam_policy_document.sync[each.key].json
}

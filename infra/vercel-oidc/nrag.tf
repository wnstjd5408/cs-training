# MEG-306 노트 의미 검색(NRAG): 앱 역할이 Aurora Data API로 질의하고 서울 Titan으로 질문을 임베딩할 권한.
# 설계 근거: MEG-306 Aurora 아키텍처 설계 v0.3 5절, 결정 A1(서울 Titan)·A8(Preview 범위).
#
# 클러스터와 시크릿은 infra/nrag-aurora가 만든다. 여기서는 이름(<owner>-nrag-…)으로 찾아 ARN만 읽는다.
# ARN에는 계정 ID가 있어 변수나 커밋에 두지 않는다.
#
# - prd 역할: prd 질의(reader) 시크릿
# - preview 역할: stg 질의 시크릿만. Preview 역할은 PR 미리보기도 맡을 수 있다(main.tf 머리말).
#   노출되는 것은 공개 노트의 벡터·해시뿐이라 이 한계를 수용했다(A8).
# - 동기화(writer) 시크릿은 어느 앱 역할에도 주지 않는다. 쓰기는 infra/nrag-sync의 역할만 한다.
#
# Data API 권한은 클러스터 단위다. 어느 DB·DB 사용자로 실행할지는 시크릿이 정하므로 시크릿 ARN이 실제 경계다.

locals {
  # 역할 키(main.tf의 environments) → 그 역할이 읽는 NRAG 환경(DB·시크릿 이름의 접미사)
  nrag_environments = var.nrag_enabled ? { prd = "prd", preview = "stg" } : {}
  nrag_titan_arn    = "arn:aws:bedrock:${var.nrag_region}::foundation-model/${var.nrag_embedding_model_id}"
}

data "aws_rds_cluster" "nrag" {
  count = var.nrag_enabled ? 1 : 0

  region             = var.nrag_region
  cluster_identifier = "${var.owner}-nrag-aurora"
}

data "aws_secretsmanager_secret" "nrag_reader" {
  for_each = local.nrag_environments

  region = var.nrag_region
  name   = "${var.owner}-nrag-reader-${each.value}"
}

data "aws_iam_policy_document" "nrag" {
  for_each = local.nrag_environments

  # 질의는 ExecuteStatement 하나로 한다. 트랜잭션·일괄 실행은 쓰지 않는다.
  statement {
    sid       = "DataApiQuery"
    actions   = ["rds-data:ExecuteStatement"]
    resources = [data.aws_rds_cluster.nrag[0].arn]
  }

  # Data API가 호출자 권한으로 이 시크릿을 읽는다(AWS 문서 "Authorizing access to the Amazon RDS Data API").
  statement {
    sid       = "QuerySecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [data.aws_secretsmanager_secret.nrag_reader[each.key].arn]
  }

  # 질문 임베딩. 문단 임베딩과 같은 모델·리전이어야 한다(A1).
  statement {
    sid       = "TitanEmbedding"
    actions   = ["bedrock:InvokeModel"]
    resources = [local.nrag_titan_arn]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.nrag_region]
    }
  }
}

resource "aws_iam_role_policy" "nrag" {
  for_each = local.nrag_environments

  name   = "nrag-query"
  role   = aws_iam_role.bedrock[each.key].id
  policy = data.aws_iam_policy_document.nrag[each.key].json
}

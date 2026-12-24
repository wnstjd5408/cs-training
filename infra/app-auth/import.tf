# 계정 가져오기 작업(CreateUserImportJob)이 결과 로그를 쓰는 역할과 로그 그룹(MEG-361, 설계 6절 ⑤).
# 가져오기는 사람이 한다. 이 역할은 Cognito만 맡고, 사용자 풀이나 다른 로그 그룹은 건드리지 못한다.
# 절차: infra/README.md "계정 이전".
#
# 로그에는 CSV 줄 번호와 결과만 남고 사용자 데이터는 남지 않는다(AWS 문서 "Viewing the user pool import results").

# Cognito가 정한 이름이다: /aws/cognito/userpools/<풀 ID>/<풀 이름>. 역할이 직접 만들게 두면 Owner 태그와
# 보관 기간이 없는 그룹이 남으므로 먼저 만든다.
resource "aws_cloudwatch_log_group" "user_import" {
  for_each = local.envs

  name              = "/aws/cognito/userpools/${aws_cognito_user_pool.app[each.key].id}/${aws_cognito_user_pool.app[each.key].name}"
  retention_in_days = 30

  tags = {
    Environment = each.key
  }
}

resource "aws_iam_role" "user_import" {
  for_each = local.envs

  name = "${var.owner}-cs-app-${each.key}-user-import"

  # AWS 문서의 신뢰 정책에는 조건이 없고, Cognito가 aws:SourceArn을 보내는지도 적혀 있지 않다.
  # 그래서 IfExists를 쓴다. 키가 오면 이 환경의 풀만 받고, 오지 않으면 문서와 같은 정책으로 동작한다.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "cognito-idp.amazonaws.com" }
      Condition = {
        ArnEqualsIfExists = { "aws:SourceArn" = aws_cognito_user_pool.app[each.key].arn }
      }
    }]
  })

  tags = {
    Environment = each.key
  }
}

# 동작 네 개는 AWS 문서와 같다. 문서의 대상(/aws/cognito/*)은 계정의 모든 풀이라 이 풀의 로그 그룹으로 좁혔다.
resource "aws_iam_role_policy" "user_import" {
  for_each = local.envs

  name = "user-import-logs"
  role = aws_iam_role.user_import[each.key].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "OwnImportLogGroup"
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:DescribeLogStreams",
          "logs:PutLogEvents",
        ]
        # 앞은 그룹 자체, 뒤는 그 안의 스트림이다.
        Resource = [
          aws_cloudwatch_log_group.user_import[each.key].arn,
          "${aws_cloudwatch_log_group.user_import[each.key].arn}:*",
        ]
      },
    ]
  })
}

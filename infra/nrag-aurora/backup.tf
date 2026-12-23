# AWS Backup 주간 백업(MEG-358, MEG-327 D2). 시점 복구 7일보다 늦게 발견한 손상을 되돌릴 때 쓴다.
# 대상은 이 클러스터 하나다. 태그나 조건으로 고르지 않는다(공용 계정의 다른 리소스가 딸려 오지 않게).
# 복원은 여기서 다루지 않는다. 복원 시험은 Aurora 이전 7번 이슈가 맡고, 이 역할에는 복원 권한이 없다.

resource "aws_backup_vault" "weekly" {
  name = "${local.name}-weekly"
}

# AWS Backup이 맡는 역할. 권한은 AWS 관리형 백업 정책을 쓴다(AWS Backup 문서 "IAM service roles").
# 이 정책은 리소스를 좁히지 않는다. 무엇을 백업할지는 아래 selection이 클러스터 ARN 하나로 정한다.
resource "aws_iam_role" "backup" {
  name = "${local.name}-backup"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "backup.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "backup" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup"
}

resource "aws_backup_plan" "weekly" {
  name = "${local.name}-weekly"

  rule {
    rule_name                    = "weekly"
    target_vault_name            = aws_backup_vault.weekly.name
    schedule                     = var.weekly_backup_schedule
    schedule_expression_timezone = "Asia/Seoul"

    # 정한 시각에서 1시간 안에 시작하지 못하거나 3시간 안에 끝나지 않으면 그 주 백업은 실패로 남는다.
    start_window      = 60
    completion_window = 180

    # 공용 계정 규칙: 백업(복구 지점)에도 Owner 태그를 단다.
    recovery_point_tags = {
      Owner = var.owner
    }

    lifecycle {
      delete_after = var.weekly_backup_retention_days
    }
  }
}

resource "aws_backup_selection" "cluster" {
  name         = "${local.name}-cluster"
  plan_id      = aws_backup_plan.weekly.id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = [aws_rds_cluster.nrag.arn]
}

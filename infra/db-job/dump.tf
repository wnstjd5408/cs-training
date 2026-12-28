# 덤프 전달용 비공개 버킷과 DB 작업의 읽기 권한(MEG-370). 데이터를 옮기는 동안에만 쓴다.
# 사람 PC → 버킷의 <env>/ → DB 작업의 /work. dump_environments에 넣은 환경에만 만들고, 기본은 하나도 만들지 않는다.
# 절차는 infra/README.md "데이터 이전".
#
# 덤프에는 사용자 데이터가 들어 있다. 공용 실습 계정이라 S3 권한이 넓은 다른 사용자가 있어 버킷 정책으로 막는다.
# 다 막지는 못한다. IAM이나 S3 권한이 넓은 다른 관리자는 버킷 정책을 바꾸거나 DB 작업의 태스크 역할을 써서 읽을 수 있다.
# 정책 변경, 역할 변경, 태스크 실행은 CloudTrail에 남지만 파일을 읽은 기록은 남지 않는다. 그래서 대조가 끝나면 바로 지운다.

data "aws_caller_identity" "current" {}

locals {
  account_id   = data.aws_caller_identity.current.account_id
  dump_envs    = toset(var.dump_environments)
  dump_buckets = { for e in local.dump_envs : e => "${var.owner}-cs-db-dump-${e}" }
  dump_arns    = { for e, name in local.dump_buckets : e => "arn:aws:s3:::${name}" }
}

# force_destroy: 버킷을 지우면 남은 파일도 함께 지운다. 끄면 파일이 남았을 때 정책·공개 차단·자동 삭제가 먼저 지워진 뒤
# 버킷 삭제만 실패해, 덤프가 보호 없이 남는다. 켜도 정책이 먼저 떨어지므로 버킷이 비워질 때까지는 보호가 없다.
# 파일을 먼저 지우고 정리하는 것이 순서이고, 이 설정은 잊었을 때의 대비다. 원본은 사람 PC에 있어 잃는 것이 없다.
resource "aws_s3_bucket" "dump" {
  for_each = local.dump_buckets

  bucket        = each.value
  force_destroy = true

  tags = {
    Environment = each.key
  }
}

resource "aws_s3_bucket_public_access_block" "dump" {
  for_each = local.dump_envs

  bucket                  = aws_s3_bucket.dump[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "dump" {
  for_each = local.dump_envs

  bucket = aws_s3_bucket.dump[each.key].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# SSE-S3. KMS 키는 월 요금이 붙어 쓰지 않는다(공용 계정 비용 규칙).
resource "aws_s3_bucket_server_side_encryption_configuration" "dump" {
  for_each = local.dump_envs

  bucket = aws_s3_bucket.dump[each.key].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# 켜면 지운 덤프가 이전 버전으로 남는다. 새 버킷은 원래 꺼져 있지만, 누가 켜면 plan에 보이도록 적어 둔다.
# 한 번 켠 버킷은 Disabled로 되돌릴 수 없어 apply가 실패한다. 켜졌으면 버킷을 지우고 다시 만든다.
resource "aws_s3_bucket_versioning" "dump" {
  for_each = local.dump_envs

  bucket = aws_s3_bucket.dump[each.key].id
  versioning_configuration {
    status = "Disabled"
  }
}

# 손으로 지우는 것을 잊었을 때를 위한 장치다. 만료 처리는 하루 넘게 늦어질 수 있어 직접 지우기를 대신하지 않는다.
resource "aws_s3_bucket_lifecycle_configuration" "dump" {
  for_each = local.dump_envs

  bucket = aws_s3_bucket.dump[each.key].id

  rule {
    id     = "expire-dumps"
    status = "Enabled"
    filter {}
    expiration {
      days = 1
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  depends_on = [aws_s3_bucket_versioning.dump]
}

# ---------------------------------------------------------------------------
# 버킷 정책. 거부만 있고 허용은 없다. 버킷 정책을 바꾸거나 지우는 것은 일부러 막지 않는다. ARN을 잘못 넣었을 때 루트 계정
# 없이도 고칠 수 있게 하려는 것이다(infra/db-backup과 같다). 계정 관리자는 이 길로도 우회할 수 있다(파일 머리말).
#
# apply하는 사람은 반드시 dump_admin_arns에 있어야 한다. 목록 권한(s3:ListBucket)이 거부되면 버킷 조회가 403이 되는데,
# AWS 공급자(6.74.0에서 확인)는 이것을 "버킷이 없다"로 읽어 상태에서 뺀다. 그 상태로 정리하면 버킷이 지워지지 않고 남는다.
# 로그인하지 않은 요청에는 aws:PrincipalArn이 없어 ArnNotEquals가 참이 되므로 함께 거부된다.
# ---------------------------------------------------------------------------

resource "aws_s3_bucket_policy" "dump" {
  for_each = local.dump_envs

  bucket = aws_s3_bucket.dump[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [local.dump_arns[each.key], "${local.dump_arns[each.key]}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      # 관리자와 이 환경의 DB 작업만 객체를 다룬다. 다른 환경의 DB 작업도 여기서 거부된다.
      {
        Sid       = "DenyOthersObjectAccess"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = "${local.dump_arns[each.key]}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = concat(var.dump_admin_arns, [aws_iam_role.task[each.key].arn]) } }
      },
      # 관리자가 아니면 읽기 말고는 아무것도 못 한다. DB 작업 역할에 권한이 잘못 붙어도 막는다.
      {
        Sid       = "DenyOthersWrite"
        Effect    = "Deny"
        Principal = "*"
        NotAction = "s3:GetObject"
        Resource  = "${local.dump_arns[each.key]}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.dump_admin_arns } }
      },
      # 파일 이름, 이전 버전, 끊긴 업로드의 목록도 관리자만 본다. DB 작업 역할도 볼 수 없다.
      {
        Sid       = "DenyOthersList"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:ListBucket", "s3:ListBucketVersions", "s3:ListBucketMultipartUploads"]
        Resource  = local.dump_arns[each.key]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.dump_admin_arns } }
      },
      # 복제는 덤프를 다른 버킷으로 빼 가는 길이고, 버전 관리와 Object Lock은 지운 덤프를 남긴다.
      {
        Sid       = "DenyOthersRetentionChange"
        Effect    = "Deny"
        Principal = "*"
        Action = [
          "s3:PutLifecycleConfiguration",
          "s3:PutBucketVersioning",
          "s3:PutReplicationConfiguration",
          "s3:PutBucketObjectLockConfiguration",
        ]
        Resource  = local.dump_arns[each.key]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.dump_admin_arns } }
      },
    ]
  })

  # 공개 차단과 자동 삭제를 먼저 걸어 둔 뒤 정책을 붙인다.
  depends_on = [
    aws_s3_bucket_public_access_block.dump,
    aws_s3_bucket_lifecycle_configuration.dump,
  ]
}

# ---------------------------------------------------------------------------
# 태스크 역할: 컨테이너가 자기 환경의 파일을 읽기만 한다. 목록 권한이 없어 없는 파일도 403이다.
# 신뢰 정책은 infra/app/iam.tf의 ecs_task_trust와 같다(이 계정의 ECS만 맡는다).
# ---------------------------------------------------------------------------

resource "aws_iam_role" "task" {
  for_each = local.dump_envs

  name                 = "${local.name}-${each.key}-task"
  description          = "One-off DB job for CS Training ${each.key}: read own dump files during the data move (MEG-370)"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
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

resource "aws_iam_role_policy" "task" {
  for_each = local.dump_envs

  name = "db-job-read-dump"
  role = aws_iam_role.task[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "ReadOwnDump"
      Effect   = "Allow"
      Action   = "s3:GetObject"
      Resource = "${local.dump_arns[each.key]}/${each.key}/*"
    }]
  })
}

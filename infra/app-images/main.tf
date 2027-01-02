# 노트·사전 이미지를 담는 환경별 비공개 S3 버킷과, 앱 태스크 역할이 그 버킷을 쓰는 권한(MEG-349).
# 설계: MEG-336 이미지 S3 이전 설계 점검 v4 4절·6절 A. 이 폴더는 사람이 로컬에서만 plan·apply한다.
#
# infra/app과 폴더를 나눈 까닭: 앱 기반을 지워도 이미지는 남긴다. 태스크 역할은 infra/app이 만들고, 여기서는
# 이름으로 가리켜 정책만 붙인다. 역할을 데이터 소스로 조회하지 않는다. 조회하면 앱 기반을 먼저 지운 뒤에는
# plan·destroy가 실패해 버킷을 관리하거나 지울 수 없다. 대신 역할이 없어도 plan은 되고, 정책을 붙이는 apply에서 실패한다.
# 앱 기반을 지울 때는 이 폴더의 정책을 먼저 뗀다. 다른 폴더가 붙인 정책이 남아 있으면 역할을 지울 수 없다
# (infra/README.md "앱 이미지 버킷" 절).
#
# 정책은 jsonencode로 쓴다. 모의 공급자 시험(tests/)이 내용을 읽어 확인한다.

locals {
  envs = toset(var.environments)

  # infra/app/iam.tf의 aws_iam_role.task와 이름이 같아야 한다. 그 역할에는 경로(path)가 없다.
  task_role_name = { for e in var.environments : e => "${var.owner}-cs-app-${e}-task" }
  task_role_arn  = { for e, name in local.task_role_name : e => "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${name}" }

  # 삭제 작업(storage_delete_jobs)이 버킷 이름으로 노트와 사전을 구분하므로 합치지 않는다.
  # prefix는 앱과 가져오기 스크립트의 저장 규칙이다(backend/scripts/import_notion.py, backend/app/admin_glossary.py).
  kinds = {
    note     = { prefix = "notes/", actions = ["s3:GetObject", "s3:DeleteObject"] }
    glossary = { prefix = "terms/", actions = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"] }
  }

  # 키는 "<env>-<kind>".
  buckets = {
    for pair in setproduct(var.environments, keys(local.kinds)) :
    "${pair[0]}-${pair[1]}" => {
      env  = pair[0]
      kind = pair[1]
      name = "${var.owner}-cs-learning-${pair[1]}-images-${pair[0]}"
      arn  = "arn:aws:s3:::${var.owner}-cs-learning-${pair[1]}-images-${pair[0]}"
    }
  }
}

data "aws_caller_identity" "current" {}

# ---------------------------------------------------------------------------
# 버킷. 구성은 infra/db-backup과 같고 "최근 8개 보관" 조건만 없다.
# ---------------------------------------------------------------------------

resource "aws_s3_bucket" "image" {
  for_each = local.buckets

  bucket = each.value.name

  tags = {
    Environment = each.value.env
  }

  # 전환 뒤에는 이미지 원본이 여기에만 있다. 객체가 남은 버킷은 AWS가 지우지 않지만, 그 전에 버킷 정책과
  # 버전 관리 설정이 먼저 지워질 수 있어 plan 단계에서 막는다.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "image" {
  for_each = local.buckets

  bucket                  = aws_s3_bucket.image[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "image" {
  for_each = local.buckets

  bucket = aws_s3_bucket.image[each.key].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# SSE-S3. KMS 키는 월 요금이 붙어 쓰지 않는다(공용 계정 비용 규칙).
resource "aws_s3_bucket_server_side_encryption_configuration" "image" {
  for_each = local.buckets

  bucket = aws_s3_bucket.image[each.key].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "image" {
  for_each = local.buckets

  bucket = aws_s3_bucket.image[each.key].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "image" {
  for_each = local.buckets

  bucket = aws_s3_bucket.image[each.key].id

  # 지우거나 덮어쓴 이미지는 14일 동안만 복구할 수 있다(2026-12-16 결정, MEG-336). 별도 백업은 없다.
  # 현재 버전은 만료시키지 않는다.
  rule {
    id     = "expire-deleted-images"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 14
    }
  }

  # 이전 버전이 모두 지워진 삭제 표시는 남길 이유가 없다.
  rule {
    id     = "remove-expired-delete-markers"
    status = "Enabled"
    filter {}
    expiration {
      expired_object_delete_marker = true
    }
  }

  # 업로드가 중간에 끊기면 남는 조각도 요금이 붙는다.
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  # 버전 관리가 켜진 뒤에 규칙을 건다.
  depends_on = [aws_s3_bucket_versioning.image]
}

# ---------------------------------------------------------------------------
# 버킷 정책. 거부만 있고 허용은 없다. 공용 실습 계정이라 S3 권한이 넓은 다른 사용자도 막는다.
# 버킷 정책 변경(PutBucketPolicy)은 일부러 막지 않는다. ARN을 잘못 넣었을 때 루트 계정 없이도 고칠 수 있게 하려는
# 것이다. 계정 관리자는 이 길로 우회할 수 있고, 그 변경은 CloudTrail에 남는다(infra/db-backup과 같다).
# 로그인하지 않은 요청에는 aws:PrincipalArn이 없어 ArnNotEquals가 참이 되므로 함께 거부된다.
# ---------------------------------------------------------------------------

resource "aws_s3_bucket_policy" "image" {
  for_each = local.buckets

  bucket = aws_s3_bucket.image[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [each.value.arn, "${each.value.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      # 관리자와 이 환경의 태스크 역할만 객체를 다룬다. 다른 환경의 태스크 역할도 여기서 거부된다.
      {
        Sid       = "DenyOthersObjectAccess"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = "${each.value.arn}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = concat(var.image_admin_arns, [local.task_role_arn[each.value.env]]) } }
      },
      # 지운 이미지를 다시 보거나 완전히 지우는 것은 관리자만 한다. 태스크 역할에 권한이 잘못 붙어도 막는다.
      {
        Sid       = "DenyOthersVersionAccess"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:GetObjectVersion*", "s3:DeleteObjectVersion*"]
        Resource  = "${each.value.arn}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.image_admin_arns } }
      },
      # 복제 설정은 이미지를 다른 버킷으로 빼 가는 길이고, Object Lock 기본 보존은 관리자도 못 지우게 만든다.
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
        Resource  = each.value.arn
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.image_admin_arns } }
      },
    ]
  })

  # 공개 차단을 먼저 걸어 둔 뒤 정책을 붙인다.
  depends_on = [aws_s3_bucket_public_access_block.image]
}

# ---------------------------------------------------------------------------
# 태스크 역할 권한(설계 4절 표). 앱은 운영자가 올린 노트 이미지를 notes/uploads/에만 저장한다(MEG-435).
# 가져오기 스크립트가 올린 나머지 notes/는 앱이 덮어쓸 수 없다.
# ListBucket이 없어 없는 파일을 열면 404가 아니라 403이다.
# ---------------------------------------------------------------------------

resource "aws_iam_role_policy" "image" {
  for_each = local.envs

  name = "app-images"
  role = local.task_role_name[each.key]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        for kind in ["note", "glossary"] : {
          Sid      = "${title(kind)}Images"
          Effect   = "Allow"
          Action   = local.kinds[kind].actions
          Resource = "${local.buckets["${each.key}-${kind}"].arn}/${local.kinds[kind].prefix}*"
        }
      ],
      [{
        Sid      = "NoteUploads"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = "${local.buckets["${each.key}-note"].arn}/notes/uploads/*"
      }],
    )
  })
}

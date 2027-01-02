# All providers are mocked. These tests NEVER call AWS or create resources.
# Run: terraform init -backend=false && terraform test
#
# These tests check the resources this configuration declares. They do not prove how AWS evaluates the
# policies; the README "앱 이미지 버킷" section lists what a person checks after apply.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
}

variables {
  owner            = "test-owner"
  image_admin_arns = ["arn:aws:iam::000000000000:user/test-admin"]
}

# AC-1: only stg by default; every bucket is private, versioned and keeps deleted images for 14 days.
run "stg_buckets" {
  command = apply

  assert {
    condition = { for k, b in aws_s3_bucket.image : k => b.bucket } == {
      "stg-note"     = "test-owner-cs-learning-note-images-stg"
      "stg-glossary" = "test-owner-cs-learning-glossary-images-stg"
    }
    error_message = "By default only the two stg buckets exist, with the owner prefix."
  }

  assert {
    condition     = alltrue([for b in values(aws_s3_bucket.image) : b.force_destroy != true])
    error_message = "Terraform must not empty an image bucket."
  }

  # The cleanup steps remove this line locally. Lifecycle settings are not readable as attributes, so read the file.
  assert {
    condition     = length(regexall("(?m)^\\s*prevent_destroy = true\\s*$", file("${path.module}/main.tf"))) == 1
    error_message = "main.tf must keep prevent_destroy = true on the image buckets (cleanup edits are not committed)."
  }

  assert {
    condition = keys(aws_s3_bucket_public_access_block.image) == keys(aws_s3_bucket.image) && alltrue([
      for k, b in aws_s3_bucket_public_access_block.image :
      b.bucket == aws_s3_bucket.image[k].id && b.block_public_acls && b.block_public_policy && b.ignore_public_acls && b.restrict_public_buckets
    ])
    error_message = "All four public access blocks must be on for every bucket."
  }

  assert {
    condition = keys(aws_s3_bucket_ownership_controls.image) == keys(aws_s3_bucket.image) && alltrue([
      for k, b in aws_s3_bucket_ownership_controls.image : b.bucket == aws_s3_bucket.image[k].id && b.rule[0].object_ownership == "BucketOwnerEnforced"
    ])
    error_message = "ACLs must be disabled on every bucket."
  }

  assert {
    condition = keys(aws_s3_bucket_server_side_encryption_configuration.image) == keys(aws_s3_bucket.image) && alltrue([
      for k, b in aws_s3_bucket_server_side_encryption_configuration.image :
      b.bucket == aws_s3_bucket.image[k].id && one(one(b.rule).apply_server_side_encryption_by_default).sse_algorithm == "AES256"
    ])
    error_message = "Every bucket uses SSE-S3 (no KMS key cost)."
  }

  assert {
    condition = keys(aws_s3_bucket_versioning.image) == keys(aws_s3_bucket.image) && alltrue([
      for k, b in aws_s3_bucket_versioning.image : b.bucket == aws_s3_bucket.image[k].id && b.versioning_configuration[0].status == "Enabled"
    ])
    error_message = "Versioning must be on for every bucket."
  }

  assert {
    condition = keys(aws_s3_bucket_lifecycle_configuration.image) == keys(aws_s3_bucket.image) && alltrue([
      for k, b in aws_s3_bucket_lifecycle_configuration.image : b.bucket == aws_s3_bucket.image[k].id && [
        for r in b.rule : r.id if r.status == "Enabled"
      ] == ["expire-deleted-images", "remove-expired-delete-markers", "abort-incomplete-uploads"]
    ])
    error_message = "Every bucket has exactly the three enabled lifecycle rules."
  }

  assert {
    condition = alltrue([
      for b in values(aws_s3_bucket_lifecycle_configuration.image) :
      b.rule[0].noncurrent_version_expiration[0].noncurrent_days == 14 &&
      b.rule[0].noncurrent_version_expiration[0].newer_noncurrent_versions == null &&
      b.rule[1].expiration[0].expired_object_delete_marker &&
      b.rule[2].abort_incomplete_multipart_upload[0].days_after_initiation == 1
    ])
    error_message = "Deleted versions are kept 14 days without a version count; aborted uploads 1 day."
  }

  # Live images must never expire: no rule may set days or a date for current versions.
  assert {
    condition = alltrue(flatten([
      for b in values(aws_s3_bucket_lifecycle_configuration.image) : [
        for r in b.rule : [for e in r.expiration : e.date == null && coalesce(e.days, 0) == 0]
      ]
    ]))
    error_message = "No lifecycle rule may expire current images."
  }
}

# AC-1: the permission table in section 4 of the design (whole-policy check, nothing extra).
run "task_role_permissions" {
  command = apply

  assert {
    condition     = keys(aws_iam_role_policy.image) == ["stg"] && aws_iam_role_policy.image["stg"].role == "test-owner-cs-app-stg-task"
    error_message = "The policy attaches to the stg task role created by infra/app."
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.image["stg"].policy).Statement == [
      {
        Sid      = "NoteImages"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:DeleteObject"]
        Resource = "arn:aws:s3:::test-owner-cs-learning-note-images-stg/notes/*"
      },
      {
        Sid      = "GlossaryImages"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "arn:aws:s3:::test-owner-cs-learning-glossary-images-stg/terms/*"
      },
      {
        Sid      = "NoteUploads"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = "arn:aws:s3:::test-owner-cs-learning-note-images-stg/notes/uploads/*"
      },
    ]
    error_message = "The task role gets exactly the design table: note uploads only under notes/uploads/, no ListBucket, no DeleteObjectVersion."
  }
}

# Bucket policy: Deny statements only; admins and the bucket's own task role are the only exceptions.
run "bucket_policy" {
  command = apply

  assert {
    condition = keys(aws_s3_bucket_policy.image) == keys(aws_s3_bucket.image) && alltrue([
      for k, p in aws_s3_bucket_policy.image : p.bucket == aws_s3_bucket.image[k].id && jsondecode(p.policy).Statement == [
        {
          Sid       = "DenyInsecureTransport"
          Effect    = "Deny"
          Principal = "*"
          Action    = "s3:*"
          Resource  = ["arn:aws:s3:::${aws_s3_bucket.image[k].bucket}", "arn:aws:s3:::${aws_s3_bucket.image[k].bucket}/*"]
          Condition = { Bool = { "aws:SecureTransport" = "false" } }
        },
        {
          Sid       = "DenyOthersObjectAccess"
          Effect    = "Deny"
          Principal = "*"
          Action    = "s3:*"
          Resource  = "arn:aws:s3:::${aws_s3_bucket.image[k].bucket}/*"
          Condition = { ArnNotEquals = { "aws:PrincipalArn" = ["arn:aws:iam::000000000000:user/test-admin", "arn:aws:iam::000000000000:role/test-owner-cs-app-stg-task"] } }
        },
        {
          Sid       = "DenyOthersVersionAccess"
          Effect    = "Deny"
          Principal = "*"
          Action    = ["s3:GetObjectVersion*", "s3:DeleteObjectVersion*"]
          Resource  = "arn:aws:s3:::${aws_s3_bucket.image[k].bucket}/*"
          Condition = { ArnNotEquals = { "aws:PrincipalArn" = ["arn:aws:iam::000000000000:user/test-admin"] } }
        },
        {
          Sid       = "DenyOthersRetentionChange"
          Effect    = "Deny"
          Principal = "*"
          Action    = ["s3:PutLifecycleConfiguration", "s3:PutBucketVersioning", "s3:PutReplicationConfiguration", "s3:PutBucketObjectLockConfiguration"]
          Resource  = "arn:aws:s3:::${aws_s3_bucket.image[k].bucket}"
          Condition = { ArnNotEquals = { "aws:PrincipalArn" = ["arn:aws:iam::000000000000:user/test-admin"] } }
        },
      ]
    ])
    error_message = "Only admins and the stg task role may touch objects; only admins may touch versions and retention settings."
  }
}

# AC-2 with both environments on: neither side names the other environment's buckets or role.
# Own state: going back to stg only would destroy the prd buckets, which prevent_destroy refuses.
run "environments_are_isolated" {
  command   = apply
  state_key = "both_environments"

  variables {
    environments = ["stg", "prd"]
  }

  assert {
    condition     = length(aws_s3_bucket.image) == 4 && keys(aws_iam_role_policy.image) == ["prd", "stg"]
    error_message = "Each environment has its own two buckets and one role policy."
  }

  assert {
    condition = alltrue([
      for env, p in aws_iam_role_policy.image : p.role == "test-owner-cs-app-${env}-task" && [
        for s in jsondecode(p.policy).Statement : s.Resource
        ] == [
        "arn:aws:s3:::test-owner-cs-learning-note-images-${env}/notes/*",
        "arn:aws:s3:::test-owner-cs-learning-glossary-images-${env}/terms/*",
        "arn:aws:s3:::test-owner-cs-learning-note-images-${env}/notes/uploads/*",
      ]
    ])
    error_message = "A task role may only point at its own environment's buckets (stg never at prd)."
  }

  assert {
    condition = alltrue([
      for k, p in aws_s3_bucket_policy.image :
      strcontains(p.policy, "role/test-owner-cs-app-${split("-", k)[0]}-task") &&
      !strcontains(p.policy, "role/test-owner-cs-app-${split("-", k)[0] == "stg" ? "prd" : "stg"}-task")
    ])
    error_message = "A bucket policy may only except its own environment's task role."
  }
}

run "reject_unknown_environment" {
  command = plan

  variables {
    environments = ["dev"]
  }

  expect_failures = [var.environments]
}

run "reject_empty_admins" {
  command = plan

  variables {
    image_admin_arns = []
  }

  expect_failures = [var.image_admin_arns]
}

run "reject_session_arn_as_admin" {
  command = plan

  variables {
    image_admin_arns = ["arn:aws:sts::000000000000:assumed-role/test-admin/session"]
  }

  expect_failures = [var.image_admin_arns]
}

# ArnNotEquals treats * as a wildcard, which would exempt every user in the shared account.
run "reject_wildcard_admin" {
  command = plan

  variables {
    image_admin_arns = ["arn:aws:iam::000000000000:user/*"]
  }

  expect_failures = [var.image_admin_arns]
}

run "reject_long_owner" {
  command = plan

  variables {
    owner = "abcdefghijklmnopqrstuvwxyz"
  }

  expect_failures = [var.owner]
}

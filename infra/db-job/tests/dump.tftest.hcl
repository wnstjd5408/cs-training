# MEG-370: the dump bucket and the read permission of the DB job.
# All providers are mocked. These tests NEVER call AWS. They check what is declared, not how AWS evaluates the policies;
# the README "데이터 이전" section lists what a person checks after apply.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_data "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:mock" }
  }
  mock_data "aws_subnets" {
    defaults = { ids = ["subnet-a", "subnet-b"] }
  }
  mock_data "aws_rds_cluster" {
    defaults = { endpoint = "cluster.example.internal" }
  }
}

# Each task role gets its own ARN so that a mix-up between environments is visible.
override_resource {
  target = aws_iam_role.task["stg"]
  values = { arn = "arn:aws:iam::000000000000:role/task-stg" }
}
override_resource {
  target = aws_iam_role.task["prd"]
  values = { arn = "arn:aws:iam::000000000000:role/task-prd" }
}

variables {
  owner             = "test-owner"
  image_tag         = "0123456789abcdef0123456789abcdef01234567"
  environments      = ["stg", "prd"]
  dump_environments = ["stg", "prd"]
  dump_admin_arns   = ["arn:aws:iam::000000000000:user/test-admin"]
}

run "private_short_lived_buckets" {
  command = apply

  assert {
    condition     = output.dump_bucket_names == { stg = "test-owner-cs-db-dump-stg", prd = "test-owner-cs-db-dump-prd" }
    error_message = "One bucket per environment, with the owner prefix."
  }

  # Without force_destroy, a leftover file would outlive the policy, the public access block and the expiry.
  assert {
    condition     = alltrue([for b in values(aws_s3_bucket.dump) : b.force_destroy])
    error_message = "Deleting the bucket must delete leftover dumps too."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] :
      aws_s3_bucket_public_access_block.dump[e].bucket == aws_s3_bucket.dump[e].id &&
      aws_s3_bucket_public_access_block.dump[e].block_public_acls && aws_s3_bucket_public_access_block.dump[e].block_public_policy &&
      aws_s3_bucket_public_access_block.dump[e].ignore_public_acls && aws_s3_bucket_public_access_block.dump[e].restrict_public_buckets &&
      aws_s3_bucket_ownership_controls.dump[e].bucket == aws_s3_bucket.dump[e].id &&
      aws_s3_bucket_ownership_controls.dump[e].rule[0].object_ownership == "BucketOwnerEnforced"
    ])
    error_message = "All four public access blocks are on and ACLs are off."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] :
      aws_s3_bucket_server_side_encryption_configuration.dump[e].bucket == aws_s3_bucket.dump[e].id &&
      one(one(aws_s3_bucket_server_side_encryption_configuration.dump[e].rule).apply_server_side_encryption_by_default).sse_algorithm == "AES256" &&
      aws_s3_bucket_versioning.dump[e].bucket == aws_s3_bucket.dump[e].id &&
      aws_s3_bucket_versioning.dump[e].versioning_configuration[0].status == "Disabled"
    ])
    error_message = "SSE-S3, and no versioning (a deleted dump must not remain as an old version)."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] :
      aws_s3_bucket_lifecycle_configuration.dump[e].bucket == aws_s3_bucket.dump[e].id &&
      length(aws_s3_bucket_lifecycle_configuration.dump[e].rule) == 1 &&
      aws_s3_bucket_lifecycle_configuration.dump[e].rule[0].status == "Enabled" &&
      aws_s3_bucket_lifecycle_configuration.dump[e].rule[0].expiration[0].days == 1 &&
      aws_s3_bucket_lifecycle_configuration.dump[e].rule[0].abort_incomplete_multipart_upload[0].days_after_initiation == 1
    ])
    error_message = "Every file and every unfinished upload is deleted after one day."
  }

  # The mock fills an empty filter with a random prefix, so read the source: the rule must cover the whole bucket.
  assert {
    condition     = length(regexall("(?m)^    filter \\{\\}$", file("${path.module}/dump.tf"))) == 1
    error_message = "The expiry rule must not be limited to a prefix."
  }
}

run "only_admins_write_and_only_the_own_job_reads" {
  command = apply

  # Whole-policy check. PutBucketPolicy is not denied: a wrong ARN must stay fixable without the root account.
  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : aws_s3_bucket_policy.dump[e].bucket == aws_s3_bucket.dump[e].id &&
      jsondecode(aws_s3_bucket_policy.dump[e].policy).Statement == [
        {
          Sid       = "DenyInsecureTransport"
          Effect    = "Deny"
          Principal = "*"
          Action    = "s3:*"
          Resource  = ["arn:aws:s3:::test-owner-cs-db-dump-${e}", "arn:aws:s3:::test-owner-cs-db-dump-${e}/*"]
          Condition = { Bool = { "aws:SecureTransport" = "false" } }
        },
        {
          Sid       = "DenyOthersObjectAccess"
          Effect    = "Deny"
          Principal = "*"
          Action    = "s3:*"
          Resource  = "arn:aws:s3:::test-owner-cs-db-dump-${e}/*"
          Condition = { ArnNotEquals = { "aws:PrincipalArn" = ["arn:aws:iam::000000000000:user/test-admin", "arn:aws:iam::000000000000:role/task-${e}"] } }
        },
        {
          Sid       = "DenyOthersWrite"
          Effect    = "Deny"
          Principal = "*"
          NotAction = "s3:GetObject"
          Resource  = "arn:aws:s3:::test-owner-cs-db-dump-${e}/*"
          Condition = { ArnNotEquals = { "aws:PrincipalArn" = ["arn:aws:iam::000000000000:user/test-admin"] } }
        },
        {
          Sid       = "DenyOthersList"
          Effect    = "Deny"
          Principal = "*"
          Action    = ["s3:ListBucket", "s3:ListBucketVersions", "s3:ListBucketMultipartUploads"]
          Resource  = "arn:aws:s3:::test-owner-cs-db-dump-${e}"
          Condition = { ArnNotEquals = { "aws:PrincipalArn" = ["arn:aws:iam::000000000000:user/test-admin"] } }
        },
        {
          Sid       = "DenyOthersRetentionChange"
          Effect    = "Deny"
          Principal = "*"
          Action    = ["s3:PutLifecycleConfiguration", "s3:PutBucketVersioning", "s3:PutReplicationConfiguration", "s3:PutBucketObjectLockConfiguration"]
          Resource  = "arn:aws:s3:::test-owner-cs-db-dump-${e}"
          Condition = { ArnNotEquals = { "aws:PrincipalArn" = ["arn:aws:iam::000000000000:user/test-admin"] } }
        },
      ]
    ])
    error_message = "The bucket policy must deny plain HTTP, everyone but the admins and the own job, and every write or listing by non-admins."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : aws_iam_role_policy.task[e].role == aws_iam_role.task[e].id &&
      jsondecode(aws_iam_role_policy.task[e].policy).Statement == [
        { Sid = "ReadOwnDump", Effect = "Allow", Action = "s3:GetObject", Resource = "arn:aws:s3:::test-owner-cs-db-dump-${e}/${e}/*" }
        ] && jsondecode(aws_iam_role.task[e].assume_role_policy).Statement == [
        {
          Effect    = "Allow"
          Action    = "sts:AssumeRole"
          Principal = { Service = "ecs-tasks.amazonaws.com" }
          Condition = {
            StringEquals = { "aws:SourceAccount" = "000000000000" }
            ArnLike      = { "aws:SourceArn" = "arn:aws:ecs:ap-northeast-2:000000000000:*" }
          }
        }
      ]
    ])
    error_message = "The task role reads its own environment's prefix and nothing else, and only this account's ECS tasks may assume it."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : aws_ecs_task_definition.job[e].task_role_arn == "arn:aws:iam::000000000000:role/task-${e}" &&
      jsondecode(aws_ecs_task_definition.job[e].container_definitions)[0].environment == [
        { name = "DB_ENV", value = e },
        { name = "DB_HOST", value = "cluster.example.internal" },
        { name = "AWS_REGION", value = "ap-northeast-2" },
        { name = "DUMP_BUCKET", value = "test-owner-cs-db-dump-${e}" },
      ]
    ])
    error_message = "Each job gets its own environment's role and bucket."
  }
}

# Turning it on for one environment leaves the other job exactly as it was.
run "one_environment_at_a_time" {
  command = apply

  variables {
    dump_environments = ["prd"]
  }

  assert {
    condition = (
      keys(aws_s3_bucket.dump) == ["prd"] && keys(aws_iam_role.task) == ["prd"] &&
      aws_ecs_task_definition.job["stg"].task_role_arn == null &&
      [for v in jsondecode(aws_ecs_task_definition.job["stg"].container_definitions)[0].environment : v.name] == ["DB_ENV", "DB_HOST"]
    )
    error_message = "The stg job must not get a role or a bucket when only prd is on."
  }
}

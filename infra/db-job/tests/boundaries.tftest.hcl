# All providers are mocked. These tests NEVER call AWS or create resources.
# Run: terraform init -backend=false && terraform test
#
# They check what this folder declares. The security group itself (no inbound rule, 5432 only to the cluster)
# is declared and tested in infra/app; the README "일회성 DB 작업" section lists the read-only check of the real rules.
mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_data "aws_security_group" {
    defaults = { id = "sg-000000000000db10b" }
  }
  mock_data "aws_subnets" {
    defaults = { ids = ["subnet-b", "subnet-a"] }
  }
  mock_data "aws_rds_cluster" {
    defaults = { endpoint = "cluster.example.internal" }
  }
}

# Each secret gets its own ARN so that a mix-up between environments or roles is visible.
override_data {
  target = data.aws_secretsmanager_secret.db["stg-owner"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:stg-owner" }
}
override_data {
  target = data.aws_secretsmanager_secret.db["stg-backup"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:stg-backup" }
}
override_data {
  target = data.aws_secretsmanager_secret.db["prd-owner"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:prd-owner" }
}
override_data {
  target = data.aws_secretsmanager_secret.db["prd-backup"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:prd-backup" }
}

variables {
  owner     = "test-owner"
  image_tag = "0123456789abcdef0123456789abcdef01234567"
}

# AC-5: the role reads only its own environment's owner and backup secrets (whole-policy check, both environments on).
run "role_reads_only_its_own_secrets" {
  command = apply

  variables {
    environments = ["stg", "prd"]
  }

  assert {
    condition = {
      for k, s in data.aws_secretsmanager_secret.db : k => s.name
      } == {
      "stg-owner"  = "test-owner-cs-db-owner-stg"
      "stg-backup" = "test-owner-cs-db-backup-stg"
      "prd-owner"  = "test-owner-cs-db-owner-prd"
      "prd-backup" = "test-owner-cs-db-backup-prd"
    }
    error_message = "Each key must look up the secret of the same role and environment; authenticator and master are not used."
  }

  assert {
    condition = alltrue([
      for env in ["stg", "prd"] : jsondecode(aws_iam_role_policy.execution[env].policy).Statement == [
        { Sid = "EcrToken", Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
        {
          Sid      = "PullOwnImage"
          Effect   = "Allow"
          Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
          Resource = aws_ecr_repository.job[env].arn
        },
        {
          Sid      = "WriteOwnLogs"
          Effect   = "Allow"
          Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
          Resource = "${aws_cloudwatch_log_group.job[env].arn}:*"
        },
        {
          Sid    = "ReadOwnDbSecrets"
          Effect = "Allow"
          Action = "secretsmanager:GetSecretValue"
          Resource = [
            "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:${env}-owner",
            "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:${env}-backup",
          ]
        },
      ] && aws_iam_role_policy.execution[env].role == aws_iam_role.execution[env].id
    ])
    error_message = "The execution role gets exactly: pull its own image, write its own logs, read its own two DB secrets."
  }

  assert {
    condition = alltrue([
      for role in values(aws_iam_role.execution) : jsondecode(role.assume_role_policy).Statement == [
        { Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ecs-tasks.amazonaws.com" } }
      ]
    ])
    error_message = "Only ECS tasks may assume the role (no GitHub or user principal)."
  }

  assert {
    condition = alltrue([
      for env in ["stg", "prd"] : jsondecode(aws_ecs_task_definition.job[env].container_definitions)[0].secrets == [
        { name = "DB_OWNER_PASSWORD", valueFrom = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:${env}-owner:password::" },
        { name = "DB_BACKUP_PASSWORD", valueFrom = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:${env}-backup:password::" },
        ] && jsondecode(aws_ecs_task_definition.job[env].container_definitions)[0].environment == [
        { name = "DB_ENV", value = env },
        { name = "DB_HOST", value = "cluster.example.internal" },
      ]
    ])
    error_message = "Passwords reach the container only as secret references of the same environment."
  }
}

# AC-5: nothing listens, nothing inbound is declared, and the container holds no AWS credentials.
run "no_inbound" {
  command = apply

  assert {
    condition = (
      length(jsondecode(aws_ecs_task_definition.job["stg"].container_definitions)) == 1 &&
      jsondecode(aws_ecs_task_definition.job["stg"].container_definitions)[0].portMappings == [] &&
      aws_ecs_task_definition.job["stg"].network_mode == "awsvpc" &&
      aws_ecs_task_definition.job["stg"].task_role_arn == null
    )
    error_message = "One container, no port mapping, no task role."
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.https.security_group_id == data.aws_security_group.db_job.id &&
      data.aws_security_group.db_job.name == "test-owner-cs-app-db-job" &&
      aws_vpc_security_group_egress_rule.https.cidr_ipv4 == "0.0.0.0/0" &&
      aws_vpc_security_group_egress_rule.https.ip_protocol == "tcp" &&
      aws_vpc_security_group_egress_rule.https.from_port == 443 &&
      aws_vpc_security_group_egress_rule.https.to_port == 443
    )
    error_message = "The only rule added to the DB job group is outbound TCP 443."
  }

  # The asserts above do not notice a resource added later, so read the source (comment lines excluded):
  # one rule resource, no inbound or legacy rule, no security group, and nothing that runs the job by itself.
  assert {
    condition = (
      length(regexall("(?m)^resource \"aws_vpc_security_group_", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 1 &&
      length(regexall("(?m)^resource \"aws_(security_group|default_security_group|ecs_service|scheduler_|cloudwatch_event_)", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 0 &&
      length(regexall("(?m)^[^#\\n]*(ingress|enable_execute_command)", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 0
    )
    error_message = "This folder may add one outbound rule only: no inbound rule, no new group, no service or schedule."
  }

  assert {
    condition = jsondecode(output.network_configuration) == {
      awsvpcConfiguration = {
        subnets        = ["subnet-a", "subnet-b"]
        securityGroups = [data.aws_security_group.db_job.id]
        assignPublicIp = "ENABLED"
      }
    }
    error_message = "run-task must use the app subnets and only the DB job security group."
  }
}

# Only stg by default; the default command changes nothing; the image is pinned to a commit.
run "defaults" {
  command = apply

  assert {
    condition     = keys(aws_ecs_task_definition.job) == ["stg"] && aws_ecs_task_definition.job["stg"].family == "test-owner-cs-db-job-stg"
    error_message = "By default only the stg job exists."
  }

  # MEG-370: the dump bucket and the task role exist only while data is being moved.
  assert {
    condition = (
      length(aws_s3_bucket.dump) == 0 && length(aws_s3_bucket_policy.dump) == 0 && length(aws_iam_role.task) == 0 &&
      length(aws_iam_role_policy.task) == 0 && length(output.dump_bucket_names) == 0
    )
    error_message = "By default no dump bucket and no task role exist."
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.job["stg"].container_definitions)[0].command == ["status"] &&
      endswith(jsondecode(aws_ecs_task_definition.job["stg"].container_definitions)[0].image, ":0123456789abcdef0123456789abcdef01234567") &&
      aws_ecr_repository.job["stg"].image_tag_mutability == "IMMUTABLE"
    )
    error_message = "Running without overrides must be read-only, from an immutable commit tag."
  }
}

run "reject_unknown_environment" {
  command = plan
  variables {
    environments = ["dev"]
  }
  expect_failures = [var.environments]
}

run "reject_moving_image_tag" {
  command = plan
  variables {
    image_tag = "latest"
  }
  expect_failures = [var.image_tag]
}

run "reject_dump_environment_without_a_job" {
  command = plan
  variables {
    dump_environments = ["prd"]
    dump_admin_arns   = ["arn:aws:iam::000000000000:user/test-admin"]
  }
  expect_failures = [var.dump_environments]
}

run "reject_dump_without_an_admin" {
  command = plan
  variables {
    dump_environments = ["stg"]
  }
  expect_failures = [var.dump_admin_arns]
}

run "reject_wildcard_and_session_admins" {
  command = plan
  variables {
    dump_environments = ["stg"]
    dump_admin_arns   = ["arn:aws:iam::000000000000:user/*", "arn:aws:sts::000000000000:assumed-role/test/session"]
  }
  expect_failures = [var.dump_admin_arns]
}

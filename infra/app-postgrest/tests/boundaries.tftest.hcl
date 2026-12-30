# All providers are mocked. These tests NEVER call AWS or create resources.
# Run: terraform init -backend=false && terraform test
mock_provider "aws" {}

variables {
  owner = "test-owner"
}

run "stg_only_by_default" {
  command = apply

  assert {
    condition     = keys(aws_ecr_repository.postgrest) == ["stg"] && keys(aws_iam_role_policy.execution) == ["stg"]
    error_message = "By default only stg resources exist."
  }
}

run "each_environment_reads_only_its_own" {
  command = apply

  variables {
    environments = ["stg", "prd"]
  }

  assert {
    condition = (
      aws_ecr_repository.postgrest["stg"].arn != aws_ecr_repository.postgrest["prd"].arn &&
      data.aws_secretsmanager_secret.db_authenticator["stg"].arn != data.aws_secretsmanager_secret.db_authenticator["prd"].arn
    )
    error_message = "Test setup: mocked per-environment identifiers must differ."
  }

  assert {
    condition = alltrue([for e in ["stg", "prd"] : (
      aws_ecr_repository.postgrest[e].name == "test-owner-cs-app-${e}-postgrest" &&
      aws_ecr_repository.postgrest[e].image_tag_mutability == "IMMUTABLE" &&
      data.aws_secretsmanager_secret.db_authenticator[e].name == "test-owner-cs-db-authenticator-${e}" &&
      aws_iam_role_policy.execution[e].role == "test-owner-cs-app-${e}-execution"
    )])
    error_message = "Names must match infra/app, infra/nrag-aurora and ecs_deploy.py, and image tags must be immutable."
  }

  # Whole-policy check: exactly these two statements, no wildcard.
  assert {
    condition = alltrue([for e in ["stg", "prd"] : jsondecode(aws_iam_role_policy.execution[e].policy).Statement == [
      {
        Sid      = "PullOwnPostgrestImage"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource = aws_ecr_repository.postgrest[e].arn
      },
      {
        Sid      = "ReadOwnAuthenticatorSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.db_authenticator[e].arn
      },
    ]])
    error_message = "The execution role may only pull its own PostgREST image and read its own authenticator secret."
  }
}

run "reject_unknown_environment" {
  command = plan

  variables {
    environments = ["dev"]
  }

  expect_failures = [var.environments]
}

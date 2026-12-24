# All providers are mocked. These tests NEVER call AWS or create resources.
# Run: terraform init -backend=false && terraform test
#
# These tests check the resources this configuration declares. They do not prove that Cognito accepts the
# settings or how AWS evaluates the policy; the README "앱 인증 사용자 풀" section lists what a person checks
# after apply. The mock provider invents a different id and arn for every pool, which is what lets the
# isolation run tell the stg pool from the prd pool.
mock_provider "aws" {}

variables {
  owner = "test-owner"
}

# Requirements: pool settings. AC-4: owner prefix and Owner tag.
run "stg_user_pool" {
  command = apply

  assert {
    condition     = { for k, p in aws_cognito_user_pool.app : k => p.name } == { stg = "test-owner-cs-app-stg" }
    error_message = "By default only the stg pool exists, with the owner prefix."
  }

  # The Owner tag comes from the provider's default_tags, which a mocked provider does not apply, so read the file.
  assert {
    condition     = length(regexall("default_tags\\s*\\{\\s*tags\\s*=\\s*\\{\\s*Owner\\s*=\\s*var\\.owner\\s*\\}\\s*\\}", file("${path.module}/versions.tf"))) == 1
    error_message = "versions.tf must tag every resource with Owner = var.owner through default_tags."
  }

  assert {
    condition     = aws_cognito_user_pool.app["stg"].tags == tomap({ Environment = "stg" })
    error_message = "The pool carries its environment as a tag (Owner is added by default_tags)."
  }

  assert {
    condition     = aws_cognito_user_pool.app["stg"].user_pool_tier == "ESSENTIALS"
    error_message = "The pool uses the Essentials tier (refresh token rotation needs it)."
  }

  # Sign-in options cannot be changed after creation.
  assert {
    condition = (
      aws_cognito_user_pool.app["stg"].alias_attributes == toset(["email"]) &&
      aws_cognito_user_pool.app["stg"].username_attributes == null
    )
    error_message = "Email is an alias; the Username stays an app-made id (not username_attributes)."
  }

  assert {
    condition     = one(aws_cognito_user_pool.app["stg"].username_configuration).case_sensitive == false
    error_message = "Usernames and email aliases are case insensitive."
  }

  # A CSV user import job does not start in a pool with no auto-verified attribute (MEG-361, MEG-362).
  assert {
    condition     = aws_cognito_user_pool.app["stg"].auto_verified_attributes == toset(["email"])
    error_message = "Email must be the only auto-verified attribute, or the account import job cannot start."
  }

  assert {
    condition     = length(aws_cognito_user_pool.app["stg"].schema) == 0
    error_message = "No required or custom attributes: they cannot be removed later."
  }

  assert {
    condition     = one(aws_cognito_user_pool.app["stg"].admin_create_user_config).allow_admin_create_user_only == true
    error_message = "Self sign-up must be off."
  }

  assert {
    condition = [
      for m in one(aws_cognito_user_pool.app["stg"].account_recovery_setting).recovery_mechanism : { name = m.name, priority = m.priority }
    ] == [{ name = "admin_only", priority = 1 }]
    error_message = "Account recovery is admin_only: nobody can trigger a reset mail from outside."
  }

  assert {
    condition     = aws_cognito_user_pool.app["stg"].deletion_protection == "ACTIVE"
    error_message = "Deletion protection must be on."
  }

  # The cleanup steps remove this line locally. Lifecycle settings are not readable as attributes, so read the file.
  assert {
    condition     = length(regexall("(?m)^\\s*prevent_destroy = true\\s*$", file("${path.module}/main.tf"))) == 1
    error_message = "main.tf must keep prevent_destroy = true on the user pool (cleanup edits are not committed)."
  }

  assert {
    condition = (
      aws_cognito_user_pool.app["stg"].mfa_configuration == "OFF" &&
      length(aws_cognito_user_pool.app["stg"].software_token_mfa_configuration) == 0 &&
      length(aws_cognito_user_pool.app["stg"].sms_configuration) == 0
    )
    error_message = "MFA is off and the pool has no SMS setup."
  }

  assert {
    condition = (
      one(aws_cognito_user_pool.app["stg"].password_policy).minimum_length == 8 &&
      one(aws_cognito_user_pool.app["stg"].password_policy).require_lowercase == false &&
      one(aws_cognito_user_pool.app["stg"].password_policy).require_uppercase == false &&
      one(aws_cognito_user_pool.app["stg"].password_policy).require_numbers == false &&
      one(aws_cognito_user_pool.app["stg"].password_policy).require_symbols == false
    )
    error_message = "Passwords: 8 characters or more, no required character classes (decision 2026-12-23)."
  }

  # No custom code and no mail setup. Auto verification of email is on (checked above, MEG-362);
  # callers keep mail off by creating users with SUPPRESS and email_verified=true.
  assert {
    condition = (
      length(aws_cognito_user_pool.app["stg"].lambda_config) == 0 &&
      length(aws_cognito_user_pool.app["stg"].email_configuration) == 0
    )
    error_message = "No Lambda triggers or mail setup."
  }
}

# Requirements: client settings.
run "stg_app_client" {
  command = apply

  assert {
    condition = keys(aws_cognito_user_pool_client.app) == ["stg"] && (
      aws_cognito_user_pool_client.app["stg"].name == "test-owner-cs-app-stg-backend" &&
      aws_cognito_user_pool_client.app["stg"].user_pool_id == aws_cognito_user_pool.app["stg"].id
    )
    error_message = "One client in the stg pool, with the owner prefix."
  }

  assert {
    condition     = aws_cognito_user_pool_client.app["stg"].generate_secret == false
    error_message = "The client has no secret."
  }

  assert {
    condition     = aws_cognito_user_pool_client.app["stg"].explicit_auth_flows == toset(["ALLOW_ADMIN_USER_PASSWORD_AUTH"])
    error_message = "Only the admin (IAM-signed) password flow: no SRP, no USER_PASSWORD_AUTH, no REFRESH_TOKEN_AUTH."
  }

  assert {
    condition = [
      for r in aws_cognito_user_pool_client.app["stg"].refresh_token_rotation : { feature = r.feature, grace = r.retry_grace_period_seconds }
    ] == [{ feature = "ENABLED", grace = 60 }]
    error_message = "Refresh token rotation is on with a 60 second grace period."
  }

  assert {
    condition     = aws_cognito_user_pool_client.app["stg"].enable_token_revocation == true
    error_message = "Token revocation must be on (logout uses RevokeToken)."
  }

  assert {
    condition     = aws_cognito_user_pool_client.app["stg"].prevent_user_existence_errors == "ENABLED"
    error_message = "A missing account must look like a wrong password."
  }

  assert {
    condition = (
      aws_cognito_user_pool_client.app["stg"].access_token_validity == 1 &&
      aws_cognito_user_pool_client.app["stg"].id_token_validity == 1 &&
      aws_cognito_user_pool_client.app["stg"].refresh_token_validity == 7 &&
      [for u in aws_cognito_user_pool_client.app["stg"].token_validity_units : { access = u.access_token, id = u.id_token, refresh = u.refresh_token }] == [{ access = "hours", id = "hours", refresh = "days" }]
    )
    error_message = "Access and ID tokens last 1 hour, refresh tokens 7 days."
  }

  assert {
    condition     = aws_cognito_user_pool_client.app["stg"].write_attributes == toset(["locale"])
    error_message = "Users must not be able to change their own email (the sign-in alias) with their token."
  }

  assert {
    condition     = aws_cognito_user_pool_client.app["stg"].allowed_oauth_flows_user_pool_client == false
    error_message = "Managed login (OAuth) is not used."
  }
}

# Design 4.7: the whole policy, nothing extra.
run "task_role_permissions" {
  command = apply

  assert {
    condition     = keys(aws_iam_role_policy.auth) == ["stg"] && aws_iam_role_policy.auth["stg"].role == "test-owner-cs-app-stg-task" && aws_iam_role_policy.auth["stg"].name == "app-auth"
    error_message = "The policy attaches to the stg task role created by infra/app."
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.auth["stg"].policy).Statement == [
      {
        Sid    = "OwnUserPool"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminInitiateAuth",
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminDeleteUser",
        ]
        Resource = aws_cognito_user_pool.app["stg"].arn
      },
    ]
    error_message = "The task role gets exactly the four admin actions on its own pool: no list, update or import."
  }

  assert {
    condition     = !strcontains(aws_iam_role_policy.auth["stg"].policy, "*")
    error_message = "No wildcard in actions or resources."
  }
}

# MEG-361 AC-6: the import role may only write to its own pool's log group.
run "user_import_role" {
  command = apply

  assert {
    condition = (
      keys(aws_iam_role.user_import) == ["stg"] &&
      aws_iam_role.user_import["stg"].name == "test-owner-cs-app-stg-user-import" &&
      aws_iam_role_policy.user_import["stg"].role == aws_iam_role.user_import["stg"].name
    )
    error_message = "One import role in stg, with the owner prefix, and the policy is attached to it."
  }

  # The name is fixed by Cognito; another name would leave the role without access to the real log group.
  assert {
    condition = (
      aws_cloudwatch_log_group.user_import["stg"].name == "/aws/cognito/userpools/${aws_cognito_user_pool.app["stg"].id}/test-owner-cs-app-stg" &&
      aws_cloudwatch_log_group.user_import["stg"].retention_in_days == 30
    )
    error_message = "The log group is the one Cognito uses for this pool, kept for 30 days."
  }

  assert {
    condition = jsondecode(aws_iam_role.user_import["stg"].assume_role_policy).Statement == [
      {
        Effect    = "Allow"
        Action    = "sts:AssumeRole"
        Principal = { Service = "cognito-idp.amazonaws.com" }
        Condition = { ArnEqualsIfExists = { "aws:SourceArn" = aws_cognito_user_pool.app["stg"].arn } }
      },
    ]
    error_message = "Only Cognito may assume the role, and only for this pool when it names one."
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.user_import["stg"].policy).Statement == [
      {
        Sid    = "OwnImportLogGroup"
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:DescribeLogStreams",
          "logs:PutLogEvents",
        ]
        Resource = [
          aws_cloudwatch_log_group.user_import["stg"].arn,
          "${aws_cloudwatch_log_group.user_import["stg"].arn}:*",
        ]
      },
    ]
    error_message = "The import role gets the four documented log actions on its own log group and nothing on the pool."
  }
}

# AC-1 with both environments on: the stg role cannot call the prd pool, and the other way round.
# Own state: going back to stg only would destroy the prd pool, which prevent_destroy refuses.
run "environments_are_isolated" {
  command   = apply
  state_key = "both_environments"

  variables {
    environments = ["stg", "prd"]
  }

  assert {
    condition = (
      keys(aws_cognito_user_pool.app) == ["prd", "stg"] &&
      keys(aws_cognito_user_pool_client.app) == ["prd", "stg"] &&
      keys(aws_iam_role_policy.auth) == ["prd", "stg"]
    )
    error_message = "Each environment has its own pool, client and role policy."
  }

  # Without this the checks below could pass with two indistinguishable pools.
  assert {
    condition = (
      aws_cognito_user_pool.app["stg"].arn != aws_cognito_user_pool.app["prd"].arn &&
      aws_cognito_user_pool.app["stg"].id != aws_cognito_user_pool.app["prd"].id
    )
    error_message = "The two pools must be different resources."
  }

  assert {
    condition = alltrue([
      for env, p in aws_iam_role_policy.auth : p.role == "test-owner-cs-app-${env}-task" && [
        for s in jsondecode(p.policy).Statement : s.Resource
      ] == [aws_cognito_user_pool.app[env].arn]
    ])
    error_message = "A task role may only name its own environment's pool."
  }

  assert {
    condition = (
      !strcontains(aws_iam_role_policy.auth["stg"].policy, aws_cognito_user_pool.app["prd"].arn) &&
      !strcontains(aws_iam_role_policy.auth["prd"].policy, aws_cognito_user_pool.app["stg"].arn)
    )
    error_message = "The stg role must not be able to call the prd pool (and prd not stg)."
  }

  assert {
    condition = alltrue([
      for env, c in aws_cognito_user_pool_client.app :
      c.user_pool_id == aws_cognito_user_pool.app[env].id && c.name == "test-owner-cs-app-${env}-backend"
    ])
    error_message = "A client belongs to its own environment's pool."
  }

  assert {
    condition     = { for k, p in aws_cognito_user_pool.app : k => p.name } == { stg = "test-owner-cs-app-stg", prd = "test-owner-cs-app-prd" }
    error_message = "Pool names carry the owner prefix and the environment."
  }

  assert {
    condition     = output.user_pool_ids == { for e, p in aws_cognito_user_pool.app : e => p.id } && output.client_ids == { for e, c in aws_cognito_user_pool_client.app : e => c.id }
    error_message = "Outputs give each environment its own pool id and client id."
  }
}

# MEG-361 AC-6 with both environments on.
run "import_roles_are_isolated" {
  command   = apply
  state_key = "both_environments"

  variables {
    environments = ["stg", "prd"]
  }

  # Without this the checks below could pass with two indistinguishable log groups.
  assert {
    condition = (
      aws_cloudwatch_log_group.user_import["stg"].arn != aws_cloudwatch_log_group.user_import["prd"].arn &&
      aws_cloudwatch_log_group.user_import["stg"].name != aws_cloudwatch_log_group.user_import["prd"].name
    )
    error_message = "The two log groups must be different resources."
  }

  assert {
    condition = alltrue([
      for env, p in aws_iam_role_policy.user_import : p.role == "test-owner-cs-app-${env}-user-import" && flatten([
        for s in jsondecode(p.policy).Statement : s.Resource
      ]) == [aws_cloudwatch_log_group.user_import[env].arn, "${aws_cloudwatch_log_group.user_import[env].arn}:*"]
    ])
    error_message = "An import role may only name its own environment's log group."
  }

  assert {
    condition = alltrue([
      for env, r in aws_iam_role.user_import :
      jsondecode(r.assume_role_policy).Statement[0].Condition.ArnEqualsIfExists["aws:SourceArn"] == aws_cognito_user_pool.app[env].arn
    ])
    error_message = "An import role's trust policy names its own environment's pool."
  }

  assert {
    condition     = output.user_import_role_arns == { for e, r in aws_iam_role.user_import : e => r.arn }
    error_message = "The output gives each environment its own import role."
  }
}

run "reject_unknown_environment" {
  command = plan

  variables {
    environments = ["dev"]
  }

  expect_failures = [var.environments]
}

run "reject_long_owner" {
  command = plan

  variables {
    owner = "abcdefghijklmnopqrstuvwxyz"
  }

  expect_failures = [var.owner]
}

# The owner becomes the name prefix (AC-4); an empty or upper-case owner would break the role name match.
run "reject_bad_owner" {
  command = plan

  variables {
    owner = "Test_Owner"
  }

  expect_failures = [var.owner]
}

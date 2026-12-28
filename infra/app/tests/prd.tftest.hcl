# MEG-367: adding prd next to a running stg, and turning on S3, Cognito and PostgREST in prd.
# All providers are mocked. These tests NEVER call AWS or create resources.
#
# The first two runs share one state: run 1 applies stg alone, run 2 plans adding prd to it.
# - A resource whose address changes is created again, so its ID is unknown in run 2 and the assertion fails.
# - A mocked provider plans every change in place, even one that forces replacement in AWS. So both runs also compare
#   the attributes that force replacement (names, address ranges, certificate names) with the same values.
# To see the counts (16 to add, 0 to change, 0 to destroy): terraform test -verbose -filter=tests\prd.tftest.hcl
# The real plan must still be read before apply: these tests do not know what is in the real state.
mock_provider "aws" {
  # Looked-up values are fixed. Random ones differ between runs and would show up as changes.
  mock_data "aws_vpc" {
    defaults = { id = "vpc-00000000000000000" }
  }
  mock_data "aws_security_group" {
    defaults = { id = "sg-00000000000000000" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.nrag_reader["stg"]
    values = { arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:test-owner-nrag-reader-stg-mock" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.nrag_reader["prd"]
    values = { arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:test-owner-nrag-reader-prd-mock" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-northeast-2a", "ap-northeast-2c"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_data "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_data "aws_route_table" {
    defaults = { routes = [] }
  }
  mock_data "aws_rds_cluster" {
    defaults = { arn = "arn:aws:rds:ap-northeast-2:000000000000:cluster:test", endpoint = "db.cluster-mock.example" }
  }
  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:ap-northeast-2:000000000000:certificate/mock"
      domain_validation_options = [
        { domain_name = "example.click", resource_record_name = "_a.example.click.", resource_record_type = "CNAME", resource_record_value = "_a.acm-validations.aws." },
        { domain_name = "stg.example.click", resource_record_name = "_b.stg.example.click.", resource_record_type = "CNAME", resource_record_value = "_b.acm-validations.aws." },
      ]
    }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  # The ARNs below are fixed because the provider checks their shape. The IDs stay random on purpose.
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-2:000000000000:loadbalancer/app/mock/0" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-2:000000000000:listener/app/mock/0/0" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-2:000000000000:targetgroup/mock/0" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:ap-northeast-2:000000000000:certificate/mock" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-2:000000000000:cluster/mock" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-2:000000000000:task-definition/mock:1" }
  }

  # What infra/app-auth creates for each environment.
  override_data {
    target = data.aws_cognito_user_pool.app["stg"]
    values = { name = "test-owner-cs-app-stg" }
  }
  override_data {
    target = data.aws_cognito_user_pool.app["prd"]
    values = { name = "test-owner-cs-app-prd" }
  }
  override_data {
    target = data.aws_cognito_user_pool_client.app["stg"]
    values = { name = "test-owner-cs-app-stg-backend" }
  }
  override_data {
    target = data.aws_cognito_user_pool_client.app["prd"]
    values = { name = "test-owner-cs-app-prd-backend" }
  }
}

# prd fully on AWS, stg as it is today.
variables {
  owner                = "test-owner"
  domain_name          = "example.click"
  environments         = ["stg", "prd"]
  postgrest_image_tags = { prd = "0123456789abcdef0123456789abcdef01234567" }
  app_settings = {
    stg = {
      SUPABASE_URL           = "https://stg.example.supabase.co"
      NOTE_IMAGE_BUCKET      = "stg-notes"
      GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
      IMAGE_STORAGE          = "supabase"
      AI_DAILY_BUDGET_USD    = "1"
      AI_MONTHLY_BUDGET_USD  = "10"
      AI_INPUT_USD_PER_MTOK  = "1"
      AI_OUTPUT_USD_PER_MTOK = "2"
      AUTH_PROVIDER          = "supabase"
    }
    prd = {
      SUPABASE_URL           = "https://prd.example.supabase.co"
      NOTE_IMAGE_BUCKET      = "test-owner-cs-learning-note-images-prd"
      GLOSSARY_IMAGE_BUCKET  = "test-owner-cs-learning-glossary-images-prd"
      IMAGE_STORAGE          = "s3"
      AI_DAILY_BUDGET_USD    = "1"
      AI_MONTHLY_BUDGET_USD  = "10"
      AI_INPUT_USD_PER_MTOK  = "1"
      AI_OUTPUT_USD_PER_MTOK = "2"
      AUTH_PROVIDER          = "cognito"
      COGNITO_REGION         = "ap-northeast-2"
      COGNITO_USER_POOL_ID   = "ap-northeast-2_mockprd"
      COGNITO_CLIENT_ID      = "mockprdclient"
    }
  }
}

run "stg_alone" {
  command = apply

  variables {
    environments         = ["stg"]
    postgrest_image_tags = {}
    app_settings         = { stg = var.app_settings.stg }
  }

  assert {
    condition     = length(data.aws_cognito_user_pool.app) == 0 && length(data.aws_cognito_user_pool_client.app) == 0
    error_message = "With supabase the plan must not look up a user pool."
  }

  # The same assertion as in the next run.
  assert {
    condition = (
      aws_lb.main.name == "test-owner-cs-app" && !aws_lb.main.internal && aws_lb.main.load_balancer_type == "application" &&
      aws_acm_certificate.main.domain_name == "example.click" &&
      toset(aws_acm_certificate.main.subject_alternative_names) == toset(["stg.example.click"]) &&
      aws_route53_zone.main.name == "example.click" && aws_ecs_cluster.main.name == "test-owner-cs-app" &&
      aws_subnet.alb[*].cidr_block == ["10.86.10.0/24", "10.86.11.0/24"] && aws_subnet.app[*].cidr_block == ["10.86.20.0/24", "10.86.21.0/24"] &&
      [for g in [aws_security_group.alb, aws_security_group.app, aws_security_group.db_job] : g.name] == ["test-owner-cs-app-alb", "test-owner-cs-app-app", "test-owner-cs-app-db-job"] &&
      aws_lb_target_group.app["stg"].name == "test-owner-cs-stg" && aws_ecs_service.app["stg"].name == "test-owner-cs-app-stg"
    )
    error_message = "An attribute that forces replacement of a shared or stg resource changed."
  }
}

# AC-2, AC-3: prd is added to the state of the run above.
run "adding_prd_keeps_shared_resources" {
  command = plan

  assert {
    condition = alltrue([for id in concat(
      [
        aws_lb.main.id, aws_lb_listener.http.id, aws_lb_listener.https.id,
        aws_acm_certificate.main.id, aws_acm_certificate_validation.main.id, aws_route53_zone.main.id,
        aws_ecs_cluster.main.id, aws_security_group.alb.id, aws_security_group.app.id, aws_security_group.db_job.id,
      ],
      aws_subnet.alb[*].id, aws_subnet.app[*].id,
      [for r in aws_route53_record.cert_validation : r.id],
    ) : id != ""])
    error_message = "Adding prd must not re-create the ALB, listeners, certificate, hosted zone, cluster, security groups or subnets."
  }

  # The same assertion as in the run above.
  assert {
    condition = (
      aws_lb.main.name == "test-owner-cs-app" && !aws_lb.main.internal && aws_lb.main.load_balancer_type == "application" &&
      aws_acm_certificate.main.domain_name == "example.click" &&
      toset(aws_acm_certificate.main.subject_alternative_names) == toset(["stg.example.click"]) &&
      aws_route53_zone.main.name == "example.click" && aws_ecs_cluster.main.name == "test-owner-cs-app" &&
      aws_subnet.alb[*].cidr_block == ["10.86.10.0/24", "10.86.11.0/24"] && aws_subnet.app[*].cidr_block == ["10.86.20.0/24", "10.86.21.0/24"] &&
      [for g in [aws_security_group.alb, aws_security_group.app, aws_security_group.db_job] : g.name] == ["test-owner-cs-app-alb", "test-owner-cs-app-app", "test-owner-cs-app-db-job"] &&
      aws_lb_target_group.app["stg"].name == "test-owner-cs-stg" && aws_ecs_service.app["stg"].name == "test-owner-cs-app-stg"
    )
    error_message = "An attribute that forces replacement of a shared or stg resource changed."
  }

  assert {
    condition = alltrue([for id in [
      aws_ecs_service.app["stg"].id, aws_ecs_task_definition.app["stg"].id, aws_lb_target_group.app["stg"].id,
      aws_lb_listener_rule.app["stg"].id, aws_secretsmanager_secret.app["stg"].id, aws_cloudwatch_log_group.app["stg"].id,
      aws_ecr_repository.app["stg-backend"].id, aws_ecr_repository.app["stg-frontend"].id, aws_route53_record.app["stg"].id,
      aws_iam_role.execution["stg"].id, aws_iam_role.task["stg"].id, aws_iam_role.deploy["stg"].id,
    ] : id != ""])
    error_message = "Adding prd must not re-create any stg resource."
  }

  # The root address stays on Vercel until the cutover: no app record for it, only the certificate check records.
  assert {
    condition     = keys(aws_route53_record.app) == ["stg"] && toset(keys(aws_route53_record.cert_validation)) == toset(["example.click", "stg.example.click"])
    error_message = "Adding prd must not create a DNS record for the root address."
  }

  assert {
    condition = (
      aws_lb_listener_rule.app["stg"].priority == 200 && aws_lb_listener_rule.app["prd"].priority == 100 &&
      one(one(aws_lb_listener_rule.app["stg"].condition).host_header).values == toset(["stg.example.click"]) &&
      one(one(aws_lb_listener_rule.app["prd"].condition).host_header).values == toset(["example.click"])
    )
    error_message = "Each environment has its own rule priority and matches only its own address."
  }

  # The first task starts only when a person enables the deploy workflow.
  assert {
    condition     = aws_ecs_service.app["prd"].desired_count == 0
    error_message = "Creating prd must not start a task."
  }
}

# AC-4: with S3, Cognito and PostgREST on in prd only, nothing in prd names a stg resource and the reverse.
run "prd_uses_only_prd_resources" {
  command = apply

  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.app["prd"].container_definitions) : c.name] == ["backend", "frontend", "postgrest"] &&
      [for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.name] == ["backend", "frontend"]
    )
    error_message = "PostgREST can be on in prd alone."
  }

  assert {
    condition = alltrue([for name, value in {
      APP_ENV               = "prd"
      ALLOWED_ORIGINS       = "https://example.click"
      SUPABASE_URL          = "https://prd.example.supabase.co"
      IMAGE_STORAGE         = "s3"
      NOTE_IMAGE_BUCKET     = "test-owner-cs-learning-note-images-prd"
      GLOSSARY_IMAGE_BUCKET = "test-owner-cs-learning-glossary-images-prd"
      AUTH_PROVIDER         = "cognito"
      COGNITO_REGION        = "ap-northeast-2"
      COGNITO_USER_POOL_ID  = "ap-northeast-2_mockprd"
      COGNITO_CLIENT_ID     = "mockprdclient"
      NRAG_DATABASE         = "nrag_prd"
      DB_REST_URL           = "http://127.0.0.1:3000"
    } : contains(jsondecode(aws_ecs_task_definition.app["prd"].container_definitions)[0].environment, { name = name, value = value })])
    error_message = "The prd backend must receive its own S3, Cognito and PostgREST settings."
  }

  assert {
    condition = (
      { for v in jsondecode(aws_ecs_task_definition.app["prd"].container_definitions)[2].environment : v.name => v.value }["PGDATABASE"] == "cs_prd" &&
      { for v in jsondecode(aws_ecs_task_definition.app["prd"].container_definitions)[2].environment : v.name => v.value }["PGUSER"] == "cs_authenticator_prd" &&
      data.aws_secretsmanager_secret.db_authenticator["prd"].name == "test-owner-cs-db-authenticator-prd" &&
      data.aws_secretsmanager_secret.nrag_reader["prd"].name == "test-owner-nrag-reader-prd" &&
      keys(data.aws_secretsmanager_secret.db_authenticator) == ["prd"]
    )
    error_message = "PostgREST in prd uses the prd database, login role and secret."
  }

  # Every secret reference in a task points to that environment's secrets.
  assert {
    condition = alltrue([for e, own in {
      stg = [aws_secretsmanager_secret.app["stg"].arn]
      prd = [aws_secretsmanager_secret.app["prd"].arn, data.aws_secretsmanager_secret.db_authenticator["prd"].arn]
      } : alltrue(flatten([
        for c in jsondecode(aws_ecs_task_definition.app[e].container_definitions) : [
          for s in c.secrets : anytrue([for arn in own : startswith(s.valueFrom, "${arn}:")])
        ]
    ]))])
    error_message = "A task may read only its own environment's secrets."
  }

  # Catches any future setting or permission that names the other environment. Whole words only: "postgrest" contains "stg".
  assert {
    condition = alltrue([for e, other in { stg = "prd", prd = "stg" } : length(regexall("[^a-z0-9]${other}[^a-z0-9]", join("\n", [
      aws_ecs_task_definition.app[e].container_definitions,
      aws_iam_role_policy.execution[e].policy, aws_iam_role_policy.task[e].policy, aws_iam_role_policy.deploy[e].policy,
      aws_iam_role.deploy[e].assume_role_policy,
    ]))) == 0])
    error_message = "A task definition or a role policy names the other environment."
  }
}

run "both_environments_fully_on_aws" {
  command = plan

  variables {
    postgrest_image_tags = {
      stg = "0123456789abcdef0123456789abcdef01234567"
      prd = "0123456789abcdef0123456789abcdef01234567"
    }
    app_settings = {
      prd = var.app_settings.prd
      stg = merge(var.app_settings.stg, {
        IMAGE_STORAGE         = "s3"
        NOTE_IMAGE_BUCKET     = "test-owner-cs-learning-note-images-stg"
        GLOSSARY_IMAGE_BUCKET = "test-owner-cs-learning-glossary-images-stg"
        AUTH_PROVIDER         = "cognito"
        COGNITO_REGION        = "ap-northeast-2"
        COGNITO_USER_POOL_ID  = "ap-northeast-2_mockstg"
        COGNITO_CLIENT_ID     = "mockstgclient"
      })
    }
  }

  assert {
    condition     = keys(data.aws_cognito_user_pool.app) == ["prd", "stg"]
    error_message = "Both environments can run on S3, Cognito and Aurora at once."
  }
}

# --- prd turns S3, Cognito and PostgREST on together or not at all (no mix of AWS and Supabase in production). ---

# The first apply creates prd this way: the buckets, the pool and the PostgREST image do not exist yet.
run "prd_accepts_all_three_off" {
  command = plan

  variables {
    postgrest_image_tags = {}
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, {
        IMAGE_STORAGE         = "supabase"
        NOTE_IMAGE_BUCKET     = "prd-notes"
        GLOSSARY_IMAGE_BUCKET = "prd-glossary"
        AUTH_PROVIDER         = "supabase"
      })
    }
  }

  assert {
    condition     = [for c in jsondecode(aws_ecs_task_definition.app["prd"].container_definitions) : c.name] == ["backend", "frontend"] && length(data.aws_cognito_user_pool.app) == 0
    error_message = "prd can be created before S3, Cognito and PostgREST are ready."
  }
}

# All three on is accepted in "prd_uses_only_prd_resources". The next four are the mixes that no other rule rejects.
run "reject_prd_postgrest_and_cognito_without_s3" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, {
        IMAGE_STORAGE         = "supabase"
        NOTE_IMAGE_BUCKET     = "prd-notes"
        GLOSSARY_IMAGE_BUCKET = "prd-glossary"
      })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_prd_postgrest_and_s3_without_cognito" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { AUTH_PROVIDER = "supabase" })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_prd_s3_alone" {
  command = plan

  variables {
    postgrest_image_tags = {}
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { AUTH_PROVIDER = "supabase" })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_prd_postgrest_alone" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, {
        IMAGE_STORAGE         = "supabase"
        NOTE_IMAGE_BUCKET     = "prd-notes"
        GLOSSARY_IMAGE_BUCKET = "prd-glossary"
        AUTH_PROVIDER         = "supabase"
      })
    }
  }

  expect_failures = [var.app_settings]
}

# --- Combinations that stay blocked. Each run changes one thing in the valid configuration above. ---

run "reject_prd_with_stg_note_bucket" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { NOTE_IMAGE_BUCKET = "test-owner-cs-learning-note-images-stg" })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_prd_with_stg_glossary_bucket" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { GLOSSARY_IMAGE_BUCKET = "test-owner-cs-learning-glossary-images-stg" })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_stg_with_prd_bucket" {
  command = plan

  variables {
    app_settings = {
      stg = merge(var.app_settings.stg, {
        IMAGE_STORAGE         = "s3"
        NOTE_IMAGE_BUCKET     = "test-owner-cs-learning-note-images-prd"
        GLOSSARY_IMAGE_BUCKET = "test-owner-cs-learning-glossary-images-prd"
      })
      prd = var.app_settings.prd
    }
  }

  expect_failures = [var.app_settings]
}

# All three off, but with the other environment's S3 bucket name.
run "reject_supabase_with_other_environment_s3_bucket" {
  command = plan

  variables {
    postgrest_image_tags = {}
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, {
        IMAGE_STORAGE         = "supabase"
        NOTE_IMAGE_BUCKET     = "test-owner-cs-learning-note-images-stg"
        GLOSSARY_IMAGE_BUCKET = "prd-glossary"
        AUTH_PROVIDER         = "supabase"
      })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_same_supabase_project" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { SUPABASE_URL = "https://STG.example.supabase.co/" })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_same_supabase_project_with_port" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { SUPABASE_URL = "https://stg.example.supabase.co:443" })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_same_supabase_project_with_slashes" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { SUPABASE_URL = "https://stg.example.supabase.co//" })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_same_supabase_project_with_http" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { SUPABASE_URL = "http://stg.example.supabase.co" })
    }
  }

  expect_failures = [var.app_settings]
}

# The database is still Supabase in prd: every Cognito login would be a 401.
run "reject_cognito_in_prd_without_aurora" {
  command = plan

  variables {
    postgrest_image_tags = {}
  }

  expect_failures = [var.app_settings]
}

# Aurora in prd does not allow Cognito in stg.
run "reject_cognito_in_stg_with_aurora_in_prd" {
  command = plan

  variables {
    app_settings = {
      prd = var.app_settings.prd
      stg = merge(var.app_settings.stg, {
        AUTH_PROVIDER        = "cognito"
        COGNITO_REGION       = "ap-northeast-2"
        COGNITO_USER_POOL_ID = "ap-northeast-2_mockstg"
        COGNITO_CLIENT_ID    = "mockstgclient"
      })
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_cognito_without_client_id" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = { for k, v in var.app_settings.prd : k => v if k != "COGNITO_CLIENT_ID" }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_cognito_without_pool_id" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = { for k, v in var.app_settings.prd : k => v if k != "COGNITO_USER_POOL_ID" }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_cognito_region_mismatch" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { COGNITO_REGION = "ap-northeast-1" })
    }
  }

  expect_failures = [var.app_settings]
}

# IDs do not show their environment, so the plan looks up the names.
run "reject_prd_with_stg_user_pool" {
  command = plan

  override_data {
    target = data.aws_cognito_user_pool.app["prd"]
    values = { name = "test-owner-cs-app-stg" }
  }

  expect_failures = [data.aws_cognito_user_pool.app]
}

run "reject_prd_with_stg_app_client" {
  command = plan

  override_data {
    target = data.aws_cognito_user_pool_client.app["prd"]
    values = { name = "test-owner-cs-app-stg-backend" }
  }

  expect_failures = [data.aws_cognito_user_pool_client.app]
}

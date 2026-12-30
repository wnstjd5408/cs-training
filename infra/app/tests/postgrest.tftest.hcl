# MEG-364: the PostgREST container and its switch (postgrest_image_tags).
# All providers are mocked. These tests NEVER call AWS or create resources.
mock_provider "aws" {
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
    defaults = { arn = "arn:aws:ecs:ap-northeast-2:000000000000:cluster/mock", id = "arn:aws:ecs:ap-northeast-2:000000000000:cluster/mock" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-2:000000000000:task-definition/mock:1" }
  }
}

variables {
  owner        = "test-owner"
  domain_name  = "example.click"
  environments = ["stg", "prd"]
  app_settings = { for env in ["stg", "prd"] : env => {
    SUPABASE_URL           = "https://${env}.example.supabase.co"
    NOTE_IMAGE_BUCKET      = "${env}-notes"
    GLOSSARY_IMAGE_BUCKET  = "${env}-glossary"
    IMAGE_STORAGE          = "supabase"
    AI_DAILY_BUDGET_USD    = "1"
    AI_MONTHLY_BUDGET_USD  = "10"
    AI_INPUT_USD_PER_MTOK  = "1"
    AI_OUTPUT_USD_PER_MTOK = "2"
    AUTH_PROVIDER          = "supabase"
  } }
}

# Off (the default): nothing about PostgREST reaches a task definition, so an existing environment sees no change.
run "off_by_default" {
  command = apply

  assert {
    condition = alltrue([for e in ["stg", "prd"] : (
      [for c in jsondecode(aws_ecs_task_definition.app[e].container_definitions) : c.name] == ["backend", "frontend"] &&
      length(regexall("(?i)postgrest|PGRST|DB_REST|authenticator", aws_ecs_task_definition.app[e].container_definitions)) == 0
    )])
    error_message = "With the switch off the task has only backend and frontend, and no trace of PostgREST."
  }

  assert {
    condition = alltrue([for e in ["stg", "prd"] : (
      keys(jsondecode(aws_ecs_task_definition.app[e].container_definitions)[0]) ==
      ["environment", "essential", "healthCheck", "image", "logConfiguration", "name", "portMappings", "readonlyRootFilesystem", "secrets", "stopTimeout"]
    )])
    error_message = "With the switch off the backend definition must not gain a key such as dependsOn."
  }

  assert {
    condition     = length(data.aws_ecr_image.postgrest) == 0 && length(data.aws_secretsmanager_secret.db_authenticator) == 0
    error_message = "With the switch off the plan must not look up the PostgREST image or the authenticator secret."
  }

  assert {
    condition     = alltrue([for e in ["stg", "prd"] : aws_ecs_service.app[e].health_check_grace_period_seconds == 60])
    error_message = "With the switch off the service must not change."
  }
}

# On for stg only.
run "on_for_stg" {
  command = apply

  variables {
    postgrest_image_tags = { stg = "0123456789abcdef0123456789abcdef01234567" }
  }

  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.name] == ["backend", "frontend", "postgrest"] &&
      [for c in jsondecode(aws_ecs_task_definition.app["prd"].container_definitions) : c.name] == ["backend", "frontend"] &&
      length(regexall("(?i)PGRST|DB_REST", aws_ecs_task_definition.app["prd"].container_definitions)) == 0
    )
    error_message = "The switch adds one container to the chosen environment only."
  }

  # AC-4: loopback only. No port mapping, no other container publishes these ports, and the rules in network.tf are unchanged
  # (boundaries.tftest.hcl counts them).
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].portMappings == [] &&
      flatten([for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : [for p in c.portMappings : p.containerPort]]) == [8080] &&
      { for v in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].environment : v.name => v.value }["PGRST_SERVER_HOST"] == "127.0.0.1"
    )
    error_message = "PostgREST listens on 127.0.0.1 and publishes no port."
  }

  # AC-5: a dead PostgREST replaces the task; the app starts only after PostgREST reached the database.
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].essential &&
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].healthCheck == {
        command = ["CMD", "/bin/postgrest", "--ready"], interval = 30, timeout = 5, retries = 10
      } &&
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[0].dependsOn == [{ containerName = "postgrest", condition = "HEALTHY" }] &&
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].stopTimeout == 120
    )
    error_message = "PostgREST is essential, tolerates about 5 minutes without the database, and starts before the backend."
  }

  assert {
    condition     = aws_ecs_service.app["stg"].health_check_grace_period_seconds == 180 && aws_ecs_service.app["prd"].health_check_grace_period_seconds == 60
    error_message = "Three containers starting in turn need a longer grace period, in the chosen environment only."
  }

  # The whole environment: a new variable (an anonymous role, a password, a wider host) has to be added here too.
  assert {
    condition = { for v in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].environment : v.name => v.value } == {
      PGHOST                            = "db.cluster-mock.example"
      PGDATABASE                        = "cs_stg"
      PGUSER                            = "cs_authenticator_stg"
      PGSSLMODE                         = "verify-full"
      PGSSLROOTCERT                     = "/rds-ca.pem"
      PGRST_SERVER_HOST                 = "127.0.0.1"
      PGRST_SERVER_PORT                 = "3000"
      PGRST_ADMIN_SERVER_PORT           = "3001"
      PGRST_DB_SCHEMAS                  = "public"
      PGRST_OPENAPI_MODE                = "disabled"
      PGRST_DB_MAX_ROWS                 = "1000"
      PGRST_DB_POOL                     = "10"
      PGRST_DB_POOL_ACQUISITION_TIMEOUT = "3"
      PGRST_LOG_LEVEL                   = "crit"
    }
    error_message = "PostgREST environment changed (MEG-327 design 4.2)."
  }

  # Secrets arrive only as references, each from this environment's secret.
  assert {
    condition = (
      data.aws_secretsmanager_secret.db_authenticator["stg"].name == "test-owner-cs-db-authenticator-stg" &&
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].secrets == [
        { name = "PGPASSWORD", valueFrom = "${data.aws_secretsmanager_secret.db_authenticator["stg"].arn}:password::" },
        { name = "PGRST_JWT_SECRET", valueFrom = "${aws_secretsmanager_secret.app["stg"].arn}:PGRST_JWT_SECRET::" },
      ] &&
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[0].secrets == [
        for k in ["SUPABASE_SECRET_KEY", "SESSION_SIGNING_KEY", "DB_REST_JWT"] : { name = k, valueFrom = "${aws_secretsmanager_secret.app["stg"].arn}:${k}::" }
      ]
    )
    error_message = "The DB password and signing secret go only to PostgREST, and the token only to the backend."
  }

  assert {
    condition = (
      { for v in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[0].environment : v.name => v.value }["DB_REST_URL"] == "http://127.0.0.1:3000"
    )
    error_message = "The backend must call PostgREST on loopback."
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[2].image ==
      "000000000000.dkr.ecr.ap-northeast-2.amazonaws.com/test-owner-cs-app-stg-postgrest:0123456789abcdef0123456789abcdef01234567"
    )
    error_message = "The image is this environment's repository at the chosen commit."
  }

  # A proxy variable would send http://127.0.0.1:3000 requests, with the token in clear text, out of the task.
  assert {
    condition = alltrue(flatten([
      for e in ["stg", "prd"] : [
        for c in jsondecode(aws_ecs_task_definition.app[e].container_definitions) : [
          for v in concat(c.environment, c.secrets) : !endswith(lower(v.name), "_proxy")
        ]
      ]
    ]))
    error_message = "No container may receive HTTP_PROXY, HTTPS_PROXY, ALL_PROXY or NO_PROXY."
  }
}

run "reject_proxy_in_app_settings" {
  command = plan

  variables {
    environments = ["stg"]
    app_settings = { stg = {
      SUPABASE_URL           = "https://stg.example.supabase.co"
      NOTE_IMAGE_BUCKET      = "stg-notes"
      GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
      IMAGE_STORAGE          = "supabase"
      AI_DAILY_BUDGET_USD    = "1"
      AI_MONTHLY_BUDGET_USD  = "10"
      AI_INPUT_USD_PER_MTOK  = "1"
      AI_OUTPUT_USD_PER_MTOK = "2"
      AUTH_PROVIDER          = "supabase"
      HTTP_PROXY             = "http://proxy.example:3128"
    } }
  }

  expect_failures = [var.app_settings]
}

# The address alone would point the app at a container that is not there.
run "reject_db_rest_url_in_app_settings" {
  command = plan

  variables {
    environments = ["stg"]
    app_settings = { stg = {
      SUPABASE_URL           = "https://stg.example.supabase.co"
      NOTE_IMAGE_BUCKET      = "stg-notes"
      GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
      IMAGE_STORAGE          = "supabase"
      AI_DAILY_BUDGET_USD    = "1"
      AI_MONTHLY_BUDGET_USD  = "10"
      AI_INPUT_USD_PER_MTOK  = "1"
      AI_OUTPUT_USD_PER_MTOK = "2"
      AUTH_PROVIDER          = "supabase"
      DB_REST_URL            = "http://127.0.0.1:3000"
    } }
  }

  expect_failures = [var.app_settings]
}

run "reject_environment_that_does_not_exist" {
  command = plan

  variables {
    environments         = ["stg"]
    postgrest_image_tags = { prd = "0123456789abcdef0123456789abcdef01234567" }
  }

  expect_failures = [var.postgrest_image_tags]
}

run "reject_tag_that_is_not_a_commit" {
  command = plan

  variables {
    postgrest_image_tags = { stg = "bootstrap" }
  }

  expect_failures = [var.postgrest_image_tags]
}

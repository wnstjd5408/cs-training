# MEG-356: MAINTENANCE_MODE, the switch for the cutover maintenance mode, in app_settings. It has no default.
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
    defaults = { arn = "arn:aws:rds:ap-northeast-2:000000000000:cluster:test" }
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

# Left out: no trace of it in any task definition, so an existing environment sees no change.
run "absent_by_default" {
  command = apply

  assert {
    condition     = alltrue([for e in ["stg", "prd"] : !strcontains(aws_ecs_task_definition.app[e].container_definitions, "MAINTENANCE")])
    error_message = "Without the setting no container may receive MAINTENANCE_MODE."
  }
}

run "on_in_one_environment" {
  command = apply

  variables {
    app_settings = {
      stg = merge(var.app_settings.stg, { MAINTENANCE_MODE = "1" })
      prd = var.app_settings.prd
    }
  }

  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[0].environment, { name = "MAINTENANCE_MODE", value = "1" }) &&
      !strcontains(aws_ecs_task_definition.app["prd"].container_definitions, "MAINTENANCE")
    )
    error_message = "The backend of the chosen environment only must receive MAINTENANCE_MODE."
  }
}

run "zero_and_blank_are_accepted" {
  command = plan

  variables {
    app_settings = {
      stg = merge(var.app_settings.stg, { MAINTENANCE_MODE = "0" })
      prd = merge(var.app_settings.prd, { MAINTENANCE_MODE = "" })
    }
  }

  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.app["stg"].container_definitions)[0].environment, { name = "MAINTENANCE_MODE", value = "0" })
    error_message = "0 must reach the backend."
  }
}

run "reject_word" {
  command = plan

  variables {
    app_settings = {
      stg = merge(var.app_settings.stg, { MAINTENANCE_MODE = "true" })
      prd = var.app_settings.prd
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_padded_value" {
  command = plan

  variables {
    app_settings = {
      stg = var.app_settings.stg
      prd = merge(var.app_settings.prd, { MAINTENANCE_MODE = "1 " })
    }
  }

  expect_failures = [var.app_settings]
}

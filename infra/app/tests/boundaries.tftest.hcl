# All providers are mocked. These tests NEVER call AWS or create resources.
# Run: terraform init -backend=false && terraform test
mock_provider "aws" {
  mock_data "aws_vpc" {
    defaults = { id = "vpc-00000000000000000" }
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
  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:ap-northeast-2:000000000000:certificate/mock"
      domain_validation_options = [
        { domain_name = "example.click", resource_record_name = "_a.example.click.", resource_record_type = "CNAME", resource_record_value = "_a.acm-validations.aws." },
        { domain_name = "stg.example.click", resource_record_name = "_b.stg.example.click.", resource_record_type = "CNAME", resource_record_value = "_b.acm-validations.aws." },
      ]
    }
  }
  # Attributes the provider validates as ARNs need ARN-shaped mock values.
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
  mock_data "aws_rds_cluster" {
    defaults = { arn = "arn:aws:rds:ap-northeast-2:000000000000:cluster:test-nrag-aurora" }
  }
}

variables {
  owner       = "test-owner"
  domain_name = "example.click"
}

# AC-2: the app accepts only the nginx port from the ALB; DB subnets get no internet route.
run "network_boundaries" {
  command = apply

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.app_from_alb.referenced_security_group_id == aws_security_group.alb.id &&
      aws_vpc_security_group_ingress_rule.app_from_alb.from_port == 8080 &&
      aws_vpc_security_group_ingress_rule.app_from_alb.to_port == 8080 &&
      aws_vpc_security_group_ingress_rule.app_from_alb.cidr_ipv4 == null
    )
    error_message = "App tasks must accept only the nginx port (8080) and only from the ALB security group."
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.alb_to_app.referenced_security_group_id == aws_security_group.app.id &&
      aws_vpc_security_group_egress_rule.alb_to_app.from_port == 8080 &&
      aws_vpc_security_group_egress_rule.alb_to_app.to_port == 8080
    )
    error_message = "The ALB may send traffic only to nginx in app tasks."
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.app_https.from_port == 443 &&
      aws_vpc_security_group_egress_rule.app_https.to_port == 443
    )
    error_message = "App tasks may only open HTTPS connections."
  }

  assert {
    condition = (
      length(aws_route_table_association.alb) + length(aws_route_table_association.app) == 4 &&
      toset(concat(aws_route_table_association.alb[*].subnet_id, aws_route_table_association.app[*].subnet_id)) ==
      toset(concat(aws_subnet.alb[*].id, aws_subnet.app[*].id)) &&
      alltrue([for a in concat(aws_route_table_association.alb, aws_route_table_association.app) : a.route_table_id == aws_route_table.public.id])
    )
    error_message = "The internet route table must be attached only to the ALB and app subnets (never the DB subnets)."
  }

  assert {
    condition     = aws_route.public_internet.route_table_id == aws_route_table.public.id && aws_route.public_internet.gateway_id == aws_internet_gateway.main.id
    error_message = "The internet route must live only in the public route table."
  }

  assert {
    condition = alltrue([for s in concat(aws_subnet.alb, aws_subnet.app) : !s.map_public_ip_on_launch]) && alltrue([
      for c in concat(aws_subnet.alb[*].cidr_block, aws_subnet.app[*].cidr_block) : !contains(["10.86.0.0/24", "10.86.1.0/24"], c)
    ])
    error_message = "New subnets must not overlap the DB subnets or auto-assign public IPs."
  }

  assert {
    condition     = aws_ecs_service.app["stg"].network_configuration[0].assign_public_ip && toset(aws_ecs_service.app["stg"].network_configuration[0].subnets) == toset(aws_subnet.app[*].id)
    error_message = "Tasks run in the app subnets with a public IP (decision 3)."
  }
}

# ALB behaviour the app depends on (MEG-339 client IP, AI timeout, unmatched host).
run "alb_settings" {
  command = apply

  assert {
    condition     = aws_lb.main.idle_timeout == 120 && aws_lb.main.xff_header_processing_mode == "append" && !aws_lb.main.enable_xff_client_port
    error_message = "ALB idle timeout 120s and X-Forwarded-For append without port are required."
  }

  assert {
    condition     = aws_lb_listener.https.default_action[0].type == "fixed-response" && aws_lb_listener.https.default_action[0].fixed_response[0].status_code == "403"
    error_message = "Requests with an unknown host must end with 403."
  }

  assert {
    condition     = aws_lb_listener.http.default_action[0].redirect[0].protocol == "HTTPS"
    error_message = "HTTP must redirect to HTTPS."
  }

  assert {
    condition     = aws_lb_target_group.app["stg"].health_check[0].path == "/health" && aws_lb_target_group.app["stg"].port == 8080
    error_message = "Health checks use nginx /health (no password), not /api/health."
  }

  assert {
    condition     = flatten([for c in aws_lb_listener_rule.app["stg"].condition : [for h in c.host_header : h.values]]) == ["stg.example.click"]
    error_message = "stg is routed by its own host name."
  }

  assert {
    condition     = toset([aws_acm_certificate.main.domain_name]) == toset(["example.click"]) && aws_acm_certificate.main.subject_alternative_names == toset(["stg.example.click"])
    error_message = "The certificate covers the root (prd) and stg host names."
  }
}

# AC-3 and AC-4 with the default environment list (stg only).
run "stg_only_by_default" {
  command = apply

  assert {
    condition     = keys(aws_ecs_service.app) == ["stg"] && keys(aws_iam_role.deploy) == ["stg"] && length(aws_ecr_repository.app) == 2
    error_message = "By default only stg resources exist (AC-4)."
  }

  assert {
    condition     = keys(aws_route53_record.app) == ["stg"]
    error_message = "Only the stg host points at the ALB; the root stays on Vercel until cutover."
  }

  assert {
    condition     = jsondecode(aws_iam_role.deploy["stg"].assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:wnstjd5408@73061276/cs-training@1421732974:environment:app-deploy-stg"
    error_message = "The stg deploy role accepts only tokens from the app-deploy-stg GitHub Environment."
  }

  assert {
    condition     = alltrue([for r in values(aws_ecr_repository.app) : r.image_tag_mutability == "IMMUTABLE"])
    error_message = "Image tags must be immutable."
  }

  assert {
    condition = alltrue([
      for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.stopTimeout == 120
    ])
    error_message = "Containers get 120 seconds to finish requests on replacement."
  }

  assert {
    condition = length([
      for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c if c.name == "backend" && length(c.portMappings) == 0
    ]) == 1
    error_message = "The FastAPI container must not publish a port."
  }

  assert {
    condition = contains([
      for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.environment if c.name == "frontend"
    ][0], { name = "SITE_ACCESS", value = "password" })
    error_message = "stg nginx must require the shared password (D-083)."
  }

  assert {
    condition = contains([
      for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.environment if c.name == "backend"
    ][0], { name = "AI_AUTH_MODE", value = "task_role" })
    error_message = "The backend must sign AWS calls with the task role (D-082)."
  }

  assert {
    condition     = !aws_ecs_service.app["stg"].enable_execute_command && aws_ecs_service.app["stg"].desired_count == 0
    error_message = "ECS Exec stays off and the service starts with zero tasks."
  }
}

# AC-3 with both environments: each deploy role touches only its own environment.
run "deploy_roles_are_isolated" {
  command = apply

  variables {
    environments = ["stg", "prd"]
  }

  # Distinct role ARNs per environment so the PassRole check cannot pass by accident.
  override_resource {
    target = aws_iam_role.execution["stg"]
    values = { arn = "arn:aws:iam::000000000000:role/stg-execution" }
  }
  override_resource {
    target = aws_iam_role.execution["prd"]
    values = { arn = "arn:aws:iam::000000000000:role/prd-execution" }
  }
  override_resource {
    target = aws_iam_role.task["stg"]
    values = { arn = "arn:aws:iam::000000000000:role/stg-task" }
  }
  override_resource {
    target = aws_iam_role.task["prd"]
    values = { arn = "arn:aws:iam::000000000000:role/prd-task" }
  }

  assert {
    condition = (
      aws_ecr_repository.app["stg-backend"].arn != aws_ecr_repository.app["prd-backend"].arn &&
      aws_ecs_service.app["stg"].id != aws_ecs_service.app["prd"].id &&
      data.aws_secretsmanager_secret.nrag_reader["stg"].arn != data.aws_secretsmanager_secret.nrag_reader["prd"].arn
    )
    error_message = "Test setup: mocked per-environment identifiers must differ."
  }

  assert {
    condition     = jsondecode(aws_iam_role.deploy["prd"].assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:wnstjd5408@73061276/cs-training@1421732974:environment:app-deploy-prd"
    error_message = "The prd deploy role accepts only tokens from the app-deploy-prd GitHub Environment."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : (
        toset([for s in jsondecode(aws_iam_role_policy.deploy[e].policy).Statement : s.Resource if s.Sid == "PushOwnImages"][0]) ==
        toset([aws_ecr_repository.app["${e}-backend"].arn, aws_ecr_repository.app["${e}-frontend"].arn])
      )
    ])
    error_message = "A deploy role may push only to its own environment's repositories."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : [for s in jsondecode(aws_iam_role_policy.deploy[e].policy).Statement : s.Resource if s.Sid == "UpdateOwnService"][0] == aws_ecs_service.app[e].id
    ])
    error_message = "A deploy role may update only its own environment's service."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : (
        toset([for s in jsondecode(aws_iam_role_policy.deploy[e].policy).Statement : s.Resource if s.Sid == "PassOwnRoles"][0]) ==
        toset([aws_iam_role.execution[e].arn, aws_iam_role.task[e].arn])
      )
    ])
    error_message = "A deploy role may pass only its own environment's roles."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : [for s in jsondecode(aws_iam_role_policy.task[e].policy).Statement : s.Resource if s.Sid == "NragQuerySecret"][0] == data.aws_secretsmanager_secret.nrag_reader[e].arn
    ])
    error_message = "Each task role reads only its own environment's NRAG reader secret."
  }

  assert {
    condition     = keys(aws_route53_record.app) == ["stg"]
    error_message = "Adding prd must not move the root domain off Vercel (cutover is issue 9)."
  }

  assert {
    condition = contains([
      for c in jsondecode(aws_ecs_task_definition.app["prd"].container_definitions) : c.environment if c.name == "frontend"
    ][0], { name = "SITE_ACCESS", value = "public" })
    error_message = "prd nginx must stay public (D-083)."
  }

  assert {
    condition = (
      aws_ecs_task_definition.app["stg"].cpu == aws_ecs_task_definition.app["prd"].cpu &&
      aws_ecs_task_definition.app["stg"].memory == aws_ecs_task_definition.app["prd"].memory
    )
    error_message = "stg must be sized like prd (decision 2026-12-18)."
  }
}

run "reject_reserved_app_setting" {
  command = plan

  variables {
    app_settings = { stg = { AI_AUTH_MODE = "oidc" } }
  }

  expect_failures = [var.app_settings]
}

run "reject_unknown_environment" {
  command = plan

  variables {
    environments = ["dev"]
  }

  expect_failures = [var.environments]
}

run "reject_url_as_domain" {
  command = plan

  variables {
    domain_name = "https://example.click"
  }

  expect_failures = [var.domain_name]
}

# All providers are mocked. These tests NEVER call AWS or create resources.
# Run: terraform init -backend=false && terraform test
#
# These tests check the resources this configuration declares. They do not notice a NEW resource
# (for example an extra security group rule or route), whether added in this folder or by hand.
# The README "앱 기반" section lists the read-only checks to run after apply for those.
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
  mock_data "aws_route_table" {
    defaults = { routes = [] }
  }
  mock_data "aws_security_group" {
    defaults = { id = "sg-0000000000000c1u5" }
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
      NOTE_IMAGE_BUCKET      = "prd-notes"
      GLOSSARY_IMAGE_BUCKET  = "prd-glossary"
      IMAGE_STORAGE          = "supabase"
      AI_DAILY_BUDGET_USD    = "1"
      AI_MONTHLY_BUDGET_USD  = "10"
      AI_INPUT_USD_PER_MTOK  = "1"
      AI_OUTPUT_USD_PER_MTOK = "2"
      AUTH_PROVIDER          = "supabase"
    }
  }
}

# AC-2: the app accepts only the nginx port from the ALB; DB subnets get no internet route.
run "network_boundaries" {
  command = apply

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.app_from_alb.security_group_id == aws_security_group.app.id &&
      aws_vpc_security_group_ingress_rule.app_from_alb.referenced_security_group_id == aws_security_group.alb.id &&
      aws_vpc_security_group_ingress_rule.app_from_alb.ip_protocol == "tcp" &&
      aws_vpc_security_group_ingress_rule.app_from_alb.from_port == 8080 &&
      aws_vpc_security_group_ingress_rule.app_from_alb.to_port == 8080 &&
      aws_vpc_security_group_ingress_rule.app_from_alb.cidr_ipv4 == null
    )
    error_message = "App tasks must accept only TCP 8080 (nginx) and only from the ALB security group."
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.alb_to_app.security_group_id == aws_security_group.alb.id &&
      aws_vpc_security_group_egress_rule.alb_to_app.referenced_security_group_id == aws_security_group.app.id &&
      aws_vpc_security_group_egress_rule.alb_to_app.ip_protocol == "tcp" &&
      aws_vpc_security_group_egress_rule.alb_to_app.from_port == 8080 &&
      aws_vpc_security_group_egress_rule.alb_to_app.to_port == 8080
    )
    error_message = "The ALB may send traffic only to nginx in app tasks."
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.app_https.security_group_id == aws_security_group.app.id &&
      aws_vpc_security_group_egress_rule.app_https.ip_protocol == "tcp" &&
      aws_vpc_security_group_egress_rule.app_https.from_port == 443 &&
      aws_vpc_security_group_egress_rule.app_https.to_port == 443
    )
    error_message = "App tasks may only open TCP 443 connections to the internet (5432 to the cluster is checked in aurora_port_boundaries)."
  }

  assert {
    condition = alltrue([
      for r in [aws_vpc_security_group_ingress_rule.alb_http, aws_vpc_security_group_ingress_rule.alb_https] :
      r.security_group_id == aws_security_group.alb.id && r.ip_protocol == "tcp" && r.from_port == r.to_port && contains([80, 443], r.from_port)
    ])
    error_message = "The ALB accepts only TCP 80 and 443 from the internet."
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
    condition = (
      aws_ecs_service.app["stg"].network_configuration[0].assign_public_ip &&
      toset(aws_ecs_service.app["stg"].network_configuration[0].subnets) == toset(aws_subnet.app[*].id) &&
      toset(aws_ecs_service.app["stg"].network_configuration[0].security_groups) == toset([aws_security_group.app.id])
    )
    error_message = "Tasks run in the app subnets with a public IP and only the app security group (decision 3)."
  }

  assert {
    condition     = toset(aws_lb.main.subnets) == toset(aws_subnet.alb[*].id) && toset(aws_lb.main.security_groups) == toset([aws_security_group.alb.id]) && !aws_lb.main.internal
    error_message = "The public ALB lives in the ALB subnets with only the ALB security group."
  }
}

# MEG-358 AC-2: PostgreSQL (5432) on the Aurora cluster is reachable only from the app task and one-off DB job
# security groups, never from the internet or any CIDR. infra/nrag-aurora declares no rule on that group
# (its own test checks that), so the rules below are all the 5432 rules Terraform manages.
run "aurora_port_boundaries" {
  command = apply

  assert {
    condition = (
      aws_security_group.app.id != aws_security_group.db_job.id &&
      aws_security_group.app.id != data.aws_security_group.nrag_cluster.id &&
      aws_security_group.db_job.id != data.aws_security_group.nrag_cluster.id
    )
    error_message = "Test setup: mocked security group ids must differ."
  }

  assert {
    condition = {
      for r in [aws_vpc_security_group_ingress_rule.cluster_from_app, aws_vpc_security_group_ingress_rule.cluster_from_db_job] :
      r.referenced_security_group_id => "${r.security_group_id}|${r.ip_protocol}|${r.from_port}|${r.to_port}"
      } == {
      (aws_security_group.app.id)    = "${data.aws_security_group.nrag_cluster.id}|tcp|5432|5432"
      (aws_security_group.db_job.id) = "${data.aws_security_group.nrag_cluster.id}|tcp|5432|5432"
    }
    error_message = "The cluster accepts TCP 5432 only, from the app and DB job security groups."
  }

  assert {
    condition = alltrue([
      for r in [aws_vpc_security_group_ingress_rule.cluster_from_app, aws_vpc_security_group_ingress_rule.cluster_from_db_job] :
      r.cidr_ipv4 == null && r.cidr_ipv6 == null && r.prefix_list_id == null
    ])
    error_message = "5432 must never be opened to a CIDR (including 0.0.0.0/0), an IPv6 range or a prefix list."
  }

  assert {
    condition = alltrue([
      for r in [aws_vpc_security_group_egress_rule.app_to_cluster, aws_vpc_security_group_egress_rule.db_job_to_cluster] :
      r.referenced_security_group_id == data.aws_security_group.nrag_cluster.id && r.ip_protocol == "tcp" &&
      r.from_port == 5432 && r.to_port == 5432 && r.cidr_ipv4 == null && r.cidr_ipv6 == null && r.prefix_list_id == null
    ])
    error_message = "Outbound 5432 goes only to the cluster security group."
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.app_to_cluster.security_group_id == aws_security_group.app.id &&
      aws_vpc_security_group_egress_rule.db_job_to_cluster.security_group_id == aws_security_group.db_job.id
    )
    error_message = "Each outbound 5432 rule belongs to its own task security group."
  }

  # A rule added later under another resource name, in any file, would not be covered by the asserts above.
  # So count the source of EVERY .tf file in this folder (comment lines excluded). A rule that reaches the cluster
  # group through a local or opens 5432 to a CIDR has to add a rule resource, a reference to the cluster group or a
  # port number, and each of those changes one of these counts.
  assert {
    condition = (
      # Rule resources of any kind: 5 inbound, 4 outbound, no legacy rule resource and no inline rule block.
      length(regexall("(?m)^[^#\\n]*\"aws_vpc_security_group_ingress_rule\"", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 5 &&
      length(regexall("(?m)^[^#\\n]*\"aws_vpc_security_group_egress_rule\"", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 4 &&
      length(regexall("(?m)^[^#\\n]*aws_security_group_rule|^\\s*(ingress|egress)\\s*[{=]", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 0
    )
    error_message = "Security group rule count changed in infra/app: expected 5 inbound and 4 outbound rule resources and no inline or legacy rules."
  }

  assert {
    condition = (
      # The cluster group is named 5 times: its data source and the four rules (two on it, two pointing at it).
      length(regexall("(?m)^[^#\\n]*nrag_cluster", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 5 &&
      length(regexall("(?m)^\\s*security_group_id\\s*=\\s*data\\.aws_security_group\\.nrag_cluster\\.id\\s*$", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 2 &&
      length(regexall("(?m)^\\s*referenced_security_group_id\\s*=\\s*data\\.aws_security_group\\.nrag_cluster\\.id\\s*$", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 2 &&
      # The port is written once (the local) and used 8 times (from and to of the four rules).
      length(regexall("(?m)^[^#\\n]*5432", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 1 &&
      length(regexall("(?m)^[^#\\n]*db_port", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 9
    )
    error_message = "Only the four rules in network.tf may reference the cluster security group or port 5432; no file may reach them another way."
  }

  # The DB job group has no inbound rule, and the app group still accepts only nginx from the ALB.
  assert {
    condition = (
      length(regexall("(?m)^\\s*security_group_id\\s*=\\s*aws_security_group\\.db_job\\.id\\s*$", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 1 &&
      length(regexall("(?m)^\\s*security_group_id\\s*=\\s*aws_security_group\\.app\\.id\\s*$", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")]))) == 3
    )
    error_message = "Rule count changed: DB job group has one outbound rule only; app group has ALB inbound, HTTPS out and 5432 to the cluster."
  }

  assert {
    condition     = aws_security_group.db_job.name == "test-owner-cs-app-db-job" && aws_security_group.db_job.vpc_id == data.aws_vpc.main.id
    error_message = "The DB job security group lives in the Aurora VPC with the owner prefix."
  }

  # A changed name or description replaces the group (AC-1). Replacing the app group would hit the running ECS service.
  assert {
    condition = { for g in [aws_security_group.alb, aws_security_group.app, aws_security_group.db_job] : g.name => g.description } == {
      "test-owner-cs-app-alb"    = "Public ALB - HTTP/HTTPS from the internet, nginx port to app tasks only (MEG-345)"
      "test-owner-cs-app-app"    = "App tasks - nginx port from the ALB only, HTTPS out (MEG-345)"
      "test-owner-cs-app-db-job" = "One-off DB job tasks - no inbound (MEG-358)"
    }
    error_message = "Security group names and descriptions must not change: either one forces a replacement."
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
    condition = jsondecode(aws_iam_role.deploy["stg"].assume_role_policy).Statement[0].Condition.StringEquals == {
      "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
      "token.actions.githubusercontent.com:sub" = "repo:wnstjd5408@73061276/cs-training@1421732974:environment:app-deploy-stg"
    } && length(jsondecode(aws_iam_role.deploy["stg"].assume_role_policy).Statement) == 1
    error_message = "The stg deploy role accepts only STS-audience tokens from the app-deploy-stg GitHub Environment."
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
    condition = [
      for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.secrets if c.name == "frontend"
      ][0] == [
      for k in ["SITE_PASSWORD", "SITE_BYPASS_TOKEN"] : { name = k, valueFrom = "${aws_secretsmanager_secret.app["stg"].arn}:${k}::" }
    ]
    error_message = "stg nginx must receive the password and bypass token from its own app secret."
  }

  assert {
    condition = [
      for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.secrets if c.name == "backend"
      ][0] == [
      for k in ["SUPABASE_SECRET_KEY", "SESSION_SIGNING_KEY"] : { name = k, valueFrom = "${aws_secretsmanager_secret.app["stg"].arn}:${k}::" }
    ]
    error_message = "The backend receives only the Supabase secret key and the session signing key from its own app secret."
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

  # Whole-policy checks: no extra statements, wildcard actions or wildcard resources beyond the documented ones.
  assert {
    condition = [for s in jsondecode(aws_iam_role_policy.execution["stg"].policy).Statement : s.Sid] == ["EcrToken", "PullOwnImages", "WriteOwnLogs", "ReadOwnAppSecret"] && alltrue([
      for s in jsondecode(aws_iam_role_policy.execution["stg"].policy).Statement : s.Effect == "Allow" && !can(s.Condition) && (
        s.Sid == "EcrToken" ? s.Action == "ecr:GetAuthorizationToken" && s.Resource == "*" :
        s.Sid == "PullOwnImages" ? toset(s.Action) == toset(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]) && toset(s.Resource) == toset([aws_ecr_repository.app["stg-backend"].arn, aws_ecr_repository.app["stg-frontend"].arn]) :
        s.Sid == "WriteOwnLogs" ? toset(s.Action) == toset(["logs:CreateLogStream", "logs:PutLogEvents"]) && s.Resource == "${aws_cloudwatch_log_group.app["stg"].arn}:*" :
        s.Action == "secretsmanager:GetSecretValue" && s.Resource == aws_secretsmanager_secret.app["stg"].arn
      )
    ])
    error_message = "The execution role may only pull its own images, write its own logs and read its own app secret."
  }

  assert {
    condition = [for s in jsondecode(aws_iam_role_policy.task["stg"].policy).Statement : s.Sid] == ["InferenceProfile", "RegionalModel", "GlobalModel", "NragDataApiQuery", "NragQuerySecret", "NragTitanEmbedding"] && alltrue([
      for s in jsondecode(aws_iam_role_policy.task["stg"].policy).Statement : s.Effect == "Allow" && s.Resource != "*" && (
        s.Sid == "NragDataApiQuery" ? s.Action == "rds-data:ExecuteStatement" && s.Resource == data.aws_rds_cluster.nrag.arn :
        s.Sid == "NragQuerySecret" ? s.Action == "secretsmanager:GetSecretValue" && s.Resource == data.aws_secretsmanager_secret.nrag_reader["stg"].arn :
        s.Sid == "InferenceProfile" ? s.Action == "bedrock:InvokeModel" && s.Resource == "arn:aws:bedrock:ap-northeast-1:000000000000:inference-profile/global.openai.gpt-6-luna" && s.Condition == { StringEquals = { "aws:RequestedRegion" = "ap-northeast-1" } } :
        s.Sid == "RegionalModel" ? s.Action == "bedrock:InvokeModel" && s.Resource == "arn:aws:bedrock:ap-northeast-1::foundation-model/openai.gpt-6-luna" && s.Condition == { StringEquals = {
          "aws:RequestedRegion"         = "ap-northeast-1"
          "bedrock:InferenceProfileArn" = "arn:aws:bedrock:ap-northeast-1:000000000000:inference-profile/global.openai.gpt-6-luna"
        } } :
        s.Sid == "GlobalModel" ? s.Action == "bedrock:InvokeModel" && s.Resource == "arn:aws:bedrock:::foundation-model/openai.gpt-6-luna" && s.Condition == { StringEquals = {
          "aws:RequestedRegion"         = "unspecified"
          "bedrock:InferenceProfileArn" = "arn:aws:bedrock:ap-northeast-1:000000000000:inference-profile/global.openai.gpt-6-luna"
        } } :
        s.Action == "bedrock:InvokeModel" && s.Resource == "arn:aws:bedrock:ap-northeast-2::foundation-model/amazon.titan-embed-text-v2:0" && s.Condition == { StringEquals = { "aws:RequestedRegion" = "ap-northeast-2" } }
      )
    ])
    error_message = "The task role may only call Bedrock (region-bound), query NRAG with its own reader secret, and nothing else."
  }

  assert {
    condition = [for s in jsondecode(aws_iam_role_policy.deploy["stg"].policy).Statement : s.Sid] == ["EcrToken", "PushOwnImages", "ReadTaskDefinitions", "RegisterOwnFamily", "TagOnRegister", "DescribeOwnService", "UpdateOwnService", "PassOwnRoles"] && alltrue([
      for s in jsondecode(aws_iam_role_policy.deploy["stg"].policy).Statement : s.Effect == "Allow" && (
        s.Sid == "EcrToken" ? s.Action == "ecr:GetAuthorizationToken" && s.Resource == "*" :
        s.Sid == "ReadTaskDefinitions" ? toset(s.Action) == toset(["ecs:DescribeTaskDefinition", "ecs:ListTaskDefinitions"]) && s.Resource == "*" :
        s.Sid == "RegisterOwnFamily" ? s.Action == "ecs:RegisterTaskDefinition" && s.Resource == "arn:aws:ecs:ap-northeast-2:000000000000:task-definition/test-owner-cs-app-stg:*" :
        s.Sid == "TagOnRegister" ? s.Action == "ecs:TagResource" && s.Resource == "arn:aws:ecs:ap-northeast-2:000000000000:task-definition/test-owner-cs-app-stg:*" && s.Condition == { StringEquals = { "ecs:CreateAction" = "RegisterTaskDefinition" } } :
        s.Sid == "DescribeOwnService" ? s.Action == "ecs:DescribeServices" && s.Resource == aws_ecs_service.app["stg"].id :
        s.Sid == "UpdateOwnService" ? s.Action == "ecs:UpdateService" && s.Resource == aws_ecs_service.app["stg"].id && s.Condition == { ArnLikeIfExists = { "ecs:task-definition" = "arn:aws:ecs:ap-northeast-2:000000000000:task-definition/test-owner-cs-app-stg:*" } } :
        s.Sid == "PushOwnImages" ? alltrue([for a in s.Action : startswith(a, "ecr:") && !strcontains(a, "*") && !startswith(a, "ecr:Delete")]) && toset(s.Resource) == toset([aws_ecr_repository.app["stg-backend"].arn, aws_ecr_repository.app["stg-frontend"].arn]) :
        s.Action == "iam:PassRole" && toset(s.Resource) == toset([aws_iam_role.execution["stg"].arn, aws_iam_role.task["stg"].arn]) && s.Condition == { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      )
    ])
    error_message = "The stg deploy role may only touch its own repositories, task definition family, service and roles."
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
      aws_secretsmanager_secret.app["stg"].arn != aws_secretsmanager_secret.app["prd"].arn &&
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
      for e in ["stg", "prd"] : alltrue([
        for s in jsondecode(aws_iam_role_policy.deploy[e].policy).Statement :
        s.Resource == "arn:aws:ecs:ap-northeast-2:000000000000:task-definition/test-owner-cs-app-${e}:*" if contains(["RegisterOwnFamily", "TagOnRegister"], s.Sid)
      ])
    ])
    error_message = "A deploy role may register task definitions only in its own family."
  }

  assert {
    condition = alltrue([
      for e in ["stg", "prd"] : alltrue([
        for s in jsondecode(aws_iam_role_policy.deploy[e].policy).Statement :
        s.Resource == aws_ecs_service.app[e].id if contains(["DescribeOwnService", "UpdateOwnService"], s.Sid)
      ])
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
      for e in ["stg", "prd"] : (
        [for s in jsondecode(aws_iam_role_policy.task[e].policy).Statement : s.Resource if s.Sid == "NragQuerySecret"][0] == data.aws_secretsmanager_secret.nrag_reader[e].arn &&
        [for s in jsondecode(aws_iam_role_policy.execution[e].policy).Statement : s.Resource if s.Sid == "ReadOwnAppSecret"][0] == aws_secretsmanager_secret.app[e].arn
      )
    ])
    error_message = "Each environment's roles read only that environment's secrets."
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

# Every required value is set, so only the allow list can reject the reserved name.
run "reject_reserved_app_setting" {
  command = plan

  variables {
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
        AI_AUTH_MODE           = "oidc"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_secret_in_app_settings" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL             = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET        = "stg-notes"
        GLOSSARY_IMAGE_BUCKET    = "stg-glossary"
        IMAGE_STORAGE            = "supabase"
        AI_DAILY_BUDGET_USD      = "1"
        AI_MONTHLY_BUDGET_USD    = "10"
        AI_INPUT_USD_PER_MTOK    = "1"
        AI_OUTPUT_USD_PER_MTOK   = "2"
        AUTH_PROVIDER            = "supabase"
        AWS_BEARER_TOKEN_BEDROCK = "not-a-real-value"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_missing_required_setting" {
  command = plan

  variables {
    app_settings = { stg = { SUPABASE_URL = "https://stg.example.supabase.co" } }
  }

  expect_failures = [var.app_settings]
}

run "reject_placeholder_setting" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "<stg Supabase URL>"
        NOTE_IMAGE_BUCKET      = "stg-notes"
        GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
        IMAGE_STORAGE          = "supabase"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

# IMAGE_STORAGE is required: the only thing wrong in the next two runs is that value.
run "reject_missing_image_storage" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "stg-notes"
        GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_blank_image_storage_in_prd" {
  command = plan

  variables {
    environments = ["stg", "prd"]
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
        NOTE_IMAGE_BUCKET      = "prd-notes"
        GLOSSARY_IMAGE_BUCKET  = "prd-glossary"
        IMAGE_STORAGE          = " "
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "image_storage_reaches_the_backend" {
  command = apply

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "stg-notes"
        GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
        IMAGE_STORAGE          = "supabase"
      }
    }
  }

  assert {
    condition = contains([
      for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.environment if c.name == "backend"
    ][0], { name = "IMAGE_STORAGE", value = "supabase" })
    error_message = "The backend must receive IMAGE_STORAGE from app_settings."
  }
}

# MEG-359: stg accepts s3 once infra/app-images (MEG-349) is applied. The bucket names must follow that folder's rule.
run "s3_image_storage_reaches_the_backend" {
  command = apply

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "test-owner-cs-learning-note-images-stg"
        GLOSSARY_IMAGE_BUCKET  = "test-owner-cs-learning-glossary-images-stg"
        IMAGE_STORAGE          = "s3"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  assert {
    condition = alltrue([
      for want in [
        { name = "IMAGE_STORAGE", value = "s3" },
        { name = "NOTE_IMAGE_BUCKET", value = "test-owner-cs-learning-note-images-stg" },
        { name = "GLOSSARY_IMAGE_BUCKET", value = "test-owner-cs-learning-glossary-images-stg" },
        ] : contains([
          for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.environment if c.name == "backend"
      ][0], want)
    ])
    error_message = "The backend must receive IMAGE_STORAGE = s3 and both S3 bucket names from app_settings."
  }
}

# In the next four runs the only thing wrong is the pairing of IMAGE_STORAGE and the bucket names.
# s3 with a Supabase bucket name left behind: the app would start and every image would break.
run "reject_s3_with_supabase_note_bucket" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "stg-notes"
        GLOSSARY_IMAGE_BUCKET  = "test-owner-cs-learning-glossary-images-stg"
        IMAGE_STORAGE          = "s3"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_s3_with_supabase_glossary_bucket" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "test-owner-cs-learning-note-images-stg"
        GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
        IMAGE_STORAGE          = "s3"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

# Swapped buckets: the task role may read only notes/ in the note bucket and terms/ in the glossary bucket.
run "reject_s3_with_swapped_buckets" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "test-owner-cs-learning-glossary-images-stg"
        GLOSSARY_IMAGE_BUCKET  = "test-owner-cs-learning-note-images-stg"
        IMAGE_STORAGE          = "s3"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

# Rolling back: IMAGE_STORAGE went back to supabase but a bucket name still points at S3.
run "reject_supabase_with_s3_bucket" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "stg-notes"
        GLOSSARY_IMAGE_BUCKET  = "test-owner-cs-learning-glossary-images-stg"
        IMAGE_STORAGE          = "supabase"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_supabase_with_s3_note_bucket" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "test-owner-cs-learning-note-images-stg"
        GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
        IMAGE_STORAGE          = "supabase"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

# prd has no image buckets yet. The names follow the rule, so only the environment is wrong.
# No run here checks the <env> part of the bucket name rule: while prd rejects s3, a rule pinned to "stg" passes too.
# When prd is allowed, add a run where prd uses s3 with the stg bucket names and expect it to fail.
run "reject_s3_image_storage_in_prd" {
  command = plan

  variables {
    environments = ["stg", "prd"]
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
        AUTH_PROVIDER          = "supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_unknown_image_storage" {
  command = plan

  variables {
    app_settings = {
      stg = {
        SUPABASE_URL           = "https://stg.example.supabase.co"
        NOTE_IMAGE_BUCKET      = "stg-notes"
        GLOSSARY_IMAGE_BUCKET  = "stg-glossary"
        AI_DAILY_BUDGET_USD    = "1"
        AI_MONTHLY_BUDGET_USD  = "10"
        AI_INPUT_USD_PER_MTOK  = "1"
        AI_OUTPUT_USD_PER_MTOK = "2"
        AUTH_PROVIDER          = "supabase"
        IMAGE_STORAGE          = "S3"
      }
    }
  }

  expect_failures = [var.app_settings]
}

# AUTH_PROVIDER is required (MEG-360): the only thing wrong in the next two runs is that value.
run "reject_missing_auth_provider" {
  command = plan

  variables {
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
      }
    }
  }

  expect_failures = [var.app_settings]
}

# Only stg is enabled, so the required-value check skips prd and the value check alone must reject the blank.
run "reject_blank_auth_provider" {
  command = plan

  variables {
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
      prd = { AUTH_PROVIDER = "" }
    }
  }

  expect_failures = [var.app_settings]
}

# MEG-354: the three COGNITO_* settings are optional. Every other run that passes leaves them out.
run "auth_settings_reach_the_backend" {
  command = apply

  variables {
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
        COGNITO_REGION         = "ap-northeast-2"
        COGNITO_USER_POOL_ID   = "mock-pool-id"
        COGNITO_CLIENT_ID      = "mock-client-id"
      }
    }
  }

  assert {
    condition = alltrue([
      for pair in [
        { name = "AUTH_PROVIDER", value = "supabase" },
        { name = "COGNITO_REGION", value = "ap-northeast-2" },
        { name = "COGNITO_USER_POOL_ID", value = "mock-pool-id" },
        { name = "COGNITO_CLIENT_ID", value = "mock-client-id" },
      ] : contains([for c in jsondecode(aws_ecs_task_definition.app["stg"].container_definitions) : c.environment if c.name == "backend"][0], pair)
    ])
    error_message = "The backend must receive the auth settings from app_settings."
  }
}

# The DB is still Supabase, so no profile would match the Cognito user IDs. Every required value is set, so only AUTH_PROVIDER is wrong.
run "reject_cognito_auth_provider_until_cutover" {
  command = plan

  variables {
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
        AUTH_PROVIDER          = "cognito"
        COGNITO_REGION         = "ap-northeast-2"
        COGNITO_USER_POOL_ID   = "mock-pool-id"
        COGNITO_CLIENT_ID      = "mock-client-id"
      }
    }
  }

  expect_failures = [var.app_settings]
}

run "reject_unknown_auth_provider" {
  command = plan

  variables {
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
        AUTH_PROVIDER          = "Supabase"
      }
    }
  }

  expect_failures = [var.app_settings]
}

# The value reaches the container as written, so a padded value must not pass the check.
run "reject_padded_auth_provider" {
  command = plan

  variables {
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
        AUTH_PROVIDER          = " supabase"
      }
    }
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

run "reject_long_owner" {
  command = plan

  variables {
    owner = "abcdefghijklmnopqrstuvwxyz"
  }

  expect_failures = [var.owner]
}

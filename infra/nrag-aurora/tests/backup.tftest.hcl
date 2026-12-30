# All providers are mocked. These tests NEVER call AWS or create resources.
# Run: terraform init -backend=false && terraform test
#
# These tests check the resources this configuration declares. They do not prove that a plan against the
# real cluster has no replacement (AC-1) or that AWS Backup jobs succeed; a person checks those
# (README "원본 DB 준비").
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-northeast-2a", "ap-northeast-2c"] }
  }
  # Attributes the provider validates as ARNs need ARN-shaped mock values.
  mock_resource "aws_rds_cluster" {
    defaults = {
      arn                = "arn:aws:rds:ap-northeast-2:000000000000:cluster:test-owner-nrag-aurora"
      master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:ap-northeast-2:000000000000:secret:mock", secret_status = "active", kms_key_id = "mock" }]
    }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-2:000000000000:mock" }
  }
}

variables {
  owner       = "test-owner"
  alert_email = "owner@example.com"
}

# Recovery contract (MEG-329): point-in-time recovery for 7 days and a final snapshot on delete.
run "cluster_backup" {
  command = apply

  assert {
    condition     = aws_rds_cluster.nrag.backup_retention_period == 7
    error_message = "Automated backups must be kept for 7 days."
  }

  assert {
    condition     = aws_rds_cluster.nrag.skip_final_snapshot == false && aws_rds_cluster.nrag.final_snapshot_identifier == "test-owner-nrag-aurora-final"
    error_message = "Deleting the cluster must leave a final snapshot with a fixed identifier."
  }

  assert {
    condition     = aws_rds_cluster.nrag.deletion_protection && aws_rds_cluster.nrag.copy_tags_to_snapshot
    error_message = "Deletion protection and snapshot tag copy stay on."
  }

  # The identifiers decide whether a plan replaces the cluster, its security group or its parameter group (AC-1).
  assert {
    condition = (
      aws_rds_cluster.nrag.cluster_identifier == "test-owner-nrag-aurora" &&
      aws_rds_cluster.nrag.master_username == "nrag_admin" &&
      aws_security_group.cluster.name == "test-owner-nrag-aurora-cluster" &&
      aws_security_group.cluster.description == "NRAG Aurora cluster - no inbound, Data API only (MEG-306)" &&
      aws_rds_cluster_parameter_group.nrag.name == "test-owner-nrag-aurora-pg17" &&
      aws_rds_cluster_parameter_group.nrag.description == "NRAG Aurora - scram-sha-256 for Data API users (MEG-306)"
    )
    error_message = "Names and descriptions that force replacement must not change."
  }

  # Lifecycle settings are not readable as attributes, so read the file.
  assert {
    condition     = length(regexall("(?m)^\\s*prevent_destroy = true\\s*$", file("${path.module}/main.tf"))) == 4
    error_message = "main.tf must keep prevent_destroy on the cluster, the writer and both secret sets."
  }
}

run "pg_cron_parameter" {
  command = apply

  assert {
    condition = { for p in aws_rds_cluster_parameter_group.nrag.parameter : p.name => "${p.value}|${p.apply_method}" } == {
      password_encryption      = "scram-sha-256|immediate"
      shared_preload_libraries = "pg_stat_statements,pg_cron|pending-reboot"
    }
    error_message = "The parameter group must keep password_encryption and preload pg_stat_statements and pg_cron after a reboot."
  }
}

# AC-2 (this folder's half): the cluster security group gets no rule here, so nothing in this state can open 5432.
# The only 5432 rules live in infra/app/network.tf and are tested there.
run "no_security_group_rules_here" {
  command = apply

  assert {
    condition = length(flatten([
      for f in fileset(path.module, "*.tf") :
      regexall("aws_vpc_security_group_(ingress|egress)_rule|aws_security_group_rule|(?m)^\\s*(ingress|egress)\\s*[{=]|dynamic\\s+\"(ingress|egress)\"", file("${path.module}/${f}"))
    ])) == 0 && length(aws_security_group.cluster.ingress) == 0 && length(aws_security_group.cluster.egress) == 0
    error_message = "This folder must not declare security group rules (inline rules would also wipe the ones infra/app adds)."
  }

  assert {
    condition     = aws_rds_cluster.nrag.vpc_security_group_ids == toset([aws_security_group.cluster.id]) && !aws_rds_cluster_instance.writer.publicly_accessible
    error_message = "The cluster uses only its own security group and the writer is not publicly accessible."
  }

  assert {
    condition     = alltrue([for s in aws_subnet.db : !s.map_public_ip_on_launch])
    error_message = "DB subnets must not hand out public IPs."
  }
}

# Empty secrets only: values are set by a person so that no password reaches the state file.
run "login_role_secrets" {
  command = apply

  assert {
    condition = { for k, s in aws_secretsmanager_secret.app_db_user : k => s.name } == {
      "owner-stg"         = "test-owner-cs-db-owner-stg"
      "owner-prd"         = "test-owner-cs-db-owner-prd"
      "authenticator-stg" = "test-owner-cs-db-authenticator-stg"
      "authenticator-prd" = "test-owner-cs-db-authenticator-prd"
      "backup-stg"        = "test-owner-cs-db-backup-stg"
      "backup-prd"        = "test-owner-cs-db-backup-prd"
    }
    error_message = "One secret per login role (owner, authenticator, backup) and environment."
  }

  assert {
    condition = { for k, s in aws_secretsmanager_secret.db_user : k => s.name } == {
      "reader-stg" = "test-owner-nrag-reader-stg"
      "reader-prd" = "test-owner-nrag-reader-prd"
      "writer-stg" = "test-owner-nrag-writer-stg"
      "writer-prd" = "test-owner-nrag-writer-prd"
    }
    error_message = "The existing NRAG secrets must keep their names (a rename would replace them)."
  }

  assert {
    condition     = alltrue([for s in values(aws_secretsmanager_secret.app_db_user) : s.recovery_window_in_days == 7 && s.tags.Environment != null])
    error_message = "New secrets follow the existing ones: 7-day recovery window and an Environment tag."
  }

  assert {
    condition = length(flatten([
      for f in fileset(path.module, "*.tf") : regexall("aws_secretsmanager_secret_version|secret_string|(?m)^\\s*(master_)?password(_wo)?\\s*=", file("${path.module}/${f}"))
    ])) == 0
    error_message = "Terraform must not set secret values or passwords (they would be stored in the state file)."
  }
}

# MEG-327 D2: weekly AWS Backup, 8 kept, this cluster only.
run "weekly_backup" {
  command = apply

  assert {
    condition = length(aws_backup_plan.weekly.rule) == 1 && alltrue([
      for r in aws_backup_plan.weekly.rule :
      r.schedule == "cron(0 10 ? * SUN *)" && r.schedule_expression_timezone == "Asia/Seoul" &&
      r.target_vault_name == aws_backup_vault.weekly.name && r.enable_continuous_backup != true &&
      r.lifecycle[0].delete_after == 58 && r.lifecycle[0].cold_storage_after == null && length(r.copy_action) == 0
    ])
    error_message = "One weekly rule (Sunday 10:00 KST) that keeps backups for 58 days (8 weekly backups plus two days) in this folder's vault."
  }

  assert {
    condition     = alltrue([for r in aws_backup_plan.weekly.rule : r.recovery_point_tags == tomap({ Owner = "test-owner" })])
    error_message = "Recovery points carry the Owner tag (shared account rule)."
  }

  assert {
    condition = (
      aws_backup_selection.cluster.plan_id == aws_backup_plan.weekly.id &&
      aws_backup_selection.cluster.resources == toset([aws_rds_cluster.nrag.arn]) &&
      length(aws_backup_selection.cluster.selection_tag) == 0 &&
      length(aws_backup_selection.cluster.condition) == 0 &&
      aws_backup_selection.cluster.iam_role_arn == aws_iam_role.backup.arn
    )
    error_message = "The backup selection must name only this cluster (no tag or condition based selection)."
  }

  assert {
    condition = jsondecode(aws_iam_role.backup.assume_role_policy).Statement == [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "backup.amazonaws.com" }
    }]
    error_message = "Only AWS Backup may assume the backup role."
  }

  assert {
    condition = (
      aws_iam_role_policy_attachment.backup.role == aws_iam_role.backup.name &&
      aws_iam_role_policy_attachment.backup.policy_arn == "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup" &&
      length(flatten([for f in fileset(path.module, "*.tf") : regexall("AWSBackupServiceRolePolicyForRestores|aws_iam_role_policy\"|managed_policy_arns|aws_iam_role_policy_attachments_exclusive|aws_iam_policy_attachment", file("${path.module}/${f}"))])) == 0 &&
      # Exactly one attachment in the whole folder, so no second managed policy can ride along.
      length(flatten([for f in fileset(path.module, "*.tf") : regexall("\"aws_iam_role_policy_attachment\"", file("${path.module}/${f}"))])) == 1
    )
    error_message = "The backup role gets the AWS managed backup policy only (no restore policy, no inline policy, no second attachment)."
  }

  assert {
    condition     = aws_backup_vault.weekly.name == "test-owner-nrag-aurora-weekly" && aws_backup_vault.weekly.force_destroy != true
    error_message = "Terraform must not empty the backup vault."
  }
}

run "reject_short_retention" {
  command = plan

  variables {
    backup_retention_days = 1
  }

  expect_failures = [var.backup_retention_days]
}

run "reject_fewer_than_eight_weekly_backups" {
  command = plan

  variables {
    weekly_backup_retention_days = 28
  }

  expect_failures = [var.weekly_backup_retention_days]
}

run "reject_daily_backup_schedule" {
  command = plan

  variables {
    weekly_backup_schedule = "cron(0 4 * * ? *)"
  }

  expect_failures = [var.weekly_backup_schedule]
}

run "reject_preload_without_pg_cron" {
  command = plan

  variables {
    shared_preload_libraries = ["pg_stat_statements"]
  }

  expect_failures = [var.shared_preload_libraries]
}

run "reject_preload_with_spaces" {
  command = plan

  variables {
    shared_preload_libraries = ["pg_stat_statements, pg_cron"]
  }

  expect_failures = [var.shared_preload_libraries]
}

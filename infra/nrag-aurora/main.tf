# CS Agent 노트 의미 검색용 Aurora PostgreSQL Serverless v2 + pgvector(MEG-306 1단계, PRD D10).
# 설계: MEG-306 Aurora 아키텍처 설계 v0.3(결정 A1~A10).
# 이 폴더는 사람이 로컬에서만 plan·apply한다. Infra CD는 infra/*.tf만 적용하고, apply 역할에는 RDS 권한이 없다.
#
# 시간 과금 리소스다(공용 계정 규칙). 0.5 ACU 상시로 약 USD 73/월(서울), 최대 2 ACU면 약 USD 292/월.
# 정리 절차는 infra/README.md "NRAG Aurora" 절에 있다.
#
# 이 폴더가 만드는 것: VPC·사설 서브넷 2개·DB 서브넷 그룹·규칙 없는 보안 그룹, 클러스터 파라미터 그룹,
# 클러스터·writer 인스턴스 1대, 환경별 질의·동기화 시크릿(값은 사람이 넣는다), ACU 경보와 SNS 이메일 구독.
# MEG-358(원본 DB를 이 클러스터로 옮길 준비): 백업 7일·최종 스냅숏, pg_cron 파라미터, 환경별 DB 로그인 역할 시크릿,
# AWS Backup 주간 백업(backup.tf). 클러스터 보안 그룹의 5432 규칙은 infra/app/network.tf가 가진다.
# 만들지 않는 것: DB·확장·테이블·DB 사용자(infra/nrag-db/의 SQL을 사람이 Data API로 적용, A6),
# 앱·동기화 역할의 IAM 권한(앱·동기화 코드와 함께 따로 올린다), 인터넷 게이트웨이·NAT(Data API는 VPC 밖 HTTPS다).
# infra/app(MEG-345)이 이 VPC에 인터넷 게이트웨이와 앱용 공개 서브넷을 더한다. DB 서브넷은 기본 라우팅 테이블을 써서 여전히 인터넷 경로가 없다.

locals {
  name = "${var.owner}-nrag-aurora"

  # 질의 시크릿(reader, SELECT만)과 동기화 시크릿(writer)을 환경마다 나눈다(설계 5절). 키는 "<kind>-<env>".
  db_users = {
    for pair in setproduct(["reader", "writer"], var.environments) :
    "${pair[0]}-${pair[1]}" => { kind = pair[0], env = pair[1] }
  }

  # 원본 DB(cs_<env>)의 로그인 역할(db/migrations/cluster/00_roles.sql). cs_api_<env>는 로그인하지 않아 시크릿이 없다.
  app_db_users = {
    for pair in setproduct(["owner", "authenticator", "backup"], var.environments) :
    "${pair[0]}-${pair[1]}" => { kind = pair[0], env = pair[1] }
  }
}

data "aws_availability_zones" "available" {
  state = "available"
}

# ---------------------------------------------------------------------------
# 네트워크: DB 서브넷 그룹은 AZ 2개 이상을 요구한다. DB 서브넷에는 인터넷 경로가 없어 VPC 밖과 통신할 길이 없다(infra/app의 게이트웨이는 앱 서브넷에만 연결된다).
# Data API는 이 VPC를 거치지 않으므로 앱과 동기화 작업은 VPC에 들어오지 않는다.
# ---------------------------------------------------------------------------

resource "aws_vpc" "nrag" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name = local.name
  }
}

# 기본 보안 그룹의 규칙을 모두 비운다. 이 VPC에서 실수로 기본 그룹을 쓰더라도 열리는 길이 없게 한다.
resource "aws_default_security_group" "nrag" {
  vpc_id = aws_vpc.nrag.id

  tags = {
    Name = "${local.name}-default-closed"
  }
}

resource "aws_subnet" "db" {
  count = 2

  vpc_id                  = aws_vpc.nrag.id
  availability_zone       = data.aws_availability_zones.available.names[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index)
  map_public_ip_on_launch = false

  tags = {
    Name = "${local.name}-db-${count.index}"
  }
}

resource "aws_db_subnet_group" "nrag" {
  name       = local.name
  subnet_ids = aws_subnet.db[*].id
}

# 이 폴더는 규칙을 두지 않는다. Terraform은 AWS가 기본으로 넣는 전체 허용 아웃바운드 규칙도 지운다.
# 5432 인바운드 규칙(앱 태스크·일회성 DB 작업의 보안 그룹에서만)은 infra/app/network.tf가 따로 된 리소스로 더한다(MEG-358).
# 이 폴더가 앱 보안 그룹을 조회하면 두 폴더가 서로를 기다리게 되므로 규칙은 그쪽에 둔다.
# 여기에 인라인 ingress·egress 블록을 넣으면 그 규칙들을 지운다. 넣지 않는다.
# name과 description은 바꾸지 않는다. 바꾸면 그룹이 교체된다(설명 문구가 옛 내용인 까닭).
resource "aws_security_group" "cluster" {
  name        = "${local.name}-cluster"
  description = "NRAG Aurora cluster - no inbound, Data API only (MEG-306)"
  vpc_id      = aws_vpc.nrag.id

  tags = {
    Name = "${local.name}-cluster"
  }
}

# ---------------------------------------------------------------------------
# 클러스터
# ---------------------------------------------------------------------------

# Data API는 Aurora PostgreSQL 14 이상에서 비밀번호 암호화가 scram-sha-256인 사용자만 지원한다.
# 기본값에 기대지 않고 명시해서, infra/nrag-db/에서 만드는 DB 사용자의 비밀번호가 항상 SCRAM으로 저장되게 한다.
resource "aws_rds_cluster_parameter_group" "nrag" {
  name        = "${local.name}-pg17"
  family      = "aurora-postgresql17"
  description = "NRAG Aurora - scram-sha-256 for Data API users (MEG-306)"

  parameter {
    name         = "password_encryption"
    value        = "scram-sha-256"
    apply_method = "immediate"
  }

  # MEG-358: pg_cron(7일 지난 대화 삭제 예약, db/migrations/cluster/02_purge_schedule.sql).
  # 정적 파라미터라 writer를 재시작해야 반영된다. 이 값은 기본값을 통째로 바꾸므로 기존 라이브러리도 함께 적는다.
  parameter {
    name         = "shared_preload_libraries"
    value        = join(",", var.shared_preload_libraries)
    apply_method = "pending-reboot"
  }
}

resource "aws_rds_cluster" "nrag" {
  cluster_identifier = local.name
  engine             = "aurora-postgresql"
  engine_mode        = "provisioned"
  engine_version     = var.engine_version

  # 표준 지원이 끝난 뒤 자동으로 유료 연장 지원에 들어가지 않게 한다(공용 계정 비용).
  engine_lifecycle_support = "open-source-rds-extended-support-disabled"

  # DB(nrag_stg·nrag_prd)는 infra/nrag-db/00_databases.sql로 만든다. 여기서 DB 이름을 주면 한 환경만 생긴다.
  master_username             = "nrag_admin"
  manage_master_user_password = true

  db_subnet_group_name            = aws_db_subnet_group.nrag.name
  vpc_security_group_ids          = [aws_security_group.cluster.id]
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.nrag.name
  network_type                    = "IPV4"

  # Data API(공개 HTTPS + IAM + Secrets Manager). Vercel 함수는 VPC에 사설로 붙을 수 없다(설계 1절).
  enable_http_endpoint                = true
  iam_database_authentication_enabled = false

  storage_encrypted = true

  # A3: 자동 일시정지 없이 0.5~2 ACU. seconds_until_auto_pause를 주지 않으면 일시정지하지 않는다.
  serverlessv2_scaling_configuration {
    min_capacity = var.min_acu
    max_capacity = var.max_acu
  }

  # MEG-358(MEG-327 D2, MEG-329 복구 계약): 삭제 보호 켬, 시점 복구 7일, 지울 때 최종 스냅숏을 남긴다.
  # 원본 DB가 들어오면 다시 만들 수 없는 데이터가 된다(A9의 백업 1일·스냅숏 생략을 대신한다).
  deletion_protection       = true
  backup_retention_period   = var.backup_retention_days
  skip_final_snapshot       = false
  final_snapshot_identifier = "${local.name}-final"
  copy_tags_to_snapshot     = true

  # A4: 메이저 버전은 사람이 따로 올린다.
  allow_major_version_upgrade = false

  # 삭제 보호는 클러스터만 막고 인스턴스 삭제는 막지 않는다(AWS 문서 "Deleting Aurora DB clusters").
  # 클러스터·writer·시크릿 모두 실수로 destroy하거나 교체하지 않게 plan 단계에서 막는다.
  # 정리할 때만 이 줄들을 로컬에서 지우고 커밋하지 않는다(infra/README.md "NRAG Aurora" 정리).
  lifecycle {
    prevent_destroy = true
  }
}

# Data API는 writer 인스턴스에서만 실행된다. reader는 두지 않는다.
resource "aws_rds_cluster_instance" "writer" {
  identifier         = "${local.name}-writer"
  cluster_identifier = aws_rds_cluster.nrag.id
  instance_class     = "db.serverless"
  engine             = aws_rds_cluster.nrag.engine
  engine_version     = aws_rds_cluster.nrag.engine_version

  publicly_accessible          = false
  auto_minor_version_upgrade   = false
  performance_insights_enabled = false
  monitoring_interval          = 0

  # 클러스터 삭제 보호와 상관없이 마지막 인스턴스는 지워진다. identifier를 바꿔 교체되는 경우도 막는다.
  lifecycle {
    prevent_destroy = true
  }
}

# ---------------------------------------------------------------------------
# 시크릿: Data API가 DB 사용자를 정하는 수단이다. 권한 경계는 시크릿 ARN을 환경·용도별로 나누는 것이다(설계 5절).
# 값({"username","password"})은 사람이 infra/nrag-db/ 절차로 DB 사용자를 만든 뒤 넣는다. Terraform 상태에
# 비밀번호를 남기지 않으려고 시크릿 값(secret version)은 여기서 만들지 않는다.
# 마스터 비밀번호는 RDS가 관리하는 시크릿(manage_master_user_password)이며 사람만 쓴다.
# ---------------------------------------------------------------------------

resource "aws_secretsmanager_secret" "db_user" {
  for_each = local.db_users

  name                    = "${var.owner}-nrag-${each.key}"
  description             = "NRAG Aurora ${each.value.kind} credentials for nrag_${each.value.env} (MEG-306)"
  recovery_window_in_days = 7

  tags = {
    Environment = each.value.env
    Purpose     = each.value.kind == "reader" ? "query" : "sync"
  }

  # 시크릿이 지워지면 두 환경의 Data API 호출이 모두 멈춘다.
  lifecycle {
    prevent_destroy = true
  }
}

# MEG-358: 원본 DB 로그인 역할의 시크릿. 위와 같이 빈 시크릿만 만들고 값은 사람이 넣는다(상태 파일에 비밀번호를 남기지 않는다).
# 누가 어느 시크릿을 읽는지는 여기서 정하지 않는다. 앱 실행 역할의 권한은 PostgREST 이슈(Aurora 이전 4번)에서 준다.
resource "aws_secretsmanager_secret" "app_db_user" {
  for_each = local.app_db_users

  name                    = "${var.owner}-cs-db-${each.key}"
  description             = "Aurora login role cs_${each.value.kind}_${each.value.env} for database cs_${each.value.env} (MEG-358)"
  recovery_window_in_days = 7

  tags = {
    Environment = each.value.env
    Purpose     = each.value.kind
  }

  # 값이 들어간 뒤 지워지면 그 환경의 앱 DB 접속이 멈춘다.
  lifecycle {
    prevent_destroy = true
  }
}

# ---------------------------------------------------------------------------
# 경보: 평소 0.5 ACU에 머문다. 기준을 넘는 용량이 30분 이어지면 메일을 보낸다. 비용 전체는 infra/budget.tf가 본다.
# ---------------------------------------------------------------------------

# CloudWatch가 AWS 관리형 키(aws/sns)로는 게시하지 못해 토픽 암호화는 켜지 않는다(infra/alerts.tf와 같다).
resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_metric_alarm" "acu_high" {
  alarm_name        = "${local.name}-acu-high"
  alarm_description = "NRAG Aurora capacity stayed above the expected baseline (MEG-306, design A3)"

  namespace   = "AWS/RDS"
  metric_name = "ServerlessDatabaseCapacity"
  dimensions = {
    DBClusterIdentifier = aws_rds_cluster.nrag.cluster_identifier
  }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = var.acu_alarm_periods
  threshold           = var.acu_alarm_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]
}

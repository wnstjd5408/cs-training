# 네트워크: 검색용 Aurora VPC(infra/nrag-aurora)에 인터넷 경로와 공개 서브넷을 더한다(분할안 1절).
#
# - 인터넷 게이트웨이와 공개 라우팅 테이블은 이 폴더가 만든다. 공개 라우팅 테이블은 ALB·앱 서브넷에만 연결한다.
# - DB 서브넷 두 개는 VPC 기본(main) 라우팅 테이블을 쓴다. 기본 테이블에는 손대지 않으므로 DB 서브넷에는 인터넷 경로가 생기지 않는다.
# - NAT 게이트웨이는 두지 않는다. 앱 태스크가 공인 IP로 직접 나간다(사람 결정 3, 2026-12-17). 들어오는 연결은 보안 그룹이 ALB에서 온 것만 받는다.

data "aws_vpc" "main" {
  filter {
    name   = "tag:Name"
    values = ["${var.owner}-nrag-aurora"]
  }
}

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_internet_gateway" "main" {
  vpc_id = data.aws_vpc.main.id

  tags = {
    Name = "${local.name}-igw"
  }
}

resource "aws_subnet" "alb" {
  count = 2

  vpc_id            = data.aws_vpc.main.id
  availability_zone = data.aws_availability_zones.available.names[count.index]
  cidr_block        = var.alb_subnet_cidrs[count.index]

  # ALB 노드의 공인 IP는 ALB가 따로 받는다. 이 서브넷에 다른 것이 생겨도 공인 IP가 자동으로 붙지 않게 한다.
  map_public_ip_on_launch = false

  tags = {
    Name = "${local.name}-alb-${count.index}"
  }
}

resource "aws_subnet" "app" {
  count = 2

  vpc_id            = data.aws_vpc.main.id
  availability_zone = data.aws_availability_zones.available.names[count.index]
  cidr_block        = var.app_subnet_cidrs[count.index]

  # 태스크의 공인 IP는 ECS 서비스의 assign_public_ip로 준다.
  map_public_ip_on_launch = false

  tags = {
    Name = "${local.name}-app-${count.index}"
  }
}

resource "aws_route_table" "public" {
  vpc_id = data.aws_vpc.main.id

  tags = {
    Name = "${local.name}-public"
  }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.main.id
}

resource "aws_route_table_association" "alb" {
  count = 2

  subnet_id      = aws_subnet.alb[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "app" {
  count = 2

  subnet_id      = aws_subnet.app[count.index].id
  route_table_id = aws_route_table.public.id
}

# ---------------------------------------------------------------------------
# 보안 그룹. 규칙은 따로 된 리소스(aws_vpc_security_group_*_rule)로 둔다. 그룹 안의 인라인 규칙과 섞으면 서로 덮는다.
# ---------------------------------------------------------------------------

resource "aws_security_group" "alb" {
  name        = "${local.name}-alb"
  description = "Public ALB - HTTP/HTTPS from the internet, nginx port to app tasks only (MEG-345)"
  vpc_id      = data.aws_vpc.main.id

  tags = {
    Name = "${local.name}-alb"
  }
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTP, redirected to HTTPS by the listener"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "alb_to_app" {
  security_group_id            = aws_security_group.alb.id
  description                  = "To nginx in app tasks"
  referenced_security_group_id = aws_security_group.app.id
  ip_protocol                  = "tcp"
  from_port                    = local.nginx_port
  to_port                      = local.nginx_port
}

resource "aws_security_group" "app" {
  name        = "${local.name}-app"
  description = "App tasks - nginx port from the ALB only, HTTPS out (MEG-345)"
  vpc_id      = data.aws_vpc.main.id

  tags = {
    Name = "${local.name}-app"
  }
}

# FastAPI 포트(8000)는 열지 않는다. nginx와 FastAPI는 같은 태스크라 127.0.0.1로 이어진다.
resource "aws_vpc_security_group_ingress_rule" "app_from_alb" {
  security_group_id            = aws_security_group.app.id
  description                  = "nginx from the ALB"
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = local.nginx_port
  to_port                      = local.nginx_port
}

# 인터넷으로 나가는 연결은 HTTPS만 연다: ECR·로그·Secrets Manager·STS·Bedrock·Data API·Supabase(REST). DNS는 VPC 리졸버라 보안 그룹을 거치지 않는다.
# 이 밖에 나가는 규칙은 아래 app_to_cluster(Aurora 5432, 클러스터 보안 그룹으로만) 하나다.
resource "aws_vpc_security_group_egress_rule" "app_https" {
  security_group_id = aws_security_group.app.id
  description       = "HTTPS to AWS APIs and Supabase"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

# ---------------------------------------------------------------------------
# Aurora 5432(MEG-358). 클러스터에 직접 접속하는 것은 앱 태스크(PostgREST, Aurora 이전 4번)와
# 일회성 DB 작업(마이그레이션·복원·대조, 3번)뿐이다. 인터넷이나 CIDR로는 열지 않는다.
#
# 클러스터 보안 그룹은 infra/nrag-aurora가 만든다. 그 그룹에 붙는 5432 규칙은 이 폴더가 가진다.
# 이 폴더는 이미 nrag-aurora의 VPC·클러스터를 이름으로 조회한다. nrag-aurora가 앱 보안 그룹을 조회하면
# 두 폴더가 서로를 기다리게 되므로, 양쪽 규칙을 모두 여기에 두어 방향을 하나로 유지한다.
# 앱 보안 그룹은 stg와 prd가 함께 쓴다. 환경은 DB 역할과 접속 권한이 나눈다(MEG-327 설계 3.5절).
# ---------------------------------------------------------------------------

locals {
  db_port = 5432
}

data "aws_security_group" "nrag_cluster" {
  name   = "${var.owner}-nrag-aurora-cluster"
  vpc_id = data.aws_vpc.main.id
}

# 일회성 DB 작업이 쓸 보안 그룹. 작업 정의와 나머지 나가는 규칙(이미지·로그·시크릿용 443)은 3번 이슈가 더한다.
# 그룹을 여기서 만들어 5432를 여는 규칙 전부를 이 파일과 이 폴더의 시험 하나로 확인한다. 쓰는 태스크가 없는 동안 과금은 없다.
resource "aws_security_group" "db_job" {
  name        = "${local.name}-db-job"
  description = "One-off DB job tasks - no inbound (MEG-358)"
  vpc_id      = data.aws_vpc.main.id

  tags = {
    Name = "${local.name}-db-job"
  }
}

resource "aws_vpc_security_group_ingress_rule" "cluster_from_app" {
  security_group_id            = data.aws_security_group.nrag_cluster.id
  description                  = "PostgreSQL from app tasks"
  referenced_security_group_id = aws_security_group.app.id
  ip_protocol                  = "tcp"
  from_port                    = local.db_port
  to_port                      = local.db_port
}

resource "aws_vpc_security_group_ingress_rule" "cluster_from_db_job" {
  security_group_id            = data.aws_security_group.nrag_cluster.id
  description                  = "PostgreSQL from one-off DB job tasks"
  referenced_security_group_id = aws_security_group.db_job.id
  ip_protocol                  = "tcp"
  from_port                    = local.db_port
  to_port                      = local.db_port
}

resource "aws_vpc_security_group_egress_rule" "app_to_cluster" {
  security_group_id            = aws_security_group.app.id
  description                  = "PostgreSQL to the Aurora cluster"
  referenced_security_group_id = data.aws_security_group.nrag_cluster.id
  ip_protocol                  = "tcp"
  from_port                    = local.db_port
  to_port                      = local.db_port
}

resource "aws_vpc_security_group_egress_rule" "db_job_to_cluster" {
  security_group_id            = aws_security_group.db_job.id
  description                  = "PostgreSQL to the Aurora cluster"
  referenced_security_group_id = data.aws_security_group.nrag_cluster.id
  ip_protocol                  = "tcp"
  from_port                    = local.db_port
  to_port                      = local.db_port
}

# DB 서브넷은 VPC 기본(main) 라우팅 테이블을 쓴다. 누가 기본 테이블에 인터넷 경로를 더하면 plan·apply 때 경고한다.
check "db_subnets_have_no_internet_route" {
  data "aws_route_table" "main" {
    vpc_id = data.aws_vpc.main.id

    filter {
      name   = "association.main"
      values = ["true"]
    }
  }

  assert {
    condition     = alltrue([for r in data.aws_route_table.main.routes : r.cidr_block != "0.0.0.0/0" && r.gateway_id != aws_internet_gateway.main.id])
    error_message = "The VPC main route table (used by the DB subnets) must not have an internet route."
  }
}

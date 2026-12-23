# 입구: Route 53 호스팅 영역, 인증서, 공개 ALB(분할안 1절, 2절 2·6번).
#
# 도메인은 다른 등록업체에서 사고, 그 업체 화면에서 네임서버를 이 호스팅 영역의 값으로 바꾼다.
# 네임서버를 넘기기 전에는 인증서 확인이 끝나지 않는다. 그래서 처음에는 호스팅 영역만 먼저 적용한다(README "앱 기반").

locals {
  # prd는 도메인 그대로, stg는 stg.<도메인>. 인증서는 환경 목록과 상관없이 두 주소를 늘 담는다.
  # prd를 나중에 더할 때 인증서를 바꿔 만들지 않으려는 것이다.
  hostnames = {
    stg = "stg.${var.domain_name}"
    prd = var.domain_name
  }
}

resource "aws_route53_zone" "main" {
  name    = var.domain_name
  comment = "CS Training app domain (MEG-345)"

  # 다시 만들면 네임서버가 바뀌어 등록업체 설정도 다시 해야 한다.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_acm_certificate" "main" {
  domain_name               = local.hostnames.prd
  subject_alternative_names = [local.hostnames.stg]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

# 키는 설정에서 바로 알 수 있는 주소로 둔다. 확인 레코드 값은 인증서를 만든 뒤에야 나온다.
resource "aws_route53_record" "cert_validation" {
  for_each = toset([local.hostnames.prd, local.hostnames.stg])

  zone_id         = aws_route53_zone.main.zone_id
  name            = one([for o in aws_acm_certificate.main.domain_validation_options : o.resource_record_name if o.domain_name == each.key])
  type            = one([for o in aws_acm_certificate.main.domain_validation_options : o.resource_record_type if o.domain_name == each.key])
  records         = [one([for o in aws_acm_certificate.main.domain_validation_options : o.resource_record_value if o.domain_name == each.key])]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "main" {
  certificate_arn         = aws_acm_certificate.main.arn
  validation_record_fqdns = [for r in aws_route53_record.cert_validation : r.fqdn]
}

# ---------------------------------------------------------------------------
# ALB 하나를 환경들이 나눠 쓴다. 주소(Host 헤더)로 나누고, 맞는 주소가 없으면 403으로 끝낸다.
# ---------------------------------------------------------------------------

resource "aws_lb" "main" {
  name               = "${var.owner}-cs-app"
  load_balancer_type = "application"
  internal           = false
  ip_address_type    = "ipv4"
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.alb[*].id

  # 분할안 2절 6번: AI 설명은 최악 약 65초 동안 응답이 없다. 기본 60초면 끊긴다.
  # nginx keepalive_timeout(frontend/nginx/default.conf.template, 130초)은 이 값보다 길어야 한다(MEG-346).
  idle_timeout = 120

  # 분할안 2절 2번: 앱은 X-Forwarded-For의 맨 끝 값(ALB가 덧붙인 사용자 IP)을 읽는다(MEG-339).
  # 기본값과 같지만 바뀌면 모든 사용자가 같은 로그인 제한을 함께 쓰게 되므로 직접 적는다.
  xff_header_processing_mode = "append"
  enable_xff_client_port     = false

  drop_invalid_header_fields = true

  # 수업이 끝나면 지운다(공용 계정 규칙).
  enable_deletion_protection = false

  # 인터넷 게이트웨이 경로가 붙은 뒤에 만든다. 그래프상 서브넷에만 의존해 먼저 만들어질 수 있다.
  depends_on = [aws_route.public_internet, aws_route_table_association.alb]
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"

    redirect {
      protocol    = "HTTPS"
      port        = "443"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.main.certificate_arn

  default_action {
    type = "fixed-response"

    fixed_response {
      content_type = "text/plain"
      message_body = "Forbidden"
      status_code  = "403"
    }
  }
}

resource "aws_lb_target_group" "app" {
  for_each = local.envs

  name        = "${var.owner}-cs-${each.key}"
  vpc_id      = data.aws_vpc.main.id
  target_type = "ip"
  protocol    = "HTTP"
  port        = local.nginx_port

  # 컨테이너 종료 대기(120초)와 맞춘다. 실행 중인 AI 요청이 끝날 시간을 준다(분할안 2절 7번).
  deregistration_delay = 120

  # /health는 nginx가 비밀번호 없이 FastAPI /health로만 넘긴다(MEG-344). /api/health는 stg에서 401이다.
  health_check {
    path                = "/health"
    protocol            = "HTTP"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener_rule" "app" {
  for_each = local.envs

  listener_arn = aws_lb_listener.https.arn
  priority     = each.key == "prd" ? 100 : 200

  condition {
    host_header {
      values = [local.hostnames[each.key]]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app[each.key].arn
  }
}

# prd 주소(도메인 루트)는 전환 전까지 Vercel을 가리키게 둔다(사람 결정 2). 그 레코드는 전환 이슈(분할안 9번)에서 다룬다.
# 여기서는 stg 주소만 ALB에 연결한다.
resource "aws_route53_record" "app" {
  for_each = { for e in local.envs : e => e if e != "prd" }

  zone_id = aws_route53_zone.main.zone_id
  name    = local.hostnames[each.key]
  type    = "A"

  alias {
    name                   = aws_lb.main.dns_name
    zone_id                = aws_lb.main.zone_id
    evaluate_target_health = false
  }
}

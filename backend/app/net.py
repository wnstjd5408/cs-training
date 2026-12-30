"""클라이언트 IP. 속도 제한(rate_limit.py)과 Auth 호출(Sb-Forwarded-For)이 같이 쓴다."""

import ipaddress
import logging
import os

from starlette.requests import Request

from app.config import deployed_outside_vercel

logger = logging.getLogger(__name__)

UNKNOWN_IP = "unknown"


def _load_balancer_client_ip(request: Request) -> str | None:
    """로드밸런서(ALB)가 X-Forwarded-For 맨 끝에 덧붙인 IP. 믿을 수 없는 모양이면 None이다.

    앞쪽 값은 사용자가 보낸 것일 수 있어 보지 않는다. 헤더가 두 줄이면 어느 줄에 덧붙였는지 알 수 없어 믿지 않는다.
    """
    values = request.headers.getlist("x-forwarded-for")
    if len(values) != 1:
        return None
    try:
        return str(ipaddress.ip_address(values[0].rpartition(",")[2].strip()))
    except ValueError:
        return None


def client_ip(request: Request) -> str:
    """클라이언트 IP. Vercel은 Vercel이 넣는 헤더, stg·prd(AWS)는 로드밸런서가 덧붙인 값, 나머지는 소켓 주소를 쓴다.

    x-vercel-forwarded-for는 Vercel 밖에서 클라이언트가 위조할 수 있으므로 Vercel 환경(VERCEL 환경변수)에서만 믿는다.

    APP_ENV가 stg·prd이면(AWS) 로드밸런서가 X-Forwarded-For 맨 끝에 덧붙인 IP만 쓴다(MEG-339). 전제는 셋이다.
    앱은 로드밸런서의 요청만 받고, 로드밸런서는 덧붙이기(append, 기본값)이며, 사이의 nginx는 이 헤더를 바꾸지 않는다.
    이 값이 없으면 모두 한 묶음(unknown)으로 센다. 제한이 풀리는 것보다 안전하다. 소켓 주소를 쓰지 않는 것은, 같은
    태스크의 nginx가 부르면 uvicorn이 소켓 주소를 이 헤더의 값으로 바꾸기 때문이다.
    """
    if deployed_outside_vercel():
        ip = _load_balancer_client_ip(request)
        if ip is None:
            # 헤더 값과 주소는 남기지 않는다. 두 줄은 사용자가 보낼 수 있으므로 설정 오류(ERROR)와 나눈다.
            if len(request.headers.getlist("x-forwarded-for")) > 1:
                logger.warning("stage=client_ip x-forwarded-for is repeated")
            else:
                logger.error("stage=client_ip x-forwarded-for is missing or invalid")
            return UNKNOWN_IP
        return ip
    candidates = []
    if os.environ.get("VERCEL"):
        candidates.append(request.headers.get("x-vercel-forwarded-for", "").split(",")[0].strip())
    if request.client:
        candidates.append(request.client.host)
    for value in candidates:
        try:
            return str(ipaddress.ip_address(value))
        except ValueError:
            continue
    return UNKNOWN_IP


def ip_bucket(ip: str) -> str:
    """속도 제한 키로 쓸 IP 묶음. IPv6는 /64로 묶는다.

    한 사용자(회선)가 보통 /64 하나를 받아 그 안의 주소를 마음대로 바꿀 수 있어서, 주소 하나씩 세면
    제한을 우회할 수 있다. IPv4와 알 수 없는 값은 그대로 쓴다. IPv4를 담은 IPv6 주소(::ffff:a.b.c.d)는
    IPv4로 푼다. 그대로 /64로 묶으면 모든 IPv4 사용자가 한 묶음(::/64)이 된다.
    """
    try:
        address = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    if address.version == 6 and address.ipv4_mapped is not None:
        return str(address.ipv4_mapped)
    if address.version == 6:
        return str(ipaddress.ip_network(f"{address}/64", strict=False))
    return ip

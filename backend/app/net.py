"""클라이언트 IP. 속도 제한(rate_limit.py)과 Auth 호출(Sb-Forwarded-For)이 같이 쓴다."""

import ipaddress
import logging
import os

from starlette.requests import Request

from app.config import deployed_outside_vercel

logger = logging.getLogger(__name__)

UNKNOWN_IP = "unknown"
# CloudFront가 붙이는 사용자 주소. 값은 "IP:포트"다. 원본 요청 정책에 넣어야 앱까지 온다(MEG-302 설계 2절).
VIEWER_ADDRESS_HEADER = "cloudfront-viewer-address"


def _viewer_ip(request: Request) -> str | None:
    """CloudFront-Viewer-Address의 IP. 헤더가 하나가 아니거나 모양이 틀리면 None이다.

    IPv6는 대괄호가 있는 모양([2001:db8::1]:443)과 없는 모양(2001:db8::1:443)을 모두 받는다. 마지막 `:` 뒤가 포트다.
    """
    values = request.headers.getlist(VIEWER_ADDRESS_HEADER)
    if len(values) != 1:
        return None
    address, _, port = values[0].strip().rpartition(":")
    if not (port.isascii() and port.isdigit()):
        return None
    if address.startswith("[") and address.endswith("]"):
        address = address[1:-1]
    try:
        return str(ipaddress.ip_address(address))
    except ValueError:
        return None


def client_ip(request: Request) -> str:
    """클라이언트 IP. 소켓 주소를 쓰고, Vercel 위에서만 Vercel이 넣는 헤더를 믿는다.

    X-Forwarded-For는 클라이언트가 보낸 값이 앞에 붙을 수 있어 쓰지 않는다. x-vercel-forwarded-for도
    Vercel 밖에서는 클라이언트가 위조할 수 있으므로 Vercel 환경(VERCEL 환경변수)에서만 믿는다.

    CloudFront-Viewer-Address는 APP_ENV가 stg·prd일 때만 믿는다(MEG-339). 앱 앞의 로드밸런서가 CloudFront 요청만
    받는 구성이 전제다. 이 헤더가 없으면 소켓 주소가 로드밸런서라 모든 사용자가 한 제한을 함께 쓴다. 제한이 풀리는 것보다
    안전해 그대로 세고, 설정을 고치도록 오류 로그를 남긴다.
    """
    candidates = []
    if deployed_outside_vercel():
        viewer = _viewer_ip(request)
        if viewer is not None:
            return viewer
        # 헤더 값과 주소는 남기지 않는다.
        logger.error("stage=client_ip viewer address header is missing or invalid")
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

"""test_data_move.py가 컨테이너 안에서 띄우는 가짜 S3 (MEG-370). GetObject 하나만 흉내 낸다.

/objects/<버킷>/<키> 파일을 준다. 요청은 "메서드 버킷 키 상태" 한 줄로 /objects/requests에 남긴다.
이름이 .cut으로 끝나는 표시 파일이 옆에 있으면 길이만 온전히 알리고 절반만 보낸다.
서명이 맞는지, 권한 정책, TLS는 확인하지 않는다. 그 부분은 실제 S3에서만 알 수 있다.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

HOST = "s3.meg370.test"
ROOT = Path("/objects")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def answer(self):
        host, path = self.headers["Host"].split(":")[0], unquote(urlsplit(self.path).path).lstrip("/")
        bucket, key = (host.removesuffix(f".{HOST}"), path) if host != HOST else path.partition("/")[::2]
        file = ROOT / bucket / key
        signed = self.headers.get("Authorization", "").startswith("AWS4-HMAC-SHA256 ")
        status = 200 if self.command == "GET" and signed and file.is_file() else 403
        with open(ROOT / "requests", "a", encoding="utf-8") as log:
            log.write(f"{self.command} {bucket} {key} {status}\n")
        # 목록 권한이 없는 역할에는 없는 파일도 403이다. 실제 오류처럼 버킷 이름을 담는다.
        body = file.read_bytes() if status == 200 else (
            f"<Error><Code>AccessDenied</Code><Message>not authorized on arn:aws:s3:::{bucket}/{key}</Message></Error>").encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", '"0"')
        self.end_headers()
        if status == 200 and file.with_name(f"{file.name}.cut").exists():
            body, self.close_connection = body[: len(body) // 2], True
        if self.command != "HEAD":
            self.wfile.write(body)

    do_GET = do_HEAD = do_PUT = do_POST = do_DELETE = answer

    def log_message(self, *_):
        pass


ThreadingHTTPServer(("0.0.0.0", 80), Handler).serve_forever()

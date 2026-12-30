"""노트 동기화 실행(MEG-306 ②). `uv run python -m nrag_sync --mode dry-run`

모드
  dry-run  공개 노트 API만 읽는다. AWS를 부르지 않는다. 문단 수와, 표가 비어 있을 때의 최대 임베딩 호출 수를 보여 준다.
  plan     Data API로 지금 키를 읽어 추가·삭제 개수를 보여 준다. 임베딩 호출과 쓰기는 없다.
  apply    없는 문단만 임베딩해 넣고 사라진 문단을 지운다. --max-calls가 필수다. 실제 임베딩 호출은 실행마다
           사람 승인이 필요하다(거버넌스 8절). 승인 기록 번호를 --run-id로 남긴다.

환경변수: NRAG_NOTES_API_URL(앱 주소), plan·apply는 NRAG_CLUSTER_ARN·NRAG_SECRET_ARN·NRAG_DATABASE·NRAG_REGION도.
NRAG_NOTES_BYPASS_TOKEN(선택)이 있으면 노트 API 요청에 Vercel 배포 보호 우회 헤더를 붙인다.
AWS 자격증명은 표준 경로(GitHub OIDC로 받은 환경변수)에서 읽는다.

출력은 개수만 담은 JSON 한 덩어리다. 종료 코드: 0 끝남, 1 실패, 2 설정 오류, 3 호출 상한에 닿아 일부만 함.
"""

import argparse
import json
import os
import re
import sys
from collections.abc import Mapping
from typing import Any, TextIO

from . import sync
from .clients import DataApi, NotesApi, TitanEmbedder

DATABASES = ("nrag_stg", "nrag_prd")
_RUN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
CONFIG_ERROR_PREFIXES = ("missing_", "notes_url_", "notes_bypass_token_")
CONFIG_ERRORS = ("max_calls_required", "max_calls_out_of_range", "run_id_required", "database_not_allowed",
                 "region_not_allowed")


def _required(env: Mapping[str, str], name: str) -> str:
    value = (env.get(name) or "").strip()
    if not value:
        raise sync.SyncError(f"missing_{name}")
    return value


def _database(env: Mapping[str, str]) -> DataApi:
    database = _required(env, "NRAG_DATABASE")
    if database not in DATABASES:
        raise sync.SyncError("database_not_allowed")
    # 문단과 질문은 같은 리전에서 임베딩한다(A1). IAM도 서울만 허용한다.
    if _required(env, "NRAG_REGION") != sync.REGION:
        raise sync.SyncError("region_not_allowed")
    return DataApi(_required(env, "NRAG_CLUSTER_ARN"), _required(env, "NRAG_SECRET_ARN"), database)


def run(args: argparse.Namespace, env: Mapping[str, str], *, notes_api=None, database=None, embedder=None
        ) -> dict[str, Any]:
    """모드에 맞는 보고를 만든다. 시험에서는 가짜 클라이언트를 넘긴다."""
    if args.mode == "apply":
        if args.max_calls is None:
            raise sync.SyncError("max_calls_required")
        if not 0 <= args.max_calls <= sync.MAX_CALLS_LIMIT:
            raise sync.SyncError("max_calls_out_of_range")
        if not args.run_id or not _RUN_ID.fullmatch(args.run_id):
            raise sync.SyncError("run_id_required")
    # 설정 오류는 노트 API를 부르기 전에 낸다. 클라이언트를 만드는 것만으로는 AWS를 부르지 않는다.
    if args.mode != "dry-run" and database is None:
        database = _database(env)
    if args.mode == "apply" and embedder is None:
        embedder = TitanEmbedder()
    notes_api = notes_api or NotesApi(_required(env, "NRAG_NOTES_API_URL"),
                                      bypass_token=env.get("NRAG_NOTES_BYPASS_TOKEN"))
    corpus = sync.build_corpus(notes_api.read_public_notes())
    extra = {"notes_requests": notes_api.requests, "notes_gone": notes_api.gone,
             "notes_bypass": bool(getattr(notes_api, "bypass", False))}
    if args.mode == "dry-run":
        return {**sync.dry_run_report(corpus), **extra}
    extra["database"] = env.get("NRAG_DATABASE", "").strip() or None
    if args.mode == "plan":
        return {**sync.plan_report(corpus, database), **extra}
    report = sync.apply(corpus, database, embedder, max_calls=args.max_calls,
                        allow_large_delete=args.allow_large_delete)
    return {**report, **extra, "run_id": args.run_id}


def main(argv: list[str] | None = None, *, env: Mapping[str, str] = os.environ, out: TextIO = sys.stdout,
         **clients: Any) -> int:
    parser = argparse.ArgumentParser(prog="python -m nrag_sync", description="공개 노트 문단을 Aurora nrag_chunk와 맞춘다")
    parser.add_argument("--mode", choices=sync.MODES, default="dry-run")
    parser.add_argument("--max-calls", type=int, help=f"apply의 임베딩 호출 상한(0~{sync.MAX_CALLS_LIMIT})")
    parser.add_argument("--run-id", help="apply의 승인 기록 번호(영문·숫자·._-, 64자 이하)")
    parser.add_argument("--allow-large-delete", action="store_true",
                        help="지금 행의 절반 넘게 지우는 것을 허용한다(사람이 확인한 뒤에만)")
    args = parser.parse_args(argv)
    code = None
    try:
        report = run(args, env, **clients)
    except Exception as error:  # 설정·노트 API·Data API 오류. 원문 대신 고정 코드만 남긴다
        name = sync.error_code(error)
        report = {"format": "nrag-sync-report-v1", "mode": args.mode, "status": "failed", "error": name}
        code = 2 if isinstance(error, sync.SyncError) and name.startswith(CONFIG_ERROR_PREFIXES + CONFIG_ERRORS) else 1
    print(json.dumps(report, ensure_ascii=False, indent=2), file=out)
    return sync.exit_code(report) if code is None else code


if __name__ == "__main__":
    sys.exit(main())

"""PostgREST가 필요한 시험 도구 시험은 그 작업에서만 모은다.

CI의 보고서 검사(check_test_report.py)는 skip이 하나라도 있으면 실패한다. PostgREST를 띄우지 않는 SQL 작업에서는
skip으로 남기지 않고 수집에서 뺀다. "Product backend SQL (Aurora)" 작업이 POSTGREST_CLIENT_TEST=1로 돌린다.
"""

import os

collect_ignore = [] if os.environ.get("POSTGREST_CLIENT_TEST") == "1" else ["test_stg_rehearsal_postgrest.py"]

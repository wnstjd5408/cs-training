-- MEG-365: 데이터를 옮기고 대조하는 동안 Aurora의 만료 대화 정리 예약을 끈다. 되살리는 짝은 purge-on.sql이다.
-- 실행: 마스터 시크릿, --database postgres, infra/nrag-db/apply.ps1. 순서는 infra/README.md "데이터 이전".
-- Aurora의 마스터는 cron.alter_job을 실행할 수 없어 cron.job을 직접 고친다(infra/nrag-db/restore.ps1과 같은 방식).
-- 바뀐 예약이 하나가 아니면 취소된다. apply.ps1이 줄 끝 세미콜론으로 문장을 나누므로 DO는 한 줄로 둔다.
DO $do$ DECLARE n int; BEGIN UPDATE cron.job SET active = false WHERE jobname = 'agent-purge-expired-{{env}}'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF; END $do$;

-- 확인: active가 false인 한 행이 나와야 한다.
SELECT jobname, active FROM cron.job WHERE jobname = 'agent-purge-expired-{{env}}';

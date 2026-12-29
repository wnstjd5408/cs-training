-- MEG-365: purge-off.sql로 끈 Aurora의 만료 대화 정리 예약을 다시 켠다. 실행 방법은 purge-off.sql과 같다.
-- 켜지 않으면 7일 지난 대화가 지워지지 않고 계속 쌓인다.
DO $do$ DECLARE n int; BEGIN UPDATE cron.job SET active = true WHERE jobname = 'agent-purge-expired-{{env}}'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF; END $do$;

-- 확인: active가 true인 한 행이 나와야 한다.
SELECT jobname, active FROM cron.job WHERE jobname = 'agent-purge-expired-{{env}}';

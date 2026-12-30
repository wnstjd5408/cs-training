-- MEG-355: 7일 지난 CS Agent 대화를 매일 지우는 예약. 기존 20261118150000_cs_agent_purge_schedule.sql을 대신한다.
-- 실행: 마스터 시크릿, --database postgres. 기준 스키마를 적용한 뒤 {{env}}를 stg와 prd로 바꿔 한 번씩.
-- 클러스터 파라미터 shared_preload_libraries에 pg_cron이 있어야 한다. 없으면 오류로 멈춘다(기존 파일처럼 건너뛰지 않는다).
--
-- pg_cron은 postgres DB에만 설치되므로 예약을 만든 뒤 실행할 DB를 앱 DB로 바꾼다.
-- 한 번에 정하는 cron.schedule_in_database는 쓰지 않는다. 이 클러스터(Aurora 17.9, pg_cron 1.6)에서는 rdsadmin만
-- 실행할 수 있어 마스터가 permission denied를 받는다(2026-12-28 stg에서 확인).
-- 두 단계를 DO 블록 하나로 묶는다. 중간에 실패하면 함께 취소되고, postgres DB를 가리키는 예약이 남지 않는다.
-- cron.job은 아무 DB 이름이나 받으므로 앱 DB가 있고 접속할 수 있는지 먼저 본다. 없으면 오류로 멈춘다.
-- apply.ps1이 줄 끝의 세미콜론으로 문장을 나누므로 블록을 한 줄로 쓴다. Data API가 콜론을 매개변수로 읽을 수 있어 :=를 쓰지 않는다.
-- 시각은 18:00 GMT = 03:00 KST다. 지운 대화 수만큼 빈 행을 돌려줘 cron.job_run_details에 "N rows"가 남는다.
-- 예약은 실행한 역할(마스터) 이름으로 돈다. 마스터는 cs_owner의 구성원이라 함수를 실행할 수 있다(00_roles.sql).
-- 같은 이름으로 다시 실행하면 기존 예약을 덮어쓴다.

CREATE EXTENSION IF NOT EXISTS pg_cron;

DO $$ DECLARE new_job bigint; BEGIN IF NOT has_database_privilege(current_user, 'cs_{{env}}', 'CONNECT') THEN RAISE EXCEPTION 'cannot connect to cs_{{env}}'; END IF; SELECT cron.schedule('agent-purge-expired-{{env}}', '0 18 * * *', 'select from pg_catalog.generate_series(1, public.agent_purge_expired())') INTO new_job; UPDATE cron.job SET database = 'cs_{{env}}' WHERE jobid = new_job; IF NOT FOUND THEN RAISE EXCEPTION 'purge schedule row not found'; END IF; END $$;

-- 적용 확인: 이 환경의 예약이 한 행 나와야 한다. 없으면 대화가 지워지지 않고 계속 쌓인다.
SELECT jobname, schedule, database, active FROM cron.job WHERE jobname = 'agent-purge-expired-{{env}}';

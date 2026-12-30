-- 읽기 전용 확인. 실행: 마스터 시크릿, --database nrag_{{env}}, -Environment stg·prd 각각.
-- 기대값은 infra/README.md "NRAG Aurora" 절의 표에 있다.

-- 1) pgvector 확장 버전. 엔진 17.9면 0.8.1.
SELECT extversion FROM pg_extension WHERE extname = 'vector';

-- 2) 표 열 목록. 원문·제목·절 이름 열이 없어야 한다(PRD AC-14).
SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'nrag_chunk' ORDER BY ordinal_position;

-- 3) 권한. reader는 SELECT만, writer는 SELECT·INSERT·DELETE만.
SELECT r.role, p.priv, has_table_privilege(r.role, 'public.nrag_chunk', p.priv) AS granted FROM (VALUES ('nrag_reader_{{env}}'), ('nrag_writer_{{env}}')) AS r(role) CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p(priv) ORDER BY r.role, p.priv;

-- 4) 다른 환경 DB 접속 권한. 이 환경 사용자만 true여야 한다.
SELECT r.role, d.datname, has_database_privilege(r.role, d.datname, 'CONNECT') AS can_connect FROM (VALUES ('nrag_reader_stg'), ('nrag_writer_stg'), ('nrag_reader_prd'), ('nrag_writer_prd')) AS r(role) CROSS JOIN (SELECT datname FROM pg_database WHERE datname LIKE 'nrag\_%') AS d ORDER BY r.role, d.datname;

-- 5) 행 수(동기화 전에는 0).
SELECT count(*) AS rows FROM public.nrag_chunk;

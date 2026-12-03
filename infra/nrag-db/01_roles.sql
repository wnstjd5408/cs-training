-- MEG-306 설계 5절: 환경마다 질의용(reader, SELECT만)과 동기화용(writer) DB 사용자를 둔다.
-- 실행: 마스터 시크릿, --database postgres, -Environment stg와 -Environment prd로 한 번씩.
-- 비밀번호는 여기서 넣지 않는다. set-password.ps1이 만든 비밀번호를 ALTER ROLE과 시크릿에 함께 넣는다.
-- 비밀번호 암호화는 클러스터 파라미터 그룹이 scram-sha-256으로 고정한다(Data API 요건, infra/nrag-aurora).

CREATE ROLE nrag_reader_{{env}} LOGIN NOINHERIT;

CREATE ROLE nrag_writer_{{env}} LOGIN NOINHERIT;

-- 다른 환경 DB에는 접속하지 못하게 한다. PUBLIC의 기본 CONNECT·TEMPORARY 권한을 걷고 이 환경 사용자에게만 준다.
REVOKE CONNECT, TEMPORARY ON DATABASE nrag_{{env}} FROM PUBLIC;

GRANT CONNECT ON DATABASE nrag_{{env}} TO nrag_reader_{{env}}, nrag_writer_{{env}};

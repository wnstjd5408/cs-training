-- MEG-355: 환경별 앱 DB. 00_roles.sql 다음에 실행한다.
-- 실행: 마스터 시크릿, --database postgres. {{env}}를 stg와 prd로 바꿔 한 번씩.
-- CREATE DATABASE는 트랜잭션 안에서 실행할 수 없다. 문장마다 따로(자동 커밋) 보낸다.

CREATE DATABASE cs_{{env}} OWNER cs_owner_{{env}};

-- 다른 환경의 역할이 접속하지 못하게 한다. PUBLIC의 기본 CONNECT·TEMPORARY 권한을 걷고 이 환경 역할에만 준다.
REVOKE CONNECT, TEMPORARY ON DATABASE cs_{{env}} FROM PUBLIC;

-- cs_api는 로그인하지 않으므로 CONNECT가 필요 없다. 접속은 cs_authenticator가 한다.
GRANT CONNECT ON DATABASE cs_{{env}} TO cs_authenticator_{{env}}, cs_backup_{{env}};

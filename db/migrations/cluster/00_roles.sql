-- MEG-355: 환경별 DB 역할(MEG-327 설계 3.3절). 역할은 클러스터 전체가 공유하므로 이름에 환경을 넣는다.
-- 실행: 마스터 시크릿, --database postgres. {{env}}를 stg와 prd로 바꿔 한 번씩. 이미 있으면 오류가 나고 멈춘다.
-- 비밀번호는 여기서 넣지 않는다. 넣기 전에는 LOGIN 역할도 비밀번호로 접속할 수 없다.

-- 사람이 마이그레이션을 적용할 때 쓴다. DB와 표·함수를 소유한다.
CREATE ROLE cs_owner_{{env}} LOGIN;

-- PostgREST가 접속할 때 쓴다. 자기 권한은 없고 cs_api로 전환만 한다.
CREATE ROLE cs_authenticator_{{env}} LOGIN NOINHERIT;

-- 앱 쿼리를 실행한다. 직접 로그인하지 않는다.
CREATE ROLE cs_api_{{env}} NOLOGIN;

-- 덤프와 대조용. 읽기만 한다.
CREATE ROLE cs_backup_{{env}} LOGIN;

GRANT cs_api_{{env}} TO cs_authenticator_{{env}} WITH INHERIT FALSE, SET TRUE;

-- 마스터는 슈퍼유저가 아니다. 소유자를 지정해 DB를 만들고(01) 정리 함수를 예약으로 실행하려면(02) 소유자의 구성원이어야 한다.
GRANT cs_owner_{{env}} TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;

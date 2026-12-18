-- MEG-306 A2: 클러스터 하나에 DB 둘. 환경마다 DB를 나눈다.
-- 실행: 마스터 시크릿, --database postgres. 한 번만 실행한다(이미 있으면 오류가 나고 멈춘다).
-- CREATE DATABASE는 트랜잭션 안에서 실행할 수 없다. apply.ps1은 문장마다 따로(자동 커밋) 보낸다.

CREATE DATABASE nrag_stg;

CREATE DATABASE nrag_prd;

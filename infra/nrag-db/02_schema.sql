-- MEG-306 설계 3.2절: 문단 키·해시·벡터만 둔다. 노트 원문·제목·절 이름은 넣지 않는다(원칙 1, PRD AC-14).
-- A5: 벡터 인덱스는 두지 않는다(685행 정확 검색 = 1.5단계 측정과 같은 계산). 1만 행을 넘으면 HNSW를 검토한다.
-- 실행: 마스터 시크릿, --database nrag_{{env}}, -Environment stg와 -Environment prd로 한 번씩. 다시 실행해도 결과가 같다.

CREATE EXTENSION IF NOT EXISTS vector;

-- PostgreSQL 15부터 기본값이지만 명시한다. 질의·동기화 사용자가 public 스키마에 객체를 만들지 못한다.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.nrag_chunk (
  note_id      bigint       NOT NULL,
  chunk_index  integer      NOT NULL CHECK (chunk_index >= 0),
  revision     bigint       NOT NULL,
  text_hash    char(64)     NOT NULL CHECK (text_hash ~ '^[0-9a-f]{64}$'),
  chunk_rule   text         NOT NULL,
  model_id     text         NOT NULL,
  embedding    vector(1024) NOT NULL,
  updated_at   timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, text_hash)
);

REVOKE ALL ON public.nrag_chunk FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO nrag_reader_{{env}}, nrag_writer_{{env}};

-- 질의 경로는 읽기만 한다(설계 원칙 3).
GRANT SELECT ON public.nrag_chunk TO nrag_reader_{{env}};

-- 동기화는 없는 문단을 넣고 사라진 문단을 지운다. 바뀐 문단은 키(text_hash)가 달라 새 행이 되므로 UPDATE가 필요 없다.
GRANT SELECT, INSERT, DELETE ON public.nrag_chunk TO nrag_writer_{{env}};

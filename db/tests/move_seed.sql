-- 데이터 이전 시험용 합성 데이터(MEG-365). supabase/migrations를 적용한 빈 DB에 넣는다. 실제 사용자나 노트의 내용이 아니다.
-- {A} {B} {C}는 사용자 ID, {ROW}는 로그에 나오면 안 되는 표시로 시험이 바꿔 넣는다. C는 비활성 계정이다.
-- 34개 표 모두에 행이 있고, 한글·줄바꿈·탭·따옴표·역슬래시·NULL·'NULL'·jsonb·시간대 값을 섞었다. 지금 스키마에 배열 열은 없다.
insert into auth.users (id) values ('{A}'), ('{B}'), ('{C}');
insert into public.profiles (user_id, role, is_active, display_name) values
  ('{A}', 'operator', true, '김 "합성" \ {ROW}'), ('{B}', 'member', true, null), ('{C}', 'member', false, 'NULL');

insert into public.subjects (name, created_at) values
  ('네트워크', '2026-10-01 00:00:00+09'), ('운영체제 {ROW}', '2026-10-01 23:59:59.999999-11:30');
insert into public.notes (notion_page_id, title, body_markdown, studied_on, study_minutes, importance, understanding, memo,
                          parent_note_id, imported_at, created_at, updated_at, is_published) values
  ('page-1', '부모 노트', E'# 제목\r\n\n본문\t탭 \\ 역슬래시 ''작은'' "큰" 따옴표 {ROW}\n\\.\n\\N\n끝', '2026-10-02', 30, '상', 5, '',
   null, '2026-10-02 12:00+09', '2026-10-02 12:00:00.123456+09', '2026-10-03 01:02:03.000001+00', true),
  (null, '자식 노트 🙂', '', null, null, null, null, null, 1, null, '2026-10-04 00:00+00', '2026-10-05 00:00+00', false),
  (null, 'NULL', 'NULL', null, 0, '하', 1, 'NULL', 2, null, '2026-10-04 00:00+00', '2026-10-05 00:00+00', false),
  (null, '지울 노트', '', null, null, null, null, null, null, null, now(), now(), false),
  (null, '지울 노트', '', null, null, null, null, null, null, null, now(), now(), false);
-- 지운 노트의 번호(4, 5)는 다시 쓰이면 안 된다.
delete from public.notes where title = '지울 노트';
-- 부모가 자식보다 뒤에 있는 순서와, 1이 아닌 개정 번호를 만든다. updated_at은 트리거가 지금 시각으로 바꾼다.
update public.notes set parent_note_id = 3, title = '부모 노트 (수정)' where id = 1;
insert into public.note_subjects values (1, 1), (1, 2), (3, 2);
insert into public.note_sources (note_id, url, label) values (1, 'https://example.com/a?b=c&d=''e''', '출처, "하나"'), (2, 'http://example.com', null);
insert into public.note_images (note_id, notion_block_id, storage_path, alt) values (1, 'block', 'notes/1/그림.png', null);
insert into public.note_image_drafts values ('00000000-0000-4000-8000-0000000000d1', '{A}', 1, 1, '2026-11-10 09:00+09');
insert into public.note_image_uploads values
  ('up-0123456789abcdef0123456789abcdef', '{A}', '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000d1',
   'notes/uploads/up-0123456789abcdef0123456789abcdef.png', repeat('a', 64), 'ready', '2026-10-18 09:00+09');
insert into public.note_image_cleanup values (true, '2026-10-11 04:00+09');
insert into public.storage_delete_jobs (bucket, object_path, status, attempts, last_error_kind, done_at) values
  ('bucket', 'a/b.png', 'done', 1, null, '2026-10-06 00:00+09'), ('bucket', 'a/c.png', 'failed', 3, 'timeout', null);

insert into public.terms (key, label, source, glossary_revision) values
  ('tcp', 'TCP', 'glossary', 3), ('가상 메모리', '가상 메모리', 'ai', 0), ('c\d', 'C\D', 'ai', 0);
insert into public.glossary_entries values (1, E'정의 {ROW}\n둘째 줄', '{A}'), (2, '', null);
insert into public.glossary_images (term_id, storage_path, alt) values (1, 'terms/1.png', '대체 글자');
insert into public.ai_explanations (term_id, term_key_snapshot, note_id, note_revision, sentence_hash, body, model, prompt_version,
                                    review_status, invalidated_at) values
  (1, 'tcp', 1, 1, 'hash', '설명 {ROW}', 'model', 'v1', 'approved', null),
  (null, '지운 용어', null, null, null, '무효', 'model', 'v1', 'pending', '2026-10-07 00:00+09');
insert into public.term_views values ('{A}', 1, '2026-10-10'), ('{B}', 1, '2026-10-10'), ('{B}', 2, '2026-10-11');
insert into public.note_views values ('{A}', 1, '2026-10-10 09:00+09'), ('{B}', 3, '2026-10-10 09:00:00.123456+09');
insert into public.favorites values ('{A}', 1, '2026-10-10 09:00+09'), ('{C}', 2, '2026-10-10 09:00+09');
insert into public.note_favorites values ('{A}', 1, '2026-10-10 09:00+09'), ('{C}', 2, '2026-10-11 09:00:00.123456+09');
insert into public.favorite_events values ('{A}', 1, '2026-10-10'), ('{C}', 2, '2026-10-10');

insert into public.quiz_sets (user_id, quiz_date, source_date, status, lease_expires_at, attempt) values
  ('{A}', '2026-10-11', '2026-10-10', 'ready', null, 2), ('{B}', '2026-10-11', '2026-10-10', 'failed', '2026-10-11 00:05+09', 1);
insert into public.quiz_set_terms values (1, 1, 'viewed'), (1, 2, 'favorited');
insert into public.quiz_items (set_id, term_id, question, answer, explanation, difficulty) values
  (1, 1, '문제 {ROW}', '답', '해설', '상'), (1, null, '문제 2', '답', '해설', '하');
insert into public.quiz_answers values (1, E'내 답\n둘째 줄', '2026-10-11 10:00+09');
insert into public.quiz_followups values (1, 1, '질문?', null, '2026-10-11 10:01+09'), (1, 2, null, '답', '2026-10-11 10:02+09');
insert into public.quiz_item_progress values
  (1, '{A}', '2026-10-11 10:00+09', 'confused', '2026-10-11 10:03+09', '2026-10-16'), (2, '{A}', '2026-10-11 10:05+09', null, null, null);
insert into public.quiz_days values
  ('{A}', '2026-10-16', 'start', '2026-10-16 09:00+09', '2026-10-16 09:00+09'), ('{B}', '2026-10-16', 'later', '2026-10-16 09:00+09', null);
insert into public.quiz_day_reviews values ('{A}', '2026-10-16', 1, 1, '2026-10-16 09:01+09', null);
insert into public.reports (user_id, ai_explanation_id, quiz_item_id, body, status, resolved_at) values
  ('{B}', 1, null, '신고 {ROW}', 'open', null), ('{A}', null, 1, '', 'resolved', '2026-10-12 00:00+09');

-- 원장 키의 다섯 형식(backend/app/ai_ledger.py)
insert into public.ai_usage_ledger (user_id, kind, idempotency_key, reserved_usd, actual_usd, input_tokens, output_tokens, attempt_no,
                                    settle_basis, settled_at, status, kst_date) values
  ('{A}', 'explain', '{A}:0a0a0a0a-0000-4000-8000-000000000001:1', 0.012345, 0.000001, 10, 20, 1, 'usage', '2026-10-13 00:00+09', 'settled', '2026-10-13'),
  ('{A}', 'quiz', '{A}:quiz:1:2:1', 0.1, null, null, null, 1, null, null, 'released', '2026-10-13'),
  ('{B}', 'followup', '{B}:followup:0123456789abcdef0123456789abcdef:2', 1, 1, null, null, 2, 'reserved_fallback', '2026-10-13 00:00+09', 'settled', '2026-10-13'),
  ('{B}', 'agent', '{B}:agent:0a0a0a0a-0000-4000-8000-000000000002:1', 0, null, null, null, 1, null, null, 'reserved', '2026-10-13'),
  ('{C}', 'explain', '{C}:agent-explain:0a0a0a0a-0000-4000-8000-000000000003:12', 0.5, null, null, null, 12, null, null, 'reserved', '2026-10-13');
insert into public.ai_web_searches (turn_id, user_id, kst_date, status, result_count, kept_count, cost_usd, finished_at) values
  ('70000000-0000-4000-8000-000000000009', '{A}', '2026-10-13', 'ok', 10, 3, 0.007, '2026-10-13 00:01+09');
insert into public.rate_limit_counters values ('counter-{ROW}', '2026-10-13 00:00+09', 7);

insert into public.ai_conversations (id, user_id, origin, note_id, note_revision, wiki_ref, topic_label) values
  ('c0000000-0000-4000-8000-000000000001', '{A}', 'note', 1, 2, null, '주제 {ROW}'),
  ('c0000000-0000-4000-8000-000000000002', '{B}', 'wiki', null, null, 'tcp', '');
insert into public.ai_conversation_selections (id, conversation_id, note_id, note_revision, start, "end", text_snapshot) values
  ('5e000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 2, 0, 3, '고른 글 {ROW}');
insert into public.ai_turns (id, conversation_id, user_id, seq, idempotency_key, question_kind, question_text, preset, from_turn_id, reply,
                             retry_of_turn_id, status, failure, result, ledger_id, lease_expires_at, finished_at) values
  ('70000000-0000-4000-8000-000000000009', 'c0000000-0000-4000-8000-000000000001', '{A}', 1, '0a0a0a0a-0000-4000-8000-000000000011',
   'free', '질문 {ROW}', null, null, null, null, 'completed', null,
   '{"b": [1, 2.50, null, "가\n나 \"다\" \\"], "a": {"한글": true}, "수": 1e3, "빈": {}}', 1, '2026-10-13 00:02+09', '2026-10-13 00:01+09'),
  -- 뒤에 넣은 행이 앞 행을 참조하고, 아래 update로 앞 행도 뒤 행을 참조한다.
  ('70000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', '{A}', 2, '0a0a0a0a-0000-4000-8000-000000000012',
   'preset', '더 쉽게', 'simple', '70000000-0000-4000-8000-000000000009', '["x", {"y": null}]', null, 'failed', 'error', null, null,
   '2026-10-13 00:02+09', '2026-10-13 00:01+09'),
  ('70000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000002', '{B}', 1, '0a0a0a0a-0000-4000-8000-000000000013',
   'free', '질문', null, null, 'null', null, 'running', null, null, 4, '2026-10-13 00:02+09', null);
update public.ai_turns set retry_of_turn_id = '70000000-0000-4000-8000-000000000001' where id = '70000000-0000-4000-8000-000000000009';
insert into public.ai_turn_sources (turn_id, ref, source_kind, source_id, cited_revision, title, section, excerpt, paragraph_snapshot) values
  ('70000000-0000-4000-8000-000000000009', 1, 'note', '1', '2', '부모 노트', null, '', E'문단 {ROW}\n끝');

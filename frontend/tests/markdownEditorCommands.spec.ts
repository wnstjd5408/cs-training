import { expect, test } from '@playwright/test'
import { getNote } from '../src/operator/notes/notesApi.ts'
import type { OperatorFetch } from '../src/operator/notes/notesApi.ts'

// MEG-225 운영자 편집기의 화면 계약. 브라우저 없이 Node에서 순수 함수만 시험한다.
test('계약: getNote는 E15의 images를 그대로 넘긴다(미리보기 이미지, spec FR-5)', async () => {
  const images = { blk1: { url: 'https://example.test/a.png', alt: '그림', expires_at: '2026-11-27T00:00:00Z' } }
  const fetcher = (async () => ({ id: 21, revision: 3, title: '합성', studied_on: '2026-11-01', subjects: [], body_markdown: '![그림](note-image:blk1)', images })) as OperatorFetch
  const note = await getNote(fetcher, 21)
  expect(note.images).toEqual(images)
})

test('계약: images가 없는 응답이면 빈 맵이다', async () => {
  const fetcher = (async () => ({ id: 22, revision: 1, title: '합성', studied_on: null, subjects: [], body_markdown: '본문' })) as OperatorFetch
  const note = await getNote(fetcher, 22)
  expect(note.images).toEqual({})
})

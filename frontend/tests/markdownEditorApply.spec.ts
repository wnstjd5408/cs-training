import { expect, test } from '@playwright/test'

// ADR-225-2 실측. 개발 서버가 내주는 모듈을 페이지에서 불러와 빈 textarea에 시험한다(제품 화면과 무관).
test('applyEdit는 되돌리기 기록에 쌓이고, 실패하면 값을 직접 바꾼다', async ({ page }) => {
  await page.goto('/login')
  const result = await page.evaluate(async () => {
    const { applyEdit } = await import('/src/operator/editor/applyEdit.ts')
    const area = document.createElement('textarea')
    document.body.appendChild(area)
    let state = ''
    const onChange = (value: string) => { state = value }
    area.focus()
    document.execCommand('insertText', false, 'abc')
    const first = applyEdit(area, { from: 0, to: 3, insert: '**abc**', selectStart: 2, selectEnd: 5 }, onChange)
    const afterEdit = area.value
    document.execCommand('undo')
    const afterUndo = area.value
    const original = document.execCommand
    document.execCommand = () => false
    const second = applyEdit(area, { from: 0, to: 0, insert: '> ', selectStart: 2, selectEnd: 2 }, onChange)
    document.execCommand = original
    return { first, afterEdit, afterUndo, second, fallbackValue: area.value, state }
  })
  expect(result).toEqual({ first: 'native', afterEdit: '**abc**', afterUndo: 'abc', second: 'fallback', fallbackValue: '> abc', state: '> abc' })
})
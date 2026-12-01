import type { TextEdit } from './textCommands.ts'

// textarea에 편집 하나를 넣는다(ADR-225-2). 먼저 브라우저 되돌리기 기록에 쌓이는 execCommand를 쓰고,
// 실패하거나 값이 기대와 다르면 값을 직접 바꾼다. 이때는 이 편집만 되돌리기 기록이 끊길 수 있다.
// 버튼 클릭·키 입력 처리 안에서만 부른다(사용자 입력 안에서만 execCommand가 동작한다).
export function applyEdit(textarea: HTMLTextAreaElement, edit: TextEdit, onChange: (value: string) => void): 'native' | 'fallback' {
  const before = textarea.value
  const expected = before.slice(0, edit.from) + edit.insert + before.slice(edit.to)
  textarea.focus()
  textarea.setSelectionRange(edit.from, edit.to)
  let done = false
  try {
    if (edit.insert === '' && edit.from === edit.to) done = true
    else if (edit.insert === '') done = document.execCommand('delete')
    else done = document.execCommand('insertText', false, edit.insert)
  } catch {
    done = false
  }
  if (!done || textarea.value !== expected) {
    textarea.value = expected
    textarea.setSelectionRange(edit.selectStart, edit.selectEnd)
    onChange(expected)
    return 'fallback'
  }
  textarea.setSelectionRange(edit.selectStart, edit.selectEnd)
  // input 이벤트가 오지 않는 브라우저가 있어 상태를 직접 맞춘다. 같은 값이면 React가 다시 그리지 않는다.
  onChange(textarea.value)
  return 'native'
}
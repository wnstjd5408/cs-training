import type { MouseEvent } from 'react'

// 새 탭·새 창으로 여는 클릭(Ctrl·Cmd·Shift·Alt, 가운데 버튼)이 아닌 보통 클릭인지 본다. 링크의 기본 이동을 바꿀 때 먼저 확인한다.
export function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey
}

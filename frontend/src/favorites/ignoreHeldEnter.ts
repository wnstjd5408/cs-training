import type { KeyboardEvent } from 'react'

// Enter를 누르고 있으면 브라우저가 버튼 누르기를 되풀이한다. 별이 저장과 해제를 번갈아 보내거나 목록의 줄을 차례로 해제하지 않게 막는다.
// 다른 키는 그대로 둔다. Tab과 화살표를 누르고 있으면 이동과 스크롤이 이어져야 한다.
export function ignoreHeldEnter(event: KeyboardEvent): void {
  if (event.repeat && event.key === 'Enter') event.preventDefault()
}

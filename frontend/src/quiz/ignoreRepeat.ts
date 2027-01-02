import type { MouseEvent } from 'react'

// 빠르게 두 번 누르면 두 번째 클릭이 새로 나온 내용의 같은 자리에 있는 버튼에 닿는다(문제를 건너뛰거나 다음 문제를 목록에서 뺀다).
// 내용이 바뀌어도 남는 바깥 요소의 onClickCapture에 둔다. 두 번째 클릭은 버리고 한 번으로 센다.
export function ignoreRepeat(event: MouseEvent) {
  if (event.detail < 2 || !(event.target as Element).closest('button, a')) return
  event.preventDefault()
  event.stopPropagation()
}

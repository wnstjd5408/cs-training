// textarea 안 글자 위치(index)의 좌표를 구한다. 같은 모양의 보이지 않는 복제 영역(mirror div)에 앞부분 글자를 넣고
// 표시용 span 위치를 잰다(textarea-caret과 같은 방식, 의존성 없이 직접 구현). 결과는 textarea 테두리 왼쪽 위 기준이며 스크롤을 뺀다.
const COPIED = [
  'boxSizing', 'width', 'height', 'overflowX', 'overflowY',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'lineHeight', 'fontFamily',
  'textAlign', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize',
] as const

export function caretCoords(textarea: HTMLTextAreaElement, index: number): { top: number; left: number; height: number } {
  const computed = window.getComputedStyle(textarea)
  const mirror = document.createElement('div')
  for (const key of COPIED) mirror.style[key] = computed[key]
  mirror.style.position = 'absolute'
  mirror.style.visibility = 'hidden'
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.overflowWrap = 'break-word'
  mirror.style.top = '0'
  mirror.style.left = '-9999px'
  mirror.textContent = textarea.value.slice(0, index)
  const marker = document.createElement('span')
  marker.textContent = textarea.value.slice(index) || '.'
  mirror.appendChild(marker)
  document.body.appendChild(mirror)
  const top = marker.offsetTop + Number.parseFloat(computed.borderTopWidth) - textarea.scrollTop
  const left = marker.offsetLeft + Number.parseFloat(computed.borderLeftWidth) - textarea.scrollLeft
  const height = Number.parseFloat(computed.lineHeight) || marker.offsetHeight
  mirror.remove()
  return { top, left, height }
}

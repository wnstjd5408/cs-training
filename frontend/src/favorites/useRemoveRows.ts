import { useLayoutEffect, useRef } from 'react'
import type { KeyboardEvent } from 'react'

// 줄의 자리가 바뀐 뒤 별을 받지 않는 시간(ms). 그 자리로 당겨진 다른 항목을 이어서 해제하지 않게 한다. 되돌리기가 없어서 필요하다(PRD 비목표).
const PAUSE = 500
const pauseEnd = () => performance.now() + PAUSE

// 목록의 별로 해제할 때의 포커스와 연달아 누르기를 맡는다. 줄의 별에는 data-favorite-remove={key}가 있다.
// groups는 화면에 보이는 줄의 key를 묶음(노트, 용어)별로 순서대로 담는다.
export function useRemoveRows(groups: string[][], isBusy: (key: string) => boolean, fallback: () => HTMLElement | null) {
  const rootRef = useRef<HTMLDivElement>(null)
  // 마지막으로 누른 줄과, 없어졌을 때 포커스를 받을 순서: 같은 묶음의 다음 줄들, 앞 줄들
  const pressed = useRef<{ key: string; order: string[] } | null>(null)
  const last = useRef<string[][]>([])
  const pausedUntil = useRef(0)
  const latest = useRef({ isBusy, fallback })
  const shown = JSON.stringify(groups)
  useLayoutEffect(() => { latest.current = { isBusy, fallback } })
  useLayoutEffect(() => {
    const now = JSON.parse(shown) as string[][]
    if (last.current.some((keys, group) => keys.some((key, index) => now[group]?.[index] !== key))) pausedUntil.current = pauseEnd()
    last.current = now
    const gone = pressed.current
    if (!gone || now.flat().includes(gone.key)) return
    pressed.current = null
    // 그 사이 다른 곳으로 옮긴 포커스는 빼앗지 않는다.
    if (document.activeElement !== document.body) return
    const star = gone.order.filter((key) => !latest.current.isBusy(key)).map((key) => rootRef.current?.querySelector<HTMLElement>(`[data-favorite-remove="${key}"]`)).find(Boolean)
    ;(star ?? latest.current.fallback())?.focus({ preventScroll: true })
  }, [shown])

  return {
    rootRef,
    // 눌러도 되면 true다. pressedAt은 누른 시각(event.timeStamp)이고 performance.now()와 같은 기준이다.
    press(key: string, pressedAt: number): boolean {
      if (isBusy(key) || pressedAt < pausedUntil.current) return false
      const keys = groups.find((group) => group.includes(key)) ?? []
      const at = keys.indexOf(key)
      pressed.current = { key, order: [...keys.slice(at + 1), ...keys.slice(0, Math.max(at, 0)).reverse()] }
      return true
    },
    // Enter를 누르고 있으면 브라우저가 누르기를 되풀이한다. 포커스가 다음 별로 가므로 차례로 해제되지 않게 막는다.
    keepSingle(event: KeyboardEvent) {
      if (event.repeat) event.preventDefault()
    },
  }
}

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'

// 사이드바가 접히거나 펴지며 본문 줄바꿈이 바뀌어도, 누른 용어(없으면 읽던 문단)를 화면에서 같은 높이에 둔다(MEG-398).
// 본문 폭은 0.2초 동안 조금씩 바뀌므로 그동안 스크롤을 맞춘다. 그 사이 사용자가 직접 움직이면 멈춘다.
const HOLD_TIME = 300
const USER_MOVES = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const

type Place = { element: Element; top: number } | null

// 사이드바 상태를 바꾸는 조작에서, 화면이 바뀌기 전에 hold를 부른다. 맞추는 일은 useKeepPlace가 한다.
export function useHoldPlace(articleRef: RefObject<HTMLElement | null>) {
  const place = useRef<Place>(null)
  const hold = useCallback((pressed?: Element | null) => {
    const article = articleRef.current
    if (!article || article.getClientRects().length === 0) { place.current = null; return }
    const header = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0
    const inside = pressed && article.contains(pressed) ? pressed : null
    const element = inside ?? [...article.querySelectorAll('[data-note-body] > *')].find((item) => item.getBoundingClientRect().bottom > header)
    // 맨 위에 있으면 맞출 것이 없다(제목이 헤더 아래에 그대로 있다).
    place.current = element && (inside || window.scrollY > 0) ? { element, top: element.getBoundingClientRect().top } : null
  }, [articleRef])
  const take = useCallback(() => {
    const held = place.current
    place.current = null
    return held
  }, [])
  return { hold, take }
}

export function useKeepPlace(take: () => Place, collapsed: boolean) {
  const stop = useRef<() => void>(() => {})
  const before = useRef(collapsed)

  useLayoutEffect(() => {
    const held = take()
    if (before.current === collapsed) return
    before.current = collapsed
    stop.current()
    if (!held) return
    const until = performance.now() + HOLD_TIME
    let frame = 0
    const end = () => {
      cancelAnimationFrame(frame)
      for (const type of USER_MOVES) window.removeEventListener(type, end)
    }
    const step = () => {
      if (!held.element.isConnected || held.element.getClientRects().length === 0) return end()
      const moved = held.element.getBoundingClientRect().top - held.top
      if (Math.abs(moved) > 0.5) window.scrollBy({ top: moved, behavior: 'instant' })
      if (performance.now() < until) frame = requestAnimationFrame(step)
      else end()
    }
    for (const type of USER_MOVES) window.addEventListener(type, end, { passive: true })
    stop.current = end
    step()
  })
  useEffect(() => () => stop.current(), [])
}

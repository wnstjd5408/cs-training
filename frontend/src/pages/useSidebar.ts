import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent, RefObject } from 'react'

// 마우스가 벗어난 뒤 떠 있는 사이드바를 넣기까지의 시간(ms)
const PEEK_CLOSE_DELAY = 250
// 펼치고 접는 움직임(CSS 0.2초)이 끝날 때까지 전환을 켜 두는 시간(ms)
const MOTION_TIME = 300

type SidebarOptions = {
  // 헤더의 접기 버튼
  toggleRef: RefObject<HTMLButtonElement | null>
  // 사이드바를 두는 폭인지(1024px 이상)
  shown: boolean
  // 오른쪽에 무엇을 열면 사이드바와 함께 둘 수 없는 폭인지
  compact: boolean
  // 오른쪽에 용어 설명이나 대화가 열려 있는지
  rightOpen: boolean
  // 오른쪽에 열린 것을 모두 닫는다. 좁은 폭에서 접힌 사이드바를 펼칠 때 부른다.
  closeRight: () => void
  // 사용자가 접어 둔 상태(sidebarState.ts)
  closed: boolean
  toggleClosed: () => void
  // 전체 화면이 사이드바를 가린 동안에는 꺼내지 않는다.
  disabled?: boolean
}

// PC 왼쪽 사이드바의 펼침 상태(MEG-398). 노트 목록과 노트 읽기가 함께 쓴다.
//  - collapsed: 사용자가 접었거나(closed), 좁은 폭에서 오른쪽에 무엇이 열려 잠시 접힌 상태. 잠시 접힌 것은 기억하지 않는다.
//  - peeking: 접힌 채 버튼이나 왼쪽 끝에 마우스를 올려 본문 위에 떠 있는 상태. 접힘 상태는 바꾸지 않는다.
//  - moving: 펼치고 접는 동안만 true. 첫 화면과 창 폭 변경에서는 켜지 않아 움직임 없이 바로 바뀐다.
export function useSidebar({ toggleRef, shown, compact, rightOpen, closeRight, closed, toggleClosed, disabled = false }: SidebarOptions) {
  const collapsed = closed || (compact && rightOpen)
  const [peek, setPeek] = useState(false)
  const peeking = shown && collapsed && peek && !disabled
  if (peek && !peeking) setPeek(false)

  const [seen, setSeen] = useState({ shown, compact, collapsed, peeking })
  // 0이면 멈춘 상태. 움직이는 중에 다시 바뀌면 값이 올라가 시간을 새로 잰다.
  const [motion, setMotion] = useState(0)
  if (seen.shown !== shown || seen.compact !== compact || seen.collapsed !== collapsed || seen.peeking !== peeking) {
    setSeen({ shown, compact, collapsed, peeking })
    setMotion(seen.shown === shown && seen.compact === compact ? motion + 1 : 0)
  }
  useEffect(() => {
    if (motion === 0) return
    const timer = window.setTimeout(() => setMotion(0), MOTION_TIME)
    return () => window.clearTimeout(timer)
  }, [motion])

  const sidebarRef = useRef<HTMLElement>(null)
  const closeTimer = useRef(0)
  const hovering = useRef(false)
  const cancelClose = useCallback(() => window.clearTimeout(closeTimer.current), [])
  useEffect(() => cancelClose, [cancelClose])

  const closeSoon = () => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      // 키보드로 안을 쓰는 중이면 두고, 포커스가 나갈 때 닫는다.
      if (!hovering.current && !sidebarRef.current?.querySelector(':focus-visible')) setPeek(false)
    }, PEEK_CLOSE_DELAY)
  }
  // 터치는 버튼으로만 펼친다. 버튼을 눌러 접은 직후에는 pointerenter가 다시 오지 않으므로, 마우스를 뗐다가 올려야 나온다.
  const enter = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    hovering.current = true
    cancelClose()
    // 글을 끌어 고르다가 왼쪽 끝에 닿은 경우에는 꺼내지 않는다.
    if (collapsed && event.buttons === 0) setPeek(true)
  }
  const leave = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    hovering.current = false
    closeSoon()
  }
  const hover = { onPointerEnter: enter, onPointerLeave: leave }

  const toggle = () => {
    cancelClose()
    setPeek(false)
    if (collapsed && compact && rightOpen) {
      closeRight()
      if (closed) toggleClosed()
      // 닫힌 패널이 포커스를 용어로 돌려주므로, 방금 누른 버튼으로 되돌린다.
      requestAnimationFrame(() => toggleRef.current?.focus({ preventScroll: true }))
    } else toggleClosed()
  }

  // 떠 있는 사이드바를 넣고 포커스를 버튼에 둔다. 안에서 연 모달이 닫힐 때 돌아올 곳이 남게 한다.
  const leavePeek = () => {
    if (!peeking) return
    toggleRef.current?.focus({ preventScroll: true })
    setPeek(false)
  }

  // 들어간 사이드바 안에 포커스가 남지 않게 한다. 용어 패널이 열리며 접힌 경우에는 이어서 패널이 포커스를 가져간다.
  const reachable = !collapsed || peeking
  useLayoutEffect(() => {
    if (!reachable && sidebarRef.current?.contains(document.activeElement)) toggleRef.current?.focus({ preventScroll: true })
  }, [reachable, toggleRef])

  // Esc는 떠 있는 사이드바를 먼저 닫는다. 오른쪽 설명과 대화가 같은 Esc로 닫히지 않게 먼저 받아 멈춘다.
  useEffect(() => {
    if (!peeking) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog:modal')) return
      event.preventDefault()
      event.stopPropagation()
      cancelClose()
      setPeek(false)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [peeking, cancelClose])

  return {
    collapsed,
    peeking,
    moving: motion > 0,
    leavePeek,
    toggleProps: { ref: toggleRef, collapsed, onToggle: toggle, ...hover },
    sidebarProps: { ref: sidebarRef, collapsed, peeking, moving: motion > 0, edge: !disabled, hover, onBlur: closeSoon },
  }
}

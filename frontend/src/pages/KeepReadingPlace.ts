import { Component } from 'react'
import type { RefObject } from 'react'

// 본문 폭은 0.2초 동안 조금씩 바뀌므로 그동안 스크롤을 맞춘다(ms). 느린 기기에서는 이 시간이 지나도 움직이고 있을 수 있다(MEG-422).
const HOLD_TIME = 300

type Props = {
  articleRef: RefObject<HTMLElement | null>
  // 마지막에 누른 용어. 화면에 보일 때만 기준으로 쓴다.
  pressedRef: RefObject<HTMLElement | null>
  // 본문 폭을 바꾸는 상태(사이드바 접힘, 오른쪽에 열린 것). 값이 바뀔 때만 자리를 맞춘다.
  layout: string
}
// ratio는 헤더에 걸친 문단에서 헤더 선이 문단의 어디쯤인지(0~1)다. 줄바꿈이 바뀌어도 그 선의 글이 거의 그대로 남는다.
type Place = { element: Element; ratio: number; y: number } | null

const lineOf = (element: Element, ratio: number) => {
  const rect = element.getBoundingClientRect()
  return rect.top + rect.height * ratio
}

// 헤더 바로 아래에 보이는 가장 작은 덩어리(문단, 목록 항목, 표의 줄)를 찾는다.
function readingBlock(body: Element, header: number): Element | null {
  let found: Element | null = null
  let parent = body
  for (;;) {
    const next = [...parent.children].find((child) =>
      child instanceof HTMLElement && child.getBoundingClientRect().bottom > header && !getComputedStyle(child).display.startsWith('inline'))
    if (!next) return found
    found = next
    if (next.getBoundingClientRect().top >= header) return found
    parent = next
  }
}

// 사이드바가 접히거나 오른쪽에 무엇이 열려 본문 줄바꿈이 바뀌어도, 누른 용어(안 보이면 읽던 문단)를 화면에서 같은 높이에 둔다(MEG-398).
// 버튼, Esc, 로그인 안내, 세션 만료처럼 바꾸는 길이 여럿이라, 조작마다 재지 않고 화면이 바뀌기 직전에 한곳에서 잰다.
// 이 시점을 주는 것은 클래스 컴포넌트의 getSnapshotBeforeUpdate뿐이다.
export class KeepReadingPlace extends Component<Props> {
  private stop = () => {}

  getSnapshotBeforeUpdate(previous: Props): Place {
    const article = this.props.articleRef.current
    if (previous.layout === this.props.layout || !article || article.getClientRects().length === 0) return null
    const header = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0
    const pressed = this.props.pressedRef.current
    if (pressed && pressed !== article && article.contains(pressed)) {
      const rect = pressed.getBoundingClientRect()
      if (rect.height > 0 && rect.bottom > header && rect.top < window.innerHeight) return { element: pressed, ratio: 0, y: rect.top }
    }
    // 맨 위에 있으면 맞출 것이 없다(제목이 헤더 아래에 그대로 있다).
    const body = article.querySelector('[data-note-body]')
    const element = body && window.scrollY > 0 ? readingBlock(body, header) : null
    if (!element) return null
    const rect = element.getBoundingClientRect()
    const ratio = rect.top < header ? (header - rect.top) / rect.height : 0
    return { element, ratio, y: rect.top + rect.height * ratio }
  }

  componentDidUpdate(previous: Props, _state: unknown, place: Place) {
    if (previous.layout === this.props.layout) return
    this.stop()
    if (place) this.keep(place)
  }

  componentWillUnmount() {
    this.stop()
  }

  render() {
    return null
  }

  private keep({ element, ratio, y }: NonNullable<Place>) {
    const root = document.documentElement
    const until = performance.now() + HOLD_TIME
    // 브라우저가 스스로 스크롤을 맞추면 다른 스크롤과 구별할 수 없어 그동안 끈다.
    const anchor = root.style.overflowAnchor
    root.style.overflowAnchor = 'none'
    // 폭과 여백이 바뀌는 요소는 main이다. 시간이 지났어도 그 움직임이 끝날 때까지는 맞춘다.
    const main = element.closest('main')
    const isMoving = () => main?.getAnimations().some((animation) => animation.playState === 'running') ?? false
    let frame = 0
    let last: number | null = null
    const end = () => {
      cancelAnimationFrame(frame)
      root.style.overflowAnchor = anchor
      this.stop = () => {}
    }
    const step = () => {
      if (!element.isConnected || element.getClientRects().length === 0) return end()
      // 사용자나 다른 코드가 스크롤했으면 멈춘다. 문서가 짧아져 끝에 걸려 올라간 경우는 스크롤이 아니다.
      const clamped = last !== null && window.scrollY < last && window.scrollY >= root.scrollHeight - window.innerHeight - 1
      if (last !== null && Math.abs(window.scrollY - last) > 1 && !clamped) return end()
      const moved = lineOf(element, ratio) - y
      if (Math.abs(moved) > 0.5) window.scrollBy({ top: moved, behavior: 'instant' })
      last = window.scrollY
      if (performance.now() < until || isMoving()) frame = requestAnimationFrame(step)
      else end()
    }
    this.stop = end
    step()
  }
}

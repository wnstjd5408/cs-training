// 편집 / 미리보기 전환(MEG-432, PRD v0.4 R4·R6·R8). 편집기는 없애지 않고 숨기므로 커서·선택·되돌리기는 편집기가 그대로 갖고 있다.
// 여기서는 지금 보는 쪽과, 두 화면에서 보던 자리(창 스크롤)를 기억했다가 되살린다.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { SRC_ATTR } from '../../notes/selection.ts'
import type { LiveEditorHandle } from './LiveEditor.tsx'

export type EditorMode = 'edit' | 'preview'

// 보던 자리. y는 창 스크롤, at은 화면 맨 위에 보이던 원문 위치, top은 그 위치의 화면 높이다.
// 그사이 창 폭이 바뀌거나 그림이 늦게 그려져 높이가 달라지면 at·top으로 맞춘다.
type Place = { y: number; at: number | null; top: number }

export type EditorModeControl = {
  mode: EditorMode
  // 전환한다. 한글을 조합하는 중이면 글자를 확정한 뒤에 바꾼다.
  request: (next: EditorMode) => void
  // 편집으로 돌아가 then을 부른다(고칠 칸에 포커스를 둘 때). 이미 편집이면 바로 부른다.
  toEdit: (then: () => void) => void
  // 미리보기를 다 그렸을 때 MarkdownEditor가 부른다.
  onDrawn: () => void
  editor: RefObject<LiveEditorHandle | null>
  preview: RefObject<HTMLElement | null>
  // 위에 고정된 막대(노트의 저장 막대). 자리를 잴 때 막대에 가린 부분을 뺀다.
  bar: RefObject<HTMLDivElement | null>
}

const scrollToY = (y: number) => window.scrollTo({ top: y, behavior: 'instant' })
const scrollByY = (delta: number) => {
  if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: 'instant' })
}

// 미리보기에서 원문 위치 at을 담은 글자 조각(at보다 앞에서 시작하는 것 중 가장 뒤). 모두 뒤에 있으면 첫 조각이다.
function pieceAt(root: HTMLElement, at: number): Element | null {
  let found: Element | null = null
  let foundStart = -1
  for (const piece of root.querySelectorAll(`[${SRC_ATTR}]`)) {
    const start = Number(piece.getAttribute(SRC_ATTR))
    if (found === null || (start <= at && start >= foundStart)) {
      found = piece
      foundStart = start
    }
  }
  return found
}

// 자리를 맞춘 뒤에도 다이어그램이나 그림이 늦게 그려지면 높이가 달라진다. 사람이 움직이기 전까지, 길어도 5초 동안 다시 맞춘다.
const USER_MOVES = ['wheel', 'touchmove', 'mousedown', 'keydown'] as const
function keepAligned(root: HTMLElement, align: () => void): () => void {
  const observer = new ResizeObserver(align)
  const stop = () => {
    observer.disconnect()
    window.clearTimeout(timer)
    for (const name of USER_MOVES) window.removeEventListener(name, stop)
  }
  const timer = window.setTimeout(stop, 5_000)
  for (const name of USER_MOVES) window.addEventListener(name, stop, { passive: true })
  observer.observe(root)
  return stop
}

export function useEditorMode(): EditorModeControl {
  const [mode, setMode] = useState<EditorMode>('edit')
  const editor = useRef<LiveEditorHandle>(null)
  const preview = useRef<HTMLElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const current = useRef<EditorMode>('edit')
  const wanted = useRef<EditorMode>('edit')
  const editPlace = useRef<Place | null>(null)
  const previewPlace = useRef<Place | null>(null)
  const cursor = useRef(0)
  const placed = useRef(true)
  const then = useRef<(() => void) | null>(null)
  const stopAligning = useRef(() => {})
  useEffect(() => () => stopAligning.current(), [])

  const change = useCallback((next: EditorMode) => {
    stopAligning.current()
    const line = bar.current ? Math.max(0, bar.current.getBoundingClientRect().bottom) : 0
    if (next === 'preview') {
      const top = editor.current?.topPlace(line) ?? null
      editPlace.current = { y: window.scrollY, at: top?.at ?? null, top: top?.top ?? 0 }
      cursor.current = editor.current?.cursor() ?? 0
      placed.current = false
    } else if (placed.current) {
      // 아직 그리는 중이면 이번에 본 자리가 없다. 앞서 기억한 자리를 그대로 둔다.
      const piece = [...(preview.current?.querySelectorAll(`[${SRC_ATTR}]`) ?? [])].find((item) => item.getBoundingClientRect().bottom > line)
      previewPlace.current = { y: window.scrollY, at: piece ? Number(piece.getAttribute(SRC_ATTR)) : null, top: piece?.getBoundingClientRect().top ?? 0 }
    }
    current.current = next
    setMode(next)
  }, [])

  const request = useCallback((next: EditorMode) => {
    wanted.current = next
    if (next === current.current) return
    const go = () => {
      if (wanted.current === next && current.current !== next) change(next)
    }
    if (next === 'preview' && editor.current) editor.current.settle(go)
    else go()
  }, [change])

  const toEdit = useCallback((run: () => void) => {
    wanted.current = 'edit'
    if (current.current === 'edit') return run()
    then.current = run
    change('edit')
  }, [change])

  useLayoutEffect(() => {
    if (mode !== 'edit') return
    const run = then.current
    then.current = null
    if (run) return run()
    const place = editPlace.current
    if (!place) return
    scrollToY(place.y)
    if (place.at === null) return
    const { at, top } = place
    // 편집기가 다시 잰 뒤에도 같은 줄이 같은 높이에 있는지 본다.
    let frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        const now = editor.current?.topOf(at) ?? null
        if (now !== null) scrollByY(now - top)
      })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [mode])

  const onDrawn = useCallback(() => {
    const root = preview.current
    if (placed.current || !root) return
    placed.current = true
    const place = previewPlace.current
    const align = () => {
      if (place) {
        scrollToY(place.y)
        const piece = place.at === null ? null : pieceAt(root, place.at)
        if (piece) scrollByY(piece.getBoundingClientRect().top - place.top)
        return
      }
      // 처음 열 때: 커서가 있던 문단이 보이지 않으면 화면 위쪽 3분의 1 자리로 옮긴다.
      scrollToY(editPlace.current?.y ?? 0)
      const piece = pieceAt(root, cursor.current)
      if (!piece) return
      const box = piece.getBoundingClientRect()
      const line = bar.current ? Math.max(0, bar.current.getBoundingClientRect().bottom) : 0
      if (box.top < line || box.bottom > window.innerHeight) scrollByY(box.top - Math.max(line, window.innerHeight / 3))
    }
    align()
    stopAligning.current = keepAligned(root, align)
  }, [])

  return useMemo(() => ({ mode, request, toEdit, onDrawn, editor, preview, bar }), [mode, request, toEdit, onDrawn])
}

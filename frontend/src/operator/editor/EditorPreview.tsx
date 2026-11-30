// 운영자 마크다운 편집기의 미리보기(MEG-225 Phase 4). 학습자 렌더러(NoteBody)를 그대로 쓰고 용어 링크는 그리지 않는다.
// 계획 v0.3 Complexity note에 따라 MarkdownEditor.tsx에서 나눈 파일이다. 기준 폭 훅은 컴포넌트 파일 규칙(oxlint only-export-components) 때문에 useMatches.ts에 둔다.
import { Component, memo, useCallback, useDeferredValue, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { NoteReadResponse } from '../../api/types.ts'
import { NoteBody } from '../../notes/NoteBody.tsx'

// 화면 문구. 확정 문구(2026-11-27 김준성 디자인 결정 5).
const PREVIEW_MESSAGES = {
  previewFailed: '미리보기를 보여 주지 못했어요. 입력과 저장은 그대로 할 수 있어요.',
}

// 1만 자를 넘으면 본문 해석만 수백 ms라 입력이 막힌다. 입력을 멈춘 뒤에만 갱신한다
// (2026-11-30 사용자 결정 A안: 긴 본문 반영 목표 1초 → 2초, 측정 근거는 MEG-225 기록).
const LARGE_BODY = 10_000
const LARGE_DELAY_MS = 300
const NO_SPANS: NoteReadResponse['glossary_spans'] = []
const noop = () => {}
const PreviewBody = memo(NoteBody)

// 1만 자 이하는 바로(뒤로 미뤄) 갱신하고, 넘으면 입력을 멈춘 뒤 갱신한다.
function usePreviewBody(body: string): string {
  const [late, setLate] = useState(body)
  useEffect(() => {
    if (body.length <= LARGE_BODY) return
    const timer = window.setTimeout(() => setLate(body), LARGE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [body])
  return useDeferredValue(body.length <= LARGE_BODY ? body : late)
}

// 미리보기가 실패해도 입력과 저장은 계속된다(spec NFR 신뢰성). 원문이 바뀌면 다시 그려 본다.
// 계획의 componentDidUpdate+setState 대신 getDerivedStateFromProps로 같은 동작을 한다(oxlint no-did-update-set-state).
type BoundaryProps = { resetKey: string; children: ReactNode }
type BoundaryState = { failed: boolean; key: string }

class PreviewBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false, key: this.props.resetKey }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    return props.resetKey === state.key ? null : { failed: false, key: props.resetKey }
  }

  render() {
    return this.state.failed ? <p role="status">{PREVIEW_MESSAGES.previewFailed}</p> : this.props.children
  }
}

export function Preview({ body, mode, images }: { body: string; mode: 'note' | 'compact'; images: NoteReadResponse['images'] }) {
  const shown = usePreviewBody(body)
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set())
  const onImageError = useCallback((token: string) => {
    setBroken((prev) => (prev.has(token) ? prev : new Set(prev).add(token)))
  }, [])
  return (
    <PreviewBoundary resetKey={shown}>
      <PreviewBody body={shown} spans={NO_SPANS} images={images} brokenImages={broken} onTerm={noop} onImageError={onImageError} compact={mode === 'compact'} />
    </PreviewBoundary>
  )
}

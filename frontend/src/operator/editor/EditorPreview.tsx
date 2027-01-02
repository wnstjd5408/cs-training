// 운영자 편집기의 미리보기(MEG-225 Phase 4, MEG-316, MEG-432). 학습자 렌더러(NoteBody)를 그대로 쓰고 용어 링크는 그리지 않는다.
import { Component, memo, useCallback, useState } from 'react'
import type { ReactNode } from 'react'
import type { NoteReadResponse } from '../../api/types.ts'
import { NoteBody } from '../../notes/NoteBody.tsx'

// 화면 문구
const PREVIEW_MESSAGES = {
  previewFailed: '미리보기를 보여 주지 못했어요. 입력과 저장은 그대로 할 수 있어요.',
}

const NO_SPANS: NoteReadResponse['glossary_spans'] = []
const noop = () => {}
const PreviewBody = memo(NoteBody)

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
  // 깨진 그림 표시는 이미지 주소 묶음이 바뀌면(서명 URL 갱신) 다시 시도하도록 비운다.
  const [broken, setBroken] = useState<{ images: NoteReadResponse['images']; tokens: ReadonlySet<string> }>(() => ({ images, tokens: new Set() }))
  if (broken.images !== images) setBroken({ images, tokens: new Set() })
  const onImageError = useCallback((token: string) => {
    setBroken((prev) => (prev.tokens.has(token) ? prev : { images: prev.images, tokens: new Set(prev.tokens).add(token) }))
  }, [])
  return (
    <PreviewBoundary resetKey={body}>
      <PreviewBody body={body} spans={NO_SPANS} images={images} brokenImages={broken.tokens} onTerm={noop} onImageError={onImageError} compact={mode === 'compact'} />
    </PreviewBoundary>
  )
}

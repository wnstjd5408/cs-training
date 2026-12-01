// 운영자 마크다운 편집기(MEG-316, ADR-225-3). 한 칸에서 서식이 보이게 쓰고, 원문은 그대로 저장한다.
// 편집기 본체(CodeMirror 6)는 운영자 화면에서만 늦게 불러온다. 학습자 화면과 같은 모양은 「학습자 화면으로 보기」 패널로 본다.
import { Component, Suspense, lazy, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { NoteReadResponse } from '../../api/types.ts'
import { cx } from '../../components/cx.ts'
import { Preview } from './EditorPreview.tsx'
import type { LiveEditorHandle } from './LiveEditor.tsx'
import { COMMANDS } from './textCommands.ts'
import type { CommandId } from './textCommands.ts'
import styles from './MarkdownEditor.module.css'

// 화면 문구. 캔버스 Version 148 승인본(2026-12-01). 바꿀 때는 이 한 곳만 고친다.
// 컴포넌트 파일이라 내보내지 않는다(oxlint only-export-components).
const EDITOR_MESSAGES = {
  toolbar: '서식',
  tooLong: (max: number) => `최대 ${max.toLocaleString('ko-KR')}자를 넘어서 이 서식을 넣지 못했어요.`,
  learnerView: '학습자 화면으로 보기',
  learnerTitle: '학습자 화면',
  learnerNote: '학습자 노트 화면과 같은 모양이에요. 용어 링크는 저장한 뒤에 보여요.',
  learnerCompact: '학습자 용어 시트와 같은 간결한 모양이에요.',
  hintWide: '줄 처음에 ## · - · 1. · [] · > 를 치면 바로 서식이 돼요. Tab은 들여쓰기예요. Esc를 누른 뒤 Tab을 누르면 편집기에서 나가요.',
  hintNarrow: '줄 처음에 ## · - · [] 를 치면 바로 서식이 돼요. 서식 버튼은 옆으로 넘겨 더 볼 수 있어요.',
  loading: '편집기를 불러오고 있어요.',
  loadFailed: '편집기를 불러오지 못했어요. 저장된 본문은 그대로예요.',
  loadFailedHelp: '다시 시도해도 안 되면 페이지를 새로고침해 주세요.',
  retry: '다시 시도',
}

const NO_IMAGES: NoteReadResponse['images'] = {}

// 편집기 덩어리. 불러오기에 실패한 lazy는 실패를 기억하므로, 다시 시도할 때는 새 lazy를 만들어 뒤에 붙인다(렌더 밖, 버튼 처리에서).
const loadEditor = () => import('./LiveEditor.tsx')
const EDITORS = [lazy(loadEditor)]

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
// 버튼 안내에 쓰는 단축키(명령 → 키)
const SHORTCUT_OF: Partial<Record<CommandId, string>> = { bold: 'B', italic: 'I', code: 'E', link: 'K' }

export type MarkdownEditorProps = {
  label: string
  value: string
  onChange: (value: string) => void
  maxLength: number
  // 학습자 화면 패널 모양. note는 학습자 노트 화면, compact는 학습자 용어 시트와 같다.
  previewMode: 'note' | 'compact'
  images?: NoteReadResponse['images']
  required?: boolean
  readOnly?: boolean
  hint?: string
  error?: string
  className?: string
}

// 편집기 덩어리를 불러오지 못하면(배포 직후 옛 덩어리 주소 등) 안내와 다시 시도를 보인다.
type LoadBoundaryProps = { onRetry: () => void; children: ReactNode }
class LoadBoundary extends Component<LoadBoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div role="alert" className={styles.loadFailed}>
        <p className={styles.loadFailedTitle}>{EDITOR_MESSAGES.loadFailed}</p>
        <p>{EDITOR_MESSAGES.loadFailedHelp}</p>
        <button
          type="button"
          className={styles.retry}
          onClick={() => {
            this.setState({ failed: false })
            this.props.onRetry()
          }}
        >
          {EDITOR_MESSAGES.retry}
        </button>
      </div>
    )
  }
}

function Loading() {
  return (
    <div className={styles.loading} aria-busy="true">
      <p role="status" className={styles.loadingText}>
        {EDITOR_MESSAGES.loading}
      </p>
      <div className={styles.skeleton} style={{ width: '60%' }} aria-hidden="true" />
      <div className={styles.skeleton} style={{ width: '90%' }} aria-hidden="true" />
      <div className={styles.skeleton} style={{ width: '75%' }} aria-hidden="true" />
    </div>
  )
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const { label, value, onChange, maxLength, previewMode, images = NO_IMAGES, required, readOnly, hint, error, className } = props
  const id = useId()
  const labelId = `${id}-label`
  const hintId = `${id}-hint`
  const callerHintId = `${id}-caller-hint`
  const errorId = `${id}-error`
  const noticeId = `${id}-notice`
  const panelId = `${id}-panel`
  const [notice, setNotice] = useState('')
  const [panelOpen, setPanelOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const editor = useRef<LiveEditorHandle>(null)
  const LiveEditor = EDITORS[attempt]
  const describedBy = [hintId, hint ? callerHintId : null, error ? errorId : null, notice ? noticeId : null].filter(Boolean).join(' ')

  const toggle = (where: 'wide' | 'narrow') => (
    <button
      type="button"
      className={cx(styles.toggle, where === 'wide' ? styles.onlyWide : styles.onlyNarrow)}
      aria-expanded={panelOpen}
      aria-controls={panelId}
      onClick={() => setPanelOpen((open) => !open)}
    >
      {EDITOR_MESSAGES.learnerView}
    </button>
  )

  return (
    <div className={cx(styles.root, previewMode === 'compact' && styles.compact, className)}>
      {/* 편집 칸은 contenteditable이라 label for를 쓸 수 없다. 이름은 aria-labelledby로 잇고, 누르면 편집 칸으로 간다. */}
      <span id={labelId} className={styles.label} onClick={() => editor.current?.focus()}>
        {label}
      </span>
      <div className={styles.bar}>
        <div role="group" aria-label={EDITOR_MESSAGES.toolbar} className={styles.toolbar}>
          {COMMANDS.map((command) => (
            <button
              key={command.id}
              type="button"
              className={styles.tool}
              aria-disabled={readOnly ? 'true' : undefined}
              title={SHORTCUT_OF[command.id] ? `${command.label} (${IS_MAC ? 'Cmd' : 'Ctrl'}+${SHORTCUT_OF[command.id]})` : undefined}
              aria-keyshortcuts={SHORTCUT_OF[command.id] ? `${IS_MAC ? 'Meta' : 'Control'}+${SHORTCUT_OF[command.id]}` : undefined}
              // 버튼을 눌러도 편집 칸의 선택이 풀리지 않게 포커스 이동을 막는다.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (!readOnly) editor.current?.run(command.id)
              }}
            >
              {command.label}
            </button>
          ))}
        </div>
        {toggle('wide')}
      </div>
      <div className={cx(styles.panes, panelOpen && styles.open)}>
        <div className={styles.pane}>
          <LoadBoundary
            onRetry={() => {
              EDITORS.push(lazy(loadEditor))
              setAttempt(EDITORS.length - 1)
            }}
          >
            <Suspense fallback={<Loading />}>
              <LiveEditor
                handle={editor}
                value={value}
                onChange={onChange}
                maxLength={maxLength}
                onTooLong={() => {
                  // 같은 안내를 다시 읽게 비운 뒤 다음 화면에서 다시 넣는다.
                  setNotice('')
                  window.requestAnimationFrame(() => setNotice(EDITOR_MESSAGES.tooLong(maxLength)))
                }}
                onEdit={() => setNotice('')}
                readOnly={readOnly}
                labelledBy={labelId}
                describedBy={describedBy}
                invalid={Boolean(error)}
                required={required}
              />
            </Suspense>
          </LoadBoundary>
          {/* 안내 칸은 늘 두고 글자만 바꾼다(처음부터 있던 상태 영역이어야 화면 낭독기가 읽는다). */}
          <p id={noticeId} role="status" className={notice ? styles.notice : styles.srOnly}>
            {notice}
          </p>
          <p id={hintId} className={styles.hint}>
            <span className={styles.onlyWide}>{EDITOR_MESSAGES.hintWide}</span>
            <span className={styles.onlyNarrow}>{EDITOR_MESSAGES.hintNarrow}</span>
          </p>
          {hint ? (
            <p id={callerHintId} className={styles.hint}>
              {hint}
            </p>
          ) : null}
          {error ? (
            <p id={errorId} role="alert" className={styles.error}>
              오류: {error}
            </p>
          ) : null}
        </div>
        {toggle('narrow')}
        <section id={panelId} aria-labelledby={`${panelId}-title`} className={styles.panel} hidden={!panelOpen}>
          <h3 id={`${panelId}-title`} className={styles.panelTitle}>
            {EDITOR_MESSAGES.learnerTitle}
          </h3>
          <p className={styles.panelNote}>{previewMode === 'compact' ? EDITOR_MESSAGES.learnerCompact : EDITOR_MESSAGES.learnerNote}</p>
          {/* 닫혀 있을 때는 본문을 해석하지 않는다(키마다 다시 그리지 않게). */}
          {panelOpen ? <Preview body={value} mode={previewMode} images={images} /> : null}
        </section>
      </div>
    </div>
  )
}

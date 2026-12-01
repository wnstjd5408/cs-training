// 운영자 마크다운 편집기(MEG-316, ADR-225-3). 한 칸에서 서식이 보이게 쓰고, 원문은 그대로 저장한다.
// 편집기 본체(CodeMirror 6)는 운영자 화면에서만 늦게 불러온다. 학습자 화면과 같은 모양은 「학습자 화면으로 보기」 패널로 본다.
import { Component, Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { NoteReadResponse } from '../../api/types.ts'
import { cx } from '../../components/cx.ts'
import { useWideLayout } from '../../components/useWideLayout.ts'
import { codeLanguage } from '../../notes/codeLanguage.ts'
import { Preview } from './EditorPreview.tsx'
import type { LiveEditorHandle, LivePicker, PickerKey } from './LiveEditor.tsx'
import { CODE_LANGUAGES, COMMANDS, fenceAround, isMermaidFence, runCommand } from './textCommands.ts'
import type { CommandId, TextState } from './textCommands.ts'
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
  // 코드 블록 언어 목록(MEG-315). 캔버스 Version 153의 문구다.
  languageList: '코드 블록 언어',
  languageListChange: '이 코드 블록의 언어',
  languageNow: '지금 언어',
  languageNowOther: '지금 언어(목록 밖)',
  languageHintKeys: '위·아래로 고르고 Enter로 넣어요. Esc를 누르면 아무것도 넣지 않고 닫혀요.',
  languageHintKeysChange: '위·아래로 고르고 Enter로 바꿔요. Esc를 누르면 바꾸지 않고 닫혀요.',
  languageHintTouch: '항목을 누르면 넣어요. 「코드 블록」을 다시 누르거나 목록 밖을 누르면 아무것도 넣지 않고 닫혀요.',
  languageHintTouchSlash: '항목을 누르면 넣어요. 목록 밖을 누르면 아무것도 넣지 않고 닫혀요.',
  languageHintTouchChange: '항목을 누르면 이 블록의 언어가 바뀌어요. 「코드 블록」을 다시 누르거나 목록 밖을 누르면 바꾸지 않고 닫혀요.',
  languageStatus: (label: string, index: number, total: number) => `코드 블록 언어, ${label}, ${total}개 중 ${index + 1}번째`,
  languageInserted: (label: string | null) => (label ? `${label} 코드 블록을 넣었어요` : '코드 블록을 넣었어요'),
  languageChanged: (label: string) => `코드 블록 언어를 바꿨어요: ${label}`,
}

// 코드 블록 언어 목록의 항목. other는 목록 밖 언어(예: go)인 지금 언어다. 고르면 바꾸지 않고 닫는다.
type LanguageOption = { id: string; label: string; other?: true }

// 언어 목록(MEG-315 기술 검토 8절). button은 「코드 블록」 버튼으로 연 것(포커스가 목록으로 간다),
// slash는 / 메뉴에서 「코드 블록」을 고른 것(포커스가 편집 칸에 남는다). change는 커서가 있는 코드 블록의 언어를 바꾸는 경우(D6)다.
type LanguagePicker = {
  origin: 'button' | 'slash'
  change: boolean
  options: ReadonlyArray<LanguageOption>
  current: number | null
  active: number
  top: number
  left: number | null
  at: number
}

// 언어 목록 상자의 폭(MarkdownEditor.module.css의 .langPop과 같다)
const PICKER_WIDTH = 300

const CHECK_ICON = (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12l5 5 9-10" />
  </svg>
)

// 커서 위치에 맞는 언어 목록. 커서가 mermaid가 아닌 코드 블록 안이면 그 블록의 언어를 바꾸는 목록이다.
function pickerFor(state: TextState | null): Pick<LanguagePicker, 'change' | 'options' | 'current' | 'active'> {
  const fence = state && state.start === state.end ? fenceAround(state.value, state.start) : null
  if (!fence || isMermaidFence(fence)) return { change: false, options: CODE_LANGUAGES, current: null, active: 0 }
  const known = fence.language === '' ? '' : codeLanguage(fence.language)
  if (known === null) {
    return { change: true, options: [{ id: fence.language, label: fence.language, other: true }, ...CODE_LANGUAGES], current: 0, active: 0 }
  }
  const index = Math.max(0, CODE_LANGUAGES.findIndex((option) => option.id === known))
  return { change: true, options: CODE_LANGUAGES, current: index, active: index }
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
  const wide = useWideLayout()
  const paneRef = useRef<HTMLDivElement>(null)

  // 코드 블록 언어 목록(MEG-315)
  const [picker, setPicker] = useState<LanguagePicker | null>(null)
  const pickerId = `${id}-lang`
  const codeButton = useRef<HTMLButtonElement>(null)
  const pickerList = useRef<HTMLUListElement>(null)
  // 언어를 넣거나 바꾼 뒤 보조 기술에 알리는 문구
  const [announce, setAnnounce] = useState('')
  const slashPicker = picker?.origin === 'slash' ? picker : null
  const buttonPickerOpen = picker?.origin === 'button'
  const optionId = (index: number) => `${pickerId}-option-${index}`
  const slashActive = slashPicker?.active
  const livePicker = useMemo<LivePicker | null>(
    () => (slashActive === undefined ? null : { listId: `${pickerId}-list`, activeId: `${pickerId}-option-${slashActive}`, hintId: `${pickerId}-hint` }),
    [slashActive, pickerId],
  )

  // 버튼으로 연 목록은 포커스를 목록으로 옮긴다(aria-activedescendant로 고른 항목을 알린다).
  useEffect(() => {
    if (buttonPickerOpen) pickerList.current?.focus()
  }, [buttonPickerOpen])

  // 고른 항목이 보이게 목록을 넘긴다.
  const pickerActive = picker?.active
  useEffect(() => {
    if (pickerActive === undefined) return
    document.getElementById(`${pickerId}-option-${pickerActive}`)?.scrollIntoView({ block: 'nearest' })
  }, [pickerActive, pickerId])

  // / 메뉴에서 「코드 블록」을 고르면(`/`부터 커서까지는 편집기가 지웠다) 같은 자리에 언어 목록을 보인다(D8). 포커스는 편집 칸에 남는다.
  function openSlashPicker(at: number, coords: { left: number; bottom: number }) {
    setAnnounce('')
    const pane = paneRef.current
    const rect = pane?.getBoundingClientRect()
    const room = pane?.clientWidth ?? 0
    const left = coords.left - (rect?.left ?? 0)
    // 목록(300px)이 편집 칸 오른쪽 끝을 넘지 않게 왼쪽 위치를 줄인다. 칸이 목록보다 좁으면 폭 전체를 쓴다.
    const clamped = wide && room >= PICKER_WIDTH ? Math.max(0, Math.min(left, room - PICKER_WIDTH)) : null
    setPicker({ origin: 'slash', ...pickerFor(editor.current?.read() ?? null), top: coords.bottom - (rect?.top ?? 0) + 4, left: clamped, at })
  }

  // 「코드 블록」 버튼: 언어 목록을 열고 닫는다. 읽기 전용이면 열지 않는다.
  function toggleCodePicker() {
    if (readOnly) return
    // 버튼으로 연 목록을 버튼으로 다시 누르면 닫고 포커스를 버튼에 둔다(포커스를 가진 목록이 사라지므로).
    if (picker?.origin === 'button') {
      closePicker(true)
      return
    }
    const button = codeButton.current
    if (!button) return
    setAnnounce('')
    // 목록(300px)이 버튼 줄 오른쪽 끝을 넘지 않게 왼쪽 위치를 줄인다. 버튼 줄이 목록보다 좁으면 폭 전체를 쓴다.
    const room = (button.offsetParent as HTMLElement | null)?.clientWidth ?? 0
    const left = wide && room >= PICKER_WIDTH ? Math.min(button.offsetLeft, room - PICKER_WIDTH) : null
    setPicker({ origin: 'button', ...pickerFor(editor.current?.read() ?? null), top: button.offsetTop + button.offsetHeight + 4, left, at: 0 })
  }

  // 목록을 닫는다. 버튼으로 연 목록을 Esc로 닫으면 포커스를 버튼으로 돌린다.
  function closePicker(focusButton = false) {
    const origin = picker?.origin
    setPicker(null)
    if (focusButton && origin === 'button') codeButton.current?.focus()
  }

  // 언어를 고른다. 지금 언어(또는 목록 밖의 지금 언어)를 고르면 바꾸지 않고 닫는다.
  function chooseLanguage(index: number) {
    if (!picker) return
    const option = picker.options[index]
    const { change, current } = picker
    setPicker(null)
    const handle = editor.current
    const before = handle?.read()
    if (!handle || !before || option.other || (change && index === current)) {
      handle?.focus()
      return
    }
    handle.apply(runCommand('codeBlock', before, { language: option.id }))
    if (handle.read()?.value !== before.value) {
      setAnnounce(change ? EDITOR_MESSAGES.languageChanged(option.label) : EDITOR_MESSAGES.languageInserted(option.id ? option.label : null))
    }
  }

  // 위·아래 방향키로 옮긴 항목. 처리하지 않는 키는 null이다.
  function movePicker(key: string): number | null {
    if (!picker) return null
    const total = picker.options.length
    if (key === 'ArrowDown') return (picker.active + 1) % total
    if (key === 'ArrowUp') return (picker.active - 1 + total) % total
    return null
  }

  // / 메뉴로 연 목록의 키(편집 칸이 포커스를 가지고 키를 넘긴다)
  function handleSlashPickerKey(key: PickerKey) {
    if (!slashPicker) return
    const moved = movePicker(key)
    if (moved !== null) setPicker({ ...slashPicker, active: moved })
    else if (key === 'Enter') chooseLanguage(slashPicker.active)
    else if (key === 'Escape') setPicker(null)
  }

  // 버튼으로 연 목록의 키보드(목록이 포커스를 가진다)
  function handlePickerKey(event: KeyboardEvent<HTMLUListElement>) {
    if (!picker) return
    const moved = movePicker(event.key) ?? (event.key === 'Home' ? 0 : event.key === 'End' ? picker.options.length - 1 : null)
    if (moved !== null) {
      event.preventDefault()
      setPicker({ ...picker, active: moved })
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      chooseLanguage(picker.active)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      closePicker(true)
    }
  }

  // 언어 목록 상자(캔버스 Version 153: F5-1b-code-lang-*). 버튼으로 열면 버튼 아래, / 메뉴에서 열면 그 줄 아래에 놓는다.
  function renderPicker(open: LanguagePicker) {
    const touch = !wide
    const hint = open.change
      ? (touch ? EDITOR_MESSAGES.languageHintTouchChange : EDITOR_MESSAGES.languageHintKeysChange)
      : touch
        ? (open.origin === 'slash' ? EDITOR_MESSAGES.languageHintTouchSlash : EDITOR_MESSAGES.languageHintTouch)
        : EDITOR_MESSAGES.languageHintKeys
    const inButton = open.origin === 'button'
    return (
      <div
        className={styles.langPop}
        style={open.left === null ? { top: open.top, left: 0, right: 0, width: 'auto' } : { top: open.top, left: open.left }}
        // / 메뉴로 연 목록은 포커스가 편집 칸에 있다. 목록 안(제목·안내·스크롤 막대)을 눌러도 편집 칸 포커스가 빠져 닫히지 않게 한다.
        onMouseDown={inButton ? undefined : (event) => event.preventDefault()}
      >
        <p id={`${pickerId}-label`} className={styles.langLabel}>
          {open.change ? EDITOR_MESSAGES.languageListChange : EDITOR_MESSAGES.languageList}
        </p>
        <ul
          ref={pickerList}
          id={`${pickerId}-list`}
          role="listbox"
          aria-labelledby={`${pickerId}-label`}
          aria-describedby={`${pickerId}-hint`}
          tabIndex={inButton ? 0 : undefined}
          aria-activedescendant={inButton ? optionId(open.active) : undefined}
          className={styles.langList}
          onKeyDown={inButton ? handlePickerKey : undefined}
          // 목록 밖으로 포커스가 나가면 닫는다(목록 밖을 누르거나 Tab으로 나간 경우).
          onBlur={
            inButton
              ? (event) => {
                  if (!event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) setPicker(null)
                }
              : undefined
          }
        >
          {open.options.map((option, index) => (
            <li
              key={`${index}-${option.id}`}
              id={optionId(index)}
              role="option"
              aria-selected={index === open.active}
              className={styles.langOption}
              // 누를 때 포커스가 목록(버튼으로 연 경우)이나 편집 칸(/ 메뉴로 연 경우)에서 빠지지 않게 한다.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => chooseLanguage(index)}
            >
              <span>{option.label}</span>
              {index === open.current ? (
                <span className={styles.langNow}>
                  {CHECK_ICON}
                  {option.other ? EDITOR_MESSAGES.languageNowOther : EDITOR_MESSAGES.languageNow}
                </span>
              ) : (
                <span className={styles.langKey} aria-hidden="true">
                  {'```' + option.id}
                </span>
              )}
            </li>
          ))}
        </ul>
        <p id={`${pickerId}-hint`} className={styles.langHint}>
          {hint}
        </p>
      </div>
    )
  }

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
        <div className={styles.toolbarWrap}>
          <div role="group" aria-label={EDITOR_MESSAGES.toolbar} className={styles.toolbar}>
            {COMMANDS.map((command) => {
              const isCode = command.id === 'codeBlock'
              return (
                <button
                  key={command.id}
                  ref={isCode ? codeButton : undefined}
                  type="button"
                  className={styles.tool}
                  aria-disabled={readOnly ? 'true' : undefined}
                  title={SHORTCUT_OF[command.id] ? `${command.label} (${IS_MAC ? 'Cmd' : 'Ctrl'}+${SHORTCUT_OF[command.id]})` : undefined}
                  aria-keyshortcuts={SHORTCUT_OF[command.id] ? `${IS_MAC ? 'Meta' : 'Control'}+${SHORTCUT_OF[command.id]}` : undefined}
                  // 「코드 블록」은 언어 목록을 연다(MEG-315).
                  aria-haspopup={isCode ? 'listbox' : undefined}
                  aria-expanded={isCode ? buttonPickerOpen : undefined}
                  aria-controls={isCode && buttonPickerOpen ? `${pickerId}-list` : undefined}
                  // 버튼을 눌러도 편집 칸의 선택이 풀리지 않게 포커스 이동을 막는다.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (isCode) toggleCodePicker()
                    else if (!readOnly) editor.current?.run(command.id)
                  }}
                >
                  {command.label}
                </button>
              )
            })}
          </div>
          {buttonPickerOpen && picker ? renderPicker(picker) : null}
        </div>
        {toggle('wide')}
      </div>
      <div className={cx(styles.panes, panelOpen && styles.open)}>
        <div ref={paneRef} className={styles.pane}>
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
                onEdit={() => {
                  setNotice('')
                  setAnnounce('')
                }}
                onSlashCodeBlock={openSlashPicker}
                picker={livePicker}
                onPickerKey={handleSlashPickerKey}
                // / 메뉴에서 이어진 언어 목록은 커서가 연 자리에서 움직이거나 편집 칸에서 포커스가 빠지면 닫는다.
                onCaret={(head, empty) => {
                  if (slashPicker && (head !== slashPicker.at || !empty)) setPicker(null)
                }}
                onBlur={() => {
                  if (slashPicker) setPicker(null)
                }}
                readOnly={readOnly}
                labelledBy={labelId}
                describedBy={describedBy}
                invalid={Boolean(error)}
                required={required}
              />
            </Suspense>
          </LoadBoundary>
          {slashPicker ? renderPicker(slashPicker) : null}
          <p className={styles.srOnly} aria-live="polite">
            {slashPicker
              ? EDITOR_MESSAGES.languageStatus(slashPicker.options[slashPicker.active].label, slashPicker.active, slashPicker.options.length)
              : announce}
          </p>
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

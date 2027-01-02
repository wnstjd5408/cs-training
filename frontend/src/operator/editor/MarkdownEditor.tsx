// 운영자 마크다운 편집기(MEG-316, ADR-225-3). 한 칸에서 서식이 보이게 쓰고, 원문은 그대로 저장한다.
// 편집기 본체(CodeMirror 6)는 운영자 화면에서만 늦게 불러온다. 학습자 화면과 같은 모양은 「미리보기」로 전환해서 본다(MEG-432). 편집기는 전환해도 없애지 않고 숨긴다.
import { Component, Suspense, lazy, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { NoteReadResponse } from '../../api/types.ts'
import { cx } from '../../components/cx.ts'
import { useWideLayout } from '../../components/useWideLayout.ts'
import { codeLanguage } from '../../notes/codeLanguage.ts'
import { Preview } from './EditorPreview.tsx'
import type { LivePicker, PickerKey } from './LiveEditor.tsx'
import { CODE_LANGUAGES, fenceAround, isMermaidFence, runCommand } from './textCommands.ts'
import type { TextState } from './textCommands.ts'
import type { EditorModeControl } from './useEditorMode.ts'
import { ViewSwitch } from './ViewSwitch.tsx'
import styles from './MarkdownEditor.module.css'

// 화면 문구. 캔버스 Version 148 승인본(2026-12-01). 바꿀 때는 이 한 곳만 고친다.
// 컴포넌트 파일이라 내보내지 않는다(oxlint only-export-components).
const EDITOR_MESSAGES = {
  tooLong: (max: number) => `최대 ${max.toLocaleString('ko-KR')}자를 넘어서 이 서식을 넣지 못했어요.`,
  // 미리보기(MEG-432, 캔버스 F5-1b-v4-preview-*)
  previewTitle: '미리보기',
  previewNote: '저장하지 않은 내용까지 보여요. 사전 용어 링크는 나오지 않아서 학습자 화면과 조금 달라요.',
  previewDrawing: '미리보기를 그리고 있어요.',
  // 서식 버튼 줄은 없앴다(MEG-322, 2026-12-02 캔버스 Version 174 승인). 서식은 기호·/ 메뉴·단축키·고른 글자 서식 메뉴로 넣는다.
  hintWide: '줄 처음에 ## · - · 1. · [] · > 를 치거나 「/」를 눌러 서식을 골라요. 글자를 고르면 서식 메뉴가 떠요. 표는 칸을 눌러 바로 고쳐요. Tab은 들여쓰기예요. Esc를 누르면 표에서 나가고, 한 번 더 누른 뒤 Tab을 누르면 편집기에서 나가요.',
  hintNarrow: '줄 처음에 ## · - · [] 를 치거나 「/」를 눌러 서식을 골라요. 글자를 고르면 서식 메뉴가 떠요. 표는 칸을 눌러 바로 고쳐요.',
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
  languageHintTouch: '항목을 누르면 넣어요. 칩을 다시 누르거나 목록 밖을 누르면 아무것도 넣지 않고 닫혀요.',
  languageHintTouchSlash: '항목을 누르면 넣어요. 목록 밖을 누르면 아무것도 넣지 않고 닫혀요.',
  languageHintTouchChange: '항목을 누르면 이 블록의 언어가 바뀌어요. 칩을 다시 누르거나 목록 밖을 누르면 바꾸지 않고 닫혀요.',
  languageStatus: (label: string, index: number, total: number) => `코드 블록 언어, ${label}, ${total}개 중 ${index + 1}번째`,
  languageInserted: (label: string | null) => (label ? `${label} 코드 블록을 넣었어요` : '코드 블록을 넣었어요'),
  languageChanged: (label: string) => `코드 블록 언어를 바꿨어요: ${label}`,
}

// 코드 블록 언어 목록의 항목. other는 목록 밖 언어(예: go)인 지금 언어다. 고르면 바꾸지 않고 닫는다.
type LanguageOption = { id: string; label: string; other?: true }

// 언어 목록(MEG-315 기술 검토 8절). chip은 코드 블록의 언어 칩으로 연 것(포커스가 목록으로 간다, MEG-322),
// slash는 / 메뉴에서 「코드 블록」을 고른 것(포커스가 편집 칸에 남는다). change는 커서가 있는 코드 블록의 언어를 바꾸는 경우(D6)다.
type LanguagePicker = {
  origin: 'chip' | 'slash'
  change: boolean
  options: ReadonlyArray<LanguageOption>
  current: number | null
  active: number
  top: number
  left: number | null
  at: number
  // 칩으로 연 목록의 코드 블록(여는 줄 시작 위치). 같은 칩을 다시 누르면 닫고, 다른 칩이면 그 블록으로 바꿔 연다.
  fence?: number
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


export type MarkdownEditorProps = {
  label: string
  value: string
  onChange: (value: string) => void
  maxLength: number
  // 편집 / 미리보기 전환(useEditorMode). 사전 설명은 이름 줄에 전환 버튼을 두고, 노트는 폼이 저장 막대에 둔다.
  control: EditorModeControl
  // 미리보기에서 본문 위에 보일 것(노트의 제목과 작성일)
  previewHead?: ReactNode
  // 미리보기 모양. note는 학습자 노트 화면, compact는 학습자 용어 시트와 같다.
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
  const { label, value, onChange, maxLength, control, previewHead, previewMode, images = NO_IMAGES, required, readOnly, hint, error, className } = props
  const id = useId()
  const labelId = `${id}-label`
  const hintId = `${id}-hint`
  const callerHintId = `${id}-caller-hint`
  const errorId = `${id}-error`
  const noticeId = `${id}-notice`
  const [notice, setNotice] = useState('')
  const [attempt, setAttempt] = useState(0)
  const { mode, editor, preview, onDrawn } = control
  const previewing = mode === 'preview'
  // 긴 본문은 해석만 수백 ms다. 전환부터 보이고 본문은 뒤이어 그린다. 다 그리기 전에는 이전 내용 대신 「그리고 있어요」를 보인다(R5).
  const target = previewing ? value : null
  const drawnBody = useDeferredValue(target)
  const drawn = previewing && drawnBody === value
  useLayoutEffect(() => {
    if (drawn) onDrawn()
  }, [drawn, onDrawn])
  const LiveEditor = EDITORS[attempt]
  const wide = useWideLayout()
  const paneRef = useRef<HTMLDivElement>(null)

  // 코드 블록 언어 목록(MEG-315)
  const [picker, setPicker] = useState<LanguagePicker | null>(null)
  const pickerId = `${id}-lang`
  const pickerList = useRef<HTMLUListElement>(null)
  // 언어를 넣거나 바꾼 뒤 보조 기술에 알리는 문구
  const [announce, setAnnounce] = useState('')
  const slashPicker = picker?.origin === 'slash' ? picker : null
  const chipPickerOpen = picker?.origin === 'chip'
  const optionId = (index: number) => `${pickerId}-option-${index}`
  const slashActive = slashPicker?.active
  const livePicker = useMemo<LivePicker | null>(
    () => (slashActive === undefined ? null : { listId: `${pickerId}-list`, activeId: `${pickerId}-option-${slashActive}`, hintId: `${pickerId}-hint` }),
    [slashActive, pickerId],
  )

  // 같은 안내를 다시 읽게 비운 뒤 다음 화면에서 다시 넣는다.
  const showNotice = (text: string) => {
    setNotice('')
    window.requestAnimationFrame(() => setNotice(text))
  }

  // 칩으로 연 목록은 포커스를 목록으로 옮긴다(aria-activedescendant로 고른 항목을 알린다).
  useEffect(() => {
    if (chipPickerOpen) pickerList.current?.focus()
  }, [chipPickerOpen])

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

  // 코드 블록 언어 칩: 그 블록의 언어 목록을 칩 아래에 연다(MEG-322, 캔버스 F5-1b-v3-lang-*). 커서는 편집기가 그 블록 안으로 옮겨 둔다.
  // 같은 칩을 다시 누르면 닫는다.
  function openChipPicker(rect: DOMRect, fence: number) {
    if (readOnly) return
    if (picker?.origin === 'chip' && picker.fence === fence) {
      closePicker(true)
      return
    }
    const pane = paneRef.current
    const box = pane?.getBoundingClientRect()
    const room = pane?.clientWidth ?? 0
    setAnnounce('')
    // 목록(300px)의 오른쪽을 칩 오른쪽에 맞추고, 편집 칸 왼쪽을 넘지 않게 한다. 칸이 목록보다 좁으면 폭 전체를 쓴다.
    const left = wide && room >= PICKER_WIDTH ? Math.max(0, Math.min(rect.right - (box?.left ?? 0) - PICKER_WIDTH, room - PICKER_WIDTH)) : null
    setPicker({ origin: 'chip', ...pickerFor(editor.current?.read() ?? null), top: rect.bottom - (box?.top ?? 0) + 4, left, at: 0, fence })
  }

  // 목록을 닫는다. 칩으로 연 목록을 닫으면 포커스를 편집 칸으로 돌린다.
  function closePicker(focusEditor = false) {
    const origin = picker?.origin
    setPicker(null)
    if (focusEditor && origin === 'chip') editor.current?.focus()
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
    const inButton = open.origin === 'chip'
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

  const compact = previewMode === 'compact'
  const describedBy = [hintId, hint ? callerHintId : null, error ? errorId : null, notice ? noticeId : null].filter(Boolean).join(' ')

  return (
    <div className={cx(styles.root, className)}>
      {/* 편집 칸은 contenteditable이라 label for를 쓸 수 없다. 이름은 aria-labelledby로 잇고, 누르면 편집 칸으로 간다. */}
      {compact || !previewing ? (
        <div className={styles.labelRow}>
          <span id={labelId} className={styles.label} onClick={() => editor.current?.focus()}>
            {label}
          </span>
          {compact ? <ViewSwitch mode={mode} request={control.request} /> : null}
        </div>
      ) : null}
      {/* 그리는 중 안내는 처음부터 있던 상태 영역이어야 화면 낭독기가 읽는다. */}
      <p role="status" className={previewing && !drawn ? styles.drawing : styles.srOnly}>
        {previewing && !drawn ? EDITOR_MESSAGES.previewDrawing : ''}
      </p>
      <section ref={preview} aria-label={EDITOR_MESSAGES.previewTitle} aria-busy={previewing && !drawn} className={cx(styles.preview, compact && styles.previewCompact)} hidden={!previewing}>
        <p className={styles.previewNote}>{EDITOR_MESSAGES.previewNote}</p>
        {drawn ? (
          <div className={styles.previewBox}>
            <div className={styles.previewBody}>
              {previewHead}
              <Preview body={value} mode={previewMode} images={images} />
            </div>
          </div>
        ) : null}
      </section>
      {/* 미리보기에서도 편집기를 없애지 않고 숨긴다. 커서·선택·되돌리기가 남는다(R4). */}
      <div ref={paneRef} className={styles.pane} hidden={previewing}>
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
              onTooLong={() => showNotice(EDITOR_MESSAGES.tooLong(maxLength))}
              onNotice={showNotice}
              onAnnounce={setAnnounce}
              barHeight={() => {
                const element = control.bar.current
                return element ? element.offsetHeight + (parseFloat(getComputedStyle(element).top) || 0) : 0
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
              onCodeChip={openChipPicker}
              readOnly={readOnly}
              labelledBy={labelId}
              describedBy={describedBy}
              invalid={Boolean(error)}
              required={required}
            />
          </Suspense>
        </LoadBoundary>
        {picker ? renderPicker(picker) : null}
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
          <p id={errorId} role="alert" data-editor-error className={styles.error}>
            오류: {error}
          </p>
        ) : null}
      </div>
    </div>
  )
}

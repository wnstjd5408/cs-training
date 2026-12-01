// 운영자 마크다운 편집기(MEG-225). 서식 버튼·단축키·목록 이어쓰기를 붙인 본문 입력 칸이다.
// 원문은 바꾸지 않고 그대로 저장한다(ADR-225-1). 글자는 되돌리기 기록에 쌓이는 방식으로 넣는다(ADR-225-2).
import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import type { NoteReadResponse } from '../../api/types.ts'
import { TextField } from '../../components/TextField.tsx'
import { cx } from '../../components/cx.ts'
import { WIDE_QUERY } from '../../components/useWideLayout.ts'
import { applyEdit } from './applyEdit.ts'
import { caretCoords } from './caretCoords.ts'
import { Preview } from './EditorPreview.tsx'
import { useMatches } from './useMatches.ts'
import { codeLanguage } from '../../notes/codeLanguage.ts'
import { CODE_LANGUAGES, COMMANDS, applySlash, continueList, fenceAround, filterCommands, isMermaidFence, runCommand, slashQuery, toEdit } from './textCommands.ts'
import type { CommandId, TextState } from './textCommands.ts'
import styles from './MarkdownEditor.module.css'

// 화면 문구. 캔버스 승인본 문구다(2026-11-27 디자인 결정 5, 바꿀 때는 이 한 곳만 고친다).
// 컴포넌트 파일이라 내보내지 않는다(oxlint only-export-components).
const EDITOR_MESSAGES = {
  toolbar: '서식',
  // 확정 문구(2026-11-27 김준성). 한도는 칸마다 다를 수 있어 숫자를 넣어 만든다.
  tooLong: (max: number) => `최대 ${max.toLocaleString('ko-KR')}자를 넘어서 이 서식을 넣지 못했어요.`,
  menu: '서식 고르기',
  menuStatus: (label: string, index: number, total: number) => `서식 고르기, ${label}, ${total}개 중 ${index + 1}번째`,
  tabs: '보기',
  // 코드 블록 언어 목록(MEG-315). 캔버스 Version 153의 문구다(임시 문구, 바꿀 때는 이 한 곳만 고친다).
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
  edit: '편집',
  preview: '미리보기',
}

const NO_IMAGES: NoteReadResponse['images'] = {}

// 코드 블록 언어 목록의 항목. other는 목록 밖 언어(예: go)인 지금 언어다. 고르면 바꾸지 않고 닫는다.
type LanguageOption = { id: string; label: string; other?: true }

// 언어 목록(MEG-315 기술 검토 8절). button은 「코드 블록」 버튼으로 연 것(포커스가 목록으로 간다),
// slash는 / 메뉴에서 「코드 블록」을 고른 것(포커스가 입력 칸에 남는다). change는 커서가 있는 코드 블록의 언어를 바꾸는 경우(D6)다.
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
function pickerFor(state: TextState): Pick<LanguagePicker, 'change' | 'options' | 'current' | 'active'> {
  const fence = state.start === state.end ? fenceAround(state.value, state.start) : null
  if (!fence || isMermaidFence(fence)) return { change: false, options: CODE_LANGUAGES, current: null, active: 0 }
  const known = fence.language === '' ? '' : codeLanguage(fence.language)
  if (known === null) {
    return { change: true, options: [{ id: fence.language, label: fence.language, other: true }, ...CODE_LANGUAGES], current: 0, active: 0 }
  }
  const index = Math.max(0, CODE_LANGUAGES.findIndex((option) => option.id === known))
  return { change: true, options: CODE_LANGUAGES, current: index, active: index }
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
// 키 위치(code)로 판정한다. macOS에서 한글 입력 소스일 때 event.key가 라틴 글자가 아닐 수 있어서다.
const SHORTCUTS: Record<string, CommandId> = { KeyB: 'bold', KeyI: 'italic', KeyE: 'code', KeyK: 'link' }
// 버튼 안내에 쓰는 글자(명령 → 키)
const SHORTCUT_OF: Partial<Record<CommandId, string>> = { bold: 'B', italic: 'I', code: 'E', link: 'K' }

export type MarkdownEditorProps = {
  label: string
  value: string
  onChange: (value: string) => void
  maxLength: number
  // 미리보기 방식. note는 학습자 노트 화면, compact는 학습자 용어 시트와 같다(Phase 4).
  previewMode: 'note' | 'compact'
  images?: NoteReadResponse['images']
  // 원문과 미리보기를 나란히 보이는 기준 폭. 기본은 WIDE_QUERY(1024px), 사전 설명은 '(min-width: 1280px)'다(2026-11-27 디자인 결정 2).
  wideQuery?: string
  required?: boolean
  readOnly?: boolean
  hint?: string
  error?: string
  className?: string
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const { label, value, onChange, maxLength, previewMode, images = NO_IMAGES, wideQuery = WIDE_QUERY, required, readOnly, hint, error, className } = props
  const [notice, setNotice] = useState('')
  const wide = useMatches(wideQuery)
  const [tab, setTab] = useState<'edit' | 'preview'>('edit')
  const paneId = useId()
  const area = useRef<HTMLTextAreaElement>(null)

  type Menu = { from: number; query: string; active: number; top: number; left: number }
  const [menu, setMenu] = useState<Menu | null>(null)
  const menuId = useId()
  const items = menu ? filterCommands(menu.query) : []
  const menuOpen = menu !== null && items.length > 0
  // DOM 이벤트(beforeinput)에서 최신 메뉴를 읽으려고 둔다. 조합 확정 직후에는 state가 아직 반영되지 않았을 수 있다.
  const menuRef = useRef<Menu | null>(null)
  useEffect(() => {
    menuRef.current = menuOpen ? menu : null
  })

  // 코드 블록 언어 목록(MEG-315)
  const [picker, setPicker] = useState<LanguagePicker | null>(null)
  const pickerId = useId()
  const codeButton = useRef<HTMLButtonElement>(null)
  const pickerList = useRef<HTMLUListElement>(null)
  // 언어를 넣거나 바꾼 뒤 보조 기술에 알리는 문구
  const [announce, setAnnounce] = useState('')
  const slashPicker = picker?.origin === 'slash' ? picker : null
  const optionId = (index: number) => `${pickerId}-option-${index}`
  const buttonPickerOpen = picker?.origin === 'button'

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

  // 입력이 바뀔 때 메뉴를 맞춘다. opening은 방금 `/`를 친 경우다. 메뉴가 닫힌 뒤에는 새 `/` 전까지 다시 열지 않는다.
  // composing은 한글 등을 조합하는 중이다. 조합 중에는 'ㅍ'처럼 자모만 있어 맞는 이름이 없으므로 닫지 않고,
  // 조합이 끝날 때(compositionend) 다시 판정한다. 조합 중에는 마지막으로 맞았던 목록을 그대로 보인다.
  function syncMenu(opening: boolean, composing = false) {
    const el = area.current
    if (!el) return
    // / 메뉴에서 이어진 언어 목록은 커서가 연 자리에서 움직이면 닫는다.
    if (slashPicker && (el.selectionStart !== slashPicker.at || el.selectionEnd !== slashPicker.at)) setPicker(null)
    const found = slashQuery(read())
    if (!found || (!menu && !opening)) {
      if (menu) setMenu(null)
      return
    }
    if (filterCommands(found.query).length === 0) {
      if (composing) return
      if (menu) setMenu(null)
      return
    }
    const at = caretCoords(el, found.from)
    setMenu((prev) => ({
      from: found.from,
      query: found.query,
      active: prev && prev.query === found.query ? prev.active : 0,
      top: el.offsetTop + at.top + at.height,
      left: el.offsetLeft + at.left,
    }))
  }

  // 조합이 끝나면 완성된 글자로 메뉴를 다시 맞춘다.
  useEffect(() => {
    const el = area.current
    if (!el) return
    const onEnd = () => syncMenu(false)
    el.addEventListener('compositionend', onEnd)
    return () => el.removeEventListener('compositionend', onEnd)
  })

  function choose(id: CommandId) {
    if (!menu) return
    const from = menu.from
    setMenu(null)
    if (id === 'codeBlock') {
      openSlashPicker(from, menu.top, menu.left)
      return
    }
    commit(applySlash(id, read(), from))
  }

  // / 메뉴에서 「코드 블록」을 고르면 `/`부터 커서까지 지우고 같은 자리에 언어 목록을 보인다(D8). 포커스는 입력 칸에 남는다.
  function openSlashPicker(from: number, top: number, left: number) {
    const state = read()
    commit({ value: state.value.slice(0, from) + state.value.slice(state.start), start: from, end: from })
    setAnnounce('')
    // 목록(300px)이 입력 칸 오른쪽 끝을 넘지 않게 왼쪽 위치를 줄인다. 칸이 목록보다 좁으면 폭 전체를 쓴다.
    const room = (area.current?.offsetParent as HTMLElement | null)?.clientWidth ?? 0
    const clamped = wide && room >= PICKER_WIDTH ? Math.max(0, Math.min(left, room - PICKER_WIDTH)) : null
    setPicker({ origin: 'slash', ...pickerFor(read()), top, left: clamped, at: from })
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
    setMenu(null)
    setAnnounce('')
    // 목록(300px)이 버튼 줄 오른쪽 끝을 넘지 않게 왼쪽 위치를 줄인다. 버튼 줄이 목록보다 좁으면 폭 전체를 쓴다.
    const room = (button.offsetParent as HTMLElement | null)?.clientWidth ?? 0
    const left = wide && room >= PICKER_WIDTH ? Math.min(button.offsetLeft, room - PICKER_WIDTH) : null
    setPicker({ origin: 'button', ...pickerFor(read()), top: button.offsetTop + button.offsetHeight + 4, left, at: 0 })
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
    if (option.other || (change && index === current)) {
      area.current?.focus()
      return
    }
    const before = area.current?.value
    commit(runCommand('codeBlock', read(), { language: option.id }))
    if (area.current && area.current.value !== before) {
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

  function read(): TextState {
    const el = area.current!
    return { value: el.value, start: el.selectionStart, end: el.selectionEnd }
  }

  // 결과가 최대 글자 수를 넘고 원문보다 길어지는지. 이미 넘은 원문을 줄이는 명령(서식 풀기 등)은 막지 않는다.
  function tooLong(next: TextState): boolean {
    return next.value.length > maxLength && next.value.length > (area.current?.value.length ?? 0)
  }

  // 명령 결과를 넣는다. 최대 글자 수를 넘으면 원문을 바꾸지 않고 안내한다(spec FR-6).
  function commit(next: TextState) {
    const el = area.current
    if (!el || readOnly) return
    if (tooLong(next)) {
      setNotice(EDITOR_MESSAGES.tooLong(maxLength))
      return
    }
    setNotice('')
    applyEdit(el, toEdit(el.value, next), onChange)
  }

  // Shift·Alt+Enter는 목록을 이어쓰지 않는 일반 줄바꿈이다. beforeinput에는 수정 키가 없어 keydown에서 기억한다.
  const plainEnter = useRef(true)

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 조합 중 Enter는 key가 'Process'로 온다(Windows Chrome). 키 위치(code)로도 판정한다.
    const enter = event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter'
    if (enter) plainEnter.current = !event.shiftKey && !event.altKey
    // 한글 등 입력기 조합 중 키는 건드리지 않는다(spec FR-3). 조합을 확정하며 줄바꿈하는 Enter는 beforeinput이 맡는다.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (slashPicker) {
      const moved = movePicker(event.key)
      if (moved !== null) {
        event.preventDefault()
        setPicker({ ...slashPicker, active: moved })
        return
      }
      if (event.key === 'Enter' && plainEnter.current) {
        event.preventDefault()
        chooseLanguage(slashPicker.active)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setPicker(null)
        return
      }
    }
    if (menu && items.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setMenu({ ...menu, active: (menu.active + step + items.length) % items.length })
        return
      }
      // Shift·Alt+Enter는 메뉴를 고르지 않고 일반 줄바꿈으로 둔다.
      if (event.key === 'Enter' && plainEnter.current) {
        event.preventDefault()
        choose(items[menu.active].id)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMenu(null)
        return
      }
    }
    const mod = IS_MAC ? event.metaKey : event.ctrlKey
    if (mod && !event.altKey && !event.shiftKey) {
      const id = SHORTCUTS[event.code]
      if (id) {
        event.preventDefault()
        commit(runCommand(id, read()))
      }
    }
  }

  // 목록 이어쓰기는 브라우저가 실제로 줄바꿈을 넣을 때만 한다(spec AC-3.5 2026-11-27 개정).
  // Windows에서 조합을 확정하며 줄바꿈하는 Enter는 이어쓰고, macOS처럼 확정만 하는 Enter는 줄바꿈 입력이 없어 이어쓰지 않는다.
  // React의 onBeforeInput은 inputType을 주지 않아 DOM 이벤트를 직접 단다.
  useEffect(() => {
    const el = area.current
    if (!el) return
    function onBeforeInput(event: InputEvent) {
      if (event.inputType !== 'insertLineBreak' || event.isComposing || !plainEnter.current) return
      // Windows 한글 입력기는 `/표`를 조합 중 Enter로 확정하면서 줄바꿈도 넣는다. keydown은 조합 중(229)이라 메뉴를 고르지 못하므로
      // 여기서 줄바꿈 대신 강조 항목을 고른다. 확정된 글자로 다시 좁혀 고른다(조합 중 목록과 다를 수 있다).
      const open = menuRef.current
      const found = open ? slashQuery(read()) : null
      const matches = found ? filterCommands(found.query) : []
      if (open && found && matches.length > 0) {
        event.preventDefault()
        const pick = matches[open.query === found.query ? Math.min(open.active, matches.length - 1) : 0].id
        queueMicrotask(() => {
          setMenu(null)
          if (pick === 'codeBlock') openSlashPicker(found.from, open.top, open.left)
          else commit(applySlash(pick, read(), found.from))
        })
        return
      }
      const next = continueList(read())
      // 이어쓰면 한도를 넘을 때는 브라우저의 일반 줄바꿈에 맡긴다(입력 칸의 maxLength가 막는다).
      if (!next || tooLong(next)) return
      event.preventDefault()
      // 진행 중인 편집 이벤트 안에서 다른 편집 명령을 부르지 않으려고 바로 뒤로 미룬다.
      queueMicrotask(() => commit(next))
    }
    el.addEventListener('beforeinput', onBeforeInput)
    return () => el.removeEventListener('beforeinput', onBeforeInput)
  })

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    setNotice('')
    setAnnounce('')
    onChange(event.target.value)
    const native = event.nativeEvent as Partial<InputEvent>
    const composing = native.isComposing === true || native.inputType === 'insertCompositionText'
    syncMenu(native.data === '/' && (native.inputType?.startsWith('insert') ?? false), composing)
  }

  // 언어 목록 상자(캔버스 Version 153: F5-1b-code-lang-*). 버튼으로 열면 버튼 아래, / 메뉴에서 열면 / 메뉴 자리에 놓는다.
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
        // / 메뉴로 연 목록은 포커스가 입력 칸에 있다. 목록 안(제목·안내·스크롤 막대)을 눌러도 입력 칸 포커스가 빠져 닫히지 않게 한다.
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
              // 누를 때 포커스가 목록(버튼으로 연 경우)이나 입력 칸(/ 메뉴로 연 경우)에서 빠지지 않게 한다.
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

  const toolbar = (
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
              // 단축키 안내(2026-11-27 디자인 결정 1). macOS는 Cmd로 보인다.
              title={SHORTCUT_OF[command.id] ? `${command.label} (${IS_MAC ? 'Cmd' : 'Ctrl'}+${SHORTCUT_OF[command.id]})` : undefined}
              aria-keyshortcuts={SHORTCUT_OF[command.id] ? `${IS_MAC ? 'Meta' : 'Control'}+${SHORTCUT_OF[command.id]}` : undefined}
              // 「코드 블록」은 언어 목록을 연다(MEG-315).
              aria-haspopup={isCode ? 'listbox' : undefined}
              aria-expanded={isCode ? buttonPickerOpen : undefined}
              aria-controls={isCode && buttonPickerOpen ? `${pickerId}-list` : undefined}
              // 버튼을 눌러도 입력 칸의 선택이 풀리지 않게 포커스 이동을 막는다.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => (isCode ? toggleCodePicker() : commit(runCommand(command.id, read())))}
            >
              {command.label}
            </button>
          )
        })}
      </div>
      {buttonPickerOpen && picker ? renderPicker(picker) : null}
    </div>
  )

  // 입력 칸은 숨겨도 DOM에 그대로 두어 되돌리기 기록이 사라지지 않게 한다.
  const editPane = (
    <div
      id={`${paneId}-edit`}
      role={wide ? undefined : 'tabpanel'}
      aria-labelledby={wide ? undefined : `${paneId}-tab-edit`}
      className={styles.pane}
      hidden={!wide && tab === 'preview'}
    >
      <TextField
        ref={area}
        label={label}
        multiline
        required={required}
        readOnly={readOnly}
        maxLength={maxLength}
        hint={hint}
        error={error}
        addon={toolbar}
        className={styles.input}
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          setMenu(null)
          if (slashPicker) setPicker(null)
        }}
        onSelect={() => syncMenu(false)}
        // 좁은 화면에서 미리보기 탭일 때 필수 입력 검사가 입력 칸을 찾을 수 있게 먼저 편집 탭으로 돌린다.
        onInvalid={() => flushSync(() => setTab('edit'))}
        // 보조 기술이 강조 항목을 따라가게 한다(textbox 역할은 aria-activedescendant를 지원한다).
        // aria-expanded는 textbox 역할에 쓸 수 없어 넣지 않는다(aria-allowed-attr).
        aria-controls={menuOpen ? menuId : slashPicker ? `${pickerId}-list` : undefined}
        aria-activedescendant={menuOpen ? `${menuId}-${items[menu.active].id}` : slashPicker ? optionId(slashPicker.active) : undefined}
        aria-describedby={slashPicker ? `${pickerId}-hint` : undefined}
      />
      {notice ? (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      ) : null}
      {menuOpen ? (
        <ul id={menuId} role="listbox" aria-label={EDITOR_MESSAGES.menu} className={styles.menu} style={{ top: menu.top, left: menu.left }}>
          {items.map((item, index) => (
            <li
              key={item.id}
              id={`${menuId}-${item.id}`}
              role="option"
              aria-selected={index === menu.active}
              className={styles.option}
              // 누를 때 입력 칸 포커스가 빠지지 않게 한다(빠지면 onBlur가 메뉴를 닫는다).
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(item.id)}
            >
              {item.label}
            </li>
          ))}
        </ul>
      ) : null}
      {slashPicker ? renderPicker(slashPicker) : null}
      <p className={styles.srOnly} aria-live="polite">
        {menuOpen
          ? EDITOR_MESSAGES.menuStatus(items[menu.active].label, menu.active, items.length)
          : slashPicker
            ? EDITOR_MESSAGES.languageStatus(slashPicker.options[slashPicker.active].label, slashPicker.active, slashPicker.options.length)
            : announce}
      </p>
    </div>
  )

  // 탭 사이는 좌우 방향키로 옮긴다(ARIA 탭 패턴, 고른 탭만 Tab 키로 들어온다).
  function handleTabKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const next = event.key === 'Home' ? 'edit' : event.key === 'End' ? 'preview' : tab === 'edit' ? 'preview' : 'edit'
    setTab(next)
    document.getElementById(`${paneId}-tab-${next}`)?.focus()
  }

  const previewHidden = !wide && tab === 'edit'

  return (
    <div className={cx(styles.root, wide && styles.wide, className)}>
      {!wide ? (
        <div role="tablist" aria-label={EDITOR_MESSAGES.tabs} className={styles.tabs} onKeyDown={handleTabKey}>
          {(['edit', 'preview'] as const).map((name) => (
            <button
              key={name}
              id={`${paneId}-tab-${name}`}
              type="button"
              role="tab"
              aria-selected={tab === name}
              aria-controls={`${paneId}-${name}`}
              tabIndex={tab === name ? 0 : -1}
              className={styles.tab}
              onClick={() => setTab(name)}
            >
              {name === 'edit' ? EDITOR_MESSAGES.edit : EDITOR_MESSAGES.preview}
            </button>
          ))}
        </div>
      ) : null}
      <div className={styles.panes}>
        {editPane}
        {/* 좁은 화면에서는 탭 패널이지만, 시험과 보조 기술이 같은 이름으로 찾도록 region 이름(aria-label)은 늘 둔다. */}
        <section
          id={`${paneId}-preview`}
          role={wide ? undefined : 'tabpanel'}
          aria-label={EDITOR_MESSAGES.preview}
          className={cx(styles.pane, styles.preview)}
          hidden={previewHidden}
        >
          {/* 좁은 화면의 편집 탭에서는 보이지 않는 미리보기를 그리지 않는다(키마다 본문 전체를 다시 해석하지 않게). */}
          {previewHidden ? null : <Preview body={value} mode={previewMode} images={images} />}
        </section>
      </div>
    </div>
  )
}

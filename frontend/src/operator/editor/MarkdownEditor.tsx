// 운영자 마크다운 편집기(MEG-225). 서식 버튼·단축키·목록 이어쓰기를 붙인 본문 입력 칸이다.
// 원문은 바꾸지 않고 그대로 저장한다(ADR-225-1). 글자는 되돌리기 기록에 쌓이는 방식으로 넣는다(ADR-225-2).
import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import type { NoteReadResponse } from '../../api/types.ts'
import { TextField } from '../../components/TextField.tsx'
import { applyEdit } from './applyEdit.ts'
import { COMMANDS, continueList, runCommand, toEdit } from './textCommands.ts'
import type { CommandId, TextState } from './textCommands.ts'
import styles from './MarkdownEditor.module.css'

// 화면 문구. 디자인 승인본으로 바꾼다(문구 미정, 임시 문구. 확정되면 이 한 곳만 고친다).
// 컴포넌트 파일이라 내보내지 않는다(oxlint only-export-components).
const EDITOR_MESSAGES = {
  toolbar: '서식',
  // 확정 문구(2026-11-27 김준성). 한도는 칸마다 다를 수 있어 숫자를 넣어 만든다.
  tooLong: (max: number) => `최대 ${max.toLocaleString('ko-KR')}자를 넘어서 이 서식을 넣지 못했어요.`,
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
  required?: boolean
  readOnly?: boolean
  hint?: string
  error?: string
  className?: string
  // 나란히 보이는 기준(Phase 4에서 구현). 사전 설명은 (min-width: 1280px)
  wideQuery?: string
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const { label, value, onChange, maxLength, required, readOnly, hint, error, className } = props
  const [notice, setNotice] = useState('')
  const area = useRef<HTMLTextAreaElement>(null)

  function read(): TextState {
    const el = area.current!
    return { value: el.value, start: el.selectionStart, end: el.selectionEnd }
  }

  // 명령 결과를 넣는다. 최대 글자 수를 넘으면 원문을 바꾸지 않고 안내한다(spec FR-6).
  function commit(next: TextState) {
    const el = area.current
    if (!el || readOnly) return
    if (next.value.length > maxLength) {
      setNotice(EDITOR_MESSAGES.tooLong(maxLength))
      return
    }
    setNotice('')
    applyEdit(el, toEdit(el.value, next), onChange)
  }

  // Shift·Alt+Enter는 목록을 이어쓰지 않는 일반 줄바꿈이다. beforeinput에는 수정 키가 없어 keydown에서 기억한다.
  const plainEnter = useRef(true)

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter') plainEnter.current = !event.shiftKey && !event.altKey
    // 한글 등 입력기 조합 중 키는 건드리지 않는다(spec FR-3).
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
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
      const next = continueList(read())
      if (!next) return
      event.preventDefault()
      // 진행 중인 편집 이벤트 안에서 다른 편집 명령을 부르지 않으려고 바로 뒤로 미룬다.
      queueMicrotask(() => commit(next))
    }
    el.addEventListener('beforeinput', onBeforeInput)
    return () => el.removeEventListener('beforeinput', onBeforeInput)
  })

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    setNotice('')
    onChange(event.target.value)
  }

  const toolbar = (
    <div role="group" aria-label={EDITOR_MESSAGES.toolbar} className={styles.toolbar}>
      {COMMANDS.map((command) => (
        <button
          key={command.id}
          type="button"
          className={styles.tool}
          aria-disabled={readOnly ? 'true' : undefined}
          // 단축키 안내(2026-11-27 디자인 결정 1). macOS는 Cmd로 보인다.
          title={SHORTCUT_OF[command.id] ? `${command.label} (${IS_MAC ? 'Cmd' : 'Ctrl'}+${SHORTCUT_OF[command.id]})` : undefined}
          aria-keyshortcuts={SHORTCUT_OF[command.id] ? `${IS_MAC ? 'Meta' : 'Control'}+${SHORTCUT_OF[command.id]}` : undefined}
          // 버튼을 눌러도 입력 칸의 선택이 풀리지 않게 포커스 이동을 막는다.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => commit(runCommand(command.id, read()))}
        >
          {command.label}
        </button>
      ))}
    </div>
  )

  return (
    <div className={className}>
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
      />
      {notice ? (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      ) : null}
    </div>
  )
}
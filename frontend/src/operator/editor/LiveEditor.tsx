// 운영자 편집기 본체(MEG-316, ADR-225-3). CodeMirror 6로 원문을 그대로 두고 서식이 보이게 쓴다.
// 운영자 화면에서만 늦게 불러오는 덩어리다(MarkdownEditor.tsx가 lazy로 부른다). 학습자 화면 번들에는 들어가지 않는다.
import { useEffect, useImperativeHandle, useRef } from 'react'
import type { Ref } from 'react'
import { Annotation, Compartment, EditorSelection, EditorState, Prec, Transaction } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { history, historyKeymap, defaultKeymap, insertNewline, isolateHistory } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { acceptCompletion, autocompletion, completionStatus, startCompletion } from '@codemirror/autocomplete'
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { hangulStrongEditor } from './hangulStrongEditor.ts'
import { codeChipHandler, livePreview } from './livePreview.ts'
import { selectionMenu } from './selectionMenu.ts'
import { TableEditor } from './tableEditor.ts'
import { applySlash, continueList, filterCommands, indentLines, numberShortcut, runCommand, setLineType, slashQuery, taskShortcut, toEdit, toggleTask, unformatLine } from './textCommands.ts'
import type { CommandId, TextState } from './textCommands.ts'
import './liveEditor.css'

export type LiveEditorHandle = {
  run: (id: CommandId) => void
  focus: () => void
  // 지금 원문과 선택(코드 블록 언어 목록이 커서 자리를 보고 목록을 고른다, MEG-315)
  read: () => TextState | null
  // 바뀐 원문과 선택을 편집 하나로 넣는다(되돌리기 한 번에 돌아간다).
  apply: (next: TextState) => void
  // 커서 위치(원문 기준)
  cursor: () => number
  // 화면 높이 line 바로 아래에 보이는 원문 위치와 그 줄의 화면 높이. 편집 칸이 line보다 아래에서 시작하면 null이다(MEG-432).
  topPlace: (line: number) => { at: number; top: number } | null
  topOf: (at: number) => number | null
  // 한글을 조합하는 중이면 글자를 확정한 뒤 done을 부른다. 아니면 바로 부른다.
  settle: (done: () => void) => void
}

// / 메뉴에서 이어서 연 코드 블록 언어 목록(MEG-315 D8). 포커스는 편집 칸에 남고, 편집 칸이 목록을 가리킨다.
export type LivePicker = { listId: string; activeId: string; hintId: string }
export type PickerKey = 'ArrowUp' | 'ArrowDown' | 'Enter' | 'Escape'

export type LiveEditorProps = {
  value: string
  onChange: (value: string) => void
  maxLength: number
  // 최대 글자 수를 넘는 입력이나 명령을 막았을 때 부른다(원문은 바꾸지 않는다).
  onTooLong: () => void
  // 입력이 들어오면 안내를 지우게 부른다.
  onEdit: () => void
  readOnly?: boolean
  labelledBy: string
  describedBy?: string
  invalid?: boolean
  required?: boolean
  handle: Ref<LiveEditorHandle>
  // / 메뉴에서 「코드 블록」을 골랐을 때 부른다. `/`부터 커서까지는 이미 지웠다. at은 그 자리, coords는 화면 좌표다.
  onSlashCodeBlock?: (at: number, coords: { left: number; bottom: number }) => void
  // 열린 언어 목록. 있으면 위·아래·Enter·Esc를 onPickerKey로 넘긴다.
  picker?: LivePicker | null
  onPickerKey?: (key: PickerKey) => void
  // 커서가 움직이거나 편집 칸에서 포커스가 빠지면 부른다(언어 목록을 닫는 데 쓴다).
  onCaret?: (head: number, empty: boolean) => void
  onBlur?: () => void
  // 코드 블록 언어 칩을 눌렀을 때(커서는 그 블록 안으로 옮겨 둔다). rect는 칩의 화면 위치다(MEG-322).
  onCodeChip?: (rect: DOMRect, fenceFrom: number) => void
  // 표(MEG-434)가 보일 안내와 화면 낭독기에만 알릴 글
  onNotice?: (text: string) => void
  onAnnounce?: (text: string) => void
  // 위에 붙어 있는 저장 막대의 높이. 긴 표의 도구가 그 아래에 붙는다.
  barHeight?: () => number
}

// / 메뉴에서 「코드 블록」을 고른 경우: 줄 서식을 넣지 않고 `/`부터 커서까지 지운 뒤 언어 목록을 연다.
type SlashCodeBlock = (view: EditorView, from: number, to: number) => void
function openCodeFromSlash(view: EditorView, from: number, to: number, onOpen: LiveEditorProps['onSlashCodeBlock']) {
  view.dispatch({ changes: { from, to }, selection: EditorSelection.cursor(from), userEvent: 'delete.complete', annotations: isolateHistory.of('full') })
  const coords = view.coordsAtPos(from) ?? { left: 0, bottom: 0 }
  onOpen?.(from, { left: coords.left, bottom: coords.bottom })
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
// 바깥에서 넣은 값(다시 불러오기 등). 되돌리기 기록과 글자 수 검사에서 뺀다.
const external = Annotation.define<boolean>()
// Backspace·Enter 때 원문 전체를 읽기 전에 커서 줄만 보고 거른다(20만 자 본문에서도 키마다 원문을 복사하지 않게).
const PREFIX_LINE = /^\s*(#{1,6} |> |[-*+] |\d+[.)] )/
const LIST_LINE = /^\s*([-*+]|\d+\.) /
function lineBeforeCaret(view: EditorView): string {
  const { head } = view.state.selection.main
  const current = view.state.doc.lineAt(head)
  return current.text
}

function stateOf(view: EditorView): TextState {
  const { main } = view.state.selection
  return { value: view.state.doc.toString(), start: main.from, end: main.to }
}

// 명령 결과를 편집 하나로 넣는다. 되돌리기 한 번에 하나씩 돌아가게 기록을 따로 둔다.
function apply(view: EditorView, before: string, next: TextState, userEvent: string): boolean {
  const edit = toEdit(before, next)
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: edit.insert },
    selection: EditorSelection.range(edit.selectStart, edit.selectEnd),
    userEvent,
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
  })
  return true
}

function command(id: CommandId) {
  return (view: EditorView) => {
    if (!view.state.facet(EditorView.editable)) return false
    const state = stateOf(view)
    return apply(view, state.value, runCommand(id, state), 'input.format')
  }
}

function withState(fn: (state: TextState) => TextState | null, userEvent: string) {
  return (view: EditorView) => {
    if (!view.state.facet(EditorView.editable)) return false
    const state = stateOf(view)
    const next = fn(state)
    return next ? apply(view, state.value, next, userEvent) : false
  }
}

// `/` 메뉴. 줄 처음의 `/`부터 커서까지를 서식으로 바꾼다. 「코드 블록」은 언어 목록으로 이어진다(MEG-315).
const slashSource = (onCode: SlashCodeBlock) => (context: CompletionContext): CompletionResult | null => {
  const line = context.state.doc.lineAt(context.pos)
  const before = context.state.sliceDoc(line.from, context.pos)
  if (!/^\s*\/[^\s/]{0,20}$/.test(before)) return null
  const found = slashQuery({ value: context.state.doc.toString(), start: context.pos, end: context.pos })
  if (!found) return null
  const options: Completion[] = filterCommands(found.query).map((item) => ({
    label: item.label,
    detail: IS_MAC ? item.hint.replace('Ctrl+', 'Cmd+') : item.hint,
    apply: (view: EditorView, _completion: Completion, from: number, to: number) => {
      if (item.id === 'codeBlock') return onCode(view, from, to)
      const value = view.state.doc.toString()
      apply(view, value, applySlash(item.id, { value, start: to, end: to }, from), 'input.complete')
    },
  }))
  return { from: found.from, to: context.pos, options, filter: false }
}

// 메뉴를 아직 계산하는 중(pending)에 Enter를 누르면 지금 글자로 좁힌 첫 항목을 넣는다.
// Esc로 메뉴를 닫은 뒤(상태 없음)에는 건드리지 않아 일반 줄바꿈이 된다.
function pickPendingSlash(view: EditorView, onCode: SlashCodeBlock): boolean {
  if (completionStatus(view.state) !== 'pending') return false
  const value = view.state.doc.toString()
  const { head } = view.state.selection.main
  const found = slashQuery({ value, start: head, end: head })
  const first = found ? filterCommands(found.query)[0] : undefined
  if (!found || !first) return false
  if (first.id === 'codeBlock') {
    onCode(view, found.from, head)
    return true
  }
  return apply(view, value, applySlash(first.id, { value, start: head, end: head }, found.from), 'input.complete')
}

export default function LiveEditor(props: LiveEditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const latest = useRef(props)
  // 편집기가 onChange로 보냈지만 아직 props.value로 돌아오지 않은 값들(오래된 것부터).
  // 렌더가 늦게 와서 앞서 보낸 값이 나중에 도착해도, 그 값으로 지금 원문을 덮지 않게 한다.
  const emitted = useRef<string[]>([])
  const editable = useRef(new Compartment())
  const attributes = useRef(new Compartment())
  // Esc를 누른 바로 다음 Tab·Shift+Tab은 들여쓰지 않고 편집기 밖으로 초점을 옮긴다(키보드 함정 방지, WCAG 2.1.2).
  const escaped = useRef(false)
  const tables = useRef<TableEditor | null>(null)

  useEffect(() => {
    latest.current = props
  })

  useImperativeHandle(props.handle, () => ({
    run: (id) => {
      const current = view.current
      if (!current) return
      command(id)(current)
      current.focus()
    },
    focus: () => view.current?.focus(),
    read: () => (view.current ? stateOf(view.current) : null),
    apply: (next) => {
      const current = view.current
      if (!current || !current.state.facet(EditorView.editable)) return
      apply(current, current.state.doc.toString(), next, 'input.format')
      current.focus()
    },
    cursor: () => view.current?.state.selection.main.head ?? 0,
    topPlace: (line) => {
      const current = view.current
      const box = current?.contentDOM.getBoundingClientRect()
      if (!current || !box || box.top >= line) return null
      const at = current.posAtCoords({ x: box.left + 1, y: line + 1 }, false)
      const top = current.coordsAtPos(at)?.top
      return top === undefined ? null : { at, top }
    },
    topOf: (at) => view.current?.coordsAtPos(at)?.top ?? null,
    settle: (done) => {
      const current = view.current
      const cells = tables.current
      // 표의 칸에서 쓰고 있었으면 글자를 확정하고 본문에 넣는다.
      if (cells && !current?.compositionStarted) {
        return cells.settle(() => {
          cells.leave()
          done()
        })
      }
      if (!current) return done()
      let called = false
      // 편집기는 조합이 끝나고 50ms 안에 마지막 글자를 원문에 넣는다.
      const finish = () => {
        if (called) return
        called = true
        window.setTimeout(done, 60)
      }
      current.contentDOM.addEventListener('compositionend', finish, { once: true })
      // 포커스가 빠지면 브라우저가 조합을 확정한다. 끝났다는 알림이 오지 않아도 전환이 멈추지 않게 한다.
      current.contentDOM.blur()
      window.setTimeout(finish, 300)
    },
  }), [])

  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const indent = (direction: 1 | -1) => (target: EditorView) => {
      if (escaped.current) {
        escaped.current = false
        return false
      }
      return withState((state) => indentLines(state, direction), direction > 0 ? 'input.indent' : 'delete.dedent')(target)
    }
    // 최대 글자 수. 한글 조합 중에는 막지 않는다(막으면 화면과 원문이 어긋난다). 조합이 끝나면 넘은 만큼 커서 앞에서 지운다.
    const limit = EditorState.transactionFilter.of((tr: Transaction) => {
      if (!tr.docChanged || tr.annotation(external) || tr.isUserEvent('input.type.compose')) return tr
      const max = latest.current.maxLength
      if (tr.newDoc.length > max && tr.newDoc.length > tr.startState.doc.length) {
        queueMicrotask(() => latest.current.onTooLong())
        return []
      }
      return tr
    })
    const onCode: SlashCodeBlock = (target, from, to) => openCodeFromSlash(target, from, to, latest.current.onSlashCodeBlock)
    // 열린 언어 목록이 있으면 키를 목록으로 넘긴다. 자동 완성 메뉴보다 먼저 본다(둘은 함께 열리지 않는다).
    const toPicker = (key: PickerKey) => () => {
      if (!latest.current.picker) return false
      latest.current.onPickerKey?.(key)
      return true
    }
    // 바깥에 원문을 알린다. 표의 칸에서 쓰고 있는 글자까지 담아 저장과 초안에서 빠지지 않게 한다.
    const emit = (text: string) => {
      // 렌더가 멈춰 쌓이기만 하는 경우를 막는다(오래된 값은 버린다).
      emitted.current = [...emitted.current.slice(-19), text]
      latest.current.onEdit()
      latest.current.onChange(text)
    }
    const cells = new TableEditor({
      maxLength: () => latest.current.maxLength,
      tooLong: () => latest.current.onTooLong(),
      changed: () => emit(cells.pendingText()),
      notice: (text) => latest.current.onNotice?.(text),
      announce: (text) => latest.current.onAnnounce?.(text),
      barHeight: () => latest.current.barHeight?.() ?? 0,
    })
    tables.current = cells
    const state = EditorState.create({
      doc: latest.current.value,
      extensions: [
        history(),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage, addKeymap: false, extensions: hangulStrongEditor }),
        livePreview(),
        cells.extension,
        // 언어 칩: 커서를 그 블록의 첫 코드 줄로 옮긴 뒤 목록을 연다(목록이 커서 자리의 블록을 바꾼다).
        codeChipHandler.of((target, fenceFrom, rect) => {
          const open = target.state.doc.lineAt(fenceFrom)
          const inside = open.number < target.state.doc.lines ? target.state.doc.line(open.number + 1).from : open.to
          target.dispatch({ selection: EditorSelection.cursor(inside) })
          latest.current.onCodeChip?.(rect, fenceFrom)
        }),
        // 글자를 고르면 뜨는 서식 메뉴(서식 버튼 줄 대신)
        selectionMenu({
          run: (target, id) => {
            command(id)(target)
            target.focus()
          },
          setLine: (target, type) => {
            withState((state) => setLineType(state, type), 'input.format')(target)
            target.focus()
          },
        }),
        limit,
        // 빠르게 쳐도 메뉴가 바로 뜨고 바로 고를 수 있게 지연을 없앤다(`/표` 뒤 바로 Enter).
        Prec.highest(keymap.of((['ArrowUp', 'ArrowDown', 'Enter', 'Escape'] as const).map((key) => ({ key, run: toPicker(key) })))),
        autocompletion({ override: [slashSource(onCode)], activateOnTyping: true, activateOnTypingDelay: 0, interactionDelay: 0, icons: false, tooltipClass: () => 'cm-lp-menu', aboveCursor: false }),
        keymap.of([
          { key: 'Escape', run: () => { escaped.current = true; return false } },
          { key: 'Mod-b', run: command('bold'), preventDefault: true },
          { key: 'Mod-i', run: command('italic'), preventDefault: true },
          { key: 'Mod-e', run: command('code'), preventDefault: true },
          { key: 'Mod-k', run: command('link'), preventDefault: true },
          { key: 'Mod-Shift-s', run: command('strike'), preventDefault: true },
          { key: 'Mod-Enter', run: withState(toggleTask, 'input.toggle'), preventDefault: true },
          { key: 'Enter', run: (target) => pickPendingSlash(target, onCode) || (LIST_LINE.test(lineBeforeCaret(target)) && withState(continueList, 'input.list')(target)) || insertNewline(target) },
          { key: 'Shift-Enter', run: insertNewline },
          { key: 'Backspace', run: (target) => PREFIX_LINE.test(lineBeforeCaret(target)) && withState(unformatLine, 'delete.format')(target) },
          { key: 'Tab', run: indent(1), shift: indent(-1) },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.domEventHandlers({
          keydown(event) {
            if (event.key !== 'Escape' && event.key !== 'Tab' && event.key !== 'Shift') escaped.current = false
            return false
          },
          mousedown() {
            escaped.current = false
            return false
          },
          blur() {
            escaped.current = false
            latest.current.onBlur?.()
            return false
          },
          compositionend(_event, target) {
            // 조합 중에 최대 글자 수를 넘었으면 넘은 만큼 커서 앞에서 지우고 안내한다.
            window.setTimeout(() => {
              const over = target.state.doc.length - latest.current.maxLength
              if (over <= 0 || target.composing) return
              const { head } = target.state.selection.main
              target.dispatch({ changes: { from: Math.max(0, head - over), to: head }, annotations: external.of(true) })
              latest.current.onTooLong()
            }, 0)
            return false
          },
        }),
        // `/` 메뉴 목록의 이름(화면 낭독기)
        EditorState.phrases.of({ Completions: '서식 고르기' }),
        EditorView.inputHandler.of((target, from, to, text) => {
          if (!target.state.facet(EditorView.editable)) return false
          // `/`를 치면 바로 메뉴를 연다.
          if (text === '/') window.setTimeout(() => startCompletion(target), 0)
          // 조합을 확정하며 줄바꿈하는 Enter(Windows 한글 입력기)는 keydown이 오지 않아 여기서 받는다.
          if (text === '\n' && from === to) {
            if (latest.current.picker) return toPicker('Enter')()
            if (completionStatus(target.state) === 'active') return acceptCompletion(target)
            if (!LIST_LINE.test(target.state.doc.lineAt(from).text)) return false
            const value = target.state.doc.toString()
            const next = continueList({ value, start: from, end: to })
            if (next) return apply(target, value, next, 'input.list')
          }
          // 줄 처음 `[]` + 띄어쓰기 → 할 일
          if (text === ' ' && from === to && /^\s*\[\]$/.test(target.state.sliceDoc(target.state.doc.lineAt(from).from, from))) {
            const value = target.state.doc.toString()
            const next = taskShortcut({ value, start: from, end: to })
            if (next) return apply(target, value, next, 'input.type')
          }
          // 줄 처음 `1` + 띄어쓰기 → 번호 목록. 띄어쓰기를 먼저 따로 넣어, Ctrl+Z 한 번이면 `1 `로 돌아가게 한다.
          if (text === ' ' && from === to && from === target.state.doc.lineAt(from).to && /^[ \t]*1$/.test(target.state.doc.lineAt(from).text)) {
            target.dispatch({ ...target.state.replaceSelection(' '), userEvent: 'input.type', scrollIntoView: true })
            withState(numberShortcut, 'input.type')(target)
            return true
          }
          return false
        }),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const { head, empty } = update.state.selection.main
            latest.current.onCaret?.(head, empty)
          }
          if (!update.docChanged) return
          emit(cells.pendingText())
        }),
        editable.current.of(EditorView.editable.of(!latest.current.readOnly)),
        attributes.current.of(EditorView.contentAttributes.of({})),
      ],
    })
    const created = new EditorView({ state, parent })
    view.current = created
    const detach = cells.attach(created)
    // 개발 서버의 시험(Playwright)이 원문을 읽고 쓰는 손잡이. 운영 빌드에는 들어가지 않는다.
    if (import.meta.env.DEV) (parent as HTMLElement & { liveEditorView?: EditorView }).liveEditorView = created
    return () => {
      detach()
      created.destroy()
      view.current = null
      tables.current = null
    }
  }, [])

  // 바깥에서 값이 바뀌면(다시 불러오기 등) 편집기에 넣는다. 편집기가 보낸 값이면(늦게 도착한 앞선 값 포함) 건너뛴다.
  useEffect(() => {
    const current = view.current
    if (!current) return
    const sent = emitted.current.lastIndexOf(props.value)
    if (sent >= 0) {
      emitted.current = emitted.current.slice(sent + 1)
      return
    }
    emitted.current = []
    if (props.value === current.state.doc.toString()) return
    tables.current?.drop()
    current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: props.value }, annotations: [external.of(true), Transaction.addToHistory.of(false)] })
  }, [props.value])

  useEffect(() => {
    view.current?.dispatch({ effects: editable.current.reconfigure(EditorView.editable.of(!props.readOnly)) })
  }, [props.readOnly])

  useEffect(() => {
    const attrs: Record<string, string> = { 'aria-labelledby': props.labelledBy, spellcheck: 'false' }
    if (props.describedBy) attrs['aria-describedby'] = props.describedBy
    if (props.invalid) attrs['aria-invalid'] = 'true'
    if (props.required) attrs['aria-required'] = 'true'
    if (props.readOnly) attrs['aria-readonly'] = 'true'
    // / 메뉴에서 이어진 언어 목록: 편집 칸이 목록과 고른 항목을 가리킨다(포커스는 편집 칸에 남는다).
    if (props.picker) {
      attrs['aria-controls'] = props.picker.listId
      attrs['aria-activedescendant'] = props.picker.activeId
      attrs['aria-describedby'] = [props.describedBy, props.picker.hintId].filter(Boolean).join(' ')
    }
    view.current?.dispatch({ effects: attributes.current.reconfigure(EditorView.contentAttributes.of(attrs)) })
  }, [props.labelledBy, props.describedBy, props.invalid, props.required, props.readOnly, props.picker])

  return <div ref={host} className="cm-lp-host" data-invalid={props.invalid ? 'true' : undefined} />
}

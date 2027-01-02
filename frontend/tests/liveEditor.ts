// MEG-316 라이브 미리보기 편집기(CodeMirror 6) 시험 도우미. 편집 칸은 contenteditable이라 fill·toHaveValue를 쓸 수 없다.
// 개발 서버에서만 편집기가 감싼 요소에 달아 두는 손잡이(liveEditorView)로 원문을 읽고 쓴다(LiveEditor.tsx).
// 운영 빌드에는 손잡이가 없다. 그때는 저장 요청 본문이나 화면 글자로 확인한다.
import type { Locator, Page } from '@playwright/test'

export const editor = (page: Page, name = '본문') => page.getByRole('textbox', { name, exact: true })

type ViewLike = {
  state: { doc: { toString(): string; length: number }; selection: { main: { from: number; to: number; head: number } } }
  dispatch(spec: unknown): void
  focus(): void
}

// 편집 칸에서 fn(view, arg)를 실행한다. fn은 페이지 안에서 돌므로 바깥 변수를 쓰지 않는다.
export async function withView<T, A>(box: Locator, fn: (view: ViewLike, arg: A) => T, arg?: A): Promise<T> {
  return box.evaluate((el, [source, value]) => {
    const view = (el.closest('.cm-lp-host') as (Element & { liveEditorView?: unknown }) | null)?.liveEditorView
    if (!view) throw new Error('편집기 손잡이(liveEditorView)를 찾지 못했어요(개발 서버에서만 쓸 수 있어요).')
    return new Function('view', 'arg', `return (${source})(view, arg)`)(view, value)
  }, [fn.toString(), arg] as const) as Promise<T>
}

export const docOf = (box: Locator) => withView(box, (view) => view.state.doc.toString())

// 원문을 통째로 바꾸고 커서를 끝에 둔다(시험 준비용, 붙여넣기처럼 한 번에 넣는다).
export const setDoc = (box: Locator, text: string) => withView(box, (view, value: string) => {
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection: { anchor: value.length } })
  view.focus()
}, text)

// 원문에서 needle을 찾아 선택한다.
export const selectText = (box: Locator, needle: string) => withView(box, (view, value: string) => {
  const start = view.state.doc.toString().indexOf(value)
  view.dispatch({ selection: { anchor: start, head: start + value.length } })
  view.focus()
}, needle)

export const caretAt = (box: Locator, pos: number) => withView(box, (view, value: number) => {
  view.dispatch({ selection: { anchor: value } })
  view.focus()
}, pos)

export const caretOf = (box: Locator) => withView(box, (view) => view.state.selection.main.head)

// 편집기의 입력 처리기(EditorView.inputHandler)를 직접 부른다. 한글 입력기가 조합을 확정하며 넣는 줄바꿈처럼
// keydown 없이 들어오는 입력을 흉내 낸다(실제 입력기 확인은 사람이 한다, MEG-316 AC-10).
// 처리기가 모두 넘기면 브라우저처럼 글자를 그대로 넣는다. 처리기가 받았으면 true를 돌려준다.
export const typeWithoutKeydown = (box: Locator, text: string) => box.evaluate((el, value) => {
  type View = {
    constructor: { inputHandler: unknown }
    state: { selection: { main: { from: number; to: number } }; facet(f: unknown): Array<(...args: unknown[]) => boolean>; update(spec: unknown): unknown }
    dispatch(spec: unknown): void
  }
  const view = (el.closest('.cm-lp-host') as (Element & { liveEditorView?: View }) | null)?.liveEditorView
  if (!view) throw new Error('편집기 손잡이(liveEditorView)를 찾지 못했어요.')
  const { from, to } = view.state.selection.main
  const insert = () => view.state.update({ changes: { from, to, insert: value } })
  for (const handler of view.state.facet(view.constructor.inputHandler)) if (handler(view, from, to, value, insert)) return true
  view.dispatch({ changes: { from, to, insert: value }, selection: { anchor: from + value.length } })
  return false
}, text)

// 키보드로 글자를 친다. 띄어쓰기는 Space 키로 따로 누르고 글자 사이를 조금 띄운다.
// Playwright가 Firefox에서 한글(insertText) 바로 뒤에 보내는 띄어쓰기를 편집기가 받지 못하는 경우가 있어서다
// (2026-12-01 조사: 영문·Space 키·insertText는 정상). 실제 한글 입력기 확인은 사람이 한다(MEG-316 AC-10).
export async function typeText(page: Page, text: string) {
  const parts = text.split(' ')
  for (const [index, part] of parts.entries()) {
    if (index > 0) await page.keyboard.press('Space')
    if (part) await page.keyboard.type(part, { delay: 30 })
  }
}

export const menu = (page: Page) => page.getByRole('listbox')
// 글자를 고르면 뜨는 서식 메뉴(MEG-322: 서식 버튼 줄 대신). 버튼 이름은 「굵게 (Ctrl+B)」처럼 단축키가 붙는다.
export const selectionMenu = (page: Page) => page.getByRole('toolbar', { name: '고른 글자 서식' })
export const tool = (page: Page, name: string) => selectionMenu(page).getByRole('button', { name: new RegExp(`^${name} \\(`) })

// 「편집 / 미리보기」 전환(MEG-432). 미리보기에서는 편집 칸이 숨겨지므로, 확인한 뒤 편집으로 돌아와 이어서 친다.
export const previewOf = (page: Page) => page.getByRole('region', { name: '미리보기', exact: true })
export const switchTo = (page: Page, name: '편집' | '미리보기') =>
  page.getByRole('radiogroup', { name: '보기', exact: true }).getByRole('radio', { name, exact: true }).check()
export async function inPreview(page: Page, check: (preview: Locator) => Promise<void>, name = '본문') {
  await switchTo(page, '미리보기')
  await check(previewOf(page))
  await switchTo(page, '편집')
  await withView(editor(page, name), (view) => view.focus())
}

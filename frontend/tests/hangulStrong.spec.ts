import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { EditorState } from '@codemirror/state'
import { ensureSyntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Nodes } from 'mdast'
import { hangulStrongSyntax } from '../src/notes/hangulStrong.ts'
import { hangulStrongEditor } from '../src/operator/editor/hangulStrongEditor.ts'
import { runCommand } from '../src/operator/editor/textCommands.ts'

// MEG-430 `**출처(Origin)**는`을 학습자 화면과 편집기가 똑같이 읽는지 브라우저 없이 시험한다.
// 같은 시험 문장을 서버(backend/tests/test_glossary_spans.py)도 쓴다. 기대값의 <>는 굵게, {}는 기울임이다.
type Case = [source: string, shown: string]
const { changed, same } = JSON.parse(readFileSync(new URL('../../backend/tests/hangul_strong_cases.json', import.meta.url), 'utf8')) as { changed: Case[]; same: Case[] }

const WRAP: Record<string, [string, string]> = { strong: ['<', '>'], emphasis: ['{', '}'] }

function learner(source: string, extended = true): string {
  const show = (node: Nodes): string => {
    if (node.type === 'text') return node.value
    if (node.type === 'inlineCode') return `\`${node.value}\``
    const inner = 'children' in node ? node.children.map((child) => show(child as Nodes)).join('') : ''
    const [open, close] = WRAP[node.type] ?? ['', '']
    return open + inner + close
  }
  return show(fromMarkdown(source, { extensions: extended ? [hangulStrongSyntax] : [] }))
}

function editor(source: string, extended = true): string {
  const state = EditorState.create({ doc: source, extensions: [markdown({ base: markdownLanguage, addKeymap: false, extensions: extended ? hangulStrongEditor : [] })] })
  const out = [...source].flatMap((char) => [char, ...Array<string>(char.length - 1).fill('')])
  ensureSyntaxTree(state, source.length, 5000)!.iterate({ enter({ name, from, to }) {
    if (name === 'EmphasisMark') out.fill('', from, to)
    if (name === 'Escape') out[from] = ''
  } })
  const before = Array<string>(source.length + 1).fill('')
  const after = Array<string>(source.length + 1).fill('')
  ensureSyntaxTree(state, source.length, 5000)!.iterate({ enter({ name, from, to }) {
    const wrap = name === 'StrongEmphasis' ? WRAP.strong : name === 'Emphasis' ? WRAP.emphasis : null
    if (!wrap) return
    before[from] += wrap[0]
    after[to] = wrap[1] + after[to]
  } })
  return before.map((open, at) => after[at] + open + (out[at] ?? '')).join('')
}

test('AC-1·AC-2·AC-5 괄호·따옴표로 끝나는 굵은 글자에 한글이 붙어도 두 화면이 굵게 읽는다', () => {
  for (const [source, shown] of changed) {
    expect(learner(source), source).toBe(shown)
    expect(editor(source), source).toBe(shown)
    // 규칙이 없으면 다르게 읽는 문장인지 확인한다
    expect(learner(source, false), source).not.toBe(shown)
  }
})

test('AC-4·AC-5 글자 별표, 이스케이프, 코드, 영어 문장은 규칙을 넣기 전과 똑같이 읽는다', () => {
  for (const [source, shown] of same) {
    expect(learner(source), source).toBe(shown)
    expect(learner(source, false), source).toBe(shown)
    expect(editor(source), source).toBe(shown)
    expect(editor(source, false), source).toBe(shown)
  }
})

test('AC-4 코드 블록과 링크 주소 안의 별표는 글자다', () => {
  const block = '```\n**출처(Origin)**는\n```'
  expect(fromMarkdown(block, { extensions: [hangulStrongSyntax] }).children[0]).toMatchObject({ type: 'code', value: '**출처(Origin)**는' })
  expect(editor(block)).toBe(block)
  const link = '[글](https://example.test/**(a)**가)'
  expect(JSON.stringify(fromMarkdown(link, { extensions: [hangulStrongSyntax] }))).toBe(JSON.stringify(fromMarkdown(link)))
})

test('원문 위치가 그대로다(이모지 뒤 포함)', () => {
  const source = '😀 이것은**(출처)** 입니다 **출처(Origin)**는 😀'
  const found: string[] = []
  const visit = (node: Nodes) => {
    if (node.type === 'strong') found.push(source.slice(node.position!.start.offset, node.position!.end.offset))
    if ('children' in node) node.children.forEach((child) => visit(child as Nodes))
  }
  visit(fromMarkdown(source, { extensions: [hangulStrongSyntax] }))
  expect(found).toEqual(['**(출처)**', '**출처(Origin)**'])
})

test('AC-2 굵게 명령으로 넣은 글을 두 화면이 굵게 읽고, 한 번 더 누르면 원문으로 돌아온다', () => {
  const value = '출처(Origin)는 주소다'
  const on = runCommand('bold', { value, start: 0, end: 10 })
  expect(on.value).toBe('**출처(Origin)**는 주소다')
  expect(learner(on.value)).toBe('<출처(Origin)>는 주소다')
  expect(editor(on.value)).toBe('<출처(Origin)>는 주소다')
  expect(runCommand('bold', on).value).toBe(value)
})

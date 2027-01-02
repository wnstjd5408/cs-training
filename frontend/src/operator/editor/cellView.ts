// 쓰고 있지 않은 표 칸의 글자를 그린다(MEG-434). 학습자 화면과 같은 구문 규칙으로 읽고, 표 칸 안의 <br>만 줄바꿈으로 그린다.
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Nodes } from 'mdast'
import { hangulStrongSyntax } from '../../notes/hangulStrong.ts'
import { isBreak } from '../../notes/tableCells.ts'

// 칸 안에서는 제목·목록 같은 줄 서식이 없다.
const inlineOnly = { disable: { null: ['headingAtx', 'setextUnderline', 'list', 'blockQuote', 'codeFenced', 'codeIndented', 'thematicBreak', 'htmlFlow', 'definition'] } }
const TAGS: Partial<Record<Nodes['type'], string>> = { strong: 'strong', emphasis: 'em', inlineCode: 'code', link: 'u' }

function draw(node: Nodes, into: Node) {
  if (node.type === 'html' && isBreak(node.value)) return void into.appendChild(document.createElement('br'))
  const tag = TAGS[node.type]
  const target = tag ? into.appendChild(document.createElement(tag)) : into
  if ('children' in node) for (const child of node.children) draw(child, target)
  else if ('value' in node) target.appendChild(document.createTextNode(node.value))
  else if ('alt' in node) target.appendChild(document.createTextNode(node.alt ?? ''))
}

export function drawCell(td: HTMLElement, raw: string) {
  const text = raw.replace(/\\\|/g, '|')
  if (!/[*_`<[\]!\\&]/.test(text)) {
    td.textContent = text
    return
  }
  td.replaceChildren()
  draw(fromMarkdown(text, { extensions: [hangulStrongSyntax, inlineOnly] }), td)
}

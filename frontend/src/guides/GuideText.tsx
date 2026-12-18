// 덩어리 형식 단계 글의 표기를 그린다(MEG-328). HTML로 해석하지 않고 React 요소만 만든다.
//  **개념** → 굵게, __정의__ → 얇은 밑줄(2026-11-27 결정), 「#. 」 번호 목록, 「#- 」 앞 번호 항목의 하위 목록, 「· 」 점 목록.
import type { ReactNode } from 'react'
import { groupParagraphs } from './model.ts'
import styles from './Guide.module.css'

// 한 줄 안의 굵게·밑줄 표시를 요소로 바꾼다. 짝이 없는 표시는 글자 그대로 둔다(검사가 막는다).
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let rest = text
  let key = 0
  while (rest) {
    const a = rest.indexOf('**')
    const b = rest.indexOf('__')
    const k = a >= 0 && (b < 0 || a < b) ? a : b
    if (k < 0) break
    const mark = k === a ? '**' : '__'
    const end = rest.indexOf(mark, k + 2)
    if (end < 0) break
    if (k > 0) out.push(rest.slice(0, k))
    const inner = rest.slice(k + 2, end)
    out.push(mark === '**' ? <strong key={key++}>{inner}</strong> : <span key={key++} className={styles.definition}>{inner}</span>)
    rest = rest.slice(end + 2)
  }
  if (rest) out.push(rest)
  return out
}

// 한 줄 글. 굵게·밑줄 표시를 그린다.
export function RichText({ text }: { text: string }) {
  return <>{inline(text)}</>
}

export function Paragraphs({ paragraphs }: { paragraphs: string[] }) {
  return (
    <>
      {groupParagraphs(paragraphs).map((part, i) => {
        if ('p' in part) return <p key={i} className={styles.body}>{inline(part.p)}</p>
        if ('ul' in part) {
          return (
            <ul key={i} className={styles.textList}>
              {part.ul.map((t, j) => <li key={j}>{inline(t)}</li>)}
            </ul>
          )
        }
        return (
          <ol key={i} className={styles.textList}>
            {part.ol.map((item, j) => (
              <li key={j}>
                {inline(item.text)}
                {item.sub.length > 0 && (
                  <ul className={styles.subList}>
                    {item.sub.map((t, k) => <li key={k}>{inline(t)}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        )
      })}
    </>
  )
}

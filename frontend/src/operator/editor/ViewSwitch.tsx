// 「편집 / 미리보기」 전환(MEG-432, 캔버스 F5-1b-v4-*). 노트는 저장 막대에, 사전 설명은 이름 줄 오른쪽에 둔다.
import { useId } from 'react'
import type { KeyboardEvent } from 'react'
import type { EditorMode, EditorModeControl } from './useEditorMode.ts'
import styles from './MarkdownEditor.module.css'

const VIEWS: ReadonlyArray<{ id: EditorMode; label: string }> = [
  { id: 'edit', label: '편집' },
  { id: 'preview', label: '미리보기' },
]

// 폼 안의 라디오에서 Enter를 누르면 폼이 제출된다. 보기를 바꾸려다 저장되지 않게 막는다.
function ignoreEnter(event: KeyboardEvent) {
  if (event.key === 'Enter') event.preventDefault()
}

export function ViewSwitch({ mode, request }: Pick<EditorModeControl, 'mode' | 'request'>) {
  const name = useId()
  return (
    <div role="radiogroup" aria-label="보기" className={styles.switch}>
      {VIEWS.map((view) => (
        <label key={view.id} className={styles.switchItem}>
          <input type="radio" name={name} checked={mode === view.id} onChange={() => request(view.id)} onKeyDown={ignoreEnter} />
          {view.label}
        </label>
      ))}
    </div>
  )
}

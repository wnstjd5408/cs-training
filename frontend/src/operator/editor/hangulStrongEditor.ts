import { InlineContext } from '@lezer/markdown'
import type { MarkdownConfig } from '@lezer/markdown'
import { hangulStrong } from '../../notes/hangulStrong.ts'

const STAR = 42

// 편집기도 학습자 화면과 같은 규칙으로 굵게를 읽는다(MEG-430). 규칙이 걸리지 않는 별은 원래 강조 구문에 넘긴다.
// `**`와 `***`을 섞어 겹친 글은 편집기 부품(lezer)이 짝을 다르게 맞춰 화면과 다를 수 있다. 이 규칙과 상관없이 원래 있던 차이다.
export const hangulStrongEditor: MarkdownConfig = {
  parseInline: [{
    name: 'HangulStrong',
    before: 'Emphasis',
    parse(cx, next, start) {
      if (next !== STAR) return -1
      let end = start + 1
      while (cx.char(end) === STAR) end += 1
      const before = cx.slice(start - 1, start)
      const after = cx.slice(end, end + 1)
      const { open, close } = hangulStrong(before, after, end - start)
      if (!open && !close) return -1
      // 한쪽이 문장 부호, 다른 쪽이 글자라 CommonMark가 이미 허용하는 방향은 부호가 바깥인 쪽 하나다.
      // 열기만 더해질 때는 닫기가, 닫기만 더해질 때는 열기가 원래 된다. 그래서 둘 다 된다.
      return cx.addDelimiter(InlineContext.emphasisAsterisk, start, end, true, true)
    },
  }],
}

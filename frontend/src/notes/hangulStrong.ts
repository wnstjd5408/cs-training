import { attention } from 'micromark-core-commonmark'
import type { Code, Construct, Extension, Token } from 'micromark-util-types'

// 굵게(`**`)와 한글 조사(MEG-430). CommonMark는 `**출처(Origin)**는`의 닫는 `**`를 강조로 보지 않는다.
// 바로 안쪽이 문장 부호이고 바로 바깥이 글자이기 때문이다. 띄어 쓰는 영어에 맞춘 규칙이라 조사가 붙는 한글에는 맞지 않는다.
// 그래서 바깥 글자가 한글일 때만 열고 닫게 한다. 글자 별표(`단가(원)*수량(개)*할인율`)와 헷갈리지 않게 굵게로 쓰는 별 두세 개일 때만이다.
// 같은 규칙을 편집기(operator/editor/hangulStrongEditor.ts)와 서버(backend/app/glossary_spans.py)도 쓴다.
// 글자로 쓴 `)**한글`이 한 문단에 두 번 나오면 굵게와 구별할 수 없어 짝이 된다(`금액(원)**은 … 합계(원)**은`). 코드로 쓰거나 `\*`로 적으면 글자로 남는다.
// 셋이 어긋나면 용어 밑줄이 밀리므로 함께 고친다. 셋 모두 backend/tests/hangul_strong_cases.json으로 시험한다.
// 차례로 자모, 호환 자모, 자모 확장-A, 음절과 자모 확장-B, 반각 자모
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff\uffa0-\uffdc]/
const PUNCTUATION = /[\p{P}\p{S}]/u

// 별 묶음의 앞뒤 글자로, CommonMark에 더해 열거나 닫을 수 있는지 정한다.
export function hangulStrong(before: string, after: string, length: number): { open: boolean; close: boolean } {
  if (length !== 2 && length !== 3) return { open: false, close: false }
  return { open: HANGUL.test(before) && PUNCTUATION.test(after), close: PUNCTUATION.test(before) && HANGUL.test(after) }
}

// 줄바꿈 같은 가상 문자(음수)와 글 끝(null)은 글자가 아니다.
const charOf = (code: Code) => (code === null || code < 0 ? '' : String.fromCharCode(code))

// 원래 강조 구문을 그대로 돌리고, 끝난 별 묶음에 열기·닫기만 더한다.
const strong: Construct = {
  ...attention,
  tokenize(effects, ok, nok) {
    const before = charOf(this.previous)
    let run: Token | undefined
    return attention.tokenize.call(this, {
      ...effects,
      exit(type) {
        run = effects.exit(type)
        return run
      },
    }, (code) => {
      if (run) {
        const { open, close } = hangulStrong(before, charOf(code), run.end.offset - run.start.offset)
        if (open) run._open = true
        if (close) run._close = true
      }
      return ok(code)
    }, nok)
  },
}

export const hangulStrongSyntax: Extension = { text: { 42: strong } }

import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { error, question, Q, quizServer, review, UDP } from './quizServer.ts'

// 떠올려 보기 퀴즈(MEG-425). 실제 브라우저 fetch 경로에 합성 HTTP 응답(quizServer.ts)을 준다.
// 실제 백엔드·DB·Bedrock은 확인하지 못한다.

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' })
const option = (page: Page, label: string) => page.getByRole('button', { name: new RegExp(`^${label}`) })
const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true })
const answer = (page: Page) => page.getByLabel('내 답')
const reply = (page: Page) => page.getByLabel('꼬리 질문에 대한 답')
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
const TODAY = 'POST /api/quiz/today'

for (const width of [390, 1440]) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('AC-1·AC-3·AC-7·AC-8 답을 쓰지 않고 한 문제씩 설명을 보고 고른 뒤 마친다', async ({ page }) => {
      const api = await quizServer(page, { items: [question(51, { question: Q, term: UDP, usage_note: '합성 쓰이는 곳', pitfall_note: '합성 헷갈림' }), question(52)] })
      await page.goto('/quiz')
      await expect(heading(page, Q)).toBeVisible()
      await expect(heading(page, '합성 질문 52')).toBeHidden() // 한 번에 한 문제
      await expect(page.getByText('2문제 중 1번째')).toBeVisible()
      await expect(page.getByText('합성 핵심 51')).toHaveCount(0)
      await expect(button(page, '이전 문제')).toHaveCount(0)
      await expect(page.getByText(/난이도|정답률|점수/)).toHaveCount(0)

      await button(page, '설명 보기').click()
      await expect(heading(page, '답의 핵심')).toBeFocused()
      for (const text of ['합성 핵심 51', '합성 이유 51', '합성 쓰이는 곳', '합성 헷갈림']) await expect(page.getByText(text, { exact: true })).toBeVisible()
      for (const name of ['이유', '쓰이는 곳', '헷갈리기 쉬운 점']) await expect(heading(page, name)).toBeVisible()
      await expect(button(page, '꼬리 질문 받기')).toHaveCount(0) // 답을 쓰지 않았다
      await expect(page.getByText(/난이도|정답률|점수/)).toHaveCount(0)
      expect(await fits(page)).toBe(true)

      await option(page, '다시 볼래요').click()
      await expect(heading(page, '합성 질문 52')).toBeFocused()
      await expect(page.getByText('2문제 중 2번째')).toBeVisible()
      await button(page, '설명 보기').click()
      // 없는 항목은 제목도 보이지 않는다
      await expect(heading(page, '쓰이는 곳')).toHaveCount(0)
      await option(page, '설명할 수 있어요').click()

      await expect(heading(page, '오늘 퀴즈를 마쳤어요')).toBeFocused()
      await expect(page.getByText('다시 볼 용어 1개는 아래 날짜부터 다시 나와요.')).toBeVisible()
      await expect(page.getByText('다시 볼래요 · 1월 6일부터 다시 나와요')).toBeVisible()
      await expect(page.getByText(/난이도|정답률|점수/)).toHaveCount(0)
      expect(await fits(page)).toBe(true)
      expect(api.bodies).toEqual([{ rating: 'review_again' }, { rating: 'can_explain' }])

      // 돌아와서 바꿀 수 있다
      await button(page, '이전 문제').click()
      await expect(option(page, '설명할 수 있어요')).toHaveAttribute('aria-pressed', 'true')
      await option(page, '헷갈려요').click()
      await expect(page.getByText('헷갈려요 · 1월 9일부터 다시 나와요')).toBeVisible()
    })

    test('AC-2 답을 쓰면 내 답과 설명, 꼬리 질문 두 개까지 이어진다', async ({ page }) => {
      const api = await quizServer(page, { items: [question(51)] })
      await page.goto('/quiz')
      await button(page, '적어 보기').click()
      await expect(answer(page)).toBeFocused()
      await answer(page).fill('내가 쓴 답')
      await button(page, '제출하고 설명 보기').click()
      await expect(heading(page, '답의 핵심')).toBeFocused()
      await expect(page.getByText('내가 쓴 답', { exact: true })).toBeVisible()
      await button(page, '꼬리 질문 받기').click()
      await expect(heading(page, '합성 꼬리 질문 1')).toBeFocused()
      await reply(page).fill('꼬리 답 1')
      await button(page, '답 저장').click()
      await button(page, '꼬리 질문 하나 더 받기').click()
      await expect(heading(page, '합성 꼬리 질문 2')).toBeFocused()
      await reply(page).fill('꼬리 답 2')
      await button(page, '답 저장').click()
      await expect(heading(page, '합성 꼬리 질문 2')).toBeFocused()
      await expect(page.getByText('꼬리 답 2', { exact: true })).toBeVisible()
      await expect(button(page, /꼬리 질문 (받기|하나 더)/)).toHaveCount(0)
      await button(page, '위로 가서 고르기').click()
      await expect(heading(page, '스스로 설명할 수 있나요?')).toBeFocused()
      expect(await fits(page)).toBe(true)
      expect(api.bodies).toEqual([{ answer: '내가 쓴 답' }, { answer: '꼬리 답 1' }, { answer: '꼬리 답 2' }])

      // 다시 열면 마친 화면이고, 이전 문제로 가면 답이 그대로다
      await page.reload()
      await button(page, '이전 문제').click()
      await expect(page.getByText('내가 쓴 답', { exact: true })).toBeVisible()
      await expect(page.getByText('답을 저장했어요.')).toHaveCount(2)
    })

    test('AC-5 다시 볼 문제를 목록에서 열고, 고르고, 뺀다', async ({ page }) => {
      const api = await quizServer(page, { reviews: [review(61), review(62, { skipped: true }), review(63, { rating: 'confused' })] })
      await page.goto('/quiz?tab=review')
      await expect(page.getByText('다시 볼 문제 3개')).toBeVisible()
      await expect(page.getByText('고르지 않고 넘겼어요 · 1월 6일부터 다시 나와요')).toBeVisible()
      expect(api.count(TODAY)).toBe(0) // 목록만 보러 와서는 새 문제를 만들지 않는다
      expect(await fits(page)).toBe(true)

      await page.getByRole('link', { name: '합성 질문 61 지금 보기' }).click()
      await expect(heading(page, '합성 질문 61')).toBeFocused()
      await expect(page.getByText('처음 낸 답')).toHaveCount(0) // 처음 쓴 답은 설명을 열기 전까지 감춘다
      await button(page, '적어 보기').click()
      await page.getByLabel('떠올린 답').fill('이번 답')
      await button(page, '설명 보기').click()
      await expect(page.getByText('처음 쓴 답 · 1월 1일')).toBeVisible()
      await expect(page.getByText('이번에 쓴 답 · 저장하지 않아요')).toBeVisible()
      await expect(button(page, '꼬리 질문 받기')).toHaveCount(0)
      expect(await fits(page)).toBe(true)
      await option(page, '설명할 수 있어요').click()
      await expect(page.getByText('다시 볼 문제 2개')).toBeFocused()
      await expect(heading(page, '합성 질문 61')).toHaveCount(0)
      expect(api.bodies).toEqual([{ rating: 'can_explain' }]) // 이번에 쓴 답은 보내지 않는다

      api.fail['DELETE /api/quiz/reviews/62'] = (route) => route.fulfill(error(503, 'service_unavailable'))
      await button(page, '합성 질문 62 목록에서 빼기').click()
      await expect(page.getByRole('alert')).toContainText('목록에서 빼지 못했어요')
      await expect(page.getByText('다시 볼 문제 2개')).toBeVisible()
      delete api.fail['DELETE /api/quiz/reviews/62']
      await button(page, '합성 질문 62 다시 빼기').click()
      await expect(page.getByText('다시 볼 문제 1개')).toBeFocused()

      // 다시 고르면 목록의 결과와 날짜가 바뀐다
      await page.getByRole('link', { name: '합성 질문 63 지금 보기' }).click()
      await button(page, '설명 보기').click()
      await option(page, '헷갈려요').click()
      await expect(page.getByText('헷갈려요 · 1월 9일부터 다시 나와요')).toBeVisible()
      await button(page, '합성 질문 63 목록에서 빼기').click()
      await expect(heading(page, '다시 볼 문제가 없어요')).toBeFocused()
    })
  })
}

test('AC-4 설명을 보지 않은 첫 문제부터 이어지고, 남은 문제가 있으면 마무리에서 알린다', async ({ page }) => {
  await quizServer(page, { items: [question(51, { revealed: true }), question(52), question(53)] })
  await page.goto('/quiz')
  await expect(page.getByText('3문제 중 2번째')).toBeVisible()
  await button(page, '다음 문제').click() // 안 보고 넘긴다
  await button(page, '설명 보기').click()
  await button(page, '마치기').click()
  await expect(heading(page, '아직 설명을 보지 않은 문제가 1개 있어요')).toBeFocused()
  await button(page, '이어서 보기').click()
  await expect(heading(page, '합성 질문 52')).toBeFocused()
  await page.reload()
  await expect(page.getByText('3문제 중 2번째')).toBeVisible()
})

test('AC-3 고른 결과를 저장하지 못하면 문제와 쓴 글이 남고, 다시 고를 수 있다', async ({ page }) => {
  const api = await quizServer(page)
  api.fail['PUT /api/quiz/items/51/rating'] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('쓴 답')
  await button(page, '제출하고 설명 보기').click()
  await option(page, '헷갈려요').click()
  await expect(page.getByRole('alert')).toContainText("오류: '헷갈려요'를 저장하지 못했어요")
  await expect(page.getByText('쓴 답', { exact: true })).toBeVisible()
  await expect(option(page, '헷갈려요')).toHaveAttribute('aria-pressed', 'false')
  delete api.fail['PUT /api/quiz/items/51/rating']
  await option(page, '헷갈려요').click()
  await expect(heading(page, '합성 질문 52')).toBeVisible()
})

test('꼬리 질문에 쓰던 답은 넘어갈 때 저장하고, 저장하지 못하면 넘어가지 않는다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(51, { revealed: true, answered: true, your_answer: '답', followups: [{ seq: 1, question: '합성 꼬리 질문 1', answered: false }] }), question(52)] })
  const save = 'PUT /api/quiz/items/51/followups/1/answer'
  await page.goto('/quiz')
  await button(page, '이전 문제').click()
  await reply(page).fill('쓰던 꼬리 답')
  api.fail[save] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await button(page, '다음 문제').click()
  await expect(page.getByRole('alert')).toContainText('꼬리 질문의 답을 저장하지 못했어요')
  await expect(reply(page)).toHaveValue('쓰던 꼬리 답')
  await option(page, '다시 볼래요').click()
  await expect(page.getByRole('alert')).toBeVisible()
  expect(api.count('PUT /api/quiz/items/51/rating')).toBe(0) // 답을 저장하지 못했으면 고른 결과도 보내지 않는다
  delete api.fail[save]
  await button(page, '다음 문제').click()
  await expect(heading(page, '합성 질문 52')).toBeVisible()
  expect(api.bodies.at(-1)).toEqual({ answer: '쓰던 꼬리 답' })
})

test('다른 문제로 갔다 와도 쓰던 답이 남는다', async ({ page }) => {
  await quizServer(page)
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('쓰던 답')
  await button(page, '다음 문제').click()
  await button(page, '이전 문제').click()
  await expect(answer(page)).toHaveValue('쓰던 답')
  await page.getByRole('link', { name: '다시 볼 문제', exact: true }).click()
  await expect(heading(page, '다시 볼 문제가 없어요')).toBeVisible()
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(answer(page)).toHaveValue('쓰던 답')
})

test('쓰던 글이 있는 채 안 쓰고 설명을 보면 저장하지 않고 나란히 보인다', async ({ page }) => {
  const api = await quizServer(page)
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('저장하지 않을 답')
  await button(page, '안 쓰고 설명 보기').click()
  await expect(page.getByText('이번에 쓴 답 · 저장하지 않아요')).toBeVisible()
  await expect(page.getByText('저장하지 않을 답', { exact: true })).toBeVisible()
  expect(api.bodies).toEqual([])
})

test('공백·1001자는 보내지 않고, 900자부터 글자 수를 보이며, 처리 중에는 한 번만 보낸다', async ({ page }) => {
  const api = await quizServer(page)
  const call = 'POST /api/quiz/items/51/answer'
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('   ')
  await button(page, '제출하고 설명 보기').click()
  await expect(page.getByText('답을 1~1,000자로 써 주세요.')).toBeVisible()
  await expect(answer(page)).toBeFocused()
  await answer(page).fill('가'.repeat(899))
  await expect(page.getByText('/1,000자')).toHaveCount(0)
  await answer(page).fill('가'.repeat(932))
  await expect(page.getByText('932/1,000자')).toBeVisible()
  await answer(page).fill('가'.repeat(1001))
  await button(page, '제출하고 설명 보기').click()
  await expect(page.getByText('답을 1~1,000자로 써 주세요.')).toBeVisible()
  expect(api.count(call)).toBe(0)

  api.fail[call] = async (route) => { await held; await route.fulfill(error(503, 'service_unavailable')) }
  await answer(page).fill('합성 답변')
  await button(page, '제출하고 설명 보기').dblclick()
  await expect.poll(() => api.count(call)).toBe(1)
  await expect(button(page, '제출하고 설명 보기')).toHaveAttribute('aria-disabled', 'true')
  release()
  await expect(page.getByRole('alert')).toContainText('답을 저장하지 못했어요')
  await expect(answer(page)).toHaveValue('합성 답변')
  await expect(button(page, '다시 제출')).toBeVisible()
  await button(page, '저장하지 않고 설명 보기').click()
  await expect(heading(page, '답의 핵심')).toBeVisible()
  expect(api.count(call)).toBe(1)
})

for (const [status, code, detail, message, reload] of [
  [404, 'not_found', undefined, '이 문제를 찾을 수 없어요', true],
  [409, 'conflict', 'already_answered', '이미 다른 답이 저장되어 있어요', true],
  [422, 'validation_failed', undefined, '답은 1~1,000자로', false],
  [429, 'rate_limited', undefined, '요청이 많아요', false],
] as const) test(`E12 오류 ${code}/${detail ?? ''}`, async ({ page }) => {
  const api = await quizServer(page)
  api.fail['POST /api/quiz/items/51/answer'] = (route) => route.fulfill(error(status, code, detail, 60))
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('합성 답변')
  await button(page, '제출하고 설명 보기').click()
  await expect(page.getByRole('alert')).toContainText(message)
  await expect(page.getByText('Synthetic')).toHaveCount(0) // 서버의 영어 message는 보이지 않는다
  await expect(button(page, '퀴즈 다시 불러오기')).toHaveCount(reload ? 1 : 0)
  if (status === 429) await expect(button(page, '다시 제출')).toHaveAttribute('aria-disabled', 'true')
})

test('다른 창에서 설명을 먼저 봤으면 쓴 답을 두고 설명을 보여 준다', async ({ page }) => {
  const api = await quizServer(page)
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('늦게 낸 답')
  api.items[0].revealed = true
  await button(page, '제출하고 설명 보기').click()
  await expect(heading(page, '답의 핵심')).toBeVisible()
  await expect(page.getByText('이번에 쓴 답 · 저장하지 않아요')).toBeVisible()
  await expect(page.getByText('늦게 낸 답', { exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('설명을 불러오지 못하면 문제가 남고 다시 시도할 수 있다', async ({ page }) => {
  const api = await quizServer(page)
  api.fail['POST /api/quiz/items/51/reveal'] = (route) => route.abort()
  await page.goto('/quiz')
  await button(page, '설명 보기').click()
  await expect(page.getByRole('alert')).toContainText('설명을 불러오지 못했어요')
  await expect(heading(page, '합성 질문 51')).toBeVisible()
  delete api.fail['POST /api/quiz/items/51/reveal']
  await button(page, '다시 시도').click()
  await expect(heading(page, '답의 핵심')).toBeVisible()
})

test('고를 때 reveal_first를 받으면 그 문제만 설명 전으로 돌리고 알린다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(51, { revealed: true }), question(52)] })
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('둘째에 쓰던 답')
  await button(page, '이전 문제').click()
  api.items[0].revealed = false
  await option(page, '다시 볼래요').click()
  await expect(page.getByRole('alert')).toContainText("'다시 볼래요'를 저장하지 못했어요")
  await button(page, '설명 보기').click()
  await expect(heading(page, '답의 핵심')).toBeVisible()
  await button(page, '다음 문제').click()
  await expect(answer(page)).toHaveValue('둘째에 쓰던 답')
  expect(api.count(TODAY)).toBe(1)
})

test('꼬리 질문에 다른 창에서 이미 답했으면 쓴 글을 보여 주고 넘어갈 수 있다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(51, { revealed: true, answered: true, your_answer: '답', followups: [{ seq: 1, question: '합성 꼬리 질문 1', answered: false }] }), question(52)] })
  api.fail['PUT /api/quiz/items/51/followups/1/answer'] = (route) => route.fulfill(error(409, 'conflict', 'already_answered'))
  await page.goto('/quiz')
  await button(page, '이전 문제').click()
  await reply(page).fill('늦은 꼬리 답')
  await option(page, '다시 볼래요').click()
  await expect(page.getByRole('alert')).toContainText('이미 다른 답이 저장되어 있어요')
  await expect(page.getByText('늦은 꼬리 답', { exact: true })).toBeVisible()
  await option(page, '다시 볼래요').click()
  await expect(heading(page, '합성 질문 52')).toBeVisible()
  expect(api.count('PUT /api/quiz/items/51/followups/1/answer')).toBe(1)
})

test('답은 저장됐지만 응답을 못 받았어도 설명을 보면 꼬리 질문을 받을 수 있다', async ({ page }) => {
  const api = await quizServer(page)
  api.fail['POST /api/quiz/items/51/answer'] = (route) => {
    Object.assign(api.items[0], { revealed: true, answered: true, your_answer: '저장된 답', answered_on: '2027-01-04' })
    return route.abort()
  }
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('저장된 답')
  await button(page, '제출하고 설명 보기').click()
  await button(page, '저장하지 않고 설명 보기').click()
  await expect(page.getByText('저장된 답', { exact: true })).toHaveCount(1)
  await expect(button(page, '꼬리 질문 받기')).toBeVisible()
})

test('다음 문제를 빠르게 두 번 눌러도 한 문제만 넘어간다', async ({ page }) => {
  await quizServer(page, { items: [question(51), question(52), question(53)] })
  await page.goto('/quiz')
  await button(page, '다음 문제').dblclick()
  await expect(page.getByText('3문제 중 2번째')).toBeVisible()
  await button(page, '다음 문제').click()
  await expect(page.getByText('3문제 중 3번째')).toBeVisible()
})

test('목록에서 빼기를 빠르게 두 번 눌러도 다른 문제는 빠지지 않는다', async ({ page }) => {
  const api = await quizServer(page, { reviews: [review(61), review(62), review(63)] })
  const deletes = () => api.calls.filter((call) => call.startsWith('DELETE'))
  // 첫 요청이 끝나 목록이 바뀐 뒤에 같은 자리에서 두 번째 클릭이 온다
  const twice = async (target: ReturnType<typeof button>, settled: () => Promise<void>) => {
    await target.hover() // 자리가 멈출 때까지 기다린다
    await page.mouse.down()
    await page.mouse.up()
    await settled()
    await page.mouse.down({ clickCount: 2 })
    await page.mouse.up({ clickCount: 2 })
  }
  await page.goto('/quiz?tab=review')
  await expect(page.getByText('다시 볼 문제 3개')).toBeVisible()
  await page.evaluate(() => document.fonts.ready) // 글꼴이 늦게 적용되면 목록이 밀려 클릭이 빗나간다
  await twice(button(page, '합성 질문 61 목록에서 빼기'), () => expect(page.getByText('다시 볼 문제 2개')).toBeVisible())
  await expect(button(page, '합성 질문 62 목록에서 빼기')).toHaveAttribute('aria-disabled', 'false')
  expect(deletes()).toEqual(['DELETE /api/quiz/reviews/61'])
})

test('늦게 온 빼기 응답은 그사이 옮긴 포커스를 되돌리지 않는다', async ({ page }) => {
  const api = await quizServer(page, { reviews: [review(61), review(62)] })
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  api.fail['DELETE /api/quiz/reviews/61'] = async (route) => { await held; await route.fulfill({ json: { item_id: 61 } }) }
  await page.goto('/quiz?tab=review')
  await button(page, '합성 질문 61 목록에서 빼기').click()
  const next = page.getByRole('link', { name: '합성 질문 62 지금 보기' })
  await next.focus()
  release()
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
  await expect(next).toBeFocused()
})

test('목록을 다시 불러와도 포커스가 사라지지 않는다', async ({ page }) => {
  const api = await quizServer(page, { reviews: [review(61)] })
  api.fail['GET /api/quiz/reviews'] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await page.goto('/quiz?tab=review')
  await button(page, '다시 시도').focus()
  delete api.fail['GET /api/quiz/reviews']
  await page.keyboard.press('Enter')
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false)
})

test('늦게 온 빼기 응답은 그사이 연 문제에 쓰던 자리를 빼앗지 않는다', async ({ page }) => {
  const api = await quizServer(page, { reviews: [review(61), review(62)] })
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  api.fail['DELETE /api/quiz/reviews/61'] = async (route) => { await held; await route.fulfill({ json: { item_id: 61 } }) }
  await page.goto('/quiz?tab=review')
  await button(page, '합성 질문 61 목록에서 빼기').click()
  await page.getByRole('link', { name: '합성 질문 62 지금 보기' }).click()
  await button(page, '적어 보기').click()
  const draft = page.getByLabel('떠올린 답')
  await draft.pressSequentially('앞')
  const response = page.waitForResponse((each) => each.url().endsWith('/reviews/61'))
  release()
  await (await response).finished()
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(draft).toBeFocused()
  await page.keyboard.type('뒤')
  await expect(draft).toHaveValue('앞뒤')
  api.reviews = api.reviews.filter((each) => each.id !== 61)
  await page.getByRole('link', { name: '다시 볼 문제 목록' }).click()
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
})

test('퀴즈를 다시 불러와도 보던 문제로 돌아온다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(51, { revealed: true, answered: true, your_answer: '답', followups: [{ seq: 1, question: '합성 꼬리 질문 1', answered: true }] }), question(52)] })
  api.fail['POST /api/quiz/items/51/followups'] = (route) => route.fulfill(error(409, 'conflict', 'followup_limit_reached'))
  await page.goto('/quiz')
  await button(page, '이전 문제').click()
  await button(page, '꼬리 질문 하나 더 받기').click()
  await expect(page.getByRole('alert')).toBeFocused() // 누른 버튼이 사라졌다
  api.items[0].followups.push({ seq: 2, question: '합성 꼬리 질문 2', answered: false })
  await button(page, '퀴즈 다시 불러오기').click()
  await expect(heading(page, '합성 꼬리 질문 2')).toBeVisible()
  await expect(page.getByText('2문제 중 1번째')).toBeVisible()
})

test('퀴즈를 다시 불러와도 다른 문제에 쓰던 글과 저장하지 못한 답이 남는다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(51), question(52)] })
  await page.goto('/quiz')
  await button(page, '다음 문제').click()
  await button(page, '적어 보기').click()
  const shown = () => answer(page).filter({ visible: true }) // 다른 문제는 숨겨 둔 채 그려져 있다
  await shown().fill('둘째 문제에 쓰던 글')
  await button(page, '이전 문제').click()
  await button(page, '적어 보기').click()
  await shown().fill('이 창에서 쓴 답')
  // 다른 창에서 먼저 답했다
  api.fail['POST /api/quiz/items/51/answer'] = (route) => route.fulfill(error(409, 'conflict', 'already_answered'))
  await button(page, '제출하고 설명 보기').click()
  await expect(page.getByRole('alert')).toContainText('쓴 답은 그대로 있어요.')
  Object.assign(api.items[0], { revealed: true, answered: true, your_answer: '다른 창의 답', answered_on: '2027-01-04' })
  await button(page, '퀴즈 다시 불러오기').click()
  await expect(page.getByText('다른 창의 답', { exact: true })).toBeVisible()
  await expect(page.getByText('이 창에서 쓴 답', { exact: true })).toBeVisible()
  await button(page, '다음 문제').click()
  await expect(shown()).toHaveValue('둘째 문제에 쓰던 글')
})

test('퀴즈를 다시 불러와도 꼬리 질문에 쓰던 답이 남고, 그사이 답한 질문이면 다음 질문에 붙지 않는다', async ({ page }) => {
  const asked = (answered: boolean) => ({ seq: 1, question: '합성 꼬리 질문 1', answered })
  const api = await quizServer(page, { items: [question(51, { revealed: true, answered: true, your_answer: '답', followups: [asked(false)] }), question(52)] })
  await page.goto('/quiz')
  await button(page, '이전 문제').click()
  const reply = page.getByLabel('꼬리 질문에 대한 답')
  await reply.fill('쓰던 꼬리 답')
  api.fail['POST /api/quiz/items/51/rating'] = api.fail['PUT /api/quiz/items/51/followups/1/answer'] = (route) => route.fulfill(error(404, 'not_found'))
  await button(page, '답 저장').click()
  await button(page, '퀴즈 다시 불러오기').click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(reply).toHaveValue('쓰던 꼬리 답')
  await button(page, '답 저장').click()
  api.items[0].followups = [asked(true), { seq: 2, question: '합성 꼬리 질문 2', answered: false }]
  await button(page, '퀴즈 다시 불러오기').click()
  await expect(heading(page, '합성 꼬리 질문 2')).toBeVisible()
  await expect(reply).toHaveValue('')
  await expect(page.getByText('쓰던 꼬리 답', { exact: true })).toBeVisible() // 저장하지 못한 답은 그 질문에 남는다
})

test('쓰던 오류 신고는 설명을 열어도 남고, 신고 화면의 글은 왼쪽에서 시작한다', async ({ page }) => {
  await quizServer(page)
  await page.goto('/quiz')
  await button(page, '문제 오류 신고').click()
  const sheet = page.getByRole('dialog', { name: '오류 신고' })
  await sheet.getByLabel('신고 내용').fill('쓰던 신고')
  expect(await sheet.getByRole('heading').evaluate((element) => getComputedStyle(element).textAlign)).toMatch(/start|left/)
  await page.keyboard.press('Escape')
  await button(page, '설명 보기').click()
  await button(page, '문제 오류 신고').click()
  await expect(sheet.getByLabel('신고 내용')).toHaveValue('쓰던 신고')
})

for (const [status, code, detail, message, again] of [
  [409, 'conflict', 'in_progress', '꼬리 질문을 만드는 중이에요', 'wait'],
  [409, 'conflict', 'followup_limit_reached', '문제마다 2개까지', 'none'],
  [429, 'ai_limit_reached', undefined, 'AI 사용 한도가 찼어요', 'none'],
  [502, 'ai_unavailable', undefined, '꼬리 질문을 받지 못했어요', 'now'],
] as const) test(`E13 오류 ${code}/${detail ?? ''}`, async ({ page }) => {
  const api = await quizServer(page, { items: [question(51, { revealed: true, answered: true, your_answer: '답' })] })
  const call = 'POST /api/quiz/items/51/followups'
  api.fail[call] = (route) => route.fulfill(error(status, code, detail, 60))
  await page.goto('/quiz')
  await button(page, '이전 문제').click()
  await button(page, '꼬리 질문 받기').click()
  await expect(page.getByRole('alert')).toContainText(message)
  expect(api.count(call)).toBe(1)
  if (again === 'none') await expect(button(page, '다시 시도')).toHaveCount(0)
  else if (again === 'wait') await expect(button(page, '다시 시도')).toHaveAttribute('aria-disabled', 'true')
  else await expect(button(page, '다시 시도')).not.toHaveAttribute('aria-disabled', 'true')
})

for (const [name, call, act] of [
  ['설명 보기', 'POST /api/quiz/items/51/reveal', (page: Page) => button(page, '설명 보기').click()],
  ['답 제출', 'POST /api/quiz/items/51/answer', async (page: Page) => { await button(page, '적어 보기').click(); await answer(page).fill('답'); await button(page, '제출하고 설명 보기').click() }],
] as const) {
  test(`${name}: 401은 로그인 안내를 연다`, async ({ page }) => {
    const api = await quizServer(page)
    api.fail[call] = (route) => route.fulfill(error(401, 'login_required'))
    await page.goto('/quiz')
    await act(page)
    await expect(page.getByRole('dialog', { name: '로그인이 필요해요' })).toBeVisible()
  })

  test(`${name}: 화면을 떠난 뒤 온 401은 로그인 안내를 열지 않는다`, async ({ page }) => {
    const api = await quizServer(page)
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    api.fail[call] = async (route) => { await held; await route.fulfill(error(401, 'login_required')) }
    await page.goto('/quiz')
    await act(page)
    await expect.poll(() => api.count(call)).toBe(1)
    await page.getByRole('link', { name: '목록', exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(heading(page, '합성 질문 51')).toHaveCount(0)
    const response = page.waitForResponse(`**${call.split(' ')[1]}`)
    release()
    await (await response).finished()
    // 응답이 온 뒤 앱이 그릴 틈을 주고 나서 안내가 없는지 본다
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await expect(page.getByRole('dialog', { name: '로그인이 필요해요' })).toHaveCount(0)
  })
}

test('계정이 바뀌면 앞 계정의 늦은 응답과 쓰던 글을 보이지 않는다', async ({ page }) => {
  const api = await quizServer(page)
  const call = 'POST /api/quiz/items/51/answer'
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  api.fail[call] = async (route) => { await held; await route.fulfill({ json: { item_id: 51, correct_answer: '옛 계정 정답', explanation: '옛 계정 해설', your_answer: '옛 답', answered_on: '2027-01-04', can_request_followup: true, followups_remaining: 2 } }) }
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await answer(page).fill('옛 답')
  await button(page, '제출하고 설명 보기').click()
  await expect.poll(() => api.count(call)).toBe(1)
  // 새 계정으로 같은 번호의 문제를 연 뒤에 앞 계정의 응답이 온다
  await page.evaluate(async () => {
    const { startNewSession } = await import('/src/auth/sessionGeneration.ts')
    startNewSession()
    for (const path of ['/', '/quiz']) {
      history.pushState({}, '', path)
      dispatchEvent(new PopStateEvent('popstate'))
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  })
  await button(page, '적어 보기').click()
  await expect(answer(page)).toHaveValue('')
  const response = page.waitForResponse('**/api/quiz/items/51/answer')
  release()
  await (await response).finished()
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(page.getByText('옛 계정 정답')).toHaveCount(0)
  await expect(button(page, '제출하고 설명 보기')).toBeVisible()
})

test('AC-6 8시 30분 전: 어제 문제를 이어서 풀고, 마치면 오늘 문제의 시각을 알린다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(51)] })
  api.carriedOver = true
  await page.goto('/quiz')
  await expect(page.getByText('어제 끝내지 않은 문제예요. 오늘 문제는 아침 8시 30분부터 볼 수 있어요.')).toBeVisible()
  await button(page, '설명 보기').click()
  await option(page, '다시 볼래요').click()
  await expect(heading(page, '어제 문제를 마쳤어요')).toBeVisible()
  await expect(page.getByText('오늘 문제는 아침 8시 30분부터 볼 수 있어요.')).toBeVisible()
  // 8시 30분이 지난 뒤 오늘의 퀴즈를 누르면 오늘 문제가 나온다
  Object.assign(api, { carriedOver: false, items: [question(71)] })
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(heading(page, '합성 질문 71')).toBeVisible()
})

test('8시 30분이 지나 같은 문제가 다시 나오면 어제 쓴 답을 채우지 않는다', async ({ page }) => {
  const again = () => question(61, { kind: 'review', answered: true, your_answer: '처음 낸 답', answered_on: '2027-01-01' })
  const api = await quizServer(page, { items: [again()] })
  api.carriedOver = true
  await page.goto('/quiz')
  await button(page, '적어 보기').click()
  await page.getByLabel('떠올린 답').fill('어제 쓴 답')
  await button(page, '설명 보기').click()
  await button(page, '마치기').click()
  Object.assign(api, { carriedOver: false, date: '2027-01-05', items: [again()] })
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(button(page, '적어 보기')).toBeVisible()
  await button(page, '설명 보기').click()
  await expect(page.getByText('처음 낸 답', { exact: true })).toBeVisible()
  await expect(page.getByText('어제 쓴 답')).toHaveCount(0)
})

test('AC-6 8시 30분 전: 마친 뒤 다른 탭에 다녀와도 고르지 않은 어제 문제로 돌아갈 수 있다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(51)] })
  api.carriedOver = true
  await page.goto('/quiz')
  await button(page, '설명 보기').click()
  await button(page, '마치기').click()
  await expect(heading(page, '어제 문제를 마쳤어요')).toBeVisible()
  api.today = { status: 'not_open' } // 모두 보았으므로 서버는 어제 문제를 더 주지 않는다
  await page.getByRole('link', { name: '다시 볼 문제', exact: true }).click()
  await expect(heading(page, '다시 볼 문제가 없어요')).toBeVisible()
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(heading(page, '어제 문제를 마쳤어요')).toBeVisible()
  expect(api.count(TODAY)).toBe(2)
  await button(page, '이전 문제').click()
  await option(page, '헷갈려요').click()
  await expect(page.getByText('헷갈려요 · 1월 9일부터 다시 나와요')).toBeVisible()
})

test('AC-6 8시 30분 전: 마지막 문제를 빼거나 다시 시도를 눌러도 포커스가 사라지지 않는다', async ({ page }) => {
  const api = await quizServer(page, { today: { status: 'not_open' }, reviews: [review(61)] })
  const lost = () => page.evaluate(() => document.activeElement === document.body)
  api.fail['GET /api/quiz/reviews'] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await page.goto('/quiz')
  await expect(page.getByRole('alert')).toBeVisible()
  delete api.fail['GET /api/quiz/reviews']
  await button(page, '다시 시도').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
  expect(await lost()).toBe(false)
  await button(page, '합성 질문 61 목록에서 빼기').focus()
  await page.keyboard.press('Enter')
  await expect(heading(page, '지금 볼 수 있는 문제가 없어요')).toBeVisible()
  expect(await lost()).toBe(false)
})

test('AC-6 8시 30분 전: 다시 볼 문제를 불러오지 못하면 없다고 하지 않고 알린다', async ({ page }) => {
  const api = await quizServer(page, { today: { status: 'not_open' }, reviews: [review(61)] })
  api.fail['GET /api/quiz/reviews'] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await page.goto('/quiz')
  await expect(page.getByRole('alert')).toContainText('다시 볼 문제를 불러오지 못했어요')
  delete api.fail['GET /api/quiz/reviews']
  await button(page, '다시 시도').click()
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
})

test('AC-6 8시 30분 전: 어제 문제가 없으면 다시 볼 문제를 보이고, 오늘의 퀴즈를 누르면 다시 확인한다', async ({ page }) => {
  const api = await quizServer(page, { today: { status: 'not_open' }, reviews: [review(61)] })
  await page.goto('/quiz')
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
  await expect(page.getByText('오늘 문제는 아침 8시 30분부터 볼 수 있어요.')).toBeVisible()
  await expect(page.getByRole('link', { name: '다시 볼 문제', exact: true })).toHaveAttribute('aria-current', 'page')
  api.today = {}
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(heading(page, '합성 질문 51')).toBeVisible()
  expect(api.count(TODAY)).toBe(2)
})

for (const [status, title] of [['generating', '퀴즈를 만드는 중이에요'], ['failed', '오류: 오늘의 퀴즈를 만들지 못했어요']] as const) {
  test(`AC-6 ${status}: 기다리지 않고 다시 볼 문제로 갈 수 있다`, async ({ page }) => {
    await quizServer(page, { today: { status, retry_after_seconds: 60 }, reviews: [review(61)] })
    await page.goto('/quiz')
    await expect(heading(page, title)).toBeVisible()
    await page.getByRole('link', { name: '다시 볼 문제 보기' }).click()
    await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
  })
}

test('첫 응답이 2초 넘게 걸리면 만드는 중이라고 알린다', async ({ page }) => {
  const api = await quizServer(page, { reviews: [review(61)] })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  api.fail[TODAY] = async (route) => { await held; delete api.fail[TODAY]; await route.fulfill({ json: { status: 'none' } }) }
  await page.goto('/quiz')
  await expect(heading(page, '오늘의 퀴즈를 불러오는 중이에요')).toBeVisible()
  await expect(heading(page, '퀴즈를 만드는 중이에요')).toBeVisible()
  await expect(page.getByRole('link', { name: '다시 볼 문제 보기' })).toBeVisible()
  release()
  await expect(heading(page, '오늘 풀 퀴즈가 없어요')).toBeVisible()
})

test('목록에서 뺀 다시 보는 문제는 오늘의 퀴즈에서도 빠진다', async ({ page }) => {
  await quizServer(page, { items: [question(61, { kind: 'review' }), question(52)], reviews: [review(61)] })
  await page.goto('/quiz')
  await expect(page.getByText('다시 보는 문제', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: '다시 볼 문제', exact: true }).click()
  await button(page, '합성 질문 61 목록에서 빼기').click()
  await expect(heading(page, '다시 볼 문제가 없어요')).toBeVisible()
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(page.getByText('1문제 중 1번째')).toBeVisible()
  await expect(heading(page, '합성 질문 52')).toBeVisible()
  // 남은 문제의 설명을 열어도 그 문제에 머문다
  await button(page, '설명 보기').click()
  await expect(heading(page, '답의 핵심')).toBeVisible()
  await expect(page.getByText('합성 핵심 52')).toBeVisible()
})

test('저장하는 동안 탭을 옮겨도 목록과 오늘의 퀴즈가 저장한 결과와 같다', async ({ page }) => {
  const api = await quizServer(page, { items: [question(61, { kind: 'review' })], reviews: [review(61), review(62)] })
  const call = 'PUT /api/quiz/items/61/rating'
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  api.fail[call] = async (route) => {
    await held
    Object.assign(api.items[0], { revealed: true, rating: 'can_explain' })
    api.reviews = api.reviews.filter((each) => each.id !== 61)
    await route.fulfill({ json: { item_id: 61, rating: 'can_explain', next_review_on: null } })
  }
  await page.goto('/quiz')
  await page.getByRole('link', { name: '다시 볼 문제', exact: true }).click()
  await page.getByRole('link', { name: '합성 질문 61 지금 보기' }).click()
  const opened = page.getByRole('article', { name: '합성 질문 61' }).filter({ visible: true })
  await opened.getByRole('button', { name: '설명 보기' }).click()
  await opened.getByRole('button', { name: /^설명할 수 있어요/ }).click()
  await expect.poll(() => api.count(call)).toBe(1)
  await page.getByRole('link', { name: '다시 볼 문제 목록' }).click()
  await expect(page.getByText('다시 볼 문제 2개')).toBeVisible() // 아직 저장 전
  release()
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(option(page, '설명할 수 있어요')).toHaveAttribute('aria-pressed', 'true')
})

test('오늘의 퀴즈에서 고른 뒤 목록을 다시 받지 못하면 옛 목록을 보이지 않는다', async ({ page }) => {
  const api = await quizServer(page)
  await page.goto('/quiz')
  await page.getByRole('link', { name: '다시 볼 문제', exact: true }).click()
  await expect(heading(page, '다시 볼 문제가 없어요')).toBeVisible()
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await button(page, '설명 보기').click()
  await option(page, '다시 볼래요').click()
  await expect(heading(page, '합성 질문 52')).toBeVisible()
  api.fail['GET /api/quiz/reviews'] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await page.getByRole('link', { name: '다시 볼 문제', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('다시 볼 문제를 불러오지 못했어요')
  await expect(heading(page, '다시 볼 문제가 없어요')).toHaveCount(0)
})

test('목록을 불러오지 못하면 알리고 다시 시도할 수 있다', async ({ page }) => {
  const api = await quizServer(page, { reviews: [review(61)] })
  api.fail['GET /api/quiz/reviews'] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await page.goto('/quiz?tab=review')
  await expect(page.getByRole('alert')).toContainText('다시 볼 문제를 불러오지 못했어요')
  delete api.fail['GET /api/quiz/reviews']
  await button(page, '다시 시도').click()
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
})

test('용어 설명을 열고 닫으면 누른 버튼으로 돌아온다', async ({ page }) => {
  await quizServer(page, { items: [question(51, { term: UDP }), question(52, { term: { id: 9, label: '사전 없는 말', has_entry: false } })] })
  await page.goto('/quiz')
  await button(page, '설명 보기').click()
  await button(page, 'UDP 용어 설명 열기').click()
  await expect(page.getByText('합성 용어 설명')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByText('합성 용어 설명')).toHaveCount(0)
  await expect(button(page, 'UDP 용어 설명 열기')).toBeFocused()
  await button(page, '다음 문제').click()
  await button(page, '설명 보기').click()
  await expect(button(page, /용어 설명 열기/)).toHaveCount(0) // 사전에 없는 용어
})

test('AC-8 키보드만으로 한 문제를 풀고 다음으로 간다', async ({ page }) => {
  await quizServer(page)
  await page.goto('/quiz')
  await button(page, '설명 보기').focus()
  await page.keyboard.press('Enter')
  await expect(heading(page, '답의 핵심')).toBeFocused()
  for (let n = 0; n < 8 && !(await option(page, '헷갈려요').evaluate((element) => element === document.activeElement)); n += 1) await page.keyboard.press('Tab')
  await expect(option(page, '헷갈려요')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(heading(page, '합성 질문 52')).toBeFocused()
})

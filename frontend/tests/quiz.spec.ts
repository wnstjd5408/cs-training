import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { goInApp } from './inApp.ts'

// 오늘의 퀴즈(MEG-108, MEG-425). playwright.config.ts가 VITE_API_MOCK=true로 서버를 띄우므로
// 가짜 응답(E11 예시 5: 방문자 401·로그인 사용자는 ready)으로 실제 화면에서 시험한다.
// 흐름과 오류는 브라우저 fetch 경로가 필요해 quizFlow.spec.ts와 notes.spec.ts에서 시험한다. 실제 백엔드의 E11은 확인하지 못한다.

const QUIZ_BODY = '오늘의 퀴즈는 로그인한 뒤에 볼 수 있어요. 계정은 운영자가 만들어 줘요.'
const loginSheet = (page: Page) => page.getByRole('dialog', { name: '로그인이 필요해요' })

async function loginAsMember(page: Page) {
  await page.goto('/login')
  await page.getByLabel('이메일').fill('member@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/$/)
  // 가짜 로그인 상태는 메모리에만 있어 새로 고치지 않고 앱 안에서 경로를 옮긴다
  await goInApp(page, '/quiz')
}

test('로그인한 사용자가 퀴즈를 열면 설명을 보지 않은 첫 문제가 보인다', async ({ page }) => {
  await loginAsMember(page)
  await expect(page.getByRole('heading', { level: 1, name: '퀴즈' })).toBeAttached()
  await expect(page.getByText('2문제 중 1번째')).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: '합성 질문 1입니다.' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: '합성 질문 2입니다.' })).toBeHidden()
  await expect(page.getByRole('link', { name: '목록', exact: true })).toHaveAttribute('href', '/')
})

test('로그인한 사용자에게는 계정 메뉴가 보이고 로그인 안내는 열리지 않는다', async ({ page }) => {
  await loginAsMember(page)
  await expect(page.getByRole('button', { name: /^내 계정/ })).toBeVisible()
  await expect(loginSheet(page)).toHaveCount(0)
})

test('개발용 합성 API로도 답 제출, 꼬리 질문, 고르기, 다시 볼 문제가 이어진다', async ({ page }) => {
  await loginAsMember(page)
  await page.getByRole('button', { name: '적어 보기' }).click()
  await page.getByLabel('내 답').fill('합성 입력')
  await page.getByRole('button', { name: '제출하고 설명 보기' }).click()
  await expect(page.getByRole('heading', { name: '답의 핵심' })).toBeVisible()
  await page.getByRole('button', { name: '꼬리 질문 받기' }).click()
  await page.getByRole('textbox', { name: '꼬리 질문에 대한 답' }).fill('합성 후속 답')
  await page.getByRole('button', { name: '답 저장', exact: true }).click()
  await expect(page.getByText('합성 후속 답', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^다시 볼래요/ }).click()
  await expect(page.getByText('2문제 중 2번째')).toBeVisible()
  await page.getByRole('link', { name: '다시 볼 문제', exact: true }).click()
  await expect(page.getByText('다시 볼 문제 1개')).toBeVisible()
  await page.getByRole('button', { name: /목록에서 빼기$/ }).click()
  await expect(page.getByRole('heading', { name: '다시 볼 문제가 없어요' })).toBeVisible()
})

test('방문자가 /quiz로 직접 들어오면 퀴즈 문구의 로그인 안내가 열리고 본문에는 노트 목록 이동만 있다', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/quiz')
  await expect(loginSheet(page)).toBeVisible()
  await expect(loginSheet(page).getByText(QUIZ_BODY)).toBeVisible()
  await testInfo.attach('방문자 /quiz 로그인 안내', { body: await page.screenshot(), contentType: 'image/png' })
  await page.keyboard.press('Escape')
  await expect(loginSheet(page)).toBeHidden()
  await expect(page.getByRole('heading', { level: 2, name: '오늘의 퀴즈는 로그인한 뒤에 볼 수 있어요' })).toBeVisible()
  await expect(page.getByRole('link', { name: '노트 보러 가기' })).toHaveAttribute('href', '/')
  await expect(page.getByRole('heading', { level: 2, name: '합성 질문 1입니다.' })).toHaveCount(0)
})

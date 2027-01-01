import { expect, test } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-411 즐겨찾기한 용어의 노란 별. 저장과 해제 동작은 favorite.spec.ts가 시험하고, 여기서는 별의 색만 본다.
// 해제를 기다리는 동안의 색은 notes.spec.ts가 본다(응답을 붙잡아 둘 수 있는 곳이다).
// 저장한 버튼의 바탕은 밝은 테마에서 어둡고 어두운 테마에서 밝다. 별은 그 바탕에 맞춘다(tokens.css의 --favorite-on-ink).
const THEMES = {
  light: { button: 'rgb(22, 32, 47)', star: 'rgb(255, 194, 26)' }, // #ffc21a
  dark: { button: 'rgb(238, 241, 245)', star: 'rgb(184, 129, 0)' }, // #b88100
} as const

for (const theme of ['light', 'dark'] as const) {
  test(`AC-1·AC-2 저장하면 별이 테두리 없이 노란색이 되고 해제하면 다시 빈다(${theme})`, async ({ page }, testInfo) => {
    await page.goto('/login')
    await page.getByLabel('이메일').fill('member@example.test')
    await page.getByLabel('비밀번호').fill('example-password')
    await page.getByRole('button', { name: '로그인' }).click()
    await expect(page).toHaveURL(/\/quiz$/)
    await goInApp(page, '/notes/11')
    await page.evaluate((value) => { document.documentElement.dataset.theme = value }, theme)
    await page.getByRole('link', { name: 'ExampleTerm' }).click()

    const sheet = page.getByRole('dialog', { name: 'ExampleTerm' })
    const off = sheet.getByRole('button', { name: '즐겨찾기', exact: true })
    const on = sheet.getByRole('button', { name: '즐겨찾기함' })
    // 저장 전 별은 안이 비고, 버튼 글자색(--ink) 선으로만 그린다. 이 색은 저장한 버튼의 바탕색과 같다.
    const empty = async () => {
      await expect(off).toHaveAttribute('aria-pressed', 'false')
      await expect(off.locator('svg')).toHaveCSS('fill', 'none')
      await expect(off.locator('svg')).toHaveCSS('stroke', THEMES[theme].button)
    }
    await empty()

    await off.click()
    await expect(on).toHaveAttribute('aria-pressed', 'true')
    await expect(on).toHaveCSS('background-color', THEMES[theme].button)
    await expect(on.locator('svg')).toHaveCSS('fill', THEMES[theme].star)
    await expect(on.locator('svg')).toHaveCSS('stroke', THEMES[theme].star)
    await testInfo.attach(`star-${theme}`, { body: await sheet.screenshot({ path: testInfo.outputPath(`star-${theme}.png`) }), contentType: 'image/png' })

    await on.click()
    await empty()
  })
}

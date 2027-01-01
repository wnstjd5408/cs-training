import { expect, test } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-411 즐겨찾기한 용어의 노란 별. 저장과 해제 동작은 favorite.spec.ts가 시험하고, 여기서는 별의 색만 본다.
const YELLOW = 'rgb(255, 194, 26)' // tokens.css의 --favorite(#ffc21a)

// 켜진 버튼의 글자색(--surface-100). 테마가 실제로 바뀌었는지도 이 값으로 확인한다.
const BUTTON_TEXT = { light: 'rgb(245, 246, 248)', dark: 'rgb(18, 22, 29)' } as const

for (const theme of ['light', 'dark'] as const) {
  test(`AC-1·AC-2 저장하면 별 안이 노란색이 되고 해제하면 다시 빈다(${theme})`, async ({ page }, testInfo) => {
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
    await expect(off).toHaveAttribute('aria-pressed', 'false')
    await expect(off.locator('svg')).toHaveCSS('fill', 'none')

    await off.click()
    await expect(on).toHaveAttribute('aria-pressed', 'true')
    await expect(on.locator('svg')).toHaveCSS('fill', YELLOW)
    // 노란색만으로는 밝은 바탕에서 별이 잘 보이지 않는다. 테두리가 버튼의 글자색인지 함께 본다.
    await expect(on.locator('svg')).toHaveCSS('stroke', BUTTON_TEXT[theme])
    await testInfo.attach(`star-${theme}`, { body: await sheet.screenshot({ path: testInfo.outputPath(`star-${theme}.png`) }), contentType: 'image/png' })

    await on.click()
    await expect(off).toHaveAttribute('aria-pressed', 'false')
    await expect(off.locator('svg')).toHaveCSS('fill', 'none')
  })
}

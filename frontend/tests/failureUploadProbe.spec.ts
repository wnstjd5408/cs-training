import { expect, test } from '@playwright/test'

// MEG-409 업로드 확인용. 병합하지 않는다.
test('일부러 실패한다', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('이 화면에 없는 글자')).toBeVisible({ timeout: 2000 })
})

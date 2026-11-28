import { resolve } from 'node:path'
import { expect, test, websiteOptions } from './support.js'

test.use({
  siteSrc: resolve(import.meta.dirname, '..'),
  siteOptions: websiteOptions,
})

test('the homepage keeps referral links and navigates to the documentation', async ({ page, siteURL }) => {
  const referral = `${siteURL}/?ref=blog.thenotification.app`
  expect((await page.goto(referral))?.status()).toBe(200)
  await expect(page).toHaveURL(referral)
  await expect(page.getByRole('heading', { level: 1, name: 'domstack' })).toBeVisible()
  await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute('href', 'https://domstack.net/')

  await page.getByRole('banner').getByRole('link', { name: 'Docs', exact: true }).click()
  await expect(page).toHaveURL(`${siteURL}/docs/`)
  await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute('href', 'https://domstack.net/docs/')
})

test('flat pages point to the extensionless URLs served by Neocities', async ({ page, siteURL }) => {
  for (const path of ['/CHANGELOG', '/CONTRIBUTING', '/docs/migrations/v11-migration', '/docs/migrations/v12-migration']) {
    expect((await page.goto(`${siteURL}${path}.html`))?.status()).toBe(200)
    const canonical = `https://domstack.net${path}`
    await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute('href', canonical)
    await expect(page.locator('head meta[property="og:url"]')).toHaveAttribute('content', canonical)
  }
})

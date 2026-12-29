import { expect, test, type Page } from '@playwright/test'
import {
    VIEWPORT,
    getScrollState,
    isFollowing,
    waitForFollowing,
    waitForMount
} from '../helpers.js'

test.beforeEach(({ page: _page }, testInfo) => {
    test.skip(
        testInfo.project.name === 'mobile-safari',
        'Playwright does not support mouse.wheel in mobile WebKit'
    )
})

async function wheelTicks(page: Page, count: number, deltaPx: number, intervalMs: number) {
    const box = await page.locator(VIEWPORT).boundingBox()
    if (!box) throw new Error(`Missing viewport ${VIEWPORT}`)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    for (let i = 0; i < count; i++) {
        await page.mouse.wheel(0, -deltaPx)
        await page.waitForTimeout(intervalMs)
    }
}

for (const [count, delta, interval] of [
    [15, 10, 250],
    [10, 30, 250]
] as const) {
    test(`slow wheel ticks (${count} x ${delta}px @ ${interval}ms) escape follow-bottom (#68)`, async ({
        page
    }) => {
        await page.goto('/tests/chat/fill-in', { waitUntil: 'domcontentloaded' })
        await waitForMount(page)
        await waitForFollowing(page, true)
        await wheelTicks(page, count, delta, interval)
        await page.waitForTimeout(400)
        const s = await getScrollState(page)
        expect(await isFollowing(page)).toBe(false)
        expect(s.gapFromBottom).toBeGreaterThan(48)
    })
}

test('control: a single 10px wheel tick stays within the follow magnet', async ({ page }) => {
    await page.goto('/tests/chat/fill-in', { waitUntil: 'domcontentloaded' })
    await waitForMount(page)
    await waitForFollowing(page, true)
    await wheelTicks(page, 1, 10, 0)
    await page.waitForTimeout(1500)
    const s = await getScrollState(page)
    expect(await isFollowing(page)).toBe(true)
    expect(s.gapFromBottom).toBeLessThanOrEqual(2)
})

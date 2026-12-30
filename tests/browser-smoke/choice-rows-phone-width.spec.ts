import { expect, type Locator, type Page, test } from '@playwright/test';

/** The narrowest phone the design covers. */
const PHONE = { width: 375, height: 812 };

test.use({ viewport: PHONE });

/**
 * Every choice row must stay inside the box that holds it. A row is a grid item, so without
 * `min-w-0` it takes the width of its longest line: Settings > Agents drew 430 px rows in a
 * 343 px column, and the page scrolled sideways.
 */
async function expectRowsInside(page: Page, group: Locator): Promise<void> {
  const rows = group.locator('label');
  await expect(rows.first()).toBeVisible({ timeout: 15_000 });
  // Retried because a dialog grows as it opens, between two measurements.
  await expect(async () => {
    const column = await group.boundingBox();
    if (!column) throw new Error('expected the choice rows to be drawn | received: no box');
    for (const row of await rows.all()) {
      const box = await row.boundingBox();
      const received = Math.round(box?.width ?? 0);
      expect(
        received,
        `expected row width: <= ${Math.round(column.width)} px, its column | received: ${received} px (${await row.innerText()})`
      ).toBeLessThanOrEqual(Math.ceil(column.width));
    }
  }).toPass({ timeout: 5_000 });
  const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(
    pageWidth,
    `expected page width: ${PHONE.width} px, no sideways scroll | received: ${pageWidth} px`
  ).toBeLessThanOrEqual(PHONE.width);
}

test('the agents to edit fit a phone', async ({ page }) => {
  await page.goto('/settings/agents');
  await expectRowsInside(page, page.getByRole('radiogroup').first());
});

test('the ways to reach a new environment fit a phone', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/environments');
  await page.getByRole('button', { name: 'Add environment' }).first().click();
  await expectRowsInside(page, page.getByRole('dialog').getByRole('group').first());
});

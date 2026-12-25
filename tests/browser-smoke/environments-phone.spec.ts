import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';

import { newSignedInContext } from './support/own-account';

const PHONE_WIDTHS = [320, 375, 430] as const;
/** Every tab of the environments area by its link, with what shows that its content has arrived. */
const TABS = [
  ['/environments', 'overview-agent-card'],
  ['/environments/runtimes', 'runtime-card'],
  ['/environments/agents', 'agent-cli-card'],
  ['/environments/library', 'environment-scope-header'],
  ['/environments/health', 'health-list'],
  ['/environments/machine', 'machine-hub-card'],
] as const;
/** Less than this and an introduction reads as a column of single words. */
const READABLE_WIDTH = 240;

/** A signed-in context of its own, with a second environment: the picker needs a choice. */
async function contextWithPairedEnvironment(
  browser: Browser,
  label: string
): Promise<BrowserContext> {
  const context = await newSignedInContext(browser, label, `${Date.now()}`);
  const created = await context.request.post('/api/environments', {
    data: { id: 'workshop', name: 'Workshop', transportKind: 'websocket', config: {} },
  });
  expect(created.status(), `expected the environment: 201 | received: ${created.status()}`).toBe(
    201
  );
  return context;
}

/** Fails when the page scrolls sideways or a header introduction is squeezed. */
async function expectFitsPhone(page: Page, where: string, width: number): Promise<void> {
  // Retried because cards arrive one probe at a time.
  await expect(async () => {
    const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(
      pageWidth,
      `(${where}) expected page width: ${width} px, no sideways scroll | received: ${pageWidth} px`
    ).toBeLessThanOrEqual(width);
    const overflowing = await page.evaluate(
      (limit) =>
        [...document.querySelectorAll('main button, main p')]
          .filter((element) => {
            const box = element.getBoundingClientRect();
            return box.width > 0 && (box.right > limit || box.left < 0);
          })
          .map((element) => element.getAttribute('aria-label') ?? element.textContent),
      width
    );
    expect(overflowing, `(${where}) expected no text or button past ${width} px`).toEqual([]);
  }).toPass({ timeout: 5_000 });

  const introduction = page.getByTestId('environment-scope-header').locator('p').first();
  await expect(introduction).toBeVisible({ timeout: 15_000 });
  const received = Math.round((await introduction.boundingBox())?.width ?? 0);
  expect(
    received,
    `(${where}) expected introduction width: >= ${READABLE_WIDTH} px | received: ${received} px`
  ).toBeGreaterThanOrEqual(READABLE_WIDTH);
}

for (const locale of ['en', 'pt-BR'] as const) {
  test(`the environment tabs fit a phone with two environments (${locale})`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await contextWithPairedEnvironment(browser, `phone-${locale}`);
    await context.addInitScript(
      (value) => window.localStorage.setItem('mangostudio:locale', value),
      locale
    );
    const page = await context.newPage();
    await page.setViewportSize({ width: PHONE_WIDTHS[0], height: 812 });
    await page.goto(TABS[0][0]);
    await expect(page.locator('html')).toHaveAttribute('lang', locale, { timeout: 15_000 });
    for (const [tab, content] of TABS) {
      await page.setViewportSize({ width: PHONE_WIDTHS[0], height: 812 });
      // Not `goto`: a page load is some 30 requests, and a load per tab took the suite over the
      // hub's limit per address, which then failed whichever spec came next.
      await page.locator(`nav a[href="${tab}"]`).click();
      await expect(page).toHaveURL((url) => url.pathname.startsWith(tab));
      await expect(page.getByTestId(content).first()).toBeVisible({ timeout: 15_000 });
      for (const width of PHONE_WIDTHS) {
        await page.setViewportSize({ width, height: 812 });
        await expectFitsPhone(page, `${tab}, ${locale}, ${width} px`, width);
      }
    }
    await context.close();
  });
}

test('Edit name puts the caret in a visible field and gives the focus back', async ({
  browser,
}) => {
  const context = await contextWithPairedEnvironment(browser, 'edit-name');
  const page = await context.newPage();
  // Short enough that the button at the foot of the card and its name at the top do not both fit.
  await page.setViewportSize({ width: 375, height: 500 });
  await page.goto('/environments');
  const card = page.locator('[data-environment-id="workshop"]');
  const edit = card.getByRole('button', { name: 'Edit name' });
  const field = card.getByLabel('Environment name');

  await edit.click();
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(edit).toBeFocused();
  await expect(edit).toBeInViewport({ ratio: 1 });

  await page.keyboard.press('Enter');
  await expect(field).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.type(' two');
  await page.keyboard.press('Enter');
  await expect(card.getByRole('heading', { name: 'Workshop two' })).toBeVisible();
  await expect(edit).toBeFocused();
  await context.close();
});

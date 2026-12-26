import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';

import { createBoundChat } from './support/chats';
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
/** Settings pages with buttons beside their title, by the name the page picker gives them. */
const SETTINGS_PAGES = ['mcp', 'metrics', 'logs'] as const;
/** Less than this and an introduction reads as a column of single words. */
const READABLE_WIDTH = 240;

/**
 * A signed-in context of its own, with a paired and an SSH environment (the picker needs a
 * choice, and an SSH card shows long commands) and an MCP server, so its page has every button.
 */
async function contextWithMachines(browser: Browser, label: string): Promise<BrowserContext> {
  const context = await newSignedInContext(browser, label, `${Date.now()}`);
  for (const [path, data] of [
    ['environments', { id: 'workshop', name: 'Workshop', transportKind: 'websocket', config: {} }],
    [
      'environments',
      {
        id: 'forge',
        name: 'Forge',
        transportKind: 'ssh',
        config: { host: 'forge.example.internal', user: 'deploy' },
      },
    ],
    [
      'mcp/servers',
      { name: 'Files', slug: 'files', transport: 'stdio', command: 'files-mcp', enabled: false },
    ],
  ] as const) {
    const created = await context.request.post(`/api/${path}`, { data });
    expect(created.status(), `(${path}) expected: 201 | received: ${created.status()}`).toBe(201);
  }
  return context;
}

/** Fails when the page scrolls sideways, or text or a button is past the edge of the screen. */
async function expectNothingPastEdge(page: Page, where: string, width: number): Promise<void> {
  // Retried because cards arrive one probe at a time.
  await expect(async () => {
    // The document never scrolls: the area under the header does, so both are measured.
    const pageWidth = await page.evaluate(() =>
      Math.max(
        ...[document.documentElement, ...document.querySelectorAll('main .overflow-y-auto')].map(
          (area) => area.scrollWidth
        )
      )
    );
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
}

/** Fails when an environments tab does not fit, or its header introduction is squeezed. */
async function expectTabFitsPhone(page: Page, where: string, width: number): Promise<void> {
  await expectNothingPastEdge(page, where, width);
  const introduction = page.getByTestId('environment-scope-header').locator('p').first();
  // Retried because the library tab redirects, which draws the header a second time.
  await expect(async () => {
    const received = Math.round((await introduction.boundingBox())?.width ?? 0);
    expect(
      received,
      `(${where}) expected introduction width: >= ${READABLE_WIDTH} px | received: ${received} px`
    ).toBeGreaterThanOrEqual(READABLE_WIDTH);
  }).toPass({ timeout: 15_000 });
}

/** Fails when the browser may break a command with a hyphen, which reads as part of it. */
async function expectNoAddedHyphens(page: Page): Promise<void> {
  const command = page.locator('[data-environment-id="forge"] code').first();
  await expect(command).toBeVisible({ timeout: 15_000 });
  const hyphens = await command.evaluate((element) => getComputedStyle(element).hyphens);
  expect(['manual', 'none'], `expected hyphens: manual or none | received: ${hyphens}`).toContain(
    hyphens
  );
}

for (const locale of ['en', 'pt-BR'] as const) {
  test(`the environment tabs and settings pages fit a phone (${locale})`, async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await contextWithMachines(browser, `phone-${locale}`);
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
      if (tab === '/environments') await expectNoAddedHyphens(page);
      for (const width of PHONE_WIDTHS) {
        await page.setViewportSize({ width, height: 812 });
        await expectTabFitsPhone(page, `${tab}, ${locale}, ${width} px`, width);
      }
    }

    // Through the account menu and the page picker, for the reason above.
    await page.getByTestId('account-menu-trigger').click();
    await page
      .getByRole('menuitem', { name: locale === 'en' ? 'Settings' : 'Configurações' })
      .click();
    for (const name of SETTINGS_PAGES) {
      await page.setViewportSize({ width: PHONE_WIDTHS[0], height: 812 });
      await page.locator('main nav button[aria-expanded]').click();
      await page.locator(`main nav a[href="/settings/${name}"]`).click();
      await expect(page).toHaveURL(new RegExp(`/settings/${name}$`));
      await expect(page.locator('main header').getByRole('button').first()).toBeVisible({
        timeout: 15_000,
      });
      for (const width of PHONE_WIDTHS) {
        await page.setViewportSize({ width, height: 812 });
        await expectNothingPastEdge(page, `/settings/${name}, ${locale}, ${width} px`, width);
      }
    }
    await context.close();
  });
}

test('the paths and host names on a machine card can be read', async ({ browser }) => {
  const context = await newSignedInContext(browser, 'card-paths', `${Date.now()}`);
  const hostPath = '/home/deploy/sites/web';
  const identityFile = '~/.ssh/id_ed25519_forge';
  for (const data of [
    {
      id: 'box',
      name: 'Box',
      transportKind: 'container',
      config: { image: 'node:22', mounts: [{ hostPath, containerPath: '/workspace/web' }] },
    },
    {
      id: 'forge',
      name: 'Forge',
      transportKind: 'ssh',
      config: { host: 'forge.example.internal', identityFile },
    },
  ]) {
    const created = await context.request.post('/api/environments', { data });
    expect(created.status(), `(${data.id}) expected: 201 | received: ${created.status()}`).toBe(
      201
    );
  }
  const page = await context.newPage();
  // Three cards beside each other: the window is wide and a card is not.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/environments');
  for (const id of [
    'container-box-mount-host-0',
    'container-box-mount-container-0',
    'ssh-forge-host',
    'ssh-forge-identity',
  ]) {
    const field = page.locator(`#${id}`);
    await expect(field).toBeVisible({ timeout: 15_000 });
    const cut = await field.evaluate((input) => input.scrollWidth - input.clientWidth);
    expect(cut, `(${id}) expected the whole value in view | received: ${cut} px cut off`).toBe(0);
  }
  await context.close();
});

test('Edit name puts the caret in a visible field and gives the focus back', async ({
  browser,
}) => {
  const context = await contextWithMachines(browser, 'edit-name');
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

test('a new chat names its machine on a phone, where it can be changed', async ({ browser }) => {
  const context = await contextWithMachines(browser, 'phone-chat-machine');
  const page = await context.newPage();
  await page.setViewportSize({ width: PHONE_WIDTHS[0], height: 812 });
  await createBoundChat(page, 'Phone chat');
  await page.goto('/');
  const selector = page.getByTestId('environment-selector');
  await expect(selector).toBeVisible({ timeout: 15_000 });
  await expect(selector).toContainText('Local');
  for (const width of PHONE_WIDTHS) {
    await page.setViewportSize({ width, height: 812 });
    await expectNothingPastEdge(page, `chat header, ${width} px`, width);
    const edges = await page
      .locator('header button')
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getBoundingClientRect().right).filter((right) => right > 0)
      );
    expect(
      Math.max(...edges),
      `(chat header) expected no button past ${width} px`
    ).toBeLessThanOrEqual(width);
  }

  await selector.click();
  await page.getByRole('option', { name: /Workshop/ }).click();
  await expect(selector).toContainText('Workshop');
  await context.close();
});

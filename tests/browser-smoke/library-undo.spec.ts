import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, type Page, test } from '@playwright/test';

import { SMOKE_HOME_ENV } from './support/smoke-home';

const VIEWPORTS = [
  { label: 'laptop', width: 1280, height: 900 },
  { label: 'phone', width: 375, height: 812 },
] as const;
const SKILLS_PER_VIEWPORT = 4;

/** Skills in Claude's folder, and the folders that make the other agents a destination. */
function writeSkills(label: string): string[] {
  const home = process.env[SMOKE_HOME_ENV];
  if (!home) throw new Error(`expected ${SMOKE_HOME_ENV}: the hub's home | received: unset`);
  for (const agent of ['.codex', '.cursor', '.agents']) {
    mkdirSync(join(home, agent, 'skills'), { recursive: true });
  }
  return Array.from({ length: SKILLS_PER_VIEWPORT }, (_, index) => {
    const slug = `undo-${label}-${index}`;
    const folder = join(home, '.claude', 'skills', slug);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'SKILL.md'),
      `---\nname: ${slug}\ndescription: A skill to copy.\n---\n\nSay hello.\n`
    );
    return slug;
  });
}

/** A new account reads only the folders of agents that are installed, and CI has none. */
async function readEveryAgentsSkills(page: Page): Promise<void> {
  const settings = await page.request.get('/api/settings/app');
  expect(settings.ok(), `expected settings: 2xx | received: ${settings.status()}`).toBe(true);
  const { home, workspace } = (await settings.json()).profileSettings.default.libraryLocations;
  const skillFolders = Object.fromEntries(
    ['claude-skills', 'codex-skills', 'cursor-skills', 'agents-skills'].map((id) => [id, true])
  );
  const saved = await page.request.put('/api/settings/app', {
    data: {
      profileSettings: {
        default: { libraryLocations: { home: { ...home, ...skillFolders }, workspace } },
      },
    },
  });
  expect(saved.ok(), `expected locations saved: 2xx | received: ${saved.status()}`).toBe(true);
}

for (const { label, width, height } of VIEWPORTS) {
  test(`Undo and what it did are in view after a long copy (${label})`, async ({
    page,
  }, testInfo) => {
    // A cold scan of every location, like `library.spec.ts`.
    test.setTimeout(90_000);
    // A failed attempt leaves its copies behind, and there is nothing left to copy.
    const slugs = writeSkills(`${label}-${testInfo.retry}`);
    await readEveryAgentsSkills(page);
    await page.setViewportSize({ width, height });
    // The hub keeps a scan for a while, and one from before these skills has none of them.
    const scan = await page.request.post('/api/library/rescan?force=true');
    expect(scan.ok(), `expected a new scan: 2xx | received: ${scan.status()}`).toBe(true);
    await page.goto('/environments/library/skills');
    for (const slug of slugs) {
      await page
        .getByRole('checkbox', { name: `Select ${slug}`, exact: true })
        .check({ timeout: 30_000 });
    }
    await page.getByRole('button', { name: 'Propagate', exact: true }).click();
    const wizard = page.getByTestId('propagation-wizard');
    // The last place stays unticked, so the result has copies that nobody selected.
    const places = wizard.getByTestId('destination-row').getByRole('checkbox');
    await expect(places.first()).toBeVisible({ timeout: 20_000 });
    for (const place of (await places.all()).slice(0, -1)) {
      if (await place.isEnabled()) await place.check();
    }
    await wizard.getByTestId('continue-button').click();
    // Read the review to its end: the result must open at its own top.
    await expect(wizard.getByTestId('apply-button')).toBeEnabled({ timeout: 20_000 });
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, 10_000);
    await wizard.getByTestId('apply-button').click();

    const undo = wizard.getByTestId('undo-button');
    await expect(undo).toBeInViewport({ ratio: 1, timeout: 20_000 });
    await expect(wizard.getByTestId('applied-row').first()).toBeAttached();
    await undo.click();
    await expect(wizard.getByTestId('undo-result')).toBeInViewport({ ratio: 1, timeout: 20_000 });
  });
}

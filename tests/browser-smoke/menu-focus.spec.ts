import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, type Locator, type Page, test } from '@playwright/test';

import { createBoundChat } from './support/chats';
import { dismissWorkdirPicker } from './support/workdir-picker';

/**
 * A menu, popover or select that closes leaves focus on its button, or on what a choice or a
 * press outside went to. A real browser is needed: it moves focus on a press, after the page's
 * own listeners, and to `body` when the press lands on nothing.
 */
const press = async (page: Page, target: Locator, x: number, y: number) => {
  const box = await target.boundingBox();
  if (!box) throw new Error('expected the target to be drawn | received: no box');
  await page.mouse.click(box.x + x, box.y + y);
};

test('the runner menu gives focus back after a choice, Escape and a press outside', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await expect(page.getByTestId('composer')).toBeVisible({ timeout: 20_000 });
  await dismissWorkdirPicker(page, 5_000);
  const trigger = page.getByRole('button', { name: 'Who runs this chat' });
  const list = page.getByRole('listbox', { name: 'Who runs this chat' });

  // With the keyboard only.
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(list).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(list.getByRole('option').first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();

  // A heading takes no focus, and Escape still has to reach the menu.
  await trigger.click();
  await list.getByText('External agents', { exact: true }).click();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();

  // Another control keeps the press that went to it.
  await trigger.click();
  await page.getByTestId('composer').locator('textarea').click();
  await expect(list).toBeHidden();
  await expect(page.getByTestId('composer').locator('textarea')).toBeFocused();
});

test('a select in a dialog keeps focus in the dialog however it closes', async ({ page }) => {
  await page.goto('/settings/external-api');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  const dialog = page.getByRole('dialog');
  const scope = dialog.getByRole('combobox', { name: 'Scope' });
  const list = page.getByRole('listbox');

  // The panel's padding, 4 px around the rows.
  await scope.click();
  await expect(list).toBeVisible();
  await press(page, list, 40, -2);
  await expect(scope).toBeFocused();
  await expect(list).toBeVisible();

  // Escape closes the list and not the dialog.
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(scope).toBeFocused();

  // The dialog's own background, which would take focus itself.
  await scope.click();
  await press(page, dialog, 6, 6);
  await expect(list).toBeHidden();
  await expect(scope).toBeFocused();
});

test('Escape in the delete-chat dialog gives focus back to the row button', async ({ page }) => {
  const title = `Delete focus ${Date.now()}`;
  await createBoundChat(page, title, {});
  await page.goto('/');
  const row = page.getByRole('listitem').filter({ hasText: title });
  await row.getByRole('button', { name: title }).focus();
  // The row draws its actions only while it is hovered or holds focus.
  const remove = row.getByRole('button', { name: 'Delete chat' });
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(remove).toBeFocused();
});

test('the branch menu gives focus back after a branch is chosen', async ({ page }) => {
  test.setTimeout(60_000);
  const repo = mkdtempSync(join(tmpdir(), 'mango-menu-focus-'));
  try {
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'init');
    git('branch', 'topic');
    const title = `Branch menu ${Date.now()}`;
    await createBoundChat(page, title, { workdir: repo });
    await page.goto('/');
    await page.getByText(title).first().click();

    // A chat with a working directory opens on the Git panel.
    const summary = page.locator('summary[aria-label="Change branch"]');
    await expect(summary).toBeVisible({ timeout: 15_000 });
    await summary.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Switch to topic' }).focus();
    await page.keyboard.press('Enter');
    await expect(summary).toHaveText('topic');
    await expect(page.getByRole('button', { name: 'Switch to main' })).toBeHidden();
    await expect(summary).toBeFocused();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('the settings list gives focus back after a page is chosen', async ({ page }) => {
    await page.goto('/settings/general');
    const nav = page.getByRole('navigation', { name: 'Settings navigation' });
    const toggle = nav.getByRole('button');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await nav.getByRole('link', { name: 'Agents', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/settings\/agents/);
    await expect(nav.getByRole('link', { name: 'Agents', exact: true })).toBeHidden();
    await expect(toggle).toBeFocused();
  });
});

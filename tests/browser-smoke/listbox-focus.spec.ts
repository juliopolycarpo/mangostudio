import { expect, type Page, test } from '@playwright/test';

/**
 * Choosing an option removes the row that was pressed. When the press had moved focus to that
 * row, focus fell to `body`, and Tab walked the page behind the open dialog. Only a real browser
 * shows it: a press moves focus there, and a synthetic event in the unit tests does not.
 */
async function openCreateKeyDialog(page: Page) {
  await page.goto('/settings/external-api');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  const dialog = page.getByRole('dialog');
  const scope = dialog.getByRole('combobox', { name: 'Scope' });
  await expect(scope).toBeVisible();
  return { dialog, scope, list: page.getByRole('listbox') };
}

/** Whether focus is inside the dialog, with the focused element's text for the failure message. */
async function expectFocusInDialog(page: Page, when: string): Promise<void> {
  const focused = await page.evaluate(() => {
    const element = document.activeElement;
    return {
      inside: element?.closest('[role="dialog"]') !== null,
      name: `${element?.tagName} ${element?.textContent?.slice(0, 40)}`,
    };
  });
  expect(
    focused.inside,
    `(${when}): expected focus: in the dialog | received: ${focused.name}`
  ).toBe(true);
}

test('choosing an option with the mouse keeps focus on the select', async ({ page }) => {
  const { scope, list } = await openCreateKeyDialog(page);
  const before = await scope.innerText();
  await scope.click();
  await list.getByRole('option', { selected: false }).first().click();

  await expect(list).toBeHidden();
  await expect(scope).not.toHaveText(before);
  await expect(scope).toBeFocused();
  for (const press of [1, 2, 3, 4, 5]) {
    await page.keyboard.press('Tab');
    await expectFocusInDialog(page, `Tab ${press}`);
  }

  // The keyboard still drives the control after a mouse choice.
  await scope.focus();
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeVisible();
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  await expect(list).toBeHidden();
  await expect(scope).toHaveText(before);
  await expect(scope).toBeFocused();
});

test.describe('with a touch screen', () => {
  test.use({ hasTouch: true });

  test('choosing an option with a tap keeps focus on the select', async ({ page }) => {
    const { scope, list } = await openCreateKeyDialog(page);
    const before = await scope.innerText();
    await scope.tap();
    await list.getByRole('option', { selected: false }).first().tap();

    await expect(list).toBeHidden();
    await expect(scope).not.toHaveText(before);
    await expect(scope).toBeFocused();
  });
});

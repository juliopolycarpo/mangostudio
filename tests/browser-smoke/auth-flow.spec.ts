import { expect, test } from '@playwright/test';

const uniqueEmail = () => `smoke-${Date.now()}@test.local`;

// The suite shares one signed-in account so it stays inside the API's per-IP
// rate limit. This file is the exception on purpose: signing up, logging out
// and logging back in cannot start from a session that already exists.
test.use({ storageState: { cookies: [], origins: [] } });

test('login page renders', async ({ page }) => {
  await page.goto('/login');
  await expect(page).toHaveURL(/\/login/);
  await expect(page.locator('form#login-form')).toBeVisible();
  await expect(page.locator('#email')).toBeVisible();
  await expect(page.locator('#password')).toBeVisible();
});

test('signup page renders', async ({ page }) => {
  await page.goto('/signup');
  await expect(page).toHaveURL(/\/signup/);
  await expect(page.locator('form#signup-form')).toBeVisible();
  await expect(page.locator('#name')).toBeVisible();
  await expect(page.locator('#email')).toBeVisible();
  await expect(page.locator('#password')).toBeVisible();
});

test('signup → authenticated landing → logout → login', async ({ page }) => {
  const email = uniqueEmail();
  const password = 'smoke-pass-123';
  const name = 'Smoke User';

  // Sign up
  await page.goto('/signup');
  await page.locator('#name').fill(name);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.locator('form#signup-form button[type="submit"]').click();

  // After signup lands in authenticated area (not redirected to login)
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
  await expect(page).not.toHaveURL(/\/signup/);

  // Logout
  await page.getByTestId('logout-button').click();

  // After logout redirected to login
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });

  // Log back in
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.locator('form#login-form button[type="submit"]').click();

  // Lands back in authenticated area
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
});

test('signup lands in first-run setup, resumes on reload, and skipping reaches the app', async ({
  page,
}) => {
  const email = uniqueEmail();
  const password = 'smoke-pass-123';

  const generationRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/respond')) generationRequests.push(request.url());
  });

  await page.goto('/signup');
  await page.locator('#name').fill('Setup User');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.locator('form#signup-form button[type="submit"]').click();

  // A brand-new account has nothing configured, so it is sent to setup with the
  // page it was heading for kept in the URL.
  await expect(page).toHaveURL(/\/welcome/, { timeout: 10_000 });
  await expect(page.getByTestId('onboarding-step-welcome')).toBeVisible();

  await page.getByTestId('onboarding-continue').click();
  await expect(page.getByTestId('onboarding-choose-folder')).toBeVisible({ timeout: 10_000 });

  // Progress belongs to the account, not to the tab: a reload comes back to the
  // step the flow had reached rather than to the beginning.
  await page.reload();
  await expect(page.getByTestId('onboarding-choose-folder')).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('onboarding-skip-all').click();

  await expect(page).not.toHaveURL(/\/welcome/, { timeout: 10_000 });
  await expect(page.getByTestId('logout-button')).toBeVisible({ timeout: 10_000 });

  // Skipping is not a send. Checked once the landing's composer, which would send it, is up.
  await expect(page.getByTestId('composer')).toBeVisible({ timeout: 10_000 });
  expect(
    generationRequests,
    `expected no generation request | received: ${generationRequests.join(', ')}`
  ).toEqual([]);
});

// Signing in is a client-side navigation, so whatever the tab remembers of the
// first account is still there when the second one arrives.
test('a second account signing up in the same tab starts from nothing of the first', async ({
  page,
}) => {
  const stamp = Date.now();
  const fillSignUp = async (label: string) => {
    await page.locator('#name').fill(label);
    await page.locator('#email').fill(`smoke-${label}-${stamp}@test.local`);
    await page.locator('#password').fill('smoke-pass-123');
    await page.locator('form#signup-form button[type="submit"]').click();
  };
  const composer = page.locator('textarea').first();

  await page.goto('/signup');
  await fillSignUp('first');
  await page.getByTestId('onboarding-skip-all').click({ timeout: 15_000 });
  await composer.fill('written by the first account');
  await page.getByTestId('logout-button').click();
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });

  // Through the link, not `goto`: a page load would clear the memory by itself.
  await page.locator('a[href="/signup"]').click();
  await fillSignUp('second');

  // The first account finished setup; its cached settings must not vouch for this one.
  await expect(page).toHaveURL(/\/welcome/, { timeout: 15_000 });
  await page.getByTestId('onboarding-skip-all').click();
  await expect(composer).toHaveValue('', { timeout: 10_000 });
});

test('an expired session reaches the login page once, and the same user keeps the draft', async ({
  page,
  context,
}) => {
  const email = `smoke-expired-${Date.now()}@test.local`;
  await page.goto('/signup');
  await page.locator('#name').fill('Expired User');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill('smoke-pass-123');
  await page.locator('form#signup-form button[type="submit"]').click();
  await page.getByTestId('onboarding-skip-all').click({ timeout: 15_000 });
  const composer = page.locator('textarea').first();
  await composer.fill('not sent yet');

  await context.clearCookies();
  // Any request finds out.
  await page.getByRole('button', { name: 'New chat' }).first().click();
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
  // The form has to stay: the page used to leave it again at once.
  await page.locator('#email').fill(email);
  await page.locator('#password').fill('smoke-pass-123');
  await page.locator('form#login-form button[type="submit"]').click();

  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
  await expect(composer).toHaveValue('not sent yet', { timeout: 10_000 });
});

test('the login form keeps what was typed when the window gets focus back', async ({ page }) => {
  await page.goto('/login');
  await page.locator('#email').fill('typed@test.local');

  // What the browser reports when the user returns from another tab, such as a
  // password manager. The auth client then reads the session again.
  const sessionRead = page.waitForResponse('**/api/auth/get-session');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await sessionRead;

  await expect(page.locator('#email')).toHaveValue('typed@test.local');
});

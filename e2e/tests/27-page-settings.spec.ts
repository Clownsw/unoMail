import { expect, test } from '@playwright/test';
import { ADMIN, login, openAdmin } from './helpers';

// The name and the footer are stored for the whole server, and one worker runs the specs in
// order against one server: put them back even when the test fails half-way.
test.afterEach(async ({ page }) => {
  await page
    .evaluate(async () => {
      const me = await fetch('/api/auth/me');
      if (!me.ok) return;
      const { csrf_token: csrf } = await me.json();
      await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ site_name: null, footer_text: null }),
      });
    })
    .catch(() => {});
});

test('the name and footer reach the tab, the sign-in page and the footer line', async ({ page }) => {
  await login(page, ADMIN.email, ADMIN.password);
  await openAdmin(page, 'Page settings');

  // The name: stored at once, and the tab of this page follows without a reload.
  await page.getByRole('textbox', { name: 'Site name' }).fill('Acme Mail');
  await page.getByRole('row', { name: /Site name/ }).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Setting saved')).toBeVisible();
  await expect(page).toHaveTitle(/ · Acme Mail$/);

  // The footer's placeholders are filled in with the moment and the name.
  await page.getByRole('textbox', { name: 'Footer' }).fill('© {year} {site_name} · Internal');
  await page.getByRole('row', { name: /Footer/ }).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Setting saved')).toBeVisible();

  // The sign-in page shows both, with no session of its own.
  await page.goto('/login?add=1');
  await expect(page.getByRole('heading', { level: 1, name: 'Acme Mail' })).toBeVisible();
  await expect(page.getByText(/Acme Mail · Internal$/)).toBeVisible();
  await expect(page).toHaveTitle(/ · Acme Mail$/);

  // An empty footer line hides the footer altogether.
  await page.goto('/admin/page');
  await page.getByRole('textbox', { name: 'Footer' }).fill('');
  await page.getByRole('row', { name: /Footer/ }).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Setting saved')).toBeVisible();
  await expect(page.getByText(/by riko\.dev/)).toHaveCount(0);

  // Reset puts both back to the built-in default.
  await page.getByRole('row', { name: /Footer/ }).getByRole('button', { name: 'Reset' }).click();
  await page.getByRole('row', { name: /Site name/ }).getByRole('button', { name: 'Reset' }).click();
  await expect(page).toHaveTitle(/ · unoMail$/);
  await expect(page.getByText(/© \d{4} unoMail by riko\.dev/).first()).toBeVisible();
});

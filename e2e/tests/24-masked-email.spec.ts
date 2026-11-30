import { expect, test, type Page } from '@playwright/test';
import { ADMIN, login, openAdmin, smtpDeliver, USER_PASSWORD } from './helpers';
async function auth(page: Page) { return { 'x-csrf-token': (await (await page.request.get('/api/auth/me')).json()).csrf_token as string }; }
async function account(page: Page, email: string) {
  const response = await page.request.post('/api/accounts', { headers: await auth(page), data: { email, password: USER_PASSWORD } });
  expect(response.ok(), await response.text()).toBe(true);
  const created = await response.json();
  // New mailboxes are opted out by default; these tests need one that can create masks.
  const policy = await page.request.put(`/api/accounts/${created.id}/masked-policy`, { headers: await auth(page), data: { max_masks: 100, extra_domains: [] } });
  expect(policy.ok(), await policy.text()).toBe(true);
  return created;
}
const settings = (page: Page) => page.goto('/settings?tab=masked-addresses');

test('masked addresses receive Bcc mail, reply without the primary address, and stay blocked after deletion', async ({ page, browser }) => {
  await login(page, ADMIN.email, ADMIN.password);
  const owner = await account(page, 'mask-user@e2e.test');
  await account(page, 'mask-recipient@e2e.test');
  const context = await browser.newContext();
  const recipientContext = await browser.newContext();
  try {
    const user = await context.newPage();
    await login(user, owner.email, USER_PASSWORD);
    await settings(user);
    await user.getByRole('button', { name: 'Create masked address', exact: true }).click();
    const dialog = user.getByRole('dialog');
    await dialog.getByLabel('Description', { exact: true }).fill('Shopping');
    await dialog.getByLabel('Website', { exact: true }).fill('https://shop.example/signup');
    await dialog.getByRole('group', { name: 'Address mode', exact: true }).getByRole('button', { name: 'Custom', exact: true }).click();
    await dialog.getByLabel('Masked address', { exact: true }).fill('john.doe');
    await expect(dialog.getByLabel('Full address', { exact: true })).toHaveValue('john.doe@e2e.test');
    const created = user.waitForResponse((r) => r.url().endsWith('/api/me/masked-addresses') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    const mask = await (await created).json();
    expect(mask.email).toMatch(/^john\.doe@e2e\.test$/);
    await expect(dialog).toBeHidden();
    // `hasText` matches strings case-insensitively, and here another case is another mask
    // (`John.Doe@e2e.test` below), so anchor the row on the exact, case-sensitive action label.
    const row = user.getByRole('table', { name: 'Masked addresses', exact: true }).getByRole('row')
      .filter({ has: user.getByRole('button', { name: `Delete ${mask.email}`, exact: true }) });
    await expect(row).toContainText('shop.example');
    await expect(row).toContainText('Active');
    // Case is part of the identity: the same letters in another case are a different mask.
    const upper = await user.request.post('/api/me/masked-addresses', { headers: await auth(user), data: { local_part: 'John.Doe', domain: 'e2e.test' } });
    expect(upper.ok(), await upper.text()).toBe(true);
    expect((await upper.json()).email).toBe('John.Doe@e2e.test');
    const duplicate = await user.request.post('/api/me/masked-addresses', { headers: await auth(user), data: { local_part: 'john.doe', domain: 'e2e.test' } });
    expect(duplicate.status()).toBe(409);
    const second = await (await user.request.post('/api/me/masked-addresses', { headers: await auth(user), data: { description: 'Other website' } })).json();
    await smtpDeliver('sender@remote.test', mask.email, `From: Sender <sender@remote.test>\nReply-To: mask-recipient@e2e.test\nTo: undisclosed-recipients:;\nCc: ${owner.email}, ${second.email}, colleague@remote.test\nSubject: A private masked message\nDelivered-To: forged@remote.test\n\nPlease reply using the address I wrote to.\n`);
    await user.goto('/mail');
    await user.getByTestId('email-row').filter({ hasText: 'A private masked message' }).click();
    await expect(user.getByText(`Received via ${mask.email}`, { exact: true })).toBeVisible();
    const readerUrl = user.url();
    await user.getByRole('button', { name: 'Reply all', exact: true }).click();
    const composer = user.getByRole('dialog', { name: 'New message', exact: true });
    await expect(composer.getByRole('combobox', { name: 'From', exact: true })).toHaveText(mask.email);
    await expect(composer.getByLabel('To', { exact: true })).toHaveValue('mask-recipient@e2e.test');
    await expect(composer.getByLabel('Cc', { exact: true })).toHaveValue('colleague@remote.test');
    await composer.getByLabel('Cc', { exact: true }).fill('');
    await composer.getByRole('textbox', { name: 'Message body', exact: true }).fill('My masked reply.');
    await composer.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(user.getByText('Message sent', { exact: true })).toBeVisible();
    const recipient = await recipientContext.newPage();
    await login(recipient, 'mask-recipient@e2e.test', USER_PASSWORD);
    const reply = recipient.getByTestId('email-row').filter({ hasText: 'Re: A private masked message' });
    await expect(reply).toBeVisible({ timeout: 20_000 });
    await reply.click();
    const session = await (await recipient.request.get('/jmap/session')).json();
    const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'];
    const messages = await (await recipient.request.post('/jmap/api', { headers: await auth(recipient), data: { using: [], methodCalls: [['Email/query', { accountId, filter: { subject: 'Re: A private masked message' } }, 'q'], ['Email/get', { accountId, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' } }, 'get']] } })).json();
    const email = messages.methodResponses[1][1].list[0];
    const raw = await (await recipient.request.get(`/jmap/download/${accountId}/${email.blobId}/message.eml`)).text();
    expect(email.from[0].email).toBe(mask.email);
    expect(raw).toContain(`Return-Path: <${mask.email}>`);
    expect(raw).not.toContain(owner.email);
    await page.request.patch(`/api/domains/${owner.domain_id}`, { headers: await auth(page), data: { catch_all: owner.email } });
    await settings(user);
    await row.getByRole('button', { name: 'Disable', exact: true }).click();
    await expect(row).toContainText('Disabled');
    await expect(smtpDeliver('sender@remote.test', mask.email, 'Subject: blocked\n\nblocked')).rejects.toThrow(/550/);
    await row.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(row).toContainText('Active');
    await row.getByRole('button', { name: `Delete ${mask.email}`, exact: true }).click();
    await user.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(smtpDeliver('sender@remote.test', mask.email, 'Subject: blocked\n\nblocked')).rejects.toThrow(/550/);
    await user.goto(readerUrl);
    await user.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(composer.getByRole('combobox', { name: 'From', exact: true })).toHaveText(mask.email);
    await expect(composer.getByText('Selected sending address is unavailable. Choose another address.', { exact: true })).toBeVisible();
    await composer.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(composer).toBeVisible();
    await composer.getByRole('button', { name: 'Discard draft', exact: true }).click();
  } finally {
    await page.request.patch(`/api/domains/${owner.domain_id}`, { headers: await auth(page), data: { catch_all: null } });
    await context.close(); await recipientContext.close();
  }
});

test('the generated token length is adjustable and batches create many addresses at once', async ({ page, browser }) => {
  await login(page, ADMIN.email, ADMIN.password);
  const owner = await account(page, 'mask-batch@e2e.test');
  const context = await browser.newContext();
  try {
    const user = await context.newPage();
    await login(user, owner.email, USER_PASSWORD);
    await settings(user);
    await user.getByRole('button', { name: 'Create masked address', exact: true }).click();
    const dialog = user.getByRole('dialog');
    // The preview holds a real 26-character token before anything is saved.
    const preview = dialog.getByLabel('Full address', { exact: true });
    await expect(preview).toHaveValue(/^[a-z2-7]{26}@e2e\.test$/);
    const first = await preview.inputValue();
    await dialog.getByRole('button', { name: 'Regenerate', exact: true }).click();
    await expect(preview).not.toHaveValue(first);
    // The slider goes down to the 16-character minimum and regenerates at that length.
    await dialog.getByRole('slider', { name: 'Random part length', exact: true }).press('Home');
    await expect(preview).toHaveValue(/^[a-z2-7]{16}@e2e\.test$/);
    const created = user.waitForResponse((r) => r.url().endsWith('/api/me/masked-addresses') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    const mask = await (await created).json();
    expect(mask.email).toMatch(/^[a-z2-7]{16}@e2e\.test$/);
    // A pasted batch: three create, the duplicate is reported per item while the dialog stays open.
    await user.getByRole('button', { name: 'Create batch', exact: true }).click();
    const batch = user.getByRole('dialog');
    await batch.getByLabel('Masked addresses', { exact: true }).fill('alpha\nbeta\nshop.tag\nalpha');
    const batched = user.waitForResponse((r) => r.url().endsWith('/api/me/masked-addresses/batch') && r.request().method() === 'POST');
    await batch.getByRole('button', { name: 'Create batch', exact: true }).click();
    const result = await (await batched).json();
    expect(result.created).toHaveLength(3);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].input).toBe('alpha');
    await expect(batch.getByText('3 created, 1 failed.', { exact: true })).toBeVisible();
  } finally { await context.close(); }
});

test('administrators set quotas and domains and integration tokens have mask-only JMAP access', async ({ page, browser }) => {
  await login(page, ADMIN.email, ADMIN.password);
  const owner = await account(page, 'mask-integration@e2e.test');
  const domain = await page.request.post('/api/domains', { headers: await auth(page), data: { name: 'mask-privacy.test' } });
  expect(domain.ok()).toBe(true);
  await openAdmin(page, 'Masked addresses');
  await page.getByLabel('Mailbox address', { exact: true }).fill(owner.email);
  await page.getByRole('button', { name: 'Load mailbox', exact: true }).click();
  await expect(page.getByRole('heading', { name: owner.email, exact: true })).toBeVisible();
  await page.getByLabel('Mask quota override', { exact: true }).fill('1');
  await page.getByLabel('Additional mask domains', { exact: true }).fill('mask-privacy.test');
  const policy = page.waitForResponse((r) => r.url().endsWith(`/api/accounts/${owner.id}/masked-policy`) && r.request().method() === 'PUT');
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  expect((await policy).ok()).toBe(true);
  const context = await browser.newContext(); const integration = await browser.newContext();
  try {
    const user = await context.newPage(); await login(user, owner.email, USER_PASSWORD); await settings(user);
    await user.getByRole('button', { name: 'Create masked address', exact: true }).click();
    const dialog = user.getByRole('dialog');
    await dialog.getByRole('combobox', { name: /^Domain/ }).click();
    await user.getByRole('option', { name: 'mask-privacy.test', exact: true }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(user.getByRole('button', { name: 'Create masked address', exact: true })).toBeDisabled();
    await user.getByLabel('Integration name', { exact: true }).fill('Test Password Manager');
    await user.getByRole('button', { name: 'Create token', exact: true }).click();
    const tokenField = user.getByLabel('Integration token', { exact: true }); await expect(tokenField).toBeVisible();
    const token = await tokenField.inputValue(); const headers = { authorization: `Bearer ${token}` };
    const session = await (await integration.request.get('/api/masked-email/session', { headers })).json();
    expect(JSON.stringify(session)).not.toContain(owner.email);
    const accountId = Object.keys(session.accounts)[0];
    const list = await (await integration.request.post('/api/masked-email/jmap', { headers, data: { using: ['urn:unomail:params:jmap:masked-email'], methodCalls: [['MaskedEmail/get', { accountId }, 'get'], ['Email/query', { accountId }, 'deny']] } })).json();
    expect(list.methodResponses[0][1].list[0].email).toMatch(/@mask-privacy\.test$/);
    expect(list.methodResponses[1][1].type).toBe('forbidden');
    expect((await integration.request.get('/jmap/session', { headers })).status()).toBe(401);
    const masks = await (await user.request.get('/api/me/masked-addresses')).json();
    expect((await user.request.post('/api/me/masked-addresses', { headers: await auth(user), data: {} })).status()).toBe(409);
    await user.request.delete(`/api/me/masked-addresses/${masks.items[0].id}`, { headers: await auth(user) });
    const result = await (await integration.request.post('/api/masked-email/jmap', { headers, data: { using: [], methodCalls: [['MaskedEmail/set', { accountId, create: { pm: { description: 'Password-manager entry', forDomain: 'https://website.example', emailDomain: 'mask-privacy.test' } } }, 'create']] } })).json();
    expect(result.methodResponses[0][1].created.pm.createdBy).toBe('Test Password Manager');
    await user.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect.poll(async () => (await integration.request.get('/api/masked-email/session', { headers })).status()).toBe(401);
  } finally { await context.close(); await integration.close(); }
});

import { test, expect } from '@playwright/test';
import { loginViaOidc } from './helpers/oidc-login.js';
import { localStackEnabled, skipLocalStackMessage } from './helpers/stack-env.js';

test.skip(!localStackEnabled, skipLocalStackMessage);

test('preserves the English interface and renders an injected test catalog', async ({ page }) => {
  await loginViaOidc(page);
  await page.locator('.app-spaces__settings').click();
  const dialog = page.locator('[data-settings-dialog]');
  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  await expect(dialog.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(dialog.locator('.settings-dialog__section').first().locator('.settings-dialog__row-title')).toHaveText([
    'Keyboard shortcuts', 'Follow system theme', 'Welcome & shortcuts',
  ]);
  await expect(close).toBeVisible();
  await expect(close).toHaveAttribute('title', 'Close');

  // Injected messages exercise Vue I18n without shipping another language or preference UI.
  await page.evaluate(async () => {
    const { i18n, setLocaleMessages } = await import('/src/i18n/index.ts');
    setLocaleMessages('de', {
      settingsDialog: { settings: 'Einstellungen' },
      welcomeModal: {
        welcomeToThundermail: 'Willkommen bei Thundermail',
        composeWithConfidenceKeepYourContactsCloseAndOrganize:
          'Verfassen Sie unbesorgt Nachrichten, behalten Sie Ihre Kontakte im Blick und organisieren Sie Ihre E-Mails wie in Thunderbird.',
      },
    });
    setLocaleMessages('fr', {
      welcomeModal: {
        welcomeToThundermail: 'Bienvenue dans Thundermail',
        composeWithConfidenceKeepYourContactsCloseAndOrganize:
          'Rédigez vos messages en toute confiance, gardez vos contacts à portée de main et organisez vos courriels comme dans Thunderbird.',
      },
    });
    i18n.global.locale.value = 'de';
  });
  await expect(dialog.getByRole('heading', { name: 'Einstellungen' })).toBeVisible();
  await expect(close).toBeVisible();
  await page.evaluate(async () => {
    const { i18n, setLocaleMessages } = await import('/src/i18n/index.ts');
    i18n.global.locale.value = 'en';
  });
  await expect(dialog.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();

  await page.setViewportSize({ width: 640, height: 720 });
  await dialog.getByRole('button', { name: 'Show welcome', exact: true }).click();
  await page.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    i18n.global.locale.value = 'de';
  });
  const welcome = page.getByRole('dialog', { name: 'Willkommen bei Thundermail' });
  const title = welcome.getByRole('heading', { level: 1 });
  const closeWelcome = welcome.getByRole('button', { name: 'Close welcome' });
  await expect(title).toBeVisible();
  await expect(closeWelcome).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const closeLeft = await closeWelcome.evaluate((button) => button.getBoundingClientRect().left);
  const titleRight = await title.evaluate((heading) => heading.getBoundingClientRect().right);
  expect(titleRight).toBeLessThan(closeLeft);

  await page.setViewportSize({ width: 821, height: 720 });
  expect(await title.evaluate((heading) => heading.getBoundingClientRect().right))
    .toBeLessThan(await closeWelcome.evaluate((button) => button.getBoundingClientRect().left));

  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopTitle = await title.evaluate((heading) => {
    const lineHeight = parseFloat(getComputedStyle(heading).lineHeight);
    const { height, right } = heading.getBoundingClientRect();
    return { lines: Math.round(height / lineHeight), right, overflows: heading.scrollWidth > heading.clientWidth };
  });
  const desktopCloseLeft = await closeWelcome.evaluate((button) => button.getBoundingClientRect().left);
  expect(desktopTitle.lines).toBe(1);
  expect(desktopTitle.overflows).toBe(false);
  expect(desktopTitle.right).toBeLessThan(desktopCloseLeft);

  await page.setViewportSize({ width: 320, height: 256 });
  expect(await welcome.evaluate((panel) =>
    getComputedStyle(panel).overflowY === 'auto' && panel.scrollHeight > panel.clientHeight)).toBe(true);
  const getStarted = welcome.getByRole('button', { name: 'Get Started', exact: true });
  await getStarted.scrollIntoViewIfNeeded();
  await expect(getStarted).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 240, height: 421 });
  await page.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    i18n.global.locale.value = 'fr';
  });
  const frenchWelcome = page.getByRole('dialog', { name: 'Bienvenue dans Thundermail' });
  expect(await frenchWelcome.evaluate((panel) =>
    getComputedStyle(panel).overflowY === 'auto' && panel.scrollHeight > panel.clientHeight)).toBe(true);
  const frenchGetStarted = frenchWelcome.getByRole('button', { name: 'Get Started', exact: true });
  await frenchGetStarted.scrollIntoViewIfNeeded();
  await expect(frenchGetStarted).toBeInViewport({ ratio: 1 });
  await frenchGetStarted.click();
  await expect(frenchWelcome).toBeHidden();
  await page.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    i18n.global.locale.value = 'en';
  });
});

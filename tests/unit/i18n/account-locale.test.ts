// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setLocaleMessages } from '../../../src/i18n';
import { initializeAccountLocale } from '../../../src/i18n/account-locale';

const { initOidc } = vi.hoisted(() => ({ initOidc: vi.fn() }));
vi.mock('../../../src/services/auth', () => ({ initOidc }));

beforeEach(() => {
  setLocaleMessages('de', {});
  setLocaleMessages('fr', {});
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-FR', 'en-US']);
  initOidc.mockReset();
});

afterEach(() => {
  i18n.global.locale.value = 'en';
  document.documentElement.lang = 'en';
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('initial account locale', () => {
  it.each([
    ['de-DE', 'de'],
    ['zz-ZZ', 'fr'],
    [undefined, 'fr'],
  ])('uses the ID token locale %s when available', async (locale, expected) => {
    initOidc.mockResolvedValue({ isUserLoggedIn: true, getDecodedIdToken: () => ({ locale }) });
    await initializeAccountLocale(false);
    expect(i18n.global.locale.value).toBe(expected);
    expect(document.documentElement.lang).toBe(expected);
  });

  it('uses the browser language when Keycloak initialization fails', async () => {
    initOidc.mockRejectedValue(new Error('network unavailable'));
    await initializeAccountLocale(false);
    expect(document.documentElement.lang).toBe('fr');
  });

  it('uses the browser language for app-password mode without initializing Keycloak', async () => {
    await initializeAccountLocale(true);
    expect(document.documentElement.lang).toBe('fr');
    expect(initOidc).not.toHaveBeenCalled();
  });

  it('uses the developer override without initializing Keycloak', async () => {
    vi.stubEnv('VITE_LOCALE', 'de');
    await initializeAccountLocale(false);
    expect(document.documentElement.lang).toBe('de');
    expect(initOidc).not.toHaveBeenCalled();
  });
});

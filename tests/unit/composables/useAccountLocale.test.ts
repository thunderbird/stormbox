// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, reactive } from 'vue';

import { initializeAccountLocale, useAccountLocale } from '../../../src/composables/useAccountLocale';
import { i18n, setLocaleMessages } from '../../../src/i18n';

const { getOidc } = vi.hoisted(() => ({ getOidc: vi.fn() }));
vi.mock('../../../src/services/auth', () => ({ getOidc, initOidc: async () => getOidc() }));

const userInfo = vi.fn();
const account = reactive({ accountId: null as number | null });
const TestApp = defineComponent({
  setup() {
    useAccountLocale(account);
    return () => null;
  },
});

beforeEach(() => {
  setLocaleMessages('de', {});
  setLocaleMessages('fr', {});
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-FR', 'en-US']);
  vi.stubGlobal('fetch', userInfo);
  getOidc.mockReset().mockReturnValue({
    isUserLoggedIn: true,
    issuerUri: 'https://auth.example.org/realms/tbpro',
    getDecodedIdToken: () => ({ sub: 'test-user' }),
    getTokens: async () => ({ accessToken: 'test-token', decodedIdToken: { sub: 'test-user' } }),
  });
});

afterEach(() => {
  account.accountId = null;
  i18n.global.locale.value = 'en';
  document.documentElement.lang = 'en';
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  userInfo.mockReset();
});

function profile(locale?: string, sub = 'test-user'): Response {
  return Response.json({ sub, locale });
}

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('account locale', () => {
  it('sets the ID token language before mounting or connecting to the mail account', async () => {
    getOidc.mockReturnValue({ isUserLoggedIn: true, getDecodedIdToken: () => ({ locale: 'de-DE' }) });
    await initializeAccountLocale(false);
    expect(i18n.global.locale.value).toBe('de');
    expect(document.documentElement.lang).toBe('de');

    const wrapper = mount(TestApp);
    try {
      expect(document.documentElement.lang).toBe('de');
      expect(userInfo).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('applies the Keycloak language at sign-in and rechecks it when Stormbox regains focus', async () => {
    userInfo.mockResolvedValueOnce(profile('de-DE')).mockResolvedValueOnce(profile());
    await initializeAccountLocale(false);
    const wrapper = mount(TestApp);
    try {
      expect(document.documentElement.lang).toBe('fr');
      account.accountId = 1;
      await nextTick();
      await flushPromises();
      expect(i18n.global.locale.value).toBe('de');
      expect(document.documentElement.lang).toBe('de');
      expect(userInfo).toHaveBeenCalledWith(
        'https://auth.example.org/realms/tbpro/protocol/openid-connect/userinfo',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
        }),
      );

      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      expect(document.documentElement.lang).toBe('fr');
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps the current language on a failed or mismatched lookup and resets it on sign-out', async () => {
    userInfo.mockResolvedValueOnce(profile('de'))
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(profile('fr', 'different-user'));
    account.accountId = 1;
    const wrapper = mount(TestApp);
    try {
      await flushPromises();
      expect(document.documentElement.lang).toBe('de');

      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      expect(document.documentElement.lang).toBe('de');

      account.accountId = null;
      await nextTick();
      expect(document.documentElement.lang).toBe('fr');
    } finally {
      wrapper.unmount();
    }
  });

  it('applies the latest successful lookup and drops pending responses on sign-out', async () => {
    const first = pendingResponse();
    const second = pendingResponse();
    const pendingAtSignOut = pendingResponse();
    userInfo.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(pendingAtSignOut.promise);
    account.accountId = 1;
    const wrapper = mount(TestApp);
    try {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await flushPromises();
      second.resolve(profile('de'));
      await flushPromises();
      first.resolve(profile('en'));
      await flushPromises();
      expect(document.documentElement.lang).toBe('de');

      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      account.accountId = null;
      await nextTick();
      pendingAtSignOut.resolve(profile('de'));
      await flushPromises();
      expect(document.documentElement.lang).toBe('fr');
    } finally {
      wrapper.unmount();
    }
  });

  it('uses the browser language when signed in with an app password', async () => {
    await initializeAccountLocale(true);
    expect(getOidc).not.toHaveBeenCalled();
    getOidc.mockReturnValue(undefined);
    account.accountId = 1;
    const wrapper = mount(TestApp);
    try {
      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      expect(document.documentElement.lang).toBe('fr');
      expect(userInfo).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('uses the developer override without requesting UserInfo', async () => {
    vi.stubEnv('VITE_LOCALE', 'de');
    await initializeAccountLocale(false);
    account.accountId = 1;
    const wrapper = mount(TestApp);
    try {
      window.dispatchEvent(new Event('focus'));
      await flushPromises();
      expect(document.documentElement.lang).toBe('de');
      expect(userInfo).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });
});

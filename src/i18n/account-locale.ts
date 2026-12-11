import { initOidc } from '../services/auth';
import { i18n, resolvePreferredLocale } from './index';

export async function initializeAccountLocale(appPasswordMode: boolean): Promise<void> {
  const override = import.meta.env.VITE_LOCALE;
  let accountLocale: string | undefined;

  if (!override && !appPasswordMode) {
    try {
      const oidc = await initOidc();
      if (oidc?.isUserLoggedIn) accountLocale = oidc.getDecodedIdToken().locale;
    } catch {
      // The auth store reports initialization errors after mount.
    }
  }

  const preferences = override ? [override] : navigator.languages;
  const locale = resolvePreferredLocale(accountLocale ? [accountLocale, ...preferences] : preferences);
  i18n.global.locale.value = locale;
  document.documentElement.lang = locale;

  if (override && locale === 'en' && !/^en(?:-|$)/i.test(override)) {
    console.warn('Requested Stormbox locale is unavailable:', override);
  }
}

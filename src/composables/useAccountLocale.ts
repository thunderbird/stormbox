import { useEventListener } from '@vueuse/core';
import { createKeycloakUtils } from 'oidc-spa/keycloak';
import { onScopeDispose, watch } from 'vue';

import { i18n, resolvePreferredLocale } from '../i18n';
import { getOidc, initOidc } from '../services/auth';
import type { useAuthStore } from '../stores/auth-store';

function applyLocale(accountLocale?: unknown): void {
  const override = import.meta.env.VITE_LOCALE;
  const preferences = override
    ? [override]
    : typeof accountLocale === 'string'
      ? [accountLocale, ...navigator.languages]
      : navigator.languages;
  const locale = resolvePreferredLocale(preferences);
  i18n.global.locale.value = locale;
  document.documentElement.lang = locale;
}

export async function initializeAccountLocale(appPasswordMode: boolean): Promise<void> {
  const override = import.meta.env.VITE_LOCALE;
  applyLocale();
  if (override) {
    if (i18n.global.locale.value === 'en' && !/^en(?:-|$)/i.test(override)) {
      console.warn('Requested Stormbox locale is unavailable:', override);
    }
    return;
  }
  if (appPasswordMode) return;

  try {
    const oidc = await initOidc();
    if (oidc?.isUserLoggedIn) applyLocale(oidc.getDecodedIdToken().locale);
  } catch {
    // The auth store reports initialization errors after mount.
  }
}

export function useAccountLocale(authStore: Pick<ReturnType<typeof useAuthStore>, 'accountId'>): void {
  if (import.meta.env.VITE_LOCALE) return;

  let lastRequest = 0;
  let ignoreThrough = 0;
  async function syncLocale(): Promise<void> {
    const accountId = authStore.accountId;
    const oidc = getOidc();
    if (accountId == null || !oidc?.isUserLoggedIn) return;
    const request = ++lastRequest;

    try {
      const { accessToken, decodedIdToken } = await oidc.getTokens();
      const { sub, locale } = await createKeycloakUtils({ issuerUri: oidc.issuerUri })
        .fetchUserInfo({ accessToken });
      // OpenID Connect Core §5.3.2 requires the UserInfo subject to match the ID token.
      if (request > ignoreThrough && accountId === authStore.accountId
        && sub && sub === decodedIdToken.sub) {
        ignoreThrough = request;
        applyLocale(locale);
      }
    } catch {
      // Keep the active language if Keycloak is temporarily unavailable.
    }
  }

  watch(() => authStore.accountId, (accountId) => {
    ignoreThrough = lastRequest;
    if (accountId == null) applyLocale();
    else void syncLocale();
  });
  void syncLocale();
  useEventListener(window, 'focus', syncLocale);
  useEventListener(document, 'visibilitychange', () => {
    if (document.visibilityState === 'visible') void syncLocale();
  });
  useEventListener(window, 'pageshow', (event) => {
    if (event.persisted) void syncLocale();
  });
  onScopeDispose(() => { ignoreThrough = lastRequest; });
}

// @vitest-environment happy-dom

import {
  afterEach, describe, it, expect, beforeEach, vi,
} from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const authService = vi.hoisted(() => ({
  initOidc: vi.fn(async () => null as any),
  getOidc: vi.fn(() => null as any),
}));

// services/auth.js calls oidcEarlyInit({ BASE_URL: '/' }) at module
// load and throws under happy-dom unless the OIDC bootstrap is stubbed.
vi.mock('../../../src/services/auth', () => authService);

// The store navigates through services/navigation so the redirect can be
// observed here without a real page load.
const navigation = vi.hoisted(() => ({
  currentHref: vi.fn(() => 'https://webmail.thundermail.com/'),
  replaceLocation: vi.fn(),
  reloadLocation: vi.fn(),
}));
vi.mock('../../../src/services/navigation', () => navigation);

// STAFF_APP_URL is fixed at build time; expose it as a getter so each
// test can pick the origin staff are sent to (empty disables the redirect).
const definesOverrides = vi.hoisted(() => ({
  STAFF_APP_URL: '',
  JMAP_SERVER_URL: undefined as string | undefined,
}));
vi.mock('../../../src/defines', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/defines')>();
  return {
    ...actual,
    get STAFF_APP_URL() { return definesOverrides.STAFF_APP_URL; },
    get JMAP_SERVER_URL() { return definesOverrides.JMAP_SERVER_URL ?? actual.JMAP_SERVER_URL; },
  };
});

// Inject a fake repository so logout can dispatch stopSyncAccount
// without needing a real shared worker.
import {
  __setRepositoryForTests,
  __resetRepositoryForTests,
} from '../../../src/composables/useRepository';
import { useAuthStore } from '../../../src/stores/auth-store';
import { AUTH_STATE } from '../../../src/constants/states';
import { DatabaseUnavailableError } from '../../../src/db/availability';

function makeRepo() {
  return {
    subscribe() { return () => {}; },
    startSyncAccount: vi.fn().mockResolvedValue({ accountId: 42 }),
    updateSyncAccountAuth: vi.fn().mockResolvedValue({ updated: true }),
    stopSyncAccount: vi.fn().mockResolvedValue(undefined),
  };
}

function oidcTokens(accessToken: string, issuedAtTime: number, name?: string) {
  return {
    accessToken,
    issuedAtTime,
    accessTokenExpirationTime: issuedAtTime + 60_000,
    getServerDateNow: () => Date.now(),
    decodedIdToken: { email: 'tester@example.com', ...(name === undefined ? {} : { name }) },
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  __resetRepositoryForTests();
  definesOverrides.STAFF_APP_URL = '';
  definesOverrides.JMAP_SERVER_URL = undefined;
  navigation.currentHref.mockReset();
  navigation.currentHref.mockReturnValue('https://webmail.thundermail.com/');
  navigation.replaceLocation.mockReset();
  navigation.reloadLocation.mockReset();
  authService.initOidc.mockReset();
  authService.initOidc.mockResolvedValue(null);
  authService.getOidc.mockReset();
  authService.getOidc.mockReturnValue(null);
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => vi.restoreAllMocks());

describe('auth-store', () => {
  it.each([
    'mail.thundermail.com',
    'mail.stage-thundermail.com',
  ])('connects directly to %s', async (serverHost) => {
    definesOverrides.JMAP_SERVER_URL = `https://${serverHost}`;
    const repo = makeRepo();
    __setRepositoryForTests(repo);
    const store = useAuthStore();
    await store.connectWithPassword({ username: 'tester', password: 'secret' });
    expect(repo.startSyncAccount).toHaveBeenCalledWith(expect.objectContaining({
      sessionUrl: `https://${serverHost}/.well-known/jmap`,
      serverOrigin: `https://${serverHost}`,
    }));
    expect(store.serverHostname).toBe(serverHost);
  });

  it.each(['initialization', 'token read'])('keeps database recovery visible after delayed OIDC %s', async (phase) => {
    let resume!: (value: any) => void;
    const pending = new Promise(resolve => { resume = resolve; });
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockResolvedValue(oidcTokens('initial-token', 1_000)),
      subscribeToTokensChange: vi.fn(() => ({ unsubscribeFromTokensChange: vi.fn() })),
    };
    authService.getOidc.mockReturnValue(oidc);
    authService.initOidc.mockResolvedValue(oidc);
    if (phase === 'initialization') authService.initOidc.mockReturnValue(pending);
    else oidc.getTokens.mockReturnValue(pending);
    const repo = makeRepo();
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();
    const initialized = authStore.initialize();
    await Promise.resolve();
    authStore.reportDatabaseError(new DatabaseUnavailableError());
    resume(phase === 'initialization' ? oidc : oidcTokens('late-token', 2_000));
    await initialized;
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    expect(authStore.databaseUnavailable).toBe(true);
    expect(repo.startSyncAccount).not.toHaveBeenCalled();
    await authStore.retryOidc();
    expect(navigation.reloadLocation).toHaveBeenCalledOnce();
    authStore.$reset();
  });

  it('reloads all app initialization when retrying a database connection failure', async () => {
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockResolvedValue(oidcTokens('initial-token', 1_000)),
      subscribeToTokensChange: vi.fn(() => ({ unsubscribeFromTokensChange: vi.fn() })),
    };
    authService.getOidc.mockReturnValue(oidc);
    const repo = makeRepo();
    repo.startSyncAccount.mockRejectedValue(new DatabaseUnavailableError());
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();
    try {
      await expect(authStore.connectViaOidc()).resolves.toBe(false);
      expect(authStore.databaseUnavailable).toBe(true);
      await authStore.retryOidc();
      expect(navigation.reloadLocation).toHaveBeenCalledOnce();
      expect(repo.startSyncAccount).toHaveBeenCalledOnce();
    } finally {
      authStore.$reset();
    }
  });

  it('redirects an unauthenticated OIDC startup once and shows a connection state', async () => {
    const oidc = { isUserLoggedIn: false, login: vi.fn(() => new Promise(() => {})) };
    authService.initOidc.mockResolvedValue(oidc);
    authService.getOidc.mockReturnValue(oidc);
    const authStore = useAuthStore();

    void authStore.initialize();
    await vi.waitFor(() => expect(oidc.login).toHaveBeenCalledOnce());
    expect(authStore.status).toBe(AUTH_STATE.CONNECTING);
    expect(sessionStorage.getItem('stormbox.oidcRedirectPending')).toBe('1');
    await authStore.initialize();
    await authStore.connectViaOidc();
    expect(oidc.login).toHaveBeenCalledOnce();
  });

  it.each(['query', 'persisted'])('gives %s app-password selection precedence over OIDC', async (mode) => {
    if (mode === 'query') window.history.replaceState(null, '', '/?app-password&auto-login=1');
    else localStorage.setItem('stormbox.appPassword', '1');
    const repo = makeRepo();
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();

    await authStore.initialize();
    expect(authStore.appPasswordMode).toBe(true);
    expect(authService.initOidc).not.toHaveBeenCalled();
    expect(authStore.status).toBe(AUTH_STATE.OIDC_READY);
    authStore.displayName = 'Previous Account';
    await expect(authStore.connectWithPassword({ username: 'tester', password: 'secret' })).resolves.toBe(true);
    expect(authStore.displayName).toBeNull();
    expect(repo.startSyncAccount).toHaveBeenCalledWith(expect.objectContaining({
      auth: { kind: 'basic', username: 'tester', password: 'secret' },
    }));
  });

  it.each([
    ['  Taylor Example  ', 'Taylor Example'],
    ['   ', null],
    [undefined, null],
  ])('connects an authenticated startup with name claim %j and clears the redirect guard', async (name, expectedName) => {
    sessionStorage.setItem('stormbox.oidcRedirectPending', '1');
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockResolvedValue(oidcTokens('initial-token', 1_000, name)),
      subscribeToTokensChange: vi.fn(() => ({ unsubscribeFromTokensChange: vi.fn() })),
    };
    authService.initOidc.mockResolvedValue(oidc);
    authService.getOidc.mockReturnValue(oidc);
    __setRepositoryForTests(makeRepo());
    const authStore = useAuthStore();
    try {
      await authStore.initialize();
      expect(authStore.status).toBe(AUTH_STATE.CONNECTED);
      expect(authStore.displayName).toBe(expectedName);
      expect(authStore.username).toBe('tester@example.com');
      expect(sessionStorage.getItem('stormbox.oidcRedirectPending')).toBeNull();
    } finally {
      authStore.$reset();
    }
  });

  it('requires an explicit retry after an unauthenticated return', async () => {
    sessionStorage.setItem('stormbox.oidcRedirectPending', '1');
    const oidc = { isUserLoggedIn: false, login: vi.fn(() => new Promise(() => {})) };
    authService.initOidc.mockResolvedValue(oidc);
    authService.getOidc.mockReturnValue(oidc);
    const authStore = useAuthStore();

    await authStore.initialize();
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    expect(authStore.error).toMatch(/sign-in did not complete/i);
    expect(oidc.login).not.toHaveBeenCalled();
    await authStore.initialize();
    expect(oidc.login).not.toHaveBeenCalled();

    void authStore.retryOidc();
    await vi.waitFor(() => expect(oidc.login).toHaveBeenCalledOnce());
    expect(authStore.status).toBe(AUTH_STATE.CONNECTING);
  });

  it('reports library initialization errors and reloads only for an explicit retry', async () => {
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
    sessionStorage.setItem('stormbox.oidcRedirectPending', '1');
    const oidc = {
      isUserLoggedIn: false,
      initializationError: Object.assign(new Error('Developer diagnostics with issuer and client IDs'), {
        isAuthServerLikelyDown: true,
      }),
      login: vi.fn(),
    };
    authService.initOidc.mockResolvedValue(oidc);
    authService.getOidc.mockReturnValue(oidc);
    const authStore = useAuthStore();

    await authStore.initialize();
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    expect(authStore.authServerUnavailable).toBe(true);
    expect(authStore.error).toBe('The sign-in service is unavailable. Please try again later.');
    expect(diagnostics).toHaveBeenCalledWith('Could not initialize OIDC sign-in', oidc.initializationError);
    expect(oidc.login).not.toHaveBeenCalled();
    expect(navigation.reloadLocation).not.toHaveBeenCalled();
    await authStore.retryOidc();
    expect(navigation.reloadLocation).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem('stormbox.oidcRedirectPending')).toBeNull();
  });

  it('reports a bootstrap rejection with an explicit reload retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    authService.initOidc.mockRejectedValue(new Error('Discovery failed'));
    const authStore = useAuthStore();

    await authStore.initialize();
    expect(authStore.authServerUnavailable).toBe(false);
    expect(authStore.error).toBe('Sign-in could not be initialized. Please try again later.');
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    await authStore.retryOidc();
    expect(navigation.reloadLocation).toHaveBeenCalledOnce();
  });

  it('reports redirect failures without automatically retrying them', async () => {
    const oidc = { isUserLoggedIn: false, login: vi.fn().mockRejectedValue(new Error('Redirect failed')) };
    authService.initOidc.mockResolvedValue(oidc);
    authService.getOidc.mockReturnValue(oidc);
    const authStore = useAuthStore();

    await authStore.initialize();
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    expect(authStore.error).toBe('Redirect failed');
    expect(oidc.login).toHaveBeenCalledOnce();
    await authStore.initialize();
    expect(oidc.login).toHaveBeenCalledOnce();
  });

  it('restores a retry state when the login page is left through browser Back', async () => {
    const oidc = { isUserLoggedIn: false, login: vi.fn(() => new Promise(() => {})) };
    authService.initOidc.mockResolvedValue(oidc);
    authService.getOidc.mockReturnValue(oidc);
    const authStore = useAuthStore();

    void authStore.initialize();
    await vi.waitFor(() => expect(oidc.login).toHaveBeenCalledOnce());
    authStore.cancelOidcLogin();
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    expect(authStore.error).toMatch(/sign-in did not complete/i);
    void authStore.retryOidc();
    await vi.waitFor(() => expect(oidc.login).toHaveBeenCalledTimes(2));
    expect(authStore.status).toBe(AUTH_STATE.CONNECTING);
  });

  it('turns a token-read failure into a retryable auth failure', async () => {
    const unsubscribeFromTokensChange = vi.fn();
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockRejectedValue(new Error('Token unavailable')),
      subscribeToTokensChange: vi.fn(() => ({ unsubscribeFromTokensChange })),
    };
    authService.getOidc.mockReturnValue(oidc);
    const authStore = useAuthStore();

    await expect(authStore.connectViaOidc()).resolves.toBe(false);
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    expect(authStore.error).toBe('Token unavailable');
    expect(unsubscribeFromTokensChange).toHaveBeenCalledOnce();
  });

  it('refreshes the display name and forwards rotated OIDC access tokens to the active JMAP worker', async () => {
    let publishTokens: ((tokens: any) => void) | null = null;
    const unsubscribeFromTokensChange = vi.fn();
    const initialTokens = oidcTokens('initial-token', 1_000, 'Taylor Example');
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockResolvedValue(initialTokens),
      subscribeToTokensChange: vi.fn((listener) => {
        publishTokens = listener;
        return { unsubscribeFromTokensChange };
      }),
    };
    authService.getOidc.mockReturnValue(oidc);
    const repo = makeRepo();
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();

    await expect(authStore.connectViaOidc()).resolves.toBe(true);
    expect(repo.startSyncAccount).toHaveBeenCalledWith(expect.objectContaining({
      auth: {
        kind: 'bearer',
        token: 'initial-token',
        issuedAt: 1_000,
        expiresAt: 61_000,
      },
    }));

    expect(authStore.displayName).toBe('Taylor Example');
    publishTokens!(oidcTokens('rotated-token', 2_000, 'Alice Walker'));
    expect(authStore.displayName).toBe('Alice Walker');
    await vi.waitFor(() => {
      expect(repo.updateSyncAccountAuth).toHaveBeenCalledWith(
        42,
        {
          token: 'rotated-token',
          issuedAt: 2_000,
          expiresAt: 62_000,
        },
      );
    });

    publishTokens!(initialTokens);
    expect(authStore.displayName).toBe('Alice Walker');
    publishTokens!({ ...oidcTokens('access-only-token', 3_000), decodedIdToken: undefined });
    expect(authStore.displayName).toBe('Alice Walker');
    publishTokens!(oidcTokens('unnamed-token', 4_000));
    expect(authStore.displayName).toBeNull();

    authStore.$reset();
    expect(unsubscribeFromTokensChange).toHaveBeenCalledOnce();
  });

  it('forwards a rotation that arrives while the worker is starting', async () => {
    let publishTokens: ((tokens: any) => void) | null = null;
    let finishStart: ((value: { accountId: number }) => void) | null = null;
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockResolvedValue(oidcTokens('initial-token', 1_000)),
      subscribeToTokensChange: vi.fn((listener) => {
        publishTokens = listener;
        return { unsubscribeFromTokensChange: vi.fn() };
      }),
    };
    authService.getOidc.mockReturnValue(oidc);
    const repo = makeRepo();
    repo.startSyncAccount.mockImplementationOnce(() => new Promise((resolve) => {
      finishStart = resolve;
    }));
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();

    const connecting = authStore.connectViaOidc();
    await vi.waitFor(() => expect(repo.startSyncAccount).toHaveBeenCalledOnce());
    expect(oidc.subscribeToTokensChange.mock.invocationCallOrder[0])
      .toBeLessThan(oidc.getTokens.mock.invocationCallOrder[0]);
    publishTokens!(oidcTokens('rotated-token', 2_000));
    finishStart!({ accountId: 42 });

    await expect(connecting).resolves.toBe(true);
    expect(repo.updateSyncAccountAuth).toHaveBeenLastCalledWith(42, {
      token: 'rotated-token',
      issuedAt: 2_000,
      expiresAt: 62_000,
    });

    authStore.$reset();
    const callsAfterReset = repo.updateSyncAccountAuth.mock.calls.length;
    publishTokens!(oidcTokens('late-token', 3_000));
    await Promise.resolve();
    expect(repo.updateSyncAccountAuth).toHaveBeenCalledTimes(callsAfterReset);
  });

  it('renews and forwards a short-lived OIDC token before it expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn()
        .mockResolvedValueOnce(oidcTokens('initial-token', 10_000))
        .mockResolvedValueOnce(oidcTokens('initial-token', 10_000))
        .mockResolvedValueOnce(oidcTokens('rotated-token', 45_000)),
      subscribeToTokensChange: vi.fn(() => ({
        unsubscribeFromTokensChange: vi.fn(),
      })),
    };
    authService.getOidc.mockReturnValue(oidc);
    const repo = makeRepo();
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();

    try {
      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      repo.updateSyncAccountAuth.mockClear();

      await vi.advanceTimersByTimeAsync(34_999);
      expect(oidc.getTokens).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => {
        expect(repo.updateSyncAccountAuth).toHaveBeenCalledWith(42, {
          token: 'rotated-token',
          issuedAt: 45_000,
          expiresAt: 105_000,
        });
      });
    } finally {
      authStore.$reset();
      vi.useRealTimers();
    }
  });

  it('retries a rejected worker update without waiting for another rotation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    let publishTokens: ((tokens: any) => void) | null = null;
    const tokens = oidcTokens('current-token', 10_000);
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockResolvedValue(tokens),
      subscribeToTokensChange: vi.fn((listener) => {
        publishTokens = listener;
        return { unsubscribeFromTokensChange: vi.fn() };
      }),
    };
    authService.getOidc.mockReturnValue(oidc);
    const repo = makeRepo();
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      repo.updateSyncAccountAuth.mockReset()
        .mockRejectedValueOnce(new Error('worker temporarily unavailable'))
        .mockResolvedValue({ updated: true });

      publishTokens!(oidcTokens('rotated-token', 20_000));
      await vi.advanceTimersByTimeAsync(0);
      expect(repo.updateSyncAccountAuth).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(repo.updateSyncAccountAuth).toHaveBeenCalledTimes(2);
      expect(repo.updateSyncAccountAuth).toHaveBeenLastCalledWith(42, {
        token: 'rotated-token',
        issuedAt: 20_000,
        expiresAt: 80_000,
      });
    } finally {
      authStore.$reset();
      consoleWarn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not report a renewable connection when the worker rejects auth updates', async () => {
    const oidc = {
      isUserLoggedIn: true,
      getTokens: vi.fn().mockResolvedValue(oidcTokens('current-token', 1_000, 'Taylor Example')),
      subscribeToTokensChange: vi.fn(() => ({
        unsubscribeFromTokensChange: vi.fn(),
      })),
    };
    authService.getOidc.mockReturnValue(oidc);
    const repo = makeRepo();
    repo.updateSyncAccountAuth.mockResolvedValueOnce({ updated: false });
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();

    await expect(authStore.connectViaOidc()).resolves.toBe(false);
    expect(authStore.status).toBe(AUTH_STATE.FAILED);
    expect(authStore.accountId).toBeNull();
    expect(authStore.displayName).toBeNull();
    expect(authStore.error).toMatch(/renewable JMAP authentication/i);
  });

  it('logout clears in-memory account state and quota (R-1.4)', async () => {
    const repo = makeRepo();
    __setRepositoryForTests(repo);
    const authStore = useAuthStore();

    // Simulate the post-connect snapshot.
    authStore.status = AUTH_STATE.CONNECTED;
    authStore.accountId = 42;
    authStore.username = 'tester@example.com';
    authStore.displayName = 'Taylor Example';
    authStore.error = 'previous transient';
    authStore.quotaUsedBytes = 1024;
    authStore.quotaHardLimitBytes = 1024 * 1024;

    await authStore.logout();

    expect(repo.stopSyncAccount).toHaveBeenCalledWith(42);
    expect(authStore.status).toBe(AUTH_STATE.IDLE);
    expect(authStore.accountId).toBeNull();
    expect(authStore.username).toBeNull();
    expect(authStore.displayName).toBeNull();
    expect(authStore.error).toBeNull();
    expect(authStore.quotaUsedBytes).toBeNull();
    expect(authStore.quotaHardLimitBytes).toBeNull();
    expect(authStore.hasStorageQuota).toBe(false);
  });

  it('logout still resets local state even when stopSyncAccount throws (defensive teardown)', async () => {
    const repo = makeRepo();
    repo.stopSyncAccount.mockRejectedValueOnce(new Error('worker gone'));
    __setRepositoryForTests(repo);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const authStore = useAuthStore();

    authStore.status = AUTH_STATE.CONNECTED;
    authStore.accountId = 9;
    authStore.username = 'bob@example.com';

    await authStore.logout();

    expect(consoleWarn).toHaveBeenCalled();
    expect(authStore.status).toBe(AUTH_STATE.IDLE);
    expect(authStore.accountId).toBeNull();
    expect(authStore.username).toBeNull();
    consoleWarn.mockRestore();
  });

  it('storage quota: percentage clamps to 100 and hides when no hard limit (R-7.1 / R-7.2)', () => {
    const authStore = useAuthStore();

    expect(authStore.hasStorageQuota).toBe(false);
    expect(authStore.storagePercentUsed).toBe(0);

    authStore.quotaUsedBytes = 512;
    authStore.quotaHardLimitBytes = 1024;
    expect(authStore.hasStorageQuota).toBe(true);
    expect(authStore.storagePercentUsed).toBe(50);
    expect(authStore.storageProgressWidth).toBe('50%');

    // Over-quota usage is clamped so the bar never overflows.
    authStore.quotaUsedBytes = 5_000;
    expect(authStore.storagePercentUsed).toBe(100);

    // Removing the hard limit (server stopped advertising it) flips
    // hasStorageQuota off so the indicator hides per R-7.2.
    authStore.quotaHardLimitBytes = null;
    expect(authStore.hasStorageQuota).toBe(false);
  });

  describe('isStaff', () => {
    function loggedInOidc(
      email: string | undefined,
      recoveryEmail: string | undefined,
    ) {
      return {
        isUserLoggedIn: true,
        getTokens: vi.fn().mockResolvedValue({
          ...oidcTokens('token', 1_000),
          decodedIdToken: {
            ...(email === undefined ? {} : { email }),
            ...(recoveryEmail === undefined ? {} : { recovery_email: recoveryEmail }),
          },
        }),
        subscribeToTokensChange: vi.fn(() => ({
          unsubscribeFromTokensChange: vi.fn(),
        })),
      };
    }

    it.each([
      ['staffer@thunderbird.net', true],
      ['Staffer@Thunderbird.NET', true],
      ['admin@example.com', true],
      ['admin@example.org', true],
      ['someone@gmail.com', false],
      ['someone@thunderbird.net.evil.com', false],
      ['thunderbird.net', false],
    ])('is derived from the OIDC recovery_email claim: %s -> %s', async (recoveryEmail, expected) => {
      authService.getOidc.mockReturnValue(loggedInOidc(
        'mailbox@stage-thundermail.com',
        recoveryEmail,
      ));
      __setRepositoryForTests(makeRepo());
      const authStore = useAuthStore();

      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      expect(authStore.email).toBe('mailbox@stage-thundermail.com');
      expect(authStore.recoveryEmail).toBe(recoveryEmail);
      expect(authStore.isStaff).toBe(expected);
    });

    it('ignores the standard email claim and clears the recovery email on reset', async () => {
      authService.getOidc.mockReturnValue(loggedInOidc(
        'staffer@thunderbird.net',
        undefined,
      ));
      __setRepositoryForTests(makeRepo());
      const authStore = useAuthStore();

      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      expect(authStore.email).toBe('staffer@thunderbird.net');
      expect(authStore.recoveryEmail).toBeNull();
      expect(authStore.isStaff).toBe(false);

      authStore.recoveryEmail = 'late@thunderbird.net';
      expect(authStore.isStaff).toBe(true);
      authStore.$reset();
      expect(authStore.email).toBeNull();
      expect(authStore.recoveryEmail).toBeNull();
      expect(authStore.isStaff).toBe(false);
    });

    it('is false for password sign-in even with a staff-looking username', async () => {
      __setRepositoryForTests(makeRepo());
      const authStore = useAuthStore();

      await expect(authStore.connectWithPassword({
        username: 'boss@thunderbird.net',
        password: 'pw',
      })).resolves.toBe(true);
      expect(authStore.username).toBe('boss@thunderbird.net');
      expect(authStore.email).toBeNull();
      expect(authStore.recoveryEmail).toBeNull();
      expect(authStore.isStaff).toBe(false);
    });
  });

  describe('staff redirect', () => {
    const STAFF_APP = 'https://alpha-app.thundermail.com';

    function loggedInOidc(recoveryEmail: string | undefined) {
      const unsubscribeFromTokensChange = vi.fn();
      return {
        isUserLoggedIn: true,
        getTokens: vi.fn().mockResolvedValue({
          ...oidcTokens('token', 1_000),
          decodedIdToken: {
            email: 'mailbox@thundermail.com',
            ...(recoveryEmail === undefined ? {} : { recovery_email: recoveryEmail }),
          },
        }),
        subscribeToTokensChange: vi.fn(() => ({ unsubscribeFromTokensChange })),
        unsubscribeFromTokensChange,
      };
    }

    it.each([
      'mzlatest@thunderbird.net',
      'staff+mzlatest@thunderbird.net',
      'prefixmzlatestsuffix@example.org',
      ' Staff+MZLATEST@Thunderbird.NET ',
    ])('keeps mzlatest recovery email on the current origin: %s', async (recoveryEmail) => {
      definesOverrides.STAFF_APP_URL = STAFF_APP;
      const oidc = loggedInOidc(recoveryEmail);
      authService.getOidc.mockReturnValue(oidc);
      const repo = makeRepo();
      __setRepositoryForTests(repo);
      const authStore = useAuthStore();

      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      expect(navigation.replaceLocation).not.toHaveBeenCalled();
      expect(repo.startSyncAccount).toHaveBeenCalledTimes(1);
      expect(authStore.accountId).toBe(42);
      expect(authStore.status).toBe(AUTH_STATE.CONNECTED);
      expect(authStore.isStaff).toBe(true);
      expect(oidc.unsubscribeFromTokensChange).not.toHaveBeenCalled();
      authStore.$reset();
    });

    it('does not exempt a staff sign-in because only the standard email contains mzlatest', async () => {
      definesOverrides.STAFF_APP_URL = STAFF_APP;
      const oidc = loggedInOidc('staffer@thunderbird.net');
      oidc.getTokens.mockResolvedValue({
        ...oidcTokens('token', 1_000),
        decodedIdToken: {
          email: 'mzlatest@thundermail.com',
          recovery_email: 'staffer@thunderbird.net',
        },
      });
      authService.getOidc.mockReturnValue(oidc);
      const repo = makeRepo();
      __setRepositoryForTests(repo);
      await expect(useAuthStore().connectViaOidc()).resolves.toBe(false);
      expect(navigation.replaceLocation).toHaveBeenCalledWith(`${STAFF_APP}/?auto-login=1`);
      expect(repo.startSyncAccount).not.toHaveBeenCalled();
    });

    it('sends a staff sign-in to the staff app without creating a local account', async () => {
      definesOverrides.STAFF_APP_URL = STAFF_APP;
      navigation.currentHref.mockReturnValue('https://webmail.thundermail.com/inbox?view=compact');
      const oidc = loggedInOidc('staffer@thunderbird.net');
      authService.getOidc.mockReturnValue(oidc);
      const repo = makeRepo();
      __setRepositoryForTests(repo);
      const authStore = useAuthStore();

      await expect(authStore.connectViaOidc()).resolves.toBe(false);

      expect(navigation.replaceLocation).toHaveBeenCalledWith(
        'https://alpha-app.thundermail.com/inbox?view=compact&auto-login=1',
      );
      expect(repo.startSyncAccount).not.toHaveBeenCalled();
      expect(oidc.unsubscribeFromTokensChange).toHaveBeenCalled();
      expect(authStore.accountId).toBeNull();
      expect(authStore.status).toBe(AUTH_STATE.CONNECTING);
    });

    it('connects non-staff sign-ins on the current origin', async () => {
      definesOverrides.STAFF_APP_URL = STAFF_APP;
      authService.getOidc.mockReturnValue(loggedInOidc('someone@gmail.com'));
      const repo = makeRepo();
      __setRepositoryForTests(repo);
      const authStore = useAuthStore();

      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      expect(navigation.replaceLocation).not.toHaveBeenCalled();
      expect(repo.startSyncAccount).toHaveBeenCalledTimes(1);
      expect(authStore.isStaff).toBe(false);
    });

    it('connects staff on the current origin when no staff app is configured', async () => {
      definesOverrides.STAFF_APP_URL = '';
      authService.getOidc.mockReturnValue(loggedInOidc('staffer@thunderbird.net'));
      const repo = makeRepo();
      __setRepositoryForTests(repo);
      const authStore = useAuthStore();

      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      expect(navigation.replaceLocation).not.toHaveBeenCalled();
      expect(repo.startSyncAccount).toHaveBeenCalledTimes(1);
      expect(authStore.isStaff).toBe(true);
    });

    it('connects staff when the page already lives on the staff app origin', async () => {
      definesOverrides.STAFF_APP_URL = STAFF_APP;
      navigation.currentHref.mockReturnValue(`${STAFF_APP}/inbox`);
      authService.getOidc.mockReturnValue(loggedInOidc('staffer@thunderbird.net'));
      const repo = makeRepo();
      __setRepositoryForTests(repo);
      const authStore = useAuthStore();

      await expect(authStore.connectViaOidc()).resolves.toBe(true);
      expect(navigation.replaceLocation).not.toHaveBeenCalled();
      expect(repo.startSyncAccount).toHaveBeenCalledTimes(1);
      expect(authStore.isStaff).toBe(true);
    });
  });
});

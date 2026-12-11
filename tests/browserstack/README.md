# Stormbox BrowserStack E2E Tests

This package contains Playwright tests for deployed Stormbox stage and production. Test actions and assertions run through the public Stormbox UI on your local machine or in BrowserStack. The folder-management and Contacts suites use direct JMAP access from the Node test runner solely to remove test data left by earlier interrupted runs.

The Contacts suite sweeps its test-data prefixes once in `beforeAll` per worker, then verifies the Primary identity and purges prior Contacts Trash entries after the first sign-in. Each case still checks the signed-in UI account, uses unique names, and cleans only those names through the UI in `afterEach`. Playwright reruns `beforeAll` if a failure restarts the worker. Runs sharing the test account must not overlap.

Desktop Contacts tests share one application browser context per project worker,
with a fresh page for each case. The saved authentication state contains login
information but omits Stormbox's IndexedDB cache. Sharing the context preserves
that cache so later cases can skip unchanged Contacts Trash shard downloads.
The context inherits the project's authentication and device options and closes
after the suite. A worker restart creates a fresh context and repeats the initial
cache population. Android and iPad Safari use the per-test page and UI sign-in flow.
The opt-in iPad Contacts run opens a separate BrowserStack session per test
because iOS sessions support one browser context.

These tests are not for the local Stormbox stack. The local-stack integration tests live in `../e2e` and retain their own JMAP helper, database reads, local stack setup, and cache assertions. The BrowserStack JMAP helper connects only to a deployed stage or production Thundermail account using that dedicated test account's app password.

## Setup

Run these commands directly from this directory (NOT from the Stormbox root and not inside the `thundermail-dev` container):

```bash
cd tests/browserstack
npm install
npx playwright install
```

Choose a target environment, then copy the matching example file:

```bash
cp .env.browserstack.stage.example .env.browserstack
# or
cp .env.browserstack.prod.example .env.browserstack
```

Fill in these values in `.env.browserstack`:

```bash
ACCTS_OIDC_EMAIL="Thundermail username"
ACCTS_OIDC_PWORD="Thundermail password"
PRIMARY_THUNDERMAIL_EMAIL="primary Thundermail email address"
THUNDERMAIL_JMAP_USERNAME="Thundermail JMAP username"
THUNDERMAIL_JMAP_APP_PASSWORD="Thundermail app password created in TB Accounts"
THUNDERMAIL_JMAP_URL="deployed Thundermail JMAP URL"
BROWSERSTACK_USERNAME="browserstack account user name"
BROWSERSTACK_ACCESS_KEY="corresponding browserstack access key"
```

The `.env.browserstack` file contains credentials and must stay local. `ACCTS_OIDC_PWORD` signs into the Stormbox UI; `THUNDERMAIL_JMAP_APP_PASSWORD` is the separate app password used only for direct JMAP cleanup.

## UI Smoke Test Local Runs

These commands run the UI smoke test on your machine against the deployed `STORMBOX_BASE_URL`:

```bash
npm run e2e:desktop:firefox:smoke
npm run e2e:desktop:chrome:smoke
npm run e2e:desktop:safari:smoke
npm run e2e:mobile:android:viewport:smoke
```

## UI Smoke Test BrowserStack Runs

These commands run the same UI smoke test in BrowserStack:

```bash
npm run e2e:browserstack:desktop:firefox:smoke
npm run e2e:browserstack:desktop:chrome:smoke
npm run e2e:browserstack:desktop:safari:smoke
npm run e2e:browserstack:mobile:android:chrome:smoke
npm run e2e:browserstack:mobile:ipad:safari:smoke
```

The iPad smoke run uses the SDK's default page and context for its single test.
It checks external link destinations and new-tab attributes because BrowserStack
allows only one Playwright page per iOS session.

## Entire Suite Local Runs

These commands run all of the UI E2E tests on your machine against the deployed `STORMBOX_BASE_URL`:

```bash
npm run e2e:desktop:firefox
npm run e2e:desktop:chrome
npm run e2e:desktop:safari
npm run e2e:mobile:android:viewport
```

## Entire Suite BrowserStack Runs

These commands run all of the UI E2E tests in BrowserStack:

```bash
npm run e2e:browserstack:desktop:firefox
npm run e2e:browserstack:desktop:chrome
npm run e2e:browserstack:desktop:safari
npm run e2e:browserstack:mobile:android:chrome
```

Desktop runs authenticate once in `tests/auth.desktop.ts` and save `test-results/.auth/user.json`. Android and iPad Safari sign in through the UI for each test.

## Opt-in iPad Safari runs

```bash
npm run e2e:browserstack:mobile:ipad:safari:contacts
npm run e2e:browserstack:mobile:ipad:safari:folder-management
```

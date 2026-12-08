import { stripVTControlCharacters } from 'node:util';
import { test as base, type Page, type TestInfo } from '@playwright/test';
import { IPAD_SAFARI_PROJECT } from '../const/constants';

export const ipadContactsEnabled = process.env.STORMBOX_BROWSERSTACK_IPAD_CONTACTS === '1';
export const ipadFolderManagementEnabled = process.env.STORMBOX_BROWSERSTACK_IPAD_FOLDERS === '1';

function browserStackFailureReason({ error, status }: Pick<TestInfo, 'error' | 'status'>): string {
  // Send a summary to Automate. Full Playwright errors can contain credentials in call logs.
  let message = stripVTControlCharacters(error?.message ?? '');
  for (const value of [
    process.env.ACCTS_OIDC_EMAIL,
    process.env.ACCTS_OIDC_PWORD,
    process.env.PRIMARY_THUNDERMAIL_EMAIL,
    process.env.THUNDERMAIL_JMAP_USERNAME,
    process.env.THUNDERMAIL_JMAP_APP_PASSWORD,
    process.env.BROWSERSTACK_USERNAME,
    process.env.BROWSERSTACK_ACCESS_KEY,
  ]) {
    if (value) message = message.replaceAll(value, '[redacted]');
  }

  const summary = message.split(/\r?\n/).map(line => line.trim()).find(Boolean)
    ?.replace(/(?:https?|wss?):\/\/\S+/gi, '[url]').slice(0, 500);
  return summary || (status === 'timedOut' ? 'Playwright test timed out.' : 'Playwright test failed.');
}

// BrowserStack's status command accepts passed or failed.
export async function reportIpadSessionStatus(page: Page, testInfo: Pick<TestInfo, 'error' | 'status'>) {
  const status = testInfo.status === 'timedOut' ? 'failed' : testInfo.status;
  if (status !== 'passed' && status !== 'failed') return;

  const reason = status === 'failed' ? browserStackFailureReason(testInfo) : undefined;
  const command = JSON.stringify({ action: 'setSessionStatus', arguments: { status, reason } });
  try {
    await page.evaluate(() => {}, `browserstack_executor: ${command}`);
  } catch {
    console.warn('Could not report the iPad test status to BrowserStack.');
  }
}

// base is Playwright's built-in test. extend() overrides its page fixture for the opt-in iPad suites.
// All other runs that import this helper receive the built-in test.
export const test = ipadContactsEnabled || ipadFolderManagementEnabled
  ? base.extend({
    // Playwright supplies the fixtures in the first argument and the current test's metadata in testInfo.
    page: async (
      { playwright, browserName, connectOptions, contextOptions, actionTimeout, navigationTimeout },
      use,
      testInfo,
    ) => {
      if (testInfo.project.name !== IPAD_SAFARI_PROJECT || !connectOptions) {
        throw new Error('The iPad fixture requires the BrowserStack iPad Safari project.');
      }

      // The BrowserStack SDK normally reuses a session across tests in the same worker.
      // Playwright creates a fresh context for each test by default, even when tests run one at a time.
      // On real Android, the SDK maps newContext() to launchBrowser(), which returns Chrome's persistent context.
      // On real iOS, BrowserStack allows one context per session, so each test opens its own session.
      const browser = await playwright[browserName].connect(connectOptions.wsEndpoint, connectOptions);
      try {
        const context = await browser.newContext(contextOptions);
        try {
          // Apply the runner's timeouts to the context this fixture creates.
          context.setDefaultTimeout(actionTimeout);
          context.setDefaultNavigationTimeout(navigationTimeout);
          const page = await context.newPage();
          const nameCommand = JSON.stringify({
            action: 'setSessionName',
            arguments: { name: testInfo.title },
          });
          try {
            // BrowserStack handles the executor argument, so the page function is empty.
            await page.evaluate(() => {}, `browserstack_executor: ${nameCommand}`);
          } catch {
            console.warn('Could not name the iPad test session in BrowserStack.');
          }

          // Hand the page to Playwright for this test and its hooks. Setup ends here.
          // The fixture resumes below after the test and its per-test hooks finish.
          await use(page);

          // The custom iOS fixture owns the session, so it reports Playwright's result before closing it.
          await reportIpadSessionStatus(page, testInfo);
        } finally {
          await context.close();
        }
      } finally {
        // Disconnect even if creating or closing the context fails.
        await browser.close();
      }
    },
  })
  : base;

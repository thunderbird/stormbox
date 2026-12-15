import { test } from '@playwright/test';

import {
  IPAD_SAFARI_PROJECT,
  PLAYWRIGHT_TAG_DESKTOP,
  PLAYWRIGHT_TAG_DESKTOP_SMOKE,
  PLAYWRIGHT_TAG_MOBILE,
  PLAYWRIGHT_TAG_MOBILE_SMOKE
} from '../const/constants';

import { reportIpadSessionStatus } from '../helpers/browserstack-test';
import { StormboxPage } from '../pages/stormbox-page';

let stormbox: StormboxPage;
let mobile: boolean = false;

test.describe('stormbox ui smoke', {
  tag: [PLAYWRIGHT_TAG_DESKTOP, PLAYWRIGHT_TAG_DESKTOP_SMOKE, PLAYWRIGHT_TAG_MOBILE, PLAYWRIGHT_TAG_MOBILE_SMOKE],
}, () => {
  test.beforeEach(async ({ page }, testInfo) => {
    const projectName = testInfo.project.name;
    mobile = projectName === IPAD_SAFARI_PROJECT || projectName.toLowerCase().includes('android');
    stormbox = new StormboxPage(page, projectName);
    await test.step('open Stormbox', () => stormbox.navigate(projectName), {
      timeout: projectName === IPAD_SAFARI_PROJECT ? 75_000 : 0,
    });

    // make sure browser has required dependencies; i.e. sharedworker is supported on Android Chrome 148+ only
    const missing = await test.step('check required browser features', () => stormbox.missingRequiredBrowserFeatures());
    test.skip(
      missing.length > 0,
      `Stormbox cannot run in this mobile browser. Missing: ${missing.join(', ')}.`,
    );

    // on mobile we need to sign in each time (desktop uses auth.desktop and saves context)
    if (mobile) {
      await test.step('sign in to Stormbox', () => stormbox.signInIfNeeded(projectName));
    }
  });

  test('verify and exercise basic webmail elements after signing in', async ({ page }, testInfo) => {
    await test.step('verify signed-in stormbox ui is visible', async () => {
      if (mobile) {
        await stormbox.assertMobileUiVisible(testInfo.project.name);
      } else {
        await stormbox.assertDesktopUiVisible();
      }
    });

    await test.step('exercise common stormbox ui controls', async () => {
      await stormbox.exerciseCommonUiControls(testInfo.project.name);
    });
  });

  test.afterEach(async ({ page }, testInfo) => {
    // Report the iOS result before the SDK closes its smoke session.
    if (testInfo.project.name === IPAD_SAFARI_PROJECT) {
      await reportIpadSessionStatus(page, testInfo);
    }
  });
});

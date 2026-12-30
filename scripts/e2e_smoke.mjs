#!/usr/bin/env node
/**
 * Headless Chromium E2E smoke test against a live `voxforge serve` server.
 *
 * Usage:
 *   VOXFORGE_E2E_URL=http://127.0.0.1:18080 node scripts/e2e_smoke.mjs
 *
 * Requires `playwright` (resolved from NODE_PATH or global/temp install).
 */
import assert from 'node:assert/strict';

const BASE_URL = process.env.VOXFORGE_E2E_URL || 'http://127.0.0.1:18080';

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    return req(process.env.PLAYWRIGHT_PATH || '/tmp/pw-smoke/node_modules/playwright');
  }
}

async function main() {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });

  try {
    await page.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 30000 });
    const title = await page.title();
    assert.match(title, /VoxForge/i, `Unexpected title: ${title}`);

    // Dismiss First-Run Setup Wizard if auto-opened on a clean host
    const setupModal = page.locator('[aria-labelledby="voxforge-setup-title"]');
    if (await setupModal.isVisible().catch(() => false)) {
      const skipBtn = page.getByRole('button', { name: /Skip for now/i });
      const closeBtn = page.getByRole('button', { name: 'Close setup wizard' });
      if (await skipBtn.isVisible().catch(() => false)) {
        await skipBtn.click();
      } else {
        await closeBtn.click();
      }
      await setupModal.waitFor({ state: 'hidden', timeout: 5000 });
    }

    // Navigate through core views
    await page.getByRole('button', { name: 'Voice Lab' }).click();
    await page.getByRole('button', { name: /Clone voice/i }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Generate Audio/i }).waitFor({ timeout: 10000 });

    await page.getByRole('button', { name: 'Catalog' }).click();
    await page
      .getByRole('heading', { name: /Voices & features|Model catalog/i })
      .first()
      .waitFor({ timeout: 10000 });

    // Simple mode is default on a clean context: switch to Pro mode via sidebar CTA to reach Hardware diagnostics
    const unlockProBtn = page.getByRole('button', { name: 'Unlock 4 Pro tools' });
    await unlockProBtn.waitFor({ state: 'visible', timeout: 10000 });
    await unlockProBtn.click();
    assert.equal(
      await page.getByTestId('ui-mode-studio').getAttribute('aria-pressed'),
      'true',
      'Expected Unlock 4 Pro tools to switch workspace into Pro mode'
    );
    await page.getByRole('button', { name: 'Hardware' }).click();
    await page.getByText(/Hardware Capability Profile/i).waitFor({ timeout: 10000 });

    // Open Software Updates modal and confirm GitHub-free wording
    await page.getByRole('button', { name: /^Updates/i }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ timeout: 10000 });
    const dialogText = await dialog.innerText();
    assert.match(dialogText, /Software Updates/i);
    assert.equal(/github/i.test(dialogText), false, `Update dialog leaked GitHub text: ${dialogText}`);
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    assert.equal(errors.length, 0, `Browser errors recorded:\n${errors.join('\n')}`);
    console.log('E2E smoke passed across Voice Lab, Catalog, Hardware, and Software Updates.');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

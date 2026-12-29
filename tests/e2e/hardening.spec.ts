import { test, expect } from '@grafana/plugin-e2e';
import { existsSync, readFileSync } from 'node:fs';
import { shot } from './helpers';

const TYPE = 'smartquinoa1504-apachedrill-datasource';
const CA_FILE = process.env.DRILL_TLS_CA_FILE ?? '/tls/ca.crt';

test('HTTPS Drill: untrusted until its CA certificate is configured', async ({ createDataSourceConfigPage, page }) => {
  test.skip(!existsSync(CA_FILE), `no CA certificate at ${CA_FILE} (set DRILL_TLS_CA_FILE)`);
  const ca = readFileSync(CA_FILE, 'utf8');

  const configPage = await createDataSourceConfigPage({ type: TYPE });
  await page.getByLabel('URL').fill('https://drill-tls:8047');
  await expect(configPage.saveAndTest()).not.toBeOK();
  await expect(configPage).toHaveAlert('error', { hasText: 'certificate signed by unknown authority' });
  await shot(page, 'm4-hardening', 'tls-untrusted');

  // Grafana reloads the saved settings after Save & test; a reload that lands
  // after these edits undoes them, so repeat them until Save & test succeeds.
  await page.waitForLoadState('networkidle');
  const withCa = page.locator('#drill-tls-with-ca');
  const caField = page.locator('#drill-tls-ca');
  await expect(async () => {
    if (!(await withCa.isChecked())) {
      await withCa.check({ force: true });
    }
    if (await caField.isEditable()) {
      await caField.fill(ca);
    }
    await expect(configPage.saveAndTest()).toBeOK();
  }).toPass({ timeout: 30_000 });
  await expect(configPage).toHaveAlert('success', { hasText: 'Connected to Apache Drill' });
  await shot(page, 'm4-hardening', 'tls-custom-ca');
});

// Run by devenv/app-test-drill-failure.sh, which stops the drill container
// while this query is running. Skipped otherwise.
test('Drill stopping mid-query gives a clean error in the panel', async ({ panelEditPage, page }) => {
  test.skip(!process.env.DRILL_KILL_TEST, 'run through devenv/app-test-drill-failure.sh');
  test.setTimeout(120_000);
  await panelEditPage.datasource.set('Apache Drill');
  const row = panelEditPage.getQueryEditorRow('A');
  await row.locator('.monaco-editor').first().click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(
    'SELECT COUNT(*) AS n FROM cp.`employee.json` a JOIN cp.`employee.json` b ON a.gender = b.gender ' +
      'JOIN cp.`employee.json` c ON b.gender = c.gender JOIN cp.`employee.json` d ON c.gender = d.gender'
  );
  const started = Date.now();
  const response = page.waitForResponse((r) => r.url().includes('/api/ds/query'), { timeout: 90_000 });
  await page.keyboard.press('ControlOrMeta+Enter');

  const body = await (await response).json();
  const elapsed = (Date.now() - started) / 1000;
  const error: string = body.results.A.error;
  expect(error).toMatch(/closed the connection before answering|Cannot reach Drill/);
  expect(body.results.A.errorSource).toBe('downstream');
  // Well inside the 60 s query timeout.
  expect(elapsed).toBeLessThan(55);
  const message = page.getByText(/closed the connection|Cannot reach Drill/).filter({ visible: true }).first();
  await message.scrollIntoViewIfNeeded();
  await expect(message).toBeVisible();
  await shot(page, 'm4-hardening', 'drill-stopped');
  console.log(`error after ${elapsed.toFixed(1)}s: ${error}`);
});

// Run by devenv/app-test-cancel-failure.sh, which puts a proxy in front of
// Drill whose /profiles.json answers 503 for a while after the first query.
// Skipped otherwise.
test('a cancel that fails on Drill is reported, then retried until it lands', async ({
  createDataSource,
  dashboardPage,
  page,
  request,
}) => {
  test.skip(!process.env.DRILL_CANCEL_FAIL_TEST, 'run through devenv/app-test-cancel-failure.sh');
  test.setTimeout(180_000);
  const name = `Drill behind a flaky proxy ${Date.now()}`;
  const ds = await createDataSource({
    type: TYPE,
    name,
    access: 'proxy',
    url: process.env.DRILL_FLAKY_URL ?? 'http://drill-flaky:8047',
    jsonData: { authMode: 'none', timeoutSeconds: 5, autoLimit: 10000 },
  });
  // Wide enough for the error text under the editor to read in the screenshot.
  await page.setViewportSize({ width: 1600, height: 1000 });
  // The open page loaded its data source list before this one existed.
  await page.reload();
  const panelEditPage = await dashboardPage.addPanel();
  await panelEditPage.datasource.set(name);
  const row = panelEditPage.getQueryEditorRow('A');
  await row.locator('.monaco-editor').first().click();
  await page.keyboard.press('ControlOrMeta+A');
  // The marker keeps the query recognisable in Drill's profile list, which
  // truncates the text; the join runs for hours if nothing stops it.
  const marker = `cancel_demo_${Date.now()}`;
  await page.keyboard.insertText(
    `SELECT COUNT(*) AS ${marker} FROM cp.\`employee.json\` a JOIN cp.\`employee.json\` b ON a.gender = b.gender ` +
      'JOIN cp.`employee.json` c ON b.gender = c.gender JOIN cp.`employee.json` d ON c.gender = d.gender'
  );
  const started = Date.now();
  const response = page.waitForResponse((r) => r.url().includes('/api/ds/query'), { timeout: 90_000 });
  await page.keyboard.press('ControlOrMeta+Enter');

  const body = await (await response).json();
  const elapsed = (Date.now() - started) / 1000;
  const error: string = body.results.A.error;
  expect(error).toContain('did not finish within 5 seconds, and cancelling it on Drill failed (drill returned HTTP 503)');
  expect(error).toContain('keeps trying for another 60 seconds');
  expect(body.results.A.errorSource).toBe('downstream');
  // The 5 s timeout plus one failed cancel, not the HTTP client's 20 s limit.
  expect(elapsed).toBeGreaterThan(4);
  expect(elapsed).toBeLessThan(15);
  const message = page.getByText(/cancelling it on Drill failed/).filter({ visible: true }).first();
  await message.scrollIntoViewIfNeeded();
  await expect(message).toBeVisible();
  await shot(page, 'm4-hardening', 'cancel-failed');
  console.log(`error after ${elapsed.toFixed(1)}s: ${error}`);

  // Once the proxy passes /profiles.json again, the background retry must
  // cancel the query on Drill: gone from the running list, finished as cancelled.
  const drill = process.env.DRILL_URL ?? 'http://drill:8047';
  type Profile = { query: string; state: string };
  await expect(async () => {
    const profiles = await (await request.get(`${drill}/profiles.json`)).json();
    const running = (profiles.runningQueries as Profile[]).filter((q) => q.query.includes(marker));
    expect(running).toHaveLength(0);
    const finished = (profiles.finishedQueries as Profile[]).filter((q) => q.query.includes(marker));
    expect(finished).toHaveLength(1);
    expect(finished[0].state).toMatch(/cancel/i);
  }).toPass({ timeout: 90_000, intervals: [2_000] });
  console.log(`cancelled on Drill ${((Date.now() - started) / 1000).toFixed(0)}s after the query started`);
  await page.goto(`${drill}/profiles`);
  await expect(page.getByText(marker).first()).toBeVisible();
  await shot(page, 'm4-hardening', 'cancel-landed-on-drill');
  await request.delete(`/api/datasources/uid/${ds.uid}`);
});

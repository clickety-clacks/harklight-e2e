import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';

const [archive, out, releaseTag] = process.argv.slice(2);
const root = mkdtempSync(join(tmpdir(), 'harklight-owner-'));
const freePort = () => new Promise(done => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => done(port)); });
});
const state = join(root, 'state');
let server, browser;
const started = new Date().toISOString();
const result = { schema: 1, suite: 'selfhosted-signin', suite_commit: null, select: ['enroll', 'install'], versions: {}, servers: {}, started_at: started, finished_at: null, operations: [], passed: false };
const row = { name: 'SH-01 Fresh bootstrap, create owner passkey, sign out and sign in', areas: ['enroll', 'install'], status: 'fail', detail: '', duration_ms: null, evidence: null, stands_in: [] };
const activityRow = { name: 'SH-02 The Activity record shows a failed and a successful sign-in and a settings change, and the saved copy has them', areas: ['enroll'], status: 'not_run', detail: 'The sign-in journey did not get far enough.', duration_ms: null, evidence: null, stands_in: [] };
let log = '';

async function runJourney() {
  execFileSync('tar', ['-xzf', resolve(archive), '-C', root]);
  const pkg = join(root, readdirSync(root).find(name => name.startsWith('harklight-server-')));
  const buildInfo = readFileSync(join(pkg, 'BUILD_INFO'), 'utf8');
  result.servers.main = { build_info: buildInfo };
  const version = /^version=(0\.(\d+)\.(\d+))$/m.exec(buildInfo);
  // The first published release with web account creation is 0.2.74.
  // Commit builds can include it while still carrying older release metadata.
  if (version && releaseTag === `v${version[1]}` &&
      (Number(version[2]) < 2 || (version[2] === '2' && Number(version[3]) < 74))) {
    row.status = 'not_run';
    row.detail = `Inapplicable: Server ${releaseTag} predates self-hosted web owner account creation (v0.2.74).`;
    return;
  }

  const origin = `https://localhost:${await freePort()}`;
  // Use only the package's bootstrap, including its generated web settings.
  execFileSync(join(pkg, 'bin/harklight-bootstrap'), [state, 'localhost', origin], { stdio: 'pipe' });
  const settings = readFileSync(join(state, 'server.env'), 'utf8');
  assert.match(settings, /ATTENTION_SERVER_SIGN_IN_S1=1/);
  assert.match(settings, /ATTENTION_SERVER_DASHBOARD_PORT=/);
  // Other listeners use independent scratch ports; the dashboard uses bootstrap's address.
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  const launcher = join(root, 'start.sh');
  writeFileSync(launcher, `#!/bin/bash\nset -e\nsource "${state}/server.env"\nexport ATTENTION_SERVER_PORT=${ports[0]} ATTENTION_SERVER_ENROLL_PORT=${ports[1]} ATTENTION_SERVER_OWNER_PORT=${ports[2]}\nexec "${pkg}/bin/attention_server" start\n`);
  const start = () => {
    server = spawn('bash', [launcher], { detached: true });
    server.stdout.on('data', b => { log += b; }); server.stderr.on('data', b => { log += b; });
  };
  start();
  browser = await chromium.launch({ headless: true, args: ['--ignore-certificate-errors'] });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  const deadline = Date.now() + 60000;
  while (true) {
    try { await page.goto(origin); break; }
    catch (error) { if (Date.now() >= deadline || server.exitCode !== null) throw error; await new Promise(r => setTimeout(r, 250)); }
  }
  await page.getByRole('heading', { name: 'Create your Harklight account', exact: true }).waitFor();
  await page.getByRole('link', {name: 'Sign in with a one-time code', exact: true}).click();
  await page.getByRole('heading', {name: 'Sign in to Harklight', exact: true}).waitFor();
  await page.getByLabel('One-time code').waitFor();
  // The app's return context survives the recovery link on an unclaimed Server.
  await page.goto(origin + '/sign-in?return=app&transaction=app-return-check');
  await page.getByRole('link', {name: 'Sign in with a one-time code', exact: true}).click();
  assert.equal(new URL(page.url()).searchParams.get('return'), 'app');
  assert.equal(new URL(page.url()).searchParams.get('transaction'), 'app-return-check');
  await page.getByLabel('One-time code').waitFor();
  await page.goto(origin + '/sign-in');
  // A challenge issued while unclaimed must also be refused after the account is claimed.
  const staleOptions = await page.evaluate(async () => (await fetch('/sign-in/create/options', { method: 'POST', headers: {'content-type': 'application/json'}, body: '{}' })).json());
  assert.ok(staleOptions.reference);
  await page.getByRole('button', { name: 'Create a passkey', exact: true }).click();
  await page.waitForURL('**/inbox');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL('**/sign-in?signed_out=1');
  await page.goto(origin + '/sign-in');
  await page.getByRole('heading', { name: 'Sign in to Harklight', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create a passkey', exact: true }).count(), 0);
  const refused = await page.evaluate(async reference => {
    const post = (path, body) => fetch(path, { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body) }).then(r => r.status);
    return [await post('/sign-in/create/options', {}), await post('/sign-in/create/finish', {reference})];
  }, staleOptions.reference);
  assert.deepEqual(refused, [401, 401]);
  const wrongCode = await page.evaluate(async () => (await fetch('/sign-in/code', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({code: 'WRONGWRONG'}) })).status);
  assert.equal(wrongCode, 401);
  await page.getByRole('button', { name: 'Use a passkey' }).click();
  await page.waitForURL('**/inbox');
  row.status = 'pass'; row.detail = 'Packaged bootstrap enabled web sign-in; owner created and reused a passkey; claimed creation endpoints refused.';
  await activityJourney(page, origin);
  result.passed = true;
}

async function activityJourney(page, origin) {
  const activityStarted = Date.now();
  const response = await page.goto(origin + '/admin/activity');
  if (response.status() === 404) {
    activityRow.detail = 'Inapplicable: this Server has no Activity page.';
    return;
  }
  activityRow.status = 'fail';
  try {
    const saved = await page.evaluate(async () => {
      const current = await (await fetch('/levels')).json();
      current.levels[0].name += ' renamed';
      return (await fetch('/levels', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(current) })).status;
    });
    assert.equal(saved, 200);
    await page.goto(origin + '/admin/activity');
    const lines = await page.locator('tbody tr').allInnerTexts();
    const has = (pattern) => assert.ok(lines.some(line => pattern.test(line)), `no line matches ${pattern}:\n${lines.join('\n')}`);
    has(/Not known\s+Sign-in failed: wrong one-time code\s+(127\.0\.0\.1|::1)/);
    has(/Signed in with a passkey\s+(127\.0\.0\.1|::1)/);
    has(/Changed a setting: Priority levels/);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', {name: 'Save a copy', exact: true}).click()]);
    assert.equal(download.suggestedFilename(), 'harklight-activity.csv');
    const copy = readFileSync(await download.path(), 'utf8');
    for (const text of ['Sign-in failed: wrong one-time code', 'Signed in with a passkey', 'Changed a setting: Priority levels']) assert.ok(copy.includes(text), `the saved copy lacks "${text}"`);
    activityRow.status = 'pass';
    activityRow.detail = 'The page and the saved copy showed the refused code, the passkey sign-in and the level change.';
  } finally {
    activityRow.duration_ms = Date.now() - activityStarted;
  }
}

try {
  await runJourney();
} catch (error) {
  if (row.status === 'pass') activityRow.detail = error.stack;
  else row.detail = error.stack;
} finally {
  if (browser) await browser.close();
  if (server && server.exitCode === null) {
    process.kill(-server.pid, 'SIGTERM');
    await new Promise(done => server.once('exit', done));
  }
  row.duration_ms = Date.now() - Date.parse(started);
  result.finished_at = new Date().toISOString(); result.operations = [row, activityRow];
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  writeFileSync(join(out, 'server.log'), log);
  rmSync(root, {recursive:true, force:true});
}
for (const operation of result.operations) console.log(operation.status + ': ' + operation.detail);
process.exit(result.operations.some(operation => operation.status === 'fail') ? 1 : 0);

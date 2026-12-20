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
let server, browser, activityApplies = true;
const started = new Date().toISOString();
const result = { schema: 1, suite: 'selfhosted-signin', suite_commit: null, select: ['enroll', 'install'], versions: {}, servers: {}, started_at: started, finished_at: null, operations: [], passed: false };
const row = { name: 'SH-01 Fresh bootstrap, create owner passkey, sign out and sign in', areas: ['enroll', 'install'], status: 'fail', detail: '', duration_ms: null, evidence: null, stands_in: [] };
const activityRow = { name: 'SH-02 The Activity record shows a failed and a successful sign-in and a settings change, and the saved copy has them', areas: ['enroll'], status: 'not_run', detail: 'The sign-in journey did not get far enough.', duration_ms: null, evidence: null, stands_in: [] };
let log = '';

let owner;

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
  owner = /ATTENTION_SERVER_DASHBOARD_OWNER_PERSON=['"]?([0-9a-f-]{36})/.exec(settings)?.[1];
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
  await activityJourney(page, origin, async () => {
    // A second person, added the way the stack fixture adds one: an operator
    // bootstrap with their own owner certificate while the Server is stopped.
    const [cert, key] = [join(root, 'second.pem'), join(root, 'second.key')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '2', '-subj', '/CN=Harklight owner',
      '-keyout', key, '-out', cert, '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', 'keyUsage=critical,digitalSignature', '-addext', 'extendedKeyUsage=clientAuth'], { stdio: 'pipe' });
    process.kill(-server.pid, 'SIGTERM');
    await new Promise(done => server.once('exit', done));
    const harklight = join(pkg, 'bin/harklight');
    const env = { ...process.env, HOME: root };
    const person = execFileSync(harklight, ['operator', 'bootstrap', '--store', join(state, 'relay.sqlite3'), '--owner-cert', cert],
      { env: { ...env, ATTENTION_SERVER_ENABLE: '0' }, encoding: 'utf8' }).trim().split('\n').at(-1);
    start();
    const deadline = Date.now() + 60000;
    let output;
    while (true) {
      try {
        output = execFileSync(harklight, ['owner', 'sign-in-code', '--connect', '127.0.0.1', '--name', 'localhost', '--port', String(ports[2]),
          '--ca', join(state, 'tls/ca.pem'), '--cert', cert, '--key', key, '--person', person], { env, encoding: 'utf8', stdio: 'pipe' });
        break;
      } catch (error) { if (Date.now() >= deadline || server.exitCode !== null) throw error; await new Promise(r => setTimeout(r, 500)); }
    }
    const code = /One-time code: (\S+)/.exec(output)[1];
    const other = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    await other.goto(origin + '/sign-in');
    const signedIn = await other.evaluate(async code => (await fetch('/sign-in/code', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({code}) })).status, code);
    assert.equal(signedIn, 200);
    return other;
  });
}

async function activityJourney(page, origin, secondPerson) {
  const activityStarted = Date.now();
  const response = await page.goto(origin + '/admin/activity');
  if (response.status() === 404) {
    activityApplies = false;
    result.note = 'SH-02 left out: this Server has no Activity page.';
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
    assert.ok(owner, 'bootstrap settings name no dashboard owner');
    // The page shows whole minutes.
    const earliest = Math.floor(Date.parse(started) / 60000) * 60000;
    const during = (text) => { const at = Date.parse(text); assert.ok(at >= earliest && at <= Date.now(), `time outside this run: ${text}`); };
    const loopback = /^(127\.0\.0\.1|::1)$/;
    // A person without a name is shown by the start of their id.
    const known = `No name yet ${owner.slice(0, 8)}`;
    const expected = [
      ['Sign-in failed: wrong one-time code', 'Not known', ''],
      ['Signed in with a passkey', known, owner],
      ['Changed a setting: Priority levels', known, owner],
    ];

    await page.goto(origin + '/admin/activity');
    const rows = await page.locator('tbody tr').evaluateAll(all => all.map(row => Array.from(row.cells, cell => cell.innerText.trim())));
    for (const [sentence, who] of expected) {
      const line = rows.find(cells => cells[2] === sentence && cells[1] === who);
      assert.ok(line, `no line "${who}: ${sentence}" in ${JSON.stringify(rows)}`);
      during(line[0]);
      assert.match(line[3], loopback);
    }

    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', {name: 'Save a copy', exact: true}).click()]);
    assert.equal(download.suggestedFilename(), 'harklight-activity.csv');
    const [header, ...records] = readFileSync(await download.path(), 'utf8').trim().split('\r\n')
      .map(line => Array.from(line.matchAll(/"((?:[^"]|"")*)"/g), match => match[1].replaceAll('""', '"')));
    const copy = records.map(record => Object.fromEntries(header.map((name, index) => [name, record[index]])));
    for (const [sentence, who, person] of expected) {
      const line = copy.find(record => record.what_happened === sentence && record.who === who);
      assert.ok(line, `the saved copy lacks "${who}: ${sentence}"`);
      assert.equal(line.person_id, person);
      during(line.when_utc);
      assert.match(line.where_from, loopback);
    }

    const other = await secondPerson();
    for (const path of ['/admin/activity', '/admin/activity.csv']) {
      const refused = await other.evaluate(async path => { const answer = await fetch(path); return [answer.status, await answer.text()]; }, path);
      assert.equal(refused[0], 403, `${path} for a non-administrator`);
      assert.ok(!refused[1].includes('one-time code'));
    }
    activityRow.status = 'pass';
    activityRow.detail = 'The page and the saved copy showed the refused code, the passkey sign-in and the level change with time, person and address; a second person, not an administrator, was refused both.';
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
  result.finished_at = new Date().toISOString(); // A Server too old for a journey leaves it out; one that should have run it does not.
  if (row.status === 'not_run') result.note = `SH-02 left out: ${row.detail}`;
  result.operations = activityApplies && row.status !== 'not_run' ? [row, activityRow] : [row];
  result.passed = result.operations.every(operation => operation.status === 'pass');
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  writeFileSync(join(out, 'server.log'), log);
  rmSync(root, {recursive:true, force:true});
}
for (const operation of result.operations) console.log(operation.status + ': ' + operation.detail);
process.exit(result.operations.some(operation => operation.status === 'fail') ? 1 : 0);

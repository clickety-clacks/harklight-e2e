import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import assert from 'node:assert/strict';

// previousArchive is a package from before the setup link, for the upgrade row.
const [archive, out, releaseTag, previousArchive] = process.argv.slice(2);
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
const people = { name: 'SH-03 Invite a person, choose administrators, lock a person out and delete their account without a restart', areas: ['enroll'], status: 'not_run', detail: 'SH-01 did not pass.', duration_ms: null, evidence: null, stands_in: [] };
let log = '';

let owner;
// SH-04 and SH-05.
const setupRows = [];

const extract = (file, name) => {
  const dir = join(root, name);
  mkdirSync(dir);
  execFileSync('tar', ['-xzf', resolve(file), '-C', dir]);
  return join(dir, readdirSync(dir).find(entry => entry.startsWith('harklight-server-')));
};

// Bootstrap with one package's own tool; returns its last output line.
const bootstrap = (pkg, state, origin) =>
  execFileSync(join(pkg, 'bin/harklight-bootstrap'), [state, 'localhost', origin], { stdio: 'pipe' })
    .toString().trim().split('\n').at(-1);

// SH-04 and SH-05 start their own Servers, with scratch ports as above.
async function startScratch(pkg, state) {
  const [device, enroll, owner] = await Promise.all([freePort(), freePort(), freePort()]);
  const launcher = `${state}.start.sh`;
  writeFileSync(launcher, `#!/bin/bash\nset -e\nsource "${state}/server.env"\nexport ATTENTION_SERVER_PORT=${device} ATTENTION_SERVER_ENROLL_PORT=${enroll} ATTENTION_SERVER_OWNER_PORT=${owner}\nexec "${pkg}/bin/attention_server" start\n`);
  server = spawn('bash', [launcher], { detached: true });
  server.stdout.on('data', b => { log += b; }); server.stderr.on('data', b => { log += b; });
  return { owner };
}

// A new browser profile with a passkey authenticator, waiting for the Server to answer.
async function openBrowser(origin) {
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
  return page;
}

const createStatus = (page, body) => page.evaluate(async body => {
  const post = path => fetch(path, { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body) }).then(r => r.status);
  return [await post('/sign-in/create/options'), await post('/sign-in/create/finish')];
}, body);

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

  // A published release may predate the setup link, so ask its own bootstrap.
  // Every other build under test must print one.
  const linked = !(version && releaseTag === `v${version[1]}`) ||
    readFileSync(join(pkg, 'bin/harklight-bootstrap'), 'utf8').includes('/sign-in?setup=');
  const origin = `https://localhost:${await freePort()}`;
  // Use only the package's bootstrap, including its generated web settings.
  const lastLine = bootstrap(pkg, state, origin);
  const settings = readFileSync(join(state, 'server.env'), 'utf8');
  owner = /ATTENTION_SERVER_DASHBOARD_OWNER_PERSON=['"]?([0-9a-f-]{36})/.exec(settings)?.[1];
  assert.match(settings, /ATTENTION_SERVER_SIGN_IN_S1=1/);
  assert.match(settings, /ATTENTION_SERVER_DASHBOARD_PORT=/);
  let setup = null;
  if (linked) {
    assert.ok(lastLine.startsWith(`${origin}/sign-in?setup=`), 'bootstrap ends with the setup link');
    setup = new URL(lastLine).searchParams.get('setup');
    assert.ok(setup.length >= 32);
    assert.ok(!settings.includes(setup), 'server.env must not keep the secret');
  }
  const claimAt = linked ? lastLine : origin + '/sign-in';
  // Other listeners use independent scratch ports; the dashboard uses bootstrap's address.
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  const launcher = join(root, 'start.sh');
  writeFileSync(launcher, `#!/bin/bash\nset -e\nsource "${state}/server.env"\nexport ATTENTION_SERVER_PORT=${ports[0]} ATTENTION_SERVER_ENROLL_PORT=${ports[1]} ATTENTION_SERVER_OWNER_PORT=${ports[2]}\nexec "${pkg}/bin/attention_server" start\n`);
  const start = (env = {}) => {
    server = spawn('bash', [launcher], { detached: true, env: { ...process.env, ...env } });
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
  if (linked) {
    // A visitor without the link, or with a wrong secret, cannot create the account.
    for (const address of ['/sign-in', '/sign-in?setup=wrong']) {
      await page.goto(origin + address);
      await page.getByText('set up from the link the installer printed').waitFor();
      assert.equal(await page.getByRole('button', { name: 'Create a passkey', exact: true }).count(), 0);
    }
    assert.deepEqual(await createStatus(page, {}), [401, 401]);
    assert.deepEqual(await createStatus(page, {setup: 'wrong'}), [401, 401]);
    await page.goto(origin + '/sign-in');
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
  await page.goto(claimAt);
  // A challenge issued while unclaimed must also be refused after the account is claimed.
  const staleOptions = await page.evaluate(async body => (await fetch('/sign-in/create/options', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body) })).json(), setup ? {setup} : {});
  assert.ok(staleOptions.reference);
  if (linked) {
    // A genuine passkey made from the link is refused if its finish request lacks the secret.
    await page.route('**/sign-in/create/finish', route => {
      const { setup: dropped, ...body } = route.request().postDataJSON();
      assert.equal(dropped, setup);
      assert.ok(body.attestation);
      return route.continue({ postData: JSON.stringify(body) });
    });
    const finished = page.waitForResponse('**/sign-in/create/finish');
    await page.getByRole('button', { name: 'Create a passkey', exact: true }).click();
    assert.equal((await finished).status(), 401);
    await page.getByText('Passkey setup could not be completed.').waitFor();
    await page.unroute('**/sign-in/create/finish');
    await page.goto(claimAt);
  }
  await page.getByRole('button', { name: 'Create a passkey', exact: true }).click();
  await page.waitForURL('**/inbox');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL('**/sign-in?signed_out=1');
  // The used link now opens the ordinary sign-in page.
  await page.goto(claimAt);
  await page.getByRole('heading', { name: 'Sign in to Harklight', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create a passkey', exact: true }).count(), 0);
  assert.deepEqual(await createStatus(page, {reference: staleOptions.reference, ...(setup && {setup})}), [401, 401]);
  const wrongCode = await page.evaluate(async () => (await fetch('/sign-in/code', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({code: 'WRONGWRONG'}) })).status);
  assert.equal(wrongCode, 401);
  await page.getByRole('button', { name: 'Use a passkey' }).click();
  await page.waitForURL('**/inbox');
  row.status = 'pass'; row.detail = linked
    ? 'Only the printed setup link created the owner; the link did nothing a second time; the passkey signed in again.'
    : 'Packaged bootstrap enabled web sign-in; owner created and reused a passkey; claimed creation endpoints refused.';
  const ready = async () => {
    const deadline = Date.now() + 60000;
    while (true) {
      try { await page.goto(origin); break; }
      catch (error) { if (Date.now() >= deadline || server.exitCode !== null) throw error; await new Promise(r => setTimeout(r, 250)); }
    }
  };
  await activityJourney(page, origin, linked, async () => {
    // A second person, added the way the stack fixture adds one: an operator
    // bootstrap with their own owner certificate while the Server is stopped.
    const [cert, key] = [join(root, 'second.pem'), join(root, 'second.key')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '2', '-subj', '/CN=Harklight owner',
      '-keyout', key, '-out', cert, '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', 'keyUsage=critical,digitalSignature', '-addext', 'extendedKeyUsage=clientAuth'], { stdio: 'pipe' });
    await stopServer();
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

  // People and administrators are behind a Server flag while unfinished.
  people.status = 'fail';
  await stopServer();
  start({ ATTENTION_SERVER_PEOPLE: '1' });
  await ready();
  const began = Date.now();
  // Account deletion was the last part added. Where it exists, asking for an
  // unknown person draws the People page; elsewhere the route is unknown.
  const deletion = await page.request.get(origin + '/people/unknown/delete');
  if (deletion.status() === 404 && (await deletion.text()) === 'Not found') {
    people.status = 'not_run';
    people.detail = 'Inapplicable: this Server cannot invite, lock out and delete people.';
  } else {
    try {
      await peopleJourney(origin, page, ports);
      people.status = 'pass';
      people.detail = 'On one running Server an administrator invited a person who joined with their own passkey, cancelled another invitation, gave and removed the administrator role, named an unnamed person, locked a person out of their browser, passkey, app and agent, let them back in, and deleted their account.';
    } catch (error) {
      people.detail = error.stack;
      await page.screenshot({ path: join(out, 'people.png'), fullPage: true });
    }
    people.duration_ms = Date.now() - began;
  }
  const olderThanIdleExpiry = version && releaseTag === `v${version[1]}` &&
    (Number(version[2]) < 2 || (version[2] === '2' && Number(version[3]) < 75));
  if (olderThanIdleExpiry) {
    result.note = [result.note, 'SH-06 left out: browser idle expiry starts with Server v0.2.75.']
      .filter(Boolean).join(' ');
  } else {
    await idleExpiryJourney(page, origin, start);
  }
  if (!linked) return;
  await stopServer();
  await recoveryJourney(pkg);
  await upgradeJourney(pkg);
}

async function scenario(name, run) {
  const began = Date.now();
  const entry = { name, areas: ['enroll', 'install'], status: 'fail', detail: '', duration_ms: null, evidence: null, stands_in: [] };
  setupRows.push(entry);
  try {
    entry.detail = await run();
    entry.status = 'pass';
  } catch (error) {
    entry.detail = error.stack;
  } finally {
    await stopServer();
    entry.duration_ms = Date.now() - began;
  }
}

async function idleExpiryJourney(page, origin, start) {
  await scenario('SH-06 A browser must sign in after 90 days without use', async () => {
    const msPerDay = 24 * 60 * 60 * 1000;
    const visitAfter = async (days, destination) => {
      // Close the page between observations so its live feed cannot refresh activity.
      await page.goto('about:blank');
      await stopServer();
      start({ ATTENTION_SERVER_TEST_CLOCK_OFFSET_MS: String(days * msPerDay) });
      const deadline = Date.now() + 60000;
      while (true) {
        try { await page.goto(origin + '/inbox'); break; }
        catch (error) {
          if (Date.now() >= deadline || server.exitCode !== null) throw error;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      await page.waitForURL(destination);
    };

    await visitAfter(89, '**/inbox');
    // This is beyond 90 days from creation and two days from the last visit.
    await visitAfter(91, '**/inbox');
    await visitAfter(182, /\/sign-in(?:\?|$)/);
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await page.waitForURL('**/inbox');
    return 'The browser stayed signed in after 89 idle days and beyond 90 days from creation after returning. After another 91 idle days it had to sign in, and its passkey still worked.';
  });
}

async function recoveryJourney(pkg) {
  await scenario('SH-04 Owner sign-in code claims a fresh Server without the setup link', async () => {
    const dir = join(root, 'recovery');
    const origin = `https://localhost:${await freePort()}`;
    bootstrap(pkg, dir, origin);
    const ports = await startScratch(pkg, dir);
    const page = await openBrowser(origin);
    const issued = execFileSync(join(pkg, 'bin/harklight'), ['owner', 'sign-in-code',
      '--connect', '127.0.0.1', '--name', 'localhost', '--port', String(ports.owner),
      '--ca', join(dir, 'tls/ca.pem'), '--cert', join(dir, 'owner/identity.pem'),
      '--key', join(dir, 'owner/identity.key'),
      '--person', readFileSync(join(dir, 'person-id'), 'utf8').trim()], { stdio: 'pipe' }).toString();
    await page.getByRole('link', {name: 'Sign in with a one-time code', exact: true}).click();
    await page.getByLabel('One-time code').fill(/One-time code: (\S+)/.exec(issued)[1]);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await page.waitForURL('**/inbox');
    return 'The owner code signed in with no setup secret.';
  });
}

async function upgradeJourney(pkg) {
  if (!previousArchive) return;
  await scenario('SH-05 Never-claimed install from before the setup link is claimed as before after upgrade', async () => {
    const previous = extract(previousArchive, 'previous');
    const dir = join(root, 'upgrade');
    const origin = `https://localhost:${await freePort()}`;
    bootstrap(previous, dir, origin);
    assert.doesNotMatch(readFileSync(join(dir, 'server.env'), 'utf8'), /SETUP_SECRET/);
    await startScratch(pkg, dir);
    const page = await openBrowser(origin);
    await page.goto(origin + '/sign-in');
    await page.getByRole('button', { name: 'Create a passkey', exact: true }).click();
    await page.waitForURL('**/inbox');
    return 'No setup secret on record; the address alone created the owner.';
  });
}

async function activityJourney(page, origin, linked, secondPerson) {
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

    if (linked) {
      // Before the owner existed, five requests lacked the setup secret or had a
      // wrong one (two for options, three to finish); each has its own line. The
      // copy is newest first, so earlier lines follow the first set-up.
      const claimed = copy.findIndex(record => record.what_happened === 'Signed in by setting up a first passkey');
      assert.ok(claimed >= 0, 'the saved copy lacks the first passkey set-up');
      assert.equal(copy.slice(claimed + 1).filter(record => record.what_happened === 'Sign-in failed: passkey set-up not accepted').length, 5);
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

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise(done => server.once('exit', done));
  process.kill(-server.pid, 'SIGTERM');
  await exited;
}

// A separate browser with its own passkeys.
async function newPerson() {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  return page;
}

// Signs an app in the way the phone does: a person approves it with a one-time
// code, and the app proves its own key. Returns what the app sends from then on.
async function signInApp(origin, page) {
  const secret = () => randomBytes(32).toString('base64url');
  const digest = value => createHash('sha256').update(value).digest('hex');
  const post = async (path, data) => {
    const response = await page.request.post(origin + path, { data, headers: { origin } });
    assert.equal(response.status(), 200, path);
    return response.json();
  };
  const verifier = secret(), bearer = secret();
  const { transaction } = await post('/v2/auth/transactions', { verifier_hash: digest(verifier) });
  await page.goto(origin + '/connections');
  await page.getByRole('button', { name: 'Create one-time code' }).click();
  const code = /\b[A-Z2-7]{10}\b/.exec(await page.locator('main').innerText())[0];
  await post('/sign-in/code', { code, transaction });
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const proof = `harklight-v2:sign-in\n${transaction}\n${digest(bearer)}`;
  await post('/v2/auth/sign-in', {
    transaction, verifier, label: 'Phone', session_hash: digest(bearer),
    public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    signature: sign('sha256', Buffer.from(proof), privateKey).toString('base64url')
  });
  return bearer;
}

// Connects an agent the way the agent program does: it sends its certificate and
// the person approves the code. Returns a read of the agent's own inbox.
async function connectAgent(origin, page, [devicePort, enrollPort]) {
  const key = join(root, 'agent.key'), cert = join(root, 'agent.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=agent'], { stdio: 'pipe' });
  const call = (options, body) => new Promise((done, fail) => {
    const request = https.request({ host: 'localhost', agent: false, rejectUnauthorized: false, ...options }, response => {
      let text = '';
      response.on('data', part => { text += part; });
      response.on('end', () => done({ status: response.statusCode, text }));
      response.on('error', fail);
    });
    request.on('error', fail);
    request.end(body);
  });
  const body = JSON.stringify({ public_certificate: readFileSync(cert, 'utf8'), label: 'Agent', enrollment_kind: 'agent' });
  const enrolled = await call({ port: enrollPort, path: '/enroll', method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, body);
  assert.ok(enrolled.status < 300, `enroll: ${enrolled.status} ${enrolled.text}`);
  await page.goto(`${origin}/devices/waiting/${JSON.parse(enrolled.text).approval_code}`);
  await page.getByRole('button', { name: 'Approve this connection', exact: true }).click();
  await page.getByRole('button', { name: 'Approve this connection', exact: true }).waitFor({ state: 'detached' });
  return async () => (await call({ port: devicePort, path: '/v2/inbox', key: readFileSync(key), cert: readFileSync(cert) })).status;
}

async function peopleJourney(origin, admin, ports) {
  const pid = server.pid;
  const row = (page, name) => page.locator('li.member').filter({ hasText: name });
  const act = async (page, name, action) => {
    await row(page, name).getByText('Actions').click();
    await row(page, name).getByText(action, { exact: true }).click();
  };
  const invite = async (page, name) => {
    await page.goto(origin + '/people');
    await page.getByLabel('Their name').fill(name);
    await page.getByRole('button', { name: 'Create invitation link' }).click();
    await page.getByText(`Send this link to ${name}`, { exact: true }).waitFor();
    return page.locator('#tappable-link').innerText();
  };

  // The first person was added by the installer, so they have no name yet.
  await admin.goto(origin + '/people');
  const ownerRow = row(admin, 'No name yet').filter({ has: admin.getByText('You', { exact: true }) });
  await ownerRow.getByText('Actions').click();
  await ownerRow.getByText('Add a name', { exact: true }).click();
  await ownerRow.getByLabel('Name', { exact: true }).fill('Alex Kim');
  await ownerRow.getByRole('button', { name: 'Save', exact: true }).click();
  await row(admin, 'Alex Kim').getByText('You', { exact: true }).waitFor();

  const link = await invite(admin, 'Dana Whitfield');
  await row(admin, 'Dana Whitfield').getByText('joined yet').waitFor();
  await admin.goto(origin + '/people');
  await act(admin, 'Dana Whitfield', 'Show the link again');
  assert.equal(await admin.locator('#tappable-link').innerText(), link);
  await admin.screenshot({ path: join(out, 'people-invited.png'), fullPage: true });

  const dana = await newPerson();
  await dana.goto(link);
  await dana.getByText('You are joining as Dana Whitfield.').waitFor();
  await dana.getByRole('button', { name: 'Create a passkey', exact: true }).click();
  await dana.waitForURL('**/inbox');
  assert.equal((await dana.request.get(origin + '/people')).status(), 403);

  const late = await newPerson();
  await late.goto(link);
  await late.getByText('already used or cancelled').waitFor();

  const cancelled = await invite(admin, 'Sam Ortiz');
  await act(admin, 'Sam Ortiz', 'Cancel invitation');
  await row(admin, 'Sam Ortiz').waitFor({ state: 'detached' });
  await late.goto('about:blank');
  await late.goto(cancelled);
  await late.getByText('already used or cancelled').waitFor();

  await act(admin, 'Dana Whitfield', 'Make administrator');
  await row(admin, 'Dana Whitfield').getByText('Administrator', { exact: true }).waitFor();
  await dana.goto(origin + '/people');
  await row(dana, 'Dana Whitfield').getByText('You', { exact: true }).waitFor();
  // Nobody can change their own role or lock themself out.
  for (const action of ['Remove administrator role', 'Lock out…'])
    assert.equal(await row(dana, 'Dana Whitfield').getByText(action).count(), 0);
  assert.equal((await dana.request.get(origin + '/prioritization')).status(), 200);

  await act(admin, 'Dana Whitfield', 'Remove administrator role');
  await row(admin, 'Dana Whitfield').getByText('Administrator', { exact: true }).waitFor({ state: 'detached' });
  assert.equal((await dana.request.get(origin + '/people')).status(), 403);

  // Dana's own passkey signs them in again.
  await dana.context().clearCookies();
  await dana.goto(origin + '/sign-in');
  await dana.getByRole('button', { name: 'Use a passkey' }).click();
  await dana.waitForURL('**/inbox');

  // Locking Dana out stops the browser, the passkey, the app and the agent at once.
  const bearer = await signInApp(origin, dana);
  const agentStatus = await connectAgent(origin, dana, ports);
  const app = await browser.newContext({ ignoreHTTPSErrors: true });
  const appStatus = async () =>
    (await app.request.get(origin + '/v2/inbox', { headers: { authorization: `Bearer ${bearer}` } })).status();
  const usePasskey = async () => {
    await dana.goto(origin + '/sign-in');
    await dana.getByRole('heading', { name: 'Sign in to Harklight', exact: true }).waitFor();
    const answer = dana.waitForResponse('**/sign-in/passkey/finish');
    await dana.getByRole('button', { name: 'Use a passkey' }).click();
    return (await answer).status();
  };
  const lockOut = async () => {
    await act(admin, 'Dana Whitfield', 'Lock out…');
    await row(admin, 'Dana Whitfield').getByRole('button', { name: 'Lock out', exact: true }).click();
    await row(admin, 'Dana Whitfield').getByText(/^Locked out .+ by Alex Kim$/).waitFor();
  };
  assert.equal(await appStatus(), 200);
  assert.equal(await agentStatus(), 200);
  await lockOut();
  await admin.screenshot({ path: join(out, 'people-locked.png'), fullPage: true });
  assert.equal(await appStatus(), 403);
  assert.equal(await agentStatus(), 403);
  assert.equal(await usePasskey(), 401);

  await act(admin, 'Dana Whitfield', 'Let back in');
  await row(admin, 'Dana Whitfield').getByText('Locked out', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await appStatus(), 200);
  assert.equal(await agentStatus(), 200);
  assert.equal(await usePasskey(), 200);
  await dana.waitForURL('**/inbox');

  await lockOut();
  await act(admin, 'Dana Whitfield', 'Delete account…');
  await admin.screenshot({ path: join(out, 'people-delete.png'), fullPage: true });
  await row(admin, 'Dana Whitfield').getByRole('button', { name: 'Delete account', exact: true }).click();
  await row(admin, 'Dana Whitfield').waitFor({ state: 'detached' });
  assert.equal(await appStatus(), 401);
  // The agent's certificate is no longer known, so its connection is refused.
  await assert.rejects(agentStatus(), ({ code }) => /^(ERR_SSL_|ECONNRESET$|EPIPE$)/.test(code));
  assert.equal(await usePasskey(), 401);
  assert.equal(server.pid, pid);
  assert.equal(server.exitCode, null);
}

try {
  await runJourney();
} catch (error) {
  if (people.status === 'fail') people.detail = error.stack;
  else if (row.status === 'pass') {
    activityRow.status = 'fail';
    activityRow.detail = error.stack;
  } else row.detail = error.stack;
} finally {
  if (browser) await browser.close();
  await stopServer();
  row.duration_ms = Date.now() - Date.parse(started) - (activityRow.duration_ms ?? 0) - (people.duration_ms ?? 0) -
    setupRows.reduce((total, entry) => total + (entry.duration_ms ?? 0), 0);
  result.finished_at = new Date().toISOString(); // A Server too old for a journey leaves it out; one that should have run it does not.
  if (row.status === 'not_run') result.note = `SH-02 left out: ${row.detail}`;
  result.operations = activityApplies && row.status !== 'not_run' ? [row, activityRow] : [row];
  if (row.status === 'pass') result.operations.push(people);
  result.operations.push(...setupRows);
  if (row.status === 'pass' && !readFileSync(join(state, 'server.env'), 'utf8').includes('SETUP_SECRET')) {
    result.note = [result.note, 'SH-04 and SH-05 left out: this Server prints no setup link.'].filter(Boolean).join(' ');
  }
  result.passed = row.status === 'pass' && !result.operations.some(operation => operation.status === 'fail');
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  writeFileSync(join(out, 'server.log'), log);
  rmSync(root, {recursive:true, force:true});
}
for (const operation of result.operations) console.log(operation.status + ': ' + operation.detail);
process.exit(result.operations.some(operation => operation.status === 'fail') ? 1 : 0);

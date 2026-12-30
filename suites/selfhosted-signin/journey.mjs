import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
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

let owner, secondPersonId;
// SH-04 to SH-07.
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
    secondPersonId = person;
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
  if (people.status === 'pass') {
    await keyedWritesJourney(origin, page, ports, start, pkg, ready);
    await chatRankingJourney(origin, page, ports, start, ready);
    // Closed chats park by default from Server v0.2.105; commit builds are held to it too.
    const parksByDefault = !(version && releaseTag === `v${version[1]}` &&
      (Number(version[2]) < 2 || (version[2] === '2' && Number(version[3]) < 105)));
    await parkedChatsJourney(origin, page, ports, start, pkg, ready, parksByDefault);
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

async function scenario(name, run, areas = ['enroll', 'install']) {
  const began = Date.now();
  const entry = { name, areas, status: 'fail', detail: '', duration_ms: null, evidence: null, stands_in: [] };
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

// The largest resident memory any process of the running Server reached, in MiB.
// Reported, never judged.
function serverPeakMiB() {
  let peak = 0;
  for (const line of execFileSync('ps', ['-eo', 'pid=,pgid='], { encoding: 'utf8' }).trim().split('\n')) {
    const [pid, group] = line.trim().split(/\s+/).map(Number);
    if (group !== server.pid) continue;
    try { peak = Math.max(peak, Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0)); }
    catch { /* the process has ended */ }
  }
  return Math.round(peak / 1024);
}

// The resident memory of the running Server's processes now, in MiB.
function serverRssMiB() {
  let total = 0;
  for (const line of execFileSync('ps', ['-eo', 'pid=,pgid='], { encoding: 'utf8' }).trim().split('\n')) {
    const [pid, group] = line.trim().split(/\s+/).map(Number);
    if (group !== server.pid) continue;
    try { total += Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0); }
    catch { /* the process has ended */ }
  }
  return Math.round(total / 1024);
}

// With sign-in on, a signed-in app's writes that carry an Idempotency-Key keep
// a receipt in the same commit, and so do shared chat and group writes. Each is
// sent once and again with the same key: the second answer must be the first
// one, marked replayed. Then, after a restart, the app sends a burst of keyed
// writes at once, as reconnecting devices do.
async function keyedWritesJourney(origin, page, ports, start, pkg, ready) {
  await scenario('SH-07 With sign-in on, an app\'s keyed acknowledge, reply, answer and settings writes, its shared chat replies and answers and its group changes each return their result, the same request again returns that result marked replayed, a keyed Chat reply carries its key as client_operation_id only for the device that sent it, through the change stream, history, a restart and parked chats, and a burst of keyed writes and new connections right after a restart all succeed', async () => {
    const run = randomBytes(4).toString('hex');
    const flags = { ATTENTION_SERVER_PEOPLE: '1', ATTENTION_SERVER_SHARED_MESSAGES: '1', ATTENTION_SERVER_GROUPS: '1' };
    assert.ok(owner && secondPersonId, 'the journey has no owner or second person');

    // Shared messages go between people of one organization.
    await stopServer();
    const affiliations = [];
    for (const person of [owner, secondPersonId]) {
      try {
        execFileSync(join(pkg, 'bin/harklight'), ['operator', 'organization-add', '--store', join(state, 'relay.sqlite3'), '--person', person],
          { env: { ...process.env, HOME: root, ATTENTION_SERVER_ENABLE: '0' }, stdio: 'pipe' });
      } catch (error) { affiliations.push(String(error.stderr ?? error.message).trim()); }
    }
    start(flags);
    await ready();

    const bearer = await signInApp(origin, page);
    const agent = await connectAgent(origin, page, ports, 'keyed-agent');
    const app = await browser.newContext({ ignoreHTTPSErrors: true });
    let features = null;
    const call = async (method, path, data, headers = {}) => {
      const response = await app.request.fetch(origin + path, { method, data, headers: {
        authorization: `Bearer ${bearer}`, 'harklight-api-version': '2026-12-12',
        ...(features && { 'harklight-features': features }), ...headers } });
      const text = await response.text();
      return { status: response.status(), body: text ? JSON.parse(text) : null, headers: response.headers() };
    };
    const me = await call('GET', '/v2/me');
    assert.equal(me.status, 200, JSON.stringify(me.body));
    const shared = me.body.features?.shared_messages === true && me.body.features?.groups === true;
    if (shared) {
      features = 'groups,shared_messages';
      assert.ok((me.body.principal?.organization_ids ?? []).length > 0,
        `the owner belongs to no organization: ${JSON.stringify(me.body.principal)} ${affiliations.join(' ')}`);
    }

    // Sent once, then again with the same key: the same status and body, marked replayed.
    const keyed = async (label, method, path, data, headers = {}) => {
      const key = randomUUID();
      const first = await call(method, path, data, { 'idempotency-key': key, ...headers });
      assert.equal(first.status, 200, `${label}: ${first.status} ${JSON.stringify(first.body)}`);
      assert.notEqual(first.headers['idempotent-replayed'], 'true', `${label}: the first write was marked replayed`);
      const again = await call(method, path, data, { 'idempotency-key': key, ...headers });
      assert.equal(again.status, 200, `${label} again: ${again.status} ${JSON.stringify(again.body)}`);
      assert.equal(again.headers['idempotent-replayed'], 'true', `${label} again: not marked replayed`);
      assert.deepEqual(again.body, first.body, `${label} again: a different result`);
      return { key, body: first.body };
    };
    const conflicts = async (label, method, path, key, data) => {
      const answer = await call(method, path, data, { 'idempotency-key': key });
      assert.equal(answer.status, 409, `${label} with another body: ${answer.status} ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.error, 'idempotency_conflict');
    };

    // Chat reply correlation. The client that sent a Chat reply with an
    // Idempotency-Key sees that key as the committed entry's
    // client_operation_id: in the POST result and its replay, on the live and
    // resumed change stream, in the change batch and in the chat's history.
    // Another device of the same person, the person's browser and the agent
    // never see it.
    const second = await signInApp(origin, page);
    const asSecond = (method, path, data) => call(method, path, data, { authorization: `Bearer ${second}` });
    const asBrowser = (method, path) => page.evaluate(async ({ method, path, features }) => {
      const response = await fetch(path, { method, headers: { 'harklight-api-version': '2026-12-12', ...(features && { 'harklight-features': features }) } });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    }, { method, path, features });
    const feedHost = new URL(origin);
    // The change stream as a device reads it (Accept: text/event-stream).
    const stream = (as, after, headers = {}) => new Promise((opened, fail) => {
      const events = [], waiting = [];
      let buffer = '';
      const request = https.request({ host: feedHost.hostname, port: feedHost.port, path: `/v2/changes?after=${after}`, agent: false, rejectUnauthorized: false,
        headers: { authorization: `Bearer ${as}`, accept: 'text/event-stream', 'harklight-api-version': '2026-12-12',
          ...(features && { 'harklight-features': features }), ...headers } }, response => {
        if (response.statusCode !== 200) { response.resume(); fail(new Error(`change stream: ${response.statusCode}`)); return; }
        response.setEncoding('utf8');
        response.on('data', part => {
          buffer += part;
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            const event = {};
            for (const line of block.split('\n')) {
              const at = line.indexOf(':');
              if (at > 0) event[line.slice(0, at)] = line.slice(at + 1).trimStart();
            }
            if (event.data) { try { event.data = JSON.parse(event.data); } catch { /* not JSON */ } }
            events.push(event);
            for (const w of waiting.splice(0)) w();
          }
        });
        response.on('error', () => {});
        opened({
          // The first entry event for `entryId`.
          entry: async (entryId, ms = 20000) => {
            const deadline = Date.now() + ms;
            while (true) {
              const found = events.find(e => e.event === 'entry' && e.data?.entry_id === entryId);
              if (found) return found.data;
              if (Date.now() >= deadline) throw new Error(`the change stream brought no entry ${entryId}: ${JSON.stringify(events.map(e => e.event))}`);
              await new Promise(r => { waiting.push(r); setTimeout(r, 250); });
            }
          },
          close: () => request.destroy(),
        });
      });
      request.on('error', error => { if (!request.destroyed) fail(error); });
      request.end();
    });
    const entryIn = async (read, path, entryId) => {
      const answer = await read('GET', `${path}?limit=200`);
      assert.equal(answer.status, 200, `${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
      const found = answer.body.entries.find(e => e.entry_id === entryId);
      assert.ok(found, `${path} lacks entry ${entryId}`);
      return { found, entries: answer.body.entries };
    };
    const changesFor = async (as, after, continuation) => {
      const seen = [];
      for (let more = true; more;) {
        const batch = await call('GET', `/v2/changes?after=${after}`, undefined, { authorization: `Bearer ${as}`, accept: 'application/json', ...continuation });
        assert.equal(batch.status, 200, `changes: ${batch.status} ${JSON.stringify(batch.body)}`);
        seen.push(...batch.body.changes);
        more = batch.body.more; after = batch.body.rev;
      }
      return seen;
    };
    const correlation = { applies: null, replies: [] };
    // The history every client reads for one correlated reply: the sender has the key, nobody else has any key.
    const correlationReads = async (stage, { label, key, entryId, itemId, agentId, rev, continuation, otherBase }) => {
      const mine = await entryIn(call, `/v2/items/${itemId}/entries`, entryId);
      assert.equal(mine.found.client_operation_id, key, `${label}, ${stage}: the sending device's history read`);
      for (const [who, read, path] of [['the second device', asSecond, `/v2/items/${itemId}/entries`],
        ['the browser', asBrowser, `/v2/items/${itemId}/entries`],
        ['the agent', (m, p) => agent.request(m, p, undefined, features ? { 'harklight-features': features } : {}), `/v2/agent/messages/${agentId}/entries`]]) {
        const theirs = await read('GET', `${path}?limit=200`);
        assert.equal(theirs.status, 200, `${label}, ${stage}: ${who} reads the chat: ${theirs.status} ${JSON.stringify(theirs.body)}`);
        assert.ok(theirs.body.entries.length > 0, `${label}, ${stage}: ${who} reads no entries`);
        assert.ok(theirs.body.entries.every(e => !('client_operation_id' in e)), `${label}, ${stage}: ${who} sees a reply key`);
      }
      const mineChanges = (await changesFor(bearer, rev, continuation)).filter(c => c.kind === 'entry' && c.data?.entry_id === entryId);
      assert.ok(mineChanges.length > 0 && mineChanges.every(c => c.data.client_operation_id === key), `${label}, ${stage}: the sending device's change batch`);
      const otherChanges = await changesFor(second, otherBase.rev, otherBase.continuation);
      assert.ok(otherChanges.some(c => c.kind === 'entry' && c.data?.entry_id === entryId), `${label}, ${stage}: the second device's change batch lacks the reply`);
      assert.ok(otherChanges.every(c => !('client_operation_id' in (c.data ?? {}))), `${label}, ${stage}: the second device's change batch has a reply key`);
    };
    // Sends a Chat reply by key with both devices' change streams open, and checks every view of it.
    const correlated = async (label, itemId, agentId, data) => {
      // Each device resumes from its own snapshot: a continuation token belongs to the device that read it.
      const baseline = async as => {
        const inbox = await call('GET', '/v2/inbox?limit=1', undefined, { authorization: `Bearer ${as}` });
        assert.equal(inbox.status, 200, JSON.stringify(inbox.body));
        return { rev: inbox.body.rev, continuation: inbox.body.continuation ? { 'harklight-continuation': inbox.body.continuation } : {} };
      };
      const [base, otherBase] = await Promise.all([baseline(bearer), baseline(second)]);
      const { rev, continuation } = base;
      const [mine, theirs] = await Promise.all([stream(bearer, rev, continuation), stream(second, otherBase.rev, otherBase.continuation)]);
      let written;
      try {
        written = await keyed(label, 'POST', `/v2/items/${itemId}/replies`, data);
        const entryId = written.body.entry?.entry_id;
        assert.ok(entryId, `${label}: the result has no entry: ${JSON.stringify(written.body)}`);
        if (correlation.applies === null) correlation.applies = 'client_operation_id' in written.body.entry;
        if (!correlation.applies) return written;
        // keyed() has already checked the replay returns the same entry.
        assert.equal(written.body.entry.client_operation_id, written.key, `${label}: the POST result's client_operation_id`);
        const live = await mine.entry(entryId);
        assert.equal(live.client_operation_id, written.key, `${label}: the sending device's live change stream`);
        const elsewhere = await theirs.entry(entryId);
        assert.ok(!('client_operation_id' in elsewhere), `${label}: the second device's live change stream has a reply key`);
        const reply = { label, key: written.key, entryId, itemId, agentId, rev, continuation, otherBase };
        // Reconnecting from the same position replays the entry with its key.
        const resumed = await stream(bearer, rev, { ...continuation, 'last-event-id': String(rev) });
        try { assert.equal((await resumed.entry(entryId)).client_operation_id, written.key, `${label}: the sending device's resumed change stream`); }
        finally { resumed.close(); }
        await correlationReads('right away', reply);
        correlation.replies.push(reply);
      } finally { mine.close(); theirs.close(); }
      return written;
    };

    const choices = { schema: 'attention-client.actions/1', actions: [
      { id: 'proceed', label: 'Proceed', kind: 'value', value: { pick: 'proceed' } },
      { id: 'reply', label: 'Reply', kind: 'text' }] };
    // An FYI carries only the Seen acknowledgment.
    const fyi = { message_type: 'fyi', answer_ui: { schema: 'attention-client.actions/1',
      actions: [{ id: 'seen', label: 'Seen', kind: 'value', value: { acknowledgment: 'seen' } }] } };
    // A person can reply only on a message sent in an agent session.
    const session = randomUUID();
    const send = async (title, message = {}, recipients) => {
      const sent = await agent.request('POST', '/v2/agent/messages',
        { sender: 'app:e2e/keyed-writes', ...(recipients ? { recipients } : { session }), message: { title, created_at: Date.now(), ...message } },
        recipients ? { 'harklight-features': 'groups,shared_messages' } : {});
      assert.equal(sent.status, 200, `send "${title}": ${sent.status} ${JSON.stringify(sent.body)}`);
      return sent.body;
    };
    const inboxItem = async title => {
      const inbox = await call('GET', '/v2/inbox?limit=200');
      assert.equal(inbox.status, 200, JSON.stringify(inbox.body));
      const item = inbox.body.items.find(entry => entry.message?.title === title);
      assert.ok(item, `"${title}" is not in the app's inbox`);
      return item;
    };

    const title = name => `${name} ${run}`;
    await send(title('Keyed acknowledge'), fyi);
    await send(title('Keyed reply'), { message_type: 'request', answer_ui: choices });
    const sentAnswer = await send(title('Keyed answer'), { message_type: 'request', answer_ui: choices });
    const burstTitles = Array.from({ length: 6 }, (_, n) => title(`Keyed burst ${n + 1}`));
    for (const burst of burstTitles) await send(burst, fyi);

    const acknowledged = await inboxItem(title('Keyed acknowledge'));
    await keyed('acknowledge', 'POST', `/v2/items/${acknowledged.item_id}/acknowledge`, {});
    assert.equal((await inboxItem(title('Keyed acknowledge'))).acknowledged, true, 'the item is not acknowledged');

    const replied = await inboxItem(title('Keyed reply'));
    const reply = await keyed('reply', 'POST', `/v2/items/${replied.item_id}/replies`, { text: `First reply ${run}` });
    await conflicts('reply', 'POST', `/v2/items/${replied.item_id}/replies`, reply.key, { text: `Another reply ${run}` });

    const answered = await inboxItem(title('Keyed answer'));
    await correlated('chat reply', answered.item_id, sentAnswer.message.item_id, { text: `Correlated reply ${run}` });
    const answer = await keyed('answer', 'POST', `/v2/items/${answered.item_id}/answer`,
      { request_revision: answered.request_revision, choice: 'proceed' });
    assert.equal(answer.body.item?.terminal?.state, 'answered', JSON.stringify(answer.body.item?.terminal));

    const settings = await call('GET', '/v2/settings');
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    const alerts = settings.body.settings.alerts === 'all' ? 'important' : 'all';
    await keyed('settings', 'PUT', '/v2/settings/alerts', { alerts }, { 'if-match': settings.headers.etag });
    assert.equal((await call('GET', '/v2/settings')).body.settings.alerts, alerts, 'the alerts setting did not change');

    const covered = ['acknowledge', 'reply', 'answer', 'alerts setting'];
    let sharedItem = null;
    if (shared) {
      const sentShared = await send(title('Keyed shared request'), { message_type: 'request', answer_ui: choices },
        { kind: 'people', people: [owner, secondPersonId] });
      sharedItem = await inboxItem(title('Keyed shared request'));
      const chat = await correlated('shared chat reply', sharedItem.item_id, sentShared.message.item_id, { text: `Shared reply ${run}` });
      await conflicts('shared chat reply', 'POST', `/v2/items/${sharedItem.item_id}/replies`, chat.key, { text: `Other shared reply ${run}` });
      await keyed('shared answer', 'POST', `/v2/items/${sharedItem.item_id}/answer`,
        { request_revision: sharedItem.request_revision, choice: 'proceed' });

      const created = await keyed('group create', 'POST', '/v2/groups', { name: `Keyed group ${run}` });
      const group = created.body.group.id;
      await conflicts('group create', 'POST', '/v2/groups', created.key, { name: `Other group ${run}` });
      await keyed('group rename', 'PATCH', `/v2/groups/${group}`, { name: `Keyed group ${run} renamed` });
      await keyed('group invitation', 'POST', `/v2/groups/${group}/invitations`, { person_id: secondPersonId });
      await keyed('group mute', 'PUT', `/v2/groups/${group}/mute`, { muted: true });
      const groups = await call('GET', '/v2/groups');
      const listed = groups.body.groups.find(entry => entry.id === group);
      assert.equal(listed?.name, `Keyed group ${run} renamed`, JSON.stringify(groups.body));
      assert.equal(listed.muted, true);
      covered.push('shared chat reply', 'shared answer', 'group create, rename, invitation and mute');
    }

    // Devices reconnect after a restart and write at once.
    await stopServer();
    start(flags);
    await ready();
    const writes = [
      ...(await Promise.all(burstTitles.map(inboxItem))).map(item => ['POST', `/v2/items/${item.item_id}/acknowledge`, {}]),
      ...Array.from({ length: 6 }, (_, n) => ['POST', `/v2/items/${replied.item_id}/replies`, { text: `Burst reply ${n + 1} ${run}` }]),
      ...(sharedItem ? Array.from({ length: 3 }, (_, n) => ['POST', `/v2/items/${sharedItem.item_id}/replies`, { text: `Burst shared reply ${n + 1} ${run}` }]) : []),
    ].map(write => [...write, randomUUID()]);
    // Alongside them, agents and apps open new connections at once, each its own TLS handshake.
    const web = new URL(origin);
    const fresh = () => new Promise((done, fail) => {
      const request = https.request({ host: web.hostname, port: web.port, path: '/v2/inbox', agent: false, rejectUnauthorized: false,
        headers: { authorization: `Bearer ${bearer}` } }, response => { response.resume(); response.on('end', () => done(response.statusCode)); });
      request.on('error', fail);
      request.end();
    });
    const timed = async open => { const began = Date.now(); const status = await open(); return { status, ms: Date.now() - began }; };
    const connecting = Promise.all([
      ...Array.from({ length: 30 }, () => timed(async () => (await agent.request('GET', '/v2/inbox')).status)),
      ...Array.from({ length: 30 }, () => timed(fresh))]);
    const firsts = await Promise.all(writes.map(([method, path, data, key]) => call(method, path, data, { 'idempotency-key': key })));
    const connections = await connecting;
    connections.forEach(({ status }, n) => assert.equal(status, 200, `${n < 30 ? 'agent' : 'app'} connection ${n % 30 + 1}: ${status}`));
    const slowest = Math.max(...connections.map(({ ms }) => ms));
    firsts.forEach((answer, n) => assert.equal(answer.status, 200, `burst write ${n + 1}: ${answer.status} ${JSON.stringify(answer.body)}`));
    const agains = await Promise.all(writes.map(([method, path, data, key]) => call(method, path, data, { 'idempotency-key': key })));
    agains.forEach((answer, n) => {
      assert.equal(answer.headers['idempotent-replayed'], 'true', `burst write ${n + 1} again: not marked replayed`);
      assert.deepEqual(answer.body, firsts[n].body, `burst write ${n + 1} again: a different result`);
    });
    for (const burst of burstTitles) assert.equal((await inboxItem(burst)).acknowledged, true, `"${burst}" is not acknowledged`);
    assert.equal(server.exitCode, null, 'the Server stopped during the burst');
    const peak = serverPeakMiB();
    // The answered chats' correlated replies read the same after the restart,
    // and after a start that parks closed chats out of memory.
    let correlationNote;
    if (correlation.applies) {
      for (const reply of correlation.replies) await correlationReads('after a restart', reply);
      await stopServer();
      start({ ...flags, ATTENTION_SERVER_PARK_CLOSED_CHATS: '1', ATTENTION_SERVER_PARK_CLOSED_CHATS_AFTER_MS: '0' });
      await ready();
      // The Server looks for chats to park a second after it starts.
      await new Promise(r => setTimeout(r, 3000));
      for (const reply of correlation.replies) await correlationReads('after a start with closed chats parked', reply);
      correlationNote = ` The ${correlation.replies.map(r => r.label).join(' and ')} sent by key carried that key as client_operation_id` +
        ' in the POST result and its replay, on the sending device\'s live and resumed change stream, in its change batch and its history' +
        ', right away, after a restart and after a start with closed chats parked; a second device of the same person, the person\'s browser and the agent never saw it.';
    } else {
      correlationNote = ' Chat reply correlation left out: this Server returns no client_operation_id.';
    }
    await app.close();

    return `Each of ${covered.join(', ')} answered 200, and the same request again returned the same result marked replayed` +
      `; another body under a used key was refused with 409. After a restart, ${writes.length} keyed writes sent at once all succeeded and replayed` +
      `, while 30 agents and 30 apps each opened a new connection at once and were all answered (slowest ${slowest} ms)` +
      `. Server peak resident memory: ${peak} MiB.` +
      (shared ? '' : ' Shared chat and groups left out: this Server does not offer them.') + correlationNote;
  }, ['enroll', 'send', 'answer', 'chat', 'shared-groups']);
}

// Chats as the person's app sees them: unread replies after the read position,
// the newest reply, the reply row and its level, through live reads, the change
// feed and a restart. The normalized list is saved so two builds can be compared.
async function chatRankingJourney(origin, page, ports, start, ready) {
  const entry = setupRows.length;
  await scenario('SH-08 Chats from two agents count the agent replies after the read position, through partial reads, replies arriving after a read, an answered request, a shared chat closed by its sender, the change feed and a restart', async () => {
    const run = randomBytes(4).toString('hex');
    const levels = ['low', 'normal', 'high', 'now'];
    start({ ATTENTION_SERVER_PEOPLE: '1', ATTENTION_SERVER_SHARED_MESSAGES: '1', ATTENTION_SERVER_GROUPS: '1' });
    await ready();
    const bearer = await signInApp(origin, page);
    const agents = { a: await connectAgent(origin, page, ports, 'rank-agent-a'), b: await connectAgent(origin, page, ports, 'rank-agent-b') };
    const app = await browser.newContext({ ignoreHTTPSErrors: true });
    let features = null;
    const call = async (method, path, data, headers = {}) => {
      const response = await app.request.fetch(origin + path, { method, data, headers: {
        authorization: `Bearer ${bearer}`, 'harklight-api-version': '2026-12-12', accept: 'application/json',
        ...(features && { 'harklight-features': features }), ...(method !== 'GET' && { 'idempotency-key': randomUUID() }), ...headers } });
      const text = await response.text();
      assert.equal(response.status(), 200, `${method} ${path}: ${response.status()} ${text}`);
      return text ? JSON.parse(text) : null;
    };
    const me = await call('GET', '/v2/me');
    const shared = me.features?.shared_messages === true && (me.principal?.organization_ids ?? []).length > 0 && secondPersonId;
    if (shared) features = 'shared_messages';

    const session = randomUUID();
    const replyUi = { schema: 'attention-client.actions/1', actions: [{ id: 'reply', label: 'Reply', kind: 'text' }] };
    const name = label => `Chat ${label} ${run}`;
    const sent = {};
    const send = async (agent, label, recipients) => {
      const answer = await agents[agent].request('POST', '/v2/agent/messages', { sender: `app:e2e/rank-${agent}`,
        ...(recipients ? { recipients } : { session }), message: { title: name(label), created_at: Date.now(), message_type: 'request', answer_ui: replyUi } },
        recipients ? { 'harklight-features': 'shared_messages' } : {});
      assert.equal(answer.status, 200, `send ${label}: ${answer.status} ${JSON.stringify(answer.body)}`);
      sent[label] = { agent, id: answer.body.message.item_id, shared: !!recipients };
    };
    const agentReply = async (label, n) => {
      const { agent, id, shared: viaShared } = sent[label];
      const answer = await agents[agent].request('POST', `/v2/agent/messages/${id}/replies`, { text: `${label} reply ${n}` },
        viaShared ? { 'harklight-features': 'shared_messages' } : {});
      assert.equal(answer.status, 200, `agent reply ${label} ${n}: ${answer.status} ${JSON.stringify(answer.body)}`);
    };
    const inbox = async () => {
      const page = await call('GET', '/v2/inbox?limit=200');
      return { page, items: Object.fromEntries(page.items.filter(i => i.message?.title?.endsWith(run)).map(i => [i.message.title, i])) };
    };
    const item = async label => {
      const found = (await inbox()).items[name(label)];
      assert.ok(found, `${name(label)} is not in the app's inbox`);
      return found;
    };
    const agentReplies = async label => {
      const id = (await item(label)).item_id;
      const entries = (await call('GET', `/v2/items/${id}/entries?limit=200`)).entries;
      return entries.filter(e => e.author === 'origin' && e.kind === 'reply').sort((x, y) => x.position - y.position);
    };
    // The app's chat state must match what the entries show: replies after the read position, the newest reply,
    // and a reply row whose level is the highest unseen reply's, or the newest reply's when all are read.
    const expectChat = async (label, unread, why) => {
      const current = await item(label);
      const replies = await agentReplies(label);
      const chat = current.chat ?? {};
      assert.equal(chat.unread_replies ?? 0, unread, `${label} ${why}: unread ${JSON.stringify(chat)}`);
      if (!replies.length) { assert.equal(chat.reply_group, undefined, `${label} has no agent reply but a reply row`); return current; }
      assert.equal(chat.last_origin_reply, replies.at(-1).entry_id, `${label} ${why}: the newest agent reply`);
      assert.notEqual(chat.reply_group, undefined, `${label} ${why}: no reply row`);
      assert.ok(chat.reply_rank_key, `${label} ${why}: the reply row has no place in the list`);
      const counted = unread ? replies.slice(-unread) : replies.slice(-1);
      const expected = counted.map(r => r.priority?.level).filter(Boolean)
        .reduce((best, level) => levels.indexOf(level) > levels.indexOf(best) ? level : best, undefined);
      if (expected) assert.equal(chat.reply_priority?.level, expected, `${label} ${why}: reply row level`);
      return current;
    };
    const readThrough = async (label, n) => {
      const replies = await agentReplies(label);
      await call('PUT', `/v2/items/${(await item(label)).item_id}/read-position`, { entry_id: replies[n - 1].entry_id });
      assert.equal((await item(label)).chat.read_position, replies[n - 1].entry_id, `${label}: read position`);
    };
    // A client with shared messages resumes the feed with the snapshot's continuation token.
    const { page: baseline } = await inbox();
    const startRev = baseline.rev;
    const continuation = baseline.continuation ? { 'harklight-continuation': baseline.continuation } : {};

    await send('a', 'X'); await send('b', 'Y'); await send('a', 'W');
    for (const n of [1, 2, 3]) await agentReply('X', n);
    for (const n of [1, 2]) await agentReply('Y', n);
    await expectChat('X', 3, 'after three replies'); await expectChat('Y', 2, 'after two replies'); await expectChat('W', 0, 'with no reply');
    await readThrough('X', 2);
    await expectChat('X', 1, 'read through the second reply');
    await agentReply('X', 4);
    await expectChat('X', 2, 'a reply arrived after the read');
    await readThrough('Y', 2);
    await expectChat('Y', 0, 'read through the last reply');
    const x = await item('X');
    await call('POST', `/v2/items/${x.item_id}/answer`, { request_revision: x.request_revision, comment: `Answered ${run}` });
    await agentReply('X', 5);
    const answered = await expectChat('X', 3, 'answered, then another reply');
    assert.ok(answered.chat.closes_at_ms, 'an answered request has a Chat closing time');
    const covered = ['two agents', 'partial reads', 'replies after a read', 'an answered request'];
    if (shared) {
      await send('a', 'S', { kind: 'people', people: [owner, secondPersonId] });
      for (const n of [1, 2, 3]) await agentReply('S', n);
      await expectChat('S', 3, 'shared, after three replies');
      await readThrough('S', 1);
      await expectChat('S', 2, 'shared, read through the first reply');
      const closed = await agents.a.request('POST', `/v2/agent/messages/${sent.S.id}/chat/close`, {}, { 'harklight-features': 'shared_messages' });
      assert.equal(closed.status, 200, `chat close: ${closed.status} ${JSON.stringify(closed.body)}`);
      const after = await expectChat('S', 2, 'shared, closed by its sender');
      assert.equal(after.chat.closed, true, 'the shared chat is not closed');
      covered.push('a shared chat closed by its sender');
    }

    // The list as the app draws it, without run-specific names and keys.
    const snapshot = async () => {
      const { page: list, items } = await inbox();
      const rows = Object.values(items);
      const plain = title => title.replace(` ${run}`, '');
      return {
        order: rows.slice().sort((p, q) => (p.rank.key < q.rank.key ? -1 : 1)).map(i => [plain(i.message.title), i.rank.section, i.rank.group ?? null, i.rank.level ?? null]),
        reply_rows: rows.filter(i => i.chat?.reply_rank_key).sort((p, q) => (p.chat.reply_rank_key < q.chat.reply_rank_key ? -1 : 1))
          .map(i => [plain(i.message.title), i.chat.reply_group, i.chat.reply_priority?.level ?? null]),
        chats: Object.fromEntries(rows.map(i => [plain(i.message.title), i.chat?.unread_replies ?? 0])),
        counts: list.counts,
      };
    };
    const live = await snapshot();

    // The change feed brings a client that synced before this journey to the same chat state.
    const latest = {};
    for (let after = startRev, more = true; more;) {
      const batch = await call('GET', `/v2/changes?after=${after}`, undefined, continuation);
      for (const change of batch.changes) if (change.kind === 'item' && change.data?.message?.title?.endsWith(run)) latest[change.data.message.title] = change.data;
      more = batch.more; after = batch.rev;
    }
    for (const [title, data] of Object.entries(latest))
      assert.equal(data.chat?.unread_replies ?? 0, live.chats[title.replace(` ${run}`, '')], `${title}: the change feed's unread replies`);
    assert.equal(Object.keys(latest).length, Object.keys(live.chats).length, 'the change feed lacks some of the chats');

    // A restart rebuilds the same list from the store.
    await stopServer();
    start({ ATTENTION_SERVER_PEOPLE: '1', ATTENTION_SERVER_SHARED_MESSAGES: '1', ATTENTION_SERVER_GROUPS: '1' });
    await ready();
    assert.deepEqual(await snapshot(), live, 'after a restart the list differs');
    await app.close();
    writeFileSync(join(out, 'chat-ranking.json'), JSON.stringify(live, null, 2));
    setupRows[entry].evidence = 'chat-ranking.json';
    return `Unread replies, the newest reply, the reply row and its level matched the entries through ${covered.join(', ')}; ` +
      `the change feed and a restart gave the same chat state. List: ${JSON.stringify(live)}` +
      (shared ? '' : ' Shared chat left out: this Server does not offer it.');
  }, ['chat', 'inbox', 'shared-groups']);
}

// Closed, fully read chats leave the Server's memory when parking is on
// (ATTENTION_SERVER_PARK_CLOSED_CHATS). The same steps run with parking off and
// on, and everything a person or an agent can see must come out the same.
// Parking off is the opt-out, ATTENTION_SERVER_PARK_CLOSED_CHATS=0. SH-10 starts
// the Server without the setting, as a packaged Server runs by default.
async function parkedChatsJourney(origin, page, ports, start, pkg, ready, parksByDefault) {
  const base = { ATTENTION_SERVER_PEOPLE: '1', ATTENTION_SERVER_SHARED_MESSAGES: '1', ATTENTION_SERVER_GROUPS: '1', ATTENTION_SERVER_PARK_CLOSED_CHATS: '0' };
  const parking = { ...base, ATTENTION_SERVER_PARK_CLOSED_CHATS: '1', ATTENTION_SERVER_PARK_CLOSED_CHATS_AFTER_MS: '0' };
  const harklight = join(pkg, 'bin/harklight');
  const store = join(state, 'relay.sqlite3');
  const stopped = { ...process.env, HOME: root, ATTENTION_SERVER_ENABLE: '0' };
  // The Server looks for chats to park a second after it starts.
  const restart = async env => { await stopServer(); start(env); await ready(); await new Promise(r => setTimeout(r, 3000)); };

  // A person of the organization, signed in on the Web in a browser of their own.
  async function addPerson(name, env) {
    const [cert, key] = [join(root, `${name}.pem`), join(root, `${name}.key`)];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '2', '-subj', '/CN=Harklight owner',
      '-keyout', key, '-out', cert, '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', 'keyUsage=critical,digitalSignature', '-addext', 'extendedKeyUsage=clientAuth'], { stdio: 'pipe' });
    await stopServer();
    const person = execFileSync(harklight, ['operator', 'bootstrap', '--store', store, '--owner-cert', cert],
      { env: stopped, encoding: 'utf8' }).trim().split('\n').at(-1);
    execFileSync(harklight, ['operator', 'organization-add', '--store', store, '--person', person], { env: stopped, stdio: 'pipe' });
    start(env);
    await ready();
    const deadline = Date.now() + 60000;
    let output;
    while (true) {
      try {
        output = execFileSync(harklight, ['owner', 'sign-in-code', '--connect', '127.0.0.1', '--name', 'localhost', '--port', String(ports[2]),
          '--ca', join(state, 'tls/ca.pem'), '--cert', cert, '--key', key, '--person', person], { env: { ...process.env, HOME: root }, encoding: 'utf8', stdio: 'pipe' });
        break;
      } catch (error) { if (Date.now() >= deadline || server.exitCode !== null) throw error; await new Promise(r => setTimeout(r, 500)); }
    }
    const browserPage = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    await browserPage.goto(origin + '/sign-in');
    const code = /One-time code: (\S+)/.exec(output)[1];
    assert.equal(await browserPage.evaluate(async code => (await fetch('/sign-in/code', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })).status, code), 200, `${name} signs in`);
    return { person, browserPage };
  }

  async function once(park) {
    const run = randomBytes(4).toString('hex');
    const plain = text => text.replaceAll(` ${run}`, '');
    const env = park ? parking : base;
    const { person: member, browserPage: memberPage } = await addPerson(`park-member-${park}`, base);
    const bearer = await signInApp(origin, page);
    const agent = await connectAgent(origin, page, ports, `park-agent-${park}`);
    const app = await browser.newContext({ ignoreHTTPSErrors: true });
    const call = async (method, path, data, headers = {}) => {
      const response = await app.request.fetch(origin + path, { method, data, headers: {
        authorization: `Bearer ${bearer}`, 'harklight-api-version': '2026-12-12', accept: 'application/json',
        'harklight-features': 'shared_messages', ...(method !== 'GET' && { 'idempotency-key': randomUUID() }), ...headers } });
      const text = await response.text();
      return { status: response.status(), body: text ? JSON.parse(text) : null, replayed: response.headers()['idempotent-replayed'] === 'true', etag: response.headers().etag };
    };
    const ok = async (method, path, data, headers) => {
      const answer = await call(method, path, data, headers);
      assert.equal(answer.status, 200, `${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
      return answer.body;
    };
    const asMember = (method, path, data, key) => memberPage.evaluate(async ({ method, path, data, key }) => {
      const response = await fetch(path, { method, headers: { 'content-type': 'application/json', 'harklight-api-version': '2026-12-12',
        'harklight-features': 'shared_messages', ...(method !== 'GET' && { 'idempotency-key': key ?? crypto.randomUUID() }) },
        body: data === undefined ? undefined : JSON.stringify(data) });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null, replayed: response.headers.get('idempotent-replayed') === 'true' };
    }, { method, path, data, key });

    const session = randomUUID();
    const replyUi = { schema: 'attention-client.actions/1', actions: [{ id: 'reply', label: 'Reply', kind: 'text' }] };
    const sent = {};
    const send = async (label, recipients, message = { message_type: 'request', answer_ui: replyUi }) => {
      const answer = await agent.request('POST', '/v2/agent/messages', { sender: 'app:e2e/parking',
        ...(recipients ? { recipients } : { session }), message: { title: `Parked ${label} ${run}`, created_at: Date.now(), ...message } },
        recipients ? { 'harklight-features': 'shared_messages' } : {});
      assert.equal(answer.status, 200, `send ${label}: ${answer.status} ${JSON.stringify(answer.body)}`);
      sent[label] = { id: answer.body.message.item_id, shared: !!recipients };
    };
    const agentReply = async (label, n, extra = {}) => {
      const answer = await agent.request('POST', `/v2/agent/messages/${sent[label].id}/replies`, { text: `${label} reply ${n}`, ...extra },
        sent[label].shared ? { 'harklight-features': 'shared_messages' } : {});
      assert.equal(answer.status, 200, `agent reply ${label} ${n}: ${answer.status} ${JSON.stringify(answer.body)}`);
    };
    const items = async (via = 'app') => {
      const list = via === 'app' ? await ok('GET', '/v2/inbox?limit=200') : (await asMember('GET', '/v2/inbox?limit=200')).body;
      return { list, byLabel: Object.fromEntries(list.items.filter(i => i.message?.title?.endsWith(run)).map(i => [plain(i.message.title).replace('Parked ', ''), i])) };
    };
    const entries = async (id, via = 'app') => {
      const page = via === 'app' ? await ok('GET', `/v2/items/${id}/entries?limit=200`) : (await asMember('GET', `/v2/items/${id}/entries?limit=200`)).body;
      return page.entries.slice().sort((a, b) => a.position - b.position);
    };
    const readThrough = async (label, n, via = 'app') => {
      const item = (await items(via)).byLabel[label];
      const origin = (await entries(item.item_id, via)).filter(e => e.author === 'origin' && e.kind === 'reply');
      const body = { entry_id: origin[n - 1].entry_id };
      if (via === 'app') await ok('PUT', `/v2/items/${item.item_id}/read-position`, body);
      else assert.equal((await asMember('PUT', `/v2/items/${item.item_id}/read-position`, body)).status, 200, `${label}: the member's read`);
    };
    const answer = async label => {
      const item = (await items()).byLabel[label];
      return call('POST', `/v2/items/${item.item_id}/answer`, { request_revision: item.request_revision, comment: `Done with ${label}` });
    };

    // What the person sees of every chat in this run, without run-specific ids and keys.
    const view = async (via = 'app') => {
      const { byLabel } = await items(via);
      const chats = {};
      for (const [label, item] of Object.entries(byLabel).sort()) {
        const all = await entries(item.item_id, via);
        const index = id => (id == null ? null : all.findIndex(e => e.entry_id === id));
        const shown = text => (text == null ? null : text.length > 10000 ? `${text.length} chars sha256 ${createHash('sha256').update(text).digest('hex')}` : plain(text));
        const files = [];
        for (const e of all) for (const file of e.files ?? []) {
          if (via === 'app') {
            const got = await app.request.fetch(`${origin}/v2/files/${file.file_id}`, { headers: { authorization: `Bearer ${bearer}`, 'harklight-features': 'shared_messages' } });
            assert.equal(got.status(), 200, `${label}: download ${file.name}`);
            assert.equal(createHash('sha256').update(await got.body()).digest('hex'), file.sha256, `${label}: ${file.name} bytes`);
          }
          files.push([file.name, file.size, file.sha256]);
        }
        chats[label] = {
          entries: all.map(e => [e.author, e.kind, shown(e.text), e.state ?? null, e.priority?.level ?? null]), files,
          unread: item.chat?.unread_replies ?? 0, read_position: index(item.chat?.read_position), newest: index(item.chat?.last_origin_reply),
          reply_group: item.chat?.reply_group ?? null, reply_level: item.chat?.reply_priority?.level ?? null,
          closed: item.chat?.closed ?? false, terminal: item.terminal?.state ?? null, section: item.rank?.section ?? null };
      }
      const order = Object.entries(byLabel).sort(([, p], [, q]) => (p.rank.key < q.rank.key ? -1 : 1)).map(([label]) => label);
      return { order, chats };
    };

    // Closed and fully read: X, Y, Z and the shared S, for both people. K keeps an unread reply.
    for (const label of ['X', 'Y', 'Z', 'K']) await send(label);
    await send('S', { kind: 'people', people: [owner, member] });
    // Stored files and large content on chats that park: the person's file on X, the agent's file and a
    // reply too large to keep inline on Z.
    const upload = await agent.upload(Buffer.from(`agent attachment ${'z'.repeat(5000)}`), 'agent-notes.txt');
    assert.equal(upload.status, 201, `agent upload: ${upload.status} ${JSON.stringify(upload.body)}`);
    for (const label of ['X', 'Y', 'K', 'S']) { await agentReply(label, 1); await agentReply(label, 2); }
    await agentReply('Z', 1, { file_ids: [upload.body.file_id] });
    await agentReply('Z', 2, { text: `Z reply 2 ${'large '.repeat(450000)}` });
    const personFile = await app.request.fetch(`${origin}/v2/files`, { method: 'POST', data: Buffer.from(`person attachment ${'x'.repeat(5000)}`),
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/octet-stream', 'idempotency-key': randomUUID(),
        'content-disposition': "attachment; filename*=UTF-8''person-notes.txt" } });
    assert.equal(personFile.status(), 201, `person upload: ${personFile.status()} ${await personFile.text()}`);
    const xItem = (await items()).byLabel.X;
    await ok('POST', `/v2/items/${xItem.item_id}/replies`, { text: 'A file for X', file_ids: [(await personFile.json()).file_id] });
    for (const label of ['X', 'Y', 'Z', 'S']) await readThrough(label, 2);
    await readThrough('K', 1);
    await readThrough('S', 2, 'member');
    for (const label of ['Y', 'Z', 'K']) assert.equal((await answer(label)).status, 200, `${label} answered`);

    // Writes whose receipts park: each is sent again later with the same key and must answer as it first did,
    // marked replayed. They are sent before the first parking start.
    const receipts = [];
    const keyed = async (label, via, method, path, data, headers = {}) => {
      const key = randomUUID();
      const send = () => via === 'agent' ? agent.request(method, path, data, { 'idempotency-key': key, ...headers })
        : via === 'member' ? asMember(method, path, data, key) : call(method, path, data, { 'idempotency-key': key, ...headers });
      const first = await send();
      assert.ok(first.status < 300 && !first.replayed, `${label}: ${first.status} ${JSON.stringify(first.body)}`);
      receipts.push({ label, via, send, first, method, path, key });
    };
    await send('F', undefined, { message_type: 'fyi', answer_ui: { schema: 'attention-client.actions/1',
      actions: [{ id: 'seen', label: 'Seen', kind: 'value', value: { acknowledgment: 'seen' } }] } });
    const before0 = (await items()).byLabel;
    await keyed('acknowledge', 'app', 'POST', `/v2/items/${before0.F.item_id}/acknowledge`, {});
    await keyed('reply', 'app', 'POST', `/v2/items/${before0.Y.item_id}/replies`, { text: 'A keyed note on Y' });
    await keyed('answer', 'app', 'POST', `/v2/items/${before0.X.item_id}/answer`, { request_revision: before0.X.request_revision, comment: 'Done with X' });
    const settings = await call('GET', '/v2/settings');
    await keyed('alerts setting', 'app', 'PUT', '/v2/settings/alerts', { alerts: settings.body.settings.alerts === 'all' ? 'important' : 'all' }, { 'if-match': settings.etag });
    await keyed('shared chat reply', 'app', 'POST', `/v2/items/${before0.S.item_id}/replies`, { text: 'A keyed note on S' });
    await keyed('shared answer', 'app', 'POST', `/v2/items/${before0.S.item_id}/answer`, { request_revision: before0.S.request_revision, comment: 'Done with S' });
    await keyed('group', 'app', 'POST', '/v2/groups', { name: `Parked group ${run}` }, { 'harklight-features': 'groups,shared_messages' });
    await keyed('agent reply', 'agent', 'POST', `/v2/agent/messages/${sent.K.id}/replies`, { text: 'K keyed agent reply' });
    const memberS = (await items('member')).byLabel.S;
    await keyed('member reply', 'member', 'POST', `/v2/items/${memberS.item_id}/replies`, { text: 'A keyed note from the member' });
    const replay = async (stage, which = receipts) => {
      const outcome = [];
      for (const write of which) {
        const again = await write.send();
        assert.equal(again.status, write.first.status, `${stage}, ${write.label} again: ${again.status} ${JSON.stringify(again.body)}`);
        assert.equal(again.replayed, true, `${stage}, ${write.label} again: not marked replayed`);
        // The agent reply's replay is compared without its rev, and a changed rev is recorded.
        // An agent write's replay is compared without its rev and message, which it renders as they are now;
        // a change in either is recorded.
        const strip = body => (write.via === 'agent' ? { ...body, rev: undefined, message: undefined } : body);
        assert.deepEqual(strip(again.body), strip(write.first.body), `${stage}, ${write.label} again: a different result`);
        outcome.push([write.label, again.status, again.replayed,
          ...(write.via === 'agent' && again.body?.rev !== write.first.body?.rev ? [`rev ${write.first.body?.rev} then ${again.body?.rev}`] : []),
          ...(write.via === 'agent' && JSON.stringify(again.body?.message) !== JSON.stringify(write.first.body?.message) ? ['message changed'] : [])]);
      }
      return outcome;
    };

    // The agent's side of the chats: what its feed from a saved cursor and a fresh delivery baseline serve,
    // without ids, times, revisions and positions.
    const labelOf = id => Object.entries(sent).find(([, s]) => s.id === id)?.[0] ?? null;
    const scrub = value => (Array.isArray(value) ? value.map(scrub)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
        .filter(([k]) => !/(_id|_ids|_ms|^rev|^position|^token|^next_page|^continuation|^created_at|^session|^thread|^id|_ref)$/.test(k)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, scrub(v)]))
      : typeof value === 'string' ? (value.length > 10000 ? `${value.length} chars sha256 ${createHash('sha256').update(value).digest('hex')}` : plain(value))
      : value);
    const rows = changes => changes.filter(c => labelOf(c.data?.item_id)).map(c => [labelOf(c.data.item_id), c.kind, scrub(c.data)]);
    const agentGet = async path => {
      const answer = await agent.request('GET', path);
      assert.equal(answer.status, 200, `agent ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
      return answer.body;
    };
    const baseline = async (token = null) => {
      const first = token ? { next_page: token } : await agentGet(`/v2/agent/delivery-baseline?session=${session}`);
      const changes = [];
      for (let next = first.next_page; next;) {
        const batch = await agentGet(`/v2/agent/delivery-baseline?session=${session}&page=${encodeURIComponent(next)}`);
        changes.push(...batch.changes);
        next = batch.next_page;
      }
      return { rev: first.rev, token: first.next_page, changes };
    };
    const agentFeed = async (after, feedSession = session) => {
      const changes = [];
      let rev = after;
      for (let more = true; more;) {
        const batch = await agentGet(`/v2/agent/changes?after=${rev}&session=${feedSession}`);
        changes.push(...batch.changes);
        more = batch.more; rev = batch.rev;
      }
      return { rev, changes };
    };
    // The agent confirms what it was served by handing it on, except on Z.
    const confirm = async changes => {
      const confirmed = [];
      for (const c of changes) {
        const label = labelOf(c.data?.item_id);
        if (!label || label === 'Z') continue;
        let path = null;
        if (c.kind === 'entry' && c.data.author === 'person') {
          path = `/v2/agent/messages/${c.data.item_id}/entries/${c.data.entry_id}/receipt`;
          // The agent reports using each file the person attached.
          for (const file of c.data.files ?? []) {
            const used = await agent.request('POST', `/v2/agent/messages/${c.data.item_id}/entries/${c.data.entry_id}/file-use`,
              { file_id: file.file_id, transfer: 'transferred', use: 'used' });
            assert.equal(used.status, 200, `file-use on ${label}: ${used.status} ${JSON.stringify(used.body)}`);
            fileUses.push({ label, item_id: c.data.item_id, entry_id: c.data.entry_id, file });
          }
        }
        else if (c.kind === 'message' && c.data.terminal) path = `/v2/agent/messages/${c.data.item_id}/receipt`;
        if (!path) continue;
        const answer = await agent.request('POST', path, { outcome: 'handed' });
        assert.equal(answer.status, 200, `confirm ${label} ${c.kind}: ${answer.status} ${JSON.stringify(answer.body)}`);
        confirmed.push([label, c.kind]);
      }
      return confirmed;
    };
    // The file-use reports and the files they name, as the agent reads them back.
    const fileUses = [];
    const fileUseBack = async stage => {
      const back = [];
      for (const use of fileUses) {
        const page = await agentGet(`/v2/agent/messages/${use.item_id}/entries?limit=200`);
        const entry = page.entries.find(e => e.entry_id === use.entry_id);
        const report = entry?.delivery?.file_uses?.find(u => u.file_id === use.file.file_id);
        const expect = use.expect === undefined ? { transfer: 'transferred', use: 'used' } : use.expect;
        if (expect) assert.deepEqual(report && Object.fromEntries(Object.keys(expect).map(k => [k, report[k]])), expect, `${stage}: the file-use report on ${use.label}`);
        const bytes = await agent.download(use.file.file_id);
        assert.equal(bytes.status, 200, `${stage}: the agent downloads ${use.file.name}`);
        assert.equal(createHash('sha256').update(bytes.body).digest('hex'), use.file.sha256, `${stage}: ${use.file.name} bytes`);
        back.push([use.label, use.file.name, report?.transfer ?? null, report?.use ?? null]);
      }
      return back;
    };
    const agentSide = async cursor => ({ feed: rows((await agentFeed(cursor)).changes), baseline: rows((await baseline()).changes) });

    const result = {};
    // P, in a conversation of its own: a person's turn with a file on a chat with no agent reply. The agent takes
    // the turn from its feed, hands it on and reports using the file; then the person answers, so the next start
    // with parking on leaves the chat on disk.
    const pSession = randomUUID();
    const pSent = await agent.request('POST', '/v2/agent/messages', { sender: 'app:e2e/parking', session: pSession,
      message: { title: `Parked P ${run}`, created_at: Date.now(), message_type: 'request', answer_ui: replyUi } });
    assert.equal(pSent.status, 200, `send P: ${pSent.status} ${JSON.stringify(pSent.body)}`);
    sent.P = { id: pSent.body.message.item_id, shared: false };
    // Two files on P's turn: the agent reports one as used only and the other as transferred only.
    const pFiles = [];
    for (const name of ['p-notes.txt', 'p-copy.txt']) {
      const upload = await app.request.fetch(`${origin}/v2/files`, { method: 'POST', data: Buffer.from(`${name} for P ${'p'.repeat(3000)}`),
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/octet-stream', 'idempotency-key': randomUUID(),
          'content-disposition': `attachment; filename*=UTF-8''${name}` } });
      assert.equal(upload.status(), 201, `P upload ${name}: ${upload.status()}`);
      pFiles.push((await upload.json()).file_id);
    }
    await ok('POST', `/v2/items/${sent.P.id}/replies`, { text: 'Files for P', file_ids: pFiles });
    const pTurn = (await agentFeed(0, pSession)).changes.find(c => c.kind === 'entry' && c.data.item_id === sent.P.id && c.data.author === 'person');
    assert.equal(pTurn?.data.files?.length, 2, 'the agent feed serves P\'s turn with its two files');
    const pPath = `/v2/agent/messages/${sent.P.id}/entries/${pTurn.data.entry_id}`;
    const pHanded = await agent.request('POST', `${pPath}/receipt`, { outcome: 'handed' });
    assert.equal(pHanded.status, 200, `P receipt: ${pHanded.status} ${JSON.stringify(pHanded.body)}`);
    const byName = Object.fromEntries(pTurn.data.files.map(f => [f.name, f]));
    for (const [name, report, expect] of [
      ['p-notes.txt', { use: 'used' }, { transfer: undefined, use: 'used' }],
      ['p-copy.txt', { transfer: 'transferred' }, { transfer: 'transferred', use: undefined }]]) {
      const answer = await agent.request('POST', `${pPath}/file-use`, { file_id: byName[name].file_id, ...report });
      assert.equal(answer.status, 200, `P file-use ${name}: ${answer.status} ${JSON.stringify(answer.body)}`);
      // A report with only a use, or only a transfer, must read back on the turn as given.
      fileUses.push({ label: 'P', item_id: sent.P.id, entry_id: pTurn.data.entry_id, file: byName[name], expect });
    }
    await fileUseBack('right after the reports');
    assert.equal((await answer('P')).status, 200, 'P answered');

    const served = await baseline();
    const cursor = served.rev;
    result.agent_first = { baseline: rows(served.changes), confirmed: await confirm(served.changes) };
    assert.ok(served.changes.some(c => labelOf(c.data?.item_id) === 'Z'), 'the first baseline serves Z');
    // The agent goes away; its chats park and the Server restarts.
    await restart(env);
    result.replayed_after_park = await replay('after the first parking start');
    assert.ok(fileUses.length > 0, 'the agent reported using no file');
    result.file_uses_after_park = await fileUseBack('after the first parking start');
    // It comes back with its old cursor and asks for a fresh baseline, which serves nothing it confirmed. Retrying
    // its first baseline page still serves Z, which it never confirmed.
    result.agent_after_park = await agentSide(cursor);
    const freshLabels = result.agent_after_park.baseline.map(([label]) => label).filter(label => label !== 'Z');
    assert.deepEqual(freshLabels, [], `after parking a fresh baseline serves confirmed chats ${JSON.stringify(freshLabels)}`);
    result.agent_retry_after_park = rows((await baseline(served.token)).changes);
    assert.ok(result.agent_retry_after_park.some(([label]) => label === 'Z'), 'after parking, a retry of the first baseline page does not serve Z');
    const parkedCursor = (await agentFeed(cursor)).rev;
    result.parked = { app: await view(), member: await view('member') };
    const { list: before } = await items();
    const continuation = before.continuation ? { 'harklight-continuation': before.continuation } : {};

    // Reads stayed what they were; now writes to the chats.
    const x = (await items()).byLabel.X;
    await ok('POST', `/v2/items/${x.item_id}/replies`, { text: 'A late word on X' });
    await agentReply('Y', 3);
    // Large content added late to a parked chat that had none.
    const lateLarge = `X reply 3 ${'late large '.repeat(250000)}`;
    await agentReply('X', 3, { text: lateLarge });
    const wholeOnX = async stage => {
      const text = (await entries((await items()).byLabel.X.item_id)).find(e => e.text?.startsWith('X reply 3'))?.text;
      assert.equal(text?.length, lateLarge.length, `${stage}: X's late large reply length`);
      assert.ok(text === lateLarge, `${stage}: X's late large reply differs`);
    };
    await wholeOnX('after writing it');
    // The agent replies and reports a result on parked chats, by key, and confirms what it is served next.
    await keyed('agent reply on a parked chat', 'agent', 'POST', `/v2/agent/messages/${sent.Y.id}/replies`, { text: 'Y keyed agent reply' });
    await keyed('agent result on a parked chat', 'agent', 'POST', `/v2/agent/messages/${sent.Y.id}/result`, { status: 'applied' });
    const again = await answer('X');
    result.answer_again = [again.status, again.body?.error ?? null];
    await readThrough('Z', 1);
    const s = (await items('member')).byLabel.S;
    assert.equal((await asMember('POST', `/v2/items/${s.item_id}/replies`, { text: 'A late word on S' })).status, 200, 'the member replies on S');
    result.written = { app: await view(), member: await view('member') };
    const late = await agentFeed(parkedCursor);
    result.agent_late = { feed: rows(late.changes), confirmed: await confirm(late.changes) };
    result.agent_written = await agentSide(cursor);

    // The change feed from before the writes brings each written chat once per change, as the writes made them.
    const changed = {};
    for (let after = before.rev, more = true; more;) {
      const batch = await ok('GET', `/v2/changes?after=${after}`, undefined, continuation);
      for (const change of batch.changes)
        if (change.kind === 'item' && change.data?.message?.title?.endsWith(run)) {
          const label = plain(change.data.message.title).replace('Parked ', '');
          changed[label] = [(changed[label]?.[0] ?? 0) + 1, change.data.chat?.unread_replies ?? 0];
        }
      more = batch.more; after = batch.rev;
    }
    result.feed = Object.fromEntries(Object.entries(changed).sort());
    for (const [label, [, unread]] of Object.entries(changed))
      assert.equal(unread, result.written.app.chats[label].unread, `${label}: the feed's last unread count`);

    // A restart parks what is due again and loses nothing.
    await restart(env);
    assert.deepEqual({ app: await view(), member: await view('member') }, result.written, 'after a restart the chats differ');
    result.agent_after_restart = await agentSide(cursor);
    result.replayed_after_restart = await replay('after a restart that skips parked receipts');
    // Another body under a used key is refused.
    const conflicted = [];
    for (const label of ['reply', 'shared chat reply', 'group', 'agent reply']) {
      const write = receipts.find(w => w.label === label);
      const other = write.via === 'agent'
        ? await agent.request(write.method, write.path, { text: 'another body' }, { 'idempotency-key': write.key })
        : await call(write.method, write.path, label === 'group' ? { name: `Other group ${run}` } : { text: 'another body' },
          { 'idempotency-key': write.key, ...(label === 'group' && { 'harklight-features': 'groups,shared_messages' }) });
      assert.equal(other.status, 409, `${label} with another body: ${other.status} ${JSON.stringify(other.body)}`);
      conflicted.push([label, other.status, other.body?.error ?? null]);
    }
    result.conflicts = conflicted;

    // Deleting an account whose chats are parked.
    for (const operation of ['lock', 'delete']) {
      const response = await page.request.post(`${origin}/people/${member}/${operation}`, { form: { confirm: operation }, headers: { origin } });
      assert.ok(response.status() < 400, `${operation} the member: ${response.status()}`);
    }
    assert.equal((await asMember('GET', '/v2/me')).status, 401, 'the deleted member is signed out');
    await wholeOnX('after a restart');
    result.file_uses_after_restart = await fileUseBack('after a restart');
    result.deleted = await view();
    result.agent_deleted = await agentSide(cursor);
    await restart(env);
    assert.deepEqual(await view(), result.deleted, 'after deleting the member and a restart the chats differ');
    assert.deepEqual(await agentSide(cursor), result.agent_deleted, 'after a restart the agent is served something else');
    result.replayed_after_deletion = await replay('after deleting an account with parked receipts', receipts.filter(w => w.via !== 'member'));
    // A start with parking off after one with it on.
    await restart(base);
    assert.deepEqual(await view(), result.deleted, 'a start with parking off after one with it on changed the chats');
    await wholeOnX('after a start with parking off');
    assert.deepEqual(await fileUseBack('after a start with parking off'), result.file_uses_after_park, 'a start with parking off changed the file-use reports');
    assert.deepEqual(await agentSide(cursor), result.agent_deleted, 'a start with parking off serves the agent something else');
    assert.equal(server.exitCode, null);
    await app.close();
    await memberPage.context().close();
    return result;
  }

  const entry = setupRows.length;
  await scenario('SH-09 With closed chats and write receipts parked, and skipped at start, reads, stored files and large content, keyed writes replayed by their keys, a late person or agent reply, a repeated answer, a read position moved back, the change feed, restarts and deleting an account give the same chats as with parking off', async () => {
    const off = await once(false);
    const on = await once(true);
    writeFileSync(join(out, 'chat-parking.json'), JSON.stringify({ off, on }, null, 2));
    setupRows[entry].evidence = 'chat-parking.json';
    assert.deepEqual(on, off, 'parking changed what a person sees');
    return 'Five answered chats (three fully read, one with an unread reply, one shared with a second person) went through the same steps with parking off and on: ' +
      'reads after the first park, a late person reply, an agent reply, a repeated answer refused as ' + JSON.stringify(off.answer_again) +
      ', a read position moved back, the member\'s late shared reply, the change feed from before the writes, two restarts, deleting the second person, a restart and then a start with parking off. Nine keyed writes (acknowledge, reply, answer, alerts setting, shared chat reply and answer, group, an agent reply by operation id, the member\'s reply) replayed marked replayed after the first parking start, after a restart and after the deletion, and other bodies under used keys were refused. Files on parked chats downloaded intact after every restart, and a 2.7 MB agent reply read back whole. ' +
      'Both gave identical entries, read positions, unread counts, reply rows, order and feed changes.';
  }, ['chat', 'inbox', 'shared-groups', 'enroll']);

  if (!parksByDefault) {
    setupRows.push({ name: 'SH-10 A Server started without the parking setting parks closed chats', areas: ['chat', 'inbox'],
      status: 'not_run', detail: 'Inapplicable: closed chats park by default from Server v0.2.105.', duration_ms: 0, evidence: null, stands_in: [] });
    return;
  }
  // A packaged Server started without ATTENTION_SERVER_PARK_CLOSED_CHATS: a closed, fully read chat with a lot of
  // history stays out of its memory, and still reads back as it did with the opt-out. Parking is invisible to
  // people and agents, so its memory is what shows it: the same store must come up much smaller.
  const { ATTENTION_SERVER_PARK_CLOSED_CHATS: _optOut, ...unset } = base;
  const defaults = { ...unset, ATTENTION_SERVER_PARK_CLOSED_CHATS_AFTER_MS: '0' };
  const replies = 32;
  const replyChars = 1000000;
  await scenario('SH-10 A Server started without the parking setting keeps a closed, fully read chat out of memory, and the chat reads back as it does with parking opted out', async () => {
    assert.equal(process.env.ATTENTION_SERVER_PARK_CLOSED_CHATS, undefined, 'the journey itself must not set the parking setting');
    await restart(base);
    const run = randomBytes(4).toString('hex');
    const bearer = await signInApp(origin, page);
    const agent = await connectAgent(origin, page, ports, 'default-park-agent');
    const app = await browser.newContext({ ignoreHTTPSErrors: true });
    const ok = async (method, path, data) => {
      const response = await app.request.fetch(origin + path, { method, data, headers: {
        authorization: `Bearer ${bearer}`, 'harklight-api-version': '2026-12-12', accept: 'application/json',
        ...(method !== 'GET' && { 'idempotency-key': randomUUID() }) } });
      const text = await response.text();
      assert.equal(response.status(), 200, `${method} ${path}: ${response.status()} ${text.slice(0, 500)}`);
      return text ? JSON.parse(text) : null;
    };
    const agentOk = async (method, path, data) => {
      const answer = await agent.request(method, path, data);
      assert.equal(answer.status, 200, `agent ${method} ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 500)}`);
      return answer.body;
    };
    const session = randomUUID();
    const title = `Long closed chat ${run}`;
    const id = (await agentOk('POST', '/v2/agent/messages', { sender: 'app:e2e/default-parking', session, message: { title, created_at: Date.now(),
      message_type: 'request', answer_ui: { schema: 'attention-client.actions/1', actions: [{ id: 'reply', label: 'Reply', kind: 'text' }] } } })).message.item_id;
    // Each reply is kept inline (under the Server's 2 MiB large-content limit), so the chat's history is held in memory unless it parks.
    const hashes = [];
    for (let n = 0; n < replies; n += 1) {
      const text = `reply ${n} ${randomBytes(replyChars / 2).toString('hex')}`;
      hashes.push(createHash('sha256').update(text).digest('hex'));
      await agentOk('POST', `/v2/agent/messages/${id}/replies`, { text });
    }
    await ok('POST', `/v2/items/${id}/replies`, { text: 'Thanks, all read' });
    const view = async () => {
      const item = (await ok('GET', '/v2/inbox?limit=200')).items.find(i => i.item_id === id);
      assert.ok(item, `${title} is not in the inbox`);
      const all = (await ok('GET', `/v2/items/${id}/entries?limit=200`)).entries.slice().sort((a, b) => a.position - b.position);
      return { entries: all.map(e => [e.author, e.kind, e.text?.length > 10000 ? createHash('sha256').update(e.text).digest('hex') : e.text]),
        unread: item.chat?.unread_replies ?? 0, closed: item.chat?.closed ?? false, terminal: item.terminal?.state ?? null };
    };
    const replyEntries = (await ok('GET', `/v2/items/${id}/entries?limit=200`)).entries.filter(e => e.author === 'origin' && e.kind === 'reply')
      .sort((a, b) => a.position - b.position);
    assert.equal(replyEntries.length, replies, 'every agent reply is on the chat');
    await ok('PUT', `/v2/items/${id}/read-position`, { entry_id: replyEntries.at(-1).entry_id });
    const item = (await ok('GET', '/v2/inbox?limit=200')).items.find(i => i.item_id === id);
    await ok('POST', `/v2/items/${id}/answer`, { request_revision: item.request_revision, comment: 'Done' });
    // The agent confirms the person's turn and the answer, so its copy of the chat can leave memory too.
    for (let after = 0, more = true; more;) {
      const batch = await agentOk('GET', `/v2/agent/changes?after=${after}&session=${session}`);
      for (const c of batch.changes) {
        if (c.data?.item_id !== id) continue;
        if (c.kind === 'entry' && c.data.author === 'person') await agentOk('POST', `/v2/agent/messages/${id}/entries/${c.data.entry_id}/receipt`, { outcome: 'handed' });
        else if (c.kind === 'message' && c.data.terminal) await agentOk('POST', `/v2/agent/messages/${id}/receipt`, { outcome: 'handed' });
      }
      more = batch.more; after = batch.rev;
    }
    const written = await view();
    assert.deepEqual(written.entries.filter(e => e[0] === 'origin' && e[1] === 'reply').map(e => e[2]), hashes, 'the replies read back as written');
    assert.equal(written.unread, 0, 'every agent reply is read');
    assert.ok(written.terminal, 'the request is answered');

    // The same store, started with parking opted out and then without the setting.
    await restart(base);
    const optedOutMiB = serverRssMiB();
    const optedOut = await view();
    assert.deepEqual(optedOut, written, 'with parking opted out the chat reads back differently after a restart');
    await restart(defaults);
    const defaultMiB = serverRssMiB();
    const byDefault = await view();
    assert.deepEqual(byDefault, written, 'started without the parking setting, the closed chat reads back differently');
    // A person's late reply on the parked chat keeps its history, and so does another start without the setting.
    await ok('POST', `/v2/items/${id}/replies`, { text: 'One more note' });
    assert.deepEqual((await view()).entries.slice(0, -1), written.entries, 'a late reply on the parked chat changed its history');
    await restart(defaults);
    assert.deepEqual((await view()).entries.slice(0, -1), written.entries, 'after a restart without the setting the chat history changed');
    const historyMiB = Math.round(replies * replyChars / 1048576);
    writeFileSync(join(out, 'chat-parking-default.json'), JSON.stringify({ replies, reply_chars: replyChars, opted_out_rss_mib: optedOutMiB, default_rss_mib: defaultMiB }, null, 2));
    setupRows.at(-1).evidence = 'chat-parking-default.json';
    // Only about a quarter of the chat's own bytes is asked for, so allocator noise cannot decide the result.
    assert.ok(optedOutMiB - defaultMiB >= historyMiB / 4,
      `started without the setting the Server holds ${defaultMiB} MiB, with parking opted out ${optedOutMiB} MiB, for a closed chat of ${historyMiB} MiB: it did not park`);
    await app.close();
    return `A closed, fully read chat of ${replies} agent replies (${historyMiB} MiB) read back the same after a start with ATTENTION_SERVER_PARK_CLOSED_CHATS=0 ` +
      `and after a start without the setting, before and after a late person reply and another restart. Resident memory after start: ${optedOutMiB} MiB opted out, ${defaultMiB} MiB without the setting.`;
  }, ['chat', 'inbox']);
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
async function connectAgent(origin, page, [devicePort, enrollPort], name = 'agent') {
  const key = join(root, `${name}.key`), cert = join(root, `${name}.pem`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=agent'], { stdio: 'pipe' });
  const call = (options, body) => new Promise((done, fail) => {
    const request = https.request({ host: 'localhost', agent: false, rejectUnauthorized: false, ...options }, response => {
      const parts = [];
      response.on('data', part => { parts.push(part); });
      response.on('end', () => { const bytes = Buffer.concat(parts); done({ status: response.statusCode, text: bytes.toString('utf8'), bytes, headers: response.headers }); });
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
  const status = async () => (await call({ port: devicePort, path: '/v2/inbox', key: readFileSync(key), cert: readFileSync(cert) })).status;
  // The agent's own HTTP client: every POST carries a fresh Idempotency-Key.
  status.request = async (method, path, data, headers = {}) => {
    const body = data === undefined ? '' : JSON.stringify(data);
    const answer = await call({ port: devicePort, path, method, key: readFileSync(key), cert: readFileSync(cert),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        ...(method === 'POST' && { 'idempotency-key': randomUUID() }), ...headers } }, body);
    return { status: answer.status, body: answer.text ? JSON.parse(answer.text) : null, replayed: answer.headers?.['idempotent-replayed'] === 'true' };
  };
  // Raw bytes, as a file upload is sent.
  status.upload = async (bytes, name) => {
    const answer = await call({ port: devicePort, path: '/v2/files', method: 'POST', key: readFileSync(key), cert: readFileSync(cert),
      headers: { 'content-type': 'application/octet-stream', 'content-length': bytes.length, 'idempotency-key': randomUUID(),
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } }, bytes);
    return { status: answer.status, body: answer.text ? JSON.parse(answer.text) : null };
  };
  // A stored file's bytes.
  status.download = async fileId => {
    const answer = await call({ port: devicePort, path: `/v2/files/${fileId}`, method: 'GET', key: readFileSync(key), cert: readFileSync(cert) });
    return { status: answer.status, body: answer.bytes };
  };
  return status;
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

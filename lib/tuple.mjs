// Resolve a run's tuple and its legs.
//
// Reads from the environment (as the e2e workflow passes its inputs):
//   CANDIDATE  part=build pairs, comma-separated (server=v0.2.47,agent=v0.2.18). Empty: everything current.
//   SELECT     full, all, or comma-separated C3 area names. Default full.
//   CHANGE     the pull request or commit range the run is for (recorded in the report).
//   FLAG       the feature flag the run is for (recorded in the report).
// Writes <out>/tuple.json and prints the legs as one JSON line (the workflow's matrix).
//
// Usage: node lib/tuple.mjs <out dir>
import fs from 'node:fs';
import { resolve as resolveWindow, REPOSITORIES } from './window.mjs';

const ORG = 'clickety-clacks';
const PARTS = ['server', 'agent', 'web', 'app', 'hosted', 'tightbeam', 'pack'];
const RELEASED = ['server', 'agent', 'tightbeam', 'pack'];

// The Linux legs. Each runs one suite from its own repository. `entry` is the file whose presence means the
// suite exists at a ref. Legs with an `adapter` run an existing check through suites/<adapter>/run in this
// repository and bring up their own Servers, so the runner starts no stack for them (`stack: false`).
export const LEGS = [
  { leg: 'agent', suite: 'agent', repository: 'harklight-agent', part: 'agent', runs_on: 'ubuntu-24.04',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent'] },
  { leg: 'web', suite: 'web', repository: 'harklight-web', part: 'web', runs_on: 'ubuntu-24.04',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'web'] },
  // The Server's release history check: 0.1.49 -> 0.2.16 -> the Server under test, then the bundled Web
  // reads the upgraded history.
  { leg: 'upgrade', suite: 'upgrade', repository: 'harklight-server', part: 'server', runs_on: 'ubuntu-24.04',
    entry: 'scripts/history-continuity/connected-web.sh', adapter: 'upgrade', stack: false, exercises: ['server', 'web'] },
  // Tightbeam's named compatibility scenarios (compat/harklight), owned by Tightbeam.
  { leg: 'tightbeam', suite: 'tightbeam', repository: 'tightbeam', part: 'tightbeam', runs_on: 'ubuntu-24.04',
    entry: 'compat/harklight/run.sh', adapter: 'tightbeam', stack: false, exercises: ['server', 'agent', 'tightbeam'] },
  // The Mac legs, one standard Mac runner each. The Server is built on the runner from the commit of the Server
  // under test (release packages are Linux builds); the Agent is its macOS build. The app suite builds the app
  // for the simulator itself.
  { leg: 'app-lib', suite: 'app-lib', repository: 'harklight-app', part: 'app', runs_on: 'xcode-27',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'app'] },
  { leg: 'ios-iphone', suite: 'ios-iphone', repository: 'harklight-app', part: 'app', runs_on: 'xcode-27',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'app'] },
  { leg: 'ios-ipad', suite: 'ios-ipad', repository: 'harklight-app', part: 'app', runs_on: 'xcode-27',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'app'] },
];

async function gh(path, { allow404 = false } = {}) {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'harklight-e2e-tuple',
      ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
  });
  if (allow404 && response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub ${path} returned HTTP ${response.status}.`);
  return response.json();
}

export function parseCandidate(text) {
  const out = {};
  for (const pair of (text ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const at = pair.indexOf('=');
    if (at < 1) throw new Error(`Candidate "${pair}" is not part=build.`);
    const part = pair.slice(0, at).trim(), build = pair.slice(at + 1).trim();
    if (!PARTS.includes(part)) throw new Error(`Unknown part "${part}". Parts: ${PARTS.join(', ')}.`);
    out[part] = build;
  }
  return out;
}

async function commitOf(repository, ref) {
  const commit = await gh(`repos/${ORG}/${repository}/commits/${encodeURIComponent(ref)}`);
  return commit.sha;
}

/** The Web commit bundled in a Server (tag or commit), from the Server's own manifest at that ref. */
async function bundledWeb(serverRef) {
  const file = await gh(`repos/${ORG}/harklight-server/contents/priv/harklight-web/manifest.json?ref=${encodeURIComponent(serverRef)}`, { allow404: true });
  if (!file) return null;
  return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')).source_commit ?? null;
}

async function resolvePart(part, build, parts = {}) {
  const repository = `harklight-${part}`;
  if (RELEASED.includes(part)) {
    // The tag's commit: Mac legs build the Server from it.
    const withCommit = async r => (part === 'server' ? { ...r, commit: await commitOf('harklight-server', r.tag) } : r);
    if (!build || build === 'current') {
      const current = (await resolveWindow(part)).at(-1);
      return withCommit({ source: 'release', candidate: false, tag: current.tag, version: current.version });
    }
    if (build === 'previous') {
      const [previous] = await resolveWindow(part);
      return withCommit({ source: 'release', candidate: false, tag: previous.tag, version: previous.version });
    }
    const release = await gh(`repos/${REPOSITORIES[part]}/releases/tags/${encodeURIComponent(build)}`, { allow404: true });
    if (release) {
      return withCommit({ source: release.prerelease ? 'prerelease' : 'release', candidate: true, tag: release.tag_name,
        version: release.tag_name.replace(/^v/, '').replace(/\+.*$/, '') });
    }
    // Not a published tag: for the Server, a commit (branch, tag or sha) that the run builds itself.
    if (part === 'server') {
      const commit = await commitOf('harklight-server', build);
      const file = await gh(`repos/${ORG}/harklight-server/contents/scripts/build-package.sh?ref=${commit}`);
      const version = /^version=(\S+)$/m.exec(Buffer.from(file.content, 'base64').toString('utf8'))?.[1] ?? null;
      return { source: 'commit', candidate: true, ref: build, commit, version };
    }
    throw new Error(`${part} ${build}: no release or pre-release with that tag. This runner takes ${part} as a published tag.`);
  }
  if (part === 'web') {
    if (!build || build === 'current' || build === 'bundled') {
      // The Web inside the Server under test; its tests come from that commit.
      const serverRef = parts.server?.tag ?? parts.server?.commit ?? null;
      const commit = serverRef ? await bundledWeb(serverRef) : null;
      return { source: 'bundled', candidate: false, commit, bundled_in: serverRef };
    }
    return { source: 'commit', candidate: true, ref: build, commit: await commitOf('harklight-web', build) };
  }
  if (part === 'app') {
    if (!build || build === 'current') {
      const [current] = await resolveWindow('app');
      return { source: 'public-testflight', candidate: false, commit: current.commit };
    }
    return { source: 'commit', candidate: true, ref: build, commit: await commitOf('harklight-app', build) };
  }
  // Hosted is private; its own leg resolves it. The public run only records what was asked.
  return build ? { source: 'commit', candidate: true, ref: build } : { source: 'private-leg', candidate: false };
}

/**
 * The ref a leg's tests come from: the driver's own version when it carries the leg's entry point, otherwise
 * the first fallback ref that does (main by default), otherwise main (the leg then reports absent).
 */
async function suiteRef(leg, parts) {
  const has = async ref => Boolean(await gh(`repos/${ORG}/${leg.repository}/contents/${leg.entry}?ref=${encodeURIComponent(ref)}`, { allow404: true }));
  const p = parts[leg.part];
  const own = p.tag ?? p.commit;
  if (own && await has(own)) return { suite_ref: own, suite_ref_reason: `the ${leg.part} under test` };
  for (const ref of leg.fallback_refs ?? ['main']) {
    if (await has(ref)) return { suite_ref: ref, suite_ref_reason: own ? `${own} has no ${leg.entry}; using ${ref}` : ref };
  }
  return { suite_ref: 'main', suite_ref_reason: `no ref has ${leg.entry} yet` };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').at(-1))) {
  const out = process.argv[2];
  if (!out) { process.stderr.write('Usage: node lib/tuple.mjs <out dir>\n'); process.exit(2); }
  const select = (process.env.SELECT || 'full').trim();
  const candidate = parseCandidate(process.env.CANDIDATE);
  const parts = {};
  for (const part of PARTS) parts[part] = { ...(await resolvePart(part, candidate[part], parts)), requested: candidate[part] ?? null };
  const legs = [];
  for (const leg of LEGS) {
    const def = { ...leg, ...(await suiteRef(leg, parts)) };
    // The upgrade check drives the Web bundled in the Server; a Web candidate is not part of that leg.
    if (def.leg === 'upgrade' && parts.web.source !== 'bundled') def.exercises = def.exercises.filter(p => p !== 'web');
    // The app suite builds the app from its own checkout. When that checkout is not the app under test (the app
    // commit has no e2e/run yet, so main is used), the app under test was never built: say so, and don't count it.
    if (def.part === 'app' && def.suite_ref !== parts.app.commit) {
      def.exercises = def.exercises.filter(p => p !== 'app');
      def.note = `the app was built from harklight-app ${def.suite_ref}, not the app under test`;
    }
    legs.push(def);
  }
  const tuple = {
    schema: 1,
    kind: select === 'full' ? 'full' : select === 'all' ? 'all' : 'targeted',
    select,
    suite_select: select === 'full' ? 'all' : select,
    change: process.env.CHANGE || null,
    flag: process.env.FLAG || null,
    parts,
    legs,
    resolved_at: new Date().toISOString(),
  };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(`${out}/tuple.json`, `${JSON.stringify(tuple, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(legs)}\n`);
}

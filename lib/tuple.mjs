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

// The Linux legs. Each runs one suite from its own repository against its own stack.
export const LEGS = [
  { leg: 'agent', suite: 'agent', repository: 'harklight-agent', part: 'agent', runs_on: 'ubuntu-24.04', exercises: ['server', 'agent', 'web'] },
  { leg: 'web', suite: 'web', repository: 'harklight-web', part: 'web', runs_on: 'ubuntu-24.04', exercises: ['server', 'agent', 'web'] },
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

/** The Web commit bundled in a Server release, from the Server's own manifest at that tag. */
async function bundledWeb(serverTag) {
  const file = await gh(`repos/${ORG}/harklight-server/contents/priv/harklight-web/manifest.json?ref=${encodeURIComponent(serverTag)}`, { allow404: true });
  if (!file) return null;
  return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')).source_commit ?? null;
}

async function resolvePart(part, build, parts = {}) {
  const repository = `harklight-${part}`;
  if (RELEASED.includes(part)) {
    if (!build || build === 'current') {
      const current = (await resolveWindow(part)).at(-1);
      return { source: 'release', candidate: false, tag: current.tag, version: current.version };
    }
    if (build === 'previous') {
      const [previous] = await resolveWindow(part);
      return { source: 'release', candidate: false, tag: previous.tag, version: previous.version };
    }
    const release = await gh(`repos/${REPOSITORIES[part]}/releases/tags/${encodeURIComponent(build)}`, { allow404: true });
    if (release) {
      return { source: release.prerelease ? 'prerelease' : 'release', candidate: true, tag: release.tag_name,
        version: release.tag_name.replace(/^v/, '').replace(/\+.*$/, '') };
    }
    throw new Error(`${part} ${build}: no release or pre-release with that tag. This runner takes ${part} as a published tag.`);
  }
  if (part === 'web') {
    if (!build || build === 'current' || build === 'bundled') {
      // The Web inside the Server under test; its tests come from that commit.
      const commit = parts.server?.tag ? await bundledWeb(parts.server.tag) : null;
      return { source: 'bundled', candidate: false, commit, bundled_in: parts.server?.tag ?? null };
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

/** The commit a leg's tests come from: the driver's own version when it carries e2e/run, otherwise main. */
async function suiteRef(leg, parts) {
  const p = parts[leg.part];
  const own = p.tag ?? p.commit;
  if (own) {
    const entry = await gh(`repos/${ORG}/${leg.repository}/contents/e2e/run?ref=${encodeURIComponent(own)}`, { allow404: true });
    if (entry) return { suite_ref: own, suite_ref_reason: `the ${leg.part} under test` };
  }
  return { suite_ref: 'main', suite_ref_reason: own ? `${own} has no e2e/run; using main` : 'main' };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').at(-1))) {
  const out = process.argv[2];
  if (!out) { process.stderr.write('Usage: node lib/tuple.mjs <out dir>\n'); process.exit(2); }
  const select = (process.env.SELECT || 'full').trim();
  const candidate = parseCandidate(process.env.CANDIDATE);
  const parts = {};
  for (const part of PARTS) parts[part] = { ...(await resolvePart(part, candidate[part], parts)), requested: candidate[part] ?? null };
  // Mark what no leg in this run exercises, so a green run never names a build it did not test.
  const exercised = new Set(LEGS.flatMap(leg => leg.exercises));
  for (const part of PARTS) parts[part].exercised = exercised.has(part);
  const legs = [];
  for (const leg of LEGS) legs.push({ ...leg, ...(await suiteRef(leg, parts)) });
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

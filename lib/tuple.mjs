// Resolve a run's tuple and its legs.
//
// Reads from the environment (as the e2e workflow passes its inputs):
//   CANDIDATE  part=build pairs, comma-separated (server=v0.2.47,agent=v0.2.18). Empty: everything current.
//   BASELINE   pinned defaults for a prerelease run, in the same format as CANDIDATE.
//   SELECT     full, prerelease (full without standalone device suites), all, or comma-separated C3 areas.
//   CHANGE     the pull request or commit range the run is for (recorded in the report).
//   FLAG       the feature flag the run is for (recorded in the report).
//   HOSTED_SERVER  the Server tag Hosted production runs (lib/full-run.sh reads it from the private repository),
//                  for the Web's cell B. Empty: that cell does not run.
// Writes <out>/tuple.json and prints the legs as one JSON line (the workflow's matrix).
//
// Usage: node lib/tuple.mjs <out dir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve as resolveWindow, releaseBelow, REPOSITORIES } from './window.mjs';

const ORG = 'clickety-clacks';
const PARTS = ['server', 'agent', 'web', 'app', 'hosted', 'tightbeam', 'pack'];
const RELEASED = ['server', 'agent', 'tightbeam', 'pack'];

// The Linux legs. Each runs one suite from its own repository. `entry` is the file whose presence means the
// suite exists at a ref. Legs with an `adapter` run an existing check through suites/<adapter>/run in this
// repository and bring up their own Servers, so the runner starts no stack for them (`stack: false`).
export const LEGS = [
  { leg: 'agent', suite: 'agent', repository: 'harklight-agent', part: 'agent', runs_on: 'ubuntu-24.04',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent'] },
  // A browser signs in on this leg: its Server runs with durable sign-in (S1), which real installs move to and which
  // keeps a browser signed in across a Server restart. The fixture keeps the setting through `stack upgrade`.
  // S1 refuses the one-use link, so leg.sh sets it only when the fixture can make a sign-in code.
  { leg: 'web', suite: 'web', repository: 'harklight-web', part: 'web', runs_on: 'ubuntu-24.04',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'web'], server_env: ['ATTENTION_SERVER_SIGN_IN_S1=1'] },
  // The Server's release history check: 0.1.49 -> 0.2.16 -> the Server under test, then the bundled Web
  // reads the upgraded history.
  { leg: 'upgrade', suite: 'upgrade', repository: 'harklight-server', part: 'server', runs_on: 'ubuntu-24.04',
    entry: 'scripts/history-continuity/connected-web.sh', adapter: 'upgrade', stack: false, exercises: ['server', 'web'] },
  // The Server's guidance check: agent-facing Server code changed without its guidance (e2e/guidance-check).
  { leg: 'guidance', suite: 'guidance', repository: 'harklight-server', part: 'server', runs_on: 'ubuntu-24.04',
    entry: 'e2e/guidance-check', adapter: 'guidance', stack: false, exercises: ['server'] },
  // Tightbeam's named compatibility scenarios (compat/harklight), owned by Tightbeam.
  { leg: 'tightbeam', suite: 'tightbeam', repository: 'tightbeam', part: 'tightbeam', runs_on: 'ubuntu-24.04',
    entry: 'compat/harklight/run.sh', adapter: 'tightbeam', stack: false, exercises: ['server', 'agent', 'tightbeam'] },
  // Tightbeam's packaged people relay with the Agent that package bundles (packaging/smoke/named-relay), owned by
  // Tightbeam. The Agent under test is not part of this leg.
  { leg: 'people-relay', suite: 'people-relay', repository: 'tightbeam', part: 'tightbeam', runs_on: 'ubuntu-24.04',
    entry: 'packaging/smoke/named-relay/run-pair.sh', adapter: 'people-relay', stack: false, exercises: ['server', 'tightbeam'] },
  // The Mac legs, one standard Mac runner each. The Server is built on the runner from the commit of the Server
  // under test (release packages are Linux builds); the Agent is its macOS build. The app suite builds the app
  // for the simulator itself.
  { leg: 'app-lib', suite: 'app-lib', repository: 'harklight-app', part: 'app', runs_on: 'xcode-27',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'app'] },
  { leg: 'ios-iphone', suite: 'ios-iphone', repository: 'harklight-app', part: 'app', runs_on: 'xcode-27',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'app'] },
  { leg: 'ios-ipad', suite: 'ios-ipad', repository: 'harklight-app', part: 'app', runs_on: 'xcode-27',
    entry: 'e2e/run', stack: true, exercises: ['server', 'agent', 'app'] },
  // Old and new clients on one stack and one account (contracts/api-versions.md). The journeys live in this
  // repository (suites/mixed-version), so their tests come from this runner's own commit (`local`).
  { leg: 'mixed-version', suite: 'mixed-version', repository: 'harklight-e2e', part: 'server', runs_on: 'ubuntu-24.04',
    entry: 'suites/mixed-version/run', adapter: 'mixed-version', stack: true, local: true, exercises: ['server', 'agent'],
    // Set Seen explicitly so both legs exercise the same configuration across Server versions.
    server_env: ['ATTENTION_SERVER_PROGRESS_SEEN=1'] },
  // Run the same journeys with Seen disabled, including on Servers that default to on.
  { leg: 'mixed-version-seen-off', suite: 'mixed-version', repository: 'harklight-e2e', part: 'server', runs_on: 'ubuntu-24.04',
    entry: 'suites/mixed-version/run', adapter: 'mixed-version', stack: true, local: true, exercises: ['server', 'agent'],
    server_env: ['ATTENTION_SERVER_PROGRESS_SEEN=0'] },
  // The Server's Progress step snapshots, driven through the Agent CLI under test (suites/progress-steps).
  { leg: 'progress-steps', suite: 'progress-steps', repository: 'harklight-e2e', part: 'server', runs_on: 'ubuntu-24.04',
    entry: 'suites/progress-steps/run', adapter: 'progress-steps', stack: true, local: true, exercises: ['server', 'agent'] },
];

// The API versions the Server supports and the last released client of each (contracts/api-versions.json).
export const API_VERSIONS = JSON.parse(fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'contracts', 'api-versions.json'), 'utf8'));

// The old-client cells of a Server release run: for each supported API version, each client's legs with that
// client at its last release for the version (cell B). `overrides` names table clients; the Tightbeam cell
// runs the Tightbeam release with the Agent of the same version. Report only (contracts/api-versions.md).
export const VERSION_CELLS = [
  { of: 'agent', clients: ['agent'] },
  { of: 'tightbeam', clients: ['tightbeam', 'agent'] },
  { of: 'web', clients: ['web'] },
  ...['app-lib', 'ios-iphone', 'ios-ipad'].map(of => ({ of, clients: ['app'] })),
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
    const withCommit = r => withServerCommit(part, r);
    if (!build || build === 'current') {
      const current = (await resolveWindow(part)).at(-1);
      return withCommit({ source: 'release', candidate: false, tag: current.tag, version: current.version });
    }
    if (build === 'previous') {
      // 'previous' is the release people run today. When this tuple's own build of the part is the candidate
      // (a commit or a not-yet-latest tag), that is the latest published release, not the one before it; the one
      // before it is only right when the tuple's build is the latest release itself.
      const [before, latest] = await resolveWindow(part);
      const previous = parts[part]?.candidate && parts[part].tag !== latest.tag ? latest : before;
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
    // For the Agent, a commit that the run builds itself (agent-build in the workflow).
    if (part === 'agent') {
      const commit = await commitOf('harklight-agent', build);
      const file = await gh(`repos/${ORG}/harklight-agent/contents/Cargo.toml?ref=${commit}`);
      const version = /^version\s*=\s*"([^"]+)"/m.exec(Buffer.from(file.content, 'base64').toString('utf8'))?.[1] ?? null;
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
  const has = async (ref, entry = leg.entry) => Boolean(await gh(`repos/${ORG}/${leg.repository}/contents/${entry}?ref=${encodeURIComponent(ref)}`, { allow404: true }));
  // This repository's own suites run from the runner's commit.
  if (leg.local) return { suite_ref: process.env.HARNESS_SHA || process.env.GITHUB_SHA || 'main', suite_ref_reason: 'this runner' };
  const p = parts[leg.part];
  const own = p.tag ?? p.commit;
  if (own && await has(own)) return { suite_ref: own, suite_ref_reason: `the ${leg.part} under test` };
  if (leg.suite === 'people-relay') {
    // Releases with group evidence can predate run-pair.sh. Use the harness
    // that exercised those packages before Tightbeam retired the relay.
    if (await has(own, 'packaging/smoke/named-relay/group_scenarios.py')) {
      return { suite_ref: '6e129e5f4ba39542d47a6a2996ee88f34ae4622b',
        suite_ref_reason: `${own} carries the group relay journey but predates its pair runner` };
    }
    return { suite_ref: own, suite_ref_reason: 'the Tightbeam under test',
      not_run: `${own} has no packaged group relay journey` };
  }
  for (const ref of leg.fallback_refs ?? ['main']) {
    if (await has(ref)) return { suite_ref: ref, suite_ref_reason: own ? `${own} has no ${leg.entry}; using ${ref}` : ref };
  }
  return { suite_ref: 'main', suite_ref_reason: `no ref has ${leg.entry} yet` };
}

// The version cells of a release run (design section 5). Cell A is LEGS against the tuple. Cell B runs one
// neighbour's suite with that neighbour at its previous release; cell C upgrades from the previous release.
// Each entry: the leg it is a variant of, the cell, a name suffix, and what changes:
//   overrides     parts replaced for this leg ('previous' = the release before the current one)
//   start_server  'below': start the stack on the Server release below the candidate, then the suite upgrades
//                 it to the candidate (HARKLIGHT_E2E_UPGRADE_SERVER_PACKAGE)
//   upgrade       'web': start on the bundled Web, the suite lays the candidate over it (HARKLIGHT_E2E_UPGRADE_WEB_DIST)
//                 'app': the suite installs the previous app, then the candidate (HARKLIGHT_E2E_PREVIOUS_APP_COMMIT)
//   baseline_agent 'below': the Agent release below the candidate, for the compatibility harness's upgrade checks
//   select        the suite selection for this leg (cell C runs the upgrade area)
//   report_only   listed in the report, not counted in its verdict
export const CELLS = {
  server: [
    { of: 'agent', cell: 'B', name: 'previous-agent', overrides: { agent: 'previous' } },
    { of: 'tightbeam', cell: 'B', name: 'previous-agent', overrides: { agent: 'previous' } },
    ...['agent', 'web', 'ios-iphone', 'ios-ipad'].map(of => ({ of, cell: 'C', name: 'server-upgrade', start_server: 'below', select: 'upgrade' })),
  ],
  agent: [
    { of: 'agent', cell: 'B', name: 'previous-server', overrides: { server: 'previous' } },
    // Report only, as the Agent and Server release gates treat it: it says whether the previous Tightbeam
    // version still works with the candidate, and does not pass or fail the candidate.
    { of: 'tightbeam', cell: 'B', name: 'previous-tightbeam', overrides: { tightbeam: 'previous' }, report_only: true },
    { of: 'tightbeam', cell: 'C', name: 'agent-upgrade', baseline_agent: 'below' },
  ],
  web: [
    { of: 'web', cell: 'C', name: 'web-upgrade', upgrade: 'web', select: 'upgrade' },
  ],
  app: [
    ...['app-lib', 'ios-iphone', 'ios-ipad'].map(of => ({ of, cell: 'B', name: 'previous-server', overrides: { server: 'previous' } })),
    ...['ios-iphone', 'ios-ipad'].map(of => ({ of, cell: 'C', name: 'app-upgrade', upgrade: 'app', select: 'upgrade' })),
  ],
};

const describeBuild = p => p.tag ?? p.commit?.slice(0, 12) ?? p.source;

/** The release of `part` numbered below the build under test (its tag, or its version for a commit). */
async function below(part, resolved) {
  const releases = await gh(`repos/${REPOSITORIES[part]}/releases?per_page=100`);
  const found = releaseBelow(part, releases, resolved.tag ?? `v${resolved.version}`);
  return withServerCommit(part, { source: 'release', candidate: false, tag: found.tag, version: found.version });
}

async function withServerCommit(part, r) {
  return part === 'server' ? { ...r, commit: await commitOf('harklight-server', r.tag) } : r;
}

/** The legs of one cell variant, or an error leg that says why the cell could not be resolved. */
async function cellLeg(base, spec, parts) {
  const def = { ...base, leg: `${base.leg}-${spec.cell}-${spec.name}`, cell: spec.cell, of: base.leg };
  delete def.suite_ref; delete def.suite_ref_reason; delete def.note;
  try {
    const legParts = { ...parts };
    if (spec.overrides) {
      def.overrides = {};
      for (const [part, build] of Object.entries(spec.overrides)) {
        def.overrides[part] = { ...(await resolvePart(part, build, legParts)), requested: build };
        legParts[part] = def.overrides[part];
      }
    }
    if (spec.start_server) def.start_server = await below('server', parts.server);
    if (spec.baseline_agent) def.baseline_agent = await below('agent', parts.agent);
    if (spec.upgrade) def.upgrade = spec.upgrade;
    if (spec.upgrade === 'app') def.previous_app = (await resolveWindow('app'))[0];
    if (spec.select) def.select = spec.select;
    if (spec.report_only) def.report_only = true;
    if (spec.api_version) def.api_version = spec.api_version;
    return { def, legParts };
  } catch (error) {
    def.resolve_error = error.message;
    return { def, legParts: parts };
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').at(-1))) {
  const out = process.argv[2];
  if (!out) { process.stderr.write('Usage: node lib/tuple.mjs <out dir>\n'); process.exit(2); }
  const select = (process.env.SELECT || 'full').trim();
  const releaseRun = select === 'full' || select === 'prerelease';
  const baseLegs = select === 'prerelease'
    ? LEGS.filter(leg => leg.suite !== 'ios-iphone' && leg.suite !== 'ios-ipad')
    : LEGS;
  const candidate = parseCandidate(process.env.CANDIDATE);
  const baseline = parseCandidate(process.env.BASELINE);
  const parts = {};
  for (const part of PARTS) {
    const requested = candidate[part];
    const pinnedCurrent = requested === 'current' && ['app', 'agent'].includes(part) && baseline[part];
    const build = pinnedCurrent || (requested ?? baseline[part]);
    const resolved = await resolvePart(part, build, parts);
    parts[part] = { ...resolved, candidate: !pinnedCurrent && requested !== undefined && resolved.candidate, requested: build ?? null };
  }
  // Cell A, then (for a release run) cells B and C of every part under test.
  const variants = baseLegs.map(leg => ({ def: { ...leg, cell: 'A' }, legParts: parts }));
  const notes = [];
  if (releaseRun) {
    for (const [part, specs] of Object.entries(CELLS)) {
      if (!parts[part].candidate) continue;
      for (const spec of specs) {
        const base = baseLegs.find(leg => leg.leg === spec.of);
        if (base) variants.push(await cellLeg(base, spec, parts));
      }
    }
    // The old-client cells: on a Server release run, each supported API version's clients against the candidate.
    if (parts.server.candidate) {
      const same = (a, b) => Boolean(a && b) && ((a.tag && a.tag === b.tag) || (!a.tag && !b.tag && a.commit && a.commit === b.commit));
      for (const { version, clients } of API_VERSIONS.versions) {
        for (const spec of VERSION_CELLS) {
          const base = baseLegs.find(leg => leg.leg === spec.of);
          if (!base) continue;
          const missing = spec.clients.filter(c => !clients?.[c]);
          if (missing.length) { notes.push(`API ${version}: no released ${missing.join(' or ')} in the table; the ${spec.of} cell did not run.`); continue; }
          const v = await cellLeg(base, { of: spec.of, cell: 'B', name: `api-${version}`,
            overrides: Object.fromEntries(spec.clients.map(c => [c, clients[c]])), report_only: true, api_version: version }, parts);
          // A cell whose clients are the builds cell A already runs adds nothing.
          if (!v.def.resolve_error && spec.clients.every(c => same(v.def.overrides[c], parts[c]))) {
            notes.push(`API ${version}: the ${spec.of} cell is cell A (${spec.clients.map(c => `${c} ${describeBuild(parts[c])}`).join(', ')}).`);
            continue;
          }
          variants.push(v);
        }
      }
    }
    // The Web's cell B: the Web candidate against the Server on Hosted production, when that is not the latest release.
    const hostedServer = (process.env.HOSTED_SERVER || '').trim();
    if (parts.web.candidate && !hostedServer) {
      notes.push('The Web\'s cell B against the Server on Hosted production did not run: the run had no hosted_server input (lib/full-run.sh start fills it in).');
    } else if (parts.web.candidate) {
      const latest = (await resolveWindow('server')).at(-1).tag;
      if (hostedServer !== latest) {
        variants.push(await cellLeg(LEGS.find(leg => leg.leg === 'web'),
          { of: 'web', cell: 'B', name: 'hosted-production-server', overrides: { server: hostedServer } }, parts));
      } else notes.push(`The Web's cell B did not run: Hosted production runs ${hostedServer}, the latest Server release, which cell A covers.`);
    }
  }
  const legs = [];
  // A targeted run includes the simulator journeys only when the app is under test (design 7.3); the Linux
  // drivers and the app library cover its areas otherwise.
  // A targeted selection is areas plus `suite:<name>` tokens; a named suite runs whole (an unmapped path selects
  // its repository's own suite, design 7.2), and naming an ios-* suite asks for its simulator journeys.
  const targeted = !releaseRun && select !== 'all';
  const tokens = targeted ? select.split(',').map(t => t.trim()).filter(Boolean) : [];
  const whole = new Set(tokens.filter(t => t.startsWith('suite:')).map(t => t.slice(6)));
  const areaList = tokens.filter(t => !t.startsWith('suite:')).join(',');
  for (const { def: variant, legParts } of variants) {
    if (targeted && whole.has(variant.suite)) variant.select = 'all';
    else if (targeted && !areaList) continue;
    else if (targeted && variant.suite?.startsWith('ios-') && !parts.app.candidate) continue;
    const def = { ...variant, ...(await suiteRef(variant, legParts)) };
    // An old-client cell tests its tabled client only with that client's own suite, built from its own commit.
    // When that commit has no suite, the cell runs nothing rather than test another build under its label.
    if (def.api_version) {
      const p = legParts[def.part];
      const own = p.tag ?? p.commit;
      if (def.suite_ref !== own) {
        def.not_run = `the API ${def.api_version} ${def.part} (${describeBuild(p)}) has no ${def.entry} at its own version, so its own build and tests cannot run`;
      }
    }
    // A cell B leg runs a part at its previous release, not the tuple's build of it: it does not test that build.
    if (def.overrides) def.exercises = def.exercises.filter(p => !(p in def.overrides));
    // The upgrade check drives the Web bundled in the Server; a Web candidate is not part of that leg.
    if (def.leg === 'upgrade' && legParts.web.source !== 'bundled') def.exercises = def.exercises.filter(p => p !== 'web');
    // The app suite builds the app from its own checkout. When that checkout is not the app under test (the app
    // commit has no e2e/run yet, so main is used), the app under test was never built: say so, and don't count it.
    if (def.part === 'app' && def.suite_ref !== legParts.app.commit) {
      def.exercises = def.exercises.filter(p => p !== 'app');
      def.note = `the app was built from harklight-app ${def.suite_ref}, not the app under test`;
    }
    legs.push(def);
  }
  const archiveInput = process.env.SERVER_ARCHIVE;
  if (archiveInput) {
    const match = /^(\d+):(\d+):([a-f0-9]{64})$/.exec(archiveInput);
    if (!match || parts.server.source !== 'commit') {
      throw new Error('server_archive needs artifact-id:run-id:package-sha256 and a Server commit candidate');
    }
    const [, artifact_id, run_id, sha256] = match;
    parts.server.linux_archive = { artifact_id, run_id, sha256 };
  }
  const tuple = {
    schema: 1,
    harness_commit: process.env.HARNESS_SHA || process.env.GITHUB_SHA || null,
    kind: releaseRun ? 'full' : select === 'all' ? 'all' : 'targeted',
    select,
    suite_select: targeted ? areaList : 'all',
    change: process.env.CHANGE || null,
    flag: process.env.FLAG || null,
    hosted_server: process.env.HOSTED_SERVER || null,
    notes,
    parts,
    legs,
    resolved_at: new Date().toISOString(),
  };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(`${out}/tuple.json`, `${JSON.stringify(tuple, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(legs)}\n`);
}

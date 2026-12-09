// Background runs (design 8.3, E7): for each repository whose main has new merges since the last background run,
// map the changed paths to areas and start one targeted e2e run of those main commits. Started by watch.yml on a
// schedule. It starts nothing while another e2e run is queued or in progress: the next tick picks the merges up.
//
// The last commit each repository was run at is read back from the run names of earlier background runs
// ("e2e <select> <candidate> watch <repo>@<base>..<head> ..."), so nothing is stored anywhere else.
//
// Usage: node lib/watch.mjs   (GITHUB_TOKEN, GITHUB_REPOSITORY; DRY_RUN=1 prints instead of starting a run)
import { parseMap, select } from './areas.mjs';

const ORG = 'clickety-clacks';
const SELF = process.env.GITHUB_REPOSITORY || `${ORG}/harklight-e2e`;
// The public repositories with a part the runner can take as a commit. Hosted is private: its own CI watches it.
const WATCHED = { server: 'harklight-server', agent: 'harklight-agent', web: 'harklight-web', app: 'harklight-app' };

async function gh(path, { method = 'GET', body, allow404 = false } = {}) {
  const response = await fetch(`https://api.github.com/${path}`, {
    method,
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'harklight-e2e-watch',
      ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
    body: body && JSON.stringify(body),
  });
  if (allow404 && response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub ${method} ${path} returned HTTP ${response.status}.`);
  return response.status === 204 ? null : response.json();
}

const runs = await gh(`repos/${SELF}/actions/workflows/e2e.yml/runs?per_page=100`);
const waiting = runs.workflow_runs.filter(r => ['queued', 'in_progress', 'waiting', 'requested', 'pending'].includes(r.status));
if (waiting.length) {
  console.log(`Skipped: e2e run ${waiting.map(r => r.id).join(', ')} is ${waiting[0].status}. The next tick picks the merges up.`);
  process.exit(0);
}

// Where each repository was last run: the newest background run that names it.
const last = {};
for (const run of runs.workflow_runs) {
  if (!/ watch /.test(run.display_title ?? '')) continue;
  for (const [, repo, head] of run.display_title.matchAll(/(harklight-[a-z-]+)@[0-9a-f]+\.\.([0-9a-f]{40})/g)) last[repo] ??= head;
}

const candidate = [], changes = [], areas = new Set(), unmapped = [];
for (const [part, repo] of Object.entries(WATCHED)) {
  const head = (await gh(`repos/${ORG}/${repo}/commits/main`)).sha;
  // First sight of a repository: its latest merge.
  const base = last[repo] ?? (await gh(`repos/${ORG}/${repo}/commits/${head}`)).parents[0]?.sha;
  if (!base || base === head) continue;
  const compare = await gh(`repos/${ORG}/${repo}/compare/${base}...${head}`);
  const paths = (compare.files ?? []).map(f => f.filename);
  const file = await gh(`repos/${ORG}/${repo}/contents/e2e/areas.toml?ref=${head}`, { allow404: true });
  const chosen = select(file ? parseMap(Buffer.from(file.content, 'base64').toString('utf8')) : null, paths);
  if (!chosen.areas.length && !chosen.unmapped.length) continue;  // documentation only: nothing to run
  candidate.push(`${part}=${head}`);
  changes.push(`${repo}@${base.slice(0, 12)}..${head}`);
  chosen.areas.forEach(a => areas.add(a));
  unmapped.push(...chosen.unmapped.map(p => `${repo}:${p}`));
}

if (!candidate.length) { console.log('No new merges to run.'); process.exit(0); }
// An unmapped path selects that repository's whole suite; the run is then a run of every area.
const selection = unmapped.length ? 'all' : [...areas].join(',');
const change = `watch ${changes.join(' ')}${unmapped.length ? ` (unmapped path: ${unmapped.slice(0, 3).join(', ')}${unmapped.length > 3 ? ', ...' : ''})` : ''}`;
const inputs = { candidate: candidate.join(','), select: selection, change };
if (process.env.DRY_RUN) { console.log(JSON.stringify(inputs, null, 2)); process.exit(0); }
await gh(`repos/${SELF}/actions/workflows/e2e.yml/dispatches`, { method: 'POST', body: { ref: 'main', inputs } });
console.log(`Started a background run: ${JSON.stringify(inputs)}`);

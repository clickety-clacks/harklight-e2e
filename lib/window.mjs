// "Current" and "previous" for each part of the tuple, read live from GitHub, never from a list kept here.
// Carried from Tightbeam's compat/harklight/window.mjs so both harnesses resolve the same releases.
//
//   current  = the release marked latest (not the highest number)
//   previous = the published release before it. For the Server, Agent and pack that is the previous release
//              tag. For Tightbeam (tags vX.Y.Z+N, several builds per version) it is the newest build of the
//              version numbered below the current one.
//   app      = the tip of the app's public-testflight branch (current only; the app has no releases)
//
// Web has no releases of its own: its current bundle is the one inside the current Server release.
// Hosted is private and pins its own Server; its leg resolves its own versions.
//
// Usage: node lib/window.mjs <server|agent|tightbeam|pack|app> [--current|--previous|--below TAG]
// Prints a JSON array of {part, repository, version, tag[, commit]}, oldest first.
// Set GITHUB_TOKEN to raise GitHub's rate limit; nothing here needs one.

export const REPOSITORIES = {
  server: 'clickety-clacks/harklight-server',
  agent: 'clickety-clacks/harklight-agent',
  tightbeam: 'clickety-clacks/tightbeam',
  pack: 'clickety-clacks/harklight-tightbeam-pack',
  app: 'clickety-clacks/harklight-app',
};

const TAGS = {
  server: /^v(\d+)\.(\d+)\.(\d+)$/,
  agent: /^v(\d+)\.(\d+)\.(\d+)$/,
  tightbeam: /^v(\d+)\.(\d+)\.(\d+)\+(\d+)$/,
  pack: /^v(\d+)\.(\d+)\.(\d+)$/,
};

const compare = (left, right) => left.map((part, index) => part - right[index]).find(Boolean) ?? 0;

/** The release before the latest one, then the latest one. Same rule as compat/harklight/window.mjs. */
export function supportWindow(part, releases, latestTag) {
  const tag = TAGS[part];
  if (!tag) throw new Error(`No release window for ${part}.`);
  const builds = releases.filter(release => release.draft === false && release.prerelease === false)
    .map(release => ({ tag: release.tag_name, parts: tag.exec(release.tag_name ?? '')?.slice(1).map(Number) }))
    .filter(release => release.parts);
  const current = builds.find(release => release.tag === latestTag);
  if (!current) throw new Error(`The latest ${part} release ${latestTag} was not among the published releases.`);
  const width = part === 'tightbeam' ? 3 : current.parts.length;
  const previous = builds.filter(release => compare(release.parts.slice(0, width), current.parts.slice(0, width)) < 0)
    .sort((left, right) => compare(left.parts, right.parts)).at(-1);
  if (!previous) throw new Error(`No published ${part} release precedes ${latestTag}.`);
  return [previous, current].map(({ tag: name, parts }) =>
    ({ part, repository: REPOSITORIES[part], version: parts.slice(0, 3).join('.'), tag: name }));
}

async function get(repository, path) {
  const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'harklight-e2e-window',
      ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
  });
  if (!response.ok) throw new Error(`${repository} ${path} returned HTTP ${response.status}.`);
  return response.json();
}

/** The newest published release numbered below `tag` (which may be a pre-release or unpublished tag). */
export function releaseBelow(part, releases, tag) {
  const pattern = TAGS[part];
  const parts = /^v(\d+)\.(\d+)\.(\d+)(?:\+(\d+))?/.exec(tag ?? '')?.slice(1).filter(part => part !== undefined).map(Number);
  if (!pattern || !parts) throw new Error(`Cannot read a ${part} version from ${tag}.`);
  const width = part === 'tightbeam' ? 3 : parts.length;
  const below = releases.filter(release => release.draft === false && release.prerelease === false)
    .map(release => ({ tag: release.tag_name, parts: pattern.exec(release.tag_name ?? '')?.slice(1).map(Number) }))
    .filter(release => release.parts && compare(release.parts.slice(0, width), parts.slice(0, width)) < 0)
    .sort((left, right) => compare(left.parts, right.parts)).at(-1);
  if (!below) throw new Error(`No published ${part} release is numbered below ${tag}.`);
  return { part, repository: REPOSITORIES[part], version: below.parts.slice(0, 3).join('.'), tag: below.tag };
}

/** Resolve the window for one part from GitHub. */
export async function resolve(part) {
  const repository = REPOSITORIES[part];
  if (!repository) throw new Error(`Unknown part ${part}.`);
  if (part === 'app') {
    const branch = await get(repository, 'branches/public-testflight');
    return [{ part, repository, version: branch.commit.sha, tag: 'public-testflight', commit: branch.commit.sha }];
  }
  const [releases, latest] = await Promise.all([get(repository, 'releases?per_page=100'), get(repository, 'releases/latest')]);
  return supportWindow(part, releases, latest.tag_name);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').at(-1))) {
  const [part, flag, below] = process.argv.slice(2);
  if (!REPOSITORIES[part]) {
    process.stderr.write('Usage: window.mjs <server|agent|tightbeam|pack|app> [--current|--previous]\n');
    process.exit(2);
  }
  if (flag === '--below') {
    const releases = await get(REPOSITORIES[part], 'releases?per_page=100');
    process.stdout.write(`${JSON.stringify([releaseBelow(part, releases, below)])}\n`);
    process.exit(0);
  }
  const window = await resolve(part);
  // The app has only a current build; its previous is empty.
  const previous = window.length > 1 ? window.slice(0, 1) : [];
  const chosen = flag === '--current' ? window.slice(-1) : flag === '--previous' ? previous : window;
  process.stdout.write(`${JSON.stringify(chosen)}\n`);
}

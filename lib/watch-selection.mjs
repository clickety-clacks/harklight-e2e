// Harness changes select suites, never the release matrix. Shared orchestration is exercised
// by PS-01 through the ordinary stack/leg/report path; specialized helpers use their consumers.
export function selectHarness(paths) {
  const suites = new Set();
  for (const path of paths) {
    if (/\.md$/.test(path)) continue;
    const suite = /^suites\/([^/]+)\//.exec(path)?.[1];
    // The growth check runs from its own nightly workflow, not as an e2e leg.
    if (suite === 'server-growth') continue;
    if (suite) { suites.add(suite); continue; }
    if (path === 'suites/c2.py') {
      ['guidance', 'upgrade', 'tightbeam', 'people-relay', 'mixed-version', 'progress-steps'].forEach(s => suites.add(s));
    } else if (path === 'lib/tuple.mjs') {
      // Tuple resolution chooses the external adapter sources as well as local journeys.
      ['progress-steps', 'tightbeam', 'people-relay'].forEach(s => suites.add(s));
    } else if (path === 'lib/hosted-receipts.py' || path === 'lib/full-run.sh') {
      // These also read public reports; Hosted journeys remain in their private repository.
      suites.add('progress-steps');
    } else if (path === 'lib/build-server-macos.sh') {
      suites.add('app-lib');
    } else if (path.startsWith('lib/') || path === '.github/workflows/watch.yml' ||
               path === '.github/workflows/e2e.yml' || /^contracts\/.*\.json$/.test(path)) {
      suites.add('progress-steps');
    }
  }
  return [...suites].sort();
}

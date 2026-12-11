#!/usr/bin/env bash
# Start a run with Hosted's private leg, and merge both into one report (design 3.5 and 8.3).
# Run by an agent with its own GitHub access: the public workflows hold no token, so nothing here runs in them.
#
#   lib/full-run.sh start --candidate <part=build,...> [--select full] [--change X] [--flag F]
#       Reads the Server version Hosted production runs (from harklight-hosted's newest prod-* tag) and passes
#       it to the public run for the Web's cell B; starts e2e.yml here; starts harklight-hosted's e2e-leg.yml
#       with the same builds when the selection includes Hosted (full, all, or a hosted-* area).
#       Prints {"public_run": ID, "hosted_run": ID|null, "hosted_server": TAG|null}.
#   lib/full-run.sh merge <public run id> <hosted run id|-> <out dir>
#       Downloads both runs' results and writes <out>/e2e-report.json and <out>/summary.md, with Hosted's
#       rows as `hosted`, `hosted-web`, and separate report-only iPhone and iPad legs.
#       Exits 0 when the merged run passed, 1 otherwise.
#
# Nothing waits here for a run to finish: start, then merge once both runs have completed.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
E2E=clickety-clacks/harklight-e2e HOSTED=clickety-clacks/harklight-hosted

# The newest run of a workflow started at or after a time, as GitHub lists it a few seconds after dispatch.
run_after() {
  local repo=$1 workflow=$2 since=$3 id=""
  for _ in $(seq 1 20); do
    id=$(gh run list -R "$repo" -w "$workflow" -e workflow_dispatch -L 10 --json databaseId,createdAt \
      --jq "[.[] | select(.createdAt >= \"$since\")] | sort_by(.createdAt) | last | .databaseId // empty")
    [[ -n $id ]] && { echo "$id"; return 0; }
    sleep 3
  done
  echo "could not find the $workflow run just started in $repo" >&2; return 1
}

hosted_production_server() {
  local tag
  # Production deploys from prod-N tags; the newest is the highest N.
  tag=$(gh api "repos/$HOSTED/git/matching-refs/tags/prod-" \
    --jq '[.[].ref | sub("refs/tags/prod-"; "") | select(test("^[0-9]+$")) | tonumber] | max // empty | "prod-\(.)"') || return 1
  [[ -n $tag ]] || return 1
  gh api "repos/$HOSTED/contents/deploy/server-lock/production.json?ref=$tag" --jq .content | base64 -d | node -e \
    'const l = JSON.parse(require("fs").readFileSync(0)); process.stdout.write(l.tag ?? (l.version ? `v${l.version}` : ""))'
}

start() {
  local candidate="" select=full change="" flag=""
  while (($#)); do
    case $1 in
      --candidate) candidate=$2; shift 2 ;; --select) select=$2; shift 2 ;;
      --change) change=$2; shift 2 ;; --flag) flag=$2; shift 2 ;;
      *) echo "unknown option $1" >&2; exit 2 ;;
    esac
  done
  local hosted_server
  hosted_server=$(hosted_production_server 2>/dev/null) || hosted_server=""
  [[ -n $hosted_server ]] || echo "note: could not read the Server version on Hosted production; the Web's cell B against it will not run" >&2

  local since public_run
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  gh workflow run e2e.yml -R "$E2E" -f candidate="$candidate" -f select="$select" -f change="$change" -f flag="$flag" \
    -f hosted_server="$hosted_server" >&2
  public_run=$(run_after "$E2E" e2e.yml "$since")
  echo "started public run $public_run" >&2

  # The same builds for Hosted's leg, resolved the way the public run resolves them.
  local tuple hosted_run=null
  tuple=$(mktemp -d)
  GITHUB_TOKEN=$(gh auth token) CANDIDATE=$candidate SELECT=$select node "$here/tuple.mjs" "$tuple" >/dev/null
  local suite_select
  suite_select=$(node -e 'process.stdout.write(require(process.argv[1]).suite_select)' "$tuple/tuple.json")
  if [[ $suite_select == all || $suite_select =~ (^|,)[[:space:]]*hosted- ]]; then
    local inputs
    inputs=$(node -e '
      const t = require(process.argv[1]), p = t.parts;
      const server = p.server.tag ?? p.server.commit, web = p.web.source === "bundled" ? "bundled" : p.web.commit;
      // web_suite empty: Hosted runs the Web journeys of the Web under test (the web commit, or the Web the Server bundles).
      process.stdout.write([`server=${server}`, `agent=${p.agent.tag ?? p.agent.commit}`, `web=${web}`, `select=${t.suite_select}`,
        "web_suite="].join("\n"));' "$tuple/tuple.json")
    local args=()
    while IFS= read -r line; do args+=(-f "$line"); done <<<"$inputs"
    # A Hosted candidate (a branch or tag of harklight-hosted) runs as the workflow's own ref.
    local ref=()
    local hosted_ref; hosted_ref=$(node -e 'const h = require(process.argv[1]).parts.hosted; process.stdout.write(h.candidate ? h.ref : "")' "$tuple/tuple.json")
    [[ -n $hosted_ref ]] && ref=(--ref "$hosted_ref")
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    gh workflow run e2e-leg.yml -R "$HOSTED" ${ref[@]+"${ref[@]}"} "${args[@]}" -f correlation="$public_run" >&2
    hosted_run=$(run_after "$HOSTED" e2e-leg.yml "$since")
  fi
  rm -rf "$tuple"
  node -e 'const [p, h, s] = process.argv.slice(1); process.stdout.write(JSON.stringify({ public_run: Number(p), hosted_run: h === "null" ? null : Number(h), hosted_server: s || null }) + "\n")' \
    "$public_run" "$hosted_run" "$hosted_server"
}

merge() {
  local public_run=${1:?public run id} hosted_run=${2:?hosted run id or -} out=${3:?out dir}
  local work; work=$(mktemp -d)
  gh run download "$public_run" -R "$E2E" -n tuple -D "$work/tuple"
  gh run download "$public_run" -R "$E2E" -p 'leg-*' -D "$work/legs" || true
  gh run download "$public_run" -R "$E2E" -n mac-legs -D "$work/legs" 2>/dev/null || true
  local hosted_status=skipped
  if [[ $hosted_run != - ]]; then
    hosted_status=$(gh run view "$hosted_run" -R "$HOSTED" --json conclusion --jq .conclusion)
    gh run download "$hosted_run" -R "$HOSTED" -n hosted-e2e-result -D "$work/hosted" || hosted_status="no hosted-e2e-result artifact ($hosted_status)"
  fi
  # Add Hosted evidence to the public tuple before the existing report merge.
  HOSTED_RUN=$hosted_run HOSTED_STATUS=$hosted_status node -e '
    const fs = require("fs"), e = process.env, [work] = process.argv.slice(1);
    const tuple = JSON.parse(fs.readFileSync(`${work}/tuple/tuple.json`));
    const hostedSelected = tuple.suite_select === "all" || tuple.suite_select.split(",").some(a => a.trim().startsWith("hosted-"));
    if (e.HOSTED_RUN === "-" && !hostedSelected) { fs.writeFileSync(`${work}/tuple.json`, JSON.stringify(tuple)); process.exit(0); }
    const url = e.HOSTED_RUN === "-" ? null : `https://github.com/clickety-clacks/harklight-hosted/actions/runs/${e.HOSTED_RUN}`;
    const legs = [
      { leg: "hosted", suite: "hosted", repository: "harklight-hosted", file: "result.json", exercises: ["server", "agent", "hosted"] },
      { leg: "hosted-web", suite: "web", repository: "harklight-web", file: "web/result.json", exercises: ["server", "agent", "web", "hosted"] },
    ];
    const iosSelected = tuple.suite_select === "all" ||
      ((hostedSelected || url) && tuple.suite_select.split(",").some(area => area.trim() === "enroll"));
    for (const suite of ["hosted-ios-iphone", "hosted-ios-ipad"]) {
      const file = `${suite}/result.json`;
      if (iosSelected || fs.existsSync(`${work}/hosted/${file}`)) {
        legs.push({ leg: suite, suite, repository: "harklight-app", file, exercises: [], report_only: true });
      }
    }
    for (const l of legs) {
      let note = url ? `from ${url}` : null;
      const runs_on = l.report_only ? "Hosted macOS runner" : "harklight-hosted runner";
      const dir = `${work}/legs/${l.leg}`, src = `${work}/hosted/${l.file}`;
      fs.mkdirSync(`${dir}/result`, { recursive: true });
      let status = "error", result = null, suiteCommit = null;
      let detail = url ? `the Hosted run left no ${l.file} (${e.HOSTED_STATUS})` : "Hosted'"'"'s leg was not started for this run, though its selection includes Hosted";
      // A Web under test with no journeys yet (a bundled Web older than Web'"'"'s e2e/run) gets none on the Hosted stack:
      // Hosted then writes no web/result.json, and the leg is absent, as a public leg with no suite is.
      // Only when the Hosted run succeeded: a Web journeys step that failed before its reporter also leaves none.
      if (l.leg === "hosted-web" && url && e.HOSTED_STATUS === "success" && !fs.existsSync(src) && fs.existsSync(`${work}/hosted/result.json`)) {
        status = "absent"; detail = "the Hosted run had no Web journeys for the Web under test";
      }
      if (fs.existsSync(src)) {
        try {
          const r = JSON.parse(fs.readFileSync(src));
          if (l.report_only && (r.schema !== 1 || r.suite !== l.suite || !Array.isArray(r.operations) || typeof r.passed !== "boolean")) {
            throw new Error("unexpected suite or result format");
          }
          fs.copyFileSync(src, `${dir}/result/result.json`);
          result = "result/result.json";
          status = r.passed === true ? "passed" : "failed";
          detail = status === "failed" ? "see result/result.json" : "";
          suiteCommit = r.suite_commit ?? null;
          if (l.report_only) {
            const server = r.servers?.main;
            // Hosted resolves its fixture independently. Credit the tuple App only for an exact build match.
            if (r.versions?.app && r.versions.app === tuple.parts.app?.commit) l.exercises.push("app");
            note = [
              note,
              `App ${r.versions?.app || "revision unavailable"}`,
              `Hosted ${r.versions?.hosted || "fixture revision unavailable"}`,
              `Server ${r.versions?.server || server?.version || "version unavailable"}`,
              server?.source_commit && `commit ${server.source_commit}`,
              server?.package_sha256 && `package SHA-256 ${server.package_sha256}`,
            ].filter(Boolean).join(" · ");
            const expected = [
              ["IOS-01(a)", "IOS-01 (a) a signed-in phone reopens its account after an unreadable store"],
              ["IOS-07", "IOS-07 sign out of a code-signed-in account"],
            ];
            const missing = expected.filter(([, name]) => !r.operations.some(op => op?.name === name)).map(([id]) => id);
            if (iosSelected && missing.length) {
              status = "error";
              detail = `missing journey evidence: ${missing.join(", ")}`;
            }
          }
        } catch { status = "error"; detail = `${l.file} could not be read`; }
      }
      tuple.legs.push({ leg: l.leg, suite: l.suite, repository: l.repository, runs_on, cell: "A",
        exercises: l.exercises, report_only: l.report_only, note });
      fs.writeFileSync(`${dir}/leg.json`, JSON.stringify({ schema: 1, leg: l.leg, suite: l.suite, repository: l.repository,
        runs_on, suite_commit: suiteCommit, status, detail, note, result }, null, 2));
    }
    fs.writeFileSync(`${work}/tuple.json`, JSON.stringify(tuple));' "$work"
  # The public legs arrive as legs/leg-<name>/; the report finds each by its leg.json.
  local code=0
  GITHUB_RUN_ID=$public_run GITHUB_REPOSITORY=$E2E GITHUB_SERVER_URL=https://github.com \
    node "$here/report.mjs" "$work/tuple.json" "$work/legs" "$out" >/dev/null || code=$?
  rm -rf "$work"
  echo "$out/e2e-report.json"
  exit "$code"
}

case ${1:-} in
  start) shift; start "$@" ;;
  merge) shift; merge "$@" ;;
  *) sed -n '2,16p' "$0" >&2; exit 2 ;;
esac

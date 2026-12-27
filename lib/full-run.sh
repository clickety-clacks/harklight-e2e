#!/usr/bin/env bash
# Start a public run and Hosted's private leg with your authenticated GitHub CLI.
#
#   lib/full-run.sh run [--candidate <part=build,...>] [--select full] [--out <dir>] [--change X] [--flag F] [--dispatch-only]
#       Runs all Hosted journeys, including agent-first signup in both signup modes,
#       iPhone and iPad, plus the public Linux and App library suites.
#       App release owners use --select full for the standalone public iPhone and iPad suites and their version cells.
#       Waits for both runs, prints their links and the summary, and exits with the merged verdict.
#       Writes e2e-report.json and summary.md to the output directory (default: report).
#       With --dispatch-only, prints the same run IDs as start and returns after dispatch.
#   lib/full-run.sh start [--candidate <part=build,...>] [--select full] [--change X] [--flag F]
#       Starts the public run and, when selected, the private Hosted run.
#       Prints {"public_run": ID, "hosted_run": ID|null, "hosted_server": TAG|null}.
#   lib/full-run.sh merge <public run id> <hosted run id|-> <out dir> [--prerelease]
#       Downloads both runs' results and writes <out>/e2e-report.json and <out>/summary.md,
#       with any Hosted iPhone and iPad legs listed as report-only.
#       Pass --prerelease for runs started with run --dispatch-only.
#       Exits 0 when the merged run passed, 1 otherwise.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
E2E=clickety-clacks/harklight-e2e HOSTED=clickety-clacks/harklight-hosted

dispatch() {
  local repo=$1 workflow=$2 ref=$3 input
  shift 3
  local args=()
  for input in "$@"; do
    args+=(-f "inputs[${input%%=*}]=${input#*=}")
  done
  gh api "repos/$repo/actions/workflows/$workflow/dispatches" -f ref="$ref" \
    -F return_run_details=true "${args[@]}" --jq .workflow_run_id
}

wait_for_run() {
  local repo=$1 run=$2 response code rate_message retry remaining reset until_reset
  while :; do
    # A status request is enough here. The artifacts provide the job results.
    if response=$(gh api --include "repos/$repo/actions/runs/$run" --jq .status 2>&1); then
      if [[ ${response##*$'\n'} == completed ]]; then return 0; fi
      sleep 60
      continue
    fi

    read -r code rate_message retry remaining reset <<<"$(awk '
      BEGIN { remaining = -1 }
      /^HTTP\// { code = $2 + 0 }
      tolower($0) ~ /rate limit/ { rate_message = 1 }
      tolower($1) == "retry-after:" { retry = $2 + 0 }
      tolower($1) == "x-ratelimit-remaining:" { remaining = $2 + 0 }
      tolower($1) == "x-ratelimit-reset:" { reset = $2 + 0 }
      END { printf "%d %d %d %d %d\n", code, rate_message, retry, remaining, reset }' <<<"$response")"
    if (( code != 429 && (code != 403 || (!rate_message && remaining != 0)) )); then
      printf '%s\n' "${response##*$'\n'}" >&2
      return 1
    fi
    if (( remaining == 0 && reset > 0 )); then
      until_reset=$((reset - $(date +%s) + 1))
      if (( until_reset < 1 )); then until_reset=1; fi
      if (( until_reset > retry )); then retry=$until_reset; fi
    fi
    if (( retry <= 0 )); then retry=60; fi
    echo "GitHub rate limit while waiting for $repo run $run. Resuming in $retry seconds." >&2
    sleep "$retry"
  done
}

hosted_production_tag() {
  # Production deploys from prod-N tags; the newest is the highest N.
  gh api "repos/$HOSTED/git/matching-refs/tags/prod-" \
    --jq '[.[].ref | sub("refs/tags/prod-"; "") | select(test("^[0-9]+$")) | tonumber] | max // empty | "prod-\(.)"'
}

hosted_production_server() {
  local tag=$1
  [[ -n $tag ]] || return 1
  gh api "repos/$HOSTED/contents/deploy/server-lock/production.json?ref=$tag" --jq .content | base64 -d | node -e \
    'const l = JSON.parse(require("fs").readFileSync(0)); process.stdout.write(l.tag ?? (l.version ? "v" + l.version : ""))'
}

launch() (
  local mode=$1 candidate="" select="" change="" flag="" out=report dispatch_only=false
  if [[ $mode == start ]]; then select=full; fi
  shift
  while (($#)); do
    case "$mode:$1" in
      *:--candidate) candidate="${candidate:+$candidate,}$2"; shift 2 ;;
      *:--change) change=$2; shift 2 ;;
      *:--flag) flag=$2; shift 2 ;;
      *:--select) select=$2; shift 2 ;;
      run:--out) out=$2; shift 2 ;;
      run:--dispatch-only) dispatch_only=true; shift ;;
      run:--help|run:-h) usage; return 0 ;;
      *) echo "unknown option $1" >&2; exit 2 ;;
    esac
  done

  local hosted_tag hosted_server baseline=""
  if [[ $mode == run ]]; then
    case $select in
      "") select=prerelease ;;
      full) ;;
      *) echo "run --select accepts full" >&2; return 2 ;;
    esac
    hosted_tag=$(hosted_production_tag)
    hosted_server=$(hosted_production_server "$hosted_tag")
    if [[ -z $hosted_server ]]; then
      echo "No Server tag in the Hosted production lock ($hosted_tag)" >&2
      return 1
    fi
    local app agent
    app=$(gh api repos/clickety-clacks/harklight-app/branches/public-testflight --jq .commit.sha)
    agent=$(gh release view -R clickety-clacks/harklight-agent --json tagName --jq .tagName)
    baseline="hosted=$hosted_tag,server=$hosted_server,app=$app,agent=$agent"
  else
    hosted_tag=$(hosted_production_tag 2>/dev/null) || hosted_tag=""
    hosted_server=$(hosted_production_server "$hosted_tag" 2>/dev/null) || hosted_server=""
    [[ -n $hosted_server ]] || echo "note: could not read the Server version on Hosted production; the Web's cell B against it will not run" >&2
  fi

  # Resolve the same builds for the public workflow and Hosted's leg.
  local tuple public_run hosted_run=null
  tuple=$(mktemp -d)
  trap 'rm -rf "$tuple"' EXIT
  GITHUB_TOKEN=$(gh auth token) CANDIDATE=$candidate BASELINE=$baseline SELECT=$select HOSTED_SERVER=$hosted_server \
    node "$here/tuple.mjs" "$tuple" >/dev/null
  if [[ $mode == run ]]; then
    # Pass the same resolved builds to both workflows. Keep current and previous
    # aliases out of the candidate cells, as they are in the resolved tuple.
    local builds
    builds=$(node --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { pathToFileURL } from "node:url";
      const [file, resolver, raw, defaults] = process.argv.slice(1);
      const { parseCandidate } = await import(pathToFileURL(resolver));
      const { parts } = JSON.parse(readFileSync(file));
      const baseline = parseCandidate(defaults);
      const candidates = parseCandidate(raw);
      for (const [name, build] of Object.entries(candidates)) {
        const part = parts[name];
        const pinned = part.tag ?? part.commit ?? build;
        if (part.candidate) candidates[name] = pinned;
        else {
          if (part.source !== "bundled") baseline[name] = pinned;
          delete candidates[name];
        }
      }
      const pairs = builds => Object.entries(builds).map(([name, build]) => name + "=" + build).join(",");
      console.log(pairs(candidates));
      console.log(pairs(baseline));' "$tuple/tuple.json" "$here/tuple.mjs" "$candidate" "$baseline")
    {
      IFS= read -r candidate
      IFS= read -r baseline
    } <<<"$builds"
  fi
  public_run=$(dispatch "$E2E" e2e.yml main "candidate=$candidate" "select=$select" "change=$change" "flag=$flag" \
    "hosted_server=$hosted_server" "baseline=$baseline")
  echo "Public run: https://github.com/$E2E/actions/runs/$public_run" >&2

  local suite_select
  if [[ $mode == run ]]; then
    suite_select=all
  else
    suite_select=$(node -e 'process.stdout.write(require(process.argv[1]).suite_select)' "$tuple/tuple.json")
  fi
  if [[ $suite_select == all || $suite_select =~ (^|,)[[:space:]]*hosted- ]]; then
    local inputs hosted_ref ref
    inputs=$(node -e '
      const [file, mode, select] = process.argv.slice(1);
      const t = require(file), p = t.parts;
      const web = p.web.source === "bundled" ? "bundled" : p.web.commit;
      const inputs = ["server=" + (p.server.tag ?? p.server.commit), "agent=" + (p.agent.tag ?? p.agent.commit),
        "web=" + web, "select=" + select];
      if (mode === "run") inputs.push("hosted_ref=" + p.hosted.ref, "hosted_ios_app=" + p.app.commit, "customer_journeys=true");
      // The released Tightbeam that the Hosted Tightbeam journey installs.
      if (p.tightbeam?.tag) inputs.push("tightbeam=" + p.tightbeam.tag);
      console.log(inputs.join("\n"));' "$tuple/tuple.json" "$mode" "$suite_select")
    local args=()
    while IFS= read -r line; do args+=("$line"); done <<<"$inputs"
    # The prerelease workflow on main can check out the exact Hosted build for both fixtures.
    # Standalone start still dispatches the candidate ref's own workflow.
    ref=main
    if [[ $mode == start ]]; then
      hosted_ref=$(node -e 'process.stdout.write(require(process.argv[1]).parts.hosted.ref ?? "")' "$tuple/tuple.json")
      ref=${hosted_ref:-main}
    fi
    # A Hosted ref from before the leg took a tightbeam input would refuse it.
    # Leave the input out only when the workflow file was read and lacks it.
    local leg
    if leg=$(gh api "repos/$HOSTED/contents/.github/workflows/e2e-leg.yml?ref=$ref" --jq .content | base64 -d) \
      && ! grep -q '^      tightbeam:$' <<<"$leg"; then
      local kept=()
      for line in "${args[@]}"; do [[ $line == tightbeam=* ]] || kept+=("$line"); done
      args=("${kept[@]}")
    fi
    echo "Hosted inputs: ${args[*]}" >&2
    hosted_run=$(dispatch "$HOSTED" e2e-leg.yml "$ref" "${args[@]}" "correlation=$public_run")
    echo "Hosted run: https://github.com/$HOSTED/actions/runs/$hosted_run" >&2
  fi
  if [[ $mode == run && $dispatch_only == false ]]; then
    # Watch to completion even when a workflow fails. The merged report supplies the verdict.
    wait_for_run "$E2E" "$public_run"
    wait_for_run "$HOSTED" "$hosted_run"
    merge "$public_run" "$hosted_run" "$out" --prerelease
  else
    node -e 'const [p, h, s] = process.argv.slice(1); console.log(JSON.stringify({ public_run: Number(p), hosted_run: h === "null" ? null : Number(h), hosted_server: s || null }))' \
      "$public_run" "$hosted_run" "$hosted_server"
  fi
)

merge() {
  local public_run=${1:?public run id} hosted_run=${2:?hosted run id or -} out=${3:?out dir} mode=${4:-merge}
  local work; work=$(mktemp -d)
  gh run download "$public_run" -R "$E2E" -n tuple -D "$work/tuple"
  gh run download "$public_run" -R "$E2E" -p 'leg-*' -D "$work/legs" || true
  # The Mac legs arrive in one artifact per Mac job (runs before the iPad leg had its own job left one, mac-legs).
  mkdir -p "$work/mac" "$work/legs"
  gh run download "$public_run" -R "$E2E" -p 'mac-legs*' -D "$work/mac" 2>/dev/null || true
  while IFS= read -r f; do cp -R "$(dirname "$f")" "$work/legs/"; done < <(find "$work/mac" -maxdepth 3 -name leg.json 2>/dev/null)
  local hosted_status=skipped
  if [[ $hosted_run != - ]]; then
    hosted_status=$(gh run view "$hosted_run" -R "$HOSTED" --json conclusion --jq .conclusion)
    local hosted_transport
    if hosted_transport=$(python3 "$here/hosted-receipts.py" read "$hosted_run" "$work/hosted-receipts"); then
      if [[ "$hosted_transport" == receipts ]]; then
        mv "$work/hosted-receipts" "$work/hosted"
      elif [[ "$hosted_transport" == historical ]]; then
        gh run download "$hosted_run" -R "$HOSTED" -n hosted-e2e-result -D "$work/hosted" || hosted_status="no hosted-e2e-result artifact ($hosted_status)"
      fi
    else
      hosted_status="validated Hosted job receipts unavailable ($hosted_status)"
    fi
  fi
  # Add Hosted evidence to the public tuple before the existing report merge.
  HOSTED_RUN=$hosted_run HOSTED_STATUS=$hosted_status MERGE_MODE=$mode node -e '
    const fs = require("fs"), e = process.env, [work] = process.argv.slice(1);
    const tuple = JSON.parse(fs.readFileSync(`${work}/tuple/tuple.json`));
    const paired = e.MERGE_MODE === "--prerelease";
    const hostedSelected = paired || tuple.suite_select === "all" || tuple.suite_select.split(",").some(a => a.trim().startsWith("hosted-"));
    if (e.HOSTED_RUN === "-" && !hostedSelected) { fs.writeFileSync(`${work}/tuple.json`, JSON.stringify(tuple)); process.exit(0); }
    const url = e.HOSTED_RUN === "-" ? null : `https://github.com/clickety-clacks/harklight-hosted/actions/runs/${e.HOSTED_RUN}`;
    const receiptPath = `${work}/hosted/receipt-states.json`;
    const receiptStates = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath)).states : null;
    const legs = [
      { leg: "hosted", suite: "hosted", repository: "harklight-hosted", file: "result.json", exercises: ["server", "agent", "hosted"] },
      { leg: "hosted-web", suite: "web", repository: "harklight-web", file: "web/result.json", exercises: ["server", "agent", "web", "hosted"] },
    ];
    const iosSelected = paired || tuple.suite_select === "all" ||
      ((hostedSelected || url) && tuple.suite_select.split(",").some(area => area.trim() === "enroll"));
    for (const suite of ["hosted-ios-iphone", "hosted-ios-ipad"]) {
      const file = `${suite}/result.json`;
      if (iosSelected || fs.existsSync(`${work}/hosted/${file}`)) {
        legs.push({ leg: suite, suite, repository: "harklight-app", file, exercises: [], simulator: true, report_only: !paired });
      }
    }
    for (const l of legs) {
      let note = url ? `from ${url}` : null;
      const runs_on = l.simulator ? "Hosted macOS runner" : "harklight-hosted runner";
      const dir = `${work}/legs/${l.leg}`, src = `${work}/hosted/${l.file}`;
      fs.mkdirSync(`${dir}/result`, { recursive: true });
      let status = "error", result = null, suiteCommit = null;
      let detail = url ? `the Hosted run left no ${l.file} (${e.HOSTED_STATUS})` : "Hosted'"'"'s leg was not started for this run, though its selection includes Hosted";
      // A Web under test with no journeys yet (a bundled Web older than Web'"'"'s e2e/run) gets none on the Hosted stack:
      // Hosted then writes no web/result.json, and the leg is absent, as a public leg with no suite is.
      // Only when the Hosted run succeeded: a Web journeys step that failed before its reporter also leaves none.
      const receiptState = receiptStates?.[l.leg === "hosted-web" ? "web" : l.leg];
      if (receiptState === "invalid" || receiptState === "missing") detail = `Hosted receipt reports ${receiptState} evidence`;
      const webAbsent = receiptStates ? receiptState === "skipped" : e.HOSTED_STATUS === "success";
      if (l.leg === "hosted-web" && url && webAbsent && !fs.existsSync(src) && fs.existsSync(`${work}/hosted/result.json`)) {
        status = "absent"; detail = "the Hosted run had no Web journeys for the Web under test";
      }
      if (fs.existsSync(src)) {
        try {
          const r = JSON.parse(fs.readFileSync(src));
          if (l.simulator && (r.schema !== 1 || r.suite !== l.suite || !Array.isArray(r.operations) || typeof r.passed !== "boolean")) {
            throw new Error("unexpected suite or result format");
          }
          fs.copyFileSync(src, `${dir}/result/result.json`);
          result = "result/result.json";
          status = r.passed === true ? "passed" : "failed";
          detail = status === "failed" ? "see result/result.json" : "";
          suiteCommit = r.suite_commit ?? null;
          if (l.simulator) {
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
  local summary=/dev/null
  if [[ $mode == --prerelease ]]; then summary="$work/summary.md"; fi
  GITHUB_RUN_ID=$public_run GITHUB_REPOSITORY=$E2E GITHUB_SERVER_URL=https://github.com \
    node "$here/report.mjs" "$work/tuple.json" "$work/legs" "$out" >"$summary" || code=$?
  if [[ -f "$work/hosted/receipt-states.json" ]]; then
    (umask 077; cp "$work/hosted/receipt-states.json" "$out/hosted-receipt-provenance.json")
  fi
  if [[ $mode == --prerelease ]]; then
    cat "$summary"
  else
    echo "$out/e2e-report.json"
  fi
  rm -rf "$work"
  exit "$code"
}

usage() {
  sed -n '2,/^set -e/{ /^set -e/d; s/^# \{0,1\}//; p; }' "$0"
}

case ${1:-} in
  run|start) launch "$@" ;;
  merge) shift; merge "$@" ;;
  --help|-h) usage ;;
  *) usage >&2; exit 2 ;;
esac

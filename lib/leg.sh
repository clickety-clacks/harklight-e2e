#!/usr/bin/env bash
# Run one leg: fetch and checksum the builds in the tuple, start a stack (unless the leg brings up its own
# Servers), run the leg's suite, stop the stack.
#
#   lib/leg.sh <tuple.json> <leg name> <suite checkout> <out dir>
#
# Always exits 0 and always writes <out>/leg.json, so one failing leg never stops the others; the report
# reads the outcome from leg.json and the suite's result.json. The stack's root (private keys, synthetic
# data) stays in a scratch folder and is never copied into <out>; only logs are.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tuple=$(cd "$(dirname "$1")" && pwd)/$(basename "$1"); leg=$2
suite=$(cd "$3" && pwd); mkdir -p "$4"; out=$(cd "$4" && pwd)
work=$(mktemp -d); root=$work/stack
mkdir -p "$out/logs" "$out/result"
log=$out/logs/leg.log; : >"$log"
# q EXPR: evaluate EXPR against the tuple, with this leg's part overrides (version cell B) applied to t.parts.
q() { LEG=$leg node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1]));const l=t.legs.find(x=>x.leg===process.env.LEG)??{};t.parts={...t.parts,...(l.overrides??{})};const f=new Function("t","return ("+process.argv[2]+")");const v=f(t);process.stdout.write(v==null?"":typeof v==="string"?v:JSON.stringify(v))' "$tuple" "$1"; }

L() { q "t.legs.find(l=>l.leg===\"$leg\").$1"; }
status=error detail="" exit_code=null stage=start
fail() { status=error; detail="$stage: $1"; echo "LEG ERROR $detail" | tee -a "$log" >&2; }
finish() {
  [[ $status == error && -z $detail ]] && detail="$stage: the leg stopped unexpectedly (see logs/leg.log)"
  [[ -f $root/stack.json ]] && { python3 "$fixture" down --root "$root" >>"$log" 2>&1 || true; }
  rm -rf "$work"
  STATUS=$status DETAIL=$detail EXIT_CODE=$exit_code LEG=$leg OUT=$out SERVER_JSON=${server_json:-null} \
  AGENT_JSON=${agent_json:-null} FIXTURE_FROM=${fixture_from:-} LEG_NOTE=${leg_note:-} SUITE_COMMIT=$([[ -d $suite/.git ]] && git -C "$suite" rev-parse --verify -q HEAD) \
  node -e '
    const fs = require("fs"), e = process.env, t = JSON.parse(fs.readFileSync(process.argv[1]));
    const legDef = t.legs.find(l => l.leg === e.LEG) ?? {};
    const parse = s => { try { return JSON.parse(s); } catch { return null; } };
    fs.writeFileSync(`${e.OUT}/leg.json`, JSON.stringify({
      schema: 1, leg: e.LEG, cell: legDef.cell ?? "A", of: legDef.of ?? null, suite: legDef.suite, repository: legDef.repository, runs_on: legDef.runs_on,
      suite_ref: legDef.suite_ref, suite_commit: e.SUITE_COMMIT || null, status: e.STATUS, detail: e.DETAIL,
      exit_code: e.EXIT_CODE === "null" ? null : Number(e.EXIT_CODE), server: parse(e.SERVER_JSON),
      agent: parse(e.AGENT_JSON), fixture_from: e.FIXTURE_FROM || null, note: [legDef.note, e.LEG_NOTE].filter(Boolean).join("; ") || null,
      result: fs.existsSync(`${e.OUT}/result/result.json`) ? "result/result.json" : null,
    }, null, 2) + "\n");' "$tuple"
  echo "LEG $leg $status $detail"
  exit 0
}
trap finish EXIT

resolve_error=$(L resolve_error)
[[ -z $resolve_error ]] || { stage=resolve; fail "$resolve_error"; exit; }
# A cell that cannot test the build it names (an old-client cell whose client has no suite at its own commit)
# runs nothing and says why.
not_run=$(L not_run)
[[ -z $not_run ]] || { status=not_run detail=$not_run; exit; }

# 1. The Server under test. A release is fetched and checked against its SHA256SUMS. A commit was built by the
#    workflow (linux-server, checked against the build's own SHA256SUMS) and arrives in HARKLIGHT_E2E_SERVER_FILE.
#    On a Mac leg the workflow built the same commit on the runner and passes the folder in HARKLIGHT_E2E_SERVER_DIR.
stage="fetch server"
server_tag=$(q 't.parts.server.tag')
server_commit=$(q 't.parts.server.commit')
# The version the Server under test carries, as a tag, for "the release below it".
server_ref=${server_tag:-v$(q 't.parts.server.version')}
# Mac legs: the workflow built every Server commit the Mac legs need, one folder per commit.
if [[ -n ${HARKLIGHT_E2E_MAC_SERVERS:-} ]]; then HARKLIGHT_E2E_SERVER_DIR=$HARKLIGHT_E2E_MAC_SERVERS/$server_commit/server-package; fi
if [[ -n ${HARKLIGHT_E2E_SERVER_DIR:-} ]]; then
  [[ -f $HARKLIGHT_E2E_SERVER_DIR/BUILD_INFO ]] || { fail "no Server build in $HARKLIGHT_E2E_SERVER_DIR"; exit; }
  server_pkg=$HARKLIGHT_E2E_SERVER_DIR
  server_json=$(node -e 'process.stdout.write(JSON.stringify({ part: "server", tag: process.argv[1] || null, commit: process.argv[2], built_on_runner: true }))' "$server_tag" "$server_commit")
  if [[ ${HARKLIGHT_E2E_PINNED_PROOF:-} == true ]]; then
    if ! grep -Fxq "source_commit=$server_commit" "$server_pkg/BUILD_INFO"; then
      fail "Mac Server BUILD_INFO does not match $server_commit"; exit
    fi
    package_digest=$(tar -cf - -C "$server_pkg" . | shasum -a 256) || { fail "could not hash Mac Server package"; exit; }
    server_json=$(node -e '
      const fs = require("fs"), [original, dir, digest] = process.argv.slice(1);
      const build_info = fs.readFileSync(`${dir}/BUILD_INFO`, "utf8");
      process.stdout.write(JSON.stringify({ ...JSON.parse(original), platform: "macos-arm64",
        package_snapshot_sha256: digest, package_snapshot_format: "tar", build_info }));'       "$server_json" "$server_pkg" "${package_digest%% *}")
  fi
elif [[ -z $server_tag ]]; then
  [[ -f ${HARKLIGHT_E2E_SERVER_FILE:-} ]] || { fail "no Server package was built for commit $server_commit"; exit; }
  server_pkg=$HARKLIGHT_E2E_SERVER_FILE
  server_json=$(node -e 'process.stdout.write(JSON.stringify({ part: "server", tag: null, commit: process.argv[1], file: process.argv[2], built_from_commit: true }))' "$server_commit" "$server_pkg")
else
  server_json=$("$here/fetch.sh" server "$server_tag" "$work/server" 2>>"$log") || { fail "could not fetch Server $server_tag"; exit; }
  server_pkg=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$server_json")
fi

# Version cell C for a Server: the stack starts on the Server release below the candidate and the suite upgrades
# it to the candidate (HARKLIGHT_E2E_UPGRADE_SERVER_PACKAGE).
under_test_pkg=$server_pkg upgrade_server_pkg=""
start_tag=$(L 'start_server?.tag')
if [[ -n $start_tag ]]; then
  stage="fetch start server"
  upgrade_server_pkg=$server_pkg
  server_json=$(node -e 'process.stdout.write(JSON.stringify({ part: "server", tag: process.argv[1], upgrades_to: JSON.parse(process.argv[2]) }))' "$start_tag" "$server_json")
  if [[ -n ${HARKLIGHT_E2E_MAC_SERVERS:-} ]]; then
    server_pkg=$HARKLIGHT_E2E_MAC_SERVERS/$(L 'start_server.commit')/server-package
    [[ -f $server_pkg/BUILD_INFO ]] || { fail "no Mac build of Server $start_tag"; exit; }
  else
    start_json=$("$here/fetch.sh" server "$start_tag" "$work/start" 2>>"$log") || { fail "could not fetch Server $start_tag"; exit; }
    server_pkg=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$start_json")
  fi
fi

# 2. The Agent from the tuple: the identities the suite enrols use it.
stage="fetch agent"
agent_tag=$(q 't.parts.agent.tag') agent_commit=""
platform=linux-x86_64; [[ $(uname -s) == Darwin ]] && platform=macos-arm64
if [[ $(q 't.parts.agent.source') == commit ]]; then
  # An Agent candidate given as a commit: the workflow built it for this platform (agent-build).
  agent_commit=$(q 't.parts.agent.commit')
  [[ -f ${HARKLIGHT_E2E_AGENT_FILE:-} ]] || { fail "no Agent was built for commit $agent_commit"; exit; }
  agent_pkg=$HARKLIGHT_E2E_AGENT_FILE
  mkdir -p "$work/agent"
  agent_json=$(node -e 'process.stdout.write(JSON.stringify({ part: "agent", tag: null, commit: process.argv[1], file: process.argv[2], built_from_commit: true }))' "$agent_commit" "$agent_pkg")
else
  agent_json=$("$here/fetch.sh" agent "$agent_tag" "$work/agent" "$platform" 2>>"$log") || { fail "could not fetch Agent $agent_tag"; exit; }
  agent_pkg=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$agent_json")
fi
tar -xzf "$agent_pkg" -C "$work/agent" || { fail "could not unpack Agent ${agent_tag:-$agent_commit}"; exit; }
agent_bin=$(find "$work/agent" -type f -name harklight-agent -perm -100 | head -1)
[[ -n $agent_bin ]] || { fail "no harklight-agent binary in the Agent ${agent_tag:-$agent_commit} package"; exit; }

# The Agent suite upgrades from the newest release below the Agent under test.
# Leave the fixture absent if it cannot be fetched, as with the previous Server.
previous_agent_bin=""
if [[ $(L suite) == agent ]]; then
  stage="fetch previous agent"
  agent_ref=${agent_tag:-v$(q 't.parts.agent.version')}
  if previous_agent_json=$("$here/fetch.sh" agent "below:$agent_ref" "$work/previous-agent" "$platform" 2>>"$log"); then
    previous_agent_pkg=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$previous_agent_json")
    if tar -xzf "$previous_agent_pkg" -C "$work/previous-agent" >>"$log" 2>&1; then
      previous_agent_bin=$(find "$work/previous-agent" -type f -name harklight-agent -perm -100 | head -1)
    fi
  fi
  [[ -n $previous_agent_bin ]] || echo "LEG NOTE could not load the Agent release below $agent_ref" >>"$log"
fi

# Version cell C for an Agent: the Agent release below the candidate, as the compatibility harness's baseline.
baseline_bin=""
baseline_tag=$(L 'baseline_agent?.tag')
if [[ -n $baseline_tag ]]; then
  stage="fetch baseline agent"
  baseline_json=$("$here/fetch.sh" agent "$baseline_tag" "$work/baseline" "$platform" 2>>"$log") || { fail "could not fetch Agent $baseline_tag"; exit; }
  tar -xzf "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$baseline_json")" -C "$work/baseline" \
    || { fail "could not unpack Agent $baseline_tag"; exit; }
  baseline_bin=$(find "$work/baseline" -type f -name harklight-agent -perm -100 | head -1)
  [[ -n $baseline_bin ]] || { fail "no harklight-agent binary in the Agent $baseline_tag package"; exit; }
fi

# The Server release the one under test replaces, for suites that install or upgrade from it: the newest
# published release numbered below the Server under test. Only suites that use it need it, so a failed lookup
# or fetch leaves it empty (logged) and those suites report not_run.
stage="fetch previous server"
previous_pkg=""
if [[ -z ${HARKLIGHT_E2E_SERVER_DIR:-} ]]; then  # Mac legs run a Server built on the runner; a Linux package is no use there
  previous_pkg=$( ("$here/fetch.sh" server "below:$server_ref" "$work/previous" 2>>"$log") | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0)).file)' 2>>"$log") \
    || { previous_pkg=""; echo "LEG NOTE could not fetch the Server release below $server_ref" >>"$log"; }
fi

if [[ $(L stack) == true ]]; then
  # 3. The stack fixture. A Server commit or candidate under test brings its own when its package carries one;
  #    otherwise it comes from the Server release marked latest, or the Server's main until a release carries it.
  stage="fetch fixture"
  mkdir -p "$work/fixture"
  fixture=""
  # A candidate given as a tag counts too, unless this leg runs an older Server in its place (cell B).
  if [[ -z $server_tag || ( $(q 't.parts.server.candidate') == true && -z $(L 'overrides?.server') ) ]]; then
    if [[ -d $under_test_pkg && -f $under_test_pkg/fixtures/e2e-stack/stack ]]; then
      cp "$under_test_pkg/fixtures/e2e-stack/stack" "$work/fixture/stack" && fixture=$work/fixture/stack
    elif [[ -f $under_test_pkg ]]; then
      member=$(tar -tzf "$under_test_pkg" | grep -E '(^|/)fixtures/e2e-stack/stack$' | head -1 || true)
      [[ -n $member ]] && tar -xzf "$under_test_pkg" -C "$work/fixture" "$member" && fixture=$work/fixture/$member
    fi
    [[ -n $fixture ]] && fixture_from="harklight-server ${server_tag:-${server_commit:0:12}} (the Server under test)"
  fi
  if [[ -z $fixture ]]; then
    current_tag=$(node "$here/window.mjs" server --current | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0))[0].tag)') \
      || { fail "could not resolve the latest Server release"; exit; }
    if [[ $current_tag == "$server_tag" && -z ${HARKLIGHT_E2E_SERVER_DIR:-} ]]; then current_pkg=$under_test_pkg; else
      current_pkg=$( ("$here/fetch.sh" server current "$work/current" 2>>"$log") | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0)).file)') \
        || { fail "could not fetch the latest Server release $current_tag for its fixture"; exit; }
    fi
    member=$(tar -tzf "$current_pkg" | grep -E '(^|/)fixtures/e2e-stack/stack$' | head -1 || true)
    if [[ -n $member ]]; then
      tar -xzf "$current_pkg" -C "$work/fixture" "$member" || { fail "could not unpack the fixture from $current_tag"; exit; }
      fixture=$work/fixture/$member fixture_from="harklight-server $current_tag"
    else
      fixture=$work/fixture/stack
      curl -fsSL -o "$fixture" https://raw.githubusercontent.com/clickety-clacks/harklight-server/main/scripts/e2e-stack/stack \
        || { fail "could not fetch the stack fixture"; exit; }
      fixture_from="harklight-server main ($current_tag does not carry it yet)"
    fi
  fi
  chmod +x "$fixture"

  # 4. A Web candidate is built from its commit and laid over the Server's bundled Web.
  stage="web"
  web_opt=() web_dist=""
  if [[ $(q 't.parts.web.source') == commit ]]; then
    web_commit=$(q 't.parts.web.commit')
    ( git clone -q https://github.com/clickety-clacks/harklight-web "$work/web" && cd "$work/web" && git checkout -q "$web_commit" \
      && npm ci --no-audit --no-fund && npm run build ) >>"$log" 2>&1 || { fail "could not build Web $web_commit"; exit; }
    web_opt=(--web "$work/web/dist") web_dist=$work/web/dist
  fi
  # Version cell C for the Web: the stack starts on the bundled Web; the suite lays the candidate over it.
  upgrade_web_dist=""
  if [[ $(L upgrade) == web ]]; then upgrade_web_dist=$work/web/dist web_opt=() web_dist=""; fi

  # 5. Start the stack, with the fixture's push capture sink (stack.json servers.main.push_sink).
  stage="stack up"
  env_opt=()
  while IFS= read -r setting || [[ -n $setting ]]; do
    [[ -n $setting ]] || continue
    # Durable sign-in (S1) makes the Server refuse the one-use sign-in link, so the suite can sign in only
    # with a code. A fixture older than `owner sign-in-code` cannot make one: the leg runs without S1.
    if [[ $setting == ATTENTION_SERVER_SIGN_IN_S1=* ]] && ! grep -q 'sign-in-code' "$fixture"; then
      leg_note="run without durable sign-in (S1): the fixture from $fixture_from cannot make a sign-in code"
      echo "$leg_note" >>"$log"; continue
    fi
    env_opt+=(--env "$setting")
  done < <(q "(t.legs.find(l=>l.leg===\"$leg\").server_env ?? []).join(\"\\n\")")
  # The fixture picks each listener's port on its own; two listeners can be handed the same one, and the Server
  # then cannot bind the second (its web sign-in fails to start). Start again until every listener has its own.
  for attempt in 1 2 3 4 5; do
    python3 "$fixture" up --root "$root" --server-package "$server_pkg" --push-sink ${web_opt[@]+"${web_opt[@]}"} ${env_opt[@]+"${env_opt[@]}"} >>"$log" 2>&1 \
      || { cp "$root"/main/logs/*.log "$out/logs/" 2>/dev/null; fail "the Server did not start"; exit; }
    shared_port=$(node -e '
      const ports = Object.values(JSON.parse(require("fs").readFileSync(process.argv[1])).servers.main.ports);
      process.stdout.write(ports.length === new Set(ports).size ? "" : ports.join(","));' "$root/stack.json")
    [[ -z $shared_port ]] && break
    echo "LEG NOTE attempt $attempt: listeners share a port ($shared_port); starting the stack again" >>"$log"
    python3 "$fixture" down --root "$root" >>"$log" 2>&1 || true
    rm -rf "$root"/main "$root/stack.json"
  done
  [[ -z $shared_port ]] || { fail "the stack fixture gave two listeners the same port ($shared_port) on every attempt"; exit; }
  server_json=$(node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1])).servers.main;
    const f = JSON.parse(process.argv[2]);
    process.stdout.write(JSON.stringify({ tag: f.tag, version: s.version, package_sha256: s.package_sha256, source_commit: s.source_commit, ...(f.upgrades_to ? { upgrades_to: f.upgrades_to } : {}),
      ...(f.build_info ? { platform: f.platform, package_snapshot_sha256: f.package_snapshot_sha256,
        package_snapshot_format: f.package_snapshot_format, build_info: f.build_info } : {}) }));' \
    "$root/stack.json" "$server_json")

fi

# 5b. The Agent suite's real Claude Code journeys (AG-20, AG-21, AG-21b) run where a `claude` CLI and the test
#     Claude key are present: $TB_E2E_KEYS/claude holds the key (.credentials.json) and its kind. AG-21b installs
#     the Claude Code plugin at HARKLIGHT_E2E_CLAUDE_PLUGIN_REF (default: main).
claude_env=()
keys=${TB_E2E_KEYS:+$TB_E2E_KEYS/claude}
if [[ $(L suite) == agent && -n $keys && -f $keys/.credentials.json ]] && command -v claude >/dev/null; then
  stage="claude"
  if [[ $(cat "$keys/kind" 2>/dev/null) != api_key ]]; then
    leg_note=${leg_note:+$leg_note; }"the Claude Code journeys did not run: the test Claude credential is not an api_key"
  else
    claude_env=(HARKLIGHT_E2E_CLAUDE="$(command -v claude)" ANTHROPIC_API_KEY="$(<"$keys/.credentials.json")")
    plugin_ref=${HARKLIGHT_E2E_CLAUDE_PLUGIN_REF:-main}
    if git clone -q https://github.com/clickety-clacks/harklight-claude-plugin "$work/claude-plugin" >>"$log" 2>&1 \
      && git -C "$work/claude-plugin" checkout -q "$plugin_ref" >>"$log" 2>&1; then
      claude_env+=(HARKLIGHT_E2E_CLAUDE_PLUGIN="$work/claude-plugin")
      leg_note=${leg_note:+$leg_note; }"Claude Code plugin $plugin_ref at $(git -C "$work/claude-plugin" rev-parse HEAD)"
    else
      leg_note=${leg_note:+$leg_note; }"AG-21b did not run: could not check out harklight-claude-plugin $plugin_ref"
    fi
  fi
fi

# 5c. The Check A machine-name journeys (the Agent suite's IN-01f, the upgrade adapter's UP-06) read the
#     organisation's machine names from one private file: $TB_E2E_KEYS/check-a-hosts, one name per line.
#     The names never enter this public repository.
private_env=()
if [[ -n ${TB_E2E_KEYS:-} && -f $TB_E2E_KEYS/check-a-hosts ]]; then
  private_env=(HARKLIGHT_E2E_PRIVATE_HOSTS="$TB_E2E_KEYS/check-a-hosts" HARKLIGHT_E2E_PRIVATE_HOST_NAMES="$TB_E2E_KEYS/check-a-hosts")
elif [[ $(L suite) == agent ]]; then
  leg_note=${leg_note:+$leg_note; }"IN-01f did not run: the runner has no private machine-name file (\$TB_E2E_KEYS/check-a-hosts)"
fi

# 6. Run the suite, if its repository has one yet. An adapter leg runs suites/<adapter>/run from this
#    repository inside the checked-out repository of the existing check.
stage="suite"
# The Web's real URL Show journey runs in the Web's cell A: the Web candidate against the candidate Server and Agent,
# which all carry URL Show (the current releases, unless the tuple names older ones). Left unset it is silently left out of the Web suite.
url_show=""; [[ $(L suite) == web && $(L cell) == A ]] && url_show=1
entry=$(L entry) adapter=$(L adapter)
if [[ -n $adapter ]]; then runner=$here/../suites/$adapter/run; else runner=./e2e/run; fi
if [[ ${SUITE_CHECKOUT:-success} != success ]]; then
  status=error detail="could not check out $(L repository)@$(L suite_ref)"
elif [[ ! -e $suite/$entry ]]; then
  status=absent detail="$(L repository)@$([[ -d $suite/.git ]] && git -C "$suite" rev-parse --short HEAD || echo "?") has no $entry yet"
elif [[ ! -x $suite/$entry && -z $adapter ]]; then
  status=error detail="$entry is not executable"
else
  ( cd "$suite" && HARKLIGHT_E2E_SUITE=$(L suite) HARKLIGHT_E2E_STACK_TOOL=${fixture:-} HARKLIGHT_E2E_AGENT=$agent_bin \
      HARKLIGHT_E2E_SERVER_PACKAGE=$under_test_pkg HARKLIGHT_E2E_PREVIOUS_SERVER_PACKAGE=$previous_pkg \
      HARKLIGHT_E2E_AGENT_PACKAGE=$agent_pkg HARKLIGHT_E2E_PREVIOUS_AGENT=$previous_agent_bin \
      HARKLIGHT_E2E_WEB_VERSION=$(q 't.parts.web.commit') \
      HARKLIGHT_E2E_TUPLE=$tuple HARKLIGHT_E2E_LIB=$here HARKLIGHT_E2E_LEG=$leg HARKLIGHT_E2E_CELL=$(L cell) \
      HARKLIGHT_E2E_UPGRADE_SERVER_PACKAGE=$upgrade_server_pkg HARKLIGHT_E2E_UPGRADE_WEB_DIST=${upgrade_web_dist:-} HARKLIGHT_E2E_WEB_DIST=${web_dist:-} \
      HARKLIGHT_E2E_FOCUS_URL_SHOW=$url_show \
      HARKLIGHT_E2E_PREVIOUS_APP_COMMIT=$(L 'previous_app?.commit') HARKLIGHT_E2E_BASELINE_AGENT=$baseline_bin \
      env ${claude_env[@]+"${claude_env[@]}"} ${private_env[@]+"${private_env[@]}"} "$runner" --stack "$root/stack.json" --select "$(q "t.legs.find(l=>l.leg===\"$leg\").select ?? t.suite_select")" --out "$out/result" ) \
    >"$out/logs/suite.log" 2>&1
  exit_code=$?
  if [[ ! -f $out/result/result.json ]]; then status=error detail="the suite exited $exit_code without writing result.json"
  else
    # A suite counts every not_run row against `passed` (contract C2). One kind of row is not a failure of what is
    # under test: a journey that needs Claude Code (AG-20, AG-21) when this runner carries none, which says so in its
    # detail. A suite that finished, with at least one such row and every other row passing, passed; the rows stay
    # not_run in the report. A suite that did not finish (no finished_at) keeps its own verdict.
    node -e 'let r; try { r = JSON.parse(require("fs").readFileSync(process.argv[1])); } catch { process.exit(2); }
      const rows = r.operations ?? [], optional = o => o.status === "not_run" && /HARKLIGHT_E2E_CLAUDE/.test(o.detail ?? "");
      process.exit(r.passed === true || (r.finished_at != null && rows.some(optional) && rows.every(o => o.status === "pass" || optional(o))) ? 0 : 1)' "$out/result/result.json"
    case $? in
      0) status=passed
         # No test in the suite matches the selection: the leg ran nothing, so it is not_run, never passed.
         node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1]));
           process.exit((r.operations ?? []).some(o => o.status === "pass" || o.status === "fail") ? 0 : 1)' "$out/result/result.json" \
           || { status=not_run detail="no test in this suite matches the selection"; } ;;
      1) status=failed detail="see result/result.json" ;;
      *) status=error detail="the suite exited $exit_code and its result.json could not be read" ;;
    esac
    # A suite can say why it left selected tests out (result.json `note`); add it to the leg's own note.
    suite_note=$(node -e 'try { process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1])).note ?? "")); } catch {}' "$out/result/result.json")
    [[ -n $suite_note ]] && leg_note=${leg_note:+$leg_note; }$suite_note
    # Name the journeys left unrun for want of Claude Code, so a passed leg does not hide that they did not run.
    claude_note=$(node -e 'try { const r = JSON.parse(require("fs").readFileSync(process.argv[1])); if (r.passed !== true) { const n = (r.operations ?? []).filter(o => o.status === "not_run" && /HARKLIGHT_E2E_CLAUDE/.test(o.detail ?? "")).map(o => o.name.split(" ")[0]); if (n.length) process.stdout.write("Not run, no Claude Code (or tmux) on this runner: " + n.join(", ")); } } catch {}' "$out/result/result.json")
    [[ $status == passed && -n $claude_note ]] && leg_note=${leg_note:+$leg_note; }$claude_note
  fi
fi
cp "$root"/main/logs/*.log "$out/logs/" 2>/dev/null
cp "$root/fixture.log" "$out/logs/" 2>/dev/null
exit

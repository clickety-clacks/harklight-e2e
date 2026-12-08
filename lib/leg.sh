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
q() { node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1]));const f=new Function("t","return ("+process.argv[2]+")");const v=f(t);process.stdout.write(v==null?"":typeof v==="string"?v:JSON.stringify(v))' "$tuple" "$1"; }

L() { q "t.legs.find(l=>l.leg===\"$leg\").$1"; }
status=error detail="" exit_code=null stage=start
fail() { status=error; detail="$stage: $1"; echo "LEG ERROR $detail" | tee -a "$log" >&2; }
finish() {
  [[ $status == error && -z $detail ]] && detail="$stage: the leg stopped unexpectedly (see logs/leg.log)"
  [[ -f $root/stack.json ]] && { python3 "$fixture" down --root "$root" >>"$log" 2>&1 || true; }
  rm -rf "$work"
  STATUS=$status DETAIL=$detail EXIT_CODE=$exit_code LEG=$leg OUT=$out SERVER_JSON=${server_json:-null} \
  AGENT_JSON=${agent_json:-null} FIXTURE_FROM=${fixture_from:-} SUITE_COMMIT=$([[ -d $suite/.git ]] && git -C "$suite" rev-parse --verify -q HEAD) \
  node -e '
    const fs = require("fs"), e = process.env, t = JSON.parse(fs.readFileSync(process.argv[1]));
    const legDef = t.legs.find(l => l.leg === e.LEG) ?? {};
    const parse = s => { try { return JSON.parse(s); } catch { return null; } };
    fs.writeFileSync(`${e.OUT}/leg.json`, JSON.stringify({
      schema: 1, leg: e.LEG, suite: legDef.suite, repository: legDef.repository, runs_on: legDef.runs_on,
      suite_ref: legDef.suite_ref, suite_commit: e.SUITE_COMMIT || null, status: e.STATUS, detail: e.DETAIL,
      exit_code: e.EXIT_CODE === "null" ? null : Number(e.EXIT_CODE), server: parse(e.SERVER_JSON),
      agent: parse(e.AGENT_JSON), fixture_from: e.FIXTURE_FROM || null, note: legDef.note ?? null,
      result: fs.existsSync(`${e.OUT}/result/result.json`) ? "result/result.json" : null,
    }, null, 2) + "\n");' "$tuple"
  echo "LEG $leg $status $detail"
  exit 0
}
trap finish EXIT

# 1. The Server under test. A release is fetched and checked against its SHA256SUMS. A commit was built by the
#    workflow (linux-server, checked against the build's own SHA256SUMS) and arrives in HARKLIGHT_E2E_SERVER_FILE.
#    On a Mac leg the workflow built the same commit on the runner and passes the folder in HARKLIGHT_E2E_SERVER_DIR.
stage="fetch server"
server_tag=$(q 't.parts.server.tag')
server_commit=$(q 't.parts.server.commit')
# The version the Server under test carries, as a tag, for "the release below it".
server_ref=${server_tag:-v$(q 't.parts.server.version')}
if [[ -n ${HARKLIGHT_E2E_SERVER_DIR:-} ]]; then
  [[ -f $HARKLIGHT_E2E_SERVER_DIR/BUILD_INFO ]] || { fail "no Server build in $HARKLIGHT_E2E_SERVER_DIR"; exit; }
  server_pkg=$HARKLIGHT_E2E_SERVER_DIR
  server_json=$(node -e 'process.stdout.write(JSON.stringify({ part: "server", tag: process.argv[1] || null, commit: process.argv[2], built_on_runner: true }))' "$server_tag" "$server_commit")
elif [[ -z $server_tag ]]; then
  [[ -f ${HARKLIGHT_E2E_SERVER_FILE:-} ]] || { fail "no Server package was built for commit $server_commit"; exit; }
  server_pkg=$HARKLIGHT_E2E_SERVER_FILE
  server_json=$(node -e 'process.stdout.write(JSON.stringify({ part: "server", tag: null, commit: process.argv[1], file: process.argv[2], built_from_commit: true }))' "$server_commit" "$server_pkg")
else
  server_json=$("$here/fetch.sh" server "$server_tag" "$work/server" 2>>"$log") || { fail "could not fetch Server $server_tag"; exit; }
  server_pkg=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$server_json")
fi

# 2. The Agent from the tuple: the identities the suite enrols use it.
stage="fetch agent"
agent_tag=$(q 't.parts.agent.tag')
platform=linux-x86_64; [[ $(uname -s) == Darwin ]] && platform=macos-arm64
agent_json=$("$here/fetch.sh" agent "$agent_tag" "$work/agent" "$platform" 2>>"$log") || { fail "could not fetch Agent $agent_tag"; exit; }
tar -xzf "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$agent_json")" -C "$work/agent" \
  || { fail "could not unpack Agent $agent_tag"; exit; }
agent_pkg=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).file)' "$agent_json")
agent_bin=$(find "$work/agent" -type f -name harklight-agent -perm -100 | head -1)
[[ -n $agent_bin ]] || { fail "no harklight-agent binary in the Agent $agent_tag package"; exit; }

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
  # 3. The stack fixture: from the Server release marked latest, or the Server's main until a release carries it.
  stage="fetch fixture"
  current_tag=$(node "$here/window.mjs" server --current | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0))[0].tag)') \
    || { fail "could not resolve the latest Server release"; exit; }
  if [[ $current_tag == "$server_tag" && -z ${HARKLIGHT_E2E_SERVER_DIR:-} ]]; then current_pkg=$server_pkg; else
    current_pkg=$( ("$here/fetch.sh" server current "$work/current" 2>>"$log") | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0)).file)') \
      || { fail "could not fetch the latest Server release $current_tag for its fixture"; exit; }
  fi
  mkdir -p "$work/fixture"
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
  chmod +x "$fixture"

  # 4. A Web candidate is built from its commit and laid over the Server's bundled Web.
  stage="web"
  web_opt=()
  if [[ $(q 't.parts.web.source') == commit ]]; then
    web_commit=$(q 't.parts.web.commit')
    ( git clone -q https://github.com/clickety-clacks/harklight-web "$work/web" && cd "$work/web" && git checkout -q "$web_commit" \
      && npm ci --no-audit --no-fund && npm run build ) >>"$log" 2>&1 || { fail "could not build Web $web_commit"; exit; }
    web_opt=(--web "$work/web/dist")
  fi

  # 5. Start the stack, with the fixture's push capture sink (stack.json servers.main.push_sink).
  stage="stack up"
  python3 "$fixture" up --root "$root" --server-package "$server_pkg" --push-sink ${web_opt[@]+"${web_opt[@]}"} >>"$log" 2>&1 \
    || { cp "$root"/main/logs/*.log "$out/logs/" 2>/dev/null; fail "the Server did not start"; exit; }
  server_json=$(node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1])).servers.main;
    const f = JSON.parse(process.argv[2]);
    process.stdout.write(JSON.stringify({ tag: f.tag, version: s.version, package_sha256: s.package_sha256, source_commit: s.source_commit }));' \
    "$root/stack.json" "$server_json")

fi

# 6. Run the suite, if its repository has one yet. An adapter leg runs suites/<adapter>/run from this
#    repository inside the checked-out repository of the existing check.
stage="suite"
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
      HARKLIGHT_E2E_SERVER_PACKAGE=$server_pkg HARKLIGHT_E2E_PREVIOUS_SERVER_PACKAGE=$previous_pkg \
      HARKLIGHT_E2E_AGENT_PACKAGE=$agent_pkg HARKLIGHT_E2E_WEB_VERSION=$(q 't.parts.web.commit') \
      HARKLIGHT_E2E_TUPLE=$tuple HARKLIGHT_E2E_LIB=$here \
      "$runner" --stack "$root/stack.json" --select "$(q 't.suite_select')" --out "$out/result" ) \
    >"$out/logs/suite.log" 2>&1
  exit_code=$?
  if [[ ! -f $out/result/result.json ]]; then status=error detail="the suite exited $exit_code without writing result.json"
  else
    node -e 'let r; try { r = JSON.parse(require("fs").readFileSync(process.argv[1])); } catch { process.exit(2); }
      process.exit(r.passed === true ? 0 : 1)' "$out/result/result.json"
    case $? in
      0) status=passed ;;
      1) status=failed detail="see result/result.json" ;;
      *) status=error detail="the suite exited $exit_code and its result.json could not be read" ;;
    esac
  fi
fi
cp "$root"/main/logs/*.log "$out/logs/" 2>/dev/null
cp "$root/fixture.log" "$out/logs/" 2>/dev/null
exit

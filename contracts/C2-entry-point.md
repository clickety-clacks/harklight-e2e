# C2: the suite entry point and `result.json`

Every Harklight repository that has end-to-end tests offers one entry point with this contract. The
runner in this repository calls it once per leg; a person or an agent can call it by hand against a
stack they started themselves.

```
e2e/run --stack <stack.json> --select <areas|all> --out <dir>
```

`e2e/run` is an executable file at that path in the suite's repository (any language; a shell
script that calls the real test tool is typical). The runner calls it from the root of the suite's
checkout and passes absolute paths; when called by hand, relative paths are relative to the current
directory.

## Inputs

| Option | Meaning |
|---|---|
| `--stack <stack.json>` | The stack to test against, written by the stack fixture (contract C1, `scripts/e2e-stack/README.md` in harklight-server). Every address, port, certificate, identity and credential path comes from this file. A suite never reads a Server's state folder, environment file or ports any other way |
| `--select <areas\|all>` | `all`, or a comma-separated list of area names from [C3](C3-areas.md). The suite runs the tests that name at least one selected area. A selected area with no tests in this suite runs nothing |
| `--out <dir>` | Where the suite writes `result.json` and its evidence. Created if missing |

The runner passes only these three options. Everything else it supplies in the environment. A suite
must not require other command-line options; for use by hand it may accept more, documented in its own
README.

| Variable | Meaning |
|---|---|
| `HARKLIGHT_E2E_SUITE` | Which suite to run, by its `suite` name (below). A repository with more than one suite reads it to choose: the app repository runs `ios-iphone`, `ios-ipad` or `app-lib` from one `e2e/run`. A repository with one suite may ignore it |
| `HARKLIGHT_E2E_STACK_TOOL` | Path to the stack fixture's `stack` script, for the verbs a suite calls (`enroll`, `owner`, `person`, `seed`, `stop`, `start`, `upgrade`). Always pass `--root` from `stack.json` |
| `HARKLIGHT_E2E_AGENT` | Path to the `harklight-agent` binary under test, for identities the suite enrols itself. Identities already in `stack.json` carry their own `agent` path |
| `HARKLIGHT_E2E_WEB_VERSION` | The Web commit under test: a Web candidate, or the Web bundled in the Server under test. For the report; a suite needs it only if it records `versions.web` |
| `HARKLIGHT_E2E_SERVER_PACKAGE` | The Server under test, for suites that bring up Servers of their own. On Linux legs, the checksum-verified `.tar.gz`: the release file, or for a Server candidate given as a commit, the package the run built from it; on Mac legs, the package folder built on the runner from the same commit |
| `HARKLIGHT_E2E_PREVIOUS_SERVER_PACKAGE` | Path to the Server release that the Server under test replaces (checksum-verified `.tar.gz`): the newest published release numbered below the Server under test. For install and upgrade journeys. Empty if it could not be fetched, and always empty on Mac legs (a Linux package cannot run there); a journey that needs it then reports `not_run` |
| `HARKLIGHT_E2E_AGENT_PACKAGE` | Path to the Agent release archive under test (checksum-verified `.tar.gz`; `HARKLIGHT_E2E_AGENT` is the binary inside it) |
| `HARKLIGHT_E2E_<NAME>` | Anything else a suite needs (a Web `dist` folder, a built app). Each suite documents the names it reads |

**Who owns the stack.** The runner starts the stack (`up`) before the call and removes it (`down`)
after. The suite may change it through the fixture's verbs while it runs, but does not call `down`.
The exception is the runner's own adapter legs in this repository (`suites/`), which wrap existing
checks that start their own Servers: the runner starts no stack for them, and the `--stack` path it
passes does not exist.

## Output: `<out>/result.json`

The shape follows `result.json` from Tightbeam's `compat/harklight` check (`versions`, `operations`,
`passed`), so both projects' reports read the same. The JSON Schema is
[`result.schema.json`](result.schema.json).

**Write it first, then update it.** Before running anything, write `result.json` with every selected
test as a `not_run` row (`detail`: "not reached") and `passed: false`. Rewrite it as each test
finishes. A suite that crashes part-way then leaves a report that names what it never reached and
cannot read as passed. A selection with no tests in this suite writes an empty `operations` list and
`passed: true`.

```json
{
  "schema": 1,
  "suite": "agent",
  "suite_commit": "<40-hex commit of the test code that ran>",
  "select": ["chat", "files"],
  "versions": { "server": "0.2.46", "agent": "0.2.17" },
  "servers": {
    "main": { "version": "0.2.46", "package_sha256": "<sha256 or null>", "source_commit": "<40 hex or null>" }
  },
  "started_at": "2026-12-08T18:00:00Z",
  "finished_at": "2026-12-08T18:09:41Z",
  "operations": [
    {
      "name": "AG-03 chat both ways",
      "areas": ["chat"],
      "status": "pass",
      "detail": "",
      "duration_ms": 41200,
      "evidence": "evidence/AG-03/",
      "stands_in": [],
      "checks": [ { "pass": true, "detail": "person reply reached the agent" } ]
    }
  ],
  "passed": true
}
```

Required in every report: `schema`, `suite`, `suite_commit`, `select`, `versions`, `servers`,
`operations`, `passed`, and in each row `name`, `areas` and `status`. The other fields are optional
but should be written whenever the suite knows them.

| Field | Meaning |
|---|---|
| `schema` | `1`. Fields are only ever added |
| `suite` | The suite's name: `agent`, `web`, `ios-iphone`, `ios-ipad`, `app-lib`, `hosted`, `tightbeam`, `upgrade`, `install`, `pack` |
| `suite_commit` | The commit of the test code that ran. A driver's tests come from that driver's own version: the released Agent's tests run at the released Agent's tag |
| `select` | `"all"`, or the list of area names as given |
| `versions` | Version of every part the suite exercised, keyed by part: `server`, `agent`, `web`, `app`, `hosted`, `tightbeam`, `pack`. Use the commit when a part is not a release |
| `servers` | For each Server in `stack.json`: its `version`, `package_sha256` and `source_commit`, copied from `stack.json` |
| `started_at`, `finished_at` | UTC, ISO 8601. `finished_at` is `null` until the suite finishes |
| `operations` | One row per test that the selection chose |
| `operations[].name` | Stable test name, starting with its journey id where it has one (`AG-03`, `IOS-01`) |
| `operations[].areas` | The C3 areas the test covers |
| `operations[].status` | `pass`, `fail` or `not_run`. `not_run` is a selected test that could not be attempted; `detail` says why |
| `operations[].detail` | Empty on pass; the first failure or the reason it did not run |
| `operations[].duration_ms` | Wall time of the test, or `null` if it did not run |
| `operations[].evidence` | Path relative to `--out` holding the test's logs, screenshots or traces, or `null` |
| `operations[].stands_in` | Outside services replaced by a test mode or a capture sink (`apns`, `email`, `stripe`). Everything Harklight's own is real |
| `operations[].checks` | Optional. The individual assertions, `{pass, detail}`, as in `compat/harklight` |
| `passed` | `true` only if every row is `pass`. A `not_run` row counts against the result |

## Exit code

`0` when `passed` is true. `1` when any selected test failed or did not run. `2` when the options
could not be read. The runner reads `result.json` either way; a leg that leaves no `result.json` is
reported as a failed leg with the suite's log attached. A failing leg never stops the other legs.

## The merged report

The runner merges every leg's `result.json` into one `e2e-report.json` and a summary page. That file
is defined with the runner (package E2); it carries each leg's `result.json` unchanged.

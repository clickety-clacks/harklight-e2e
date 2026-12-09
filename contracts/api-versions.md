# API versions and the clients that speak them

Each Harklight client build declares one dated API version in the `Harklight-Api-Version` request
header (or `?api_version=` where a header cannot be set). A build that sends none speaks the baseline,
`2026-12-09`. The Server answers every client in the version it declared, so an old client keeps working
after the Server changes. The rules are in the Server's `docs/api-versions.md`.

[`api-versions.json`](api-versions.json) lists every API version the Server still supports and, for each,
the last released build of each client that speaks it:

| Field | Meaning |
|---|---|
| `baseline` | The version a client that declares none gets |
| `versions[].version` | The version's date, `YYYY-MM-DD` |
| `versions[].summary` | What the version changed, in one line |
| `versions[].clients.agent` | The last `harklight-agent` release tag pinned to this version |
| `versions[].clients.web` | The last `harklight-web` commit pinned to it that was released (bundled in a Server release, or published on Hosted) |
| `versions[].clients.app` | The last `harklight-app` commit pinned to it that was released (public TestFlight or the App Store) |
| `versions[].clients.tightbeam` | The last Tightbeam release whose Harklight pin is this version |

A client missing from an entry has no released build at that version yet; its cell does not run.

**Keep it current.** When a client release moves its pin, its entry moves to the new version and the
version it left keeps its last build there. When a client releases again at the same pin, its entry under
that version moves to the new release. When a version is retired, its entry is removed. The runner reads
the file at run time, so nothing else changes with it.

For the baseline, the entries are the releases current on 2026-12-09: Agent 0.2.18, the Web bundled in
Server 0.2.48, the app on public TestFlight and Tightbeam 0.1.17+7393. None of them sends a version.

## Where the table is used

- **Old-client cells.** A Server release run (`select=full` with a Server candidate) adds, for every
  version in the table, a cell B leg per client: that version's client against the candidate Server,
  running that client's own suite from its own version ([C2](C2-entry-point.md#version-cells)). A cell whose
  client is already the build cell A runs is not repeated; the run's notes say so. A cell whose client has no
  suite (`e2e/run`) at its own version is listed as not run with that reason: it never tests another build,
  such as `main`, under the old client's label. These legs are report
  only: they appear in the report and the summary but do not decide whether the run passed. Whether they
  block a Server release is the release owner's call; making them count is removing `report_only` from them
  in `lib/tuple.mjs`.
- **Mixed-version journeys** (`suites/mixed-version`): the baseline clients in this table and the clients
  under test, on one stack and one account.

# Instrumented E2E performance

The [E2E performance workflow](../.github/workflows/performance.yml) runs nightly against
the App and Server main commits. Dispatch it manually to choose an App or Server branch,
tag or SHA and to enable Server profiling.

```sh
gh workflow run performance.yml -R clickety-clacks/harklight-e2e \
  -f app_ref=main -f server_ref=main -f server_profile=true
```

The workflow summary and the `performance-report` artifact contain counts and p50, p95 and
p99 of each metric and the source revisions tested. The workflow has its own status and
artifacts, outside PR and release E2E. It measures performance without pass thresholds.
One hosted Mac runs iPhone and iPad in order, with a separate simulator, fixture state and
artifact for each. Performance runs share a concurrency group. A new request can replace a
pending run while the active run continues.
Use matching fixture settings, runner or simulator models and units when comparing runs.
Percentiles use nearest rank. With few observations, p95 and p99 can both be the maximum.

## Running another suite

Put an executable adapter at `perf/run` in the suite repository (or pass `--adapter`).
The runner executes it from the source checkout with the absolute artifact directory as its
single argument. Use a fresh output directory per run. The runner provides an empty
`PERF_SCRATCH_DIR` for disposable fixture data and removes it after the adapter exits.
Set up services or desktop sessions in the adapter and use its teardown routine to
stop them and restore state on success or failure. A caller that needs exclusive access
to a real desktop can run the whole command under its existing desktop lock.
Send command output to stdout or stderr for `adapter.log`. Write raw traces, fixture
sizes, platform details and performance evidence to the output directory. Exit nonzero
if the suite cannot finish, keeping any partial evidence available.

Write UTF-8 `samples.tsv` at the top of the output directory with this header:

```tsv
journey	metric	unit	value
cold_open	elapsed	ms	321.8
cold_open	peak_memory	bytes	73400320
```

Write one finite numeric observation per row, using the same journey, metric and unit
for repeated observations of the same quantity. Document measurements that are unavailable.
The runner writes `result.json` with schema version, suite, status, errors, git revisions,
platform, start time, elapsed time, and the count and percentiles per group. It summarizes
partial samples when an adapter fails and preserves the failing status.

Other projects can check out a pinned revision of this repository and call the two Python
commands from their own workflows. The runner uses only Python 3.10+'s standard library.
Each project chooses its runners and fixtures and supplies its adapter.

```sh
python3 harklight-e2e/perf/runner.py run --source project --suite example --out artifacts/example
python3 harklight-e2e/perf/runner.py report --results artifacts --out report example
```

Use `--dependency NAME PATH` to include another checkout's exact commit, or
`--revision NAME REVISION` for a released binary identified by its tag and checksum.
For the report, pass the directory names of the expected suites beneath `--results`.
An absent result is listed as missing. Store the combined `report.json`, `summary.md`,
and individual suite artifacts in the CI run.

## Comparing runs

When dispatching the workflow, set `baseline_run_id` to the ID from an earlier
performance run's URL. The workflow reads that run's `performance-report` artifact
and includes changes in p50, p95 and p99. For local reports, pass an earlier
`report.json` with `--baseline`.
Choose a baseline with the same fixture settings and an equivalent runner or simulator.
The comparison matches successful suites by name and OS/architecture, then matches
each journey, metric and unit. It records the baseline revisions and signed changes
in the original units. Keep successive reports for a trend against the same baseline.

// Merge every leg's outcome into one e2e-report.json and a summary page.
//
// Usage: node lib/report.mjs <tuple.json> <legs dir> <out dir>
//   <legs dir> holds one folder per leg, each with leg.json and, when the suite ran, result/result.json.
// Writes <out>/e2e-report.json and <out>/summary.md. Exits 0 when the run passed, 1 otherwise.
//
// A leg whose repository has no suite yet is "absent", and a leg in which no test matches the selection is
// "not_run": both are listed, not counted. Until every part has a suite, "full" means every suite that exists.
import fs from 'node:fs';
import path from 'node:path';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** What a version cell changes from cell A, in words. */
export function variant(def) {
  const said = [];
  if (def.api_version) said.push(`API ${def.api_version} clients`);
  for (const [part, p] of Object.entries(def.overrides ?? {})) said.push(`${part} ${p.tag ?? p.commit ?? p.source}`);
  if (def.start_server) said.push(`Server ${def.start_server.tag} upgraded to the candidate`);
  if (def.baseline_agent) said.push(`Agent ${def.baseline_agent.tag} upgraded in place to the candidate, and back`);
  if (def.upgrade === 'web') said.push('the bundled Web replaced by the candidate in the same browser profile');
  if (def.upgrade === 'app') said.push(`the public TestFlight app (${def.previous_app?.commit?.slice(0, 12) ?? '?'}) replaced by the candidate`);
  return said.join('; ');
}

export function merge(tuple, legDirs, run) {
  const legs = [];
  for (const def of tuple.legs) {
    const cellOf = { cell: def.cell ?? 'A', variant: variant(def), ...(def.report_only ? { report_only: true } : {}) };
    const dir = legDirs[def.leg];
    const legFile = dir && path.join(dir, 'leg.json');
    if (!legFile || !fs.existsSync(legFile)) {
      legs.push({ leg: def.leg, suite: def.suite, repository: def.repository, runs_on: def.runs_on,
        suite_ref: def.suite_ref, ...cellOf, status: 'error', detail: 'the leg left no leg.json (its job did not finish)', result: null });
      continue;
    }
    const leg = read(legFile);
    if (leg.result) {
      try { leg.result = read(path.join(dir, leg.result)); } catch (error) {
        leg.result = null;
        leg.status = 'error';
        leg.detail = `result.json could not be read: ${error.message}`;
      }
    }
    // A leg in which no test ran (no test in its suite matches the selection) is not_run, never passed.
    if (leg.status === 'passed' && !leg.result?.operations?.some(op => op.status === 'pass' || op.status === 'fail')) {
      leg.status = 'not_run';
      leg.detail = [leg.detail, 'no test in this suite matches the selection'].filter(Boolean).join('; ');
    }
    legs.push({ ...leg, ...cellOf });
  }
  // Absent legs (no suite yet) and not_run legs (no test matched) are listed, not counted: the run passes when at
  // least one leg ran tests and every leg that ran tests passed. Report-only legs (the old-client cells,
  // contracts/api-versions.md) are listed and totalled but never decide the verdict.
  const counted = legs.filter(leg => leg.status !== 'absent' && leg.status !== 'not_run' && !leg.report_only);
  // A part counts as tested only when a leg that exercises it executed at least one test.
  const ran = legs.filter(leg => leg.result?.operations?.some(op => op.status === 'pass' || op.status === 'fail'));
  const tested = new Set(ran.flatMap(leg => tuple.legs.find(def => def.leg === leg.leg)?.exercises ?? []));
  const parts = Object.fromEntries(Object.entries(tuple.parts).map(([name, part]) => [name, { ...part, tested: tested.has(name) }]));
  const tests = legs.flatMap(leg => (leg.result?.operations ?? []).map(op => ({ leg: leg.leg, ...op })));
  return {
    schema: 1,
    kind: tuple.kind,
    select: tuple.select,
    change: tuple.change,
    flag: tuple.flag,
    notes: tuple.notes ?? [],
    run,
    tuple: parts,
    legs,
    tests,
    totals: {
      legs: legs.length,
      legs_run: counted.length,
      legs_absent: legs.filter(leg => leg.status === 'absent').length,
      legs_not_run: legs.filter(leg => leg.status === 'not_run').length,
      legs_report_only: legs.filter(leg => leg.report_only).length,
      tests: tests.length,
      pass: tests.filter(t => t.status === 'pass').length,
      fail: tests.filter(t => t.status === 'fail').length,
      not_run: tests.filter(t => t.status === 'not_run').length,
    },
    passed: counted.length > 0 && counted.every(leg => leg.status === 'passed'),
  };
}

const describe = part => part.tag ?? (part.commit ? part.commit.slice(0, 12) : part.ref ?? part.source);
const cell = text => String(text ?? '').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');

export function summary(report) {
  const lines = [];
  const verdict = report.passed ? 'passed' : report.totals.legs_run === 0 ? 'no test ran' : 'failed';
  lines.push(`# Harklight e2e: ${verdict}`, '');
  lines.push(`Selection \`${report.select}\` (${report.kind})` +
    (report.change ? ` · change ${report.change}` : '') + (report.flag ? ` · flag ${report.flag}` : '') +
    (report.run?.url ? ` · [run](${report.run.url})` : ''), '');
  lines.push('| Part | Build | Source | Tested in this run |', '|---|---|---|---|');
  for (const [name, part] of Object.entries(report.tuple)) {
    lines.push(`| ${name} | ${describe(part)}${part.candidate ? ' (candidate)' : ''} | ${part.source} | ${part.tested ? 'yes' : 'no'} |`);
  }
  lines.push('', '| Leg | Cell | Runner | Tests from | Status | Pass | Fail | Not run | Detail |', '|---|---|---|---|---|---:|---:|---:|---|');
  for (const leg of report.legs) {
    const ops = leg.result?.operations ?? [];
    const n = status => ops.filter(op => op.status === status).length;
    lines.push(`| ${leg.leg}${leg.report_only ? ' (report only)' : ''} | ${leg.cell}${leg.variant ? `: ${cell(leg.variant)}` : ''} | ${leg.runs_on ?? ''} | ${leg.repository ?? ''}@${(leg.suite_commit ?? leg.suite_ref ?? '').slice(0, 12)} | ` +
      `${leg.status} | ${n('pass')} | ${n('fail')} | ${n('not_run')} | ${cell([leg.detail, leg.note].filter(Boolean).join('; '))} |`);
  }
  const reportOnly = new Set(report.legs.filter(leg => leg.report_only).map(leg => leg.leg));
  const isHostedIos = t => t.leg === 'hosted-ios-iphone' || t.leg === 'hosted-ios-ipad';
  const hostedIos = report.tests.filter(isHostedIos);
  if (hostedIos.length) {
    lines.push('', '## Hosted simulator journeys', '', '| Leg | Journey | Status | Detail |', '|---|---|---|---|');
    for (const t of hostedIos) {
      lines.push(`| ${t.leg} | ${cell(t.name)} | ${t.status} | ${cell(t.detail)} |`);
    }
  }
  const bad = report.tests.filter(t => t.status !== 'pass' && !isHostedIos(t));
  if (bad.length) {
    lines.push('', '## Not passed', '', '| Leg | Test | Areas | Status | Detail |', '|---|---|---|---|---|');
    for (const t of bad) {
      lines.push(`| ${t.leg}${reportOnly.has(t.leg) ? ' (report only)' : ''} | ${t.name} | ${(t.areas ?? []).join(', ')} | ${t.status} | ${cell(t.detail)} |`);
    }
  }
  if (reportOnly.size) lines.push('', `Report only (listed, not counted in the verdict): ${[...reportOnly].join(', ')}.`);
  for (const note of report.notes ?? []) lines.push('', note);
  const notRun = report.legs.filter(leg => leg.status === 'not_run');
  if (notRun.length) lines.push('', `Legs with no tests run: ${notRun.map(leg => leg.leg).join(', ')}.`);
  const absent = report.legs.filter(leg => leg.status === 'absent');
  if (absent.length) lines.push('', `Not yet counted (no suite yet): ${absent.map(leg => leg.leg).join(', ')}.`);
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').at(-1))) {
  const [tupleFile, legsDir, out] = process.argv.slice(2);
  if (!out) { process.stderr.write('Usage: node lib/report.mjs <tuple.json> <legs dir> <out dir>\n'); process.exit(2); }
  const tuple = read(tupleFile);
  const legDirs = {};
  if (fs.existsSync(legsDir)) {
    for (const entry of fs.readdirSync(legsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(legsDir, entry.name, 'leg.json');
      if (fs.existsSync(file)) legDirs[read(file).leg] = path.join(legsDir, entry.name);
    }
  }
  const e = process.env;
  const run = e.GITHUB_RUN_ID ? { id: e.GITHUB_RUN_ID, attempt: e.GITHUB_RUN_ATTEMPT, repository: e.GITHUB_REPOSITORY,
    commit: e.HARNESS_SHA || e.GITHUB_SHA, workflow_commit: e.GITHUB_SHA, url: `${e.GITHUB_SERVER_URL}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}` } : null;
  const report = merge(tuple, legDirs, run);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'e2e-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'summary.md'), summary(report));
  process.stdout.write(summary(report));
  process.exit(report.passed ? 0 : 1);
}

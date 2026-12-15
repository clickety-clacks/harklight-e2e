#!/usr/bin/env python3
"""Run an E2E performance adapter and summarize its samples."""

import argparse
from collections import defaultdict
import csv
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import time


COLUMNS = ["journey", "metric", "unit", "value"]
PERCENTILES = (50, 95, 99)


def read_samples(path):
    groups = defaultdict(list)
    with path.open(newline="", encoding="utf-8") as samples:
        reader = csv.reader(samples, delimiter="\t")
        if next(reader, None) != COLUMNS:
            raise ValueError(f"{path.name} must have the header: {COLUMNS}")
        for row in reader:
            if len(row) != len(COLUMNS) or not all(row[:3]):
                raise ValueError(f"{path.name}:{reader.line_num}: expected journey, metric, unit and value")
            journey, metric, unit, value = row
            try:
                value = float(value)
            except ValueError:
                raise ValueError(f"{path.name}:{reader.line_num}: value must be a number") from None
            if not math.isfinite(value):
                raise ValueError(f"{path.name}:{reader.line_num}: value must be finite")
            groups[journey, metric, unit].append(value)
    if not groups:
        raise ValueError(f"{path.name} has no measurements")
    return [
        summarize_samples(journey, metric, unit, values)
        for (journey, metric, unit), values in sorted(groups.items())
    ]


def summarize_samples(journey, metric, unit, values):
    ordered = sorted(values)
    return {
        "journey": journey,
        "metric": metric,
        "unit": unit,
        "count": len(ordered),
        **{f"p{p}": ordered[math.ceil(len(ordered) * p / 100) - 1] for p in PERCENTILES},
    }


def revision(path):
    return subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=path, text=True
    ).strip()


def run(args):
    source = args.source.resolve()
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    started = datetime.now(timezone.utc)
    timer = time.monotonic()
    result = {
        "schema_version": 1,
        "suite": args.suite,
        "started_at": started.isoformat(timespec="seconds"),
        "platform": {"system": platform.system(), "architecture": platform.machine()},
        "revisions": {},
        "metrics": [],
        "errors": [],
    }
    try:
        result["revisions"]["source"] = revision(source)
        for name, path in args.dependency:
            result["revisions"][name] = revision(path)
        result["revisions"].update(args.revision)
        with (
            tempfile.TemporaryDirectory(prefix="perf-") as scratch,
            (output / "adapter.log").open("w", encoding="utf-8") as log,
        ):
            adapter = subprocess.run(
                [source / args.adapter, output],
                cwd=source,
                env={**os.environ, "PERF_SCRATCH_DIR": scratch},
                stdout=log,
                stderr=subprocess.STDOUT,
                check=False,
            )
        if adapter.returncode:
            result["errors"].append(f"Adapter exited with status {adapter.returncode}. See adapter.log.")
        if not adapter.returncode or (output / "samples.tsv").exists():
            result["metrics"] = read_samples(output / "samples.tsv")
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        result["errors"].append(str(error))

    result["elapsed_seconds"] = round(time.monotonic() - timer, 3)
    result["status"] = "failed" if result["errors"] else "passed"
    write_json(output / "result.json", result)
    for error in result["errors"]:
        print(error, file=sys.stderr)
    return int(bool(result["errors"]))


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def cell(value):
    return str(value).replace("|", "\\|").replace("\n", " ")


def markdown(results):
    lines = ["# E2E performance", ""]
    for result in results:
        lines.extend([f"## {result['suite']} ({result['status']})", ""])
        for name, sha in result["revisions"].items():
            lines.append(f"- {name} revision `{sha}`")
        for error in result["errors"]:
            lines.append(f"- {error}")
        lines.append("")
        if result["metrics"]:
            fields = (*COLUMNS[:3], "count", *(f"p{p}" for p in PERCENTILES))
            lines.extend([
                "| Journey | Metric | Unit | Samples | p50 | p95 | p99 |",
                "| --- | --- | --- | ---: | ---: | ---: | ---: |",
            ])
            for entry in result["metrics"]:
                lines.append("| " + " | ".join(cell(entry[key]) for key in fields) + " |")
            lines.append("")
        if comparison := result.get("comparison"):
            revisions = ", ".join(f"{name} `{sha}`" for name, sha in comparison["revisions"].items())
            lines.extend([
                f"Change from baseline ({revisions}, {comparison['started_at']})",
                "",
                "| Journey | Metric | Unit | p50 change | p95 change | p99 change |",
                "| --- | --- | --- | ---: | ---: | ---: |",
            ])
            for entry in comparison["metrics"]:
                labels = [cell(entry[key]) for key in COLUMNS[:3]]
                changes = [f"{entry['deltas'][f'p{p}']:+.6g}" for p in PERCENTILES]
                lines.append("| " + " | ".join(labels + changes) + " |")
            lines.append("")
    return "\n".join(lines)


def compare(result, baseline):
    if result["status"] != "passed" or result["platform"] != baseline["platform"]:
        return
    baseline_metrics = {
        tuple(entry[key] for key in COLUMNS[:3]): entry for entry in baseline["metrics"]
    }
    metrics = []
    for entry in result["metrics"]:
        group = {key: entry[key] for key in COLUMNS[:3]}
        if previous := baseline_metrics.get(tuple(group.values())):
            metrics.append({
                **group,
                "deltas": {
                    f"p{p}": entry[f"p{p}"] - previous[f"p{p}"] for p in PERCENTILES
                },
            })
    if metrics:
        result["comparison"] = {
            "revisions": baseline["revisions"],
            "started_at": baseline["started_at"],
            "metrics": metrics,
        }


def report(args):
    baselines = {}
    if args.baseline:
        baseline_report = json.loads(args.baseline.read_text(encoding="utf-8"))
        baselines = {
            result["suite"]: result
            for result in baseline_report["suites"] if result["status"] == "passed"
        }
    results = []
    for suite in args.suites:
        path = args.results / suite / "result.json"
        try:
            result = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            result = {
                "suite": suite,
                "status": "missing",
                "errors": ["No readable result. See the suite job log."],
                "metrics": [],
                "revisions": {},
            }
        if baseline := baselines.get(result["suite"]):
            compare(result, baseline)
        results.append(result)
    args.out.mkdir(parents=True, exist_ok=True)
    write_json(args.out / "report.json", {"schema_version": 1, "suites": results})
    (args.out / "summary.md").write_text(markdown(results), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True)
    run_parser = commands.add_parser("run")
    run_parser.add_argument("--source", type=Path, required=True)
    run_parser.add_argument("--suite", required=True)
    run_parser.add_argument("--out", type=Path, required=True)
    run_parser.add_argument("--adapter", default="perf/run")
    run_parser.add_argument("--dependency", nargs=2, action="append", default=[], metavar=("NAME", "PATH"))
    run_parser.add_argument("--revision", nargs=2, action="append", default=[], metavar=("NAME", "REVISION"))
    run_parser.set_defaults(command=run)
    report_parser = commands.add_parser("report")
    report_parser.add_argument("--results", type=Path, required=True)
    report_parser.add_argument("--out", type=Path, required=True)
    report_parser.add_argument("--baseline", type=Path, help="An earlier report.json from a comparable run")
    report_parser.add_argument("suites", nargs="+")
    report_parser.set_defaults(command=report)
    args = parser.parse_args()
    return args.command(args)


if __name__ == "__main__":
    sys.exit(main())

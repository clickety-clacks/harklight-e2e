#!/usr/bin/env python3
"""Versioned sanitized C2 projections carried in private Hosted job logs."""
import argparse
import base64
import binascii
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

PREFIX = "HARKLIGHT_C2_V1 "
JOB_STEP = "Publish sanitized C2 receipts"
REPO = "clickety-clacks/harklight-hosted"
JOBS = {
    "hosted": {"hosted": "result.json", "web": "web/result.json"},
    "hosted-ios": {
        "hosted-ios-iphone": "hosted-ios-iphone/result.json",
        "hosted-ios-ipad": "hosted-ios-ipad/result.json",
    },
}
STATES = {"present", "missing", "invalid", "skipped"}
AREAS = set("enroll send answer chat feed files inbox fyi-progress focus-priority push shared-groups mcp hosted-account hosted-billing hosted-onboarding upgrade install tightbeam people-relay guidance api-version".split())
STATUS = {"pass", "fail", "not_run"}
VERSION_KEYS = {"server", "agent", "web", "app", "hosted", "tightbeam", "pack"}
PIN = r"(?:unknown|(?:bundled with server )?v?[0-9]+(?:[.][0-9]+){1,3}(?:[-+][A-Za-z0-9.]+)?|[0-9a-f]{7,64})"
CASE = r"[\w .,:;()'’+!?%&@·…›—–-]{1,240}"


def require(condition):
    if not condition:
        raise ValueError("invalid Hosted C2 receipt")


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def areas(values):
    require(isinstance(values, list) and all(isinstance(value, str) and value in AREAS for value in values))
    return values


def project(result, suite):
    require(type(result["schema"]) is int and result["schema"] == 1 and result["suite"] == suite)
    commit = result["suite_commit"]
    require(commit is None or matches(r"unknown|[0-9a-f]{40}", commit))
    require(type(result["passed"]) is bool)
    versions = result["versions"]
    require(isinstance(versions, dict) and versions.keys() <= VERSION_KEYS)
    require(all(matches(PIN, value) for value in versions.values()))
    require(isinstance(result["servers"], dict) and result["servers"].keys() <= {"main"})
    servers = {}
    for name, source in result["servers"].items():
        version, digest, sha = source["version"], source.get("package_sha256"), source.get("source_commit")
        require(matches(PIN, version))
        require(digest is None or matches(r"[0-9a-f]{64}", digest))
        require(sha is None or matches(r"[0-9a-f]{40}", sha))
        servers[name] = {"version": version, "package_sha256": digest, "source_commit": sha}
    require(isinstance(result["operations"], list))
    operations = []
    for item in result["operations"]:
        name, status = item["name"], item["status"]
        require(matches(CASE, name) and status in STATUS)
        require(not re.search(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", name))
        require(not result["passed"] or status != "fail")
        operation = {"name": name, "status": status, "areas": areas(item["areas"])}
        if "duration_ms" in item:
            duration = item["duration_ms"]
            require(duration is None or (type(duration) is int and duration >= 0))
            operation["duration_ms"] = duration
        if "stands_in" in item:
            substitutes = item["stands_in"]
            require(isinstance(substitutes, list) and all(value in {"apns", "email", "stripe"} for value in substitutes))
            operation["stands_in"] = substitutes
        operations.append(operation)
    return {
        "schema": 1, "suite": suite, "suite_commit": commit,
        "select": "all" if result["select"] == "all" else areas(result["select"]),
        "versions": versions, "servers": servers,
        "operations": operations, "passed": result["passed"],
    }


def decode(log, run, attempt, job):
    frame = re.compile(
        rb"(?:\d{4}-\d{2}-\d{2}T\S+Z )?HARKLIGHT_C2_V1 "
        rb"(\d+) (\d+) (\S+) (\S+) ([0-9a-f]{64}) ([1-9]\d*)/([1-9]\d*) ([A-Za-z0-9+/=]+)"
    )
    parts = {}
    for line in log.splitlines():
        # GitHub includes the literal command in a separate runner group.
        if PREFIX.encode() not in line:
            continue
        match = frame.fullmatch(line)
        if not match:
            if line.startswith(PREFIX.encode()) or re.match(rb"\d{4}-\d{2}-\d{2}T\S+Z HARKLIGHT_C2_V1 ", line):
                require(False)
            continue
        rid, att, jid, leg, digest, part, size, chunk = match.groups()
        leg = leg.decode()
        require((int(rid), int(att), jid.decode()) == (run, attempt, job))
        require(leg in JOBS[job])
        part, size = int(part), int(size)
        require(part <= size)
        old_digest, old_size, chunks = parts.setdefault(leg, (digest, size, {}))
        require(digest == old_digest and size == old_size and part not in chunks)
        chunks[part] = chunk
    require(parts.keys() == JOBS[job].keys())
    receipts = {}
    digests = {}
    for leg, (digest, size, chunks) in parts.items():
        require(len(chunks) == size)
        payload = base64.b64decode(b"".join(chunks[i] for i in range(1, size + 1)), validate=True)
        require(hashlib.sha256(payload).hexdigest().encode() == digest)
        receipt = json.loads(payload)
        require(receipt.keys() == {"run", "attempt", "job", "leg", "state", "result"})
        require((receipt["run"], receipt["attempt"], receipt["job"], receipt["leg"]) == (run, attempt, job, leg))
        state, result = receipt["state"], receipt["result"]
        require(state in STATES and (state == "present") == (result is not None))
        require(state != "skipped" or leg == "web")
        if result is not None:
            require(project(result, leg) == result)
        receipts[leg] = receipt
        digests[leg] = digest.decode()
    return receipts, digests


def api(path, *options):
    return subprocess.check_output(["gh", "api", *options, f"repos/{REPO}/actions/{path}"])


def read(run, root):
    meta = json.loads(api(f"runs/{run}"))
    require(meta["id"] == run and meta["status"] == "completed")
    require(meta["path"].split("@", 1)[0] == ".github/workflows/e2e-leg.yml")
    attempt = meta["run_attempt"]
    jobs = json.loads(api(f"runs/{run}/attempts/{attempt}/jobs?per_page=100"))["jobs"]
    eligible = {}
    for job in jobs:
        name = job["name"]
        if name in JOBS:
            require(name not in eligible and job["run_id"] == run)
            eligible[name] = job
    require("hosted" in eligible)
    def step(job):
        return next((step for step in job["steps"] if step["name"] == JOB_STEP), None)
    if not step(eligible["hosted"]):
        require(not any(step(job) for job in eligible.values()))
        return "historical"
    receipts, provenance, digests = {}, {}, {}
    for name, job in eligible.items():
        marker = step(job)
        if job["conclusion"] == "skipped":
            continue
        require(marker is not None and job["status"] == "completed")
        log = api(f"jobs/{job['id']}/logs", "--allow-escape-sequences")
        decoded, hashes = decode(log, run, attempt, name)
        receipts.update(decoded)
        digests.update(hashes)
        provenance[name] = job["id"]
    # Validate the whole set before creating anything for the merger.
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    for leg, receipt in receipts.items():
        if receipt["state"] != "present":
            continue
        path = root / JOBS[receipt["job"]][leg]
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_text(json.dumps(receipt["result"], indent=2) + "\n")
    (root / "receipt-states.json").write_text(json.dumps({
        "run": run, "attempt": attempt, "jobs": provenance, "sha256": digests,
        "states": {leg: receipt["state"] for leg, receipt in receipts.items()},
    }) + "\n")
    return "receipts"


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_subparsers(dest="mode", required=True)
    reader = mode.add_parser("read")
    reader.add_argument("run", type=int)
    reader.add_argument("root", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        print(read(args.run, args.root))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, binascii.Error, subprocess.CalledProcessError):
        parser.exit(1, "Hosted C2 receipts unavailable or invalid\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

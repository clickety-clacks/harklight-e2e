"""Helpers the adapter suites share: read the C2 options and write result.json (contract C2)."""
import argparse, datetime, json, os, subprocess, sys

def options():
    p = argparse.ArgumentParser()
    p.add_argument("--stack", required=True)
    p.add_argument("--select", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    a.out = os.path.abspath(a.out)
    os.makedirs(a.out, exist_ok=True)
    return a


def selected(select, area):
    return select in ("all", "full") or area in [s.strip() for s in select.split(",")]


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def head():
    try:
        return subprocess.run(["git", "rev-parse", "--verify", "-q", "HEAD"], capture_output=True, text=True).stdout.strip() or None
    except OSError:
        return None


class Result:
    def __init__(self, a, suite, versions, servers, rows):
        self.path = os.path.join(a.out, "result.json")
        sel = a.select if a.select in ("all", "full") else [s.strip() for s in a.select.split(",") if s.strip()]
        self.doc = {"schema": 1, "suite": suite, "suite_commit": head(), "select": "all" if sel == "full" else sel,
                    "versions": versions, "servers": servers, "started_at": now(), "finished_at": None,
                    "operations": rows, "passed": False}
        self.write()

    def set_rows(self, rows):
        self.doc["operations"] = rows
        self.write()

    def finish(self):
        self.doc["finished_at"] = now()
        self.doc["passed"] = all(r["status"] == "pass" for r in self.doc["operations"])
        self.write()
        return 0 if self.doc["passed"] else 1

    def write(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.doc, f, indent=1)
        os.replace(tmp, self.path)


def empty(a, suite):
    """No selected area belongs to this suite: an empty, passing result."""
    r = Result(a, suite, {}, {}, [])
    return r.finish()


def row(name, areas, status="not_run", detail="not reached", **extra):
    return {"name": name, "areas": areas, "status": status, "detail": detail, "duration_ms": None,
            "evidence": None, "stands_in": [], **extra}


def tuple_doc():
    """The run's tuple, with this leg's part overrides (version cell B) applied to its parts."""
    t = json.load(open(os.environ["HARKLIGHT_E2E_TUPLE"]))
    leg = next((l for l in t["legs"] if l["leg"] == os.environ.get("HARKLIGHT_E2E_LEG")), {})
    t["parts"] = {**t["parts"], **leg.get("overrides", {})}
    return t


def sh(cmd, log, **kw):
    """Run a command, appending its output to log; return its exit status."""
    with open(log, "a") as f:
        f.write(f"$ {' '.join(cmd)}\n")
        f.flush()
        return subprocess.run(cmd, stdout=f, stderr=subprocess.STDOUT, **kw).returncode


def fetch(part, tag, dest, log):
    """lib/fetch.sh: download and checksum one release file; return its path or None."""
    lib = os.environ["HARKLIGHT_E2E_LIB"]
    with open(log, "a") as f:
        p = subprocess.run([f"{lib}/fetch.sh", part, tag, dest], stdout=subprocess.PIPE, stderr=f, text=True)
    return json.loads(p.stdout)["file"] if p.returncode == 0 else None

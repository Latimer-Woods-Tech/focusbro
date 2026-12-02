#!/usr/bin/env bash
# Structure test for android-release.yml: the pull_request job must hold no release credentials.
# No secrets, no network. Fails on a workflow where a PR-reachable job has id-token, GCP auth or secret references.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WF="${1:-$HERE/../workflows/android-release.yml}"
python3 -I - "$WF" <<'PY'
import sys, json, yaml
d = yaml.safe_load(open(sys.argv[1]))
on = d.get(True, d.get("on"))
jobs = d["jobs"]
res = []
def chk(n, c): res.append((n, bool(c)))
def perms(j): return (jobs.get(j) or {}).get("permissions") or {}
top = d.get("permissions") or {}
chk("workflow-level permissions have no id-token", "id-token" not in top)
chk("has pull_request, tag push and workflow_dispatch", "pull_request" in on and "workflow_dispatch" in on and "push" in on)
chk("push trigger is tags only", "branches" not in (on["push"] or {}) and "tags" in (on["push"] or {}))
chk("unsigned and signed jobs exist", "unsigned" in jobs and "signed" in jobs)
u = json.dumps(jobs.get("unsigned", {}))
chk("unsigned has no id-token", "id-token" not in perms("unsigned"))
chk("unsigned permissions are contents: read", perms("unsigned") == {"contents": "read"})
chk("unsigned has no google-github-actions", "google-github-actions" not in u)
chk("unsigned never mentions gcloud", "gcloud" not in u)
chk("unsigned has no secrets. reference", "secrets." not in u)
chk("unsigned has no keystore env", "KEYSTORE" not in u and "bundleRelease" not in u and "assembleRelease" not in u)
chk("unsigned runs only on pull_request", "pull_request" in jobs.get("unsigned", {}).get("if", ""))
chk("signed is the ONLY id-token: write job", [j for j in jobs if perms(j).get("id-token") == "write"] == ["signed"])
cond = jobs.get("signed", {}).get("if", "")
chk("signed if never admits pull_request", "pull_request" not in cond)
chk("signed if requires main for dispatch", "github.ref == 'refs/heads/main'" in cond and "workflow_dispatch" in cond)
chk("signed if admits tags only via push", "refs/tags/android-v" in cond)
chk("no self-hosted runners", all("self-hosted" not in json.dumps(j.get("runs-on", "")) for j in jobs.values()))
for n, o in res: print(("PASS " if o else "FAIL ") + n)
sys.exit(0 if all(o for _, o in res) else 1)
PY

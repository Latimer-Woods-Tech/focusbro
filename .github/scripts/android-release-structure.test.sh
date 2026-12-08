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
chk("has pull_request and workflow_dispatch, with NO push/tag trigger (G1587)", "pull_request" in on and "workflow_dispatch" in on and "push" not in on)
chk("unsigned and signed jobs exist", "unsigned" in jobs and "signed" in jobs)
u = json.dumps(jobs.get("unsigned", {}))
chk("unsigned has no id-token", "id-token" not in perms("unsigned"))
chk("unsigned permissions are contents: read", perms("unsigned") == {"contents": "read"})
chk("unsigned has no google-github-actions", "google-github-actions" not in u)
chk("unsigned never mentions gcloud", "gcloud" not in u)
chk("unsigned has no secrets. reference", "secrets." not in u)
chk("unsigned has no keystore env", "KEYSTORE" not in u and "bundleRelease" not in u and "assembleRelease" not in u)
chk("signed is the ONLY id-token: write job", [j for j in jobs if perms(j).get("id-token") == "write"] == ["signed"])
import re
def tokenize(src):
    toks, i = [], 0
    while i < len(src):
        m = re.compile(r"\s+|'[^']*'|==|!=|&&|\|\||[!(),]|[A-Za-z_][A-Za-z0-9_.]*").match(src, i)
        if not m: raise ValueError("unsupported token at %r" % src[i:i+10])
        if not m.group().isspace(): toks.append(m.group())
        i = m.end()
    return toks
def evaluate(expr, ctx):
    e = expr.strip()
    if e.startswith("${{") and e.endswith("}}"): e = e[3:-2]
    t = tokenize(e); pos = [0]
    def peek(): return t[pos[0]] if pos[0] < len(t) else None
    def eat(x=None):
        v = peek()
        if v is None or (x is not None and v != x): raise ValueError("unexpected %r" % v)
        pos[0] += 1; return v
    def prim():
        v = eat()
        if v == "(":
            r = orx(); eat(")"); return r
        if v == "!": return not prim()
        if v.startswith("'"): return v[1:-1]
        if v in ("true", "false"): return v == "true"
        if v == "startsWith":
            eat("("); a = orx(); eat(","); b = orx(); eat(")")
            return str(a).lower().startswith(str(b).lower())
        if v in ("github.event_name", "github.ref"): return ctx[v[7:]]
        raise ValueError("unsupported identifier %r" % v)
    def eq():
        l = prim()
        while peek() in ("==", "!="):
            o = eat(); r = prim()
            l = (str(l).lower() == str(r).lower()) if o == "==" else (str(l).lower() != str(r).lower())
        return l
    def andx():
        l = eq()
        while peek() == "&&":
            eat(); r = eq(); l = bool(l) and bool(r)
        return l
    def orx():
        l = andx()
        while peek() == "||":
            eat(); r = andx(); l = bool(l) or bool(r)
        return l
    r = orx()
    if peek() is not None: raise ValueError("trailing tokens")
    return bool(r)
FIX = [
 ("pull_request", "refs/pull/1/merge", False, True),
 ("push", "refs/tags/android-v1.2.3", False, False),
 ("push", "refs/heads/main", False, False),
 ("workflow_dispatch", "refs/heads/main", True, False),
 ("workflow_dispatch", "refs/heads/feature-x", False, False),
]
conds = {j: (jobs.get(j) or {}).get("if") for j in ("signed", "unsigned")}
for ev, ref, es, eu in FIX:
    for j, exp in (("signed", es), ("unsigned", eu)):
        try: got = evaluate(conds[j], {"event_name": ev, "ref": ref})
        except Exception as x: got = "error: %s" % x
        chk("%s on %s %s -> %s" % (j, ev, ref, exp), got is exp)
chk("no self-hosted runners", all("self-hosted" not in json.dumps(j.get("runs-on", "")) for j in jobs.values()))
run_blocks = [s.get("run", "") for j in jobs.values() for s in (j.get("steps") or []) if "run" in s]
chk("no GitHub expression interpolation inside any run: shell block", all("${{" not in r for r in run_blocks))
signed_steps = [s.get("name", "") for s in (jobs.get("signed", {}).get("steps") or [])]
wif_idx = next((i for i, n in enumerate(signed_steps) if "Authenticate to GCP" in n), -1)
ver_idx = next((i for i, n in enumerate(signed_steps) if "Determine version" in n), -1)
cap_idx = next((i for i, n in enumerate(signed_steps) if "Capacitor sync" in n), -1)
chk("Determine version and Capacitor sync run before WIF auth", 0 <= ver_idx < wif_idx and 0 <= cap_idx < wif_idx)
for n, o in res: print(("PASS " if o else "FAIL ") + n)
sys.exit(0 if all(o for _, o in res) else 1)
PY

# Mutant self-check (only when invoked on the default workflow, avoiding recursion):
# Re-introducing a tag push trigger MUST fail this guard.
if [ "${1:-}" = "" ]; then
  TMP_MUTANT="$(mktemp)"
  trap 'rm -f "$TMP_MUTANT"' EXIT
  python3 -I - "$WF" "$TMP_MUTANT" <<'PYM'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
on = d.get(True, d.get("on"))
on["push"] = {"tags": ["android-v[0-9]+.[0-9]+.[0-9]+"]}
with open(sys.argv[2], "w") as f:
    yaml.safe_dump(d, f)
PYM
  if bash "${BASH_SOURCE[0]}" "$TMP_MUTANT" >/dev/null 2>&1; then
    echo "FAIL mutant tag-push workflow unexpectedly passed"
    exit 1
  fi
  echo "PASS mutant tag-push workflow rejected"

  python3 -I - "$WF" "$TMP_MUTANT" <<'PYM2'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
d["jobs"]["signed"]["steps"][1]["run"] = 'echo "${{ inputs.version_name }}"'
with open(sys.argv[2], "w") as f:
    yaml.safe_dump(d, f)
PYM2
  if bash "${BASH_SOURCE[0]}" "$TMP_MUTANT" >/dev/null 2>&1; then
    echo "FAIL mutant shell-interpolation workflow unexpectedly passed"
    exit 1
  fi
  echo "PASS mutant shell-interpolation workflow rejected"
fi

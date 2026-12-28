#!/usr/bin/env bash
# Cloud-only FAKE harness for ios-release-guard.sh and the ios-release.yml structure (jc-security #30297/#30314).
# Uses fake gcloud/xcodebuild stubs and fake key files only: no WIF, no secrets, no signing, no upload.
# Proof of rejection (Standing Law 1): mutated copies of the guard must make the matching case FAIL to reject.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUARD="$HERE/ios-release-guard.sh"
WF="$HERE/../workflows/ios-release.yml"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
STUBS="$T/stubs"; HOME_DIR="$T/home"; WORK="$T/work"; CALLS="$T/calls"; OUT="$T/out"; MARK="$WORK/x"
mkdir -p "$STUBS" "$HOME_DIR/.appstoreconnect/private_keys" "$WORK"
: > "$CALLS"
# Stubs use only the printf builtin and an absolute-path-free redirect: no bare command names, so no recursion.
for s in gcloud xcodebuild; do
  printf '#!/bin/bash\nprintf "%%s %%s\\n" "%s" "$*" >> "%s"\nexit 0\n' "$s" "$CALLS" > "$STUBS/$s"
  chmod +x "$STUBS/$s"
done
echo FAKE > "$HOME_DIR/.appstoreconnect/private_keys/AuthKey_FAKE.p8"
SHA40=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
UP40=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
BAD40=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
FAILS=0
ok()  { echo "PASS $1"; }
bad() { echo "FAIL $1"; FAILS=$((FAILS+1)); }

# run_guard SCRIPT [VAR=VALUE ...]: valid signed baseline, overridden by the args. rc in RC.
run_guard() {
  local script="$1"; shift; : > "$OUT"; rm -f "$MARK"; : > "$CALLS"
  set +e
  (cd "$WORK" && /usr/bin/env -i PATH="$STUBS:/usr/bin:/bin" HOME="$HOME_DIR" GITHUB_OUTPUT="$OUT" \
     EVENT_NAME=workflow_dispatch MODE=signed REF=refs/heads/main SHA=$SHA40 EXPECTED_SHA=$SHA40 \
     VERSION_INPUT=1.2.3 SKIP_UPLOAD_INPUT=true PKG_VERSION=0.9.0 APPLE_TEAM_ID=22W56AM87W "$@" bash "$script" >"$T/stdout" 2>&1)
  RC=$?; set -e
}
reject() {
  local n="$1"; shift; run_guard "$GUARD" "$@"
  if [ "$RC" -ne 0 ] && [ ! -s "$CALLS" ] && [ ! -e "$MARK" ] && grep -q '^::error::' "$T/stdout"; then ok "reject $n"; else bad "reject $n (rc=$RC)"; fi
}
accept() { # NAME EXPECTED_VERSION EXPECTED_UPLOAD [VAR=VALUE ...]
  local n="$1" v="$2" u="$3"; shift 3; run_guard "$GUARD" "$@"
  if [ "$RC" -eq 0 ] && grep -qx "VERSION_NAME=$v" "$OUT" && grep -qx "UPLOAD=$u" "$OUT" && [ ! -s "$CALLS" ] && [ ! -e "$MARK" ]; then ok "accept $n"; else bad "accept $n (rc=$RC)"; fi
}

reject "event pull_request" EVENT_NAME=pull_request
reject "event push" EVENT_NAME=push
reject "mode unsigned with fake keys present" MODE=unsigned
reject "mode empty" MODE=
reject "mode Signed" MODE=Signed
reject "ref feature branch" REF=refs/heads/feature
reject "ref tag" REF=refs/tags/v1.0.0
reject "sha wrong" EXPECTED_SHA=$BAD40
reject "sha short" EXPECTED_SHA=aaaaaaa SHA=aaaaaaa
reject "sha uppercase" EXPECTED_SHA=$UP40 SHA=$UP40
reject "sha empty" EXPECTED_SHA=
reject "team id missing" APPLE_TEAM_ID=
reject "team id lowercase" APPLE_TEAM_ID=22w56am87w
reject "team id nine characters" APPLE_TEAM_ID=22W56AM87
reject "team id injection" 'APPLE_TEAM_ID=22W56AM87W; touch x'
reject "team id eleven characters" APPLE_TEAM_ID=22W56AM87WX
reject "team id wrong character" APPLE_TEAM_ID=22W56AM-7W
reject "version injection" 'VERSION_INPUT=1.0; touch x'
reject "version double dot" VERSION_INPUT=1..2
reject "version five parts" VERSION_INPUT=1.0.0.0.0
reject "version command substitution" 'VERSION_INPUT=$(touch x)'
reject "version backtick" 'VERSION_INPUT=`touch x`'
reject "version blank and no package version" VERSION_INPUT= PKG_VERSION=
reject "version two parts" VERSION_INPUT=1.2
reject "version four parts" VERSION_INPUT=1.2.3.4
reject "version bad package version" VERSION_INPUT= PKG_VERSION=1.0-beta
accept "version exactly x.y.z" 1.2.3 false VERSION_INPUT=1.2.3
accept "valid signed, upload off by default" 1.2.3 false
accept "valid signed, skip_upload=false" 1.2.3 true SKIP_UPLOAD_INPUT=false
accept "skip_upload=False stays off" 1.2.3 false SKIP_UPLOAD_INPUT=False
accept "skip_upload blank stays off" 1.2.3 false SKIP_UPLOAD_INPUT=
accept "version defaults to package version" 0.9.0 false VERSION_INPUT=

# Proof of rejection: delete one check at a time; the matching rejection MUST disappear (mutant accepts).
mutate() { # NAME SED_PATTERN [VAR=VALUE ...]
  local n="$1" pat="$2" m="$T/mutant-$1.sh"; shift 2
  sed "/$pat/d" "$GUARD" > "$m"
  if cmp -s "$GUARD" "$m"; then bad "mutation $n (pattern matched nothing)"; return; fi
  bash -n "$m" || { bad "mutation $n (mutant does not parse)"; return; }
  run_guard "$m" "$@"
  if [ "$RC" -eq 0 ]; then ok "mutation $n is caught (case no longer rejects)"; else bad "mutation $n NOT caught (case still rejects, rc=$RC)"; fi
}
mutate no-event 'EVENT_NAME:-' EVENT_NAME=pull_request
mutate no-mode 'MODE:-' MODE=unsigned
mutate no-ref 'REF:-' REF=refs/heads/feature
mutate no-sha-format 'EXPECTED_SHA:-}" =~' EXPECTED_SHA=$UP40 SHA=$UP40
mutate no-sha-equality 'EXPECTED_SHA:-}" = ' EXPECTED_SHA=$BAD40
# One mutation per reject class (Codex #33215, D1140): deleting the one team-id check must make EACH class accepted.
mutate no-team-id 'APPLE_TEAM_ID:-' APPLE_TEAM_ID=
mutate no-team-id-lowercase 'APPLE_TEAM_ID:-' APPLE_TEAM_ID=22w56am87w
mutate no-team-id-nine 'APPLE_TEAM_ID:-' APPLE_TEAM_ID=22W56AM87
mutate no-team-id-eleven 'APPLE_TEAM_ID:-' APPLE_TEAM_ID=22W56AM87WX
mutate no-team-id-wrong-char 'APPLE_TEAM_ID:-' APPLE_TEAM_ID=22W56AM-7W
mutate no-team-id-injection 'APPLE_TEAM_ID:-' 'APPLE_TEAM_ID=22W56AM87W; touch x'
mutate no-version-regex '\$V" =~' 'VERSION_INPUT=1.0; touch x'

# Custody static assertions, each with a mutation proof: the mutated workflow text MUST fail the matching check.
WFT="$(cat "$WF")"
custody() { # prints failing check names for workflow text on stdin
  python3 -I -c '
import sys,re
t=sys.stdin.read(); f=[]
if re.search(r"versions access\s+latest",t): f.append("latest-version")
if not re.search(r"ASC_SECRET_VERSION:\s*.[0-9]+.",t): f.append("numeric-version")
u=t.find("umask 077"); c=t.find("chmod 600"); w=t.find("printf \x27%s\\n\x27 \"$PEM\"")
if not (0<=u<c<w): f.append("umask-chmod-before-write")
if not ("trap \x27rm -rf \"$KEYDIR\"\x27 EXIT" in t or ("if: always()" in t and "-e \"$ASC_KEYDIR\"" in t)): f.append("cleanup")
if re.search(r"rm -rf[^\n]*(appstoreconnect|ASC_\*)",t): f.append("broad-rm")
if "bash -euo pipefail" not in t or re.search(r"bash -eo pipefail",t): f.append("shell-u")
a_idx=t.find("\n  archive:"); s_idx=t.find("\n  signed:")
if a_idx<0 or s_idx<0 or "npm ci --ignore-scripts" not in t[a_idx:s_idx]: f.append("ignore-scripts")
if not re.search(r"ASC_SECRET_VERSION:-\}\" =~ \^\[0-9\]\+\$",t): f.append("version-regex")
if not re.search(r"\"\$KEY_ID\" =~ \^\[A-Z0-9\]\{10\}\$",t): f.append("keyid-regex")
if not re.search(r"APPLE_TEAM_ID:\s*.[A-Z0-9]{10}.",t): f.append("team-id-env")
if "DEVELOPMENT_TEAM=\"$APPLE_TEAM_ID\"" not in t: f.append("team-id-archive")
if "Add :teamID string $APPLE_TEAM_ID" not in t: f.append("team-id-export")
for s in ("ASC_KEY_ID","ASC_ISSUER_ID","ASC_PRIVATE_KEY"):
    if not re.search(r"read_secret "+s+r"\)\" \|\| exit 1",t): f.append("read-exit-"+s)
print(" ".join(f))'
}
cchk() { local n="$1" want="$2" txt="$3" got; got="$(printf '%s' "$txt" | custody)"; if [ "$got" = "$want" ]; then ok "$n"; else bad "$n (got '$got' want '$want')"; fi; }
cchk "custody: real workflow clean" "" "$WFT"
cchk "custody mutation: latest read" "latest-version" "${WFT/versions access \"\$ASC_SECRET_VERSION\"/versions access latest}"
cchk "custody mutation: non-numeric version" "numeric-version" "${WFT/ASC_SECRET_VERSION: \'1\'/ASC_SECRET_VERSION: \'latest\'}"
cchk "custody mutation: no chmod 600" "umask-chmod-before-write" "${WFT/chmod 600/chmod 644}"
cchk "custody mutation: no EXIT trap" "" "${WFT/trap \'rm -rf \"\$KEYDIR\"\' EXIT/true}"
cchk "custody mutation: no trap and no cleanup step" "cleanup" "$(M="${WFT/trap \'rm -rf \"\$KEYDIR\"\' EXIT/true}"; printf '%s' "${M//if: always()/if: success()}")"
cchk "custody mutation: npm ci without --ignore-scripts in archive" "ignore-scripts" "${WFT/npm ci --ignore-scripts/npm ci}"
cchk "custody mutation: no digit-only version check" "version-regex" "${WFT/'=~ ^[0-9]+$ ]] || { echo "::error::ASC_SECRET'/'=~ ^.*$ ]] || { echo "::error::ASC_SECRET'}"
cchk "custody mutation: no key id format check" "keyid-regex" "${WFT/'"$KEY_ID" =~ ^[A-Z0-9]{10}$'/'"$KEY_ID" =~ ^.*$'}"
cchk "custody mutation: ASC_PRIVATE_KEY read without exit" "read-exit-ASC_PRIVATE_KEY" "${WFT/'read_secret ASC_PRIVATE_KEY)" || exit 1'/'read_secret ASC_PRIVATE_KEY)"'}"
cchk "custody mutation: ASC_KEY_ID read without exit" "read-exit-ASC_KEY_ID" "${WFT/'read_secret ASC_KEY_ID)" || exit 1'/'read_secret ASC_KEY_ID)"'}"
cchk "custody mutation: no team id value" "team-id-env" "${WFT/APPLE_TEAM_ID: \'22W56AM87W\'/APPLE_TEAM_ID: \'\'}"
cchk "custody mutation: archive without DEVELOPMENT_TEAM" "team-id-archive" "${WFT/DEVELOPMENT_TEAM=\"\$APPLE_TEAM_ID\"/FOO=1}"
cchk "custody mutation: export without teamID" "team-id-export" "${WFT/Add :teamID string \$APPLE_TEAM_ID/Add :x string y}"
cchk "custody mutation: broad rm" "broad-rm" "$WFT"$'\n''run: rm -rf "$HOME/.appstoreconnect"'
cchk "custody mutation: shell without -u" "shell-u" "${WFT//bash -euo pipefail/bash -eo pipefail}"

# Workflow structure assertions (PyYAML).
set +e
python3 - "$WF" > "$T/py" 2>&1 <<'PY'
import sys, json, yaml
d = yaml.safe_load(open(sys.argv[1]))
res = []
def chk(name, cond): res.append((name, bool(cond)))
on = d.get(True, d.get("on"))
jobs = d["jobs"]
def perms(j): return jobs[j].get("permissions") or {}
top = d.get("permissions") or {}
u = jobs["unsigned"]; a = jobs["archive"]; s = jobs["signed"]
utext = json.dumps(u)
atext = json.dumps(a)
stext = json.dumps(s)
gtext = json.dumps(jobs["guard-tests"])
chk("on has no push trigger", "push" not in on)
chk("on has no tag trigger", "tags" not in json.dumps(on))
chk("on has pull_request and workflow_dispatch", "pull_request" in on and "workflow_dispatch" in on)
chk("mode default is unsigned", on["workflow_dispatch"]["inputs"]["mode"]["default"] == "unsigned")
chk("unsigned grants no id-token", "id-token" not in perms("unsigned") and "id-token" not in top)
chk("unsigned uses no google-github-actions", "google-github-actions" not in utext)
chk("unsigned never mentions gcloud", "gcloud" not in utext)
chk("unsigned never mentions secrets.", "secrets." not in utext)
chk("archive grants only contents: read (no id-token)", perms("archive") == {"contents": "read"} and "id-token" not in perms("archive") and "id-token" not in top)
chk("archive uses no google-github-actions", "google-github-actions" not in atext)
chk("archive never mentions gcloud", "gcloud" not in atext)
chk("archive never mentions secrets.", "secrets." not in atext)
chk("archive needs unsigned", a.get("needs") == "unsigned" or "unsigned" in (a.get("needs") or []))
acond = a.get("if", "")
chk("archive if requires mode == signed", "inputs.mode == 'signed'" in acond)
chk("archive if requires main ref", "github.ref == 'refs/heads/main'" in acond)
chk("signed is the ONLY id-token: write job", [j for j in jobs if perms(j).get("id-token") == "write"] == ["signed"])
chk("signed needs guard-tests and archive", set(s.get("needs") or []) >= {"guard-tests", "archive"})
chk("guard-tests has only contents: read", perms("guard-tests") == {"contents": "read"})
chk("guard-tests uses no secrets or cloud auth", "secrets." not in gtext and "google-github-actions" not in gtext)
cond = s.get("if", "")
chk("signed if requires mode == signed", "inputs.mode == 'signed'" in cond)
chk("signed if requires main ref", "github.ref == 'refs/heads/main'" in cond)
ast = a["steps"]
chk("archive step 0 is checkout", "actions/checkout" in ast[0].get("uses", ""))
chk("archive step 1 runs the guard script", "ios-release-guard.sh" in ast[1].get("run", ""))
def idx_in(steps, pred):
    for i, x in enumerate(steps):
        if pred(x): return i
    return 99
aci = idx_in(ast, lambda x: "npm ci" in x.get("run", ""))
aar = idx_in(ast, lambda x: "xcodebuild" in x.get("run", "") and "CODE_SIGNING_ALLOWED=NO" in x.get("run", "") and "archive" in x.get("run", ""))
aup = idx_in(ast, lambda x: x.get("uses", "").startswith("actions/upload-artifact@"))
chk("archive tars xcarchive to preserve symlinks", "tar -cf" in ast[aar].get("run", ""))
chk("archive runs npm ci -> unsigned archive -> upload-artifact", aci < aar < aup < 99)
st = s["steps"]
chk("signed step 0 is checkout", "actions/checkout" in st[0].get("uses", ""))
chk("signed step 1 runs the guard script", "ios-release-guard.sh" in st[1].get("run", ""))
chk("signed has NO npm ci", "npm ci" not in stext)
chk("signed has NO cap sync", "cap sync" not in stext)
chk("signed has NO setup-node", "actions/setup-node" not in stext)
chk("signed has NO xcodebuild archive", not any("xcodebuild" in x.get("run", "") and "archive" in x.get("run", "").split() for x in st) and "CODE_SIGNING_ALLOWED=NO" not in stext)
dl = idx_in(st, lambda x: x.get("uses", "").startswith("actions/download-artifact@"))
xt = idx_in(st, lambda x: "tar -xf" in x.get("run", ""))
au = idx_in(st, lambda x: x.get("uses", "").startswith("google-github-actions/"))
fk = idx_in(st, lambda x: "gcloud secrets versions access" in x.get("run", ""))
ex = idx_in(st, lambda x: "xcodebuild -exportArchive" in x.get("run", ""))
chk("signed download and extract precede first google-github-actions step", dl < xt < au < 99)
chk("signed GCP auth precedes ASC key retrieval and exportArchive", au < fk <= ex < 99)
for n, o in res: print(("PASS " if o else "FAIL ") + "workflow: " + n)
sys.exit(0 if all(o for _, o in res) else 1)
PY
PYRC=$?; set -e
cat "$T/py"
if [ "$PYRC" -ne 0 ]; then FAILS=$((FAILS+1)); fi

echo "---"
if [ "$FAILS" -eq 0 ]; then echo "ALL PASS"; else echo "FAILURES: $FAILS"; exit 1; fi

#!/usr/bin/env bash
# page_suite.sh <app dir> <report.xml> [playwright arguments...]
#
# Serve <app dir> on this machine and run its page specs (<app dir>/tests) against it, in the
# official Playwright image. The merge gate runs it on the pull request, and page_tests.py runs
# it again on the base and on the pull request for the specs that failed.
#
# Exit code: 0 every spec passed, 1 a spec failed (the report says which), 3 no verdict: the
# server, the container or npm failed, and the message names it.
set -uo pipefail
APP=$(cd "$1" && pwd) || exit 3
REPORT=$2
shift 2
LOG=$(mktemp)

# The specs need the app served: without it every navigating spec dies on ECONNREFUSED, which
# is no verdict on the page. The system picks a free port and the server says which one: a
# fixed port can already belong to another program, whose pages the specs would then judge.
python3 -u -m http.server 0 --bind 127.0.0.1 --directory "$APP" >"$LOG" 2>&1 &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null; rm -f "$LOG"' EXIT
URL=
for _ in $(seq 1 50); do
  URL=$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "$LOG" | head -1)
  [ -n "$URL" ] && curl -sf -o /dev/null "$URL/" && break
  sleep 0.2
done
if [ -z "$URL" ] || ! curl -sf -o /dev/null "$URL/"; then
  echo "::error::the app was never served (${URL:-no port}) — infrastructure failure, no spec ran"
  cat "$LOG"
  exit 3
fi

# The official Playwright image carries the browsers and their system libraries, as the engine's
# own build gate does. Host networking reaches the server; the caller's uid owns what the run
# writes, so the next checkout can clean it. The whole frontend root is mounted and the run
# starts in its tests dir, because specs read ../js/<screen>.js.
rm -f "$APP/tests/report.xml"
rc=0
docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -e "BASE_URL=$URL" -v "$APP":/app -w /app/tests \
  mcr.microsoft.com/playwright:v1.57.0-noble bash -c \
  'npm i --prefix "$PWD" @playwright/test@1.57.0 --no-save --no-audit --no-fund --silent \
     && npx playwright test --output=test-results "$@"' page_suite "$@" || rc=$?

[ -f "$APP/tests/report.xml" ] || {
  echo "::error::playwright produced no junit (rc=$rc) — an npx/container failure, not a spec verdict"
  exit 3
}
if grep -E 'net::ERR_CONNECTION_|net::ERR_EMPTY_RESPONSE|ECONNREFUSED' "$APP/tests/report.xml" |
  grep -qF "${URL#http://}"; then
  echo "::error::spec(s) could not reach the served app at $URL — infrastructure failure, not an assertion"
  exit 3
fi
# playwright.config.js writes ./report.xml (junit reporter). Add the repo-relative `file` attribute
# per testcase, as the local builder does, so the contract checker's changed-files binding and its
# --repo-root stripping align.
python3 - "$APP/tests/report.xml" "$REPORT" <<'PY' || exit 3
import sys
import xml.etree.ElementTree as ET

tree = ET.parse(sys.argv[1])
for case in tree.getroot().iter("testcase"):
    name = case.get("classname") or ""
    if name and not case.get("file"):
        case.set("file", "app/tests/%s" % name)
tree.write(sys.argv[2])
PY
rm -f "$APP/tests/report.xml"
[ "$rc" -eq 0 ] || exit 1

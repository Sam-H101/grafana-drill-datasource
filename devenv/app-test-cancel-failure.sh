#!/usr/bin/env bash
# App test: make the cancel after a query timeout fail, and check that the
# panel says so and that the plugin's background retry then cancels the query
# on Drill. A proxy (devenv/drill/flaky/proxy.py) in front of Drill answers 503
# on /profiles.json for a while after the first query. Needs the dev stack up
# with a backend built from this tree (mage -v build:linux, then
# docker compose restart grafana). Run from the repo root:
# devenv/app-test-cancel-failure.sh
set -uo pipefail
cd "$(dirname "$0")/.."
export TOOLBOX_UID="$(id -u)" TOOLBOX_GID="$(id -g)"

docker compose --profile flaky up -d --wait drill-flaky >/dev/null || exit 1
since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

docker compose run --rm -T -e DRILL_CANCEL_FAIL_TEST=1 toolbox \
  npx playwright test tests/e2e/hardening.spec.ts -g "cancel that fails" --reporter=line
rc=$?

echo "Plugin log lines about the cancel:"
lines="$(docker compose logs --no-log-prefix --since "$since" grafana | grep -E "Could not cancel a Drill query|stopped after retrying the cancel")"
echo "$lines"
if ! grep -q "stopped after retrying the cancel" <<<"$lines"; then
  echo "no 'stopped after retrying the cancel' line in the Grafana log" >&2
  rc=1
fi

# Whatever happened, leave no query running on Drill.
for id in $(curl -s http://127.0.0.1:8047/profiles.json | python3 -c 'import json,sys
for q in json.load(sys.stdin).get("runningQueries", []): print(q["queryId"])' 2>/dev/null); do
  echo "Cancelling leftover query $id"
  curl -s "http://127.0.0.1:8047/profiles/cancel/$id" >/dev/null
done
docker compose --profile flaky rm -sf drill-flaky >/dev/null
exit "$rc"

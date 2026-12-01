#!/bin/sh
# The jobs' process as a host starts it (docs/docs-index.md, step 26):
#
#   sh scripts/start-with-key-files.sh sh scripts/start-jobs.sh
#   sh scripts/start-with-key-files.sh sh scripts/start-jobs.sh --only settle-sales
#
# It is `npm run jobs` without npm: node itself takes this shell's place
# (exec), so the host's stop signal reaches the jobs' process, which then
# starts no new run, lets the runs under way end and sends the alerts that
# still wait (scripts/run-jobs.ts). Through `npm run` it doesn't: npm ends
# on the signal and leaves node running (seen 2026-12-01, npm 11 on Linux),
# and a host then ends everything at once.
#
# The flags are the ones of package.json's "jobs", without the dev machine's
# settings file: a host sets its settings in the environment
# (scripts/lib/job-runner.test.ts holds the two together).

set -eu

cd "$(dirname "$0")/.."

exec node --conditions=react-server --experimental-transform-types --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./scripts/resolve-ts.mjs scripts/run-jobs.ts "$@"

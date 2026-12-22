#!/usr/bin/env bash
# The one entry point for this repository's checks.
#
#   scripts/ci.sh [commit]          every check, for a commit (default HEAD)
#   scripts/ci.sh --fast [commit]   the seconds-long checks, without a turn on
#                                   the machine; NOT the gate
#   scripts/ci.sh step <id> [arg]   one check, in the current environment
#
# The first two run each job in its own container (scripts/ci/run.mjs). The
# last is what .github/workflows calls, so the commands exist once, in
# scripts/ci/steps.sh.
#
# A full run takes its turn on the machine itself, through `heavy`, and refuses
# to start where that is missing. `heavy scripts/ci.sh` works too.
#
# Only for commits you would run yourself: the tested commit's code runs on this
# machine, and its containers are no security boundary.
#
# Exit codes: 0 every check passed (with --fast: every fast one); 1 a check
# failed or could not start; 2 refused or broken before the checks could be
# judged; 3 everything this machine can run passed, and only the steps listed in
# NOT_RUN (scripts/ci/run.mjs) did not run.
set -euo pipefail

here=${BASH_SOURCE[0]%/*}
[ "$here" != "${BASH_SOURCE[0]}" ] || here=.

if [ "${1:-}" = step ]; then
  shift
  source "$here/ci/steps.sh"
  run_step "$@"
else
  exec node "$here/ci/run.mjs" "$@"
fi

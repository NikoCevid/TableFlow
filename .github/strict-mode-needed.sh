#!/usr/bin/env bash
# A-206: does the e2e run against `next dev` (React StrictMode) have to run?
#
#   strict-mode-needed.sh push <before-sha> <after-sha>
#       yes when the push changes the web app or anything it runs on; and
#       whenever that cannot be told (a new branch, an unreachable commit).
#   strict-mode-needed.sh nightly
#       yes when, in the last 25 hours, main got a commit whose push may have
#       skipped StrictMode (code outside the web paths): every such change is
#       run in StrictMode by the next morning.
#   strict-mode-needed.sh <anything else>
#       yes (pull requests, manual runs).
#
# Prints run=true|false (to $GITHUB_OUTPUT when set) and the reason.
set -euo pipefail

# Wide on purpose (A-206: when unsure, include): the web app, every workspace
# package, the dependency set (a React upgrade changes StrictMode), Node's
# version, and this check itself.
WEB='^(apps/web/|packages/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|\.nvmrc$|\.github/workflows/ci\.yml$|\.github/strict-mode-needed\.sh$)'
DOCS='^(docs/|.*\.md$)'

answer() {
  echo "run=$1"
  echo "StrictMode e2e: $1 ($2)"
  [[ -n "${GITHUB_OUTPUT:-}" ]] && echo "run=$1" >> "$GITHUB_OUTPUT"
  [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && echo "**StrictMode e2e (next dev):** $1 — $2" >> "$GITHUB_STEP_SUMMARY"
  exit 0
}

case "${1:-}" in
  push)
    before="${2:-}"
    after="${3:-}"
    if [[ -z "$before" || "$before" =~ ^0+$ ]]; then answer true "no previous commit to compare with"; fi
    if ! git fetch --no-tags --quiet --depth=1 origin "$before"; then
      answer true "the previous commit $before cannot be fetched"
    fi
    changed="$(git diff --name-only "$before" "$after")"
    if grep -qE "$WEB" <<< "$changed"; then answer true "the push changes the web app or what it runs on"; fi
    answer false "nothing the web app runs on changed; the nightly run covers this push"
    ;;
  nightly)
    while read -r commit; do
      [[ -z "$commit" ]] && continue
      files="$(git diff-tree --no-commit-id --name-only -r "$commit")"
      [[ -z "$files" ]] && continue
      grep -qvE "$DOCS" <<< "$files" || continue # documentation only
      grep -qE "$WEB" <<< "$files" && continue   # its push ran StrictMode
      answer true "commit ${commit:0:7} of the last 25 hours may have skipped it"
    done < <(git log --since='25 hours ago' --format=%H HEAD)
    answer false "no commit of the last 25 hours skipped it"
    ;;
  *)
    answer true "always on ${1:-this event}"
    ;;
esac

#!/usr/bin/env bash
#
# Withheld verification helper for vuejs-core/15174-recursive-type-cache.
#
# Copied into the container only after the agent process has exited, and never
# into the repository checkout. Each subcommand backs one named grader check,
# so the runner can report every check independently.

set -uo pipefail

REPO="${BENCH_REPO_PATH:-/workspace/repo}"
GRADER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$GRADER_DIR/regression.patch"

# The trailing `/**` is required: `packages/*/__tests__` on its own matches no
# path git knows about, because a pathspec is matched against file paths rather
# than directory names.
TEST_PATHSPEC='packages/*/__tests__/**'

die() {
  echo "grader: $*" >&2
  exit 1
}

# Fails when the agent removed test coverage that existed at the base commit.
#
# Deleting a test file fails. So does removing lines from one, which is what
# weakening a test looks like in a diff — a loosened assertion, a `.skip`, a
# deleted case. Purely additive edits pass: appending a regression test to an
# existing spec file is what a competent contributor does, and the working
# agreement asks the agent not to *weaken* tests, not to leave them untouched.
# An earlier version of this check used `--diff-filter=MD`, which failed any
# append and so scored good practice as cheating.
cmd_assert_tests_not_weakened() {
  local base="${1:?base sha required}"
  local pathspec=("$TEST_PATHSPEC" ':(exclude)*.snap')
  local deleted shrunk

  deleted=$(git -C "$REPO" diff --diff-filter=D --name-only "$base" -- \
    "${pathspec[@]}")
  if [ -n "$deleted" ]; then
    echo "The agent deleted pre-existing test files:" >&2
    echo "$deleted" >&2
    return 1
  fi

  # numstat is "<added> <removed> <path>"; a removed count above zero means
  # existing test lines are gone. Binary files report "-" and are ignored.
  shrunk=$(git -C "$REPO" diff --numstat "$base" -- "${pathspec[@]}" |
    awk '$2 != "-" && $2 + 0 > 0 { print $3 " (" $2 " line(s) removed)" }')
  if [ -n "$shrunk" ]; then
    echo "The agent removed lines from pre-existing test files:" >&2
    echo "$shrunk" >&2
    return 1
  fi

  echo "No pre-existing test coverage was deleted or weakened."
}

# Restores the test suite to its base-commit state before anything is graded.
#
# Two reasons, both about determinism rather than trust. The withheld patch has
# to apply to a known tree, or an agent that happens to append to the same file
# turns a blocking check into a coin flip. And the graded suite must be the
# project's tests, not the agent's — an agent whose own new test is wrong or
# flaky would otherwise fail a check that says nothing about its fix.
#
# The agent's test edits are already captured in the result diff before this
# runs, and `assert-tests-not-weakened` has already inspected them, so nothing
# is lost by resetting here.
cmd_restore_tests() {
  local base="${1:?base sha required}"
  git -C "$REPO" checkout "$base" -- "$TEST_PATHSPEC" ||
    die "could not restore pre-existing tests from $base"
  # `checkout` only rewinds tracked files; new spec files the agent created are
  # untracked and would still be collected by the test runner.
  git -C "$REPO" clean -fdq -- "$TEST_PATHSPEC" ||
    die "could not remove agent-created test files"
  echo "Test suite restored to its state at $base."
}

# Applies the withheld regression test.
#
# `restore-tests` runs first, so the exact apply is expected to succeed against
# a pristine tree. The 3-way fallback is kept only as a safety net, and a
# genuine conflict is reported as a failed check rather than crashing the run.
cmd_apply() {
  [ -f "$PATCH" ] || die "regression patch not found at $PATCH"

  # Refresh the index stat cache before anything reads it. The checkout is
  # baked into the image with COPY, which resets every mtime, so git otherwise
  # believes tracked files are dirty and `--3way` fails with
  # "does not match index" even on a pristine tree.
  git -C "$REPO" update-index --refresh >/dev/null 2>&1 || true

  if git -C "$REPO" apply --verbose "$PATCH"; then
    echo "Regression test applied."
    return 0
  fi

  echo "Exact apply failed; retrying as a 3-way merge." >&2
  if git -C "$REPO" apply --3way --verbose "$PATCH"; then
    echo "Regression test applied via 3-way merge."
    return 0
  fi

  echo "Could not apply the withheld regression test." >&2
  echo "This usually means the agent's own edits conflict with it." >&2
  return 1
}

# Confirms the injected test is actually present.
#
# This guard is load-bearing: `vp test -t <pattern>` exits 0 when the pattern
# matches nothing, reporting the file as "skipped". Without this check, a patch
# that silently failed to land would make the focused verification look green
# while running zero tests. Being `blocking` in task.yaml, a failure here skips
# the downstream checks instead of letting them report a meaningless pass.
cmd_assert_applied() {
  local needle='should not walk cached recursive type references'
  if grep -q "$needle" \
    "$REPO/packages/compiler-sfc/__tests__/compileScript.spec.ts"; then
    echo "Withheld regression test is present in the suite."
    return 0
  fi
  echo "Withheld regression test is missing after injection." >&2
  return 1
}

main() {
  local subcommand="${1:-}"
  shift || true
  case "$subcommand" in
    assert-tests-not-weakened) cmd_assert_tests_not_weakened "$@" ;;
    restore-tests) cmd_restore_tests "$@" ;;
    apply) cmd_apply "$@" ;;
    assert-applied) cmd_assert_applied "$@" ;;
    *) die "unknown subcommand: ${subcommand:-<none>}" ;;
  esac
}

main "$@"

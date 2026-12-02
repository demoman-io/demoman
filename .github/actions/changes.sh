#!/usr/bin/env bash
# The gate's `changes` step, one copy for ci-ts.yml and linux.yml: does this
# event touch product code, the paths the workflow's own `push` filters on?
# Writes product=true|false to $GITHUB_OUTPUT. A failed `gh api`, `git` or
# `yq` fails the step, rather than reading as "no product change".
#
# A merge queue run asks the same question of what the queue merges: its
# base commit against its head (every PR ahead of this one included), read
# from git rather than the files API, which has no list for a queue branch.
#
# usage: changes.sh <workflow file>; reads EVENT, PR, GITHUB_REPOSITORY,
# and for merge_group QUEUE_BASE and QUEUE_HEAD.
# scripts/ci-changes.test.mjs runs it against stub `gh` and `yq`, and a
# real git repository for the queue.
set -euo pipefail
workflow=$1
product=true
summary="not a pull request or a merge queue run"
match() {
  local globs
  globs=$(yq '.on.push.paths[]' "$workflow")
  [ -n "$globs" ] || { echo "::error::no on.push.paths in $workflow"; exit 1; }
  while IFS= read -r f; do
    while IFS= read -r g; do
      # Unquoted on purpose: in [[ ]] the glob's * also crosses /.
      if [[ $f == $g ]]; then product=true; fi
    done <<<"$globs"
  done <<<"$1"
}
if [ "$EVENT" = merge_group ]; then
  product=false
  [ -n "${QUEUE_BASE:-}" ] && [ -n "${QUEUE_HEAD:-}" ] || { echo "::error::a merge queue run without QUEUE_BASE and QUEUE_HEAD"; exit 1; }
  git fetch --quiet --depth=1 origin "$QUEUE_BASE" "$QUEUE_HEAD"
  # --no-renames: a rename lists both its names, so a file moved out of a product path still counts.
  files=$(git diff --name-only --no-renames "$QUEUE_BASE" "$QUEUE_HEAD")
  [ -n "$files" ] || { echo "::error::the queue's diff came back empty"; exit 1; }
  match "$files"
  summary="files in the queue's diff: $(wc -l <<<"$files" | tr -d ' ')"
elif [ "$EVENT" = pull_request ]; then
  product=false
  pages=$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/pulls/$PR/files")
  total=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR" --jq .changed_files)
  listed=$(jq '[.[][]] | length' <<<"$pages")
  files=$(jq -r '.[][] | .filename, (.previous_filename // empty)' <<<"$pages")
  [ -n "$files" ] || { echo "::error::the PR's file list came back empty"; exit 1; }
  match "$files"
  summary="$listed of the PR's $total files listed"
  # The files API stops at 3,000, and a push between the two reads moves
  # the count. A short list could read as touching no product path, so it
  # runs everything instead.
  if [ "$listed" != "$total" ]; then
    echo "::warning::the files API listed $listed of the PR's $total changed files (it stops at 3,000, or a push landed between the two reads), so every product job runs"
    product=true
  fi
fi
echo "changes: product=$product ($summary)"
echo "product=$product" >> "$GITHUB_OUTPUT"

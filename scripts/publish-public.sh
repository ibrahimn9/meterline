#!/bin/sh
# Publishes main to the public repository without planning/, requirements/ and system-design/.
# The design stays private: a scratch clone drops those folders from every commit, then pushes.
# The local history is never rewritten. Re-running gives the same commit ids (authors, committers
# and dates are kept), so each publish is a fast-forward of the last one.
#   sh scripts/publish-public.sh [remote-url]   (default: the url of the `origin` remote)
set -eu
cd "$(dirname "$0")/.."

remote="${1:-$(git remote get-url origin)}"
private='planning requirements system-design'
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --no-local --single-branch --branch main . "$work/repo"
cd "$work/repo"
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch --prune-empty \
  --index-filter "git rm -r --cached --quiet --ignore-unmatch $private" -- main >/dev/null

# shellcheck disable=SC2086 # the folder list is meant to split into arguments
if [ -n "$(git log --format=%H -- $private)" ]; then
  echo "publish: a commit still contains one of: $private" >&2
  exit 1
fi
echo "publish: $(git rev-list --count main) commits, head $(git rev-parse --short main)"

# The gh login supplies the credentials; nothing is stored in the git config.
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' \
  push "$remote" main:main

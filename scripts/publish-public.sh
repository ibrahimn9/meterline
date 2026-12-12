#!/bin/sh
# Publishes main to the public repository without planning/, requirements/, system-design/ and
# .claude/, and with the author email replaced by the GitHub noreply address of the gh login.
# A scratch clone is filtered and pushed; the local history is never rewritten. Re-running gives
# the same commit ids (names and dates are kept), so each publish fast-forwards the last one.
#   sh scripts/publish-public.sh [--replace] [remote-url]   (default: the `origin` remote)
# --replace force-pushes over the published main: only after changing what is filtered out, which
# changes every published commit id.
set -eu
cd "$(dirname "$0")/.."

replace=no
if [ "${1:-}" = --replace ]; then
  replace=yes
  shift
fi
remote="${1:-$(git remote get-url origin)}"
private='planning requirements system-design .claude'
PRIVATE_EMAIL="$(git config --get meterline.allowedEmail)"
PUBLIC_EMAIL="$(gh api user --jq '"\(.id)+\(.login)@users.noreply.github.com"')"
export PRIVATE_EMAIL PUBLIC_EMAIL
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --no-local --single-branch --branch main . "$work/repo"
cd "$work/repo"
# Older commits hard-coded the allowed email in the commit-msg hook: it is rewritten there too.
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch --prune-empty \
  --env-filter '
    [ "$GIT_AUTHOR_EMAIL" = "$PRIVATE_EMAIL" ] && GIT_AUTHOR_EMAIL="$PUBLIC_EMAIL"
    [ "$GIT_COMMITTER_EMAIL" = "$PRIVATE_EMAIL" ] && GIT_COMMITTER_EMAIL="$PUBLIC_EMAIL"
    export GIT_AUTHOR_EMAIL GIT_COMMITTER_EMAIL' \
  --index-filter "
    git rm -r --cached --quiet --ignore-unmatch $private
    hook=\$(git ls-files -s .githooks/commit-msg)
    if [ -n \"\$hook\" ]; then
      blob=\$(git cat-file blob :.githooks/commit-msg \
        | awk -v from=\"\$PRIVATE_EMAIL\" -v to=\"\$PUBLIC_EMAIL\" \
            '{ while ((i = index(\$0, from)) > 0) \$0 = substr(\$0, 1, i - 1) to substr(\$0, i + length(from)); print }' \
        | git hash-object -w --stdin)
      git update-index --cacheinfo \"\${hook%% *},\$blob,.githooks/commit-msg\"
    fi" \
  -- main >/dev/null

# shellcheck disable=SC2086 # the folder list is meant to split into arguments
if [ -n "$(git log --format=%H -- $private)" ]; then
  echo "publish: a commit still contains one of: $private" >&2
  exit 1
fi
if git log --format='%ae %ce' main | grep -qF "$PRIVATE_EMAIL" ||
  git rev-list main | while read -r commit; do git grep -qIF "$PRIVATE_EMAIL" "$commit" && echo x; done | grep -q x; then
  echo "publish: the private email is still in a commit" >&2
  exit 1
fi
echo "publish: $(git rev-list --count main) commits, head $(git rev-parse --short main)"

# The gh login supplies the credentials; nothing is stored in the git config.
gh_git() { git -c credential.helper= -c 'credential.helper=!gh auth git-credential' "$@"; }
if [ "$replace" = yes ]; then
  # Replace exactly the main read here: refuses if someone pushed in between.
  published="$(gh_git ls-remote "$remote" refs/heads/main | cut -f1)"
  gh_git push --force-with-lease="main:$published" "$remote" main:main
else
  gh_git push "$remote" main:main
fi

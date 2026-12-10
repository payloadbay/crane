#!/usr/bin/env bash
# Propose one Crane release to winget: commit its manifests to a new branch of our winget-pkgs fork and open the pull
# request to microsoft/winget-pkgs. Microsoft's pipeline and moderators review it; nothing is available before that.
#
# Usage: GH_TOKEN=<classic token with public_repo> submit-winget.sh <tag> <manifest directory>
#
# It only uses the GitHub API, because a clone of winget-pkgs is several gigabytes. The branch starts at upstream's
# current master, which the fork can already see, so the fork's own master never has to be synchronized.
set -euo pipefail

tag="${1:?the release tag is required, for example v0.1.0}"
manifests="${2:?the directory with the rendered manifests is required}"
if ! [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "submit-winget.sh: only stable releases go to winget: $tag" >&2
  exit 1
fi

id='PayloadBay.Crane'
version="${tag#v}"
upstream='microsoft/winget-pkgs'
fork="${WINGET_FORK:-payloadbay/winget-pkgs}"
branch="${id}-${version}"
folder="manifests/p/PayloadBay/Crane"

if gh api "repos/${upstream}/contents/${folder}/${version}" > /dev/null 2>&1; then
  echo "${id} ${version} is already in winget."
  exit 0
fi

open=$(gh pr list --repo "$upstream" --head "$branch" --state open --json url --jq '.[0].url // empty')
if [[ -n "$open" ]]; then
  echo "${id} ${version} is already proposed: $open"
  exit 0
fi

if gh api "repos/${upstream}/contents/${folder}" > /dev/null 2>&1; then title="New version: ${id} version ${version}"; else title="New package: ${id} version ${version}"; fi

base=$(gh api "repos/${upstream}/git/ref/heads/master" --jq .object.sha)
base_tree=$(gh api "repos/${upstream}/git/commits/${base}" --jq .tree.sha)

entries='[]'
for name in "$id.yaml" "$id.installer.yaml" "$id.locale.en-US.yaml"; do
  entries=$(jq --arg path "${folder}/${version}/${name}" --rawfile content "${manifests}/${name}" \
    '. + [{ path: $path, mode: "100644", type: "blob", content: $content }]' <<< "$entries")
done

tree=$(jq -n --arg base "$base_tree" --argjson tree "$entries" '{ base_tree: $base, tree: $tree }' \
  | gh api "repos/${fork}/git/trees" --input - --jq .sha)
commit=$(jq -n --arg message "$title" --arg tree "$tree" --arg parent "$base" '{ message: $message, tree: $tree, parents: [$parent] }' \
  | gh api "repos/${fork}/git/commits" --input - --jq .sha)

# A branch without an open pull request is left over from a failed attempt, so it is moved to the new commit.
if gh api "repos/${fork}/git/ref/heads/${branch}" > /dev/null 2>&1; then
  gh api -X PATCH "repos/${fork}/git/refs/heads/${branch}" -f sha="$commit" -F force=true > /dev/null
else
  gh api "repos/${fork}/git/refs" -f ref="refs/heads/${branch}" -f sha="$commit" > /dev/null
fi

if [[ "${WINGET_PUSH_ONLY:-}" == 'true' ]]; then
  echo "Pushed ${fork}@${branch} without opening a pull request."
  exit 0
fi

gh pr create --repo "$upstream" --base master --head "${fork%%/*}:${branch}" --title "$title" --body "$(cat <<BODY
## 📖 Description

${title}, from the release https://github.com/payloadbay/crane/releases/tag/${tag}.

## 📦 Manifest Checklist

- [x] This PR only modifies one (1) manifest
- [x] Validated with \`winget validate --manifest <path>\` in the release workflow
- [x] Tested with \`winget install --manifest <path>\` in the release workflow
BODY
)"

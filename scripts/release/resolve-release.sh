#!/usr/bin/env bash
# Validate a release tag and print the version, the image tags and the npm dist-tag it may publish, as GitHub Actions step outputs.
#
# Usage: TAG=v0.1.0-alpha.1 PRERELEASE=true [EXISTING_TAGS="<one git tag per line>"] resolve-release.sh
#
# Rules:
#   - the tag is v<major>.<minor>.<patch> with an optional -<alpha|beta|rc>.<n> suffix;
#   - the GitHub prerelease flag must match the suffix exactly;
#   - the exact version (tag without "v") is always published;
#   - a prerelease also moves its channel tag (alpha, beta or rc) when it is the newest of that channel;
#   - a stable release also moves <major>.<minor>, <major> and latest, each only when this is the newest stable
#     version in that line, so a patch for an older line never takes over a floating tag;
#   - a prerelease never produces latest, <major> or <major>.<minor>;
#   - the npm dist-tag is the channel for a prerelease, latest for a stable release that is the newest stable version, and
#     release-<major>.<minor> for a stable release of an older line, so npm never moves latest backwards.
# EXISTING_TAGS lists the repository's version tags and is used only for the "newest" comparison.
set -euo pipefail

tag="${TAG:?TAG is required}"
prerelease="${PRERELEASE:?PRERELEASE (true or false) is required}"
existing="${EXISTING_TAGS:-}"

if [[ ! "$tag" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)(-([a-z]+)\.([0-9]+))?$ ]]; then
  echo "The tag must look like v1.2.3 or v1.2.3-alpha.1 (got: $tag)." >&2
  exit 1
fi

major="${BASH_REMATCH[1]}"
minor="${BASH_REMATCH[2]}"
channel="${BASH_REMATCH[5]}"
version="${tag#v}"

if [[ "$prerelease" != 'true' && "$prerelease" != 'false' ]]; then
  echo "PRERELEASE must be true or false (got: $prerelease)." >&2
  exit 1
fi

if [[ -n "$channel" ]]; then
  if [[ "$channel" != 'alpha' && "$channel" != 'beta' && "$channel" != 'rc' ]]; then
    echo "The prerelease channel must be alpha, beta or rc (got: $channel)." >&2
    exit 1
  fi
  if [[ "$prerelease" != 'true' ]]; then
    echo "The tag $tag is a prerelease version, so the GitHub release must be marked as a prerelease." >&2
    exit 1
  fi
elif [[ "$prerelease" != 'false' ]]; then
  echo "The tag $tag is a stable version, so the GitHub release must not be marked as a prerelease." >&2
  exit 1
fi

# True when $tag is the highest version among the existing tags that match the extended regular expression.
newest_within() {
  local pattern="$1" highest
  highest=$({ printf '%s\n' "$existing"; printf '%s\n' "$tag"; } | grep -E "$pattern" | sort -V | tail -n 1)
  [[ "$highest" == "$tag" ]]
}

suffixes=("$version")
npm_tag="release-$major.$minor"

if [[ -n "$channel" ]]; then
  npm_tag="$channel"
  if newest_within "^v[0-9]+\.[0-9]+\.[0-9]+-$channel\.[0-9]+$"; then suffixes+=("$channel"); fi
else
  stable='^v[0-9]+\.[0-9]+\.[0-9]+$'
  if newest_within "^v$major\.$minor\.[0-9]+$"; then suffixes+=("$major.$minor"); fi
  if newest_within "^v$major\.[0-9]+\.[0-9]+$"; then suffixes+=("$major"); fi
  if newest_within "$stable"; then suffixes+=("latest"); npm_tag="latest"; fi
fi

echo "version=$version"
echo "channel=${channel:-stable}"
echo "npm_tag=$npm_tag"
echo "suffixes<<EOF_SUFFIXES"
printf '%s\n' "${suffixes[@]}"
echo "EOF_SUFFIXES"

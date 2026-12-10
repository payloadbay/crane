#!/usr/bin/env bash
# Build the Linux packages (.deb and .rpm, x64 and arm64) from the release binaries in <dist> with nfpm
# (deploy/nfpm.yaml), and add them to <dist>/SHA256SUMS. Each package installs the binary as /usr/bin/crane.
#
# Usage: VERSION=<version> build-packages.sh <dist>
# Needs nfpm on PATH; the release workflow installs a pinned version.
set -euo pipefail

dist="${1:?the directory with the release binaries is required}"
version="${VERSION:?VERSION is required, for example VERSION=0.1.0-alpha.2}"

trap 'rm -rf .nfpm' EXIT
for pair in amd64:x64 arm64:arm64; do
  rm -rf .nfpm && mkdir .nfpm
  cp "${dist}/crane-linux-${pair#*:}" .nfpm/crane
  for packager in deb rpm; do
    VERSION="$version" NFPM_ARCH="${pair%%:*}" \
      nfpm package --config deploy/nfpm.yaml --packager "$packager" --target "${dist}/" > /dev/null
  done
done

# GitHub replaces the "~" of a prerelease in an asset name with ".", so use that name here and in SHA256SUMS too. The
# version inside the package keeps the "~", which is what package managers sort by.
for file in "$dist"/payloadbay-crane*~*; do
  if [[ -e "$file" ]]; then mv "$file" "$dist/$(basename "$file" | tr '~' '.')"; fi
done

(cd "$dist" && sha256sum payloadbay-crane*.deb payloadbay-crane*.rpm >> SHA256SUMS)

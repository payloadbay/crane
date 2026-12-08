#!/usr/bin/env bash
# Lay out the Linux release binaries as the build context of both images, <dist>/image/<docker architecture>/crane,
# so a Dockerfile picks its file with TARGETARCH.
#
# Usage: stage-images.sh <dist>
set -euo pipefail

dist="${1:?the directory with the release binaries is required}"
for pair in amd64:x64 arm64:arm64; do
  mkdir -p "${dist}/image/${pair%%:*}"
  cp "${dist}/crane-linux-${pair#*:}" "${dist}/image/${pair%%:*}/crane"
done

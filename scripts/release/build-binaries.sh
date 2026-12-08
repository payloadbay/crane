#!/usr/bin/env bash
# Build the standalone Crane binaries with Go into the output directory, and write SHA256SUMS.
#
# Usage: VERSION=<version> build-binaries.sh <outdir> [target ...]
#
# Targets are <os>-<arch> with arch x64 or arm64. Without arguments every released platform is built: Linux, macOS and
# Windows, each for x64 and arm64. All of them cross-compile from one machine. The binaries are static (CGO disabled),
# so one Linux binary runs on glibc and musl systems alike, and in a scratch image.
# scripts/release/build-packages.sh then adds the Linux packages.
# It also copies scripts/install.sh and scripts/install.ps1 into the output directory and lists them in SHA256SUMS.
set -euo pipefail

out="${1:?output directory is required}"
shift
version="${VERSION:?VERSION is required, for example VERSION=0.1.0-alpha.2}"
targets=("$@")
if [[ ${#targets[@]} -eq 0 ]]; then
  targets=(linux-x64 linux-arm64 darwin-x64 darwin-arm64 windows-x64 windows-arm64)
fi

mkdir -p "$out"
for target in "${targets[@]}"; do
  goos=${target%%-*}
  arch=${target#*-}
  case $arch in
    x64) goarch=amd64 ;;
    arm64) goarch=arm64 ;;
    *) echo "unknown architecture in $target" >&2; exit 1 ;;
  esac
  suffix=''
  if [[ "$goos" == windows ]]; then suffix='.exe'; fi
  CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -buildvcs=false \
    -ldflags "-s -w -X main.version=${version}" -o "${out}/crane-${target}${suffix}" ./cmd/crane
done

# The install scripts ship with the release (version-matched, covered by SHA256SUMS and the attestation) so users never
# have to fetch them from a branch.
cp scripts/install.sh scripts/install.ps1 "$out/"

(cd "$out" && sha256sum crane-* install.sh install.ps1 > SHA256SUMS)

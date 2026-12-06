#!/usr/bin/env bash
# Build the standalone Runner binaries with `bun build --compile` into the output directory, and write SHA256SUMS.
#
# Usage: build-binaries.sh <outdir> [target ...]
#
# Targets are Bun compile targets without the "bun-" prefix. Without arguments every released platform is built:
# Linux x64 and arm64 (glibc and musl), macOS arm64 and x64, Windows x64. All of them cross-compile from Linux.
# Run from the repository root, after the version has been stamped into package.json (see the Stamp steps in release.yml).
#
# The compiled binary does not read a .env file or bunfig.toml from the working directory: the Runner is configured by
# its environment only, and a stray file next to the operator's shell must not change that.
set -euo pipefail

out="${1:?output directory is required}"
shift
targets=("$@")
if [[ ${#targets[@]} -eq 0 ]]; then
  targets=(linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl darwin-arm64 darwin-x64 windows-x64)
fi

mkdir -p "$out"
for target in "${targets[@]}"; do
  suffix=''
  if [[ "$target" == windows-* ]]; then suffix='.exe'; fi
  bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --target="bun-${target}" --outfile "${out}/payloadbay-runner-${target}${suffix}" src/cli.mjs
done

(cd "$out" && sha256sum payloadbay-runner-* > SHA256SUMS)

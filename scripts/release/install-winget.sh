#!/usr/bin/env bash
# Validate rendered winget manifests, install Crane from them on this Windows machine and run it.
#
# Usage: install-winget.sh <manifest directory> <expected version>
#
# For release runners only: it allows local manifests in winget and leaves Crane installed.
set -euo pipefail

manifests="${1:?the directory with the rendered manifests is required}"
version="${2:?the expected version is required}"

# 40 is "valid, with warnings" (0x8A150028): the winget on the runners warns about the schema comment that newer
# versions accept. An invalid manifest has another exit code.
code=0
winget validate --manifest "$manifests" --disable-interactivity || code=$?
if [[ "$code" != 0 && "$code" != 40 ]]; then exit "$code"; fi

winget settings --enable LocalManifestFiles
winget install --manifest "$manifests" --scope user --accept-package-agreements --accept-source-agreements --disable-interactivity
installed=$("$(cygpath "$LOCALAPPDATA")/Microsoft/WinGet/Links/crane.exe" --version | tr -d '\r')
if [[ "$installed" != "$version" ]]; then
  echo "install-winget.sh: expected crane $version, got: $installed" >&2
  exit 1
fi
echo "winget installed crane $installed"

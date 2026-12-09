#!/usr/bin/env bash
# Write the winget manifests of one Crane release from that release's SHA256SUMS.
#
# Usage: render-winget.sh <tag> <SHA256SUMS file> <output directory>
#
# winget installs the release .exe for the machine's CPU as a portable `crane` command, without administrator rights.
# The output directory holds only the three manifests, so it can be passed to `winget validate --manifest` as it is.
set -euo pipefail

tag="${1:?the release tag is required, for example v0.1.0}"
sums="${2:?the path to the release SHA256SUMS is required}"
out="${3:?the output directory is required}"
if ! [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+(\.[0-9]+)?)?$ ]]; then
  echo "render-winget.sh: not a release tag: $tag" >&2
  exit 1
fi

id='PayloadBay.Crane'
version="${tag#v}"
schema='1.12.0'
base="https://github.com/payloadbay/crane/releases/download/${tag}"
sum() {
  local value
  value=$(awk -v file="$1" '$2 == file || $2 == "*" file { print $1 }' "$sums")
  if ! [[ "$value" =~ ^[0-9a-f]{64}$ ]]; then
    echo "render-winget.sh: no checksum for $1 in $sums" >&2
    exit 1
  fi
  echo "$value" | tr 'a-f' 'A-F'
}

# Look both checksums up first, so a missing one leaves no half-written manifest behind.
x64=$(sum crane-windows-x64.exe)
arm64=$(sum crane-windows-arm64.exe)

mkdir -p "$out"
cat > "$out/$id.yaml" <<MANIFEST
# yaml-language-server: \$schema=https://aka.ms/winget-manifest.version.${schema}.schema.json

PackageIdentifier: ${id}
PackageVersion: ${version}
DefaultLocale: en-US
ManifestType: version
ManifestVersion: ${schema}
MANIFEST

cat > "$out/$id.installer.yaml" <<MANIFEST
# yaml-language-server: \$schema=https://aka.ms/winget-manifest.installer.${schema}.schema.json

PackageIdentifier: ${id}
PackageVersion: ${version}
InstallerType: portable
Commands:
- crane
Installers:
- Architecture: x64
  InstallerUrl: ${base}/crane-windows-x64.exe
  InstallerSha256: ${x64}
- Architecture: arm64
  InstallerUrl: ${base}/crane-windows-arm64.exe
  InstallerSha256: ${arm64}
ManifestType: installer
ManifestVersion: ${schema}
MANIFEST

cat > "$out/$id.locale.en-US.yaml" <<MANIFEST
# yaml-language-server: \$schema=https://aka.ms/winget-manifest.defaultLocale.${schema}.schema.json

PackageIdentifier: ${id}
PackageVersion: ${version}
PackageLocale: en-US
Publisher: Payload Bay
PublisherUrl: https://payloadbay.dev
PublisherSupportUrl: https://github.com/payloadbay/crane/issues
PackageName: Crane
PackageUrl: https://github.com/payloadbay/crane
License: AGPL-3.0-only
LicenseUrl: https://github.com/payloadbay/crane/blob/${tag}/LICENSE
ShortDescription: Deliver Payload Bay webhooks to a private local receiver
Description: Crane keeps one outbound HTTPS connection to a Payload Bay instance and replays the webhooks it receives to an application on your computer or private network, without opening an inbound port.
Tags:
- cli
- payloadbay
- self-hosted
- webhook
- webhooks
ReleaseNotesUrl: https://github.com/payloadbay/crane/releases/tag/${tag}
ManifestType: defaultLocale
ManifestVersion: ${schema}
MANIFEST

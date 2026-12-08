#!/bin/sh
# Install the standalone Payload Bay Crane binary from a GitHub Release, verifying its checksum first.
#
# Usage: install.sh --version <vX.Y.Z[-alpha.N]|latest> [--dir <directory>] [--name <file name>] [--repo <owner/name>]
#                   [--dry-run] [--verify-attestation] [--help]
#
#   --version  Required. A release tag such as v0.1.0-alpha.1, or "latest" for the newest STABLE release.
#              Prereleases are never picked implicitly: name them.
#   --dir      Where to install crane (default /usr/local/bin). It must exist and be writable by the
#              current user; the script never uses sudo.
#   --name     The installed file name (default crane). Use another one, such as payloadbay-crane, when a
#              different crane is already on PATH (Google's container registry tool has the same name).
#   --repo     The GitHub repository to download from (default payloadbay/runner).
#   --dry-run  Print what would be downloaded and installed, then stop. Nothing is downloaded except, for
#              "--version latest", the lookup of the newest stable tag.
#   --verify-attestation
#              Also run `gh attestation verify` on the binary (needs the GitHub CLI; the install fails if gh is
#              missing or the attestation does not verify).
#
# What it does: it detects the OS, the CPU and glibc or musl, downloads the matching binary and SHA256SUMS from
# https://github.com/<repo>/releases/download/<tag>/ over HTTPS, checks the binary against SHA256SUMS BEFORE
# installing (a mismatch or a missing entry aborts and deletes everything), then installs it atomically with mode
# 0755. The only downloaded file it ever executes is the installed binary, once, with --version.
#
# Needs: sh, curl or wget, sha256sum or shasum or openssl, uname, mktemp, awk, sed, grep, chmod, cp, mv.
# Windows is not supported by this script: download crane-windows-x64.exe from the release page.
#
# Test-only overrides (never needed in normal use): PAYLOADBAY_INSTALL_BASE_URL replaces the release download
# prefix and PAYLOADBAY_INSTALL_API_URL replaces the "latest release" lookup URL. Each is honoured ONLY when it
# is exactly http://127.0.0.1:<port>[/path]; any other value is rejected, so these cannot redirect a download to
# another host. A warning is printed whenever one is in use.
set -eu

DEFAULT_REPO='payloadbay/runner'
DEFAULT_DIR='/usr/local/bin'
BIN_NAME='crane'
TAG_REGEX='^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$'
STABLE_TAG_REGEX='^v[0-9]+\.[0-9]+\.[0-9]+$'
REPO_REGEX='^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'
NAME_REGEX='^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$'
LOCAL_URL_REGEX='^http://127\.0\.0\.1:[0-9]+(/[A-Za-z0-9._/-]*)?$'

say() { printf '%s\n' "$*"; }
warn() { printf 'install.sh: %s\n' "$*" >&2; }
die() {
  warn "error: $*"
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: install.sh --version <vX.Y.Z[-alpha.N] | latest> [--dir DIR] [--name NAME] [--repo OWNER/NAME] [--dry-run] [--verify-attestation]

  --version  Required. A release tag (for example v0.1.0-alpha.1) or "latest" (newest stable release only).
  --dir      Install directory (default /usr/local/bin). Must exist and be writable; no sudo is used.
  --name     Installed file name (default crane), for when another crane is already on PATH.
  --repo     GitHub repository to download from (default payloadbay/runner).
  --dry-run  Show what would be installed without downloading or installing anything.
  --verify-attestation
             Also run "gh attestation verify" (requires the GitHub CLI).
USAGE
}

# matches REGEX VALUE: true when the whole value matches; a value with a newline never matches.
matches() {
  case $2 in
    *'
'*) return 1 ;;
  esac
  printf '%s\n' "$2" | grep -Eq "$1"
}

have() { command -v "$1" > /dev/null 2>&1; }

version=''
dir="$DEFAULT_DIR"
name="$BIN_NAME"
repo="$DEFAULT_REPO"
dry_run=0
verify_attestation=0

while [ "$#" -gt 0 ]; do
  case $1 in
    --version)
      [ "$#" -ge 2 ] || die '--version needs a value'
      version=$2
      shift 2
      ;;
    --version=*)
      version=${1#--version=}
      shift
      ;;
    --dir)
      [ "$#" -ge 2 ] || die '--dir needs a value'
      dir=$2
      shift 2
      ;;
    --dir=*)
      dir=${1#--dir=}
      shift
      ;;
    --name)
      [ "$#" -ge 2 ] || die '--name needs a value'
      name=$2
      shift 2
      ;;
    --name=*)
      name=${1#--name=}
      shift
      ;;
    --repo)
      [ "$#" -ge 2 ] || die '--repo needs a value'
      repo=$2
      shift 2
      ;;
    --repo=*)
      repo=${1#--repo=}
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --verify-attestation)
      verify_attestation=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
done

[ -n "$version" ] || {
  usage >&2
  die 'a version is required: pass --version <tag> (for example v0.1.0-alpha.1) or --version latest'
}
[ -n "$dir" ] || die '--dir must not be empty'
matches "$NAME_REGEX" "$name" || die "--name must be a plain file name of letters, digits, dots, dashes or underscores (got: $name)"
matches "$REPO_REGEX" "$repo" || die "--repo must look like owner/name (got: $repo)"
case ${repo%%/*} in . | ..) die "--repo must look like owner/name (got: $repo)" ;; esac
case ${repo#*/} in . | ..) die "--repo must look like owner/name (got: $repo)" ;; esac
if [ "$version" != 'latest' ]; then
  matches "$TAG_REGEX" "$version" || die "the version must look like v1.2.3 or v1.2.3-alpha.1, or be 'latest' (got: $version)"
fi

# Test-only URL overrides: loopback http only, nothing else is ever accepted.
local_override() {
  # $1 = variable name, $2 = its value
  matches "$LOCAL_URL_REGEX" "$2" || die "$1 is a test-only override and must be http://127.0.0.1:<port>[/path]"
  warn "warning: $1 is set; downloading from $2 (test-only, not for normal use)"
}

proto='=https'
base_url="https://github.com/${repo}/releases/download"
api_url="https://api.github.com/repos/${repo}/releases/latest"
if [ -n "${PAYLOADBAY_INSTALL_BASE_URL:-}" ]; then
  local_override PAYLOADBAY_INSTALL_BASE_URL "$PAYLOADBAY_INSTALL_BASE_URL"
  base_url=${PAYLOADBAY_INSTALL_BASE_URL%/}
  proto='=http'
fi
if [ -n "${PAYLOADBAY_INSTALL_API_URL:-}" ]; then
  local_override PAYLOADBAY_INSTALL_API_URL "$PAYLOADBAY_INSTALL_API_URL"
  api_url=$PAYLOADBAY_INSTALL_API_URL
  proto='=http'
fi

# Detect the platform.
os_name=$(uname -s)
cpu=$(uname -m)
case $os_name in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN* | Windows_NT)
    die "Windows is not supported by this script. Download crane-windows-x64.exe and SHA256SUMS from https://github.com/${repo}/releases and verify the checksum yourself."
    ;;
  *) die "unsupported operating system: $os_name (supported: Linux, macOS)" ;;
esac
case $cpu in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "unsupported CPU architecture: $cpu (supported: x86_64, arm64)" ;;
esac

libc=''
if [ "$os" = 'linux' ]; then
  libc=glibc
  # Alpine and other musl systems ship /lib/ld-musl-*; otherwise ask ldd (musl prints its banner on stderr).
  for loader in /lib/ld-musl-*; do
    if [ -e "$loader" ]; then libc=musl; fi
  done
  if [ "$libc" = 'glibc' ] && have ldd; then
    case $(ldd --version 2>&1 || true) in
      *[Mm]usl*) libc=musl ;;
    esac
  fi
fi

asset="${BIN_NAME}-${os}-${arch}"
if [ "$libc" = 'musl' ]; then asset="${asset}-musl"; fi

# Pick a downloader.
if have curl; then
  downloader=curl
elif have wget; then
  downloader=wget
else
  die 'curl or wget is required'
fi

# fetch URL DESTINATION: HTTPS only, TLS 1.2 or newer, fails on any HTTP error, redirects stay on HTTPS.
fetch() {
  if [ "$downloader" = 'curl' ]; then
    curl --proto "$proto" --proto-redir "$proto" --tlsv1.2 -fsSL --connect-timeout 20 --max-time 900 -o "$2" "$1"
  elif [ "$proto" = '=https' ] && wget --help 2>&1 | grep -q -- '--https-only'; then
    wget -q --https-only -O "$2" "$1"
  else
    wget -q -O "$2" "$1"
  fi
}

# Pick a SHA-256 tool and print the hex digest of a file.
if have sha256sum; then
  sha256_of() { sha256sum "$1" | awk '{print $1}'; }
elif have shasum; then
  sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
elif have openssl; then
  sha256_of() { openssl dgst -sha256 "$1" | awk '{print $NF}'; }
else
  die 'sha256sum, shasum or openssl is required to verify the download'
fi

tmp=''
stage=''
cleanup() {
  [ -z "$stage" ] || rm -f "$stage"
  [ -z "$tmp" ] || rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Resolve "latest" to the newest STABLE release (the API never returns prereleases here).
if [ "$version" = 'latest' ]; then
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/payloadbay-install.XXXXXX") || die 'could not create a temporary directory'
  fetch "$api_url" "$tmp/latest.json" || die "could not look up the latest release of ${repo}"
  tag=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp/latest.json" | head -n 1)
  matches "$STABLE_TAG_REGEX" "$tag" || die "the latest release of ${repo} is not a stable version tag (got: ${tag:-nothing}); pass an explicit --version"
else
  tag=$version
fi

target="${dir}/${name}"
asset_url="${base_url}/${tag}/${asset}"
sums_url="${base_url}/${tag}/SHA256SUMS"

if [ "$dry_run" = 1 ]; then
  say "Dry run: nothing will be downloaded or installed."
  say "  release:     ${repo} ${tag}"
  say "  platform:    ${os} ${arch}${libc:+ (${libc})}"
  say "  binary:      ${asset_url}"
  say "  checksums:   ${sums_url}"
  say "  install to:  ${target} (mode 0755)"
  if [ "$verify_attestation" = 1 ]; then say '  attestation: gh attestation verify would run before the install'; fi
  if [ ! -d "$dir" ]; then
    say "  note: ${dir} does not exist; a real run would stop here."
  elif [ ! -w "$dir" ]; then
    say "  note: ${dir} is not writable by this user; a real run would stop here."
  fi
  exit 0
fi

# Fail before downloading anything when the destination cannot work.
[ -d "$dir" ] || die "the install directory ${dir} does not exist; create it or pass --dir"
[ -w "$dir" ] || die "the install directory ${dir} is not writable by this user; choose another --dir or run the script as a user that can write there (this script never uses sudo)"
[ ! -d "$target" ] || die "${target} is a directory; refusing to replace it"
if [ "$verify_attestation" = 1 ] && ! have gh; then
  die '--verify-attestation needs the GitHub CLI (gh) on PATH'
fi

if [ -z "$tmp" ]; then
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/payloadbay-install.XXXXXX") || die 'could not create a temporary directory'
fi

say "Installing ${name} ${tag} (${asset})"
fetch "$sums_url" "$tmp/SHA256SUMS" || die "could not download ${sums_url}"
fetch "$asset_url" "$tmp/$asset" || die "could not download ${asset_url} (is there a ${asset} build for ${tag}?)"

# Look the file up by its exact name; linux-x64 must never match linux-x64-musl.
expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")
case $expected in
  '') die "SHA256SUMS has no entry for ${asset}; nothing was installed" ;;
  *'
'*) die "SHA256SUMS has more than one entry for ${asset}; nothing was installed" ;;
esac
matches '^[0-9a-fA-F]{64}$' "$expected" || die "SHA256SUMS has a malformed entry for ${asset}; nothing was installed"
actual=$(sha256_of "$tmp/$asset")
lower() { printf '%s' "$1" | tr 'A-F' 'a-f'; }
if [ "$(lower "$actual")" != "$(lower "$expected")" ]; then
  die "checksum mismatch for ${asset} (expected ${expected}, got ${actual}); the download was discarded and nothing was installed"
fi
say "Checksum verified (sha256 ${actual})"

if [ "$verify_attestation" = 1 ]; then
  gh attestation verify "$tmp/$asset" --repo "$repo" || die 'attestation verification failed; nothing was installed'
fi

# Install atomically: stage next to the target (same filesystem), set the mode, then rename over it.
stage=$(mktemp "${dir}/.${name}.XXXXXX") || die "could not create a file in ${dir}"
cp "$tmp/$asset" "$stage"
chmod 0755 "$stage"
mv -f "$stage" "$target"
stage=''
say "Installed ${target}"

# The only thing this script ever runs from the download.
if installed_version=$("$target" --version 2>&1); then
  say "${name} ${installed_version}"
else
  if [ "$libc" = 'musl' ]; then
    warn 'hint: the musl binary needs libstdc++ and libgcc at run time; on Alpine run: apk add --no-cache libstdc++ libgcc'
  fi
  die "${target} was installed but '--version' failed; it may not match this platform (${os} ${arch}${libc:+ ${libc}})"
fi

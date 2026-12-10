<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/payloadbay/brand/master/dist/logo/payloadbay-logo-dark-rounded.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/payloadbay/brand/master/dist/logo/payloadbay-logo-light-rounded.svg">
    <img src="https://raw.githubusercontent.com/payloadbay/brand/master/dist/logo/payloadbay-logo-light-rounded.svg" alt="Payload Bay" width="640">
  </picture>
</p>

<p align="center">
  <strong>A safe landing place for every event.</strong>
  <br>
  Receive instantly. Deliver reliably.
</p>

<p align="center">
  <a href="https://payloadbay.dev">Website</a>
  ·
  <a href="https://github.com/orgs/payloadbay/discussions">Discussions</a>
  ·
  <a href="https://github.com/payloadbay/payloadbay">Payload Bay Core</a>
  ·
  <a href="https://github.com/payloadbay">GitHub organization</a>
</p>

# Payload Bay Crane

Crane delivers events from Payload Bay to an application that has no public port. Payload Bay receives and stores the webhook; Crane runs next to your application, keeps one permanent outbound HTTPS connection to Payload Bay, like a tunnel, and forwards every delivery pushed down it to a fixed local URL. Nothing has to accept inbound traffic.

Crane is a single static binary of about 7 MB with no runtime dependencies. It reads its configuration from the environment only and never logs the token, the target URL or a payload.

- [Status](#status)
- [Quick start with Docker](#quick-start-with-docker)
- [Install](#install)
- [Get a token](#get-a-token)
- [Configuration](#configuration)
- [Behavior](#behavior)
- [Protocol](#protocol)
- [Releases](#releases)
- [Development](#development)
- [License](#license)

## Status

Crane is an alpha: configuration and protocol can still change, so do not use it in production yet, and do not treat it as a general reverse tunnel. It needs Payload Bay `v0.1.0-alpha.3` or newer, and works for a configured destination as well as for a Crane target in a forwarding target group.

Versions with a suffix (`-alpha.N`, `-beta.N`, `-rc.N`) are prereleases. They never move `latest`, so pin the exact version. The [releases page](https://github.com/payloadbay/crane/releases) lists every version.

## Quick start with Docker

```sh
docker run --rm \
  -e PAYLOADBAY_URL=https://payloadbay.example \
  -e PAYLOADBAY_CRANE_TARGET=http://host.docker.internal:3000/webhooks \
  -e PAYLOADBAY_CRANE_TOKEN \
  --add-host=host.docker.internal:host-gateway \
  ghcr.io/payloadbay/crane:0.1.0-alpha.1
```

`PAYLOADBAY_CRANE_TOKEN` comes from your shell or secret store, see [Get a token](#get-a-token). `--add-host` is only needed on Linux; Docker Desktop resolves `host.docker.internal` by itself.

### Docker Compose

Run Crane as a sidecar of the service that receives the events. The receiver needs no published port; Crane reaches it over the Compose network.

```yaml
services:
  app:
    image: example/app
    # no ports: Crane is the only way in

  crane:
    image: ghcr.io/payloadbay/crane:0.1.0-alpha.1
    restart: unless-stopped
    environment:
      PAYLOADBAY_URL: https://payloadbay.example
      PAYLOADBAY_CRANE_TARGET: http://app:3000/webhooks
      PAYLOADBAY_CRANE_TOKEN: ${PAYLOADBAY_CRANE_TOKEN}
    stop_grace_period: 15s
    depends_on: [app]
```

`docker compose down` sends `SIGTERM`: Crane finishes the delivery in flight and exits. Keep `stop_grace_period` above `PAYLOADBAY_CRANE_GRACE_MS` (10 seconds by default) so Docker does not kill it first.

### Add Crane to your own image

`ghcr.io/payloadbay/crane-bin` holds nothing but the binary at `/crane`, built for `linux/amd64` and `linux/arm64`. Copy it into any image; the binary is static, so it runs on Debian, Alpine, distroless and scratch alike.

```dockerfile
FROM node:22-alpine
COPY --from=ghcr.io/payloadbay/crane-bin:0.1.0-alpha.1 /crane /usr/local/bin/crane
```

Start it next to your process with your supervisor of choice, or run it as a separate container from the same image.

### Images

| Image | Base | Use |
| --- | --- | --- |
| `ghcr.io/payloadbay/crane` | distroless static, non-root (about 15 MB) | Run Crane as its own container |
| `ghcr.io/payloadbay/crane-bin` | scratch, only `/crane` (about 9 MB) | `COPY --from` into your own image |

Both are multi-architecture (`linux/amd64`, `linux/arm64`) and carry an SBOM, build provenance and a GitHub attestation. The runtime image runs as the unprivileged `nonroot` user, exposes no port and has no shell. Tags are the exact version (`0.1.0-alpha.1`), the channel while it is a prerelease (`alpha`, `beta`, `rc`), and for stable releases also `1.2`, `1` and `latest`.

## Install

| System | Easiest way | Other ways |
| --- | --- | --- |
| macOS | [Homebrew](#homebrew) | [install script](#linux-and-macos), binary from the release |
| Windows | [winget](#winget) (from the first stable release) | [install script](#windows), `.exe` from the release |
| Debian, Ubuntu | `.deb` from the release | install script, Docker |
| Fedora, RHEL | `.rpm` from the release | install script, Docker |
| Other Linux, Alpine | install script or Homebrew | binary from the release, Docker |

### Downloads

Every release on the [releases page](https://github.com/payloadbay/crane/releases) attaches these files, plus the install scripts and a `SHA256SUMS` file. All of them are covered by a GitHub build provenance attestation.

| System | Files |
| --- | --- |
| Windows x64 / arm64 | `crane-windows-x64.exe`, `crane-windows-arm64.exe` |
| macOS Apple silicon / Intel | `crane-darwin-arm64`, `crane-darwin-x64` |
| Linux x64 / arm64, any distribution | `crane-linux-x64`, `crane-linux-arm64` |
| Debian, Ubuntu | `payloadbay-crane_<version>_amd64.deb`, `payloadbay-crane_<version>_arm64.deb` |
| Fedora, RHEL, openSUSE | `payloadbay-crane-<version>-1.x86_64.rpm`, `payloadbay-crane-<version>-1.aarch64.rpm` |

The `.deb` and `.rpm` packages install `/usr/bin/crane`. Their file names write a prerelease such as `0.1.0-alpha.1` as `0.1.0.alpha.1`:

```sh
sudo apt install ./payloadbay-crane_0.1.0.alpha.1_amd64.deb
sudo dnf install ./payloadbay-crane-0.1.0.alpha.1-1.x86_64.rpm
```

The files are not code signed yet, so the checksum and the attestation are how you verify them. On macOS, a binary downloaded with a browser is quarantined by Gatekeeper and refuses to start; clear that with `xattr -d com.apple.quarantine crane-darwin-arm64`, or use the install script or `curl`, which do not set the quarantine flag. Homebrew avoids this too, since it does not quarantine what a formula installs.

### Linux and macOS

`install.sh` is a POSIX `sh` script that needs only `curl` or `wget` and `sha256sum`, `shasum` or `openssl`, so it also works in Alpine, `debian-slim` and busybox. It checks the checksum before installing, installs atomically, runs nothing it downloaded except `crane --version`, never uses `sudo` and never changes `PATH`. Take the script from the release you install, read it, then run it with a pinned version:

```sh
VERSION=v0.1.0-alpha.1
curl --proto '=https' --tlsv1.2 -fsSLo install.sh \
  "https://github.com/payloadbay/crane/releases/download/$VERSION/install.sh"
less install.sh
sh install.sh --version "$VERSION" --dir "$HOME/.local/bin"
```

| Option | Meaning |
| --- | --- |
| `--version <tag>` | Required: a release tag such as `v0.1.0-alpha.1`, or `latest` for the newest stable release. Prereleases are never picked implicitly. |
| `--dir <directory>` | Install directory, default `/usr/local/bin`. It must exist and be writable. |
| `--name <file name>` | Installed file name, default `crane`. Use another one, such as `payloadbay-crane`, when Google's `crane` registry tool is already on `PATH`. |
| `--repo <owner/name>` | Release repository, default `payloadbay/crane`. |
| `--dry-run` | Print the platform, URLs and target, and change nothing. |
| `--verify-attestation` | Also run `gh attestation verify`; the install fails if it does not verify. |

To do the same by hand:

```sh
VERSION=0.1.0-alpha.1
FILE=crane-linux-x64
BASE=https://github.com/payloadbay/crane/releases/download/v$VERSION
curl -fsSLO "$BASE/$FILE" -O "$BASE/SHA256SUMS"
grep -F " $FILE" SHA256SUMS | sha256sum -c -          # macOS: shasum -a 256 -c -
gh attestation verify "$FILE" --repo payloadbay/crane  # optional
chmod +x "$FILE" && sudo mv "$FILE" /usr/local/bin/crane
```

The script reads `PAYLOADBAY_INSTALL_BASE_URL` and `PAYLOADBAY_INSTALL_API_URL` only for its own tests; they are accepted solely for `http://127.0.0.1:<port>`.

### Windows

`install.ps1` does the same in Windows PowerShell 5.1 or PowerShell 7+, without administrator rights. It picks the x64 or arm64 binary, verifies it with `Get-FileHash`, installs `crane.exe` into `$env:LOCALAPPDATA\crane` and prints, but never runs, the command that adds the directory to `PATH`. Options: `-Version` (required), `-Dir`, `-Name`, `-Repo`, `-DryRun` and `-VerifyAttestation`.

```powershell
$Version = 'v0.1.0-alpha.1'
Invoke-WebRequest -UseBasicParsing -OutFile install.ps1 `
  "https://github.com/payloadbay/crane/releases/download/$Version/install.ps1"
Get-Content install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Version $Version
```

CI runs the script with PowerShell on Linux against a local fake release. It has not been run on Windows itself yet.

### Homebrew

For macOS and Linux, from the [Payload Bay tap](https://github.com/payloadbay/homebrew-tap):

```sh
brew install payloadbay/tap/crane
```

The release workflow updates the formula on every release, with the checksums of the attested release assets. It follows the newest stable release, and the newest prerelease until the first stable release exists. Google's `crane` formula installs a command with the same name, so the two cannot be installed side by side.

### winget

For Windows, once the first stable release is accepted into winget:

```powershell
winget install PayloadBay.Crane
```

winget installs the release binary for your CPU as `crane`, without administrator rights. The release workflow proposes every new stable release to [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs); it is available once Microsoft has merged it. Prereleases are not submitted, so use the install script or the `.exe` from the release for those.

## Get a token

In Payload Bay, create the Crane credential through the API with an account or API key that has `destinations.configure` and `payload.read`:

- for a forwarding target (`"kind": "crane"`): `POST /api/v1/targets/{targetId}/crane`
- for several Crane targets of one project, served by one Crane: `POST /api/v1/projects/{projectId}/crane-credentials` with the target IDs, see [One Crane for several targets](#one-crane-for-several-targets)
- for a destination: `POST /api/v1/destinations/{destinationId}/crane`, then publish the route again

The response contains a `pabc_...` token, shown once. Posting again rotates it and revokes the previous one; `DELETE` revokes it. Keep it in your secret store and pass it only through `PAYLOADBAY_CRANE_TOKEN`, never as an argument or inside an image.

## Configuration

Configuration is environment only. The server URL, the local target and the token are never command line arguments and never appear in logs.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `PAYLOADBAY_URL` | yes | | Payload Bay HTTPS origin, no path. Plain HTTP is accepted only on loopback, for development. |
| `PAYLOADBAY_CRANE_TARGET` | for one target | | The local HTTP(S) URL for deliveries whose target sets no local URL in Payload Bay. Required unless every target served by this Crane sets its own. |
| `PAYLOADBAY_CRANE_TOKEN` | yes | | The Crane credential (`pabc_...`). |
| `PAYLOADBAY_CRANE_RETRY_INTERVAL_MS` | no | 1000 | First reconnect delay after the tunnel drops (250 to 10000); it doubles with every failed attempt. |
| `PAYLOADBAY_CRANE_TIMEOUT_MS` | no | 15000 | Longest wait for the local receiver (1000 to 60000), further bounded by the lease. |
| `PAYLOADBAY_CRANE_MAX_BACKOFF_MS` | no | 10000 | Cap on the reconnect backoff after transport failures (1000 to 10000). |
| `PAYLOADBAY_CRANE_GRACE_MS` | no | 10000 | How long the deliveries in flight may finish after a stop signal (0 to 120000). |
| `PAYLOADBAY_CRANE_ALLOW` | no | | Comma-separated origins (`http://app:3000,http://billing:8080`) a local URL from Payload Bay must match. Unset, any origin is accepted except cloud metadata addresses. |

```sh
export PAYLOADBAY_URL=https://payloadbay.example
export PAYLOADBAY_CRANE_TARGET=http://localhost:3000/webhooks
export PAYLOADBAY_CRANE_TOKEN=...   # from your secret store
crane
```

### One Crane for several targets

One Crane and one token can serve several Crane targets of a project. Set each target's local URL in Payload Bay (for example `http://billing:8080/webhooks/stripe`, as Crane sees it inside its network); Payload Bay sends it with every delivery for that target, and Crane delivers there instead of to `PAYLOADBAY_CRANE_TARGET`. Because Payload Bay chooses these addresses:

- only the status of such a delivery is reported back, never the response body or content type, so a local URL cannot be used to read a private service;
- the URL must be `http` or `https` without credentials or fragment and at most 2048 characters, and must match `PAYLOADBAY_CRANE_ALLOW` when it is set;
- Crane never connects to a cloud metadata or link-local address (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, IPv4-mapped forms included), also when a name only resolves to one at connect time;
- a refused URL, or a delivery with neither its own URL nor `PAYLOADBAY_CRANE_TARGET`, is acknowledged as `local_delivery_failed` and never reaches a receiver.

Set `PAYLOADBAY_CRANE_ALLOW` to the origins of your receivers to limit what Payload Bay can reach through this Crane.

`crane --version` prints the version and `crane --help` the variables. Crane prints a start message and one line per event (`connected`, `delivery reported`, `connection lost`, `transport unavailable`). It exits with code 1 for a malformed configuration or a rejected credential.

## Behavior

- **The tunnel is the connection.** Crane opens `GET /api/v1/crane/connect` and keeps it open. Payload Bay pushes every delivery down it the moment it is queued, and a heartbeat each few seconds: a Crane target in Core is healthy only while its tunnel is open. Deliveries run in parallel, each in its own goroutine, so a slow receiver call never holds up the next delivery. A backlog that queued while Crane was offline arrives oldest first as soon as it connects.
- **Disconnect and reconnect.** A tunnel that drops, cannot be opened (network error, timeout, `5xx`, `429`) or stays silent for three heartbeats is reopened with exponential backoff and full jitter, starting at `PAYLOADBAY_CRANE_RETRY_INTERVAL_MS` and capped at `PAYLOADBAY_CRANE_MAX_BACKOFF_MS`. The delay resets once a tunnel opens. While Crane is offline, Core marks its target disconnected after 15 seconds and routes events to the next healthy target or queues them. If the connection drops while a delivery line is still arriving, Crane never learns the lease and does not call the receiver; Core lets the lease expire (`crane_lease_expired`) and redelivers.
- **Acknowledgement.** After the receiver answers, Crane reports the result and retries the identical report until the lease ends. Core accepts a repeat of the same report, so a dropped connection cannot lose or change the outcome. `409` (`stale_delivery`, `delivery_result_changed`) or `400` means Core will not take the report; Crane logs `delivery lease lost` and continues.
- **Invalid deliveries.** A delivery Crane refuses to forward (malformed, body over 1 MiB, bad headers or method) is acknowledged as `local_delivery_failed` within its lease, so Core fails over at once; the receiver is never called.
- **Rejected credential.** `401` or `403` (revoked, rotated, or the creator lost access) is permanent: Crane stops with exit code 1 instead of retrying. Core checks the credential again with every heartbeat and closes the tunnel of a revoked one.
- **Graceful shutdown.** On `SIGINT` or `SIGTERM` Crane closes the tunnel, so no new work arrives, lets the deliveries in flight finish and be acknowledged within `PAYLOADBAY_CRANE_GRACE_MS`, and exits 0. A delivery still busy after the grace period is cancelled and never reported as a success; Core redelivers it after the lease. A second signal exits at once with code 130.
- **Bytes and redirects.** The original request bytes go to the target. Local redirects are not followed, up to 64 KiB of the response is reported for `PAYLOADBAY_CRANE_TARGET` (only the status for a local URL from Payload Bay), and `host` and hop-by-hop headers are dropped.
- **At least once.** If the receiver acted but the acknowledgement was lost, a later lease may deliver again. Receivers should deduplicate on `x-payloadbay-delivery-id`.

## Protocol

Both endpoints require `Authorization: Bearer <token>` and answer with `cache-control: no-store`. Errors use the envelope `{ "error": { "code", "message", "correlationId" } }`.

`GET /api/v1/crane/connect` answers `200` with a stream of newline-delimited JSON. The first line is `{ "type": "hello", "heartbeatMs": 5000 }`, then `{ "type": "ping" }` every heartbeat, and one `{ "type": "http", ... }` line per delivery: `id`, `leaseToken`, `leaseExpiresAt`, `method`, `headers`, `bodyBase64`, a stable `idempotencyKey` (64 hexadecimal characters) shared by every attempt of the same logical send, and `url`, the target's local URL, when the target sets one. Unknown line types are ignored. Core pushes a delivery only with more than one second of lease left, never pushes the same lease twice and keeps at most 256 deliveries per credential out unacknowledged. Crane refuses a delivery with less than a second left, bounds the local call by the remaining lease, and sends `idempotencyKey` to the receiver as `x-payloadbay-delivery-id`.

`POST /api/v1/crane/deliveries/:id/complete` takes `{ "leaseToken": "...", "result": ... }` where `result` is `{ "status", "bodyBase64", "contentType" }` (at most 64 KiB of response) or `{ "networkError": "local_delivery_failed" }`, and answers `204`. A repeat of the same report is accepted; an expired, superseded, foreign or revoked lease gets `409 stale_delivery`, a different report for the same lease `409 delivery_result_changed`, and a malformed body `400 invalid_input`.

Core classifies the reported status like an HTTP target response: `2xx` succeeds; `3xx`, `408`, `425`, `429` and `5xx` hold the target and fail over; other `4xx` fail the event. The same two endpoints serve a credential for a Core destination and one for a Crane target, so Crane needs no configuration for either.

## Releases

A maintainer publishes a GitHub Release for a tag `vMAJOR.MINOR.PATCH`, optionally with `-alpha.N`, `-beta.N` or `-rc.N`, and marks suffixed versions as prereleases. The release notes are generated from the merged pull requests, grouped by label as configured in [`.github/release.yml`](.github/release.yml); review them and name any breaking change before publishing.

Publishing starts [`.github/workflows/release.yml`](.github/workflows/release.yml). It validates the tag, checks that the commit is on `master` and passed CI, builds the binaries for every platform with the version from the tag and smoke-tests each one against a local Core stand-in, including the Linux binary on Alpine. It also installs the `.deb` on Ubuntu and the `.rpm` on Fedora and runs them. The publish jobs then wait in the protected `release` environment for a reviewer: one attaches the binaries, the `.deb` and `.rpm` packages, the install scripts and the checksums to the release, another pushes both images to GHCR from the same verified binaries, and another updates the [Homebrew formula](https://github.com/payloadbay/homebrew-tap) once the assets are attached. A Windows job then installs the published binary with winget, and for the newest stable release the last job opens the pull request to winget with the `WINGET_PKGS_TOKEN` secret of the `release` environment. A published version is never replaced. Pull requests and manual runs build and test everything without publishing.

## Development

You need Go (the version in [`go.mod`](go.mod)) and, for the install script and release policy tests, Node 22 and Bun.

```sh
git clone https://github.com/payloadbay/crane.git
cd crane
go run ./cmd/crane --version
bun install       # installs the pre-push hook
bun run check     # gofmt, go vet, Go tests with the race detector and coverage, node tests
```

`VERSION=0.0.0-dev scripts/release/build-binaries.sh dist` cross-compiles every platform into `dist`, and `node scripts/release/smoke.mjs --version 0.0.0-dev -- dist/crane-<os>-<arch>` runs a binary against the local Core stand-in.

| Path | Contents |
| --- | --- |
| `cmd/crane/` | Entry point: flags, signals, exit codes |
| `internal/agent/` | Configuration, the tunnel stream (`Connect`), local delivery and acknowledgement of one pushed request (`Handle`), and the loop with reconnect backoff, parallel deliveries and graceful stop (`RunLoop`) |
| `deploy/` | `Dockerfile` (runtime image), `Dockerfile.bin` (binary-only image) and `nfpm.yaml` (Linux packages) |
| `scripts/install.sh`, `scripts/install.ps1` | The checksum-verifying installers attached to each release |
| `scripts/release/` | Builds the binaries and Linux packages, stages the images, resolves the tag, renders, tests and submits the winget manifests, and smoke-tests a build |
| `tests/` | Install script and release policy tests, and the Node Core stand-in used by the smoke test |

The Go tests run against a local Core stand-in and receiver over real sockets and cover the contract, push and parallel delivery, lease expiry, authentication failures, `5xx` backoff, silent and dropped tunnels, connections dropped mid-line and mid-acknowledgement, reconnects and graceful shutdown.

Read the [contribution guidelines](https://github.com/payloadbay/.github/blob/master/CONTRIBUTING.md) before starting non-trivial work, and report suspected vulnerabilities through the [private security policy process](https://github.com/payloadbay/.github/security/policy).

## License

Crane is licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). An application that only receives webhooks from Crane is not covered by its license.

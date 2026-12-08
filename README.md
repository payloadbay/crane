# Payload Bay Runner (development)

Outbound-only delivery to a private local receiver. The local service does not
need a public port: Payload Bay receives webhooks and the Runner claims work over
an outbound authenticated connection.

Tracking: [Core #18](https://github.com/payloadbay/payloadbay/issues/18).

**Unreleased development agent.** It speaks the Core Runner transport (Core pull
request #19, merged) and works for both a configured destination and a Runner
target in a forwarding target group (Core pull request #49, merged). Neither is in
a published Core release yet. Do not point this prototype at production or treat it
as a general ngrok reverse proxy.

Node 22.23.5 or newer is required to run from source or from npm (the standalone binary and the container image bring their own runtime). No runtime dependency or install token is
required. Run `bun install` to install the development-only push hook;
`bun run check` (Bun is needed for the release policy tests) runs the syntax checks and the tests with an 80% line and function
coverage minimum, and matches the hook and CI.

## Install

**Nothing is published yet.** The release workflow is in this repository, but no
Runner release, package or image exists until a maintainer publishes the first
release (`v0.1.0-alpha.1`). Until then, run the agent from a clone (see
[Run from source](#run-from-source)). The three install options below describe what
each release publishes. Releases are prereleases (`-alpha.N`, `-beta.N`, `-rc.N`)
until `v1.0.0`: a prerelease never moves `latest`, so pin the exact version.

Replace `0.1.0-alpha.1` below with the release you want.

### Standalone binary (preferred)

No Node, Bun or package manager is needed. Each release attaches one binary per
platform and a `SHA256SUMS` file, and both are covered by GitHub build provenance
attestations.

| Platform                      | File                                  |
| ----------------------------- | ------------------------------------- |
| Linux x64 / arm64 (glibc)     | `payloadbay-runner-linux-x64`, `payloadbay-runner-linux-arm64` |
| Linux x64 / arm64 (musl, Alpine) | `payloadbay-runner-linux-x64-musl`, `payloadbay-runner-linux-arm64-musl` |
| macOS Apple silicon / Intel   | `payloadbay-runner-darwin-arm64`, `payloadbay-runner-darwin-x64` |
| Windows x64                   | `payloadbay-runner-windows-x64.exe`   |

```sh
VERSION=0.1.0-alpha.1
FILE=payloadbay-runner-linux-x64   # pick your platform from the table
BASE=https://github.com/payloadbay/runner/releases/download/v$VERSION
curl -fsSLO "$BASE/$FILE" -O "$BASE/SHA256SUMS"
grep -F " $FILE" SHA256SUMS | sha256sum -c -     # macOS: shasum -a 256 -c -
gh attestation verify "$FILE" --repo payloadbay/runner   # optional, needs the GitHub CLI
chmod +x "$FILE" && sudo mv "$FILE" /usr/local/bin/payloadbay-runner
payloadbay-runner --version
```

There is deliberately no `curl | sh` installer: download, verify, then run (or use
the verifying [install script](#install-in-a-container-or-on-a-host) below, which
does those steps for you). The
binaries are not code signed, so the checksum and the attestation are the way to
verify them. Like the Node agent, a binary reads its configuration from the
environment only and never from a `.env` or `bunfig.toml` file in the working
directory.

### Install in a container or on a host

`scripts/install.sh` is a POSIX `sh` script that installs the standalone binary on
Linux (glibc or musl, x64 or arm64) and macOS (Apple silicon or Intel) with no npm.
It needs only `curl` or `wget`, and `sha256sum`, `shasum` or `openssl`, so it works
in Alpine, `debian-slim` and busybox images. Every release attaches the
version-matched `install.sh` (listed in `SHA256SUMS` and covered by the build
provenance attestation), so take the script from the release you are installing,
never from a branch.

The script verifies what it downloads: it fetches the binary and `SHA256SUMS` from
the GitHub Release over HTTPS, checks the checksum **before** installing (a mismatch
or a missing entry aborts and deletes the download), installs atomically with mode
`0755`, and runs nothing it downloaded except `payloadbay-runner --version` at the
end. It never uses `sudo` (a directory that is not writable is an error), never
modifies `PATH`, and takes no token.

The recommended pattern is to download the script, read it, then run it with a
pinned version:

```sh
VERSION=v0.1.0-alpha.1
curl --proto '=https' --tlsv1.2 -fsSLo install.sh \
  "https://github.com/payloadbay/runner/releases/download/$VERSION/install.sh"
less install.sh                      # read it
sh install.sh --version "$VERSION" --dry-run
sh install.sh --version "$VERSION" --dir "$HOME/.local/bin"
```

| Option                 | Meaning                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `--version <tag>`      | Required: a release tag such as `v0.1.0-alpha.1`, or `latest` for the newest **stable** release. Prereleases are never picked implicitly. |
| `--dir <directory>`    | Install directory, default `/usr/local/bin`. It must exist and be writable.              |
| `--repo <owner/name>`  | Release repository, default `payloadbay/runner`.                                         |
| `--dry-run`            | Print the platform, URLs and target, and download and install nothing.                   |
| `--verify-attestation` | Also run `gh attestation verify` (needs the GitHub CLI); the install fails if it does not verify. |

In a Dockerfile, pin the version and run the Runner as a non-root user. Installing
into `/usr/local/bin` needs root, so do it in a build step before `USER`:

```dockerfile
FROM debian:bookworm-slim
ARG RUNNER_VERSION=v0.1.0-alpha.1
# Optional: pin the script itself too (its checksum is in the release's SHA256SUMS).
ARG INSTALL_SH_SHA256=
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && curl --proto '=https' --tlsv1.2 -fsSLo /tmp/install.sh \
      "https://github.com/payloadbay/runner/releases/download/${RUNNER_VERSION}/install.sh" \
 && if [ -n "$INSTALL_SH_SHA256" ]; then echo "$INSTALL_SH_SHA256  /tmp/install.sh" | sha256sum -c -; fi \
 && sh /tmp/install.sh --version "$RUNNER_VERSION" --dir /usr/local/bin \
 && rm /tmp/install.sh
RUN useradd --system --no-create-home runner
USER runner
ENTRYPOINT ["payloadbay-runner"]
```

On Alpine, use `apk add --no-cache curl libstdc++ libgcc` (the script picks the musl
binary itself; that binary needs `libstdc++` and `libgcc` at run time, which the
`node:*-alpine` images already include but a plain `alpine` image does not).
Configuration is environment only, as for every other install method.

The script reads `PAYLOADBAY_INSTALL_BASE_URL` and `PAYLOADBAY_INSTALL_API_URL`
only for its own tests. They are honoured solely for `http://127.0.0.1:<port>` and
any other value is rejected, so they cannot point a download at another host; do not
use them.

The `ghcr.io/payloadbay/runner` image is not a source for a binary: it is Node
running `src/cli.mjs`, not a standalone executable, so do not `COPY --from` it.

### Install on Windows

`scripts/install.ps1` does the same for Windows x64, in Windows PowerShell 5.1 or
PowerShell 7+, with no administrator rights. It downloads
`payloadbay-runner-windows-x64.exe` and `SHA256SUMS` from the release over HTTPS,
verifies the checksum with `Get-FileHash` before installing, installs
`payloadbay-runner.exe` into `$env:LOCALAPPDATA\payloadbay-runner` (change it with
`-Dir`), runs only `--version` from the download, and prints, but never runs, the
command that adds the directory to `PATH`. Options: `-Version` (required, a tag or
`latest` for the newest stable release), `-Dir`, `-Repo`, `-DryRun` and
`-VerifyAttestation`. Download it from the release, read it, then run it pinned:

```powershell
$Version = 'v0.1.0-alpha.1'
Invoke-WebRequest -UseBasicParsing -OutFile install.ps1 `
  "https://github.com/payloadbay/runner/releases/download/$Version/install.ps1"
Get-Content install.ps1                       # read it
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Version $Version -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Version $Version
```

The PowerShell script is exercised in CI with PowerShell on Linux against a local
fake release server; it has not been run on Windows itself yet, so treat the
Windows install as unverified until the first release is tried there.

### npm package

The package `@payloadbay/runner` needs Node 22.23.5 or newer, or Bun, and has no
dependencies. It installs the `payloadbay-runner` command.

```sh
npx @payloadbay/runner@0.1.0-alpha.1      # or: bunx @payloadbay/runner@0.1.0-alpha.1
npm install --global @payloadbay/runner@0.1.0-alpha.1
```

It is published from the release workflow with npm provenance (trusted
publishing); no npm token is stored anywhere.

### Container image

`ghcr.io/payloadbay/runner` is a multi-architecture (`linux/amd64`, `linux/arm64`)
image with an SBOM and provenance. It is Node on Alpine, runs as the unprivileged
`node` user, exposes no port, and stops cleanly on `SIGTERM` (for example
`docker stop`). Tags are the exact version (`0.1.0-alpha.1`), the channel while it
is a prerelease (`alpha`, `beta`, `rc`), and for stable releases also `1.2`, `1` and
`latest`.

```sh
docker run --rm \
  -e PAYLOADBAY_URL -e PAYLOADBAY_RUNNER_TARGET -e PAYLOADBAY_RUNNER_TOKEN \
  ghcr.io/payloadbay/runner:0.1.0-alpha.1
```

Pass the token through the environment (or your orchestrator's secret store), never
as an argument or in an image. A receiver on the host is reachable as
`host.docker.internal` (add `--add-host=host.docker.internal:host-gateway` on
Linux) or through a shared network.

### Run from source

Clone the repository and run it with Node 22.23.5 or newer; there is nothing to
build.

```sh
git clone https://github.com/payloadbay/runner.git
cd runner
```

## Get a token

In Core, create the Runner credential through the API with an account or API key
that has `destinations.configure` and `payload.read`:

- for a forwarding target (`"kind": "runner"`): `POST /api/v1/targets/{targetId}/runner`
- for several forwarding targets served by one Runner: give each target a Runner key
  (`runnerKey`), then `POST /api/v1/projects/{projectId}/runner-credentials` with
  `{"targetIds": [...]}`. Targets can be added or removed later without a new token.
- for a destination: `POST /api/v1/destinations/{destinationId}/runner`, then publish
  the route again

The response contains a `pabr_...` token, shown once. Posting again rotates it and
revokes the previous one; `DELETE` revokes it. Keep it in your secret store and pass
it only through `PAYLOADBAY_RUNNER_TOKEN`. Core accepts only this token on the two
Runner endpoints, as `Authorization: Bearer pabr_...`.

## Run

Configuration is environment only. The server URL, local target and credential are
never command-line arguments, and none of them is written to logs.

| Variable                          | Required | Default | Meaning                                                                                               |
| --------------------------------- | -------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `PAYLOADBAY_URL`                  | yes      |         | Payload Bay HTTPS origin, no path. Plain HTTP is accepted only on loopback, for development.          |
| `PAYLOADBAY_RUNNER_TARGET`        | yes, unless keyed routes are set |  | The local HTTP(S) URL deliveries are sent to. The server can never change it.                         |
| `PAYLOADBAY_RUNNER_TARGET_<KEY>`  | no       |         | The local route for the Runner target whose key is `<key>` (the suffix in lower case): an absolute HTTP(S) URL, or a path against `PAYLOADBAY_RUNNER_BASE_URL`. See [Several targets](#several-targets). |
| `PAYLOADBAY_RUNNER_BASE_URL`      | no       |         | Base URL for keyed routes and health URLs given as a path.                                            |
| `PAYLOADBAY_RUNNER_HEALTH_<KEY>`  | no       |         | Local health URL for a key. While it does not answer `2xx`, the key is not claimed.                   |
| `PAYLOADBAY_RUNNER_TOKEN`         | yes      |         | Runner credential (`pabr_...`) from Core. Keep it in local secret storage.                            |
| `PAYLOADBAY_RUNNER_POLL_INTERVAL_MS` | no    | 2000    | Pause between polls while idle (250 to 10000). Values above 10000 are rejected at start-up so the Runner always polls well inside Core's 20 second presence window. |
| `PAYLOADBAY_RUNNER_TIMEOUT_MS`    | no       | 15000   | Longest wait for the local receiver (1000 to 60000), further bounded by the lease.                    |
| `PAYLOADBAY_RUNNER_MAX_BACKOFF_MS` | no      | 10000   | Cap on the reconnect backoff after transport failures (1000 to 10000; larger values are rejected). Core calls a Runner disconnected after 20 seconds without a poll. |
| `PAYLOADBAY_RUNNER_GRACE_MS`      | no       | 10000   | How long a delivery in flight may finish after a stop signal (0 to 120000).                           |

```sh
export PAYLOADBAY_URL=https://payloadbay.example
export PAYLOADBAY_RUNNER_TARGET=http://localhost:3000/webhooks
export PAYLOADBAY_RUNNER_TOKEN=...   # from your secret store
payloadbay-runner                   # from source: node src/cli.mjs, or bun run start
```

### Several targets

One Runner with one token can serve several Runner targets of a project, each on
its own local route. Core names the key of each delivery and never sends an
address; the Runner maps keys to routes from its environment:

```sh
export PAYLOADBAY_URL=https://payloadbay.example
export PAYLOADBAY_RUNNER_TOKEN=...
export PAYLOADBAY_RUNNER_BASE_URL=http://app:3000
export PAYLOADBAY_RUNNER_TARGET_CREEM=/payment/creem/webhook
export PAYLOADBAY_RUNNER_TARGET_STRIPE=/payment/stripe/webhook
export PAYLOADBAY_RUNNER_TARGET_EVENTSUB=/twitch/eventsub
export PAYLOADBAY_RUNNER_HEALTH_STRIPE=/health
payloadbay-runner
```

The suffix is the key in upper or lower case; a key with `-` needs the `-` in the
variable name too, which shells cannot `export` (container environments can), so
prefer `_` in keys. Each key polls in its own loop, so a slow or failing route
holds up only its own target. A key whose health URL fails is left out of claims:
its target turns unhealthy in Core and failover applies before a delivery is
attempted. A key the credential is not bound to is retried at the backoff cap
(`target key not bound`) until it is bound, while the other keys keep delivering.
A delivery for a key the Runner has no route for is refused as
`local_delivery_failed`. Starting with only `PAYLOADBAY_RUNNER_TARGET` against a
credential that serves several targets stops the Runner with exit code 1.

The Runner prints a start message and one line per event (`delivery reported`,
`transport unavailable`) and never prints the token, the target URL or any payload.
It exits with code 1 for a malformed configuration or a rejected credential.

## Behavior

- **Polling is the connection.** The Runner calls `POST /api/v1/runner/claim`
  repeatedly. An idle poll returns 204 and is the heartbeat: a Runner target in
  Core is healthy only while its Runner keeps polling. When a delivery is waiting
  the Runner takes it and immediately polls again, so a backlog drains without the
  idle pause.
- **Disconnect and reconnect.** A claim that fails (network drop, connection
  reset, timeout, `5xx`, `429`) is retried with exponential backoff and full jitter,
  starting at the poll interval and capped at `PAYLOADBAY_RUNNER_MAX_BACKOFF_MS`.
  The delay resets after any success, so a Runner reconnects by itself when Core
  comes back. While it is offline Core marks a Runner target disconnected after 20
  seconds and sends events to the next healthy target, or queues them.
  If the connection drops while a claim response is still arriving, the Runner
  never learns the lease token and does not call the receiver; Core lets that lease
  expire and treats the delivery as failed (`runner_lease_expired`), then redelivers.
- **Acknowledgement.** After the receiver answers, the Runner reports the result
  and keeps retrying the identical report (short backoff) until the lease ends. Core
  accepts a repeat of the same report, so a dropped connection around the
  acknowledgement cannot lose or change the outcome. `409` (`stale_delivery`,
  `delivery_result_changed`) or `400` means Core will not take the report; the
  Runner stops retrying it, logs `delivery lease lost` and continues. If Core stays
  unreachable until the lease ends, the Runner backs off like any failed poll.
- **Invalid deliveries.** A delivery the Runner refuses to forward (malformed, body over
  1 MiB, bad headers or method) is acknowledged as `local_delivery_failed` within its
  lease so Core fails over at once; the receiver is never called. An envelope without a
  usable id and lease token cannot be acknowledged and is dropped; Core then fails it
  when the lease expires.
- **Rejected credential.** `401` or `403` (revoked, rotated, or the creator lost
  access), on a claim or an acknowledgement, is permanent (except `403
  runner_target_not_bound` for one key, see [Several targets](#several-targets)): the Runner stops with
  exit code 1 instead of retrying.
- **Graceful shutdown.** On `SIGINT` or `SIGTERM` the Runner stops claiming new
  work, lets the delivery in flight finish and be acknowledged (retries included, up
  to `PAYLOADBAY_RUNNER_GRACE_MS`) and exits 0. If the receiver or Core is still
  busy after the grace period the delivery is cancelled and never reported as a
  success; its lease expires and Core redelivers or fails over. A second signal
  exits immediately with code 130.
- **Bytes and redirects.** Original request bytes go to the fixed target, local
  redirects are not followed and up to 64 KiB of the response is reported. Larger
  responses are reported as a delivery failure. The server cannot select the
  target, and `host` and hop-by-hop headers are dropped.
- **At least once.** If the receiver acted but the acknowledgement was lost, a
  later lease may deliver again. Receivers should deduplicate on
  `x-payloadbay-delivery-id`; this is at-least-once transport, never exactly-once.

## Protocol

Both endpoints require `Authorization: Bearer <token>` and answer with
`cache-control: no-store`. Errors use the envelope
`{ "error": { "code", "message", "correlationId" } }`.

`POST /api/v1/runner/claim` takes an optional JSON body `{ "targets": ["stripe"] }`
naming the Runner keys the claim serves; the Runner sends one key per claim loop
and no body for a single target. It returns `204` when idle, or `200` with one
delivery: `id`, `target` (the Runner key, when the target has one), `leaseToken`,
`leaseExpiresAt`, `method`, `headers`, `bodyBase64` and a stable
`idempotencyKey` (64 hexadecimal characters) shared by every attempt of the same
logical send. Core only hands out a delivery with more than one second of lease
left and never hands the same lease out twice. The Runner refuses a delivery that
has under a second left, bounds the local call by the remaining lease, and sends
`idempotencyKey` to the receiver as `x-payloadbay-delivery-id`.

`POST /api/v1/runner/deliveries/:id/complete` takes
`{ "leaseToken": "...", "result": ... }` where `result` is
`{ "status", "bodyBase64", "contentType" }` (at most 64 KiB of response) or
`{ "networkError": "local_delivery_failed" }`, and answers `204`. A repeat of the
same report is accepted; an expired, superseded, foreign or revoked lease gets
`409 stale_delivery`, a different report for the same lease `409
delivery_result_changed`, and a malformed body `400 invalid_input`.

Core classifies the reported status like an HTTP target response: `2xx` succeeds,
`3xx`, `408`, `425`, `429` and `5xx` hold the target and fail over, other `4xx`
fail the event. The Runner reports the receiver's status unchanged.

The same two endpoints serve a credential created for a Core destination and one
created for a Runner target in a forwarding target group; the agent cannot tell
them apart and needs no configuration for either.

## Releases

A maintainer publishes a GitHub Release for a tag `vMAJOR.MINOR.PATCH`, with an
optional `-alpha.N`, `-beta.N` or `-rc.N` suffix (the first is `v0.1.0-alpha.1`),
and marks suffixed versions as prereleases. `.github/workflows/release.yml` then
validates the tag and the commit, and three jobs wait in the protected `release`
environment for a reviewer: the binaries and checksums are attached to the release,
the package is published to npm, and the image is pushed to GHCR. The version is
taken from the tag at publish time and is never committed. Pull requests and
manual runs build and smoke-test everything without publishing. To try the
artifacts locally, `scripts/release/build-binaries.sh dist` builds the binaries
(Bun 1.3.14) and `node scripts/release/smoke.mjs -- <command>` runs a command
against the local Core stand-in.

## Layout

- `src/agent.mjs` validates configuration and performs one claim, local delivery
  and acknowledgement, retried until the lease ends (`runOnce`).
- `src/loop.mjs` is the polling loop with backoff and graceful stop (`runLoop`).
- `src/cli.mjs` is the entry point and signal handling.
- `deploy/Dockerfile` is the container image; `scripts/release/` builds and smoke-tests
  the release artifacts and resolves the tag; `scripts/install.sh` and
  `scripts/install.ps1` are the checksum-verifying installers attached to each release.
- `tests/` use real local HTTP servers for Core and the receiver. `tests/support.mjs`
  is a local stand-in for the Core Runner transport; `tests/protocol.test.mjs` covers
  the contract, lease expiry, authentication failures, `5xx` backoff, dropped
  connections mid-claim and mid-acknowledgement, reconnect and graceful shutdown.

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

There is deliberately no `curl | sh` installer: download, verify, then run. The
binaries are not code signed, so the checksum and the attestation are the way to
verify them. Like the Node agent, a binary reads its configuration from the
environment only and never from a `.env` or `bunfig.toml` file in the working
directory.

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
| `PAYLOADBAY_RUNNER_TARGET`        | yes      |         | The local HTTP(S) URL deliveries are sent to. The server can never change it.                         |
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
  access), on a claim or an acknowledgement, is permanent: the Runner stops with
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

`POST /api/v1/runner/claim` returns `204` when idle, or `200` with one delivery:
`id`, `leaseToken`, `leaseExpiresAt`, `method`, `headers`, `bodyBase64` and a stable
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
  the release artifacts and resolves the tag.
- `tests/` use real local HTTP servers for Core and the receiver. `tests/support.mjs`
  is a local stand-in for the Core Runner transport; `tests/protocol.test.mjs` covers
  the contract, lease expiry, authentication failures, `5xx` backoff, dropped
  connections mid-claim and mid-acknowledgement, reconnect and graceful shutdown.

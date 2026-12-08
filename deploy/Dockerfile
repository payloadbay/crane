# The Payload Bay Crane image: the static Crane binary on distroless static (CA certificates, time zone data and a
# nonroot user, no shell or package manager), run as the unprivileged nonroot user. The Crane makes outbound
# connections only: no port is exposed. It handles SIGTERM itself, so it runs as PID 1 and drains the delivery in
# flight before exiting 0.
#
# Built by the release workflow with the release binaries as the context: scripts/release/stage-images.sh lays them
# out as image/<architecture>/crane, so every architecture gets the binary that was checksummed and smoke-tested.
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab

ARG TARGETARCH
COPY --chmod=0755 image/${TARGETARCH}/crane /usr/local/bin/crane

USER nonroot
ENTRYPOINT ["/usr/local/bin/crane"]

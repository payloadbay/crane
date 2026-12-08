# The Payload Bay Crane image: the plain Node ESM agent on a pinned Alpine Node, run as the unprivileged node user.
# The Crane has no runtime dependencies, so nothing is installed. It makes outbound connections only: no port is
# exposed and no shell or package manager is needed at run time. The agent handles SIGTERM itself, so it runs as PID 1
# and drains the delivery in flight before exiting 0.
FROM node:22.23.5-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694

WORKDIR /opt/crane
COPY --chown=root:root package.json ./
COPY --chown=root:root src/ ./src/

ENV NODE_ENV=production
USER node
ENTRYPOINT ["node", "/opt/crane/src/cli.mjs"]

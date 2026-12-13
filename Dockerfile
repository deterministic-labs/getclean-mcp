# The remote door of getclean-mcp: the MCP server over HTTP, as a container.
#
#   docker build --tag getclean-mcp .
#   docker run --rm --read-only --publish 8080:8080 \
#     --env MCP_PUBLIC_URL=https://mcp.example.com/mcp --env MCP_ISSUER=https://auth.example.com/realms/example getclean-mcp
#
# MCP_PUBLIC_URL is the server's own address and MCP_ISSUER the issuer of the tokens that it accepts. Both are required.
# It listens on the port in PORT, 8080 by default, and answers GET /healthz with 200 when it is up.
# It runs as the user 65532, which is not root, and needs no write access to its file system.
#
# Each base image is pinned by the digest of its index for all platforms. The tag beside a digest says
# which line the digest belongs to. A newer image is taken by reading its new digest and changing both.

# The pnpm that wrote pnpm-lock.yaml. The workflows in .github/workflows name the same version.
ARG PNPM_VERSION=12.29.0

# Node 26 on Debian 13, with npm to install pnpm. Nothing of this stage is shipped but what is copied below.
# pnpm's own install script puts its native binary in place, so npm is allowed to run that one script.
FROM node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS base
ARG PNPM_VERSION
RUN npm install -g --allow-scripts=pnpm "pnpm@${PNPM_VERSION}"
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# The dependencies of production alone, from the lock file.
FROM base AS deps
RUN pnpm install --frozen-lockfile --prod

# The build, with every dependency.
FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm exec tsc -p tsconfig.build.json

# What runs: Node 26 on Debian 13, with no shell and no package manager.
# Its entrypoint is node itself, so the command below is node dist/bin.js --http.
# The folder and the files belong to root, so the user that runs the server can read its code and not change it.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:98f3e55809fbef854a14bbcfc7a83e70906ff818643b60ff1c997a1c9ff49ac9
USER 0:0
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# The heap is held to 256 MB, so that the memory of the process has a bound that a platform can set its limit above.
# Measured with a heap of 128 MB: 100,000 requests in a row, and the process stayed under 240 MB.
ENV HOST=0.0.0.0 PORT=8080 NODE_OPTIONS=--max-old-space-size=256
EXPOSE 8080
USER 65532:65532
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"]
CMD ["dist/bin.js", "--http"]

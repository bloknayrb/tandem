# Tandem as users install it, Claude Code, and the behaviour cases. Build from the repository root:
#   docker compose -f scripts/behavior/compose.yaml build
FROM rust:1-slim-bookworm AS reaper
WORKDIR /reaper
COPY reaper .
RUN cargo build --release --locked

# It carries a browser and the libraries it needs.
FROM mcr.microsoft.com/playwright:v1.65.2-noble AS base

FROM base AS tandem
WORKDIR /rig
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build && npm pack --ignore-scripts --pack-destination /tmp \
  && npm install -g --prefix /opt/tandem --ignore-scripts --no-audit --no-fund /tmp/tandem-editor-*.tgz

FROM base
ARG CLAUDE_CODE_VERSION=2.1.358
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
  && install -d -o pwuser -g pwuser /signin /work
COPY --from=reaper /reaper/target/release/tandem-reaper /usr/local/bin/tandem-reaper
COPY --from=tandem /opt/tandem /opt/tandem
COPY --from=tandem /rig /rig
ENV RIG_IN_CONTAINER=1 TANDEM_REAPER_PATH=/usr/local/bin/tandem-reaper LANG=C.UTF-8
WORKDIR /rig
USER pwuser
ENTRYPOINT ["bash", "scripts/behavior/entry.sh"]

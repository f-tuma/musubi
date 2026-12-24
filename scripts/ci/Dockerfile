# The machine a GitHub ubuntu-latest job had, reduced to what the steps in
# steps.sh use. Every input is pinned by digest or by a build argument that
# run.mjs reads from the commit under test.
ARG NODE_VERSION
FROM docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS docker-cli
FROM eclipse-temurin:17-jdk@sha256:1d0ac6d98a063ae0e3971141faa815077dbf7a76aff7759fd1123d7256307ca9 AS jdk17
FROM node:${NODE_VERSION}-bookworm-slim AS node

FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
LABEL musubi-ci.tools=1
ARG PNPM_VERSION
ARG PLAYWRIGHT_VERSION
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 JAVA_HOME=/opt/java/17 JAVA_HOME_17_X64=/opt/java/17 \
  PATH=/opt/java/17/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=jdk17 /opt/java/openjdk /opt/java/17
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl file git jq openssl procps python3 unzip xz-utils zip \
  && npm install --global "pnpm@${PNPM_VERSION}" \
  && npx --yes "playwright@${PLAYWRIGHT_VERSION}" install-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm

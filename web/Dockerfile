# The web of freezarr. Build it with this folder as the context:
#   docker build -t ghcr.io/jadfreex/freezarr-web:0.1.1 web
# It has no dependencies to install: the code and the public files are all of it.
# Pinned by digest: THIRD_PARTY_NOTICES.md lists what this very image holds.
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645

# All of them: the base brings its own, which would speak of Bun. scripts/release.sh gives the last three.
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
LABEL org.opencontainers.image.title=freezarr-web \
  org.opencontainers.image.description="The web of freezarr: archives movies and seasons from an *arr stack to an external disk, and brings them back" \
  org.opencontainers.image.url=https://github.com/jadfreex/freezarr \
  org.opencontainers.image.source=https://github.com/jadfreex/freezarr \
  org.opencontainers.image.licenses=GPL-3.0-only \
  org.opencontainers.image.version=$VERSION \
  org.opencontainers.image.revision=$REVISION \
  org.opencontainers.image.created=$CREATED

WORKDIR /app
COPY src src
COPY public public
COPY LICENSE THIRD_PARTY_NOTICES.md /usr/share/licenses/freezarr/
# A named volume mounted here takes this owner. With `read_only`, it is all that is written.
RUN mkdir /data && chown bun:bun /data

ENV NODE_ENV=production
USER bun
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["bun", "-e", "const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/healthz`); process.exit(r.ok ? 0 : 1)"]
CMD ["bun", "src/server.ts"]

# The web of freezarr. Build it with this folder as the context:
#   docker build -t freezarr-web:0.1.0 web
# It has no dependencies to install: the code and the public files are all of it.
FROM oven/bun:1.5.0-alpine

WORKDIR /app
COPY src src
COPY public public
# A named volume mounted here takes this owner. With `read_only`, it is all that is written.
RUN mkdir /data && chown bun:bun /data

ENV NODE_ENV=production
USER bun
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["bun", "-e", "const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/healthz`); process.exit(r.ok ? 0 : 1)"]
CMD ["bun", "src/server.ts"]

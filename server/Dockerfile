FROM node:22-bookworm-slim AS ui
WORKDIR /src/desktop
COPY desktop/package.json desktop/package-lock.json ./
RUN npm ci
COPY desktop/ ./
RUN npm run build:ui

FROM golang:1.25-bookworm AS backend
WORKDIR /src/server
COPY server/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /buddy .

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system buddy \
  && useradd --system --gid buddy --home-dir /app buddy \
  && mkdir -p /app/web \
  && chown -R buddy:buddy /app
WORKDIR /app
COPY --from=backend --chown=buddy:buddy /buddy /app/buddy
COPY --from=ui --chown=buddy:buddy /src/desktop/out/ /app/web/
ENV PORT=8080
EXPOSE 8080
USER buddy
CMD ["/bin/sh", "-c", "exec /app/buddy -addr :${PORT:-8080} -web /app/web"]

FROM node:22-bookworm AS web
WORKDIR /app
COPY desktop/ ./
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
RUN test -n "$NEXT_PUBLIC_SUPABASE_URL" && test -n "$NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run build:ui

FROM golang:1.25-bookworm AS api
WORKDIR /app
COPY server/ ./
RUN go build -o /buddy .

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg espeak-ng && rm -rf /var/lib/apt/lists/*
COPY --from=web /app/out /web
COPY --from=api /buddy /buddy
ENV BUDDY_HOSTED=1
USER 65534
EXPOSE 8080
CMD ["/buddy","-addr",":8080","-web","/web"]

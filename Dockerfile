FROM node:22-bookworm AS web
WORKDIR /app
COPY desktop/package*.json desktop/
RUN cd desktop && npm ci
COPY desktop desktop
RUN cd desktop && npm run build

FROM golang:1.25-bookworm AS server
WORKDIR /app
COPY server/go.mod server/go.sum* ./
COPY server .
RUN go build -o /buddy-server .

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=server /buddy-server /app/buddy-server
COPY --from=web /app/desktop/out /app/desktop/out
ENV BUDDY_STATE_FILE=/data/buddy-state.json
EXPOSE 8080
CMD ["/app/buddy-server", "-addr", "0.0.0.0:8080", "-web", "/app/desktop/out"]

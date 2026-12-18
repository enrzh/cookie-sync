# Cookie Sync server: a static (musl) binary on a minimal base image, no shell, no package manager.
# docker compose builds it (see docker-compose.yaml); by hand: docker build -t cookie-sync-server server
FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
# Build for the musl target explicitly: the static-CRT flag then applies to the server only, not to
# proc-macros (which a static CRT cannot build).
ENV RUSTFLAGS="-C target-feature=+crt-static"
RUN T="$(rustc -vV | sed -n 's/^host: //p')" \
 && cargo build --release --locked --target "$T" \
 && install -D "target/$T/release/cookie-sync-server" /out/cookie-sync-server \
 && mkdir -p /out/data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/cookie-sync-server /cookie-sync-server
# /data is where the volume goes; owned by the image's non-root user for runs without a volume
COPY --from=build --chown=65532:65532 /out/data /data
ENV DATA_DIR=/data PORT=8080 TMPDIR=/tmp
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=10s CMD ["/cookie-sync-server", "--health"]
ENTRYPOINT ["/cookie-sync-server"]

# Sidecar binaries

Tauri resolves `externalBin: ["binaries/cmm-server"]` by appending the running
target triple. The compiled Bun server binaries are placed here by
`scripts/build-sidecar.sh` (they are gitignored — CI regenerates them):

- `cmm-server-aarch64-apple-darwin`   (Apple Silicon)
- `cmm-server-x86_64-apple-darwin`    (Intel)
- `cmm-server-universal-apple-darwin` (Universal 2 build)

Build them with `bun run sidecar:build` (or `FAST=1 bun run sidecar:build` for
host arch only). `main.rs` calls `.sidecar("cmm-server")` (base name only) and
Tauri picks the correct file for the build target.

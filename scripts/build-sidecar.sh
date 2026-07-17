#!/usr/bin/env bash
#
# build-sidecar.sh — compile the Bun server (src/server/index.ts) to a
# standalone macOS binary, produce a Universal 2 (arm64 + x86_64) artifact,
# ad-hoc codesign it, and stage it under src-tauri/binaries/ with the exact
# target-triple suffix names Tauri's externalBin resolver expects.
#
#   Full build (both arches + universal):   bash scripts/build-sidecar.sh
#   Fast local dev (host arch only):         FAST=1 bash scripts/build-sidecar.sh
#
# Requires: Bun >= 1.2.17 (pinned to 1.2.19 below — NEVER 1.3.12, which has a
# Mach-O signature-truncation regression), plus `lipo` and `codesign` (Xcode
# command line tools). macOS only.
#
set -euo pipefail

# ---- config ----------------------------------------------------------------

BUN_VERSION="1.2.19"                       # pinned toolchain (>=1.2.17, != 1.3.12)
BAD_BUN_VERSION="1.3.12"                    # known-bad: Mach-O signature truncation
SIDECAR_BASE="cmm-server"                  # externalBin base name (shared contract)
ENTRY="src/server/index.ts"                # server entrypoint (do not modify)

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="$ROOT/dist/sidecar"                  # scratch build output
BIN_DIR="$ROOT/src-tauri/binaries"         # staged sidecars for Tauri

# Allow an explicit pinned bun via BUN_BIN=/path/to/bun; otherwise run the
# pinned version through bunx (bun@1.2.19 ships the platform binary).
BUN="${BUN_BIN:-bunx bun@${BUN_VERSION}}"

# ---- helpers ---------------------------------------------------------------

log() { printf '\033[1;34m[build-sidecar]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[build-sidecar] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# Compare dotted versions: returns 0 if $1 >= $2.
version_ge() {
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" = "$2" ]
}

require_tool() { command -v "$1" >/dev/null 2>&1 || die "required tool not found: $1"; }

# bun-<target> triple  ->  apple target-triple suffix
suffix_for() {
  case "$1" in
    bun-darwin-arm64) echo "aarch64-apple-darwin" ;;
    bun-darwin-x64)   echo "x86_64-apple-darwin" ;;
    *) die "unknown bun target: $1" ;;
  esac
}

# Compile one thin binary for a bun target into $DIST, then ad-hoc codesign it.
compile_thin() {
  local target="$1" out="$2"
  log "compiling $target -> $out"
  # shellcheck disable=SC2086
  $BUN build --compile --minify --sourcemap \
    --target="$target" \
    --outfile="$out" \
    "$ROOT/$ENTRY"
  chmod +x "$out"
  log "ad-hoc codesigning $(basename "$out")"
  codesign -s - --force "$out"
}

# ---- preflight -------------------------------------------------------------

[ "$(uname -s)" = "Darwin" ] || die "macOS only (uname -s = $(uname -s))"
require_tool lipo
require_tool codesign
require_tool bunx

RESOLVED_BUN_VERSION="$($BUN --version 2>/dev/null | tr -d '[:space:]')" \
  || die "could not run pinned bun ($BUN)"
log "using bun $RESOLVED_BUN_VERSION ($BUN)"
[ "$RESOLVED_BUN_VERSION" = "$BAD_BUN_VERSION" ] \
  && die "bun $BAD_BUN_VERSION is banned (Mach-O signature-truncation regression)"
version_ge "$RESOLVED_BUN_VERSION" "1.2.17" \
  || die "bun >= 1.2.17 required, got $RESOLVED_BUN_VERSION"

# Idempotent: clean staged outputs and scratch dir up front.
rm -f "$BIN_DIR/${SIDECAR_BASE}-"*"-apple-darwin"
mkdir -p "$DIST" "$BIN_DIR"

# ---- fast path: host arch only (local dev) ---------------------------------

if [ "${FAST:-0}" = "1" ]; then
  case "$(uname -m)" in
    arm64)  HOST_TARGET="bun-darwin-arm64" ;;
    x86_64) HOST_TARGET="bun-darwin-x64" ;;
    *) die "unsupported host arch: $(uname -m)" ;;
  esac
  HOST_SUFFIX="$(suffix_for "$HOST_TARGET")"
  THIN="$DIST/${SIDECAR_BASE}-${HOST_SUFFIX}"
  compile_thin "$HOST_TARGET" "$THIN"
  cp -f "$THIN" "$BIN_DIR/${SIDECAR_BASE}-${HOST_SUFFIX}"
  log "FAST build complete (host arch only — no universal binary produced)"
  log "produced:"
  ( cd "$BIN_DIR" && for f in "${SIDECAR_BASE}-${HOST_SUFFIX}"; do
      printf '  %-40s %8s bytes  %s\n' "$f" "$(stat -f%z "$f")" "$(file -b "$f")"
    done )
  exit 0
fi

# ---- full build: both arches + Universal 2 ---------------------------------

ARM_SUFFIX="$(suffix_for bun-darwin-arm64)"    # aarch64-apple-darwin
X64_SUFFIX="$(suffix_for bun-darwin-x64)"      # x86_64-apple-darwin
UNI_SUFFIX="universal-apple-darwin"

ARM_THIN="$DIST/${SIDECAR_BASE}-${ARM_SUFFIX}"
X64_THIN="$DIST/${SIDECAR_BASE}-${X64_SUFFIX}"
UNI_BIN="$DIST/${SIDECAR_BASE}-${UNI_SUFFIX}"

compile_thin "bun-darwin-arm64" "$ARM_THIN"
compile_thin "bun-darwin-x64"   "$X64_THIN"

log "lipo -> Universal 2 ($UNI_SUFFIX)"
lipo -create "$ARM_THIN" "$X64_THIN" -output "$UNI_BIN"
chmod +x "$UNI_BIN"
# lipo rewrites the Mach-O container, invalidating the thin signatures — re-sign.
log "ad-hoc codesigning $(basename "$UNI_BIN")"
codesign -s - --force "$UNI_BIN"

# Stage all three under src-tauri/binaries with the exact suffix names.
cp -f "$ARM_THIN" "$BIN_DIR/${SIDECAR_BASE}-${ARM_SUFFIX}"
cp -f "$X64_THIN" "$BIN_DIR/${SIDECAR_BASE}-${X64_SUFFIX}"
cp -f "$UNI_BIN"  "$BIN_DIR/${SIDECAR_BASE}-${UNI_SUFFIX}"

log "verifying signatures"
for suf in "$ARM_SUFFIX" "$X64_SUFFIX" "$UNI_SUFFIX"; do
  output=$(codesign --verify --verbose=1 "$BIN_DIR/${SIDECAR_BASE}-${suf}" 2>&1) || \
    die "signature verification failed for ${suf} ($BIN_DIR/${SIDECAR_BASE}-${suf})"
  echo "$output" | sed 's/^/  /'
done

log "produced:"
( cd "$BIN_DIR" && for suf in "$ARM_SUFFIX" "$X64_SUFFIX" "$UNI_SUFFIX"; do
    f="${SIDECAR_BASE}-${suf}"
    printf '  %-42s %9s bytes  %s\n' "$f" "$(stat -f%z "$f")" "$(file -b "$f")"
  done )
log "universal arch check: $(lipo -archs "$BIN_DIR/${SIDECAR_BASE}-${UNI_SUFFIX}")"
log "done."

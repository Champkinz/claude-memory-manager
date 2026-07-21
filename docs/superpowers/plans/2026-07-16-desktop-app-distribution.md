# Claude Memory Manager — Desktop App & Distribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the existing Bun-server + React-SPA web app as a downloadable, auto-updating **macOS desktop app**, without changing the server.

**Architecture:** A **Tauri v2** (Rust) shell wraps the existing Bun server, which is compiled to a self-contained sidecar binary via `bun build --compile`. On launch the shell picks a free port, spawns the sidecar (`CMM_PORT` + `NODE_ENV=production`), waits for it to listen, then opens a WKWebView window pointed at `http://127.0.0.1:<port>/` — so the app loads exactly the same UI it serves today, and the server's loopback/origin security checks pass unchanged. Auto-update uses Tauri's own ed25519-signed updater (independent of Apple code-signing), so updates work while the beta is Apple-unsigned.

**Tech Stack:** Bun (server + compile), React 19 / MDXEditor (unchanged UI), Tauri v2 + Rust (shell), `tauri-plugin-shell` / `-updater` / `-single-instance` / `-dialog`, GitHub Actions + `tauri-action` (CI), GitHub Releases (distribution + update feed).

## Execution corrections (discovered during implementation — 2026-07-17..21)

> M0 and M1 were executed and the app now builds, installs, launches, and serves real data on
> macOS (Tauri 2.11.5, Bun 1.2.19, Rust 1.97.1). Live execution proved the embedded code below wrong
> in these places. The **committed repo is the source of truth**; apply these when reading the plan.

1. **[M1.2 code] `WebviewUrl` import path.** `tauri::webview::WebviewUrl` is private in Tauri 2.11.x
   (E0603). Use `tauri::WebviewUrl`.
2. **[M1.1 Cargo.toml] Missing dependency.** `tauri::generate_context!()` expands to code that needs
   `serde_json` in the crate's own namespace (E0433). Add `serde_json = "1"` to `[dependencies]`.
3. **[M1.2 code] `open_main_window` borrow.** The `run_on_main_thread` closure needs its own `app`
   clone made before the closure (E0505 move-vs-borrow). Same behavior, extra clone.
4. **[STRUCTURAL — entitlements are an M1 requirement, not M4].** The plan places `entitlements.plist`
   at M4 and states hardened-runtime entitlements "only matter once hardened runtime is turned on — an
   unsigned app has no such restrictions." **This is false.** Tauri's bundler applies the hardened
   runtime to the embedded sidecar even for ad-hoc (`signingIdentity: "-"`) builds
   (`flags=0x10002(adhoc,runtime)`), so the Bun/JavaScriptCore sidecar is denied JIT pages and dies at
   boot (`SIGTRAP`, "Ran out of executable memory"). `src-tauri/entitlements.plist` (with
   `com.apple.security.cs.allow-jit` + `allow-unsigned-executable-memory`) and the
   `bundle.macOS.entitlements` key must be added at **M1**, not M4. Verified finding: that config key
   **does** propagate to the embedded `externalBin` sidecar, so no post-bundle re-sign step is needed —
   which de-risks the M4 signing work.
5. **[M1.2 / M2 note] `desktop:build` exit code.** `bun run desktop:build` exits 1 once
   `plugins.updater.pubkey` is set but `TAURI_SIGNING_PRIVATE_KEY` is not (updater-artifact signing,
   wired at M2.1). The `.app`, `.dmg`, and `.app.tar.gz` are all produced *before* that failure — judge
   success by artifacts, not exit code, until M2.1 provides the key.

## Global Constraints

Every task's requirements implicitly include these. Values are copied verbatim from the spec (`docs/superpowers/specs/2026-07-16-desktop-app-distribution-design.md`) and the shared build contract.

- **Platform:** macOS only. The Rust build script and CI are macOS-only by design (they hard-exit elsewhere).
- **Do NOT modify anything under `src/server/`** — the server ships unchanged. It already reads env `CMM_PORT` (number, default 4747), `NODE_ENV`, `CMM_PROJECTS_ROOT`, `CMM_DATA_DIR`, binds `127.0.0.1`, and logs `  http://127.0.0.1:<port>` when ready.
- **Bun build toolchain:** pinned **Bun 1.2.19** (floor `>= 1.2.17`; the HTML-import-under-`--compile` feature landed in 1.2.17). **NEVER Bun 1.3.12** (Mach-O signature-truncation regression → SIGKILL). The dev *runtime* may stay on the repo's 1.2.10; only the compile step needs the pinned Bun (via `bunx bun@1.2.19`).
- **App display name:** `Claude Memory Manager`. **Bundle identifier:** `se.babyjourney.claude-memory-manager`. **App version:** read from root `package.json` `"version"` (currently `0.1.0`).
- **Sidecar externalBin base name:** `cmm-server`. Staged files: `src-tauri/binaries/cmm-server-aarch64-apple-darwin`, `cmm-server-x86_64-apple-darwin`, `cmm-server-universal-apple-darwin`.
- **Window:** label `main`, URL `http://127.0.0.1:<port>/`, title `Claude Memory Manager`, size `1200x800`, min `900x600`.
- **Readiness:** TCP connect to `127.0.0.1:<port>` (poll 100 ms, 15 s timeout); on timeout, kill + retry with a fresh port, up to **3** spawn attempts, then a native error dialog + exit. Restart on unexpected termination, max **3**.
- **Signing (beta):** Apple-**unsigned** but **ad-hoc** signed (`tauri.conf.json` `bundle.macOS.signingIdentity = "-"`; the sidecar is `codesign -s - --force`'d in the build script). Ad-hoc is required just to *execute* on Apple Silicon.
- **Updater:** Tauri v2 updater with its own **ed25519** key (`tauri signer generate`). Pubkey in `tauri.conf.json` `plugins.updater.pubkey`; private key + password as GitHub secrets `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Update endpoint: `https://github.com/OWNER/REPO/releases/latest/download/latest.json` (`OWNER/REPO` is a real config value set at M3).
- **Distribution:** target **Universal 2** (arm64 + Intel) in one build; DMG for manual download, `.app.tar.gz` + `latest.json` for the updater.
- **Build order (invariant):** `bun install` → `build-sidecar.sh` (compile → ad-hoc sign → lipo → re-sign) → smoke test the universal binary → `tauri build --target universal-apple-darwin` → publish.

### Prerequisites (install once, locally)

- Rust via `rustup` with both Apple targets: `rustup target add aarch64-apple-darwin x86_64-apple-darwin`.
- Xcode Command Line Tools (`codesign`, `lipo`, `xcrun`): `xcode-select --install`.
- Tauri CLI is invoked via `bunx @tauri-apps/cli` (no global install needed).

---

## File Structure

New files (created by this plan). Nothing under `src/server/` or `src/app/` changes.

```
scripts/
  build-sidecar.sh        # compile Bun server → per-arch + Universal 2 binaries, ad-hoc sign, stage under src-tauri/binaries/
  smoke-sidecar.ts        # spawn a compiled binary against temp fixtures; assert list/read/save/SSE; the M0 gate
  sign-and-notarize.md    # M4 runbook: inside-out Developer ID signing + notarization
src-tauri/
  Cargo.toml              # Rust crate + Tauri v2 plugin deps
  build.rs                # tauri-build
  tauri.conf.json         # Tauri v2 config: identifier, externalBin, ad-hoc signing, updater
  entitlements.plist      # hardened-runtime entitlements (allow-jit) — used at M4
  capabilities/default.json  # ACL: shell sidecar spawn, updater, dialog
  frontend-dist/index.html   # placeholder (Tauri requires a frontendDist dir; never shown)
  binaries/README.md      # how the sidecar binaries get here (the binaries themselves are gitignored)
  icons/                  # generated app icons (gitignored source, generated set committed)
  src/main.rs             # the desktop-shell lifecycle
.github/workflows/
  release.yml             # tag-triggered Universal 2 build + ed25519-sign + draft GitHub Release
```

Modified files: `package.json` (scripts + `engines.bun`), `.gitignore` (build outputs), `README.md` (desktop section, M3).

---

# Milestone M0 — Compile spike (the gate)

**M0 proves the load-bearing assumption: the exact server + `index.html` + MDXEditor bundle compiles under `bun build --compile` and still serves the SPA, the API, SSE, and the save path.** If M0.2 fails, stop and take the fallback (Task M0.3) before any shell work.

## Task M0.1: Sidecar build script + toolchain pin + gitignore

**Files:**
- Create: `scripts/build-sidecar.sh`
- Modify: `package.json` (add `engines.bun` and the `sidecar:build` script)
- Modify: `.gitignore`

**Interfaces:**
- Produces: executables at `src-tauri/binaries/cmm-server-{aarch64,x86_64,universal}-apple-darwin` (full build) or `cmm-server-<hostarch>-apple-darwin` (FAST build). These exact paths are consumed by `tauri.conf.json` `externalBin` (M1) and `smoke-sidecar.ts` (M0.2).
- Consumes: `src/server/index.ts` (unchanged); pinned `bunx bun@1.2.19`.

- [ ] **Step 1: Create `scripts/build-sidecar.sh`**

```bash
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
  codesign --verify --verbose=1 "$BIN_DIR/${SIDECAR_BASE}-${suf}" 2>&1 | sed 's/^/  /' || true
done

log "produced:"
( cd "$BIN_DIR" && for suf in "$ARM_SUFFIX" "$X64_SUFFIX" "$UNI_SUFFIX"; do
    f="${SIDECAR_BASE}-${suf}"
    printf '  %-42s %9s bytes  %s\n' "$f" "$(stat -f%z "$f")" "$(file -b "$f")"
  done )
log "universal arch check: $(lipo -archs "$BIN_DIR/${SIDECAR_BASE}-${UNI_SUFFIX}")"
log "done."
```

- [ ] **Step 2: Make it executable**

Run: `chmod +x scripts/build-sidecar.sh`

- [ ] **Step 3: Add `engines.bun` and the `sidecar:build` script to `package.json`**

In the `"scripts"` block, add `"sidecar:build"`, and add a top-level `"engines"` block after `"scripts"`:

```json
  "scripts": {
    "start": "bun run src/server/index.ts",
    "dev": "bun --hot src/server/index.ts",
    "test": "bun test",
    "sidecar:build": "bash scripts/build-sidecar.sh"
  },
  "engines": {
    "bun": ">=1.2.17"
  },
```

- [ ] **Step 4: Add build outputs to `.gitignore`**

Append:

```
# Sidecar build outputs (regenerated by scripts/build-sidecar.sh)
/dist/
/src-tauri/binaries/cmm-server-*
```

- [ ] **Step 5: Verify the FAST build compiles and signs**

Run: `FAST=1 bun run sidecar:build`
Expected: ends with `[build-sidecar] FAST build complete …` and lists `cmm-server-aarch64-apple-darwin … Mach-O 64-bit executable arm64` (on Apple Silicon). Then confirm the signature:

Run: `codesign --verify --verbose=2 src-tauri/binaries/cmm-server-aarch64-apple-darwin`
Expected: `… valid on disk` / `satisfies its Designated Requirement` (no errors).

- [ ] **Step 6: Commit**

```bash
git add scripts/build-sidecar.sh package.json .gitignore
git commit -m "build(desktop): bun --compile sidecar build script + toolchain pin"
```

## Task M0.2: Sidecar smoke test — THE M0 GATE

**Files:**
- Create: `scripts/smoke-sidecar.ts`
- Modify: `package.json` (add `sidecar:smoke` script)

**Interfaces:**
- Consumes: a compiled binary path (argv[2]); the server's HTTP API (`GET /api/projects`, `GET/PUT /api/projects/:slug/memories/:file`, `GET /api/events`) and its env contract (`CMM_PORT`, `CMM_PROJECTS_ROOT`, `CMM_DATA_DIR`).
- Produces: exit code 0 (pass) / non-zero (fail). This is the gate that proves `bun build --compile` serves the real app.
- Note: the save round-trip uses `{raw, baseHash}` — the server (`saveMemory`, `src/server/memories.ts:183`) treats `baseHash` as the authoritative conflict check, and identical `raw` hits the no-op guard (`:202`), so **no file is ever rewritten**. Everything runs against throwaway temp dirs, never the real `~/.claude`.

- [ ] **Step 1: Create `scripts/smoke-sidecar.ts`**

```typescript
#!/usr/bin/env bun
/**
 * smoke-sidecar.ts — end-to-end smoke test for a compiled Bun sidecar binary.
 *
 *   bun run scripts/smoke-sidecar.ts <path-to-compiled-binary>
 *
 * Spawns the standalone binary against throwaway temp fixture roots (never the
 * user's real ~/.claude) and asserts the server actually works:
 *   1. readiness  — TCP connect to 127.0.0.1:<port> (poll 100ms, timeout 15s)
 *   2. GET  /api/projects            -> fixture project present
 *   3. GET  /api/projects/.../<fact> -> fact content round-trips
 *   4. PUT  same content back        -> { ok: true } (no-op save path; safe)
 *   5. SSE  /api/events              -> ": connected" preamble arrives
 * Then it kills the child and exits 0 on success, non-zero (with a clear
 * message) on any failure.
 *
 * Everything reads/writes ONLY the temp fixture dirs passed via
 * CMM_PROJECTS_ROOT / CMM_DATA_DIR — the real ~/.claude is never touched.
 */

import { spawn } from "bun";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 100;

// Fixture: slug must match the server's SLUG_RE (/^[A-Za-z0-9-]+$/).
const SLUG = "sample-project";
const FACT_FILE = "note_sample.md";
const FACT_CONTENT = `---
name: Sample Note
description: A fixture fact used by the sidecar smoke test.
type: reference
---

# Sample Note

This is a smoke-test fixture fact. It must round-trip unchanged.
`;
const MEMORY_INDEX = `# Memory Index

- [Sample Note](${FACT_FILE}) — A fixture fact used by the sidecar smoke test.
`;

function fail(msg: string): never {
  console.error(`\x1b[1;31m✗ smoke FAILED:\x1b[0m ${msg}`);
  process.exit(1);
}
function ok(msg: string) {
  console.log(`\x1b[1;32m✓\x1b[0m ${msg}`);
}

/** Bind :0 to grab a free port, then release it for the child to claim. */
async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: HOST, port: 0, fetch: () => new Response("") });
  const p = s.port;
  s.stop(true);
  return p;
}

/** Resolve once a TCP connection to host:port succeeds. */
function tcpProbe(port: number): Promise<void> {
  return new Promise((resolvep, rejectp) => {
    const sock: Socket = connect({ host: HOST, port });
    const done = (err?: Error) => {
      sock.removeAllListeners();
      sock.destroy();
      err ? rejectp(err) : resolvep();
    };
    sock.once("connect", () => done());
    sock.once("error", (e) => done(e));
  });
}

async function waitForReady(port: number, child: Bun.Subprocess) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      fail(`sidecar exited early (code ${child.exitCode}) before binding ${HOST}:${port}`);
    }
    try {
      await tcpProbe(port);
      return;
    } catch {
      await Bun.sleep(READY_POLL_MS);
    }
  }
  fail(`sidecar did not accept TCP on ${HOST}:${port} within ${READY_TIMEOUT_MS}ms`);
}

async function main() {
  const binary = process.argv[2];
  if (!binary) fail("usage: bun run scripts/smoke-sidecar.ts <path-to-compiled-binary>");
  if (!(await Bun.file(binary).exists())) fail(`binary not found: ${binary}`);

  // ---- temp fixture roots (isolated; cleaned up in finally) ----
  const projectsRoot = await mkdtemp(join(tmpdir(), "cmm-smoke-projects-"));
  const dataDir = await mkdtemp(join(tmpdir(), "cmm-smoke-data-"));
  const memoryDir = join(projectsRoot, SLUG, "memory");
  await mkdir(memoryDir, { recursive: true });
  await writeFile(join(memoryDir, "MEMORY.md"), MEMORY_INDEX);
  await writeFile(join(memoryDir, FACT_FILE), FACT_CONTENT);
  ok(`fixture created at ${projectsRoot}`);

  const port = await freePort();
  const base = `http://${HOST}:${port}`;

  let stderr = "";
  const child = spawn({
    cmd: [binary],
    env: {
      ...process.env,
      CMM_PORT: String(port),
      NODE_ENV: "production",
      CMM_PROJECTS_ROOT: projectsRoot,
      CMM_DATA_DIR: dataDir,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  // Drain stderr so we can surface it on failure.
  (async () => {
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
      stderr += new TextDecoder().decode(chunk);
    }
  })();

  const cleanup = async () => {
    try {
      child.kill();
      await child.exited;
    } catch { /* already gone */ }
    await rm(projectsRoot, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  };

  try {
    await waitForReady(port, child);
    ok(`sidecar ready on ${HOST}:${port}`);

    // ---- 1. GET /api/projects ----
    const projRes = await fetch(`${base}/api/projects`);
    if (!projRes.ok) fail(`GET /api/projects -> ${projRes.status}`);
    const projects = (await projRes.json()) as Array<{ slug: string; factCount: number }>;
    const proj = projects.find((p) => p.slug === SLUG);
    if (!proj) fail(`fixture project "${SLUG}" not in /api/projects (got ${JSON.stringify(projects.map((p) => p.slug))})`);
    if (proj.factCount < 1) fail(`fixture project reports factCount=${proj.factCount}, expected >= 1`);
    ok(`GET /api/projects lists "${SLUG}" (factCount=${proj.factCount})`);

    // ---- 2. GET the fact ----
    const url = `${base}/api/projects/${SLUG}/memories/${encodeURIComponent(FACT_FILE)}`;
    const getRes = await fetch(url);
    if (!getRes.ok) fail(`GET fact -> ${getRes.status}`);
    const doc = (await getRes.json()) as { raw: string; hash: string; mtimeMs: number };
    if (doc.raw !== FACT_CONTENT) fail("GET fact content did not match fixture");
    ok("GET fact returns fixture content verbatim");

    // ---- 3. PUT the SAME content back (no-op save path; never mutates real data) ----
    const putRes = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ raw: doc.raw, baseHash: doc.hash }),
    });
    if (!putRes.ok) fail(`PUT fact -> ${putRes.status}`);
    const put = (await putRes.json()) as { ok: boolean; noop?: boolean };
    if (!put.ok) fail(`PUT fact returned ok=false: ${JSON.stringify(put)}`);
    ok(`PUT same content -> ok:true${put.noop ? " (noop)" : ""}`);

    // ---- 4. SSE preamble ----
    // EventSource silently drops comment lines (":..."), so read the raw stream
    // to assert the ": connected" preamble that index.ts emits on open.
    const sseCtl = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, {
      headers: { Accept: "text/event-stream" },
      signal: sseCtl.signal,
    });
    if (!sseRes.ok || !sseRes.body) fail(`GET /api/events -> ${sseRes.status}`);
    const reader = sseRes.body.getReader();
    const first = await Promise.race([
      reader.read(),
      Bun.sleep(5_000).then(() => "timeout" as const),
    ]);
    sseCtl.abort();
    if (first === "timeout") fail("SSE: no data within 5s");
    const preamble = new TextDecoder().decode((first as ReadableStreamReadResult<Uint8Array>).value);
    if (!preamble.startsWith(": connected")) {
      fail(`SSE preamble mismatch — got ${JSON.stringify(preamble.slice(0, 40))}`);
    }
    ok('SSE /api/events sends ": connected" preamble');

    await cleanup();
    console.log("\x1b[1;32m✓ smoke PASSED\x1b[0m");
    process.exit(0);
  } catch (err) {
    if (stderr.trim()) console.error(`\n--- sidecar stderr ---\n${stderr.trim()}\n----------------------`);
    await cleanup();
    fail(err instanceof Error ? err.message : String(err));
  }
}

main();
```

- [ ] **Step 2: Add the `sidecar:smoke` script to `package.json`**

```json
    "sidecar:build": "bash scripts/build-sidecar.sh",
    "sidecar:smoke": "bun run scripts/smoke-sidecar.ts"
```

- [ ] **Step 3: Run the gate against the FAST-built binary**

Run: `bun run sidecar:smoke src-tauri/binaries/cmm-server-aarch64-apple-darwin`
Expected: five `✓` lines then `✓ smoke PASSED`, exit 0. **This is the M0 gate — a pass means `bun build --compile` fully serves the app (SPA + API + SSE + save).**

- [ ] **Step 4: If the gate FAILS, stop and go to Task M0.3.** Otherwise commit:

```bash
git add scripts/smoke-sidecar.ts package.json
git commit -m "test(desktop): compiled-sidecar smoke test (M0 gate)"
```

## Task M0.3: Fallback (ONLY if M0.2 failed)

If `bun build --compile` cannot serve the HTML-import SPA (the known-but-rare `#16706` failure mode), do **not** fight it. Switch the sidecar from "compiled full-stack server" to the lower-risk **Bun-CLI-opens-browser** shape, which the design retained as the fallback:

- [ ] **Step 1:** Confirm the failure is HTML-import-specific: run the compiled binary directly (`CMM_PORT=4999 ./src-tauri/binaries/cmm-server-aarch64-apple-darwin`) and `curl -s localhost:4999/ | head`. If `/api/*` works but `/` does not return the SPA HTML, it is the HTML-import bug.
- [ ] **Step 2:** Pre-bundle the frontend as static files and have the shell open the user's default browser instead of embedding a window. Record this decision in the spec's "Known landmines" section and re-scope M1 to the Bun-CLI variant (no Tauri window; `bunx` or a compiled CLI that runs the server + `open http://127.0.0.1:<port>`). Then re-plan M1–M4 for that shape.
- [ ] **Step 3:** Reassess with the user before proceeding — the fallback changes the "real desktop app" feel and is a product decision.

> If M0.2 passed, delete this task from the working checklist and continue to M1.

---

# Milestone M1 — Tauri shell MVP

Produces a launchable `Claude Memory Manager.app` (ad-hoc signed) that boots the sidecar and shows the real UI. **Requires M0.1 (the sidecar binaries exist).**

## Task M1.1: Scaffold the Tauri project

**Files:**
- Create: `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json`, `src-tauri/frontend-dist/index.html`, `src-tauri/capabilities/default.json`, `src-tauri/binaries/README.md`
- Create: `src-tauri/icons/` (generated)
- Modify: `package.json` (add `desktop:dev`, `desktop:build`)

**Interfaces:**
- Produces: a Tauri v2 project whose `externalBin: ["binaries/cmm-server"]` matches the M0.1 build outputs, `identifier = se.babyjourney.claude-memory-manager`, `signingIdentity = "-"` (ad-hoc beta), and an empty `windows: []` (the window is created at runtime by `main.rs` in M1.2).
- Consumes: the compiled sidecar binaries from M0.1.

- [ ] **Step 1: Create `src-tauri/Cargo.toml`**

```toml
[package]
name = "claude-memory-manager"
version = "0.1.0"
description = "Claude Memory Manager"
authors = ["Baby Journey"]
edition = "2021"
rust-version = "1.77.2"

# Single binary crate. The whole desktop-shell lifecycle lives in src/main.rs
# (no lib.rs) because this app is macOS-desktop only and has no mobile target.
[[bin]]
name = "claude-memory-manager"
path = "src/main.rs"

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = [] }
tauri-plugin-shell = "2"
tauri-plugin-dialog = "2"
tauri-plugin-single-instance = "2"
# native-tls => uses the macOS Security.framework, so no OpenSSL/vendored deps
# are needed for the signature/HTTPS work the updater performs.
tauri-plugin-updater = { version = "2", default-features = false, features = ["native-tls"] }

[profile.release]
codegen-units = 1
lto = true
opt-level = "s"
panic = "abort"
strip = true
```

- [ ] **Step 2: Create `src-tauri/build.rs`**

```rust
fn main() {
    tauri_build::build()
}
```

- [ ] **Step 3: Create `src-tauri/tauri.conf.json`**

```json
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "Claude Memory Manager",
  "version": "../package.json",
  "identifier": "se.babyjourney.claude-memory-manager",
  "build": {
    "frontendDist": "./frontend-dist"
  },
  "app": {
    "withGlobalTauri": false,
    "windows": [],
    "security": {
      "csp": null
    }
  },
  "bundle": {
    "active": true,
    "targets": ["dmg", "app"],
    "externalBin": ["binaries/cmm-server"],
    "createUpdaterArtifacts": true,
    "macOS": {
      "signingIdentity": "-",
      "minimumSystemVersion": "11.0"
    }
  },
  "plugins": {
    "updater": {
      "pubkey": "REPLACE_WITH_TAURI_MINISIGN_PUBLIC_KEY",
      "endpoints": [
        "https://github.com/OWNER/REPO/releases/latest/download/latest.json"
      ]
    }
  }
}
```

> The `pubkey` and `OWNER/REPO` are real values filled in at M2.1 and M3.1. They stay as literal placeholders until then; the app builds and runs locally with them, only the updater is inert.

- [ ] **Step 4: Create `src-tauri/frontend-dist/index.html`**

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Claude Memory Manager</title>
  </head>
  <body>
    <!--
      Placeholder. Tauri v2 requires build.frontendDist to point at a real
      directory so `generate_context!` can embed something, but this app never
      shows Tauri-bundled assets: the only window is created at runtime pointing
      at the Bun sidecar's http://127.0.0.1:<port>/ . This file is never loaded.
    -->
    <p>Starting Claude Memory Manager…</p>
  </body>
</html>
```

- [ ] **Step 5: Create `src-tauri/capabilities/default.json`**

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "description": "Capabilities for the runtime-created main window. NB: the shell/updater/dialog work is driven from Rust (main.rs), not from the localhost web page, so the localhost page is deliberately granted NO Tauri IPC (no `remote` block). The shell scope below is still required because tauri-plugin-shell validates the sidecar spawn against the ACL even when the spawn originates in Rust.",
  "windows": ["main"],
  "permissions": [
    "core:default",
    {
      "identifier": "shell:allow-execute",
      "allow": [
        {
          "name": "binaries/cmm-server",
          "sidecar": true
        }
      ]
    },
    "updater:default",
    "dialog:allow-message"
  ]
}
```

- [ ] **Step 6: Create `src-tauri/binaries/README.md`**

```markdown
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
```

- [ ] **Step 7: Generate app icons**

Tauri requires an icon set for `tauri build`. Create a 1024×1024 source PNG and generate the set. If you have ImageMagick:

Run:
```bash
magick -size 1024x1024 xc:'#c05b34' -gravity center -pointsize 420 -fill white \
  -annotate 0 'CM' /tmp/cmm-icon.png
bunx @tauri-apps/cli icon /tmp/cmm-icon.png
```
(No ImageMagick? Supply any 1024×1024 PNG as the argument to `tauri icon`.)
Expected: writes `src-tauri/icons/` (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns`, `icon.ico`, etc.). Real branding is a polish item for M4.

- [ ] **Step 8: Add the desktop scripts to `package.json`**

```json
    "sidecar:smoke": "bun run scripts/smoke-sidecar.ts",
    "desktop:dev": "bunx @tauri-apps/cli dev",
    "desktop:build": "bunx @tauri-apps/cli build"
```

- [ ] **Step 9: Verify Tauri sees a valid config**

Run: `bunx @tauri-apps/cli info`
Expected: prints environment + `App › tauri.conf.json` with `identifier se.babyjourney.claude-memory-manager`, no config-parse errors.

- [ ] **Step 10: Commit**

```bash
git add src-tauri package.json
git commit -m "feat(desktop): scaffold Tauri v2 project (ad-hoc beta config)"
```

## Task M1.2: The desktop-shell lifecycle (`main.rs`)

**Files:**
- Create: `src-tauri/src/main.rs`

**Interfaces:**
- Consumes: `tauri-plugin-shell` sidecar API (`app.shell().sidecar("cmm-server").env(..).spawn()` → `(Receiver<CommandEvent>, CommandChild)`); `tauri-plugin-updater` (`app.updater()?.check().await` → `download_and_install`); `tauri-plugin-single-instance`; `tauri-plugin-dialog`.
- Produces: the running app. Constants match the contract: `SIDECAR_NAME="cmm-server"`, `WINDOW_LABEL="main"`, `APP_TITLE="Claude Memory Manager"`, 15 s health timeout, 3 spawn attempts, 3 restarts.

- [ ] **Step 1: Create `src-tauri/src/main.rs`**

```rust
// Claude Memory Manager — macOS desktop shell (Tauri v2).
//
// Lifecycle (see SHARED CONTRACT):
//   1. single-instance guard (registered first) — a 2nd launch focuses the window.
//   2. pick a free TCP port (bind 127.0.0.1:0, read the port, drop the listener).
//   3. spawn the "cmm-server" sidecar via tauri-plugin-shell with CMM_PORT + NODE_ENV.
//   4. capture stdout/stderr to a log file.
//   5. TCP health-poll (every 100ms, up to 15s). On timeout, kill + retry with a
//      fresh port, up to 3 spawn attempts, then a native error dialog + exit.
//   6. on healthy, create the "main" WebviewWindow at http://127.0.0.1:<port>/.
//   7. kill the sidecar on window close and on RunEvent::ExitRequested.
//   8. restart the sidecar on *unexpected* termination (same port), max 3 times.
//   9. app menu with "Check for Updates…"; also check silently on startup.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::Write as _,
    net::{SocketAddr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use tauri::{
    menu::{AboutMetadata, MenuBuilder, SubmenuBuilder},
    webview::WebviewUrl,
    AppHandle, Manager, RunEvent, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tauri_plugin_updater::UpdaterExt;

const SIDECAR_NAME: &str = "cmm-server";
const WINDOW_LABEL: &str = "main";
const APP_TITLE: &str = "Claude Memory Manager";

const HEALTH_TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_INTERVAL: Duration = Duration::from_millis(100);
const MAX_SPAWN_ATTEMPTS: u32 = 3;
const MAX_RESTARTS: u32 = 3;

/// Sidecar lifecycle state, kept in Tauri managed state.
#[derive(Default)]
struct ServerState {
    /// The live sidecar handle. `CommandChild::kill(self)` consumes the value,
    /// so it is stored in an `Option` and `take()`-n out when killing.
    child: Mutex<Option<CommandChild>>,
    /// The port the healthy server is bound to (reused on restart).
    port: Mutex<u16>,
    /// Number of unexpected-termination restarts performed so far.
    restarts: AtomicU32,
    /// Set once the window is up; before this, the boot loop owns retries so the
    /// per-child monitor must NOT also try to restart.
    booted: AtomicBool,
    /// Set when we are intentionally tearing down; suppresses restarts.
    shutting_down: AtomicBool,
}

fn main() {
    tauri::Builder::default()
        // Single-instance MUST be registered first.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(win) = app.get_webview_window(WINDOW_LABEL) {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(ServerState::default())
        .setup(|app| {
            build_menu(app.handle())?;

            // Boot the sidecar off the main thread so we don't block the event
            // loop; the window itself is created back on the main thread.
            let boot_handle = app.handle().clone();
            std::thread::spawn(move || start_and_open(boot_handle));

            // Silent startup update check.
            let update_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                check_for_updates(update_handle, false).await;
            });

            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id().0.as_str() == "check_updates" {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    check_for_updates(handle, true).await;
                });
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                let app = window.app_handle();
                app.state::<ServerState>()
                    .shutting_down
                    .store(true, Ordering::SeqCst);
                kill_server(app);
                // Single-window app: closing the main window quits.
                app.exit(0);
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Claude Memory Manager")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } = event {
                app.state::<ServerState>()
                    .shutting_down
                    .store(true, Ordering::SeqCst);
                kill_server(app);
            }
        });
}

/// macOS application menu: App (with "Check for Updates…"), Edit (needed so the
/// MDX editor gets Cut/Copy/Paste/Undo), and Window.
fn build_menu(app: &AppHandle) -> tauri::Result<()> {
    let app_menu = SubmenuBuilder::new(app, APP_TITLE)
        .about(Some(AboutMetadata::default()))
        .separator()
        .text("check_updates", "Check for Updates…")
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .separator()
        .close_window()
        .build()?;

    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()?;

    app.set_menu(menu)?;
    Ok(())
}

/// Boot loop: try up to MAX_SPAWN_ATTEMPTS times, each with a fresh free port.
/// On success, open the window and mark the app booted. On total failure, show a
/// native dialog and exit.
fn start_and_open(app: AppHandle) {
    for attempt in 1..=MAX_SPAWN_ATTEMPTS {
        let port = match pick_free_port() {
            Ok(p) => p,
            Err(e) => {
                log_line(&app, &format!("[boot] free-port failed: {e}"));
                continue;
            }
        };
        log_line(
            &app,
            &format!("[boot] attempt {attempt}/{MAX_SPAWN_ATTEMPTS}: starting server on port {port}"),
        );

        match spawn_server(&app, port) {
            Ok(child) => {
                {
                    let state = app.state::<ServerState>();
                    *state.port.lock().unwrap() = port;
                    *state.child.lock().unwrap() = Some(child);
                }
                if wait_for_health(port) {
                    log_line(&app, &format!("[boot] server healthy on port {port}"));
                    // Mark booted BEFORE opening so the monitor takes over restarts.
                    app.state::<ServerState>().booted.store(true, Ordering::SeqCst);
                    open_main_window(&app, port);
                    return;
                }
                log_line(&app, "[boot] health timeout; killing and retrying");
                kill_server(&app);
            }
            Err(e) => log_line(&app, &format!("[boot] spawn failed: {e}")),
        }
    }

    log_line(&app, "[boot] giving up after all attempts");
    app.dialog()
        .message(
            "Claude Memory Manager could not start its background server after several attempts.\n\nPlease check the log and try again.",
        )
        .title(APP_TITLE)
        .blocking_show();
    app.exit(1);
}

/// Spawn the sidecar and attach an async task that mirrors its output to the log
/// and reacts to termination.
fn spawn_server(app: &AppHandle, port: u16) -> Result<CommandChild, String> {
    let command = app
        .shell()
        .sidecar(SIDECAR_NAME)
        .map_err(|e| format!("sidecar init: {e}"))?
        .env("CMM_PORT", port.to_string())
        .env("NODE_ENV", "production");

    let (mut rx, child) = command.spawn().map_err(|e| format!("spawn: {e}"))?;

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    log_line(&app, &format!("[out] {}", String::from_utf8_lossy(&bytes).trim_end()));
                }
                CommandEvent::Stderr(bytes) => {
                    log_line(&app, &format!("[err] {}", String::from_utf8_lossy(&bytes).trim_end()));
                }
                CommandEvent::Error(err) => {
                    log_line(&app, &format!("[error] {err}"));
                }
                CommandEvent::Terminated(payload) => {
                    log_line(
                        &app,
                        &format!(
                            "[terminated] code={:?} signal={:?}",
                            payload.code, payload.signal
                        ),
                    );
                    handle_termination(app.clone());
                    break;
                }
                _ => {}
            }
        }
    });

    Ok(child)
}

/// React to sidecar termination. No-op during intentional shutdown or before the
/// window is up (the boot loop owns retries then). Otherwise restart on the same
/// port, up to MAX_RESTARTS, then error out.
fn handle_termination(app: AppHandle) {
    let state = app.state::<ServerState>();
    if state.shutting_down.load(Ordering::SeqCst) || !state.booted.load(Ordering::SeqCst) {
        return;
    }

    let attempt = state.restarts.fetch_add(1, Ordering::SeqCst) + 1;
    if attempt > MAX_RESTARTS {
        app.dialog()
            .message("The Claude Memory Manager background server stopped unexpectedly and could not be restarted.")
            .title(APP_TITLE)
            .blocking_show();
        app.exit(1);
        return;
    }

    let port = *state.port.lock().unwrap();
    log_line(&app, &format!("[restart] attempt {attempt}/{MAX_RESTARTS} on port {port}"));

    match spawn_server(&app, port) {
        Ok(child) => {
            *state.child.lock().unwrap() = Some(child);
            if wait_for_health(port) {
                log_line(&app, "[restart] server healthy again; reloading window");
                if let Some(win) = app.get_webview_window(WINDOW_LABEL) {
                    let _ = win.eval("window.location.reload()");
                }
            } else {
                log_line(&app, "[restart] health check failed; escalating");
                kill_server(&app);
                handle_termination(app.clone());
            }
        }
        Err(e) => {
            log_line(&app, &format!("[restart] spawn failed: {e}; escalating"));
            handle_termination(app.clone());
        }
    }
}

/// Create the main window on the main thread (macOS requires window creation on
/// the main thread) pointing at the external localhost server.
fn open_main_window(app: &AppHandle, port: u16) {
    let app = app.clone();
    let dispatched = app.run_on_main_thread(move || {
        let url = format!("http://127.0.0.1:{port}/");
        match tauri::Url::parse(&url) {
            Ok(parsed) => {
                let built =
                    WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::External(parsed))
                        .title(APP_TITLE)
                        .inner_size(1200.0, 800.0)
                        .min_inner_size(900.0, 600.0)
                        .build();
                if let Err(e) = built {
                    log_line(&app, &format!("[window] build failed: {e}"));
                }
            }
            Err(e) => log_line(&app, &format!("[window] invalid url {url}: {e}")),
        }
    });
    if let Err(e) = dispatched {
        eprintln!("run_on_main_thread failed: {e}");
    }
}

/// Kill the current sidecar child if any. `CommandChild::kill` consumes the
/// value, so we `take()` it out of managed state.
fn kill_server(app: &AppHandle) {
    let state = app.state::<ServerState>();
    let child = state.child.lock().unwrap().take();
    if let Some(child) = child {
        let _ = child.kill();
    }
}

/// Ask the OS for a free port: bind to :0, read the assigned port, drop the
/// listener so the sidecar can bind it.
fn pick_free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// Poll a TCP connect to 127.0.0.1:<port> every 100ms until it succeeds or the
/// 15s timeout elapses.
fn wait_for_health(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let deadline = Instant::now() + HEALTH_TIMEOUT;
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, HEALTH_INTERVAL).is_ok() {
            return true;
        }
        std::thread::sleep(HEALTH_INTERVAL);
    }
    false
}

/// Append a line to the app log (best-effort).
fn log_line(app: &AppHandle, line: &str) {
    if let Ok(dir) = app.path().app_log_dir() {
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("cmm-server.log"))
        {
            let _ = writeln!(f, "{line}");
        }
    }
}

/// Check GitHub for an update. `notify_when_current` controls whether the
/// "you're up to date" / error dialogs are shown (true for the menu action,
/// false for the silent startup check).
async fn check_for_updates(app: AppHandle, notify_when_current: bool) {
    let updater = match app.updater() {
        Ok(u) => u,
        Err(e) => {
            if notify_when_current {
                app.dialog()
                    .message(format!("Could not initialize the updater: {e}"))
                    .title("Check for Updates")
                    .blocking_show();
            }
            return;
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let version = update.version.clone();
            match update.download_and_install(|_chunk, _total| {}, || {}).await {
                Ok(()) => {
                    app.dialog()
                        .message(format!(
                            "Version {version} was installed. The app will now restart."
                        ))
                        .title("Update Installed")
                        .blocking_show();
                    app.restart();
                }
                Err(e) => {
                    app.dialog()
                        .message(format!("Failed to install the update: {e}"))
                        .title("Update Failed")
                        .blocking_show();
                }
            }
        }
        Ok(None) => {
            if notify_when_current {
                app.dialog()
                    .message("You're running the latest version.")
                    .title("Check for Updates")
                    .blocking_show();
            }
        }
        Err(e) => {
            if notify_when_current {
                app.dialog()
                    .message(format!("Could not check for updates: {e}"))
                    .title("Check for Updates")
                    .blocking_show();
            }
        }
    }
}
```

- [ ] **Step 2: Ensure the host-arch sidecar exists (dev dependency)**

Run: `FAST=1 bun run sidecar:build`
Expected: `src-tauri/binaries/cmm-server-aarch64-apple-darwin` present (Tauri's `sidecar()` resolves the host triple in `tauri dev`).

- [ ] **Step 3: Compile-check the Rust shell**

Run: `cd src-tauri && cargo build 2>&1 | tail -20 ; cd ..`
Expected: `Finished` with no errors. (First build fetches crates; may take a few minutes.)

- [ ] **Step 4: Launch and verify end-to-end (the M1 verification — WKWebView SSE spike)**

Run: `bun run desktop:dev`
Expected observations:
1. A native window titled **Claude Memory Manager** opens showing the real three-pane memory UI (the project rail, list, editor) — identical to `bun start` in a browser.
2. The MDXEditor renders and is editable in WKWebView (open a memory, type — Cut/Copy/Paste/Undo work via the Edit menu).
3. **Live-sync works:** in a separate terminal, `touch` a `.md` under a real `~/.claude/projects/<slug>/memory/` (or edit one); the app's list/badges update within ~1 s. This confirms SSE streams through WKWebView (the M1 spike).
4. `~/Library/Logs/se.babyjourney.claude-memory-manager/cmm-server.log` shows `[boot] server healthy on port <port>`.
5. Quit the app; confirm no orphaned `cmm-server` process: `pgrep -fl cmm-server` prints nothing.

- [ ] **Step 5: Verify the ad-hoc `.app` bundles and launches**

Run: `bun run sidecar:build && bun run desktop:build`
Expected: produces `src-tauri/target/release/bundle/macos/Claude Memory Manager.app` and a `.dmg` under `bundle/dmg/`. Launch the `.app` by double-click; the window opens as in Step 4.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/main.rs
git commit -m "feat(desktop): Tauri shell — sidecar lifecycle, window, menu, updater hook"
```

---

# Milestone M2 — Auto-update

Wire up the ed25519 updater and prove an end-to-end self-update locally.

## Task M2.1: Generate the updater key and configure it

**Files:**
- Modify: `src-tauri/tauri.conf.json` (real `pubkey`)
- Create (local, DO NOT COMMIT): the private key file

**Interfaces:**
- Produces: `plugins.updater.pubkey` set to the real minisign public key; the matching private key + password held as GitHub secrets (used in M3). The pubkey in the shipped app and the private key in CI **must be the matched pair** or every update signature is rejected.

- [ ] **Step 1: Generate the keypair**

Run: `bunx @tauri-apps/cli signer generate -w ~/.cmm-updater.key`
Expected: prints a **public key** (a base64 blob) and writes the password-protected private key to `~/.cmm-updater.key`. Choose and record a password.

- [ ] **Step 2: Paste the public key into `tauri.conf.json`**

Replace `REPLACE_WITH_TAURI_MINISIGN_PUBLIC_KEY` with the printed public key (keep it one line, quoted).

- [ ] **Step 3: Record the secrets for CI (do not commit them)**

Store for M3 as GitHub Actions repository secrets:
- `TAURI_SIGNING_PRIVATE_KEY` = the **contents** of `~/.cmm-updater.key` (`cat ~/.cmm-updater.key`).
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` = the password from Step 1.

- [ ] **Step 4: Verify signing works locally**

Run:
```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.cmm-updater.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="<password>"
bun run sidecar:build && bun run desktop:build
```
Expected: under `src-tauri/target/release/bundle/macos/` there is now a `Claude Memory Manager.app.tar.gz` **and** a matching `Claude Memory Manager.app.tar.gz.sig` (the ed25519 signature). The `.sig` is proof the updater artifact is signed.

- [ ] **Step 5: Commit (config only — never the key)**

```bash
git add src-tauri/tauri.conf.json
git commit -m "feat(desktop): set updater public key (ed25519)"
```

## Task M2.2: Local end-to-end update test (0.1.0 → 0.1.1)

**Files:** none (a local verification using a static file server)

**Interfaces:**
- Consumes: two builds (0.1.0 and 0.1.1) and a locally-hosted `latest.json` pointing at the 0.1.1 `.app.tar.gz`.

> **Draft-release caveat (carry into the M3 runbook):** the production endpoint uses `/releases/latest/download/…`, which **never resolves to a draft release**. For this local test we bypass GitHub entirely with a static file server and a temporary endpoint override.

- [ ] **Step 1: Build 0.1.0 and install it**

With the signing env vars from M2.1 exported: `bun run sidecar:build && bun run desktop:build`. Copy `Claude Memory Manager.app` to `/Applications/`. Launch it once.

- [ ] **Step 2: Bump to 0.1.1 and rebuild**

Set `"version": "0.1.1"` in root `package.json`, then `bun run sidecar:build && bun run desktop:build`. Keep the new `.app.tar.gz` + `.sig`.

- [ ] **Step 3: Host a local update feed**

Create `latest.json` (fill in the real `signature` from the `.sig` file and a `file://` or `http://localhost` URL to the 0.1.1 tarball):
```json
{
  "version": "0.1.1",
  "notes": "Local update test",
  "pub_date": "2026-07-16T00:00:00Z",
  "platforms": {
    "darwin-aarch64": { "signature": "<contents of .app.tar.gz.sig>", "url": "http://localhost:8000/Claude%20Memory%20Manager.app.tar.gz" },
    "darwin-x86_64":  { "signature": "<contents of .app.tar.gz.sig>", "url": "http://localhost:8000/Claude%20Memory%20Manager.app.tar.gz" }
  }
}
```
Serve the directory: `cd <dir with tarball + latest.json> && bunx serve -l 8000` (or any static server). Temporarily point `tauri.conf.json` `plugins.updater.endpoints` at `http://localhost:8000/latest.json` and rebuild 0.1.0 so it checks the local feed.

- [ ] **Step 4: Trigger the update**

Launch the installed 0.1.0 app → menu **Claude Memory Manager ▸ Check for Updates…**.
Expected: a dialog reports it downloaded and installed 0.1.1, then the app restarts on 0.1.1 (verify via the About box / version). This proves the updater works while the app is Apple-unsigned.

- [ ] **Step 5: Observe the post-update Gatekeeper behavior**

Note whether relaunch after the in-place update shows any Gatekeeper prompt. Record the result in the spec's "Known landmines" section — this is the ad-hoc-beta caveat that Developer ID signing (M4) resolves.

- [ ] **Step 6: Revert local-test changes**

Restore `package.json` `"version"` to the release version and `tauri.conf.json` `endpoints` to the production `OWNER/REPO` URL. Do not commit the local endpoint override.

---

# Milestone M3 — CI release pipeline

Automate the Universal 2 build + ed25519 signing + draft GitHub Release.

## Task M3.1: Release workflow

**Files:**
- Create: `.github/workflows/release.yml`
- Modify: `src-tauri/tauri.conf.json` (set the real `OWNER/REPO`)

**Interfaces:**
- Consumes: repo secrets `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (from M2.1).
- Produces: on a `v*` tag push, a **draft** GitHub Release with the DMG, the `.app.tar.gz` + `.sig`, and `latest.json`.

> **Fixes applied vs. the drafted artifact:** the smoke step calls the real script/arg (`bun run sidecar:smoke src-tauri/binaries/cmm-server-universal-apple-darwin`), not the nonexistent `smoke-test-sidecar.sh`.

- [ ] **Step 1: Set the real repo in the updater endpoint**

In `src-tauri/tauri.conf.json`, replace `OWNER/REPO` in the endpoint URL with the actual GitHub `owner/repo`. The repo (or at least its Releases) must be **public** for `/releases/latest/download/latest.json` to resolve.

- [ ] **Step 2: Create `.github/workflows/release.yml`**

```yaml
# Release pipeline for Claude Memory Manager (macOS-only, Tauri v2).
#
# Builds a Universal 2 (arm64 + Intel) macOS app around the compiled-Bun
# "cmm-server" sidecar, ed25519-signs the auto-updater artifacts, and publishes
# a DRAFT GitHub Release carrying the DMG (manual download) and the .app tarball
# + latest.json (Tauri updater feed).
#
# Beta stage: the app is Apple-UNSIGNED but ad-hoc signed
# (tauri.conf.json bundle.macOS.signingIdentity = "-", and the sidecar is
# `codesign -s -`'d inside scripts/build-sidecar.sh). Developer ID signing +
# notarization slot in later at M4 with NO restructuring — see the commented
# `env:` block on the tauri-action step below.

name: release

on:
  push:
    tags:
      - "v*" # e.g. v0.1.0 — app version is read from package.json "version"
  workflow_dispatch:
    inputs:
      tag:
        description: "Tag to release (e.g. v0.1.0). Defaults to the current ref."
        required: false
        default: ""

# tauri-action creates/edits a GitHub Release, so the job needs write access to
# repo contents (releases). The default GITHUB_TOKEN is sufficient.
permissions:
  contents: write

# Never let two releases for the same ref race each other.
concurrency:
  group: release-${{ github.event.inputs.tag || github.ref_name }}
  cancel-in-progress: false

jobs:
  macos-universal:
    name: Build & release (macOS Universal 2)
    # macos-14 is the Apple Silicon (M1) runner. Building here keeps the native
    # arm64 half native; the x86_64 half is cross-compiled (Bun via
    # --target=bun-darwin-x64 in build-sidecar.sh, Rust via the x86_64 target
    # installed below), then merged with `lipo` into Universal 2.
    runs-on: macos-14

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      # Universal 2 REQUIRES both Rust targets: cargo builds the Tauri shell for
      # each arch and `tauri build --target universal-apple-darwin` lipos them.
      - name: Install Rust (stable) with both Apple targets
        uses: dtolnay/rust-toolchain@stable
        with:
          targets: aarch64-apple-darwin,x86_64-apple-darwin

      # Cache Rust build artifacts for the Tauri shell (src-tauri/).
      - name: Cache cargo
        uses: swatinem/rust-cache@v2
        with:
          workspaces: src-tauri

      # Pinned Bun for the compile toolchain. MUST be >= 1.2.17 and MUST NOT be
      # 1.3.12 (Mach-O signature-truncation regression that corrupts the ad-hoc
      # signed sidecar). 1.2.19 is the pinned known-good build toolchain.
      - name: Install Bun (pinned build toolchain)
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.2.19

      - name: Install dependencies
        run: bun install --frozen-lockfile

      # Compiles src/server/index.ts twice (bun-darwin-arm64 + bun-darwin-x64),
      # ad-hoc codesigns each (`codesign -s - --force`), and lipos them into the
      # Universal 2 sidecar. Produces, under src-tauri/binaries/:
      #   cmm-server-aarch64-apple-darwin
      #   cmm-server-x86_64-apple-darwin
      #   cmm-server-universal-apple-darwin   <- consumed by the Universal 2 build
      - name: Build Universal 2 sidecar
        run: bash scripts/build-sidecar.sh

      # Spawns the compiled sidecar (CMM_PORT=<free port>, NODE_ENV=production),
      # waits for the loopback TCP port, exercises the API + SSE, and exits
      # non-zero on failure. Gates the release on a working compiled binary
      # BEFORE the expensive `tauri build`.
      - name: Smoke-test the sidecar
        run: bun run sidecar:smoke src-tauri/binaries/cmm-server-universal-apple-darwin

      - name: Build, sign & publish (tauri-action)
        uses: tauri-apps/tauri-action@v1
        env:
          # Lets tauri-action create/upload the GitHub Release.
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

          # ---- ed25519 auto-updater signing (REQUIRED at beta stage) ----
          # These two secrets are what makes the updater work from day one,
          # independent of Apple signing. Without them tauri-action cannot
          # produce the `.sig` for the .app tarball and latest.json is useless.
          # The matching PUBLIC key lives in tauri.conf.json
          # (plugins.updater.pubkey); generate the pair with `tauri signer generate`.
          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}

          # ============================================================
          # TODO-at-M4: Apple Developer ID signing + notarization.
          # Uncomment this block (and set the matching repo secrets) to flip
          # from ad-hoc to Developer ID. NO other change to this workflow is
          # needed — tauri-action reads these straight from the environment,
          # and tauri.conf.json bundle.macOS.signingIdentity flips from "-" to
          # the Developer ID identity at the same time.
          #
          #   # -- code signing --
          #   APPLE_CERTIFICATE: ${{ secrets.APPLE_CERTIFICATE }}                     # base64 of the Developer ID .p12
          #   APPLE_CERTIFICATE_PASSWORD: ${{ secrets.APPLE_CERTIFICATE_PASSWORD }}   # .p12 export password
          #   APPLE_SIGNING_IDENTITY: ${{ secrets.APPLE_SIGNING_IDENTITY }}           # e.g. "Developer ID Application: … (TEAMID)"
          #   KEYCHAIN_PASSWORD: ${{ secrets.KEYCHAIN_PASSWORD }}                     # transient CI keychain password
          #   # -- notarization (Apple ID method) --
          #   APPLE_ID: ${{ secrets.APPLE_ID }}                                       # Apple account email
          #   APPLE_PASSWORD: ${{ secrets.APPLE_PASSWORD }}                           # app-specific password
          #   APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}                             # 10-char Team ID
          # ============================================================
        with:
          # tagName drives which release is created/updated. On a tag push
          # github.ref_name is the tag (e.g. v0.1.0); workflow_dispatch can pass
          # an explicit tag input.
          tagName: ${{ github.event.inputs.tag || github.ref_name }}
          releaseName: "Claude Memory Manager ${{ github.event.inputs.tag || github.ref_name }}"
          releaseBody: "See the assets below. macOS Universal 2 build."
          # Draft so a human reviews before it becomes the updater's "latest".
          releaseDraft: true
          prerelease: false
          # Universal 2: one binary for arm64 + Intel. Requires both Rust targets
          # (installed above) and the universal sidecar (built above).
          args: --target universal-apple-darwin
          # Auto-generate + upload latest.json (the Tauri updater feed). Default
          # is already true; set explicitly for intent. tauri-action derives the
          # per-arch entries and embeds the ed25519 signatures of the .app.tar.gz
          # updater artifact it produces.
          uploadUpdaterJson: true
```

- [ ] **Step 3: Add the two repo secrets** (GitHub → Settings → Secrets and variables → Actions): `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (values from M2.1).

- [ ] **Step 4: Commit and trigger**

```bash
git add .github/workflows/release.yml src-tauri/tauri.conf.json
git commit -m "ci(desktop): Universal 2 build + ed25519 sign + draft release"
git tag v0.1.0-beta.1 && git push origin main --tags
```
Expected: the `release` workflow runs green through all steps (checkout → Rust → Bun 1.2.19 → install → **build-sidecar** → **smoke PASSED** → tauri-action) and a **draft** Release `v0.1.0-beta.1` appears with: the `.dmg`, `Claude Memory Manager.app.tar.gz`, its `.sig`, and `latest.json`.

## Task M3.2: First public beta + README

**Files:**
- Modify: `README.md`

**Interfaces:** produces the published beta users install from.

- [ ] **Step 1: Add a "Desktop app (macOS)" section to `README.md`**

Include: download the DMG from Releases; drag to Applications; **beta first-run** (unsigned) — `xattr -cr "/Applications/Claude Memory Manager.app"` then open (explain this is because the beta isn't yet Apple-notarized, removed at M4); auto-update happens in-app.

- [ ] **Step 2: Publish the draft release** and verify on a clean machine (or a fresh macOS user account / VM): download DMG → `xattr -cr` → launch → the memory UI loads → **Check for Updates…** finds nothing (already latest). Confirm the published (non-draft) release makes `/releases/latest/download/latest.json` resolve.

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs(desktop): install + beta first-run instructions"
```

---

# Milestone M4 — Signing drop-in (before wide launch)

Flip from ad-hoc to Developer ID + notarization. **No restructuring** — additive config + secrets. Requires an Apple Developer Program membership and a Developer ID Application certificate.

## Task M4.1: Entitlements + config + CI env

**Files:**
- Create: `src-tauri/entitlements.plist`
- Modify: `src-tauri/tauri.conf.json` (hand-merge Developer ID keys into the existing `bundle.macOS`)
- Modify: `.github/workflows/release.yml` (uncomment the existing `APPLE_*` block)

**Interfaces:** produces a hardened-runtime, notarizable config. The Bun sidecar embeds JavaScriptCore, so `com.apple.security.cs.allow-jit` is mandatory.

- [ ] **Step 1: Create `src-tauri/entitlements.plist`**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <!-- ================================================================= -->
  <!-- Hardened-runtime entitlements for Claude Memory Manager           -->
  <!-- (se.babyjourney.claude-memory-manager)                            -->
  <!--                                                                   -->
  <!-- These apply to the cmm-server sidecar, a `bun build --compile`    -->
  <!-- binary that embeds JavaScriptCore. Under the hardened runtime     -->
  <!-- (codesign --options runtime, required for notarization) a JSC     -->
  <!-- process is SIGKILL'd on launch unless the JIT is explicitly       -->
  <!-- permitted. The same file is passed to Tauri via                   -->
  <!-- bundle.macOS.entitlements so the .app shell is signed with it too.-->
  <!-- ================================================================= -->

  <!-- REQUIRED (always).                                                -->
  <!-- On Apple Silicon (arm64) JavaScriptCore allocates its JIT region  -->
  <!-- with the MAP_JIT flag. The hardened runtime only allows a MAP_JIT -->
  <!-- RWX mapping when this entitlement is present. Without it the      -->
  <!-- cmm-server sidecar dies immediately (Bun exits, the TCP readiness -->
  <!-- poll times out, the shell retries 3x and then shows the error     -->
  <!-- dialog). This is the one entitlement the Bun sidecar cannot ship  -->
  <!-- without.                                                          -->
  <key>com.apple.security.cs.allow-jit</key>
  <true/>

  <!-- NEEDED FOR INTEL (x86_64) SLICES ONLY.                            -->
  <!-- On x86_64, JavaScriptCore's baseline / DFG tiers write into RWX   -->
  <!-- executable memory *without* the MAP_JIT flag, a path that         -->
  <!-- allow-jit alone does NOT cover. Keep this whenever the sidecar    -->
  <!-- you ship includes an x86_64 slice: i.e. the x86_64 build          -->
  <!-- (cmm-server-x86_64-apple-darwin) or the fat Universal 2 binary    -->
  <!-- (cmm-server-universal-apple-darwin). It is inert on a pure-arm64  -->
  <!-- build, so it is safe to leave enabled; drop it only if you        -->
  <!-- commit to shipping Apple Silicon exclusively.                     -->
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>

  <!-- NEEDED ONLY IF the sidecar dlopen()s code NOT signed by our own   -->
  <!-- Team ID: a native .node addon, a Homebrew dylib, an unsigned      -->
  <!-- plugin, etc. CMM's server is pure JS in a single self-contained   -->
  <!-- Bun executable (chokidar v5 is pure-JS, NO fsevents native addon),-->
  <!-- so it does NOT need this today. Uncomment ONLY when a future      -->
  <!-- native dependency forces it.                                      -->
  <!--
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
  -->
</dict>
</plist>
```

- [ ] **Step 2: Hand-merge Developer ID keys into `src-tauri/tauri.conf.json`**

> The M4 config is a **hand-merge**, not a patch — `bundle.macOS` already exists from M1.1. Change `signingIdentity` and add the four keys:

```json
    "macOS": {
      "signingIdentity": "Developer ID Application: YOUR NAME (TEAMID)",
      "hardenedRuntime": true,
      "entitlements": "entitlements.plist",
      "providerShortName": "TEAMID",
      "minimumSystemVersion": "11.0"
    }
```

- [ ] **Step 3: Uncomment the `APPLE_*` env block** already present in `.github/workflows/release.yml` (do **not** add a second block) and add the matching repo secrets (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `KEYCHAIN_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`).

- [ ] **Step 4: Commit**

```bash
git add src-tauri/entitlements.plist src-tauri/tauri.conf.json .github/workflows/release.yml
git commit -m "feat(desktop): Developer ID signing + notarization config (M4)"
```

## Task M4.2: Signed + notarized smoke build (flush out Tauri #11992)

**Files:**
- Create: `scripts/sign-and-notarize.md` (the runbook)

**Interfaces:** validates the signed path and the sidecar's inside-out signing before wide launch.

- [ ] **Step 1: Create `scripts/sign-and-notarize.md`** with the inside-out signing + notarization runbook.

```markdown
# macOS signing + notarization — Claude Memory Manager (M4)

Developer ID signing and Apple notarization for **Claude Memory Manager**
(`se.babyjourney.claude-memory-manager`). Drop-in on top of the ad-hoc beta.

The one rule that matters on macOS: **sign inside-out**. The embedded
`cmm-server` Bun sidecar must carry a valid signature *before* the `.app` that
contains it is sealed, and the outermost container is signed last.

macOS only. Requires Xcode CLT (`codesign`, `xcrun notarytool`, `xcrun stapler`,
`ditto`, `lipo`) and a **Developer ID Application** certificate in the keychain.

## 0. One-time: store a notarytool keychain profile
    xcrun notarytool store-credentials "cmm-notary" \
      --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_PASSWORD"
    SIGN_ID="Developer ID Application: YOUR NAME (TEAMID)"
    ENTITLEMENTS="src-tauri/entitlements.plist"
    KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

## 1. Build the sidecar (Bun 1.2.19; NEVER 1.3.12) — see scripts/build-sidecar.sh

## 2. Sign the sidecar FIRST (innermost), hardened runtime + entitlements
    for bin in src-tauri/binaries/cmm-server-aarch64-apple-darwin \
               src-tauri/binaries/cmm-server-x86_64-apple-darwin ; do
      codesign --force --timestamp --options runtime \
        --entitlements "$ENTITLEMENTS" --keychain "$KEYCHAIN" --sign "$SIGN_ID" "$bin"
    done
    codesign --verify --strict --verbose=2 src-tauri/binaries/cmm-server-aarch64-apple-darwin
    codesign --display --entitlements :- src-tauri/binaries/cmm-server-aarch64-apple-darwin  # expect allow-jit=true
Do NOT use `--deep`.

## 3. Bundle with Tauri (Tauri signs the .app around the signed sidecar)
    bun run sidecar:build && bun run desktop:build
If the APPLE_* env vars are set, Tauri also notarizes + staples automatically.

## 4. WORKAROUND for tauri#11992 (still OPEN) — re-sign inside-out post-bundle
Issue #11992: Tauri's outer-bundle signing can leave the nested `cmm-server`
signature invalid, so notarization rejects the app. If step 3's auto path fails
notarization, unset the APPLE_* vars for `tauri build`, then re-seal by hand:
    APP="src-tauri/target/release/bundle/macos/Claude Memory Manager.app"
    codesign --force --timestamp --options runtime --entitlements "$ENTITLEMENTS" \
      --keychain "$KEYCHAIN" --sign "$SIGN_ID" "$APP/Contents/MacOS/cmm-server"
    codesign --force --timestamp --options runtime --entitlements "$ENTITLEMENTS" \
      --keychain "$KEYCHAIN" --sign "$SIGN_ID" "$APP"
    codesign --verify --deep --strict --verbose=2 "$APP"

## 5. Notarize (--wait) + staple
    APP="src-tauri/target/release/bundle/macos/Claude Memory Manager.app"
    DMG="src-tauri/target/release/bundle/dmg/Claude Memory Manager_0.1.0_universal.dmg"
    ditto -c -k --keepParent "$APP" /tmp/cmm-app.zip
    xcrun notarytool submit /tmp/cmm-app.zip --keychain-profile "cmm-notary" --wait
    xcrun stapler staple "$APP" && xcrun stapler validate "$APP"
    # build the dmg AFTER stapling the app, then:
    xcrun notarytool submit "$DMG" --keychain-profile "cmm-notary" --wait
    xcrun stapler staple "$DMG" && xcrun stapler validate "$DMG"
The updater artifact is the tar of the STAPLED .app (tauri-action tars + ed25519-signs it).

## 6. Final Gatekeeper check (simulate a fresh download)
    xattr -w com.apple.quarantine "0081;00000000;Safari;" "$DMG"
    spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG"
    # Expect: "accepted" + "source=Notarized Developer ID"
```

- [ ] **Step 2: Run one signed+notarized build** (locally or via the M4-enabled CI) and verify the sidecar entitlements and notarization.

Run (after a signed build): `spctl --assess --type open --context context:primary-signature --verbose=4 "src-tauri/target/release/bundle/dmg/"*.dmg`
Expected: `accepted` and `source=Notarized Developer ID`. If notarization was rejected with `nested code is modified or invalid`, apply the §4 #11992 workaround.

- [ ] **Step 3: Verify the JIT entitlement took** (the sidecar must run under hardened runtime):

Run: `codesign --display --entitlements :- "src-tauri/target/release/bundle/macos/Claude Memory Manager.app/Contents/MacOS/cmm-server"`
Expected: shows `com.apple.security.cs.allow-jit = true`. Launch the notarized `.app`; the window must load (if the sidecar were SIGKILL'd by the hardened runtime, the boot loop would show the error dialog).

- [ ] **Step 4: Commit**

```bash
git add scripts/sign-and-notarize.md
git commit -m "docs(desktop): Developer ID signing + notarization runbook (M4)"
```

## Task M4.3: Flip to signed distribution

- [ ] **Step 1:** Remove the `xattr -cr` beta instructions from `README.md` (signed+notarized apps don't need them).
- [ ] **Step 2:** Tag a signed release (`v0.1.0`) via CI with the `APPLE_*` secrets set; verify a clean-machine download opens with at most the standard "downloaded from the internet" prompt — no "unidentified developer" block — and that auto-update from a prior version no longer shows a Gatekeeper re-prompt.
- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs(desktop): drop beta xattr step now that builds are notarized"
```

---

## Self-Review (completed while writing)

**Spec coverage** — every spec section maps to a task:
- Architecture / sidecar lifecycle / security → M1.1 (config), M1.2 (`main.rs`); loopback-origin load keeps `security.ts` intact (verified: window loads `http://127.0.0.1:<port>/`).
- Compiled sidecar + M0 gate → M0.1/M0.2, fallback M0.3.
- Signing (ad-hoc beta → Developer ID) → M1.1 (`signingIdentity "-"`), M4.1–M4.3; entitlements `allow-jit`.
- Auto-update (ed25519, GitHub Releases) → M2.1/M2.2, M3.1.
- Distribution / CI / Universal 2 → M0.1 (lipo), M3.1.
- Testing → M0.2 smoke (in CI at M3.1), M1.2 launch/SSE verification.
- Known landmines → Bun pin (M0.1 constants), Tauri #11992 (M4.2 §4), WKWebView SSE (M1.2 Step 4), post-update Gatekeeper (M2.2 Step 5).

**Placeholder scan** — the only literal placeholders are genuine per-deployment config values, each with an explicit "set at Mx" step: updater `pubkey` (set M2.1), `OWNER/REPO` (set M3.1), Developer ID identity + Apple secrets (set M4.1). No `TODO`/`TBD` in code steps.

**Type/name consistency** — verified against the shared contract and cross-artifact by the reconcile critic: `cmm-server`, `se.babyjourney.claude-memory-manager`, `CMM_PORT`/`NODE_ENV=production`, target triples, secret names, window params, 3/3 retry counts, and the `bun install → build-sidecar → smoke → tauri build → publish` order all match across `main.rs`, `tauri.conf.json`, `capabilities`, `build-sidecar.sh`, `smoke-sidecar.ts`, and `release.yml`. The CI smoke-step bug the critic found is fixed here (M3.1 uses `bun run sidecar:smoke src-tauri/binaries/cmm-server-universal-apple-darwin`).

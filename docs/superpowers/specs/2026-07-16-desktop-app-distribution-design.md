# Claude Memory Manager — Desktop App & Distribution — Design

**Date:** 2026-07-16 · **Status:** Approved (framework, signing timeline, and phasing chosen by user)

## Purpose

Turn the existing local **web app** (a Bun server serving a React SPA at
`http://127.0.0.1:4747`) into a **distributable macOS desktop app** that anyone can
download, install, and keep up to date via auto-update — without rewriting the
server or weakening its data-safety guarantees.

## Current state (what we are packaging)

- **Backend:** a single Bun process — `Bun.serve({ routes, fetch })` bound to
  `127.0.0.1`, port from `CMM_PORT` (default 4747). Uses `Bun.file`/`Bun.write`
  (atomic tmp+rename), `Bun.CryptoHasher` (sha256 optimistic-concurrency),
  `chokidar` v5 (filesystem watch), and SSE (`ReadableStream`) for live push.
- **Frontend:** React 19 SPA using MDXEditor v4 (heavy, Lexical-based WYSIWYG),
  bundled via Bun's HTML-import feature — `import index from "../../index.html"`.
- **Data:** reads/writes markdown under `~/.claude/projects/<slug>/memory/` and
  `.../wiki/`, plus app-owned history under `~/.claude-memory-manager/`.
- **Security:** `src/server/security.ts` enforces loopback `Host` + same-origin
  `Origin` (DNS-rebinding / CSRF defense). The server already branches on
  `NODE_ENV` and reads `CMM_PORT`, `CMM_PROJECTS_ROOT`, `CMM_DATA_DIR` from env.

The server is **deeply coupled to Bun** (`Bun.serve`, `Bun.file`, `Bun.write`,
`Bun.CryptoHasher`, HTML-import bundling). Porting to Node would mean rewriting the
data-safety-critical I/O that the round-trip test harness guards. **Decision: keep
Bun; ship it inside the desktop shell as a compiled sidecar.**

## Goals & constraints (user-approved)

1. **Platform:** macOS only at launch. (Architecture ports to Windows/Linux later.)
2. **Signing:** ad-hoc-signed beta first (Apple-unsigned), then add Developer ID +
   notarization **before any wide/public launch** — the update pipeline is
   designed to be identical either way.
3. **Auto-update:** working from day one, even while Apple-unsigned.
4. **Server:** unchanged — no code changes to `src/server/*` for v1.
5. **Distribution:** downloadable installer + auto-update; no App Store.

## Decision: Tauri v2 + compiled-Bun sidecar

The choice was forced by the intersection of constraints (2) + (3):

- **Electron is eliminated for this goal.** On macOS, electron-updater's
  Squirrel.Mac **hard-requires an Apple Developer ID signature on the update
  bundle** before it will apply an update — enforced by macOS Security APIs, not a
  config flag. "Unsigned **and** auto-updating" is impossible on Electron; it would
  have to stub auto-update until signing lands.
- **Tauri's updater uses its own ed25519/minisign signature scheme, independent of
  Apple signing** (confirmed by a Tauri maintainer, discussion #7703). It can
  auto-update an Apple-unsigned app. This is the decisive fact.
- Secondary wins: smallest download (system WKWebView, ~80–120 MB total vs
  Electron's ~250–350 MB), and the server needs zero changes.

### Approaches considered

| | **Tauri v2 + Bun sidecar** ✅ | Electron + Bun sidecar | Bun `--compile` CLI → browser |
|---|---|---|---|
| Unsigned + auto-update day 1 | **Yes** (own ed25519 updater) | **No** (Squirrel needs Apple signing) | Yes, but updater hand-rolled |
| Download size | ~80–120 MB | ~250–350 MB | ~70–110 MB |
| Editor render fidelity | WKWebView (verify in M1) | Chromium (identical to today) | Real browser (best) |
| "Real desktop app" feel | Yes | Yes | **No** (browser tab) |
| Server changes | Zero | Zero | Zero |
| Risk | medium | high (fails the goal) | low (weak fit) |

The **Bun-CLI-opens-browser** variant is retained as the low-risk fallback and as
the vehicle for the M0 compile spikes.

## Architecture

```
┌─────────────────────────────────────────────┐
│  Tauri v2 shell (Rust, src-tauri/)            │
│  • picks a free ephemeral port                │
│  • spawns the Bun sidecar                     │
│  • health-polls, then opens the window at     │
│    http://127.0.0.1:<port>/  (WKWebView)      │
│  • kill-on-quit / restart-on-crash            │
│  • native menu + auto-updater (ed25519)       │
└───────────────┬───────────────────────────────┘
                │ spawns, env: CMM_PORT, NODE_ENV=production
                ▼
┌─────────────────────────────────────────────┐
│  Bun server sidecar  (bun build --compile)    │
│  = existing src/server/* UNCHANGED            │
│  serves SPA + /api/* + SSE on 127.0.0.1       │
│  reads/writes ~/.claude/projects/*/…          │
└─────────────────────────────────────────────┘
```

The window loads the UI **directly from the localhost server** (not Tauri's
`tauri://` asset protocol). The page origin is therefore `http://127.0.0.1:<port>`,
so `Host`/`Origin` match what `security.ts` already enforces — SSE, atomic saves,
and the rebinding/CSRF guards work unchanged. The window is created **at runtime
after the health check** (via `WebviewWindowBuilder` with `WebviewUrl::External`),
because the port is dynamic.

## Components & boundaries

| Unit | Responsibility | Depends on |
|---|---|---|
| **Bun server** (`src/server/*`, unchanged) | HTTP+SSE file API on loopback | filesystem, embedded Bun runtime |
| **Sidecar binary** (`bun build --compile`, per-arch) | Self-contained server executable (~70–110 MB) | Bun ≥1.2.17 toolchain |
| **Tauri shell** (`src-tauri/`, new Rust) | port selection, sidecar lifecycle, window, menu, updater, single-instance | `plugin-shell`, `plugin-updater`, `plugin-single-instance` |
| **CI release pipeline** (GitHub Actions) | build sidecar per arch → ad-hoc sign → `tauri build` → ed25519-sign → publish DMG + `latest.json` | macOS runners, `tauri-action` |

## Sidecar lifecycle

- **Port:** never trust fixed `4747`. Shell acquires a free ephemeral port, passes
  `CMM_PORT=<port>` + `NODE_ENV=production` (both already honored by
  `src/server/index.ts`), then **health-polls `GET /`** until HTTP 200 before
  showing the window. No server change needed.
- **Spawn:** `app.shell().sidecar("cmm-server")` with the env above; keep the
  `CommandChild` handle in Tauri managed state. Requires a `shell:allow-execute`
  capability scoped to the sidecar name.
- **Kill on quit:** hook `RunEvent::ExitRequested` + window-close → `child.kill()`.
  Prevents a zombie Bun process squatting the port.
- **Crash → restart:** watch the sidecar's `Terminated` event; restart with backoff
  (max N attempts), else a native error dialog pointing at the log file.
- **Single instance:** `plugin-single-instance` so a second launch focuses the
  existing window instead of spawning a second server.

## Security posture

Keep it simple and unchanged: loopback-only bind + the existing origin/Host guards
already defeat the browser-based attack surface. **Deliberately out of scope:** a
per-launch API token. The only residual threat is another *local* process hitting
the port, and such a process could read `~/.claude` directly anyway, so the token
would add negligible security for real complexity. Tauri's CSP `connect-src` (and
navigation allowance) must permit `http://127.0.0.1:<port>`.

## Signing & entitlements — built now, activated at wide launch

- **Beta = ad-hoc signed** (`signingIdentity: "-"` for the app; ad-hoc `codesign`
  the sidecar). Required *just to execute* on Apple Silicon (a Mach-O requirement
  distinct from Gatekeeper). Free, no Apple account. Does **not** remove the
  Gatekeeper first-run dialog.
- **`entitlements.plist` created day one** with `com.apple.security.cs.allow-jit`
  (the Bun sidecar embeds JavaScriptCore and JITs). Be ready to add
  `allow-unsigned-executable-memory` / `disable-library-validation` if the signed
  smoke build (M4) requires them.
- **Distribute as a DMG**, never a bare zip — avoids Gatekeeper "translocation"
  running the app from a randomized read-only path and breaking relative lookups.
- **Beta first-run:** README one-liner `xattr -cr /Applications/<App>.app` (or a
  tiny first-run helper). Temporary — removed once notarized.
- **Wide-launch drop-in (M4):** Developer ID Application cert → **inside-out
  signing** (sign the Bun sidecar first, hardened runtime + entitlements, *then* the
  app bundle) → `xcrun notarytool submit --wait` → `xcrun stapler staple`. A
  notarytool keychain profile / App Store Connect API key is set up in CI now so
  the later flip is config-only.

## Auto-update (works unsigned, day one)

- Tauri updater plugin with its **own ed25519 keypair** (`tauri signer generate`):
  pubkey in `tauri.conf.json` (`plugins.updater.pubkey`), private key + password as
  GitHub Actions secrets (`TAURI_SIGNING_PRIVATE_KEY`, `..._PASSWORD`). Set up on
  **day one**, even while ad-hoc/unsigned.
- On launch **and** a "Check for Updates…" menu item, the app fetches
  `https://github.com/<owner>/<repo>/releases/latest/download/latest.json`, compares
  versions, downloads the ed25519-signed artifact, verifies, installs, relaunches.
- `latest.json` is per-arch (`darwin-aarch64`, `darwin-x86_64`), URLs pointing
  directly at the artifacts (not the release page). `tauri-action` generates and
  attaches it. Pre-releases/drafts are excluded from "latest".
- Updates ship the **whole app** (shell + embedded sidecar), ~80–120 MB per
  release — no binary deltas on macOS. Acceptable at this size.

## Distribution & CI

- **Host + channel:** GitHub Releases (free; native `tauri-action` integration).
  The repo (or at least its Releases) must be **public** for the updater URL to
  resolve.
- **Pipeline (GitHub Actions, macOS runners, per-arch native builds):**
  1. install pinned **Bun ≥1.2.17** (avoid 1.3.12 — Mach-O signature-truncation
     regression), `bun install`;
  2. `bun build src/server/index.ts --compile --target=bun-darwin-<arch>` →
     `src-tauri/binaries/cmm-server-<triple>`;
  3. ad-hoc `codesign` the sidecar;
  4. `tauri-action` builds the app, ed25519-signs update artifacts, publishes DMG +
     `latest.json` to a GitHub Release.
- **Universal 2** is the target (arm64 + Intel in one DMG via `lipo` on the two
  compiled sidecars) so users get a single download. Fall back to two per-arch DMGs
  if `lipo` on `--compile` output misbehaves — decided empirically at M3.

## Milestones

| | Milestone | Exit criteria |
|---|---|---|
| **M0** | **Compile spike (gates everything)** | Bun ≥1.2.17; compiled binary serves SPA + `/api/*` + **SSE** + save round-trip + chokidar watch, `NODE_ENV=production`, injected port. *Fallback if HTML-import-compile fails:* pre-bundle the frontend to static assets + a static route, or the Bun-CLI-opens-browser variant. |
| **M1** | Tauri shell MVP | sidecar spawn + ephemeral port + health-poll + localhost window; kill-on-quit; single-instance; crash-restart; native menu; **SSE confirmed rendering in WKWebView**; ad-hoc signed so it runs. |
| **M2** | Auto-update | ed25519 keys, updater plugin, `latest.json`; local v0.1.0→v0.1.1 test; **observe whether the in-place self-update re-triggers Gatekeeper** while ad-hoc. |
| **M3** | CI release pipeline | Actions build → ad-hoc sign → publish; first public **beta DMG** on GitHub Releases; universal-vs-per-arch decided; updater `owner/repo` set. |
| **M4** | Signing drop-in (pre-wide-launch) | Developer ID in CI, hardened-runtime entitlements (allow-jit on the sidecar), inside-out signing, notarytool + staple; **smoke-test Tauri #11992**; signed+notarized DMG; remove `xattr` instructions. |

## Testing

- Existing `bun test` (incl. the real-file round-trip harness) keeps running against
  `src/server/*` — untouched, so data-safety guarantees stay covered.
- **New:** compiled-binary smoke test in CI right after `--compile` — spawn sidecar,
  `curl /api/projects`, open an SSE connection, do a save round-trip.
- **New:** minimal Tauri launch smoke — window loads and sidecar reports healthy.
- **Manual** clean-machine QA checklist: install → first-run (`xattr`) → edit →
  live-sync → update.

## Known risks / landmines (from research, tracked into the plan)

- **M0 is a real gate.** HTML-import-under-`--compile` is young (formalized in Bun
  1.2.17; repo is on 1.2.10) with a closed-wontfix edge case (#16706, HTML import
  resolving to a path string instead of an `HTMLBundle` under `--compile`). Pin Bun
  ≥1.2.17, avoid 1.3.12.
- **chokidar risk is low for this repo** — chokidar **v5** has no `fsevents` native
  addon (pure-JS `readdirp`), so the dynamic-native-require `--compile` limitation
  (#11732) does not apply. Still smoke-tested in M0.
- **WKWebView SSE buffering** — WKWebView has historically buffered streamed
  responses; live-sync depends on `EventSource`. Verified in M1 (the 25 s ping
  helps). The Bun-CLI fallback sidesteps it entirely.
- **Tauri #11992** — bundling an `externalBin` sidecar can break notarization even
  when the app notarizes standalone. Flushed out in M4's early signed smoke build.
- **macOS Sequoia unsigned-binary cost** — large unsigned binaries trigger a
  per-launch trust-cache/YARA rescan (syspolicyd CPU spike, launch latency). A
  further argument to fast-track signing after the beta.

## Out of scope (deliberate)

Windows/Linux at launch (the architecture ports later — Windows can even auto-update
unsigned); Mac App Store (sandbox forbids reading `~/.claude`); binary delta
updates; per-launch API token; any server rewrite to Node.

## Open configuration items (resolved during implementation, not gaps)

- **App identity:** display name **"Claude Memory Manager"** (the project's full
  name; the in-app `<title>` is currently "Claude Memory"). Bundle identifier
  (e.g. `se.babyjourney.claude-memory-manager`) and icon set at M1.
- **Updater endpoint `<owner>/<repo>`:** the GitHub repo the updater points at —
  set at M3 when the public release repo is chosen.
- **Universal 2 vs per-arch DMG:** target Universal 2; decided empirically at M3.

## References (verified)

- Tauri sidecar: <https://v2.tauri.app/develop/sidecar/>
- Tauri updater (ed25519, Apple-signing-independent):
  <https://v2.tauri.app/plugin/updater/> · maintainer note:
  <https://github.com/orgs/tauri-apps/discussions/7703>
- Tauri macOS signing (ad-hoc required on Apple Silicon):
  <https://v2.tauri.app/distribute/sign/macos/>
- Tauri notarization-with-sidecar bug: <https://github.com/tauri-apps/tauri/issues/11992>
- Electron auto-update requires macOS signing:
  <https://www.electron.build/docs/features/auto-update/>
- Bun single-file executables (HTML-import + `--compile`, entitlements):
  <https://bun.com/docs/bundler/executables> · <https://bun.com/blog/bun-v1.2.17>
- Bun `--compile` HTML-bundle edge case: <https://github.com/oven-sh/bun/issues/16706>
- Bun 1.3.12 Mach-O signature regression: <https://github.com/oven-sh/bun/issues/29120>
- Apple JIT entitlement:
  <https://developer.apple.com/documentation/BundleResources/Entitlements/com.apple.security.cs.allow-jit>
- Apple notarization flow:
  <https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution>

#!/usr/bin/env bun
/**
 * smoke-sidecar.ts — end-to-end smoke test for a compiled Bun sidecar binary.
 *
 *   bun run scripts/smoke-sidecar.ts <path-to-compiled-binary>
 *
 * Spawns the standalone binary against throwaway temp fixture roots (never the
 * user's real ~/.claude) and asserts the server actually works:
 *   1. readiness  — TCP connect to 127.0.0.1:<port> (poll 100ms, timeout 15s)
 *   2. GET  /                        -> compiled SPA HTML + bundled JS chunk served
 *   3. GET  /api/projects            -> fixture project present
 *   4. GET  /api/projects/.../<fact> -> fact content round-trips
 *   5. PUT  same content back        -> { ok: true } (no-op save path; safe)
 *   6. SSE  /api/events              -> ": connected" preamble arrives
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
  throw new Error(msg);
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

    // ---- 1. GET / (compiled SPA, incl. bundled JS chunk — Bun issue #16706 guard) ----
    const spaRes = await fetch(`${base}/`);
    if (!spaRes.ok) fail(`GET / -> ${spaRes.status}`);
    const contentType = spaRes.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html")) {
      fail(`GET / content-type expected to contain "text/html", got ${JSON.stringify(contentType)}`);
    }
    const html = await spaRes.text();
    if (!html.includes('<div id="root">')) {
      fail(`GET / body missing SPA root element '<div id="root">' (got ${html.length} bytes)`);
    }
    const scriptMatch = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/);
    if (!scriptMatch) {
      fail(`GET / body has no <script type="module" ... src="..."> tag referencing a bundled chunk`);
    }
    const chunkSrc = scriptMatch[1];
    const chunkUrl = new URL(chunkSrc, base + "/");
    const chunkRes = await fetch(chunkUrl);
    if (!chunkRes.ok) fail(`GET ${chunkUrl} (bundled JS chunk) -> ${chunkRes.status}`);
    const chunkContentType = chunkRes.headers.get("content-type") ?? "";
    if (!/javascript/.test(chunkContentType)) {
      fail(`GET ${chunkUrl} content-type expected to contain "javascript", got ${JSON.stringify(chunkContentType)}`);
    }
    const chunkBody = await chunkRes.arrayBuffer();
    if (chunkBody.byteLength <= 500_000) {
      fail(`GET ${chunkUrl} body expected > 500000 bytes (real bundle), got ${chunkBody.byteLength} bytes — looks like a stub or path string, not the compiled SPA bundle`);
    }
    ok(`GET / serves SPA shell + bundled chunk ${chunkSrc} (${chunkBody.byteLength} bytes)`);

    // ---- 2. GET /api/projects ----
    const projRes = await fetch(`${base}/api/projects`);
    if (!projRes.ok) fail(`GET /api/projects -> ${projRes.status}`);
    const projects = (await projRes.json()) as Array<{ slug: string; factCount: number }>;
    const proj = projects.find((p) => p.slug === SLUG);
    if (!proj) fail(`fixture project "${SLUG}" not in /api/projects (got ${JSON.stringify(projects.map((p) => p.slug))})`);
    if (proj.factCount < 1) fail(`fixture project reports factCount=${proj.factCount}, expected >= 1`);
    ok(`GET /api/projects lists "${SLUG}" (factCount=${proj.factCount})`);

    // ---- 3. GET the fact ----
    const url = `${base}/api/projects/${SLUG}/memories/${encodeURIComponent(FACT_FILE)}`;
    const getRes = await fetch(url);
    if (!getRes.ok) fail(`GET fact -> ${getRes.status}`);
    const doc = (await getRes.json()) as { raw: string; hash: string; mtimeMs: number };
    if (doc.raw !== FACT_CONTENT) fail("GET fact content did not match fixture");
    ok("GET fact returns fixture content verbatim");

    // ---- 4. PUT the SAME content back (no-op save path; never mutates real data) ----
    const putRes = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ raw: doc.raw, baseHash: doc.hash }),
    });
    if (!putRes.ok) fail(`PUT fact -> ${putRes.status}`);
    const put = (await putRes.json()) as { ok: boolean; noop?: boolean };
    if (!put.ok) fail(`PUT fact returned ok=false: ${JSON.stringify(put)}`);
    ok(`PUT same content -> ok:true${put.noop ? " (noop)" : ""}`);

    // ---- 5. SSE preamble ----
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
    throw err;
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\x1b[1;31m✗ smoke FAILED:\x1b[0m ${msg}`);
  process.exit(1);
});

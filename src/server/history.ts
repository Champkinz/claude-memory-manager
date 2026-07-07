import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { APP_DATA_DIR, assertFile, assertSlug } from "./paths.ts";
import type { HistoryEntry } from "../shared/types.ts";

/**
 * Per-save history snapshots, VS-Code-Local-History style: an app-owned flat
 * directory OUTSIDE the memory/ dirs, capped at the last N versions per file.
 *
 *   ~/.claude-memory-manager/history/<slug>/<file>/<epoch-ms>.md
 */

const MAX_VERSIONS = 20;

function historyDir(slug: string, file: string): string {
  return join(APP_DATA_DIR, "history", assertSlug(slug), assertFile(file));
}

/** Snapshot the previous content of a file before it is overwritten. */
export async function snapshot(slug: string, file: string, previousContent: string): Promise<void> {
  const dir = historyDir(slug, file);
  await mkdir(dir, { recursive: true });
  // Two saves in the same millisecond must not overwrite each other — bump the
  // timestamp until the filename is free. Snapshot ids stay sortable.
  let ts = Date.now();
  while (await Bun.file(join(dir, `${ts}.md`)).exists()) ts++;
  await Bun.write(join(dir, `${ts}.md`), previousContent);
  await prune(dir);
}

async function prune(dir: string): Promise<void> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const excess = entries.length - MAX_VERSIONS;
  for (let i = 0; i < excess; i++) {
    await rm(join(dir, entries[i]!), { force: true });
  }
}

export async function listHistory(slug: string, file: string): Promise<HistoryEntry[]> {
  const dir = historyDir(slug, file);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const entries: HistoryEntry[] = [];
  for (const n of names) {
    if (!n.endsWith(".md")) continue;
    const ms = Number(n.slice(0, -3));
    if (!Number.isFinite(ms)) continue;
    const s = await stat(join(dir, n));
    entries.push({ id: n.slice(0, -3), savedAtMs: ms, sizeBytes: s.size });
  }
  return entries.sort((a, b) => b.savedAtMs - a.savedAtMs);
}

export async function readHistoryVersion(slug: string, file: string, id: string): Promise<string | null> {
  if (!/^\d+$/.test(id)) return null;
  const path = join(historyDir(slug, file), `${id}.md`);
  const f = Bun.file(path);
  return (await f.exists()) ? f.text() : null;
}

import chokidar, { type FSWatcher } from "chokidar";
import { relative, sep } from "node:path";
import { stat } from "node:fs/promises";
import { PROJECTS_ROOT } from "./paths.ts";
import type { FsEvent } from "../shared/types.ts";

/**
 * Watch every <project>/memory/*.md under the projects root and fan events
 * out to connected SSE clients. Claude sessions write these files while the
 * app is open — awaitWriteFinish debounces partial writes.
 */

type Listener = (event: FsEvent) => void;
const listeners = new Set<Listener>();
let watcher: FSWatcher | null = null;

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  ensureWatcher();
  return () => listeners.delete(listener);
}

function toEvent(kind: FsEvent["kind"], path: string, mtimeMs: number | null): FsEvent | null {
  const rel = relative(PROJECTS_ROOT, path);
  const parts = rel.split(sep);
  // Expect <slug>/memory/<file>.md
  if (parts.length !== 3 || parts[1] !== "memory" || !parts[2]!.endsWith(".md")) return null;
  return { kind, slug: parts[0]!, file: parts[2]!, mtimeMs };
}

async function emit(kind: FsEvent["kind"], path: string) {
  let mtimeMs: number | null = null;
  if (kind !== "unlink") {
    mtimeMs = await stat(path).then((s) => s.mtimeMs).catch(() => null);
  }
  const event = toEvent(kind, path, mtimeMs);
  if (!event) return;
  for (const l of listeners) l(event);
}

function ensureWatcher() {
  if (watcher) return;
  watcher = chokidar.watch(".", {
    cwd: PROJECTS_ROOT,
    ignoreInitial: true,
    depth: 3,
    awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 50 },
    ignored: (path, stats) => {
      if (stats?.isFile()) {
        // Only care about memory/*.md
        return !/memory[\\/][^\\/]+\.md$/.test(path);
      }
      return false;
    },
  });
  watcher
    .on("add", (p) => emit("add", joinRoot(p)))
    .on("change", (p) => emit("change", joinRoot(p)))
    .on("unlink", (p) => emit("unlink", joinRoot(p)));
}

function joinRoot(p: string): string {
  return p.startsWith(sep) ? p : `${PROJECTS_ROOT}${sep}${p}`;
}

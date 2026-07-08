import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  joinFrontmatter,
  newFrontmatter,
  readFields,
  splitFrontmatter,
  updateFrontmatter,
} from "./frontmatter.ts";
import { listHistory, readHistoryVersion, snapshot } from "./history.ts";
import { assertFile, memoryDir, memoryFile, launchPathFromSlug, prettyNameFromSlug, PROJECTS_ROOT, PathError } from "./paths.ts";
import { MEMORY_TYPES } from "../shared/types.ts";
import type {
  CreateRequest,
  MemoryDoc,
  MemorySummary,
  MemoryType,
  ProjectSummary,
  SaveRequest,
  WikiPageDoc,
} from "../shared/types.ts";

export const INDEX_FILE = "MEMORY.md";

export class ConflictError extends Error {
  constructor(public current: MemoryDoc | WikiPageDoc) {
    super("file changed on disk");
  }
}
export class NotFoundError extends Error {}

export function hashOf(content: string): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

// ---------- listing ----------

export async function listProjects(): Promise<ProjectSummary[]> {
  let folders: string[];
  try {
    folders = await readdir(PROJECTS_ROOT);
  } catch {
    return [];
  }
  const out: ProjectSummary[] = [];
  for (const slug of folders) {
    if (slug.startsWith(".")) continue;
    let dir: string;
    try {
      dir = memoryDir(slug);
    } catch {
      continue; // slug with unexpected characters — not a memory project
    }
    // memory/ (may be absent)
    let mdFiles: string[] = [];
    try {
      mdFiles = (await readdir(dir)).filter((n) => n.endsWith(".md"));
    } catch {
      // no memory/ dir — still include the project if it has a wiki
    }
    const facts = mdFiles.filter((n) => n !== INDEX_FILE);
    const hasIndex = mdFiles.includes(INDEX_FILE);
    const indexContent = hasIndex ? await Bun.file(join(dir, INDEX_FILE)).text() : "";
    let lastModifiedMs = 0;
    let orphanCount = 0;
    for (const f of mdFiles) {
      const s = await stat(join(dir, f)).catch(() => null);
      if (s && s.mtimeMs > lastModifiedMs) lastModifiedMs = s.mtimeMs;
      if (f !== INDEX_FILE && hasIndex && !hasIndexLine(indexContent, f)) orphanCount++;
    }
    // wiki/ subject count (a subject = a subdir containing at least one .md)
    let wikiSubjects = 0;
    try {
      const wentries = await readdir(join(PROJECTS_ROOT, slug, "wiki"), { withFileTypes: true });
      for (const e of wentries) {
        if (!e.isDirectory() || e.name.startsWith(".")) continue;
        const pages = await readdir(join(PROJECTS_ROOT, slug, "wiki", e.name)).catch(() => []);
        if (pages.some((p) => p.endsWith(".md"))) wikiSubjects++;
      }
    } catch {
      // no wiki/ dir
    }

    if (facts.length === 0 && !hasIndex && wikiSubjects === 0) continue; // nothing to show
    out.push({
      slug,
      prettyName: prettyNameFromSlug(slug),
      launchPath: launchPathFromSlug(slug),
      factCount: facts.length,
      hasIndex,
      orphanCount,
      wikiSubjects,
      lastModifiedMs,
    });
  }
  return out.sort(
    (a, b) => b.factCount + b.wikiSubjects - (a.factCount + a.wikiSubjects) || a.prettyName.localeCompare(b.prettyName),
  );
}

export async function listMemories(slug: string): Promise<MemorySummary[]> {
  const dir = memoryDir(slug);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    throw new NotFoundError(`no memory dir for ${slug}`);
  }
  const hasIndex = names.includes(INDEX_FILE);
  const indexContent = hasIndex ? await Bun.file(join(dir, INDEX_FILE)).text() : "";
  const out: MemorySummary[] = [];
  for (const file of names) {
    if (!file.endsWith(".md") || file === INDEX_FILE) continue;
    const path = join(dir, file);
    const [raw, s] = await Promise.all([Bun.file(path).text(), stat(path)]);
    const { fmText } = splitFrontmatter(raw);
    const fields = readFields(fmText);
    out.push({
      slug,
      file,
      name: fields.name ?? file.replace(/\.md$/, ""),
      description: fields.description ?? "",
      type: fields.type,
      orphan: hasIndex && !hasIndexLine(indexContent, file),
      mtimeMs: s.mtimeMs,
      sizeBytes: s.size,
    });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// ---------- read ----------

export async function readMemory(slug: string, file: string): Promise<MemoryDoc> {
  const path = memoryFile(slug, file);
  const f = Bun.file(path);
  if (!(await f.exists())) throw new NotFoundError(`${slug}/${file}`);
  const [raw, s] = await Promise.all([f.text(), stat(path)]);
  const isIndex = file === INDEX_FILE;
  const hash = hashOf(raw);
  if (isIndex) {
    return {
      slug, file, body: raw,
      fields: { name: null, description: null, type: null },
      extraFields: {}, raw, mtimeMs: s.mtimeMs, hash, isIndex,
    };
  }
  const { fmText, body } = splitFrontmatter(raw);
  const fields = readFields(fmText);
  return {
    slug, file, body,
    fields: { name: fields.name, description: fields.description, type: fields.type },
    extraFields: fields.extraFields,
    raw, mtimeMs: s.mtimeMs, hash, isIndex,
  };
}

// ---------- write ----------

async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await Bun.write(tmp, content);
  await rename(tmp, path);
}

/**
 * Save a memory. Returns the new mtime. Throws ConflictError when the file
 * changed on disk since the client loaded it (baseMtimeMs mismatch).
 */
export async function saveMemory(
  slug: string,
  file: string,
  req: SaveRequest,
): Promise<{ mtimeMs: number; hash: string; noop: boolean }> {
  const path = memoryFile(slug, file);
  const f = Bun.file(path);
  if (!(await f.exists())) throw new NotFoundError(`${slug}/${file}`);
  const s = await stat(path);
  const existing = await f.text();
  // Content hash is the authoritative conflict check (mtime granularity can
  // miss same-millisecond writes; a content-preserving touch shouldn't 409).
  const conflicted =
    req.baseHash !== undefined
      ? req.baseHash !== hashOf(existing)
      : Math.abs(s.mtimeMs - req.baseMtimeMs) > 0.001;
  if (conflicted) {
    throw new ConflictError(await readMemory(slug, file));
  }

  let next: string;
  if (req.raw !== undefined) {
    next = req.raw;
  } else if (file === INDEX_FILE) {
    next = req.body;
  } else {
    const split = splitFrontmatter(existing);
    const updatedFm = updateFrontmatter(split.fmText, req.fields ?? {});
    next = joinFrontmatter(updatedFm, req.body, split);
  }

  // No-op guard: never rewrite (and never reformat) an unchanged file.
  if (next === existing) {
    return { mtimeMs: s.mtimeMs, hash: hashOf(existing), noop: true };
  }

  await snapshot(slug, file, existing);
  await atomicWrite(path, next);

  // Keep the MEMORY.md index line in sync when name/description changed.
  if (file !== INDEX_FILE && req.raw === undefined && req.fields) {
    const before = readFields(splitFrontmatter(existing).fmText);
    const nameChanged = req.fields.name !== undefined && req.fields.name !== before.name;
    const descChanged = req.fields.description !== undefined && req.fields.description !== before.description;
    if (nameChanged || descChanged) {
      await updateIndexLine(slug, file, {
        name: req.fields.name ?? before.name ?? file,
        description: req.fields.description ?? before.description ?? "",
      });
    }
  }

  const after = await stat(path);
  return { mtimeMs: after.mtimeMs, hash: hashOf(next), noop: false };
}

// ---------- create / delete / rename ----------

function slugifyName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "memory";
}

export async function createMemory(req: CreateRequest): Promise<{ file: string }> {
  // req.type flows into the filename — reject anything not a known type so it
  // can never contribute path separators or traversal segments.
  if (!(MEMORY_TYPES as readonly string[]).includes(req.type)) {
    throw new PathError(`invalid memory type: ${req.type}`);
  }
  const dir = memoryDir(req.slug);
  const base = `${req.type}_${slugifyName(req.name)}`;
  let file = assertFile(`${base}.md`);
  for (let i = 2; await Bun.file(join(dir, file)).exists(); i++) {
    file = assertFile(`${base}_${i}.md`);
  }
  await mkdir(dir, { recursive: true });
  const fm = newFrontmatter({ name: req.name, description: req.description, type: req.type });
  await atomicWrite(join(dir, file), joinFrontmatter(fm, req.body.endsWith("\n") ? req.body : req.body + "\n"));
  await appendIndexLine(req.slug, file, req.name, req.description);
  return { file };
}

export async function deleteMemory(slug: string, file: string): Promise<void> {
  if (file === INDEX_FILE) throw new PathError("refusing to delete MEMORY.md");
  const path = memoryFile(slug, file);
  const f = Bun.file(path);
  if (!(await f.exists())) throw new NotFoundError(`${slug}/${file}`);
  await snapshot(slug, file, await f.text());
  await rm(path);
  await removeIndexLine(slug, file);
}

/**
 * Undo a delete: recreate the file from its most recent history snapshot and
 * re-add its MEMORY.md index line. Used by the post-delete "Undo" affordance.
 */
export async function undoDelete(slug: string, file: string): Promise<{ file: string }> {
  const path = memoryFile(slug, file);
  if (await Bun.file(path).exists()) return { file }; // already back (double-undo)
  const versions = await listHistory(slug, file);
  const latest = versions[0]; // listHistory is newest-first
  if (!latest) throw new NotFoundError(`no history to restore for ${slug}/${file}`);
  const content = await readHistoryVersion(slug, file, latest.id);
  if (content === null) throw new NotFoundError(`history ${latest.id} for ${slug}/${file}`);
  await atomicWrite(path, content);
  const { fmText } = splitFrontmatter(content);
  const fields = readFields(fmText);
  await appendIndexLine(slug, file, fields.name ?? file.replace(/\.md$/, ""), fields.description ?? "");
  return { file };
}

// ---------- MEMORY.md index sync ----------
// The index is hand-written and heterogeneous. We only ever do targeted,
// single-line operations anchored on the "(file.md)" token — never regenerate.

const indexPath = (slug: string) => join(memoryDir(slug), INDEX_FILE);

async function readIndex(slug: string): Promise<string | null> {
  const f = Bun.file(indexPath(slug));
  return (await f.exists()) ? f.text() : null;
}

async function writeIndex(slug: string, content: string, previous: string | null): Promise<void> {
  if (previous !== null) await snapshot(slug, INDEX_FILE, previous);
  await atomicWrite(indexPath(slug), content);
}

export function formatIndexLine(file: string, name: string, description: string): string {
  const hook = description.trim();
  return hook ? `- [${name}](${file}) — ${hook}` : `- [${name}](${file})`;
}

/**
 * Match a markdown list-item link line pointing at `file`, e.g.
 *   - [name](file.md) — hook
 *   * [name](path/file.md)
 * Anchoring on the bullet + link shape (not a bare `(file.md)` substring) means
 * hand-written prose that merely mentions the file is never touched, and a fact
 * whose name is a substring of another's isn't matched by accident.
 */
function indexLineMatcher(file: string): RegExp {
  const esc = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*[-*]\\s+\\[[^\\]]*\\]\\((?:\\./)?${esc}\\)`);
}

/** True when the index already has a bullet line for this file. */
function hasIndexLine(content: string, file: string): boolean {
  const re = indexLineMatcher(file);
  return content.split("\n").some((l) => re.test(l));
}

async function updateIndexLine(
  slug: string,
  file: string,
  fields: { name: string; description: string },
): Promise<void> {
  const content = await readIndex(slug);
  if (content === null) return;
  const lines = content.split("\n");
  const re = indexLineMatcher(file);
  const i = lines.findIndex((l) => re.test(l));
  if (i === -1) return; // orphan — user can add explicitly
  lines[i] = formatIndexLine(file, fields.name, fields.description);
  await writeIndex(slug, lines.join("\n"), content);
}

export async function appendIndexLine(
  slug: string,
  file: string,
  name: string,
  description: string,
): Promise<void> {
  let content = await readIndex(slug);
  const previous = content;
  if (content === null) content = "# Memory Index\n";
  if (hasIndexLine(content, file)) return;
  if (!content.endsWith("\n")) content += "\n";
  content += formatIndexLine(file, name, description) + "\n";
  await writeIndex(slug, content, previous);
}

async function removeIndexLine(slug: string, file: string): Promise<void> {
  const content = await readIndex(slug);
  if (content === null) return;
  const lines = content.split("\n");
  const re = indexLineMatcher(file);
  // Remove only the bullet line(s) for this file — never prose that mentions it.
  const filtered = lines.filter((l) => !re.test(l));
  if (filtered.length === lines.length) return;
  await writeIndex(slug, filtered.join("\n"), content);
}

/** Restore a history snapshot over the current file (current version is snapshotted first). */
export async function restoreMemory(slug: string, file: string, versionId: string): Promise<{ mtimeMs: number }> {
  const path = memoryFile(slug, file);
  const content = await readHistoryVersion(slug, file, versionId);
  if (content === null) throw new NotFoundError(`history ${versionId} for ${slug}/${file}`);
  const f = Bun.file(path);
  if (await f.exists()) await snapshot(slug, file, await f.text());
  await atomicWrite(path, content);
  const s = await stat(path);
  return { mtimeMs: s.mtimeMs };
}

/** Add an orphan fact to the index using its current frontmatter. */
export async function addToIndex(slug: string, file: string): Promise<void> {
  const doc = await readMemory(slug, file);
  await appendIndexLine(slug, file, doc.fields.name ?? file.replace(/\.md$/, ""), doc.fields.description ?? "");
}

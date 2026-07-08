import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  joinFrontmatter,
  newWikiFrontmatter,
  readAllFields,
  readField,
  splitFrontmatter,
  updateFields,
} from "./frontmatter.ts";
import { hashOf, ConflictError, NotFoundError } from "./memories.ts";
import { listHistory, readHistoryVersion, snapshot } from "./history.ts";
import {
  assertFile,
  assertSubject,
  PathError,
  wikiDir,
  wikiHistoryKey,
  wikiPageFile,
  wikiSchemaFile,
} from "./paths.ts";
import type {
  WikiCreatePageRequest,
  WikiCreateSubjectRequest,
  WikiOverview,
  WikiPageDoc,
  WikiPageSummary,
  WikiSaveRequest,
  WikiSubjectSummary,
} from "../shared/types.ts";

export const SCHEMA_FILE = "SCHEMA.md";
export const WIKI_INDEX = "index.md";

const WIKI_FIELD_KEYS = new Set(["title", "slug", "wiki", "updated", "source"]);

// ---------- listing ----------

export async function listWiki(slug: string): Promise<WikiOverview> {
  const dir = wikiDir(slug);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { slug, hasSchema: false, subjects: [] };
  }
  const hasSchema = entries.includes(SCHEMA_FILE);
  const subjects: WikiSubjectSummary[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    if (name === "_root") continue; // reserved: the URL sentinel for wiki-root SCHEMA.md
    const sub = join(dir, name);
    const st = await stat(sub).catch(() => null);
    if (!st || !st.isDirectory()) continue;
    let pages: string[];
    try {
      pages = (await readdir(sub)).filter((f) => f.endsWith(".md"));
    } catch {
      continue;
    }
    let lastModifiedMs = 0;
    for (const p of pages) {
      const s = await stat(join(sub, p)).catch(() => null);
      if (s && s.mtimeMs > lastModifiedMs) lastModifiedMs = s.mtimeMs;
    }
    subjects.push({ slug, subject: name, pageCount: pages.length, lastModifiedMs });
  }
  subjects.sort((a, b) => b.pageCount - a.pageCount || a.subject.localeCompare(b.subject));
  return { slug, hasSchema, subjects };
}

export async function listWikiPages(slug: string, subject: string): Promise<WikiPageSummary[]> {
  const dir = join(wikiDir(slug), assertSubject(subject));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    throw new NotFoundError(`no wiki subject ${slug}/${subject}`);
  }
  const out: WikiPageSummary[] = [];
  for (const file of names) {
    if (!file.endsWith(".md")) continue;
    const path = join(dir, file);
    const [raw, s] = await Promise.all([Bun.file(path).text(), stat(path)]);
    const { fmText } = splitFrontmatter(raw);
    const stem = file.replace(/\.md$/, "");
    out.push({
      slug,
      subject,
      file,
      title: readField(fmText, "title") ?? stem,
      pageSlug: readField(fmText, "slug") ?? stem,
      updated: readField(fmText, "updated"),
      mtimeMs: s.mtimeMs,
      sizeBytes: s.size,
      isIndex: file === WIKI_INDEX,
    });
  }
  // index.md first, then by title.
  out.sort((a, b) =>
    a.isIndex === b.isIndex ? a.title.localeCompare(b.title) : a.isIndex ? -1 : 1,
  );
  return out;
}

// ---------- read ----------

/** Read a wiki page. `subject` is "" for the root SCHEMA.md. */
export async function readWikiDoc(slug: string, subject: string, file: string): Promise<WikiPageDoc> {
  const isSchema = subject === "" && file === SCHEMA_FILE;
  const path = isSchema ? wikiSchemaFile(slug) : wikiPageFile(slug, subject, file);
  const f = Bun.file(path);
  if (!(await f.exists())) throw new NotFoundError(`${slug}/wiki/${subject}/${file}`);
  const [raw, s] = await Promise.all([f.text(), stat(path)]);
  const hash = hashOf(raw);
  const isIndex = file === WIKI_INDEX;
  // SCHEMA.md and index.md are hand-authored catalogs — edit as source.
  const isSource = isSchema || isIndex;
  if (isSchema) {
    return {
      slug, subject: "", file, body: raw,
      fields: { title: null, pageSlug: null, wiki: null, updated: null, source: null },
      extraFields: {}, raw, mtimeMs: s.mtimeMs, hash, isSource: true,
    };
  }
  const { fmText, body } = splitFrontmatter(raw);
  return {
    slug, subject, file, body,
    fields: {
      title: readField(fmText, "title"),
      pageSlug: readField(fmText, "slug"),
      wiki: readField(fmText, "wiki"),
      updated: readField(fmText, "updated"),
      source: readField(fmText, "source"),
    },
    extraFields: readAllFields(fmText, WIKI_FIELD_KEYS),
    raw, mtimeMs: s.mtimeMs, hash, isSource,
  };
}

// ---------- write ----------

async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await Bun.write(tmp, content);
  await rename(tmp, path);
}

function histKey(subject: string, file: string): string {
  // Root SCHEMA.md has no subject folder. Key it as a 2-segment path
  // (wiki/<file>) which a subject page (always 3-segment wiki/<subject>/<file>)
  // can never collide with — so a real subject named "root" is safe.
  return subject === "" ? `wiki/${assertFile(file)}` : wikiHistoryKey(subject, file);
}

export async function saveWikiDoc(
  slug: string,
  subject: string,
  file: string,
  req: WikiSaveRequest,
): Promise<{ mtimeMs: number; hash: string; noop: boolean }> {
  const isSchema = subject === "" && file === SCHEMA_FILE;
  const path = isSchema ? wikiSchemaFile(slug) : wikiPageFile(slug, subject, file);
  const f = Bun.file(path);
  if (!(await f.exists())) throw new NotFoundError(`${slug}/wiki/${subject}/${file}`);
  const s = await stat(path);
  const existing = await f.text();
  const conflicted =
    req.baseHash !== undefined
      ? req.baseHash !== hashOf(existing)
      : Math.abs(s.mtimeMs - req.baseMtimeMs) > 0.001;
  if (conflicted) throw new ConflictError(await readWikiDoc(slug, subject, file));

  let next: string;
  if (req.raw !== undefined) {
    next = req.raw; // SCHEMA.md / index.md source edits
  } else {
    const split = splitFrontmatter(existing);
    const bodyChanged = split.body !== req.body;
    // Only fold a field into the update when it already exists in the file OR the
    // incoming value is non-empty — never inject a spurious empty title/source
    // into a page that (e.g. Claude-authored) lacks that field.
    const foldField = (key: "title" | "source", val: string | undefined): string | undefined => {
      if (val === undefined) return undefined;
      const exists = readField(split.fmText, key) !== null;
      return exists || val !== "" ? val : undefined;
    };
    const fieldUpdates: Record<string, string | undefined> = {
      title: foldField("title", req.fields?.title),
      source: foldField("source", req.fields?.source),
    };
    const fieldChanged = fieldUpdates.title !== undefined || fieldUpdates.source !== undefined;
    // Bump `updated` to today on a real content edit (per wiki/SCHEMA.md).
    if (req.today && (bodyChanged || fieldChanged)) fieldUpdates.updated = req.today;
    const updatedFm = updateFields(split.fmText, fieldUpdates);
    next = joinFrontmatter(updatedFm, req.body, split);
  }

  if (next === existing) return { mtimeMs: s.mtimeMs, hash: hashOf(existing), noop: true };
  await snapshot(slug, histKey(subject, file), existing);
  await atomicWrite(path, next);
  const after = await stat(path);
  return { mtimeMs: after.mtimeMs, hash: hashOf(next), noop: false };
}

// ---------- create / delete / undo ----------

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "page";
}

export async function createWikiPage(req: WikiCreatePageRequest): Promise<{ subject: string; file: string }> {
  const subject = assertSubject(req.subject);
  const dir = join(wikiDir(req.slug), subject);
  await mkdir(dir, { recursive: true });
  const stem = slugify(req.title);
  let file = `${stem}.md`;
  for (let i = 2; await Bun.file(join(dir, file)).exists(); i++) file = `${stem}-${i}.md`;
  const pageSlug = file.replace(/\.md$/, "");
  const fm = newWikiFrontmatter({
    title: req.title,
    slug: pageSlug,
    wiki: subject,
    updated: req.today ?? "",
    source: req.source ?? "authored in claude-memory-manager",
  });
  const body = req.body.endsWith("\n") ? req.body : req.body + "\n";
  await atomicWrite(join(dir, file), joinFrontmatter(fm, `\n# ${req.title}\n\n${body}`));
  return { subject, file };
}

/** Create a new subject wiki, scaffolding an index.md catalog. */
export async function createWikiSubject(req: WikiCreateSubjectRequest): Promise<{ subject: string }> {
  const subject = assertSubject(req.subject);
  const dir = join(wikiDir(req.slug), subject);
  if (await Bun.file(join(dir, WIKI_INDEX)).exists()) throw new PathError(`wiki subject ${subject} already exists`);
  await mkdir(dir, { recursive: true });
  const fm = newWikiFrontmatter({
    title: `${subject} Wiki — Index`,
    slug: "index",
    wiki: subject,
    updated: req.today ?? "",
    source: "authored in claude-memory-manager",
  });
  const body = `\n# ${subject} Wiki — Index\n\nCatalog of this subject's pages.\n\n## Pages\n`;
  await atomicWrite(join(dir, WIKI_INDEX), joinFrontmatter(fm, body));
  return { subject };
}

export async function deleteWikiPage(slug: string, subject: string, file: string): Promise<void> {
  if (subject === "" && file === SCHEMA_FILE) throw new PathError("refusing to delete SCHEMA.md");
  if (file === WIKI_INDEX) throw new PathError("refusing to delete a wiki index.md");
  const path = wikiPageFile(slug, subject, file);
  const f = Bun.file(path);
  if (!(await f.exists())) throw new NotFoundError(`${slug}/wiki/${subject}/${file}`);
  await snapshot(slug, histKey(subject, file), await f.text());
  await rm(path);
}

export async function undoDeleteWikiPage(slug: string, subject: string, file: string): Promise<{ file: string }> {
  const path = wikiPageFile(slug, subject, file);
  if (await Bun.file(path).exists()) return { file };
  const versions = await listHistory(slug, histKey(subject, file));
  const latest = versions[0];
  if (!latest) throw new NotFoundError(`no history to restore for ${slug}/wiki/${subject}/${file}`);
  const content = await readHistoryVersion(slug, histKey(subject, file), latest.id);
  if (content === null) throw new NotFoundError(`history ${latest.id}`);
  await mkdir(join(wikiDir(slug), assertSubject(subject)), { recursive: true });
  await atomicWrite(path, content);
  return { file };
}

// ---------- history (thin wrappers keyed for wiki) ----------

export const wikiHistory = (slug: string, subject: string, file: string) =>
  listHistory(slug, histKey(subject, file));
export const wikiHistoryVersion = (slug: string, subject: string, file: string, id: string) =>
  readHistoryVersion(slug, histKey(subject, file), id);
export async function restoreWikiVersion(slug: string, subject: string, file: string, id: string) {
  const isSchema = subject === "" && file === SCHEMA_FILE;
  const path = isSchema ? wikiSchemaFile(slug) : wikiPageFile(slug, subject, file);
  const content = await readHistoryVersion(slug, histKey(subject, file), id);
  if (content === null) throw new NotFoundError(`history ${id}`);
  const f = Bun.file(path);
  if (await f.exists()) await snapshot(slug, histKey(subject, file), await f.text());
  await atomicWrite(path, content);
  const s = await stat(path);
  return { mtimeMs: s.mtimeMs };
}

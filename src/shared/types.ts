// Shared API types between server and client.

export type MemoryType = "user" | "feedback" | "project" | "reference";

export const MEMORY_TYPES: MemoryType[] = ["user", "feedback", "project", "reference"];

/** A project folder under ~/.claude/projects that has a memory/ dir. */
export interface ProjectSummary {
  /** Folder name, e.g. "-Users-dragonstone-Projects-babyjourney-mobile-app" */
  slug: string;
  /** Human name derived from the slug tail, e.g. "babyjourney / mobile-app" */
  prettyName: string;
  /** Original launch directory reconstructed from the slug */
  launchPath: string;
  factCount: number;
  hasIndex: boolean;
  orphanCount: number;
  /** number of subject wikis under wiki/ (0 when none) */
  wikiSubjects: number;
  /** Most recent mtime across memory files, ms epoch */
  lastModifiedMs: number;
}

/** One fact file in a project's memory list. */
export interface MemorySummary {
  slug: string;
  /** File name, e.g. "feedback_package_manager.md" */
  file: string;
  /** frontmatter name (falls back to filename) */
  name: string;
  description: string;
  type: MemoryType | null;
  /** true when the fact file is not referenced from MEMORY.md */
  orphan: boolean;
  mtimeMs: number;
  sizeBytes: number;
}

/** Full document payload for the editor. */
export interface MemoryDoc {
  slug: string;
  file: string;
  /** Body markdown with frontmatter stripped. For MEMORY.md, the whole file. */
  body: string;
  /** Parsed known fields (null when absent) */
  fields: {
    name: string | null;
    description: string | null;
    type: MemoryType | null;
  };
  /** All frontmatter key paths present, for the info popover (e.g. "metadata.originSessionId") */
  extraFields: Record<string, string>;
  /** Raw file content, for source mode */
  raw: string;
  mtimeMs: number;
  /** sha256 of raw — used for save conflict detection */
  hash: string;
  isIndex: boolean;
}

export interface SaveRequest {
  /** Body markdown (frontmatter-less; for MEMORY.md the whole content) */
  body: string;
  fields?: {
    name?: string;
    description?: string;
    type?: MemoryType;
  };
  /** When set, save raw content verbatim (source mode) and ignore body/fields */
  raw?: string;
  /** mtime the client loaded; server rejects with 409 if disk differs */
  baseMtimeMs: number;
  /** sha256 of the raw content the client loaded — authoritative conflict check
      (mtime alone can collide when two writes land in the same millisecond) */
  baseHash?: string;
}

export interface SaveResponse {
  ok: true;
  mtimeMs: number;
  /** sha256 of what is now on disk */
  hash: string;
  /** true when the write was skipped because nothing changed */
  noop: boolean;
}

export interface ConflictResponse {
  ok: false;
  conflict: true;
  /** Fresh copy of the document on disk */
  current: MemoryDoc;
}

export interface CreateRequest {
  slug: string;
  name: string;
  description: string;
  type: MemoryType;
  body: string;
}

// ---------- wiki ----------

/** One page inside a subject wiki. */
export interface WikiPageSummary {
  slug: string;
  subject: string;
  /** file name, e.g. "overview.md" */
  file: string;
  /** frontmatter title (falls back to filename) */
  title: string;
  /** frontmatter slug (the [[link]] key; falls back to filename stem) */
  pageSlug: string;
  updated: string | null;
  mtimeMs: number;
  sizeBytes: number;
  /** true for index.md — the subject's catalog page */
  isIndex: boolean;
}

/** A subject wiki (folder under wiki/). */
export interface WikiSubjectSummary {
  slug: string;
  subject: string;
  pageCount: number;
  lastModifiedMs: number;
}

/** All wikis for a project. */
export interface WikiOverview {
  slug: string;
  hasSchema: boolean;
  subjects: WikiSubjectSummary[];
}

/** Full wiki page document for the editor. */
export interface WikiPageDoc {
  slug: string;
  subject: string;
  file: string;
  /** body markdown with frontmatter stripped (whole file for SCHEMA.md/index.md) */
  body: string;
  fields: {
    title: string | null;
    pageSlug: string | null;
    wiki: string | null;
    updated: string | null;
    source: string | null;
  };
  extraFields: Record<string, string>;
  raw: string;
  mtimeMs: number;
  hash: string;
  /** SCHEMA.md or index.md — edited as source, not WYSIWYG */
  isSource: boolean;
}

export interface WikiSaveRequest {
  body: string;
  fields?: { title?: string; source?: string };
  raw?: string;
  baseMtimeMs: number;
  baseHash?: string;
  /** today's date (YYYY-MM-DD) to stamp into `updated` on a real edit */
  today?: string;
}

export interface WikiCreatePageRequest {
  slug: string;
  subject: string;
  title: string;
  source?: string;
  body: string;
  today?: string;
}

export interface WikiCreateSubjectRequest {
  slug: string;
  subject: string;
  today?: string;
}

export interface SearchHit {
  slug: string;
  prettyName: string;
  file: string;
  name: string;
  description: string;
  type: MemoryType | null;
  /** Small excerpt around the first body match, empty if match was in name/description */
  excerpt: string;
  score: number;
}

export interface HistoryEntry {
  /** Snapshot id (ISO timestamp based filename) */
  id: string;
  savedAtMs: number;
  sizeBytes: number;
}

/** SSE event pushed when memory files change on disk. */
export interface FsEvent {
  kind: "add" | "change" | "unlink";
  slug: string;
  file: string;
  mtimeMs: number | null;
}

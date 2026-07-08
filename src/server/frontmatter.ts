import { parseDocument, isMap, isScalar, isSeq, type Document } from "yaml";
import type { MemoryType } from "../shared/types.ts";
import { MEMORY_TYPES } from "../shared/types.ts";

/**
 * Lossless-by-default frontmatter handling.
 *
 * The memory files vary: some put `type` at the top level, some nest it under
 * `metadata:`, some carry `originSessionId` and other unknown keys. The contract
 * here is: if the caller doesn't change a field, the frontmatter text is reused
 * byte-for-byte; if fields change, only those nodes are mutated via the yaml
 * Document API (which preserves key order, comments and untouched formatting).
 */

export interface SplitFile {
  /** Exact frontmatter text between the fences (null when file has none) */
  fmText: string | null;
  /** Exact body text after the closing fence (or whole file) */
  body: string;
  /** Exact opening fence line incl. trailing whitespace/EOL (e.g. "---\r\n") */
  openFence: string;
  /** Exact closing fence line incl. trailing whitespace/EOL */
  closeFence: string;
}

const DEFAULT_FENCE = "---\n";
const OPEN_FENCE = /^---[ \t]*\r?\n/;

/** Split raw file content into frontmatter text and body, byte-preserving. */
export function splitFrontmatter(raw: string): SplitFile {
  const open = raw.match(OPEN_FENCE);
  if (!open) return { fmText: null, body: raw, openFence: DEFAULT_FENCE, closeFence: DEFAULT_FENCE };
  const openFence = open[0];
  const rest = raw.slice(openFence.length);
  // Find the first line that is exactly a closing fence.
  const lines = rest.split(/(?<=\n)/);
  let offset = 0;
  for (const line of lines) {
    if (/^---[ \t]*\r?\n?$/.test(line)) {
      const fmText = rest.slice(0, offset);
      const body = rest.slice(offset + line.length);
      // Preserve the exact fence bytes so a round-trip is byte-identical even
      // for CRLF files, trailing-space fences, or a final fence with no newline.
      return { fmText, body, openFence, closeFence: line };
    }
    offset += line.length;
  }
  // No closing fence — treat the whole file as body.
  return { fmText: null, body: raw, openFence: DEFAULT_FENCE, closeFence: DEFAULT_FENCE };
}

export interface ParsedFields {
  name: string | null;
  description: string | null;
  type: MemoryType | null;
  /** flattened view of everything else, e.g. { "metadata.originSessionId": "..." } */
  extraFields: Record<string, string>;
}

function asMemoryType(v: unknown): MemoryType | null {
  return typeof v === "string" && (MEMORY_TYPES as string[]).includes(v)
    ? (v as MemoryType)
    : null;
}

/** Read known fields tolerating both top-level `type` and `metadata.type`. */
export function readFields(fmText: string | null): ParsedFields {
  const out: ParsedFields = { name: null, description: null, type: null, extraFields: {} };
  if (fmText == null) return out;
  const doc = parseDocument(fmText);
  if (!isMap(doc.contents)) return out;

  const get = (path: string[]): unknown => doc.getIn(path, false);
  const name = get(["name"]);
  const description = get(["description"]);
  out.name = typeof name === "string" ? name : name != null ? String(name) : null;
  out.description =
    typeof description === "string" ? description : description != null ? String(description) : null;
  out.type = asMemoryType(get(["type"])) ?? asMemoryType(get(["metadata", "type"]));

  // Flatten everything except the fields surfaced above.
  const skip = new Set(["name", "description", "type", "metadata.type"]);
  const walk = (node: unknown, prefix: string) => {
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
        walk(pair.value, prefix ? `${prefix}.${key}` : key);
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, i) => walk(item, `${prefix}[${i}]`));
    } else if (prefix && !skip.has(prefix)) {
      const value = isScalar(node) ? node.value : node;
      out.extraFields[prefix] = value == null ? "" : String(value);
    }
  };
  walk(doc.contents, "");
  return out;
}

export interface FieldUpdates {
  name?: string;
  description?: string;
  type?: MemoryType;
}

/**
 * Apply field updates to frontmatter text. Returns the original text unchanged
 * when no update actually differs. `type` is written where it already lives
 * (top-level wins, else metadata.type, else created top-level).
 */
export function updateFrontmatter(fmText: string | null, updates: FieldUpdates): string | null {
  if (!updates || Object.keys(updates).length === 0) return fmText;
  const current = readFields(fmText);
  const changed =
    (updates.name !== undefined && updates.name !== current.name) ||
    (updates.description !== undefined && updates.description !== current.description) ||
    (updates.type !== undefined && updates.type !== current.type);
  if (!changed) return fmText;

  const doc: Document = parseDocument(fmText ?? "");
  if (doc.contents == null) {
    // Empty frontmatter — safe to build a fresh map.
    const fresh = parseDocument("{}\n");
    fresh.contents = fresh.createNode({}) as typeof fresh.contents;
    return applyToDoc(fresh, updates, { hasTopType: false, hasMetaType: false });
  }
  if (!isMap(doc.contents)) {
    // Frontmatter is a sequence or scalar — mutating it would discard the
    // user's content. Leave it untouched rather than silently destroy it.
    return fmText;
  }
  const hasTopType = doc.hasIn(["type"]);
  const hasMetaType = doc.hasIn(["metadata", "type"]);
  return applyToDoc(doc, updates, { hasTopType, hasMetaType });
}

function applyToDoc(
  doc: Document,
  updates: FieldUpdates,
  where: { hasTopType: boolean; hasMetaType: boolean },
): string {
  if (updates.name !== undefined) doc.set("name", updates.name);
  if (updates.description !== undefined) doc.set("description", updates.description);
  if (updates.type !== undefined) {
    if (where.hasTopType || !where.hasMetaType) doc.set("type", updates.type);
    else doc.setIn(["metadata", "type"], updates.type);
  }
  // lineWidth: 0 disables re-wrapping of long scalars we didn't touch.
  return doc.toString({ lineWidth: 0 });
}

/** Reassemble a file from frontmatter text + body, reusing the original fence
 *  bytes when given (preserves CRLF / trailing-space / no-final-newline fences). */
export function joinFrontmatter(
  fmText: string | null,
  body: string,
  fences?: { openFence: string; closeFence: string },
): string {
  if (fmText == null) return body;
  const open = fences?.openFence ?? DEFAULT_FENCE;
  const close = fences?.closeFence ?? DEFAULT_FENCE;
  return `${open}${fmText}${close}${body}`;
}

/** Build fresh frontmatter for a new memory. */
export function newFrontmatter(fields: { name: string; description: string; type: MemoryType }): string {
  const doc = parseDocument("{}");
  doc.contents = doc.createNode({
    name: fields.name,
    description: fields.description,
    metadata: { type: fields.type },
  }) as typeof doc.contents;
  return doc.toString({ lineWidth: 0 });
}

// ---------- generic flat-field helpers (used by wiki pages) ----------

/** Read a single top-level scalar field from frontmatter, or null. */
export function readField(fmText: string | null, key: string): string | null {
  if (fmText == null) return null;
  const doc = parseDocument(fmText);
  if (!isMap(doc.contents)) return null;
  const v = doc.getIn([key], false);
  return v == null ? null : String(v);
}

/**
 * Update top-level scalar fields, byte-preserving untouched nodes. Returns the
 * original text unchanged when no value actually differs; refuses to rebuild a
 * non-map frontmatter (returns it untouched) so sequence/scalar content is safe.
 */
export function updateFields(
  fmText: string | null,
  updates: Record<string, string | undefined>,
): string | null {
  const entries = Object.entries(updates).filter(([, v]) => v !== undefined) as [string, string][];
  if (entries.length === 0) return fmText;
  const doc: Document = parseDocument(fmText ?? "");
  if (doc.contents == null) {
    const fresh = parseDocument("{}\n");
    fresh.contents = fresh.createNode({}) as typeof fresh.contents;
    for (const [k, v] of entries) fresh.set(k, v);
    return fresh.toString({ lineWidth: 0 });
  }
  if (!isMap(doc.contents)) return fmText; // don't destroy sequence/scalar frontmatter
  let changed = false;
  for (const [k, v] of entries) {
    const cur = doc.getIn([k], false);
    if ((cur == null ? null : String(cur)) !== v) {
      doc.set(k, v);
      changed = true;
    }
  }
  return changed ? doc.toString({ lineWidth: 0 }) : fmText;
}

/** All top-level scalar keys as a flat map (for the info popover). */
export function readAllFields(fmText: string | null, skip: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (fmText == null) return out;
  const doc = parseDocument(fmText);
  if (!isMap(doc.contents)) return out;
  for (const pair of doc.contents.items) {
    const k = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
    if (skip.has(k)) continue;
    const v = pair.value;
    out[k] = v == null ? "" : isScalar(v) ? String(v.value) : String(v);
  }
  return out;
}

/** Build fresh frontmatter for a new wiki page (flat shape per wiki/SCHEMA.md). */
export function newWikiFrontmatter(fields: {
  title: string;
  slug: string;
  wiki: string;
  updated: string;
  source: string;
}): string {
  const doc = parseDocument("{}");
  doc.contents = doc.createNode({
    title: fields.title,
    slug: fields.slug,
    wiki: fields.wiki,
    updated: fields.updated,
    source: fields.source,
  }) as typeof doc.contents;
  return doc.toString({ lineWidth: 0 });
}

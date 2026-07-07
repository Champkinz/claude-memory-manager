import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

/** Root of all Claude project folders. Overridable for tests. */
export const PROJECTS_ROOT =
  process.env.CMM_PROJECTS_ROOT ?? join(homedir(), ".claude", "projects");

/** App-owned data dir (history snapshots). Never inside memory/ dirs. */
export const APP_DATA_DIR =
  process.env.CMM_DATA_DIR ?? join(homedir(), ".claude-memory-manager");

const SLUG_RE = /^[A-Za-z0-9-]+$/;
// Memory filenames: plain markdown files, no path separators or hidden files.
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]*\.md$/;

export class PathError extends Error {}

/** Validate a project slug (folder name under PROJECTS_ROOT). */
export function assertSlug(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new PathError(`invalid project slug: ${slug}`);
  return slug;
}

/** Validate a memory file name. */
export function assertFile(file: string): string {
  if (!FILE_RE.test(file) || file.includes("..")) {
    throw new PathError(`invalid memory file name: ${file}`);
  }
  return file;
}

/** Absolute path to a project's memory dir. */
export function memoryDir(slug: string): string {
  const dir = resolve(PROJECTS_ROOT, assertSlug(slug), "memory");
  // Defense in depth: the result must stay under PROJECTS_ROOT.
  if (!dir.startsWith(resolve(PROJECTS_ROOT) + sep)) {
    throw new PathError(`path escapes projects root: ${dir}`);
  }
  return dir;
}

/** Absolute path to one memory file. */
export function memoryFile(slug: string, file: string): string {
  return join(memoryDir(slug), assertFile(file));
}

/** "-Users-dragonstone-Projects-babyjourney-mobile-app" → "/Users/dragonstone/Projects/babyjourney/mobile-app" (best effort — dashes in real dir names are ambiguous). */
export function launchPathFromSlug(slug: string): string {
  return slug.replace(/-/g, "/");
}

/**
 * Human name from a slug: last two meaningful segments, e.g.
 * "-Users-dragonstone-Projects-babyjourney-mobile-app" → "babyjourney · mobile-app".
 * Slug dashes are ambiguous (dir names may contain dashes), so this is a heuristic
 * that drops the leading /Users/<user>/Projects prefix when present.
 */
export function prettyNameFromSlug(slug: string): string {
  const parts = slug.split("-").filter(Boolean);
  // Drop leading Users/<username> and a Projects segment if present.
  let i = 0;
  if (parts[0] === "Users") i = 2;
  if (parts[i] === "Projects") i += 1;
  const tail = parts.slice(i);
  if (tail.length === 0) return slug;
  if (tail.length <= 2) return tail.join(" · ");
  // Group: first segment as namespace, rest joined by dash (best effort).
  return `${tail[0]} · ${tail.slice(1).join("-")}`;
}

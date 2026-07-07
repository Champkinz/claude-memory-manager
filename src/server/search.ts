import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { splitFrontmatter, readFields } from "./frontmatter.ts";
import { INDEX_FILE } from "./memories.ts";
import { memoryDir, prettyNameFromSlug, PROJECTS_ROOT } from "./paths.ts";
import type { SearchHit } from "../shared/types.ts";

/**
 * Cross-project search. Simple scoring: name > description > body.
 * ~80 small files — a full scan per query is instant; no index needed.
 */
export async function search(query: string, limit = 40): Promise<SearchHit[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);

  let folders: string[] = [];
  try {
    folders = await readdir(PROJECTS_ROOT);
  } catch {
    return [];
  }

  const hits: SearchHit[] = [];
  for (const slug of folders) {
    if (slug.startsWith(".")) continue;
    let dir: string;
    try {
      dir = memoryDir(slug);
    } catch {
      continue;
    }
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const file of names) {
      if (!file.endsWith(".md") || file === INDEX_FILE) continue;
      const raw = await Bun.file(join(dir, file)).text();
      const { fmText, body } = splitFrontmatter(raw);
      const fields = readFields(fmText);
      const name = fields.name ?? file.replace(/\.md$/, "");
      const description = fields.description ?? "";
      const lcName = name.toLowerCase();
      const lcDesc = description.toLowerCase();
      const lcBody = body.toLowerCase();
      const lcFile = file.toLowerCase();

      let score = 0;
      let firstBodyIdx = -1;
      let matchedAll = true;
      for (const t of terms) {
        let s = 0;
        if (lcName.includes(t)) s += 10;
        if (lcFile.includes(t)) s += 6;
        if (lcDesc.includes(t)) s += 5;
        const bi = lcBody.indexOf(t);
        if (bi !== -1) {
          s += 2;
          if (firstBodyIdx === -1 || bi < firstBodyIdx) firstBodyIdx = bi;
        }
        if (s === 0) {
          matchedAll = false;
          break;
        }
        score += s;
      }
      if (!matchedAll) continue;

      let excerpt = "";
      if (firstBodyIdx !== -1 && score < 15) {
        const start = Math.max(0, firstBodyIdx - 40);
        excerpt =
          (start > 0 ? "…" : "") +
          body.slice(start, firstBodyIdx + 90).replace(/\s+/g, " ").trim() +
          "…";
      }
      hits.push({
        slug,
        prettyName: prettyNameFromSlug(slug),
        file,
        name,
        description,
        type: fields.type,
        excerpt,
        score,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

import { beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

// Point the modules at a scratch fixture tree BEFORE importing them.
const FIXTURE_ROOT = join(import.meta.dir, "..", "..", ".test-fixtures", "projects");
const DATA_DIR = join(import.meta.dir, "..", "..", ".test-fixtures", "appdata");
process.env.CMM_PROJECTS_ROOT = FIXTURE_ROOT;
process.env.CMM_DATA_DIR = DATA_DIR;

const {
  addToIndex,
  ConflictError,
  createMemory,
  deleteMemory,
  listMemories,
  listProjects,
  readMemory,
  saveMemory,
} = await import("./memories.ts");
const { listHistory } = await import("./history.ts");
const { assertFile, PathError } = await import("./paths.ts");

const SLUG = "-Users-test-my-app";
const DIR = join(FIXTURE_ROOT, SLUG, "memory");

const FACT = `---
name: sample-fact
description: A sample fact
metadata:
  node_type: memory
  type: project
  originSessionId: abc123
---
Body of the fact.

**Why:** because.
`;

const INDEX = `# Project Memory

## Facts
- [sample-fact](project_sample.md) — A sample fact
- [other](other_fact.md) — another one
`;

beforeEach(async () => {
  await rm(join(import.meta.dir, "..", "..", ".test-fixtures"), { recursive: true, force: true });
  await mkdir(DIR, { recursive: true });
  await Bun.write(join(DIR, "project_sample.md"), FACT);
  await Bun.write(join(DIR, "other_fact.md"), "---\nname: other\ndescription: another one\ntype: feedback\n---\nOther body.\n");
  await Bun.write(join(DIR, "orphan_fact.md"), "---\nname: orphan\ndescription: not indexed\ntype: user\n---\nOrphan body.\n");
  await Bun.write(join(DIR, "MEMORY.md"), INDEX);
});

describe("listing", () => {
  test("listProjects counts facts and orphans", async () => {
    const projects = await listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]!.factCount).toBe(3);
    expect(projects[0]!.orphanCount).toBe(1);
    expect(projects[0]!.hasIndex).toBe(true);
  });

  test("listMemories parses fields and flags orphans", async () => {
    const memories = await listMemories(SLUG);
    expect(memories).toHaveLength(3);
    const orphan = memories.find((m) => m.file === "orphan_fact.md")!;
    expect(orphan.orphan).toBe(true);
    const sample = memories.find((m) => m.file === "project_sample.md")!;
    expect(sample.type).toBe("project");
    expect(sample.name).toBe("sample-fact");
  });
});

describe("saveMemory", () => {
  test("body edit preserves frontmatter byte-for-byte", async () => {
    const doc = await readMemory(SLUG, "project_sample.md");
    await saveMemory(SLUG, "project_sample.md", {
      body: doc.body + "\nNew line.\n",
      baseMtimeMs: doc.mtimeMs,
    });
    const raw = await Bun.file(join(DIR, "project_sample.md")).text();
    expect(raw.startsWith(FACT.slice(0, FACT.indexOf("---\nBody") + 4))).toBe(true);
    expect(raw).toContain("originSessionId: abc123");
    expect(raw).toContain("New line.");
  });

  test("identical save is a noop (no rewrite, no history)", async () => {
    const doc = await readMemory(SLUG, "project_sample.md");
    const result = await saveMemory(SLUG, "project_sample.md", {
      body: doc.body,
      fields: { name: doc.fields.name!, description: doc.fields.description! },
      baseMtimeMs: doc.mtimeMs,
    });
    expect(result.noop).toBe(true);
    expect(await listHistory(SLUG, "project_sample.md")).toHaveLength(0);
  });

  test("stale baseHash raises ConflictError with current doc", async () => {
    const doc = await readMemory(SLUG, "project_sample.md");
    // External writer changes the file (possibly within the same ms — the
    // content hash catches what mtime granularity can miss).
    await Bun.write(join(DIR, "project_sample.md"), FACT + "\nexternal edit\n");
    expect(
      saveMemory(SLUG, "project_sample.md", {
        body: "mine",
        baseMtimeMs: doc.mtimeMs,
        baseHash: doc.hash,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("content-preserving touch does not conflict when hash matches", async () => {
    const doc = await readMemory(SLUG, "project_sample.md");
    // Rewrite identical content — mtime moves, content doesn't.
    await Bun.write(join(DIR, "project_sample.md"), FACT);
    const result = await saveMemory(SLUG, "project_sample.md", {
      body: doc.body + "\nappended\n",
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
    });
    expect(result.noop).toBe(false);
    const raw = await Bun.file(join(DIR, "project_sample.md")).text();
    expect(raw).toContain("appended");
  });

  test("description edit syncs the MEMORY.md index line, leaving structure alone", async () => {
    const doc = await readMemory(SLUG, "project_sample.md");
    await saveMemory(SLUG, "project_sample.md", {
      body: doc.body,
      fields: { description: "A better description" },
      baseMtimeMs: doc.mtimeMs,
    });
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).toContain("- [sample-fact](project_sample.md) — A better description");
    expect(index).toContain("# Project Memory");
    expect(index).toContain("## Facts");
    expect(index).toContain("- [other](other_fact.md) — another one");
  });

  test("save snapshots previous version to app-owned history", async () => {
    const doc = await readMemory(SLUG, "project_sample.md");
    await saveMemory(SLUG, "project_sample.md", { body: "changed\n", baseMtimeMs: doc.mtimeMs });
    const history = await listHistory(SLUG, "project_sample.md");
    expect(history).toHaveLength(1);
  });

  test("raw save writes verbatim", async () => {
    const doc = await readMemory(SLUG, "project_sample.md");
    const raw = "---\ntotally: custom\n---\nhand-written\n";
    await saveMemory(SLUG, "project_sample.md", { body: "", raw, baseMtimeMs: doc.mtimeMs });
    expect(await Bun.file(join(DIR, "project_sample.md")).text()).toBe(raw);
  });
});

describe("create / delete / index", () => {
  test("createMemory writes templated file and appends index line", async () => {
    const { file } = await createMemory({
      slug: SLUG,
      name: "New Fact",
      description: "fresh",
      type: "feedback",
      body: "Some body.\n\n**Why:** reasons.\n",
    });
    expect(file).toBe("feedback_new_fact.md");
    const doc = await readMemory(SLUG, file);
    expect(doc.fields.type).toBe("feedback");
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).toContain(`- [New Fact](${file}) — fresh`);
  });

  test("createMemory avoids filename collisions", async () => {
    const first = await createMemory({ slug: SLUG, name: "Dup", description: "", type: "user", body: "" });
    const second = await createMemory({ slug: SLUG, name: "Dup", description: "", type: "user", body: "" });
    expect(first.file).not.toBe(second.file);
  });

  test("deleteMemory removes file, index line, and snapshots content", async () => {
    await deleteMemory(SLUG, "other_fact.md");
    expect(await Bun.file(join(DIR, "other_fact.md")).exists()).toBe(false);
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).not.toContain("other_fact.md");
    expect(await listHistory(SLUG, "other_fact.md")).toHaveLength(1);
  });

  test("deleting MEMORY.md is refused", async () => {
    expect(deleteMemory(SLUG, "MEMORY.md")).rejects.toBeInstanceOf(PathError);
  });

  test("addToIndex fixes an orphan", async () => {
    await addToIndex(SLUG, "orphan_fact.md");
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).toContain("- [orphan](orphan_fact.md) — not indexed");
    const memories = await listMemories(SLUG);
    expect(memories.find((m) => m.file === "orphan_fact.md")!.orphan).toBe(false);
  });
});

describe("path safety", () => {
  test("rejects traversal and non-md files", () => {
    expect(() => assertFile("../evil.md")).toThrow();
    expect(() => assertFile("evil.txt")).toThrow();
    expect(() => assertFile(".hidden.md")).toThrow();
    expect(() => assertFile("sub/dir.md")).toThrow();
    expect(readMemory("-ok-slug/..", "x.md")).rejects.toBeInstanceOf(PathError);
  });
});

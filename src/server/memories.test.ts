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
  NotFoundError,
  listMemories,
  listProjects,
  readMemory,
  saveMemory,
  undoDelete,
} = await import("./memories.ts");
const { listHistory, snapshot } = await import("./history.ts");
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

  test("listProjects includes a wiki-only project (no memory files)", async () => {
    const wikiOnly = "-Users-test-wiki-only";
    await mkdir(join(FIXTURE_ROOT, wikiOnly, "wiki", "coop"), { recursive: true });
    await Bun.write(join(FIXTURE_ROOT, wikiOnly, "wiki", "coop", "index.md"), "---\ntitle: i\nslug: index\nwiki: coop\n---\nx\n");
    const projects = await listProjects();
    const p = projects.find((x) => x.slug === wikiOnly);
    expect(p).toBeDefined();
    expect(p!.factCount).toBe(0);
    expect(p!.wikiSubjects).toBe(1);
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
    await saveMemory(SLUG, "project_sample.md", { body: "changed\n", baseMtimeMs: doc.mtimeMs, baseHash: doc.hash });
    const history = await listHistory(SLUG, "project_sample.md");
    expect(history).toHaveLength(1);
  });

  test("rapid snapshots in the same millisecond don't overwrite each other", async () => {
    // Sequential quick saves land in one ms; the id-bump keeps all three.
    await snapshot(SLUG, "project_sample.md", "version A");
    await snapshot(SLUG, "project_sample.md", "version B");
    await snapshot(SLUG, "project_sample.md", "version C");
    const history = await listHistory(SLUG, "project_sample.md");
    expect(history.length).toBe(3);
  });

  test("CRLF fact file keeps its line endings on save (no mixed EOL)", async () => {
    const crlf = "---\r\nname: crlf-fact\r\ndescription: d\r\nmetadata:\r\n  type: project\r\n---\r\nOriginal body.\r\n";
    await Bun.write(join(DIR, "project_sample.md"), crlf);
    const doc = await readMemory(SLUG, "project_sample.md");
    await saveMemory(SLUG, "project_sample.md", {
      body: doc.body + "Added line.\n",
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
    });
    const raw = await Bun.file(join(DIR, "project_sample.md")).text();
    expect(raw.startsWith("---\r\nname: crlf-fact\r\n")).toBe(true); // fences stayed CRLF
    expect(raw).not.toMatch(/---\n/); // no LF-only fence introduced
    expect(raw).toContain("Added line.");
  });

  test("no-op save on a CRLF file does not rewrite it", async () => {
    const crlf = "---\r\nname: x\r\ndescription: d\r\ntype: feedback\r\n---\r\nBody.\r\n";
    await Bun.write(join(DIR, "project_sample.md"), crlf);
    const doc = await readMemory(SLUG, "project_sample.md");
    const res = await saveMemory(SLUG, "project_sample.md", {
      body: doc.body,
      fields: { name: doc.fields.name!, description: doc.fields.description!, type: doc.fields.type! },
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
    });
    expect(res.noop).toBe(true);
    expect(await Bun.file(join(DIR, "project_sample.md")).text()).toBe(crlf);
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

  test("createMemory rejects a path-traversal type (no arbitrary-file write)", async () => {
    const evil = join(FIXTURE_ROOT, "..", "PWNED_x.md");
    expect(
      createMemory({
        slug: SLUG,
        name: "x",
        // @ts-expect-error deliberately invalid type to exercise the guard
        type: "../../../PWNED",
        description: "",
        body: "malicious",
      }),
    ).rejects.toThrow();
    expect(await Bun.file(evil).exists()).toBe(false);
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

  test("undoDelete restores the file content and its index line", async () => {
    const before = await Bun.file(join(DIR, "other_fact.md")).text();
    await deleteMemory(SLUG, "other_fact.md");
    expect(await Bun.file(join(DIR, "other_fact.md")).exists()).toBe(false);

    await undoDelete(SLUG, "other_fact.md");
    expect(await Bun.file(join(DIR, "other_fact.md")).text()).toBe(before);
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).toContain("- [other](other_fact.md) — another one");
    const memories = await listMemories(SLUG);
    expect(memories.find((m) => m.file === "other_fact.md")).toBeDefined();
  });

  test("undoDelete without history throws", async () => {
    expect(undoDelete(SLUG, "never_existed.md")).rejects.toBeInstanceOf(NotFoundError);
  });

  test("addToIndex fixes an orphan", async () => {
    await addToIndex(SLUG, "orphan_fact.md");
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).toContain("- [orphan](orphan_fact.md) — not indexed");
    const memories = await listMemories(SLUG);
    expect(memories.find((m) => m.file === "orphan_fact.md")!.orphan).toBe(false);
  });

  test("delete preserves hand-written prose that merely mentions the file", async () => {
    const prose = `# Project Memory

See the setup in (other_fact.md) for details.

## Facts
- [sample-fact](project_sample.md) — A sample fact
- [other](other_fact.md) — another one
`;
    await Bun.write(join(DIR, "MEMORY.md"), prose);
    await deleteMemory(SLUG, "other_fact.md");
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    // The bullet line is gone…
    expect(index).not.toContain("- [other](other_fact.md)");
    // …but the hand-written prose sentence survives.
    expect(index).toContain("See the setup in (other_fact.md) for details.");
  });

  test("description edit targets the bullet, not a preceding prose mention", async () => {
    const prose = `# Project Memory

Related: see (project_sample.md) which explains the setup.

- [sample-fact](project_sample.md) — A sample fact
`;
    await Bun.write(join(DIR, "MEMORY.md"), prose);
    const doc = await readMemory(SLUG, "project_sample.md");
    await saveMemory(SLUG, "project_sample.md", {
      body: doc.body,
      fields: { description: "New description" },
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
    });
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).toContain("Related: see (project_sample.md) which explains the setup.");
    expect(index).toContain("- [sample-fact](project_sample.md) — New description");
  });

  test("index sync does not confuse a file whose name is a substring of another", async () => {
    await Bun.write(join(DIR, "note.md"), "---\nname: note\ndescription: n\ntype: user\n---\nb\n");
    await Bun.write(join(DIR, "big-note.md"), "---\nname: big\ndescription: b\ntype: user\n---\nb\n");
    await Bun.write(
      join(DIR, "MEMORY.md"),
      "# I\n- [note](note.md) — n\n- [big](big-note.md) — b\n",
    );
    await deleteMemory(SLUG, "note.md");
    const index = await Bun.file(join(DIR, "MEMORY.md")).text();
    expect(index).not.toContain("(note.md)");
    expect(index).toContain("- [big](big-note.md) — b"); // unaffected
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

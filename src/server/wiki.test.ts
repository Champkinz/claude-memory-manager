import { beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const FIXTURE_ROOT = join(import.meta.dir, "..", "..", ".test-fixtures", "projects");
const DATA_DIR = join(import.meta.dir, "..", "..", ".test-fixtures", "appdata");
process.env.CMM_PROJECTS_ROOT = FIXTURE_ROOT;
process.env.CMM_DATA_DIR = DATA_DIR;

const {
  createWikiPage,
  createWikiSubject,
  deleteWikiPage,
  listWiki,
  listWikiPages,
  readWikiDoc,
  saveWikiDoc,
  undoDeleteWikiPage,
} = await import("./wiki.ts");
const { ConflictError, NotFoundError } = await import("./memories.ts");
const { PathError } = await import("./paths.ts");

const SLUG = "-Users-test-my-app";
const WDIR = join(FIXTURE_ROOT, SLUG, "wiki");

const SCHEMA = "# Wiki Schema\n\nConventions for the wikis.\n";
const INDEX = `---
title: "Coop Wiki — Index"
slug: index
wiki: coop
updated: 2026-06-23
source: "cross-repo investigation"
---
# Coop Wiki — Index

Start at [[overview]].
`;
const OVERVIEW = `---
title: "Overview"
slug: overview
wiki: coop
updated: 2026-06-23
source: "investigation"
---
Coop is the Swedish grocery co-op. See [[data-model]].
`;

beforeEach(async () => {
  await rm(join(import.meta.dir, "..", "..", ".test-fixtures"), { recursive: true, force: true });
  await mkdir(join(WDIR, "coop"), { recursive: true });
  await Bun.write(join(WDIR, "SCHEMA.md"), SCHEMA);
  await Bun.write(join(WDIR, "coop", "index.md"), INDEX);
  await Bun.write(join(WDIR, "coop", "overview.md"), OVERVIEW);
});

describe("listing", () => {
  test("listWiki reports subjects + schema", async () => {
    const o = await listWiki(SLUG);
    expect(o.hasSchema).toBe(true);
    expect(o.subjects).toHaveLength(1);
    expect(o.subjects[0]!.subject).toBe("coop");
    expect(o.subjects[0]!.pageCount).toBe(2);
  });

  test("listWikiPages puts index first and parses titles", async () => {
    const pages = await listWikiPages(SLUG, "coop");
    expect(pages[0]!.file).toBe("index.md");
    expect(pages[0]!.isIndex).toBe(true);
    const ov = pages.find((p) => p.file === "overview.md")!;
    expect(ov.title).toBe("Overview");
    expect(ov.pageSlug).toBe("overview");
    expect(ov.updated).toBe("2026-06-23");
  });
});

describe("read", () => {
  test("page exposes flat fields; schema/index are source", async () => {
    const ov = await readWikiDoc(SLUG, "coop", "overview.md");
    expect(ov.fields.title).toBe("Overview");
    expect(ov.fields.wiki).toBe("coop");
    expect(ov.isSource).toBe(false);
    const idx = await readWikiDoc(SLUG, "coop", "index.md");
    expect(idx.isSource).toBe(true); // catalog edited as source
    const schema = await readWikiDoc(SLUG, "", "SCHEMA.md");
    expect(schema.isSource).toBe(true);
    expect(schema.body).toBe(SCHEMA);
  });
});

describe("save", () => {
  test("body edit preserves frontmatter and bumps updated", async () => {
    const doc = await readWikiDoc(SLUG, "coop", "overview.md");
    await saveWikiDoc(SLUG, "coop", "overview.md", {
      body: doc.body + "\nMore detail.\n",
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
      today: "2026-07-08",
    });
    const raw = await Bun.file(join(WDIR, "coop", "overview.md")).text();
    expect(raw).toContain('title: "Overview"'); // untouched, quotes preserved
    expect(raw).toContain("slug: overview");
    expect(raw).toContain('source: "investigation"'); // untouched, quote style preserved
    expect(raw).toContain("updated: 2026-07-08"); // bumped
    expect(raw).toContain("More detail.");
  });

  test("identical save is a noop and does not bump updated", async () => {
    const doc = await readWikiDoc(SLUG, "coop", "overview.md");
    const res = await saveWikiDoc(SLUG, "coop", "overview.md", {
      body: doc.body,
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
      today: "2026-07-08",
    });
    expect(res.noop).toBe(true);
    expect(await Bun.file(join(WDIR, "coop", "overview.md")).text()).toBe(OVERVIEW);
  });

  test("title edit bumps updated even if body unchanged", async () => {
    const doc = await readWikiDoc(SLUG, "coop", "overview.md");
    await saveWikiDoc(SLUG, "coop", "overview.md", {
      body: doc.body,
      fields: { title: "Coop Overview" },
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
      today: "2026-07-08",
    });
    const raw = await Bun.file(join(WDIR, "coop", "overview.md")).text();
    expect(raw).toContain('title: "Coop Overview"'); // quote style preserved
    expect(raw).toContain("updated: 2026-07-08");
  });

  test("stale baseHash conflicts", async () => {
    const doc = await readWikiDoc(SLUG, "coop", "overview.md");
    await Bun.write(join(WDIR, "coop", "overview.md"), OVERVIEW + "\nexternal\n");
    expect(
      saveWikiDoc(SLUG, "coop", "overview.md", { body: "mine", baseMtimeMs: doc.mtimeMs, baseHash: doc.hash }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("SCHEMA.md saves verbatim as source", async () => {
    const doc = await readWikiDoc(SLUG, "", "SCHEMA.md");
    const next = SCHEMA + "\nNew rule.\n";
    await saveWikiDoc(SLUG, "", "SCHEMA.md", { body: "", raw: next, baseMtimeMs: doc.mtimeMs, baseHash: doc.hash });
    expect(await Bun.file(join(WDIR, "SCHEMA.md")).text()).toBe(next);
  });

  test("body-only edit of a page missing a source field does not inject an empty one", async () => {
    // A page authored without `source:` (e.g. by a Claude session).
    const noSource = "---\ntitle: Nofields\nslug: nofields\nwiki: coop\n---\nBody.\n";
    await Bun.write(join(WDIR, "coop", "nofields.md"), noSource);
    const doc = await readWikiDoc(SLUG, "coop", "nofields.md");
    expect(doc.fields.source).toBeNull();
    await saveWikiDoc(SLUG, "coop", "nofields.md", {
      body: doc.body + "More.\n",
      fields: { title: doc.fields.title ?? "", source: "" }, // client sends "" for the absent field
      baseMtimeMs: doc.mtimeMs,
      baseHash: doc.hash,
      today: "2026-07-08",
    });
    const raw = await Bun.file(join(WDIR, "coop", "nofields.md")).text();
    expect(raw).not.toContain('source:'); // no spurious empty field injected
    expect(raw).toContain("More.");
    expect(raw).toContain("updated: 2026-07-08"); // body change still bumps updated
  });
});

describe("history key isolation", () => {
  test("root SCHEMA.md history never collides with a subject named 'root'", async () => {
    const { wikiHistory } = await import("./wiki.ts");
    // A real subject literally named "root" with a page — allowed by assertSubject.
    await createWikiSubject({ slug: SLUG, subject: "root", today: "2026-07-08" });
    const { file } = await createWikiPage({ slug: SLUG, subject: "root", title: "Schema", body: "x\n", today: "2026-07-08" });

    // Save the root page and the wiki-root SCHEMA.md each once.
    const rp = await readWikiDoc(SLUG, "root", file);
    await saveWikiDoc(SLUG, "root", file, { body: rp.body + "page edit\n", baseMtimeMs: rp.mtimeMs, baseHash: rp.hash, today: "2026-07-08" });
    const sc = await readWikiDoc(SLUG, "", "SCHEMA.md");
    await saveWikiDoc(SLUG, "", "SCHEMA.md", { body: "", raw: SCHEMA + "edit\n", baseMtimeMs: sc.mtimeMs, baseHash: sc.hash });

    const schemaHist = await wikiHistory(SLUG, "", "SCHEMA.md");
    const pageHist = await wikiHistory(SLUG, "root", file);
    // Each has exactly its own single snapshot — no intermixing.
    expect(schemaHist).toHaveLength(1);
    expect(pageHist).toHaveLength(1);
  });
});

describe("create / delete / undo", () => {
  test("createWikiPage scaffolds a page with flat frontmatter", async () => {
    const { file } = await createWikiPage({
      slug: SLUG, subject: "coop", title: "Data Model", source: "code", body: "Firestore shape.\n", today: "2026-07-08",
    });
    expect(file).toBe("data-model.md");
    const doc = await readWikiDoc(SLUG, "coop", file);
    expect(doc.fields.title).toBe("Data Model");
    expect(doc.fields.wiki).toBe("coop");
    expect(doc.fields.updated).toBe("2026-07-08");
    expect(doc.body).toContain("Firestore shape.");
  });

  test("createWikiSubject scaffolds an index.md", async () => {
    const { subject } = await createWikiSubject({ slug: SLUG, subject: "partners", today: "2026-07-08" });
    expect(subject).toBe("partners");
    const idx = await readWikiDoc(SLUG, "partners", "index.md");
    expect(idx.raw).toContain("wiki: partners");
  });

  test("createWikiSubject refuses an existing subject", async () => {
    expect(createWikiSubject({ slug: SLUG, subject: "coop" })).rejects.toBeInstanceOf(PathError);
  });

  test("delete a page then undo restores it", async () => {
    const before = await Bun.file(join(WDIR, "coop", "overview.md")).text();
    await deleteWikiPage(SLUG, "coop", "overview.md");
    expect(await Bun.file(join(WDIR, "coop", "overview.md")).exists()).toBe(false);
    await undoDeleteWikiPage(SLUG, "coop", "overview.md");
    expect(await Bun.file(join(WDIR, "coop", "overview.md")).text()).toBe(before);
  });

  test("refuses to delete SCHEMA.md and index.md", async () => {
    expect(deleteWikiPage(SLUG, "", "SCHEMA.md")).rejects.toBeInstanceOf(PathError);
    expect(deleteWikiPage(SLUG, "coop", "index.md")).rejects.toBeInstanceOf(PathError);
  });

  test("undo without history throws", async () => {
    expect(undoDeleteWikiPage(SLUG, "coop", "ghost.md")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("path safety", () => {
  test("rejects traversal subjects and files", async () => {
    expect(readWikiDoc(SLUG, "../../etc", "x.md")).rejects.toBeInstanceOf(PathError);
    expect(readWikiDoc(SLUG, "coop", "../../../evil.md")).rejects.toBeInstanceOf(PathError);
  });
});

// Read-only harness over the REAL coop wiki (skips cleanly if absent, e.g. CI).
describe("round-trip over real wiki pages", () => {
  test("split+join is byte-identical; re-applying current fields changes nothing", async () => {
    const { readdir } = await import("node:fs/promises");
    const { homedir } = await import("node:os");
    const { splitFrontmatter, joinFrontmatter, updateFields, readField } = await import("./frontmatter.ts");
    const real = join(
      homedir(),
      ".claude/projects/-Users-dragonstone-Projects-babyjourney-backoffice/wiki/coop",
    );
    let files: string[];
    try {
      files = (await readdir(real)).filter((f) => f.endsWith(".md"));
    } catch {
      console.log("(no real coop wiki on this machine — skipping)");
      return;
    }
    let checked = 0;
    for (const f of files) {
      const raw = await Bun.file(join(real, f)).text();
      const split = splitFrontmatter(raw);
      expect(joinFrontmatter(split.fmText, split.body, split)).toBe(raw);
      // Re-applying the current title/source must be a byte-level no-op.
      const same = updateFields(split.fmText, {
        title: readField(split.fmText, "title") ?? undefined,
        source: readField(split.fmText, "source") ?? undefined,
      });
      expect(same).toBe(split.fmText);
      checked++;
    }
    console.log(`wiki round-trip checked ${checked} real coop pages`);
  });
});

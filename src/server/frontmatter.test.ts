import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  joinFrontmatter,
  newFrontmatter,
  readFields,
  splitFrontmatter,
  updateFrontmatter,
} from "./frontmatter.ts";

// ---------- unit: split/join ----------

describe("splitFrontmatter", () => {
  test("file without frontmatter is all body", () => {
    const raw = "# Hello\n\nworld\n";
    const { fmText, body } = splitFrontmatter(raw);
    expect(fmText).toBeNull();
    expect(body).toBe(raw);
  });

  test("basic frontmatter split + join is byte-identical", () => {
    const raw = "---\nname: x\ntype: feedback\n---\nBody line.\n";
    const { fmText, body } = splitFrontmatter(raw);
    expect(fmText).toBe("name: x\ntype: feedback\n");
    expect(body).toBe("Body line.\n");
    expect(joinFrontmatter(fmText, body)).toBe(raw);
  });

  test("--- inside body is not a closing fence for a fenceless file", () => {
    const raw = "intro\n---\nmore\n";
    const { fmText } = splitFrontmatter(raw);
    expect(fmText).toBeNull();
  });

  test("unclosed fence treats whole file as body", () => {
    const raw = "---\nname: x\nno closing fence\n";
    const { fmText, body } = splitFrontmatter(raw);
    expect(fmText).toBeNull();
    expect(body).toBe(raw);
  });

  test("CRLF file round-trips byte-identically via preserved fences", () => {
    const raw = "---\r\nname: x\r\ntype: feedback\r\n---\r\nBody line.\r\n";
    const split = splitFrontmatter(raw);
    expect(split.openFence).toBe("---\r\n");
    expect(split.closeFence).toBe("---\r\n");
    expect(joinFrontmatter(split.fmText, split.body, split)).toBe(raw);
  });

  test("closing fence with trailing space and no final newline is preserved", () => {
    const raw = "---\nname: x\n--- ";
    const split = splitFrontmatter(raw);
    expect(split.closeFence).toBe("--- ");
    expect(joinFrontmatter(split.fmText, split.body, split)).toBe(raw);
  });
});

// ---------- unit: readFields tolerates both layouts ----------

describe("readFields", () => {
  test("top-level type", () => {
    const f = readFields("name: a\ndescription: b\ntype: feedback\n");
    expect(f.type).toBe("feedback");
    expect(f.name).toBe("a");
  });

  test("nested metadata.type + extras flattened", () => {
    const f = readFields(
      "name: a\ndescription: b\nmetadata: \n  node_type: memory\n  type: project\n  originSessionId: abc\n",
    );
    expect(f.type).toBe("project");
    expect(f.extraFields["metadata.node_type"]).toBe("memory");
    expect(f.extraFields["metadata.originSessionId"]).toBe("abc");
    expect(f.extraFields["metadata.type"]).toBeUndefined();
  });
});

// ---------- unit: updateFrontmatter ----------

describe("updateFrontmatter", () => {
  const nested =
    'name: old-name\ndescription: "old desc"\nmetadata: \n  node_type: memory\n  type: project\n  originSessionId: 2c93087a\n';

  test("no-op updates return the identical string", () => {
    expect(updateFrontmatter(nested, {})).toBe(nested);
    expect(updateFrontmatter(nested, { name: "old-name" })).toBe(nested);
    expect(updateFrontmatter(nested, { type: "project" })).toBe(nested);
  });

  test("type is written where it lives (nested)", () => {
    const out = updateFrontmatter(nested, { type: "reference" })!;
    const f = readFields(out);
    expect(f.type).toBe("reference");
    expect(out).not.toContain("\ntype:"); // no new top-level key
    expect(f.extraFields["metadata.originSessionId"]).toBe("2c93087a");
  });

  test("name change preserves unknown fields and key order", () => {
    const out = updateFrontmatter(nested, { name: "new-name" })!;
    expect(out.indexOf("name:")).toBeLessThan(out.indexOf("description:"));
    expect(out).toContain("originSessionId: 2c93087a");
    expect(readFields(out).name).toBe("new-name");
  });

  test("top-level type stays top-level", () => {
    const fm = "name: a\ndescription: b\ntype: feedback\noriginSessionId: xyz\n";
    const out = updateFrontmatter(fm, { type: "user" })!;
    expect(out).toContain("type: user");
    expect(out).toContain("originSessionId: xyz");
  });

  test("creating frontmatter fields on a file that has none", () => {
    const out = updateFrontmatter(null, { name: "n", description: "d", type: "user" })!;
    const f = readFields(out);
    expect(f.name).toBe("n");
    expect(f.type).toBe("user");
  });

  test("field edit never discards sequence/scalar frontmatter", () => {
    // A YAML sequence as frontmatter must be left untouched, not rebuilt as {}.
    expect(updateFrontmatter("- item1\n- item2\n", { name: "n" })).toBe("- item1\n- item2\n");
    expect(updateFrontmatter("just a scalar\n", { description: "d" })).toBe("just a scalar\n");
  });
});

describe("newFrontmatter", () => {
  test("produces the current nested-metadata convention", () => {
    const fm = newFrontmatter({ name: "x", description: "y", type: "reference" });
    const f = readFields(fm);
    expect(f.name).toBe("x");
    expect(f.type).toBe("reference");
    expect(fm).toContain("metadata:");
  });
});

// ---------- integration: byte-exact round-trip over ALL real memory files ----------
// Read-only: nothing in ~/.claude is written. Skips cleanly when absent (CI).

const REAL_ROOT = join(homedir(), ".claude", "projects");

async function realFactFiles(): Promise<string[]> {
  const out: string[] = [];
  let folders: string[] = [];
  try {
    folders = await readdir(REAL_ROOT);
  } catch {
    return out;
  }
  for (const slug of folders) {
    const dir = join(REAL_ROOT, slug, "memory");
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (n.endsWith(".md")) out.push(join(dir, n));
    }
  }
  return out;
}

describe("round-trip harness over real memory files", () => {
  test("split+join is byte-identical and no-op field updates change nothing", async () => {
    const files = await realFactFiles();
    let checked = 0;
    for (const path of files) {
      const raw = await Bun.file(path).text();
      const { fmText, body } = splitFrontmatter(raw);
      expect(joinFrontmatter(fmText, body)).toBe(raw);
      if (fmText !== null) {
        const fields = readFields(fmText);
        // Re-applying current values must be a byte-level no-op.
        const same = updateFrontmatter(fmText, {
          name: fields.name ?? undefined,
          description: fields.description ?? undefined,
          type: fields.type ?? undefined,
        });
        expect(same).toBe(fmText);
      }
      checked++;
    }
    console.log(`round-trip checked ${checked} real files`);
  });

  test("editing description preserves every other byte region", async () => {
    const files = await realFactFiles();
    for (const path of files) {
      const raw = await Bun.file(path).text();
      const { fmText } = splitFrontmatter(raw);
      if (fmText === null) continue;
      const before = readFields(fmText);
      if (before.description === null) continue;
      const out = updateFrontmatter(fmText, { description: before.description + " EDITED" })!;
      const after = readFields(out);
      expect(after.description).toBe(before.description + " EDITED");
      expect(after.name).toBe(before.name);
      expect(after.type).toBe(before.type);
      // All unknown fields survive.
      expect(after.extraFields).toEqual(before.extraFields);
    }
  });
});

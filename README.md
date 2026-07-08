# Claude Memory Manager

A local web app to browse, edit, and manage Claude's file-based memories across
every project — the facts living under `~/.claude/projects/<slug>/memory/`.

![status](https://img.shields.io/badge/runtime-bun-f9f1e1) ![local](https://img.shields.io/badge/network-127.0.0.1_only-c05b34)

## Run

```sh
bun install
bun start          # http://127.0.0.1:4747
```

`bun run dev` runs the same server with `--hot`. Port via `CMM_PORT`.

## What it does

- **Three-pane shell** — project rail (fact counts, orphan dots) → memory list
  (type chips, filters) → editor. Panes resizable, widths persisted.
- **Notion-style WYSIWYG editing** (MDXEditor v4) with a serif/sans reading
  toggle, slim toolbar, and a raw-file escape hatch. `MEMORY.md` indexes are
  deliberately edited as plain text.
- **`[[wikilinks]]`** render as clickable chips with hover previews; typing
  `[[target]]` converts live and round-trips to disk correctly.
- **⌘K palette** — fuzzy cross-project search (name > filename > description > body),
  grouped by project.
- **Create / delete / edit** memories; the matching `MEMORY.md` index line is
  appended / removed / kept in sync automatically (targeted single-line edits —
  the hand-written index structure is never regenerated). Delete shows an
  **Undo** toast that restores the file and its index line from history.
- **Subject wikis** — the `wiki/<subject>/` multi-page knowledge bases (Karpathy
  LLM-Wiki pattern) show as a **Wikis** section in the list, one collapsible group
  per subject with `index.md` pinned and `SCHEMA.md` at the root. Pages edit in the
  same WYSIWYG editor (flat `title/slug/wiki/updated/source` frontmatter; `updated`
  auto-bumped on save); `SCHEMA.md`/`index.md` edit as source. `[[slug]]` links
  resolve to pages within the same subject. Create page/subject, delete + undo.
  Wiki-only projects (no `memory/`) still appear in the rail.
- **Orphan detection** — facts missing from their index get a badge and a
  one-click "add to index".
- **Live sync** — chokidar watches the memory dirs and pushes SSE events; when a
  Claude session writes a file you have open, a clean editor reloads silently and
  a dirty one shows a conflict banner (*load theirs / keep mine*).
- **History** — every save snapshots the previous version to
  `~/.claude-memory-manager/history/` (last 20 per file), restorable from the
  editor. Never writes inside the memory dirs themselves.

## Data-safety guarantees

The app's core invariant: **it never reformats or loses content you didn't edit.**

- Frontmatter is parsed with `yaml`'s Document API — key order, quoting,
  comments, and unknown fields (`originSessionId`, nested `metadata`, …) survive
  byte-for-byte. Both `type:` layouts found in real files (top-level and
  `metadata.type`) are read and written in place.
- Body and frontmatter are split byte-preservingly; an unedited file is
  **never rewritten** (no-op guard), verified by a test harness that round-trips
  every real memory file on this machine.
- Saves are atomic (tmp + rename) and optimistic-concurrency-checked via sha256
  content hash (mtime as fallback) — a concurrent Claude-session write can't be
  silently clobbered.
- The server binds `127.0.0.1` only, path-validates every slug/filename, and
  refuses to delete `MEMORY.md`.

## Layout

```
src/
  server/          Bun.serve: SPA + JSON API in one process
    paths.ts       roots + slug/file validation
    frontmatter.ts lossless YAML round-trip
    memories.ts    list/read/save/create/delete + index sync
    wiki.ts        subject wikis: list/read/save/create/delete/undo
    history.ts     app-owned last-N snapshots (memory + wiki)
    watch.ts       chokidar → SSE
    search.ts      cross-project scan + scoring
  app/             React 19 SPA (bundled by Bun HTML imports)
    wikilink.tsx   MDXEditor plugin: [[wikilink]] chips
    components/    EditorPane, MemoryList, ProjectRail, CommandPalette, …
  shared/types.ts  API contract
```

Design spec: `docs/superpowers/specs/2026-07-07-claude-memory-manager-design.md`.

## Tests

```sh
bun test           # unit + integration, incl. the real-file round-trip harness
bunx tsc --noEmit
```

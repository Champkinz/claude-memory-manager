# Claude Memory Manager — Design

**Date:** 2026-07-07 · **Status:** Approved (scope, editor style, and stack chosen by user)

## Purpose

A local web app to browse, view, edit, create, and delete the Claude file-based
memories living under `~/.claude/projects/<slug>/memory/` — across all projects —
with a genuinely great UI. Single user, localhost only.

## The data (surveyed 2026-07-07)

- 17 projects with a `memory/` dir (15 non-empty), **78 fact files** + per-project `MEMORY.md` index.
- Every fact has `name` + `description` frontmatter. **Variance must be preserved:**
  42 files carry `type` at top level, 36 nest it under `metadata:` (with `node_type`,
  `originSessionId`), 9 have top-level `originSessionId`.
- Types: `project` (32), `feedback` (31), `user` (8), `reference` (7).
- 27 files use `[[wikilinks]]`; bodies follow a `**Why:** / **How to apply:**` convention.
- `MEMORY.md` is hand-written and heterogeneous (6+ heading styles). Index lines follow
  `- [Title](file.md) — hook`. One orphan fact exists (backoffice `log.md`).

## Decisions (user-approved)

1. **Scope: full manager** — view/edit/save + create/delete/rename, MEMORY.md index
   sync, cross-project search, clickable wikilinks. (No graph view.)
2. **Editor: Notion-style WYSIWYG** — rendered markdown editable in place, raw-source
   escape hatch.
3. **Stack: Approach A — Bun-native + MDXEditor** (researched via 3-agent workflow).

## Architecture

One Bun process (`Bun.serve`, bound **127.0.0.1**, port 4747) serves the built React
SPA and a JSON API. No second dev server, no CORS surface.

```
src/
  server/        Bun.serve + routes
    fs.ts        path-safe file access rooted at ~/.claude/projects
    frontmatter.ts   eemeli/yaml Document API round-trip (lossless)
    memories.ts  list/read/write/create/delete + index sync
    history.ts   last-N snapshots in ~/.claude-memory-manager/history (app-owned)
    watch.ts     chokidar (awaitWriteFinish) → SSE
    search.ts    cross-project scan + scoring
  app/           React SPA (Bun HTML imports; fallback: bun build + static)
```

### Key server behaviors

- **Frontmatter round-trip:** `yaml.parseDocument` → mutate only edited fields via
  `doc.set` → `doc.toString`. Unknown fields (`originSessionId`, nested `metadata`)
  survive byte-for-byte. gray-matter rejected (js-yaml stringify is lossy).
- **Write safety:** atomic write (tmp + rename); optimistic concurrency via mtime —
  a save carries `baseMtimeMs`, server returns 409 if the file changed on disk.
- **History:** every successful save snapshots the previous version to
  `~/.claude-memory-manager/history/<slug>/<file>/<ISO>.md`, capped at last 20.
  Never writes inside `memory/` dirs.
- **No-op guard:** if the serialized output is semantically identical to what's on
  disk, skip the write (avoids reformatting untouched files — WYSIWYG editors
  re-serialize the whole document).
- **Index sync:** targeted single-line edit of `MEMORY.md`, anchored on the
  `(file.md)` token. Never regenerates the file. Create appends a line; delete
  removes it; description edits rewrite only the ` — hook` tail. Orphans surfaced
  with one-click "add to index".
- **Live sync:** chokidar watches all memory dirs; changes push over SSE; the client
  refreshes lists and warns if the open file changed externally.
- **Path safety:** every path resolved and prefix-checked against the projects root.

### Editor pipeline

- MDXEditor v4 (Lexical + remark). Plugins: headings, lists, quote, links,
  code blocks (CodeMirror), tables, thematic break, markdown shortcuts,
  **diff-source** (raw markdown toggle + parse-failure fallback).
- Serialization pinned via `toMarkdownOptions` (bullet `-`, emphasis `*`, etc.) to
  match the dominant existing style.
- **Wikilinks:** micromark-extension-wiki-link + mdast-util-wiki-link wired through
  MDXEditor's extension points into a Lexical decorator node — rendered as clickable
  chips; click navigates to the memory whose `name`/filename matches; hover shows a
  preview popover. Fallback if the plugin fights back: readonly chip rendering with
  source-mode editing of link targets.
- Frontmatter is **stripped before the editor** and re-attached on save; `name`,
  `description`, `type` edited via dedicated header fields (type = chip picker);
  other fields shown read-only in an info popover.
- `MEMORY.md` opens in **source mode by default** (hand-written structure is sacred).
- **Autosave** after ~800 ms idle + ⌘S to force; ambient save-state dot (no toasts).
  409 conflict → non-blocking banner: *reload theirs / keep mine*.

## UI design

Three-pane resizable shell (widths persisted):

```
┌───────────┬──────────────────┬──────────────────────────────┐
│ Projects  │ Memories         │  Editor                      │
│ 240–260px │ 320–420px        │  flex, content ≤ ~72ch       │
│ collapsi- │ cards: title,    │  title · type chip · desc    │
│ ble to    │ desc preview,    │  WYSIWYG body                │
│ icon rail │ type chip, time  │  footer: file · mtime · hist │
└───────────┴──────────────────┴──────────────────────────────┘
```

- **Rail:** projects with pretty names (derived from slug tail), fact counts, orphan
  dots; "All memories" pseudo-project; MEMORY.md as a pinned "Index" row per project.
- **List:** type-filter chips, sort (edited/name/type), search-within-project.
- **⌘K palette** (cmdk): fuzzy cross-project search over name/description/body,
  grouped by project, match highlighting, recent items.
- **Theme:** light = warm paper off-white; dark = warm-shifted graphite ladder
  (Linear model: canvas → 4 surface steps, hairline borders, **no drop shadows**).
  Accent: Claude terracotta `#D97757` family. Same hue direction in both themes.
- **Type chips** (Notion-style pastels): user=blue, feedback=amber, project=green,
  reference=purple. Chips filter the list.
- **Typography:** Inter variable for chrome; editor body toggleable sans/serif
  (Source Serif 4) at 16px/1.55, Bear-style reading preference. Mono accents for
  file names.
- Empty states, skeletons only for loads >300 ms, 150–200 ms transitions.

## New-memory flow

New → pick project + type → name/description → body pre-filled with the
`**Why:** / **How to apply:**` template (feedback/project types). Filename
`<type>_<slug>.md`. Index line appended to MEMORY.md (created from a minimal
template if absent).

## Error handling

- Parse-failure → MDXEditor's documented source-mode fallback (content never lost).
- Save conflict → 409 banner with reload/overwrite choice.
- History restore = write current → snapshot, then restore chosen version.
- Server refuses paths outside the root, filenames other than `*.md`, and MEMORY.md deletion.

## Testing

- **Round-trip harness over all 78 real files:** parse frontmatter + body → re-serialize
  unchanged → assert byte-identical (server pipeline); and remark-pipeline
  normalization drift report for the editor path.
- Unit: index-line sync editing, path guards, conflict detection, history capping.
- Manual/browser: editor fidelity spot-checks on the gnarliest real files.

## Out of scope (YAGNI)

Graph view, multi-user, auth, cloud sync, mobile layout, editing arbitrary files
outside `memory/` dirs.

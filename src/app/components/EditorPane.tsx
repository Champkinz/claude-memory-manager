import {
  MDXEditor,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  linkPlugin,
  linkDialogPlugin,
  tablePlugin,
  codeBlockPlugin,
  codeMirrorPlugin,
  markdownShortcutPlugin,
  toolbarPlugin,
  UndoRedo,
  BoldItalicUnderlineToggles,
  CodeToggle,
  ListsToggle,
  CreateLink,
  InsertTable,
  InsertThematicBreak,
  type MDXEditorMethods,
} from "@mdxeditor/editor";
import { Clock, Info, SquarePen, Sparkles, Trash2, TriangleAlert } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, SaveConflict, useDoc, useMemories } from "../api.ts";
import { wikiLinkPlugin, WikiLinkContext } from "../wikilink.tsx";
import { MEMORY_TYPES, type FsEvent, type MemoryDoc, type MemoryType } from "../../shared/types.ts";

type SaveStatus = "saved" | "dirty" | "saving" | "conflict";

const CODE_LANGUAGES: Record<string, string> = {
  "": "text",
  txt: "text",
  text: "text",
  js: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  tsx: "TSX",
  json: "JSON",
  bash: "Bash",
  sh: "Shell",
  zsh: "Shell",
  sql: "SQL",
  css: "CSS",
  html: "HTML",
  yaml: "YAML",
  yml: "YAML",
  md: "Markdown",
  markdown: "Markdown",
  python: "Python",
  py: "Python",
  swift: "Swift",
  kotlin: "Kotlin",
  java: "Java",
  ruby: "Ruby",
  go: "Go",
  rust: "Rust",
  diff: "Diff",
  dot: "Dot",
  graphql: "GraphQL",
  http: "HTTP",
  xml: "XML",
  toml: "TOML",
  ini: "INI",
  proto: "Protobuf",
};

// ============================================================
// Shared save engine (fields + body, debounce, conflicts)
// ============================================================

interface SaveEngineOptions {
  slug: string;
  file: string;
  initialMtimeMs: number;
  initialHash: string;
  /** Return the current payload to persist. */
  buildRequest: () => BuiltRequest;
  /** Detect whether the current state differs from the last saved state. */
  isDirty: () => boolean;
  /** Mark the exact payload that was persisted as the saved baseline. */
  commitBaseline: (sent: BuiltRequest) => void;
  /** Apply a fresh doc from disk (conflict resolution / external change). */
  applyDoc: (doc: MemoryDoc) => void;
}

interface BuiltRequest {
  body: string;
  fields?: { name?: string; description?: string; type?: MemoryType };
  raw?: string;
}

function useSaveEngine(opts: SaveEngineOptions) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<MemoryDoc | null>(null);
  const mtimeRef = useRef(opts.initialMtimeMs);
  const hashRef = useRef(opts.initialHash);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false); // a PUT is outstanding
  const rerunRef = useRef(false); // a save was requested while one was in flight
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const invalidateLists = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["memories", optsRef.current.slug] });
    void qc.invalidateQueries({ queryKey: ["projects"] });
  }, [qc]);

  const saveNow = useCallback(async (force = false) => {
    const o = optsRef.current;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    // Never overlap two PUTs — a concurrent save would carry a now-stale hash
    // and self-409. Coalesce into a single re-run after the current one lands.
    if (inFlightRef.current) {
      rerunRef.current = true;
      return;
    }
    if (!force && !o.isDirty()) {
      setStatus((s) => (s === "dirty" || s === "saving" ? "saved" : s));
      return;
    }
    // Snapshot the exact payload we send so mid-flight keystrokes aren't
    // mistakenly marked saved (baseline must reflect what actually hit disk).
    const sent = o.buildRequest();
    inFlightRef.current = true;
    rerunRef.current = false;
    setStatus("saving");
    setError(null);
    try {
      const result = await api.save(o.slug, o.file, {
        ...sent,
        baseMtimeMs: mtimeRef.current,
        baseHash: hashRef.current,
      });
      mtimeRef.current = result.mtimeMs;
      hashRef.current = result.hash;
      o.commitBaseline(sent);
      setConflict(null); // a successful write resolves any stale conflict banner
      if (o.isDirty() || rerunRef.current) {
        // The user kept editing while the save was in flight — persist again.
        setStatus("dirty");
        timerRef.current = setTimeout(() => void saveNow(), 300);
      } else {
        setStatus("saved");
      }
      invalidateLists();
    } catch (err) {
      if (err instanceof SaveConflict) {
        setConflict(err.current);
        setStatus("conflict");
      } else {
        setStatus("dirty");
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      inFlightRef.current = false;
    }
  }, [invalidateLists]);

  const schedule = useCallback(() => {
    setStatus((s) => (s === "conflict" ? s : "dirty"));
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void saveNow(), 900);
  }, [saveNow]);

  // Flush on unmount / file switch.
  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        void saveNow();
      }
    };
  }, [saveNow]);

  // Cmd+S forces an immediate save.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        void saveNow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [saveNow]);

  const resolveConflict = useCallback(
    async (choice: "theirs" | "mine") => {
      const theirs = conflict;
      if (!theirs) return;
      setConflict(null);
      if (choice === "theirs") {
        mtimeRef.current = theirs.mtimeMs;
        hashRef.current = theirs.hash;
        optsRef.current.applyDoc(theirs);
        setStatus("saved");
      } else {
        mtimeRef.current = theirs.mtimeMs; // accept their version as base, then overwrite
        hashRef.current = theirs.hash;
        setStatus("dirty");
        await saveNow(true); // force: local content may equal the old baseline yet must win
      }
    },
    [conflict, saveNow],
  );

  /** Handle an external on-disk change event for this file. */
  const onExternalChange = useCallback(
    async (eventMtimeMs: number | null) => {
      if (eventMtimeMs !== null && Math.abs(eventMtimeMs - mtimeRef.current) < 0.001) return; // our own write
      const fresh = await api.doc(optsRef.current.slug, optsRef.current.file).catch(() => null);
      if (!fresh || fresh.hash === hashRef.current) return; // content unchanged
      if (!optsRef.current.isDirty() && !timerRef.current) {
        mtimeRef.current = fresh.mtimeMs;
        hashRef.current = fresh.hash;
        optsRef.current.applyDoc(fresh);
        invalidateLists();
      } else {
        setConflict(fresh);
        setStatus("conflict");
      }
    },
    [invalidateLists],
  );

  /** Adopt a fresh doc as the new saved baseline (used by the raw⇆rich toggle). */
  const adoptDoc = useCallback((fresh: MemoryDoc) => {
    mtimeRef.current = fresh.mtimeMs;
    hashRef.current = fresh.hash;
    optsRef.current.applyDoc(fresh);
    setConflict(null);
    setStatus("saved");
  }, []);

  return { status, error, conflict, saveNow, schedule, resolveConflict, onExternalChange, adoptDoc, mtimeRef };
}

// ============================================================
// Chrome bits
// ============================================================

function SaveDot({ status }: { status: SaveStatus }) {
  const label =
    status === "saved" ? "Saved" : status === "saving" ? "Saving…" : status === "dirty" ? "Unsaved" : "Conflict";
  return (
    <>
      <span className={`save-dot ${status}`} />
      <span>{label}</span>
    </>
  );
}

function ConflictBanner({
  conflict,
  onResolve,
}: {
  conflict: MemoryDoc;
  onResolve: (choice: "theirs" | "mine") => void;
}) {
  void conflict;
  return (
    <div className="banner error">
      <TriangleAlert size={15} />
      <span className="grow">
        This file changed on disk — probably a Claude session writing memory.
      </span>
      <button className="btn-ghost" onClick={() => onResolve("theirs")}>
        Load theirs
      </button>
      <button className="btn-ghost danger" onClick={() => onResolve("mine")}>
        Keep mine
      </button>
    </div>
  );
}

function HistorySheet({
  slug,
  file,
  onClose,
  onRestored,
}: {
  slug: string;
  file: string;
  onClose: () => void;
  onRestored: () => void;
}) {
  const { data: entries } = useQuery({
    queryKey: ["history", slug, file],
    queryFn: () => api.history(slug, file),
  });
  const [selected, setSelected] = useState<string | null>(null);
  const { data: version } = useQuery({
    queryKey: ["history-version", slug, file, selected],
    queryFn: () => api.historyVersion(slug, file, selected!),
    enabled: selected !== null,
  });
  const qc = useQueryClient();

  return (
    <aside className="history-sheet">
      <header>
        <span>
          <Clock size={13} style={{ marginRight: 6, verticalAlign: -2 }} />
          History
        </span>
        <button className="metabtn" onClick={onClose}>
          close
        </button>
      </header>
      <div className="history-list">
        {entries?.length === 0 && (
          <div className="empty-state" style={{ height: "auto", padding: 24 }}>
            <div className="hint">No snapshots yet — versions appear here after each save.</div>
          </div>
        )}
        {entries?.map((e) => (
          <button
            key={e.id}
            className={`history-item${selected === e.id ? " active" : ""}`}
            onClick={() => setSelected(e.id)}
          >
            <span>{new Date(e.savedAtMs).toLocaleString()}</span>
            <span>{(e.sizeBytes / 1024).toFixed(1)}kb</span>
          </button>
        ))}
      </div>
      {selected && version && (
        <div className="history-preview">
          <pre>{version.content}</pre>
          <div className="actions">
            <button
              className="btn-primary"
              onClick={async () => {
                await api.restore(slug, file, selected);
                await qc.invalidateQueries({ queryKey: ["history", slug, file] });
                onRestored();
              }}
            >
              Restore this version
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}

function MetaRow({
  doc,
  children,
  onDelete,
  onHistory,
}: {
  doc: MemoryDoc;
  children?: ReactNode;
  onDelete?: () => void;
  onHistory: () => void;
}) {
  const [showInfo, setShowInfo] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const extra = Object.entries(doc.extraFields);
  return (
    <div className="doc-metarow" style={{ position: "relative" }}>
      <span className="file">{doc.file}</span>
      {children}
      <span style={{ flex: 1 }} />
      {extra.length > 0 && (
        <button className="metabtn" onClick={() => setShowInfo((v) => !v)}>
          <Info size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
          info
        </button>
      )}
      <button className="metabtn" onClick={onHistory}>
        <Clock size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
        history
      </button>
      {onDelete &&
        (confirmDelete ? (
          <>
            <button className="metabtn" style={{ color: "var(--danger)" }} onClick={onDelete}>
              really delete?
            </button>
            <button className="metabtn" onClick={() => setConfirmDelete(false)}>
              cancel
            </button>
          </>
        ) : (
          <button className="metabtn" onClick={() => setConfirmDelete(true)}>
            <Trash2 size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
            delete
          </button>
        ))}
      {showInfo && (
        <div className="info-pop" style={{ top: "100%", right: 0 }}>
          <dl>
            {extra.map(([k, v]) => (
              <span key={k} style={{ display: "contents" }}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </span>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Fact editor (WYSIWYG)
// ============================================================

function FactEditor({
  doc,
  navigate,
  fsEvent,
  onDeleted,
}: {
  doc: MemoryDoc;
  navigate: (slug: string, file: string) => void;
  fsEvent: FsEvent | null;
  onDeleted: (info: { slug: string; file: string; name: string }) => void;
}) {
  const { slug, file } = doc;
  const qc = useQueryClient();
  const { data: memories } = useMemories(slug);
  const editorRef = useRef<MDXEditorMethods>(null);
  const lastMarkdown = useRef<string | null>(null); // survives editor unmount for the flush-on-unmount save
  const [name, setName] = useState(doc.fields.name ?? "");
  const [description, setDescription] = useState(doc.fields.description ?? "");
  const [type, setType] = useState<MemoryType | null>(doc.fields.type);
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState(doc.raw);
  const [parseError, setParseError] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [bodyFont, setBodyFont] = useState<"serif" | "sans">(
    () => (localStorage.getItem("cmm-bodyfont") as "serif" | "sans") ?? "serif",
  );

  // The markdown the WYSIWYG editor is (re)mounted with. Bumping editorKey
  // forces a clean remount reading this seed — used on external reloads and
  // raw⇆rich toggles so the editor never shows stale content.
  const editorSeed = useRef(doc.body);
  const [editorKey, setEditorKey] = useState(0);

  // Baselines: what's on disk (as the editor would serialize it). `body` is the
  // editor's *normalized* serialization of the saved content (adopted via the
  // initialMarkdownNormalize onChange), so normalization alone is never dirty.
  const baseline = useRef({
    body: doc.body,
    raw: doc.raw,
    name: doc.fields.name ?? "",
    description: doc.fields.description ?? "",
    type: doc.fields.type,
  });
  const stateRef = useRef({ name, description, type, rawMode, rawText });
  stateRef.current = { name, description, type, rawMode, rawText };

  const currentBody = () =>
    editorRef.current?.getMarkdown() ?? lastMarkdown.current ?? baseline.current.body;

  const engine = useSaveEngine({
    slug,
    file,
    initialMtimeMs: doc.mtimeMs,
    initialHash: doc.hash,
    buildRequest: () => {
      const s = stateRef.current;
      if (s.rawMode) return { body: "", raw: s.rawText };
      return {
        body: currentBody(),
        fields: {
          name: s.name,
          description: s.description,
          ...(s.type ? { type: s.type } : {}),
        },
      };
    },
    isDirty: () => {
      const s = stateRef.current;
      if (s.rawMode) return s.rawText !== baseline.current.raw;
      return (
        currentBody() !== baseline.current.body ||
        s.name !== baseline.current.name ||
        s.description !== baseline.current.description ||
        s.type !== baseline.current.type
      );
    },
    commitBaseline: (sent) => {
      // Baseline reflects exactly what was written to disk, not live state —
      // keystrokes typed mid-save stay dirty and get persisted on the next tick.
      if (sent.raw !== undefined) {
        baseline.current.raw = sent.raw;
      } else {
        baseline.current = {
          ...baseline.current,
          body: sent.body,
          name: sent.fields?.name ?? baseline.current.name,
          description: sent.fields?.description ?? baseline.current.description,
          type: sent.fields?.type ?? baseline.current.type,
        };
      }
    },
    applyDoc: (fresh) => {
      setName(fresh.fields.name ?? "");
      setDescription(fresh.fields.description ?? "");
      setType(fresh.fields.type);
      setRawText(fresh.raw);
      baseline.current = {
        body: fresh.body,
        raw: fresh.raw,
        name: fresh.fields.name ?? "",
        description: fresh.fields.description ?? "",
        type: fresh.fields.type,
      };
      // Remount the editor with the fresh body; its normalize-onChange re-adopts
      // the body baseline. Keep lastMarkdown in sync for the pre-onChange window.
      lastMarkdown.current = fresh.body;
      editorSeed.current = fresh.body;
      setEditorKey((k) => k + 1);
    },
  });

  // External file events for this doc.
  const lastHandled = useRef<FsEvent | null>(null);
  useEffect(() => {
    if (!fsEvent || fsEvent === lastHandled.current) return;
    if (fsEvent.slug !== slug || fsEvent.file !== file) return;
    lastHandled.current = fsEvent;
    if (fsEvent.kind === "change" || fsEvent.kind === "add") {
      void engine.onExternalChange(fsEvent.mtimeMs);
    }
  }, [fsEvent, slug, file, engine]);

  const summary = memories?.find((m) => m.file === file);

  const wikiCtx = useMemo(
    () => ({ memories: memories ?? [], navigate, slug }),
    [memories, navigate, slug],
  );

  const plugins = useMemo(
    () => [
      headingsPlugin(),
      listsPlugin(),
      quotePlugin(),
      thematicBreakPlugin(),
      linkPlugin(),
      linkDialogPlugin(),
      tablePlugin(),
      codeBlockPlugin({ defaultCodeBlockLanguage: "" }),
      codeMirrorPlugin({ codeBlockLanguages: CODE_LANGUAGES }),
      wikiLinkPlugin(),
      markdownShortcutPlugin(),
      toolbarPlugin({
        toolbarContents: () => (
          <>
            <UndoRedo />
            <BoldItalicUnderlineToggles />
            <CodeToggle />
            <ListsToggle />
            <CreateLink />
            <InsertTable />
            <InsertThematicBreak />
          </>
        ),
      }),
    ],
    [],
  );

  const toggleBodyFont = () => {
    const next = bodyFont === "serif" ? "sans" : "serif";
    setBodyFont(next);
    localStorage.setItem("cmm-bodyfont", next);
  };

  // Switching representations: persist the current mode, then reload BOTH from
  // disk so neither side carries stale content that a first keystroke would
  // save over the other. (rich↔raw share one file but different projections.)
  const [switching, setSwitching] = useState(false);
  const toggleRawMode = async () => {
    setSwitching(true);
    try {
      await engine.saveNow();
      const fresh = await api.doc(slug, file).catch(() => null);
      if (fresh) engine.adoptDoc(fresh);
      setRawMode((v) => !v);
    } finally {
      setSwitching(false);
    }
  };

  const doDelete = async () => {
    const label = name || file;
    await api.delete(slug, file);
    void qc.invalidateQueries({ queryKey: ["memories", slug] });
    void qc.invalidateQueries({ queryKey: ["projects"] });
    navigate(slug, "");
    onDeleted({ slug, file, name: label }); // App shows an undo toast
  };

  return (
    <div className="editorpane">
      {engine.conflict && <ConflictBanner conflict={engine.conflict} onResolve={(c) => void engine.resolveConflict(c)} />}
      {engine.error && (
        <div className="banner error">
          <TriangleAlert size={15} />
          <span className="grow">Save failed: {engine.error}</span>
        </div>
      )}
      {parseError && !rawMode && (
        <div className="banner">
          <TriangleAlert size={15} />
          <span className="grow">Some markdown couldn’t be rendered in rich text.</span>
          <button className="btn-ghost" onClick={() => setRawMode(true)}>
            Edit raw file
          </button>
        </div>
      )}
      {summary?.orphan && (
        <div className="banner">
          <Sparkles size={15} />
          <span className="grow">This memory isn’t referenced from MEMORY.md, so Claude won’t recall it.</span>
          <button
            className="btn-ghost"
            onClick={async () => {
              await api.addToIndex(slug, file);
              void qc.invalidateQueries({ queryKey: ["memories", slug] });
              void qc.invalidateQueries({ queryKey: ["projects"] });
            }}
          >
            Add to index
          </button>
        </div>
      )}

      <div className="doc-scroll">
        <div className="doc" data-bodyfont={bodyFont}>
          <input
            className="doc-name"
            value={name}
            placeholder="Untitled memory"
            onChange={(e) => {
              setName(e.target.value);
              engine.schedule();
            }}
          />
          <textarea
            className="doc-desc"
            value={description}
            rows={Math.max(1, Math.ceil(description.length / 90))}
            placeholder="One-line description — used for recall relevance and the MEMORY.md index"
            onChange={(e) => {
              setDescription(e.target.value);
              engine.schedule();
            }}
          />
          <MetaRow doc={doc} onDelete={doDelete} onHistory={() => setHistoryOpen((v) => !v)}>
            <span className="type-picker">
              {MEMORY_TYPES.map((t) => (
                <button
                  key={t}
                  className={`type-chip ${t}${type === t ? "" : " off"}`}
                  onClick={() => {
                    setType(t);
                    engine.schedule();
                  }}
                >
                  {t}
                </button>
              ))}
            </span>
          </MetaRow>

          {rawMode ? (
            <textarea
              className="raw-editor"
              value={rawText}
              spellCheck={false}
              onChange={(e) => {
                setRawText(e.target.value);
                engine.schedule();
              }}
              style={{
                width: "100%",
                minHeight: "60vh",
                border: "none",
                background: "none",
                resize: "vertical",
                fontFamily: "var(--font-mono)",
                fontSize: 12.5,
                lineHeight: 1.6,
                color: "var(--ink)",
                padding: "14px 0",
              }}
            />
          ) : (
            <WikiLinkContext.Provider value={wikiCtx}>
              <MDXEditor
                key={editorKey}
                ref={editorRef}
                markdown={editorSeed.current}
                plugins={plugins}
                contentEditableClassName="cmm-content"
                onChange={(md, isNormalize) => {
                  lastMarkdown.current = md;
                  if (isNormalize) {
                    // Editor normalized the seed on (re)mount — adopt as baseline,
                    // don't treat as a user edit.
                    baseline.current.body = md;
                  } else {
                    engine.schedule();
                  }
                }}
                onError={() => setParseError(true)}
                toMarkdownOptions={{ bullet: "-", emphasis: "*", listItemIndent: "one", rule: "-" }}
                suppressHtmlProcessing
              />
            </WikiLinkContext.Provider>
          )}
        </div>
      </div>

      {historyOpen && (
        <HistorySheet
          slug={slug}
          file={file}
          onClose={() => setHistoryOpen(false)}
          onRestored={() => {
            void engine.onExternalChange(null);
            setHistoryOpen(false);
          }}
        />
      )}

      <div className="statusbar">
        <SaveDot status={engine.status} />
        <span className="grow" />
        <button className="metabtn" onClick={() => void toggleRawMode()} disabled={switching}>
          <SquarePen size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
          {switching ? "…" : rawMode ? "rich text" : "raw"}
        </button>
        {!rawMode && (
          <button className="metabtn" onClick={toggleBodyFont}>
            {bodyFont === "serif" ? "Aa serif" : "Aa sans"}
          </button>
        )}
      </div>
    </div>
  );
}

// ============================================================
// Index editor (MEMORY.md — plain source, zero normalization risk)
// ============================================================

function IndexEditor({ doc, fsEvent }: { doc: MemoryDoc; fsEvent: FsEvent | null }) {
  const { slug, file } = doc;
  const [text, setText] = useState(doc.raw);
  const [historyOpen, setHistoryOpen] = useState(false);
  const baseline = useRef(doc.raw);
  const stateRef = useRef(text);
  stateRef.current = text;

  const engine = useSaveEngine({
    slug,
    file,
    initialMtimeMs: doc.mtimeMs,
    initialHash: doc.hash,
    buildRequest: () => ({ body: "", raw: stateRef.current }),
    isDirty: () => stateRef.current !== baseline.current,
    commitBaseline: (sent) => {
      baseline.current = sent.raw ?? baseline.current;
    },
    applyDoc: (fresh) => {
      setText(fresh.raw);
      baseline.current = fresh.raw;
    },
  });

  const lastHandled = useRef<FsEvent | null>(null);
  useEffect(() => {
    if (!fsEvent || fsEvent === lastHandled.current) return;
    if (fsEvent.slug !== slug || fsEvent.file !== file) return;
    lastHandled.current = fsEvent;
    if (fsEvent.kind === "change" || fsEvent.kind === "add") {
      void engine.onExternalChange(fsEvent.mtimeMs);
    }
  }, [fsEvent, slug, file, engine]);

  return (
    <div className="editorpane">
      {engine.conflict && <ConflictBanner conflict={engine.conflict} onResolve={(c) => void engine.resolveConflict(c)} />}
      {engine.error && (
        <div className="banner error">
          <TriangleAlert size={15} />
          <span className="grow">Save failed: {engine.error}</span>
        </div>
      )}
      <div className="doc-scroll">
        <div className="doc">
          <div className="doc-name" style={{ marginBottom: 2 }}>
            Memory index
          </div>
          <MetaRow doc={doc} onHistory={() => setHistoryOpen((v) => !v)} />
          <p style={{ fontSize: 12.5, color: "var(--ink-3)", margin: "8px 0 4px" }}>
            Loaded into Claude’s context at session start. Edited as plain text — the hand-written
            structure is preserved exactly. Fact edits keep their lines in sync automatically.
          </p>
          <textarea
            value={text}
            spellCheck={false}
            onChange={(e) => {
              setText(e.target.value);
              engine.schedule();
            }}
            style={{
              width: "100%",
              minHeight: "62vh",
              border: "none",
              background: "none",
              resize: "vertical",
              fontFamily: "var(--font-mono)",
              fontSize: 12.5,
              lineHeight: 1.65,
              color: "var(--ink)",
              padding: "10px 0",
            }}
          />
        </div>
      </div>
      {historyOpen && (
        <HistorySheet
          slug={slug}
          file={file}
          onClose={() => setHistoryOpen(false)}
          onRestored={() => {
            void engine.onExternalChange(null);
            setHistoryOpen(false);
          }}
        />
      )}
      <div className="statusbar">
        <SaveDot status={engine.status} />
      </div>
    </div>
  );
}

// ============================================================
// Pane wrapper
// ============================================================

export function EditorPane({
  slug,
  file,
  fsEvent,
  navigate,
  onDeleted,
}: {
  slug: string | null;
  file: string | null;
  fsEvent: FsEvent | null;
  navigate: (slug: string, file: string) => void;
  onDeleted: (info: { slug: string; file: string; name: string }) => void;
}) {
  const { data: doc, isLoading, error } = useDoc(slug, file && file !== "" ? file : null);

  if (!slug || !file) {
    return (
      <div className="editorpane">
        <div className="empty-state">
          <Sparkles size={34} strokeWidth={1.2} />
          <div className="hint">
            Select a memory to read or edit it.
            <br />
            Press <kbd>⌘K</kbd> to search across every project.
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="editorpane">
        <div className="empty-state">
          <TriangleAlert size={30} strokeWidth={1.4} />
          <div className="hint">Couldn’t load {file}: {String(error)}</div>
        </div>
      </div>
    );
  }

  if (isLoading || !doc) {
    return (
      <div className="editorpane">
        <div className="doc-scroll">
          <div className="doc">
            <div className="skeleton" style={{ height: 34, width: "55%", marginBottom: 14 }} />
            <div className="skeleton" style={{ height: 16, width: "85%", marginBottom: 8 }} />
            <div className="skeleton" style={{ height: 16, width: "70%", marginBottom: 26 }} />
            <div className="skeleton" style={{ height: 220 }} />
          </div>
        </div>
      </div>
    );
  }

  const key = `${slug}/${file}`;
  return doc.isIndex ? (
    <IndexEditor key={key} doc={doc} fsEvent={fsEvent} />
  ) : (
    <FactEditor key={key} doc={doc} fsEvent={fsEvent} navigate={navigate} onDeleted={onDeleted} />
  );
}

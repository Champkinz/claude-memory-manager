import { BookMarked, BookOpen, ChevronDown, ChevronRight, FileText, FileWarning, Plus, ScrollText } from "lucide-react";
import { useMemo, useState } from "react";
import { useMemories, useProjects, useWiki, useWikiPages } from "../api.ts";
import { MEMORY_TYPES, type MemoryType } from "../../shared/types.ts";
import { wikiRouteFile } from "./EditorPane.tsx";

function timeAgo(ms: number): string {
  const diff = Date.now() - ms;
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}

function WikiSubjectGroup({
  slug,
  subject,
  pageCount,
  activeFile,
  onSelect,
  onNewWiki,
}: {
  slug: string;
  subject: string;
  pageCount: number;
  activeFile: string | null;
  onSelect: (file: string) => void;
  onNewWiki: (subject: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const { data: pages } = useWikiPages(slug, open ? subject : null);
  return (
    <div className="wiki-group">
      <button className="wiki-group-head" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <BookOpen size={13} />
        <span className="name">{subject}</span>
        <span className="count">{pageCount}</span>
      </button>
      {open &&
        pages?.map((p) => {
          const routeFile = wikiRouteFile(subject, p.file);
          return (
            <button
              key={p.file}
              className={`wiki-page${routeFile === activeFile ? " active" : ""}`}
              onClick={() => onSelect(routeFile)}
            >
              <FileText size={12} />
              <span className="t">{p.title}</span>
              {p.isIndex && <span className="idx">index</span>}
            </button>
          );
        })}
      {open && (
        <button className="wiki-add" onClick={() => onNewWiki(subject)}>
          <Plus size={12} /> page
        </button>
      )}
    </div>
  );
}

function WikiSection({
  slug,
  activeFile,
  onSelect,
  onNewWiki,
}: {
  slug: string;
  activeFile: string | null;
  onSelect: (file: string) => void;
  onNewWiki: (subject?: string) => void;
}) {
  const { data: wiki } = useWiki(slug);
  const hasAny = wiki && (wiki.hasSchema || wiki.subjects.length > 0);
  return (
    <div className="wiki-section">
      <div className="section-label">
        <ScrollText size={12} />
        <span>Wikis</span>
        <span className="grow" />
        <button className="wiki-new" onClick={() => onNewWiki()} title="New wiki page">
          <Plus size={13} />
        </button>
      </div>
      {!hasAny && <div className="wiki-empty">No subject wikis yet.</div>}
      {wiki?.hasSchema && (
        <button
          className={`wiki-page schema${activeFile === "wiki/SCHEMA.md" ? " active" : ""}`}
          onClick={() => onSelect("wiki/SCHEMA.md")}
        >
          <BookMarked size={12} />
          <span className="t">SCHEMA.md</span>
        </button>
      )}
      {wiki?.subjects.map((s) => (
        <WikiSubjectGroup
          key={s.subject}
          slug={slug}
          subject={s.subject}
          pageCount={s.pageCount}
          activeFile={activeFile}
          onSelect={onSelect}
          onNewWiki={onNewWiki}
        />
      ))}
    </div>
  );
}

export function MemoryList({
  slug,
  activeFile,
  onSelect,
  onNewWiki,
}: {
  slug: string;
  activeFile: string | null;
  onSelect: (file: string) => void;
  onNewWiki: (subject?: string) => void;
}) {
  const { data: memories, isLoading } = useMemories(slug);
  const { data: projects } = useProjects();
  const project = projects?.find((p) => p.slug === slug);
  const [offTypes, setOffTypes] = useState<Set<MemoryType>>(new Set());
  const [filter, setFilter] = useState("");

  const visible = useMemo(() => {
    if (!memories) return [];
    const q = filter.trim().toLowerCase();
    return memories.filter((m) => {
      if (m.type && offTypes.has(m.type)) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q) ||
        m.file.toLowerCase().includes(q)
      );
    });
  }, [memories, offTypes, filter]);

  const typeCounts = useMemo(() => {
    const counts = new Map<MemoryType, number>();
    for (const m of memories ?? []) {
      if (m.type) counts.set(m.type, (counts.get(m.type) ?? 0) + 1);
    }
    return counts;
  }, [memories]);

  const toggleType = (t: MemoryType) =>
    setOffTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });

  return (
    <div className="listpane">
      <div className="listpane-header">
        <h1 className="listpane-title">{project?.prettyName ?? slug}</h1>
        <div className="listpane-sub" title={project?.launchPath}>
          {project?.launchPath}
        </div>
        <div className="filter-row">
          {MEMORY_TYPES.map((t) =>
            typeCounts.has(t) ? (
              <button
                key={t}
                className={`type-chip ${t}${offTypes.has(t) ? " off" : ""}`}
                onClick={() => toggleType(t)}
              >
                {t} {typeCounts.get(t)}
              </button>
            ) : null,
          )}
        </div>
        <input
          className="list-search"
          placeholder="Filter memories…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>

      <div className="memlist">
        {project?.hasIndex && (
          <button
            className={`index-row${activeFile === "MEMORY.md" ? " active" : ""}`}
            onClick={() => onSelect("MEMORY.md")}
          >
            <BookMarked size={14} strokeWidth={1.8} />
            MEMORY.md — index
          </button>
        )}

        {isLoading &&
          Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="skeleton" style={{ height: 64, margin: "6px 0" }} />
          ))}

        {visible.map((m) => (
          <button
            key={m.file}
            className={`memcard${m.file === activeFile ? " active" : ""}`}
            onClick={() => onSelect(m.file)}
          >
            <div className="row1">
              <span className="title">{m.name}</span>
              {m.orphan && (
                <span className="orphan-badge" title="Not referenced from MEMORY.md">
                  orphan
                </span>
              )}
              {m.type && <span className={`type-chip ${m.type}`}>{m.type}</span>}
            </div>
            {m.description && <div className="desc">{m.description}</div>}
            <div className="meta">
              <span className="file">{m.file}</span>
              <span>·</span>
              <span>{timeAgo(m.mtimeMs)}</span>
            </div>
          </button>
        ))}

        {memories && visible.length === 0 && !isLoading && (
          <div className="empty-state" style={{ height: "auto", padding: 24 }}>
            <FileWarning size={26} strokeWidth={1.5} />
            <div className="hint">
              {memories.length === 0 ? "No memories in this project yet" : "Nothing matches the filters"}
            </div>
          </div>
        )}

        <WikiSection slug={slug} activeFile={activeFile} onSelect={onSelect} onNewWiki={onNewWiki} />
      </div>
    </div>
  );
}

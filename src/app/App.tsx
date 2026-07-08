import { Brain, Moon, Plus, RotateCcw, Search, Sun } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Group, Panel, Separator, useDefaultLayout } from "react-resizable-panels";
import { api, useFsEvents } from "./api.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { EditorPane, type DeletedInfo } from "./components/EditorPane.tsx";
import { MemoryList } from "./components/MemoryList.tsx";
import { ProjectRail } from "./components/ProjectRail.tsx";
import { NewMemoryDialog } from "./components/NewMemoryDialog.tsx";
import { NewWikiDialog } from "./components/NewWikiDialog.tsx";
import type { FsEvent } from "../shared/types.ts";

/** #/<slug>/<file> hash routing — survives refresh, enables deep links. */
function parseHash(): { slug: string | null; file: string | null } {
  const h = location.hash.replace(/^#\/?/, "");
  if (!h) return { slug: null, file: null };
  const [slug, ...rest] = h.split("/");
  const file = rest.join("/");
  return { slug: slug || null, file: file ? decodeURIComponent(file) : null };
}

export function App() {
  const [route, setRoute] = useState(parseHash);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [newWiki, setNewWiki] = useState<{ subject?: string } | null>(null);
  const [fsEvent, setFsEvent] = useState<FsEvent | null>(null);
  const [deleted, setDeleted] = useState<DeletedInfo | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const qc = useQueryClient();
  const [theme, setTheme] = useState<"light" | "dark">(
    () => (document.documentElement.dataset.theme as "light" | "dark") ?? "light",
  );

  const navigate = useCallback((slug: string, file: string) => {
    const hash = file ? `#/${slug}/${encodeURIComponent(file)}` : `#/${slug}`;
    if (location.hash !== hash) location.hash = hash;
    setRoute({ slug, file: file || null });
  }, []);

  const showUndo = useCallback((info: DeletedInfo) => {
    setDeleted(info);
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setDeleted(null), 9000);
  }, []);

  const undoDelete = useCallback(async () => {
    if (!deleted) return;
    setDeleted(null);
    if (undoTimer.current) clearTimeout(undoTimer.current);
    if (deleted.kind === "wiki") {
      await api.wikiUndoDelete(deleted.slug, deleted.subject, deleted.file).catch(() => {});
      await qc.invalidateQueries({ queryKey: ["wiki", deleted.slug] });
      await qc.invalidateQueries({ queryKey: ["wiki-pages", deleted.slug, deleted.subject] });
      await qc.invalidateQueries({ queryKey: ["projects"] });
      navigate(deleted.slug, `wiki/${deleted.subject}/${deleted.file}`);
    } else {
      await api.undoDelete(deleted.slug, deleted.file).catch(() => {});
      await qc.invalidateQueries({ queryKey: ["memories", deleted.slug] });
      await qc.invalidateQueries({ queryKey: ["projects"] });
      navigate(deleted.slug, deleted.file);
    }
  }, [deleted, qc, navigate]);

  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
      if (e.key === "Escape") {
        setPaletteOpen(false);
        setNewOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useFsEvents(setFsEvent);

  const layout = useDefaultLayout({ id: "cmm-panels", panelIds: ["rail", "list", "editor"] });

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    document.documentElement.classList.toggle("dark-theme", next === "dark");
    localStorage.setItem("cmm-theme", next);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">
            <Brain size={13} strokeWidth={2.2} />
          </span>
          Claude Memory
        </div>
        <div className="spacer" />
        <button className="searchbtn" onClick={() => setPaletteOpen(true)}>
          <Search size={13} />
          Search memories…
          <kbd>⌘K</kbd>
        </button>
        <button className="btn-primary" onClick={() => setNewOpen(true)}>
          <Plus size={14} />
          New
        </button>
        <button className="iconbtn" onClick={toggleTheme} title="Toggle theme">
          {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
        </button>
      </header>

      <div className="main">
        <Group
          orientation="horizontal"
          defaultLayout={layout.defaultLayout}
          onLayoutChanged={layout.onLayoutChanged}
          style={{ height: "100%" }}
        >
          <Panel id="rail" defaultSize="250px" minSize="170px" maxSize="360px" collapsible>
            <ProjectRail activeSlug={route.slug} onSelect={(slug) => navigate(slug, "")} />
          </Panel>
          <Separator className="resize-handle" />
          <Panel id="list" defaultSize="340px" minSize="250px" maxSize="480px">
            {route.slug ? (
              <MemoryList
                slug={route.slug}
                activeFile={route.file}
                onSelect={(file) => navigate(route.slug!, file)}
                onNewWiki={(subject) => setNewWiki({ subject })}
              />
            ) : (
              <div className="listpane">
                <div className="empty-state">
                  <Brain size={30} strokeWidth={1.3} />
                  <div className="hint">Pick a project to browse its memories</div>
                </div>
              </div>
            )}
          </Panel>
          <Separator className="resize-handle" />
          <Panel id="editor" minSize="380px">
            <EditorPane
              slug={route.slug}
              file={route.file}
              fsEvent={fsEvent}
              navigate={navigate}
              onDeleted={showUndo}
            />
          </Panel>
        </Group>
      </div>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onNavigate={navigate} />
      {newOpen && (
        <NewMemoryDialog
          defaultSlug={route.slug}
          onClose={() => setNewOpen(false)}
          onCreated={(slug, file) => {
            setNewOpen(false);
            navigate(slug, file);
          }}
        />
      )}

      {newWiki && (
        <NewWikiDialog
          defaultSlug={route.slug}
          defaultSubject={newWiki.subject}
          onClose={() => setNewWiki(null)}
          onCreated={(slug, routeFile) => {
            setNewWiki(null);
            navigate(slug, routeFile);
          }}
        />
      )}

      {deleted && (
        <div className="toast" role="status">
          <span className="grow">
            Deleted <strong>{deleted.name}</strong>
          </span>
          <button className="toast-undo" onClick={() => void undoDelete()}>
            <RotateCcw size={13} />
            Undo
          </button>
        </div>
      )}
    </div>
  );
}

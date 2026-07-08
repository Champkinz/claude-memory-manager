import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type {
  CreateRequest,
  FsEvent,
  HistoryEntry,
  MemoryDoc,
  MemorySummary,
  ProjectSummary,
  SaveRequest,
  SaveResponse,
  SearchHit,
  WikiCreatePageRequest,
  WikiCreateSubjectRequest,
  WikiOverview,
  WikiPageDoc,
  WikiPageSummary,
  WikiSaveRequest,
} from "../shared/types.ts";

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

/** Map the empty wiki-root subject (SCHEMA.md) to the "_root" URL sentinel. */
const wikiSub = (subject: string) => (subject === "" ? "_root" : encodeURIComponent(subject));

export class SaveConflict extends Error {
  constructor(public current: MemoryDoc | WikiPageDoc) {
    super("conflict");
  }
}

export const api = {
  projects: () => get<ProjectSummary[]>("/api/projects"),
  memories: (slug: string) => get<MemorySummary[]>(`/api/projects/${slug}/memories`),
  doc: (slug: string, file: string) =>
    get<MemoryDoc>(`/api/projects/${slug}/memories/${encodeURIComponent(file)}`),

  async save(slug: string, file: string, req: SaveRequest): Promise<SaveResponse> {
    const res = await fetch(`/api/projects/${slug}/memories/${encodeURIComponent(file)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });
    if (res.status === 409) {
      const data = (await res.json()) as { current: MemoryDoc };
      throw new SaveConflict(data.current);
    }
    if (!res.ok) throw new Error(`save failed: ${res.status} ${await res.text()}`);
    return res.json() as Promise<SaveResponse>;
  },

  async create(req: CreateRequest): Promise<{ file: string }> {
    const res = await fetch("/api/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw new Error(`create failed: ${res.status} ${await res.text()}`);
    return res.json() as Promise<{ file: string }>;
  },

  async delete(slug: string, file: string): Promise<void> {
    const res = await fetch(`/api/projects/${slug}/memories/${encodeURIComponent(file)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error(`delete failed: ${res.status}`);
  },

  async undoDelete(slug: string, file: string): Promise<void> {
    const res = await fetch(
      `/api/projects/${slug}/memories/${encodeURIComponent(file)}/undo-delete`,
      { method: "POST" },
    );
    if (!res.ok) throw new Error(`undo failed: ${res.status}`);
  },

  addToIndex: (slug: string, file: string) =>
    fetch(`/api/projects/${slug}/memories/${encodeURIComponent(file)}/index-line`, { method: "POST" }),

  search: (q: string) => get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),

  // ---------- wiki ----------
  wiki: (slug: string) => get<WikiOverview>(`/api/projects/${slug}/wiki`),
  wikiPages: (slug: string, subject: string) =>
    get<WikiPageSummary[]>(`/api/projects/${slug}/wiki/${encodeURIComponent(subject)}/pages`),
  wikiDoc: (slug: string, subject: string, file: string) =>
    get<WikiPageDoc>(`/api/projects/${slug}/wiki/${wikiSub(subject)}/${encodeURIComponent(file)}`),

  async wikiSave(slug: string, subject: string, file: string, req: WikiSaveRequest): Promise<SaveResponse> {
    const res = await fetch(`/api/projects/${slug}/wiki/${wikiSub(subject)}/${encodeURIComponent(file)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });
    if (res.status === 409) {
      const data = (await res.json()) as { current: WikiPageDoc };
      throw new SaveConflict(data.current);
    }
    if (!res.ok) throw new Error(`wiki save failed: ${res.status} ${await res.text()}`);
    return res.json() as Promise<SaveResponse>;
  },

  async wikiCreatePage(req: WikiCreatePageRequest): Promise<{ subject: string; file: string }> {
    const res = await fetch(`/api/projects/${req.slug}/wiki`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "page", ...req }),
    });
    if (!res.ok) throw new Error(`wiki create page failed: ${res.status}`);
    return res.json() as Promise<{ subject: string; file: string }>;
  },

  async wikiCreateSubject(req: WikiCreateSubjectRequest): Promise<{ subject: string }> {
    const res = await fetch(`/api/projects/${req.slug}/wiki`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "subject", ...req }),
    });
    if (!res.ok) throw new Error(`wiki create subject failed: ${res.status} ${await res.text()}`);
    return res.json() as Promise<{ subject: string }>;
  },

  async wikiDelete(slug: string, subject: string, file: string): Promise<void> {
    const res = await fetch(`/api/projects/${slug}/wiki/${wikiSub(subject)}/${encodeURIComponent(file)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error(`wiki delete failed: ${res.status}`);
  },

  async wikiUndoDelete(slug: string, subject: string, file: string): Promise<void> {
    const res = await fetch(
      `/api/projects/${slug}/wiki/${wikiSub(subject)}/${encodeURIComponent(file)}/undo-delete`,
      { method: "POST" },
    );
    if (!res.ok) throw new Error(`wiki undo failed: ${res.status}`);
  },

  wikiHistory: (slug: string, subject: string, file: string) =>
    get<HistoryEntry[]>(`/api/projects/${slug}/wiki/${wikiSub(subject)}/${encodeURIComponent(file)}/history`),
  wikiHistoryVersion: (slug: string, subject: string, file: string, id: string) =>
    get<{ content: string }>(
      `/api/projects/${slug}/wiki/${wikiSub(subject)}/${encodeURIComponent(file)}/history/${id}`,
    ),
  async wikiRestore(slug: string, subject: string, file: string, id: string): Promise<{ mtimeMs: number }> {
    const res = await fetch(
      `/api/projects/${slug}/wiki/${wikiSub(subject)}/${encodeURIComponent(file)}/history/${id}`,
      { method: "POST" },
    );
    if (!res.ok) throw new Error(`wiki restore failed: ${res.status}`);
    return res.json() as Promise<{ mtimeMs: number }>;
  },

  history: (slug: string, file: string) =>
    get<HistoryEntry[]>(`/api/projects/${slug}/memories/${encodeURIComponent(file)}/history`),

  historyVersion: (slug: string, file: string, id: string) =>
    get<{ content: string }>(
      `/api/projects/${slug}/memories/${encodeURIComponent(file)}/history/${id}`,
    ),

  async restore(slug: string, file: string, id: string): Promise<{ mtimeMs: number }> {
    const res = await fetch(
      `/api/projects/${slug}/memories/${encodeURIComponent(file)}/history/${id}`,
      { method: "POST" },
    );
    if (!res.ok) throw new Error(`restore failed: ${res.status}`);
    return res.json() as Promise<{ mtimeMs: number }>;
  },
};

// ---------- hooks ----------

export const useProjects = () =>
  useQuery({ queryKey: ["projects"], queryFn: api.projects });

export const useMemories = (slug: string | null) =>
  useQuery({
    queryKey: ["memories", slug],
    queryFn: () => api.memories(slug!),
    enabled: slug !== null,
  });

export const useDoc = (slug: string | null, file: string | null) =>
  useQuery({
    queryKey: ["doc", slug, file],
    queryFn: () => api.doc(slug!, file!),
    enabled: slug !== null && file !== null,
    staleTime: Infinity, // editor owns the doc after load; SSE/conflicts refresh it
    gcTime: 0,
  });

export const useSearch = (q: string) =>
  useQuery({
    queryKey: ["search", q],
    queryFn: () => api.search(q),
    enabled: q.trim().length > 0,
    placeholderData: (prev) => prev,
  });

export const useWiki = (slug: string | null) =>
  useQuery({
    queryKey: ["wiki", slug],
    queryFn: () => api.wiki(slug!),
    enabled: slug !== null,
  });

export const useWikiPages = (slug: string | null, subject: string | null) =>
  useQuery({
    queryKey: ["wiki-pages", slug, subject],
    queryFn: () => api.wikiPages(slug!, subject!),
    enabled: slug !== null && subject !== null,
  });

export const useWikiDoc = (slug: string | null, subject: string | null, file: string | null) =>
  useQuery({
    queryKey: ["wiki-doc", slug, subject, file],
    queryFn: () => api.wikiDoc(slug!, subject!, file!),
    enabled: slug !== null && subject !== null && file !== null,
    staleTime: Infinity,
    gcTime: 0,
  });

/**
 * Subscribe to server-sent file events; invalidate affected queries and
 * notify the caller (the editor checks whether its open doc changed).
 */
export function useFsEvents(onEvent?: (e: FsEvent) => void) {
  const qc = useQueryClient();
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  useEffect(() => {
    const es = new EventSource("/api/events");
    es.onmessage = (msg) => {
      let event: FsEvent;
      try {
        event = JSON.parse(msg.data) as FsEvent;
      } catch {
        return;
      }
      void qc.invalidateQueries({ queryKey: ["projects"] });
      void qc.invalidateQueries({ queryKey: ["memories", event.slug] });
      onEventRef.current?.(event);
    };
    return () => es.close();
  }, [qc]);
}

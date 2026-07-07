import { Command } from "cmdk";
import { FileText, FolderOpen } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useProjects, useSearch } from "../api.ts";
import type { SearchHit } from "../../shared/types.ts";

export function CommandPalette({
  open,
  onClose,
  onNavigate,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (slug: string, file: string) => void;
}) {
  const [query, setQuery] = useState("");
  const { data: hits } = useSearch(query);
  const { data: projects } = useProjects();

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  // Group hits by project for scannability.
  const grouped = useMemo(() => {
    const groups = new Map<string, { prettyName: string; hits: SearchHit[] }>();
    for (const h of hits ?? []) {
      const g = groups.get(h.slug) ?? { prettyName: h.prettyName, hits: [] };
      g.hits.push(h);
      groups.set(h.slug, g);
    }
    return [...groups.entries()];
  }, [hits]);

  if (!open) return null;

  return (
    <div className="palette-overlay" onMouseDown={onClose}>
      <div onMouseDown={(e) => e.stopPropagation()}>
        <Command className="palette" shouldFilter={false} label="Search memories">
          <Command.Input
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder="Search memories across all projects…"
          />
          <Command.List>
            {query.trim() === "" && (
              <Command.Group heading="Jump to project">
                {projects
                  ?.filter((p) => p.factCount > 0)
                  .map((p) => (
                    <Command.Item
                      key={p.slug}
                      value={`project-${p.slug}`}
                      onSelect={() => {
                        onNavigate(p.slug, "");
                        onClose();
                      }}
                    >
                      <FolderOpen size={14} />
                      <span className="label">{p.prettyName}</span>
                      <span className="sub">{p.factCount} memories</span>
                    </Command.Item>
                  ))}
              </Command.Group>
            )}
            {query.trim() !== "" && (hits?.length ?? 0) === 0 && (
              <Command.Empty>No memories match “{query}”</Command.Empty>
            )}
            {grouped.map(([slug, g]) => (
              <Command.Group key={slug} heading={g.prettyName}>
                {g.hits.map((h) => (
                  <Command.Item
                    key={`${h.slug}/${h.file}`}
                    value={`${h.slug}/${h.file}`}
                    onSelect={() => {
                      onNavigate(h.slug, h.file);
                      onClose();
                    }}
                  >
                    <FileText size={14} />
                    <span className="label">
                      {h.name}
                      {(h.excerpt || h.description) && (
                        <span className="sub" style={{ display: "block" }}>
                          {h.excerpt || h.description}
                        </span>
                      )}
                    </span>
                    {h.type && <span className={`type-chip ${h.type}`}>{h.type}</span>}
                  </Command.Item>
                ))}
              </Command.Group>
            ))}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}

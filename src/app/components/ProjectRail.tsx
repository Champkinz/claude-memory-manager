import { BookOpen, Brain } from "lucide-react";
import { useProjects } from "../api.ts";
import type { ProjectSummary } from "../../shared/types.ts";

/** Split "babyjourney · mobile-app" into namespace + leaf for two-tone display. */
function NameParts({ p }: { p: ProjectSummary }) {
  const sep = " · ";
  const i = p.prettyName.indexOf(sep);
  if (i === -1) return <span className="name">{p.prettyName}</span>;
  return (
    <span className="name">
      <span className="ns">{p.prettyName.slice(0, i + sep.length)}</span>
      {p.prettyName.slice(i + sep.length)}
    </span>
  );
}

export function ProjectRail({
  activeSlug,
  onSelect,
}: {
  activeSlug: string | null;
  onSelect: (slug: string) => void;
}) {
  const { data: projects, isLoading } = useProjects();

  return (
    <nav className="rail">
      <div className="rail-label">Projects</div>
      {isLoading &&
        Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="skeleton" style={{ height: 28, margin: "4px 2px" }} />
        ))}
      {projects
        ?.filter((p) => p.factCount > 0 || p.hasIndex || p.wikiSubjects > 0)
        .map((p) => (
          <button
            key={p.slug}
            className={`rail-item${p.slug === activeSlug ? " active" : ""}`}
            onClick={() => onSelect(p.slug)}
            title={p.launchPath}
          >
            <NameParts p={p} />
            {p.orphanCount > 0 && (
              <span
                className="orphan-dot"
                title={`${p.orphanCount} memor${p.orphanCount === 1 ? "y" : "ies"} missing from MEMORY.md`}
              />
            )}
            {p.wikiSubjects > 0 && (
              <BookOpen size={12} className="rail-wiki" strokeWidth={1.8} aria-label={`${p.wikiSubjects} wiki(s)`} />
            )}
            <span className="count">{p.factCount}</span>
          </button>
        ))}
      {projects && projects.length === 0 && (
        <div className="empty-state" style={{ height: "auto", padding: 20 }}>
          <Brain size={28} strokeWidth={1.5} />
          <div className="hint">No projects with memory found under ~/.claude/projects</div>
        </div>
      )}
    </nav>
  );
}

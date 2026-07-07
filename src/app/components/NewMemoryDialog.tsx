import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, useProjects } from "../api.ts";
import { MEMORY_TYPES, type MemoryType } from "../../shared/types.ts";

const TEMPLATES: Record<MemoryType, string> = {
  user: "\n",
  reference: "\n",
  feedback: "\n\n**Why:** \n\n**How to apply:** \n",
  project: "\n\n**Why:** \n\n**How to apply:** \n",
};

export function NewMemoryDialog({
  defaultSlug,
  onClose,
  onCreated,
}: {
  defaultSlug: string | null;
  onClose: () => void;
  onCreated: (slug: string, file: string) => void;
}) {
  const { data: projects } = useProjects();
  const qc = useQueryClient();
  const [slug, setSlug] = useState(defaultSlug ?? projects?.[0]?.slug ?? "");
  const [type, setType] = useState<MemoryType>("project");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (!slug || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { file } = await api.create({
        slug,
        name: name.trim(),
        description: description.trim(),
        type,
        body: TEMPLATES[type],
      });
      await qc.invalidateQueries({ queryKey: ["memories", slug] });
      await qc.invalidateQueries({ queryKey: ["projects"] });
      onCreated(slug, file);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="dialog-overlay" onMouseDown={onClose}>
      <div className="dialog" onMouseDown={(e) => e.stopPropagation()}>
        <h2>New memory</h2>

        <label>Project</label>
        <select value={slug} onChange={(e) => setSlug(e.target.value)}>
          {projects?.map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.prettyName}
            </option>
          ))}
        </select>

        <label>Type</label>
        <div className="type-picker" style={{ gap: 6 }}>
          {MEMORY_TYPES.map((t) => (
            <button
              key={t}
              className={`type-chip ${t}${type === t ? "" : " off"}`}
              onClick={() => setType(t)}
            >
              {t}
            </button>
          ))}
        </div>

        <label>Name</label>
        <input
          type="text"
          autoFocus
          value={name}
          placeholder="short-kebab-slug or a human title"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void create();
          }}
        />

        <label>Description</label>
        <textarea
          value={description}
          placeholder="One line used for recall relevance and the MEMORY.md index"
          onChange={(e) => setDescription(e.target.value)}
        />

        {error && <div className="banner error" style={{ margin: "12px 0 0" }}>{error}</div>}

        <div className="actions">
          <button className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary" disabled={busy || !name.trim() || !slug} onClick={() => void create()}>
            {busy ? "Creating…" : "Create memory"}
          </button>
        </div>
      </div>
    </div>
  );
}

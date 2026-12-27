"use client";
import { useCallback, useEffect, useState } from "react";
import { UploadDialog } from "./UploadDialog";
import { DocumentPreviewDrawer } from "./DocumentPreviewDrawer";

interface OwnerDocument {
  id: string; title: string; mimeType: string; fileType: string;
  category: string | null; tags: string[]; isFavorite: boolean;
}

export function FileLibrary() {
  const [documents, setDocuments] = useState<OwnerDocument[]>([]);
  const [q, setQ] = useState("");
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [selected, setSelected] = useState<OwnerDocument | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(() => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (favoriteOnly) params.set("favorite", "true");
    fetch(`/api/owner/documents?${params.toString()}`, { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) {
          const body = await r.json().catch(() => null);
          throw new Error(body?.error ?? `Failed to load documents (${r.status})`);
        }
        return r.json();
      })
      .then((body) => {
        setLoadError(null);
        setActionError(null);
        setDocuments(body.documents ?? []);
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : "Failed to load documents");
      });
  }, [q, favoriteOnly]);

  useEffect(() => { load(); }, [load]);

  async function remove(id: string) {
    if (!window.confirm("Delete this document? This cannot be undone.")) return;
    const res = await fetch(`/api/owner/documents/${id}`, { method: "DELETE" });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setActionError(body?.error ?? `Failed to delete document (${res.status})`);
      return;
    }
    load();
  }

  async function toggleFavorite(doc: OwnerDocument) {
    const res = await fetch(`/api/owner/documents/${doc.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isFavorite: !doc.isFavorite }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setActionError(body?.error ?? `Failed to update favorite (${res.status})`);
      return;
    }
    load();
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search by title…"
          className="rounded-lg border px-3 py-2 text-sm"
          style={{ borderColor: "var(--dash-border)", backgroundColor: "var(--dash-surface)" }}
        />
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={favoriteOnly} onChange={(e) => setFavoriteOnly(e.target.checked)} />
          Favorites only
        </label>
        <UploadDialog onUploaded={load} />
      </div>

      {loadError && (
        <div className="mb-4 rounded-xl border p-3 text-sm" style={{ borderColor: "var(--dash-accent-red)", color: "var(--dash-accent-red)" }}>
          {loadError}
        </div>
      )}
      {actionError && (
        <div className="mb-4 rounded-xl border p-3 text-sm" style={{ borderColor: "var(--dash-accent-red)", color: "var(--dash-accent-red)" }}>
          {actionError}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {!loadError && documents.map((doc) => (
          <div key={doc.id} className="rounded-2xl border p-4" style={{ borderColor: "var(--dash-border)", backgroundColor: "var(--dash-surface)" }}>
            <button type="button" className="block w-full text-left" onClick={() => setSelected(doc)}>
              <div className="font-bold" style={{ color: "var(--dash-text-primary)" }}>{doc.title}</div>
              <div className="text-xs" style={{ color: "var(--dash-text-muted)" }}>
                {doc.fileType}{doc.category ? ` · ${doc.category}` : ""}
              </div>
              {doc.tags.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {doc.tags.map((t) => (
                    <span key={t} className="rounded-full px-2 py-0.5 text-[10px]" style={{ backgroundColor: "var(--dash-bg)", color: "var(--dash-accent-cyan)" }}>{t}</span>
                  ))}
                </div>
              )}
            </button>
            <div className="mt-2 flex items-center gap-3 text-xs">
              <button type="button" onClick={() => toggleFavorite(doc)} style={{ color: doc.isFavorite ? "var(--dash-accent-green)" : "var(--dash-text-muted)" }}>
                {doc.isFavorite ? "★ Favorited" : "☆ Favorite"}
              </button>
              <button type="button" onClick={() => remove(doc.id)} style={{ color: "var(--dash-accent-red)" }}>
                Delete
              </button>
            </div>
          </div>
        ))}
        {!loadError && documents.length === 0 && (
          <p className="text-sm" style={{ color: "var(--dash-text-muted)" }}>No documents yet.</p>
        )}
      </div>

      {selected && <DocumentPreviewDrawer document={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}

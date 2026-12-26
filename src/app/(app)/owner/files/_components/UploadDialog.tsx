"use client";
import { useState } from "react";

export function UploadDialog({ onUploaded }: { onUploaded: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [duplicateNotice, setDuplicateNotice] = useState<string | null>(null);

  async function submit(form: FormData) {
    setBusy(true);
    setDuplicateNotice(null);
    try {
      const res = await fetch("/api/owner/documents", { method: "POST", body: form });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Upload failed");
      if (body.duplicateOf) setDuplicateNotice(`Matches existing document ${body.duplicateOf}`);
      onUploaded();
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-xl px-4 py-2 text-sm font-bold"
        style={{ backgroundColor: "var(--dash-accent)", color: "var(--dash-text-on-accent)" }}
      >
        Upload document
      </button>
    );
  }

  return (
    <form
      className="rounded-2xl border p-4"
      style={{ borderColor: "var(--dash-border)" }}
      onSubmit={(e) => { e.preventDefault(); submit(new FormData(e.currentTarget)); }}
    >
      <input name="title" placeholder="Title" required className="mb-2 w-full rounded-lg border px-3 py-2 text-sm" />
      <input name="category" placeholder="Category (optional)" className="mb-2 w-full rounded-lg border px-3 py-2 text-sm" />
      <input name="tags" placeholder="Tags, comma separated" className="mb-2 w-full rounded-lg border px-3 py-2 text-sm" />
      <input name="file" type="file" required className="mb-3 w-full text-sm" />
      {duplicateNotice && <p className="mb-2 text-xs" style={{ color: "var(--dash-accent-amber)" }}>{duplicateNotice}</p>}
      <div className="flex gap-2">
        <button type="submit" disabled={busy} className="rounded-lg px-3 py-1.5 text-sm font-bold" style={{ backgroundColor: "var(--dash-accent-green)" }}>
          {busy ? "Uploading…" : "Upload"}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded-lg px-3 py-1.5 text-sm">Cancel</button>
      </div>
    </form>
  );
}

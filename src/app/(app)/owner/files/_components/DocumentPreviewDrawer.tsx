"use client";
import { useEffect, useState } from "react";

interface OwnerDocument {
  id: string; title: string; mimeType: string; fileType: string;
  category: string | null; tags: string[]; isFavorite: boolean;
}

export function DocumentPreviewDrawer({
  document,
  onClose,
}: {
  document: OwnerDocument;
  onClose: () => void;
}) {
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [textBody, setTextBody] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    (async () => {
      const res = await fetch(`/api/owner/documents/${document.id}`, { cache: "no-store" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `Failed to load document (${res.status})`);
      }
      const body = await res.json();
      if (cancelled) return;
      setDownloadUrl(body.downloadUrl);
      // Safe-preview rule: render markdown/html/json as inert text, never
      // as executable HTML/script. PDF/image go straight to the browser's
      // own native viewer via the signed URL. ZIP is never extracted —
      // only download is offered.
      if (["markdown", "json", "html"].includes(document.fileType)) {
        const textRes = await fetch(body.downloadUrl);
        if (!textRes.ok) throw new Error(`Failed to load preview content (${textRes.status})`);
        if (!cancelled) setTextBody(await textRes.text());
      }
    })().catch((err) => {
      if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load document");
    });
    return () => { cancelled = true; };
  }, [document.id, document.fileType]);

  // The signed URL fetched above is only valid for 60s (see [id]/route.ts's
  // createSignedUrl TTL) — if the drawer has been open longer than that, the
  // stale `downloadUrl` in state would 400 on click. Always fetch a fresh one
  // at click time instead of reusing whatever was loaded on mount.
  async function openFreshDownload() {
    try {
      const res = await fetch(`/api/owner/documents/${document.id}`, { cache: "no-store" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `Failed to refresh download link (${res.status})`);
      }
      const body = await res.json();
      const a = window.document.createElement("a");
      a.href = body.downloadUrl;
      a.download = document.title;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.click();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh download link");
    }
  }

  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full max-w-lg overflow-y-auto border-l p-5"
      style={{ backgroundColor: "var(--dash-surface-solid)", borderColor: "var(--dash-border)" }}>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-lg font-black" style={{ color: "var(--dash-text-primary)" }}>{document.title}</h2>
        <button type="button" onClick={onClose} className="text-sm">Close</button>
      </div>

      {error && (
        <div className="rounded-xl border p-3 text-sm" style={{ borderColor: "var(--dash-accent-red)", color: "var(--dash-accent-red)" }}>
          {error}
        </div>
      )}

      {!error && document.fileType === "image" && downloadUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={downloadUrl} alt={document.title} className="max-w-full rounded-xl" />
      )}
      {!error && document.fileType === "pdf" && downloadUrl && (
        // The site-wide CSP sets object-src 'none', which blocks <embed>/<object>
        // PDF rendering. Open the signed URL in a new tab instead, where the
        // browser's own PDF viewer (not subject to this page's CSP) renders it.
        // A button (not a static <a href>) so a click always fetches a fresh
        // signed URL rather than reusing one that may have expired.
        <button type="button" onClick={openFreshDownload} className="mt-4 inline-block rounded-lg px-3 py-1.5 text-sm font-bold"
          style={{ backgroundColor: "var(--dash-accent)", color: "var(--dash-text-on-accent)" }}>
          Open PDF in new tab
        </button>
      )}
      {!error && ["markdown", "json", "html"].includes(document.fileType) && (
        <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap rounded-xl p-3 text-xs"
          style={{ backgroundColor: "var(--dash-bg)", color: "var(--dash-text-muted)" }}>
          {/* Rendered as plain text, never injected as HTML — this is the
              sandboxed preview for html/markdown/json alike. */}
          {textBody ?? "Loading…"}
        </pre>
      )}
      {!error && document.fileType === "zip" && (
        <p className="text-sm" style={{ color: "var(--dash-text-muted)" }}>
          ZIP contents are not extracted or previewed for safety. Use
          Download to inspect the archive locally.
        </p>
      )}

      {!error && downloadUrl && (
        <button type="button" onClick={openFreshDownload} className="mt-4 inline-block rounded-lg px-3 py-1.5 text-sm font-bold"
          style={{ backgroundColor: "var(--dash-accent)", color: "var(--dash-text-on-accent)" }}>
          Download
        </button>
      )}
    </div>
  );
}

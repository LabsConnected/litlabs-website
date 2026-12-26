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

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/owner/documents/${document.id}`, { cache: "no-store" })
      .then((r) => r.json())
      .then(async (body) => {
        if (cancelled) return;
        setDownloadUrl(body.downloadUrl);
        // Safe-preview rule: render markdown/html/json as inert text, never
        // as executable HTML/script. PDF/image go straight to the browser's
        // own native viewer via the signed URL. ZIP is never extracted —
        // only download is offered.
        if (["markdown", "json", "html"].includes(document.fileType)) {
          const res = await fetch(body.downloadUrl);
          setTextBody(await res.text());
        }
      });
    return () => { cancelled = true; };
  }, [document.id, document.fileType]);

  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full max-w-lg overflow-y-auto border-l p-5"
      style={{ backgroundColor: "var(--dash-surface-solid)", borderColor: "var(--dash-border)" }}>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-lg font-black" style={{ color: "var(--dash-text-primary)" }}>{document.title}</h2>
        <button type="button" onClick={onClose} className="text-sm">Close</button>
      </div>

      {document.fileType === "image" && downloadUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={downloadUrl} alt={document.title} className="max-w-full rounded-xl" />
      )}
      {document.fileType === "pdf" && downloadUrl && (
        <embed src={downloadUrl} type="application/pdf" className="h-[70vh] w-full rounded-xl" />
      )}
      {["markdown", "json", "html"].includes(document.fileType) && (
        <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap rounded-xl p-3 text-xs"
          style={{ backgroundColor: "var(--dash-bg)", color: "var(--dash-text-muted)" }}>
          {/* Rendered as plain text, never injected as HTML — this is the
              sandboxed preview for html/markdown/json alike. */}
          {textBody ?? "Loading…"}
        </pre>
      )}
      {document.fileType === "zip" && (
        <p className="text-sm" style={{ color: "var(--dash-text-muted)" }}>
          ZIP contents are not extracted or previewed for safety. Use
          Download to inspect the archive locally.
        </p>
      )}

      {downloadUrl && (
        <a href={downloadUrl} download={document.title} className="mt-4 inline-block rounded-lg px-3 py-1.5 text-sm font-bold"
          style={{ backgroundColor: "var(--dash-accent)", color: "var(--dash-text-on-accent)" }}>
          Download
        </a>
      )}
    </div>
  );
}

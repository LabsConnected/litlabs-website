"use client";

/**
 * CapabilityAudit — one audit, plain pass/fail (Larry, 2026-12-13:
 * "not one by one forever"). One Run audit button checks chat,
 * search clarify, build, photos, voice, code, files, media,
 * publish-readiness, and plugins against real endpoints/state.
 * No fake greens: a check passes only on evidence gathered here.
 */

import { useCallback, useState } from "react";
import { CheckCircle2, ClipboardCheck, XCircle } from "lucide-react";
import {
  detectIncompleteSearchAsk,
  incompleteSearchClarification,
} from "@/lib/litt-intelligence/search-intent";

interface AuditRow { name: string; pass: boolean; detail: string }

async function fetchOk(url: string): Promise<{ ok: boolean; text: string; status: number }> {
  try {
    const r = await fetch(url, { credentials: "include", cache: "no-store" });
    return { ok: r.ok, text: r.ok ? await r.text() : "", status: r.status };
  } catch {
    return { ok: false, text: "", status: 0 };
  }
}

export default function CapabilityAudit({ projectId }: { projectId: string | null }) {
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [running, setRunning] = useState(false);
  const [ranAt, setRanAt] = useState<string | null>(null);

  const run = useCallback(async () => {
    setRunning(true);
    const out: AuditRow[] = [];
    const health = await fetchOk("/api/health");
    out.push({ name: "Chat", pass: health.ok, detail: health.ok ? "Studio server answering" : `Health check failed (${health.status || "no answer"})` });

    const clarifyOk =
      detectIncompleteSearchAsk("can you search up the nearest") &&
      incompleteSearchClarification("can you search up the nearest").includes("nearest what?") &&
      !detectIncompleteSearchAsk("search up the nearest dog groomer");
    out.push({ name: "Search clarify", pass: clarifyOk, detail: clarifyOk ? "\u201cNearest what?\u201d asked; complete asks search" : "Clarify routing broken" });

    const preview = projectId
      ? await fetchOk(`/api/preview/${encodeURIComponent(projectId)}/index.html`)
      : { ok: false, text: "", status: 0 };
    const title = preview.text.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
    out.push({ name: "Build", pass: preview.ok && Boolean(title), detail: preview.ok ? (title ?? "Page served, no title") : "No built page served yet" });

    const imgs = (preview.text.match(/<img\b/gi) ?? []).length;
    const placeholder = /placeholder\.svg/i.test(preview.text);
    out.push({ name: "Photos", pass: preview.ok && imgs > 0 && !placeholder, detail: placeholder ? `${(preview.text.match(/placeholder\.svg/gi) ?? []).length} placeholder image(s) still in page` : `${imgs} photo(s) in page` });

    const voiceOk = typeof window !== "undefined" && window.isSecureContext && ("speechSynthesis" in window || "webkitSpeechRecognition" in window || "SpeechRecognition" in window);
    out.push({ name: "Voice", pass: voiceOk, detail: voiceOk ? "Speech available on secure link" : "Speech unavailable here (needs secure link)" });

    const files = projectId
      ? await fetchOk(`/api/studio-projects/${encodeURIComponent(projectId)}/files?path=`)
      : { ok: false, text: "", status: 0 };
    out.push({ name: "Code", pass: files.ok, detail: files.ok ? "Project files readable" : "Files API not answering" });
    out.push({ name: "Files", pass: files.ok && /index\.html/.test(files.text), detail: /index\.html/.test(files.text) ? "index.html present" : "index.html not listed" });
    out.push({ name: "Media", pass: preview.ok && imgs > 0, detail: imgs > 0 ? `${imgs} media item(s) referenced` : "No media referenced yet" });
    out.push({ name: "Publish", pass: preview.ok, detail: preview.ok ? "Publish-ready page served (not published)" : "Nothing publishable yet" });

    const conns = await fetchOk("/api/connections");
    let connected = 0;
    try {
      const parsed = JSON.parse(conns.text) as unknown;
      const list = Array.isArray(parsed) ? parsed : ((parsed as { connections?: unknown[] })?.connections ?? []);
      connected = (list as Array<{ isConnected?: boolean; status?: string }>).filter(
        (c) => c.isConnected || c.status === "connected",
      ).length;
    } catch { /* count stays 0 */ }
    out.push({ name: "Plugins", pass: conns.ok, detail: conns.ok ? `${connected} connected` : "Connections API not answering" });

    setRows(out);
    setRanAt(new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    setRunning(false);
  }, [projectId]);

  const passed = rows?.filter((r) => r.pass).length ?? 0;
  return (
    <div className="glass-panel rounded-lg border px-2.5 py-2" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }} data-testid="capability-audit">
      <div className="mb-1 flex items-center gap-1.5">
        <ClipboardCheck size={15} style={{ color: "var(--text-secondary)" }} />
        <span className="text-[10px] font-black uppercase tracking-[0.12em]" style={{ color: "var(--text-secondary)" }}>
          Capability audit{rows ? ` — ${passed}/${rows.length} pass` : ""}{ranAt ? ` · ${ranAt}` : ""}
        </span>
        <button
          type="button"
          onClick={() => void run()}
          disabled={running}
          className="ml-auto rounded-full px-3 py-1 text-[11px] font-black disabled:opacity-50"
          style={{ backgroundColor: "var(--color-accent)", color: "#fff" }}
          data-testid="run-audit"
        >
          {running ? "Running…" : "Run audit"}
        </button>
      </div>
      {rows ? (
        <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
          {rows.map((r) => (
            <div key={r.name} className="flex items-center gap-1.5 py-1 text-[12px]">
              {r.pass
                ? <CheckCircle2 size={13} style={{ color: "var(--color-accent)" }} />
                : <XCircle size={13} style={{ color: "var(--error)" }} />}
              <span className="font-bold" style={{ color: "var(--text-main)" }}>{r.name}</span>
              <span className="truncate" style={{ color: "var(--text-muted)" }}>{r.pass ? "Pass" : "Fail"} — {r.detail}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="py-1 text-[12px]" style={{ color: "var(--text-muted)" }}>
          One check of everything: chat, search, build, photos, voice, code, files, media, publish, plugins.
        </p>
      )}
    </div>
  );
}

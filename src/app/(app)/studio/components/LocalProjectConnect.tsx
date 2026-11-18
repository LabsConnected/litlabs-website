"use client";

import { useEffect, useState } from "react";
import { useClerkAuth } from "@/hooks/useClerkAuth";

interface DiscoveredProject {
  path: string;
  name: string;
  hasGit: boolean;
  projectish: boolean;
}

interface Device {
  id: string;
  name: string;
  revokedAt: string | null;
}

/**
 * Local Project Bridge — connect a folder on the paired device.
 *
 * Flow: ensure a device pairing exists (POST /api/local-devices pairs
 * the configured terminal instance — the fingerprint is server-derived,
 * the client only names it), list candidate folders via discovery,
 * then register with explicit write/AI consents. Nothing is granted
 * implicitly: both checkboxes default OFF.
 */
export default function LocalProjectConnect({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (projectId: string) => void;
}) {
  const { getToken } = useClerkAuth();
  const [device, setDevice] = useState<Device | null>(null);
  const [candidates, setCandidates] = useState<DiscoveredProject[]>([]);
  const [discoveryDisabled, setDiscoveryDisabled] = useState(false);
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [writeAccess, setWriteAccess] = useState(false);
  const [execAccess, setExecAccess] = useState(false);
  const [aiAccess, setAiAccess] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const headers = async () => {
    const token = await getToken?.();
    return {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const h = await headers();
        let devRes = await fetch("/api/local-devices", { headers: h });
        const devPayload = (await devRes.json().catch(() => null)) as {
          devices?: Device[];
          error?: string;
        } | null;
        if (!devRes.ok) throw new Error(devPayload?.error ?? `Devices failed (${devRes.status})`);
        let active = (devPayload?.devices ?? []).find((d) => !d.revokedAt) ?? null;
        if (!active) {
          // No pairing yet — pair the configured device explicitly.
          devRes = await fetch("/api/local-devices", {
            method: "POST",
            headers: h,
            body: JSON.stringify({}),
          });
          const pairPayload = (await devRes.json().catch(() => null)) as {
            device?: Device;
            error?: string;
          } | null;
          if (!devRes.ok) throw new Error(pairPayload?.error ?? `Pairing failed (${devRes.status})`);
          active = pairPayload?.device ?? null;
        }
        if (cancelled) return;
        setDevice(active);

        const discRes = await fetch("/api/local-projects/discover", { headers: h });
        const disc = (await discRes.json().catch(() => null)) as {
          projects?: DiscoveredProject[];
          disabled?: boolean;
          error?: string;
        } | null;
        if (!cancelled) {
          if (discRes.ok) {
            setCandidates(disc?.projects ?? []);
            setDiscoveryDisabled(disc?.disabled === true);
          } else {
            setDiscoveryDisabled(true);
          }
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Setup failed");
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    if (!device || !path.trim() || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const h = await headers();
      const res = await fetch("/api/studio-projects", {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          sourceType: "local",
          name: name.trim(),
          path: path.trim(),
          deviceId: device.id,
          writeAccess,
          execAccess,
          aiAccess,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      const payload = (await res.json().catch(() => null)) as {
        project?: { id?: string };
        error?: string;
      } | null;
      if (!res.ok) throw new Error(payload?.error ?? `Registration failed (${res.status})`);
      const projectId = payload?.project?.id;
      if (projectId) onCreated(projectId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Registration failed");
    } finally {
      setBusy(false);
    }
  };

  const inputStyle = {
    borderColor: "var(--studio-border, #d1d5db)",
    backgroundColor: "var(--studio-surface, #fff)",
    color: "var(--text-primary, #111)",
  } as const;

  return (
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Connect local folder"
      data-testid="local-project-connect"
    >
      <div
        className="w-full max-w-md rounded-2xl border p-5 shadow-2xl"
        style={{
          borderColor: "var(--studio-border, #d1d5db)",
          backgroundColor: "var(--studio-elevated, #fff)",
          color: "var(--text-primary, #111)",
        }}
      >
        <div className="mb-1 text-sm font-black">Connect a local folder</div>
        <p className="mb-4 text-xs leading-relaxed" style={{ color: "var(--text-muted, #666)" }}>
          Bind a folder on this device — it stays in place and is never copied.
          Reads are always allowed; writes and AI access require your explicit consent.
        </p>

        {error && (
          <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs font-bold text-red-600">
            {error}
          </div>
        )}

        <label className="mb-1 block text-[11px] font-bold uppercase tracking-wide" style={{ color: "var(--text-muted, #666)" }}>
          Device
        </label>
        <div className="mb-3 rounded-lg border px-3 py-2 text-xs font-bold" style={inputStyle}>
          {device ? device.name : "Pairing…"}
        </div>

        <label className="mb-1 block text-[11px] font-bold uppercase tracking-wide" style={{ color: "var(--text-muted, #666)" }}>
          Project folder
        </label>
        {candidates.length > 0 && (
          <select
            className="mb-2 w-full rounded-lg border px-3 py-2 text-xs font-bold"
            style={inputStyle}
            value={candidates.some((c) => c.path === path) ? path : ""}
            onChange={(e) => {
              const picked = candidates.find((c) => c.path === e.target.value);
              if (picked) {
                setPath(picked.path);
                if (!name) setName(picked.name);
              }
            }}
            aria-label="Discovered folders"
          >
            <option value="">Choose a discovered folder…</option>
            {candidates.map((c) => (
              <option key={c.path} value={c.path}>
                {c.name}
                {c.hasGit ? " (git)" : ""}
                {c.projectish ? "" : " — may not be a project"}
              </option>
            ))}
          </select>
        )}
        {discoveryDisabled && (
          <p className="mb-2 text-[11px]" style={{ color: "var(--text-muted, #666)" }}>
            Folder discovery is not configured on this device — enter the path manually.
          </p>
        )}
        <input
          type="text"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="E:\VideoChat\videochat"
          className="mb-3 w-full rounded-lg border px-3 py-2 text-xs"
          style={inputStyle}
          aria-label="Project folder path"
        />

        <label className="mb-1 block text-[11px] font-bold uppercase tracking-wide" style={{ color: "var(--text-muted, #666)" }}>
          Project name
        </label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="CHATTERBOX X"
          className="mb-3 w-full rounded-lg border px-3 py-2 text-xs"
          style={inputStyle}
          aria-label="Project name"
        />

        <label className="mb-3 flex items-start gap-2 text-xs" style={{ color: "var(--text-primary, #111)" }}>
          <input
            type="checkbox"
            checked={writeAccess}
            onChange={(e) => setWriteAccess(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-bold">Allow file edits</span>
            <span className="block text-[11px]" style={{ color: "var(--text-muted, #666)" }}>
              LiTT may create, edit, rename, and delete files in this folder.
            </span>
          </span>
        </label>

        <label className="mb-3 flex items-start gap-2 text-xs" style={{ color: "var(--text-primary, #111)" }}>
          <input
            type="checkbox"
            checked={execAccess}
            onChange={(e) => setExecAccess(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-bold">Allow commands &amp; preview</span>
            <span className="block text-[11px]" style={{ color: "var(--text-muted, #666)" }}>
              LiTT may run commands and start a dev preview. Commands can also
              change files — grant this only if you trust the project.
            </span>
          </span>
        </label>

        <label className="mb-4 flex items-start gap-2 text-xs" style={{ color: "var(--text-primary, #111)" }}>
          <input
            type="checkbox"
            checked={aiAccess}
            onChange={(e) => setAiAccess(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-bold">Allow AI to read files</span>
            <span className="block text-[11px]" style={{ color: "var(--text-muted, #666)" }}>
              File contents may be sent to the configured AI provider. Secret-looking
              values are redacted first. Without this, LiTT cannot read the files.
            </span>
          </span>
        </label>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border px-3 py-1.5 text-xs font-bold"
            style={{ borderColor: "var(--studio-border, #d1d5db)", color: "var(--text-secondary, #444)" }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || !device || !path.trim() || !name.trim()}
            className="rounded-lg px-3 py-1.5 text-xs font-black text-white disabled:opacity-50"
            style={{ backgroundColor: "var(--litt-primary, #6366f1)" }}
            data-testid="local-project-connect-submit"
          >
            {busy ? "Connecting…" : "Connect folder"}
          </button>
        </div>
      </div>
    </div>
  );
}

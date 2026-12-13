"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  FileText,
  Image as ImageIcon,
  Video,
  Music,
  Camera,
  Mic,
  Link as LinkIcon,
  FolderOpen,
  X,
  Paperclip,
  Library,
  History,
  Puzzle,
  Globe,
  Presentation,
  Smartphone,
  Github,
  HardDrive,
  Mail,
  Calendar,
  CreditCard,
  Database,
  TrainFront,
  Workflow,
  Telescope,
  Gamepad2,
  Table2,
  Clock,
  Phone,
  MessageSquare,
  BookOpen,
  Wand2,
  AudioLines,
  ChevronRight,
} from "lucide-react";
import { ACCEPT_STRINGS, MAX_ATTACHMENTS, isLinkUrl } from "../lib/attachment-types";

// ---------------------------------------------------------------------------
// Inline SVG icons for lucide-react gaps (pinned to ^1.24.0)
// ---------------------------------------------------------------------------

function ScreenCaptureIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none shrink-0">
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function RecordVideoIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none shrink-0">
      <rect x="2" y="6" width="14" height="12" rx="2" />
      <path d="M22 8l-6 4 6 4V8z" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Menu items
// ---------------------------------------------------------------------------

interface MenuItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  desc?: string;
}

const MENU_ITEMS: MenuItem[] = [
  { id: "files", label: "Upload files", icon: <FileText size={14} className="pointer-events-none shrink-0" />, desc: "PDF, DOCX, TXT, MD, CSV, JSON, ZIP" },
  { id: "images", label: "Upload images", icon: <ImageIcon size={14} className="pointer-events-none shrink-0" />, desc: "PNG, JPG, WEBP, GIF, SVG, HEIC" },
  { id: "video", label: "Upload video", icon: <Video size={14} className="pointer-events-none shrink-0" />, desc: "MP4, MOV, WEBM" },
  { id: "audio", label: "Upload audio", icon: <Music size={14} className="pointer-events-none shrink-0" />, desc: "MP3, WAV, M4A, OGG, FLAC" },
  { id: "camera", label: "Take photo", icon: <Camera size={14} className="pointer-events-none shrink-0" /> },
  { id: "record-video", label: "Record video", icon: <RecordVideoIcon size={14} /> },
  { id: "record-audio", label: "Record audio", icon: <Mic size={14} className="pointer-events-none shrink-0" /> },
  { id: "screen", label: "Capture screen", icon: <ScreenCaptureIcon size={14} /> },
  { id: "link", label: "Paste link", icon: <LinkIcon size={14} className="pointer-events-none shrink-0" />, desc: "YouTube, website, GitHub" },
  { id: "project-file", label: "Choose project file", icon: <FolderOpen size={14} className="pointer-events-none shrink-0" /> },
];

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface AttachmentMenuProps {
  open: boolean;
  onClose: () => void;
  onFiles: (files: FileList) => void;
  onCamera: () => void;
  onRecordVideo: () => void;
  onRecordAudio: () => void;
  onScreenCapture: () => void;
  onLink: (url: string) => void;
  onProjectFile: () => void;
  /** Insert a starter prompt into the composer (Add-to-chat actions). */
  onPrompt?: (text: string) => void;
  onPlugin?: (label: string) => void;
  attachmentCount: number;
  anchorRect: DOMRect | null;
  /** Ref to the trigger button so outside-click can exclude it */
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}

export default function AttachmentMenu({
  open,
  onClose,
  onFiles,
  onCamera,
  onRecordVideo,
  onRecordAudio,
  onScreenCapture,
  onLink,
  onProjectFile,
  onPrompt,
  onPlugin,
  attachmentCount,
  anchorRect,
  triggerRef,
}: AttachmentMenuProps) {
  const [linkInput, setLinkInput] = useState("");
  const [showLinkInput, setShowLinkInput] = useState(false);
  const filesInputRef = useRef<HTMLInputElement>(null);
  const imagesInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const [connections, setConnections] = useState<Record<string, { isConnected?: boolean; connectUrl?: string; externalAccountName?: string | null }>>({});
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  useEffect(() => {
    if (!open || connectionsLoaded) return;
    let cancelled = false;
    fetch("/api/connections")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        const map: Record<string, { isConnected?: boolean; connectUrl?: string; externalAccountName?: string | null }> = {};
        for (const item of data?.overview ?? []) map[item.provider] = item;
        setConnections(map);
        setConnectionsLoaded(true);
      })
      .catch(() => { if (!cancelled) setConnectionsLoaded(true); });
    return () => { cancelled = true; };
  }, [open, connectionsLoaded]);
  const promptAction = (text: string) => { onPrompt?.(text); handleClose(); };

  const handleClose = useCallback(() => {
    setShowLinkInput(false);
    setLinkInput("");
    onClose();
  }, [onClose]);

  // Close on outside click — excludes the trigger button to prevent
  // the mousedown-close + click-reopen race.
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current && !menuRef.current.contains(target)) {
        // Don't close if the click was on the trigger button itself —
        // the trigger's onClick will handle toggling.
        if (triggerRef?.current && triggerRef.current.contains(target)) return;
        handleClose();
      }
    };
    // Delay to avoid the opening click immediately closing
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handler);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handler);
    };
  }, [open, handleClose, triggerRef]);

  // Close on Escape key
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, handleClose]);

  // Focus link input when shown
  useEffect(() => {
    if (showLinkInput && linkInputRef.current) {
      linkInputRef.current.focus();
    }
  }, [showLinkInput]);

  // The component now stays mounted while closed (its hidden file inputs
  // must outlive the menu — see below), so reset the link sub-view
  // explicitly whenever the menu closes.
  useEffect(() => {
    if (!open) {
      setShowLinkInput(false);
      setLinkInput("");
    }
  }, [open ]);

  const canAdd = attachmentCount < MAX_ATTACHMENTS;

  function handleAction(id: string) {
    if (!canAdd) return;
    switch (id) {
      case "files":
        filesInputRef.current?.click();
        break;
      case "images":
        imagesInputRef.current?.click();
        break;
      case "video":
        videoInputRef.current?.click();
        break;
      case "audio":
        audioInputRef.current?.click();
        break;
      case "camera":
        onCamera();
        handleClose();
        break;
      case "record-video":
        onRecordVideo();
        handleClose();
        break;
      case "record-audio":
        onRecordAudio();
        handleClose();
        break;
      case "screen":
        onScreenCapture();
        handleClose();
        break;
      case "link":
        setShowLinkInput(true);
        break;
      case "project-file":
        onProjectFile();
        handleClose();
        break;
    }
    // Deliberately NO handleClose() for the file-picker actions above.
    // The native picker (an external activity on Android) returns the
    // selection to the hidden input's change event. Closing the menu here
    // used to unmount that input while the picker was still open, so the
    // selection had no element to return to — no change event, no chip,
    // no error. The menu now stays open behind the picker and the input's
    // own onChange closes it once the selection has actually arrived.
  }

  function handleLinkSubmit() {
    const url = linkInput.trim();
    if (isLinkUrl(url)) {
      onLink(url);
      handleClose();
    }
  }

  // Position the menu above the anchor
  const style: React.CSSProperties = anchorRect
    ? {
        position: "fixed",
        bottom: window.innerHeight - anchorRect.top + 4,
        left: anchorRect.left,
        zIndex: 150,
      }
    : { position: "absolute", bottom: "100%", left: 0, zIndex: 150 };

  return (
    <>
      {/* Hidden file inputs — ALWAYS mounted, even while the menu panel
          is closed. Android's file picker is an external activity: the
          selection is delivered to this input's change event when the
          picker returns, which only works if the input is still in the
          document at that moment. The parent keeps this component mounted
          for the same reason; only the visible panel below is gated on
          `open`.
          The inputs are `sr-only`, NOT `hidden` (display:none): a
          programmatic .click() on a display:none file input opens the
          chooser in desktop Chrome but is silently ignored by Android
          WebView (the in-app browser), which is exactly how "Upload
          images" could be tapped on a phone and nothing at all would
          happen (live evidence 2026-12-05). sr-only keeps the input
          rendered — 1px, clipped, invisible — so the chooser can open
          everywhere. */}
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept={ACCEPT_STRINGS.files}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) onFiles(e.target.files);
          e.target.value = "";
          handleClose();
        }}
      />
      <input
        ref={imagesInputRef}
        type="file"
        multiple
        accept={ACCEPT_STRINGS.images}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) onFiles(e.target.files);
          e.target.value = "";
          handleClose();
        }}
      />
      <input
        ref={videoInputRef}
        type="file"
        multiple
        accept={ACCEPT_STRINGS.video}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) onFiles(e.target.files);
          e.target.value = "";
          handleClose();
        }}
      />
      <input
        ref={audioInputRef}
        type="file"
        multiple
        accept={ACCEPT_STRINGS.audio}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) onFiles(e.target.files);
          e.target.value = "";
          handleClose();
        }}
      />

      {open && (
      <div
        ref={menuRef}
        style={{
          ...style,
          width: showLinkInput ? 300 : "min(400px, calc(100vw - 16px))",
          maxHeight: "86vh",
          overflowY: "auto",
          backgroundColor: "var(--studio-elevated)",
          borderColor: "var(--studio-border)",
          backdropFilter: "blur(16px)",
          boxShadow: "0 20px 50px rgba(14, 60, 26, 0.18)",
        }}
        className="rounded-xl border p-1.5 shadow-2xl"
        data-testid="attachment-menu"
      >
        {showLinkInput ? (
          <div className="p-1.5">
            <div className="mb-2 flex items-center gap-2">
              <LinkIcon size={13} className="pointer-events-none shrink-0" style={{ color: "var(--text-muted)" }} />
              <span className="text-[11px] font-bold" style={{ color: "var(--text-secondary)" }}>
                Paste a link
              </span>
            </div>
            <input
              ref={linkInputRef}
              type="url"
              value={linkInput}
              onChange={(e) => setLinkInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleLinkSubmit();
                }
                if (e.key === "Escape") handleClose();
              }}
              placeholder="https://youtube.com/watch?v=..."
              className="w-full rounded-lg border px-2.5 py-2 text-[12px] outline-none focus:border-[#a9c48f]"
              style={{
                backgroundColor: "var(--studio-card)",
                borderColor: "var(--studio-border-strong)",
                color: "var(--text-primary)",
              }}
            />
            <div className="mt-2 flex gap-1.5">
              <button
                type="button"
                onClick={handleLinkSubmit}
                disabled={!isLinkUrl(linkInput.trim())}
                className="flex-1 rounded-lg px-2.5 py-1.5 text-[11px] font-bold transition disabled:opacity-40"
                style={{
                  backgroundColor: "rgba(23,122,54,0.12)",
                  color: "#0c5a26",
                }}
              >
                Add link
              </button>
              <button
                type="button"
                onClick={() => { setShowLinkInput(false); setLinkInput(""); }}
                className="rounded-lg px-2.5 py-1.5 text-[11px] font-bold transition hover:bg-black/5"
                style={{ color: "var(--text-muted)" }}
              >
                Back
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5" data-testid="add-to-chat-menu">
            <div className="flex items-center px-2.5 py-2">
              <button type="button" onClick={handleClose} aria-label="Close add to chat" className="grid h-8 w-8 place-items-center rounded-lg hover:bg-black/5" style={{ color: "var(--text-muted)" }}><X size={16} /></button>
              <span className="flex-1 text-center text-[14px] font-black" style={{ color: "var(--text-primary)" }}>Add to chat</span>
              <span className="h-8 w-8" />
            </div>
            {!canAdd && (
              <div className="px-2.5 py-1.5 text-[10px] font-bold" style={{ color: "#b91c1c" }}>
                Attachment limit reached ({MAX_ATTACHMENTS})
              </div>
            )}
            <div className="grid grid-cols-3 gap-2 px-1 pb-2">
              {[
                { id: "camera", label: "Camera", icon: <Camera size={20} /> },
                { id: "images", label: "Picture", icon: <ImageIcon size={20} /> },
                { id: "files", label: "File", icon: <Paperclip size={20} /> },
              ].map((tile) => (
                <button key={tile.id} type="button" disabled={!canAdd} onClick={() => handleAction(tile.id)} className="flex flex-col items-center gap-1.5 rounded-2xl px-2 py-3.5 text-[12px] font-bold transition hover:bg-black/5 disabled:opacity-40" style={{ backgroundColor: "var(--studio-card)", color: "var(--text-primary)" }}>
                  {tile.icon}{tile.label}
                </button>
              ))}
            </div>
            {[
              { label: "Library", icon: <Library size={16} />, action: () => handleAction("project-file") },
              { label: "Recent tasks", icon: <History size={16} />, prompt: "Show my recent tasks and what is still open." },
              { label: "Skills", icon: <Puzzle size={16} />, prompt: "What skills can you use for this project? List them plainly." },
            ].map((row) => (
              <button key={row.label} type="button" onClick={() => row.action ? row.action() : promptAction(row.prompt!)} className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2.5 text-left text-[13px] font-semibold transition hover:bg-black/5" style={{ color: "var(--text-primary)" }}>
                <span style={{ color: "var(--text-muted)" }}>{row.icon}</span>{row.label}
              </button>
            ))}
            <div className="my-1.5 border-t" style={{ borderColor: "var(--studio-border)" }} />
            {[
              { label: "Build website", icon: <Globe size={16} />, prompt: "Build a professional website for: " },
              { label: "Create slides", icon: <Presentation size={16} />, prompt: "Create slides about: " },
              { label: "Develop apps", icon: <Smartphone size={16} />, prompt: "Develop an app that: " },
              { label: "Create image", icon: <ImageIcon size={16} />, prompt: "Create an image of: " },
              { label: "Create video", icon: <Video size={16} />, prompt: "Create a video of: " },
              { label: "Edit image", icon: <Wand2 size={16} />, prompt: "Edit this image: " },
              { label: "Generate audio", icon: <AudioLines size={16} />, prompt: "Generate audio: " },
              { label: "Create games", icon: <Gamepad2 size={16} />, prompt: "Create a game: " },
              { label: "Create spreadsheet", icon: <Table2 size={16} />, prompt: "Create a spreadsheet for: " },
              { label: "Research", icon: <Telescope size={16} />, prompt: "Research this on the web with sources: " },
            ].map((row) => (
              <button key={row.label} type="button" onClick={() => promptAction(row.prompt)} className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2.5 text-left text-[13px] font-semibold transition hover:bg-black/5" style={{ color: "var(--text-primary)" }}>
                <span style={{ color: "var(--text-muted)" }}>{row.icon}</span>{row.label}
              </button>
            ))}
            <div className="my-1.5 border-t" style={{ borderColor: "var(--studio-border)" }} />
            <div className="px-2.5 py-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Plugins</div>
            {[
              { provider: "github", label: "GitHub", icon: <Github size={16} />, prompt: "Use GitHub for this project: " },
              { provider: "google-drive", label: "Google Drive", icon: <HardDrive size={16} />, prompt: "Use Google Drive: " },
              { provider: "gmail", label: "Gmail", icon: <Mail size={16} />, prompt: "Use Gmail: " },
              { provider: "google-calendar", label: "Calendar", icon: <Calendar size={16} />, prompt: "Use my calendar: " },
              { provider: "stripe", label: "Stripe", icon: <CreditCard size={16} />, prompt: "Use Stripe: " },
              { provider: "supabase", label: "Supabase", icon: <Database size={16} />, prompt: "Use Supabase: " },
              { provider: "railway", label: "Railway", icon: <TrainFront size={16} />, prompt: "Use Railway: " },
              { provider: "n8n", label: "n8n", icon: <Workflow size={16} />, prompt: "Use n8n: " },
            ].map((plugin) => {
              const conn = connections[plugin.provider];
              const connected = Boolean(conn?.isConnected);
              return (
                <button key={plugin.provider} type="button" data-testid={`plugin-${plugin.provider}`}
                  onClick={() => {
                    if (connected) { onPlugin?.(plugin.label); handleClose(); return; }
                    window.location.href = conn?.connectUrl || "/settings/connections";
                  }}
                  className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2.5 text-left text-[13px] font-semibold transition hover:bg-black/5" style={{ color: "var(--text-primary)" }}>
                  <span style={{ color: "var(--text-muted)" }}>{plugin.icon}</span>
                  <span className="flex-1">{plugin.label}</span>
                  <span className="text-[10px] font-bold" style={{ color: connected ? "#177a36" : "var(--text-muted)" }}>
                    {!connectionsLoaded ? "Checking…" : connected ? (conn?.externalAccountName || "Connected") : "Connect"}
                  </span>
                  <ChevronRight size={14} style={{ color: "var(--text-muted)" }} />
                </button>
              );
            })}
            <div className="my-1.5 border-t" style={{ borderColor: "var(--studio-border)" }} />
            <div className="px-2.5 py-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Attach</div>
            {MENU_ITEMS.filter((i) => !["files", "images", "camera"].includes(i.id)).map((item) => (
              <button key={item.id} type="button" onClick={() => handleAction(item.id)} disabled={!canAdd} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-black/5 disabled:opacity-40" style={{ color: "var(--text-secondary)" }}>
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg" style={{ backgroundColor: "rgba(23,122,54,0.08)", color: "#177a36" }}>{item.icon}</span>
                <span className="min-w-0 flex-1"><span className="block text-[11px] font-bold">{item.label}</span>{item.desc && <span className="block truncate text-[9px]" style={{ color: "var(--text-muted)" }}>{item.desc}</span>}</span>
              </button>
            ))}
            <div className="my-1.5 border-t" style={{ borderColor: "var(--studio-border)" }} />
            {[
              { label: "Scheduled tasks", icon: <Clock size={16} /> },
              { label: "Phone", icon: <Phone size={16} /> },
              { label: "Email", icon: <Mail size={16} /> },
              { label: "Chat mode", icon: <MessageSquare size={16} /> },
              { label: "Playbook", icon: <BookOpen size={16} /> },
            ].map((row) => (
              <div key={row.label} aria-disabled="true" className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2.5 text-[13px] font-semibold opacity-50" style={{ color: "var(--text-primary)" }}>
                <span style={{ color: "var(--text-muted)" }}>{row.icon}</span>
                <span className="flex-1">{row.label}</span>
                <span className="rounded-full px-2 py-0.5 text-[9px] font-black" style={{ backgroundColor: "var(--studio-card)", color: "var(--text-muted)" }}>Coming soon</span>
              </div>
            ))}
          </div>
        )}
      </div>
      )}
    </>
  );
}

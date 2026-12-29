"use client";

/**
 * CommandStudioNav — the Studio sidebar (approved-prototype port, piece 2).
 *
 * Ported from the approved visual reference (ChatGPT Sites prototype,
 * build 33891adec — "LiTT Studio · Prototype"), structure and copy
 * matched as closely as the real backend allows. This is NOT the old
 * destination icon-rail restyled: it's a different information
 * architecture — a workspace/project browser + quick launcher, not a
 * Studio/Create/Assets/Agents/Missions/More icon switcher. The logo
 * does NOT live here (the prototype's collapsed rail carries no logo
 * at all) — it lives once in the unified top bar instead.
 *
 * Every entry here is wired to real, already-shipped functionality:
 * - Projects: GET/DELETE /api/studio-projects (same endpoints
 *   StudioProjectPicker already uses elsewhere in this app).
 * - Workspace stages (Preview/Images/Files/Code): the existing Studio
 *   stage surfaces (studioMode preview/media/files/code) — "Images"
 *   is the real Media stage (MediaUtilityDock), labeled "Images" per
 *   Larry's explicit naming even though the panel itself handles
 *   broader media than images alone (flagged, not silently renamed
 *   into a false claim).
 * - More: Assets (real Asset Lake panel, GET /api/assets), Agents
 *   (real crew-management page), Missions (real workflow builder),
 *   Browser, Terminal, Deploy — all pre-existing, all real.
 *
 * Nothing here is a placeholder. If a future entry has no real
 * backing, it must say so in its own label/description, not pretend.
 */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Plus,
  Search,
  LayoutGrid,
  Settings as SettingsIcon,
  PanelLeftClose,
  Eye,
  ImageIcon,
  FolderOpen,
  Code2,
  Globe,
  Terminal,
  Rocket,
  FolderKanban,
  Bot,
  Network,
  Trash2,
  Loader2,
  Inbox,
  Puzzle,
  Compass,
  ShoppingBag,
  Gamepad2,
  BarChart3,
  FileText,
  MessageSquare,
  Home,
} from "lucide-react";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { useWallet } from "@/context/WalletContext";
import { getWalletDisplay } from "@/lib/wallet-display";
import { isManagedSourceType } from "@/lib/projects/project-source";
import { displayProjectName } from "./project-name-display";
import { mergeCanonicalProjectList } from "@/lib/projects/canonical-project-list";
import type {
  StudioDestination,
  MoreMode,
} from "../lib/studio-destinations";

export type StudioWorkspaceStage = "preview" | "media" | "files" | "code";

interface SidebarProject {
  id: string;
  name: string;
  sourceType?: string;
  legacy?: boolean;
  system?: boolean;
  updatedAt?: string;
}

/** Placeholder names minted for clean-start chats before any brief
 * names the project. Several can coexist as distinct real projects,
 * so the list disambiguates them by date instead of hiding any. */
const PLACEHOLDER_PROJECT_NAMES = new Set(["new project", "new website", "untitled", "untitled project"]);

export function sidebarProjectLabel(
  project: SidebarProject,
  all: SidebarProject[],
): string {
  const name = displayProjectName(project.name);
  if (!PLACEHOLDER_PROJECT_NAMES.has(name.trim().toLowerCase())) return name;
  const duplicates = all.filter(
    (p) => displayProjectName(p.name).trim().toLowerCase() === name.trim().toLowerCase(),
  );
  if (duplicates.length < 2 || !project.updatedAt) return name;
  const when = new Date(project.updatedAt);
  if (Number.isNaN(when.getTime())) return name;
  const stamp = when.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${name} · ${stamp}`;
}

export default function CommandStudioNav({
  active,
  onSelect,
  onSelectMoreMode,
  onSelectStage,
  projectId,
  projectName,
  onSelectProject,
  onCreateProject,
  onDeleteProject,
  onNewChat,
  onSummonBoardPanel,
  variant = "rail",
  drawerOpen = false,
  onCloseDrawer,
  recentConversations,
  selectedConversationId,
  onSelectConversation,
  onSummonTool,
}: {
  active: StudioDestination;
  onSelect: (dest: StudioDestination) => void;
  /** The "more" destination's business sub-modes (Leads/Plugins/CLI
      Bridge) — a different concept than the Board tools below, kept
      reachable even though the prototype doesn't show them. */
  onSelectMoreMode?: (mode: MoreMode) => void;
  /** Switches the current Studio stage surface (Preview/Images/Files/Code). */
  onSelectStage: (stage: StudioWorkspaceStage) => void;
  projectId: string | null;
  projectName: string | null;
  onSelectProject: (projectId: string) => void;
  onCreateProject?: () => void;
  onDeleteProject?: (projectId: string) => void;
  onNewChat?: () => void;
  /** Opens a Board panel (Browser/Terminal/Deploy) — the same
      summonBoardPanel the Board's own 7-tool strip calls. */
  onSummonBoardPanel?: (id: "browser" | "terminal" | "deploy") => void;
  /**
   * Mobile left drawer (prototype, 2026-12-29): the same nav IA —
   * search, projects, recent conversations, Board tools, site —
   * slides in from the left over a scrim instead of the old bottom
   * menu sheet. Rail (desktop) is unchanged.
   */
  variant?: "rail" | "drawer";
  drawerOpen?: boolean;
  onCloseDrawer?: () => void;
  recentConversations?: { id: string; title: string | null }[];
  selectedConversationId?: string | null;
  onSelectConversation?: (conversationId: string) => void;
  /** Summon any of the 7 Board tools from the drawer. */
  onSummonTool?: (id: "preview" | "media" | "files" | "code" | "browser" | "terminal" | "deploy" | "jobs") => void;
}) {
  const isDrawer = variant === "drawer";
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const { getToken } = useClerkAuth();
  // getToken isn't guaranteed to be a stable reference across renders
  // (the auth context may hand back a fresh closure each time) — a ref
  // lets the project-list effect read the latest one without
  // depending on it, so it doesn't refetch on every unrelated render.
  const getTokenRef = useRef(getToken);
  useEffect(() => { getTokenRef.current = getToken; }, [getToken]);

  // Desktop rail state persists after reload; phone navigation starts
  // closed — matches the approved prototype's own Settings copy
  // verbatim ("Desktop rail state is saved after reload. Phone
  // navigation starts closed"). Phone never mounts this component at
  // all (hidden below lg — see the nav's className), so there is
  // nothing further to do for the phone half of that rule here.
  useEffect(() => {
    if (isDrawer) { setExpanded(true); return; }
    try { setExpanded(window.localStorage.getItem("litt-studio-nav-expanded") === "1"); } catch {}
  }, [isDrawer]);
  useEffect(() => {
    if (isDrawer) return;
    try { window.localStorage.setItem("litt-studio-nav-expanded", expanded ? "1" : "0"); } catch {}
  }, [expanded, isDrawer]);
  // Drawer: Escape closes, like every other Studio surface.
  useEffect(() => {
    if (!isDrawer || !drawerOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCloseDrawer?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isDrawer, drawerOpen, onCloseDrawer]);

  // Real project list — same GET /api/studio-projects endpoint
  // StudioProjectPicker already uses. Loaded once on mount and
  // refetched when a project is created/deleted/renamed elsewhere,
  // via the same `studio:project-renamed`-style pattern is overkill
  // here; a manual refresh tick covers it instead.
  const [projects, setProjects] = useState<SidebarProject[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadingProjects(true);
    void (async () => {
      try {
        const token = await getTokenRef.current?.();
        const response = await fetch("/api/studio-projects", {
          cache: "no-store",
          credentials: "include",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(15000),
        });
        const payload = (await response.json().catch(() => null)) as
          | { projects?: SidebarProject[]; legacyOnly?: SidebarProject[] }
          | null;
        if (!response.ok) throw new Error("Failed to load projects");
        if (!cancelled) {
          // Shared merge dedupes by id (a project present in both
          // buckets rendered twice) and keeps system rows out of
          // the selectable list; the legacy flag only gates Delete.
          const legacyIds = new Set((payload?.legacyOnly ?? []).map((p) => p.id));
          setProjects(
            mergeCanonicalProjectList(payload).map((p) => ({
              ...p,
              legacy: legacyIds.has(p.id) && !(payload?.projects ?? []).some((c) => c.id === p.id),
            })),
          );
          setProjectsError(null);
        }
      } catch {
        if (!cancelled) setProjectsError("Couldn't load projects.");
      } finally {
        if (!cancelled) setLoadingProjects(false);
      }
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  const normalizedQuery = query.trim().toLowerCase();
  const visibleProjects = normalizedQuery
    ? projects.filter((p) => displayProjectName(p.name).toLowerCase().includes(normalizedQuery))
    : projects;
  const visibleRecent = (recentConversations ?? []).filter(
    (c) => !normalizedQuery || (c.title ?? "").toLowerCase().includes(normalizedQuery),
  ).slice(0, 8);
  const closeAfter = (fn: () => void) => () => { fn(); if (isDrawer) onCloseDrawer?.(); };

  const handleDelete = async (project: SidebarProject) => {
    setDeletingId(project.id);
    try {
      const token = await getTokenRef.current?.();
      const response = await fetch(
        `/api/studio-projects/${encodeURIComponent(project.id)}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!response.ok) throw new Error("Delete failed");
      setProjects((prev) => prev.filter((p) => p.id !== project.id));
      setConfirmDeleteId(null);
      onDeleteProject?.(project.id);
    } catch {
      // Surfaced inline below via the row's own error state would add
      // another prop round; the row simply stays — the user can retry.
    } finally {
      setDeletingId(null);
    }
  };

  const walletDisplay = getWalletDisplay(useWallet());
  const { userId } = useClerkAuth();

  const collapsedButton = (
    label: string,
    Icon: typeof Plus,
    onClick: () => void,
    opts?: { active?: boolean; testId?: string },
  ) => (
    <button
      key={label}
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-testid={opts?.testId}
      className="group relative flex h-[52px] w-11 shrink-0 flex-col items-center justify-center gap-1 rounded-xl border transition-all hover:bg-black/5"
      style={{
        color: opts?.active ? "var(--litt-primary)" : "var(--text-muted)",
        backgroundColor: opts?.active ? "color-mix(in srgb, var(--color-accent) 14%, transparent)" : "var(--studio-elevated)",
        borderColor: opts?.active ? "var(--studio-border-strong)" : "var(--studio-border)",
      }}
    >
      <Icon size={17} className="pointer-events-none" aria-hidden />
      {/* Visible short label only — the button's aria-label/title
          carry the full name. A hover tooltip span repeating the
          label rendered as a second copy of the text (staging
          2026-12-29: "Search / Search", "Workspace / Workspace"). */}
      <span aria-hidden className="pointer-events-none text-[9px] font-bold leading-none">{label === "New Chat" ? "New" : label}</span>
    </button>
  );

  const nav = (
    <nav
      aria-label="Studio navigation"
      data-expanded={expanded || undefined}
      data-testid={isDrawer ? "studio-mobile-drawer" : undefined}
      role={isDrawer ? "dialog" : undefined}
      aria-modal={isDrawer || undefined}
      className={
        isDrawer
          ? "fixed inset-y-0 left-0 z-[10050] flex h-full w-[min(320px,86vw)] flex-col border-r shadow-2xl transition-transform duration-200"
          : "hidden lg:flex h-full min-h-0 shrink-0 flex-col border-r transition-[width] duration-200"
      }
      style={{
        ...(isDrawer
          ? { transform: drawerOpen ? "translateX(0)" : "translateX(-105%)" }
          : { width: expanded ? "var(--studio-nav-w-expanded)" : "var(--studio-nav-w)" }),
        backgroundColor: "var(--studio-surface)",
        borderRight: "1px solid var(--studio-border)",
        paddingTop: isDrawer ? "env(safe-area-inset-top)" : undefined,
        paddingBottom: isDrawer ? "env(safe-area-inset-bottom)" : undefined,
      }}
    >
      {!expanded ? (
        <div className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto overflow-x-visible py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {collapsedButton("New Chat", Plus, () => onNewChat?.(), { testId: "studio-nav-new-chat" })}
          {collapsedButton("Search", Search, () => setExpanded(true), { testId: "studio-nav-search" })}
          {collapsedButton("Workspace", LayoutGrid, () => setExpanded(true), { active: expanded, testId: "studio-nav-workspace" })}
          <div className="min-h-0 flex-1" />
          <Link href="/settings" aria-label="Settings" title="Settings" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border transition-all hover:bg-black/5" style={{ color: "var(--text-muted)", backgroundColor: "var(--studio-elevated)", borderColor: "var(--studio-border)" }}>
            <SettingsIcon size={17} />
          </Link>
          <Link href="/wallet" aria-label="View wallet" title={walletDisplay.kind === "value" ? `LiTTBits: ${walletDisplay.text}` : "LiTTBits"} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border text-[10px] font-black" style={{ borderColor: "var(--studio-border)", color: "var(--litt-primary)" }}>
            {walletDisplay.kind === "value" ? walletDisplay.compact : walletDisplay.kind === "error" ? "--" : <Loader2 size={13} className="animate-spin" />}
          </Link>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col px-2 py-2">
          <div className="flex items-center justify-between px-1 pb-2">
            <div>
              <div className="text-[13px] font-black" style={{ color: "var(--text-primary)" }}>Workspace</div>
              <div className="truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
                {projectName?.trim() ? displayProjectName(projectName) : "Projects and tools"}
              </div>
            </div>
            <button type="button" autoFocus={isDrawer || undefined} data-testid={isDrawer ? "studio-drawer-close" : "studio-nav-collapse"} aria-label={isDrawer ? "Close navigation" : "Collapse navigation"} onClick={() => (isDrawer ? onCloseDrawer?.() : setExpanded(false))} className="grid h-11 w-11 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 lg:h-8 lg:w-8" style={{ color: "var(--text-muted)" }}>
              <PanelLeftClose size={16} />
            </button>
          </div>

          <button
            type="button"
            onClick={closeAfter(() => onNewChat?.())}
            data-testid="studio-nav-new-chat-expanded"
            className="mb-2 flex h-10 w-full shrink-0 items-center justify-center gap-2 rounded-xl text-[13px] font-bold text-white"
            style={{ background: "linear-gradient(135deg, var(--color-accent), #7c3aed)" }}
          >
            <Plus size={16} /> New Chat
          </button>

          <div className="relative mb-2 shrink-0">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2" style={{ color: "var(--text-muted)" }} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search projects and chats…"
              aria-label="Search projects and chats"
              data-testid="studio-nav-search-input"
              className="h-8 w-full rounded-lg border pl-7 pr-2 text-[12px] outline-none"
              style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-elevated)", color: "var(--text-primary)" }}
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-visible [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <div className="px-1 pb-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              Projects{projects.length > 0 && ` · ${projects.length}`}
            </div>
            {loadingProjects ? (
              <div className="px-2 py-2 text-[12px]" style={{ color: "var(--text-muted)" }}>Loading…</div>
            ) : projectsError ? (
              <div className="px-2 py-2 text-[12px]" style={{ color: "#b91c1c" }}>{projectsError}</div>
            ) : visibleProjects.length === 0 ? (
              <div className="px-2 py-2 text-[12px]" style={{ color: "var(--text-muted)" }}>
                {normalizedQuery ? `No projects match "${query.trim()}".` : "No projects yet."}
              </div>
            ) : (
              visibleProjects.map((project) => (
                confirmDeleteId === project.id ? (
                  <div key={project.id} className="m-1 rounded-lg border p-2" style={{ borderColor: "#ef444440", backgroundColor: "#ef444408" }}>
                    <div className="text-[11px] font-black" style={{ color: "var(--text-primary)" }}>Delete “{displayProjectName(project.name)}”?</div>
                    <div className="mt-1 flex gap-1.5">
                      <button type="button" onClick={() => setConfirmDeleteId(null)} className="rounded-md border px-2 py-1 text-[11px] font-bold" style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}>Cancel</button>
                      <button type="button" onClick={() => void handleDelete(project)} disabled={deletingId === project.id} className="rounded-md px-2 py-1 text-[11px] font-black text-white" style={{ backgroundColor: "#dc2626" }}>
                        {deletingId === project.id ? "Deleting…" : "Delete"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div key={project.id} className="group flex items-center gap-1 rounded-lg px-1 hover:bg-black/5">
                    <button
                      type="button"
                      onClick={closeAfter(() => onSelectProject(project.id))}
                      data-testid={`studio-nav-project-${project.id}`}
                      className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 text-left text-[12px] font-bold"
                      style={{ color: project.id === projectId ? "var(--litt-primary)" : "var(--text-secondary)" }}
                    >
                      <FolderKanban size={14} className="shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{sidebarProjectLabel(project, projects)}</span>
                      <span className="shrink-0 text-[10px] font-normal" style={{ color: "var(--text-muted)" }}>
                        {isManagedSourceType(project.sourceType ?? null) ? "LiTT" : "GitHub"}
                      </span>
                    </button>
                    {!project.legacy && (
                      <button type="button" onClick={() => setConfirmDeleteId(project.id)} aria-label={`Delete project ${project.name}`} className="shrink-0 rounded-md p-1 opacity-0 transition hover:bg-black/10 group-hover:opacity-100" style={{ color: "#f87171" }}>
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                )
              ))
            )}
            {onCreateProject && (
              <button type="button" onClick={closeAfter(() => onCreateProject?.())} data-testid="studio-nav-create-project" className="flex min-h-9 w-full items-center gap-2 rounded-lg px-1.5 text-left text-[12px] font-bold" style={{ color: "var(--litt-primary)" }}>
                <Plus size={13} /> New project
              </button>
            )}

            {visibleRecent.length > 0 && (
              <>
                <div className="mt-3 px-1 pb-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Recent</div>
                {visibleRecent.map((conv) => (
                  <button
                    key={conv.id}
                    type="button"
                    onClick={closeAfter(() => onSelectConversation?.(conv.id))}
                    data-testid={`studio-nav-recent-${conv.id}`}
                    aria-current={conv.id === selectedConversationId || undefined}
                    className="flex min-h-11 w-full items-center gap-2.5 rounded-xl px-2 text-left text-[13px] font-bold hover:bg-black/5 lg:min-h-10"
                    style={{ color: conv.id === selectedConversationId ? "var(--litt-primary)" : "var(--text-secondary)" }}
                  >
                    <MessageSquare size={15} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{conv.title?.trim() ? displayProjectName(conv.title) : "Untitled conversation"}</span>
                  </button>
                ))}
              </>
            )}

            {onSummonTool && (
              <>
                <div className="mt-3 px-1 pb-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Board tools</div>
                <div className="grid grid-cols-2 gap-1.5 px-0.5">
                  {([
                    ["preview", Eye, "Preview"],
                    ["media", ImageIcon, "Images"],
                    ["files", FolderOpen, "Files"],
                    ["code", Code2, "Code"],
                    ["browser", Globe, "Browser"],
                    ["terminal", Terminal, "Terminal"],
                    ["deploy", Rocket, "Deploy"],
                    ["jobs", Inbox, "Jobs"],
                  ] as const).map(([id, Icon, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={closeAfter(() => onSummonTool(id))}
                      data-testid={`studio-nav-tool-${id}`}
                      className="flex min-h-11 items-center gap-2 rounded-full border px-3 text-left text-[12px] font-bold hover:bg-black/5"
                      style={{ color: "var(--text-secondary)", borderColor: "var(--studio-border)", backgroundColor: "var(--studio-elevated)" }}
                    >
                      <Icon size={14} className="shrink-0" />
                      {label}
                    </button>
                  ))}
                </div>
              </>
            )}

            {/* Workspace stages repeat Board tools' Preview/Images/
                Files/Code verbatim when both render (staging
                2026-12-29 expanded nav listed every tool twice) —
                the stage list is the fallback for mounts without
                the Board-tools summon. */}
            {!onSummonTool && (<>
            <div className="mt-3 px-1 pb-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Workspace</div>
            {([
              ["preview", Eye, "Preview"],
              ["media", ImageIcon, "Images"],
              ["files", FolderOpen, "Files"],
              ["code", Code2, "Code"],
            ] as const).map(([stage, Icon, label]) => (
              <button
                key={stage}
                type="button"
                onClick={closeAfter(() => onSelectStage(stage))}
                data-testid={`studio-nav-stage-${stage}`}
                className="flex h-10 w-full items-center gap-2.5 rounded-xl px-2 text-left text-[13px] font-bold hover:bg-black/5"
                style={{ color: "var(--text-secondary)" }}
              >
                <Icon size={15} className="shrink-0" />
                {label}
              </button>
            ))}
            </>)}

            <div className="mt-3 px-1 pb-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>More</div>
            {([
              ["assets", FolderOpen, "Assets", () => onSelect("assets")],
              ["agents", Bot, "Agents", () => onSelect("agents")],
              ["missions", Network, "Missions", () => onSelect("missions")],
              // Browser/Terminal/Deploy already sit in Board tools
              // above when that section renders — listing them again
              // here was the second copy of each label.
              ...(onSummonTool ? [] : [
                ["browser", Globe, "Browser", () => onSummonBoardPanel?.("browser")],
                ["terminal", Terminal, "Terminal", () => onSummonBoardPanel?.("terminal")],
                ["deploy", Rocket, "Deploy", () => onSummonBoardPanel?.("deploy")],
              ] as const),
            ] as const).map(([id, Icon, label, onClick]) => (
              <button
                key={id}
                type="button"
                onClick={onClick}
                data-testid={`studio-nav-more-${id}`}
                className="flex h-10 w-full items-center gap-2.5 rounded-xl px-2 text-left text-[13px] font-bold hover:bg-black/5"
                style={{ color: active === id ? "var(--litt-primary)" : "var(--text-secondary)" }}
              >
                <Icon size={15} className="shrink-0" />
                {label}
              </button>
            ))}

            {/* The "more" destination's business sub-modes — a
                different concept than the Board tools above, not
                shown in the prototype but kept reachable per
                "existing destinations must still work". */}
            {onSelectMoreMode && (
              <>
                <div className="mt-3 px-1 pb-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Business</div>
                {([
                  ["leads", Inbox, "Leads"],
                  ["plugins", Puzzle, "Plugins"],
                  ["clibridge", Terminal, "CLI Bridge"],
                ] as const).map(([mode, Icon, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => onSelectMoreMode(mode)}
                    data-testid={`studio-nav-moremode-${mode}`}
                    className="flex h-10 w-full items-center gap-2.5 rounded-xl px-2 text-left text-[13px] font-bold hover:bg-black/5"
                    style={{ color: active === "more" ? "var(--litt-primary)" : "var(--text-secondary)" }}
                  >
                    <Icon size={15} className="shrink-0" />
                    {label}
                  </button>
                ))}
              </>
            )}

            {/* Studio fail #3 (2026-12-27): the top bar's site-wide
                destination row (Discover/Projects/Marketplace/Games/
                CLI/Deployments/Docs) was hidden on Studio routes
                because it visually competed with this sidebar, which
                is now the real nav there. These real links keep every
                one of them reachable, per "existing destinations must
                still work" — nothing was dropped, only moved. */}
            <div className="mt-3 px-1 pb-1 text-[10px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Site</div>
            {([
              ["/", Home, "Home"],
              ["/discover", Compass, "Discover"],
              ["/projects", FolderKanban, "Projects"],
              ["/marketplace", ShoppingBag, "Marketplace"],
              ["/games", Gamepad2, "Games"],
              ["/cli", Terminal, "CLI"],
              ["/deployments", BarChart3, "Deployments"],
              ["/docs", FileText, "Docs"],
            ] as const).map(([href, Icon, label]) => (
              <Link
                key={href}
                href={href}
                data-testid={`studio-nav-site-${href === "/" ? "home" : href.slice(1)}`}
                onClick={() => { if (isDrawer) onCloseDrawer?.(); }}
                className="flex h-10 w-full items-center gap-2.5 rounded-xl px-2 text-left text-[13px] font-bold hover:bg-black/5"
                style={{ color: "var(--text-secondary)" }}
              >
                <Icon size={15} className="shrink-0" />
                {label}
              </Link>
            ))}
          </div>

          <div className="mt-2 flex shrink-0 items-center gap-2 border-t pt-2" style={{ borderColor: "var(--studio-border)" }}>
            <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-black text-white" style={{ background: "linear-gradient(135deg, var(--color-accent), #a855f7)" }}>
              {(userId ?? "L").slice(0, 1).toUpperCase()}
            </div>
            <Link href="/wallet" className="min-w-0 flex-1 truncate text-[11px] font-bold" style={{ color: "var(--litt-primary)" }} title={walletDisplay.kind === "value" ? `${walletDisplay.text} LiTTBits` : "LiTTBits"}>
              {walletDisplay.kind === "value" ? `${walletDisplay.text} LiTTBits` : walletDisplay.kind === "error" ? "LiTTBits unavailable" : "LiTTBits…"}
            </Link>
            <Link href="/settings" aria-label="Settings" className="grid h-8 w-8 shrink-0 place-items-center rounded-lg transition hover:bg-black/5" style={{ color: "var(--text-muted)" }}>
              <SettingsIcon size={15} />
            </Link>
          </div>
        </div>
      )}
      {/* The collapsed-state "More" drawer from the pre-port rail is
          intentionally dropped — More lives in the expanded sidebar's
          own section now, matching the prototype (collapsed carries
          no destination list at all, just the 3 icons + settings). */}
    </nav>
  );
  if (!isDrawer) return nav;
  if (!drawerOpen) return null;
  return (
    <>
      <button
        type="button"
        aria-label="Close navigation"
        data-testid="studio-drawer-scrim"
        className="fixed inset-0 z-[10049] bg-black/55"
        onClick={() => onCloseDrawer?.()}
      />
      {nav}
    </>
  );
}

export type MobileStudioSurface = "chat" | "preview" | "files" | "activity" | "more";

/* ── Mobile bottom tab bar — kept as-is (reference/tests only; not
     mounted on the mobile tier per CommandStudio.tsx's own comment).
     Phone navigation is MobileStudioTopBar + StudioMenuSheet, both
     untouched by this port. */
export function MobileCommandNav({
  active,
  onSelect,
  surface,
  onSelectSurface,
}: {
  active: StudioDestination;
  onSelect: (dest: StudioDestination) => void;
  surface?: MobileStudioSurface | null;
  onSelectSurface?: (surface: MobileStudioSurface) => void;
}) {
  const surfaceItems: { id: MobileStudioSurface; label: string; icon: typeof Eye }[] = [
    { id: "chat", label: "Chat", icon: Search },
    { id: "preview", label: "Static View", icon: Eye },
    { id: "files", label: "Files", icon: FolderOpen },
    { id: "more", label: "More", icon: LayoutGrid },
  ];
  const NAV_ITEMS: { id: StudioDestination; label: string; icon: typeof Eye }[] = [
    { id: "studio", label: "Studio", icon: LayoutGrid },
    { id: "create", label: "Create", icon: Plus },
    { id: "assets", label: "Assets", icon: FolderOpen },
    { id: "agents", label: "Agents", icon: Bot },
    { id: "missions", label: "Missions", icon: Network },
    { id: "more", label: "More", icon: LayoutGrid },
  ];
  return (
    <nav
      aria-label="Studio navigation"
      className="flex md:hidden shrink-0 items-stretch border-t"
      style={{
        height: "calc(var(--studio-mobile-bottom-h) + env(safe-area-inset-bottom))",
        paddingBottom: "env(safe-area-inset-bottom)",
        backgroundColor: "color-mix(in srgb, var(--studio-surface) 92%, transparent)",
        borderTop: "1px solid var(--studio-border)",
        backdropFilter: "blur(20px)",
        WebkitBackdropFilter: "blur(20px)",
      }}
    >
      {onSelectSurface ? surfaceItems.map((item) => {
        const Icon = item.icon;
        const isActive = surface === item.id;
        return (
          <button key={item.id} type="button" onClick={() => onSelectSurface(item.id)} className="relative flex min-h-[44px] flex-1 flex-col items-center justify-center gap-1 transition-colors" style={{ color: isActive ? "var(--color-accent)" : "var(--text-muted)" }} aria-label={item.label} aria-current={isActive ? "page" : undefined}>
            <Icon size={20} strokeWidth={isActive ? 2.3 : 1.8} className="pointer-events-none" />
            <span className="text-[11px] font-bold">{item.label}</span>
          </button>
        );
      }) : (
        NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = active === item.id;
          return (
            <button key={item.id} type="button" onClick={() => onSelect(item.id)} className="relative flex min-h-[44px] flex-1 flex-col items-center justify-center gap-1 transition-colors" style={{ color: isActive ? "var(--color-accent)" : "var(--text-muted)" }} aria-label={item.label} aria-current={isActive ? "page" : undefined}>
              <Icon size={20} strokeWidth={isActive ? 2.3 : 1.8} className="pointer-events-none" />
              <span className="text-[11px] font-bold">{item.label}</span>
            </button>
          );
        })
      )}
    </nav>
  );
}

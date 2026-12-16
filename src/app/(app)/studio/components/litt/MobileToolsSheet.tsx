"use client";

/**
 * MobileToolsSheet — bottom-sheet content for the LiTT Studio mobile redesign.
 *
 * Consolidates the Code, Canvas, Preview, Files, Terminal, and Activity entry
 * points ("Build") into a single sheet on mobile, plus first-class media
 * tools (Image, Video, Audio, Music) as a Home-like 2x2 tile grid ("Create").
 * Pure presentational content: the parent wires each entry to the existing
 * CommandStudio handlers.
 *
 * Visual language follows MissionCards' QuickAction chip styling (cyan icon on
 * a faint cyan wash, hairline border), enlarged to a full-width 56px touch row.
 */

import type { ComponentType, CSSProperties } from "react";
import { Activity, Bot, Download, Film, FolderOpen, Gauge, Hammer, Image as ImageIcon, Inbox, Layout, MessageSquare, Mic, Play, Plug, Settings as SettingsIcon, Terminal, Plus, X, Globe, Presentation, AppWindow, Scissors, Gamepad2, Sheet, Search, Puzzle } from "lucide-react";
import type { StudioTask } from "@/lib/studio/task-types";
import { AutoPopupsSwitch } from "../PopupAreaControls";

const ACCENT = "var(--color-accent)";
const CARD_BORDER = "rgba(255,255,255,0.07)";
const TOOLS_BG = "color-mix(in srgb, var(--color-accent) 7%, transparent)";

export interface MobileToolsSheetProps {
  /** Returns to the chat surface — the phone menu's way back (layout card). */
  onOpenChat?: () => void;
  /** Starts a fresh conversation from inside the menu. */
  onNewChat?: () => void;
  /** Exports the current conversation (chat-bar cleanup, 2026-11-20:
   *  the transcript's floating "⋯" download button is gone; export
   *  lives here and in the desktop Conversation menu). */
  onExportChat?: () => void;
  /** Opens the unified assistant + model selector (chat-bar cleanup,
   *  2026-11-20: its trigger left the composer row; the selector opens
   *  on demand from this menu). */
  onOpenSelector?: () => void;
  /** Opens the Build status sheet (MissionCards) — the run-status home
   *  on mobile now that the status strip is out of the chat header. */
  onOpenBuildStatus?: () => void;
  /** Execution mode (PLAN/ACT/AUTO) — displayed and switchable here,
   *  in the chat's menu, instead of a permanent strip in the chat. */
  executionMode?: "plan" | "act" | "auto";
  onExecutionModeChange?: (mode: "plan" | "act" | "auto") => void;
  onOpenCode: () => void;
  onOpenCanvas: () => void;
  onOpenPreview: () => void;
  onOpenFiles: () => void;
  onOpenTerminal: () => void;
  onOpenActivity: () => void;
  onOpenImage: () => void;
  onOpenVideo: () => void;
  onOpenAudio: () => void;
  onOpenMusic: () => void;
  /** Opens the Leads inbox (More destination) — form submissions from
   *  the owner's published sites. Optional so existing sheet usages
   *  without a Leads route stay valid. */
  onOpenLeads?: () => void;
  /** Approved mockup direction (Larry, 2026-12-15): visible FREE ONLY,
   *  current model, and plain provider choices. OWNER stays free-only;
   *  Ollama Pair / Your API Connect are connect actions, never paid
   *  fallback and never Larry's accounts for customers. */
  modelLabel?: string;
  onCreatePrompt?: (prompt: string) => void;
  onOpenPlugins?: () => void;
  tasks?: StudioTask[];
  activeTaskId?: string | null;
  onSelectTask?: (task: StudioTask) => void;
  onCreateTask?: () => void;
  onCloseTask?: (task: StudioTask) => void;
  closedTasks?: StudioTask[];
  onReopenTask?: (task: StudioTask) => void;
}

type IconType = ComponentType<{ size?: number | string; strokeWidth?: number | string; className?: string; style?: CSSProperties }>;

type CreateTile = {
  id: string;
  label: string;
  description: string;
  icon: IconType;
  onOpen: (props: MobileToolsSheetProps) => () => void;
};

const CREATE_TILES: CreateTile[] = [
  { id: "website", label: "Website", description: "Build a website", icon: Globe, onOpen: (p) => () => p.onCreatePrompt?.("Build a website for: ") },
  { id: "slides", label: "Slides", description: "Make a presentation", icon: Presentation, onOpen: (p) => () => p.onCreatePrompt?.("Make slides about: ") },
  { id: "apps", label: "Apps", description: "Build an app", icon: AppWindow, onOpen: (p) => () => p.onCreatePrompt?.("Build an app that: ") },
  { id: "image", label: "Image", description: "Generate images", icon: ImageIcon, onOpen: (p) => p.onOpenImage },
  { id: "video", label: "Video", description: "Generate video", icon: Film, onOpen: (p) => p.onOpenVideo },
  { id: "edit", label: "Edit", description: "Edit media or code", icon: Scissors, onOpen: (p) => () => p.onCreatePrompt?.("Edit this: ") },
  { id: "audio", label: "Audio", description: "Voiceover & speech", icon: Mic, onOpen: (p) => p.onOpenAudio },
  { id: "games", label: "Games", description: "Build a game", icon: Gamepad2, onOpen: (p) => () => p.onCreatePrompt?.("Build a game: ") },
  { id: "spreadsheet", label: "Spreadsheet", description: "Sheets and tables", icon: Sheet, onOpen: (p) => () => p.onCreatePrompt?.("Make a spreadsheet for: ") },
  { id: "research", label: "Research", description: "Search and summarize", icon: Search, onOpen: (p) => () => p.onCreatePrompt?.("Research: ") },
];

type ToolRow = {
  id: string;
  label: string;
  description: string;
  icon: IconType;
  onOpen: (props: MobileToolsSheetProps) => () => void;
};

const TOOL_ROWS: ToolRow[] = [
  {
    id: "code",
    label: "Open Code",
    description: "Browse and edit workspace files",
    icon: Hammer,
    onOpen: (p) => p.onOpenCode,
  },
  {
    id: "canvas",
    label: "Open Canvas & Design",
    description: "Visual canvas builder",
    icon: Layout,
    onOpen: (p) => p.onOpenCanvas,
  },
  {
    id: "preview",
    label: "Open Preview",
    description: "Live preview of your project",
    icon: Play,
    onOpen: (p) => p.onOpenPreview,
  },
  {
    id: "files",
    label: "Open Files",
    description: "Project file browser",
    icon: FolderOpen,
    onOpen: (p) => p.onOpenFiles,
  },
  {
    id: "terminal",
    label: "Open Terminal",
    description: "Run commands in the workspace",
    icon: Terminal,
    onOpen: (p) => p.onOpenTerminal,
  },
  {
    id: "activity",
    label: "View Activity",
    description: "Agent activity and tool calls",
    icon: Activity,
    onOpen: (p) => p.onOpenActivity,
  },
];

function ToolRowButton({
  id,
  label,
  description,
  icon: Icon,
  onClick,
}: {
  id: string;
  label: string;
  description: string;
  icon: ToolRow["icon"];
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      data-testid={`mobile-tool-${id}`}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        width: "100%",
        minHeight: 56,
        padding: "10px 14px",
        borderRadius: 12,
        border: `1px solid ${CARD_BORDER}`,
        backgroundColor: TOOLS_BG,
        cursor: "pointer",
        textAlign: "left",
        color: "var(--text-main)",
      }}
    >
      <Icon size={18} strokeWidth={2} className="pointer-events-none shrink-0" style={{ color: ACCENT }} />
      <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text-main)" }}>{label}</span>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{description}</span>
      </span>
    </button>
  );
}

function SectionHeader({ children }: { children: string }) {
  return (
    <div
      style={{
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: "0.08em",
        textTransform: "uppercase",
        color: "var(--text-muted)",
        padding: "6px 4px 0",
      }}
    >
      {children}
    </div>
  );
}

function CreateTileButton({
  id,
  label,
  description,
  icon: Icon,
  onClick,
}: {
  id: string;
  label: string;
  description: string;
  icon: IconType;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      data-testid={`mobile-tool-${id}`}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        justifyContent: "center",
        gap: 6,
        width: "100%",
        minHeight: 84,
        padding: "12px 14px",
        borderRadius: 12,
        border: `1px solid ${CARD_BORDER}`,
        backgroundColor: TOOLS_BG,
        cursor: "pointer",
        textAlign: "left",
        color: "var(--text-main)",
      }}
    >
      <Icon size={22} strokeWidth={2} className="pointer-events-none shrink-0" style={{ color: ACCENT }} />
      <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text-main)" }}>{label}</span>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{description}</span>
      </span>
    </button>
  );
}

export default function MobileToolsSheet(props: MobileToolsSheetProps) {
  return (
    <div data-testid="mobile-tools-sheet" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {(props.onOpenChat || props.onNewChat || props.onExportChat) && (
        <>
          <SectionHeader>Chat</SectionHeader>
          {props.onOpenChat && (
            <ToolRowButton
              id="chat"
              label="Back to chat"
              description="Return to the conversation"
              icon={MessageSquare}
              onClick={props.onOpenChat}
            />
          )}
          {props.onNewChat && (
            <ToolRowButton
              id="new-chat"
              label="New chat"
              description="Start a fresh conversation"
              icon={Plus}
              onClick={props.onNewChat}
            />
          )}
          {props.onExportChat && (
            <ToolRowButton
              id="export-chat"
              label="Export chat"
              description="Download this conversation"
              icon={Download}
              onClick={props.onExportChat}
            />
          )}
        </>
      )}
      <>
          <SectionHeader>Assistant</SectionHeader>
          <div data-testid="mobile-free-only" style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderRadius: 12, border: `1px solid ${CARD_BORDER}`, backgroundColor: TOOLS_BG }}>
            <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: "0.06em", color: ACCENT }}>FREE ONLY</span>
            <span style={{ fontSize: 11, color: "var(--text-muted)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{props.modelLabel ?? "Auto Free"}</span>
          </div>
          {props.onOpenSelector && (
            <ToolRowButton
              id="selector"
              label="Assistant & model"
              description="Choose the assistant and model"
              icon={Bot}
              onClick={props.onOpenSelector}
            />
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }} data-testid="mobile-provider-choices">
            {[
              { id: "auto-free", label: "Auto Free" },
              { id: "groq", label: "Groq" },
              { id: "gemini", label: "Gemini" },
            ].map((choice) => (
              <button key={choice.id} type="button" data-testid={`mobile-provider-${choice.id}`} onClick={props.onOpenSelector} style={{ minHeight: 44, borderRadius: 12, border: `1px solid ${CARD_BORDER}`, backgroundColor: TOOLS_BG, color: "var(--text-main)", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{choice.label}</button>
            ))}
            <a href="/settings/connections" data-testid="mobile-provider-ollama-pair" style={{ display: "grid", placeItems: "center", minHeight: 44, borderRadius: 12, border: `1px solid ${CARD_BORDER}`, backgroundColor: TOOLS_BG, color: "var(--text-main)", fontSize: 12, fontWeight: 700, textDecoration: "none" }}>Ollama Pair</a>
            <a href="/settings/connections" data-testid="mobile-provider-api-connect" style={{ display: "grid", placeItems: "center", minHeight: 44, borderRadius: 12, border: `1px solid ${CARD_BORDER}`, backgroundColor: TOOLS_BG, color: "var(--text-main)", fontSize: 12, fontWeight: 700, textDecoration: "none" }}>Your API Connect</a>
          </div>
          {props.executionMode && props.onExecutionModeChange && (
            <div
              role="group"
              aria-label="Execution mode"
              data-testid="mobile-execution-mode"
              style={{
                display: "flex",
                gap: 6,
                padding: 6,
                borderRadius: 12,
                border: `1px solid ${CARD_BORDER}`,
                backgroundColor: TOOLS_BG,
              }}
            >
              {(
                [
                  { id: "plan", label: "PLAN" },
                  { id: "act", label: "ACT" },
                  { id: "auto", label: "AUTO" },
                ] as const
              ).map((m) => {
                const isActive = m.id === props.executionMode;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => props.onExecutionModeChange?.(m.id)}
                    aria-pressed={isActive}
                    data-testid={`mobile-execution-mode-${m.id}`}
                    style={{
                      flex: 1,
                      minHeight: 44,
                      borderRadius: 8,
                      fontSize: 12,
                      fontWeight: 700,
                      cursor: "pointer",
                      color: isActive ? "var(--text-main)" : "var(--text-muted)",
                      backgroundColor: isActive
                        ? "color-mix(in srgb, var(--color-accent) 14%, transparent)"
                        : "transparent",
                      boxShadow: isActive
                        ? "inset 0 0 0 1px color-mix(in srgb, var(--color-accent) 40%, transparent)"
                        : "none",
                    }}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>
          )}
      </>
      {/* The pop-up area's own "Auto pop-ups" switch (Larry, 2026-11-25):
          on mobile there is no right-side area chrome, so the switch's
          reachable homes are this sheet and the work peek itself. Same
          component, same store as the desktop area chrome. */}
      <>
        <SectionHeader>Pop-ups</SectionHeader>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 12px",
            borderRadius: 12,
            border: `1px solid ${CARD_BORDER}`,
            backgroundColor: TOOLS_BG,
          }}
          data-testid="mobile-auto-popups-row"
        >
          <span style={{ fontSize: 12, fontWeight: 700, color: "var(--text-main)", flex: 1 }}>
            Peeks while LiTT works
          </span>
          <AutoPopupsSwitch labelId="mobile-tools-auto-label" />
        </div>
      </>
      {props.tasks && props.tasks.length > 0 && (
        <>
          <SectionHeader>Tasks</SectionHeader>
          {props.tasks.filter((task, i, all) => { const generic = /^(new conversation|untitled|new task)/i.test(task.title.trim()); if (!generic || props.activeTaskId === task.id) return true; const firstGeneric = all.findIndex((x) => /^(new conversation|untitled|new task)/i.test(x.title.trim()) && props.activeTaskId !== x.id && x.status !== "failed"); return i === (firstGeneric >= 0 ? firstGeneric : all.findIndex((x) => /^(new conversation|untitled|new task)/i.test(x.title.trim()))); }).map((task) => (
            <div
              key={task.id}
              className="flex min-h-12 w-full items-center gap-1 rounded-xl border px-1"
              style={{
                borderColor: props.activeTaskId === task.id ? "color-mix(in srgb, var(--color-accent) 45%, transparent)" : CARD_BORDER,
                backgroundColor: props.activeTaskId === task.id ? TOOLS_BG : "transparent",
              }}
            >
              <button
                type="button"
                onClick={() => props.onSelectTask?.(task)}
                className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left"
                style={{ color: "var(--text-main)" }}
                aria-current={props.activeTaskId === task.id ? "page" : undefined}
              >
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: task.status === "failed" ? "#ef4444" : task.status === "needs_verification" ? "#e3b341" : task.status === "working" ? ACCENT : "var(--text-muted)" }} aria-hidden />
                <span className="min-w-0 flex-1 truncate text-[12px] font-bold">{task.title}</span>
              </button>
              {props.onCloseTask && (
                <button
                  type="button"
                  className="grid min-h-9 min-w-9 place-items-center rounded-lg"
                  aria-label={`Close task ${task.title}`}
                  onClick={() => props.onCloseTask?.(task)}
                >
                  <X size={13} className="pointer-events-none" />
                </button>
              )}
            </div>
          ))}
          <button type="button" onClick={props.onCreateTask} className="flex min-h-10 items-center gap-2 rounded-xl border px-3 text-left text-[11px] font-bold" style={{ borderColor: CARD_BORDER, color: "var(--text-muted)" }}>
            <Plus size={14} className="pointer-events-none" /> New task
          </button>
          {props.closedTasks && props.closedTasks.length > 0 && props.onReopenTask && (
            <select
              className="min-h-10 rounded-xl border bg-transparent px-3 text-[11px] font-bold"
              style={{ borderColor: CARD_BORDER, color: "var(--text-muted)" }}
              aria-label="Reopen closed task"
              value=""
              onChange={(event) => {
                const task = props.closedTasks?.find((item) => item.id === event.target.value);
                if (task) props.onReopenTask?.(task);
              }}
            >
              <option value="">Reopen closed task…</option>
              {props.closedTasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
            </select>
          )}
        </>
      )}
      <SectionHeader>Create</SectionHeader>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        {CREATE_TILES.map((tile) => (
          <CreateTileButton
            key={tile.id}
            id={tile.id}
            label={tile.label}
            description={tile.description}
            icon={tile.icon}
            onClick={tile.onOpen(props)}
          />
        ))}
      </div>
      <SectionHeader>Plugins</SectionHeader>
      {props.onOpenPlugins ? (
        <ToolRowButton id="plugins" label="Plugins" description="Add tools to chat" icon={Puzzle} onClick={props.onOpenPlugins} />
      ) : (
        <a href="/studio?tool=plugins" data-testid="mobile-tool-plugins" style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 56, padding: "10px 14px", borderRadius: 12, border: `1px solid ${CARD_BORDER}`, backgroundColor: TOOLS_BG, color: "var(--text-main)", textDecoration: "none" }}>
          <Puzzle size={18} style={{ color: ACCENT }} />
          <span style={{ display: "flex", flexDirection: "column", gap: 2 }}><span style={{ fontSize: 13, fontWeight: 700 }}>Plugins</span><span style={{ fontSize: 11, color: "var(--text-muted)" }}>Add tools to chat</span></span>
        </a>
      )}
      <SectionHeader>Build</SectionHeader>
      {props.onOpenBuildStatus && (
        <ToolRowButton
          id="build-status"
          label="Build status"
          description="Mission, checkpoints, and run status"
          icon={Gauge}
          onClick={props.onOpenBuildStatus}
        />
      )}
      {TOOL_ROWS.map((row) => (
        <ToolRowButton
          key={row.id}
          id={row.id}
          label={row.label}
          description={row.description}
          icon={row.icon}
          onClick={row.onOpen(props)}
        />
      ))}
      {props.onOpenLeads && (
        <>
          <SectionHeader>Business</SectionHeader>
          <ToolRowButton
            id="leads"
            label="Leads"
            description="Form submissions from your published sites"
            icon={Inbox}
            onClick={props.onOpenLeads}
          />
        </>
      )}
      {/* Account — Settings lives here on the phone (inside More), not
          in the top navigation (Studio Finish Spec, Larry 2026-11-14).
          Real links to the real Settings pages, 56px touch rows. */}
      <SectionHeader>Account</SectionHeader>
      {[
        { id: "settings", label: "Settings", description: "Profile, appearance, workspace", icon: SettingsIcon, href: "/settings" },
        { id: "connections", label: "Connections", description: "Connected accounts and services", icon: Plug, href: "/settings/connections" },
      ].map((row) => {
        const Icon = row.icon;
        return (
          <a
            key={row.id}
            href={row.href}
            aria-label={row.label}
            data-testid={`mobile-tool-${row.id}`}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              width: "100%",
              minHeight: 56,
              padding: "10px 14px",
              borderRadius: 12,
              border: `1px solid ${CARD_BORDER}`,
              backgroundColor: TOOLS_BG,
              textAlign: "left",
              color: "var(--text-main)",
              textDecoration: "none",
            }}
          >
            <Icon size={18} strokeWidth={2} className="pointer-events-none shrink-0" style={{ color: ACCENT }} />
            <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text-main)" }}>{row.label}</span>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{row.description}</span>
            </span>
          </a>
        );
      })}
    </div>
  );
}

/**
 * litt cockpit — interactive Ink cockpit mode.
 *
 * Launches the Ink-based cockpit UI. All execution routes through
 * ExecutionGateway. The cockpit itself never executes anything.
 *
 * Project detection walks upward from cwd — the user can launch
 * from any subdirectory and LiTT finds the project root.
 *
 * Approval flow:
 *   ExecutionGateway → onApprovalRequired → ApprovalBridge → Ink UI
 *   → human decides → ApprovalBridge.decide() → gateway continues
 *
 * Usage:  litt           (bare — defaults to cockpit)
 *         litt cockpit
 */

import { render } from "ink";
import React from "react";
import { CockpitApp } from "../ink/app.js";
import { CockpitErrorBoundary } from "../ink/cockpit-error-boundary.js";
import { ApprovalBridge } from "../ink/approval-bridge.js";
import { SessionEventBridge } from "../ink/session-event-bridge.js";
import { createRuntimeSession, type RuntimeSession } from "../lib/runtime-session.js";
import { RuntimeClient } from "../lib/runtime-client.js";
import { ensureConfig } from "../lib/config.js";
import { detectProject, fail, header, c, resolveProjectCwd } from "../lib/utils.js";
import { registerMcpTools } from "../lib/mcp/register.js";
import { resolveActiveProject, activeProjectDisplay } from "../lib/active-project.js";
import { buildModelState, modelDisplayLabel } from "../lib/model-provider.js";
import { getGitState } from "../lib/git-state.js";
import { launchShellWindow, currentCliCommand } from "../lib/window-launcher.js";
import { getAuthSession } from "../lib/auth/auth-session.js";
import { installTerminalTeardown, restoreTerminal, markAlternateScreenEntered, MOUSE_DISABLE_SEQUENCES } from "../lib/terminal-teardown.js";
import { BRACKETED_PASTE_ENABLE, createMouseFilteredStdin, MOUSE_ENABLE_SEQUENCES, onPasteRequest, onTerminalTap, shouldEnableMouseTracking } from "../lib/mouse-input.js";
import { isMobileTerminal } from "../lib/terminal-platform.js";
import { readClipboard } from "../lib/clipboard.js";
import { cockpitRenderOptions } from "../ink/render-options.js";
import { perfMark } from "../lib/perf.js";

import type { RuntimeSessionOptions } from "../lib/runtime-session.js";

/**
 * Options for the cockpit's RuntimeSession.
 *
 * The explicit launch mode (--mode plan|act|auto) arrives via the
 * dispatch context from index.ts and is authoritative — "act" is only
 * the fallback when nothing was passed. Everything downstream (mission
 * mode, ExecutionGateway policy, the cockpit footer) reads
 * session.getMode(), so seeding it correctly is the whole contract.
 * Exported for regression tests of the argv → session propagation seam.
 */
export function cockpitRuntimeSessionOptions(
  projectRoot: string,
  context: { mode?: "plan" | "act" | "auto" } | undefined,
  bridges: Pick<
    RuntimeSessionOptions,
    "onApprovalRequired" | "onEvent" | "onStream"
  >,
): RuntimeSessionOptions {
  return {
    cwd: projectRoot,
    mode: context?.mode ?? "act",
    onApprovalRequired: bridges.onApprovalRequired,
    onEvent: bridges.onEvent,
    onStream: bridges.onStream,
  };
}

/**
 * The literal Ink render() options cockpitCommand uses, extracted so the
 * Ctrl+C fix is unit-testable without spinning up a real PTY. exitOnCtrlC
 * MUST be false — Ink's default true path kills the process before
 * app.tsx's own cancelActiveWork() ever sees the keypress.
 */
export function buildCockpitInkRenderOptions(useAlternateScreen: boolean) {
  return {
    alternateScreen: useAlternateScreen,
    exitOnCtrlC: false,
    ...cockpitRenderOptions(),
  };
}

export async function cockpitCommand(
  args: string[],
  _session?: RuntimeSession,
  context?: { mode?: "plan" | "act" | "auto" },
): Promise<number> {
  perfMark("cockpit:entry");
  // Terminal state is process-external: whatever LiTT leaves enabled
  // leaks into the parent shell. installTerminalTeardown() hooks every
  // exit path (normal exit, process.exit, SIGTERM/SIGHUP/SIGBREAK,
  // uncaught exception, unhandled rejection) and hands back a terminal
  // with mouse reporting off, bracketed paste off, raw mode off and the
  // cursor visible. See lib/terminal-teardown.ts.
  const disposeTeardown = installTerminalTeardown();

  // `litt shell --window` / `litt cockpit -w` — open a dedicated LiTT
  // terminal window (Windows Terminal profile) and return immediately.
  if (args[0] === "--window" || args[0] === "-w") {
    // Re-launch THIS build (node.exe + the running CLI entry) so the new
    // window can never drift to an older global `litt` install.
    // Default (useSizing omitted): dedicated WT window at the user's
    // native size — no hard dependency on `--size`. The 118×36 sized
    // vector stays available for visual acceptance via useSizing:true.
    // An explicit --mode must survive the re-launch: the spawned window
    // is a new process, so forward it on argv rather than relying on
    // inherited state.
    const relaunchArgs = context?.mode
      ? ["--mode", context.mode, "shell"]
      : ["shell"];
    const result = launchShellWindow(process.cwd(), currentCliCommand(relaunchArgs));
    if (!result.ok) {
      fail("Could not open a LiTT window. Run 'litt shell' inside a terminal instead.");
      return 1;
    }
    const detail = result.path === "wt-sized"
      ? "dedicated Windows Terminal window"
      : result.path === "wt-unsized"
        ? "dedicated Windows Terminal window (no sizing)"
        : "PowerShell window";
    console.log(`LiTT window launched (${detail}).`);
    return 0;
  }

  // Check for TTY — Ink requires raw mode on stdin
  if (!process.stdin.isTTY) {
    fail("LiTT cockpit requires an interactive terminal (TTY).");
    console.error(`${c.dim}  You appear to be running in a non-interactive shell.${c.reset}`);
    console.error(`${c.dim}  Open a real PowerShell/terminal window and run 'litt' there.${c.reset}`);
    console.error(`${c.dim}  Or use non-interactive commands: litt doctor, litt status, litt run <cmd>${c.reset}`);
    return 1;
  }

  // First-run config bootstrap — creates ~/.litt/config.json if missing
  ensureConfig();
  perfMark("cockpit:config");

  // Auto-detect project root by walking upward from the resolved cwd.
  // Resolution: --cwd flag > LITT_CWD env > process.cwd(). A launcher
  // that chdir'd into the LiTT install dir passes the caller's real
  // directory via --cwd / LITT_CWD so LiTT inspects the user's repo,
  // not its own runtime copy. detectProject also guards against
  // self-inspection (isSelfInstall) even when no override is set.
  //
  // If no project is found in cwd, run the canonical project-resolution
  // pipeline (recent → picker → discovery → scaffold) instead of dying
  // on "No package.json found". This is what makes `litt` recover when
  // launched from ~ (Termux, fresh shell) — the same ActiveProject
  // contract Studio will consume.
  const startCwd = resolveProjectCwd();
  const initialDetect = detectProject(startCwd);
  perfMark("cockpit:detectProject");

  if (initialDetect.isSelfInstall && initialDetect.hasPackageJson) {
    // Self-install detected but hasPackageJson is true only when the
    // start dir itself has a package.json — warn but continue through
    // the resolver so the user can pick a real project.
    console.error(`${c.dim}LiTT detected its own install dir as the project root.${c.reset}`);
    console.error(`${c.dim}Launch LiTT from inside your project, or pass --cwd <project-dir>.${c.reset}`);
  }

  let project = initialDetect;
  if (!initialDetect.hasPackageJson || initialDetect.isSelfInstall) {
    const resolved = await resolveActiveProject({ cwd: startCwd });
    if (!resolved) {
      fail("No project selected. LiTT needs a project to work with.");
      console.error(`${c.dim}  Navigate to a project directory and run 'litt' again,${c.reset}`);
      console.error(`${c.dim}  or pick one from the project picker.${c.reset}`);
      return 1;
    }
    project = resolved.project;
    // Surface which project LiTT attached to (provenance transparency).
    console.error(`${c.dim}LiTT attached to: ${activeProjectDisplay(resolved.active)}${c.reset}`);
  }
  perfMark("cockpit:project-resolved");

  // Use the detected root consistently across the entire chain:
  //   detected root → RuntimeSession.cwd → ExecutionGateway projectId
  //   → ShellExecutor cwd → ToolContext workspace
  const projectRoot = project.rootDir;

  // Create the ApprovalBridge — connects gateway approval callbacks to the UI.
  const approvalBridge = new ApprovalBridge();

  // Create the SessionEventBridge — connects local RuntimeSession events
  // to the cockpit UI. When terminal-server is unavailable, the local
  // session IS the runtime, and its events flow through this bridge.
  const sessionBridge = new SessionEventBridge();

  // Create the RuntimeSession — owns the gateway, executor, store.
  // Wire both bridges: approval callbacks → ApprovalBridge,
  // runtime events → SessionEventBridge (for local event flow).
  const session = createRuntimeSession(
    cockpitRuntimeSessionOptions(projectRoot, context, {
      onApprovalRequired: (request, risk) => approvalBridge.request(request, risk),
      onEvent: (event) => sessionBridge.onEvent(event),
      onStream: (chunk) => sessionBridge.onStream(chunk),
    }),
  );
  session.installSigintHandler();
  // MCP tools (if any are configured) join THIS session's canonical
  // registry, so cockpit runs and `litt ask` share one tool surface and one
  // approval/evidence path. No config means one ENOENT read and no child
  // processes; a broken server is reported and contributes nothing.
  {
    const mcpReport = await registerMcpTools(session.getDefaultTools());
    if (mcpReport.degraded) {
      for (const server of mcpReport.servers.filter((s) => !s.connected)) {
        console.error(`${c.yellow}!${c.reset} MCP server ${server.name} unavailable: ${server.error ?? "unknown error"}`);
      }
      for (const error of mcpReport.configErrors) {
        console.error(`${c.yellow}!${c.reset} MCP config: ${error}`);
      }
    }
    process.once("exit", () => {
      void mcpReport.dispose();
    });
  }
  perfMark("cockpit:session-created");

  // ─── Startup recovery ───
  // Load any persisted active mission from disk. This is the automatic
  // restart/checkpoint recovery path. Non-terminal missions (working,
  // verifying, blocked) are restored; terminal missions (complete,
  // failed, cancelled) are NOT restored.
  const recovery = await session.startup();
  perfMark("cockpit:session-startup");
  if (recovery.recovered && recovery.mission) {
    // The mission:restored event was already emitted by loadWithRecovery.
    // The SessionEventBridge will project it to the cockpit UI.
  }

  // Start terminal-server connection in the BACKGROUND — don't block
  // the UI on a network call. On devices with slow/no internet (e.g.
  // Termux on a phone), awaiting connect() here caused the cockpit to
  // appear "frozen" for up to 20+ seconds before the Ink render started.
  // The RuntimeClient handles reconnection internally; useEventBridge
  // subscribes to connection-state changes and updates the UI when the
  // connection succeeds or fails.
  let client: RuntimeClient | null = null;
  try {
    client = new RuntimeClient();
    client.connect().catch(() => {
      // Non-fatal — cockpit works without realtime connection.
      // The client remains in a disconnected state; useEventBridge
      // will show "offline" in the UI.
    });
  } catch {
    // Synchronous construction error — extremely unlikely, but guard it.
    client = null;
  }

  // Model truth — provider availability ≠ model selection.
  // OPENROUTER_API_KEY means OpenRouter is available, NOT that Claude is active.
  // The cockpit displays the truthful model state:
  //   - activeModel only when the runtime has executed a request
  //   - configuredModel when a model is resolved but not yet active
  //   - "unresolved" when no provider is available or no model configured
  const modelState = buildModelState();
  const model = modelDisplayLabel(modelState);
  perfMark("cockpit:model-state");

  // If a command was provided as arg, run it through the gateway then exit
  if (args.length > 0) {
    header(`Dispatching: ${args.join(" ")}`);
    const gateway = session.getGateway();
    const result = await gateway.execute({
      toolId: "project.run",
      inputs: { command: args[0], args: args.slice(1) },
      cwd: projectRoot,
      mode: session.getMode(),
      identity: {
        tenantId: "cli-tenant",
        userId: "cli-user",
        actorId: "cli-user",
        trusted: false,
        interaction: "interactive",
      },
    });

    if (client) client.disconnect();
    return result.result.success ? 0 : 1;
  }

  // FILES counter — canonical git state (same source as litt doctor,
  // litt status, and the agent mission's project.status tool).
  const gitState = getGitState(projectRoot);
  const gitModified = gitState.changed;
  const gitUntracked = gitState.untracked;
  perfMark("cockpit:git-state");

  // ─── Auth state for header display ──────────────────────────────
  // The auth gate in index.ts may have allowed this cockpit to launch
  // without auth (LITT_LOCAL_MODE=1 — local-only mode). We fetch the
  // auth state for the header UX (email display + signedIn flag) IN THE
  // BACKGROUND — don't block the UI on a potentially slow network call.
  // The cockpit launches immediately with authEmail=null and updates
  // via rerender() once the email is available.
  //
  // signedIn is determined by the actual auth session, not hardcoded —
  // in local-only mode without auth, signedIn=false so the UI can show
  // the correct state and gate remote/cloud features appropriately.
  const authEmailPromise = (async () => {
    try {
      const authSession = getAuthSession();
      const authState = await authSession.getAuthState();
      return authState.email;
    } catch {
      // Non-fatal — cockpit launches without email in header
      return null;
    }
  })();

  // Determine actual signed-in state — not hardcoded. The cockpit may
  // launch without auth when the execution target is LOCAL (the default).
  const authSessionForCheck = getAuthSession();
  const actuallySignedIn = await authSessionForCheck.isSignedIn().catch(() => false);
  perfMark("cockpit:auth-checked");

  // Surface a one-time notice when signed out so the user knows which
  // features are available and which require sign-in.
  if (!actuallySignedIn) {
    const localOnly = process.env.LITT_LOCAL_ONLY === "1" || process.env.LITT_LOCAL_MODE === "1";
    if (localOnly) {
      console.error(`${c.dim}LiTT running in LOCAL-ONLY mode (emergency/offline).${c.reset}`);
      console.error(`${c.dim}  Available: /local, machine lane, slash commands, local tools.${c.reset}`);
      console.error(`${c.dim}  Model/cloud/remote blocked. Unset LITT_LOCAL_ONLY to enable.${c.reset}`);
    } else {
      console.error(`${c.dim}LiTT running in LOCAL mode (not signed in).${c.reset}`);
      console.error(`${c.dim}  Available: /local, machine lane, slash commands, local tools.${c.reset}`);
      console.error(`${c.dim}  Sign in (litt login) or /remote for remote model, cloud agents, Railway.${c.reset}`);
    }
  }

  // Launch the Ink cockpit IMMEDIATELY — don't wait for network calls.
  // The auth email starts as null and is updated via rerender() once
  // the background fetch resolves. The client connection also runs in
  // the background (above) and useEventBridge handles the "connecting"
  // and "offline" states.
  perfMark("cockpit:pre-render");
  // NATIVE TERMINAL OWNERSHIP (default). Do not enter the alternate screen:
  // the terminal keeps the scrollback the cockpit printed into, and Ink only
  // repaints its own fixed frame. The cockpit still owns raw mode for keys,
  // and bracketed paste stays enabled so a multi-line paste fills the draft.
  //
  // Wheel scrolling IS enabled on desktop terminals (shouldEnableMouseTracking)
  // because the transcript lives in a fixed-height viewport: the terminal has
  // no scrollback of it, so a wheel notch must scroll the transcript itself.
  // Native drag-selection is still available with Shift held — the standard
  // convention once an app claims the mouse. Phones keep mouse reporting OFF
  // (a Termux tap would be eaten and the soft keyboard could not reopen).
  //
  // `LITT_ALT_SCREEN=1` restores the previous full-screen buffer; mouse mode
  // is still governed by the desktop/mobile rule and LITT_MOUSE. markAlternateScreenEntered()
  // lets the teardown path emit ?1049l only when LiTT actually entered that buffer.
  const useAlternateScreen = process.env.LITT_ALT_SCREEN === "1";
  // Clear ONCE before the first frame. Anything printed above the cockpit
  // (project notices, the phone wrapper's lane banner) otherwise scrolls
  // the frame up by exactly that many rows, so the bottom rows fall off a
  // phone screen and the viewport is no longer the full terminal. This is
  // NOT the alternate screen: the conversation stays in the normal buffer
  // and remains selectable/copyable.
  if (process.stdout.isTTY) {
    process.stdout.write("\x1b[2J\x1b[H");
  }
  if (useAlternateScreen && process.stdout.isTTY) markAlternateScreenEntered();
  // The filtered stdin still strips any mouse sequences (a terminal that
  // already had reporting enabled cannot leak "<64;10;5M" into the
  // composer) and still translates bracketed paste. It owns process.stdin's
  // raw mode; terminal-teardown restores it on exit.
  //
  // MOBILE: mouse reporting stays OFF (shouldEnableMouseTracking) even when
  // the alternate screen is on. While it is on, Termux delivers a tap as a
  // mouse report instead of focusing the terminal view — so the dismissed
  // soft keyboard never reopened and long-press selection was eaten. Touch
  // scrolling there stays the terminal's own gesture, and PgUp/PgDn (Termux
  // extra keys) page the transcript. The wrapper is still installed (paste
  // injection + sequence filtering) either way; any modes leaked by an
  // earlier crashed run are explicitly turned off on mobile startup.
  const mouseTracking = shouldEnableMouseTracking();
  const mobileTerminal = isMobileTerminal();
  // Phone tap hand-back: a tap on the composer rows drops mouse reporting
  // for the moment so Termux's OWN touch handler receives the next tap and
  // reopens the soft keyboard. Typing restores reporting. Without this,
  // finger scrolling (which needs reporting ON) and the keyboard could not
  // coexist — the previous fix disabled reporting and lost drag scrolling.
  const mouseStdin = process.stdin.isTTY
    ? createMouseFilteredStdin({
        reportingEnabled: mouseTracking,
        ...(mobileTerminal && mouseTracking
          ? {
              onKeyInput: () => {
                process.stdout.write(MOUSE_ENABLE_SEQUENCES);
              },
            }
          : {}),
      })
    : null;
  // The composer occupies the last rows of the fixed frame; a tap there is
  // "I want to type", so hand the next tap to the terminal. A tap on the
  // transcript only restores the caret (app.tsx) and keeps drag scrolling.
  const disposeTapHandback = mobileTerminal && mouseTracking && mouseStdin
    ? onTerminalTap((tapY) => {
        const rows = process.stdout.rows ?? 24;
        if (tapY >= rows - 5) mouseStdin.setMouseReporting(false);
      })
    : () => {};
  if (mouseStdin && process.stdout.isTTY) {
    const mouseModes = mouseTracking
      ? MOUSE_ENABLE_SEQUENCES
      : MOUSE_DISABLE_SEQUENCES.join("");
    process.stdout.write(mouseModes + BRACKETED_PASTE_ENABLE);
  }
  // Clipboard paste, driven from the app: a right/middle click while mouse
  // reporting is on, or Ctrl+Shift+V. The clipboard read is bounded and
  // happens off the render path; the text is injected as bracketed paste so
  // a multi-line clipboard fills the draft instead of submitting line by
  // line. Unavailable clipboard tools resolve to "" — nothing happens.
  const disposePaste = onPasteRequest(() => {
    if (!mouseStdin) return;
    void readClipboard().then((text) => {
      if (text) mouseStdin.injectPaste(text);
    }).catch(() => { /* clipboard is best-effort */ });
  });
  const { waitUntilExit, rerender } = render(
    React.createElement(CockpitErrorBoundary, null,
      React.createElement(CockpitApp, {
        session,
        client,
        approvalBridge,
        sessionBridge,
        project: String(project.packageJson?.name ?? "unnamed"),
        branch: project.gitBranch ?? "unknown",
        model,
        cwd: projectRoot,
        mode: session.getMode(),
        gitModified,
        gitUntracked,
        authEmail: null, // updated via rerender when auth resolves
        signedIn: actuallySignedIn,
      }),
    ),
    {
      // Native scrollback by default; opt in to the old buffer explicitly.
      // Phones repaint slower; 30 fps of full-frame erase+redraw is flicker.
      ...buildCockpitInkRenderOptions(useAlternateScreen),
      // Ink types stdin as a TTY ReadStream, but it only needs a
      // readable 'data' source — the PassThrough is exactly that.
      // (Raw mode stays owned by createMouseFilteredStdin above.)
      ...(mouseStdin ? { stdin: mouseStdin.stream as unknown as NodeJS.ReadStream } : {}),
    },
  );

  // Update the header with the auth email once it resolves — re-render
  // the same tree so React reconciles and preserves all component state.
  authEmailPromise.then((authEmail) => {
    rerender(
      React.createElement(CockpitErrorBoundary, null,
        React.createElement(CockpitApp, {
          session,
          client,
          approvalBridge,
          sessionBridge,
          project: String(project.packageJson?.name ?? "unnamed"),
          branch: project.gitBranch ?? "unknown",
          model,
          cwd: projectRoot,
          mode: session.getMode(),
          gitModified,
          gitUntracked,
          authEmail,
          signedIn: actuallySignedIn,
        }),
      ),
    );
  });

  // Background service ensure — LOCAL lane dependencies (Ollama) are
  // probed and started silently while the UI is already interactive.
  // Detached + hidden + deduplicated inside lib/services; it never
  // blocks render and never opens a window. Bridge is not auto-ensured
  // (it is only needed for device connectivity, not local chat).
  void import("../lib/services/index.js")
    .then((m) => m.ensureAutoServices())
    .catch(() => { /* best-effort — the lane reports its own state */ });

  try {
    await waitUntilExit();
  } finally {
    // Centralized teardown, not a happy-path unmount: this runs whether
    // waitUntilExit() resolved, threw, or the UI was cancelled mid-run.
    disposePaste();
    disposeTapHandback();
    mouseStdin?.dispose();
    restoreTerminal();
    disposeTeardown();
    if (client) client.disconnect();
  }

  return 0;
}

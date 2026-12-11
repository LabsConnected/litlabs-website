/**
 * Controlled browser acceptance — authenticated session + approval-gated
 * interaction, against a local origin only.
 *
 * Proves, through the same ExecutionGateway the CLI uses:
 *   1. browser.navigate/type/click require approval (gateway asks a human).
 *   2. A denied click never reaches the page.
 *   3. An approved click submits a login form; the resulting cookie carries
 *      across navigation, so /private renders authenticated content.
 *
 * No external network, no production system, no real credentials.
 */

import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionGateway,
  ToolRegistry,
  createShellExecutor,
  CommandExecutor,
  RuntimeStore,
  type ExecutionRequest,
} from "@litt/agent-core";
import { BROWSER_TOOL_ENTRIES, closeBrowser } from "../lib/browser/tools.js";
import { findBrowser } from "../lib/browser/cdp.js";
import { ApprovalBridge } from "../ink/approval-bridge.js";

const LIVE = Boolean(findBrowser());
const SCRATCH = mkdtempSync(join(tmpdir(), "litt-browser-approval-"));

function page(body: string): string {
  return `<!doctype html><html><body>${body}</body></html>`;
}

/** Human answers the approval bridge as soon as a request appears. */
function human(bridge: ApprovalBridge, approve: boolean): void {
  bridge.subscribe((pending) => {
    if (pending) setImmediate(() => bridge.decide(approve));
  });
}

function setup(approve: boolean) {
  const store = new RuntimeStore();
  const shell = createShellExecutor(SCRATCH);
  const bridge = new ApprovalBridge();
  human(bridge, approve);
  const asked: string[] = [];
  const gateway = new ExecutionGateway({
    tools: new ToolRegistry(BROWSER_TOOL_ENTRIES),
    shell,
    executor: new CommandExecutor(shell, store),
    store,
    projectId: SCRATCH,
    onApprovalRequired: (request, risk) => {
      asked.push(request.toolId);
      return bridge.request(request, risk);
    },
  });
  return { gateway, asked };
}

function request(toolId: string, inputs: Record<string, unknown>): ExecutionRequest {
  return {
    toolId,
    inputs,
    cwd: SCRATCH,
    mode: "act",
    identity: {
      tenantId: "test",
      userId: "test-user",
      actorId: "test-user",
      trusted: false,
      interaction: "interactive",
    },
  };
}

describe.skipIf(!LIVE)("controlled authenticated browsing + approval gate", () => {
  let server: Server;
  let base = "";
  let approvedGate: ReturnType<typeof setup>;
  let deniedGate: ReturnType<typeof setup>;

  beforeAll(async () => {
    // The local origin is deliberate; this is the documented dev opt-out.
    process.env.LITT_BROWSER_ALLOW_PRIVATE = "1";
    server = createServer((req, res) => {
      const send = (status: number, html: string, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "text/html", ...headers });
        res.end(html);
      };
      if (req.url === "/login") {
        send(200, page(`
          <h1>Controlled login</h1>
          <form method="POST" action="/session">
            <input name="user" aria-label="user" />
            <button type="submit">Sign in</button>
          </form>
          <a href="/should-not-visit">Forbidden link</a>`));
        return;
      }
      if (req.url === "/session" && req.method === "POST") {
        res.writeHead(302, {
          "set-cookie": "litt_session=ok; HttpOnly; Path=/; SameSite=Lax",
          location: "/private",
        });
        res.end();
        return;
      }
      if (req.url === "/private") {
        const authed = (req.headers.cookie ?? "").includes("litt_session=ok");
        if (authed) send(200, page("<h1>AUTHENTICATED_PRIVATE_OK</h1>"));
        else send(401, page("<h1>DENIED</h1>"));
        return;
      }
      if (req.url === "/should-not-visit") {
        send(200, page("<h1>SHOULD_NOT_BE_REACHED</h1>"));
        return;
      }
      send(404, page("<h1>not found</h1>"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
    approvedGate = setup(true);
    deniedGate = setup(false);
  });

  afterAll(async () => {
    await closeBrowser().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(SCRATCH, { recursive: true, force: true });
    delete process.env.LITT_BROWSER_ALLOW_PRIVATE;
  });

  it("denies a click without approval, so the page never navigates", async () => {
    const nav = await deniedGate.gateway.execute(request("browser.navigate", { url: `${base}/login` }));
    // navigate itself is approval-required too, so the denied gate stops at step 1.
    expect(nav.approved).toBe(false);
    expect(nav.result.success).toBe(false);

    const approvedNav = await approvedGate.gateway.execute(request("browser.navigate", { url: `${base}/login` }));
    expect(approvedNav.result.success).toBe(true);

    const click = await deniedGate.gateway.execute(
      request("browser.click", { selector: 'a[href="/should-not-visit"]' }),
    );
    expect(click.approved).toBe(false);
    expect(click.result.success).toBe(false);
    expect(deniedGate.asked).toContain("browser.click");

    const here = await approvedGate.gateway.execute(
      request("browser.extract", { expression: "location.pathname" }),
    );
    expect(JSON.stringify(here.result.data)).toContain("/login");
  });

  it("approved type + submit authenticates the browser session", async () => {
    const nav = await approvedGate.gateway.execute(request("browser.navigate", { url: `${base}/login` }));
    expect(nav.result.success).toBe(true);
    expect(nav.approved).toBe(true);

    const typed = await approvedGate.gateway.execute(
      request("browser.type", { selector: 'input[name="user"]', text: "owner" }),
    );
    expect(typed.result.success).toBe(true);
    expect(approvedGate.asked).toContain("browser.type");

    const clicked = await approvedGate.gateway.execute(
      request("browser.click", { selector: 'button[type="submit"]' }),
    );
    expect(clicked.result.success).toBe(true);
    expect(approvedGate.asked).toContain("browser.click");

    // The form posted, the cookie was set, and /private rendered authed content.
    const text = await approvedGate.gateway.execute(
      request("browser.extract", { expression: "document.body.innerText" }),
    );
    expect(text.result.success).toBe(true);
    expect(JSON.stringify(text.result.data)).toContain("AUTHENTICATED_PRIVATE_OK");
  });
});

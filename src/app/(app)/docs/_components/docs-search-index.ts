/**
 * Docs search index — generated from the real docs content (page intros and
 * the first paragraph of every DocH2 section in the *Client.tsx files under
 * src/app/(app)/docs). Regenerate when docs content changes; do not hand-edit
 * snippets into claims the docs do not make. docs-search.test.ts verifies
 * every entry points at a real docs page.
 */

export interface DocsSearchEntry {
  /** Deep link, e.g. "/docs/studio#preview". */
  href: string;
  /** Owning page title, e.g. "Studio Guide". */
  page: string;
  /** Nav group label, e.g. "Studio". */
  group: string;
  /** Section (or page) title. */
  title: string;
  /** Snippet from the section's own opening text. */
  text: string;
}

export const DOCS_SEARCH_INDEX: DocsSearchEntry[] = [
  {
    "href": "/docs",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "What LiTT is",
    "text": "LiTT is an AI project operator. You describe what you want in plain language, and LiTT plans the work, edits real files, runs terminal commands, verifies the result, and prepares…"
  },
  {
    "href": "/docs#how-it-works",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "How it works",
    "text": "Every build follows the same loop — whether you type it into Studio chat or run it from the CLI:"
  },
  {
    "href": "/docs#studio",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Studio",
    "text": "Studio is the main workspace. It has one layout — the Hybrid Board: chat on the left, the Board on the right."
  },
  {
    "href": "/docs#projects",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Projects & workspaces",
    "text": "A project is the thing you are building — a website, an app, a campaign. Each project gets its own workspace : the files, the preview runtime, and a terminal session connected to…"
  },
  {
    "href": "/docs#chat-agents",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Chat & agents",
    "text": "You drive LiTT by chatting — and LiTT is who you talk to. There is no specialist picker: for specialized work, LiTT can hand parts of a job to internal workers behind the scenes. From the…"
  },
  {
    "href": "/docs#preview",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Preview",
    "text": "The Preview tool on the Board (its panel is titled Static View) runs your active project so you can see and click through it while LiTT works. Preview starts automatically for the active project, and if it ever fails to start…"
  },
  {
    "href": "/docs#terminal",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Terminal",
    "text": "The Terminal tool (Terminal / Logs) shows the work in your project's sandbox: the commands LiTT runs to install dependencies, build, and test, their output, and the project logs — so you can always…"
  },
  {
    "href": "/docs#build-edit",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Build & edit workflow",
    "text": "Building is a conversation, not a form. Describe what you want, watch LiTT plan and edit files, check the preview, and keep iterating: “change the hero,” “fix this build error,”…"
  },
  {
    "href": "/docs#deployment",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Deployment",
    "text": "When the project is ready, the Deploy action in Studio prepares it to go live. Publishing is a deliberate step and may ask for your approval first — previewing is free and…"
  },
  {
    "href": "/docs#cli",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "CLI",
    "text": "Prefer the terminal? The LiTT CLI ( @litlabs1/litt-cli ) brings the same operator to your command line: health checks, builds, tests, and deployment verification. See Installation…"
  },
  {
    "href": "/docs#marketplace",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Marketplace",
    "text": "The Marketplace is the public beta roadmap of capabilities being built into LiTT — specialist tools, workflows, integrations, and agents. Every listing is currently labeled Coming…"
  },
  {
    "href": "/docs#safety",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Approvals & safety",
    "text": "LiTT asks for your approval before consequential actions like deploying or publishing. In the CLI you can also set a permission mode — plan , act , or auto — to control how much…"
  },
  {
    "href": "/docs#guides",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Guides",
    "text": "Pick where to go next — or start at the beginning with the Quick Start ."
  },
  {
    "href": "/docs/quick-start",
    "page": "Quick Start",
    "group": "Getting Started",
    "title": "Quick Start",
    "text": "Go from a blank account to a live preview of your first project in about ten minutes. You don't need to know how to code — you just need an idea."
  },
  {
    "href": "/docs/quick-start#first-project-tips",
    "page": "Quick Start",
    "group": "Getting Started",
    "title": "Tips for your first project",
    "text": "Preview is free, deployment is deliberate"
  },
  {
    "href": "/docs/quick-start#command-line",
    "page": "Quick Start",
    "group": "Getting Started",
    "title": "Prefer the command line?",
    "text": "The same workflow works from your terminal with the LiTT CLI:"
  },
  {
    "href": "/docs/quick-start#next",
    "page": "Quick Start",
    "group": "Getting Started",
    "title": "What's next",
    "text": "Now that you've shipped once, learn the workspace in depth with the Studio Guide , or see real example prompts in Building with LiTT ."
  },
  {
    "href": "/docs/studio",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Studio Guide",
    "text": "Studio is where you build with LiTT. Chat sits on the left; the Board sits on the right. You describe what you want in chat, and LiTT plans the work, edits real files, runs checks, and shows you the result on the Board. On a phone, chat comes…"
  },
  {
    "href": "/docs/studio#layout",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "The layout: chat + Board",
    "text": "There is one Studio layout — the Hybrid Board. It never switches modes:"
  },
  {
    "href": "/docs/studio#chat-and-agents",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Chat: LiTT, models, and your keys",
    "text": "In Studio you talk to LiTT — one assistant who runs the whole job. For specialized work, LiTT can hand parts of a job to internal workers behind the scenes; you never pick them, and there is no specialist picker. Your…"
  },
  {
    "href": "/docs/studio#dashboard",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Dashboard",
    "text": "LiTT's plan for your project is the Dashboard : the steps LiTT intends to take, in order. It lives inside the Code tool, next to the files it will touch. While work runs, the Jobs window tracks live progress — plan steps,…"
  },
  {
    "href": "/docs/studio#preview",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Preview",
    "text": "The Preview tool (its panel is titled Static View ) runs your actual project so you can click through it exactly as a visitor would. Studio keeps exactly one preview per project — you will never have two competing copies…"
  },
  {
    "href": "/docs/studio#images",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Images & media",
    "text": "The Images tool is the Board's Media panel: your project's images, video, and music in one place, with thumbnails, a built-in viewer and player, and a composer for attaching assets into the conversation so LiTT can use them."
  },
  {
    "href": "/docs/studio#files",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Files",
    "text": "The Files tool shows your project's real file tree. Every file LiTT creates or edits is here — nothing about your project is hidden behind the chat."
  },
  {
    "href": "/docs/studio#code",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Code",
    "text": "The Code tool puts the file explorer and the code editor beside the page it is building, with a divider you can drag. The Dashboard (LiTT's plan) and Canvas & Design are views inside the Code tool — they are not separate workspaces."
  },
  {
    "href": "/docs/studio#browser",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Browser",
    "text": "The Browser tool is an embedded web view inside Studio, for checking a reference page or a live site without leaving your project. Browsing is a Board tool — chat itself has no browser tab."
  },
  {
    "href": "/docs/studio#terminal",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Terminal",
    "text": "The Terminal tool (titled Terminal / Logs ) shows the commands LiTT runs in your project's sandbox, their output, and the project logs — so you can always see what ran. You don't type shell commands into Studio; for terminal work…"
  },
  {
    "href": "/docs/studio#deploy-button",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Deploy",
    "text": "The Deploy button in the Board toolbar opens the Deploy tool, which sends the real deploy request for the active project and reports the result honestly — including the Checks results for the project. Deploying is a deliberate step:…"
  },
  {
    "href": "/docs/studio#also-on-the-board",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Also on the Board",
    "text": "The project's health checks in one panel — the same results the Deploy tool reports before anything ships."
  },
  {
    "href": "/docs/studio#on-your-phone",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Studio on your phone",
    "text": "On a phone, Studio is chat-first: the conversation takes the full width, and the Board comes to you as a sheet. A bottom bar gives you Chat, Static View (the preview), and Files at one tap; the rest of the Board tools are in the More…"
  },
  {
    "href": "/docs/building",
    "page": "Building with LiTT",
    "group": "Studio",
    "title": "Building with LiTT",
    "text": "Building with LiTT is a conversation with a tight feedback loop: describe what you want, watch LiTT build it, check the preview, and iterate. Here are real prompts that work — and…"
  },
  {
    "href": "/docs/building#the-loop",
    "page": "Building with LiTT",
    "group": "Studio",
    "title": "The loop: build → verify → preview → deploy",
    "text": "Then the loop repeats: every follow-up message — “make the headline bigger,” “add a pricing section” — goes through build → verify → preview again. Small loops beat big-bang…"
  },
  {
    "href": "/docs/building#examples",
    "page": "Building with LiTT",
    "group": "Studio",
    "title": "Example prompts that work",
    "text": "Copy these patterns and adapt them. The formula is simple: what it is + who it's for + what it must include ."
  },
  {
    "href": "/docs/building#good-missions",
    "page": "Building with LiTT",
    "group": "Studio",
    "title": "What makes a good mission",
    "text": "Real example prompts and the build, verify, preview, deploy loop."
  },
  {
    "href": "/docs/building#verify-yourself",
    "page": "Building with LiTT",
    "group": "Studio",
    "title": "Verifying LiTT's work",
    "text": "Trust, but verify — LiTT makes it easy:"
  },
  {
    "href": "/docs/building#when-stuck",
    "page": "Building with LiTT",
    "group": "Studio",
    "title": "When LiTT gets stuck",
    "text": "If a build error repeats or the preview won't start:"
  },
  {
    "href": "/docs/preview-deploy",
    "page": "Preview & Deployment",
    "group": "Studio",
    "title": "Preview & Deployment",
    "text": "Preview and deployment answer two different questions. Preview: “does this work?” Deployment: “is this live for the world?” Here's how each one works — and how to recover when…"
  },
  {
    "href": "/docs/preview-deploy#how-preview-works",
    "page": "Preview & Deployment",
    "group": "Studio",
    "title": "How preview works",
    "text": "The Preview tool on the Board (titled Static View) runs your active project in a live runtime so you can click through it exactly as a visitor would. Studio mounts exactly one preview per active project — you'll…"
  },
  {
    "href": "/docs/preview-deploy#preview-states",
    "page": "Preview & Deployment",
    "group": "Studio",
    "title": "Preview states & recovery",
    "text": "The preview panel always tells you what's happening. Here's what each state means and what to do:"
  },
  {
    "href": "/docs/preview-deploy#deployment",
    "page": "Preview & Deployment",
    "group": "Studio",
    "title": "Deployment",
    "text": "When the preview looks right, the Deploy tool on the Board prepares your project to go live. Deployment is separate from preview on purpose: it's the moment you decide…"
  },
  {
    "href": "/docs/preview-deploy#cli-deploy",
    "page": "Preview & Deployment",
    "group": "Studio",
    "title": "Deploying from the CLI",
    "text": "From the terminal, litt deploy verify watches a deployment and verifies production health, and litt production finish runs the remaining production gates before a release. See…"
  },
  {
    "href": "/docs/cli",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "Installation & Commands",
    "text": "The LiTT CLI brings the AI operator to your terminal: health checks, builds, tests, and deployment verification — with the same project brain Studio uses."
  },
  {
    "href": "/docs/cli#requirements",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "Requirements",
    "text": "Install the LiTT CLI, sign in, and use the real commands: doctor, check, build, deploy verify, and more."
  },
  {
    "href": "/docs/cli#install",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "Install",
    "text": "Run once without installing:"
  },
  {
    "href": "/docs/cli#login",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "Sign in",
    "text": "Signing in connects the CLI to your LiTTree LabStudios account using OAuth (Authorization Code + PKCE). It opens your system browser for sign-in, then completes automatically —…"
  },
  {
    "href": "/docs/cli#first-run",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "First run",
    "text": "litt doctor checks your Node version, Git, pnpm, network, project setup, authentication, and model provider availability — run it first whenever something seems off. Then open the…"
  },
  {
    "href": "/docs/cli#commands",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "Commands",
    "text": "Show project and git status."
  },
  {
    "href": "/docs/cli#modes",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "Permission modes",
    "text": "Control how much the CLI does without asking:"
  },
  {
    "href": "/docs/cli#common-workflows",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "Common workflows",
    "text": "Install the LiTT CLI, sign in, and use the real commands: doctor, check, build, deploy verify, and more."
  },
  {
    "href": "/docs/cli#troubleshooting",
    "page": "Installation & Commands",
    "group": "CLI",
    "title": "CLI troubleshooting",
    "text": "“Not signed in” on protected commands"
  },
  {
    "href": "/docs/marketplace",
    "page": "Marketplace",
    "group": "Platform",
    "title": "Marketplace",
    "text": "The Marketplace is the public roadmap of capabilities being built into LiTT — specialist tools, workflows, integrations, and agents. Nothing here is installable yet: listings show…"
  },
  {
    "href": "/docs/marketplace#what-it-is",
    "page": "Marketplace",
    "group": "Platform",
    "title": "What you'll find",
    "text": "Each listing describes one capability: what it does, what it needs (like a GitHub connection), and what it will cost. Right now every listing is labeled Coming soon — nothing on…"
  },
  {
    "href": "/docs/marketplace#installing",
    "page": "Marketplace",
    "group": "Platform",
    "title": "When installs go live",
    "text": "A capability becomes installable the moment it has a real executor — actual code LiTT can run, not a placeholder. When that happens, an Install button appears on its listing…"
  },
  {
    "href": "/docs/marketplace#using",
    "page": "Marketplace",
    "group": "Platform",
    "title": "Using installed capabilities",
    "text": "Once capabilities become installable, installed ones will be available to LiTT in Studio — LiTT uses them while it works for you. You don't pick specialists in Studio: LiTT is who…"
  },
  {
    "href": "/docs/marketplace#pricing",
    "page": "Marketplace",
    "group": "Platform",
    "title": "Pricing",
    "text": "Marketplace capabilities follow LiTT's standard plans — see /pricing for current prices. Nothing on the Marketplace charges anything today."
  },
  {
    "href": "/docs/marketplace#feedback",
    "page": "Marketplace",
    "group": "Platform",
    "title": "Shape the roadmap",
    "text": "Tell us which capabilities you want first — your feedback decides build order. Reach us from Studio chat or beta@litlabs.net ."
  },
  {
    "href": "/docs/safety",
    "page": "Safety & Approvals",
    "group": "Platform",
    "title": "Safety & Approvals",
    "text": "LiTT can edit files, run commands, and publish projects — real power, so it's gated by approvals. Here's what asks for your permission, and how to tune it."
  },
  {
    "href": "/docs/safety#principle",
    "page": "Safety & Approvals",
    "group": "Platform",
    "title": "The principle",
    "text": "Exploring is free; consequential actions ask first. LiTT can read your project, plan, and show you previews without bothering you. Anything that changes the world outside your…"
  },
  {
    "href": "/docs/safety#age-and-personal-safety",
    "page": "Safety & Approvals",
    "group": "Platform",
    "title": "Age and personal safety",
    "text": "LiTT is a general-audience service for people 13 and older and is not directed to children under 13. Never share passwords, payment-card numbers, government IDs, private keys, or…"
  },
  {
    "href": "/docs/safety#studio-approvals",
    "page": "Safety & Approvals",
    "group": "Platform",
    "title": "Approvals in Studio",
    "text": "How LiTT asks for approval before consequential actions, and how permission modes work."
  },
  {
    "href": "/docs/safety#cli-modes",
    "page": "Safety & Approvals",
    "group": "Platform",
    "title": "Permission modes in the CLI",
    "text": "The CLI lets you set how autonomous LiTT should be with --mode :"
  },
  {
    "href": "/docs/safety#models",
    "page": "Safety & Approvals",
    "group": "Platform",
    "title": "Models & routing",
    "text": "In Studio chat you choose how requests are handled:"
  },
  {
    "href": "/docs/safety#best-practices",
    "page": "Safety & Approvals",
    "group": "Platform",
    "title": "Best practices",
    "text": "How LiTT asks for approval before consequential actions, and how permission modes work."
  },
  {
    "href": "/docs/troubleshooting",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "Troubleshooting",
    "text": "Real fixes for the issues you're most likely to hit at launch. Start at the top — most problems are one of these."
  },
  {
    "href": "/docs/troubleshooting#preview-not-starting",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "Preview not starting",
    "text": "Wait for “Preparing preview…”"
  },
  {
    "href": "/docs/troubleshooting#terminal-disconnected",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "Terminal disconnected",
    "text": "If the terminal view shows as disconnected or never starts, close the Terminal tool and open it again from the Board toolbar. The panel is the visible window onto the commands LiTT…"
  },
  {
    "href": "/docs/troubleshooting#deployment-approval",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "Deployment waiting for approval",
    "text": "If a deployment seems stuck, check whether it's waiting on you: deploying is a consequential action, so Studio may be holding for your approval. Look for the approval prompt in…"
  },
  {
    "href": "/docs/troubleshooting#model-failure",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "Model or provider failure",
    "text": "If LiTT reports that a model or provider failed, it will tell you what happened rather than silently degrading. Your options:"
  },
  {
    "href": "/docs/troubleshooting#project-not-loaded",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "Project not loaded",
    "text": "If Studio looks empty — no files, no preview, chat with no context — no project is active. Select a project to make it active; chat, preview, and terminal all follow the active…"
  },
  {
    "href": "/docs/troubleshooting#refresh-recovery",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "Refresh & recovery",
    "text": "Refreshing the page is safe: your project files are saved, and Studio re-establishes the chat session, preview, and terminal connection on reload. If the UI ever gets into a weird…"
  },
  {
    "href": "/docs/troubleshooting#cli-connectivity",
    "page": "Troubleshooting",
    "group": "Help",
    "title": "CLI connectivity issues",
    "text": "Run this first. It checks environment, auth, network, project setup, and provider availability in one report."
  }
];

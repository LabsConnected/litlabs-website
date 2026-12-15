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
    "text": "Studio is the main workspace. It has three areas:"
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
    "text": "You drive LiTT by chatting. Pick a specialist for the job — LiTT , Coder (engineering), Writer , Researcher , Marketer , Analyst , Nova , Forge , Echo — or use LiTT Auto , which…"
  },
  {
    "href": "/docs#preview",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Preview",
    "text": "The Preview tab runs your active project so you can see and click through it while LiTT works. Preview starts automatically for the active project, and if it ever fails to start…"
  },
  {
    "href": "/docs#terminal",
    "page": "What LiTT is",
    "group": "Getting Started",
    "title": "Terminal",
    "text": "Studio includes a real terminal connected to your project's environment. LiTT uses it to install dependencies, run builds and tests, and inspect the project — and you can open it…"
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
    "text": "Studio is where you and LiTT build together. Three areas — the LiTT panel, the workspace, and the tools panel — stay in sync around one active project."
  },
  {
    "href": "/docs/studio#layout",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "The three areas",
    "text": "The Studio interface: LiTT chat, Plan, Canvas, Code, Preview, Media, Files, Terminal, and activity."
  },
  {
    "href": "/docs/studio#chat",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "LiTT chat",
    "text": "Chat is the primary control surface. You describe outcomes in plain language; LiTT responds with plans, file edits, terminal commands, and verification. Conversations are kept per…"
  },
  {
    "href": "/docs/studio#plan",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Plan",
    "text": "Before building, LiTT lays out the steps it intends to take. The Plan tab shows that breakdown — what will be created, changed, and verified. Review it, ask for changes, or let…"
  },
  {
    "href": "/docs/studio#canvas",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Canvas",
    "text": "Canvas is the visual working surface — a place to arrange ideas, mock up layouts, and explore directions visually before they become files. Use it when you're thinking in pictures…"
  },
  {
    "href": "/docs/studio#code",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Code",
    "text": "The Code tab shows your project's actual files. Every edit LiTT makes lands here as a real file change you can read, and you can switch between a file tree, an editor view, and an…"
  },
  {
    "href": "/docs/studio#preview",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Preview",
    "text": "Preview runs the active project so you can see and interact with it. Studio mounts exactly one preview per active project — it starts automatically, and if it ever fails to start…"
  },
  {
    "href": "/docs/studio#media",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Media",
    "text": "Media collects what LiTT generates for the project: images, video, music, and audio artifacts. Anything created during the build — a hero image, a product video, a jingle — shows…"
  },
  {
    "href": "/docs/studio#files",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Files & Components",
    "text": "The Files drawer browses the project's file tree — everything LiTT created or changed, organized the way a developer would expect. Components surfaces the reusable pieces.…"
  },
  {
    "href": "/docs/studio#terminal",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Terminal",
    "text": "The Terminal drawer is a real terminal connected to your project's environment. LiTT uses it to install dependencies, run builds and tests, and inspect the project — every command…"
  },
  {
    "href": "/docs/studio#activity",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Activity",
    "text": "The activity timeline is the project's log: missions sent, plans made, files edited, commands run, previews started, deployments prepared. When something surprises you, the…"
  },
  {
    "href": "/docs/studio#deploy-button",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "The Deploy button",
    "text": "The Deploy button in the Studio header opens the preview/deploy flow for the active project. Deploying is the deliberate step that prepares your project to go live — and it may…"
  },
  {
    "href": "/docs/studio#mobile",
    "page": "Studio Guide",
    "group": "Studio",
    "title": "Studio on mobile",
    "text": "On smaller screens Studio collapses into the same three areas with the LiTT panel available as an overlay sheet. All the same tabs — Plan, Canvas, Code, Preview, Media — and the…"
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
    "text": "The Preview tab runs your active project in a live runtime so you can click through it exactly as a visitor would. Studio mounts exactly one preview per active project — you'll…"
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
    "text": "When the preview looks right, the Deploy action in the Studio header prepares your project to go live. Deployment is separate from preview on purpose: it's the moment you decide…"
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
    "text": "Once capabilities become installable, installed ones will show up where they're used — including the agent selector in Studio chat. Pick the specialist for the job the same way…"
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
    "text": "If the terminal shows as disconnected or never starts, open the Terminal drawer and reconnect it from there. The terminal is only the visible console — LiTT installs dependencies,…"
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

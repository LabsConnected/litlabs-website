"use client";

import { useState } from "react";
import Link from "next/link";
import { Terminal, Copy, Check, Download, ArrowRight } from "lucide-react";
import "@/app/public-pages-tlc.css";

const INSTALL_COMMANDS = {
  npm: "npm install -g @litlabs1/litt-cli",
  pnpm: "pnpm add -g @litlabs1/litt-cli",
  npx: "npx @litlabs1/litt-cli --version",
  dlx: "pnpm dlx @litlabs1/litt-cli --version",
};

function CodeBlock({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard not available — ignore
    }
  }

  return (
    <div className="space-y-2">
      <div className="text-xs font-bold uppercase tracking-wide text-[#63745f]">{label}</div>
      <div className="flex items-center gap-2 rounded-xl border border-[#0b120d] bg-[#0b120d] p-3 pr-4 font-mono text-sm text-white/90 shadow-sm">
        <code className="flex-1 overflow-x-auto whitespace-pre">{command}</code>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? "Copied" : "Copy to clipboard"}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-white/10 text-white/60 transition hover:bg-white/10 hover:text-white"
        >
          {copied ? <Check size={16} /> : <Copy size={16} />}
        </button>
      </div>
    </div>
  );
}

export default function CliPageClient() {
  return (
    <main id="main-content" className="litt-public-light min-h-dvh bg-white text-[#0e1510] selection:bg-accent selection:text-on-accent">
      <section className="relative overflow-hidden pb-12 pt-[120px] lg:pt-[160px]">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_20%_0%,rgba(23,122,54,.16),transparent_40%),radial-gradient(circle_at_80%_100%,rgba(168,255,47,.08),transparent_40%)]" />
        <div className="relative mx-auto max-w-[1100px] px-5 lg:px-8">
          <div className="mb-8 inline-flex items-center gap-2 rounded-full border border-accent/30 bg-accent/10 px-3 py-1 text-xs font-bold text-accent">
            <Terminal size={12} />
            LiTT for your terminal
          </div>
          <h1 className="text-4xl font-black leading-[1.05] tracking-[-0.03em] sm:text-5xl lg:text-6xl">
            The same LiTT brain, <br className="hidden sm:block" />
            <span className="text-transparent bg-clip-text bg-linear-to-r from-accent to-[#8fd14f]">
              in your terminal.
            </span>
          </h1>
          <p className="mt-6 max-w-2xl text-lg leading-relaxed text-[#37463a]">
            Install the LiTT CLI and work with LiTT from the command line: inspect code,
            run health checks, typechecks, builds, tests, and deployment verification in
            your local repo. The CLI Core is promoted and stable. Building whole
            applications with it is experimental and still in qualification — it is
            labeled that way until it passes.
          </p>

          <div className="mt-12 grid gap-8 md:grid-cols-2">
            <div className="rounded-2xl border border-[#cfdec4] bg-white p-6 shadow-[0_24px_70px_rgba(14,60,26,0.12)]">
              <div className="mb-6 flex items-center gap-3">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-accent/10 text-accent">
                  <Download size={20} />
                </div>
                <h2 className="text-lg font-black">Install</h2>
              </div>
              <div className="space-y-4">
                <CodeBlock label="npm" command={INSTALL_COMMANDS.npm} />
                <CodeBlock label="pnpm" command={INSTALL_COMMANDS.pnpm} />
                <div className="pt-2 text-sm text-[#63745f]">
                  Or run once without installing:
                </div>
                <CodeBlock label="npx" command={INSTALL_COMMANDS.npx} />
                <CodeBlock label="pnpm dlx" command={INSTALL_COMMANDS.dlx} />
              </div>
            </div>

            <div className="rounded-2xl border border-[#cfdec4] bg-white p-6 shadow-[0_24px_70px_rgba(14,60,26,0.12)]">
              <div className="mb-6 flex items-center gap-3">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-[#e4f2d6] text-[#177a36]">
                  <Terminal size={20} />
                </div>
                <h2 className="text-lg font-black">Quickstart</h2>
              </div>
              <div className="space-y-4">
                <CodeBlock label="Verify" command="litt --version" />
                <CodeBlock label="Open the cockpit" command="litt" />
                <CodeBlock label="Run a health check" command="litt doctor" />
                <CodeBlock label="Run typecheck" command="litt check" />
              </div>
              <p className="mt-6 text-sm leading-relaxed text-[#63745f]">
                Requires Node.js 22+ and Git. Some commands need pnpm. Run{" "}
                <code className="rounded bg-[#edf3e4] px-1 py-0.5 text-[#0c5a26]">litt --help</code> to see everything.
              </p>
            </div>
          </div>

          <div className="mt-12 grid gap-6 sm:grid-cols-3">
            {[
              { title: "Own your workspace", copy: "Runs in your local repo. Files stay on your machine." },
              { title: "One operator, two doors", copy: "Chat with LiTT in Studio, or work with LiTT here in your terminal — the same operator, in your local repo." },
              { title: "Built for builders", copy: "Diffs, tests, builds, deployment verification, and approvals — in one flow." },
            ].map((item) => (
              <div key={item.title} className="rounded-xl border border-[#cfdec4] bg-white p-5 shadow-[0_16px_44px_rgba(14,60,26,0.07)]">
                <h3 className="mb-2 text-sm font-black text-[#0e1510]">{item.title}</h3>
                <p className="text-sm leading-relaxed text-[#37463a]">{item.copy}</p>
              </div>
            ))}
          </div>

          <div className="mt-12 overflow-hidden rounded-2xl border border-[#8fd14f]/25 bg-[#0b120d] shadow-[0_24px_70px_rgba(14,60,26,.45)]">
            <div className="flex items-center gap-2 border-b border-white/10 px-4 py-3">
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
              <span className="h-2.5 w-2.5 rounded-full bg-[#8fd14f]/70" />
              <span className="ml-3 font-mono text-xs text-white/40">your-project — litt</span>
              <span className="ml-auto rounded-full border border-[#8fd14f]/30 bg-[#8fd14f]/10 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#8fd14f]">
                Example session
              </span>
            </div>
            <div className="overflow-x-auto p-5 font-mono text-[13px] leading-6">
              <p><span className="text-[#8fd14f]">$</span> <span className="text-white/90">litt doctor</span></p>
              <p className="text-white/50">✓ Node 22 · Git · pnpm · auth · providers — all healthy</p>
              <p className="mt-3"><span className="text-[#8fd14f]">$</span> <span className="text-white/90">litt check</span></p>
              <p className="text-white/50">✓ Typecheck passed · 0 errors</p>
              <p className="mt-3"><span className="text-[#8fd14f]">$</span> <span className="text-white/90">litt deploy verify</span></p>
              <p className="text-white/50">✓ Deployment watched · production health verified</p>
            </div>
          </div>

          <div className="mt-10 flex flex-col items-start gap-3 rounded-2xl border border-[#cfdec4] bg-[#f2f7ea] p-6 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-black text-[#0e1510]">New to the CLI?</h2>
              <p className="mt-1 text-sm leading-relaxed text-[#63745f]">
                The full guide covers install, sign-in, every command, permission modes, and troubleshooting.
              </p>
            </div>
            <Link
              href="/docs/cli"
              className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-bold text-on-accent shadow-[0_10px_30px_rgba(23,122,54,.35)] transition hover:brightness-110"
            >
              Read the CLI guide
              <ArrowRight size={16} />
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}

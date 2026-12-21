"use client";

import {
  DocH1,
  DocH2,
  DocIntro,
  DocP,
  DocList,
  InlineCode,
  Callout,
  TermList,
} from "../_components/DocPrimitives";

/**
 * /docs/studio — the Studio guide. Describes the shipped Hybrid Board
 * only: chat is a fixed column on the left, the Board is on the right,
 * and the Board's tools open as panels summoned from one toolbar.
 * Anything the shipped UI does not have (mode toggles, workspace tabs,
 * a specialist picker) is not documented here.
 */
export default function StudioGuideClient() {
  return (
    <>
      <p className="mb-3 text-xs font-bold uppercase tracking-[0.28em] opacity-60">
        Guide
      </p>
      <DocH1>Studio</DocH1>
      <DocIntro>
        Studio is where you build with LiTT. Chat sits on the left; the
        Board sits on the right. You describe what you want in chat, and
        LiTT plans the work, edits real files, runs checks, and shows you
        the result on the Board. On a phone, chat comes first and the
        Board opens over it when you need it.
      </DocIntro>

      <DocH2 id="layout">The layout: chat + Board</DocH2>
      <DocP>
        There is one Studio layout — the Hybrid Board. It never switches
        modes:
      </DocP>
      <DocList
        items={[
          <>
            <strong>Chat (left).</strong>{" "}Your conversation with LiTT is a
            fixed column, always on screen. It is not a panel and it never
            gets covered by Board tools.
          </>,
          <>
            <strong>Board (right).</strong>{" "}The tools LiTT works with —
            Preview, Images, Files, Code, Browser, Terminal, and Deploy —
            open here as panels. One compact toolbar of buttons summons
            them; open the ones you need, close the ones you don&apos;t.
          </>,
          <>
            <strong>No tabs, no modes.</strong>{" "}There are no Chat/Browser
            tabs, no Live Site card, and no layout toggle. What you see is
            the one Studio layout, on every device.
          </>,
        ]}
      />

      <DocH2 id="chat-and-agents">Chat: LiTT, models, and your keys</DocH2>
      <DocP>
        In Studio you talk to <strong>LiTT</strong>{" "}— one assistant who
        runs the whole job. For specialized work, LiTT can hand parts of a
        job to internal workers behind the scenes; you never pick them,
        and there is no specialist picker. Your conversation is always
        with LiTT.
      </DocP>
      <DocP>
        To change how LiTT works, open the selector from the chat header
        menu (on a phone, from the Tools sheet). From there you can:
      </DocP>
      <DocList
        items={[
          <>
            <strong>Pick a LiTT mode or a specific model.</strong>{" "}Leave it
            on a LiTT mode and LiTT routes the work itself, or choose a
            named model when you want one.
          </>,
          <>
            <strong>Use your own keys (BYOK).</strong>{" "}The selector has a
            “Your keys — BYOK” section: add your own provider key and run
            on it instead of the built-in providers.
          </>,
          <>
            <strong>See provider health.</strong>{" "}Each provider shows its
            live state in the selector — available, degraded, or locked —
            so a failure is never a mystery.
          </>,
          <>
            <strong>Set how much LiTT asks first.</strong>{" "}Plan mode is
            read-only, Act mode asks for your approval before changes, and
            Auto mode approves safe steps on its own. See{" "}
            <InlineCode>Safety &amp; Approvals</InlineCode>{" "}for the
            details.
          </>,
        ]}
      />

      <DocH2 id="dashboard">Dashboard</DocH2>
      <DocP>
        LiTT&apos;s plan for your project is the <strong>Dashboard</strong>:
        the steps LiTT intends to take, in order. It lives inside the
        Code tool, next to the files it will touch. While work runs, the{" "}
        <strong>Jobs</strong>{" "}window tracks live progress — plan steps,
        checks, approvals waiting on you, and what changed.
      </DocP>

      <DocH2 id="preview">Preview</DocH2>
      <DocP>
        The Preview tool (its panel is titled <strong>Static View</strong>)
        runs your actual project so you can click through it exactly as a
        visitor would. Studio keeps exactly one preview per project — you
        will never have two competing copies running. On a phone, the
        preview can sit as a small floating window above the chat so you
        can keep typing while you watch it.
      </DocP>

      <DocH2 id="images">Images &amp; media</DocH2>
      <DocP>
        The Images tool is the Board&apos;s <strong>Media</strong>{" "}panel:
        your project&apos;s images, video, and music in one place, with
        thumbnails, a built-in viewer and player, and a composer for
        attaching assets into the conversation so LiTT can use them.
      </DocP>

      <DocH2 id="files">Files</DocH2>
      <DocP>
        The Files tool shows your project&apos;s real file tree. Every
        file LiTT creates or edits is here — nothing about your project
        is hidden behind the chat.
      </DocP>

      <DocH2 id="code">Code</DocH2>
      <DocP>
        The Code tool puts the file explorer and the code editor beside
        the page it is building, with a divider you can drag. The
        Dashboard (LiTT&apos;s plan) and Canvas &amp; Design are views
        inside the Code tool — they are not separate workspaces.
      </DocP>

      <DocH2 id="browser">Browser</DocH2>
      <DocP>
        The Browser tool is an embedded web view inside Studio, for
        checking a reference page or a live site without leaving your
        project. Browsing is a Board tool — chat itself has no browser
        tab.
      </DocP>

      <DocH2 id="terminal">Terminal</DocH2>
      <DocP>
        The Terminal tool (titled <strong>Terminal / Logs</strong>) shows
        the commands LiTT runs in your project&apos;s sandbox, their
        output, and the project logs — so you can always see what ran.
        You don&apos;t type shell commands into Studio; for terminal work
        in your own hands, that is the LiTT CLI — see the CLI guide.
      </DocP>

      <DocH2 id="deploy-button">Deploy</DocH2>
      <DocP>
        The <strong>Deploy button</strong>{" "}in the Board toolbar opens the
        Deploy tool, which sends the real deploy request for the active
        project and reports the result honestly — including the Checks
        results for the project. Deploying is a deliberate step: Studio
        asks for your approval first, and nothing ships without you.
      </DocP>

      <DocH2 id="also-on-the-board">Also on the Board</DocH2>
      <TermList
        terms={[
          {
            term: "Checks",
            definition:
              "The project's health checks in one panel — the same results the Deploy tool reports before anything ships.",
          },
          {
            term: "Jobs",
            definition:
              "Every run LiTT is doing for you: plan steps, progress, approvals waiting on you, and the changes each run made.",
          },
          {
            term: "Activity",
            definition:
              "The running timeline of what happened in the project — which files changed and which commands ran, in order.",
          },
        ]}
      />

      <DocH2 id="on-your-phone">Studio on your phone</DocH2>
      <DocP>
        On a phone, Studio is chat-first: the conversation takes the full
        width, and the Board comes to you as a sheet. A bottom bar gives
        you Chat, Static View (the preview), and Files at one tap; the
        rest of the Board tools are in the More sheet. Tools open
        full-width, stacked — the same Studio, arranged for a small
        screen.
      </DocP>

      <Callout kind="tip" title="Start with chat">
        You never have to open a Board tool to get work done. Describe
        what you want in chat — LiTT opens the tools it needs on the
        Board as it works.
      </Callout>
    </>
  );
}

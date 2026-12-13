/**
 * LiTT Intent Router
 *
 * Classifies a user message into an IntentClassification (mode, domains,
 * requirements) BEFORE the LLM is called. This is deterministic where
 * possible — regex + keyword matching. Ambiguous cases fall back to a
 * lightweight LLM call (not implemented in Phase 1; defaults to "think").
 *
 * The intent router enforces Principle 3 (Projects over chats): general
 * knowledge never requires a Project.
 *
 * See docs/litt/02-intent-router/classification.md
 */

import type { IntentClassification, LiTTMode } from "./types";

// ─── Mode detection patterns ────────────────────────────────────
// Ordered by specificity. First match wins.

interface ModePattern {
  mode: LiTTMode;
  patterns: RegExp[];
  requiresProject?: boolean;
  requiresExecution?: boolean;
  requiresCurrentInformation?: boolean;
  /**
   * Set only by the read-only workspace-inspection group below: the
   * turn requires the execution lane, but its completion is a read
   * answer, never a mutation. Recorded on the classification so the
   * quality gate and the launch flow can scope themselves by task
   * kind instead of re-deriving it from prose.
   *
   * "exec" is set only by the shell-command group below: the turn's
   * completion is a command's output, never a file write, so the
   * launch flow must not judge it by the build guard's file-writing
   * criterion.
   *
   * "media" is set only by the media-generation group below: the
   * turn's completion is the generated media result, never a site
   * build, so the quality gate must not judge it by the build
   * pipeline's evidence (LION-RUN-DIAGNOSIS-2026-11-16 Q1).
   */
  taskKind?: "inspection" | "exec" | "media";
  domains?: string[];
}

const MODE_PATTERNS: ModePattern[] = [
  // ─── status: system status questions ─────────────────────────
  {
    mode: "status",
    patterns: [
      // Bare "up" is NOT in this word list: modal + "up" also matches
      // phrasal launch verbs ("can you spin up a browser"), which must
      // reach the browser lane. "up" as a status word is covered by the
      // predicate pattern below instead.
      /\b(is|are|does|do|can|could|will|would)\b.*\b(working|connected|online|offline|available|ready|broken|down|status|configured|enabled|disabled)\b/i,
      // "up" only counts as a status word when it is the predicate —
      // "is the server up", "is it back up", "will it be up".
      /\b(is|are|was|were|be|being|still|back|come|comes|coming|stay|stays|staying)\b[^.!?]{0,30}\bup\b/i,
      /\b(voice|microphone|mic|tts|camera|terminal|github|deployment|supabase|stripe|vercel|cloudflare|browser)\b.*\b(working|connected|status|broken|down)\b/i,
      /\b(check|verify|test)\b.*\b(capabilit|connection|status|voice|terminal)\b/i,
    ],
    domains: ["platform"],
  },

  // ─── build (inspection): live-browser / preview inspection ───
  // A request to LOOK at this project's own rendered page — "use the
  // live browser to inspect this project's preview page", "look at
  // the site in the browser", "check that every image renders",
  // "screenshot the preview", "open the preview and tell me what you
  // see" — names no file and no mutation, so the #905 inspection
  // group below (file/folder/filename vocabulary only) never matched
  // it, and the build-mutation placement pattern ("use … page/hero")
  // or the browser-session group claimed the turn instead. taskKind
  // was never set, so the quality session fell back to prose scope
  // "standard" and demanded build/test evidence a read can never
  // produce — production run aa70559b (2026-11-11) failed the gate
  // with '"build" (pending), "test" (pending)' for a pure inspection
  // (ART-20261111-070 §2).
  //
  // ONE discriminating pattern, with the inspection group's exact
  // semantics (mode build, project + execution, taskKind inspection).
  // It must precede BOTH thief groups — first-match wins — so it sits
  // here, ahead of browser-session control and build-mutation. Three
  // guards keep that precedence safe:
  //  1. Whole-message MUTATION exclusion: any mutation verb anywhere
  //     ("inspect the preview and fix the hero", "check the page then
  //     update the headline", "build a page and show me in the
  //     browser") disqualifies the pattern, so hybrids keep their
  //     existing routing and full build gating.
  //  2. A page-ish object must be named (preview/site/page/hero/
  //     image/…): bare browser control ("use the browser to check
  //     the dashboard", "go to X in the browser") names none and
  //     stays in the browser-session lane below.
  //  3. The verb must be an inspection verb tied to a browser/preview
  //     target (either order), an open/show-me of the preview, or a
  //     check + renders pairing.
  // classifyTaskScope and the required stage sets are untouched: the
  // kernel signal remains the only source of the inspection scope.
  // Corpus: intent-router.browser-inspection.test.ts.
  {
    mode: "build",
    patterns: [
      /^(?![\s\S]*?\b(fix|edit|change|add|remove|update|delete|create|build|make|deploy|publish|redesign|restyle|revamp|overhaul|repair|modify|replace|rename|insert|generate|write|improve)\b)(?=[\s\S]*?\b(preview|website|web\s?page|homepage|site|page|hero|images?)\b)[\s\S]*?(?:\b(?:inspect|check|look\s+at|view|screenshot|verify)\b[^.!?]{0,60}\b(?:live\s+browser|browser|preview|website|web\s?page|homepage|site|page)\b|\b(?:live\s+browser|preview)\b[^.!?]{0,40}\b(?:inspect|check|look|view|screenshot)\b|\bopen\b[^.!?]{0,40}\bpreview\b|\bshow\s+me\b[^.!?]{0,40}\bpreview\b|\b(?:check|inspect|verify)\b[^.!?]{0,60}\brenders?\b)/i,
    ],
    requiresProject: true,
    requiresExecution: true,
    taskKind: "inspection",
    domains: ["engineering"],
  },

  // ─── browser: live browser session control ───────────────────
  // Browser-control intent is execution, not chat: without this lane,
  // "open a live browser session" fell through to think mode →
  // requiresExecution:false → the V1 read-only loop, which has no
  // browser tools — the model then confabulated "browser sessions
  // aren't available." Placed after status (so "is the browser
  // working?" stays a status question) and before ship/build (a
  // passing "browser" mention inside a build request must stay build —
  // these patterns require the browser to be the action's target).
  {
    mode: "browser",
    patterns: [
      // Session lifecycle — browser is the object of a launch verb:
      // "open a live browser", "start a browser session",
      // "launch a browser and go to example.com", "spin up a browser".
      /\b(open|launch|start|spawn|spin\s*up|fire\s*up|boot|bring\s*up)\b[^.!?]{0,40}\bbrowser\b/i,
      // Explicit session/lane mentions: "browser.session.start",
      // "a browser session", "the live browser".
      /\bbrowser[._\s-]*session\b/i,
      /\b(live|remote|headless)\s+browser\b/i,
      // Control handoff: "take over the browser", "take control of the
      // browser", "let me drive the browser", "give control back",
      // "hand the browser over".
      /\b(take\s*over|take\s+control|let\s+me\s+(drive|take|control))\b[^.!?]{0,40}\bbrowser\b/i,
      /\bbrowser\b[^.!?]{0,30}\b(control|drive|take\s*over)\b/i,
      /\b(give|hand|return|pass)\b[^.!?]{0,20}\bcontrol\b/i,
      // Navigation through the browser: "go to X in the browser",
      // "navigate the browser to the preview", "browse this site for
      // me", "use the browser to check the dashboard". The gap classes
      // allow "." because navigation targets are usually URLs —
      // "go to https://example.com in the browser" must still match.
      /\b(go|navigate|visit|browse|surf|head)\b[^!?]{0,50}\bbrowser\b/i,
      /\bbrowser\b[^.!?]{0,30}\b(go\s*to|navigate|visit|open|drive)\b/i,
      /\buse\b[^.!?]{0,20}\bbrowser\b/i,
      /\bbrowse\b[^.!?]{0,40}\b(site|page|url|link|for\s+me)\b/i,
      /\b(open|visit|check|go\s*to|navigate\s*to|look\s*at|show\s+me|take\s+(me\s+)?to)\b[^!?]{0,60}\bin\s+the\s+browser\b/i,
    ],
    requiresProject: false,
    requiresExecution: true,
    domains: ["platform"],
  },

  // ─── ship: deployment, publishing, payments ──────────────────
  {
    mode: "ship",
    patterns: [
      // Negated publish/deploy ("do not publish") is a build brief, not ship.
      /^(?![\s\S]*?\b(?:do not|don't|dont|never|without|no)\s+(?:publish|deploy|ship|release)\b)[\s\S]*?\b(deploy|deployment|publish|ship|release|go live|push to prod)\b/i,
      /\b(vercel|netlify|cloudflare pages|aws|gcp|azure)\b.*\b(deploy|publish)\b/i,
      /\b(pr|pull request|merge|release)\b/i,
    ],
    requiresProject: true,
    requiresExecution: true,
    domains: ["devops"],
  },

  // ─── build (exec): explicit shell-command execution ─────────
  // "run pwd && ls", "execute the command npm run build in the
  // sandbox", "run git status" — the user asked for a COMMAND to run,
  // not for files to be written. Without this group these turns fell
  // into the build group below (via the loose run/execute + command
  // pattern) with no taskKind, so the launch flow armed the build
  // guard and the run was judged by the file-writing criterion: a
  // successful `pwd && ls` ended with "The build produced no
  // successful file-writing operation" and its output never reached
  // the chat (Step 6 proof, 2026-11-14). Completion for this kind is
  // the command's output — recorded as taskKind "exec" so the launch
  // flow completes it like an inspection (tool-lane answer), never
  // like a build. Placed BEFORE the build group (first-match wins);
  // the patterns stay narrow so real builds are not stolen:
  //  1. an exec verb tied to a command/shell/terminal noun,
  //  2. an exec verb followed by shell chaining syntax (&& / ||) —
  //     prose requests do not contain shell operators,
  //  3. an exec verb tied to a bare well-known command token.
  // "run the tests" / "run the build" match none of these (no noun,
  // no operator, no command token) and stay in the build group.
  {
    mode: "build",
    patterns: [
      /\b(run|execute|exec)\b[^.!?]{0,40}\b(command|shell|terminal)\b/i,
      /\b(run|execute|exec)\b[^.!?]{0,80}(&&|\|\|)/,
      /\b(run|execute|exec)\b[^.!?]{0,60}\b(pwd|ls|cat|echo|whoami|uname|df|ps|env|printenv|node\s+--version|npm\s+--version|git\s+(status|log|diff|branch))\b/i,
    ],
    requiresProject: true,
    requiresExecution: true,
    taskKind: "exec",
    domains: ["engineering"],
  },

  // ─── build: implementation, file edits, code ─────────────────
  {
    mode: "build",
    patterns: [
      // Inspector-originated edits often name the UI target rather than a
      // source file. They are still real mutations and must enter the V2
      // structured-tool lane.
      /\b(change|edit|update|modify|rename|replace|delete|make|set)\b.*\b(selected|button|element|cta|label|visible text|text)\b/i,
      /\b(selected|button|element|cta)\b.*\b(change|edit|update|modify|rename|replace|delete|make|set)\b/i,
      /\b(implement|build|write|create|edit|update|fix|refactor|add|remove|delete|change)\b.*\b(file|component|function|code|api|route|page|endpoint|class|module|test|config|readme|package)\b/i,
      // Site/app artifacts. Without these, "build me a website" fell through
      // to `think` mode with requiresExecution:false, so the request reached
      // only the read-only loop — it could be discussed but never built.
      // Desire-driven artifact requests ("I want a landing page …", "I need
      // a website for …") express build intent without a leading imperative
      // verb. Without this they fell into `create`'s bare artifact-noun
      // pattern and took the text-only chat lane — the model echoed
      // tool-call markup that can never execute, and the run silently
      // completed with no file. The artifact list deliberately excludes
      // media nouns (image, logo, video, …) so generation requests stay in
      // `create`; it also excludes bare "site"/"store"/"shop" to avoid
      // catching "site visit" / "I want to shop".
      /\b(want|need|would like|looking for|get me|give me)\b.*\b(landing page|landing site|website|web ?site|web ?app|home ?page|web ?page|blog|portfolio|dashboard|app)\b/i,
      // "gimme" is colloquial "give me" — "gimme a portfolio site" is a build.
      // "extension" is a build artifact (browser/IDE extensions are
      // code) — "build a browser extension" must stay build, not
      // browser-session control.
      /\b(build|create|make|generate|scaffold|set up|gimme)\b.*\b(website|web ?site|web ?app|site|landing site|landing page|homepage|web page|webpage|blog|portfolio|store|shop|dashboard|app|extension)\b/i,
      /\b(rebuild|redesign|full[- ]love)\b.*\b(website|web ?site|site|homepage|landing page|page|grooming|business)\b/i,
      // Question-form desire: "what about a landing page for my barbershop?"
      // has no build verb, so it fell through to create's bare artifact-noun
      // pattern — a chat reply, nothing built.
      /\b(what about|how about|can we|let's)\b.*\b(landing page|website|web ?site|blog|portfolio|dashboard|app)\b/i,
      // Follow-up continuations: "now add a contact section". The leading
      // temporal word hijacked these into research ("now"); match the verb
      // pair first so they enter the execution lane.
      /\b(now|then|also|next)\s+(add|build|create|make|edit|update|fix|remove|delete|change)\b/i,
      // Mid-build continuations: "continue building the site", "keep
      // building the landing page", "finish building the homepage", "keep
      // working on the site". These name a real site artifact but use the
      // gerund form (building/working on) — \bbuild\b above does not match
      // "building" (the word boundary fails: the character after "d" is
      // "i", a word character). The turn fell through to think/research
      // with requiresExecution=false; the model then replied "I can't
      // write to the workspace directly on this turn" — narration, not a
      // mutation, while the turn still completed and charged credits
      // (live Studio acceptance finding, release-completion tranche,
      // 2026-12-03). Question openings are excluded like the other
      // mutation patterns above.
      /^(?!\s*(how|what|why|when|where|which|who|explain|describe|tell\s+me|show\s+me)\b)[\s\S]*?\b(continue|keep|resume|finish)\b[^.!?]{0,20}\b(building|editing|working\s+on|updating|creating|writing)\b[\s\S]*?\b(website|web ?site|web ?app|site|landing site|landing page|homepage|web page|webpage|blog|portfolio|store|shop|dashboard|app|extension|page)\b/i,
      // Terse imperatives: "landing page. puppet master theme. go."
      // Site-artifact noun (never media nouns: image/logo/video) + imperative
      // cue. Note: a [^.] gap cannot work here — the example itself has a
      // period right after the artifact noun. "do it"/"build it"/"make it"
      // may appear anywhere within ~60 chars; the weak bare "go" cue only
      // counts sentence-final (mid-sentence "go" over-matches chat like
      // "You should go see it").
      /\b(landing page|website|web ?site|web ?app|home ?page|blog|portfolio|dashboard|app)\b.{0,60}\b(do it|build it|make it)\b/i,
      /\b(landing page|website|web ?site|web ?app|home ?page|blog|portfolio|dashboard|app)\b[\s\S]{0,80}[.!?]\s*go[.!]?\s*$/i,
      // Media added to an existing target: "add images ... to my project".
      // The project/site target keeps this in the execution lane; a bare
      // "make me a logo" (no project target) still falls through to create.
      // Additive verbs only (add/upload/insert/put): the deliverable is
      // existing media being placed into the target.
      /\b(add|upload|insert|put)\b.*\b(images?|photos?|pictures?|media|gallery)\b.*\b(project|site|website|page|section)\b/i,
      // Generation INTO a site element stays build: "generate an image
      // for my landing page" asks for the image AND its placement in
      // the page — file-writing work the media lane does not do. The
      // target list deliberately excludes bare "project": "generate an
      // image ... and save it to this project" is a bare generation
      // whose deliverable merely lands in the project (the registry's
      // auto-insert saves it there) — this pattern's predecessor also
      // matched `generate ... project`, stole the turn into build, and
      // a successful generation then failed the build quality gate
      // (round-10 proof, 2026-11-16). That wording now falls through
      // to the media group below (taskKind "media").
      /\b(generate)\b.*\b(images?|photos?|pictures?|media|gallery)\b.*\b(site|website|page|section)\b/i,
      /\b(add|implement|support)\b.*\b(dark mode|feature|endpoint|route|page)\b/i,
      /\b(fix|debug|resolve|patch)\b.*\b(bug|error|issue|crash|fail)\b/i,
      /\b(edit|update|change|modify|rename|delete)\b.*\b(file|readme|config|code|component)\b/i,
      // Bare-filename file mutations: "add a comment to the top of
      // index.html and save", "update styles.css", "fix the typo in
      // app/page.tsx". Every other build pattern pairs a verb with a
      // category noun (file|page|component|…); a prompt naming a bare
      // filename with no category noun fell straight through to think →
      // the V1 text-only lane, where the model could only emit
      // unexecutable tool-call markup and the run failed with
      // TOOL_CALL_PARSE_FAILED. The mutation verb is the discriminator:
      // "what does index.html do?" / "explain index.html" have none and
      // stay think. Question-form openings (how/what/why/…) are excluded —
      // "how do I add a comment to index.html?" is a question, not an
      // execution request.
      /^(?!\s*(how|what|why|when|where|which|who|explain|describe|tell\s+me|show\s+me)\b)[\s\S]*?\b(add|edit|update|change|modify|write|create|insert|append|prepend|remove|delete|rename|replace|fix|save)\b[\s\S]{0,200}\b[a-zA-Z0-9_][\w.-]*\.(html?|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|mts|cts|json|jsonc|md|mdx|txt|text|xml|svg|yml|yaml|toml|ini|cfg|conf|env|properties|py|rb|go|rs|java|kt|kts|php|swift|c|h|cpp|hpp|cs|vue|svelte|sql|sh|bash|ps1|csv|tsv|png|jpe?g|gif|webp|ico|woff2?|ttf|mp4|webm)\b/i,
      // Existing product edits often describe the user-facing target rather
      // than naming a source file. They still require the executable V2 lane;
      // routing them to text-only chat silently drops the requested mutation.
      // redesign/revamp/restyle/overhaul and fix/repair are the same family:
      // "redesign my homepage", "fix the header on my site" are mutations.
      /\b(edit|update|change|modify|rename|replace|delete|redesign|revamp|restyle|overhaul|fix|repair)\b.*\b(site|website|web ?app|homepage|landing page|footer|header|nav|menu|section|theme|palette|colou?r|font|heading|headline|hero|banner|layout|background|tagline|copy|paragraph)\b/i,
      // Content-addition edits name the copy target, not the page:
      // "add a line to the welcome paragraph", "mention fresh pastries
      // in the welcome paragraph" (ACC-01 F2, 2026-11-22). "mention" is
      // not edit vocabulary and "paragraph"/"line" were in no target
      // list, so these fell to think/research with
      // requiresExecution=false — the model replied in prose, nothing
      // changed, and the turn still completed as "Done · No files
      // changed". The verb must be an addition/edit verb and the target
      // a page-part noun; "mention the paragraph in your reply" style
      // chat about text has no page-part target pairing this tight in
      // practice, and question openings are excluded like the other
      // mutation patterns.
      /^(?!\s*(how|what|why|when|where|which|who|explain|describe|tell\s+me|show\s+me)\b)[\s\S]*?\b(add|mention|insert|include|append|update|edit|change)\b[^.!?]{0,80}\b(paragraph|line|section|heading|headline|hero|header|footer|menu)\b/i,
      // Correction directives: the user is reporting that an edit went
      // wrong and wants the content restored — "that's the wrong page",
      // "put back the Harbor Lights name, the drinks and the hours"
      // (ACC-01 F2's follow-up turn, which also fell to think and
      // "completed" with no change). "wrong/incorrect + page-ish noun"
      // and restore-verbs paired with content nouns are the shapes;
      // bare opinion ("the wrong shade of blue") names no page/content
      // noun and stays chat.
      // Demonstrative correction openings name the project's page as
      // wrong — "that's the wrong page", "the page is wrong". The
      // page-noun requirement keeps chat false positives out ("that's
      // the wrong shade of blue", "I read the wrong page of the book"
      // — the latter also fails the second pattern: no correction
      // directive follows).
      /^(that'?s|this is|it'?s)\b[^.!?]{0,24}\bwrong\s+(page|site|website|homepage|web ?page|content|version|file)\b/i,
      /^the\s+(page|site|website|homepage)\s+is\s+wrong\b/i,
      /^(?!\s*(how|what|why|when|where|which|who|explain|describe|tell\s+me|show\s+me)\b)[\s\S]*?\bwrong\s+(page|site|website|homepage|web ?page|content|version|file)\b[\s\S]{0,120}\b(should be|should have|put back|fix|restore|instead)\b/i,
      // Question openings are excluded like the content-addition pattern
      // above: "How do I restore the page?" asks for an explanation, it
      // is not a correction directive (Greptile, PR #1103).
      /^(?!\s*(how|what|why|when|where|which|who|explain|describe|tell\s+me|show\s+me)\b)[\s\S]*?\b(put back|restore|bring back|revert)\b[\s\S]{0,100}\b(name|hours|menu|drinks?|prices?|page|site|homepage|content|text|title|paragraph|line|heading)\b/i,
      // …but a question SENTENCE followed by an explicit command is a
      // command: "What happened? Restore the page to the previous
      // version." The whole-message exclusion above rejects it, so a
      // correction that opens a later sentence matches here (Greptile,
      // PR #1103, second round). A teaching question keeps its verb
      // mid-sentence, so it still cannot match.
      /(?:[.!?]\s+)(put back|restore|bring back|revert)\b[\s\S]{0,100}\b(name|hours|menu|drinks?|prices?|page|site|homepage|content|text|title|paragraph|line|heading)\b/i,
      // The matched sentence carries its own question guard: "Why did
      // this happen? Why is the wrong page showing instead of my
      // site?" is two questions, not a correction (Greptile, PR #1103,
      // third round). The restore pattern above needs no such guard —
      // its verb must open the sentence, which a question word
      // already prevents.
      /(?:[.!?]\s+)(?!\s*(how|what|why|when|where|which|who|explain|describe|tell\s+me|show\s+me)\b)[\s\S]{0,60}?\bwrong\s+(page|site|website|homepage|web ?page|content|version|file)\b[\s\S]{0,120}\b(should be|should have|put back|fix|restore|instead)\b/i,
      // Placement commands use everyday verbs rather than edit-vocabulary —
      // "put this image on my homepage", "add that picture to the hero",
      // "insert the image into this page". Without this they fell into
      // `create` (or `research` when a leading "Now…" matched the recency
      // word list) and reached the text-only lane, where the model answered
      // "I have no tool access" and no mutation ever ran.
      /\b(put|add|place|insert|use|include|show|display|set)\b.*\b(site|website|web ?app|homepage|home ?page|landing ?page|web ?page|page|hero|section|header|footer|nav|menu)\b/i,
      /\b(run|execute)\b.*\b(tests?|builds?|lint|commands?|scripts?)\b/i,
    ],
    requiresProject: true,
    requiresExecution: true,
    domains: ["engineering"],
  },

  // ─── build (inspection): read-only workspace inspection ──────
  // A pure listing/read request names no MUTATION verb, so it matched
  // no build pattern above and fell through to `think` with
  // requiresExecution:false → the V1 text-only lane, whose model has
  // no tools attached and honestly declined ("file inspection tools
  // aren't available in this turn") while the turn created no run
  // record (2026-11-11 staging acceptance, Gate B project, #902
  // follow-up). Read-only inspection is still workspace execution: it
  // must take the V2 structured-tool lane (files.list / files.read)
  // where a verified workspace exists — and hit the messages route's
  // coded TOOL_EXECUTION_UNAVAILABLE refusal where it does not —
  // never a silent tool-less chat turn. Question-forms ABOUT a file
  // ("what does index.html do?") and how-to questions ("how do I list
  // files?") carry no inspection directive for THIS workspace and
  // stay out — the same discriminator discipline as the bare-filename
  // mutation pattern above.
  {
    mode: "build",
    patterns: [
      // Listing verbs + workspace nouns: "list the files in the
      // project", "show me the files", "list files", "show the
      // folder". How-to openings are teaching questions, not
      // directives — excluded by the lookahead.
      /^(?!\s*how\s+(do|can|would|should)\s+(i|you|we)\b)[\s\S]*?\b(list|show|display|enumerate)\b[^.!?]{0,60}\b(files?|file tree|directory|directories|folder|folders|project files|workspace contents)\b/i,
      // "what files are in this project?", "which files does it have?"
      /\b(what|which)\s+files?\b/i,
      // "what's in the src folder?", "what is inside the project?"
      /\bwhat(?:'s| is| are)\b[^.!?]{0,40}\b(in|inside)\b[^.!?]{0,40}\b(folder|directory|project|workspace|repo|repository|codebase)\b/i,
      // Structure asks: "show me the project structure", "what's the
      // directory structure of this project?"
      /\b(file|directory|folder|project|repo|repository|codebase|workspace)\s+(structure|tree|layout)\b/i,
      /\bstructure\s+of\b[^.!?]{0,40}\b(project|repo|repository|codebase|workspace)\b/i,
      // Read a named file: "read index.html", "open src/app/page.tsx",
      // "read the README.md file". The read verb is the discriminator;
      // question-form openings are excluded exactly as in the
      // bare-filename mutation pattern.
      /^(?!\s*(how|what|why|when|where|which|who|explain|describe|tell\s+me)\b)[\s\S]*?\b(read|open|cat|print|view)\b[\s\S]{0,60}\b[\w./-]*\.(html?|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|mts|cts|json|jsonc|md|mdx|txt|xml|svg|yml|yaml|toml|ini|cfg|conf|py|rb|go|rs|java|kt|kts|php|swift|c|h|cpp|hpp|cs|vue|svelte|sql|sh|bash|ps1|csv|tsv)\b/i,
      // "show me the contents of src/app/page.tsx",
      // "contents of the config file".
      /\bcontents?\s+of\b[^.!?]{0,80}\b[\w./-]*\.(html?|css|scss|js|jsx|ts|tsx|json|md|txt|xml|yml|yaml|toml)\b/i,
      /\bcontents?\s+of\b[^.!?]{0,40}\b(the\s+)?(file|folder|directory)\b/i,
    ],
    requiresProject: true,
    requiresExecution: true,
    taskKind: "inspection",
    domains: ["engineering"],
  },

  // ─── review: audits, reviews, security ───────────────────────
  {
    mode: "review",
    patterns: [
      /\b(audit|review|check|analyze|inspect|assess)\b.*\b(security|accessibility|performance|seo|code|quality|compliance|vulnerab)\b/i,
      /\b(code review|pr review|security review|a11y audit)\b/i,
      /\b(lighthouse|wcag|owasp|cve)\b/i,
    ],
    requiresProject: true,
    requiresExecution: true,
    domains: ["accessibility", "security"],
  },

  // ─── research: current information, comparison, investigation ─
  {
    mode: "research",
    patterns: [
      /\b(compare|latest|current|recent|today|now|price|cost|news|update|trend|forecast|market)\b/i,
      /\b(what.*cost|how much|price of|stock price|exchange rate)\b/i,
      /\b(research|investigate|find out|look up|search for)\b/i,
      /\b(who is winning|which is better|vs|versus)\b/i,
    ],
    requiresCurrentInformation: true,
    domains: ["commerce", "current_events"],
  },

  // ─── create (media generation): bare media asks ─────────────
  // "generate an image of a lion", "make me a logo", "need a
  // picture of a lion" — a deliverable media file, not site work
  // and not chat. image.generate lives in the V2 tool lane; without
  // requiresExecution these fell to the V1 text-only lane, whose
  // model has no tools and could only decline in prose (production
  // refusal, 2026-11-15). Placed after the build groups — media
  // added to a site ("add images to my project", line ~243 above)
  // keeps its build routing — and before the generic create group,
  // whose bare-verb/noun patterns carry no execution requirement.
  // The noun list mirrors the build group's excluded media nouns;
  // website/code artifacts are deliberately absent so build/create
  // requests for sites are never swallowed. The trailing lookahead
  // keeps support phrasings out: "I need to fix the image upload
  // bug" names a defect, not a deliverable (the fix+bug build
  // pattern claims it first anyway; this guards the bare forms).
  {
    mode: "create",
    patterns: [
      /\b(generate|create|make|produce|draw|render|design|paint|sketch)\b[^.!?]{0,40}\b(images?|pictures?|pics?|photos?|photographs?|drawings?|illustrations?|graphics?|banners?|thumbnails?|icons?|artwork|posters?|logos?|videos?|vids?)\b(?!\s+(?:uploads?|bugs?|errors?|files?|formats?|sizes?|resolutions?)\b)/i,
      /\b(need|want|would like|get me|give me|gimme)\b[^.!?]{0,30}\b(images?|pictures?|pics?|photos?|photographs?|drawings?|illustrations?|graphics?|banners?|thumbnails?|icons?|artwork|posters?|logos?|videos?|vids?)\b(?!\s+(?:uploads?|bugs?|errors?|files?|formats?|sizes?|resolutions?)\b)/i,
      // "draw a dragon" names the subject, not a media noun — the
      // verb itself is the artifact signal. Idiom objects excluded.
      /\b(draw|sketch|paint)\b[^.!?]{0,40}\b(?:a|an)\b(?!\s+(?:conclusion|breath|attention|bath)\b)/i,
    ],
    requiresExecution: true,
    // A bare media ask is a deliverable media file, not site work:
    // record the kind so the quality gate scopes the run to the
    // evidence a generation produces instead of falling back to the
    // prose classifier's "standard" build scope (which demanded
    // build/test evidence and failed a successful lion generation,
    // LION-RUN-DIAGNOSIS-2026-11-16 Q1).
    taskKind: "media",
    domains: ["design", "creative"],
  },

  // ─── create: design, generate, produce ───────────────────────
  {
    mode: "create",
    patterns: [
      /\b(design|create|generate|make|produce|draft|sketch|mockup|wireframe|prototype)\b/i,
      /\b(landing page|homepage|logo|brand|image|video|audio|music|art|graphic|poster|banner)\b/i,
      /\b(make notes|create a checklist|open in canvas|add to canvas|add to requirements)\b/i,
      /\b(write|draft)\b.*\b(blog|article|essay|email|tweet|post|copy|content|story|script)\b/i,
    ],
    domains: ["design", "creative"],
  },

  // ─── learn: explanations, teaching, concepts ─────────────────
  {
    mode: "learn",
    patterns: [
      /\b(explain|what is|what are|how does|why does|why is|teach|learn|understand|concept|definition|meaning)\b/i,
      /\b(difference between|vs|versus)\b/i,
      /\b(tutorial|guide|lesson|example|analogy)\b/i,
    ],
    domains: ["education"],
  },

  // ─── think: reasoning, analysis, planning (default) ──────────
  {
    mode: "think",
    patterns: [
      /\b(think|analyze|plan|strategy|brainstorm|idea|consider|evaluate|assess|estimate)\b/i,
      /\b(what if|should i|would it|could we|pros and cons|trade-?off)\b/i,
    ],
    domains: ["reasoning"],
  },
];

// ─── Domain inference ───────────────────────────────────────────

const DOMAIN_KEYWORDS: Record<string, RegExp[]> = {
  physics: [/\b(physics|quantum|relativity|black hole|gravity|thermodynamic|particle|wave|energy|force)\b/i],
  engineering: [/\b(code|program|software|api|database|frontend|backend|react|next|typescript|javascript|python|rust|go)\b/i],
  design: [/\b(design|ui|ux|layout|color|typography|wireframe|figma|sketch|brand|logo)\b/i],
  devops: [/\b(deploy|ci|cd|pipeline|docker|kubernetes|vercel|netlify|aws|gcp|azure|infra)\b/i],
  commerce: [/\b(price|cost|market|stock|revenue|profit|business|sales|customer)\b/i],
  accessibility: [/\b(accessib|a11y|wcag|screen reader|aria|semantic|keyboard|contrast)\b/i],
  security: [/\b(security|vulnerab|cve|owasp|xss|csrf|injection|auth|crypto)\b/i],
  creative: [/\b(write|story|poem|script|video|audio|music|art|brand|content)\b/i],
  education: [/\b(learn|teach|explain|tutorial|lesson|course|quiz|analogy)\b/i],
  current_events: [/\b(news|today|this week|latest|recent|happening|breaking)\b/i],
  notes: [/\b(note|notes|checklist|requirement|requirements|summary|minutes|agenda)\b/i],
  planning: [/\b(plan|roadmap|timeline|milestone|schedule|priority|backlog|sprint)\b/i],
  platform: [/\b(voice|microphone|tts|camera|terminal|github|supabase|stripe|vercel|cloudflare|browser)\b/i],
  reasoning: [/\b(reason|logic|argument|premise|conclusion|deduc|induc|infer)\b/i],
};

function inferDomains(message: string): string[] {
  const domains: string[] = [];
  for (const [domain, patterns] of Object.entries(DOMAIN_KEYWORDS)) {
    if (patterns.some((p) => p.test(message))) {
      domains.push(domain);
    }
  }
  return domains;
}

// ─── Private data detection ─────────────────────────────────────

const PRIVATE_DATA_PATTERNS = [
  /\b(my|mine|our|we|i am|i have|i need|i want)\b.*\b(project|file|code|app|site|page|repository|repo|account|wallet|payment|invoice|subscription)\b/i,
  /\b(show me|what.*do i have|list my|my projects|my files|my account)\b/i,
];

// ─── Anaphoric follow-up detection ─────────────────────────────
// "build it", "do that thing again but lime" — the user refers to prior
// context instead of naming a target. Flag these so callers with a project
// in context can ask a targeted clarification instead of dumping a generic
// chat reply. Only messages with NO artifact noun qualify (a named target
// is unambiguous even alongside "that").
const SITE_ARTIFACT_NOUN =
  /\b(landing page|website|web ?site|web ?app|home ?page|blog|portfolio|dashboard|app|button|element|cta|header|footer|nav|menu|section|file|component|function|code|api|route|endpoint|image|logo|video)\b/i;
const ANAPHORIC_WORD = /\b(it|that|those|these|again)\b/i;

// ─── Main classifier ────────────────────────────────────────────

/**
 * Classifies a user message into an IntentClassification.
 *
 * This is deterministic (no LLM call) in Phase 1. The blueprint allows
 * a lightweight LLM fallback for ambiguous cases, but that comes later.
 *
 * @param opts.hasProject - whether the request already has project context
 *   (passed through from the Kernel). Used to annotate anaphoric follow-ups.
 */
export function classifyIntent(
  message: string,
  opts?: { hasProject?: boolean },
): IntentClassification {
  const trimmed = message.trim();
  if (!trimmed) {
    return {
      mode: "think",
      domains: [],
      requiresProject: false,
      requiresCurrentInformation: false,
      requiresPrivateData: false,
      requiresExecution: false,
      confidence: 0.3,
      reasoning: "Empty message — defaulting to think mode.",
      anaphoricFollowUp: false,
    };
  }

  // Find first matching mode pattern
  let matchedMode: LiTTMode = "think";
  let matchedPattern: ModePattern | null = null;
  for (const pattern of MODE_PATTERNS) {
    if (pattern.patterns.some((p) => p.test(trimmed))) {
      matchedMode = pattern.mode;
      matchedPattern = pattern;
      break;
    }
  }

  // Infer domains from message + mode defaults
  const inferredDomains = inferDomains(trimmed);
  const modeDomains = matchedPattern?.domains ?? [];
  const domains = Array.from(new Set([...inferredDomains, ...modeDomains]));

  // Detect private data
  const requiresPrivateData = PRIVATE_DATA_PATTERNS.some((p) => p.test(trimmed));

  // If private data is required and mode is think/learn, upgrade to research
  // (the user wants info about their own stuff)
  const requiresProject = matchedPattern?.requiresProject ?? false;
  const requiresExecution = matchedPattern?.requiresExecution ?? false;
  const requiresCurrentInformation = matchedPattern?.requiresCurrentInformation ?? false;
  const taskKind = matchedPattern?.taskKind;

  // Confidence: high when a pattern matched explicitly, lower for default
  const confidence = matchedPattern ? 0.85 : 0.5;
  const reasoning = matchedPattern
    ? `Matched ${matchedMode} mode pattern. Domains: ${domains.join(", ") || "none"}.`
    : `No explicit pattern matched — defaulting to think mode. Domains: ${domains.join(", ") || "none"}.`;

  // Anaphoric follow-up marker (see detection block above).
  const anaphoricFollowUp =
    !SITE_ARTIFACT_NOUN.test(trimmed) && ANAPHORIC_WORD.test(trimmed);

  return {
    mode: matchedMode,
    domains,
    requiresProject,
    requiresCurrentInformation,
    requiresPrivateData,
    requiresExecution,
    taskKind,
    confidence,
    reasoning: anaphoricFollowUp
      ? `${reasoning} Anaphoric follow-up (no artifact noun)${opts?.hasProject ? " with project context — caller should clarify the target." : "."}`
      : reasoning,
    anaphoricFollowUp,
  };
}

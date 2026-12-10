/**
 * Deterministic direct-ops planner for `litt ask`.
 *
 * Straightforward, explicitly-specified operations — create/read/list
 * files, run a literal command, inspect git state, replace text in a
 * file — do not need a model at all. This planner recognizes ONLY
 * prompts whose every clause maps to a fully-parameterized operation;
 * anything ambiguous returns null and the caller falls back to the
 * model loop unchanged.
 *
 * Safety contract:
 *   - Every op still executes through the ExecutionGateway, so policy,
 *     approval, and path-safety checks apply identically to model calls.
 *   - No shell interpretation: "run" ops become bare argv (command +
 *     args[]); shell metacharacters reject the whole plan.
 *   - Anaphora ("it", "its contents") resolves ONLY to a path this
 *     same request just wrote — never to a guessed file.
 */

import * as path from "node:path";
import { decomposeSequentialRequest } from "@litt/agent-core";
import { isPronounRunClause, requestedRuntimeForClause, runtimeCandidatesForPath } from "./run-file.js";

export type DirectOp =
  | { kind: "tool"; toolId: string; args: Record<string, unknown>; label: string }
  | { kind: "file_replace"; path: string; find: string; replace: string; label: string }
  | { kind: "file_append"; path: string; content: string; label: string }
  | { kind: "file_insert"; path: string; content: string; anchor: string; position: "before" | "after"; label: string }
  | { kind: "file_rename_symbol"; path: string; from: string; to: string; label: string }
  | { kind: "run_file"; path: string; runtimes: string[][]; label: string }
  | { kind: "report"; label: string };

interface PlanContext {
  /** Path written by an earlier op in THIS request (anaphora target). */
  lastWritePath: string | null;
}

const FILE_PATH_RE = String.raw`[A-Za-z0-9_@%+=.,~\-\[\]()/\\ ]+?\.[A-Za-z0-9]{1,12}`;

function stripWrappingQuotes(s: string): string {
  const t = s.trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' || first === "'" || first === "`") && last === first) {
      return t.slice(1, -1);
    }
  }
  return t;
}

/** Split a command line into argv, honoring single/double quotes. */
export function parseCommandArgv(input: string): string[] | null {
  const argv: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let hasToken = false;
  for (const ch of input.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        argv.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (quote) return null; // unterminated quote
  if (hasToken || cur.length > 0) argv.push(cur);
  return argv.length > 0 ? argv : null;
}

/** Shell metacharacters that project.run cannot express — reject. */
const SHELL_META_RE = /&&|\|\||[;|><`$(){}]|\$\(|`/;

/**
 * Words that appear only in prose instructions, never as a literal argv
 * word. "node --version in the project and report the exact version"
 * executed `node` with the instruction as arguments and exited 0, which
 * read as success; any prose token rejects the plan instead.
 */
const PROSE_ARG_RE =
  /^(?:and|then|so|please|to|for|from|with|that|which|tell|report|show|give|me|it|its|the|a|an|of|on|at|by|is|are|was|were|will|should|must|could|would|let|now|just|also|again|back|confirm|verify|explain|describe|summari[sz]e|outputs?|results?)$/i;

/**
 * "create x.js that prints exactly: QUALIFY_OK" — a literal printable
 * payload is fully specified. Measured live: this exact request reached
 * the model path, which wrote the file but then typechecked the project
 * instead of running the script, looped, and failed the task. Generating
 * the one print statement the request names keeps it deterministic.
 *
 * Deliberately narrow: the payload must be a short literal, not an
 * expression ("adds 2 + 3 and prints the result" stays on the model
 * path — it names work to perform, not text to print).
 */
const PRINT_PAYLOAD_RE = new RegExp(
  String.raw`^\s*(?:please\s+)?(?:can you\s+)?(?:create|write|make|save|generate)\s+` +
    String.raw`(?:a\s+|an\s+|the\s+|new\s+)?(?:file\s+|script\s+)?["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?\s+` +
    String.raw`(?:that|which)\s+prints?\s+(?:(?:exactly|only)\s*:?\s*|:\s*)["'` + "'" + String.raw`]?(.+?)["'` + "'" + String.raw`]?\s*[.!?]*\s*$`,
  "i",
);

function printStatementFor(filePath: string, payload: string): string | null {
  const literal = payload.trim();
  if (!literal || literal.length > 80) return null;
  // An expression, a quantified result ("the result"), or a sentence is
  // not a literal payload — those requests ask for computation.
  if (/[+*/=<>]|\b(?:result|sum|answer|output|contents?)\b/i.test(literal)) return null;
  if (literal.split(/\s+/).length > 8) return null;
  const quoted = JSON.stringify(literal);
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return `console.log(${quoted});`;
  if (ext === ".py") return `print(${quoted})`;
  if (ext === ".sh" || ext === ".bash") return `echo ${JSON.stringify(literal)}`;
  return null;
}

function planWriteFile(clause: string, ctx: PlanContext): DirectOp | null {
  const printable = clause.match(PRINT_PAYLOAD_RE);
  if (printable) {
    const path = printable[1].trim();
    if (/\s/.test(path)) return null;
    const content = printStatementFor(path, printable[2]);
    if (content !== null) {
      ctx.lastWritePath = path;
      return {
        kind: "tool",
        toolId: "project.write_file",
        args: { path, content },
        label: `Writing file ${path}`,
      };
    }
  }
  // "create x.mjs that prints <expression>" is a CODE request. When the
  // deterministic print planner above declined (the payload needs
  // computation, not a literal), falling through here writes the PROSE
  // into the file — a script that cannot print anything. Measured
  // 2026-12-08. Refuse the plan so the model lane writes real code.
  if (/\b(?:that|which)\s+(?:prints?|outputs?|logs?|displays?|writes?)\b/i.test(clause)) return null;
  const m = clause.match(
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?(?:create|write|make|add|save|generate|put)\s+` +
        String.raw`(?:a\s+|an\s+|the\s+|new\s+)?(?:(?:file|text file|document|note|page)\b\s*)?` +
        String.raw`(?:called|named|at|in|to)?\s*["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?\s*` +
        String.raw`(?:,?\s*(?:containing|with|that contains|that says|that has|saying|whose content is|with the content|with content|with the text|with text|:|\+)\s*(.+))?$`,
      "is",
    ),
  );
  if (!m) return null;
  const path = m[1].trim();
  // A single path token, never a clause. Measured 2026-12-08: "Create
  // hello-iso4.mjs that prints iso-pass-4 with console.log" was planned as
  // a write to a file literally named after the rest of the sentence — it
  // created that 0-byte file and reported complete. A path containing
  // prose is ambiguous, so the plan is refused and the model lane resolves
  // the real target through the gateway instead.
  if (/\s/.test(path)) return null;
  // A captured "path" containing a space-separated "to" is the ambiguity
  // that produced a file literally named "second line to notes.md": the
  // user described an edit, the planner read it as a filename. Refuse the
  // plan and let the model lane (or a dedicated shape) handle it.
  if (/\s+to\s+/i.test(path) && /\.\w{1,12}$/.test(path.split(/\s+to\s+/i).pop() ?? "")) {
    return null;
  }
  let content = m[2] !== undefined ? stripWrappingQuotes(m[2]) : "";
  // "containing the word hi" → the payload is "hi", not "the word hi".
  content = content.replace(/^(?:the\s+)?(?:word|words|text|content|contents|phrase|message|line|lines|value|number|string)\s+/i, "");
  content = content.replace(/[.\s]+$/, (s) => (/[.!?]$/.test(s) ? s.slice(0, -1) : s));
  ctx.lastWritePath = path;
  return {
    kind: "tool",
    toolId: "project.write_file",
    args: { path, content },
    label: `Writing file ${path}`,
  };
}

/**
 * A trailing clause after a filename that only asks about the contents
 * ("and tell me what the seed line is", "then report the first line",
 * "what does it say"). The read itself already produces the evidence, so
 * these clauses need no extra planning — but they must NOT be allowed to
 * smuggle in new work ("then create out.txt"). Anything with a mutating or
 * execution verb stays off the direct path for the model/sequential lanes.
 */
const READ_TAIL_RE =
  /^(?:\s*(?:,|;)?\s*(?:and|then)\s+)?(?:tell\s+me|report|show\s+me|show|print|confirm|verify|check|give\s+me|what|verbatim|word\s+for\s+word|exactly\s+as\s+(?:it|written|is)|in\s+full|as[\s-]is|please\s+return|return\s+the\s+(?:full|entire|exact)|(?:no|do\s+not|don'?t)\s+summari[sz]e)\b/i;
const READ_TAIL_DENY_RE =
  /\b(?:write|create|edit|replace|delete|remove|run|execute|build|install|commit|push|fix|save|append|overwrite)\b/i;

function readTailIsAnswerOnly(tail: string): boolean {
  const rest = tail.trim();
  if (!rest) return true;
  if (!READ_TAIL_RE.test(rest)) return false;
  return !READ_TAIL_DENY_RE.test(rest);
}

function planReadFile(clause: string, ctx: PlanContext): DirectOp | null {
  // Anaphora first: "print it", "show its contents", "cat the file".
  if (
    /^\s*(?:please\s+)?(?:can you\s+)?(?:read|show|display|print|cat|output|dump|view|open|tell me|give me|what(?:'s| is| are) in|whats in)\s+(?:me\s+)?(?:the\s+|its\s+|that\s+)?(?:contents?\s+(?:of|in|for)\s+)?(?:it|that|this|them|the file|that file|this file|its contents|the contents|the file'?s contents|the file contents)\s*[?.!]*\s*$/i.test(clause)
  ) {
    if (!ctx.lastWritePath) return null;
    return {
      kind: "tool",
      toolId: "project.read_file",
      args: { path: ctx.lastWritePath },
      label: `Reading ${ctx.lastWritePath}`,
    };
  }
  // "what's in fixture.txt?" / "what does fixture.txt contain?" — a
  // question about one named file. These were classified READ by intent
  // but still reached the model, which on a weak local model answered
  // without opening the file (observed live on Android: the fixture's
  // "seed line" never appeared and the request burned a litt-coder:16k
  // turn). A named-file question is answerable from the file itself.
  const contentQuestion = clause.match(
    new RegExp(
      String.raw`^\s*(?:what(?:'s| is| are)\s+(?:in|inside)\s+(?:the\s+)?["'\`]?(` + FILE_PATH_RE + String.raw`)["'\`]?` +
        String.raw`|what\s+does\s+(?:the\s+(?:file\s+)?)?["'\`]?(` + FILE_PATH_RE + String.raw`)["'\`]?\s+(?:say|contain|include|have|hold|read)\b)` +
        String.raw`[^.!?]*[?.!]*\s*$`,
      "i",
    ),
  );
  if (contentQuestion) {
    const path = (contentQuestion[1] ?? contentQuestion[2] ?? "").trim();
    if (path) {
      return {
        kind: "tool",
        toolId: "project.read_file",
        args: { path },
        label: `Reading ${path}`,
      };
    }
  }

  const m = clause.match(
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?(?:read|show|display|print|cat|output|dump|view|open|tell me|give me|what(?:'s| is| are) in|whats in)\s+` +
        String.raw`(?:me\s+)?(?:the\s+)?(?:full\s+|entire\s+|whole\s+)?(?:contents?\s+(?:of|in|for)\s+|file\s+)?["'\`]?(` + FILE_PATH_RE + String.raw`)["'\`]?\s*(?:back|again)?\s*(.*?)\s*[?.!]*\s*$`,
      "i",
    ),
  );
  if (!m) return null;
  // A path is ONE token. The old planner captured "full contents of
  // package.json" as a literal path and dispatched a read of a file that
  // does not exist.
  const readPath = m[1].trim();
  if (/\s/.test(readPath)) return null;
  // The tail may ask about what was read ("and tell me the seed line");
  // it may not introduce another operation. Without this guard a tail like
  // "then create out.txt" would be silently dropped and the plan would
  // report completion having done only the read.
  if (!readTailIsAnswerOnly(m[2] ?? "")) return null;
  return {
    kind: "tool",
    toolId: "project.read_file",
    args: { path: readPath },
    label: `Reading ${readPath}`,
  };
}

/**
 * Reduce the words after a location preposition to ONE relative path.
 * "packages" → packages; "the packages folder" → packages; workspace nouns
 * and phrases → "" (the project root).
 */
function cleanListTarget(raw: string): string {
  let tok = raw.trim().replace(/^["'`]+|["'`.,;:)\]]+$/g, "");
  tok = tok.replace(/^(?:the|my|our|this|that)\s+/i, "");
  tok = tok.replace(/^(?:folder|directory|dir)\s+/i, "");
  tok = tok.replace(/\s+(?:folder|directory|dir)\s*$/i, "");
  if (/^(?:this|the|my|that|current|here|project|repo|repository|workspace|codebase|cwd|root)$/i.test(tok)) {
    return "";
  }
  // A path token, never a phrase: the lazy separator used to read
  // "directories inside packages" as the literal path "side packages"
  // (alternation matched "in" first), which listed nothing.
  if (/\s/.test(tok)) return "";
  return tok;
}

function planListFiles(clause: string): DirectOp | null {
  const m = clause.match(
    /^\s*(?:please\s+)?(?:can you\s+)?(?:list|show|display)\s+(?:me\s+)?(?:the\s+|all\s+)?(?:files and folders|files|file list|directories|dirs|contents|folders|top.level (?:files|directories|dirs))\s*(?:inside|in|of|under|for|at)?\s*["'`]?([\w.@\/\\~ -]*)["'`]?\s*[?.!]*\s*$/i,
  );
  if (!m) return null;
  const dir = cleanListTarget(m[1] ?? "");
  return {
    kind: "tool",
    toolId: "project.list_files",
    args: dir ? { path: dir } : {},
    label: dir ? `Listing ${dir}` : "Listing project files",
  };
}

/**
 * "Report the git status and list the top-level files" is two deterministic
 * operations. Planning only the first silently dropped the second; leaving
 * both to the model produced a confused summary after the tools had already
 * returned correct evidence.
 */
function planStatusAndList(clause: string): DirectOp[] | null {
  const wantsList = /\b(?:list|show)\b[^.]*\bfiles\b/i.test(clause);
  const wantsStatus = /\bgit\s+status\b|\b(?:repo|repository|project)\s+status\b|\bstatus\s+of\b/i.test(clause);
  if (!wantsList || !wantsStatus) return null;
  return [
    { kind: "tool", toolId: "project.status", args: {}, label: "Git status" },
    { kind: "tool", toolId: "project.list_files", args: {}, label: "Listing project files" },
  ];
}

function planGit(clause: string): DirectOp | null {
  const c = clause.trim();
  if (/\bgit\s+status\b|\b(?:repo|repository|project)\s+status\b|\bstatus\s+of\s+(?:the\s+)?(?:repo|repository|project|git)\b/i.test(c)) {
    return { kind: "tool", toolId: "project.status", args: {}, label: "Git status" };
  }
  if (/\bgit\s+diff\b|\b(?:show|give|display)\s+(?:me\s+)?(?:the\s+)?diff\b|\bdiff\s+of\s+(?:the\s+)?(?:repo|changes|working tree)\b/i.test(c)) {
    return { kind: "tool", toolId: "project.diff", args: { staged: false }, label: "Git diff" };
  }
  if (/\bgit\s+log\b|\brecent\s+commits\b|\bcommit\s+history\b/i.test(c)) {
    return { kind: "tool", toolId: "project.log", args: {}, label: "Git log" };
  }
  if (/\bgit\s+branch\b|\bcurrent\s+branch\b/i.test(c)) {
    return { kind: "tool", toolId: "project.branch", args: {}, label: "Git branch" };
  }
  return null;
}

function planScript(clause: string): DirectOp | null {
  const c = clause.trim();
  let toolId: string | null = null;
  if (/\b(?:run|execute)\s+(?:the\s+|all\s+)?tests?\b|\brun\s+the\s+test\s+suite\b/i.test(c)) toolId = "project.test";
  else if (/\btypecheck\b|\btype[- ]?check\b|\btsc\b/i.test(c) && /\b(?:run|execute|do|perform)?\s*$/i.test(c.replace(/type[- ]?check|\btsc\b/gi, ""))) toolId = "project.check";
  else if (/\b(?:run|execute)\s+(?:the\s+)?build\b|\bbuild\s+the\s+project\b/i.test(c)) toolId = "project.build";
  if (!toolId) return null;
  return { kind: "tool", toolId, args: {}, label: toolId.replace("project.", "") };
}

function planRunCommand(clause: string): DirectOp | null {
  const m = clause.match(/^\s*(?:please\s+)?(?:can you\s+)?(?:run|execute)\s+(?:the\s+)?(?:command\s+|cmd\s+|shell\s+command\s+)?(.+?)\s*[?.!]*\s*$/i);
  if (!m) return null;
  const raw = m[1].trim();
  if (!raw) return null;
  // "run a command that prints X" is not a literal command — leave it
  // to the model path rather than inventing argv for "a command ...".
  if (/^(?:a|an|the|some|this|that)\s+(?:command|cmd|script|program|thing|tool)\b/i.test(raw)) return null;
  if (raw.includes(" that ")) return null;
  // "then run it" refers to the work done in the previous step, not a
  // program named "it". Measured: "Create calc.js … then run it" planned
  // a project.run of the literal command "it" and created no file.
  if (/^(?:it|this|that|them|it\s+again|the\s+(?:file|script|program|command|code|module))\b/i.test(raw)) return null;

  // An explicitly delimited command (`node --version`, "pnpm test") is
  // unambiguous: use the delimited text verbatim, treating the remainder
  // as the report request. This is what makes "Run `node --version` and
  // report the output." deterministic instead of model-guessed.
  let commandText = raw;
  const delimited = raw.match(/^`([^`]+)`/)
    ?? raw.match(/^"([^"]+)"/)
    ?? raw.match(/^'([^']+)'/);
  if (delimited?.[1] !== undefined) {
    commandText = delimited[1];
    const rest = raw.slice(delimited[0].length).trim();
    // Only a report tail may follow a delimited command.
    if (rest && !/^(?:and\b|then\b|,|\.|;|-)/i.test(rest)) return null;
  }

  if (SHELL_META_RE.test(commandText)) return null;
  const argv = parseCommandArgv(commandText);
  if (!argv || argv.length === 0) return null;
  if (argv.slice(1).some((tok) => PROSE_ARG_RE.test(tok))) return null;
  const command = argv[0];
  // Bare interpreter/shell invocations stay on the model path — the
  // gateway's risk policy decides, but we never construct them here.
  if (/^(?:sh|bash|zsh|fish|cmd|powershell|pwsh|wsl|sudo|su)$/i.test(command)) return null;
  return {
    kind: "tool",
    toolId: "project.run",
    args: { command, args: argv.slice(1) },
    label: `Running ${command}`,
  };
}

/**
 * "then run it" / "execute the script" resolves to the file this same
 * request just wrote, with the runtime chosen from its extension. The
 * executor verifies the file exists before running and still dispatches
 * project.run through the gateway — deterministic target, identical
 * guards. No prior write or no known runtime returns null so the clause
 * stays off the direct path rather than inventing a command.
 */
function planRunAnaphora(clause: string, ctx: PlanContext): DirectOp | null {
  if (!isPronounRunClause(clause) || !ctx.lastWritePath) return null;
  // "run it with node" names the interpreter the user wants; otherwise
  // it is chosen from the file extension.
  const requested = requestedRuntimeForClause(clause);
  const runtimes = requested
    ? [[requested]]
    : runtimeCandidatesForPath(ctx.lastWritePath);
  if (!runtimes) return null;
  return {
    kind: "run_file",
    path: ctx.lastWritePath,
    runtimes,
    label: `Running ${ctx.lastWritePath}`,
  };
}

/**
 * "append X to notes.md" / "add X to the end of notes.md".
 *
 * Append is the one edit that must NEVER rewrite the existing content —
 * the executor reads, appends and re-reads to verify. Placed before the
 * generic create/write planner, whose "add" verb would otherwise treat
 * "append hello to notes.md" as a file named "hello to notes.md".
 */
function planFileAppend(clause: string, _ctx: PlanContext): DirectOp | null {
  const pattern = (verb: string, tail: string) =>
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?` +
        verb +
        String.raw`\s+["'` + "'" + String.raw`]?(.+?)["'` + "'" +         String.raw`]?\s+to\s+` +
        tail +
        String.raw`\s*["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?\s*[?.!]*\s*$`,
      "is",
    );
  const m =
    clause.match(pattern(String.raw`append`, String.raw`(?:the\s+)?(?:end\s+of\s+)?`)) ??
    clause.match(pattern(String.raw`add`, String.raw`(?:the\s+)?end\s+of\s+`));
  if (!m) return null;
  const content = stripWrappingQuotes(m[1] ?? "");
  const filePath = m[2]?.trim();
  if (!content || !filePath) return null;
  return {
    kind: "file_append",
    path: filePath,
    content,
    label: `Appending to ${filePath}`,
  };
}

/**
 * "insert X after the line Y in file F" / "in file F insert X before 'Y'".
 * The anchor is matched against whole existing lines, never rewritten.
 */
function planFileInsert(clause: string, _ctx: PlanContext): DirectOp | null {
  // Optional wrapping quote around a value (double, single, or backtick).
  const q = "[\"'`]?";
  const pathGroup = String.raw`["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?`;
  // "insert X after the line Y in file F"
  const direct = clause.match(
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?insert\s+` + q + String.raw`(.+?)` + q +
        String.raw`\s+(before|after)\s+(?:the\s+)?(?:line\s+)?` + q + String.raw`(.+?)` + q +
        String.raw`\s+in\s+(?:the\s+)?(?:file\s+)?` + pathGroup +
        String.raw`\s*[?.!]*\s*$`,
      "is",
    ),
  );
  if (direct) {
    const content = stripWrappingQuotes(direct[1] ?? "");
    const anchor = stripWrappingQuotes(direct[3] ?? "");
    const filePath = direct[4]?.trim();
    if (!content || !anchor || !filePath) return null;
    return {
      kind: "file_insert",
      path: filePath,
      content,
      anchor,
      position: direct[2] === "before" ? "before" : "after",
      label: `Inserting into ${filePath}`,
    };
  }

  // "in file F insert X before 'Y'"
  const inFile = clause.match(
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?(?:in|inside)\s+(?:the\s+)?(?:file\s+)?` + pathGroup +
        String.raw`\s*,?\s*insert\s+` + q + String.raw`(.+?)` + q +
        String.raw`\s+(before|after)\s+(?:the\s+)?(?:line\s+)?` + q + String.raw`(.+?)` + q +
        String.raw`\s*[?.!]*\s*$`,
      "is",
    ),
  );
  if (!inFile) return null;
  const content = stripWrappingQuotes(inFile[2] ?? "");
  const anchor = stripWrappingQuotes(inFile[4] ?? "");
  const filePath = inFile[1]?.trim();
  if (!content || !anchor || !filePath) return null;
  return {
    kind: "file_insert",
    path: filePath,
    content,
    anchor,
    position: inFile[3] === "before" ? "before" : "after",
    label: `Inserting into ${filePath}`,
  };
}

/**
 * "add a second line to notes.md that says second" — an append, not a file
 * named "second line to notes.md". Measured: the write planner captured that
 * phrase as the path and reported success for a file nobody asked for.
 */
function planAddLineToFile(clause: string): DirectOp | null {
  const m = clause.match(
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?add\s+(?:a\s+|another\s+)?(?:new\s+)?(?:second\s+|third\s+)?line\s+(?:to|in)\s+(?:the\s+)?(?:file\s+)?["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?\s+(?:that\s+says|saying|with(?:\s+the\s+text)?|containing)\s+["'` + "'" + String.raw`]?(.+?)["'` + "'" + String.raw`]?\s*[?.!]*\s*$`,
      "is",
    ),
  );
  if (!m) return null;
  const filePath = m[1]?.trim();
  const content = stripWrappingQuotes(m[2] ?? "");
  if (!filePath || !content) return null;
  return { kind: "file_append", path: filePath, content, label: `Appending to ${filePath}` };
}

/**
 * "change the greeting in app.js from Hello to Hi" — a replace with the
 * target and the old/new text all explicit. Measured: without this shape the
 * request went to the model, which wrote a NEW file at src/js/app.js and
 * reported success while app.js never changed.
 */
function planChangeFromTo(clause: string, ctx: PlanContext): DirectOp | null {
  const m = clause.match(
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?(?:change|replace|update|edit)\s+(?:the\s+)?(.+?)\s+in\s+(?:the\s+)?(?:file\s+)?["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?\s+from\s+["'` + "'" + String.raw`]?(.+?)["'` + "'" + String.raw`]?\s+to\s+["'` + "'" + String.raw`]?(.+?)["'` + "'" + String.raw`]?\s*[?.!]*\s*$`,
      "is",
    ),
  );
  if (!m) return null;
  const filePath = m[2]?.trim();
  const find = stripWrappingQuotes(m[3] ?? "");
  const replace = stripWrappingQuotes(m[4] ?? "");
  if (!filePath || !find || !replace) return null;
  ctx.lastWritePath = filePath;
  return {
    kind: "file_replace",
    path: filePath,
    find,
    replace,
    label: `Editing ${filePath}`,
  };
}

/**
 * "rename greet to sayHello in app.js and update its call" — a symbol rename,
 * including the references in the same file.
 *
 * Measured: this exact request (a two-line function plus its call) went to
 * litt-coder:16k for 75.7s and failed. A word-boundary rename with a count
 * check is deterministic, and the target-existence preflight already blocks
 * editing a file that is not there.
 */
function planRenameSymbol(clause: string, ctx: PlanContext): DirectOp | null {
  const m = clause.match(
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?rename\s+(?:the\s+)?(?:function|method|symbol|variable|constant|const|class|property)?\s*["'` + "'" + String.raw`]?(\w+)["'` + "'" + String.raw`]?\s+to\s+["'` + "'" + String.raw`]?(\w+)["'` + "'" + String.raw`]?\s+in\s+(?:the\s+)?(?:file\s+)?["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?` +
        String.raw`(?:\s*,?\s*(?:and\s+)?(?:update|fix|adjust)(?:\s+(?:its|the|all|any))?\s+(?:call|callers|references|usages?|calls))?\s*[?.!]*\s*$`,
      "is",
    ),
  );
  if (!m) return null;
  const from = m[1];
  const to = m[2];
  const filePath = m[3]?.trim();
  if (!from || !to || !filePath || from === to) return null;
  ctx.lastWritePath = filePath;
  return {
    kind: "file_rename_symbol",
    path: filePath,
    from,
    to,
    label: `Renaming ${from} → ${to} in ${filePath}`,
  };
}

function planFileReplace(clause: string, ctx: PlanContext): DirectOp | null {
  // "replace X with Y in file F" / "in file F replace X with Y" /
  // "edit file F replacing X with Y"
  //
  // The find text itself may contain "by" or "with" ("replace Built
  // by litt ask with …"), so a lazy (.+?) separator misparses: "Built
  // by" splits at the inner "by" and corrupts the file. Match "with"
  // first (the common form), then fall back to "by" — each pass uses a
  // greedy find so the LAST valid separator wins.
  const build = (sep: string) =>
    new RegExp(
      String.raw`^\s*(?:please\s+)?(?:can you\s+)?(?:replace|edit|update|change)\s+` +
        String.raw`["'` + "'" + String.raw`]?(.+)["'` + "'" + String.raw`]?\s+` + sep + String.raw`\s+` +
        String.raw`["'` + "'" + String.raw`]?(.+?)["'` + "'" + String.raw`]?\s+in\s+(?:the\s+)?(?:file\s+)?["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?\s*[?.!]*\s*$`,
      "is",
    );
  let m = clause.match(build(String.raw`with`)) ?? clause.match(build(String.raw`by`));
  if (!m) {
    const buildInFile = (sep: string) =>
      new RegExp(
        String.raw`^\s*(?:please\s+)?(?:can you\s+)?(?:in|inside)\s+(?:the\s+)?(?:file\s+)?["'` + "'" + String.raw`]?(` + FILE_PATH_RE + String.raw`)["'` + "'" + String.raw`]?\s*,?\s*(?:replace|edit|change)\s+` +
          String.raw`["'` + "'" + String.raw`]?(.+)["'` + "'" + String.raw`]?\s+` + sep + String.raw`\s+` +
          String.raw`["'` + "'" + String.raw`]?(.+?)["'` + "'" + String.raw`]?\s*[?.!]*\s*$`,
        "is",
      );
    m = clause.match(buildInFile(String.raw`with`)) ?? clause.match(buildInFile(String.raw`by`));
    if (m) {
      const [, path, find, replace] = m;
      if (!find || !replace) return null;
      ctx.lastWritePath = path.trim();
      return {
        kind: "file_replace",
        path: path.trim(),
        find: stripWrappingQuotes(find),
        replace: stripWrappingQuotes(replace),
        label: `Editing ${path.trim()}`,
      };
    }
    return null;
  }
  const [, find, replace, path] = m;
  if (!find || !replace || !path) return null;
  ctx.lastWritePath = path.trim();
  return {
    kind: "file_replace",
    path: path.trim(),
    find: stripWrappingQuotes(find),
    replace: stripWrappingQuotes(replace),
    label: `Editing ${path.trim()}`,
  };
}

/**
 * True when the clause is a pure report of work already done ("tell me what
 * it printed"). Exported so the sequential orchestrator can answer it from the
 * real captured output instead of asking the model to restate — measured:
 * the model reported "4" for a command that printed 5.
 */
export function isReportClause(clause: string): boolean {
  return planReport(clause) !== null;
}

function planReport(clause: string): DirectOp | null {
  // Trailing report clauses ("tell me what it printed", "summarize what
  // happened") carry no executable op — the direct executor's final
  // report already contains every tool's actual output. Mapping them to
  // a no-op keeps multi-step plans complete without inventing work.
  // Only clauses that explicitly reference the work just performed —
  // "explain the architecture" needs the model, "tell me what it
  // printed" is satisfied by the executor's real-output report.
  if (
    /\b(?:what\s+(?:it|they|the\s+command|the\s+output|was|were)|what\s+happened|the\s+(?:output|result|results)|it\s+printed|what\s+was\s+printed|summari[sz]e\s+(?:what|the\s+result|the\s+output|the\s+changes)|report\s+(?:the\s+)?(?:results?|output|what)|tell\s+me\s+what)\b/i.test(clause)
  ) {
    return { kind: "report", label: "Reporting results" };
  }
  return null;
}

function planSingleOp(clause: string, ctx: PlanContext): DirectOp | null {
  return (
    planAddLineToFile(clause) ??
    planFileAppend(clause, ctx) ??
    planFileInsert(clause, ctx) ??
    planRenameSymbol(clause, ctx) ??
    planChangeFromTo(clause, ctx) ??
    planWriteFile(clause, ctx) ??
    planFileReplace(clause, ctx) ??
    planReadFile(clause, ctx) ??
    planListFiles(clause) ??
    planGit(clause) ??
    planScript(clause) ??
    planRunAnaphora(clause, ctx) ??
    planRunCommand(clause) ??
    planReport(clause)
  );
}

/**
 * Plan a whole request as deterministic ops. Returns null unless EVERY
 * clause of the (possibly decomposed) request maps to a concrete op.
 */
/**
 * A conditional repair loop — "run the tests; if they fail, fix the code
 * and run them again until they pass".
 *
 * Measured 2026-12-10: this exact request was planned as a bare
 * project.test run, which reported the failure and stopped — no fix was
 * ever attempted. Anything that asks the runtime to REACT to a result
 * needs the agent loop's repair path, not a fixed operation sequence, so
 * every deterministic lane (direct ops, sequential decomposition) must
 * decline it.
 */
export function isConditionalRepairRequest(prompt: string): boolean {
  const text = prompt.trim();
  if (!text) return false;
  return (
    /\bif\b[^.?!]{0,80}\b(?:fail(?:s|ed)?|error(?:s)?|broken)\b/i.test(text) ||
    /\buntil\b[^.?!]{0,60}\bpass(?:es|ed)?\b/i.test(text) ||
    /\b(?:fix|repair|debug)\b[^.?!]{0,40}\b(?:and|then)\b[^.?!]{0,40}\b(?:run|retry|re-?run|test|verify)\b/i.test(text)
  );
}

export function planDirectOps(prompt: string): DirectOp[] | null {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  if (isConditionalRepairRequest(trimmed)) return null;
  const clauses = decomposeSequentialRequest(trimmed) ?? [trimmed];
  if (clauses.length > 4) return null;
  const ctx: PlanContext = { lastWritePath: null };
  const ops: DirectOp[] = [];
  for (const clause of clauses) {
    const multi = planStatusAndList(clause);
    if (multi) {
      ops.push(...multi);
      continue;
    }
    const op = planSingleOp(clause, ctx);
    if (!op) return null;
    ops.push(op);
  }
  // A plan with no executable op is not a plan — "explain this code"
  // must never become a report-only no-op that claims completion.
  if (!ops.some((o) => o.kind !== "report")) return null;
  return ops.length > 0 ? ops : null;
}

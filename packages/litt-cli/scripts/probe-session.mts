import { createSession, saveSession, loadSession, sessionsDir } from "../src/lib/ask-session.ts";

const name = "probe-20261208";
console.log("DIR", sessionsDir());
const s = createSession(name, process.cwd(), "chat", "litt-coder:8k");
s.messages.push({ role: "user", content: "probe-ORCHID-99", ts: Date.now() });
s.messages.push({ role: "assistant", content: "probe-ORCHID-99", ts: Date.now() });
try {
  saveSession(s);
  console.log("SAVED");
} catch (e) {
  console.log("SAVE_ERROR", e instanceof Error ? e.stack : String(e));
}
const back = loadSession(name, process.cwd());
console.log("RELOAD", back ? back.messages.length : null);

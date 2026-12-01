// Tiny logging proxy: 127.0.0.1:11555 -> 127.0.0.1:11434
// Logs request method/path, body size, first-byte latency, and total time.
import http from "node:http";

const UP = "http://127.0.0.1:11434";
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    const t0 = Date.now();
    console.log(`[proxy] ${req.method} ${req.url} body=${body.length}B`);
    if (body.length && body.length < 20000) {
      try {
        const j = JSON.parse(body.toString("utf8"));
        console.log(`[proxy]   model=${j.model} stream=${j.stream} msgs=${(j.messages||[]).length} max_tokens=${j.max_tokens} reasoning_effort=${j.reasoning_effort} tools=${Array.isArray(j.tools)?j.tools.length:0}`);
        const content = (j.messages||[]).map(m=>m.content).join("\n");
        console.log(`[proxy]   prompt_chars=${content.length}`);
      } catch {}
    }
    try {
      const up = await fetch(UP + req.url, {
        method: req.method,
        headers: { "content-type": req.headers["content-type"] ?? "application/json" },
        body: body.length ? body : undefined,
      });
      res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/octet-stream" });
      let first = null, n = 0;
      const reader = up.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (first === null) { first = Date.now() - t0; console.log(`[proxy]   first-byte ${first}ms`); }
        n += value.length;
        res.write(value);
      }
      console.log(`[proxy]   done ${Date.now() - t0}ms bytes=${n}`);
      res.end();
    } catch (e) {
      console.log(`[proxy]   upstream error: ${e.message}`);
      res.writeHead(502); res.end(String(e));
    }
  });
});
srv.listen(11555, "127.0.0.1", () => console.log("proxy on 11555"));

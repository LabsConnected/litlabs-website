#!/data/data/com.termux/files/usr/bin/python3
"""pocket-panel — localhost-only LiTT PocketOS web dashboard.

Serves a single-page dashboard on 127.0.0.1:<port> (default 8377).
Read-mostly: GET / and GET /api/status. POST /api/mode sets the
performance mode (low-power|balanced|performance).
No auth — loopback only, never bind a public interface.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TH = "/data/data/com.termux/files/home"
PREFIX = "/data/data/com.termux/files/usr"
STATE = os.path.join(TH, "pocket")
MODE_FILE = os.path.join(TH, ".config", "pocket", "mode")
LOGD = os.path.join(STATE, "logs")
os.makedirs(LOGD, exist_ok=True)

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8377
HOST = "127.0.0.1"

_batt_cache = {"t": 0.0, "data": {}}


def sh(cmd, timeout=3):
    try:
        return subprocess.run(cmd, shell=True, capture_output=True,
                              text=True, timeout=timeout).stdout.strip()
    except Exception:
        return ""


def battery():
    now = time.time()
    if now - _batt_cache["t"] < 15 and _batt_cache["data"]:
        return _batt_cache["data"]
    out = sh(f"{PREFIX}/bin/termux-battery-status", timeout=5)
    try:
        _batt_cache["data"] = json.loads(out)
    except Exception:
        _batt_cache["data"] = {}
    _batt_cache["t"] = now
    return _batt_cache["data"]


def meminfo():
    d = {}
    try:
        for line in open("/proc/meminfo"):
            k, v = line.split(":")
            d[k.strip()] = int(v.split()[0])
    except Exception:
        pass
    return d


def procs(pattern):
    try:
        out = subprocess.run(["pgrep", "-fc", pattern],
                             capture_output=True, text=True, timeout=3)
        return int(out.stdout.strip() or 0)
    except Exception:
        return 0


def svc(name):
    if name == "sshd":
        return procs("sshd") > 0 or procs("/usr/bin/sshd") > 0
    if name == "ollama":
        return bool(sh(f"curl -fsS --max-time 2 http://127.0.0.1:11434/api/version", 4))
    if name == "localai":
        return bool(sh("curl -fsS --max-time 2 http://127.0.0.1:8080/v1/models", 4))
    if name == "panel":
        return procs("pocket-panel") > 0
    return procs(name) > 0


def net_bytes():
    """(rx, tx) totals, or None when /proc/net/dev is SELinux-restricted."""
    if not os.access("/proc/net/dev", os.R_OK):
        return None
    rx = tx = 0
    try:
        for line in open("/proc/net/dev").readlines()[2:]:
            if ":" not in line:
                continue
            name, rest = line.split(":", 1)
            if name.strip() == "lo":
                continue
            f = rest.split()
            rx += int(f[0]); tx += int(f[8])
    except Exception:
        return None
    return rx, tx


def loadavg():
    """None when /proc/loadavg is restricted (stock Android)."""
    try:
        if not os.access("/proc/loadavg", os.R_OK):
            return None
        return [float(x) for x in open("/proc/loadavg").read().split()[:3]]
    except Exception:
        return None


def disk():
    try:
        st = os.statvfs(TH)
        total = st.f_blocks * st.f_frsize
        free = st.f_bavail * st.f_frsize
        return {"total_gb": round(total / 2**30, 1),
                "free_gb": round(free / 2**30, 1),
                "used_pct": round(100 * (1 - free / total), 1)}
    except Exception:
        return {}


def cpu_times():
    """None when /proc/stat is restricted."""
    try:
        if not os.access("/proc/stat", os.R_OK):
            return None
        parts = open("/proc/stat").readline().split()[1:]
        vals = list(map(int, parts))
        busy = vals[0] + vals[1] + vals[2]
        total = sum(vals)
        return busy, total
    except Exception:
        return None


_cpu_prev = [None]
_net_prev = [None, None, 0.0]  # rx, tx, ts


def status():
    mi = meminfo()
    batt = battery()
    ct = cpu_times()
    cpu_pct = None
    if ct is not None:
        busy, total = ct
        if _cpu_prev[0] is not None and total > _cpu_prev[1]:
            cpu_pct = round(100 * (busy - _cpu_prev[0]) / (total - _cpu_prev[1]), 1)
        _cpu_prev[:] = [busy, total]
    nb = net_bytes()
    if nb is None:
        net = {"rx_kbs": None, "tx_kbs": None, "restricted": True}
    else:
        rx, tx = nb
        now = time.time()
        dt = now - _net_prev[2] or 1
        if _net_prev[0] is not None:
            net = {"rx_kbs": round((rx - _net_prev[0]) / dt / 1024, 1),
                   "tx_kbs": round((tx - _net_prev[1]) / dt / 1024, 1)}
        else:
            net = {"rx_kbs": 0.0, "tx_kbs": 0.0}
        _net_prev[:] = [rx, tx, now]
    services = {s: svc(s) for s in
                ("sshd", "memwatch", "svcwatch", "ollama", "localai", "panel")}
    services["memwatch"] = procs("litt-memwatch") > 0
    services["svcwatch"] = procs("litt-svc") > 0
    qd = len([f for f in os.listdir(os.path.join(STATE, "queue"))
              if f.endswith(".json")]) if os.path.isdir(os.path.join(STATE, "queue")) else 0
    try:
        mode = open(MODE_FILE).read().strip() or "balanced"
    except Exception:
        mode = "balanced"
    return {
        "ts": time.strftime("%H:%M:%S"),
        "mode": mode,
        "cpu_pct": cpu_pct,
        "load": loadavg(),
        "mem": {"total_mb": mi.get("MemTotal", 0) // 1024,
                "avail_mb": mi.get("MemAvailable", 0) // 1024,
                "swap_free_mb": mi.get("SwapFree", 0) // 1024},
        "battery": {k: batt.get(k) for k in
                    ("percentage", "temperature", "plugged", "status", "health")},
        "net": net,
        "disk": disk(),
        "services": services,
        "agents": sum(procs(p) for p in
                      ("ollama serve", "llama-server", "devin", "vitest")),
        "queue_depth": qd,
    }


PAGE = """<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>
<title>LiTT PocketOS</title><style>
body{font-family:monospace;background:#0d1117;color:#c9d1d9;margin:0;padding:16px}
h1{color:#58a6ff;font-size:1.1rem} .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin:12px 0}
.card{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:10px}
.k{color:#8b949e;font-size:.75rem}.v{font-size:1.2rem;color:#7ee787}
.bad{color:#f85149}.warn{color:#d29922}.ok{color:#7ee787}
table{border-collapse:collapse}td{padding:2px 10px}
button{background:#238636;color:#fff;border:0;border-radius:6px;padding:6px 12px;margin:2px;cursor:pointer}
</style>
<h1>LiTT PocketOS <span id=ts class=k></span></h1>
<div>mode: <b id=mode></b>
<button onclick="setmode('low-power')">low-power</button>
<button onclick="setmode('balanced')">balanced</button>
<button onclick="setmode('performance')">performance</button></div>
<div class=grid id=grid></div>
<h2>services</h2><table id=svc></table>
<h2>agents/jobs</h2><div id=jobs></div>
<script>
async function setmode(m){await fetch('/api/mode',{method:'POST',body:m});tick()}
async function tick(){
 const d=await (await fetch('/api/status')).json();
 document.getElementById('ts').textContent=' '+d.ts;
 document.getElementById('mode').textContent=d.mode;
 const b=d.battery||{}, m=d.mem||{}, dk=d.disk||{}, nt=d.net||{};
 const cpu=(d.cpu_pct==null?'n/a':d.cpu_pct+'%');
 const load=(d.load?d.load.map(x=>x.toFixed(1)).join(' '):'n/a');
 const lcls=(d.load&&d.load[0]>28)?'warn':'';
 const net=(nt.restricted?'restricted':nt.rx_kbs+' / '+nt.tx_kbs+' kB/s');
 const items=[
  ['CPU', cpu, d.cpu_pct>80?'bad':''],
  ['Load', load, lcls],
  ['RAM free', m.avail_mb+' MB',''],
  ['Swap free', m.swap_free_mb+' MB',''],
  ['Battery', (b.percentage??'?')+'%', (b.status==='DISCHARGING'?'warn':'ok')],
  ['Temp', (b.temperature??'?')+'°C', (b.temperature??0)>43?'bad':''],
  ['Disk free', dk.free_gb+' GB',''],
  ['Net ↓/↑', net,''],
 ];
 document.getElementById('grid').innerHTML=items.map(i=>
  `<div class=card><div class=k>${i[0]}</div><div class="v ${i[2]}">${i[1]}</div></div>`).join('');
 document.getElementById('svc').innerHTML=Object.entries(d.services).map(([k,v])=>
  `<tr><td>${k}</td><td class="${v?'ok':'bad'}">${v?'up':'down'}</td></tr>`).join('');
 document.getElementById('jobs').innerHTML=`agents: ${d.agents} · queue depth: ${d.queue_depth}`;
}
tick(); setInterval(tick,2000);
</script>"""


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _host_ok(self):
        # DNS-rebinding guard: only accept loopback Host headers.
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        return host in ("127.0.0.1", "localhost", "::1")

    def _send(self, body, ctype="application/json", code=200):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if not self._host_ok():
            self._send('{"error":"bad host"}', code=403)
        elif self.path == "/api/status":
            self._send(json.dumps(status()))
        elif self.path in ("/", "/index.html"):
            self._send(PAGE, "text/html")
        else:
            self._send('{"error":"not found"}', code=404)

    def do_POST(self):
        if not self._host_ok():
            self._send('{"error":"bad host"}', code=403)
        elif self.path == "/api/mode":
            n = int(self.headers.get("Content-Length") or 0)
            mode = self.rfile.read(n).decode().strip()
            if mode in ("low-power", "balanced", "performance"):
                with open(MODE_FILE, "w") as f:
                    f.write(mode + "\n")
                self._send('{"ok":true}')
            else:
                self._send('{"ok":false,"error":"bad mode"}', code=400)
        else:
            self._send('{"error":"not found"}', code=404)


if __name__ == "__main__":
    os.makedirs(os.path.join(TH, ".config", "pocket"), exist_ok=True)
    srv = ThreadingHTTPServer((HOST, PORT), H)
    print(f"pocket panel: http://{HOST}:{PORT}  (Ctrl-C to stop)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass

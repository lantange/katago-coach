#!/usr/bin/env python3
"""
Preflight check and automated KataGo + Cloudflare Tunnel deployment on Google Colab.

Usage:
  python3 scripts/setup-katago-colab.py --check-only
  python3 scripts/setup-katago-colab.py [--session katago-gpu] [--gpu T4] [--write-config]
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request

REMOTE_DEPLOY_SCRIPT = r'''
import os, re, subprocess, sys, time, urllib.request

os.makedirs("/content/katago", exist_ok=True)
os.chdir("/content/katago")

# 1. KataGo binary (CUDA 13.2 build)
if not os.path.exists("/content/katago/katago"):
    print("[remote] Downloading KataGo v1.19.0 (cuda13.2)...")
    url = "https://github.com/lightvector/KataGo/releases/download/v1.19.0/katago-v1.19.0-cuda13.2-cudnn9.24.0-linux-x64.zip"
    subprocess.run(["curl", "-fsSL", "-o", "katago.zip", url], check=True)
    subprocess.run(["unzip", "-o", "-q", "katago.zip"], check=True)
    subprocess.run(["chmod", "+x", "katago"], check=True)

# 2. Main model (latest b18c384nbt) & Human SL model (b18c384nbt-humanv0)
models = sorted(
    f for f in os.listdir("/content/katago")
    if f.endswith(".bin.gz") and "human" not in f
)
if not models:
    print("[remote] Fetching latest b18c384nbt model...")
    html = subprocess.check_output(
        ["curl", "-fsSL", "-A", "Mozilla/5.0", "https://katagotraining.org/networks/"]
    ).decode("utf-8", errors="ignore")
    matches = re.findall(
        r"https://media\.katagotraining\.org/uploaded/networks/models/kata1/kata1-b18c384nbt-[^\"']+\.bin\.gz",
        html,
    )
    if not matches:
        matches = re.findall(
            r"https://media\.katagotraining\.org/uploaded/networks/models/kata1/kata1-[^\"']+\.bin\.gz",
            html,
        )
    model_url = matches[0]
    model_name = model_url.split("/")[-1]
    subprocess.run(["curl", "-fsSL", "-A", "Mozilla/5.0", "-o", model_name, model_url], check=True)
else:
    model_name = models[0]
print("[remote] Using model:", model_name)

human_model_name = "b18c384nbt-humanv0.bin.gz"
if not os.path.exists(f"/content/katago/{human_model_name}"):
    print("[remote] Downloading Human SL model (b18c384nbt-humanv0)...")
    human_url = "https://github.com/lightvector/KataGo/releases/download/v1.15.0/b18c384nbt-humanv0.bin.gz"
    subprocess.run(["curl", "-fsSL", "-o", human_model_name, human_url], check=True)
print("[remote] Using human model:", human_model_name)

# 3. analysis.cfg
cfg = """reportAnalysisWinratesAs = BLACK
logAllRequests = false
logAllResponses = false
logSearchInfo = false
logToStderr = true

maxVisits = 200
numAnalysisThreads = 2
numSearchThreadsPerAnalysisThread = 16

nnMaxBatchSize = 64
nnCacheSizePowerOfTwo = 21
nnMutexPoolSizePowerOfTwo = 17
nnRandomize = true
cudaUseFP16 = true
"""
with open("/content/katago/analysis.cfg", "w") as f:
    f.write(cfg)

# 4. cloudflared
if not os.path.exists("/usr/local/bin/cloudflared"):
    print("[remote] Downloading cloudflared...")
    subprocess.run(
        [
            "curl", "-fsSL", "-o", "/usr/local/bin/cloudflared",
            "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
        ],
        check=True,
    )
    subprocess.run(["chmod", "+x", "/usr/local/bin/cloudflared"], check=True)

# 5. aiohttp
try:
    import aiohttp  # noqa: F401
except ImportError:
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "aiohttp"], check=True)

# 6. Write server.py
server_code = f"""import asyncio, json, os, sys, uuid
from aiohttp import web

KATAGO_BIN = "/content/katago/katago"
KATAGO_MODEL = "/content/katago/{model_name}"
KATAGO_HUMAN_MODEL = "/content/katago/{human_model_name}"
KATAGO_CFG = "/content/katago/analysis.cfg"

class KataGoBridge:
    def __init__(self):
        self.proc = None
        self.pending_http = {{}}
        self.ws_routes = {{}}
        self.write_lock = asyncio.Lock()
        self.reader_task = None

    async def start(self):
        if self.proc and self.proc.returncode is None:
            return
        cmd = [KATAGO_BIN, "analysis", "-model", KATAGO_MODEL, "-config", KATAGO_CFG]
        if os.path.exists(KATAGO_HUMAN_MODEL):
            cmd.extend(["-human-model", KATAGO_HUMAN_MODEL])
        self.proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=sys.stderr, limit=16 * 1024 * 1024,
        )
        self.reader_task = asyncio.create_task(self._read_loop())

    async def _read_loop(self):
        while True:
            line = await self.proc.stdout.readline()
            if not line:
                break
            text = line.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            try:
                data = json.loads(text)
                qid = data.get("id")
            except Exception:
                continue
            if qid in self.pending_http:
                fut = self.pending_http.get(qid)
                if fut and not fut.done() and not data.get("isDuringSearch", False):
                    self.pending_http.pop(qid, None)
                    fut.set_result(data)
            elif qid in self.ws_routes:
                ws = self.ws_routes.get(qid)
                if ws and not ws.closed:
                    await ws.send_str(text)
                if not data.get("isDuringSearch", False):
                    self.ws_routes.pop(qid, None)

    async def send_line(self, obj):
        await self.start()
        line = (json.dumps(obj) + "\\n").encode("utf-8")
        async with self.write_lock:
            self.proc.stdin.write(line)
            await self.proc.stdin.drain()

    async def analyze_http(self, obj, timeout=120.0):
        qid = obj.get("id") or f"http-{{uuid.uuid4().hex[:12]}}"
        obj["id"] = qid
        fut = asyncio.get_running_loop().create_future()
        self.pending_http[qid] = fut
        try:
            await self.send_line(obj)
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self.pending_http.pop(qid, None)

bridge = KataGoBridge()

async def handle_health(_request):
    await bridge.start()
    return web.json_response({{
        "status": "ok",
        "katago_pid": bridge.proc.pid,
        "model": os.path.basename(KATAGO_MODEL),
        "has_human_model": os.path.exists(KATAGO_HUMAN_MODEL),
        "human_model": os.path.basename(KATAGO_HUMAN_MODEL) if os.path.exists(KATAGO_HUMAN_MODEL) else None,
    }})

async def handle_analyze(request):
    payload = await request.json()
    return web.json_response(await bridge.analyze_http(payload))

async def handle_ws(request):
    ws = web.WebSocketResponse(max_msg_size=16 * 1024 * 1024)
    await ws.prepare(request)
    await bridge.start()
    try:
        async for msg in ws:
            if msg.type == web.WSMsgType.TEXT:
                obj = json.loads(msg.data)
                qid = obj.get("id") or f"ws-{{uuid.uuid4().hex[:12]}}"
                obj["id"] = qid
                bridge.ws_routes[qid] = ws
                await bridge.send_line(obj)
    finally:
        for k, v in list(bridge.ws_routes.items()):
            if v is ws:
                bridge.ws_routes.pop(k, None)
    return ws

async def on_startup(_app):
    await bridge.start()

app = web.Application()
app.on_startup.append(on_startup)
app.router.add_get("/health", handle_health)
app.router.add_post("/analyze", handle_analyze)
app.router.add_get("/ws", handle_ws)

if __name__ == "__main__":
    web.run_app(app, host="127.0.0.1", port=8765)
"""
with open("/content/katago/server.py", "w") as f:
    f.write(server_code)

subprocess.run(["pkill", "-f", "/content/katago/server.py"], check=False)
subprocess.run(["pkill", "-f", "cloudflared tunnel"], check=False)
time.sleep(1)

srv_log = open("/content/katago/server.log", "w")
subprocess.Popen([sys.executable, "/content/katago/server.py"], stdout=srv_log, stderr=srv_log, start_new_session=True)
for _ in range(20):
    try:
        urllib.request.urlopen("http://127.0.0.1:8765/health", timeout=2).read()
        break
    except Exception:
        time.sleep(0.5)
else:
    raise RuntimeError("server.py failed to start")

cf_log = open("/content/katago/cloudflared.log", "w")
subprocess.Popen(
    ["/usr/local/bin/cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8765"],
    stdout=cf_log, stderr=cf_log, start_new_session=True,
)

tunnel_url = None
for _ in range(50):
    time.sleep(0.5)
    txt = open("/content/katago/cloudflared.log").read()
    m = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", txt)
    if m and "Registered tunnel connection" in txt:
        tunnel_url = m.group(0)
        break

if not tunnel_url:
    raise RuntimeError("cloudflared failed to register tunnel")
print("TUNNEL_URL=" + tunnel_url)
'''


def check_environment() -> bool:
    colab_bin = shutil.which("colab")
    if not colab_bin:
        print("[FAIL] 未检测到 `colab` CLI。")
        print("请先安装：pip install google-colab-cli")
        return False
    print(f"[OK] 已安装 colab CLI: {colab_bin}")

    res = subprocess.run(
        ["colab", "sessions"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        print("[FAIL] `colab` CLI 尚未完成 Google 账号授权。")
        print("请先在终端运行 `colab sessions` 完成浏览器授权登录。")
        if res.stderr.strip():
            print("详情:", res.stderr.strip().splitlines()[-1])
        return False
    print("[OK] `colab` CLI 已完成授权。")
    return True


def wait_for_cloudflare_dns(hostname: str, max_wait_s: int = 30) -> None:
    """Poll Cloudflare DoH (1.1.1.1) before querying local DNS so systemd-resolved never negative-caches NXDOMAIN."""
    doh_url = f"https://cloudflare-dns.com/dns-query?name={hostname}&type=A"
    deadline = time.time() + max_wait_s
    while time.time() < deadline:
        try:
            req = urllib.request.Request(doh_url, headers={"Accept": "application/dns-json"})
            data = json.loads(urllib.request.urlopen(req, timeout=5).read().decode())
            if data.get("Status") == 0 and data.get("Answer"):
                time.sleep(2)
                return
        except Exception:
            pass
        time.sleep(2)


def verify_tunnel(tunnel_url: str) -> None:
    host = tunnel_url.replace("https://", "").split("/")[0]
    wait_for_cloudflare_dns(host)
    for i in range(25):
        try:
            health = urllib.request.urlopen(f"{tunnel_url}/health", timeout=10).read().decode()
            print("[OK] Tunnel /health:", health)
            break
        except Exception:
            if i == 24:
                raise
            time.sleep(2)

    payload = {
        "id": "preflight-verify",
        "moves": [["B", "Q16"], ["W", "D4"]],
        "rules": "chinese",
        "komi": 7.5,
        "boardXSize": 19,
        "boardYSize": 19,
        "maxVisits": 50,
        "includePolicy": True,
        "overrideSettings": {"humanSLProfile": "rank_20k"},
    }
    req = urllib.request.Request(
        f"{tunnel_url}/analyze",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    t0 = time.time()
    resp = json.loads(urllib.request.urlopen(req, timeout=30).read().decode())
    print(f"[OK] Tunnel /analyze 验证通过（耗时 {time.time() - t0:.2f}s，visits={resp['rootInfo']['visits']}）")


def main() -> int:
    parser = argparse.ArgumentParser(description="Check environment and deploy KataGo on Google Colab.")
    parser.add_argument("--check-only", action="store_true", help="Only check Colab CLI installation & auth")
    parser.add_argument("--session", default="katago-gpu", help="Colab session name")
    parser.add_argument("--gpu", default="T4", help="Colab GPU type (T4, L4, A100, etc.)")
    parser.add_argument("--write-config", action="store_true", help="Write colab mode & remoteUrl into config/coach.config.json")
    args = parser.parse_args()

    if not check_environment():
        return 1
    if args.check_only:
        print("[READY] 环境满足条件，可以执行部署。")
        return 0

    sessions_out = subprocess.check_output(["colab", "sessions"], stdin=subprocess.DEVNULL, text=True)
    if args.session not in sessions_out:
        print(f"[INFO] 正在申请 Colab {args.gpu} GPU 会话 '{args.session}'...")
        subprocess.run(["colab", "new", "--gpu", args.gpu, "-s", args.session], stdin=subprocess.DEVNULL, check=True)
    else:
        print(f"[INFO] 复用已有 Colab 会话 '{args.session}'。")

    print("[INFO] 正在部署 KataGo、模型及 Cloudflare Tunnel...")
    exec_res = subprocess.run(
        ["colab", "exec", "-s", args.session],
        input=REMOTE_DEPLOY_SCRIPT,
        capture_output=True,
        text=True,
        check=True,
    )
    print(exec_res.stdout)
    m = re.search(r"TUNNEL_URL=(https://[a-zA-Z0-9-]+\.trycloudflare\.com)", exec_res.stdout)
    if not m:
        print("[FAIL] 未能解析到 Cloudflare Tunnel URL。", file=sys.stderr)
        return 1
    tunnel_url = m.group(1)

    verify_tunnel(tunnel_url)

    if args.write_config:
        cfg_path = os.path.join(os.getcwd(), "config", "coach.config.json")
        if os.path.exists(cfg_path):
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
        else:
            example_path = os.path.join(os.getcwd(), "config", "coach.config.example.json")
            with open(example_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
        cfg.setdefault("katago", {})
        cfg["katago"]["mode"] = "colab"
        cfg["katago"]["remoteUrl"] = tunnel_url
        with open(cfg_path, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2, ensure_ascii=False)
            f.write("\n")
        print(f"[OK] 已更新 {cfg_path}（mode=colab, remoteUrl={tunnel_url}）")

    print(f"\n[READY] Google Colab KataGo 后端已部署并调通，可以使用了！")
    print(f"  Tunnel URL: {tunnel_url}")
    print(f"  WebSocket:  {tunnel_url.replace('https://', 'wss://')}/ws")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Local-only API for the ICT dashboard.

两个职责：
  1) POST /api/refresh      —— 让 systemd 立刻抓一次判题机数据（1 分钟定时任务之外的加急）
  2) GET  /api/dist?pid=..  —— 某题的「分数分布 / 时间分布」（全量队伍，按需拉取 + 10 分钟缓存）

为什么分布单独按需拉：每题全量要 9 页（864 队 × 583KB ≈ 5MB），
十题塞进每分钟的抓取会把判题机拖垮；只有真的点开某题详情时才拉，且缓存 10 分钟。
"""

import json
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = "127.0.0.1"
PORT = 8090
SERVICE = "ict-dashboard-fetch.service"
ROOT = Path("/opt/ict-dashboard")
DATA = ROOT / "data.json"
DIST_DIR = ROOT / "dist"
COOLDOWN = 20.0
DIST_TTL = 600.0          # 分布缓存 10 分钟
PAGE_SIZE = 100           # 接口上限就是 100，传更大也只返回 100
BASE = "https://cannjudge.cn"
UA = "Mozilla/5.0 (ICT dashboard dist)"
DIST_TIMEOUT = 25         # 单页超时；9 页最多 ~200s，前端给 30s 但通常 12s 内回来

_last_trigger = 0.0
_dist_lock = threading.Lock()
_dist_cache = {}          # pid -> (ts, payload)


def _json(handler, status, obj):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(body)


def _get(path):
    req = urllib.request.Request(BASE + path, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=DIST_TIMEOUT) as resp:
        return json.loads(resp.read().decode())


def _status():
    out = {"ok": True, "service": SERVICE}
    if DATA.exists():
        st = DATA.stat()
        out["data_mtime"] = int(st.st_mtime)
        out["data_size"] = st.st_size
        try:
            meta = json.loads(DATA.read_text(encoding="utf-8")).get("meta", {})
            out["generated_at"] = meta.get("generated_at")
        except Exception as exc:
            out["data_error"] = str(exc)
    else:
        out["data_missing"] = True
    try:
        proc = subprocess.run(
            ["systemctl", "is-active", SERVICE],
            capture_output=True,
            text=True,
            timeout=5,
        )
        out["active"] = proc.stdout.strip()
    except Exception as exc:
        out["active_error"] = str(exc)
    return out


def _fetch_all_rows(pid):
    """把某题所有队伍的排名行取全（接口每页上限 100，按 total 翻页）。"""
    rows = []
    total = None
    page = 1
    while True:
        data = _get(f"/api/problems/{pid}/ranking?page={page}&size={PAGE_SIZE}")
        if total is None:
            total = int(data.get("total") or 0)
        chunk = data.get("rows") or []
        rows.extend(chunk)
        if not chunk or len(rows) >= total or page > 50:
            break
        page += 1
    return rows, (total or len(rows))


def build_dist(pid):
    """某题全量队伍的分数 / 用时分布。

    时间口径：每个提交只有 5 个测试点带时间（其余 Hidden），这 5 个用时之和
    正是官方计分公式的分母，所以「总用时」用可见测试点求和，和分数同源。
    返回排序后的原始数组，分箱和百分位交给前端算（服务端保持无状态、好缓存）。
    """
    rows, total = _fetch_all_rows(pid)
    scores, times = [], []
    no_time = 0
    best_sum = None
    for r in rows:
        res = r.get("result") or []
        ts = [float(t["time"]) for t in res if t.get("time") is not None]
        sc = r.get("score")
        if sc is not None:
            scores.append(round(float(sc), 2))
        # 没跑出可见测试点、或用时全为 0 的提交不进时间分布（它们没有可比的时间）
        if ts and sum(ts) > 0:
            times.append(round(sum(ts), 3))
        else:
            no_time += 1
    # tbest 是每个测试点的参考用时（baseline），拿它当「满分线」的参考
    try:
        meta = _get(f"/api/problems/{pid}/ranking?page=1&size={PAGE_SIZE}")
        tb = [float(t["tbest"]) for t in (meta.get("testcases") or []) if t.get("tbest")]
        if tb:
            best_sum = round(sum(tb), 3)
    except Exception:
        best_sum = None
    scores.sort()
    times.sort()
    return {
        "ok": True,
        "pid": pid,
        "total": total,
        "count_score": len(scores),
        "count_time": len(times),
        "count_no_time": no_time,
        "scores": scores,
        "times": times,
        "tbest_sum": best_sum,
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "ttl": int(DIST_TTL),
    }


def get_dist(pid):
    """带 10 分钟缓存 + 磁盘兜底（重启后不用重拉）。"""
    now = time.time()
    cached = _dist_cache.get(pid)
    if cached and now - cached[0] < DIST_TTL:
        return cached[1], "memory"
    DIST_DIR.mkdir(exist_ok=True)
    path = DIST_DIR / f"{pid}.json"
    if path.exists() and now - path.stat().st_mtime < DIST_TTL:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            _dist_cache[pid] = (path.stat().st_mtime, payload)
            return payload, "disk"
        except Exception:
            pass
    with _dist_lock:
        cached = _dist_cache.get(pid)
        if cached and time.time() - cached[0] < DIST_TTL:
            return cached[1], "memory"
        payload = build_dist(pid)
        _dist_cache[pid] = (time.time(), payload)
        try:
            path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
        return payload, "fresh"


class Handler(BaseHTTPRequestHandler):
    server_version = "ict-dashboard-api/1.1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path == "/api/health":
            _json(self, 200, {"ok": True})
        elif path == "/api/status":
            _json(self, 200, _status())
        elif path == "/api/dist":
            pid = ""
            for pair in query.split("&"):
                k, _, v = pair.partition("=")
                if k == "pid":
                    pid = v
            if not pid or len(pid) > 40 or not all(c.isalnum() for c in pid):
                _json(self, 400, {"ok": False, "error": "缺少或非法的 pid"})
                return
            try:
                payload, src = get_dist(pid)
                payload["source"] = src
                _json(self, 200, payload)
            except Exception as exc:
                _json(self, 502, {"ok": False, "error": "拉取分布失败: %s" % exc})
        else:
            _json(self, 404, {"ok": False, "error": "not found"})

    def do_POST(self):
        global _last_trigger
        if self.path != "/api/refresh":
            _json(self, 404, {"ok": False, "error": "not found"})
            return

        now = time.time()
        if now - _last_trigger < COOLDOWN:
            _json(self, 429, {"ok": False, "error": "请求太快，请稍后再试"})
            return
        _last_trigger = now

        try:
            subprocess.run(
                ["systemctl", "start", "--no-block", SERVICE],
                check=True,
                timeout=10,
            )
        except Exception as exc:
            _json(self, 500, {"ok": False, "error": "触发失败: %s" % exc})
            return

        _json(self, 202, {"ok": True, "service": SERVICE})


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print("listening on %s:%d" % (HOST, PORT), flush=True)
    server.serve_forever()

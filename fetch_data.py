#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""拉取 CANNJudge 接口上本队 10 道题的提交数据，生成 site/data.json + site/ai.md。

两份产物各有分工：
  data.json —— 页面（人看）与程序（机器解析）共用的全量数据
  ai.md     —— 给智能体直接读的低 token 摘要：口径公式 + 争先优先级 + 逐题/前十矩阵

公开接口（不需要登录）：
  GET /api/problems/contest/<contestId>               -> 题目列表
  GET /api/problems/<problemId>/ranking?size=100       -> 该题前 100 名（分数/名次/测试点）
                                                          一次供给：与第一名差距、对手快照、
                                                          赛事前十逐题得分、本队行

折线图历史数据（history 字段）分两路：
  1) mine   —— 本队账号的完整提交历史：GET /api/submissions/user/<uid>（需登录）
               + GET /api/submissions/<sid> 详情（只补新增 sid）。
               登录方式（优先级依次）：环境变量 CANNJUDGE_COOKIE /
               同目录 .cannjudge_cookie 文件 / CANNJUDGE_ACCOUNT+CANNJUDGE_PASSWORD 自动登录
               （验证码是内联 SVG，<text> 明文，直接解析）。拿不到登录态时保留旧数据。
  2) rivals —— 公开 ranking 前 N 名每次刷新的快照点（每人每次最新提交一个点），
               按 submission_id 去重增量累积，随时间自动形成对手曲线。

用法:
  python fetch_data.py            # 写入同目录 data.json
  python fetch_data.py --check    # 只打印，不写文件
  python fetch_data.py --no-history   # 跳过历史部分（老行为）
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE = "https://cannjudge.cn"
TEAM = "哦不对一一哦对的对的"

# Windows GBK 控制台打不出 emoji（✅/⏳），统一切 UTF-8（CI/Linux 上无副作用）
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

# 决赛分两批下发赛题：第一批已开放，第二批 2027/01/05 起。拿到第二批的 contest_id 后填进来即可，
# 其余代码不用改；页面上会自动多出一组卡片。
BATCHES = [
    {
        "key": "b1",
        "label": "第一批",
        "period": "2026/11/02 – 2026/12/28",
        "start": "2026-11-02",
        "end": "2026-12-28 23:59:00",
        "min_problems": 10,
        "contest_id": "6a9e2d04bf41025d60f21804",
    },
    {
        "key": "b2",
        "label": "第二批",
        "period": "2027/01/05 – 2027/03/04",
        "start": "2027-01-05",
        "end": "2027-03-04 23:59:00",
        "min_problems": 10,
        "contest_id": None,  # TODO: 开放后填入
    },
]

# 名称以题目列表接口为准，这里只保留展示顺序与难度兜底值
FALLBACK_DIFFICULTY = {
    "ConcatD": 3,
    "ConfusionTransposeD": 3,
    "CTCLossV2": 2,
    "LayerNormV3": 2,
    "MultilabelMarginLoss": 2,
    "PadV3Grad": 3,
    "PReluGradUpdate": 1,
    "QuantUpdateScatter": 2,
    "StridedSliceGrad": 3,
    "SyncBatchNormGatherStats": 2,
}

CST = timezone(timedelta(hours=8))
UA = {"User-Agent": "Mozilla/5.0 (ICT_CAMP dashboard data fetcher)"}

# 每题抓前 N 名（接口单页上限就是 100），用于「与第一名差距」和赛事前十的逐题得分
RANK_DEPTH = 100
# 单题第一名加分：难 ×3 → +30，中 ×2 → +20，易 ×1 → +10
FIRST_BONUS = {3: 30, 2: 20, 1: 10}
# 赛事排名榜单取前几名的逐题明细
TOP_DETAIL = 10


def get(path, retries=3, timeout=30):
    url = BASE + path
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            last = e
            time.sleep(1.5 * (i + 1))
    raise SystemExit(f"请求失败: {url}\n{last}")


def iso_local(dt_str):
    """2026-11-11T07:56:45.018Z -> 2026-11-11 15:56:45 (UTC+8)"""
    if not dt_str:
        return None
    s = dt_str.replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return dt_str
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(CST).strftime("%Y-%m-%d %H:%M:%S")


def us_of(v):
    """排行榜行里的 time / tbest 单位是 ms → μs（None 原样返回）。"""
    if v is None:
        return None
    try:
        return round(float(v) * 1000, 1)
    except (TypeError, ValueError):
        return None


def team_of(row):
    return ((row or {}).get("team") or {}).get("team_name") or ""


def fetch_problem_ranking(problem):
    """公开 ranking 第 1 页（前 RANK_DEPTH 名）。

    一次请求同时供给四件事，避免每个用途各抓一遍：
      1) 本题第一名   → 卡片上「我们与第一名差多少」；
      2) 前 30 行     → 提交趋势里的对手快照；
      3) 赛事前十各队 → 逐题得分（按队名在这张表里查）；
      4) 本队行       → 单题分数/名次（掉出前 100 时回退到按队名检索）。
    """
    pid = problem["_id"]
    d = get(f"/api/problems/{pid}/ranking?page=1&size={RANK_DEPTH}")
    rows = (d.get("rows") if isinstance(d, dict) else None) or []
    best = {}
    for tc in (d.get("testcases") if isinstance(d, dict) else None) or []:
        best[tc.get("id") or tc.get("_id")] = tc.get("tbest")
    return rows, best


def bonus_of(difficulty):
    """单题第一名加分（难 30 / 中 20 / 易 10）。"""
    return FIRST_BONUS.get(difficulty, FIRST_BONUS[1])


def vs_top1_of(rows, mine_score, difficulty):
    """本队与「本题第一名」的差距（卡片与攻坚榜共用同一份口径）。

    官方规则（scoring_rule = difficulty_weighted，官方计分规则表第 2/3 项）：
      赛题最终得分 = 基础分 × 难度系数 + 赛题第一名奖励（难 +30 / 中 +20 / 易 +10，非第1名无）
    由此得到一条链，每一步都能在页面上对账：
      gap           = 本队分 − 第一名分        （负数=落后，单题原始分）
      gap_weighted  = gap × 得分倍率           （现在差多少，换算成总榜分口径）
      recover       = 追回分 = |gap_weighted| + 第一名加分
                    （把这题做到第 1 能补回多少；是上界，需真拿到第 1）
    """
    top = rows[0] if rows else None
    if not top:
        return None
    mult = difficulty or 1
    top_name = team_of(top)
    top_score = round(float(top.get("score") or 0), 2)
    mine = round(float(mine_score or 0), 2)
    gap = round(mine - top_score, 2)
    bonus = bonus_of(mult)
    my_rank = None
    for r in rows:
        if team_of(r) == TEAM:
            my_rank = r.get("rank")
            break
    behind = gap < 0
    recover = round(abs(gap) * mult + (bonus if behind else 0), 2)
    return {
        "name": top_name,
        "score": top_score,
        "mine": mine,
        "gap": gap,
        "gap_weighted": round(gap * mult, 2),
        "mult": mult,
        "bonus": bonus,
        "recover": recover,
        "top_rank_score": top_score,
        "my_rank": my_rank,
        "teams_between": max(0, (my_rank or 1) - 1),
    }


def fetch_problem(problem, batch_key, rows, best, me_name=None):
    pid = problem["_id"]
    slug = problem.get("canonical_name") or problem.get("name")
    me_name = me_name or TEAM

    row = next((r for r in rows if team_of(r) == me_name), None)
    if row is None:
        # 掉出前 100：按队名检索本队那一行（判题机支持 q 过滤）
        q = urllib.parse.quote(me_name)
        d = get(f"/api/problems/{pid}/ranking?page=1&size=50&q={q}")
        for r in d.get("rows") or []:
            if team_of(r) == me_name:
                row = r
                break
        for tc in d.get("testcases") or []:
            best[tc.get("id") or tc.get("_id")] = tc.get("tbest")

    item = {
        "id": problem.get("ID"),
        "pid": pid,
        "batch": batch_key,
        "title": problem.get("title"),
        "slug": slug,
        "difficulty": problem.get("difficulty") or FALLBACK_DIFFICULTY.get(problem.get("title"), 1),
        "cann_version": problem.get("cann_version"),
        "start_time": iso_local(problem.get("start_time")),
        "end_time": iso_local(problem.get("end_time")),
        "testcase_total": len(best) or 50,
        "team_total_teams": len(rows),
        "url": f"{BASE}/public/ictcompetition/{slug}",
        "ranking_url": f"{BASE}/public/ictcompetition/{slug}/ranking",
    }

    if not row:
        item.update(
            {
                "submitted": False,
                "rank": None,
                "submitter": None,
                "status": "未提交",
                "score": 0.0,
                "submit_time": None,
                "testcases": [],
            }
        )
        item["vs_top1"] = vs_top1_of(rows, 0.0, item["difficulty"])
        return item

    results = row.get("result") or []
    tcs = []
    for idx, res in enumerate(results, start=1):
        tcs.append(
            {
                "i": idx,
                "status": res.get("testcase_status"),
                # 排行榜行里的 time/tbest 单位是 ms，统一换成 μs（历史点也按 μs 存）
                "time": us_of(res.get("time")),
                "precision": res.get("precision_ratio"),
                "best": us_of(best.get(res.get("testcase_id"))),
            }
        )

    item.update(
        {
            "submitted": True,
            "rank": row.get("rank"),
            "submitter": (row.get("submitter") or {}).get("nickname"),
            "status": row.get("status"),
            "score": row.get("score") or 0.0,
            "submit_time": iso_local(row.get("create_time")),
            "submission_id": row.get("submission_id"),
            "testcases": tcs,
        }
    )
    item["vs_top1"] = vs_top1_of(rows, item["score"], item["difficulty"])
    return item


# ------------------------------------------------------- 历史数据（折线图）

HISTORY_UID = "6add72601dac5d235b3dd74e"   # tomatorigid：全队提交都挂这个账号
RIVAL_TOP = 30      # 公开 ranking 取前 N 名做增量快照
RIVAL_CAP = 240     # 每题保留的对手快照点数
MINE_CAP = 150      # 每题保留的本队登录账号历史点数
TEAM_CAP = 240      # 每题保留的"队友快照"点数（排行榜行，含其他队友账号）


def api_full(path, method="GET", payload=None, cookie=None, timeout=30):
    """带 Cookie / POST 的通用请求，返回 (status, body, resp_headers)。"""
    url = BASE + urllib.parse.quote(path, safe="/?&=:%,")
    headers = dict(UA)
    headers["Accept"] = "application/json, text/plain, */*"
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = cookie
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "replace")
            try:
                body = json.loads(raw)
            except json.JSONDecodeError:
                body = raw
            return r.status, body, r.headers
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = raw
        return e.code, body, e.headers
    except (urllib.error.URLError, TimeoutError) as e:
        return 0, {"error": str(e)}, {}


def login_for_history():
    """邮箱+密码登录换 Cookie（自包含；验证码 SVG 内 <text> 是明文）。凭据走环境变量。"""
    import re
    account = os.environ.get("CANNJUDGE_ACCOUNT")
    password = os.environ.get("CANNJUDGE_PASSWORD")
    if not account or not password:
        return None
    for _ in range(4):
        st, cap, _h = api_full("/api/users/captcha")
        if st != 200 or not isinstance(cap, dict):
            return None
        cap = cap.get("data") or cap
        svg, cid = cap.get("image") or "", cap.get("captchaId") or ""
        code = "".join(re.findall(r"<text[^>]*>([^<]+)</text>", svg))
        if len(code) < 4 or not cid:
            return None
        st, body, hdrs = api_full("/api/users/login", "POST", {
            "loginType": "email" if "@" in account else "phone",
            "account": account, "password": password,
            "captchaId": cid, "captchaCode": code})
        if st == 200 and isinstance(body, dict) and body.get("code") == 0:
            pairs = [c.split(";", 1)[0].strip()
                     for c in (hdrs.get_all("Set-Cookie") if hasattr(hdrs, "get_all") else []) or []]
            if pairs:
                print(f"[history] 自动登录成功（{account}）")
                return "; ".join(pairs)
    print("[history] 自动登录失败（凭据或验证码问题），本轮跳过 mine")
    return None


def get_history_cookie():
    ck = (os.environ.get("CANNJUDGE_COOKIE") or "").strip()
    if ck:
        return ck
    local = Path(__file__).resolve().parent / ".cannjudge_cookie"
    if local.exists():
        return local.read_text(encoding="utf-8").strip()
    return login_for_history()


def avg_from_result(result_list):
    """返回 (平均用时us[可见点], 分数和, 可见Pass数)。time 单位 ms → 转 us。"""
    ts = [x.get("time") for x in result_list or [] if isinstance(x, dict) and x.get("time")]
    ss = [x.get("score") for x in result_list or [] if isinstance(x, dict) and isinstance(x.get("score"), (int, float))]
    npass = sum(1 for x in result_list or [] if isinstance(x, dict) and x.get("testcase_status") == "Pass")
    return (round(sum(ts) / len(ts) * 1000, 1) if ts else None,
            round(sum(ss), 3) if ss else None, npass)


def fetch_mine(cookie, seen_sids):
    """本队账号完整提交历史 → {problem_id: [点]}。只对没见过的 sid 拉详情（详情带逐点用时）。"""
    rows, skip = [], 0
    while True:
        st, data, _h = api_full(f"/api/submissions/user/{HISTORY_UID}?skip={skip}&limit=50", cookie=cookie)
        if st != 200:
            print(f"[history] mine 列表 HTTP {st}，本轮跳过")
            return {}
        lst = data if isinstance(data, list) else ((data.get("data") or {}).get("list") if isinstance(data, dict) else None) or []
        if not lst:
            break
        rows += lst
        if len(lst) < 50:
            break
        skip += 50
    out, fetched = {}, 0
    for r in rows:
        pid, sid = r.get("problem_id"), r.get("_id")
        if not pid or not sid:
            continue
        a = s = None
        n = None
        if sid not in seen_sids:
            st, d, _h = api_full(f"/api/submissions/{sid}", cookie=cookie)
            if st == 200 and isinstance(d, dict):
                res = d.get("result") or []
                a, s, n = avg_from_result(res)
                fetched += 1
                time.sleep(0.25)
        out.setdefault(pid, []).append({
            "k": sid, "t": iso_local(r.get("create_time")),
            "u": (r.get("user") or {}).get("nickname") or "tomatorigid",
            "st": r.get("status"), "a": a, "s": s, "n": n})
    if fetched:
        print(f"[history] mine：{len(rows)} 条记录，新拉详情 {fetched} 条")
    return out


def rivals_from_rows(rows):
    """排行榜前 RIVAL_TOP 名（复用已抓到的 top-100 行）→ 每人一个快照点（main 里按 k 去重增量合并）。"""
    pts = []
    for r in rows[:RIVAL_TOP]:
        if not isinstance(r, dict):
            continue
        u = r.get("user") or {}
        a, _s, n = avg_from_result(r.get("result") or [])
        t = r.get("create_time") or (r.get("submission") or {}).get("create_time")
        pts.append({"k": f"{u.get('_id', '?')}|{r.get('submission_id') or t}",
                    "t": iso_local(t), "u": u.get("nickname") or "?",
                    "st": r.get("status"), "a": a, "s": r.get("score"), "n": n})
    return pts


def team_snapshot(item):
    """本队当前排行榜行 → 一个快照点（用于队友账号/匿名 CI 也能累积本队历史）。"""
    if not item.get("submitted") or not item.get("submission_id"):
        return None
    ts = [t.get("time") for t in item.get("testcases") or [] if t.get("time")]
    npass = sum(1 for t in item.get("testcases") or [] if t.get("status") == "Pass")
    return {
        "k": item["submission_id"],
        "t": item.get("submit_time"),
        "u": item.get("submitter") or "?",
        "st": item.get("status"),
        "a": round(sum(ts) / len(ts), 1) if ts else None,
        "s": item.get("score"),
        "n": npass,
    }


def fetch_board(contest_id):
    """队伍总榜（赛事排名）：GET /api/submissions/contest/<cid>/stats

    这个接口匿名可用，一次返回**全部有提交的队伍**（实测 859 支），每行形如
        {"team": {"team_name": ...}, "score": 1113.22, "passCount": 10,
         "attemptCount": 10, "submissionCount": 431}
    官方页面「赛事排名」就是按 score 降序展示它。为了压体积，这里压缩成
        [名次, 队名, 总分, 通过题数, 尝试题数, 提交次数]
    名次并列时用「通过题数多 → 提交次数少 → 队名字典序」兜底，保证每次抓取顺序稳定
    （否则每次 key 抖动，页面上的名次会莫名其妙跳）。
    """
    try:
        rows = get(f"/api/submissions/contest/{contest_id}/stats", timeout=90)
    except SystemExit as e:
        print(f"⚠ 队伍总榜抓取失败，沿用旧数据：{e}")
        return None
    if not isinstance(rows, list):
        return None

    rows = [r for r in rows if isinstance(r, dict) and (r.get("team") or {}).get("team_name")]
    rows.sort(
        key=lambda r: (
            -float(r.get("score") or 0),
            -int(r.get("passCount") or 0),
            int(r.get("submissionCount") or 0),
            r["team"]["team_name"],
        )
    )
    teams = [
        [
            i,
            r["team"]["team_name"],
            round(float(r.get("score") or 0), 2),
            int(r.get("passCount") or 0),
            int(r.get("attemptCount") or 0),
            int(r.get("submissionCount") or 0),
        ]
        for i, r in enumerate(rows, 1)
    ]
    me = next((t for t in teams if t[1] == TEAM), None)
    top = teams[:10]
    print(
        f"🏅 队伍总榜 {len(teams)} 支 · 本队 "
        + (f"第 {me[0]} 名（总分 {me[2]:.2f}，通过 {me[3]} 题）" if me else "未上榜")
    )
    return {
        "contest_id": contest_id,
        "fetched_at": datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S"),
        "total": len(teams),
        "me": (
            {"rank": me[0], "name": me[1], "score": me[2], "pass": me[3], "attempts": me[4], "submissions": me[5]}
            if me
            else None
        ),
        "top": top,
        # 完整榜单（压缩成数组）→ 页面可以在本地按队名搜索任意队伍，不需要请求后端
        "teams": teams,
        "note": "来自 /api/submissions/contest/<contest_id>/stats，按总分降序；"
                "并列时以通过题数多、提交次数少兜底。",
    }


def build_top_detail(top_rows, ranks_by_pid, items):
    """赛事前十各队的**逐题得分**，以及与我们的差距。

    为什么能算准：单题 ranking 接口对每支队都返回该题分数，
    总榜分 = Σ(单题分 × 倍率) + 第一名加分。这里把两部分都算出来并给出核对值
    （calc + bonus 与榜单总分一致，页面会显示这个对账结果）。
    """
    me_weighted = round(sum(i["score"] * i["difficulty"] for i in items), 2)
    out = []
    for t in top_rows or []:
        rank, name, total, passed = t[0], t[1], t[2], t[3]
        probs = []
        calc = 0.0
        bonus = 0.0
        seen = 0
        for it in items:
            rows = ranks_by_pid.get(it["pid"]) or []
            row = next((r for r in rows if team_of(r) == name), None)
            mine = round(float(it.get("score") or 0), 2)
            mult = it["difficulty"] or 1
            if row is None:
                probs.append({
                    "id": it["id"], "title": it["title"], "slug": it["slug"],
                    "difficulty": mult, "score": None, "rank": None,
                    "mine": mine, "mine_rank": it.get("rank"),
                    "gap": None, "gap_weighted": None, "recover": None,
                })
                continue
            s = round(float(row.get("score") or 0), 2)
            gap = round(s - mine, 2)          # 他们 − 我们（正数=我们落后）
            calc += s * mult
            seen += 1
            if row.get("rank") == 1:
                bonus += bonus_of(mult)
            probs.append({
                "id": it["id"], "title": it["title"], "slug": it["slug"],
                "difficulty": mult, "score": s, "rank": row.get("rank"),
                "mine": mine, "mine_rank": it.get("rank"),
                "gap": gap, "gap_weighted": round(gap * mult, 2),
                # 单题反超他们需要涨的加权分（追平到他们的分数即可）
                "recover": round(max(0.0, -gap) * mult, 2),
            })
        calc = round(calc, 2)
        bonus = round(bonus, 2)
        out.append({
            "rank": rank,
            "name": name,
            "score": total,
            "pass": passed,
            "problems": probs,
            "calc": calc,
            "bonus": bonus,
            "check": round(calc + bonus, 2),     # 应等于榜单总分
            "problems_seen": seen,
            "vs_me": round(float(total or 0) - me_weighted, 2),
        })
    return out


def build_attack(items):
    """攻坚性价比排行榜：把「与本题第一名的差距」换算成总榜分，再按追回分排序。

    排序键 = recover（|分差| × 得分倍率 + 第一名加分），即「咬牙追平第一名后总分能回多少」；
    并列时看原始分差。性价比 = recover / 需要超越的队伍数（同分段里人少的更好啃）。
    """
    out = []
    for it in items:
        v = it.get("vs_top1")
        if not v:
            continue
        between = v.get("teams_between") or 0
        recover = v.get("recover") or 0.0
        out.append({
            "id": it["id"],
            "pid": it["pid"],
            "title": it["title"],
            "slug": it["slug"],
            "difficulty": it["difficulty"],
            "mine": v.get("mine"),
            "mine_rank": v.get("my_rank"),
            "top1_name": v.get("name"),
            "top1": v.get("score"),
            "gap": v.get("gap"),
            "gap_weighted": v.get("gap_weighted"),
            "bonus": v.get("bonus"),
            "recover": recover,
            "teams_between": between,
            "eff": round(recover / between, 3) if between > 0 else round(recover, 3),
        })
    out.sort(key=lambda x: (-(x["recover"] or 0), (x["gap"] or 0), x["id"] or 0))
    return out


def merge_history(old_hist, mine_by_pid, rival_by_pid, refresh_mine, team_by_pid=None):
    """与旧 data.json 里的 history 合并（按 k 去重，点数封顶），返回 {problem_id: history}。
    没出现在本轮新数据里的旧点也原样保留（CI 匿名跑时 mine 不刷新但不会丢）。"""
    merged = {}
    pids = set(old_hist) | set(mine_by_pid or {}) | set(rival_by_pid or {}) | set(team_by_pid or {})
    for pid in pids:
        rivals = list((old_hist.get(pid) or {}).get("rivals") or [])
        keep = {p.get("k") for p in rivals}
        for p in (rival_by_pid or {}).get(pid, []):
            if p.get("k") not in keep:
                rivals.append(p)
                keep.add(p.get("k"))
        rivals.sort(key=lambda p: p.get("t") or "")

        team = list((old_hist.get(pid) or {}).get("team") or [])
        keept = {p.get("k") for p in team}
        for p in (team_by_pid or {}).get(pid, []):
            if p and p.get("k") not in keept:
                team.append(p)
                keept.add(p.get("k"))
        team.sort(key=lambda p: p.get("t") or "")

        mine = list((old_hist.get(pid) or {}).get("mine") or [])
        if refresh_mine:
            keepm = {p.get("k") for p in mine}
            for p in (mine_by_pid or {}).get(pid, []):
                if p.get("k") not in keepm:
                    mine.append(p)
                    keepm.add(p.get("k"))
            mine.sort(key=lambda p: p.get("t") or "")

        merged[pid] = {"rivals": rivals[-RIVAL_CAP:], "team": team[-TEAM_CAP:], "mine": mine[-MINE_CAP:]}
    return merged


def write_data_json(data, path):
    """写 data.json：整体 indent=1（便于 git diff），但 board.teams 每队压成一行。

    859 支队伍如果按 indent=1 展开是 6~8 行/队，文件会白白胖一倍；压成一行后
    每队约 50 字节，既省体积又保持「一行一队」的 diff 友好性。
    """
    board = data.get("board") or {}
    teams = board.get("teams")
    if not teams:
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
            f.write("\n")
        return

    slim = dict(data)
    slim["board"] = {k: v for k, v in board.items() if k != "teams"}
    slim["board"]["teams"] = "@@TEAMS@@"
    text = json.dumps(slim, ensure_ascii=False, indent=1)
    rows = ",\n".join(
        "    " + json.dumps(t, ensure_ascii=False, separators=(",", ":")) for t in teams
    )
    text = text.replace('"@@TEAMS@@"', "[\n" + rows + "\n   ]")
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text + "\n")


def avg_ratio(item):
    """可见测试点的 Σ用时 / Σ最佳用时（越小越快）。卡片与 ai.md 用同一口径。"""
    ts = [t for t in (item.get("testcases") or []) if t.get("time") and t.get("best")]
    if not ts:
        return None
    ours = sum(t["time"] for t in ts)
    best = sum(t["best"] for t in ts)
    return round(ours / best, 3) if best else None


def write_ai_md(data, path):
    """生成 ai.md：给智能体直接读的纯文本摘要（人看页面，机器读这里）。

    目标是一目了然、低 token、可对账：口径公式 → 本队状态 → 攻坚优先级 →
    每题明细 → 前十逐题矩阵 → 怎么用。原始字段留在 data.json，不在这里重复。
    """
    meta = data.get("meta") or {}
    summary = data.get("summary") or {}
    board = data.get("board") or {}
    me = board.get("me") or {}
    top = board.get("top") or []
    attack = data.get("attack") or []
    problems = data.get("problems") or []
    details = board.get("top_detail") or []
    gm = data.get("gap_model") or {}
    f = lambda v, d=2: ("—" if v is None else f"{float(v):.{d}f}")
    sgn = lambda v, d=2: ("—" if v is None else (f"+{float(v):.{d}f}" if float(v) > 0 else f"{float(v):.{d}f}"))

    L = []
    A = L.append
    A("# ICT 算子赛 · 队伍看板（机器版 / 给智能体）")
    A("")
    A("> 给人看的页面：https://www.fuling.dns.army/ict-dashboard/")
    A("> 本文件由 fetch_data.py 每次抓取自动覆盖；机器请直接读本文件或 data.json，不要解析 HTML。")
    A("> 原始全量数据：https://www.fuling.dns.army/ict-dashboard/data.json")
    A("")
    A(f"generated_at: {meta.get('generated_at')}  (Asia/Shanghai, UTC+8)")
    A(f"team: {meta.get('team')}")
    A(f"contest: {meta.get('contest')}")
    for b in meta.get("batches") or []:
        cnt = f"，{b['problem_count']} 题" if b.get("problem_count") else "（未开放）"
        A(f"batch[{b.get('key')}]: {b.get('label')} {b.get('period')}{cnt}")
    A("")
    A("## 1. 口径（先读这段，否则后面的数会读错）")
    A("")
    for line in gm.get("formula") or []:
        A(f"- {line}")
    A(f"- 校验：Σ(单题分 × 倍率) = {f(gm.get('weighted_sum'))} = 本队总榜分（本文所有加权口径均按此）")
    A(f"- 得分倍率：难 ×{gm.get('multiplier', {}).get('3', 3)} / 中 ×{gm.get('multiplier', {}).get('2', 2)} / 易 ×{gm.get('multiplier', {}).get('1', 1)}")
    fb = gm.get("first_bonus") or {}
    A(f"- 第一名加分：难 +{fb.get('3', 30)} / 中 +{fb.get('2', 20)} / 易 +{fb.get('1', 10)}（只有该题第 1 名拿得到）")
    A("")
    A("## 2. 本队状态")
    A("")
    top1 = top[0] if top else None
    A("| 项 | 值 |")
    A("|---|---|")
    A(f"| 赛事名次 | #{me.get('rank', '—')} / {board.get('total', '—')} 支 |")
    A(f"| 总榜分（加权） | {f(summary.get('weighted_sum'))} |")
    A(f"| 单题分合计 | {f(summary.get('score_sum'))} |")
    A(f"| 通过 | {summary.get('passed', 0)}/{summary.get('total_problems', len(problems))} 题 |")
    if top1 and me.get("score") is not None:
        A(f"| 与第 1 队差距 | {sgn(float(me['score']) - float(top1[2]))}（第 1：{top1[1]} {f(top1[2])}） |")
    A("")
    A("## 3. 攻坚优先级（按追回分降序 = 先做哪道题）")
    A("")
    A("追回分 = |加权差距| + ①加分：把这题做到第①能补回多少总榜分（上界，需真拿到第 1 名）。")
    A("")
    A("| # | 题目 | 倍率 | 我队 | 第①名(队) | 第①分 | 单题差距 | 加权差距 | 追回分 | 我方名次 | 需超越 | 性价比 |")
    A("|---|---|---|---|---|---|---|---|---|---|---|---|")
    for i, a in enumerate(attack, 1):
        A("| {} | {} | ×{} | {} | {} | {} | {} | {} | {} | {} | {} | {} |".format(
            i, a.get("title"), a.get("difficulty"), f(a.get("mine")), a.get("top1_name"),
            f(a.get("top1")), sgn(a.get("gap")), sgn(a.get("gap_weighted")),
            f(a.get("recover")), a.get("mine_rank"), a.get("teams_between"), f(a.get("eff"))))
    total_rec = sum(float(a.get("recover") or 0) for a in attack)
    A("")
    A(f"合计追回 {f(total_rec)} 分是各题上界之和（每题第一名是不同队伍，此合计 ≠ 追平第 1 队总分）。")
    A("")
    A("## 4. 每题明细")
    A("")
    A("| 题号 | 题目 | slug | 倍率 | 状态 | 我队分 | 我方名次 | 第①名 | 第①分 | 单题差距 | 加权差距 | 追回分 | 用时倍数 |")
    A("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for it in problems:
        v = it.get("vs_top1") or {}
        A("| {} | {} | {} | ×{} | {} | {} | {} | {} | {} | {} | {} | {} | {} |".format(
            it.get("id"), it.get("title"), it.get("slug"), it.get("difficulty"),
            it.get("status"), f(it.get("score")), it.get("rank"), v.get("name"),
            f(v.get("score")), sgn(v.get("gap")), sgn(v.get("gap_weighted")),
            f(v.get("recover")), f(avg_ratio(it)) if avg_ratio(it) else "—"))
    A("")
    if details:
        pids = [p.get("id") for p in problems]
        titles = {p.get("id"): p.get("title") for p in problems}
        A("## 5. 赛事前十逐题得分矩阵")
        A("")
        head = "| 队伍 | " + " | ".join(str(i) for i in pids) + " |"
        A(head)
        A("|" + "---|" * (len(pids) + 1))
        for t in details:
            by = {p.get("id"): p for p in t.get("problems") or []}
            A("| #{} {} | ".format(t.get("rank"), t.get("name")) +
              " | ".join(f((by.get(i) or {}).get("score")) for i in pids) + " |")
        A("")
        A("### 5b. 差距矩阵（他们 − 我们，正数=我们落后）")
        A("")
        A(head)
        A("|" + "---|" * (len(pids) + 1))
        for t in details:
            by = {p.get("id"): p for p in t.get("problems") or []}
            A("| #{} {} | ".format(t.get("rank"), t.get("name")) +
              " | ".join(sgn((by.get(i) or {}).get("gap")) for i in pids) + " |")
        A("")
        A("### 5c. 加权差距（他们 − 我们，× 倍率后可直接与总榜分相加）")
        A("")
        A(head)
        A("|" + "---|" * (len(pids) + 1))
        for t in details:
            by = {p.get("id"): p for p in t.get("problems") or []}
            A("| #{} {} | ".format(t.get("rank"), t.get("name")) +
              " | ".join(sgn((by.get(i) or {}).get("gap_weighted")) for i in pids) + " |")
        A("")
        A(f"（每题题号：{' / '.join(f'{i}={titles.get(i)}' for i in pids)}）")
        A("")
    A("## 6. 怎么用（给智能体的操作指引）")
    A("")
    A("- 提高总榜分：按 §3 从上往下做，`追回分` 是该题的上限（把它做成第 1 名能拿回的分，含 +30/+20/+10 第一名奖励），`性价比` = 追回分 ÷ 需超越队数。")
    A("- 判断某题该冲谁：看 §5b 差距矩阵里该队所在列，正数说明我们落后该队。")
    A("- 我方排序位置：`我方名次` 来自该题排行榜；`需超越` = 我方名次 − 1。")
    A("- 用时侧还有多少空间：§4 的 `用时倍数` = Σ我方用时 / Σ全场最佳用时（越低越好，1.0× 为全场最快）。")
    A("- 需要更细的字段（逐测试点用时、本队提交历史、对手快照）：读 data.json 的 problems[].testcases / history、board.teams。")
    A("- 数据新鲜度：`generated_at`；VPS 每分钟抓一次，页面每分钟重读。分数与状态以 CANNJudge 测试界面为准。")
    A("")
    text = "\n".join(L) + "\n"
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    return len(text)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="只打印不写文件")
    ap.add_argument("--no-history", action="store_true", help="跳过历史采集（老行为）")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "data.json"))
    args = ap.parse_args()

    # 旧 data.json 里的 history 先读出来，合并后写回（CI 匿名跑时也不会丢）
    old_hist = {}
    old_board = None
    if not args.no_history and os.path.exists(args.out):
        try:
            with open(args.out, encoding="utf-8") as f:
                old = json.load(f)
            old_board = old.get("board")
            for p in old.get("problems") or []:
                if p.get("pid") and p.get("history"):
                    old_hist[p["pid"]] = p["history"]
        except (json.JSONDecodeError, OSError):
            pass

    cookie = None if args.no_history else get_history_cookie()
    seen_sids = {pt.get("k") for h in old_hist.values() for pt in (h.get("mine") or [])}
    mine_by_pid = fetch_mine(cookie, seen_sids) if cookie else {}

    contest = None
    items = []
    used_batches = []
    rival_by_pid = {}
    team_by_pid = {}
    ranks_by_pid = {}
    for b in BATCHES:
        cid = b.get("contest_id")
        if not cid:
            used_batches.append({k: b[k] for k in ("key", "label", "period", "start", "end", "min_problems")})
            print(f"⏳ {b['label']}（{b['period']}）尚未开放，跳过")
            continue
        if contest is None:
            contest = get(f"/api/contests/{cid}")
        problems = get(f"/api/problems/contest/{cid}")
        problems.sort(key=lambda p: p.get("ID") or 0)
        for p in problems:
            rows, best = fetch_problem_ranking(p)
            ranks_by_pid[p["_id"]] = rows
            item = fetch_problem(p, b["key"], rows, best)
            if not args.no_history:
                rival_by_pid[p["_id"]] = rivals_from_rows(rows)
                snap = team_snapshot(item)
                if snap:
                    team_by_pid.setdefault(p["_id"], []).append(snap)
            items.append(item)
            v = item.get("vs_top1") or {}
            flag = "✅" if item["status"] == "Pass" else ("⬜" if not item["submitted"] else "🟡")
            print(f"{flag} [{b['label']}] {item['id']} {item['title']:<24} rank={item['rank']} "
                  f"score={item['score']} {item['submitter'] or '-'} | 距① {v.get('gap')} "
                  f"×{item['difficulty']} → 追回 {v.get('recover')}")
        used_batches.append({k: b[k] for k in ("key", "label", "period", "start", "end", "min_problems")})
        used_batches[-1]["problem_count"] = len(problems)

    if not args.no_history:
        hist = merge_history(old_hist, mine_by_pid, rival_by_pid, refresh_mine=bool(cookie), team_by_pid=team_by_pid)
        for item in items:
            item["history"] = hist.get(item["pid"]) or {"mine": [], "team": [], "rivals": []}
        print("[history] 点数（mine+team+rivals）：",
              {i["slug"]: f'{len(i["history"]["mine"])}+{len(i["history"]["team"])}+{len(i["history"]["rivals"])}' for i in items})

    contest = contest or {}
    board = None
    first_cid = next((b.get("contest_id") for b in BATCHES if b.get("contest_id")), None)
    if first_cid:
        board = fetch_board(first_cid) or old_board
    total_score = sum(i["score"] for i in items)
    weighted = sum(i["score"] * i["difficulty"] for i in items)
    attack = build_attack(items)
    data = {
        "meta": {
            "generated_at": datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S"),
            "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "team": TEAM,
            "contest": contest.get("title") or "第十一届华为ICT大赛｜昇腾AI算子开发赛道（决赛）",
            "contest_end": iso_local(contest.get("end_time")),
            "batches": used_batches,
            "current_batch": next((b["key"] for b in used_batches if b.get("problem_count")), None),
            "source": f"{BASE}/public/ictcompetition",
            "note": "数据来自 CANNJudge 公开接口 /api/problems/<id>/ranking；history.mine 来自登录接口（本队登录账号的全量提交），"
                    "history.team 是本队排行榜行的增量快照（含其他队友账号），history.rivals 是公开排行榜前 N 名的增量快照。"
                    "分数与状态以测试界面为准。",
        },
        "summary": {
            "score_sum": round(total_score, 2),
            "weighted_sum": round(weighted, 2),
            "submitted": sum(1 for i in items if i["submitted"]),
            "passed": sum(1 for i in items if i["status"] == "Pass"),
            "total_problems": len(items),
        },
        # 差距模型：页面显示公式时用同一份口径，避免前后端各算一遍
        "gap_model": {
            "weighted_sum": round(weighted, 2),
            "multiplier": {"3": 3, "2": 2, "1": 1},
            "first_bonus": {str(k): v for k, v in FIRST_BONUS.items()},
            "formula": [
                "官方规则（scoring_rule = difficulty_weighted）：赛题最终得分 = 基础分 × 难度系数 + 赛题第一名奖励",
                "总榜分 = Σ(单题分 × 得分倍率) + 单题第一名加分（难 +30 / 中 +20 / 易 +10，非第 1 名无此项）",
                "单题差距 gap = 本队分 − 本题第一名分（原始分，负数 = 落后）",
                "加权差距 = gap × 得分倍率（现在差多少，换算成总榜口径）",
                "追回分 = |加权差距| + 第一名加分（把这题做到第①能补回多少；是上界，需真拿到第 1）",
                "性价比 = 追回分 ÷ 需要超越的队伍数",
            ],
        },
        # 攻坚性价比排行榜（按可回收加权分降序）
        "attack": attack,
        "problems": items,
    }
    if board:
        if board.get("top"):
            board["top_detail"] = build_top_detail(board["top"][:TOP_DETAIL], ranks_by_pid, items)
        data["board"] = board

    if args.check:
        print(json.dumps(data["summary"], ensure_ascii=False))
        print(json.dumps(data.get("attack", [])[:3], ensure_ascii=False))
        return
    write_data_json(data, args.out)
    ai_path = os.path.join(os.path.dirname(os.path.abspath(args.out)), "ai.md")
    ai_chars = write_ai_md(data, ai_path)
    print(f"\n已写入 {args.out}  (总分 {total_score:.2f}，加权 {weighted:.2f})")
    print(f"已写入 {ai_path}  ({ai_chars} 字符，给智能体读)")


if __name__ == "__main__":
    main()

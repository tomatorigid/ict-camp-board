/* ICT 算子开发 · 队伍题目面板
 * 数据来自 data.json（fetch_data.py 从 CANNJudge 公开接口生成）
 * 设计：瑞士国际主义（归藏设计语言）
 */
(function () {
  "use strict";

  const $ = (s) => document.querySelector(s);

  const DIFF = {
    3: { label: "难 ×3", cls: "d3" },
    2: { label: "中 ×2", cls: "d2" },
    1: { label: "易 ×1", cls: "d1" },
  };

  const STATUS_CLS = {
    Pass: "pass",
    "Wrong Answer": "fail",
    "Runtime Error": "fail",
    "Compile Error": "fail",
    "Time Limit Exceeded": "fail",
  };

  const STATUS_ZH = {
    Pass: "通过",
    "Wrong Answer": "答案错误",
    "Runtime Error": "运行异常",
    "Compile Error": "编译失败",
    "Time Limit Exceeded": "超时",
    Skipped: "未执行",
    Hidden: "隐藏",
  };

  const state = {
    data: null,
    filter: "all",
    sort: "id",
    selected: null,
    team: null, // 被点开逐题对比的队名
    attackSort: "recover", // recover=可回收加权分 eff=性价比 gap=单题差距 rank=名次
    triggering: false, // 「立即抓取」进行中：别让每分钟的自动重读把状态文案盖掉
    loadedAt: Date.now(),
    trendMetric: "a", // a=平均用时(μs) s=分数
  };

  const btnRefresh = $("#btn-refresh");
  const btnFetch = $("#btn-fetch");
  const statusEl = $("#refresh-status");

  // 按需抓取：静态页在同源下调用 VPS 上的本地 API，由 systemd 跑 fetch_data.py。
  const REFRESH_API = "api/refresh";
  // 机器入口：同一份口径的纯文本摘要（页面是给人看的，智能体读这个）
  const AI_DOC = "ai.md";

  /* ---------- 小工具 ---------- */
  const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

  const fmt = (v, d = 2) => {
    const n = num(v);
    return n === null ? "—" : n.toFixed(d);
  };

  const us = (v, d = 2) => {
    const n = num(v);
    return n === null ? "—" : n.toFixed(d);
  };

  function esc(s) {
    return String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  }

  function hhmmss(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /* ---------- 北京时间 / 数据新鲜度 ----------
   * data.json 里的时间戳（generated_at / submit_time）都是「北京时间字符串」，
   * 原样显示与访问者时区无关；算「多久以前」必须按 UTC+8 换算成绝对时刻再和本机时钟比。
   */
  const CST_MS = 8 * 3600 * 1000;

  function cstMs(v) {
    if (!v) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(v));
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - CST_MS;
    const t = new Date(v).getTime();
    return Number.isNaN(t) ? null : t;
  }

  // 按北京时间格式化：月/日 时:分
  function cstLabel(v) {
    const t = cstMs(v);
    if (t === null) return "—";
    const d = new Date(t + CST_MS); // 用 UTC 字段读北京时间
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getUTCMonth() + 1}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }

  function spanText(ms) {
    if (ms === null) return "";
    const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (min < 1) return "不到 1 分钟";
    if (min < 60) return `${min} 分钟`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (h < 24) return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
    const d = Math.floor(h / 24);
    return `${d} 天${h % 24 ? ` ${h % 24} 小时` : ""}`;
  }

  function ago(ms) {
    if (ms === null) return "";
    const t = spanText(ms);
    return t === "不到 1 分钟" ? "刚刚" : `${t}前`;
  }

  // 数据滞后多久算「不可信」：VPS 每分钟抓一次，超过 10 分钟说明定时任务卡住了
  const STALE_MIN = 10;

  function dataAgeMin() {
    const t = cstMs((state.data.meta || {}).generated_at);
    return t === null ? null : Math.round((Date.now() - t) / 60000);
  }

  // 平均倍数：可见测试点 Σ(ours) / Σ(best)，越小越好
  function gapOf(p) {
    const rows = (p.testcases || []).filter((t) => num(t.time) !== null && num(t.best) > 0);
    if (!rows.length) return null;
    let ours = 0;
    let best = 0;
    for (const t of rows) {
      ours += num(t.time);
      best += num(t.best);
    }
    return best > 0 ? ours / best : null;
  }

  function passedCount(p) {
    return (p.testcases || []).filter((t) => t.status === "Pass").length;
  }

  function isBehind(p) {
    if (!p.submitted) return false;
    const r = num(p.rank);
    return r === null || r > 100;
  }

  /* ---------- 差距口径（与 fetch_data.py 的 vs_top1_of / build_attack 完全一致） ----------
   *   gap          = 本队分 − 本题第一名分（负数=落后）
   *   gap_weighted = gap × 得分倍率（换算成总榜分口径）
   *   recover      = |gap| × 倍率 + 第一名加分（追平第一名可回收的加权分）
   *   eff          = recover ÷ 需要超越的队伍数
   */
  function gapModel() {
    return (state.data && state.data.gap_model) || {};
  }

  function vs(p) {
    return (p && p.vs_top1) || null;
  }

  // 带符号的分数：负数用排版减号 −
  function sgn(v, d = 2) {
    const n = num(v);
    if (n === null) return "—";
    if (Math.abs(n) < Math.pow(10, -d) / 2) return (0).toFixed(d);
    return (n < 0 ? "−" : "+") + Math.abs(n).toFixed(d);
  }

  function attackList() {
    const rows = ((state.data && state.data.attack) || []).slice();
    const k = state.attackSort;
    return rows.sort((a, b) => {
      if (k === "eff") return (num(b.eff) || 0) - (num(a.eff) || 0);
      if (k === "gap") return (num(a.gap) || 0) - (num(b.gap) || 0); // 差距最负（落后最多）在前
      if (k === "rank") {
        const ra = num(a.mine_rank);
        const rb = num(b.mine_rank);
        if (ra === null && rb === null) return (a.id || 0) - (b.id || 0);
        if (ra === null) return 1;
        if (rb === null) return -1;
        return ra - rb;
      }
      return (num(b.recover) || 0) - (num(a.recover) || 0);
    });
  }

  function topDetails() {
    const list = ((state.data && state.data.board) || {}).top_detail || [];
    const map = new Map();
    for (const t of list) map.set(t.name, t);
    return map;
  }

  /* ---------- 头部 ---------- */
  function renderHeader() {
    const m = state.data.meta || {};
    const s = state.data.summary || {};
    const total = s.total_problems || (state.data.problems || []).length || 10;

    if (m.team) $("#team-line").textContent = m.team;
    if (m.contest) $("#contest-line").textContent = m.contest;

    $("#n-submitted").textContent = s.submitted ?? "—";
    $("#n-submitted-sub").textContent = `/ ${total} 题`;
    $("#n-passed").textContent = s.passed ?? "—";
    $("#n-passed-sub").textContent = `/ ${total} 题`;
    $("#n-score").textContent = fmt(s.score_sum, 2);
    $("#n-weighted").textContent = fmt(s.weighted_sum, 2);

    const bits = [];
    if (m.generated_at) bits.push(`数据抓取 ${cstLabel(m.generated_at)}（${ago(cstMs(m.generated_at))}）`);
    if (m.contest_end) bits.push(`截止 ${m.contest_end}`);
    const meta = $("#meta-line");
    meta.textContent = bits.join("　·　");
    const age = dataAgeMin();
    if (meta) meta.classList.toggle("stale", age !== null && age > STALE_MIN);

    renderLatest();
    renderBatches();
    renderBoard();
    if (m.source) $("#src-link").href = m.source;
  }

  /* ---------- 赛事排名：总名次 + 常驻前十 + 队名搜索 ----------
   * 数据来自 data.json 的 board 段（fetch_data.py 抓 /api/submissions/contest/<id>/stats）：
   *   board.me    = {rank,name,score,pass,attempts,submissions}
   *   board.top   = 前十行，board.teams = 全部队伍行
   *   一行 = [名次, 队名, 总分, 通过题数, 尝试题数, 提交次数]
   * 搜索在浏览器里本地过滤（不联网），所以任何队名都能立刻查到名次。
   */
  function boardData() {
    return (state.data && state.data.board) || {};
  }

  function meWeighted() {
    return num(((state.data || {}).summary || {}).weighted_sum);
  }

  function boardRow(t, meName) {
    const isMe = meName && t[1] === meName;
    const clickable = topDetails().has(t[1]);
    const mine = meWeighted();
    const gap = mine === null ? null : num(t[2]) - mine;
    const open = state.team === t[1] ? " open" : "";
    return (
      `<div class="bk-row${isMe ? " me" : ""}${clickable ? " clickable" : ""}${open}"` +
      (clickable
        ? ` data-team="${esc(t[1])}" role="button" tabindex="0" title="点击查看「${esc(t[1])}」的逐题得分与我们的差距"`
        : "") +
      `>` +
      `<span class="bk-r">${t[0]}</span>` +
      `<span class="bk-n" title="${esc(t[1])}">${esc(t[1])}${isMe ? '<span class="bk-tag">本队</span>' : ""}</span>` +
      `<span class="bk-s">${fmt(t[2], 2)}</span>` +
      `<span class="bk-g" title="与我们的总分差（正数=他们领先我们）">${gap === null ? "—" : sgn(gap, 2)}</span>` +
      `<span class="bk-p" title="通过 ${t[3]} / 尝试 ${t[4]} 题">${t[3]}/${t[4]}</span>` +
      `</div>`
    );
  }

  function bindTeamRows(root) {
    if (!root) return;
    root.querySelectorAll("[data-team]").forEach((el) => {
      const go = () => selectTeam(el.dataset.team);
      el.addEventListener("click", go);
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          go();
        }
      });
    });
  }

  function renderBoard() {
    const b = boardData();
    const teams = b.teams || [];
    const me = b.me || null;
    const total = b.total || teams.length;

    const rk = $("#n-rank");
    if (rk) rk.textContent = me ? `#${me.rank}` : "—";
    const rks = $("#n-rank-sub");
    if (rks) rks.textContent = total ? `/ ${total} 支` : "/ — 支";

    const note = $("#board-note");
    if (note) {
      note.textContent = total
        ? `共 ${total} 支 · 抓取 ${b.fetched_at ? cstLabel(b.fetched_at) : "—"}`
        : "";
    }
    const cnt = $("#board-count");
    if (cnt) cnt.textContent = total ? `${total} 支` : "";

    const top = b.top && b.top.length ? b.top : teams.slice(0, 10);
    const box = $("#top10");
    if (box) {
      box.innerHTML = top.length
        ? top.map((t) => boardRow(t, me && me.name)).join("")
        : '<p class="dim">榜单暂不可用（抓取失败时沿用上一次的数据）</p>';
      bindTeamRows(box);
    }
    renderTeamDetail();
    renderAttack();
    renderSearch();
  }

  const searchEl = $("#team-search");

  function renderSearch() {
    const out = $("#team-result");
    if (!out || !searchEl) return;
    const b = boardData();
    const teams = b.teams || [];
    const meName = (b.me || {}).name;
    const q = String(searchEl.value || "").trim().toLowerCase();

    if (!q) {
      out.innerHTML = teams.length
        ? `<p class="dim">共 ${teams.length} 支队伍 · 输入队名可查任意一队的名次与总分</p>`
        : '<p class="dim">榜单暂不可用</p>';
      return;
    }
    const hits = teams.filter((t) => String(t[1]).toLowerCase().includes(q)).slice(0, 30);
    out.innerHTML = hits.length
      ? hits.map((t) => boardRow(t, meName)).join("")
      : `<p class="dim">没有队名包含「${esc(q)}」的队伍</p>`;
    bindTeamRows(out);
  }

  if (searchEl) {
    let qTimer = null;
    searchEl.addEventListener("input", () => {
      clearTimeout(qTimer);
      qTimer = setTimeout(renderSearch, 120);
    });
    searchEl.addEventListener("search", renderSearch);
  }

  /* ---------- 赛事前十 · 逐题对比 ----------
   * 点前十（或搜索命中的前十）任意一行 → 展开该队 10 道题的得分，并与我们逐题对齐算差
   * （正数=他们领先）。数据取自 data.json 的 board.top_detail，由 fetch_data.py 生成。
   */
  function selectTeam(name) {
    state.team = state.team === name ? null : name;
    renderBoard();
    const box = $("#team-detail");
    if (box && !box.hidden) box.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderTeamDetail() {
    const box = $("#team-detail");
    if (!box) return;
    const t = state.team ? topDetails().get(state.team) : null;
    const body = $("#td-body");
    if (!t) {
      box.hidden = true;
      if (body) body.innerHTML = "";
      return;
    }
    $("#td-eyebrow").textContent = `赛事第 ${t.rank} 名 · 逐题得分与我们的差距`;
    $("#td-title").textContent = t.name;

    const rows = (t.problems || [])
      .map((p, i) => {
        const d = DIFF[p.difficulty] || { label: `×${p.difficulty}`, cls: "" };
        const g = num(p.gap);
        const cls = g === null ? "" : g > 0 ? " lose" : g < 0 ? " win" : "";
        const gw = num(p.gap_weighted);
        return `<tr data-id="${p.id}" title="点击查看该题测试点明细">
          <td>${String(i + 1).padStart(2, "0")}</td>
          <td class="ttl">${esc(p.title)}</td>
          <td class="num"><span class="badge ${d.cls}">${esc(d.label)}</span></td>
          <td class="num">${p.score === null ? "—" : fmt(p.score, 2)}</td>
          <td class="num">${num(p.rank) === null ? "—" : "#" + num(p.rank)}</td>
          <td class="num">${fmt(p.mine, 2)}</td>
          <td class="num">${num(p.mine_rank) === null ? "—" : "#" + num(p.mine_rank)}</td>
          <td class="num gap${cls}">${g === null ? "—" : sgn(g, 2)}</td>
          <td class="num gap${cls}">${gw === null ? "—" : sgn(gw, 2)}</td>
        </tr>`;
      })
      .join("");

    const vsMe = num(t.vs_me);
    body.innerHTML = `
      <div class="kv">
        <span>总分 <b>${fmt(t.score, 2)}</b></span>
        <span>Σ单题×倍率 <b>${fmt(t.calc, 2)}</b></span>
        <span>第一名加分 <b>+${fmt(t.bonus, 0)}</b></span>
        <span>与我们的总分差 <b class="gap ${vsMe > 0 ? "lose" : "win"}">${vsMe === null ? "—" : sgn(vsMe, 2)}</b></span>
        <span>对账 <b>${fmt(t.calc, 2)} + ${fmt(t.bonus, 0)} = ${fmt(t.check, 2)}</b>${Math.abs(num(t.check) - num(t.score)) < 0.51 ? " ✓" : " ≠ 榜单 " + fmt(t.score, 2)}</span>
      </div>
      <p class="hint mono">「差距」= 该题他们 − 我们（负数是他们落后）；「加权差距」已乘得分倍率（难 ×3 / 中 ×2 / 易 ×1），与总榜分同一口径。</p>
      <table>
        <thead><tr>
          <th>题</th><th>题目</th><th class="num">倍率</th>
          <th class="num">他们</th><th class="num">名次</th>
          <th class="num">我们</th><th class="num">名次</th>
          <th class="num">差距</th><th class="num">加权差距</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="hint mono">点任意一行跳到该题测试点明细。</p>`;
    box.hidden = false;
    body.querySelectorAll("tr[data-id]").forEach((tr) =>
      tr.addEventListener("click", () => {
        select(Number(tr.dataset.id));
        const detail = $("#detail");
        if (detail && !detail.hidden) detail.scrollIntoView({ behavior: "smooth", block: "start" });
      })
    );
  }

  /* ---------- 攻坚性价比排行 ----------
   * 三个数的关系（同一个差距的三种口径，别混）：
   *   单题差距 gap  = 我们 − 本题第一名            （原始分，负数=落后）
   *   加权差距      = gap × 得分倍率               （现在差多少，总榜口径）
   *   追回分        = |加权差距| + 第一名加分       （这题做到第①能补回多少）
   * 追回分是**上界**：前提是这题真做到第 1 名，拿到原本属于别人的 +30/+20/+10。
   * 排序键默认用追回分；性价比 = 追回分 ÷ 需要超越的队伍数。
   * 注意：每题的第一名是不同队伍，各题追回分不能相加去比第 1 队的总分 —— 页面已注明。
   */
  function renderAttack() {
    const body = $("#attack-body");
    if (!body) return;
    const list = attackList();
    const gm = gapModel();

    body.innerHTML = list.length
      ? list
          .map((a, i) => {
            const rank = num(a.mine_rank);
            const gap = num(a.gap);
            const cls = gap === null ? "" : gap < 0 ? " lose" : " win";
            const breakTip = gap === null
              ? ""
              : `分数段 |${fmt(gap, 2)}| × ${a.difficulty} = ${fmt(Math.abs(num(a.gap_weighted) || 0), 2)}`
                + ` + ①加分 ${fmt(a.bonus, 0)} = ${fmt(a.recover, 2)}`;
            return `<tr data-id="${a.id}" title="${esc(a.top1_name || "")}｜点击看该题测试点明细">
          <td class="n">${i + 1}</td>
          <td class="ttl">${esc(a.title)}<span class="sub mono">${esc(a.slug || "")}</span></td>
          <td class="num">×${a.difficulty}</td>
          <td class="num">${fmt(a.mine, 2)}</td>
          <td class="num top1" title="本题第一名：${esc(a.top1_name || "—")}">${fmt(a.top1, 2)}</td>
          <td class="num gap${cls}">${gap === null ? "—" : sgn(gap, 2)}</td>
          <td class="num gap${cls}">${num(a.gap_weighted) === null ? "—" : sgn(a.gap_weighted, 2)}</td>
          <td class="num strong${cls}" title="${esc(breakTip)}">${fmt(a.recover, 2)}</td>
          <td class="num">${rank === null ? "—" : "#" + rank}</td>
          <td class="num">${a.teams_between}</td>
          <td class="num eff">${fmt(a.eff, 2)}</td>
        </tr>`;
          })
          .join("")
      : '<tr><td colspan="11" class="dim">暂无差距数据（等一次抓取完成后出现）</td></tr>';

    const sum = list.reduce((acc, a) => acc + (num(a.recover) || 0), 0);
    const note = $("#attack-note");
    if (note) {
      note.textContent = list.length
        ? `合计追回 ${fmt(sum, 2)} 分是各题上界之和（每题第一名是不同队伍，此合计不等于追平第 1 队总分；与第 1 队的总分差见榜单「与我们的差」）`
        : "";
    }
    const ul = $("#attack-formula");
    if (ul) {
      const lines = (gm.formula || []).slice();
      if (gm.weighted_sum !== undefined) lines.push(`本队总榜分 = Σ单题分 × 倍率 = ${fmt(gm.weighted_sum, 2)}（与赛事排名榜对齐）`);
      // 用真实一行做算术示范：公式谁都会写，代入数字才看得懂
      const ex = list[0];
      if (ex && num(ex.gap) !== null) {
        lines.push(
          `例（${ex.title}）：我们 ${fmt(ex.mine, 2)} 分，第①名 ${fmt(ex.top1, 2)} 分 → 差 ${sgn(ex.gap, 2)}`
            + ` ×${ex.difficulty} = 加权 ${sgn(ex.gap_weighted, 2)}；做到第①再拿加分 +${fmt(ex.bonus, 0)}`
            + ` → 追回 ${fmt(ex.recover, 2)} 分`
        );
      }
      ul.innerHTML = lines.map((s) => `<li>${esc(s)}</li>`).join("");
    }
  }

  /* 「最近一次提交」= 全队所有题目里提交时间最晚的那一行。
   * 放在首屏，避免只看单张卡片的「提交于」误以为整块面板就是最新的。 */
  function renderLatest() {
    const el = $("#latest-line");
    if (!el) return;
    const list = state.data.problems || [];
    let top = null;
    for (const p of list) {
      const t = cstMs(p.submit_time);
      if (t === null) continue;
      if (!top || t > top.t) top = { t, p };
    }
    const gen = cstMs((state.data.meta || {}).generated_at);
    const age = dataAgeMin();
    const stale = age !== null && age > STALE_MIN;

    const left = top
      ? `<span class="k">最近一次提交</span><b>${esc(cstLabel(top.p.submit_time))}</b>` +
        `<span class="sep">·</span><span>${esc(top.p.title)}</span>` +
        `<span class="sep">·</span><span>${esc(STATUS_ZH[top.p.status] || top.p.status || "—")}</span>` +
        (num(top.p.rank) === null ? "" : `<span class="sep">·</span><span>#${num(top.p.rank)}</span>`)
      : `<span class="k">最近一次提交</span><span>暂无记录</span>`;

    const right =
      gen === null
        ? ""
        : stale
        ? `<span class="fresh warn">数据已滞后 ${esc(spanText(gen))}　·　定时抓取延迟，面板显示的是当时快照</span>`
        : `<span class="fresh ok">数据 ${esc(ago(gen))}更新</span>`;

    el.innerHTML = `<span class="latest-l">${left}</span>${right}`;
    el.classList.toggle("stale", stale);
    el.classList.toggle("is-stale", stale);
  }

  function renderBatches() {
    const wrap = $("#batch-line");
    const list = (state.data.meta && state.data.meta.batches) || [];
    if (!list.length) {
      wrap.innerHTML = "";
      return;
    }
    // 当前批次：结束时间未到且最靠前的那个；都过期则最后一个
    const now = Date.now();
    let active = list[list.length - 1];
    for (const b of list) {
      const end = b.end ? new Date(b.end).getTime() : null;
      if (end && end > now) {
        active = b;
        break;
      }
    }
    wrap.innerHTML = list
      .map((b) => {
        const on = b === active ? " on" : "";
        const cnt = b.problem_count ? `${b.problem_count} 题` : "";
        return `<span class="batch${on}"><b>${esc(b.label)}</b><span>${esc(b.period || "")}</span>${
          cnt ? `<span class="cd">${esc(cnt)}</span>` : ""
        }</span>`;
      })
      .join("");
  }

  /* ---------- 列表 ---------- */
  function visibleProblems() {
    const all = state.data.problems || [];
    const filtered = all.filter((p) => {
      if (state.filter === "pass") return p.status === "Pass";
      if (state.filter === "pending") return !p.submitted;
      if (state.filter === "behind") return isBehind(p);
      return true;
    });

    const key = state.sort;
    const score = (v) => (num(v) === null ? -1 : num(v));
    return filtered.slice().sort((a, b) => {
      if (key === "score") return score(b.score) - score(a.score);
      if (key === "rank") {
        const ra = num(a.rank);
        const rb = num(b.rank);
        if (ra === null && rb === null) return a.id - b.id;
        if (ra === null) return 1;
        if (rb === null) return -1;
        return ra - rb;
      }
      if (key === "recover") {
        const ra = num((a.vs_top1 || {}).recover) || 0;
        const rb = num((b.vs_top1 || {}).recover) || 0;
        return rb - ra;
      }
      if (key === "gap") {
        // 与本题第一名的差距：最落后的（gap 最负）排前面
        const ga = a.vs_top1 ? num(a.vs_top1.gap) : null;
        const gb = b.vs_top1 ? num(b.vs_top1.gap) : null;
        if (ga === null && gb === null) return a.id - b.id;
        if (ga === null) return 1;
        if (gb === null) return -1;
        return ga - gb;
      }
      if (key === "time") return String(b.submit_time || "").localeCompare(String(a.submit_time || ""));
      return a.id - b.id;
    });
  }

  function barRow(t) {
    const time = num(t.time);
    const best = num(t.best);
    const ratio = time !== null && best > 0 ? time / best : null;
    const width = time !== null && best > 0 ? Math.max(2, Math.min(100, (best / time) * 100)) : 0;
    const warn = ratio !== null && ratio > 1.5 ? " warn" : "";
    return `<div class="tc-row">
      <span class="i">${String(t.i).padStart(2, "0")}</span>
      <span class="us">${us(time, 0)}</span>
      <span class="tc-bar" title="best ${us(best, 0)} μs"><i style="width:${width.toFixed(1)}%"></i></span>
      <span class="rel${warn}">${ratio === null ? "—" : ratio.toFixed(2) + "×"}</span>
    </div>`;
  }

  function ordinalOf(p) {
    const list = state.data.problems || [];
    const i = list.indexOf(p);
    return i < 0 ? 0 : i + 1;
  }

  function card(p) {
    const ord = ordinalOf(p);
    const d = DIFF[p.difficulty] || { label: `难度 ${p.difficulty ?? "?"}`, cls: "" };
    const score = num(p.score);
    const rank = num(p.rank);
    const gap = gapOf(p);
    const sel = state.selected === p.id ? " sel" : "";
    const empty = p.submitted ? "" : " empty";

    const scoreHtml = !p.submitted
      ? `<div class="score-v none">未提交</div>`
      : score === null
      ? `<div class="score-v none">—</div>`
      : `<div class="score-v">${score.toFixed(2)}<small>分</small></div>`;

    const rankHtml = rank === null
      ? `<div class="rank-line">${p.submitted ? esc(STATUS_ZH[p.status] || p.status || "—") : "—"}</div>`
      : `<div class="rank-line"><b>#${rank}</b>${isBehind(p) ? `<span class="flag">未进前 100</span>` : ""}</div>`;

    const rows = (p.testcases || []).slice(0, 5).map(barRow).join("");

    // 与「本题第一名」的差距：一眼看出这题还差多少、换算成加权分是多少
    const v = vs(p);
    let gapHtml = "";
    if (!v) {
      gapHtml = `<div class="gap-line"><span class="gl-k">距①</span><span class="gl-name dim">暂无数据</span></div>`;
    } else if (num(v.gap) === 0) {
      gapHtml = `<div class="gap-line lead"><span class="gl-k">本题第 1</span><span class="gl-name">${esc(v.name)}</span><span class="gl-v">加分 +${fmt(v.bonus, 0)}</span></div>`;
    } else {
      const g = num(v.gap);
      gapHtml = `<div class="gap-line">
        <span class="gl-k">距①</span>
        <span class="gl-name" title="本题第一名：${esc(v.name)}">${esc(v.name)}</span>
        <span class="gl-v">${sgn(g, 2)}</span>
        <span class="gl-w" title="差距 × 得分倍率 ${v.mult}">×${v.mult} → ${sgn(v.gap_weighted, 2)}</span>
      </div>`;
    }

    return `<article class="card${sel}${empty}" data-id="${p.id}">
      <div class="card-top">
        <span class="card-idx">${String(ord).padStart(2, "0")}</span>
        <div class="card-head">
          <div class="card-slug">${esc(p.slug || "")}</div>
          <h3 class="card-title">${esc(p.title)}</h3>
        </div>
        <span class="badge ${d.cls}">${esc(d.label)}</span>
      </div>
      <div class="score-row">
        ${scoreHtml}
        ${rankHtml}
      </div>
      ${gapHtml}
      <div class="kv">
        <span>倍数 <b>${gap === null ? "—" : gap.toFixed(2) + "×"}</b></span>
        <span>通过 <b>${passedCount(p)}</b>/${p.testcase_total || 50}</span>
      </div>
      <div class="kv">
        <span>${p.submitted ? esc(STATUS_ZH[p.status] || p.status) : "未提交"}</span>
        <span class="who">${p.submitted ? esc(p.submitter || "—") : "—"}</span>
      </div>
      <div class="kv kv-dim">
        <span>提交于</span>
        <span>${p.submit_time ? esc(hhmmss(p.submit_time)) : "—"}</span>
      </div>
      <div class="tc-list">${rows}</div>
    </article>`;
  }

  function renderGrid() {
    const list = visibleProblems();
    $("#grid").innerHTML = list.map(card).join("");
    const all = (state.data.problems || []).length;
    const hint =
      list.length === all
        ? `共 ${all} 题　·　点击任意卡片查看 50 个测试点明细`
        : `筛出 ${list.length} / ${all} 题　·　点击卡片查看明细`;
    $("#hint").textContent = hint;

    $("#grid").querySelectorAll(".card").forEach((el) => {
      el.addEventListener("click", () => select(Number(el.dataset.id)));
    });
  }

  /* ---------- 明细 ---------- */
  function select(id) {
    state.selected = state.selected === id ? null : id;
    renderGrid();
    renderDetail();
  }

  function renderDetail() {
    const box = $("#detail");
    const id = state.selected;
    if (id === null) {
      box.hidden = true;
      $("#detail-body").innerHTML = "";
      return;
    }
    const p = (state.data.problems || []).find((x) => x.id === id);
    if (!p) {
      box.hidden = true;
      return;
    }

    const d = DIFF[p.difficulty] || { label: `难度 ${p.difficulty}` };
    $("#detail-eyebrow").textContent = `题目 ${String(ordinalOf(p)).padStart(2, "0")} · ${d.label} · ${p.slug || ""}`;
    $("#detail-title").textContent = p.title;

    const gap = gapOf(p);
    const tcs = p.testcases || [];
    const total = p.testcase_total || Math.max(50, tcs.length);

    const cells = [];
    for (let i = 1; i <= total; i += 1) {
      const t = tcs.find((x) => x.i === i);
      const st = t ? t.status : "Hidden";
      const cls = STATUS_CLS[st] || (st === "Skipped" ? "hidden" : "");
      const tip = t && num(t.time) !== null ? `#${i} ${us(t.time, 0)} μs / best ${us(t.best, 0)}` : `#${i} ${STATUS_ZH[st] || st || "未知"}`;
      cells.push(`<span class="tc ${cls}" title="${esc(tip)}">${i}</span>`);
    }

    const visible = tcs.filter((t) => num(t.time) !== null);
    const tableRows = visible
      .map((t) => {
        const ratio = num(t.best) > 0 ? num(t.time) / num(t.best) : null;
        const cls = STATUS_CLS[t.status] || "";
        return `<tr>
          <td>#${String(t.i).padStart(2, "0")}</td>
          <td>${esc(STATUS_ZH[t.status] || t.status || "—")}</td>
          <td class="num">${us(t.time, 0)} μs</td>
          <td class="num">${us(t.best, 0)} μs</td>
          <td class="num">${ratio === null ? "—" : ratio.toFixed(2) + "×"}</td>
        </tr>`;
      })
      .join("");

    $("#detail-body").innerHTML = `
      <div class="kv">
        <span>状态 <b>${p.submitted ? esc(STATUS_ZH[p.status] || p.status) : "未提交"}</b></span>
        <span>分数 <b>${fmt(p.score)}</b></span>
        <span>名次 <b>${num(p.rank) === null ? "—" : "#" + num(p.rank)}</b></span>
        <span>平均倍数 <b>${gap === null ? "—" : gap.toFixed(2) + "×"}</b></span>
        <span>提交人 <b>${esc(p.submitter || "—")}</b></span>
        <span>提交于 <b>${p.submit_time ? esc(hhmmss(p.submit_time)) : "—"}</b></span>
      </div>
      <div id="dist-box" class="dist"><p class="hint mono">正在拉取全量分布…</p></div>
      <div class="legend">
        <span class="p">通过</span><span class="f">失败</span><span>隐藏 / 未执行</span>
      </div>
      <div class="tc-grid">${cells.join("")}</div>
      ${
        tableRows
          ? `<table>
              <thead><tr><th>测试点</th><th>状态</th><th class="num">用时</th><th class="num">最佳</th><th class="num">倍数</th></tr></thead>
              <tbody>${tableRows}</tbody>
            </table>`
          : `<p class="hint mono">该题暂无可见测试点数据。</p>`
      }
      <div id="trend" class="trend"></div>
      <p class="hint mono">
        ${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noreferrer">题目页</a>` : ""}
        ${p.ranking_url ? `　·　<a href="${esc(p.ranking_url)}" target="_blank" rel="noreferrer">提交排名</a>` : ""}
      </p>`;
    box.hidden = false;
    loadDist(p);
    renderTrend(p);
  }

  /* ---------- 分数分布 / 时间分布 ----------
   * 数据：/api/dist?pid=… 全量返回（每题 864 队左右），10 分钟缓存。
   * 时间口径：每个提交只有 5 个测试点带时间（其余 Hidden），这 5 个用时之和
   * 正是官方计分公式的分母，所以「总用时」和「分数」同源，两个分布能互相印证。
   */
  const DIST_API = "api/dist";
  const DIST_CACHE = new Map();
  const DIST_BINS = 20;

  function medianOf(sorted) {
    if (!sorted.length) return null;
    const m = sorted.length >> 1;
    return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
  }

  /* 直方图：柱高归一化，我队所在柱高亮，中位数画虚线。
   * log=true 时按 log10 分档 —— 用时的分布是重尾的（中位 22s、最大 10538s），
   * 线性分档会把 95% 的队伍挤进第一格，什么也看不出来。 */
  function histMarkup(values, me, opts) {
    const { lo, hi, unit, decimals = 2, better = "high", log = false } = opts;
    const tf = (v) => (log ? Math.log10(Math.max(v, 1e-9)) : v);
    const tlo = tf(lo);
    const thi = tf(hi);
    const span = thi - tlo || 1;
    const bins = new Array(DIST_BINS).fill(0);
    values.forEach((v) => {
      let i = Math.floor(((tf(v) - tlo) / span) * DIST_BINS);
      if (i < 0) i = 0;
      if (i >= DIST_BINS) i = DIST_BINS - 1;
      bins[i] += 1;
    });
    const max = Math.max(1, ...bins);
    const mid = medianOf(values);
    const W = 560;
    const H = 132;
    const padL = 6;
    const padR = 6;
    const padT = 8;
    const padB = 22;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const bw = innerW / DIST_BINS;
    const cx = (v) => padL + ((tf(v) - tlo) / span) * innerW;
    const meIdx = me === null ? -1 : Math.min(DIST_BINS - 1, Math.max(0, Math.floor(((tf(me) - tlo) / span) * DIST_BINS)));
    const edge = (i) => (log ? 10 ** (tlo + (i / DIST_BINS) * span) : lo + (i / DIST_BINS) * (hi - lo));
    const bars = bins
      .map((n, i) => {
        const bh = (n / max) * innerH;
        const x = padL + i * bw;
        const tip = `${fmt(edge(i), decimals)}${unit} – ${fmt(edge(i + 1), decimals)}${unit}：${n} 队`;
        return `<rect class="bar${i === meIdx ? " me" : ""}" x="${x.toFixed(2)}" y="${(padT + innerH - bh).toFixed(2)}"
          width="${Math.max(1, bw - 1.5).toFixed(2)}" height="${Math.max(bh, n ? 1.5 : 0).toFixed(2)}"><title>${esc(tip)}</title></rect>`;
      })
      .join("");
    const meLine =
      me === null
        ? ""
        : (() => {
            // 我和中位数挨得近时把标签错开一行，否则两串字叠在一起
            const near = mid !== null && Math.abs(cx(me) - cx(mid)) < 60;
            const y = near ? padT + 20 : padT + 9;
            return `<line class="me-line" x1="${cx(me).toFixed(1)}" y1="${padT}" x2="${cx(me).toFixed(1)}" y2="${padT + innerH}"/>
           <text class="me-lab" x="${Math.min(cx(me) + 4, W - 60).toFixed(1)}" y="${y}">我 ${fmt(me, decimals)}${unit}</text>`;
          })();
    const medLine =
      mid === null
        ? ""
        : `<line class="med-line" x1="${cx(mid).toFixed(1)}" y1="${padT}" x2="${cx(mid).toFixed(1)}" y2="${padT + innerH}"/>`;
    const axis = `
      <line class="axis" x1="${padL}" y1="${padT + innerH}" x2="${W - padR}" y2="${padT + innerH}"/>
      <text class="ax-lab" x="${padL}" y="${H - 6}">${fmt(lo, decimals)}${unit}</text>
      <text class="ax-lab" x="${W - padR}" y="${H - 6}" text-anchor="end">${fmt(hi, decimals)}${unit}</text>
      <text class="ax-lab mid" x="${cx(mid === null ? lo : mid).toFixed(1)}" y="${H - 6}" text-anchor="middle">中位 ${mid === null ? "—" : fmt(mid, decimals) + unit}</text>`;

    // 分位：分数越高越好；用时越低越好
    const passed = values.filter((v) => (better === "high" ? v <= me : v >= me)).length;
    const pct = values.length ? (passed / values.length) * 100 : null;
    return {
      svg: `<svg class="hist-svg" viewBox="0 0 ${W} ${H}" role="img">${bars}${medLine}${meLine}${axis}</svg>`,
      pct,
      mid,
      bins,
      meIdx,
    };
  }

  function renderDist(box, p, data) {
    const scores = data.scores || [];
    const times = data.times || [];
    if (!scores.length) {
      box.innerHTML = `<p class="hint mono">该题暂无分布数据。</p>`;
      return;
    }
    const myScore = num(p.score);
    const myTimes = (p.testcases || []).map((t) => num(t.time)).filter((v) => v !== null);
    // data.json 里测试点用时是微秒，/api/dist 返回的是毫秒 —— 统一换成毫秒再比
    const myTime = myTimes.length ? myTimes.reduce((a, b) => a + b, 0) / 1000 : null;
    const total = data.total || scores.length;

    const sLo = 0;
    const sHi = 100;
    const sHist = histMarkup(scores, myScore, { lo: sLo, hi: sHi, unit: "分", decimals: 0, better: "high" });

    const tLo = Math.min(...times);
    const tHi = Math.max(...times);
    const tHist = histMarkup(times, myTime, { lo: tLo, hi: tHi, unit: "ms", decimals: 1, better: "low", log: true });

    const rankStr = num(p.rank) === null ? "—" : `#${num(p.rank)}`;
    const pctStr = sHist.pct === null ? "—" : sHist.pct.toFixed(1) + "%";
    const tPctStr = tHist.pct === null ? "—" : tHist.pct.toFixed(1) + "%";
    const bestTime = data.tbest_sum;
    const ratio = myTime && bestTime ? myTime / bestTime : null;

    box.innerHTML = `
      <div class="dist-head">
        <p class="eyebrow mono">全量分布 · ${total} 队</p>
        <p class="dist-note mono">分数与用时同源：用时 = 5 个可见测试点之和（其余测试点 Hidden）</p>
      </div>
      <div class="dist-grid">
        <figure class="hist">
          <figcaption>
            <span class="hist-title">分数分布</span>
            <span class="hist-kv mono">我 <b>${fmt(myScore)}</b> ${rankStr} · 中位 ${fmt(sHist.mid)} · 超过 <b>${pctStr}</b></span>
          </figcaption>
          ${sHist.svg}
        </figure>
        <figure class="hist">
          <figcaption>
            <span class="hist-title">时间分布<span class="hist-kv mono">（对数轴）</span></span>
            <span class="hist-kv mono">我 <b>${myTime === null ? "—" : fmt(myTime, 1) + "ms"}</b> · 中位 ${fmt(tHist.mid, 1)}ms · 比 <b>${tPctStr}</b> 的队伍快</span>
          </figcaption>
          ${tHist.svg}
          <p class="hist-foot mono">参考基准 ${bestTime === null ? "—" : fmt(bestTime, 1) + "ms（各测试点 tbest 之和）"}${ratio ? ` · 我们 ${ratio.toFixed(2)}×` : ""}${data.count_no_time ? ` · 另有 ${data.count_no_time} 队无有效用时` : ""}</p>
        </figure>
      </div>`;
  }

  async function loadDist(p) {
    const box = $("#dist-box");
    if (!box) return;
    const pid = p.pid || p.id;
    let data = DIST_CACHE.get(pid);
    if (!data) {
      box.innerHTML = `<p class="hint mono">正在拉取全量分布（约 9 页 / 5MB，首次 10 秒左右）…</p>`;
      try {
        const res = await fetch(`${DIST_API}?pid=${encodeURIComponent(pid)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await res.json();
        DIST_CACHE.set(pid, data);
      } catch (err) {
        box.innerHTML = `<p class="hint mono">分布数据不可用（${esc(err.message)}）——分布接口只在线上主站提供。</p>`;
        return;
      }
    }
    if (state.selected !== p.id) return; // 等待期间用户已切走
    const host = $("#dist-box");
    if (host) renderDist(host, p, data);
  }

  /* ---------- 提交历史折线图（SVG） ---------- */
  function renderTrend(p) {
    const host = $("#trend");
    if (!host) return;
    const hist = p.history || {};
    const mineRaw = hist.mine || [];
    const teamRaw = hist.team || [];
    const rivals = hist.rivals || [];
    // 本队 = 登录账号全量历史（mine） + 排行榜行快照（team，覆盖其他队友账号），按提交 id 去重
    const mineSids = new Set(mineRaw.map((x) => x.k));
    const mine = mineRaw.concat(teamRaw.filter((x) => x && !mineSids.has(x.k)));
    const m = state.trendMetric;

    const head = `<div class="tr-head">
        <b>提交趋势 · ${m === "a" ? "可见测试点平均用时（μs，越低越好）" : "排行榜分数（越高越好）"}</b>
        <span class="tr-toggle">
          <button data-metric="a" class="${m === "a" ? "on" : ""}">平均用时</button>
          <button data-metric="s" class="${m === "s" ? "on" : ""}">分数</button>
        </span>
        <span class="tr-note">本队 ${mine.length} 次提交 · 对手快照 ${rivals.length} 点${m === "s" ? " · 本队历史分数平台不返回，仅对手有" : ""}</span>
      </div>`;

    if (!mine.length && !rivals.length) {
      host.innerHTML = head + `<p class="hint mono">暂无历史数据（fetch_data.py 加入 history 后自动出现）。</p>`;
      return;
    }
    const pts = [];
    for (const pt of mine) {
      // 分数模式：平台只给排行榜最新一次的分数，历史提交不返回 → 0 分视为无数据
      if (m === "s" && !(num(pt.s) > 0)) continue;
      if (num(pt[m]) !== null) pts.push({ ...pt, v: num(pt[m]), mine: true });
    }
    for (const pt of rivals) if (num(pt[m]) !== null) pts.push({ ...pt, v: num(pt[m]), mine: false });
    host.innerHTML = head + (pts.length ? buildTrendSvg(pts) : `<p class="hint mono">该指标下暂无数据（历史分数只有带登录态时才能补到）。</p>`);
    host.querySelectorAll(".tr-toggle button").forEach((b) =>
      b.addEventListener("click", () => {
        state.trendMetric = b.dataset.metric;
        renderTrend(p);
      })
    );
  }

  function ptTime(p) {
    const d = new Date(String(p.t || "").replace(" ", "T"));
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }

  function buildTrendSvg(pts) {
    const W = 760, H = 240, L = 52, R = 12, T = 14, B = 30;
    // 横轴 = 提交次序（等间距），不是真实时间比例：所有点按时间排序后各占一个槽位
    const ordered = pts.slice().sort((a, b) => (ptTime(a) || 0) - (ptTime(b) || 0));
    ordered.forEach((p, i) => { p.xi = i; });
    const N = ordered.length;

    const vs = pts.map((x) => x.v);
    let y0 = Math.min(...vs), y1 = Math.max(...vs);
    if (y0 === y1) { y0 -= Math.max(1, Math.abs(y0) * 0.1); y1 += Math.max(1, Math.abs(y1) * 0.1); }
    const pad = (y1 - y0) * 0.08;
    y0 -= pad; y1 += pad;
    if (y0 < 0) y0 = 0;
    const X = (i) => L + (N > 1 ? (i / (N - 1)) * (W - L - R) : (W - L - R) / 2);
    const Y = (v) => H - B - ((v - y0) / (y1 - y0)) * (H - T - B);
    const f = (n) => (n >= 100 ? String(Math.round(n)) : String(+n.toFixed(1)));

    let grid = "";
    for (let i = 0; i <= 3; i += 1) {
      const v = y0 + ((y1 - y0) * i) / 3;
      const y = Y(v);
      grid += `<line x1="${L}" y1="${y}" x2="${W - R}" y2="${y}" class="tr-grid"/>` +
        `<text x="${L - 6}" y="${y + 4}" text-anchor="end" class="tr-lab">${f(v)}</text>`;
    }
    // 日期刻度：5 个等距槽位，标注该槽位那次提交的日期（同日期只标一次，优先保留最右侧）
    const dateOf = (qi) => {
      const t = ptTime(ordered[qi]);
      return t === null ? "" : `${new Date(t).getMonth() + 1}/${new Date(t).getDate()}`;
    };
    const ticks = [];
    for (let i = 0; i <= 4; i += 1) {
      ticks.push({ qi: N > 1 ? Math.round((i * (N - 1)) / 4) : 0, text: dateOf(N > 1 ? Math.round((i * (N - 1)) / 4) : 0) });
    }
    let last = "";
    for (const t of ticks) {
      if (t.text === last) t.text = "";
      else last = t.text;
    }
    if (ticks.length > 1 && !ticks[ticks.length - 1].text) {
      const own = dateOf(ticks[ticks.length - 1].qi);
      for (let i = ticks.length - 2; i >= 1; i -= 1) {
        if (ticks[i].text) { ticks[i].text = ""; break; }
      }
      ticks[ticks.length - 1].text = own;
    }
    ticks.forEach((t, i) => {
      if (!t.text) return;
      const anchor = i === 0 ? "start" : i === 4 ? "end" : "middle";
      grid += `<text x="${X(t.qi).toFixed(1)}" y="${H - 10}" text-anchor="${anchor}" class="tr-lab">${t.text}</text>`;
    });
    // 槽位引导线（点少时才画，避免糊成一片）
    if (N > 1 && N <= 40) {
      for (const p of ordered) {
        grid += `<line x1="${X(p.xi).toFixed(1)}" y1="${T}" x2="${X(p.xi).toFixed(1)}" y2="${H - B}" class="tr-slot"/>`;
      }
    }

    const byUser = {};
    for (const p of pts) {
      const key = (p.mine ? "M|" : "R|") + p.u;
      (byUser[key] = byUser[key] || { mine: p.mine, u: p.u, pts: [] }).pts.push(p);
    }
    let paths = "", dots = "";
    for (const k of Object.keys(byUser)) {
      const s = byUser[k];
      s.pts.sort((a, b) => a.xi - b.xi);
      if (s.pts.length > 1 && (s.mine || s.pts.length >= 3)) {
        const d = s.pts
          .map((p, i) => `${i ? "L" : "M"}${X(p.xi).toFixed(1)},${Y(p.v).toFixed(1)}`)
          .join("");
        paths += `<path d="${d}" class="tr-line ${s.mine ? "mine" : "rival"}"/>`;
      }
      for (const p of s.pts) {
        const cls = s.mine ? `mine ${STATUS_CLS[p.st] || ""}` : "rival";
        const tip = `${p.u} · ${hhmmss(p.t)} · ${STATUS_ZH[p.st] || p.st || ""} · ` +
          (state.trendMetric === "a" ? `${f(p.v)} μs` : `分数 ${f(p.v)}`) +
          (p.n != null ? ` · 可见通过 ${p.n}` : "");
        dots += `<circle cx="${X(p.xi).toFixed(1)}" cy="${Y(p.v).toFixed(1)}" r="${s.mine ? 3.6 : 2.2}" class="tr-dot ${cls}"><title>${esc(tip)}</title></circle>`;
      }
    }
    const hasMine = pts.some((p) => p.mine);
    const mineUsers = [...new Set(pts.filter((p) => p.mine).map((p) => p.u))];
    const rivalUsers = [...new Set(pts.filter((p) => !p.mine).map((p) => p.u))];
    return `<svg viewBox="0 0 ${W} ${H}" class="tr-svg">${grid}${paths}${dots}</svg>` +
      `<div class="tr-legend">${hasMine ? `<span><i class="sw mine"></i>本队（${esc(mineUsers.join(" / "))}，每次提交）</span>` : ""}<span><i class="sw rival"></i>对手（排行榜前 30 名快照，${rivalUsers.length} 人，随刷新累积）</span><span class="tr-xhint">横轴按提交次序等间距 · 悬停看用户名/时间/状态</span></div>`;
  }

  /* ---------- 交互 ---------- */
  $("#filters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-filter]");
    if (!btn) return;
    state.filter = btn.dataset.filter;
    $("#filters").querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c === btn));
    renderGrid();
  });

  $("#sort").addEventListener("change", (e) => {
    state.sort = e.target.value;
    renderGrid();
  });

  $("#detail-close").addEventListener("click", () => {
    state.selected = null;
    renderGrid();
    renderDetail();
  });

  /* 攻坚榜：切换排序键（可回收加权分 / 性价比 / 单题差距 / 名次） */
  const attackSortEl = $("#attack-sort");
  if (attackSortEl) {
    attackSortEl.addEventListener("change", (e) => {
      state.attackSort = e.target.value;
      renderAttack();
    });
  }

  /* 攻坚榜行 → 跳到该题的测试点明细 */
  const attackBody = $("#attack-body");
  if (attackBody) {
    attackBody.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-id]");
      if (!tr) return;
      select(Number(tr.dataset.id));
      const detail = $("#detail");
      if (detail && !detail.hidden) detail.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  const tdClose = $("#td-close");
  if (tdClose) tdClose.addEventListener("click", () => selectTeam(state.team));

  /* 「复制地址」：给智能体入口 ai.md 的绝对地址 */
  const btnCopy = $("#btn-copy-ai");
  if (btnCopy) {
    btnCopy.addEventListener("click", async () => {
      const url = new URL(AI_DOC, location.href).href;
      try {
        await navigator.clipboard.writeText(url);
        btnCopy.textContent = "已复制";
      } catch (err) {
        window.prompt("复制这个地址给智能体：", url);
      }
      setTimeout(() => (btnCopy.textContent = "复制地址"), 1600);
    });
  }

  function setStatus(text) {
    if (statusEl) statusEl.innerHTML = text;
  }

  async function loadData(manual) {
    if (manual) {
      btnRefresh.disabled = true;
      setStatus("正在拉取最新数据…");
    }
    try {
      const res = await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.data = await res.json();
      state.loadedAt = Date.now();
      renderHeader();
      renderGrid();
      renderDetail();
      const t = new Date(state.loadedAt);
      const p = (n) => String(n).padStart(2, "0");
      const gen = (state.data.meta || {}).generated_at;
      const age = dataAgeMin();
      const fresh = gen
        ? `　·　数据抓取于 ${cstLabel(gen)}（${ago(cstMs(gen))}）${age !== null && age > STALE_MIN ? " ⚠ 偏旧" : ""}`
        : "";
      // 抓取进行中不覆盖「已通知 VPS…」这类提示
      if (manual || !state.triggering) {
        setStatus(`页面于 ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())} 重读 data.json${fresh}　·　每分钟自动重读`);
      }
    } catch (err) {
      setStatus(`拉取失败：${esc(err.message)}（保留上次数据）`);
    } finally {
      if (manual) btnRefresh.disabled = false;
    }
  }

  btnRefresh.addEventListener("click", () => loadData(true));

  /* ---------- 按需抓取（点按钮 → VPS 本地 systemd 跑一次 → 本页自动换新数据） ----------
   * 页面是纯静态，但同源下可以 POST /ict-dashboard/api/refresh；
   * 后端只负责触发固定的 systemd 服务，不接收任意命令。
   * 触发后本页轮询 data.json，一旦 generated_at 变新就自动重渲染。
   */
  const POLL_MS = 8000;
  const POLL_BUDGET_MS = 4 * 60 * 1000;
  let pollTimer = null;

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function genAt(d) {
    return ((d || state.data || {}).meta || {}).generated_at || "";
  }

  function pollForUpdate(prevGen) {
    stopPolling();
    const deadline = Date.now() + POLL_BUDGET_MS;
    pollTimer = setInterval(async () => {
      if (Date.now() > deadline) {
        stopPolling();
        state.triggering = false;
        if (btnFetch) btnFetch.disabled = false;
        setStatus(
          `没等到新数据（抓取可能还在跑）。过一会儿点「重读」即可，或在 VPS 上执行 <code>systemctl start ict-dashboard-fetch.service</code>`
        );
        return;
      }
      try {
        const res = await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) return;
        const d = await res.json();
        const g = genAt(d);
        if (g && g !== prevGen) {
          stopPolling();
          state.data = d;
          state.loadedAt = Date.now();
          renderHeader();
          renderGrid();
          renderDetail();
          if (btnFetch) btnFetch.disabled = false;
          state.triggering = false;
          setStatus(`✅ 已更新：数据抓取于 ${cstLabel(g)}（${ago(cstMs(g))}）`);
        }
      } catch (err) {
        /* 网络抖动，下一轮再试 */
      }
    }, POLL_MS);
  }

  async function triggerFetch() {
    const prev = genAt();
    state.triggering = true;
    if (btnFetch) btnFetch.disabled = true;
    setStatus("已通知 VPS 抓取，等待新数据…");
    try {
      const res = await fetch(REFRESH_API, { method: "POST", cache: "no-store" });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      pollForUpdate(prev);
    } catch (err) {
      state.triggering = false;
      if (btnFetch) btnFetch.disabled = false;
      setStatus(`触发失败：${esc(err.message)}`);
    }
  }

  if (btnFetch) btnFetch.addEventListener("click", triggerFetch);


  /* chrome 时钟 */
  function tick() {
    const el = $("#chrome-clock");
    if (!el) return;
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    el.textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  /* 自动刷新：每分钟（与 VPS 抓取节奏一致），页面隐藏时跳过，回前台补拉 */
  const RELOAD_MS = 60 * 1000;
  setInterval(() => {
    if (!document.hidden) loadData(false);
  }, RELOAD_MS);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - state.loadedAt > RELOAD_MS) loadData(false);
  });

  tick();
  setInterval(tick, 1000);
  loadData(false);
})();

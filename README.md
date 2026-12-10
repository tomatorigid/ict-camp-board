# ict-camp-board

第十一届华为 ICT 大赛 · 昇腾 AI 算子开发赛道（决赛）参赛队 **哦不对一一哦对的对的** 的提交看板。

静态页，纯前端渲染，无第三方依赖。人看页面，机器读 `ai.md`。

- 线上：<https://www.fuling.dns.army/ict-dashboard/>
- 机器入口：<https://www.fuling.dns.army/ict-dashboard/ai.md>（Markdown，给智能体直接读）
- 全量数据：<https://www.fuling.dns.army/ict-dashboard/data.json>

## 两份产物：给人看 vs 给机器读

| 产物 | 给谁 | 内容 |
|------|------|------|
| `index.html` + `assets/` | 人 | 卡片、攻坚榜、前十逐题对比、测试点明细、提交趋势 |
| `ai.md` | 智能体 | 口径公式、本队状态、攻坚优先级、每题明细、前十逐题三张矩阵、操作指引 |
| `data.json` | 两者 | 全量原始数据（页面渲染 + 程序解析） |

`ai.md` 由 `fetch_data.py` 每次抓取覆盖，和页面**同一份口径**（同一批 `fetch_data.py` 计算），
不会出现「页面一套数、文档另一套数」。页面右下角「给智能体 / AI」条给出入口和一句话说明。

## 得分口径（页面与 ai.md 共用）

官方 `scoring_rule = difficulty_weighted`，计分规则表（[昇腾 AI 算子开发赛道评分机制详解](https://e.huawei.com/cn/talent/news/#/details?consultationId=5762)）
四项：单题基础分 100 → 难度系数加权 → 单题第一名额外奖励 → 各题最终得分求和。落到式子上：

```
赛题最终得分   = 基础分 × 难度系数 + 赛题第一名奖励      （官方原式）
总榜分        = Σ(单题分 × 得分倍率) + 单题第一名加分
得分倍率       = 难 ×3 / 中 ×2 / 易 ×1
第一名加分     = 难 +30 / 中 +20 / 易 +10   （只有该题第 1 名拿得到，非第1名无）
单题差距 gap   = 本队分 − 本题第一名分      （负数 = 落后）
加权差距       = gap × 倍率                 （现在差多少，总榜口径）
追回分         = |加权差距| + 第一名加分      （把这题做到第 1 能补回多少；是上界）
性价比         = 追回分 ÷ 需要超越的队伍数
```

「加权差距」和「追回分」是同一个差距的两种口径，别混：**加权差距是现在差多少（负数），
追回分是这题做到第 1 能补回多少（正数）**，两者只差一个第一名加分。以 PadV3Grad 为例：
我们 55.66、第①名 84.51 → 差 −28.85，×3 = 加权 −86.55；做到第①再拿 +30 加分 → 追回 116.55。

这些系数不是猜的：`fetch_data.py` 会把赛事前十每队的 `Σ(单题分 × 倍率) + 加分` 与官方总榜分
逐队对账，结果一致（页面「对账」一行显示 `calc + bonus = 总榜分 ✓`）。2026-12-09 实测 10 队全部 +0.00；
另用同一时刻快照对 18 支 10 题全在前 100 的队伍验证，残差 100% 等于「拿第 1 的题 × 10×倍率」。

## 页面显示什么

每道题一行卡片，取自 CANNJudge 公开排名接口里本队的记录：

| 字段 | 来源 |
|------|------|
| 最新提交者 | 排名接口的 `submitter.nickname` |
| 提交时间 | `create_time`，接口返回 UTC，页面统一换算成北京时间（UTC+8） |
| 分数 | `score`（单题 0–100 分） |
| 状态 | `status`（如 `Pass`），未提交的题显示"未提交" |
| **与本题第一名差距** | 本题 ranking 第 1 行（`rows[0]`）与本队行相减，同时给出 ×倍率 后的加权差距 |
| 单个测试点用时 | `result[].time`（微秒），与 `testcases[].tbest`（全场最佳）对照 |
| 排名 | `rank` |

隐藏测试点（`testcase_status = Hidden`）在接口里不含用时，页面用灰色格子表示，不做估算。

分数、状态、用时**一律以 CANNJudge 测试界面为准**；本页面只是同一份公开数据的可视化，若与界面不一致，以界面为准并在仓库提 issue。

## 攻坚性价比排行

首屏下方的墨色区块。**排序键 = 追回分**（`|加权差距| + 第一名加分`），
即「把这题做到第一，总榜上能补回多少分」；并列时看原始差距。

可切换排序：

| 排序 | 含义 |
|------|------|
| 追回分 ↓（默认） | 补回最多优先 |
| 性价比 ↓ | 追回分 ÷ 需要超越的队伍数，对手少的题优先 |
| 单题差距 ↓ | 分差最大（落后最多）优先 |
| 我方名次 ↑ | 只要名次靠前、容易守住/反超的优先 |

列含义：`我队`/`第①名` 是双方该题得分，`单题差距` 负数是落后，`加权差距` 已乘倍率（= 现在差多少），
`追回分` = |加权差距| + 第一名加分（= 做到第①能补回多少），`我方名次` 来自该题排行榜，`需超越` = 我方名次 − 1。
点任意一行跳到该题的测试点明细。

> 各题的第一名是**不同队伍**，所以「合计追回」不等于追平总榜第 1 队的分数——
> 与第 1 队的总分差单独显示在榜单里。两者别混用。

## 赛事前十 · 逐题对比

点榜单里前十的任意一行（或搜索命中的前十），展开该队 10 道题的得分：

- 左边 `他们 / 名次`，右边 `我们 / 名次`，再给 `差距`（他们 − 我们）与 `加权差距`；
- 表头一行是对账：`总分 = Σ单题×倍率 + 第一名加分`，并标 ✓ 或 ≠；
- 点表格任意一行跳到该题测试点明细。

数据取自 `data.json` 的 `board.top_detail`。只有赛事前十有逐题明细（每题只抓前 100 名，
前十队必然在内；若某队掉出某题前 100，该题显示 `—` 并回退到按队名检索）。

## 队伍总排名 · 赛事前十 · 搜队名

页头第一个数字块是**本队总排名**（如 `#27 / 928 支`），下面常驻两块：

- **赛事排名 · 前十**：官方「赛事排名」的第 1–10 名，显示名次、队名、总分、**与我们的总分差**、通过/尝试题数；
- **查找其他队伍**：输入队名关键字即列出所有匹配队伍的名次与总分（本队一行高亮并标「本队」）。

数据来自 `GET https://cannjudge.cn/api/submissions/contest/<contest_id>/stats`。这个接口匿名可用，一次返回**全部有提交的队伍**（目前 928 支），每行是
`{team.team_name, score(总分), passCount, attemptCount, submissionCount}`。
接口本身不排序，`fetch_data.py` 按 **总分降序** 排序后写入 `data.json` 的 `board` 段；总分并列时依次比通过题数多、提交次数少、队名字典序，保证每次抓取的顺序稳定（否则名次会莫名跳动）。

## data.json 结构

| 段 | 说明 |
|----|------|
| `meta` | 抓取时间、队伍、赛事、批次、来源 |
| `summary` | 单题分合计、加权合计、通过数 |
| `gap_model` | 差距口径的倍数/加分表与公式文本（页面直接展示这份） |
| `attack` | 攻坚性价比榜（已按可回收分排序，含 `recover` / `eff` / `teams_between`） |
| `problems[]` | 每题一行：分数、名次、测试点、`vs_top1`（与本题第一名的差距）、`history` |
| `board.me` | 本队 `{rank, name, score, pass, attempts, submissions}` |
| `board.top` | 前十行，格式 `[名次, 队名, 总分, 通过题数, 尝试题数, 提交次数]` |
| `board.teams` | 全部队伍，同上前十行格式 |
| `board.top_detail` | 前十各队的逐题得分：`{rank, name, score, calc, bonus, check, vs_me, problems[]}` |

## 提交趋势折线图

点开任意题目卡片，明细块下方有一条折线图：

- **横轴**：提交次序（每次提交占一个等间距槽位），刻度上标该位置的提交日期（北京时间）
- **纵轴**：默认"可见测试点平均用时"（μs，越低越好），可切到"排行榜分数"（越高越好）
- **本队**（蓝线）：历次提交，点色区分状态（蓝=Pass，黑=其他）；两条来源合并去重：
  - `problems[].history.mine` — 登录账号（tomatorigid）的全量提交历史，能一次拿全
  - `problems[].history.team` — 本队排行榜行的**增量快照**，用来补上队友账号（如 everclover）的提交；每刷新一次多一个点
- **对手**（灰点）：排行榜前 30 名的快照，每次刷新只追加新的 submission，不重复；由 `problems[].history.rivals` 提供

> 切到"分数"时只画对手：CANNJudge 只对排行榜上**最新一次**提交给分数，历史提交详情里没有分数字段，所以本队历史折线只在"平均用时"下有数据。

历史数据是**增量累积**的：CANNJudge 的提交列表接口只对本人开放（匿名 401、查他人 403），所以本队历史靠带登录态抓取（`/api/submissions/user/<uid>`）；队友的历史只能靠每次刷新时抓本队排行榜行（`history.team`）慢慢积累，对手历史靠对排行榜做快照。第一次运行后折线是空的，随着刷新逐渐变长。

> 单位统一为 **μs**：排行榜接口返回的 `time`/`tbest` 是 ms，`fetch_data.py` 里的 `us_of()` 会乘 1000 转成 μs，历史快照（`history.*.a`）同样存 μs，所以图上只有一条纵轴。

## 数据怎么刷新（每 1 分钟）

线上由 HK VPS 的 systemd 定时任务驱动，**每分钟**跑一次 `fetch_data.py`：

```bash
systemctl list-timers ict-dashboard-fetch.timer   # 看上次/下次
systemctl start ict-dashboard-fetch.service       # 立刻跑一次（页面「立即抓取」也是这个）
journalctl -u ict-dashboard-fetch.service -n 30   # 看日志
```

一次完整抓取约 20 秒（10 题各 2 个请求 + 总榜 + 登录态历史），
`flock -n` 保证上轮没跑完就跳过这轮，不会堆积。

页面侧每分钟重读一次 `data.json`；`data.json`/`ai.md` 在 nginx 里设了 `no-store`，
抓取完刷新即见新数。数据超过 10 分钟没更新，页头会标「数据已滞后」。

- **按需抓取**：页面「立即抓取」按钮 → `POST /ict-dashboard/api/refresh` → 触发同一个 systemd 服务（20 秒冷却），页面轮询到 `generated_at` 变新会自动换数据。

本地手动跑（会覆盖 `data.json` 与 `ai.md`）：

```bash
cd site && python fetch_data.py              # 需要能连 cannjudge.cn
python fetch_data.py --check                 # 只打印摘要，不写文件
python fetch_data.py --no-history            # 跳过历史采集（更快）
```

`fetch_data.py` 默认只访问公开接口，不需要 token：

```
GET https://cannjudge.cn/api/problems/contest/<contest_id>
GET https://cannjudge.cn/api/problems/<problem_id>/ranking?page=1&size=100   # 每题前 100 名
GET https://cannjudge.cn/api/submissions/contest/<contest_id>/stats          # 全部队伍总榜
```

队伍名、赛事 ID 写在脚本顶部的 `TEAM` / `BATCHES` 常量里。

### 本队历史需要登录态

对手快照匿名就能抓，**本队历史需要登录态**。任选一种提供：

| 方式 | 说明 |
|------|------|
| 环境变量 `CANNJUDGE_COOKIE` | 一条 `name=value; name2=value2` 的会话 Cookie |
| 同目录 `.cannjudge_cookie` 文件 | 同上，一行（VPS 上就是这个方式，文件不入库） |
| `CANNJUDGE_ACCOUNT` + `CANNJUDGE_PASSWORD` | 邮箱 + 密码，脚本会用验证码（内联 SVG，明文可解）自动登录 |

拿不到登录态时保留旧历史，不影响其余数据。

## 目录

```
index.html              页面骨架
assets/style.css        样式
assets/app.js           渲染逻辑（卡片 / 攻坚榜 / 前十对比 / 测试点明细 / 趋势）
data.json               数据快照，由 fetch_data.py 生成
ai.md                   给智能体的 Markdown 摘要，由 fetch_data.py 生成
fetch_data.py           抓取脚本（生成上面两个文件）
publish.ps1             把本目录发布到镜像仓库
ci/refresh.yml          GitHub Actions 兜底抓取（VPS 故障时的备用链路）
```

## 维护提示

- 题目难度与名称取自题目接口；难度系数用于得分倍率（难题 ×3、中题 ×2、易题 ×1）。
- 若赛事题号或 `contest_id` 变化，改 `fetch_data.py` 顶部 `BATCHES` 即可，页面不用动。
- 改口径（倍率/加分）只改 `fetch_data.py` 的 `FIRST_BONUS` 与 `vs_top1_of()`，
  页面与 `ai.md` 都从 `data.json` 的 `gap_model` 读，不会各算各的。
- 页面不写入任何账号信息，抓取的是公开数据。

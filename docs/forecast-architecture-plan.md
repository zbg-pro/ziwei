# BTC 预测台：架构梳理与迭代计划

> 状态：进行中 · 建立于 2026-12-24 · 关联代码 `forecast/`、`public/forecast.*`、`tools/*forecast*`

---

## 0. 一句话目标

把 `/forecast` 从"能跑的实验脚本集合"变成**边界清晰、可测可扩展的预测子系统**：
- 它只负责 BTC 预测这一件事，和紫微台（`/`、`/pro`）**互不侵入**；
- 每个模块只依赖它下面那一层，改一处不会连带崩别处；
- 每一步改动都有回归测试和 git tag，可回退。

---

## 1. 边界：两个系统、一条装配线

```
┌──────────────── 紫微台（既有，本次不动） ────────────────┐
│ server.mjs（排盘/八字/六爻/测字/专业版 API）              │
│ tools/pro-*.mjs、data-pro/、data/year-*.jsonl.zst         │
│ public/{index,pro}.html + app.js + pro.js                 │
└───────────────────────▲──────────────────────────────────┘
                        │ 只允许在"装配层"互相认识（≤40 行）
┌───────────────────────┴──────────────────────────────────┐
│              BTC 预测台（本次重构范围）                   │
│ forecast/（后端）  public/forecast.*（前端）              │
│ data/forecast.db（独立库）                                │
└──────────────────────────────────────────────────────────┘
```

**硬规则（由 `forecast/arch.test.mjs` 自动检查）**
1. `forecast/**` 不得 import `server.mjs`、`tools/pro-*`、`tools/ziwei*`、`public/*`（`iztro` / `lunar-javascript` / `iching-shifa` 是共用第三方排盘库，术数三条自用不算侵入）；
2. 紫微台代码不得 import `forecast/` 内部模块，只能经装配层（`server.mjs` 里那一段）；
3. 预测台不得读写 `data-pro/`、`data/year-*.jsonl.zst`（那是紫微数据集）；
4. 预测台自己的库只有 `data/forecast.db`（含 `data/backups/`）。

**装配层现状**：`server.mjs` 第 ~1435–1472 行（动态 import + `new Engine` + `createRoutes`）+ 一条 `/forecast` 页面路由 + `fcEngine.start()`。
目标：把这段收敛成 `forecast/app.mjs` 的 `mountForecast({ dataDir })`，`server.mjs` 只留三行调用。

---

## 2. 现状问题（为什么要重构）

| 问题 | 表现 |
|---|---|
| 装配逻辑散在 `server.mjs` | 启动、tick、路由、备份、页面五件事在 2000 行文件里隔着几百行 |
| `engine.mjs` 964 行做四件事 | 调度（tick）+ 抓行情 + 预测编排 + 统计/结论/推送，任一改动都得读全文件 |
| 前端单文件 1472 行 | 渲染、图表、交互、口径词典混在一起，改样式容易碰坏逻辑 |
| 口径 bug 藏在深处 | 例：抛硬币基线的方向被幅度门限吃掉（已在 A1 修） |
| 没有架构自检 | 谁 import 谁没人管，边界靠自觉 |

---

## 3. 目标架构（四层，单向依赖）

```
forecast/
├── app.mjs              # 装配：数据库/引擎/路由/调度/页面，只被 server.mjs 调用
├── routes.mjs           # HTTP 层：解析参数 → 调 service → 返回 JSON（不含业务）
├── service/
│   ├── engine.mjs       # 调度编排：tick、结算、推送（不再算统计细节）
│   ├── stats.mjs        # 统计口径：命中/edge/bias/CI/校准/多重比较
│   ├── verdict.mjs      # 结论生成（现文件，逻辑保留，只搬位置）
│   └── settle.mjs       # 结算：K 线对齐、平盘带、suspicious 判定
├── domain/
│   ├── models.mjs       # 12 条方法（纯函数）
│   ├── divine.mjs       # 术数三条（纯函数）
│   └── statmath.mjs     # Wilson / 块自助 / BH / McNemar
├── infra/
│   ├── db.mjs           # 打开库、迁移、CRUD
│   ├── sources.mjs      # 三家交易所抓取 + 健康度
│   └── backup.mjs       # 备份/恢复
└── test.mjs + arch.test.mjs
```

前端：
```
public/forecast/
├── index.html
├── core.js       # 状态、API、格式化、口径词典
├── charts.js     # 折线/柱状/覆盖条（纯渲染函数）
├── views/        # 每张卡一个 render 函数（verdict/rank/money/series/pulse/gloss）
└── styles.css
```
（分步迁移，先拆 `core.js` 与 `views/rank.js`，其它照旧。）

---

## 4. 模块契约（节选）

| 模块 | 输入 | 输出 | 禁止 |
|---|---|---|---|
| `domain/models.mjs` | K 线数组 + interval | `[{model,pct,p,dir,features}]` | 不碰 DB、不联网、不看未来数据 |
| `domain/statmath.mjs` | 数字数组 | 区间/p/q | 不 import 任何其它 forecast 模块 |
| `infra/sources.mjs` | 交易所名/周期/limit | 统一 K 线 | 不写库 |
| `service/stats.mjs` | rows + options | 排行/覆盖/校准数据 | 不读文件、不发 HTTP |
| `service/verdict.mjs` | db + horizon + ts | 结论对象 | 不渲染、不推送 |
| `routes.mjs` | req/url | JSON | 不算统计、不写业务规则 |

---

## 5. 测试策略

| 层 | 方式 | 现有/待补 |
|---|---|---|
| domain | 纯函数断言（固定输入→固定输出） | 已有 12 条模型一致性测试 |
| statmath | 数学性质断言（块自助⊃Wilson、BH 单调） | 已有 2 组，待补 BH 边界 |
| service/stats | 造干净临时库断言口径 | 已有：基线/同批基线/概率口径/配对 |
| service/verdict | 五态 + 门槛 + 文案 | 已有 18 组 |
| infra | 抓取解析、盘口缺列、超时回退 | 部分，待补 |
| **架构** | import 图扫描（新增） | **本次新增** |
| 端到端 | `tools/smoke.mjs` + 页面截图核对 | 已有 |

---

## 6. 迭代计划

每步固定动作：**改代码 → 跑相关回归（含受影响间接逻辑）→ 截图/接口核对 → git commit + tag → 记录到本文件**。

### A 档：先修"不准"（不新增功能，只纠正错误）

| 步 | 内容 | 验收 | 影响面 |
|---|---|---|---|
| A1 | 抛硬币基线的方向被幅度门限吃掉（pct=0 → 判 flat），34% 时段变成看平，基线不可比 | `coin` 在 live 口径弃权率 = 0；同批基线数值随之重算 | `models.mjs` prepareRows、排行表数字 |
| A2 | 80% 区间是静态 ±0.5×ATR，实测覆盖 62–83%；改为按各模型历史残差分位定宽 | 各模型覆盖率回到 75–85%；页面标出"实测覆盖"与"名义 80%" | `models.mjs`、`engine` 生成端 |
| A3 | 窗口标签失真："最近 90 天"实际只有 18 天数据 | 标签改为"窗口 90 天（实际数据 18 天）" | 页面文案 + stats 返回 `dataSpanDays` |
| A4 | 日线 n<30 仍显示命中率百分比 | n<30 只显示"样本不足 n/120" | `public/forecast.js` |
| A5 | 多源交叉校验名存实亡（gate/bitfinex 停更 36h） | 页面标"单源运行"；`suspicious` 判定改用主源+容差 | `sources.mjs`、`settle` |
| A6 | 八字 12 笔命中 16.7%（疑似符号反指） | 用 12 笔样本做符号一致性检验，输出"可能反指"结论（不下定论） | `service/verdict` 附注 |

### B 档：补主流能力（决定业务价值）

| 步 | 内容 | 验收 |
|---|---|---|
| B1 | **市场隐含概率基准**（Deribit 期权 delta 或 Polymarket 日涨跌价），成为第 13 条对照 | 排行里出现"市场线"，edge 用"是否跑赢市场"重算 |
| B2 | 新特征：funding rate / 基差 / 未平仓（Binance 公开接口） | 消融报告显示是否有增益 |
| B3 | 纸面账本：下一根开盘成交、扣手续费+滑点、净值与最大回撤 | 页面"能不能赚钱"改成账本曲线 |
| B4 | 结算来源声明（主源/时点/分歧处理） | 页面与推送都写明 |

### C 档：体验与表达

| 步 | 内容 |
|---|---|
| C1 | 手机适配：菜单折叠、表格默认 6 列 + 展开全部 |
| C2 | 运维按钮收进"运维"区，阅读动线只留结论→证据 |
| C3 | 结论卡一键复制 + 导出本期 PNG |
| C4 | 本期状态条（跑没跑/数据齐不齐/结论是否达标） |
| C5 | 前端拆模块（core/charts/views） |

---

## 7. 数据与迁移

- 预测库只有 `data/forecast.db`，改动一律走 `db.mjs` 的迁移函数（`ALTER TABLE` 包在 try/catch，幂等）。
- 新增字段只增不减；删除字段先停写一个版本，再删。
- 任何统计口径变化，都在 `scores` 里保留原值，另起字段，禁止原地改写历史（否则历史结论不可复现）。

## 8. 风险与回滚

| 风险 | 处置 |
|---|---|
| 改口径后历史结论与页面不一致 | 每步 tag；`verdicts` 表存 `codeVer`，可追溯到哪版口径生成 |
| 装配层搬迁导致预测台启动失败 | 保留 `server.mjs` 原装配段直到新 `app.mjs` 跑通一轮 tick 再删 |
| 误碰紫微台 | 架构测试 + `git diff --stat` 只允许 `forecast/`、`public/forecast*`、`tools/*forecast*` |
| 样本被污染 | 口径修正只在"统计层"生效，不重写 `forecasts`/`scores` 原始行 |

---

## 9. 进度记录

| 日期 | 步骤 | commit / tag | 说明 |
|---|---|---|---|
| 2026-12-24 | 计划建立 | — | 本文档 |
| 2026-12-24 | 架构自检 | `b078896` / tag `fc-arch-guard` | `forecast/arch.test.mjs`（`npm run test:arch`）：预测台不许引用紫微台代码/数据集/接口，紫微台不许越界 import 预测台内部 |
| 2026-12-24 | A1 | `b078896` / tag `fc-a1-coin` | 抛硬币基线 pct 改为 null、只赌方向；历史 104 行用 `tools/repair-coin.mjs` 确定性重算（已备份）。修复后 coin 56 个可判时段、命中 67.9%、edge +8.9pt |
| 2026-12-24 | A2 | `faa8872` / tag `fc-a2-interval` | 80% 区间改按各模型历史残差 80 分位定宽（1h 实测半宽 0.83–1.45%，原来固定 0.75×ATR≈0.5%）；无 ≥30 条历史则退回 ATR；features 落 `half/halfFrom` |
| 2026-12-24 | A3+A4 | `facc21a` / tag `fc-a3-a4-label` | stats 增 `dataSpanDays`（窗口 90 天但库里只有 26.1 天）；日线 dirN<30 不再显示命中率百分比，改"样本不足 n/120 天" |
| 2026-12-24 | A5+A6 | `c74016b` / tag `fc-a5-a6-sources` | health 增 `lagMin`/`sources`（单源运行明示）；落后阈值按周期分开；stats 增 `invHitRate`，命中率≤40% 且 n≥10 时提示"↺ 反指" |
| 2026-12-24 | B1 | `963515c` / tag `fc-b1-market` | 新增"市场线"对照：期现溢价 + 资金费率 + 散户多空比 → 方向（不报幅度）。原计划 Deribit/Promarket 实测不可达（curl 000），改为代理线并在页面/词典标注"不是期权隐含概率"；表 `market_snap`、单测 9 组 |
| 2026-12-24 | B3 | `e9d0cf1` / tag `fc-b3-ledger` | 纸面账本：最大回撤 / 最长连亏 / 盈亏比 / 三档成本敏感性（0.1/0.2/0.3%），页面③新增账本表 + 净值图成本切换；顺带修版本分布口径 bug。实测 0.2% 成本下只有抛硬币为正 |
| 2026-12-24 | B2 | 见 tag `fc-b2-mktfeat` | 市场特征进逻辑回归：`fundZ`（资金费率 48h Z）、`lsrZ`（多空比 48h Z）、`oiChg`（持仓量 6h 变化%）。`tools/backfill-market.mjs` 回填 498 条小时快照（20.8 天）；覆盖率 <60% 自动退回纯 K 线特征。**A/B 结论：无增益 → 默认关闭**（见下） |
| 2026-12-24 | B3 补 | 同上 | ③ 纸面账本顶部加"一句话结论"条：真实成本 0.2% 下几条为正、最好/最差、与抛硬币对照、样本够不够，全部由数据算，缺数据就说缺 |
| 2026-12-24 | B4 | `538d6ef` / tag `fc-b4-source` | 结算来源声明：新增 `settlement.mjs`（纯函数），`scores` 增 `source_exchange/source_close_ts/source_meta`（幂等 `ALTER TABLE`，旧行保持 NULL，读取时按 `legacy` 声明还原，不改写历史）；主源 binance 收盘价 + 目标收线/写入时点；有第二源时最大价差 > 0.5% 标数据可疑、不计成绩；不足两源明示单源运行、不做分歧判定。结论正文/证据、每日飞书推送、`/api/fc/status`（`yesterdaySettlement`/`hourLastSettlement`）、`/api/fc/health`（`settlement`）、页面「上期结算」与「运行脉动」均写明；独立单测 9 组断言，实测真实库迁移后接口返回完整声明 |
| 2026-12-24 | C1 | `e4a8b71` / tag `fc-c1-mobile` | 手机适配：窄屏（≤980px）侧栏折叠为「☰ 菜单」按钮，点导航项自动收起；宽表（>6 列）窄屏默认只显示前 6 列，带「展开全部 N 列 / 收起」切换，桌面端不受影响 |
| 2026-12-24 | C2 | `31d46c1` / tag `fc-c2-ops` | 运维收纳：立即预测/立即结算/抓一次行情、飞书推送、备份与恢复统一收进「运维」折叠区，阅读主流程只保留周期/口径筛选与证据 |
| 2026-12-24 | C3 | `43c8698` / tag `fc-c3-export` | 结论卡新增「复制本期结论」（纯文本拼装 + 剪贴板，带降级）与「导出本期 PNG」（canvas 离屏绘制，不引外部库），附操作结果提示 |
| 2026-12-24 | C4 | `8c33871` / tag `fc-c4-status` | 页面顶部新增本期状态条：调度心跳（正常/略慢/可能停了）、数据完整性（到期未结/单源运行/多源校验）、结论状态（复用 VD_LABEL），与结论卡联动刷新 |
| 2026-12-24 | C5 | `73fff52` / tag `fc-c5-modules` | 前端拆模块第一步：抽出 `public/forecast/core.js`（元数据/状态/格式化/接口/表格/提示）与 `public/forecast/views/rank.js`（成绩排行视图），入口改为 ES module；`server.mjs` 静态路由支持 `/forecast/**/*.js`；其余视图留待后续继续拆 |
| 2026-12-24 | D1 | `e08a10a` / tag `fc-d1-sancai` | 三才术数 v2：新增 `forecast/sancai.mjs`（天时=原六爻/八字/紫微/测字时间盘；地利=MA20 位置+5 根动量，ATR 归一；人和=期现溢价/多空比/资金费率 z 值，只用 `ts<targetTs` 快照）；三才权重 0.5/0.25/0.25，人和缺失时 0.6/0.4；`features.divine.sancai` 落三段明细与原始分量；新增单测 8 组；真实库 1h/1d 抽检明细正常，历史行未改写 |
| 2026-12-24 | D2 | `0992e5e` / tag `fc-d2-eval` | 数据与评估升级：① `sources.mjs` 新增可达的 OKX 现货源（`1Dutc` 日线 UTC 对齐），默认作为第二校验源并写入 `scores.actual_okx` 与 `source_meta`；② 新增 `forecast/candle-backfill.mjs` + `tools/backfill-candles.mjs`（分页、幂等、空页跳过），实测回填 1h 365 天 8760 根、1d 730 天 730 根；③ 1h 保留期 90→400 天，内存载入 1h 2000 根/1d 500 根；④ 新增强基线 `persist`（跟上一根方向）进成绩单与 `baselines.mjs`（持续性/EWMA 波动率/区间基准），`features.ewmaVol` 落统计模型；⑤ 账本与净值图改「目标 K 线开盘进→收盘出」，额外扣往返滑点 0.05%，`scores.actual_open` 新字段记录（旧行回退 close-to-close 并标 `execFallbackN`/`execBasis`）；⑥ 校准接口补 Brier 分解（reliability/resolution/uncertainty/箱内方差与协方差，恒等式自检），页面文案同步成交口径；新增单测 22 组；真实库接口核对统计/校准字段正常，历史 `forecasts/scores` 未改写 |
| 2026-12-24 | D3 | `e8925ca` / tag `fc-d3-lite` | 剥洋葱简洁版 `/forecast/lite`：新增 `public/forecast-lite.html` + `public/forecast-lite.js`，只复用现有 `/api/fc/verdict`、`/api/fc/stats`、`/api/fc/status`；L0 一句话结论（本期未收盘给当前押注分布 + 上一期结论小字）→ L1 三条依据（本期怎么押 / 核心组样本与净收益 / 数据跨度与上一期结算）→ L2 仅核心组+基线对照（术数与观察席折叠在 details）→ L3 推演过程（结论全文、全方法原始指标、本期逐条预测、口径与版本）+ 旧版 `/forecast` 入口；手机优先单列布局；`server.mjs` 新增路由；smoke 增 1 项共 12 项全过；Chrome headless DOM/移动端截图核对渲染正常；新增静态断言 7 组；旧页未改动 |
| 2026-12-24 | 代码审查修复 | `0d53e95` / tag `fc-review-fix` | 独立审查 D2/D3 后修复：① OKX 回填改 `direction='desc'` 按 `after` 从新到旧回溯 + 页上限 100，补 250 根 mock 与 `truncated` 测试，实测 `1h 5 天 okx` 120 根无漏；② `persist` 统一按 K 线实体方向并让 `engine.stats` 直接调用 `persistDir`，补跳空样本测试；③ 旧行成交只认 `scores.actual_open`，缺失回退 `actual_pct`，不再隐式 JOIN 可变 `candles` 表，补 stats/series/gateSweep/verdict 四接口口径一致测试；④ 旧页成本档位/表头/摘要文案统一为「手续费 + 0.05% 滑点」，删掉"0.1% 零滑点/0.3% 含滑点"旧描述；⑤ `ewmaBand` 不支持 level 显式抛错、`ewmaVol` 补到所有统计特征、校准 ECE 改软标签口径、`verify.mjs` 同步 OKX/开盘、引擎回填后内存立即采纳更长历史；⑥ 简洁版静态断言补字段一致性，smoke 增「预测结论」共 13 项；回归/架构/smoke 全过 |
| 2026-12-24 | D4 | `9a3478b` / tag `fc-d4-sancai-protocol` | 术数预注册与对照：① `sancai.mjs` 冻结 `SANCAI_VERSION='sancai-v1'` 与不可变权重，落库 `features.sancai.version`；② 新增 `forecast/placebo.mjs`（固定种子 20261224、B=2000、保持看涨/看跌次数的方向置换检验）；③ 引擎新增 `divineBoard` + 路由 `GET /api/fc/divine?horizon=&window=`，返回最新一期四条术数的天时/地利/人和明细 + live 审计（仅数带 sancai features 的赛前行，旧版纯时间术数不计入）与 coin/baseZhi/placebo 同批对照，未达门槛明示"仅实验记录、不下强弱结论"；④ `/forecast/lite` L3 新增「术数三才明细」卡片与预注册对照表，最新一期若为旧口径则明确提示下一期起展示；⑤ 单测新增 10 组（冻结/placebo/面板/对照/旧行排除/字段一致），smoke 增「术数三才面板」共 14 项全过；真实库核对接口与 DOM 正常（当前最新一期尚为旧口径、live sancai 样本 0，页面如实提示） |
| 2026-12-24 | D5 | `80aedb9` / tag `fc-d5-layers` | 架构四层拆分：① 新增 `forecast/app.mjs` 作为唯一装配层，`server.mjs` 只动态加载 app.mjs 并调用 `fcApp.routes/start/stop`，不再直接 import db/engine/routes；② 后端按层落目录：`infra/{db,sources,market}.mjs`、`domain/{models,divine,sancai,verdict,ledger,settlement,statmath,placebo,baselines}.mjs`、`service/engine.mjs`、装配 `app.mjs` + HTTP `routes.mjs`；旧路径全部保留 `export *` 兼容 shim，工具/测试/外部脚本 import 不变；engine 改用新分层路径依赖；③ 前端把本期结论/状态条/结算来源/复制导出/loadVerdict 拆到 `public/forecast/views/verdict.js`，`public/forecast.js` 只 import 视图；④ 测试新增「㉒ 四层架构」11 组（分层文件、app 装配、server 只认 app、shim、engine 依赖路径、临时库真初始化、NO_SCHED 校验）与 UI 视图拆分断言；⑤ 回归/架构/smoke 全过；重启后 Chrome headless 核对 `/forecast`（statusBar、vdTitle 正常渲染）与 `/forecast/lite` 正常加载 |
| 2026-12-24 | 页面互通 | `922170d` / tag `fc-crosslink` | 旧 `/forecast` 与 `/forecast/lite` 双向入口互通：旧页右上与侧栏新增「简洁版」入口，简洁版头部与页脚回链旧版；周期通过 `?h=1h|1d` 双向同步（旧页支持 `?h=1h` 也可用 `#h=1h`，切换周期同步更新链接与地址栏；简洁版读取 `?h=1h` 并更新回链）；Chrome headless 核对两端链接/周期状态正确；单测补 3 组断言，全量回归与 smoke 14 项通过 |
| 2026-12-25 | 推送明细 & 人和降级 | `0ffba82` / tag `fc-digest-detail` | 每日日线推送「开考」行后补三条明细：看涨/看跌分别列出具体策略名；不下注逐条给原因（置零基线=永远判平；时辰季节=冷启动/历史同钟点上涨偏离不足 8 点；术数=三才合分未到 ±0.35 表态线并注明人和是否暂缺；市场线=快照不足/合分未过线）；仍不出现英文模型名且总行数 ≤15；修 `marketContext`：当前市场快照抓取失败时保留历史快照供三才「人和」继续计算，市场线（mkt）仍不出场；新增单测 7 组；真实库 `digestText()` 核对输出完整；全量回归/架构/smoke 14 项通过 |
| 2026-12-25 | 术数晋级规则 A | `f3d6cb6` / tag `fc-divine-promotion` | 术数默认仍在实验组；新增 `verdict.promotionOf / tierFor`：某条术数同时满足 live 样本门槛（日线 ≥120 天且跨 ≥90 天；小时线 ≥380 次可判且跨 ≥30 天）、**95%CI 下界 > 50%**、**q < 0.05** 即自动晋级核心组（`tier='core'`、`promoted=true`）；`engine.stats` / `windowFacts` / `divineBoard` / `pairwise(core)` 同步动态分组，未达标在接口返回 `promotion.missing` 缺口；旧版排行与简洁版 L2 自动展示晋级标记与「术数晋级」说明折叠区，旧版口径词典补充「术数晋级核心组（预注册 A 方案）」并解释两个名词；新增 14 组单测（纯规则边界 + 380 行集成晋级 + 页面文案）；全量回归/架构/smoke 14 项通过，真实库核对当前未达标、缺口逐项显示 |
| 2026-12-25 | 简洁版 L1 展示优化 | `c9b3ad1` / tag `fc-lite-l1-polish` | `/forecast/lite` L1 三条依据改结构化展示：① 本期怎么押改短句列表；② 核心组逐条显示「样本状态标签（样本不足/偏少/正常）+ 可判次数 + 命中率/95%CI + 扣成本每笔（两位小数，正绿负红）+ 累计%」，不足 30 次时显示「命中率暂不评」并提示不评强弱；③ 数据与结算拆成键值行（行情跨度/窗口、代码版本/混版标签、来源、校验结果状态标签、上一期目标收线/结算写入），分歧规则收进小字说明；新增 1 组静态断言，回归/架构/smoke 14 项通过，Chrome DOM 核对渲染正常 |
| 2026-12-25 | L1 溢出修复 | `d406abd` / tag `fc-lite-l1-overflow` | 修复 `/forecast/lite` L1「② 核心组最近怎么样」卡片溢出：`.cards` 从固定 3 列改为 `repeat(auto-fit, minmax(250px, 1fr))`（720px 宽时自动 2 列、更宽才 3 列），`.card` / `.ev-item` 加 `min-width: 0`、核心组行改 `flex-wrap: wrap` 且右侧成本不再 `nowrap`；CDP 实测 390/760/900px 下 `scrollWidth === clientWidth` 无横向溢出；回归/smoke 通过 |
| 下一步 | D6 | — | 复盘：等 live 样本达到门槛后评估三才术数各法，再决定保留/归档；整理产品定位与后续数据/模型升级清单。当前 live 样本仍不足，只展示实验记录，不提前下结论 |

### B2 的 A/B 结论（为什么默认关闭）

`node tools/market-features.mjs 500` 在 330 个历史时段上做滚动重放（严格只用目标时刻之前的 K 线与市场快照）：

| 版本 | 下注 | 方向命中 | Brier |
|---|---|---|---|
| 纯 K 线 10 特征 | 174 | 52.3% | 0.2592 |
| + 市场 3 特征 | 182 | 52.7% | 0.2592 |

两版只有 18/330 个时段给出不同方向，命中率差 +0.4pt，Brier 完全一致——都在噪声里。

因此：代码与工具留下，**默认关闭**（`settings.mktFeatures='1'` 或 `FC_MKT_FEATURES=1` 才启用），
等市场快照攒到 3 个月以上（或换特征形式：如 funding 的绝对水平、多空比变化率而非 Z 值）再重跑这张表决定。
`npm run audit` 里第 9 项会持续显示这件事的状态。

---

## 10. D 档开发计划：三才术数 + 剥洋葱新页 + 数据/评估升级

> 目标：在不破坏旧 `/forecast` 看板与历史成绩的前提下，把「术数 = 天时 + 地利 + 人和」做实，
> 再补数据与评估短板，最后提供一套从一句话结论逐层深入的新交互。

| 步骤 | 交付 | 验收标准 |
|---|---|---|
| **D1 三才术数 v2** | 新增 `forecast/sancai.mjs`：天时（divine 原盘/卦）+ 地利（MA20 位置 + 5 根动量）+ 人和（期现溢价/多空比/资金费率 z 值）；四条术数统一走三才合参并落 `features.divine.sancai` | 单测 8 组；全量回归通过；真实库一条预测可看到三段明细；旧 `forecasts/scores` 原样保留 |
| **D2 数据与评估** | 回填 1h 历史（目标 1 年）、增加可用第二现货源、保留更久 1h K 线；强基线（alwaysUp/Down、持续性、EWMA 波动率）；账本改下一根开盘成交 + 滑点；Brier 分解/校准曲线 | 回填脚本幂等；页面/接口无未来数据；新增单测；live/rerun/sim 严格分离 |
| **D3 剥洋葱新页** | 新增 `/forecast/lite`（旧 `/forecast` 不动），复用现有 API：L0 一句话结论 → L1 三条依据 → L2 核心组对照（术数收实验折叠）→ L3 推演过程 + 旧版入口 | 所有数字带人话解释与分子/分母；手机优先；静态断言 + smoke + 截图核对 |
| **D4 术数预注册与对照** | 三才权重与规则冻结；页面显示天时/地利/人和明细；对照基线/时辰季节/随机 placebo；样本不足不结论 | 固定协议写入文档；达到 live 门槛前只展示实验记录；不事后调参 |
| **D5 架构四层拆分** | `forecast/app.mjs` 装配 + `routes.mjs` + `service/*` + `domain/*` + `infra/*`，`server.mjs` 只留少量调用；前端其余视图继续拆 | 已落地（见第 12 节）：`arch.test.mjs` + 全量回归 + smoke + `./start.sh` 启动验证全过 |
| **D6 复盘** | 等 live 样本达到门槛后评估三才术数各法，再决定保留/归档；整理产品定位 | 结论只依据 live 数据；附证据与置信区间 |

### D1 任务分解（先执行）

**Files**
- Create: `forecast/sancai.mjs`（纯函数：`diScore` / `renScore` / `sancaiScore`）
- Modify: `forecast/models.mjs`（术数循环改调 `sancaiScore`，把 `sancai` 明细写入 features）
- Test: `forecast/test.mjs`（新增「⑱ D1 三才术数」单测块）

**口径（预注册）**
- 地利：`0.6 × clamp(dev/ATR/2) + 0.4 × clamp(mom5/ATR/2)`；dev = 收盘相对 MA20 偏离%，mom5 = 最近 1~5 根均收益%；范围 [-1,1]。
- 人和：快照只用 `ts < targetTs`；至少 13 条（12 条参考 + 最新）才计算；`0.40×z(期现溢价) − 0.40×z(多空比) − 0.20×z(资金费率)`，z 夹 [-3,3]；不足则 `available=false`、score=0。
- 合参：人和可用时 `0.50×天时 + 0.25×地利 + 0.25×人和`；缺失时 `0.60×天时 + 0.40×地利`。
- 不承诺幅度：术数仍 `pct=null`；方向仍 `|score|≥0.35` 才表态，`p=clamp(0.5+0.15×score,0.35,0.65)`。
- 说明：本次是正式冻结前优化；**不改写历史 `forecasts/scores`**，每行带 `code_ver` 可区分版本；冻结后若再改规则按 PRD 换模型名。

**测试（TDD）**
1. 上涨/下跌 K 线序列 → 地利方向符号正确，明细含均线与动量说明。
2. 人和：拥挤快照（溢价高 + 多空比高 + 资金费率高）→ 反向偏空；未来快照不影响结果；不足按中性并明示。
3. 三才合参：明细含天时/地利/人和；权重和为 1；人和缺失权重降为 0.6/0.4；同输入同输出。
4. 接入 predictAll：features 带 sancai 明细；仍守概率夹紧、不给幅度。
5. 跑 `node forecast/arch.test.mjs && node forecast/test.mjs`，全绿；真实库抽一条预测核对；提交并打 tag `fc-d1-sancai`。

### D2 任务分解与口径（已落地）

**数据**
- 第二现货源：OKX `BTC-USDT`（本机实测 Coinbase/Kraken/OKX/Bybit 可达，gate/bitfinex 不可达）；`refresh()` 默认抓 OKX 最近 30 根做价差校验，`FC_VERIFY=1` 才附带 gate/bitfinex；失败熔断 30 分钟。日线用 `bar=1Dutc` 保证 UTC 零点对齐。
- 回填：`node tools/backfill-candles.mjs [1h|1d] [天数=365] [exchange=binance]`，按页区间请求 + `upsertCandles` 主键幂等；binance 用 `asc`（startTime/endTime 正向分页），OKX 用 `desc`（`after` 向更早回溯、单页上限 100）；实测 binance 1h 365 天 8760 根、1d 730 天 730 根，OKX 1h 5 天 120 根无漏。
- 保留：1h 清理阈值 90 天 → `CANDLE_RETENTION_DAYS=400` 天；引擎内存从库载入 1h 最多 2000 根、1d 500 根（不增加网络请求；回填后若库里历史更长立即采纳）。

**强基线**
- `persist`：上一根 K 线实体涨（close ≥ open）→ 押涨、实体跌 → 押跌；引擎 `stats` 直接调用 `persistDir`；作为 baseline 行与 `alwaysUp/alwaysDown` 同批同口径计算，不落预测表、不计入 12 条正式方法。
- `baselines.mjs`：`persistDir` / `ewmaVolPct(lambda=0.94,warmup=20)` / `ewmaBand(80% z=1.2816；仅支持 0.8/0.9/0.95，其它显式抛错)`；统计模型 `features.ewmaVol` 落 EWMA 波动率。

**成交账本口径**
- 每笔毛收益：新结算行用目标 K 线「开盘价进 → 收盘价出」：`dirSign × (close/open − 1) × 100%`，只读取 `scores.actual_open/actual_close`；缺 `actual_open` 的旧行回退 `actual_pct`（close-to-close），**不从可变的 `candles` 表补算**（避免历史统计随 K 线清理/重写变化），并在 stats 标 `execN / execFallbackN / execBasis`。
- 额外扣往返滑点 `SLIPPAGE_PCT=0.05%`；三档手续费 0.1/0.2/0.3% 均叠加滑点；`scores.actual_open` 为新字段，历史行不改写。
- 净值曲线（series）与门槛检验（gateSweep）、结论（verdict）统一同一口径。

**校准**
- `/api/fc/calib` 每个模型新增 `brier / reliability / resolution / uncertainty / withinP / withinCov / decompCheck`，满足
  `Brier = reliability − resolution + uncertainty + withinP − 2×withinCov`（软标签平盘 y=0.5 同样成立）。

**测试（TDD）**
1. OKX 字段映射与错误码抛错；legacy 记录读取带出 OKX 源；保留天数 ≥365。
2. 回填分页 3/3/2、不重不漏、重复跑幂等、空页跳过不死循环。
3. 持续性方向、EWMA 波动率对近端冲击抬升、EWMA 区间基准对称、统计特征落 `ewmaVol`。
4. `execRawOf` 方向符号与非法输入返回 null；`costSweep` 叠加滑点。
5. 引擎全流程：OKX 第二源进 `source_meta`、`actual_open/actual_okx` 落库、账本按开盘成交+滑点精确核对、`persist` 入成绩单、Brier 分解恒等式自洽。
6. `node forecast/arch.test.mjs && node forecast/test.mjs` 全绿；`tools/smoke.mjs` 11 项通过；`./start.sh` 重启后接口核对正常；提交并打 tag `fc-d2-eval`。

### D3 任务分解与验收（已落地）

**Files**
- Create: `public/forecast-lite.html`（四层结构 L0/L1/L2/L3 + 响应式 CSS，无外链资源）
- Create: `public/forecast-lite.js`（复用 `/forecast/core.js` 方法元数据；只读 `/api/fc/verdict`、`/api/fc/stats?scope=live`、`/api/fc/status`）
- Modify: `server.mjs`（`GET /forecast/lite` 与 `/forecast/lite.html` 路由）
- Modify: `tools/smoke.mjs`（新增简洁版页面 smoke，共 12 项）
- Test: `forecast/test.mjs`（「⑳ D3 剥洋葱新页」7 组静态断言）

**验收**
- L0 一句话结论：日线/小时线切换；本期未收盘时给"当前押注分布 + 上一期结论"；不伪造结论。
- L1 三条依据：本期怎么押 / 核心组最近可判与扣成本净收益 / 数据跨度与上一期结算来源。
- L2 横向对照：只显示核心组（动量、均值回归、统计组合）+ 基线（置零、抛硬币、全押涨跌、持续性、市场线等）；术数与观察席放进 `<details>` 折叠，不抢结论。
- L3 推演过程：结论全文（本期+上一期）、各方法原始指标、本期逐条预测（赛前/补算）、周期/窗口/口径/版本；保留旧版 `/forecast` 入口。
- 双向互通（`922170d` / tag `fc-crosslink`）：旧 `/forecast` 顶栏与侧栏挂出「简洁版」入口，简洁版头部/页脚回链旧版；当前周期通过 `?h=1h|1d` 双向同步（旧页读取 `?h=1h` 或 `#h=1h`，切换周期会更新链接与地址栏；简洁版读取 `?h=1h` 并更新回链）。
- 验证：`node forecast/arch.test.mjs && node forecast/test.mjs` 全绿；`tools/smoke.mjs` 13 项通过（含「预测结论」）；Chrome headless 输出 DOM 与 390px 移动端截图核对渲染正常；提交 `e8925ca` / tag `fc-d3-lite`；审查修复见 `0d53e95` / tag `fc-review-fix`（补字段一致性断言、静态扫描覆盖 `forecast-lite.*`）。

---

## 11. 术数三才预注册协议（sancai-v1，D4 冻结）

> 冻结日期：2026-12-24（UTC）；实现：`forecast/sancai.mjs` 的 `SANCAI_VERSION='sancai-v1'` 与 `SANCAI_WEIGHTS`（`Object.freeze`）。
> **从本版本起不得修改下列公式、权重、阈值与评估口径。** 若需修改，必须升版本（如 `sancai-v2`）并换模型名，旧版本成绩永久保留、不重写历史行；D1 起落库且带 `features.sancai` 的行公式与本协议一致，按 v1 计入。
> 定位：术数始终是**实验组**，与统计模型同目标、同结算、同指标，单独成组展示，不抢核心组结论。

### 11.1 三要素定义（全部只用目标时刻之前的信息）

| 要素 | 函数 | 冻结口径 |
|---|---|---|
| 天时 | `divineScore(kind, targetTs)`（`divine.mjs`） | 四条术数各自的时间盘规则（六爻/八字/紫微/测字），只输入目标时段 `ts`，输出 `score ∈ [-1,1]` 与可读明细；规则见 `docs/btc-forecast-PRD.md` 第四节与 `forecast/divine.mjs` |
| 地利 | `diScore(rows)`（`sancai.mjs`） | 输入为目标时段前已收线 K 线 `rows`（`ts < targetTs`）；`ATR = mean(last20 根 ((high-low)/close*100))`（下限兜底 0.1）；`dev = (last.close/MA20 − 1)×100`；`mom = mean(最近 1~5 根 close 相对收益%)`；`posZ = clamp((dev/ATR)/2, −1, 1)`；`momZ = clamp((mom/ATR)/2, −1, 1)`；`score = clamp(0.6×posZ + 0.4×momZ, −1, 1)`；K 线不足 2 根按中性 0 |
| 人和 | `renScore(hist, targetTs)`（`sancai.mjs`） | 只用 `ts < targetTs` 的 `market_snap` 最近 48 条；至少 13 条才可用（12 条参考 + 最新），不足则 `available=false`、score=0；对期现溢价 `basis`、散户多空比 `lsr`、资金费率 `funding` 分别算最新值相对参考均值/标准差的 z（clamp ±3），字段缺失视为不可用；`score = clamp(0.40×zBasis − 0.40×zLsr − 0.20×zFunding, −1, 1)` |
| 合参 | `sancaiScore(kind, targetTs, { rows, market })` | 人和可用：`0.50×天时 + 0.25×地利 + 0.25×人和`；人和缺失：`0.60×天时 + 0.40×地利 + 0×人和`；总 score 夹在 [-1,1] |
| 输出映射 | `models.mjs` | `p_up = clamp(0.5 + 0.15×score, 0.35, 0.65)`；方向 `score ≥ 0.35 → up`、`score ≤ −0.35 → down`、否则 `abstain`；`pct_pred / lo / hi` 恒为 `null`（术数不给幅度） |
| 落库 | `forecasts.features` | `features.sancai = { version, tian, di, ren, renAvailable, weights, diRaw, renRaw }`，`features.score/detail` 同步落库；失败不编造，按中性/弃权说明原因 |

### 11.2 评估与对照协议（冻结）

1. **样本口径**：只认 **live 赛前真实预测**（`rerun=0`、`sim=0`、`suspicious=0`）且 `features.sancai` 存在；补算行、模拟行、旧版纯时间术数行都不计入 v1 实验样本。
2. **结果指标**：以 `scores.dir_actual/hit_dir` 为准，只统计「方法给出 up/down 且实际非 flat」的时段；同时展示可判次数、命中率与 Wilson 95%CI、跨天数、跨版本 `code_ver`。
3. **同批对照**：在同一批时段上分别对照：
   - **抛硬币基线 `coin`**：同一时段集合内 coin 给出方向的行命中率（样本数一并展示）；
   - **时辰季节基线 `baseZhi`**：同一时段集合内按北京时辰/星期几历史涨跌比例给出的方向；
   - **随机 placebo**：`forecast/placebo.mjs` 固定种子 `20261224`、重抽样 `B=2000`，保持该方法「看涨/看跌次数不变」对方向标签做置换，输出 `pValue = (命中 ≥ 实际的置换次数 + 1)/(B+1)`。
4. **结论门槛（预注册）**：延用 `verdict.mjs` 的 live 门槛——1h 需 ≥380 个可判时段且跨 ≥30 天，1d 需 ≥120 天且跨 ≥90 天；此外仍需 95%CI 下界 > 50%、多重比较 BH-FDR `q < 0.05`。**未达门槛前只展示实验记录与对照，不下强弱结论，不因为看了数据而回头调权重/阈值。**
5. **版本隔离**：新规则只能升 `SANCAI_VERSION` 并换模型名；每行保留 `code_ver` 与 `sancai.version`，历史成绩与原始 `forecasts/scores` 行不可原地改写。
6. **页面与接口**：`GET /api/fc/divine?horizon=1h|1d&window=N` 返回最新一期四条术数的天时/地利/人和明细、live 审计与对照、预注册门槛提示；`/forecast/lite` L3 展示明细卡片与对照表（旧 `/forecast` 不动）。

### 11.3 D4 验收

- 单测 10 组：协议版本与权重冻结、placebo 固定种子/全对 p<0.05/小样本 p≈0.5/空样本 null、`divineBoard` 明细抽取、只数 sancai-v1 行（旧版行排除）、coin/baseZhi/placebo 同批对照、样本不足不下结论、`liveSancaiRows` 计数。
- 接口与页面：`/api/fc/divine` 冒烟通过；`/forecast/lite` L3 渲染三才明细与对照；真实库当前最新一期仍为旧口径时明确提示"下一期预测起按 sancai-v1 落库展示"，live sancai 已结算样本为 0 时对照表留空并说明不拿模拟/补算充数。
- 回归：`node forecast/arch.test.mjs && node forecast/test.mjs` 全绿；`tools/smoke.mjs` 14 项通过；`./start.sh` 重启后 Chrome headless DOM 核对正常。

---

## 13. 术数晋级核心组规则（A 方案，2026-12-25 预注册）

> 默认分组不变：核心组 = 动量·追1日、均值回归、统计组合；术数默认在「术数实验组」。
> 规则：**未达门槛前只展示实验记录、不抢结论；达标的术数自动晋级核心组参与“最强方法”评选。**

### 13.1 晋级条件（必须同时满足）

1. **只用 live 赛前真实预测**：`rerun=0`、`sim=0`、`suspicious=0`（与成绩单默认口径一致，补算/模拟不算）。
2. **样本门槛（与结论门槛一致）**：
   - 日线：可判 ≥ **120 天**，且可判时段跨度 ≥ **90 天**；
   - 小时线：可判 ≥ **380 次**，且跨度 ≥ **30 天**。
3. **95%CI 下界 > 50%**
4. **q < 0.05**

### 13.2 名词解释（页面同步展示：`/forecast/lite` L2 折叠区 + 旧版「口径词典」）

- **95%CI 下界 > 50%**：按当前样本量，命中率的 95% 置信区间为 `[下界, 上界]`，含义是“真实命中率大概率落在这个范围”。只有当**下界仍然高于 50%**，才说明即使按最保守的估计也比抛硬币强；如果区间跨过 50%（下界 ≤ 50%），就不能排除只是瞎猜。表里同时给普通 Wilson 区间和考虑自相关后的块自助校正区间，结论/晋级用更保守的下界。
- **q < 0.05**：同时比较 12 条方法时，哪怕全是瞎猜也总有一条“碰巧”好看。先对每条方法算原始显著性 `p`，再用 BH-FDR 做多重比较校正得到 `q`；`q < 0.05` 表示扣掉“考了很多条”的运气后仍然显著，比单条 p 值更严格。样本不足 30 条不参与校正（q 为 null，不晋级）。

### 13.3 落地与可见性

- 纯函数：`domain/verdict.mjs` 的 `PROMOTION_RULE`（`ciLowMin=50, qMax=0.05`）、`promotionOf(model, metrics, horizon)`、`tierFor(...)`；非术数不适用。
- 动态分组：`service/engine.mjs` 的 `promotionMap(horizon, window)` 始终按 live 数据独立计算（不受页面 `scope/ver` 切换影响），`stats` 中达标术数 `tier='core', promoted=true` 并带 `promotion.missing` 缺口；`windowFacts`、`divineBoard`、`pairwise(core)` 同步生效。
- 展示：简洁版 L2 主表会把晋级术数放进核心组并标「术数晋级」，折叠区解释规则与两个名词；旧版成绩排行核心组同样标「术数晋级」；`/api/fc/divine` 的 `audit[].promoted` 与 `promotion.missing` 给出逐项缺口。
- 历史不变：晋级是动态计算标签，不改写任何 `forecasts/scores` 历史行；若以后调整门槛，按预注册纪律升级版本并写入文档。

---

## 12. D5 架构四层拆分（已落地）

> 目标：让 `server.mjs` 只做装配调用，预测台内部按「基础设施 → 领域规则 → 服务编排 → 接口/装配」分层，
> 同时用旧路径兼容 shim 保证现有工具、测试和外部脚本不被打断。

| 层 | 文件 | 职责 |
|---|---|---|
| infra | `forecast/infra/db.mjs`、`infra/sources.mjs`、`infra/market.mjs` | SQLite 存取与迁移、交易所 K 线抓取（Binance/OKX 等）、市场结构快照抓取 |
| domain | `forecast/domain/models.mjs`、`divine.mjs`、`sancai.mjs`、`verdict.mjs`、`ledger.mjs`、`settlement.mjs`、`statmath.mjs`、`placebo.mjs`、`baselines.mjs` | 纯规则与统计：模型、术数三才/预注册、结论门槛、账本/滑点、结算声明、显著性/placebo、基线 |
| service | `forecast/service/engine.mjs` | 预测/结算/调度/统计编排，只依赖 domain/infra |
| 接口/装配 | `forecast/routes.mjs`、`forecast/app.mjs`、`server.mjs` | routes 做 HTTP 参数解析与响应；app 组装 db+engine+routes 并管理 start/stop/reopen；server 只 `await import('./forecast/app.mjs')` 后调用 `fcApp.routes/start/stop` |

**兼容策略**
- 旧路径（`forecast/db.mjs`、`engine.mjs`、`models.mjs`、`verdict.mjs`、`ledger.mjs`、`settlement.mjs`、`statmath.mjs`、`sources.mjs`、`market.mjs`、`divine.mjs`、`sancai.mjs`、`placebo.mjs`、`baselines.mjs`）全部保留一行 `export * from './<层>/<文件>.mjs'` shim，`forecast/test.mjs`、`tools/*`、`forecast/verify.mjs` 等零改动可用。
- `forecast/version.mjs` 继续留在根目录（其相对路径按自身位置找仓库根，移动会改 `code_ver` 计算基准）。
- `server.mjs` 初始化失败时仍不影响紫微台排盘/八字/六爻/测字；日志文案保持「预测台：…（调度器已启动，NO_SCHED=1 可关）」。
- 架构自检 `forecast/arch.test.mjs` 继续约束：预测台不依赖紫微台，紫微台只允许 import `forecast/app.mjs`。

**前端视图拆分**
- `public/forecast/views/verdict.js`：状态条 `renderStatusBar`、结算来源 `settlementLineHtml/fmtUtcTs`、结论卡 `renderVerdict`、纯文本 `/PNG 导出`、`loadVerdict`。
- `public/forecast.js` 只保留入口/图表/其它业务视图，并通过 `import { ... } from './forecast/views/verdict.js'` 使用；旧页 HTML 结构不变。

**D5 验收**
- 单测新增 11 组：分层文件存在、`app.mjs` 装配、`server.mjs` 只认 app、旧路径 shim、`service/engine` 新依赖路径、临时库真初始化 `createForecastApp`、`NO_SCHED=1` 不启动调度；前端断言 `views/verdict.js` 存在且入口不再内联。
- `node forecast/arch.test.mjs` 通过；`node forecast/test.mjs` 全绿；`tools/smoke.mjs` 14 项通过。
- `./start.sh` 重启后，Chrome headless 核对 `/forecast`（`statusBar`、`vdTitle` 正常渲染）与 `/forecast/lite`（L0 正常）均可加载，`/forecast/views/verdict.js` 返回 200。
- 提交 `80aedb9` / tag `fc-d5-layers`。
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
| 下一步 | D4 | — | 术数预注册与对照：冻结三才权重与规则写入文档；页面/接口展示天时/地利/人和明细；与基线、时辰季节基线、随机 placebo 对照；未达 live 门槛前只展示实验记录、不事后调参 |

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
| **D5 架构四层拆分** | `forecast/app.mjs` 装配 + `routes.mjs` + `service/*` + `domain/*` + `infra/*`，`server.mjs` 只留少量调用；前端其余视图继续拆 | `arch.test.mjs` + 全量回归 + smoke + `./start.sh` 启动验证 |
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
- 验证：`node forecast/arch.test.mjs && node forecast/test.mjs` 全绿；`tools/smoke.mjs` 13 项通过（含「预测结论」）；Chrome headless 输出 DOM 与 390px 移动端截图核对渲染正常；提交 `e8925ca` / tag `fc-d3-lite`；审查修复见 `0d53e95` / tag `fc-review-fix`（补字段一致性断言、静态扫描覆盖 `forecast-lite.*`）。
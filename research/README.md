# research/ —— 只读研究目录

这里不参与线上服务，纯分析脚本 + 结论文档。所有脚本**只读**打开 `data/forecast.db`，不写库、不改业务代码。

| 文件 | 干什么 | 跑法 |
|---|---|---|
| `probe-market.mjs` | 行情本身的统计结构（收益分布、自相关、条件概率、钟点效应、成本门槛） | `node research/probe-market.mjs` |
| `probe-forecast.mjs` | 现有预测的成绩、校准、弃权质量、门槛偏差、检验力 | `node research/probe-forecast.mjs` |
| `probe-strategy.mjs` | 候选规则的样本外验证（streak 反转、波动过滤、多特征 logit） | `node research/probe-strategy.mjs` |
| `verify-ens.mjs` | 新旧 ens 在同一段行情上的 A/B（口径修复的回归实证） | `node research/verify-ens.mjs 2500` |
| `out/market.json` `out/forecast.json` `out/strategy.json` `out/ens-ab.json` | 上面几个脚本的原始数字 | 跑完自动生成 |
| `研究-行情预测进化猜想-2026-12-25.md` | 复核发现 + 推导结论 + 进化猜想 | 直接读 |

口径说明：
- 成本一律按往返 **0.15%**（与 `ledger.mjs` 的 opt+exec+slip 同量级）。
- "命中"按 `sign(actual_pct)` 判；"判平"按 `|actual_pct| < 0.1%`（与系统 `dirOf` 一致），需要时会同时给出两种口径。
- 样本外一律是时间顺序切分，不洗牌。

- `rank-churn.mjs`：排行榜稳不稳（逐日 Top1 换人次数、跨窗口一致性、bootstrap 当第一的概率）+ 幅度预测有没有信息（相关/分桶单调性）。输出 `out/rank-churn-{1h,1d}.json`
- `简洁版信息架构评估-2026-12-25.md`：用上面这些数字回答"简洁版要不要常驻显示最强/最弱模型"

- `vol-bucket.mjs`：波动档位怎么切（\|涨跌\| 的历史分位）、能不能预测（四档准确率 44% 输给蒙众数）、有没有排序能力（首尾 4.58×）。输出 `out/vol-bucket-{1h,1d}.json`
- `波动档位设计-2026-12-25.md`：波动"是什么、能预测到什么程度、怎么和方向融合"的定稿

- `audit-caliber.mjs`：五处口径问题的量化审计（表态率/Brier 双口径、平盘阈值敏感性、概率堆积与校准、vs alwaysUp 配对 McNemar）。输出 `out/audit-caliber.json`
- `口径审计-2026-12-30.md`：审计结论与修正顺序（P0 基线配对 → P1 泄漏/双口径 → P2 平盘阈值 → P3 概率改名）

- `calib-reversal.mjs`：检验"信心分与实际涨倒挂"稳不稳（时间对半切、斜率符号、正向/反向命中）。输出 `out/calib-reversal-{1h}.json`
- `信心分校准-2026-12-31.md`：倒挂实测结论（分数是热度不是概率；反着读也不如全押涨），以及为什么不做"反向策略"

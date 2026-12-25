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

// 只读探针：如果要做"波动档位"预测，档位怎么切、能预测到什么程度。
// 1) |涨跌| 的历史分位 → 定档边界（安静 / 平常 / 活跃 / 剧烈）
// 2) 用"过去 20 根的平均 |涨跌|"预测下一根的档位，样本外准确率 vs 蒙众数
// 3) 每档扣掉 0.15% 往返成本后，方向要对多少才够本
// 用法：node research/vol-bucket.mjs [1h|1d]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const interval = process.argv[2] === '1d' ? '1d' : '1h';
const db = new DatabaseSync(new URL('../data/forecast.db', import.meta.url).pathname, { readOnly: true });
const rows = db.prepare(`SELECT ts, close FROM candles
  WHERE exchange='binance' AND interval=? ORDER BY ts`).all(interval);

const pct = (arr, p) => {
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.round((p / 100) * (a.length - 1))))];
};
const abs = [];
for (let i = 1; i < rows.length; i++) abs.push(Math.abs((rows[i].close / rows[i - 1].close - 1) * 100));

const q = { p25: pct(abs, 25), p50: pct(abs, 50), p75: pct(abs, 75), p90: pct(abs, 90) };
const level = (v) => (v < q.p25 ? 0 : v < q.p75 ? 1 : v < q.p90 ? 2 : 3);  // 0 安静 1 平常 2 活跃 3 剧烈
const NAMES = ['安静', '平常', '活跃', '剧烈'];

// 预测：用前 20 根的平均 |r| 作为"我现在处于什么波动环境"，映射到下一根的档位
const W = 20;
const pairs = [];
const envHist = [];
for (let i = 1; i < rows.length; i++) {
  const r = Math.abs((rows[i].close / rows[i - 1].close - 1) * 100);
  envHist.push(r);
  if (envHist.length < W) continue;
  const env = envHist.slice(-W).reduce((a, b) => a + b, 0) / W;
  // 环境值也按同样的历史分位切（用滚动环境值自身的分位，避免口径漂移）
  pairs.push({ env, actual: level(r), r });
}
const envs = pairs.map((p) => p.env);
const eq = { p25: pct(envs, 25), p75: pct(envs, 75), p90: pct(envs, 90) };
const envLevel = (v) => (v < eq.p25 ? 0 : v < eq.p75 ? 1 : v < eq.p90 ? 2 : 3);

const conf = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
let hit = 0, n = 0;
for (const p of pairs) {
  const pred = envLevel(p.env);
  conf[pred][p.actual]++;
  if (pred === p.actual) hit++;
  n++;
}
const dist = [0, 0, 0, 0];
for (const p of pairs) dist[p.actual]++;
const mode = dist.indexOf(Math.max(...dist));
const baseHit = dist[mode] / n;

// 每档"平均 |r|"和"打平成本需要的命中率"（成本 0.15%）
const perLevel = [0, 1, 2, 3].map((lv) => {
  const seg = pairs.filter((p) => p.actual === lv).map((p) => p.r);
  const mean = seg.length ? seg.reduce((a, b) => a + b, 0) / seg.length : null;
  const needWin = mean && mean > 0 ? ((mean + 0.15) / (2 * mean)) * 100 : null;
  return { level: NAMES[lv], n: seg.length, meanAbs: mean ? +mean.toFixed(3) : null, needWinRate: needWin ? +needWin.toFixed(1) : null };
});

// 按"预测档位"分组看实际平均 |r|（这是真能用上的排序能力）
const byPred = [0, 1, 2, 3].map((lv) => {
  const seg = pairs.filter((p) => envLevel(p.env) === lv).map((p) => p.r);
  return { predLevel: NAMES[lv], n: seg.length, actualMeanAbs: seg.length ? +(seg.reduce((a, b) => a + b, 0) / seg.length).toFixed(3) : null };
});

const out = {
  interval, bars: rows.length, samples: n,
  thresholds: { quietUnder: +q.p25.toFixed(3), normalUnder: +q.p75.toFixed(3), activeUnder: +q.p90.toFixed(3), unit: '%' },
  envThresholds: { p25: +eq.p25.toFixed(3), p75: +eq.p75.toFixed(3), p90: +eq.p90.toFixed(3) },
  accuracy: { hit: +(hit / n * 100).toFixed(1), baselineMode: +(baseHit * 100).toFixed(1), modeName: NAMES[mode], conf },
  perLevel, byPred,
  spreadRatio: byPred[3].actualMeanAbs && byPred[0].actualMeanAbs ? +(byPred[3].actualMeanAbs / byPred[0].actualMeanAbs).toFixed(2) : null,
};
fs.writeFileSync(new URL(`./out/vol-bucket-${interval}.json`, import.meta.url), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));

// 滚动回测（walk-forward）：用"当时真的能看到的数据"逐根往前推，不许偷看未来。
// 为什么需要它：日线 1 天只有 1 个样本，要在 95% 置信下分辨 55% vs 50% 得 n≈380 个时段，
// 靠真实赛前预测得等一年多。walk-forward 用历史 K 线把同一套规则重放一遍，能先看到趋势，
// 但它终究是"模拟下注"——成绩单请看 /forecast 上的赛前预测，这里只看"规则有没有信号"。
//
// 跑法：
//   node tools/walkforward.mjs                 # 1h，默认回放最近 600 根
//   node tools/walkforward.mjs 1h 2000         # 指定周期与步数
//   node tools/walkforward.mjs 1h 600 --divine # 连术数四条一起回放（慢，每步要排盘）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { predictAll, MODELS } from '../forecast/models.mjs';
import { CODE_VER } from '../forecast/version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const horizon = ['1h', '1d'].includes(args[0]) ? args[0] : '1h';
const steps = Math.max(20, Number(args[1]) || 600);
const withDivine = args.includes('--divine');
const DIVINE = ['liuyao', 'bazi', 'ziwei', 'cezi'];

const db = new DatabaseSync(path.join(ROOT, 'data/forecast.db'), { readOnly: true });
const rows = db.prepare(`SELECT ts, open, high, low, close, volume FROM candles
  WHERE exchange='binance' AND symbol='BTCUSDT' AND interval=? ORDER BY ts`).all(horizon)
  .map((r) => ({ ...r, ts: Number(r.ts) }));
if (rows.length < 120) {
  console.log(`K 线只有 ${rows.length} 根，先跑一次行情抓取。`);
  process.exit(1);
}

const models = MODELS.filter((m) => withDivine || !DIVINE.includes(m));
const acc = new Map(models.map((m) => [m, { dirN: 0, hit: 0, n: 0, abs: [], brier: [], cover: [] }]));

const from = Math.max(60, rows.length - steps - 1);
const t0 = Date.now();
for (let i = from; i < rows.length - 1; i++) {
  const hist = rows.slice(0, i + 1);          // 只看第 i 根及以前
  const next = rows[i + 1];                   // 要预测的那根
  const actual = ((next.close - hist.at(-1).close) / hist.at(-1).close) * 100;
  const actDir = actual > 0.1 ? 'up' : actual < -0.1 ? 'down' : 'flat';
  const preds = predictAll(hist, { interval: horizon, targetTs: next.ts });
  for (const p of preds) {
    const a = acc.get(p.model);
    if (!a) continue;
    a.n++;
    // 和成绩单同一口径：实际横盘的时段，谁给方向都不进分母（跳空/横盘不是能力的错）
    if ((p.dirPred === 'up' || p.dirPred === 'down') && actDir !== 'flat') {
      a.dirN++;
      if (p.dirPred === actDir) a.hit++;
    }
    if (Number.isFinite(p.pctPred) && actDir !== 'flat') a.abs.push(Math.abs(p.pctPred - actual));
    a.brier.push((p.pUp - (actDir === 'up' ? 1 : actDir === 'down' ? 0 : 0.5)) ** 2);
    if (Number.isFinite(p.lo) && Number.isFinite(p.hi)) a.cover.push(p.lo <= actual && actual <= p.hi ? 1 : 0);
  }
}

const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const out = models.map((m) => {
  const a = acc.get(m);
  return {
    model: m, n: a.n, dirN: a.dirN, abstainRate: a.n ? +((1 - a.dirN / a.n) * 100).toFixed(1) : null,
    hitRate: a.dirN ? +((a.hit / a.dirN) * 100).toFixed(1) : null,
    mae: avg(a.abs) === null ? null : +avg(a.abs).toFixed(2),
    brier: avg(a.brier) === null ? null : +avg(a.brier).toFixed(4),
    coverage: a.cover.length ? +((avg(a.cover)) * 100).toFixed(1) : null,
  };
}).sort((x, y) => (y.hitRate ?? -1) - (x.hitRate ?? -1));

const report = {
  codeVer: CODE_VER, generatedAt: new Date().toISOString(), horizon,
  from: new Date(rows[from].ts).toISOString(), to: new Date(rows.at(-1).ts).toISOString(),
  steps: rows.length - 1 - from, divine: withDivine, models: out,
};
const file = path.join(ROOT, `data/walkforward-${horizon}.json`);
fs.writeFileSync(file, JSON.stringify(report, null, 2));
db.close();

console.log(`\n▍滚动回测 ${horizon} · ${report.steps} 步 · 代码版本 ${CODE_VER} · 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`${report.from.slice(0, 16)} → ${report.to.slice(0, 16)}\n`);
console.log('方法        可判   弃权%   命中%   MAE%   Brier  覆盖%');
for (const r of out) {
  console.log(`${r.model.padEnd(10)} ${String(r.dirN).padStart(5)} ${String(r.abstainRate ?? '—').padStart(7)} ${String(r.hitRate ?? '—').padStart(7)} ${String(r.mae ?? '—').padStart(6)} ${String(r.brier ?? '—').padStart(7)} ${String(r.coverage ?? '—').padStart(6)}`);
}
console.log(`\n已写 ${path.relative(ROOT, file)}（模拟下注，不进成绩单）`);
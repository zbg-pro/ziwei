// 特征消融（ablation）：回答"这 10 个特征里，到底哪个在干活、哪个可以删"。
//
// 做法只有一件事：逐个拿掉一个特征、其余完全相同地重训逻辑回归，再用同一段历史逐根 walk-forward，
// 看命中率和概率评分（Brier / LogLoss）掉多少。
//   掉得多 = 这个特征在贡献信息；几乎不动 = 可删；反而变好 = 在帮倒忙（噪声/过拟合）。
// 输出 data/ablation.json，页面第 ⑤ 节直接读，不在请求里现算（避免拖慢页面）。
//
// 跑法：
//   node tools/feature-ablation.mjs                # 1h，默认 400 步
//   node tools/feature-ablation.mjs 1h 600
//   node tools/feature-ablation.mjs 1d 240

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { predictAll, trainLogit, FEATURES, FEATURE_LABELS } from '../forecast/models.mjs';
import { CODE_VER } from '../forecast/version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const horizon = ['1h', '1d'].includes(args[0]) ? args[0] : '1h';
const steps = Math.max(60, Number(args[1]) || 400);

const db = new DatabaseSync(path.join(ROOT, 'data/forecast.db'), { readOnly: true });
const rows = db.prepare(`SELECT ts, open, high, low, close, volume FROM candles
  WHERE exchange='binance' AND symbol='BTCUSDT' AND interval=? ORDER BY ts`).all(horizon)
  .map((r) => ({ ...r, ts: Number(r.ts) }));

if (rows.length < 140) {
  console.log(`K 线只有 ${rows.length} 根，不够做消融（至少要 140 根）。先抓一次行情。`);
  process.exit(1);
}

// 逐根重放：只用第 i 根及之前，预测第 i+1 根，口径与成绩单一致（横盘时段不进方向分母）
function run({ drop }) {
  const from = Math.max(60, rows.length - steps - 1);
  let dirN = 0; let hit = 0; let brierSum = 0; let llSum = 0; let scored = 0;
  for (let i = from; i < rows.length - 1; i++) {
    const hist = rows.slice(0, i + 1);
    const next = rows[i + 1];
    const actual = ((next.close - hist.at(-1).close) / hist.at(-1).close) * 100;
    const actDir = actual > 0.1 ? 'up' : actual < -0.1 ? 'down' : 'flat';
    const p = predictAll(hist, { interval: horizon, logitDrop: drop }).find((x) => x.model === 'logit');
    if (!p) continue;
    const y = actDir === 'up' ? 1 : actDir === 'down' ? 0 : 0.5;
    const pp = Math.min(0.99, Math.max(0.01, p.pUp));
    brierSum += (p.pUp - y) ** 2;
    llSum += -(y * Math.log(pp) + (1 - y) * Math.log(1 - pp));
    scored++;
    if ((p.dirPred === 'up' || p.dirPred === 'down') && actDir !== 'flat') {
      dirN++;
      if (p.dirPred === actDir) hit++;
    }
  }
  const r4 = (v) => Math.round(v * 1e4) / 1e4;
  return {
    drop, scored, dirN, hit,
    hitRate: dirN ? r4((hit / dirN) * 100) : null,
    brier: scored ? r4(brierSum / scored) : null,
    logLoss: scored ? r4(llSum / scored) : null,
  };
}

const t0 = Date.now();
const base = run({ drop: [] });
const out = [];
for (const f of FEATURES) {
  const r = run({ drop: [f] });
  out.push({
    feature: f, label: FEATURE_LABELS[f] || f,
    dirN: r.dirN, hit: r.hit, hitRate: r.hitRate, brier: r.brier, logLoss: r.logLoss,
    deltaBrier: base.brier === null || r.brier === null ? null : Math.round((r.brier - base.brier) * 1e4) / 1e4,
    deltaHit: base.hitRate === null || r.hitRate === null ? null : Math.round((base.hitRate - r.hitRate) * 10) / 10,
  });
  process.stdout.write('.');
}
console.log('');

// 系数：用全部历史训练一次，标准化后的权重可以直接横比
const full = trainLogit(rows, horizon);
const coef = full
  ? full.keys.map((k, i) => ({ feature: k, label: FEATURE_LABELS[k] || k, weight: Math.round(full.w[i] * 1e3) / 1e3 }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
  : [];

out.sort((a, b) => (b.deltaBrier ?? 0) - (a.deltaBrier ?? 0));
const payload = {
  ready: true,
  horizon, steps: Math.min(steps, rows.length - 61),
  generatedAt: new Date().toISOString(), codeVer: CODE_VER,
  fromTs: rows[Math.max(60, rows.length - steps - 1)].ts,
  toTs: rows.at(-1).ts,
  baseline: base,
  rows: out,
  coef,
};
fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'data/ablation.json'), JSON.stringify(payload, null, 2));

console.log(`\n${horizon} · 回放 ${payload.steps} 步 · 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`基准（10 个特征全用）：可判 ${base.dirN} 命中 ${base.hitRate}% Brier ${base.brier} LogLoss ${base.logLoss}\n`);
console.log('特征          去掉后命中   命中变化   Brier       Brier变化');
for (const r of out) {
  console.log(`${r.label.padEnd(12)} ${String(r.hitRate ?? '—').padStart(8)}% ${String(r.deltaHit ?? '—').padStart(8)} ${String(r.brier ?? '—').padStart(9)} ${String(r.deltaBrier ?? '—').padStart(9)}`);
}
if (coef.length) {
  console.log('\n系数（标准化后，绝对值越大越重要；正=越涨越看涨）：');
  for (const c of coef) console.log(`  ${c.label.padEnd(12)} ${c.weight > 0 ? '+' : ''}${c.weight}`);
}
console.log('\n已写入 data/ablation.json，页面第 ⑤ 节可看。');
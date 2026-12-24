// 市场特征到底有没有用（B2 的验收工具）。
//
// 做法：拿库里真实小时线走一遍"滚动重放"
//   对每个目标小时 t：只用 t 之前的 K 线 + t 之前的市场快照训练/预测，
//   分别跑"十条纯 K 线特征"与"再加资金费率 Z / 多空比 Z / 持仓量 6h"两版，
//   比较方向命中率、Brier、以及"两版是否给出不同方向"。
// 为什么必须这样比：市场特征只在最近 20 天才回填到（market_snap 从 12-03 起），
// 拿更早的样本就变成"用将来才有的数据"，结论会虚高。
//
// 用法：node tools/market-features.mjs [步数=400]

import { openDb, getCandles } from '../forecast/db.mjs';
import { predictAll } from '../forecast/models.mjs';

const DB_FILE = process.env.FC_DB || 'data/forecast.db';
const STEPS = Number(process.argv[2]) || 400;

const db = openDb(DB_FILE);
const candles = getCandles(db, 'binance', 'BTCUSDT', '1h', 2000);
const snaps = db.prepare('SELECT ts, funding, lsr, oi FROM market_snap ORDER BY ts').all();
if (candles.length < 100 || snaps.length < 60) {
  console.log(`样本不足：K 线 ${candles.length} 根 / 市场快照 ${snaps.length} 条。先跑 node tools/backfill-market.mjs`);
  process.exit(0);
}

// 从有市场数据之后开始（否则"带市场特征"那版是在用不存在的数据）
const firstSnap = snaps[0].ts;
const from = Math.max(25, candles.findIndex((r) => r.ts >= firstSnap));
const targets = candles.slice(from, -1).map((r) => r.ts).slice(-STEPS);

const acc = {
  base: { n: 0, hit: 0, brier: 0, pn: 0 },
  mkt: { n: 0, hit: 0, brier: 0, pn: 0 },
};
let diffDir = 0;

for (const t of targets) {
  const idx = candles.findIndex((r) => r.ts === t);
  const rows = candles.slice(0, idx);            // 严格只用 t 之前（含 t-1）的 K 线
  if (rows.length < 60) continue;
  const actualRow = candles[idx];
  const prev = rows[rows.length - 1];
  const actualPct = (actualRow.close / prev.close - 1) * 100;
  const dirActual = actualPct >= 0.1 ? 'up' : actualPct <= -0.1 ? 'down' : 'flat';
  if (dirActual === 'flat') continue;            // 平盘不进分母（和页面同口径）
  // 市场序列也要截断到 t 之前：绝不让模型看到目标时刻及以后的快照
  const sTill = snaps.filter((x) => x.ts < t);

  const run = (mktSeries) => predictAll(rows, { interval: '1h', mktSeries }).find((p) => p.model === 'logit');
  const a = run(null);
  const b = run(sTill);

  for (const [k, p] of [['base', a], ['mkt', b]]) {
    if (!p || p.dirPred === 'abstain' || p.dirPred === 'flat') continue;
    acc[k].n++;
    if (p.dirPred === dirActual) acc[k].hit++;
    const y = dirActual === 'up' ? 1 : 0;
    acc[k].brier += (p.pUp - y) ** 2;
    acc[k].pn++;
  }
  if (a && b && a.dirPred !== b.dirPred) diffDir++;
}

const fmt = (k) => {
  const x = acc[k];
  const hr = x.n ? (x.hit / x.n) * 100 : null;
  const br = x.pn ? x.brier / x.pn : null;
  return `${k === 'base' ? '纯 K 线 10 特征' : '+ 市场 3 特征（资金费/多空比/持仓量）'}：`
    + `下注 ${x.n} 次 · 命中 ${hr === null ? '—' : hr.toFixed(1) + '%'} · Brier ${br === null ? '—' : br.toFixed(4)}`;
};

console.log(`▍市场特征 A/B（1h 滚动重放，${targets.length} 个目标时段，市场数据自 ${new Date(firstSnap).toISOString().slice(0, 16)} UTC 起）`);
console.log(fmt('base'));
console.log(fmt('mkt'));
console.log(`两版给出不同方向的时段：${diffDir} 个（差异越大，说明市场特征越"有话说"；全 0 就是没学到东西）`);
const dHr = acc.mkt.n && acc.base.n ? ((acc.mkt.hit / acc.mkt.n) - (acc.base.hit / acc.base.n)) * 100 : null;
console.log(dHr === null ? '（样本不足，无法比较）' : `\n命中率差：${dHr > 0 ? '+' : ''}${dHr.toFixed(1)}pt（正=带市场特征更好）`);
console.log('注意：这段样本只有 20 天左右，几十次下注的差异基本在噪声范围内。'
  + '要看的是"方向是否有系统性改善"，不是这几个点的差额。');
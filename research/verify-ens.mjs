// 回归验证：新 ens（概率派生方向/幅度）vs 旧 ens（三方幅度等权平均）在同一段行情上的样本外表现。
// 只读 candles，不写库、不影响线上。结论用于判断这次口径修复到底是改善还是倒退。
// 跑法：node research/verify-ens.mjs [步数]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { predictAll } from '../forecast/domain/models.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const db = new DatabaseSync(path.join(ROOT, 'data', 'forecast.db'), { readOnly: true });
const STEPS = Number(process.argv[2] || 900);
const WIN = 300;         // 每次只喂最近 300 根，够算 ma20/rsi/atr，且快
const COST = 0.15;

const rows = db.prepare(`SELECT ts, open, high, low, close, volume FROM candles
  WHERE exchange='binance' AND symbol='BTCUSDT' AND interval='1h' ORDER BY ts`).all()
  .map((r) => ({ ...r, ts: Number(r.ts) }));
if (rows.length < WIN + STEPS + 2) throw new Error(`K 线不足：${rows.length}`);

const dirOf = (pct) => (pct >= 0.1 ? 'up' : pct <= -0.1 ? 'down' : 'flat');
const recs = [];
const start = rows.length - STEPS - 1;
for (let i = start; i < rows.length - 1; i++) {
  const win = rows.slice(i - WIN + 1, i + 1);
  const preds = predictAll(win, { interval: '1h' });
  const get = (m) => preds.find((p) => p.model === m);
  const lo = get('logit'); const m5 = get('mom5'); const mr = get('meanrev'); const en = get('ens');
  if (!lo || !m5 || !mr || !en) continue;
  const actual = (rows[i + 1].close / rows[i].close - 1) * 100;
  // 旧 ens：三方幅度等权（与 2026-12-25 之前的实现一致）
  const pctOld = (lo.pctPred + m5.pctPred + mr.pctPred) / 3;
  recs.push({
    ts: rows[i].ts, actual,
    old: { pct: pctOld, dir: dirOf(pctOld) },
    neu: { pct: en.pctPred, dir: en.dirPred, p: en.pUp },
    parts: { logit: lo.pctPred, mom5: m5.pctPred, meanrev: mr.pctPred },
  });
}

const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
function evalOne(name, key) {
  const said = recs.filter((r) => r[key].dir === 'up' || r[key].dir === 'down');
  const n = said.length;
  if (!n) return { name, n: 0 };
  const hit = said.filter((r) => (r[key].dir === 'up') === (r.actual > 0)).length;
  const gross = mean(said.map((r) => (r[key].dir === 'up' ? 1 : -1) * r.actual));
  const bias = mean(said.map((r) => (r[key].dir === 'up' ? 1 : -1) * (r[key].pct - r.actual)));
  const mae = mean(said.map((r) => Math.abs(r[key].pct - r.actual)));
  return {
    name, n, usePct: (n / recs.length) * 100,
    hitRate: (hit / n) * 100,
    gross, net: gross - COST,
    // 按展示幅度判方向时，方向和幅度是否自洽（同号率）
    biasOnDir: bias, mae,
  };
}
const list = [evalOne('旧 ens（幅度等权）', 'old'), evalOne('新 ens（概率派生）', 'neu')];
console.log(`重放 ${recs.length} 步（1h，最近 ${(recs.length / 24).toFixed(1)} 天），成本 ${COST}%/笔`);
for (const s of list) {
  console.log(`${s.name}: 表态 ${s.n}（${fmt(s.usePct)}%） 命中 ${fmt(s.hitRate)}% 毛 ${fmt(s.gross, 3)}% 净 ${fmt(s.net, 3)}% | 方向内 MAE ${fmt(s.mae, 3)} 偏差 ${fmt(s.biasOnDir, 3)}`);
}
// 同符号率：说 up 且 pct>0 的比例（自洽性），旧实现里由 dirOf(pct) 派生，天然 100%
const selfConsistent = (key) => {
  const said = recs.filter((r) => r[key].dir === 'up' || r[key].dir === 'down');
  return said.length ? (said.filter((r) => (r[key].dir === 'up') === (r[key].pct > 0)).length / said.length) * 100 : NaN;
};
console.log(`方向/幅度同号率：旧 ${fmt(selfConsistent('old'))}% · 新 ${fmt(selfConsistent('neu'))}%`);
const p0 = recs.filter((r) => r.neu.p !== 0.5).length;
console.log(`新 ens 的 p 偏离 0.5 的步数：${p0}/${recs.length}（p 恒 0.5 时 ens 等于没观点）`);
fs.writeFileSync(path.join(ROOT, 'research', 'out', 'ens-ab.json'), JSON.stringify({ generatedAt: new Date().toISOString(), steps: recs.length, list, recs }, null, 2));
console.log('已写入 research/out/ens-ab.json');

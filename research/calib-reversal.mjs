// 只读：检验"信心分与实际上涨率倒挂"是不是稳定现象（时间切分样本外）。
// 结论用途：决定页面上的分数能不能当概率读；不为调参、不回写库。
// 用法：node research/calib-reversal.mjs [horizon]
import { openEngine } from '../forecast/service/engine.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const horizon = process.argv[2] || '1h';
const db = new DatabaseSync('data/forecast.db', { readOnly: true });

const rows = db.prepare(`
  SELECT f.model, f.target_ts, f.p_up, f.dir_pred, f.features,
         s.actual_pct, s.dir_actual
  FROM forecasts f JOIN scores s ON s.forecast_id=f.id
  WHERE f.horizon=? AND f.sim=0 AND f.rerun=0 AND s.suspicious=0
    AND f.p_up IS NOT NULL AND s.actual_pct IS NOT NULL AND s.dir_actual<>'flat'
  ORDER BY f.target_ts`).all(horizon);

// 一只股票时间序列不能当独立样本：按时间前后对半，各自独立算斜率
const half = Math.floor(rows.length / 2);
const seg = (xs, name) => {
  if (xs.length < 50) return { name, n: xs.length, note: '样本太少，跳过' };
  const up = xs.filter((r) => r.dir_actual === 'up').length;
  // 斜率：p_up 每高 0.1，上涨率变多少个百分点
  const meanP = xs.reduce((a, r) => a + r.p_up, 0) / xs.length;
  const meanY = up / xs.length;
  let sxy = 0, sxx = 0;
  for (const r of xs) { sxx += (r.p_up - meanP) ** 2; }
  sxy = xs.reduce((a, r) => a + (r.p_up - meanP) * ((r.dir_actual === 'up' ? 1 : 0) - meanY), 0);
  // 斜率单位换算：p 每高 0.1，上涨率变多少个百分点
  const slope = sxx ? (sxy / sxx) * 0.1 * 100 : null;
  // 反向策略：把模型的"看涨队形"整个翻过来
  let revN = 0, revHit = 0, fwdN = 0, fwdHit = 0;
  for (const r of xs) {
    if (r.dir_pred !== 'up' && r.dir_pred !== 'down') continue;
    const rev = r.dir_pred === 'up' ? 'down' : 'up';
    revN++; if (rev === r.dir_actual) revHit++;
    fwdN++; if (r.dir_pred === r.dir_actual) fwdHit++;
  }
  return {
    name, n: xs.length, upRatePct: +(meanY * 100).toFixed(1),
    slopePer10ptPct: slope === null ? null : +slope.toFixed(2),
    fwd: fwdN ? { n: fwdN, hitPct: +(fwdHit / fwdN * 100).toFixed(1) } : null,
    rev: revN ? { n: revN, hitPct: +(revHit / revN * 100).toFixed(1) } : null,
  };
};

const first = seg(rows.slice(0, half), '前半段');
const second = seg(rows.slice(half), '后半段');
const all = seg(rows, '全段');

// 分桶（全段），看清是不是单调
const buckets = [];
for (const [lo, hi] of [[0.35, 0.40], [0.40, 0.45], [0.45, 0.50], [0.50, 0.55], [0.55, 0.60], [0.60, 0.651]]) {
  const xs = rows.filter((r) => r.p_up >= lo - 1e-9 && r.p_up < hi - 1e-9);
  if (!xs.length) continue;
  buckets.push({ range: `${lo.toFixed(2)}–${hi > 0.65 ? '0.65' : hi.toFixed(2)}`, n: xs.length,
    upRatePct: +(xs.filter((r) => r.dir_actual === 'up').length / xs.length * 100).toFixed(1) });
}

const span = (a, b) => `${new Date(Math.min(a, b)).toISOString().slice(0, 16)} → ${new Date(Math.max(a, b)).toISOString().slice(0, 16)} UTC`;
const out = { horizon, generatedAt: new Date().toISOString(), span: rows.length ? span(rows[0].target_ts, rows[rows.length - 1].target_ts) : '', buckets, all, first, second };
fs.mkdirSync('research/out', { recursive: true });
fs.writeFileSync(`research/out/calib-reversal-${horizon}.json`, JSON.stringify(out, null, 2));

console.log(`\n=== ${horizon} 信心分倒挂检验（${out.span}，n=${rows.length}）===`);
console.log('分桶（全段）：');
for (const b of buckets) console.log(`  ${b.range}  n=${String(b.n).padEnd(5)} 实际上涨 ${String(b.upRatePct).padStart(5)}%`);
for (const s of [first, second, all]) {
  if (s.note) { console.log(`${s.name}: ${s.note}`); continue; }
  const f = s.fwd ? `${s.fwd.hitPct}%（n=${s.fwd.n}）` : '—';
  const r = s.rev ? `${s.rev.hitPct}%（n=${s.rev.n}）` : '—';
  console.log(`${s.name}: n=${s.n} 基准涨率 ${s.upRatePct}% · 斜率 ${s.slopePer10ptPct}pt/10分 · 正向命中 ${f} · 反向命中 ${r}`);
}
console.log('\n判读：斜率为负 = 分数越高实际涨得越少（倒挂）。若前半段与后半段都明显为负，说明这是这段行情的结构（均值回归），不是单段巧合。');
console.log('注意：反向命中率高只说明"分数反着读更贴近现实"，不构成可交易建议——1h 打平需 ~73% 命中，远高于此处任何数字。');

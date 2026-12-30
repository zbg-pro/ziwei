// 口径审计（只读）：量化 5 处口径问题各自能歪多少。不改库、不改业务代码。
//   node research/audit-caliber.mjs
// 输出 research/out/audit-caliber.json 并把要点打到 stdout。
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mcnemar } from '../forecast/domain/statmath.mjs';

const db = new DatabaseSync('data/forecast.db', { readOnly: true });
const OUT = 'research/out';
fs.mkdirSync(OUT, { recursive: true });

const r = (x, d = 4) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const outcomeOf = (dirActual) => (dirActual === 'up' ? 1 : dirActual === 'down' ? 0 : 0.5);

const res = { generatedAt: new Date().toISOString(), horizons: {} };

for (const h of ['1h', '1d']) {
  const rows = db.prepare(`
    SELECT f.model, f.target_ts, f.dir_pred, CAST(f.p_up AS REAL) p_up, f.rerun, f.sim,
           s.actual_pct, s.dir_actual, s.hit_dir, CAST(s.brier AS REAL) brier
    FROM forecasts f JOIN scores s ON s.forecast_id = f.id
    WHERE f.horizon=? AND f.sim=0 AND f.rerun=0 AND s.actual_pct IS NOT NULL
  `).all(h);

  // ---------- ① 表态覆盖率 & 两种 Brier 口径 ----------
  const byModel = new Map();
  for (const x of rows) {
    if (!byModel.has(x.model)) byModel.set(x.model, []);
    byModel.get(x.model).push(x);
  }
  const models = [...byModel.entries()].map(([model, xs]) => {
    const nonFlat = xs.filter((x) => x.dir_actual !== 'flat');
    const spoken = nonFlat.filter((x) => x.hit_dir !== null);            // 现行 probRows 口径
    // 全量口径：所有非平盘时段都算，模型弃权时用它的 p_up（弃权模型报的是 0.5）
    const full = nonFlat.map((x) => (Number.isFinite(x.p_up) ? x.p_up : 0.5));
    const brierFull = avg(nonFlat.map((x, i) => (full[i] - outcomeOf(x.dir_actual)) ** 2));
    return {
      model,
      nAll: xs.length,
      nNonFlat: nonFlat.length,
      nSpoken: spoken.length,
      coveragePct: r((spoken.length / Math.max(1, nonFlat.length)) * 100, 1),
      brierSpoken: r(avg(spoken.map((x) => x.brier))),
      brierFull: r(brierFull),
      hitSpoken: r(avg(spoken.map((x) => x.hit_dir === 1 ? 1 : 0)) * 100, 1),
    };
  }).sort((a, b) => (a.brierFull ?? 9) - (b.brierFull ?? 9));

  // 排序是否会被口径改写：按 brierSpoken 与 brierFull 各排一次，比 Top3 重合
  const top3 = (key) => models.filter((m) => m[key] !== null).slice().sort((a, b) => a[key] - b[key]).slice(0, 3).map((m) => m.model);
  const tSpoken = top3('brierSpoken');
  const tFull = top3('brierFull');

  // ---------- ③ 平盘剔除比例 ----------
  const slots = [...new Set(rows.map((x) => x.target_ts))].map((ts) => {
    const x = rows.find((y) => y.target_ts === ts && Number.isFinite(y.actual_pct));
    return x ? x.actual_pct : null;
  }).filter((v) => v !== null);
  const flatPct = r((slots.filter((v) => Math.abs(v) < 0.1).length / Math.max(1, slots.length)) * 100, 1);
  const upShare = r((slots.filter((v) => v >= 0.1).length / Math.max(1, slots.filter((v) => Math.abs(v) >= 0.1).length)) * 100, 1);
  const flatAt = (t) => r((slots.filter((v) => Math.abs(v) < t).length / Math.max(1, slots.length)) * 100, 1);
  const flatSens = { '0.05%': flatAt(0.05), '0.10%(现行)': flatAt(0.1), '0.15%': flatAt(0.15), '0.20%': flatAt(0.2) };

  // ---------- ④ 概率堆积 ----------
  const piling = models.map((m) => {
    const xs = byModel.get(m.model).filter((x) => Number.isFinite(x.p_up));
    const lo = xs.filter((x) => Math.abs(x.p_up - 0.35) < 1e-9).length;
    const hi = xs.filter((x) => Math.abs(x.p_up - 0.65) < 1e-9).length;
    return { model: m.model, n: xs.length, at035: lo, at065: hi, edgePct: r(((lo + hi) / Math.max(1, xs.length)) * 100, 1) };
  }).filter((x) => x.edgePct !== null).sort((a, b) => b.edgePct - a.edgePct);

  // ---------- ④b logit 校准（报 p 时实际上涨率） ----------
  const logit = byModel.get('logit') || [];
  const buckets = [];
  for (let lo = 0.35; lo < 0.65; lo += 0.05) {
    const hi = lo + 0.05;
    const xs = logit.filter((x) => Number.isFinite(x.p_up) && x.p_up >= lo - 1e-9 && (x.p_up < hi - 1e-9 || hi > 0.65))
      .filter((x) => x.dir_actual !== 'flat');
    if (!xs.length) continue;
    const upRate = (xs.filter((x) => x.dir_actual === 'up').length / xs.length) * 100;
    buckets.push({ range: `${lo.toFixed(2)}-${hi.toFixed(2)}`, n: xs.length, avgP: r(avg(xs.map((x) => x.p_up)), 3), upRatePct: r(upRate, 1) });
  }

  // ---------- ⑤ 命中率 vs alwaysUp：在同批表态时段做配对 ----------
  const hit = models.map((m) => {
    const xs = byModel.get(m.model).filter((x) => x.hit_dir !== null && x.dir_actual !== 'flat');
    const a = xs.filter((x) => x.hit_dir === 1 && x.dir_actual !== 'up').length;   // 模型对、基线(全押涨)错
    const b = xs.filter((x) => x.hit_dir === 0 && x.dir_actual === 'up').length;   // 基线对、模型错
    const mc = xs.length ? mcnemar(a, b) : null;
    return { model: m.model, n: xs.length, hitPct: m.hitSpoken, onlyModel: a, onlyBase: b, mcnemarP: mc && Number.isFinite(mc.p) ? r(mc.p, 4) : null };
  });
  res.horizons[h] = {
    models,
    top3Spoken: tSpoken,
    top3Full: tFull,
    top3Same: tSpoken.join(',') === tFull.join(','),
    flatPct, upShare, flatSens,
    piling,
    logitCalib: buckets,
    hit,
    baseline: { alwaysUpPct: upShare, alwaysDownPct: r(100 - upShare, 1) },
  };
}

fs.writeFileSync(`${OUT}/audit-caliber.json`, JSON.stringify(res, null, 1));

for (const h of ['1h', '1d']) {
  const x = res.horizons[h];
  console.log(`\n=== ${h} ===  平盘(<0.1%)占 ${x.flatPct}%，非平盘里上涨 ${x.upShare}%`);
  console.log('模型'.padEnd(8), '可判', '表态率%', 'Brier表态', 'Brier全量', '命中%');
  for (const m of x.models) {
    if (m.nSpoken < 3) continue;
    console.log(String(m.model).padEnd(8), String(m.nSpoken).padStart(4), String(m.coveragePct).padStart(6),
      String(m.brierSpoken ?? '—').padStart(8), String(m.brierFull ?? '—').padStart(8), String(m.hitSpoken ?? '—').padStart(6));
  }
  console.log('Brier Top3 表态口径:', x.top3Spoken.join(' > '), '| 全量口径:', x.top3Full.join(' > '), x.top3Same ? '(一致)' : '(变了)');
  console.log('概率顶到 0.35/0.65 的比例:', x.piling.slice(0, 5).map((p) => `${p.model} ${p.edgePct}%`).join(' · '));
  console.log('logit 校准:', x.logitCalib.map((b) => `${b.range} 报${b.avgP}→实${b.upRatePct}%(n=${b.n})`).join(' | '));
  console.log('平盘阈值敏感性:', JSON.stringify(x.flatSens), '| alwaysUp 命中', x.baseline.alwaysUpPct + '%');
  console.log('配对 vs alwaysUp:', x.hit.filter((m) => m.n >= 30).map((m) => `${m.model} n=${m.n} 模型${m.hitPct}% p=${m.mcnemarP}`).join(' · '));
}

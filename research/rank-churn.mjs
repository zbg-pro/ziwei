// 只读探针：回答"简洁版要不要常驻显示'目前最强/最弱模型'"这个产品问题。
// 1) 排名到底稳不稳：逐日累积 Top1 换了多少次、Top1 有几个不同模型
// 2) 换个窗口（30/60/90 天）Top1/Top-bot 是否还是同一个
// 3) Bootstrap：每个模型自己重采样后，它当 Top1 的概率
// 4) 幅度预测有没有信息：pct_pred vs actual_pct 的相关、按预测幅度分桶后实际幅度是否单调
// 用法：node research/rank-churn.mjs [horizon=1h]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const horizon = process.argv[2] === '1d' ? '1d' : '1h';
const db = new DatabaseSync(new URL('../data/forecast.db', import.meta.url).pathname, { readOnly: true });
const DAY = 86400e3;

const rows = db.prepare(`
  SELECT f.target_ts ts, f.model, f.pct_pred, f.dir_pred, f.sim, f.rerun,
         s.actual_pct, s.hit_dir, s.suspicious
  FROM forecasts f JOIN scores s ON s.forecast_id = f.id
  WHERE f.horizon = ? AND f.sim = 0 AND f.rerun = 0 AND s.suspicious = 0
  ORDER BY f.target_ts`).all(horizon);

const models = [...new Set(rows.map((r) => r.model))].sort();
const byModel = new Map(models.map((m) => [m, []]));
for (const r of rows) byModel.get(r.model).push(r);

const hitRate = (list) => {
  const d = list.filter((r) => r.hit_dir === 0 || r.hit_dir === 1);
  return d.length ? { rate: (d.reduce((a, r) => a + r.hit_dir, 0) / d.length) * 100, n: d.length } : { rate: null, n: 0 };
};
const rankOf = (list, { minN = 1 } = {}) => {
  const scored = models.map((m) => ({ m, ...hitRate(list.filter((r) => r.model === m)) }))
    .filter((x) => x.rate !== null && x.n >= minN)
    .sort((a, b) => b.rate - a.rate);
  return scored;
};

const out = { horizon, rows: rows.length, span: { from: rows[0]?.ts, to: rows.at(-1)?.ts }, models, parts: {} };

// ---- 1) 逐日累积排名：Top1 的变化次数 ----
{
  const days = [...new Set(rows.map((r) => Math.floor(r.ts / DAY) * DAY))].sort((a, b) => a - b);
  const seq = [];
  for (const d of days) {
    const upto = rows.filter((r) => r.ts <= d + DAY - 1);
    const rk = rankOf(upto, { minN: 5 });
    if (rk.length) seq.push({ day: d, top1: rk[0].m, top1Rate: rk[0].rate, bot: rk.at(-1).m, botRate: rk.at(-1).rate, n: rk.length });
  }
  let flips = 0;
  for (let i = 1; i < seq.length; i++) if (seq[i].top1 !== seq[i - 1].top1) flips++;
  out.parts.timeline = {
    days: seq.length,
    top1Flips: flips,
    top1FlipsPerDay: seq.length > 1 ? +(flips / (seq.length - 1)).toFixed(2) : 0,
    distinctTop1: [...new Set(seq.map((s) => s.top1))],
    distinctBot: [...new Set(seq.map((s) => s.bot))],
    last10: seq.slice(-10).map((s) => `${new Date(s.day).toISOString().slice(5, 10)} ${s.top1} ${s.top1Rate?.toFixed(1)}%`),
  };
}

// ---- 2) 不同窗口的 Top1 / Top-bot 是否一致 ----
{
  const now = Math.max(...rows.map((r) => r.ts)) + 3600e3;
  const table = {};
  for (const days of [7, 30, 60, 90, 365]) {
    const list = rows.filter((r) => r.ts >= now - days * DAY);
    const rk = rankOf(list, { minN: 5 });
    table[`${days}d`] = rk.length
      ? { top: `${rk[0].m} ${rk[0].rate.toFixed(1)}% (n=${rk[0].n})`, bot: `${rk.at(-1).m} ${rk.at(-1).rate.toFixed(1)}% (n=${rk.at(-1).n})`, rank: rk.map((x) => `${x.m}:${x.rate.toFixed(1)}/${x.n}`) }
      : null;
  }
  const tops = Object.values(table).filter(Boolean).map((x) => x.top.split(' ')[0]);
  const bots = Object.values(table).filter(Boolean).map((x) => x.bot.split(' ')[0]);
  out.parts.windows = { ...table, distinctTop: [...new Set(tops)], distinctBot: [...new Set(bots)] };
}

// ---- 3) Bootstrap：Top1 的概率 ----
{
  const now = Math.max(...rows.map((r) => r.ts)) + 3600e3;
  const list = rows.filter((r) => r.ts >= now - 90 * DAY);
  const pools = models.map((m) => ({ m, hits: list.filter((r) => r.model === m && (r.hit_dir === 0 || r.hit_dir === 1)).map((r) => r.hit_dir) }))
    .filter((p) => p.hits.length >= 10);
  if (!pools.length) { out.parts.bootstrap = { note: `样本不足（每模型需≥10 条可判），${horizon} 暂时算不了` }; }
  const B = 2000;
  const win = Object.fromEntries(pools.map((p) => [p.m, 0]));
  for (let b = 0; pools.length && b < B; b++) {
    let best = null;
    for (const p of pools) {
      let s = 0;
      for (let i = 0; i < p.hits.length; i++) s += p.hits[(Math.random() * p.hits.length) | 0];
      const rate = s / p.hits.length;
      if (!best || rate > best.rate) best = { m: p.m, rate };
    }
    win[best.m]++;
  }
  if (pools.length) out.parts.bootstrap = {
    windowDays: 90,
    pools: pools.map((p) => `${p.m} n=${p.hits.length}`),
    top1Prob: Object.entries(win).filter(([, v]) => v > 0).map(([m, v]) => [m, +(v / B * 100).toFixed(1)]).sort((a, b) => b[1] - a[1]),
  };
}

// ---- 4) 幅度预测有没有信息 ----
{
  const list = rows.filter((r) => r.pct_pred !== null && r.actual_pct !== null && Math.abs(r.pct_pred) > 0.001);
  const xs = list.map((r) => r.pct_pred), ys = list.map((r) => r.actual_pct);
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
  const corr = (a, b) => { const ma = mean(a), mb = mean(b); const num = mean(a.map((x, i) => (x - ma) * (b[i] - mb))); return num / (sd(a) * sd(b)); };
  const r = corr(xs, ys);
  // 按预测幅度排序分 5 桶，看实际 |涨跌| 是否单调（说明"幅度预测"有没有排序能力）
  const withAbs = list.map((x) => ({ pred: x.pct_pred, abs: Math.abs(x.actual_pct) })).sort((a, b) => a.pred - b.pred);
  const k = Math.max(1, Math.floor(withAbs.length / 5));
  const buckets = [];
  for (let i = 0; i < 5; i++) {
    const seg = withAbs.slice(i * k, i === 4 ? undefined : (i + 1) * k);
    if (!seg.length) break;
    buckets.push({ predAvg: +mean(seg.map((s) => s.pred)).toFixed(3), absAvg: +mean(seg.map((s) => s.abs)).toFixed(3), n: seg.length });
  }
  out.parts.magnitude = {
    n: list.length,
    corrPredVsActual: +r.toFixed(3),
    r2: +(r * r).toFixed(3),
    mae: +mean(list.map((x) => Math.abs(x.pct_pred - x.actual_pct))).toFixed(3),
    bias: +mean(list.map((x) => x.pct_pred - x.actual_pct)).toFixed(3),
    buckets,
    monotone: buckets.every((b, i) => i === 0 || b.absAvg >= buckets[i - 1].absAvg),
  };
}

fs.mkdirSync(new URL('./out/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL(`./out/rank-churn-${horizon}.json`, import.meta.url), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));

// 强基线（D2）：除了已有的置零/抛硬币/全押涨跌，再补两类更难赢过的参照——
//   · 持续性（persist）：上一根涨就猜涨、上一根跌就猜跌，不做任何模型学习；
//   · EWMA 波动率（ewmaVolPct / ewmaBand）：用指数加权标准差衡量"最近波动多大"，
//     给区间宽度提供一把不依赖 ATR 的对照尺（ATR 是等权窗口，对突发波动反应慢）。
// 全部是纯函数：同输入同输出，不碰库不联网。

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

// 持续性方向：上一根 K 线的实体方向（close >= open → up，否则 down）。
// 与引擎 stats 的 persist 基线共用本函数（code review 修正：原先引擎用实体、本函数用 close-to-close，跳空时会相反）。
export function persistDir(rows) {
  if (!rows || rows.length < 1) return null;
  const last = rows[rows.length - 1];
  if (!Number.isFinite(last.close) || !Number.isFinite(last.open) || last.open <= 0) return null;
  return last.close >= last.open ? 'up' : 'down';
}

// EWMA 波动率（%）：对百分比收益的平方做指数加权，lambda 越大越平滑（RiskMetrics 常用 0.94）
// warmup：至少要有这么多收益才给值，避免用单根噪声冒充"波动率"
export function ewmaVolPct(rows, { lambda = 0.94, warmup = 20 } = {}) {
  if (!rows || rows.length < 2) return null;
  const rets = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1].close;
    const b = rows[i].close;
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0) rets.push(((b / a) - 1) * 100);
  }
  if (rets.length < warmup) return null;
  let v = mean(rets.slice(0, warmup).map((r) => r * r));
  for (let i = warmup; i < rets.length; i++) {
    v = lambda * v + (1 - lambda) * rets[i] * rets[i];
  }
  return Math.sqrt(Math.max(0, v));
}

// EWMA 波动率区间基准：以当前波动率给一个对称区间（默认正态 80% → z=1.2816）
const Z_BY_LEVEL = { 0.8: 1.2815515655446004, 0.9: 1.6448536269514722, 0.95: 1.959963984540054 };
export function ewmaBand(rows, { level = 0.8, lambda = 0.94, warmup = 20 } = {}) {
  if (!(level in Z_BY_LEVEL)) throw new Error(`ewmaBand 只支持 0.8/0.9/0.95，收到 ${level}`);
  const vol = ewmaVolPct(rows, { lambda, warmup });
  if (vol === null) return null;
  const half = Z_BY_LEVEL[level] * vol;
  return { vol, half, lo: -half, hi: half };
}

// 两条预测路线：
//   统计组（7 条）：2 条基线 + 3 条规则 + 1 个逻辑回归 + 1 条组合线，只用 K 线。
//   术数组（3 条）：六爻 / 八字 / 紫微，只用目标时段的 ts 起卦起盘，见 divine.mjs。
// 所有函数都是纯函数：给同一份输入永远同一份输出，不碰数据库、不联网。
// 统一映射（文档第三节）：p_up = 0.5 + 0.05*score（术数组用）；统计组直接出概率。

import { divineScore, DIVINE_MODELS } from './divine.mjs';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const sd = (a) => {
  const m = mean(a);
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)) || 0);
};

export const STAT_MODELS = ['naive0', 'coin', 'mom', 'mom5', 'meanrev', 'logit', 'ens'];
// ens 只合统计组：术数组要单独露脸，拌进去就分不清"统计派 vs 占卜派"谁对了
export const MODELS = [...STAT_MODELS, ...DIVINE_MODELS];

// 单根 K 线的振幅（百分比），ATR 的原料
const rangePct = (r) => ((r.high - r.low) / r.close) * 100;

export function atrPct(rows, n = 20) {
  const last = rows.slice(-n);
  return last.length ? mean(last.map(rangePct)) || 0.1 : 0.1;
}

function ma(rows, n) {
  const last = rows.slice(-n);
  return last.length ? mean(last.map((r) => r.close)) : rows[rows.length - 1].close;
}

function rsi(rows, n = 14) {
  const s = rows.slice(-(n + 1));
  let up = 0;
  let down = 0;
  for (let i = 1; i < s.length; i++) {
    const d = s[i].close - s[i - 1].close;
    if (d > 0) up += d; else down -= d;
  }
  if (up + down === 0) return 50;
  return (up / (up + down)) * 100;
}

const ret = (rows, i, k) => (i - k < 0 ? 0 : (rows[i].close / rows[i - k].close - 1) * 100);

// 特征只用到第 i 根（含）及之前的数据，绝不看后面
export function featuresAt(rows, i, interval) {
  const atr = atrPct(rows.slice(0, i + 1)) || 0.1;
  const t = rows[i];
  const vols = rows.slice(Math.max(0, i - 19), i + 1).map((r) => r.volume);
  const vmean = mean(vols);
  const vsd = sd(vols) || 1;
  const d = new Date(t.ts);
  const phase = interval === '1h' ? (d.getUTCHours() / 24) : (d.getUTCDay() / 7);
  return {
    r1: ret(rows, i, 1) / atr,
    r3: ret(rows, i, 3) / atr,
    r7: ret(rows, i, 7) / atr,
    r14: ret(rows, i, 14) / atr,
    ma20dev: ((t.close / ma(rows.slice(0, i + 1), 20) - 1) * 100) / atr,
    rsi14: (rsi(rows.slice(0, i + 1)) - 50) / 25,
    range_atr: rangePct(t) / atr,
    volz: (t.volume - vmean) / vsd,
    cyc_sin: Math.sin(2 * Math.PI * phase),
    cyc_cos: Math.cos(2 * Math.PI * phase),
  };
}

const FEATURE_KEYS = ['r1', 'r3', 'r7', 'r14', 'ma20dev', 'rsi14', 'range_atr', 'volz', 'cyc_sin', 'cyc_cos'];
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// 逻辑回归：纯 JS SGD，L2 正则。样本不足 60 条时返回 null（上层会输出 p=0.5）
export function trainLogit(rows, interval) {
  const samples = [];
  const start = 21;
  for (let i = start; i < rows.length - 1; i++) {
    const x = featuresAt(rows, i, interval);
    const y = rows[i + 1].close > rows[i].close ? 1 : 0;
    samples.push({ x, y });
  }
  const use = samples.slice(-180);
  if (use.length < 60) return null;

  const mu = {}; const s = {};
  for (const k of FEATURE_KEYS) {
    const vals = use.map((d) => d.x[k]);
    mu[k] = mean(vals);
    s[k] = sd(vals) || 1;
  }
  const xs = use.map((d) => FEATURE_KEYS.map((k) => (d.x[k] - mu[k]) / s[k]));
  const ys = use.map((d) => d.y);

  let w = FEATURE_KEYS.map(() => 0);
  let b = 0;
  const lr = 0.05;
  const l2 = 0.01;
  for (let ep = 0; ep < 200; ep++) {
    const gw = FEATURE_KEYS.map(() => 0);
    let gb = 0;
    for (let j = 0; j < xs.length; j++) {
      const p = sigmoid(xs[j].reduce((acc, v, k) => acc + v * w[k], b));
      const err = p - ys[j];
      for (let k = 0; k < w.length; k++) gw[k] += err * xs[j][k];
      gb += err;
    }
    for (let k = 0; k < w.length; k++) w[k] -= lr * (gw[k] / xs.length + l2 * w[k]);
    b -= lr * (gb / xs.length);
  }
  return { w, b, mu, s };
}

function logitPredict(model, rows, interval) {
  if (!model) return 0.5;
  const i = rows.length - 1;
  const f = featuresAt(rows, i, interval);
  const x = FEATURE_KEYS.map((k) => (f[k] - model.mu[k]) / model.s[k]);
  return sigmoid(x.reduce((acc, v, k) => acc + v * model.w[k], model.b));
}

const dirOf = (pct) => (pct >= 0.1 ? 'up' : pct <= -0.1 ? 'down' : 'flat');

// 主入口：rows 是已收线的 K 线（升序，末尾是最近一根），weights 为 ens 的三方权重
// targetTs 给了才出术数组：起卦必须有目标时刻；回测/单测不传就只算统计组
export function predictAll(rows, { interval = '1d', weights = { logit: 1, mom5: 1, meanrev: 1 }, targetTs = null } = {}) {
  const atr = atrPct(rows) || 0.1;
  const i = rows.length - 1;
  const r1 = ret(rows, i, 1);
  const r5 = mean([1, 2, 3, 4, 5].map((k) => ret(rows, i, k)));
  const z = clamp(((rows[i].close / ma(rows, 20) - 1) * 100) / atr, -3, 3);
  const logitP = logitPredict(trainLogit(rows, interval), rows, interval);

  const pMom = clamp(0.5 + r1 / (4 * atr), 0.35, 0.65);
  const pMom5 = clamp(0.5 + r5 / (4 * atr), 0.35, 0.65);
  const pRev = clamp(0.5 - z * 0.05, 0.35, 0.65);

  const raw = {
    naive0: { pct: 0, p: 0.5, dir: 'flat' },
    coin: { pct: 0, p: 0.5, dir: hashCoin(rows[i].ts) ? 'up' : 'down' },
    mom: { pct: clamp(0.5 * r1, -8, 8), p: pMom, dir: dirOf(clamp(0.5 * r1, -8, 8)) },
    mom5: { pct: clamp(0.3 * r5, -8, 8), p: pMom5, dir: dirOf(clamp(0.3 * r5, -8, 8)) },
    meanrev: { pct: clamp(-0.5 * z * atr, -8, 8), p: pRev, dir: dirOf(clamp(-0.5 * z * atr, -8, 8)) },
    // 概率统一夹在 [0.35,0.65]：七条线同一把尺子，否则 logit 偶尔喊到 0.85 会把 ens 带跑
    logit: { p: clamp(logitP, 0.35, 0.65), pct: clamp((clamp(logitP, 0.35, 0.65) - 0.5) * 2 * atr, -8, 8), cold: logitP === 0.5 },
  };
  raw.logit.dir = dirOf(raw.logit.pct);

  const wRaw = { logit: weights.logit ?? 1, mom5: weights.mom5 ?? 1, meanrev: weights.meanrev ?? 1 };
  const wsum = wRaw.logit + wRaw.mom5 + wRaw.meanrev || 3;
  const wl = wRaw.logit / wsum;
  const wm = wRaw.mom5 / wsum;
  const wr = wRaw.meanrev / wsum;
  const pEns = wl * raw.logit.p + wm * raw.mom5.p + wr * raw.meanrev.p;
  const pctEns = wl * raw.logit.pct + wm * raw.mom5.pct + wr * raw.meanrev.pct;
  raw.ens = { p: clamp(pEns, 0.35, 0.65), pct: clamp(pctEns, -8, 8), dir: dirOf(pctEns) };

  if (targetTs) {
    for (const kind of DIVINE_MODELS) {
      let sc = 0;
      let detail = '';
      try {
        const d = divineScore(kind, targetTs);
        sc = d.score;
        detail = d.detail;
      } catch (e) {
        detail = `起卦失败：${e.message}`;
      }
      const p = clamp(0.5 + 0.05 * sc, 0.35, 0.65);
      const pct = clamp((p - 0.5) * 2 * atr, -8, 8);
      raw[kind] = { p, pct, dir: dirOf(pct), divine: { score: round(sc), detail } };
    }
  }

  return MODELS.filter((m) => raw[m]).map((m) => {
    const v = raw[m];
    // 区间宽度 0.75×ATR：实测 |涨跌|/ATR 的 80 分位是 0.73（268 个日线样本），
    // 之前拍 1.3 让覆盖率虚高到 92%，等于把区间开成了废话
    const half = 0.75 * atr;
    // 方向必须按"展示出来的那个数"判：之前用未取整的 pct 判平/涨，却把取整后的 0.10 显示出来，
    // 于是会出现"预测 +0.10% 却标 flat"的自相矛盾。这里统一先取整再判方向。
    const pctR = round(v.pct);
    return {
      model: m,
      pctPred: pctR,
      pUp: round(v.p),
      dirPred: v.dir === 'flat' ? 'flat' : dirOf(pctR),
      lo: round(v.pct - half),
      hi: round(v.pct + half),
      features: v.divine
        ? { atr: round(atr), ...v.divine }
        : { atr: round(atr), r1: round(r1), r5: round(r5), z: round(z), cold: v.cold || false },
    };
  });
}

const round = (n) => Math.round(n * 1000) / 1000;
// coin 的方向：用目标时刻做种子，事后无法改（同一时刻永远同一方向）
function hashCoin(ts) {
  let h = 2166136261 ^ (ts % 2147483647);
  h = Math.imul(h ^ (h >>> 13), 16777619);
  return (h >>> 0) % 2 === 0;
}

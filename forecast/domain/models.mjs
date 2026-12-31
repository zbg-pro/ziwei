// 两条预测路线：
//   统计组（7 条）：2 条基线 + 3 条规则 + 1 个逻辑回归 + 1 条组合线，只用 K 线。
//   术数组（3 条）：六爻 / 八字 / 紫微，只用目标时段的 ts 起卦起盘，见 divine.mjs。
// 所有函数都是纯函数：给同一份输入永远同一份输出，不碰数据库、不联网。
// 统一映射（文档第三节）：p_up = 0.5 + 0.05*score（术数组用）；统计组直接出概率。

import { DIVINE_MODELS } from './divine.mjs';
import { sancaiScore } from './sancai.mjs';
import { ewmaVolPct } from './baselines.mjs';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const sd = (a) => {
  const m = mean(a);
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)) || 0);
};

export const STAT_MODELS = ['naive0', 'coin', 'mom', 'mom5', 'meanrev', 'logit', 'ens', 'baseZhi'];
// ens 只合统计组：术数组要单独露脸，拌进去就分不清"统计派 vs 占卜派"谁对了
export const MODELS = [...STAT_MODELS, ...DIVINE_MODELS];
// 市场线（B1）不在这 12 条里：它靠外部快照，可能是"这小时没取到"，
// 如果混进 MODELS，任何"条数必须等于 12"的地方（单测、walkforward、回测）都要跟着改。
// 单独一支，谁要算成绩单谁把它并进来（ALL_MODELS）。
export const BENCH_MODELS = ['mkt'];
export const ALL_MODELS = [...MODELS, ...BENCH_MODELS];

// 市场线：把"市场结构"翻成方向。
// 两个假设，写在这里而不是藏在代码里，方便被证伪：
//   1) 期现溢价高（合约比现货贵）→ 多头愿意付钱持仓 → 看涨
//   2) 散户多空比高 → 多头太挤 → 容易反向 → 看跌
// 两者用历史分位（z）标准化后等权相减；|z 合成| 太小就弃权，不为凑数而表态。
// 返回 pct=null：市场线不报幅度（我们没有期权曲面，编一个幅度是自欺）。
export function marketP(hist, snap) {
  const hs = (hist || []).filter((h) => Number.isFinite(h.basis) && Number.isFinite(h.lsr) && h.ts < snap.ts);
  const n = hs.length;
  if (n < 12) {
    return { p: 0.5, pct: null, dir: 'abstain', marketDetail: { status: 'cold', n } };
  }
  const zb = (v, key) => {
    const arr = hs.map((h) => h[key]);
    const m = mean(arr);
    const s = sd(arr) || 1e-9;
    return clamp((v - m) / s, -3, 3);
  };
  const zB = zb(snap.basis, 'basis');
  const zL = zb(snap.lsr, 'lsr');
  const score = 0.7 * zB - 0.7 * zL;
  const p = clamp(0.5 + 0.05 * score, 0.35, 0.65);
  // 和术数同一套"够不够格表态"的哲学：偏离 5 个点以上才算给了方向
  const dir = p - 0.5 >= 0.05 ? 'up' : 0.5 - p >= 0.05 ? 'down' : 'abstain';
  return {
    p, pct: null, dir,
    marketDetail: {
      status: 'ok', n,
      basisPct: round(snap.basis), fundingPct: round(snap.funding), lsr: round(snap.lsr, 2),
      zBasis: round(zB), zLsr: round(zL), score: round(score),
    },
  };
}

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

// 市场结构特征（B2）：资金费率 z、多空比 z、持仓量 6h 变化。
// 为什么用 z 而不是原值：资金费率常年贴着 0.01%，原值的绝对大小没有可比性；
// 而"相对最近 48 小时是偏多还是偏空"才是可解释的信号。
// series 是按 ts 升序的 [{ts, funding, lsr, oi}]（来自 market_snap）。
const MKT_WIN = 48;
const MKT_MIN = 12;   // 至少要 12 个点才谈得上"相对高低"

function idxLe(series, ts) {
  let lo = 0; let hi = series.length - 1; let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].ts <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function zAt(series, idx, key) {
  const lo = Math.max(0, idx - MKT_WIN + 1);
  const arr = [];
  for (let k = lo; k <= idx; k++) if (Number.isFinite(series[k][key])) arr.push(series[k][key]);
  if (arr.length < MKT_MIN) return null;
  const m = mean(arr);
  const sdv = sd(arr) || 1e-9;
  return (series[idx][key] - m) / sdv;
}

// 没有市场历史时一律给 0（= 该特征的均值），这样"带市场特征"和"不带"用的是同一个特征表，
// 只是那三列恒为 0，逻辑回归学不到东西——所以覆盖率不够时上层会直接不启用，而不是给 0 硬凑。
export function marketFeaturesAt(series, ts) {
  const out = { fundZ: 0, lsrZ: 0, oiChg: 0, has: false };
  if (!series || !series.length) return out;
  const idx = idxLe(series, ts);
  if (idx < 0) return out;
  const fz = zAt(series, idx, 'funding');
  const lz = zAt(series, idx, 'lsr');
  const cur = series[idx].oi;
  const back = idx - 6 >= 0 ? series[idx - 6].oi : null;
  const chg = Number.isFinite(cur) && Number.isFinite(back) && back > 0 ? ((cur / back) - 1) * 100 : null;
  if (fz === null || lz === null || chg === null) return out;
  return { fundZ: clamp(fz, -3, 3), lsrZ: clamp(lz, -3, 3), oiChg: clamp(chg, -10, 10), has: true };
}

// 特征只用到第 i 根（含）及之前的数据，绝不看后面
export function featuresAt(rows, i, interval, mkt = null) {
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
    ...(mkt ? (() => { const mf = marketFeaturesAt(mkt, t.ts); delete mf.has; return mf; })() : {}),
  };
}

export const FEATURES = ['r1', 'r3', 'r7', 'r14', 'ma20dev', 'rsi14', 'range_atr', 'volz', 'cyc_sin', 'cyc_cos'];
export const MARKET_FEATURES = ['fundZ', 'lsrZ', 'oiChg'];
// 人话名：消融表和页面上直接用，免得对着一堆英文缩写猜
export const FEATURE_LABELS = {
  r1: '1根涨跌', r3: '3根涨跌', r7: '7根涨跌', r14: '14根涨跌', ma20dev: '20均线偏离',
  rsi14: 'RSI14', range_atr: '当根振幅', volz: '成交量 Z 值', cyc_sin: '时辰 sin', cyc_cos: '时辰 cos',
  fundZ: '资金费率 Z（多头拥挤度）', lsrZ: '散户多空比 Z', oiChg: '持仓量 6h 变化%',
};
const FEATURE_KEYS = FEATURES;
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// 逻辑回归：纯 JS SGD，L2 正则。样本不足 60 条时返回 null（上层会输出 p=0.5）
// drop：消融实验用——去掉若干特征重训，其余流程完全不变
export function trainLogit(rows, interval, { drop = [], mkt = null } = {}) {
  const base = mkt ? [...FEATURE_KEYS, ...MARKET_FEATURES] : FEATURE_KEYS;
  const keys = base.filter((k) => !drop.includes(k));
  const samples = [];
  const start = 21;
  for (let i = start; i < rows.length - 1; i++) {
    const x = featuresAt(rows, i, interval, mkt);
    const y = rows[i + 1].close > rows[i].close ? 1 : 0;
    samples.push({ x, y });
  }
  const use = samples.slice(-180);
  if (use.length < 60) return null;

  const mu = {}; const s = {};
  for (const k of keys) {
    const vals = use.map((d) => d.x[k]);
    mu[k] = mean(vals);
    s[k] = sd(vals) || 1;
  }
  const xs = use.map((d) => keys.map((k) => (d.x[k] - mu[k]) / s[k]));
  const ys = use.map((d) => d.y);

  let w = keys.map(() => 0);
  let b = 0;
  const lr = 0.05;
  const l2 = 0.01;
  for (let ep = 0; ep < 200; ep++) {
    const gw = keys.map(() => 0);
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
  return { w, b, mu, s, keys };
}

function logitPredict(model, rows, interval, mkt = null) {
  if (!model) return 0.5;
  const i = rows.length - 1;
  const f = featuresAt(rows, i, interval, mkt);
  const keys = model.keys || FEATURE_KEYS;
  const x = keys.map((k) => (f[k] - model.mu[k]) / model.s[k]);
  return sigmoid(x.reduce((acc, v, k) => acc + v * model.w[k], model.b));
}

// 平盘死区：固定 ±0.1%。这个数不是随便取的，也不是"通用常数"，别拿 ATR 比例想当然去改：
// 1h 的 ATR 中位是 0.825%，所以 0.1% ≈ 0.12×ATR（判平约 18%）；1d 的 ATR≈2.5%，0.1% ≈ 0.04×ATR（几乎不判平）。
// 2026-12-31 实测过 k×ATR 归一（k=0.10/0.15/0.25）：k=0.25 反而把死区放大到 0.21%、判平升到 40%，
// 而命中率只在 47.0%~48.2% 之间晃——改阈值不值得（详见 research/信心分校准-2026-12-31.md 第七节）。
// engine.mjs 的结算处（dirActual）必须与此处一致，改一处就要改两处。
const dirOf = (pct) => (pct >= 0.1 ? 'up' : pct <= -0.1 ? 'down' : 'flat');

// 概率 → 幅度：|pct| = |2p−1| × atr × PCT_K。
// 为什么要有这个函数、PCT_K 为什么是 2：
//   1) 概率模型（logit、ens）本来只有 p，"报多大"必须从 p 推，不能各写一套系数；
//   2) 旧写法 logit 用 (p−0.5)×2×atr（等价 PCT_K=1），p 被夹在 0.65 时只能报到 0.3×atr。
//      实测 1h 的 atr≈0.5%、|r| 均值 0.317%，旧口径上限 0.15% 只有实际均值的一半，幅度系统性欠估
//      （历史 bias 约 −0.3%）；PCT_K=2 时 p=0.65 → 0.6×atr≈0.30%，与 |r| 均值同量级。
//   3) p=0.5 时严格报 0（不表态），保证"方向与幅度同源"，不会出现"说涨但幅度像没把握"。
export const PCT_K = 2;
export const pctFromProb = (p, atr) => (2 * p - 1) * atr * PCT_K;

// 时辰季节基线（baseZhi）：只回答一个问题——"历史上同一个时辰/同一个星期几，涨的概率是多少"。
// 严格只用第 i 根之前的数据（样本外），所以它和任何模型都站在同一条起跑线上：
// 模型赢不过它，就说明"模型学到的"还不如"这个钟点历史上爱涨"。
function seasonalBase(rows, i, interval) {
  const bucketOf = (ts) => {
    const d = new Date(ts);
    if (interval === '1d') return d.getUTCDay();                 // 星期 0-6
    const bj = (d.getUTCHours() + 8) % 24;                       // 北京时间钟点 → 地支
    return Math.floor(((bj + 1) % 24) / 2);                      // 0=子时 … 11=亥时
  };
  const b = bucketOf(rows[i].ts);
  let up = 0; let n = 0;
  for (let k = 1; k <= i; k++) {
    if (bucketOf(rows[k].ts) !== b) continue;
    n++;
    if (rows[k].close > rows[k - 1].close) up++;
  }
  const minN = interval === '1d' ? 8 : 12;
  if (n < minN) return { p: 0.5, pct: 0, dir: 'abstain', cold: true, n, bucket: b };
  const p = clamp(up / n, 0.35, 0.65);
  const strong = Math.abs(p - 0.5) >= 0.08;                      // 至少 58/42 才表态
  return { p, pct: 0, dir: strong ? (p > 0.5 ? 'up' : 'down') : 'abstain', cold: !strong, n, bucket: b };
}

// 主入口：rows 是已收线的 K 线（升序，末尾是最近一根），weights 为 ens 的三方权重
// targetTs 给了才出术数组：起卦必须有目标时刻；回测/单测不传就只算统计组
// residQ：各模型历史残差（|预测−实际|）的 80 分位，单位 %，由调用方按"只看本期之前"算好传进来。
// 为什么不在模型里算：模型是纯函数，不该碰库；而区间宽度必须用"这个模型自己过去的偏差"，
// 否则 ATR 一放大区间就虚宽，ATR 一缩小覆盖率就掉——之前固定的 0.75×ATR 实测覆盖只有 62~83%。
// mktSeries：按 ts 升序的市场结构历史（market_snap）。给了才给逻辑回归加三列市场特征，
// 且覆盖不足时（最近 180 个训练样本里 <60% 有市场数据）自动退回十条纯 K 线特征——
// 硬给 0 会把"没有数据"伪装成"特征等于均值"，学出来的是噪声。
export function predictAll(rows, { interval = '1d', weights = { logit: 1, mom5: 1, meanrev: 1 }, targetTs = null, logitDrop = [], residQ = null, market = null, mktSeries = null } = {}) {
  const atr = atrPct(rows) || 0.1;
  const ewmaVol = ewmaVolPct(rows);
  const i = rows.length - 1;
  const r1 = ret(rows, i, 1);
  const r5 = mean([1, 2, 3, 4, 5].map((k) => ret(rows, i, k)));
  const z = clamp(((rows[i].close / ma(rows, 20) - 1) * 100) / atr, -3, 3);
  // 覆盖率检查：训练窗口内有多少根 K 线真有市场数据
  let mktUse = null;
  if (mktSeries && mktSeries.length) {
    const win = rows.slice(-180);
    const cov = win.filter((r) => marketFeaturesAt(mktSeries, r.ts).has).length / Math.max(1, win.length);
    if (cov >= 0.6) mktUse = mktSeries;
  }
  const logitModel = trainLogit(rows, interval, { drop: logitDrop, mkt: mktUse });
  const logitP = logitPredict(logitModel, rows, interval, mktUse);

  const pMom = clamp(0.5 + r1 / (4 * atr), 0.35, 0.65);
  const pMom5 = clamp(0.5 + r5 / (4 * atr), 0.35, 0.65);
  const pRev = clamp(0.5 - z * 0.05, 0.35, 0.65);

  const raw = {
    naive0: { pct: 0, p: 0.5, dir: 'flat' },
    // 抛硬币基线只赌方向、不预测幅度：pct 必须是 null 而不是 0。
    // 之前给 0 会被"按展示幅度判方向"这一步判成 flat，34% 的时段悄悄变成看平，
    // 基线就不是"永远表态"了，拿它当尺子会得出假的 edge。
    coin: { pct: null, p: 0.5, dir: hashCoin(rows[i].ts) ? 'up' : 'down' },
    mom: { pct: clamp(0.5 * r1, -8, 8), p: pMom, dir: dirOf(clamp(0.5 * r1, -8, 8)) },
    mom5: { pct: clamp(0.3 * r5, -8, 8), p: pMom5, dir: dirOf(clamp(0.3 * r5, -8, 8)) },
    meanrev: { pct: clamp(-0.5 * z * atr, -8, 8), p: pRev, dir: dirOf(clamp(-0.5 * z * atr, -8, 8)) },
    // 概率统一夹在 [0.35,0.65]：七条线同一把尺子，否则 logit 偶尔喊到 0.85 会把 ens 带跑
    logit: { p: clamp(logitP, 0.35, 0.65), pct: clamp(pctFromProb(clamp(logitP, 0.35, 0.65), atr), -8, 8), cold: logitP === 0.5, mktFeat: !!mktUse },
  };
  raw.logit.dir = dirOf(raw.logit.pct);

  const wRaw = { logit: weights.logit ?? 1, mom5: weights.mom5 ?? 1, meanrev: weights.meanrev ?? 1 };
  const wsum = wRaw.logit + wRaw.mom5 + wRaw.meanrev || 3;
  const wl = wRaw.logit / wsum;
  const wm = wRaw.mom5 / wsum;
  const wr = wRaw.meanrev / wsum;
  const pEns = clamp(wl * raw.logit.p + wm * raw.mom5.p + wr * raw.meanrev.p, 0.35, 0.65);
  // 组合的方向/幅度必须从"混合后的概率"派生，不能从"混合后的幅度"派生。
  // 旧写法是 pctEns = wl·logit.pct + wm·mom5.pct + wr·meanrev.pct，再 dir=dirOf(pctEns)：
  // mom5 的幅度能到 ±8%，logit 最多 ±0.3×atr（≈±0.15%），差 50 倍，等权平均后
  // 方向完全被动量独占，logit/meanrev 的概率几乎不起作用（实测 1h 上 ens 命中 40.4%，
  // 相对同批"永远押同一边"基线 p=0.0004，是显著更差，而不是"没有优势"）。
  const ensPct = clamp(pctFromProb(pEns, atr), -8, 8);
  raw.ens = { p: pEns, pct: ensPct, dir: dirOf(ensPct) };

  // 时段季节基线：概率来自"同钟点历史涨跌比例"，幅度只是给图一个参考值
  const seas = seasonalBase(rows, i, interval);
  raw.baseZhi = {
    p: seas.p,
    pct: clamp((seas.p - 0.5) * 2 * atr * 0.5, -8, 8),
    dir: seas.dir,
    cold: seas.cold,
    seasonal: { bucket: seas.bucket, n: seas.n },
  };

  if (targetTs) {
    for (const kind of DIVINE_MODELS) {
      let sc = 0;
      let detail = '';
      let sancai = null;
      try {
        // D1：术数统一走「天时 + 地利 + 人和」三才合参；
        // 地利只用 rows（目标时段前已收线 K 线），人和只用 market.hist 里 ts < targetTs 的快照。
        const d = sancaiScore(kind, targetTs, { rows, market });
        sc = d.score;
        detail = d.detail;
        sancai = d.sancai;
      } catch (e) {
        detail = `起卦失败：${e.message}`;
      }
      // 三态：|score| ≥ 0.35 才表态，中间明确弃权。
      // 概率斜率跟着表态阈值走：|score|=0.35 对应 p≈0.55，score=1 对应 0.65，
      // 这样"给了方向"就至少偏离抛硬币 5 个百分点，Brier 才不是白送分
      const p = clamp(0.5 + 0.15 * sc, 0.35, 0.65);
      const dir = sc >= 0.35 ? 'up' : sc <= -0.35 ? 'down' : 'abstain';
      raw[kind] = { p, pct: null, dir, divine: { score: round(sc), detail, ...(sancai ? { sancai } : {}) } };
    }
  }

  // 市场线：只有调用方真的拿到了快照才出场。拿不到就干脆不出现，
  // 而不是插一条"看平"——那会让对照表的分母混进废票。
  if (market && market.snap && market.snap.ok) {
    raw.mkt = marketP(market.hist, market.snap);
  }

  return ALL_MODELS.filter((m) => raw[m]).map((m) => {
    const v = raw[m];
    // 区间宽度：优先用该模型自己历史残差的 80 分位（有 ≥30 条历史才用），
    // 没历史就退回 0.75×ATR（旧口径）。两头都夹在 [0.2, 3]×ATR，防止个别极端残差把区间拉爆。
    const q = residQ && Number.isFinite(residQ[m]) ? residQ[m] : null;
    const half = q === null ? 0.75 * atr : clamp(q, 0.2 * atr, 3 * atr);
    // 方向必须按"展示出来的那个数"判：之前用未取整的 pct 判平/涨，却把取整后的 0.10 显示出来，
    // 于是会出现"预测 +0.10% 却标 flat"的自相矛盾。这里统一先取整再判方向。
    const hasPct = v.pct !== null && v.pct !== undefined;
    const pctR = hasPct ? round(v.pct) : null;
    // 三态原样传递：abstain 就是弃权（不猜），别硬掰成 flat 冒充"看平"
    // 没有幅度（术数）就直接用模型给的三态，不能拿 null 去判方向（null 会被判成 flat）
    const dir = !hasPct ? v.dir : v.dir === 'abstain' ? 'abstain' : v.dir === 'flat' ? 'flat' : dirOf(pctR);
    const volField = ewmaVol === null ? {} : { ewmaVol: round(ewmaVol) };
    return {
      model: m,
      pctPred: pctR,
      pUp: round(v.p),
      dirPred: dir,
      lo: hasPct ? round(v.pct - half) : null,
      hi: hasPct ? round(v.pct + half) : null,
      // halfFrom 落进 features：以后查"这个区间是按什么宽度给的"不用猜
      features: {
        ...(v.divine
          ? { atr: round(atr), ...v.divine }
          : v.marketDetail
            ? { atr: round(atr), ...v.marketDetail }
          : v.seasonal
            ? { atr: round(atr), ...v.seasonal, cold: v.cold || false, ...volField }
            : { atr: round(atr), ...volField, r1: round(r1), r5: round(r5), z: round(z), cold: v.cold || false, ...(v.mktFeat ? { mktFeat: true } : {}) }),
        ...(hasPct ? { half: round(half), halfFrom: q === null ? 'atr' : 'resid' } : {}),
      },
    };
  });
}

const round = (n) => Math.round(n * 1000) / 1000;
// coin 的方向：用目标时刻做种子，事后无法改（同一时刻永远同一方向）
export function hashCoin(ts) {
  let h = 2166136261 ^ (ts % 2147483647);
  h = Math.imul(h ^ (h >>> 13), 16777619);
  return (h >>> 0) % 2 === 0;
}

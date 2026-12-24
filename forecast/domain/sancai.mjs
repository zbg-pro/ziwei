// 三才术数（D1）：所有术数方法都以「天时 / 地利 / 人和」三项为预测开端。
//   - 天时：六爻 / 八字 / 紫微 / 测字各自的时间盘规则（divine.mjs，score ∈ [-1,1]）
//   - 地利：行情所在的位置与趋势（收盘相对 MA20、ATR 归一化后的偏离、5 根动量）
//   - 人和：市场参与者的资金与情绪（资金费率、多空比、期现溢价的 z 值，反向拥挤度）
// 所有输入都必须是目标时段开始之前的已知数据；人和缺失时按中性处理并降权，不编造。
// 纯函数：同一份输入永远同一份输出，不碰数据库、不联网。

import { divineScore, DIVINE_LABEL } from './divine.mjs';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const sd = (arr) => {
  const m = mean(arr);
  return Math.sqrt(mean(arr.map((x) => (x - m) ** 2)) || 0);
};
const round = (n, d = 3) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : 0);
const signText = (v) => (v > 0.05 ? '偏多' : v < -0.05 ? '偏空' : '中性');

// ---------- 地利：价格现在站在什么位置、趋势环境是顺还是逆 ----------
export function diScore(rows) {
  if (!rows || rows.length < 2) {
    return { score: 0, detail: 'K线不足，按中性处理', raw: { n: rows?.length || 0 } };
  }
  const last = rows[rows.length - 1];
  const win = rows.slice(-20);
  const atr = mean(win.map((r) => (r.close > 0 ? ((r.high - r.low) / r.close) * 100 : 0))) || 0.1;
  const ma20 = mean(win.map((r) => r.close));
  const dev = ma20 > 0 ? ((last.close / ma20 - 1) * 100) : 0;
  const i = rows.length - 1;
  const rets = [];
  for (let k = 1; k <= 5; k++) {
    const j = i - k;
    if (j >= 0 && rows[j].close > 0) rets.push((last.close / rows[j].close - 1) * 100);
  }
  const mom = rets.length ? mean(rets) : 0;
  const posZ = clamp((dev / atr) / 2, -1, 1);   // 偏离 2×ATR 认为位置极端
  const momZ = clamp((mom / atr) / 2, -1, 1);
  const score = clamp(0.6 * posZ + 0.4 * momZ, -1, 1);
  const side = dev >= 0 ? '上方' : '下方';
  const detail = `价格在20均线${side} ${round(Math.abs(dev), 2)}%（${round(dev / atr, 2)}×ATR）、5根均${mom >= 0 ? '涨' : '跌'} ${round(Math.abs(mom), 2)}%，${signText(score)} ${round(score, 2)}`;
  return {
    score,
    detail,
    raw: { n: rows.length, atr: round(atr), ma20: round(ma20, 2), devPct: round(dev), devAtr: round(dev / atr), momPct: round(mom), momAtr: round(mom / atr) },
  };
}

// ---------- 人和：市场参与者的资金与情绪 ----------
// 期现溢价为正 → 合约多方愿意付溢价（顺势偏多）；
// 多空比高 → 散户多头拥挤（反向偏空）；资金费率高 → 多头付钱（反向偏空）。
// 只用 ts < targetTs 的快照，至少 12 条历史才计算 z，否则明确报「数据不足，按中性」。
export function renScore(hist, targetTs = Infinity) {
  const pts = (hist || [])
    .filter((h) => h && Number.isFinite(h.ts) && h.ts < targetTs)
    .sort((a, b) => a.ts - b.ts)
    .slice(-48);
  if (pts.length < 13) {
    return {
      score: 0, available: false,
      detail: `快照不足（${pts.length}/13），按中性处理`,
      raw: { n: pts.length },
    };
  }
  const latest = pts[pts.length - 1];
  const ref = pts.slice(0, -1);
  const zOf = (key) => {
    if (!Number.isFinite(latest[key])) return null;
    const arr = ref.map((x) => x[key]).filter(Number.isFinite);
    if (arr.length < 12) return null;
    const m = mean(arr);
    const s = sd(arr);
    if (s < 1e-9) return 0;
    return clamp((latest[key] - m) / s, -3, 3);
  };
  const zBasis = zOf('basis');
  const zLs = zOf('lsr');
  const zFund = zOf('funding');
  if (zBasis === null || zLs === null || zFund === null) {
    return {
      score: 0, available: false,
      detail: '快照字段不完整，按中性处理',
      raw: { n: pts.length },
    };
  }
  const score = clamp(0.40 * zBasis - 0.40 * zLs - 0.20 * zFund, -1, 1);
  const detail = `期现溢价 z=${round(zBasis, 2)}、多空比 z=${round(zLs, 2)}、资金费率 z=${round(zFund, 2)}，${signText(score)} ${round(score, 2)}`;
  return {
    score, available: true, detail,
    raw: { n: pts.length, ts: latest.ts, zBasis: round(zBasis, 2), zLsr: round(zLs, 2), zFunding: round(zFund, 2) },
  };
}

// D4 预注册：规则与权重从 sancai-v1 起冻结；再改公式/权重要升版本并换模型名，旧成绩永久保留。
export const SANCAI_VERSION = 'sancai-v1';
export const SANCAI_WEIGHTS = Object.freeze({
  full: Object.freeze({ tian: 0.5, di: 0.25, ren: 0.25 }),
  noRen: Object.freeze({ tian: 0.6, di: 0.4, ren: 0 }),
});

// ---------- 三才合参：天时为主，地利人和校正 ----------
export function sancaiScore(kind, targetTs, { rows = [], market = null } = {}) {
  let tian = { score: 0, detail: '起卦失败，取中性' };
  try {
    tian = divineScore(kind, targetTs) || tian;
  } catch (e) {
    tian = { score: 0, detail: `起卦失败：${e.message}` };
  }
  const di = diScore(rows);
  const ren = renScore(market?.hist, targetTs);
  const weights = ren.available ? SANCAI_WEIGHTS.full : SANCAI_WEIGHTS.noRen;
  const score = clamp(
    weights.tian * tian.score + weights.di * di.score + weights.ren * ren.score,
    -1, 1,
  );
  const label = DIVINE_LABEL[kind] || kind;
  const detail = `天时（${label}）：${tian.detail}；地利：${di.detail}；人和：${ren.detail}。三才合参 ${round(score, 2)}（${signText(score)}）`;
  return {
    score,
    detail,
    sancai: {
      version: SANCAI_VERSION,
      tian: round(tian.score),
      di: round(di.score),
      ren: ren.available ? round(ren.score) : null,
      renAvailable: ren.available,
      weights,
      diRaw: di.raw,
      renRaw: ren.raw,
    },
  };
}

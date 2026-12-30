// 波动档位：只回答"这段行情是什么脾气"，不猜"这一根会动多少"。
//
// 依据（research/vol-bucket.mjs 实测，8900 根 1h / 735 根 1d）：
//   · "这一根属于哪一档" 猜不准 —— 准确率 44%，输给一律猜"平常"的 50%；
//   · 但按预测档分组的实际平均 |涨跌| 严格单调（1h 首尾 4.58 倍），说明"环境"本身有信息。
// 所以这里只输出状态牌（当前档位 + 该档历史均值 + 打平门槛），不输出点预测。
import { COST_OPT_PCT, SLIPPAGE_PCT } from './ledger.mjs';

// 0.1+0.05 在浮点下是 0.15000000000000002，取整到 1e-6 免得档位边界出现尾数
export const ROUND_COST_PCT = Math.round((COST_OPT_PCT + SLIPPAGE_PCT) * 1e6) / 1e6; // 往返成本 0.15%
export const DIR_CEIL_PCT = 56;                            // 方向可预测天花板（实测）
const NAMES = ['安静', '平常', '活跃', '剧烈'];

const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);

// 打平所需命中率：一次下注期望 E=(2p−1)·r−c，令 E=0 → p=(r+c)/(2r)
export function needWinOf(meanAbsPct, costPct = ROUND_COST_PCT) {
  if (!(meanAbsPct > 0)) return null;
  return ((meanAbsPct + costPct) / (2 * meanAbsPct)) * 100;
}

// 打平所需单根涨幅：r=c/(2p−1)；p≤50% 时加成本永远打不平，返回 null
export function breakEvenOf(winRate, costPct = ROUND_COST_PCT) {
  if (!(winRate > 0.5)) return null;
  return costPct / (2 * winRate - 1);
}

// K 线收盘价序列 → 逐根 |涨跌|%（按时间升序，第一根没有前收，跳过）
export function absSeries(rows) {
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1].close;
    if (prev > 0) out.push(Math.abs(((rows[i].close - prev) / prev) * 100));
  }
  return out;
}

const q = (sorted, f) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(f * (sorted.length - 1))))];

// horizon='1h' 用成本锚（1×/2×/4× 成本，直白好懂）；'1d' 用历史分位锚
// （日线上成本只占波动的 12%，用成本当尺子会把 69% 的日子全挤进"剧烈"）。
export function buildVol(absPct, horizon, opts = {}) {
  const cost = opts.costPct ?? ROUND_COST_PCT;
  const ceil = opts.ceilPct ?? DIR_CEIL_PCT;
  const raw = absPct.filter((x) => Number.isFinite(x) && x >= 0);
  const v = raw.slice().sort((a, b) => a - b);
  if (v.length < 100) return null;

  const anchor = horizon === '1h' ? 'cost' : 'quantile';
  const edges = anchor === 'cost'
    ? [cost, cost * 2, cost * 4]
    : [q(v, 0.25), q(v, 0.75), q(v, 0.9)];
  const bucketOf = (x) => (x < edges[0] ? 0 : x < edges[1] ? 1 : x < edges[2] ? 2 : 3);

  const cnt = [0, 0, 0, 0];
  const sum = [0, 0, 0, 0];
  for (const x of v) { const k = bucketOf(x); cnt[k]++; sum[k] += x; }

  const levels = cnt.map((n, i) => {
    const meanAbs = n ? sum[i] / n : null;
    return {
      level: NAMES[i],
      n,
      sharePct: r3((n / v.length) * 100),
      meanAbs: r3(meanAbs),
      costX: meanAbs ? r3(meanAbs / cost) : null,
      needWinPct: meanAbs ? Math.round(needWinOf(meanAbs, cost) * 10) / 10 : null,
    };
  });

  // 当前环境 = 最近 20 根的均值（实证：这个值对"接下来哪档"有排序能力，虽然猜不准具体档）
  const recent = raw.slice(-20);
  const envMean = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
  const envIdx = envMean === null ? null : bucketOf(envMean);

  // 打平线：拿方向天花板当胜率，算出需要多大单根涨幅，再看历史有多少时段够格
  const be = breakEvenOf(ceil / 100, cost);
  const reachPct = be === null ? null : Math.round((v.filter((x) => x >= be).length / v.length) * 1000) / 10;

  const unit = horizon === '1h' ? '小时' : '天';
  return {
    horizon,
    anchor,
    costPct: cost,
    ceilPct: ceil,
    n: v.length,
    edges: edges.map(r3),
    levels,
    env: { meanAbs: r3(envMean), idx: envIdx, level: envIdx === null ? null : NAMES[envIdx] },
    breakEvenPct: be === null ? null : r3(be),
    reachPct,
    note: be === null
      ? `方向胜率达不到 50% 以上，加成本后永远打不平。`
      : `${horizon === '1h' ? '小时线' : '日线'}：打平要单根动 ${be.toFixed(2)}%（${(be / cost).toFixed(1)} 倍成本），`
        + `历史只有 ${reachPct}% 的${unit}达标 → ${horizon === '1h' ? '能看不能做' : '值得看方向'}。`,
  };
}

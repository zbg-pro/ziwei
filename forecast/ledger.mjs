// 纸面账本（B3）：把"每笔平均赚多少"换成"一路走下来会不会先被打爆"。
//
// 为什么单看 netPerBet 不够：
//   两条方法每笔期望都是 -0.05%，看起来一样烂；但一条是"赢 9 次小赚、输 1 次巨亏"，
//   另一条是"均匀小亏"。前者可能中途回撤 20%，后者只是慢慢流血——风险完全不同。
//   所以要把逐笔收益连成一条净值曲线，量出最大回撤、最长连亏、盈亏比。
//
// 口径固定、写在注释里（页面词典同一套话）：
//   · 每笔押 1 单位本金，吃满该时段真实涨跌，再扣一次往返成本（默认 0.1%，真实 taker 约 0.2%）
//   · 单利累加，不复利、不加杠杆、不调仓
//   · 弃权/平盘不建仓，净值横着走（所以曲线会出现平台段，那不是数据缺失）
//   · 记录按时间升序传入：顺序错了回撤就毫无意义

export const COST_OPT_PCT = 0.1;   // 原地口径（乐观）
export const COST_EXEC_PCT = 0.2;  // 现货 taker 往返的真实量级
// D2：成交口径从"前收→目标收"（含跳空，实际很难成交在前收）改成"目标 K 线开盘进、收盘出"，
// 并额外扣往返滑点 0.05%（单边 0.025% 的保守估计，小资金现货也能达到）。
export const SLIPPAGE_PCT = 0.05;

// 下一根开盘成交的毛收益（%，未扣手续费/滑点）；数据不全返回 null 由调用方回退旧口径。
export function execRawOf(dir, open, close) {
  if (dir !== 'up' && dir !== 'down') return null;
  if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0) return null;
  const r = ((close / open) - 1) * 100;
  return (dir === 'up' ? 1 : -1) * r;
}

const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

// bets: [{ ts, net }]，net 已扣成本（%）
export function ledgerOf(bets) {
  const xs = (bets || []).filter((b) => Number.isFinite(b.net)).sort((a, b) => a.ts - b.ts);
  if (!xs.length) {
    return { bets: 0, sum: null, maxDD: null, maxDDAt: null, ddPeakAt: null, streakLoss: null, streakWin: null, avgWin: null, avgLoss: null, pf: null, winRate: null };
  }
  let eq = 0;
  let peak = 0;
  let peakAt = null;
  let maxDD = 0;
  let maxDDAt = null;
  let ddPeakAt = null;
  let lost = 0;
  let won = 0;
  let streakLoss = 0;
  let streakWin = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let wins = 0;
  for (const b of xs) {
    eq += b.net;
    if (b.net > 0) { grossWin += b.net; wins++; } else { grossLoss += -b.net; }
    // 回撤以"历史最高净值"为基准：新高时把基准挪上去，否则回撤会被前一段的盈利掩盖
    if (eq > peak) { peak = eq; peakAt = b.ts; }
    const dd = peak - eq;
    if (dd > maxDD + 1e-12) { maxDD = dd; maxDDAt = b.ts; ddPeakAt = peakAt; }
    // 只在这里 ++，别提前加一次：之前写成 lost++ 再 ++lost，连亏 2 次会被记成 4 次
    if (b.net < 0) { streakLoss = Math.max(streakLoss, ++lost); won = 0; } else { streakWin = Math.max(streakWin, ++won); lost = 0; }
  }
  return {
    bets: xs.length,
    sum: round(eq),
    maxDD: round(maxDD),
    maxDDAt: maxDD > 0 ? maxDDAt : null,   // 回撤最深的那一刻
    ddPeakAt: maxDD > 0 ? ddPeakAt : null, // 从哪个高点开始跌的
    streakLoss,
    streakWin,
    avgWin: round(grossWin / Math.max(1, wins)),
    avgLoss: round(-grossLoss / Math.max(1, xs.length - wins)),
    // 盈亏比：赚的钱 ÷ 亏的钱。>1 才是"赚的盖得住亏的"，和胜率是两件事
    pf: grossLoss > 0 ? round(grossWin / grossLoss) : (grossWin > 0 ? null : 0),
    winRate: round((wins / xs.length) * 100, 1),
  };
}

// 把同一批下注按不同成本各算一遍，用来回答"手续费再高一点会不会翻盘"
// slip：额外往返滑点（D2 起引擎传 SLIPPAGE_PCT；默认 0 保持旧调用/旧单测口径）
export function costSweep(rawBets, costs = [COST_OPT_PCT, COST_EXEC_PCT, 0.3], { slip = 0 } = {}) {
  return costs.map((cost) => ({ cost, ...ledgerOf(rawBets.map((b) => ({ ts: b.ts, net: b.raw - cost - slip }))) }));
}
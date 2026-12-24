// 统计小工具：一份实现，Engine 和 verdict 共用。
// 之前 verdict 自己算 Wilson、结论又拿不到 q 值，导致"要不要下结论"和"页面显示"两套口径。

export function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * z);
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const v = y * Math.exp(-z * z);
  return x >= 0 ? v : 2 - v;
}

// 单侧二项检验：零假设"命中率 = 50%（纯瞎猜）"。p 越小，越不像运气。
// 用正态近似（n≥30 足够准），不用精确二项分布，是为了不让页面为此多算几万次组合数。
export function pAboveHalf(hit, n) {
  if (!n || n < 1) return null;
  const z = ((hit / n) - 0.5) / Math.sqrt(0.25 / n);
  return Math.min(1, Math.max(0, 0.5 * erfc(z / Math.SQRT2)));
}

// 配对检验（McNemar）：同一批时段、两条方法都表过态的场次里，数"A 对 B 错"(b) 与"A 错 B 对"(c)。
// 为什么比各算各的 CI 灵敏：命中率 54% vs 50% 各算区间会大幅重叠，
// 但同一时段上"谁对"是配对的，把成对差异收成 b 与 c 两个数，噪声小得多。
// 连续性校正 |b−c|−1，双侧 p（正态近似，n≥20 就够用）。
export function mcnemar(b, c) {
  const n = b + c;
  if (!n) return { b, c, n, p: null };
  const z = (Math.abs(b - c) - 1) / Math.sqrt(n);
  const p = Math.min(1, Math.max(0, erfc(Math.abs(z) / Math.SQRT2)));
  return { b, c, n, p };
}

// Benjamini–Hochberg：同时考 12 条方法，总有一条"碰巧"过 5% 线。
// 把 m 个 p 值从小到大排，第 k 个的 q = p_k × m / k，再从大到小取累计最小（保证单调）。
export function bhQ(pairs) {
  const m = pairs.length;
  if (!m) return new Map();
  const sorted = [...pairs].sort((a, b) => a.p - b.p);
  let prev = 1;
  for (let k = m - 1; k >= 0; k--) {
    const q = Math.min(prev, (sorted[k].p * m) / (k + 1));
    sorted[k].q = Math.min(1, q);
    prev = sorted[k].q;
  }
  return new Map(sorted.map((x) => [x.model, x.q]));
}

export function wilson(k, n) {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = k / n;
  const d = 1 + z * z / n;
  const c = p + z * z / (2 * n);
  const m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}


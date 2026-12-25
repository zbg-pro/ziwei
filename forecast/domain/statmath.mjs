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

// 打平成本所需的方向命中率。
// 一次下注的期望 = p×(a−c) − (1−p)×(a+c) = 2pa − a − c，其中 a=平均|实际涨跌|、c=往返成本。
// 令其为 0 → p = (a+c)/(2a)。这是"这个周期值不值得做"的硬门槛，与模型好坏无关：
// 实测 1h 的 a≈0.317%、c≈0.15% → 需要 73.7% 的命中率，而可预测性天花板在 56% 附近；
// 日线 a≈1.649% → 只要 54.5%。因此 1h 的结论是"不值得交易"，不是"模型还不够好"。
export function needWinRate(absMeanPct, costPct) {
  if (!Number.isFinite(absMeanPct) || absMeanPct <= 0 || !Number.isFinite(costPct)) return null;
  return ((absMeanPct + costPct) / (2 * absMeanPct)) * 100;
}


// ---------- 自相关校正：移动块自助法（moving block bootstrap）----------
// 为什么需要：小时线的相邻时段不独立——一波行情能连着好几小时都涨，
// 这时"49 个时段"里的有效信息远不到 49 条，普通 Wilson 区间会偏窄（假装很准）。
// 做法：把命中/不命中的 0/1 序列按"连续块"重抽样（块长≈√n，最多 24），
// 重算命中率做 B 次，取 2.5%/97.5% 分位当区间。块内保留原有相关性，区间自然变宽。
// 随机数用固定种子，保证同一份数据每次算出来的区间完全一样（可复现）。
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bootCI(seq, { B = 1000, seed = 20261224, block } = {}) {
  const n = seq.length;
  if (n < 10) return null;
  const L = Math.min(24, block || Math.max(2, Math.round(Math.sqrt(n))));
  const rnd = mulberry32(seed);
  const means = [];
  for (let b = 0; b < B; b++) {
    let hit = 0; let cnt = 0;
    while (cnt < n) {
      const start = Math.floor(rnd() * n);
      for (let j = 0; j < L && cnt < n; j++) {
        hit += seq[(start + j) % n];
        cnt++;
      }
    }
    means.push(hit / cnt);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor(0.025 * B)];
  const hi = means[Math.min(B - 1, Math.floor(0.975 * B))];
  return [lo, hi];
}

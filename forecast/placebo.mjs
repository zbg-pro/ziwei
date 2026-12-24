// 随机 placebo 对照（D4）：固定种子、同批时段、保持"看涨/看跌次数不变"，
// 把方向标签随机打乱，看随机策略至少命中这么多次的概率。
// 为什么不是简单和 50% 比：模型可能只挑少数时段表态，且同一批时段本身涨跌不平衡；
// 打乱方向标签能同时扣掉"样本少"和"这批行情偏向一边"的运气。
// 纯函数，同输入同输出（固定种子），不碰库不联网。

const round = (n, d = 3) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// calls / actuals: ['up' | 'down', ...]，按同一时段对齐
export function placeboTest(calls, actuals, { B = 2000, seed = 20261224 } = {}) {
  const n = Math.min((calls || []).length, (actuals || []).length);
  if (!n) return null;
  const cs = calls.slice(0, n).map((x) => (x === 'up' ? 1 : 0));
  const as = actuals.slice(0, n).map((x) => (x === 'up' ? 1 : 0));
  const hits = cs.reduce((acc, c, i) => acc + (c === as[i] ? 1 : 0), 0);
  const rnd = mulberry32(seed);
  const perm = cs.slice();
  let ge = 0;
  for (let b = 0; b < B; b++) {
    // Fisher–Yates 原地打乱
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = perm[i]; perm[i] = perm[j]; perm[j] = t;
    }
    let h = 0;
    for (let i = 0; i < n; i++) if (perm[i] === as[i]) h++;
    if (h >= hits) ge++;
  }
  return {
    n,
    hits,
    hitRate: round((hits / n) * 100, 1),
    B,
    seed,
    pValue: round((ge + 1) / (B + 1), 4),
  };
}

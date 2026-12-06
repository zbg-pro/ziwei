// 最小自检：不联网、不碰数据库，只验模型的硬规矩。
// 跑法：node forecast/test.mjs   （失败会以非 0 退出，方便接 CI）
import { predictAll, trainLogit, featuresAt, atrPct, MODELS } from './models.mjs';

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) return;
  bad++;
  console.log(`✗ ${name} ${extra}`);
};

// 造 200 根假 K 线（带趋势和噪声，固定种子，可重复）
function fake(n = 200) {
  let x = 12345;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const rows = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    const drift = 0.0005;
    price *= 1 + drift + (rnd() - 0.5) * 0.02;
    const high = price * (1 + rnd() * 0.005);
    const low = price * (1 - rnd() * 0.005);
    rows.push({ ts: 1_700_000_000_000 + i * 3600e3, open: price, high, low, close: price, volume: 100 + rnd() * 50 });
  }
  return rows;
}

const rows = fake(200);

// 1) 七条线齐全，且没有 NaN / null
const out = predictAll(rows, { interval: '1h' });
ok(out.length === MODELS.length, '模型条数');
ok(out.every((p) => MODELS.includes(p.model)), '模型名');
for (const p of out) {
  ok(Number.isFinite(p.pctPred), `${p.model} pct 有限`, String(p.pctPred));
  ok(p.pUp >= 0.35 && p.pUp <= 0.65, `${p.model} 概率在 [0.35,0.65]`, String(p.pUp));
  ok(p.lo < p.pctPred && p.pctPred < p.hi, `${p.model} 区间包住点估计`);
  ok(['up', 'down', 'flat'].includes(p.dirPred), `${p.model} 方向合法`);
}

// 2) 确定性：同一批 K 线跑两次必须完全一致（币线也不能随调用抖动）
const a = JSON.stringify(predictAll(rows, { interval: '1d' }));
const b = JSON.stringify(predictAll(rows, { interval: '1d' }));
ok(a === b, '同输入同输出');

// 3) 不看未来：把后面的 K 线砍掉，第 i 根的特征必须和全量时一模一样
const f1 = JSON.stringify(featuresAt(rows, 150, '1h'));
const f2 = JSON.stringify(featuresAt(rows.slice(0, 151), 150, '1h'));
ok(f1 === f2, '特征不含未来数据');

// 4) 样本不足时 logit 必须是 null（上层会退化成 0.5，而不是硬塞一个假模型）
ok(trainLogit(rows.slice(-30), '1h') === null, '短样本不训练');
ok(trainLogit(rows, '1h') !== null, '长样本能训练');

// 5) ATR 永远为正（除零保护）
ok(atrPct(rows) > 0, 'ATR 为正');
ok(atrPct([]) === 0.1, '空样本 ATR 兜底');

// 6) 概率与方向自洽：pUp > 0.5 时方向不该是 down
for (const p of predictAll(rows, { interval: '1d' })) {
  if (p.pUp > 0.55 && p.dirPred === 'down') ok(false, `${p.model} 概率方向打架`);
}

console.log(bad ? `\n${bad} 项未通过` : '\n全部通过（6 组断言）');
process.exit(bad ? 1 : 0);

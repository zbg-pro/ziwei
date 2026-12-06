// 离线回测：拿真实历史 K 线，逐日按"当天之前的数据"重新预测，再和当天实际比。
// 用途：在接调度器之前先验证模型层是否正常工作、命中率大概在什么水平。
// 用法：node forecast/backtest.mjs [天数=240]

import { fetchCandles } from './sources.mjs';
import { predictAll, MODELS } from './models.mjs';

const days = Number(process.argv[2] || 240);
const interval = '1d';
const rows = await fetchCandles('binance', interval, { limit: Math.min(days + 30, 1000) });
if (rows.length < 80) {
  console.log(`数据太少（${rows.length} 根），退出`);
  process.exit(1);
}
console.log(`回测 ${rows.length} 根 ${interval} K 线：${new Date(rows[0].ts).toISOString().slice(0, 10)} → ${new Date(rows.at(-1).ts).toISOString().slice(0, 10)}`);

const acc = MODELS.map((m) => ({ model: m, n: 0, hit: 0, dirN: 0, ae: 0, bs: 0, cover: 0 }));
const START = 60;

for (let i = START; i < rows.length - 1; i++) {
  const preds = predictAll(rows.slice(0, i + 1), { interval });
  const actual = (rows[i + 1].close / rows[i].close - 1) * 100;
  const dirActual = actual >= 0.1 ? 'up' : actual <= -0.1 ? 'down' : 'flat';
  preds.forEach((p, k) => {
    const a = acc[k];
    a.n++;
    a.ae += Math.abs(p.pctPred - actual);
    a.bs += (p.pUp - (dirActual === 'up' ? 1 : 0)) ** 2;
    a.cover += p.lo <= actual && actual <= p.hi ? 1 : 0;
    if (p.dirPred !== 'flat' && dirActual !== 'flat') {
      a.dirN++;
      if (p.dirPred === dirActual) a.hit++;
    }
  });
}

const pct = (x) => (x * 100).toFixed(1) + '%';
console.log('\n模型        样本  方向样本  方向命中   MAE%   Brier   区间覆盖(目标80%)');
for (const a of acc) {
  console.log(
    a.model.padEnd(11),
    String(a.n).padStart(4),
    String(a.dirN).padStart(7),
    String(a.dirN ? pct(a.hit / a.dirN) : '-').padStart(8),
    (a.ae / a.n).toFixed(2).padStart(7),
    (a.bs / a.n).toFixed(4).padStart(7),
    pct(a.cover / a.n).padStart(10),
  );
}

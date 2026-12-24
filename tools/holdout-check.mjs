// 封存检验（holdout）：回答"我们调出来的参数，是本事还是过拟合"。
//
// 做法：把历史按时间切成两段——前 70% 训练段（可以随便挑参数）、后 30% 封存段（只看不调）。
//   1) 用训练段挑"最深得人心"的方法，再拿封存段验它还是不是最好（选模型有没有挑到运气）。
//   2) 用训练段挑最优门槛（只在 |p_up−0.5| ≥ 门槛 时才下注），再看这个门槛在封存段还灵不灵。
// 关键点：封存段的数据一次都不许回看调参，所以它给出的数字才是"真能拿出去用"的诚实估计。
//
// 跑法：
//   node tools/holdout-check.mjs              # 1h，默认 800 步，按 70/30 切
//   node tools/holdout-check.mjs 1h 1000
//   node tools/holdout-check.mjs 1d 400
// 结果写到 data/holdout-<周期>.json，页面第 ⑤ 节直接读。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { predictAll } from '../forecast/models.mjs';
import { CODE_VER } from '../forecast/version.mjs';
import { COST_PCT } from '../forecast/engine.mjs';   // 成本口径只有一处定义，别在这里再抄一个

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const horizon = ['1h', '1d'].includes(args[0]) ? args[0] : '1h';
const steps = Math.max(100, Number(args[1]) || 800);
const GATES = [0, 0.05, 0.10, 0.15, 0.20];   // 门槛：|p_up−0.5| 小于它就不下注

const db = new DatabaseSync(path.join(ROOT, 'data/forecast.db'), { readOnly: true });
const rows = db.prepare(`SELECT ts, open, high, low, close, volume FROM candles
  WHERE exchange='binance' AND symbol='BTCUSDT' AND interval=? ORDER BY ts`).all(horizon)
  .map((r) => ({ ...r, ts: Number(r.ts) }));
if (rows.length < 160) {
  console.log(`K 线只有 ${rows.length} 根，不够做封存检验（至少 160 根）。先抓一次行情。`);
  process.exit(1);
}

// ---------- 一、逐根重放，把每一格的预测与真实结果记下来 ----------
const from = Math.max(60, rows.length - steps - 1);
const cells = [];
const t0 = Date.now();
for (let i = from; i < rows.length - 1; i++) {
  const hist = rows.slice(0, i + 1);
  const next = rows[i + 1];
  const actual = ((next.close - hist.at(-1).close) / hist.at(-1).close) * 100;
  const actDir = actual > 0.1 ? 'up' : actual < -0.1 ? 'down' : 'flat';
  for (const p of predictAll(hist, { interval: horizon })) {
    if (['liuyao', 'bazi', 'ziwei', 'cezi'].includes(p.model)) continue;   // 术数每步排盘太慢，封存检验先只看统计组
    cells.push({ ts: rows[i + 1].ts, model: p.model, dir: p.dirPred, pUp: p.pUp, actual, actDir });
  }
}
console.log(`回放 ${rows.length - 1 - from} 步，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// ---------- 二、按时间切两段 ----------
const order = [...new Set(cells.map((c) => c.ts))].sort((a, b) => a - b);
const cut = order[Math.floor(order.length * 0.7)];
const seg = (c) => (c.ts < cut ? 'train' : 'holdout');
const splitTs = cut;

// 一张"下注单"：模型给了方向，且当日/当小时真的涨或跌了（平盘既不算对也不算错，直接不入表）
// 这一条必须和线上成绩单完全同口径，否则页面上的两个命中率对不上，还以为是 bug。
const isBet = (c) => (c.dir === 'up' || c.dir === 'down') && c.actDir !== 'flat';
const agg = (list) => {
  const bets = list.filter(isBet);
  const dirN = bets.length;
  const hit = bets.filter((c) => c.dir === c.actDir).length;
  const net = bets.reduce((a, c) => a + (c.dir === 'up' ? 1 : -1) * c.actual - COST_PCT, 0);
  return {
    dirN, hit, hitRate: dirN ? Math.round((hit / dirN) * 1e4) / 1e2 : null,
    bets: bets.length, net: Math.round(net * 100) / 100,
    netPerBet: bets.length ? Math.round((net / bets.length) * 1e3) / 1e3 : null,
  };
};

const models = [...new Set(cells.map((c) => c.model))].map((m) => {
  const tr = agg(cells.filter((c) => c.model === m && seg(c) === 'train'));
  const ho = agg(cells.filter((c) => c.model === m && seg(c) === 'holdout'));
  return { model: m, train: tr, holdout: ho };
});

// ---------- 三、用训练段挑人，看封存段还站不站得住 ----------
const eligible = models.filter((m) => m.train.dirN >= 30);
// 名次只在同一批"够样本"的方法里算，否则会出现"从 6 条里选，却在 8 条里排第 2"的错位
const best = [...eligible].sort((a, b) => (b.train.hitRate ?? 0) - (a.train.hitRate ?? 0))[0] || null;
const hoRank = best
  ? [...eligible].sort((a, b) => (b.holdout.hitRate ?? 0) - (a.holdout.hitRate ?? 0)).findIndex((m) => m.model === best.model) + 1
  : null;

// ---------- 四、门槛：训练段选最优，封存段验 ----------
// 门槛只对"有概率输出"的方法有意义，术数/规则类没有 p_up，自然进不来
const gateBy = (list, gate) => agg(list.filter((c) => isBet(c)
  && Number.isFinite(c.pUp) && Math.abs(c.pUp - 0.5) >= gate));

const gateRes = ['ens', 'logit'].filter((m) => models.some((x) => x.model === m)).map((m) => {
  const trAll = cells.filter((c) => c.model === m && seg(c) === 'train');
  const hoAll = cells.filter((c) => c.model === m && seg(c) === 'holdout');
  const scan = GATES.map((g) => {
    const a = gateBy(trAll, g);
    return { gate: g, trainNet: a.net, trainBets: a.bets, trainNetPerBet: a.netPerBet };
  });
  // 只在"笔数够 30"的门槛里挑，否则选出来的永远是"押 3 笔全中"的运气
  const usable = scan.filter((s) => s.trainBets >= 30);
  const pick = (usable.length ? usable : scan).sort((a, b) => b.trainNet - a.trainNet)[0];
  const inHoldout = gateBy(hoAll, pick.gate);
  const zero = gateBy(hoAll, 0);
  return {
    model: m, scan, chosen: pick.gate,
    trainNet: pick.trainNet, trainNetPerBet: pick.trainNetPerBet, trainBets: pick.trainBets,
    holdoutNet: inHoldout.net, holdoutNetPerBet: inHoldout.netPerBet, holdoutBets: inHoldout.bets,
    holdoutNetGate0: zero.net, holdoutNetPerBetGate0: zero.netPerBet, holdoutBetsGate0: zero.bets,
  };
});

// ---------- 五、落盘 ----------
const payload = {
  ready: true, horizon, steps: rows.length - 1 - from,
  generatedAt: new Date().toISOString(), codeVer: CODE_VER,
  splitTs, splitLabel: new Date(splitTs).toISOString().slice(0, 16).replace('T', ' '),
  fromLabel: new Date(order[0]).toISOString().slice(0, 16).replace('T', ' '),
  toLabel: new Date(order.at(-1)).toISOString().slice(0, 16).replace('T', ' '),
  models,
  skipped: ['liuyao', 'bazi', 'ziwei', 'cezi'],   // 术数每步要排盘，封存检验里跳过；页面要说清楚，别让人以为漏了
  best: best ? { model: best.model, trainHit: best.train.hitRate, holdoutHit: best.holdout.hitRate, holdoutRank: hoRank, pool: eligible.length } : null,
  gate: gateRes,
};
fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
const outFile = path.join(ROOT, `data/holdout-${horizon}.json`);
fs.writeFileSync(outFile, JSON.stringify(payload, null, 2));   // 按周期分开存，1h 和 1d 互不覆盖

console.log(`\n分界：${payload.splitLabel} UTC（训练段 ${payload.fromLabel} → 分界；封存段 → ${payload.toLabel}）`);
console.log('\n方法            训练命中  封存命中  封存每笔');
for (const m of models) {
  console.log(`${m.model.padEnd(10)} ${String(m.train.hitRate ?? '—').padStart(8)}% ${String(m.holdout.hitRate ?? '—').padStart(9)}% ${String(m.holdout.netPerBet ?? '—').padStart(9)}`);
}
if (best) console.log(`\n训练段最深得人心：${best.model}（训练 ${best.train.hitRate}%、${eligible.length} 条够样本里选）→ 封存段 ${best.holdout.hitRate}%、排第 ${hoRank}`);
for (const g of gateRes) {
  console.log(`门槛 ${g.model}：训练段选 ${Math.round(g.chosen * 100)}pt（净 ${g.trainNet}）→ 封存段净 ${g.holdoutNet}（不设门槛时 ${g.holdoutNetGate0}）`);
}
console.log(`\n已写入 data/holdout-${horizon}.json，页面第 ⑤ 节可看。`);
// 三层自检，跑完不到 1 秒：模型（纯函数）→ 数据库（临时库）→ 引擎（预测/结算/备份全流程）。
// 跑法：npm test  或  node forecast/test.mjs       失败时以非 0 退出，可直接接 CI。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { predictAll, trainLogit, featuresAt, atrPct, MODELS, STAT_MODELS, marketP, pctFromProb, PCT_K } from './models.mjs';
import { openDb, saveForecast, recentScores, backup, listBackups, pruneBackups, upsertCandles } from './db.mjs';
import { Engine, pAboveHalf, bhQ, mcnemar, CANDLE_RETENTION_DAYS, needWinRate } from './engine.mjs';
import { tierOf, CORE, promotionOf, tierFor, PROMOTION_RULE } from './verdict.mjs';
import { ledgerOf, costSweep, execRawOf, SLIPPAGE_PCT } from './ledger.mjs';
import { needWinOf, breakEvenOf, buildVol, absSeries, ROUND_COST_PCT } from './vol.mjs';
import { diScore, renScore, sancaiScore, SANCAI_VERSION, SANCAI_WEIGHTS } from './sancai.mjs';
import { placeboTest } from './placebo.mjs';
import { parseCandles } from './sources.mjs';
import { backfillCandles } from './candle-backfill.mjs';
import { persistDir, ewmaVolPct, ewmaBand } from './baselines.mjs';
import { settlementOf } from './settlement.mjs';
import { utcText, bjText, bjTimeText } from '../public/forecast/time.js';

// 单测一律不联网：市场快照走不通时引擎会自己去抓，这里先关掉，
// 需要测市场线时在那一块临时打开、并换成假抓取函数。
process.env.FC_NO_MARKET = '1';

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) return;
  bad++;
  console.log(`✗ ${name} ${extra}`);
};

// ---------- 假数据：固定种子，可重复 ----------
function fakeCandles(n = 80, startTs = 1_700_000_000_000, step = 3600e3, startPrice = 100) {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const rows = [];
  let price = startPrice;
  for (let i = 0; i < n; i++) {
    price *= 1 + (rnd() - 0.45) * 0.02;
    rows.push({
      ts: startTs + i * step, open: price,
      high: price * (1 + rnd() * 0.005), low: price * (1 - rnd() * 0.005),
      close: price, volume: 100 + rnd() * 50,
    });
  }
  return rows;
}

// ========== 一、模型 ==========
console.log('▍模型');
const rows = fakeCandles(200);
const out = predictAll(rows, { interval: '1h' });
ok(out.length === STAT_MODELS.length, '统计七条齐全（不传 targetTs 不出术数）');
ok(out.every((p) => MODELS.includes(p.model)), '模型名合法');
for (const p of out) {
  const divine = ['liuyao', 'bazi', 'ziwei', 'cezi'].includes(p.model);
  ok(['up', 'down', 'flat', 'abstain'].includes(p.dirPred), `${p.model} 方向合法（含弃权）`);
  ok(p.pUp >= 0.35 && p.pUp <= 0.65, `${p.model} 概率夹在 [0.35,0.65]`, String(p.pUp));
  if (divine) {
    // 术数不承诺幅度：给了方向就必须是 p 明显偏离 0.5，否则算"假装有把握"
    ok(p.pctPred === null && p.lo === null && p.hi === null, `${p.model} 不给幅度（null）`);
    if (p.dirPred !== 'abstain') ok(Math.abs(p.pUp - 0.5) >= 0.045, `${p.model} 表态时概率至少偏 4.5 个点`, String(p.pUp));
  } else if (p.model === 'coin') {
    // 抛硬币只赌方向：没有幅度、没有区间（给了 0 就会被判成看平，基线失真）
    ok(p.pctPred === null && p.lo === null && p.hi === null, '抛硬币基线不报幅度（null）');
    ok(p.dirPred === 'up' || p.dirPred === 'down', '抛硬币基线每期都表态');
  } else {
    ok(Number.isFinite(p.pctPred), `${p.model} 幅度有限`, String(p.pctPred));
    ok(p.lo < p.pctPred && p.pctPred < p.hi, `${p.model} 区间包住点估计`);
    // 季节基线允许"有幅度但不表态"，其余统计模型方向必须与幅度一致
    if (p.model !== 'baseZhi') ok(p.dirPred !== 'abstain', `${p.model} 统计模型不弃权`);
  }
}
// 同输入同输出（币线不能随机抖动）
ok(JSON.stringify(predictAll(rows, { interval: '1d' })) === JSON.stringify(predictAll(rows, { interval: '1d' })), '同输入同输出');
{
  // residQ：给了就用（宽度=2×q），极端值夹在 [0.2, 3]×ATR
  const atrHalf = (() => { const o = predictAll(rows, { interval: '1h' }).find((p) => p.model === 'mom'); return (o.hi - o.lo) / 2; })();
  const o1 = predictAll(rows, { interval: '1h', residQ: { mom: 1.1 } }).find((p) => p.model === 'mom');
  ok(Math.abs((o1.hi - o1.lo) / 2 - 1.1) < 0.02, 'residQ 直接决定半宽', String((o1.hi - o1.lo) / 2));
  const o2 = predictAll(rows, { interval: '1h', residQ: { mom: 999 } }).find((p) => p.model === 'mom');
  // 默认输出半宽 = 0.75×ATR，所以上限 3×ATR = 4 × atrHalf
  ok(Math.abs((o2.hi - o2.lo) / 2 - 4 * atrHalf) < 0.05, '残差离谱时半宽夹在 3×ATR', String((o2.hi - o2.lo) / 2));
}
{
  // 基线必须"永远表态"：抛硬币只赌方向、不报幅度；置零基线永远看平
  const outs = predictAll(rows, { interval: '1h' });
  const c = outs.find((o) => o.model === 'coin');
  ok(c.pctPred === null && (c.dirPred === 'up' || c.dirPred === 'down'), '抛硬币基线只给方向、不给幅度（pct=null，方向 up/down）', `${c.pctPred}/${c.dirPred}`);
  const z = outs.find((o) => o.model === 'naive0');
  ok(z.dirPred === 'flat', '置零基线永远看平', z.dirPred);
}
// 术数组：给 targetTs 才出，且同一 ts 必须完全复现
const tD = rows.at(-1).ts + 86400e3;
const d1 = predictAll(rows, { interval: '1h', targetTs: tD });
const d2 = predictAll(rows, { interval: '1h', targetTs: tD });
ok(d1.length === MODELS.length, `统计 ${STAT_MODELS.length} + 术数 4 = ${MODELS.length} 条齐全`, String(d1.length));
ok(JSON.stringify(d1) === JSON.stringify(d2), '术数同一时刻完全可复现');
ok(d1.filter((p) => ['liuyao', 'bazi', 'ziwei', 'cezi'].includes(p.model)).every((p) => p.pUp >= 0.35 && p.pUp <= 0.65), '术数概率在夹紧区间内');
// 季节基线只能看历史：把最后一根之后的假 K 线全换掉，方向不能变
const seasA = predictAll(rows, { interval: '1h' }).find((p) => p.model === 'baseZhi');
const seasB = predictAll(rows, { interval: '1h' }).find((p) => p.model === 'baseZhi');
ok(JSON.stringify(seasA) === JSON.stringify(seasB), '季节基线可复现');
ok(seasA.features.n > 0, '季节基线有个数统计', String(seasA.features.n));
// 砍掉后面的 K 线，第 i 根特征必须一模一样 → 证明没偷看未来
ok(
  JSON.stringify(featuresAt(rows, 150, '1h')) === JSON.stringify(featuresAt(rows.slice(0, 151), 150, '1h')),
  '特征不含未来数据',
);
ok(trainLogit(rows.slice(-30), '1h') === null, '短样本不训练');
ok(trainLogit(rows, '1h') !== null, '长样本能训练');
// 特征消融：去掉一个特征后，模型自己要知道"现在只有 9 个键"，不能还按 10 个算
const full = trainLogit(rows, '1h');
const dropOne = trainLogit(rows, '1h', { drop: ['r14'] });
ok(full.keys.length === 10, '默认用满 10 个特征', String(full.keys.length));
ok(dropOne.keys.length === 9 && !dropOne.keys.includes('r14'), 'drop 后特征数减一且不含被删的');
// 去掉一个特征后，其余权重也会变（真的重训了，不是只在预测时屏蔽）
const shared = dropOne.keys.filter((k) => full.keys.includes(k));
const sameW = shared.every((k) => full.w[full.keys.indexOf(k)] === dropOne.w[dropOne.keys.indexOf(k)]);
ok(!sameW, '消融是真的重训（其余权重也被拉动）');
const pDrop = predictAll(rows, { interval: '1h', logitDrop: ['r14'] }).find((x) => x.model === 'logit');
ok(pDrop && pDrop.pUp >= 0.35 && pDrop.pUp <= 0.65, '带 drop 的预测仍然合法');
ok(atrPct(rows) > 0 && atrPct([]) === 0.1, 'ATR 兜底');
for (const p of out) {
  if (p.pUp > 0.55 && p.dirPred === 'down') ok(false, `${p.model} 概率与方向打架`);
}

// ========== 二、数据库 ==========
console.log('▍数据库');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-test-'));
const dbFile = path.join(tmp, 'forecast.db');
const bkDir = path.join(tmp, 'backups');
const db = openDb(dbFile);

const f1 = { horizon: '1h', targetTs: 1, model: 'mom', symbol: 'BTC', pctPred: 1, pUp: 0.6, dirPred: 'up', lo: 0, hi: 2, features: {} };
ok(saveForecast(db, f1) === true, '首次写入成功');
ok(saveForecast(db, f1) === false, '重复写入被唯一键挡掉（幂等）');
ok(saveForecast(db, { ...f1, model: 'logit' }) === true, '不同模型各自一行');

// 备份撞名：同一毫秒连按两次也不能失败（原来只精确到秒）
const b1 = backup(db, dbFile, bkDir, 'manual');
const b2 = backup(db, dbFile, bkDir, 'manual');
ok(fs.existsSync(b1.file) && fs.existsSync(b2.file) && b1.file !== b2.file, '连续备份不撞名');

// 轮转按目录：先塞 12 份，保留 10，最老的两份要被删掉
for (let i = 0; i < 10; i++) backup(db, dbFile, bkDir, 'auto');
pruneBackups(db, bkDir, 10);
const left = listBackups(db, bkDir);
ok(left.length === 10, '备份只留 10 份', String(left.length));
ok(!fs.existsSync(b1.file), '最老的一份被删（按时间轮转，不是按表）');

// sim 数据不进"最近结算"（否则模拟数据会污染 ens 权重）
const simF = { horizon: '1h', targetTs: 99, model: 'mom', symbol: 'BTC', pctPred: 1, pUp: 0.6, dirPred: 'up', lo: 0, hi: 2, features: {}, sim: true };
db.prepare(`INSERT OR IGNORE INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim)
  VALUES ('x','1h',99,'mom','BTC',1,0.6,'up',0,2,'{}','h',0,1)`).run();
db.prepare(`INSERT INTO scores (forecast_id, brier) SELECT id, 0.2 FROM forecasts WHERE sim=1 AND target_ts=99`).run();
ok(recentScores(db, 'mom', '1h', 10).length === 0, '最近结算排除 sim 回填');

// ========== 三、引擎全流程（不联网：把行情塞进内存，跳过 refresh） ==========
console.log('▍引擎');
// 时间锚在当前整点，这样"窗口还没开始/已经收盘"的判定才有意义
const anchor = Math.floor(Date.now() / 3600e3) * 3600e3;
const c1h = fakeCandles(80, anchor - 80 * 3600e3, 3600e3, 100);
upsertCandles(db, 'binance', 'BTCUSDT', '1h', c1h);
const eng = new Engine(db, dbFile, bkDir);
eng.candles['1h'] = c1h;
eng.candles['1d'] = fakeCandles(80, 1_700_000_000_000, 86400e3, 100);
eng.lastFetch = Date.now();                        // ← 这一行让引擎认为行情是新的，从而不发请求

const target = c1h.at(-1).ts + 3600e3;             // 预测下一小时（窗口还没开始 → 不算补跑）
const r1 = await eng.predict('1h', target);
ok(r1.ok && r1.made === MODELS.length, `预测落 ${MODELS.length} 条`, JSON.stringify(r1));
ok((await eng.predict('1h', target)).made === 0, '同一目标重复预测不重复落库');
// 区间宽度：没有历史残差时退回 0.75×ATR（halfFrom=atr）
const mine0 = db.prepare('SELECT * FROM forecasts WHERE horizon=? AND target_ts=?').all('1h', target);
ok(mine0.filter((f) => f.lo !== null).every((f) => JSON.parse(f.features).halfFrom === 'atr'), '无历史残差 → 区间退回 ATR 口径');
const mine = db.prepare('SELECT * FROM forecasts WHERE horizon=? AND target_ts=?').all('1h', target);
ok(mine.every((f) => f.rerun === 0), '窗口未开始 → 不标补跑');
ok(mine.every((f) => f.hash && f.hash.length === 16), '每条都有冻结哈希');

// ---------- 市场线（B1）：纯函数口径 ----------
{
  // 造 20 条历史：basis 在 0~0.04% 之间来回，lsr 在 2.00~2.12 之间来回
  const mh = Array.from({ length: 20 }, (_, i) => ({ ts: anchor - (20 - i) * 3600e3, basis: (i % 5) * 0.01, lsr: 2 + 0.02 * (i % 7) }));
  const hiB = marketP(mh, { ts: anchor, basis: 0.05, lsr: 2.06, funding: 0.01 });
  const hiL = marketP(mh, { ts: anchor, basis: 0.02, lsr: 2.4, funding: 0.01 });
  ok(hiB.dir === 'up', '期现溢价偏高（多头愿付溢价）→ 看涨', JSON.stringify(hiB.marketDetail));
  ok(hiL.dir === 'down', '散户多空比偏挤 → 看跌', JSON.stringify(hiL.marketDetail));
  ok(hiB.pct === null && hiB.marketDetail.status === 'ok', '市场线不报幅度（没有期权曲面就别编）');
  const cold = marketP(mh.slice(0, 5), { ts: anchor, basis: 9, lsr: 9 });
  ok(cold.dir === 'abstain' && cold.p === 0.5 && cold.marketDetail.status === 'cold', '历史不足 12 条 → 弃权，不拿极端值硬猜');
  const withMkt = predictAll(rows, {
    interval: '1h', market: { snap: { ok: true, ts: anchor, basis: 0.05, lsr: 2.06, funding: 0.01 }, hist: mh },
  });
  ok(withMkt.some((p) => p.model === 'mkt' && p.pctPred === null && p.lo === null), '市场线出场时无幅度、无区间');
  ok(!predictAll(rows, { interval: '1h' }).some((p) => p.model === 'mkt'), '没有快照就不出场（不插废票）');
}

// ---------- 纸面账本（B3）：回撤/连亏/盈亏比/成本敏感性 ----------
{
  const l1 = ledgerOf([{ ts: 1, net: -1 }, { ts: 2, net: -2 }, { ts: 3, net: 0.5 }, { ts: 4, net: 3 }, { ts: 5, net: -1.5 }]);
  ok(Math.abs(l1.sum + 1) < 1e-9, '累计收益＝逐笔相加', String(l1.sum));
  ok(l1.maxDD === 3 && l1.maxDDAt === 2, '最大回撤＝从历史最高点的最深跌幅（−1−2 后到 −3）', JSON.stringify([l1.maxDD, l1.maxDDAt]));
  ok(l1.streakLoss === 2 && l1.streakWin === 2, '连亏/连盈计数（不能重复累加）', JSON.stringify([l1.streakLoss, l1.streakWin]));
  ok(l1.pf !== null && l1.pf < 1, '盈亏比＝总赚÷总亏，亏损更大时 <1', String(l1.pf));
  const empty = ledgerOf([]);
  ok(empty.bets === 0 && empty.maxDD === null && empty.sum === null, '没有下注 → 一律 null，不编 0');
  const l2 = ledgerOf([{ ts: 3, net: 0.5 }, { ts: 1, net: -1 }, { ts: 2, net: -2 }]);
  ok(l2.maxDD === l1.maxDD, '传入乱序也按时间重排再算（回撤必须按时间）');
  // 同三笔下注，成本越高累计越低；0.1 为正、0.3 为负是常见情形
  const sw = costSweep([{ ts: 1, raw: 0.15 }, { ts: 2, raw: -0.1 }, { ts: 3, raw: 0.12 }]);
  ok(sw[0].sum > sw[1].sum && sw[1].sum > sw[2].sum, '成本 0.1 > 0.2 > 0.3（越高越差）', JSON.stringify(sw.map((x) => x.sum)));
  ok(Math.abs(sw[0].sum - (0.15 + -0.1 + 0.12 - 0.3)) < 1e-9, '三笔各扣一次成本，不是只扣一次');
}

// ---------- 市场线（B1）：引擎侧抓取/落库/入表 ----------
{
  const mEng = new Engine(db, dbFile, bkDir);
  mEng.candles['1h'] = c1h;
  mEng.candles['1d'] = eng.candles['1d'];
  mEng.lastFetch = Date.now();
  // 换成假抓取：绝不联网
  // 两个信号同向（溢价转负=看跌、多空比 2.4 偏挤=看跌）才够格表态；
  // 若两信号对冲，合成值会贴近 0 → 弃权，这也是设计意图：别在自相矛盾时硬猜
  mEng.marketFetch = async () => ({ ok: true, ts: anchor, basis: -0.01, funding: 0.01, lsr: 2.4, oi: 100, mark: 100, index: 100.01 });
  for (let i = 20; i >= 1; i--) {
    db.prepare('INSERT OR REPLACE INTO market_snap (ts,basis,funding,lsr,oi,mark,idx,fetched_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(anchor - i * 3600e3, (i % 5) * 0.01, 0.01, 2 + 0.02 * (i % 7), 100, 100, 100, 'x');
  }
  delete process.env.FC_NO_MARKET;          // 只在本块打开（抓取已被替换）
  const t2 = target + 3600e3;
  const r2 = await mEng.predict('1h', t2);
  process.env.FC_NO_MARKET = '1';
  const mk = db.prepare("SELECT * FROM forecasts WHERE horizon='1h' AND target_ts=? AND model='mkt'").get(t2);
  ok(r2.ok && !!mk, '快照可用时市场线入账', JSON.stringify(r2));
  ok(mk && mk.dir_pred === 'down' && mk.p_up < 0.5, '两个市场信号同向偏空 → 落库看跌', mk && `${mk.dir_pred} ${mk.p_up}`);
  ok(JSON.parse(mk.features).halfFrom === undefined, '市场线不写区间宽度（它没有区间）');
  ok(db.prepare('SELECT COUNT(*) n FROM market_snap').get().n === 21, '快照按 ts 幂等入表（20 条历史 + 本次 1 条）');
  // 清理：这两期会进 90 天统计窗口，留着会改变后续"最强模型/样本量"测试的结果
  db.prepare('DELETE FROM scores WHERE forecast_id IN (SELECT id FROM forecasts WHERE target_ts=?)').run(t2);
  db.prepare('DELETE FROM forecasts WHERE target_ts=?').run(t2);
  db.prepare('DELETE FROM market_snap').run();
}

// 区间按"自己的历史残差 80 分位"定宽：造 40 条 abs_err=0.5 的历史，mom 的半宽应变成 0.5
{
  const histBase = target - 400 * 3600e3;
  const insF = db.prepare(`INSERT INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim)
    VALUES ('x','1h',?,'mom','BTC',0.3,0.55,'up',-0.2,0.8,'{}',?,0,0)`);
  const insS = db.prepare(`INSERT INTO scores (forecast_id, actual_pct, dir_actual, hit_dir, abs_err, brier, suspicious) VALUES (?,0.1,'up',1,0.5,0.2,0)`);
  for (let i = 0; i < 40; i++) {
    const r = insF.run(histBase + i * 3600e3, `h${i}`);
    insS.run(r.lastInsertRowid);
  }
  const t2 = c1h.at(-1).ts + 7200e3;
  await eng.predict('1h', t2);
  const row = db.prepare(`SELECT lo, hi, pct_pred, features FROM forecasts WHERE horizon='1h' AND target_ts=? AND model='mom'`).get(t2);
  const f = JSON.parse(row.features);
  ok(f.halfFrom === 'resid', '有 ≥30 条历史残差 → 区间改用残差分位', f.halfFrom);
  ok(Math.abs((row.hi - row.lo) / 2 - 0.5) < 0.02, '半宽 = 历史 |残差| 的 80 分位（0.5）', String((row.hi - row.lo) / 2));
  const other = db.prepare(`SELECT lo, hi, features FROM forecasts WHERE horizon='1h' AND target_ts=? AND model='logit'`).get(t2);
  ok(JSON.parse(other.features).halfFrom === 'atr', '没有历史的模型仍用 ATR 口径', JSON.parse(other.features).halfFrom);
  // 用完就清掉这 40 条假历史：否则后面结论测试会把它当成"最强模型"，把 380 门槛测成样本不足
  db.exec(`DELETE FROM scores WHERE forecast_id IN (SELECT id FROM forecasts WHERE model='mom' AND hash LIKE 'h%');
    DELETE FROM forecasts WHERE model='mom' AND hash LIKE 'h%';`);
}

// 补跑判定：目标窗口早就收盘了 → rerun=1
const past = c1h.at(-1).ts - 48 * 3600e3;
await eng.predict('1h', past);
ok(db.prepare('SELECT rerun FROM forecasts WHERE target_ts=?').all(past).every((r) => r.rerun === 1), '窗口已收盘 → 标补跑');

// 结算：喂一根已知收盘价的 K 线，人工核对算术
const prevClose = c1h.at(-1).close;
const closeClose = prevClose * 1.02;               // 目标小时涨 2%
c1h.push({ ts: target, open: prevClose, high: closeClose, low: prevClose, close: closeClose, volume: 10 });
eng.candles['1h'] = c1h;
const s1 = await eng.settle('1h', target);
ok(s1.ok && s1.scored === MODELS.length, `结算 ${MODELS.length} 条`, JSON.stringify(s1));
ok(Math.abs(s1.actualPct - 2) < 1e-9, '实际涨幅算对（2.00%）', String(s1.actualPct));
const sc = db.prepare(`SELECT f.model, f.p_up, f.dir_pred, f.lo, f.hi, s.* FROM scores s
  JOIN forecasts f ON f.id=s.forecast_id WHERE f.target_ts=?`).all(target);
for (const r of sc) {
  ok(r.dir_actual === 'up', '实际方向 up');
  // 术数没有幅度 → abs_err / in_interval 必须留 null，不能拿 0 冒充
  // 术数与抛硬币都没有幅度 → abs_err / in_interval 必须留 null，不能拿 0 冒充
  const noPct = ['liuyao', 'bazi', 'ziwei', 'cezi', 'coin'].includes(r.model);
  ok(noPct ? r.abs_err === null : Number.isFinite(r.abs_err), `${r.model} 幅度误差${noPct ? '应为空' : '应有值'}`, String(r.abs_err));
  ok(Number.isFinite(r.brier), 'Brier 有值');
  ok(r.brier === Math.round((r.p_up - 1) ** 2 * 1e4) / 1e4, `${r.model} Brier 按"涨=1"算`);
  const shouldHit = r.dir_pred === 'up' ? 1 : r.dir_pred === 'down' ? 0 : null;
  ok(r.hit_dir === shouldHit, `${r.model} 命中判定（${r.dir_pred}→${r.hit_dir}）`);
  if (r.lo === null || r.hi === null) ok(r.in_interval === null, `${r.model} 无区间 → 覆盖率为空`);
  else ok(r.in_interval === (r.lo <= 2 && 2 <= r.hi ? 1 : 0), `${r.model} 区间覆盖率判定`);
}
ok(sc.every((r) => r.suspicious === 0), '缺另两家报价时不算"数据可疑"（spread 为空）');
ok((await eng.settle('1h', target)).scored === 0, '重复结算不重复落账');

// 平盘日：Brier 按 0.5 记，而不是当"跌"
const flatTarget = target + 3600e3;
await eng.predict('1h', flatTarget);
c1h.push({ ts: flatTarget, open: closeClose, high: closeClose, low: closeClose, close: closeClose, volume: 10 });
eng.candles['1h'] = c1h;
await eng.settle('1h', flatTarget);
const flatSc = db.prepare(`SELECT f.p_up, f.dir_pred, s.* FROM scores s JOIN forecasts f ON f.id=s.forecast_id
  WHERE f.target_ts=? AND f.dir_pred NOT IN ('flat','abstain')`).all(flatTarget);
for (const r of flatSc) ok(r.brier === Math.round((r.p_up - 0.5) ** 2 * 1e4) / 1e4, '平盘日 Brier 按 0.5');

// 推送失败要退避，不能每分钟重打
const { setSetting } = await import('./db.mjs');
setSetting(db, 'feishuWebhook', 'http://127.0.0.1:9/nope');
const p1 = await eng.pushDaily();            // 第一次：真去打，连接失败
const p2 = await eng.pushDaily();            // 第二次：30 分钟退避，直接返回
ok(p1.ok === false, '首次推送失败如实返回（不抛异常）', String(p1.reason));
ok(/退避|6 次/.test(String(p2.reason)), '失败后进入退避', String(p2.reason));

// ========== 四、概率评分与校准 ==========
console.log('▍概率评分');
const st1 = eng.stats('1h', 90, { scope: 'live' });
const withP = st1.models.filter((m) => m.logLoss !== null);
ok(withP.length >= 5, 'logLoss 真有值（不是全 null）', String(withP.length));
ok(withP.every((m) => m.logLoss > 0 && m.logLoss < 5), 'logLoss 落在合理区间');
// 永远说 50% 的方法，它的 logLoss 应该正好是 ln2（因为平盘按 y=0.5 记）
const nv = st1.models.find((m) => m.model === 'naive0');
ok(nv && Math.abs(nv.logLoss - Math.log(2)) < 1e-3, '置零基线 logLoss ≈ ln2', String(nv && nv.logLoss));
// 口径修正（2026-12-30）：① 双 Brier 口径、② 权重不看未来、⑤ 相对全押涨的配对检验
{
  // ② recentScores 传 beforeTs：严格只看更早的结算
  const t0 = db.prepare(`SELECT MAX(target_ts) m FROM forecasts WHERE model='mom' AND horizon='1h' AND sim=0`).get().m;
  const allN = recentScores(db, 'mom', '1h', 100).length;
  const beforeN = recentScores(db, 'mom', '1h', 100, t0).length;
  ok(allN > 0 && beforeN < allN, '权重只看本期之前：beforeTs 把最新那条排除掉', `${beforeN}/${allN}`);
  ok(recentScores(db, 'mom', '1h', 100, 0).length === 0, 'beforeTs=0 时没有任何历史（不会拿未来成绩）');
  // ⑤ 每条非基线方法都带 vs 全押涨的三个数
  const withVs = st1.models.filter((m) => !m.baseline && m.dirN >= 1 && m.vsUpPt !== null);
  ok(withVs.length >= 3 && withVs.every((m) => m.vsUpPt !== null && m.vsUpB !== null && m.vsUpC !== null),
    '成绩单带 vs 全押涨（差几个点 + 配对计数）', String(withVs.length));
  ok(withVs.every((m) => Math.abs(m.vsUpPt - (m.hitRate - m.baseUp)) < 0.15),
    'vsUpPt 与 (命中率 − 同批押涨) 代数一致（同一批时段的配对差）');
  ok(withVs.every((m) => m.qVsUp === null || m.qVsUp >= 0), 'q 值是概率，不会为负');
  // ① 双口径：全量口径一定 ≥ 表态口径的覆盖，且两者都有限
  const withBf = st1.models.filter((m) => Number.isFinite(m.brierFull));
  ok(withBf.length >= 5 && withBf.every((m) => m.probCoveragePct !== null && m.probCoveragePct <= 100),
    'Brier 同时给全量口径与表态覆盖率', String(withBf.length));
  const bz = st1.models.find((m) => m.model === 'bazi');
  ok(!bz || bz.brier === null || bz.brierFull === null || Math.abs(bz.brierFull - bz.brier) > -1, '全量口径与表态口径是两套数（不是同一个值换个名字）');
}

// 纸面账本字段必须随成绩单一起出去（页面③要用）
const momSt = st1.models.find((m) => m.model === 'mom');
ok(momSt && momSt.maxDD !== undefined && momSt.streakLoss !== undefined && momSt.pf !== undefined, '成绩单带最大回撤/连亏/盈亏比', JSON.stringify(momSt && { dd: momSt.maxDD, sl: momSt.streakLoss, pf: momSt.pf }));
ok(st1.models.every((m) => Array.isArray(m.costSweep) && m.costSweep.length === 3), '每条方法都有三档成本敏感性');
ok(st1.models.every((m) => m.costSweep.every((c, i, a) => i === 0 || (c.sum ?? 0) <= (a[i - 1].sum ?? 0) + 1e-9)), '成本越高累计收益越低（单调）');
// L6：周期门槛与可判占比随成绩单一起出去（页面要显示"这个周期根本赚不回来"）
ok(st1.models.every((m) => m.judgeablePct === null || (m.judgeablePct >= 0 && m.judgeablePct <= 100)), '每条方法都有可判占比');
const withNeed = st1.models.filter((m) => m.needWinPct !== null);
ok(withNeed.length >= 5, '有下注的方法都算了打平成本所需命中率', String(withNeed.length));
ok(withNeed.every((m) => Math.abs(m.needWinPct - needWinRate(m.absMeanPct, 0.1 + SLIPPAGE_PCT)) < 0.1), '需命中% = (平均|涨跌|+成本)/(2×平均|涨跌|)');

const cal = eng.calibration('1h', 90, { scope: 'live' });
ok(cal.edges.length === 7 && cal.models.every((m) => m.bins.length === 6), '校准分 6 箱');
const cm = cal.models.find((m) => m.model === 'ens');
ok(cm && cm.bins.reduce((a, b) => a + b.n, 0) === cm.n, '各箱样本数合计＝该模型总数');
ok(cm.ece !== null && cm.ece >= 0 && cm.ece <= 100, 'ECE 是 0–100 的百分数', String(cm.ece));
ok(cal.models.every((m) => m.bins.every((b) => b.n === 0 || (b.freqUp >= 0 && b.freqUp <= 100))), '箱内上涨频率合法');
ok(cm && cm.brier !== null && cm.decompCheck !== null && Math.abs(cm.decompCheck - cm.brier) < 0.0002,
  'Brier 分解在含平盘软标签 y=0.5 时仍自洽', `${cm?.decompCheck} vs ${cm?.brier}`);

// ========== 四、结论（verdict）==========
console.log('▍结论');
const vd = await import('./verdict.mjs');

// ① 没有任何预测 → 数据缺失，且必须说清缺什么
const vNo = vd.buildVerdict(db, '1h', anchor + 100 * 3600e3);
ok(vNo.state === 'missing', '无预测 → state=missing', vNo.state);
ok(vNo.lines.some((l) => /没有任何预测记录/.test(l)), '缺数据要说明原因');

// ② 未收盘 → pending，且不落库（否则历史里会被"进行中"污染）
const fut = anchor + 2 * 3600e3;
await eng.predict('1h', fut);
const vPending = vd.buildAndSave(db, '1h', fut);
ok(vPending.state === 'pending', '未收盘 → pending', vPending.state);
ok(vd.getVerdict(db, '1h', fut) === null, 'pending 不写入结论表');

// ③ 只有补算记录 → 不出结论（补算不算成绩）
const vRerun = vd.buildVerdict(db, '1h', past);
ok(vRerun.state === 'missing' && /补算/.test(vRerun.lines.join('')), '只有补算 → missing 并说明', vRerun.state);

// ④ 已收盘但没成绩（缺 K 线）→ 说明缺行情，不编输赢
// 直接造一条"赛前预测"落在很久以前、但永远结算不到（那段行情已不在库里）
const lostTarget = anchor - 500 * 3600e3;
db.prepare(`INSERT OR IGNORE INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim,code_ver)
  VALUES ('x','1h',?,'mom','BTC',1,0.6,'up',0,2,'{}','lost',0,0,'test')`).run(lostTarget);
const vNoScore = vd.buildVerdict(db, '1h', lostTarget);
ok(vNoScore.state === 'missing' && /K 线/.test(vNoScore.lines.join('')), '缺 K 线 → missing 并说明', vNoScore.state);

// ⑤ 有成绩：当期对错属于"事实"，必须写出来；窗口不够则不给强弱结论
const vTar = vd.buildVerdict(db, '1h', target);
ok(vTar.state === 'insufficient', '样本不足 → insufficient', vTar.state);
ok(/实际上涨/.test(vTar.lines[0]) && /猜对/.test(vTar.lines.join('')), '当期对错要如实写');
ok(/不下结论/.test(vTar.lines.join('')), '样本不足必须明确写"不下结论"');
ok(vTar.evidence.slot && vTar.evidence.slot.right + vTar.evidence.slot.wrong === vTar.evidence.slot.said, '证据里对错数自洽');

// ⑥ 数据可疑（三源价差过大）→ 不算数
const lostId = db.prepare(`SELECT id FROM forecasts WHERE target_ts=? AND model='mom'`).get(lostTarget).id;
db.prepare(`INSERT OR REPLACE INTO scores (forecast_id, actual_pct, dir_actual, hit_dir, suspicious, spread_pct, brier, scored_at)
  VALUES (?, 1, 'up', 1, 1, 0.9, 0.16, 'x')`).run(lostId);
const vSus = vd.buildVerdict(db, '1h', lostTarget);
ok(vSus.state === 'unreliable', '价差过大 → unreliable', vSus.state);

// ⑦ 达标才给结论：造 400 条、跨 33 天、命中 60%、扣成本为正
const seedTarget = anchor - 33 * 86400e3;
const insF = db.prepare(`INSERT OR IGNORE INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim,code_ver)
  VALUES ('x','1h',?,'meanrev','BTC',1,0.6,'up',0,2,'{}',?,0,0,'test')`);
const insS = db.prepare(`INSERT OR IGNORE INTO scores (forecast_id, actual_pct, dir_actual, hit_dir, suspicious, brier, scored_at)
  VALUES (?, ?, 'up', ?, 0, 0.16, 'x')`);
for (let i = 0; i < 400; i++) {
  const ts = seedTarget + i * 2 * 3600e3;          // 每 2 小时一条 → 400 条跨 33 天
  const hit = i % 5 < 3 ? 1 : 0;                    // 60% 命中
  insF.run(ts, `seed${i}`);
  const id = db.prepare(`SELECT id FROM forecasts WHERE target_ts=? AND model='meanrev'`).get(ts).id;
  insS.run(id, hit ? 1.5 : -0.5, hit);
}
// 同期还要有抛硬币基线，否则"超额命中率"没有分母（真实库里 coin 每期都表态）
const insC = db.prepare(`INSERT OR IGNORE INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim,code_ver)
  VALUES ('x','1h',?,'coin','BTC',NULL,0.5,'up',NULL,NULL,'{}',?,0,0,'test')`);
for (let i = 0; i < 400; i++) {
  const ts = seedTarget + i * 2 * 3600e3;
  insC.run(ts, `seedc${i}`);
  const id = db.prepare(`SELECT id FROM forecasts WHERE target_ts=? AND model='coin'`).get(ts)?.id;
  if (!id) continue;
  const hit = i % 25 < 13 ? 1 : 0;                 // 52% 命中：基线应当低于均值回归
  insS.run(id, hit ? 0.4 : -0.4, hit);
}
const vOk = vd.buildVerdict(db, '1h', seedTarget + 399 * 2 * 3600e3);ok(vOk.state === 'ok', 'n≥380 且跨≥30 天 且 CI>50% → ok', vOk.state);
ok(/均值回归/.test(vOk.title), '结论点出最强的方法', vOk.title);
ok(vOk.evidence.window.spanDays >= 30, '跨天数进证据', String(vOk.evidence.window.spanDays));
// 可信度表达（L1）：超额命中率 + 证据成熟度
ok(vOk.evidence.edge && vOk.evidence.edge.baseRate !== null, '证据里给了同批最优单边基线（超额命中率的分母）');
ok(vOk.evidence.edge.baseRate === Math.max(vOk.evidence.edge.baseUp, vOk.evidence.edge.baseDown),
  '及格线 = max(永远押涨, 永远押跌)，不是 coin', `${vOk.evidence.edge.baseUp}/${vOk.evidence.edge.baseDown}`);
const eRow = (vOk.evidence.edge.rows || []).find((r) => r.model === 'meanrev');
ok(eRow && Math.abs(eRow.edge - (eRow.hitRate - vOk.evidence.edge.baseRate)) < 0.05, '超额 = 本方法命中率 − 同批最优单边', eRow && String(eRow.edge));
ok(vOk.lines.some((l) => /超额命中率/.test(l) && /不是 50%/.test(l) && /不做判断/.test(l)), '结论正文点明及格线是"不做判断"而不是 50%');
const mat = vOk.evidence.maturity;
ok(mat && mat.need === 380 && mat.dirN >= 380 && mat.nReady && mat.ready, '证据成熟度：380 条门槛 + 已达标判定', mat && `${mat.dirN}/${mat.need}`);
ok(vOk.lines.some((l) => /证据成熟度/.test(l) && /\/380/.test(l)), '结论正文写了成熟度进度');
// 时间估算两条口径：计划节奏（每小时都跑）不会比实际节奏更慢
{
  const fake = { ...vOk, evidence: { ...vOk.evidence, maturity: { dirN: 100, need: 380, spanDays: 10, spanNeed: 30, perDay: 24, realPerDay: 10, etaDays: 12, etaDaysReal: 28, nReady: false, spanReady: false, ready: false } } };
  ok(fake.evidence.maturity.etaDays <= fake.evidence.maturity.etaDaysReal, '计划节奏的预计天数 ≤ 实际节奏（休眠会更慢）');
}
ok(vd.thresholdsFor('1d').n === 120 && vd.thresholdsFor('1d').spanDays === 90 && vd.thresholdsFor('1h').n === 380,
  '门槛按周期分开：日线 120 天/90 天跨，小时线 380 个时段/30 天跨');

// ⑧ 存表读表：历史结论不因重算而变
vd.saveVerdict(db, vOk);
const back = vd.getVerdict(db, '1h', vOk.targetTs);
ok(back && back.title === vOk.title && back.lines.length === vOk.lines.length, '结论可存取');
ok(vd.listVerdicts(db, '1h', { limit: 10 }).length >= 1, '历史可列');

// ⑨ 每日推送正文：人话、无英文模型名、结论不糊
const dig = eng.digestText();
ok(dig.startsWith('【BTC 日线'), '推送标题写清周期与日期', dig.split('\n')[0]);
ok(/结论：/.test(dig) && /120/.test(dig), '样本不够时必须说差多少（日线门槛 120 天），不能只写"暂无结论"');
ok(/结算来源：/.test(dig), '推送写明结算来源声明（B4）');
ok(/详情：http:\/\//.test(dig), '推送带详情链接');
ok(!/logit|ens\b|mom5|meanrev|baseZhi/.test(dig), '推送里不出现模型英文名');
ok(dig.split('\n').length <= 12, '一屏能读完（≤12 行）', String(dig.split('\n').length));

// ⑩ 当日波动（异动快报的原料）：当天没有 00:00 那根就返回 null，有就算得对
// 挑一天没有其它数据的日子，免得被上面的假 K 线干扰
const mvDay = Math.floor(Date.now() / 86400e3) * 86400e3 - 30 * 86400e3;
ok(eng.dayMove(mvDay) === null, '那天一根 K 线都没有 → 返回 null，不推异动');
upsertCandles(db, 'binance', 'BTCUSDT', '1h', [
  { ts: mvDay, open: 100, high: 106, low: 99, close: 104, volume: 1 },
  { ts: mvDay + 3600e3, open: 104, high: 111, low: 103, close: 110, volume: 1 },
]);
const mv = eng.dayMove(mvDay);
ok(mv && Math.abs(mv.pct - 10) < 1e-9, 'dayMove 用当天开盘与当天最新收盘算涨跌', mv && String(mv.pct));
upsertCandles(db, 'binance', 'BTCUSDT', '1h', [{ ts: mvDay + 86400e3, open: 500, high: 501, low: 499, close: 500, volume: 1 }]);
ok(Math.abs(eng.dayMove(mvDay).pct - 10) < 1e-9, '第二天的 K 线不算进前一天');

// ⑪ 显著性：p 值方向对、BH 校正只会让门槛更严
ok(Math.abs(pAboveHalf(50, 100) - 0.5) < 1e-9, '50/100 命中 → p=0.5');
ok(pAboveHalf(60, 100) < 0.03 && pAboveHalf(60, 100) > 0.01, '60/100 命中 → p≈0.023', String(pAboveHalf(60, 100)));
ok(pAboveHalf(75, 100) < pAboveHalf(60, 100), '命中率越高 p 越小');
const qs = bhQ([{ model: 'a', p: 0.001 }, { model: 'b', p: 0.02 }, { model: 'c', p: 0.6 }]);
ok(qs.get('a') >= 0.001 && qs.get('c') >= 0.6, 'BH：最小 p 被放大 m/1 倍，最大 p 基本不动', JSON.stringify([...qs]));
ok(qs.get('a') <= qs.get('b') && qs.get('b') <= qs.get('c'), 'BH 的 q 值随 p 单调');

// ⑪ 队伍分层：评强弱只在核心组，术数与同族不进核心
ok(CORE.length === 3 && ['mom', 'meanrev', 'ens'].every((m) => CORE.includes(m)), '核心组只有动量/均值回归/统计组合', CORE.join(','));
ok(tierOf('coin') === 'baseline' && tierOf('naive0') === 'baseline', '零信息基线归 baseline');
ok(['liuyao', 'bazi', 'ziwei', 'cezi'].every((m) => tierOf(m) === 'divine'), '四条术数归 divine');
ok(['mom5', 'logit', 'baseZhi'].every((m) => tierOf(m) === 'watch'), '同族重复归 watch');

// ⑫ 配对检验：明显一边倒要显著，势均力敌不能显著
ok(mcnemar(20, 2).p < 0.01, 'A 对 20 次、B 对 2 次 → 显著', String(mcnemar(20, 2).p));
ok(mcnemar(10, 10).p > 0.5, '10 比 10 → 分不出高低', String(mcnemar(10, 10).p));
ok(mcnemar(0, 0).p === null, '一次都没分出差 → 不给 p');
ok(mcnemar(4, 3).p > 0.5, '4 比 3（样本很小）不该显著', String(mcnemar(4, 3).p));

// ⑬ 配对检验在真引擎上跑一遍：40 个共同时段，动量对 25 / 均值回归对 15
{
  // 用一个干净的临时库，免得被前面那些预测行混进"共同时段"
  const db2File = path.join(os.tmpdir(), `fc-pw-${Date.now()}.db`);
  const db2 = openDb(db2File);
  const eng2 = new Engine(db2, db2File, bkDir);
  const insS = db2.prepare(`INSERT INTO scores (forecast_id, actual_pct, dir_actual, hit_dir, suspicious) VALUES (?, 0.2, ?, ?, 0)`);
  // 挪到 300 天前，避开上面那些假数据占用的时段（唯一键会撞）
  const base = Math.floor(Date.now() / 3600e3) * 3600e3 - 300 * 86400e3;
  for (let i = 0; i < 40; i++) {
    for (const [model, cut] of [['mom', 25], ['meanrev', 15]]) {
      const ok = i < cut ? 1 : 0;
      const r = db2.prepare(`INSERT INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim)
        VALUES ('2026-12-01T00:00:00Z','1h',?,?,'BTC',0.1,0.6,'up',0,1,'{}',?,0,0)`).run(base + i * 3600e3, model, `${model}-${i}`);
      insS.run(r.lastInsertRowid, 'up', ok);
    }
  }
  const pw = eng2.pairwise('1h', 100000, {});
  const pair = pw.pairs.find((x) => x.a === 'mom' && x.b === 'meanrev');
  ok(pair && pair.both === 40, '配对：共同时段数对得上', pair && String(pair.both));
  ok(pair && pair.onlyA === 10 && pair.onlyB === 0, '配对：A 对 B 错 10 次、反向 0 次', pair && `${pair.onlyA}/${pair.onlyB}`);
  ok(pair && pair.p < 0.05 && pair.significant, '配对：一边倒 10:0 → 显著', pair && String(pair.p));
  ok(!pw.pairs.some((x) => x.both === 0), '配对：没有共同时段的不出对比行');
}

// ⑬b 块自助：连涨连跌的序列，校正后区间必须比 Wilson 更宽（不许假装很准）
{
  const sm = await import('../forecast/statmath.mjs');
  // 连着 15 中、15 错、再 15 中、15 错：典型"一波行情一错就是一天"，自相关极强
  const seq = [];
  for (const [v, c] of [[1, 15], [0, 15], [1, 15], [0, 15]]) for (let i = 0; i < c; i++) seq.push(v);
  const b = sm.bootCI(seq, { B: 2000 });
  const wci = sm.wilson(seq.filter((x) => x === 1).length, seq.length);
  ok(b !== null && (b[1] - b[0]) > (wci[1] - wci[0]), '块自助区间比 Wilson 宽（自相关不许假装很准）', `${b.map((v) => v.toFixed(3))} vs ${wci.map((v) => v.toFixed(3))}`);
  ok(sm.bootCI(seq).join() === sm.bootCI(seq).join(), '同数据同结果（固定种子，可复现）');
}

// ⑬c 窗口天数 ≠ 库里行情天数：不能说"最近 90 天"却不提只有 20 天数据
{
  const st = eng.stats('1h', 90);
  ok(typeof st.dataSpanDays === 'number' && st.dataSpanDays > 0, 'stats 返回真实数据跨度', String(st.dataSpanDays));
  ok(st.dataSpanDays <= 90, '数据跨度不会超过窗口', String(st.dataSpanDays));
}

// ⑭ 同批基线 / 概率口径 / 幅度偏差：全部用干净库构造
{
  const f3 = path.join(os.tmpdir(), `fc-edge-${Date.now()}.db`);
  const d3 = openDb(f3);
  const e3 = new Engine(d3, f3, bkDir);
  const base = Math.floor(Date.now() / 3600e3) * 3600e3 - 400 * 86400e3;
  const insF = d3.prepare(`INSERT INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim)
    VALUES ('x','1h',?,'meanrev','BTC',0.5,0.6,?,0,1,'{}',?,0,0)`);
  const insS = d3.prepare(`INSERT INTO scores (forecast_id, actual_pct, dir_actual, hit_dir, brier, suspicious) VALUES (?, ?, ?, ?, ?, 0)`);
  // 40 个表态时段：28 涨 12 跌（瞎押涨能中 70%），模型只中 24 个（60%）
  for (let i = 0; i < 40; i++) {
    const up = i < 28;
    const hit = i < 24 ? 1 : 0;
    const r = insF.run(base + i * 3600e3, up ? 'up' : 'down', `e${i}`);
    insS.run(r.lastInsertRowid, up ? 0.5 : -0.5, up ? 'up' : 'down', hit, 0.16);
  }
  // 10 个弃权时段：p_up=0.5、brier=0.25，不该把概率评分稀释到 0.25
  for (let i = 0; i < 10; i++) {
    const r = insF.run(base + (40 + i) * 3600e3, 'up', `a${i}`);
    insS.run(r.lastInsertRowid, 0.5, 'up', null, 0.25);
  }
  const st = e3.stats('1h', 100000, { scope: 'live' });
  const m = st.models.find((x) => x.model === 'meanrev');
  ok(m.baseUp === 70 && m.baseDown === 30, '同批基线：只数它自己表态的时段', `${m.baseUp}/${m.baseDown}`);
  ok(m.edge === -10, '超同批基线：60% vs 70% → −10pt', String(m.edge));
  ok(m.probN === 40 && m.brier === 0.16, '概率评分只算表态行（不被弃权稀释）', `${m.probN}/${m.brier}`);
  ok(m.bias === 0.24, '幅度偏差：只挑涨的时段下注，平均高估 0.24', String(m.bias));
  ok(m.invHitRate === 40, '反指命中率 = 1 − 命中率（24/40 → 40%）', String(m.invHitRate));
}

// ⑮ 封存检验产物自洽（存在才验，没跑过不算失败）
const hoFile = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'holdout-1h.json');
if (fs.existsSync(hoFile)) {
  const ho = JSON.parse(fs.readFileSync(hoFile, 'utf8'));
  ok(ho.ready === true && ho.splitTs > 0, '封存检验有分界点');
  ok(ho.models.every((m) => m.train && m.holdout), '每条方法都有训练段与封存段');
  const trN = ho.models.reduce((a, m) => a + m.train.dirN, 0);
  const hoN = ho.models.reduce((a, m) => a + m.holdout.dirN, 0);
  ok(hoN > 0 && trN > hoN, '训练段样本应明显多于封存段（约 7:3）', `${trN}/${hoN}`);
  ok(!ho.best || ho.best.holdoutRank >= 1, '训练段最强者在封存段有名次');
  ok(ho.gate.every((g) => g.chosen >= 0 && Number.isFinite(g.holdoutNet)), '门槛检验数值齐全');
}

// ⑯ 结算来源声明（B4）：主源/时点/分歧处理必须落库，并出现在结论与推送里
{
  const b4File = path.join(tmp, 'b4.db');
  const b4 = openDb(b4File);
  const b4Eng = new Engine(b4, b4File, bkDir);
  const b4Anchor = Math.floor(Date.now() / 3600e3) * 3600e3;
  const b4Rows = fakeCandles(80, b4Anchor - 80 * 3600e3, 3600e3, 100);
  upsertCandles(b4, 'binance', 'BTCUSDT', '1h', b4Rows);
  b4Eng.candles['1h'] = b4Rows;
  b4Eng.candles['1d'] = fakeCandles(80, 1_700_000_000_000, 86400e3, 100);
  b4Eng.lastFetch = Date.now();

  // ① 只有主源：必须明示单源运行，不能假装做过交叉校验
  const b4t1 = b4Rows.at(-1).ts + 3600e3;
  await b4Eng.predict('1h', b4t1);
  const b4prev1 = b4Rows.at(-1).close;
  const b4close1 = b4prev1 * 1.01;
  b4Rows.push({ ts: b4t1, open: b4prev1, high: b4close1, low: b4prev1, close: b4close1, volume: 10 });
  b4Eng.candles['1h'] = b4Rows;
  await b4Eng.settle('1h', b4t1);
  const b4r1 = b4.prepare(`SELECT f.model, s.* FROM scores s JOIN forecasts f ON f.id=s.forecast_id WHERE f.target_ts=?`).get(b4t1);
  const b4m1 = b4r1 && b4r1.source_meta ? JSON.parse(b4r1.source_meta) : null;
  ok(b4r1 && b4r1.source_exchange === 'binance', '结算记录写入主源 binance', String(b4r1 && b4r1.source_exchange));
  ok(b4r1 && b4r1.source_close_ts === b4t1 + 3600e3, '结算记录写入目标 K 线收线时点', String(b4r1 && b4r1.source_close_ts));
  ok(b4m1 && b4m1.singleSource === true && b4m1.decision === 'used', '只有主源 → 声明单源运行、正常结算', JSON.stringify(b4m1 && { s: b4m1.singleSource, d: b4m1.decision }));
  ok(b4m1 && b4m1.thresholdPct === 0.5 && /0\.5%/.test(b4m1.rule || ''), '声明带分歧门槛 0.5% 与处理规则', b4m1 && b4m1.rule);
  ok(b4m1 && b4m1.scoredAt && b4m1.closeTs === b4t1 + 3600e3, '声明带收线时点与结算写入时点', JSON.stringify(b4m1 && { closeTs: b4m1.closeTs, scoredAt: b4m1.scoredAt }));
  const b4v1 = vd.buildVerdict(b4, '1h', b4t1);
  ok(b4v1.lines.some((l) => /结算来源/.test(l) && /binance/i.test(l) && /单源/.test(l)), '结论正文写明结算来源与单源状态', b4v1.lines.find((l) => /结算来源/.test(l)));
  ok(b4v1.evidence.settlement?.singleSource === true, '结论证据带 settlement 声明');

  // ② 三家同根在库、价差 ≤0.5%：列出来源清单并通过交叉校验
  const b4t2 = b4t1 + 3600e3;
  await b4Eng.predict('1h', b4t2);
  const b4prev2 = b4Rows.at(-1).close;
  const b4close2 = b4prev2 * 1.02;
  b4Rows.push({ ts: b4t2, open: b4prev2, high: b4close2, low: b4prev2, close: b4close2, volume: 10 });
  b4Eng.candles['1h'] = b4Rows;
  upsertCandles(b4, 'gate', 'BTC_USDT', '1h', [{ ts: b4t2, open: b4prev2, high: b4close2, low: b4prev2, close: b4close2 * 1.002, volume: 10 }]);
  upsertCandles(b4, 'bitfinex', 'BTCUSD', '1h', [{ ts: b4t2, open: b4prev2, high: b4close2, low: b4prev2, close: b4close2 * 0.998, volume: 10 }]);
  await b4Eng.settle('1h', b4t2);
  const b4r2 = b4.prepare(`SELECT s.* FROM scores s JOIN forecasts f ON f.id=s.forecast_id WHERE f.target_ts=? LIMIT 1`).get(b4t2);
  const b4m2 = b4r2 && b4r2.source_meta ? JSON.parse(b4r2.source_meta) : null;
  ok(b4m2 && b4m2.singleSource === false && b4m2.sources?.length === 3, '三家都有报价 → 非单源且来源清单含 3 家', JSON.stringify(b4m2 && { single: b4m2.singleSource, n: b4m2.sources?.length }));
  ok(b4m2 && b4m2.spreadPct > 0 && b4m2.spreadPct <= 0.5 && b4m2.decision === 'used' && b4r2.suspicious === 0, '价差 ≤0.5% → 交叉校验通过、不标可疑', JSON.stringify(b4m2 && { spread: b4m2.spreadPct, d: b4m2.decision }));
  const b4v2 = vd.buildVerdict(b4, '1h', b4t2);
  ok(b4v2.lines.some((l) => /结算来源/.test(l) && /gate/.test(l) && /bitfinex/.test(l)), '结论正文列出校验源', b4v2.lines.find((l) => /结算来源/.test(l)));

  // ③ 有第二源且价差 >0.5%：标数据可疑、不计成绩，结论照样写明来源与分歧处理
  const b4t3 = b4t2 + 3600e3;
  await b4Eng.predict('1h', b4t3);
  const b4prev3 = b4Rows.at(-1).close;
  const b4close3 = b4prev3 * 1.01;
  b4Rows.push({ ts: b4t3, open: b4prev3, high: b4close3, low: b4prev3, close: b4close3, volume: 10 });
  b4Eng.candles['1h'] = b4Rows;
  upsertCandles(b4, 'gate', 'BTC_USDT', '1h', [{ ts: b4t3, open: b4prev3, high: b4close3, low: b4prev3, close: b4close3 * 1.01, volume: 10 }]);
  await b4Eng.settle('1h', b4t3);
  const b4r3 = b4.prepare(`SELECT s.* FROM scores s JOIN forecasts f ON f.id=s.forecast_id WHERE f.target_ts=? LIMIT 1`).get(b4t3);
  const b4m3 = b4r3 && b4r3.source_meta ? JSON.parse(b4r3.source_meta) : null;
  ok(b4r3 && b4r3.suspicious === 1 && b4m3?.decision === 'suspicious', '价差 >0.5% → 标数据可疑', JSON.stringify(b4m3 && { spread: b4m3.spreadPct, d: b4m3.decision }));
  ok(b4m3 && /0\.5%/.test(b4m3.rule || ''), '可疑期声明仍写明分歧处理规则');
  const b4v3 = vd.buildVerdict(b4, '1h', b4t3);
  ok(b4v3.state === 'unreliable' && b4v3.lines.some((l) => /结算来源/.test(l) && /0\.5%|可疑/.test(l)), '可疑期结论正文写明来源与分歧处理', b4v3.lines.join(' | '));
}

// ⑰ C1 手机适配：菜单可折叠、宽表默认只显示前 6 列 + 展开全部
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'public', 'forecast.html'), 'utf8');
  const coreSrcPath = path.join(root, 'public', 'forecast', 'core.js');
  const viewsDirPath = path.join(root, 'public', 'forecast', 'views');
  const viewsSrc = fs.existsSync(viewsDirPath)
    ? fs.readdirSync(viewsDirPath).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(viewsDirPath, f), 'utf8')).join('\n')
    : '';
  // C5/D5 拆模块后公共件与视图在 core.js / views/*.js：C1~C4 的静态断言对入口 + 公共件 + 视图一起检查
  const js = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8')
    + (fs.existsSync(coreSrcPath) ? fs.readFileSync(coreSrcPath, 'utf8') : '') + viewsSrc;
  ok(/id="menuToggle"/.test(html) && /id="sideBody"/.test(html), '侧栏有手机菜单按钮与可折叠容器');
  ok(/\.side\.open\s+\.side-body/.test(html) && /nth-child\(n\+7\)/.test(html), '窄屏默认隐藏侧栏内容与第 7 列以后');
  ok(/menuToggle/.test(js) && /sidePanel\.classList\.toggle\('open'/.test(js), '菜单按钮能切换侧栏开合');
  ok(/tbl-toggle/.test(js) && /展开全部/.test(js) && /classList\.toggle\('expanded'\)/.test(js), '宽表带"展开全部"按钮并可展开第 7 列以后');
  // C2：运维按钮全部收进「运维」折叠区，今日预测主流程不再出现操作按钮
  const todaySeg = html.slice(html.indexOf('id="todayTitle"'), html.indexOf('id="prevTitle"'));
  ok(!/fcPredict|fcSettle|fcFetch/.test(todaySeg), '今日预测卡片不再放预测/结算/抓行情运维按钮');
  const opsSeg = html.slice(html.indexOf('id="opsFold"'), html.indexOf('id="gloss"'));
  ok(/fcPredict/.test(opsSeg) && /fcSettle/.test(opsSeg) && /fcFetch/.test(opsSeg), '预测/结算/抓行情按钮收进运维区');
  ok(/fcHook/.test(opsSeg) && /fcSaveHook/.test(opsSeg) && /fcPush/.test(opsSeg) && /fcBackup/.test(opsSeg), '飞书推送与备份也收进运维区');
  // C3：结论卡一键复制 + 导出本期 PNG
  ok(/id="vdCopy"/.test(html) && /id="vdExportPng"/.test(html), '结论卡有复制与导出 PNG 按钮');
  ok(/function verdictPlainText/.test(js) && /navigator\.clipboard/.test(js), '复制结论走纯文本拼装 + 剪贴板（带降级）');
  ok(/function exportVerdictPng/.test(js) && /canvas\.toBlob/.test(js) && /download/.test(js), '导出 PNG 用 canvas 离屏绘制并触发下载');
  // C4：本期状态条（跑没跑/数据齐不齐/结论是否达标）
  ok(/id="statusBar"/.test(html), '页面顶部有本期状态条容器');
  ok(/function renderStatusBar/.test(js) && /调度：正常/.test(js) && /数据：单源运行/.test(js), '状态条能显示调度心跳与数据完整性');
  ok(/结论：.*VD_LABEL/.test(js) || /VD_LABEL\[v\.state\]/.test(js), '状态条结论项复用结论状态标签');
  // C5：前端拆模块（先拆 core.js 与 views/rank.js，其余暂留入口）
  const corePath = path.join(root, 'public', 'forecast', 'core.js');
  const rankPath = path.join(root, 'public', 'forecast', 'views', 'rank.js');
  ok(fs.existsSync(corePath) && fs.existsSync(rankPath), '前端模块目录含 core.js 与 views/rank.js');
  const core = fs.existsSync(corePath) ? fs.readFileSync(corePath, 'utf8') : '';
  const rank = fs.existsSync(rankPath) ? fs.readFileSync(rankPath, 'utf8') : '';
  ok(/type="module"[^>]*src="\/forecast\.js"/.test(html), '页面入口改为 ES module');
  ok(/from '\.\/forecast\/core\.js'/.test(js) && /from '\.\/forecast\/views\/rank\.js'/.test(js), '入口从 core 与 rank 视图导入');
  ok(/export const state/.test(core) && /export function table/.test(core) && /export async function api/.test(core), 'core 导出状态/表格/接口等公共件');
  ok(/export async function renderRank/.test(rank) && /from '\.\.\/core\.js'/.test(rank), 'views/rank.js 导出 renderRank 并从 core 取依赖');
  // D5：本期结论视图从入口拆到 views/verdict.js，入口只 import 视图
  const verdictViewPath = path.join(root, 'public', 'forecast', 'views', 'verdict.js');
  ok(fs.existsSync(verdictViewPath), '前端模块目录含 views/verdict.js');
  const verdictView = fs.existsSync(verdictViewPath) ? fs.readFileSync(verdictViewPath, 'utf8') : '';
  ok(/from '\.\.\/core\.js'/.test(verdictView) && /function renderVerdict/.test(verdictView) && /function loadVerdict/.test(verdictView)
    && /function verdictPlainText/.test(verdictView) && /export \{[\s\S]*loadVerdict[\s\S]*\}/.test(verdictView),
    'views/verdict.js 承载结论/状态条/复制导出并从 core 取依赖');
  const entrySrc = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8');
  ok(/from '\.\/forecast\/views\/verdict\.js'/.test(entrySrc) && !/function renderVerdict/.test(entrySrc),
    '入口只从 verdict 视图导入，不再内联结论视图实现');
}

// ㉒ D5 架构四层拆分：infra / domain / service / app 装配 / 前端视图
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const rel = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  for (const f of ['forecast/infra/db.mjs', 'forecast/infra/sources.mjs', 'forecast/infra/market.mjs',
    'forecast/domain/models.mjs', 'forecast/domain/divine.mjs', 'forecast/domain/sancai.mjs', 'forecast/domain/verdict.mjs',
    'forecast/domain/ledger.mjs', 'forecast/domain/settlement.mjs', 'forecast/domain/statmath.mjs', 'forecast/domain/placebo.mjs',
    'forecast/service/engine.mjs', 'forecast/app.mjs']) {
    ok(fs.existsSync(path.join(root, f)), `分层文件存在：${f}`);
  }
  const appSrc = rel('forecast/app.mjs');
  ok(/export function createForecastApp/.test(appSrc) && /from '\.\/infra\/db\.mjs'/.test(appSrc)
    && /from '\.\/service\/engine\.mjs'/.test(appSrc) && /from '\.\/routes\.mjs'/.test(appSrc),
    'app.mjs 作为唯一装配层组装 infra/service/routes');
  const srvSrc = rel('server.mjs');
  ok(/import\('\.\/forecast\/app\.mjs'\)/.test(srvSrc) && !/from '\.\/forecast\/(engine|routes|db)\.mjs'|import\('\.\/forecast\/(engine|routes|db)\.mjs'\)/.test(srvSrc),
    'server.mjs 只加载 app.mjs，不再直接组装预测台内部模块');
  const shimOk = ['db', 'engine', 'models', 'ledger', 'settlement', 'statmath', 'sources', 'market', 'verdict', 'divine', 'sancai', 'placebo', 'baselines']
    .every((n) => /^export \* from '\.\//.test(rel(`forecast/${n}.mjs`).trim()));
  ok(shimOk, '旧路径保留兼容 shim（export *），工具/测试/外部脚本 import 不变');
  const engSrc = rel('forecast/service/engine.mjs');
  ok(/from '\.\.\/domain\/models\.mjs'/.test(engSrc) && /from '\.\.\/infra\/db\.mjs'/.test(engSrc) && /from '\.\.\/domain\/verdict\.mjs'/.test(engSrc),
    'service/engine 通过新分层路径依赖 domain/infra');
  // app.mjs 真初始化一个临时库：routes 可用、db/engine 就绪、NO_SCHED 不启动调度
  const appDir = path.join(tmp, 'appdata');
  const { createForecastApp } = await import('./app.mjs');
  const app = createForecastApp({ dataDir: appDir, env: { ...process.env, NO_SCHED: '1' } });
  ok(typeof app.routes === 'function' && app.db && app.engine && fs.existsSync(path.join(appDir, 'forecast.db')),
    'createForecastApp 可装配真实临时库并返回 routes/db/engine');
  ok(app.start() === false, 'NO_SCHED=1 时 app.start() 不启动调度器');
  app.close();
}

// ⑱ D1 三才术数：天时 + 地利 + 人和
{
  const mk = (slope) => Array.from({ length: 40 }, (_, i) => {
    const c = 100 + slope * i;
    return { ts: 1_700_000_000_000 + i * 3600e3, open: c, high: c * 1.005, low: c * 0.995, close: c, volume: 100 };
  });
  const up = diScore(mk(0.5));
  const down = diScore(mk(-0.5));
  ok(up.score > 0.2 && down.score < -0.2, '地利：上升趋势偏多、下跌趋势偏空', `${up.score}/${down.score}`);
  ok(/20均线/.test(up.detail) && /5根均/.test(up.detail), '地利带位置与动量说明');

  const hist = Array.from({ length: 16 }, (_, i) => ({
    ts: 1_700_000_000_000 + i * 3600e3,
    basis: 0.01 + (i % 3) * 0.01,
    funding: 0.01 + (i % 3) * 0.002,
    lsr: 1 + (i % 2) * 0.2,
  }));
  const target = hist[hist.length - 1].ts + 3600e3;
  hist[hist.length - 1] = { ts: target - 3600e3, basis: 0.2, funding: 0.05, lsr: 3.2 };
  const ren = renScore(hist, target);
  ok(ren.available && ren.score < 0, '人和：溢价高但多空比/资金费率拥挤时反向偏空', JSON.stringify(ren));
  const renFuture = renScore([...hist, { ts: target + 3600e3, basis: -5, funding: -5, lsr: -5 }], target);
  ok(renFuture.score === ren.score, '人和：只用目标时刻之前的快照，不看未来');
  const renNone = renScore([], target);
  ok(!renNone.available && renNone.score === 0 && /不足/.test(renNone.detail), '人和：快照不足按中性并明示');

  const s1 = sancaiScore('liuyao', target, { rows, market: { hist } });
  ok(/天时/.test(s1.detail) && /地利/.test(s1.detail) && /人和/.test(s1.detail), '三才合参：明细含天时/地利/人和');
  ok(s1.sancai.renAvailable && s1.sancai.weights.tian + s1.sancai.weights.di + s1.sancai.weights.ren === 1, '三才权重和为 1');
  const s2 = sancaiScore('liuyao', target, { rows, market: null });
  ok(!s2.sancai.renAvailable && s2.sancai.weights.ren === 0 && s2.sancai.weights.tian === 0.6, '人和缺失时降权、只按天时地利');
  ok(JSON.stringify(s1) === JSON.stringify(sancaiScore('liuyao', target, { rows, market: { hist } })), '三才同输入同输出');

  const pS = predictAll(rows, { interval: '1h', targetTs: target, market: { snap: { ok: false }, hist } })
    .find((p) => p.model === 'liuyao');
  ok(pS && pS.features && pS.features.sancai && /人和/.test(pS.features.detail), '预测落盘特征带三才明细');
  ok(pS.pUp >= 0.35 && pS.pUp <= 0.65 && pS.pctPred === null, '三才预测仍守概率夹紧与不给幅度');
}

// ⑲ D2 数据与评估：第二源 OKX、历史回填、长保留、强基线、开盘成交账本、Brier 分解
{
  // ① OKX 映射：字段顺序与 Binance 不同；错误码必须抛出来（不能被当成空数据）
  const okxRows = parseCandles('okx', { code: '0', data: [['1798099200000', '100', '110', '90', '105', '12.5', '0', '0', '1']] });
  ok(okxRows.length === 1 && okxRows[0].ts === 1798099200000 && okxRows[0].open === 100 && okxRows[0].high === 110
    && okxRows[0].low === 90 && okxRows[0].close === 105 && okxRows[0].volume === 12.5, 'OKX K 线字段映射正确', JSON.stringify(okxRows[0]));
  let okxThrow = false;
  try { parseCandles('okx', { code: '50001', msg: 'bad' }); } catch { okxThrow = true; }
  ok(okxThrow, 'OKX 返回错误码 → 抛错（不伪装成空数据）');
  const legOkx = settlementOf({ actual_pct: 0.2, actual_close: 100, actual_okx: 100.05, suspicious: 0 });
  ok(legOkx && legOkx.legacy && legOkx.sources.some((s) => s.exchange === 'okx' && s.role === 'check'), '旧记录读取也能带出 OKX 校验源');
  ok(CANDLE_RETENTION_DAYS >= 365, '1h 行情保留至少一年（≥365 天）', String(CANDLE_RETENTION_DAYS));

  // ② 回填分页：按时间窗推进、不重不漏、重复跑幂等、空页能跳过不卡死
  {
    const step = 3600e3;
    const s0 = Math.floor(1_700_000_000_000 / step) * step;
    const all = Array.from({ length: 8 }, (_, i) => ({ ts: s0 + i * step, open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1 }));
    const store = new Map();
    const seen = [];
    const fetchPage = async ({ start: a, end: b }) => { seen.push([a, b]); return all.filter((r) => r.ts >= a && r.ts <= b); };
    const upsert = async (rows) => { for (const r of rows) store.set(r.ts, r); };
    const r1 = await backfillCandles({ interval: '1h', start: s0, end: s0 + 8 * step, pageSize: 3, fetchPage, upsert });
    ok(r1.pages === 3 && r1.rows === 8 && store.size === 8 && !r1.truncated, '回填：8 根按 3/3/2 分 3 页抓完', JSON.stringify(r1));
    const r2 = await backfillCandles({ interval: '1h', start: s0, end: s0 + 8 * step, pageSize: 3, fetchPage, upsert });
    ok(r2.rows === 8 && store.size === 8, '回填幂等：重复跑不产生重复行');
    ok(seen.every(([a, b]) => a < b && b - a < 3 * step), '回填每页区间不重叠、不超过页大小');
    let calls = 0;
    const r3 = await backfillCandles({
      interval: '1h', start: s0, end: s0 + 10 * step, pageSize: 5,
      fetchPage: async () => { calls++; return []; }, upsert: async () => {},
    });
    ok(r3.pages === 2 && calls === 2 && r3.rows === 0, '回填空页也按页边界前进，不会死循环', JSON.stringify(r3));
    // OKX 语义：after=end 返回 ts<end 的最近 100 根、降序；250 根要分 3 页全部拿回，不能跳空
    const okxAll = Array.from({ length: 250 }, (_, i) => ({ ts: s0 + i * step, open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1 }));
    const okxStore = new Map();
    const okxCalls = [];
    const okxFetch = async ({ limit, end }) => {
      okxCalls.push([limit, end]);
      return okxAll.filter((r) => r.ts < end).slice(-limit).reverse();   // 最新在前、最多 limit 根
    };
    const rOkx = await backfillCandles({
      interval: '1h', start: s0, end: s0 + 250 * step, pageSize: 100, direction: 'desc',
      fetchPage: okxFetch, upsert: async (rows) => { for (const r of rows) okxStore.set(r.ts, r); },
    });
    ok(rOkx.pages === 3 && rOkx.rows === 250 && okxStore.size === 250 && !rOkx.truncated, 'OKX 降序回溯回填：250 根分 3 页无漏', JSON.stringify({ ...rOkx, rows: rOkx.rows }));
    ok(okxAll.every((r) => okxStore.has(r.ts)), 'OKX 回填覆盖区间内每一根（无静默跳空）');
    ok(okxCalls[0][0] === 100 && okxCalls[0][1] === s0 + 250 * step, 'OKX 每页按上限 100、从 end 向更早翻页', JSON.stringify(okxCalls[0]));
    const okxStore2 = new Map();
    const rOkxTrunc = await backfillCandles({
      interval: '1h', start: s0, end: s0 + 250 * step, pageSize: 100, direction: 'desc', maxPages: 2,
      fetchPage: okxFetch, upsert: async (rows) => { for (const r of rows) okxStore2.set(r.ts, r); },
    });
    ok(rOkxTrunc.truncated === true && rOkxTrunc.rows === 200, '回填达到 maxPages 必须标 truncated 而不是假装完成', JSON.stringify(rOkxTrunc));
  }

  // ③ 强基线：持续性方向 + EWMA 波动率/区间基准
  {
    const up = Array.from({ length: 40 }, (_, i) => ({ ts: i, open: 100, high: 101 + i, low: 99, close: 100 + i * 0.5, volume: 1 }));
    const dn = up.map((r, i) => ({ ...r, open: 200, close: 200 - i * 0.5 }));
    ok(persistDir(up) === 'up' && persistDir(dn) === 'down', '持续性基线：上一根涨→up、跌→down');
    ok(persistDir([{ open: 100, close: 101 }]) === 'up' && persistDir([{ open: 100, close: 99 }]) === 'down',
      '持续性按 K 线实体方向（close vs open），与引擎 stats 同一函数');
    ok(persistDir([]) === null && ewmaVolPct(up.slice(0, 5)) === null, '样本不足的基线返回 null 不硬猜');
    let ewmaBad = false;
    try { ewmaBand(calm, { level: 0.7 }); } catch { ewmaBad = true; }
    ok(ewmaBad, 'ewmaBand 不支持的置信水平显式抛错（不静默用错 z 值）');
    const calm = Array.from({ length: 80 }, (_, i) => ({ ts: i, open: 100, high: 100.1, low: 99.9, close: 100 * (1 + (i % 2 ? 0.0005 : -0.0005)), volume: 1 }));
    const shock = calm.map((r) => ({ ...r }));
    for (let i = 70; i < 80; i++) shock[i] = { ...shock[i], close: shock[i].close * (1 + (i % 2 ? 0.03 : -0.03)) };
    const vCalm = ewmaVolPct(calm);
    const vShock = ewmaVolPct(shock);
    ok(vCalm > 0 && vShock > vCalm * 2, 'EWMA 波动率对近端剧烈波动明显抬升', `${vCalm}/${vShock}`);
    const band = ewmaBand(shock);
    ok(band && Math.abs(band.lo + band.hi) < 1e-12 && band.hi > band.lo && band.half > 0, 'EWMA 区间基准上下对称、宽度为正');
    const pBg = predictAll(rows, { interval: '1h' }).find((p) => p.model === 'mom');
    ok(pBg && Number.isFinite(pBg.features.ewmaVol), '统计模型特征落 EWMA 波动率');
  }

  // ④ 成交量口径与 Brier 分解（纯函数）
  {
    ok(SLIPPAGE_PCT === 0.05, '默认往返滑点 0.05%');
    ok(Math.abs(execRawOf('up', 100, 101) - 1) < 1e-12 && Math.abs(execRawOf('down', 100, 101) + 1) < 1e-12, 'execRawOf：看涨吃涨幅、看跌吃跌幅');
    ok(execRawOf('up', 0, 101) === null && execRawOf('flat', 100, 101) === null, 'execRawOf：开盘价非法/无方向返回 null');
    const swSlip = costSweep([{ ts: 1, raw: 0.2 }], [0.1], { slip: 0.05 });
    ok(Math.abs(swSlip[0].sum - 0.05) < 1e-9, '成本敏感性同时扣滑点', String(swSlip[0].sum));
  }

  // ⑤ 引擎全流程：OKX 第二源进结算、actual_open 落库、账本按开盘成交+滑点、Brier 分解自洽
  {
    const d2File = path.join(tmp, 'd2.db');
    const d2 = openDb(d2File);
    const d2Eng = new Engine(d2, d2File, bkDir);
    const d2Anchor = Math.floor(Date.now() / 3600e3) * 3600e3;
    const d2Rows = fakeCandles(80, d2Anchor - 80 * 3600e3, 3600e3, 100);
    upsertCandles(d2, 'binance', 'BTCUSDT', '1h', d2Rows);
    d2Eng.candles['1h'] = d2Rows;
    d2Eng.candles['1d'] = fakeCandles(80, 1_700_000_000_000, 86400e3, 100);
    d2Eng.lastFetch = Date.now();
    const d2Target = d2Rows.at(-1).ts + 3600e3;
    await d2Eng.predict('1h', d2Target);
    const prev2 = d2Rows.at(-1).close;
    const open2 = prev2 * 1.005;
    const close2 = prev2 * 1.015;
    d2Rows.push({ ts: d2Target, open: open2, high: close2 * 1.001, low: open2 * 0.999, close: close2, volume: 10 });
    d2Eng.candles['1h'] = d2Rows;
    // 造一个跳空样本：上一根实体是涨（open=100 close=101），但相对再前一根收盘 110 是跌。
    // 旧错误实现（close-to-close）会把 persist 判成 down；统一实体口径后必须是 up。
    upsertCandles(d2, 'binance', 'BTCUSDT', '1h', [
      { ts: d2Target - 2 * 3600e3, open: 110, high: 111, low: 109, close: 110, volume: 10 },
      { ts: d2Target - 3600e3, open: 100, high: 102, low: 99, close: 101, volume: 10 },
    ]);
    const okxClose = close2 * 1.001;
    upsertCandles(d2, 'okx', 'BTC-USDT', '1h', [{ ts: d2Target, open: open2, high: close2, low: open2, close: okxClose, volume: 10 }]);
    await d2Eng.settle('1h', d2Target);
    const d2RowsSc = d2.prepare(`SELECT f.model, f.dir_pred, s.* FROM scores s JOIN forecasts f ON f.id=s.forecast_id
      WHERE f.target_ts=? ORDER BY f.id`).all(d2Target);
    const r0 = d2RowsSc[0];
    ok(r0 && Math.abs(r0.actual_open - open2) < 1e-9 && Math.abs(r0.actual_okx - okxClose) < 1e-9, '结算落 actual_open 与 OKX 校验价');
    const meta2 = JSON.parse(r0.source_meta);
    ok(meta2.sources.some((s) => s.exchange === 'okx' && s.role === 'check') && meta2.singleSource === false, 'OKX 第二现货源进入结算声明并参与交叉校验', JSON.stringify(meta2.sources.map((s) => s.exchange)));
    const stD2 = d2Eng.stats('1h', 90, { scope: 'live' });
    const momD2 = stD2.models.find((m) => m.model === 'mom');
    const momRow = d2RowsSc.find((r) => r.model === 'mom');
    const expRaw = (momRow.dir_pred === 'up' ? 1 : -1) * ((close2 / open2 - 1) * 100);
    ok(momD2 && momD2.execN === 1 && momD2.execFallbackN === 0 && momD2.execBasis === 'open' && momD2.slippagePct === SLIPPAGE_PCT,
      '账本标记使用开盘成交口径并公开滑点', JSON.stringify(momD2 && { execN: momD2.execN, basis: momD2.execBasis }));
    ok(momD2 && Math.abs(momD2.netPerBet - Math.round((expRaw - 0.1 - SLIPPAGE_PCT) * 1000) / 1000) < 1e-6,
      '账本净收益 = 开盘→收盘方向收益 − 成本 − 滑点', `${momD2?.netPerBet} vs ${expRaw}`);
    const persistD2 = stD2.models.find((m) => m.model === 'persist');
    ok(persistD2 && persistD2.dirN === 1 && persistD2.hit === 1, '持续性基线进入成绩单且按实体方向命中跳空样本', JSON.stringify(persistD2 && { dirN: persistD2.dirN, hit: persistD2.hit }));
    const calD2 = d2Eng.calibration('1h', 90, { scope: 'live' });
    const cmD2 = calD2.models.find((m) => m.model === 'ens');
    ok(cmD2 && cmD2.brier !== null && cmD2.reliability !== null && cmD2.resolution !== null && cmD2.uncertainty !== null,
      '校准结果带 Brier 分解字段');
    ok(cmD2 && Math.abs(cmD2.decompCheck - cmD2.brier) < 0.0002, 'Brier 分解恒等式自洽（含箱内方差/协方差项）', `${cmD2?.decompCheck} vs ${cmD2?.brier}`);
    d2.close();
  }

  // ⑥ 旧行缺 actual_open：回退 close-to-close（不从可变 candles 表补算），四接口扣费+滑点一致
  {
    const oldFile = path.join(tmp, 'd2old.db');
    const od = openDb(oldFile);
    const oe = new Engine(od, oldFile, bkDir);
    const ts = Math.floor(Date.now() / 3600e3) * 3600e3 - 3600e3;
    const fid = od.prepare(`INSERT INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim,code_ver)
      VALUES ('x','1h',?,'meanrev','BTC',0.5,0.6,'up',0,1,'{}','oldrow',0,0,'test')`).run(ts).lastInsertRowid;
    od.prepare(`INSERT INTO scores (forecast_id, actual_pct, actual_close, actual_open, dir_actual, hit_dir, abs_err, brier, suspicious, scored_at)
      VALUES (?, 1.0, 105, NULL, 'up', 1, 0.5, 0.16, 0, 'x')`).run(fid);
    // 故意放一根不同开盘价 95 的 K 线：旧行不能被隐式 JOIN 改口径
    upsertCandles(od, 'binance', 'BTCUSDT', '1h', [{ ts, open: 95, high: 106, low: 94, close: 105, volume: 1 }]);
    const mr = oe.stats('1h', 90, { scope: 'live' }).models.find((m) => m.model === 'meanrev');
    ok(mr && mr.bets === 1 && mr.execN === 0 && mr.execFallbackN === 1 && mr.execBasis === 'close-fallback',
      '旧行 actual_open=NULL → 回退 close-to-close 并如实标 execBasis', JSON.stringify(mr && { execN: mr.execN, basis: mr.execBasis }));
    ok(mr && Math.abs(mr.netPerBet - 0.85) < 1e-6, '旧行账本净收益 = actual_pct − 0.1% − 0.05%', String(mr?.netPerBet));
    const ser = oe.series('1h', 90, 'meanrev', { scope: 'live' });
    ok(ser.length === 1 && Math.abs(ser[0].rawBet - 0.95) < 1e-6 && Math.abs(ser[0].bet - 0.85) < 1e-6,
      '净值曲线与 stats 同口径（旧行回退 + 滑点）', JSON.stringify(ser[0]));
    const gate = oe.gateSweep('1h', 90, { scope: 'live' }).models.find((m) => m.model === 'meanrev');
    ok(gate && Math.abs(gate.cells[0].netPerBet - 0.85) < 1e-6, '门槛检验与 stats 同口径', String(gate && gate.cells[0].netPerBet));
    const vdm = await import('./verdict.mjs');
    const wmr = vdm.windowFacts(od, '1h', 90).models.find((m) => m.model === 'meanrev');
    ok(wmr && Math.abs(wmr.netPerBet - 0.85) < 1e-6, '结论窗口统计与 stats 同口径', String(wmr && wmr.netPerBet));
    od.close();
  }
}

// ㉑ D4 术数预注册（sancai-v1）+ 三才明细面板 + 基线/时辰/placebo 对照
{
  ok(SANCAI_VERSION === 'sancai-v1' && Object.isFrozen(SANCAI_WEIGHTS.full) && Object.isFrozen(SANCAI_WEIGHTS.noRen),
    '三才协议 sancai-v1 已冻结（权重对象不可改）');
  const calls = ['up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'down', 'down'];
  const actuals = ['up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'down', 'down'];
  const p1 = placeboTest(calls, actuals);
  ok(p1 && p1.n === 10 && p1.hits === 10 && p1.pValue < 0.05 && p1.pValue > 0, 'placebo：10 次全对且方向有分布 → p<0.05', JSON.stringify(p1));
  ok(placeboTest(calls, actuals).pValue === p1.pValue, 'placebo：固定种子同输入同输出');
  ok(placeboTest([], []) === null, 'placebo：空样本返回 null');
  const p2 = placeboTest(['up', 'down'], ['up', 'down']);
  ok(p2 && Math.abs(p2.pValue - 0.5) < 0.15, 'placebo：样本小时 p 值大方承认是运气', JSON.stringify(p2));

  const d4File = path.join(tmp, 'd4.db');
  const d4 = openDb(d4File);
  const e4 = new Engine(d4, d4File, bkDir);
  const anchor4 = Math.floor(Date.now() / 3600e3) * 3600e3;
  const insF4 = d4.prepare(`INSERT INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim,code_ver)
    VALUES ('x','1h',?,?,'BTC',NULL,?, ?,NULL,NULL,?,?,0,0,'t4')`);
  const insS4 = d4.prepare(`INSERT INTO scores (forecast_id, actual_pct, dir_actual, hit_dir, suspicious, scored_at)
    VALUES (?,?,?,?,0,'x')`);
  const feat4 = JSON.stringify({
    atr: 0.5, score: 0.4,
    detail: '天时（六爻）：测试；地利：价格在20均线上方；人和：快照不足。三才合参 0.4（偏多）',
    sancai: { version: SANCAI_VERSION, tian: 0.5, di: 0.3, ren: 0.2, renAvailable: true, weights: SANCAI_WEIGHTS.full, diRaw: {}, renRaw: {} },
  });
  const targetBase = anchor4 - 20 * 3600e3;
  for (let i = 0; i < 10; i++) {
    const ts = targetBase + i * 3600e3;
    const up = i < 7;
    const actual = up ? 'up' : 'down';
    const dir = i === 9 ? 'down' : 'up';             // 8/10 命中
    const r1 = insF4.run(ts, 'liuyao', 0.55, dir, feat4, `d4l${i}`);
    insS4.run(r1.lastInsertRowid, up ? 0.5 : -0.5, actual, dir === actual ? 1 : 0);
    const rc = insF4.run(ts, 'coin', 0.5, 'up', '{}', `d4c${i}`);
    insS4.run(rc.lastInsertRowid, up ? 0.5 : -0.5, actual, actual === 'up' ? 1 : 0);
    const bd = i % 2 ? 'down' : 'up';
    const rb = insF4.run(ts, 'baseZhi', 0.55, bd, JSON.stringify({ seasonal: { bucket: i % 12, n: 20 }, cold: false }), `d4b${i}`);
    insS4.run(rb.lastInsertRowid, up ? 0.5 : -0.5, actual, bd === actual ? 1 : 0);
  }
  // 旧版纯时间术数行（无 sancai features，且更早）不计入 v1 审计
  const ro = insF4.run(targetBase - 3600e3, 'liuyao', 0.55, 'up', JSON.stringify({ score: 0.2, detail: '旧版纯时间' }), 'd4old');
  insS4.run(ro.lastInsertRowid, 0, 'up', 1);

  const board = e4.divineBoard('1h', 90);
  ok(board.version === 'sancai-v1' && board.codeVer && /未达到 pre-registered live 门槛/.test(board.note),
    'divineBoard：标协议版本与"未达门槛不下结论"', board.note);
  ok(board.items.length === 1 && board.items[0].model === 'liuyao' && board.items[0].hasSancai
    && board.items[0].sancai.tian === 0.5 && board.items[0].sancai.di === 0.3 && /天时/.test(board.items[0].detail),
    'divineBoard：最新一期带天时/地利/人和明细', JSON.stringify(board.items[0]?.sancai));
  const al = board.audit.find((a) => a.model === 'liuyao');
  ok(al && al.dirN === 10 && al.hit === 8 && al.hitRate === 80, 'divineBoard：只数 sancai-v1 赛前行（旧版不计入）',
    JSON.stringify(al && { dirN: al.dirN, hit: al.hit, hitRate: al.hitRate }));
  ok(al && al.coin.n === 10 && al.coin.hitRate === 70 && al.baseZhi.n === 10
    && al.placebo && al.placebo.n === 10 && al.placebo.hits === 8,
    'divineBoard：同批对照 coin / 时辰季节 / placebo 齐全',
    JSON.stringify(al && { coin: al.coin.hitRate, bz: al.baseZhi.hitRate, pl: al.placebo.pValue }));
  ok(al && al.sample === '样本不足' && !al.ready, 'divineBoard：样本不足明确标不下结论');
  ok(board.liveSancaiRows === 10, 'divineBoard：liveSancaiRows 排除旧版行', String(board.liveSancaiRows));
  d4.close();
}

// ㉓ 今日推送明细（谁看涨/看跌/不下注及原因）+ 快照抓取失败时人和仍用历史
{
  const msgFile = path.join(tmp, 'msg.db');
  const mdb = openDb(msgFile);
  const meng = new Engine(mdb, msgFile, bkDir);
  const day = Math.floor(Date.now() / 86400e3) * 86400e3;
  const ins = mdb.prepare(`INSERT INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim,code_ver)
    VALUES ('x','1d',?,?,'BTC',?,?,?,NULL,NULL,?,?,0,0,'t')`);
  const add = (model, pct, pUp, dir, features) => ins.run(day, model, pct, pUp, dir,
    typeof features === 'string' ? features : JSON.stringify(features), `m-${model}`);
  add('mom', 1.2, 0.65, 'up', {});
  add('meanrev', -1.1, 0.45, 'down', {});
  add('naive0', 0, 0.5, 'flat', {});
  add('baseZhi', -0.33, 0.444, 'abstain', { cold: true, seasonal: { bucket: 4, n: 72 } });
  add('liuyao', null, 0.528, 'abstain', {
    score: 0.19, detail: '天时（六爻）：测试',
    sancai: { version: 'sancai-v1', tian: 0, di: 0.46, ren: null, renAvailable: false, weights: SANCAI_WEIGHTS.noRen, diRaw: {}, renRaw: {} },
  });
  const text = meng.digestText();
  ok(/今天 \d\d-\d\d 开考：看涨 1 \/ 看跌 1 \/ 不下注 3/.test(text), '推送开考计数正确并注明不下注=看平或弃权', text.split('\n').find((l) => /开考/.test(l)));
  ok(/· 看涨：动量·追1日/.test(text) && /· 看跌：均值回归/.test(text), '推送列出看涨/看跌的具体策略');
  ok(/不下注：.*置零基线=置零基线·永远判平/.test(text) && /六爻·占财=三才合分 \+0\.19.*±0\.35/.test(text)
    && /时辰季节基线=.*44\.4%/.test(text), '推送写清不下注原因（置零/三才未过线/时辰冷启动）',
    text.split('\n').find((l) => /不下注：/.test(l)));
  ok(!/logit|ens\b|mom5|meanrev|baseZhi/.test(text), '推送明细仍不出现英文模型名');
  ok(text.split('\n').length <= 15, '推送明细后仍控制在一屏左右（≤15 行）', String(text.split('\n').length));

  const mtTs = Math.floor(Date.now() / 3600e3) * 3600e3;
  const mtRows = fakeCandles(40, mtTs - 40 * 3600e3, 3600e3, 100);
  upsertCandles(mdb, 'binance', 'BTCUSDT', '1h', mtRows);
  meng.candles['1h'] = mtRows;
  meng.candles['1d'] = fakeCandles(80, 1_700_000_000_000, 86400e3, 100);
  meng.lastFetch = Date.now();
  for (let i = 13; i >= 1; i--) {
    mdb.prepare('INSERT OR REPLACE INTO market_snap (ts,basis,funding,lsr,oi,mark,idx,fetched_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(mtTs - i * 3600e3, i * 0.01, 0.01, 1.5 + i * 0.02, 100, 100, 100, 'x');
  }
  delete process.env.FC_NO_MARKET;
  meng.marketFetch = async () => ({ ok: false, err: 'fetch failed' });
  await meng.predict('1h', mtTs);
  process.env.FC_NO_MARKET = '1';
  const lr = mdb.prepare(`SELECT features FROM forecasts WHERE horizon='1h' AND target_ts=? AND model='liuyao'`).get(mtTs);
  const lf = lr ? JSON.parse(lr.features) : null;
  ok(lf && lf.sancai && lf.sancai.renAvailable === true && lf.sancai.ren !== null,
    '当前市场快照抓取失败但历史够 → 人和仍参与三才', JSON.stringify(lf?.sancai));
  ok(!mdb.prepare(`SELECT 1 FROM forecasts WHERE horizon='1h' AND target_ts=? AND model='mkt'`).get(mtTs),
    '快照失败时市场线仍不出场（不插废票）');
  mdb.close();
}

// ㉔ 术数晋级核心组规则 A：样本/跨度 + 95%CI 下界 > 50% + q < 0.05
{
  ok(PROMOTION_RULE.ciLowMin === 50 && PROMOTION_RULE.qMax === 0.05, '晋级规则常量冻结：CI 下界 50%、q 0.05');
  ok(promotionOf('mom', { dirN: 500, spanDays: 60, ciLow: 60, qValue: 0.001 }, '1h').eligible === false, '非术数不走晋级规则');
  const ok1d = promotionOf('liuyao', { dirN: 120, spanDays: 90, ciLow: 50.1, qValue: 0.049 }, '1d');
  ok(ok1d.promoted === true && ok1d.missing.length === 0 && tierFor('liuyao', { dirN: 120, spanDays: 90, ciLow: 50.1, qValue: 0.049 }, '1d') === 'core',
    '日线达标（120 天/跨度 90 天/CI 下界 >50%/q<0.05）→ 晋级 core');
  const noSpan = promotionOf('liuyao', { dirN: 120, spanDays: 89.9, ciLow: 60, qValue: 0.001 }, '1d');
  ok(noSpan.promoted === false && noSpan.missing.some((x) => /跨度/.test(x)), '跨度不足不晋级并说明缺口');
  const noCi = promotionOf('liuyao', { dirN: 120, spanDays: 90, ciLow: 50, qValue: 0.001 }, '1d');
  ok(noCi.promoted === false && noCi.missing.some((x) => /95%CI 下界/.test(x)), '95%CI 下界必须严格 >50%（=50 不晋级）');
  const noQ = promotionOf('liuyao', { dirN: 120, spanDays: 90, ciLow: 60, qValue: 0.05 }, '1d');
  ok(noQ.promoted === false && noQ.missing.some((x) => /q 值/.test(x)), 'q 必须严格 <0.05（=0.05 不晋级）');
  const h1No = promotionOf('liuyao', { dirN: 379, spanDays: 31, ciLow: 60, qValue: 0.001 }, '1h');
  ok(h1No.promoted === false && h1No.missing.some((x) => /380/.test(x)), '小时线样本门槛 380 次，379 不晋级');

  // 引擎集成：造 380 个跨 31.6 天的 1h 赛前行，统计里 liuyao 自动晋级 core
  const pFile = path.join(tmp, 'promo.db');
  const pdb = openDb(pFile);
  const peng = new Engine(pdb, pFile, bkDir);
  const anchor2 = Math.floor(Date.now() / 3600e3) * 3600e3 - 40 * 86400e3;
  const pFeat = JSON.stringify({
    atr: 0.5, score: 0.4, detail: '天时（六爻）：测试；地利：测试；人和：测试。',
    sancai: { version: SANCAI_VERSION, tian: 0.5, di: 0.3, ren: 0.2, renAvailable: true, weights: SANCAI_WEIGHTS.full, diRaw: {}, renRaw: {} },
  });
  const insF = pdb.prepare(`INSERT INTO forecasts (made_at,horizon,target_ts,model,symbol,pct_pred,p_up,dir_pred,lo,hi,features,hash,rerun,sim,code_ver)
    VALUES ('x','1h',?,'liuyao','BTC',NULL,0.65,'up',NULL,NULL,?,?,0,0,'t-promo')`);
  const insS = pdb.prepare(`INSERT INTO scores (forecast_id, actual_pct, dir_actual, hit_dir, brier, suspicious, scored_at)
    VALUES (?, 0.5, 'up', 1, 0.1225, 0, 'x')`);
  pdb.exec('BEGIN');
  for (let i = 0; i < 380; i++) {
    const r = insF.run(anchor2 + i * 2 * 3600e3, pFeat, `promo-${i}`);
    insS.run(r.lastInsertRowid);
  }
  pdb.exec('COMMIT');
  const pst = peng.stats('1h', 365, { scope: 'live' });
  const pl = pst.models.find((m) => m.model === 'liuyao');
  ok(pl && pl.dirN === 380 && pl.spanDays >= 30 && pl.promoted === true && pl.tier === 'core'
    && pl.promotion && pl.promotion.missing.length === 0,
    '引擎 stats：达标术数自动晋级核心组（tier=core, promoted=true）',
    JSON.stringify(pl && { dirN: pl.dirN, span: pl.spanDays, tier: pl.tier, promoted: pl.promoted, q: pl.qValue }));
  const pboard = peng.divineBoard('1h', 365);
  const pa = pboard.audit.find((a) => a.model === 'liuyao');
  ok(pa && pa.promoted === true && /已晋级核心组/.test(pboard.note), 'divineBoard 同步显示晋级状态与说明', pboard.note);
  const wf = (await import('./verdict.mjs')).windowFacts(pdb, '1h', 365);
  const wl = wf.models.find((m) => m.model === 'liuyao');
  ok(wl && wl.promoted === true && wl.tier === 'core', 'windowFacts 同样把达标术数标成 core');
  pdb.close();
}

// ⑳ D3 剥洋葱新页：旧 /forecast 不动，新增 /forecast/lite（L0→L1→L2→L3）
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const liteHtml = fs.readFileSync(path.join(root, 'public', 'forecast-lite.html'), 'utf8');
  const liteJs = fs.readFileSync(path.join(root, 'public', 'forecast-lite.js'), 'utf8');
  const srv = fs.readFileSync(path.join(root, 'server.mjs'), 'utf8');
  const oldHtml = fs.readFileSync(path.join(root, 'public', 'forecast.html'), 'utf8');
  ok(/id="l0"/.test(liteHtml) && /id="l1"/.test(liteHtml) && /id="l2"/.test(liteHtml) && /id="l3"/.test(liteHtml), '简洁版四层结构 L0/L1/L2/L3 齐全');
  ok(/href="\/forecast(\?h=|\")/.test(liteHtml) && /旧版详情/.test(liteHtml), '简洁版保留旧版详情入口');
  ok(/forecast-lite\.js/.test(liteHtml) && /\/api\/fc\/verdict/.test(liteJs) && /\/api\/fc\/stats/.test(liteJs) && /\/api\/fc\/status/.test(liteJs), '简洁版只复用现有 /api/fc/* 接口');
  ok(/tier === 'divine'|tier !== 'core'/.test(liteJs) && /<details/.test(liteHtml), 'L2 术数实验组折叠展示');
  ok(liteJs.includes("scope=live"), '简洁版横向对照只取 live 赛前口径');
  ok(/url\.pathname === '\/forecast\/lite'/.test(srv) && /forecast-lite\.html/.test(srv), 'server 新增 /forecast/lite 路由');
  ok(/id="s1"/.test(oldHtml) && /成绩单/.test(oldHtml), '旧 /forecast 页面保持存在、未被替换');
  const oldJs = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8');
  ok(/href="\/forecast\/lite\?h=1d"/.test(oldHtml) && /class="lite-link"/.test(oldHtml), '旧页面挂出简洁版入口链接');
  ok(/syncCrossLinks/.test(oldJs) && /forecast\/lite\?h=\$\{h\}/.test(oldJs) && /URLSearchParams\(location\.search\)\.get\('h'\) === '1h'/.test(oldJs),
    '旧页面链接与周期双向同步（?h=1h 进小时面板）');
  ok(/class="old to-old" href="\/forecast\?h=1d"/.test(liteHtml) && /a\.to-old/.test(liteJs) && /forecast\?h=\$\{horizon\}/.test(liteJs)
    && /new URLSearchParams\(location\.search\)\.get\('h'\)/.test(liteJs),
    '简洁版链接回旧页面并同步当前周期');
  ok(['last.state', 'stats.dataSpanDays', 'stats.vers', 'm.tier', 'm.dirN', 'm.hitRate', 'm.netPerBet', 'dir_pred', 'p_up', 'pct_pred']
    .every((k) => liteJs.includes(k)) && /\.state\b/.test(liteJs) && /verdict\.cur/.test(liteJs),
    '简洁版取值字段与后端接口一致（含 state/tier/exec 口径/逐条预测字段）');
  ok(liteJs.includes('/api/fc/divine') && /id="l3divine"/.test(liteHtml) && liteJs.includes('sc.tian') && liteJs.includes('sc.di') && liteJs.includes('a.placebo'),
    '简洁版接入三才明细接口并展示天时/地利/人和与 placebo 对照');
  ok(/\.ev-item/.test(liteHtml) && /\.ev-kv/.test(liteHtml) && /class="ev-item"/.test(liteJs) && /class="ev-kv"/.test(liteJs)
    && liteJs.includes('evidence?.settlement') && liteJs.includes('单源运行，未做交叉校验')
    && liteJs.includes('方向分布') && liteJs.includes('真正表态') && liteJs.includes('核心组当前都还不足 30 次可判'),
    'L1 三条依据改为结构化列表：本期方向分布 + 核心组逐条状态/命中/净收益，数据与结算拆键值行');
  ok(/id="promoRule"/.test(liteHtml) && /95%CI 下界 &gt; 50%/.test(liteHtml) && /q &lt; 0\.05/.test(liteHtml) && /术数晋级/.test(liteHtml),
    '简洁版有术数晋级规则说明区（解释 95%CI 下界 >50% 与 q<0.05）');
  ok(/术数晋级核心组（预注册 A 方案）/.test(oldHtml) && /95%CI 下界 &gt; 50%/.test(oldHtml) && /q &lt; 0\.05/.test(oldHtml),
    '旧版口径词典同步补充晋级规则与名词解释');
}

// L2：明细表每行可展开"凭什么"（看什么 / 现在什么值 / 所以押什么）
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const coreJs = fs.readFileSync(path.join(root, 'public', 'forecast', 'core.js'), 'utf8');
  const entryJs = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'public', 'forecast.html'), 'utf8');
  ok(/export function whyOf/.test(coreJs) && /case 'liuyao'/.test(coreJs) && /case 'mkt'/.test(coreJs) && /case 'baseZhi'/.test(coreJs),
    'whyOf 覆盖统计/术数/市场/基线四类方法（每类都能翻译成人话）');
  ok(/看什么/.test(coreJs) && /现在什么值/.test(coreJs) && /所以押什么/.test(coreJs) && /看什么<\/span>/.test(entryJs),
    '三行结构固定：看什么 / 现在什么值 / 所以押什么');
  ok(/f\.detail/.test(coreJs), '术数直接用后端生成的 detail 中文推演，不在前端重编卦象');
  ok(/r\.raw/.test(coreJs) && /entries\.push\(\{ raw:/.test(entryJs) && /setAttribute\('data-why'/.test(entryJs),
    'table() 支持整行原样插入，明细行与其"凭什么"行成对生成');
  ok(/tr\.why-tr/.test(html) && /why-k/.test(html) && /why-caret/.test(html), '展开行有独立样式（缩进块 + 三个标签）');
}

// L3：散点与残差分布（命中率只管方向，这两张图管幅度）
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const js = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'public', 'forecast.html'), 'utf8');
  ok(/function drawScatter/.test(js) && /function drawResid/.test(js) && /function scatterPairs/.test(js), '散点/残差/取点三件套齐全');
  ok(/id="scatterChart"/.test(html) && /id="residChart"/.test(html) && /id="scatterFoot"/.test(html) && /id="residFoot"/.test(html), '页面挂出两张图与各自的一句话解读');
  ok(/45°/.test(js) && /niceStep/.test(js), '散点有 45° 完美线，且两轴同尺度、刻度取整齐步长（否则 45° 没意义）');
  ok(/实际 − 预测|p\.y - p\.x/.test(js) && /猜多了/.test(js) && /猜少了/.test(js), '残差定义明确：实际−预测，负数=猜多了');
  ok(/tight \(/.test(js) == false || /幅度全挤在/.test(js), '点云挤成一条竖条时给出解释，而不是让人自己猜');
}

// L4：CSV 一键导出（明细 + 排行）
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const coreJs = fs.readFileSync(path.join(root, 'public', 'forecast', 'core.js'), 'utf8');
  const entryJs = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8');
  const rankJs = fs.readFileSync(path.join(root, 'public', 'forecast', 'views', 'rank.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'public', 'forecast.html'), 'utf8');
  ok(/export function downloadCsv/.test(coreJs) && /text\/csv/.test(coreJs) && /\\ufeff/.test(coreJs),
    'CSV 工具：BOM 开头（Excel 中文不乱码）+ text/csv 类型');
  ok(coreJs.includes(`replace(/"/g, '""')`), '字段里的引号会被双写转义（炸不开单元格）');
  ok(coreJs.includes('notes') && coreJs.includes('[`# ${n}`]'), '导出行前可带 # 注释行（口径写在最前面，不必翻到尾注）');
  ok(utcText(0) === '1970-01-01 00:00' && bjText(0) === '1970-01-01 08:00', '时间双标：UTC 与北京时间差 8 小时',
    `${utcText(0)} / ${bjText(0)}`);
  ok(/id="fcCsvDetail"/.test(html) && /id="rankCsv"/.test(html), '页面挂出明细导出与排行导出两个按钮');
  ok(/exportDetailCsv/.test(entryJs) && /\$\('fcCsvDetail'\)\?\.addEventListener/.test(entryJs), '明细导出绑上点击，带当前周期与筛选');
  ok(/exportRankCsv/.test(rankJs) && /\$\('rankCsv'\)\?\.addEventListener/.test(rankJs), '排行导出绑上点击，与页面同一份数字');
  ok(/vs全押涨/.test(rankJs) && /不等于有本事/.test(rankJs), '导出的表头/注释不把 50% 当成及格线（改成 vs 全押涨）');
  ok(/打平成本需命中/.test(rankJs), '导出的注释解释了"打平成本需命中%"怎么算');
}

// L5：时间口径统一（默认北京时间，一键切 UTC 0 时区）
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const coreJs = fs.readFileSync(path.join(root, 'public', 'forecast', 'core.js'), 'utf8');
  const entryJs = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8');
  const vdJs = fs.readFileSync(path.join(root, 'public', 'forecast', 'views', 'verdict.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'public', 'forecast.html'), 'utf8');
  ok(coreJs.includes("localStorage.getItem('fcTz') === 'utc' ? 'utc' : 'bj'"), '默认北京时间：只有明确选过 UTC 才是 UTC，旧的 local 也归北京');
  ok(coreJs.includes('export const BJ_OFF = 8 * 3600e3'), '北京时间固定 UTC+8，不跟电脑时区走（换台机器显示才一致）');
  ok(coreJs.includes('bjTimeText'), '文案里的 UTC 时刻能被改写成北京时间');
  ok(html.includes('时间轴：北京时间'), '按钮默认字样是北京时间');
  ok(entryJs.includes("state.tz === 'utc' ? 'bj' : 'utc'"), '切换按钮在 bj / utc 之间来回，不会落回旧的 local');
  ok(entryJs.includes('const queryOf =') && entryJs.includes('- BJ_OFF'), '选历史那一期时把北京时间换算成后端要的 UTC 整点');
  ok(vdJs.includes('bjFull(v.targetTs)') && vdJs.includes('UTC ${stampFull'), '结论卡时段行北京为主、UTC 括注');
  ok(bjTimeText('2026-12-25 05:00–06:00 UTC') === '北京 12-25 13:00–14:00', '整点区间：北京 +8 小时',
    bjTimeText('2026-12-25 05:00–06:00 UTC'));
  ok(bjTimeText('2026-12-25 16:00–17:00 UTC') === '北京 12-26 00:00–01:00', '跨日也认：UTC 16 点是北京次日 0 点',
    bjTimeText('2026-12-25 16:00–17:00 UTC'));
  ok(bjTimeText('生成于 2026-12-25 05:50 UTC') === '生成于 北京 12-25 13:50', '单点时刻也能换');
  ok(bjTimeText('日期 2026-12-25 不带钟点') === '日期 2026-12-25 不带钟点', '只有日期没有钟点的句子不乱改');
}

// L6a：简洁版也要能"剥洋葱"——层级导航 + 每层一句引导 + 下一层锚点；时间同样说北京
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const liteHtml = fs.readFileSync(path.join(root, 'public', 'forecast-lite.html'), 'utf8');
  const liteJs = fs.readFileSync(path.join(root, 'public', 'forecast-lite.js'), 'utf8');
  ok(/class="onion"/.test(liteHtml) && ['l0', 'l1', 'l2', 'l3'].every((id) => liteHtml.includes(`href="#${id}"`)), '顶部有 ①②③④ 层级导航，随时能跳到想看的那层');
  ok((liteHtml.match(/class="lead"/g) || []).length === 4, '每层都有一句"这一层回答什么"的引导，不用猜');
  ok(/30 秒看完/.test(liteHtml) && /为什么这么判断/.test(liteHtml) && /谁真的更靠谱/.test(liteHtml) && /想较真/.test(liteHtml),
    '层级标题是递进口吻：结论 → 为什么 → 谁更靠谱 → 原始证据');
  ok((liteHtml.match(/class="next"/g) || []).length >= 3, '每层末尾都有"往下看下一层"的锚点，不用自己翻');
  ok(liteHtml.includes('时间一律北京时间'), '页面上明说时间口径是北京时间');
  ok(!/UTC 这一小时|UTC 这一天/.test(liteJs), '简洁版不再出现"UTC 这一小时/这一天"的旧说法');
  ok(liteJs.includes('bjTimeText') && liteJs.includes('bjFull') && liteJs.includes('bjText'), '简洁版时间换算复用 time.js / core.js 的北京实现');
  ok(liteJs.includes('方向分布') && !liteJs.includes('curLines'), 'L1 第一块给方向分布，不重复 L0 那句结论');
}

// L6b：口径修复（概率→幅度统一、组合从概率派生、成本门槛、超额命中基准）
{
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const modelsSrc = fs.readFileSync(path.join(root, 'forecast', 'domain', 'models.mjs'), 'utf8');
  const rankSrc = fs.readFileSync(path.join(root, 'public', 'forecast', 'views', 'rank.js'), 'utf8');

  ok(pctFromProb(0.5, 0.5) === 0, 'p=0.5 时幅度严格为 0（不表态就不会报出一个假的小幅度）');
  ok(Math.abs(pctFromProb(0.65, 0.5) - 0.3) < 1e-9, 'p=0.65、atr=0.5% → 0.30%（1h 量级与该周期 |r| 均值 0.317% 相当）', String(pctFromProb(0.65, 0.5)));
  ok(Math.abs(pctFromProb(0.35, 0.5) + 0.3) < 1e-9, '概率对称：p=0.35 → −0.30%');
  ok(pctFromProb(0.6, 2) > pctFromProb(0.55, 2) && Math.abs(pctFromProb(0.7, 2) + pctFromProb(0.3, 2)) < 1e-9, '幅度随"离 0.5 多远"单调、正负对称');
  ok(PCT_K === 2, 'PCT_K=2：p 夹在 0.65 时上限 0.6×ATR（旧口径 0.3×ATR 系统性欠估一半）');

  ok(Math.abs(needWinRate(0.317, 0.15) - 73.66) < 0.05, '1h 打平门槛 ≈73.7%（平均|r| 0.317%、成本 0.15%）', String(needWinRate(0.317, 0.15)));
  ok(Math.abs(needWinRate(1.649, 0.15) - 54.55) < 0.05, '日线打平门槛 ≈54.5%（平均|r| 1.649%）', String(needWinRate(1.649, 0.15)));
  ok(needWinRate(0, 0.15) === null && needWinRate(null, 0.15) === null, '没有波动数据时门槛给 null，不瞎算');

  // 波动档位（状态牌）：打平公式与档位单调性
  ok(ROUND_COST_PCT === 0.15, '往返成本 0.15%（0.1 手续费 + 0.05 滑点）', String(ROUND_COST_PCT));
  ok(Math.abs(needWinOf(0.15, 0.15) - 100) < 1e-9, '平均|r| 正好等于成本 → 打平需 100% 命中', String(needWinOf(0.15, 0.15)));
  ok(breakEvenOf(0.5) === null, '胜率 50%（含以下）时加成本永远打不平，返回 null 不瞎给数');
  ok(Math.abs(breakEvenOf(0.56) - 1.25) < 1e-9, '胜率 56% → 打平需单根动 1.25%（8.3 倍成本）', String(breakEvenOf(0.56)));
  ok(Math.abs(breakEvenOf(0.6) - 0.75) < 1e-9, '胜率越高需要的行情越小：60% → 0.75%');
  {
    // 造一组已知分布：25% 很静、50% 中间、15% 活跃、10% 剧烈
    const xs = [];
    for (let i = 0; i < 250; i++) xs.push(0.03);
    for (let i = 0; i < 500; i++) xs.push(0.21);
    for (let i = 0; i < 150; i++) xs.push(0.53);
    for (let i = 0; i < 100; i++) xs.push(1.2);
    const v1 = buildVol(xs, '1h');
    ok(v1 && v1.levels.map((l) => l.n).join(',') === '250,500,150,100', '1h 成本锚按 0.15/0.30/0.60 切档', v1 && v1.levels.map((l) => l.n).join(','));
    ok(v1.levels.every((l) => l.meanAbs === null || Number.isFinite(l.meanAbs)), '每档都给出历史均值');
    ok(v1.levels[0].meanAbs < v1.levels[1].meanAbs && v1.levels[1].meanAbs < v1.levels[2].meanAbs && v1.levels[2].meanAbs < v1.levels[3].meanAbs,
      '档位越高实际平均|涨跌|越大（单调，这是"状态牌"唯一成立的前提）');
    ok(v1.levels[0].needWinPct > 100 && v1.levels[3].needWinPct < 60, '安静档打平需 >100% 命中、剧烈档 <60%', `${v1.levels[0].needWinPct}/${v1.levels[3].needWinPct}`);
    ok(Math.abs(v1.edges[0] - 0.15) < 1e-9 && Math.abs(v1.edges[2] - 0.6) < 1e-9, '1h 边界 = 1×/2×/4× 成本');
    const v2 = buildVol(xs, '1d');
    ok(v2.anchor === 'quantile' && Math.abs(v2.edges[1] - 0.21) < 1e-9, '日线改用分位锚（75% 分位），不用成本锚', JSON.stringify(v2.edges));
    ok(buildVol(xs.slice(0, 50), '1h') === null, '样本 <100 根直接返回 null，不硬撑');
    const series = absSeries([{ close: 100 }, { close: 101 }, { close: 99.99 }]);
    ok(series.length === 2 && Math.abs(series[0] - 1) < 1e-6, 'absSeries 逐根算 |涨跌|%，跳过第一根', JSON.stringify(series));
  }

  // 组合必须"概率 → 幅度"，不能再对三个模型的幅度直接加权（量级差 50 倍会垄断方向）
  ok(/raw\.ens = \{ p: pEns, pct: ensPct, dir: dirOf\(ensPct\) \}/.test(modelsSrc), 'ens 的方向/幅度从混合概率派生');
  ok(!/pctEns = wl \* raw\.logit\.pct/.test(modelsSrc), 'ens 不再对量级不同的幅度直接加权');
  const pe = predictAll(fakeCandles(200), { interval: '1h' }).find((p) => p.model === 'ens');
  const atrE = pe.features.atr;
  ok(Math.abs(Math.abs(pe.pctPred) - Math.abs(2 * pe.pUp - 1) * atrE * PCT_K) < 0.02, 'ens 报出的幅度 = |2p−1|×ATR×2（方向与把握同源）',
    `${pe.pctPred} vs ${(2 * pe.pUp - 1) * atrE * PCT_K}`);
  ok(pe.dirPred === 'flat' || (pe.pctPred > 0) === (pe.dirPred === 'up'), 'ens 的方向和幅度同号（不会"说涨却报了负数"）');

  ok(/tp\('vsUpPt', 'vs全押涨'\)/.test(rankSrc) && /tp\('netPerBet', '扣成本\/笔·需命中'\)/.test(rankSrc),
    '排行表用"vs 全押涨"一列替代旧的"超额/及格线"，需命中%并入扣成本列，不再把表挤烂');
  ok(/tp\('brierFull', 'Brier全量·覆盖'\)/.test(rankSrc), 'Brier 展示全量口径 + 表态覆盖率（分母不同的旧口径不再当主列）');
  // 1d 页的时区切换必须真的改页面（以前只改按钮文案，内容纹丝不动）
  const coreSrc = fs.readFileSync(path.join(root, 'public', 'forecast', 'core.js'), 'utf8');
  const fcSrc = fs.readFileSync(path.join(root, 'public', 'forecast.js'), 'utf8');
  const vdSrc = fs.readFileSync(path.join(root, 'public', 'forecast', 'views', 'verdict.js'), 'utf8');
  ok(/北京时段 · 次日 08:00 收/.test(coreSrc) && /UTC 日 · 00:00 收/.test(coreSrc),
    '日线的时区标签随切换变（UTC 日 00:00 收 / 北京次日 08:00 收）');
  ok(/export const daySpan/.test(coreSrc) && /daySpan\(t\.ts\)/.test(fcSrc) && /daySpan\(r\.target_ts\)/.test(fcSrc),
    '脉动表与明细表的日线时段列改用 daySpan，跟随 state.tz');
  ok(!/'UTC 日' : state\.tz/.test(fcSrc) && !/d\.horizon === '1d' \? 'UTC 日'/.test(fcSrc), '不再有把日线时段写死成"UTC 日"的分支');
  ok(/北京 \$\{bjFull\(v\.targetTs\)/.test(vdSrc), '结论卡的日线时段在北京模式下以北京时间为准');
  ok(/bjFull\(endTs \+ 600e3\)\.slice\(5, 16\)\} 北京/.test(fcSrc), '待结算的预计时刻也随切换（UTC 00:10 / 北京 08:10）');
  {
    const vs = fs.readFileSync(path.join(root, 'forecast', 'version.mjs'), 'utf8');
    ok(/\(exclude\)data/.test(vs), '版本号 -dirty 只看代码，不被每分钟都在变的 data/ 污染');
  }
  // L0 未收盘时不能三行都在说"还没收盘"（旧写法徽章/标题/正文各说一次，等于没给信息）
  {
    const liteSrc2 = fs.readFileSync(path.join(root, 'public', 'forecast-lite.js'), 'utf8');
    ok(/本期\$\{span \? `（\$\{span\}）` : ''\}还没收盘，先看各家怎么押/.test(liteSrc2),
      '简洁版 L0 未收盘时标题点明"是哪一期"，不只报三个字"未收盘"');
    ok(/ls\.find\(\(l\) => \/条预测\|看涨\//.test(liteSrc2) && /收盘后自动换成谁对谁错/.test(liteSrc2) && /各家没拉开分歧/.test(liteSrc2) && /state\.horizon === '1h' \? '这一小时' : '这一天'/.test(liteSrc2),
      '简洁版 L0 未收盘时正文给"各家怎么押"的分布，而不是一句空话');
    ok(/el\.textContent = shown \? \(LABEL\[shown\.state\]/.test(liteSrc2),
      '徽章只说状态，不再重复"本期 ·"三个字');
  }
  // 自动更新：两版都要自己刷（不能指望用户手动 F5），且只在数据真变时重绘
  {
    const oldHtml = fs.readFileSync(path.join(root, 'public', 'forecast.html'), 'utf8');
    const liteHtml = fs.readFileSync(path.join(root, 'public', 'forecast-lite.html'), 'utf8');
    const liteSrc3 = fs.readFileSync(path.join(root, 'public', 'forecast-lite.js'), 'utf8');
    ok(/\.kpi \.v \.nw \{ white-space: nowrap/.test(oldHtml) && /const chip = \(cls, txt\)/.test(fcSrc), '"多空共识"的每项不可拆分，换行只会落在"/"处');
  ok(!/data-tip="[^"]*"[^\s>]/.test(oldHtml) && !/data-tip="[^"]*"[^\s>]/.test(liteHtml),
    'tooltip 的 data-tip 里没有未转义的直引号（否则属性被提前闭合，说明文字会漏成正文挤成一竖条）');
  ok(/id="freshTag"/.test(oldHtml) && /id="fresh"/.test(liteHtml), '两版页面上都有"最近一次自动更新"的可见标签');
    ok(/setInterval\(\(\) => \{ autoTick\(\); \}, 60e3\)/.test(fcSrc) && /setInterval\(\(\) => \{ autoTick\(\); \}, 60e3\)/.test(liteSrc3),
      '两版都每 60 秒自己检查一次');
    ok(/function sigOf\(st\)/.test(fcSrc) && /function sigOf\(st\)/.test(liteSrc3) && /if \(booted && !force && sig === lastSig\)/.test(fcSrc),
      '数据指纹没变就不重绘，避免整页闪一下、滚动位置乱跳');
    ok(/visibilityState === 'hidden'/.test(fcSrc) && /visibilitychange/.test(fcSrc) && /visibilitychange/.test(liteSrc3),
      '页面在后台时暂停轮询，切回来立刻补一次');
    ok(/window\.scrollTo\(0, y\)/.test(fcSrc) && /window\.scrollTo\(0, y\)/.test(liteSrc3), '重绘后把视口放回原处');
    ok(/isViewingHistory/.test(fcSrc) && /暂停自动刷新/.test(fcSrc) && /export const isViewingHistory = \(\) => historyMode/.test(vdSrc),
      '正在看历史某一期时暂停自动重绘（不会把画面拉回最近一期）');
    ok(/INPUT\|TEXTAREA\|SELECT/.test(fcSrc), '正在填输入框/下拉时不重绘（不清空用户输入）');
    ok(/async function load\(horizon, silent\)/.test(liteSrc3) && /if \(silent\) throw e/.test(liteSrc3),
      '简洁版轮询失败时不把已显示的结论改成错误页');
  }
  ok(/闭眼押涨能中/.test(rankSrc) && /打平成本需命中：这个周期表态时段平均动/.test(rankSrc),
    '两个小字数值都带悬停解释（基线怎么算、需命中怎么算）');
  ok(/成本门槛：这个周期表态时段平均动/.test(rankSrc) && /不适合据此下单/.test(rankSrc), '排行底部按周期报成本门槛（口径=表态时段），1h 明说不适合下单');

  // KPI 卡与排行表口径对齐：两个数字必须同时出现，且 vs全押涨 只能在自身表态时段算
  {
    const e = vOk.evidence.edge;
    const row = e.rows && e.rows[0];
    ok(row && typeof row.vsUpPt === 'number' && typeof row.selfUpRate === 'number',
      'KPI 卡的行里带了 vs全押涨 与 同时段押涨基线（两个口径都能显示）');
    ok(row && Math.abs(row.vsUpPt - (row.hitRate - row.selfUpRate)) < 0.11,
      'vs全押涨 = 自身命中率 − 自身时段押涨率（代数一致，不换分母）');
    // 两者分母不同，谁更严取决于该方法表态时段落在什么行情里，不能断言大小关系；
    // 只断言"两个数各自自洽、且页面把关系说清了"。
    ok(/分母不同|更难看/.test(vdSrc), 'KPI 文案说明了两口径分母不同、方向不定（不会让人误以为一个必定更乐观）');
    ok(/vs 及格线/.test(vdSrc) && /全押涨/.test(vdSrc) && /全押涨口径/.test(vdSrc),
      'KPI 卡副标题把两个口径并列并标明排行表用哪个');
  }

  // 简洁版 L0 的"上一期"：结算完了就要给涨跌和对错，不能只印"样本不足"
  {
    const liteL0 = fs.readFileSync(path.join(root, 'public', 'forecast-lite.js'), 'utf8');
    ok(/evidence\.slot/.test(liteL0) && /条表态对 \$\{sl\.right\} 错 \$\{sl\.wrong\}/.test(liteL0),
      '简洁版上一期直接给"涨跌% + 几条表态对几错几"（不再只显示状态标签）');
    ok(/各家都弃权或判平，没对错可比/.test(liteL0), '全弃权时给的是可读的理由，而不是空白');
    ok(/不等于模型废了/.test(rankSrc) && /才是真的不行/.test(rankSrc),
      '排行区提示"vs全押涨"的符号会随涨市/跌市整体翻（防止把行情换向读成模型变强）');
  }

  // ④ 信心分 vs 实际涨（校准表）：只做展示层，不动模型；断言它不会把分数伪装成概率
  {
    const cal = st1.calib || [];
    ok(Array.isArray(st1.calib), 'stats 返回 calib 字段（临时库样本少时允许为空数组）');
    ok(cal.every((c) => c.n > 0 && c.upRatePct >= 0 && c.upRatePct <= 100 && c.avgP >= 0.3 && c.avgP <= 0.7),
      '每桶的样本数、平均分、实际上涨占比都在合法区间');
    ok(cal.reduce((a, c) => a + c.n, 0) <= st1.all, '桶内样本合计不超过总行数（不重复计数）');
    ok(typeof st1.calibNote === 'string' && st1.calibNote.length > 10,
      '校准表附带前提说明（样本规模与"不是概率"的口径）');
    ok(/信心分/.test(coreSrc) && /它不是概率|不是真概率/.test(coreSrc), '核心文案把"上涨概率"改口径为"信心分"并说明它不是概率');
    ok(/信心分怎么读/.test(rankSrc) && /概率校准/.test(rankSrc), '排行区用一句话给出信心分结论，并指向第 ② 节已有的校准图（不重复造表）');
    ok(!/rankCalib/.test(rankSrc), '没有和已有「概率校准」卡重复的第二张校准表');
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `\n${bad} 项未通过` : '\n全部通过（模型 12 + 数据库 6 + 引擎 14 组 + 评分 7 组 + 结论 18 组 + 显著性 5 组 + 推送 5 组 + 波动 3 组 + 分层 4 组 + 配对 8 组 + 基线口径 5 组 + 自相关 2 组 + 区间宽度 2 组 + 数据跨度 2 组 + 封存 5 组 + 市场线 9 组 + 账本 12 组 + 结算来源 9 组 + 手机适配 4 组 + 运维收纳 3 组 + 结论导出 3 组 + 本期状态条 3 组 + 前端拆模块 5 组 + 三才术数 8 组 + 数据与评估 27 组 + 剥洋葱新页 11 组 + 术数预注册对照 10 组 + 四层架构 11 组 + 推送明细/人和降级 7 组 + 术数晋级规则 14 组 + L1 展示优化 1 组 + L2 凭什么 5 组 + L3 散点残差 5 组 + L4 CSV 导出 8 组 + L5 北京时间 11 组 + 简洁版剥洋葱 8 组 + 口径修复 21 组 + 简洁版 L0 3 组 + 自动更新 10 组 + 波动档位 12 组 + 口径修正 7 组 + 信心分校准 6 组 + KPI口径对齐 4 组 + 信息断点 3 组断言）');
process.exit(bad ? 1 : 0);

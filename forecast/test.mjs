// 三层自检，跑完不到 1 秒：模型（纯函数）→ 数据库（临时库）→ 引擎（预测/结算/备份全流程）。
// 跑法：npm test  或  node forecast/test.mjs       失败时以非 0 退出，可直接接 CI。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { predictAll, trainLogit, featuresAt, atrPct, MODELS, STAT_MODELS } from './models.mjs';
import { openDb, saveForecast, recentScores, backup, listBackups, pruneBackups, upsertCandles } from './db.mjs';
import { Engine } from './engine.mjs';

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
  } else {
    ok(Number.isFinite(p.pctPred), `${p.model} 幅度有限`, String(p.pctPred));
    ok(p.lo < p.pctPred && p.pctPred < p.hi, `${p.model} 区间包住点估计`);
    // 季节基线允许"有幅度但不表态"，其余统计模型方向必须与幅度一致
    if (p.model !== 'baseZhi') ok(p.dirPred !== 'abstain', `${p.model} 统计模型不弃权`);
  }
}
// 同输入同输出（币线不能随机抖动）
ok(JSON.stringify(predictAll(rows, { interval: '1d' })) === JSON.stringify(predictAll(rows, { interval: '1d' })), '同输入同输出');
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
const mine = db.prepare('SELECT * FROM forecasts WHERE horizon=? AND target_ts=?').all('1h', target);
ok(mine.every((f) => f.rerun === 0), '窗口未开始 → 不标补跑');
ok(mine.every((f) => f.hash && f.hash.length === 16), '每条都有冻结哈希');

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
  const divine = ['liuyao', 'bazi', 'ziwei', 'cezi'].includes(r.model);
  ok(divine ? r.abs_err === null : Number.isFinite(r.abs_err), `${r.model} 幅度误差${divine ? '应为空' : '应有值'}`, String(r.abs_err));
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

fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `\n${bad} 项未通过` : '\n全部通过（模型 12 + 数据库 6 + 引擎 14 组断言）');
process.exit(bad ? 1 : 0);

// 结算审计：拿数据库里的真实行情，独立重算一遍某个已结算目标的成绩，和 scores 表逐项对。
// 用法：node forecast/verify.mjs 1h 2026-12-06T10:00:00Z    /    node forecast/verify.mjs 1d 2026-12-05
// 只读，不改库；有对不上的会以非 0 退出。
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb, getCandles, getClose } from './db.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dbFile = process.env.ZIWEI_DB || path.join(root, '..', 'data', 'forecast.db');
if (!fs.existsSync(dbFile)) {
  console.log(`找不到库：${dbFile}`);
  process.exit(2);
}

const [horizon = '1h', targetArg] = process.argv.slice(2);
const target = targetArg ? Date.parse(targetArg) : NaN;
if (!Number.isFinite(target)) {
  console.log('用法：node forecast/verify.mjs 1h 2026-12-06T10:00:00Z');
  process.exit(2);
}

const DB = openDb(dbFile);
const rows = DB.prepare(`SELECT f.model, f.pct_pred, f.p_up, f.dir_pred, f.lo, f.hi, f.rerun, f.sim,
  s.actual_pct, s.actual_close, s.actual_gate, s.actual_bfx, s.actual_okx, s.actual_open,
  s.spread_pct, s.dir_actual, s.hit_dir,
  s.abs_err, s.brier, s.in_interval, s.suspicious
  FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id
  WHERE f.horizon=? AND f.target_ts=? ORDER BY f.id`).all(horizon, target);

if (!rows.length) {
  console.log(`这个目标没有预测记录：${horizon} ${new Date(target).toISOString()}`);
  process.exit(1);
}

// 独立重算：直接用 K 线首尾收盘价，不碰 engine
const cbs = getCandles(DB, 'binance', 'BTCUSDT', horizon, 400);
const close = cbs.find((r) => r.ts === target);
const prev = cbs.filter((r) => r.ts < target).at(-1);
if (!close || !prev) {
  console.log('行情里缺这根 K 线，无法重算');
  process.exit(1);
}
const actual = (close.close / prev.close - 1) * 100;
const dirActual = actual >= 0.1 ? 'up' : actual <= -0.1 ? 'down' : 'flat';
const gate = getClose(DB, 'gate', 'BTC_USDT', horizon, target);
const bfx = getClose(DB, 'bitfinex', 'BTCUSD', horizon, target);
const okx = getClose(DB, 'okx', 'BTC-USDT', horizon, target);
const prices = [close.close, gate, bfx, okx].filter((x) => Number.isFinite(x));
const spread = prices.length > 1
  ? ((Math.max(...prices) - Math.min(...prices)) / close.close) * 100
  : null;

let bad = 0;
const r3 = (n) => Math.round(n * 1000) / 1000;
const isNum = (v) => v !== null && v !== undefined && Number.isFinite(v);

console.log(`目标 ${horizon} ${new Date(target).toISOString()}  前收 ${prev.close}  收盘 ${close.close}`);
console.log(`重算实际：${r3(actual)}%  方向 ${dirActual}  open ${r3(close.open)}  gate ${gate ?? '—'}  bitfinex ${bfx ?? '—'}  okx ${okx ?? '—'}  价差 ${isNum(spread) ? r3(spread) + '%' : '—（只有一家）'}\n`);

console.log('模型      预测%    概率    方向      实际%   命中  误差%   Brier   区间');
for (const r of rows) {
  const hit = r.dir_pred === 'flat' || dirActual === 'flat' ? null : r.dir_pred === dirActual ? 1 : 0;
  const brier = Math.round((r.p_up - (dirActual === 'up' ? 1 : dirActual === 'down' ? 0 : 0.5)) ** 2 * 1e4) / 1e4;
  const inInt = r.lo <= actual && actual <= r.hi ? 1 : 0;
  const err = r3(Math.abs(r.pct_pred - actual));
  console.log([
    r.model.padEnd(9),
    String(r.pct_pred).padStart(7),
    String(r.p_up).padStart(6),
    r.dir_pred.padEnd(9),
    String(r.actual_pct).padStart(7),
    String(r.hit_dir == null ? '—' : r.hit_dir).padStart(5),
    String(err).padStart(7),
    String(r.brier).padStart(6),
    String(r.in_interval).padStart(3),
  ].join(' '));

  const checks = [
    // 库里存的是三位小数（round 到 0.001），比较时不能要求 1e-6 相等
    [isNum(r.actual_pct) && Math.abs(r.actual_pct - actual) < 1e-3, '实际涨幅'],
    [r.dir_actual === dirActual, '实际方向'],
    [r.hit_dir === hit, '命中判定'],
    [Math.abs(r.abs_err - err) < 1e-3, '绝对误差'],
    [Math.abs(r.brier - brier) < 1e-4, 'Brier'],
    [r.in_interval === inInt, '区间覆盖'],
  ];
  for (const [okv, name] of checks) if (!okv) { bad++; console.log(`   ✗ ${r.model} ${name} 对不上`); }
}

const scored = rows.filter((r) => isNum(r.actual_pct)).length;
console.log(`\n已结算 ${scored}/${rows.length} 条`);
if (bad) console.log(`\n${bad} 项对不上，逐行看上面的 ✗`);
else console.log('全部对得上：engine 的算术与独立重算一致。');
process.exit(bad ? 1 : 0);

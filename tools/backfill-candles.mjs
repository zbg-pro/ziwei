// 回填历史 K 线（D2）。默认 binance 1h 最近 365 天；幂等，可重复执行。
// 用法：
//   node tools/backfill-candles.mjs 1h 365
//   node tools/backfill-candles.mjs 1d 730
//   node tools/backfill-candles.mjs 1h 365 okx
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, upsertCandles } from '../forecast/db.mjs';
import { fetchCandles } from '../forecast/sources.mjs';
import { backfillCandles, INTERVAL_MS, EXCHANGE_PAGE_LIMIT } from '../forecast/candle-backfill.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_FILE = process.env.FC_DB || path.join(ROOT, 'data', 'forecast.db');
const interval = process.argv[2] === '1d' ? '1d' : '1h';
const days = Math.max(1, Number(process.argv[3]) || 365);
const exchange = process.argv[4] || 'binance';
const SYMBOLS = { binance: 'BTCUSDT', gate: 'BTC_USDT', bitfinex: 'BTCUSD', okx: 'BTC-USDT' };
if (!SYMBOLS[exchange]) {
  console.log(`未知交易所：${exchange}`);
  process.exit(2);
}

const step = INTERVAL_MS[interval];
const end = Math.floor(Date.now() / step) * step;          // 不包含“正在走”的那一根
const start = end - days * 86400e3;
const db = openDb(DB_FILE);
const before = db.prepare(`SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM candles
  WHERE exchange=? AND symbol=? AND interval=?`).get(exchange, SYMBOLS[exchange], interval);

// OKX 的 history-candles 是倒序回溯（after=更早）且单页上限 100；
// binance 支持 startTime/endTime 正向分页。
const direction = exchange === 'okx' ? 'desc' : 'asc';
const res = await backfillCandles({
  interval,
  start,
  end,
  direction,
  pageSize: EXCHANGE_PAGE_LIMIT[exchange] || undefined,
  fetchPage: ({ limit, start: s, end: e }) => (exchange === 'okx'
    ? fetchCandles(exchange, interval, { limit, end: e })
    : fetchCandles(exchange, interval, { limit, start: s, end: e })),
  upsert: (rows) => upsertCandles(db, exchange, SYMBOLS[exchange], interval, rows),
});

const after = db.prepare(`SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM candles
  WHERE exchange=? AND symbol=? AND interval=?`).get(exchange, SYMBOLS[exchange], interval);
const iso = (ts) => (Number.isFinite(ts) ? new Date(ts).toISOString() : '—');
console.log(`回填 ${exchange} ${interval} 目标区间 ${iso(start)} → ${iso(end)}（${days} 天）`);
console.log(`分页 ${res.pages} 页，抓回 ${res.rows} 根，写入 ${res.written} 根${res.truncated ? '（达到页数上限，未跑完）' : ''}`);
console.log(`库里 ${interval}：${before.n} 根（${iso(before.a)} → ${iso(before.b)}）→ ${after.n} 根（${iso(after.a)} → ${iso(after.b)}）`);
db.close();
if (res.truncated) process.exit(1);

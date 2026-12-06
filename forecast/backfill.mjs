// 回填（模拟）最近的日线预测，只用于先看看页面长什么样。
// 这些记录 sim=1，默认不进成绩单、不进曲线统计，避免把"事后算的"混进真实账本。
// 用法：node forecast/backfill.mjs [天数=60]

import path from 'node:path';
import { openDb } from './db.mjs';
import { Engine } from './engine.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const dataDir = process.env.ZIWEI_DATA_DIR || path.join(HERE, '..', 'data');
const dbFile = path.join(dataDir, 'forecast.db');
const backupsDir = path.join(dataDir, 'backups');
const days = Number(process.argv[2] || 60);
// 第二个参数是 '1h' 时，回填最近 N 个小时
const interval = process.argv[3] === '1h' ? '1h' : '1d';

const db = openDb(dbFile);
const eng = new Engine(db, dbFile, backupsDir);
await eng.refresh();

const step = interval === '1h' ? 3600e3 : 86400e3;
const now = Math.floor(Date.now() / step) * step;
const rows = eng.candles[interval];
if (!rows.length) { console.log('没抓到行情，退出'); process.exit(1); }

let made = 0;
for (let k = days; k >= 1; k--) {
  const target = now - k * step;
  if (!rows.some((r) => r.ts === target)) continue;
  const p = await eng.predict(interval, target, { sim: true });
  made += p.made || 0;
  await eng.settle(interval, target);
}
console.log(`回填完成：${interval} ${days} 期，新增 ${made} 条（sim=1，默认不计入成绩单）`);
db.close();

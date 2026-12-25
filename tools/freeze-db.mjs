// 提交前把 WAL 里的数据落进主库文件，避免提交的 forecast.db 少了最近几小时的数据。
// 用法：node tools/freeze-db.mjs
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const DB = 'data/forecast.db';
if (!fs.existsSync(DB)) { console.error('找不到', DB); process.exit(1); }
const db = new DatabaseSync(DB, { timeout: 15000 });
try {
  db.exec('PRAGMA busy_timeout = 15000');
  const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const size = fs.statSync(DB).size;
  const wal = fs.existsSync(DB + '-wal') ? fs.statSync(DB + '-wal').size : 0;
  console.log(`checkpoint ${JSON.stringify(r)} 主库 ${(size / 1048576).toFixed(2)}MB WAL ${(wal / 1024).toFixed(0)}KB`);
} finally { db.close(); }

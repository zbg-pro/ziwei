// 一次性修复：把历史"抛硬币基线"的行按修复后的语义重算。
//
// 背景：修复前 coin 的 pct 写 0，入库时"按展示幅度判方向"把它判成 flat，
// 34% 的时段变成了"看平"，基线就不是"永远表态"了，所有 edge 都跟着失真。
// coin 的方向只由 target_ts 决定（hashCoin），是确定性的，所以历史行可以原样重算，
// 不属于"改历史预测"，属于"修一个代码 bug 写坏的数据"。
//
// 用法：node tools/repair-coin.mjs           只看会改多少行（不写库）
//       node tools/repair-coin.mjs --yes     备份后写库
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../forecast/db.mjs';
import { hashCoin } from '../forecast/models.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DB = path.join(ROOT, 'data', 'forecast.db');
const BAK = path.join(ROOT, 'data', 'backups');
const write = process.argv.includes('--yes');

const db = openDb(DB);
const rows = db.prepare(`SELECT f.id, f.target_ts, f.dir_pred, f.pct_pred, s.dir_actual, s.hit_dir
  FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id WHERE f.model='coin' AND f.sim=0`).all();

let changed = 0;
const plan = [];
for (const r of rows) {
  const dir = hashCoin(r.target_ts) ? 'up' : 'down';
  const hit = r.dir_actual === 'up' || r.dir_actual === 'down' ? (dir === r.dir_actual ? 1 : 0) : null;
  if (r.dir_pred !== dir || r.pct_pred !== null || r.hit_dir !== hit) {
    changed++;
    plan.push({ id: r.id, dir, hit });
  }
}
console.log(`coin 行 ${rows.length} 条，需要修 ${changed} 条`);
if (!changed) process.exit(0);
if (!write) { console.log('（只预览，加 --yes 才写库）'); process.exit(0); }

fs.mkdirSync(BAK, { recursive: true });
const bak = path.join(BAK, `pre-coin-fix-${Date.now()}.db`);
fs.copyFileSync(DB, bak);
console.log(`已备份 → ${path.relative(ROOT, bak)}`);

const upF = db.prepare(`UPDATE forecasts SET dir_pred=?, pct_pred=NULL, lo=NULL, hi=NULL WHERE id=?`);
const upS = db.prepare(`UPDATE scores SET hit_dir=?, abs_err=NULL, in_interval=NULL, brier=? WHERE forecast_id=?`);
db.exec('BEGIN');
try {
  for (const p of plan) {
    upF.run(p.dir, p.id);
    // p_up 恒 0.5：涨=1 时 brier=(0.5-1)^2=0.25，跌时 (0.5-0)^2=0.25，永远是 0.25
    upS.run(p.hit, 0.25, p.id);
  }
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error('写库失败，已回滚：', e.message);
  process.exit(1);
}
console.log(`已修 ${plan.length} 条（备份在 data/backups/）`);

// SQLite 存取。只用 Node 22 内置的 node:sqlite，不引第三方库。
// 一张表一件事：candles 行情 / forecasts 预测 / scores 结算 / backups 备份 / jobs 任务日志 / settings 设置。

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS candles (
  exchange TEXT NOT NULL, symbol TEXT NOT NULL, interval TEXT NOT NULL,
  ts INTEGER NOT NULL,
  open REAL, high REAL, low REAL, close REAL, volume REAL,
  fetched_at TEXT,
  PRIMARY KEY (exchange, symbol, interval, ts)
);
CREATE TABLE IF NOT EXISTS forecasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  made_at TEXT NOT NULL, horizon TEXT NOT NULL, target_ts INTEGER NOT NULL,
  model TEXT NOT NULL, symbol TEXT NOT NULL,
  pct_pred REAL, p_up REAL, dir_pred TEXT,
  lo REAL, hi REAL, features TEXT,
  hash TEXT NOT NULL, rerun INTEGER DEFAULT 0, sim INTEGER DEFAULT 0,
  UNIQUE (horizon, target_ts, model, symbol)
);
CREATE TABLE IF NOT EXISTS scores (
  forecast_id INTEGER PRIMARY KEY,
  actual_pct REAL, actual_close REAL,
  actual_gate REAL, actual_bfx REAL, actual_okx REAL, actual_open REAL, spread_pct REAL,
  dir_actual TEXT, hit_dir INTEGER,
  abs_err REAL, brier REAL, in_interval INTEGER,
  suspicious INTEGER DEFAULT 0, scored_at TEXT,
  source_exchange TEXT, source_close_ts INTEGER, source_meta TEXT
);
CREATE TABLE IF NOT EXISTS backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT, file TEXT, bytes INTEGER, created_at TEXT, kind TEXT
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, horizon TEXT,
  started_at TEXT, finished_at TEXT, ok INTEGER, note TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
-- 结论表：每个时段结算完存一条，供页面回看（历史结论不因后续重算而变）
CREATE TABLE IF NOT EXISTS verdicts (
  horizon TEXT NOT NULL, target_ts INTEGER NOT NULL,
  state TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '{}', code_ver TEXT DEFAULT '', generated_at TEXT NOT NULL,
  PRIMARY KEY (horizon, target_ts)
);
-- 市场结构快照（B1）：每小时一条，给"市场线"提供历史分位，也给页面显示最新状态
CREATE TABLE IF NOT EXISTS market_snap (
  ts INTEGER PRIMARY KEY,
  basis REAL, funding REAL, lsr REAL, oi REAL, mark REAL, idx REAL,
  fetched_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_candles ON candles(interval, ts);
CREATE INDEX IF NOT EXISTS idx_forecasts ON forecasts(horizon, target_ts);
`;

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  // 老库补列（新建库已有，ALTER 会报错，忽略即可）
  try { db.exec('ALTER TABLE forecasts ADD COLUMN sim INTEGER DEFAULT 0'); } catch {}
  // code_ver：这行预测是哪一版代码算的。补列时把已有行标成 legacy，
  // 免得 C 档上线后拿旧口径的数据去给新代码记成绩。
  const has = db.prepare('PRAGMA table_info(forecasts)').all().some((c) => c.name === 'code_ver');
  if (!has) {
    db.exec("ALTER TABLE forecasts ADD COLUMN code_ver TEXT DEFAULT 'legacy'");
    db.exec("UPDATE forecasts SET code_ver='legacy' WHERE code_ver IS NULL");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_fc_ver ON forecasts(horizon, code_ver)');
  // B4 结算来源声明：新增字段只增不减，旧行保持 NULL（读取时按 legacy 声明展示，不改写历史）
  // D2：actual_okx = 第二校验源（OKX 现货）收盘价；actual_open = 目标 K 线开盘价（新账本按下一根开盘成交）
  for (const col of ['source_exchange TEXT', 'source_close_ts INTEGER', 'source_meta TEXT', 'actual_okx REAL', 'actual_open REAL']) {
    try { db.exec(`ALTER TABLE scores ADD COLUMN ${col}`); } catch {}
  }
  return db;
}

export function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

// ---------- 行情 ----------
export function upsertCandles(db, exchange, symbol, interval, rows) {
  const st = db.prepare(`INSERT OR REPLACE INTO candles
    (exchange, symbol, interval, ts, open, high, low, close, volume, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const at = new Date().toISOString();
  for (const r of rows) st.run(exchange, symbol, interval, r.ts, r.open, r.high, r.low, r.close, r.volume, at);
}

export function getCandles(db, exchange, symbol, interval, limit = 300) {
  const rows = db.prepare(`SELECT ts, open, high, low, close, volume FROM candles
    WHERE exchange=? AND symbol=? AND interval=? ORDER BY ts DESC LIMIT ?`)
    .all(exchange, symbol, interval, limit);
  return rows.reverse();
}

export function getClose(db, exchange, symbol, interval, ts) {
  const r = db.prepare('SELECT close FROM candles WHERE exchange=? AND symbol=? AND interval=? AND ts=?')
    .get(exchange, symbol, interval, ts);
  return r ? r.close : null;
}

// 结算来源声明要带抓取时间：同一根 K 线的 close + fetched_at
export function getCandleRow(db, exchange, symbol, interval, ts) {
  return db.prepare('SELECT close, fetched_at FROM candles WHERE exchange=? AND symbol=? AND interval=? AND ts=?')
    .get(exchange, symbol, interval, ts) || null;
}

// ---------- 市场结构 ----------
export function upsertMarketSnap(db, s) {
  db.prepare(`INSERT OR REPLACE INTO market_snap (ts, basis, funding, lsr, oi, mark, idx, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(s.ts, s.basis, s.funding, s.lsr, s.oi, s.mark, s.index, new Date().toISOString());
}

// 本期之前的 N 条（严格 ts < 目标时刻）：算 z 分位时绝不能混进目标时刻及以后的数据
export function recentMarketSnaps(db, ts, n = 48) {
  return db.prepare(`SELECT ts, basis, funding, lsr FROM market_snap WHERE ts < ? ORDER BY ts DESC LIMIT ?`)
    .all(ts, n).reverse();
}

export function lastMarketSnap(db) {
  return db.prepare('SELECT * FROM market_snap ORDER BY ts DESC LIMIT 1').get();
}

// ---------- 预测 ----------
export function saveForecast(db, f) {
  const hash = sha256([f.horizon, f.targetTs, f.model, f.pctPred, f.pUp, f.lo, f.hi].join('|'));
  const st = db.prepare(`INSERT OR IGNORE INTO forecasts
    (made_at, horizon, target_ts, model, symbol, pct_pred, p_up, dir_pred, lo, hi, features, hash, rerun, sim, code_ver)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const r = st.run(new Date().toISOString(), f.horizon, f.targetTs, f.model, f.symbol,
    f.pctPred, f.pUp, f.dirPred, f.lo, f.hi, JSON.stringify(f.features || {}), hash, f.rerun ? 1 : 0, f.sim ? 1 : 0,
    f.codeVer || 'unknown');
  return r.changes > 0;
}

export function getForecasts(db, horizon, targetTs) {
  return db.prepare(`SELECT * FROM forecasts WHERE horizon=? AND target_ts=? ORDER BY id`)
    .all(horizon, targetTs);
}

export function pendingScores(db, horizon, targetTs) {
  return db.prepare(`SELECT f.* FROM forecasts f LEFT JOIN scores s ON s.forecast_id = f.id
    WHERE f.horizon=? AND f.target_ts=? AND s.forecast_id IS NULL`).all(horizon, targetTs);
}

// 还没结算的目标时刻列表（用于停机后的补结算：漏掉的账要能补回来）
// untilTs 给了就只算"已到期"的目标，用来区分"积压"和"还没到时候"
export function pendingTargets(db, horizon, sinceTs, untilTs = null) {
  return db.prepare(`SELECT f.target_ts, COUNT(*) n FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id
    WHERE f.horizon=? AND f.target_ts>=? AND s.forecast_id IS NULL
      AND (? IS NULL OR f.target_ts<=?)
    GROUP BY f.target_ts ORDER BY f.target_ts`).all(horizon, sinceTs, untilTs, untilTs);
}

export function saveScore(db, forecastId, s) {
  db.prepare(`INSERT OR IGNORE INTO scores
    (forecast_id, actual_pct, actual_close, actual_gate, actual_bfx, actual_okx, actual_open, spread_pct,
     dir_actual, hit_dir, abs_err, brier, in_interval, suspicious, scored_at,
     source_exchange, source_close_ts, source_meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(forecastId, s.actualPct, s.actualClose, s.actualGate, s.actualBfx,
      s.actualOkx ?? null, s.actualOpen ?? null, s.spreadPct,
      s.dirActual, s.hitDir, s.absErr, s.brier, s.inInterval, s.suspicious ? 1 : 0,
      s.scoredAt || new Date().toISOString(),
      s.sourceExchange || null, s.sourceCloseTs ?? null,
      s.sourceMeta ? JSON.stringify(s.sourceMeta) : null);
}

// 某模型最近 N 条已结算记录的 Brier / 命中，用于组合权重和成绩单。
// beforeTs 必须传"正在预测的那一期"：补跑（rerun）时如果不加这条，
// 就会拿目标时刻之后才结算的成绩去决定当时的组合权重 —— 那是前视泄漏，补出来的线会假性好看。
export function recentScores(db, model, horizon, n = 60, beforeTs = null) {
  if (beforeTs === null || beforeTs === undefined) {
    return db.prepare(`SELECT s.* FROM scores s JOIN forecasts f ON f.id = s.forecast_id
      WHERE f.model=? AND f.horizon=? AND f.sim=0 ORDER BY f.target_ts DESC LIMIT ?`).all(model, horizon, n);
  }
  return db.prepare(`SELECT s.* FROM scores s JOIN forecasts f ON f.id = s.forecast_id
    WHERE f.model=? AND f.horizon=? AND f.sim=0 AND f.target_ts<? ORDER BY f.target_ts DESC LIMIT ?`)
    .all(model, horizon, beforeTs, n);
}

// ---------- 备份 ----------
export function backup(db, dbFile, backupsDir, kind = 'auto') {
  fs.mkdirSync(backupsDir, { recursive: true });
  // 文件名精确到毫秒：原来只到秒，同一秒连按两次"立即备份"会撞名（VACUUM INTO 直接报错）
  const stamp = new Date().toISOString().replace(/[-:TZ]/g, '').replace('.', '').slice(0, 17);
  let file = path.join(backupsDir, `forecast-${stamp}-${kind}.db`);
  let n = 1;
  while (fs.existsSync(file)) file = path.join(backupsDir, `forecast-${stamp}-${kind}-${n++}.db`);
  // VACUUM INTO 是 SQLite 官方在线备份：原子、不锁库、不需要停服务
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return { file, bytes: fs.statSync(file).size, createdAt: new Date().toISOString(), kind };
}

// 以目录为准列备份：恢复旧库后表里可能没有记录，但文件还在，不能因此"看不见"
export function listBackups(db, backupsDir) {
  if (!fs.existsSync(backupsDir)) return [];
  return fs.readdirSync(backupsDir)
    .filter((f) => f.endsWith('.db'))
    .map((f) => {
      const file = path.join(backupsDir, f);
      const st = fs.statSync(file);
      const kind = f.includes('-pre-restore') ? 'pre-restore' : f.includes('-manual') ? 'manual' : 'auto';
      return { file, bytes: st.size, created_at: st.mtime.toISOString(), kind };
    })
    .sort((a, b) => (a.created_at === b.created_at ? (a.file < b.file ? 1 : -1) : a.created_at < b.created_at ? 1 : -1));
}

// 按目录轮转（不看表）：恢复旧库后表里可能没有记录，文件却在，按表删会漏
// 但最新一张 pre-restore 必须留着——它是"恢复失败还能退回去"的唯一保险
export function pruneBackups(db, backupsDir, keep = 10) {
  const files = listBackups(db, backupsDir);
  const lastRescue = files.find((f) => f.kind === 'pre-restore');
  const extra = files.slice(keep).filter((f) => f.file !== lastRescue?.file);
  for (const f of extra) {
    try { fs.unlinkSync(f.file); } catch {}
    db.prepare('DELETE FROM backups WHERE file=?').run(f.file);
  }
  return extra.length;
}

// ---------- 设置 ----------
export function getSetting(db, key, def = '') {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return r ? r.value : def;
}
export function setSetting(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}

// ---------- 任务日志 ----------
export function logJob(db, name, horizon, ok, note) {
  db.prepare('INSERT INTO jobs (name, horizon, started_at, finished_at, ok, note) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, horizon || '', new Date().toISOString(), new Date().toISOString(), ok ? 1 : 0, String(note || '').slice(0, 500));
}
export function lastJob(db, name, horizon) {
  return db.prepare('SELECT * FROM jobs WHERE name=? AND horizon=? ORDER BY id DESC LIMIT 1').get(name, horizon || '');
}

// 预测台装配层（D5）：把 infra（SQLite/外部源）→ domain（纯规则/统计）→ service（引擎）
// → routes（HTTP 适配）组装起来。server.mjs 只调用本文件，不再直接认识内部模块。
// 不 import 紫微台任何代码/页面/数据集；由 server.mjs 在 Node ≥ 22.5 时才动态加载。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './infra/db.mjs';
import { Engine } from './service/engine.mjs';
import { createRoutes } from './routes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function createForecastApp({ dataDir, dbFile, backupsDir, env = process.env } = {}) {
  const dir = dataDir || env.ZIWEI_DATA_DIR || path.join(ROOT, 'data');
  const file = dbFile || env.FC_DB || path.join(dir, 'forecast.db');
  const bak = backupsDir || path.join(dir, 'backups');

  let db = openDb(file);
  let engine = new Engine(db, file, bak);
  let started = false;
  const routes = createRoutes({
    getEngine: () => engine,
    getDb: () => db,
    dbFile: file,
    backupsDir: bak,
    reopen() {
      try { db.close(); } catch {}
      db = openDb(file);
      engine = new Engine(db, file, bak);
    },
  });

  return {
    dataDir: dir,
    dbFile: file,
    backupsDir: bak,
    get db() { return db; },
    get engine() { return engine; },
    routes,
    // 返回是否真的启动了调度器（NO_SCHED=1 时返回 false，便于 server 打日志）
    start() {
      if (started || env.NO_SCHED) return false;
      engine.start();
      started = true;
      return true;
    },
    stop() {
      try { if (started) engine.stop(); } catch {}
      started = false;
    },
    close() {
      try { if (started) engine.stop(); } catch {}
      try { db.close(); } catch {}
      started = false;
    },
  };
}

export default createForecastApp;

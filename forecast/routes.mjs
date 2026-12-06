// /api/fc/* 路由与 /forecast 页面。只做参数解析和调用，业务都在 engine / db 里。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as q from './db.mjs';

const json = (res, obj, code = 200) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); }
    });
  });
}

export function createRoutes(ctx) {
  // ctx: { getEngine(), getDb(), dbFile, backupsDir, reopen() }
  const horizonOf = (v) => (v === '1h' ? '1h' : '1d');
  const windowOf = (v) => Math.max(1, Math.min(3650, Number(v) || 30));

  return async function handle(req, res, url) {
    const p = url.pathname;
    const e = ctx.getEngine();
    const db = ctx.getDb();

    if (p === '/api/fc/status') {
      const day = Math.floor(Date.now() / 86400e3) * 86400e3;
      const today = q.getForecasts(db, '1d', day);
      const yesterday = db.prepare(`SELECT f.model, f.dir_pred, f.pct_pred, f.p_up, s.actual_pct, s.hit_dir, s.abs_err, s.brier,
        s.in_interval, s.spread_pct, s.suspicious FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id
        WHERE f.horizon='1d' AND f.target_ts=? AND f.sim=0 ORDER BY f.id`).all(day - 86400e3);
      const hour = Math.floor(Date.now() / 3600e3) * 3600e3;
      // 本小时（正在走的那根）和下一小时都取，页面优先显示本小时
      const hourCur = q.getForecasts(db, '1h', hour);
      const hourNext = q.getForecasts(db, '1h', hour + 3600e3);
      const hourLast = db.prepare(`SELECT f.model, f.pct_pred, s.actual_pct, s.hit_dir FROM forecasts f
        LEFT JOIN scores s ON s.forecast_id=f.id WHERE f.horizon='1h' AND f.target_ts=? AND f.sim=0 ORDER BY f.id`).all(hour - 3600e3);
      return json(res, {
        lastTick: e.lastTick,
        candles: { '1d': e.candles['1d'].length, '1h': e.candles['1h'].length },
        todayTarget: day,
        today: today.map((f) => ({ model: f.model, pct: f.pct_pred, pUp: f.p_up, lo: f.lo, hi: f.hi, dir: f.dir_pred, rerun: !!f.rerun })),
        yesterday,
        hourCur,
        hourNext,
        hourLast,
        webhook: !!q.getSetting(db, 'feishuWebhook', '').trim(),
        lastPush: q.getSetting(db, 'lastPush', ''),
        backups: q.listBackups(db, ctx.backupsDir).length,
        dbBytes: fs.existsSync(ctx.dbFile) ? fs.statSync(ctx.dbFile).size : 0,
      });
    }

    if (p === '/api/fc/health') {
      const now = Date.now();
      const candles = db.prepare(`SELECT exchange, interval, COUNT(*) n, MAX(ts) last FROM candles
        GROUP BY exchange, interval ORDER BY interval, exchange`).all();
      const jobs = db.prepare(`SELECT name, horizon, ok, COUNT(*) n FROM jobs
        WHERE finished_at > ? GROUP BY name, horizon, ok ORDER BY name`).all(new Date(now - 86400e3).toISOString());
      const pending1h = q.pendingTargets(db, '1h', now - 48 * 3600e3).length;
      const pending1d = q.pendingTargets(db, '1d', now - 7 * 86400e3).length;
      const hour = Math.floor(now / 3600e3) * 3600e3;
      const day = Math.floor(now / 86400e3) * 86400e3;
      return json(res, {
        now, node: process.versions.node, uptime: Math.round(process.uptime()),
        lastTick: e.lastTick,
        tickAgoSec: e.lastTick ? Math.round((now - Date.parse(e.lastTick)) / 1000) : null,
        dbBytes: fs.existsSync(ctx.dbFile) ? fs.statSync(ctx.dbFile).size : 0,
        forecasts: {
          real: db.prepare('SELECT COUNT(*) n FROM forecasts WHERE sim=0').get().n,
          sim: db.prepare('SELECT COUNT(*) n FROM forecasts WHERE sim=1').get().n,
          scored: db.prepare('SELECT COUNT(*) n FROM scores').get().n,
        },
        pending: { '1h': pending1h, '1d': pending1d },
        candles: candles.map((c) => ({ ...c, last: Number(c.last), ageMin: Math.round((now - Number(c.last)) / 60e3) })),
        jobs24: jobs,
        due: {
          hourSettle: new Date(hour + 65 * 60e3).toISOString(),   // 下一个整点 +05 分
          daySettle: new Date(day + 86400e3 + 10 * 60e3).toISOString(), // 明天 00:10 UTC
        },
      });
    }

    if (p === '/api/fc/series') {
      const h = horizonOf(url.searchParams.get('horizon'));
      return json(res, e.series(h, windowOf(url.searchParams.get('window')), url.searchParams.get('model') || 'ens'));
    }

    if (p === '/api/fc/stats') {
      const h = horizonOf(url.searchParams.get('horizon'));
      return json(res, e.stats(h, windowOf(url.searchParams.get('window')), { includeSim: url.searchParams.get('sim') === '1' }));
    }

    if (p === '/api/fc/detail') {
      const h = horizonOf(url.searchParams.get('horizon'));
      const limit = Math.min(500, Number(url.searchParams.get('limit')) || 60);
      const only = url.searchParams.get('only') || '';
      const rows = db.prepare(`SELECT f.target_ts, f.model, f.pct_pred, f.p_up, f.dir_pred, f.lo, f.hi, f.rerun, f.sim,
        s.actual_pct, s.hit_dir, s.abs_err, s.suspicious FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id
        WHERE f.horizon=? ORDER BY f.target_ts DESC, f.id ASC LIMIT ?`).all(h, limit * 8);
      let list = rows;
      if (only === 'miss') list = rows.filter((r) => r.hit_dir === 0);
      if (only === 'rerun') list = rows.filter((r) => r.rerun);
      if (only === 'suspicious') list = rows.filter((r) => r.suspicious);
      return json(res, list.slice(0, limit));
    }

    if (req.method === 'POST' && p === '/api/fc/run') {
      const b = await readBody(req);
      const h = horizonOf(b.horizon);
      const action = b.action || 'predict';
      try {
        if (action === 'fetch') { await e.refresh(); return json(res, { ok: true }); }
        if (action === 'predict') {
          const target = Number(b.targetTs) || (h === '1d'
            ? Math.floor(Date.now() / 86400e3) * 86400e3
            : Math.floor(Date.now() / 3600e3) * 3600e3 + 3600e3);
          return json(res, await e.predict(h, target));
        }
        if (action === 'settle') {
          const target = Number(b.targetTs) || (h === '1d'
            ? Math.floor(Date.now() / 86400e3) * 86400e3 - 86400e3
            : Math.floor(Date.now() / 3600e3) * 3600e3 - 3600e3);
          return json(res, await e.settle(h, target));
        }
        if (action === 'backup') return json(res, e.backup('manual'));
        return json(res, { error: '未知 action' }, 400);
      } catch (err) {
        return json(res, { error: String(err.message || err) }, 400);
      }
    }

    if (p === '/api/fc/backups') return json(res, q.listBackups(db, ctx.backupsDir));

    if (p === '/api/fc/backup-file') {
      const file = url.searchParams.get('file');
      if (!file || !file.startsWith(ctx.backupsDir) || !fs.existsSync(file)) {
        return json(res, { error: '文件不存在' }, 404);
      }
      const buf = fs.readFileSync(file);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${path.basename(file)}"`,
        'content-length': buf.length,
      });
      return res.end(buf);
    }

    if (req.method === 'POST' && p === '/api/fc/restore') {
      const b = await readBody(req);
      const file = b.file;
      if (!file || !file.startsWith(ctx.backupsDir) || !fs.existsSync(file)) {
        return json(res, { error: '备份文件不存在' }, 400);
      }
      // 1) 恢复前先给现状拍一张快照，失败可回退
      const snap = e.backup('pre-restore');
      // 2) 校验待恢复文件的完整性，不通过就不动
      let ok = false;
      try {
        const probe = new DatabaseSync(file, { readOnly: true });
        ok = String(probe.prepare('PRAGMA integrity_check').get()?.integrity_check || '') === 'ok';
        probe.close();
      } catch { ok = false; }
      if (!ok) return json(res, { error: '备份文件校验失败，已中止恢复', snapshot: snap.file }, 400);
      // 3) 停调度、关连接、覆盖（先写临时文件再 rename）、重开
      await e.stop();
      ctx.getDb().close();
      const tmp = `${ctx.dbFile}.restore`;
      fs.copyFileSync(file, tmp);
      try { fs.unlinkSync(`${ctx.dbFile}-wal`); } catch {}
      try { fs.unlinkSync(`${ctx.dbFile}-shm`); } catch {}
      fs.renameSync(tmp, ctx.dbFile);
      ctx.reopen();
      q.logJob(ctx.getDb(), 'restore', '', true, `从 ${path.basename(file)} 恢复，快照 ${path.basename(snap.file)}`);
      ctx.getEngine().start();
      return json(res, { ok: true, snapshot: snap.file, integrity: 'ok' });
    }

    if (p === '/api/fc/settings') {
      if (req.method === 'GET') {
        const hook = q.getSetting(db, 'feishuWebhook', '');
        return json(res, { feishuWebhook: hook ? `${hook.slice(0, 30)}…` : '', configured: !!hook });
      }
      const b = await readBody(req);
      if (typeof b.feishuWebhook === 'string') q.setSetting(db, 'feishuWebhook', b.feishuWebhook.trim());
      return json(res, { ok: true, configured: !!q.getSetting(db, 'feishuWebhook', '') });
    }

    if (req.method === 'POST' && p === '/api/fc/push') {
      try { return json(res, await e.pushDaily()); }
      catch (err) { return json(res, { error: String(err.message || err) }, 400); }
    }

    return json(res, { error: '未知接口' }, 404);
  };
}

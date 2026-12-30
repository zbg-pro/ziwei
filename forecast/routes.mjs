// /api/fc/* 路由与 /forecast 页面。只做参数解析和调用，业务都在 engine / db 里。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as q from './infra/db.mjs';
import * as vd from './domain/verdict.mjs';
import * as vol from './domain/vol.mjs';
import { SETTLE_PRIMARY, SETTLE_RULE, SETTLE_SPREAD_MAX_PCT, settlementOf } from './domain/settlement.mjs';
import { CODE_VER } from './version.mjs';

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
  // 口径：live=只看赛前真实预测（默认，唯一能当成绩的）；rerun=赛前+补算；all=再加模拟
  const scopeOf = (v) => (v === 'all' || v === 'rerun' ? v : 'live');
  const volCache = {};

  return async function handle(req, res, url) {
    const p = url.pathname;
    const e = ctx.getEngine();
    const db = ctx.getDb();

    if (p === '/api/fc/status') {
      const day = Math.floor(Date.now() / 86400e3) * 86400e3;
      const today = db.prepare(`SELECT * FROM forecasts WHERE horizon='1d' AND target_ts=? AND sim=0 ORDER BY id`).all(day);
      const yesterday = db.prepare(`SELECT f.model, f.dir_pred, f.pct_pred, f.p_up, s.actual_pct, s.actual_close,
        s.actual_gate, s.actual_bfx, s.hit_dir, s.abs_err, s.brier, s.in_interval, s.spread_pct, s.suspicious,
        s.scored_at, s.source_exchange, s.source_close_ts, s.source_meta
        FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id
        WHERE f.horizon='1d' AND f.target_ts=? AND f.sim=0 ORDER BY f.id`).all(day - 86400e3);
      const hour = Math.floor(Date.now() / 3600e3) * 3600e3;
      // 本小时（正在走的那根）和下一小时都取，页面优先显示本小时
      const hourCur = q.getForecasts(db, '1h', hour);
      const hourNext = q.getForecasts(db, '1h', hour + 3600e3);
      const hourLast = db.prepare(`SELECT f.model, f.pct_pred, s.actual_pct, s.actual_close, s.actual_gate, s.actual_bfx,
        s.hit_dir, s.spread_pct, s.suspicious, s.scored_at, s.source_exchange, s.source_close_ts, s.source_meta
        FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id
        WHERE f.horizon='1h' AND f.target_ts=? AND f.sim=0 ORDER BY f.id`).all(hour - 3600e3);
      const settlementForRows = (rows, h, ts) => {
        const r = rows.find((x) => x.actual_pct !== null && x.actual_pct !== undefined) || rows[0];
        return r ? settlementOf(r, { horizon: h, targetTs: ts }) : null;
      };
      // 实时价与在途涨跌：取主源最近两根 1h / 1d K 线（引擎每 10 分钟刷新一次）
      const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
      const hh = db.prepare(`SELECT ts,close FROM candles WHERE exchange='binance' AND symbol='BTCUSDT' AND interval='1h' ORDER BY ts DESC LIMIT 2`).all();
      const dd = db.prepare(`SELECT ts,close FROM candles WHERE exchange='binance' AND symbol='BTCUSDT' AND interval='1d' ORDER BY ts DESC LIMIT 2`).all();
      const live = {
        price: hh[0]?.close ?? null,
        priceTs: hh[0]?.ts ?? null,
        hourChg: hh.length > 1 ? r2((hh[0].close / hh[1].close - 1) * 100) : null,
        // 在途日线 = 现价 / 昨日日收盘 - 1（与日线预测同口径：今收 vs 昨收）
        dayChg: hh.length && dd.length > 1 ? r2((hh[0].close / dd[1].close - 1) * 100) : null,
      };
      return json(res, {
        lastTick: e.lastTick,
        candles: { '1d': e.candles['1d'].length, '1h': e.candles['1h'].length },
        live,
        todayTarget: day,
        today: today.map((f) => ({ model: f.model, pct: f.pct_pred, pUp: f.p_up, lo: f.lo, hi: f.hi, dir: f.dir_pred, rerun: !!f.rerun })),
        yesterday,
        yesterdaySettlement: settlementForRows(yesterday, '1d', day - 86400e3),
        hourCur,
        hourNext,
        hourLast,
        hourLastSettlement: settlementForRows(hourLast, '1h', hour - 3600e3),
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
      // 待结算 = 全部未结算；到期未结 = 结算时点已过还没落账（真积压）
      const pending1h = q.pendingTargets(db, '1h', now - 48 * 3600e3).length;
      const pending1d = q.pendingTargets(db, '1d', now - 7 * 86400e3).length;
      const overdue1h = q.pendingTargets(db, '1h', now - 48 * 3600e3, now - 65 * 60e3).length;
      const overdue1d = q.pendingTargets(db, '1d', now - 7 * 86400e3, now - 86400e3 - 10 * 60e3).length;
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
        overdue: { '1h': overdue1h, '1d': overdue1d },
        // 时效按"这根线什么时候收线"算：ts 是开盘时间，1h 的 ts=06:00 那根到 07:00 才算收线。
        // 原来直接 now - ts 会把"正常的最新一根"算成 88 分钟前，看着像断流。
        candles: candles.map((c) => {
          const period = c.interval === '1h' ? 3600e3 : 86400e3;
          const closeAt = Number(c.last) + period;
          return {
            ...c,
            last: Number(c.last),
            ageMin: Math.round((now - Number(c.last)) / 60e3),
            lagMin: Math.round((now - closeAt) / 60e3),   // ≤0 = 正常（最新一根还没到/刚到收线）
          };
        }),
        // 多源健康：主源之外若都停更，交叉校验形同虚设，页面要明说"单源运行"
        sources: (() => {
          const byEx = new Map();
          for (const c of candles) {
            if (c.interval !== '1h') continue;
            const period = 3600e3;
            const lag = Math.round((now - (Number(c.last) + period)) / 60e3);
            byEx.set(c.exchange, lag);
          }
          const primary = byEx.has('binance') ? byEx.get('binance') : null;
          const others = [...byEx.entries()].filter(([ex]) => ex !== 'binance')
            .map(([exchange, lagMin]) => ({ exchange, lagMin, stale: lagMin > 180 }));
          const staleCount = others.filter((o) => o.stale).length;
          return {
            primary, others,
            singleSource: others.length === 0 || staleCount === others.length,
            note: others.length === 0 ? '没有第二数据源'
              : staleCount === others.length ? `主源 binance 正常；${others.map((o) => o.exchange).join('、')} 停更，目前是单源运行，交叉校验暂不可用`
                : staleCount ? `部分备源停更（${others.filter((o) => o.stale).map((o) => o.exchange).join('、')}）`
                  : '三源都在更新，交叉校验可用',
          };
        })(),
        // 市场结构（B1）：最新一条快照。页面用它显示"市场自己怎么看"，
        // 也让读者能判断市场线这期是"有数据但弃权"还是"根本没取到"。
        market: (() => {
          const m = q.lastMarketSnap(db);
          if (!m) return { present: false, note: '还没有市场快照（下一次预测时会抓一次）' };
          return {
            present: true,
            ts: m.ts,
            ageMin: Math.round((now - m.ts) / 60e3),
            basisPct: m.basis, fundingPct: m.funding, lsr: m.lsr, oi: m.oi,
          };
        })(),
        // 结算来源声明（B4）：规则 + 最近一条已结算记录的完整声明
        settlement: (() => {
          const lastRow = db.prepare(`SELECT f.horizon, f.target_ts, s.* FROM scores s
            JOIN forecasts f ON f.id=s.forecast_id
            WHERE s.actual_pct IS NOT NULL ORDER BY s.scored_at DESC, f.target_ts DESC LIMIT 1`).get();
          return {
            primary: SETTLE_PRIMARY,
            thresholdPct: SETTLE_SPREAD_MAX_PCT,
            rule: SETTLE_RULE,
            last: lastRow ? settlementOf(lastRow, { horizon: lastRow.horizon, targetTs: lastRow.target_ts }) : null,
          };
        })(),
        jobs24: jobs,
        due: {
          hourSettle: new Date(hour + 65 * 60e3).toISOString(),   // 下一个整点 +05 分
          daySettle: new Date(day + 86400e3 + 10 * 60e3).toISOString(), // 明天 00:10 UTC
        },
      });
    }

    if (p === '/api/fc/series') {
      const h = horizonOf(url.searchParams.get('horizon'));
      return json(res, e.series(h, windowOf(url.searchParams.get('window')), url.searchParams.get('model') || 'ens',
        { scope: scopeOf(url.searchParams.get('scope')), ver: url.searchParams.get('ver') || 'all' }));
    }

    if (p === '/api/fc/gate') {
      // 阈值实验：同一批已结算的预测，按"表态强度"分层看扣成本结果
      const h = horizonOf(url.searchParams.get('horizon'));
      return json(res, e.gateSweep(h, windowOf(url.searchParams.get('window')),
        { scope: scopeOf(url.searchParams.get('scope')), ver: url.searchParams.get('ver') || 'all' }));
    }

    // 概率校准：p_up 分箱 vs 实际上涨频率 + ECE
    if (p === '/api/fc/calib') {
      const h = horizonOf(url.searchParams.get('horizon'));
      return json(res, e.calibration(h, windowOf(url.searchParams.get('window')),
        { scope: scopeOf(url.searchParams.get('scope')), ver: url.searchParams.get('ver') || 'all' }));
    }

    // 封存检验：同为离线工具产物
    if (p === '/api/fc/holdout') {
      const hz = url.searchParams.get('horizon') === '1d' ? '1d' : '1h';
      const file = path.join(path.dirname(ctx.dbFile), `holdout-${hz}.json`);
      if (!fs.existsSync(file)) return json(res, { ready: false, hint: `还没跑过 ${hz} 的封存检验：node tools/holdout-check.mjs ${hz} ${hz === '1h' ? 600 : 300}` });
      try {
        return json(res, { ready: true, ...JSON.parse(fs.readFileSync(file, 'utf8')) });
      } catch (err) {
        return json(res, { ready: false, hint: `holdout.json 读不了：${err.message}` });
      }
    }

    // 特征消融：读离线工具跑出来的结果（不在这里现算，避免拖慢页面）
    if (p === '/api/fc/ablation') {
      const file = path.join(path.dirname(ctx.dbFile), 'ablation.json');
      if (!fs.existsSync(file)) return json(res, { ready: false, hint: '还没跑过消融：node tools/feature-ablation.mjs 1h 600' });
      try {
        return json(res, { ready: true, ...JSON.parse(fs.readFileSync(file, 'utf8')) });
      } catch (err) {
        return json(res, { ready: false, hint: `ablation.json 读不了：${err.message}` });
      }
    }

    // 两两对决（McNemar 配对检验）：现算，因为要跟着窗口/口径/版本切换
    if (p === '/api/fc/pairwise') {
      const h = horizonOf(url.searchParams.get('horizon'));
      const window = Math.max(1, Math.min(100000, Number(url.searchParams.get('window')) || 90));
      const scope = url.searchParams.get('scope') || 'live';
      const ver = url.searchParams.get('ver') || 'all';
      const group = ['core', 'divine', 'all'].includes(url.searchParams.get('group')) ? url.searchParams.get('group') : 'core';
      return json(res, e.pairwise(h, window, { scope, ver, group }));
    }

    if (p === '/api/fc/pulse') {
      const h = horizonOf(url.searchParams.get('horizon'));
      const limit = Math.min(60, Number(url.searchParams.get('limit')) || 14);
      return json(res, e.pulse(h, limit));
    }

    // 波动档位：只描述"现在风多大"（当前档位 + 各档历史均值 + 打平门槛），不猜单根涨跌幅。
    // 8900 根 1h 全量扫一遍约几毫秒，60 秒内存缓存足够，别每次请求都读库。
    if (p === '/api/fc/vol') {
      const h = horizonOf(url.searchParams.get('horizon'));
      const hit = volCache[h];
      if (!hit || Date.now() - hit.at > 60e3) {
        const rows = db.prepare(`SELECT close FROM candles WHERE exchange='binance' AND symbol='BTCUSDT' AND interval=? ORDER BY ts`).all(h);
        volCache[h] = { at: Date.now(), data: vol.buildVol(vol.absSeries(rows), h) };
      }
      return json(res, { ...(volCache[h].data || { horizon: h, error: '样本不足' }), codeVer: CODE_VER });
    }

    // 结论：默认给"当前这一期"+"最近一期已结算"，也可以按 ts / date+hour 指定，或列历史
    if (p === '/api/fc/verdict') {
      const h = horizonOf(url.searchParams.get('horizon'));
      const now = Date.now();
      const slot = h === '1h' ? 3600e3 : 86400e3;
      const cur = Math.floor(now / slot) * slot;

      if (url.searchParams.get('list')) {
        const days = Math.min(120, Number(url.searchParams.get('days')) || 7);
        return json(res, { horizon: h, list: vd.listVerdicts(db, h, { sinceTs: now - days * 86400e3, limit: 200 }) });
      }
      const tsRaw = url.searchParams.get('ts');
      const date = url.searchParams.get('date');
      const hour = url.searchParams.get('hour');
      let ts = null;
      if (tsRaw) ts = Number(tsRaw);
      else if (date) {
        const base = Date.parse(`${date}T00:00:00Z`);
        if (!Number.isFinite(base)) return json(res, { error: 'date 格式应为 YYYY-MM-DD' }, 400);
        ts = base + (h === '1h' ? Math.max(0, Math.min(23, Number(hour) || 0)) * 3600e3 : 0);
      }
      if (ts) {
        // 指定的时段：优先用已落库的（历史结论不因重算而变），没有就现算
        const stored = vd.getVerdict(db, h, ts);
        return json(res, { horizon: h, mode: 'slot', cur: stored || vd.buildAndSave(db, h, ts), codeVer: CODE_VER });
      }
      // 默认：当前期（可能未收盘）+ 最近一期已结算
      const curV = vd.buildVerdict(db, h, cur);
      if (vd.FINAL_STATES.has(curV.state)) vd.saveVerdict(db, curV);
      const lastTs = db.prepare(`SELECT MAX(f.target_ts) t FROM forecasts f JOIN scores s ON s.forecast_id=f.id
        WHERE f.horizon=? AND f.sim=0 AND f.rerun=0`).get(h).t;
      let last = null;
      if (lastTs) last = vd.getVerdict(db, h, lastTs) || vd.buildAndSave(db, h, lastTs);
      const recent = vd.listVerdicts(db, h, { sinceTs: now - 7 * 86400e3, limit: 24 });
      return json(res, { horizon: h, mode: 'latest', codeVer: CODE_VER, cur: curV, last, recent });
    }

    if (p === '/api/fc/stats') {
      const h = horizonOf(url.searchParams.get('horizon'));
      return json(res, e.stats(h, windowOf(url.searchParams.get('window')),
        { scope: scopeOf(url.searchParams.get('scope')), ver: url.searchParams.get('ver') || 'all' }));
    }

    // D4：术数三才面板（最新一期天时/地利/人和明细 + 预注册实验对照）
    if (p === '/api/fc/divine') {
      const h = horizonOf(url.searchParams.get('horizon'));
      const w = url.searchParams.get('window') ? windowOf(url.searchParams.get('window')) : 90;
      const ts = url.searchParams.get('ts') ? Number(url.searchParams.get('ts')) : null;
      return json(res, e.divineBoard(h, w, { targetTs: Number.isFinite(ts) ? ts : null }));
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
        if (action === 'push') return json(res, await e.pushDaily(true));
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
      const count = (db) => ({
        forecasts: db.prepare('SELECT COUNT(*) n FROM forecasts').get().n,
        scores: db.prepare('SELECT COUNT(*) n FROM scores').get().n,
      });
      const before = count(ctx.getDb());
      await e.stop();
      ctx.getDb().close();
      const tmp = `${ctx.dbFile}.restore`;
      let swapped = false;
      try {
        fs.copyFileSync(file, tmp);
        try { fs.unlinkSync(`${ctx.dbFile}-wal`); } catch {}
        try { fs.unlinkSync(`${ctx.dbFile}-shm`); } catch {}
        fs.renameSync(tmp, ctx.dbFile);
        swapped = true;
      } finally {
        // 不论换没换成，库和调度都得活过来；否则服务变哑巴，页面上看不出来
        ctx.reopen();
        ctx.getEngine().start();
      }
      if (!swapped) return json(res, { error: '覆盖数据库失败，已回到原库', snapshot: snap.file }, 500);
      const after = count(ctx.getDb());
      q.logJob(ctx.getDb(), 'restore', '', true,
        `从 ${path.basename(file)} 恢复：预测 ${before.forecasts}→${after.forecasts}，成绩 ${before.scores}→${after.scores}，快照 ${path.basename(snap.file)}`);
      return json(res, { ok: true, snapshot: snap.file, integrity: 'ok', before, after });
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
      try { return json(res, await e.pushDaily(true)); }
      catch (err) { return json(res, { error: String(err.message || err) }, 400); }
    }

    return json(res, { error: '未知接口' }, 404);
  };
}

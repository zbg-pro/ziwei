// 预测引擎：抓价 → 预测 → 结算 → 备份 → 推送，以及一个 60 秒轮询的调度器。
// 设计原则：不依赖 crontab；每个动作都可重跑（靠数据库唯一键保证幂等）；
// 错过的时间点在后续 tick 里自动补跑，并标记 rerun=1。

import fs from 'node:fs';
import path from 'node:path';
import { fetchCandles } from '../infra/sources.mjs';
import { predictAll, MODELS, BENCH_MODELS } from '../domain/models.mjs';
import { fetchMarketSnap } from '../infra/market.mjs';
import { ledgerOf, costSweep, COST_OPT_PCT, COST_EXEC_PCT, SLIPPAGE_PCT, execRawOf } from '../domain/ledger.mjs';
import { buildSettlement, settlementOf, settlementLine } from '../domain/settlement.mjs';
import { CODE_VER } from '../version.mjs';
import { DIVINE_MODELS } from '../domain/divine.mjs';
import { SANCAI_VERSION } from '../domain/sancai.mjs';
import { placeboTest } from '../domain/placebo.mjs';
import * as q from '../infra/db.mjs';
import * as vd from '../domain/verdict.mjs';
import { erfc, pAboveHalf, mcnemar, bhQ, wilson, bootCI, needWinRate } from '../domain/statmath.mjs';
import { persistDir } from '../domain/baselines.mjs';

// 对外仍然从 engine 导出，测试和工具不用改 import 路径
export { erfc, pAboveHalf, mcnemar, bhQ, wilson, needWinRate };

export const SYMBOLS = { binance: 'BTCUSDT', gate: 'BTC_USDT', bitfinex: 'BTCUSD', okx: 'BTC-USDT' };
const HOUR = 3600e3;
const DAY = 86400e3;
// 1h 行情保留天数（D2）：原 90 天会删掉回填好的历史；留 400 天供一年滚动评估。
export const CANDLE_RETENTION_DAYS = 400;
// 一次"下注"要付的往返成本（%）。现货 taker 双边约 0.2%，这里取 0.1% 的乐观值：
// 连最便宜的成本都赚不回来，就是明确没有交易价值——用它做否定判断是安全的。
export const COST_PCT = 0.1;
const dayStart = (t) => Math.floor(t / DAY) * DAY;
const hourStart = (t) => Math.floor(t / HOUR) * HOUR;
const iso = (ts) => new Date(ts).toISOString();

// 人类可读的时长：5.2 小时 → "5 小时 12 分"
const fmtH = (h) => {
  const hh = Math.floor(h);
  const mm = Math.round((h - hh) * 60);
  return hh ? `${hh} 小时${mm ? ` ${mm} 分` : ''}` : `${mm} 分`;
};

const round = (n, d = 3) => (n === null || n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d);

export class Engine {
  constructor(db, dbFile, backupsDir) {
    this.db = db;
    this.dbFile = dbFile;
    this.backupsDir = backupsDir;
    this.timer = null;
    this.busy = null;   // 正在跑的 tick，恢复前要等它收尾
    this.candles = { '1d': [], '1h': [] };
    this.lastFetch = 0;
    this.lastTick = null;
    this.exDownUntil = {};   // 校验源熔断：被墙的域名不再每个 tick 去撞，省得连带拖死主源
    // 市场快照抓取函数做成可替换的：单测里塞一个假快照，绝不联网。
    this.marketFetch = fetchMarketSnap;
    this.mktCache = null;
    this.mktSeriesCache = null;   // 市场结构历史（给逻辑回归当特征用），10 分钟刷新一次
  }

  // ---------- 数据 ----------
  // 抓行情分两轮：先把两个周期的主源（binance）都抓到，再去碰校验源。
  // 原因（2026-12-23 实测）：这台机器上 gate / bitfinex 稳定不可达，一旦某个请求撞过去超时，
  // 同一进程里紧接着的 binance 请求也会全超时（1d 抓到、1h 三个域名全挂）。
  // 所以顺序固定为「主源 × 全部周期」→「校验源 × 全部周期」，校验源失败后熔断 30 分钟。
  async refresh() {
    const DBG = process.env.FC_DEBUG === '1';
    const t0 = Date.now();
    const dbg = (...a) => { if (DBG) console.log('[refresh]', ((Date.now() - t0) / 1000).toFixed(1) + 's', ...a); };
    // 抓行情的日志只留"真出问题"的：
    //   · 主源 binance 失败 → 记 fetch（30 分钟一条）
    //   · 校验源（okx/gate/bitfinex）失败 → 记 verify，6 小时一条，且说明不影响主源
    // 成功不记：每 10 分钟一条"抓到了"是纯噪音，判断系统活着看 K 线时间就够了。
    const note = (ex, interval, msg) => {
      const isMain = ex === 'binance';
      const key = `fetchFailLog:${ex}:${interval}`;
      const last = q.getSetting(this.db, key, '');
      const throttle = isMain ? 30 * 60e3 : 6 * 3600e3;
      if (!last || Date.now() - Date.parse(last) > throttle) {
        q.logJob(this.db, isMain ? 'fetch' : 'verify', interval, false,
          isMain ? `${ex}: ${msg}` : `校验源 ${ex} 不可达（${msg}）；主源正常，仅少一道交叉核对`);
        q.setSetting(this.db, key, new Date().toISOString());
      }
    };

    // 第一轮：主源
    for (const interval of ['1d', '1h']) {
      const limit = interval === '1d' ? 300 : 200;
      let mainOk = false;
      for (const attempt of [1, 2]) {
        const at = Date.now();
        try {
          const rows = await fetchCandles('binance', interval, { limit });
          q.upsertCandles(this.db, 'binance', SYMBOLS.binance, interval, rows);
          mainOk = true;
          dbg('main ok', interval, rows.length, Date.now() - at, 'ms');
          break;
        } catch (e) {
          dbg('main FAIL', interval, e.name, Date.now() - at, 'ms');
          note('binance', interval, e.message);
          if (attempt === 1) await new Promise((r) => setTimeout(r, 800));
        }
      }
      if (!mainOk) q.logJob(this.db, 'fetch', interval, false, '主源两轮都失败，本次沿用库里的旧 K 线');
      // 主源没拉到也不能让内存空着：老数据至少还能预测，别把整点那一笔丢掉。
      // 只要库里比内存新就采用库里（可能是另一个进程补抓进来的）。
      // 内存里多载一些历史（1h 2000 根 ≈ 83 天）：逻辑回归/时辰基线/回测才有足够样本，
      // 但只从库里读，不多发网络请求。
      const loadLimit = interval === '1h' ? 2000 : 500;
      const fresh = q.getCandles(this.db, 'binance', SYMBOLS.binance, interval, loadLimit);
      const lastMem = this.candles[interval].at(-1)?.ts || 0;
      const lastDb = fresh.at(-1)?.ts || 0;
      // 库里更新或库里历史更长（比如刚跑完回填）都采用库里版本，让 2000 根历史立即生效
      if (fresh.length && (lastDb > lastMem || fresh.length > this.candles[interval].length)) this.candles[interval] = fresh;
      else if (!this.candles[interval].length) this.candles[interval] = fresh;
    }

    // 第二轮：校验源（只取最近 30 根，用于价差旁证；挂了不影响预测）。
    // D2：OKX 本机可达，默认作为第二现货校验源；gate / bitfinex 长期不可达，
    // 只有 FC_VERIFY=1 时才顺带尝试。任一源失败熔断 30 分钟，不拖垮主源。
    const now = Date.now();
    const alive = ['okx', ...(process.env.FC_VERIFY === '1' ? ['gate', 'bitfinex'] : [])]
      .filter((ex) => !(this.exDownUntil[ex] > now));
    for (const interval of ['1d', '1h']) {
      await Promise.allSettled(alive.map(async (ex) => {
        try {
          const rows = await fetchCandles(ex, interval, { limit: 30 });
          q.upsertCandles(this.db, ex, SYMBOLS[ex], interval, rows);
        } catch (e) {
          this.exDownUntil[ex] = Date.now() + 30 * 60e3;   // 失败即熔断，30 分钟内不再碰
          note(ex, interval, e.message);
        }
      }));
    }
    dbg('done');
    this.lastFetch = Date.now();
  }

  async ensureFresh(maxAgeMs = 10 * 60e3) {
    if (Date.now() - this.lastFetch > maxAgeMs || !this.candles['1d'].length) await this.refresh();
  }

  // ---------- 预测 ----------
  async predict(horizon, targetTs, { sim = false } = {}) {
    // 补跑不靠调用方传参，按事实判定：目标窗口收盘之后才生成的才算补跑。
    // 窗口内的迟到（重启、手动补算）虽然晚，但特征只用窗口前的数据，不算污染。
    const period = horizon === '1h' ? HOUR : DAY;
    const rerun = Date.now() >= targetTs + period;
    await this.ensureFresh();
    const rows = this.candles[horizon].filter((r) => r.ts < targetTs);
    if (rows.length < 30) {
      q.logJob(this.db, 'predict', horizon, false, `K 线不足（${rows.length}）`);
      return { ok: false, reason: `K 线不足（${rows.length}）` };
    }
    const weights = this.ensWeights(horizon, targetTs);
    // 区间宽度按各模型自己的历史残差 80 分位来定（只看本期之前已结算的行，绝不看未来）
    const residQ = this.residQuantiles(horizon, targetTs);
    // 市场线（B1）：拿不到就返回 null，predictAll 里就不出这一条，不插废票
    const market = await this.marketContext(horizon, targetTs);
    // 市场结构历史（B2）：默认【不开】。
    // 理由：2026-12-24 用 330 个历史时段做 A/B（tools/market-features.mjs），
    // 命中率只差 +0.4pt、Brier 一模一样（0.2592），330 个时段里只有 18 个方向不同——
    // 这点差异全在噪声里，不能据此说"加了三个市场特征更准"。
    // 代码留着、工具留着，等样本攒够（或换更好的特征形式）再开，用 setting 一键切换：
    //   curl -X POST /api/fc/settings -d '{"key":"mktFeatures","value":"1"}'
    const useMktFeat = (q.getSetting(this.db, 'mktFeatures', '0') === '1') || process.env.FC_MKT_FEATURES === '1';
    const preds = predictAll(rows, {
      interval: horizon, weights, targetTs, residQ, market,
      mktSeries: useMktFeat ? this.marketSeries() : null,
    });
    const made = preds.filter((p) => q.saveForecast(this.db, {
      horizon, targetTs, model: p.model, symbol: 'BTC',
      pctPred: p.pctPred, pUp: p.pUp, dirPred: p.dirPred,
      lo: p.lo, hi: p.hi, features: p.features, rerun, sim, codeVer: CODE_VER,
    })).length;
    // 日志里写清这一批是赛前还是补算：补算的账不能和赛前的账混着看
    q.logJob(this.db, 'predict', horizon, true,
      `target=${iso(targetTs)} ${rerun ? '补算' : '赛前'} 新增 ${made}/${preds.length}`
      + (market && market.snap ? `（含市场线，快照 ${iso(market.snap.ts)}）` : '（无市场快照，本次不含市场线）'));
    return { ok: true, made, rows: rows.length };
  }

  // 市场快照：同一个 10 分钟窗口内只抓一次（1h 的预测和 1d 的预测共用一份）。
  // 抓不到不算错误、不影响任何其它模型，只记一条任务日志——市场线是"对照线"，
  // 它的缺席不该拖垮整台实验。
  async marketContext(horizon, targetTs) {
    if (process.env.FC_NO_MARKET === '1') return null;
    let snap = this.mktCache;
    if (!snap || Date.now() - snap.at > 10 * 60e3) {
      const s = await this.marketFetch();
      snap = { ...s, at: Date.now() };
      this.mktCache = snap;
      if (s.ok) {
        q.upsertMarketSnap(this.db, s);
      } else {
        // 期现/资金费率抓不到不影响预测（只是少一条市场线），6 小时提示一次就够
        const key = 'mktFailLog';
        const last = q.getSetting(this.db, key, '');
        if (!last || Date.now() - Date.parse(last) > 6 * 3600e3) {
          q.logJob(this.db, 'market', horizon, false, `市场快照抓取失败：${s.err}（不影响预测，只是本期没有市场线）`);
          q.setSetting(this.db, key, new Date().toISOString());
        }
      }
    }
    const hist = q.recentMarketSnaps(this.db, targetTs, 48);
    if (!snap.ok) {
      // 本次抓取失败不该把历史快照一起丢掉：术数三才的「人和」只用历史库里的快照，
      // 照样能算；市场线（mkt）依赖本次快照 ok，仍不出现。没有历史才返回 null。
      return hist.length ? { hist } : null;
    }
    return { snap, hist };
  }

  // 市场结构历史（按 ts 升序）。逻辑回归要用它算"资金费率/多空比在最近 48 小时里偏不偏高"。
  // 一次查 600 条（约 25 天），缓存 10 分钟——每小时的预测没必要重新扫库。
  marketSeries() {
    const now = Date.now();
    if (this.mktSeriesCache && now - this.mktSeriesCache.at < 10 * 60e3) return this.mktSeriesCache.rows;
    const rows = this.db.prepare(`SELECT ts, funding, lsr, oi FROM market_snap ORDER BY ts DESC LIMIT 600`).all().reverse();
    this.mktSeriesCache = { at: now, rows };
    return rows;
  }

  // 各模型历史 |预测−实际| 的 80 分位，作为 80% 区间的半宽。
  // 门槛：该模型在本期之前至少 30 条已结算记录，否则返回空（模型自己退回 0.75×ATR）。
  // 只数 sim=0 且真实结算过的行：模拟行是按同一套代码生成的，拿来当"自己的偏差"会循环论证。
  residQuantiles(horizon, targetTs) {
    const rows = this.db.prepare(`SELECT f.model, s.abs_err FROM scores s JOIN forecasts f ON f.id = s.forecast_id
      WHERE f.horizon=? AND f.target_ts<? AND s.abs_err IS NOT NULL AND f.sim=0 AND s.suspicious=0
      ORDER BY f.target_ts DESC LIMIT 4000`).all(horizon, targetTs);
    const by = new Map();
    for (const r of rows) {
      if (!by.has(r.model)) by.set(r.model, []);
      by.get(r.model).push(r.abs_err);
    }
    const out = {};
    for (const [model, arr] of by) {
      if (arr.length < 30) continue;
      arr.sort((a, b) => a - b);
      out[model] = arr[Math.min(arr.length - 1, Math.floor(0.8 * arr.length))];
    }
    return out;
  }

  // ens 的权重：近 60 条已结算 Brier 的"技能分"，再压到 [0.3, 1.7]。
  // 原来直接用 1/Brier：只要某个模型最近几十次运气好（Brier 0.20），权重就 5 倍于别人，
  // 组合被单一模型绑走，等于"追着最近手气好的跑"。现在改成线性技能 + 上下限。
  ensWeights(horizon, targetTs = null) {
    const w = {};
    for (const m of ['logit', 'mom5', 'meanrev']) {
      const rows = q.recentScores(this.db, m, horizon, 60, targetTs).filter((r) => Number.isFinite(r.brier));
      if (!rows.length) { w[m] = 1; continue; }
      const b = rows.reduce((s, r) => s + r.brier, 0) / rows.length;
      // 0.25 = 抛硬币水平；比它好 → 加权，比它差 → 减权，幅度锁死在 ±0.7
      w[m] = 1 + Math.max(-0.7, Math.min(0.7, (0.25 - b) * 8));
    }
    return w;
  }

  // ---------- 结算 ----------
  async settle(horizon, targetTs) {
    // 上一次刚判过"缺 K 线"的，5 分钟内不再重试
    const skipAt = q.getSetting(this.db, `settleSkip:${horizon}:${targetTs}`, '');
    if (skipAt && Date.now() - Number(skipAt) < 5 * 60e3) return { ok: false, reason: '缺 K 线退避中' };
    await this.ensureFresh();
    const pending = q.pendingScores(this.db, horizon, targetTs);
    if (!pending.length) return { ok: true, scored: 0 };
    let main = this.candles[horizon];
    const pick = () => [main.find((r) => r.ts === targetTs), main.filter((r) => r.ts < targetTs).at(-1)];
    if (!pick()[0] || !pick()[1]) {
      // 刚收线、内存里的行情还是 10 分钟前的，强制拉一次再判。
      // 但补结算会连着结多个小时，1 分钟内只拉一次，别把接口打成筛子
      if (Date.now() - this.lastFetch > 55e3) await this.refresh();
      main = this.candles[horizon];
    }
    const [close, prev] = pick();
    if (!close || !prev) {
      // 缺 K 线多半是行情没抓回来。原来每个 tick（每分钟）都会重试一遍并写一条日志，
      // 一小时能刷出上百行 "缺 K 线"，把任务表淹了。改成：等 5 分钟再试，日志 30 分钟一条。
      q.setSetting(this.db, `settleSkip:${horizon}:${targetTs}`, String(Date.now()));
      const logKey = `settleMissLog:${horizon}:${targetTs}`;
      const lastLog = q.getSetting(this.db, logKey, '');
      if (!lastLog || Date.now() - Date.parse(lastLog) > 30 * 60e3) {
        // 这是"还没收线、在等"，不是故障，别记成失败（原来的失败表里一半是它在刷）
        q.logJob(this.db, 'wait', horizon, true, `等收线 target=${iso(targetTs)}（缺 K 线，5 分钟后再试）`);
        q.setSetting(this.db, logKey, new Date().toISOString());
      }
      return { ok: false, reason: '目标 K 线还没收线' };
    }
    const actualPct = (close.close / prev.close - 1) * 100;
    // 平盘死区 ±0.1%，与 models.mjs 的 dirOf 同一口径（改一处必须改两处）。
    // 实测过按 ATR 归一（k×ATR）：对 1h 反而把死区从 0.1% 放大到 0.21%、判平从 18% 到 40%，命中率只差 1.2pt，
    // 所以维持固定值。理由见 research/信心分校准-2026-12-31.md 第七节。
    const dirActual = actualPct >= 0.1 ? 'up' : actualPct <= -0.1 ? 'down' : 'flat';
    const rowOf = (ex, sym) => q.getCandleRow(this.db, ex, sym, horizon, targetTs);
    const gRow = rowOf('gate', SYMBOLS.gate);
    const bRow = rowOf('bitfinex', SYMBOLS.bitfinex);
    const oRow = rowOf('okx', SYMBOLS.okx);
    const pRow = rowOf('binance', SYMBOLS.binance);
    const g = gRow?.close ?? null;
    const b = bRow?.close ?? null;
    const o = oRow?.close ?? null;
    const scoredAt = new Date().toISOString();
    // B4：主源/时点/分歧处理统一生成一份声明，随每条 scores 落库
    const settlement = buildSettlement({
      horizon, targetTs, scoredAt,
      primary: { exchange: 'binance', close: close.close, fetchedAt: pRow?.fetched_at || null },
      checks: [
        { exchange: 'okx', close: o, fetchedAt: oRow?.fetched_at || null },
        { exchange: 'gate', close: g, fetchedAt: gRow?.fetched_at || null },
        { exchange: 'bitfinex', close: b, fetchedAt: bRow?.fetched_at || null },
      ],
    });
    const spreadPct = settlement.spreadPct;
    const suspicious = settlement.suspicious;

    for (const f of pending) {
      // abstain（弃权）和平盘一样，不参与方向对错
      const hitDir = f.dir_pred === 'flat' || f.dir_pred === 'abstain' || dirActual === 'flat'
        ? null : f.dir_pred === dirActual ? 1 : 0;
      const hasPct = Number.isFinite(f.pct_pred);
      const hasBand = Number.isFinite(f.lo) && Number.isFinite(f.hi);
      q.saveScore(this.db, f.id, {
        actualPct: round(actualPct), actualClose: close.close, actualOpen: close.open,
        actualGate: g, actualBfx: b, actualOkx: o, spreadPct,
        dirActual, hitDir,
        absErr: hasPct ? round(Math.abs(f.pct_pred - actualPct)) : null,
        // 平盘日按 0.5 记，不当成跌
        brier: round((f.p_up - (dirActual === 'up' ? 1 : dirActual === 'down' ? 0 : 0.5)) ** 2, 4),
        inInterval: hasBand ? (f.lo <= actualPct && actualPct <= f.hi ? 1 : 0) : null,
        suspicious,
        scoredAt,
        sourceExchange: settlement.primary,
        sourceCloseTs: settlement.closeTs,
        sourceMeta: settlement,
      });
    }
    q.logJob(this.db, 'settle', horizon, true, `target=${iso(targetTs)} 结算 ${pending.length} 条 实际 ${round(actualPct)}%${suspicious ? ' 数据可疑' : ''}；${settlementLine(settlement)}`);
    // 结算完顺手写一条结论（模板+数字，不调用任何模型）。写失败不能影响结算本身。
    try { vd.buildAndSave(this.db, horizon, targetTs); } catch (e) { q.logJob(this.db, 'verdict', horizon, false, e.message); }
    return { ok: true, scored: pending.length, actualPct, suspicious, settlement };
  }

  // ---------- 备份 ----------
  backup(kind = 'auto', keep = 10) {
    const info = q.backup(this.db, this.dbFile, this.backupsDir, kind);
    this.db.prepare('INSERT INTO backups (file, bytes, created_at, kind) VALUES (?, ?, ?, ?)')
      .run(info.file, info.bytes, info.createdAt, kind);
    const removed = q.pruneBackups(this.db, this.backupsDir, keep);
    q.logJob(this.db, 'backup', '', true, `新增 ${path.basename(info.file)}（${Math.round(info.bytes / 1024)}KB），清理 ${removed} 份`);
    return { ...info, removed };
  }

  // ---------- 调度 ----------
  start() {
    if (this.timer) return;
    const loop = () => {
      if (this.busy) return;                       // 上一轮还没跑完就跳过，避免叠加
      this.busy = this.tick()
        .catch((e) => q.logJob(this.db, 'tick', '', false, e.message))
        .finally(() => { this.busy = null; });
    };
    loop();
    this.timer = setInterval(loop, 60e3);
    // 不 unref：调度器本身就要把进程钉住。unref 之后一旦监听口出问题，
    // 事件循环空了 node 会静默退出，看起来像"服务突然没了"，日志里什么都没有
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.busy) await this.busy.catch(() => {});   // 等手上这一轮结束再关库
  }

  async tick() {
    const now = Date.now();
    // 心跳落库：进程重启后才知道"上次活到几点"
    const prevBeat = q.getSetting(this.db, 'lastTickAt', '');
    this.lastTick = new Date().toISOString();
    q.setSetting(this.db, 'lastTickAt', this.lastTick);
    // 每次 tick 都比一下上次心跳：这样"进程没死、只是电脑睡了"也能发现
    // （睡眠恢复后进程不重启，只在原地继续跑，靠 beatChecked 那种一次性检查会漏掉）
    // 缺口小于门槛时 checkGapAlert 直接 return，同一缺口靠 alertGapEnd 去重，不会刷屏
    await this.checkGapAlert(prevBeat).catch((e) => q.logJob(this.db, 'alert', '', false, e.message));
    const day = dayStart(now);
    const hour = hourStart(now);

    // 日线：每日 UTC 00:15 之后预测当天，00:10 结算前一天。
    // 以前是 01:00 才预测，等于把当天头 61 分钟白白让掉（那段行情已经发生在"要预测的这一天"里），
    // 而且页面上"落库时机"永远显示"晚 61 分"，容易被误读成补算。
    // 提前到 00:15 的前提是前一日的日线已经收线落库——没到就这一分钟先跳过，下一分钟自然会再来，
    // 不做"拿旧数据先猜一版"，否则特征悄悄滞后一天，还查不出来。
    if (!q.getForecasts(this.db, '1d', day).length && now >= day + 15 * 60e3) {
      await this.refresh();                                  // 一天一次，确保前一日的日线在库里
      const lastDaily = this.candles['1d'].at(-1)?.ts || 0;
      if (lastDaily >= day - DAY) await this.predict('1d', day);
    }
    if (now >= day + 10 * 60e3) await this.settle('1d', day - DAY);

    // 小时线：每小时 :05 预测下一个完整小时；:05 结算上一个小时
    // 进程重启常常错开 :05，这里顺手补上"本小时"缺失的那条（标记补跑，成绩单默认不计）
    if (now - hour >= 5 * 60e3 && !q.getForecasts(this.db, '1h', hour).length) {
      await this.predict('1h', hour);
    }
    if (now - hour >= 5 * 60e3 && !q.getForecasts(this.db, '1h', hour + HOUR).length) {
      await this.predict('1h', hour + HOUR);
    }
    if (now >= hour + 5 * 60e3) await this.settle('1h', hour - HOUR);

    // 补预测：停机/重启漏掉的整点，回看 24 小时补上，否则小时曲线会断档。
    // 只用目标时刻之前已收线的数据（predict 内部 rows.ts < targetTs），无未来信息泄漏；
    // 这些补出来的行 rerun=1，成绩单默认不计入，只用来补图。
    const haveHour = new Set(this.db.prepare(`SELECT DISTINCT target_ts FROM forecasts WHERE horizon='1h'`).all().map((r) => r.target_ts));
    for (let t = hourStart(now) - HOUR; t >= hourStart(now) - 24 * HOUR; t -= HOUR) {
      if (!haveHour.has(t)) await this.predict('1h', t);
    }
    // 日线同理，回看 3 天（补出来的同样 rerun=1）
    const haveDay = new Set(this.db.prepare(`SELECT DISTINCT target_ts FROM forecasts WHERE horizon='1d'`).all().map((r) => r.target_ts));
    for (let t = dayStart(now) - DAY; t >= dayStart(now) - 3 * DAY; t -= DAY) {
      if (!haveDay.has(t)) await this.predict('1d', t);
    }

    // 补结算：睡觉/重启/关机期间漏结算的账，能补就补（1h 回看 48 小时，1d 回看 7 天）
    for (const t of q.pendingTargets(this.db, '1h', now - 48 * HOUR).map((x) => x.target_ts).slice(-24)) {
      if (t + HOUR <= now) await this.settle('1h', t);
    }
    for (const t of q.pendingTargets(this.db, '1d', now - 7 * DAY).map((x) => x.target_ts).slice(-7)) {
      if (t + DAY <= now) await this.settle('1d', t);
    }

    // 备份：每日 UTC 03:00 之后一次；每日信：00:20 之后一次（日线 00:15 预测完）
    const today = iso(now).slice(0, 10);
    if (now >= day + 3 * HOUR) {
      const has = q.listBackups(this.db, this.backupsDir).some((b) => b.kind === 'auto' && iso(b.created_at).slice(0, 10) === today);
      if (!has) this.backup('auto');
    }
    // 1H 行情保留 CANDLE_RETENTION_DAYS 天（D2 从 90 天放宽到 400 天），防止无限长大（每天做一次就够）
    if (now >= day + 20 * 60e3 && !q.getSetting(this.db, 'lastClean', '').startsWith(today)) {
      this.db.prepare('DELETE FROM candles WHERE interval=? AND ts < ?').run('1h', now - CANDLE_RETENTION_DAYS * DAY);
      this.db.prepare("DELETE FROM jobs WHERE finished_at < ?").run(new Date(now - 30 * DAY).toISOString());
      q.setSetting(this.db, 'lastClean', today);
    }

    // 行情陈旧：进程活着、但 binance 1h 最新一根超过 4 小时没更新 → 抓取/网络出问题了。
    // 4 小时是"允许一次网络抖动 + 一次补抓"的余量；6 小时只报一次，别刷屏。
    {
      const last = this.db.prepare(`SELECT MAX(ts) t FROM candles WHERE exchange='binance' AND interval='1h'`).get().t;
      const staleH = last ? (now - last) / HOUR : 0;
      if (last && staleH >= 4 && now - Number(q.getSetting(this.db, 'alertStaleAt', '0')) > 6 * HOUR) {
        q.setSetting(this.db, 'alertStaleAt', String(now));
        await this.sendFeishu(`⚠️ BTC 行情停止更新\n最新 1h K 线：${iso(last).slice(0, 16).replace('T', ' ')}（UTC），已 ${fmtH(staleH)} 未更新\n进程活着但抓不到数据，多半是网络/交易所接口问题，可打开 /forecast 第 ⑥ 区看任务日志`, 'alert')
          .catch(() => {});
      }
    }

    // 单日异动快报：当天涨跌超过门槛（默认 5%）推一条，一天最多一条。
    // 为什么值得单独推：这种日子里 12 位考生很容易集体错或集体对，是"预测到底有没有用"最直观的一天。
    // 为什么不每天推：日常波动没有信息量，推多了重要告警会被淹掉。
    {
      const mvKey = `moveAlert:${today}`;
      const thr = Number(q.getSetting(this.db, 'moveAlertPct', '5')) || 5;
      const mv = q.getSetting(this.db, mvKey, '') ? null : this.dayMove(day);
      if (mv && Math.abs(mv.pct) >= thr) {
        const tod = this.db.prepare(`SELECT dir_pred FROM forecasts WHERE horizon='1d' AND target_ts=? AND sim=0 AND rerun=0`).all(day);
        const up = tod.filter((r) => r.dir_pred === 'up').length;
        const down = tod.filter((r) => r.dir_pred === 'down').length;
        const text = [
          `⚡ BTC 今天波动大：${mv.pct > 0 ? '+' : ''}${mv.pct.toFixed(2)}%`,
          `今天开 ${Math.round(mv.open)} → 现在 ${Math.round(mv.close)} 美元（UTC ${iso(mv.ts).slice(11, 16)}）`,
          up || down ? `日线考生押的是：看涨 ${up} / 看跌 ${down}——这种日子最容易一起对、也最容易一起错` : '',
          `详情：http://localhost:${process.env.PORT || 8787}/forecast`,
        ].filter(Boolean).join('\n');
        const r = await this.sendFeishu(text, 'move').catch(() => ({ ok: false }));
        // 只有真的发出去才记账：网络抖动时下一分钟还能重试，不会整天丢一条
        if (r && r.ok) q.setSetting(this.db, mvKey, new Date().toISOString());
      }
    }

    const pushed = q.getSetting(this.db, 'lastPush', '');
    if (now >= day + 20 * 60e3 && pushed !== today) {
      await this.pushDaily().catch((e) => q.logJob(this.db, 'push', '', false, e.message));
    }
  }

  // ---------- 飞书 ----------
  // 发一条纯文本到自建机器人。失败不抛异常：告警本身失败也不能把调度器带走。
  async sendFeishu(text, kind = 'push') {
    const hook = q.getSetting(this.db, 'feishuWebhook', '').trim();
    if (!hook) { q.logJob(this.db, kind, '', false, '未配置 Webhook，消息未发出'); return { ok: false, reason: '未配置 Webhook' }; }
    try {
      const res = await fetch(hook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text } }),
        signal: AbortSignal.timeout(12000),
      });
      const body = await res.text().catch(() => '');
      q.logJob(this.db, kind, '', res.ok, `HTTP ${res.status} ${body.slice(0, 120)}`);
      return { ok: res.ok, status: res.status };
    } catch (e) {
      q.logJob(this.db, kind, '', false, `网络错误：${e.message}`);
      return { ok: false, reason: `网络错误：${e.message}` };
    }
  }

  // ---------- 掉线告警 ----------
  // 进程自己停了是没法报警的，所以只能"下次醒来第一件事先自首"：
  // 开机第一条 tick 先比对上次心跳，缺口 ≥ N 小时就发飞书说明断在哪、漏了几个时段。
  // 行情陈旧（进程活着但抓不到数据）是另一回事，用 4 小时门槛单独告警。
  async checkGapAlert(prevBeatIso) {
    const now = Date.now();
    const gapH = Number(process.env.FC_ALERT_GAP_H || 2);
    const prev = prevBeatIso ? Date.parse(prevBeatIso) : 0;
    if (!prev) { // 第一次跑，没有可比的心跳
      q.logJob(this.db, 'alert', '', true, `首次记录心跳 ${iso(now)}`);
      return;
    }
    // 同一次缺口只报一次：反复重启不能反复轰炸
    if (q.getSetting(this.db, 'alertGapEnd', '') === String(prev)) return;
    const hours = (now - prev) / HOUR;
    if (hours < gapH) return;

    // 这段时间里事后补算的小时段数 = 真正漏掉的预测次数
    const missed = this.db.prepare(`SELECT COUNT(DISTINCT target_ts) n FROM forecasts
      WHERE horizon='1h' AND rerun=1 AND target_ts>? AND target_ts<=?`).get(prev, now).n;
    const text = [
      `⚠️ BTC 预测台掉线 ${fmtH(hours)}`,
      `断线：${iso(prev).slice(0, 16).replace('T', ' ')} → ${iso(now).slice(0, 16).replace('T', ' ')}（UTC）`,
      `影响：漏掉约 ${Math.round(hours)} 个小时预测，其中 ${missed} 个时段已事后补算（不算成绩）`,
      `原因：进程退出或电脑休眠/断网。现已恢复，可打开 /forecast 看覆盖条`,
    ].join('\n');
    q.setSetting(this.db, 'alertGapEnd', String(prev));
    await this.sendFeishu(text, 'alert');
  }

  // ---------- 飞书推送 ----------
  async pushDaily(force = false) {
    const hook = q.getSetting(this.db, 'feishuWebhook', '').trim();
    if (!hook) return { ok: false, reason: '未配置 Webhook' };
    const today = iso(Date.now()).slice(0, 10);
    // 失败别每分钟重打：同一天最多试 6 次，每次间隔 30 分钟（手动按钮不受限）
    if (!force) {
      let st = {};
      try { st = JSON.parse(q.getSetting(this.db, 'pushState', '{}') || '{}'); } catch {}
      if (st.day !== today) st = { day: today, attempts: 0, lastAt: 0 };
      if (st.attempts >= 6) return { ok: false, reason: '今日推送已失败 6 次，明天再试' };
      if (Date.now() - (st.lastAt || 0) < 30 * 60e3) return { ok: false, reason: '失败退避中（30 分钟一次）' };
      q.setSetting(this.db, 'pushState', JSON.stringify({ ...st, attempts: st.attempts + 1, lastAt: Date.now() }));
    }
    const text = this.digestText();
    // 网络错误要自己接住：否则异常会冒到 tick 层，日志里只剩"tick 失败"，看不出是推送挂了
    let res;
    try {
      res = await fetch(hook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text } }),
        signal: AbortSignal.timeout(12000),
      });
    } catch (e) {
      q.logJob(this.db, 'push', '', false, `网络错误：${e.message}`);
      return { ok: false, reason: `网络错误：${e.message}` };
    }
    const body = await res.text().catch(() => '');
    q.logJob(this.db, 'push', '', res.ok, `HTTP ${res.status} ${body.slice(0, 120)}`);
    if (res.ok) {
      q.setSetting(this.db, 'lastPush', today);
      q.setSetting(this.db, 'pushState', JSON.stringify({ day: today, attempts: 0, lastAt: 0 }));
    }
    return { ok: res.ok, status: res.status };
  }

  // 当日涨跌：用 1h K 线拼出来（当天 00:00 的开盘 + 最新一根的收盘）。
  // 之所以不用 1d K 线：当天的日线还没收线，交易所里那根还是半成品。
  dayMove(day) {
    const open = this.db.prepare(`SELECT open FROM candles WHERE exchange='binance' AND interval='1h' AND ts=?`).get(day)?.open;
    const last = this.db.prepare(`SELECT ts, close FROM candles WHERE exchange='binance' AND interval='1h' AND ts>=? AND ts<? ORDER BY ts DESC LIMIT 1`).get(day, day + 86400e3);
    if (!Number.isFinite(open) || !Number.isFinite(last?.close) || open <= 0) return null;
    return { open, close: last.close, ts: last.ts, pct: (last.close / open - 1) * 100 };
  }

  // 每日推送：写给"懒得看页面的人"看，一屏内讲完三件事——
  //   昨天考得怎么样、今天大家怎么押、现在能不能当真。
  // 原则：不出现模型英文名、不出现 p=0.63 这种术语；每个数字都能在页面上找到出处。
  digestText() {
    const now = Date.now();
    const yTs = dayStart(now) - DAY;
    const tTs = dayStart(now);
    const load = (ts) => this.db.prepare(`SELECT f.model, f.pct_pred, f.p_up, f.dir_pred, f.features,
        s.actual_pct, s.actual_close, s.actual_gate, s.actual_bfx, s.hit_dir, s.suspicious,
        s.spread_pct, s.scored_at, s.source_exchange, s.source_close_ts, s.source_meta
      FROM forecasts f LEFT JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon='1d' AND f.target_ts=? AND f.sim=0 AND f.rerun=0 ORDER BY f.id`).all(ts);

    const name = (m) => (vd.NAMES[m] || m);
    const pc = (v, d = 2) => (Number.isFinite(v) ? `${v > 0 ? '+' : ''}${Math.round(v * 10 ** d) / 10 ** d}%` : '—');
    const usd = (v) => (Number.isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '—');
    const dLabel = (ts) => iso(ts).slice(5, 10);                       // 12-23

    const y = load(yTs).filter((r) => !r.suspicious);
    const scored = y.filter((r) => Number.isFinite(r.actual_pct));
    const said = scored.filter((r) => r.hit_dir !== null);
    const right = said.filter((r) => r.hit_dir === 1);
    const actual = scored[0]?.actual_pct;
    const close = scored[0]?.actual_close;

    const tod = load(tTs);
    const dirs = tod.map((r) => r.dir_pred);
    const nUp = dirs.filter((d) => d === 'up').length;
    const nDown = dirs.filter((d) => d === 'down').length;
    const nFlat = dirs.filter((d) => d === 'flat' || d === 'abstain' || !d).length;
    const pcts = tod.map((r) => r.pct_pred).filter((v) => Number.isFinite(v));
    const avg = pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : null;
    const bold = tod.filter((r) => Number.isFinite(r.pct_pred)).sort((a, b) => Math.abs(b.pct_pred) - Math.abs(a.pct_pred))[0];

    const L = [];
    L.push(`【BTC 日线 · ${dLabel(yTs)} 结账】`);
    if (Number.isFinite(actual)) {
      L.push(`昨天 BTC ${actual >= 0 ? '涨' : '跌'} ${Math.abs(actual).toFixed(2)}%，收 ${usd(close)} 美元`);
      L.push(said.length
        ? `今天出场的 ${scored.length} 位里，${said.length} 位给了方向、${right.length} 位说对（${Math.round((right.length / said.length) * 100)}%）`
        : `今天出场的 ${scored.length} 位全都没给方向（判平/弃权），这期没有对错`);
      if (scored.length) {
        const byErr = [...scored].filter((r) => Number.isFinite(r.pct_pred))
          .sort((a, b) => Math.abs(a.pct_pred - actual) - Math.abs(b.pct_pred - actual));
        if (byErr.length) {
          L.push(`· 最准 ${name(byErr[0].model)}：说 ${pc(byErr[0].pct_pred)}，实际 ${pc(actual)}`);
          const w = byErr.at(-1);
          if (w && w.model !== byErr[0].model) L.push(`· 最偏 ${name(w.model)}：说 ${pc(w.pct_pred)}`);
        }
      }
    } else {
      L.push(`昨天（${dLabel(yTs)}）还没结算出来，等行情补回后会自动算`);
    }
    // B4 结算来源声明：推送里也要写清主源、时点和分歧处理，不能只在页面上有
    const rawY = load(yTs);
    const settleRow = rawY.find((r) => Number.isFinite(r.actual_pct));
    if (settleRow) {
      const sm = settlementOf(settleRow, { horizon: '1d', targetTs: yTs });
      L.push(settlementLine(sm, { short: true }));
    } else {
      L.push('结算来源：主源 binance 收盘价；昨日尚未结算（有第二源时最大价差 > 0.5% 标数据可疑、不计成绩）。');
    }
    if (tod.length) {
      L.push(`今天 ${dLabel(tTs)} 开考：看涨 ${nUp} / 看跌 ${nDown} / 不下注 ${nFlat}（看平或弃权）`);
      const upNames = tod.filter((r) => r.dir_pred === 'up').map((r) => name(r.model));
      const downNames = tod.filter((r) => r.dir_pred === 'down').map((r) => name(r.model));
      const noRows = tod.filter((r) => r.dir_pred === 'flat' || r.dir_pred === 'abstain' || !r.dir_pred);
      if (upNames.length) L.push(`· 看涨：${upNames.join('、')}`);
      if (downNames.length) L.push(`· 看跌：${downNames.join('、')}`);
      if (noRows.length) {
        const reasonOf = (r) => {
          let f = {};
          try { f = JSON.parse(r.features || '{}'); } catch {}
          if (r.model === 'naive0') return '置零基线·永远判平';
          if (r.model === 'baseZhi') {
            const pUp = Number.isFinite(r.p_up) ? `${Math.round(r.p_up * 1000) / 10}%` : null;
            return f.cold || pUp === null
              ? `时辰季节冷启动/样本不足（历史同钟点上涨 ${pUp ?? '—'}）`
              : `时辰季节历史同钟点上涨 ${pUp}，偏离 50% 不足 8 个点`;
          }
          if (DIVINE_MODELS.includes(r.model) || f.sancai) {
            const sc = Number.isFinite(f.score) ? `${f.score > 0 ? '+' : ''}${Math.round(f.score * 100) / 100}` : null;
            const ren = f.sancai && f.sancai.renAvailable === false ? '，人和暂缺' : '';
            return sc === null ? `三才未出分${ren}` : `三才合分 ${sc}，未到 ±0.35 表态线${ren}`;
          }
          if (r.model === 'mkt') {
            const md = f.marketDetail || f;
            if (md.status === 'cold') return `市场快照不足（${md.n ?? 0}/12 条）`;
            if (Number.isFinite(md.score)) return `市场信号合分 ${md.score > 0 ? '+' : ''}${md.score}，未过表态线`;
            return '市场信号不足，弃权';
          }
          if (r.dir_pred === 'flat') return `预测幅度 ${pc(r.pct_pred, 2)} 在 ±0.1% 内，判平`;
          return '模型主动弃权';
        };
        L.push(`· 不下注：${noRows.map((r) => `${name(r.model)}=${reasonOf(r)}`).join('；')}`);
      }
      if (avg !== null) L.push(`· 平均预期 ${pc(avg, 1)}${bold ? `；最敢下注 ${name(bold.model)} ${pc(bold.pct_pred, 1)}` : ''}`);
    }
    // 结论：能下就下，不能下就直说差多少，别用"暂无结论"糊过去
    const v = vd.getVerdict(this.db, '1d', yTs);
    if (v && v.state === 'ok') {
      const best = v.evidence?.window?.models?.[0];
      L.push(best
        ? `结论：样本够了——最强 ${best.name}，命中 ${best.hitRate}%（${best.dirN} 条），扣成本 ${pc(best.netPerBet, 2)}/笔`
        : `结论：${v.title}`);
    } else {
      // 注意数"时段"（一天算一次），不是数 12 条预测
      const slots = this.db.prepare(`SELECT COUNT(DISTINCT f.target_ts) n FROM forecasts f
        JOIN scores s ON s.forecast_id = f.id
        WHERE f.horizon='1d' AND f.sim=0 AND f.rerun=0 AND s.hit_dir IS NOT NULL`).get().n;
      L.push(`结论：日线才攒到 ${slots} 个已结算的"天"，门槛是 ${vd.thresholdsFor('1d').n} 个（一天算一个）且跨 ${vd.thresholdsFor('1d').spanDays} 天以上才下判断，现在只能算练手`);
    }
    // 数据完整度：一句话回答"昨晚到底有没有在跑"，不用去翻页面
    // 只数"已经收线"的小时：当前这一小时还没走完，缺它不算缺口
    const hourEnd = Math.floor(now / HOUR) * HOUR;
    const bars = this.db.prepare(`SELECT COUNT(DISTINCT ts) n FROM candles WHERE interval='1h' AND ts>=? AND ts<?`).get(hourEnd - 24 * HOUR, hourEnd).n;
    L.push(bars >= 24 ? `数据：过去 24 小时抓到 ${bars}/24 根小时线，完整` : `数据：过去 24 小时只抓到 ${bars}/24 根小时线，有缺口（电脑睡眠/断网过），缺口的账已自动补算`);
    L.push(`详情：http://localhost:${process.env.PORT || 8787}/forecast`);
    return L.join('\n');
  }

  // 结论达标才推：一年也未必触发几次，触发时值得单独说一声
  async pushVerdictOnce(v) {
    const key = `vpush:${v.horizon}:${iso(v.targetTs).slice(0, 10)}`;
    if (q.getSetting(this.db, key, '')) return { ok: false, reason: '今天已经推过' };
    const w = v.evidence?.window;
    const best = w?.models?.[0];
    const unit = v.horizon === '1h' ? '小时' : '日';
    const text = [
      `🎯 BTC ${unit}线考试：样本够了，可以下结论了`,
      best ? `最强：${best.name}　命中 ${best.hitRate}%（${best.dirN} 条，95%CI 下界 ${best.ciLow}%）` : v.title,
      best && Number.isFinite(best.netPerBet) ? `扣 0.1% 成本后：每笔 ${best.netPerBet}%${best.netPerBet > 0 ? '（赚）' : '（仍亏，别当策略）'}` : '',
      `详情：http://localhost:${process.env.PORT || 8787}/forecast`,
    ].filter(Boolean).join('\n');
    const r = await this.sendFeishu(text, 'verdict');
    if (r.ok) q.setSetting(this.db, key, new Date().toISOString());
    return r;
  }

  // ---------- 运行脉动 ----------
  // 回答"系统还在跑吗、跑得对不对"：按目标时段把三场考试分开列出来，
  // 再看最近的任务日志。和成绩无关，纯粹是体检。
  pulse(horizon = '1h', limit = 14) {
    const since = Date.now() - (horizon === '1h' ? 7 * DAY : 60 * DAY);
    const groups = this.db.prepare(`SELECT f.target_ts, f.rerun, f.sim, f.code_ver,
        COUNT(*) n, MIN(f.made_at) first_at, MAX(f.made_at) last_at,
        SUM(CASE WHEN s.forecast_id IS NULL THEN 0 ELSE 1 END) scored,
        MAX(s.actual_pct) actual
      FROM forecasts f LEFT JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=?
      GROUP BY f.target_ts, f.rerun, f.sim, f.code_ver
      ORDER BY f.target_ts DESC LIMIT ?`).all(horizon, since, limit * 3);

    const targets = groups.map((g) => {
      const earlyMin = Math.round((g.target_ts - Date.parse(g.first_at)) / 60e3);
      return {
        ts: g.target_ts, n: g.n, scored: g.scored, actual: g.actual,
        rerun: !!g.rerun, sim: !!g.sim, codeVer: g.code_ver,
        firstAt: g.first_at, lastAt: g.last_at,
        earlyMin,                                  // >0 = 窗口开始前就落库（赛前）
        onTime: earlyMin > 0,
      };
    }).slice(0, limit);

    const bucket = (k) => {
      const xs = this.db.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT target_ts) t FROM forecasts
        WHERE horizon=? AND target_ts>=? AND ${k}`).get(horizon, since);
      return { rows: xs.n, targets: xs.t };
    };

    const jobs = this.db.prepare(`SELECT id, name, horizon, started_at, ok, note FROM jobs
      ORDER BY id DESC LIMIT 60`).all();

    // 滚动回测结果（脚本写出的 JSON，页面只读不算）
    const wf = {};
    for (const h of ['1h', '1d']) {
      try {
        const f = path.join(path.dirname(this.dbFile), `walkforward-${h}.json`);
        if (fs.existsSync(f)) wf[h] = JSON.parse(fs.readFileSync(f, 'utf8'));
      } catch { /* 没跑过就没有，不算错 */ }
    }
    // 逐时段覆盖：近 24 个 1h 时段（或 14 天日线）各自有没有落过预测。
    // 停机空档在这里会直接表现为"空白格"，一眼就能看出后台断没断。
    const period = horizon === '1h' ? HOUR : DAY;
    const slots = [];
    const have = new Map();
    for (const r of this.db.prepare(`SELECT target_ts, SUM(rerun=0 AND sim=0) live, SUM(rerun=1 AND sim=0) rerun, SUM(sim=1) sim
        FROM forecasts WHERE horizon=? AND target_ts>=? GROUP BY target_ts`).all(horizon, Date.now() - (horizon === '1h' ? 24 : 14) * period)) {
      have.set(r.target_ts, r);
    }
    const lastSlot = Math.floor(Date.now() / period) * period;
    for (let t = lastSlot; t > lastSlot - (horizon === '1h' ? 24 : 14) * period; t -= period) {
      const r = have.get(t);
      slots.push({ ts: t, live: r ? r.live : 0, rerun: r ? r.rerun : 0, sim: r ? r.sim : 0 });
    }
    return {
      horizon, codeVer: CODE_VER,
      counts: {
        live: bucket('sim=0 AND rerun=0'),
        rerun: bucket('sim=0 AND rerun=1'),
        sim: bucket('sim=1'),
      },
      targets, jobs, slots: slots.reverse(), walkforward: wf,
    };
  }

  // ---------- 两两对决（配对检验） ----------
  // 只回答一个问题：同一批时段里，A 是不是真的比 B 强？
  // 只比"两条都表过态"的时段（都弃权的场次没有信息），所以每条对比的分母各不相同，要一起看。
  pairwise(horizon = '1h', window = 90, { scope = 'live', ver = 'all', group = 'core' } = {}) {
    const since = Date.now() - window * DAY;
    const want = ver === 'current' ? CODE_VER : ver;
    const rows = this.db.prepare(`SELECT f.target_ts ts, f.model, s.hit_dir hit, f.rerun, f.sim, f.code_ver
      FROM forecasts f JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=? AND s.hit_dir IS NOT NULL AND s.suspicious=0
      ORDER BY f.id`).all(horizon, since)
      .filter((r) => (scope === 'all' ? true : scope === 'rerun' ? !r.sim : (!r.rerun && !r.sim))
        && (want === 'all' || !want || r.code_ver === want));

    // 同一条方法在同一时段可能既有赛前又有补算行（scope=rerun 时），只留 id 最小的那条，
    // 否则结果取决于 SQLite 的返回顺序，同一个问题两次跑可能不一样。
    const by = new Map();                       // model -> Map(ts -> 对/错)
    for (const r of rows) {
      if (!by.has(r.model)) by.set(r.model, new Map());
      if (!by.get(r.model).has(r.ts)) by.get(r.model).set(r.ts, r.hit === 1);
    }
    const promotedCore = group === 'core'
      ? [...this.promotionMap(horizon, window).values()].filter((p) => p.promoted).map((p) => p.model)
      : [];
    const pool = group === 'core' ? [...vd.CORE, ...promotedCore] : group === 'divine' ? ['liuyao', 'bazi', 'ziwei', 'cezi'] : MODELS;
    const ids = pool.filter((m) => by.has(m) && by.get(m).size >= vd.MIN_DIR_N);
    const pairs = [];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const A = ids[i]; const B = ids[j];
        let both = 0; let aRight = 0; let bRight = 0; let onlyA = 0; let onlyB = 0;
        for (const [ts, okA] of by.get(A)) {
          if (!by.get(B).has(ts)) continue;
          const okB = by.get(B).get(ts);
          both++;
          if (okA) aRight++;
          if (okB) bRight++;
          if (okA && !okB) onlyA++;
          if (!okA && okB) onlyB++;
        }
        if (!both) continue;                    // 一次都没同时表态，这条对比没有信息
        const t = mcnemar(onlyA, onlyB);
        pairs.push({
          a: A, b: B, both,
          aRate: both ? round((aRight / both) * 100, 1) : null,
          bRate: both ? round((bRight / both) * 100, 1) : null,
          onlyA, onlyB, same: onlyA + onlyB === 0,   // 完全一致：同一批时段同对同错，无法区分谁更强
          p: t.p === null ? null : round(t.p, 3), q: null,
        });
      }
    }
    // 对比次数多了同样会"总有一对碰巧显著"，所以再做一次 BH 校正
    const qm = bhQ(pairs.filter((x) => x.p !== null).map((x) => ({ model: `${x.a}~${x.b}`, p: x.p })));
    for (const x of pairs) {
      const q = qm.get(`${x.a}~${x.b}`);
      x.q = q === undefined ? null : round(q, 3);
      x.significant = x.q !== null && x.q < 0.05;
    }
    const slots = new Set(ids.flatMap((m) => [...by.get(m).keys()])).size;   // 只数参与比较的方法，别拿全库的时段充数
    return { horizon, window, scope, group, codeVer: CODE_VER, slots,
      models: ids.map((m) => ({ model: m, name: vd.NAMES[m] || m, n: by.get(m).size })),
      pairs: pairs.sort((x, y) => (x.p ?? 1) - (y.p ?? 1)) };
  }

  // 术数晋级判定（A 方案）：始终用 live 赛前数据（与 scope/ver 展示筛选无关）算样本、跨度、CI、q，
  // 再交给 vd.promotionOf 判断是否达到核心组门槛；返回 Map(model -> { promoted, missing, ... }).
  promotionMap(horizon = '1d', window = 90) {
    const since = Date.now() - window * DAY;
    const rows = this.db.prepare(`SELECT f.model, f.target_ts, f.rerun, f.sim, s.dir_actual, s.hit_dir, s.suspicious
      FROM forecasts f JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=?`).all(horizon, since)
      .filter((r) => !r.rerun && !r.sim && !r.suspicious && r.dir_actual);
    const modelList = [...MODELS, ...BENCH_MODELS.filter((m) => rows.some((r) => r.model === m))];
    const metrics = new Map();
    for (const model of modelList) {
      const xs = rows.filter((r) => r.model === model);
      const dirs = xs.filter((r) => r.hit_dir !== null);
      const dirN = dirs.length;
      const hit = dirs.filter((r) => r.hit_dir === 1).length;
      const ci = dirN ? wilson(hit, dirN) : null;
      const ts = dirs.map((r) => r.target_ts);
      metrics.set(model, {
        model, dirN, hit,
        ciLow: ci ? round(ci[0] * 100, 1) : null,
        spanDays: dirN ? round((Math.max(...ts) - Math.min(...ts)) / DAY, 1) : 0,
      });
    }
    const tested = modelList.filter((m) => metrics.get(m).dirN >= 30)
      .map((m) => ({ model: m, p: pAboveHalf(metrics.get(m).hit, metrics.get(m).dirN) }));
    const qmap = bhQ(tested);
    for (const t of tested) {
      const m = metrics.get(t.model);
      m.qValue = qmap.has(t.model) ? round(qmap.get(t.model), 4) : null;
    }
    const out = new Map();
    for (const model of DIVINE_MODELS) {
      const m = metrics.get(model) || { model, dirN: 0, hit: 0, ciLow: null, spanDays: 0, qValue: null };
      out.set(model, {
        ...vd.promotionOf(model, m, horizon),
        dirN: m.dirN, spanDays: m.spanDays, ciLow: m.ciLow, qValue: m.qValue ?? null,
      });
    }
    return out;
  }

  // ---------- 统计 ----------
  // scope 决定"算不算数"：
  //   live  = 只算赛前真实预测（rerun=0 且 sim=0）—— 唯一能当成绩单的口径
  //   rerun = 赛前 + 事后补算（不含模拟），能看清全部历史但含补考
  //   all   = 再加上 sim 模拟行（回测/补图用，绝不能当成绩）
  // ver：只算某一版代码算的预测（''/all = 不分版本；'current' = 当前进程版本）
  stats(horizon = '1d', window = 30, { scope = 'live', excludeSuspicious = true, ver = 'all' } = {}) {
    const since = Date.now() - window * DAY;
    const want = ver === 'current' ? CODE_VER : ver;
    const keep = (r) => (scope === 'all' ? true : scope === 'rerun' ? !r.sim : (!r.rerun && !r.sim))
      && (want === 'all' || !want || r.code_ver === want);
    const rows = this.db.prepare(`SELECT f.model, f.target_ts, f.pct_pred, f.p_up, f.lo, f.hi, f.dir_pred, f.rerun, f.sim, f.code_ver,
      s.actual_pct, s.actual_close, s.actual_open,
      s.actual_open AS entry_open, s.actual_close AS exit_close,
      s.dir_actual, s.hit_dir, s.abs_err, s.brier, s.in_interval, s.suspicious
      FROM forecasts f JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=?`).all(horizon, since)
      .filter((r) => keep(r) && (!excludeSuspicious || !r.suspicious));
    const simCount = rows.filter((r) => r.sim).length;

    // 市场线（mkt）只有在库里真有它的账时才出场：它的缺席是"这期没取到快照"，
    // 不是"考了 0 分"，不该在排行表里占一行 0。
    const modelList = [...MODELS, ...BENCH_MODELS.filter((m) => rows.some((r) => r.model === m))];
    const list = modelList.map((model) => {
      const xs = rows.filter((r) => r.model === model);
      const n = xs.length;
      const dirN = xs.filter((r) => r.hit_dir !== null).length;   // 给出方向的次数（分母）
      const hit = xs.filter((r) => r.hit_dir === 1).length;
      const rate = dirN ? hit / dirN : null;
      const ci = rate === null ? null : wilson(hit, dirN);
      // 自相关校正区间：小时线相邻时段不独立，Wilson 会偏窄。
      // 按时间顺序排好命中序列，做移动块自助，得到"考虑连涨连跌"后的真实区间。
      const seq = xs.filter((r) => r.hit_dir !== null).sort((a, b) => a.target_ts - b.target_ts)
        .map((r) => (r.hit_dir === 1 ? 1 : 0));
      const bci = bootCI(seq);
      // 扣成本口径：给方向就下注 1 单位（本金），吃满实际涨跌，再扣一次往返成本。
      // 命中率高但幅度小的时候，"赚的次数×小赚 − 亏的次数×大亏 − 每笔成本" 很容易是负的。
      // 对数损失：比 Brier 更狠的概率评分，错得离谱（说 65% 结果跌）罚得重
      // 概率评分只在"真表态、真有方向"的行上算。
      // 否则弃权 90% 的方法（所有行 p_up≈0.5）会把 Brier 稀释到 0.25 附近，看着不比别人差。
      // 例外：置零基线（naive0）的 p_up 恒为 0.5，那是它"永远说 50%"的正式声明，不是弃权占位，
      // 所以它的概率分数按全部有效结局算，才能当 ln2 / 0.25 这把尺子。
      const probRows = xs.filter((r) => Number.isFinite(r.p_up) && r.dir_actual !== 'flat'
        && (r.hit_dir !== null || model === 'naive0'));
      const lls = probRows
        .map((r) => {
          const y = r.dir_actual === 'up' ? 1 : r.dir_actual === 'down' ? 0 : 0.5;
          const p = Math.min(0.99, Math.max(0.01, r.p_up));
          return -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
        });
      // ① 全量口径的 Brier：所有非平盘时段都算，弃权按 p=0.5 记。
      // 现在页面用的 brier 只在"真表态"的行上算，各模型分母不同 → 0.26 与 0.27 不可比，
      // 换个口径 Top3 就会翻（2026-12-30 实测：baseZhi 表态口径第一，全量口径掉出前三）。
      const nonFlat = xs.filter((r) => Number.isFinite(r.p_up) && r.dir_actual !== 'flat');
      const brierFull = nonFlat.length
        ? round(nonFlat.reduce((a, r) => a + (r.p_up - (r.dir_actual === 'up' ? 1 : r.dir_actual === 'down' ? 0 : 0.5)) ** 2, 0) / nonFlat.length, 4)
        : null;
      // ⑤ 对照"永远押涨"：在它自己表过态的时段上配对，数"模型对基线错"(b) 与"基线对模型错"(c)。
      // 为什么必须有这一条：只问"命中率是否 >50%"的话，牛市里 55% 的全押涨基线会让所有模型显得有意义。
      // 2026-12-30 实测 1h：10 个模型命中 32.6%~51.6%，全低于 alwaysUp 的 55.4%，bazi/ens 显著更差。
      const basePairs = xs.filter((r) => r.hit_dir !== null && r.dir_actual !== 'flat');
      const upOnlyModel = basePairs.filter((r) => r.hit_dir === 1 && r.dir_actual !== 'up').length;
      const upOnlyBase = basePairs.filter((r) => r.hit_dir === 0 && r.dir_actual === 'up').length;
      const mcUp = basePairs.length ? mcnemar(upOnlyModel, upOnlyBase) : null;
      const bets = xs.filter((r) => r.hit_dir !== null && Number.isFinite(r.actual_pct) && (r.dir_pred === 'up' || r.dir_pred === 'down'));
      // 逐笔"毛收益"：D2 起新结算行按目标 K 线「开盘进 → 收盘出」算（真实可成交口径），
      // 旧行没有 actual_open 时回退 close-to-close（actual_pct）——不从可变的 candles 表补算，
      // 避免历史统计随 K 线表清理/重写而变；并统计有多少笔用了新口径。
      const rawBets = bets.map((r) => {
        const ex = execRawOf(r.dir_pred, r.entry_open, r.exit_close);
        return {
          ts: r.target_ts,
          raw: ex === null ? (r.dir_pred === 'up' ? 1 : -1) * r.actual_pct : ex,
          exec: ex !== null,
        };
      });
      const execN = rawBets.filter((b) => b.exec).length;
      // 打平成本所需命中率：只用"真的下注"的时段，算平均|实际涨跌|再套 (a+c)/(2a)。
      // 这个数跟模型好坏无关，只由周期波动和手续费决定——它是"这个周期值不值得做"的门槛。
      const absMeanPct = bets.length ? round(bets.reduce((a, r) => a + Math.abs(r.actual_pct), 0) / bets.length, 3) : null;
      const needWinPct = absMeanPct === null ? null : round(needWinRate(absMeanPct, COST_OPT_PCT + SLIPPAGE_PCT), 1);
      const rets = rawBets.map((b) => b.raw - COST_PCT - SLIPPAGE_PCT);
      const netSum = rets.length ? round(rets.reduce((a, b) => a + b, 0), 2) : null;
      const netWin = rets.filter((v) => v > 0).length;
      // 纸面账本（B3）：最大回撤 / 连亏 / 盈亏比 + 成本敏感性（0.1% 乐观、0.2% 真实 taker、0.3% 保守）
      // D2：每档再扣 SLIPPAGE_PCT 滑点
      const ledger = ledgerOf(rawBets.map((b) => ({ ts: b.ts, net: b.raw - COST_OPT_PCT - SLIPPAGE_PCT })));
      const sweep = costSweep(rawBets, [COST_OPT_PCT, COST_EXEC_PCT, 0.3], { slip: SLIPPAGE_PCT });
      const dirTs = xs.filter((r) => r.hit_dir !== null).map((r) => r.target_ts);
      const spanDays = dirTs.length ? round((Math.max(...dirTs) - Math.min(...dirTs)) / DAY, 1) : 0;
      return {
        model, n, dirN, hit, spanDays,
        promoted: false, promotion: null,
        abstain: n - dirN,                                        // 弃权（含平盘）
        abstainRate: n ? round(((n - dirN) / n) * 100, 1) : null,
        hitRate: rate === null ? null : round(rate * 100, 1),
        // 反指命中率：把方向反过来用能中多少。只用来发现"方向映射写反了"这种情况，
        // 样本少时这个数同样没意义，所以页面只在 dirN≥10 且命中率低时才提示。
        invHitRate: rate === null ? null : round(((dirN - hit) / dirN) * 100, 1),
        ciLow: ci ? round(ci[0] * 100, 1) : null,
        ciHigh: ci ? round(ci[1] * 100, 1) : null,
        ciLowBoot: bci ? round(bci[0] * 100, 1) : null,
        ciHighBoot: bci ? round(bci[1] * 100, 1) : null,
        // 幅度类指标只按"真的给了幅度"的行算，否则术数弃权到 null 会把 MAE 稀释成假的漂亮
        mae: avgOf(xs, 'abs_err', 2),
        bias: (() => {
          // 幅度偏差：平均(预测 − 实际)。正=系统性高估，负=系统性低估；MAE 看不出方向，这一列才看得出
          const v = xs.filter((r) => Number.isFinite(r.pct_pred) && Number.isFinite(r.actual_pct));
          return v.length ? round(v.reduce((a, r) => a + (r.pct_pred - r.actual_pct), 0) / v.length, 3) : null;
        })(),
        probN: probRows.length,
        brier: avgOf(probRows, 'brier', 4),
        brierFull,                                                   // 全量口径（弃权按 0.5）—— 页面默认展示这个
        probCoveragePct: nonFlat.length ? round((probRows.length / nonFlat.length) * 100, 1) : null,
        // vs 永远押涨：差几个点 + 配对 p。正值且 q<0.05 才算"真的赢过闭眼押涨"
        vsUpPt: basePairs.length ? round(((upOnlyModel - upOnlyBase) / basePairs.length) * 100, 1) : null,
        vsUpP: mcUp && Number.isFinite(mcUp.p) ? round(mcUp.p, 4) : null,
        vsUpB: upOnlyModel,
        vsUpC: upOnlyBase,
        logLoss: lls.length ? round(lls.reduce((a, b) => a + b, 0) / lls.length, 4) : null,
        coverage: pctOf(xs, 'in_interval'),
        hitRateStrict: n ? round((hit / n) * 100, 1) : null,   // 严口径：弃权也当错
        sample: dirN < 30 ? '样本不足' : dirN < 100 ? '偏少' : '正常',
        // 交易视角：bets=下注次数，netPerBet=每笔期望收益(%本金)，netSum=累计收益(单利、每笔都押 1 单位)
        // netWinRate=扣成本后真正赚钱的笔数占比 —— 这才是"能不能赚钱"
        bets: bets.length,
        // 成交口径透明度：多少笔下注用了「开盘进/收盘出」，多少笔回退旧 close-to-close
        execN,
        execFallbackN: bets.length - execN,
        execBasis: bets.length ? (execN === bets.length ? 'open' : execN === 0 ? 'close-fallback' : 'mix') : null,
        slippagePct: SLIPPAGE_PCT,
        netPerBet: rets.length ? round(rets.reduce((a, b) => a + b, 0) / rets.length, 3) : null,
        netSum,
        netWinRate: rets.length ? round((netWin / rets.length) * 100, 1) : null,
        // 幅度门槛（周期属性，和模型无关）：平均|实际|、打平成本所需命中率
        absMeanPct,
        needWinPct,
        // 可判占比 = 100 − 弃权率，给页面直接显示"这条方法只对 xx% 的时段表过态"
        judgeablePct: n ? round((dirN / n) * 100, 1) : null,
        // 净值曲线的"疼法"：赚得再多，中途回撤 15% 就不是普通人扛得住的
        maxDD: ledger.maxDD,
        maxDDAt: ledger.maxDDAt,
        streakLoss: ledger.streakLoss,
        avgWin: ledger.avgWin,
        avgLoss: ledger.avgLoss,
        pf: ledger.pf,
        // 成本敏感性：0.2% 是现货 taker 的真实量级，0.3% 留给滑点
        costSweep: sweep.map((c) => ({ cost: c.cost, sum: c.sum, maxDD: c.maxDD, perBet: c.bets ? round(c.sum / c.bets, 3) : null })),
        netSum02: (sweep.find((c) => c.cost === COST_EXEC_PCT) || {}).sum ?? null,
        baseline: false,
        tier: vd.tierOf(model),
        // 同批基线：在这条方法自己表过态的时段里，"永远押涨/押跌"能中多少。
        // 拿全时段的基线去和"只挑 48 个时段表态的模型"比是不公平的（分母不同）。
        baseUp: (() => {
          const dirs = xs.filter((r) => r.hit_dir !== null);
          return dirs.length ? round((dirs.filter((r) => r.dir_actual === 'up').length / dirs.length) * 100, 1) : null;
        })(),
        baseDown: (() => {
          const dirs = xs.filter((r) => r.hit_dir !== null);
          return dirs.length ? round((dirs.filter((r) => r.dir_actual === 'down').length / dirs.length) * 100, 1) : null;
        })(),
        edge: (() => {
          const dirs = xs.filter((r) => r.hit_dir !== null);
          if (!dirs.length || rate === null) return null;
          const up = dirs.filter((r) => r.dir_actual === 'up').length / dirs.length;
          return round((rate - Math.max(up, 1 - up)) * 100, 1);   // 比"同批里随便押一边"高几个点
        })(),
      };
    });

    // 显著性 + 多重比较校正：先算每条方法的 p 值；再在所有"样本够用"的方法里做 BH 校正得 q 值。
    // 只看 p 容易被"12 条里总有一条过线"骗到，q 值才是"经过这么多条一起考之后，还站得住"的那条线。
    const tested = list.filter((m) => m.dirN >= 30 && m.hitRate !== null);
    const pmap = new Map(tested.map((m) => [m.model, pAboveHalf(m.hit, m.dirN)]));
    const qmap = bhQ([...pmap].map(([model, p]) => ({ model, p })));
    for (const m of list) {
      m.pValue = pmap.has(m.model) ? round(pmap.get(m.model), 4) : null;
      m.qValue = qmap.has(m.model) ? round(qmap.get(m.model), 4) : null;
      m.significant = m.qValue !== null && m.qValue < 0.05;
    }
    // 第二组校正：相对"永远押涨"的配对检验。两组分开校正，因为问的是两个不同的问题
    // （"比瞎猜好吗" vs "比闭眼押涨好吗"），混在一起会把真信号摊薄。
    const upPairs = list.filter((m) => !m.baseline && m.dirN >= 30 && m.vsUpP !== null)
      .map((m) => ({ model: m.model, p: m.vsUpP }));
    const qUpMap = bhQ(upPairs);
    for (const m of list) {
      m.qVsUp = qUpMap.has(m.model) ? round(qUpMap.get(m.model), 4) : null;
      m.beatsUp = m.vsUpPt !== null && m.vsUpPt > 0 && m.qVsUp !== null && m.qVsUp < 0.05;
      m.losesToUp = m.vsUpPt !== null && m.vsUpPt < 0 && m.qVsUp !== null && m.qVsUp < 0.05;
    }

    // 两条"零信息"基线：算出同一批时段里，永远押涨 / 永远押跌 各能中多少
    // 基线必须和上面同一口径（同一 scope），否则会出现"基线 163 个时段、模型只有 41 个"的错位
    const base = this.db.prepare(`SELECT f.target_ts, s.dir_actual, s.actual_pct, s.actual_close, s.actual_open,
        s.actual_open AS entry_open, s.actual_close AS exit_close,
        f.rerun, f.sim, f.code_ver
      FROM forecasts f JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=? AND f.model='coin' GROUP BY f.target_ts`).all(horizon, since)
      .filter((r) => keep(r) && r.dir_actual && r.dir_actual !== 'flat');
    const bn = base.length;
    // 持续性基线（D2）：上一根 K 线涨→押涨、跌→押跌；只统计库里有上一根行情的时段
    const stepMs = horizon === '1h' ? HOUR : DAY;
    const candleMap = new Map(this.db.prepare(`SELECT ts, open, close FROM candles
      WHERE exchange='binance' AND symbol='BTCUSDT' AND interval=? AND ts>=?`).all(horizon, since - stepMs)
      .map((c) => [Number(c.ts), c]));
    const persistSlots = base.map((r) => {
      const prev = candleMap.get(Number(r.target_ts) - stepMs);
      const dir = prev ? persistDir([prev]) : null;
      return dir ? { ...r, pick: dir } : null;
    }).filter(Boolean);
    const pushBase = (model, slots, pickOf) => {
      const n = slots.length;
      const hit = slots.filter((r) => r.dir_actual === pickOf(r)).length;
      const ci = n ? wilson(hit, n) : null;
      const rb = slots.filter((r) => Number.isFinite(r.actual_pct)).map((r) => {
        const dir = pickOf(r);
        const ex = execRawOf(dir, r.entry_open, r.exit_close);
        return {
          ts: r.target_ts,
          raw: ex === null ? (dir === 'up' ? 1 : -1) * r.actual_pct : ex,
          exec: ex !== null,
        };
      });
      const execN = rb.filter((b) => b.exec).length;
      const led = ledgerOf(rb.map((b) => ({ ts: b.ts, net: b.raw - COST_OPT_PCT - SLIPPAGE_PCT })));
      const swp = costSweep(rb, [COST_OPT_PCT, COST_EXEC_PCT, 0.3], { slip: SLIPPAGE_PCT });
      const netOf = (cost) => rb.reduce((a, b) => a + b.raw - cost - SLIPPAGE_PCT, 0);
      const baseAbsMean = slots.length ? round(slots.reduce((a, r) => a + Math.abs(r.actual_pct), 0) / slots.length, 3) : null;
      list.push({
        model, n, dirN: n, hit, abstain: 0, abstainRate: 0,
        absMeanPct: baseAbsMean,
        needWinPct: baseAbsMean === null ? null : round(needWinRate(baseAbsMean, COST_OPT_PCT + SLIPPAGE_PCT), 1),
        judgeablePct: n ? 100 : null,
        hitRate: n ? round((hit / n) * 100, 1) : null,
        ciLow: ci ? round(ci[0] * 100, 1) : null,
        ciHigh: ci ? round(ci[1] * 100, 1) : null,
        ciLowBoot: null, ciHighBoot: null,
        mae: null, brier: null, logLoss: null, coverage: null, hitRateStrict: n ? round((hit / n) * 100, 1) : null,
        sample: n < 30 ? '样本不足' : n < 100 ? '偏少' : '正常',
        bets: n,
        // 基线也是"每期都押一边"的真下注，账本照样算——它是对照尺，但也该知道扛不扛得住
        ...(() => {
          return {
            maxDD: led.maxDD, maxDDAt: led.maxDDAt, streakLoss: led.streakLoss,
            avgWin: led.avgWin, avgLoss: led.avgLoss, pf: led.pf,
            netWinRate: rb.length ? round((rb.filter((b) => b.raw - COST_OPT_PCT - SLIPPAGE_PCT > 0).length / rb.length) * 100, 1) : null,
            execN, execFallbackN: rb.length - execN,
            execBasis: rb.length ? (execN === rb.length ? 'open' : execN === 0 ? 'close-fallback' : 'mix') : null,
            slippagePct: SLIPPAGE_PCT,
            netPerBet: rb.length ? round(netOf(COST_OPT_PCT) / rb.length, 3) : null,
            netSum: rb.length ? round(netOf(COST_OPT_PCT), 2) : null,
            costSweep: swp.map((c) => ({ cost: c.cost, sum: c.sum, maxDD: c.maxDD, perBet: c.bets ? round(c.sum / c.bets, 3) : null })),
            netSum02: (swp.find((c) => c.cost === COST_EXEC_PCT) || {}).sum ?? null,
          };
        })(),
        baseline: true, tier: 'baseline',
        // 基线行本身没有"同批基线"的概念（它就是基线），字段留 null 保持形状一致
        baseUp: null, baseDown: null, edge: null, bias: null, probN: null,
        brierFull: null, probCoveragePct: null, vsUpPt: null, vsUpP: null, vsUpB: null, vsUpC: null,
      });
    };
    pushBase('alwaysUp', base, () => 'up');
    pushBase('alwaysDown', base, () => 'down');
    pushBase('persist', persistSlots, (r) => r.pick);
    // 术数晋级（A 方案）：达到预注册门槛的术数动态升为核心组，参与最强结论评选；
    // 判定只看 live 数据（与当前展示 scope/ver 无关），未达标的继续留在 divine 实验组。
    const promos = this.promotionMap(horizon, window);
    for (const m of list) {
      const p = promos.get(m.model);
      if (!p) continue;
      m.promotion = p;
      m.promoted = p.promoted;
      if (p.promoted) m.tier = 'core';
    }
    // 版本分布：成绩好坏必须先分清"模型变强"还是"换了口径"，否则会把版本差异读成效果
    // 版本分布必须和历史成绩单同一口径：原来这里不带 scope 过滤，
    // 于是"只看赛前"的成绩单里会冒出几千条回填行的版本，读者会误以为口径混了 9 版。
    const vrows = this.db.prepare(`SELECT f.code_ver, f.rerun, f.sim, f.target_ts, s.suspicious
      FROM forecasts f JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=?`).all(horizon, since)
      .filter((r) => keep(r) && (!excludeSuspicious || !r.suspicious));
    const vmap = new Map();
    for (const r of vrows) {
      const k = r.code_ver || 'legacy';
      const cur = vmap.get(k) || { ver: k, n: 0, ts: new Set() };
      cur.n++; cur.ts.add(r.target_ts); vmap.set(k, cur);
    }
    const vers = [...vmap.values()].map((v) => ({ ver: v.ver, n: v.n, targets: v.ts.size }))
      .sort((a, b) => b.n - a.n);
    // ④ 校准表：把"报出来的分数"和"实际上涨率"摆在一起。
    // 为什么必须有：规则模型的 p 是拍的系数（0.5 + r/(4·ATR)）再硬夹到 [0.35,0.65]，
    // mom5 有 49.3% 的样本顶在边界；2026-12-30 实测 logit 报 0.622 时实际只涨 44.4%（n=18）。
    // 它更像"信心分"，不是概率。摊开给人看，比在页面上直接写"上涨概率 65%"诚实。
    const calibRows = rows.filter((r) => Number.isFinite(r.p_up) && r.dir_actual !== 'flat' && !r.baseline);
    const calib = [];
    for (const [lo, hi] of [[0.35, 0.40], [0.40, 0.45], [0.45, 0.50], [0.50, 0.55], [0.55, 0.60], [0.60, 0.651]]) {
      const xs = calibRows.filter((r) => r.p_up >= lo - 1e-9 && r.p_up < hi - 1e-9);
      if (!xs.length) continue;
      calib.push({
        range: `${lo.toFixed(2)}–${hi > 0.65 ? '0.65' : hi.toFixed(2)}`,
        n: xs.length,
        avgP: round(xs.reduce((a, r) => a + r.p_up, 0) / xs.length, 3),
        upRatePct: round((xs.filter((r) => r.dir_actual === 'up').length / xs.length) * 100, 1),
      });
    }
    const calibNote = '所有方法合并，只数非平盘时段：左边是报出来的分数，右边是实际涨的占比。'
      + (horizon === '1h' ? '桶内几十条，能看趋势，别当精确值。' : '日线桶内只是个位数，只能当占位。');

    // 真实数据跨度：窗口写 90 天，但库里可能只有 20 天行情——不说明就会把"样本少"看成"样本够"
    const cc = this.db.prepare(`SELECT MIN(ts) a, MAX(ts) b FROM candles WHERE exchange='binance' AND interval=? AND ts>=?`).get(horizon, since);
    const dataSpanDays = cc && cc.a ? round((cc.b - cc.a) / DAY, 1) : 0;
    return { horizon, window, scope, ver: want, codeVer: CODE_VER, vers, dataSpanDays, calib, calibNote,
      total: rows.length, simCount, all: rows.length, targets: bn, models: list };
  }

  // ---------- 术数三才面板（D4：预注册 sancai-v1 的实验记录 + 对照） ----------
  // 只读库、不改历史；audit 只数赛前 live 且带 sancai features 的行（旧版纯时间术数不算 v1 样本）。
  divineBoard(horizon = '1h', window = 90, { targetTs = null } = {}) {
    const since = Date.now() - window * DAY;
    const parseF = (raw) => { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } };
    const hasSancai = (f) => !!(f && f.sancai && typeof f.sancai === 'object');
    const divineSet = new Set(DIVINE_MODELS);
    const inList = DIVINE_MODELS.map(() => '?').join(',');
    const baseSql = `SELECT f.id, f.model, f.target_ts, f.p_up, f.dir_pred, f.pct_pred, f.rerun, f.sim, f.code_ver, f.features,
        s.actual_pct, s.dir_actual, s.hit_dir, s.suspicious, s.scored_at
      FROM forecasts f LEFT JOIN scores s ON s.forecast_id=f.id
      WHERE f.horizon=? AND f.sim=0 AND f.model IN (${inList})`;
    const baseParams = [horizon, ...DIVINE_MODELS];
    let latestRows;
    if (Number.isFinite(targetTs)) {
      latestRows = this.db.prepare(`${baseSql} AND f.target_ts=? ORDER BY f.id`).all(...baseParams, targetTs);
    } else {
      const rows = this.db.prepare(`${baseSql} ORDER BY f.target_ts DESC, f.id ASC`).all(...baseParams);
      const withS = rows.filter((r) => hasSancai(parseF(r.features)));
      const pick = withS.length ? withS : rows;
      latestRows = pick.length ? pick.filter((r) => r.target_ts === pick[0].target_ts) : [];
    }
    const order = new Map(DIVINE_MODELS.map((m, i) => [m, i]));
    latestRows.sort((a, b) => order.get(a.model) - order.get(b.model));
    const items = latestRows.map((r) => {
      const f = parseF(r.features);
      const sc = hasSancai(f) ? { ...f.sancai, version: f.sancai.version || SANCAI_VERSION } : null;
      return {
        model: r.model, name: vd.NAMES[r.model] || r.model, targetTs: r.target_ts,
        pUp: r.p_up, dirPred: r.dir_pred, pctPred: r.pct_pred,
        rerun: !!r.rerun, sim: !!r.sim, codeVer: r.code_ver,
        actualPct: r.actual_pct, dirActual: r.dir_actual, hitDir: r.hit_dir,
        hasSancai: !!sc, score: f.score ?? null, detail: f.detail || '', sancai: sc,
      };
    });

    const liveAll = this.db.prepare(`SELECT f.model, f.target_ts, f.dir_pred, f.p_up, f.code_ver, f.rerun, f.sim, f.features,
        s.dir_actual, s.hit_dir, s.suspicious
      FROM forecasts f JOIN scores s ON s.forecast_id=f.id
      WHERE f.horizon=? AND f.target_ts>=?`).all(horizon, since)
      .filter((r) => !r.rerun && !r.sim && !r.suspicious)
      .map((r) => ({ ...r, feat: parseF(r.features) }));
    const isDir = (r) => (r.dir_pred === 'up' || r.dir_pred === 'down')
      && (r.dir_actual === 'up' || r.dir_actual === 'down');
    const need = vd.thresholdsFor(horizon);
    const audit = DIVINE_MODELS.map((model) => {
      const mine = liveAll.filter((r) => r.model === model && hasSancai(r.feat) && isDir(r))
        .sort((a, b) => a.target_ts - b.target_ts);
      const dirN = mine.length;
      const hit = mine.filter((r) => r.hit_dir === 1).length;
      const rate = dirN ? hit / dirN : null;
      const ci = dirN ? wilson(hit, dirN) : null;
      const slots = new Set(mine.map((r) => r.target_ts));
      const spanDays = dirN ? round((mine[dirN - 1].target_ts - mine[0].target_ts) / DAY, 1) : 0;
      const baseOf = (name) => {
        const xs = liveAll.filter((r) => r.model === name && isDir(r) && slots.has(r.target_ts));
        const n = xs.length;
        const h = xs.filter((r) => r.hit_dir === 1).length;
        return {
          n, hit: h,
          hitRate: n ? round((h / n) * 100, 1) : null,
          edge: n && rate !== null ? round((rate - h / n) * 100, 1) : null,
        };
      };
      const placebo = placeboTest(mine.map((r) => r.dir_pred), mine.map((r) => r.dir_actual));
      return {
        model, name: vd.NAMES[model] || model,
        n: mine.length, dirN, hit,
        hitRate: rate === null ? null : round(rate * 100, 1),
        ciLow: ci ? round(ci[0] * 100, 1) : null,
        ciHigh: ci ? round(ci[1] * 100, 1) : null,
        spanDays,
        sample: dirN < 30 ? '样本不足' : dirN < 100 ? '偏少' : '正常',
        ready: dirN >= need.n && spanDays >= need.spanDays,
        coin: baseOf('coin'),
        baseZhi: baseOf('baseZhi'),
        placebo,
      };
    });
    // 把晋级状态与缺口挂到每条审计行（样本门槛达标后再看 95%CI 下界 > 50%、q < 0.05）
    const promos = this.promotionMap(horizon, window);
    for (const a of audit) {
      const p = promos.get(a.model);
      if (p) {
        a.promotion = p;
        a.promoted = p.promoted;
      }
    }
    const anyReady = audit.some((a) => a.ready);
    const promotedAudit = audit.filter((a) => a.promoted);
    const needTxt = horizon === '1d' ? `${need.n} 天可判并跨 ${need.spanDays} 天` : `${need.n} 次可判并跨 ${need.spanDays} 天`;
    const note = promotedAudit.length
      ? `已晋级核心组：${promotedAudit.map((a) => a.name).join('、')}（达到 live 门槛且 95%CI 下界 > 50%、q < 0.05）。`
      : anyReady
        ? `已达到 pre-registered live 门槛（${needTxt}）；还需 95%CI 下界 > 50%、q < 0.05 才晋级核心组，当前只展示实验记录。`
        : `未达到 pre-registered live 门槛（${needTxt}）；当前只展示实验记录，不下强弱结论，不事后调参。`;
    return {
      horizon, window, codeVer: CODE_VER, version: SANCAI_VERSION,
      targetTs: items.length ? items[0].targetTs : null,
      items, audit, note,
      liveSancaiRows: liveAll.filter((r) => divineSet.has(r.model) && hasSancai(r.feat)).length,
    };
  }

  // ---------- 概率校准 ----------
  // 回答"它说 60% 的时候，真的涨了 60% 吗"。把 p_up 分箱，箱里统计实际上涨频率。
  // ECE（期望校准误差）= Σ(该箱占比 × |预测均值 − 实际上涨率|)，0 最好，越小说明概率越可信。
  calibration(horizon = '1h', window = 90, { scope = 'live', ver = 'all' } = {}) {
    const since = Date.now() - window * DAY;
    const want = ver === 'current' ? CODE_VER : ver;
    const rows = this.db.prepare(`SELECT f.model, f.p_up, f.rerun, f.sim, f.code_ver, s.dir_actual, s.suspicious
      FROM forecasts f JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=?`).all(horizon, since)
      .filter((r) => (scope === 'all' ? true : scope === 'rerun' ? !r.sim : (!r.rerun && !r.sim))
        && (want === 'all' || !want || r.code_ver === want) && !r.suspicious
        && Number.isFinite(r.p_up) && r.dir_actual);

    // 概率被夹在 [0.35,0.65]，所以只在这个区间分 6 箱
    const edges = [0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65];
    const binOf = (p) => {
      for (let i = 0; i < edges.length - 1; i++) if (p < edges[i + 1] - 1e-9) return i;
      return edges.length - 2;
    };
    const softY = (d) => (d === 'up' ? 1 : d === 'down' ? 0 : 0.5);
    const models = MODELS.map((model) => {
      const xs = rows.filter((r) => r.model === model);
      const bins = [];
      for (let i = 0; i < edges.length - 1; i++) {
        bins.push({ lo: edges[i], hi: edges[i + 1], n: 0, up: 0, pSum: 0, p2Sum: 0, ySum: 0, pySum: 0 });
      }
      for (const r of xs) {
        const b = bins[binOf(r.p_up)];
        const y = softY(r.dir_actual);
        b.n++; b.pSum += r.p_up;
        b.p2Sum += r.p_up * r.p_up;
        b.ySum += y;
        b.pySum += r.p_up * y;
        if (r.dir_actual === 'up') b.up++;
      }
      const N = xs.length;
      let ece = 0;
      const out = bins.map((b) => {
        const freq = b.n ? b.up / b.n : null;
        const yAvg = b.n ? b.ySum / b.n : null;   // 软标签（平盘=0.5），与 Brier 分解同一口径算 ECE
        const pAvg = b.n ? b.pSum / b.n : null;
        if (b.n) ece += (b.n / N) * Math.abs((yAvg ?? 0.5) - (pAvg ?? 0.5));
        return {
          lo: b.lo, hi: b.hi, n: b.n,
          pAvg: pAvg === null ? null : round(pAvg, 3),
          freqUp: freq === null ? null : round(freq * 100, 1),
          yAvg: yAvg === null ? null : round(yAvg * 100, 1),
        };
      });
      // Brier 分解（Murphy）：BS = 可靠性 − 分辨率 + 不确定性 + 箱内 p 方差 − 2×箱内协方差
      // 二元/软标签（平盘记 y=0.5）都适用；逐项能回答"概率差是因为偏得离谱（reliability 高）还是没区分度（resolution 低）"。
      let brier = null; let reliability = null; let resolution = null; let uncertainty = null; let withinP = null; let withinCov = null;
      if (N) {
        const ybar = xs.reduce((a, r) => a + softY(r.dir_actual), 0) / N;
        brier = xs.reduce((a, r) => a + (r.p_up - softY(r.dir_actual)) ** 2, 0) / N;
        reliability = 0; resolution = 0; withinP = 0; withinCov = 0;
        for (const b of bins) {
          if (!b.n) continue;
          const pbar = b.pSum / b.n;
          const yb = b.ySum / b.n;
          reliability += (b.n / N) * (pbar - yb) ** 2;
          resolution += (b.n / N) * (yb - ybar) ** 2;
          // 箱内 p 的方差与 p/y 协方差（从累计量还原，避免再扫一遍）
          withinP += (b.n / N) * Math.max(0, b.p2Sum / b.n - pbar * pbar);
          withinCov += (b.n / N) * (b.pySum / b.n - pbar * yb);
        }
        uncertainty = xs.reduce((a, r) => a + (softY(r.dir_actual) - ybar) ** 2, 0) / N;
      }
      const r4 = (v) => (v === null ? null : round(v, 4));
      return {
        model, n: N, ece: N ? round(ece * 100, 1) : null, bins: out,
        brier: r4(brier),
        reliability: r4(reliability),
        resolution: r4(resolution),
        uncertainty: r4(uncertainty),
        withinP: r4(withinP),
        withinCov: r4(withinCov),
        decompCheck: brier === null ? null : r4(reliability - resolution + uncertainty + withinP - 2 * withinCov),
      };
    });
    return { horizon, window, scope, edges, models };
  }

  // ---------- 阈值实验（gate sweep） ----------
  // 问题：现在的规则是"有方向就满仓下注"，可方向对了也可能亏。
  // 更朴素的改进是"只在更有把握时才下注"：|p_up - 0.5| ≥ 门槛 才押。
  // 这里直接扫一遍门槛，看"少下注、下重注"到底比"每期都下"好还是差。
  gateSweep(horizon = '1h', window = 90, { scope = 'live', ver = 'all' } = {}) {
    const gates = [0, 0.05, 0.10, 0.15, 0.20];
    const since = Date.now() - window * DAY;
    const want = ver === 'current' ? CODE_VER : ver;
    const rows = this.db.prepare(`SELECT f.model, f.p_up, f.dir_pred, f.rerun, f.sim, f.code_ver,
      s.actual_pct, s.actual_close, s.hit_dir, s.suspicious,
      s.actual_open AS entry_open, s.actual_close AS exit_close
      FROM forecasts f JOIN scores s ON s.forecast_id = f.id
      WHERE f.horizon=? AND f.target_ts>=?`).all(horizon, since)
      .filter((r) => (scope === 'all' ? true : scope === 'rerun' ? !r.sim : (!r.rerun && !r.sim))
        && (want === 'all' || !want || r.code_ver === want) && !r.suspicious);

    const models = MODELS.map((model) => {
      const mine = rows.filter((r) => r.model === model);
      const cells = gates.map((gate) => {
        // 门槛只筛"表态强度"，不改变方向：方向早就冻结在 forecasts 里
        const picks = mine.filter((r) => (r.dir_pred === 'up' || r.dir_pred === 'down')
          && Number.isFinite(r.p_up) && Math.abs(r.p_up - 0.5) >= gate - 1e-9);
        const rets = picks.map((r) => {
          const ex = execRawOf(r.dir_pred, r.entry_open, r.exit_close);
          return (ex === null ? (r.dir_pred === 'up' ? 1 : -1) * r.actual_pct : ex) - COST_PCT - SLIPPAGE_PCT;
        });
        const wins = picks.filter((r) => r.hit_dir === 1).length;
        return {
          gate, bets: picks.length,
          hitRate: picks.length ? round((wins / picks.length) * 100, 1) : null,
          netPerBet: rets.length ? round(rets.reduce((a, b) => a + b, 0) / rets.length, 3) : null,
          netSum: rets.length ? round(rets.reduce((a, b) => a + b, 0), 2) : null,
        };
      });
      return { model, cells };
    }).filter((m) => m.cells.some((c) => c.bets > 0));
    return { horizon, window, scope, gates, models };
  }

  series(horizon = '1d', window = 30, model = 'ens', { scope = 'live', ver = 'all' } = {}) {
    const since = Date.now() - window * DAY;
    const want = ver === 'current' ? CODE_VER : ver;
    const rows = this.db.prepare(`SELECT f.target_ts, f.pct_pred, f.lo, f.hi, f.dir_pred, f.code_ver,
      s.actual_pct, s.actual_close, s.hit_dir, s.suspicious, f.sim, f.rerun,
      s.actual_open AS entry_open, s.actual_close AS exit_close
      FROM forecasts f JOIN scores s ON s.forecast_id=f.id
      WHERE f.horizon=? AND f.model=? AND f.target_ts>=? ORDER BY f.target_ts`).all(horizon, model, since);
    const use = rows.filter((r) => (scope === 'all' ? true : scope === 'rerun' ? !r.sim : (!r.rerun && !r.sim))
      && (want === 'all' || !want || r.code_ver === want));
    let hit = 0; let dirN = 0;
    let equity = 0;   // 扣成本净值（单利：每期押 1 单位本金）
    return use.map((r) => {
      if (r.hit_dir !== null) { dirN++; if (r.hit_dir) hit++; }
      // 有方向才下注；弃权/平盘不动仓，净值横着走
      // D2：优先按目标 K 线开盘进/收盘出，rawBet 已先扣往返滑点 SLIPPAGE_PCT（页面前端再按成本档位减手续费）
      let bet = null;
      let rawBet = null;
      if ((r.dir_pred === 'up' || r.dir_pred === 'down') && Number.isFinite(r.actual_pct)) {
        const ex = execRawOf(r.dir_pred, r.entry_open, r.exit_close);
        const raw = (ex === null ? (r.dir_pred === 'up' ? 1 : -1) * r.actual_pct : ex) - SLIPPAGE_PCT;
        rawBet = round(raw, 4);
        bet = round(raw - COST_PCT, 4);
        equity = round(equity + bet, 4);
      }
      return {
        ts: r.target_ts, pred: r.pct_pred, lo: r.lo, hi: r.hi,
        actual: r.actual_pct, hit: r.hit_dir, suspicious: !!r.suspicious, sim: !!r.sim, rerun: !!r.rerun,
        cumHitRate: dirN ? round((hit / dirN) * 100, 1) : null,
        bet, rawBet, equity,
      };
    });
  }
}

// 只对"有值"的行求平均/占比，null 不参与
function avgOf(rows, key, d) {
  const v = rows.map((r) => r[key]).filter((x) => Number.isFinite(x));
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10 ** d) / 10 ** d : null;
}
function pctOf(rows, key) {
  const v = rows.map((r) => r[key]).filter((x) => x !== null && x !== undefined);
  if (!v.length) return null;
  const s = v.reduce((a, b) => a + (b ? 1 : 0), 0);
  return Math.round((s / v.length) * 1000) / 10;
}

// Wilson 95% 置信区间（小样本也不失真）
// 正态尾部概率的近似（Abramowitz-Stegun 7.1.26，误差 <1.5e-7），够用来算显著性
export function openEngine({ db, dbFile, backupsDir }) {
  return new Engine(db, dbFile, backupsDir);
}

export function ensureDirs(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
}

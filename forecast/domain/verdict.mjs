// 结论（verdict）：把"12 条方法考试"的结果收成一段人话，存表，可回看。
//
// 三条铁律（用户要求）：
//   1) 只说数据里有的东西。每个数字都能指出处（evidence 里存着原始计数）。
//   2) 数据缺失就说明缺什么、为什么缺，然后**不出结论**（state=missing/unreliable）。
//   3) 样本不足就不下判断（state=insufficient），写清还差多少条、按当前速度要多久。
// 结论由模板 + 数字拼成，不调用任何模型自由发挥：同一份数据重算必然得到同一句话。

import { MODELS, BENCH_MODELS } from './models.mjs';
import { CODE_VER } from '../version.mjs';
import { execRawOf, SLIPPAGE_PCT } from './ledger.mjs';
import * as q from '../infra/db.mjs';
import { settlementOf, settlementLine } from './settlement.mjs';
import { pAboveHalf, bhQ, wilson, bootCI } from './statmath.mjs';

const HOUR = 3600e3;
const DAY = 86400e3;
export const COST_PCT = 0.1;      // 与 engine 同一口径：一次往返成本（%）
export const N_ENOUGH = 380;      // 小时线：判 55% vs 50%（95% 置信）所需可判样本
export const SPAN_ENOUGH_DAYS = 30; // 双条件之二：结论必须跨过至少 30 天，防"17 天里 380 次"的自相关假象
// 日线一天只出一个样本，380 天要一年多，等于永远不出结论。所以日线单独一套门槛：
//   120 天 ≈ 4 个月，是"值不值得看"的门槛，不是"算不算显著"的门槛——显著性仍由 CI 下界 > 50 + q<0.05 把关，
//   所以门槛调低不会把噪声说成本事，只是别让日线永远停在"样本不足"。
export const N_ENOUGH_1D = 120;
export const SPAN_ENOUGH_DAYS_1D = 90;
export function thresholdsFor(horizon) {
  return horizon === '1d'
    ? { n: N_ENOUGH_1D, spanDays: SPAN_ENOUGH_DAYS_1D }
    : { n: N_ENOUGH, spanDays: SPAN_ENOUGH_DAYS };
}
export const MIN_DIR_N = 30;             // 连"偏少"的门槛都没过，连描述都不值得写强弱

export const NAMES = {
  naive0: '置零基线', coin: '抛硬币基线', mom: '动量·追1日', mom5: '动量·5日均',
  meanrev: '均值回归', logit: '逻辑回归', ens: '统计组合', baseZhi: '时辰季节基线',
  liuyao: '六爻·占财', bazi: '八字·看财', ziwei: '紫微·财帛宫', cezi: '测字·天干',
  mkt: '市场线（期现+多空比）',
  alwaysUp: '全押上涨', alwaysDown: '全押下跌', persist: '持续性（跟上一根）',
};
const DIVINE = new Set(['liuyao', 'bazi', 'ziwei', 'cezi']);
const MARKET = new Set(['mkt']);

// 队伍分层。为什么要分：
//   动量、5日动量、均值回归、逻辑回归、统计组合 都是同一批 K 线算出来的，彼此高度相关。
//   把它们并排成"12 位考生"，读者会误以为"多数派更可信"，其实只是同一个观点投了多票。
// core  = 核心组，评强弱只在这一组里选（彼此尽量不重复：趋势 / 反转 / 概率模型）
// watch = 观察席，同族重复，只记录不参评
// divine= 术数实验组，单独看，不抢结论
// baseline = 零信息对照
export const TIER = {
  naive0: 'baseline', coin: 'baseline', alwaysUp: 'baseline', alwaysDown: 'baseline', persist: 'baseline',
  mom: 'core', meanrev: 'core', ens: 'core',
  mom5: 'watch', logit: 'watch', baseZhi: 'watch',
  liuyao: 'divine', bazi: 'divine', ziwei: 'divine', cezi: 'divine',
  // 市场线是对照尺（"市场自己怎么看"），不参与核心组评选：
  // 它要是进了 core，结论就可能变成"比市场强"这种听着厉害、实则两个都不准的话
  mkt: 'baseline',
};
export const tierOf = (m) => TIER[m] || 'watch';
export const CORE = Object.keys(TIER).filter((m) => TIER[m] === 'core');
// 术数晋级核心组（A 方案，2026-12-25 预注册）：默认术数归实验组；达到 live 门槛并同时过
// 「95%CI 下界 > 50%」「q < 0.05」后自动晋级核心组，参与"最强方法"评选。
export const PROMOTION_RULE = Object.freeze({ ciLowMin: 50, qMax: 0.05 });
export function promotionOf(model, metrics, horizon) {
  if (TIER[model] !== 'divine') return { eligible: false, promoted: false, missing: ['只有术数实验组走晋级规则'] };
  const need = thresholdsFor(horizon);
  const m = metrics || {};
  const missing = [];
  if (!(Number.isFinite(m.dirN) && m.dirN >= need.n)) missing.push(`可判样本 ${m.dirN ?? 0}/${need.n} 条`);
  if (!(Number.isFinite(m.spanDays) && m.spanDays >= need.spanDays)) missing.push(`跨度 ${m.spanDays ?? 0}/${need.spanDays} 天`);
  if (!(Number.isFinite(m.ciLow) && m.ciLow > PROMOTION_RULE.ciLowMin)) missing.push(`95%CI 下界 ${Number.isFinite(m.ciLow) ? m.ciLow + '%' : '—'} 未高于 ${PROMOTION_RULE.ciLowMin}%`);
  if (!(Number.isFinite(m.qValue) && m.qValue < PROMOTION_RULE.qMax)) missing.push(`q 值 ${Number.isFinite(m.qValue) ? m.qValue : '—'} 未小于 ${PROMOTION_RULE.qMax}`);
  return {
    eligible: true,
    promoted: missing.length === 0,
    missing,
    criteria: { dirN: need.n, spanDays: need.spanDays, ciLowMin: PROMOTION_RULE.ciLowMin, qMax: PROMOTION_RULE.qMax },
  };
}
export function tierFor(model, metrics, horizon) {
  return promotionOf(model, metrics, horizon).promoted ? 'core' : tierOf(model);
}
const CAT = (m) => (DIVINE.has(m) ? '术数' : MARKET.has(m) ? '市场' : '统计');
const nameOf = (m) => NAMES[m] || m;

const iso = (ts) => new Date(ts).toISOString();
const stamp = (ts) => iso(ts).slice(0, 16).replace('T', ' ');
const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
const pct = (v, d = 1) => (Number.isFinite(v) ? `${v > 0 ? '+' : ''}${round(v, d)}%` : '—');

const durOf = (horizon) => (horizon === '1h' ? HOUR : DAY);
// 时段怎么说才不歧义：K 线的 ts 是"开盘时间"，1h 的 ts 是这一小时的起点，1d 的 ts 是这一天 00:00
const slotLabel = (horizon, ts) => (horizon === '1h'
  ? `${stamp(ts)}–${iso(ts + HOUR).slice(11, 16)} UTC 这一小时`
  : `${iso(ts).slice(0, 10)} UTC 这一天`);
const winDaysOf = (horizon) => (horizon === '1h' ? 90 : 365);   // 1d 一天才 1 条，窗口必须放长

// ---------- 当期（一个时段）的事实 ----------
// 只看 sim=0：成绩单口径。rerun=1 的补算行不算成绩，但要在结论里说明"只有补算记录"。
export function slotFacts(db, horizon, targetTs, now = Date.now()) {
  const rows = db.prepare(`SELECT f.id, f.model, f.dir_pred, f.pct_pred, f.p_up, f.rerun, f.code_ver,
      s.actual_pct, s.actual_close, s.actual_gate, s.actual_bfx, s.dir_actual, s.hit_dir,
      s.suspicious, s.spread_pct, s.scored_at, s.source_exchange, s.source_close_ts, s.source_meta
    FROM forecasts f LEFT JOIN scores s ON s.forecast_id = f.id
    WHERE f.horizon=? AND f.target_ts=? AND f.sim=0
    ORDER BY f.id`).all(horizon, targetTs);

  const live = rows.filter((r) => !r.rerun);
  const rerunOnly = rows.length > 0 && live.length === 0;
  const scored = live.filter((r) => r.dir_actual !== null && r.dir_actual !== undefined);
  const closed = now >= targetTs + durOf(horizon);
  return { rows, live, rerunOnly, scored, closed, targetTs, horizon };
}

// ---------- 窗口（多个时段累计）的事实 ----------
// 与页面排行榜同一口径：scope=live（赛前预测）、剔除数据可疑、按方法各算自己的分母。
export function windowFacts(db, horizon, windowDays = winDaysOf(horizon), { ver = 'all', now = Date.now() } = {}) {
  const since = now - windowDays * DAY;
  const want = ver === 'current' ? CODE_VER : ver;
  const rows = db.prepare(`SELECT f.model, f.target_ts, f.dir_pred, f.rerun, f.sim, f.code_ver,
      s.actual_pct, s.actual_close, s.dir_actual, s.hit_dir, s.suspicious,
      s.actual_open AS entry_open, s.actual_close AS exit_close
    FROM forecasts f JOIN scores s ON s.forecast_id = f.id
    WHERE f.horizon=? AND f.target_ts>=?`).all(horizon, since)
    .filter((r) => !r.rerun && !r.sim && !r.suspicious && (want === 'all' || !want || r.code_ver === want));

  const spanDays = rows.length
    ? round((Math.max(...rows.map((r) => r.target_ts)) - Math.min(...rows.map((r) => r.target_ts))) / DAY, 1)
    : 0;

  const modelList = [...MODELS, ...BENCH_MODELS.filter((m) => rows.some((r) => r.model === m))];
  const models = modelList.map((model) => {
    const xs = rows.filter((r) => r.model === model);
    const n = xs.length;
    const dirN = xs.filter((r) => r.hit_dir !== null).length;
    const hit = xs.filter((r) => r.hit_dir === 1).length;
    const ci = dirN ? wilson(hit, dirN) : null;
    // 与页面同一口径：按时间顺序做移动块自助，得到考虑自相关后的区间
    const seq = xs.filter((r) => r.hit_dir !== null).sort((a, b) => a.target_ts - b.target_ts)
      .map((r) => (r.hit_dir === 1 ? 1 : 0));
    const bci = bootCI(seq);
    const bets = xs.filter((r) => r.hit_dir !== null && Number.isFinite(r.actual_pct)
      && (r.dir_pred === 'up' || r.dir_pred === 'down'));
    // 与 engine.stats 同一成交口径（D2）：目标 K 线开盘进/收盘出，回退 close-to-close，扣手续费+滑点
    const rets = bets.map((r) => {
      const ex = execRawOf(r.dir_pred, r.entry_open, r.exit_close);
      return (ex === null ? (r.dir_pred === 'up' ? 1 : -1) * r.actual_pct : ex) - COST_PCT - SLIPPAGE_PCT;
    });
    const dirTs = xs.filter((r) => r.hit_dir !== null).map((r) => r.target_ts);
    // 与第 ② 节排行表同口径的「vs全押涨」：只在这条方法自己表态的时段上数"闭眼押涨"能中多少。
    // 分母必须与它自己的命中率一致，否则又回到"分母不同不可比"的老坑。
    const dirRows = xs.filter((r) => r.hit_dir !== null);
    const upInSelf = dirRows.length ? dirRows.filter((r) => r.dir_actual === 'up').length / dirRows.length : null;
    const spanDays = dirTs.length ? round((Math.max(...dirTs) - Math.min(...dirTs)) / DAY, 1) : 0;
    return {
      model, name: nameOf(model), cat: CAT(model), n, dirN, hit, spanDays,
      tier: tierOf(model), promoted: false, promotion: null,
      hitRate: dirN ? round((hit / dirN) * 100, 1) : null,
      ciLow: ci ? round(ci[0] * 100, 1) : null,
      ciHigh: ci ? round(ci[1] * 100, 1) : null,
      ciLowBoot: bci ? round(bci[0] * 100, 1) : null,
      ciHighBoot: bci ? round(bci[1] * 100, 1) : null,
      abstainRate: n ? round(((n - dirN) / n) * 100, 1) : null,
      bets: bets.length,
      netPerBet: rets.length ? round(rets.reduce((a, b) => a + b, 0) / rets.length, 3) : null,
      netSum: rets.length ? round(rets.reduce((a, b) => a + b, 0), 2) : null,
      vsUpPt: dirN && upInSelf !== null ? round(((hit / dirN) - upInSelf) * 100, 1) : null,
      selfUpRate: upInSelf !== null ? round(upInSelf * 100, 1) : null,
      pValue: null, qValue: null, significant: false,
    };
  });

  // 显著性：与页面第 ② 节同一套规则（dirN≥30 才参与，BH 在参与的方法之间校正）。
  // 结论要用 q 值，否则"从 3 条里挑最强"＋"挑完再判 CI"就是双重薅运气。
  const tested = models.filter((m) => m.dirN >= MIN_DIR_N && m.hitRate !== null);
  const pmap = new Map(tested.map((m) => [m.model, pAboveHalf(m.hit, m.dirN)]));
  const qmap = bhQ([...pmap].map(([model, p]) => ({ model, p })));
  for (const m of models) {
    m.pValue = pmap.has(m.model) ? round(pmap.get(m.model), 4) : null;
    m.qValue = qmap.has(m.model) ? round(qmap.get(m.model), 4) : null;
    m.significant = m.qValue !== null && m.qValue < 0.05;
  }
  // 术数晋级核心组（A）：只用 live 窗口内算出的样本/CI/q 判定，未达标保持 divine 实验组
  for (const m of models) {
    if (!DIVINE.has(m.model)) continue;
    const p = promotionOf(m.model, m, horizon);
    m.promotion = p;
    m.promoted = p.promoted;
    if (p.promoted) m.tier = 'core';
  }

  // 两条零信息基线：同一批已结算时段里"永远押涨/押跌"的中签率
  const baseRows = rows.filter((r) => r.model === 'coin' && r.dir_actual && r.dir_actual !== 'flat');
  const bn = baseRows.length;
  const base = {
    n: bn,
    alwaysUp: bn ? round((baseRows.filter((r) => r.dir_actual === 'up').length / bn) * 100, 1) : null,
    alwaysDown: bn ? round((baseRows.filter((r) => r.dir_actual === 'down').length / bn) * 100, 1) : null,
  };
  return { windowDays, since, spanDays, models, base, rows: rows.length, slots: new Set(rows.map((r) => r.target_ts)).size };
}

// ---------- 结论 ----------
// 返回 { horizon, targetTs, state, title, lines[], evidence{}, generatedAt }
// state: ok=有结论 / insufficient=样本不足不下结论 / pending=未收盘 / missing=数据缺失 / unreliable=数据可疑
export function buildVerdict(db, horizon, targetTs, opts = {}) {
  const now = opts.now || Date.now();
  const th = thresholdsFor(horizon);
  const spanNeed = opts.spanDays ?? th.spanDays;
  const nNeed = opts.nEnough ?? th.n;
  const f = slotFacts(db, horizon, targetTs, now);
  const unit = horizon === '1h' ? '小时' : '日';
  const lines = [];
  const evidence = { horizon, targetTs, slotEnd: targetTs, thresholds: { nEnough: nNeed, spanDays: spanNeed } };
  const out = (state, title, extra = '') => ({
    horizon, targetTs, state, title, lines, evidence: { ...evidence, ...(extra ? { note: extra } : {}) },
    codeVer: CODE_VER, generatedAt: new Date().toISOString(),
  });

  // ① 没有预测行 —— 缺数据，说原因，不出结论
  if (!f.rows.length) {
    lines.push(`本期（${slotLabel(horizon, targetTs)}）在库里没有任何预测记录，因此没有可评估的对象。`);
    lines.push(horizon === '1h'
      ? '可能原因：该小时进程没跑（关机/休眠/断网），且已超出补算窗口（1 小时线回看 24 小时预览、48 小时补结算）。'
      : '可能原因：当天进程没跑，且已超出补算窗口（日线回看 3 天预览、7 天补结算）。');
    lines.push('处理：这一段留空，不补造数据、不推断输赢。');
    return out('missing', '数据缺失，不出结论');
  }

  // ② 只有补算记录 —— 能看它赌了什么，但不能当成绩
  if (f.rerunOnly) {
    lines.push(`本期只有事后补算的预测（${f.rows.length} 条），补算用的是收盘后才有的数据，不能当成绩。`);
    lines.push('处理：本期不结成绩、不出结论；需要看图请把口径切到"含补算"。');
    return out('missing', '只有补算记录，不出结论');
  }

  // ③ 未收盘
  if (!f.scored.length) {
    if (!f.closed) {
      const dirs = f.live.map((r) => r.dir_pred);
      const up = dirs.filter((d) => d === 'up').length;
      const down = dirs.filter((d) => d === 'down').length;
      const flat = dirs.filter((d) => d === 'flat').length;
      const abst = dirs.filter((d) => d === 'abstain' || !d).length;
      lines.push(`本期（${slotLabel(horizon, targetTs)}）还没收盘，暂无真实涨跌可比。`);
      lines.push(`当前 ${f.live.length} 条预测：看涨 ${up} / 看跌 ${down} / 看平 ${flat} / 弃权 ${abst}。`);
      lines.push('到点后这里会自动换成"谁对谁错"的结论。');
      evidence.pre = { up, down, flat, abstain: abst, total: f.live.length };
      return out('pending', '未收盘，先看它赌了什么');
    }
    // 已收盘却没有成绩 = 结算没做成（缺 K 线）
    lines.push(`本期（${slotLabel(horizon, targetTs)}）已经收盘，但库里没有结算成绩。`);
    lines.push(`原因：缺少该${unit}的收盘 K 线（行情没抓回来），或三家交易所里主源 Binance 那一根缺失。`);
    lines.push('处理：等行情补回后会自动重算；在补回之前不编造输赢。');
    return out('missing', '已收盘但未结算，不出结论');
  }

  // ④ 数据可疑（三源价差过大）
  const suspect = f.scored.find((r) => r.suspicious);
  if (suspect) {
    const sm = settlementOf(suspect, { horizon, targetTs });
    if (sm) evidence.settlement = sm;
    lines.push(`本期实际涨跌 ${pct(f.scored[0].actual_pct)}，但三家交易所收盘价最大价差 ${round(suspect.spread_pct, 2)}%，超过 0.5% 门槛。`);
    if (sm) lines.push(settlementLine(sm));
    lines.push('处理：本期标记"数据可疑"，不计入成绩、不出结论，避免拿脏数据误导判断。');
    return out('unreliable', '数据可疑，本期不算数');
  }

  // ⑤ 当期谁对谁错（有成绩就能说，不需要 380 样本——这是"事实"不是"结论"）
  const actual = f.scored[0].actual_pct;
  const dirActual = f.scored[0].dir_actual;
  const said = f.scored.filter((r) => r.hit_dir !== null);
  const right = said.filter((r) => r.hit_dir === 1);
  const wrong = said.filter((r) => r.hit_dir === 0);
  const abst = f.scored.filter((r) => r.hit_dir === null);
  const listOf = (arr) => arr.map((r) => nameOf(r.model)).join('、');
  evidence.slot = {
    actualPct: actual, dirActual,
    said: said.length, right: right.length, wrong: wrong.length, abstain: abst.length,
    rightModels: right.map((r) => r.model), wrongModels: wrong.map((r) => r.model),
    abstainModels: abst.map((r) => r.model),
  };
  const sm = settlementOf(f.scored[0], { horizon, targetTs });
  if (sm) evidence.settlement = sm;

  const dirWord = dirActual === 'up' ? '上涨' : dirActual === 'down' ? '下跌' : '几乎平盘';
  lines.push(`本期（${slotLabel(horizon, targetTs)}）实际${dirWord} ${pct(actual)}（${dirActual}）。`);
  if (sm) lines.push(settlementLine(sm));
  if (!said.length) {
    lines.push(`所有 ${f.scored.length} 条方法都弃权或判平，本期没有可比的方向对错。`);
  } else if (dirActual === 'flat') {
    lines.push(`实际是平盘：${said.length} 条给了方向的方法，按口径一律不计对错（判平不等于判对）。`);
  } else {
    lines.push(`${said.length} 条给了方向：猜对 ${right.length} 条（${listOf(right) || '无'}），猜错 ${wrong.length} 条（${listOf(wrong) || '无'}）。`);
    if (abst.length) lines.push(`另有 ${abst.length} 条弃权/判平，不参与对错（${listOf(abst)}）。`);
    const stat = said.filter((r) => !DIVINE.has(r.model));
    const div = said.filter((r) => DIVINE.has(r.model));
    if (stat.length && div.length) {
      const sh = stat.filter((r) => r.hit_dir === 1).length;
      const dh = div.filter((r) => r.hit_dir === 1).length;
      lines.push(`分组：统计派 ${sh}/${stat.length} 对，术数派 ${dh}/${div.length} 对。`);
      evidence.slot.byCat = { stat: { hit: sh, n: stat.length }, div: { hit: dh, n: div.length } };
    }
  }

  // ⑥ 窗口强弱 —— 这才是"结论"，门槛不够就不下
  const w = windowFacts(db, horizon, opts.windowDays || winDaysOf(horizon), { ver: opts.ver || 'all', now });
  evidence.window = {
    ciBasis: 'moving-block bootstrap（块长≈√n，1000 次，固定种子）+ Wilson',
    windowDays: w.windowDays, spanDays: w.spanDays, slots: w.slots, rows: w.rows,
    base: w.base,
    models: w.models.filter((m) => m.dirN > 0)
      .sort((a, b) => (b.ciLow ?? -1) - (a.ciLow ?? -1))
      .map(({ model, name, cat, n, dirN, hit, spanDays, hitRate, ciLow, ciHigh, ciLowBoot, ciHighBoot, abstainRate, bets, netPerBet, netSum, qValue, vsUpPt, selfUpRate, tier, promoted, promotion }) =>
        ({ model, name, cat, n, dirN, hit, spanDays, hitRate, ciLow, ciHigh, ciLowBoot, ciHighBoot, abstainRate, bets, netPerBet, netSum, qValue, vsUpPt, selfUpRate, tier, promoted, promotion })),
  };

  // ⑥b 超额命中率（edge）：及格线 = 同批里"永远押同一边"的最好成绩。
  // 为什么不再拿 coin 当分母：coin 只是这条基线的一个实现（按时间戳哈希押一边），
  // 它押对的那一边会让命中率在 0~100 之间飘；用户看到的"抛硬币 61.3%"其实是
  // "这段行情本来就是涨市"，而不是"瞎猜也能中 61%"。用 max(alwaysUp, alwaysDown)
  // 才是真正的下限：任何方法都必须跑赢它，否则不如不判断。
  // 与 engine.stats 的 edge 字段同一定义，避免同一页出现两个"超额命中"。
  const baseReady = w.base.n >= MIN_DIR_N && w.base.alwaysUp !== null && w.base.alwaysDown !== null;
  const baseBest = baseReady ? Math.max(w.base.alwaysUp, w.base.alwaysDown) : null;
  const coinM = w.models.find((m) => m.model === 'coin');
  const edgeRows = baseReady
    ? w.models.filter((m) => m.dirN >= MIN_DIR_N && m.hitRate !== null)
      .map((m) => ({ model: m.model, name: m.name, cat: m.cat, dirN: m.dirN, hitRate: m.hitRate,
        edge: round(m.hitRate - baseBest, 1),
        vsUpPt: m.vsUpPt, selfUpRate: m.selfUpRate }))
      .sort((a, b) => b.edge - a.edge)
    : [];
  evidence.edge = {
    baseRate: baseBest,              // 及格线：同批最优单边
    baseUp: w.base.alwaysUp,
    baseDown: w.base.alwaysDown,
    baseN: w.base.n,
    coinRate: coinM && coinM.dirN >= MIN_DIR_N ? coinM.hitRate : null,   // 保留：coin 作为一条普通方法
    coinN: coinM ? coinM.dirN : 0,
    basis: baseReady
      ? `同批基线：永远押上涨 ${w.base.alwaysUp}% / 永远押下跌 ${w.base.alwaysDown}%（${w.base.n} 个有方向时段），及格线取较高者 ${baseBest}%`
      : `同批基线的方向时段不足 ${MIN_DIR_N} 个，未算超额`,
    rows: edgeRows.slice(0, 12),
  };
  if (baseReady && edgeRows.length) {
    const topE = edgeRows[0];
    const above = edgeRows.filter((r) => r.edge > 0).length;
    lines.push(`超额命中率（比"不做判断"强多少）：同一窗口里永远押上涨能中 ${w.base.alwaysUp}%、永远押下跌能中 ${w.base.alwaysDown}%（${w.base.n} 个有方向的时段），`
      + `及格线取高的那个 ${baseBest}%——不是 50%，也不是抛硬币。最强的是 ${topE.name} ${topE.hitRate}%，`
      + `超额 ${topE.edge >= 0 ? '+' : ''}${topE.edge} 个点；${above}/${edgeRows.length} 条方法在这条线之上。`);
  }

  // ⑥c 证据成熟度：离"能下结论"还差多少样本 / 多少天（用攒得最快的那条当标尺）
  const fastest = w.models.filter((m) => m.tier === 'core' && m.dirN > 0)
    .sort((a, b) => b.dirN - a.dirN)[0] || null;
  if (fastest) {
    const sched = horizon === '1h' ? 24 : 1;                                  // 调度节奏：每小时 / 每天 1 期
    const speak = 1 - (fastest.abstainRate ?? 0) / 100;                        // 表态率：弃权的不产样本
    const planPerDay = sched * speak;
    const realPerDay = fastest.spanDays > 0 ? fastest.dirN / fastest.spanDays : planPerDay;
    const remainN = Math.max(0, nNeed - fastest.dirN);
    const m = evidence.maturity = {
      model: fastest.model, name: fastest.name,
      dirN: fastest.dirN, need: nNeed,
      spanDays: fastest.spanDays, spanNeed,
      perDay: round(planPerDay, 1), realPerDay: round(realPerDay, 1),
      etaDays: remainN ? Math.ceil(remainN / Math.max(0.1, planPerDay)) : 0,
      etaDaysReal: remainN ? Math.ceil(remainN / Math.max(0.01, realPerDay)) : 0,
      nReady: fastest.dirN >= nNeed, spanReady: fastest.spanDays >= spanNeed,
    };
    m.ready = m.nReady && m.spanReady;
    const lag = m.etaDaysReal > m.etaDays * 1.5;                               // 实际比计划慢太多，就照实说
    lines.push(`证据成熟度：攒得最快的 ${m.name} 已有 ${m.dirN}/${nNeed} 条可判样本、跨 ${m.spanDays}/${spanNeed} 天。`
      + (m.ready
        ? '样本量与跨度都已够线。'
        : `还差 ${remainN} 条：按${horizon === '1h' ? '每小时' : '每天'}都跑约 ${m.etaDays} 天`
          + (lag ? `，按最近实际节奏（${m.realPerDay} 条/天，机器休眠或关机的时间不产样本）约 ${m.etaDaysReal} 天` : '')
          + '。在这之前"谁更准"只能当趋势看，不能当结论用。'));
  }

  // 只从核心组里选最强：未晋级的术数仍单独成组，避免被同一时间盘重复投的票带偏；
  // 达到预注册晋级条件（样本/跨度/CI 下界/q）的术数已动态标成 tier='core'，可参与评选。
  const coreNow = w.models.filter((m) => m.tier === 'core');
  const coreNames = coreNow.map((m) => m.name);
  const cands = coreNow.filter((m) => m.dirN >= MIN_DIR_N);
  if (!cands.length) {
    const maxCore = Math.max(0, ...coreNow.map((m) => m.dirN));
    lines.push(`强弱不下结论：窗口 ${w.windowDays} 天里，核心组（${coreNames.join('、') || CORE.map(nameOf).join('、')}）没有一条攒到 ${MIN_DIR_N} 个可判样本（最多 ${maxCore} 条）。观察席和未晋级的术数样本不参与评选。`);
    return out('insufficient', '样本太少，不下强弱结论');
  }
  // 排序与判门槛都用"自相关校正后"的下界（没有就退回 Wilson）：宁可保守，不要假装很准
  const lowOf = (m) => (m.ciLowBoot ?? m.ciLow);
  const best = [...cands].sort((a, b) => (lowOf(b) ?? 0) - (lowOf(a) ?? 0))[0];
  const promotedNames = coreNow.filter((m) => m.promoted).map((m) => m.name);
  lines.push(`评强弱只在核心组（${coreNames.join('、')}）里选：5日动量和逻辑回归跟动量/组合是同一批价的重算；达到预注册门槛（样本/跨度、95%CI 下界 > 50%、q < 0.05）的术数自动晋级核心组${promotedNames.length ? `（本期：${promotedNames.join('、')}）` : ''}，未晋级的术数仍单独成组，混在一起等于同一个观点投多票。`);
  const baseHit = dirActual === 'up' ? w.base.alwaysUp : w.base.alwaysDown;
  const spanOk = w.spanDays >= spanNeed;
  const nOk = best.dirN >= nNeed;
  const ciOk = lowOf(best) !== null && lowOf(best) > 50;
  const moneyOk = best.netPerBet !== null && best.netPerBet > 0;
  // 只在核心组里挑"最强"本身就用掉了选择权：挑完再拿它的 CI 判显著性会高估。
  // 所以真下结论时，还要求它过得了多重比较校正（12 条方法一起考之后仍然显著）。
  const Q_MAX = 0.05;
  const qOk = best.qValue !== null && best.qValue < Q_MAX;

  const bootTxt = best.ciLowBoot === null || best.ciLowBoot === undefined ? ''
    : `；按"相邻小时不独立"做块自助校正后 [${best.ciLowBoot}, ${best.ciHighBoot}]`;
  lines.push(`窗口 ${w.windowDays} 天（实际跨 ${w.spanDays} 天，${w.slots} 个时段）里，最稳的一条是 ${best.name}：可判 ${best.dirN} 条、命中 ${best.hitRate}%、95%CI [${best.ciLow}, ${best.ciHigh}]${bootTxt}。`);
  // 基线排第一不是好消息：说明模型还没跑出超过"不做判断"的信息量
  if (best.model === 'coin' || best.model === 'baseZhi') {
    lines.push(`注意：${best.name} 本身是零信息基线，它排第一说明目前所有"真在做判断"的方法都还没稳定超过它。`);
  }
  if (w.base.n) lines.push(`同期零信息基线：全押上涨中 ${w.base.alwaysUp}%，全押下跌中 ${w.base.alwaysDown}%（共 ${w.base.n} 个有方向的时段）。`);

  const lacks = [];
  if (!nOk) lacks.push(`样本不够（${best.dirN}/${nNeed} 条，还差 ${nNeed - best.dirN} 条）`);
  if (!spanOk) lacks.push(`跨度不够（${w.spanDays}/${spanNeed} 天）`);
  if (!ciOk) lacks.push(`置信区间跨过 50%（下界 ${lowOf(best)}%，说明现在还分不出它比抛硬币强）`);
  if (nOk && spanOk && ciOk && !moneyOk) lacks.push(`扣成本后每笔 ${best.netPerBet}%（≤0，方向对也不赚钱）`);
  if (nOk && spanOk && !qOk) lacks.push(`多重比较校正后仍不显著（q=${best.qValue === null ? '样本不足未算' : best.qValue}，要 <${Q_MAX}）——“它最强”很可能只是 12 条里挑出来的运气`);

  if (!lacks.length) {
    // 唯一真正"有结论"的情形：三条件全过
    lines.push(`判断：${best.name} 在当前口径下站得住——命中率区间下界 ${lowOf(best)}% 高于 50%，且扣 0.1% 成本后每笔仍有 ${best.netPerBet}%。`);
    lines.push(`但它只是"统计上比抛硬币强"，不是保证下一期赢；真要用，建议按 ${best.name} 的方向小仓位验证，并继续记录。`);
    return out('ok', `${best.name} 是当前最稳的一条`);
  }

  // 不够 —— 明确"不出结论"，并写清缺什么
  lines.push(`**不下结论**：${lacks.join('；')}。`);
  // 还差多少天统一由 ⑥c 的证据成熟度那条说，这里不再重复算一遍
  if (!nOk && evidence.maturity) evidence.etaDays = evidence.maturity.etaDays;
  if (!spanOk) lines.push(`即便凑够条数，也要跨过 ${spanNeed} 天再判——同一波行情里的几百次不是彼此独立的证据。`);

  // ⑦ 交易机会：单独一句话，且只有达标才敢说"有"
  if (nOk && spanOk && ciOk && moneyOk) {
    lines.push(`交易机会：${best.name} 同时满足"区间下界 >50% + 扣成本为正"，可以小仓位验证；这仍不是收益承诺。`);
  } else {
    const why = [];
    if (!nOk || !spanOk) why.push('样本还没到判定线');
    if (!ciOk) why.push('区间跨 50%，分不出本事和运气');
    if (!moneyOk) why.push(`扣成本每笔 ${best.netPerBet === null ? '无数据' : `${best.netPerBet}%`}`);
    lines.push(`交易机会：目前**没有**可下注的把握——${why.join('；')}。`);
  }
  return out('insufficient', '样本不足，只陈述不下判断');
}

// ---------- 存表 / 读表 ----------
export function saveVerdict(db, v) {
  db.prepare(`INSERT OR REPLACE INTO verdicts
    (horizon, target_ts, state, title, text, evidence, code_ver, generated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(v.horizon, v.targetTs, v.state, v.title, v.lines.join('\n'), JSON.stringify(v.evidence), v.codeVer || '', v.generatedAt);
  return v;
}

// pending 会随时间变（还没收盘 → 收盘后又换成结论），所以只在"已定局"时落库
export const FINAL_STATES = new Set(['ok', 'insufficient', 'missing', 'unreliable']);
export function buildAndSave(db, horizon, targetTs, opts = {}) {
  const v = buildVerdict(db, horizon, targetTs, opts);
  if (FINAL_STATES.has(v.state)) saveVerdict(db, v);
  return v;
}

export function getVerdict(db, horizon, targetTs) {
  const r = db.prepare('SELECT * FROM verdicts WHERE horizon=? AND target_ts=?').get(horizon, targetTs);
  if (!r) return null;
  return {
    horizon: r.horizon, targetTs: r.target_ts, state: r.state, title: r.title,
    lines: String(r.text || '').split('\n').filter(Boolean),
    evidence: JSON.parse(r.evidence || '{}'),
    codeVer: r.code_ver, generatedAt: r.generated_at,
  };
}

// 历史列表：只给"有落库"的时段，供页面按日期翻
export function listVerdicts(db, horizon, { sinceTs = 0, untilTs = Date.now(), limit = 60 } = {}) {
  return db.prepare(`SELECT horizon, target_ts, state, title, generated_at FROM verdicts
    WHERE horizon=? AND target_ts>=? AND target_ts<=? ORDER BY target_ts DESC LIMIT ?`)
    .all(horizon, sinceTs, untilTs, Math.min(500, Math.max(1, limit)))
    .map((r) => ({ horizon: r.horizon, targetTs: r.target_ts, state: r.state, title: r.title, generatedAt: r.generated_at }));
}

// 回填：把最近 N 天已结算但还没落结论的时段补上
export function rebuildVerdicts(db, horizon, { days = 30, now = Date.now() } = {}) {
  const since = now - days * DAY;
  const slots = db.prepare(`SELECT DISTINCT f.target_ts FROM forecasts f JOIN scores s ON s.forecast_id=f.id
    WHERE f.horizon=? AND f.target_ts>=? AND f.sim=0 AND f.rerun=0 ORDER BY f.target_ts`).all(horizon, since)
    .map((r) => r.target_ts);
  let n = 0;
  for (const ts of slots) {
    const v = buildVerdict(db, horizon, ts, { now });
    if (FINAL_STATES.has(v.state)) { saveVerdict(db, v); n++; }
  }
  return { slots: slots.length, saved: n };
}

// ---------- CLI ----------
// node forecast/verdict.mjs 1h                 → 最近一个已结算时段
// node forecast/verdict.mjs 1h --ts 1766...    → 指定时段
// node forecast/verdict.mjs 1h --rebuild 30    → 回填最近 30 天并打印条数
if (import.meta.url === `file://${process.argv[1]}`) {
  const horizon = process.argv[2] === '1d' ? '1d' : '1h';
  const dbFile = process.env.FC_DB || new URL('../data/forecast.db', import.meta.url).pathname;
  const db = q.openDb(dbFile);
  const arg = (k) => {
    const i = process.argv.indexOf(k);
    return i > 0 ? process.argv[i + 1] : null;
  };
  const rb = arg('--rebuild');
  if (rb) {
    const r = rebuildVerdicts(db, horizon, { days: Number(rb) || 30 });
    console.log(`回填 ${horizon} 最近 ${rb} 天：${r.saved}/${r.slots} 个时段写入结论`);
  } else {
    const ts = Number(arg('--ts')) || db.prepare(`SELECT MAX(target_ts) t FROM scores s JOIN forecasts f ON f.id=s.forecast_id
      WHERE f.horizon=? AND f.sim=0 AND f.rerun=0`).get(horizon).t;
    const v = buildAndSave(db, horizon, ts);
    console.log(`\n[${v.state}] ${v.title}  时段 ${stamp(v.targetTs)} UTC\n`);
    for (const l of v.lines) console.log('  ' + l);
    console.log(`\nevidence: ${JSON.stringify(v.evidence).slice(0, 400)}…`);
  }
}
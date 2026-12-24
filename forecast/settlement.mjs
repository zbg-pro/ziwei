// 结算来源声明（B4）：每条成绩都要能回答三件事——
//   ① 用哪家的什么价（主源 = binance 目标 K 线收盘价）
//   ② 对应哪个时点（目标 K 线收线时刻 + 实际结算写入时刻）
//   ③ 其他来源怎么对账、分歧怎么处理（≥2 源最大相对价差 > 0.5% → 数据可疑、不计成绩；
//      不足两源 → 明示单源运行、不做分歧判定）
// 纯函数，不碰 DB / 网络；引擎结算与结论/推送共用同一套声明。

export const SETTLE_PRIMARY = 'binance';
// D2：本机实测 gate / bitfinex 长期不可达，新增可达的 OKX 现货作为第二校验源；
// 旧记录仍按 gate/bitfinex 的 legacy 声明还原，不改写历史。
export const SETTLE_CHECK_EXCHANGES = ['okx', 'gate', 'bitfinex'];
export const SETTLE_SPREAD_MAX_PCT = 0.5;
export const SETTLE_RULE = '主源 binance 收盘价结算；主源缺失则等待、不切换其他来源；有第二源时最大相对价差 > 0.5% 标为数据可疑、不计成绩；不足两源时明示单源运行，不做分歧判定。';

const round = (n, d = 3) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
const periodOf = (horizon) => (horizon === '1h' ? 3600e3 : 86400e3);

function fmtUtc(ts) {
  const n = typeof ts === 'string' ? Date.parse(ts) : ts;
  if (!Number.isFinite(n)) return '—';
  return `${new Date(n).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

// primary / checks: [{ exchange, close, fetchedAt? }]
export function buildSettlement({ horizon, targetTs, primary, checks = [], scoredAt = new Date().toISOString() }) {
  const primaryClose = primary && Number.isFinite(primary.close) && primary.close > 0 ? primary.close : null;
  const sources = [];
  if (primaryClose !== null) {
    sources.push({
      exchange: primary.exchange || SETTLE_PRIMARY,
      role: 'primary',
      close: primaryClose,
      fetchedAt: primary.fetchedAt || null,
    });
  }
  for (const c of checks) {
    if (!c || !Number.isFinite(c.close) || c.close <= 0) continue;
    if (sources.some((s) => s.exchange === c.exchange)) continue;
    sources.push({ exchange: c.exchange, role: 'check', close: c.close, fetchedAt: c.fetchedAt || null });
  }
  const closes = sources.map((s) => s.close);
  // 与旧口径一致：以主源收盘价为分母，算所有在库来源的最大相对价差
  const spreadRaw = closes.length > 1 && primaryClose !== null
    ? ((Math.max(...closes) - Math.min(...closes)) / primaryClose) * 100
    : null;
  const spreadPct = round(spreadRaw);
  const singleSource = closes.length < 2;
  // 用未取整的价差判阈值，避免 0.5004% 被四舍五入成 0.5% 后放行
  const suspicious = spreadRaw !== null && spreadRaw > SETTLE_SPREAD_MAX_PCT;
  const seen = new Set(sources.map((s) => s.exchange));
  return {
    version: 1,
    primary: primary?.exchange || SETTLE_PRIMARY,
    closeTs: Number.isFinite(targetTs) ? targetTs + periodOf(horizon) : null,
    scoredAt,
    sources,
    missing: SETTLE_CHECK_EXCHANGES.filter((ex) => !seen.has(ex)),
    spreadPct,
    thresholdPct: SETTLE_SPREAD_MAX_PCT,
    singleSource,
    suspicious,
    decision: suspicious ? 'suspicious' : 'used',
    rule: SETTLE_RULE,
  };
}

// 读一条 scores 行对应的声明：新记录直接读 source_meta；B4 之前的旧记录按已有列
// 还原成 legacy 声明（明确标 legacy，页面/推送会提示"历史未单独登记"），不改写历史行。
export function settlementOf(row, { horizon, targetTs } = {}) {
  if (!row) return null;
  if (row.source_meta) {
    try {
      const meta = typeof row.source_meta === 'string' ? JSON.parse(row.source_meta) : row.source_meta;
      if (meta && meta.version) return meta;
    } catch {}
  }
  if (row.actual_pct === null || row.actual_pct === undefined) return null;
  const sources = [];
  if (Number.isFinite(row.actual_close)) {
    sources.push({ exchange: 'binance', role: 'primary', close: row.actual_close, fetchedAt: null });
  }
  if (Number.isFinite(row.actual_gate)) {
    sources.push({ exchange: 'gate', role: 'check', close: row.actual_gate, fetchedAt: null });
  }
  if (Number.isFinite(row.actual_bfx)) {
    sources.push({ exchange: 'bitfinex', role: 'check', close: row.actual_bfx, fetchedAt: null });
  }
  if (Number.isFinite(row.actual_okx)) {
    sources.push({ exchange: 'okx', role: 'check', close: row.actual_okx, fetchedAt: null });
  }
  const seen = new Set(sources.map((s) => s.exchange));
  return {
    version: 0,
    legacy: true,
    primary: SETTLE_PRIMARY,
    closeTs: Number.isFinite(targetTs) ? targetTs + periodOf(horizon) : null,
    scoredAt: row.scored_at || null,
    sources,
    missing: SETTLE_CHECK_EXCHANGES.filter((ex) => !seen.has(ex)),
    spreadPct: row.spread_pct ?? null,
    thresholdPct: SETTLE_SPREAD_MAX_PCT,
    singleSource: sources.length < 2,
    suspicious: !!row.suspicious,
    decision: row.suspicious ? 'suspicious' : 'used',
    rule: SETTLE_RULE,
  };
}

// 结论卡 / 页面 / 飞书推送共用的人话声明
export function settlementLine(meta, { short = false } = {}) {
  if (!meta) return '结算来源：暂无结算记录。';
  const checks = (meta.sources || []).filter((s) => s.role === 'check').map((s) => s.exchange);
  const spread = meta.spreadPct === null || meta.spreadPct === undefined
    ? '无第二源可算价差'
    : `最大价差 ${meta.spreadPct}%`;
  const decision = meta.decision === 'suspicious'
    ? `价差 > ${meta.thresholdPct}%，标数据可疑、不计成绩`
    : meta.singleSource
      ? '单源运行，未做交叉校验'
      : `价差 ≤ ${meta.thresholdPct}%，交叉校验通过`;
  const legacy = meta.legacy ? '；历史记录未单独登记来源（B4 前口径）' : '';
  if (short) {
    return `结算来源：主源 ${meta.primary} 收盘价（目标收线 ${fmtUtc(meta.closeTs)}）· ${checks.length ? `校验源 ${checks.join('+')}` : '无第二源（单源）'} · ${decision} · 分歧规则：有第二源时价差 > ${meta.thresholdPct}% 标数据可疑、不计成绩${legacy}`;
  }
  return `结算来源：主源 ${meta.primary} 收盘价；目标收线 ${fmtUtc(meta.closeTs)}；结算写入 ${fmtUtc(meta.scoredAt)}；${checks.length ? `校验源 ${checks.join('、')}，` : '无第二源，'}${spread}，${decision}；分歧规则：有第二源时最大价差 > ${meta.thresholdPct}% 标数据可疑、不计成绩${legacy}。`;
}

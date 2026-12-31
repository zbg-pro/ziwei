// 本期结论视图（D5 拆分）：状态条、结算来源声明、结论卡渲染/复制/导出 PNG、结论加载。
// 只依赖 core.js 与后端 /api/fc/verdict、/api/fc/health；不直接碰业务逻辑。
import { $, state, esc, api, table, dayOf, bjFull, bjTimeText } from '../core.js';

function renderStatusBar() {
  const host = $('statusBar');
  if (!host) return;
  const chip = (tone, text) => `<span class="st-item ${tone}"><i class="st-dot"></i>${esc(text)}</span>`;
  const h = state.health;
  const v = state.verdict;
  let run = chip('', '调度：等待数据…');
  if (h) {
    const age = h.tickAgoSec;
    if (age === null || age === undefined) run = chip('bad', '调度：未运行');
    else if (age > 300) run = chip('bad', `调度：${Math.round(age / 60)} 分钟前心跳，可能停了`);
    else if (age > 120) run = chip('warn', `调度：${Math.round(age / 60)} 分钟前心跳，略慢`);
    else run = chip('ok', `调度：正常（${age} 秒前心跳）`);
  }
  let data = chip('', '数据：等待数据…');
  if (h) {
    const overdue = Number(h.overdue?.['1h'] || 0) + Number(h.overdue?.['1d'] || 0);
    if (overdue > 0) data = chip('bad', `数据：到期未结 ${overdue} 期`);
    else if (h.sources && h.sources.singleSource) data = chip('warn', `数据：单源运行（${h.sources.note || '交叉校验不可用'}）`);
    else if (h.sources) data = chip('ok', '数据：多源在校验，无积压');
    else data = chip('warn', '数据：健康信息不完整');
  }
  let verdict = chip('', '结论：等待生成…');
  if (v) {
    const tone = v.state === 'ok' ? 'ok'
      : v.state === 'unreliable' || v.state === 'missing' ? 'bad' : 'warn';
    verdict = chip(tone, `结论：${VD_LABEL[v.state] || v.state}`);
  }
  host.innerHTML = run + data + verdict;
}

// B4 结算来源声明：页面与推送共用同一套话术（主源/时点/分歧处理）
function fmtUtcTs(v) {
  if (v === null || v === undefined) return '—';
  const ms = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(ms)) return '—';
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function settlementLineHtml(meta, fallbackRule) {
  if (!meta) {
    return `<b>结算来源：</b>主源 binance 收盘价（本期尚无已结算记录）· 规则：${esc(fallbackRule || '有第二源时最大价差 > 0.5% 标数据可疑、不计成绩。')}`;
  }
  const checks = (meta.sources || []).filter((s) => s.role === 'check').map((s) => s.exchange);
  const spread = meta.spreadPct === null || meta.spreadPct === undefined
    ? '无第二源可算价差'
    : `最大价差 ${meta.spreadPct}%`;
  const decision = meta.decision === 'suspicious'
    ? `<span class="down">价差 > ${meta.thresholdPct}%，标数据可疑、不计成绩</span>`
    : meta.singleSource
      ? `<span class="warn">单源运行，未做交叉校验</span>`
      : `<span class="up">价差 ≤ ${meta.thresholdPct}%，交叉校验通过</span>`;
  const legacy = meta.legacy ? ' <span class="muted">（B4 前的历史记录未单独登记来源，按当时已有的收盘价列还原）</span>' : '';
  return `<b>结算来源：</b>主源 <b>${esc(meta.primary)}</b> 收盘价 · 目标收线 ${fmtUtcTs(meta.closeTs)} · 结算写入 ${fmtUtcTs(meta.scoredAt)} · `
    + `${checks.length ? `校验源 ${esc(checks.join('、'))}` : '无第二源'} · ${spread} · ${decision}`
    + `<br><span class="mutedsm">分歧处理：${esc(meta.rule || fallbackRule || '')}${legacy}</span>`;
}

// ============================================================
//  ★ 本期结论：程序算完的一句话（模板+数字，不调用任何模型）
// ============================================================
const VD_LABEL = {
  ok: '已达标 · 有结论', insufficient: '样本不足 · 不下判断', pending: '未收盘',
  missing: '数据缺失 · 不出结论', unreliable: '数据可疑 · 本期不算数',
};
const VD_CLASS = { ok: 'ok', insufficient: 'warn', pending: '', missing: 'bad', unreliable: 'bad' };
let vdSlot = null;   // 非空表示用户在看历史某一期，不再跟随"当前"

let hourSelectTag = null;   // 记住上次按哪个时区建的选项，切时区时重建
function fillHourSelect() {
  const sel = $('vdHour');
  if (!sel) return;
  sel.style.display = state.horizon === '1h' ? '' : 'none';
  const tag = state.tz === 'utc' ? 'UTC' : '北京';
  if (hourSelectTag !== tag) {
    const keep = sel.value;
    sel.innerHTML = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${String(h).padStart(2, '0')}:00 ${tag}</option>`).join('');
    if (keep) sel.value = keep;
    hourSelectTag = tag;
  }
}

function vdEvidenceHtml(v) {
  const ev = v.evidence || {};
  const th = ev.thresholds || {};
  const slot = ev.slot || ev.pre || null;
  const w = ev.window || null;
  const rows = [];
  if (slot) {
    rows.push(`<div class="muted" style="margin:8px 0">本期：${
      ev.slot
        ? `实际 ${ev.slot.actualPct > 0 ? '+' : ''}${ev.slot.actualPct}%（${ev.slot.dirActual}）· 表态 ${ev.slot.said} · 对 ${ev.slot.right} · 错 ${ev.slot.wrong} · 弃权/判平 ${ev.slot.abstain}`
        : `预测 ${ev.pre.total} 条（看涨 ${ev.pre.up} / 看跌 ${ev.pre.down} / 看平 ${ev.pre.flat} / 弃权 ${ev.pre.abstain}），尚无真实答案`
    }</div>`);
  }
  if (ev.settlement) {
    const sm = ev.settlement;
    const srcs = (sm.sources || []).map((s) => `${esc(s.exchange)}（${s.role === 'primary' ? '主源' : '校验'}）${s.close}`).join('、') || '—';
    rows.push(`<div class="muted" style="margin:8px 0">${settlementLineHtml(sm)}<br>声明来源：${srcs}</div>`);
  }
  if (w) {
    const ms = (w.models || []).slice(0, 8);
    rows.push(`<div class="muted" style="margin:8px 0">窗口：近 ${w.windowDays} 天 · 实际跨 ${w.spanDays} 天 · ${w.slots} 个时段 · ${w.rows} 条结算；零信息基线 全押涨中 ${w.base.alwaysUp ?? '—'}% / 全押跌中 ${w.base.alwaysDown ?? '—'}%（${w.base.n} 个有方向时段）</div>`);
    rows.push(table(
      ms.map((m) => [esc(m.name), m.cat, m.dirN, m.hitRate ?? '—', m.ciLow ?? '—', m.netPerBet ?? '—', m.netSum ?? '—']),
      ['方法', '类别', '可判 n', '命中%', '95%CI 下界', '扣成本/笔', '累计%'],
    ));
  }
  rows.push(`<div class="muted" style="margin-top:8px">判定门槛：可判 n ≥ ${th.nEnough ?? 380} 条 且 跨 ≥ ${th.spanDays ?? 30} 天；命中率的 95%CI 用 Wilson 区间算。${v.codeVer ? `代码版本 ${v.codeVer}。` : ''}生成于 ${v.generatedAt ? stampFull(v.generatedAt) : '—'}。</div>`);
  return rows.join('');
}

// C3：结论卡一键复制（纯文本）与导出本期 PNG（canvas 离屏绘制，不依赖外部库）
function verdictPlainText(v) {
  if (!v) return '';
  const badge = VD_LABEL[v.state] || v.state;
  const horizonLabel = state.horizon === '1h' ? '小时线' : '日线';
  const when = v.targetTs
    ? `${horizonLabel} ${stampFull(v.targetTs)} UTC（北京 ${bjFull(v.targetTs)}）`
    : '';
  const out = [`BTC 预测台 · 本期结论（${badge}）`, v.title || '', when, ''];
  for (const l of v.lines || []) out.push(bjTimeText(String(l).replace(/\*\*/g, '')));
  out.push('');
  out.push(`详情：${location.origin}/forecast`);
  out.push(`本地统计实验，不构成投资建议 · ${v.generatedAt ? `${stampFull(v.generatedAt)} UTC` : ''}`);
  return out.join('\n');
}

async function copyVerdict() {
  const box = $('vdActionMsg');
  const v = state.verdict;
  if (!v) { if (box) box.textContent = '还没有结论可复制'; return; }
  const text = verdictPlainText(v);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (box) box.textContent = '已复制到剪贴板';
    setTimeout(() => { if (box && box.textContent === '已复制到剪贴板') box.textContent = ''; }, 2500);
  } catch (e) {
    if (box) box.textContent = `复制失败：${e.message}`;
  }
}

function exportVerdictPng() {
  const box = $('vdActionMsg');
  const v = state.verdict;
  if (!v) { if (box) box.textContent = '还没有结论可导出'; return; }
  const W = 1080, pad = 56, maxW = W - pad * 2;
  const font = (size, weight = '400') => `${weight} ${size}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
  const smallFont = font(20), badgeFont = font(22, '600'), titleFont = font(38, '700'), lineFont = font(26);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const wrap = (text, f, width) => {
    ctx.font = f;
    const out = []; let cur = '';
    for (const ch of String(text || '')) {
      if (cur && ctx.measureText(cur + ch).width > width) { out.push(cur); cur = ch; } else cur += ch;
    }
    if (cur) out.push(cur);
    return out.length ? out : [''];
  };
  const titleLines = wrap(v.title || VD_LABEL[v.state] || '', titleFont, maxW);
  const bodyLines = (v.lines || []).flatMap((l) => wrap(String(l).replace(/\*\*/g, ''), lineFont, maxW));
  const badgeY = pad + 52;
  const titleStart = badgeY + 64;
  const titleBottom = titleStart + titleLines.length * 50;
  const bodyStart = titleBottom + 30;
  const lineH = 44;
  const footTop = bodyStart + bodyLines.length * lineH + 20;
  const H = footTop + 130;
  canvas.width = W; canvas.height = H;
  ctx.fillStyle = '#faf7f0'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#9a3412'; ctx.fillRect(pad, pad, 84, 8);
  ctx.font = smallFont; ctx.fillStyle = '#6b6258';
  ctx.fillText('BTC 预测台 · 本期结论', pad, pad + 36);
  const badge = VD_LABEL[v.state] || v.state;
  ctx.font = badgeFont;
  const bw = Math.ceil(ctx.measureText(badge).width) + 30;
  const batchColor = v.state === 'ok' ? ['#eef6ee', '#1f5c23', '#b9d7ba']
    : v.state === 'unreliable' || v.state === 'missing' ? ['#fbefee', '#8e2420', '#e3bcb9']
      : ['#fdf6e9', '#8a5a12', '#e6cfa6'];
  ctx.fillStyle = batchColor[0];
  ctx.beginPath();
  const r = 12, x = pad, y = badgeY, w = bw, h = 40;
  ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = batchColor[2]; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.fillStyle = batchColor[1]; ctx.fillText(badge, x + 15, y + 28);
  const horizonLabel = state.horizon === '1h' ? '小时线' : '日线';
  const when = v.targetTs ? `${horizonLabel} · ${stampFull(v.targetTs)} UTC（北京 ${bjFull(v.targetTs)}）` : '';
  if (when) {
    ctx.font = smallFont; ctx.fillStyle = '#6b6258';
    const tw = ctx.measureText(when).width;
    ctx.fillText(when, W - pad - tw, y + 27);
  }
  ctx.font = titleFont; ctx.fillStyle = '#1f1b16';
  titleLines.forEach((t, i) => ctx.fillText(t, pad, titleStart + i * 50));
  ctx.strokeStyle = '#e2d8c6'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(pad, bodyStart - 16); ctx.lineTo(W - pad, bodyStart - 16); ctx.stroke();
  ctx.font = lineFont; ctx.fillStyle = '#2f2a24';
  bodyLines.forEach((t, i) => ctx.fillText(t, pad, bodyStart + i * lineH + 30));
  ctx.font = smallFont; ctx.fillStyle = '#8a8072';
  ctx.fillText(`生成于 ${v.generatedAt ? `${stampFull(v.generatedAt)} UTC` : '—'} · 本地统计实验，不构成投资建议`, pad, footTop + 34);
  ctx.fillStyle = '#9a3412';
  ctx.fillText(`http://localhost:${location.port || '80'}/forecast`, pad, footTop + 68);
  canvas.toBlob((blob) => {
    if (!blob) { if (box) box.textContent = '导出失败：浏览器不支持 canvas 导出'; return; }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `btc-verdict-${state.horizon}-${v.targetTs ? dayOf(v.targetTs) : 'latest'}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    if (box) {
      box.textContent = 'PNG 已导出';
      setTimeout(() => { if (box.textContent === 'PNG 已导出') box.textContent = ''; }, 2500);
    }
  }, 'image/png');
}

// L1-a 证据成熟度：一条进度条说清"离能下结论还差多少"，不用翻证据区
function renderMaturity(v) {
  const host = $('vdMaturity');
  if (!host) return;
  const m = v && v.evidence && v.evidence.maturity;
  if (!m) { host.innerHTML = ''; return; }
  const pctN = Math.min(100, Math.round((m.dirN / m.need) * 100));
  const done = m.ready;
  host.innerHTML = `<div>证据成熟度：<b>${m.dirN}/${m.need}</b> 条可判样本 · 跨 <b>${m.spanDays}/${m.spanNeed}</b> 天`
    + `　标尺：攒得最快的 ${esc(m.name)}</div>`
    + `<div class="barwrap${done ? ' done' : ''}"><i style="width:${Math.max(2, pctN)}%"></i></div>`
    + `<div class="mutedsm">${pctN}%　${
      done ? '样本量与跨度都已够判定线。'
        : `还差 ${Math.max(0, m.need - m.dirN)} 条：按调度节奏约 ${m.etaDays} 天`
          + (m.etaDaysReal && m.etaDaysReal > m.etaDays * 1.5 ? `；按最近实际节奏（${m.realPerDay} 条/天，休眠/关机不产样本）约 ${m.etaDaysReal} 天` : '')
    }</div>`;
}

// L1-b 大字免责：state 不是 ok 就把"不建议据此下注"摆在正文上方，别让人只记住 58%
function renderGuard(v) {
  const host = $('vdGuard');
  if (!host) return;
  if (!v) { host.style.display = 'none'; return; }
  const tone = v.state === 'ok' ? 'ok' : 'warn';
  const main = v.state === 'ok'
    ? '统计上已站住：仍不构成收益承诺'
    : '当前样本不足，不建议作为交易依据';
  const sub = v.state === 'ok'
    ? '区间下界高于同期瞎猜基线且扣成本为正；只用小仓位验证，别当保本收益。'
    : v.state === 'pending' ? '这一期还没收盘，等收线后再看结论。'
      : '页面上的命中率要跟同期"最优单边"（永远押涨/押跌里较高的那个）比，不是跟 50% 比；样本没到判定线前，只能当趋势看。';
  host.className = `vd-guard ${tone}`;
  host.style.display = '';
  host.innerHTML = `${esc(main)}<small>${esc(sub)}</small>`;
}

// L1-c 首屏第 4 格 KPI：把"比不做判断强多少"顶上来（命中率自己会骗人，超额不会）
// 及格线 = 同批"永远押同一边"的最好成绩（baseRate）。coin 只是这条基线的一个实现，
// 拿 coin 当分母会让"这段行情本来就是涨市"被读成"瞎猜也能中 61%"。
function paintEdgeKpi() {
  const box = $('kHit');
  const sub = $('kHitSub');
  if (!box || !sub) return false;
  const e = state.verdict && state.verdict.evidence && state.verdict.evidence.edge;
  const base = e && (e.baseRate ?? null);
  if (!e || base === null || base === undefined) {
    const got = (e && e.baseN) || 0;
    const need = 30;
    box.innerHTML = '<span class="badge warn">样本不足</span>';
    sub.textContent = `同批基线的方向时段只有 ${got}/${need} 个，超额命中暂不可比`;
    return true;
  }
  const top = (e.rows || [])[0];
  if (!top) { box.textContent = '—'; sub.textContent = `同批最优单边 ${base}%`; return true; }
  // 主数字用"全批及格线"口径，副标题同时给出排行表用的「vs全押涨」。
  // 两个口径必须一起出现：否则同一页会有两个数字都叫"超额命中"，读者只会觉得系统在自相矛盾。
  // 注意两者分母不同、方向不定：及格线用全批时段（55.6%），vs全押涨只用本方法表态的时段——
  // 如果它专挑涨市说话，本时段押涨率可能高到 61%，此时 vs全押涨 反而比主数字更难看。
  // 2026-12-31 实测：测字·天干 edge −3.7 / vsUpPt −9.3 / 自身时段押涨 61.1% / 全批 55.6%。
  const vsUp = top.vsUpPt;
  const hasVsUp = typeof vsUp === 'number';
  box.innerHTML = `<span class="${top.edge > 0 ? 'up' : 'down'}">${top.edge > 0 ? '+' : ''}${top.edge}</span><span class="mutedsm"> 点</span>`;
  sub.innerHTML = `${esc(top.name)} ${top.hitRate}% vs 及格线 ${base}%`
    + (hasVsUp
      ? `<br>全押涨口径 <span class="${vsUp > 0 ? 'up' : 'down'}">${vsUp > 0 ? '+' : ''}${vsUp} 点</span>`
      : '');
  return true;
}

function renderVerdict(v, hint) {
  const badge = $('vdState');
  if (!v) {
    state.verdict = null;
    renderStatusBar();
    renderMaturity(null); renderGuard(null); paintEdgeKpi();
    $('vdTitle').textContent = '取不到结论';
    $('vdLines').innerHTML = '<li class="muted">接口没有返回内容，稍后再试。</li>';
    badge.textContent = '—'; badge.className = 'vd-badge';
    return;
  }
  state.verdict = v;
  renderStatusBar();
  renderMaturity(v);
  renderGuard(v);
  paintEdgeKpi();
  vdSlot = v.targetTs || null;
  badge.textContent = VD_LABEL[v.state] || v.state;
  badge.className = `vd-badge ${VD_CLASS[v.state] || ''}`;
  $('vdTitle').textContent = v.title || '';
  // targetTs 是 K 线的开盘时间：小时线要说"哪一小时"，日线说"哪一天"。
  // 北京时间放在前面（人看的是它），UTC 用淡色括注（K 线按 UTC 切，两边都得能对上）
  const span = state.horizon === '1h'
    ? `该小时 <b>北京 ${bjFull(v.targetTs).slice(11, 16)}–${bjFull(v.targetTs + 3600e3).slice(11, 16)}</b>`
      + `<span class="mutedsm"> · UTC ${stampFull(v.targetTs).slice(11, 16)}–${stampFull(v.targetTs + 3600e3).slice(11, 16)}</span>`
    : (state.tz === 'utc'
      ? `该日 <b>${stampFull(v.targetTs).slice(0, 10)}（UTC 日，00:00 收）</b>`
        + `<span class="mutedsm"> ＝ 北京 ${bjFull(v.targetTs).slice(5, 16)} → ${bjFull(v.targetTs + 86400e3).slice(5, 16)}</span>`
      : `该日 <b>北京 ${bjFull(v.targetTs).slice(5, 16)} → ${bjFull(v.targetTs + 86400e3).slice(5, 16)}</b>`
        + `<span class="mutedsm"> ＝ UTC 日 ${stampFull(v.targetTs).slice(0, 10)}（08:00 北京时间收线）</span>`);
  $('vdTime').innerHTML = span;
  // 成熟度已经在上面用进度条说过了，正文里不重复（复制/导出的纯文本仍保留这句）
  $('vdLines').innerHTML = (v.lines || []).filter((l) => !/^证据成熟度：/.test(l)).map((l) => {
    // **不下结论** 这类加粗标记直接转成 <b>，其余转义
    // 后端文案里的 UTC 时刻统一改写成北京时间（看板默认北京，别让人自己减 8 小时）
    const html = bjTimeText(esc(l)).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    return `<li>${html}</li>`;
  }).join('');
  $('vdEvidence').innerHTML = vdEvidenceHtml(v);
  const h = $('vdHint');
  if (h) h.textContent = hint || '';
}

// 用户是不是正盯着"历史某一期"看：这时候自动刷新会把画面拉回最近一期，所以轮询要让路
let historyMode = false;
export const isViewingHistory = () => historyMode;

async function loadVerdict(query = '') {
  historyMode = !!query;
  fillHourSelect();
  try {
    const j = await api(`/api/fc/verdict?horizon=${state.horizon}${query}`);
    if (query) {
      // 指定了某一期：只显示它
      renderVerdict(j.cur, '正在看历史某一期，点"回到当前"回到最近一期。');
      return;
    }
    // 默认：主文显示最近一期已结算结论；当前这一期若还没收盘，用 hint 提示
    const last = j.last || j.cur;
    const cur = j.cur;
    let hint = '';
    if (cur && last && cur.targetTs !== last.targetTs) {
      hint = cur.state === 'pending'
        ? `当前这一期（北京 ${bjFull(cur.targetTs)} 收盘）还在走：${(cur.evidence?.pre?.total) ?? 0} 条预测已下，到点后自动出结论。`
        : `当前这一期：${cur.title}`;
    }
    renderVerdict(last, hint);
  } catch (e) {
    renderVerdict(null);
    $('vdHint').textContent = `结论接口失败：${e.message}`;
  }
}

const stampFull = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};

export {
  renderStatusBar, fmtUtcTs, settlementLineHtml, stampFull,
  VD_LABEL, VD_CLASS, fillHourSelect, vdEvidenceHtml,
  verdictPlainText, copyVerdict, exportVerdictPng, renderVerdict, loadVerdict,
  renderMaturity, renderGuard, paintEdgeKpi,
};

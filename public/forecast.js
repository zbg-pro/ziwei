// /forecast 页面：一个"预测 vs 实际"看板。纯手写 SVG，不引任何库（离线可用）。
// 业务主线：今天怎么看 → 逐期谁对谁错 → 长期谁靠谱 → 原始明细/运维。
import {
  $, METHODS, BASELINES, MARKET, M, CAT_LABEL, DASH, dashOf, ALL_IDS,
  state, fmt, signed, cls, arrow, pad2, dayOf, hourOf, stampOf, tzTag, daySpan, esc, BJ_OFF,
  api, msg, table, TIPS, tp, whyOf, downloadCsv, utcText, bjText, bjFull,
} from './forecast/core.js';
import { renderRank } from './forecast/views/rank.js';
import {
  renderStatusBar, settlementLineHtml, loadVerdict, copyVerdict, exportVerdictPng, paintEdgeKpi, isViewingHistory,
} from './forecast/views/verdict.js';

// ============================================================
//  SVG 图表：全部手写，绝对像素坐标 = viewBox 坐标，方便悬停定位
// ============================================================
const SVGNS = 'http://www.w3.org/2000/svg';

// 主图：实际涨跌柱 + 各方法预测线
function drawCombo(hostId, series, selected) {
  const host = $(hostId);
  const pts = series.timeline;
  if (!pts || pts.length < 2) {
    host.innerHTML = `<div class="muted">已结算时段不足 2 个，暂时画不出对比图（可在上方勾选“含回填模拟”看历史仿真）。</div>`;
    return;
  }
  const W = 1080, H = 300, padL = 46, padR = 16, padT = 14, padB = 26;
  const n = pts.length;
  const x = (i) => padL + (i * (W - padL - padR)) / Math.max(1, n - 1);

  const values = [];
  for (const id of selected) for (const p of series.byModel[id] || []) if (p && p.pred !== null) values.push(p.pred);
  for (const a of series.actual) if (a !== null) values.push(a);
  let min = Math.min(0, ...values), max = Math.max(0, ...values);
  if (max - min < 1e-6) { max = 1; min = -1; }
  const range = max - min;
  const y = (v) => padT + ((max - v) / range) * (H - padT - padB);
  const bw = Math.max(2, Math.min(16, (W - padL - padR) / n * 0.6));

  // 网格 + y 轴：刻度取 1/2/2.5/5×10^n 的整数步长，并强制把 0 标出来（盈亏分界，不能用 0.4% 这种刻度糊过去）
  const rawStep = range / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(rawStep, 1e-6))));
  const stepV = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((v) => v >= rawStep - 1e-9) || rawStep;
  const marks = [];
  for (let v = Math.ceil(min / stepV) * stepV; v <= max + 1e-9; v += stepV) marks.push(Math.round(v * 1000) / 1000);
  if (!marks.includes(0)) marks.push(0);
  marks.sort((a, b) => a - b);
  let grid = '';
  for (const v of marks) {
    const zero = v === 0;
    grid += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" stroke="${zero ? '#8a7a5c' : '#efe6d6'}" ${zero ? 'stroke-width="1.2"' : ''} />`
      + `<text x="${padL - 6}" y="${y(v) + 3}" font-size="10" fill="${zero ? '#6b5c47' : '#9b9184'}" text-anchor="end">${v > 0 ? '+' : ''}${fmt(v, stepV < 0.1 ? 2 : 1)}%</text>`;
  }
  // 实际柱
  let bars = '';
  series.actual.forEach((v, i) => {
    if (v === null) return;
    const y0 = y(0), y1 = y(v);
    const top = Math.min(y0, y1), h = Math.max(1.5, Math.abs(y1 - y0));
    bars += `<rect x="${x(i) - bw / 2}" y="${top}" width="${bw}" height="${h}" rx="1.5"
      fill="${v >= 0 ? '#2f7d32' : '#a8201a'}" opacity="0.75" />`;
  });
  // 预测线（断点分段）
  let lines = '';
  for (const id of selected) {
    const arr = series.byModel[id] || [];
    const color = M[id].color;
    const segs = []; let cur = [];
    arr.forEach((p, i) => {
      if (!p || p.pred === null) { if (cur.length) segs.push(cur); cur = []; }
      else cur.push(`${x(i)},${y(p.pred)}`);
    });
    if (cur.length) segs.push(cur);
    const da = dashOf(id) ? ` stroke-dasharray="${dashOf(id)}"` : '';
    const sw = selected.length <= 3 ? 2.2 : 1.7;
    lines += segs.map((c) => `<polyline points="${c.join(' ')}" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linejoin="round"${da} />`).join('');
  }
  // x 轴标签
  const tickIdx = [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor(3 * n / 4), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  const xlab = tickIdx.map((i) => `<text x="${x(i)}" y="${H - 8}" font-size="10" fill="#9b9184" text-anchor="middle">${stampOf(pts[i])}</text>`).join('');
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${grid}${bars}${lines}${xlab}</svg>`;
  attachHover(host, pts, selected, series.actual, series);
}

// 累计命中率折线（0-100%）
function drawCum(hostId, series, selected) {
  const host = $(hostId);
  const pts = series.timeline;
  if (!pts || pts.length < 2) { host.innerHTML = `<div class="muted">数据不足，暂时画不出。</div>`; return; }
  const W = 1080, H = 210, padL = 46, padR = 16, padT = 12, padB = 24;
  const n = pts.length;
  const x = (i) => padL + (i * (W - padL - padR)) / Math.max(1, n - 1);
  const y = (v) => padT + ((100 - v) / 100) * (H - padT - padB);
  let grid = '';
  for (const v of [0, 25, 50, 75, 100]) {
    grid += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" stroke="${v === 50 ? '#c9b48d' : '#efe6d6'}" ${v === 50 ? 'stroke-dasharray="4 4"' : ''} />`
      + `<text x="${padL - 6}" y="${y(v) + 3}" font-size="10" fill="#9b9184" text-anchor="end">${v}%</text>`;
  }
  let lines = '';
  for (const id of selected) {
    const arr = series.byModel[id] || [];
    const color = M[id].color;
    const segs = []; let cur = [];
    arr.forEach((p, i) => {
      if (!p || p.cumHitRate === null) { if (cur.length) segs.push(cur); cur = []; }
      else cur.push(`${x(i)},${y(p.cumHitRate)}`);
    });
    if (cur.length) segs.push(cur);
    const da2 = dashOf(id) ? ` stroke-dasharray="${dashOf(id)}"` : '';
    const sw2 = selected.length <= 3 ? 2.4 : 1.7;
    lines += segs.map((c) => `<polyline points="${c.join(' ')}" fill="none" stroke="${color}" stroke-width="${sw2}" stroke-linejoin="round"${da2} />`).join('');
  }
  const tickIdx = [0, Math.floor(n / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  const xlab = tickIdx.map((i) => `<text x="${x(i)}" y="${H - 8}" font-size="10" fill="#9b9184" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}">${stampOf(pts[i])}</text>`).join('');
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${grid}${lines}${xlab}</svg>`;
  attachCumHover(host, pts, selected, series);
}

// 累计命中率图悬停：竖线定位时段 + 浮层列出各方法该时点的累计命中率
function attachCumHover(host, pts, selected, series) {
  const svg = host.querySelector('svg');
  if (!svg) return;
  let tip = host.querySelector('.fc-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'fc-tip'; host.appendChild(tip); }
  const W = 1080, padL = 46, padR = 16, n = pts.length;
  const step = (W - padL - padR) / Math.max(1, n - 1);
  const vbH = 210;
  const guide = document.createElementNS(SVGNS, 'line');
  guide.setAttribute('stroke', '#b9a68a'); guide.setAttribute('stroke-width', '1'); guide.setAttribute('stroke-dasharray', '3 3');
  guide.setAttribute('y1', 12); guide.setAttribute('y2', vbH - 24); guide.style.display = 'none';
  svg.appendChild(guide);

  svg.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const vx = ((e.clientX - r.left) / r.width) * W;
    let i = Math.round((vx - padL) / step);
    i = Math.max(0, Math.min(n - 1, i));
    const rows = selected.map((id) => {
      const p = (series.byModel[id] || [])[i];
      const v = p && p.cumHitRate !== null ? `${p.cumHitRate.toFixed(1)}%` : '—';
      const col = p && p.cumHitRate !== null ? (p.cumHitRate >= 50 ? '#2f7d32' : '#a8201a') : '#9b9184';
      return `<div><span style="color:${M[id].color}">━</span> ${M[id].name} <b style="color:${col}">${v}</b></div>`;
    });
    tip.innerHTML = `<div style="color:#8a7d6a;margin-bottom:2px">截至 ${stampOf(pts[i])} ${tzTag()}</div>${rows.join('')}`;
    tip.style.display = 'block';
    const gx = padL + i * step;
    guide.setAttribute('x1', gx); guide.setAttribute('x2', gx); guide.style.display = '';
    const x = e.clientX - r.left, y = e.clientY - r.top;
    tip.style.left = `${Math.min(x + 14, r.width - 190)}px`;
    tip.style.top = `${Math.max(0, y - 10)}px`;
  });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; guide.style.display = 'none'; });
}

// 逐期对错热力图
function drawHeat(hostId, series, ids) {
  const host = $(hostId);
  const pts = series.timeline;
  if (!pts || !pts.length || !ids.length) { host.innerHTML = `<div class="muted">暂无数据。</div>`; return; }
  const rowH = 22, labelW = 92, rightW = 64, padT = 8, padB = 22;
  const W = 1080, plotW = W - labelW - rightW;
  const cellW = Math.max(3, plotW / pts.length);
  const H = padT + ids.length * rowH + padB;

  let svg = '';
  ids.forEach((id, r) => {
    const arr = series.byModel[id] || [];
    const cy = padT + r * rowH;
    svg += `<text x="${labelW - 8}" y="${cy + rowH / 2 + 4}" font-size="11" fill="#4a4239" text-anchor="end">${M[id].name}</text>`;
    arr.forEach((p, i) => {
      if (!p) return;
      let color = '#eee5d5';
      if (p.hit === 1) color = '#2f7d32';
      else if (p.hit === 0) color = '#c8463f';
      else if (p.actual !== null) color = '#cdbfa6'; // 平盘
      const cx = labelW + i * cellW;
      const tipTxt = `${M[id].name} · ${stampOf(p.ts)}<br>方向：<b>${p.hit === 1 ? '猜对' : p.hit === 0 ? '猜错' : '弃权/平盘/未结'}</b>`
        + (p.pred !== null ? `<br>预测 ${signed(p.pred)}` : '')
        + (p.actual !== null ? `<br>实际 ${signed(p.actual)}` : '');
      svg += `<rect x="${cx + 0.5}" y="${cy + 3}" width="${Math.max(1, cellW - 1)}" height="${rowH - 6}" rx="1.5" fill="${color}" data-tip="${esc(tipTxt)}"></rect>`;
    });
    // 右列命中率
    const dirN = arr.filter((p) => p && p.hit !== null).length;
    const hit = arr.filter((p) => p && p.hit === 1).length;
    const rate = dirN ? (hit / dirN * 100) : null;
    svg += `<text x="${W - rightW + 10}" y="${cy + rowH / 2 + 4}" font-size="11" fill="${rate >= 50 ? '#2f7d32' : rate !== null ? '#a8201a' : '#9b9184'}" text-anchor="start" data-tip="${esc(`${M[id].name}：这段区间方向命中率 ${rate === null ? '—' : rate.toFixed(1) + '%'}（分母＝给了方向的 ${dirN} 段，弃权/平盘不计）`)}">${rate === null ? '—' : rate.toFixed(0) + '%'}</text>`;
  });
  svg += `<text x="${labelW + plotW / 2}" y="${H - 6}" font-size="10" fill="#9b9184" text-anchor="middle">${stampOf(pts[0])} → ${stampOf(pts[pts.length - 1])}（共 ${pts.length} 段 · ${tzTag()}）</text>`;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${svg}</svg>`;
}

// 主图悬停
function attachHover(host, pts, selected, actual, series) {
  const svg = host.querySelector('svg');
  if (!svg) return;
  let tip = host.querySelector('.fc-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'fc-tip'; host.appendChild(tip); }
  const W = 1080, padL = 46, padR = 16;
  const n = pts.length;
  const step = (W - padL - padR) / Math.max(1, n - 1);
  const vbH = 300;
  const guide = document.createElementNS(SVGNS, 'line');
  guide.setAttribute('stroke', '#b9a68a'); guide.setAttribute('stroke-width', '1'); guide.setAttribute('stroke-dasharray', '3 3');
  guide.setAttribute('y1', 14); guide.setAttribute('y2', vbH - 26); guide.style.display = 'none';
  svg.appendChild(guide);

  svg.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const vx = ((e.clientX - r.left) / r.width) * W;
    let i = Math.round((vx - padL) / step);
    i = Math.max(0, Math.min(n - 1, i));
    const rows = [];
    if (actual[i] !== null && actual[i] !== undefined) rows.push(`<div><span style="color:#8a7d6a">▮</span> 实际 <b>${signed(actual[i])}</b></div>`);
    for (const id of selected) {
      const p = (series.byModel[id] || [])[i];
      if (!p) continue;
      rows.push(`<div><span style="color:${M[id].color}">━</span> ${M[id].name} ${p.pred === null ? '—' : signed(p.pred)}${p.hit === 1 ? ' <span style="color:#2f7d32">✓</span>' : p.hit === 0 ? ' <span style="color:#a8201a">✗</span>' : ''}</div>`);
    }
    tip.innerHTML = `<div style="color:#8a7d6a;margin-bottom:2px">${stampOf(pts[i])} ${tzTag()}</div>${rows.join('')}`;
    tip.style.display = 'block';
    const gx = padL + i * step;
    guide.setAttribute('x1', gx); guide.setAttribute('x2', gx); guide.style.display = '';
    const x = e.clientX - r.left, y = e.clientY - r.top;
    tip.style.left = `${Math.min(x + 14, r.width - 190)}px`;
    tip.style.top = `${Math.max(0, y - 10)}px`;
  });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; guide.style.display = 'none'; });
}

// ============================================================
//  数据加载
// ============================================================
async function loadSeries() {
  // 一次拿所有方法在当前周期/窗口下的序列，前端复用
  const reqs = ALL_IDS.map((id) => api(`/api/fc/series?horizon=${state.horizon}&window=${state.window}&model=${id}&scope=${state.scope}&ver=${state.ver}`));
  const lists = await Promise.all(reqs);
  const byModel = {}; const tsSet = new Set();
  ALL_IDS.forEach((id, k) => {
    byModel[id] = lists[k];
    lists[k].forEach((p) => tsSet.add(p.ts));
  });
  const timeline = [...tsSet].sort((a, b) => a - b);
  // 对齐到 timeline（空位补 null）
  const aligned = {};
  for (const id of ALL_IDS) {
    const map = new Map(byModel[id].map((p) => [p.ts, p]));
    aligned[id] = timeline.map((ts) => map.get(ts) || null);
  }
  // 实际涨跌：任一方法同一 ts 都相同，取首个非空（按索引对齐，避免 indexOf 的 O(n²)）
  const actual = timeline.map((_, i) => {
    for (const id of ALL_IDS) { const p = aligned[id][i]; if (p && p.actual !== null) return p.actual; }
    return null;
  });
  state.data = { timeline, byModel: aligned, actual };
  return state.data;
}

// ============================================================
//  渲染各区块
// ============================================================
function renderChips() {
  const host = $('comboChips');
  host.innerHTML = METHODS.map((m) => {
    const on = state.selected.includes(m.id);
    return `<span class="chip${on ? ' on' : ''}" data-id="${m.id}" style="${on ? `background:${m.color}` : ''}">
      <span class="dot" style="background:${on ? '#fff' : m.color}"></span>${m.name}</span>`;
  }).join('');
  host.querySelectorAll('.chip').forEach((el) => el.addEventListener('click', () => {
    const id = el.dataset.id;
    if (state.selected.includes(id)) state.selected = state.selected.filter((x) => x !== id);
    else state.selected = [...state.selected, id];
    renderChips();
    renderCharts();
  }));
}


// ---------- 图例：点一下隐藏/显示这条线（记到 localStorage） ----------
function saveSel() { try { localStorage.setItem('fcSel', JSON.stringify(state.selected)); } catch {} }
function legendMarkup(ids, extraHtml = '') {
  return METHODS.map((m) => {
    const on = ids.includes(m.id);
    return `<span class="lg${on ? '' : ' off'}" data-id="${m.id}" data-tip="点击${on ? '隐藏' : '显示'}「${esc(m.name)}」这条线（只影响图表，不影响成绩单）">`
      + `<i class="sw" style="background:${m.color};${dashOf(m.id) ? `background-image:repeating-linear-gradient(90deg,${m.color} 0 4px,transparent 4px 7px)` : ''}"></i>${m.name}</span>`;
  }).join('') + extraHtml
    + `<span class="lgops">`
    + `<button data-op="all">全选</button><button data-op="none">全不选</button><button data-op="top5">只看前 5</button>`
    + `</span>`;
}
function wireLegend(host) {
  if (!host) return;
  host.querySelectorAll('.lg[data-id]').forEach((el) => el.addEventListener('click', () => {
    const id = el.dataset.id;
    state.selected = state.selected.includes(id) ? state.selected.filter((x) => x !== id) : [...state.selected, id];
    saveSel(); renderChips(); renderCharts();
  }));
  host.querySelectorAll('.lgops button').forEach((b) => b.addEventListener('click', () => {
    const op = b.dataset.op;
    if (op === 'all') state.selected = METHODS.map((m) => m.id);
    else if (op === 'none') state.selected = [];
    else state.selected = state.rankTop || state.selected;   // 前 5：用最近一次排行的前 5 名
    saveSel(); renderChips(); renderCharts();
  }));
}

function renderCharts() {
  if (!state.data) return;
  const s = state.data;
  // 芯片选择同时作用于三张图；没选时：主图/命中率只看组合，净值图默认摆出几条最常表态的对照
  const sel = state.selected;
  const selCum = sel;
  const selEq = sel;
  drawCombo('comboChart', s, sel);
  drawCum('cumChart', s, selCum);
  drawHeat('heatChart', s, ALL_IDS);
  drawEquity('eqChart', s, selEq);
  // 散点/残差一次最多看 6 条，超过就没法分辨颜色了
  drawScatter('scatterChart', s, sel.slice(0, 6));
  drawResid('residChart', s, sel.slice(0, 6));
  const scopeText = state.scope === 'live' ? '仅赛前预测' : state.scope === 'rerun' ? '含事后补算' : '含模拟';
  $('comboNote').textContent = `${s.timeline.length} 个时段 · ${scopeText}`;
  $('cumNote').textContent = `${selCum.length} 条方法 · ${scopeText} · 虚线为 50%`;
  const cl = $('cumLegend');
  if (cl) {
    cl.innerHTML = legendMarkup(selCum, `<span class="lgstatic"><i class="sw" style="background:#c9b48d"></i>50% 抛硬币线</span>`);
    wireLegend(cl);
  }
  const cml = $('comboLegend');
  if (cml) {
    cml.innerHTML = `<span class="lgstatic"><i class="sw" style="background:#2f7d32"></i>真实上涨（柱）</span>`
      + `<span class="lgstatic"><i class="sw" style="background:#a8201a"></i>真实下跌（柱）</span>`
      + legendMarkup(sel, `<span class="lgstatic" style="color:#9b9184">虚线=基线 · 实线=统计 · 点线=术数</span>`);
    wireLegend(cml);
  }
}

// ============================================================
//  ④-b 散点 + 残差（L3）：命中率只管方向，这里管幅度
// ============================================================
function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const n = raw / p;
  const m = n < 1.5 ? 1 : n < 2.25 ? 2 : n < 3.5 ? 2.5 : n < 7.5 ? 5 : 10;
  return m * p;
}

function scatterPairs(s, ids) {
  const out = [];
  for (const id of ids) {
    const arr = s.byModel[id] || [];
    arr.forEach((p, i) => {
      if (p && p.pred !== null && p.pred !== undefined && s.actual[i] !== null && s.actual[i] !== undefined) {
        out.push({ x: p.pred, y: s.actual[i], id });
      }
    });
  }
  return out;
}

function drawScatter(hostId, s, ids) {
  const host = $(hostId);
  if (!host) return;
  const pts = scatterPairs(s, ids);
  const note = $('scatterNote'); const foot = $('scatterFoot');
  if (pts.length < 3) {
    host.innerHTML = `<div class="muted">已结算的"预测 × 实际"样本只有 ${pts.length} 个，画不出散点（至少要 3 个）。</div>`;
    if (note) note.textContent = '';
    if (foot) foot.textContent = '';
    return;
  }
  const W = 560, H = 330, padL = 46, padR = 16, padT = 14, padB = 46;
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  let lo0 = Math.min(0, ...xs, ...ys), hi0 = Math.max(0, ...xs, ...ys);
  if (hi0 - lo0 < 1e-6) { hi0 = 1; lo0 = -1; }
  const stepV = niceStep((hi0 - lo0) / 4);
  const lo = Math.floor(lo0 / stepV) * stepV, hi = Math.ceil(hi0 / stepV) * stepV;
  const X = (v) => padL + ((v - lo) / (hi - lo)) * (W - padL - padR);
  const Y = (v) => H - padB - ((v - lo) / (hi - lo)) * (H - padT - padB);

  // 网格：整齐刻度 + 0 轴
  let grid = '';
  for (let v = lo; v <= hi + stepV / 2; v += stepV) {
    grid += `<line x1="${padL}" y1="${Y(v)}" x2="${W - padR}" y2="${Y(v)}" stroke="#e8e0d0" stroke-width="1" />`
      + `<text x="${padL - 6}" y="${Y(v) + 3}" font-size="10" fill="#9b9184" text-anchor="end">${fmt(v, 1)}</text>`
      + `<line x1="${X(v)}" y1="${padT}" x2="${X(v)}" y2="${H - padB}" stroke="#f0e9da" stroke-width="1" />`
      + `<text x="${X(v)}" y="${H - padB + 14}" font-size="10" fill="#9b9184" text-anchor="middle">${fmt(v, 1)}</text>`;
  }
  grid += `<text x="${(padL + W - padR) / 2}" y="${H - 8}" font-size="10.5" fill="#8a8072" text-anchor="middle">横轴：它预测的涨跌%（负=看跌）</text>`;
  grid += `<text x="12" y="${(padT + H - padB) / 2}" font-size="10.5" fill="#8a8072" text-anchor="middle" transform="rotate(-90 12 ${(padT + H - padB) / 2})">纵轴：真实涨跌%</text>`;
  grid += `<line x1="${X(0)}" y1="${padT}" x2="${X(0)}" y2="${H - padB}" stroke="#cfc4ae" stroke-width="1.2" />`;
  grid += `<line x1="${padL}" y1="${Y(0)}" x2="${W - padR}" y2="${Y(0)}" stroke="#cfc4ae" stroke-width="1.2" />`;
  // 45° 参考线：预测＝实际（完美预测都在线上）
  grid += `<line x1="${X(lo)}" y1="${Y(lo)}" x2="${X(hi)}" y2="${Y(hi)}" stroke="#8a7a5c" stroke-width="1.3" stroke-dasharray="5 4" />`;
  grid += `<text x="${W - padR - 4}" y="${Y(hi) + 14}" font-size="10" fill="#8a7a5c" text-anchor="end">45° 完美线</text>`;

  const dots = pts.map((p) => {
    const c = (M[p.id] || {}).color || '#888';
    return `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="3" fill="${c}" fill-opacity="0.62" stroke="none" />`;
  }).join('');

  // 相关系数 + 平均偏差：图下方一句话说清"偏哪边"
  const n = pts.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  const cov = pts.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0);
  const sx = Math.sqrt(pts.reduce((a, p) => a + (p.x - mx) ** 2, 0));
  const sy = Math.sqrt(pts.reduce((a, p) => a + (p.y - my) ** 2, 0));
  const r = sx > 0 && sy > 0 ? cov / (sx * sy) : null;
  const bias = my - mx;   // 实际 − 预测 的均值：>0 说明它低估
  // 预测幅度是不是"永远一点点"：90 分位绝对值 vs 实际幅度的 90 分位
  const q90 = (arr) => { const a = [...arr].sort((p, q) => p - q); return a[Math.min(a.length - 1, Math.floor(a.length * 0.9))]; };
  const tight = q90(xs.map(Math.abs));
  const actMax = q90(ys.map(Math.abs));
  const tightPct = Math.round((xs.filter((v) => Math.abs(v) <= tight + 1e-9).length / n) * 100);
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${grid}${dots}</svg>`;
  if (note) note.textContent = `${n} 个已结算点 · ${ids.length} 条方法`;
  if (foot) {
    foot.textContent = `相关系数 r = ${r === null ? '—' : fmt(r, 2)}（0 附近＝幅度预测基本没用，1＝完全踩准）；`
      + `平均偏差 ${signed(bias)}（${Math.abs(bias) < 0.02 ? '基本不偏' : bias > 0 ? '整体低估，它偏保守' : '整体高估，它偏乐观'}）。`
      + (tight
        ? `　注意：它给的幅度全挤在 ±${fmt(tight, 1)}% 以内（占 ${tightPct}% 的期数），而真实涨跌常到 ±${fmt(actMax, 1)}%，所以点云看着像一条竖条——这本身就是"幅度预测几乎没信息量"的证据，比看命中率更直接。`
        : '');
  }
}

function drawResid(hostId, s, ids) {
  const host = $(hostId);
  if (!host) return;
  const res = scatterPairs(s, ids).map((p) => p.y - p.x);
  const note = $('residNote'); const foot = $('residFoot');
  if (res.length < 5) {
    host.innerHTML = `<div class="muted">样本只有 ${res.length} 个，看不清分布（至少要 5 个）。</div>`;
    if (note) note.textContent = '';
    if (foot) foot.textContent = '';
    return;
  }
  const W = 560, H = 260, padL = 42, padR = 16, padT = 14, padB = 34;
  const maxAbs = Math.max(...res.map(Math.abs), 0.2);
  const bins = 13;
  const step = (2 * maxAbs) / bins;
  const counts = new Array(bins).fill(0);
  res.forEach((v) => {
    const i = Math.min(bins - 1, Math.max(0, Math.floor((v + maxAbs) / step)));
    counts[i]++;
  });
  const maxC = Math.max(...counts, 1);
  const bw = (W - padL - padR) / bins;
  let bars = '';
  counts.forEach((c, i) => {
    const h = (c / maxC) * (H - padT - padB);
    const x = padL + i * bw;
    const mid = -maxAbs + step * (i + 0.5);
    bars += `<rect x="${x + 1}" y="${H - padB - h}" width="${Math.max(1, bw - 2)}" height="${h}" fill="${mid < 0 ? '#c08a7a' : '#7fa07a'}" fill-opacity="0.85" />`;
    if (c) bars += `<text x="${x + bw / 2}" y="${H - padB - h - 3}" font-size="9.5" fill="#9b9184" text-anchor="middle">${c}</text>`;
  });
  const zx = padL + ((0 + maxAbs) / (2 * maxAbs)) * (W - padL - padR);
  bars += `<line x1="${zx}" y1="${padT}" x2="${zx}" y2="${H - padB}" stroke="#8a7a5c" stroke-width="1.3" stroke-dasharray="4 3" />`;
  // 0 的说明放在底部刻度行中间，别压在柱子上
  bars += `<text x="${zx}" y="${H - 8}" font-size="10" fill="#8a7a5c" text-anchor="middle">0＝不多不少</text>`;
  bars += `<text x="${padL}" y="${H - 8}" font-size="10" fill="#9b9184">${fmt(-maxAbs, 1)}（猜多了）</text>`;
  bars += `<text x="${W - padR}" y="${H - 8}" font-size="10" fill="#9b9184" text-anchor="end">${fmt(maxAbs, 1)}（猜少了）</text>`;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${bars}</svg>`;

  const sorted = [...res].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  const sum = res.reduce((a, b) => a + b, 0);
  const mae = sum / res.length;
  if (note) note.textContent = `${res.length} 个已结算点`;
  if (foot) {
    foot.textContent = `中位误差 ${signed(med)}、平均误差 ${signed(mae)}、最大的两次 ${signed(sorted[0])} 和 ${signed(sorted[sorted.length - 1])}；`
      + `落在 0 附近（±0.2 内）的 ${res.filter((v) => Math.abs(v) <= 0.2).length}/${res.length} 期。`;
  }
}

// 成本口径切换：0.1 乐观 / 0.2 真实 taker / 0.3 保守；三档都额外扣 0.05% 往返滑点
function renderCostChips() {
  const host = $('eqCostChips');
  if (!host) return;
  const opts = [
    [0.1, '手续费 0.1%（乐观）', '仅往返手续费 0.1% + 0.05% 往返滑点，是最宽松的一档'],
    [0.2, '手续费 0.2%（taker）', '现货吃单双边手续费量级 + 0.05% 往返滑点，判断"能不能真做"主要看这一档'],
    [0.3, '手续费 0.3%（保守）', '更高成本压力测试 + 0.05% 往返滑点，最保守的一档'],
  ];
  host.innerHTML = opts.map(([v, t, tip]) => `<button class="chip${Math.abs(state.cost - v) < 1e-9 ? ' on' : ''}" data-cost="${v}" title="${tip}">${t}</button>`).join('');
  host.querySelectorAll('button[data-cost]').forEach((b) => b.addEventListener('click', () => {
    state.cost = Number(b.dataset.cost);
    renderCostChips();
    renderCharts();
    renderLedger();
  }));
}

// 纸面账本：回撤 / 连亏 / 盈亏比 / 三档成本
function renderLedger() {
  const host = $('ldgTable');
  if (!host) return;
  const st = state.stats;
  if (!st || !st.models) { host.innerHTML = '<div class="muted">还没有成绩单。</div>'; return; }
  const list = st.models.filter((m) => m.bets > 0).sort((a, b) => (b.netSum ?? -1e9) - (a.netSum ?? -1e9));
  if (!list.length) {
    host.innerHTML = '<div class="muted">这个窗口里没有"给出方向并已结算"的下注，账本画不出来（全都弃权了）。</div>';
    $('ldgNote').textContent = '';
    return;
  }
  const rows = list.map((m) => {
    const meta = M[m.model] || { name: m.model, color: '#888' };
    const sw = (c) => (m.costSweep || []).find((x) => Math.abs(x.cost - c) < 1e-9);
    const cell = (c) => {
      const x = sw(c);
      if (!x || x.sum === null || x.sum === undefined) return '<span class="mutedsm">—</span>';
      const on = Math.abs(c - state.cost) < 1e-9;
      return `<span class="${x.sum > 0 ? 'up' : 'down'}"${on ? ' style="font-weight:700"' : ''}>${x.sum > 0 ? '+' : ''}${fmt(x.sum, 1)}%</span>`;
    };
    return [
      `<span style="color:${meta.color}">●</span> ${meta.name}`,
      String(m.bets),
      cell(0.1), cell(0.2), cell(0.3),
      m.maxDD === null || m.maxDD === undefined ? '—' : `<span class="down">−${fmt(m.maxDD, 1)}%</span>`,
      m.streakLoss === null || m.streakLoss === undefined ? '—' : `${m.streakLoss} 笔`,
      m.pf === null || m.pf === undefined ? '<span class="mutedsm">—</span>' : `<span class="${m.pf > 1 ? 'up' : 'down'}">${fmt(m.pf, 2)}</span>`,
      m.netWinRate === null ? '—' : `${fmt(m.netWinRate, 0)}%`,
    ];
  });
  host.innerHTML = table(rows, ['方法', '下注笔数', '累计@费0.1%+滑', '累计@费0.2%+滑', '累计@费0.3%+滑', '最大回撤', '最长连亏', '盈亏比', '扣费后胜率']);
  const pos = list.filter((m) => m.netSum !== null && m.netSum > 0).length;
  const posReal = list.filter((m) => m.netSum02 !== null && m.netSum02 !== undefined && m.netSum02 > 0).length;
  $('ldgNote').textContent = `${list.length} 条有下注（含抛硬币等对照） · 手续费 0.1%+滑点 0.05% 后 ${pos} 条为正，手续费 0.2%+滑点 0.05% 后 ${posReal} 条为正`;

  // 一句话结论：全部由当前数据算出来；数据不够就直说不够，不硬编一句好听的话。
  // "正经方法"＝baseline 之外（抛硬币/全押涨跌/naive 这些不含信息量，不能算本事）。
  const nm = (m) => (M[m] || {}).name || m;
  const real = list.filter((m) => m.tier !== 'baseline' && m.netSum02 !== null && m.netSum02 !== undefined);
  const up = real.filter((m) => m.netSum02 > 0).sort((a, b) => b.netSum02 - a.netSum02);
  const big = up.filter((m) => (m.bets || 0) >= 30);      // 30 笔以下的正收益基本是噪声
  const byNet = [...real].sort((a, b) => b.netSum02 - a.netSum02);
  const best = byNet[0];
  const worst = byNet[byNet.length - 1];
  const coin = list.find((m) => m.model === 'coin');
  const up0 = list.find((m) => m.model === 'alwaysUp');
  const nMax = real.reduce((a, m) => Math.max(a, m.bets || 0), 0);
  const parts = [];
  if (!real.length || nMax === 0) {
    parts.push('这个窗口里正经方法一笔都没下注，账本暂时算不出结论。');
  } else if (big.length) {
    parts.push(`手续费 0.2%+滑点 0.05% 下，<b>${big.length} 条</b>方法扣费后仍为正：${big.slice(0, 3).map((m) => `${nm(m.model)} ${m.netSum02 > 0 ? '+' : ''}${fmt(m.netSum02, 1)}%（${m.bets} 笔）`).join('、')}。`);
  } else if (up.length) {
    // 有正的，但每一条都笔数太少 → 只能说"看着像赚，其实是运气"
    parts.push(`手续费 0.2%+滑点 0.05% 下，${real.length} 条正经方法里只有 ${up.length} 条勉强为正：`
      + `${up.slice(0, 2).map((m) => `${nm(m.model)} +${fmt(m.netSum02, 2)}%（${m.bets} 笔）`).join('、')}，`
      + (real.length > up.length
        ? `笔数这么少属于运气；其余 <b>${real.length - up.length} 条</b>扣费后都是亏的（最差 ${nm(worst.model)} ${fmt(worst.netSum02, 1)}%）。`
        : '笔数这么少属于运气。'));
  } else {
    parts.push(`手续费 0.2%+滑点 0.05% 下，<b>${real.length} 条正经方法全部为负</b>（最好的 ${nm(best.model)} 也亏 ${fmt(best.netSum02, 1)}%，${best.bets} 笔）。`);
  }
  if (up.length && !big.length) {
    parts.push('也就是说：<b>目前没有任何一条方法证明自己能在真实手续费后赚钱</b>。');
  }
  if (best && best.maxDD !== null && best.maxDD !== undefined && (best.bets || 0) >= 30) {
    parts.push(`成绩最好的 ${nm(best.model)} 中途最大回撤 <b>−${fmt(best.maxDD, 1)}%</b>、最长连亏 <b>${best.streakLoss ?? '—'} 笔</b>——这个波动不是普通人扛得住的。`);
  }
  if (coin && coin.netSum02 !== null && coin.netSum02 !== undefined) {
    parts.push(`对照：什么都不懂的"抛硬币"${coin.netSum02 > 0 ? '+' : ''}${fmt(coin.netSum02, 1)}%（${coin.bets} 笔），${coin.netSum02 > 0 ? '说明这段时间的行情本身就容易蒙对，任何方法都没跑赢它就不算有本事' : '它也没赚到钱，说明这段时间不好做'}。`);
  }
  if (up0 && up0.netSum02 !== null && up0.netSum02 !== undefined && up0.netSum02 > 0) {
    parts.push(`"全押上涨"${up0.netSum02 > 0 ? '+' : ''}${fmt(up0.netSum02, 1)}%：这段时间行情趋势向上，但它是零信息策略，不能当能力。`);
  }
  parts.push(nMax < 380
    ? `样本最多只有 ${nMax} 笔下注（分辨 55% vs 50% 约需 380 个时段），所以上面这些数字<b>只能当"现在长什么样"，不能当"将来会怎样"</b>。`
    : `样本已达 ${nMax} 笔，可以开始当真的量级。`);
  $('ldgHeadline').innerHTML = parts.join(' ');
}

// 扣成本净值：每期押 1 单位本金，按该方法方向吃满涨跌，再扣往返成本
// 按当前成本口径重算净值：服务端把"未扣成本的毛收益"（rawBet）一起发下来，
// 这样同一批下注可以在 0.1/0.2/0.3% 三档之间即时切换，不用再请求一次。
function equityOf(series, id, cost) {
  const arr = series.byModel[id] || [];
  let eq = 0;
  return arr.map((p) => {
    if (!p) return p;
    const hasRaw = p.rawBet !== undefined && p.rawBet !== null;
    const net = hasRaw ? p.rawBet - cost : p.bet;
    if (net === null || net === undefined) return { ...p, equity: eq };
    eq = Math.round((eq + net) * 1e4) / 1e4;
    return { ...p, equity: eq };
  });
}

function drawEquity(hostId, series, selected) {
  const host = $(hostId);
  const pts = series.timeline;
  if (series.byModel) {
    const byModel = { ...series.byModel };
    for (const id of Object.keys(byModel)) byModel[id] = equityOf(series, id, state.cost);
    series = { ...series, byModel };
  }
  if (!pts || pts.length < 2) { host.innerHTML = `<div class="muted">数据不足，暂时画不出。</div>`; return; }
  const ids = selected.filter((id) => (series.byModel[id] || []).some((p) => p && p.bet !== null));
  if (!ids.length) {
    host.innerHTML = `<div class="muted">这段区间里没有"给出方向"的下注，净值画不出来（全都弃权了）。</div>`;
    $('eqLegend').innerHTML = legendMarkup(state.selected); wireLegend($('eqLegend')); $('eqFoot').textContent = '';
    return;
  }
  let lo = 0; let hi = 0;
  for (const id of ids) for (const p of series.byModel[id]) {
    if (!p || p.equity === null || p.equity === undefined) continue;
    lo = Math.min(lo, p.equity); hi = Math.max(hi, p.equity);
  }
  const span = Math.max(1, hi - lo);
  lo -= span * 0.08; hi += span * 0.08;
  const W = 1080; const H = 230; const padL = 52; const padR = 16; const padT = 12; const padB = 24;
  const n = pts.length;
  const x = (i) => padL + (i * (W - padL - padR)) / Math.max(1, n - 1);
  const y = (v) => padT + ((hi - v) / (hi - lo)) * (H - padT - padB);
  // 网格：0 线加粗（赚/亏的分界），刻度取 1/2/5×10^n 的整数步长，读起来才不别扭
  let grid = '';
  const rawStep = (hi - lo) / 5;
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(rawStep, 1e-6))));
  const stepV = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((v) => v >= rawStep - 1e-9) || rawStep;
  const marks = [];
  for (let v = Math.ceil(lo / stepV) * stepV; v <= hi + 1e-9; v += stepV) marks.push(Math.round(v * 100) / 100);
  for (const v of marks) {
    const zero = v === 0;
    grid += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" stroke="${zero ? '#8a7a5c' : '#efe6d6'}" ${zero ? 'stroke-width="1.2"' : ''} />`
      + `<text x="${padL - 6}" y="${y(v) + 3}" font-size="10" fill="#9b9184" text-anchor="end">${v > 0 ? '+' : ''}${fmt(v, Number.isInteger(stepV) ? 0 : stepV < 0.1 ? 2 : 1)}%</text>`;
  }
  let lines = '';
  for (const id of ids) {
    const color = (M[id] || {}).color || '#888';
    const segs = []; let cur = [];
    series.byModel[id].forEach((p, i) => {
      if (!p || p.equity === null || p.equity === undefined) { if (cur.length) segs.push(cur); cur = []; }
      else cur.push(`${x(i)},${y(p.equity)}`);
    });
    if (cur.length) segs.push(cur);
    const da3 = dashOf(id) ? ` stroke-dasharray="${dashOf(id)}"` : '';
    lines += segs.map((c) => (c.length > 1
      ? `<polyline points="${c.join(' ')}" fill="none" stroke="${color}" stroke-width="${ids.length <= 3 ? 2.2 : 1.7}" stroke-linejoin="round"${da3} />`
      : `<circle cx="${c[0].split(',')[0]}" cy="${c[0].split(',')[1]}" r="1.2" fill="${color}" />`)).join('');
  }
  const tickIdx = [0, Math.floor(n / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  const xlab = tickIdx.map((i) => `<text x="${x(i)}" y="${H - 8}" font-size="10" fill="#9b9184" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}">${stampOf(pts[i])}</text>`).join('');
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${grid}${lines}${xlab}</svg>`;
  attachEquityHover(host, pts, ids, series, { padL, padR, W, H });

  // 图例 + 一句结论
  $('eqLegend').innerHTML = legendMarkup(ids, `<span class="lgstatic"><i class="sw" style="background:#8a7a5c"></i>0 线（不赚不亏）</span>`);
  wireLegend($('eqLegend'));
  const last = (id) => {
    const arr = series.byModel[id] || [];
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] && arr[i].equity !== null && arr[i].equity !== undefined) return arr[i].equity;
    return null;
  };
  const ranked = ids.map((id) => ({ id, v: last(id) })).filter((r) => r.v !== null).sort((a, b) => b.v - a.v);
  const best = ranked[0]; const worst = ranked[ranked.length - 1];
  $('eqNote').textContent = `扣手续费 ${state.cost}% + 滑点 0.05% · ${ids.length} 条方法`;
  $('eqFoot').textContent = ranked.length
    ? `这段区间扣成本后：最好 ${(M[best.id] || {}).name || best.id} ${best.v > 0 ? '+' : ''}${fmt(best.v, 2)}%，最差 ${(M[worst.id] || {}).name || worst.id} ${worst.v > 0 ? '+' : ''}${fmt(worst.v, 2)}%；`
      + `${ranked.filter((r) => r.v > 0).length} / ${ranked.length} 条在 0 线以上。`
    : '';
}

// 净值图悬停：竖线 + 列出各方法在该时点的累计收益
function attachEquityHover(host, pts, ids, series, geo) {
  const svg = host.querySelector('svg');
  if (!svg) return;
  let tip = host.querySelector('.fc-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'fc-tip'; host.appendChild(tip); }
  const step = (geo.W - geo.padL - geo.padR) / Math.max(1, pts.length - 1);
  const guide = document.createElementNS(SVGNS, 'line');
  guide.setAttribute('stroke', '#c9b48d'); guide.setAttribute('stroke-dasharray', '3 3');
  guide.setAttribute('y1', '12'); guide.setAttribute('y2', String(geo.H - 24)); guide.style.display = 'none';
  svg.appendChild(guide);
  svg.addEventListener('mousemove', (e) => {
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * geo.W;
    const i = Math.max(0, Math.min(pts.length - 1, Math.round((px - geo.padL) / step)));
    const gx = geo.padL + i * step;
    guide.setAttribute('x1', gx); guide.setAttribute('x2', gx); guide.style.display = '';
    const rows = ids.map((id) => {
      const p = (series.byModel[id] || [])[i];
      const v = p && p.equity !== null && p.equity !== undefined ? p.equity : null;
      return v === null ? null : `<span style="color:${(M[id] || {}).color || '#888'}">●</span> ${(M[id] || {}).name || id}: <b>${v > 0 ? '+' : ''}${v}%</b>`;
    }).filter(Boolean);
    const act = series.actual[i];
    tip.innerHTML = `<div style="font-weight:600;margin-bottom:3px">${stampOf(pts[i])}</div>`
      + (act === null || act === undefined ? '' : `<div class="mutedsm">实际 ${act > 0 ? '+' : ''}${fmt(act, 2)}%</div>`)
      + (rows.length ? rows.join('<br>') : '<div class="mutedsm">此时点都没有持仓</div>');
    tip.style.display = 'block';
    const left = (gx / geo.W) * rect.width;
    tip.style.left = `${Math.min(rect.width - tip.offsetWidth - 8, Math.max(4, left + 10))}px`;
    tip.style.top = `${Math.max(4, e.clientY - rect.top - 10)}px`;
  });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; guide.style.display = 'none'; });
}

// 今日预测 + 概览
// C4 本期状态条：跑没跑 / 数据齐不齐 / 结论是否达标
function renderToday(st) {
  const d = state.horizon;
  const isH = d === '1h';
  const rows = isH ? (st.hourCur && st.hourCur.length ? st.hourCur : st.hourNext) : st.today;
  const targetTs = isH ? (rows && rows.length ? rows[0].target_ts : null) : st.todayTarget;

  // ---- 共识 ----
  const preds = (rows || []).map((r) => ({
    dir: isH ? r.dir_pred : r.dir,
    pct: isH ? r.pct_pred : r.pct,
    pUp: isH ? r.p_up : r.pUp,
    model: r.model,
  }));
  const up = preds.filter((p) => p.dir === 'up').length;
  const down = preds.filter((p) => p.dir === 'down').length;
  // 弃权与看平是两件事：看平是"觉得会横"，弃权是"这条方法这小时不说话"，必须分开数
  const abstain = preds.filter((p) => p.dir === 'abstain').length;
  const flat = preds.length - up - down - abstain;
  const total = preds.length || 1;
  // 每项包成不可拆的块：格子太窄时只允许在"/"两侧换行，
  // 否则会出现"…1平 / 3"换行、"弃权"两个字的孤行（之前 26px 字号正好踩到）
  const chip = (cls, txt) => `<span class="nw ${cls}">${txt}</span>`;
  $('kConsensus').innerHTML = preds.length
    ? [chip('up', `${up}涨`), chip('down', `${down}跌`), flat ? chip('flat', `${flat}平`) : '', abstain ? chip('muted', `${abstain}弃权`) : '']
      .filter(Boolean).join(' <span class="muted">/</span> ')
    : '—';
  $('kConsensusSub').textContent = preds.length ? `${preds.length} 个方法 · ${isH ? '本小时' : '今日'}` : '等预测生成';
  $('kConsBar').innerHTML = preds.length
    ? `<i style="width:${up / total * 100}%;background:#2f7d32"></i><i style="width:${flat / total * 100}%;background:#cdbfa6"></i>`
      + `<i style="width:${abstain / total * 100}%;background:#d8d2c6"></i>`
      + `<i style="width:${down / total * 100}%;background:#a8201a"></i>`
    : '';

  // ---- 实时价 / 实际 ----
  const live = st.live || {};
  $('kPrice').textContent = live.price == null ? '—' : `$${Number(live.price).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  const ageH = live.priceTs ? (Date.now() - live.priceTs) / 3600e3 : null;
  const staleH = ageH != null ? Math.floor(ageH) : null;
  $('kPriceSub').innerHTML = live.priceTs
    ? (staleH > 6
      ? `<span class="down">⚠ 行情已停更 ${staleH >= 24 ? Math.floor(staleH / 24) + ' 天' : staleH + ' 小时'}（抓价失败，预测基于旧数据）</span>`
      : `1h 收盘 · ${hourOf(live.priceTs)} ${tzTag()}`)
    : '暂无行情';
  $('kActual').innerHTML = `<span class="${cls(isH ? live.hourChg : live.dayChg)}">${signed(isH ? live.hourChg : live.dayChg)}</span>`;
  $('kActualSub').textContent = isH ? `上一小时（今日在途 ${signed(live.dayChg)}）` : '今日在途（现价 vs 昨收）';

  // ---- 累计命中（统计组合）----
  const ens = state.data?.byModel?.ens || [];
  const lastCum = [...ens].reverse().find((p) => p && p.cumHitRate !== null);
  // 日线一天只出一个样本，样本 <30 时百分比只会误导人，直接说"样本不足"
  const tooFew = !isH && ens.length < 30;
  // ---- 超额命中率（L1）：跟同期最优单边比（不是跟 50%，也不是跟某条 coin 线）；结论还没加载时退回累计命中 ----
  if (!paintEdgeKpi()) {
    $('kHit').innerHTML = tooFew
      ? '<span class="badge warn">样本不足</span>'
      : (lastCum ? `<span class="${lastCum.cumHitRate >= 50 ? 'up' : 'down'}">${fmt(lastCum.cumHitRate, 1)}%</span>` : '—');
    $('kHitSub').textContent = tooFew
      ? `只有 ${ens.length} 天，日线要 120 天才看命中率`
      : `${ens.length} 个已结算时段`;
  }

  // ---- 今日预测明细 ----
  $('todayTitle').firstChild.textContent = (isH ? '本小时预测明细 ' : '今日预测明细 ');
  $('todayNote').textContent = targetTs ? `目标 ${stampOf(targetTs)} ${tzTag()}` : '未生成';
  if (!preds.length) {
    $('todayTable').innerHTML = `<div class="muted">还没有${isH ? '本小时' : '今日'}预测。${isH ? '每小时 :05 自动生成' : '每日 UTC 01:00 自动生成'}，也可点「立即预测」。</div>`;
  } else {
    const map = new Map(preds.map((p) => [p.model, p]));
    const cols = ['方法', `类别`, tp('dir', '方向'), tp('predPct', '预测幅度'), tp('pUp', '上涨概率'), tp('range80', '80% 区间'), '怎么赌'];
    const list = [...METHODS, MARKET].filter((m) => map.has(m.id));
    // 每行方法后面紧跟一行"凭什么"，默认收起（cell 数组 + {raw} 整行，两种形态都交给 table() 拼）
    const entries = [];
    list.forEach((m) => {
      const r0 = (rows.find((x) => x.model === m.id)) || {};
      const dir = map.get(m.id).dir;
      const pct = isH ? r0.pct_pred : r0.pct;
      const pUp = isH ? r0.p_up : r0.pUp;
      const lo = isH ? r0.lo : r0.lo; const hi = isH ? r0.hi : r0.hi;
      const why = whyOf(r0, isH);
      const key = `${state.horizon}-${m.id}`;
      entries.push([
        `<span class="why-caret">▸</span><span style="color:${m.color}">●</span> ${m.name}`,
        `<span class="cat ${m.cat}">${CAT_LABEL[m.cat]}</span>`,
        `<span class="${dir === 'up' ? 'up' : dir === 'down' ? 'down' : 'flat'}">${dir === 'up' ? '看涨 ↑' : dir === 'down' ? '看跌 ↓' : dir === 'abstain' ? '弃权 —' : '看平 →'}</span>`,
        `<span class="${cls(pct)}">${signed(pct)}</span>`,
        fmt(pUp, 3),
        `${signed(lo)} ~ ${signed(hi)}`,
        `<span class="note">${esc(m.how)}</span>`,
      ]);
      entries.push({ raw: `<tr class="why-tr" data-why-for="${key}" style="display:none"><td colspan="${cols.length}">`
        + '<div class="why-box">'
        + `<div><span class="why-k">看什么</span>${why.look}</div>`
        + `<div><span class="why-k">现在什么值</span>${why.now}</div>`
        + `<div><span class="why-k">所以押什么</span>${why.so}</div>`
        + '</div></td></tr>' });
    });
    // 主行要能被点开：table() 只输出裸 <tr>，这里按顺序给主行补 data-why
    $('todayTable').innerHTML = table(entries, cols);
    list.forEach((m, i) => {
      const tr = $('todayTable').querySelectorAll('tbody tr:not(.why-tr)')[i];
      if (tr) { tr.setAttribute('data-why', `${state.horizon}-${m.id}`); tr.classList.add('why-row'); }
    });
  }

  // ---- 上期结算 ----
  const prev = isH ? (st.hourLast || []) : (st.yesterday && st.yesterday.length ? st.yesterday : []);
  $('prevTitle').firstChild.textContent = (isH ? '上一小时结算 ' : '上一交易日结算 ');
  if (!prev.length) {
    $('prevTable').innerHTML = `<div class="muted">${isH ? '上一小时' : '昨天'}没有真实预测记录（可能是首次部署/刚启动）。真实账本从今天起累积；上面图表可选“含回填模拟”看历史仿真。</div>`;
  } else {
    const rowsHtml = prev.map((r) => {
      const m = M[r.model] || { name: r.model, color: '#888', cat: 'stat' };
      const pred = r.pct_pred;
      const act = r.actual_pct;
      return [
        `<span style="color:${m.color}">●</span> ${m.name}`,
        `<span class="${cls(pred)}">${signed(pred)}</span>`,
        act === null || act === undefined ? '<span class="muted">未结算</span>' : `<span class="${cls(act)}">${signed(act)} ${arrow(act)}</span>`,
        r.hit_dir === null || r.hit_dir === undefined ? '<span class="muted">—</span>' : r.hit_dir ? '<span class="up">✓ 对</span>' : '<span class="down">✗ 错</span>',
        r.abs_err === null || r.abs_err === undefined ? '—' : fmt(r.abs_err),
        r.suspicious ? '<span class="badge warn">数据可疑</span>' : '',
      ];
    });
    $('prevTable').innerHTML = table(rowsHtml, ['方法', '预测', '实际', '方向', '幅度误差', '']);
  }
  const settleEl = $('settleNote');
  if (settleEl) {
    const meta = isH ? st.hourLastSettlement : st.yesterdaySettlement;
    settleEl.innerHTML = settlementLineHtml(meta);
  }
}

// 方法说明卡
function renderMethodCards() {
  $('methodCards').innerHTML = METHODS.map((m) => `
    <div class="method">
      <div class="top"><span style="color:${m.color};font-size:16px">●</span><span class="nm">${m.name}</span>
        <span class="cat ${m.cat}" style="margin-left:auto">${CAT_LABEL[m.cat]}</span></div>
      <div class="how">${esc(m.how)}</div>
      <div class="read"><b>怎么看：</b>${esc(m.read)}</div>
    </div>`).join('');
}

// ---------- 两两对决（配对检验）----------
async function renderPairwise() {
  const host = $('pwTable');
  if (!host) return;
  let d;
  try {
    d = await api(`/api/fc/pairwise?horizon=${state.horizon}&window=${state.window}&scope=${state.scope}&ver=${state.ver}`);
  } catch (e) { host.innerHTML = `<div class="muted">读不到配对检验：${esc(e.message)}</div>`; return; }
  $('pwNote').textContent = `${d.slots} 个时段 · 核心组`;
  if (!d.pairs.length) {
    host.innerHTML = `<div class="muted">核心组里得有两条方法各自攒到 30 个可判时段才比得出来，现在还不够（${(d.models || []).map((m) => `${m.name} ${m.n}`).join('、') || '暂无'}）。</div>`;
    $('pwFoot').textContent = '';
    return;
  }
  const rows = d.pairs.map((p) => {
    const na = (M[p.a] || {}).name || p.a;
    const nb = (M[p.b] || {}).name || p.b;
    const diff = p.aRate === null || p.bRate === null ? null : p.aRate - p.bRate;
    const concl = p.same
      ? '<span class="muted">完全一致：同一批时段同对同错，分不出高低</span>'
      : p.significant
        ? `<b class="${diff > 0 ? 'up' : 'down'}">${diff > 0 ? na : nb} 明显更强</b>`
        : '<span class="muted">分不出高低（差异在运气范围内）</span>';
    return [
      na, nb, String(p.both),
      `${p.onlyA}`, `${p.onlyB}`,
      diff === null ? '—' : `<span class="${diff > 0 ? 'up' : diff < 0 ? 'down' : ''}">${diff > 0 ? '+' : ''}${fmt(diff, 1)}pt</span>`,
      p.p === null ? '—' : fmt(p.p, 3),
      p.q === null ? '<span class="mutedsm">—</span>' : p.significant ? `<b class="up">${fmt(p.q, 3)}</b>` : `<span class="muted">${fmt(p.q, 3)}</span>`,
      concl,
    ];
  });
  host.innerHTML = table(rows, [
    tp('pair', '方法 A'), tp('pair', '方法 B'), tp('pair', '共同时段'),
    tp('pair', 'A 对 B 错'), tp('pair', 'A 错 B 对'), tp('pair', '命中差'), tp('pair', 'p 值'), tp('qValue', 'q 值'), '结论',
  ]);
  const worst = d.pairs.find((p) => p.same);
  $('pwFoot').textContent = worst
    ? `${(M[worst.a] || {}).name || worst.a} 与 ${(M[worst.b] || {}).name || worst.b} 在 ${worst.both} 个共同时段里完全同对同错——说明它们是同一个信号的两种写法，不是独立的两条路。共同时段少于一二十个时，这张表只能当参考。`
    : '共同时段少于一二十个时，这张表只能当参考。';
}

// ---------- 封存检验（读离线工具写的 holdout-<周期>.json） ----------
// 带正负号 + 红绿的小格子（全局那个 signed() 只出文字，这里要上色，所以另起一个名字）
const signedCell = (v, d = 2, unit = '%') => (v === null || v === undefined ? '—'
  : `<span class="${v > 0 ? 'up' : v < 0 ? 'down' : ''}">${v > 0 ? '+' : ''}${fmt(v, d)}${unit}</span>`);

async function renderHoldout() {
  const host = $('hoTable');
  if (!host) return;
  let d;
  try { d = await api(`/api/fc/holdout?horizon=${state.horizon}`); } catch (e) { host.innerHTML = `<div class="muted">读不到封存检验：${esc(e.message)}</div>`; return; }
  if (!d.ready) {
    const cmd = `node tools/holdout-check.mjs ${state.horizon} ${state.horizon === '1h' ? 600 : 300}`;
    host.innerHTML = `<div class="muted">还没跑过 ${state.horizon} 的封存检验，命令行跑一次就有：<br><code>${cmd}</code></div>`;
    $('hoNote').textContent = ''; $('hoFoot').textContent = '';
    return;
  }

  const skipped = (d.skipped || []).map((m) => (M[m] || {}).name || m).join('、');
  $('hoNote').textContent = `${d.horizon} · 回放 ${d.steps} 步 · 分界 ${d.splitLabel} UTC${skipped ? ` · 术数不参与（${skipped}）` : ''}`;

  const best = d.best;
  const models = [...(d.models || [])].sort((a, b) => (b.train.hitRate ?? -1) - (a.train.hitRate ?? -1));
  const rows = models.map((m) => {
    const meta = M[m.model] || { name: m.model, color: '#888' };
    const hitCell = (x) => (x.hitRate === null ? '—' : `${fmt(x.hitRate, 1)}% <span class="mutedsm">n=${x.dirN}</span>`);
    const drop = m.train.hitRate === null || m.holdout.hitRate === null ? null : m.holdout.hitRate - m.train.hitRate;
    return [
      `<span style="color:${meta.color}">●</span> ${meta.name} ${best && best.model === m.model ? '<span class="badge">训练段最强</span>' : ''}`,
      hitCell(m.train),
      hitCell(m.holdout),
      signedCell(drop, 1, ' pt'),
      signedCell(m.holdout.netPerBet, 3),
    ];
  });
  let html = table(rows, ['方法', '训练段命中', '封存段命中', '变化', '封存段每笔']);

  const gates = d.gate || [];
  if (gates.length) {
    html += '<p class="hint" style="margin:14px 0 4px"><b>门槛检验</b>：训练段挑门槛，封存段验效果；每笔已扣往返成本</p>';
    html += table(gates.map((g) => [
      (M[g.model] || {}).name || g.model,
      `${Math.round(g.chosen * 100)} pt`,
      `${signedCell(g.trainNet)} <span class="mutedsm">(${g.trainBets} 笔)</span>`,
      `${signedCell(g.holdoutNet)} <span class="mutedsm">(${g.holdoutBets} 笔)</span>`,
      signedCell(g.holdoutNetGate0),
      g.holdoutNet > g.holdoutNetGate0 ? '<span class="badge">门槛有帮助</span>' : '<span class="badge warn">门槛没帮上</span>',
    ]), ['方法', '训练段选的', '训练段净收益', '封存段净收益', '封存段不设门槛', '判读']);
  }
  host.innerHTML = html;

  // 结论：用数据说话，三句以内
  const parts = [];
  if (best) {
    parts.push(`训练段最强是 ${(M[best.model] || {}).name || best.model}（${best.trainHit}%，${best.pool} 条够样本里选），封存段 ${best.holdoutHit}%、排第 ${best.holdoutRank}——${best.holdoutRank <= 2 ? '名次守住了，选人没有明显过拟合' : '名次掉得厉害，多半是运气'}`);
  }
  const wins = gates.filter((g) => g.holdoutNet > g.holdoutNetGate0).length;
  if (gates.length) parts.push(`门槛在封存段 ${wins}/${gates.length} 条比不设门槛好，${wins === gates.length ? '可以继续用' : '先别据此加仓'}`);
  parts.push(models.some((m) => (m.holdout.netPerBet ?? -1) > 0)
    ? '封存段有方法扣成本后仍为正'
    : '封存段没有一条方法扣成本后为正——现状是"都在亏手续费"，还谈不上策略');
  $('hoFoot').textContent = `结论：${parts.join('；')}。`;
}

// ---------- 特征消融（读离线工具写的 ablation.json） ----------
async function renderAblation() {
  const host = $('ablTable');
  if (!host) return;
  let d;
  try { d = await api('/api/fc/ablation'); } catch (e) { host.innerHTML = `<div class="muted">读不到消融结果：${esc(e.message)}</div>`; return; }
  if (!d.ready) {
    host.innerHTML = `<div class="muted">还没跑过消融。命令行执行一次就有：<br><code>node tools/feature-ablation.mjs ${state.horizon} ${state.horizon === '1h' ? 400 : 240}</code></div>`;
    $('ablNote').textContent = '';
    $('ablFoot').textContent = '';
    return;
  }
  $('ablNote').textContent = `${d.horizon} · 回放 ${d.steps} 步 · 代码 ${d.codeVer}`;
  const base = d.baseline || {};
  const rows = (d.rows || []).map((r) => [
    `<b>${esc(r.label)}</b>`,
    r.hitRate === null ? '—' : `${fmt(r.hitRate, 1)}%`,
    r.deltaHit === null ? '—' : `<span class="${r.deltaHit > 0 ? 'down' : r.deltaHit < 0 ? 'up' : ''}">${r.deltaHit > 0 ? '−' : r.deltaHit < 0 ? '+' : ''}${fmt(Math.abs(r.deltaHit), 1)} pt</span>`,
    fmt(r.brier, 4),
    r.deltaBrier === null ? '—' : `<span class="${r.deltaBrier > 0 ? 'down' : r.deltaBrier < 0 ? 'up' : ''}">${r.deltaBrier > 0 ? '+' : ''}${fmt(r.deltaBrier, 4)}</span>`,
    r.deltaBrier === null ? '' : r.deltaBrier > 0.0005 ? '<span class="badge">有贡献</span>' : r.deltaBrier < -0.0005 ? '<span class="badge warn">帮倒忙</span>' : '<span class="badge">可删</span>',
  ]);
  host.innerHTML = table(rows, ['特征', '去掉后命中', '命中变化', 'Brier', 'Brier 变化', '判读'])
    + `<p class="hint mutedsm" style="margin:8px 0 0">基准（10 个特征全用）：可判 ${base.dirN ?? '—'} · 命中 ${base.hitRate ?? '—'}% · Brier ${base.brier ?? '—'} · LogLoss ${base.logLoss ?? '—'}</p>`;
  const coef = d.coef || [];
  if (coef.length) {
    host.innerHTML += '<p class="hint" style="margin:12px 0 4px"><b>标准化系数</b>（正＝该特征越大越看涨，绝对值＝影响强度）</p>'
      + table(coef.map((c) => [esc(c.label), `<span class="${c.weight > 0 ? 'up' : 'down'}">${c.weight > 0 ? '+' : ''}${c.weight}</span>`]), ['特征', '权重']);
  }
  const worst = [...(d.rows || [])].sort((a, b) => (a.deltaBrier ?? 0) - (b.deltaBrier ?? 0))[0];
  const best = [...(d.rows || [])].sort((a, b) => (b.deltaBrier ?? 0) - (a.deltaBrier ?? 0))[0];
  $('ablFoot').textContent = worst && worst.deltaBrier < 0
    ? `结论：${worst.label} 去掉后 Brier 反而好 ${Math.abs(worst.deltaBrier)}，说明它在帮倒忙；最有信息量的是 ${best.label}（去掉后 Brier 差 ${best.deltaBrier}）。所有变化都在 0.00x 量级，说明这套特征整体还是很弱——别期待删一个就变强。`
    : `结论：最有信息量的是 ${best ? best.label : '—'}（去掉后 Brier 差 ${best ? best.deltaBrier : '—'}）；没有明显帮倒忙的特征。`;
}

// ---------- 概率校准 ----------
async function renderCalib() {
  const host = $('calChart');
  if (!host) return;
  let d;
  try {
    d = await api(`/api/fc/calib?horizon=${state.horizon}&window=${state.window}&scope=${state.scope}&ver=${encodeURIComponent(state.ver)}`);
  } catch (e) { host.innerHTML = `<div class="muted">校准数据取不到：${esc(e.message)}</div>`; return; }

  const usable = (d.models || []).filter((m) => m.n >= 10);
  const sel = $('calModel');
  if (!sel.options.length || sel.dataset.h !== state.horizon) {
    sel.innerHTML = usable.map((m) => `<option value="${m.model}">${esc((M[m.model] || {}).name || m.model)}</option>`).join('');
    sel.dataset.h = state.horizon;
    if (M.ens) sel.value = 'ens';
  }
  const pick = usable.find((m) => m.model === sel.value) || usable[0];
  if (!pick) {
    host.innerHTML = '<div class="muted">这个窗口里没有方法攒到 10 条已结算的概率，画不出校准图。</div>';
    $('calEce').textContent = '';
    $('calFoot').textContent = '';
    return;
  }
  const color = (M[pick.model] || {}).color || '#475569';
  const W = 760; const H = 320; const padL = 46; const padR = 18; const padT = 16; const padB = 34;
  const x0 = 0.35; const x1 = 0.65;
  const X = (p) => padL + ((p - x0) / (x1 - x0)) * (W - padL - padR);
  const Y = (f) => padT + ((100 - f) / 100) * (H - padT - padB);

  let grid = '';
  for (const p of [0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65]) {
    grid += `<line x1="${X(p)}" x2="${X(p)}" y1="${padT}" y2="${H - padB}" stroke="#f1e9db" />`
      + `<text x="${X(p)}" y="${H - padB + 14}" font-size="10" fill="#9b9184" text-anchor="middle">${Math.round(p * 100)}%</text>`;
  }
  for (const f of [0, 25, 50, 75, 100]) {
    grid += `<line x1="${padL}" x2="${W - padR}" y1="${Y(f)}" y2="${Y(f)}" stroke="${f === 50 ? '#e2d6c2' : '#f1e9db'}" />`
      + `<text x="${padL - 6}" y="${Y(f) + 3}" font-size="10" fill="#9b9184" text-anchor="end">${f}%</text>`;
  }
  // 完美校准线：预测 p → 实际上涨 p
  const diag = `<line x1="${X(x0)}" y1="${Y(x0 * 100)}" x2="${X(x1)}" y2="${Y(x1 * 100)}" stroke="#9b9184" stroke-dasharray="4 3" />`;

  const pts = (pick.bins || []).filter((b) => b.n > 0 && b.freqUp !== null);
  const dots = pts.map((b) => {
    const r = Math.max(3, Math.min(9, Math.sqrt(b.n) * 1.6));
    const above = b.freqUp > (b.pAvg ?? 0.5) * 100;
    return `<circle cx="${X(b.pAvg)}" cy="${Y(b.freqUp)}" r="${r}" fill="${color}" opacity="${above ? 0.85 : 0.6}" />`
      + `<text x="${X(b.pAvg)}" y="${Y(b.freqUp) - r - 4}" font-size="10" fill="#6b5c47" text-anchor="middle">${b.n}</text>`;
  }).join('');
  const line = pts.length > 1
    ? `<polyline points="${pts.map((b) => `${X(b.pAvg)},${Y(b.freqUp)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="1.6" opacity="0.7" />`
    : '';

  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${grid}${diag}${line}${dots}</svg>`;
  $('calNote').textContent = `${(M[pick.model] || {}).name || pick.model} · ${pick.n} 条已结算 · 近 ${d.window} 天`;
  $('calEce').innerHTML = `ECE = <b>${pick.ece}%</b>`;
  const near = pts.filter((b) => Math.abs((b.freqUp ?? 50) - (b.pAvg ?? 0.5) * 100) >= 8);
  $('calFoot').textContent = near.length
    ? `偏离最大的箱：${near.map((b) => `${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}%（说 ${Math.round((b.pAvg || 0) * 100)}%，实际涨 ${b.freqUp}%，n=${b.n}）`).join('；')}`
    : '各箱都贴着 45° 线，这条方法的概率没有明显系统性偏差（样本还小时别过度解读）。';
}
$('calModel').addEventListener('change', () => renderCalib());

// 滚动回测（读脚本写的 JSON，页面只负责显示）
function renderWalkforward(wf) {
  const d = wf && wf[state.horizon];
  if (!d) {
    $('wfTable').innerHTML = `<div class="muted">还没跑过${state.horizon}的回测。命令行执行一次就有：<br><code>node tools/walkforward.mjs ${state.horizon} ${state.horizon === '1h' ? 800 : 240}</code></div>`;
    $('wfFoot').textContent = '';
    return;
  }
  $('wfNote').textContent = `${d.horizon} · ${d.steps} 步 · 模拟下注，不进成绩单`;
  const rows = (d.models || []).map((m) => {
    const meta = M[m.model] || { name: m.model, color: '#888', cat: 'stat', base: false };
    const hr = m.hitRate;
    return [
      `<span style="color:${meta.color}">●</span> ${meta.name}`,
      String(m.dirN),
      m.abstainRate === null ? '—' : `${fmt(m.abstainRate, 0)}%`,
      (hr === null || (state.horizon === '1d' && m.dirN < 30))
        ? `<span class="badge warn">样本不足</span> <span class="mutedsm">${m.dirN}/120 天</span>`
        : `<span class="${hr >= 50 ? 'up' : 'down'}">${fmt(hr, 1)}%</span>`,
      fmt(m.mae),
      m.bias === null || m.bias === undefined ? '—'
        : `<span class="${m.bias > 0 ? 'down' : m.bias < 0 ? 'up' : ''}">${m.bias > 0 ? '+' : ''}${fmt(m.bias, 2)}</span>`,
      fmt(m.brier, 4),
      m.logLoss === null || m.logLoss === undefined ? '—' : fmt(m.logLoss, 4),
      m.coverage === null ? '—' : `${fmt(m.coverage, 0)}%`,
    ];
  });
  $('wfTable').innerHTML = table(rows, ['方法', tp('dirN', '可判'), tp('abstain', '弃权'), tp('wfHit', '命中%'), tp('mae', 'MAE%'), tp('bias', '偏差'), tp('brier', 'Brier'), tp('coverage', '覆盖%')]);
  $('wfFoot').innerHTML = `区间 ${String(d.from).slice(0, 16).replace('T', ' ')} → ${String(d.to).slice(0, 16).replace('T', ' ')} · 代码版本 <b>${d.codeVer}</b> · 生成于 ${String(d.generatedAt).slice(0, 16).replace('T', ' ')}`
    + `<br>重新生成：<code>node tools/walkforward.mjs ${d.horizon} ${d.steps}</code>（默认只回放统计模型，加 <code>--divine</code> 连术数一起）`;
}

// 阈值实验：同一批已结算预测，按"表态强度"分层，看少下注是否更好
async function renderGate() {
  const d = await api(`/api/fc/gate?horizon=${state.horizon}&window=${state.window}&scope=${state.scope}&ver=${state.ver}`);
  const gates = d.gates || [];
  $('gateNote').textContent = `${d.models.length} 条方法 · 门槛 0–${Math.round(gates.at(-1) * 100)} 个百分点`;
  const cell = (c) => {
    if (!c || !c.bets) return '<span class="mutedsm">—</span>';
    const v = c.netSum;
    const cls2 = v > 0 ? 'up' : 'down';
    return `<span class="${cls2}">${v > 0 ? '+' : ''}${fmt(v, 1)}%</span> <span class="mutedsm">(${c.bets}笔)</span>`;
  };
  const rows = d.models.map((m) => {
    const meta = M[m.model] || { name: m.model, color: '#888', cat: 'stat' };
    return [
      `<span style="color:${meta.color}">●</span> ${meta.name}`,
      ...gates.map((g) => cell(m.cells.find((c) => Math.abs(c.gate - g) < 1e-9))),
    ];
  });
  $('gateTable').innerHTML = d.models.length
    ? table(rows, ['方法', ...gates.map((g) => (g === 0 ? tp('gate', '每期都押') : tp('gate', `门槛 ${Math.round(g * 100)}pt`)))])
    : '<div class="muted">该口径下没有已结算、且给出过方向的预测。</div>';

  // 结论：只在"笔数 ≥ 30"的格子里挑每笔期望最高的；挑不到就明说样本不够
  let best = null;
  for (const m of d.models) for (const c of m.cells) {
    if (!c.bets || c.bets < 30 || c.netPerBet === null) continue;
    if (!best || c.netPerBet > best.netPerBet) best = { ...c, model: m.model };
  }
  $('gateFoot').textContent = best
    ? `样本 ≥30 笔里每笔期望最高的：${(M[best.model] || {}).name || best.model} · 门槛 ${Math.round(best.gate * 100)}pt · ${best.bets} 笔 · 每笔 ${best.netPerBet > 0 ? '+' : ''}${fmt(best.netPerBet, 3)}% · 累计 ${best.netSum > 0 ? '+' : ''}${fmt(best.netSum, 1)}%。`
      + (best.netPerBet > 0 ? '' : ' 仍是负的——提高门槛只是少亏，没有变成能赚钱。')
    : '所有门槛下都没有 ≥30 笔的组合：样本还太小，现在抬高门槛只会把数据筛没，得不出结论。';
}

// 运行脉动：三场考试 + 任务日志
async function renderPulse() {
  const [d, h] = await Promise.all([api(`/api/fc/pulse?horizon=${state.horizon}&limit=14`), api('/api/fc/health')]);
  state.health = h;
  renderStatusBar();
  const tick = h.tickAgoSec == null ? '未运行' : h.tickAgoSec < 90 ? `${h.tickAgoSec} 秒前` : `⚠ ${Math.round(h.tickAgoSec / 60)} 分钟前`;
  // last 是毫秒时间戳，统一转成 UTC 日期再展示（1d 只到天，1h 到小时）
  const utcDay = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '—');
  const utcHour = (ms) => (ms ? `${new Date(ms).toISOString().slice(5, 16).replace('T', ' ')} UTC` : '—');
  // ageMin 是从 K 线"开盘时间"算的，日线看着会很吓人（一根 24 小时），
  // 所以这里只说"已收到哪一根"，只有明显落后才报红。
  // lagMin 是"距离本该收线的时间过了多久"，≤0 表示最新一根还在正常范围
  // 1h 正常时 lag 在 0~60 分之间跳；1d 正常时最长能到 24 小时，所以阈值必须分开
  const staleH = (c) => (Number.isFinite(c.lagMin)
    ? c.lagMin > (c.interval === '1h' ? 120 : 26 * 60)
    : (c.interval === '1h' ? c.ageMin > 240 : c.ageMin > 2 * 1440));
  const cnd = (h.candles || []).filter((c) => c.exchange === 'binance').map((c) => (c.interval === '1d'
    ? `1d 已收到 ${utcDay(c.last)} 这根`
    : `1h 已收到 ${utcHour(c.last)} 这根`) + (staleH(c) ? ' <span class="down">（落后）</span>' : '')).join(' · ');
  $('pulseHealth').innerHTML = `<b>调度心跳：</b>${tick} · 已运行 ${Math.round(h.uptime / 60)} 分 · 待结算 1h ${h.pending['1h']} / 1d ${h.pending['1d']}`
    + (h.overdue['1h'] || h.overdue['1d'] ? ` · <span class="down">到期未结 1h ${h.overdue['1h']} / 1d ${h.overdue['1d']}</span>` : ' · 无积压')
    + `<br><b>行情（binance 主源）：</b>${cnd || '—'}`
    + (h.sources
      ? `<br><b>数据源：</b>${h.sources.singleSource
        ? `<span class="warn">${h.sources.note}（结算只用主源收盘价；分歧检测暂不可用）</span>`
        : h.sources.note}`
      : '')
    + (h.settlement
      ? `<br><b>结算口径：</b>${esc(h.settlement.rule)}`
        + (h.settlement.last
          ? `<br><span class="mutedsm">最近一条：${settlementLineHtml(h.settlement.last)}</span>`
          : '')
      : '')
    + (h.market && h.market.present
      ? `<br><b>市场结构（对照线用）：</b>期现溢价 ${signed(h.market.basisPct, 3)} · 资金费率 ${signed(h.market.fundingPct, 4)} · 散户多空比 ${fmt(h.market.lsr, 2)} · 快照 ${Math.round(h.market.ageMin / 60)} 小时前`
        + `<span class="mutedsm">（这些量只在"市场线"里用来判方向；不是期权隐含概率，页面下方词典有说明）</span>`
      : `<br><b>市场结构：</b><span class="mutedsm">${(h.market && h.market.note) || '暂无快照'}——下一次预测会自动抓取</span>`)
    + `<br><b>掉线告警：</b>${
      (h.jobs24 || []).some((j) => j.name === 'alert')
        ? '最近 24 小时触发过（见下方日志）'
        : '开启中（断线或休眠 ≥2 小时即发飞书；行情 4 小时不更新也发）'}`;
  $('pulseNote').textContent = `当前代码版本 ${d.codeVer}`;
  const c = d.counts || {};
  const chip = (label, v, cls2) => `<div class="kpi-mini"><div class="v ${cls2 || ''}">${v.targets} 时段</div><div class="k">${label}<br><span class="mutedsm">${v.rows} 条记录</span></div></div>`;
  $('pulseTop').innerHTML = `<div class="bar" style="gap:18px;align-items:flex-start">`
    + chip('赛前预测（算成绩）', c.live || { targets: 0, rows: 0 }, 'up')
    + chip('补算（补考）', c.rerun || { targets: 0, rows: 0 })
    + chip('模拟 / 回填（只画图）', c.sim || { targets: 0, rows: 0 })
    + `</div>`;

  // 逐时段覆盖条：一格一个时段，能立刻看出中间有没有断档
  const slots = d.slots || [];
  const label = (ts) => (d.horizon === '1h' ? String(new Date(ts).toISOString()).slice(11, 16) : String(new Date(ts).toISOString()).slice(5, 10));
  $('pulseSlots').innerHTML = `<div style="font-size:12px;color:var(--sub);margin-bottom:5px">逐时段覆盖（${d.horizon === '1h' ? '近 24 小时，UTC' : '近 14 天'}）：<span style="color:#4c9a63">■赛前</span> <span style="color:#b08a2e">■仅补算</span> <span style="color:#b45454">■无记录</span></div>`
    + `<div class="slots">${slots.map((sx) => {
      const k = sx.live > 0 ? 'live' : sx.rerun > 0 ? 'rerun' : 'miss';
      return `<div class="slot ${k}" title="${new Date(sx.ts).toISOString().slice(0, 16).replace('T', ' ')} UTC · 赛前 ${sx.live} / 补算 ${sx.rerun} / 模拟 ${sx.sim}"></div>`;
    }).join('')}</div>`
    + `<div class="mutedsm" style="margin-top:4px">左 = ${label(slots[0]?.ts || Date.now())}，右 = ${label(slots.at(-1)?.ts || Date.now())}；空格填灰/红说明那一段没落下预测。</div>`;

  // 一行 = 一个"时段"（btc K 线本身）：时段从 ts 开始、到 ts+周期结束，结束那一刻才收线。
  // 所以 11:00 那一行是 11:00–12:00 这一小时的预测，要等 12:00 收线、12:05 结算，11:20 时它本来就该是"待结算"。
  const period = d.horizon === '1h' ? 3600e3 : 86400e3;
  const leadMin = d.horizon === '1h' ? 5 : 10;
  // 时刻跟着页面时区开关走，别一半北京一半 UTC；北京固定 +8，不吃电脑时区
  const shifted = (ts) => new Date(state.tz === 'utc' ? ts : ts + BJ_OFF);
  const hmOf = (ts) => `${pad2(shifted(ts).getUTCHours())}:${pad2(shifted(ts).getUTCMinutes())}`;
  const dayOfTz = (ts) => shifted(ts).toISOString().slice(5, 10);
  const rows = (d.targets || []).map((t) => {
    const kind = t.sim ? '<span class="badge sim">模拟</span>' : t.rerun ? '<span class="badge warn">补算</span>' : '<span class="badge">赛前</span>';
    const when = t.earlyMin > 0
      ? `<span class="mutedsm">提前 ${t.earlyMin} 分</span>`
      : `<span class="down">晚 ${-t.earlyMin} 分</span>`;
    const endTs = t.ts + period;
    const settled = t.scored > 0 && t.scored === t.n
      ? `<span class="up">已结算</span>`
      : t.scored > 0
        ? `<span class="mutedsm">部分 ${t.scored}/${t.n}</span>`
        // 日线的 K 线按 UTC 日切，所以结算时刻也说 UTC：次日 00:10
        : `<span class="muted">待结算</span> <span class="mutedsm">约 ${d.horizon === '1h'
          ? hmOf(endTs + leadMin * 60e3)
          : (state.tz === 'utc'
            ? `${new Date(endTs).toISOString().slice(5, 10)} 00:10 UTC`
            : `${bjFull(endTs + 600e3).slice(5, 16)} 北京`)}</span>`;
    const actual = t.actual === null || t.actual === undefined ? '—' : `<span class="${cls(t.actual)}">${signed(t.actual)}</span>`;
    const span1 = d.horizon === '1h'
      ? `${dayOfTz(t.ts)} ${hmOf(t.ts)}<span class="mutedsm">–${hmOf(endTs)}</span>`
      : daySpan(t.ts);
    return [span1, kind, String(t.n), when, settled, actual, `<span class="mutedsm">${t.codeVer}</span>`];
  });
  $('pulseTargets').innerHTML = rows.length
    ? table(rows, [`时段（${tzTag()}）`, '类型', '预测条数', '落库时机', '结算', '实际涨跌', '代码版本'])
      + `<p class="hint mutedsm" style="margin:6px 0 0">一行是一个时段：建仓机会来自"这个时段往哪走"，时段收线后才能对答案。小时线 11:00 那行＝11:00–12:00 这一小时，12:00 收线、12:05 结算，所以 11:20 看到"待结算"是正常的。日线的日期永远按 UTC 日标（K 线就按 UTC 切），切到北京后时段列给你的是这一期对应的北京 24 小时。</p>`
    : '<div class="muted">最近没有预测记录。</div>';

  const nameCn = { fetch: '抓行情', verify: '行情校验', predict: '预测', settle: '结算', wait: '等收线', market: '市场快照', backup: '备份', push: '每日信', verdict: '结论推送', move: '异动快报', tick: '心跳', alert: '掉线告警' };
  // 这几类是"锦上添花"的辅助步骤：失败不影响预测主链路，用灰色"跳过"而不是红色"失败"，避免刷屏误导
  const softNames = new Set(['verify', 'market', 'wait']);
  const jobs = (d.jobs || []).slice(0, 30).map((j) => {
    const res = j.ok ? '<span class="up">成功</span>' : softNames.has(j.name) ? '<span class="muted">跳过</span>' : '<span class="down">失败</span>';
    return [
      `<span class="mutedsm">${String(j.started_at).slice(5, 16).replace('T', ' ')}</span>`,
      nameCn[j.name] || j.name,
      j.horizon || '',
      res,
      `<span class="mutedsm">${esc(String(j.note || '').slice(0, 90))}</span>`,
    ];
  });
  $('pulseJobs').innerHTML = '<h3 style="font-size:13px;margin:14px 0 6px">最近 30 条任务日志 <span class="mutedsm">（时间 UTC）</span></h3>'
    + table(jobs, ['时间', '任务', '周期', '结果', '备注']);

  renderWalkforward(d.walkforward);
}

// 明细
async function renderDetail() {
  const only = $('fcOnly').value;
  const rows = await api(`/api/fc/detail?horizon=${state.horizon}&limit=60${only ? `&only=${only}` : ''}`);
  if (!rows.length) { $('detailTable').innerHTML = '<div class="muted">没有记录。</div>'; return; }
  const rowsHtml = rows.map((r) => {
    const m = M[r.model] || { name: r.model, color: '#888' };
    return [
      state.horizon === '1d' ? daySpan(r.target_ts) : stampOf(r.target_ts),
      `<span style="color:${m.color}">●</span> ${m.name}`,
      `<span class="${cls(r.pct_pred)}">${signed(r.pct_pred)}</span>`,
      r.actual_pct === null ? '<span class="muted">未结算</span>' : `<span class="${cls(r.actual_pct)}">${signed(r.actual_pct)}</span>`,
      r.hit_dir === null || r.hit_dir === undefined ? `<span class="muted">${r.dir_pred === 'abstain' ? '弃权' : '—'}</span>` : r.hit_dir ? '<span class="up">✓</span>' : '<span class="down">✗</span>',
      r.abs_err == null ? '—' : fmt(r.abs_err),
      r.sim ? '<span class="badge sim">回填</span>' : r.rerun ? '<span class="badge">补跑</span>' : '',
      r.suspicious ? '<span class="badge warn">可疑</span>' : '',
    ];
  });
  $('detailTable').innerHTML = table(rowsHtml, [`时段（${tzTag()}）`, '方法', '预测', '实际', '方向', '误差', '', '']);
}

// L4：明细一键导出 CSV（当前周期 + 当前筛选，最多 500 条）
const DIR_CN = { up: '看涨', down: '看跌', flat: '看平', abstain: '弃权' };
async function exportDetailCsv() {
  const only = $('fcOnly').value;
  const btn = $('fcCsvDetail');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '导出中…'; }
  try {
    const list = await api(`/api/fc/detail?horizon=${state.horizon}&limit=500${only ? `&only=${only}` : ''}`);
    if (!list.length) { alert('这个筛选下没有可导出的记录'); return; }
    const header = ['时段（UTC）', '时段（北京）', '周期', '方法', '类别', '方向', '预测幅度%', '上涨概率', '区间下沿%', '区间上沿%',
      '实际涨跌%', '方向对错', '幅度误差', '口径', '数据可疑'];
    const rows = list.map((r) => {
      const m = M[r.model] || {};
      return [
        utcText(r.target_ts), bjText(r.target_ts), state.horizon === '1h' ? '小时线' : '日线',
        m.name || r.model, CAT_LABEL[m.cat] || '',
        DIR_CN[r.dir_pred] || r.dir_pred || '',
        r.pct_pred, r.p_up, r.lo, r.hi,
        r.actual_pct === null || r.actual_pct === undefined ? '' : r.actual_pct,
        r.hit_dir === null || r.hit_dir === undefined ? '未结算' : r.hit_dir ? '对' : '错',
        r.abs_err === null || r.abs_err === undefined ? '' : r.abs_err,
        r.sim ? '模拟' : r.rerun ? '补算' : '赛前', r.suspicious ? '是' : '',
      ];
    });
    const stamp = utcText(Date.now()).slice(0, 10).replace(/[-: ]/g, '');
    downloadCsv(`bitv-forecast-detail-${state.horizon}-${stamp}.csv`, header, rows);
  } catch (e) {
    alert(`导出失败：${e.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '导出明细 CSV'; }
  }
}

// 运维
async function renderOps() {
  const [h, backups, cfg] = await Promise.all([api('/api/fc/health'), api('/api/fc/backups'), api('/api/fc/settings')]);
  const tick = h.tickAgoSec == null ? '未运行' : h.tickAgoSec < 90 ? `${h.tickAgoSec} 秒前` : `⚠ ${Math.round(h.tickAgoSec / 60)} 分钟前`;
  $('healthNote').textContent = `调度心跳：${tick} · Node ${h.node} · 已运行 ${Math.round(h.uptime / 60)} 分 · 待结算 1h ${h.pending['1h']} / 1d ${h.pending['1d']}`
    + (h.overdue['1h'] || h.overdue['1d'] ? ` · 到期未结 1h ${h.overdue['1h']} / 1d ${h.overdue['1d']}` : ' · 无积压');
  // 行情源与任务明细已挪到「运行脉动」卡片，这里只在元素存在时渲染（向后兼容老页面）
  if ($('healthCandles')) $('healthCandles').innerHTML = table(h.candles.map((c) => [c.exchange, c.interval, String(c.n), c.last ? new Date(c.last).toLocaleString('zh-CN') : '—', `${c.ageMin} 分钟前`]),
    ['交易所', '周期', '根数', '最后一根', '距今']);
  if ($('healthJobs')) $('healthJobs').innerHTML = h.jobs24.length
    ? table(h.jobs24.map((j) => [`${j.name}${j.horizon ? ' ' + j.horizon : ''}`, j.ok ? '成功' : '失败', String(j.n)]), ['任务', '结果', '次数'])
    : '<div class="muted">没有任务记录</div>';

  if (!backups.length) { $('backups').innerHTML = '<div class="muted">还没有备份。每天 UTC 03:00 自动一次。</div>'; }
  else {
    $('backups').innerHTML = backups.map((b) => `<div class="sv-row"><span class="grow">${new Date(b.created_at).toLocaleString('zh-CN')} · ${Math.round(b.bytes / 1024)}KB · ${b.kind}</span><button data-dl="${b.file}">下载</button><button data-rs="${b.file}">恢复</button></div>`).join('');
    $('backups').querySelectorAll('[data-dl]').forEach((el) => el.addEventListener('click', () => { location.href = `/api/fc/backup-file?file=${encodeURIComponent(el.dataset.dl)}`; }));
    $('backups').querySelectorAll('[data-rs]').forEach((el) => el.addEventListener('click', async () => {
      const name = el.dataset.rs.split('/').pop();
      if (!confirm(`用备份 ${name} 覆盖当前数据库？\n\n会先自动给现状拍一张 pre-restore 快照，恢复失败可回退。`)) return;
      try {
        const r = await api('/api/fc/restore', { file: el.dataset.rs });
        alert(`已恢复。快照（可回退）：${r.snapshot.split('/').pop()}`);
        await loadAll();
      } catch (e) { alert(`恢复失败：${e.message}`); }
    }));
  }
  $('fcHookMsg').textContent = cfg.configured ? '已配置' : '未配置';
  const hs = $('hookState'); if (hs) hs.textContent = cfg.configured ? '已配置 · 每日自动推送' : '未配置 · 填入 Webhook 后每日自动推送';
}

// ============================================================
//  总加载
// ============================================================
async function loadAll(st0) {
  const st = st0 || (await api('/api/fc/status'));
  await loadSeries();
  renderCharts();
  renderToday(st);
  await Promise.all([renderRank(), renderDetail(), renderOps(), renderPulse(), renderGate(), loadVerdict(), renderCalib(), renderAblation(), renderHoldout(), renderPairwise(),
    // 账本要读排行接口的结果，所以放在同一批之后：renderRank 会先把 state.stats 填好
    renderCostChips()]);
  renderLedger();
}

// 只切换周期/窗口时重载图表和统计，不重建方法卡
async function reloadPeriod() {
  await loadSeries();
  renderCharts();
  await Promise.all([renderRank(), renderDetail(), renderPulse(), renderGate(), loadVerdict(), renderCalib(), renderAblation(), renderHoldout(), renderPairwise()]);
  renderLedger();
  const st = await api('/api/fc/status');
  renderToday(st);
}

// ---------- 事件绑定 ----------
// 时区切换：只影响小时线的横轴与浮层显示（K 线本身按 UTC 切）
const tzBtn = $('tzBtn');
function paintTzBtn() {
  if (!tzBtn) return;
  tzBtn.textContent = `时间轴：${state.tz === 'utc' ? 'UTC（0 时区）' : '北京时间'}`;
}
if (tzBtn) {
  tzBtn.addEventListener('click', () => {
    state.tz = state.tz === 'utc' ? 'bj' : 'utc';
    try { localStorage.setItem('fcTz', state.tz); } catch {}
    paintTzBtn();
    renderCharts();
    renderPulse();      // 脉动表里的时段区间也跟时区走，别只刷新图
    renderDetail();
    syncVerdictPicker(); // 历史期的日期/整点选择器也换成对应时区的"现在"
    loadVerdict();       // 重画结论区，顺带把「13:00 北京 / 05:00 UTC」选项重建
  });
}

function syncCrossLinks() {
  const h = state.horizon === '1h' ? '1h' : '1d';
  document.querySelectorAll('a.lite-link').forEach((a) => { a.href = `/forecast/lite?h=${h}`; });
  try {
    const u = new URL(location.href);
    if (u.searchParams.get('h') !== h) {
      u.searchParams.set('h', h);
      history.replaceState(null, '', `${u.pathname}${u.search}${u.hash}`);
    }
  } catch {}
}

[...document.querySelectorAll('.period-tabs [data-h]')].forEach((b) => b.addEventListener('click', async () => {
  state.horizon = b.dataset.h;
  state.window = state.horizon === '1h' ? 30 : 90;
  [...document.querySelectorAll('.period-tabs [data-h]')].forEach((x) => x.classList.toggle('on', x === b));
  buildWindowOptions();
  syncCrossLinks();
  await reloadPeriod();
}));

function buildWindowOptions() {
  const sel = $('fcWindow');
  const opts = state.horizon === '1h'
    ? [[3, '最近 3 天'], [7, '最近 7 天'], [14, '最近 14 天'], [30, '最近 30 天'], [100000, '全部']]
    : [[30, '最近 30 天'], [90, '最近 90 天'], [365, '最近一年'], [100000, '全部']];
  sel.innerHTML = opts.map(([v, t]) => `<option value="${v}"${v === state.window ? ' selected' : ''}>${t}</option>`).join('');
}

const vdCopyBtn = $('vdCopy');
if (vdCopyBtn) vdCopyBtn.addEventListener('click', copyVerdict);
const vdPngBtn = $('vdExportPng');
if (vdPngBtn) vdPngBtn.addEventListener('click', exportVerdictPng);

$('fcWindow').addEventListener('change', (e) => { state.window = Number(e.target.value); reloadPeriod(); });
$('fcScope').addEventListener('change', (e) => { state.scope = e.target.value; loadAll(); });
$('fcVer').addEventListener('change', (e) => { state.ver = e.target.value; loadAll(); });
$('fcOnly').addEventListener('change', renderDetail);
$('fcCsvDetail')?.addEventListener('click', exportDetailCsv);

$('fcPredict').addEventListener('click', async () => {
  msg('预测中…');
  try { const r = await api('/api/fc/run', { action: 'predict', horizon: state.horizon }); msg(r.ok ? `新增 ${r.made} 条预测` : `失败：${r.reason}`); }
  catch (e) { msg(`失败：${e.message}`); }
  loadAll();
});
$('fcSettle').addEventListener('click', async () => {
  msg('结算中…');
  try { const r = await api('/api/fc/run', { action: 'settle', horizon: state.horizon }); msg(r.ok ? `结算 ${r.scored} 条` : `失败：${r.reason}`); }
  catch (e) { msg(`失败：${e.message}`); }
  loadAll();
});
$('fcFetch').addEventListener('click', async () => {
  msg('抓行情…');
  try { await api('/api/fc/run', { action: 'fetch' }); msg('已更新行情'); } catch (e) { msg(`失败：${e.message}`); }
  loadAll();
});
$('fcBackup').addEventListener('click', async () => {
  try { const r = await api('/api/fc/run', { action: 'backup' }); msg(`已备份，清理 ${r.removed} 份`); } catch (e) { msg(`失败：${e.message}`); }
  renderOps();
});
$('fcSaveHook').addEventListener('click', async () => {
  try { const r = await api('/api/fc/settings', { feishuWebhook: $('fcHook').value }); $('fcHookMsg').textContent = r.configured ? '已配置' : '未配置'; $('fcHook').value = ''; }
  catch (e) { $('fcHookMsg').textContent = `失败：${e.message}`; }
});
$('fcPush').addEventListener('click', async () => {
  $('fcHookMsg').textContent = '发送中…';
  try { const r = await api('/api/fc/push', {}); $('fcHookMsg').textContent = r.ok ? '已发送' : `失败：${r.reason || '未知'}`; }
  catch (e) { $('fcHookMsg').textContent = `失败：${e.message}`; }
});

// 与简洁版互通：?h=1h 或 #h=1h 直接进小时面板；无参数默认日线，并把简洁版链接同步成当前周期
if (new URLSearchParams(location.search).get('h') === '1h' || /h=1h/.test(location.hash)) {
  state.horizon = '1h'; state.window = 30;
  [...document.querySelectorAll('.period-tabs [data-h]')].forEach((x) => x.classList.toggle('on', x.dataset.h === '1h'));
}
syncCrossLinks();

// 本期结论：日期 / 整点查询
// 历史期选择器：默认"现在"，但按当前时区说（北京 13:00 还是 UTC 05:00）
function syncVerdictPicker() {
  const d = $('vdDate');
  const h = $('vdHour');
  if (!d) return;
  const n = new Date(Date.now() + (state.tz === 'utc' ? 0 : BJ_OFF));
  d.value = n.toISOString().slice(0, 10);
  if (h) h.value = String(n.getUTCHours());
}

(function verdictOps() {
  const d = $('vdDate');
  const h = $('vdHour');
  if (!d) return;
  const setDefault = () => syncVerdictPicker();
  setDefault();
  // 界面上选的可能是北京时间，后端按 UTC 日/UTC 整点收，这里负责换算（对不上就会查不到那一期）
  const queryOf = () => {
    if (!d.value) return null;
    if (state.horizon !== '1h') {
      if (state.tz === 'utc') return `&date=${d.value}`;
      const [y, m, dd] = d.value.split('-').map(Number);
      return `&date=${new Date(Date.UTC(y, m - 1, dd, 12) - BJ_OFF).toISOString().slice(0, 10)}`;  // 北京正午＝同一 UTC 日
    }
    if (state.tz === 'utc') return `&date=${d.value}&hour=${h.value}`;
    const [y, m, dd] = d.value.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, dd, Number(h.value)) - BJ_OFF);
    return `&date=${t.toISOString().slice(0, 10)}&hour=${t.getUTCHours()}`;
  };
  $('vdGo').addEventListener('click', () => {
    const q = queryOf();
    if (!q) { $('vdHint').textContent = '先选一个日期'; return; }
    loadVerdict(q);
  });
  $('vdNow').addEventListener('click', () => { setDefault(); loadVerdict(); });
})();

// 图例选择持久化：刷新/重开页面还是上次那几条线
try {
  const saved = JSON.parse(localStorage.getItem('fcSel') || 'null');
  if (Array.isArray(saved) && saved.length && saved.every((id) => M[id])) state.selected = saved;
} catch {}

paintTzBtn();
renderChips();
renderMethodCards();
buildWindowOptions();
$('fcScope').value = state.scope;

// 左侧菜单：滚动到哪个分区就高亮哪个
(function sideSpy() {
  const links = [...document.querySelectorAll('#sideNav a')];
  if (!links.length) return;
  const pairs = links.map((a) => [document.querySelector(a.getAttribute('href')), a]).filter(([el]) => el);
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      links.forEach((l) => l.classList.remove('on'));
      const hit = pairs.find(([el]) => el === e.target);
      if (hit) hit[1].classList.add('on');
    });
  }, { rootMargin: '-8% 0px -72% 0px', threshold: 0 });
  pairs.forEach(([el]) => io.observe(el));
  links[0].classList.add('on');
})();

// ---------- 自动更新 ----------
// 只在"数据真的变了"时重绘：每分钟无条件重建整页会把用户看到一半的表格/展开区打回原形，
// 还会让滚动位置乱跳。指纹只取结构性变化（新预测、新结算、新 K 线、新结论），不取价格跳动。
const freshTag = $('freshTag');
let lastSig = '';
let booted = false;
function sigOf(st) {
  return [
    st.todayTarget,
    (st.today || []).map((p) => `${p.dir}${p.pct}`).join(','),
    st.candles && st.candles['1h'], st.candles && st.candles['1d'],
    st.yesterdaySettlement && st.yesterdaySettlement.scored,
    st.hourLast && st.hourLast.scored,
  ].join('|');
}
function paintFresh(err, note) {
  if (!freshTag) return;
  const t = new Date(Date.now() + BJ_OFF).toISOString().slice(11, 19);
  freshTag.textContent = note || (err ? `更新失败 · ${t} 重试` : `自动更新 · ${t}`);
  freshTag.style.color = err ? 'var(--bad, #b4432f)' : '';
}
async function autoTick(force) {
  if (!force && document.visibilityState === 'hidden') return;
  let st;
  try {
    st = await api('/api/fc/status');
  } catch (e) {
    paintFresh(true);
    if (!booted) $('leadLine').textContent = `加载失败：${e.message}`;
    return;
  }
  const sig = sigOf(st);
  if (booted && !force && sig === lastSig) { paintFresh(false); return; }
  // 正在填设置项、或正盯着历史某一期：这一轮先不重绘，免得把输入清空 / 把画面拉回最近一期
  const ae = document.activeElement;
  if (booted && !force && isViewingHistory()) { paintFresh(false, '在看历史期 · 暂停自动刷新'); return; }
  if (booted && !force && ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) { paintFresh(false); return; }
  lastSig = sig;
  const y = window.scrollY;
  try {
    await loadAll(st);
    booted = true;
    paintFresh(false);
  } catch (e) {
    paintFresh(true);
    if (!booted) $('leadLine').textContent = `加载失败：${e.message}`;
  }
  // 内容高度变了也把视口放回原处，别让人正看着的行突然跑到屏幕外
  if (Math.abs(window.scrollY - y) > 4) window.scrollTo(0, y);
}
autoTick(true);
setInterval(() => { autoTick(); }, 60e3);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoTick(); });
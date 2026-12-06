// /forecast 页面渲染。纯手写，不引任何库。
const $ = (id) => document.getElementById(id);
const MODELS_ALL = ['naive0', 'coin', 'mom', 'mom5', 'meanrev', 'logit', 'ens', 'liuyao', 'bazi', 'ziwei', 'cezi'];

const state = { horizon: '1d', window: 30, model: 'compare', sim: false };

const fmt = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toFixed(d));
const signed = (v, d = 2) => {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(d)}%`;
};
const cls = (v) => (v > 0.1 ? 'up' : v < -0.1 ? 'down' : 'flat');
const arrow = (v) => (v > 0.1 ? '↑' : v < -0.1 ? '↓' : '→');
const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);
const hourOf = (ts) => new Date(ts).toISOString().slice(0, 13).replace('T', ' ');

async function api(path, body) {
  const opt = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {};
  const res = await fetch(path, opt);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

function msg(t) { $('fcMsg').textContent = t; }

// ---------- 今日 / 昨日 ----------
function renderToday(st) {
  const d = state.horizon;
  $('fcSettleTitle').textContent = d === '1h' ? '上一小时结算' : '昨日结算';
  if (d === '1h') {
    const cur = st.hourCur || [];
    const next = (cur.length ? cur : st.hourNext) || [];
    const last = st.hourLast || [];
    $('fcTodayNote').textContent = next.length
      ? `${cur.length ? '本小时' : '下一小时'} ${hourOf(next[0].target_ts)} UTC`
      : '本小时预测未生成';
    $('fcToday').innerHTML = next.length ? table(next.map((r) => [
      labelOf(r.model),
      `<span class="${cls(r.pct_pred)}">${signed(r.pct_pred)}</span>`,
      fmt(r.p_up, 3),
      `${signed(r.lo)} ~ ${signed(r.hi)}`,
      r.dir_pred,
    ]), ['模型', '预测幅度', '上涨概率', '80% 区间', '方向']) : '<div class="muted">还没有本小时的预测，点「立即预测」或在 :05 等调度器。</div>';
    if (!last.length) { $('fcYesterday').innerHTML = '<div class="muted">上一小时的预测还没有结算（收线后 :05 自动结算）。</div>'; }
    if (last.length) {
      $('fcYesterday').innerHTML = table(last.map((r) => [
        labelOf(r.model),
        `<span class="${cls(r.pct_pred)}">${signed(r.pct_pred)}</span>`,
        r.actual_pct === null ? '未结算' : `<span class="${cls(r.actual_pct)}">${signed(r.actual_pct)}</span>`,
        r.hit_dir === null || r.hit_dir === undefined ? '—' : r.hit_dir ? '<span class="up">✓</span>' : '<span class="down">✗</span>',
      ]), ['模型', '预测', '实际', '命中']);
    }
    return;
  }

  const today = st.today || [];
  $('fcTodayNote').textContent = today.length ? `目标 ${dayOf(st.todayTarget)}（UTC）` : '今日预测未生成';
  $('fcToday').innerHTML = today.length ? table(today.map((r) => [
    labelOf(r.model),
    `<span class="${cls(r.pct)}">${signed(r.pct)}</span>`,
    fmt(r.pUp, 3),
    `${signed(r.lo)} ~ ${signed(r.hi)}`,
    r.dir,
    r.rerun ? '<span class="badge warn">补跑</span>' : '',
  ]), ['模型', '预测幅度', '上涨概率', '80% 区间', '方向', '']) : '<div class="muted">还没有今天的预测。日线在当地 UTC 01:00 自动生成，也可点「立即预测」。</div>';

  const y = st.yesterday || [];
  if (!y.length) {
    $('fcYesterday').innerHTML = '<div class="muted">昨天没有真实预测记录（首次部署当天），从今天起才会进账。回填的模拟数据不计入这里。</div>';
    return;
  }
  $('fcYesterday').innerHTML = table(y.map((r) => [
    labelOf(r.model),
    `<span class="${cls(r.pct_pred)}">${signed(r.pct_pred)}</span>`,
    r.actual_pct === null ? '未结算' : `<span class="${cls(r.actual_pct)}">${signed(r.actual_pct)} ${arrow(r.actual_pct)}</span>`,
    r.hit_dir === null || r.hit_dir === undefined ? '—' : r.hit_dir ? '<span class="up">✓</span>' : '<span class="down">✗</span>',
    r.abs_err === null || r.abs_err === undefined ? '—' : fmt(r.abs_err),
    r.suspicious ? '<span class="badge warn">数据可疑</span>' : '',
  ]), ['模型', '预测', '实际', '命中', '绝对误差', '']);
}

function table(rows, head) {
  return `<table class="fc"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>`
    + rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')
    + '</tbody></table>';
}

// ---------- 曲线 ----------
// 一条曲线 = 一个模型在窗口内的预测序列；实际只有一条，按 ts 对齐叠上去。
const CHART_MODELS = ['ens', 'liuyao', 'bazi', 'ziwei', 'cezi'];
const COLOR = { ens: '#c05621', liuyao: '#1f5f9e', bazi: '#2f7d5a', ziwei: '#8a4f9e', cezi: '#0f7b8a' };
const ACTUAL = '#8b5e34';
const MODEL_LABEL = { ens: '统计派', liuyao: '六爻', bazi: '八字', ziwei: '紫微', cezi: '测字' };
const labelOf = (m) => MODEL_LABEL[m] || m;

const GEO = { W: 1080, padL: 44, padR: 14 };

function svgMulti(lines, pts, { height = 240, mode = 'pct' } = {}) {
  const W = GEO.W;
  const padL = GEO.padL; const padR = GEO.padR; const padT = 12; const padB = 22;
  const n = pts.length;
  if (n < 2) return `<div class="muted">只有 ${n} 个已结算点，攒到 2 个才画得出曲线。</div>`;

  const vals = mode === 'hit'
    ? lines.flatMap((l) => l.values.filter((v) => v !== null))
    : lines.flatMap((l) => l.values.filter((v) => v !== null));
  let min = Math.min(...vals, 0); let max = Math.max(...vals, 0);
  if (mode === 'hit') { min = 0; max = 100; }
  const range = max - min || 1;
  const x = (i) => padL + (i * (W - padL - padR)) / Math.max(1, n - 1);
  const y = (v) => padT + ((max - v) / range) * (height - padT - padB);

  // 有断点（某模型某时段没预测）就连不上的点分成多段画
  const seg = (values, color, { dash = '', width = 1.6 } = {}) => {
    const segs = [];
    let cur = [];
    values.forEach((v, i) => {
      if (v === null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(`${x(i)},${y(v)}`);
    });
    if (cur.length) segs.push(cur);
    return segs.map((c) => `<polyline points="${c.join(' ')}" fill="none" stroke="${color}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ''} />`).join('');
  };

  const zero = mode === 'pct' ? `<line x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}" stroke="#d9cfbe" stroke-width="1" />` : '';
  const fifty = mode === 'hit' ? `<line x1="${padL}" x2="${W - padR}" y1="${y(50)}" y2="${y(50)}" stroke="#d9cfbe" stroke-dasharray="3 3" />` : '';
  const labels = [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor(n * 3 / 4), n - 1].map((i) => {
    const t = state.horizon === '1h' ? hourOf(pts[i]).slice(5) : dayOf(pts[i]).slice(5);
    return `<text x="${x(i)}" y="${height - 6}" font-size="10" fill="#9b9184" text-anchor="middle">${t}</text>`;
  }).join('');
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = max - f * range;
    return `<text x="${padL - 6}" y="${y(v) + 3}" font-size="10" fill="#9b9184" text-anchor="end">${mode === 'hit' ? Math.round(v) + '%' : v.toFixed(1) + '%'}</text>`;
  }).join('');

  const legend = mode === 'hit'
    ? `<div class="note">${lines.map((l) => `<span style="color:${l.color}">■ ${l.name}</span>`).join(' · ')} · 虚线上方为超过 50%</div>`
    : `<div class="note"><span style="color:${ACTUAL}">粗实线＝实际</span> · ${lines.filter((l) => l.name !== '实际').map((l) => `<span style="color:${l.color}">${l.dash ? '虚线' : '细实线'}＝${l.name}</span>`).join(' · ')}</div>`;

  const body = lines.map((l) => seg(l.values, l.color, { dash: l.dash, width: l.width })).join('');
  return `${legend}<svg viewBox="0 0 ${W} ${height}" style="width:100%;height:auto">${grid}${zero}${fifty}${body}${labels}</svg>`;
}

// 鼠标悬停：定位到最近的时段，把每条线的数值摊开
function attachHover(host, lines, pts, fmtValue) {
  if (!host) return;
  const svg = host.querySelector('svg');
  if (!svg || pts.length < 2) return;
  host.style.position = 'relative';
  let tip = host.querySelector('.fc-tip');
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'fc-tip';
    tip.style.cssText = 'position:absolute;display:none;z-index:5;pointer-events:none;'
      + 'background:#fffdf8;border:1px solid #e6d8bd;border-radius:8px;padding:8px 10px;'
      + 'font-size:12px;line-height:1.7;box-shadow:0 2px 10px rgba(0,0,0,.08);white-space:nowrap';
    host.appendChild(tip);
  }
  const n = pts.length;
  const step = (GEO.W - GEO.padL - GEO.padR) / Math.max(1, n - 1);

  // 竖线指示当前时段，免得只看数字不知道对的是哪一点
  const vbH = Number((svg.getAttribute('viewBox') || '').split(' ')[3]) || 240;
  const guide = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  guide.setAttribute('stroke', '#b9a68a');
  guide.setAttribute('stroke-width', '1');
  guide.setAttribute('stroke-dasharray', '3 3');
  guide.setAttribute('y1', 12);
  guide.setAttribute('y2', vbH - 22);
  guide.style.display = 'none';
  svg.appendChild(guide);

  const idxAt = (clientX) => {
    const r = svg.getBoundingClientRect();
    const vx = ((clientX - r.left) / r.width) * GEO.W;
    const i = Math.round((vx - GEO.padL) / step);
    return { i: Math.max(0, Math.min(n - 1, i)), r };
  };
  svg.addEventListener('mousemove', (e) => {
    const { i, r } = idxAt(e.clientX);
    const t = state.horizon === '1h' ? hourOf(pts[i]) : dayOf(pts[i]);
    const rows = lines.map((l) => {
      const v = l.values[i];
      return `<div><span style="color:${l.color}">■</span> ${l.name} ${v === null || v === undefined ? '—' : fmtValue(v)}</div>`;
    }).join('');
    tip.innerHTML = `<div style="color:#8a7d6a;margin-bottom:2px">${t} UTC</div>${rows}`;
    tip.style.display = 'block';
    const gx = GEO.padL + i * step;
    guide.setAttribute('x1', gx);
    guide.setAttribute('x2', gx);
    guide.style.display = '';
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    tip.style.left = `${Math.min(x + 14, r.width - 170)}px`;
    tip.style.top = `${Math.max(0, y - 10)}px`;
  });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; guide.style.display = 'none'; });
}

async function fetchSeries(model) {
  let s = await api(`/api/fc/series?horizon=${state.horizon}&window=${state.window}&model=${model}${state.sim ? '&sim=1' : ''}`);
  let simulated = state.sim;
  if (!s.length && !state.sim) {
    s = await api(`/api/fc/series?horizon=${state.horizon}&window=${state.window}&model=${model}&sim=1`);
    simulated = s.length > 0;
  }
  return { s, simulated };
}

async function renderSeries() {
  const ids = state.model === 'compare' ? CHART_MODELS
    : state.model === 'all' ? MODELS_ALL
    : [state.model];

  const got = await Promise.all(ids.map(fetchSeries));
  const anyData = got.some((g) => g.s.length);

  if (!anyData) {
    $('fcSeriesNote').textContent = '还没有已结算的数据。';
    $('fcChart').innerHTML = '<div class="muted">还没有已结算的数据。日线第一笔要等明天 UTC 00:10 结算，小时线每整点 :05 结算一次。</div>';
    $('fcChart2').innerHTML = '';
    return;
  }

  // 所有模型共用一个时间轴：ts 并集，缺的补 null（断线处理）
  const tsSet = new Set();
  got.forEach((g) => g.s.forEach((p) => tsSet.add(p.ts)));
  const pts = [...tsSet].sort((a, b) => a - b).slice(-120);

  const lines = got.map((g, k) => {
    const byTs = new Map(g.s.map((p) => [p.ts, p]));
    return {
      name: labelOf(ids[k]),
      color: COLOR[ids[k]] || '#999',
      dash: ids[k] === 'ens' ? '5 3' : '',
      width: ids.length > 3 ? 1.3 : 1.6,
      values: pts.map((ts) => (byTs.get(ts) ? byTs.get(ts).pred : null)),
      hit: pts.map((ts) => (byTs.get(ts) ? byTs.get(ts).cumHitRate : null)),
    };
  });

  // 实际只有一条：从任意模型取（同一 target 的实际涨幅相同）
  const actualByTs = new Map();
  for (const g of got) for (const p of g.s) if (p.actual !== null && !actualByTs.has(p.ts)) actualByTs.set(p.ts, p.actual);
  if (actualByTs.size) {
    lines.push({
      name: '实际', color: ACTUAL, dash: '', width: 2.2,
      values: pts.map((ts) => (actualByTs.has(ts) ? actualByTs.get(ts) : null)),
    });
  }

  const simN = Math.max(...got.map((g) => g.s.filter((x) => x.sim).length));
  const simulated = got.some((g) => g.simulated);
  const hitLines = lines.filter((l) => l.name !== '实际' && l.hit.some((v) => v !== null))
    .map((l) => ({ ...l, values: l.hit, dash: '', width: l.width }));

  $('fcSeriesNote').textContent = `${pts.length} 个时段 · ${lines.length - (actualByTs.size ? 1 : 0)} 条预测`
    + (simulated ? ' · 全部为回填模拟，不计入真实账本' : (simN ? ` · 其中含 ${simN} 个回填（模拟）` : ''));
  $('fcChart').innerHTML = svgMulti(lines, pts);
  $('fcChart2').innerHTML = hitLines.length && pts.length >= 2
    ? svgMulti(hitLines, pts, { height: 90, mode: 'hit' })
    : '';
  attachHover($('fcChart'), lines, pts, (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}%`);
  if (hitLines.length) attachHover($('fcChart2'), hitLines, pts, (v) => `${v.toFixed(1)}%`);
}

// ---------- 成绩单 ----------
async function renderStats() {
  let st = await api(`/api/fc/stats?horizon=${state.horizon}&window=${state.window}${state.sim ? '&sim=1' : ''}`);
  // 真实账本还没攒起来时，自动展示回填模拟成绩，但明确标出来
  let simulated = state.sim;
  if (!st.total && st.simCount) {
    st = await api(`/api/fc/stats?horizon=${state.horizon}&window=${state.window}&sim=1`);
    simulated = true;
  }
  $('fcStatsNote').textContent = `窗口 ${state.window === 100000 ? '全部' : state.window + ' 天'} · ${st.total} 条`
    + (simulated ? ' · 全部为回填模拟，不计入真实账本' : (st.simCount ? ` · 另有 ${st.simCount} 条回填未计入` : ''));
  const rows = st.models.map((m) => {
    const dim = m.sample === '样本不足';
    return [
      `${labelOf(m.model)}${dim ? ' <span class="badge cold">样本不足</span>' : ''}`,
      String(m.n),
      m.dirN ? `${fmt(m.hitRate, 1)}%` : '—',
      m.dirN ? `${fmt(m.ciLow, 1)}–${fmt(m.ciHigh, 1)}` : '—',
      fmt(m.mae),
      fmt(m.brier, 4),
      m.coverage === null ? '—' : `${fmt(m.coverage, 1)}%`,
    ];
  });
  $('fcStats').innerHTML = table(rows, ['模型', '样本', '方向命中', '95% 区间', 'MAE%', 'Brier', '区间覆盖']);
}

// ---------- 明细 ----------
async function renderDetail() {
  const only = $('fcOnly').value;
  const rows = await api(`/api/fc/detail?horizon=${state.horizon}&limit=60${only ? `&only=${only}` : ''}`);
  if (!rows.length) { $('fcDetail').innerHTML = '<div class="muted">没有记录。</div>'; return; }
  $('fcDetail').innerHTML = table(rows.map((r) => [
    state.horizon === '1h' ? hourOf(r.target_ts) : dayOf(r.target_ts),
    labelOf(r.model),
    `<span class="${cls(r.pct_pred)}">${signed(r.pct_pred)}</span>`,
    r.actual_pct === null ? '未结算' : `<span class="${cls(r.actual_pct)}">${signed(r.actual_pct)}</span>`,
    r.hit_dir === null || r.hit_dir === undefined ? '—' : r.hit_dir ? '<span class="up">✓</span>' : '<span class="down">✗</span>',
    r.abs_err === null || r.abs_err === undefined ? '—' : fmt(r.abs_err),
    r.sim ? '<span class="badge">回填</span>' : r.rerun ? '补跑' : '',
    r.suspicious ? '<span class="badge warn">可疑</span>' : '',
  ]), ['时间', '模型', '预测', '实际', '命中', '误差', '', '']);
}

// ---------- 备份 ----------
async function renderBackups() {
  const list = await api('/api/fc/backups');
  if (!list.length) { $('fcBackups').innerHTML = '<div class="muted">还没有备份。每天 UTC 03:00 自动一次。</div>'; return; }
  $('fcBackups').innerHTML = list.map((b) => `
    <div class="sv-row">
      <span class="grow">${new Date(b.created_at).toLocaleString('zh-CN')} · ${Math.round(b.bytes / 1024)}KB · ${b.kind}</span>
      <button data-dl="${b.file}">下载</button>
      <button data-rs="${b.file}">恢复</button>
    </div>`).join('');
  $('fcBackups').querySelectorAll('[data-dl]').forEach((el) => el.addEventListener('click', () => {
    location.href = `/api/fc/backup-file?file=${encodeURIComponent(el.dataset.dl)}`;
  }));
  $('fcBackups').querySelectorAll('[data-rs]').forEach((el) => el.addEventListener('click', async () => {
    const name = el.dataset.rs.split('/').pop();
    if (!confirm(`用备份 ${name} 覆盖当前数据库？\n\n会先自动给现状拍一张 pre-restore 快照，恢复失败可回退。`)) return;
    try {
      const r = await api('/api/fc/restore', { file: el.dataset.rs });
      const d = r.before && r.after ? `\n预测 ${r.before.forecasts}→${r.after.forecasts} 条，成绩 ${r.before.scores}→${r.after.scores} 条` : '';
      alert(`已恢复。${d}\n快照（可回退）：${r.snapshot.split('/').pop()}`);
      await loadAll();
    } catch (e) { alert(`恢复失败：${e.message}`); }
  }));
}

// ---------- 运行 ----------
function fmtDur(sec) {
  if (sec == null) return '—';
  const h = Math.floor(sec / 3600); const m = Math.floor((sec % 3600) / 60);
  return h ? `${h} 小时 ${m} 分` : `${m} 分`;
}

async function renderHealth() {
  const h = await api('/api/fc/health');
  const tick = h.tickAgoSec == null ? '未运行'
    : h.tickAgoSec < 90 ? `${h.tickAgoSec} 秒前` : `⚠ ${Math.round(h.tickAgoSec / 60)} 分钟前`;
  const od = h.overdue || {};
  const odTxt = (od['1h'] || od['1d']) ? ` · 到期未结 1h ${od['1h']} / 1d ${od['1d']}` : ' · 无积压';
  $('fcHealthNote').textContent = `Node ${h.node} · 已运行 ${fmtDur(h.uptime)} · 待结算 1h ${h.pending['1h']} / 1d ${h.pending['1d']}${odTxt}`;

  const rows = h.candles.map((c) => [c.exchange, c.interval, String(c.n), c.last ? new Date(c.last).toLocaleString('zh-CN') : '—', `${c.ageMin} 分钟前`]);
  const jobRows = h.jobs24.map((j) => [`${j.name}${j.horizon ? ' ' + j.horizon : ''}`, j.ok ? '成功' : '失败', String(j.n)]);
  const due = `下一个小时结算 ${new Date(h.due.hourSettle).toLocaleTimeString('zh-CN')} · 日线结算 ${new Date(h.due.daySettle).toLocaleString('zh-CN')}`;

  $('fcHealth').innerHTML =
    `<div class="note" style="margin-bottom:8px">调度心跳：${tick}　·　${due}</div>`
    + `<div style="font-weight:600;margin:6px 0 4px">行情</div>`
    + table(rows, ['交易所', '周期', '根数', '最后一根', '距今'])
    + `<div style="font-weight:600;margin:12px 0 4px">近 24 小时任务</div>`
    + (jobRows.length ? table(jobRows, ['任务', '结果', '次数']) : '<div class="muted">没有任务记录</div>')
    + `<div class="note" style="margin-top:8px">库 ${Math.round(h.dbBytes / 1024)}KB · 真实预测 ${h.forecasts.real} 条 · 已结算 ${h.forecasts.scored} 条 · 回填 ${h.forecasts.sim} 条（不计成绩）</div>`;
}

// ---------- 总加载 ----------
async function loadAll() {
  const st = await api('/api/fc/status');
  $('fcTick').textContent = `调度器最近一次运行：${st.lastTick ? new Date(st.lastTick).toLocaleTimeString('zh-CN') : '未运行'} · 行情 ${st.candles['1d']}/${st.candles['1h']} 根 · 库 ${Math.round(st.dbBytes / 1024)}KB`;
  renderToday(st);
  await Promise.all([renderSeries(), renderStats(), renderDetail(), renderBackups(), renderHealth()]);
  const cfg = await api('/api/fc/settings');
  $('fcHookMsg').textContent = cfg.configured ? '已配置' : '未配置';
}

// ---------- 事件 ----------
[...document.querySelectorAll('.fc-tabs [data-h]')].forEach((b) => b.addEventListener('click', () => {
  state.horizon = b.dataset.h;
  [...document.querySelectorAll('.fc-tabs [data-h]')].forEach((x) => x.classList.toggle('on', x === b));
  loadAll();
}));
$('fcWindow').addEventListener('change', (e) => { state.window = Number(e.target.value); loadAll(); });
$('fcModel').innerHTML = [['compare', '五条对比（统计派/六爻/八字/紫微/测字）'], ['all', `全部 ${MODELS_ALL.length} 条`]]
  .concat(MODELS_ALL.map((m) => [m, `只看 ${labelOf(m)}`]))
  .map(([v, t]) => `<option value="${v}"${v === state.model ? ' selected' : ''}>${t}</option>`).join('');
$('fcModel').addEventListener('change', (e) => { state.model = e.target.value; renderSeries(); });
$('fcOnly').addEventListener('change', renderDetail);
$('fcSim').addEventListener('change', (e) => { state.sim = e.target.checked; loadAll(); });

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
  renderBackups();
});
$('fcSaveHook').addEventListener('click', async () => {
  try {
    const r = await api('/api/fc/settings', { feishuWebhook: $('fcHook').value });
    $('fcHookMsg').textContent = r.configured ? '已配置' : '未配置';
    $('fcHook').value = '';
  } catch (e) { $('fcHookMsg').textContent = `失败：${e.message}`; }
});
$('fcPush').addEventListener('click', async () => {
  $('fcHookMsg').textContent = '发送中…';
  try {
    const r = await api('/api/fc/push', {});
    $('fcHookMsg').textContent = r.ok ? '已发送' : `失败：${r.reason || '未知'}`;
  } catch (e) { $('fcHookMsg').textContent = `失败：${e.message}`; }
});

// 支持 #h=1h 直接进小时面板，#sim=1 打开回填视图（截图/自查用）
const hm = location.hash.match(/h=(1d|1h)/);
if (hm) {
  state.horizon = hm[1];
  [...document.querySelectorAll('.fc-tabs [data-h]')].forEach((x) => x.classList.toggle('on', x.dataset.h === state.horizon));
}
if (/sim=1/.test(location.hash)) { state.sim = true; $('fcSim').checked = true; }

loadAll().catch((e) => { $('fcTick').textContent = `加载失败：${e.message}`; });
setInterval(() => { loadAll().catch(() => {}); }, 60e3);

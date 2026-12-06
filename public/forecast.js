// /forecast 页面渲染。纯手写，不引任何库。
const $ = (id) => document.getElementById(id);
const MODELS = ['naive0', 'coin', 'mom', 'mom5', 'meanrev', 'logit', 'ens'];

const state = { horizon: '1d', window: 30, model: 'ens', sim: false };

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
      r.model,
      `<span class="${cls(r.pct_pred)}">${signed(r.pct_pred)}</span>`,
      fmt(r.p_up, 3),
      `${signed(r.lo)} ~ ${signed(r.hi)}`,
      r.dir_pred,
    ]), ['模型', '预测幅度', '上涨概率', '80% 区间', '方向']) : '<div class="muted">还没有本小时的预测，点「立即预测」或在 :05 等调度器。</div>';
    if (!last.length) { $('fcYesterday').innerHTML = '<div class="muted">上一小时的预测还没有结算（收线后 :05 自动结算）。</div>'; }
    if (last.length) {
      $('fcYesterday').innerHTML = table(last.map((r) => [
        r.model,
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
    r.model,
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
    r.model,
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
function svgChart(series, { height = 230, mode = 'pct' } = {}) {
  const W = 1080;
  const padL = 44; const padR = 14; const padT = 12; const padB = 22;
  if (!series.length) return '<div class="muted">还没有已结算的数据。</div>';
  // 一个点连不成线，画出来只有一堆空轴：直说样本不够
  if (series.length < 2) return `<div class="muted">只有 1 个已结算点，攒到 2 个才画得出曲线（窗口内已结算 ${series.length} 条）。</div>`;
  const n = series.length;
  const vals = mode === 'hit'
    ? series.map((s) => s.cumHitRate).filter((v) => v !== null)
    : series.flatMap((s) => [s.pred, s.actual, s.lo, s.hi]);
  let min = Math.min(...vals); let max = Math.max(...vals);
  if (mode === 'hit') { min = 0; max = 100; } else { min = Math.min(min, 0); max = Math.max(max, 0); }
  const range = max - min || 1;
  const x = (i) => padL + (i * (W - padL - padR)) / Math.max(1, n - 1);
  const y = (v) => padT + ((max - v) / range) * (height - padT - padB);

  const line = (arr, color, dash = '') => {
    const pts = arr.map((v, i) => `${x(i)},${y(v)}`).join(' ');
    return `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" ${dash ? `stroke-dasharray="${dash}"` : ''} />`;
  };

  let marks = '';
  if (mode === 'pct') {
    // 80% 区间：画成浅色带，只看最后一根不够，这里用每根的上下沿连线
    marks = line(series.map((s) => s.hi), '#e6d7c3', '4 3') + line(series.map((s) => s.lo), '#e6d7c3', '4 3');
  }
  const zero = mode === 'pct' ? `<line x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}" stroke="#d9cfbe" stroke-width="1" />` : '';
  const fifty = mode === 'hit' ? `<line x1="${padL}" x2="${W - padR}" y1="${y(50)}" y2="${y(50)}" stroke="#d9cfbe" stroke-dasharray="3 3" />` : '';
  const labels = [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor(n * 3 / 4), n - 1].map((i) => {
    const s = series[i];
    const t = state.horizon === '1h' ? hourOf(s.ts).slice(5) : dayOf(s.ts).slice(5);
    return `<text x="${x(i)}" y="${height - 6}" font-size="10" fill="#9b9184" text-anchor="middle">${t}</text>`;
  }).join('');
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = mode === 'hit' ? max - f * range : max - f * range;
    return `<text x="${padL - 6}" y="${y(v) + 3}" font-size="10" fill="#9b9184" text-anchor="end">${mode === 'hit' ? Math.round(v) + '%' : v.toFixed(1) + '%'}</text>`;
  }).join('');

  const legend = mode === 'hit'
    ? `<div class="note">累计方向命中率（虚线上方为超过 50%）</div>`
    : `<div class="note"><span style="color:#8b5e34">实线＝实际</span> · <span style="color:#c05621">虚线＝预测</span> · 浅色带＝80% 区间</div>`;

  return `${legend}<svg viewBox="0 0 ${W} ${height}" style="width:100%;height:auto">${grid}${zero}${fifty}${marks}`
    + (mode === 'hit' ? line(series.map((s) => s.cumHitRate ?? 0), '#1f5f9e') : line(series.map((s) => s.actual), '#8b5e34') + line(series.map((s) => s.pred), '#c05621', '5 3'))
    + `${labels}</svg>`;
}

async function renderSeries() {
  let s = await api(`/api/fc/series?horizon=${state.horizon}&window=${state.window}&model=${state.model}${state.sim ? '&sim=1' : ''}`);
  let simulated = state.sim;
  if (!s.length && !state.sim) {
    s = await api(`/api/fc/series?horizon=${state.horizon}&window=${state.window}&model=${state.model}&sim=1`);
    simulated = s.length > 0;
  }
  const simN = s.filter((x) => x.sim).length;
  $('fcSeriesNote').textContent = `${s.length} 个点 · 模型 ${state.model}`
    + (simulated ? ' · 全部为回填模拟，不计入真实账本' : (simN ? ` · 其中 ${simN} 个回填（模拟）` : ''));
  if (!s.length) {
    // 还没结算就只留一句空态，别把两张图各自吐一遍"没有数据"
    $('fcChart').innerHTML = '<div class="muted">还没有已结算的数据。</div>';
    $('fcChart2').innerHTML = '';
  } else {
    $('fcChart').innerHTML = svgChart(s.slice(-120));
    $('fcChart2').innerHTML = svgChart(s.filter((x) => x.cumHitRate !== null).slice(-120), { height: 90, mode: 'hit' });
  }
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
      `${m.model}${dim ? ' <span class="badge cold">样本不足</span>' : ''}`,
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
    r.model,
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
$('fcModel').innerHTML = MODELS.map((m) => `<option value="${m}">${m}</option>`).join('');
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

// 支持 #h=1h 直接进小时面板
const hm = location.hash.match(/h=(1d|1h)/);
if (hm) {
  state.horizon = hm[1];
  [...document.querySelectorAll('.fc-tabs [data-h]')].forEach((x) => x.classList.toggle('on', x.dataset.h === state.horizon));
}

loadAll().catch((e) => { $('fcTick').textContent = `加载失败：${e.message}`; });
setInterval(() => { loadAll().catch(() => {}); }, 60e3);

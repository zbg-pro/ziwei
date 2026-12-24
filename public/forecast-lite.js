// 预测台简洁版（D3）：L0 一句话结论 → L1 三条依据 → L2 横向对照 → L3 推演过程。
// 只读现有 /api/fc/*，不改旧页；所有数字沿用后端 live 口径与门槛，不另造结论。
import { M, esc } from '/forecast/core.js';

const $ = (id) => document.getElementById(id);
const LABEL = {
  ok: '已达标 · 有结论', insufficient: '样本不足 · 不下判断', pending: '未收盘',
  missing: '数据缺失', unreliable: '数据可疑 · 不计成绩',
};
const STATE_CLASS = { ok: 'ok', insufficient: '', pending: '', missing: 'bad', unreliable: 'bad' };
const fmt = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
const signed = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(d)}`);
const nameOf = (id) => (M[id] && M[id].name) || id;
const stamp = (ts, horizon) => {
  if (!Number.isFinite(ts)) return '—';
  const s = new Date(ts).toISOString();
  return horizon === '1h' ? `${s.slice(0, 10)} ${s.slice(11, 16)} UTC 这一小时` : `${s.slice(0, 10)} UTC 这一天`;
};

const state = { horizon: '1d', timer: null };

async function api(path) {
  const res = await fetch(path, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function renderL0(cur, last) {
  // 本期还未收盘时，先给"本期怎么押"的一句话；上一期已结算结论放进小字，不抢主线。
  const shown = cur || last;
  const el = $('l0state');
  el.textContent = cur ? `本期 · ${LABEL[cur.state] || cur.state}` : '暂无本期记录';
  el.className = `state ${STATE_CLASS[shown?.state] || ''}`;
  $('l0title').textContent = shown?.title || '暂无结论';
  $('l0line').textContent = (shown?.lines && shown.lines[0]) || '后台还没有生成该周期的结论。';

  const bits = [];
  if (shown?.targetTs) bits.push(`本期：${stamp(shown.targetTs, state.horizon)}`);
  if (shown?.lines && shown.lines[1]) bits.push(shown.lines[1]);
  if (last && last.targetTs !== cur?.targetTs) {
    bits.push(`上一期（${stamp(last.targetTs, state.horizon)}）：${LABEL[last.state] || last.state} · ${last.title || ''}`);
  }
  $('l0meta').innerHTML = bits.map((b) => `<span>${esc(b)}</span>`).join('');
}

function renderL1(verdict, stats, status) {
  const cur = verdict.cur || {};
  const last = verdict.last || null;
  const models = (stats.models || []);
  const core = models.filter((m) => m.tier === 'core');
  const coreTxt = core.length
    ? core.map((m) => {
      const hit = m.dirN >= 30 && m.hitRate !== null ? `命中 ${fmt(m.hitRate, 1)}%` : `样本不足（${m.dirN} 次可判）`;
      return `<b>${esc(nameOf(m.model))}</b>：${hit}，扣成本每笔 ${signed(m.netPerBet, 3)}%`;
    }).join('；')
    : '核心组还没有可展示的赛前记录';

  const lastSettle = last && (last.lines || []).find((l) => /^结算来源/.test(l));
  const span = stats.dataSpanDays !== null && stats.dataSpanDays !== undefined ? `${fmt(stats.dataSpanDays, 1)} 天` : '—';
  const versions = (stats.vers || []).length;

  const curTxt = cur.state === 'pending'
    ? (cur.lines || []).slice(1, 3).join(' ') || (cur.lines || [])[0] || '未收盘'
    : (cur.lines || []).slice(1, 3).join(' ') || (cur.lines || [])[0] || '—';

  const cards = [
    ['① 本期怎么押', curTxt],
    ['② 核心组最近怎么样', coreTxt],
    ['③ 数据与结算', `行情跨度 ${span} · 窗口 ${stats.window} 天 · 版本 ${versions} 个${lastSettle ? `\n${lastSettle}` : ''}`],
  ];
  $('l1cards').innerHTML = cards.map(([h, body]) => `<div class="card"><h3>${h}</h3><p>${esc(body)}</p></div>`).join('');
}

function fmtHit(m) {
  if (m.dirN === 0) return '<span class="muted">—</span>';
  if (m.dirN < 30) return `<span class="muted">样本不足（${m.dirN}）</span>`;
  const ci = m.ciLow !== null && m.ciHigh !== null ? ` <span class="muted">[${fmt(m.ciLow, 1)}–${fmt(m.ciHigh, 1)}]</span>` : '';
  return `${fmt(m.hitRate, 1)}%${ci}`;
}

function tableHtml(models, withTier = false) {
  if (!models.length) return '<p class="hint">没有可展示的记录（该口径下尚无已结算预测）。</p>';
  const head = ['方法', '可判', '命中 [95%CI]', '扣成本/笔', '累计%', ...(withTier ? ['分组'] : []), '样本'];
  const rows = models.map((m) => {
    const netCls = m.netPerBet > 0 ? 'up' : m.netPerBet < 0 ? 'down' : 'muted';
    const tierTxt = m.tier === 'core' ? '核心组' : m.tier === 'baseline' ? '基线' : m.tier === 'divine' ? '术数实验' : '观察席';
    return `<tr>
      <td>${esc(nameOf(m.model))}</td>
      <td>${m.dirN}</td>
      <td>${fmtHit(m)}</td>
      <td class="${netCls}">${signed(m.netPerBet, 3)}</td>
      <td class="${netCls}">${signed(m.netSum, 2)}</td>
      ${withTier ? `<td class="muted">${tierTxt}</td>` : ''}
      <td class="muted">${esc(m.sample || '')}</td>
    </tr>`;
  }).join('');
  return `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
}

function renderL2(stats) {
  const models = stats.models || [];
  const main = [
    ...models.filter((m) => m.tier === 'core'),
    ...models.filter((m) => m.tier === 'baseline'),
  ];
  const other = models.filter((m) => m.tier !== 'core' && m.tier !== 'baseline');
  $('l2table').innerHTML = tableHtml(main);
  $('l2fold').hidden = other.length === 0;
  if (other.length) {
    $('l2foldSummary').textContent = `观察席与术数实验组（${other.length} 条，点开查看，不参与核心组强弱）`;
    $('l2other').innerHTML = tableHtml(other);
  }
}

function renderL3(verdict, stats, status) {
  const blocks = [];
  for (const [tag, v] of [['本期', verdict.cur], ['上一期', verdict.last]]) {
    if (!v) continue;
    blocks.push(`<div class="hint"><b>${tag} · ${esc(stamp(v.targetTs, state.horizon))} · ${esc(LABEL[v.state] || v.state)}</b></div>`
      + `<ul class="lines">${(v.lines || []).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`);
  }
  $('l3verdict').innerHTML = blocks.join('') || '<p class="hint">暂无结论记录。</p>';
  $('l3all').innerHTML = tableHtml(stats.models || [], true);

  let rows = [];
  if (state.horizon === '1d') {
    rows = (status.today || []).map((r) => ({ model: r.model, dir: r.dir, pUp: r.pUp, pct: r.pct, lo: r.lo, hi: r.hi, rerun: r.rerun }));
  } else {
    const src = (status.hourCur && status.hourCur.length) ? status.hourCur : (status.hourNext || []);
    rows = src.map((r) => ({ model: r.model, dir: r.dir_pred, pUp: r.p_up, pct: r.pct_pred, lo: r.lo, hi: r.hi, rerun: !!r.rerun }));
  }
  const dirTxt = { up: '看涨', down: '看跌', flat: '看平', abstain: '弃权' };
  $('l3pred').innerHTML = rows.length
    ? `<table><thead><tr><th>方法</th><th>方向</th><th>上涨概率</th><th>预测幅度%</th><th>80%区间</th><th>时机</th></tr></thead><tbody>${rows.map((r) => `<tr>
        <td>${esc(nameOf(r.model))}</td>
        <td>${dirTxt[r.dir] || esc(r.dir || '—')}</td>
        <td>${r.pUp === null || r.pUp === undefined ? '—' : fmt(Number(r.pUp) * 100, 1) + '%'}</td>
        <td>${r.pct === null || r.pct === undefined ? '—' : signed(r.pct, 2)}</td>
        <td class="muted">${r.lo === null || r.lo === undefined ? '—' : `${signed(r.lo, 2)} ~ ${signed(r.hi, 2)}`}</td>
        <td class="muted">${r.rerun ? '补算' : '赛前'}</td>
      </tr>`).join('')}</tbody></table>`
    : '<p class="hint">本期还没有逐条预测记录。</p>';

  $('l3foot').textContent = `周期 ${state.horizon} · 窗口 ${stats.window} 天 · 口径 live（只算赛前真实预测）· 代码版本 ${verdict.codeVer || '—'}`;
}

async function load(horizon) {
  state.horizon = horizon;
  document.querySelectorAll('#hzSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.h === horizon)));
  const windowDays = horizon === '1d' ? 365 : 90;
  try {
    const [verdict, stats, status] = await Promise.all([
      api(`/api/fc/verdict?horizon=${horizon}`),
      api(`/api/fc/stats?horizon=${horizon}&window=${windowDays}&scope=live`),
      api('/api/fc/status'),
    ]);
    renderL0(verdict.cur, verdict.last);
    renderL1(verdict, stats, status);
    renderL2(stats);
    renderL3(verdict, stats, status);
  } catch (e) {
    $('l0state').textContent = '读取失败';
    $('l0state').className = 'state bad';
    $('l0title').textContent = '接口暂时读不到数据';
    $('l0line').textContent = `原因：${e.message}。请稍后重试，或到旧版详情页查看。`;
  }
}

document.querySelectorAll('#hzSeg button').forEach((b) => {
  b.addEventListener('click', () => {
    if (b.dataset.h !== state.horizon) load(b.dataset.h);
  });
});
load(state.horizon);

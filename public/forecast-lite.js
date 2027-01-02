// 预测台简洁版（D3）：L0 一句话结论 → L1 三条依据 → L2 横向对照 → L3 推演过程。
// 只读现有 /api/fc/*，不改旧页；所有数字沿用后端 live 口径与门槛，不另造结论。
import { M, esc, bjFull } from '/forecast/core.js';
import { bjTimeText, bjText } from '/forecast/time.js';

const $ = (id) => document.getElementById(id);
const LABEL = {
  ok: '已达标 · 有结论', insufficient: '样本不足 · 不下判断', pending: '未收盘',
  missing: '数据缺失', unreliable: '数据可疑 · 不计成绩',
};
const STATE_CLASS = { ok: 'ok', insufficient: '', pending: '', missing: 'bad', unreliable: 'bad' };
const fmt = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
const signed = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(d)}`);
const nameOf = (id) => (M[id] && M[id].name) || id;
// 时间一律北京时间（固定 UTC+8，不跟电脑时区走）；K 线本身按 UTC 切，所以日线会点明北京起算点
const stamp = (ts, horizon) => {
  if (!Number.isFinite(ts)) return '—';
  const a = bjFull(ts);
  if (horizon === '1h') {
    const b = bjFull(ts + 3600e3);
    return `北京 ${a.slice(5, 16)}–${b.slice(11, 16)} 这一小时`;
  }
  return `北京 ${a.slice(5, 16)} 起这一天`;
};

const state = { horizon: '1d', timer: null };
// 与旧版互通：?h=1h / #h=1h 进小时线；默认日线；链接与旧版双向同步周期
{
  const qh = new URLSearchParams(location.search).get('h');
  if (qh === '1h' || /h=1h/.test(location.hash)) state.horizon = '1h';
}

async function api(path) {
  const res = await fetch(path, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// 波动档位：只说"现在风多大"，不说"会动多少"。口径见 forecast/domain/vol.mjs
function renderVol(v) {
  const el = $('l0vol');
  if (!el) return;
  if (!v || v.error || !v.env || v.env.idx === null || v.env.idx === undefined) { el.hidden = true; return; }
  const lv = v.levels[v.env.idx];
  const quiet = v.levels[0];
  const ratio = (lv.meanAbs && quiet.meanAbs && quiet.meanAbs > 0)
    ? `，是安静档（${fmt(quiet.meanAbs, 2)}%）的 ${(lv.meanAbs / quiet.meanAbs).toFixed(1)} 倍` : '';
  const segs = v.levels.map((l, i) => `<span class="vb-seg${i === v.env.idx ? ' on' : ''}">${esc(l.level)}</span>`).join('');
  el.innerHTML = `<div class="vb-row"><span class="vb-k">风级</span><span class="vb-bar">${segs}</span></div>`
    + `<div class="vb-txt">现在处在 <b>${esc(v.env.level)}</b>：这一档历史上平均动 ${fmt(lv.meanAbs, 2)}%${ratio}。</div>`
    + `<div class="vb-note">${esc(v.note || '')}</div>`;
  el.hidden = false;
}

function renderL0(cur, last, vol) {
  // 本期还未收盘时，先给"本期怎么押"的一句话；上一期已结算结论放进小字，不抢主线。
  const shown = cur || last;
  const pending = shown?.state === 'pending';
  const span = shown?.targetTs ? stamp(shown.targetTs, state.horizon) : '';
  const ls = shown?.lines || [];

  // 未收盘时"未收盘"三个字以前会在徽章/标题/正文里各出现一次，等于三行都在说"还没收盘"，
  // 读者得不到任何信息。所以：徽章只说状态，标题点明是哪一期，正文换成"各家怎么押"这条真内容。
  const el = $('l0state');
  el.textContent = shown ? (LABEL[shown.state] || shown.state) : '暂无本期记录';
  el.className = `state ${STATE_CLASS[shown?.state] || ''}`;
  $('l0title').textContent = pending
    ? `本期${span ? `（${span}）` : ''}还没收盘，先看各家怎么押`
    : (shown?.title || '暂无结论');
  const dirLine = pending ? ls.find((l) => /条预测|看涨/.test(l)) : null;
  // L1 会把"看涨/看跌/看平/弃权"逐项铺开，这一层只给一句能当结论读的话：多空有没有拉开
  const duo = dirLine && dirLine.match(/看涨\s*(\d+)\s*\/\s*看跌\s*(\d+)/);
  let brief = dirLine ? bjTimeText(dirLine) : '';
  if (duo) {
    const d = Number(duo[1]) - Number(duo[2]);
    const unit = state.horizon === '1h' ? '这一小时' : '这一天';
    brief = `${unit} ${duo[1]} 条押涨、${duo[2]} 条押跌`
      + `${Math.abs(d) <= 1 ? '——多空几乎对半，各家没拉开分歧' : d > 0 ? '——押涨的占多数' : '——押跌的占多数'}`
      + '，收盘后自动换成谁对谁错。';
  }
  $('l0line').textContent = brief || (ls[0] ? bjTimeText(ls[0]) : '后台还没有生成该周期的结论。');

  // 这一行只补"上一期怎么样"：本期的时段已经在标题里，别重复
  const bits = [];
  if (last && last.targetTs !== cur?.targetTs) {
    // 上一期只要结算完了，就把"涨跌多少、几条表态、对几错几"摆出来。
    // 以前这里只印状态标签，于是明明算出了 -0.6%、对 2 错 4，读者只看到"样本不足"——信息断裂。
    // "样本不足"指的是"谁更准"下不了结论，不是"这一期没结果"，两件事不能混。
    const sl = (last.evidence && last.evidence.slot) || null;
    const head = `上一期（${stamp(last.targetTs, state.horizon)}）`;
    if (sl && Number.isFinite(sl.actualPct) && sl.said) {
      const dirWord = sl.dirActual === 'up' ? '涨' : sl.dirActual === 'down' ? '跌' : '平';
      bits.push(`${head}：${dirWord} ${sl.actualPct > 0 ? '+' : ''}${fmt(sl.actualPct, 2)}% · ${sl.said} 条表态对 ${sl.right} 错 ${sl.wrong}`);
    } else if (sl && Number.isFinite(sl.actualPct)) {
      const dirWord = sl.dirActual === 'up' ? '涨' : sl.dirActual === 'down' ? '跌' : '平';
      bits.push(`${head}：${dirWord} ${sl.actualPct > 0 ? '+' : ''}${fmt(sl.actualPct, 2)}% · 各家都弃权或判平，没对错可比`);
    } else {
      bits.push(`${head}：${LABEL[last.state] || last.state}`);
    }
  }
  $('l0meta').innerHTML = bits.map((b) => `<span>${esc(b)}</span>`).join('');
  renderVol(vol);
}

const bjOf = (v) => {
  if (v === null || v === undefined) return '—';
  const ms = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(ms) ? bjText(ms) : '—';
};

function renderL1(verdict, stats, status) {
  const cur = verdict.cur || {};
  const last = verdict.last || null;
  const models = (stats.models || []);

  // ① 本期怎么押：给"各家押了哪边"的分布（不再重复 L0 那句结论，否则剥到第二层还是同一句话）
  const DIR_CN = { up: '看涨', down: '看跌', flat: '看平', abstain: '弃权' };
  const nowRows = state.horizon === '1d'
    ? (status.today || []).map((r) => ({ model: r.model, dir: r.dir }))
    : ((status.hourCur && status.hourCur.length) ? status.hourCur : (status.hourNext || []))
      .map((r) => ({ model: r.model, dir: r.dir_pred }));
  const tierOfModel = new Map(models.map((m) => [m.model, m.tier]));
  const cnt = { up: 0, down: 0, flat: 0, abstain: 0 };
  for (const r of nowRows) if (cnt[r.dir] !== undefined) cnt[r.dir] += 1;
  const talk = cnt.up + cnt.down;
  const distLine = nowRows.length
    ? `${nowRows.length} 条预测：看涨 ${cnt.up} / 看跌 ${cnt.down} / 看平 ${cnt.flat} / 弃权 ${cnt.abstain}`
      + `（弃权占 ${Math.round((cnt.abstain / nowRows.length) * 100)}%，${talk === 0 ? '这一期集体不说话' : `真正表态 ${talk} 条`}）`
    : '本期还没有逐条预测记录。';
  const groupLine = (tier, label) => {
    const xs = nowRows.filter((r) => tierOfModel.get(r.model) === tier);
    if (!xs.length) return '';
    return `<div class="ev-sub" style="margin-top:6px"><b>${label}</b>：${esc(xs.map((r) => `${nameOf(r.model)} ${DIR_CN[r.dir] || r.dir}`).join(' · '))}</div>`;
  };
  const curHtml = `<div class="ev-kv"><div><span class="k">方向分布</span><span class="v">${esc(distLine)}</span></div></div>`
    + groupLine('core', '核心组')
    + groupLine('baseline', '基线')
    + groupLine('divine', '术数')
    + `<div class="ev-note">看涨/看跌加起来才是"表态"，弃权不算猜错也不算猜对；平盘（看平）两边都不下注。</div>`;

  // ② 核心组：逐条列出「状态标签 + 可判次数 + 命中/置信区间 + 扣成本每笔」
  const core = models.filter((m) => m.tier === 'core');
  let coreHtml = '';
  if (!core.length) {
    coreHtml = '<p>核心组还没有可展示的赛前记录。</p>';
  } else {
    const items = core.map((m) => {
      const samplePill = m.dirN < 30 ? '<span class="ev-pill">样本不足</span>'
        : m.sample === '偏少' ? '<span class="ev-pill">偏少</span>' : '<span class="ev-pill ok">正常</span>';
      const hitTxt = m.dirN >= 30 && m.hitRate !== null
        ? `命中 ${fmt(m.hitRate, 1)}%${m.ciLow !== null && m.ciHigh !== null ? `（95%CI ${fmt(m.ciLow, 1)}–${fmt(m.ciHigh, 1)}%）` : ''}`
        : '';
      const netCls = m.netPerBet > 0 ? 'up' : m.netPerBet < 0 ? 'down' : 'muted';
      const netTxt = Number.isFinite(m.netPerBet) ? `每笔 <b class="${netCls}">${signed(m.netPerBet, 2)}%</b>` : '每笔 —';
      const sumTxt = Number.isFinite(m.netSum) ? ` · 累计 ${signed(m.netSum, 2)}%` : '';
      return `<li class="ev-item">
        <div class="ev-main">
          <div class="ev-name">${esc(nameOf(m.model))} ${samplePill}${m.promoted ? ' <span class="ev-pill ok">术数晋级</span>' : ''}</div>
          <div class="ev-sub">可判 ${m.dirN} 次${hitTxt ? ' · ' + hitTxt : ''}</div>
        </div>
        <div class="ev-side ev-sub">${netTxt}${sumTxt}</div>
      </li>`;
    }).join('');
    const allSmall = core.every((m) => m.dirN < 30);
    coreHtml = `<ul class="ev-list">${items}</ul>${allSmall
      ? '<div class="ev-note">核心组当前都还不足 30 次可判：先看数字，不评强弱、不下结论。</div>'
      : ''}`;
  }

  // ③ 数据与结算：把口径拆成键值行 + 状态标签，避免一长串句子
  const span = stats.dataSpanDays !== null && stats.dataSpanDays !== undefined ? `${fmt(stats.dataSpanDays, 1)} 天` : '—';
  const versions = (stats.vers || []).length;
  const verCls = versions > 1 ? 'ev-pill' : 'ev-pill ok';
  const verTxt = versions > 1 ? `${versions} 个版本（混版）` : `${versions} 个版本`;
  const sm = last?.evidence?.settlement || null;
  let settleHtml = '';
  if (sm) {
    const checks = (sm.sources || []).filter((s) => s.role === 'check').map((s) => s.exchange);
    const srcTxt = checks.length
      ? `主源 ${sm.primary} ＋ 校验 ${checks.join(' / ')}`
      : `主源 ${sm.primary}（无第二源）`;
    const bad = sm.decision === 'suspicious';
    const decTxt = bad
      ? `数据可疑：价差 ${sm.spreadPct}% > ${sm.thresholdPct}%，不计成绩`
      : sm.singleSource
        ? '单源运行，未做交叉校验'
        : `交叉校验通过：最大价差 ${sm.spreadPct}% ≤ ${sm.thresholdPct}%`;
    const decCls = bad ? 'bad' : sm.singleSource ? '' : 'ok';
    const ruleTxt = `分歧规则：有第二源时最大价差 > ${sm.thresholdPct}% 标数据可疑、不计成绩${sm.legacy ? '；历史记录未单独登记来源' : ''}`;
    settleHtml = `<div class="ev-kv" style="margin-top:8px">
        <div><span class="k">来源</span><span class="v">${esc(srcTxt)}</span></div>
        <div><span class="k">校验结果</span><span class="v"><span class="ev-pill${decCls ? ' ' + decCls : ''}">${esc(decTxt)}</span></span></div>
        <div><span class="k">上一期目标收线（北京）</span><span class="v">${esc(bjOf(sm.closeTs))}</span></div>
        <div><span class="k">结算写入（北京）</span><span class="v">${esc(bjOf(sm.scoredAt))}</span></div>
      </div>
      <div class="ev-note">${esc(ruleTxt)}</div>`;
  } else {
    const lastSettle = last && (last.lines || []).find((l) => /^结算来源/.test(l));
    settleHtml = `<div class="ev-note">${esc(bjTimeText(lastSettle || '上一期暂无结算记录。'))}</div>`;
  }
  const dataHtml = `<div class="ev-kv">
      <div><span class="k">行情跨度</span><span class="v">${esc(span)} <span class="ev-sub">（窗口 ${stats.window} 天）</span></span></div>
      <div><span class="k">代码版本</span><span class="v"><span class="${verCls}">${esc(verTxt)}</span></span></div>
    </div>${settleHtml}`;

  const cards = [
    ['① 本期怎么押', curHtml],
    ['② 核心组最近怎么样', coreHtml],
    ['③ 数据与结算', dataHtml],
  ];
  $('l1cards').innerHTML = cards.map(([h, body]) => `<div class="card"><h3>${h}</h3>${body}</div>`).join('');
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
    const tierTxt = m.tier === 'core' ? (m.promoted ? '核心组（术数晋级）' : '核心组') : m.tier === 'baseline' ? '基线' : m.tier === 'divine' ? '术数实验' : '观察席';
    return `<tr>
      <td>${esc(nameOf(m.model))}${m.promoted ? ' <span class="muted" style="font-size:.68rem">术数晋级</span>' : ''}</td>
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

function renderDivine(d) {
  const host = $('l3divine');
  if (!host) return;
  if (!d) { host.innerHTML = '<p class="hint">三才明细接口暂时读不到。</p>'; return; }
  const tgt = d.targetTs ? stamp(d.targetTs, state.horizon) : '—';
  let html = `<p class="hint">协议版本 <b>${esc(d.version || '—')}</b> · 最新一期 ${esc(tgt)} · ${esc(d.note || '')}</p>`;
  const items = d.items || [];
  const withSc = items.filter((x) => x.hasSancai && x.sancai);
  const dirTxt = { up: '看涨', down: '看跌', flat: '看平', abstain: '弃权' };
  if (!items.length) {
    html += '<p class="hint">暂无术数预测记录。</p>';
  } else if (!withSc.length) {
    html += '<p class="hint">最新一期由旧版口径生成，尚无天时/地利/人和明细；下一期预测起按 sancai-v1 落库展示。</p>';
  } else {
    html += items.map((x) => {
      const sc = x.sancai;
      const ren = sc ? (sc.renAvailable ? signed(sc.ren, 2) : '中性（数据不足）') : '—';
      return `<div class="card" style="margin-top:8px">
        <h3>${esc(x.name)} · ${esc(dirTxt[x.dirPred] || x.dirPred || '—')} · 合分 ${x.score === null ? '—' : signed(x.score, 2)}</h3>
        <p><b>天时</b> ${sc ? signed(sc.tian, 2) : '—'} · <b>地利</b> ${sc ? signed(sc.di, 2) : '—'} · <b>人和</b> ${sc ? ren : '—'}
          ${x.pUp !== null && x.pUp !== undefined ? ` · 信心分 ${fmt(Number(x.pUp) * 100, 1)}%` : ''}</p>
        <p>${esc(x.detail || '')}</p>
        <p class="hint" style="margin:4px 0 0">${x.rerun ? '补算' : '赛前'} · ${esc(x.codeVer || '')}</p>
      </div>`;
    }).join('');
  }
  const rows = (d.audit || []).filter((a) => a.dirN > 0);
  if (rows.length) {
    const body = rows.map((a) => {
      const cmp = (b) => (b && b.n ? `${fmt(b.hitRate, 1)}%（n=${b.n}）` : '—');
      return `<tr>
        <td>${esc(a.name || nameOf(a.model))}</td>
        <td>${a.dirN}</td>
        <td>${fmt(a.hitRate, 1)}%${a.ciLow !== null && a.ciHigh !== null ? ` <span class="muted">[${fmt(a.ciLow, 1)}–${fmt(a.ciHigh, 1)}]</span>` : ''}</td>
        <td>${cmp(a.baseZhi)}</td>
        <td>${cmp(a.coin)}</td>
        <td>${a.placebo ? fmt(a.placebo.pValue, 3) : '—'}</td>
        <td class="muted">${esc(a.sample || '')}${a.promoted ? ' · 已晋级核心组' : ' · 未晋级核心组'}
          ${!a.promoted && a.promotion?.missing?.length ? `<br><span style="font-size:.68rem">缺：${esc(a.promotion.missing.join('；'))}</span>` : ''}</td>
      </tr>`;
    }).join('');
    html += '<h3 class="sub">预注册对照（live · 仅 sancai-v1 赛前行）</h3>'
      + `<div class="tbl"><table><thead><tr><th>方法</th><th>可判</th><th>命中 [95%CI]</th><th>时辰季节</th><th>抛硬币</th><th>placebo p</th><th>样本</th></tr></thead><tbody>${body}</tbody></table></div>`;
  } else {
    html += '<p class="hint">尚无 sancai-v1 赛前已结算样本，对照表暂空——不拿模拟/补算行充数。</p>';
  }
  host.innerHTML = html;
}

function renderL3(verdict, stats, status, divine) {
  const blocks = [];
  for (const [tag, v] of [['本期', verdict.cur], ['上一期', verdict.last]]) {
    if (!v) continue;
    blocks.push(`<div class="hint"><b>${tag} · ${esc(stamp(v.targetTs, state.horizon))} · ${esc(LABEL[v.state] || v.state)}</b></div>`
      + `<ul class="lines">${(v.lines || []).map((l) => `<li>${esc(bjTimeText(l))}</li>`).join('')}</ul>`);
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
    ? `<table><thead><tr><th>方法</th><th>方向</th><th>信心分</th><th>预测幅度%</th><th>80%区间</th><th>时机</th></tr></thead><tbody>${rows.map((r) => `<tr>
        <td>${esc(nameOf(r.model))}</td>
        <td>${dirTxt[r.dir] || esc(r.dir || '—')}</td>
        <td>${r.pUp === null || r.pUp === undefined ? '—' : fmt(Number(r.pUp) * 100, 1) + '%'}</td>
        <td>${r.pct === null || r.pct === undefined ? '—' : signed(r.pct, 2)}</td>
        <td class="muted">${r.lo === null || r.lo === undefined ? '—' : `${signed(r.lo, 2)} ~ ${signed(r.hi, 2)}`}</td>
        <td class="muted">${r.rerun ? '补算' : '赛前'}</td>
      </tr>`).join('')}</tbody></table>`
    : '<p class="hint">本期还没有逐条预测记录。</p>';

  $('l3foot').textContent = `周期 ${state.horizon} · 窗口 ${stats.window} 天 · 口径 live（只算赛前真实预测）· 代码版本 ${verdict.codeVer || '—'}`;
  renderDivine(divine);
}

async function load(horizon, silent) {
  state.horizon = horizon;
  document.querySelectorAll('#hzSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.h === horizon)));
  document.querySelectorAll('a.to-old').forEach((a) => { a.href = `/forecast?h=${horizon}`; });
  try {
    const u = new URL(location.href);
    if (u.searchParams.get('h') !== horizon) {
      u.searchParams.set('h', horizon);
      history.replaceState(null, '', `${u.pathname}${u.search}${u.hash}`);
    }
  } catch {}
  const windowDays = horizon === '1d' ? 365 : 90;
  try {
    const [verdict, stats, status, divine, vol] = await Promise.all([
      api(`/api/fc/verdict?horizon=${horizon}`),
      api(`/api/fc/stats?horizon=${horizon}&window=${windowDays}&scope=live`),
      api('/api/fc/status'),
      api(`/api/fc/divine?horizon=${horizon}&window=${windowDays}`),
      api(`/api/fc/vol?horizon=${horizon}`),
    ]);
    renderL0(verdict.cur, verdict.last, vol);
    renderL1(verdict, stats, status);
    renderL2(stats);
    renderL3(verdict, stats, status, divine);
  } catch (e) {
    if (silent) throw e;   // 后台轮询失败时不要把已经显示好的结论改成错误页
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
// ---------- 自动更新 ----------
// 和旧版同一套思路：每 60 秒检查一次，只有"结构性数据"变了才重绘（页面不会自己跳），
// 页面在后台就暂停，切回来立刻补一次。
const freshEl = $('fresh');
let lastSig = '';
let booted = false;
function paintFresh(err) {
  if (!freshEl) return;
  const t = new Date(Date.now() + 8 * 3600e3).toISOString().slice(11, 19);
  freshEl.textContent = err ? `· 更新失败（${t} 北京）` : `· 最近更新 ${t}（北京）`;
  freshEl.style.color = err ? 'var(--bad, #b4432f)' : '';
}
function sigOf(st) {
  return [
    st.todayTarget,
    (st.today || []).map((p) => `${p.dir}${p.pct}`).join(','),
    st.candles && st.candles['1h'], st.candles && st.candles['1d'],
    st.yesterdaySettlement && st.yesterdaySettlement.scored,
    st.hourLast && st.hourLast.scored,
  ].join('|');
}
async function autoTick(force) {
  if (!force && document.visibilityState === 'hidden') return;
  try {
    const st = await api('/api/fc/status');
    const sig = sigOf(st);
    if (booted && !force && sig === lastSig) { paintFresh(false); return; }
    lastSig = sig;
    const y = window.scrollY;
    await load(state.horizon, true);
    booted = true;
    paintFresh(false);
    if (Math.abs(window.scrollY - y) > 4) window.scrollTo(0, y);
  } catch {
    paintFresh(true);
  }
}
load(state.horizon).then(() => { booted = true; paintFresh(false); });
setInterval(() => { autoTick(); }, 60e3);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoTick(); });

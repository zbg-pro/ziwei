const POS = {
  巳: [1, 1], 午: [1, 2], 未: [1, 3], 申: [1, 4],
  辰: [2, 1], 酉: [2, 4],
  卯: [3, 1], 戌: [3, 4],
  寅: [4, 1], 丑: [4, 2], 子: [4, 3], 亥: [4, 4],
};
const WX_COLOR = { 木: '#2f7d32', 火: '#c0402a', 土: '#8a6d3b', 金: '#7a7a85', 水: '#1f5f9e' };

let state = null;
let curDim = null;
let curDayun = -1;
let curTab = 'chart';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- 表单 ---------- */
function lonHintText(v) {
  if (v === '' || v === null || isNaN(+v)) return '不填＝按东经 120°（北京时间基准）';
  const diff = (+v - 120) * 4; // 分钟
  const sign = diff < 0 ? '慢' : '快';
  const abs = Math.abs(diff);
  const mm = Math.floor(abs), ss = Math.round((abs - mm) * 60);
  return `真太阳时比北京时间${sign} ${mm} 分 ${ss} 秒（每差 1° 差 4 分钟）`;
}

function refreshLonHint() { $('lonHint').textContent = lonHintText($('lon').value); }

$('city').addEventListener('change', () => {
  if ($('city').value) $('lon').value = $('city').value;
  refreshLonHint();
});
$('lon').addEventListener('input', () => { $('city').value = ''; refreshLonHint(); });

$('gender').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  $('gender').dataset.v = b.dataset.g;
  [...$('gender').children].forEach((x) => x.classList.toggle('on', x === b));
});

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await query();
});

async function query(year) {
  const err = $('err');
  const btn = document.querySelector('button.go');
  err.textContent = '';
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = '推演中…';
  const yr = Number(year || $('yxYear').value || new Date().getFullYear());
  const body = {
    date: $('date').value,
    time: $('time').value,
    gender: $('gender').dataset.v,
    lon: $('lon').value,
    trueSolar: $('trueSolar').checked,
    lateZishi: $('lateZishi').checked,
    year: yr,
    month: +($('yxMonth')?.value || 12),
    day: $('yxDay')?.value || '',
    hour: +($('yxHour')?.value ?? 6),
  };
  try {
    const r = await fetch('/api/chart', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '排盘失败');
    state = d;
    try { saveChart({ date: body.date, time: body.time, gender: body.gender, lon: body.lon }); } catch {}
    curDayun = d.bazi?.yun?.dayun?.findIndex((x) => x.current) ?? -1;
    curDim = d.reading?.dims?.[0]?.key ?? null;
    renderAll();
    $('out').classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (ex) {
    err.textContent = '× ' + ex.message;
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ---------- 标签页 ---------- */
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.tab === 'export') return exportMd();
  setTab(b.dataset.tab);
});

function setTab(t) {
  curTab = t;
  [...$('tabs').querySelectorAll('[data-tab]')].forEach((x) => x.classList.toggle('on', x.dataset.tab === t));
  ['chart', 'bazi', 'reading', 'yunxian', 'liuyao', 'cezi', 'hepan'].forEach((k) => $('tab-' + k).classList.toggle('hidden', k !== t));
}

/* ---------- 渲染 ---------- */
function renderPlain() {
  const box = $('plainCard');
  if (!state.plain || !state.plain.length) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="plain-hd">白话版 · 三分钟看懂 <span>规则提炼，不是命定结论</span></div>
    ${state.plain.map((x) => `<div class="plain-row"><b>${esc(x.title)}</b><div>${esc(x.text)}</div></div>`).join('')}`;
}

function renderAll() {
  renderSummary();
  renderPlain();
  renderChart();
  renderBazi();
  renderReading();
  renderYunxian();
}

function renderSummary() {
  const c = state.chartBasic;
  const s = state.adjusted.changed
    ? `${state.adjusted.y}-${String(state.adjusted.m).padStart(2, '0')}-${String(state.adjusted.d).padStart(2, '0')
    } ${String(state.adjusted.h).padStart(2, '0')}:${String(state.adjusted.mi).padStart(2, '0')}（校正后）`
    : `${state.input.date} ${state.input.time}`;
  const items = [
    ['公历', s],
    ['农历', c.lunarDate],
    ['时辰', `${c.time} ${c.timeRange}`],
    ['生肖', c.zodiac],
    ['星座', c.sign],
    ['五行局', c.fiveElementsClass],
    ['命主', c.soul],
    ['身主', c.body],
    ['命宫', c.soulBranch + '宫'],
    ['身宫', c.bodyBranch + '宫'],
    ['日主', `${state.bazi.dayMaster.gan}${state.bazi.dayMaster.wx}`],
    ['数据键', state.datasetKey],
  ];
  $('summaryRow').innerHTML = items.map(([k, v]) => `<span class="kv">${k}<b>${esc(v)}</b></span>`).join('');
  const n = $('notes');
  if (state.notes?.length) {
    n.classList.remove('hidden');
    n.innerHTML = state.notes.map(esc).join('<br>');
  } else n.classList.add('hidden');
}

function renderPatterns() {
  const box = $('patWrap');
  const ps = state.patterns || [];
  if (!ps.length) { box.innerHTML = ''; return; }
  const label = { excellent: '上格', good: '吉格', neutral: '中性', caution: '凶格' };
  box.innerHTML = `<div class="pat-head">格局<span class="pat-sub">共 ${ps.length} 项 · 依命宫、三方四正与夹宫判定</span></div>
    <div class="pat-list">${ps.map((p) => `
      <div class="pat ${p.level}">
        <span class="tag">${label[p.level] || ''}</span>
        <span class="pn">${esc(p.name)}</span>
        <span class="pd">${esc(p.desc)}</span>
        <span class="ps">${esc(p.source || '')}</span>
      </div>`).join('')}</div>`;
}

function renderChart() {
  renderPatterns();
  const grid = $('grid');
  grid.innerHTML = '';
  const mp = state.palaces.find((p) => p.name === '命宫');
  for (const p of state.palaces) {
    const pos = POS[p.branch];
    if (!pos) continue;
    const el = document.createElement('div');
    el.className = 'cell' + (p.name === '命宫' ? ' ming' : '');
    el.style.gridRow = pos[0];
    el.style.gridColumn = pos[1];
    const stars = p.major.length
      ? p.major.map((s) => `<span class="star">${esc(s.name)}${s.brightness ? `<span class="bright">${esc(s.brightness)}</span>` : ''}${s.mutagen ? `<span class="mut ${s.mutagen}">${s.mutagen}</span>` : ''}</span>`).join('　')
      : '<span style="color:#b0a494;font-weight:400">（无主星）</span>';
    const minor = p.minor.length
      ? p.minor.map((s) => esc(s.name) + (s.brightness ? `(${esc(s.brightness)})` : '') + (s.mutagen ? `<span class="mut ${s.mutagen}">${s.mutagen}</span>` : '')).join('　')
      : '';
    const dec = p.decadal ? `${p.decadal.range?.[0]}–${p.decadal.range?.[1]}` : '';
    el.innerHTML = `
      <div class="stars">${stars}</div>
      <div class="minor">${minor}</div>
      <div class="adj">${p.adj.join('　')}</div>
      <div class="foot">
        <span><span class="gong">${esc(p.name)}</span>${p.isBody ? '<span class="badge body">身</span>' : ''}${p.isOriginal ? '<span class="badge orig">来因</span>' : ''}<br><span class="gz">${esc(p.stem)}${esc(p.branch)}</span> · ${esc(p.changsheng)}</span>
        <span class="dec">${esc(dec)}</span>
      </div>`;
    grid.appendChild(el);
  }

  const center = document.createElement('div');
  center.className = 'center';
  const lh = state.liunian;
  center.innerHTML = `
    <div class="big">${esc(state.chartBasic.lunarDate)}</div>
    <div class="grid2">
      <span>四柱</span><b>${state.bazi.pillars.map((p) => esc(p.gan + p.zhi)).join(' ')}</b>
      <span>局数</span><b>${esc(state.chartBasic.fiveElementsClass)}</b>
      <span>命主 / 身主</span><b>${esc(state.chartBasic.soul)} / ${esc(state.chartBasic.body)}</b>
      ${lh ? `<span>${lh.year} 流年四化</span><b>${lh.mutagen.map((m, i) => `${m}${['禄', '权', '科', '忌'][i]}`).join('·')}</b>` : ''}
    </div>
    <div class="legend">
      <span><i class="mut 禄">禄</i> 财源</span><span><i class="mut 权">权</i> 势位</span>
      <span><i class="mut 科">科</i> 名声</span><span><i class="mut 忌">忌</i> 牵绊</span>
    </div>`;
  grid.appendChild(center);
}

function renderBazi() {
  const b = state.bazi;
  const pct = (n) => `${Math.min(100, (n / 4) * 100)}%`;
  $('baziCols').innerHTML = b.pillars.map((p) => `
    <div class="pillar">
      <div class="hd"><span>${esc(p.label)}</span><span>${esc(p.nayin)}</span></div>
      <div class="cellrow">
        <div class="ss">${esc(p.shishen || '日主')}</div>
        <div class="gz-char wx-${p.ganWx}">${esc(p.gan)}</div>
        <div class="gz-char wx-${p.zhiWx}">${esc(p.zhi)}</div>
        <div class="hide">${p.hide.map((h) => `${esc(h.gan)}<span style="color:#a89880">${esc(h.shishen)}</span>`).join('<br>')}</div>
        <div class="nayin">${esc(p.zhi)}属${esc(p.zhiWx)} · 藏 ${p.hide.length} 干</div>
      </div>
    </div>`).join('');

  const wx = b.wuxing;
  $('wxbar').innerHTML = `
    <div style="font-size:12px;color:var(--sub);margin-bottom:8px">五行分布（干支八字共 8 字）· 日主 ${esc(b.dayMaster.gan)}${esc(b.dayMaster.wx)}</div>
    <div class="items">${Object.entries(wx).map(([k, v]) => `
      <div class="it"><span style="color:${WX_COLOR[k]};font-weight:600">${k}</span>
        <div class="bar"><span style="width:${pct(v)};background:${WX_COLOR[k]}"></span></div>
        <span style="color:var(--sub)">${v}</span></div>`).join('')}</div>`;

  const bu = $('baziExtra');
  const st2 = b.strength, yg = b.yong, ex = b.extra || {};
  if (st2 && yg) {
    bu.innerHTML = `
      <div class="bx-item">
        <div class="bx-t">日主旺衰</div>
        <div class="bx-b"><b class="lv ${st2.level === '身强' ? 'on' : st2.level === '身弱' ? 'off' : ''}">${esc(st2.level)}</b>
          同党能量占 <b>${Math.round((st2.ratio || 0) * 100)}%</b>（${esc(st2.deLing)}）
          <span class="bx-dim">${esc(st2.dm)} 日主，能量分布 ${Object.entries(st2.wx).map(([k, v]) => k + v.toFixed(1)).join(' / ')}</span>
        </div>
      </div>
      <div class="bx-item">
        <div class="bx-t">喜用 / 忌神</div>
        <div class="bx-b">
          ${yg.yong.map((x) => `<span class="tag good">喜 ${esc(x)}</span>`).join('')}
          ${yg.ji.map((x) => `<span class="tag bad">忌 ${esc(x)}</span>`).join('')}
          <div class="bx-dim">${esc(yg.why)}</div>
        </div>
      </div>
      ${b.geju ? `<div class="bx-item">
        <div class="bx-t">格局（月令取格）</div>
        <div class="bx-b"><b class="lv on">${esc(b.geju.name)}</b>
          <div class="bx-dim">${esc(b.geju.basis)}</div>
          <div class="bx-dim">${esc(b.geju.note || '')}</div>
          ${b.geju.yongHint ? `<div class="bx-dim">用神取向：${esc(b.geju.yongHint)}</div>` : ''}
        </div>
      </div>` : ''}
      <div class="bx-item">
        <div class="bx-t">神煞</div>
        <div class="bx-b">${b.shensha && b.shensha.length
          ? b.shensha.map((x) => `<span class="tag sha" title="${esc(x.tip)}">${esc(x.name)}·${esc(x.zhi)}（${esc(x.pos)}）</span>`).join('')
          : '<span class="bx-dim">此盘四支未见常见神煞（天乙、文昌、桃花、驿马、华盖、羊刃、禄神均未落）</span>'}</div>
      </div>
      <div class="bx-item">
        <div class="bx-t">盘外信息</div>
        <div class="bx-b bx-dim">胎元 ${esc(ex.taiYuan || '')} · 命宫 ${esc(ex.mingGong || '')} · 身宫 ${esc(ex.shenGong || '')} · 起运 ${esc(ex.startAt || '')} · 日柱旬空 ${esc(ex.dayXunKong || '')}</div>
      </div>`;
  } else { bu.innerHTML = ''; }

  const yun = b.yun;
  if (yun?.error) { $('dayunList').innerHTML = `<span class="spin">大运计算失败：${esc(yun.error)}</span>`; return; }
  const st = yun.start;
  const parts = [];
  if (st.year) parts.push(`${st.year} 年`);
  if (st.month) parts.push(`${st.month} 个月`);
  if (st.day) parts.push(`${st.day} 天`);
  $('yunStart').textContent = `出生后 ${parts.join('') || '0'} 起运`;

  $('dayunList').innerHTML = yun.dayun.map((d, i) => `
    <div class="dy ${i === curDayun ? 'on' : ''}" data-i="${i}">
      <div class="gz">${esc(d.ganZhi)}</div>
      <div class="sm">${d.startYear}–${d.startYear + 9}</div>
      <div class="sm">${d.startAge} 岁</div>
      ${d.current ? '<div class="now">◀ 当前</div>' : ''}
    </div>`).join('');
  $('dayunList').querySelectorAll('.dy').forEach((el) => el.addEventListener('click', () => {
    curDayun = +el.dataset.i;
    renderBazi();
  }));
  renderLiunian();
}

function renderLiunian() {
  const d = state.bazi.yun?.dayun?.[curDayun];
  const box = $('liunian');
  if (!d) { box.innerHTML = ''; return; }
  const now = new Date().getFullYear();
  box.innerHTML = `<span style="font-size:12px;color:var(--sub);margin-right:4px">${esc(d.ganZhi)}运流年：</span>` +
    d.liunian.map((l) => `<span class="ln ${l.year === now ? 'now' : ''}">${l.year} ${esc(l.gz)}</span>`).join('');
}

function mdHtml(text) {
  return text.split(/\n{2,}/).map((block) => {
    const t = block.trim();
    if (!t) return '';
    if (/^\*\*【[^】]+】\*\*$/.test(t)) return `<h3>${esc(t.replace(/\*\*/g, ''))}</h3>`;
    if (/^【[^】]+】$/.test(t)) return `<h3>${esc(t)}</h3>`;
    const html = esc(t)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');
    return `<p>${html}</p>`;
  }).join('');
}

function renderReading() {
  const r = state.reading;
  if (!r) {
    $('dimnav').innerHTML = '';
    $('dimBody').innerHTML = `<div class="empty">这一年的数据文件不存在，只有盘面没有解读。<br>下面的「数据集」卡片里能看到已装了哪些年份，缺的可以一键补齐。</div>`;
    return;
  }
  $('dimnav').innerHTML = r.dims.map((d) => `
    <button class="${d.key === curDim ? 'on' : ''}" data-k="${d.key}">
      <span>${esc(d.label)}</span><span class="n">${d.chars}</span></button>`).join('');
  $('dimnav').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    curDim = b.dataset.k;
    renderReading();
  }));
  const d = r.dims.find((x) => x.key === curDim) || r.dims[0];
  $('dimBody').innerHTML = `<div style="font-size:12px;color:var(--sub);margin-bottom:10px">
    数据键 ${esc(r.key)}${r.soulMain ? ` · 命宫主星 ${esc(r.soulMain)}` : ''} · 共 ${r.dims.length} 维</div>` + mdHtml(d.text);
  $('dimBody').scrollTop = 0;
}

function renderYunxian() {
  const y = state.yunxian;
  if (!y || y.error) {
    $('yxBody').innerHTML = `<div class="empty" style="color:var(--sub)">运限推算失败：${esc(y?.error || '无数据')}</div>`;
    $('yxNote').textContent = '';
    return;
  }
  $('yxYear').value = y.year;
  if ($('yxDay') && !$('yxDay').value) $('yxDay').value = y.day || '';
  $('yxAge').textContent = `虚岁 ${y.age}`;
  $('yxBody').innerHTML = y.blocks.map((b) => `
    <div class="yx-card">
      <h2>${esc(b.title)}</h2>
      ${b.body.map((p) => `<p>${esc(p)}</p>`).join('')}
      ${b.quote ? `<div class="yx-quote"><span class="from">引自本命「${esc(b.quote.from)}」原文</span>${esc(b.quote.text)}</div>` : ''}
    </div>`).join('');
  $('yxNote').textContent = y.note;
}

$('yxToday').addEventListener('click', async () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  $('yxDay').value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  $('yxHour').value = String(Math.floor((now.getHours() + 1) / 2) % 12);
  $('yxYear').value = now.getFullYear();
  $('yxMonth').value = now.getMonth() + 1;
  await query(now.getFullYear());
});
$('yxDay').addEventListener('change', () => { const v = $('yxDay').value; if (v) $('yxYear').value = v.slice(0, 4); query($('yxYear').value); });
$('yxHour').addEventListener('change', () => query($('yxYear').value));
$('yxGo').addEventListener('click', async () => {
  await query($('yxYear').value);
  setTab('yunxian');
});


/* ---------- 六爻 ---------- */
let lyState = null;

function initLyManual() {
  const rows = $('lyManualRows');
  const names = ['初爻', '二爻', '三爻', '四爻', '五爻', '上爻'];
  rows.innerHTML = names.map((n, i) => `
    <div class="it"><span>${n}</span>
      <select id="lyY${i}">
        <option value="7">7 少阳 ─</option>
        <option value="8">8 少阴 ─ ─</option>
        <option value="9">9 老阳 ─ ×动</option>
        <option value="6">6 老阴 ─ ─ ×动</option>
      </select></div>`).join('');
}

$('lyMethod').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  $('lyMethod').dataset.v = b.dataset.m;
  [...$('lyMethod').children].forEach((x) => x.classList.toggle('on', x === b));
  $('lyManual').classList.toggle('hidden', b.dataset.m !== 'manual');
});

$('lyCast').addEventListener('click', () => {
  const names = { 6: '老阴 ✕', 7: '少阳', 8: '少阴', 9: '老阳 ○' };
  const vals = [];
  const detail = [];
  for (let i = 0; i < 6; i++) {
    const coins = [0, 0, 0].map(() => (Math.random() < 0.5 ? 1 : 0)); // 1=背
    const backs = coins.reduce((a, b) => a + b, 0);
    const v = { 0: 6, 1: 7, 2: 8, 3: 9 }[backs];
    vals.push(v);
    detail.push(`${['初', '二', '三', '四', '五', '上'][i]}爻 ${coins.map((c) => (c ? '背' : '字')).join('')} → ${names[v]}`);
  }
  vals.forEach((v, i) => { $('lyY' + i).value = String(v); });
  $('lyCastLog').innerHTML = detail.join('　｜　');
});

$('lyGo').addEventListener('click', async () => {
  const out = $('lyOut');
  out.innerHTML = '<div class="spin" style="margin-top:16px">起卦中…</div>';
  const m = $('lyMethod').dataset.v;
  const t = $('lyTime').value || new Date().toISOString().slice(0, 16);
  const dt = new Date(t.replace('T', ' '));
  const body = {
    method: m,
    topic: $('lyTopic').value,
    question: $('lyQ').value,
    y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate(),
    h: dt.getHours(), mi: dt.getMinutes(),
  };
  if (m === 'manual') {
    body.yaoString = [0, 1, 2, 3, 4, 5].map((i) => $('lyY' + i).value).join('');
  }
  lastLyBody = body;
  $('aiLyOut').innerHTML = '';
  try {
    const r = await fetch('/api/liuyao', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '起卦失败');
    lyState = d;
    renderLiuyao();
  } catch (ex) {
    out.innerHTML = `<div class="err" style="margin-top:12px">× ${esc(ex.message)}</div>`;
  }
});

function renderLiuyao() {
  const d = lyState;
  if (!d) return;
  const b = d.pan;
  const fuByOrder = {};
  (b.fushen || []).forEach((f) => { fuByOrder[f.hostOrder] = f; });
  const orderName = ['初', '二', '三', '四', '五', '上'];
  const rows = [...b.yao].reverse().map((y) => {
    const fu = fuByOrder[orderName[y.position - 1]];
    return `
    <div class="row ${y.isMoving ? 'moving' : ''}">
      <span>${esc(y.liuShou)}</span>
      <span class="qin">${esc(y.liuQin)}</span>
      <span class="gz">${esc(y.naJia)}<span style="color:#a89880"> ${esc(y.wuXing)}</span>${y.isKong ? ' <span style="color:#a8201a">空</span>' : ''}${y.isPo ? ' <span style="color:#a8201a">破</span>' : ''}</span>
      <span class="sy">${esc(y.shiYing || '')}${y.isMoving ? ' 动' : ''}</span>
    </div>
    ${fu ? `<div class="fu">└ 伏神 ${esc(fu.liuQin)}${esc(fu.naJia)}${esc(fu.wuXing)}（${esc(fu.naYin)}）</div>` : ''}`;
  }).join('');

  $('lyOut').innerHTML = `
    <div class="gua-head">
      <span class="big">${esc(b.benGua.name)}</span>
      <span class="arrow">之</span><span class="big" style="font-size:16px">${esc(b.zhiGua.name)}</span>
      <span style="font-size:12px;color:var(--sub)">互卦 ${esc(b.huGua.name)} · 属${esc(b.benGua.palace)}宫${esc(b.benGua.wx)} · ${esc(b.benGua.level)} · 世在${['', '初', '二', '三', '四', '五', '上'][b.benGua.shi] || (b.benGua.shi + '')}爻 · 卦身${b.benGua.shenYaoPos ? '第' + b.benGua.shenYaoPos + '爻' : '不现'}</span>
    </div>
    <div class="gua-grid">
      <div class="gua-table">${rows}</div>
      <div>
        <div class="gua-text"><b>本卦 · ${esc(b.benGua.name)}</b>${esc(b.benGua.ci)}<div class="sub" style="margin-top:6px">${esc(b.benGua.tuan || '')}</div></div>
        <div class="gua-text"><b>之卦 · ${esc(b.zhiGua.name)}</b>${esc(b.zhiGua.ci || '（静卦无变）')}</div>
      </div>
    </div>
    ${d.shenSha ? `<div class="sha">神煞：${Object.entries(d.shenSha).map(([k, v]) => k + (Array.isArray(v) ? v.join('') : v)).join('　')}</div>` : ''}
    <div style="margin-top:14px">
      ${d.blocks.map((blk) => `<div class="gua-text" style="margin-bottom:10px"><b>${esc(blk.title)}</b>${blk.body.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`).join('')}
      <div class="yx-note">${esc(d.note)}</div>
    </div>`;

  // 动爻爻辞单列
  const mv = b.yao.filter((y) => y.isMoving);
  if (mv.length) {
    const texts = mv.map((y) => b.benGua.yaoCi?.[y.position - 1]).filter(Boolean);
    if (texts.length) {
      $('lyOut').insertAdjacentHTML('beforeend', `<div class="gua-text" style="margin:14px 0"><b>动爻爻辞</b>${texts.map((t) => `<div>${esc(t)}</div>`).join('')}</div>`);
    }
  }

  preparePrint();
}

/* ---------- 测字 ---------- */
let czState = null;

$('czTime').value = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

$('czGo').addEventListener('click', async () => {
  const out = $('czOut');
  const zi = $('czZi').value.trim();
  const strokes = $('czStrokes').value;
  if (!zi) { out.innerHTML = '<div class="err" style="margin-top:12px">先写一个要测的字</div>'; return; }
  if (!strokes) { out.innerHTML = '<div class="err" style="margin-top:12px">填一下宋系笔画数</div>'; return; }
  const dt = new Date(($('czTime').value || '').replace('T', ' '));
  out.innerHTML = '<div class="spin" style="margin-top:16px">测字中…</div>';
  try {
    const r = await fetch('/api/cezi', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        zi, strokes, question: $('czQ').value,
        y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate(), h: dt.getHours(), mi: dt.getMinutes(),
      }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '测字失败');
    czState = d;
    renderCezi();
  } catch (ex) {
    out.innerHTML = `<div class="err" style="margin-top:12px">× ${esc(ex.message)}</div>`;
  }
});

function renderCezi() {
  const d = czState;
  $('czOut').innerHTML = `
    <div class="gua-head">
      <span class="big">${esc(d.gua.ben)}</span>
      <span class="arrow">之</span><span class="big" style="font-size:16px">${esc(d.gua.zhi)}</span>
      <span style="font-size:12px;color:var(--sub)">上${esc(d.trigrams.up)}下${esc(d.trigrams.low)} · 动第${d.gua.dongYao}爻 · 互卦${esc(d.gua.hu)} · 体${esc(d.tiYong.ti)} 用${esc(d.tiYong.yong)} · ${esc(d.tiYong.rel)}</span>
    </div>
    <div class="gua-text" style="margin-bottom:12px"><b>卦辞</b>${esc(d.gua.ci)}<div class="sub" style="margin-top:6px">动爻：${esc(d.gua.yaoCi)}</div></div>
    ${d.blocks.map((b) => `<div class="gua-text" style="margin-bottom:10px"><b>${esc(b.title)}</b>${b.body.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`).join('')}
    <div class="yx-note">${esc(d.note)}</div>`;

  preparePrint();
}

/* ---------- 打印 / 存 PDF ---------- */
const PRINT_TITLES = {
  chart: '紫微盘面 · 十二宫与格局',
  bazi: '八字 · 四柱 / 五行 / 大运',
  reading: '13 维解读 · 数据集原文（CC BY 4.0）',
  yunxian: '运限 · 大限 / 流年 / 流月',
  liuyao: '六爻占 · 一事一占',
  cezi: '测字 · 梅花易数',
  hepan: '双人合盘',
};

function preparePrint() {
  document.querySelectorAll('.print-h').forEach((h) => h.remove());
  const pairs = [['liuyao', 'lyOut'], ['cezi', 'czOut'], ['hepan', 'cpOut']];
  for (const [tab, out] of pairs) {
    const panel = $('tab-' + tab);
    const box = $(out);
    if (panel) panel.classList.toggle('print-skip', !box || !box.textContent.trim());
  }
  ['chart', 'bazi', 'reading', 'yunxian', 'liuyao', 'cezi', 'hepan'].forEach((k) => {
    const panel = $('tab-' + k);
    if (!panel || panel.classList.contains('print-skip')) return;
    const h = document.createElement('div');
    h.className = 'print-h';
    h.textContent = PRINT_TITLES[k] || k;
    panel.parentNode.insertBefore(h, panel);
  });
}

$('printBtn').addEventListener('click', () => {
  preparePrint();
  document.body.classList.add('print-all');
  setTimeout(() => {
    window.print();
    setTimeout(() => document.body.classList.remove('print-all'), 300);
  }, 80);
});
if (/print=1/.test(location.hash)) { preparePrint(); document.body.classList.add('print-all'); }
window.addEventListener('afterprint', () => document.body.classList.remove('print-all'));

/* ---------- 合盘 + 历史盘 ---------- */
const SAVED_KEY = 'zw.saved';
let cpState = null;

function loadSaved() {
  try { return JSON.parse(localStorage.getItem(SAVED_KEY) || '[]'); } catch { return []; }
}
function saveChart(rec) {
  const list = loadSaved();
  const key = `${rec.date}|${rec.time}|${rec.gender}|${rec.lon}`;
  if (list.some((x) => `${x.date}|${x.time}|${x.gender}|${x.lon}` === key)) return;
  list.unshift({ ...rec, at: Date.now() });
  localStorage.setItem(SAVED_KEY, JSON.stringify(list.slice(0, 20)));
  refreshSavedSelect();
}
function refreshSavedSelect() {
  const el = $('cpSaved');
  if (!el) return;
  const list = loadSaved();
  el.innerHTML = `<option value="">已存盘（${list.length}）</option>` + list.map((x, i) => `<option value="${i}">${x.date} ${x.time} ${x.gender === 'male' ? '男' : '女'}</option>`).join('');
  renderSavedList();
}

function setGender(el, v) {
  if (!el) return;
  el.dataset.v = v;
  [...el.children].forEach((b) => b.classList.toggle('on', b.dataset.g === v));
}

function fmtAt(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderSavedList() {
  const box = $('savedList');
  if (!box) return;
  const list = loadSaved();
  if (!list.length) {
    box.innerHTML = '<div class="sv-empty">还没有存过盘。排一次盘就会自动存进来（最多 20 条）。</div>';
    return;
  }
  box.innerHTML = `
    <div class="sv-hd">已存盘的盘 · ${list.length} / 20 条 <span>点「查看」会按这份生辰重新排盘并跳到紫微盘页</span></div>
    ${list.map((x, i) => `
      <div class="sv-row" data-i="${i}">
        <span class="sv-date">${esc(x.date)}</span>
        <span class="sv-time">${esc(x.time)}</span>
        <span class="sv-sex">${x.gender === 'male' ? '男' : '女'}</span>
        <span class="sv-lon">${x.lon ? '经度 ' + esc(String(x.lon)) : '按 120°'}</span>
        <span class="sv-at">存于 ${esc(fmtAt(x.at))}</span>
        <span class="sv-act">
          <button type="button" data-act="view">查看</button>
          <button type="button" data-act="a">填甲</button>
          <button type="button" data-act="b">填乙</button>
          <button type="button" data-act="del" class="danger">删</button>
        </span>
      </div>`).join('')}`;

  box.querySelectorAll('.sv-row').forEach((row) => {
    row.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = +row.dataset.i;
        const list2 = loadSaved();
        const x = list2[i];
        if (!x) return;
        const act = btn.dataset.act;
        if (act === 'del') {
          list2.splice(i, 1);
          localStorage.setItem(SAVED_KEY, JSON.stringify(list2));
          refreshSavedSelect();
          return;
        }
        if (act === 'a' || act === 'b') {
          const p = act === 'a' ? 'ap' : 'bp';
          $(p + 'D').value = x.date; $(p + 'T').value = x.time;
          setGender($(p + 'G'), x.gender);
          $(p + 'L').value = x.lon || '';
          return;
        }
        if (act === 'view') {
          $('date').value = x.date; $('time').value = x.time;
          setGender($('gender'), x.gender);
          $('lon').value = x.lon || '';
          setTab('chart');
          query();
        }
      });
    });
  });
}

$('cpClear').addEventListener('click', () => {
  const n = loadSaved().length;
  if (!n) return;
  if (!confirm(`确定清空全部 ${n} 条存盘？只影响这台电脑这个浏览器里的记录。`)) return;
  localStorage.removeItem(SAVED_KEY);
  refreshSavedSelect();
});

$('cpFillA').addEventListener('click', () => {
  const i = $('cpSaved').value;
  if (i === '') return;
  const x = loadSaved()[+i];
  if (!x) return;
  $('apD').value = x.date; $('apT').value = x.time; $('apL').value = x.lon || '';
  $('apG').dataset.v = x.gender;
  [...$('apG').children].forEach((b) => b.classList.toggle('on', b.dataset.g === x.gender));
});
$('cpFillB').addEventListener('click', () => {
  const i = $('cpSaved').value;
  if (i === '') return;
  const x = loadSaved()[+i];
  if (!x) return;
  $('bpD').value = x.date; $('bpT').value = x.time; $('bpL').value = x.lon || '';
  $('bpG').dataset.v = x.gender;
  [...$('bpG').children].forEach((b) => b.classList.toggle('on', b.dataset.g === x.gender));
});

$('apG').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $('apG').dataset.v = b.dataset.g;
  [...$('apG').children].forEach((x) => x.classList.toggle('on', x === b));
});
$('bpG').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $('bpG').dataset.v = b.dataset.g;
  [...$('bpG').children].forEach((x) => x.classList.toggle('on', x === b));
});

function personOf(pfx) {
  return {
    date: $(pfx + 'D').value,
    time: $(pfx + 'T').value || '12:00',
    gender: $(pfx + 'G').dataset.v,
    lon: $(pfx + 'L').value,
    trueSolar: true,
    lateZishi: true,
  };
}

$('cpGo').addEventListener('click', async () => {
  const out = $('cpOut');
  const a = personOf('ap'), b = personOf('bp');
  if (!a.date || !b.date) { out.innerHTML = '<div class="err" style="margin-top:12px">两边的生日都要填</div>'; return; }
  out.innerHTML = '<div class="spin" style="margin-top:16px">推两张盘…</div>';
  try {
    const r = await fetch('/api/compare', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a, b, mode: $('cpMode').value }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '合盘失败');
    cpState = d; renderCompare();
  } catch (ex) { out.innerHTML = `<div class="err" style="margin-top:12px">× ${esc(ex.message)}</div>`; }
});

function renderCompare() {
  const d = cpState;
  const card = (p, who) => `
    <div class="cp-card">
      <div class="cp-who">${who}　<span>${esc(p.date)} ${esc(p.time)} ${p.gender === 'male' ? '男' : '女'}</span></div>
      <div class="cp-lunar">${esc(p.lunar || '')}</div>
      <div class="cp-line"><b>命宫</b>${esc(p.ming)}（${esc(p.mingBranch)}）</div>
      <div class="cp-line"><b>夫妻</b>${esc(p.spouse)}</div>
      <div class="cp-line"><b>官禄</b>${esc(p.career)}</div>
      <div class="cp-line"><b>财帛</b>${esc(p.wealth)}</div>
    </div>`;
  $('cpOut').innerHTML = `
    <div class="cp-head">${esc(d.modeLabel)}<span>${esc(d.relation.aMingToB)} · ${esc(d.relation.bMingToA)} · 命宫对命宫 ${esc(d.relation.mingToMing)}</span></div>
    <div class="cp-cards">${card(d.a, '甲方')}${card(d.b, '乙方')}</div>
    <div style="margin-top:12px">
      ${d.blocks.map((b) => `<div class="gua-text" style="margin-bottom:10px"><b>${esc(b.title)}</b>${b.body.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`).join('')}
      <div class="yx-note">${esc(d.note)}</div>
    </div>`;

  preparePrint();
}

refreshSavedSelect();

/* ---------- AI 白话（本地模型） ---------- */
let lastLyBody = null;

async function aiCall(kind, body, btn, outEl) {
  btn.disabled = true; const old = btn.textContent; btn.textContent = '模型推理中…';
  outEl.innerHTML = `<div class="ai-out"><span class="who">正在调用 ${'qwen3:8b'}</span>请稍候，8B 模型在本地 CPU/GPU 混合推理，首次调用较慢。</div>`;
  try {
    const r = await fetch('/api/ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind, ...body }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '生成失败');
    outEl.innerHTML = `<div class="ai-out"><span class="who">本地模型 ${esc(d.model)} 生成 · 仅供文化参考，以规则与语料为准</span>${esc(d.text)}</div>`;
  } catch (ex) {
    outEl.innerHTML = `<div class="ai-out" style="color:#a8201a">× ${esc(ex.message)}（确认 Ollama 已运行且装了 qwen3:8b）</div>`;
  } finally { btn.disabled = false; btn.textContent = old; }
}

$('yxMonth').addEventListener('change', () => query($('yxYear').value));
$('yxHour').innerHTML = ['子时 23-01','丑时 01-03','寅时 03-05','卯时 05-07','辰时 07-09','巳时 09-11','午时 11-13','未时 13-15','申时 15-17','酉时 17-19','戌时 19-21','亥时 21-23']
  .map((n, i) => `<option value="${i}"${i === 6 ? ' selected' : ''}>${n}</option>`).join('');
if ($('yxDay') && !$('yxDay').value) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  $('yxDay').value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

$('aiYx').addEventListener('click', () => {
  aiCall('yunxian', {
    date: $('date').value, time: $('time').value, gender: $('gender').dataset.v,
    lon: $('lon').value, trueSolar: $('trueSolar').checked, lateZishi: $('lateZishi').checked,
    year: $('yxYear').value || new Date().getFullYear(),
    month: +($('yxMonth')?.value || 12),
  }, $('aiYx'), $('aiYxOut'));
});

$('aiLy').addEventListener('click', () => {
  if (!lastLyBody) { $('aiLyOut').innerHTML = '<div class="ai-out">先起一卦，再让模型解读。</div>'; return; }
  aiCall('liuyao', lastLyBody, $('aiLy'), $('aiLyOut'));
});

/* ---------- 导出 ---------- */
function exportMd() {
  if (!state) return;
  const c = state.chartBasic;
  const L = [];
  L.push(`# 紫微斗数 · ${state.input.date} ${state.input.time} ${state.input.gender === 'male' ? '男' : '女'}`, '');
  L.push(`- 农历：${c.lunarDate}　时辰：${c.time}（${c.timeRange}）`);
  L.push(`- 四柱：${state.bazi.pillars.map((p) => p.gan + p.zhi).join(' ')}　日主：${state.bazi.dayMaster.gan}${state.bazi.dayMaster.wx}`);
  L.push(`- 五行局：${c.fiveElementsClass}　命主：${c.soul}　身主：${c.body}　命宫：${c.soulBranch}　身宫：${c.bodyBranch}`);
  L.push(`- 数据键：${state.datasetKey}`, '');
  if (state.notes.length) { L.push(`> ${state.notes.join('；')}`, ''); }
  L.push('## 十二宫', '');
  for (const p of state.palaces) {
    const st = p.major.map((s) => s.name + (s.brightness ? `(${s.brightness})` : '') + (s.mutagen || '')).join(' ');
    L.push(`**${p.name}** ${p.stem}${p.branch}${p.isBody ? '（身宫）' : ''}｜${st || '无主星'}｜${p.minor.map((s) => s.name).join(' ')}｜${p.adj.join(' ')}｜大限 ${p.decadal?.range?.join('–') ?? ''}`);
  }
  L.push('', '## 大运', '');
  for (const d of state.bazi.yun?.dayun ?? []) {
    L.push(`- ${d.ganZhi}　${d.startYear}–${d.startYear + 9}　${d.startAge} 岁${d.current ? '（当前）' : ''}`);
  }
  if (state.yunxian?.blocks) {
    L.push('', `## 运限（${state.yunxian.year} 年，虚岁 ${state.yunxian.age}）`, '');
    for (const b of state.yunxian.blocks) {
      L.push(`### ${b.title}`, '');
      for (const p of b.body) L.push(p, '');
      if (b.quote) L.push(`> 引自本命「${b.quote.from}」原文：${b.quote.text}`, '');
    }
  }
  if (state.reading) {
    L.push('', '## 十三维解读', '');
    for (const d of state.reading.dims) { L.push(`### ${d.label}`, '', d.text, ''); }
  }
  const blob = new Blob([L.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `紫微_${state.input.date}_${state.input.time}_${state.input.gender}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* 启动即排一次，省得空着 */
initLyManual();
refreshLonHint();
/* 运限月份下拉：1–12 月，默认 12 */
$('yxMonth').innerHTML = Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}"${i + 1 === 12 ? ' selected' : ''}>${i + 1} 月</option>`).join('');
/* 合盘默认生辰（可改） */
$('apD').value = $('apD').value || '1990-05-05';
$('bpD').value = $('bpD').value || '1993-09-12';
$('lyTime').value = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

window.addEventListener('load', () => {
  const m = location.hash.match(/tab=(chart|bazi|reading|yunxian|liuyao|cezi|hepan)/);
  const want = m ? m[1] : 'chart';
  $('form').requestSubmit();
  setTimeout(() => setTab(want), 60);
  if (/m=manual/.test(location.hash)) { $('lyMethod').dataset.v = 'manual'; [...$('lyMethod').children].forEach((x) => x.classList.toggle('on', x.dataset.m === 'manual')); $('lyManual').classList.remove('hidden'); }
  if (/cast=1/.test(location.hash)) setTimeout(() => $('lyCast').click(), 200);
  if (/cp=1/.test(location.hash)) setTimeout(() => $('cpGo').click(), 500);
  if (/cz=1/.test(location.hash)) { $('czZi').value = '发'; $('czStrokes').value = '5'; $('czQ').value = '这笔款能不能到'; setTimeout(() => $('czGo').click(), 300); }
  if (/go=1/.test(location.hash)) setTimeout(() => $('lyGo').click(), 900);
});

/* ---------- 数据集卡片 ---------- */
const fmtBytes = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? (n / 1024).toFixed(0) + ' KB' : n + ' B';

function paintDataset(d) {
  if (!d) return;
  $('dsDir').textContent = d.dir || '—';
  const span = d.manifest?.span || '';
  const notes = [];
  if (d.missing?.length) notes.push(`缺 ${d.missing.join(' ')}`);
  if (d.badSize?.length) notes.push(`${d.badSize.join(' ')} 大小异常`);
  $('dsYears').textContent = d.count
    ? `${d.count} 个年份${span ? `（清单 ${span}）` : ''}，${notes.length ? notes.join('；') : '齐全'}`
    : '没有找到 year-*.jsonl.zst';
  $('dsVer').textContent = d.manifest ? `${d.manifest.tag} / ${d.manifest.version}` : '无 MANIFEST.json';
  $('dsSize').textContent = fmtBytes(d.bytes);
  $('dsZstd').textContent = d.zstd ? (d.zstd.match(/v\d+(\.\d+)+/) || [d.zstd])[0] : '未安装（13 维解读不可用）';
  const badge = $('dsBadge');
  const ok = d.count > 0 && !d.missing?.length && !d.badSize?.length && d.zstd;
  const hasNew = d.check?.ok && d.check?.needsUpdate;
  badge.textContent = hasNew ? '有更新' : ok ? '就绪' : !d.count ? '缺数据' : !d.zstd ? '缺 zstd' : '不完整';
  badge.className = 'ds-badge ' + (hasNew ? 'warn' : ok ? 'good' : 'bad');
  renderRemote(d.check);
}

function renderRemote(c) {
  const el = $('dsRemote');
  if (!c) { el.className = 'ds-remote'; el.textContent = '正在检查远端版本…'; return; }
  const t = new Date(c.at);
  const hh = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  const incompat = c.incompatibleTag ? `（上游最新 ${c.incompatibleTag} 换成了甲子分片结构，本程序读不了，继续用 ${c.tag}）` : '';
  if (!c.ok) {
    el.className = 'ds-remote bad';
    el.textContent = `远端检查失败：${c.error} · 30 分钟后自动重试，离线不影响本地使用 · ${hh} 检查`;
    return;
  }
  if (c.newYears?.length) {
    el.className = 'ds-remote warn';
    el.textContent = `远端 ${c.tag} 有新年份：${c.newYears.join(' ')}，点「补齐缺失年份」下载 · ${hh} 自动检查${incompat}`;
  } else if (c.needsUpdate) {
    el.className = 'ds-remote warn';
    el.textContent = `远端 ${c.tag}（${c.version}）与本地版本不同，可点「补齐缺失年份」 · ${hh} 自动检查${incompat}`;
  } else if (c.tagUnknown) {
    el.className = 'ds-remote warn';
    el.textContent = `GitHub API 连不上，只按内置版本 ${c.tag} 核对了年份（齐全），可能漏掉新版 · ${hh} 检查`;
  } else {
    el.className = 'ds-remote';
    el.textContent = `远端 ${c.tag} 与本地一致，无需更新 · ${hh} 自动检查${incompat}`;
  }
}

async function loadDataset() {
  try {
    const r = await fetch('/api/data/status');
    paintDataset(await r.json());
  } catch { $('dsBadge').textContent = '读不到状态'; $('dsBadge').className = 'ds-badge bad'; }
}

async function runDataTask(mode, label) {
  const btns = [$('dsCheck'), $('dsUpdate'), $('dsVerify')];
  const log = $('dsLog');
  btns.forEach((b) => (b.disabled = true));
  $('dsHint').textContent = `${label}…（首次联网可能要等十几秒）`;
  log.classList.remove('hidden');
  log.textContent = `$ update-data ${mode === 'check' ? '--check' : mode === 'verify' ? '--verify' : ''}\n`;
  try {
    const r = await fetch('/api/data/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    const d = await r.json();
    log.textContent += d.log || '(无输出)';
    log.scrollTop = log.scrollHeight;
    paintDataset(d);
    $('dsHint').textContent = d.ok ? `${label}完成` : `${label}失败，见下方日志`;
  } catch (e) {
    log.textContent += `\n请求失败：${e.message}`;
    $('dsHint').textContent = '请求失败';
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

$('dsCheck').addEventListener('click', () => runDataTask('check', '检查更新'));
$('dsUpdate').addEventListener('click', () => runDataTask('update', '补齐数据'));
$('dsVerify').addEventListener('click', () => runDataTask('verify', '校验文件'));
loadDataset();

/* 远端状态每天由服务端查，页面每 10 分钟同步一次（纯本地读，不发网络请求） */
setInterval(loadDataset, 10 * 60 * 1000);

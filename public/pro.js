// 专业版页面逻辑：只调 /api/pro/*，不碰简单版的任何接口
const $ = (id) => document.getElementById(id);
const BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// 极简 markdown：只处理 **加粗**、【标题】、空行分段，够读原文用
function md(text) {
  if (!text) return '';
  const blocks = String(text).split(/\n{2,}/);
  return blocks.map((b) => {
    const line = b.trim();
    if (!line) return '';
    const head = line.match(/^\*\*(.+?)\*\*$/);
    if (head) return `<div class="h">${esc(head[1])}</div>`;
    const html = esc(line)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');
    return `<p>${html}</p>`;
  }).join('');
}

/* ---------- 历史记录：只存查询参数 + 三个摘要字段，存在本机 localStorage ---------- */
const SAVED_KEY = 'zwp.saved';
const SAVED_MAX = 50;           // 每条约 120 字节，50 条≈6KB，上限只为列表可读，不是容量问题
let lastQuery = null;
let lastData = null;
let yearPage = 0;

function loadSaved() {
  try { return JSON.parse(localStorage.getItem(SAVED_KEY) || '[]'); } catch { return []; }
}
function saveSaved(list) {
  try { localStorage.setItem(SAVED_KEY, JSON.stringify(list.slice(0, SAVED_MAX))); } catch {}
}
function sameQuery(a, b) {
  return ['date', 'time', 'gender', 'city', 'lon', 'utc'].every((k) => String(a[k] || '') === String(b[k] || ''));
}
function rememberChart(q, r) {
  const rec = {
    ...q,
    ming: r.record.mingBranch, shen: r.record.shenBranch, wxj: r.record.wxj, jzName: r.meta.jzName,
    at: Date.now(),
  };
  const list = loadSaved().filter((x) => !sameQuery(x, q));
  list.unshift(rec);
  saveSaved(list);
  renderSaved();
}
function fmtAgo(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}
function renderSaved() {
  const list = loadSaved();
  const box = $('proSaved');
  if (!box) return;
  box.style.display = list.length ? 'block' : 'none';
  $('psTitle').textContent = `历史记录（${list.length}/${SAVED_MAX}）`;
  $('psList').innerHTML = list.length ? `<table class="plain"><thead><tr>
      <th>公历</th><th>时刻</th><th>性别</th><th>地点</th><th>命宫/身宫 · 五行局</th><th>查询于</th><th></th>
    </tr></thead><tbody>${list.map((x, i) => `<tr>
      <td>${esc(x.date)}</td><td>${esc(x.time)}</td><td>${x.gender === 'female' ? '女' : '男'}</td>
      <td>${esc(x.city || (x.lon ? x.lon + '°E' : '默认'))}</td>
      <td>${esc(BRANCHES[x.ming] ?? '')}/${esc(BRANCHES[x.shen] ?? '')} · ${esc(x.wxj || '')} <small>${esc(x.jzName || '')}</small></td>
      <td><small>${fmtAgo(x.at)}</small></td>
      <td class="ops"><button data-act="view" data-i="${i}">查看</button><button data-act="fill" data-i="${i}">填入</button><button data-act="del" data-i="${i}">删除</button></td>
    </tr>`).join('')}</tbody></table>` : '';
}

async function loadStatus() {
  const s = await fetch('/api/pro/status').then((r) => r.json());
  const shards = s.shards.map((x) => `甲子${String(x.jz).padStart(2, '0')}（${x.days}天）`).join('、') || '尚未安装';
  $('proStatus').innerHTML = [
    `<span>基础索引 <b>${s.baseIndex.calendar ? '●' : '○'}</b> 日历 ${s.baseIndex.days} 天</span>`,
    `<span>已装分片 <b>${s.shards.length}</b>/60：${esc(shards)}</span>`,
    `<span>占用 <b>${(s.bytes / 1073741824).toFixed(2)} GB</b></span>`,
    `<span>上游 <b>${s.remote ? (s.remote.ok ? `final-edition ${s.remote.shards} 片可下` : `检查失败：${esc(s.remote.error)}`) : '未检查'}</b></span>`,
    `<span>预取 <b>${s.prefetch.enabled ? (s.prefetch.queue.length ? `队列 ${s.prefetch.queue.length} 片` : '空闲') : '已暂停'}</b>${s.job && !s.job.done ? ` · 正在下 甲子${String(s.job.jz).padStart(2, '0')}` : ''}</span>`,
    `<span>剩余磁盘 <b>${s.prefetch.freeGB} GB</b>（低于 ${s.prefetch.minFreeGB}GB 自动停）</span>`,
    `<span>数据目录 <b>${esc(s.dataDir)}</b></span>`,
    `<span><button class="chip" id="pfToggle">${s.prefetch.enabled ? '暂停预取' : '继续预取'}</button></span>`,
  ].join('');
  const toggle = $('pfToggle');
  if (toggle) toggle.onclick = async () => {
    await fetch('/api/pro/install', { method: 'POST', body: JSON.stringify({ action: s.prefetch.enabled ? 'pause' : 'resume' }) });
    loadStatus();
  };
  if (s.job && !s.job.done) {
    $('proLog').style.display = 'block';
    $('proLog').textContent = s.job.log || '任务启动中…';
    $('proLog').scrollTop = $('proLog').scrollHeight;
    setTimeout(loadStatus, 2000);
  } else if (s.job && s.job.done) {
    // 成功就收起来，失败才留日志给人看
    const failed = s.job.ok === false;
    $('proLog').style.display = failed ? 'block' : 'none';
    $('proLog').textContent = failed ? s.job.log : '';
  } else {
    $('proLog').style.display = 'none';
  }
  return s;
}

async function submit(e) {
  if (e) e.preventDefault();
  const body = {
    date: $('pDate').value.trim(),
    time: $('pTime').value.trim() || '08:30',
    gender: $('pGender').value,
    city: $('pCity').value.trim(),
    lon: $('pLon').value.trim(),
    utc: $('pUtc').value.trim(),
  };
  lastQuery = body;
  $('proResult').innerHTML = '<div class="card empty">查询中…（首次打开某一片的日块要解压约 100MB，稍等）</div>';
  const r = await fetch('/api/pro/chart', { method: 'POST', body: JSON.stringify(body) }).then((x) => x.json());
  if (r.error) { $('proResult').innerHTML = `<div class="card"><p class="empty">${esc(r.error)}</p></div>`; return; }
  if (!r.ok) { renderNeedInstall(r); return; }
  lastData = r;
  yearPage = 0;
  rememberChart(body, r);
  render(r);
  if (/[?&]print=1/.test(location.search)) doPrint(/[?&]preview=1/.test(location.search));
}

// 缺片：服务端已自动排进预取队列，这里边等边显示进度，装好自动出盘
function renderNeedInstall(r) {
  const jz = r.meta.jz;
  const pad = (n) => String(n).padStart(2, '0');
  $('proResult').innerHTML = `<div class="card">
    <h2>这一片正在后台下载</h2>
    <p class="empty">${esc(r.hint)}</p>
    <p class="empty">目标键：<code>${esc(r.meta.key)}</code> → 分片 <code>${esc(r.meta.shardFile)}</code>（甲子第 ${jz} 片，约 600MB，下载约 1 分钟 + 切块建索引约 5 分钟）</p>
    <div class="chips">
      <span class="chip on" id="needState">等待队列调度…</span>
      <button class="chip" id="btnInstall">立刻优先下载</button>
    </div>
  </div>`;
  $('proLog').style.display = 'block';
  const startedAt = Date.now();
  const timer = setInterval(async () => {
    const s = await fetch('/api/pro/status').then((x) => x.json());
    $('proLog').textContent = s.job?.log || '（后台队列空闲，正在拉起任务…）';
    $('proLog').scrollTop = $('proLog').scrollHeight;
    const st = $('needState');
    if (st) {
      st.textContent = s.job && !s.job.done
        ? `正在处理 甲子${pad(s.job.jz)}（${Math.round((Date.now() - startedAt) / 1000)}s）`
        : '等待队列调度…';
    }
    if (s.job && s.job.done && s.job.jz === jz) {
      clearInterval(timer);
      await loadStatus();
      if (s.job.ok) submit();
      else $('proLog').textContent += '\n这一片安装失败，看上面的报错';
    }
  }, 2000);
  $('btnInstall').onclick = async () => {
    await fetch('/api/pro/install', { method: 'POST', body: JSON.stringify({ jz }) });
  };
}

function render(r) {
  const { meta, record } = r;
  const ts = meta.trueSolar;
  const top = `<div class="card">
    <h2>1 · 换算与定位</h2>
    <div class="kv">
      <div><span>公历</span><b>${esc(r.meta.solarDate)}</b></div>
      <div><span>真太阳时</span><b>${esc(ts.text)}</b></div>
      <div><span>时辰</span><b>${esc(ts.branchName)}</b></div>
      <div><span>均时差</span><b>${ts.eotMin} 分</b></div>
      <div><span>经度修正</span><b>${ts.lonCorrMin} 分</b></div>
      <div><span>合计修正</span><b>${ts.totalCorrMin} 分</b></div>
      <div><span>换日</span><b>${ts.dayOffset === 0 ? '不换日' : ts.dayOffset > 0 ? '顺延次日' : '回退前日'}</b></div>
      <div><span>盘键</span><b><code>${esc(meta.key)}</code></b></div>
      <div><span>生年干支</span><b>${esc(meta.jzName)}（第 ${meta.jz} 片）</b></div>
      <div><span>命宫 / 身宫</span><b>${BRANCHES[Number(record.mingBranch)] || record.mingBranch} / ${BRANCHES[Number(record.shenBranch)] || record.shenBranch}</b></div>
      <div><span>五行局</span><b>${esc(record.wxj)}</b></div>
      <div><span>命主</span><b>${esc(record.ms)}</b></div>
      <div><span>经度 / 时区</span><b>${r.lon}° / ${r.utc} 分</b></div>
      <div><span>引擎</span><b>${esc(record.engine)}</b></div>
    </div>
    <p class="empty" style="margin-top:10px">真太阳时 = 钟表时间 + 经度修正（每 1° 差 4 分钟）+ 均时差；晚子时按官方规则顺延次日。</p>
  </div>`;

  const NATAL = [
    ['overview', '命格总览'], ['personality', '性格特质'], ['love', '感情婚姻'],
    ['career', '事业职业'], ['wealth', '财富运势'], ['health', '健康状况'],
    ['family', '兄弟合伙'], ['children', '子女缘分'], ['move', '迁移外出'],
    ['friends', '人际贵人'], ['home', '田宅不动产'], ['spirit', '精神福德'], ['parents', '父母长辈'],
  ];
  const chips = NATAL.map(([k, label], i) => `<button class="chip ${i === 0 ? 'on' : ''}" data-topic="${k}">${label}</button>`).join('');
  const natalCard = `<div class="card">
    <h2>2 · 本命 13 维</h2>
    <div class="chips" id="natalChips">${chips}</div>
    <div class="md" id="natalBody" style="margin-top:12px">${md(record.natal.overview)}</div>
  </div>`;

  const dxRows = (record.daxian || []).map((d, i) => `
    <tr class="clickable" data-dx="${i}">
      <td>第 ${i + 1} 步</td>
      <td>${d.age?.[0]}–${d.age?.[1]} 岁</td>
      <td>${esc(d.palace)}</td>
      <td>${BRANCHES[d.b] || ''}</td>
    </tr>`).join('');
  const dxCard = `<div class="card">
    <h2>3 · 大限 12 步</h2>
    <p class="empty">点任意一行展开这十年的原文解读</p>
    <table class="plain"><thead><tr><th>步</th><th>年龄段</th><th>宫位</th><th>地支</th></tr></thead><tbody id="dxBody">${dxRows}</tbody></table>
    <div class="md" id="dxText" style="margin-top:12px"></div>
  </div>`;

  const lnCard = `<div class="card">
    <h2>4 · 流年（1–120 岁）</h2>
    <p class="empty">每年都带太岁干支、四化与当年原文；点一行展开，按 10 年一组翻页</p>
    <table class="plain"><thead><tr><th>虚岁</th><th>流年宫</th><th>太岁</th><th>四化</th></tr></thead><tbody id="lnBody"></tbody></table>
    <div class="pager" id="lnPager"></div>
    <div class="md" id="lnText" style="margin-top:12px"></div>
  </div>`;

  const flowRows = (record.flow12 || []).map((f) => `
    <tr><td>${esc(f.branch)}</td><td>${esc(f.palace)}</td><td>${esc((f.major || []).join(' ') || '—')}</td>
    <td>${esc((f.lucky || []).join(' ') || '—')}</td><td>${esc((f.sha || []).join(' ') || '—')}</td></tr>`).join('');
  const flowCard = `<div class="card">
    <h2>5 · 流月 / 流日 / 流时（十二宫引动表）</h2>
    <table class="plain"><thead><tr><th>支</th><th>宫位</th><th>主星</th><th>吉星</th><th>煞星</th></tr></thead><tbody>${flowRows}</tbody></table>
    <p class="empty" style="margin-top:8px">此表为固定四化、只移宫的应期参考，吉凶主轴仍以本命 + 大限 + 流年为准。</p>
  </div>`;

  $('proResult').innerHTML = top + natalCard + dxCard + lnCard + flowCard;

  $('natalChips').onclick = (e) => {
    const btn = e.target.closest('[data-topic]');
    if (!btn) return;
    [...$('natalChips').children].forEach((b) => b.classList.toggle('on', b === btn));
    $('natalBody').innerHTML = md(record.natal[btn.dataset.topic]);
  };
  $('dxBody').onclick = (e) => {
    const tr = e.target.closest('[data-dx]');
    if (!tr) return;
    const d = record.daxian[Number(tr.dataset.dx)];
    $('dxText').innerHTML = `<h3>${esc(d.palace)} · ${d.age?.[0]}–${d.age?.[1]} 岁</h3>` + md(d.c?.overview);
  };
  // 当前虚岁：今年 − 出生公历年 + 1（农历年口径，跨春节差 1 岁以内，够定位窗口）
  const birthYear = Number(String(record.refSolar || '').slice(0, 4)) || 0;
  const curAge = birthYear ? Math.min(120, Math.max(1, new Date().getFullYear() - birthYear + 1)) : 1;
  window.__curAge = curAge;
  renderYears(record, Math.floor((curAge - 1) / 10));
}

function renderYears(record, page) {
  yearPage = page;
  const list = record.liunian || [];
  const per = 10;
  const cur = window.__curAge || 1;
  const start = page * per;
  const slice = list.slice(start, start + per);
  $('lnBody').innerHTML = slice.map((y) => `
    <tr class="clickable ${y.age === cur ? 'now' : ''}" data-age="${y.age}">
      <td>${y.age}${y.age === cur ? ' <span class="badge warn">现在</span>' : ''}</td><td>${esc(y.palace)}</td>
      <td>${esc(y.taisuiStemName || '')}${esc(y.taisuiBranchName || '')}</td>
      <td>${esc((y.taisuiSihua || []).join('、') || '—')}</td>
    </tr>`).join('');
  const pages = Math.ceil(list.length / per);
  const btns = [];
  for (let i = 0; i < pages; i++) {
    btns.push(`<button class="chip ${i === page ? 'on' : ''}" data-page="${i}">${i * per + 1}–${Math.min(list.length, i * per + per)}</button>`);
  }
  $('lnPager').innerHTML = btns.join('') + (cur >= 1 && cur <= list.length
    ? ` <button class="chip" data-page="${Math.floor((cur - 1) / per)}">回到现在（虚岁 ${cur}）</button>` : '');
  $('lnPager').onclick = (e) => {
    const b = e.target.closest('[data-page]');
    if (b) renderYears(record, Number(b.dataset.page));
  };
  // 打开就有内容：默认展开「现在」这一年的原文
  const nowRow = slice.find((y) => y.age === cur);
  $('lnText').innerHTML = nowRow
    ? `<h3>虚岁 ${nowRow.age} · ${esc(nowRow.palace)}宫 · ${esc(nowRow.taisuiStemName || '')}${esc(nowRow.taisuiBranchName || '')} 年（现在）</h3>` + md(nowRow.c?.overview)
    : '';
  $('lnBody').onclick = (e) => {
    const tr = e.target.closest('[data-age]');
    if (!tr) return;
    const y = list.find((x) => String(x.age) === tr.dataset.age);
    $('lnText').innerHTML = `<h3>虚岁 ${y.age} · ${esc(y.palace)}宫 · ${esc(y.taisuiStemName || '')}${esc(y.taisuiBranchName || '')} 年</h3>` + md(y.c?.overview);
  };
}

$('psList').onclick = (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const list = loadSaved();
  const x = list[Number(btn.dataset.i)];
  if (!x) return;
  if (btn.dataset.act === 'del') {
    list.splice(Number(btn.dataset.i), 1);
    saveSaved(list);
    renderSaved();
    return;
  }
  if (btn.dataset.act === 'fill') {
    $('pDate').value = x.date; $('pTime').value = x.time; $('pGender').value = x.gender;
    $('pCity').value = x.city || ''; $('pLon').value = x.lon || ''; $('pUtc').value = x.utc || '';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  // 查看：填表 + 立即查询
  $('pDate').value = x.date; $('pTime').value = x.time; $('pGender').value = x.gender;
  $('pCity').value = x.city || ''; $('pLon').value = x.lon || ''; $('pUtc').value = x.utc || '';
  submit();
};

$('psClear').onclick = () => {
  const n = loadSaved().length;
  if (!n) return;
  if (!confirm(`确定清空 ${n} 条历史记录？只影响这台电脑这个浏览器。`)) return;
  localStorage.removeItem(SAVED_KEY);
  renderSaved();
};

renderSaved();
loadStatus();
$('proForm').onsubmit = submit;

// 支持带参直接出盘：/pro?date=1990-05-05&time=08:30&gender=male&city=清远
(() => {
  const q = new URLSearchParams(location.search);
  if (!q.get('date')) return;
  $('pDate').value = q.get('date');
  if (q.get('time')) $('pTime').value = q.get('time');
  if (q.get('gender')) $('pGender').value = q.get('gender');
  if (q.get('city')) $('pCity').value = q.get('city');
  if (q.get('lon')) $('pLon').value = q.get('lon');
  if (q.get('utc')) $('pUtc').value = q.get('utc');
  if (q.get('full') === '0' && $('pFull')) $('pFull').checked = false;
  submit();
})();
/* ---------- 打印 / 存 PDF：把整份盘（13 维 + 大限 + 120 年 + 流月日时）排成一份长文再调起打印 ---------- */
const NATAL_LIST = [
  ['overview', '命格总览'], ['personality', '性格特质'], ['love', '感情婚姻'],
  ['career', '事业职业'], ['wealth', '财富运势'], ['health', '健康状况'],
  ['family', '兄弟合伙'], ['children', '子女缘分'], ['move', '迁移外出'],
  ['friends', '人际贵人'], ['home', '田宅不动产'], ['spirit', '精神福德'], ['parents', '父母长辈'],
];

function buildPrintHtml(r, withYears) {
  const { meta, record } = r;
  const ts = meta.trueSolar;
  const birth = lastQuery || {};
  const head = `<h1>紫微斗数命盘 · 专业版</h1>
    <div class="sub">${esc(meta.solarDate)} ${esc(birth.time || '')} · ${birth.gender === 'female' ? '女' : '男'} · ${esc(r.lon)}°E / 时区 ${esc(r.utc)} 分　|　真太阳时 ${esc(ts.text)}（${esc(ts.branchName)}时）</div>
    <table class="plain"><tbody>
      <tr><th style="width:88px">命宫 / 身宫</th><td>${esc(BRANCHES[Number(record.mingBranch)] || record.mingBranch)} / ${esc(BRANCHES[Number(record.shenBranch)] || record.shenBranch)}</td>
          <th style="width:70px">五行局</th><td>${esc(record.wxj)}</td>
          <th style="width:60px">命主</th><td>${esc(record.ms)}</td></tr>
      <tr><th>生年干支</th><td>${esc(meta.jzName)}（第 ${meta.jz} 片）</td>
          <th>均时差</th><td>${ts.eotMin} 分</td>
          <th>经度修正</th><td>${ts.lonCorrMin} 分</td></tr>
      <tr><th>换日</th><td>${ts.dayOffset === 0 ? '不换日' : ts.dayOffset > 0 ? '顺延次日' : '回退前日'}</td>
          <th>盘键</th><td colspan="3"><code>${esc(meta.key)}</code></td></tr>
    </tbody></table>`;

  const natal = `<h2>一 · 本命 13 维</h2>` + NATAL_LIST.map(([k, label]) =>
    record.natal?.[k] ? `<h3>${label}</h3><div class="md">${md(record.natal[k])}</div>` : '').join('');

  const dxList = record.daxian || [];
  const daxian = `<h2>二 · 大限 12 步</h2>
    <table class="plain"><thead><tr><th>步</th><th>年龄段</th><th>宫位</th><th>地支</th></tr></thead><tbody>
    ${dxList.map((d, i) => `<tr><td>第 ${i + 1} 步</td><td>${d.age?.[0]}–${d.age?.[1]} 岁</td><td>${esc(d.palace)}</td><td>${esc(BRANCHES[d.b] || '')}</td></tr>`).join('')}
    </tbody></table>` + dxList.map((d, i) =>
      d.c?.overview ? `<h3>第 ${i + 1} 步 · ${esc(d.palace)} · ${d.age?.[0]}–${d.age?.[1]} 岁</h3><div class="md">${md(d.c.overview)}</div>` : '').join('');

  const lnList = record.liunian || [];
  const liunian = `<h2>三 · 流年 1–120 岁</h2>
    <table class="plain"><thead><tr><th>虚岁</th><th>流年宫</th><th>太岁</th><th>四化</th></tr></thead><tbody>
    ${lnList.map((y) => `<tr><td>${y.age}</td><td>${esc(y.palace)}</td><td>${esc((y.taisuiStemName || '') + (y.taisuiBranchName || ''))}</td><td>${esc((y.taisuiSihua || []).join('、') || '—')}</td></tr>`).join('')}
    </tbody></table>
    ${withYears ? '<h2>四 · 流年逐年原文</h2>' + lnList.map((y) =>
      y.c?.overview ? `<h3>虚岁 ${y.age} · ${esc(y.palace)}宫 · ${esc((y.taisuiStemName || '') + (y.taisuiBranchName || ''))}年</h3><div class="md">${md(y.c.overview)}</div>` : '').join('')
      : '<p class="sub">（已选择精简版：仅列流年表格，逐年原文请勾选「含 120 年原文」后导出）</p>'}`;

  const flow = `<h2>五 · 流月 / 流日 / 流时（十二宫引动表）</h2>
    <table class="plain"><thead><tr><th>支</th><th>宫位</th><th>主星</th><th>吉星</th><th>煞星</th></tr></thead><tbody>
    ${(record.flow12 || []).map((f) => `<tr><td>${esc(f.branch)}</td><td>${esc(f.palace)}</td><td>${esc((f.major || []).join(' ') || '—')}</td><td>${esc((f.lucky || []).join(' ') || '—')}</td><td>${esc((f.sha || []).join(' ') || '—')}</td></tr>`).join('')}
    </tbody></table>
    <div class="md"><p>此表为固定四化、只移宫的应期参考；吉凶主轴仍以本命 + 大限 + 流年为准。</p></div>`;

  const foot = `<div class="foot">数据来源：上游 final-edition 数据集（CC BY 4.0）本地索引 · 引擎 ${esc(record.engine || '')}<br>
    生成时间 ${new Date().toLocaleString('zh-CN', { hour12: false })} · 本文件由 ziwei-local 专业版导出，仅供个人研习参考。</div>`;
  return head + natal + daxian + liunian + flow + foot;
}

function doPrint(previewOnly) {
  if (!lastData) { $('proResult').innerHTML = '<div class="card empty">先排一次盘，再导出 PDF。</div>'; return; }
  let area = document.querySelector('.print-area');
  if (!area) { area = document.createElement('div'); area.className = 'print-area'; document.body.appendChild(area); }
  const withYears = $('pFull') ? $('pFull').checked : true;
  area.innerHTML = buildPrintHtml(lastData, withYears);
  document.body.classList.add('printing');
  if (previewOnly) return;                     // 只渲染打印稿（?print=1&preview=1 用来预览/校对）
  setTimeout(() => {
    window.print();
    setTimeout(() => document.body.classList.remove('printing'), 300);
  }, 120);
}

$('pPrint').onclick = () => doPrint(false);
window.addEventListener('afterprint', () => document.body.classList.remove('printing'));

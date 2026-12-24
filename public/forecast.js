// /forecast 页面：一个"预测 vs 实际"看板。纯手写 SVG，不引任何库（离线可用）。
// 业务主线：今天怎么看 → 逐期谁对谁错 → 长期谁靠谱 → 原始明细/运维。

const $ = (id) => document.getElementById(id);

// ---------- 方法元数据（页面上"它在赌什么"的说明来源，与 models.mjs 对齐） ----------
const METHODS = [
  { id: 'naive0', name: '置零基线', cat: 'base', color: '#6b6b6b',
    how: '永远预测涨跌 0%，等于什么都不做。',
    read: '任何方法跑不赢它，就说明这套预测没有信息量。' },
  { id: 'coin', name: '抛硬币基线', cat: 'base', color: '#a3a3a3',
    how: '方向按时段哈希随机定，纯随机对照。',
    read: '赢它只是底线，不是本事。' },
  { id: 'mom', name: '动量·追1日', cat: 'stat', color: '#f97316',
    how: '赌今天延续昨天的方向，幅度取昨天的一半。',
    read: '检验"追涨杀跌"在 BTC 上灵不灵。' },
  { id: 'mom5', name: '动量·5日均', cat: 'stat', color: '#b45309',
    how: '看最近 5 天平均涨跌，赌趋势继续。',
    read: '检验"趋势是否有惯性"。' },
  { id: 'meanrev', name: '均值回归', cat: 'stat', color: '#16a34a',
    how: '价格离 20 日均线越远，越赌它往回拉。',
    read: '动量的天然对手，震荡市里可能更灵。' },
  { id: 'logit', name: '逻辑回归', cat: 'stat', color: '#2563eb',
    how: '用动量、均线偏离、RSI、成交量等 10 个特征训练一个涨跌分类器，输出上涨概率。',
    read: '统计派主力，看它概率是否校准得比 0.5 强。' },
  { id: 'ens', name: '统计组合', cat: 'stat', color: '#475569',
    how: '把 逻辑回归 / 5日动量 / 均值回归 按"近期谁更准"加权合成。',
    read: '统计派的代表线。单模型不稳时的兜底。' },
  { id: 'baseZhi', name: '时辰季节基线', cat: 'base', color: '#94a3b8',
    how: '只统计"历史上同一个时辰（日线看同一个星期几）涨的比例"，不学任何别的东西；样本不足 12 个就弃权。',
    read: '零信息基线之二。任何模型赢不过它，就说明它学到的不如"这个钟点爱涨"这条常识。' },
  { id: 'liuyao', name: '六爻·占财', cat: 'div', color: '#0ea5e9',
    how: '以预测时刻起卦，用神取"妻财"（问价格），按旺衰空破给分。',
    read: '术数派。看它是否稳定地偏多或偏空。' },
  { id: 'bazi', name: '八字·看财', cat: 'div', color: '#db2777',
    how: '取目标时段四柱，判"财星能不能担"。',
    read: '术数派。四柱同党 vs 财星强弱定分。' },
  { id: 'ziwei', name: '紫微·财帛宫', cat: 'div', color: '#7c3aed',
    how: '看该时段财帛宫的四化与庙陷。',
    read: '术数派。禄/权/科加分，忌/陷减分。' },
  { id: 'cezi', name: '测字·天干', cat: 'div', color: '#0d9488',
    how: '按日干取字、按宋系字形计笔画起卦。',
    read: '术数派。笔画起上下卦、和数定动爻。' },
];
const BASELINES = [
  { id: 'alwaysUp', name: '全押上涨', cat: 'base', color: '#8f9e86',
    how: '每个时段都押涨，不做任何判断。', read: '零信息基线：赢不过它等于没本事。' },
  { id: 'alwaysDown', name: '全押下跌', cat: 'base', color: '#a98682',
    how: '每个时段都押跌，不做任何判断。', read: '零信息基线：赢不过它等于没本事。' },
];
// 市场线（B1）只进"今日/本小时明细"和名字颜色表，不进折线图的 ALL_IDS：
// 它没有幅度预测（pct 恒为空），画进"预测 vs 实际"图只会是一条空线，反而让人以为它弃权了。
const MARKET = {
  id: 'mkt', name: '市场线', cat: 'mkt', color: '#b45309',
  how: '用币安永续的期现溢价（标记价÷指数−1）与散户多空比，按最近 48 小时的分位判方向：溢价高=看涨，多空比高=看跌，两者矛盾时就弃权。',
  read: '对照尺，不是自家预测。连"市场自己的看法"都跑不赢的方法，别急着下注。注意它不是期权隐含概率——Deribit/Polymarket 在本机不可达，这是代理线。',
};
const M = Object.fromEntries([...METHODS, ...BASELINES, MARKET].map((m) => [m.id, m]));
const CAT_LABEL = { base: '基线', stat: '统计', div: '术数', mkt: '市场' };
// 线型按类别固定：即使色弱/黑白打印，也能靠"虚线=基线、实线=统计、点线=术数"分辨
const DASH = { base: '5 3', stat: '', div: '2 3', mkt: '6 2' };
const dashOf = (id) => DASH[(M[id] || {}).cat] || '';
const ALL_IDS = METHODS.map((m) => m.id);

const state = {
  horizon: '1d',
  window: 90,
  scope: 'live',                             // live=只看赛前预测（默认）；rerun=含补算；all=含模拟
  ver: 'all',                                // all=不分代码版本；other=只看某一版（防止拿旧口径给新代码记成绩）
  selected: ['ens', 'liuyao', 'bazi', 'ziwei', 'cezi'], // 主图/累计图默认对比这 5 条
  rankTop: ['ens', 'logit', 'mom', 'meanrev', 'mom5'],  // 排行前 5（"只看前 5"按钮用）
  data: null,                                 // 当前周期的 series 缓存：{id -> [{ts,pred,actual,hit,cumHitRate}]}
  tz: (() => { try { return localStorage.getItem('fcTz') || 'local'; } catch { return 'local'; } })(), // 时间轴：local | utc
  cost: 0.1,                                  // 往返成本口径（%）：0.1 乐观 / 0.2 真实 taker / 0.3 含滑点
  stats: null,                                // 最近一次排行接口的原始返回（纸面账本要用里面的回撤/连亏）
  verdict: null,                              // 当前展示的结论（复制/导出 PNG 用）
  health: null,                               // 最近一次 /api/fc/health 返回（状态条用）
};

// ---------- 小工具 ----------
const fmt = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toFixed(d));
const signed = (v, d = 2) => {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(d)}%`;
};
const cls = (v) => (v > 0.1 ? 'up' : v < -0.1 ? 'down' : 'flat');
const arrow = (v) => (v > 0.1 ? '↑' : v < -0.1 ? '↓' : '→');
const pad2 = (n) => String(n).padStart(2, '0');
const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);                 // 日线：UTC 日（K 线本身按 UTC 切）
const hourOf = (ts) => {
  const d = new Date(ts);
  if (state.tz === 'utc') return d.toISOString().slice(5, 13).replace('T', ' ');
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:00`;  // 本地时区
};
const stampOf = (ts) => (state.horizon === '1h' ? hourOf(ts) : dayOf(ts));
// 坐标轴/浮层里标注“这是哪个时区的时间”
const tzTag = () => (state.horizon === '1h' ? (state.tz === 'utc' ? 'UTC' : '本地时间') : 'UTC 日');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function api(path, body) {
  const opt = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {};
  const res = await fetch(path, opt);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}
const msg = (t) => { $('fcMsg').textContent = t; };

// ---------- 表格骨架 ----------
// 列数 > 6 的表在窄屏默认只显示前 6 列，按钮展开全部（CSS 负责过滤列，桌面端始终全列）
function table(rows, head) {
  const more = head.length > 6;
  return `<div class="tbl-wrap${more ? ' has-more' : ''}">`
    + (more ? `<button class="tbl-toggle" type="button" data-cols="${head.length}" aria-expanded="false">展开全部 ${head.length} 列</button>` : '')
    + `<div class="tw"><table class="fc"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>`
    + rows.map((r) => (typeof r === 'string'
      ? `<tr class="grp"><td colspan="${head.length}">${r}</td></tr>`
      : `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)).join('')
    + '</tbody></table></div></div>';
}

// 宽表"展开全部/收起"：事件委托，表是后续动态注入的
document.addEventListener('click', (e) => {
  const btn = e.target.closest && e.target.closest('.tbl-toggle');
  if (!btn) return;
  const wrap = btn.closest('.tbl-wrap');
  if (!wrap) return;
  const open = wrap.classList.toggle('expanded');
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.textContent = open ? '收起（只看前 6 列）' : `展开全部 ${btn.dataset.cols} 列`;
});

// 手机端菜单折叠
(function mobileMenu() {
  const sidePanel = document.querySelector('.side');
  const btn = $('menuToggle');
  if (!sidePanel || !btn) return;
  const setOpen = (open) => {
    sidePanel.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.textContent = open ? '✕ 收起' : '☰ 菜单';
  };
  btn.addEventListener('click', () => setOpen(!sidePanel.classList.contains('open')));
  sidePanel.querySelectorAll('nav a').forEach((a) => a.addEventListener('click', () => {
    if (window.matchMedia && window.matchMedia('(max-width: 980px)').matches) setOpen(false);
  }));
})();


// ---------- 口径提示（所有百分比都能悬停/点击看解释）----------
const TIPS = {
  dir: '方向＝它这一注押涨、押跌还是弃权。<b>弃权</b>表示这期它不表态（不进命中率分母）。',
  predPct: '预测幅度＝它预计这根 K 线涨跌多少（%）。正负是方向，大小要和 ATR 一起看：太小就是“没什么可说”。',
  pUp: '上涨概率＝模型给出的“这一期收涨”的概率。50% = 完全没观点；离 50% 越远＝它越有把握（但准不准要另说）。',
  range80: '80% 区间＝它认为真实涨跌有八成概率落在这个范围内。真实值经常跑出去，就说明区间给窄了（看“区间覆盖%”）。',
  dirN: '可判＝真正参与计分的次数，也就是命中率的分母。<b>n&lt;30 基本不用看</b>；要在 95% 置信下分辨 55% 与 50%，小时线约需 380 个时段，日线约需 120 天。',
  abstain: '弃权率＝这期它没表态的比例。弃权越高，命中率只代表“它愿意说话的那几次”，和别人不可比。',
  hitRate: '方向命中率＝给了方向的时段里猜对的比例，对÷（对＋错）。弃权和平盘不进分母。方括号是按样本量算的 95% 置信区间，<b>跨过 50% ＝ 还在瞎猜范围</b>。',
  netPerBet: '扣成本/笔＝每笔下注扣掉 0.1% 往返手续费后的平均收益。<b>正数才赚钱</b>；命中率高但这里是负数很常见。',
  netSum: '累计%＝这段时间按 1 单位本金一路累加的收益（% 本金）。0 以上才赚；样本少时曲线形状别当真。',
  mae: 'MAE%＝预测幅度与真实涨跌的平均绝对误差（百分点），衡量“幅度猜得准不准”，与方向对错无关。',
  brier: 'Brier＝概率预测的均方误差，越低越好。<b>0.25 相当于永远说 50%</b>，低于它才算概率有信息量。',
  pair: '配对检验：只比两条方法<b>都表过态</b>的时段，数"一方对、另一方错"的次数。两边差不多＝分不出高低；p &lt; 0.05 才算真的更强。它比各算各的命中率灵敏，因为同一时段的行情噪声被抵消了。',
  qValue: 'q 值＝多重比较校正后的显著性（BH-FDR）。同时考 12 条方法，哪怕全是瞎猜，也总有一条"碰巧"过 5% 线；q 值就是把这个运气扣掉。<b>q &lt; 0.05 才算真的站得住</b>；q 越大越像运气。样本不足 30 条的方法不算，显示「—」。',
  edge: '超同批基线（pt）＝这条方法的命中率 − 在<b>它自己表过态的那些时段</b>里"永远押涨/永远押跌"能中的比例（取高的那边）。<br>为什么必须同批比：均值回归只在 48 个时段表态，全押上涨是在 54 个时段上算的，分母不同不能直接比。这个数是<b>负的</b>就说明"它挑时段挑得比瞎押还不如"。',
  bias: '幅度偏差＝平均(预测涨跌 − 实际涨跌)。<b>正数</b>＝长期高估幅度，负数＝长期低估。MAE 只说"差多少"，这一列说"往哪边偏"。',
  logLoss: 'LogLoss（对数损失）＝比 Brier 更狠的概率评分，<b>0.693 相当于永远说 50%</b>，越低越好。它对“嘴硬又错”罚得特别重：说 65% 结果跌，罚得比说 52% 重得多。',
  coverage: '区间覆盖%＝真实涨跌落进“80% 预测区间”的比例。理想约 80%；偏低＝区间太窄（过度自信），偏高＝区间太宽（没信息）。<br>区间宽度从 2026-12-24 起改为按"该模型自己历史偏差的 80 分位"来定，之前是固定 0.75×ATR——所以覆盖偏低的旧记录是旧口径，新旧混算会显得偏低。',
  sampleTag: '样本＝可判次数所处的档位：偏少（&lt;30）时命中率会上下乱跳，别急着下结论。',
  gate: '门槛＝|上涨概率−50%|，单位百分点。10pt＝只押概率≥60% 或≤40% 的时段。抬高门槛只是“少下注”，<b>不等于更准</b>。',
  wfHit: '滚动回测命中率＝历史 K 线重放规则的命中率（步数＝重放出的下注次数）。它证明不了今天好用，且<b>不能和 live 成绩混看</b>。',
  flat: '平盘＝|实际涨跌| 小于阈值，视为没有方向。判“平”不等于判对，只是不计分。',
};

// tp(key,label)：给表头/字段挂一个问号 + 提示
function tp(key, label) {
  const t = TIPS[key];
  if (!t) return label;
  return `<span data-tip="${esc(t)}">${label}<i class="qq">?</i></span>`;
}

// 全局只用一个浮层：悬停 150ms 出现，点击也能开（触屏），Esc 关闭
(function tooltipEngine() {
  const tip = document.createElement('div');
  tip.className = 'tipg';
  document.body.appendChild(tip);
  let timer = null; let cur = null;
  const place = (x, y) => {
    const r = tip.getBoundingClientRect();
    let left = x + 14; let top = y + 16;
    if (left + r.width > innerWidth - 10) left = Math.max(10, x - r.width - 14);
    if (top + r.height > innerHeight - 10) top = Math.max(10, y - r.height - 14);
    tip.style.left = `${left}px`; tip.style.top = `${top}px`;
  };
  const show = (el, x, y) => {
    tip.innerHTML = el.getAttribute('data-tip');
    tip.style.display = 'block';
    place(x, y);
  };
  const hide = () => { clearTimeout(timer); tip.style.display = 'none'; cur = null; };
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (!el || el === cur) return;
    cur = el;
    clearTimeout(timer);
    timer = setTimeout(() => show(el, e.clientX, e.clientY), 150);
  });
  document.addEventListener('mousemove', (e) => {
    if (!cur || tip.style.display !== 'block') return;
    place(e.clientX, e.clientY);
  });
  document.addEventListener('mouseout', (e) => {
    if (e.target.closest && e.target.closest('[data-tip]')) hide();
  });
  document.addEventListener('click', (e) => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (!el) return;
    if (cur === el && tip.style.display === 'block') { hide(); return; }
    clearTimeout(timer); cur = el;
    show(el, e.clientX || innerWidth / 2, e.clientY || 120);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
  window.addEventListener('scroll', hide, { passive: true });
})();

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

// 成本口径切换：0.1 乐观 / 0.2 真实 taker / 0.3 含滑点。改一下三张图和账本一起重算
function renderCostChips() {
  const host = $('eqCostChips');
  if (!host) return;
  const opts = [
    [0.1, '0.1% 乐观', '只算手续费，假设零滑点，是最宽松的一档'],
    [0.2, '0.2% 真实 taker', '现货吃单双边的手续费量级，判断"能不能真做"主要看这一档'],
    [0.3, '0.3% 含滑点', '再加点差与滑点，最保守的一档'],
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
  host.innerHTML = table(rows, ['方法', '下注笔数', '累计@0.1%', '累计@0.2%', '累计@0.3%', '最大回撤', '最长连亏', '盈亏比', '扣费后胜率']);
  const pos = list.filter((m) => m.netSum !== null && m.netSum > 0).length;
  const posReal = list.filter((m) => m.netSum02 !== null && m.netSum02 !== undefined && m.netSum02 > 0).length;
  $('ldgNote').textContent = `${list.length} 条有下注（含抛硬币等对照） · 扣 0.1% 后 ${pos} 条为正，扣真实 0.2% 后 ${posReal} 条为正`;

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
    parts.push(`真实成本 0.2% 下，<b>${big.length} 条</b>方法扣费后仍为正：${big.slice(0, 3).map((m) => `${nm(m.model)} ${m.netSum02 > 0 ? '+' : ''}${fmt(m.netSum02, 1)}%（${m.bets} 笔）`).join('、')}。`);
  } else if (up.length) {
    // 有正的，但每一条都笔数太少 → 只能说"看着像赚，其实是运气"
    parts.push(`真实成本 0.2% 下，${real.length} 条正经方法里只有 ${up.length} 条勉强为正：`
      + `${up.slice(0, 2).map((m) => `${nm(m.model)} +${fmt(m.netSum02, 2)}%（${m.bets} 笔）`).join('、')}，`
      + (real.length > up.length
        ? `笔数这么少属于运气；其余 <b>${real.length - up.length} 条</b>扣费后都是亏的（最差 ${nm(worst.model)} ${fmt(worst.netSum02, 1)}%）。`
        : '笔数这么少属于运气。'));
  } else {
    parts.push(`真实成本 0.2% 下，<b>${real.length} 条正经方法全部为负</b>（最好的 ${nm(best.model)} 也亏 ${fmt(best.netSum02, 1)}%，${best.bets} 笔）。`);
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
  $('eqNote').textContent = `扣 ${state.cost}% 往返成本 · ${ids.length} 条方法`;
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
  $('kConsensus').innerHTML = preds.length
    ? `<span class="up">${up}涨</span> / <span class="down">${down}跌</span>`
      + (flat ? ` / <span class="flat">${flat}平</span>` : '')
      + (abstain ? ` / <span class="muted">${abstain}弃权</span>` : '')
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
  $('kHit').innerHTML = tooFew
    ? '<span class="badge warn">样本不足</span>'
    : (lastCum ? `<span class="${lastCum.cumHitRate >= 50 ? 'up' : 'down'}">${fmt(lastCum.cumHitRate, 1)}%</span>` : '—');
  $('kHitSub').textContent = tooFew
    ? `只有 ${ens.length} 天，日线要 120 天才看命中率`
    : `${ens.length} 个已结算时段`;

  // ---- 今日预测明细 ----
  $('todayTitle').firstChild.textContent = (isH ? '本小时预测明细 ' : '今日预测明细 ');
  $('todayNote').textContent = targetTs ? `目标 ${stampOf(targetTs)} ${tzTag()}` : '未生成';
  if (!preds.length) {
    $('todayTable').innerHTML = `<div class="muted">还没有${isH ? '本小时' : '今日'}预测。${isH ? '每小时 :05 自动生成' : '每日 UTC 01:00 自动生成'}，也可点「立即预测」。</div>`;
  } else {
    const map = new Map(preds.map((p) => [p.model, p]));
    const rowsHtml = [...METHODS, MARKET].filter((m) => map.has(m.id)).map((m) => {
      const r0 = (rows.find((x) => x.model === m.id)) || {};
      const dir = map.get(m.id).dir;
      const pct = isH ? r0.pct_pred : r0.pct;
      const pUp = isH ? r0.p_up : r0.pUp;
      const lo = isH ? r0.lo : r0.lo; const hi = isH ? r0.hi : r0.hi;
      return [
        `<span style="color:${m.color}">●</span> ${m.name}`,
        `<span class="cat ${m.cat}">${CAT_LABEL[m.cat]}</span>`,
        `<span class="${dir === 'up' ? 'up' : dir === 'down' ? 'down' : 'flat'}">${dir === 'up' ? '看涨 ↑' : dir === 'down' ? '看跌 ↓' : dir === 'abstain' ? '弃权 —' : '看平 →'}</span>`,
        `<span class="${cls(pct)}">${signed(pct)}</span>`,
        fmt(pUp, 3),
        `${signed(lo)} ~ ${signed(hi)}`,
        `<span class="note">${esc(m.how)}</span>`,
      ];
    });
    $('todayTable').innerHTML = table(rowsHtml, ['方法', '类别', tp('dir', '方向'), tp('predPct', '预测幅度'), tp('pUp', '上涨概率'), tp('range80', '80% 区间'), '怎么赌']);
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

// 成绩排行
async function renderRank() {
  const st = await api(`/api/fc/stats?horizon=${state.horizon}&window=${state.window}&scope=${state.scope}&ver=${state.ver}`);
  state.stats = st;
  const scopeText = state.scope === 'live' ? '仅赛前预测' : state.scope === 'rerun' ? '含事后补算' : '含模拟行';
  const list = st.models.filter((m) => m.dirN > 0).sort((a, b) => {
    const ra = a.hitRate === null ? -1 : a.hitRate;
    const rb = b.hitRate === null ? -1 : b.hitRate;
    return rb - ra;
  });
  const verText = state.ver === 'all' ? '全部版本' : state.ver === 'current' ? `当前版本 ${st.codeVer}` : state.ver;
  // 窗口天数与"库里真有几天行情"是两件事：只写窗口天数会让人误以为样本很足
  const spanTxt = st.dataSpanDays ? `（库里行情只有 ${st.dataSpanDays} 天）` : '';
  const note = `窗口 ${state.window >= 100000 ? '全部' : '最近 ' + state.window + ' 天'}${spanTxt} · ${scopeText} · ${verText} · 共 ${st.targets} 个时段`;
  $('rankNote').textContent = note;

  // 版本下拉：每次改预测逻辑都会换版本号，混着算等于把不同尺子量的身高放一起
  const vers = st.vers || [];
  const sel = $('fcVer');
  const opt = [['all', `版本：全部（${vers.reduce((a, v) => a + v.n, 0)} 条）`]]
    .concat(vers.map((v) => [v.ver, `版本 ${v.ver === st.codeVer ? v.ver + '（当前）' : v.ver}（${v.n} 条 / ${v.targets} 时段）`]));
  sel.innerHTML = opt.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  sel.value = state.ver;
  const hasCurrent = vers.some((v) => v.ver === st.codeVer);
  $('rankVerNote').textContent = !vers.length
    ? `当前代码版本 ${st.codeVer}，这个窗口里还没有已结算数据。`
    : vers.length > 1
      ? `当前代码版本 ${st.codeVer}；这份成绩单混了 ${vers.length} 个版本（${vers.map((v) => `${v.ver} ${v.n} 条`).join('、')}）。门槛/口径不同，横向比之前先切到同一版本。`
      : hasCurrent
        ? `当前代码版本 ${st.codeVer}，这个窗口的数据都属于这一版，可以放心比。`
        : `当前代码版本 ${st.codeVer}，但窗口里的 ${vers[0].n} 条都产生于加版本号之前（标为 legacy），口径可能不同；新版本的预测要等下一个整点结算后才出现。`;
  if (!list.length) { $('rankTable').innerHTML = '<div class="muted">该窗口/口径下没有已结算数据。切到「赛前＋事后补算」能看到更多历史。</div>'; return; }
  state.rankTop = list.filter((m) => !m.baseline).slice(0, 5).map((m) => m.model);
  const flag = { '样本不足': '<span class="badge warn">样本不足</span>', '偏少': '<span class="badge">样本偏少</span>', '正常': '' };
  const rowOf = (m, i) => {
    const meta = M[m.model] || { name: m.model, color: '#888', cat: 'stat' };
    const hr = m.hitRate;
    const barW = hr === null ? 0 : Math.max(2, Math.min(100, hr));
    const bootTxt = (m.ciLowBoot === null || m.ciLowBoot === undefined) ? ''
      : `；按"相邻小时不独立"做块自助校正后 [${m.ciLowBoot}–${m.ciHighBoot}]`;
    const ciTip = m.ciLow === null ? '' : ` title="95% 置信区间（Wilson）：${m.ciLow}–${m.ciHigh}%${bootTxt}。小时线相邻时段不独立，威尔逊区间会偏窄，结论用的是校正后那个下界。"`;
    const ci = (m.ciLow === null || m.ciHigh === null) ? '' : ` <span class="mutedsm"${ciTip}>[${m.ciLow}–${m.ciHigh}${m.ciLowBoot !== null && m.ciLowBoot !== undefined ? `<span class="mutedsm"> → ${m.ciLowBoot}–${m.ciHighBoot}</span>` : ''}]</span>`;
    const crosses = m.ciLow !== null && m.ciLow <= 50 && m.ciHigh >= 50;
    return [
      `<b>${m.baseline ? '·' : i + 1}</b>`,
      `<span style="color:${meta.color}">●</span> ${meta.name} ${m.baseline ? '<span class="badge">基线</span>' : ''}`,
      String(m.dirN),
      m.abstainRate === null ? '—' : `${fmt(m.abstainRate, 0)}%`,
      (hr === null || (state.horizon === '1d' && m.dirN < 30))
        ? `<span class="badge warn">样本不足</span> <span class="mutedsm">${m.dirN}/120 天</span>`
        : `<span class="${hr >= 50 ? 'up' : 'down'}">${fmt(hr, 1)}%</span>${ci} <span class="rank-bar"><i style="width:${barW}%;background:${hr >= 50 ? '#2f7d32' : '#c8463f'}"></i></span>${crosses ? ' <span class="mutedsm" title="95% 置信区间跨过 50%，也就是还分不清是不是瞎猜">±</span>' : ''}${m.hitRateStrict !== null && m.hitRateStrict !== undefined ? ` <span class="mutedsm">严 ${m.hitRateStrict}%</span>` : ''}${(m.dirN >= 10 && hr !== null && hr <= 40 && m.invHitRate !== null) ? ` <span class="mutedsm" title="把它的方向反过来用，能中 ${m.invHitRate}%。样本只有 ${m.dirN} 次，先当'可能写反了'的线索，别当策略">↺ 反指 ${m.invHitRate}%</span>` : ''}`,
      m.edge === null || m.edge === undefined ? '<span class="mutedsm">—</span>'
        : `<span class="${m.edge > 0 ? 'up' : 'down'}">${m.edge > 0 ? '+' : ''}${fmt(m.edge, 1)}pt</span>`,
      // 交易视角：每笔期望收益 + 累计。命中率高但每笔期望为负 → 这套规则赚不到钱
      m.netPerBet === null || m.netPerBet === undefined ? '—'
        : `<span class="${m.netPerBet > 0 ? 'up' : 'down'}">${m.netPerBet > 0 ? '+' : ''}${fmt(m.netPerBet, 2)}%</span>`,
      m.netSum === null || m.netSum === undefined ? '—' : `<span class="${m.netSum > 0 ? 'up' : 'down'}">${m.netSum > 0 ? '+' : ''}${fmt(m.netSum, 1)}%</span>`,
      fmt(m.mae),
      m.bias === null || m.bias === undefined ? '—'
        : `<span class="${m.bias > 0 ? 'down' : m.bias < 0 ? 'up' : ''}">${m.bias > 0 ? '+' : ''}${fmt(m.bias, 2)}</span>`,
      fmt(m.brier, 4),
      m.logLoss === null || m.logLoss === undefined ? '—' : fmt(m.logLoss, 4),
      m.coverage === null ? '—' : `${fmt(m.coverage, 0)}%`,
      // 多重比较校正后的显著性：q<0.05 才算"过了 12 条一起考"这条线
      m.qValue === null || m.qValue === undefined ? '<span class="mutedsm">—</span>'
        : m.significant ? `<b class="up">${fmt(m.qValue, 3)}</b> <span class="badge">显著</span>`
          : `<span class="muted">${fmt(m.qValue, 3)}</span>`,
      flag[m.sample] || '',
    ];
  };
  // 分组显示：核心组才评强弱，观察席和术数只摆出来看，不和核心混排
  const GROUPS = [
    ['core', '核心策略 —— 评强弱只看这三条（趋势 / 反转 / 概率模型彼此不重复）'],
    ['watch', '观察席 —— 同族重复的算法（跟核心用同一批价重算），只记录、不参评'],
    ['divine', '术数实验组 —— 另一个体系，单独看，不抢结论'],
    ['baseline', '零信息对照 —— 任何方法赢不过它们，就说明没本事'],
  ];
  const rows = [];
  for (const [tier, title] of GROUPS) {
    const g = list.filter((m) => (m.tier || 'watch') === tier);
    if (!g.length) continue;
    rows.push(`${title}`);
    g.forEach((m, i) => rows.push(rowOf(m, i)));
  }
  $('rankTable').innerHTML = table(rows, ['#', '方法', tp('dirN', '可判'), tp('abstain', '弃权'), tp('hitRate', '方向命中 [95%CI]'), tp('netPerBet', '扣成本/笔'), tp('netSum', '累计%'), tp('mae', 'MAE%'), tp('bias', '偏差'), tp('brier', 'Brier'), tp('logLoss', 'LogLoss'), tp('coverage', '区间覆盖'), tp('qValue', 'q 值'), tp('sampleTag', '样本')]);

  const maxN = list.filter((m) => !m.baseline).reduce((a, m) => Math.max(a, m.dirN), 0);
  const need = state.horizon === '1d' ? 120 : 380;
  const auto = state.horizon === '1d'
    ? '日线一天只出一个样本，所以门槛单独放宽到 120 天（约 4 个月）；能不能下结论仍看 95%CI 下界是否高于 50% 和 q 值，门槛低不等于放松标准。'
    : '小时线的相邻时段并不独立（一波行情能连着好几小时），所以普通置信区间偏乐观。表里方括号第一个区间是普通算法，箭头后面是"把连涨连跌一起搬进抽样"的校正区间（块自助法），箭头后的区间一般更宽（个别方法样本少时会略窄，那是抽样波动）；结论用箭头后的下界把关，并要求跨过 30 天。';
  $('rankSample').textContent = (maxN >= need
    ? `样本量：可判最多的方法已有 ${maxN} 个时段，达到 95% 置信下分辨 55% vs 50% 所需的约 ${need} 个，可以开始当真看。`
    : `样本量：可判最多的方法只有 ${maxN} 个时段；要在 95% 置信下分辨 55% vs 50% 约需 ${need} 个（按 n≈(1.96×0.5/0.05)² 估），还差 ${need - maxN} 个——这期间命中率上下跳是正常的，别急着下结论。`) + auto;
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
  // 时刻跟着页面时区开关走，别一半本地一半 UTC
  const hmOf = (ts) => {
    const x = new Date(ts);
    return state.tz === 'utc'
      ? `${pad2(x.getUTCHours())}:${pad2(x.getUTCMinutes())}`
      : `${pad2(x.getHours())}:${pad2(x.getMinutes())}`;
  };
  const dayOfTz = (ts) => {
    const x = new Date(ts);
    return state.tz === 'utc'
      ? x.toISOString().slice(5, 10)
      : `${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}`;
  };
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
          : `${new Date(endTs).toISOString().slice(5, 10)} 00:10 UTC`}</span>`;
    const actual = t.actual === null || t.actual === undefined ? '—' : `<span class="${cls(t.actual)}">${signed(t.actual)}</span>`;
    const span1 = d.horizon === '1h'
      ? `${dayOfTz(t.ts)} ${hmOf(t.ts)}<span class="mutedsm">–${hmOf(endTs)}</span>`
      : `${stampOf(t.ts)}<span class="mutedsm">（UTC 日 00:00–24:00）</span>`;
    return [span1, kind, String(t.n), when, settled, actual, `<span class="mutedsm">${t.codeVer}</span>`];
  });
  $('pulseTargets').innerHTML = rows.length
    ? table(rows, [`时段（${d.horizon === '1d' ? 'UTC 日' : state.tz === 'utc' ? 'UTC' : '本机时区'}）`, '类型', '预测条数', '落库时机', '结算', '实际涨跌', '代码版本'])
      + `<p class="hint mutedsm" style="margin:6px 0 0">一行是一个时段：建仓机会来自"这个时段往哪走"，时段收线后才能对答案。小时线 11:00 那行＝11:00–12:00 这一小时，12:00 收线、12:05 结算，所以 11:20 看到"待结算"是正常的。</p>`
    : '<div class="muted">最近没有预测记录。</div>';

  const nameCn = { fetch: '抓行情', predict: '预测', settle: '结算', backup: '备份', push: '每日信', verdict: '结论推送', move: '异动快报', tick: '心跳', alert: '掉线告警' };
  const jobs = (d.jobs || []).slice(0, 30).map((j) => [
    `<span class="mutedsm">${String(j.started_at).slice(5, 16).replace('T', ' ')}</span>`,
    nameCn[j.name] || j.name,
    j.horizon || '',
    j.ok ? '<span class="up">成功</span>' : '<span class="down">失败</span>',
    `<span class="mutedsm">${esc(String(j.note || '').slice(0, 90))}</span>`,
  ]);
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
      stampOf(r.target_ts),
      `<span style="color:${m.color}">●</span> ${m.name}`,
      `<span class="${cls(r.pct_pred)}">${signed(r.pct_pred)}</span>`,
      r.actual_pct === null ? '<span class="muted">未结算</span>' : `<span class="${cls(r.actual_pct)}">${signed(r.actual_pct)}</span>`,
      r.hit_dir === null || r.hit_dir === undefined ? `<span class="muted">${r.dir_pred === 'abstain' ? '弃权' : '—'}</span>` : r.hit_dir ? '<span class="up">✓</span>' : '<span class="down">✗</span>',
      r.abs_err == null ? '—' : fmt(r.abs_err),
      r.sim ? '<span class="badge sim">回填</span>' : r.rerun ? '<span class="badge">补跑</span>' : '',
      r.suspicious ? '<span class="badge warn">可疑</span>' : '',
    ];
  });
  $('detailTable').innerHTML = table(rowsHtml, ['时段', '方法', '预测', '实际', '方向', '误差', '', '']);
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
//  ★ 本期结论：程序算完的一句话（模板+数字，不调用任何模型）
// ============================================================
const VD_LABEL = {
  ok: '已达标 · 有结论', insufficient: '样本不足 · 不下判断', pending: '未收盘',
  missing: '数据缺失 · 不出结论', unreliable: '数据可疑 · 本期不算数',
};
const VD_CLASS = { ok: 'ok', insufficient: 'warn', pending: '', missing: 'bad', unreliable: 'bad' };
let vdSlot = null;   // 非空表示用户在看历史某一期，不再跟随"当前"

function fillHourSelect() {
  const sel = $('vdHour');
  if (!sel) return;
  sel.style.display = state.horizon === '1h' ? '' : 'none';
  if (!sel.options.length) {
    sel.innerHTML = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${String(h).padStart(2, '0')}:00 UTC</option>`).join('');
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
  const when = v.targetTs ? `${horizonLabel} ${stampFull(v.targetTs)} UTC` : '';
  const out = [`BTC 预测台 · 本期结论（${badge}）`, v.title || '', when, ''];
  for (const l of v.lines || []) out.push(String(l).replace(/\*\*/g, ''));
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
  const when = v.targetTs ? `${horizonLabel} · ${stampFull(v.targetTs)} UTC` : '';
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

function renderVerdict(v, hint) {
  const badge = $('vdState');
  if (!v) {
    state.verdict = null;
    renderStatusBar();
    $('vdTitle').textContent = '取不到结论';
    $('vdLines').innerHTML = '<li class="muted">接口没有返回内容，稍后再试。</li>';
    badge.textContent = '—'; badge.className = 'vd-badge';
    return;
  }
  state.verdict = v;
  renderStatusBar();
  vdSlot = v.targetTs || null;
  badge.textContent = VD_LABEL[v.state] || v.state;
  badge.className = `vd-badge ${VD_CLASS[v.state] || ''}`;
  $('vdTitle').textContent = v.title || '';
  const when = v.targetTs ? stampFull(v.targetTs) : '';
  // targetTs 是 K 线的开盘时间：小时线要说"01:00–02:00 这一小时"，日线说"这一天"
  const span = state.horizon === '1h'
    ? `该小时 ${when.slice(11, 16)}–${String((Number(when.slice(11, 13)) + 1) % 24).padStart(2, '0')}:00 UTC`
    : `该日 ${when.slice(0, 10)}（UTC）`;
  $('vdTime').textContent = span;
  $('vdLines').innerHTML = (v.lines || []).map((l) => {
    // **不下结论** 这类加粗标记直接转成 <b>，其余转义
    const html = esc(l).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    return `<li>${html}</li>`;
  }).join('');
  $('vdEvidence').innerHTML = vdEvidenceHtml(v);
  const h = $('vdHint');
  if (h) h.textContent = hint || '';
}

async function loadVerdict(query = '') {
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
        ? `当前这一期（${stampFull(cur.targetTs)} UTC 收盘）还在走：${(cur.evidence?.pre?.total) ?? 0} 条预测已下，到点后自动出结论。`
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

// ============================================================
//  总加载
// ============================================================
async function loadAll() {
  const st = await api('/api/fc/status');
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
  tzBtn.textContent = `时间轴：${state.tz === 'utc' ? 'UTC' : '本地'}`;
}
if (tzBtn) {
  tzBtn.addEventListener('click', () => {
    state.tz = state.tz === 'utc' ? 'local' : 'utc';
    try { localStorage.setItem('fcTz', state.tz); } catch {}
    paintTzBtn();
    renderCharts();
    renderPulse();      // 脉动表里的时段区间也跟时区走，别只刷新图
    renderDetail();
  });
}

[...document.querySelectorAll('.period-tabs [data-h]')].forEach((b) => b.addEventListener('click', async () => {
  state.horizon = b.dataset.h;
  state.window = state.horizon === '1h' ? 30 : 90;
  [...document.querySelectorAll('.period-tabs [data-h]')].forEach((x) => x.classList.toggle('on', x === b));
  buildWindowOptions();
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

// #h=1h 直接进小时面板
if (/h=1h/.test(location.hash)) {
  state.horizon = '1h'; state.window = 30;
  [...document.querySelectorAll('.period-tabs [data-h]')].forEach((x) => x.classList.toggle('on', x.dataset.h === '1h'));
}

// 本期结论：日期 / 整点查询
(function verdictOps() {
  const d = $('vdDate');
  const h = $('vdHour');
  if (!d) return;
  d.value = new Date().toISOString().slice(0, 10);
  h.value = String(new Date().getUTCHours());
  $('vdGo').addEventListener('click', () => {
    if (!d.value) { $('vdHint').textContent = '先选一个日期'; return; }
    const q = `&date=${d.value}${state.horizon === '1h' ? `&hour=${h.value}` : ''}`;
    loadVerdict(q);
  });
  $('vdNow').addEventListener('click', () => {
    d.value = new Date().toISOString().slice(0, 10);
    h.value = String(new Date().getUTCHours());
    loadVerdict();
  });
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

loadAll().catch((e) => { $('leadLine').textContent = `加载失败：${e.message}`; });
setInterval(() => { loadAll().catch(() => {}); }, 60e3);
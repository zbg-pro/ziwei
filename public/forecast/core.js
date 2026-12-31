// 前端核心（C5 拆分）：页面元数据、状态、格式化、接口/表格/提示等公共件。
// 只做纯工具与共享状态，不直接渲染业务卡片。
export const $ = (id) => document.getElementById(id);

// ---------- 方法元数据（页面上"它在赌什么"的说明来源，与 models.mjs 对齐） ----------
export const METHODS = [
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
export const BASELINES = [
  { id: 'alwaysUp', name: '全押上涨', cat: 'base', color: '#8f9e86',
    how: '每个时段都押涨，不做任何判断。', read: '零信息基线：赢不过它等于没本事。' },
  { id: 'alwaysDown', name: '全押下跌', cat: 'base', color: '#a98682',
    how: '每个时段都押跌，不做任何判断。', read: '零信息基线：赢不过它等于没本事。' },
  { id: 'persist', name: '持续性', cat: 'base', color: '#9ca3af',
    how: '上一根 K 线涨就押涨、跌就押跌，不做任何模型判断。',
    read: '强基线：趋势惯性本身就有多强，模型赢不过它就等于没学到东西。' },
];
// 市场线（B1）只进"今日/本小时明细"和名字颜色表，不进折线图的 ALL_IDS：
// 它没有幅度预测（pct 恒为空），画进"预测 vs 实际"图只会是一条空线，反而让人以为它弃权了。
export const MARKET = {
  id: 'mkt', name: '市场线', cat: 'mkt', color: '#b45309',
  how: '用币安永续的期现溢价（标记价÷指数−1）与散户多空比，按最近 48 小时的分位判方向：溢价高=看涨，多空比高=看跌，两者矛盾时就弃权。',
  read: '对照尺，不是自家预测。连"市场自己的看法"都跑不赢的方法，别急着下注。注意它不是期权隐含概率——Deribit/Polymarket 在本机不可达，这是代理线。',
};
export const M = Object.fromEntries([...METHODS, ...BASELINES, MARKET].map((m) => [m.id, m]));
export const CAT_LABEL = { base: '基线', stat: '统计', div: '术数', mkt: '市场' };
// 线型按类别固定：即使色弱/黑白打印，也能靠"虚线=基线、实线=统计、点线=术数"分辨
export const DASH = { base: '5 3', stat: '', div: '2 3', mkt: '6 2' };
export const dashOf = (id) => DASH[(M[id] || {}).cat] || '';
export const ALL_IDS = METHODS.map((m) => m.id);

export const state = {
  horizon: '1d',
  window: 90,
  scope: 'live',                             // live=只看赛前预测（默认）；rerun=含补算；all=含模拟
  ver: 'all',                                // all=不分代码版本；other=只看某一版（防止拿旧口径给新代码记成绩）
  selected: ['ens', 'liuyao', 'bazi', 'ziwei', 'cezi'], // 主图/累计图默认对比这 5 条
  rankTop: ['ens', 'logit', 'mom', 'meanrev', 'mom5'],  // 排行前 5（"只看前 5"按钮用）
  data: null,                                 // 当前周期的 series 缓存：{id -> [{ts,pred,actual,hit,cumHitRate}]}
  // 时间轴：默认北京时间（固定 UTC+8，不看电脑时区），可切成 UTC。旧的 'local' 一律当北京
  tz: (() => { try { return localStorage.getItem('fcTz') === 'utc' ? 'utc' : 'bj'; } catch { return 'bj'; } })(),
  cost: 0.1,                                  // 往返成本口径（%）：0.1 乐观 / 0.2 真实 taker / 0.3 含滑点
  stats: null,                                // 最近一次排行接口的原始返回（纸面账本要用里面的回撤/连亏）
  verdict: null,                              // 当前展示的结论（复制/导出 PNG 用）
  health: null,                               // 最近一次 /api/fc/health 返回（状态条用）
};

// ---------- 小工具 ----------
export const fmt = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toFixed(d));
export const signed = (v, d = 2) => {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(d)}%`;
};
export const cls = (v) => (v > 0.1 ? 'up' : v < -0.1 ? 'down' : 'flat');
export const arrow = (v) => (v > 0.1 ? '↑' : v < -0.1 ? '↓' : '→');
export const pad2 = (n) => String(n).padStart(2, '0');
export const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);                 // 日线：UTC 日（K 线本身按 UTC 切）
export const BJ_OFF = 8 * 3600e3;   // 北京时间固定 UTC+8：换台电脑、系统时区变了也不跟着乱
const hm00 = (ts) => `${new Date(ts).toISOString().slice(5, 13).replace('T', ' ')}:00`;  // MM-DD HH:00（UTC）
export const hourOf = (ts) => hm00(state.tz === 'utc' ? ts : ts + BJ_OFF);               // 24 小时制，UTC 与北京都是整点
export const bjFull = (ts) => new Date(ts + BJ_OFF).toISOString().slice(0, 16).replace('T', ' ');
export const stampOf = (ts) => (state.horizon === '1h' ? hourOf(ts) : dayOf(ts));
// 坐标轴/浮层里标注“这是哪个时区的时间”
// 日线这一档：K 线永远按 UTC 日切（数据就是这么存的，不能平移），
// 所以切换时区不改日期，只改“这一期在本地是几点开盘/收线”——UTC 是 00:00 收，北京是 08:00 收。
export const tzTag = () => (state.horizon === '1h'
  ? (state.tz === 'utc' ? 'UTC' : '北京时间')
  : (state.tz === 'utc' ? 'UTC 日 · 00:00 收' : '北京时段 · 次日 08:00 收'));
// 日线的“这一期占哪段时间”，跟着时区切换走（明细/脉动表的时段列用）
export const daySpan = (ts) => (state.tz === 'utc'
  ? `${dayOf(ts)}<span class="mutedsm"> 00:00–24:00 UTC</span>`
  : `${bjFull(ts).slice(5, 16)}<span class="mutedsm"> → ${bjFull(ts + 86400e3).slice(5, 16)}（北京）</span>`);
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export async function api(path, body) {
  const opt = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {};
  const res = await fetch(path, opt);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}
export const msg = (t) => { $('fcMsg').textContent = t; };

// ---------- L4 导出 CSV ----------
// Excel 打开中文要 BOM；字段里出现逗号/引号/换行就整体加引号转义。
export function downloadCsv(filename, header, rows, notes) {
  const cell = (v) => {
    const t = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const head = (notes || []).map((n) => [`# ${n}`]);
  const text = '\ufeff' + [...head, header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
// 时间双标（UTC / 北京）在 time.js，这里转出去，调用方照旧从 core.js 拿
export { utcText, bjText, bjTimeText } from './time.js';


// ---------- 表格骨架 ----------
// 列数 > 6 的表在窄屏默认只显示前 6 列，按钮展开全部（CSS 负责过滤列，桌面端始终全列）
export function table(rows, head) {
  const more = head.length > 6;
  return `<div class="tbl-wrap${more ? ' has-more' : ''}">`
    + (more ? `<button class="tbl-toggle" type="button" data-cols="${head.length}" aria-expanded="false">展开全部 ${head.length} 列</button>` : '')
    + `<div class="tw"><table class="fc"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>`
    + rows.map((r) => {
      if (typeof r === 'string') return `<tr class="grp"><td colspan="${head.length}">${r}</td></tr>`;
      if (r && typeof r === 'object' && r.raw) return r.raw;      // 原样插入的整行（可展开的"凭什么"明细行）
      return `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`;
    }).join('')
    + '</tbody></table></div></div>';
}

// ---------- L2 "凭什么"：把 features 翻成人话 ----------
// 三行：看什么（它盯哪个信号）→ 现在什么值（这个信号当前读数）→ 所以押什么（结论+幅度+代价）
// 只做展示翻译，不参与任何预测计算；字段缺失就少说一句，不编。
export function whyOf(row, isH = true) {
  let f = {};
  try { f = typeof row.features === 'string' ? JSON.parse(row.features || '{}') : (row.features || {}); } catch {}
  const dir = row.dir_pred;
  const dirWord = dir === 'up' ? '看涨 ↑' : dir === 'down' ? '看跌 ↓' : dir === 'abstain' ? '弃权（这条这期不说话）' : '看平 →';
  const amp = row.pct_pred === null || row.pct_pred === undefined
    ? '不给幅度（术数只表态、不报点位）'
    : `给幅度 ${signed(row.pct_pred)}%`
      + (row.lo === null || row.lo === undefined ? '' : `，80% 区间 ${signed(row.lo)} ~ ${signed(row.hi)}%`);
  const spanWord = isH ? '这一小时' : '这一天';

  // 行情侧信号（几乎每条方法都读这几个）
  const sig = [];
  if (Number.isFinite(f.r1)) sig.push(`上一${isH ? '小时' : '天'}涨跌 <b>${signed(f.r1)}%</b>`);
  if (Number.isFinite(f.r5)) sig.push(`5 根累计 <b>${signed(f.r5)}%</b>`);
  if (Number.isFinite(f.z)) sig.push(`离 20 均线 <b>${f.z}×ATR</b>`);
  if (Number.isFinite(f.ewmaVol)) sig.push(`近期波动 <b>${fmt(f.ewmaVol, 2)}%</b>`);
  if (f.cold) sig.push('<span class="warn">冷启动（可用样本少）</span>');
  const sigLine = sig.join(' · ') || '没有行情特征快照';

  let look, now, so;
  switch (row.model) {
    case 'naive0':
      look = '什么都不看：这是"永远押 0%"的基线';
      now = '不读任何信号';
      so = '看平 0.00%——任何方法跑不赢它，就说明这套预测没有信息量';
      break;
    case 'coin':
      look = '不看行情：按目标时段做哈希掷硬币（零信息对照线）';
      now = '随机，每次同额度复现';
      so = `随机押出 ${dirWord}——赢它只是过了及格线，不是本事`;
      break;
    case 'mom':
      look = '只盯上一根的涨跌方向，赌它延续';
      now = sigLine;
      so = `所以 ${dirWord}，${amp}`;
      break;
    case 'mom5':
      look = '看最近 5 根的平均涨跌，赌趋势有惯性';
      now = sigLine;
      so = `所以 ${dirWord}，${amp}`;
      break;
    case 'meanrev':
      look = '看价格离 20 日均线多远：越远越赌它往回拉';
      now = sigLine;
      so = `所以 ${dirWord}，${amp}`;
      break;
    case 'logit':
      look = '用动量、均线偏离、RSI、成交量等 10 个特征训练的分类器，输出"上涨概率"';
      now = `${sigLine}${Number.isFinite(row.p_up) ? ` · 合成信心分 <b>${fmt(row.p_up, 3)}</b>` : ''}`;
      so = `${spanWord} ${dirWord}，${amp}`;
      break;
    case 'ens':
      look = '把逻辑回归 / 5日动量 / 均值回归按"最近谁更准"加权合成（统计派代表）';
      now = `${sigLine}${Number.isFinite(row.p_up) ? ` · 合成信心分 <b>${fmt(row.p_up, 3)}</b>` : ''}`;
      so = `${spanWord} ${dirWord}，${amp}`;
      break;
    case 'baseZhi':
      look = '只看"历史上同一个钟点爱不爱涨"，不学别的';
      now = f.bucket === undefined ? '该钟点历史样本不足' : `${isH ? `每天 ${f.bucket} 点这一小时` : `星期 ${f.bucket}`}·历史样本 <b>${f.n}</b> 条${f.cold ? '（<span class="warn">样本少，按规矩弃权</span>）' : ''}`;
      so = `${dirWord}${row.pct_pred === null || row.pct_pred === undefined ? '' : `，参考幅度 ${signed(row.pct_pred)}%`}`;
      break;
    case 'liuyao': case 'bazi': case 'ziwei': case 'cezi': {
      const kind = { liuyao: '六爻起卦', bazi: '八字四柱', ziwei: '紫微财帛宫', cezi: '测字笔画' }[row.model];
      look = `天时（${kind}）+ 地利（价格与动量）+ 人和（期现溢价、多空比、资金费率）三者加权`;
      now = f.detail ? esc(String(f.detail)) : sigLine;
      so = `${Number.isFinite(f.score) ? `三才合参 <b>${f.score}</b>（${f.score > 0.15 ? '偏多' : f.score < -0.15 ? '偏空' : '中性'}）→ ` : ''}${dirWord}${row.pct_pred === null || row.pct_pred === undefined ? '，按规矩不给幅度' : ''}`;
      break;
    }
    case 'mkt':
      look = '不看 K 线：读市场自己的看法——期现溢价、散户多空比、资金费率，按最近 48 小时分位判方向';
      now = [
        Number.isFinite(f.basisPct) ? `期现溢价 <b>${signed(f.basisPct)}%</b>（分位 z=${f.zBasis}）` : null,
        Number.isFinite(f.lsr) ? `多空比 <b>${f.lsr}</b>（z=${f.zLsr}）` : null,
        Number.isFinite(f.fundingPct) ? `资金费率 <b>${f.fundingPct}%</b>` : null,
      ].filter(Boolean).join(' · ') || sigLine;
      so = `合成分 <b>${f.score ?? '—'}</b> → ${dirWord}；它是"市场怎么看"的对照尺，不是自家预测`;
      break;
    default:
      look = (M[row.model] || {}).how || '（这条方法没有说明）';
      now = sigLine;
      so = `${dirWord}，${amp}`;
  }
  return { look, now, so };
}

// 可展开行：点带 data-why="K" 的行，展开/收起紧跟其后的 tr.why[data-why-for="K"]
document.addEventListener('click', (e) => {
  const tr = e.target.closest && e.target.closest('tr[data-why]');
  if (!tr || (e.target.closest('button') && !e.target.closest('.why-caret'))) return;
  const key = tr.getAttribute('data-why');
  const next = tr.nextElementSibling;
  if (!next || next.getAttribute('data-why-for') !== key) return;
  const open = next.style.display !== 'none';
  next.style.display = open ? 'none' : '';
  tr.classList.toggle('open', !open);
});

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
export const TIPS = {
  dir: '方向＝它这一注押涨、押跌还是弃权。<b>弃权</b>表示这期它不表态（不进命中率分母）。',
  predPct: '预测幅度＝它预计这根 K 线涨跌多少（%）。正负是方向，大小要和 ATR 一起看：太小就是“没什么可说”。',
  pUp: '信心分＝模型对“这一期会涨”的把握程度，<b>50% = 没观点</b>，离 50% 越远＝越有把握。<b>它不是概率</b>：规则模型的分数是「0.5 + 信号/波动」拍出来的系数再截到 35%~65%，所以会大量堆在 35 / 65 这两个边界上。2026-12-30 实测：logit 报 0.62 的时段实际只涨 44%（18 条），报 0.48 的反而涨 69%（26 条）——所以请把它当「排序用的强弱分」，别当「会涨的概率」读。真实校准情况见排行表下方的「信心分 vs 实际涨」对照。',
  range80: '80% 区间＝它认为真实涨跌有八成概率落在这个范围内。真实值经常跑出去，就说明区间给窄了（看“区间覆盖%”）。',
  dirN: '可判＝真正参与计分的次数，也就是命中率的分母。<b>n&lt;30 基本不用看</b>；要在 95% 置信下分辨 55% 与 50%，小时线约需 380 个时段，日线约需 120 天。',
  abstain: '弃权率＝这期它没表态的比例。弃权越高，命中率只代表“它愿意说话的那几次”，和别人不可比。',
  hitRate: '方向命中率＝给了方向的时段里猜对的比例，对÷（对＋错）。弃权和平盘不进分母。方括号是按样本量算的 95% 置信区间，<b>跨过 50% ＝ 还在瞎猜范围</b>。',
  netPerBet: '扣成本/笔＝每笔下注按目标 K 线开盘进、收盘出计算毛收益，再扣 0.1% 往返手续费与 0.05% 往返滑点后的平均收益。<b>正数才赚钱</b>；命中率高但这里是负数很常见。',
  netSum: '累计%＝这段时间按 1 单位本金一路累加的收益（% 本金）。0 以上才赚；样本少时曲线形状别当真。',
  mae: 'MAE%＝预测幅度与真实涨跌的平均绝对误差（百分点），衡量“幅度猜得准不准”，与方向对错无关。',
  brier: 'Brier＝概率预测的均方误差，越低越好。<b>0.25 相当于永远说 50%</b>，低于它才算概率有信息量。',
  pair: '配对检验：只比两条方法<b>都表过态</b>的时段，数"一方对、另一方错"的次数。两边差不多＝分不出高低；p &lt; 0.05 才算真的更强。它比各算各的命中率灵敏，因为同一时段的行情噪声被抵消了。',
  qValue: 'q 值＝多重比较校正后的显著性（BH-FDR）。同时考 12 条方法，哪怕全是瞎猜，也总有一条"碰巧"过 5% 线；q 值就是把这个运气扣掉。<b>q &lt; 0.05 才算真的站得住</b>；q 越大越像运气。样本不足 30 条的方法不算，显示「—」。',
  vsUpPt: '相对「全押涨」＝这条方法的命中率 − 在同一批时段上<b>闭眼全押涨</b>的命中率，单位百分点；右边是配对检验的 q 值（<b>McNemar + BH 校正</b>）。<br>为什么这列比「vs 50%」重要：牛市里零点不是 50%。2026-12-30 实测小时线 18.8 天：全押涨命中 55.4%，而 10 个模型命中 32.6%~51.6%，<b>没有一个赢过它</b>，bazi 甚至显著更差（q=0.022）。所以"命中 51.6%、比 50% 高"并不等于有本事。<br>判读：<b>正数 + 「赢基线」徽章</b>才算真本事；负数说明挑时段还不如闭眼押涨。',
  brierFull: 'Brier（全量口径）＝所有非平盘时段都算，弃权按 50% 记。旧口径只在"真表态"的行上算，各方法分母不同，0.26 与 0.27 不可比（实测换个口径 Top3 就翻）。括号里的百分比是<b>表态覆盖率</b>：只说 26% 的时段，和每期都说，不该放在一张表里比。',
  edge: '超同批基线（pt）＝这条方法的命中率 − 在<b>它自己表过态的那些时段</b>里"永远押涨/永远押跌"能中的比例（取高的那边）。<br>为什么必须同批比：均值回归只在 48 个时段表态，全押上涨是在 54 个时段上算的，分母不同不能直接比。这个数是<b>负的</b>就说明"它挑时段挑得比瞎押还不如"。',
  bias: '幅度偏差＝平均(预测涨跌 − 实际涨跌)。<b>正数</b>＝长期高估幅度，负数＝长期低估。MAE 只说"差多少"，这一列说"往哪边偏"。',
  logLoss: 'LogLoss（对数损失）＝比 Brier 更狠的概率评分，<b>0.693 相当于永远说 50%</b>，越低越好。它对“嘴硬又错”罚得特别重：说 65% 结果跌，罚得比说 52% 重得多。',
  coverage: '区间覆盖%＝真实涨跌落进“80% 预测区间”的比例。理想约 80%；偏低＝区间太窄（过度自信），偏高＝区间太宽（没信息）。<br>区间宽度从 2026-12-24 起改为按"该模型自己历史偏差的 80 分位"来定，之前是固定 0.75×ATR——所以覆盖偏低的旧记录是旧口径，新旧混算会显得偏低。',
  sampleTag: '样本＝可判次数所处的档位：偏少（&lt;30）时命中率会上下乱跳，别急着下结论。',
  gate: '门槛＝|上涨概率−50%|，单位百分点。10pt＝只押概率≥60% 或≤40% 的时段。抬高门槛只是“少下注”，<b>不等于更准</b>。',
  wfHit: '滚动回测命中率＝历史 K 线重放规则的命中率（步数＝重放出的下注次数）。它证明不了今天好用，且<b>不能和 live 成绩混看</b>。',
  flat: '平盘＝|实际涨跌| 小于阈值，视为没有方向。判“平”不等于判对，只是不计分。',
  baseSingle: '同批最优单边＝在这些行<b>自己表过态</b>的时段里，永远押涨 与 永远押跌 里较高的那个命中率。它是这一批行情给"不做判断"的分数，也是真正的及格线。<br>小时线 64% 的时候，命中 60% 其实是输的——不是模型差，是这段时间本来就在涨。',
  needWin: '打平成本所需命中率＝(平均|涨跌| + 往返成本) ÷ (2 × 平均|涨跌|)。这是<b>周期属性</b>，和模型好坏无关。<br>平均|涨跌|只统计它自己真的表态的时段（|涨跌| ≥ 0.1% 的那些），所以比全样本均值高。实测小时线约 0.6% → 需 61% 左右，日线约 1.6% → 需 55% 左右。小时线的方向可预测天花板约 56%，所以这一档只适合看。',
};

// tp(key,label)：给表头/字段挂一个问号 + 提示
export function tp(key, label) {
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

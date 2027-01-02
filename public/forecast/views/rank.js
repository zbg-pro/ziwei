// 视图：成绩排行（C5 首个拆分视图，其余视图暂留入口）。
import { $, api, state, fmt, esc, M, table, tp, downloadCsv, utcText } from '../core.js';

// 成绩排行
export async function renderRank() {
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
      `<span style="color:${meta.color}">●</span> ${meta.name} ${m.baseline ? '<span class="badge">基线</span>' : ''}${m.promoted ? ' <span class="badge">术数晋级</span>' : ''}`,
      `${String(m.dirN)}${m.judgeablePct !== null && m.judgeablePct !== undefined ? ` <span class="mutedsm" title="它只对 ${m.judgeablePct}% 的时段表过态">${fmt(m.judgeablePct, 0)}%</span>` : ''}`,
      m.abstainRate === null ? '—' : `${fmt(m.abstainRate, 0)}%`,
      (hr === null || (state.horizon === '1d' && m.dirN < 30))
        ? `<span class="badge warn">样本不足</span> <span class="mutedsm">${m.dirN}/120 天</span>`
        : `<span class="${hr >= 50 ? 'up' : 'down'}">${fmt(hr, 1)}%</span>${ci} <span class="rank-bar"><i style="width:${barW}%;background:${hr >= 50 ? '#2f7d32' : '#c8463f'}"></i></span>${crosses ? ' <span class="mutedsm" title="95% 置信区间跨过 50%，也就是还分不清是不是瞎猜">±</span>' : ''}${m.hitRateStrict !== null && m.hitRateStrict !== undefined ? ` <span class="mutedsm">严 ${m.hitRateStrict}%</span>` : ''}${(m.dirN >= 10 && hr !== null && hr <= 40 && m.invHitRate !== null) ? ` <span class="mutedsm" title="把它的方向反过来用，能中 ${m.invHitRate}%。样本只有 ${m.dirN} 次，先当'可能写反了'的线索，别当策略">↺ 反指 ${m.invHitRate}%</span>` : ''}`,
      // ⑤ 相对「全押涨」（配对 + BH 校正）：回答"到底有没有本事"的那一列
      m.vsUpPt === null || m.vsUpPt === undefined ? '<span class="mutedsm">—</span>'
        : `<span class="${m.vsUpPt > 0 ? 'up' : 'down'}">${m.vsUpPt > 0 ? '+' : ''}${fmt(m.vsUpPt, 1)}pt</span>`
          + (m.beatsUp ? ' <span class="badge">赢基线</span>' : m.losesToUp ? ' <span class="badge bad">输基线</span>'
            : (m.qVsUp === null || m.qVsUp === undefined ? '' : ` <span class="mutedsm">q ${fmt(m.qVsUp, 2)}</span>`))
          + (m.baseUp === null || m.baseUp === undefined ? ''
            : `<br><span class="mutedsm" title="它表态的那些时段里：闭眼押涨能中 ${fmt(m.baseUp, 1)}%、押跌能中 ${fmt(m.baseDown ?? 0, 1)}%">押涨 ${fmt(m.baseUp, 1)}%</span>`),
      // 交易视角：每笔期望收益 + 累计。命中率高但每笔期望为负 → 这套规则赚不到钱
      (m.netPerBet === null || m.netPerBet === undefined ? '—'
        : `<span class="${m.netPerBet > 0 ? 'up' : 'down'}">${m.netPerBet > 0 ? '+' : ''}${fmt(m.netPerBet, 2)}%</span>`)
        + (m.needWinPct === null || m.needWinPct === undefined ? ''
          : `<br><span class="mutedsm" title="打平成本需命中：这个周期表态时段平均动 ${fmt(m.absMeanPct, 2)}%，扣 0.15% 往返成本要 ${fmt(m.needWinPct, 1)}% 才不亏">需 ${fmt(m.needWinPct, 0)}%</span>`),
      m.netSum === null || m.netSum === undefined ? '—' : `<span class="${m.netSum > 0 ? 'up' : 'down'}">${m.netSum > 0 ? '+' : ''}${fmt(m.netSum, 1)}%</span>`,
      fmt(m.mae),
      m.bias === null || m.bias === undefined ? '—'
        : `<span class="${m.bias > 0 ? 'down' : m.bias < 0 ? 'up' : ''}">${m.bias > 0 ? '+' : ''}${fmt(m.bias, 2)}</span>`,
      // ① 全量口径（弃权按 50%）+ 表态覆盖率：不同分母的 Brier 不该直接比
      (m.brierFull === null || m.brierFull === undefined ? '<span class="mutedsm">—</span>'
        : `${fmt(m.brierFull, 4)}${m.probCoveragePct === null || m.probCoveragePct === undefined ? ''
          : `<br><span class="mutedsm">覆盖 ${fmt(m.probCoveragePct, 0)}%</span>`}`),
      m.logLoss === null || m.logLoss === undefined ? '—' : fmt(m.logLoss, 4),
      m.coverage === null ? '—' : `${fmt(m.coverage, 0)}%`,
      // 多重比较校正后的显著性：q<0.05 才算"过了 12 条一起考"这条线
      m.qValue === null || m.qValue === undefined ? '<span class="mutedsm">—</span>'
        : m.significant ? `<b class="up">${fmt(m.qValue, 3)}</b> <span class="badge">显著</span>`
          : `<span class="muted">${fmt(m.qValue, 3)}</span>`,
      flag[m.sample] || '',
    ];
  };
  // 分组显示：核心组才评强弱；术数默认实验组，达到预注册门槛（样本/跨度 + 95%CI 下界>50% + q<0.05）自动晋级核心组
  const GROUPS = [
    ['core', '核心策略 —— 评强弱只看核心组（趋势 / 反转 / 概率模型；达到晋级门槛的术数会加入并标注「术数晋级」）'],
    ['watch', '观察席 —— 同族重复的算法（跟核心用同一批价重算），只记录、不参评'],
    ['divine', '术数实验组 —— 未达晋级门槛时另一个体系单独看，不抢结论（达标自动晋级核心组）'],
    ['baseline', '零信息对照 —— 任何方法赢不过它们，就说明没本事'],
  ];
  const rows = [];
  for (const [tier, title] of GROUPS) {
    const g = list.filter((m) => (m.tier || 'watch') === tier);
    if (!g.length) continue;
    rows.push(`${title}`);
    g.forEach((m, i) => rows.push(rowOf(m, i)));
  }
  $('rankTable').innerHTML = table(rows, ['#', '方法', tp('dirN', '可判'), tp('abstain', '弃权'), tp('hitRate', '方向命中 [95%CI]'), tp('vsUpPt', 'vs全押涨'), tp('netPerBet', '扣成本/笔·需命中'), tp('netSum', '累计%'), tp('mae', 'MAE%'), tp('bias', '偏差'), tp('brierFull', 'Brier全量·覆盖'), tp('logLoss', 'LogLoss'), tp('coverage', '区间覆盖'), tp('qValue', 'q(vs50%)'), tp('sampleTag', '样本')]);

  const maxN = list.filter((m) => !m.baseline).reduce((a, m) => Math.max(a, m.dirN), 0);
  const need = state.horizon === '1d' ? 120 : 380;
  const auto = state.horizon === '1d'
    ? '日线一天只出一个样本，所以门槛单独放宽到 120 天（约 4 个月）；能不能下结论仍看 95%CI 下界是否高于 50% 和 q 值，门槛低不等于放松标准。'
    : '小时线的相邻时段并不独立（一波行情能连着好几小时），所以普通置信区间偏乐观。表里方括号第一个区间是普通算法，箭头后面是"把连涨连跌一起搬进抽样"的校正区间（块自助法），箭头后的区间一般更宽（个别方法样本少时会略窄，那是抽样波动）；结论用箭头后的下界把关，并要求跨过 30 天。';
  // 成本门槛：只由这个周期的波动和手续费决定，跟模型无关。1h 的结论是"不值得交易"，必须说出来。
  const gateRow = list.filter((m) => !m.baseline && m.needWinPct !== null && m.absMeanPct !== null)
    .sort((a, b) => b.dirN - a.dirN)[0];
  const gateTxt = gateRow
    ? ` 成本门槛：这个周期表态时段平均动 ${fmt(gateRow.absMeanPct, 2)}%（只数真的下注的那些${state.horizon === '1h' ? '小时' : '天'}），扣 0.15% 往返成本后要 ${fmt(gateRow.needWinPct, 1)}% 的命中率才打平——${gateRow.needWinPct >= 60 ? '这已经高于方向可预测的天花板（约 56%），所以这一档只适合看，不适合据此下单。' : '方向做得准才有意义。'}`
    : '';
  // ④ 分数能不能当概率读：这里只放一句结论，图表在第 ② 节已有的「概率校准」卡里（不重复造表）
  const cal = st.calib || [];
  const spread = cal.length >= 2 ? cal[cal.length - 1].upRatePct - cal[0].upRatePct : null;
  const calLine = (cal.length >= 2 && spread !== null && spread < -2)
    ? ` 信心分怎么读：全模型合并看，分最低那档（${cal[0].range}）实际涨 ${fmt(cal[0].upRatePct, 1)}%，分最高那档（${cal[cal.length - 1].range}）只涨 ${fmt(cal[cal.length - 1].upRatePct, 1)}%——差了 ${fmt(Math.abs(spread), 1)}pt、方向还反着，说明这套分数读的是"已经涨了多少"（热度），不能当"会涨的概率"用；单条方法的校准图见下方「概率校准」那张卡。`
    : (cal.length >= 2 ? ` 信心分怎么读：全模型合并，分最低那档实际涨 ${fmt(cal[0].upRatePct, 1)}%、最高那档 ${fmt(cal[cal.length - 1].upRatePct, 1)}%，基本同向，可以按概率粗读。` : '');
  // 行情方向提示：vs全押涨 的符号会随趋势整体翻——涨市里"看跌"的方法必然为负，
  // 跌市里才说明真不行。不写清这一点，读者会把"行情换向"读成"模型突然变强/变弱"。
  const bu = list.find((m) => m.model === 'alwaysUp');
  const trendTip = bu && bu.hitRate !== null
    ? (bu.hitRate >= 52
      ? ` 这段窗口是涨市（全押涨能中 ${fmt(bu.hitRate, 1)}%）："vs全押涨"为负多数是它在押跌，不等于模型废了。`
      : bu.hitRate <= 48
        ? ` 这段窗口是跌市（全押涨只能中 ${fmt(bu.hitRate, 1)}%）：此时"vs全押涨"为负才是真的不行。`
        : ` 这段窗口几乎没有趋势（全押涨 ${fmt(bu.hitRate, 1)}%）：两个方向差不多，看差值即可。`)
    : '';
  $('rankSample').textContent = (maxN >= need
    ? `样本量：可判最多的方法已有 ${maxN} 个时段，达到 95% 置信下分辨 55% vs 50% 所需的约 ${need} 个，可以开始当真看。`
    : `样本量：可判最多的方法只有 ${maxN} 个时段；要在 95% 置信下分辨 55% vs 50% 约需 ${need} 个（按 n≈(1.96×0.5/0.05)² 估），还差 ${need - maxN} 个——这期间命中率上下跳是正常的，别急着下结论。`) + auto + gateTxt + calLine + trendTip;
}

// L4：排行一键导出 CSV（当前窗口/口径/版本，与页面同一份数字）
export function exportRankCsv() {
  const st = state.stats;
  if (!st || !st.models || !st.models.length) { alert('排行榜还没加载好，稍等一下再导'); return; }
  const scopeText = state.scope === 'live' ? '仅赛前预测' : state.scope === 'rerun' ? '含事后补算' : '含模拟行';
  const header = ['方法', '类别', '是否基线', '可判样本', '可判占比%', '弃权率%', '方向命中率%', '同批押涨%', 'vs全押涨pt', 'vs全押涨p', 'vs全押涨q',
    'Brier全量', 'Brier表态', '表态覆盖率%', '打平成本需命中%',
    '平均|涨跌|%', '95%CI下界%', '95%CI上界%',
    '块自助下界%', '块自助上界%', '扣成本每笔%', '累计净值%', 'q值(vs50%)', '备注'];
  const rows = st.models.map((m) => {
    const meta = M[m.model] || {};
    return [
      meta.name || m.model, meta.cat || '', m.baseline ? '基线' : '',
      m.dirN, m.judgeablePct, m.abstainRate, m.hitRate,
      m.baseUp ?? null,
      m.vsUpPt ?? null, m.vsUpP ?? null, m.qVsUp ?? null,
      m.brierFull ?? null, m.brier ?? null, m.probCoveragePct ?? null, m.needWinPct,
      m.absMeanPct, m.ciLow, m.ciHigh, m.ciLowBoot, m.ciHighBoot,
      m.netPerBet, m.netSum, m.qValue,
      [m.promoted ? '术数晋级' : '', m.dirN < 30 ? '样本不足' : ''].filter(Boolean).join(' '),
    ];
  });
  const notes = [
    `口径：窗口 ${state.window >= 100000 ? '全部' : '最近 ' + state.window + ' 天'} · ${scopeText} · 版本 ${state.ver} · ${st.targets || 0} 个时段`,
    `生成：${utcText(Date.now())} UTC（北京 +8 小时）`,
    'vs全押涨 = 本方法命中率 − 在同一批时段上闭眼全押涨的命中率（pt）；p 是配对 McNemar，q 是 13 条方法一起做 BH 校正后的值，q<0.05 才算真的赢过基线',
    '注意：1h 实测全押涨命中 55.4%，而 10 个模型都在 32.6%~51.6%——"比 50% 高"不等于有本事，看 vs全押涨 那一列',
    'Brier全量 = 所有非平盘时段都算、弃权按 50% 记；Brier表态 = 只在它真给方向的时段算（旧口径，分母不同不可横向比）',
    '打平成本需命中% = (平均|涨跌| + 0.15% 往返成本) ÷ (2×平均|涨跌|)；这是周期属性，不是模型能力。小时线约需 73%，日线约需 54%',
    '可判样本 = 它真正给出方向的次数（这才是命中率的分母）；弃权率高的方法，命中率只代表它愿意说话的那几次',
  ];
  downloadCsv(`bitv-forecast-rank-${state.horizon}-${utcText(Date.now()).slice(0, 10).replace(/[-: ]/g, '')}.csv`, header, rows, notes);
}
$('rankCsv')?.addEventListener('click', exportRankCsv);

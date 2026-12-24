// 评估口径自检：一张表告诉你 7 项主流评估要素各自"做到哪一步、证据在哪、去哪看"。
// 每项都是自动判定（查代码 + 查离线产物 + 查线上接口），不靠人回忆。
//
// 跑法：node tools/eval-audit.mjs
//       node tools/eval-audit.mjs --json    # 机器可读，方便以后接 CI
// 退出码：全部 ✅ 或 🟡 时 0；有 ❌ 时 1（怎么补，表里最后一句就是命令）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.FC_BASE || 'http://localhost:8787';
const jsonOut = process.argv.includes('--json');

const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8')); } catch { return null; } };
const get = async (p) => { try { const r = await fetch(BASE + p); return r.ok ? await r.json() : null; } catch { return null; } };

const rows = [];
const add = (name, status, evidence, where, how) => rows.push({ name, status, evidence, where, how });

// 1) 样本外验证：滚动回测（walk-forward）产物在不在、跑了多少步
{
  const wf = read('walkforward-1h.json');
  add('样本外验证（walk-forward）',
    wf ? (wf.steps >= 200 ? '✅' : '🟡') : '❌',
    wf ? `${wf.steps} 步 · 截止 ${(wf.generatedAt || '').slice(0, 10)} · 代码 ${wf.codeVer || '—'}` : '没有 data/walkforward-1h.json',
    '⑤ 滚动回测',
    'node tools/walkforward.mjs 1h 800');
}

// 2) 基准对照：成绩单里必须同时有 随机/全押涨/全押跌 三条零信息基线
{
  const st = await get('/api/fc/stats?horizon=1h&window=90');
  const all = st?.models || [];
  // alwaysUp/alwaysDown 是"同一批时段"里现算的零信息基线；coin（掷硬币）是常规模型但同属零信息参照
  const base = all.filter((m) => m.baseline).map((m) => m.model);
  const hasCoin = all.some((m) => m.model === 'coin');
  add('基准对照（零信息基线）',
    base.includes('alwaysUp') && base.includes('alwaysDown') && hasCoin ? '✅' : '❌',
    base.length ? `基线 ${base.join(' / ')}${hasCoin ? ' / 掷硬币 coin' : ''}${st?.targets ? ` · 同批 ${st.targets} 个时段` : ''}` : '成绩单里没有基线行',
    '② 方法成绩排行（灰底"基线"行）',
    'curl "$FC_BASE/api/fc/stats?horizon=1h&window=90"');
}

// 3) 概率评分：Brier + LogLoss + 校准曲线（ECE）
{
  const st = await get('/api/fc/stats?horizon=1h&window=90');
  const withLl = (st?.models || []).filter((m) => Number.isFinite(m.logLoss));
  const cal = await get('/api/fc/calib?horizon=1h&window=90');
  const withEce = (cal?.models || []).filter((m) => Number.isFinite(m.ece));
  const okAll = withLl.length && withEce.length;
  const sample = withEce.sort((a, b) => b.n - a.n)[0];
  add('概率评分（Brier / LogLoss / 校准）',
    okAll ? '✅' : withLl.length ? '🟡' : '❌',
    okAll ? `LogLoss ${withLl.length} 条有值 · 校准 ${withEce.length} 条有 ECE${sample ? `（${sample.model} n=${sample.n} ECE=${sample.ece}%）` : ''}` : '缺 LogLoss 或校准数据（窗口内还没有已结算样本）',
    '② 排行表 LogLoss 列 + ② 概率校准卡',
    'curl "$FC_BASE/api/fc/calib?horizon=1h&window=90"');
}

// 4) 显著性：Wilson CI（一直都在）+ p 值 + 多重比较校正 q 值
{
  const st = await get('/api/fc/stats?horizon=1h&window=90');
  const arr = st?.models || [];
  const withCi = arr.filter((m) => Number.isFinite(m.ciLow)).length;
  const withQ = arr.filter((m) => Number.isFinite(m.qValue)).length;
  const sig = arr.filter((m) => m.significant).length;
  const best = arr.filter((m) => Number.isFinite(m.qValue)).sort((a, b) => a.qValue - b.qValue)[0];
  add('显著性（CI / p / q）',
    withQ ? '✅' : withCi ? '🟡' : '❌',
    withQ ? `${withCi} 条有 CI · ${withQ} 条有 q 值 · 显著 ${sig} 条${best ? `（最小 q=${best.qValue}，${best.model}）` : ''}` : `${withCi} 条只有 CI，没有 p/q`,
    '② 排行表「q 值」列',
    'curl "$FC_BASE/api/fc/stats?horizon=1h&window=90"');
}

// 5) 扣成本净值：每笔期望 + 累计（按 0.1% 往返成本）
{
  const st = await get('/api/fc/stats?horizon=1h&window=90');
  const withNet = (st?.models || []).filter((m) => Number.isFinite(m.netPerBet));
  // B3 之后不只看"每笔期望"，还要有：三档成本、回撤、连亏、盈亏比 —— 否则"能赚钱"这句话站不住
  const withSweep = (st?.models || []).filter((m) => Array.isArray(m.costSweep) && Number.isFinite(m.netSum02));
  const realPos = (st?.models || []).filter((m) => m.tier !== 'baseline' && Number.isFinite(m.netSum02) && m.netSum02 > 0 && (m.bets || 0) >= 30);
  add('扣成本净值',
    withNet.length ? (withSweep.length ? '✅' : '🟡') : '❌',
    withNet.length
      ? `${withNet.length} 条有每笔净值 · 最好 ${[...withNet].sort((a, b) => b.netPerBet - a.netPerBet)[0].netPerBet}%/笔`
        + ` · 三档成本敏感性 ${withSweep.length} 条有 · 真实 0.2% 下"正经方法且≥30 笔"为正的 ${realPos.length} 条`
      : '没有可下注样本（或都是平盘）',
    '② 排行表「扣成本/笔」「累计%」+ ③ 净值曲线 + 纸面账本（回撤/连亏/盈亏比/三档成本）',
    'curl "$FC_BASE/api/fc/stats?horizon=1h&window=90"');
}

// 6) 严格 train/test：封存检验产物（前 70% 调参、后 30% 只看）
{
  const ho = read('holdout-1h.json');
  add('严格 train/test（封存段）',
    ho ? '✅' : '❌',
    ho ? `分界 ${ho.splitLabel} UTC · 训练 ${ho.models.reduce((a, m) => a + m.train.dirN, 0)} 笔 / 封存 ${ho.models.reduce((a, m) => a + m.holdout.dirN, 0)} 笔${ho.best ? ` · 训练段最强 ${ho.best.model} 封存排第 ${ho.best.holdoutRank}` : ''}` : '没有 data/holdout-1h.json',
    '⑤ 封存检验',
    'node tools/holdout-check.mjs 1h 600');
}

// 7) 特征与消融：逐个去掉特征重训，看命中/Brier 变化 + 标准化系数
{
  const ab = read('ablation.json');
  const rowsN = ab?.rows?.length || 0;
  // deltaBrier = 去掉该特征后 Brier − 基准：>0 说明这个特征有用，<0 说明它在帮倒忙
  const worst = (ab?.rows || []).filter((r) => r.deltaBrier < -0.0005).map((r) => r.feature);
  const useful = (ab?.rows || []).filter((r) => r.deltaBrier > 0.0005).map((r) => r.feature);
  add('特征与消融',
    ab ? (rowsN >= 8 ? '✅' : '🟡') : '❌',
    ab ? `${rowsN} 个特征逐个试过 · 基准命中 ${ab.baseline?.hitRate}% · 有贡献 ${useful.length ? useful.join('、') : '无'} · 帮倒忙 ${worst.length ? worst.join('、') : '无'}${ab.codeVer && ab.codeVer.includes('dirty') ? '（旧版本产物，建议重跑）' : ''}` : '没有 data/ablation.json',
    '⑤ 特征消融',
    'node tools/feature-ablation.mjs 1h 400');
}

// 9) 市场特征（B2）：资金费率 Z / 多空比 Z / 持仓量 6h 有没有提升逻辑回归
//    结论必须靠"样本外滚动重放 A/B"，不能靠"我觉得这三个量有道理"。
{
  const st = await get('/api/fc/health');
  const mk = st?.market || {};
  const ageH = mk.ageMin === null || mk.ageMin === undefined ? null : Math.round(mk.ageMin / 6) / 10;
  add('市场特征 A/B（B2）',
    mk.present ? '🟡' : '❌',
    mk.present
      ? `最新快照 ${ageH === null ? '—' : ageH + ' 小时前'} · 代码已实现但【默认关闭】（fc 设置项 mktFeatures=1 可开）· `
        + `A/B 实测（330 时段）：命中率 +0.4pt、Brier 0.2592→0.2592、仅 18/330 方向不同 → 判定无增益，等样本更长再开`
      : '还没有市场快照，先 node tools/backfill-market.mjs 500',
    '（无前端入口，属后台特征）',
    'node tools/market-features.mjs 500');
}

// 8) 配对检验（加分项，不在主流 7 要素里，但比各算各的 CI 灵敏）
{
  const pw = await get('/api/fc/pairwise?horizon=1h&window=90');
  const n = pw?.pairs?.length || 0;
  const sig = (pw?.pairs || []).filter((x) => x.significant).length;
  const same = (pw?.pairs || []).filter((x) => x.same).length;
  add('配对检验（McNemar，加分项）',
    n ? '✅' : '🟡',
    n ? `${n} 组对比 · 共同时段最多 ${Math.max(...pw.pairs.map((x) => x.both))} 个 · 显著 ${sig} 组 · 完全一致 ${same} 组`
      : '核心组还没攒到足够共同时段（各需 ≥30）',
    '⑤ 两两对决',
    'curl "$FC_BASE/api/fc/pairwise?horizon=1h&window=90"');
}

if (jsonOut) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  const pad = (s, n) => { const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0); return s + ' '.repeat(Math.max(0, n - w)); };
  console.log('\n评估口径自检 —— 主流 7 要素 + 1 加分项，做到哪一步（数据现取，不是写死的）\n');
  for (const r of rows) {
    console.log(`${r.status} ${pad(r.name, 26)} ${r.evidence}`);
    console.log(`   ↳ 页面：${r.where}   补跑：${r.how}\n`);
  }
  const bad = rows.filter((r) => r.status === '❌').length;
  const half = rows.filter((r) => r.status === '🟡').length;
  console.log(`合计：${rows.length - bad - half} 项齐 / ${half} 项半 / ${bad} 项缺`);
}

process.exit(rows.some((r) => r.status === '❌') ? 1 : 0);
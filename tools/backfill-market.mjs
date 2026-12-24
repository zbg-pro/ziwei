// 回填市场结构历史（B2 的前置）。
// 为什么需要：market_snap 是从 2026-12-24 才开始每小时抓的，只有几条，
// 拿它当"最近 48 小时分位"的底子不够，更没法拿它训练/验证任何带市场特征的东西。
// 币安公开接口能往回吐：
//   premiumIndexKlines  1h × 1000  ≈ 41 天   溢价指数（basis 的直接来源）
//   globalLongShortAccountRatio 1h × 500 ≈ 20 天  散户多空比
//   openInterestHist   1h × 500   ≈ 20 天    持仓量
//   fundingRate        8h × 1000  ≈ 333 天   资金费率（按 8 小时向前填充到小时）
// 用法：node tools/backfill-market.mjs [小时数=500]

import { openDb, upsertMarketSnap } from '../forecast/db.mjs';

const DB_FILE = process.env.FC_DB || 'data/forecast.db';
const HOURS = Number(process.argv[2]) || 500;
const T = 8000;

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(T), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

const hourFloor = (ms) => Math.floor(ms / 3600e3) * 3600e3;

async function main() {
  const db = openDb(DB_FILE);
  // 三路并行抓，各自失败只影响自己那一列，不拖垮整次回填
  const [basisRes, lsrRes, oiRes, fundRes] = await Promise.allSettled([
    getJson(`https://fapi.binance.com/fapi/v1/premiumIndexKlines?symbol=BTCUSDT&interval=1h&limit=${HOURS}`),
    getJson(`https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=BTCUSDT&period=1h&limit=${HOURS}`),
    getJson('https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=1h&limit=500'),
    getJson('https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=1000'),
  ]);

  const errs = [];
  const pick = (res, name) => {
    if (res.status === 'fulfilled') return res.value;
    errs.push(`${name}: ${res.reason.message}`);
    return [];
  };
  const basisRows = pick(basisRes, 'basis');
  const lsrRows = pick(lsrRes, 'lsr');
  const oiRows = pick(oiRes, 'oi');
  const fundRows = pick(fundRes, 'funding');

  // 1) 溢价指数 K 线：[openTime, open, high, low, close, ...]，close 就是这一小时的溢价（比例）
  const basis = new Map();
  for (const r of basisRows) basis.set(Number(r[0]), Number(r[4]) * 100);   // → %
  // 2) 多空比
  const lsr = new Map();
  for (const r of lsrRows) lsr.set(hourFloor(Number(r.timestamp)), Number(r.longShortRatio));
  // 3) 持仓量
  const oi = new Map();
  for (const r of oiRows) oi.set(hourFloor(Number(r.timestamp)), Number(r.sumOpenInterest));
  // 4) 资金费率：每 8 小时一个点，向后填充到每个小时（含该结算时刻之后 8 小时）
  const fund = new Map();
  for (const r of fundRows) fund.set(Number(r.fundingTime), Number(r.fundingRate) * 100);
  const fundAt = (ts) => {
    let best = null;
    for (const [t, v] of fund) if (t <= ts && (best === null || t > best.t)) best = { t, v };
    return best ? best.v : null;
  };

  // 以溢价指数的时间轴为准（它最长），其余列能补就补
  const stamps = [...basis.keys()].sort((a, b) => a - b);
  let written = 0;
  for (const ts of stamps) {
    const row = {
      ts,
      basis: basis.get(ts),
      lsr: lsr.has(ts) ? lsr.get(ts) : null,
      oi: oi.has(ts) ? oi.get(ts) : null,
      funding: fundAt(ts),
      mark: null,
      index: null,
    };
    if (row.basis === null || !Number.isFinite(row.basis)) continue;
    // 只写该小时"还没落库"的行；已有实时抓到的行（带 mark/index）保留不动，
    // 免得用回填值覆盖掉真实快照
    const exist = db.prepare('SELECT mark FROM market_snap WHERE ts=?').get(ts);
    if (exist && exist.mark !== null) continue;
    // lsr/oi 为空时：保留旧值（若有）
    if (exist) {
      const old = db.prepare('SELECT lsr, oi, funding FROM market_snap WHERE ts=?').get(ts);
      row.lsr = row.lsr ?? old.lsr;
      row.oi = row.oi ?? old.oi;
      row.funding = row.funding ?? old.funding;
    }
    upsertMarketSnap(db, row);
    written++;
  }

  const total = db.prepare('SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM market_snap').get();
  const span = total.a ? ((total.b - total.a) / 86400e3).toFixed(1) : '0';
  console.log(`回填完成：新写入 ${written} 条，库内共 ${total.n} 条，覆盖 ${span} 天`);
  console.log(`  basis ${basis.size} 条 · lsr ${lsr.size} 条 · oi ${oi.size} 条 · funding ${fund.size} 条`);
  if (errs.length) console.log(`  ⚠ 部分接口失败（其余照常回填）：${errs.join('；')}`);
}

main();
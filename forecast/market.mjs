// 市场结构快照（B1）：从币安 USDT 永续抓"市场自己怎么看"的三个原始量。
//
// 为什么是这个而不是期权隐含概率：
//   想用的是真·市场隐含概率（Deribit 期权曲面 / Polymarket 涨跌盘口），
//   但本机实测两条域名都不可达（curl 返回 000），硬写一个"假的市场线"比没有更糟。
//   所以退一步，用能拿到的市场结构量做一个"代理线"，并在页面和结论里明确标注
//   "这是代理，不是真实期权隐含概率"。等哪天 Deribit 通了，换掉这一层即可，
//   上层（模型/页面/结论）不用改。
//
// 三个量各自的意思（都来自交易所公开接口，不需要密钥）：
//   basis  = 永续标记价 / 现货指数 − 1    正数=多头愿意为持仓付溢价
//   funding= 当期资金费率                  正数=多头付钱给空头（多头拥挤）
//   lsr    = 散户账户多空比                越高=多头越挤
//
// 这里只负责"抓 + 归一"，不做判断：怎么把三个量变成"看涨多少"在 models.mjs 里，
// 那是纯函数，可以用固定输入测。

const TIMEOUT = 8000;

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// 测试/离线用：把"现在"取整到整小时，作为快照的时间戳
export const hourFloor = (ms) => Math.floor(ms / 3600e3) * 3600e3;

export async function fetchMarketSnap(now = Date.now()) {
  try {
    const [prem, lsr, oi] = await Promise.all([
      getJson('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT'),
      getJson('https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=BTCUSDT&period=1h&limit=1'),
      getJson('https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT'),
    ]);
    const mark = Number(prem.markPrice);
    const index = Number(prem.indexPrice);
    if (!Number.isFinite(mark) || !Number.isFinite(index) || !index) throw new Error('markPrice/indexPrice 不合法');
    return {
      ok: true,
      ts: hourFloor(now),
      mark,
      index,
      basis: (mark / index - 1) * 100,          // 单位：%
      funding: Number(prem.lastFundingRate) * 100, // 单位：%
      lsr: Number(lsr?.[0]?.longShortRatio),
      oi: Number(oi?.openInterest),
    };
  } catch (e) {
    return { ok: false, ts: hourFloor(now), err: e.message };
  }
}
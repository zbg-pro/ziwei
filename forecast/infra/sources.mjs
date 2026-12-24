// 四家交易所的日线 / 小时线抓取。只做一件事：把各自的返回格式统一成
// { ts, open, high, low, close, volume }，ts 是 UTC 起点的毫秒数。
// 用法：fetchCandles('binance', '1d', { limit: 200 })
// 2026-12-24 实测：gate / bitfinex 在本机长期不可达；coinbase / kraken / okx / bybit 可达。
// 第二校验源选 OKX 现货（BTC-USDT），日线用 1Dutc 保证与主源同为 UTC 零点对齐。

const SOURCES = {
  binance: {
    symbol: 'BTCUSDT',
    // 多个官方域名轮流试：不同网络下被 reset 的域名不一样，写死一个就会整站抓不到
    // start/end 用于历史回填分页：两者都传时只返回该区间内的 K 线
    url: ({ interval, limit, start, end }) => {
      const t = interval === '1h' ? '1h' : '1d';
      const q = `klines?symbol=BTCUSDT&interval=${t}&limit=${limit}`
        + (start ? `&startTime=${start}` : '')
        + (end ? `&endTime=${end}` : '');
      return [
        `https://api.binance.com/api/v3/${q}`,
        `https://data-api.binance.vision/api/v3/${q}`,
        `https://api1.binance.com/api/v3/${q}`,
      ];
    },
    // [openTime, open, high, low, close, volume, closeTime, ...]
    parse: (j) => j.map((r) => ({
      ts: Number(r[0]), open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5],
    })),
  },
  gate: {
    symbol: 'BTC_USDT',
    url: ({ interval, limit, end }) => {
      const t = interval === '1h' ? '1h' : '1d';
      const to = Math.floor((end || Date.now()) / 1000);
      const span = (interval === '1h' ? 3600 : 86400) * (limit + 2);
      return `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=BTC_USDT&interval=${t}`
        + `&from=${to - span}&to=${to}`;
    },
    // [t, quote_volume, close, high, low, open, base_volume, window_closed]
    // 注意字段顺序和 Binance 完全不同：close 在第 3 位
    parse: (j) => j.map((r) => ({
      ts: Number(r[0]) * 1000, open: +r[5], high: +r[3], low: +r[4], close: +r[2], volume: +r[6],
    })),
  },
  bitfinex: {
    symbol: 'BTCUSD',
    url: ({ interval, limit, end }) => {
      const t = interval === '1h' ? '1h' : '1D';
      return `https://api-pub.bitfinex.com/v2/candles/trade:${t}:tBTCUSD/hist?limit=${limit}&sort=-1`
        + (end ? `&end=${end}` : '');
    },
    // [MTS, OPEN, CLOSE, HIGH, LOW, VOLUME]；sort=-1 时返回的最近在前，closedOnly 会重排
    parse: (j) => j.map((r) => ({
      ts: Number(r[0]), open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5],
    })),
  },
  okx: {
    symbol: 'BTC-USDT',
    url: ({ interval, limit, end }) => {
      const bar = interval === '1h' ? '1H' : '1Dutc';
      // 历史分页端点单次上限 100；普通端点只用来取最近 30 根（校验/结算用）
      if (end) {
        return `https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=${bar}`
          + `&limit=${Math.min(limit, 100)}&after=${end}`;
      }
      return `https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=${bar}&limit=${Math.min(limit, 300)}`;
    },
    // { code:'0', data: [[ts, open, high, low, close, vol, ...], ...] }，最新在前
    parse: (j) => {
      if (!j || String(j.code) !== '0') throw new Error(j?.msg || `OKX code=${j?.code}`);
      return (j.data || []).map((r) => ({
        ts: Number(r[0]), open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5],
      }));
    },
  },
};

// 供单测直接验证返回格式映射（不联网、不过滤收线）
export function parseCandles(exchange, json) {
  const s = SOURCES[exchange];
  if (!s) throw new Error(`未知交易所 ${exchange}`);
  return s.parse(json);
}

// urlOrList 可以是单个 url，也可以是"同一份数据的多个镜像 url"。
// 逐个试，全挂才算失败——不同网络下被墙的域名不一样。
async function getJson(urlOrList, tries = 1) {
  const list = Array.isArray(urlOrList) ? urlOrList : [urlOrList];
  let lastErr;
  for (let t = 0; t < tries; t++) {
    for (const url of list) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (j && j.error) throw new Error(String(j.error));
        return j;
      } catch (e) {
        lastErr = e;
      }
    }
    if (t < tries - 1) await new Promise((r) => setTimeout(r, 1000));
  }
  throw lastErr;
}

// 只保留已经收线的 K 线：日线收线时间 = ts + 1 天，小时线 = ts + 1 小时
function closedOnly(rows, interval, now = Date.now()) {
  const span = interval === '1h' ? 3600e3 : 86400e3;
  return rows
    .filter((r) => Number.isFinite(r.close) && r.close > 0 && r.ts + span <= now)
    .sort((a, b) => a.ts - b.ts);
}

export async function fetchCandles(exchange, interval, { limit = 200, start, end } = {}) {
  const s = SOURCES[exchange];
  if (!s) throw new Error(`未知交易所 ${exchange}`);
  const rows = s.parse(await getJson(s.url({ interval, limit, start, end })));
  return closedOnly(rows, interval);
}

export const EXCHANGES = Object.keys(SOURCES);

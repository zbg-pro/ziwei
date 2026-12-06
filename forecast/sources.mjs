// 三家交易所的日线 / 小时线抓取。只做一件事：把各自的返回格式统一成
// { ts, open, high, low, close, volume }，ts 是 UTC 起点的毫秒数。
// 用法：fetchCandles('binance', '1d', { limit: 200 })

const SOURCES = {
  binance: {
    symbol: 'BTCUSDT',
    url: ({ interval, limit, end }) => {
      // data-api.binance.vision 是 Binance 官方 CDN，本网络 api.binance.com 被 reset
      const t = interval === '1h' ? '1h' : '1d';
      return `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=${t}&limit=${limit}`
        + (end ? `&endTime=${end}` : '');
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
};

async function getJson(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j && j.error) throw new Error(String(j.error));
      return j;
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

// 只保留已经收线的 K 线：日线收线时间 = ts + 1 天，小时线 = ts + 1 小时
function closedOnly(rows, interval, now = Date.now()) {
  const span = interval === '1h' ? 3600e3 : 86400e3;
  return rows
    .filter((r) => Number.isFinite(r.close) && r.close > 0 && r.ts + span <= now)
    .sort((a, b) => a.ts - b.ts);
}

export async function fetchCandles(exchange, interval, { limit = 200, end } = {}) {
  const s = SOURCES[exchange];
  if (!s) throw new Error(`未知交易所 ${exchange}`);
  const rows = s.parse(await getJson(s.url({ interval, limit, end })));
  return closedOnly(rows, interval);
}

export const EXCHANGES = Object.keys(SOURCES);

// K 线历史回填（D2）：把主源更早的 1h/1d 行情补回本地库。
// 为什么需要：1h 历史只有二十来天，任何"最近 90 天/一年"的统计或滚动回测都样本不足。
// 幂等：按固定时间窗逐页抓，整页交给 upsert（主键交换+替换），重复跑同一区间只会覆盖同样的行。
// 不碰未来：end 由调用方给定且只取已收线 K 线（sources.closedOnly 再过滤一次）。
// 纯编排在这里，真实网络/落库由调用方注入，单测可以用假数据验证分页与幂等。
//
// 两个方向（code review 修正）：
//   asc（binance）：从 start 向 end 前进，每页请求 [cursor, pageEndExclusive-1]，返回窗口内数据。
//   desc（okx）：history-candles 单次上限 100 且 after 是"早于该时间戳"，
//                从 end 向 start 回溯，每页请求 ts < cursor，取到更老的时间戳再继续。

export const INTERVAL_MS = { '1h': 3600e3, '1d': 86400e3 };
export const BACKFILL_PAGE_SIZE = { '1h': 1000, '1d': 500 };
export const EXCHANGE_PAGE_LIMIT = { okx: 100 };

const uniqSorted = (rows) => {
  const good = (rows || [])
    .filter((r) => r && Number.isFinite(r.ts) && Number.isFinite(r.close) && r.close > 0)
    .sort((a, b) => a.ts - b.ts);
  const out = [];
  let prev = null;
  for (const r of good) {
    if (r.ts === prev) continue;
    out.push(r);
    prev = r.ts;
  }
  return out;
};

// fetchPage({ limit, start, end }) -> Promise<rows>（可能为空、可能不足一页）
// upsert(rows) -> void（幂等写库）
export async function backfillCandles({
  interval = '1h',
  start,
  end,
  pageSize = BACKFILL_PAGE_SIZE[interval] || 500,
  fetchPage,
  upsert,
  maxPages = 500,
  direction = 'asc',
}) {
  const step = INTERVAL_MS[interval];
  if (!step) throw new Error(`不支持的周期 ${interval}`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error('回填区间非法：需要 start < end');
  }
  if (typeof fetchPage !== 'function' || typeof upsert !== 'function') {
    throw new Error('缺少 fetchPage / upsert');
  }
  if (!Number.isFinite(pageSize) || pageSize <= 0) throw new Error(`页大小非法 ${pageSize}`);

  let pages = 0;
  let rowsN = 0;
  let written = 0;
  let lastTs = null;

  if (direction === 'desc') {
    const startAligned = Math.ceil(start / step) * step;
    const stop = Math.floor(end / step) * step;           // 上界（不含）
    let cursor = stop;
    while (cursor > startAligned && pages < maxPages) {
      // desc：end 是专属上界（ts < end），适配 OKX 的 after=end
      const raw = await fetchPage({ limit: pageSize, start: startAligned, end: cursor });
      pages++;
      const good = uniqSorted((raw || []).filter((r) => r && r.ts < cursor && r.ts >= startAligned));
      if (good.length) {
        await upsert(good);
        rowsN += good.length;
        written += good.length;
        lastTs = good[0].ts;                              // 本页最老一根，下一页从这里继续往更早翻
        cursor = good[0].ts;
      } else {
        cursor -= pageSize * step;                        // 空页也前进，避免死循环
      }
    }
    return {
      interval, start, end, direction, pages, rows: rowsN, written, lastTs,
      cursor, truncated: cursor > startAligned,
    };
  }

  const startAligned = Math.floor(start / step) * step;
  const stop = Math.floor(end / step) * step;
  let cursor = startAligned;
  while (cursor < stop && pages < maxPages) {
    const pageEndExclusive = Math.min(stop, cursor + pageSize * step);
    // asc：binance endTime 含边界，传「页内最后一根的起点」；相邻页不会重叠
    const raw = await fetchPage({ limit: pageSize, start: cursor, end: pageEndExclusive - 1 });
    pages++;
    const good = uniqSorted((raw || []).filter((r) => r && r.ts >= cursor && r.ts < pageEndExclusive));
    if (good.length) {
      await upsert(good);
      rowsN += good.length;
      written += good.length;
      lastTs = good[good.length - 1].ts;
      cursor = lastTs + step;
    } else {
      cursor = pageEndExclusive;
    }
  }
  return {
    interval, start, end, direction, pages, rows: rowsN, written, lastTs,
    cursor, truncated: cursor < stop,
  };
}

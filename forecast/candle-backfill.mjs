// K 线历史回填（D2）：把主源更早的 1h/1d 行情补回本地库。
// 为什么需要：1h 历史只有二十来天，任何"最近 90 天/一年"的统计或滚动回测都样本不足。
// 幂等：按固定时间窗逐页抓，整页交给 upsert（主键交换+替换），重复跑同一区间只会覆盖同样的行。
// 不碰未来：end 由调用方给定且只取已收线 K 线（sources.closedOnly 再过滤一次）。
// 纯编排在这里，真实网络/落库由调用方注入，单测可以用假数据验证分页与幂等。

export const INTERVAL_MS = { '1h': 3600e3, '1d': 86400e3 };
export const BACKFILL_PAGE_SIZE = { '1h': 1000, '1d': 500 };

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
}) {
  const step = INTERVAL_MS[interval];
  if (!step) throw new Error(`不支持的周期 ${interval}`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error('回填区间非法：需要 start < end');
  }
  if (typeof fetchPage !== 'function' || typeof upsert !== 'function') {
    throw new Error('缺少 fetchPage / upsert');
  }
  let cursor = Math.floor(start / step) * step;
  const stop = Math.floor(end / step) * step;
  let pages = 0;
  let rowsN = 0;
  let written = 0;
  let lastTs = null;
  while (cursor < stop && pages < maxPages) {
    const pageEndExclusive = Math.min(stop, cursor + pageSize * step);
    // binance endTime 含边界，传「页内最后一根的起点」；相邻页不会重叠
    const rows = await fetchPage({ limit: pageSize, start: cursor, end: pageEndExclusive - 1 });
    pages++;
    const good = (rows || [])
      .filter((r) => r && Number.isFinite(r.ts) && r.ts >= cursor && r.ts < pageEndExclusive
        && Number.isFinite(r.close) && r.close > 0)
      .sort((a, b) => a.ts - b.ts);
    if (good.length) {
      const uniq = [];
      let prev = null;
      for (const r of good) {
        if (r.ts === prev) continue;
        uniq.push(r);
        prev = r.ts;
      }
      await upsert(uniq);
      rowsN += uniq.length;
      written += uniq.length;
      lastTs = uniq[uniq.length - 1].ts;
      cursor = lastTs + step;
    } else {
      // 这一页空（交易所缺数据/还没上线），跳到下一页边界，避免死循环
      cursor = pageEndExclusive;
    }
  }
  return { interval, start: start, end: end, pages, rows: rowsN, written, lastTs, cursor, truncated: cursor < stop };
}

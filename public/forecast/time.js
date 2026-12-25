// 时间双标：K 线按 UTC 切，但人看的是北京时间，导出/表格两列都由这里出。
// 放成独立小模块，是为了能在 node 里直接跑单测（core.js 是浏览器模块，顶层就挂 DOM）。
export const utcText = (ts) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
export const bjText = (ts) => new Date(ts + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

// 后端结论文案里写的是 "2026-12-25 05:00–06:00 UTC" 这种。看板默认北京时间，
// 所以这里只做一件事：把这种 UTC 时刻改写成"北京 12-25 13:00–14:00"，跨日也认。
const bjStamp = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');
export function bjTimeText(s) {
  // 日线文案只写日期不带钟点（"2026-12-25 UTC 这一天"）：UTC 日从北京当天 08:00 起算，直接点明
  const dayOnly = String(s).replace(
    /(\d{4})-(\d{2})-(\d{2})\s*UTC\s*这一天/g,
    (m, y, mo, d) => `北京 ${mo}-${d} 08:00 起这一天`,
  );
  return dayOnly.replace(
    /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?:[–-](\d{2}):(\d{2}))?\s?UTC?/g,
    (m, y, mo, d, h, mi, h2, m2) => {
      const a = Date.UTC(+y, +mo - 1, +d, +h, +mi);
      const head = bjStamp(a);                                  // MM-DD HH:MM
      if (h2 === undefined) return `北京 ${head}`;
      const tail = bjStamp(Date.UTC(+y, +mo - 1, +d, +h2, +m2));
      return head.slice(0, 5) === tail.slice(0, 5)
        ? `北京 ${head}–${tail.slice(6)}`
        : `北京 ${head}–${tail}`;
    },
  );
}

// 时间双标：K 线按 UTC 切，但人看的是北京时间，导出/表格两列都由这里出。
// 放成独立小模块，是为了能在 node 里直接跑单测（core.js 是浏览器模块，顶层就挂 DOM）。
export const utcText = (ts) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
export const bjText = (ts) => new Date(ts + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

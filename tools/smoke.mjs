// 冒烟测试：对着正在跑的服务打一圈真实请求，确认页面和接口没坏。
// 跑法：node tools/smoke.mjs        服务没起会直接提示，不算失败。
const BASE = process.env.BASE || 'http://localhost:8787';

const cases = [
  { name: '首页', method: 'GET', path: '/', expect: ['紫微'] },
  { name: '预测台页面', method: 'GET', path: '/forecast', expect: ['BTC 预测', '成绩单'] },
  { name: '预测台简洁版', method: 'GET', path: '/forecast/lite', expect: ['BTC 预测', '一句话结论', '推演过程'] },
  { name: '排盘', method: 'POST', path: '/api/chart',
    body: { date: '1998-03-12', time: '14:30', gender: 'male', lon: 113.4 },
    expect: ['palaces', 'bazi', 'reading'] },
  { name: '合盘', method: 'POST', path: '/api/compare',
    body: { a: { date: '1998-03-12', time: '14:30', gender: 'male' },
            b: { date: '2000-07-04', time: '09:10', gender: 'female' }, mode: 'love' },
    expect: ['a', 'b'] },
  { name: '六爻（时间起卦）', method: 'POST', path: '/api/liuyao',
    body: { y: 2026, m: 12, d: 6, h: 10, mi: 20, method: 'time' },
    expect: ['benGua', 'yaoString'] },
  { name: '测字', method: 'POST', path: '/api/cezi',
    body: { zi: '发', strokes: 5, y: 2026, m: 12, d: 6, h: 10, mi: 20 },
    expect: ['卦', '体'] },
  { name: '预测状态', method: 'GET', path: '/api/fc/status', expect: ['today', 'dbBytes'] },
  { name: '运行健康', method: 'GET', path: '/api/fc/health', expect: ['jobs24', 'candles', 'pending'] },
  { name: '预测成绩单', method: 'GET', path: '/api/fc/stats?horizon=1d&window=30', expect: ['models'] },
  { name: '预测结论', method: 'GET', path: '/api/fc/verdict?horizon=1d', expect: ['cur', 'last', 'lines'] },
  { name: '术数三才面板', method: 'GET', path: '/api/fc/divine?horizon=1h&window=90', expect: ['version', 'items', 'audit'] },
  { name: '预测曲线', method: 'GET', path: '/api/fc/series?horizon=1h&window=7&model=ens', expect: ['['] },
  { name: '备份列表', method: 'GET', path: '/api/fc/backups', expect: ['['] },
];

async function hit(c) {
  const res = await fetch(BASE + c.path, {
    method: c.method,
    headers: c.method === 'POST' ? { 'content-type': 'application/json' } : {},
    body: c.method === 'POST' ? JSON.stringify(c.body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  return { status: res.status, text };
}

let bad = 0;
for (const c of cases) {
  try {
    const r = await hit(c);
    const missing = c.expect.filter((k) => !r.text.includes(k));
    const pass = r.status === 200 && !missing.length;
    console.log(`${pass ? '✓' : '✗'} ${c.name} ${r.status}${missing.length ? ' 缺: ' + missing.join(',') : ''}`);
    if (!pass) bad++;
  } catch (e) {
    console.log(`✗ ${c.name} 请求失败：${e.message}`);
    bad++;
    if (c === cases[0] && /ECONNREFUSED/.test(e.message)) {
      console.log('\n服务没在跑。先 ./start.command（或 node server.mjs）再来。');
      process.exit(2);
    }
  }
}
console.log(bad ? `\n${bad} 项未通过` : `\n全部通过（${cases.length} 个接口/页面）`);
process.exit(bad ? 1 : 0);

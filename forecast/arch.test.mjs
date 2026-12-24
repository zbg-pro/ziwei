// 架构自检：预测台和紫微台必须互不侵入。
// 为什么要有这个文件：边界靠自觉，迟早会有人（包括我自己）为了图省事
// 在 forecast 里 import 一个紫微模块，或者在 forecast 页面里读专业版接口。
// 这里把规则写成机器检查，改坏了 CI/本地跑测试就报错。
//
// 规则：
//   1) forecast/** 不许依赖紫微台的**代码**：不准引用 server.mjs、tools/pro-*、tools/ziwei*、public/。
//      注意：iztro / lunar-javascript / iching-shifa 是共用的第三方排盘库，术数三条要自己起卦起盘，
//      用它们不算侵入紫微台（紫微台的业务逻辑仍然在 server.mjs 里，我们一行都不碰）。
//   2) forecast/** 与 public/forecast.* 不准碰紫微数据集与专业版接口：
//      data-pro、year-YYYY.jsonl.zst、/api/pro。
//   3) 反向：紫微台代码（server.mjs 的业务段、tools/pro-*、public/{app,pro}.js）
//      不准 import forecast 内部模块，只能通过装配层（server.mjs 里那段 mount）。
//
// 用法：node forecast/arch.test.mjs   违规时退出码 1

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

const violations = [];
const bad = (file, why, detail) => violations.push({ file: path.relative(ROOT, file), why, detail });

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

// 抓 import ... from 'x' / import('x') / require('x')
function importsOf(src) {
  const list = [];
  const re = /(?:import\s[^'"]*from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) list.push(m[1]);
  return list;
}

// ---------- 规则 1 & 2：forecast 后端 ----------
const ZIWEI_PATHS = ['server.mjs', 'tools/pro-', 'tools/ziwei', '../public/', '/public/'];
const FORBIDDEN_TEXT = ['data-pro', 'jsonl.zst', '/api/pro'];

for (const file of walk(HERE)) {
  if (path.basename(file) === 'arch.test.mjs') continue;   // 自己要在正文里写这些词
  const src = fs.readFileSync(file, 'utf8');
  for (const spec of importsOf(src)) {
    if (ZIWEI_PATHS.some((p) => spec.includes(p))) bad(file, '预测台依赖了紫微台的代码/页面', spec);
  }
  for (const t of FORBIDDEN_TEXT) {
    if (src.includes(t)) bad(file, '预测台碰了紫微台的数据集或接口', t);
  }
}

// ---------- 规则 2：预测台前端（入口 + public/forecast/** 拆出的模块）----------
const frontendFiles = ['forecast.js', 'forecast.html', 'forecast-lite.js', 'forecast-lite.html']
  .map((name) => path.join(ROOT, 'public', name));
const frontendDir = path.join(ROOT, 'public', 'forecast');
if (fs.existsSync(frontendDir)) frontendFiles.push(...walk(frontendDir));
for (const file of frontendFiles) {
  if (!fs.existsSync(file)) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const t of FORBIDDEN_TEXT) {
    if (src.includes(t)) bad(file, '预测台页面碰了紫微台的数据集或接口', t);
  }
}

// ---------- 规则 3：反向，紫微台不许 import forecast 内部 ----------
// 装配层只允许认 app.mjs（未来）/ db.mjs / engine.mjs / routes.mjs，其它一律算越界
const ASSEMBLY_ALLOWED = ['forecast/app.mjs', 'forecast/db.mjs', 'forecast/engine.mjs', 'forecast/routes.mjs'];
const ziweiFiles = [
  path.join(ROOT, 'server.mjs'),
  path.join(ROOT, 'public', 'app.js'),
  path.join(ROOT, 'public', 'pro.js'),
  ...walk(path.join(ROOT, 'tools')).filter((f) => path.basename(f).startsWith('pro-')),
];
for (const file of ziweiFiles) {
  if (!fs.existsSync(file)) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const spec of importsOf(src)) {
    if (!spec.includes('forecast/')) continue;
    const norm = spec.replace(/^\.\//, '');
    const okSpec = ASSEMBLY_ALLOWED.some((a) => norm.endsWith(a.replace('forecast/', 'forecast/')));
    if (!okSpec) bad(file, '紫微台越界 import 了预测台内部模块', spec);
  }
}

// ---------- 结果 ----------
if (violations.length) {
  console.error('▍架构自检');
  for (const v of violations) console.error(`✗ ${v.file}：${v.why} → ${v.detail}`);
  console.error(`\n${violations.length} 处越界。预测台与紫微台必须互不侵入，详见 docs/forecast-architecture-plan.md`);
  process.exit(1);
}
console.log('▍架构自检');
console.log('✓ 预测台未依赖紫微台（库/代码/数据集/接口），紫微台也未越界引用预测台内部');
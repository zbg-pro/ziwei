#!/usr/bin/env node
// 把 final-edition 的一个甲子分片，切成「按天」的小块，供页面秒级查询
//   node tools/pro-index.mjs jiazi-06-gengwu.jsonl.zst
// 产物：data-pro/chunks/jiazi-06/04-11.jsonl.zst（一天一个文件，24 条记录）
//       data-pro/index/jiazi-06.json（哪天有哪些记录，供状态页展示）
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRO_DIR = path.join(HERE, '..', 'data-pro');
const ZSTD = process.env.ZSTD || 'zstd';

// --sha-only：不重新切块，只把 sha256/zstBytes 补写进已有索引（给旧索引打补丁）
const shaOnly = process.argv.includes('--sha-only');
const file = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!file) {
  console.error('用法：node tools/pro-index.mjs <jiazi-XX-xxx.jsonl.zst>');
  process.exit(1);
}
const shardPath = path.isAbsolute(file) ? file : path.join(PRO_DIR, file);
const base = path.basename(shardPath).replace(/\.jsonl\.zst$/, '');
const jz = (base.match(/^jiazi-(\d{2})/) || [])[1];
if (!jz) {
  console.error(`文件名不像分片：${base}`);
  process.exit(1);
}
const outDir = path.join(PRO_DIR, 'chunks', `jiazi-${jz}`);
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(path.join(PRO_DIR, 'index'), { recursive: true });

// 用 zstd 压一个块（小块不需要大窗口）
function writeChunk(name, lines) {
  return new Promise((resolve, reject) => {
    const out = path.join(outDir, `${name}.jsonl.zst`);
    const child = spawn(ZSTD, ['-q', '-6', '-o', out], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => (err += c));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err || `zstd exit ${code}`))));
    child.stdin.end(lines.join('\n') + '\n');
  });
}

// 算分片 sha256（后面删原料时用它校验“删的确实是切出这批块的那份文件”）
function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(p);
    st.on('data', (c) => h.update(c));
    st.on('error', reject);
    st.on('end', () => resolve(h.digest('hex')));
  });
}

async function shaOnlyPatch() {
  const idxPath = path.join(PRO_DIR, 'index', `jiazi-${jz}.json`);
  if (!fs.existsSync(idxPath)) throw new Error(`没有 ${idxPath}，请先正常建索引`);
  const stat = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  stat.shardFile = base + '.jsonl.zst';
  stat.zstBytes = fs.statSync(shardPath).size;
  stat.sha256 = await sha256File(shardPath);
  fs.writeFileSync(idxPath, JSON.stringify(stat, null, 1));
  console.log(`✓ ${base}：已补 sha256=${stat.sha256.slice(0, 16)}… zstBytes=${stat.zstBytes}`);
}

async function main() {
  if (shaOnly) return shaOnlyPatch();
  const t0 = Date.now();
  const z = spawn(ZSTD, ['-dc', '--long=27', shardPath], { stdio: ['ignore', 'pipe', 'ignore'] });
  const rl = readline.createInterface({ input: z.stdout, crlfDelay: Infinity });
  const stat = { jz: Number(jz), base, days: {}, records: 0, bytes: 0 };
  let curDay = null;
  let buf = [];
  let lastDay = '';

  const flush = async () => {
    if (!buf.length) return;
    await writeChunk(curDay, buf);
    stat.days[curDay] = buf.length;
    stat.records += buf.length;
    stat.bytes += buf.reduce((a, s) => a + s.length + 1, 0);
    buf = [];
  };

  for await (const line of rl) {
    if (!line) continue;
    const m = line.match(/^\{"k":"([^"]+)"/);
    if (!m) continue;
    const key = m[1];
    const parts = key.split('-'); // jz-lm-ld-h-gender，按 08 位对齐后取 lm-ld 作为「天」
    if (parts.length !== 5) throw new Error(`键格式异常：${key}`);
    const day = `${parts[1]}-${parts[2]}`; // "04-11"
    // 只校验「天」是递增的：同一天内 male/female、时辰的顺序不一定是字典序
    if (lastDay && day < lastDay) {
      throw new Error(`记录顺序异常：${day} 出现在 ${lastDay} 之后，分片未按天排序`);
    }
    lastDay = day;
    if (day !== curDay) {
      await flush();
      curDay = day;
      if (stat.days[day] !== undefined) throw new Error(`同一天出现两次：${day}`);
    }
    buf.push(line);
  }
  await flush();
  try { z.kill(); } catch {}

  stat.builtAt = new Date().toISOString();
  stat.seconds = Math.round((Date.now() - t0) / 1000);
  stat.shardFile = base + '.jsonl.zst';
  stat.zstBytes = fs.statSync(shardPath).size;
  stat.sha256 = await sha256File(shardPath);
  fs.writeFileSync(path.join(PRO_DIR, 'index', `jiazi-${jz}.json`), JSON.stringify(stat, null, 1));
  console.log(`✓ ${base}：${Object.keys(stat.days).length} 天 / ${stat.records} 条，用时 ${stat.seconds}s，块目录 ${outDir}`);
}

main().catch((e) => { console.error('索引失败：', e.message); process.exit(1); });
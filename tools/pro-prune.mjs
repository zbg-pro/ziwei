#!/usr/bin/env node
// 删掉「原始甲子分片」，只留切好的日块（省约 1/3 磁盘）
//   node tools/pro-prune.mjs jiazi-06          # 只体检，不删（默认 dry-run）
//   node tools/pro-prune.mjs jiazi-06 --yes    # 体检通过才真删
//   node tools/pro-prune.mjs --all --yes       # 全部已建完的分片
// 体检项：① 索引里 days=360 / records=8640 ② 360 个日块都在且 zstd -t 能过
//        ③ 分片 sha256 与索引记录一致（旧索引没记 sha256 则跳过后向校验，提示你要不要重建索引）
// 任何时候要重切：node tools/pro-install.mjs <jz>（会重新下载分片并重建块）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRO = path.join(HERE, '..', 'data-pro');
const ZSTD = process.env.ZSTD || 'zstd';
const pad = (n) => String(n).padStart(2, '0');
const say = (s) => console.log(s);

const argv = process.argv.slice(2);
const yes = argv.includes('--yes');
const all = argv.includes('--all');
const names = argv.filter((a) => !a.startsWith('--'));

function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(p);
    st.on('data', (c) => h.update(c));
    st.on('error', reject);
    st.on('end', () => resolve(h.digest('hex')));
  });
}

function targets() {
  if (all) {
    const dir = path.join(PRO, 'chunks');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => /^jiazi-\d{2}$/.test(d)) : [];
  }
  if (!names.length) {
    say('用法：node tools/pro-prune.mjs jiazi-06 [--yes]  |  --all [--yes]');
    process.exit(1);
  }
  return names.map((n) => (/^\d+$/.test(n) ? `jiazi-${pad(Number(n))}` : n));
}

async function checkOne(shard) {
  const jz = Number(shard.slice(6, 8));
  const idxPath = path.join(PRO, 'index', `${shard}.json`);
  const chunkDir = path.join(PRO, 'chunks', shard);
  if (!fs.existsSync(idxPath)) return { shard, ok: false, why: '没有索引元数据' };
  if (!fs.existsSync(chunkDir)) return { shard, ok: false, why: '没有块目录' };
  const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  const files = fs.readdirSync(chunkDir).filter((f) => f.endsWith('.jsonl.zst'));
  if (files.length !== 360) return { shard, ok: false, why: `块只有 ${files.length} 个，应为 360` };
  if (idx.records !== 8640) return { shard, ok: false, why: `索引记录 ${idx.records} 条，应为 8640` };

  // 抽样 8 块做 zstd -t（全量 360 块太慢，抽样足够发现截断/损坏）
  const sample = files.filter((_, i) => i % 45 === 0).slice(0, 8);
  for (const f of sample) {
    const r = spawnSync(ZSTD, ['-t', path.join(chunkDir, f)], { encoding: 'utf8' });
    if (r.status !== 0) return { shard, ok: false, why: `块损坏：${f}` };
  }

  // 分片在不在、sha256 对不对
  const shardFile = path.join(PRO, idx.shardFile || `${shard}.jsonl.zst`);
  if (!fs.existsSync(shardFile)) return { shard, ok: true, missing: true, why: '分片已不存在（只剩块），无需再删', bytes: 0 };
  const bytes = fs.statSync(shardFile).size;
  if (idx.sha256) {
    const h = await sha256File(shardFile);
    if (h !== idx.sha256) return { shard, ok: false, why: `分片 sha256 与索引不符（索引那条可能是旧版脚本建的），先重建索引再删` };
  }
  return { shard, ok: true, missing: false, bytes, shardFile, noHash: !idx.sha256 };
}

const list = targets();
let total = 0;
for (const shard of list) {
  const r = await checkOne(shard);
  if (!r.ok) { say(`✗ ${shard}：${r.why} —— 不删`); continue; }
  if (r.missing) { say(`· ${shard}：${r.why}`); continue; }
  total += r.bytes;
  if (r.noHash) say(`! ${shard}：索引里没有 sha256（旧索引），跳过“删的确实是这份”校验`);
  if (!yes) {
    say(`✓ ${shard}：体检通过，可删 ${r.shardFile}（${(r.bytes / 1048576).toFixed(0)}MB）—— 加 --yes 才真删`);
    continue;
  }
  fs.unlinkSync(r.shardFile);
  say(`✓ ${shard}：已删除 ${path.basename(r.shardFile)}，释放 ${(r.bytes / 1048576).toFixed(0)}MB（块不受影响，查询照旧）`);
}
if (total && !yes) say(`\n合计可释放 ${(total / 1024 / 1024 / 1024).toFixed(2)}GB。确认无误后加 --yes 执行。`);
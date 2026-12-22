#!/usr/bin/env node
// 专业版：按需安装一个甲子分片（下载 → 校验 → 切片建索引）
//   node tools/pro-install.mjs 6
// 输出逐行进度（服务器把它透传到页面）：
//   STEP 下载 jiazi-06-gengwu.jsonl.zst
//   PROGRESS 42% 258MB/617MB
//   STEP 校验 sha256
//   STEP 切块建索引
//   DONE ...
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRO = path.join(HERE, '..', 'data-pro');
const RELEASE = 'https://github.com/Renhuai123/ziwei-doushu/releases/download/final-edition';
const pad = (n) => String(n).padStart(2, '0');
const say = (s) => console.log(s);

const jz = Number(process.argv[2]);
// --force：忽略“已就绪”判断，强制重下原料并重切块（删过原料后想重建时用）
const FORCE = process.argv.includes('--force');
if (!Number.isInteger(jz) || jz < 0 || jz > 59) {
  say('用法：node tools/pro-install.mjs <0-59>（甲子序号）');
  process.exit(1);
}

async function fetchManifest() {
  const r = await fetch(`${RELEASE}/MANIFEST.json`, { headers: { 'User-Agent': 'ziwei-local' } });
  if (!r.ok) throw new Error(`取分片清单失败 HTTP ${r.status}`);
  return r.json();
}

function findShard(manifest, n) {
  const files = manifest.files || manifest.shards || [];
  const hit = files.find((f) => String(f.name || f.file || '').startsWith(`jiazi-${pad(n)}-`));
  if (!hit) throw new Error(`清单里找不到 jiazi-${pad(n)} 分片`);
  return {
    name: hit.name || hit.file,
    sha256: hit.sha256,
    zstBytes: hit.zstBytes || hit.bytes || 0,
  };
}

async function download(url, dest) {
  const part = `${dest}.${process.pid}.part`;
  const r = await fetch(url, { headers: { 'User-Agent': 'ziwei-local' } });
  if (!r.ok || !r.body) throw new Error(`下载失败 HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length') || 0);
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(part);
  let got = 0;
  let lastTick = 0;
  for await (const chunk of r.body) {
    got += chunk.length;
    hash.update(chunk);
    if (!out.write(chunk)) await new Promise((res) => out.once('drain', res));
    if (Date.now() - lastTick > 1000) {
      lastTick = Date.now();
      const pct = total ? Math.round((got / total) * 100) : 0;
      say(`PROGRESS ${pct}% ${(got / 1048576).toFixed(0)}MB/${(total / 1048576).toFixed(0)}MB`);
    }
  }
  await new Promise((res) => out.end(res));
  fs.renameSync(part, dest);
  return hash.digest('hex');
}

function run(cmd, args) {
  return new Promise((res, rej) => {
    const c = spawn(cmd, args, { cwd: HERE, stdio: 'inherit' });
    c.on('error', rej);
    c.on('close', (code) => (code === 0 ? res() : rej(new Error(`${path.basename(cmd)} 退出码 ${code}`))));
  });
}

async function main() {
  fs.mkdirSync(PRO, { recursive: true });
  // 清掉 1 小时前被打断的残留 .part（否则会白占几百 MB）
  for (const f of fs.readdirSync(PRO)) {
    if (!f.endsWith('.part')) continue;
    const p = path.join(PRO, f);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 3600 * 1000) fs.unlinkSync(p); } catch {}
  }
  // 基础索引（日历/均时差/城市）缺了就先补
  if (!fs.existsSync(path.join(PRO, 'calendar.json'))) {
    say('STEP 补齐基础索引（日历/均时差/城市）');
    for (const [name, approx] of [['solar-to-universal-bc4713-ad2099.jsonl.zst', 12.3], ['global-true-solar-time.jsonl.zst', 1.0]]) {
      const dest = path.join(PRO, name);
      if (fs.existsSync(dest) && fs.statSync(dest).size > approx * 0.5 * 1048576) continue;
      say(`STEP 下载 ${name}`);
      await download(`${RELEASE}/${name}`, dest);
    }
    await run(process.execPath, [path.join(HERE, 'pro-assets.mjs')]);
  }

  const shardFile = path.join(PRO, `jiazi-${pad(jz)}-${''}`); void shardFile;
  const chunkDir = path.join(PRO, 'chunks', `jiazi-${pad(jz)}`);
  const indexPath = path.join(PRO, 'index', `jiazi-${pad(jz)}.json`);
  if (!FORCE && fs.existsSync(indexPath) && fs.existsSync(chunkDir) && fs.readdirSync(chunkDir).length >= 360) {
    say(`DONE 分片 jiazi-${pad(jz)} 早已就绪（${fs.readdirSync(chunkDir).length} 个日块）`);
    return;
  }

  say('STEP 读取分片清单');
  const manifest = await fetchManifest();
  const shard = findShard(manifest, jz);
  const dest = path.join(PRO, shard.name);
  if (!fs.existsSync(dest) || (shard.zstBytes && Math.abs(fs.statSync(dest).size - shard.zstBytes) > 1024)) {
    say(`STEP 下载 ${shard.name}（约 ${(shard.zstBytes / 1048576).toFixed(0)}MB）`);
    const h = await download(`${RELEASE}/${shard.name}`, dest);
    if (shard.sha256 && h !== shard.sha256) throw new Error(`sha256 不匹配：期望 ${shard.sha256}，实际 ${h}`);
    say('STEP sha256 校验通过');
  } else {
    say('STEP 分片已存在，跳过下载');
  }

  if (FORCE && fs.existsSync(chunkDir)) {
    say('STEP --force：清掉旧日块重切');
    for (const f of fs.readdirSync(chunkDir)) fs.unlinkSync(path.join(chunkDir, f));
  }
  say('STEP 切块建索引（约 5 分钟/片）');
  await run(process.execPath, [path.join(HERE, 'pro-index.mjs'), path.basename(dest)]);
  const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  say(`DONE jiazi-${pad(jz)} 就绪：${Object.keys(idx.days).length} 天 / ${idx.records} 条`);
}

main().catch((e) => {
  say(`FAIL ${e.message}`);
  process.exit(1);
});
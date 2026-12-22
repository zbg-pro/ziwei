#!/usr/bin/env node
// 数据集更新器：从 GitHub Release 补齐/校验 year-YYYY.jsonl.zst
// 用法：
//   node tools/update-data.mjs            # 补齐清单里有、本地缺或损坏的年份
//   node tools/update-data.mjs --check    # 只检查版本与年份，不下载
//   node tools/update-data.mjs --all      # 首次安装：下全部年份
//   node tools/update-data.mjs 2027 2028  # 指定年份
//   node tools/update-data.mjs --force 2027
//   TAG=v4.1 node tools/update-data.mjs --check
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO, FALLBACK_TAG, compatible, fetchManifest, latestCompatible } from './data-release.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 未指定 TAG 时问 GitHub 要最新 release，但只有格式兼容才采用；连不上就退回内置版本号
async function resolveTag() {
  if (process.env.TAG) return { tag: process.env.TAG, manifest: null, note: '' };
  const r = await latestCompatible();
  return {
    tag: r.tag,
    manifest: r.manifest,
    note: r.incompatibleTag ? `上游最新版 ${r.incompatibleTag} 换成了新结构，本程序还不能读，先按 ${FALLBACK_TAG} 更新。` : '',
  };
}

// 与 server.mjs 的 pickDataDir 一致：显式 ZIWEI_DATA > 同目录 data > 同级 ziwei-doushu/data
function pickDataDir() {
  if (process.env.ZIWEI_DATA) return process.env.ZIWEI_DATA;
  const cands = [path.join(HERE, '..', 'data'), path.join(HERE, '..', '..', 'ziwei-doushu', 'data')];
  const has = (d) => { try { return fs.readdirSync(d).some((f) => /^year-\d{4}\.jsonl\.zst$/.test(f)); } catch { return false; } };
  // 都没有数据时优先用「已经存在的目录」——打包版数据一直在 ../ziwei-doushu/data，别往程序目录里写
  return cands.find(has) || cands.find((d) => fs.existsSync(d)) || cands[0];
}
const DATA_DIR = pickDataDir();
const YEAR_RE = /^year-(\d{4})\.jsonl\.zst$/;
let BASE = '';

const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const ALL = args.includes('--all');
const FORCE = args.includes('--force');
const VERIFY = args.includes('--verify');
const wanted = args.filter((a) => /^\d{4}$/.test(a));

function sha256(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
}

function localManifest() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'MANIFEST.json'), 'utf8')); } catch { return null; }
}


function haveYears() {
  const set = new Map();
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = f.match(YEAR_RE);
      if (m) set.set(Number(m[1]), path.join(DATA_DIR, f));
    }
  } catch {}
  return set;
}

function zstdBin() { return process.env.ZSTD || 'zstd'; }
let zstdAvailable = null;
function hasZstd() {
  if (zstdAvailable === null) {
    const r = spawnSync(zstdBin(), ['--version'], { stdio: 'ignore' });
    zstdAvailable = !r.error && r.status === 0;
  }
  return zstdAvailable;
}
// 没装 zstd 时不能判死刑（否则会把 77 个文件全当坏的），退化成只看大小和 sha256
function zstdOk(file) {
  if (!hasZstd()) return true;
  const r = spawnSync(zstdBin(), ['-tq', file], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

async function download(year, item) {
  const final = path.join(DATA_DIR, `year-${year}.jsonl.zst`);
  const part = `${final}.${process.pid}.part`; // 带 pid，两个进程同时跑也不会互相踩
  const url = `${BASE}/year-${year}.jsonl.zst`;
  const res = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const out = fs.createWriteStream(part);
  const h = crypto.createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of res.body) {
      h.update(chunk);
      size += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    }
    await new Promise((r) => out.end(r));
    const digest = h.digest('hex');
    if (item && item.zstBytes && size !== item.zstBytes) throw new Error(`大小不符 ${size}/${item.zstBytes}`);
    if (item && item.sha256 && digest !== item.sha256) throw new Error(`sha256 不符 ${digest.slice(0, 8)}/${item.sha256.slice(0, 8)}`);
    if (!zstdOk(part)) throw new Error('zstd 解压校验失败');
  } catch (e) {
    out.destroy();
    try { fs.rmSync(part, { force: true }); } catch {}
    throw e;
  }
  fs.renameSync(part, final); // 原子替换：校验通过才覆盖旧文件
  return size;
}

async function main() {
  const r = await resolveTag();
  const tag = r.tag;
  BASE = `https://github.com/${REPO}/releases/download/${tag}`;
  console.log(`数据集目录：${DATA_DIR}`);
  console.log(`Release：${tag}`);
  if (r.note) console.log(`⚠ ${r.note}`);

  const local = compatible(localManifest()) ? localManifest() : null;
  if (local) console.log(`本地清单：${local.releaseTag} / ${local.contentVersion}`);
  let manifest = r.manifest;
  try {
    if (!manifest) manifest = await fetchManifest(tag);
    if (!compatible(manifest)) throw new Error('清单格式不认识（缺少 files[]）');
    console.log(`远端清单：${manifest.releaseTag} / ${manifest.contentVersion} / ${manifest.years}`);
    if (!local || local.contentVersion !== manifest.contentVersion) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, 'MANIFEST.json'), JSON.stringify(manifest, null, 1));
      console.log('已更新本地 MANIFEST.json');
    }
  } catch (e) {
    manifest = local;
    if (!manifest) {
      console.error(`拉不到远端清单（${e.message}），本地也没有可用的 MANIFEST.json，无法确定要下哪些年份。`);
      console.error(`可手动下：${BASE}/MANIFEST.json 放到 ${DATA_DIR}/ 后重试。`);
      process.exit(1);
    }
    console.log(`⚠ 用不了远端清单（${e.message}），改用本地清单 ${manifest.releaseTag}`);
  }

  const items = new Map(manifest.files.map((f) => [f.year, f]));
  const have = haveYears();

  // 清掉之前崩溃留下的 .part（保留 1 小时内的，避免误删正在下的）
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (!/\.part$/.test(f)) continue;
      const p = path.join(DATA_DIR, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 3600e3) fs.rmSync(p, { force: true });
    }
  } catch {}

  // 默认：缺的 + 本地大小对不上的（大小不对基本就是下载中断/被截断，不必等 sha256）
  const sizeWrong = [...items.entries()]
    .filter(([y, it]) => {
      if (!have.has(y) || !it.zstBytes) return false;
      try { return fs.statSync(have.get(y)).size !== it.zstBytes; } catch { return true; }
    })
    .map(([y]) => y);
  let targets;
  if (wanted.length) targets = wanted.map(Number);
  else if (ALL) targets = [...items.keys()].sort((a, b) => a - b);
  else targets = [...new Set([...items.keys()].filter((y) => !have.has(y)).concat(sizeWrong))].sort((a, b) => a - b);

  console.log(`本地已有 ${[...have.keys()].filter((y) => items.has(y)).length} 个年份，清单共 ${items.size} 个。`);

  if (CHECK) {
    const missing = [...items.keys()].filter((y) => !have.has(y)).sort((a, b) => a - b);
    console.log(missing.length ? `缺：${missing.join(' ')}` : '年份齐全。');
    if (sizeWrong.length) console.log(`大小异常（会被重下）：${sizeWrong.sort((a, b) => a - b).join(' ')}`);
    return;
  }

  if (VERIFY) {
    let good = 0;
    const badYears = [];
    if (!hasZstd()) console.log('⚠ 没装 zstd，跳过解压校验，只比对大小和 sha256');
    for (const [y, file] of [...have.entries()].sort((a, b) => a[0] - b[0])) {
      const item = items.get(y);
      if (!item) continue;
      const size = fs.statSync(file).size;
      const sizeOk = !item.zstBytes || size === item.zstBytes;
      const shaOk = !item.sha256 || sha256(file) === item.sha256;
      if (sizeOk && shaOk && zstdOk(file)) good++;
      else { badYears.push(y); console.log(`✗ ${y} ${sizeOk ? '' : '大小不符 '}${shaOk ? '' : 'sha256 不符'}`); }
    }
    console.log(`\n校验：${good} 个正常${badYears.length ? `，${badYears.join(' ')} 有问题（跑一次不带参数的更新会自动重下大小异常的年份）` : '，全部完好'}`);
    if (badYears.length) process.exitCode = 1;
    return;
  }

  if (!targets.length) {
    console.log('没有要补的年份，全部齐全。');
    return;
  }

  let ok = 0;
  const bad = [];
  for (const y of targets) {
    const item = items.get(y);
    const file = path.join(DATA_DIR, `year-${y}.jsonl.zst`);
    if (!item) { console.log(`${y} 不在远端清单里，跳过`); bad.push(y); continue; }
    if (!FORCE && have.has(y) && zstdOk(file)) {
      const size = fs.statSync(file).size;
      if (!item.zstBytes || size === item.zstBytes) { console.log(`${y} 已存在且校验通过（${(size / 1048576).toFixed(1)}MB）`); ok++; continue; }
    }
    process.stdout.write(`↓ ${y} … `);
    try {
      const size = await download(y, item);
      console.log(`ok ${(size / 1048576).toFixed(1)}MB`);
      ok++;
    } catch (e) {
      console.log(`失败：${e.message}`); // .part 由 download 自己清掉
      bad.push(y);
    }
  }
  console.log(`\n完成：成功 ${ok} 个${bad.length ? `，失败 ${bad.join(' ')}（该年份可能尚未发布，或网络受限）` : ''}`);
  if (bad.length) process.exitCode = 1;
}

main().catch((e) => { console.error('更新失败：', e.message); process.exit(1); });
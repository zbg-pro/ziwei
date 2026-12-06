#!/usr/bin/env node
// 紫微斗数本地离线查盘工具（无第三方依赖，仅用 Node + zstd 命令）
// 数据来源：Renhuai123/ziwei-doushu 开源解读数据集 v4.0（CC BY 4.0），按 CC BY 4.0 署名使用。

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(HERE, '..', 'data');

const TOPICS = [
  ['overview', '命格总览'],
  ['personality', '性格特质'],
  ['love', '感情婚姻'],
  ['career', '事业职业'],
  ['wealth', '财富运势'],
  ['health', '健康状况'],
  ['family', '兄弟合伙'],
  ['children', '子女缘分'],
  ['move', '迁移外出'],
  ['friends', '人际贵人'],
  ['home', '田宅不动产'],
  ['spirit', '精神福德'],
  ['parents', '父母长辈'],
];
const LABEL = Object.fromEntries(TOPICS);
const BRANCH = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const RANGE = [1950, 2026];

function die(msg) {
  console.error(msg);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { topic: null, out: null, quiet: false, pos: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-t' || a === '--topic') o.topic = argv[++i];
    else if (a === '-o' || a === '--out') o.out = argv[++i];
    else if (a === '-l' || a === '--lon') o.lon = Number(argv[++i]);
    else if (a === '-q' || a === '--quiet') o.quiet = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else o.pos.push(a);
  }
  return o;
}

function isValidDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// 时钟时间 -> 数据集时辰序号（0=子 … 11=亥）。数据集口径：23:00-23:59 记作次日之子时。
function hourToIndex(hh) {
  return Math.floor((hh + 1) / 2) % 12;
}

function normalizeGender(g) {
  const s = String(g).trim().toLowerCase();
  if (['男', 'male', 'm', '1', 'man'].includes(s)) return 'male';
  if (['女', 'female', 'f', '0', 'woman'].includes(s)) return 'female';
  return null;
}

function parseTime(t) {
  const s = String(t).trim();
  const m = s.match(/^(\d{1,2})[:：](\d{2})$/);
  if (m) {
    const hh = Number(m[1]), mm = Number(m[2]);
    if (hh > 23 || mm > 59) return null;
    return { hh, mm };
  }
  const idx = BRANCH.indexOf(s.replace('时', ''));
  if (idx >= 0) return { branchIndex: idx };
  const m2 = s.match(/^(\d{1,2})$/); // 只给小时
  if (m2) {
    const hh = Number(m2[1]);
    if (hh <= 23) return { hh, mm: 0 };
  }
  return null;
}

function resolveKey(dateStr, timeStr, gender, lon) {
  const dm = String(dateStr).match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (!dm) die(`日期格式看不懂：${dateStr}（请用 YYYY-MM-DD）`);
  let y = +dm[1], mo = +dm[2], d = +dm[3];
  if (!isValidDate(y, mo, d)) die(`日期不存在：${dateStr}`);
  if (y < RANGE[0] || y > RANGE[1]) die(`数据集只覆盖 ${RANGE[0]}–${RANGE[1]} 年，${y} 年没有。`);

  const tm = parseTime(timeStr);
  if (!tm) die(`时间格式看不懂：${timeStr}（请用 HH:MM / 24 小时制，或「子丑寅卯…」时辰名）`);

  let note = [];
  // 给了经度就按真太阳时做一次平移（每度 4 分钟），复刻引擎的钟表→真太阳时间近似
  let hh = tm.hh, mm = tm.mm;
  if (tm.branchIndex == null && Number.isFinite(lon)) {
    const shiftMin = Math.round((lon - 120) * 4);
    const t = new Date(Date.UTC(y, mo - 1, d, hh, mm) + shiftMin * 60000);
    y = t.getUTCFullYear(); mo = t.getUTCMonth() + 1; d = t.getUTCDate();
    hh = t.getUTCHours(); mm = t.getUTCMinutes();
    note.push(`已按经度 ${lon}°E 做真太阳时平移 ${shiftMin >= 0 ? '+' : ''}${shiftMin} 分钟 → ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
  }

  let hIdx, hourLabel;
  if (tm.branchIndex != null) {
    hIdx = tm.branchIndex;
  } else {
    hIdx = hourToIndex(hh);
    if (hh === 23) {
      const nd = new Date(Date.UTC(y, mo - 1, d + 1));
      y = nd.getUTCFullYear(); mo = nd.getUTCMonth() + 1; d = nd.getUTCDate();
      note.push('出生时间落在 23:00–23:59，按数据集口径记作次日之子时（晚子时换日）');
    }
  }
  hourLabel = `${BRANCH[hIdx]}时`;

  const ds = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return {
    key: `${ds}-${hIdx}-${gender}`,
    year: y,
    date: ds,
    hourIndex: hIdx,
    hourLabel,
    gender,
    note: note.length ? note.join('；') : null,
  };
}

function findRecord(key, year) {
  const file = path.join(DATA_DIR, `year-${year}.jsonl.zst`);
  if (!fs.existsSync(file)) {
    die(`缺少数据文件 ${path.basename(file)}。\n下载：curl -L -C - -o "${file}" \\\n  https://github.com/Renhuai123/ziwei-doushu/releases/download/v4.0-13d/year-${year}.jsonl.zst`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn('zstd', ['-dc', '--long=27', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    const needle = `"k":"${key}"`;
    let buf = '';
    let done = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (done) return;
      buf += chunk;
      const nl = buf.lastIndexOf('\n');
      if (nl < 0) return;
      const block = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      for (const line of block.split('\n')) {
        if (line.includes(needle)) {
          done = true;
          try {
            resolve(JSON.parse(line));
          } catch (e) {
            reject(e);
          }
          child.kill('SIGTERM');
          return;
        }
      }
    });
    child.on('error', (e) => {
      if (!done) reject(new Error(`无法调用 zstd：${e.message}（请先安装 zstd / brew install zstd）`));
    });
    child.on('close', () => {
      if (!done) resolve(null);
    });
  });
}

function render(rec, meta, opts) {
  const lines = [];
  const hr = '─'.repeat(46);
  lines.push(hr);
  lines.push(`  紫微斗数 · 本命解读`);
  lines.push(hr);
  lines.push(`公历  ${meta.date}  ${meta.hourLabel}（时辰序号 ${meta.hourIndex}）`);
  lines.push(`性别  ${meta.gender === 'male' ? '男' : '女'}`);
  lines.push(`数据键  ${meta.key}`);
  if (rec.ms) lines.push(`命宫主星  ${rec.ms}`);
  if (meta.note) lines.push(`说明  ${meta.note}`);
  lines.push(`口径  数据集按固定 120° 经度、不做真太阳时校正；出生地偏离较多时解读会有偏差`);
  lines.push('');
  const topics = opts.topic ? TOPICS.filter(([k]) => k === opts.topic) : TOPICS;
  if (opts.topic && !topics.length) die(`没有这个维度：${opts.topic}，可选 ${TOPICS.map(([k]) => k).join(' / ')}`);
  let total = 0;
  for (const [k, label] of topics) {
    const text = rec.c?.[k];
    if (!text) continue;
    total += text.length;
    lines.push(`■ ${label}（${text.length} 字）`);
    lines.push('');
    lines.push(text.trim());
    lines.push('');
  }
  lines.push(hr);
  lines.push(`共 ${topics.length} 个维度 / ${total} 字`);
  return lines.join('\n');
}

function ask(rl, q) {
  return new Promise((res) => rl.question(q, (a) => res(a.trim())));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || (opts.pos[0] === 'help')) {
    console.log(`用法：
  ziwei 1990-05-05 08:30 男          # 生日 时间 性别
  ziwei 1990-05-05 辰时 女           # 时间也可写时辰名
  ziwei 1990-05-05 23:40 男          # 23 点后自动按次日早子时
  ziwei -t love 1990-05-05 08:30 男  # 只看一个维度
  ziwei -o out.md 1990-05-05 08:30 男
  ziwei -l 113.4 1990-05-05 08:30 男 # 按经度做真太阳时平移（113.4°E ≈ -26 分钟）
  ziwei                              # 无参数进入问答
维度 key：${TOPICS.map(([k]) => k).join(' / ')}`);
    return;
  }

  let [date, time, gender] = opts.pos;
  if (!date || !time || !gender) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    date = date || (await ask(rl, '出生公历日期 (YYYY-MM-DD)：'));
    time = time || (await ask(rl, '出生时间 (HH:MM 或 时辰名)：'));
    gender = gender || (await ask(rl, '性别 (男/女)：'));
    rl.close();
  }
  const g = normalizeGender(gender);
  if (!g) die(`性别看不懂：${gender}（请写 男/女）`);

  const meta = resolveKey(date, time, g, opts.lon);
  const rec = await findRecord(meta.key, meta.year);
  if (!rec) die(`数据集里没有 ${meta.key} 这条记录。可能是年份文件不完整，或该日期超出覆盖范围。`);

  const out = render(rec, meta, opts);
  if (opts.out) {
    fs.writeFileSync(opts.out, out + '\n', 'utf8');
    console.log(`已写入 ${opts.out}（${out.length} 字符）`);
  } else {
    console.log(out);
  }
}

main().catch((e) => die(e?.stack || String(e)));

// 专业版查询内核：公历 → 真太阳时 → 唯一盘键 → 从切好的日块里取原文
// 算法与官方 query-offline.mjs 完全一致（真太阳时/晚子时次日/1582 改历）
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRO = path.join(HERE, '..', 'data-pro');

const cache = { calendar: null, eot: null, cities: null, chunks: new Map() };

function loadJson(name, fallback) {
  const p = path.join(PRO, name);
  if (!fs.existsSync(p)) return fallback;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function staticReady() {
  return ['calendar.json', 'eot.json'].every((f) => fs.existsSync(path.join(PRO, f)));
}

export function loadStatic() {
  if (!cache.calendar) cache.calendar = loadJson('calendar.json', {});
  if (!cache.eot) cache.eot = loadJson('eot.json', {});
  if (!cache.cities) cache.cities = loadJson('cities.json', []);
  return cache;
}

export function searchCity(q) {
  const { cities } = loadStatic();
  const s = String(q || '').trim().toLowerCase();
  if (!s) return [];
  const exact = [];
  const part = [];
  for (const c of cities) {
    const zh = (c.city || '').toLowerCase();
    const en = (c.cityEn || '').toLowerCase();
    if (zh === s || en === s) exact.push(c);
    else if (part.length < 20 && (zh.includes(s) || en.includes(s))) part.push(c);
  }
  return [...exact, ...part].slice(0, 20);
}

const isLeapAstro = (y) => (y < 1582 ? ((y % 4) + 4) % 4 === 0 : y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0));
const DIM = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const dimOf = (y, m) => (m === 2 ? (isLeapAstro(y) ? 29 : 28) : DIM[m]);

function shiftDate({ year, month, day }, delta) {
  let step = delta;
  while (step > 0) {
    day++;
    if (year === 1582 && month === 10 && day === 5) day = 15;
    if (day > dimOf(year, month)) { day = 1; if (++month > 12) { month = 1; year++; } }
    step--;
  }
  while (step < 0) {
    day--;
    if (year === 1582 && month === 10 && day === 14) day = 4;
    if (day < 1) { if (--month < 1) { month = 12; year--; } day = dimOf(year, month); }
    step++;
  }
  return { year, month, day };
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function fmtDate({ year, month, day }) {
  return `${year < 0 ? `-${pad(-year, 4)}` : pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

function fallbackEot(y, m, d) {
  const leap = isLeapAstro(y);
  let doy = d;
  for (let i = 1; i < m; i++) doy += dimOf(y, i);
  const gamma = ((2 * Math.PI) / (leap ? 366 : 365)) * (doy - 1);
  return 229.18 * (0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma) - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma));
}

const BRANCH_NAME = ['子时(23-01)', '丑时(01-03)', '寅时(03-05)', '卯时(05-07)', '辰时(07-09)', '巳时(09-11)', '午时(11-13)', '未时(13-15)', '申时(15-17)', '酉时(17-19)', '戌时(19-21)', '亥时(21-23)'];
const STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
const BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];

// 核心：把「钟表时间 + 经度 + 时区」换成官方唯一盘键
export function resolveKey({ date, time = '08:30', lon, utcOffsetMin = 480, gender = 'male', lateZishi = 'next-day' }) {
  const m = String(date).trim().match(/^(-?\d+)-(\d{1,2})-(\d{1,2})$/);
  if (!m) throw new Error(`日期格式应为 YYYY-MM-DD：${date}`);
  const d0 = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  if (d0.year < 1600 || d0.year > 2099) throw new Error(`专业版索引覆盖 1600–2099，超出范围：${date}`);
  const tm = String(time).match(/^(\d{1,2}):(\d{2})$/);
  if (!tm) throw new Error(`时刻格式应为 HH:MM：${time}`);
  const clockHour = Number(tm[1]);
  const clockMinute = Number(tm[2]);

  const { eot } = loadStatic();
  const mmdd = `${pad(d0.month)}-${pad(d0.day)}`;
  const eotMin = eot[mmdd] ?? fallbackEot(d0.year, d0.month, d0.day);

  const meridian = utcOffsetMin / 4;
  let deltaDeg = lon - meridian;
  if (deltaDeg > 180 || deltaDeg < -180) deltaDeg = (((deltaDeg + 180) % 360) + 360) % 360 - 180;
  const lonCorrMin = deltaDeg * 4;
  const totalCorrMin = lonCorrMin + eotMin;
  const rawMin = clockHour * 60 + clockMinute + totalCorrMin;
  const roundedSec = Math.round(rawMin * 60);
  const dayOffset0 = Math.floor(roundedSec / 86400);
  const secOfDay = ((roundedSec % 86400) + 86400) % 86400;
  const normMin = secOfDay / 60;
  const branch = normMin >= 1380 || normMin < 60 ? 0 : Math.floor((normMin - 60) / 120) + 1;

  let dayOffset = dayOffset0;
  const isLateZishi = branch === 0 && normMin >= 1380;
  if (dayOffset === 0 && isLateZishi) dayOffset = lateZishi === 'next-day' ? 1 : 0;
  else if (dayOffset < 0 && isLateZishi) dayOffset = lateZishi === 'next-day' ? dayOffset + 1 : dayOffset;

  const solarDate = shiftDate(d0, dayOffset);
  const solarStr = fmtDate(solarDate);
  const k = loadStatic().calendar[solarStr];
  if (!k) throw new Error(`日历索引里没有 ${solarStr}（索引覆盖 1600–2099，或日期非法）`);
  const [jz, lm, ld] = k.split('-').map(Number);
  const pseudoHour = Math.floor(secOfDay / 3600);
  return {
    key: `${k}-${branch}-${gender}`,
    jz, lm, ld, branch, gender,
    calendarKey: k,
    shardFile: `jiazi-${pad(jz)}-${shardPinyin(jz)}.jsonl.zst`,
    dayChunk: `${pad(lm)}-${pad(ld)}`,
    solarDate: solarStr,
    trueSolar: {
      dayOffset,
      hour: pseudoHour,
      minute: Math.floor((secOfDay % 3600) / 60),
      second: secOfDay % 60,
      text: `${pad(Math.floor(secOfDay / 3600))}:${pad(Math.floor((secOfDay % 3600) / 60))}:${pad(secOfDay % 60)}`,
      eotMin: +eotMin.toFixed(2),
      lonCorrMin: +lonCorrMin.toFixed(2),
      totalCorrMin: +totalCorrMin.toFixed(2),
      lateZishi,
      branchName: BRANCH_NAME[branch],
    },
    jzName: `${STEMS[jz % 10]}${BRANCHES[jz % 12]}`,
  };
}

// 甲子序号 → 分片名后缀（天干拼音 + 地支拼音，如 06 → gengwu）
const STEM_PY = ['jia', 'yi', 'bing', 'ding', 'wu', 'ji', 'geng', 'xin', 'ren', 'gui'];
const BRANCH_PY = ['zi', 'chou', 'yin', 'mao', 'chen', 'si', 'wu', 'wei', 'shen', 'you', 'xu', 'hai'];
function shardPinyin(jz) {
  return STEM_PY[jz % 10] + BRANCH_PY[jz % 12];
}

export function chunkPath(jz, dayChunk) {
  return path.join(PRO, 'chunks', `jiazi-${pad(jz)}`, `${dayChunk}.jsonl.zst`);
}

// 从一天的小块里挑出指定键的那条记录（Buffer 内查找，避免把 100MB 变成字符串）
export function readRecord({ jz, dayChunk, key }) {
  const p = chunkPath(jz, dayChunk);
  if (!fs.existsSync(p)) {
    return { ok: false, reason: `chunk-missing`, path: p, needShard: `jiazi-${pad(jz)}` };
  }
  let raw = cache.chunks.get(p);
  if (!raw) {
    cache.chunks.clear(); // 只缓存最近一块（约 100MB 原始），避免吃内存
    raw = zlib.zstdDecompressSync(fs.readFileSync(p));
    cache.chunks.set(p, raw);
  }
  const needle = Buffer.from(`"k":"${key}"`);
  const i = raw.indexOf(needle);
  if (i < 0) return { ok: false, reason: 'record-missing', path: p };
  let start = i;
  while (start > 0 && raw[start - 1] !== 0x0a) start--;
  let end = raw.indexOf(0x0a, i);
  if (end < 0) end = raw.length;
  const rec = JSON.parse(raw.subarray(start, end).toString('utf8'));
  return { ok: true, record: rec, chunkBytes: fs.statSync(p).size };
}

export function shardStatus() {
  const dir = path.join(PRO, 'chunks');
  const out = {};
  if (!fs.existsSync(path.join(PRO, 'chunks'))) return out;
  for (const name of fs.readdirSync(dir)) {
    // 只认目录：chunks 下混进 .DS_Store / .part 之类会让 readdir 直接抛 ENOTDIR，
    // 整个服务进程被未捕获异常带走（2026-12-23 实际发生过 ⇒ 预测台每小时停摆）
    if (name.startsWith('.') || !fs.statSync(path.join(dir, name)).isDirectory()) continue;
    const idx = path.join(PRO, 'index', `${name}.json`);
    const days = fs.existsSync(idx) ? JSON.parse(fs.readFileSync(idx, 'utf8')) : null;
    const files = fs.readdirSync(path.join(dir, name)).filter((f) => !f.startsWith('.'));
    let bytes = 0;
    for (const f of files) {
      const fp = path.join(dir, name, f);
      const st = fs.statSync(fp);
      if (st.isFile()) bytes += st.size;
    }
    out[name] = { chunks: files.length, bytes, records: days?.records ?? null, builtAt: days?.builtAt ?? null };
  }
  return out;
}

export function indexCoverage() {
  const raw = path.join(PRO, 'chunks');
  void raw;
  const cal = loadStatic().calendar;
  return Object.keys(cal).length;
}
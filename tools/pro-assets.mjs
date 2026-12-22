#!/usr/bin/env node
// 为「专业版」准备三个轻量索引（一次性生成，之后查询都是内存查表）：
//   data-pro/calendar.json  { "1990-05-05": "06-04-11" }     公历 → 甲子分片内的 月-日 键
//   data-pro/eot.json       { "05-05": -3.2 }                 均时差（分钟，按非闰年口径）
//   data-pro/cities.json    [{ city, cityEn, lon, utc, scope }] 35,050 个城市经纬度/时区
// 数据来源：final-edition 的 solar-to-universal-bc4713-ad2099.jsonl.zst 与 global-true-solar-time.jsonl.zst
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRO = path.join(HERE, '..', 'data-pro');
const CAL = process.argv[2] || path.join(PRO, 'solar-to-universal-bc4713-ad2099.jsonl.zst');
const TST = process.argv[3] || path.join(PRO, 'global-true-solar-time.jsonl.zst');
const FROM_YEAR = Number(process.env.PRO_FROM_YEAR || 1600); // 收录区间：1600–2099，够现代人用
const TO_YEAR = 2099;

function lines(file, long = false) {
  const args = ['-dc', '-q'];
  if (long) args.push('--long=27');
  const z = spawn('zstd', [...args, file], { stdio: ['ignore', 'pipe', 'ignore'] });
  const rl = readline.createInterface({ input: z.stdout, crlfDelay: Infinity });
  return { rl, done: () => { try { z.kill(); } catch {} } };
}

async function buildCalendar() {
  if (!fs.existsSync(CAL)) throw new Error(`缺少日历索引文件：${CAL}`);
  const map = {};
  const { rl, done } = lines(CAL, true);
  for await (const line of rl) {
    if (!line) continue;
    const s = line.match(/"s":"(\d{4}-\d{2}-\d{2})"/);
    if (!s) continue;
    const y = Number(s[1].slice(0, 4));
    if (y < FROM_YEAR || y > TO_YEAR) continue;
    const k = line.match(/"k":"([^"]+)"/);
    if (k) map[s[1]] = k[1];
  }
  done();
  const out = path.join(PRO, 'calendar.json');
  fs.writeFileSync(out, JSON.stringify(map));
  console.log(`✓ calendar.json：${Object.keys(map).length} 天（${FROM_YEAR}–${TO_YEAR}），${(fs.statSync(out).size / 1048576).toFixed(1)}MB`);
}

async function buildTst() {
  if (!fs.existsSync(TST)) throw new Error(`缺少真太阳时文件：${TST}`);
  const eot = {};
  const cities = [];
  const { rl, done } = lines(TST);
  for await (const line of rl) {
    if (!line) continue;
    if (line.includes('"type":"eot"')) {
      const o = JSON.parse(line);
      eot[o.mmdd] = o.equationOfTimeMinutesNonLeap ?? o.equationOfTimeMinutes;
    } else if (line.includes('"type":"location"')) {
      const o = JSON.parse(line);
      cities.push({ city: o.city, cityEn: o.cityEn, lon: o.lon, utc: o.utcOffsetMin, scope: o.scope });
    }
  }
  done();
  fs.writeFileSync(path.join(PRO, 'eot.json'), JSON.stringify(eot));
  fs.writeFileSync(path.join(PRO, 'cities.json'), JSON.stringify(cities));
  console.log(`✓ eot.json：${Object.keys(eot).length} 天；cities.json：${cities.length} 地`);
}

await buildCalendar();
await buildTst();
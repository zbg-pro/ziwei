import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { astro } from 'iztro';
import lunarPkg from 'lunar-javascript';
import { decodePan, timeQiGua } from 'iching-shifa';
import { compatible, fetchManifest, latestCompatible } from './tools/data-release.mjs';
import * as proQuery from './tools/pro-query.mjs';

const { Solar } = lunarPkg;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
// 数据目录：显式 ZIWEI_DATA > 仓库内 ./data > 同级的 ziwei-doushu/data
function pickDataDir() {
  if (process.env.ZIWEI_DATA) return process.env.ZIWEI_DATA;
  const cands = [path.join(HERE, 'data'), path.join(HERE, '..', 'ziwei-doushu', 'data')];
  const has = (d) => { try { return fs.readdirSync(d).some((f) => /^year-\d{4}\.jsonl\.zst$/.test(f)); } catch { return false; } };
  return cands.find(has) || cands[1];
}
const DATA_DIR = pickDataDir();
const PORT = Number(process.env.PORT || 8787);
// zstd 可执行文件：Windows 便携包或没装进 PATH 时，用 ZSTD=路径 指定
const ZSTD_BIN = process.env.ZSTD || 'zstd';

const TOPICS = [
  ['overview', '命格总览'], ['personality', '性格特质'], ['love', '感情婚姻'],
  ['career', '事业职业'], ['wealth', '财富运势'], ['health', '健康状况'],
  ['family', '兄弟合伙'], ['children', '子女缘分'], ['move', '迁移外出'],
  ['friends', '人际贵人'], ['home', '田宅不动产'], ['spirit', '精神福德'],
  ['parents', '父母长辈'],
];
const BRANCH = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const GAN_WX = { 甲: '木', 乙: '木', 丙: '火', 丁: '火', 戊: '土', 己: '土', 庚: '金', 辛: '金', 壬: '水', 癸: '水' };
const ZHI_WX = { 子: '水', 丑: '土', 寅: '木', 卯: '木', 辰: '土', 巳: '火', 午: '火', 未: '土', 申: '金', 酉: '金', 戌: '土', 亥: '水' };

const cache = new Map();

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function j(res, obj) { return send(res, 200, JSON.stringify(obj)); }

function isValidYmd(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function pad2(n) { return String(n).padStart(2, '0'); }

// 钟表 -> 数据集口径：时辰序号 floor((h+1)/2)%12；23 点按次日早子时
function toDatasetKey(y, m, d, h, gender) {
  let yy = y, mm = m, dd = d;
  let idx = Math.floor((h + 1) / 2) % 12;
  if (h === 23) {
    const nd = new Date(Date.UTC(y, m - 1, d + 1));
    yy = nd.getUTCFullYear(); mm = nd.getUTCMonth() + 1; dd = nd.getUTCDate();
    idx = 0;
  }
  const key = `${yy}-${pad2(mm)}-${pad2(dd)}-${idx}-${gender}`;
  return { key, year: yy };
}

const DISK_CACHE = path.join(DATA_DIR, '.cache');
function diskCachePath(key) { return path.join(DISK_CACHE, `${key}.json`); }
function readDiskCache(key) {
  try {
    const f = diskCachePath(key);
    if (!fs.existsSync(f)) return null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch { return null; }
}
function writeDiskCache(key, rec) {
  try {
    fs.mkdirSync(DISK_CACHE, { recursive: true });
    fs.writeFileSync(diskCachePath(key), JSON.stringify(rec));
  } catch {}
}

function lookupDataset(key, year) {
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  const disk = readDiskCache(key);
  if (disk) {
    cache.set(key, disk);
    return Promise.resolve(disk);
  }
  const file = path.join(DATA_DIR, `year-${year}.jsonl.zst`);
  if (!fs.existsSync(file)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(ZSTD_BIN, ['-dc', '--long=27', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    const needle = `"k":"${key}"`;
    let buf = '';
    let done = false;
    const finish = (rec) => {
      if (done) return;
      done = true;
      if (rec && cache.size > 120) cache.clear();
      if (rec) { cache.set(key, rec); writeDiskCache(key, rec); }
      try { child.kill('SIGTERM'); } catch {}
      resolve(rec);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      if (done) return;
      buf += c;
      const nl = buf.lastIndexOf('\n');
      if (nl < 0) return;
      const block = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const hit = block.split('\n').find((l) => l.includes(needle));
      if (hit) {
        let rec = null;
        try { rec = JSON.parse(hit); } catch {}
        finish(rec);
      }
    });
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
  });
}


// ---------- 八字：旺衰 / 喜用 / 神煞 ----------
const HIDE_WEIGHTS = { 本: 1.0, 中: 0.4, 余: 0.2 };
const PILLAR_W = { 年: { gan: 1.0, zhi: 1.5 }, 月: { gan: 1.0, zhi: 3.0 }, 日: { gan: 1.0, zhi: 2.0 }, 时: { gan: 1.0, zhi: 1.5 } };
const HIDE_RATIO = { 木: { 甲: 1, 乙: 0.6, 丙: 0.3 }, 火: { 丙: 1, 丁: 0.6, 戊: 0.3 },
  土: { 戊: 1, 己: 0.6, 庚: 0.3 }, 金: { 庚: 1, 辛: 0.6, 壬: 0.3 }, 水: { 壬: 1, 癸: 0.6, 甲: 0.3 } };

const SHENSHA = {
  tianyi: { 甲: '丑未', 戊: '丑未', 庚: '丑未', 乙: '子申', 己: '子申', 丙: '亥酉', 丁: '亥酉', 壬: '巳卯', 癸: '巳卯', 辛: '午寅' },
  wenchang: { 甲: '巳', 乙: '午', 丙: '申', 戊: '申', 丁: '酉', 己: '酉', 庚: '亥', 辛: '子', 壬: '寅', 癸: '卯' },
  yangren: { 甲: '卯', 乙: '寅', 丙: '午', 戊: '午', 丁: '巳', 己: '巳', 庚: '酉', 辛: '申', 壬: '子', 癸: '亥' },
  lu: { 甲: '寅', 乙: '卯', 丙: '巳', 戊: '巳', 丁: '午', 己: '午', 庚: '申', 辛: '酉', 壬: '亥', 癸: '子' },
};
const TRIPLE_ZHI = { 申子辰: { 桃花: '酉', 驿马: '寅', 华盖: '辰' }, 寅午戌: { 桃花: '卯', 驿马: '申', 华盖: '戌' },
  巳酉丑: { 桃花: '午', 驿马: '亥', 华盖: '丑' }, 亥卯未: { 桃花: '子', 驿马: '巳', 华盖: '未' } };
const SS_GROUP = { 比肩: '比', 劫财: '比', 正印: '印', 偏印: '印', 食神: '食', 伤官: '食',
  正财: '财', 偏财: '财', 正官: '官', 七杀: '官' };
const WX_DIR = { 木: '东方', 火: '南方', 土: '中/西南', 金: '西方', 水: '北方' };
const WX_COLOR = { 木: '青绿', 火: '红紫', 土: '黄褐', 金: '白金', 水: '黑蓝' };
const WX_LIFE = {
  木: '多接触植物、书籍、木器，向东方发展，作息宜舒展',
  火: '多晒太阳、动起来、做表达型的事，向南方发展，忌熬夜',
  土: '重落地与积累，房产、土地、仓储类得利，忌频繁搬家',
  金: '做 precision 类的活（财务、法务、机械、审计），向西方发展，忌犹豫',
  水: '做流动、沟通、贸易类的事，向北方发展，忌久坐',
};

function calcStrength(ec, pillars) {
  const wx = { 木: 0, 火: 0, 土: 0, 金: 0, 水: 0 };
  const spots = [['年', ec.getYearGan(), ec.getYearZhi(), ec.getYearHideGan()],
                 ['月', ec.getMonthGan(), ec.getMonthZhi(), ec.getMonthHideGan()],
                 ['日', ec.getDayGan(), ec.getDayZhi(), ec.getDayHideGan()],
                 ['时', ec.getTimeGan(), ec.getTimeZhi(), ec.getTimeHideGan()]];
  for (const [pos, gan, zhi, hide] of spots) {
    wx[GAN_WX[gan]] += PILLAR_W[pos].gan;
    const w = PILLAR_W[pos].zhi;
    const hs = hide || [];
    hs.forEach((g, i) => {
      const ratio = (HIDE_RATIO[ZHI_WX[zhi]] && HIDE_RATIO[ZHI_WX[zhi]][g]) || (i === 0 ? 1 : i === 1 ? 0.6 : 0.3);
      wx[GAN_WX[g]] += w * ratio;
    });
    if (!hs.length) wx[ZHI_WX[zhi]] += w;
  }
  const dm = GAN_WX[ec.getDayGan()];
  const shengMe = Object.keys(WX_SHENG).find((k) => WX_SHENG[k] === dm) || dm;
  const same = wx[dm] + wx[shengMe];
  const total = Object.values(wx).reduce((a, b) => a + b, 0);
  const ratio = total ? same / total : 0;
  const level = ratio >= 0.55 ? '身强' : ratio <= 0.42 ? '身弱' : '中和';
  // 月令得令判断
  const monthWx = ZHI_WX[ec.getMonthZhi()];
  const deLing = monthWx === dm ? '得令（月支同我，气旺）' : WX_SHENG[monthWx] === dm ? '得令（月支生我）' : WX_KE[monthWx] === dm ? '失令（月支克我）' : dm === WX_SHENG[monthWx] ? '失令（我生月支，泄气）' : '失令（我克月支，耗力）';
  return { wx, ratio, level, same, total, deLing, dm, shengMe };
}

function calcYongShen(st) {
  const { dm, shengMe, level } = st;
  const woSheng = WX_SHENG[dm];
  const woKe = WX_KE[dm];
  const keMe = Object.keys(WX_KE).find((k) => WX_KE[k] === dm);
  if (level === '身强') {
    return { yong: [woSheng, woKe], ji: [dm, shengMe], why: `日主${dm}偏强，宜泄不宜再扶：用${woSheng}（我生，泄秀）、${woKe}（我克，耗力），忌再加${dm}${shengMe}。` };
  }
  if (level === '身弱') {
    return { yong: [shengMe, dm], ji: [keMe, woKe], why: `日主${dm}偏弱，宜扶不宜再耗：用${shengMe}（生我）、${dm}（同我），忌${keMe}（克我）与${woKe}（耗我）。` };
  }
  return { yong: [woSheng, shengMe], ji: [keMe], why: `日主${dm}中和，喜通关与顺生：以${woSheng}泄、${shengMe}养为主，最忌${keMe}过重。` };
}

function calcShenSha(ec) {
  const dayGan = ec.getDayGan();
  const zhis = [ec.getYearZhi(), ec.getMonthZhi(), ec.getDayZhi(), ec.getTimeZhi()];
  const posName = ['年支', '月支', '日支', '时支'];
  const out = [];
  const push = (name, zhi, tip) => {
    const i = zhis.indexOf(zhi);
    if (i >= 0) out.push({ name, zhi, pos: posName[i], tip });
  };
  const ty = SHENSHA.tianyi[dayGan] || '';
  for (const z of ty) push('天乙贵人', z, '最有力的解厄之神：遇难有人拉一把，也主一生少大凶');
  push('文昌', SHENSHA.wenchang[dayGan], '主读书、文书、考试与表达，利学历与写作');
  push('羊刃', SHENSHA.yangren[dayGan], '主刚烈、执行力强，也主刀伤手术与冲动，宜有制');
  push('禄神', SHENSHA.lu[dayGan], '主自立、有饭吃，靠本事吃饭的底子');
  const base = [ec.getYearZhi(), ec.getDayZhi()];
  for (const b of base) {
    const triple = Object.keys(TRIPLE_ZHI).find((k) => k.includes(b));
    if (!triple) continue;
    const t = TRIPLE_ZHI[triple];
    push('桃花', t.桃花, '主人缘与异性缘，也主审美；太多则易生是非');
    push('驿马', t.驿马, '主走动、外派、异地发展与出行');
    push('华盖', t.华盖, '主孤高、宗教哲学与艺术，喜静不喜闹');
  }
  // 去重（同名同支）
  const seen = new Set();
  return out.filter((x) => { const k = x.name + x.zhi; if (seen.has(k)) return false; seen.add(k); return true; });
}


// ---------- 八字：月令取格 ----------
const GE_NAME = {
  正官: '正官格', 七杀: '七杀格', 正财: '正财格', 偏财: '偏财格',
  食神: '食神格', 伤官: '伤官格', 正印: '正印格', 偏印: '偏印格',
  比肩: '建禄格', 劫财: '阳刃格',
};
const GE_NOTE = {
  正官格: '重规矩、适合体制或大机构，最怕伤官见官（顶撞上级、惹是非）。',
  七杀格: '压力型人格，扛得住硬局面，适合竞争、执法、技术攻坚，最忌无制。',
  正财格: '务实求稳，钱靠积累，适合财务、实业、经营，忌投机。',
  偏财格: '会抓机会、善交际，适合生意与人脉型工作，忌大起大落。',
  食神格: '有口福、有才艺、性子缓，适合内容、餐饮、教育、手艺，忌懒散。',
  伤官格: '聪明外露、不喜拘束，适合技术、创作、表达，最忌顶撞与口舌。',
  正印格: '靠学问与资历吃饭，适合教育、研究、公文、医护，忌依赖。',
  偏印格: '思维偏门、直觉强，适合技术、玄学、设计，忌孤僻。',
  建禄格: '自立型，靠自己本事吃饭，适合单干或专业岗，忌合伙不清。',
  阳刃格: '刚烈果断、执行力猛，适合军警、竞技、创业，忌冲动与刀伤。',
};
const ZHUAN_WANG = { 木: '曲直格', 火: '炎上格', 土: '稼穑格', 金: '从革格', 水: '润下格' };

function calcGeJu(pillars, strength) {
  const dayGan = pillars[2].gan;
  const monthHide = (pillars[1].hide || []);
  const otherGans = [pillars[0].gan, pillars[1].gan, pillars[3].gan];
  const tou = monthHide.filter((h) => otherGans.includes(h.gan));

  // 极旺 / 极弱先判特殊格
  if (strength.ratio >= 0.82) {
    return { name: ZHUAN_WANG[strength.dm] || '专旺格', basis: `同党占比 ${Math.round(strength.ratio * 100)}%，日主${strength.dm}之气聚而不散`, note: '专旺格宜顺不宜逆：喜同类与生我，最忌官杀来克，一克就破格。' };
  }
  if (strength.ratio <= 0.16) {
    const cai = strength.wx[Object.keys(WX_KE).find((k) => WX_KE[strength.dm] === k)] || 0;
    const guan = strength.wx[Object.keys(WX_KE).find((k) => WX_KE[k] === strength.dm)] || 0;
    const isCai = cai >= guan;
    return { name: isCai ? '从财格' : '从杀格', basis: `同党占比仅 ${Math.round(strength.ratio * 100)}%，日主无根可立`, note: isCai ? '从财格顺着财走：喜财与食伤生财，忌比劫帮身、忌印比夺食。' : '从杀格顺从强势：喜官杀与财，最忌比劫帮身与印来化杀，一帮就破格。' };
  }

  const pick = tou.length ? tou[0] : (monthHide[0] || null);
  let ss = pick ? pick.shishen : '';
  if (ss === '比肩' && pillars[1].zhi !== SHENSHA.lu[dayGan]) ss = '比肩';
  if (ss === '劫财' && pillars[1].zhi !== SHENSHA.yangren[dayGan]) ss = '劫财';
  if (ss === '比肩' && pillars[1].zhi === SHENSHA.lu[dayGan]) ss = '比肩';
  if (ss === '劫财' && pillars[1].zhi === SHENSHA.yangren[dayGan]) ss = '劫财';
  const ge = (ss === '比肩' && pillars[1].zhi === SHENSHA.lu[dayGan]) ? '建禄格'
    : (ss === '劫财' && pillars[1].zhi === SHENSHA.yangren[dayGan]) ? '阳刃格'
    : (GE_NAME[ss] && !['建禄格', '阳刃格'].includes(GE_NAME[ss])) ? GE_NAME[ss]
    : (ss === '比肩' || ss === '劫财') ? '月劫格' : '';
  if (!ge) return { name: '普通格局', basis: `月令${pillars[1].zhi}，藏干${monthHide.map((h) => h.gan).join('、') || '无'}，未成专格`, note: '无典型格，按旺衰与用神取用即可，不必强套格名。' };
  const transparent = tou.length > 0;
  return {
    name: ge,
    basis: `月令${pillars[1].zhi}，藏干 ${pick.gan}（${ss}）${transparent ? '透出天干' : '未透干，以本气论'}`,
    note: (GE_NOTE[ge] || '') + (transparent ? '' : '（藏而不透，力量偏弱，需运来引发才显）'),
    yongHint: ge.includes('官') || ge.includes('杀') ? '格中官杀为主，用神多取财与印：财生官、印护身。'
      : ge.includes('财') ? '格中财为主，用神取食伤生财或比劫担财。'
      : ge.includes('印') ? '格中印为主，用神取财破印或官杀生印。'
      : '格中食伤为主，用神取财（食伤生财）或印制伤。',
  };
}

function buildBazi(y, m, d, h, mi, gender) {
  const ec = Solar.fromYmdHms(y, m, d, h, mi, 0).getLunar().getEightChar();
  const mk = (label, gan, zhi, hide, ssGan, ssZhi, nayin) => ({
    label,
    gan, zhi,
    ganWx: GAN_WX[gan],
    zhiWx: ZHI_WX[zhi],
    hide: (hide || []).map((g, i) => ({ gan: g, wx: GAN_WX[g], shishen: (ssZhi || [])[i] || '' })),
    shishen: ssGan || '',
    nayin: nayin || '',
  });
  const pillars = [
    mk('年柱', ec.getYearGan(), ec.getYearZhi(), ec.getYearHideGan(), ec.getYearShiShenGan(), ec.getYearShiShenZhi(), ec.getYearNaYin()),
    mk('月柱', ec.getMonthGan(), ec.getMonthZhi(), ec.getMonthHideGan(), ec.getMonthShiShenGan(), ec.getMonthShiShenZhi(), ec.getMonthNaYin()),
    mk('日柱', ec.getDayGan(), ec.getDayZhi(), ec.getDayHideGan(), '', ec.getDayShiShenZhi(), ec.getDayNaYin()),
    mk('时柱', ec.getTimeGan(), ec.getTimeZhi(), ec.getTimeHideGan(), ec.getTimeShiShenGan(), ec.getTimeShiShenZhi(), ec.getTimeNaYin()),
  ];
  const wuxing = { 木: 0, 火: 0, 土: 0, 金: 0, 水: 0 };
  for (const p of pillars) { wuxing[p.ganWx]++; wuxing[p.zhiWx]++; }

  let yun = null;
  try {
    const v = ec.getYun(gender === 'male' ? 1 : 0);
    const start = { year: v.getStartYear(), month: v.getStartMonth(), day: v.getStartDay() };
    const list = v.getDaYun().filter((d) => d.getGanZhi() && d.getGanZhi() !== '');
    const nowYear = new Date().getFullYear();
    const dayun = list.map((d, i) => {
      const years = (d.getLiuNian() || []).map((l) => ({ year: l.getYear(), gz: l.getGanZhi() }));
      return {
        index: i,
        ganZhi: d.getGanZhi(),
        startYear: d.getStartYear(),
        startAge: d.getStartAge(),
        endAge: d.getEndAge ? d.getEndAge() : undefined,
        liunian: years,
        current: nowYear >= d.getStartYear() && nowYear < d.getStartYear() + 10,
      };
    });
    yun = { start, forward: v.isForward ? v.isForward() : undefined, dayun };
  } catch (e) { yun = { error: String(e.message || e) }; }
  let strength = null, yong = null, geju = null, shensha = [], extra = null;
  try {
    strength = calcStrength(ec, pillars);
    yong = calcYongShen(strength);
    geju = calcGeJu(pillars, strength);
    shensha = calcShenSha(ec);
    const yunStart = yun && yun.start ? yun.start : null;
    extra = {
      taiYuan: ec.getTaiYuan(), mingGong: ec.getMingGong(), shenGong: ec.getShenGong(),
      dayXunKong: ec.getDayXunKong ? ec.getDayXunKong() : '',
      yearXunKong: ec.getYearXunKong ? ec.getYearXunKong() : '',
      startAt: yunStart ? `${yunStart.year} 年 ${yunStart.month} 个月 ${yunStart.day} 天` : '',
    };
  } catch (e) { extra = { error: String(e.message || e) }; }

  return {
    pillars,
    dayMaster: { gan: ec.getDayGan(), wx: GAN_WX[ec.getDayGan()] },
    wuxing, yun, strength, yong, geju, shensha, extra,
  };
}

// ---------- 白话版：三分钟看懂 ----------
const STAR_PERSONA = {
  紫微: '要面子、要当主角，扛得住事但受不了被小看',
  天机: '脑子快、想得多，点子多但容易变来变去',
  太阳: '热心、爱表现，愿意为别人出头，也容易把自己烧空',
  武曲: '务实、认钱认结果，话少但说一句算一句',
  天同: '随和、会享受，怕压力，福气在“不强求”上',
  廉贞: '精明、有底线，扛得住压力，情绪一起来也伤人',
  天府: '稳、会经营，重安全感，不太愿意冒险',
  太阴: '细腻、内敛，情绪藏在心里，需要被看见',
  贪狼: '才艺多、欲望强、会来事，容易贪多嚼不烂',
  巨门: '嘴上功夫好，善辨也易生是非，靠嘴吃饭最稳',
  天相: '温和、重体面，会协调，但容易被别人牵着走',
  天梁: '老成、爱照顾人，也爱管事说教',
  七杀: '敢冲敢闯，耐不住束缚，赢也快、伤也快',
  破军: '破旧立新，行动力强，人生变化多，坐不住',
};
const STAR_CAREER = {
  紫微: '管理、体制内、需要拍板的位置', 天机: '策划、参谋、技术、顾问',
  太阳: '教育、传媒、公共服务、对外窗口', 武曲: '金融、财务、实业、机械',
  天同: '服务、生活类、节奏稳定的岗', 廉贞: '纪律、法务、技术、审计',
  天府: '财务、资源管理、运营', 太阴: '财务、设计、文化、偏女性向行业',
  贪狼: '销售、娱乐、公关、多线并行', 巨门: '销售、律师、教师、播音',
  天相: '行政、协调、秘书、对接类', 天梁: '顾问、医疗、教育、监督管理',
  七杀: '创业、军警、竞争性强的行业', 破军: '创业、改造型、工程与开拓',
};
const STAR_LOVE = {
  紫微: '对方性强、要尊重，你也不会低头', 天机: '对方聪明、变化多，你要给空间',
  太阳: '对方热心爱出头，容易把关系做成“照顾”', 武曲: '对方务实、少浪漫，靠一起做事建立感情',
  天同: '对方温和顾家，关系舒服但推进慢', 廉贞: '对方有原则也爱较劲，说清楚边界最要紧',
  天府: '对方稳、会过日子，重实际安排', 太阴: '对方细腻敏感，需要被哄',
  贪狼: '对方有趣、社交广，也要留意桃花', 巨门: '容易拌嘴，吵架的方式比内容更关键',
  天相: '对方体贴、重体面，但决策上易犹豫', 天梁: '对方偏年长感、照顾型，也可能爱管你',
  七杀: '对方强势独立，关系里硬碰硬要少', 破军: '关系波动大，常因变化而重来',
};

function palaceMajor(palaces, name) {
  const p = palaces.find((x) => x.name === name);
  if (!p) return { name: '', stars: [] };
  return { name: p.name, stars: (p.majorStars || p.major || []).map((x) => x.name) };
}

function buildPlain(palaces, bazi) {
  const lines = [];
  const ming = palaceMajor(palaces, '命宫');
  const career = palaceMajor(palaces, '官禄');
  const love = palaceMajor(palaces, '夫妻');
  const wealth = palaceMajor(palaces, '财帛');

  if (ming.stars.length) {
    const k = ming.stars[0];
    lines.push({ title: '你是个什么样的人', text: `命宫${k}——${STAR_PERSONA[k] || '主星特质明显'}。这一条是你最底层的底色，遇到事第一反应都从这里出发。` });
  } else {
    lines.push({ title: '你是个什么样的人', text: '命宫无主星（空宫），性格更受对宫与身宫影响，通常适应力强、随环境变形，也更容易受身边人带动，环境和圈子对你格外重要。' });
  }

  const ck = career.stars[0];
  lines.push({
    title: '做什么最顺',
    text: ck
      ? `官禄宫${ck}，适合${STAR_CAREER[ck] || '专业型工作'}。财帛宫${wealth.stars[0] || '无主星'}${wealth.stars[0] ? '，钱主要从这个方向来' : '（空宫），财路多借对宫，靠合作与流动' }。`
      : `官禄宫空宫，适合跟着人做、做执行与配合，靠团队而不是单打独斗。财帛宫${wealth.stars[0] || '空宫'}。`,
  });

  const lk = love.stars[0];
  lines.push({
    title: '感情里会怎样',
    text: lk ? `夫妻宫${lk}——${STAR_LOVE[lk] || '关系走向由对方主导' }。` : '夫妻宫空宫，感情上更容易“被动遇到”，也更容易被对方的性格带走，选人比努力更重要。',
  });

  if (bazi && bazi.yong && bazi.strength) {
    const y = bazi.yong.yong || [];
    const j = bazi.yong.ji || [];
    lines.push({
      title: '日常怎么调',
      text: `八字日主${bazi.strength.dm}，${bazi.strength.level}（同党占 ${Math.round((bazi.strength.ratio || 0) * 100)}%）。喜用${y.join('、')}，忌${j.join('、')}。可操作的三件事：${(WX_LIFE[y[0]] || '')}；穿衣与办公环境多用${(WX_COLOR[y[0]] || '')}系；少把时间花在${j.join('、')}属性过重的方向（${j.map((x) => WX_DIR[x] || '').filter(Boolean).join('、')}）上。`,
    });
  }

  lines.push({ title: '这份报告怎么用', text: '上面四条是规则化提炼，不是命定结论。把它当“性格说明书 + 用神补丁”：性格部分用来理解自己，用神部分用来安排作息、方位、颜色与用力方向。具体年份起伏看「运限」页，具体一件事的吉凶看「六爻」。' });
  return lines;
}

async function handleChart(body) {
  const { date, time, gender } = body;
  const dm = String(date).match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!dm) throw new Error('日期格式应为 YYYY-MM-DD');
  let y = +dm[1], m = +dm[2], d = +dm[3];
  if (!isValidYmd(y, m, d)) throw new Error('该日期不存在');
  if (y < 1900 || y > 2100) throw new Error('目前支持 1900–2100 年');

  const tm = String(time || '').match(/(\d{1,2}):(\d{2})/);
  if (!tm) throw new Error('时间格式应为 HH:MM');
  let h = +tm[1], mi = +tm[2];
  if (h > 23 || mi > 59) throw new Error('时间不合法');
  const g = gender === 'male' ? 'male' : 'female';

  // 真太阳时：按经度平移（每度 4 分钟）
  const lon = body.lon === '' || body.lon == null ? null : Number(body.lon);
  let note = [];
  let adjY = y, adjM = m, adjD = d, adjH = h, adjMi = mi;
  if (Number.isFinite(lon) && body.trueSolar !== false) {
    const shift = Math.round((lon - 120) * 4);
    const t = new Date(Date.UTC(y, m - 1, d, h, mi) + shift * 60000);
    adjY = t.getUTCFullYear(); adjM = t.getUTCMonth() + 1; adjD = t.getUTCDate();
    adjH = t.getUTCHours(); adjMi = t.getUTCMinutes();
    note.push(`真太阳时：经度 ${lon}°E，平移 ${shift >= 0 ? '+' : ''}${shift} 分钟 → ${pad2(adjH)}:${pad2(adjMi)}${adjD !== d ? '（跨日）' : ''}`);
  }

  // 紫微：时辰序号 0-11；23 点按换日开关
  let zY = adjY, zM = adjM, zD = adjD, ti;
  const lateZishi = body.lateZishi !== false;
  if (adjH === 23 && lateZishi) {
    const nd = new Date(Date.UTC(adjY, adjM - 1, adjD + 1));
    zY = nd.getUTCFullYear(); zM = nd.getUTCMonth() + 1; zD = nd.getUTCDate();
    ti = 0;
    note.push('23:00 后按次日早子时排盘（晚子时换日）');
  } else if (adjH === 23) {
    ti = 12;
    note.push('23:00 后不换日，按当晚子时排盘');
  } else {
    ti = Math.floor((adjH + 1) / 2) % 12;
  }

  const chart = astro.bySolar(`${zY}-${pad2(zM)}-${pad2(zD)}`, ti, g === 'male' ? '男' : '女', true, 'zh-CN');
  const palaces = chart.palaces.map((p) => ({
    name: p.name,
    stem: p.heavenlyStem,
    branch: p.earthlyBranch,
    isBody: p.isBodyPalace,
    isOriginal: p.isOriginalPalace,
    major: (p.majorStars || []).map((s) => ({ name: s.name, brightness: s.brightness, mutagen: s.mutagen })),
    minor: (p.minorStars || []).map((s) => ({ name: s.name, brightness: s.brightness, mutagen: s.mutagen })),
    adj: (p.adjectiveStars || []).map((s) => s.name),
    changsheng: p.changsheng12,
    decadal: p.decadal,
    ages: p.ages,
  }));

  const bazi = buildBazi(adjY, adjM, adjD, adjH, adjMi, g);

  // 当前流年四化
  let liunian = null;
  try {
    const hs = chart.horoscope(new Date().getFullYear() + '-01-01');
    liunian = { year: new Date().getFullYear(), ganZhi: hs.yearly.ganZhi ?? null, mutagen: hs.yearly.mutagen, palace: hs.yearly.name };
  } catch {}

  const dk = toDatasetKey(adjY, adjM, adjD, adjH, g);
  let reading = null;
  // 不写死年份范围：装了哪年就能读哪年，文件不存在时 lookupDataset 直接返回 null
  if (!body.noReading) {
    const rec = await lookupDataset(dk.key, dk.year);
    if (rec) {
      reading = {
        key: dk.key,
        soulMain: rec.ms || null,
        dims: TOPICS.map(([k, label]) => ({ key: k, label, chars: rec.t?.[k] ?? 0, text: rec.c?.[k] ?? '' })).filter((x) => x.text),
      };
    }
  }

  let yunxian = null;
  try {
    const ty = Number(body.year) || new Date().getFullYear();
    yunxian = buildYunxian(chart, ty, adjY, reading, { month: body.month, day: body.day, hour: body.hour, birthY: adjY, birthM: adjM, birthD: adjD, birthH: adjH, birthMi: adjMi });
  } catch (e) { yunxian = { error: String(e.message || e) }; }

  return {
    input: { date, time, gender: g, lon, trueSolar: body.trueSolar !== false, lateZishi, year: Number(body.year) || new Date().getFullYear() },
    adjusted: { y: adjY, m: adjM, d: adjD, h: adjH, mi: adjMi, changed: adjY !== y || adjM !== m || adjD !== d || adjH !== h || adjMi !== mi },
    notes: note,
    chartBasic: {
      solarDate: chart.solarDate,
      lunarDate: chart.lunarDate,
      chineseDate: chart.chineseDate,
      time: chart.time,
      timeRange: chart.timeRange,
      zodiac: chart.zodiac,
      sign: chart.sign,
      fiveElementsClass: chart.fiveElementsClass,
      soul: chart.soul,
      body: chart.body,
      soulBranch: chart.earthlyBranchOfSoulPalace,
      bodyBranch: chart.earthlyBranchOfBodyPalace,
    },
    palaces,
    bazi,
    liunian,
    reading,
    yunxian,
    plain: buildPlain(palaces, bazi),
    patterns: buildPatterns(chart),
    datasetKey: dk.key,
  };
}



/* ================= 格局识别（命宫 + 三方四正 + 夹宫） ================= */
const TRIAD_OFFSET = { 命宫: 0, 财帛: 0, 官禄: 0, 迁移: 0 }; // 用宫名定位
const SRC_BOOK = '《紫微斗数全书》罗洪先编（明刊本）';
const SRC_SUI = '《骨髓赋》';

function starNames(p) {
  return [...(p.majorStars || []), ...(p.minorStars || [])].map((x) => x.name);
}
function allStars(p) { return [...(p.majorStars || []), ...(p.minorStars || [])]; }
function majorNames(p) { return (p.majorStars || []).map((x) => x.name); }
function hasStar(p, ...names) { const s = starNames(p); return names.every((n) => s.includes(n)); }
function anyStar(p, names) { const s = starNames(p); return names.some((n) => s.includes(n)); }
function mutagensOf(list) {
  return list.flatMap((p) => allStars(p).filter((x) => x.mutagen).map((x) => ({ mut: x.mutagen, star: x.name })));
}

function buildPatterns(chart) {
  const ming = chart.palaces.find((p) => p.name === '命宫');
  if (!ming) return [];
  const byName = (n) => chart.palaces.find((p) => p.name === n);
  const triad = ['命宫', '财帛', '官禄', '迁移'].map(byName).filter(Boolean);
  const i = chart.palaces.indexOf(ming);
  const left = chart.palaces[(i + 11) % 12];
  const right = chart.palaces[(i + 1) % 12];
  const tri = (n) => triad.some((p) => anyStar(p, [n]));
  const triAll = (names) => names.every((n) => tri(n));
  const triMut = mutagensOf(triad);
  const hasMut = (m) => triMut.some((x) => x.mut === m);

  const out = [];
  const add = (name, level, desc, source, palaces = ['命宫']) => out.push({ name, level, desc, source, palaces });

  // —— 上格 ——
  if (hasStar(ming, '紫微') && (hasStar(triad[0], '左辅', '右弼') || anyStar(ming, ['左辅', '右弼']) || anyStar(ming, ['天魁', '天钺'])))
    add('君臣庆会', 'excellent', '紫微坐命，辅弼或魁钺来会，主有助力、能成事，属于贵格。', SRC_SUI);

  if (hasStar(ming, '紫微', '天府'))
    add('紫府同宫', 'excellent', '紫微天府同守命宫（寅申），主厚重、稳而能守成，财官两旺之象。', SRC_BOOK);

  if (triAll(['紫微', '天府']))
    add('紫府朝垣', 'good', '紫微、天府会照命宫三方，主格局方正、有担当，得贵人与资源。', SRC_BOOK);

  if (triAll(['天府', '天相']))
    add('府相朝垣', 'excellent', '天府天相会命，主衣食丰足、处事圆融，近贵得助。', SRC_SUI);

  if (triAll(['太阳', '天梁', '文昌']) && (tri('禄存') || hasMut('禄')))
    add('阳梁昌禄', 'excellent', '太阳、天梁、文昌会命，再得禄存或化禄，主考试文书之利，宜公职、教职、专业资格。', SRC_BOOK);

  if (anyStar(ming, ['火星', '铃星']) && hasStar(ming, '贪狼'))
    add('火贪铃贪', 'good', '火星或铃星与贪狼同宫，主突发之机，成事快、起伏大，宜抓一次跳跃式机会。', SRC_BOOK);

  if (hasStar(ming, '武曲', '贪狼'))
    add('武贪同行', 'good', '武曲贪狼同守命宫（丑未），主早年辛苦、三十后发，属晚成之格。', SRC_SUI);

  if (triAll(['七杀', '破军', '贪狼']))
    add('杀破狼', 'neutral', '七杀破军贪狼会命，主动荡变化，人生节奏快，宜在变动中取势。', SRC_BOOK);

  if (triAll(['天机', '太阴', '天同', '天梁']))
    add('机月同梁', 'good', '机月同梁会命，主稳、宜幕僚与专业岗位，擅长在体制内积累。', SRC_BOOK);

  if (hasStar(ming, '廉贞', '天相'))
    add('廉相', 'good', '廉贞天相同守命宫，主有分寸、能协调，宜公关、法务、管理。', SRC_BOOK);

  if (hasStar(ming, '武曲', '七杀'))
    add('武杀', 'neutral', '武曲七杀同宫，主刚决、执行力强，也易孤军奋战。', SRC_BOOK);

  if (hasStar(ming, '天同', '天梁'))
    add('同梁', 'good', '天同天梁同宫，主福荫、心态松弛，宜服务、医疗、顾问类。', SRC_BOOK);

  if (hasStar(ming, '太阳', '太阴'))
    add('日月同宫', 'neutral', '太阳太阴同守命宫（丑未），主内外兼顾，也易事事分心。', SRC_BOOK);

  if ((anyStar(left, ['太阳']) && anyStar(right, ['太阴'])) || (anyStar(left, ['太阴']) && anyStar(right, ['太阳'])))
    add('日月夹命', 'good', '太阳太阴夹命宫，主得长辈提携、有照拂之力。', SRC_SUI);

  if (hasStar(ming, '巨门', '太阳'))
    add('巨日同宫', 'good', '巨门太阳同宫（寅申），主口才与名声，宜以口、以文立身。', SRC_BOOK);

  if ((ming.earthlyBranch === '子' || ming.earthlyBranch === '午') && hasStar(ming, '巨门'))
    add('石中隐玉', 'excellent', '巨门坐命子午，为石中隐玉格，主先隐后显，越到中年越有分量。', SRC_BOOK);

  if (majorNames(ming).length === 0)
    add('命无正曜', 'neutral', '命宫无主星，须借对宫安命，性格随环境塑形，人生路径多靠自己选。', SRC_BOOK);

  // —— 助力格 ——
  if (anyStar(left, ['左辅', '右弼']) && anyStar(right, ['左辅', '右弼']))
    add('辅弼夹命', 'excellent', '左辅右弼夹命，主一生多得人助，遇事有人拉一把。', SRC_SUI);
  if (anyStar(left, ['文昌', '文曲']) && anyStar(right, ['文昌', '文曲']))
    add('昌曲夹命', 'good', '文昌文曲夹命，主文书、审美、表达之才。', SRC_SUI);
  if (anyStar(left, ['天魁', '天钺']) && anyStar(right, ['天魁', '天钺']))
    add('魁钺夹命', 'good', '天魁天钺夹命，主贵人提携、机会来得巧。', SRC_SUI);

  if (tri('禄存') && hasMut('禄'))
    add('双禄交流', 'good', '禄存与化禄同时会命，主财路稳定且有余，宜守成不宜冒进。', SRC_BOOK);

  if (hasMut('禄') && hasMut('权') && hasMut('科'))
    add('三奇加会', 'excellent', '化禄化权化科三奇会命，主名、权、利兼具，是难得的顺格。', SRC_BOOK);

  if (tri('禄存') && tri('天马'))
    add('禄马交驰', 'good', '禄存与天马会命，主动中得财，宜异地、外派、走动型事业。', SRC_BOOK);

  if (anyStar(ming, ['禄存']))
    add('禄存守命', 'good', '禄存坐命，主一生有基本盘、不易断炊，但格局偏保守。', SRC_BOOK);

  // —— 恶格 ——
  if (allStars(ming).some((x) => x.mutagen === '忌'))
    add('化忌入命', 'caution', '化忌坐命，主心里有个绕不过的结，容易在同一类事上反复消耗。', SRC_SUI);

  if (anyStar(left, ['擎羊']) && anyStar(right, ['陀罗']) && triMut.some((x) => x.mut === '忌'))
    add('羊陀夹忌', 'caution', '擎羊陀罗夹命而三方有化忌，主受夹制，做事易被两头牵住。', SRC_BOOK);

  if (anyStar(left, ['火星', '铃星']) && anyStar(right, ['火星', '铃星']))
    add('火铃夹命', 'caution', '火星铃星夹命，主性急、易冲动，决策前宜强制留缓冲。', SRC_BOOK);

  if (anyStar(left, ['地空', '地劫']) && anyStar(right, ['地空', '地劫']))
    add('空劫夹命', 'caution', '地空地劫夹命，主想法超前、现实落地难，宜先算清再动。', SRC_BOOK);

  if (hasStar(ming, '廉贞', '七杀') && anyStar(ming, ['擎羊']))
    add('廉杀羊', 'caution', '廉贞七杀擎羊同宫，主刚烈、易冲撞，凡事留余地。', SRC_BOOK);

  if (hasStar(ming, '巨门', '火星') && anyStar(ming, ['擎羊']))
    add('巨火羊', 'caution', '巨门火星擎羊同宫，主口舌是非，慎言、慎签约。', SRC_BOOK);

  if (['铃星', '文昌', '陀罗', '武曲'].every((n) => tri(n)) || hasStar(ming, '铃星', '文昌', '陀罗', '武曲'))
    add('铃昌陀武', 'caution', '铃星文昌陀罗武曲会齐，主计划易被细节拖垮，宜留冗余。', SRC_BOOK);


  // —— 覆盖型（单星落点，保证普通盘也有可读格局） ——
  if (hasMut('禄') && allStars(triad[1]).some((x) => x.mutagen === '禄'))
    add('化禄入财', 'good', '化禄落财帛，主进项顺、对钱敏感，宜把赚钱方式做专。', SRC_BOOK);
  if (allStars(triad[2]).some((x) => x.mutagen === '权'))
    add('化权入官', 'good', '化权落官禄，主掌事、担责，位置越重越能显本事。', SRC_BOOK);
  if (allStars(triad[2]).some((x) => x.mutagen === '科') || allStars(ming).some((x) => x.mutagen === '科'))
    add('化科照命', 'good', '化科照命或官禄，主名声、文书、被点名，宜走专业与口碑路线。', SRC_BOOK);
  if (anyStar(ming, ['天魁']) || anyStar(ming, ['天钺']))
    add('魁钺坐命', 'good', '天魁或天钺坐命，主关键时刻有人递机会，宜主动经营人脉。', SRC_SUI);
  if (anyStar(ming, ['左辅']) || anyStar(ming, ['右弼']))
    add('辅弼坐命', 'good', '左辅或右弼坐命，主得同辈助力，团队里不孤。', SRC_SUI);
  if (tri('文昌') && tri('文曲'))
    add('昌曲会命', 'good', '文昌文曲会命，主文采、审美与表达，宜以文字与专业立足。', SRC_SUI);
  if (anyStar(ming, ['擎羊']) || anyStar(ming, ['陀罗']))
    add('羊陀坐命', 'caution', '擎羊或陀罗坐命，主性情里有硬角，遇阻时容易硬顶，宜借力不硬扛。', SRC_BOOK);
  if (anyStar(ming, ['火星']) || anyStar(ming, ['铃星']))
    add('火铃坐命', 'caution', '火星或铃星坐命，主急性子、爆发力强，事前三分钟冷静最值钱。', SRC_BOOK);
  if (anyStar(ming, ['地空']) || anyStar(ming, ['地劫']))
    add('空劫坐命', 'caution', '地空或地劫坐命，主想法超前、落地慢半拍，宜先把现金流算清。', SRC_BOOK);
  if (anyStar(ming, ['天马']))
    add('天马入命', 'neutral', '天马坐命，主一生多走动、换环境，安稳感偏弱但见闻广。', SRC_BOOK);

  // 去重 + 排序
  const uniq = [];
  const seen = new Set();
  for (const p of out) { if (!seen.has(p.name)) { seen.add(p.name); uniq.push(p); } }
  const order = { excellent: 0, good: 1, neutral: 2, caution: 3 };
  uniq.sort((a, b) => order[a.level] - order[b.level]);
  return uniq.map((p) => ({ ...p, palaces: p.palaces.map((x) => (typeof x === 'string' ? x : x.name)) }));
}

/* ================= 运限（大限 / 流年）文字断语 ================= */
const PALACE2TOPIC = {
  命宫: 'overview', 兄弟: 'family', 夫妻: 'love', 子女: 'children',
  财帛: 'wealth', 疾厄: 'health', 迁移: 'move', 仆役: 'friends',
  官禄: 'career', 田宅: 'home', 福德: 'spirit', 父母: 'parents',
};
const MUT_LABEL = ['禄', '权', '科', '忌'];
const MUT_MEAN = {
  禄: '得资源、进项与人缘',
  权: '争主导、担责任、势头强',
  科: '名声、文书、贵人点名',
  忌: '牵绊、执念、易反复消耗',
};
const BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];

function palaceBy(pred) {
  return (chart) => chart.palaces.find(pred);
}
function starOwner(chart, star) {
  for (const p of chart.palaces) {
    const hit = [...(p.majorStars || []), ...(p.minorStars || [])].some((s) => s.name === star);
    if (hit) return p;
  }
  return null;
}
function starsOf(chart, palaceName) {
  const p = chart.palaces.find((x) => x.name === palaceName);
  if (!p) return { text: '', majorCount: 0 };
  const major = (p.majorStars || []).map((s) => `${s.name}${s.brightness ? '（' + s.brightness + '）' : ''}`).join('、');
  return { text: major, majorCount: (p.majorStars || []).length, palace: p };
}
function quote(reading, topicKey) {
  const d = reading?.dims?.find((x) => x.key === topicKey);
  if (!d) return null;
  const paras = d.text.split(/\n{2,}/).map((x) => x.trim()).filter(Boolean);
  for (let i = 0; i < paras.length; i++) {
    if (/【一句话定调】/.test(paras[i]) && paras[i + 1]) return { from: d.label, text: paras[i + 1].replace(/\*\*/g, '') };
  }
  const first = paras.find((x) => !x.startsWith('**') && !x.startsWith('【'));
  if (!first) return null;
  const cut = first.length > 130 ? first.slice(0, 130) + '…' : first;
  return { from: d.label, text: cut.replace(/\*\*/g, '') };
}
function mutLines(chart, mutagens) {
  return mutagens.map((star, i) => {
    const owner = starOwner(chart, star);
    return { star, mut: MUT_LABEL[i], palace: owner ? owner.name : null };
  });
}
function relOf(a, b) {
  if (!a || !b) return '';
  const ia = BRANCHES.indexOf(a), ib = BRANCHES.indexOf(b);
  if (ia < 0 || ib < 0) return '';
  if (ia === ib) return '同宫';
  const diff = (ib - ia + 12) % 12;
  if (diff === 6) return '对宫相冲';
  if (diff === 4 || diff === 8) return '三合照会';
  return `相差 ${Math.min(diff, 12 - diff)} 宫`;
}


// ---------- 紫微：小限 / 斗君 ----------
const SIHUA_STEM = {
  甲: ['廉贞', '破军', '武曲', '太阳'], 乙: ['天机', '天梁', '紫微', '太阴'],
  丙: ['天同', '天机', '文昌', '廉贞'], 丁: ['太阴', '天同', '天机', '巨门'],
  戊: ['贪狼', '太阴', '右弼', '天机'], 己: ['武曲', '贪狼', '天梁', '文曲'],
  庚: ['太阳', '武曲', '太阴', '天同'], 辛: ['巨门', '太阳', '文曲', '文昌'],
  壬: ['天梁', '紫微', '左辅', '武曲'], 癸: ['破军', '太阴', '贪狼', '巨门'],
};

function sihuaByStem(chart, stem) {
  const stars = SIHUA_STEM[stem];
  if (!stars) return [];
  return stars.map((star, i) => {
    const owner = chart.palaces.find((p) => [...(p.majorStars || []), ...(p.minorStars || [])].some((x) => x.name === star));
    return { star, mut: MUT_LABEL[i], palace: owner ? owner.name : null };
  });
}

function buildYunxian(chart, year, birthYear, reading, opts = {}) {
  const age = year - birthYear + 1;
  const month = Math.min(12, Math.max(1, Number(opts.month) || 12));
  const anchor = `${year}-${String(month).padStart(2, '0')}-15`;
  const dayStr = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.day || '')) ? String(opts.day) : null;
  // 生月（农历）与生时支，斗君要用
  let birthLunarMonth = null, birthHourZhi = '子', birthY = null;
  try {
    const bl = Solar.fromYmdHms(opts.birthY || birthYear, opts.birthM || 1, opts.birthD || 1, opts.birthH ?? 0, opts.birthMi ?? 0, 0).getLunar();
    birthLunarMonth = Math.abs(Number(bl.getMonth())) || 1;
    birthHourZhi = bl.getTimeZhi() || '子';
    birthY = opts.birthY || birthYear;
  } catch {}
  opts.birthLunarMonth = birthLunarMonth;
  opts.birthHourZhi = birthHourZhi;
  opts.birthY = birthY;
  const hourIdx = Math.min(11, Math.max(0, Number.isFinite(+opts.hour) ? +opts.hour : 6));
  const h = dayStr ? chart.horoscope(dayStr, hourIdx) : chart.horoscope(anchor);
  const mutD = h.decadal?.mutagen || [];
  const mutY = h.yearly?.mutagen || [];

  const dp = chart.palaces.find((p) => p.decadal?.range && age >= p.decadal.range[0] && age <= p.decadal.range[1]) || null;
  const yp = chart.palaces.find((p) => (p.earthlyBranch || p.branch) === h.yearly?.earthlyBranch) || null;

  const blocks = [];

  if (dp) {
    const st = starsOf(chart, dp.name);
    const dm = mutLines(chart, mutD);
    const body = [];
    const dpBr = dp.earthlyBranch || dp.branch;
    body.push(`大限命宫行至本命「${dp.name}」宫（${dp.heavenlyStem}${dpBr}），虚岁 ${dp.decadal.range[0]}–${dp.decadal.range[1]}。` + (st.majorCount ? `宫内 ${st.text} 坐守。` : `宫内无主星，借对宫与三方之曜安命。`));
    if (dm.length === 4) {
      body.push('大限四化：' + dm.map((x) => `${x.star}化${x.mut}${x.palace ? '入「' + x.palace + '」' : ''}`).join('，') + '。');
      const ji = dm.find((x) => x.mut === '忌');
      const lu = dm.find((x) => x.mut === '禄');
      const tips = [];
      if (lu?.palace) tips.push(`禄入「${lu.palace}」：这十年「${lu.palace}」这一域${MUT_MEAN.禄}。`);
      if (ji?.palace) tips.push(`忌入「${ji.palace}」：同一主题在「${ji.palace}」上容易${MUT_MEAN.忌}，是要盯住的地方。`);
      if (tips.length) body.push(tips.join(''));
    }
    body.push(`从宫位看，这十年的重心落在「${dp.name}」这一域：${PALACE_TIP[dp.name] || ''}`);
    const q = quote(reading, PALACE2TOPIC[dp.name] || 'overview');
    blocks.push({ title: `大限 · ${dp.heavenlyStem}${dpBr}（${dp.decadal.range[0]}–${dp.decadal.range[1]} 岁）`, body, quote: q, topic: PALACE2TOPIC[dp.name] || 'overview' });
  }

  if (yp) {
    const st = starsOf(chart, yp.name);
    const ym = mutLines(chart, mutY);
    const body = [];
    body.push(`流年命宫落本命「${yp.name}」宫（${yp.heavenlyStem}${yp.earthlyBranch || yp.branch}），即太岁所在之宫。` + (st.majorCount ? `宫内 ${st.text}。` : `宫内无主星，借对宫之星。`));
    if (ym.length === 4) {
      body.push('流年四化：' + ym.map((x) => `${x.star}化${x.mut}${x.palace ? '入「' + x.palace + '」' : ''}`).join('，') + '。');
      const jiY = ym.find((x) => x.mut === '忌');
      if (jiY?.palace) body.push(`${year} 年忌落「${jiY.palace}」，这一年「${jiY.palace}」相关的事容易反复、拖延或起争执，提前把节奏留出来。`);
    }
    if (dp) body.push(`流年命宫与当前大限（${dp.name}）${relOf(dp.earthlyBranch || dp.branch, yp.earthlyBranch || yp.branch)}。`);
    const q = quote(reading, PALACE2TOPIC[yp.name] || 'overview');
    blocks.push({ title: `流年 · ${year}（${h.yearly?.heavenlyStem || ''}${h.yearly?.earthlyBranch || ''}）`, body, quote: q, topic: PALACE2TOPIC[yp.name] || 'overview' });
  }

  // 小限 / 斗君
  const xxp = chart.palaces.find((p) => (p.ages || []).includes(age)) || null;
  if (xxp) {
    const st = starsOf(chart, xxp.name);
    const body = [];
    body.push(`小限命宫落本命「${xxp.name}」宫（${xxp.heavenlyStem}${xxp.earthlyBranch || xxp.branch}），虚岁 ${age}。` + (st.majorCount ? `宫内 ${st.text}。` : '宫内无主星，借对宫。'));
    const xm = sihuaByStem(chart, xxp.heavenlyStem);
    if (xm.length === 4) {
      body.push('小限宫干四化（以本命盘星曜定位）：' + xm.map((x) => `${x.star}化${x.mut}${x.palace ? '入「' + x.palace + '」' : ''}`).join('，') + '。');
      const jiX = xm.find((x) => x.mut === '忌');
      if (jiX?.palace) body.push(`今年小限之忌落「${jiX.palace}」，这一域的事在这一年格外费神，别同时开太多口子。`);
    }
    if (yp) body.push(`小限命宫与流年命宫（${yp.name}）${relOf(xxp.earthlyBranch || xxp.branch, yp.earthlyBranch || yp.branch)}；古法两盘并看，小限主“亲身遭遇”，流年主“外部大势”。`);
    body.push(`小限重心：${PALACE_TIP[xxp.name] || ''}`);
    blocks.splice(2, 0, { title: `小限 · ${age} 岁（${xxp.heavenlyStem}${xxp.earthlyBranch || xxp.branch}）`, body, quote: quote(reading, PALACE2TOPIC[xxp.name] || 'overview'), topic: PALACE2TOPIC[xxp.name] || 'overview' });
  }

  // 斗君：流年太岁宫起正月顺数至生月 → 该宫起子时逆数至生时
  try {
    const mIdx = chart.palaces.findIndex((p) => (p.earthlyBranch || p.branch) === (h.yearly?.earthlyBranch || ''));
    const lunarMonth = Math.abs(Number(opts.birthLunarMonth || 1));
    const hourSeq = BRANCHES.indexOf(String(opts.birthHourZhi || '子'));
    if (mIdx >= 0) {
      const i1 = (mIdx + lunarMonth - 1) % 12;
      const i2 = ((i1 - (hourSeq < 0 ? 0 : hourSeq)) % 12 + 12) % 12;
      const djp = chart.palaces[i2] || null;
      if (djp) {
        const st = starsOf(chart, djp.name);
        blocks.push({
          title: `斗君 · ${djp.heavenlyStem}${djp.earthlyBranch || djp.branch}`,
          body: [
            `斗君从 ${year} 年太岁宫（${yp ? yp.name : ''}）起正月，顺数至生月（${lunarMonth} 月）到「${chart.palaces[i1]?.name || ''}」宫，再从该宫起子时逆数至生时（${opts.birthHourZhi || '子'}时），落「${djp.name}」宫。` + (st.majorCount ? `宫内 ${st.text}。` : '宫内无主星，借对宫。'),
            `斗君是这一年的“发心处”：年初先动的那一念、最先被提起的那件事，多半应在这里。${PALACE_TIP[djp.name] || ''}`,
          ],
          quote: quote(reading, PALACE2TOPIC[djp.name] || 'overview'),
          topic: PALACE2TOPIC[djp.name] || 'overview',
        });
      }
    }
  } catch {}

  // 流月：以该公历月 15 日为锚点取农历月
  const mp = chart.palaces[h.monthly?.index ?? -1] || null;
  if (mp) {
    const st = starsOf(chart, mp.name);
    const mm = mutLines(chart, h.monthly.mutagen || []);
    const body = [];
    body.push(`流月命宫落本命「${mp.name}」宫（${h.monthly.heavenlyStem}${h.monthly.earthlyBranch}），以公历 ${dayStr || anchor} 为锚点（农历 ${h.lunarDate || ''}）。` + (st.majorCount ? `宫内 ${st.text}。` : '宫内无主星，看对宫借星。'));
    if (mm.length === 4) {
      body.push('流月四化：' + mm.map((x) => `${x.star}化${x.mut}${x.palace ? '入「' + x.palace + '」' : ''}`).join('，') + '。');
      const jiM = mm.find((x) => x.mut === '忌');
      if (jiM?.palace) body.push(`本月忌落「${jiM.palace}」，这一域的事在本月内更容易卡壳、反复，别在这上面压太多期待。`);
    }
    if (yp) body.push(`与流年命宫（${yp.name}）${relOf(yp.earthlyBranch || yp.branch, h.monthly.earthlyBranch)}。`);
    body.push(`月度重心：${PALACE_TIP[mp.name] || ''}`);
    const q = quote(reading, PALACE2TOPIC[mp.name] || 'overview');
    blocks.push({ title: `流月 · ${anchor.slice(0, 7)}（${h.monthly.heavenlyStem}${h.monthly.earthlyBranch}）`, body, quote: q, topic: PALACE2TOPIC[mp.name] || 'overview' });
  }

  // 流日 / 流时：需要具体公历日才推
  if (dayStr) {
    const dIdx = h.daily?.index ?? -1;
    const dpp = chart.palaces[dIdx] || null;
    if (dpp) {
      const st = starsOf(chart, dpp.name);
      const dm2 = mutLines(chart, h.daily.mutagen || []);
      const body = [];
      body.push(`流日命宫落本命「${dpp.name}」宫（${h.daily.heavenlyStem}${h.daily.earthlyBranch}），当日农历 ${h.lunarDate || ''}。` + (st.majorCount ? `宫内 ${st.text}。` : '宫内无主星，看对宫借星。'));
      if (dm2.length === 4) {
        body.push('流日四化：' + dm2.map((x) => `${x.star}化${x.mut}${x.palace ? '入「' + x.palace + '」' : ''}`).join('，') + '。');
        const jiD = dm2.find((x) => x.mut === '忌');
        const luD = dm2.find((x) => x.mut === '禄');
        if (luD?.palace) body.push(`当天禄入「${luD.palace}」，这类事在这一天更顺，适合安排谈、递、约。`);
        if (jiD?.palace) body.push(`当天忌落「${jiD.palace}」，这一域当天容易卡住或起摩擦，能拖到明天就拖。`);
      } else {
        body.push('这一天没有可用的日四化数据，按宫位关系看即可。');
      }
      const mp2 = chart.palaces[h.monthly?.index ?? -1];
      if (mp2) body.push(`与流月命宫（${mp2.name}）${relOf(mp2.earthlyBranch || mp2.branch, dpp.earthlyBranch || dpp.branch)}。`);
      body.push(`当日重心：${PALACE_TIP[dpp.name] || ''}`);
      blocks.push({ title: `流日 · ${dayStr}（${h.daily.heavenlyStem}${h.daily.earthlyBranch}）`, body, quote: quote(reading, PALACE2TOPIC[dpp.name] || 'overview'), topic: PALACE2TOPIC[dpp.name] || 'overview' });
    }

    const hIdx = h.hourly?.index ?? -1;
    const hpp = chart.palaces[hIdx] || null;
    if (hpp) {
      const st = starsOf(chart, hpp.name);
      const hm = mutLines(chart, h.hourly.mutagen || []);
      const body = [];
      body.push(`流时命宫落本命「${hpp.name}」宫（${h.hourly.heavenlyStem}${h.hourly.earthlyBranch}，${BRANCHES[hourIdx] || ''}时 起两小时窗口）。` + (st.majorCount ? `宫内 ${st.text}。` : '宫内无主星，借对宫。'));
      if (hm.length === 4) {
        const jiH = hm.find((x) => x.mut === '忌');
        if (jiH?.palace) body.push(`此时忌入「${jiH.palace}」，这两小时里「${jiH.palace}」相关的话容易说重，重要沟通避开这一档。`);
        const luH = hm.find((x) => x.mut === '禄');
        if (luH?.palace) body.push(`此时禄入「${luH.palace}」，这一档适合把「${luH.palace}」的事推出去。`);
      }
      body.push(`这一时的重心：${PALACE_TIP[hpp.name] || ''} 时辰只用来定“当下这一刻顺不顺”，不推长期。`);
      blocks.push({ title: `流时 · ${h.hourly.heavenlyStem}${h.hourly.earthlyBranch}`, body, quote: quote(reading, PALACE2TOPIC[hpp.name] || 'overview'), topic: PALACE2TOPIC[hpp.name] || 'overview' });
    }
  }

  return {
    year,
    age,
    month,
    day: dayStr,
    hour: hourIdx,
    blocks,
    note: '运限文字由「盘面要素 + 宫位四化规则」机械生成，措辞是对盘面关系的直译，不是数据集原生运限断语；引用段落来自本命 13 维原文（CC BY 4.0）。',
  };
}
const PALACE_TIP = {
  命宫: '自身状态、性格取向与这一阶段的整体气象。',
  兄弟: '手足、同辈、合伙人之间的互动与资源往来。',
  夫妻: '婚恋关系、伴侣相处与一对一合作。',
  子女: '子女、学生、下属与创作产出。',
  财帛: '收入结构、赚钱方式与现金流。',
  疾厄: '身体、情绪与作息节律。',
  迁移: '外出、异地、对外形象与在外机会。',
  仆役: '朋友、同事、部属与团队。',
  官禄: '事业、职位、专业方向与社会角色。',
  田宅: '房子、资产、家庭空间与积蓄。',
  福德: '精神状态、兴趣、享受与内心安稳度。',
  父母: '长辈、上级、文书与靠山。',
};


/* ================= 六爻（纳甲筮法） ================= */
const ZHI_WX2 = { 子: '水', 丑: '土', 寅: '木', 卯: '木', 辰: '土', 巳: '火', 午: '火', 未: '土', 申: '金', 酉: '金', 戌: '土', 亥: '水' };
const WX_SHENG = { 木: '火', 火: '土', 土: '金', 金: '水', 水: '木' };   // A 生 B
const WX_KE = { 木: '土', 土: '水', 水: '火', 火: '金', 金: '木' };      // A 克 B
const TOPIC_USE = {
  求财: '妻财', 事业: '官鬼', 考试: '官鬼', 官非: '官鬼', 疾病: '官鬼',
  婚姻男: '妻财', 婚姻女: '官鬼', 出行: '父母', 文书: '父母', 长辈: '父母',
  子女: '子孙', 合伙: '兄弟', 失物: '妻财', 其他: '世爻',
};
function wxRel(a, b) {
  if (a === b) return '比和';
  if (WX_SHENG[a] === b) return 'a生b';
  if (WX_SHENG[b] === a) return 'b生a';
  if (WX_KE[a] === b) return 'a克b';
  if (WX_KE[b] === a) return 'b克a';
  return '';
}
function zhiOf(gz) { return gz ? gz.slice(-1) : ''; }
function buildLiuyao(body) {
  const y = Number(body.y || 0), mo = Number(body.m || 1), d = Number(body.d || 1);
  const hh = Number(body.h ?? 12), mi = Number(body.mi ?? 0);
  let yaoStr = String(body.yaoString || '');
  const lunar = Solar.fromYmdHms(y, mo, d, hh, mi, 0).getLunar();
  if (body.method === 'time' || !/^[6789]{6}$/.test(yaoStr)) {
    const lm = Math.abs(Number(lunar.getMonth())), ld = lunar.getDay();
    const yearZhi = lunar.getYearInGanZhi().slice(-1);
    const hourZhi = lunar.getTimeZhi();
    yaoStr = timeQiGua(y, mo, d, hh, lm, ld, yearZhi, hourZhi);
  }
  const pan = decodePan(yaoStr, { year: y, month: mo, day: d, hour: hh, minute: mi });
  const dayZhi = zhiOf(pan.ganZhiDay.gz), monthZhi = zhiOf(pan.ganZhiMonth.gz);
  const kong = [pan.dayKong?.[0], pan.dayKong?.[1]].filter(Boolean);
  const useQin = TOPIC_USE[body.topic] || '世爻';
  const g = pan.benGua;
  const yaoList = g.yaoList.map((x) => {
    const zhi = String(x.naJia || '').slice(-1);
    return { ...x, zhi, isKong: kong.includes(zhi), isPo: relOfZhi(zhi, monthZhi) === '冲', isChong: relOfZhi(zhi, dayZhi) === '冲' };
  });
  const useYao = useQin === '世爻' ? yaoList.find((x) => x.shiYing === '世') : yaoList.find((x) => x.liuQin === useQin && !x.isKong) || yaoList.find((x) => x.liuQin === useQin);
  const useWx = useYao?.wuXing || '';
  const monthWx = ZHI_WX2[monthZhi], dayWx = ZHI_WX2[dayZhi];
  // 以月建/日辰为「令」：同我旺、令生我相、我生令休、我克令囚、令克我死
  const judge = (lingWx) => {
    if (!useWx || !lingWx) return '';
    if (lingWx === useWx) return '旺';
    if (WX_SHENG[lingWx] === useWx) return '相';
    if (WX_SHENG[useWx] === lingWx) return '休';
    if (WX_KE[useWx] === lingWx) return '囚';
    if (WX_KE[lingWx] === useWx) return '死';
    return '';
  };
  const monthRel = monthWx ? judge(monthWx) : '';
  const dayRel = dayWx ? judge(dayWx) : '';
  const jiWx = WX_KE[useWx] ? Object.keys(WX_KE).find((k) => WX_KE[k] === useWx) : ''; // 克用神者
  const jiShen = jiWx ? yaoList.filter((x) => x.wuXing === jiWx) : [];
  const jiShenMoving = jiShen.filter((x) => x.isMoving);
  const strength = [monthRel, dayRel].reduce((acc, r) => acc + ({ 旺: 2, 相: 1.5, 休: 0, 囚: -1, 死: -1.5 }[r] || 0), 0);

  const blocks = [];
  // 天时
  blocks.push({
    title: '天时',
    body: [
      `起卦于 ${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}，四柱 ${pan.ganZhiYear.gz}年 ${pan.ganZhiMonth.gz}月 ${pan.ganZhiDay.gz}日 ${pan.ganZhiHour.gz}时，节气 ${pan.solarTerm}，月建 ${monthZhi}（${monthWx}），日辰 ${dayZhi}（${dayWx}），旬空 ${kong.join('')}。`,
      useYao ? `用神取「${useQin}」第${useYao.position}爻 ${useYao.naJia}${useYao.wuXing}，${useYao.isMoving ? '为动爻，主事有变' : '为静爻'}；${monthRel ? `对月建为「${monthRel}」` : ''}${dayRel ? `，对日辰为「${dayRel}」` : ''}${useYao.isKong ? '，且落旬空（需待冲空或填实）' : ''}${useYao.isPo ? '，且逢月破（受月建冲，力量打折）' : ''}${useYao.isChong ? '，被日辰冲动（易生变）' : ''}。` : '用神未上卦，需借伏神或变卦取用。',
    ],
  });
  // 地利
  blocks.push({
    title: '地利',
    body: [
      `本卦「${g.guaName}」，属${g.palace}宫${g.palaceWuXing}，${g.palaceLevel}。宫五行决定六亲归属，吉凶以用神与宫、与月日的关系定，不以卦名定。`,
      `内卦为近、为内、为自身所处之地；外卦为远、为外、为所问之事所在之处。动爻在内卦，事从近起；在外卦，事从外来。`,
    ],
  });
  // 人和
  const shi = yaoList.find((x) => x.shiYing === '世'), ying = yaoList.find((x) => x.shiYing === '应');
  const shiRel = shi && ying ? wxRel(shi.wuXing, ying.wuXing) : '';
  const relText = { 'a生b': '世生应，我方付出多', 'b生a': '应生世，对方助我', 'a克b': '世克应，我方能控局', 'b克a': '应克世，对方压我', '比和': '世应比和，双方同气' }[shiRel] || '世应关系未明';
  const shiRec = shi && ying
    ? ['世爻 ' + shi.naJia + shi.wuXing + shi.liuQin + '（' + shi.liuShou + '），应爻 ' + ying.naJia + ying.wuXing + ying.liuQin + '（' + ying.liuShou + '），' + relText + '。']
    : ['世应未全，视卦而定。'];
  blocks.push({
    title: '人和',
    body: [
      ...shiRec,
      jiShen.length ? `忌神五行为${jiWx}，卦中见 ${[...new Set(jiShen.map((x) => x.liuQin))].join('、')}，${jiShenMoving.length ? '其中有动爻，阻隔会显形' : '皆静，阻隔暂不发动'}。` : '卦中不见明显忌神，阻力不大。',
      `动爻 ${pan.dongYaoCount} 根${pan.dongYaoCount ? '' : '（六爻安静，以世应、用神旺衰断）'}。`,
    ],
  });
  // 结论
  const verdict = strength >= 2.5 ? '用神有力，事可为，按计划推进即可'
    : strength >= 1 ? '用神得气，事可成但需推进节奏，不宜拖'
    : strength >= 0 ? '用神平平，成事在人，需借外力或等时机'
    : '用神受制，眼下不宜强推，宜守待变';
  // ---- 动变：变卦纳甲、回头生克、进退神 ----
  const bianList = [];
  if (pan.dongYaoCount > 0) {
    const zg = pan.zhiGua.yaoList || [];
    for (const yao of yaoList.filter((x) => x.isMoving)) {
      const b = zg.find((x) => x.position === yao.position);
      if (!b) continue;
      const bzhi = String(b.naJia || '').slice(-1);
      const brel = wxRel(b.wuXing, yao.wuXing); // b 相对 a
      const map = { 'a生b': '回头生', 'b生a': '化泄', 'a克b': '回头克', 'b克a': '化耗', 比和: '化比和' };
      let rel = map[brel] || '';
      let note = '';
      if (rel === '回头生') note = '变爻回头生本爻，事后有补救、有助力，虽先难后易';
      else if (rel === '回头克') note = '变爻回头克本爻，事到中途被反噬，需留退路';
      else if (rel === '化泄') note = '本爻化泄，出力多而收成少，宜控制投入';
      else if (rel === '化耗') note = '本爻克变爻，虽能压住但耗力，属费力推进';
      else if (rel === '化比和') note = '变化同气，事情只是平移，性质不变';
      // 进退神：同五行、地支在十二支顺序上前进即进神
      if (ZHI_WX2[bzhi] === yao.wuXing && ZHI_WX2[bzhi] !== undefined) {
        const step = (BRANCHES.indexOf(bzhi) - BRANCHES.indexOf(yao.zhi) + 12) % 12;
        if (step === 2 || step === 1) { note += '；同性化进（' + yao.zhi + '→' + bzhi + '），势头渐长'; rel += '·进神'; }
        if (step === 10 || step === 11) { note += '；同性化退（' + yao.zhi + '→' + bzhi + '），后劲渐弱'; rel += '·退神'; }
      }
      bianList.push({
        position: yao.position, order: ['初', '二', '三', '四', '五', '上'][yao.position - 1],
        ben: `${yao.liuQin} ${yao.naJia}${yao.wuXing}`, bian: `${b.liuQin} ${b.naJia}${b.wuXing}`,
        rel, note,
      });
    }
    if (bianList.length) {
      blocks.push({
        title: '动变',
        body: bianList.map((x) => `${x.order}爻（${x.ben}）→ 变卦为 ${x.bian}，${x.rel}。${x.note ? x.note + '。' : ''}`),
      });
    }
    // 三合局（动爻 + 变爻地支凑齐三支）
    const zhis = new Set(bianList.flatMap((x) => [x.ben.slice(-1), x.bian.slice(-1)]));
    const SANHE = { 申子辰: '水', 亥卯未: '木', 寅午戌: '火', 巳酉丑: '金' };
    for (const combo of Object.keys(SANHE)) {
      if ([...combo].every((z) => zhis.has(z))) {
        blocks.push({ title: '合局', body: [`动爻与变爻凑成「${combo}」三合${SANHE[combo]}局，事态会成团推进：一旦起动便牵动多方，成也快、败也快，不宜半途收手。`] });
      }
    }
  }

  blocks.push({
    title: '结论',
    body: [
      verdict + '。',
      useYao?.isKong ? '用神落空，应期多在冲空、填实之月日，短期内难见分晓。' : '',
      useYao?.isPo ? '用神月破，本月内力量最弱，宜等他月。' : '',
      `断法：${pan.explanation}`,
    ].filter(Boolean),
  });

  return {
    yaoString: yaoStr,
    question: body.question || '',
    topic: body.topic || '其他',
    useQin,
    pan: {
      benGua: { name: g.guaName, palace: g.palace, wx: g.palaceWuXing, level: g.palaceLevel, ci: g.guaCi, yaoCi: g.yaoCi, tuan: g.tuanCi, shi: (g.yaoList.find((y) => y.shiYing === '世') || {}).position || 0, shenYaoPos: g.shenYao },
      zhiGua: { name: pan.zhiGua.guaName, palace: pan.zhiGua.palace, ci: pan.zhiGua.guaCi },
      huGua: { name: pan.huGua.guaName },
      yao: yaoList,
      bian: bianList,
      fushen: (g.fuShen || []).map((f) => ({ liuQin: f.fuLiuQin, naJia: f.fuNaJia, wuXing: f.fuWuXing, naYin: f.fuNaYin, hostOrder: ['初', '二', '三', '四', '五', '上'][f.hostPosition - 1] })),
    },
    time: { gz: [pan.ganZhiYear.gz, pan.ganZhiMonth.gz, pan.ganZhiDay.gz, pan.ganZhiHour.gz], jieqi: pan.solarTerm, monthZhi, monthWx, dayZhi, dayWx, kong, lunar: pan.lunarDate },
    shenSha: pan.shenSha,
    blocks,
    note: '六爻为一事一占：卦只答「这一问」，期限通常几个月内，不推一生格局。断语由纳甲规则（用神、旺衰、世应、动变）机械生成，卦辞爻辞为《周易》原文。',
  };
}
function relOfZhi(a, b) {
  const i = BRANCHES.indexOf(a), j = BRANCHES.indexOf(b);
  if (i < 0 || j < 0) return '';
  const diff = (j - i + 12) % 12;
  if (diff === 6) return '冲';
  return '';
}


/* ================= 测字（字占：笔画定卦 → 体用生克） ================= */
const TRIGRAM = {
  1: { name: '乾', bits: [1, 1, 1] },
  2: { name: '兑', bits: [1, 1, 0] },
  3: { name: '离', bits: [1, 0, 1] },
  4: { name: '震', bits: [1, 0, 0] },
  5: { name: '巽', bits: [0, 1, 1] },
  6: { name: '坎', bits: [0, 1, 0] },
  7: { name: '艮', bits: [0, 0, 1] },
  8: { name: '坤', bits: [0, 0, 0] },
};
const WX_OF_TRIGRAM = { 乾: '金', 兑: '金', 离: '火', 震: '木', 巽: '木', 坎: '水', 艮: '土', 坤: '土' };
const WX_BY_NUM = { 1: '木', 2: '木', 3: '火', 4: '火', 5: '土', 6: '土', 7: '金', 8: '金', 9: '水', 0: '水' };
const CEZI_REL = {
  'a生b': ['体生用', '泄气', '你在这件事上投入多、回收慢；做可以，别指望立刻回本。'],
  'b生a': ['用生体', '得气', '外部条件在帮你，顺水推舟，宜趁势推进。'],
  'a克b': ['体克用', '可成', '你能控住局面，但要付出力气，属于费力能成的类型。'],
  'b克a': ['用克体', '受制', '对方或环境压着你，硬上会伤，宜缓、宜换法子。'],
  比和: ['体用比和', '顺', '内外同气，事情按常理走就行，不必额外折腾。'],
};

function buildCezi(body) {
  const zi = String(body.zi || '').trim();
  if (!zi) throw new Error('先写一个要测的字');
  if (zi.length > 6) throw new Error('测字建议一次只测 1–2 个字');
  const strokes = Number(body.strokes);
  if (!Number.isFinite(strokes) || strokes < 1 || strokes > 64) throw new Error('笔画数填 1–64 之间的整数');
  const y = +body.y, m = +body.m, d = +body.d, hh = +body.h, mi = +body.mi;
  if (!isValidYmd(y, m, d)) throw new Error('起测时刻不合法');

  const lunar = Solar.fromYmdHms(y, m, d, hh, mi || 0, 0).getLunar();
  const zhi = lunar.getTimeZhi();
  const zhiNum = BRANCHES.indexOf(zhi) + 1; // 子=1 … 亥=12
  const upN = (strokes % 8) || 8;
  const lowN = ((strokes + zhiNum) % 8) || 8;
  const dongNum = ((strokes + zhiNum) % 6) || 6;

  const bits = [...TRIGRAM[lowN].bits, ...TRIGRAM[upN].bits]; // 初→上
  const yaoStr = bits.map((b, i) => (i + 1 === dongNum ? (b ? '9' : '6') : (b ? '7' : '8'))).join('');
  const pan = decodePan(yaoStr, { year: y, month: m, day: d, hour: hh, minute: mi || 0 });
  const g = pan.benGua, zg = pan.zhiGua;

  // 体用：动爻在内卦(1-3)则内卦为用、外卦为体；动在外卦则反
  const neiIsYong = dongNum <= 3;
  const neiName = TRIGRAM[lowN].name, waiName = TRIGRAM[upN].name;
  const tiName = neiIsYong ? waiName : neiName;
  const yongName = neiIsYong ? neiName : waiName;
  const tiWx = WX_OF_TRIGRAM[tiName], yongWx = WX_OF_TRIGRAM[yongName];
  const rel = wxRel(tiWx, yongWx);
  const relInfo = CEZI_REL[rel] || ['体用关系未明', '平', '按卦辞直看。'];

  const blocks = [];
  blocks.push({
    title: '字象', body: [
      `字「${zi}」按 ${strokes} 画计（宋系字形，简繁不同则笔画不同）。`,
      `以笔画数 ${strokes} 起上卦，加时支${zhi}（第 ${zhiNum} 位）起下卦：上${waiName}、下${neiName}，动第${dongNum}爻。`,
      `笔画尾数 ${strokes % 10} 属 ${WX_BY_NUM[strokes % 10]}，字气归此。`,
    ],
  });
  blocks.push({
    title: '卦象', body: [
      `本卦「${g.guaName}」，之卦「${zg.guaName}」，互卦「${pan.huGua.guaName}」。`,
      `卦辞：${g.guaCi}`,
      `动爻：第${dongNum}爻 —— ${(g.yaoCi || [])[dongNum - 1] || ''}`,
    ],
  });
  blocks.push({
    title: '体用', body: [
      `动在第${dongNum}爻，${neiIsYong ? '内卦' : '外卦'}为用、${neiIsYong ? '外卦' : '内卦'}为体。体${tiName}（${tiWx}），用${yongName}（${yongWx}）。`,
      `${relInfo[0]}：${relInfo[2]}`,
    ],
  });
  blocks.push({
    title: '结论', body: [
      `基调「${relInfo[1]}」。${relInfo[2]}`,
      '字占只断这一问的势，不断终身；同一个字换个时辰再测，卦就变了，这正说明它只能答当下。',
    ],
  });

  return {
    zi,
    strokes,
    question: body.question || '',
    gua: { ben: g.guaName, zhi: zg.guaName, hu: pan.huGua.guaName, ci: g.guaCi, dongYao: dongNum, yaoCi: (g.yaoCi || [])[dongNum - 1] || '' },
    trigrams: { up: waiName, low: neiName },
    tiYong: { ti: `${tiName}${tiWx}`, yong: `${yongName}${yongWx}`, rel: relInfo[1] },
    time: { gz: [pan.ganZhiYear.gz, pan.ganZhiMonth.gz, pan.ganZhiDay.gz, pan.ganZhiHour.gz], lunar: pan.lunarDate },
    blocks,
    note: '字占按梅花一脉的简化法：笔画起上下卦、加时支定动爻、以体用生克断吉凶。笔画按宋系字形计（不作偏旁归并），简繁不同结果不同；同一字不同时辰会得不同卦。',
  };
}

/* ================= 双人合盘（宫位互看 + 四化互入 + 主星结构） ================= */
const GANG_STARS = ['紫微', '天府', '武曲', '七杀', '破军', '廉贞', '太阳', '巨门', '擎羊', '陀罗', '火星', '铃星'];
const ROU_STARS = ['天同', '天梁', '太阴', '天机', '天相', '文昌', '文曲', '左辅', '右弼'];
const MODE_MAP = {
  love: { label: '夫妻 / 伴侣', aSees: '夫妻', bSees: '夫妻', tip: '这一段看的是两个人互为伴侣时的观感与消耗点。' },
  family: { label: '亲子 / 长辈晚辈', aSees: '子女', bSees: '父母', tip: '这一段看的是上对下、下对上的期待落差。' },
  partner: { label: '合伙 / 同事', aSees: '仆役', bSees: '仆役', tip: '这一段看的是并肩做事时的分工与摩擦。' },
  work: { label: '上下级', aSees: '官禄', bSees: '父母', tip: '这一段看的是职场里的权责与信任。' },
};

function palaceOf(chart, name) { return chart.palaces.find((p) => p.name === name) || null; }
function starList(p) { return p ? [...(p.majorStars || []), ...(p.minorStars || [])].map((x) => x.name) : []; }
function majorOf(p) { return p ? (p.majorStars || []).map((x) => x.name) : []; }
function starBrief(p) {
  if (!p) return '（宫位缺失）';
  const m = (p.majorStars || []).map((x) => x.name + (x.brightness ? `(${x.brightness})` : ''));
  const minor = (p.minorStars || []).filter((x) => ['左辅', '右弼', '文昌', '文曲', '天魁', '天钺', '擎羊', '陀罗', '火星', '铃星'].includes(x.name)).map((x) => x.name);
  return (m.length ? m.join('、') : '无主星') + (minor.length ? ' + ' + minor.join('、') : '');
}
function findStarPalace(chart, star) {
  for (const p of chart.palaces) if (starList(p).includes(star)) return p;
  return null;
}
function birthMutagens(chart) {
  const out = [];
  for (const p of chart.palaces) {
    for (const st of [...(p.majorStars || []), ...(p.minorStars || [])]) {
      if (st.mutagen) out.push({ star: st.name, mut: st.mutagen, ownPalace: p.name });
    }
  }
  return out;
}
function structureOf(mingA, mingB) {
  const a = majorOf(mingA), b = majorOf(mingB);
  const aGang = a.filter((x) => GANG_STARS.includes(x)).length;
  const aRou = a.filter((x) => ROU_STARS.includes(x)).length;
  const bGang = b.filter((x) => GANG_STARS.includes(x)).length;
  const bRou = b.filter((x) => ROU_STARS.includes(x)).length;
  const shared = a.filter((x) => b.includes(x));
  if (shared.length) return { kind: '同类', text: `双方命宫同见 ${shared.join('、')}，节奏与脾性相似，容易一拍即合，也容易在同一种毛病上互相放大。` };
  if (aGang > aRou && bRou > bGang) return { kind: '一刚一柔', text: '一方主星偏刚、一方偏柔：刚的那位定节奏、拍板，柔的那位消化情绪、补细节。分工清楚时很顺，失衡时刚的会嫌对方慢、柔的会嫌对方硬。' };
  if (aRou > aGang && bGang > bRou) return { kind: '一刚一柔', text: '一方规格偏柔、一方偏刚：柔的一方给缓冲，刚的一方给推进。注意别让软的那位长期吞下所有让步。' };
  if (aGang >= 1 && bGang >= 1) return { kind: '双刚', text: '双方命宫都见刚星，遇事都想定调子，冲突多来自"谁说了算"，不是谁对谁错；提前把决策权分领域划清最有效。' };
  return { kind: '双柔', text: '双方主星都偏柔，相处舒服但容易一起拖；需要一个外部节奏（时间表、第三方意见）来推。' };
}

function compareCharts(cA, cB, mode = 'love') {
  const M = MODE_MAP[mode] || MODE_MAP.love;
  const norm = (c) => ({ palaces: (c.palaces || []).map((p) => ({ ...p, majorStars: p.major || p.majorStars || [], minorStars: p.minor || p.minorStars || [] })) });
  const A = norm(cA), B = norm(cB);
  const mingA = palaceOf(A, '命宫'), mingB = palaceOf(B, '命宫');
  const aInB = palaceOf(B, M.aSees), bInA = palaceOf(A, M.bSees);
  const blocks = [];

  const br = (p) => (p ? p.earthlyBranch || p.branch : '');
  const rel = (p, q) => {
    if (!p || !q) return '';
    const i = BRANCHES.indexOf(br(p)), j = BRANCHES.indexOf(br(q));
    if (i < 0 || j < 0) return '';
    const diff = (j - i + 12) % 12;
    if (diff === 0) return '同宫（同一地支位）';
    if (diff === 6) return '对宫相冲';
    if ([4, 8].includes(diff)) return '三合';
    return `相差 ${Math.min(diff, 12 - diff)} 宫`;
  };

  blocks.push({
    title: `甲方在乙方眼里的样子（A 命宫 ↔ B ${M.aSees}宫）`,
    body: [
      `甲方命宫：${starBrief(mingA)}（${mingA ? br(mingA) + '宫' : ''}）；乙方${M.aSees}宫：${starBrief(aInB)}（${aInB ? br(aInB) + '宫' : ''}）。`,
      `两宫位置：${rel(mingA, aInB) || '不可比'}。${rel(mingA, aInB) === '对宫相冲' ? '位置相冲，意味着对方身上有"既吸引又顶着"的东西，初见的强烈感多来自这里。' : rel(mingA, aInB) === '同宫（同一地支位）' ? '位置重叠，容易一见如故，也容易把彼此的毛病当成自己的。' : ''}`,
      `读法：甲方把自己命宫的作派，直接摆在乙方的"${M.aSees}"位上，所以乙方会本能地用挑伴侣（或对应角色）的眼光去审视甲方——这部分是观感，不是事实判断。`,
    ],
  });

  blocks.push({
    title: `乙方在甲方眼里的样子（B 命宫 ↔ A ${M.bSees}宫）`,
    body: [
      `乙方命宫：${starBrief(mingB)}（${mingB ? br(mingB) + '宫' : ''}）；甲方${M.bSees}宫：${starBrief(bInA)}（${bInA ? br(bInA) + '宫' : ''}）。`,
      `两宫位置：${rel(mingB, bInA) || '不可比'}。`,
      `落差提示：甲方"${M.bSees}"宫的星象代表他潜意识里期待的样子，乙方命宫是他实际的样子。两者主星不同时，不是谁不好，而是甲方一直在等一个"不是乙方"的人。`,
    ],
  });

  // 四化互入
  const mutA = birthMutagens(A), mutB = birthMutagens(B);
  const inB = mutA.map((m) => ({ ...m, target: findStarPalace(B, m.star) })).filter((m) => m.target);
  const inA = mutB.map((m) => ({ ...m, target: findStarPalace(A, m.star) })).filter((m) => m.target);
  const pick = (arr, mut) => arr.find((x) => x.mut === mut);

  const luAB = pick(inB, '禄'), jiAB = pick(inB, '忌');
  const luBA = pick(inA, '禄'), jiBA = pick(inA, '忌');
  blocks.push({
    title: '互相带进来的东西（四化互入）',
    body: [
      luAB ? `甲方化禄（${luAB.star}）落进乙方「${luAB.target.name}」宫：甲方在"${luAB.target.name}"这一域上给乙方带来资源、机会或人缘。` : '甲方生年四化未落进乙方盘内可见宫位。',
      jiAB ? `甲方化忌（${jiAB.star}）落进乙方「${jiAB.target.name}」宫：甲方会让乙方在"${jiAB.target.name}"这一域上反复纠结、消耗——这是这段关系里最需要提前说清的地方。` : '',
      luBA ? `乙方化禄（${luBA.star}）落进甲方「${luBA.target.name}」宫：乙方在"${luBA.target.name}"上补甲方。` : '',
      jiBA ? `乙方化忌（${jiBA.star}）落进甲方「${jiBA.target.name}」宫：乙方会让甲方在"${jiBA.target.name}"上反复起念。` : '',
      '四化互入只说明"谁在哪个领域扰动谁"，不判好坏；同一处禄忌并存时，往往是"最甜也最磨"的那块。',
    ].filter(Boolean),
  });

  // 结构
  const st = structureOf(mingA, mingB);
  blocks.push({
    title: '结构张力',
    body: [
      `甲方命宫主星：${majorOf(mingA).join('、') || '无'}；乙方：${majorOf(mingB).join('、') || '无'}。判定：${st.kind}。`,
      st.text,
      `命宫地支：甲方${br(mingA)}、乙方${br(mingB)}，${rel(mingA, mingB) || '不可比'}。${rel(mingA, mingB) === '对宫相冲' ? '命宫相冲，两个人是"对面站着"的关系，天然有互补也有拉扯。' : ''}`,
    ],
  });

  blocks.push({
    title: '怎么用',
    body: [
      M.tip,
      '合盘只描述互动结构与消耗点，不能预测"能不能成"；任何给出合盘分数的说法都没有古籍依据。',
      '真要改善，改的是相处方式，不是改盘：把化忌那一域提前讲清规则，把化禄那一域当成共同资源去用。',
    ],
  });

  return {
    mode, modeLabel: M.label,
    a: { date: cA.input.date, time: cA.input.time, gender: cA.input.gender, lunar: cA.chartBasic.lunarDate, chinese: cA.chartBasic.chineseDate, ming: starBrief(mingA), mingBranch: br(mingA), spouse: starBrief(palaceOf(A, '夫妻')), career: starBrief(palaceOf(A, '官禄')), wealth: starBrief(palaceOf(A, '财帛')) },
    b: { date: cB.input.date, time: cB.input.time, gender: cB.input.gender, lunar: cB.chartBasic.lunarDate, chinese: cB.chartBasic.chineseDate, ming: starBrief(mingB), mingBranch: br(mingB), spouse: starBrief(palaceOf(B, '夫妻')), career: starBrief(palaceOf(B, '官禄')), wealth: starBrief(palaceOf(B, '财帛')) },
    relation: { aMingToB: rel(mingA, aInB), bMingToA: rel(mingB, bInA), mingToMing: rel(mingA, mingB) },
    blocks,
    note: '合盘由「宫位互看 + 生年四化互入 + 主星刚柔结构」三组规则生成，不含任何打分；古法没有合盘分数这一说。',
  };
}

/* ---------- 本地模型（Ollama）改写 ---------- */
const OLLAMA = process.env.OLLAMA || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen3:8b';

async function ollamaGenerate(prompt, { numPredict = 700 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 240000);
  try {
    const r = await fetch(`${OLLAMA}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        prompt,
        think: false,
        stream: false,
        options: { num_predict: numPredict, temperature: 0.55, top_p: 0.9 },
      }),
      signal: ctl.signal,
    });
    if (!r.ok) throw new Error(`Ollama 返回 ${r.status}`);
    const d = await r.json();
    return String(d.response || '').trim();
  } finally { clearTimeout(timer); }
}

const AI_SYS = `你是一位谨慎、口语化的术数解盘师。规则：
1. 只依据用户给出的结构化要素说话，不新增要素，不自创术语，不引用未给出的星曜或卦爻。
2. 先给结论，再说理由，最后给两三条可执行的建议。
3. 语气平实，不说"必定""保证"这类绝对话，涉及健康、法律、投资只做文化参考、明确提醒用户自行判断。
4. 用中文，300–450 字，分段，不用列表符号，不用表情。
`;

async function handleAi(body) {
  const kind = body.kind;
  if (kind === 'liuyao') {
    const d = buildLiuyao(body);
    const lines = d.blocks.map((b) => `【${b.title}】${b.body.join('')}`).join('\n');
    const prompt = `${AI_SYS}\n所问：${body.question || '（未填）'}\n事项：${d.topic}\n本卦：${d.pan.benGua.name}，之卦：${d.pan.zhiGua.name}，互卦：${d.pan.huGua.name}，用神：${d.useQin}\n卦辞：${d.pan.benGua.ci}\n${lines}\n请把上面这卦翻成一段白话解读，并给出"接下来三个月怎么应对"的建议。`;
    return { kind, model: OLLAMA_MODEL, text: await ollamaGenerate(prompt, { numPredict: 620 }) };
  }
  if (kind === 'yunxian') {
    const c = await handleChart(body);
    const yx = c.yunxian;
    if (yx.error) throw new Error('运限生成失败：' + yx.error);
    const yxText = yx.blocks
      .map((b) => `【${b.title}】${b.body.join('')}${b.quote && b.quote.text ? `（本命原文：${b.quote.text}）` : ''}`)
      .join('\n');
    const cb = c.chartBasic;
    const prompt = `${AI_SYS}\n命造：${cb.solarDate} ${cb.time}，${cb.lunarDate}，五行局${cb.fiveElementsClass}，命主${cb.soul}、身主${cb.body}。\n${yxText}\n请综合成一段这一年的白话运势：整体基调、要留意的一两件事、可以主动做的一件事。不要照抄术语清单。`;
    return { kind, model: OLLAMA_MODEL, text: await ollamaGenerate(prompt, { numPredict: 700 }) };
  }
  throw new Error('kind 只能是 liuyao / yunxian');
}

/* ---------- BTC 预测验证台（独立模块，不改动上面任何逻辑） ---------- */
// 预测台依赖 node:sqlite，只有 Node ≥ 22.5 才有。版本不够就只关掉预测台，
// 排盘/八字/六爻/测字照常可用，不要整个服务起不来。
const NODE_MIN = 22.5;
const nodeOk = () => {
  const [a, b] = process.versions.node.split('.').map(Number);
  return a > 22 || (a === 22 && b >= 5);
};
let fcdb = null; let Engine = null; let createForecastRoutes = null;
if (nodeOk()) {
  try {
    fcdb = await import('./forecast/db.mjs');
    ({ Engine } = await import('./forecast/engine.mjs'));
    ({ createRoutes: createForecastRoutes } = await import('./forecast/routes.mjs'));
  } catch (e) {
    console.log(`⚠ 预测台模块加载失败：${e.message}`);
    fcdb = null; Engine = null; createForecastRoutes = null;
  }
} else {
  console.log(`⚠ 当前 Node ${process.versions.node} 没有 node:sqlite（需要 ≥ ${NODE_MIN}）`);
  console.log('  预测台已关闭；排盘/八字/六爻/测字不受影响。升级 Node 后重启即可启用预测台。');
}

const FC_DATA = path.join(HERE, 'data');
const FC_DB_FILE = path.join(FC_DATA, 'forecast.db');
const FC_BAK_DIR = path.join(FC_DATA, 'backups');
let fcDb = null;
let fcEngine = null;
if (fcdb && Engine) {
  try {
    fcDb = fcdb.openDb(FC_DB_FILE);
    fcEngine = new Engine(fcDb, FC_DB_FILE, FC_BAK_DIR);
  } catch (e) {
    console.log(`⚠ 预测库初始化失败（不影响排盘）：${e.message}`);
  }
}
const fcRoutes = createForecastRoutes ? createForecastRoutes({
  getEngine: () => fcEngine,
  getDb: () => fcDb,
  dbFile: FC_DB_FILE,
  backupsDir: FC_BAK_DIR,
  reopen() {
    fcDb = fcdb.openDb(FC_DB_FILE);
    fcEngine = new Engine(fcDb, FC_DB_FILE, FC_BAK_DIR);
  },
}) : null;

// ---------- 数据集（13 维原文）状态与更新 ----------
// 只有「13 维原文解读」读 data/year-YYYY.jsonl.zst；排盘、八字、大运、六爻、测字都是本机实时算的。
const YEAR_FILE_RE = /^year-(\d{4})\.jsonl\.zst$/;

// 启动后查一次、之后每 24 小时查一次：只比对版本和年份，不下载
let dataCheck = null;
let checking = false;
async function checkRemoteData() {
  if (checking) return dataCheck;
  checking = true;
  const at = new Date().toISOString();
  try {
    const local = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'MANIFEST.json'), 'utf8')); } catch { return null; } })();
    const present = new Set((() => {
      try { return fs.readdirSync(DATA_DIR).filter((f) => YEAR_FILE_RE.test(f)).map((f) => Number(f.match(YEAR_FILE_RE)[1])); } catch { return []; }
    })());
    const r = await latestCompatible();
    // GitHub API 被墙时退而求其次：至少按内置版本号核对一遍年份，别整个判失败
    const manifest = r.manifest || (await fetchManifest(r.tag));
    if (!compatible(manifest)) throw new Error('远端清单格式不认识');
    const newYears = manifest.files.map((f) => f.year).filter((y) => !present.has(y)).sort((a, b) => a - b);
    const versionChanged = !local || local.contentVersion !== manifest.contentVersion;
    dataCheck = {
      at, ok: true, tag: manifest.releaseTag, version: manifest.contentVersion, span: manifest.years,
      newYears, needsUpdate: newYears.length > 0 || versionChanged, incompatibleTag: r.incompatibleTag, error: null,
      tagUnknown: !!r.error, // API 没通，只核对了内置版本，不能断定"没有新版"
    };
  } catch (e) {
    dataCheck = { at, ok: false, error: String(e.message || e), incompatibleTag: null };
  } finally {
    checking = false;
  }
  return dataCheck;
}

// spawnSync 会阻塞事件循环，版本号查一次就够
let zstdVerCache;
function zstdVersion() {
  if (zstdVerCache === undefined) {
    const z = spawnSync(ZSTD_BIN, ['--version'], { encoding: 'utf8' });
    zstdVerCache = !z.error && z.status === 0 ? String(z.stdout).trim() : null;
  }
  return zstdVerCache;
}

function dataStatus() {
  let files = [];
  try { files = fs.readdirSync(DATA_DIR).filter((f) => YEAR_FILE_RE.test(f)); } catch {}
  const years = files.map((f) => Number(f.match(YEAR_FILE_RE)[1])).sort((a, b) => a - b);
  let bytes = 0;
  for (const f of files) { try { bytes += fs.statSync(path.join(DATA_DIR, f)).size; } catch {} }
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'MANIFEST.json'), 'utf8')); } catch {}
  const total = Array.isArray(manifest?.files) ? manifest.files.length : 0;
  const missing = total ? manifest.files.map((f) => f.year).filter((y) => !years.includes(y)) : [];
  // 大小对不上＝下载被截断，卡片上要能一眼看出来
  const badSize = [];
  if (Array.isArray(manifest?.files)) {
    for (const f of manifest.files) {
      if (!f.zstBytes || !years.includes(f.year)) continue;
      try { if (fs.statSync(path.join(DATA_DIR, `year-${f.year}.jsonl.zst`)).size !== f.zstBytes) badSize.push(f.year); } catch {}
    }
  }
  return {
    dir: DATA_DIR,
    zstd: zstdVersion(),
    years, count: years.length, bytes, badSize,
    manifest: manifest ? { tag: manifest.releaseTag, version: manifest.contentVersion, span: manifest.years, total } : null,
    missing,
    check: dataCheck,
  };
}

// 同一时间只允许一个更新任务，避免重复下载
let dataTask = null;
function runUpdater(args) {
  if (dataTask) return dataTask;
  dataTask = new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'tools', 'update-data.mjs'), ...args], {
      cwd: HERE,
      env: { ...process.env, ZIWEI_DATA: DATA_DIR },
    });
    let out = '';
    const cap = (c) => { out += c; if (out.length > 200000) out = out.slice(-200000); };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 10 * 60 * 1000);
    child.on('error', (e) => { clearTimeout(timer); dataTask = null; resolve({ ok: false, log: out + String(e.message) }); });
    child.on('close', (code) => { clearTimeout(timer); dataTask = null; resolve({ ok: code === 0, code, log: out }); });
  });
  return dataTask;
}

// 专业版：上游 final-edition 监控（启动查一次 + 每 24 小时一次，只比对不下载）
const PRO_RELEASE = 'https://github.com/Renhuai123/ziwei-doushu/releases/download/final-edition';
let proRemote = null;      // { ok, at, files, shards, error, newer }
let proRemoteAt = 0;

async function checkProRemote(force = false) {
  if (!force && Date.now() - proRemoteAt < 24 * 3600 * 1000) return proRemote;
  try {
    const r = await fetch(`${PRO_RELEASE}/MANIFEST.json`, { headers: { 'User-Agent': 'ziwei-local' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const m = await r.json();
    const files = (m.files || m.shards || []);
    const shards = files.filter((f) => /^jiazi-\d{2}-/.test(String(f.name || f.file || ''))).length;
    const local = proQuery.shardStatus();
    const newer = files
      .filter((f) => /^jiazi-\d{2}-/.test(String(f.name || f.file || '')))
      .filter((f) => {
        const jz = Number(String(f.name || f.file).slice(6, 8));
        const have = local[`jiazi-${String(jz).padStart(2, '0')}`];
        return have && f.sha256 && have.records === null;
      }).length;
    proRemote = { ok: true, at: new Date().toISOString(), version: m.version || m.tag || null, releasedAt: m.releasedAt || m.publishedAt || null, files: files.length, shards, newer };
  } catch (e) {
    proRemote = { ok: false, at: new Date().toISOString(), error: String(e.message || e) };
  }
  proRemoteAt = Date.now();
  return proRemote;
}

// 专业版：使用统计（哪些甲子片查得多 → 预取优先级）
const PRO_USAGE_FILE = path.join(HERE, 'data-pro', 'usage.json');
let proUsage = null;
function proUsageLoad() {
  if (proUsage) return proUsage;
  try { proUsage = JSON.parse(fs.readFileSync(PRO_USAGE_FILE, 'utf8')); } catch { proUsage = {}; }
  return proUsage;
}
function proUsageNote(jz, missing) {
  const u = proUsageLoad();
  const row = u[jz] || (u[jz] = { hits: 0, misses: 0 });
  if (missing) row.misses += 1; else row.hits += 1;
  row.lastAt = new Date().toISOString();
  try { fs.mkdirSync(path.dirname(PRO_USAGE_FILE), { recursive: true }); fs.writeFileSync(PRO_USAGE_FILE, JSON.stringify(u)); } catch {}
}

// 专业版：状态 / 安装任务（单任务串行，避免同时下几个 600MB）
let proJob = null;
const proCache = new Map();

// ── 预取：把「查过但缺片」的甲子片排队后台下好，避免下次再等 1 分钟 ──
// 队列来源：① 页面上遇到缺片自动入队（最优先，排最前）② 历史 miss 次数排序
// 保护：磁盘剩余 < PRO_MIN_FREE_GB（默认 30GB）就停；总共最多预取 PRO_PREFETCH_LIMIT（默认 12）片
const PRO_MIN_FREE_GB = Number(process.env.PRO_MIN_FREE_GB || 30);
const PRO_PREFETCH_LIMIT = Number(process.env.PRO_PREFETCH_LIMIT || 12);
const proQueue = [];        // 待下 jz（去重、按优先级）
let proPrefetchOn = process.env.PRO_PREFETCH !== '0';
let proPrefetchDone = 0;    // 本次进程已预取成功的片数

function diskFreeGB() {
  try {
    const s = spawnSync('df', ['-g', HERE], { encoding: 'utf8' });
    const line = String(s.stdout || '').trim().split('\n').pop() || '';
    const cols = line.split(/\s+/);
    return Number(cols[3]) || 0;
  } catch { return 0; }
}

function proInstalledJz() {
  const set = new Set();
  for (const name of Object.keys(proQuery.shardStatus())) set.add(Number(name.replace('jiazi-', '')));
  return set;
}

function proEnqueue(jz, front = false) {
  if (!Number.isInteger(jz) || jz < 0 || jz > 59) return;
  if (proInstalledJz().has(jz)) return;
  if (proJob && proJob.jz === jz && !proJob.done) return;
  const i = proQueue.indexOf(jz);
  if (i >= 0) { if (front && i > 0) { proQueue.splice(i, 1); proQueue.unshift(jz); } return; }
  if (front) proQueue.unshift(jz); else proQueue.push(jz);
}

function proPrefetchNext() {
  if (!proPrefetchOn) return;
  if (proJob && !proJob.done) return;                       // 串行
  if (proPrefetchDone >= PRO_PREFETCH_LIMIT) return;         // 上限保护
  if (!proQueue.length) return;
  if (diskFreeGB() < PRO_MIN_FREE_GB) {                      // 磁盘保护
    console.log(`专业版预取暂停：剩余磁盘 ${diskFreeGB()}GB < ${PRO_MIN_FREE_GB}GB`);
    return;
  }
  const jz = proQueue.shift();
  if (proInstalledJz().has(jz)) { proPrefetchNext(); return; }
  console.log(`专业版预取开始：jiazi-${String(jz).padStart(2, '0')}（队列剩 ${proQueue.length} 片）`);
  startProInstall(jz, true);
}

function startProInstall(jz, prefetch = false) {
  proJob = { jz, log: [], done: false, ok: null, startedAt: Date.now(), prefetch };
  const child = spawn(process.execPath, [path.join(HERE, 'tools', 'pro-install.mjs'), String(jz)], { cwd: HERE });
  const cap = (c) => {
    const s = String(c);
    proJob.log.push(s);
    if (proJob.log.length > 400) proJob.log = proJob.log.slice(-400);
  };
  child.stdout.on('data', cap);
  child.stderr.on('data', cap);
  child.on('error', (e) => { proJob.ok = false; proJob.done = true; cap(`\n${e.message}\n`); });
  child.on('close', (code) => {
    proJob.ok = code === 0;
    proJob.done = true;
    proJob.endedAt = Date.now();
    proCache.clear();
    if (code === 0) proPrefetchDone += 1;
    console.log(`专业版${prefetch ? '预取' : '安装'}${code === 0 ? '完成' : '失败'}：jiazi-${String(jz).padStart(2, '0')}`);
    setTimeout(proPrefetchNext, 2000);
  });
  return proJob;
}

function proStatus() {
  const chunks = proQuery.shardStatus();
  let bytes = 0;
  for (const v of Object.values(chunks)) bytes += v.bytes;
  const shards = Object.entries(chunks).map(([name, v]) => ({
    shard: name,
    jz: Number(name.replace('jiazi-', '')),
    days: v.chunks,
    records: v.records,
    bytes: v.bytes,
    builtAt: v.builtAt,
  }));
  const zst = spawnSync(ZSTD_BIN, ['--version'], { encoding: 'utf8' });
  return {
    ok: proQuery.staticReady(),
    dataDir: path.join(HERE, 'data-pro'),
    baseIndex: {
      calendar: fs.existsSync(path.join(HERE, 'data-pro', 'calendar.json')),
      eot: fs.existsSync(path.join(HERE, 'data-pro', 'eot.json')),
      cities: fs.existsSync(path.join(HERE, 'data-pro', 'cities.json')),
      days: proQuery.indexCoverage(),
    },
    shards,
    totalDays: shards.reduce((a, s) => a + s.days, 0),
    bytes,
    zstd: zst.status === 0 ? String(zst.stdout).trim() : null,
    remote: proRemote,
    prefetch: {
      enabled: proPrefetchOn,
      queue: proQueue.slice(),
      done: proPrefetchDone,
      limit: PRO_PREFETCH_LIMIT,
      minFreeGB: PRO_MIN_FREE_GB,
      freeGB: diskFreeGB(),
      usage: Object.entries(proUsageLoad())
        .map(([k, v]) => ({ jz: Number(k), hits: v.hits || 0, misses: v.misses || 0, lastAt: v.lastAt || null }))
        .sort((a, b) => (b.misses * 100 + b.hits) - (a.misses * 100 + a.hits)),
    },
    job: proJob ? { jz: proJob.jz, done: proJob.done, ok: proJob.ok, prefetch: !!proJob.prefetch, log: proJob.log.join('').slice(-20000) } : null,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/fc/')) {
    if (!fcEngine || !fcRoutes) {
      send(res, 503, JSON.stringify({ error: `预测台不可用：需要 Node ≥ 22.5（当前 ${process.versions.node}）` }), 'application/json; charset=utf-8');
      return;
    }
    return fcRoutes(req, res, url);
  }
  // ── 专业版（final-edition 甲子分片）──────────────────────────────
  if (req.method === 'GET' && (url.pathname === '/pro' || url.pathname === '/pro.html')) {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'pro.html'), 'utf8'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && url.pathname === '/api/pro/status') {
    return j(res, proStatus());
  }
  if (req.method === 'GET' && url.pathname === '/api/pro/city') {
    return j(res, { items: proQuery.searchCity(url.searchParams.get('q')) });
  }
  if (req.method === 'POST' && url.pathname === '/api/pro/chart') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        const b = JSON.parse(raw || '{}');
        let lon = b.lon === undefined || b.lon === '' ? null : Number(b.lon);
        let utc = b.utc === undefined || b.utc === '' ? 480 : Number(b.utc);
        if (b.city) {
          const hit = proQuery.searchCity(b.city)[0];
          if (!hit) throw new Error(`找不到地点「${b.city}」，可只填经度/时区`);
          if (lon === null) lon = hit.lon;
          if (b.utc === undefined || b.utc === '') utc = hit.utc ?? utc;
        }
        if (lon === null || Number.isNaN(lon)) throw new Error('缺少经度（可填城市名，或直接给经度）');
        const meta = proQuery.resolveKey({ date: b.date, time: b.time || '08:30', lon, utcOffsetMin: utc, gender: b.gender === 'female' ? 'female' : 'male' });
        const got = proQuery.readRecord({ jz: meta.jz, dayChunk: meta.dayChunk, key: meta.key });
        if (!got.ok) {
          proUsageNote(meta.jz, true);
          proEnqueue(meta.jz, true);       // 缺片立刻排到队首，后台自动下，不用等用户点
          setTimeout(proPrefetchNext, 300);
          return j(res, { ok: false, meta, install: got.needShard, reason: got.reason, autoQueued: proPrefetchOn,
            hint: `本机还没装 ${meta.shardFile}（甲子第 ${meta.jz} 片，约 600MB）——已自动排进后台预取队列，下好会自动出盘` });
        }
        proUsageNote(meta.jz, false);
        j(res, { ok: true, meta, lon, utc, record: got.record });
      } catch (e) {
        send(res, 400, JSON.stringify({ ok: false, error: String(e.message || e) }));
      }
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/pro/install') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      if (body.action === 'pause') { proPrefetchOn = false; return j(res, { ok: true, ...proStatus() }); }
      if (body.action === 'resume') { proPrefetchOn = true; setTimeout(proPrefetchNext, 100); return j(res, { ok: true, ...proStatus() }); }
      if (body.action === 'enqueue') {
        const arr = Array.isArray(body.jz) ? body.jz : [body.jz];
        for (const x of arr) proEnqueue(Number(x));
        setTimeout(proPrefetchNext, 100);
        return j(res, { ok: true, ...proStatus() });
      }
      const jz = Number(body.jz);
      if (!Number.isInteger(jz) || jz < 0 || jz > 59) return send(res, 400, JSON.stringify({ ok: false, error: 'jz 必须是 0-59' }));
      if (proJob && !proJob.done) {   // 正在下别的片：排到队首，下完接着下这片
        proEnqueue(jz, true);
        return j(res, { ok: true, queued: true, ...proStatus() });
      }
      if (proInstalledJz().has(jz)) return j(res, { ok: true, already: true, ...proStatus() });
      startProInstall(jz, false);
      j(res, { ok: true, job: { jz, done: false } });
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/data/status') {
    return j(res, dataStatus());
  }
  if (req.method === 'POST' && url.pathname === '/api/data/update') {
    if (dataTask) return send(res, 429, JSON.stringify({ ok: false, log: '已有更新任务在进行，请等它结束\n', ...dataStatus() }));
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      let mode = 'update';
      try { mode = JSON.parse(raw || '{}').mode || 'update'; } catch {}
      const args = mode === 'check' ? ['--check'] : mode === 'verify' ? ['--verify'] : [];
      const r = await runUpdater(args);
      if (mode !== 'verify') await checkRemoteData(); // 更新/检查后立刻刷新远端状态
      j(res, { ...r, ...dataStatus() });
    });
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/forecast' || url.pathname === '/forecast.html')) {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'forecast.html'), 'utf8'), 'text/html; charset=utf-8');
  }
  // D3：剥洋葱简洁版（旧 /forecast 保留为专家详情页）
  if (req.method === 'GET' && (url.pathname === '/forecast/lite' || url.pathname === '/forecast/lite.html')) {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'forecast-lite.html'), 'utf8'), 'text/html; charset=utf-8');
  }
  if (req.method === 'POST' && url.pathname === '/api/chart') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      try {
        j(res, await handleChart(JSON.parse(raw || '{}')));
      } catch (e) {
        send(res, 400, JSON.stringify({ error: String(e.message || e) }));
      }
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/compare') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      try {
        const b = JSON.parse(raw || '{}');
        const ca = await handleChart({ ...b.a, noReading: true });
        const cb = await handleChart({ ...b.b, noReading: true });
        j(res, compareCharts(ca, cb, b.mode));
      } catch (e) { send(res, 400, JSON.stringify({ error: String(e.message || e) })); }
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/ai') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      try {
        j(res, await handleAi(JSON.parse(raw || '{}')));
      } catch (e) {
        send(res, 400, JSON.stringify({ error: String(e.message || e) }));
      }
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/cezi') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try { j(res, buildCezi(JSON.parse(raw || '{}'))); }
      catch (e) { send(res, 400, JSON.stringify({ error: String(e.message || e) })); }
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/liuyao') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        j(res, buildLiuyao(JSON.parse(raw || '{}')));
      } catch (e) {
        send(res, 400, JSON.stringify({ error: String(e.message || e) }));
      }
    });
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const f = path.join(PUBLIC, 'index.html');
    return send(res, 200, fs.readFileSync(f, 'utf8'), 'text/html; charset=utf-8');
  }
  // 根目录静态资源 + 预测台拆出的前端模块（public/forecast/core.js、public/forecast/views/*.js）
  if (req.method === 'GET' && /^(?:\/[A-Za-z0-9_.-]+\.(?:js|css|svg|png)|\/forecast\/(?:views\/)?[A-Za-z0-9_-]+\.js)$/.test(url.pathname)) {
    const f = path.join(PUBLIC, url.pathname);
    if (!fs.existsSync(f)) return send(res, 404, 'not found', 'text/plain');
    const type = url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8'
      : url.pathname.endsWith('.css') ? 'text/css; charset=utf-8'
      : 'application/octet-stream';
    return send(res, 200, fs.readFileSync(f), type);
  }
  send(res, 404, 'not found', 'text/plain');
});

// 进程级兜底：哪怕某个 tick/请求抛了没人接的错，也别静默退出（退出会带走调度器）
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
process.on('exit', (code) => console.error(`[exit] code=${code} ${new Date().toISOString()}`));
// 注意：一旦挂了 SIGTERM/SIGINT 监听，node 的默认终止行为就没了，
// 必须自己 exit，否则 kill 会"打不死"这个进程（刚踩过）
const bye = (sig) => {
  console.error(`[signal] ${sig} ${new Date().toISOString()}`);
  try { fcEngine?.stop(); } catch {}
  process.exit(0);
};
process.on('SIGTERM', () => bye('SIGTERM'));
process.on('SIGINT', () => bye('SIGINT'));

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用：先跑 ./start.sh（会自动结束旧进程），或 PORT=8788 node server.mjs`);
    process.exit(1);
  }
  console.error('[server error]', e);
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`紫微斗数本地台 已启动： ${url}`);
  console.log(`数据集目录：${DATA_DIR}`);
  try {
    const n = fs.readdirSync(DATA_DIR).filter((f) => /^year-\d{4}\.jsonl\.zst$/.test(f)).length;
    console.log(n ? `数据文件：${n} 个年度` : `⚠ ${DATA_DIR} 里没有 year-*.jsonl.zst —— 能排盘/看八字，但出不了 13 维原文解读`);
  } catch {
    console.log(`⚠ 读不到数据集目录 ${DATA_DIR}（只影响 13 维原文解读）`);
  }
  const probe = spawnSync(ZSTD_BIN, ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    console.log(`⚠ 找不到 zstd（当前用 "${ZSTD_BIN}"）：13 维原文解读不可用。装法：macOS  brew install zstd ／ Ubuntu  apt install zstd ／ Windows 把 zstd.exe 放进来并用 ZSTD=路径 指定`);
  } else {
    console.log(`zstd：${String(probe.stdout).trim()}`);
  }
  if (fcEngine && !process.env.NO_SCHED) {
    fcEngine.start();
    console.log(`预测台：${FC_DB_FILE}（调度器已启动，NO_SCHED=1 可关）`);
  }
  // 专业版预取：启动 20 秒后按历史 miss 次数播种队列，之后每 60 秒巡查一次（串行、有磁盘和数量上限）
  if (proPrefetchOn) {
    setTimeout(() => {
      const u = proUsageLoad();
      const miss = Object.entries(u)
        .filter(([, v]) => (v.misses || 0) > 0)
        .sort((a, b) => (b[1].misses || 0) - (a[1].misses || 0))
        .map(([k]) => Number(k));
      for (const jz of miss) proEnqueue(jz);
      if (miss.length) console.log(`专业版预取：按历史命中情况排了 ${miss.length} 片`);
      proPrefetchNext();
      setInterval(proPrefetchNext, 60 * 1000);
    }, 20000);
  }
  // 专业版上游监控：启动 8 秒后查一次，之后每 24 小时一次（PRO_NO_CHECK=1 可关）
  if (!process.env.PRO_NO_CHECK) {
    setTimeout(() => {
      const loopPro = async () => {
        const r = await checkProRemote(true);
        console.log(r.ok ? `专业版上游：final-edition ${r.shards} 个分片${r.version ? `（${r.version}）` : ''}` : `专业版上游检查失败：${r.error}`);
        setTimeout(loopPro, 24 * 3600 * 1000);
      };
      loopPro();
    }, 8000);
  }
  // 数据集远端体检：启动 5 秒后查一次；成功则 24 小时后再查，失败 30 分钟后重试（只比对，不下载）
  if (!process.env.NO_DATA_CHECK) {
    const DAY = 24 * 3600 * 1000;
    const RETRY = 30 * 60 * 1000;
    const loop = (delay) => setTimeout(async () => {
      const c = await checkRemoteData();
      if (c) {
        if (!c.ok) console.log(`数据集检查失败：${c.error}（30 分钟后重试，不影响本地使用）`);
        else if (c.needsUpdate) console.log(`数据集有更新：远端 ${c.tag}${c.newYears.length ? `，新增 ${c.newYears.join(' ')}` : ''}`);
        else console.log(`数据集已是最新（${c.tag}）`);
      }
      loop(c && c.ok ? DAY : RETRY);
    }, delay);
    loop(5000);
  }
  if (!process.env.NO_OPEN) {
    import('node:child_process').then(({ spawn }) => {
      const plat = process.platform;
      if (plat === 'win32') {
        // start 是 cmd 内建命令，不能直接 spawn
        spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn(plat === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
      }
    });
  }
});

// 术数组（占卜派）：六爻 / 八字 / 紫微，全部用「目标时段的起点」起卦起盘。
// 关键约束：同一条 ts 重算必须给出完全相同的结果（不用随机数、不用当前时刻），
// 否则回测和复核都无从谈起。所有输入只来自 ts。
// 打分 → 概率 → 涨跌幅，统一口径（与统计组共用）：
//   score ∈ [-1, 1]；p_up = clamp(0.5 + 0.05*score, 0.35, 0.65)；pct = (p_up-0.5)*2*ATR
// 这三条线的措辞与判断都由规则机械生成，明确标注为「规则断语」，不是人解卦。

import lunarPkg from 'lunar-javascript';
import { astro } from 'iztro';
import { decodePan, timeQiGua } from 'iching-shifa';

const { Solar } = lunarPkg;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const WX_SHENG = { 木: '火', 火: '土', 土: '金', 金: '水', 水: '木' }; // A 生 B
const WX_KE = { 木: '土', 土: '水', 水: '火', 火: '金', 金: '木' };   // A 克 B
const ZHI_WX = { 子: '水', 丑: '土', 寅: '木', 卯: '木', 辰: '土', 巳: '火', 午: '火', 未: '土', 申: '金', 酉: '金', 戌: '土', 亥: '水' };
const GAN_WX = { 甲: '木', 乙: '木', 丙: '火', 丁: '火', 戊: '土', 己: '土', 庚: '金', 辛: '金', 壬: '水', 癸: '水' };

export const DIVINE_MODELS = ['liuyao', 'bazi', 'ziwei', 'cezi'];
export const DIVINE_LABEL = { liuyao: '六爻', bazi: '八字', ziwei: '紫微', cezi: '测字' };

// ts → 北京时间（UTC+8）年月日时分。起卦一律用东八区，换机器也不会变结果。
function bj(ts) {
  const d = new Date(ts + 8 * 3600e3);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}

// ---------- 六爻：时刻起卦，用神取妻财（问价） ----------
export function liuyaoScore(ts) {
  const p = bj(ts);
  const lunar = Solar.fromYmdHms(p.y, p.m, p.d, p.h, 0, 0).getLunar();
  const lm = Math.abs(Number(lunar.getMonth()));
  const ld = lunar.getDay();
  const yaoStr = timeQiGua(p.y, p.m, p.d, p.h, lm, ld, lunar.getYearInGanZhi().slice(-1), lunar.getTimeZhi());
  const pan = decodePan(yaoStr, { year: p.y, month: p.m, day: p.d, hour: p.h, minute: 0 });

  const monthZhi = String(pan.ganZhiMonth.gz).slice(-1);
  const dayZhi = String(pan.ganZhiDay.gz).slice(-1);
  // dayKong 是字符串「子丑」，不是数组
  const kong = [String(pan.dayKong || '')[0], String(pan.dayKong || '')[1]].filter(Boolean);
  const yaoList = pan.benGua.yaoList.map((x) => {
    const zhi = String(x.naJia || '').slice(-1);
    return { ...x, zhi, isKong: kong.includes(zhi), isPo: relZhi(zhi, monthZhi) === '冲' };
  });
  // 用神＝妻财；妻财没上卦就用世爻（占财无财爻，按世爻论）
  const cai = yaoList.filter((x) => x.liuQin === '妻财');
  const use = cai.find((x) => !x.isKong) || cai[0] || yaoList.find((x) => x.shiYing === '世');
  if (!use) return { score: 0, detail: '卦盘异常，取中性' };

  const monthRel = judge(use.wuXing, ZHI_WX[monthZhi]);
  const dayRel = judge(use.wuXing, ZHI_WX[dayZhi]);
  let strength = ({ 旺: 2, 相: 1.5, 休: 0, 囚: -1, 死: -1.5 })[monthRel] || 0;
  strength += ({ 旺: 2, 相: 1.5, 休: 0, 囚: -1, 死: -1.5 })[dayRel] || 0;
  if (use.isKong) strength -= 1;
  if (use.isPo) strength -= 1;
  if (use.isMoving) strength += 0.5; // 动则有力，主事将变

  const detail = `「${pan.benGua.guaName}」之「${pan.zhiGua?.guaName || '（无变）'}」，`
    + `${cai.length ? `妻财第${use.position}爻 ${use.naJia}${use.wuXing}` : '妻财未上卦，取世爻'}，`
    + `月建${monthZhi}${monthRel ? `（${monthRel}）` : ''}、日辰${dayZhi}${dayRel ? `（${dayRel}）` : ''}`
    + `${use.isKong ? '，旬空' : ''}${use.isPo ? '，月破' : ''}${use.isMoving ? '，动爻' : ''}`;
  return { score: clamp(strength / 3.5, -1, 1), detail, raw: { strength, monthRel, dayRel } };
}

function relZhi(a, b) { return ZHI_CHONG.includes(a + b) || ZHI_CHONG.includes(b + a) ? '冲' : ''; }
const ZHI_CHONG = ['子午', '丑未', '寅申', '卯酉', '辰戌', '巳亥'];

// 五行对「令」的关系：同我旺、令生我相、我生令休、我克令囚、令克我死
function judge(me, ling) {
  if (!me || !ling) return '';
  if (ling === me) return '旺';
  if (WX_SHENG[ling] === me) return '相';
  if (WX_SHENG[me] === ling) return '休';
  if (WX_KE[me] === ling) return '囚';
  if (WX_KE[ling] === me) return '死';
  return '';
}

// ---------- 八字：时刻四柱，看财星与日主能不能担 ----------
export function baziScore(ts) {
  const p = bj(ts);
  const ec = Solar.fromYmdHms(p.y, p.m, p.d, p.h, 0, 0).getLunar().getEightChar();
  const me = GAN_WX[ec.getDayGan()];
  const cai = WX_KE[me];                 // 我克者为财
  const shi = WX_SHENG[me];              // 我生者为食伤（生财之源）
  const yin = Object.keys(WX_SHENG).find((k) => WX_SHENG[k] === me); // 生我者为印

  const gan = [ec.getYearGan(), ec.getMonthGan(), ec.getDayGan(), ec.getTimeGan()];
  const zhi = [ec.getYearZhi(), ec.getMonthZhi(), ec.getDayZhi(), ec.getTimeZhi()];
  const w = [1, 3, 1, 1]; // 月支权重最高，其余地支与天干各 1
  const countEl = (el) => zhi.reduce((s, z, i) => s + (ZHI_WX[z] === el ? w[i] : 0), 0)
    + gan.reduce((s, g) => s + (GAN_WX[g] === el ? 1 : 0), 0);

  const F = countEl(cai);   // 财星
  const G = countEl(shi);   // 食伤（财源）
  const B = countEl(me);    // 比劫（夺财）
  const S = countEl(yin) + B; // 日主+印 = 身的力量
  const monthWx = ZHI_WX[ec.getMonthZhi()];

  let score = 0;
  if (monthWx === cai) score += 1.0;
  else if (WX_SHENG[monthWx] === cai) score += 0.6;
  else if (WX_KE[monthWx] === cai) score -= 0.8;
  score += Math.min(F, 4) * 0.22;
  score += Math.min(G, 3) * 0.15;
  score -= Math.min(B, 3) * 0.28;
  if (S < 2.5) score -= (2.5 - S) * 0.22; // 财多身弱，反主耗

  const detail = `日主${ec.getDayGan()}（${me}），财星为${cai}，月令${ec.getMonthZhi()}（${monthWx}）`
    + `${monthWx === cai ? '，财得令' : WX_SHENG[monthWx] === cai ? '，月令生财' : WX_KE[monthWx] === cai ? '，月令克财' : ''}；`
    + `财${F}处、食伤${G}处、比劫${B}处、身${S}处`;
  return { score: clamp(score, -1, 1), detail, raw: { F, G, B, S } };
}

// ---------- 紫微：时刻盘，看财帛宫主星庙旺与四化 ----------
const BRIGHT = { 庙: 1.5, 旺: 1, 得: 0.5, 利: 0, 平: -0.5, 不: -1, 陷: -1.5 };
const MUTAGEN = { 禄: 2, 权: 1, 科: 0.5, 忌: -2 };
const SHA = ['擎羊', '陀罗', '火星', '铃星', '地空', '地劫'];

export function ziweiScore(ts) {
  const p = bj(ts);
  const ti = Math.floor((p.h + 1) / 2) % 12; // 0=子时
  const chart = astro.bySolar(`${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`, ti, '男', true, 'zh-CN');
  const cai = chart.palaces.find((x) => x.name === '财帛');
  if (!cai) return { score: 0, detail: '财帛宫未取到，取中性' };

  let score = 0;
  const stars = [];
  for (const s of cai.majorStars || []) {
    score += BRIGHT[s.brightness] ?? 0;
    if (s.mutagen) score += MUTAGEN[s.mutagen] || 0;
    stars.push(`${s.name}${s.brightness ? `(${s.brightness})` : ''}${s.mutagen ? `化${s.mutagen}` : ''}`);
  }
  const sha = (cai.minorStars || []).filter((s) => SHA.includes(s.name));
  score -= sha.length * 0.8;
  for (const s of cai.minorStars || []) if (s.mutagen) score += MUTAGEN[s.mutagen] || 0;

  const detail = `财帛宫（${cai.heavenlyStem}${cai.earthlyBranch}）：`
    + `${stars.length ? stars.join('、') : '无主星（借对宫）'}`
    + `${sha.length ? `；煞星 ${sha.map((s) => s.name).join('、')}` : '；无煞'}`;
  return { score: clamp(score / 4, -1, 1), detail, raw: { score } };
}

// ---------- 测字：取「时支」那个字（子丑寅…亥）来测 ----------
// 机器不能替你造字，但时刻本身带一个字：地支。同一个小时永远测同一个字，
// 笔画按宋系字形（干支 22 字直取笔画，不做偏旁归并）。
const ZHI_STROKES = { 子: 3, 丑: 4, 寅: 11, 卯: 5, 辰: 7, 巳: 3, 午: 4, 未: 5, 申: 5, 酉: 7, 戌: 6, 亥: 6 };
const ZHI_ORDER = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const TRIGRAM = {
  1: ['乾', [1, 1, 1]], 2: ['兑', [1, 1, 0]], 3: ['离', [1, 0, 1]], 4: ['震', [1, 0, 0]],
  5: ['巽', [0, 1, 1]], 6: ['坎', [0, 1, 0]], 7: ['艮', [0, 0, 1]], 8: ['坤', [0, 0, 0]],
};
const WX_OF_TRIGRAM = { 乾: '金', 兑: '金', 离: '火', 震: '木', 巽: '木', 坎: '水', 艮: '土', 坤: '土' };

export function ceziScore(ts) {
  const p = bj(ts);
  const lunar = Solar.fromYmdHms(p.y, p.m, p.d, p.h, 0, 0).getLunar();
  const zhi = lunar.getTimeZhi();
  const zi = ZHI_ORDER.includes(zhi) ? zhi : '子';
  const strokes = ZHI_STROKES[zi];
  const zhiNum = ZHI_ORDER.indexOf(zi) + 1;

  const upN = (strokes % 8) || 8;
  const lowN = ((strokes + zhiNum) % 8) || 8;
  const dongNum = ((strokes + zhiNum) % 6) || 6;
  const [upName, upBits] = TRIGRAM[upN];
  const [lowName, lowBits] = TRIGRAM[lowN];
  const bits = [...lowBits, ...upBits]; // 初爻 → 上爻
  const yaoStr = bits.map((b, i) => (i + 1 === dongNum ? (b ? '9' : '6') : (b ? '7' : '8'))).join('');
  const pan = decodePan(yaoStr, { year: p.y, month: p.m, day: p.d, hour: p.h, minute: 0 });

  // 动爻在内卦则内卦为用、外卦为体
  const neiIsYong = dongNum <= 3;
  const tiName = neiIsYong ? upName : lowName;
  const yongName = neiIsYong ? lowName : upName;
  const tiWx = WX_OF_TRIGRAM[tiName];
  const yongWx = WX_OF_TRIGRAM[yongName];
  const rel = relWx(tiWx, yongWx);
  const score = { '用生体': 1, 体克用: 0.6, 比和: 0.4, 体生用: -0.6, 用克体: -1 }[rel] ?? 0;

  const detail = `字「${zi}」${strokes} 画，上${upName}下${lowName}，动第${dongNum}爻，「${pan.benGua.guaName}」之「${pan.zhiGua.guaName}」，`
    + `体${tiName}${tiWx}、用${yongName}${yongWx}，${rel}`;
  return { score: clamp(score, -1, 1), detail, raw: { zi, strokes, dongNum, rel } };
}

function relWx(a, b) {
  if (a === b) return '比和';
  if (WX_SHENG[a] === b) return '体生用';
  if (WX_SHENG[b] === a) return '用生体';
  if (WX_KE[a] === b) return '体克用';
  if (WX_KE[b] === a) return '用克体';
  return '比和';
}

// 统一入口
export function divineScore(kind, ts) {
  if (kind === 'liuyao') return liuyaoScore(ts);
  if (kind === 'bazi') return baziScore(ts);
  if (kind === 'ziwei') return ziweiScore(ts);
  if (kind === 'cezi') return ceziScore(ts);
  return { score: 0, detail: '未知术数' };
}

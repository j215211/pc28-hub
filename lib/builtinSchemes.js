'use strict';
/**
 * 系统内置预测方案（28 种）
 *   - 只用本地开奖数据推导，不依赖上游算法，因此不会与三方预测源冲突
 *   - 每种方案给出「单双 + 大小」下期判断，并按自身优势维度组合成双组
 *   - 用历史开奖做逐期走查（walk-forward）评分，排名后加权聚合推荐最优双组
 *   - 目标期赛前快照、逐方案双组与聚合共识写入 data/predictions.db，开奖后复核
 */
const path = require('path');
const dabai = require('./dabai');
const ledger = require('./predictionLog');

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];
// 3 个 0-9 数字的和值分布固定：大单/小双 23.1%，大双/小单 26.9%。
// 因此「大双+小单」天然覆盖 53.8%，是最优静态对角；不能按 25% 均匀处理。
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const BACKTEST_ISSUES = 30;
const KEEP_ISSUES = 260;
const MIN_SAMPLE = 20;
const EVAL_WINDOW = 900;

const parity = (sum) => (sum % 2 ? '单' : '双');
const size = (sum) => (sum >= 14 ? '大' : '小');
const other = (v) => (v === '大' ? '小' : v === '小' ? '大' : v === '单' ? '双' : '单');
const last = (a) => a[a.length - 1];
const lastN = (a, n) => a.slice(Math.max(0, a.length - n));

function majority(values, keys) {
  let a = 0, b = 0;
  for (const v of values) {
    if (v === keys[0]) a++;
    else if (v === keys[1]) b++;
  }
  return a >= b ? keys[0] : keys[1];
}

function minority(values, keys) {
  let a = 0, b = 0;
  for (const v of values) {
    if (v === keys[0]) a++;
    else if (v === keys[1]) b++;
  }
  return a < b ? keys[0] : keys[1];
}

function streak(seq) {
  if (!seq.length) return { last: null, len: 0 };
  const v = last(seq);
  let len = 0;
  for (let i = seq.length - 1; i >= 0; i--) {
    if (seq[i] === v) len++;
    else break;
  }
  return { last: v, len };
}

function markov(seq, keys) {
  if (seq.length < 4) return last(seq) || keys[0];
  const from = last(seq);
  const counts = {};
  counts[keys[0]] = 0;
  counts[keys[1]] = 0;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i - 1] === from && counts[seq[i]] != null) counts[seq[i]]++;
  }
  if (!counts[keys[0]] && !counts[keys[1]]) return from;
  return counts[keys[0]] >= counts[keys[1]] ? keys[0] : keys[1];
}

/** 二阶马尔可夫：状态为「前两期方向」，样本不足时退回一阶 */
function markov2(seq, keys) {
  if (seq.length < 8) return markov(seq, keys);
  const a = seq[seq.length - 2];
  const b = seq[seq.length - 1];
  const counts = { [keys[0]]: 1, [keys[1]]: 1 };
  for (let i = 2; i < seq.length; i++) {
    if (seq[i - 2] === a && seq[i - 1] === b && counts[seq[i]] != null) counts[seq[i]]++;
  }
  return counts[keys[0]] >= counts[keys[1]] ? keys[0] : keys[1];
}

/** 历史中「上期和值相同」之后，下一期单双/大小的多数；无样本时跟随上期方向 */
function nextAfterSum(h, dim, keys) {
  const target = Number(last(h).sum);
  const base = dim === 'oe' ? parity(target) : size(target);
  const counts = { [keys[0]]: 4, [keys[1]]: 4 };
  counts[base] += 1;
  for (let i = 1; i < h.length; i++) {
    if (Number(h[i - 1].sum) !== target) continue;
    const v = dim === 'oe' ? parity(h[i].sum) : size(h[i].sum);
    if (counts[v] != null) counts[v]++;
  }
  return counts[keys[0]] >= counts[keys[1]] ? keys[0] : keys[1];
}

/** 四组合（大单/大双/小单/小双）转移：上期组合相同后的下一期方向多数 */
function comboMarkov(h, dim) {
  const from = last(h).combo;
  const base = dim === 'oe' ? from[1] : from[0];
  const keys = dim === 'oe' ? ['单', '双'] : ['大', '小'];
  const counts = { [keys[0]]: 1, [keys[1]]: 1 };
  counts[base] += 1;
  for (let i = 1; i < h.length; i++) {
    const prev = h[i - 1].combo;
    if (!prev || prev !== from) continue;
    const v = dim === 'oe' ? h[i].combo[1] : h[i].combo[0];
    if (counts[v] != null) counts[v]++;
  }
  return counts[keys[0]] >= counts[keys[1]] ? keys[0] : keys[1];
}

function avgSums(draws) {
  if (!draws.length) return 0;
  return draws.reduce((s, d) => s + Number(d.sum || 0), 0) / draws.length;
}

/**
 * 近期命中率的指数衰减估计：越近的样本权重越高，并向 50% 收缩，避免小样本暴走。
 * dim: oe | bs | pair
 */
function decayAcc(samples, dim, half) {
  const h = half || 40;
  const start = Math.max(0, samples.length - 240);
  let win = 0, tot = 0;
  for (let i = start; i < samples.length; i++) {
    const s = samples[i];
    const w = Math.pow(0.5, (samples.length - 1 - i) / h);
    const sum = Number(s.sum);
    const hit = dim === 'pair' ? s.hit : dim === 'oe' ? s.oe === parity(sum) : s.bs === size(sum);
    tot += w;
    if (hit) win += w;
  }
  return (win + 4) / (tot + 8);
}

/** 当前连开长度为 len 时，历史上下一期延续的比例（Beta 平滑） */
function condSame(seq, len, back) {
  if (!seq.length || len < 1) return 0.5;
  let same = 6, diff = 6;
  const from = Math.max(1, seq.length - (back || 600));
  for (let i = from; i < seq.length - 1; i++) {
    let l = 1;
    for (let j = i - 1; j >= 0 && seq[j] === seq[i]; j--) l++;
    if (l !== len) continue;
    if (seq[i + 1] === seq[i]) same++; else diff++;
  }
  return same / (same + diff);
}

/** 近 window 期的整体延续率（不看连开长度） */
function persistRate(seq, window) {
  const from = Math.max(1, seq.length - (window || 120));
  let same = 0, total = 0;
  for (let i = from; i < seq.length; i++) {
    total++;
    if (seq[i] === seq[i - 1]) same++;
  }
  return (same + 8) / (total + 16);
}

/** 28 种方案定义；fn(history) → {oe, bs} */
const SCHEMES = [
  {
    id: 'b01', name: '顺势跟随', focus: 'auto', desc: '沿用上期和值的大小与单双',
    fn: (h) => ({ oe: parity(last(h).sum), bs: size(last(h).sum) }),
  },
  {
    id: 'b02', name: '全面反转', focus: 'auto', desc: '与上期大小、单双全部相反',
    fn: (h) => ({ oe: other(parity(last(h).sum)), bs: other(size(last(h).sum)) }),
  },
  {
    id: 'b03', name: '单双跟随 · 大小多数', focus: 'oe', desc: '单双跟随上期，大小取近 5 期多数',
    fn: (h) => ({
      oe: parity(last(h).sum),
      bs: majority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
  {
    id: 'b04', name: '单双反转 · 大小多数', focus: 'oe', desc: '单双反转上期，大小取近 5 期多数',
    fn: (h) => ({
      oe: other(parity(last(h).sum)),
      bs: majority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
  {
    id: 'b05', name: '大小跟随 · 单双多数', focus: 'bs', desc: '大小跟随上期，单双取近 3 期多数',
    fn: (h) => ({
      bs: size(last(h).sum),
      oe: majority(lastN(h, 3).map((d) => parity(d.sum)), ['单', '双']),
    }),
  },
  {
    id: 'b06', name: '大小反转 · 单双多数', focus: 'bs', desc: '大小反转上期，单双取近 3 期多数',
    fn: (h) => ({
      bs: other(size(last(h).sum)),
      oe: majority(lastN(h, 3).map((d) => parity(d.sum)), ['单', '双']),
    }),
  },
  {
    id: 'b07', name: '均值回归', focus: 'auto', desc: '近 5 期均值和偏离 13.5 时反向，单双取均值尾数',
    fn: (h) => {
      const avg = avgSums(lastN(h, 5));
      return { bs: avg > 13.5 ? '小' : '大', oe: parity(Math.round(avg)) };
    },
  },
  {
    id: 'b08', name: '趋势延续', focus: 'bs', desc: '近 3 期均值高于前 3 期看大，否则看小；单双跟随上期',
    fn: (h) => {
      const a = avgSums(lastN(h, 3));
      const b = avgSums(h.slice(Math.max(0, h.length - 6), Math.max(0, h.length - 3))) || a;
      return { bs: a >= b ? '大' : '小', oe: parity(last(h).sum) };
    },
  },
  {
    id: 'b09', name: '首号映射', focus: 'auto', desc: '按上期第一个号码的单双与大小映射',
    fn: (h) => {
      const n = Number((last(h).num || [0])[0]) || 0;
      return { oe: n % 2 ? '单' : '双', bs: n >= 5 ? '大' : '小' };
    },
  },
  {
    id: 'b10', name: '三号映射', focus: 'auto', desc: '按上期第三个号码的单双与大小映射',
    fn: (h) => {
      const n = Number((last(h).num || [0, 0, 0])[2]) || 0;
      return { oe: n % 2 ? '单' : '双', bs: n >= 5 ? '大' : '小' };
    },
  },
  {
    id: 'b11', name: '单双近 5 多数', focus: 'oe', desc: '近 5 期单双多数，大小跟随上期',
    fn: (h) => ({
      oe: majority(lastN(h, 5).map((d) => parity(d.sum)), ['单', '双']),
      bs: size(last(h).sum),
    }),
  },
  {
    id: 'b12', name: '单双近 5 少数', focus: 'oe', desc: '近 5 期单双少数，大小反转上期',
    fn: (h) => ({
      oe: minority(lastN(h, 5).map((d) => parity(d.sum)), ['单', '双']),
      bs: other(size(last(h).sum)),
    }),
  },
  {
    id: 'b13', name: '大小近 5 少数', focus: 'bs', desc: '近 5 期大小少数，单双跟随上期',
    fn: (h) => ({
      bs: minority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
      oe: parity(last(h).sum),
    }),
  },
  {
    id: 'b14', name: '连开延续', focus: 'auto', desc: '大小、单双都延续当前连开方向',
    fn: (h) => {
      const oe = streak(h.map((d) => parity(d.sum))).last;
      const bs = streak(h.map((d) => size(d.sum))).last;
      return { oe: oe || '单', bs: bs || '大' };
    },
  },
  {
    id: 'b15', name: '连开反转', focus: 'auto', desc: '大小、单双都押当前连开中断',
    fn: (h) => {
      const oe = streak(h.map((d) => parity(d.sum))).last;
      const bs = streak(h.map((d) => size(d.sum))).last;
      return { oe: other(oe || '单'), bs: other(bs || '大') };
    },
  },
  {
    id: 'b16', name: '马尔可夫 · 单双', focus: 'oe', desc: '按历史「单双 → 下期单双」转移概率，大小跟随上期',
    fn: (h) => ({
      oe: markov(h.map((d) => parity(d.sum)), ['单', '双']),
      bs: size(last(h).sum),
    }),
  },
  {
    id: 'b17', name: '马尔可夫 · 大小', focus: 'bs', desc: '按历史「大小 → 下期大小」转移概率，单双跟随上期',
    fn: (h) => ({
      bs: markov(h.map((d) => size(d.sum)), ['大', '小']),
      oe: parity(last(h).sum),
    }),
  },
  {
    id: 'b18', name: '单双冷门回补', focus: 'oe', desc: '近 20 期出现较少的单双，大小取近 5 期多数',
    fn: (h) => ({
      oe: minority(lastN(h, 20).map((d) => parity(d.sum)), ['单', '双']),
      bs: majority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
  {
    id: 'b19', name: '大小冷门回补', focus: 'bs', desc: '近 20 期出现较少的大小，单双取近 5 期多数',
    fn: (h) => ({
      bs: minority(lastN(h, 20).map((d) => size(d.sum)), ['大', '小']),
      oe: majority(lastN(h, 5).map((d) => parity(d.sum)), ['单', '双']),
    }),
  },
  {
    id: 'b20', name: '差值动量', focus: 'auto', desc: '相邻两期和值上升看大、下降看小；单双按差值奇偶',
    fn: (h) => {
      if (h.length < 2) return { oe: parity(last(h).sum), bs: size(last(h).sum) };
      const diff = Number(last(h).sum) - Number(h[h.length - 2].sum);
      return { oe: Math.abs(diff) % 2 ? '单' : '双', bs: diff >= 0 ? '大' : '小' };
    },
  },
  {
    id: 'b21', name: '二阶马尔可夫 · 单双', focus: 'oe', desc: '按历史「前两期单双 → 下期单双」转移概率，大小跟随上期',
    fn: (h) => ({
      oe: markov2(h.map((d) => parity(d.sum)), ['单', '双']),
      bs: size(last(h).sum),
    }),
  },
  {
    id: 'b22', name: '二阶马尔可夫 · 大小', focus: 'bs', desc: '按历史「前两期大小 → 下期大小」转移概率，单双跟随上期',
    fn: (h) => ({
      bs: markov2(h.map((d) => size(d.sum)), ['大', '小']),
      oe: parity(last(h).sum),
    }),
  },
  {
    id: 'b23', name: '同和值后继 · 单双', focus: 'oe', desc: '历史上与上期和值相同时的下一期单双多数，大小跟随上期',
    fn: (h) => ({
      oe: nextAfterSum(h, 'oe', ['单', '双']),
      bs: size(last(h).sum),
    }),
  },
  {
    id: 'b24', name: '同和值后继 · 大小', focus: 'bs', desc: '历史上与上期和值相同时的下一期大小多数，单双跟随上期',
    fn: (h) => ({
      bs: nextAfterSum(h, 'bs', ['大', '小']),
      oe: parity(last(h).sum),
    }),
  },
  {
    id: 'b25', name: '组合转移 · 单双', focus: 'oe', desc: '按历史「四组合 → 下期」转移，取下期单双多数；大小取近 5 期多数',
    fn: (h) => ({
      oe: comboMarkov(h, 'oe'),
      bs: majority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
  {
    id: 'b26', name: '组合转移 · 大小', focus: 'bs', desc: '按历史「四组合 → 下期」转移，取下期大小多数；单双取近 5 期多数',
    fn: (h) => ({
      bs: comboMarkov(h, 'bs'),
      oe: majority(lastN(h, 5).map((d) => parity(d.sum)), ['单', '双']),
    }),
  },
  {
    id: 'b27', name: '短长均值偏离', focus: 'auto', desc: '近 10 期均值高于近 30 期时看小回补，否则看大；单双取近 10 期多数反转',
    fn: (h) => {
      const s10 = avgSums(lastN(h, 10));
      const s30 = avgSums(lastN(h, 30)) || s10;
      return {
        bs: s10 > s30 ? '小' : '大',
        oe: other(majority(lastN(h, 10).map((d) => parity(d.sum)), ['单', '双'])),
      };
    },
  },
  {
    id: 'b28', name: '近 10 混合', focus: 'auto', desc: '单双取近 10 期多数，大小取近 10 期少数',
    fn: (h) => ({
      oe: majority(lastN(h, 10).map((d) => parity(d.sum)), ['单', '双']),
      bs: minority(lastN(h, 10).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
];

function pairFor(pred, focus, oeEdge, bsEdge) {
  let dim = focus;
  if (dim === 'auto') dim = oeEdge > bsEdge ? 'oe' : 'bs';
  if (dim === 'oe') {
    return [pred.bs + pred.oe, other(pred.bs) + pred.oe];
  }
  return [pred.bs + pred.oe, pred.bs + other(pred.oe)];
}

function pairCover(cells) {
  if (cells[0][0] === cells[1][0]) return '覆盖「' + cells[0][0] + '」';
  if (cells[0][1] === cells[1][1]) return '覆盖「' + cells[0][1] + '」';
  return '对角两组';
}

function scoreOf(hit10, hit20, hitN20, rate, n, streakDir, streakLen) {
  let score = 0.5 * (hit10 / 10) + 0.3 * (hit20 / hitN20) + 0.2 * (rate / 100);
  if (streakDir === 'hit' && streakLen >= 2) score += Math.min(0.06, 0.02 * streakLen);
  if (streakDir === 'miss' && streakLen >= 2) score -= Math.min(0.10, 0.03 * streakLen);
  if (n < 10) score *= 0.9;
  return Math.round(Math.max(0, Math.min(1, score)) * 1000) / 10;
}

/** 逐期走查评估 28 种方案 */
function evaluateSchemes(draws) {
  // 只回看最近一段历史：走查是 O(n²)，窗口限定在 900 期即可反映方案近期状态
  const data = draws.length > EVAL_WINDOW ? draws.slice(-EVAL_WINDOW) : draws;
  const n = data.length;
  const warm = Math.min(30, Math.max(8, Math.floor(n / 10)));
  const schemes = SCHEMES.map((def) => {
    const samples = [];
    let oeWin = 0, bsWin = 0;
    for (let i = warm; i < n - 1; i++) {
      const hist = data.slice(0, i + 1);
      let pred;
      try { pred = def.fn(hist); } catch (e) { pred = null; }
      if (!pred || !pred.oe || !pred.bs) continue;
      const actualDraw = data[i + 1];
      const actual = { oe: parity(actualDraw.sum), bs: size(actualDraw.sum), dg: actualDraw.combo };
      const oeHit = pred.oe === actual.oe;
      const bsHit = pred.bs === actual.bs;
      if (oeHit) oeWin++;
      if (bsHit) bsWin++;
      const cnt = samples.length + 1;
      const oeEdge = Math.abs((oeWin / cnt) * 100 - 50);
      const bsEdge = Math.abs((bsWin / cnt) * 100 - 50);
      const cells = pairFor(pred, def.focus, oeEdge, bsEdge);
      const hit = cells.indexOf(actual.dg) >= 0;
      samples.push({
        issue: String(actualDraw.issue),
        pred: cells[0] + '+' + cells[1],
        cells,
        oe: pred.oe,
        bs: pred.bs,
        actual: actual.dg,
        sum: actualDraw.sum,
        hit,
      });
    }

    const total = samples.length;
    let oeHitN = 0, bsHitN = 0, pairHitN = 0;
    for (const s of samples) {
      const sum = Number(s.sum);
      if (s.oe === parity(sum)) oeHitN++;
      if (s.bs === size(sum)) bsHitN++;
      if (s.hit) pairHitN++;
    }
    const oeRate = total ? Math.round((oeHitN / total) * 1000) / 10 : 0;
    const bsRate = total ? Math.round((bsHitN / total) * 1000) / 10 : 0;
    const pairRate = total ? Math.round((pairHitN / total) * 1000) / 10 : 0;
    const last10 = samples.slice(-10);
    const last20 = samples.slice(-20);
    const hit10 = last10.filter((s) => s.hit).length;
    const hit20 = last20.filter((s) => s.hit).length;
    const hitN20 = Math.min(20, total) || 1;
    let st = { dir: null, len: 0 };
    if (samples.length) {
      const dir = last(samples).hit;
      let len = 0;
      for (let i = samples.length - 1; i >= 0; i--) {
        if (samples[i].hit === dir) len++;
        else break;
      }
      st = { dir: dir ? 'hit' : 'miss', len };
    }
    const score = scoreOf(hit10, hit20, hitN20, pairRate, total, st.dir, st.len);
    // 动态评分：以近期指数衰减命中为主，长期命中率只做稳定项，避免“追高分”
    const accOe = decayAcc(samples, 'oe');
    const accBs = decayAcc(samples, 'bs');
    const accPair = decayAcc(samples, 'pair');
    const dynScore = Math.round((0.55 * accPair + 0.25 * accOe + 0.2 * accBs) * 1000) / 10;
    const blended = Math.round((0.65 * dynScore + 0.35 * score) * 10) / 10;

    let next = null;
    if (n) {
      try { next = def.fn(data); } catch (e) { next = null; }
    }
    if (next) {
      const oeEdge = Math.abs(oeRate - 50);
      const bsEdge = Math.abs(bsRate - 50);
      const cells = pairFor(next, def.focus, oeEdge, bsEdge);
      next = {
        oe: next.oe,
        bs: next.bs,
        cells,
        pair: cells[0] + '+' + cells[1],
        cover: pairCover(cells),
        dim: def.focus === 'oe' ? 'oe' : def.focus === 'bs' ? 'bs' : (oeEdge > bsEdge ? 'oe' : 'bs'),
      };
    }

    return {
      id: def.id,
      name: def.name,
      desc: def.desc,
      focus: def.focus,
      score: blended,
      dynScore,
      n: total,
      oeHits: oeHitN,
      bsHits: bsHitN,
      pairHits: pairHitN,
      oeRate,
      bsRate,
      pairRate,
      hit10,
      hit20,
      rate10: total ? Math.round((hit10 / Math.min(10, total)) * 1000) / 10 : 0,
      rate20: total ? Math.round((hit20 / hitN20) * 1000) / 10 : 0,
      streak: st,
      accOe: Math.round(accOe * 1000) / 10,
      accBs: Math.round(accBs * 1000) / 10,
      accPair: Math.round(accPair * 1000) / 10,
      weightOe: Math.exp(8 * (accOe - 0.5)),
      weightBs: Math.exp(8 * (accBs - 0.5)),
      recent: samples.slice(-30),
      next,
    };
  });

  schemes.sort((a, b) => b.score - a.score);

  // 动态聚合：每个方案按「单双 / 大小」各自的近期命中率取权重，
  // 不再只取固定前 8 名，避免高分方案全部押同一方向。
  const usable = schemes.filter((s) => s.next && s.n >= MIN_SAMPLE);
  const pool = usable.slice(0, 12);
  if (!pool.length) pool.push(...schemes.filter((s) => s.next).slice(0, 12));

  const cellW = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
  const oeW = { 单: 1, 双: 1 };
  const bsW = { 大: 1, 小: 1 };
  for (const s of pool) {
    const w = 0.2 + s.score / 100;
    for (const c of s.next.cells) cellW[c] += w;
    oeW[s.next.oe] += s.weightOe;
    bsW[s.next.bs] += s.weightBs;
  }

  // 单双 / 大小概率：动态权重 + 当前连开的条件概率 + 近 120 期整体延续率
  const oeSeq = data.map((d) => parity(d.sum));
  const bsSeq = data.map((d) => size(d.sum));
  const oeSt = streak(oeSeq);
  const bsSt = streak(bsSeq);
  let pOe = oeW.单 / (oeW.单 + oeW.双);
  let pBs = bsW.大 / (bsW.大 + bsW.小);
  const condOe = condSame(oeSeq, oeSt.len, 600);
  const condBs = condSame(bsSeq, bsSt.len, 600);
  const persOe = persistRate(oeSeq, 120);
  const persBs = persistRate(bsSeq, 120);
  const cw = oeSt.len >= 2 ? 0.2 : 0.08;
  pOe = pOe * (1 - cw) + condOe * cw;
  pBs = pBs * (1 - cw) + condBs * cw;
  pOe = pOe * 0.95 + persOe * 0.05;
  pBs = pBs * 0.95 + persBs * 0.05;
  // 向 50% 收缩，降低近期权重集中造成的系统性偏向
  pOe = 0.5 + (pOe - 0.5) * 0.75;
  pBs = 0.5 + (pBs - 0.5) * 0.75;
  pOe = Math.min(0.65, Math.max(0.35, pOe));
  pBs = Math.min(0.65, Math.max(0.35, pBs));

  // 四个组合：以固定和值分布为底，再叠加单双/大小倾向；近 120 期组合频率占 5%
  const jf = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
  const jFrom = Math.max(0, data.length - 120);
  for (let i = jFrom; i < data.length; i++) jf[data[i].combo]++;
  const jt = 4 + data.length - jFrom;
  const oePickNow = pOe >= 0.5 ? '单' : '双';
  const bsPickNow = pBs >= 0.5 ? '大' : '小';
  // 动态倾斜只做小幅修正：结构底本身已有 53.8% 的稳定优势，过度追随近期信号反而会丢掉它
  const oddsOe = Math.pow(pOe / (1 - pOe), 0.25);
  const oddsBs = Math.pow(pBs / (1 - pBs), 0.25);
  const q = {};
  for (const c of COMBO_KEYS) {
    const tilt = COMBO_BASE[c] *
      (c[1] === oePickNow ? oddsOe : 1) *
      (c[0] === bsPickNow ? oddsBs : 1);
    q[c] = 0.95 * tilt + 0.05 * (jf[c] / jt);
  }
  const qTotal = COMBO_KEYS.reduce((sum, k) => sum + q[k], 0);
  COMBO_KEYS.forEach((k) => { q[k] /= qTotal; });

  const pairs = COMBO_PAIRS.map((cells) => {
    const pct = Math.round((q[cells[0]] + q[cells[1]]) * 1000) / 10;
    return { pick: cells[0] + '+' + cells[1], cells, pct, cover: pairCover(cells) };
  }).sort((a, b) => b.pct - a.pct);
  const best = pool.length ? pairs[0] : null;
  const top2 = best ? (q[best.cells[0]] + q[best.cells[1]]) : 0.5;

  const oePick = pOe >= 0.5 ? '单' : '双';
  const bsPick = pBs >= 0.5 ? '大' : '小';
  const oePct = Math.round(Math.max(pOe, 1 - pOe) * 1000) / 10;
  const bsPct = Math.round(Math.max(pBs, 1 - pBs) * 1000) / 10;

  // 预估覆盖：直接使用两组组合的模型概率（结构底 53.8%，动态倾斜后略高或略低）
  const confidence = Math.round(top2 * 1000) / 10;
  const level = pool.length >= 5 ? (top2 >= 0.552 ? 'high' : top2 >= 0.532 ? 'mid' : 'low') : 'low';

  // 让每个方案的“下期双组”与整体概率方向一致，而不是各自为政
  const oeEdge = Math.abs(pOe - 0.5) * 100;
  const bsEdge = Math.abs(pBs - 0.5) * 100;
  for (const s of schemes) {
    if (!s.next) continue;
    const cells = pairFor(s.next, s.focus, oeEdge, bsEdge);
    s.next.cells = cells;
    s.next.pair = cells[0] + '+' + cells[1];
    s.next.cover = pairCover(cells);
    s.next.dim = s.focus === 'oe' ? 'oe' : s.focus === 'bs' ? 'bs' : (oeEdge > bsEdge ? 'oe' : 'bs');
  }

  const maxStreak = Math.max(oeSt.len, bsSt.len);
  const mode = maxStreak >= 3
    ? ((oeSt.len >= bsSt.len ? condOe : condBs) >= 0.52 ? '连开延续' : '连开反转')
    : (Math.max(persOe, persBs) >= 0.55 ? '震荡偏延续' : '均衡震荡');

  return {
    schemes,
    pool: pool.map((s) => s.id),
    trend: {
      mode,
      oe: {
        last: oeSt.last, len: oeSt.len,
        cond: Math.round(condOe * 1000) / 10,
        persist: Math.round(persOe * 1000) / 10,
        prob: Math.round(pOe * 1000) / 10,
      },
      bs: {
        last: bsSt.last, len: bsSt.len,
        cond: Math.round(condBs * 1000) / 10,
        persist: Math.round(persBs * 1000) / 10,
        prob: Math.round(pBs * 1000) / 10,
      },
    },
    consensus: {
      oe: { pick: oePick, pct: oePct, prob: Math.round(pOe * 1000) / 10, counts: [oeW.单, oeW.双], labels: ['单', '双'] },
      bs: { pick: bsPick, pct: bsPct, prob: Math.round(pBs * 1000) / 10, counts: [bsW.大, bsW.小], labels: ['大', '小'] },
      dg: {
        pick: best ? best.pick : null,
        cells: best ? best.cells : null,
        cover: best ? best.cover : '',
        pct: confidence,
        level,
        pairs,
        prob: Math.round(top2 * 1000) / 10,
        mode,
        combos: COMBO_KEYS.map((k) => ({ key: k, pct: Math.round(q[k] * 1000) / 10, count: Math.round((cellW[k] - 1) * 10) / 10 })),
        pool: pool.length,
      },
    },
  };
}

/* ---------------- 持久化 ---------------- */
let schemaReady = false;

function db() {
  const d = ledger.getDb();
  if (!schemaReady) {
    d.exec(
      'CREATE TABLE IF NOT EXISTS builtin (' +
      '  market TEXT NOT NULL,' +
      '  issue TEXT NOT NULL,' +
      '  scheme TEXT NOT NULL,' +
      '  pick TEXT, pct REAL, score REAL,' +
      '  settled INTEGER NOT NULL DEFAULT 0,' +
      '  sum INTEGER, actual TEXT, draw_time TEXT,' +
      '  hit INTEGER, settled_at INTEGER,' +
      '  backtest INTEGER NOT NULL DEFAULT 0,' +
      '  created_at INTEGER NOT NULL,' +
      '  updated_at INTEGER NOT NULL,' +
      '  PRIMARY KEY (market, issue, scheme)' +
      ')'
    );
    d.exec('CREATE INDEX IF NOT EXISTS idx_builtin_issue ON builtin (issue)');
    d.exec('CREATE INDEX IF NOT EXISTS idx_builtin_settled ON builtin (settled)');
    schemaReady = true;
  }
  return d;
}

function load() {
  db();
}

function metaGet(key) {
  try {
    const r = db().prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return r ? String(r.value) : '';
  } catch (e) { return ''; }
}

function metaSet(key, v) {
  try {
    db().prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(v));
  } catch (e) { /* ignore */ }
}

const UPSERT =
  'INSERT INTO builtin (market, issue, scheme, pick, pct, score, settled, created_at, updated_at, backtest) ' +
  'VALUES (?,?,?,?,?,?,0,?,?,?) ' +
  'ON CONFLICT(market, issue, scheme) DO UPDATE SET ' +
  '  updated_at = excluded.updated_at, pick = excluded.pick, pct = excluded.pct, score = excluded.score ' +
  'WHERE builtin.settled = 0';

function writeTarget(ev) {
  if (!ev || !ev.targetIssue) return;
  const d = db();
  const now = Date.now();
  const issue = String(ev.targetIssue);
  const up = d.prepare(UPSERT);
  d.exec('BEGIN');
  try {
    for (const s of ev.schemes) {
      if (!s.next) continue;
      up.run('dg', issue, s.id, s.next.pair, s.score, s.score, now, now, 0);
    }
    up.run('oe', issue, '__all', ev.consensus.oe.pick, ev.consensus.oe.pct, null, now, now, 0);
    up.run('bs', issue, '__all', ev.consensus.bs.pick, ev.consensus.bs.pct, null, now, now, 0);
    up.run('dg', issue, '__all', ev.consensus.dg.pick, ev.consensus.dg.pct, null, now, now, 0);
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (err) { /* ignore */ }
    throw e;
  }
  metaSet('builtin_updated', now);
}

function settle(drawMap) {
  const d = db();
  const rows = d.prepare('SELECT market, issue, scheme, pick FROM builtin WHERE settled = 0').all();
  if (!rows.length) return 0;
  const upd = d.prepare(
    'UPDATE builtin SET settled = 1, sum = ?, actual = ?, draw_time = ?, hit = ?, settled_at = ? ' +
    'WHERE market = ? AND issue = ? AND scheme = ?'
  );
  let n = 0;
  const now = Date.now();
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(r.issue);
      if (!draw || draw.sum == null) continue;
      const hit = r.market === 'dg' ? dabai.judgePair(r.pick, draw.sum) : dabai.judge(r.pick, draw.sum);
      const actual = r.market === 'dg' ? dabai.actualCombo(draw.sum) : (r.market === 'oe' ? parity(draw.sum) : size(draw.sum));
      upd.run(draw.sum, actual, draw.time || null, hit ? 1 : 0, now, r.market, r.issue, r.scheme);
      n++;
    }
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (err) { /* ignore */ }
    throw e;
  }
  return n;
}

/** 首次运行写入最近 30 期走查记录，避免后台 / 前端空白 */
function seedHistory(ev) {
  if (!ev || !ev.schemes.length) return;
  if (metaGet('builtin_seed_v1')) return;
  const d = db();
  const has = Number(d.prepare("SELECT COUNT(*) AS n FROM builtin WHERE scheme = '__all'").get().n) || 0;
  if (has > 0) { metaSet('builtin_seed_v1', Date.now()); return; }

  // issue -> 各方案当期走查样本
  const byIssue = new Map();
  for (const s of ev.schemes) {
    for (const sample of s.recent) {
      if (!byIssue.has(sample.issue)) byIssue.set(sample.issue, []);
      byIssue.get(sample.issue).push({ scheme: s.id, sample });
    }
  }
  // 仅 seed 最近的 30 期（recent 每方案最多 12 期，实际可覆盖 12 期）
  const issues = Array.from(byIssue.keys()).sort((a, b) => Number(a) - Number(b));
  const pick = issues.slice(-BACKTEST_ISSUES);
  if (!pick.length) return;

  const ins = d.prepare(
    'INSERT OR IGNORE INTO builtin ' +
    '(market, issue, scheme, pick, pct, score, settled, sum, actual, draw_time, hit, settled_at, backtest, created_at, updated_at) ' +
    'VALUES (?,?,?,?,?,?,1,?,?,?,?,?,1,?,?)'
  );
  const now = Date.now();
  const list = [];
  d.exec('BEGIN');
  try {
    for (const issue of pick) {
      const items = byIssue.get(issue) || [];
      const cellW = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
      let sampleSum = null;
      let actual = null;
      for (const it of items) {
        const s = it.sample;
        if (sampleSum == null) { sampleSum = s.sum; actual = s.actual; }
        const rr = ins.run('dg', issue, it.scheme, s.pred, null, null, sampleSum, actual, null,
          s.hit ? 1 : 0, now, now, now);
        if (process.env.BUILTIN_DEBUG && !rr.changes) console.error('[builtin:skip]', issue, it.scheme);
        for (const c of s.cells) cellW[c] += 1;
      }
      const total = COMBO_KEYS.reduce((sum, k) => sum + cellW[k], 0);
      let best = COMBO_PAIRS[0];
      let bestPct = -1;
      for (const cells of COMBO_PAIRS) {
        const pct = ((cellW[cells[0]] + cellW[cells[1]]) / total) * 100;
        if (pct > bestPct) { bestPct = pct; best = cells; }
      }
      const hit = best.indexOf(actual) >= 0;
      ins.run('dg', issue, '__all', best[0] + '+' + best[1], Math.round(bestPct * 10) / 10, null,
        sampleSum, actual, null, hit ? 1 : 0, now, now, now);
      list.push(issue);
    }
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (err) { /* ignore */ }
    return;
  }
  metaSet('builtin_seed_v1', now);
  metaSet('builtin_updated', now);
}

function prune() {
  const d = db();
  for (const key of ['oe', 'bs', 'dg']) {
    try {
      d.prepare(
        'DELETE FROM builtin WHERE market = ? AND issue NOT IN (' +
        '  SELECT issue FROM builtin WHERE market = ? GROUP BY issue ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?' +
        ')'
      ).run(key, key, KEEP_ISSUES);
    } catch (e) { /* ignore */ }
  }
}

function records(limit) {
  try {
    const n = Math.max(1, Math.min(100, Number(limit) || 12));
    return db().prepare(
      "SELECT * FROM builtin WHERE market = 'dg' AND scheme = '__all' " +
      'ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
    ).all(n).map((r) => ({
      issue: String(r.issue),
      pick: r.pick,
      pct: r.pct,
      settled: !!r.settled,
      hit: r.hit == null ? null : r.hit === 1,
      sum: r.sum,
      actual: r.actual,
      at: r.updated_at,
      backtest: r.backtest === 1,
    }));
  } catch (e) { return []; }
}

function summary() {
  let rows = [];
  try {
    rows = db().prepare(
      "SELECT issue, hit, settled_at, backtest FROM builtin WHERE market = 'dg' AND scheme = '__all' AND settled = 1 " +
      'ORDER BY CAST(issue AS INTEGER) ASC'
    ).all();
  } catch (e) { rows = []; }
  const total = rows.length;
  const hits = rows.filter((r) => r.hit === 1).length;
  let maxHit = 0, maxMiss = 0, dir = null, len = 0, maxHitIssue = null, maxMissIssue = null;
  for (const r of rows) {
    const h = r.hit === 1;
    if (h === dir) len++;
    else { dir = h; len = 1; }
    if (h && len > maxHit) { maxHit = len; maxHitIssue = r.issue; }
    if (!h && len > maxMiss) { maxMiss = len; maxMissIssue = r.issue; }
  }
  const recent = rows.slice(-30);
  const recentHits = recent.filter((r) => r.hit === 1).length;
  const lastRow = rows[rows.length - 1];
  const backtest = rows.filter((r) => r.backtest === 1).length;
  return {
    total,
    settled: total,
    hits,
    hitRate: total ? Math.round((hits / total) * 1000) / 10 : null,
    recent: recent.length,
    recentHitRate: recent.length ? Math.round((recentHits / recent.length) * 1000) / 10 : null,
    streak: lastRow ? { dir: lastRow.hit === 1 ? 'hit' : 'miss', len } : { dir: null, len: 0 },
    bestHit: maxHit,
    bestHitIssue: maxHitIssue,
    bestMiss: maxMiss,
    bestMissIssue: maxMissIssue,
    backtest,
    live: total - backtest,
  };
}

function compare(upstream, ev) {
  if (!upstream || !upstream.consensus || !upstream.consensus.pick || !ev.consensus.dg.pick) return null;
  // 上游组合算法尚未发布时，dual 的推荐只是结构底，不能当作上游共识来比较
  if (upstream.consensus.mode === 'base' || upstream.consensus.ready === 0) return null;
  const a = String(upstream.consensus.pick).split('+');
  const b = ev.consensus.dg.cells || String(ev.consensus.dg.pick).split('+');
  const inter = a.filter((x) => b.indexOf(x) >= 0);
  const state = inter.length === 2 ? 'same' : inter.length === 1 ? 'overlap' : 'conflict';
  return {
    state,
    upstream: upstream.consensus.pick,
    builtin: ev.consensus.dg.pick,
    text: state === 'same' ? '上游双组与内置方案一致' :
      state === 'overlap' ? '上游双组与内置方案有 1 组重叠' : '上游双组与内置方案冲突',
  };
}

let evalCache = { key: '', ev: null };

function evaluateCached(draws) {
  const key = (draws.length ? draws[draws.length - 1].issue : '') + '|' + draws.length;
  if (evalCache.ev && evalCache.key === key) return evalCache.ev;
  const ev = evaluateSchemes(draws);
  evalCache = { key, ev };
  return ev;
}

let payCache = { key: '', at: 0, val: null };

function payload(draws, upstream, limit) {
  const latest = draws.length ? draws[draws.length - 1] : null;
  const upPick = upstream && upstream.consensus ? String(upstream.consensus.pick || '') : '';
  const key = (latest ? latest.issue : '') + '|' + draws.length + '|' + (limit || 10) + '|' + upPick;
  if (payCache.val && payCache.key === key && Date.now() - payCache.at < 15000) return payCache.val;

  const ev = evaluateCached(draws);
  const targetIssue = latest ? String(Number(latest.issue) + 1) : null;
  const drawMap = new Map();
  draws.forEach((d) => drawMap.set(d.issue, d));

  try { settle(drawMap); } catch (e) { console.error('[builtin] 结算失败：' + e.message); }
  try { seedHistory(Object.assign({ targetIssue }, ev)); } catch (e) { console.error('[builtin] 回测写入失败：' + e.message); }
  const withTarget = Object.assign({ targetIssue }, ev);
  try { writeTarget(withTarget); } catch (e) { console.error('[builtin] 写入失败：' + e.message); }
  try { prune(); } catch (e) { /* ignore */ }

  const top = ev.schemes.slice(0, 3).map((s) => ({
    id: s.id, name: s.name, desc: s.desc, focus: s.focus, score: s.score,
    dynScore: s.dynScore, accOe: s.accOe, accBs: s.accBs, accPair: s.accPair, n: s.n,
    oeRate: s.oeRate, bsRate: s.bsRate, pairRate: s.pairRate,
    hit10: s.hit10, hit20: s.hit20, streak: s.streak,
    next: s.next, recent: s.recent.slice(-12),
  }));
  const all = ev.schemes.map((s) => ({
    id: s.id, name: s.name, desc: s.desc, focus: s.focus, score: s.score,
    dynScore: s.dynScore, accOe: s.accOe, accBs: s.accBs, accPair: s.accPair, n: s.n,
    oeRate: s.oeRate, bsRate: s.bsRate, pairRate: s.pairRate,
    hit10: s.hit10, streak: s.streak, next: s.next,
  }));

  const out = {
    ok: true,
    targetIssue,
    latestIssue: latest ? latest.issue : null,
    pool: ev.pool,
    trend: ev.trend,
    schemes: top,
    all,
    consensus: ev.consensus,
    compare: compare(upstream, withTarget),
    recent: records(limit || 10),
    summary: summary(),
    updated: Date.now(),
  };
  payCache = { key, at: Date.now(), val: out };
  return out;
}

/* ---------------- 后台 ---------------- */
function adminStats() {
  const s = summary();
  return Object.assign({ pool: SCHEMES.length }, s);
}

function adminSchemes(draws) {
  const ev = evaluateCached(draws);
  return ev.schemes.map((s) => ({
    id: s.id, name: s.name, desc: s.desc, focus: s.focus, score: s.score,
    dynScore: s.dynScore, accOe: s.accOe, accBs: s.accBs, accPair: s.accPair, n: s.n,
    oeRate: s.oeRate, bsRate: s.bsRate, pairRate: s.pairRate,
    hit10: s.hit10, hit20: s.hit20, rate10: s.rate10, rate20: s.rate20,
    streak: s.streak, next: s.next, recent: s.recent,
  }));
}

function adminPage(draws, q) {
  q = q || {};
  const limit = Math.max(1, Math.min(100, Number(q.limit) || 20));
  const offset = Math.max(0, Number(q.offset) || 0);
  let rows = [];
  let total = 0;
  try {
    total = Number(db().prepare(
      "SELECT COUNT(*) AS n FROM builtin WHERE market = 'dg' AND scheme = '__all'"
    ).get().n) || 0;
    rows = db().prepare(
      "SELECT * FROM builtin WHERE market = 'dg' AND scheme = '__all' " +
      'ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
    ).all(limit, offset).map((r) => ({
      issue: String(r.issue),
      pick: r.pick,
      pct: r.pct,
      settled: !!r.settled,
      hit: r.hit == null ? null : r.hit === 1,
      sum: r.sum,
      actual: r.actual,
      at: r.updated_at,
      settledAt: r.settled_at,
      backtest: r.backtest === 1,
    }));
  } catch (e) { /* ignore */ }
  return {
    ok: true,
    stats: adminStats(),
    trend: evaluateCached(draws).trend,
    schemes: adminSchemes(draws),
    records: rows,
    total,
    limit,
    offset,
    targetIssue: draws.length ? String(Number(draws[draws.length - 1].issue) + 1) : null,
    latestIssue: draws.length ? draws[draws.length - 1].issue : null,
  };
}

function clear() {
  const d = db();
  let n = 0;
  try { n = Number(d.prepare('DELETE FROM builtin').run().changes) || 0; } catch (e) { n = 0; }
  metaSet('builtin_seed_v1', '');
  metaSet('builtin_updated', Date.now());
  payCache = { key: '', at: 0, val: null };
  try { d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
  return n;
}

module.exports = {
  load, payload, adminPage, adminStats, clear, records, summary,
  SCHEMES, COMBO_KEYS, COMBO_BASE,
  // 供离线回测/单测调用，不参与运行时逻辑
  evaluate: evaluateSchemes,
};
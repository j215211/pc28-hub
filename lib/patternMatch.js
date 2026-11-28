'use strict';
/**
 * 历史同型趋势匹配（纯本地开奖数据，不依赖上游）
 *
 * 做法：把最近 K 期的大小 / 单双 / 四象序列当作「形态」，在完整开奖历史里找同型窗口，
 * 统计这些同型之后下一期各方向的分布，作为下期预测：
 *   - K 从 5 开始，样本不足时退回 4、3（四象组合多，通常用 4 或 3）；
 *   - 同型样本按时间衰减加权（半衰期 2000 期），并加先验平滑，避免小样本极端值；
 *   - 大小/单双同型给出方向分布，四象同型给出四格分布；两路按 60/40 合成格子概率，
 *     再取覆盖最高的两组作为「同型双组」。
 *
 * 为什么这样做：同型匹配是「趋势/形态」的直接量化；它与马尔可夫、近 N 期多数等方案不同，
 * 不假设只看上一期或固定窗口，而是让历史自己决定相似形态的下一步。样本量随形态自动伸缩，
 * 界面会展示所用的 K 与同型期数，样本不足时明确标注。
 */
const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];
const K_LIST = [5, 4, 3];
const MIN_MATCH = { bs: 24, oe: 24, combo: 12 };
const HALF_LIFE = 2000;
const COMBO_MARGIN = 0.3;
const PROD_W = 0.6;

const parity = (sum) => (sum % 2 ? '单' : '双');
const size = (sum) => (sum >= 14 ? '大' : '小');
const comboOf = (d) => d.combo || (size(Number(d.sum)) + parity(Number(d.sum)));

function seqs(draws) {
  const bs = new Array(draws.length);
  const oe = new Array(draws.length);
  const combo = new Array(draws.length);
  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    const s = Number(d.sum);
    bs[i] = size(s);
    oe[i] = parity(s);
    combo[i] = comboOf(d);
  }
  return { bs, oe, combo };
}

function sameWindow(seq, a, b, k) {
  for (let i = 0; i < k; i++) {
    if (seq[a + i] !== seq[b + i]) return false;
  }
  return true;
}

/**
 * 在 cutoff 位置前找同型窗口。
 * 返回 { k, matches, counts（带时间权重）, total, low }
 */
function matchAt(seq, cutoff, keys, minMatch) {
  for (const k of K_LIST) {
    if (cutoff < k) continue;
    const start = cutoff - k + 1;
    const counts = {};
    keys.forEach((x) => { counts[x] = 0; });
    let total = 0;
    for (let p = k - 1; p < cutoff; p++) {
      // 目标窗口 start..cutoff，历史窗口 p-k+1..p；下一期 p+1 必须已知
      if (!sameWindow(seq, start, p - k + 1, k)) continue;
      const nxt = seq[p + 1];
      if (counts[nxt] == null) continue;
      const w = Math.pow(0.5, (cutoff - 1 - p) / HALF_LIFE);
      counts[nxt] += w;
      total += w;
    }
    if (total >= minMatch) {
      return { k, matches: total, counts, keys };
    }
    if (k === K_LIST[K_LIST.length - 1]) {
      return { k, matches: total, counts, keys, low: total < minMatch };
    }
  }
  return { k: 0, matches: 0, counts: {}, keys, low: true };
}

const pct1 = (v) => Math.round(v * 1000) / 10;

function normalize(counts, prior) {
  const out = {};
  let total = 0;
  for (const k of Object.keys(prior)) {
    const v = (counts[k] || 0) + prior[k];
    out[k] = v;
    total += v;
  }
  for (const k of Object.keys(out)) out[k] = out[k] / (total || 1);
  return out;
}

/**
 * 生成下期同型预测。
 * @param {Array} draws 按时间升序的开奖（最后一期是当前已知最新）
 */
function predict(draws) {
  const n = draws && draws.length ? draws.length : 0;
  if (n < 80) return null;
  const cutoff = n - 1;
  const s = seqs(draws);

  const mb = matchAt(s.bs, cutoff, ['大', '小'], MIN_MATCH.bs);
  const mo = matchAt(s.oe, cutoff, ['单', '双'], MIN_MATCH.oe);
  const mc = matchAt(s.combo, cutoff, COMBO_KEYS, MIN_MATCH.combo);

  // 先验强度：方向 8 个伪样本，四象 16 个
  const pb = normalize(mb.counts, { 大: 4, 小: 4 });
  const po = normalize(mo.counts, { 单: 4, 双: 4 });
  const pc = normalize(mc.counts, {
    大单: 16 * COMBO_BASE.大单,
    大双: 16 * COMBO_BASE.大双,
    小单: 16 * COMBO_BASE.小单,
    小双: 16 * COMBO_BASE.小双,
  });

  const prod = {
    大单: pb.大 * po.单,
    大双: pb.大 * po.双,
    小单: pb.小 * po.单,
    小双: pb.小 * po.双,
  };
  const raw = {};
  let sum = 0;
  for (const c of COMBO_KEYS) {
    raw[c] = PROD_W * prod[c] + (1 - PROD_W) * pc[c];
    sum += raw[c];
  }
  const cell = {};
  for (const c of COMBO_KEYS) cell[c] = raw[c] / (sum || 1);

  // 方向概率再混入四象边际 30%，避免只看单独序列
  const pBig = (1 - COMBO_MARGIN) * pb.大 + COMBO_MARGIN * (cell.大单 + cell.大双);
  const pOdd = (1 - COMBO_MARGIN) * po.单 + COMBO_MARGIN * (cell.大单 + cell.小单);

  const pairs = PAIRS.map((cells) => ({
    pick: cells[0] + '+' + cells[1],
    cells: cells.slice(),
    pct: pct1(cell[cells[0]] + cell[cells[1]]),
    cover: cells[0][0] === cells[1][0] ? '覆盖「' + cells[0][0] + '」'
      : cells[0][1] === cells[1][1] ? '覆盖「' + cells[0][1] + '」' : '对角两组',
  })).sort((a, b) => b.pct - a.pct);

  const latest = draws[n - 1];
  return {
    at: latest ? String(latest.issue) : null,
    targetIssue: latest ? String(Number(latest.issue) + 1) : null,
    k: { bs: mb.k, oe: mo.k, combo: mc.k },
    matches: {
      bs: Math.round(mb.matches * 10) / 10,
      oe: Math.round(mo.matches * 10) / 10,
      combo: Math.round(mc.matches * 10) / 10,
    },
    low: { bs: !!mb.low, oe: !!mo.low, combo: !!mc.low },
    bs: {
      pick: pBig >= 0.5 ? '大' : '小',
      pct: pct1(Math.max(pBig, 1 - pBig)),
      prob: pct1(pBig),
      dist: [pct1(pBig), pct1(1 - pBig)],
    },
    oe: {
      pick: pOdd >= 0.5 ? '单' : '双',
      pct: pct1(Math.max(pOdd, 1 - pOdd)),
      prob: pct1(pOdd),
      dist: [pct1(pOdd), pct1(1 - pOdd)],
    },
    combo: {
      cells: COMBO_KEYS.map((c) => ({ key: c, pct: pct1(pc[c]) })),
      pick: pc.大单 + pc.大双 >= pc.小单 + pc.小双
        ? (pc.大单 >= pc.大双 ? '大单' : '大双')
        : (pc.小单 >= pc.小双 ? '小单' : '小双'),
    },
    cell,
    cells: cell,
    pair: pairs[0].pick,
    pairs,
    coverage: pairs[0].pct,
  };
}

module.exports = { predict, matchAt, seqs, COMBO_KEYS, COMBO_BASE, K_LIST, MIN_MATCH };

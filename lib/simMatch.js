'use strict';
/**
 * 近 30 期相似段匹配（纯本地开奖数据，不依赖上游）
 *
 * 做法：
 *   1. 取最近 WIN 期（默认 30）的和值序列作为目标片段；
 *   2. 在历史里滑动同长度窗口，按和值逐期绝对差累加得到距离，取最相似的 TOPK 段；
 *   3. 每段相似片段之后各取 FOLLOW 期（默认 3 期），汇总这些后续期的大小 / 单双 / 四象，
 *      按相似度与时间衰减加权，取出现最多的方向与双组。
 *
 * 为什么排除重叠窗口：若允许相似段与当前片段重叠，绝大多数候选会共享 29/30 期数据，
 * 距离排名退化为「最近几期的平移」，等于把最近 3 期直接当预测。这里要求相似段的后
 * FOLLOW 期完全早于当前窗口起点，保证用的是真正的历史后续。
 */
const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];

const WIN = 30;          // 目标片段长度
const FOLLOW = 3;        // 相似片段之后取几期
const TOPK = 10;         // 取最相似的段数
const MIN_MATCH = 6;     // 少于该段数时标记样本偏少
const SCALE = 1.5;       // 平均逐期和值差 1.5 时相似权重减半
const HALF_LIFE = 2000;  // 相似段的时间衰减半衰期（期）
const DIR_PRIOR = 4;
const CELL_PRIOR = 16;

const parity = (s) => (s % 2 ? '单' : '双');
const size = (s) => (s >= 14 ? '大' : '小');
const pct1 = (v) => Math.round(v * 1000) / 10;

function comboOf(d) {
  if (d && d.combo) return d.combo;
  const s = Number(d && d.sum);
  return size(s) + parity(s);
}

/**
 * 生成下期相似段融合分布。
 * @param {Array} draws 按时间升序的开奖（最后一期是当前已知最新）
 * @param {Object} [opts] { win, topk, follow }
 */
function predict(draws, opts) {
  const n = draws && draws.length ? draws.length : 0;
  if (n < 160) return null;
  const win = Math.max(8, Math.min(45, Number(opts && opts.win) || WIN));
  const follow = Math.max(1, Math.min(5, Number(opts && opts.follow) || FOLLOW));
  const topk = Math.max(3, Math.min(30, Number(opts && opts.topk) || TOPK));
  if (n < win * 3 + follow) return null;

  const sums = new Array(n);
  for (let i = 0; i < n; i++) {
    const s = Number(draws[i].sum);
    sums[i] = isFinite(s) ? s : 0;
  }
  const curStart = n - win;

  // 候选窗口终点 p：窗口 p-win+1..p，后续 follow 期 p+1..p+follow
  // 后续期必须完全早于当前窗口起点，避免与最近 win 期重叠
  const lastP = curStart - follow;
  const cands = [];
  for (let p = win - 1; p <= lastP; p++) {
    let dist = 0;
    const base = p - win + 1;
    for (let j = 0; j < win; j++) dist += Math.abs(sums[base + j] - sums[curStart + j]);
    cands.push({ p, dist });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a.dist - b.dist);
  const top = cands.slice(0, topk);

  const counts = {
    oe: { 单: 0, 双: 0 },
    bs: { 大: 0, 小: 0 },
    cells: { 大单: 0, 大双: 0, 小单: 0, 小双: 0 },
  };
  let total = 0;
  const matches = [];
  for (const c of top) {
    const avg = c.dist / win;
    const sim = Math.pow(0.5, avg / SCALE);
    const rec = Math.pow(0.5, (n - 1 - c.p) / HALF_LIFE);
    const w = sim * rec;
    const next = [];
    for (let k = 1; k <= follow; k++) {
      const d = draws[c.p + k];
      if (!d) continue;
      const sum = Number(d.sum);
      if (!isFinite(sum)) continue;
      const cell = comboOf(d);
      const oe = parity(sum);
      const bs = size(sum);
      const ww = w / follow;
      counts.oe[oe] += ww;
      counts.bs[bs] += ww;
      if (counts.cells[cell] != null) counts.cells[cell] += ww;
      total += ww;
      next.push({ issue: String(d.issue), sum, combo: cell });
    }
    matches.push({
      at: String(draws[c.p].issue),
      avg: Math.round(avg * 100) / 100,
      weight: Math.round(w * 1000) / 1000,
      next,
    });
  }

  const den = total + DIR_PRIOR * 2;
  const pOe = (counts.oe.单 + DIR_PRIOR) / den;
  const pBs = (counts.bs.大 + DIR_PRIOR) / den;

  const cellP = {};
  let cellTotal = 0;
  for (const key of COMBO_KEYS) {
    cellP[key] = counts.cells[key] + CELL_PRIOR * COMBO_BASE[key];
    cellTotal += cellP[key];
  }
  for (const key of COMBO_KEYS) cellP[key] = cellP[key] / (cellTotal || 1);

  const pairs = PAIRS.map((cells) => ({
    pick: cells[0] + '+' + cells[1],
    cells: cells.slice(),
    pct: pct1(cellP[cells[0]] + cellP[cells[1]]),
    cover: cells[0][0] === cells[1][0] ? '覆盖「' + cells[0][0] + '」'
      : cells[0][1] === cells[1][1] ? '覆盖「' + cells[0][1] + '」' : '对角两组',
  })).sort((a, b) => b.pct - a.pct);

  // 四象加权占比（%），供界面直接展示；总和约 100
  const share = {};
  {
    const t = total || 1;
    for (const key of COMBO_KEYS) share[key] = pct1(counts.cells[key] / t);
  }

  return {
    win,
    follow,
    topk: top.length,
    sample: total,
    low: matches.length < MIN_MATCH,
    matches,
    counts: share,
    oe: {
      pick: pOe >= 0.5 ? '单' : '双',
      prob: Math.round(pOe * 10000) / 10000,
      pct: pct1(Math.max(pOe, 1 - pOe)),
      dist: [pct1(pOe), pct1(1 - pOe)],
    },
    bs: {
      pick: pBs >= 0.5 ? '大' : '小',
      prob: Math.round(pBs * 10000) / 10000,
      pct: pct1(Math.max(pBs, 1 - pBs)),
      dist: [pct1(pBs), pct1(1 - pBs)],
    },
    cell: cellP,
    cellPct: COMBO_KEYS.map((key) => ({ key, pct: pct1(cellP[key]) })).sort((a, b) => b.pct - a.pct),
    pairs,
    pair: pairs[0].pick,
    coverage: pairs[0].pct,
  };
}

module.exports = { predict, WIN, FOLLOW, TOPK, MIN_MATCH };

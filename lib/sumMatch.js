'use strict';
/**
 * 和值后继匹配（纯本地开奖数据，不依赖上游）
 *
 * 做法：取最近一期的和值 S（例如 2+0+1=3），在完整开奖历史里找出所有和值同为 S 的
 * 期次，统计它们「下一期」的大小 / 单双 / 四象分布，按时间衰减加权（半衰期 1200 期）。
 *
 * 为什么这样做：PC28 的和值只由三个 0-9 号码相加得到，分布并不均匀（大双/小单各 26.9%，
 * 大单/小双各 23.1%）。同和值后继是「同一和值之后通常怎么走」的直接统计，它不假设
 * 只看上一期或固定窗口，样本量随和值自然伸缩，可解释、可复核。样本不足时降低权重参与融合。
 */
const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];

const HALF_LIFE = 1200;  // 历史样本时间衰减半衰期（期）
const MIN_MATCH = 24;    // 少于该样本量时标记样本偏少
const DIR_PRIOR = 4;     // 每个方向 4 个伪样本
const CELL_PRIOR = 16;   // 四象伪样本总量（按结构基率分配）

const parity = (s) => (s % 2 ? '单' : '双');
const size = (s) => (s >= 14 ? '大' : '小');
const pct1 = (v) => Math.round(v * 1000) / 10;

function comboOf(d) {
  if (d && d.combo) return d.combo;
  const s = Number(d && d.sum);
  return size(s) + parity(s);
}

/**
 * 生成下期和值后继分布。
 * @param {Array} draws 按时间升序的开奖（最后一期是当前已知最新）
 * @param {Object} [opts] { halfLife, minMatch }
 */
function predict(draws, opts) {
  const n = draws && draws.length ? draws.length : 0;
  if (n < 120) return null;
  const last = draws[n - 1];
  const S = Number(last.sum);
  if (!isFinite(S)) return null;
  const half = (opts && opts.halfLife) || HALF_LIFE;
  const minMatch = (opts && opts.minMatch) || MIN_MATCH;

  const counts = {
    oe: { 单: 0, 双: 0 },
    bs: { 大: 0, 小: 0 },
    cells: { 大单: 0, 大双: 0, 小单: 0, 小双: 0 },
  };
  let total = 0;
  let hits = 0;
  const recent = [];
  // i 为「同和值」的历史期，i+1 为其下一期（i <= n-2 时才已知）
  for (let i = n - 2; i >= 0; i--) {
    if (Number(draws[i].sum) !== S) continue;
    const nx = draws[i + 1];
    const sum = Number(nx.sum);
    if (!isFinite(sum)) continue;
    const w = Math.pow(0.5, (n - 2 - i) / half);
    const cell = comboOf(nx);
    const oe = parity(sum);
    const bs = size(sum);
    counts.oe[oe] += w;
    counts.bs[bs] += w;
    if (counts.cells[cell] != null) counts.cells[cell] += w;
    total += w;
    hits++;
    if (recent.length < 12) {
      recent.push({ issue: String(nx.issue), prev: String(draws[i].issue), sum, combo: cell });
    }
  }

  const den = total + DIR_PRIOR * 2;
  const pOe = (counts.oe.单 + DIR_PRIOR) / den;
  const pBs = (counts.bs.大 + DIR_PRIOR) / den;

  const cellP = {};
  let cellTotal = 0;
  for (const c of COMBO_KEYS) {
    cellP[c] = counts.cells[c] + CELL_PRIOR * COMBO_BASE[c];
    cellTotal += cellP[c];
  }
  for (const c of COMBO_KEYS) cellP[c] = cellP[c] / (cellTotal || 1);

  const pairs = PAIRS.map((cells) => ({
    pick: cells[0] + '+' + cells[1],
    cells: cells.slice(),
    pct: pct1(cellP[cells[0]] + cellP[cells[1]]),
    cover: cells[0][0] === cells[1][0] ? '覆盖「' + cells[0][0] + '」'
      : cells[0][1] === cells[1][1] ? '覆盖「' + cells[0][1] + '」' : '对角两组',
  })).sort((a, b) => b.pct - a.pct);

  // 四象权重占比（%），供界面直接展示；总和约 100
  const share = {};
  {
    const t = total || 1;
    for (const c of COMBO_KEYS) share[c] = pct1(counts.cells[c] / t);
  }

  return {
    sum: S,
    n: hits,
    weight: Math.round(total * 10) / 10,
    low: hits < minMatch,
    counts: share,
    recent,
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
    cellPct: COMBO_KEYS.map((c) => ({ key: c, pct: pct1(cellP[c]) })).sort((a, b) => b.pct - a.pct),
    pairs,
    pair: pairs[0].pick,
    coverage: pairs[0].pct,
  };
}

module.exports = { predict, HALF_LIFE, MIN_MATCH, COMBO_KEYS, COMBO_BASE };

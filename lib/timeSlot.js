'use strict';
/**
 * 历史「同时间」开奖融合（纯本地数据）
 *
 * 两种口径：
 *   - predict（内置四路沿用）：每天取离目标时刻最近、偏差 ≤ ±15 分钟的一期，
 *     5 天共 5 个样本；加 Laplace 先验后给出方向概率。
 *   - predictNeighbors（影子复核使用）：每天以目标时刻为中心，取前后各 3 期，
 *     再补上最接近同刻的 1 期（去重后每天最多 7 期），5 天约 30–35 个样本；
 *     方向与四格都按「出现最多」取众数，四格同时给出原始占比供融合。
 *
 * 为什么按天对位：PC28 每 3.5 分钟一期，同一时刻每天只出现一次；直接取最近 5 期
 * 只是短期走势，按天对位才能把「同一时间段的日周期」单独拎出来。
 * 需要说明的是：5636 期回测里，同时间 5 期单独判方向约 49%，接近抛硬币，
 * 所以它只作为低权重旁证融入内置共识，不单独决定推荐。
 */
const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];

const DAY_MS = 86400000;
const LOOKBACK_DAYS = 5;     // 取 5 天同期样本
const MAX_SCAN_DAYS = 12;    // 维护缺口时继续往前找，最多回看 12 天
const TOL_SEC = 15 * 60;     // 与目标时刻的允许偏差（覆盖每天约 1.5 分钟的开奖时间漂移）
const CADENCE_SEC = 210;     // 默认 3.5 分钟一期
const MIN_SAMPLES = 3;       // 少于 3 天样本不参与融合
const PRIOR = 1;             // 每个方向 1 个伪样本
const WINDOW_ISSUES = 3;     // 同刻前后各取 3 期

const parity = (s) => (s % 2 ? '单' : '双');
const size = (s) => (s >= 14 ? '大' : '小');
const timeMs = (t) => Date.parse(String(t || '').replace(' ', 'T') + '+08:00');
const pct1 = (v) => Math.round(v * 1000) / 10;

/** 在 [0, limit) 内找第一个 time >= center 的位置 */
function lowerBound(times, center, limit) {
  let lo = 0, hi = limit;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < center) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function nearestBefore(times, center, tolSec, limit) {
  // times 升序；在 [0, limit) 内找离 center 最近、偏差 <= tolSec 的一期
  let lo = 0, hi = limit - 1, best = -1, bestDist = Infinity;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < center) lo = mid + 1; else hi = mid - 1;
  }
  for (let k = Math.max(0, lo - 3); k <= Math.min(limit - 1, lo + 3); k++) {
    if (k < 0) continue;
    const dist = Math.abs(times[k] - center) / 1000;
    if (dist <= tolSec && dist < bestDist) { best = k; bestDist = dist; }
  }
  return best;
}

/**
 * 生成目标期的同时间样本与方向概率。
 * @param {Array} draws 按时间升序的开奖（含 time / issue / sum / combo）
 */
function predict(draws, opts) {
  const n = draws && draws.length ? draws.length : 0;
  if (n < 60) return null;
  const lastT = timeMs(draws[n - 1].time);
  if (!isFinite(lastT)) return null;
  const cadence = (opts && opts.cadenceSec) || CADENCE_SEC;
  const targetT = lastT + cadence * 1000;
  const tolSec = (opts && opts.tolSec) || TOL_SEC;
  const days = (opts && opts.days) || LOOKBACK_DAYS;

  const times = new Array(n);
  const valid = new Array(n);
  for (let i = 0; i < n; i++) {
    times[i] = timeMs(draws[i].time);
    valid[i] = isFinite(times[i]);
  }

  const samples = [];
  for (let back = 1; back <= MAX_SCAN_DAYS && samples.length < days; back++) {
    const center = targetT - back * DAY_MS;
    if (center >= times[n - 1]) continue;
    let limit = n;
    while (limit > 0 && (!valid[limit - 1] || times[limit - 1] >= targetT)) limit--;
    if (limit <= 0) break;
    const idx = nearestBefore(times, center, tolSec, limit);
    if (idx < 0) continue;
    const d = draws[idx];
    const sum = Number(d.sum);
    if (!isFinite(sum)) continue;
    samples.push({
      issue: String(d.issue),
      time: String(d.time).slice(11, 16),
      combo: d.combo || size(sum) + parity(sum),
      bs: size(sum),
      oe: parity(sum),
    });
  }

  const counts = {
    oe: { 单: 0, 双: 0 },
    bs: { 大: 0, 小: 0 },
    cells: { 大单: 0, 大双: 0, 小单: 0, 小双: 0 },
  };
  for (const s of samples) {
    counts.oe[s.oe]++;
    counts.bs[s.bs]++;
    counts.cells[s.combo] = (counts.cells[s.combo] || 0) + 1;
  }
  const k = samples.length;
  const pOf = (c) => (c + PRIOR) / (k + PRIOR * 2);
  const pOe = pOf(counts.oe.单);
  const pBs = pOf(counts.bs.大);

  // 四象只做展示参考：样本少，按结构底先验平滑
  const cellP = {};
  let cellTotal = 0;
  for (const c of COMBO_KEYS) {
    cellP[c] = counts.cells[c] + k * COMBO_BASE[c];
    cellTotal += cellP[c];
  }
  for (const c of COMBO_KEYS) cellP[c] = cellP[c] / (cellTotal || 1);
  const pairs = PAIRS.map((cells) => ({
    pick: cells[0] + '+' + cells[1],
    cells: cells.slice(),
    pct: pct1(cellP[cells[0]] + cellP[cells[1]]),
  })).sort((a, b) => b.pct - a.pct);

  return {
    target: new Date(targetT + 8 * 3600000).toISOString().slice(11, 16), // 北京时间 HH:MM
    targetMs: targetT,
    days,
    n: k,
    low: k < MIN_SAMPLES,
    samples,
    counts,
    oe: {
      pick: pOe >= 0.5 ? '单' : '双',
      prob: Math.round(pOe * 10000) / 10000,
      pct: pct1(Math.max(pOe, 1 - pOe)),
    },
    bs: {
      pick: pBs >= 0.5 ? '大' : '小',
      prob: Math.round(pBs * 10000) / 10000,
      pct: pct1(Math.max(pBs, 1 - pBs)),
    },
    cellPct: COMBO_KEYS.map((c) => ({ key: c, pct: pct1(cellP[c]) }))
      .sort((a, b) => b.pct - a.pct),
    pair: pairs[0].pick,
    pairs,
  };
}

/**
 * 同刻邻域口径（影子复核）：每天取目标时刻前后各 3 期 + 最近同刻 1 期，
 * 按出现次数取大小 / 单双 / 双组众数；概率只保留 Laplace 值供融合。
 * 跨维护缺口时，离同刻超过 ±15 分钟的相邻期不取，避免把缺口前几小时的开奖算进同时段。
 */
function predictNeighbors(draws, opts) {
  const n = draws && draws.length ? draws.length : 0;
  if (n < 60) return null;
  const lastT = timeMs(draws[n - 1].time);
  if (!isFinite(lastT)) return null;
  const cadence = (opts && opts.cadenceSec) || CADENCE_SEC;
  const targetT = lastT + cadence * 1000;
  const tolSec = (opts && opts.tolSec) || TOL_SEC;
  const days = (opts && opts.days) || LOOKBACK_DAYS;

  const times = new Array(n);
  const valid = new Array(n);
  for (let i = 0; i < n; i++) {
    times[i] = timeMs(draws[i].time);
    valid[i] = isFinite(times[i]);
  }

  const samples = [];
  const seen = new Set();
  let dayN = 0;
  for (let back = 1; back <= MAX_SCAN_DAYS && dayN < days; back++) {
    const center = targetT - back * DAY_MS;
    if (center >= times[n - 1]) continue;
    let limit = n;
    while (limit > 0 && (!valid[limit - 1] || times[limit - 1] >= targetT)) limit--;
    if (limit <= 0) break;
    const pos = lowerBound(times, center, limit);
    const idxSet = new Set();
    const near = nearestBefore(times, center, tolSec, limit);
    if (near >= 0) idxSet.add(near);
    const inTol = (i) => i >= 0 && i < limit && valid[i] && Math.abs(times[i] - center) / 1000 <= tolSec;
    for (let k = 1; k <= WINDOW_ISSUES; k++) {
      const before = pos - k;
      if (inTol(before)) idxSet.add(before);
      const after = pos + k - 1;
      if (inTol(after)) idxSet.add(after);
    }
    let added = 0;
    for (const i of Array.from(idxSet).sort((a, b) => a - b)) {
      const d = draws[i];
      const sum = Number(d.sum);
      if (!isFinite(sum)) continue;
      const key = String(d.issue);
      if (seen.has(key)) continue;
      seen.add(key);
      samples.push({
        issue: key,
        time: String(d.time).slice(11, 16),
        combo: d.combo || size(sum) + parity(sum),
        bs: size(sum),
        oe: parity(sum),
      });
      added++;
    }
    if (added) dayN++;
  }

  const counts = {
    oe: { 单: 0, 双: 0 },
    bs: { 大: 0, 小: 0 },
    cells: { 大单: 0, 大双: 0, 小单: 0, 小双: 0 },
  };
  for (const s of samples) {
    counts.oe[s.oe]++;
    counts.bs[s.bs]++;
    counts.cells[s.combo] = (counts.cells[s.combo] || 0) + 1;
  }
  const k = samples.length;
  const share = (c) => (k ? c / k : 0);
  const pOf = (c) => (c + PRIOR) / (k + PRIOR * 2);
  const pOe = pOf(counts.oe.单);
  const pBs = pOf(counts.bs.大);
  const cellShare = {};
  for (const c of COMBO_KEYS) cellShare[c] = share(counts.cells[c]);
  const pairs = PAIRS.map((cells, idx) => {
    const count = counts.cells[cells[0]] + counts.cells[cells[1]];
    const base = COMBO_BASE[cells[0]] + COMBO_BASE[cells[1]];
    return {
      pick: cells[0] + '+' + cells[1],
      cells: cells.slice(),
      count,
      base,
      idx,
      pct: pct1(share(count)),
      cover: cells[0][0] === cells[1][0] ? '覆盖「' + cells[0][0] + '」'
        : cells[0][1] === cells[1][1] ? '覆盖「' + cells[0][1] + '」' : '对角两组',
    };
  }).sort((a, b) => b.count - a.count || b.base - a.base || a.idx - b.idx);

  const oePick = counts.oe.单 >= counts.oe.双 ? '单' : '双';
  const bsPick = counts.bs.大 >= counts.bs.小 ? '大' : '小';

  return {
    target: new Date(targetT + 8 * 3600000).toISOString().slice(11, 16),
    targetMs: targetT,
    days: dayN,
    dayN,
    n: k,
    low: dayN < MIN_SAMPLES,
    window: { before: WINDOW_ISSUES, after: WINDOW_ISSUES, center: true },
    samples,
    counts,
    oe: {
      pick: oePick,
      prob: Math.round(pOe * 10000) / 10000,
      pct: pct1(share(counts.oe[oePick])),
    },
    bs: {
      pick: bsPick,
      prob: Math.round(pBs * 10000) / 10000,
      pct: pct1(share(counts.bs[bsPick])),
    },
    cellShare,
    cellPct: COMBO_KEYS.map((c) => ({ key: c, pct: pct1(cellShare[c]) }))
      .sort((a, b) => b.pct - a.pct),
    pair: pairs[0].pick,
    pairs,
  };
}

module.exports = { predict, predictNeighbors, LOOKBACK_DAYS, TOL_SEC, MIN_SAMPLES, WINDOW_ISSUES };

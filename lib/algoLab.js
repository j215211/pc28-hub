'use strict';
/**
 * 内置算法库 · 100 路（影子面板 · 0 权重观测）
 *
 * 目的：把「单双 / 大小 / 双组」三个维度的本地候选算法一次性摊开，
 * 每路只用自己的机制给出下期预测，并按近 30 期与近 240 期 walk-forward
 * 命中率、当前连中/连错展示，供面板排序观察。不参与任何正式推荐。
 *
 * 机制分两类（全部只用当前时点之前的数据，严格 walk-forward）：
 *   - direct：直接由最近 N 期序列、数字位置、时段、结构基率或方向边际给出预测；
 *   - cond：状态 → 历史同状态下期结果分布（贝叶斯平滑），样本不足时回退基准。
 *
 * 三个维度合计 100 路：单双 33、大小 33、双组 34。
 * 双组不是固定对角：方向跟随 / 方向交叉 / 独立边际 / 杀组补集 / 四格热冷 /
 * 位置条件等机制会按当期证据给出不同两格，只有结构类算法才恒为「大双+小单」。
 *
 * 口径：本文件是展示用回测榜单，不写数据库、不做赛后补录；
 * 每次开奖后整体重算，因此「下期」与连势会随最新开奖滚动。
 */
const CELLS = ['大单', '大双', '小单', '小双'];
const BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const BASE_ARR = [BASE.大单, BASE.大双, BASE.小单, BASE.小双];
const FRAMES = 240;
const WARM = 1500;
const MIN_N = 8;
const PRIOR = 2;
const RECENT = 30;
const TRAIL = 12;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function pct1(x) { return Math.round(x * 1000) / 10; }

/* ---------------- 开奖上下文 ---------------- */

function slotOf(time) {
  const m = /\s(\d{2}):(\d{2})/.exec(String(time || ''));
  if (!m) return null;
  return Number(m[1]) * 6 + Math.floor(Number(m[2]) / 10);
}

function buildCtx(asc) {
  const n = asc.length;
  const sums = new Array(n);
  const nums = new Array(n);
  const oe = new Uint8Array(n);
  const bs = new Uint8Array(n);
  const cell = new Uint8Array(n);
  const slot = new Array(n);
  for (let i = 0; i < n; i++) {
    const d = asc[i] || {};
    const num = Array.isArray(d.num) && d.num.length === 3 ? d.num : null;
    const sum = Number(d.sum != null ? d.sum : (num ? num[0] + num[1] + num[2] : NaN));
    nums[i] = num;
    if (!isFinite(sum)) continue;
    sums[i] = sum;
    oe[i] = sum % 2 ? 1 : 0;
    bs[i] = sum >= 14 ? 1 : 0;
    cell[i] = (sum >= 14 ? 0 : 2) + (sum % 2 ? 0 : 1);
    slot[i] = d.slot != null ? Number(d.slot) : slotOf(d.time);
  }
  return { n, asc, sums, nums, oe, bs, cell, slot };
}

/* ---------------- 通用工具 ---------------- */

function windowCounts(ctx, market, j, N) {
  const from = Math.max(0, j - Math.max(1, N));
  if (market === 'dg') {
    const c = [0, 0, 0, 0];
    for (let i = from; i < j; i++) c[ctx.cell[i]] += 1;
    return c;
  }
  const arr = market === 'oe' ? ctx.oe : ctx.bs;
  const c = [0, 0];
  for (let i = from; i < j; i++) c[arr[i]] += 1;
  return c;
}

function dirPick(market, counts, hot) {
  const lo = market === 'oe' ? '双' : '小';
  const hi = market === 'oe' ? '单' : '大';
  if (counts[1] === counts[0]) return hot ? hi : lo;
  const up = counts[1] > counts[0];
  return (up === !!hot) ? hi : lo;
}

function cellOrder(counts, hot, prior) {
  const p = prior || 0;
  const score = counts.map((c, i) => c + p * BASE_ARR[i]);
  const idx = [0, 1, 2, 3];
  if (hot !== false) {
    idx.sort((a, b) => score[b] - score[a] || BASE_ARR[b] - BASE_ARR[a] || a - b);
  } else {
    idx.sort((a, b) => score[a] - score[b] || BASE_ARR[a] - BASE_ARR[b] || a - b);
  }
  return idx;
}

function pairOf(order) { return [CELLS[order[0]], CELLS[order[1]]]; }

/** 两格统一按四象顺序输出（大单 → 大双 → 小单 → 小双），避免同一组合出现两种写法 */
function pairText(cells) {
  return cells.slice().sort((a, b) => CELLS.indexOf(a) - CELLS.indexOf(b)).join('+');
}

function lastDir(ctx, market, j) {
  if (j < 1) return null;
  if (market === 'oe') return ctx.oe[j - 1] ? '单' : '双';
  if (market === 'bs') return ctx.bs[j - 1] ? '大' : '小';
  return CELLS[ctx.cell[j - 1]];
}

function flipDir(pick) {
  if (pick === '单') return '双';
  if (pick === '双') return '单';
  if (pick === '大') return '小';
  return '大';
}

function strOutcome(ctx, market, i) {
  if (market === 'oe') return ctx.oe[i] ? '单' : '双';
  if (market === 'bs') return ctx.bs[i] ? '大' : '小';
  return String(ctx.cell[i]);
}

function curRun(ctx, market, j) {
  if (j < 1) return { v: null, len: 0 };
  const v = strOutcome(ctx, market, j - 1);
  let len = 1;
  for (let i = j - 2; i >= 0 && strOutcome(ctx, market, i) === v && len < 8; i--) len += 1;
  return { v, len };
}

function bucketOf(sum) {
  if (sum <= 9) return '0-9';
  if (sum <= 13) return '10-13';
  if (sum <= 17) return '14-17';
  return '18+';
}

function digitAt(ctx, j, p) {
  if (j < 1) return null;
  const num = ctx.nums[j - 1];
  return num && num[p] != null ? num[p] : null;
}

function digitState(ctx, j, p, feature) {
  const v = digitAt(ctx, j, p);
  if (v == null) return null;
  if (feature === 'oe') return v % 2;
  if (feature === 'bs') return v >= 5 ? 1 : 0;
  if (feature === 'mod3') return v % 3;
  if (feature === 'val') return v;
  if (feature === 'delta') {
    const pv = digitAt(ctx, j - 1, p);
    return pv == null ? null : clamp(v - pv, -9, 9) > 0 ? 1 : v - pv < 0 ? -1 : 0;
  }
  if (feature === 'mean') {
    const num = ctx.nums[j - 1];
    if (!num) return null;
    const m = (num[0] + num[1] + num[2]) / 3;
    return v > m ? 1 : v < m ? -1 : 0;
  }
  if (feature === 'rank') {
    const num = ctx.nums[j - 1];
    if (!num) return null;
    const mx = Math.max(num[0], num[1], num[2]);
    const mn = Math.min(num[0], num[1], num[2]);
    return v === mx ? 0 : v === mn ? 2 : 1;
  }
  if (feature === 'restOe') {
    const num = ctx.nums[j - 1];
    if (!num) return null;
    return (num[0] + num[1] + num[2] - v) % 2;
  }
  return v;
}

function pairState(ctx, j, a, b, feature) {
  if (j < 1) return null;
  const num = ctx.nums[j - 1];
  if (!num) return null;
  const s = num[a] + num[b];
  if (feature === 'oe') return s % 2;
  if (feature === 'bs') return s >= 10 ? 1 : 0;
  if (feature === 'mod3') return s % 3;
  return s;
}

/* ---------------- 状态 / 条件模型 ---------------- */

function stateSum(ctx, j) {
  return j < 1 || ctx.sums[j - 1] == null ? null : 's' + ctx.sums[j - 1];
}
function stateSumBucket(ctx, j) {
  return j < 1 || ctx.sums[j - 1] == null ? null : 'b' + bucketOf(ctx.sums[j - 1]);
}
function stateSumTail(ctx, j) {
  return j < 1 || ctx.sums[j - 1] == null ? null : 't' + (ctx.sums[j - 1] % 10);
}
function stateSumMod(ctx, j) {
  return j < 1 || ctx.sums[j - 1] == null ? null : 'm' + (ctx.sums[j - 1] % 3);
}
function stateLast(ctx, market) {
  return (ctx2, j) => (j < 1 ? null : 'l' + strOutcome(ctx2, market, j - 1));
}
function stateRun(ctx, market) {
  return (ctx2, j) => {
    const r = curRun(ctx2, market, j);
    return r.v == null ? null : 'r' + r.v + ':' + r.len;
  };
}
function statePattern(market, k) {
  return (ctx2, j) => {
    if (j < k) return null;
    let s = 'p';
    for (let i = j - k; i < j; i++) s += strOutcome(ctx2, market, i);
    return s;
  };
}
function stateCombo(ctx2, j) {
  return j < 1 ? null : 'c' + ctx2.cell[j - 1];
}
function stateCellPattern(k) {
  return (ctx2, j) => {
    if (j < k) return null;
    let s = 'q';
    for (let i = j - k; i < j; i++) s += ctx2.cell[i];
    return s;
  };
}
function stateDigit(p, feature) {
  return (ctx2, j) => {
    const v = digitState(ctx2, j, p, feature);
    return v == null ? null : 'd' + p + '_' + feature + '_' + v;
  };
}
function statePair(a, b, feature) {
  return (ctx2, j) => {
    const v = pairState(ctx2, j, a, b, feature);
    return v == null ? null : 'u' + a + b + '_' + feature + '_' + v;
  };
}
function stateOddCount(ctx2, j) {
  if (j < 1) return null;
  const num = ctx2.nums[j - 1];
  if (!num) return null;
  return 'o' + ((num[0] % 2) + (num[1] % 2) + (num[2] % 2));
}
function stateBigCount(ctx2, j) {
  if (j < 1) return null;
  const num = ctx2.nums[j - 1];
  if (!num) return null;
  return 'g' + ((num[0] >= 5 ? 1 : 0) + (num[1] >= 5 ? 1 : 0) + (num[2] >= 5 ? 1 : 0));
}
function stateSlot(ctx2, j) {
  if (j < 1) return null;
  const s = ctx2.slot[j - 1];
  return s == null ? null : 'h' + s;
}

/* ---------------- 条件引擎 ---------------- */

function newBucket() { return { c: [0, 0, 0, 0], n: 0 }; }

function addOutcome(map, key, market, ctx, j) {
  if (key == null) return;
  let b = map.get(key);
  if (!b) { b = newBucket(); map.set(key, b); }
  b.n += 1;
  if (market === 'oe') b.c[ctx.oe[j]] += 1;
  else if (market === 'bs') b.c[ctx.bs[j]] += 1;
  else b.c[ctx.cell[j]] += 1;
}

function fallbackPick(market) {
  if (market === 'oe') return '单';
  if (market === 'bs') return '大';
  return '大双+小单';
}

function condPick(def, map, key) {
  if (key == null) return fallbackPick(def.market);
  const b = map.get(key);
  if (!b || b.n < MIN_N) return fallbackPick(def.market);
  if (def.market === 'oe') {
    const p = (b.c[1] + PRIOR * 0.5) / (b.n + PRIOR);
    return p >= 0.5 ? '单' : '双';
  }
  if (def.market === 'bs') {
    const p = (b.c[1] + PRIOR * 0.5) / (b.n + PRIOR);
    return p >= 0.5 ? '大' : '小';
  }
  const score = b.c.map((c, i) => c + PRIOR * BASE_ARR[i]);
  const idx = [0, 1, 2, 3].sort((x, y) => score[y] - score[x] || BASE_ARR[y] - BASE_ARR[x] || x - y);
  return pairText([CELLS[idx[0]], CELLS[idx[1]]]);
}

function evalCond(def, ctx, statsFrom) {
  const n = ctx.n;
  const map = new Map();
  const warmFrom = Math.max(1, statsFrom - WARM);
  const picks = new Array(n + 1).fill(null);
  for (let j = warmFrom; j <= n - 1; j++) {
    const key = def.state(ctx, j);
    if (j >= statsFrom) picks[j] = condPick(def, map, key);
    addOutcome(map, key, def.market, ctx, j);
  }
  picks[n] = condPick(def, map, def.state(ctx, n));
  return picks;
}

function evalDirect(def, ctx, statsFrom) {
  const n = ctx.n;
  const picks = new Array(n + 1).fill(null);
  const from = Math.max(1, statsFrom);
  for (let j = from; j <= n; j++) {
    try { picks[j] = def.fn(ctx, j); } catch (e) { picks[j] = fallbackPick(def.market); }
  }
  return picks;
}

/* ---------------- 判定 / 统计 ---------------- */

function judge(market, pick, ctx, j) {
  if (pick == null) return false;
  if (market === 'oe') return pick === (ctx.oe[j] ? '单' : '双');
  if (market === 'bs') return pick === (ctx.bs[j] ? '大' : '小');
  return String(pick).split('+').indexOf(CELLS[ctx.cell[j]]) >= 0;
}

function pickText(pick) {
  if (pick == null) return null;
  return Array.isArray(pick) ? pick.join('+') : String(pick);
}

function statOf(def, ctx, picks) {
  const n = ctx.n;
  const from = Math.max(1, n - FRAMES);
  const marks = [];
  let settled = 0;
  let hits = 0;
  let runDir = null;
  let run = 0;
  let bestHit = 0;
  let bestMiss = 0;
  for (let j = from; j <= n - 1; j++) {
    const pick = picks[j];
    if (pick == null) continue;
    const hit = judge(def.market, pick, ctx, j);
    settled += 1;
    if (hit) hits += 1;
    marks.push(hit ? 1 : 0);
    if (runDir === hit) run += 1;
    else { runDir = hit; run = 1; }
    if (hit && run > bestHit) bestHit = run;
    if (!hit && run > bestMiss) bestMiss = run;
  }
  const lastN = marks.slice(-RECENT);
  const recentHits = lastN.reduce((a, b) => a + b, 0);
  let dir = null;
  let len = 0;
  for (let i = marks.length - 1; i >= 0; i--) {
    const h = marks[i] === 1;
    if (dir == null) { dir = h; len = 1; }
    else if (h === dir) len += 1;
    else break;
  }
  const pick = pickText(picks[n]);
  return {
    id: def.id,
    market: def.market,
    name: def.name,
    mech: def.mech,
    pick,
    cells: def.market === 'dg' && pick ? pick.split('+') : null,
    settled,
    hits,
    hitRate: settled ? pct1(hits / settled) : null,
    recent: lastN.length,
    recentHits,
    recentRate: lastN.length ? pct1(recentHits / lastN.length) : null,
    streak: { dir: dir == null ? null : (dir ? 'hit' : 'miss'), len },
    bestHit,
    bestMiss,
    trail: marks.slice(-TRAIL),
  };
}

function sortRows(a, b) {
  if (b.recentRate !== a.recentRate) return (b.recentRate || 0) - (a.recentRate || 0);
  if (b.hitRate !== a.hitRate) return (b.hitRate || 0) - (a.hitRate || 0);
  const ah = a.streak && a.streak.dir === 'hit' ? a.streak.len : 0;
  const bh = b.streak && b.streak.dir === 'hit' ? b.streak.len : 0;
  if (bh !== ah) return bh - ah;
  return a.id < b.id ? -1 : 1;
}

function marketSummary(rows) {
  const keys = ['oe', 'bs', 'dg'];
  const out = {};
  for (const k of keys) {
    const list = rows.filter((r) => r.market === k);
    const rated = list.filter((r) => r.recentRate != null);
    const avg = rated.length ? rated.reduce((s, r) => s + r.recentRate, 0) / rated.length : null;
    const top = list.slice().sort(sortRows)[0] || null;
    out[k] = {
      count: list.length,
      avgRecent: avg == null ? null : pct1(avg / 100),
      best: top ? { name: top.name, rate: top.recentRate, pick: top.pick } : null,
    };
  }
  return out;
}

function dgDist(rows) {
  const dist = new Map();
  for (const r of rows) {
    if (r.market !== 'dg' || !r.pick) continue;
    dist.set(r.pick, (dist.get(r.pick) || 0) + 1);
  }
  return Array.from(dist.entries())
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([pick, n]) => ({ pick, n }));
}

/* ---------------- 算法目录 ---------------- */

const DEFS = [];
const SEQ = { oe: 0, bs: 0, dg: 0 };

function addDirect(market, name, mech, fn) {
  SEQ[market] += 1;
  DEFS.push({ id: market + String(SEQ[market]).padStart(2, '0'), market, name, mech, kind: 'direct', fn });
}
function addCond(market, name, mech, state) {
  SEQ[market] += 1;
  DEFS.push({ id: market + String(SEQ[market]).padStart(2, '0'), market, name, mech, kind: 'cond', state });
}

function directMajority(market, N) {
  return (ctx, j) => dirPick(market, windowCounts(ctx, market, j, N), true);
}
function directCold(market, N) {
  return (ctx, j) => dirPick(market, windowCounts(ctx, market, j, N), false);
}
function directBayes(market, N) {
  return (ctx, j) => {
    const c = windowCounts(ctx, market, j, N);
    const p = (c[1] + 1) / (N + 2);
    if (market === 'oe') return p >= 0.5 ? '单' : '双';
    return p >= 0.5 ? '大' : '小';
  };
}
function directLast(market) {
  return (ctx, j) => lastDir(ctx, market, j);
}
function directFlip(market) {
  return (ctx, j) => {
    const last = lastDir(ctx, market, j);
    return last == null ? fallbackPick(market) : flipDir(last);
  };
}

function pairHot(N) {
  return (ctx, j) => {
    const order = cellOrder(windowCounts(ctx, 'dg', j, N), true, 0);
    return pairText(pairOf(order));
  };
}
function pairCold(N) {
  return (ctx, j) => {
    const order = cellOrder(windowCounts(ctx, 'dg', j, N), false, 0);
    return pairText(pairOf(order));
  };
}
function pairBayes(N) {
  return (ctx, j) => {
    const order = cellOrder(windowCounts(ctx, 'dg', j, N), true, PRIOR);
    return pairText(pairOf(order));
  };
}

function pairStruct() {
  return () => '大双+小单';
}
function pairReverseStruct() {
  return () => '大单+小双';
}
function pairStructRecent(N) {
  return (ctx, j) => {
    const c = windowCounts(ctx, 'dg', j, N);
    const score = c.map((v, i) => BASE_ARR[i] * 10 + v);
    const idx = [0, 1, 2, 3].sort((a, b) => score[b] - score[a] || BASE_ARR[b] - BASE_ARR[a] || a - b);
    return pairText(pairOf(idx));
  };
}
function pairLastPartner() {
  return (ctx, j) => {
    if (j < 1) return '大双+小单';
    const last = CELLS[ctx.cell[j - 1]];
    const order = [0, 1, 2, 3].filter((i) => CELLS[i] !== last)
      .sort((a, b) => BASE_ARR[b] - BASE_ARR[a] || a - b);
    return pairText([last, CELLS[order[0]]]);
  };
}
function pairLastExclude() {
  return (ctx, j) => {
    if (j < 1) return '大双+小单';
    const last = CELLS[ctx.cell[j - 1]];
    const idx = [0, 1, 2, 3].filter((i) => CELLS[i] !== last)
      .sort((a, b) => BASE_ARR[b] - BASE_ARR[a] || a - b);
    return pairText(pairOf(idx));
  };
}

function pairDirFollow(N) {
  return (ctx, j) => {
    const co = windowCounts(ctx, 'oe', j, N);
    const cb = windowCounts(ctx, 'bs', j, N);
    const mo = Math.abs(co[1] - co[0]) / (N + 2);
    const mb = Math.abs(cb[1] - cb[0]) / (N + 2);
    const oePick = co[1] >= co[0] ? '单' : '双';
    const bsPick = cb[1] >= cb[0] ? '大' : '小';
    if (mb > mo + 1e-9) return pairText([bsPick + '单', bsPick + '双']);
    if (mo > mb + 1e-9) return pairText(['大' + oePick, '小' + oePick]);
    return '大双+小单';
  };
}
function pairDirCross(N) {
  return (ctx, j) => {
    const co = windowCounts(ctx, 'oe', j, N);
    const cb = windowCounts(ctx, 'bs', j, N);
    const oePick = co[1] >= co[0] ? '单' : '双';
    const bsPick = cb[1] >= cb[0] ? '大' : '小';
    const score = CELLS.map((c) => (c[1] === oePick ? 1 : 0) + (c[0] === bsPick ? 1 : 0) + BASE[c] * 0.001);
    const idx = [0, 1, 2, 3].sort((a, b) => score[b] - score[a] || BASE_ARR[b] - BASE_ARR[a] || a - b);
    return pairText(pairOf(idx));
  };
}
function pairMarginal(N) {
  return (ctx, j) => {
    const co = windowCounts(ctx, 'oe', j, N);
    const cb = windowCounts(ctx, 'bs', j, N);
    const pOe = (co[1] + 1) / (N + 2);
    const pBs = (cb[1] + 1) / (N + 2);
    const score = CELLS.map((c) => {
      const po = c[1] === '单' ? pOe : 1 - pOe;
      const pb = c[0] === '大' ? pBs : 1 - pBs;
      return po * pb + BASE[c] * 1e-6;
    });
    const idx = [0, 1, 2, 3].sort((a, b) => score[b] - score[a] || BASE_ARR[b] - BASE_ARR[a] || a - b);
    return pairText(pairOf(idx));
  };
}
function pairKill(N) {
  return (ctx, j) => {
    const c = windowCounts(ctx, 'dg', j, N);
    const score = c.map((v, i) => v + PRIOR * BASE_ARR[i]);
    const idx = [0, 1, 2, 3].sort((a, b) => score[a] - score[b] || BASE_ARR[a] - BASE_ARR[b] || a - b);
    return pairText(pairOf(idx));
  };
}

/* ---- 单双 33 路 ---- */
addDirect('oe', '跟随上期', '上期和值单双直接延续', directLast('oe'));
addDirect('oe', '反转上期', '上期和值单双反向', directFlip('oe'));
addDirect('oe', '近5期多数', '近 5 期单双多数票', directMajority('oe', 5));
addDirect('oe', '近10期多数', '近 10 期单双多数票', directMajority('oe', 10));
addDirect('oe', '近20期多数', '近 20 期单双多数票', directMajority('oe', 20));
addDirect('oe', '近30期多数', '近 30 期单双多数票', directMajority('oe', 30));
addDirect('oe', '近60期多数', '近 60 期单双多数票', directMajority('oe', 60));
addDirect('oe', '近120期多数', '近 120 期单双多数票', directMajority('oe', 120));
addDirect('oe', '近10期冷号', '近 10 期单双少数方向', directCold('oe', 10));
addDirect('oe', '近30期冷号', '近 30 期单双少数方向', directCold('oe', 30));
addDirect('oe', '近10期贝叶斯', '近 10 期 + Beta 平滑', directBayes('oe', 10));
addDirect('oe', '近30期贝叶斯', '近 30 期 + Beta 平滑', directBayes('oe', 30));
addCond('oe', '和值相同', '同和值历史下一期单双', stateSum);
addCond('oe', '和值档', '同和值区间历史下一期单双', stateSumBucket);
addCond('oe', '和值尾数', '同和值尾历史下一期单双', stateSumTail);
addCond('oe', '和值模3', '同和值模 3 历史下一期单双', stateSumMod);
addCond('oe', '上期单双转移', '上期单双 → 下期单双转移', stateLast('oe'));
addCond('oe', '连开长度延续', '当前单双连开长度 → 下期', stateRun('oe'));
addCond('oe', '近3期形态', '近 3 期单双形态 → 下期', statePattern('oe', 3));
addCond('oe', '近4期形态', '近 4 期单双形态 → 下期', statePattern('oe', 4));
addCond('oe', '近5期形态', '近 5 期单双形态 → 下期', statePattern('oe', 5));
addCond('oe', '第一位单双', '第一位单双 → 下期和值单双', stateDigit(0, 'oe'));
addCond('oe', '第二位单双', '第二位单双 → 下期和值单双', stateDigit(1, 'oe'));
addCond('oe', '第三位单双', '第三位单双 → 下期和值单双', stateDigit(2, 'oe'));
addCond('oe', '第一位大小', '第一位大小 → 下期和值单双', stateDigit(0, 'bs'));
addCond('oe', '第二位大小', '第二位大小 → 下期和值单双', stateDigit(1, 'bs'));
addCond('oe', '第三位大小', '第三位大小 → 下期和值单双', stateDigit(2, 'bs'));
addCond('oe', '三位单数个数', '三位中单数个数 → 下期单双', stateOddCount);
addCond('oe', '前两位和单双', '首位+次位和单双 → 下期', statePair(0, 1, 'oe'));
addCond('oe', '首尾和单双', '首位+末位和单双 → 下期', statePair(0, 2, 'oe'));
addCond('oe', '次尾和单双', '次位+末位和单双 → 下期', statePair(1, 2, 'oe'));
addCond('oe', '同刻时段', '同一十分钟刻度的历史下期单双', stateSlot);
addCond('oe', '上期四象', '上期四象 → 下期单双', stateCombo);

/* ---- 大小 33 路 ---- */
addDirect('bs', '跟随上期', '上期和值大小直接延续', directLast('bs'));
addDirect('bs', '反转上期', '上期和值大小反向', directFlip('bs'));
addDirect('bs', '近5期多数', '近 5 期大小多数票', directMajority('bs', 5));
addDirect('bs', '近10期多数', '近 10 期大小多数票', directMajority('bs', 10));
addDirect('bs', '近20期多数', '近 20 期大小多数票', directMajority('bs', 20));
addDirect('bs', '近30期多数', '近 30 期大小多数票', directMajority('bs', 30));
addDirect('bs', '近60期多数', '近 60 期大小多数票', directMajority('bs', 60));
addDirect('bs', '近120期多数', '近 120 期大小多数票', directMajority('bs', 120));
addDirect('bs', '近10期冷号', '近 10 期大小少数方向', directCold('bs', 10));
addDirect('bs', '近30期冷号', '近 30 期大小少数方向', directCold('bs', 30));
addDirect('bs', '近10期贝叶斯', '近 10 期 + Beta 平滑', directBayes('bs', 10));
addDirect('bs', '近30期贝叶斯', '近 30 期 + Beta 平滑', directBayes('bs', 30));
addCond('bs', '和值相同', '同和值历史下一期大小', stateSum);
addCond('bs', '和值档', '同和值区间历史下一期大小', stateSumBucket);
addCond('bs', '和值尾数', '同和值尾历史下一期大小', stateSumTail);
addCond('bs', '和值模3', '同和值模 3 历史下一期大小', stateSumMod);
addCond('bs', '上期大小转移', '上期大小 → 下期大小转移', stateLast('bs'));
addCond('bs', '连开长度延续', '当前大小连开长度 → 下期', stateRun('bs'));
addCond('bs', '近3期形态', '近 3 期大小形态 → 下期', statePattern('bs', 3));
addCond('bs', '近4期形态', '近 4 期大小形态 → 下期', statePattern('bs', 4));
addCond('bs', '近5期形态', '近 5 期大小形态 → 下期', statePattern('bs', 5));
addCond('bs', '第一位大小', '第一位大小 → 下期和值大小', stateDigit(0, 'bs'));
addCond('bs', '第二位大小', '第二位大小 → 下期和值大小', stateDigit(1, 'bs'));
addCond('bs', '第三位大小', '第三位大小 → 下期和值大小', stateDigit(2, 'bs'));
addCond('bs', '第一位单双', '第一位单双 → 下期和值大小', stateDigit(0, 'oe'));
addCond('bs', '第二位单双', '第二位单双 → 下期和值大小', stateDigit(1, 'oe'));
addCond('bs', '第三位单双', '第三位单双 → 下期和值大小', stateDigit(2, 'oe'));
addCond('bs', '三位大数个数', '三位中大数个数 → 下期大小', stateBigCount);
addCond('bs', '前两位和大小', '首位+次位和大小 → 下期', statePair(0, 1, 'bs'));
addCond('bs', '首尾和大小', '首位+末位和大小 → 下期', statePair(0, 2, 'bs'));
addCond('bs', '次尾和大小', '次位+末位和大小 → 下期', statePair(1, 2, 'bs'));
addCond('bs', '同刻时段', '同一十分钟刻度的历史下期大小', stateSlot);
addCond('bs', '上期四象', '上期四象 → 下期大小', stateCombo);

/* ---- 双组 34 路 ---- */
addDirect('dg', '结构恒对角', '结构基率最优静态两格', pairStruct());
addDirect('dg', '反向对角', '结构基率次优反向两格', pairReverseStruct());
addDirect('dg', '近5期热号', '近 5 期四格频率前二', pairHot(5));
addDirect('dg', '近10期热号', '近 10 期四格频率前二', pairHot(10));
addDirect('dg', '近20期热号', '近 20 期四格频率前二', pairHot(20));
addDirect('dg', '近30期热号', '近 30 期四格频率前二', pairHot(30));
addDirect('dg', '近60期热号', '近 60 期四格频率前二', pairHot(60));
addDirect('dg', '近120期热号', '近 120 期四格频率前二', pairHot(120));
addDirect('dg', '近10期冷门', '近 10 期四格频率后二', pairCold(10));
addDirect('dg', '近30期冷门', '近 30 期四格频率后二', pairCold(30));
addDirect('dg', '近10期贝叶斯', '近 10 期 + 结构先验前二', pairBayes(10));
addDirect('dg', '近30期贝叶斯', '近 30 期 + 结构先验前二', pairBayes(30));
addDirect('dg', '结构+近20期修正', '结构基率为主、近 20 期微调', pairStructRecent(20));
addDirect('dg', '上期四象+结构搭档', '上期四象 + 结构最优搭档', pairLastPartner());
addDirect('dg', '上期四象排除', '排除上期四象后结构前二', pairLastExclude());
addDirect('dg', '方向跟随·近10期', '单双/大小谁更集中就覆盖其两格', pairDirFollow(10));
addDirect('dg', '方向跟随·近20期', '单双/大小谁更集中就覆盖其两格', pairDirFollow(20));
addDirect('dg', '方向交叉·近10期', '单双方向 × 大小方向交叉取前二', pairDirCross(10));
addDirect('dg', '方向交叉·近20期', '单双方向 × 大小方向交叉取前二', pairDirCross(20));
addDirect('dg', '独立边际·近20期', '单双边际 × 大小边际四格后验前二', pairMarginal(20));
addDirect('dg', '杀组补集·近20期', '四格后验最低两格（排除双组）', pairKill(20));
addDirect('dg', '杀组补集·近40期', '四格后验最低两格（排除双组）', pairKill(40));
addCond('dg', '和值相同', '同和值历史下一期四格前二', stateSum);
addCond('dg', '和值档', '同和值区间历史下一期四格前二', stateSumBucket);
addCond('dg', '上期四象转移', '上期四象 → 下期四象转移', stateCombo);
addCond('dg', '近3期四象形态', '近 3 期四象形态 → 下期四格', stateCellPattern(3));
addCond('dg', '近4期四象形态', '近 4 期四象形态 → 下期四格', stateCellPattern(4));
addCond('dg', '第一位单双', '第一位单双 → 下期四格', stateDigit(0, 'oe'));
addCond('dg', '第二位单双', '第二位单双 → 下期四格', stateDigit(1, 'oe'));
addCond('dg', '第三位单双', '第三位单双 → 下期四格', stateDigit(2, 'oe'));
addCond('dg', '三位单数个数', '三位单数个数 → 下期四格', stateOddCount);
addCond('dg', '三位大数个数', '三位大数个数 → 下期四格', stateBigCount);
addCond('dg', '同刻时段', '同一十分钟刻度的历史下期四格', stateSlot);
addCond('dg', '前两位和模3', '首位+次位和模 3 → 下期四格', statePair(0, 1, 'mod3'));

/* ---------------- 对外接口 ---------------- */

let cache = { key: '', out: null };

function payload(asc) {
  if (!Array.isArray(asc) || asc.length < 200) return null;
  const n = asc.length;
  const latest = asc[n - 1] || {};
  const key = String(n) + '|' + (latest.issue || '');
  if (cache.key === key) return cache.out;
  const t0 = Date.now();
  const ctx = buildCtx(asc);
  const statsFrom = Math.max(1, n - FRAMES);
  const rows = DEFS.map((def) => {
    const picks = def.kind === 'cond'
      ? evalCond(def, ctx, statsFrom)
      : evalDirect(def, ctx, statsFrom);
    return statOf(def, ctx, picks);
  }).sort(sortRows);
  rows.forEach((r, i) => { r.rank = i + 1; });
  const out = {
    ok: true,
    count: rows.length,
    latestIssue: latest.issue ? String(latest.issue) : null,
    targetIssue: latest.issue ? String(Number(latest.issue) + 1) : null,
    frames: Math.min(FRAMES, n - 1),
    warm: Math.min(WARM, Math.max(0, n - 2)),
    elapsed: Date.now() - t0,
    generatedAt: Date.now(),
    algorithms: rows,
    markets: marketSummary(rows),
    dgDist: dgDist(rows),
  };
  cache = { key, out };
  return out;
}

/**
 * 逐帧 walk-forward 预测（离线对照用）：picks[i] 只使用 asc[i] 之前的数据，
 * 与 payload 的 cond/direct 判定同口径，但覆盖全部历史帧而非最近 240 帧。
 */
function historyPicks(asc, market) {
  const ctx = buildCtx(asc);
  const defs = DEFS.filter((d) => d.market === market);
  const picks = defs.map((def) => (def.kind === 'cond'
    ? evalCond(def, ctx, 1)
    : evalDirect(def, ctx, 1)));
  return { issues: asc.map((d) => String(d.issue)), defs: defs.map((d) => d.id), picks };
}

module.exports = {
  payload,
  DEFS,
  count: DEFS.length,
  buildCtx,
  evaluate: (asc) => payload(asc),
  // 供离线 walk-forward 对照：逐帧（仅用该帧之前的数据）给出某玩法全部内置算法的预测
  historyPicks,
  FRAMES,
  WARM,
  MIN_N,
};

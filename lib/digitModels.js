'use strict';
/**
 * 位置模型 · 45 路（第一位 / 第二位 / 第三位 / 两位和）
 *
 * 目标：用「当前开奖的三位数字状态」查历史同状态之后下一期和值的单双 / 大小 / 四象分布，
 * 45 路各自给出后验，再按各模型近期命中率动态加权，合成下期和值的单双、大小与双组。
 *
 * 45 = 3 个位置 × 12 条状态规则（单双、大小、模3、数码、升降、单双转移、大小转移、
 *      差值档、均值位、极值位、同位重复、余位和单双）
 *    + 3 个两位和（首位和 / 首尾和 / 次尾和）× 3 条规则（单双、大小、模3）。
 *
 * 口径：
 *   - 严格 walk-forward：预测第 j 期只用「状态出现于第 i 期 → 第 i+1 期结果」且 i+1 ≤ j-1 的样本；
 *   - 状态样本 < MIN_SAMPLES 时该模型弃权；
 *   - 权重 = 该模型最近 W 期可预测帧的命中率映射到 [0.4, 1.8]，样本不足时取 1；
 *   - 只做影子记录（0 权重），达到预注册门槛后才考虑并入正式投票。
 */

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = [0.231, 0.269, 0.269, 0.231]; // 大单 / 大双 / 小单 / 小双
const MIN_SAMPLES = 6;
const RECENT_W = 60;
const WEIGHT_PRIOR = 6;
const WEIGHT_GAIN = 3.0;
const WEIGHT_RANGE = [0.4, 1.8];
const CELL_PRIOR = 4;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function numOf(draw) {
  const n = draw && draw.num;
  return Array.isArray(n) && n.length === 3 ? n : null;
}

/* ---------------- 状态规则 ---------------- */

function sign(diff) { return diff > 0 ? 1 : diff < 0 ? -1 : 0; }

function deltaBucket(diff) {
  if (diff === 0) return 0;
  const a = Math.abs(diff);
  if (diff > 0) return a <= 2 ? 1 : a <= 5 ? 2 : 3;
  return a <= 2 ? 4 : a <= 5 ? 5 : 6;
}

function meanStateAt(d, p) {
  const m = (d[0] + d[1] + d[2]) / 3;
  return d[p] > m ? 1 : d[p] < m ? -1 : 0;
}

function rankStateAt(d, p) {
  const x = d[0], y = d[1], z = d[2];
  if (x === y && y === z) return 3;
  const mx = Math.max(x, y, z);
  const mn = Math.min(x, y, z);
  if (d[p] === mx) return 0; // 最大
  if (d[p] === mn) return 2; // 最小
  return 1; // 中间
}

function restParity(d, p) {
  const s = d[0] + d[1] + d[2] - d[p];
  return s % 2;
}

function pairSum(d, a, b) { return d[a] + d[b]; }

const POS_NAME = ['第一位', '第二位', '第三位'];
const PAIR_SPECS = [
  { a: 0, b: 1, name: '首位和' },
  { a: 0, b: 2, name: '首尾和' },
  { a: 1, b: 2, name: '次尾和' },
];

/** 构造 45 条模型定义（name + state(nums, i)） */
function buildModels() {
  const models = [];
  for (let p = 0; p < 3; p++) {
    const name = POS_NAME[p];
    const mk = (label, state) => models.push({ name: name + '·' + label, state });
    mk('单双', (nums, i) => (nums[i] ? nums[i][p] % 2 : null));
    mk('大小', (nums, i) => (nums[i] ? (nums[i][p] >= 5 ? 1 : 0) : null));
    mk('模3', (nums, i) => (nums[i] ? nums[i][p] % 3 : null));
    mk('数码', (nums, i) => (nums[i] ? nums[i][p] : null));
    mk('升降', (nums, i) => (!nums[i] || !nums[i - 1] ? null : sign(nums[i][p] - nums[i - 1][p])));
    mk('单双转移', (nums, i) => (!nums[i] || !nums[i - 1] ? null
      : (nums[i - 1][p] % 2) * 2 + (nums[i][p] % 2)));
    mk('大小转移', (nums, i) => (!nums[i] || !nums[i - 1] ? null
      : (nums[i - 1][p] >= 5 ? 2 : 0) + (nums[i][p] >= 5 ? 1 : 0)));
    mk('差值', (nums, i) => (!nums[i] || !nums[i - 1] ? null
      : deltaBucket(nums[i][p] - nums[i - 1][p])));
    mk('均值位', (nums, i) => (nums[i] ? meanStateAt(nums[i], p) : null));
    mk('极值位', (nums, i) => (nums[i] ? rankStateAt(nums[i], p) : null));
    mk('同位重复', (nums, i) => (!nums[i] || !nums[i - 1] ? null
      : (nums[i][p] === nums[i - 1][p] ? 1 : 0)));
    mk('余位和单双', (nums, i) => (nums[i] ? restParity(nums[i], p) : null));
  }
  for (const ps of PAIR_SPECS) {
    const mk = (label, state) => models.push({ name: ps.name + '·' + label, state });
    mk('单双', (nums, i) => (nums[i] ? pairSum(nums[i], ps.a, ps.b) % 2 : null));
    mk('大小', (nums, i) => (nums[i] ? (pairSum(nums[i], ps.a, ps.b) >= 10 ? 1 : 0) : null));
    mk('模3', (nums, i) => (nums[i] ? pairSum(nums[i], ps.a, ps.b) % 3 : null));
  }
  return models;
}

const MODELS = buildModels();

/* ---------------- 后验 / 权重 ---------------- */

function newBucket() {
  return {
    n: 0,
    oeO: 0, oeE: 0,
    bsB: 0, bsS: 0,
    cells: [0, 0, 0, 0],
    cellN: 0,
  };
}

function addOutcome(b, oe, bs, cell) {
  b.n += 1;
  if (oe === 1) b.oeO += 1; else b.oeE += 1;
  if (bs === 1) b.bsB += 1; else b.bsS += 1;
  b.cellN += 1;
  b.cells[cell] += 1;
}

/** 近期命中率 → 权重；可预测帧不足 10 时视为无信号，取 1 */
function weightOf(hits, valid, c) {
  let n = 0;
  let h = 0;
  const from = Math.max(1, c - RECENT_W + 1);
  for (let j = from; j <= c; j++) {
    if (!valid[j]) continue;
    n += 1;
    h += hits[j];
  }
  if (n < 10) return { w: 1, n, acc: null };
  const acc = (h + WEIGHT_PRIOR * 0.5) / (n + WEIGHT_PRIOR);
  return { w: clamp(1 + (acc - 0.5) * WEIGHT_GAIN, WEIGHT_RANGE[0], WEIGHT_RANGE[1]), n, acc };
}

/* ---------------- walk-forward 引擎 ---------------- */

/**
 * 对一段升序开奖建一次引擎：
 *   - 对每条模型从前往后累积「状态 → 下期结果」计数；
 *   - 第 j 格 = 历史到 j-1 时给出的后验，严格不含 j 及之后信息；
 *   - 命中数组只对 j ≤ n-1 且当时有足够样本的帧置位。
 * 数组全部用定长 TypedArray，45 路 × 6700 期约 9MB，避免每期对象常驻。
 */
function createEngine(draws) {
  const n = Array.isArray(draws) ? draws.length : 0;
  const nums = new Array(n);
  const outOe = new Int8Array(n);
  const outBs = new Int8Array(n);
  const outCell = new Int8Array(n);
  for (let i = 0; i < n; i++) {
    const d = draws[i];
    const num = numOf(d);
    nums[i] = num;
    const sum = Number(d && d.sum != null ? d.sum : (num ? num[0] + num[1] + num[2] : NaN));
    if (!isFinite(sum)) {
      outOe[i] = -1;
      outBs[i] = -1;
      outCell[i] = -1;
      continue;
    }
    outOe[i] = sum % 2;
    outBs[i] = sum >= 14 ? 1 : 0;
    outCell[i] = (sum >= 14 ? 0 : 2) + (sum % 2 ? 0 : 1);
  }

  const len = MODELS.length;
  const engine = {
    n,
    pOe: new Array(len),
    pBs: new Array(len),
    c0: new Array(len),
    c1: new Array(len),
    c2: new Array(len),
    c3: new Array(len),
    valid: new Array(len),
    pickOe: new Array(len),
    pickBs: new Array(len),
    topA: new Array(len),
    topB: new Array(len),
    hitOe: new Array(len),
    hitBs: new Array(len),
    hitCell: new Array(len),
  };

  for (let m = 0; m < len; m++) {
    const model = MODELS[m];
    const map = new Map();
    const pOe = new Float32Array(n + 2);
    const pBs = new Float32Array(n + 2);
    const c0 = new Float32Array(n + 2);
    const c1 = new Float32Array(n + 2);
    const c2 = new Float32Array(n + 2);
    const c3 = new Float32Array(n + 2);
    const valid = new Uint8Array(n + 2);
    const pickOe = new Uint8Array(n + 2);
    const pickBs = new Uint8Array(n + 2);
    const topA = new Uint8Array(n + 2);
    const topB = new Uint8Array(n + 2);
    const hOe = new Uint8Array(n + 1);
    const hBs = new Uint8Array(n + 1);
    const hCell = new Uint8Array(n + 1);

    for (let j = 1; j <= n; j++) {
      const st = model.state(nums, j - 1);
      const b = st == null ? null : map.get(st);
      if (b && b.n >= MIN_SAMPLES) {
        const po = (b.oeO + 1) / (b.oeO + b.oeE + 2);
        const pb = (b.bsB + 1) / (b.bsB + b.bsS + 2);
        let x0 = b.cells[0] + CELL_PRIOR * COMBO_BASE[0];
        let x1 = b.cells[1] + CELL_PRIOR * COMBO_BASE[1];
        let x2 = b.cells[2] + CELL_PRIOR * COMBO_BASE[2];
        let x3 = b.cells[3] + CELL_PRIOR * COMBO_BASE[3];
        const ct = x0 + x1 + x2 + x3;
        x0 /= ct; x1 /= ct; x2 /= ct; x3 /= ct;
        pOe[j] = po;
        pBs[j] = pb;
        c0[j] = x0; c1[j] = x1; c2[j] = x2; c3[j] = x3;
        valid[j] = 1;
        pickOe[j] = po >= 0.5 ? 1 : 0;
        pickBs[j] = pb >= 0.5 ? 1 : 0;
        const cells = [x0, x1, x2, x3];
        const order = [0, 1, 2, 3].sort((x, y) => cells[y] - cells[x] || COMBO_BASE[y] - COMBO_BASE[x] || x - y);
        topA[j] = order[0];
        topB[j] = order[1];
        if (j <= n - 1 && outCell[j] >= 0) {
          hOe[j] = pickOe[j] === outOe[j] ? 1 : 0;
          hBs[j] = pickBs[j] === outBs[j] ? 1 : 0;
          hCell[j] = (order[0] === outCell[j] || order[1] === outCell[j]) ? 1 : 0;
        }
      }
      if (j <= n - 1 && outCell[j] >= 0 && st != null) {
        let bucket = b;
        if (!bucket) { bucket = newBucket(); map.set(st, bucket); }
        addOutcome(bucket, outOe[j], outBs[j], outCell[j]);
      }
    }

    engine.pOe[m] = pOe;
    engine.pBs[m] = pBs;
    engine.c0[m] = c0;
    engine.c1[m] = c1;
    engine.c2[m] = c2;
    engine.c3[m] = c3;
    engine.valid[m] = valid;
    engine.pickOe[m] = pickOe;
    engine.pickBs[m] = pickBs;
    engine.topA[m] = topA;
    engine.topB[m] = topB;
    engine.hitOe[m] = hOe;
    engine.hitBs[m] = hBs;
    engine.hitCell[m] = hCell;
  }

  return engine;
}

/** 在引擎上合成截止位 c 的下期预测（目标期 = 第 c+1 期）；opts.weighted=false 用于等权对照 */
function aggregate(engine, c, opts) {
  const weighted = !opts || opts.weighted !== false;
  const target = c + 1;
  let wOeSum = 0;
  let pOeSum = 0;
  let wBsSum = 0;
  let pBsSum = 0;
  let wCellSum = 0;
  let nOe = 0;
  let nBs = 0;
  let nDg = 0;
  const votesOe = { 单: 0, 双: 0 };
  const votesBs = { 大: 0, 小: 0 };
  const cellScore = [0, 0, 0, 0];
  const cellVote = [0, 0, 0, 0];
  const modelOut = [];

  for (let m = 0; m < MODELS.length; m++) {
    if (!engine.valid[m][target]) continue;
    const pickOe = engine.pickOe[m][target] ? '单' : '双';
    const pickBs = engine.pickBs[m][target] ? '大' : '小';
    const wOe = weighted ? weightOf(engine.hitOe[m], engine.valid[m], c) : { w: 1, n: 0, acc: null };
    const wBs = weighted ? weightOf(engine.hitBs[m], engine.valid[m], c) : { w: 1, n: 0, acc: null };
    const wCell = weighted ? weightOf(engine.hitCell[m], engine.valid[m], c) : { w: 1, n: 0, acc: null };
    wOeSum += wOe.w;
    pOeSum += wOe.w * engine.pOe[m][target];
    votesOe[pickOe] += wOe.w;
    nOe += 1;
    wBsSum += wBs.w;
    pBsSum += wBs.w * engine.pBs[m][target];
    votesBs[pickBs] += wBs.w;
    nBs += 1;
    if (wCell.w > 0) {
      wCellSum += wCell.w;
      cellScore[0] += wCell.w * engine.c0[m][target];
      cellScore[1] += wCell.w * engine.c1[m][target];
      cellScore[2] += wCell.w * engine.c2[m][target];
      cellScore[3] += wCell.w * engine.c3[m][target];
      // 双组取各模型自己状态后验的前二格投票，而不是把后验摊平（摊平后永远回到结构底）
      cellVote[engine.topA[m][target]] += wCell.w;
      cellVote[engine.topB[m][target]] += wCell.w;
      nDg += 1;
    }
    modelOut.push({
      name: MODELS[m].name,
      oe: pickOe,
      bs: pickBs,
      wOe: Math.round(wOe.w * 100) / 100,
      accOe: wOe.acc == null ? null : Math.round(wOe.acc * 1000) / 10,
      nOe: wOe.n,
    });
  }

  if (!nOe || !nBs) return null;

  const pOe = pOeSum / wOeSum;
  const pBs = pBsSum / wBsSum;
  let cells;
  if (wCellSum > 0) {
    const t = cellScore.reduce((a, b) => a + b, 0) || 1;
    cells = cellScore.map((v) => v / t);
  } else {
    cells = COMBO_BASE.slice();
  }
  const order = wCellSum > 0
    ? [0, 1, 2, 3].sort((x, y) => cellVote[y] - cellVote[x]
      || cells[y] - cells[x] || COMBO_BASE[y] - COMBO_BASE[x] || x - y)
    : [0, 1, 2, 3].sort((x, y) => cells[y] - cells[x] || COMBO_BASE[y] - COMBO_BASE[x] || x - y);
  const top = order.slice(0, 2);
  const cover = cells[top[0]] + cells[top[1]];

  modelOut.sort((a, b) => b.wOe - a.wOe || b.accOe - a.accOe || a.name.localeCompare(b.name));

  return {
    models: MODELS.length,
    target,
    oe: {
      pick: pOe >= 0.5 ? '单' : '双',
      p: pOe,
      pct: Math.round(Math.max(pOe, 1 - pOe) * 1000) / 10,
      active: nOe,
      votes: { 单: Math.round(votesOe.单 * 100) / 100, 双: Math.round(votesOe.双 * 100) / 100 },
    },
    bs: {
      pick: pBs >= 0.5 ? '大' : '小',
      p: pBs,
      pct: Math.round(Math.max(pBs, 1 - pBs) * 1000) / 10,
      active: nBs,
      votes: { 大: Math.round(votesBs.大 * 100) / 100, 小: Math.round(votesBs.小 * 100) / 100 },
    },
    dg: {
      pick: top.map((k) => COMBO_KEYS[k]).join('+'),
      cells: top.map((k) => COMBO_KEYS[k]),
      pct: Math.round(cover * 1000) / 10,
      active: nDg,
      cellsPct: order.map((k) => ({ cell: COMBO_KEYS[k], pct: Math.round(cells[k] * 1000) / 10 })),
    },
    top: modelOut.slice(0, 5),
  };
}

/* ---------------- 对外接口 ---------------- */

let cache = { key: '', engine: null };

function cacheKey(asc) {
  const n = asc.length;
  const last = asc[n - 1];
  return String(n) + '|' + (last && last.issue ? last.issue : '');
}

function engineFor(asc) {
  const n = asc.length;
  const key = cacheKey(asc);
  if (cache.key === key && cache.engine && cache.engine.n === n) return cache.engine;
  const engine = createEngine(asc);
  cache = { key, engine };
  return engine;
}

/** 预测最新一期之后的下期（asc 为升序开奖，最后一期是当前已知最新） */
function predict(asc) {
  if (!Array.isArray(asc) || asc.length < 120) return null;
  const engine = engineFor(asc);
  return aggregate(engine, asc.length - 1);
}

module.exports = {
  MODELS,
  predict,
  createEngine,
  aggregate,
  MIN_SAMPLES,
  RECENT_W,
};

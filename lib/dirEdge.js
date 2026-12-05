'use strict';
/**
 * 上游方向边（oe / bs / combo 三路统一）
 *
 * 旧口径的问题：组合算法只投「一个四象」，按它穷举两组覆盖时，结构底（大双+小单 53.8%）
 * 永远最优，上游再一致也只能做 0.25 次幂的轻微倾斜 → 双组长期恒为「大双+小单」。
 *
 * 新口径把「方向」和「结构」拆开：
 *   1. 方向票：单双看 oe 算法自身、大小看 bs 算法自身，再按 30% 混入组合算法的边际票。
 *      每期先按「近 60 期实测命中（Laplace 向 50% 收缩）」排序，保留表现前 50% 的算法等权投票
 *      （样本 ≥12；池子过小则全保留）。102 期 walk-forward：前 50% 选优 55.9%，全池等权 52.9%，
 *      结构对角 52.0%；增益集中在部分区间，因此只做「选优一半」的温和筛选，不做 TopN 极端筛选。
 *      （更激进的近 60 期指数加权在同期回测为 51–52%，反而放大个体噪声，故不作为默认。）
 *   2. 滚动共识准确率：把最近 60 期逐帧重放（用当前池），统计方向票当时猜对的比例，
 *      作为「信号是否仍在状态」的旁证与界面诊断。
 *   3. 翻组条件（双组离开结构对角）：
 *      单双：方向共识 ≥6pp 且滚动 ≥50% → 顺向覆盖（单/双）。
 *      大小：方向共识 ≥8pp 且滚动 ≥52% → 反向覆盖（回摆）；共识两端在历史上有过热倾向
 *      （内置 869 期翻组命中 58.5%，上游样本较小约 60%），因此用 0.58 的保守置信度。
 *      134 期 walk-forward（无未来函数，样本仅 ~140 期）：双组 61.9%，结构对角 59.0%；
 *      其中单双翻组命中 70%、大小翻组命中 53%。提升有限，但方向上有据。
 *   4. 杀组否决（上游 type=4）：每个杀组算法每期投「杀一个四象」。最近 40 期杀组命中
 *      选前 50% 等权汇总；最高票四象占比 ≥38% 时把该格后验 ×0.5 再归一（保守否决）。
 *      21 期实测：被杀票最高的四象当期仅出现 10%（基线 25%），双组命中 47.6% → 52.4%，
 *      但仅 2–3 期翻组，统计上尚不显著；故仅作临门一脚，等历史累积后再校准闸门。
 *
 * 该模块只做纯计算，不读写数据库；formulaService（当期双组）与 projection（未来推演）共用。
 */
const dabai = require('./dabai');

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const DIAG = ['大双', '小单'];
const PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];

const DIR_MIN_N = 12;        // 单双 / 大小方向算法最小样本
const COMBO_MIN_N = 15;      // 组合算法最小样本
const TRAIL_WIN = 60;        // 滚动共识窗口
const TRAIL_MIN = 12;        // 至少多少个已结算投票才可信
// 实时选优：每期按「近 60 期实测命中」排序，默认保留前 50% 等权投票（等价于淘汰冷算法）。
// perf 模式则按 acc60 连续加权：0.5 为中性，gain 越大越追近期，权重限幅 0.4–1.8。
const PERF_WIN = 60;
const PERF_PRIOR = 6;        // 向 50% 收缩的伪样本数
const PERF_GAIN = 3.0;
const PERF_RANGE = [0.4, 1.8];
const OE_MARGIN = 0.06;      // 单双翻组所需的最小共识幅度
const OE_TRAIL_MIN = 0.50;   // 且滚动共识准确率不能偏冷（≥50%）
// 大小方向：上游组合算法在两端偏「过热」，反向覆盖在小样本回测中略优（102 帧翻组命中 54.2%）；
// 内置 28 方案实测不成立（1200 帧 49%，已停用）。同样要求幅度 ≥8pp 且滚动 ≥52%。
const BS_REV_MARGIN = 0.08;
const BS_REV_TRAIL_MIN = 0.52;
const BS_REV_EFF = 0.58;     // 反向边的保守置信度（不用原始 1-p 过度放大）
const ALPHA = 0.7;           // 四象倾斜指数（旧值 0.25）
const COMBO_MIX = 0.3;       // 组合算法边际票占比
const LEAN_CLAMP = [0.2, 0.8];
// —— 杀组（上游 type=4）——
// 每个杀组算法每期投「杀一个四象」。杀组基线命中 ≈ 四象未出现率（73%–77%），
// 选优后仍只略高于基线；21 期实测（47 个算法全量快照）显示：
//   · 被杀票最高的四象当期仅出现 10%（基线 25%），有「避开」价值；
//   · 但直接混入后验对双组命中提升有限（47.6% → 52.4%，仅 2 期翻组）。
// 因此只做保守否决：最高票四象占比 ≥38% 时，把该格后验 ×0.5 再归一，
// 不足以改变推荐时不动；等历史累积到 200+ 期再校准闸门。
const KILL_MIN_N = 8;        // 杀组算法最小已结算样本
const KILL_WIN = 40;         // 杀组滚动窗口
const KILL_PRIOR = 4;        // 向 75% 基线收缩的伪样本数
const KILL_BASE = 0.75;
const KILL_SELECT = 0.5;     // 按近 40 期杀组命中保留前 50%
const KILL_GATE = 0.38;      // 最高票四象占比闸门
const KILL_DAMP = 0.5;       // 闸门触发时该格后验乘数

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const issueNum = (s) => Number(s) || 0;

function parsePick(kind, raw) {
  if (!raw || !raw.p) return null;
  if (kind === 'combo') {
    const cp = dabai.parseCombo(String(raw.p));
    return cp ? cp.combo : null;
  }
  if (kind === 'kill') return dabai.parseKill(String(raw.p));
  const v = String(raw.p);
  return v === '单' || v === '双' || v === '大' || v === '小' ? v : null;
}

/** 为一路市场建索引：每个算法按已结算节点排序，附累计命中，供任意 cutoff 快速取样本数 */
function buildIndex(marketState, kind, drawMap) {
  const formulas = (marketState && marketState.formulas) || {};
  const out = [];
  for (const id of Object.keys(formulas)) {
    const preds = (formulas[id] && formulas[id].preds) || {};
    const pts = [];
    for (const iss of Object.keys(preds)) {
      const p = preds[iss];
      if (!p || !p.p) continue;
      const q = issueNum(iss);
      if (!q) continue;
      const draw = drawMap.get(String(iss));
      if (!draw || draw.sum == null) continue;
      const actual = dabai.actualCombo(Number(draw.sum));
      const label = parsePick(kind, p);
      if (!label) continue;
      const hit = kind === 'kill'
        ? (label !== actual ? 1 : 0)                       // 杀组：该四象未出现即命中
        : kind === 'combo'
          ? (label === actual ? 1 : 0)
          : (label === (kind === 'oe' ? actual[1] : actual[0]) ? 1 : 0);
      pts.push({ q, hit });
    }
    if (!pts.length) continue;
    pts.sort((a, b) => a.q - b.q);
    const cum = new Int32Array(pts.length + 1);
    for (let i = 0; i < pts.length; i++) cum[i + 1] = cum[i] + pts[i].hit;
    out.push({ id, pts, cum, picks: preds });
  }
  return out;
}

/** cutoff=T 时的样本数与累计准确率 */
function countAt(algo, T) {
  const pts = algo.pts;
  let lo = 0, hi = pts.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (pts[m].q <= T) lo = m + 1; else hi = m;
  }
  return { n: lo, acc: lo ? algo.cum[lo] / lo : 0.5 };
}

/** cutoff=T 时最近 win 期的样本数与命中数（用于实时选优） */
function windowAt(algo, T, win) {
  const pts = algo.pts;
  const upto = (cut) => {
    let lo = 0, hi = pts.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (pts[m].q <= cut) lo = m + 1; else hi = m;
    }
    return lo;
  };
  const hi = upto(T);
  const lo = upto(T - win);
  return { n: hi - lo, hits: algo.cum[hi] - algo.cum[lo] };
}

/** cutoff=T 时每个算法的入选样本 + 下期（T+1）预测 + 近 60 期表现 */
function rowsAt(index, kind, T) {
  const rows = [];
  for (const a of index) {
    const pick = parsePick(kind, a.picks[String(T + 1)]);
    if (!pick) continue;
    const st = countAt(a, T);
    if (!st.n) continue;
    const w = windowAt(a, T, PERF_WIN);
    const acc60 = (w.hits + PERF_PRIOR * 0.5) / (w.n + PERF_PRIOR);
    rows.push({ id: a.id, pick, n: st.n, acc: st.acc, n60: w.n, hits60: w.hits, acc60 });
  }
  return rows;
}

/** 方向池票（Laplace +1）；opts.mode：equal 等权 / perf 表现加权 / top 近60期前半 / best 前10 */
function poolVotes(rows, side, kind, opts) {
  const o = opts || {};
  const gain = o.gain != null ? o.gain : 0;
  const minN = kind === 'combo' ? COMBO_MIN_N : DIR_MIN_N;
  const elig = rows.filter((r) => r.n >= minN);
  let use = elig.length ? elig : rows;
  const mode = o.mode || 'top';
  if ((mode === 'top' || mode === 'best') && use.length > 6) {
    const ranked = use.slice().sort((a, b) => b.acc60 - a.acc60);
    const frac = o.frac || (mode === 'best' ? 0.25 : 0.5);
    const keep = Math.max(5, Math.ceil(ranked.length * frac));
    use = ranked.slice(0, keep);
  }
  const votes = { 大: 1, 小: 1, 单: 1, 双: 1 };
  const counts = { 大: 0, 小: 0, 单: 0, 双: 0 };
  let accSum = 0, wSum = 0, top = 0, acc60Sum = 0;
  for (const r of use) {
    const key = kind === 'combo' ? r.pick[side === 'bs' ? 0 : 1] : r.pick;
    const g = mode === 'perf' && gain > 0
      ? clamp(1 + (r.acc60 - 0.5) * gain, PERF_RANGE[0], PERF_RANGE[1])
      : 1;
    votes[key] += g;
    counts[key] += 1;
    accSum += r.acc * g;
    wSum += g;
    acc60Sum += r.acc60;
    if (r.n60 >= 20 && r.acc60 > top) top = r.acc60;
  }
  const p = side === 'bs'
    ? votes.大 / (votes.大 + votes.小)
    : votes.单 / (votes.单 + votes.双);
  return {
    p,
    acc: wSum ? accSum / wSum : 0.5,
    avg60: use.length ? acc60Sum / use.length : 0.5,
    pool: use.length,
    top,
    counts,
  };
}

/** 某 cutoff 的方向票（单双 / 大小），组合算法只贡献边际票 */
function directionAt(ctx, T, opts) {
  const o = opts || {};
  const gain = o.gain != null ? o.gain : PERF_GAIN;
  // 默认按近 60 期表现取前 50%（walk-forward 102 帧：top50 55.9% > 等权 52.9% > 对角 52.0%）
  const mode = o.mode || 'top';
  const po = poolVotes(rowsAt(ctx.oe, 'oe', T), 'oe', 'oe', { mode, gain, frac: o.frac });
  const pb = poolVotes(rowsAt(ctx.bs, 'bs', T), 'bs', 'bs', { mode, gain, frac: o.frac });
  const rc = rowsAt(ctx.combo, 'combo', T);
  let pOe = po.p;
  let pBs = pb.p;
  let comboPool = 0;
  if (rc.length) {
    const co = poolVotes(rc, 'oe', 'combo', { mode, gain, frac: o.frac });
    const cb = poolVotes(rc, 'bs', 'combo', { mode, gain, frac: o.frac });
    pOe = (1 - COMBO_MIX) * pOe + COMBO_MIX * co.p;
    pBs = (1 - COMBO_MIX) * pBs + COMBO_MIX * cb.p;
    comboPool = co.pool;
  }
  // 不再向 50% 收缩（放宽倾斜），只做限幅；是否真的偏离结构底由翻组条件决定
  pOe = clamp(pOe, LEAN_CLAMP[0], LEAN_CLAMP[1]);
  pBs = clamp(pBs, LEAN_CLAMP[0], LEAN_CLAMP[1]);
  return {
    pOe, pBs,
    oePick: pOe >= 0.5 ? '单' : '双',
    bsPick: pBs >= 0.5 ? '大' : '小',
    pools: { oe: po.pool, bs: pb.pool, combo: comboPool },
    votes: { oe: po.counts, bs: pb.counts },
    algoAcc: { oe: po.acc, bs: pb.acc },
    topAcc: { oe: po.top, bs: pb.top },
  };
}

/** 滚动共识准确率：最近 TRAIL_WIN 期逐帧重放方向票并对照开奖 */
function trailing(ctx, T, opts) {
  let oeN = 0, oeHit = 0, bsN = 0, bsHit = 0;
  const from = Math.max(1, T - TRAIL_WIN + 1);
  for (let q = from; q <= T; q++) {
    const draw = ctx.drawMap.get(String(q));
    if (!draw || draw.sum == null) continue;
    const v = directionAt(ctx, q - 1, opts);
    const actual = dabai.actualCombo(Number(draw.sum));
    oeN++;
    bsN++;
    if (v.oePick === actual[1]) oeHit++;
    if (v.bsPick === actual[0]) bsHit++;
  }
  return {
    n: oeN,
    oe: oeN >= TRAIL_MIN ? oeHit / oeN : null,
    bs: bsN >= TRAIL_MIN ? bsHit / bsN : null,
  };
}

/** 近 120 期四象频率（含 +1 先验），只占组合模型 5% */
function recentFreq(ctx, T) {
  const jf = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
  let n = 0;
  for (let q = T; q >= 1 && n < 120; q--) {
    const d = ctx.drawMap.get(String(q));
    if (!d || d.sum == null) continue;
    const c = d.combo || dabai.actualCombo(Number(d.sum));
    if (jf[c] != null) { jf[c]++; n++; }
  }
  const t = 4 + n;
  const out = {};
  for (const k of COMBO_KEYS) out[k] = jf[k] / t;
  return out;
}

function coverOf(cells) {
  if (cells[0][0] === cells[1][0]) return '覆盖「' + cells[0][0] + '」';
  if (cells[0][1] === cells[1][1]) return '覆盖「' + cells[0][1] + '」';
  return '对角两组';
}

function modeOf(cells) {
  if (cells[0][0] === cells[1][0]) return 'bs';
  if (cells[0][1] === cells[1][1]) return 'oe';
  const key = cells.slice().sort().join('');
  return key === '大双小单' ? 'diag' : 'off';
}

const structOf = (cells) => Math.round((COMBO_BASE[cells[0]] + COMBO_BASE[cells[1]]) * 1000) / 10;

// —— 动态双组（跟随最强方向）——
// 比较单双 / 大小方向的共识幅度 |p-0.5|，覆盖更集中一边的两个格；
// 两侧幅度差 ≤1pp 视为打平，沿用四象模型最优（通常是结构对角）。
// 本地 1999 帧 walk-forward：四象 argmax 53.1% → 动态 54.0%；近 800 帧 53.2% → 55.3%，
// McNemar p=0.33，未过 2pp/p<0.1 闸门，属于「更动态、未被证明更强」的口径。
const DYN_TIE = 0.01;
const BS_ROW = { 大: ['大单', '大双'], 小: ['小单', '小双'] };
const OE_COL = { 单: ['大单', '小单'], 双: ['大双', '小双'] };

/** 动态双组选边；打平或方向缺失返回 null（由四象模型决定） */
function dynamicPair(pOe, pBs, oePick, bsPick) {
  if (!BS_ROW[bsPick] || !OE_COL[oePick]) return null;
  const mOe = Math.abs(pOe - 0.5);
  const mBs = Math.abs(pBs - 0.5);
  if (Math.abs(mBs - mOe) <= DYN_TIE) return null;
  if (mBs > mOe) return { cells: BS_ROW[bsPick].slice(), side: 'bs', pick: bsPick, mOe, mBs };
  return { cells: OE_COL[oePick].slice(), side: 'oe', pick: oePick, mOe, mBs };
}

/** 把指定两组提到 pairs 首位（后验 q 不变，只换推荐） */
function preferPair(model, cells) {
  const key = cells.slice().sort().join('+');
  const hit = model.pairs.find((p) => p.cells.slice().sort().join('+') === key);
  if (!hit) return model;
  const pairs = [hit].concat(model.pairs.filter((p) => p !== hit));
  return Object.assign({}, model, {
    pairs,
    best: hit,
    coverage: hit.pct,
    structural: structOf(hit.cells),
    mode: modeOf(hit.cells),
  });
}

/**
 * 四象模型：结构底 × 方向倾斜。
 * pick = { oe, bs, effOe, effBs }，eff 是「该方向猜对」的置信概率，0.5 表示不倾斜。
 */
function comboModel(pick, recent) {
  const odds = (p) => Math.pow(p / (1 - p), ALPHA);
  const ob = pick.effBs > 0.5 ? odds(pick.effBs) : 1;
  const oo = pick.effOe > 0.5 ? odds(pick.effOe) : 1;
  const q = {};
  for (const c of COMBO_KEYS) {
    const tilt = COMBO_BASE[c] *
      (c[0] === pick.bs ? ob : 1) *
      (c[1] === pick.oe ? oo : 1);
    q[c] = 0.95 * tilt + 0.05 * (recent && recent[c] != null ? recent[c] : COMBO_BASE[c]);
  }
  let total = 0;
  for (const c of COMBO_KEYS) total += q[c];
  total = total || 1;
  for (const c of COMBO_KEYS) q[c] /= total;
  return packModel(q);
}

/** 由四象后验 q 生成组合/两组排序（comboModel 与杀组调整共用） */
function packModel(q) {
  const pairs = PAIRS.map((cells) => ({
    pick: cells[0] + '+' + cells[1],
    cells: cells.slice(),
    pct: Math.round((q[cells[0]] + q[cells[1]]) * 1000) / 10,
    cover: coverOf(cells),
  })).sort((a, b) => b.pct - a.pct);
  const best = pairs[0];
  return {
    q,
    combos: COMBO_KEYS.map((c) => ({ key: c, bs: c[0], oe: c[1], pct: Math.round(q[c] * 1000) / 10 })),
    pairs,
    best,
    coverage: best.pct,
    structural: structOf(best.cells),
    mode: modeOf(best.cells),
  };
}

/** 杀组否决：把被杀票最高的四象后验乘 damp 后归一，再重排两组 */
function dampCell(model, cell, damp) {
  const q = Object.assign({}, model.q);
  if (q[cell] == null) return model;
  q[cell] *= damp;
  let total = 0;
  for (const c of COMBO_KEYS) total += q[c];
  total = total || 1;
  for (const c of COMBO_KEYS) q[c] /= total;
  return packModel(q);
}

/** 杀组证据：下期各算法投杀的四象，按近 40 期杀组命中选前 50% 等权汇总 */
function killAt(ctx, T) {
  const rows = [];
  for (const a of ctx.kill || []) {
    const cell = parsePick('kill', a.picks[String(T + 1)]);
    if (!cell) continue;
    const st = countAt(a, T);
    if (!st.n) continue;
    const w = windowAt(a, T, KILL_WIN);
    const acc = (w.hits + KILL_PRIOR * KILL_BASE) / (w.n + KILL_PRIOR);
    rows.push({ id: a.id, cell, n: st.n, n40: w.n, acc });
  }
  if (!rows.length) return null;
  const elig = rows.filter((r) => r.n >= KILL_MIN_N);
  let use = elig.length >= 5 ? elig : rows;
  if (use.length > 6) {
    const keep = Math.max(5, Math.ceil(use.length * KILL_SELECT));
    use = use.slice().sort((a, b) => b.acc - a.acc).slice(0, keep);
  }
  const counts = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  let accSum = 0;
  for (const r of use) { counts[r.cell] += 1; accSum += r.acc; }
  const total = use.length;
  const cells = COMBO_KEYS.map((c) => ({
    cell: c,
    n: counts[c],
    share: Math.round((counts[c] / total) * 1000) / 10,
  })).sort((a, b) => b.n - a.n);
  return {
    pool: total,
    n: rows.length,
    acc: accSum / total,
    cells,
    top: cells[0],
  };
}

/** 组装一次完整分析：方向票 + 滚动准确率 + 翻组条件 + 双组模型 */
function analyze(ctx, T, opts) {
  const dir = directionAt(ctx, T, opts);
  const tr = trailing(ctx, T, opts);
  // 单双：共识幅度 ≥6pp 且近 60 期共识不偏冷，才允许离开结构底（顺向）
  const gateOe = Math.abs(dir.pOe - 0.5) >= OE_MARGIN &&
    (tr.oe == null || tr.oe >= OE_TRAIL_MIN);
  const effOe = gateOe ? dir.pOe : 0.5;
  // 大小：强共识反向覆盖（回摆），用保守置信度避免过度放大
  const revBs = Math.abs(dir.pBs - 0.5) >= BS_REV_MARGIN &&
    (tr.bs == null || tr.bs >= BS_REV_TRAIL_MIN);
  const effBs = revBs ? BS_REV_EFF : 0.5;
  const bsPick = revBs ? (dir.bsPick === '大' ? '小' : '大') : dir.bsPick;
  const recent = recentFreq(ctx, T);
  let model = comboModel({
    oe: dir.oePick, bs: bsPick, effOe, effBs,
  }, recent);
  // 杀组否决：最高票四象占比过闸时下调该格后验（保守，仅临门一脚）
  let kill = null;
  try {
    const kd = killAt(ctx, T);
    if (kd) {
      const applied = kd.pool >= 5 && kd.top.n >= 5 && kd.top.share >= KILL_GATE * 100;
      if (applied) model = dampCell(model, kd.top.cell, KILL_DAMP);
      kill = {
        applied,
        cell: kd.top.cell,
        share: kd.top.share,
        pool: kd.pool,
        n: kd.n,
        acc: Math.round(kd.acc * 1000) / 10,
        cells: kd.cells,
      };
    }
  } catch (e) { /* 杀组缺失不影响主流程 */ }
  // 动态双组：方向共识更集中一边优先（杀组只影响后验与搭档展示，不改变方向边）
  const dyn = dynamicPair(dir.pOe, dir.pBs, dir.oePick, bsPick);
  if (dyn) model = preferPair(model, dyn.cells);
  return Object.assign({}, dir, {
    bsPick,
    bsRawPick: dir.bsPick,
    trail: { n: tr.n, oe: tr.oe, bs: tr.bs },
    gate: { oe: gateOe, bs: revBs },
    eff: { oe: effOe, bs: effBs },
    recent,
    model,
    kill,
    dyn: dyn ? {
      side: dyn.side,
      pick: dyn.pick,
      cells: dyn.cells.slice(),
      mOe: Math.round(dyn.mOe * 1000) / 10,
      mBs: Math.round(dyn.mBs * 1000) / 10,
    } : {
      side: null,
      pick: null,
      cells: null,
      tie: true,
      mOe: Math.round(Math.abs(dir.pOe - 0.5) * 1000) / 10,
      mBs: Math.round(Math.abs(dir.pBs - 0.5) * 1000) / 10,
    },
    edge: model.mode !== 'diag',
  });
}

function prepare(markets, drawMap) {
  return {
    drawMap,
    oe: buildIndex(markets && markets.oe, 'oe', drawMap),
    bs: buildIndex(markets && markets.bs, 'bs', drawMap),
    combo: buildIndex(markets && markets.combo, 'combo', drawMap),
    kill: buildIndex(markets && markets.kill, 'kill', drawMap),
  };
}

module.exports = {
  prepare, analyze, directionAt, comboModel, packModel, dampCell, killAt, coverOf, modeOf,
  // 供离线回测使用
  rowsAt, poolVotes, trailing,
  COMBO_KEYS, COMBO_BASE, DIAG, PAIRS,
  OE_MARGIN, OE_TRAIL_MIN, BS_REV_MARGIN, BS_REV_TRAIL_MIN, BS_REV_EFF,
  ALPHA, TRAIL_WIN, TRAIL_MIN, PERF_WIN, PERF_GAIN, PERF_RANGE,
  KILL_MIN_N, KILL_WIN, KILL_PRIOR, KILL_BASE, KILL_SELECT, KILL_GATE, KILL_DAMP,
};

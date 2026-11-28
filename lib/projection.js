'use strict';
/**
 * 未来 5–10 期推演（只读本地已抓取的上游算法历史，不新增抓取）
 *
 * 数据来源：formulas.json 中 oe / bs / combo 全部算法的逐期预测与命中。
 * 方法（proj-v3，与当期双组共用 lib/dirEdge + lib/patternMatch）：
 *   1. 当期方向票：单双/大小各自市场按「近 60 期表现」实时选前 50% 算法，
 *      再混入组合算法 30% 边际票；
 *   2. 翻组条件与当期一致：单双 ≥6pp 且滚动 ≥50% 顺向；大小 ≥8pp 且滚动 ≥52% 反向回摆；
 *   3. 第 1 期额外混入「历史同型趋势」：近 5/4/3 期大小、单双、四象序列在历史中
 *      找同型后的下一期分布，按 0.5 权重并入四象微调项；第 2 期起同型影响按 0.65 次幂衰减，
 *      方向倾斜同时衰减，倾斜不足时组合模型自然回落到结构对角（大双+小单 53.8%）；
 *   4. 记录每次推演为一条冻结记录，开奖后逐期复核。
 */
const dabai = require('./dabai');
const dirEdge = require('./dirEdge');
const patternMatch = require('./patternMatch');

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const DIAG = ['大双', '小单'];
const ALT = ['大单', '小双'];
const MODEL = 'proj-v3';
const MIN_SAMPLE = 20;
const FADE = 0.65;
const PATTERN_W = 0.5; // 第 1 期同型趋势占四象微调项的比重（之后随 FADE 衰减）
const H_MIN = 5;
const H_MAX = 10;
const H_DEFAULT = 8;

const issueNum = (s) => Number(s) || 0;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 汇总三路上游算法的当前状态。
 * @param {Array} asc 开奖（旧 → 新），元素含 issue / combo
 * @param {Object} markets formulas.json 的 markets（原样传入即可，只读取不修改）
 */
function snapshot(asc, markets) {
  const latest = asc && asc.length ? asc[asc.length - 1] : null;
  const out = {
    model: MODEL,
    baseIssue: latest ? String(latest.issue) : null,
    targetIssue: latest ? String(issueNum(latest.issue) + 1) : null,
    at: Date.now(),
    ready: 0,
    pools: { oe: 0, bs: 0, combo: 0 },
    acc: { oe: 50, bs: 50, combo: 50 },
    lists: { oe: [], bs: [], combo: [] },
    recent: { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 },
  };
  if (!latest) return out;

  const T = issueNum(latest.issue);
  // 近 120 期四象频率（5% 微调项）
  const jf = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
  let jn = 0;
  for (let i = asc.length - 1; i >= 0 && jn < 120; i--) {
    const c = asc[i] && asc[i].combo;
    if (jf[c] != null) { jf[c]++; jn++; }
  }
  const jt = 4 + jn;
  for (const key of COMBO_KEYS) out.recent[key] = jf[key] / jt;

  const accSum = { oe: 0, bs: 0, combo: 0 };
  for (const key of ['oe', 'bs', 'combo']) {
    const state = (markets && markets[key] && markets[key].formulas) || {};
    for (const id of Object.keys(state)) {
      const f = state[id];
      const preds = (f && f.preds) || {};
      const cur = preds[String(T + 1)];
      if (!cur || !cur.p) continue;
      let label = String(cur.p);
      if (key === 'combo') {
        const cp = dabai.parseCombo(label);
        if (!cp) continue;
        label = cp.combo;
      } else if (label !== '单' && label !== '双' && label !== '大' && label !== '小') {
        continue;
      }

      let n = 0, hits = 0, rep = 0, tr = 0, prevIssue = null, prevPred = null;
      let dWin = 0, dTot = 0;
      const settled = [];
      for (const iss of Object.keys(preds)) {
        const p = preds[iss];
        if (!p || !p.p) continue;
        const q = issueNum(iss);
        if (q > T) continue;
        // combo 的站点判定有 partial（两个维度命中其一），按 0.5 计入方向准确率
        let h = null;
        if (p.sv === 'hit') h = 1;
        else if (p.sv === 'partial') h = 0.5;
        else if (p.sv === 'miss') h = 0;
        else if (p.sum != null) {
          const ok = dabai.judge(p.p, Number(p.sum));
          h = ok == null ? null : (ok ? 1 : 0);
        }
        if (h == null) continue;
        settled.push({ q, hit: h });
        n++; hits += h;
        if (prevIssue != null && q - prevIssue === 1) {
          tr++;
          if (String(preds[iss].p) === prevPred) rep++;
        }
        prevIssue = q;
        prevPred = String(p.p);
      }
      if (n < MIN_SAMPLE) continue;
      const acc = hits / n;
      if (acc < 0.45) continue;
      // 近期趋势：最近 60 期指数衰减命中
      const tail = settled.slice(-60);
      for (let i = 0; i < tail.length; i++) {
        const w = Math.pow(0.5, (tail.length - 1 - i) / 20);
        dTot += w;
        dWin += w * tail[i].hit;
      }
      const form = dTot ? dWin / dTot : 0.5;
      // 形态：自身当前连对 / 连错
      let streakDir = null, streakLen = 0;
      if (settled.length) {
        const lastHit = settled[settled.length - 1].hit >= 0.5;
        for (let i = settled.length - 1; i >= 0 && (settled[i].hit >= 0.5) === lastHit; i--) streakLen++;
        streakDir = lastHit ? 'hit' : 'miss';
      }
      const stick = (rep + 4) / (tr + 8); // 票型延续概率（Beta 平滑）
      out.lists[key].push({ label, n, acc, form, stick, streakDir, streakLen });
      accSum[key] += acc;
      out.pools[key]++;
    }
  }
  for (const key of ['oe', 'bs', 'combo']) {
    if (out.pools[key]) {
      out.acc[key] = Math.round((accSum[key] / out.pools[key]) * 1000) / 10;
    }
  }
  out.ready = out.pools.oe + out.pools.bs + out.pools.combo;

  // 与当期双组共用方向边口径
  try {
    const drawMap = new Map();
    asc.forEach((d) => { if (d && d.sum != null) drawMap.set(String(d.issue), d); });
    const ctx = dirEdge.prepare(markets, drawMap);
    out.edge = dirEdge.analyze(ctx, T);
  } catch (e) {
    console.error('[projection] 方向边：' + e.message);
    out.edge = null;
  }

  // 历史同型趋势：近 5/4/3 期序列在完整开奖历史里找同型后的下一期分布
  try {
    out.pattern = patternMatch.predict(asc);
  } catch (e) {
    console.error('[projection] 同型趋势：' + e.message);
    out.pattern = null;
  }
  return out;
}

/** 第 h 期的生效倾斜（h≥2 按 0.65 次幂衰减；倾斜不足时组合模型自动回落对角） */
function leanAt(edge, h) {
  if (!edge) return { oe: '单', bs: '大', effOe: 0.5, effBs: 0.5 };
  const decay = Math.pow(FADE, h - 1);
  return {
    oe: edge.oePick,
    bs: edge.bsPick,
    effOe: 0.5 + (edge.eff.oe - 0.5) * decay,
    effBs: 0.5 + (edge.eff.bs - 0.5) * decay,
  };
}

const levelOf = (pct) => (pct >= 55.2 ? 'high' : pct >= 53.2 ? 'mid' : 'low');

/** 生成一条推演记录（5–10 期）。ready=0 时返回 null */
function buildRun(snap, horizon, source) {
  if (!snap || !snap.baseIssue || !snap.ready) return null;
  const K = clamp(Number(horizon) || H_DEFAULT, H_MIN, H_MAX);
  const base = issueNum(snap.baseIssue);
  const items = [];
  for (let h = 1; h <= K; h++) {
    const v = leanAt(snap.edge, h);
    const decay = Math.pow(FADE, h - 1);
    // 历史同型趋势只并入四象微调项：第 1 期 50%，之后随 0.65 衰减
    let recent = snap.recent;
    if (snap.pattern && snap.pattern.cell) {
      const w = PATTERN_W * decay;
      recent = {};
      for (const k of COMBO_KEYS) {
        recent[k] = (1 - w) * (snap.recent[k] || COMBO_BASE[k]) + w * (snap.pattern.cell[k] || COMBO_BASE[k]);
      }
    }
    let model = dirEdge.comboModel(v, recent);
    // 杀组只覆盖下一期：仅 h=1 应用与当期双组相同的保守否决
    const kill = h === 1 && snap.edge && snap.edge.kill && snap.edge.kill.applied ? snap.edge.kill : null;
    if (kill) model = dirEdge.dampCell(model, kill.cell, dirEdge.KILL_DAMP);
    const best = model.best;
    const altCover = Math.round((model.q[ALT[0]] + model.q[ALT[1]]) * 1000) / 10;
    const oePct = Math.round(Math.max(v.effOe, 1 - v.effOe) * 1000) / 10;
    const bsPct = Math.round(Math.max(v.effBs, 1 - v.effBs) * 1000) / 10;
    const pat = h === 1 && snap.pattern
      ? {
        k: snap.pattern.k,
        matches: snap.pattern.matches,
        low: !!(snap.pattern.low && (snap.pattern.low.bs || snap.pattern.low.oe || snap.pattern.low.combo)),
        pair: snap.pattern.pair,
        coverage: snap.pattern.coverage,
      }
      : null;
    items.push({
      issue: String(base + h),
      h,
      pair: best.pick,
      cells: best.cells.slice(),
      cover: best.cover,
      coverage: model.coverage,
      model: model.mode,
      altPair: ALT[0] + '+' + ALT[1],
      altCoverage: altCover,
      oe: v.oe,
      oePct,
      bs: v.bs,
      bsPct,
      level: levelOf(model.coverage),
      note: h === 1
        ? (model.mode === 'diag' ? '当期维持结构对角' : '当期方向边生效') +
          (kill ? ' · 杀组避开「' + kill.cell + '」' : '') +
          (pat ? ' · 同型参考 ' + pat.pair + ' ' + pat.coverage + '%' : '')
        : '上游未发布该期 · 倾斜与同型影响按 0.65 衰减' + (model.mode === 'diag' ? '（已回落对角）' : ''),
      pattern: pat,
      pools: { oe: snap.pools.oe, bs: snap.pools.bs, combo: snap.pools.combo },
      settled: false,
      actual: null,
      sum: null,
      drawTime: null,
      hit: null,
      oeHit: null,
      bsHit: null,
      settledAt: null,
    });
  }
  const now = Date.now();
  return {
    baseIssue: snap.baseIssue,
    targetIssue: snap.targetIssue,
    horizon: K,
    model: MODEL,
    source: source || 'auto',
    createdAt: now,
    updatedAt: now,
    status: 'pending',
    items,
    settledCount: 0,
    hitPair: 0,
    hitOe: 0,
    hitBs: 0,
  };
}

module.exports = {
  MODEL, H_MIN, H_MAX, H_DEFAULT, COMBO_BASE, DIAG,
  snapshot, buildRun, levelOf,
};

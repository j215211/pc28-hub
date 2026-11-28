'use strict';
/**
 * 未来 5–10 期推演（只读本地已抓取的上游算法历史，不新增抓取）
 *
 * 数据来源：formulas.json 中 oe（单双）/ bs（大小）/ combo（四象）全部算法的逐期预测与命中。
 * 方法：
 *   1. 每个算法取「准确率（样本 n≥20 且 ≥45%）、形态（自身连对/连错）、趋势（近 60 期指数衰减命中）」
 *      作为入选门槛与解释项，票型按等权聚合——历史回测显示按准确率加权反而更差；
 *   2. 组合算法（每个只押一个四象）额外折算成单双/大小边际票，权重 35% 混入方向票；
 *   3. 第 1 期用当前票型；第 2 期起没有上游发布的预测，按「票型延续」假设以 0.65 次幂向 50% 衰减；
 *   4. 双组主推恒为结构对角「大双+小单」（理论覆盖 53.8%），上游倾向只影响单双/大小参考与
 *      覆盖估值，不改变双组——walk-forward 显示让上游翻转双组会损失约 4.5pp。
 * 记录：每次推演作为一条记录写入 predictions.db（projections 表），包含 5–10 期条目，
 *      开奖后逐期复核，记录只增不改（生成后冻结）。
 */
const dabai = require('./dabai');

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const DIAG = ['大双', '小单'];
const ALT = ['大单', '小双'];
const MODEL = 'proj-v1';
const MIN_SAMPLE = 20;
const FADE = 0.65;
const COMBO_W = 0.35;
const H_MIN = 5;
const H_MAX = 10;
const H_DEFAULT = 8;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const issueNum = (s) => Number(s) || 0;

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
  return out;
}

function directionVotes(snap, h) {
  const oe = { 单: 0, 双: 0 };
  const bs = { 大: 0, 小: 0 };
  for (const r of snap.lists.oe) {
    const p = 0.5 + (r.stick - 0.5) * Math.pow(FADE, h - 1);
    if (r.label === '单') { oe.单 += p; oe.双 += 1 - p; } else { oe.双 += p; oe.单 += 1 - p; }
  }
  for (const r of snap.lists.bs) {
    const p = 0.5 + (r.stick - 0.5) * Math.pow(FADE, h - 1);
    if (r.label === '大') { bs.大 += p; bs.小 += 1 - p; } else { bs.小 += p; bs.大 += 1 - p; }
  }
  const oeT = oe.单 + oe.双;
  const bsT = bs.大 + bs.小;
  let shareOe = oeT ? oe.单 / oeT : 0.5;
  let shareBs = bsT ? bs.大 / bsT : 0.5;

  if (snap.lists.combo.length) {
    const co = { 单: 0, 双: 0 }, cb = { 大: 0, 小: 0 };
    for (const r of snap.lists.combo) {
      const p = 0.5 + (r.stick - 0.5) * Math.pow(FADE, h - 1);
      const ol = r.label[1];
      const bl = r.label[0];
      if (ol === '单') { co.单 += p; co.双 += 1 - p; } else { co.双 += p; co.单 += 1 - p; }
      if (bl === '大') { cb.大 += p; cb.小 += 1 - p; } else { cb.小 += p; cb.大 += 1 - p; }
    }
    const coT = co.单 + co.双 || 1;
    const cbT = cb.大 + cb.小 || 1;
    shareOe = (1 - COMBO_W) * shareOe + COMBO_W * (co.单 / coT);
    shareBs = (1 - COMBO_W) * shareBs + COMBO_W * (cb.大 / cbT);
  }

  // 向 50% 收缩并限幅：上游再一致也只做轻微倾斜
  const shrink = (p) => clamp(0.5 + (p - 0.5) * 0.75, 0.35, 0.65);
  const pOe = shrink(shareOe);
  const pBs = shrink(shareBs);
  return {
    pOe,
    pBs,
    oe: pOe >= 0.5 ? '单' : '双',
    bs: pBs >= 0.5 ? '大' : '小',
    oePct: Math.round(Math.max(pOe, 1 - pOe) * 1000) / 10,
    bsPct: Math.round(Math.max(pBs, 1 - pBs) * 1000) / 10,
  };
}

function coverage(snap, h, v) {
  const alpha = 0.25 * Math.pow(FADE, h - 1);
  const oddsOe = Math.pow(v.pOe / (1 - v.pOe), alpha);
  const oddsBs = Math.pow(v.pBs / (1 - v.pBs), alpha);
  const q = {};
  let total = 0;
  for (const c of COMBO_KEYS) {
    const tilt = COMBO_BASE[c] *
      (c[0] === v.bs ? oddsBs : 1) *
      (c[1] === v.oe ? oddsOe : 1);
    q[c] = 0.95 * tilt + 0.05 * snap.recent[c];
    total += q[c];
  }
  total = total || 1;
  return {
    cov: Math.round(((q[DIAG[0]] + q[DIAG[1]]) / total) * 1000) / 10,
    alt: Math.round(((q[ALT[0]] + q[ALT[1]]) / total) * 1000) / 10,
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
    const v = directionVotes(snap, h);
    const c = coverage(snap, h, v);
    items.push({
      issue: String(base + h),
      h,
      pair: DIAG[0] + '+' + DIAG[1],
      cells: DIAG.slice(),
      cover: '结构对角',
      coverage: c.cov,
      altPair: ALT[0] + '+' + ALT[1],
      altCoverage: c.alt,
      oe: v.oe,
      oePct: v.oePct,
      bs: v.bs,
      bsPct: v.bsPct,
      level: levelOf(c.cov),
      note: h === 1 ? '当期上游票型' : '上游未发布该期 · 按票型延续衰减',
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

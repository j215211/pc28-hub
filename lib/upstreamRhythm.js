'use strict';
/**
 * 上游算法「规律分析」：只看本地能复核的历史预测节点，逐算法统计命中节奏，
 * 再按滚动窗口挑出当前最稳定的算法，给出下期方向与双组。
 *
 * 数据源：三条视图统一取上游「组合」算法（四格预测），逐期拆出单双、大小两条
 * 命中序列，不再分别使用上游单双/大小算法列表；双组也由同一组合池融合。
 *
 * 口径（本地约 286 帧 walk-forward，直接跑本文件 backtest 可复算）：
 *   - 单双（组合拆分）：按滚动 60 期命中（Laplace +2 收缩）取前三算法多数票，约 57.0%
 *           （全池多数 53.5%、单算法最佳 55.2%）；
 *   - 大小（组合拆分）：个体优势很薄，用全部已发布算法多数票，约 52.1%（单算法最佳 45.5%）；
 *   - 双组：组合算法按滚动 10 期命中取前 8 名投票，8 票中 ≥5 票同格才离开结构底，
 *           否则保持「大双+小单」；最高票单格仅略高于 25% 基率，波动大。
 *   算法历史来自站点公开测试数据，只做规律描述；推荐另存独立账本 __rhythm，不保证未来收益。
 */
const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const MARKETS = {
  oe: { key: 'oe', label: '单双', picks: ['单', '双'], win: 60, prior: 2, minN: 25 },
  bs: { key: 'bs', label: '大小', picks: ['大', '小'], win: 120, prior: 2, minN: 25 },
  combo: { key: 'combo', label: '组合', picks: COMBO_KEYS, win: 10, prior: 1, minN: 20, topK: 8 },
};

const issueNum = (x) => Number(x) || 0;
const pct1 = (v) => (v == null ? null : Math.round(v * 1000) / 10);

function comboOf(sum) {
  return (sum >= 14 ? '大' : '小') + (sum % 2 ? '单' : '双');
}

function parseCombo(pred) {
  const m = /([大小])([单双])/.exec(pred || '');
  return m ? m[1] + m[2] : null;
}

/** 升序命中序列 + 前缀和，供 O(1) 滚动窗口；derive 决定从组合四格拆出哪一维 */
function buildEvals(formula, drawMap, derive) {
  const preds = formula.preds || {};
  const evals = [];
  const issuePred = new Map();
  for (const issue of Object.keys(preds)) {
    const p = preds[issue];
    if (!p || !p.p) continue;
    const draw = drawMap.get(issue);
    if (!draw) continue;
    const cell = parseCombo(p.p);
    if (!cell) continue;
    let pred;
    let actual;
    if (derive === 'oe' || derive === 'bs') {
      pred = derive === 'oe' ? cell[1] : cell[0];
      actual = derive === 'oe' ? (draw.sum % 2 ? '单' : '双') : (draw.sum >= 14 ? '大' : '小');
    } else {
      pred = cell;
      actual = comboOf(draw.sum);
    }
    evals.push({ n: issueNum(issue), pred, hit: actual === pred, actual });
    issuePred.set(issue, pred);
  }
  evals.sort((a, b) => a.n - b.n);
  const prefix = new Array(evals.length + 1);
  prefix[0] = 0;
  for (let i = 0; i < evals.length; i++) prefix[i + 1] = prefix[i] + (evals[i].hit ? 1 : 0);
  return { evals, prefix, issuePred };
}

/** 首个 n >= t 的下标（即 < t 的节点数） */
function lowerBound(evals, t) {
  let lo = 0, hi = evals.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (evals[mid].n < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 截至下标 k（不含）的最近 w 个节点命中率（Laplace 先验 prior） */
function rateBefore(prefix, k, w, prior) {
  const from = Math.max(0, k - w);
  const len = k - from;
  const hits = prefix[k] - prefix[from];
  return (hits + prior) / (len + 2 * prior);
}

function lastHits(prefix, k, w) {
  const from = Math.max(0, k - w);
  return prefix[k] - prefix[from];
}

function currentStats(evals, prefix) {
  const n = evals.length;
  const hits = (w) => lastHits(prefix, n, w);
  const rate = (w) => (Math.min(w, n) ? hits(w) / Math.min(w, n) : null);

  let streak = { dir: null, len: 0 };
  if (n) {
    const dir = evals[n - 1].hit;
    let len = 0;
    for (let i = n - 1; i >= 0 && evals[i].hit === dir; i--) len++;
    streak = { dir: dir ? 'hit' : 'miss', len };
  }

  // 最近 120 个节点的连中 / 连错结构
  const from = Math.max(0, n - 120);
  let hitRuns = 0, missRuns = 0, hitInRun = 0, missInRun = 0;
  let maxHit = 0, maxMiss = 0, curHit = 0, curMiss = 0;
  for (let i = from; i < n; i++) {
    if (evals[i].hit) {
      if (curMiss) { missRuns++; missInRun += curMiss; curMiss = 0; }
      curHit++;
      maxHit = Math.max(maxHit, curHit);
    } else {
      if (curHit) { hitRuns++; hitInRun += curHit; curHit = 0; }
      curMiss++;
      maxMiss = Math.max(maxMiss, curMiss);
    }
  }
  if (curHit) { hitRuns++; hitInRun += curHit; }
  if (curMiss) { missRuns++; missInRun += curMiss; }

  // 常态：最近 50 个 10 期窗口的平均命中数
  let avg10 = null;
  if (n >= 10) {
    let sum = 0, cnt = 0;
    for (let k = n; k - 10 >= Math.max(0, n - 60); k--) {
      sum += lastHits(prefix, k, 10);
      cnt++;
    }
    avg10 = cnt ? Math.round((sum / cnt) * 10) / 10 : null;
  }
  return {
    n,
    hit10: hits(10), hit20: hits(20), hit30: hits(30), hit60: hits(60), hit120: hits(120),
    rate10: pct1(rate(10)), rate20: pct1(rate(20)), rate30: pct1(rate(30)),
    rate60: pct1(rate(60)), rate120: pct1(rate(120)),
    avg10,
    streak,
    peak: { hit: maxHit, miss: maxMiss },
    avgRun: {
      hit: hitRuns ? Math.round((hitInRun / hitRuns) * 10) / 10 : null,
      miss: missRuns ? Math.round((missInRun / missRuns) * 10) / 10 : null,
    },
  };
}

function rhythmState(st) {
  if (st.n < 10) return '样本少';
  const d = (st.rate10 == null ? 50 : st.rate10) - (st.rate60 == null ? 50 : st.rate60);
  if (d >= 6) return '升温';
  if (d <= -6) return '降温';
  if (st.rate60 != null && st.rate60 < 44) return '偏冷';
  if (st.rate60 != null && st.rate60 > 56) return '偏热';
  return '稳定';
}

function rhythmText(st) {
  const parts = [];
  parts.push('近10中' + st.hit10);
  if (st.n >= 20) parts.push('近20中' + st.hit20);
  if (st.n >= 30) parts.push('近30中' + st.hit30);
  if (st.avg10 != null) parts.push('常态每10期约中' + st.avg10);
  parts.push('连中峰' + st.peak.hit + '/连错峰' + st.peak.miss);
  if (st.streak.dir) parts.push('当前连' + (st.streak.dir === 'hit' ? '中' : '错') + st.streak.len);
  return parts.join(' · ');
}

function analyzeMarket(mk, state, drawMap, targetIssue, derive) {
  const rows = [];
  let total = 0;
  for (const id of Object.keys(state.formulas || {})) {
    total++;
    const f = state.formulas[id];
    const { evals, prefix, issuePred } = buildEvals(f, drawMap, derive);
    if (!evals.length) continue;
    const st = currentStats(evals, prefix);
    const score = rateBefore(prefix, evals.length, mk.win, mk.prior);
    let pred = null;
    if (targetIssue) {
      pred = issuePred.get(targetIssue) || null;
      if (pred == null && f.preds && f.preds[targetIssue] && f.preds[targetIssue].p) {
        const c = parseCombo(f.preds[targetIssue].p);
        pred = derive === 'oe' ? (c && c[1]) || null
          : derive === 'bs' ? (c && c[0]) || null
          : c;
      }
    }
    rows.push({
      id,
      name: f.name || id,
      acc: Number(f.acc) || 0,
      n: st.n,
      hit10: st.hit10, hit20: st.hit20, hit30: st.hit30,
      rate10: st.rate10, rate20: st.rate20, rate30: st.rate30,
      rate60: st.rate60, rate120: st.rate120,
      avg10: st.avg10,
      streak: st.streak,
      peak: st.peak,
      avgRun: st.avgRun,
      state: rhythmState(st),
      rhythm: rhythmText(st),
      score: pct1(score),
      low: st.n < mk.minN,
      pred,
      ready: !!pred,
      _evals: evals,
      _prefix: prefix,
    });
  }
  rows.sort((a, b) => b.score - a.score || b.n - a.n || (a.name < b.name ? -1 : 1));
  return { total, rows };
}

/**
 * 组合票型：前 K 名（滚动 10 期命中）投票。
 * 只有最高票达到 5/8 的强票才离开结构底，否则保持「大双+小单」——
 * 本地 244 帧回测：强票倾斜 + 结构底 55.7%，与恒对角持平，避免弱票噪声。
 */
function comboPair(rows, topK) {
  const pool = rows.filter((r) => r.ready && !r.low).slice(0, topK);
  const votes = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  pool.forEach((r) => { if (votes[r.pred] != null) votes[r.pred]++; });
  const order = COMBO_KEYS.slice().sort((a, b) =>
    (votes[b] - votes[a]) || (COMBO_BASE[b] - COMBO_BASE[a]));
  const gate = Math.ceil((topK || 8) / 2) + 1; // 8 → 5
  const topCell = order[0];
  let cells;
  let mode;
  if (pool.length >= 3 && votes[topCell] >= gate) {
    const partner = COMBO_KEYS.filter((c) => c !== topCell)
      .sort((a, b) => COMBO_BASE[b] - COMBO_BASE[a])[0];
    cells = [topCell, partner];
    mode = 'tilt';
  } else {
    cells = ['大双', '小单'];
    mode = 'base';
  }
  const base = Math.round((COMBO_BASE[cells[0]] + COMBO_BASE[cells[1]]) * 1000) / 10;
  return {
    cells,
    mode,
    gate,
    topCell,
    votes,
    pool: pool.length,
    base,
    top: pool.slice(0, 5).map((r) => ({ name: r.name, pred: r.pred, score: r.score, rhythm: r.rhythm })),
  };
}

/* ---------------- walk-forward 复核 ---------------- */
function actualMapOf(allRows) {
  const m = new Map();
  for (const r of allRows) {
    for (const e of r._evals) if (!m.has(e.n)) m.set(e.n, e.actual);
  }
  return m;
}

function issueSetOf(allRows) {
  const s = new Set();
  allRows.forEach((r) => r._evals.forEach((e) => s.add(e.n)));
  return Array.from(s).sort((a, b) => a - b);
}

function backtestMarket(allRows, mk) {
  const actualOf = actualMapOf(allRows);
  const issues = issueSetOf(allRows);
  let frames = 0, bestHit = 0, top3Hit = 0, wideHit = 0;
  for (const t of issues) {
    const actual = actualOf.get(t);
    if (!actual) continue;
    const cand = [];
    for (const r of allRows) {
      const k = lowerBound(r._evals, t);
      if (k < mk.minN) continue;
      const pred = r._evals[k] && r._evals[k].n === t ? r._evals[k].pred : null;
      if (!pred) continue;
      cand.push({
        pred,
        score: rateBefore(r._prefix, k, mk.win, mk.prior),
        r120: rateBefore(r._prefix, k, 120, 2),
        n: k,
      });
    }
    if (!cand.length) continue;
    cand.sort((a, b) => b.score - a.score || b.r120 - a.r120 || b.n - a.n);
    frames++;
    bestHit += cand[0].pred === actual ? 1 : 0;
    top3Hit += majority(cand.slice(0, 3)) === actual ? 1 : 0;
    wideHit += majority(cand) === actual ? 1 : 0;
  }
  return {
    frames,
    best: frames ? pct1(bestHit / frames) : null,
    top3: frames ? pct1(top3Hit / frames) : null,
    wide: frames ? pct1(wideHit / frames) : null,
  };
}

/** 多数票；票数相同取列表靠前（列表已按评分排序） */
function majority(cand) {
  const votes = new Map();
  let best = null, bestN = -1;
  for (const c of cand) {
    const n = (votes.get(c.pred) || 0) + 1;
    votes.set(c.pred, n);
    if (n > bestN) { bestN = n; best = c.pred; }
  }
  return best;
}

function backtestCombo(allRows, mk) {
  const actualOf = actualMapOf(allRows);
  const issues = issueSetOf(allRows);
  let pairHit = 0, diagHit = 0, cellHit = 0, frames = 0;
  for (const t of issues) {
    const actual = actualOf.get(t);
    if (!actual) continue;
    const cand = [];
    for (const r of allRows) {
      const k = lowerBound(r._evals, t);
      if (k < mk.minN) continue;
      const node = r._evals[k] && r._evals[k].n === t ? r._evals[k] : null;
      if (!node) continue;
      cand.push({
        pred: node.pred,
        score: rateBefore(r._prefix, k, mk.win, mk.prior),
        r120: rateBefore(r._prefix, k, 120, 2),
        n: k,
      });
    }
    if (cand.length < 3) continue;
    cand.sort((a, b) => b.score - a.score || b.r120 - a.r120 || b.n - a.n);
    const votes = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
    cand.slice(0, mk.topK).forEach((x) => votes[x.pred]++);
    const order = COMBO_KEYS.slice().sort((a, b) =>
      (votes[b] - votes[a]) || (COMBO_BASE[b] - COMBO_BASE[a]));
    const gate = Math.ceil(mk.topK / 2) + 1;
    let pair;
    if (votes[order[0]] >= gate) {
      const partner = COMBO_KEYS.filter((c) => c !== order[0])
        .sort((a, b) => COMBO_BASE[b] - COMBO_BASE[a])[0];
      pair = [order[0], partner];
    } else {
      pair = ['大双', '小单'];
    }
    frames++;
    pairHit += pair.includes(actual) ? 1 : 0;
    diagHit += (actual === '大双' || actual === '小单') ? 1 : 0;
    cellHit += order[0] === actual ? 1 : 0;
  }
  return {
    frames,
    pair: frames ? pct1(pairHit / frames) : null,
    diag: frames ? pct1(diagHit / frames) : null,
    cell: frames ? pct1(cellHit / frames) : null,
  };
}

/**
 * 方向推荐：单双用节奏前三多数票（255 帧回测 55.7%，高于宽池 54.5% 与单算法 52.9%）；
 * 大小个体优势很薄，用全部已发布算法多数票（249 帧 52.6%），不以节奏单算法为准。
 */
function recommendDir(mk, ready) {
  if (!ready.length) {
    return { mode: mk.key === 'oe' ? 'top3' : 'wide', pred: null, counts: {}, pool: 0, algorithms: [] };
  }
  const pool = mk.key === 'oe' ? ready.slice(0, 3) : ready;
  const counts = {};
  pool.forEach((r) => { counts[r.pred] = (counts[r.pred] || 0) + 1; });
  const pred = majority(pool.map((r) => ({ pred: r.pred })));
  return {
    mode: mk.key === 'oe' ? 'top3' : 'wide',
    pred,
    counts,
    pool: pool.length,
    algorithms: pool.slice(0, 3).map((r) => ({ name: r.name, pred: r.pred, score: r.score, rhythm: r.rhythm })),
  };
}

/**
 * @param {Object} markets formulaService 的上游数据；规律三条视图统一取 markets.combo.formulas，单双/大小由四格拆分
 * @param {Map} drawMap issue -> draw
 * @param {string} latestIssue 最新已开奖期
 * @param {string} targetIssue 下期期号
 */
function analyze(markets, drawMap, latestIssue, targetIssue) {
  const out = {
    ok: true,
    targetIssue,
    latestIssue,
    markets: {},
    best: { oe: null, bs: null, combo: null },
    recommend: { oe: null, bs: null, dg: null },
    pair: null,
    backtest: {},
    notes: [],
  };

  const raw = {};
  // 三条视图同源：全部取上游「组合」算法的四格预测，单双/大小由四格逐期拆出
  const comboState = (markets && markets.combo) || { formulas: {} };
  for (const key of ['oe', 'bs', 'combo']) {
    const mk = MARKETS[key];
    const derive = key === 'combo' ? 'cell' : key;
    const { total, rows } = analyzeMarket(mk, comboState, drawMap, targetIssue, derive);
    raw[key] = rows;
    const verified = rows.filter((r) => r.n >= mk.minN);
    const ready = rows.filter((r) => r.ready && !r.low);
    const best = verified[0] || null;
    if (key === 'combo') out.pair = comboPair(rows, mk.topK);
    out.markets[key] = {
      key,
      label: mk.label,
      picks: mk.picks,
      win: mk.win,
      minN: mk.minN,
      source: 'combo',
      siteNextIssue: comboState.siteNextIssue || null,
      counts: { total, verified: verified.length, ready: ready.length },
      best: best ? pickRow(best) : null,
      rows: rows.map(pickRow),
    };
    out.best[key] = best ? pickRow(best) : null;
    if (key === 'oe' || key === 'bs') out.recommend[key] = recommendDir(mk, ready);
  }

  if (out.pair) {
    out.recommend.dg = {
      mode: out.pair.mode,
      cells: out.pair.cells,
      base: out.pair.base,
      votes: out.pair.votes,
      pool: out.pair.pool,
      gate: out.pair.gate,
      topCell: out.pair.topCell,
      top: out.pair.top,
      targetIssue,
    };
    const oePick = out.recommend.oe && out.recommend.oe.pred;
    const bsPick = out.recommend.bs && out.recommend.bs.pred;
    if (oePick && bsPick) {
      const dirCell = bsPick + oePick;
      out.pair.dirCell = COMBO_KEYS.includes(dirCell) ? dirCell : null;
      out.pair.aligned = out.pair.dirCell ? out.pair.cells.includes(out.pair.dirCell) : null;
      out.recommend.dg.dirCell = out.pair.dirCell;
      out.recommend.dg.aligned = out.pair.aligned;
    }
  }

  // walk-forward 复核（用带 _evals 的原始行）
  try {
    out.backtest = {
      oe: backtestMarket(raw.oe, MARKETS.oe),
      bs: backtestMarket(raw.bs, MARKETS.bs),
      combo: backtestCombo(raw.combo, MARKETS.combo),
    };
    if (out.recommend.oe && out.backtest.oe) {
      out.recommend.oe.backtest = { frames: out.backtest.oe.frames, rule: out.backtest.oe.top3, base: out.backtest.oe.wide };
    }
    if (out.recommend.bs && out.backtest.bs) {
      out.recommend.bs.backtest = { frames: out.backtest.bs.frames, rule: out.backtest.bs.wide, base: out.backtest.bs.best };
    }
    if (out.recommend.dg && out.backtest.combo) {
      out.recommend.dg.backtest = {
        frames: out.backtest.combo.frames,
        rule: out.backtest.combo.pair,
        base: out.backtest.combo.diag,
        cell: out.backtest.combo.cell,
      };
    }
  } catch (e) {
    out.backtest = { error: e.message };
  }

  out.notes = [
    '数据源：三条视图统一取上游「组合」算法，逐期把四格预测拆成单双/大小两条命中序列；只统计站点预测与本地开奖都能核对的节点。',
    '「常态每10期约中 X」取最近 50 个 10 期窗口的平均命中数，用来回答一般几期中几期。',
    '单双取拆分后节奏前三算法多数票；大小个体差异很薄，用全部已发布算法多数票更稳；双组由同一组合池前 8 名投票，≥5 票同格才离开结构底。',
    '算法为站点公开测试数据；规律只描述历史节奏，不代表未来结果；推荐写入独立账本 __rhythm，与本站共识账本分开复核。',
  ];

  return out;
}

function pickRow(r) {
  return {
    id: r.id,
    name: r.name,
    acc: r.acc,
    n: r.n,
    hit10: r.hit10,
    hit20: r.hit20,
    hit30: r.hit30,
    rate10: r.rate10,
    rate20: r.rate20,
    rate30: r.rate30,
    rate60: r.rate60,
    rate120: r.rate120,
    avg10: r.avg10,
    streak: r.streak,
    peak: r.peak,
    avgRun: r.avgRun,
    state: r.state,
    rhythm: r.rhythm,
    score: r.score,
    low: r.low,
    pred: r.pred,
    ready: r.ready,
  };
}

module.exports = { analyze, MARKETS, COMBO_KEYS, COMBO_BASE };

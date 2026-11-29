'use strict';
/**
 * 上游算法「规律分析」：只看本地能复核的历史预测节点，逐算法统计命中节奏，
 * 再按滚动窗口挑出当前最稳定的算法，给出下期方向与双组。
 *
 * 数据源：三条视图统一取上游「组合」算法（四格预测），逐期拆出单双、大小两条
 * 命中序列，不再分别使用上游单双/大小算法列表；双组也由同一组合池融合。
 *
 * 口径（本地约 383 帧 walk-forward，直接跑本文件 backtest 可复算；数据仍在增长，数值会小幅浮动）：
 *   - 单双（组合拆分）：滚动 60 期命中（Laplace +2 收缩）排序 → 指纹闸门 → 形态簇一票制，
 *           约 56~57%（前三多数 56.1%、全池多数 51.7%、单算法最佳 53.3%）；
 *   - 大小（组合拆分）：同口径指纹闸门 + 形态簇一票制，约 54%（全池多数 51.2%、单算法最佳 43.3%）；
 *   - 双组：组合算法按滚动 10 期命中取前 8 名投票，8 票中 ≥5 票同格才离开结构底，
 *           否则保持「大双+小单」；最高票单格仅略高于 25% 基率，波动大。
 *   - 错律：每行同时给出近 10/20/30 的中/错数、常态每 10 期中/错、最近 120 期平均连错
 *           与「错后回补率」，用于判断错误是零星还是成串。
 *   - 节奏指纹：近 120 节点的 10 期块错数离散度（成串/交替/零星）、当前连错在自身连错
 *           序列中的分位、错后回补相对基线的差；单双/大小推荐先过指纹闸门，再做形态簇投票。
 *   - 形态簇：近 30 个共同预测一致率 ≥90% 的算法并簇、每簇一票，去掉同型算法的重复票；
 *           追「最相似簇」本身无效（抱团共享盲区），一簇一票才有效。组合票型经同口径对照无效，保持原逻辑。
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

  // 最近 120 个节点的连中 / 连错结构（保留长度序列，供指纹分位使用）
  const from = Math.max(0, n - 120);
  const hitLens = [];
  const missLens = [];
  let maxHit = 0, maxMiss = 0, curHit = 0, curMiss = 0;
  for (let i = from; i < n; i++) {
    if (evals[i].hit) {
      if (curMiss) { missLens.push(curMiss); curMiss = 0; }
      curHit++;
      maxHit = Math.max(maxHit, curHit);
    } else {
      if (curHit) { hitLens.push(curHit); curHit = 0; }
      curMiss++;
      maxMiss = Math.max(maxMiss, curMiss);
    }
  }
  if (curHit) hitLens.push(curHit);
  if (curMiss) missLens.push(curMiss);
  const hitRuns = hitLens.length, missRuns = missLens.length;
  const hitInRun = hitLens.reduce((a, b) => a + b, 0);
  const missInRun = missLens.reduce((a, b) => a + b, 0);

  // 错后回补：最近 120 个节点里，发生「错」后下一期回中的比例（样本为错→下一期的次数）
  let recN = 0, recHit = 0;
  for (let i = from; i < n - 1; i++) {
    if (evals[i].hit) continue;
    recN++;
    if (evals[i + 1].hit) recHit++;
  }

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

  // 节奏指纹（近 120 节点）：
  //   - 不重叠 10 期块的错数分布，disp = 实际方差 / 同均值二项方差；
  //     独立随机 ≈1，>1.35 说明错期扎堆（成串），<0.65 说明错得均匀（零星）；
  //   - missPct：当前连错长度在自身连错序列中的分位（目前连中时为 0）；
  //   - recRel：错后回补率 − 近 120 命中率（百分点），衡量「回补是否快于常态」。
  const blocks = [];
  for (let s = from; s + 10 <= n; s += 10) {
    let m = 0;
    for (let i = s; i < s + 10; i++) if (!evals[i].hit) m++;
    blocks.push(m);
  }
  let disp = null;
  if (blocks.length >= 2) {
    const bMean = blocks.reduce((a, b) => a + b, 0) / blocks.length;
    const bVar = blocks.reduce((a, b) => a + (b - bMean) ** 2, 0) / blocks.length;
    const binVar = bMean * (1 - bMean / 10);
    disp = binVar > 0 ? Math.round((bVar / binVar) * 100) / 100 : null;
  }
  const errType = disp == null ? null : disp >= 1.35 ? '成串' : disp <= 0.65 ? '零星' : '交替';
  const curLen = streak.len || 0;
  const missPct = streak.dir === 'miss' && missLens.length
    ? Math.round((missLens.filter((x) => x < curLen).length / missLens.length) * 100)
    : 0;
  const hitRate = rate(120);
  const recRel = recN && hitRate != null ? pct1(recHit / recN - hitRate) : null;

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
    recover: recN ? pct1(recHit / recN) : null,
    recoverN: recN,
    recRel,
    disp,
    errType,
    missPct,
    curMiss: streak.dir === 'miss' ? curLen : 0,
    curHit: streak.dir === 'hit' ? curLen : 0,
    blocks,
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
  const win = (w, hits) => '近' + w + '中' + hits + (st.n >= w ? '错' + (w - hits) : '');
  parts.push(win(10, st.hit10));
  if (st.n >= 20) parts.push(win(20, st.hit20));
  if (st.n >= 30) parts.push(win(30, st.hit30));
  if (st.avg10 != null) {
    parts.push('常态每10期约中' + st.avg10 + '错' + (Math.round((10 - st.avg10) * 10) / 10));
  }
  if (st.avgRun && (st.avgRun.hit != null || st.avgRun.miss != null)) {
    parts.push('均连中' + (st.avgRun.hit == null ? '—' : st.avgRun.hit) +
      '/均连错' + (st.avgRun.miss == null ? '—' : st.avgRun.miss));
  }
  if (st.recover != null) parts.push('错后回补' + st.recover + '%（' + st.recoverN + '次）');
  if (st.errType) {
    parts.push('指纹' + st.errType + '（离散' + st.disp + '）');
    if (st.missPct) parts.push('当前连错超自身' + st.missPct + '%');
  }
  if (st.recRel != null) parts.push('回补差' + (st.recRel > 0 ? '+' : '') + st.recRel + 'pp');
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
    // 上游免费榜每玩法只展示 50 个（按连中排序），掉出榜单的算法详情页也随之停更。
    // 用最近一次成功抓取的 listAt 判断是否仍在榜：不在榜的没有下期预测，标「已掉榜」而不是「待发布」。
    const active = !!state.listAt && Number(f.listAt) === Number(state.listAt);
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
      recover: st.recover,
      recoverN: st.recoverN,
      recRel: st.recRel,
      disp: st.disp,
      errType: st.errType,
      missPct: st.missPct,
      curMiss: st.curMiss,
      curHit: st.curHit,
      blocks: st.blocks,
      state: rhythmState(st),
      rhythm: rhythmText(st),
      score: pct1(score),
      low: st.n < mk.minN,
      pred,
      ready: !!pred,
      active,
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
  let frames = 0, bestHit = 0, top3Hit = 0, wideHit = 0, clusterHit = 0;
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
        r,
        k,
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

    // 与生产 recommendDir 同口径：指纹闸门 → 形态簇一票制，无效时回退原多数票
    const pool = [];
    for (const c of cand) {
      const fg = fingerGateAt(c.r._evals, c.k);
      const drop = mk.key === 'oe'
        ? (fg.curMiss >= 2 && fg.missPct >= 0.5)
        : fg.curMiss >= 2;
      if (drop) continue;
      pool.push({ _evals: c.r._evals, _predMap: predMapOf(c.r), pred: c.pred });
    }
    const gateNeed = mk.key === 'oe' ? 3 : Math.max(5, Math.ceil(cand.length * 0.4));
    const use = pool.length >= gateNeed
      ? pool
      : cand.map((c) => ({ _evals: c.r._evals, _predMap: predMapOf(c.r), pred: c.pred }));
    const cv = shapeClusterVote(use, t);
    const cpred = cv ? cv.pred : (mk.key === 'oe' ? majority(cand.slice(0, 3)) : majority(cand));
    clusterHit += cpred === actual ? 1 : 0;
  }
  return {
    frames,
    best: frames ? pct1(bestHit / frames) : null,
    top3: frames ? pct1(top3Hit / frames) : null,
    wide: frames ? pct1(wideHit / frames) : null,
    cluster: frames ? pct1(clusterHit / frames) : null,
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
 * 节奏指纹闸门：剔除「刚进入连错且自身历史上连错偏长」的算法。
 * 本地 366 帧 walk-forward（tmp 脚本，win 60/120）对照：
 *   - 单双：剔除「连错≥2 且连错分位≥50%」后，前三多数票 53.3% → 54.4%（pBetter 0.77）；
 *   - 大小：剔除「连错≥2」后，全池多数票 50.0% → 53.0%（pBetter 0.91）；
 *   - 组合：同口径过滤反而降到 54.7%~56.1%（基准 56.6%），所以组合票型不过滤。
 * 方向性证据，未达统计显著；保留回退：可用池过小时退回全量，避免被几条连错抽空。
 */
const FINGER_GATE = {
  oe: { rule: '剔除「连错≥2 且连错分位≥50%」', minShare: 0, minAbs: 3, missPct: true },
  bs: { rule: '剔除「连错≥2」', minShare: 0.4, minAbs: 5, missPct: false },
};

function fingerFilter(mk, ready) {
  const g = FINGER_GATE[mk.key];
  if (!g) return { rows: ready, excluded: 0, fallback: false, rule: null };
  const filtered = ready.filter((r) =>
    g.missPct ? !(r.curMiss >= 2 && r.missPct >= 50) : !(r.curMiss >= 2));
  const minKeep = Math.max(g.minAbs, Math.ceil(ready.length * g.minShare));
  const fallback = filtered.length < minKeep;
  return { rows: fallback ? ready : filtered, excluded: ready.length - filtered.length, fallback, rule: g.rule };
}

/** 回测用：截至下标 k（不含）的连错长度与连错分位，口径与 currentStats 末尾一致 */
function fingerGateAt(evals, k) {
  if (k <= 0) return { curMiss: 0, missPct: 0 };
  const dir = evals[k - 1].hit;
  let cur = 0;
  for (let i = k - 1; i >= 0 && evals[i].hit === dir; i--) cur++;
  if (dir) return { curMiss: 0, missPct: 0 };
  const from = Math.max(0, k - 120);
  const lens = [];
  let run = 0;
  for (let i = from; i < k; i++) {
    if (!evals[i].hit) run++;
    else if (run) { lens.push(run); run = 0; }
  }
  if (run) lens.push(run);
  return { curMiss: cur, missPct: lens.length ? lens.filter((x) => x < cur).length / lens.length : 0 };
}

const predMapOf = (r) => r._predMap || (r._predMap = new Map(r._evals.map((e) => [e.n, e.pred])));

/**
 * 形态簇去重投票：近 30 个共同节点预测一致率 ≥0.9 的算法并成一簇，每簇只投一票。
 * 为什么不是「找最像的簇」：本地 383 帧 walk-forward，追同簇（twins5/8、cluster0.7）
 * 反而掉 3~6pp——算法高度同质，抱团只是共享盲区；最大簇命中率仅约 50%。
 * 一簇一票（叠加指纹闸门，0.9/30）：单双 55.4→57.4%（pBetter 0.82），
 * 大小 53.3→54.6%（pBetter 0.89）；方向性证据。簇数少于 3 或没有任何合并时回退原多数票。
 */
const SHAPE_W = 30;
const SHAPE_TH = 0.9;
const SHAPE_MIN_COMMON = 15;

function shapeClusterVote(pool, targetIssue) {
  if (pool.length < 5) return null;
  const t = Number(targetIssue) || 0;
  const predMaps = new Map();
  for (const r of pool) predMaps.set(r, predMapOf(r));
  const agree = (a, b) => {
    const bm = predMaps.get(b);
    const an = a._evals;
    let i = lowerBound(an, t) - 1;
    let n = 0, mism = 0;
    const maxMism = Math.floor(SHAPE_W * (1 - SHAPE_TH));
    for (; i >= 0 && n < SHAPE_W; i--) {
      const e = an[i];
      const bp = bm.get(e.n);
      if (bp == null) continue;
      n++;
      if (bp !== e.pred && ++mism > maxMism) return null;
    }
    return n >= SHAPE_MIN_COMMON ? (n - mism) / n : null;
  };
  const parent = pool.map((_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  for (let i = 0; i < pool.length; i++) {
    for (let j = 0; j < i; j++) {
      const v = agree(pool[i], pool[j]);
      if (v == null || v < SHAPE_TH) continue;
      const ra = find(i), rb = find(j);
      if (ra !== rb) parent[ra] = rb;
    }
  }
  const groups = new Map();
  pool.forEach((r, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  });
  // 没有任何合并时等价于宽池多数票，对单双不如前三多数票，直接回退
  if (groups.size < 3 || groups.size === pool.length) return null;
  const votes = {};
  let largest = 0;
  groups.forEach((g) => {
    const pick = majority(g.map((r) => ({ pred: r.pred })));
    votes[pick] = (votes[pick] || 0) + 1;
    if (g.length > largest) largest = g.length;
  });
  const order = Object.keys(votes).sort((a, b) => votes[b] - votes[a]);
  return { pred: order[0], votes, n: groups.size, merged: pool.length - groups.size, largest };
}

/**
 * 方向推荐：先过节奏指纹闸门，再做形态簇去重投票；无有效簇时回退
 * 单双前三多数票 / 大小全池多数票。池子不足时指纹闸门本身也会回退全量。
 */
function recommendDir(mk, ready, targetIssue) {
  if (!ready.length) {
    return { mode: mk.key === 'oe' ? 'top3' : 'wide', pred: null, counts: {}, pool: 0, algorithms: [], gate: null, cluster: null };
  }
  const g = fingerFilter(mk, ready);
  const algoPool = mk.key === 'oe' ? g.rows.slice(0, 3) : g.rows;
  const baseCounts = {};
  algoPool.forEach((r) => { baseCounts[r.pred] = (baseCounts[r.pred] || 0) + 1; });
  const basePred = majority(algoPool.map((r) => ({ pred: r.pred })));
  const cv = shapeClusterVote(g.rows, targetIssue);
  return {
    mode: cv ? 'cluster' : mk.key === 'oe' ? 'top3' : 'wide',
    pred: cv ? cv.pred : basePred,
    counts: cv ? cv.votes : baseCounts,
    pool: g.rows.length,
    algorithms: algoPool.slice(0, 3).map((r) => ({ name: r.name, pred: r.pred, score: r.score, rhythm: r.rhythm })),
    gate: { rule: g.rule, excluded: g.excluded, fallback: g.fallback, kept: g.rows.length, total: ready.length },
    cluster: cv ? { n: cv.n, merged: cv.merged, largest: cv.largest, base: basePred, changed: cv.pred !== basePred } : null,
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
      counts: {
        total,
        verified: verified.length,
        ready: ready.length,
        active: rows.filter((r) => r.active).length,
        dropped: rows.filter((r) => !r.active).length,
      },
      best: best ? pickRow(best) : null,
      rows: rows.map(pickRow),
    };
    out.best[key] = best ? pickRow(best) : null;
    if (key === 'oe' || key === 'bs') out.recommend[key] = recommendDir(mk, ready, targetIssue);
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
      const bt = out.backtest.oe;
      out.recommend.oe.backtest = {
        frames: bt.frames,
        rule: out.recommend.oe.mode === 'cluster' ? bt.cluster : bt.top3,
        base: bt.wide,
        top3: bt.top3,
        cluster: bt.cluster,
      };
    }
    if (out.recommend.bs && out.backtest.bs) {
      const bt = out.backtest.bs;
      out.recommend.bs.backtest = {
        frames: bt.frames,
        rule: out.recommend.bs.mode === 'cluster' ? bt.cluster : bt.wide,
        base: bt.best,
        wide: bt.wide,
        cluster: bt.cluster,
      };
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
    '近10/20/30 同时给出「中/错」；「错律」= 最近 120 个节点平均连错长度 + 错后下一期回中的比例：回补高说明错得零散、恢复快，回补低说明容易成串连错。',
    '「节奏指纹」取最近 120 节点的 10 期块错数：离散度≈1 为随机，>1.35 说明错误扎堆（成串），<0.65 说明错得均匀（零星）；另给出当前连错在自身连错中的分位与「回补差」= 错后回补率 − 近 120 命中率（正值=回补快于常态）。',
    '指纹参与推荐：单双剔除「连错≥2 且连错分位≥50%」、大小剔除「连错≥2」，再按形态簇去重投票——近 30 个共同预测一致率 ≥90% 的算法并成一簇、每簇只投一票，避免同型算法重复计票；剔除/并簇后池子过小会自动回退全量或原多数票，卡片上标注剔除数与合并数。组合票型同口径对照无效，保持原逻辑。',
    '上游免费榜每个玩法只展示 50 个算法（按连中排序），掉出榜单的算法详情页同步停更；这些算法保留历史样本，但下期列显示「已掉榜」，不参与推荐与多数票。',
    '单双/大小方向推荐 = 指纹闸门 + 形态簇一票制；双组由同一组合池前 8 名投票，≥5 票同格才离开结构底。',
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
    active: r.active,
    recover: r.recover,
    recoverN: r.recoverN,
    recRel: r.recRel,
    disp: r.disp,
    errType: r.errType,
    missPct: r.missPct,
    curMiss: r.curMiss,
    curHit: r.curHit,
    blocks: r.blocks,
  };
}

module.exports = { analyze, MARKETS, COMBO_KEYS, COMBO_BASE };

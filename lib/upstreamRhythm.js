'use strict';
/**
 * 上游算法「规律分析」：只看本地能复核的历史预测节点，逐算法统计命中节奏，
 * 再汇总全池下期预测，给出方向与双组。方向不按算法自身命中率 / 连错筛选。
 *
 * 数据源与三轨融合：
 *   - 组合赛道（markets.combo，主口径）：四格预测逐期拆出单双、大小两条命中序列，双组由同一池投票；
 *   - 上游原生单双（markets.oe）：只在「形态簇票差≤1」的模糊帧，用其全池多数票改判单双；
 *   - 杀组（markets.kill）：命中=被杀四格未出现（本地原始 74.9%），但反向推单双/大小仅 49~50%，
 *     没有方向价值；只用于双组搭档的「少杀」选择，以及方向格不在组合 pair 内时覆盖方向格。
 *     另有 0 权重影子口径「排除双组」：按全算法连中/连错状态标定杀中率做四格后验，只记录复核。
 *
 * 口径（本地约 727 帧 walk-forward，直接跑本文件 backtest 可复算；数据仍在增长，数值会小幅浮动）：
 *   - 为什么不按命中率挑算法（2026-12-01 复测，725 帧、185 个组合算法）：
 *       * 滚动 60 期命中率分桶 → 下期命中基本持平：42–62% 分桶 49–52%，66–70% 仅 49%；
 *         率排序前三算法下期 50.2%，反而低于后三的 51.4%——过去准 ≠ 下期准；
 *       * 连错深度 → 下期命中同样持平（连错 0~5+ 均在 49–52%），乱错很多期的算法照常保留；
 *       * 旧「指纹闸门」剔除组下期 50.7%、保留组 50.4%，无可复核增量，已移除。
 *   - 单双/大小方向：全池形态簇一票制（近 30 个共同预测一致率 ≥90% 并簇，每簇一票）。
 *           本地全池口径单双约 55.6%、大小约 51.4%（直接多数票仅 53.2% / 52.0%）；
 *           与旧「率排序 + 指纹闸门」口径（约 56.7% / 53.6%）的差异在 ±2pp 抽样区间内。
 *   - 单双改判：簇票差≤1 时由上游原生单双全池多数票改判，本地约 56.1% → 56.5%。
 *           2026-12-02 回滚：样本增至 770 帧后该改判净负（fuse 52.47% < cluster 53.38% < wide 53.77%，
 *           改判帧 +16/-9），早期优势消失；原生单双票降为 0 权重参考，不再改判。
 *   - 单双筛选候选复测（2026-12-02，770 帧，9 个预登记机制候选）：簇大小加权 / 簇热度加权 /
 *           原生簇改判 / 打平区放宽 / 共享盲区剔除 / 内置票破平 / 簇内一致度加权 等，
 *           最好 +1.17pp（p≈0.30），全部未过 ≥2pp 且 p<0.1 闸门；个体连中/连错/近10热度分桶
 *           下期命中均 50–52%，无个体筛选依据。故池仍为全池形态簇一票制，不做命中率/连错剔除。
 *   - 大小观望：簇票差≤1 的帧方向模糊（约 26/430 帧、命中三到四成），标记观望、不入账、不落模拟注。
 *   - 双组：组合前 8 名投票、≥5 票同格才离开结构底；融合把「大小×单双」方向格纳入覆盖，
 *           并用杀组票数挑搭档（被杀更少的格优先）：约 56.0% → 56.7%，方向性但不显著；
 *   - 错律：每行同时给出近 10/20/30 的中/错数、常态每 10 期中/错、最近 120 期平均连错
 *           与「错后回补率」，用于判断错误是零星还是成串（仅作描述，不参与方向筛选）。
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

/**
 * 升序命中序列 + 前缀和，供 O(1) 滚动窗口。
 * derive：
 *   - 'oe' / 'bs'：组合四格拆边（本站主口径）
 *   - 'cell'：组合四格原样
 *   - 'oe-native' / 'bs-native'：上游原生单双/大小算法（p 直接是单双或大小）
 *   - 'kill'：上游杀组算法，p 是「杀某四格」，命中 = 该四格未出现
 */
function buildEvals(formula, drawMap, derive) {
  const preds = formula.preds || {};
  const evals = [];
  const issuePred = new Map();
  for (const issue of Object.keys(preds)) {
    const p = preds[issue];
    if (!p || !p.p) continue;
    let pred = null;
    if (derive === 'oe-native' || derive === 'bs-native') {
      const v = String(p.p);
      if (derive === 'oe-native' && (v === '单' || v === '双')) pred = v;
      else if (derive === 'bs-native' && (v === '大' || v === '小')) pred = v;
    } else {
      const cell = parseCombo(p.p);
      if (!cell) continue;
      pred = derive === 'kill' ? cell
        : derive === 'oe' ? cell[1]
          : derive === 'bs' ? cell[0]
            : cell;
    }
    if (pred == null) continue;
    // 下期预测（尚未开奖）也要保留，供 targetIssue 直接读取
    issuePred.set(issue, pred);
    const draw = drawMap.get(issue);
    if (!draw) continue;
    let actual;
    if (derive === 'oe-native' || derive === 'oe') actual = draw.sum % 2 ? '单' : '双';
    else if (derive === 'bs-native' || derive === 'bs') actual = draw.sum >= 14 ? '大' : '小';
    else actual = comboOf(draw.sum);
    const hit = derive === 'kill' ? actual !== pred : actual === pred;
    evals.push({ n: issueNum(issue), pred, hit, actual });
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

/**
 * 方向票份额：簇内第一名票数 /（第一 + 第二）。观望、未发布、只有一票型都按对半处理。
 * 只用于「哪边方向更集中」的比较，不作为下注概率。
 */
function dirShare(d) {
  if (!d || !d.pred || d.watch) return null;
  const c = d.counts || {};
  const ks = Object.keys(c).sort((a, b) => c[b] - c[a]);
  if (ks.length < 2) return 0.5;
  const t = c[ks[0]] || 0;
  const s = c[ks[1]] || 0;
  if (!t && !s) return 0.5;
  return t / (t + s);
}

/**
 * 动态双组：比较单双 / 大小方向的簇票集中度，覆盖更集中一边的两个格。
 * 例：大小方向「大」占优 → 大单 + 大双；单双方向「单」占优 → 大单 + 小单。
 * 大小观望或方向未发布的一边不参与，两边都不可用回退结构对角。
 * 本地 781 帧 walk-forward：动态 pair 52.9%（组合票 pair 53.1%），
 * 融合 52.9% → 55.7%（McNemar p≈0.16）；属于「更动态、未过 2pp/p<0.1 闸门」的口径。
 */
function dirPair(dOe, dBs) {
  const sOe = dirShare(dOe);
  const sBs = dirShare(dBs);
  const vo = sOe == null ? -1 : sOe;
  const vb = sBs == null ? -1 : sBs;
  if (vb >= vo && vb > 0) {
    return { cells: [dBs.pred + '单', dBs.pred + '双'], side: 'bs', pick: dBs.pred, share: vb, sOe, sBs };
  }
  if (vo > 0) {
    return { cells: ['大' + dOe.pred, '小' + dOe.pred], side: 'oe', pick: dOe.pred, share: vo, sOe, sBs };
  }
  return null;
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

/**
 * 单次 walk-forward 复核：同一帧内复用方向决策，避免重复算形态簇。
 * 返回单双/大小/双组三套口径（含融合后），与生产 recommendDir / fusePair 同口径。
 */
/**
 * walk-forward 复核（分片后台计算 + 帧级增量）：
 * 全量 700+ 帧 × 185 算法 × 形态簇两两比对，同步算一次约 9 秒，会把 Node 单线程卡死，
 * 期间卡片记录等轻量接口全部排队。这里改为：
 *   1) 请求链路只读结果，未算完返回 null（前端缺回测行，不影响方向/入账）；
 *   2) 未算的帧用 setImmediate 分片（每片约 14ms）在后台补齐，不阻塞接口；
 *   3) 帧结果按开奖期缓存：新开奖只补 1~2 帧，算法集合变化或节点减少才整体失效。
 * 帧内决策与 backtestAll 完全同口径，聚合口径也一致（下方 RHYTHM_BT_VERIFY 可复算比对）。
 */
const BT_SLICE_MS = 14;
let btCache = { key: '', val: null };
let btFrames = new Map(); // issue -> 单帧计数增量
let btBase = null;        // { ids, totals }：帧缓存的有效性基线
let btJob = null;
let btGen = 0;
let btHook = null;

/** 回测完成回调（formulaService 用它清节奏缓存，让下一次轮询带上回测行） */
function setBacktestReadyHook(fn) { btHook = fn || null; }

const nodesOf = (rows) => (rows || []).reduce((a, r) => a + (r._evals || r.evals || []).length, 0);
const idsOf = (rows) => (rows || []).map((r) => String(r.id == null ? r.name : r.id)).sort().join(',');

function btKey(raw, nativeOeRows, killRows, latestIssue) {
  return [latestIssue, nodesOf(raw.oe), nodesOf(raw.bs), nodesOf(raw.combo),
    nodesOf(nativeOeRows), nodesOf(killRows)].join('|');
}

/** 帧缓存有效性：算法集合变化或节点减少 → 丢弃；只是追加新期 → 复用历史帧 */
function ensureBtBase(raw, nativeOeRows, killRows) {
  const ids = [idsOf(raw.oe), idsOf(raw.bs), idsOf(raw.combo), idsOf(nativeOeRows), idsOf(killRows)].join('§');
  const totals = [nodesOf(raw.oe), nodesOf(raw.bs), nodesOf(raw.combo), nodesOf(nativeOeRows), nodesOf(killRows)];
  if (!btBase || btBase.ids !== ids || totals.some((n, i) => n < btBase.totals[i])) {
    btFrames = new Map();
    btCache = { key: '', val: null };
    btBase = { ids, totals };
  } else if (totals.some((n, i) => n > btBase.totals[i])) {
    btBase.totals = totals;
  }
}

function startBacktestJob(raw, nativeOeRows, killRows, latestIssue) {
  ensureBtBase(raw, nativeOeRows, killRows);
  const key = btKey(raw, nativeOeRows, killRows, latestIssue);
  btJob = {
    key, gen: ++btGen,
    raw, nativeOeRows, killRows,
    issues: issueSetOf(raw.combo),
    actuals: { combo: actualMapOf(raw.combo), oe: actualMapOf(raw.oe), bs: actualMapOf(raw.bs) },
    idx: 0, scheduled: false,
  };
  scheduleBtSlice(btJob);
}

function scheduleBtSlice(job) {
  if (job.scheduled) return;
  job.scheduled = true;
  setImmediate(() => {
    job.scheduled = false;
    if (btJob !== job) return;
    const t0 = process.hrtime.bigint();
    while (job.idx < job.issues.length) {
      const t = job.issues[job.idx++];
      if (!btFrames.has(t)) {
        btFrames.set(t, frameDeltaOf(t, job.raw, job.nativeOeRows, job.killRows, job.actuals));
      }
      if (Number(process.hrtime.bigint() - t0) / 1e6 >= BT_SLICE_MS) break;
    }
    if (job.idx >= job.issues.length) {
      const val = aggregateBacktest(job.issues);
      btCache = { key: job.key, val };
      btJob = null;
      if (process.env.RHYTHM_BT_VERIFY) {
        try {
          const old = backtestAll(job.raw, job.nativeOeRows, job.killRows);
          const same = JSON.stringify(old) === JSON.stringify(val);
          console.log('[rhythm-bt-verify] ' + (same ? '一致' : '不一致') + (same ? '' : '\nold=' + JSON.stringify(old) + '\nnew=' + JSON.stringify(val)));
        } catch (e) { console.error('[rhythm-bt-verify] ' + e.message); }
      }
      if (btHook) { try { btHook(val); } catch (e) { /* 回调失败不影响计算 */ } }
    } else {
      scheduleBtSlice(job);
    }
  });
}

/** 只读缓存：面板主链路不承担回测成本，规律分析跑过之后顺带复用 */
function backtestIfCached(raw, nativeOeRows, killRows, latestIssue) {
  const key = btKey(raw, nativeOeRows, killRows, latestIssue);
  return btCache.key === key ? btCache.val : null;
}

/** 请求链路：缓存命中直接返回，否则启动后台分片并返回 null */
function backtestRequest(raw, nativeOeRows, killRows, latestIssue) {
  const hit = backtestIfCached(raw, nativeOeRows, killRows, latestIssue);
  if (hit) return hit;
  if (!btJob) startBacktestJob(raw, nativeOeRows, killRows, latestIssue);
  return null;
}

function backtestAll(raw, nativeOeRows, killRows) {
  const issues = issueSetOf(raw.combo);
  const actualCombo = actualMapOf(raw.combo);
  const actualOe = actualMapOf(raw.oe);
  const actualBs = actualMapOf(raw.bs);
  const oe = { frames: 0, best: 0, top3: 0, wide: 0, cluster: 0, fuse: 0 };
  const bs = { frames: 0, best: 0, top3: 0, wide: 0, cluster: 0, fuse: 0, watch: 0, watchHit: 0 };
  const dg = { frames: 0, pair: 0, fuse: 0, diag: 0, cell: 0 };
  // 杀组排除双组（0 权重参考）：排除/补集命中、排除对的结构基率、参考方向命中
  const kx = { frames: 0, exHit: 0, compHit: 0, base: 0, oe: 0, oeN: 0, bs: 0, bsN: 0 };
  for (const t of issues) {
    const aCell = actualCombo.get(t);
    const aOe = actualOe.get(t);
    const aBs = actualBs.get(t);
    const candOe = candAt(raw.oe, t, MARKETS.oe);
    const candBs = candAt(raw.bs, t, MARKETS.bs);
    let dOe = null;
    let dBs = null;
    if (candOe.length) {
      const natCand = nativeOeRows
        ? candAt(nativeOeRows, t, MARKETS.oe).map((c) => ({ pred: c.pred }))
        : null;
      dOe = decideDir(MARKETS.oe, candOe, t, natCand);
      if (aOe) {
        oe.frames++;
        oe.best += candOe[0].pred === aOe ? 1 : 0;
        oe.top3 += majority(candOe.slice(0, 3)) === aOe ? 1 : 0;
        oe.wide += majority(candOe) === aOe ? 1 : 0;
        oe.cluster += dOe.clusterPred === aOe ? 1 : 0;
        oe.fuse += dOe.pred === aOe ? 1 : 0;
      }
    }
    if (candBs.length) {
      dBs = decideDir(MARKETS.bs, candBs, t, null);
      if (aBs) {
        // 观望帧不当作下注：单独统计命中，其余指标只算实际下注帧
        if (dBs.watch) {
          bs.watch++;
          bs.watchHit += dBs.clusterPred === aBs ? 1 : 0;
        } else {
          bs.frames++;
          bs.best += candBs[0].pred === aBs ? 1 : 0;
          bs.top3 += majority(candBs.slice(0, 3)) === aBs ? 1 : 0;
          bs.wide += majority(candBs) === aBs ? 1 : 0;
          bs.cluster += dBs.clusterPred === aBs ? 1 : 0;
          bs.fuse += dBs.pred === aBs ? 1 : 0;
        }
      }
    }
    const candC = candAt(raw.combo, t, MARKETS.combo);
    if (!aCell || candC.length < 3) continue;
    const votes = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
    candC.slice(0, MARKETS.combo.topK).forEach((x) => votes[x.pred]++);
    const order = COMBO_KEYS.slice().sort((a, b) =>
      (votes[b] - votes[a]) || (COMBO_BASE[b] - COMBO_BASE[a]));
    const gate = Math.ceil(MARKETS.combo.topK / 2) + 1;
    // 双组 base pair：跟随方向簇票更集中一边（与生产 analyze 同口径）；
    // 两边方向都不可用（早帧 / 未发布）才回退组合票闸门。
    const dyn = dirPair(dOe, dBs);
    let pair;
    if (dyn) {
      pair = dyn.cells;
    } else if (votes[order[0]] >= gate) {
      const partner = COMBO_KEYS.filter((c) => c !== order[0])
        .sort((a, b) => COMBO_BASE[b] - COMBO_BASE[a])[0];
      pair = [order[0], partner];
    } else {
      pair = ['大双', '小单'];
    }
    const dirCell = dOe && dBs && dOe.pred && dBs.pred ? dBs.pred + dOe.pred : null;
    const kill = killRows ? killSummary(killRows, t) : null;
    const fused = fusePair({ cells: pair }, dirCell, kill).cells;
    dg.frames++;
    dg.pair += pair.includes(aCell) ? 1 : 0;
    dg.fuse += fused.includes(aCell) ? 1 : 0;
    dg.diag += (aCell === '大双' || aCell === '小单') ? 1 : 0;
    dg.cell += order[0] === aCell ? 1 : 0;

    const kxi = killRows ? killExclusionOf(killRows, t) : null;
    if (kxi) {
      kx.frames++;
      kx.exHit += kxi.excluded.includes(aCell) ? 1 : 0;
      kx.compHit += kxi.complement.includes(aCell) ? 1 : 0;
      kx.base += COMBO_BASE[kxi.excluded[0]] + COMBO_BASE[kxi.excluded[1]];
      if (aOe && kxi.refOe.pick) { kx.oeN++; kx.oe += kxi.refOe.pick === aOe ? 1 : 0; }
      if (aBs && kxi.refBs.pick) { kx.bsN++; kx.bs += kxi.refBs.pick === aBs ? 1 : 0; }
    }
  }
  const pct = (h, n) => (n ? pct1(h / n) : null);
  return {
    oe: {
      frames: oe.frames,
      best: pct(oe.best, oe.frames), top3: pct(oe.top3, oe.frames),
      wide: pct(oe.wide, oe.frames), cluster: pct(oe.cluster, oe.frames),
      fuse: pct(oe.fuse, oe.frames),
    },
    bs: {
      frames: bs.frames,
      best: pct(bs.best, bs.frames), top3: pct(bs.top3, bs.frames),
      wide: pct(bs.wide, bs.frames), cluster: pct(bs.cluster, bs.frames),
      fuse: pct(bs.fuse, bs.frames),
      watch: bs.watch, watchRate: pct(bs.watchHit, bs.watch),
    },
    combo: {
      frames: dg.frames,
      pair: pct(dg.pair, dg.frames), fuse: pct(dg.fuse, dg.frames),
      diag: pct(dg.diag, dg.frames), cell: pct(dg.cell, dg.frames),
    },
    killEx: {
      frames: kx.frames,
      excluded: pct(kx.exHit, kx.frames),
      complement: pct(kx.compHit, kx.frames),
      base: pct(kx.base, kx.frames),
      oe: pct(kx.oe, kx.oeN), oeFrames: kx.oeN,
      bs: pct(kx.bs, kx.bsN), bsFrames: kx.bsN,
    },
  };
}

/** 单帧 walk-forward 增量：与 backtestAll 循环体同口径，只是把计数拆出来缓存 */
function frameDeltaOf(t, raw, nativeOeRows, killRows, actuals) {
  const d = {
    oeF: 0, oeBest: 0, oeTop3: 0, oeWide: 0, oeCluster: 0, oeFuse: 0,
    bsF: 0, bsBest: 0, bsTop3: 0, bsWide: 0, bsCluster: 0, bsFuse: 0, bsWatch: 0, bsWatchHit: 0,
    dgF: 0, dgPair: 0, dgFuse: 0, dgDiag: 0, dgCell: 0,
    kxF: 0, kxEx: 0, kxComp: 0, kxBase: 0, kxOe: 0, kxOeN: 0, kxBs: 0, kxBsN: 0,
  };
  const aCell = actuals.combo.get(t);
  const aOe = actuals.oe.get(t);
  const aBs = actuals.bs.get(t);
  const candOe = candAt(raw.oe, t, MARKETS.oe);
  const candBs = candAt(raw.bs, t, MARKETS.bs);
  let dOe = null;
  let dBs = null;
  if (candOe.length) {
    const natCand = nativeOeRows
      ? candAt(nativeOeRows, t, MARKETS.oe).map((c) => ({ pred: c.pred }))
      : null;
    dOe = decideDir(MARKETS.oe, candOe, t, natCand);
    if (aOe) {
      d.oeF++;
      if (candOe[0].pred === aOe) d.oeBest++;
      if (majority(candOe.slice(0, 3)) === aOe) d.oeTop3++;
      if (majority(candOe) === aOe) d.oeWide++;
      if (dOe.clusterPred === aOe) d.oeCluster++;
      if (dOe.pred === aOe) d.oeFuse++;
    }
  }
  if (candBs.length) {
    dBs = decideDir(MARKETS.bs, candBs, t, null);
    if (aBs) {
      if (dBs.watch) {
        d.bsWatch++;
        if (dBs.clusterPred === aBs) d.bsWatchHit++;
      } else {
        d.bsF++;
        if (candBs[0].pred === aBs) d.bsBest++;
        if (majority(candBs.slice(0, 3)) === aBs) d.bsTop3++;
        if (majority(candBs) === aBs) d.bsWide++;
        if (dBs.clusterPred === aBs) d.bsCluster++;
        if (dBs.pred === aBs) d.bsFuse++;
      }
    }
  }
  const candC = candAt(raw.combo, t, MARKETS.combo);
  if (!aCell || candC.length < 3) return d;
  const votes = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  candC.slice(0, MARKETS.combo.topK).forEach((x) => votes[x.pred]++);
  const order = COMBO_KEYS.slice().sort((a, b) =>
    (votes[b] - votes[a]) || (COMBO_BASE[b] - COMBO_BASE[a]));
  const gate = Math.ceil(MARKETS.combo.topK / 2) + 1;
  // 与 backtestAll / analyze 同口径：方向更集中一边优先，两边不可用才用组合票
  const dyn = dirPair(dOe, dBs);
  let pair;
  if (dyn) {
    pair = dyn.cells;
  } else if (votes[order[0]] >= gate) {
    const partner = COMBO_KEYS.filter((c) => c !== order[0])
      .sort((a, b) => COMBO_BASE[b] - COMBO_BASE[a])[0];
    pair = [order[0], partner];
  } else {
    pair = ['大双', '小单'];
  }
  const dirCell = dOe && dBs && dOe.pred && dBs.pred ? dBs.pred + dOe.pred : null;
  const kill = killRows ? killSummary(killRows, t) : null;
  const fused = fusePair({ cells: pair }, dirCell, kill).cells;
  d.dgF++;
  if (pair.includes(aCell)) d.dgPair++;
  if (fused.includes(aCell)) d.dgFuse++;
  if (aCell === '大双' || aCell === '小单') d.dgDiag++;
  if (order[0] === aCell) d.dgCell++;

  const kxi = killRows ? killExclusionOf(killRows, t) : null;
  if (kxi) {
    d.kxF++;
    if (kxi.excluded.includes(aCell)) d.kxEx++;
    if (kxi.complement.includes(aCell)) d.kxComp++;
    d.kxBase += COMBO_BASE[kxi.excluded[0]] + COMBO_BASE[kxi.excluded[1]];
    if (aOe && kxi.refOe.pick) { d.kxOeN++; if (kxi.refOe.pick === aOe) d.kxOe++; }
    if (aBs && kxi.refBs.pick) { d.kxBsN++; if (kxi.refBs.pick === aBs) d.kxBs++; }
  }
  return d;
}

/** 把按期的单帧增量汇总成与 backtestAll 相同结构的回测结果 */
function aggregateBacktest(issues) {
  const s = {
    oeF: 0, oeBest: 0, oeTop3: 0, oeWide: 0, oeCluster: 0, oeFuse: 0,
    bsF: 0, bsBest: 0, bsTop3: 0, bsWide: 0, bsCluster: 0, bsFuse: 0, bsWatch: 0, bsWatchHit: 0,
    dgF: 0, dgPair: 0, dgFuse: 0, dgDiag: 0, dgCell: 0,
    kxF: 0, kxEx: 0, kxComp: 0, kxBase: 0, kxOe: 0, kxOeN: 0, kxBs: 0, kxBsN: 0,
  };
  for (const t of issues) {
    const d = btFrames.get(t);
    if (!d) continue;
    for (const k of Object.keys(s)) s[k] += d[k] || 0;
  }
  const pct = (h, n) => (n ? pct1(h / n) : null);
  return {
    oe: {
      frames: s.oeF,
      best: pct(s.oeBest, s.oeF), top3: pct(s.oeTop3, s.oeF),
      wide: pct(s.oeWide, s.oeF), cluster: pct(s.oeCluster, s.oeF),
      fuse: pct(s.oeFuse, s.oeF),
    },
    bs: {
      frames: s.bsF,
      best: pct(s.bsBest, s.bsF), top3: pct(s.bsTop3, s.bsF),
      wide: pct(s.bsWide, s.bsF), cluster: pct(s.bsCluster, s.bsF),
      fuse: pct(s.bsFuse, s.bsF),
      watch: s.bsWatch, watchRate: pct(s.bsWatchHit, s.bsWatch),
    },
    combo: {
      frames: s.dgF,
      pair: pct(s.dgPair, s.dgF), fuse: pct(s.dgFuse, s.dgF),
      diag: pct(s.dgDiag, s.dgF), cell: pct(s.dgCell, s.dgF),
    },
    killEx: {
      frames: s.kxF,
      excluded: pct(s.kxEx, s.kxF),
      complement: pct(s.kxComp, s.kxF),
      base: pct(s.kxBase, s.kxF),
      oe: pct(s.kxOe, s.kxOeN), oeFrames: s.kxOeN,
      bs: pct(s.kxBs, s.kxBsN), bsFrames: s.kxBsN,
    },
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

const KILL_BUCKETS = 6; // h1..h3 → 0..2，m1..m3+ → 3..5

/**
 * 每个杀组算法「开奖前」的连中/连错状态分桶，附带各桶截至每个下标的样本数与杀中数，
 * 供整条链路 O(1) 做 walk-forward 标定（不引入未来数据）。
 */
function killCalOf(evals) {
  const L = evals.length;
  const state = new Uint8Array(L + 1).fill(255); // 255 = 尚无历史
  const cnt = Array.from({ length: KILL_BUCKETS }, () => new Int32Array(L + 1));
  const hit = Array.from({ length: KILL_BUCKETS }, () => new Int32Array(L + 1));
  const dirs = new Uint8Array(L + 1); // 0 无、1 连中、2 连错
  const lens = new Int32Array(L + 1); // 原始连串长度（不封顶），供「连错 ≥4 剔除」使用
  let dir = 0;
  let len = 0;
  const bucketAt = () => (dir === 1 ? Math.min(len, 3) - 1
    : dir === 2 ? 3 + Math.min(len, 3) - 1 : -1);
  for (let i = 0; i < L; i++) {
    const b = bucketAt();
    if (b >= 0) state[i] = b;
    dirs[i] = dir;
    lens[i] = dir ? len : 0;
    for (let x = 0; x < KILL_BUCKETS; x++) {
      cnt[x][i + 1] = cnt[x][i] + (b === x ? 1 : 0);
      hit[x][i + 1] = hit[x][i] + (b === x && evals[i].hit ? 1 : 0);
    }
    if (evals[i].hit) { if (dir === 1) len++; else { dir = 1; len = 1; } }
    else { if (dir === 2) len++; else { dir = 2; len = 1; } }
  }
  const last = bucketAt();
  if (last >= 0) state[L] = last;
  dirs[L] = dir;
  lens[L] = dir ? len : 0;
  return { state, dir: dirs, len: lens, cnt, hit };
}

/**
 * 杀组赛道：每个算法每期投「杀一个四格」，命中 = 该四格未出现。
 * 滚动 40 期杀中率（向 75% 基线收 3 个伪样本），保留前 50%（≥5 个）等权汇总。
 * 本地 5944 期原始杀中率 74.9%；共识最高票四格被杀中率 74.6%（占比 ≥40% 时 77%）。
 * 但反向推单双/大小只有 49~50%，不能当方向票；只用于双组搭档的「少杀」选择。
 */
function killRowsOf(state, drawMap) {
  const rows = [];
  const formulas = (state && state.formulas) || {};
  for (const id of Object.keys(formulas)) {
    const f = formulas[id];
    const { evals, prefix, issuePred } = buildEvals(f, drawMap, 'kill');
    if (!evals.length) continue;
    rows.push({ id, name: f.name || id, evals, prefix, _issuePred: issuePred, _cal: killCalOf(evals) });
  }
  return rows;
}

function killSummary(rows, targetIssue) {
  if (!rows || !rows.length || !targetIssue) return null;
  const issue = String(targetIssue);
  const cand = [];
  for (const r of rows) {
    const cell = r._issuePred.get(issue);
    if (!cell) continue;
    const k = lowerBound(r.evals, Number(targetIssue) || 0);
    if (k < 8) continue;
    cand.push({ cell, acc: rateBefore(r.prefix, k, 40, 3), n: k });
  }
  if (!cand.length) return null;
  let use = cand;
  if (use.length > 6) {
    use = use.slice().sort((a, b) => b.acc - a.acc)
      .slice(0, Math.max(5, Math.ceil(use.length * 0.5)));
  }
  const counts = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  let accSum = 0;
  for (const x of use) { counts[x.cell]++; accSum += x.acc; }
  const pool = use.length;
  const cells = COMBO_KEYS.map((c) => ({ cell: c, n: counts[c], share: pct1(counts[c] / pool) }))
    .sort((a, b) => b.n - a.n);
  return {
    issue,
    pool,
    ready: cand.length,
    total: rows.length,
    acc: pct1(accSum / pool),
    top: cells[0],
    cells,
    counts,
  };
}

/**
 * 杀组「排除双组」（0 权重 · 影子复核 · 只作参考）：
 * 定义直接来自「全算法连中/连错」的 walk-forward 标定，而不是事后的「命中越低越会杀」：
 *   1. 每个杀组算法逐期记录开奖前的连中/连错状态（h1..h3 / m1..m3+）；
 *   1.5 当前连错 ≥4 期的算法不参与排除投票（杀格近期反复被命中）；
 *      剔除后不足 5 个算法时回退全池，返回 fallback 标记，避免样本过少。
 *   2. 用截至目标期之前、全池所有算法的节点估计各状态的杀中率 q（Beta 先验 30/40，
 *      钳制 55%~95%），作为「这个状态下这张杀票的分量」：票权 = q / 0.75；
 *   3. 按票权汇总每格被杀份额，再与结构基率做 Dirichlet 平滑
 *      share[c] = (Σw + κ·BASE[c]) / (Σw + κ)，κ=20；
 *   4. 被杀份额最高的两格列为排除，其余两格为补集（影子双组）；
 *      出现概率 ∝ (1 − share) 归一化后边缘化出单双/大小参考方向。
 * 本地 589 帧 walk-forward：排除双组命中 49.7%（结构基率 50.6%）、补集 50.3%，
 * 与等权 49.6%、旧「连错优先」48.0% 的差异都在二项噪声内（σ≈2.1pp）。
 * 连错 ≥4 的剔除在 76/589 帧触发（平均 1.4 个算法），结果与不剔除相差 <0.1pp，
 * 属于规则性筛选而非增量；状态标定本身也显示连中/连错几乎不改变杀中率（75.2% vs 75.6%），
 * 所以票权天然接近 1——不宣称「更低=更会杀」，也绝不进入正式推荐、__rhythm 与模拟投注。
 */
const KILL_EX = { minK: 8, minPool: 5, priorH: 30, priorN: 40, clampLo: 0.55, clampHi: 0.95, kappa: 20, dropMiss: 4 };

/** 全池截至 tn 的各状态杀中率（walk-forward，只用目标期之前的节点） */
function killStateRates(killRows, tn, cfg) {
  const n = new Array(KILL_BUCKETS).fill(0);
  const h = new Array(KILL_BUCKETS).fill(0);
  for (const r of killRows) {
    if (!r._cal) continue;
    const k = lowerBound(r.evals, tn);
    for (let b = 0; b < KILL_BUCKETS; b++) {
      n[b] += r._cal.cnt[b][k];
      h[b] += r._cal.hit[b][k];
    }
  }
  const q = n.map((x, b) => {
    const raw = (h[b] + cfg.priorH) / (x + cfg.priorN);
    return Math.min(cfg.clampHi, Math.max(cfg.clampLo, raw));
  });
  const hN = n[0] + n[1] + n[2];
  const hH = h[0] + h[1] + h[2];
  const mN = n[3] + n[4] + n[5];
  const mH = h[3] + h[4] + h[5];
  return {
    q,
    out: {
      hit: { rate: hN ? pct1(hH / hN) : null, n: hN },
      miss: { rate: mN ? pct1(mH / mN) : null, n: mN },
    },
  };
}

/** 杀死份额 → 出现概率（∝ 1 − share），归一化 */
function appearFromShare(share) {
  const p = {};
  let tot = 0;
  for (const c of COMBO_KEYS) { p[c] = 1 - share[c]; tot += p[c]; }
  for (const c of COMBO_KEYS) p[c] = tot ? p[c] / tot : COMBO_BASE[c];
  return p;
}

/** 后验边缘化出单双/大小参考方向 */
function dirOfPosterior(post) {
  const oeP = post['大单'] + post['小单'];
  const bsP = post['大单'] + post['大双'];
  return {
    oe: { pick: oeP >= 0.5 ? '单' : '双', p: pct1(oeP >= 0.5 ? oeP : 1 - oeP) },
    bs: { pick: bsP >= 0.5 ? '大' : '小', p: pct1(bsP >= 0.5 ? bsP : 1 - bsP) },
  };
}

function killExclusionOf(killRows, targetIssue, opts) {
  if (!killRows || !killRows.length || !targetIssue) return null;
  const cfg = Object.assign({}, KILL_EX, opts || {});
  const issue = String(targetIssue);
  const tn = Number(targetIssue) || 0;
  const all = [];
  for (const r of killRows) {
    const cell = r._issuePred.get(issue);
    if (!cell) continue;
    const k = lowerBound(r.evals, tn);
    if (k < cfg.minK) continue;
    all.push({
      cell,
      state: r._cal ? r._cal.state[k] : 255,
      dir: r._cal ? r._cal.dir[k] : 0,
      len: r._cal ? r._cal.len[k] : 0,
    });
  }
  if (!all.length) return null;
  // 剔除当前连错 ≥4 期的算法：杀格近期反复被命中，不再参与排除投票。
  // 剔除后不足 minPool 时回退全池，并在返回里标记 fallback。
  let parts = all;
  let dropped = 0;
  let fallback = false;
  if (cfg.dropMiss > 0) {
    const kept = all.filter((p) => !(p.dir === 2 && p.len >= cfg.dropMiss));
    dropped = all.length - kept.length;
    if (kept.length >= cfg.minPool) parts = kept;
    else fallback = dropped > 0;
  }
  if (parts.length < cfg.minPool) return null;
  const cal = killStateRates(killRows, tn, cfg);
  const share = {};
  let wAll = 0;
  for (const c of COMBO_KEYS) share[c] = cfg.kappa * COMBO_BASE[c];
  const counts = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  for (const p of parts) {
    counts[p.cell]++;
    const q = cal.q[p.state] != null ? cal.q[p.state] : 0.75;
    const w = q / 0.75; // 状态标定票权，连中/连错差异通常 <1pp
    share[p.cell] += w;
    wAll += w;
  }
  for (const c of COMBO_KEYS) share[c] /= wAll + cfg.kappa;
  const order = COMBO_KEYS.slice().sort((a, b) =>
    (share[b] - share[a]) || (COMBO_BASE[b] - COMBO_BASE[a]));
  const excluded = order.slice(0, 2);
  const complement = order.slice(2);
  const post = appearFromShare(share);
  const ref = dirOfPosterior(post);
  return {
    rule: 'state',
    pool: parts.length,
    total: all.length,
    dropped,
    fallback,
    counts,
    order,
    excluded,
    complement,
    posterior: {
      大单: pct1(post['大单']), 大双: pct1(post['大双']),
      小单: pct1(post['小单']), 小双: pct1(post['小双']),
    },
    cal: cal.out,
    refOe: ref.oe,
    refBs: ref.bs,
  };
}

/**
 * 双组融合：方向交叉格（大小 × 单双）不在组合 pair 内时，覆盖为该格 + 最优搭档；
 * 方向格已在 pair 内时，仅当另一格被杀组明显更多（差 2 票以上）才换搭档。
 * 搭档按理论基率优先，基率相同再选被杀票更少的格。
 * 本地约 402 帧 walk-forward：组合 pair 56.0% → 融合 56.7%；方向格自身命中约 31%
 * （四格基率 25%），属于结构性覆盖，增益偏小且方向性证据不显著。
 */
function fusePair(pair, dirCell, kill) {
  const out = { cells: pair && pair.cells ? pair.cells.slice() : [], applied: false, reason: null, dirCell: null, killPartner: null, baseCells: pair && pair.cells ? pair.cells.slice() : [] };
  if (!pair || !Array.isArray(pair.cells) || pair.cells.length < 2) return out;
  const counts = kill && kill.counts ? kill.counts : null;
  const partnerOf = (cell) => COMBO_KEYS.filter((c) => c !== cell)
    .sort((a, b) => (COMBO_BASE[b] - COMBO_BASE[a]) || (counts ? counts[a] - counts[b] : 0))[0];
  if (dirCell && COMBO_KEYS.includes(dirCell)) {
    out.dirCell = dirCell;
    if (!pair.cells.includes(dirCell)) {
      out.cells = [dirCell, partnerOf(dirCell)];
      out.applied = true;
      out.reason = 'dir';
      return out;
    }
    const other = pair.cells.find((c) => c !== dirCell);
    const alt = partnerOf(dirCell);
    if (counts && alt && alt !== other && counts[alt] + 2 < counts[other]) {
      out.cells = [dirCell, alt];
      out.applied = true;
      out.reason = 'kill';
      out.killPartner = { from: other, to: alt };
    }
  }
  return out;
}

/**
 * 不再按算法自身命中率 / 连错剔除候选（2026-12-01 复测，本地 725 帧、185 个组合算法）：
 *   - 滚动 60 期命中率分桶 → 下期命中几乎持平（42–62% 分桶 49–52%；66–70% 仅 49%），
 *     即「过去准的算法下期不会更准」，率排序前三 50.2% 反而略低于后三 51.4%；
 *   - 连错深度 → 下期命中同样持平（连错 0~5+ 均 49–52%），连错算法照常保留不影响方向；
 *   - 指纹闸门剔除组下期 50.7% vs 保留组 50.4%，没有可复核的增量。
 * 所以方向只保留「形态簇一票制」：全池投票、同型去重，不因历史对错增删算法。
 */

/**
 * 大小「分歧观望」：形态簇票差 ≤1 时方向基本靠猜。本地 430+ 帧复核里这类仅约 26 帧、
 * 命中约三到四成（其余约 410 帧 56%，未加闸基线 55.0%），因此标注观望、不写账本、不落模拟注。
 * 单双同口径（票差≤1 共约 57 帧、命中 56% 左右）没有该信号，不启用。
 */
const BS_WATCH_MARGIN = 1;
const BS_WATCH_RULE = '大小簇票差≤1，方向模糊，本期观望';


const predMapOf = (r) => r._predMap || (r._predMap = new Map(r._evals.map((e) => [e.n, e.pred])));

/**
 * 形态簇去重投票：近 30 个共同节点预测一致率 ≥0.9 的算法并成一簇，每簇只投一票。
 * 为什么不是「找最像的簇」：本地 383 帧 walk-forward，追同簇（twins5/8、cluster0.7）
 * 反而掉 3~6pp——算法高度同质，抱团只是共享盲区；最大簇命中率仅约 50%。
 * 全池一簇一票（0.9/30）：单双约 55.6%、大小约 51.4%，比全池直接多数票（53.2% / 52.0%）高；
 * 簇数少于 3 或没有任何合并时回退原多数票。
 */
const SHAPE_W = 30;
const SHAPE_TH = 0.9;
const SHAPE_MIN_COMMON = 15;

/** 形态簇分组（供投票与离线筛选实验共用）：返回簇数组；不满足回退条件时返回 null */
function clusterGroups(pool, targetIssue) {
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
  // 没有任何合并时等价于全池多数票，直接回退（不再按命中率取前三）
  if (groups.size < 3 || groups.size === pool.length) return null;
  return Array.from(groups.values());
}

function shapeClusterVote(pool, targetIssue) {
  const groups = clusterGroups(pool, targetIssue);
  if (!groups) return null;
  const votes = {};
  let largest = 0;
  groups.forEach((g) => {
    const pick = majority(g.map((r) => ({ pred: r.pred })));
    votes[pick] = (votes[pick] || 0) + 1;
    if (g.length > largest) largest = g.length;
  });
  const order = Object.keys(votes).sort((a, b) => votes[b] - votes[a]);
  return { pred: order[0], votes, n: groups.length, merged: pool.length - groups.length, largest };
}

/**
 * 统一方向决策（生产与回测共用）：
 *   1) 全池入池：不按算法自身命中率 / 连错剔除（见上方复测）；
 *   2) 形态簇一票制去重；3) 单双簇票差≤1 时由上游原生单双全池多数票改判。
 * 融合证据见文件头与 FUSE_OE 注释；大小赛道原生票无稳定增益，不参与改判。
 */
const FUSE_OE = {
  tieMargin: 1,             // 簇内第一与第二票差 ≤1 视为「打平」（仅用于展示原生票参考）
  rolledBack: true,
  rule: '原生单双改判已回滚：770 帧复核改判净负（+16/-9），原生票仅作 0 权重参考',
};

function candAt(rows, t, mk) {
  const out = [];
  for (const r of rows) {
    const k = lowerBound(r._evals, t);
    if (k < mk.minN) continue;
    const node = r._evals[k] && r._evals[k].n === t ? r._evals[k] : null;
    if (!node) continue;
    out.push({
      pred: node.pred, _evals: r._evals, _prefix: r._prefix, k,
      score: rateBefore(r._prefix, k, mk.win, mk.prior),
    });
  }
  out.sort((a, b) => b.score - a.score || b.k - a.k);
  return out;
}

function decideDir(mk, cand, targetIssue, nativeCand) {
  // 全池参与：命中率、连错深度与下期命中几乎无关（见上方复测），不据此增删算法。
  // 这里的排序只用于平票时的稳定取序，不按历史表现加权。
  const pool = cand.slice().sort((a, b) => String(a.pred).localeCompare(String(b.pred)) || a.k - b.k);
  const baseCounts = {};
  pool.forEach((c) => { baseCounts[c.pred] = (baseCounts[c.pred] || 0) + 1; });
  const basePred = majority(pool.map((c) => ({ pred: c.pred })));
  const cv = shapeClusterVote(pool.map((c) => ({ _evals: c._evals, pred: c.pred })), targetIssue);
  // 簇票差：第一、二名簇的票数差；只有一簇（方向一致）时为 null
  const cvOrder = cv ? Object.keys(cv.votes).sort((a, b) => cv.votes[b] - cv.votes[a]) : [];
  const cvMargin = cvOrder.length > 1 ? cv.votes[cvOrder[0]] - cv.votes[cvOrder[1]] : null;
  const clusterPred = cv ? cv.pred : basePred;
  let pred = clusterPred;
  let mode = cv ? 'cluster' : 'wide';
  let fuse = null;
  // 大小簇票打平：方向模糊，标记观望（账本与模拟投注据此跳过）
  const watch = mk.key === 'bs' && cvMargin != null && cvMargin <= BS_WATCH_MARGIN
    ? { active: true, margin: cvMargin, votes: cv.votes, rule: BS_WATCH_RULE }
    : null;
  if (mk.key === 'oe' && nativeCand && nativeCand.length) {
    // 原生单双同样全池多数票，不取「近期命中率前三」。
    // 2026-12-02 回滚：770 帧 walk-forward 中「簇票差≤1 改判」净负（改判帧 +16/-9，
    // fuse 52.47% < cluster 53.38% < wide 53.77%），早期 +0.4pp 的优势已随样本增长消失。
    // 原生票保留为 0 权重参考展示，不再改判单双方向。
    const natPick = majority(nativeCand.map((c) => ({ pred: c.pred })));
    const natCounts = {};
    nativeCand.forEach((c) => { natCounts[c.pred] = (natCounts[c.pred] || 0) + 1; });
    const margin = cvMargin;
    const applied = false;
    fuse = {
      track: '上游单双',
      pick: natPick,
      counts: natCounts,
      pool: nativeCand.length,
      total: nativeCand.length,
      margin,
      applied,
      rolledBack: true,
      changed: false,
      consensus: !!(natPick && natPick === clusterPred),
      rule: FUSE_OE.rule,
    };
  }
  return {
    mode, pred,
    counts: cv ? cv.votes : baseCounts,
    rawCounts: baseCounts,
    pool: pool.length,
    gate: null,
    watch,
    cluster: cv ? { n: cv.n, merged: cv.merged, largest: cv.largest, base: basePred, changed: cv.pred !== basePred } : null,
    clusterPred,
    basePred,
    fuse,
    // 仅作展示：评分前三（与方向决策无关）
    algorithms: cand.slice(0, 3).map((c) => ({ name: c.name || '', pred: c.pred, score: pct1(c.score), rhythm: c.rhythm || '' })),
  };
}

/**
 * 方向推荐：把 ready 行转成候选后交给 decideDir；原生单双 ready 行用于簇票打平时改判。
 */
function recommendDir(mk, ready, targetIssue, nativeReady) {
  if (!ready.length) {
    return {
      mode: 'wide', pred: null, counts: {}, rawCounts: {}, pool: 0,
      algorithms: [], gate: null, cluster: null, fuse: null,
    };
  }
  const cand = ready.map((r) => ({
    pred: r.pred,
    _evals: r._evals,
    _prefix: r._prefix,
    k: r.n,
    name: r.name,
    rhythm: r.rhythm,
    score: rateBefore(r._prefix, r.n, mk.win, mk.prior),
  }));
  // 仅用于展示顺序；decideDir 内部会按中性顺序重排，不做命中率筛选
  cand.sort((a, b) => b.score - a.score || b.k - a.k);
  const nativeCand = (nativeReady || []).map((r) => ({ pred: r.pred }));
  return decideDir(mk, cand, targetIssue, nativeCand);
}

/**
 * @param {Object} markets formulaService 的上游数据；规律三条视图统一取 markets.combo.formulas，单双/大小由四格拆分
 * @param {Map} drawMap issue -> draw
 * @param {string} latestIssue 最新已开奖期
 * @param {string} targetIssue 下期期号
 */
function analyze(markets, drawMap, latestIssue, targetIssue, opts) {
  const o = opts || {};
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
  // 融合赛道：上游原生单双（markets.oe）与杀组（markets.kill）
  const nativeOeState = (markets && markets.oe) || { formulas: {} };
  const killState = (markets && markets.kill) || { formulas: {} };
  const nativeOe = analyzeMarket(MARKETS.oe, nativeOeState, drawMap, targetIssue, 'oe-native');
  const nativeReady = nativeOe.rows.filter((r) => r.ready && !r.low);
  const killRows = killRowsOf(killState, drawMap);
  const kill = killSummary(killRows, targetIssue);
  out.tracks = {
    nativeOe: {
      total: nativeOe.total,
      ready: nativeReady.length,
      siteNextIssue: nativeOeState.siteNextIssue || null,
      rate: nativeReady.length
        ? Math.round((nativeReady.reduce((a, r) => a + (r.rate60 || 0), 0) / nativeReady.length) * 10) / 10
        : null,
    },
    kill: kill ? { pool: kill.pool, ready: kill.ready, acc: kill.acc, top: kill.top } : null,
  };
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
    if (key === 'oe' || key === 'bs') {
      out.recommend[key] = recommendDir(mk, ready, targetIssue, key === 'oe' ? nativeReady : null);
    }
  }

  if (out.pair) {
    const oePick = out.recommend.oe && out.recommend.oe.pred;
    const bsPick = out.recommend.bs && out.recommend.bs.pred;
    const dirCell = oePick && bsPick && COMBO_KEYS.includes(bsPick + oePick) ? bsPick + oePick : null;
    // 动态双组：跟随簇票更集中的方向；两边都不可用才沿用组合票 pair
    const dyn = dirPair(out.recommend.oe, out.recommend.bs);
    const comboCells = out.pair.cells;
    const comboMode = out.pair.mode;
    const baseCells = dyn ? dyn.cells : comboCells;
    const dynInfo = dyn ? {
      side: dyn.side,
      pick: dyn.pick,
      share: Math.round(dyn.share * 1000) / 10,
      sOe: dyn.sOe == null ? null : Math.round(dyn.sOe * 1000) / 10,
      sBs: dyn.sBs == null ? null : Math.round(dyn.sBs * 1000) / 10,
    } : null;
    const fused = fusePair({ cells: baseCells }, dirCell, kill);
    out.fuseDg = {
      applied: fused.applied,
      reason: fused.reason,
      cells: fused.cells,
      baseCells: fused.baseCells,
      dirCell: fused.dirCell,
      killPartner: fused.killPartner,
      dyn: dynInfo,
      kill: kill ? { cell: kill.top.cell, share: kill.top.share, counts: kill.counts, acc: kill.acc, pool: kill.pool } : null,
    };
    out.recommend.dg = {
      mode: fused.applied ? 'fuse' : (dyn ? 'dyn' : comboMode),
      cells: fused.cells,
      base: Math.round((COMBO_BASE[fused.cells[0]] + COMBO_BASE[fused.cells[1]]) * 1000) / 10,
      votes: out.pair.votes,
      pool: out.pair.pool,
      gate: out.pair.gate,
      topCell: out.pair.topCell,
      top: out.pair.top,
      comboMode,
      comboCells,
      dyn: dynInfo,
      dirCell,
      aligned: dirCell ? fused.cells.includes(dirCell) : null,
      fuse: out.fuseDg,
      targetIssue,
    };
    out.pair = Object.assign({}, out.pair, {
      cells: fused.cells,
      baseCells,
      base: Math.round((COMBO_BASE[fused.cells[0]] + COMBO_BASE[fused.cells[1]]) * 1000) / 10,
      mode: dyn ? 'dyn' : comboMode,
      comboMode,
      comboCells,
      dyn: dynInfo,
      dirCell,
    });
  }

  // 杀组排除双组（0 权重参考）：全池连中/连错状态标定后做四格后验，最低两格为排除
  out.killExclusion = killExclusionOf(killRows, targetIssue);

  // walk-forward 复核（用带 _evals 的原始行）
  // 面板主链路传 backtest:'cached'：只复用规律分析已经算过的结果，避免首次请求阻塞 4s。
  try {
    const bt = o.backtest === 'cached'
      ? backtestIfCached(raw, nativeOe.rows, killRows, latestIssue)
      : backtestRequest(raw, nativeOe.rows, killRows, latestIssue);
    if (bt) out.backtest = bt;
    if (bt && out.recommend.oe && bt.oe) {
      const eo = bt.oe;
      out.recommend.oe.backtest = {
        frames: eo.frames,
        rule: eo.fuse,
        base: eo.wide,
        top3: eo.top3,
        cluster: eo.cluster,
        fuse: eo.fuse,
      };
    }
    if (bt && out.recommend.bs && bt.bs) {
      const bt2 = bt.bs;
      out.recommend.bs.backtest = {
        frames: bt2.frames,
        rule: out.recommend.bs.mode === 'cluster' ? bt2.cluster : bt2.wide,
        base: bt2.best,
        wide: bt2.wide,
        cluster: bt2.cluster,
        watch: bt2.watch,
        watchRate: bt2.watchRate,
      };
    }
    if (bt && out.recommend.dg && bt.combo) {
      out.recommend.dg.backtest = {
        frames: bt.combo.frames,
        rule: bt.combo.fuse,
        base: bt.combo.diag,
        pair: bt.combo.pair,
        cell: bt.combo.cell,
      };
    }
    if (bt && bt.killEx && bt.killEx.frames && out.killExclusion) {
      out.killExclusion.backtest = {
        frames: bt.killEx.frames,
        excluded: bt.killEx.excluded,
        complement: bt.killEx.complement,
        base: bt.killEx.base,
        oe: bt.killEx.oe,
        oeFrames: bt.killEx.oeFrames,
        bs: bt.killEx.bs,
        bsFrames: bt.killEx.bsFrames,
        pair: bt.combo ? bt.combo.pair : null,
      };
    }
  } catch (e) {
    out.backtest = { error: e.message };
  }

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

module.exports = {
  analyze, MARKETS, COMBO_KEYS, COMBO_BASE, setBacktestReadyHook,
  // 供离线回测/对照使用（不改变运行时行为）
  analyzeMarket, candAt, decideDir, fusePair, killRowsOf, killSummary,
  clusterGroups, majority, currentStats, buildEvals, rateBefore, lowerBound,
  dirPair, dirShare, comboPair,
};

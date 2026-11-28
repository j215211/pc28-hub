'use strict';
/**
 * 内置共识融合（纯本地开奖数据，不依赖上游）
 *
 * 28 种内置方案已移除。现在共识只由四路「历史匹配」证据共同给出：
 *   1. 同型趋势（patternMatch）：近 5/4/3 期大小、单双、四象序列在历史中找同型，取同型之后分布；
 *   2. 同时间（timeSlot）：近 5 天同一时刻 ±15 分钟的开奖分布，向 50% 收缩后低权重参与；
 *   3. 和值后继（sumMatch）：本期和值 → 历史中同和值的期次 → 它们的下一期分布；
 *   4. 相似段（simMatch）：最近 30 期和值序列 → 历史中最相似的 10 段 → 每段之后 3 期的分布。
 *
 * 方向概率 = 中性底（BASE_W 票 50%）+ 四路按权重混合；再按 CAL=0.5 校准形成四象后验，
 * 同时把四路四象分布按 CELL_ALPHA 混入后验，取概率前二作为双组（不预设对角）。
 *
 * 回测口径（2026-11，本地最近 1800 期 walk-forward，直接跑本文件 evaluate）：
 *   恒对角（大双+小单）53.0%；四路融合 53.0%（证据弱时几乎不换组）；同型单独 52.6%、
 *   和值后继 52.9%、相似段 52.8%。方向证据整体很弱，这是 PC28 和值分布的客观限制；
 *   因此权重保持温和、CAL 保持 0.5，证据不足时由结构基率让「大双+小单」自然占优（53.8%），
 *   不人为制造高置信。
 *   所有匹配只读取当前时点之前的数据，快照与复核写入 predictions.db（__all / __fuse），不做事后补录。
 */
const dabai = require('./dabai');
const ledger = require('./predictionLog');
const dirEdge = require('./dirEdge');
const patternMatch = require('./patternMatch');
const timeSlot = require('./timeSlot');
const sumMatch = require('./sumMatch');
const simMatch = require('./simMatch');

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];
// 3 个 0-9 数字的和值分布固定：大单/小双 23.1%，大双/小单 26.9%。
// 因此「大双+小单」天然覆盖 53.8%，是最优静态对角；不能按 25% 均匀处理。
const COMBO_BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };

const BACKTEST_ISSUES = 30;
const KEEP_ISSUES = 260;
// 方向票先向 0.5 校准再形成四象似然；证据弱时避免过度自信。
const CAL = 0.5;
// 四路证据权重（相当于多少票）。中性底 BASE_W 票 50% 保证小样本不极端。
const BASE_W = 8;
const PATTERN_W = 8;
const SLOT_W = 5;
const SLOT_CAL = 0.5;
const SUM_W = 8;
const SIM_W = 8;
// 四象混合：后验 = (1-alpha) × 方向模型 + alpha × (结构基率 + 四路四象分布)
const CELL_ALPHA = 0.2;
const STRUCT_W = 4;
const CELL_UNIT = 10;
const RECENT_W = 0.5;
const SLOT_CELL_W = 3;
// 参与融合的证据路数（界面统计用）
const MATCHER_COUNT = 4;
const MATCHERS = [
  { key: 'pattern', name: '同型趋势' },
  { key: 'slot', name: '同时间' },
  { key: 'sum', name: '和值后继' },
  { key: 'sim', name: '相似段' },
];

const parity = (sum) => (sum % 2 ? '单' : '双');
const size = (sum) => (sum >= 14 ? '大' : '小');
const last = (a) => a[a.length - 1];
const r4 = (v) => (v == null ? null : Math.round(v * 10000) / 10000);
const r1 = (v) => (v == null ? null : Math.round(v * 1000) / 10);

function streak(seq) {
  if (!seq.length) return { last: null, len: 0 };
  const v = last(seq);
  let len = 0;
  for (let i = seq.length - 1; i >= 0; i--) {
    if (seq[i] === v) len++;
    else break;
  }
  return { last: v, len };
}

/** 当前连开长度为 len 时，历史上下一期延续的比例（Beta 平滑） */
function condSame(seq, len, back) {
  if (!seq.length || len < 1) return 0.5;
  let same = 6, diff = 6;
  const from = Math.max(1, seq.length - (back || 600));
  for (let i = from; i < seq.length - 1; i++) {
    let l = 1;
    for (let j = i - 1; j >= 0 && seq[j] === seq[i]; j--) l++;
    if (l !== len) continue;
    if (seq[i + 1] === seq[i]) same++; else diff++;
  }
  return same / (same + diff);
}

/** 近 window 期的整体延续率（不看连开长度） */
function persistRate(seq, window) {
  const from = Math.max(1, seq.length - (window || 120));
  let same = 0, total = 0;
  for (let i = from; i < seq.length; i++) {
    total++;
    if (seq[i] === seq[i - 1]) same++;
  }
  return (same + 8) / (total + 16);
}

/** 近 120 期四象频率（+1 先验），在四象混合里只做小权重稳定项 */
function recentCombo(draws) {
  const jf = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
  const from = Math.max(0, draws.length - 120);
  for (let i = from; i < draws.length; i++) {
    const c = draws[i].combo;
    if (jf[c] != null) jf[c]++;
  }
  const t = 4 + draws.length - from;
  const out = {};
  for (const k of COMBO_KEYS) out[k] = jf[k] / t;
  return out;
}

function slotCellMix(slot) {
  if (!slot || !slot.cellPct) return null;
  const c = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  for (const x of slot.cellPct) {
    if (c[x.key] != null) c[x.key] = Number(x.pct) / 100;
  }
  return c;
}

/**
 * 四路匹配 + 四象后验。walk-forward 安全：只使用传入 draws 内的数据。
 * @param {Array} draws 按时间升序的开奖
 * @param {Object} [opts] 权重覆盖（回测用）
 */
function evaluateFusion(draws, opts) {
  const data = draws || [];
  const o = opts || {};
  const cal = o.cal != null ? Number(o.cal) : CAL;
  const pw = o.patternWeight != null ? Number(o.patternWeight) : PATTERN_W;
  const sw = o.slotWeight != null ? Number(o.slotWeight) : SLOT_W;
  const sc = o.slotCal != null ? Number(o.slotCal) : SLOT_CAL;
  const sumW = o.sumWeight != null ? Number(o.sumWeight) : SUM_W;
  const simW = o.simWeight != null ? Number(o.simWeight) : SIM_W;

  let pattern = null, slot = null, sum = null, sim = null;
  try { pattern = patternMatch.predict(data); } catch (e) { pattern = null; }
  try { slot = timeSlot.predict(data); } catch (e) { slot = null; }
  try { sum = sumMatch.predict(data); } catch (e) { sum = null; }
  try { sim = simMatch.predict(data); } catch (e) { sim = null; }

  // —— 方向概率：中性底 + 四路证据 ——
  let numO = 0.5 * BASE_W, denO = BASE_W;
  let numB = 0.5 * BASE_W, denB = BASE_W;
  const accumulate = (pO, pB, w, low) => {
    if (!(w > 0) || pO == null || pB == null) return;
    const ww = low ? w * 0.5 : w;
    numO += pO * ww; denO += ww;
    numB += pB * ww; denB += ww;
  };
  const patternLow = !!(pattern && pattern.low && (pattern.low.oe || pattern.low.bs));
  if (pattern && pw > 0) accumulate(pattern.oe.prob / 100, pattern.bs.prob / 100, pw, patternLow);
  if (sum && sumW > 0) accumulate(sum.oe.prob, sum.bs.prob, sumW, sum.low);
  if (sim && simW > 0) accumulate(sim.oe.prob, sim.bs.prob, simW, sim.low);
  if (slot && sw > 0 && !slot.low && slot.n >= timeSlot.MIN_SAMPLES) {
    const sOe = 0.5 + (slot.oe.prob - 0.5) * sc;
    const sBs = 0.5 + (slot.bs.prob - 0.5) * sc;
    numO += sOe * sw; denO += sw;
    numB += sBs * sw; denB += sw;
    slot.applied = { weight: sw, cal: sc, oe: r4(sOe), bs: r4(sBs) };
  } else if (slot) {
    slot.applied = null;
  }
  const pOe = numO / denO;
  const pBs = numB / denB;

  // —— 四象混合：结构基率 + 四路分布 + 近 120 期 ——
  const cellMix = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  let cw = 0;
  const addCell = (cell, w, low) => {
    if (!cell || !(w > 0)) return;
    const ww = low ? w * 0.5 : w;
    for (const k of COMBO_KEYS) cellMix[k] += (cell[k] || 0) * ww;
    cw += ww;
  };
  if (pattern && pw > 0) addCell(pattern.cell, pw, patternLow);
  if (sum && sumW > 0) addCell(sum.cell, sumW, sum.low);
  if (sim && simW > 0) addCell(sim.cell, simW, sim.low);
  if (slot && slot.applied) addCell(slotCellMix(slot), SLOT_CELL_W, false);

  const oePick = pOe >= 0.5 ? '单' : '双';
  const bsPick = pBs >= 0.5 ? '大' : '小';
  const effOe = 0.5 + Math.abs(pOe - 0.5) * cal;
  const effBs = 0.5 + Math.abs(pBs - 0.5) * cal;
  const tiltOe = effOe - 0.5;
  const tiltBs = effBs - 0.5;

  const recent = recentCombo(data);
  const baseModel = dirEdge.comboModel({ oe: oePick, bs: bsPick, effOe, effBs }, recent);
  let q = baseModel.q;
  if (cw > 0) {
    const cellPost = {};
    let total = 0;
    for (const k of COMBO_KEYS) {
      cellPost[k] = STRUCT_W * COMBO_BASE[k] + (cellMix[k] / cw) * CELL_UNIT + recent[k] * RECENT_W;
      total += cellPost[k];
    }
    const mixed = {};
    for (const k of COMBO_KEYS) {
      cellPost[k] = cellPost[k] / (total || 1);
      mixed[k] = (1 - CELL_ALPHA) * baseModel.q[k] + CELL_ALPHA * cellPost[k];
    }
    q = mixed;
  }
  const model = dirEdge.packModel(q);
  const best = model.best;
  const confidence = best ? model.coverage : 50;
  const level = confidence >= 55.2 ? 'high' : confidence >= 53.2 ? 'mid' : 'low';

  // —— 走势诊断（只展示，不参与翻组） ——
  const oeSeq = data.map((d) => parity(d.sum));
  const bsSeq = data.map((d) => size(d.sum));
  const oeSt = streak(oeSeq);
  const bsSt = streak(bsSeq);
  const condOe = condSame(oeSeq, oeSt.len, 600);
  const condBs = condSame(bsSeq, bsSt.len, 600);
  const persOe = persistRate(oeSeq, 120);
  const persBs = persistRate(bsSeq, 120);
  const maxStreak = Math.max(oeSt.len, bsSt.len);
  const trendMode = maxStreak >= 3
    ? ((oeSt.len >= bsSt.len ? condOe : condBs) >= 0.52 ? '连开延续' : '连开反转')
    : (Math.max(persOe, persBs) >= 0.55 ? '震荡偏延续' : '均衡震荡');

  const fusion = {
    cal,
    weights: {
      base: BASE_W,
      pattern: pattern && pw > 0 ? pw : 0,
      slot: slot && slot.applied ? sw : 0,
      sum: sum && sumW > 0 ? sumW : 0,
      sim: sim && simW > 0 ? simW : 0,
    },
    oe: {
      pick: oePick,
      prob: r4(pOe),
      pct: r1(Math.max(pOe, 1 - pOe)),
      pattern: pattern && pw > 0
        ? { pick: pattern.oe.pick, prob: r4(pattern.oe.prob / 100), pct: pattern.oe.pct, weight: pw, low: patternLow }
        : null,
      slot: slot && slot.applied
        ? { pick: slot.oe.pick, prob: r4(slot.oe.prob), pct: slot.oe.pct, weight: sw, cal: sc, applied: slot.applied.oe }
        : null,
      sum: sum && sumW > 0
        ? { pick: sum.oe.pick, prob: sum.oe.prob, pct: sum.oe.pct, weight: sumW, n: sum.n, low: !!sum.low }
        : null,
      sim: sim && simW > 0
        ? { pick: sim.oe.pick, prob: sim.oe.prob, pct: sim.oe.pct, weight: simW, n: sim.topk, low: !!sim.low }
        : null,
    },
    bs: {
      pick: bsPick,
      prob: r4(pBs),
      pct: r1(Math.max(pBs, 1 - pBs)),
      pattern: pattern && pw > 0
        ? { pick: pattern.bs.pick, prob: r4(pattern.bs.prob / 100), pct: pattern.bs.pct, weight: pw, low: patternLow }
        : null,
      slot: slot && slot.applied
        ? { pick: slot.bs.pick, prob: r4(slot.bs.prob), pct: slot.bs.pct, weight: sw, cal: sc, applied: slot.applied.bs }
        : null,
      sum: sum && sumW > 0
        ? { pick: sum.bs.pick, prob: sum.bs.prob, pct: sum.bs.pct, weight: sumW, n: sum.n, low: !!sum.low }
        : null,
      sim: sim && simW > 0
        ? { pick: sim.bs.pick, prob: sim.bs.prob, pct: sim.bs.pct, weight: simW, n: sim.topk, low: !!sim.low }
        : null,
    },
    dg: {
      pick: best ? best.pick : null,
      cells: best ? best.cells.slice() : null,
      pct: best ? Math.round(confidence * 10) / 10 : null,
      cover: best ? best.cover : '',
      cellAlpha: CELL_ALPHA,
    },
    note: '中性底 + 同型 ' + (pattern && pw > 0 ? pw : 0) + ' 票 + 同时间 ' +
      (slot && slot.applied ? sw : 0) + ' 票（收缩 ' + sc + '）+ 和值后继 ' +
      (sum && sumW > 0 ? sumW : 0) + ' 票 + 相似段 ' + (sim && simW > 0 ? simW : 0) +
      ' 票共同决定方向；方向按 ' + cal + ' 校准后取四象后验前二，最终 oe/bs/dg 写入 predictions.db',
  };

  const compactOe = (m) => (m ? { pick: m.oe.pick, pct: m.oe.pct, prob: r4(m.oe.prob), n: m.n, low: !!m.low } : null);
  const compactBs = (m) => (m ? { pick: m.bs.pick, pct: m.bs.pct, prob: r4(m.bs.prob), n: m.n, low: !!m.low } : null);

  return {
    pattern,
    timeSlot: slot,
    sum,
    sim,
    fusion,
    trend: {
      mode: trendMode,
      trail: { n: 0, oe: null, bs: null, note: '已移除 28 方案池，不再计算滚动共识' },
      oe: { last: oeSt.last, len: oeSt.len, cond: r1(condOe), persist: r1(persOe), prob: r4(pOe) },
      bs: { last: bsSt.last, len: bsSt.len, cond: r1(condBs), persist: r1(persBs), prob: r4(pBs) },
    },
    consensus: {
      oe: {
        pick: oePick,
        pct: r1(Math.max(pOe, 1 - pOe)),
        prob: r4(pOe),
        tilt: r1(tiltOe),
        edge: tiltOe > 0.0025,
        matchers: {
          pattern: pattern ? { pick: pattern.oe.pick, pct: pattern.oe.pct, prob: r4(pattern.oe.prob / 100), low: patternLow } : null,
          slot: slot && slot.applied ? { pick: slot.oe.pick, pct: slot.oe.pct, prob: r4(slot.oe.prob), applied: true } : null,
          sum: compactOe(sum),
          sim: compactOe(sim),
        },
      },
      bs: {
        pick: bsPick,
        pct: r1(Math.max(pBs, 1 - pBs)),
        prob: r4(pBs),
        tilt: r1(tiltBs),
        edge: tiltBs > 0.0025,
        matchers: {
          pattern: pattern ? { pick: pattern.bs.pick, pct: pattern.bs.pct, prob: r4(pattern.bs.prob / 100), low: patternLow } : null,
          slot: slot && slot.applied ? { pick: slot.bs.pick, pct: slot.bs.pct, prob: r4(slot.bs.prob), applied: true } : null,
          sum: compactBs(sum),
          sim: compactBs(sim),
        },
      },
      dg: {
        pick: best ? best.pick : null,
        cells: best ? best.cells.slice() : null,
        cover: best ? best.cover : '',
        pct: best ? Math.round(confidence * 10) / 10 : null,
        structural: best ? model.structural : null,
        level,
        pairs: model.pairs.map((p) => ({
          pick: p.pick,
          cells: p.cells,
          pct: p.pct,
          cover: p.cover,
          selected: !!(best && p.pick === best.pick),
        })),
        prob: best ? Math.round(confidence * 10) / 10 : null,
        model: model.mode,
        mode: trendMode,
        combos: model.combos.map((c) => ({
          key: c.key,
          pct: c.pct,
          count: cw > 0 ? r1(cellMix[c.key] / cw) : null,
        })),
        pool: MATCHER_COUNT,
        edge: {
          oe: { pick: oePick, prob: r4(pOe), tilt: r1(tiltOe), applied: tiltOe > 0.0025 },
          bs: { pick: bsPick, prob: r4(pBs), tilt: r1(tiltBs), applied: tiltBs > 0.0025 },
          calib: { coef: cal, note: '四路方向票按 0.5 校准后取四象后验前二，不预设对角' },
          patternWeight: pw,
        },
      },
    },
    matchers: MATCHERS,
    pool: MATCHERS.map((m) => m.key),
  };
}

/* ---------------- 持久化 ---------------- */
let schemaReady = false;

function db() {
  const d = ledger.getDb();
  if (!schemaReady) {
    d.exec(
      'CREATE TABLE IF NOT EXISTS builtin (' +
      '  market TEXT NOT NULL,' +
      '  issue TEXT NOT NULL,' +
      '  scheme TEXT NOT NULL,' +
      '  pick TEXT, pct REAL, score REAL,' +
      '  settled INTEGER NOT NULL DEFAULT 0,' +
      '  sum INTEGER, actual TEXT, draw_time TEXT,' +
      '  hit INTEGER, settled_at INTEGER,' +
      '  backtest INTEGER NOT NULL DEFAULT 0,' +
      '  created_at INTEGER NOT NULL,' +
      '  updated_at INTEGER NOT NULL,' +
      '  PRIMARY KEY (market, issue, scheme)' +
      ')'
    );
    d.exec('CREATE INDEX IF NOT EXISTS idx_builtin_issue ON builtin (issue)');
    d.exec('CREATE INDEX IF NOT EXISTS idx_builtin_settled ON builtin (settled)');
    schemaReady = true;
  }
  return d;
}

function load() {
  const d = db();
  // 28 方案已移除：每次启动清掉可能的逐方案残留（旧进程/旧库），只保留 __all / __fuse 历史共识预测
  try {
    d.prepare("DELETE FROM builtin WHERE scheme NOT IN ('__all', '__fuse')").run();
  } catch (e) { /* ignore */ }
}

function metaGet(key) {
  try {
    const r = db().prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return r ? String(r.value) : '';
  } catch (e) { return ''; }
}

function metaSet(key, v) {
  try {
    db().prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(v));
  } catch (e) { /* ignore */ }
}

const UPSERT =
  'INSERT INTO builtin (market, issue, scheme, pick, pct, score, settled, created_at, updated_at, backtest) ' +
  'VALUES (?,?,?,?,?,?,0,?,?,?) ' +
  'ON CONFLICT(market, issue, scheme) DO UPDATE SET ' +
  '  updated_at = excluded.updated_at, pick = excluded.pick, pct = excluded.pct, score = excluded.score ' +
  'WHERE builtin.settled = 0';

function writeTarget(ev) {
  if (!ev || !ev.targetIssue) return;
  const d = db();
  const now = Date.now();
  const issue = String(ev.targetIssue);
  const up = d.prepare(UPSERT);
  d.exec('BEGIN');
  try {
    up.run('oe', issue, '__all', ev.consensus.oe.pick, ev.consensus.oe.pct, null, now, now, 0);
    up.run('bs', issue, '__all', ev.consensus.bs.pick, ev.consensus.bs.pct, null, now, now, 0);
    up.run('dg', issue, '__all', ev.consensus.dg.pick, ev.consensus.dg.pct, null, now, now, 0);
    // 综合融合的最终三路结果单独落一条 __fuse，便于在库里区分「融合输出」与按方案明细
    if (ev.fusion && ev.fusion.dg && ev.fusion.dg.pick) {
      up.run('oe', issue, '__fuse', ev.fusion.oe.pick, ev.fusion.oe.pct, null, now, now, 0);
      up.run('bs', issue, '__fuse', ev.fusion.bs.pick, ev.fusion.bs.pct, null, now, now, 0);
      up.run('dg', issue, '__fuse', ev.fusion.dg.pick, ev.fusion.dg.pct, null, now, now, 0);
    }
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (err) { /* ignore */ }
    throw e;
  }
  metaSet('builtin_updated', now);
}

function settle(drawMap) {
  const d = db();
  const rows = d.prepare('SELECT market, issue, scheme, pick FROM builtin WHERE settled = 0').all();
  if (!rows.length) return 0;
  const upd = d.prepare(
    'UPDATE builtin SET settled = 1, sum = ?, actual = ?, draw_time = ?, hit = ?, settled_at = ? ' +
    'WHERE market = ? AND issue = ? AND scheme = ?'
  );
  let n = 0;
  const now = Date.now();
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(r.issue);
      if (!draw || draw.sum == null) continue;
      const hit = r.market === 'dg' ? dabai.judgePair(r.pick, draw.sum) : dabai.judge(r.pick, draw.sum);
      const actual = r.market === 'dg' ? dabai.actualCombo(draw.sum) : (r.market === 'oe' ? parity(draw.sum) : size(draw.sum));
      upd.run(draw.sum, actual, draw.time || null, hit ? 1 : 0, now, r.market, r.issue, r.scheme);
      n++;
    }
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (err) { /* ignore */ }
    throw e;
  }
  return n;
}

/** 首次运行按新融合 walk-forward 补齐最近 30 期共识记录，避免后台 / 前端空白 */
function seedHistory(draws) {
  if (!draws || !draws.length) return;
  if (metaGet('builtin_seed_v1')) return;
  const d = db();
  const has = Number(d.prepare("SELECT COUNT(*) AS n FROM builtin WHERE scheme = '__all'").get().n) || 0;
  if (has > 0) { metaSet('builtin_seed_v1', Date.now()); return; }

  const start = Math.max(80, draws.length - BACKTEST_ISSUES - 1);
  if (start >= draws.length) return;
  const ins = d.prepare(
    'INSERT OR IGNORE INTO builtin ' +
    '(market, issue, scheme, pick, pct, score, settled, sum, actual, draw_time, hit, settled_at, backtest, created_at, updated_at) ' +
    'VALUES (?,?,?,?,?,?,1,?,?,?,?,?,1,?,?)'
  );
  const now = Date.now();
  d.exec('BEGIN');
  try {
    for (let k = start + 1; k < draws.length; k++) {
      const prefix = draws.slice(0, k);
      const draw = draws[k];
      let ev;
      try { ev = evaluateFusion(prefix); } catch (e) { continue; }
      const c = ev.consensus;
      if (!c.dg.pick) continue;
      const issue = String(draw.issue);
      const combo = draw.combo || (size(draw.sum) + parity(draw.sum));
      const oeHit = c.oe.pick === parity(draw.sum) ? 1 : 0;
      const bsHit = c.bs.pick === size(draw.sum) ? 1 : 0;
      const dgHit = c.dg.cells && c.dg.cells.indexOf(combo) >= 0 ? 1 : 0;
      ins.run('oe', issue, '__all', c.oe.pick, c.oe.pct, null, draw.sum, parity(draw.sum), draw.time || null, oeHit, now, now, now);
      ins.run('bs', issue, '__all', c.bs.pick, c.bs.pct, null, draw.sum, size(draw.sum), draw.time || null, bsHit, now, now, now);
      ins.run('dg', issue, '__all', c.dg.pick, c.dg.pct, null, draw.sum, combo, draw.time || null, dgHit, now, now, now);
    }
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (err) { /* ignore */ }
    return;
  }
  metaSet('builtin_seed_v1', now);
  metaSet('builtin_updated', now);
}

function prune() {
  const d = db();
  for (const key of ['oe', 'bs', 'dg']) {
    try {
      d.prepare(
        'DELETE FROM builtin WHERE market = ? AND issue NOT IN (' +
        '  SELECT issue FROM builtin WHERE market = ? GROUP BY issue ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?' +
        ')'
      ).run(key, key, KEEP_ISSUES);
    } catch (e) { /* ignore */ }
  }
}

/** 按期限合并三路 __all 快照与复核结果（前端历史 / 复制、后台记录共用） */
function records(limit) {
  try {
    const n = Math.max(1, Math.min(100, Number(limit) || 12));
    const d = db();
    const issues = d.prepare(
      "SELECT issue, MAX(settled) AS settled FROM builtin WHERE scheme = '__all' " +
      'GROUP BY issue ORDER BY MAX(settled) ASC, CAST(issue AS INTEGER) DESC LIMIT ?'
    ).all(n).map((x) => String(x.issue));
    if (!issues.length) return [];
    const ph = issues.map(() => '?').join(',');
    const raw = d.prepare(
      "SELECT * FROM builtin WHERE scheme = '__all' AND issue IN (" + ph + ')'
    ).all(...issues);
    const grp = new Map();
    for (const r of raw) {
      let g = grp.get(String(r.issue));
      if (!g) { g = { issue: String(r.issue), markets: {} }; grp.set(g.issue, g); }
      g.markets[r.market] = {
        pick: r.pick,
        pct: r.pct,
        settled: !!r.settled,
        hit: r.hit == null ? null : r.hit === 1,
        sum: r.sum,
        actual: r.actual,
        at: r.updated_at,
        settledAt: r.settled_at,
        backtest: r.backtest === 1,
      };
    }
    return issues.map((issue) => {
      const g = grp.get(issue) || { issue, markets: {} };
      const dg = g.markets.dg || {};
      const oe = g.markets.oe || {};
      const bs = g.markets.bs || {};
      const at = Math.max(dg.at || 0, oe.at || 0, bs.at || 0) || null;
      return {
        issue,
        pick: dg.pick,
        pct: dg.pct,
        settled: !!dg.settled,
        hit: dg.hit == null ? null : dg.hit,
        sum: dg.sum == null ? null : dg.sum,
        actual: dg.actual || null,
        at,
        backtest: dg.backtest === true,
        markets: g.markets,
      };
    });
  } catch (e) { return []; }
}

function summary() {
  let rows = [];
  try {
    rows = db().prepare(
      "SELECT issue, hit, settled_at, backtest FROM builtin WHERE market = 'dg' AND scheme = '__all' AND settled = 1 " +
      'ORDER BY CAST(issue AS INTEGER) ASC'
    ).all();
  } catch (e) { rows = []; }
  const total = rows.length;
  const hits = rows.filter((r) => r.hit === 1).length;
  let maxHit = 0, maxMiss = 0, dir = null, len = 0, maxHitIssue = null, maxMissIssue = null;
  for (const r of rows) {
    const h = r.hit === 1;
    if (h === dir) len++;
    else { dir = h; len = 1; }
    if (h && len > maxHit) { maxHit = len; maxHitIssue = r.issue; }
    if (!h && len > maxMiss) { maxMiss = len; maxMissIssue = r.issue; }
  }
  const recent = rows.slice(-30);
  const recentHits = recent.filter((r) => r.hit === 1).length;
  const lastRow = rows[rows.length - 1];
  const backtest = rows.filter((r) => r.backtest === 1).length;
  return {
    total,
    settled: total,
    hits,
    hitRate: total ? Math.round((hits / total) * 1000) / 10 : null,
    recent: recent.length,
    recentHitRate: recent.length ? Math.round((recentHits / recent.length) * 1000) / 10 : null,
    streak: lastRow ? { dir: lastRow.hit === 1 ? 'hit' : 'miss', len } : { dir: null, len: 0 },
    bestHit: maxHit,
    bestHitIssue: maxHitIssue,
    bestMiss: maxMiss,
    bestMissIssue: maxMissIssue,
    backtest,
    live: total - backtest,
  };
}

function compare(upstream, ev) {
  if (!upstream || !upstream.consensus || !upstream.consensus.pick || !ev.consensus.dg.pick) return null;
  // 上游组合算法尚未发布时，dual 的推荐只是结构底，不能当作上游共识来比较
  if (upstream.consensus.mode === 'base' || upstream.consensus.ready === 0) return null;
  const a = String(upstream.consensus.pick).split('+');
  const b = ev.consensus.dg.cells || String(ev.consensus.dg.pick).split('+');
  const inter = a.filter((x) => b.indexOf(x) >= 0);
  const state = inter.length === 2 ? 'same' : inter.length === 1 ? 'overlap' : 'conflict';
  return {
    state,
    upstream: upstream.consensus.pick,
    builtin: ev.consensus.dg.pick,
    text: state === 'same' ? '上游双组与内置共识一致' :
      state === 'overlap' ? '上游双组与内置共识有 1 组重叠' : '上游双组与内置共识冲突',
  };
}

let evalCache = { key: '', ev: null };

function evaluateCached(draws) {
  const key = (draws.length ? draws[draws.length - 1].issue : '') + '|' + draws.length;
  if (evalCache.ev && evalCache.key === key) return evalCache.ev;
  const ev = evaluateFusion(draws);
  evalCache = { key, ev };
  return ev;
}

let payCache = { key: '', at: 0, val: null };

function payload(draws, upstream, limit) {
  const latest = draws.length ? draws[draws.length - 1] : null;
  const upPick = upstream && upstream.consensus ? String(upstream.consensus.pick || '') : '';
  const key = (latest ? latest.issue : '') + '|' + draws.length + '|' + (limit || 10) + '|' + upPick;
  if (payCache.val && payCache.key === key && Date.now() - payCache.at < 15000) return payCache.val;

  const ev = evaluateCached(draws);
  const targetIssue = latest ? String(Number(latest.issue) + 1) : null;
  const drawMap = new Map();
  draws.forEach((d) => drawMap.set(d.issue, d));

  try { settle(drawMap); } catch (e) { console.error('[builtin] 结算失败：' + e.message); }
  try { seedHistory(draws); } catch (e) { console.error('[builtin] 回测写入失败：' + e.message); }
  const withTarget = Object.assign({ targetIssue }, ev);
  try { writeTarget(withTarget); } catch (e) { console.error('[builtin] 写入失败：' + e.message); }
  try { prune(); } catch (e) { /* ignore */ }

  const out = {
    ok: true,
    targetIssue,
    latestIssue: latest ? latest.issue : null,
    trend: ev.trend,
    pattern: ev.pattern,
    timeSlot: ev.timeSlot,
    sum: ev.sum,
    sim: ev.sim,
    fusion: ev.fusion,
    consensus: ev.consensus,
    matchers: ev.matchers,
    pool: ev.pool,
    compare: compare(upstream, withTarget),
    recent: records(limit || 10),
    summary: summary(),
    updated: Date.now(),
  };
  payCache = { key, at: Date.now(), val: out };
  return out;
}

/* ---------------- 后台 ---------------- */
function adminStats() {
  const s = summary();
  return Object.assign({ pool: MATCHER_COUNT, matchers: MATCHERS }, s);
}

function adminPage(draws, q) {
  q = q || {};
  const limit = Math.max(1, Math.min(100, Number(q.limit) || 20));
  const offset = Math.max(0, Number(q.offset) || 0);
  let rows = [];
  let total = 0;
  try {
    total = Number(db().prepare(
      "SELECT COUNT(DISTINCT issue) AS n FROM builtin WHERE scheme = '__all'"
    ).get().n) || 0;
    // 按期合并三路（大小 / 单双 / 双组）的赛前快照与复核结果
    const issues = db().prepare(
      "SELECT issue, MAX(settled) AS settled FROM builtin WHERE scheme = '__all' " +
      'GROUP BY issue ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
    ).all(limit, offset).map((x) => String(x.issue));
    if (issues.length) {
      const ph = issues.map(() => '?').join(',');
      const raw = db().prepare(
        "SELECT * FROM builtin WHERE scheme = '__all' AND issue IN (" + ph + ')'
      ).all(...issues);
      const grp = new Map();
      for (const r of raw) {
        let g = grp.get(String(r.issue));
        if (!g) { g = { issue: String(r.issue), markets: {} }; grp.set(g.issue, g); }
        g.markets[r.market] = {
          pick: r.pick,
          pct: r.pct,
          settled: !!r.settled,
          hit: r.hit == null ? null : r.hit === 1,
          sum: r.sum,
          actual: r.actual,
          at: r.updated_at,
          settledAt: r.settled_at,
          backtest: r.backtest === 1,
        };
      }
      rows = issues.map((issue) => {
        const g = grp.get(issue) || { issue, markets: {} };
        const dg = g.markets.dg || {};
        return {
          issue,
          settled: !!dg.settled,
          sum: dg.sum == null ? null : dg.sum,
          actual: dg.actual || null,
          at: dg.at || null,
          settledAt: dg.settledAt || null,
          backtest: dg.backtest === true,
          markets: g.markets,
        };
      });
    }
  } catch (e) { /* ignore */ }
  return {
    ok: true,
    stats: adminStats(),
    trend: evaluateCached(draws).trend,
    pattern: evaluateCached(draws).pattern,
    timeSlot: evaluateCached(draws).timeSlot,
    sum: evaluateCached(draws).sum,
    sim: evaluateCached(draws).sim,
    fusion: evaluateCached(draws).fusion,
    matchers: MATCHERS,
    records: rows,
    total,
    limit,
    offset,
    targetIssue: draws.length ? String(Number(draws[draws.length - 1].issue) + 1) : null,
    latestIssue: draws.length ? draws[draws.length - 1].issue : null,
  };
}

function clear() {
  const d = db();
  let n = 0;
  try { n = Number(d.prepare('DELETE FROM builtin').run().changes) || 0; } catch (e) { n = 0; }
  metaSet('builtin_seed_v1', '');
  metaSet('builtin_updated', Date.now());
  payCache = { key: '', at: 0, val: null };
  try { d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
  return n;
}

module.exports = {
  load, payload, adminPage, adminStats, clear, records, summary,
  MATCHERS, COMBO_KEYS, COMBO_BASE,
  // 供离线回测/单测调用，不参与运行时逻辑
  evaluate: evaluateFusion,
};

'use strict';
/**
 * 影子实验室（shadow lab）——本地自建候选赛道，0 权重，只记录、复核、展示。
 *
 * 目的：新信号想法（同型/时段、杀组排除双组）先以影子形式逐期入账，
 * 开奖后自动复核；达到预注册门槛（≥300 期且相对基线显著）再考虑并入投票。
 * 影子记录不参与单双/大小/双组的任何推荐，也不影响模拟投注。
 *
 * 当前三组（九个记录口径）：
 *   - review_oe 同型+时段复核（单双）：patternMatch 0.6 + timeSlot 0.4（时段样本不足时只用同型）；
 *   - review_bs 同上（大小）；
 *   - review_dg 同上（双组）：同型四象 0.6 + 时段四格众数 0.4 合成后取覆盖最高两组，
 *     基线按对角结构底约 53.3%；时段取样为同刻前后各 3 期 + 同刻 1 期；
 *   - kill_ex   杀组排除双组：按全算法连中/连错状态标定杀中率做四格后验，排除最低两格，
 *               记录补集双组，0 权重参考；
 *   - kill_oe / kill_bs  杀组参考方向：同一后验边缘化出的单双/大小方向，逐期记录复核；
 *   - digit_oe / digit_bs / digit_dg  位置模型 45 路：第一/二/三位与两组和的当前状态
 *     查历史同状态下期和值分布，按各模型近 60 帧命中率动态加权，输出单双/大小/双组。
 *
 * 口径约束：只记录系统在目标期开奖前实时生成的影子推荐，不做事后补录；
 * 表 shadow_log / shadow_meta 与主账本、__rhythm 完全分离，存放在同一 predictions.db。
 */
const predictionLog = require('./predictionLog');
const dabai = require('./dabai');
const patternMatch = require('./patternMatch');
const timeSlot = require('./timeSlot');
const digitModels = require('./digitModels');

const MAX_RECORDS = 1200;
const REVIEW_W = { pattern: 0.6, slot: 0.4 };

const TRACKS = {
  review_oe: { key: 'review_oe', group: 'review', name: '同型·时段复核', sub: '单双', kind: 'oe', baseline: '50%' },
  review_bs: { key: 'review_bs', group: 'review', name: '同型·时段复核', sub: '大小', kind: 'bs', baseline: '50%' },
  review_dg: { key: 'review_dg', group: 'review', name: '同型·时段复核', sub: '双组', kind: 'combo', baseline: '53.3%' },
  kill_ex: { key: 'kill_ex', group: 'kill', name: '杀组排除双组', sub: '补集双组 · 状态标定', kind: 'combo', baseline: '50%' },
  kill_oe: { key: 'kill_oe', group: 'kill', name: '杀组参考方向', sub: '单双 · 状态标定', kind: 'oe', baseline: '50%' },
  kill_bs: { key: 'kill_bs', group: 'kill', name: '杀组参考方向', sub: '大小 · 状态标定', kind: 'bs', baseline: '50%' },
  digit_oe: { key: 'digit_oe', group: 'digit', name: '位置模型 45 路', sub: '单双 · 近期命中率加权', kind: 'oe', baseline: '50%' },
  digit_bs: { key: 'digit_bs', group: 'digit', name: '位置模型 45 路', sub: '大小 · 近期命中率加权', kind: 'bs', baseline: '50%' },
  digit_dg: { key: 'digit_dg', group: 'digit', name: '位置模型 45 路', sub: '双组 · 近期命中率加权', kind: 'combo', baseline: '53.3%' },
};
const TRACK_KEYS = [
  'review_oe', 'review_bs', 'review_dg',
  'kill_ex', 'kill_oe', 'kill_bs',
  'digit_oe', 'digit_bs', 'digit_dg',
];
const GROUPS = [
  { key: 'review', name: '同型 · 时段复核', tracks: ['review_oe', 'review_bs', 'review_dg'] },
  { key: 'kill', name: '杀组 · 排除双组与参考方向（状态标定）', tracks: ['kill_ex', 'kill_oe', 'kill_bs'] },
  { key: 'digit', name: '位置模型 · 第一/二/三位与两位和（45 路动态加权）', tracks: ['digit_oe', 'digit_bs', 'digit_dg'] },
];

let ready = false;

function getDb() {
  const d = predictionLog.getDb();
  if (ready) return d;
  d.exec(
    'CREATE TABLE IF NOT EXISTS shadow_log (' +
    '  track TEXT NOT NULL,' +
    '  issue TEXT NOT NULL,' +
    '  created_at INTEGER NOT NULL,' +
    '  updated_at INTEGER NOT NULL,' +
    '  pick TEXT NOT NULL,' +
    '  detail TEXT,' +
    '  settled INTEGER NOT NULL DEFAULT 0,' +
    '  sum INTEGER, actual TEXT, draw_time TEXT,' +
    '  hit INTEGER, settled_at INTEGER,' +
    '  streak_dir TEXT, streak_len INTEGER,' +
    '  PRIMARY KEY (track, issue)' +
    ')'
  );
  d.exec('CREATE INDEX IF NOT EXISTS idx_shadow_issue ON shadow_log (issue)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_shadow_settled ON shadow_log (settled)');
  d.exec('CREATE TABLE IF NOT EXISTS shadow_meta (key TEXT PRIMARY KEY, value TEXT)');
  // 旧库补连势列；补列后按已复核序列回填（settled 行为截至该期，pending 行为预测时）
  const cols = d.prepare('PRAGMA table_info(shadow_log)').all().map((c) => c.name);
  let added = false;
  if (cols.indexOf('streak_dir') < 0) {
    d.exec('ALTER TABLE shadow_log ADD COLUMN streak_dir TEXT');
    added = true;
  }
  if (cols.indexOf('streak_len') < 0) {
    d.exec('ALTER TABLE shadow_log ADD COLUMN streak_len INTEGER');
    added = true;
  }
  ready = true;
  if (added) {
    for (const t of TRACK_KEYS) {
      try { refreshStreaks(t, d); } catch (e) { /* 单赛道失败不影响启动 */ }
    }
  }
  return d;
}

function touch(ts) {
  getDb().prepare(
    "INSERT INTO shadow_meta (key, value) VALUES ('updated', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(String(ts || Date.now()));
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

/** 当前连势（只统计已复核行，供新入账的 pending 行记录预测时状态） */
function currentRun(track) {
  const d = getDb();
  const rows = d.prepare(
    'SELECT hit FROM shadow_log WHERE track = ? AND settled = 1 ORDER BY CAST(issue AS INTEGER) ASC'
  ).all(track);
  let dir = null;
  let len = 0;
  for (const r of rows) {
    const h = r.hit === 1;
    if (dir === h) len += 1;
    else { dir = h; len = 1; }
  }
  return { dir: dir == null ? null : (dir ? 'hit' : 'miss'), len };
}

/**
 * 按 issue 升序重算连势：
 *   - settled 行写入「截至该期开奖后」的连中/连错；
 *   - pending 行写入「预测时」的当前连势（不含未开奖期）。
 * 旧库补列后与清空赛道后调用，保证表内数字与保留记录一致。
 */
function refreshStreaks(track, db) {
  const d = db || getDb();
  const rows = d.prepare(
    'SELECT issue, settled, hit FROM shadow_log WHERE track = ? ORDER BY CAST(issue AS INTEGER) ASC'
  ).all(track);
  if (!rows.length) return;
  const upd = d.prepare(
    'UPDATE shadow_log SET streak_dir = ?, streak_len = ? WHERE track = ? AND issue = ?'
  );
  let dir = null;
  let len = 0;
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      if (r.settled) {
        const h = r.hit === 1;
        if (dir === h) len += 1;
        else { dir = h; len = 1; }
      }
      upd.run(dir == null ? null : (dir ? 'hit' : 'miss'), len, track, r.issue);
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

/* ---------------- 候选模型 ---------------- */

/** 同型 + 时段：把两路方向概率按 0.6/0.4 混合（时段样本不足时只用同型） */
function reviewPicks(asc) {
  let pattern = null;
  let slot = null;
  try { pattern = patternMatch.predict(asc); } catch (e) { pattern = null; }
  try { slot = timeSlot.predictNeighbors(asc); } catch (e) { slot = null; }
  if (!pattern) return null;
  const useSlot = !!(slot && !slot.low && slot.n > 0);
  const slotDetail = (s) => (s ? { pick: s.pick, pct: s.pct, n: slot.n, days: slot.dayN } : null);
  const mix = (key) => {
    const pp = Number(pattern[key].prob); // 0–100
    if (!useSlot) return { prob: pp, pattern: pattern[key], slot: null };
    const sp = Number(slot[key].prob) * 100; // 0–100
    return {
      prob: pp * REVIEW_W.pattern + sp * REVIEW_W.slot,
      pattern: pattern[key],
      slot: slot[key],
    };
  };
  const oe = mix('oe');
  const bs = mix('bs');
  let dg = null;
  if (pattern.pair && pattern.cells) {
    const cellKeys = Object.keys(pattern.cells);
    if (useSlot && slot.cellShare) {
      const blend = {};
      for (const c of cellKeys) {
        blend[c] = REVIEW_W.pattern * (pattern.cells[c] || 0) + REVIEW_W.slot * (slot.cellShare[c] || 0);
      }
      const cells = cellKeys.slice().sort((a, b) => blend[b] - blend[a]).slice(0, 2)
        .sort((a, b) => cellKeys.indexOf(a) - cellKeys.indexOf(b));
      dg = {
        pick: cells.join('+'),
        cells,
        detail: {
          pattern: pattern.pair,
          slot: slot.pair,
          slotPct: slot.pairs && slot.pairs[0] ? slot.pairs[0].pct : null,
          slotN: slot.n,
          slotDays: slot.dayN,
          k: pattern.k,
          w: REVIEW_W,
          coverPct: Math.round((blend[cells[0]] + blend[cells[1]]) * 1000) / 10,
          blend: cellKeys.slice().sort((a, b) => blend[b] - blend[a])
            .map((c) => ({ cell: c, p: Math.round(blend[c] * 1000) / 10 })),
        },
      };
    } else {
      dg = {
        pick: pattern.pair,
        cells: String(pattern.pair).split('+'),
        detail: { pattern: pattern.pair, slot: null, k: pattern.k, w: { pattern: 1, slot: 0 } },
      };
    }
  }
  return {
    oe: {
      pick: oe.prob >= 50 ? '单' : '双',
      detail: {
        p: Math.round(oe.prob * 10) / 10,
        pattern: oe.pattern ? { pick: oe.pattern.pick, pct: oe.pattern.pct } : null,
        slot: slotDetail(oe.slot),
        w: useSlot ? REVIEW_W : { pattern: 1, slot: 0 },
      },
    },
    bs: {
      pick: bs.prob >= 50 ? '大' : '小',
      detail: {
        p: Math.round(bs.prob * 10) / 10,
        pattern: bs.pattern ? { pick: bs.pattern.pick, pct: bs.pattern.pct } : null,
        slot: slotDetail(bs.slot),
        w: useSlot ? REVIEW_W : { pattern: 1, slot: 0 },
      },
    },
    dg,
  };
}

let digitCache = { key: '', value: null };

/** 45 路位置模型：同一段开奖在三条赛道间复用一次合成结果 */
function digitPicks(asc) {
  const n = asc.length;
  const last = asc[n - 1];
  const key = n + '|' + (last && last.issue ? last.issue : '');
  if (digitCache.key === key) return digitCache.value;
  let v = null;
  try { v = digitModels.predict(asc); } catch (e) { v = null; }
  digitCache = { key, value: v };
  return v;
}

function digitTop(dp) {
  return (dp.top || []).slice(0, 3).map((x) => ({ n: x.name, w: x.wOe, a: x.accOe }));
}

function candidateOf(track, asc) {
  if (track === 'digit_oe' || track === 'digit_bs' || track === 'digit_dg') {
    const dp = digitPicks(asc);
    if (!dp) return null;
    if (track === 'digit_oe') {
      return {
        pick: dp.oe.pick,
        detail: { p: dp.oe.pct, active: dp.oe.active, votes: dp.oe.votes, models: dp.models, top: digitTop(dp) },
      };
    }
    if (track === 'digit_bs') {
      return {
        pick: dp.bs.pick,
        detail: { p: dp.bs.pct, active: dp.bs.active, votes: dp.bs.votes, models: dp.models, top: digitTop(dp) },
      };
    }
    return {
      pick: dp.dg.pick,
      detail: {
        p: dp.dg.pct, active: dp.dg.active, cells: dp.dg.cells, dist: dp.dg.cellsPct, models: dp.models,
      },
    };
  }
  const rv = reviewPicks(asc);
  if (!rv) return null;
  if (track === 'review_oe') return rv.oe;
  if (track === 'review_bs') return rv.bs;
  if (track === 'review_dg') return rv.dg;
  return null;
}

/* ---------------- 入账 / 复核 ---------------- */

/**
 * 和值/马尔可夫两赛道已从实验室移除（保留历史行），
 * 旧未复核行仍需能正常结算，这里给它们留和值类判定。
 */
const LEGACY_KINDS = { sum5: 'sum', markov: 'sum' };

function kindOf(track) {
  if (TRACKS[track]) return TRACKS[track].kind;
  return LEGACY_KINDS[track] || null;
}

function actualText(track, sum) {
  if (sum == null) return null;
  const kind = kindOf(track);
  if (kind === 'sum') return String(sum);
  if (kind === 'oe') return sum % 2 ? '单' : '双';
  if (kind === 'bs') return sum >= 14 ? '大' : '小';
  return dabai.actualCombo(sum);
}

function judge(track, pick, sum) {
  const kind = kindOf(track);
  if (kind === 'sum') {
    const set = String(pick).split(',').map((x) => Number(x));
    return set.indexOf(Number(sum)) >= 0;
  }
  if (kind === 'oe') return pick === (sum % 2 ? '单' : '双');
  if (kind === 'bs') return pick === (sum >= 14 ? '大' : '小');
  const cells = String(pick).split('+');
  return cells.indexOf(dabai.actualCombo(sum)) >= 0;
}

function settle(drawMap) {
  if (!drawMap || !drawMap.size) return [];
  const d = getDb();
  const rows = d.prepare('SELECT track, issue, pick FROM shadow_log WHERE settled = 0').all();
  if (!rows.length) return [];
  const upd = d.prepare(
    'UPDATE shadow_log SET settled = 1, sum = ?, actual = ?, draw_time = ?, hit = ?, settled_at = ? ' +
    'WHERE track = ? AND issue = ?'
  );
  const newly = [];
  const touched = new Set();
  let last = 0;
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(r.issue);
      if (!draw || draw.sum == null) continue;
      last = Date.now();
      const hit = judge(r.track, r.pick, draw.sum) ? 1 : 0;
      upd.run(draw.sum, actualText(r.track, draw.sum), draw.time || null, hit, last, r.track, r.issue);
      newly.push({ track: r.track, issue: String(r.issue), pick: r.pick, hit: !!hit });
      touched.add(r.track);
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  if (newly.length) {
    for (const t of touched) {
      try { refreshStreaks(t); } catch (e) { console.error('[shadow] 连势回填失败 ' + t + '：' + e.message); }
    }
    touch(last);
  }
  return newly;
}

function record(track, issue, pick, detail) {
  const d = getDb();
  const now = Date.now();
  const run = currentRun(track);
  d.prepare(
    'INSERT INTO shadow_log (track, issue, created_at, updated_at, pick, detail, settled, streak_dir, streak_len) ' +
    'VALUES (?,?,?,?,?,?,0,?,?) ' +
    'ON CONFLICT(track, issue) DO UPDATE SET ' +
    '  updated_at = excluded.updated_at, pick = excluded.pick, detail = excluded.detail, ' +
    '  streak_dir = excluded.streak_dir, streak_len = excluded.streak_len ' +
    'WHERE shadow_log.settled = 0'
  ).run(track, String(issue), now, now, pick, detail ? JSON.stringify(detail) : null, run.dir, run.len);
  touch(now);
}

/**
 * 每期刷新调用：先复核往期，再记录目标期的影子推荐。
 * asc 为升序开奖数组（旧→新），drawMap 同期号 → 开奖记录。
 */
function sync(drawMap, asc, latestIssue, targetIssue, extra) {
  const settled = settle(drawMap);
  if (!latestIssue || !targetIssue || !Array.isArray(asc) || !asc.length) {
    prune();
    return settled;
  }
  for (const track of TRACK_KEYS) {
    try {
      const c = extra && extra[track] ? extra[track] : candidateOf(track, asc);
      if (!c || !c.pick) continue;
      record(track, targetIssue, c.pick, c.detail);
    } catch (e) { /* 单个赛道失败不影响其他 */ }
  }
  prune();
  return settled;
}

/**
 * 追加赛道入账：候选由调用方算好（如面板融合链路的杀组排除双组），
 * 只做复核 + 记录，不影响既有候选；未开奖前刷新为最后快照。
 */
function syncExtra(drawMap, targetIssue, extra) {
  const settled = settle(drawMap);
  if (!targetIssue || !extra) { prune(); return settled; }
  for (const track of Object.keys(extra)) {
    if (TRACK_KEYS.indexOf(track) < 0) continue;
    const c = extra[track];
    if (!c || !c.pick) continue;
    try { record(track, targetIssue, c.pick, c.detail); } catch (e) { /* ignore */ }
  }
  prune();
  return settled;
}

function prune() {
  const d = getDb();
  const del = d.prepare(
    'DELETE FROM shadow_log WHERE track = ? AND issue NOT IN (' +
    '  SELECT issue FROM shadow_log WHERE track = ? ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?' +
    ')'
  );
  for (const track of TRACK_KEYS) {
    try { del.run(track, track, MAX_RECORDS); } catch (e) { /* ignore */ }
  }
}

/* ---------------- 统计 / 展示 ---------------- */

function summaryOf(track) {
  const d = getDb();
  const t = d.prepare(
    'SELECT COUNT(*) AS total, COALESCE(SUM(settled), 0) AS settled, ' +
    'COALESCE(SUM(CASE WHEN settled = 1 AND hit = 1 THEN 1 ELSE 0 END), 0) AS hits ' +
    'FROM shadow_log WHERE track = ?'
  ).get(track);
  const total = Number(t.total) || 0;
  const settled = Number(t.settled) || 0;
  const hits = Number(t.hits) || 0;
  const asc = d.prepare(
    'SELECT hit FROM shadow_log WHERE track = ? AND settled = 1 ' +
    'ORDER BY CAST(issue AS INTEGER) ASC'
  ).all(track).map((r) => r.hit === 1);
  const last30 = asc.slice(-30);
  const recentHits = last30.filter(Boolean).length;
  let dir = null;
  let len = 0;
  for (let i = asc.length - 1; i >= 0; i--) {
    if (dir == null) { dir = asc[i]; len = 1; }
    else if (asc[i] === dir) len++;
    else break;
  }
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    name: TRACKS[track].name,
    sub: TRACKS[track].sub,
    baseline: TRACKS[track].baseline,
    total,
    settled,
    hits,
    hitRate: pct(hits, settled),
    recent: last30.length,
    recentHits,
    recentHitRate: pct(recentHits, last30.length),
    streak: { dir: dir == null ? null : (dir ? 'hit' : 'miss'), len },
    pending: total - settled,
  };
}

function recordOut(r) {
  let detail = null;
  if (r.detail) {
    try { detail = JSON.parse(r.detail); } catch (e) { detail = null; }
  }
  return {
    issue: String(r.issue),
    at: fmtTime(r.updated_at || r.created_at),
    pick: r.pick,
    detail,
    settled: !!r.settled,
    sum: r.settled ? r.sum : null,
    actual: r.settled ? r.actual : null,
    drawTime: r.settled ? r.draw_time : null,
    hit: r.settled && r.hit != null ? !!r.hit : null,
    streak: { dir: r.streak_dir || null, len: Number(r.streak_len) || 0 },
  };
}

function recent(track, limit = 6) {
  const d = getDb();
  const n = Math.max(1, Math.min(30, Number(limit) || 6));
  return d.prepare(
    'SELECT * FROM shadow_log WHERE track = ? ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
  ).all(track, n).map(recordOut);
}

function payload(limit = 6) {
  const d = getDb();
  const m = d.prepare("SELECT value FROM shadow_meta WHERE key = 'updated'").get();
  const out = {
    ok: true,
    updated: fmtTime(m ? Number(m.value) : 0),
    groups: GROUPS.map((g) => ({
      key: g.key,
      name: g.name,
      tracks: g.tracks.map((k) => ({
        key: k,
        ...summaryOf(k),
        // 注意：summaryOf 的 recent 是近 30 期样本数，这里另用 chips 下发最近几条记录
        chips: recent(k, limit),
      })),
    })),
  };
  return out;
}

function history(q = {}) {
  const d = getDb();
  const track = TRACK_KEYS.indexOf(q.track) >= 0 ? q.track : 'review_oe';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(50, Math.max(10, parseInt(q.limit || '20', 10) || 20));
  const where = ['track = ?'];
  const args = [track];
  if (q.result === 'hit') where.push('settled = 1 AND hit = 1');
  else if (q.result === 'miss') where.push('settled = 1 AND hit = 0');
  else if (q.result === 'pending') where.push('settled = 0');
  const w = ' WHERE ' + where.join(' AND ');
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM shadow_log' + w).get(...args).n) || 0;
  const rows = d.prepare(
    'SELECT * FROM shadow_log' + w + ' ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
  ).all(...args, limit, (page - 1) * limit).map(recordOut);
  return {
    track,
    name: TRACKS[track].name,
    sub: TRACKS[track].sub,
    baseline: TRACKS[track].baseline,
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    rows,
    summary: summaryOf(track),
  };
}

function adminStats() {
  const out = { total: 0, settled: 0, hits: 0, pending: 0, tracks: {} };
  for (const k of TRACK_KEYS) {
    const s = summaryOf(k);
    out.tracks[k] = s;
    out.total += s.total;
    out.settled += s.settled;
    out.hits += s.hits;
  }
  out.pending = out.total - out.settled;
  out.hitRate = out.settled ? Math.round((out.hits / out.settled) * 1000) / 10 : null;
  return out;
}

function clearLogs(trackKey) {
  const d = getDb();
  let n = 0;
  if (TRACK_KEYS.indexOf(trackKey) >= 0) {
    n = Number(d.prepare('DELETE FROM shadow_log WHERE track = ?').run(trackKey).changes) || 0;
  } else {
    n = Number(d.prepare('DELETE FROM shadow_log').run().changes) || 0;
  }
  // 删行后剩余记录的连势需要按新序列重算（单赛道清空时尤其明显）
  for (const t of TRACK_KEYS) {
    try { refreshStreaks(t, d); } catch (e) { console.error('[shadow] 连势回填失败 ' + t + '：' + e.message); }
  }
  touch(Date.now());
  return n;
}

function load() {
  getDb();
}

module.exports = {
  load,
  sync,
  syncExtra,
  settle,
  payload,
  history,
  recent,
  summaryOf,
  adminStats,
  clearLogs,
  getDb,
  TRACKS,
  TRACK_KEYS,
};

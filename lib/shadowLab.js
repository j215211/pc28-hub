'use strict';
/**
 * 影子实验室（shadow lab）——本地自建候选赛道，0 权重，只记录、复核、展示。
 *
 * 目的：新信号想法（和值、马尔可夫、同型/时段）先以影子形式逐期入账，
 * 开奖后自动复核；达到预注册门槛（≥300 期且相对基线显著）再考虑并入投票。
 * 影子记录不参与单双/大小/双组的任何推荐，也不影响模拟投注。
 *
 * 当前三路（五个记录口径）：
 *   - sum5      和值分布：固定取理论概率最高的 5 个和值（11–15），基线 36.5%；
 *   - markov    马尔可夫：28 状态和值转移（近 1500 个转移，Laplace 平滑），按当前和值取行，top5 和值；
 *   - review_oe 同型+时段复核（单双）：patternMatch 0.6 + timeSlot 0.4（时段样本不足时只用同型）；
 *   - review_bs 同上（大小）；
 *   - review_dg 同上（双组）：取同型四象覆盖最高的两组，基线按对角结构底约 53.3%。
 *
 * 口径约束：只记录系统在目标期开奖前实时生成的影子推荐，不做事后补录；
 * 表 shadow_log / shadow_meta 与主账本、__rhythm 完全分离，存放在同一 predictions.db。
 */
const predictionLog = require('./predictionLog');
const dabai = require('./dabai');
const patternMatch = require('./patternMatch');
const timeSlot = require('./timeSlot');

const MAX_RECORDS = 1200;
const MARKOV_TRANSITIONS = 1500;
const MARKOV_TOP = 5;
const SUM5 = [11, 12, 13, 14, 15];
const REVIEW_W = { pattern: 0.6, slot: 0.4 };

const TRACKS = {
  sum5: { key: 'sum5', group: 'sum', name: '和值分布', sub: '固定 11–15', kind: 'sum', baseline: '36.5%' },
  markov: { key: 'markov', group: 'sum', name: '马尔可夫', sub: '28 状态 · top5', kind: 'sum', baseline: '36.5%' },
  review_oe: { key: 'review_oe', group: 'review', name: '同型·时段复核', sub: '单双', kind: 'oe', baseline: '50%' },
  review_bs: { key: 'review_bs', group: 'review', name: '同型·时段复核', sub: '大小', kind: 'bs', baseline: '50%' },
  review_dg: { key: 'review_dg', group: 'review', name: '同型·时段复核', sub: '双组', kind: 'combo', baseline: '53.3%' },
  kill_ex: { key: 'kill_ex', group: 'kill', name: '杀组排除双组', sub: '补集双组 · 连错优先', kind: 'combo', baseline: '52.1%' },
};
const TRACK_KEYS = ['sum5', 'markov', 'review_oe', 'review_bs', 'review_dg', 'kill_ex'];
const GROUPS = [
  { key: 'sum', name: '和值 · 数字', tracks: ['sum5', 'markov'] },
  { key: 'review', name: '同型 · 时段复核', tracks: ['review_oe', 'review_bs', 'review_dg'] },
  { key: 'kill', name: '杀组 · 排除双组（连错优先）', tracks: ['kill_ex'] },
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
    '  PRIMARY KEY (track, issue)' +
    ')'
  );
  d.exec('CREATE INDEX IF NOT EXISTS idx_shadow_issue ON shadow_log (issue)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_shadow_settled ON shadow_log (settled)');
  d.exec('CREATE TABLE IF NOT EXISTS shadow_meta (key TEXT PRIMARY KEY, value TEXT)');
  ready = true;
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

/* ---------------- 候选模型 ---------------- */

/** 马尔可夫：近 N 个和值转移计数 + Laplace 1，取当前和值所在行，返回 top5 和值 */
function markovPick(asc) {
  const n = asc.length;
  if (n < 60) return null;
  const start = Math.max(1, n - MARKOV_TRANSITIONS);
  const counts = Array.from({ length: 28 }, () => new Array(28).fill(0));
  for (let i = start; i < n; i++) {
    const a = Number(asc[i - 1].sum);
    const b = Number(asc[i].sum);
    if (!isFinite(a) || !isFinite(b)) continue;
    counts[a][b] += 1;
  }
  const cur = Number(asc[n - 1].sum);
  const row = counts[cur];
  const total = row.reduce((x, y) => x + y, 0) + 28;
  const probs = row.map((c) => (c + 1) / total);
  const top = probs.map((p, s) => ({ s, p })).sort((x, y) => (y.p - x.p) || (x.s - y.s)).slice(0, MARKOV_TOP);
  const mass = top.reduce((a, x) => a + x.p, 0);
  return {
    pick: top.map((x) => x.s).sort((a, b) => a - b).join(','),
    detail: { from: cur, mass: Math.round(mass * 1000) / 10, top: top.map((x) => x.s) },
  };
}

/** 同型 + 时段：把两路方向概率按 0.6/0.4 混合（时段样本不足时只用同型） */
function reviewPicks(asc) {
  let pattern = null;
  let slot = null;
  try { pattern = patternMatch.predict(asc); } catch (e) { pattern = null; }
  try { slot = timeSlot.predict(asc); } catch (e) { slot = null; }
  if (!pattern) return null;
  const useSlot = !!(slot && !slot.low && slot.n > 0);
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
  const dg = pattern.pair && pattern.cells
    ? {
      pick: pattern.pair,
      cells: String(pattern.pair).split('+'),
      detail: { pattern: pattern.pair, slot: useSlot ? slot.pair : null, k: pattern.k },
    }
    : null;
  return {
    oe: {
      pick: oe.prob >= 50 ? '单' : '双',
      detail: {
        p: Math.round(oe.prob * 10) / 10,
        pattern: oe.pattern ? { pick: oe.pattern.pick, pct: oe.pattern.pct } : null,
        slot: oe.slot ? { pick: oe.slot.pick, pct: oe.slot.pct } : null,
        w: useSlot ? REVIEW_W : { pattern: 1, slot: 0 },
      },
    },
    bs: {
      pick: bs.prob >= 50 ? '大' : '小',
      detail: {
        p: Math.round(bs.prob * 10) / 10,
        pattern: bs.pattern ? { pick: bs.pattern.pick, pct: bs.pattern.pct } : null,
        slot: bs.slot ? { pick: bs.slot.pick, pct: bs.slot.pct } : null,
        w: useSlot ? REVIEW_W : { pattern: 1, slot: 0 },
      },
    },
    dg,
  };
}

function candidateOf(track, asc) {
  if (track === 'sum5') {
    return { pick: SUM5.join(','), detail: { sums: SUM5, rule: '理论概率最高的 5 个和值' } };
  }
  if (track === 'markov') return markovPick(asc);
  const rv = reviewPicks(asc);
  if (!rv) return null;
  if (track === 'review_oe') return rv.oe;
  if (track === 'review_bs') return rv.bs;
  if (track === 'review_dg') return rv.dg;
  return null;
}

/* ---------------- 入账 / 复核 ---------------- */

function actualText(track, sum) {
  if (sum == null) return null;
  const t = TRACKS[track];
  if (t.kind === 'sum') return String(sum);
  if (t.kind === 'oe') return sum % 2 ? '单' : '双';
  if (t.kind === 'bs') return sum >= 14 ? '大' : '小';
  return dabai.actualCombo(sum);
}

function judge(track, pick, sum) {
  const t = TRACKS[track];
  if (t.kind === 'sum') {
    const set = String(pick).split(',').map((x) => Number(x));
    return set.indexOf(Number(sum)) >= 0;
  }
  if (t.kind === 'oe') return pick === (sum % 2 ? '单' : '双');
  if (t.kind === 'bs') return pick === (sum >= 14 ? '大' : '小');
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
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  if (newly.length) touch(last);
  return newly;
}

function record(track, issue, pick, detail) {
  const d = getDb();
  const now = Date.now();
  d.prepare(
    'INSERT INTO shadow_log (track, issue, created_at, updated_at, pick, detail, settled) ' +
    'VALUES (?,?,?,?,?,?,0) ' +
    'ON CONFLICT(track, issue) DO UPDATE SET ' +
    '  updated_at = excluded.updated_at, pick = excluded.pick, detail = excluded.detail ' +
    'WHERE shadow_log.settled = 0'
  ).run(track, String(issue), now, now, pick, detail ? JSON.stringify(detail) : null);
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
        recent: recent(k, limit),
      })),
    })),
  };
  return out;
}

function history(q = {}) {
  const d = getDb();
  const track = TRACK_KEYS.indexOf(q.track) >= 0 ? q.track : 'sum5';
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

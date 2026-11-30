'use strict';
/**
 * 节奏分析独立账本 __rhythm（与本站共识账本 predictions 完全分离）
 *   - 表 rhythm_log / rhythm_streaks，仍存放在 data/predictions.db
 *   - 每期记录规律分析给出的 单双 / 大小 / 双组 推荐（同一期开奖前刷新为最后一次快照）
 *   - 开奖入库后用本地开奖复核命中，并冻结该期
 *   - 只记录系统实时生成过的推荐，不做事后补录，也不回填历史
 *   - 大小簇票打平（观望）帧只展示参考方向、不入账；若开奖前翻转为观望会撤回未结算记录
 *   - 单独累计命中率、近 30 期命中率、当前连势、历史最长连中/连错
 */
const predictionLog = require('./predictionLog');
const dabai = require('./dabai');

const MARKETS = ['oe', 'bs', 'dg'];
const MARKET_NAMES = { oe: '单双', bs: '大小', dg: '双组' };
const MAX_RECORDS = 800;

let ready = false;

function getDb() {
  const d = predictionLog.getDb();
  if (ready) return d;
  d.exec(
    'CREATE TABLE IF NOT EXISTS rhythm_log (' +
    '  market TEXT NOT NULL,' +
    '  issue TEXT NOT NULL,' +
    '  created_at INTEGER NOT NULL,' +
    '  updated_at INTEGER NOT NULL,' +
    '  pick TEXT NOT NULL,' +
    '  mode TEXT,' +
    '  pool INTEGER,' +
    '  votes TEXT,' +
    '  settled INTEGER NOT NULL DEFAULT 0,' +
    '  sum INTEGER, actual TEXT, draw_time TEXT,' +
    '  hit INTEGER, settled_at INTEGER,' +
    '  PRIMARY KEY (market, issue)' +
    ')'
  );
  d.exec('CREATE INDEX IF NOT EXISTS idx_rhythm_issue ON rhythm_log (issue)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_rhythm_settled ON rhythm_log (settled)');
  d.exec(
    'CREATE TABLE IF NOT EXISTS rhythm_streaks (' +
    '  market TEXT PRIMARY KEY,' +
    '  max_hit INTEGER NOT NULL DEFAULT 0,' +
    '  max_hit_issue TEXT,' +
    '  max_hit_at INTEGER,' +
    '  max_miss INTEGER NOT NULL DEFAULT 0,' +
    '  max_miss_issue TEXT,' +
    '  max_miss_at INTEGER,' +
    '  updated_at INTEGER' +
    ')'
  );
  d.exec('CREATE TABLE IF NOT EXISTS rhythm_meta (key TEXT PRIMARY KEY, value TEXT)');
  ready = true;
  for (const key of MARKETS) {
    try { refreshStreaks(key); } catch (e) { /* ignore */ }
  }
  return d;
}

function touch(ts) {
  getDb().prepare(
    "INSERT INTO rhythm_meta (key, value) VALUES ('updated', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(String(ts || Date.now()));
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

function actualOf(key, sum) {
  if (sum == null) return null;
  if (key === 'dg') return dabai.actualCombo(sum);
  return key === 'oe' ? (sum % 2 ? '单' : '双') : (sum >= 14 ? '大' : '小');
}

/** 从推荐里取出可入账的落点；oe/bs 未发布则不入账，dg 始终有结构底 */
function pickOf(key, rec) {
  if (!rec) return null;
  if (key === 'dg') {
    if (!Array.isArray(rec.cells) || rec.cells.length < 2) return null;
    return {
      pick: rec.cells.slice(0, 2).join('+'),
      mode: rec.mode || null,
      pool: rec.pool == null ? null : Number(rec.pool),
      votes: rec.votes ? JSON.stringify(rec.votes) : null,
    };
  }
  // 大小簇票打平时为观望帧：只展示参考方向，不写入账本
  if (rec.watch) return null;
  if (!rec.pred) return null;
  return {
    pick: rec.pred,
    mode: rec.mode || null,
    pool: rec.pool == null ? null : Number(rec.pool),
    votes: rec.counts ? JSON.stringify(rec.counts) : null,
  };
}

/** 同一期开奖前推荐翻转为观望：撤回尚未结算的记录，已冻结历史不动 */
function dropPending(key, issue) {
  getDb().prepare(
    'DELETE FROM rhythm_log WHERE market = ? AND issue = ? AND settled = 0'
  ).run(key, issue);
}

/** 记录某期推荐；开奖后冻结，保留赛前最后一次快照 */
function record(key, issue, p) {
  const d = getDb();
  const now = Date.now();
  d.prepare(
    'INSERT INTO rhythm_log (market, issue, created_at, updated_at, pick, mode, pool, votes, settled) ' +
    'VALUES (?,?,?,?,?,?,?,?,0) ' +
    'ON CONFLICT(market, issue) DO UPDATE SET ' +
    '  updated_at = excluded.updated_at, pick = excluded.pick, mode = excluded.mode, ' +
    '  pool = excluded.pool, votes = excluded.votes ' +
    'WHERE rhythm_log.settled = 0'
  ).run(key, issue, now, now, p.pick, p.mode, p.pool, p.votes);
  touch(now);
}

/** 用本地开奖复核未结记录 */
function settle(drawMap) {
  if (!drawMap || !drawMap.size) return [];
  const d = getDb();
  const rows = d.prepare('SELECT market, issue, pick FROM rhythm_log WHERE settled = 0').all();
  if (!rows.length) return [];
  const upd = d.prepare(
    'UPDATE rhythm_log SET settled = 1, sum = ?, actual = ?, draw_time = ?, hit = ?, settled_at = ? ' +
    'WHERE market = ? AND issue = ?'
  );
  const touched = new Set();
  const newly = [];
  let last = 0;
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(r.issue);
      if (!draw || draw.sum == null) continue;
      last = Date.now();
      const hit = r.market === 'dg' ? dabai.judgePair(r.pick, draw.sum) : dabai.judge(r.pick, draw.sum);
      upd.run(draw.sum, actualOf(r.market, draw.sum), draw.time || null, hit ? 1 : 0, last, r.market, r.issue);
      touched.add(r.market);
      newly.push({
        market: r.market,
        issue: String(r.issue),
        pick: r.pick,
        hit: !!hit,
        sum: draw.sum,
        actual: actualOf(r.market, draw.sum),
        drawTime: draw.time || null,
        settledAt: last,
      });
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  if (touched.size) {
    for (const key of touched) {
      try { refreshStreaks(key); } catch (e) { /* ignore */ }
    }
    touch(last);
  }
  return newly;
}

/** 由 rhythmPayload 调用：先结算往期，再记录本期推荐 */
function sync(out, drawMap) {
  const settled = settle(drawMap);
  if (!out || !out.targetIssue) return settled;
  const issue = String(out.targetIssue);
  for (const key of MARKETS) {
    const rec = out.recommend && out.recommend[key];
    const p = pickOf(key, rec);
    if (!p) {
      if (rec && rec.watch) dropPending(key, issue);
      continue;
    }
    record(key, issue, p);
  }
  prune();
  return settled;
}

function prune() {
  const d = getDb();
  const del = d.prepare(
    'DELETE FROM rhythm_log WHERE market = ? AND issue NOT IN (' +
    '  SELECT issue FROM rhythm_log WHERE market = ? ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?' +
    ')'
  );
  for (const key of MARKETS) {
    try { del.run(key, key, MAX_RECORDS); } catch (e) { /* ignore */ }
  }
}

/** 历史最长连中/连错，只增不减，裁剪记录不影响历史峰值 */
function refreshStreaks(key) {
  const d = getDb();
  const rows = d.prepare(
    'SELECT issue, hit, settled_at FROM rhythm_log WHERE market = ? AND settled = 1 ' +
    'ORDER BY CAST(issue AS INTEGER) ASC'
  ).all(key);
  let dir = null;
  let len = 0;
  let hitLen = 0;
  let hitIssue = null;
  let hitAt = 0;
  let missLen = 0;
  let missIssue = null;
  let missAt = 0;
  for (const r of rows) {
    const h = r.hit === 1;
    if (h === dir) len += 1;
    else { dir = h; len = 1; }
    if (h && len > hitLen) { hitLen = len; hitIssue = r.issue; hitAt = Number(r.settled_at) || 0; }
    if (!h && len > missLen) { missLen = len; missIssue = r.issue; missAt = Number(r.settled_at) || 0; }
  }
  const prev = d.prepare('SELECT * FROM rhythm_streaks WHERE market = ?').get(key) || {};
  const prevHit = Number(prev.max_hit) || 0;
  const prevMiss = Number(prev.max_miss) || 0;
  const out = {
    maxHit: Math.max(prevHit, hitLen),
    maxHitIssue: hitLen > prevHit ? hitIssue : (prev.max_hit_issue || null),
    maxHitAt: hitLen > prevHit ? hitAt : (Number(prev.max_hit_at) || 0),
    maxMiss: Math.max(prevMiss, missLen),
    maxMissIssue: missLen > prevMiss ? missIssue : (prev.max_miss_issue || null),
    maxMissAt: missLen > prevMiss ? missAt : (Number(prev.max_miss_at) || 0),
  };
  d.prepare(
    'INSERT INTO rhythm_streaks (market, max_hit, max_hit_issue, max_hit_at, max_miss, max_miss_issue, max_miss_at, updated_at) ' +
    'VALUES (?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(market) DO UPDATE SET ' +
    '  max_hit = excluded.max_hit, max_hit_issue = excluded.max_hit_issue, max_hit_at = excluded.max_hit_at, ' +
    '  max_miss = excluded.max_miss, max_miss_issue = excluded.max_miss_issue, max_miss_at = excluded.max_miss_at, ' +
    '  updated_at = excluded.updated_at'
  ).run(key, out.maxHit, out.maxHitIssue, out.maxHitAt, out.maxMiss, out.maxMissIssue, out.maxMissAt, Date.now());
  return out;
}

function readStreak(key) {
  const r = getDb().prepare('SELECT * FROM rhythm_streaks WHERE market = ?').get(key);
  return {
    maxHit: Number(r && r.max_hit) || 0,
    maxHitIssue: r && r.max_hit_issue ? String(r.max_hit_issue) : null,
    maxHitAt: Number(r && r.max_hit_at) || 0,
    maxMiss: Number(r && r.max_miss) || 0,
    maxMissIssue: r && r.max_miss_issue ? String(r.max_miss_issue) : null,
    maxMissAt: Number(r && r.max_miss_at) || 0,
  };
}

/**
 * 连中/连错长度分布：按已复核期号升序把连续同结果的段切出来，
 * 统计「恰好连中/连错 L 期」各出现多少次（只统计 L≥2，单期中/错不计入）。
 * 当前正在延续的那一段也计入（它已经发生），后续延长会在下次复核后自然归到更长档。
 */
function runDistribution(asc) {
  let dir = null;
  let len = 0;
  const hit = new Map();
  const miss = new Map();
  const flush = () => {
    if (dir == null || len < 2) return;
    const m = dir ? hit : miss;
    m.set(len, (m.get(len) || 0) + 1);
  };
  for (const h of asc) {
    if (h === dir) len += 1;
    else { flush(); dir = h; len = 1; }
  }
  flush();
  const list = (m) => {
    let max = 0;
    m.forEach((_, L) => { if (L > max) max = L; });
    const out = [];
    for (let L = 2; L <= max; L++) out.push({ len: L, n: m.get(L) || 0 });
    return out;
  };
  const hitList = list(hit);
  const missList = list(miss);
  return {
    hit: hitList,
    miss: missList,
    hitTotal: hitList.reduce((a, r) => a + r.n, 0),
    missTotal: missList.reduce((a, r) => a + r.n, 0),
  };
}

function summaryOf(key) {
  const d = getDb();
  const t = d.prepare(
    'SELECT COUNT(*) AS total, COALESCE(SUM(settled), 0) AS settled, ' +
    'COALESCE(SUM(CASE WHEN settled = 1 AND hit = 1 THEN 1 ELSE 0 END), 0) AS hits ' +
    'FROM rhythm_log WHERE market = ?'
  ).get(key);
  const total = Number(t.total) || 0;
  const settled = Number(t.settled) || 0;
  const hits = Number(t.hits) || 0;
  // 一次取全部已复核结果（升序），同时算近 30 期、当前连势与连长分布
  const asc = d.prepare(
    'SELECT hit FROM rhythm_log WHERE market = ? AND settled = 1 ' +
    'ORDER BY CAST(issue AS INTEGER) ASC'
  ).all(key).map((r) => r.hit === 1);
  const last30 = asc.slice(-30);
  const recentHits = last30.filter((h) => h).length;
  let dir = null;
  let len = 0;
  if (asc.length) {
    dir = asc[asc.length - 1];
    for (let i = asc.length - 1; i >= 0; i--) {
      if (asc[i] === dir) len++;
      else break;
    }
  }
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
  const best = readStreak(key);
  return {
    name: MARKET_NAMES[key],
    total,
    settled,
    hits,
    hitRate: pct(hits, settled),
    recent: last30.length,
    recentHits,
    recentHitRate: pct(recentHits, last30.length),
    streak: { dir: dir == null ? null : (dir ? 'hit' : 'miss'), len },
    runs: runDistribution(asc),
    bestHit: best.maxHit,
    bestHitIssue: best.maxHitIssue,
    bestHitAt: best.maxHitAt,
    bestMiss: best.maxMiss,
    bestMissIssue: best.maxMissIssue,
    bestMissAt: best.maxMissAt,
    pending: total - settled,
  };
}

function recordOut(r) {
  let votes = null;
  if (r.votes) {
    try { votes = JSON.parse(r.votes); } catch (e) { votes = null; }
  }
  return {
    issue: String(r.issue),
    at: fmtTime(r.updated_at || r.created_at),
    pick: r.pick,
    mode: r.mode,
    pool: r.pool,
    votes,
    settled: !!r.settled,
    sum: r.settled ? r.sum : null,
    actual: r.settled ? r.actual : null,
    drawTime: r.settled ? r.draw_time : null,
    hit: r.settled && r.hit != null ? !!r.hit : null,
  };
}

function recent(key, limit = 10) {
  const d = getDb();
  const n = Math.max(1, Math.min(50, Number(limit) || 10));
  return d.prepare(
    'SELECT * FROM rhythm_log WHERE market = ? ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
  ).all(key, n).map(recordOut);
}

/** /api/rhythm 附带：三个玩法的累计表现 + 最近记录 */
function payload(limit = 8) {
  const d = getDb();
  const m = d.prepare("SELECT value FROM rhythm_meta WHERE key = 'updated'").get();
  const out = { ok: true, updated: fmtTime(m ? Number(m.value) : 0), markets: {} };
  for (const key of MARKETS) {
    out.markets[key] = {
      summary: summaryOf(key),
      recent: recent(key, limit),
    };
  }
  return out;
}

/** 前台历史页：单玩法分页记录（新期在前，未开奖置顶） */
function history(q = {}) {
  const d = getDb();
  const key = MARKETS.indexOf(q.market) >= 0 ? q.market : 'oe';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(50, Math.max(10, parseInt(q.limit || '20', 10) || 20));
  const where = ['market = ?'];
  const args = [key];
  if (q.result === 'hit') where.push('settled = 1 AND hit = 1');
  else if (q.result === 'miss') where.push('settled = 1 AND hit = 0');
  else if (q.result === 'pending') where.push('settled = 0');
  const w = ' WHERE ' + where.join(' AND ');
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM rhythm_log' + w).get(...args).n) || 0;
  const rows = d.prepare(
    'SELECT * FROM rhythm_log' + w + ' ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
  ).all(...args, limit, (page - 1) * limit).map(recordOut);
  return {
    market: key,
    name: MARKET_NAMES[key],
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    rows,
    summary: summaryOf(key),
  };
}

/* ---------------- 后台管理：节奏账本 ---------------- */
function adminStats() {
  const out = { total: 0, settled: 0, hits: 0, pending: 0, bestHit: 0, bestMiss: 0, markets: {} };
  for (const key of MARKETS) {
    const s = summaryOf(key);
    out.markets[key] = s;
    out.total += s.total;
    out.settled += s.settled;
    out.hits += s.hits;
    out.bestHit = Math.max(out.bestHit, s.bestHit || 0);
    out.bestMiss = Math.max(out.bestMiss, s.bestMiss || 0);
  }
  out.pending = out.total - out.settled;
  out.hitRate = out.settled ? Math.round((out.hits / out.settled) * 1000) / 10 : null;
  return out;
}

function adminPage(q = {}) {
  const d = getDb();
  const market = MARKETS.indexOf(q.market) >= 0 ? q.market : 'all';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(50, Math.max(10, parseInt(q.limit || '20', 10) || 20));
  const where = [];
  const args = [];
  if (market !== 'all') { where.push('market = ?'); args.push(market); }
  const kw = String(q.q || '').trim();
  if (kw) { where.push('issue LIKE ?'); args.push('%' + kw + '%'); }
  if (q.result === 'hit') where.push('settled = 1 AND hit = 1');
  else if (q.result === 'miss') where.push('settled = 1 AND hit = 0');
  else if (q.result === 'pending') where.push('settled = 0');
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';

  const total = Number(d.prepare(
    'SELECT COUNT(*) AS n FROM (SELECT DISTINCT issue FROM rhythm_log' + w + ')'
  ).get(...args).n) || 0;
  const issues = d.prepare(
    'SELECT issue, MIN(settled) AS any_pending FROM rhythm_log' + w +
    ' GROUP BY issue ORDER BY any_pending ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
  ).all(...args, limit, (page - 1) * limit).map((r) => String(r.issue));

  const rows = [];
  if (issues.length) {
    const ph = issues.map(() => '?').join(',');
    const all = d.prepare(
      'SELECT * FROM rhythm_log WHERE issue IN (' + ph + ') ORDER BY CAST(issue AS INTEGER) DESC, market'
    ).all(...issues);
    const map = new Map();
    for (const r of all) {
      let g = map.get(r.issue);
      if (!g) {
        g = {
          issue: String(r.issue), markets: {},
          at: '', settledAt: 0, sum: null, drawTime: null,
          hits: 0, settledCount: 0, pendingCount: 0,
        };
        map.set(r.issue, g);
      }
      const o = recordOut(r);
      o.market = r.market;
      o.marketName = MARKET_NAMES[r.market] || r.market;
      g.markets[r.market] = o;
      if (r.updated_at) {
        const at = fmtTime(r.updated_at);
        if (at > g.at) g.at = at;
      }
      if (r.settled) {
        g.settledCount += 1;
        g.settledAt = Math.max(g.settledAt, Number(r.settled_at) || 0);
        if (r.sum != null) g.sum = r.sum;
        if (r.draw_time) g.drawTime = r.draw_time;
        if (r.hit === 1) g.hits += 1;
      } else {
        g.pendingCount += 1;
      }
    }
    for (const issue of issues) {
      if (map.has(issue)) rows.push(map.get(issue));
    }
  }

  return {
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    rows,
    stats: adminStats(),
    records: total,
  };
}

function clearLogs(marketKey) {
  const d = getDb();
  const key = MARKETS.indexOf(marketKey) >= 0 ? marketKey : '';
  let n = 0;
  if (key) {
    n = Number(d.prepare('DELETE FROM rhythm_log WHERE market = ?').run(key).changes) || 0;
    d.prepare('DELETE FROM rhythm_streaks WHERE market = ?').run(key);
  } else {
    n = Number(d.prepare('DELETE FROM rhythm_log').run().changes) || 0;
    d.prepare('DELETE FROM rhythm_streaks').run();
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
  settle,
  payload,
  history,
  recent,
  summaryOf,
  adminStats,
  adminPage,
  clearLogs,
  getDb,
  MARKETS,
  MARKET_NAMES,
};

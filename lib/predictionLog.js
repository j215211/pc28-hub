'use strict';
/**
 * 预测记录账本（Node 内置 SQLite：data/predictions.db）
 *   - 记录面板最终展示的推荐：单双 / 大小取融合结论（组合拆分 + 形态簇 + 原生单双改判），
 *     双组取双组推荐；mode 标记该期由哪条链路给出，旧记录标记 legacy
 *   - 大小「分歧观望」帧只展示参考方向，不写入账本；开奖前翻转为观望会撤回未结算记录
 *   - 不保存三方算法的名称、预测与命中；旧库里的三方字段会在启动时一次性清空
 *   - 开奖入库后自动用本地数据复核命中，并冻结该期记录（不再改写）
 *   - 仅记录系统实时生成过的推荐；不做事后补录
 *   - 兼容导入旧版 data/predictions.json（导入后重命名为 .imported）
 */
const fs = require('fs');
const path = require('path');
const dabai = require('./dabai');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'predictions.db');
const LEGACY_FILE = path.join(DATA_DIR, 'predictions.json');
const MAX_RECORDS = 800;
const MARKETS = ['oe', 'bs', 'dg'];

let db = null;

function touch(ts) {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('updated', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(String(ts || Date.now()));
}

function migrateLegacy() {
  try {
    if (!fs.existsSync(LEGACY_FILE)) return;
    const n = Number(db.prepare('SELECT COUNT(*) AS n FROM predictions').get().n);
    if (n > 0) return;
    const j = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8'));
    const ins = db.prepare(
      'INSERT OR IGNORE INTO predictions (market, issue, created_at, updated_at, pick, pct, level, pool, counts, ' +
      'top_id, top_name, top_pred, top_score, settled, sum, actual, draw_time, hit, top_hit, settled_at) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    let imported = 0;
    for (const key of MARKETS) {
      const recs = (j.records && j.records[key]) || {};
      for (const issue of Object.keys(recs)) {
        const r = recs[issue] || {};
        const top = r.top || {};
        ins.run(
          key, issue,
          Number(r.createdAt) || Date.now(), Number(r.updatedAt || r.createdAt) || Date.now(),
          r.pick || null, r.pct == null ? null : Number(r.pct), r.level || null,
          r.pool == null ? null : Number(r.pool), JSON.stringify(r.counts || []),
          top.id == null ? null : String(top.id), top.name || null, top.pred || null,
          top.score == null ? null : Number(top.score),
          r.settled ? 1 : 0, r.sum == null ? null : Number(r.sum), r.actual || null,
          r.drawTime || null,
          r.hit == null ? null : (r.hit ? 1 : 0),
          r.topHit == null ? null : (r.topHit ? 1 : 0),
          r.settledAt == null ? null : Number(r.settledAt)
        );
        imported++;
      }
    }
    if (j.updated) touch(Number(j.updated));
    if (imported) fs.renameSync(LEGACY_FILE, LEGACY_FILE + '.imported');
    console.log('[predictions] 已导入旧 JSON 记录 ' + imported + ' 条');
  } catch (e) {
    console.error('[predictions] 迁移旧记录失败：' + e.message);
  }
}

function getDb() {
  if (db) return db;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(
    'CREATE TABLE IF NOT EXISTS predictions (' +
    '  market TEXT NOT NULL,' +
    '  issue TEXT NOT NULL,' +
    '  created_at INTEGER NOT NULL,' +
    '  updated_at INTEGER NOT NULL,' +
    '  pick TEXT, pct REAL, level TEXT, pool INTEGER, counts TEXT,' +
    '  top_id TEXT, top_name TEXT, top_pred TEXT, top_score REAL,' +
    '  settled INTEGER NOT NULL DEFAULT 0,' +
    '  sum INTEGER, actual TEXT, draw_time TEXT,' +
    '  hit INTEGER, top_hit INTEGER, settled_at INTEGER,' +
    '  PRIMARY KEY (market, issue)' +
    ')'
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_pred_issue ON predictions (issue)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_pred_settled ON predictions (settled)');
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  // 口径迁移：mode 记录本条来自哪条融合链路；升级前的旧行统一标记 legacy
  try {
    const cols = db.prepare('PRAGMA table_info(predictions)').all().map((c) => c.name);
    if (cols.indexOf('mode') < 0) db.exec('ALTER TABLE predictions ADD COLUMN mode TEXT');
    const done = db.prepare("SELECT value FROM meta WHERE key = 'fusion_mode_v1'").get();
    if (!done) {
      db.prepare("UPDATE predictions SET mode = 'legacy' WHERE mode IS NULL").run();
      db.prepare(
        "INSERT INTO meta (key, value) VALUES ('fusion_mode_v1', '1') " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ).run();
    }
  } catch (e) { console.error('[predictions] mode 迁移失败：' + e.message); }
  db.exec(
    'CREATE TABLE IF NOT EXISTS projections (' +
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  base_issue TEXT NOT NULL,' +
    '  horizon INTEGER NOT NULL,' +
    '  created_at INTEGER NOT NULL,' +
    '  updated_at INTEGER NOT NULL,' +
    '  model TEXT,' +
    '  source TEXT,' +
    '  status TEXT NOT NULL DEFAULT \'pending\',' +
    '  items TEXT NOT NULL,' +
    '  settled_count INTEGER NOT NULL DEFAULT 0,' +
    '  hit_pair INTEGER NOT NULL DEFAULT 0,' +
    '  hit_oe INTEGER NOT NULL DEFAULT 0,' +
    '  hit_bs INTEGER NOT NULL DEFAULT 0,' +
    '  UNIQUE (base_issue, horizon)' +
    ')'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS streaks (' +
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
  migrateLegacy();
  clearThirdParty();
  for (const key of MARKETS) {
    try { refreshStreaks(key); } catch (e) { /* ignore */ }
  }
  return db;
}

function readStreak(key) {
  const r = getDb().prepare('SELECT * FROM streaks WHERE market = ?').get(key);
  return {
    maxHit: Number(r && r.max_hit) || 0,
    maxHitIssue: r && r.max_hit_issue ? String(r.max_hit_issue) : null,
    maxHitAt: Number(r && r.max_hit_at) || 0,
    maxMiss: Number(r && r.max_miss) || 0,
    maxMissIssue: r && r.max_miss_issue ? String(r.max_miss_issue) : null,
    maxMissAt: Number(r && r.max_miss_at) || 0,
  };
}

/** 最高连中/连错记录行数（后台数据表展示用） */
function streakCount() {
  try { return Number(getDb().prepare('SELECT COUNT(*) AS n FROM streaks').get().n) || 0; } catch (e) { return 0; }
}

/**
 * 重算某玩法的历史最长连中/连错。
 * 记录表只增不减：即使旧记录被裁剪，历史最高值仍会保留。
 */
function refreshStreaks(key) {
  const d = getDb();
  const rows = d.prepare(
    'SELECT issue, hit, settled_at FROM predictions WHERE market = ? AND settled = 1 ' +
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
    if (h && len > hitLen) {
      hitLen = len;
      hitIssue = r.issue;
      hitAt = Number(r.settled_at) || 0;
    }
    if (!h && len > missLen) {
      missLen = len;
      missIssue = r.issue;
      missAt = Number(r.settled_at) || 0;
    }
  }
  const prev = d.prepare('SELECT * FROM streaks WHERE market = ?').get(key) || {};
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
    'INSERT INTO streaks (market, max_hit, max_hit_issue, max_hit_at, max_miss, max_miss_issue, max_miss_at, updated_at) ' +
    'VALUES (?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(market) DO UPDATE SET ' +
    '  max_hit = excluded.max_hit, max_hit_issue = excluded.max_hit_issue, max_hit_at = excluded.max_hit_at, ' +
    '  max_miss = excluded.max_miss, max_miss_issue = excluded.max_miss_issue, max_miss_at = excluded.max_miss_at, ' +
    '  updated_at = excluded.updated_at'
  ).run(
    key, out.maxHit, out.maxHitIssue, out.maxHitAt,
    out.maxMiss, out.maxMissIssue, out.maxMissAt, Date.now()
  );
  return out;
}

/**
 * 账本只保留本站自己的预测：
 * 旧版本曾把三方算法的名称/预测/命中写进本表，这里一次性清空，避免与本站口径混淆。
 */
function clearThirdParty() {
  const done = db.prepare("SELECT value FROM meta WHERE key = 'local_only_v1'").get();
  if (done) return;
  db.prepare(
    'UPDATE predictions SET top_id = NULL, top_name = NULL, top_pred = NULL, top_score = NULL, top_hit = NULL'
  ).run();
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('local_only_v1', '1') " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run();
}

function load() {
  getDb();
}

/** 兼容旧调用：检查点 WAL，保证文件完整 */
function save() {
  if (!db) return;
  try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch (e) { /* ignore */ }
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

/** 融合票型一致度：最终方向在融合票池里的占比（簇一票/原生前三 各自的总票） */
function fusionPct(f) {
  if (!f || !f.pick) return null;
  const counts = f.counts || {};
  let total = 0;
  let mine = 0;
  for (const k of Object.keys(counts)) {
    const n = Number(counts[k]) || 0;
    total += n;
    if (k === f.pick) mine = n;
  }
  if (!total) return null;
  return Math.round((mine / total) * 1000) / 10;
}

/** 同一期开奖前翻转为观望：撤回尚未结算的记录，已冻结历史不动 */
function dropPending(marketKey, issue) {
  getDb().prepare(
    'DELETE FROM predictions WHERE market = ? AND issue = ? AND settled = 0'
  ).run(marketKey, issue);
}

/** 记录赛前快照（同一期在开奖前刷新为面板最终展示的推荐） */
function record(marketKey, mk) {
  const d = getDb();
  if (!mk || !mk.targetIssue) return;
  const issue = String(mk.targetIssue);
  const f = mk.fusion || null;
  // 大小分歧观望：面板只给参考方向，不当作预测入账
  if (f && f.watch) { dropPending(marketKey, issue); return; }
  const c = mk.consensus || null;
  const useFusion = !!(f && f.pick);
  if (!useFusion && (!c || !c.pick)) return;

  const existing = d.prepare('SELECT settled FROM predictions WHERE market = ? AND issue = ?').get(marketKey, issue);
  if (existing && existing.settled) return; // 开奖后冻结，保留赛前最后一次快照

  const now = Date.now();
  let pick, pct, level, pool, counts, mode;
  if (useFusion) {
    pick = f.pick;
    pct = fusionPct(f);
    level = f.level || null;
    pool = f.pool == null ? null : Number(f.pool);
    counts = f.counts || null;
    mode = f.mode || (f.fuse && f.fuse.applied ? 'fuse' : null);
  } else {
    pick = c.pick;
    pct = c.pct == null ? null : Number(c.pct);
    level = c.level || null;
    pool = c.pool == null ? null : Number(c.pool);
    counts = c.counts || null;
    // 融合尚未发布时退回原生宽池；双组按方向边口径标注（动态选边 / 组合双组）
    mode = marketKey === 'dg'
      ? ((c && c.dyn && c.dyn.side) ? 'dyn' : 'dual')
      : 'fallback';
  }
  d.prepare(
    'INSERT INTO predictions (market, issue, created_at, updated_at, pick, pct, level, pool, counts, mode, settled) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,0) ' +
    'ON CONFLICT(market, issue) DO UPDATE SET ' +
    '  updated_at = excluded.updated_at, pick = excluded.pick, pct = excluded.pct, level = excluded.level, ' +
    '  pool = excluded.pool, counts = excluded.counts, mode = excluded.mode ' +
    'WHERE predictions.settled = 0'
  ).run(
    marketKey, issue, now, now,
    pick, pct, level, pool,
    counts == null ? null : JSON.stringify(counts), mode
  );
  touch(now);
}

/** 用本地开奖复核所有未结记录 */
function settle(drawMap) {
  const d = getDb();
  const rows = d.prepare('SELECT market, issue, pick FROM predictions WHERE settled = 0').all();
  if (!rows.length) return [];
  const upd = d.prepare(
    'UPDATE predictions SET settled = 1, sum = ?, actual = ?, draw_time = ?, hit = ?, settled_at = ? ' +
    'WHERE market = ? AND issue = ?'
  );
  let changed = 0;
  let last = 0;
  const touched = new Set();
  const newly = [];
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(r.issue);
      if (!draw || draw.sum == null) continue;
      last = Date.now();
      const hit = r.market === 'dg' ? dabai.judgePair(r.pick, draw.sum) : dabai.judge(r.pick, draw.sum);
      const actual = actualOf(r.market, draw.sum);
      upd.run(
        draw.sum, actual, draw.time || null,
        hit ? 1 : 0,
        last, r.market, r.issue
      );
      touched.add(r.market);
      newly.push({
        market: r.market,
        issue: String(r.issue),
        pick: r.pick,
        hit: !!hit,
        sum: draw.sum,
        actual,
        drawTime: draw.time || null,
        settledAt: last,
      });
      changed++;
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  if (changed) {
    for (const key of touched) {
      try { refreshStreaks(key); } catch (e) { /* ignore */ }
    }
    touch(last);
  }
  return newly;
}

function prune() {
  const d = getDb();
  const del = d.prepare(
    'DELETE FROM predictions WHERE market = ? AND issue NOT IN (' +
    '  SELECT issue FROM predictions WHERE market = ? ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?' +
    ')'
  );
  for (const key of MARKETS) {
    try { del.run(key, key, MAX_RECORDS); } catch (e) { /* ignore */ }
  }
}

/** 由 formulaService 的 compute 调用：记录本期 + 结算往期 */
function sync(markets, drawMap) {
  if (!markets) return [];
  const settled = settle(drawMap);
  record('oe', markets.oe);
  record('bs', markets.bs);
  record('dg', markets.dg);
  prune();
  return settled;
}

/**
 * 连中/连错长度分布：按已复核期号升序切段，统计「恰好连中/连错 L 期」的出现次数。
 * 只统计 L≥2（单期中/错不算连长）；当前正在延续的一段也计入，后续延长会归到更长档。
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
    'FROM predictions WHERE market = ?'
  ).get(key);
  const total = Number(t.total) || 0;
  const settled = Number(t.settled) || 0;
  const hits = Number(t.hits) || 0;
  // 一次取全部已复核结果（升序），同时算近 30 期、当前连势与连长分布
  const asc = d.prepare(
    'SELECT hit FROM predictions WHERE market = ? AND settled = 1 ' +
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
    total,
    settled,
    hits,
    hitRate: pct(hits, settled),
    recent: last30.length,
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

function safeParse(s) {
  if (!s) return [];
  try { return JSON.parse(s); } catch (e) { return []; }
}

function recordOut(r) {
  return {
    issue: r.issue,
    at: fmtTime(r.updated_at || r.created_at),
    firstAt: fmtTime(r.created_at),
    pick: r.pick,
    pct: r.pct,
    level: r.level,
    pool: r.pool,
    mode: r.mode || null,
    counts: safeParse(r.counts),
    settled: !!r.settled,
    sum: r.settled ? r.sum : null,
    actual: r.settled ? r.actual : null,
    drawTime: r.settled ? r.draw_time : null,
    hit: r.settled && r.hit != null ? !!r.hit : null,
  };
}

/** 某市场的近期记录（含未开奖），供双组面板展示 */
function recent(key, limit = 10) {
  const d = getDb();
  const n = Math.max(1, Math.min(50, Number(limit) || 10));
  return d.prepare(
    'SELECT * FROM predictions WHERE market = ? ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
  ).all(key, n).map(recordOut);
}

function payload(limit = 100) {
  const d = getDb();
  const m = d.prepare("SELECT value FROM meta WHERE key = 'updated'").get();
  const out = {
    ok: true,
    updated: fmtTime(m ? Number(m.value) : 0),
    markets: {},
  };
  let drawIndex = null;
  try { drawIndex = require('./store').getStore().draws || {}; } catch (e) { drawIndex = {}; }
  const withDraw = (r) => {
    const o = recordOut(r);
    if (o.settled && drawIndex && drawIndex[o.issue]) {
      const draw = drawIndex[o.issue];
      o.nums = Array.isArray(draw.num) ? draw.num.slice(0, 3) : null;
      o.combo = draw.combo || null;
    }
    return o;
  };
  const sel = d.prepare(
    'SELECT * FROM predictions WHERE market = ? ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
  );
  for (const key of MARKETS) {
    out.markets[key] = {
      summary: summaryOf(key),
      records: sel.all(key, Math.max(1, Math.min(500, Number(limit) || 100))).map(withDraw),
    };
  }
  return out;
}

/* ---------------- 后台管理：日志检索 / 统计 / 清理 ---------------- */
const MARKET_NAMES = { oe: '单双', bs: '大小', dg: '双组' };

function adminStats() {
  const out = { total: 0, settled: 0, hits: 0, pending: 0, bestHit: 0, bestMiss: 0, markets: {} };
  for (const key of MARKETS) {
    const s = summaryOf(key);
    out.markets[key] = Object.assign({ name: MARKET_NAMES[key] }, s);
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
  if (q.group === '1' || q.group === 'issue') return adminIssuePage(q);
  const d = getDb();
  const market = MARKETS.indexOf(q.market) >= 0 ? q.market : 'all';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(100, Math.max(10, parseInt(q.limit || '25', 10) || 25));
  const where = [];
  const args = [];
  if (market !== 'all') { where.push('market = ?'); args.push(market); }
  const kw = String(q.q || '').trim();
  if (kw) { where.push('issue LIKE ?'); args.push('%' + kw + '%'); }
  if (q.result === 'hit') where.push('settled = 1 AND hit = 1');
  else if (q.result === 'miss') where.push('settled = 1 AND hit = 0');
  else if (q.result === 'pending') where.push('settled = 0');
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM predictions' + w).get(...args).n) || 0;
  const rows = d.prepare(
    'SELECT * FROM predictions' + w + ' ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
  ).all(...args, limit, (page - 1) * limit).map((r) => {
    const o = recordOut(r);
    o.market = r.market;
    o.marketName = MARKET_NAMES[r.market] || r.market;
    o.createdAt = r.created_at;
    o.settledAt = r.settled_at || 0;
    return o;
  });
  return { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)), rows, stats: adminStats() };
}

/** 后台日志：按期合并（同一期的单双 / 大小 / 双组放在一行） */
function adminIssuePage(q = {}) {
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
    'SELECT COUNT(*) AS n FROM (SELECT DISTINCT issue FROM predictions' + w + ')'
  ).get(...args).n) || 0;
  const issues = d.prepare(
    'SELECT issue, MIN(settled) AS any_pending FROM predictions' + w +
    ' GROUP BY issue ORDER BY any_pending ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
  ).all(...args, limit, (page - 1) * limit).map((r) => String(r.issue));

  const rows = [];
  if (issues.length) {
    const ph = issues.map(() => '?').join(',');
    const all = d.prepare(
      'SELECT * FROM predictions WHERE issue IN (' + ph + ') ORDER BY CAST(issue AS INTEGER) DESC, market'
    ).all(...issues);
    const map = new Map();
    for (const r of all) {
      let g = map.get(r.issue);
      if (!g) {
        g = {
          issue: String(r.issue), markets: {},
          createdAt: 0, updatedAt: 0, settledAt: 0,
          sum: null, drawTime: null,
          hits: 0, settledCount: 0, pendingCount: 0,
        };
        map.set(r.issue, g);
      }
      const o = recordOut(r);
      o.market = r.market;
      o.marketName = MARKET_NAMES[r.market] || r.market;
      o.createdAt = r.created_at;
      o.settledAt = r.settled_at || 0;
      g.markets[r.market] = o;
      g.createdAt = Math.max(g.createdAt, Number(r.created_at) || 0);
      g.updatedAt = Math.max(g.updatedAt, Number(r.updated_at) || 0);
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
      const g = map.get(issue);
      if (!g) continue;
      rows.push({
        issue: g.issue,
        at: fmtTime(g.updatedAt || g.createdAt),
        createdAt: g.createdAt,
        settledAt: g.settledAt,
        sum: g.sum,
        drawTime: g.drawTime,
        markets: g.markets,
        hits: g.hits,
        settledCount: g.settledCount,
        pendingCount: g.pendingCount,
      });
    }
  }

  return {
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    grouped: true,
    rows,
    stats: adminStats(),
  };
}

function clearLogs(market) {
  const d = getDb();
  let n = 0;
  if (MARKETS.indexOf(market) >= 0) {
    n = Number(d.prepare('DELETE FROM predictions WHERE market = ?').run(market).changes) || 0;
    d.prepare('DELETE FROM streaks WHERE market = ?').run(market);
  } else {
    n = Number(d.prepare('DELETE FROM predictions').run().changes) || 0;
    d.prepare('DELETE FROM streaks').run();
  }
  try { d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
  return n;
}

/* ---------------- 未来推演记录 ---------------- */
const PROJECTION_KEEP = 200;

function projOut(row) {
  let items = [];
  try { items = JSON.parse(row.items) || []; } catch (e) { items = []; }
  return {
    id: Number(row.id),
    baseIssue: String(row.base_issue),
    targetIssue: String(Number(row.base_issue) + 1),
    horizon: Number(row.horizon),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    model: row.model || null,
    source: row.source || null,
    status: row.status || 'pending',
    items,
    settledCount: Number(row.settled_count) || 0,
    hitPair: Number(row.hit_pair) || 0,
    hitOe: Number(row.hit_oe) || 0,
    hitBs: Number(row.hit_bs) || 0,
    frozen: (Number(row.settled_count) || 0) > 0,
  };
}

function getProjection(baseIssue, horizon) {
  const row = getDb().prepare('SELECT * FROM projections WHERE base_issue = ? AND horizon = ?')
    .get(String(baseIssue), Number(horizon));
  return row ? projOut(row) : null;
}

/** 写入一条推演记录；同 base+horizon 已有结算条目时冻结，不再改写 */
function saveProjection(run) {
  if (!run || !run.baseIssue || !Array.isArray(run.items) || !run.items.length) return null;
  const d = getDb();
  const base = String(run.baseIssue);
  const horizon = Number(run.horizon);
  const existing = d.prepare('SELECT settled_count FROM projections WHERE base_issue = ? AND horizon = ?')
    .get(base, horizon);
  if (existing && Number(existing.settled_count) > 0) return getProjection(base, horizon);
  const now = Date.now();
  const items = JSON.stringify(run.items);
  if (existing) {
    d.prepare(
      'UPDATE projections SET updated_at = ?, model = ?, source = ?, status = ?, items = ?, ' +
      'settled_count = 0, hit_pair = 0, hit_oe = 0, hit_bs = 0 WHERE base_issue = ? AND horizon = ?'
    ).run(now, run.model || null, run.source || null, run.status || 'pending', items, base, horizon);
  } else {
    d.prepare(
      'INSERT INTO projections (base_issue, horizon, created_at, updated_at, model, source, status, items) ' +
      'VALUES (?,?,?,?,?,?,?,?)'
    ).run(base, horizon, run.createdAt || now, now, run.model || null, run.source || null,
      run.status || 'pending', items);
  }
  touch(now);
  try {
    d.prepare(
      'DELETE FROM projections WHERE id NOT IN (SELECT id FROM projections ORDER BY id DESC LIMIT ?)'
    ).run(PROJECTION_KEEP);
  } catch (e) { /* ignore */ }
  return getProjection(base, horizon);
}

/** 用本地开奖逐期复核推演条目（未结算 → 已结算，只增不改） */
function settleProjections(drawMap) {
  if (!drawMap || !drawMap.size) return 0;
  const d = getDb();
  const rows = d.prepare("SELECT id, items FROM projections WHERE status != 'done'").all();
  if (!rows.length) return 0;
  const upd = d.prepare(
    'UPDATE projections SET items = ?, updated_at = ?, status = ?, settled_count = ?, ' +
    'hit_pair = ?, hit_oe = ?, hit_bs = ? WHERE id = ?'
  );
  let changed = 0;
  const now = Date.now();
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      let items = [];
      try { items = JSON.parse(r.items) || []; } catch (e) { items = []; }
      if (!items.length) continue;
      let dirty = false;
      let count = 0, hp = 0, ho = 0, hb = 0;
      for (const it of items) {
        if (!it.settled) {
          const draw = drawMap.get(String(it.issue));
          if (!draw || draw.sum == null) continue;
          const sum = Number(draw.sum);
          const actual = dabai.actualCombo(sum);
          it.settled = true;
          it.sum = sum;
          it.actual = actual;
          it.drawTime = draw.time || null;
          it.hit = dabai.judgePair(it.pair, sum) ? true : false;
          it.oeHit = it.oe === actual[1];
          it.bsHit = it.bs === actual[0];
          it.settledAt = now;
          dirty = true;
        }
        count++;
        if (it.hit) hp++;
        if (it.oeHit) ho++;
        if (it.bsHit) hb++;
      }
      if (!dirty) continue;
      upd.run(JSON.stringify(items), now, count >= items.length ? 'done' : 'partial',
        count, hp, ho, hb, r.id);
      changed++;
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  if (changed) touch(now);
  return changed;
}

function listProjections(limit = 20) {
  const rows = getDb().prepare('SELECT * FROM projections ORDER BY id DESC LIMIT ?')
    .all(Math.max(1, Math.min(200, Number(limit) || 20)));
  return rows.map(projOut);
}

function projectionSummary() {
  const rows = getDb().prepare(
    'SELECT COUNT(*) AS runs, SUM(settled_count) AS settled, SUM(horizon) AS planned, ' +
    'SUM(hit_pair) AS hp, SUM(hit_oe) AS ho, SUM(hit_bs) AS hb FROM projections'
  ).get();
  const runs = Number(rows.runs) || 0;
  const settled = Number(rows.settled) || 0;
  return {
    runs,
    settled,
    hitPair: Number(rows.hp) || 0,
    hitOe: Number(rows.ho) || 0,
    hitBs: Number(rows.hb) || 0,
    pairRate: settled ? Math.round((Number(rows.hp) / settled) * 1000) / 10 : null,
    oeRate: settled ? Math.round((Number(rows.ho) / settled) * 1000) / 10 : null,
    bsRate: settled ? Math.round((Number(rows.hb) / settled) * 1000) / 10 : null,
  };
}

function clearProjections() {
  const d = getDb();
  const n = Number(d.prepare('DELETE FROM projections').run().changes) || 0;
  touch(Date.now());
  return n;
}

function dbSize() {
  const f = (p) => { try { return fs.statSync(p).size; } catch (e) { return 0; } };
  return f(DB_FILE) + f(DB_FILE + '-wal') + f(DB_FILE + '-shm');
}

function vacuum() {
  try { getDb().exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
  getDb().exec('VACUUM');
  return dbSize();
}

module.exports = {
  load, save, sync, payload, recent, summaryOf, streakCount,
  adminStats, adminPage, clearLogs, dbSize, vacuum,
  getDb, actualOf, fmtTime, MARKETS,
  getProjection, saveProjection, settleProjections, listProjections,
  projectionSummary, clearProjections,
  DATA_FILE: DB_FILE,
};
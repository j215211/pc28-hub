'use strict';
/**
 * 方案卡独立账本 scheme_log（与 __rhythm、predictions、shadow_log 分离）
 *   - 每期记录面板上「最优预测方案」三张卡的算法名称、方向、融合方向、评分与池内占比
 *   - 开奖前刷新为最后一次赛前快照；开奖后用本地开奖逐卡复核命中并冻结
 *   - 只记录系统实时展示过的卡片，不做事后补录，也不回填历史
 *   - 同一期同一名次只保留一张卡；若卡片减少/消失会撤回该期未结算的多余名次
 *   - 提供分页历史、按名次/同向反向的命中统计，以及管理员清空
 */
const predictionLog = require('./predictionLog');
const dabai = require('./dabai');

const MARKETS = ['oe', 'bs'];
const MARKET_NAMES = { oe: '单双', bs: '大小' };
const MAX_ISSUES = 800;

let ready = false;

function getDb() {
  const d = predictionLog.getDb();
  if (ready) return d;
  d.exec(
    'CREATE TABLE IF NOT EXISTS scheme_log (' +
    '  market TEXT NOT NULL,' +
    '  issue TEXT NOT NULL,' +
    '  rank INTEGER NOT NULL,' +
    '  algo_id TEXT,' +
    '  algo_name TEXT,' +
    '  pred TEXT NOT NULL,' +
    '  fusion_pick TEXT,' +
    '  agree INTEGER,' +
    '  score REAL,' +
    '  support REAL,' +
    '  link TEXT,' +
    '  streak_dir TEXT,' +
    '  streak_len INTEGER,' +
    '  created_at INTEGER NOT NULL,' +
    '  updated_at INTEGER NOT NULL,' +
    '  settled INTEGER NOT NULL DEFAULT 0,' +
    '  sum INTEGER, actual TEXT, draw_time TEXT,' +
    '  hit INTEGER, settled_at INTEGER,' +
    '  PRIMARY KEY (market, issue, rank)' +
    ')'
  );
  // 旧表补列：算法详情链接 + 预测时连中/连错状态
  const cols = new Set(d.prepare('PRAGMA table_info(scheme_log)').all().map((c) => c.name));
  for (const [name, decl] of [['link', 'TEXT'], ['streak_dir', 'TEXT'], ['streak_len', 'INTEGER']]) {
    if (!cols.has(name)) d.exec('ALTER TABLE scheme_log ADD COLUMN ' + name + ' ' + decl);
  }
  d.exec('CREATE INDEX IF NOT EXISTS idx_scheme_issue ON scheme_log (issue)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_scheme_settled ON scheme_log (settled)');
  ready = true;
  return d;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

function actualOf(key, sum) {
  if (sum == null) return null;
  return key === 'oe' ? (sum % 2 ? '单' : '双') : (sum >= 14 ? '大' : '小');
}

function pct(a, b) {
  return b ? Math.round((a / b) * 1000) / 10 : null;
}

function dropPending(key, issue) {
  getDb().prepare(
    'DELETE FROM scheme_log WHERE market = ? AND issue = ? AND settled = 0'
  ).run(key, issue);
}

/** 写入/刷新某期卡片快照：同一名次开奖前覆盖，开奖后冻结 */
function record(key, issue, cards, fusionPick) {
  const d = getDb();
  const now = Date.now();
  const up = d.prepare(
    'INSERT INTO scheme_log (market, issue, rank, algo_id, algo_name, pred, fusion_pick, agree, score, support, link, streak_dir, streak_len, created_at, updated_at, settled) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0) ' +
    'ON CONFLICT(market, issue, rank) DO UPDATE SET ' +
    '  updated_at = excluded.updated_at, algo_id = excluded.algo_id, algo_name = excluded.algo_name, ' +
    '  pred = excluded.pred, fusion_pick = excluded.fusion_pick, agree = excluded.agree, ' +
    '  score = excluded.score, support = excluded.support, link = excluded.link, ' +
    '  streak_dir = excluded.streak_dir, streak_len = excluded.streak_len ' +
    'WHERE scheme_log.settled = 0'
  );
  d.exec('BEGIN');
  try {
    cards.forEach((c, i) => {
      const st = c.streak || {};
      up.run(
        key, issue, i + 1,
        c.id == null ? null : String(c.id),
        c.name == null ? null : String(c.name),
        String(c.pred),
        fusionPick || null,
        fusionPick ? (c.pred === fusionPick ? 1 : 0) : null,
        c.score == null ? null : Number(c.score),
        c.support == null ? null : Number(c.support),
        c.link == null ? null : String(c.link),
        st.dir === 'hit' || st.dir === 'miss' ? st.dir : null,
        st.len == null ? null : Number(st.len),
        now, now
      );
    });
    if (!cards.length) {
      d.prepare('DELETE FROM scheme_log WHERE market = ? AND issue = ? AND settled = 0').run(key, issue);
    } else {
      d.prepare('DELETE FROM scheme_log WHERE market = ? AND issue = ? AND rank > ? AND settled = 0')
        .run(key, issue, cards.length);
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

/** 用本地开奖复核未结算卡片；每期三卡一起结算 */
function settle(drawMap) {
  if (!drawMap || !drawMap.size) return [];
  const d = getDb();
  const rows = d.prepare('SELECT market, issue, rank, pred FROM scheme_log WHERE settled = 0').all();
  if (!rows.length) return [];
  const upd = d.prepare(
    'UPDATE scheme_log SET settled = 1, sum = ?, actual = ?, draw_time = ?, hit = ?, settled_at = ? ' +
    'WHERE market = ? AND issue = ? AND rank = ?'
  );
  const newly = [];
  const last = Date.now();
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(r.issue);
      if (!draw || draw.sum == null) continue;
      const hit = dabai.judge(r.pred, draw.sum);
      upd.run(draw.sum, actualOf(r.market, draw.sum), draw.time || null, hit ? 1 : 0, last,
        r.market, r.issue, r.rank);
      newly.push({
        market: r.market,
        issue: String(r.issue),
        rank: r.rank,
        pred: r.pred,
        hit: !!hit,
        sum: draw.sum,
        actual: actualOf(r.market, draw.sum),
      });
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  return newly;
}

/** compute() 调用：先复核往期，再记录本期三卡快照 */
function sync(markets, targetIssue, drawMap) {
  const settled = settle(drawMap);
  if (!markets || !targetIssue) return settled;
  const issue = String(targetIssue);
  for (const key of MARKETS) {
    const mk = markets[key];
    if (!mk) continue;
    const fusionPick = mk.fusion && mk.fusion.pick ? mk.fusion.pick : null;
    const cards = (mk.schemes || []).filter((c) => c && c.pred);
    if (!cards.length) { dropPending(key, issue); continue; }
    record(key, issue, cards, fusionPick);
  }
  prune();
  return settled;
}

function prune() {
  const d = getDb();
  const del = d.prepare(
    'DELETE FROM scheme_log WHERE market = ? AND issue NOT IN (' +
    '  SELECT issue FROM scheme_log WHERE market = ? GROUP BY issue ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?' +
    ')'
  );
  for (const key of MARKETS) {
    try { del.run(key, key, MAX_ISSUES); } catch (e) { /* ignore */ }
  }
}

function rankStat(map, rank) {
  const o = map.get(rank) || { n: 0, hits: 0 };
  return { rank, n: o.n, hits: o.hits, rate: pct(o.hits, o.n) };
}

/** 单玩法：整体卡片命中 + 名次 + 同向/反向 + 覆盖期数 */
function summaryOf(key) {
  const d = getDb();
  const rows = d.prepare(
    'SELECT issue, rank, agree, settled, hit FROM scheme_log WHERE market = ?'
  ).all(key);
  const issues = new Set();
  const settledIssues = new Set();
  const byRank = new Map();
  const groups = {
    agree: { n: 0, hits: 0 },
    dissent: { n: 0, hits: 0 },
  };
  let cardTotal = 0;
  let settled = 0;
  let hits = 0;
  for (const r of rows) {
    issues.add(String(r.issue));
    cardTotal += 1;
    if (r.settled) {
      settledIssues.add(String(r.issue));
      settled += 1;
      if (r.hit === 1) hits += 1;
    }
    if (!r.settled) continue;
    const g = byRank.get(r.rank) || { n: 0, hits: 0 };
    g.n += 1;
    if (r.hit === 1) g.hits += 1;
    byRank.set(r.rank, g);
    if (r.agree === 1) {
      groups.agree.n += 1;
      if (r.hit === 1) groups.agree.hits += 1;
    } else if (r.agree === 0) {
      groups.dissent.n += 1;
      if (r.hit === 1) groups.dissent.hits += 1;
    }
  }
  const ranks = [1, 2, 3].map((rank) => rankStat(byRank, rank));
  return {
    name: MARKET_NAMES[key],
    issues: issues.size,
    settledIssues: settledIssues.size,
    pending: issues.size - settledIssues.size,
    cards: cardTotal,
    settled,
    hits,
    hitRate: pct(hits, settled),
    ranks,
    agree: { n: groups.agree.n, hits: groups.agree.hits, rate: pct(groups.agree.hits, groups.agree.n) },
    dissent: { n: groups.dissent.n, hits: groups.dissent.hits, rate: pct(groups.dissent.hits, groups.dissent.n) },
  };
}

function cardOut(r) {
  return {
    rank: Number(r.rank) || 0,
    id: r.algo_id == null ? null : String(r.algo_id),
    name: r.algo_name || '',
    pred: r.pred,
    agree: r.agree == null ? null : r.agree === 1,
    score: r.score == null ? null : Number(r.score),
    support: r.support == null ? null : Number(r.support),
    link: r.link || null,
    streak: r.streak_dir
      ? { dir: r.streak_dir, len: Number(r.streak_len) || 0 }
      : null,
    settled: !!r.settled,
    hit: r.settled && r.hit != null ? r.hit === 1 : null,
  };
}

/** 前台历史页：按期分组，新期在前、待开奖置顶 */
function history(q = {}) {
  const d = getDb();
  const key = MARKETS.indexOf(q.market) >= 0 ? q.market : 'oe';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(50, Math.max(5, parseInt(q.limit || '15', 10) || 15));
  const total = Number(d.prepare(
    'SELECT COUNT(DISTINCT issue) AS n FROM scheme_log WHERE market = ?'
  ).get(key).n) || 0;
  const issues = d.prepare(
    'SELECT issue, MIN(settled) AS any_pending, MAX(updated_at) AS at ' +
    'FROM scheme_log WHERE market = ? GROUP BY issue ' +
    'ORDER BY any_pending ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
  ).all(key, limit, (page - 1) * limit);
  const rows = [];
  if (issues.length) {
    const ph = issues.map(() => '?').join(',');
    const all = d.prepare(
      'SELECT * FROM scheme_log WHERE market = ? AND issue IN (' + ph + ') ' +
      'ORDER BY CAST(issue AS INTEGER) DESC, rank ASC'
    ).all(key, ...issues.map((r) => String(r.issue)));
    const map = new Map();
    for (const r of all) {
      let g = map.get(String(r.issue));
      if (!g) {
        g = {
          issue: String(r.issue), at: '', updatedAt: 0, settled: !!r.settled,
          sum: null, actual: null, fusionPick: r.fusion_pick || null,
          cards: [], hits: 0, settledCount: 0,
        };
        map.set(String(r.issue), g);
      }
      if (r.fusion_pick) g.fusionPick = r.fusion_pick;
      g.updatedAt = Math.max(g.updatedAt, Number(r.updated_at) || 0);
      if (r.settled) {
        g.settledCount += 1;
        if (r.sum != null) g.sum = r.sum;
        if (r.actual) g.actual = r.actual;
        if (r.hit === 1) g.hits += 1;
      }
      g.cards.push(cardOut(r));
    }
    for (const r of issues) {
      const g = map.get(String(r.issue));
      if (!g) continue;
      g.settled = g.settledCount > 0 && g.settledCount === g.cards.length;
      g.at = fmtTime(g.updatedAt);
      rows.push(g);
    }
  }
  return {
    ok: true,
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

/**
 * 算法活跃度：最近 limitIssues 期（含待开奖的本期）该算法被选进三张卡的次数。
 * 数据完全来自本账本，可在卡片记录页逐期核对；样本不足 20 期时按实际期数返回。
 * @returns {{ issues: number, counts: Map<string, number> }} counts 的键：有 id 用 id，否则 'n:名称'
 */
function activity(key, limitIssues) {
  const d = getDb();
  const k = MARKETS.indexOf(key) >= 0 ? key : 'oe';
  const lim = Math.min(60, Math.max(1, parseInt(limitIssues || '20', 10) || 20));
  const issues = d.prepare(
    'SELECT issue FROM scheme_log WHERE market = ? GROUP BY issue ' +
    'ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
  ).all(k, lim).map((r) => String(r.issue));
  const counts = new Map();
  if (!issues.length) return { issues: 0, counts };
  const ph = issues.map(() => '?').join(',');
  const rows = d.prepare(
    'SELECT algo_id, algo_name, COUNT(*) AS n FROM scheme_log ' +
    'WHERE market = ? AND issue IN (' + ph + ') GROUP BY algo_id, algo_name'
  ).all(k, ...issues);
  for (const r of rows) {
    const ck = r.algo_id == null ? 'n:' + (r.algo_name || '') : String(r.algo_id);
    counts.set(ck, (counts.get(ck) || 0) + Number(r.n));
  }
  return { issues: issues.length, counts };
}

/** 后台清空：按玩法或全部 */
function clearLogs(marketKey) {
  const d = getDb();
  const key = MARKETS.indexOf(marketKey) >= 0 ? marketKey : '';
  if (key) {
    return Number(d.prepare('DELETE FROM scheme_log WHERE market = ?').run(key).changes) || 0;
  }
  return Number(d.prepare('DELETE FROM scheme_log').run().changes) || 0;
}

function load() {
  getDb();
}

module.exports = {
  load,
  sync,
  settle,
  summaryOf,
  activity,
  history,
  clearLogs,
  getDb,
  MARKETS,
  MARKET_NAMES,
};

'use strict';
/**
 * 模拟积分投注（纯模拟，不涉及真实资金）
 *
 * 赛道 = 算法来源 × 玩法，各自独立起赛、独立积分：
 *   builtin   内置共识（四路历史匹配融合）
 *   rhythm    规律分析（__rhythm 推荐）
 *   upstream  上游推荐（实时上游共识 / 双组）
 * 玩法：oe 单双、bs 大小、dg 双组（覆盖两组四象）。
 *
 * 规则：
 *   - 每期开奖前，各赛道按当前推荐落注；同一期只保留一条待结算注单，开奖后冻结。
 *   - 下注策略可选 flat（固定）/ loss（连错加倍）/ balance（按权益百分比）/ conf（按推荐强度）。
 *     所有策略都受单注上下限与「单注不超过权益百分比」约束。
 *   - 赔率按玩法配置（默认 单双/大小 1.96、双组 1.88），命中盈利 = 注额 ×（赔率 - 1），未中扣注额。
 *   - 每轮会话有初始积分、止盈 / 止损 / 轮数上限；触发即结束并记录峰值盈利与最大回撤，
 *     启用「自动续轮」时立即开启下一轮（积分重置为初始值），历史会话与注单永久留档。
 *   - 只记录系统实时生成过的推荐，不做事后补录。
 * 数据存放在 data/predictions.db（sim_sessions / sim_bets），与真实开奖账本同库不同表。
 */
const predictionLog = require('./predictionLog');
const dabai = require('./dabai');
const settings = require('./settings');

const LANES = [
  { key: 'bi_dg', source: 'builtin', market: 'dg' },
  { key: 'bi_oe', source: 'builtin', market: 'oe' },
  { key: 'bi_bs', source: 'builtin', market: 'bs' },
  { key: 'rh_dg', source: 'rhythm', market: 'dg' },
  { key: 'rh_oe', source: 'rhythm', market: 'oe' },
  { key: 'rh_bs', source: 'rhythm', market: 'bs' },
  { key: 'up_dg', source: 'upstream', market: 'dg' },
  { key: 'up_oe', source: 'upstream', market: 'oe' },
  { key: 'up_bs', source: 'upstream', market: 'bs' },
];
const LANE_BY_KEY = {};
LANES.forEach((l) => { LANE_BY_KEY[l.key] = l; });
const SOURCE_NAMES = { builtin: '内置共识', rhythm: '规律分析', upstream: '上游推荐' };
const MARKET_NAMES = { oe: '单双', bs: '大小', dg: '双组' };
const DEFAULT_LANES = ['bi_dg', 'rh_dg', 'up_dg'];
const MODE_NAMES = { flat: '固定注', loss: '连错加倍', balance: '权益百分比', conf: '推荐强度' };
const END_NAMES = { take_profit: '止盈', stop_loss: '止损', rounds: '轮数上限', bust: '爆仓', manual: '手动结束' };
const MAX_BETS = 8000;
const MAX_SESSIONS = 1200;

let ready = false;

function getDb() {
  const d = predictionLog.getDb();
  if (ready) return d;
  d.exec(
    'CREATE TABLE IF NOT EXISTS sim_sessions (' +
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  lane TEXT NOT NULL,' +
    '  seq INTEGER NOT NULL,' +
    '  start_points INTEGER NOT NULL,' +
    '  end_points INTEGER,' +
    "  status TEXT NOT NULL DEFAULT 'active'," +
    '  started_at INTEGER NOT NULL,' +
    '  ended_at INTEGER,' +
    '  end_reason TEXT,' +
    '  start_issue TEXT,' +
    '  end_issue TEXT,' +
    '  rounds INTEGER NOT NULL DEFAULT 0,' +
    '  wins INTEGER NOT NULL DEFAULT 0,' +
    '  losses INTEGER NOT NULL DEFAULT 0,' +
    '  staked INTEGER NOT NULL DEFAULT 0,' +
    '  profit INTEGER NOT NULL DEFAULT 0,' +
    '  peak INTEGER,' +
    '  trough INTEGER,' +
    '  peak_profit INTEGER NOT NULL DEFAULT 0,' +
    '  max_drawdown INTEGER NOT NULL DEFAULT 0,' +
    '  config TEXT,' +
    '  UNIQUE (lane, seq)' +
    ')'
  );
  d.exec('CREATE INDEX IF NOT EXISTS idx_sim_sess_lane ON sim_sessions (lane, status)');
  d.exec(
    'CREATE TABLE IF NOT EXISTS sim_bets (' +
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  lane TEXT NOT NULL,' +
    '  session_id INTEGER NOT NULL,' +
    '  issue TEXT NOT NULL,' +
    '  market TEXT NOT NULL,' +
    '  pick TEXT NOT NULL,' +
    '  cells TEXT,' +
    '  pct REAL,' +
    '  stake INTEGER NOT NULL,' +
    '  odds REAL NOT NULL,' +
    '  conf REAL,' +
    '  mult REAL,' +
    "  status TEXT NOT NULL DEFAULT 'pending'," +
    '  created_at INTEGER NOT NULL,' +
    '  updated_at INTEGER NOT NULL,' +
    '  settled_at INTEGER,' +
    '  sum INTEGER,' +
    '  actual TEXT,' +
    '  hit INTEGER,' +
    '  profit INTEGER,' +
    '  balance_before INTEGER,' +
    '  balance_after INTEGER,' +
    '  UNIQUE (lane, issue)' +
    ')'
  );
  d.exec('CREATE INDEX IF NOT EXISTS idx_sim_bet_session ON sim_bets (session_id)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_sim_bet_status ON sim_bets (status)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_sim_bet_issue ON sim_bets (issue)');
  d.exec('CREATE TABLE IF NOT EXISTS sim_meta (key TEXT PRIMARY KEY, value TEXT)');
  ready = true;
  return d;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** 规范化设置 → 运行时配置；字段缺失时回落到内置默认值 */
function config() {
  const s = settings.all();
  const mode = MODE_NAMES[s.sim_stake_mode] ? s.sim_stake_mode : 'loss';
  let lanes = String(s.sim_lanes == null ? DEFAULT_LANES.join(',') : s.sim_lanes)
    .split(',').map((x) => x.trim()).filter((x) => LANE_BY_KEY[x]);
  lanes = Array.from(new Set(lanes));
  return {
    enabled: s.sim_enabled !== false,
    startPoints: clamp(num(s.sim_start_points, 10000), 100, 10000000),
    stakeMode: mode,
    modeName: MODE_NAMES[mode],
    baseStake: clamp(num(s.sim_base_stake, 100), 1, 1000000),
    lossMult: clamp(num(s.sim_loss_mult, 2), 1, 10),
    maxMult: clamp(num(s.sim_max_mult, 8), 1, 100),
    stakePct: clamp(num(s.sim_stake_pct, 2), 1, 50),
    confSpan: clamp(num(s.sim_conf_span, 20), 5, 100),
    minStake: clamp(num(s.sim_min_stake, 20), 1, 100000),
    maxStake: clamp(num(s.sim_max_stake, 2000), 1, 1000000),
    maxPct: clamp(num(s.sim_max_pct, 25), 1, 100),
    odds: {
      oe: clamp(num(s.sim_odds_oe, 1.96), 1.01, 10),
      bs: clamp(num(s.sim_odds_bs, 1.96), 1.01, 10),
      dg: clamp(num(s.sim_odds_dg, 1.88), 1.01, 10),
    },
    takeProfit: clamp(num(s.sim_take_profit, 1000), 0, 10000000),
    stopLoss: clamp(num(s.sim_stop_loss, 800), 0, 10000000),
    maxRounds: clamp(num(s.sim_max_rounds, 100), 0, 10000),
    autoNext: s.sim_auto_next !== false,
    lanes,
  };
}

/** 公开配置（不含内部实现细节） */
function publicConfig(c) {
  c = c || config();
  return {
    enabled: c.enabled,
    startPoints: c.startPoints,
    stakeMode: c.stakeMode,
    modeName: c.modeName,
    baseStake: c.baseStake,
    lossMult: c.lossMult,
    maxMult: c.maxMult,
    stakePct: c.stakePct,
    confSpan: c.confSpan,
    minStake: c.minStake,
    maxStake: c.maxStake,
    maxPct: c.maxPct,
    odds: c.odds,
    takeProfit: c.takeProfit,
    stopLoss: c.stopLoss,
    maxRounds: c.maxRounds,
    autoNext: c.autoNext,
    lanes: c.lanes,
  };
}

/** 推荐 → 可下注落点；oe/bs 需要方向，dg 需要两组四象 */
function pickFrom(market, src) {
  if (!src) return null;
  if (market === 'dg') {
    let cells = Array.isArray(src.cells) ? src.cells.slice(0, 2) : null;
    const pick = src.pick ? String(src.pick) : (cells ? cells.join('+') : '');
    if (!cells) cells = pick.split(/[+＋/、,，]/).map((x) => x.trim()).filter(Boolean);
    cells = cells.filter((x) => ['大单', '大双', '小单', '小双'].includes(x));
    if (cells.length !== 2) return null;
    const pct = num(src.pct, num(src.base, null));
    return { pick: cells.join('+'), cells: cells.join(','), pct: pct == null ? null : pct };
  }
  const ok = market === 'oe' ? ['单', '双'] : ['大', '小'];
  const pick = String(src.pick || src.pred || '').trim();
  if (!ok.includes(pick)) return null;
  let pct = num(src.pct, null);
  if (pct != null && pct > 0 && pct <= 1) pct *= 100;
  return { pick, cells: null, pct };
}

function sessionRow(lane, seq) {
  return getDb().prepare('SELECT * FROM sim_sessions WHERE lane = ? AND seq = ?').get(lane, seq) || null;
}

function activeSession(lane) {
  return getDb().prepare(
    "SELECT * FROM sim_sessions WHERE lane = ? AND status = 'active' ORDER BY seq DESC LIMIT 1"
  ).get(lane) || null;
}

/** 会话已结算注单聚合（含运行中的权益曲线） */
function aggregateRows(rows, start) {
  let balance = start;
  let peak = start;
  let trough = start;
  let maxDD = 0;
  let rounds = 0;
  let wins = 0;
  let losses = 0;
  let staked = 0;
  for (const r of rows) {
    const p = Number(r.profit) || 0;
    balance += p;
    rounds += 1;
    staked += Number(r.stake) || 0;
    if (r.hit === 1) wins += 1; else losses += 1;
    if (balance > peak) peak = balance;
    if (balance < trough) trough = balance;
    if (peak - balance > maxDD) maxDD = peak - balance;
  }
  return {
    balance, peak, trough, maxDD, rounds, wins, losses, staked,
    profit: balance - start,
    peakProfit: peak - start,
  };
}

function sessionAgg(session) {
  if (!session) return null;
  const rows = getDb().prepare(
    "SELECT profit, stake, hit FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id"
  ).all(session.id);
  const agg = aggregateRows(rows, Number(session.start_points) || 0);
  if (session.status !== 'active') {
    // 已结束会话以落库结果为准（裁剪注单前留存）
    agg.balance = Number(session.end_points) || agg.balance;
    agg.profit = agg.balance - (Number(session.start_points) || 0);
    agg.peak = Number(session.peak) || agg.peak;
    agg.peakProfit = Number(session.peak_profit) || agg.profit;
    agg.maxDD = Number(session.max_drawdown) || agg.maxDD;
  }
  return agg;
}

function openSession(lane, c) {
  const d = getDb();
  const last = d.prepare('SELECT MAX(seq) AS n FROM sim_sessions WHERE lane = ?').get(lane);
  const seq = (Number(last && last.n) || 0) + 1;
  const now = Date.now();
  const cfgTxt = JSON.stringify({
    mode: c.stakeMode, base: c.baseStake, lossMult: c.lossMult, maxMult: c.maxMult,
    tp: c.takeProfit, sl: c.stopLoss, maxRounds: c.maxRounds, odds: c.odds,
  });
  const r = d.prepare(
    'INSERT INTO sim_sessions (lane, seq, start_points, status, started_at, config) ' +
    "VALUES (?,?,?,'active',?,?)"
  ).run(lane, seq, Math.round(c.startPoints), now, cfgTxt);
  touch(now);
  return sessionRow(lane, seq) || { id: Number(r.lastInsertRowid), lane, seq, start_points: c.startPoints, status: 'active' };
}

function touch(ts) {
  getDb().prepare(
    "INSERT INTO sim_meta (key, value) VALUES ('updated', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(String(ts || Date.now()));
}

/** 活跃会话的连续未中次数（用于加倍策略） */
function lossStreak(sessionId) {
  const rows = getDb().prepare(
    "SELECT hit FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id DESC LIMIT 30"
  ).all(sessionId);
  let n = 0;
  for (const r of rows) {
    if (r.hit === 1) break;
    n += 1;
  }
  return n;
}

/** 动态注额：策略 + 单注上下限 + 权益占比上限 */
function stakeOf(c, market, agg, streak, pct) {
  let stake = c.baseStake;
  let mult = 1;
  if (c.stakeMode === 'loss') {
    mult = Math.min(Math.pow(c.lossMult, streak), c.maxMult);
    stake = c.baseStake * mult;
  } else if (c.stakeMode === 'balance') {
    stake = agg.balance * (c.stakePct / 100);
  } else if (c.stakeMode === 'conf') {
    const base = market === 'dg' ? 53.8 : 50;
    const edge = pct == null ? 0 : (pct - base) / c.confSpan;
    const conf = clamp(1 + edge, 0.5, 2);
    mult = conf;
    stake = c.baseStake * conf;
  }
  stake = Math.round(stake);
  stake = clamp(stake, c.minStake, c.maxStake);
  const cap = Math.floor(agg.balance * (c.maxPct / 100));
  if (cap > 0) stake = Math.min(stake, cap);
  if (stake < 1 || stake > agg.balance) return 0;
  return stake;
}

/** 推荐翻转为观望时撤回该期尚未结算的注单 */
function dropPending(laneKey, issue) {
  getDb().prepare(
    "DELETE FROM sim_bets WHERE lane = ? AND issue = ? AND status = 'pending'"
  ).run(laneKey, issue);
}

/** 落注（同一期开奖前可刷新推荐与注额，开奖后冻结） */
function place(laneKey, issue, src, c) {
  const lane = LANE_BY_KEY[laneKey];
  if (!lane || !issue) return null;
  // 规律分析给出「分歧观望」：参考方向不再落注，撤回尚未结算的注单
  if (src && src.watch) {
    dropPending(laneKey, issue);
    return null;
  }
  const p = pickFrom(lane.market, src);
  if (!p) return null;
  const d = getDb();
  const exist = d.prepare('SELECT * FROM sim_bets WHERE lane = ? AND issue = ?').get(laneKey, issue);
  if (exist && exist.status !== 'pending') return null;
  let session = exist ? { id: exist.session_id } : activeSession(laneKey);
  if (!session) session = openSession(laneKey, c);
  const full = d.prepare('SELECT * FROM sim_sessions WHERE id = ?').get(session.id);
  if (!full) return null;
  const agg = sessionAgg(full);
  const streak = lossStreak(full.id);
  const stake = stakeOf(c, lane.market, agg, streak, p.pct);
  if (!stake) return null;
  const odds = c.odds[lane.market];
  const now = Date.now();
  const conf = p.pct == null ? 1 : clamp(1 + ((p.pct - (lane.market === 'dg' ? 53.8 : 50)) / c.confSpan), 0.5, 2);
  const mult = c.stakeMode === 'loss'
    ? Math.min(Math.pow(c.lossMult, streak), c.maxMult)
    : (c.stakeMode === 'conf' ? conf : 1);
  if (exist) {
    d.prepare(
      'UPDATE sim_bets SET pick = ?, cells = ?, pct = ?, stake = ?, odds = ?, conf = ?, mult = ?, ' +
      'updated_at = ?, balance_before = ? WHERE id = ? AND status = \'pending\''
    ).run(p.pick, p.cells, p.pct, stake, odds, Math.round(conf * 100) / 100, Math.round(mult * 100) / 100,
      now, agg.balance, exist.id);
  } else {
    d.prepare(
      'INSERT INTO sim_bets (lane, session_id, issue, market, pick, cells, pct, stake, odds, conf, mult, ' +
      'status, created_at, updated_at, balance_before) VALUES (?,?,?,?,?,?,?,?,?,?,?,\'pending\',?,?,?)'
    ).run(laneKey, session.id, issue, lane.market, p.pick, p.cells, p.pct, stake, odds,
      Math.round(conf * 100) / 100, Math.round(mult * 100) / 100, now, now, agg.balance);
  }
  try {
    d.prepare(
      'UPDATE sim_sessions SET start_issue = ? WHERE id = ? AND (start_issue IS NULL OR CAST(start_issue AS INTEGER) > CAST(? AS INTEGER))'
    ).run(String(issue), session.id, String(issue));
  } catch (e) { /* ignore */ }
  d.prepare(
    'UPDATE sim_sessions SET end_issue = ? WHERE id = ? AND (end_issue IS NULL OR CAST(end_issue AS INTEGER) < CAST(? AS INTEGER))'
  ).run(String(issue), session.id, String(issue));
  touch(now);
  return { lane: laneKey, issue: String(issue), stake, pick: p.pick };
}

/** 结算并维护会话生命周期；返回本次新结算注单 */
function settle(drawMap, c) {
  if (!drawMap || !drawMap.size) return [];
  const d = getDb();
  const rows = d.prepare("SELECT * FROM sim_bets WHERE status = 'pending'").all();
  if (!rows.length) return [];
  const upd = d.prepare(
    'UPDATE sim_bets SET status = \'settled\', settled_at = ?, sum = ?, actual = ?, hit = ?, profit = ?, balance_after = ? ' +
    'WHERE id = ?'
  );
  const newly = [];
  const sessions = new Set();
  const now = Date.now();
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(String(r.issue));
      if (!draw || draw.sum == null) continue;
      const hit = r.market === 'dg' ? dabai.judgePair(r.pick, draw.sum) : dabai.judge(r.pick, draw.sum);
      const actual = r.market === 'dg'
        ? dabai.actualCombo(draw.sum)
        : (r.market === 'oe' ? (draw.sum % 2 ? '单' : '双') : (draw.sum >= 14 ? '大' : '小'));
      const profit = hit ? Math.round(Number(r.stake) * (Number(r.odds) - 1)) : -Number(r.stake);
      const before = Number(r.balance_before) || 0;
      upd.run(now, draw.sum, actual, hit ? 1 : 0, profit, before + profit, r.id);
      sessions.add(r.session_id);
      newly.push({
        id: r.id,
        lane: r.lane,
        issue: String(r.issue),
        market: r.market,
        pick: r.pick,
        stake: Number(r.stake),
        odds: Number(r.odds),
        hit: !!hit,
        profit,
        sum: draw.sum,
        actual,
      });
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  if (!newly.length) return [];
  for (const id of sessions) {
    try { refreshSession(id, c); } catch (e) { console.error('[sim] 会话刷新失败：' + e.message); }
  }
  try { prune(); } catch (e) { /* ignore */ }
  touch(now);
  return newly;
}

/** 汇总会话并判断是否触发结束条件；结束后按配置自动开启下一轮 */
function refreshSession(sessionId, c) {
  const d = getDb();
  const s = d.prepare('SELECT * FROM sim_sessions WHERE id = ?').get(sessionId);
  if (!s) return;
  const rows = d.prepare(
    "SELECT id, profit, stake, hit FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id"
  ).all(sessionId);
  const agg = aggregateRows(rows, Number(s.start_points) || 0);
  // 回放权益曲线，修正每条注单的余额前后值（多期补结算时也保持一致）
  let run = Number(s.start_points) || 0;
  const updBal = d.prepare('UPDATE sim_bets SET balance_before = ?, balance_after = ? WHERE id = ?');
  for (const r of rows) {
    updBal.run(run, run + (Number(r.profit) || 0), r.id);
    run += Number(r.profit) || 0;
  }
  let reason = null;
  if (agg.balance <= 0) reason = 'bust';
  else if (c.takeProfit > 0 && agg.profit >= c.takeProfit) reason = 'take_profit';
  else if (c.stopLoss > 0 && -agg.profit >= c.stopLoss) reason = 'stop_loss';
  else if (c.maxRounds > 0 && agg.rounds >= c.maxRounds) reason = 'rounds';
  if (s.status === 'active' && reason) {
    d.prepare(
      'UPDATE sim_sessions SET status = \'ended\', ended_at = ?, end_reason = ?, end_points = ?, ' +
      'rounds = ?, wins = ?, losses = ?, staked = ?, profit = ?, peak = ?, trough = ?, ' +
      'peak_profit = ?, max_drawdown = ? WHERE id = ?'
    ).run(Date.now(), reason, agg.balance, agg.rounds, agg.wins, agg.losses, agg.staked,
      agg.profit, agg.peak, agg.trough, agg.peakProfit, agg.maxDD, sessionId);
    if (c.enabled && c.autoNext) {
      try { openSession(s.lane, c); } catch (e) { console.error('[sim] 自动续轮失败：' + e.message); }
    }
  } else if (s.status === 'active') {
    d.prepare(
      'UPDATE sim_sessions SET rounds = ?, wins = ?, losses = ?, staked = ?, profit = ?, ' +
      'peak = ?, trough = ?, peak_profit = ?, max_drawdown = ? WHERE id = ?'
    ).run(agg.rounds, agg.wins, agg.losses, agg.staked, agg.profit,
      agg.peak, agg.trough, agg.peakProfit, agg.maxDD, sessionId);
  }
}

/** 入场：先结算往期，再为 targetIssue 落注（仅传入的来源赛道会更新） */
function sync(drawMap, targetIssue, sources) {
  const c = config();
  if (!c.enabled) {
    const settled = settle(drawMap, c);
    return settled;
  }
  const settled = settle(drawMap, c);
  if (!targetIssue) return settled;
  const issue = String(targetIssue);
  const bySource = {
    builtin: sources && sources.builtin,
    rhythm: sources && sources.rhythm,
    upstream: sources && sources.upstream,
  };
  for (const lane of LANES) {
    if (c.lanes.indexOf(lane.key) < 0) continue;
    const srcSet = bySource[lane.source];
    if (!srcSet) continue;
    try { place(lane.key, issue, srcSet[lane.market], c); } catch (e) { console.error('[sim] 落注失败：' + e.message); }
  }
  return settled;
}

function prune() {
  const d = getDb();
  d.prepare(
    "DELETE FROM sim_bets WHERE status = 'settled' AND id NOT IN " +
    "(SELECT id FROM sim_bets ORDER BY id DESC LIMIT " + MAX_BETS + ')'
  ).run();
  d.prepare(
    "DELETE FROM sim_sessions WHERE status = 'ended' AND id NOT IN " +
    '(SELECT id FROM sim_sessions ORDER BY id DESC LIMIT ' + MAX_SESSIONS + ')'
  ).run();
}

function betOut(r) {
  return {
    id: r.id,
    lane: r.lane,
    laneName: laneName(r.lane),
    issue: String(r.issue),
    market: r.market,
    marketName: MARKET_NAMES[r.market] || r.market,
    pick: r.pick,
    cells: r.cells ? String(r.cells).split(',') : null,
    pct: r.pct == null ? null : Number(r.pct),
    stake: Number(r.stake),
    odds: Number(r.odds),
    mult: r.mult == null ? null : Number(r.mult),
    status: r.status,
    at: fmtTime(r.updated_at || r.created_at),
    settledAt: r.settled_at ? fmtTime(r.settled_at) : '',
    sum: r.sum == null ? null : Number(r.sum),
    actual: r.actual || null,
    hit: r.hit == null ? null : r.hit === 1,
    profit: r.profit == null ? null : Number(r.profit),
    balanceBefore: r.balance_before == null ? null : Number(r.balance_before),
    balanceAfter: r.balance_after == null ? null : Number(r.balance_after),
  };
}

function laneMeta(laneKey) {
  const l = LANE_BY_KEY[laneKey];
  if (!l) return { key: laneKey, label: laneKey, sourceName: '', marketName: '' };
  return {
    key: l.key,
    source: l.source,
    market: l.market,
    sourceName: SOURCE_NAMES[l.source] || l.source,
    marketName: MARKET_NAMES[l.market] || l.market,
    label: (SOURCE_NAMES[l.source] || l.source) + ' · ' + (MARKET_NAMES[l.market] || l.market),
  };
}
function laneName(laneKey) {
  const m = laneMeta(laneKey);
  return m.label;
}

function sessionOut(s) {
  const agg = sessionAgg(s);
  const m = laneMeta(s.lane);
  return {
    id: s.id,
    lane: s.lane,
    laneName: m.label,
    seq: Number(s.seq) || 0,
    startPoints: Number(s.start_points) || 0,
    balance: agg ? agg.balance : Number(s.start_points) || 0,
    profit: agg ? agg.profit : 0,
    peak: agg ? agg.peak : Number(s.start_points) || 0,
    peakProfit: agg ? agg.peakProfit : 0,
    maxDrawdown: agg ? agg.maxDD : 0,
    rounds: agg ? agg.rounds : 0,
    wins: agg ? agg.wins : 0,
    losses: agg ? agg.losses : 0,
    staked: agg ? agg.staked : 0,
    status: s.status,
    startedAt: fmtTime(s.started_at),
    endedAt: s.ended_at ? fmtTime(s.ended_at) : '',
    endReason: s.end_reason || '',
    endName: s.end_reason ? (END_NAMES[s.end_reason] || s.end_reason) : '',
    startIssue: s.start_issue ? String(s.start_issue) : null,
    endIssue: s.end_issue ? String(s.end_issue) : null,
  };
}

/** 公共面板数据：启用赛道的当前会话、待结算注单、最近投注、最近会话与累计汇总 */
function payload() {
  const d = getDb();
  const c = config();
  const out = {
    ok: true,
    enabled: c.enabled,
    config: publicConfig(c),
    updated: fmtTime(Date.now()),
    targetIssue: null,
    lanes: [],
    catalog: laneCatalog(),
    recent: [],
    sessions: [],
    totals: {},
    labels: { sources: SOURCE_NAMES, markets: MARKET_NAMES, modes: MODE_NAMES, ends: END_NAMES },
  };
  const active = c.enabled ? c.lanes : [];
  let balance = 0;
  let start = 0;
  let profit = 0;
  let peakProfit = 0;
  let pending = 0;
  for (const key of active) {
    const meta = laneMeta(key);
    const s = activeSession(key);
    const sess = s ? sessionOut(s) : null;
    const pend = d.prepare(
      "SELECT * FROM sim_bets WHERE lane = ? AND status = 'pending' ORDER BY id DESC LIMIT 1"
    ).get(key);
    const last = d.prepare(
      "SELECT * FROM sim_bets WHERE lane = ? AND status = 'settled' ORDER BY id DESC LIMIT 1"
    ).get(key);
    const streak = s ? lossStreak(s.id) : 0;
    if (sess) {
      balance += sess.balance;
      start += sess.startPoints;
      profit += sess.profit;
      peakProfit += sess.peakProfit;
    }
    if (pend) pending += 1;
    out.lanes.push(Object.assign({}, meta, {
      enabled: true,
      session: sess,
      pending: pend ? betOut(pend) : null,
      last: last ? betOut(last) : null,
      lossStreak: streak,
      nextMult: Math.min(Math.pow(c.lossMult, streak), c.maxMult),
    }));
  }
  out.totals = {
    lanes: active.length,
    balance,
    start,
    profit,
    peakProfit,
    pending,
  };
  const cum = d.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(hit), 0) AS wins, COALESCE(SUM(stake), 0) AS staked, " +
    'COALESCE(SUM(profit), 0) AS profit FROM sim_bets WHERE status = \'settled\''
  ).get();
  const sessN = d.prepare('SELECT COUNT(*) AS n FROM sim_sessions').get();
  const activeN = d.prepare("SELECT COUNT(*) AS n FROM sim_sessions WHERE status = 'active'").get();
  const settledN = Number(cum.n) || 0;
  const wins = Number(cum.wins) || 0;
  out.totals.cum = {
    settled: settledN,
    wins,
    losses: settledN - wins,
    hitRate: settledN ? Math.round((wins / settledN) * 1000) / 10 : null,
    staked: Number(cum.staked) || 0,
    profit: Number(cum.profit) || 0,
    sessions: Number(sessN.n) || 0,
    activeSessions: Number(activeN.n) || 0,
  };
  out.recent = d.prepare(
    "SELECT * FROM sim_bets WHERE status = 'settled' ORDER BY id DESC LIMIT 12"
  ).all().map(betOut);
  out.sessions = d.prepare(
    'SELECT * FROM sim_sessions ORDER BY id DESC LIMIT 10'
  ).all().map(sessionOut);
  const next = d.prepare(
    "SELECT MAX(CAST(issue AS INTEGER)) AS n FROM sim_bets WHERE status = 'pending'"
  ).get();
  if (next && next.n != null) out.targetIssue = String(next.n);
  else if (out.recent.length && out.recent[0].issue) out.targetIssue = String(Number(out.recent[0].issue) + 1);
  return out;
}

/* ---------------- 历史（前台分页） ---------------- */
function historyBets(q) {
  q = q || {};
  const d = getDb();
  const lane = LANE_BY_KEY[q.lane] ? q.lane : 'all';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = clamp(parseInt(q.limit || '20', 10) || 20, 10, 50);
  const where = [];
  const args = [];
  if (lane !== 'all') { where.push('lane = ?'); args.push(lane); }
  if (q.result === 'hit') where.push('status = \'settled\' AND hit = 1');
  else if (q.result === 'miss') where.push('status = \'settled\' AND hit = 0');
  else if (q.result === 'pending') where.push('status = \'pending\'');
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM sim_bets' + w).get(...args).n) || 0;
  const rows = d.prepare(
    'SELECT * FROM sim_bets' + w + " ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC LIMIT ? OFFSET ?"
  ).all(...args, limit, (page - 1) * limit).map(betOut);
  return {
    lane,
    laneName: lane === 'all' ? '全部赛道' : laneName(lane),
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    rows,
  };
}

function historySessions(q) {
  q = q || {};
  const d = getDb();
  const lane = LANE_BY_KEY[q.lane] ? q.lane : 'all';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = clamp(parseInt(q.limit || '20', 10) || 20, 10, 50);
  const where = [];
  const args = [];
  if (lane !== 'all') { where.push('lane = ?'); args.push(lane); }
  if (q.status === 'active') where.push("status = 'active'");
  else if (q.status === 'ended') where.push("status = 'ended'");
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM sim_sessions' + w).get(...args).n) || 0;
  const rows = d.prepare(
    'SELECT * FROM sim_sessions' + w + " ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, id DESC LIMIT ? OFFSET ?"
  ).all(...args, limit, (page - 1) * limit).map(sessionOut);
  return {
    lane,
    laneName: lane === 'all' ? '全部赛道' : laneName(lane),
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    rows,
  };
}

/* ---------------- 后台 ---------------- */
function adminStats() {
  const d = getDb();
  const cum = d.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(hit), 0) AS wins, COALESCE(SUM(stake), 0) AS staked, " +
    'COALESCE(SUM(profit), 0) AS profit FROM sim_bets WHERE status = \'settled\''
  ).get();
  const pending = d.prepare("SELECT COUNT(*) AS n FROM sim_bets WHERE status = 'pending'").get();
  const sess = d.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(status = 'active'), 0) AS active FROM sim_sessions"
  ).get();
  const best = d.prepare(
    "SELECT lane, seq, profit, peak_profit, end_reason FROM sim_sessions WHERE status = 'ended' " +
    'ORDER BY profit DESC LIMIT 1'
  ).get();
  const worst = d.prepare(
    "SELECT lane, seq, profit, max_drawdown, end_reason FROM sim_sessions WHERE status = 'ended' " +
    'ORDER BY profit ASC LIMIT 1'
  ).get();
  const settled = Number(cum.n) || 0;
  return {
    settled,
    wins: Number(cum.wins) || 0,
    hitRate: settled ? Math.round((Number(cum.wins) / settled) * 1000) / 10 : null,
    staked: Number(cum.staked) || 0,
    profit: Number(cum.profit) || 0,
    pending: Number(pending.n) || 0,
    sessions: Number(sess.n) || 0,
    activeSessions: Number(sess.active) || 0,
    best: best ? Object.assign({ laneName: laneName(best.lane) }, best) : null,
    worst: worst ? Object.assign({ laneName: laneName(worst.lane) }, worst) : null,
  };
}

function adminRecent(limit) {
  const n = clamp(Number(limit) || 12, 5, 50);
  return getDb().prepare(
    "SELECT * FROM sim_sessions ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, id DESC LIMIT ?"
  ).all(n).map(sessionOut);
}

function clearAll() {
  const d = getDb();
  const bets = Number(d.prepare('DELETE FROM sim_bets').run().changes) || 0;
  const sessions = Number(d.prepare('DELETE FROM sim_sessions').run().changes) || 0;
  touch(Date.now());
  return { bets, sessions };
}

function laneCatalog() {
  return LANES.map((l) => Object.assign({}, laneMeta(l.key)));
}

function load() {
  getDb();
}

module.exports = {
  load,
  sync,
  place,
  settle,
  payload,
  historyBets,
  historySessions,
  adminStats,
  adminRecent,
  clearAll,
  config,
  laneCatalog,
  LANES,
  MODE_NAMES,
  END_NAMES,
  getDb,
};

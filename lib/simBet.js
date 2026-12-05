'use strict';
/**
 * 模拟积分投注（纯模拟，不涉及真实资金）
 *
 * 两类会话：
 *   1) 自动赛道（kind=lane）：算法来源 × 玩法，每期按推荐自动落注。
 *      来源：内置共识 / 规律分析 / 上游推荐 / 影子实验室 9 轨 / 全源融合 3 维 / 方案卡 6 张。
 *   2) 算法监测（kind=monitor）：任选一个算法源（单个上游算法 / 内置 100 路 / 任意模式赛道），
 *      0 注额跟踪其逐期预测；连错 N 期后开始真注（跟投或反买），中奖即停、回到监测。
 *
 * 结算模型（可在后台调整）：
 *   - 单双 / 大小：正常赔率 2.0；和值 13/14 时命中按 1.6 倍赔付（未中仍输注）。
 *   - 双组：注额平分两格，格赔率 大单/小双 4.2、大双/小单 4.6；
 *     命中一格盈利 = 半注 × 格赔率 − 全注；和值 13/14 时中的单边退还半注、未中单边扣半注（双边未中扣全注）。
 *   - 监测期的 0 注额观察行只记录源预测对错，不计入权益 / 命中率 / 轮数。
 *
 * 会话生命周期：初始积分、止盈 / 止损 / 轮数上限；自动赛道触发后按配置续轮，
 * 监测会话触发后结束（不自动续轮），可随时手动停止。只记录实时生成过的推荐，不做事后补录。
 * 数据存放在 data/predictions.db（sim_sessions / sim_bets / sim_meta），与真实开奖账本同库不同表。
 */
const predictionLog = require('./predictionLog');
const dabai = require('./dabai');
const settings = require('./settings');
const algoLab = require('./algoLab');
const shadowLab = require('./shadowLab');

const ALL_CELLS = ['大单', '大双', '小单', '小双'];
const SHADOW_MARKET = { oe: 'oe', bs: 'bs', combo: 'dg' };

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
// 影子实验室 9 轨（0 权重观测赛道，模拟投注中可独立起赛）
shadowLab.TRACK_KEYS.forEach((t) => {
  const tr = shadowLab.TRACKS[t];
  LANES.push({ key: 'sh_' + t, source: 'shadow', market: SHADOW_MARKET[tr.kind] || 'oe', track: t });
});
// 全源融合 3 维
['oe', 'bs', 'dg'].forEach((dim) => {
  LANES.push({ key: 'fu_' + dim, source: 'fusion', market: dim, dim });
});
// 方案卡：单双 / 大小 各前 3 张
['oe', 'bs'].forEach((m) => {
  for (let rank = 1; rank <= 3; rank++) {
    LANES.push({ key: 'sc_' + m + '_' + rank, source: 'scheme', market: m, rank });
  }
});
// 连中王：内置算法库 100 路每期连中最高者（单双 / 大小 / 双组 各一轨）
['oe', 'bs', 'dg'].forEach((m) => {
  LANES.push({ key: 'al_' + m, source: 'algo', market: m });
});

const LANE_BY_KEY = {};
LANES.forEach((l) => { LANE_BY_KEY[l.key] = l; });
const SOURCE_NAMES = {
  builtin: '内置共识', rhythm: '规律分析', upstream: '上游推荐',
  shadow: '影子实验室', fusion: '全源融合', scheme: '方案卡', monitor: '算法监测',
  algo: '连中王',
};
const MARKET_NAMES = { oe: '单双', bs: '大小', dg: '双组' };
const DEFAULT_LANES = LANES.map((l) => l.key);
const MODE_NAMES = { flat: '固定注', loss: '连错加倍', balance: '权益百分比', conf: '推荐强度' };
const DIR_NAMES = { follow: '跟投', opposite: '反买', adaptive: '中跟错反' };
const PHASE_NAMES = { monitor: '监测中', bet: '下注中' };
const END_NAMES = { take_profit: '止盈', stop_loss: '止损', rounds: '轮数上限', bust: '爆仓', manual: '手动结束' };
const MAX_BETS = 8000;
const MAX_SESSIONS = 1200;
const MON_PREFIX = 'mon_';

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
  // v2 补列：监测会话状态 + 注单结算标记（旧库平滑升级，历史注单保持原结算结果）
  const sessCols = new Set(d.prepare('PRAGMA table_info(sim_sessions)').all().map((c) => c.name));
  const sessAdd = [
    ['kind', "TEXT NOT NULL DEFAULT 'lane'"],
    ['source', 'TEXT'],
    ['trigger_n', 'INTEGER'],
    ['direction', 'TEXT'],
    ['phase', "TEXT NOT NULL DEFAULT 'bet'"],
    ['miss_streak', 'INTEGER NOT NULL DEFAULT 0'],
    ['label', 'TEXT'],
    ['stake_mode', 'TEXT'],
  ];
  for (const [name, decl] of sessAdd) {
    if (!sessCols.has(name)) d.exec('ALTER TABLE sim_sessions ADD COLUMN ' + name + ' ' + decl);
  }
  const betCols = new Set(d.prepare('PRAGMA table_info(sim_bets)').all().map((c) => c.name));
  const betAdd = [
    ['push', 'INTEGER NOT NULL DEFAULT 0'],
    ['phase', 'TEXT'],
    ['cell_odds', 'TEXT'],
    ['src_pick', 'TEXT'],
    ['src_streak', 'INTEGER'],
  ];
  for (const [name, decl] of betAdd) {
    if (!betCols.has(name)) d.exec('ALTER TABLE sim_bets ADD COLUMN ' + name + ' ' + decl);
  }
  d.exec('CREATE INDEX IF NOT EXISTS idx_sim_sess_kind ON sim_sessions (kind, status)');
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
  // 空串视为未设置（历史遗留空值），回落默认全模式赛道
  const rawLanes = s.sim_lanes == null || String(s.sim_lanes).trim() === ''
    ? DEFAULT_LANES.join(',') : s.sim_lanes;
  let lanes = String(rawLanes)
    .split(',').map((x) => x.trim()).filter((x) => LANE_BY_KEY[x]);
  lanes = Array.from(new Set(lanes));
  const monMode = MODE_NAMES[s.sim_monitor_stake_mode] ? s.sim_monitor_stake_mode : 'loss';
  const monDir = DIR_NAMES[s.sim_monitor_direction] ? s.sim_monitor_direction : 'follow';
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
      oe: clamp(num(s.sim_odds_oe, 2), 1.01, 10),
      bs: clamp(num(s.sim_odds_bs, 2), 1.01, 10),
      mid: clamp(num(s.sim_mid_odds, 1.6), 1, 10),
      dg: clamp(num(s.sim_odds_dg, 1.88), 1.01, 10),   // 旧版整注赔率（仅历史注单）
      dgA: clamp(num(s.sim_odds_dg_a, 4.2), 1.01, 20), // 大单 / 小双
      dgB: clamp(num(s.sim_odds_dg_b, 4.6), 1.01, 20), // 大双 / 小单
    },
    dgPush: s.sim_dg_push !== false,
    takeProfit: clamp(num(s.sim_take_profit, 1000), 0, 10000000),
    stopLoss: clamp(num(s.sim_stop_loss, 800), 0, 10000000),
    maxRounds: clamp(num(s.sim_max_rounds, 100), 0, 10000),
    autoNext: s.sim_auto_next !== false,
    lanes,
    monitor: {
      trigger: clamp(Math.round(num(s.sim_monitor_trigger, 3)), 1, 50),
      direction: monDir,
      stakeMode: monMode,
    },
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
    dgPush: c.dgPush,
    takeProfit: c.takeProfit,
    stopLoss: c.stopLoss,
    maxRounds: c.maxRounds,
    autoNext: c.autoNext,
    lanes: c.lanes,
    monitor: c.monitor,
  };
}

/** 推荐 → 可下注落点；oe/bs 需要方向，dg 需要两组四象；透传来源说明 meta（连中王算法名/连中数） */
function pickFrom(market, src) {
  if (!src) return null;
  const meta = src.meta || null;
  if (market === 'dg') {
    let cells = Array.isArray(src.cells) ? src.cells.slice(0, 2) : null;
    const pick = src.pick ? String(src.pick) : (cells ? cells.join('+') : '');
    if (!cells) cells = pick.split(/[+＋/、,，]/).map((x) => x.trim()).filter(Boolean);
    cells = cells.filter((x) => ALL_CELLS.includes(x));
    if (cells.length !== 2) return null;
    const pct = num(src.pct, num(src.base, null));
    return { pick: cells.join('+'), cells: cells.join(','), pct: pct == null ? null : pct, meta };
  }
  const ok = market === 'oe' ? ['单', '双'] : ['大', '小'];
  const pick = String(src.pick || src.pred || '').trim();
  if (!ok.includes(pick)) return null;
  let pct = num(src.pct, null);
  if (pct != null && pct > 0 && pct <= 1) pct *= 100;
  return { pick, cells: null, pct, meta };
}

/** 反买：单双/大小翻转方向；双组取补集两格 */
function flipPick(market, pick) {
  if (market === 'oe') return pick === '单' ? '双' : '单';
  if (market === 'bs') return pick === '大' ? '小' : '大';
  const cells = String(pick).split(/[+＋/、,，]/).map((x) => x.trim()).filter((x) => ALL_CELLS.includes(x));
  const rest = ALL_CELLS.filter((x) => cells.indexOf(x) < 0);
  return rest.length === 2 ? rest.join('+') : null;
}

function cellOdds(cell, c) {
  return (cell === '大单' || cell === '小双') ? c.odds.dgA : c.odds.dgB;
}

function cellOddsMap(cells, c) {
  const out = {};
  String(cells || '').split(',').filter(Boolean).forEach((x) => { out[x] = cellOdds(x, c); });
  return out;
}

/**
 * 单注结算（纯函数，便于离线断言）：
 *   oe/bs：命中 → 注额 ×（赔率 − 1）；和值 13/14 命中改用 mid 赔率；未中 → −注额。
 *   dg：和值 13/14 且开启回本 → 中的单边退还半注、未中单边扣半注（净 −半注），双边未中扣全注（−全注）；
 *     否则命中一格 → 半注 × 格赔率 − 全注；未中 → −全注。
 * 返回 { hit, push, profit, odds, actual }，odds 为实际生效赔率（单边回本/未中=0）。
 * 13/14 单边回本按未中计（净亏损），不记 push；UI 由 sum+两格推断「单边回本」展示。
 */
function settleBet(r, sum, c) {
  const stake = Number(r.stake) || 0;
  const mid = sum === 13 || sum === 14;
  if (r.market === 'dg') {
    const cells = String(r.cells || r.pick).split(/[+,，＋]/).map((x) => x.trim()).filter(Boolean);
    const actual = dabai.actualCombo(sum);
    const hit = cells.indexOf(actual) >= 0;
    if (mid && c.dgPush) {
      const missHalf = stake - Math.round(stake / 2);
      return { hit: false, push: false, profit: hit ? -missHalf : -stake, odds: 0, actual };
    }
    if (hit) {
      const co = cellOdds(actual, c);
      return { hit: true, push: false, profit: Math.round((stake / 2) * co - stake), odds: co, actual };
    }
    return { hit: false, push: false, profit: -stake, odds: 0, actual };
  }
  const hit = dabai.judge(r.pick, sum);
  const actual = r.market === 'oe' ? (sum % 2 ? '单' : '双') : (sum >= 14 ? '大' : '小');
  if (hit && mid) {
    return { hit: true, push: false, profit: Math.round(stake * (c.odds.mid - 1)), odds: c.odds.mid, actual };
  }
  const odds = Number(r.odds) || c.odds[r.market] || 2;
  return { hit: !!hit, push: false, profit: hit ? Math.round(stake * (odds - 1)) : -stake, odds, actual };
}

function sessionRow(lane, seq) {
  return getDb().prepare('SELECT * FROM sim_sessions WHERE lane = ? AND seq = ?').get(lane, seq) || null;
}

function activeSession(lane) {
  return getDb().prepare(
    "SELECT * FROM sim_sessions WHERE lane = ? AND status = 'active' ORDER BY seq DESC LIMIT 1"
  ).get(lane) || null;
}

/** 会话已结算注单聚合（含运行中的权益曲线）；0 注额观察行不计入，旧回本行不计中/错（13/14 双组单边回本按未中计） */
function aggregateRows(rows, start) {
  let balance = start;
  let peak = start;
  let trough = start;
  let maxDD = 0;
  let rounds = 0;
  let wins = 0;
  let losses = 0;
  let pushes = 0;
  let staked = 0;
  for (const r of rows) {
    if (!(Number(r.stake) > 0)) continue; // 监测观察行
    const p = Number(r.profit) || 0;
    balance += p;
    rounds += 1;
    staked += Number(r.stake) || 0;
    if (r.push === 1) pushes += 1;
    else if (r.hit === 1) wins += 1;
    else losses += 1;
    if (balance > peak) peak = balance;
    if (balance < trough) trough = balance;
    if (peak - balance > maxDD) maxDD = peak - balance;
  }
  return {
    balance, peak, trough, maxDD, rounds, wins, losses, pushes, staked,
    profit: balance - start,
    peakProfit: peak - start,
  };
}

function sessionAgg(session) {
  if (!session) return null;
  const rows = getDb().prepare(
    "SELECT profit, stake, hit, push FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id"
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

/** 活跃会话的连续未中次数（自动赛道加倍策略用） */
function lossStreak(sessionId) {
  const rows = getDb().prepare(
    "SELECT hit, push, stake FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id DESC LIMIT 30"
  ).all(sessionId);
  let n = 0;
  for (const r of rows) {
    if (!(Number(r.stake) > 0)) continue;
    if (r.push === 1) continue;
    if (r.hit === 1) break;
    n += 1;
  }
  return n;
}

/** 监测会话「下注阶段」的连续未中次数（倍投用；观察行与回本行不计） */
function betLossStreak(sessionId) {
  const rows = getDb().prepare(
    "SELECT hit, push, stake, phase FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id DESC LIMIT 60"
  ).all(sessionId);
  let n = 0;
  for (const r of rows) {
    if (!(Number(r.stake) > 0) || r.phase === 'monitor') break;
    if (r.push === 1) continue;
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

function betInsert(d, vals) {
  d.prepare(
    'INSERT INTO sim_bets (lane, session_id, issue, market, pick, cells, pct, stake, odds, conf, mult, ' +
    'status, created_at, updated_at, balance_before, push, phase, cell_odds, src_pick, src_streak) ' +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,0,?,?,?,?)"
  ).run(...vals);
}

function touchSessionIssues(d, session, issue) {
  try {
    d.prepare(
      'UPDATE sim_sessions SET start_issue = ? WHERE id = ? AND (start_issue IS NULL OR CAST(start_issue AS INTEGER) > CAST(? AS INTEGER))'
    ).run(String(issue), session.id, String(issue));
  } catch (e) { /* ignore */ }
  d.prepare(
    'UPDATE sim_sessions SET end_issue = ? WHERE id = ? AND (end_issue IS NULL OR CAST(end_issue AS INTEGER) < CAST(? AS INTEGER))'
  ).run(String(issue), session.id, String(issue));
}

/** 自动赛道落注（同一期开奖前可刷新推荐与注额，开奖后冻结） */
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
  const isDg = lane.market === 'dg';
  const odds = isDg ? 0 : c.odds[lane.market]; // 双组按格赔率结算，pending 行展示 cell_odds
  const cellOddsTxt = isDg ? JSON.stringify(cellOddsMap(p.cells, c)) : null;
  const now = Date.now();
  const conf = p.pct == null ? 1 : clamp(1 + ((p.pct - (isDg ? 53.8 : 50)) / c.confSpan), 0.5, 2);
  const mult = c.stakeMode === 'loss'
    ? Math.min(Math.pow(c.lossMult, streak), c.maxMult)
    : (c.stakeMode === 'conf' ? conf : 1);
  // 连中王等带来源说明的推荐：src_pick 记算法名、src_streak 记其连中数
  const srcPick = p.meta ? p.meta.name : p.pick;
  const srcStreak = p.meta ? p.meta.streak : streak;
  if (exist) {
    d.prepare(
      'UPDATE sim_bets SET pick = ?, cells = ?, pct = ?, stake = ?, odds = ?, conf = ?, mult = ?, ' +
      'updated_at = ?, balance_before = ?, cell_odds = ?, phase = ?, src_pick = ?, src_streak = ? ' +
      'WHERE id = ? AND status = \'pending\''
    ).run(p.pick, p.cells, p.pct, stake, odds, Math.round(conf * 100) / 100, Math.round(mult * 100) / 100,
      now, agg.balance, cellOddsTxt, 'bet', srcPick, srcStreak, exist.id);
  } else {
    betInsert(d, [laneKey, full.id, String(issue), lane.market, p.pick, p.cells, p.pct, stake, odds,
      Math.round(conf * 100) / 100, Math.round(mult * 100) / 100, now, now, agg.balance,
      'bet', cellOddsTxt, srcPick, srcStreak]);
  }
  touchSessionIssues(d, full, issue);
  touch(now);
  return { lane: laneKey, issue: String(issue), stake, pick: p.pick };
}

/**
 * 源预测是否命中实际开奖（中跟错反的方向依据）。
 *   oe/bs：源 pick 与实际一致 = 中；dg：实际落在源两格内 = 中，
 *   和值 13/14 与 回本按未中计 口径一致 → 未中（13/14 由和值判定，不能只看格名：11 亦为小单）；
 *   不可判（旧行无 src/sum）→ null。
 */
function sourceHitOf(row) {
  const actual = String(row.actual || '');
  if (!actual) return null;
  const src = String(row.src_pick || '');
  if (!src) return null;
  if (row.market === 'dg') {
    if (Number(row.sum) === 13 || Number(row.sum) === 14) return false; // 13/14：回本/全失均按未中
    return src.split(/[+,，＋]/).map((x) => x.trim()).filter(Boolean).indexOf(actual) >= 0;
  }
  return src === actual;
}

/** 生效方向：adaptive 会话依最近一期已结算注单的源预测对错（中→跟，错→反，首注/不可判→跟） */
function effDirection(session) {
  if (session.direction !== 'adaptive') return session.direction || 'follow';
  const last = getDb().prepare(
    "SELECT market, src_pick, actual, sum FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id DESC LIMIT 1"
  ).get(session.id);
  if (!last) return 'follow'; // 会话首注默认跟
  const hit = sourceHitOf(last);
  return hit === true ? 'follow' : 'opposite'; // 错→反；不可判（null）保守按跟（不凭缺失证据翻转）
}

/** 监测会话落注：monitor 阶段记 0 注额观察行；bet 阶段按方向真注 */
function placeMonitor(session, issue, src, c) {
  const meta = sourceMetaStatic(session.source);
  const market = meta && meta.market;
  if (!market || !issue) return null;
  const p = pickFrom(market, src);
  if (!p) { dropPending(session.lane, issue); return null; }
  const d = getDb();
  const exist = d.prepare('SELECT * FROM sim_bets WHERE lane = ? AND issue = ?').get(session.lane, issue);
  if (exist && exist.status !== 'pending') return null;
  const agg = sessionAgg(session);
  const now = Date.now();
  const isDg = market === 'dg';
  const phase = session.phase === 'bet' ? 'bet' : 'monitor';
  let pick = p.pick;
  let cells = p.cells;
  let stake = 0;
  let mult = 1;
  let conf = 1;
  let streak = Number(session.miss_streak) || 0;
  if (phase === 'bet') {
    if (effDirection(session) === 'opposite') {
      const flipped = flipPick(market, p.pick);
      if (!flipped) return null;
      const fp = pickFrom(market, { pick: flipped });
      if (!fp) return null;
      pick = fp.pick;
      cells = fp.cells;
    }
    streak = betLossStreak(session.id);
    const cMon = Object.assign({}, c, { stakeMode: MODE_NAMES[session.stake_mode] ? session.stake_mode : c.stakeMode });
    stake = stakeOf(cMon, market, agg, streak, p.pct);
    if (!stake) return null; // 权益不足：等待会话风控结束
    mult = cMon.stakeMode === 'loss' ? Math.min(Math.pow(cMon.lossMult, streak), cMon.maxMult) : 1;
  }
  const odds = isDg ? 0 : c.odds[market];
  const cellOddsTxt = isDg ? JSON.stringify(cellOddsMap(cells, c)) : null;
  if (exist) {
    d.prepare(
      'UPDATE sim_bets SET pick = ?, cells = ?, pct = ?, stake = ?, odds = ?, conf = ?, mult = ?, ' +
      'updated_at = ?, balance_before = ?, phase = ?, cell_odds = ?, src_pick = ?, src_streak = ? ' +
      'WHERE id = ? AND status = \'pending\''
    ).run(pick, cells, p.pct, stake, odds, conf, mult, now, agg.balance, phase, cellOddsTxt, p.pick, streak, exist.id);
  } else {
    betInsert(d, [session.lane, session.id, String(issue), market, pick, cells, p.pct, stake, odds,
      conf, mult, now, now, agg.balance, phase, cellOddsTxt, p.pick, streak]);
  }
  touchSessionIssues(d, session, issue);
  touch(now);
  return { lane: session.lane, issue: String(issue), stake, pick, phase };
}

/** 结算并维护会话生命周期；返回本次新结算注单 */
function settle(drawMap, c) {
  if (!drawMap || !drawMap.size) return [];
  const d = getDb();
  const rows = d.prepare("SELECT * FROM sim_bets WHERE status = 'pending' ORDER BY id").all();
  if (!rows.length) return [];
  const upd = d.prepare(
    'UPDATE sim_bets SET status = \'settled\', settled_at = ?, sum = ?, actual = ?, hit = ?, push = ?, ' +
    'odds = ?, profit = ?, balance_after = ? WHERE id = ?'
  );
  const sessUpd = d.prepare('UPDATE sim_sessions SET phase = ?, miss_streak = ? WHERE id = ?');
  const newly = [];
  const sessions = new Set();
  const sessCache = new Map();
  const now = Date.now();
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(String(r.issue));
      if (!draw || draw.sum == null) continue;
      const res = settleBet(r, draw.sum, c);
      const before = Number(r.balance_before) || 0;
      upd.run(now, draw.sum, res.actual, res.hit ? 1 : 0, res.push ? 1 : 0,
        res.odds, res.profit, before + res.profit, r.id);
      sessions.add(r.session_id);
      // 监测状态机：观察行连错累计 → 触发下注；真注命中 → 回到监测（双组 13/14 单边回本按未中计）。
      // 中跟错反（adaptive）每期真注、无状态机，方向随上一期源预测对错翻转，直到风控/手动结束。
      let sess = sessCache.get(r.session_id);
      if (sess === undefined) {
        sess = d.prepare('SELECT * FROM sim_sessions WHERE id = ?').get(r.session_id) || null;
        sessCache.set(r.session_id, sess);
      }
      if (sess && sess.kind === 'monitor' && sess.direction !== 'adaptive') {
        let phase = sess.phase === 'bet' ? 'bet' : 'monitor';
        let ms = Number(sess.miss_streak) || 0;
        if (r.phase === 'monitor' || !(Number(r.stake) > 0)) {
          ms = res.hit ? 0 : ms + 1;
          if (ms >= (Number(sess.trigger_n) || 3)) { phase = 'bet'; ms = 0; }
        } else if (!res.push && res.hit) {
          phase = 'monitor';
          ms = 0;
        }
        if (phase !== sess.phase || ms !== (Number(sess.miss_streak) || 0)) {
          sessUpd.run(phase, ms, sess.id);
          sess.phase = phase;
          sess.miss_streak = ms;
        }
      }
      newly.push({
        id: r.id,
        lane: r.lane,
        issue: String(r.issue),
        market: r.market,
        pick: r.pick,
        stake: Number(r.stake),
        odds: res.odds,
        hit: !!res.hit,
        push: !!res.push,
        profit: res.profit,
        sum: draw.sum,
        actual: res.actual,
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

/** 汇总会话并判断是否触发结束条件；监测会话风控/轮数结束自动续轮，模式赛道续轮已随自动落注一并停用 */
function refreshSession(sessionId, c) {
  const d = getDb();
  const s = d.prepare('SELECT * FROM sim_sessions WHERE id = ?').get(sessionId);
  if (!s) return;
  const rows = d.prepare(
    "SELECT id, profit, stake, hit, push FROM sim_bets WHERE session_id = ? AND status = 'settled' ORDER BY id"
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
    finalizeSession(s, reason, agg);
    // 算法监测：止盈/止损/轮数/爆仓结束自动开新一轮（沿用原监测配置；手动停止走 stopMonitor 直接 finalize，不经此处）
    if (c.enabled && c.autoNext && s.kind === 'monitor') {
      try { continueMonitor(s, c); } catch (e) { console.error('[sim] 监测自动续轮失败：' + e.message); }
    }
  } else if (s.status === 'active') {
    d.prepare(
      'UPDATE sim_sessions SET rounds = ?, wins = ?, losses = ?, staked = ?, profit = ?, ' +
      'peak = ?, trough = ?, peak_profit = ?, max_drawdown = ? WHERE id = ?'
    ).run(agg.rounds, agg.wins, agg.losses, agg.staked, agg.profit,
      agg.peak, agg.trough, agg.peakProfit, agg.maxDD, sessionId);
  }
}

function finalizeSession(s, reason, agg) {
  getDb().prepare(
    'UPDATE sim_sessions SET status = \'ended\', ended_at = ?, end_reason = ?, end_points = ?, ' +
    'rounds = ?, wins = ?, losses = ?, staked = ?, profit = ?, peak = ?, trough = ?, ' +
    'peak_profit = ?, max_drawdown = ? WHERE id = ?'
  ).run(Date.now(), reason, agg.balance, agg.rounds, agg.wins, agg.losses, agg.staked,
    agg.profit, agg.peak, agg.trough, agg.peakProfit, agg.maxDD, s.id);
}

/* ---------------- 算法源目录与逐期解析 ---------------- */

const ALGO_BY_ID = {};
algoLab.DEFS.forEach((a) => { ALGO_BY_ID[String(a.id)] = a; });

/** 解析监测源 key → { key, market, group, label, sub }（静态部分；上游算法名需 ctx） */
function sourceMetaStatic(key) {
  key = String(key || '');
  if (LANE_BY_KEY[key]) {
    const m = laneMeta(key);
    return { key, market: m.market, group: 'mode', label: m.label, sub: m.sourceName };
  }
  let m = /^a_(.+)$/.exec(key);
  if (m && ALGO_BY_ID[m[1]]) {
    const a = ALGO_BY_ID[m[1]];
    return { key, market: a.market, group: 'algo', label: a.name, sub: a.mech || '内置算法库' };
  }
  m = /^u_(oe|bs)_(\d+)$/.exec(key);
  if (m) {
    return { key, market: m[1], group: 'up_' + m[1], label: '上游' + MARKET_NAMES[m[1]] + ' #' + m[2], sub: '大白算法' };
  }
  m = /^u_combo_(\d+)_(oe|bs)$/.exec(key);
  if (m) {
    return {
      key, market: m[2], group: 'up_combo',
      label: '上游组合 #' + m[1] + ' · ' + MARKET_NAMES[m[2]], sub: '组合算法拆维',
    };
  }
  return null;
}

/** 全部可监测 / 可起赛的算法源目录（上游个体名来自 ctx.formulas） */
function sourceCatalog(ctx) {
  const formulas = (ctx && ctx.formulas) || {};
  const groups = [
    { key: 'mode', name: '模式赛道 · ' + LANES.length + ' 路', items: LANES.map((l) => sourceMetaStatic(l.key)) },
    {
      key: 'algo', name: '内置算法库 · ' + algoLab.DEFS.length + ' 路',
      items: algoLab.DEFS.map((a) => ({
        key: 'a_' + a.id, market: a.market, group: 'algo', label: a.name, sub: a.mech || '',
      })),
    },
  ];
  const upName = (mk, id) => {
    const f = formulas[mk] && formulas[mk].formulas && formulas[mk].formulas[id];
    return (f && f.name) || ('#' + id);
  };
  for (const mk of ['oe', 'bs']) {
    const st = formulas[mk];
    const ids = st && st.formulas ? Object.keys(st.formulas) : [];
    groups.push({
      key: 'up_' + mk, name: '上游 · ' + MARKET_NAMES[mk] + '算法 · ' + ids.length + ' 路',
      items: ids.map((id) => ({
        key: 'u_' + mk + '_' + id, market: mk, group: 'up_' + mk, label: upName(mk, id), sub: '大白算法',
      })),
    });
  }
  const comboSt = formulas.combo;
  const comboIds = comboSt && comboSt.formulas ? Object.keys(comboSt.formulas) : [];
  const comboItems = [];
  comboIds.forEach((id) => {
    ['oe', 'bs'].forEach((dim) => {
      comboItems.push({
        key: 'u_combo_' + id + '_' + dim, market: dim, group: 'up_combo',
        label: upName('combo', id) + ' · ' + MARKET_NAMES[dim], sub: '组合算法拆维',
      });
    });
  });
  groups.push({ key: 'up_combo', name: '上游 · 组合算法拆维 · ' + comboItems.length + ' 路', items: comboItems });
  return { ok: true, groups, total: groups.reduce((n, g) => n + g.items.length, 0) };
}

function catalogHas(key, ctx) {
  if (LANE_BY_KEY[key] || /^a_/.test(key)) return !!sourceMetaStatic(key);
  if (/^u_(oe|bs)_\d+$/.test(key) || /^u_combo_\d+_(oe|bs)$/.test(key)) {
    if (!ctx || !ctx.formulas) return true; // 无上下文时按 key 格式放行，落注阶段再校验
    const m = /^u_combo_(\d+)_/.exec(key);
    const mk = m ? 'combo' : /^u_(oe|bs)_/.exec(key)[1];
    const id = m ? m[1] : /^u_(?:oe|bs)_(\d+)$/.exec(key)[1];
    const st = ctx.formulas[mk];
    return !!(st && st.formulas && st.formulas[id]);
  }
  return false;
}

/** 逐期预测解析：DB 系（影子/融合/方案卡）直接查共享库；上游个体 / 内置 100 路走 ctx */
function resolvePick(key, issue, ctx) {
  issue = String(issue);
  const lane = LANE_BY_KEY[key];
  const d = getDb();
  if (lane) {
    if (lane.source === 'shadow') {
      const r = d.prepare('SELECT pick FROM shadow_log WHERE track = ? AND issue = ?').get(lane.track, issue);
      return r && r.pick ? { pick: r.pick } : null;
    }
    if (lane.source === 'fusion') {
      const r = d.prepare('SELECT * FROM fusion_log WHERE issue = ?').get(issue);
      const p = r && r[lane.dim + '_pick'];
      return p ? { pick: p } : null;
    }
    if (lane.source === 'scheme') {
      const r = d.prepare('SELECT pred FROM scheme_log WHERE market = ? AND issue = ? AND rank = ?')
        .get(lane.market, issue, lane.rank);
      return r && r.pred ? { pick: r.pred } : null;
    }
    if (lane.source === 'algo') {
      // 连中王：内置算法库该维度当前连中最高者（无连中算法 → 本期观望不落注）
      const algo = ctx && ctx.algo;
      if (!algo || String(algo.targetIssue) !== issue || !Array.isArray(algo.algorithms)) return null;
      const rows = algo.algorithms.filter((x) => x.market === lane.market && x.pick &&
        x.streak && x.streak.dir === 'hit' && x.streak.len > 0);
      if (!rows.length) return null;
      rows.sort((a, b) => (b.streak.len - a.streak.len) ||
        ((b.recentRate || 0) - (a.recentRate || 0)) ||
        ((b.hitRate || 0) - (a.hitRate || 0)) ||
        (String(a.id) < String(b.id) ? -1 : 1));
      const top = rows[0];
      return {
        pick: top.pick, cells: top.cells, pct: top.recentRate,
        meta: { name: top.name, streak: top.streak.len },
      };
    }
    const srcSet = ctx && ctx.sources && ctx.sources[lane.source];
    return (srcSet && srcSet[lane.market]) || null;
  }
  let m = /^a_(.+)$/.exec(key);
  if (m) {
    const algo = ctx && ctx.algo;
    if (!algo || String(algo.targetIssue) !== issue || !Array.isArray(algo.algorithms)) return null;
    const row = algo.algorithms.find((x) => String(x.id) === m[1]);
    return row && row.pick ? { pick: row.pick, cells: row.cells } : null;
  }
  m = /^u_(oe|bs)_(\d+)$/.exec(key);
  if (m) {
    const st = ctx && ctx.formulas && ctx.formulas[m[1]];
    const f = st && st.formulas && st.formulas[m[2]];
    const p = f && f.preds && f.preds[issue] && f.preds[issue].p;
    return p ? { pick: p } : null;
  }
  m = /^u_combo_(\d+)_(oe|bs)$/.exec(key);
  if (m) {
    const st = ctx && ctx.formulas && ctx.formulas.combo;
    const f = st && st.formulas && st.formulas[m[1]];
    const p = f && f.preds && f.preds[issue] && f.preds[issue].p;
    const c = p ? dabai.parseCombo(p) : null;
    return c ? { pick: m[2] === 'oe' ? c.oe : c.bs } : null;
  }
  return null;
}

/** 入场：结算往期。模式赛道自动落注已停用（2026-12-04 只留算法监测），下注仅走 syncMonitors */
function sync(drawMap) {
  return settle(drawMap, config());
}

/** 监测会话入场：为 targetIssue 记录观察行或真注（结算已由 sync 完成） */
function syncMonitors(targetIssue, ctx) {
  const c = config();
  if (!c.enabled || !targetIssue) return [];
  const issue = String(targetIssue);
  const sessions = getDb().prepare(
    "SELECT * FROM sim_sessions WHERE kind = 'monitor' AND status = 'active' ORDER BY id"
  ).all();
  const placed = [];
  for (const s of sessions) {
    try {
      const src = resolvePick(s.source, issue, ctx);
      if (!src) { dropPending(s.lane, issue); continue; }
      const r = placeMonitor(s, issue, src, c);
      if (r) placed.push(r);
    } catch (e) { console.error('[sim] 监测落注失败 ' + s.lane + '：' + e.message); }
  }
  return placed;
}

/** 创建监测会话：source 为目录 key，triggerN 连错触发期数，direction 跟投/反买/中跟错反（每期真注） */
function createMonitor(opts, ctx) {
  const c = config();
  if (!c.enabled) throw new Error('模拟投注未启用');
  const key = String((opts && opts.source) || '').trim();
  if (!catalogHas(key, ctx)) throw new Error('未知算法源：' + key);
  const meta = sourceMetaStatic(key) || {};
  const market = meta.market;
  if (!market || !MARKET_NAMES[market]) throw new Error('该算法源没有可投注玩法');
  const lane = MON_PREFIX + key;
  if (activeSession(lane)) throw new Error('该算法已有进行中的监测，请先停止');
  const triggerN = clamp(Math.round(num(opts && opts.triggerN, c.monitor.trigger)), 1, 50);
  const direction = DIR_NAMES[opts && opts.direction] ? opts.direction : c.monitor.direction;
  const stakeMode = MODE_NAMES[opts && opts.stakeMode] ? opts.stakeMode : c.monitor.stakeMode;
  const phase = direction === 'adaptive' ? 'bet' : 'monitor'; // 中跟错反：每期都真注，无观察期
  // 目录带 ctx 时取真实算法名
  let label = meta.label || key;
  if (ctx && ctx.formulas && /^u_/.test(key)) {
    const cat = sourceCatalog(ctx);
    for (const g of cat.groups) {
      const it = g.items.find((x) => x.key === key);
      if (it) { label = it.label; break; }
    }
  }
  const d = getDb();
  const last = d.prepare('SELECT MAX(seq) AS n FROM sim_sessions WHERE lane = ?').get(lane);
  const seq = (Number(last && last.n) || 0) + 1;
  const now = Date.now();
  const cfgTxt = JSON.stringify({
    mode: stakeMode, trigger: triggerN, direction, base: c.baseStake,
    lossMult: c.lossMult, maxMult: c.maxMult, tp: c.takeProfit, sl: c.stopLoss,
    maxRounds: c.maxRounds, odds: c.odds,
  });
  const r = d.prepare(
    'INSERT INTO sim_sessions (lane, seq, start_points, status, started_at, config, kind, source, ' +
    "trigger_n, direction, phase, miss_streak, label, stake_mode) VALUES (?,?,?,'active',?,?, 'monitor',?,?,?,?,0,?,?)"
  ).run(lane, seq, Math.round(c.startPoints), now, cfgTxt, key, triggerN, direction, phase, label, stakeMode);
  touch(now);
  const s = sessionRow(lane, seq) || { id: Number(r.lastInsertRowid) };
  return sessionOut(d.prepare('SELECT * FROM sim_sessions WHERE id = ?').get(s.id));
}

/** 批量创建监测：逐个走 createMonitor（同一 triggerN/方向/策略），重复项或已在监测中的跳过；返回 created/skipped */
function createMonitors(sources, opts, ctx) {
  const c = config();
  if (!c.enabled) throw new Error('模拟投注未启用');
  const keys = (Array.isArray(sources) ? sources : []).map((x) => String(x || '').trim()).filter(Boolean);
  const created = [];
  const skipped = [];
  for (const key of keys) {
    try {
      created.push(createMonitor({
        source: key,
        triggerN: opts && opts.triggerN,
        direction: opts && opts.direction,
        stakeMode: opts && opts.stakeMode,
      }, ctx));
    } catch (e) {
      skipped.push({ key, reason: e.message });
    }
  }
  return { ok: true, total: keys.length, created, skipped };
}

/** 停止监测（手动结束当前会话） */
function stopMonitor(idOrLane) {
  const d = getDb();
  let s = null;
  if (/^\d+$/.test(String(idOrLane))) {
    s = d.prepare("SELECT * FROM sim_sessions WHERE id = ? AND kind = 'monitor' AND status = 'active'").get(Number(idOrLane));
  }
  if (!s) {
    const lane = String(idOrLane || '');
    s = d.prepare(
      "SELECT * FROM sim_sessions WHERE lane = ? AND kind = 'monitor' AND status = 'active' ORDER BY seq DESC LIMIT 1"
    ).get(lane.indexOf(MON_PREFIX) === 0 ? lane : MON_PREFIX + lane);
  }
  if (!s) throw new Error('没有进行中的监测会话');
  const agg = sessionAgg(s);
  finalizeSession(s, 'manual', agg);
  touch(Date.now());
  return sessionOut(d.prepare('SELECT * FROM sim_sessions WHERE id = ?').get(s.id));
}

/** 批量停止监测：逐个 stopMonitor（id 或 lane），无进行中会话的收集进 failed 不中断 */
function stopMonitors(list) {
  const arr = Array.isArray(list) ? list : (list ? [list] : []);
  const stopped = [];
  const failed = [];
  for (const x of arr) {
    try {
      stopped.push(stopMonitor(x));
    } catch (e) {
      failed.push({ id: String(x), reason: e.message });
    }
  }
  return { ok: true, total: stopped.length + failed.length, stopped, failed };
}

/** 监测会话续轮：风控/轮数结束后自动开新一轮，沿用原监测配置（source/label/trigger/direction/stakeMode） */
function continueMonitor(s, c) {
  const d = getDb();
  const last = d.prepare('SELECT MAX(seq) AS n FROM sim_sessions WHERE lane = ?').get(s.lane);
  const seq = (Number(last && last.n) || 0) + 1;
  const now = Date.now();
  const direction = DIR_NAMES[s.direction] ? s.direction : 'follow';
  const stakeMode = MODE_NAMES[s.stake_mode] ? s.stake_mode : c.monitor.stakeMode;
  const phase = direction === 'adaptive' ? 'bet' : 'monitor'; // 中跟错反续轮继续每期真注
  const cfgTxt = JSON.stringify({
    mode: stakeMode, trigger: Number(s.trigger_n) || 0, direction, base: c.baseStake,
    lossMult: c.lossMult, maxMult: c.maxMult, tp: c.takeProfit, sl: c.stopLoss,
    maxRounds: c.maxRounds, odds: c.odds,
  });
  const r = d.prepare(
    'INSERT INTO sim_sessions (lane, seq, start_points, status, started_at, config, kind, source, ' +
    "trigger_n, direction, phase, miss_streak, label, stake_mode) VALUES (?,?,?,'active',?,?, 'monitor',?,?,?,?,0,?,?)"
  ).run(s.lane, seq, Math.round(c.startPoints), now, cfgTxt, s.source,
    Number(s.trigger_n) || 0, direction, phase, s.label, stakeMode);
  touch(now);
  return Number(r.lastInsertRowid);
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
  let cellOdds = null;
  if (r.cell_odds) { try { cellOdds = JSON.parse(r.cell_odds); } catch (e) { /* ignore */ } }
  return {
    id: r.id,
    sessionId: r.session_id == null ? null : Number(r.session_id),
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
    cellOdds,
    mult: r.mult == null ? null : Number(r.mult),
    status: r.status,
    phase: r.phase || (Number(r.stake) > 0 ? 'bet' : 'monitor'),
    push: r.push === 1,
    srcPick: r.src_pick || null,
    srcStreak: r.src_streak == null ? null : Number(r.src_streak),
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
  if (l) {
    let label = (SOURCE_NAMES[l.source] || l.source) + ' · ' + (MARKET_NAMES[l.market] || l.market);
    if (l.source === 'shadow') {
      const tr = shadowLab.TRACKS[l.track];
      label = '影子 · ' + tr.name + ' · ' + tr.sub;
    } else if (l.source === 'scheme') {
      label = '方案卡 · ' + MARKET_NAMES[l.market] + ' 第' + l.rank + '卡';
    }
    return {
      key: l.key, source: l.source, market: l.market,
      sourceName: SOURCE_NAMES[l.source] || l.source,
      marketName: MARKET_NAMES[l.market] || l.market,
      label,
    };
  }
  if (String(laneKey).indexOf(MON_PREFIX) === 0) {
    const srcKey = String(laneKey).slice(MON_PREFIX.length);
    const meta = sourceMetaStatic(srcKey);
    return {
      key: laneKey, source: 'monitor', market: meta ? meta.market : '',
      sourceName: SOURCE_NAMES.monitor,
      marketName: meta ? (MARKET_NAMES[meta.market] || meta.market) : '',
      label: '监测 · ' + (meta ? meta.label : srcKey),
    };
  }
  return { key: laneKey, label: laneKey, sourceName: '', marketName: '' };
}
function laneName(laneKey) {
  return laneMeta(laneKey).label;
}

function isLaneKey(k) {
  if (LANE_BY_KEY[k]) return true;
  if (String(k).indexOf(MON_PREFIX) === 0) return !!sourceMetaStatic(String(k).slice(MON_PREFIX.length));
  return false;
}

function sessionOut(s) {
  const agg = sessionAgg(s);
  const m = laneMeta(s.lane);
  const kind = s.kind || 'lane';
  return {
    id: s.id,
    lane: s.lane,
    laneName: kind === 'monitor' && s.label ? '监测 · ' + s.label : m.label,
    kind,
    source: s.source || null,
    label: s.label || null,
    market: m.market,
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
    pushes: agg ? agg.pushes : 0,
    staked: agg ? agg.staked : 0,
    status: s.status,
    startedAt: fmtTime(s.started_at),
    endedAt: s.ended_at ? fmtTime(s.ended_at) : '',
    endReason: s.end_reason || '',
    endName: s.end_reason ? (END_NAMES[s.end_reason] || s.end_reason) : '',
    startIssue: s.start_issue ? String(s.start_issue) : null,
    endIssue: s.end_issue ? String(s.end_issue) : null,
    phase: kind === 'monitor' ? (s.phase || 'monitor') : null,
    phaseName: kind === 'monitor' ? (PHASE_NAMES[s.phase] || '监测中') : null,
    missStreak: kind === 'monitor' ? Number(s.miss_streak) || 0 : null,
    triggerN: kind === 'monitor' ? Number(s.trigger_n) || 0 : null,
    direction: kind === 'monitor' ? (s.direction || 'follow') : null,
    directionName: kind === 'monitor' ? (DIR_NAMES[s.direction] || '跟投') : null,
    stakeMode: kind === 'monitor' ? (s.stake_mode || null) : null,
    modeName: kind === 'monitor' ? (MODE_NAMES[s.stake_mode] || null) : null,
  };
}

/** 公共面板数据：启用赛道 + 监测会话 + 最近投注 / 会话 + 累计汇总 */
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
    monitors: [],
    catalog: laneCatalog(),
    recent: [],
    sessions: [],
    totals: {},
    labels: {
      sources: SOURCE_NAMES, markets: MARKET_NAMES, modes: MODE_NAMES,
      ends: END_NAMES, dirs: DIR_NAMES, phases: PHASE_NAMES,
    },
  };
  // 模式赛道自动下注已停用（2026-12-04）：不再下发赛道卡数据，只留算法监测
  const active = [];
  let balance = 0;
  let start = 0;
  let profit = 0;
  let peakProfit = 0;
  let pending = 0;
  // 监测会话（独立于赛道开关）
  const monSessions = d.prepare(
    "SELECT * FROM sim_sessions WHERE kind = 'monitor' AND status = 'active' ORDER BY id"
  ).all();
  let monProfit = 0;
  let monBetting = 0;
  const pendBets = [];
  for (const s of monSessions) {
    const sess = sessionOut(s);
    const pend = d.prepare(
      "SELECT * FROM sim_bets WHERE lane = ? AND status = 'pending' ORDER BY id DESC LIMIT 1"
    ).get(s.lane);
    const trail = d.prepare(
      'SELECT * FROM sim_bets WHERE session_id = ? ORDER BY id DESC LIMIT 8'
    ).all(s.id).reverse().map(betOut);
    const bStreak = sess.phase === 'bet' ? betLossStreak(s.id) : 0;
    monProfit += sess.profit;
    if (sess.phase === 'bet') monBetting += 1;
    if (pend) { pending += 1; pendBets.push(pend); }
    out.monitors.push(Object.assign({}, sess, {
      pending: pend ? betOut(pend) : null,
      trail,
      betLossStreak: bStreak,
      nextMult: Math.min(Math.pow(c.lossMult, bStreak), c.maxMult),
    }));
  }
  out.totals = {
    lanes: active.length,
    balance,
    start,
    profit,
    peakProfit,
    pending,
    monitor: { active: monSessions.length, betting: monBetting, profit: monProfit },
  };
  const cum = d.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN push = 1 THEN 0 ELSE hit END), 0) AS wins, " +
    "COALESCE(SUM(push), 0) AS pushes, " +
    "COALESCE(SUM(stake), 0) AS staked, COALESCE(SUM(profit), 0) AS profit " +
    "FROM sim_bets WHERE status = 'settled' AND stake > 0"
  ).get();
  const sessN = d.prepare('SELECT COUNT(*) AS n FROM sim_sessions').get();
  const activeN = d.prepare("SELECT COUNT(*) AS n FROM sim_sessions WHERE status = 'active'").get();
  const settledN = Number(cum.n) || 0;
  const wins = Number(cum.wins) || 0;
  const pushes = Number(cum.pushes) || 0;
  const decided = settledN - pushes;
  out.totals.cum = {
    settled: settledN,
    wins,
    losses: decided - wins,
    pushes,
    hitRate: decided ? Math.round((wins / decided) * 1000) / 10 : null,
    staked: Number(cum.staked) || 0,
    profit: Number(cum.profit) || 0,
    sessions: Number(sessN.n) || 0,
    activeSessions: Number(activeN.n) || 0,
  };
  out.recent = d.prepare(
    "SELECT * FROM sim_bets WHERE status = 'settled' AND stake > 0 ORDER BY id DESC LIMIT 12"
  ).all().map(betOut);
  out.sessions = d.prepare(
    'SELECT * FROM sim_sessions ORDER BY id DESC LIMIT 10'
  ).all().map(sessionOut);
  const next = d.prepare(
    "SELECT MAX(CAST(issue AS INTEGER)) AS n FROM sim_bets WHERE status = 'pending'"
  ).get();
  if (next && next.n != null) out.targetIssue = String(next.n);
  else if (out.recent.length && out.recent[0].issue) out.targetIssue = String(Number(out.recent[0].issue) + 1);
  // 本期（最新待结算期）投注分布：仅统计运行中监测的待结算真注（已停止监测不再展示），
  // 单双/大小按方向累计注额，双组按半注计入两格（13/14 单边回本也按半注展示）
  const dist = { issue: out.targetIssue, total: 0, bets: 0, byMarket: { oe: 0, bs: 0, dg: 0 }, byPick: { 单: 0, 双: 0, 大: 0, 小: 0 } };
  let distIssue = null;
  for (const r of pendBets) {
    if (!(Number(r.stake) > 0)) continue;
    if (distIssue == null || Number(r.issue) > Number(distIssue)) distIssue = String(r.issue);
  }
  if (distIssue != null) {
    dist.issue = distIssue;
    for (const r of pendBets) {
      if (!(Number(r.stake) > 0) || String(r.issue) !== String(distIssue)) continue;
      const st = Number(r.stake);
      dist.total += st;
      dist.bets += 1;
      dist.byMarket[r.market] = (dist.byMarket[r.market] || 0) + st;
      if (r.market === 'dg') {
        const half = Math.round(st / 2);
        String(r.cells || r.pick).split(/[+,，＋]/).map((x) => x.trim()).filter(Boolean).forEach((cell) => {
          if (cell === '大单' || cell === '小单') dist.byPick['单'] += half;
          if (cell === '大双' || cell === '小双') dist.byPick['双'] += half;
          if (cell === '大单' || cell === '大双') dist.byPick['大'] += half;
          if (cell === '小单' || cell === '小双') dist.byPick['小'] += half;
        });
      } else {
        const k = String(r.pick || '');
        if (dist.byPick[k] != null) dist.byPick[k] += st;
      }
    }
  }
  out.totals.pendingStake = dist;
  return out;
}

/* ---------------- 历史（前台分页） ---------------- */
function historyBets(q) {
  q = q || {};
  const d = getDb();
  const lane = isLaneKey(q.lane) ? q.lane : 'all';
  const session = Math.max(0, parseInt(q.session || '0', 10) || 0);
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = clamp(parseInt(q.limit || '20', 10) || 20, 10, 50);
  const where = [];
  const args = [];
  if (lane !== 'all') { where.push('lane = ?'); args.push(lane); }
  if (session > 0) { where.push('session_id = ?'); args.push(session); }
  if (q.kind === 'monitor') where.push("lane LIKE 'mon_%'");
  else if (q.kind === 'lane') where.push("lane NOT LIKE 'mon_%'");
  if (q.result === 'hit') where.push("status = 'settled' AND stake > 0 AND hit = 1 AND push = 0");
  else if (q.result === 'miss') where.push("status = 'settled' AND stake > 0 AND hit = 0 AND push = 0");
  else if (q.result === 'push') where.push("status = 'settled' AND push = 1");
  else if (q.result === 'pending') where.push("status = 'pending'");
  else if (q.result === 'watch') where.push("status = 'settled' AND stake = 0");
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM sim_bets' + w).get(...args).n) || 0;
  const rows = d.prepare(
    'SELECT * FROM sim_bets' + w + " ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC LIMIT ? OFFSET ?"
  ).all(...args, limit, (page - 1) * limit).map(betOut);
  const out = {
    lane,
    laneName: lane === 'all' ? '全部赛道' : laneName(lane),
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    rows,
  };
  if (session > 0) {
    const sess = d.prepare('SELECT lane, kind, label, seq FROM sim_sessions WHERE id = ?').get(session);
    if (sess) {
      out.session = session;
      out.sessionName = (sess.kind === 'monitor' && sess.label) ? '监测 · ' + sess.label : laneName(sess.lane);
      out.sessionSeq = Number(sess.seq) || 0;
    }
  }
  return out;
}

function historySessions(q) {
  q = q || {};
  const d = getDb();
  const lane = isLaneKey(q.lane) ? q.lane : 'all';
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = clamp(parseInt(q.limit || '20', 10) || 20, 10, 50);
  const where = [];
  const args = [];
  if (lane !== 'all') { where.push('lane = ?'); args.push(lane); }
  if (q.kind === 'monitor') where.push("kind = 'monitor'");
  else if (q.kind === 'lane') where.push("kind = 'lane'");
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
    "SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN push = 1 THEN 0 ELSE hit END), 0) AS wins, " +
    "COALESCE(SUM(push), 0) AS pushes, " +
    "COALESCE(SUM(stake), 0) AS staked, COALESCE(SUM(profit), 0) AS profit " +
    "FROM sim_bets WHERE status = 'settled' AND stake > 0"
  ).get();
  const pending = d.prepare("SELECT COUNT(*) AS n FROM sim_bets WHERE status = 'pending'").get();
  const sess = d.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(status = 'active'), 0) AS active FROM sim_sessions"
  ).get();
  const mon = d.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(status = 'active'), 0) AS active, " +
    "COALESCE(SUM(CASE WHEN status = 'active' AND phase = 'bet' THEN 1 ELSE 0 END), 0) AS betting " +
    "FROM sim_sessions WHERE kind = 'monitor'"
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
  const pushes = Number(cum.pushes) || 0;
  const decided = settled - pushes;
  return {
    settled,
    wins: Number(cum.wins) || 0,
    pushes,
    hitRate: decided ? Math.round((Number(cum.wins) / decided) * 1000) / 10 : null,
    staked: Number(cum.staked) || 0,
    profit: Number(cum.profit) || 0,
    pending: Number(pending.n) || 0,
    sessions: Number(sess.n) || 0,
    activeSessions: Number(sess.active) || 0,
    monitors: Number(mon.n) || 0,
    activeMonitors: Number(mon.active) || 0,
    bettingMonitors: Number(mon.betting) || 0,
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

/**
 * 后台轮数详情：按赛道聚合全部轮次（含监测会话）——
 * 每赛道轮数/进行中/盈亏小计（已结束=end_points−start_points 落库值，进行中=已结算注单加总）、
 * 注数/中/回本；totals 为全部轮次盈亏总和与总轮数（口径与「累计盈亏」卡一致，按轮求和）。
 */
function adminSummary() {
  const d = getDb();
  const lanes = d.prepare(
    "SELECT s.lane, COUNT(*) AS rounds, " +
    "COALESCE(SUM(s.status = 'active'), 0) AS active, " +
    "MAX(s.seq) AS maxSeq, " +
    "(SELECT s2.label FROM sim_sessions s2 WHERE s2.lane = s.lane ORDER BY s2.id DESC LIMIT 1) AS lastLabel, " +
    "(SELECT s2.kind FROM sim_sessions s2 WHERE s2.lane = s.lane ORDER BY s2.id DESC LIMIT 1) AS kind " +
    'FROM sim_sessions s GROUP BY s.lane'
  ).all();
  const ended = d.prepare(
    "SELECT lane, COALESCE(SUM(COALESCE(end_points, start_points) - start_points), 0) AS profit " +
    "FROM sim_sessions WHERE status = 'ended' GROUP BY lane"
  ).all();
  const activeProfit = d.prepare(
    "SELECT s.lane, COALESCE(SUM(b.profit), 0) AS profit " +
    "FROM sim_sessions s JOIN sim_bets b ON b.session_id = s.id AND b.status = 'settled' " +
    "WHERE s.status = 'active' GROUP BY s.lane"
  ).all();
  const bets = d.prepare(
    'SELECT s.lane, COUNT(b.id) AS bets, ' +
    "COALESCE(SUM(CASE WHEN b.status = 'settled' AND b.stake > 0 AND b.push = 0 AND b.hit = 1 THEN 1 ELSE 0 END), 0) AS wins, " +
    "COALESCE(SUM(CASE WHEN b.status = 'settled' AND b.stake > 0 AND b.push = 0 THEN 1 ELSE 0 END), 0) AS decided, " +
    "COALESCE(SUM(CASE WHEN b.status = 'settled' AND b.stake > 0 AND b.push = 1 THEN 1 ELSE 0 END), 0) AS pushes " +
    'FROM sim_sessions s LEFT JOIN sim_bets b ON b.session_id = s.id GROUP BY s.lane'
  ).all();
  const profitMap = new Map();
  ended.forEach((r) => profitMap.set(r.lane, Number(r.profit) || 0));
  activeProfit.forEach((r) => profitMap.set(r.lane, (profitMap.get(r.lane) || 0) + (Number(r.profit) || 0)));
  const betMap = new Map(bets.map((b) => [b.lane, b]));
  const list = lanes.map((r) => {
    const b = betMap.get(r.lane) || {};
    const meta = laneMeta(r.lane);
    const isMon = r.kind === 'monitor';
    const decided = Number(b.decided) || 0;
    return {
      lane: r.lane,
      name: isMon ? ('监测 · ' + (r.lastLabel || meta.label)) : meta.label,
      kind: r.kind || 'lane',
      rounds: Number(r.rounds) || 0,
      active: Number(r.active) || 0,
      ended: Math.max(0, (Number(r.rounds) || 0) - (Number(r.active) || 0)),
      maxSeq: Number(r.maxSeq) || 0,
      profit: profitMap.get(r.lane) || 0,
      bets: Number(b.bets) || 0,
      wins: Number(b.wins) || 0,
      decided,
      pushes: Number(b.pushes) || 0,
      hitRate: decided ? Math.round((Number(b.wins) / decided) * 1000) / 10 : null,
    };
  });
  list.sort((a, b) => (b.profit - a.profit) || (b.rounds - a.rounds) || (String(a.lane) < String(b.lane) ? -1 : 1));
  const totals = {
    rounds: list.reduce((s, x) => s + x.rounds, 0),
    active: list.reduce((s, x) => s + x.active, 0),
    profit: list.reduce((s, x) => s + x.profit, 0),
    bets: list.reduce((s, x) => s + x.bets, 0),
    wins: list.reduce((s, x) => s + x.wins, 0),
    decided: list.reduce((s, x) => s + x.decided, 0),
    pushes: list.reduce((s, x) => s + x.pushes, 0),
  };
  totals.ended = totals.rounds - totals.active;
  totals.hitRate = totals.decided ? Math.round((totals.wins / totals.decided) * 1000) / 10 : null;
  return { totals, lanes: list };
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

/** 启动：建表补列 + 一次性迁移旧默认值（赔率 2.0 / 全模式赛道） */
function load() {
  const d = getDb();
  const flag = d.prepare("SELECT value FROM sim_meta WHERE key = 'sim_v2'").get();
  if (!flag) {
    const patch = {};
    if (Number(settings.get('sim_odds_oe')) === 1.96) patch.sim_odds_oe = 2;
    if (Number(settings.get('sim_odds_bs')) === 1.96) patch.sim_odds_bs = 2;
    const oldLanes = String(settings.get('sim_lanes') == null ? '' : settings.get('sim_lanes')).trim();
    if (oldLanes === '' || oldLanes === 'bi_dg,rh_dg,up_dg') patch.sim_lanes = DEFAULT_LANES.join(',');
    if (Object.keys(patch).length) {
      try { settings.update(patch); } catch (e) { console.error('[sim] 默认值迁移失败：' + e.message); }
    }
    d.prepare("INSERT INTO sim_meta (key, value) VALUES ('sim_v2', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
  }
  // v3：连中王赛道并入（显式赛道清单时追加 al_oe/al_bs/al_dg；空串仍回落默认全赛道）
  const alFlag = d.prepare("SELECT value FROM sim_meta WHERE key = 'sim_al'").get();
  if (!alFlag) {
    const raw = String(settings.get('sim_lanes') == null ? '' : settings.get('sim_lanes')).trim();
    if (raw !== '') {
      const list = raw.split(',').map((x) => x.trim()).filter((x) => LANE_BY_KEY[x]);
      const before = list.length;
      for (const k of ['al_oe', 'al_bs', 'al_dg']) {
        if (LANE_BY_KEY[k] && list.indexOf(k) < 0) list.push(k);
      }
      if (list.length !== before) {
        try { settings.update({ sim_lanes: list.join(',') }); } catch (e) { console.error('[sim] 连中王赛道并入失败：' + e.message); }
      }
    }
    d.prepare("INSERT INTO sim_meta (key, value) VALUES ('sim_al', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
  }
  // v4：模式赛道自动下注停用（只留算法监测）——一次性结束现存活跃模式会话，历史保留、不再续轮
  const offFlag = d.prepare("SELECT value FROM sim_meta WHERE key = 'sim_lanes_off'").get();
  if (!offFlag) {
    const active = d.prepare(
      "SELECT id FROM sim_sessions WHERE status = 'active' AND (kind IS NULL OR kind = 'lane')"
    ).all();
    for (const s of active) {
      try {
        const full = d.prepare('SELECT * FROM sim_sessions WHERE id = ?').get(s.id);
        if (full) finalizeSession(full, 'manual', sessionAgg(full));
      } catch (e) { console.error('[sim] 结束模式会话失败：' + e.message); }
    }
    d.prepare("INSERT INTO sim_meta (key, value) VALUES ('sim_lanes_off', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
    if (active.length) console.log('[sim] 模式赛道停用：已结束 ' + active.length + ' 个活跃会话');
  }
}

module.exports = {
  load,
  sync,
  syncMonitors,
  place,
  settle,
  settleBet,
  payload,
  historyBets,
  historySessions,
  adminStats,
  adminRecent,
  adminSummary,
  clearAll,
  config,
  laneCatalog,
  sourceCatalog,
  createMonitor,
  stopMonitor,
  createMonitors,
  stopMonitors,
  placeMonitor,
  LANES,
  MODE_NAMES,
  DIR_NAMES,
  PHASE_NAMES,
  END_NAMES,
  getDb,
};
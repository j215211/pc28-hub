'use strict';
/**
 * 全源融合账本 fusion_log —— 9 条影子赛道 + 上游三轨，统一四格后验后做推荐、复核、连势。
 *
 * 源（12 条）：
 *   - upstream：上游规律融合 recommend.oe/bs/dg（形态簇 + 原生单双改判 + 杀组搭档）；
 *   - review：同型·时段复核 oe/bs/dg；
 *   - kill：杀组参考方向 oe/bs + 排除双组 ex；
 *   - digit：位置模型 45 路 oe/bs/dg。
 *
 * 融合：方向源按自身置信度把概率拆到两侧（另外一维各半），双组源两格各 0.5；
 *       每条源按近 60 期已复核命中率加权 w = clamp(1 + 2×(命中率−50%), 0.3, 2)，样本 <10 时 w=1。
 *       汇总成四格分布，单双/大小取边缘 ≥50%，双组取分布最高两格。
 *
 * 口径：0 权重观测账本，不参与面板/主账本/模拟注；开奖前刷新为最后一次快照，开奖后冻结。
 *       2026-12-02 近 500 帧 walk-forward：融合 54.8/55.8/58.8，上游 54.6/53.0/56.2，
 *       配对 McNemar p≈0.48–0.90，无显著增量，因此只做观测展示。
 */
const predictionLog = require('./predictionLog');
const dabai = require('./dabai');

const MAX_RECORDS = 2000;
const WEIGHT_WIN = 60;
const WEIGHT_PRIOR = 10;
const WEIGHT_GAIN = 2;
const WEIGHT_RANGE = [0.3, 2];
const CELLS = ['大单', '大双', '小单', '小双'];
const BASE = { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
const DIMS = ['oe', 'bs', 'dg'];
const DIM_NAMES = { oe: '单双', bs: '大小', dg: '双组' };

const GROUPS = [
  { key: 'upstream', name: '上游算法' },
  { key: 'review', name: '同型 · 时段复核' },
  { key: 'kill', name: '杀组 · 参考与排除' },
  { key: 'digit', name: '位置模型 45 路' },
];

const SOURCE_META = {
  up_oe: { key: 'up_oe', name: '上游融合', sub: '单双', group: 'upstream', kind: 'oe' },
  up_bs: { key: 'up_bs', name: '上游融合', sub: '大小', group: 'upstream', kind: 'bs' },
  up_dg: { key: 'up_dg', name: '上游融合', sub: '双组', group: 'upstream', kind: 'combo' },
  review_oe: { key: 'review_oe', name: '同型·时段复核', sub: '单双', group: 'review', kind: 'oe' },
  review_bs: { key: 'review_bs', name: '同型·时段复核', sub: '大小', group: 'review', kind: 'bs' },
  review_dg: { key: 'review_dg', name: '同型·时段复核', sub: '双组', group: 'review', kind: 'combo' },
  kill_oe: { key: 'kill_oe', name: '杀组参考方向', sub: '单双', group: 'kill', kind: 'oe' },
  kill_bs: { key: 'kill_bs', name: '杀组参考方向', sub: '大小', group: 'kill', kind: 'bs' },
  kill_ex: { key: 'kill_ex', name: '杀组排除双组', sub: '补集', group: 'kill', kind: 'combo' },
  digit_oe: { key: 'digit_oe', name: '位置模型 45 路', sub: '单双', group: 'digit', kind: 'oe' },
  digit_bs: { key: 'digit_bs', name: '位置模型 45 路', sub: '大小', group: 'digit', kind: 'bs' },
  digit_dg: { key: 'digit_dg', name: '位置模型 45 路', sub: '双组', group: 'digit', kind: 'combo' },
};
const SOURCE_KEYS = Object.keys(SOURCE_META);

const METHOD = {
  label: '近 60 期命中率加权 · 12 源',
  desc: '9 条影子赛道 + 上游三轨；方向源按置信度拆两侧，双组源两格各 0.5，' +
    '权重 = 1 + 2×(近 60 期命中率 − 50%)，限制在 0.3–2.0，样本不足 10 期按 1。',
  backtest: '2026-12-02 近 500 帧 walk-forward：融合 单双 54.8% / 大小 55.8% / 双组 58.8%，' +
    '上游 54.6% / 53.0% / 56.2%，配对 McNemar p≈0.48–0.90；无显著增量，仅作观测。',
  weight: '0 权重',
};

let ready = false;

function getDb() {
  const d = predictionLog.getDb();
  if (ready) return d;
  d.exec(
    'CREATE TABLE IF NOT EXISTS fusion_log (' +
    '  issue TEXT PRIMARY KEY,' +
    '  created_at INTEGER NOT NULL,' +
    '  updated_at INTEGER NOT NULL,' +
    '  oe_pick TEXT, bs_pick TEXT, dg_pick TEXT,' +
    '  detail TEXT,' +
    '  settled INTEGER NOT NULL DEFAULT 0,' +
    '  sum INTEGER, actual TEXT, draw_time TEXT,' +
    '  oe_hit INTEGER, bs_hit INTEGER, dg_hit INTEGER,' +
    '  settled_at INTEGER,' +
    '  oe_streak_dir TEXT, oe_streak_len INTEGER,' +
    '  bs_streak_dir TEXT, bs_streak_len INTEGER,' +
    '  dg_streak_dir TEXT, dg_streak_len INTEGER' +
    ')'
  );
  d.exec('CREATE INDEX IF NOT EXISTS idx_fusion_settled ON fusion_log (settled)');
  d.exec('CREATE TABLE IF NOT EXISTS fusion_meta (key TEXT PRIMARY KEY, value TEXT)');
  ready = true;
  return d;
}

function touch(ts) {
  getDb().prepare(
    "INSERT INTO fusion_meta (key, value) VALUES ('updated', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(String(ts || Date.now()));
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function pct1(v) { return Math.round(v * 1000) / 10; }

function actualText(sum) {
  return sum == null ? null : dabai.actualCombo(Number(sum));
}

function judge(dim, pick, sum) {
  if (sum == null || pick == null) return null;
  const s = Number(sum);
  if (dim === 'oe') return pick === (s % 2 ? '单' : '双') ? 1 : 0;
  if (dim === 'bs') return pick === (s >= 14 ? '大' : '小') ? 1 : 0;
  return String(pick).split('+').indexOf(dabai.actualCombo(s)) >= 0 ? 1 : 0;
}

/** 一条源的历史命中率与样本量；scope = shadow | rhythm，供融合权重与 UI 展示 */
function historyRate(scope, key, limit) {
  const d = getDb();
  const table = scope === 'rhythm' ? 'rhythm_log' : 'shadow_log';
  const col = scope === 'rhythm' ? 'market' : 'track';
  let rows = [];
  try {
    rows = d.prepare(
      'SELECT hit FROM ' + table + ' WHERE ' + col + ' = ? AND settled = 1 ' +
      'ORDER BY CAST(issue AS INTEGER) ASC'
    ).all(key);
  } catch (e) { return { n: 0, rate: 0.5 }; }
  const n = rows.length;
  const win = rows.slice(-(limit || WEIGHT_WIN));
  const hits = win.reduce((a, r) => a + (r.hit === 1 ? 1 : 0), 0);
  return { n, rate: win.length ? hits / win.length : 0.5 };
}

function weightFrom(rate, n) {
  if (!n || n < WEIGHT_PRIOR) return 1;
  return clamp(1 + WEIGHT_GAIN * (rate - 0.5), WEIGHT_RANGE[0], WEIGHT_RANGE[1]);
}

function dirCells(pick, p) {
  const q = 1 - p;
  const o = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  if (pick === '单') { o.大单 = p / 2; o.小单 = p / 2; o.大双 = q / 2; o.小双 = q / 2; }
  else { o.大双 = p / 2; o.小双 = p / 2; o.大单 = q / 2; o.小单 = q / 2; }
  return o;
}

function bsCells(pick, p) {
  const q = 1 - p;
  const o = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  if (pick === '大') { o.大单 = p / 2; o.大双 = p / 2; o.小单 = q / 2; o.小双 = q / 2; }
  else { o.小单 = p / 2; o.小双 = p / 2; o.大单 = q / 2; o.大双 = q / 2; }
  return o;
}

function pairCells(cells) {
  const o = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  if (Array.isArray(cells) && cells.length === 2) {
    o[cells[0]] += 0.5;
    o[cells[1]] += 0.5;
  }
  return o;
}

/**
 * 纯融合：sources = [{ key, kind, pick, p, cells, weight }]
 * 返回四格分布 + 单双/大小/双组推荐；无可算源时返回 null。
 */
function fuse(sources) {
  const acc = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  let den = 0;
  let used = 0;
  for (const s of sources || []) {
    if (!s || !s.key) continue;
    let dist = null;
    if (s.kind === 'combo') {
      const cells = Array.isArray(s.cells) ? s.cells : String(s.pick || '').split('+');
      if (cells.length !== 2 || !BASE[cells[0]] || !BASE[cells[1]]) continue;
      dist = pairCells(cells);
    } else {
      const p = clamp(Number(s.p) || 0.5, 0.5, 0.95);
      dist = s.kind === 'bs' ? bsCells(s.pick, p) : dirCells(s.pick, p);
    }
    const w = s.weight == null ? 1 : Number(s.weight);
    if (!isFinite(w) || w <= 0) continue;
    for (const c of CELLS) acc[c] += dist[c] * w;
    den += w;
    used += 1;
  }
  if (!den || used < 2) return null;
  for (const c of CELLS) acc[c] /= den;

  const oeDist = { 单: acc.大单 + acc.小单, 双: acc.大双 + acc.小双 };
  const bsDist = { 大: acc.大单 + acc.大双, 小: acc.小单 + acc.小双 };
  const order = CELLS.slice().sort((a, b) => (acc[b] - acc[a]) || (BASE[b] - BASE[a]) || (CELLS.indexOf(a) - CELLS.indexOf(b)));
  const cells = order.slice(0, 2);
  const oePick = oeDist.单 >= 0.5 ? '单' : '双';
  const bsPick = bsDist.大 >= 0.5 ? '大' : '小';

  return {
    acc,
    oe: { pick: oePick, pct: pct1(Math.max(oeDist.单, oeDist.双)), dist: { 单: pct1(oeDist.单), 双: pct1(oeDist.双) } },
    bs: { pick: bsPick, pct: pct1(Math.max(bsDist.大, bsDist.小)), dist: { 大: pct1(bsDist.大), 小: pct1(bsDist.小) } },
    dg: {
      pick: cells.join('+'),
      cells,
      pct: pct1(acc[cells[0]] + acc[cells[1]]),
      dist: order.map((c) => ({ cell: c, pct: pct1(acc[c]) })),
    },
    used,
  };
}

/** 源与最终结论的对齐：方向源比方向；双组源给重合格数 */
function alignOf(source, fused) {
  const out = { oe: null, bs: null, dg: null };
  if (source.kind === 'oe') out.oe = source.pick === fused.oe.pick;
  else if (source.kind === 'bs') out.bs = source.pick === fused.bs.pick;
  if (source.kind === 'combo') {
    const cells = Array.isArray(source.cells) ? source.cells : String(source.pick || '').split('+');
    out.dg = cells.filter((c) => fused.dg.cells.indexOf(c) >= 0).length;
    const oes = cells.map((c) => c.slice(1));
    const bss = cells.map((c) => c[0]);
    if (oes[0] === oes[1]) out.oe = oes[0] === fused.oe.pick;
    if (bss[0] === bss[1]) out.bs = bss[0] === fused.bs.pick;
  }
  return out;
}

/* ---------------- 入账 / 复核 ---------------- */

function currentRuns() {
  const d = getDb();
  const runs = {};
  for (const dim of DIMS) {
    const rows = d.prepare(
      'SELECT ' + dim + '_hit AS hit FROM fusion_log WHERE settled = 1 ' +
      'ORDER BY CAST(issue AS INTEGER) ASC'
    ).all();
    let dir = null;
    let len = 0;
    for (const r of rows) {
      if (r.hit == null) continue;
      const h = r.hit === 1;
      if (dir === h) len += 1;
      else { dir = h; len = 1; }
    }
    runs[dim] = { dir: dir == null ? null : (dir ? 'hit' : 'miss'), len };
  }
  return runs;
}

/** 按 issue 升序重算三维连势：settled 行含该期，pending 行是预测时的当前连势 */
function refreshStreaks() {
  const d = getDb();
  const rows = d.prepare(
    'SELECT issue, settled, oe_hit, bs_hit, dg_hit FROM fusion_log ORDER BY CAST(issue AS INTEGER) ASC'
  ).all();
  if (!rows.length) return;
  const upd = d.prepare(
    'UPDATE fusion_log SET ' +
    'oe_streak_dir = ?, oe_streak_len = ?, ' +
    'bs_streak_dir = ?, bs_streak_len = ?, ' +
    'dg_streak_dir = ?, dg_streak_len = ? WHERE issue = ?'
  );
  const st = { oe: { dir: null, len: 0 }, bs: { dir: null, len: 0 }, dg: { dir: null, len: 0 } };
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      for (const dim of DIMS) {
        if (!r.settled) continue;
        const hit = r[dim + '_hit'];
        if (hit == null) continue;
        const h = hit === 1;
        if (st[dim].dir === h) st[dim].len += 1;
        else { st[dim].dir = h; st[dim].len = 1; }
      }
      upd.run(
        st.oe.dir == null ? null : (st.oe.dir ? 'hit' : 'miss'), st.oe.len,
        st.bs.dir == null ? null : (st.bs.dir ? 'hit' : 'miss'), st.bs.len,
        st.dg.dir == null ? null : (st.dg.dir ? 'hit' : 'miss'), st.dg.len,
        r.issue
      );
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

function record(issue, fused) {
  const d = getDb();
  const now = Date.now();
  const runs = currentRuns();
  const detail = {
    method: METHOD.label,
    sources: fused.sources || [],
    oe: fused.oe,
    bs: fused.bs,
    dg: fused.dg,
    upstream: fused.upstream || null,
    note: METHOD.backtest,
  };
  d.prepare(
    'INSERT INTO fusion_log (issue, created_at, updated_at, oe_pick, bs_pick, dg_pick, detail, settled, ' +
    'oe_streak_dir, oe_streak_len, bs_streak_dir, bs_streak_len, dg_streak_dir, dg_streak_len) ' +
    'VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?) ' +
    'ON CONFLICT(issue) DO UPDATE SET ' +
    '  updated_at = excluded.updated_at, oe_pick = excluded.oe_pick, bs_pick = excluded.bs_pick, ' +
    '  dg_pick = excluded.dg_pick, detail = excluded.detail, ' +
    '  oe_streak_dir = excluded.oe_streak_dir, oe_streak_len = excluded.oe_streak_len, ' +
    '  bs_streak_dir = excluded.bs_streak_dir, bs_streak_len = excluded.bs_streak_len, ' +
    '  dg_streak_dir = excluded.dg_streak_dir, dg_streak_len = excluded.dg_streak_len ' +
    'WHERE fusion_log.settled = 0'
  ).run(
    String(issue), now, now, fused.oe.pick, fused.bs.pick, fused.dg.pick, JSON.stringify(detail),
    runs.oe.dir, runs.oe.len, runs.bs.dir, runs.bs.len, runs.dg.dir, runs.dg.len
  );
  touch(now);
}

function settle(drawMap) {
  if (!drawMap || !drawMap.size) return [];
  const d = getDb();
  const rows = d.prepare('SELECT issue, oe_pick, bs_pick, dg_pick FROM fusion_log WHERE settled = 0').all();
  if (!rows.length) return [];
  const upd = d.prepare(
    'UPDATE fusion_log SET settled = 1, sum = ?, actual = ?, draw_time = ?, ' +
    'oe_hit = ?, bs_hit = ?, dg_hit = ?, settled_at = ? WHERE issue = ?'
  );
  const newly = [];
  let last = 0;
  d.exec('BEGIN');
  try {
    for (const r of rows) {
      const draw = drawMap.get(String(r.issue));
      if (!draw || draw.sum == null) continue;
      last = Date.now();
      const oh = judge('oe', r.oe_pick, draw.sum);
      const bh = judge('bs', r.bs_pick, draw.sum);
      const gh = judge('dg', r.dg_pick, draw.sum);
      upd.run(draw.sum, actualText(draw.sum), draw.time || null, oh, bh, gh, last, r.issue);
      newly.push({ issue: String(r.issue), hits: { oe: oh === 1, bs: bh === 1, dg: gh === 1 } });
    }
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  if (newly.length) {
    refreshStreaks();
    touch(last);
  }
  return newly;
}

/** 每期调用：先复核往期，再用调用方给出的源快照记录目标期 */
function sync(drawMap, targetIssue, sources) {
  const settled = settle(drawMap);
  if (!targetIssue || !Array.isArray(sources) || !sources.length) { prune(); return { settled, fused: null }; }
  const fused = fuse(sources);
  if (!fused) { prune(); return { settled, fused: null }; }
  const enriched = sources.map((s) => Object.assign({}, s, { agree: alignOf(s, fused) }));
  fused.sources = enriched;
  const up = enriched.filter((s) => s.group === 'upstream');
  fused.upstream = {
    oe: (up.find((s) => s.kind === 'oe') || {}).pick || null,
    bs: (up.find((s) => s.kind === 'bs') || {}).pick || null,
    dg: (up.find((s) => s.kind === 'combo') || {}).pick || null,
  };
  record(targetIssue, fused);
  prune();
  return { settled, fused };
}

function prune() {
  try {
    getDb().prepare(
      'DELETE FROM fusion_log WHERE issue NOT IN (' +
      '  SELECT issue FROM fusion_log ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?' +
      ')'
    ).run(MAX_RECORDS);
  } catch (e) { /* ignore */ }
}

/* ---------------- 统计 / 展示 ---------------- */

function summaryOf(dim) {
  const d = getDb();
  const rows = d.prepare(
    'SELECT ' + dim + '_hit AS hit FROM fusion_log WHERE settled = 1 AND ' + dim + '_hit IS NOT NULL ' +
    'ORDER BY CAST(issue AS INTEGER) ASC'
  ).all().map((r) => r.hit === 1);
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM fusion_log').get().n) || 0;
  const settled = rows.length;
  const hits = rows.filter(Boolean).length;
  const last30 = rows.slice(-30);
  const recentHits = last30.filter(Boolean).length;
  let dir = null;
  let len = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (dir == null) { dir = rows[i]; len = 1; }
    else if (rows[i] === dir) len++;
    else break;
  }
  let bestHit = 0;
  let bestMiss = 0;
  let cur = null;
  let run = 0;
  for (const h of rows) {
    if (cur === h) run++;
    else { cur = h; run = 1; }
    if (h && run > bestHit) bestHit = run;
    if (!h && run > bestMiss) bestMiss = run;
  }
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    dim,
    name: DIM_NAMES[dim],
    total,
    settled,
    hits,
    hitRate: pct(hits, settled),
    recent: last30.length,
    recentHits,
    recentHitRate: pct(recentHits, last30.length),
    streak: { dir: dir == null ? null : (dir ? 'hit' : 'miss'), len },
    bestHit,
    bestMiss,
    pending: total - settled,
  };
}

function recordOut(r, withDetail) {
  let detail = null;
  if (withDetail && r.detail) {
    try { detail = JSON.parse(r.detail); } catch (e) { detail = null; }
  }
  const picks = { oe: r.oe_pick, bs: r.bs_pick, dg: r.dg_pick };
  const hits = {
    oe: r.settled && r.oe_hit != null ? r.oe_hit === 1 : null,
    bs: r.settled && r.bs_hit != null ? r.bs_hit === 1 : null,
    dg: r.settled && r.dg_hit != null ? r.dg_hit === 1 : null,
  };
  let score = null;
  if (r.settled) score = DIMS.reduce((a, k) => a + (hits[k] ? 1 : 0), 0);
  const streak = {};
  for (const dim of DIMS) {
    streak[dim] = {
      dir: r[dim + '_streak_dir'] || null,
      len: Number(r[dim + '_streak_len']) || 0,
    };
  }
  return {
    issue: String(r.issue),
    at: fmtTime(r.updated_at || r.created_at),
    picks,
    hits,
    score,
    settled: !!r.settled,
    sum: r.settled ? r.sum : null,
    actual: r.settled ? r.actual : null,
    drawTime: r.settled ? r.draw_time : null,
    streak,
    detail,
  };
}

function recent(limit) {
  const d = getDb();
  const n = Math.max(1, Math.min(30, Number(limit) || 8));
  return d.prepare(
    'SELECT * FROM fusion_log ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
  ).all(n).map((r) => recordOut(r, false));
}

function payload(targetIssue, limit) {
  const d = getDb();
  const m = d.prepare("SELECT value FROM fusion_meta WHERE key = 'updated'").get();
  const latestRow = d.prepare(
    'SELECT * FROM fusion_log ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT 1'
  ).get();
  const summary = { updated: fmtTime(m ? Number(m.value) : 0), updatedTs: m ? Number(m.value) : 0 };
  summary.targetIssue = targetIssue || (latestRow ? String(latestRow.issue) : null);
  summary.latest = latestRow ? recordOut(latestRow, true) : null;
  summary.summary = {};
  for (const dim of DIMS) summary.summary[dim] = summaryOf(dim);
  summary.recent = recent(limit || 8);
  summary.method = METHOD;
  summary.groups = GROUPS.map((g) => ({
    key: g.key,
    name: g.name,
    sources: SOURCE_KEYS.filter((k) => SOURCE_META[k].group === g.key).map((k) => SOURCE_META[k]),
  }));
  summary.ok = true;
  return summary;
}

function history(q) {
  const d = getDb();
  const page = Math.max(1, parseInt(q && q.page || '1', 10) || 1);
  const limit = Math.min(50, Math.max(10, parseInt(q && q.limit || '20', 10) || 20));
  const where = [];
  const args = [];
  if (q && q.result === 'hit') where.push('settled = 1 AND oe_hit = 1 AND bs_hit = 1 AND dg_hit = 1');
  else if (q && q.result === 'miss') where.push('settled = 1 AND (oe_hit = 0 OR bs_hit = 0 OR dg_hit = 0)');
  else if (q && q.result === 'pending') where.push('settled = 0');
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(d.prepare('SELECT COUNT(*) AS n FROM fusion_log' + w).get(...args).n) || 0;
  const rows = d.prepare(
    'SELECT * FROM fusion_log' + w + ' ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
  ).all(...args, limit, (page - 1) * limit).map((r) => recordOut(r, false));
  const summary = {};
  for (const dim of DIMS) summary[dim] = summaryOf(dim);
  return {
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
    rows,
    summary,
  };
}

function adminStats() {
  const out = { tracks: {} };
  for (const dim of DIMS) out.tracks[dim] = summaryOf(dim);
  return out;
}

function clearLogs() {
  const d = getDb();
  const n = Number(d.prepare('DELETE FROM fusion_log').run().changes) || 0;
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
  fuse,
  payload,
  history,
  recent,
  summaryOf,
  adminStats,
  clearLogs,
  historyRate,
  weightFrom,
  getDb,
  SOURCE_META,
  SOURCE_KEYS,
  GROUPS,
  METHOD,
  DIMS,
  CELLS,
};

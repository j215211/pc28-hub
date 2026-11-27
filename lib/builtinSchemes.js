'use strict';
/**
 * 系统内置预测方案（20 种）
 *   - 只用本地开奖数据推导，不依赖上游算法，因此不会与三方预测源冲突
 *   - 每种方案给出「单双 + 大小」下期判断，并按自身优势维度组合成双组
 *   - 用历史开奖做逐期走查（walk-forward）评分，排名后加权聚合推荐最优双组
 *   - 目标期赛前快照、逐方案双组与聚合共识写入 data/predictions.db，开奖后复核
 */
const path = require('path');
const dabai = require('./dabai');
const ledger = require('./predictionLog');

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
const COMBO_PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];
const BACKTEST_ISSUES = 30;
const KEEP_ISSUES = 260;
const MIN_SAMPLE = 20;
const EVAL_WINDOW = 900;

const parity = (sum) => (sum % 2 ? '单' : '双');
const size = (sum) => (sum >= 14 ? '大' : '小');
const other = (v) => (v === '大' ? '小' : v === '小' ? '大' : v === '单' ? '双' : '单');
const last = (a) => a[a.length - 1];
const lastN = (a, n) => a.slice(Math.max(0, a.length - n));

function majority(values, keys) {
  let a = 0, b = 0;
  for (const v of values) {
    if (v === keys[0]) a++;
    else if (v === keys[1]) b++;
  }
  return a >= b ? keys[0] : keys[1];
}

function minority(values, keys) {
  let a = 0, b = 0;
  for (const v of values) {
    if (v === keys[0]) a++;
    else if (v === keys[1]) b++;
  }
  return a < b ? keys[0] : keys[1];
}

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

function markov(seq, keys) {
  if (seq.length < 4) return last(seq) || keys[0];
  const from = last(seq);
  const counts = {};
  counts[keys[0]] = 0;
  counts[keys[1]] = 0;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i - 1] === from && counts[seq[i]] != null) counts[seq[i]]++;
  }
  if (!counts[keys[0]] && !counts[keys[1]]) return from;
  return counts[keys[0]] >= counts[keys[1]] ? keys[0] : keys[1];
}

function avgSums(draws) {
  if (!draws.length) return 0;
  return draws.reduce((s, d) => s + Number(d.sum || 0), 0) / draws.length;
}

/** 20 种方案定义；fn(history) → {oe, bs} */
const SCHEMES = [
  {
    id: 'b01', name: '顺势跟随', focus: 'auto', desc: '沿用上期和值的大小与单双',
    fn: (h) => ({ oe: parity(last(h).sum), bs: size(last(h).sum) }),
  },
  {
    id: 'b02', name: '全面反转', focus: 'auto', desc: '与上期大小、单双全部相反',
    fn: (h) => ({ oe: other(parity(last(h).sum)), bs: other(size(last(h).sum)) }),
  },
  {
    id: 'b03', name: '单双跟随 · 大小多数', focus: 'oe', desc: '单双跟随上期，大小取近 5 期多数',
    fn: (h) => ({
      oe: parity(last(h).sum),
      bs: majority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
  {
    id: 'b04', name: '单双反转 · 大小多数', focus: 'oe', desc: '单双反转上期，大小取近 5 期多数',
    fn: (h) => ({
      oe: other(parity(last(h).sum)),
      bs: majority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
  {
    id: 'b05', name: '大小跟随 · 单双多数', focus: 'bs', desc: '大小跟随上期，单双取近 3 期多数',
    fn: (h) => ({
      bs: size(last(h).sum),
      oe: majority(lastN(h, 3).map((d) => parity(d.sum)), ['单', '双']),
    }),
  },
  {
    id: 'b06', name: '大小反转 · 单双多数', focus: 'bs', desc: '大小反转上期，单双取近 3 期多数',
    fn: (h) => ({
      bs: other(size(last(h).sum)),
      oe: majority(lastN(h, 3).map((d) => parity(d.sum)), ['单', '双']),
    }),
  },
  {
    id: 'b07', name: '均值回归', focus: 'auto', desc: '近 5 期均值和偏离 13.5 时反向，单双取均值尾数',
    fn: (h) => {
      const avg = avgSums(lastN(h, 5));
      return { bs: avg > 13.5 ? '小' : '大', oe: parity(Math.round(avg)) };
    },
  },
  {
    id: 'b08', name: '趋势延续', focus: 'bs', desc: '近 3 期均值高于前 3 期看大，否则看小；单双跟随上期',
    fn: (h) => {
      const a = avgSums(lastN(h, 3));
      const b = avgSums(h.slice(Math.max(0, h.length - 6), Math.max(0, h.length - 3))) || a;
      return { bs: a >= b ? '大' : '小', oe: parity(last(h).sum) };
    },
  },
  {
    id: 'b09', name: '首号映射', focus: 'auto', desc: '按上期第一个号码的单双与大小映射',
    fn: (h) => {
      const n = Number((last(h).num || [0])[0]) || 0;
      return { oe: n % 2 ? '单' : '双', bs: n >= 5 ? '大' : '小' };
    },
  },
  {
    id: 'b10', name: '三号映射', focus: 'auto', desc: '按上期第三个号码的单双与大小映射',
    fn: (h) => {
      const n = Number((last(h).num || [0, 0, 0])[2]) || 0;
      return { oe: n % 2 ? '单' : '双', bs: n >= 5 ? '大' : '小' };
    },
  },
  {
    id: 'b11', name: '单双近 5 多数', focus: 'oe', desc: '近 5 期单双多数，大小跟随上期',
    fn: (h) => ({
      oe: majority(lastN(h, 5).map((d) => parity(d.sum)), ['单', '双']),
      bs: size(last(h).sum),
    }),
  },
  {
    id: 'b12', name: '单双近 5 少数', focus: 'oe', desc: '近 5 期单双少数，大小反转上期',
    fn: (h) => ({
      oe: minority(lastN(h, 5).map((d) => parity(d.sum)), ['单', '双']),
      bs: other(size(last(h).sum)),
    }),
  },
  {
    id: 'b13', name: '大小近 5 少数', focus: 'bs', desc: '近 5 期大小少数，单双跟随上期',
    fn: (h) => ({
      bs: minority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
      oe: parity(last(h).sum),
    }),
  },
  {
    id: 'b14', name: '连开延续', focus: 'auto', desc: '大小、单双都延续当前连开方向',
    fn: (h) => {
      const oe = streak(h.map((d) => parity(d.sum))).last;
      const bs = streak(h.map((d) => size(d.sum))).last;
      return { oe: oe || '单', bs: bs || '大' };
    },
  },
  {
    id: 'b15', name: '连开反转', focus: 'auto', desc: '大小、单双都押当前连开中断',
    fn: (h) => {
      const oe = streak(h.map((d) => parity(d.sum))).last;
      const bs = streak(h.map((d) => size(d.sum))).last;
      return { oe: other(oe || '单'), bs: other(bs || '大') };
    },
  },
  {
    id: 'b16', name: '马尔可夫 · 单双', focus: 'oe', desc: '按历史「单双 → 下期单双」转移概率，大小跟随上期',
    fn: (h) => ({
      oe: markov(h.map((d) => parity(d.sum)), ['单', '双']),
      bs: size(last(h).sum),
    }),
  },
  {
    id: 'b17', name: '马尔可夫 · 大小', focus: 'bs', desc: '按历史「大小 → 下期大小」转移概率，单双跟随上期',
    fn: (h) => ({
      bs: markov(h.map((d) => size(d.sum)), ['大', '小']),
      oe: parity(last(h).sum),
    }),
  },
  {
    id: 'b18', name: '单双冷门回补', focus: 'oe', desc: '近 20 期出现较少的单双，大小取近 5 期多数',
    fn: (h) => ({
      oe: minority(lastN(h, 20).map((d) => parity(d.sum)), ['单', '双']),
      bs: majority(lastN(h, 5).map((d) => size(d.sum)), ['大', '小']),
    }),
  },
  {
    id: 'b19', name: '大小冷门回补', focus: 'bs', desc: '近 20 期出现较少的大小，单双取近 5 期多数',
    fn: (h) => ({
      bs: minority(lastN(h, 20).map((d) => size(d.sum)), ['大', '小']),
      oe: majority(lastN(h, 5).map((d) => parity(d.sum)), ['单', '双']),
    }),
  },
  {
    id: 'b20', name: '差值动量', focus: 'auto', desc: '相邻两期和值上升看大、下降看小；单双按差值奇偶',
    fn: (h) => {
      if (h.length < 2) return { oe: parity(last(h).sum), bs: size(last(h).sum) };
      const diff = Number(last(h).sum) - Number(h[h.length - 2].sum);
      return { oe: Math.abs(diff) % 2 ? '单' : '双', bs: diff >= 0 ? '大' : '小' };
    },
  },
];

function pairFor(pred, focus, oeEdge, bsEdge) {
  let dim = focus;
  if (dim === 'auto') dim = oeEdge > bsEdge ? 'oe' : 'bs';
  if (dim === 'oe') {
    return [pred.bs + pred.oe, other(pred.bs) + pred.oe];
  }
  return [pred.bs + pred.oe, pred.bs + other(pred.oe)];
}

function pairCover(cells) {
  if (cells[0][0] === cells[1][0]) return '覆盖「' + cells[0][0] + '」';
  if (cells[0][1] === cells[1][1]) return '覆盖「' + cells[0][1] + '」';
  return '对角两组';
}

function scoreOf(hit10, hit20, hitN20, rate, n, streakDir, streakLen) {
  let score = 0.5 * (hit10 / 10) + 0.3 * (hit20 / hitN20) + 0.2 * (rate / 100);
  if (streakDir === 'hit' && streakLen >= 2) score += Math.min(0.06, 0.02 * streakLen);
  if (streakDir === 'miss' && streakLen >= 2) score -= Math.min(0.10, 0.03 * streakLen);
  if (n < 10) score *= 0.9;
  return Math.round(Math.max(0, Math.min(1, score)) * 1000) / 10;
}

/** 逐期走查评估 20 种方案 */
function evaluateSchemes(draws) {
  // 只回看最近一段历史：走查是 O(n²)，窗口限定在 900 期即可反映方案近期状态
  const data = draws.length > EVAL_WINDOW ? draws.slice(-EVAL_WINDOW) : draws;
  const n = data.length;
  const warm = Math.min(30, Math.max(8, Math.floor(n / 10)));
  const schemes = SCHEMES.map((def) => {
    const samples = [];
    let oeWin = 0, bsWin = 0;
    for (let i = warm; i < n - 1; i++) {
      const hist = data.slice(0, i + 1);
      let pred;
      try { pred = def.fn(hist); } catch (e) { pred = null; }
      if (!pred || !pred.oe || !pred.bs) continue;
      const actualDraw = data[i + 1];
      const actual = { oe: parity(actualDraw.sum), bs: size(actualDraw.sum), dg: actualDraw.combo };
      const oeHit = pred.oe === actual.oe;
      const bsHit = pred.bs === actual.bs;
      if (oeHit) oeWin++;
      if (bsHit) bsWin++;
      const cnt = samples.length + 1;
      const oeEdge = Math.abs((oeWin / cnt) * 100 - 50);
      const bsEdge = Math.abs((bsWin / cnt) * 100 - 50);
      const cells = pairFor(pred, def.focus, oeEdge, bsEdge);
      const hit = cells.indexOf(actual.dg) >= 0;
      samples.push({
        issue: String(actualDraw.issue),
        pred: cells[0] + '+' + cells[1],
        cells,
        oe: pred.oe,
        bs: pred.bs,
        actual: actual.dg,
        sum: actualDraw.sum,
        hit,
      });
    }

    const total = samples.length;
    let oeHitN = 0, bsHitN = 0, pairHitN = 0;
    for (const s of samples) {
      const sum = Number(s.sum);
      if (s.oe === parity(sum)) oeHitN++;
      if (s.bs === size(sum)) bsHitN++;
      if (s.hit) pairHitN++;
    }
    const oeRate = total ? Math.round((oeHitN / total) * 1000) / 10 : 0;
    const bsRate = total ? Math.round((bsHitN / total) * 1000) / 10 : 0;
    const pairRate = total ? Math.round((pairHitN / total) * 1000) / 10 : 0;
    const last10 = samples.slice(-10);
    const last20 = samples.slice(-20);
    const hit10 = last10.filter((s) => s.hit).length;
    const hit20 = last20.filter((s) => s.hit).length;
    const hitN20 = Math.min(20, total) || 1;
    let st = { dir: null, len: 0 };
    if (samples.length) {
      const dir = last(samples).hit;
      let len = 0;
      for (let i = samples.length - 1; i >= 0; i--) {
        if (samples[i].hit === dir) len++;
        else break;
      }
      st = { dir: dir ? 'hit' : 'miss', len };
    }
    const score = scoreOf(hit10, hit20, hitN20, pairRate, total, st.dir, st.len);

    let next = null;
    if (n) {
      try { next = def.fn(data); } catch (e) { next = null; }
    }
    if (next) {
      const oeEdge = Math.abs(oeRate - 50);
      const bsEdge = Math.abs(bsRate - 50);
      const cells = pairFor(next, def.focus, oeEdge, bsEdge);
      next = {
        oe: next.oe,
        bs: next.bs,
        cells,
        pair: cells[0] + '+' + cells[1],
        cover: pairCover(cells),
        dim: def.focus === 'oe' ? 'oe' : def.focus === 'bs' ? 'bs' : (oeEdge > bsEdge ? 'oe' : 'bs'),
      };
    }

    return {
      id: def.id,
      name: def.name,
      desc: def.desc,
      focus: def.focus,
      score,
      n: total,
      oeHits: oeHitN,
      bsHits: bsHitN,
      pairHits: pairHitN,
      oeRate,
      bsRate,
      pairRate,
      hit10,
      hit20,
      rate10: total ? Math.round((hit10 / Math.min(10, total)) * 1000) / 10 : 0,
      rate20: total ? Math.round((hit20 / hitN20) * 1000) / 10 : 0,
      streak: st,
      recent: samples.slice(-30),
      next,
    };
  });

  schemes.sort((a, b) => b.score - a.score);

  // 用排名靠前且样本足够的方案做加权聚合
  let pool = schemes.filter((s) => s.next && s.n >= MIN_SAMPLE).slice(0, 8);
  if (!pool.length) pool = schemes.filter((s) => s.next).slice(0, 8);

  const cellW = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
  const oeW = { 单: 1, 双: 1 };
  const bsW = { 大: 1, 小: 1 };
  let totalW = 0;
  for (const s of pool) {
    const w = 0.1 + s.score / 100;
    totalW += w;
    for (const c of s.next.cells) cellW[c] += w;
    oeW[s.next.oe] += w;
    bsW[s.next.bs] += w;
  }
  const cellTotal = COMBO_KEYS.reduce((sum, k) => sum + cellW[k], 0);
  const cellPct = {};
  COMBO_KEYS.forEach((k) => { cellPct[k] = Math.round((cellW[k] / cellTotal) * 1000) / 10; });

  const pairs = COMBO_PAIRS.map((cells) => {
    const pct = Math.round((cellPct[cells[0]] + cellPct[cells[1]]) * 10) / 10;
    return { pick: cells[0] + '+' + cells[1], cells, pct, cover: pairCover(cells) };
  }).sort((a, b) => b.pct - a.pct);
  const best = pool.length ? pairs[0] : null;

  const oeTotal = oeW.单 + oeW.双;
  const bsTotal = bsW.大 + bsW.小;
  const oePick = oeW.双 > oeW.单 ? '双' : '单';
  const bsPick = bsW.小 > bsW.大 ? '小' : '大';
  const oePct = Math.round((Math.max(oeW.单, oeW.双) / oeTotal) * 1000) / 10;
  const bsPct = Math.round((Math.max(bsW.大, bsW.小) / bsTotal) * 1000) / 10;

  const confidence = best ? best.pct : 0;
  const level = pool.length >= 5 ? (confidence >= 65 ? 'high' : confidence >= 56 ? 'mid' : 'low') : 'low';

  return {
    schemes,
    pool: pool.map((s) => s.id),
    consensus: {
      oe: { pick: oePick, pct: oePct, counts: [oeW.单, oeW.双], labels: ['单', '双'] },
      bs: { pick: bsPick, pct: bsPct, counts: [bsW.大, bsW.小], labels: ['大', '小'] },
      dg: {
        pick: best ? best.pick : null,
        cells: best ? best.cells : null,
        cover: best ? best.cover : '',
        pct: confidence,
        level,
        pairs,
        combos: COMBO_KEYS.map((k) => ({ key: k, pct: cellPct[k], count: Math.round((cellW[k] - 1) * 10) / 10 })),
        pool: pool.length,
      },
    },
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
  db();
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
    for (const s of ev.schemes) {
      if (!s.next) continue;
      up.run('dg', issue, s.id, s.next.pair, s.score, s.score, now, now, 0);
    }
    up.run('oe', issue, '__all', ev.consensus.oe.pick, ev.consensus.oe.pct, null, now, now, 0);
    up.run('bs', issue, '__all', ev.consensus.bs.pick, ev.consensus.bs.pct, null, now, now, 0);
    up.run('dg', issue, '__all', ev.consensus.dg.pick, ev.consensus.dg.pct, null, now, now, 0);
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

/** 首次运行写入最近 30 期走查记录，避免后台 / 前端空白 */
function seedHistory(ev) {
  if (!ev || !ev.schemes.length) return;
  if (metaGet('builtin_seed_v1')) return;
  const d = db();
  const has = Number(d.prepare("SELECT COUNT(*) AS n FROM builtin WHERE scheme = '__all'").get().n) || 0;
  if (has > 0) { metaSet('builtin_seed_v1', Date.now()); return; }

  // issue -> 各方案当期走查样本
  const byIssue = new Map();
  for (const s of ev.schemes) {
    for (const sample of s.recent) {
      if (!byIssue.has(sample.issue)) byIssue.set(sample.issue, []);
      byIssue.get(sample.issue).push({ scheme: s.id, sample });
    }
  }
  // 仅 seed 最近的 30 期（recent 每方案最多 12 期，实际可覆盖 12 期）
  const issues = Array.from(byIssue.keys()).sort((a, b) => Number(a) - Number(b));
  const pick = issues.slice(-BACKTEST_ISSUES);
  if (!pick.length) return;

  const ins = d.prepare(
    'INSERT OR IGNORE INTO builtin ' +
    '(market, issue, scheme, pick, pct, score, settled, sum, actual, draw_time, hit, settled_at, backtest, created_at, updated_at) ' +
    'VALUES (?,?,?,?,?,?,1,?,?,?,?,?,1,?,?)'
  );
  const now = Date.now();
  const list = [];
  d.exec('BEGIN');
  try {
    for (const issue of pick) {
      const items = byIssue.get(issue) || [];
      const cellW = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
      let sampleSum = null;
      let actual = null;
      for (const it of items) {
        const s = it.sample;
        if (sampleSum == null) { sampleSum = s.sum; actual = s.actual; }
        const rr = ins.run('dg', issue, it.scheme, s.pred, null, null, sampleSum, actual, null,
          s.hit ? 1 : 0, now, now, now);
        if (process.env.BUILTIN_DEBUG && !rr.changes) console.error('[builtin:skip]', issue, it.scheme);
        for (const c of s.cells) cellW[c] += 1;
      }
      const total = COMBO_KEYS.reduce((sum, k) => sum + cellW[k], 0);
      let best = COMBO_PAIRS[0];
      let bestPct = -1;
      for (const cells of COMBO_PAIRS) {
        const pct = ((cellW[cells[0]] + cellW[cells[1]]) / total) * 100;
        if (pct > bestPct) { bestPct = pct; best = cells; }
      }
      const hit = best.indexOf(actual) >= 0;
      ins.run('dg', issue, '__all', best[0] + '+' + best[1], Math.round(bestPct * 10) / 10, null,
        sampleSum, actual, null, hit ? 1 : 0, now, now, now);
      list.push(issue);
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

function records(limit) {
  try {
    const n = Math.max(1, Math.min(100, Number(limit) || 12));
    return db().prepare(
      "SELECT * FROM builtin WHERE market = 'dg' AND scheme = '__all' " +
      'ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
    ).all(n).map((r) => ({
      issue: String(r.issue),
      pick: r.pick,
      pct: r.pct,
      settled: !!r.settled,
      hit: r.hit == null ? null : r.hit === 1,
      sum: r.sum,
      actual: r.actual,
      at: r.updated_at,
      backtest: r.backtest === 1,
    }));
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
  const a = String(upstream.consensus.pick).split('+');
  const b = ev.consensus.dg.cells || String(ev.consensus.dg.pick).split('+');
  const inter = a.filter((x) => b.indexOf(x) >= 0);
  const state = inter.length === 2 ? 'same' : inter.length === 1 ? 'overlap' : 'conflict';
  return {
    state,
    upstream: upstream.consensus.pick,
    builtin: ev.consensus.dg.pick,
    text: state === 'same' ? '上游双组与内置方案一致' :
      state === 'overlap' ? '上游双组与内置方案有 1 组重叠' : '上游双组与内置方案冲突',
  };
}

let evalCache = { key: '', ev: null };

function evaluateCached(draws) {
  const key = (draws.length ? draws[draws.length - 1].issue : '') + '|' + draws.length;
  if (evalCache.ev && evalCache.key === key) return evalCache.ev;
  const ev = evaluateSchemes(draws);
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
  try { seedHistory(Object.assign({ targetIssue }, ev)); } catch (e) { console.error('[builtin] 回测写入失败：' + e.message); }
  const withTarget = Object.assign({ targetIssue }, ev);
  try { writeTarget(withTarget); } catch (e) { console.error('[builtin] 写入失败：' + e.message); }
  try { prune(); } catch (e) { /* ignore */ }

  const top = ev.schemes.slice(0, 3).map((s) => ({
    id: s.id, name: s.name, desc: s.desc, focus: s.focus, score: s.score, n: s.n,
    oeRate: s.oeRate, bsRate: s.bsRate, pairRate: s.pairRate,
    hit10: s.hit10, hit20: s.hit20, streak: s.streak,
    next: s.next, recent: s.recent.slice(-12),
  }));
  const all = ev.schemes.map((s) => ({
    id: s.id, name: s.name, desc: s.desc, focus: s.focus, score: s.score, n: s.n,
    oeRate: s.oeRate, bsRate: s.bsRate, pairRate: s.pairRate,
    hit10: s.hit10, streak: s.streak, next: s.next,
  }));

  const out = {
    ok: true,
    targetIssue,
    latestIssue: latest ? latest.issue : null,
    pool: ev.pool,
    schemes: top,
    all,
    consensus: ev.consensus,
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
  return Object.assign({ pool: SCHEMES.length }, s);
}

function adminSchemes(draws) {
  const ev = evaluateCached(draws);
  return ev.schemes.map((s) => ({
    id: s.id, name: s.name, desc: s.desc, focus: s.focus, score: s.score, n: s.n,
    oeRate: s.oeRate, bsRate: s.bsRate, pairRate: s.pairRate,
    hit10: s.hit10, hit20: s.hit20, rate10: s.rate10, rate20: s.rate20,
    streak: s.streak, next: s.next, recent: s.recent,
  }));
}

function adminPage(draws, q) {
  q = q || {};
  const limit = Math.max(1, Math.min(100, Number(q.limit) || 20));
  const offset = Math.max(0, Number(q.offset) || 0);
  let rows = [];
  let total = 0;
  try {
    total = Number(db().prepare(
      "SELECT COUNT(*) AS n FROM builtin WHERE market = 'dg' AND scheme = '__all'"
    ).get().n) || 0;
    rows = db().prepare(
      "SELECT * FROM builtin WHERE market = 'dg' AND scheme = '__all' " +
      'ORDER BY settled ASC, CAST(issue AS INTEGER) DESC LIMIT ? OFFSET ?'
    ).all(limit, offset).map((r) => ({
      issue: String(r.issue),
      pick: r.pick,
      pct: r.pct,
      settled: !!r.settled,
      hit: r.hit == null ? null : r.hit === 1,
      sum: r.sum,
      actual: r.actual,
      at: r.updated_at,
      settledAt: r.settled_at,
      backtest: r.backtest === 1,
    }));
  } catch (e) { /* ignore */ }
  return {
    ok: true,
    stats: adminStats(),
    schemes: adminSchemes(draws),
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
  SCHEMES, COMBO_KEYS,
};
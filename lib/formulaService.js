'use strict';
/**
 * 算法方案服务（单双 + 大小 双玩法）
 *   - 定时抓取大白「免费 · 连中排序」全部算法：单双（type=3）、大小（type=2）
 *   - 将每个算法每期的预测按「期号」入库（data/formulas.json），形成自有历史
 *   - 用本地开奖数据独立复核每个预测节点的对/错，并做 QC（与站内对错逐条比对）
 *   - 综合近 10 / 近 20 实测命中、站内正确率、当前连中连错，输出各玩法的最优方案 + 共识
 *   - 处理上游延迟：站点下期期号与本地「已开奖最新期 + 1」不一致时逐玩法明确标注
 */
const fs = require('fs');
const path = require('path');
const dabai = require('./dabai');
const store = require('./store');
const ledger = require('./predictionLog');
const alerts = require('./alerts');
const builtin = require('./builtinSchemes');
const projection = require('./projection');
const dirEdge = require('./dirEdge');
const upstreamRhythm = require('./upstreamRhythm');
const rhythmLog = require('./rhythmLog');
const schemeLog = require('./schemeLog');
const shadowLab = require('./shadowLab');
const fusionLab = require('./fusionLab');
const algoLab = require('./algoLab');
const simBet = require('./simBet');
const settings = require('./settings');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'formulas.json');
const MAX_PREDS = 600;          // 每个算法保留的预测节点上限
const BG_REFRESH_MS = 210 * 1000;
const CACHE_MS = 15000;

const MARKETS = [
  // 单双算法个体优势很小（逐期实测多在 49%–53%），评分前十的筛选反而放大噪声；
  // 114 期 walk-forward 显示宽池（全部已发布算法）比 Top10 高约 4–5pp，故单双走宽池。
  // 大小同理：Top10 评分筛选实测 46%–50%，宽池等权约 50%，改为宽池等权，仅作方向倾向展示。
  { key: 'oe', label: '单双', listType: 3, picks: ['单', '双'], widePool: true },
  { key: 'bs', label: '大小', listType: 2, picks: ['大', '小'], widePool: true },
];
// 组合算法（type=1）：每个算法同时给出「大小 + 单双」两维预测，用于生成双组推荐
const COMBO = { key: 'combo', label: '组合', listType: 1 };
// 杀组算法（type=4）：每期投「杀一个四象」，用于双组推荐前的保守否决（见 dirEdge.killAt）
const KILL = { key: 'kill', label: '杀组', listType: 4 };
const ALL_MARKETS = MARKETS.concat([COMBO, KILL]);
const MARKET_BY_KEY = {};
ALL_MARKETS.forEach((m) => { MARKET_BY_KEY[m.key] = m; });

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];

function emptyMarket() {
  return { listAt: 0, elapsed: null, siteNextIssue: null, formulas: {} };
}

function freshData() {
  const markets = {};
  ALL_MARKETS.forEach((m) => { markets[m.key] = emptyMarket(); });
  return { version: 2, updated: 0, markets };
}

/* ---------------- 算法开关（后台管控） ---------------- */
// algo_disabled 为 JSON：{ oe:[id], bs:[id], combo:[id], kill:[id] }，列入即停用。
// 停用只影响共识 / 双组 / 规律分析 / 推演与前台展示，历史抓取仍保留，便于随时恢复。
let disabledCache = { raw: null, map: null };

function disabledAlgos() {
  const raw = String(settings.get('algo_disabled') || '');
  if (disabledCache.map && disabledCache.raw === raw) return disabledCache.map;
  const map = { oe: new Set(), bs: new Set(), combo: new Set(), kill: new Set() };
  if (raw) {
    try {
      const j = JSON.parse(raw);
      for (const k of Object.keys(map)) {
        if (Array.isArray(j[k])) j[k].forEach((id) => map[k].add(String(id)));
      }
    } catch (e) { /* 配置损坏时按全部启用处理 */ }
  }
  disabledCache = { raw, map };
  return map;
}

function activeMarketState(key) {
  const st = data.markets[key] || emptyMarket();
  const off = disabledAlgos()[key];
  if (!off || !off.size) return st;
  const formulas = {};
  for (const id of Object.keys(st.formulas)) {
    if (!off.has(String(id))) formulas[id] = st.formulas[id];
  }
  return Object.assign({}, st, { formulas });
}

function activeMarkets() {
  const out = {};
  for (const m of ALL_MARKETS) out[m.key] = activeMarketState(m.key);
  return out;
}

function algosSignature() {
  const off = disabledAlgos();
  return ALL_MARKETS.map((m) => m.key + ':' + Array.from(off[m.key] || []).sort().join(',')).join('|');
}

/** 后台算法开关面板：列出当前已知算法及停用状态 */
function algoCatalog() {
  const off = disabledAlgos();
  const out = {};
  for (const m of ALL_MARKETS) {
    const st = data.markets[m.key] || emptyMarket();
    const items = Object.keys(st.formulas).map((id) => ({
      id,
      name: (st.formulas[id] && st.formulas[id].name) || ('#' + id),
      preds: Object.keys((st.formulas[id] && st.formulas[id].preds) || {}).length,
      disabled: !!(off[m.key] && off[m.key].has(String(id))),
    }));
    items.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    out[m.key] = { label: m.label, items };
  }
  return out;
}

let data = freshData();
let lastFetchAt = 0;
let lastLatestIssue = null;
let refreshing = null;
let lastError = null;
let cache = { key: '', at: 0, payload: null };
let rhythmCache = { key: '', at: 0, payload: null };

// walk-forward 回测在后台分片算完：清掉节奏缓存，下一次轮询立即带上回测行
upstreamRhythm.setBacktestReadyHook(() => { rhythmCache = { key: '', at: 0, payload: null }; });

/* ---------------- 持久化 ---------------- */
function load() {
  ledger.load();
  try { simBet.load(); } catch (e) { console.error('[sim] ' + e.message); }
  try { builtin.load(); } catch (e) { console.error('[builtin] ' + e.message); }
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const j = JSON.parse(raw);
    if (j && j.markets) {
      data = freshData();
      data.updated = Number(j.updated) || 0;
      ALL_MARKETS.forEach((m) => {
        const src = j.markets[m.key];
        if (!src) return;
        data.markets[m.key] = {
          listAt: Number(src.listAt) || 0,
          elapsed: src.elapsed || null,
          siteNextIssue: src.siteNextIssue || null,
          formulas: src.formulas || {},
        };
      });
    } else if (j && j.formulas) {
      // v1（仅单双）迁移到 v2
      data = freshData();
      data.updated = Number(j.updated) || 0;
      data.markets.oe = {
        listAt: Number(j.listAt) || 0,
        elapsed: j.elapsed || null,
        siteNextIssue: j.siteNextIssue || null,
        formulas: j.formulas || {},
      };
    }
    lastFetchAt = data.updated || 0;
  } catch (e) { /* 首次运行无文件 */ }
}

function save() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error('[formulas] 保存失败：' + e.message);
  }
}

/* ---------------- 抓取合并 ---------------- */
function prunePreds(preds) {
  const keys = Object.keys(preds);
  if (keys.length <= MAX_PREDS) return preds;
  keys.sort((a, b) => Number(a) - Number(b));
  const drop = keys.length - MAX_PREDS;
  for (let i = 0; i < drop; i++) delete preds[keys[i]];
  return preds;
}

function mergeSet(marketKey, set) {
  const mk = data.markets[marketKey];
  if (!mk) return;
  const now = Date.now();
  let siteNext = null;
  for (const item of set.list) {
    const d = set.details.get(item.id);
    let rec = mk.formulas[item.id];
    if (!rec) rec = mk.formulas[item.id] = { id: item.id, preds: {} };
    rec.name = item.name || (d && d.name) || rec.name || ('#' + item.id);
    rec.typeText = item.typeText || rec.typeText || MARKET_BY_KEY[marketKey].label;
    rec.acc = d && d.acc != null ? d.acc : item.acc;
    rec.bestHit = d && d.bestHit != null ? d.bestHit : item.bestHit;
    rec.bestMiss = d && d.bestMiss != null ? d.bestMiss : item.bestMiss;
    rec.cur = { dir: item.curDir || null, len: item.curLen || 0 };
    rec.listAt = set.fetchedAt;

    if (d && !d.error) {
      for (const node of d.nodes) {
        if (!/^\d{5,}$/.test(node.issue)) continue;
        const p = rec.preds[node.issue] || { at: now };
        if (!p.p) p.p = node.pred;                 // 首次记录的预测值不再改写
        if (node.sum != null) p.sum = node.sum;    // 站点开奖和值（缺失时可作为回退）
        if (node.verdict) p.sv = node.verdict;     // 站内对错，仅用于 QC
        rec.preds[node.issue] = p;
        const num = Number(node.issue);
        if (!siteNext || num > Number(siteNext)) siteNext = node.issue;
      }
      prunePreds(rec.preds);
    }
  }
  mk.listAt = set.fetchedAt;
  mk.elapsed = set.elapsed;
  // 站点「下期」= 该玩法各详情页中最大的待开奖期号
  if (siteNext) mk.siteNextIssue = siteNext;
}

function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const parts = await Promise.all(ALL_MARKETS.map(async (m) => {
      try {
        return { key: m.key, set: await dabai.fetchFormulaSet(m.listType) };
      } catch (e) {
        return { key: m.key, error: e.message };
      }
    }));

    const errs = [];
    let ok = 0;
    for (const p of parts) {
      if (p.error) {
        errs.push(MARKET_BY_KEY[p.key].label + '：' + p.error);
        continue;
      }
      mergeSet(p.key, p.set);
      ok++;
    }
    if (!ok) {
      lastError = { msg: errs.join('；'), at: Date.now() };
      throw new Error(lastError.msg);
    }

    data.updated = Date.now();
    data.elapsed = ALL_MARKETS.reduce((mx, m) => {
      const v = Number(data.markets[m.key] && data.markets[m.key].elapsed) || 0;
      return Math.max(mx, v);
    }, 0).toFixed(1);
    save();
    lastFetchAt = data.updated;
    const latest = store.sortedDraws()[0];
    lastLatestIssue = latest ? latest.issue : null;
    lastError = errs.length ? { msg: errs.join('；'), at: Date.now() } : null;
    cache = { key: '', at: 0, payload: null };
    rhythmCache = { key: '', at: 0, payload: null };
    // 上游发布新一期预测后立即生成并留存一条未来推演（无人访问也会写入）
    try { projectionPayload(); } catch (e) { /* 推演失败不影响抓取主流程 */ }
    // 节奏独立账本：抓取完成后顺手入账本期节奏推荐，保证每期都有记录
    try { rhythmPayload(); } catch (e) { /* 节奏入账失败不影响抓取主流程 */ }
    return payload();
  })().finally(() => { refreshing = null; });
  return refreshing;
}

/** 后台节流刷新：启动补抓 / 开奖后追更 / 兜底周期 */
function maybeRefresh(latestIssue) {
  if (refreshing) return;
  const now = Date.now();
  const since = now - lastFetchAt;
  const run = () => refresh().catch((e) => console.error('[formulas] ' + e.message));
  if (!hasData()) {
    if (since > 30000) run();
    return;
  }
  if (latestIssue && latestIssue !== lastLatestIssue && since > 45000) {
    run();
    return;
  }
  // 任一玩法上游尚未发布新一期预测：缩短重试间隔，开奖后尽快追平
  const siteBehind = latestIssue && ALL_MARKETS.some((m) => {
    const s = data.markets[m.key] && data.markets[m.key].siteNextIssue;
    return s && Number(s) <= Number(latestIssue);
  });
  if (siteBehind && since > 30000) {
    run();
    return;
  }
  if (since > BG_REFRESH_MS) run();
}

/* ---------------- 评估与排序 ---------------- */
function issueNum(x) { return Number(x) || 0; }

/** 方案卡字段（共识卡与融合卡共用，含稳定性与置信区间） */
function schemeOf(r) {
  return {
    id: r.id, name: r.name, pred: r.pred, score: r.score,
    hit10: r.hit10, hit20: r.hit20, hitN20: Math.min(20, r.n) || 0,
    rate10: r.rate10, rate20: r.rate20, streak: r.streak, acc: r.acc, n: r.n,
    bestHit: r.bestHit, bestMiss: r.bestMiss, recent: r.recent,
    longRate: r.longRate, stab: r.stab, dev: r.dev,
    ciLo: r.ciLo, ciHi: r.ciHi, disp: r.disp, burst: r.burst,
    link: r.id ? dabai.BASE.replace(/\/+$/, '') + '/index.php?s=yuce&id=' + encodeURIComponent(r.id) : null,
  };
}

function computeMarket(mk, drawMap, latestIssue, targetIssue) {
  const state = activeMarketState(mk.key);
  const [A, B] = mk.picks;
  const rows = [];
  let qcChecked = 0, qcMismatch = 0, qcUnknown = 0, totalNodes = 0;

  for (const id of Object.keys(state.formulas)) {
    const f = state.formulas[id];
    const preds = f.preds || {};
    const evals = [];
    for (const issue of Object.keys(preds)) {
      const p = preds[issue];
      if (!p || !p.p) continue;
      totalNodes++;
      const draw = drawMap.get(issue);
      const sum = draw ? draw.sum : (p.sum != null ? p.sum : null);
      const hit = dabai.judge(p.p, sum);
      if (p.sv) {
        if (hit == null) { qcUnknown++; continue; }
        qcChecked++;
        if ((p.sv === 'hit') !== hit) qcMismatch++;
      }
      if (hit == null) { qcUnknown++; continue; }
      evals.push({ issue, pred: p.p, hit, sum, time: draw ? draw.time : null });
    }
    evals.sort((a, b) => issueNum(b.issue) - issueNum(a.issue)); // 新 → 旧

    const n = evals.length;
    const recent = evals.slice(0, 12).reverse(); // 旧 → 新，供前端色块
    const hit10 = evals.slice(0, 10).filter((e) => e.hit).length;
    const hit20 = evals.slice(0, 20).filter((e) => e.hit).length;
    const hitN20 = Math.min(20, n) || 1;

    let streak = { dir: null, len: 0 };
    if (n) {
      const first = evals[0].hit;
      let len = 0;
      for (const e of evals) { if (e.hit === first) len++; else break; }
      streak = { dir: first ? 'hit' : 'miss', len };
    }

    const acc = Number(f.acc) || 0;

    // —— 错期稳定性：最近 30 个节点按 5 期块看错数离散度，再看连错≥3 的成串率 ——
    // 离散度≈1 为随机；>1.5 说明错误扎堆。评分不再给连中加分：本地 5944 期复核显示
    // 连中 1~6 期后下期命中率 49~55%，连错后同样在 49~53%，连势不提供预测增量，
    // 只把「近期命中率」当证据会把分数集中在即将回落的算法上。
    const blocks = [];
    for (let k = 0; k < 30 && k < n; k += 5) blocks.push(evals.slice(k, k + 5).filter((e) => !e.hit).length);
    const bMean = blocks.length ? blocks.reduce((a, b) => a + b, 0) / blocks.length : 1;
    const disp = blocks.length > 1
      ? Math.sqrt(blocks.reduce((a, b) => a + (b - bMean) * (b - bMean), 0) / blocks.length)
      : 1;
    let longRuns = 0, runCount = 0, runLen = 0;
    const runScan = evals.slice(0, Math.min(n, 400));
    for (const e of runScan) {
      if (!e.hit) runLen++;
      else { if (runLen) { runCount++; if (runLen >= 3) longRuns++; } runLen = 0; }
    }
    if (runLen) { runCount++; if (runLen >= 3) longRuns++; }
    const burst = runCount ? Math.round((longRuns / runCount) * 1000) / 1000 : 0;
    const longRate = n ? Math.round((evals.slice(0, 400).filter((e) => e.hit).length / Math.min(n, 400)) * 1000) / 1000 : 0;
    const stab = disp >= 1.5 || burst >= 0.4 ? '成串' : (disp >= 1.05 || burst >= 0.25) ? '起伏' : '稳';
    const stability = Math.max(0, Math.min(1, 1 - disp / 1.8)) * (1 - Math.min(0.5, burst / 2));
    const wilson = (h, tot) => {
      if (!tot) return [null, null];
      const z = 1.96, p = h / tot, d = 1 + z * z / tot;
      const c = p + z * z / (2 * tot);
      const r = z * Math.sqrt(p * (1 - p) / tot + z * z / (4 * tot * tot));
      return [Math.max(0, (c - r) / d), Math.min(1, (c + r) / d)];
    };
    const ci = wilson(hit20, hitN20);
    const ciLo = ci[0] == null ? null : Math.round(ci[0] * 100);
    const ciHi = ci[1] == null ? null : Math.round(ci[1] * 100);
    const dev = n ? Math.round((hit20 / hitN20 - longRate) * 100) : 0;
    let score = 0.42 * (hit10 / 10) + 0.28 * (hit20 / hitN20) + 0.15 * longRate + 0.15 * stability;
    if (n < 10) score *= 0.9;
    score = Math.max(0, Math.min(1, score));

    const pred = targetIssue && preds[targetIssue] && preds[targetIssue].p ? preds[targetIssue].p : null;
    rows.push({
      id,
      name: f.name || id,
      acc,
      siteCur: f.cur || { dir: null, len: 0 },
      bestHit: f.bestHit || 0,
      bestMiss: f.bestMiss || 0,
      pred,
      status: pred ? 'ready' : 'wait',
      score: Math.round(score * 1000) / 10,
      n,
      hit10, hit20,
      rate10: n ? Math.round((hit10 / Math.min(10, n)) * 100) : 0,
      rate20: n ? Math.round((hit20 / hitN20) * 100) : 0,
      longRate, dev, disp: Math.round(disp * 100) / 100, burst, stab, ciLo, ciHi,
      streak,
      recent,
    });
  }

  rows.sort((a, b) => (b.status === 'ready') - (a.status === 'ready') || b.score - a.score);

  // —— 共识：样本 ≥10 的已发布算法等权投票（不再按评分加权）——
  // 评分权重会把票型集中到少数高分算法上，逐期实测反而更差；等权宽池的噪声最低。
  const ready = rows.filter((r) => r.status === 'ready');
  const eligible = ready.filter((r) => r.n >= 10);
  const pool = eligible;
  const weights = [0, 0], counts = [0, 0];
  for (const r of pool) {
    const idx = r.pred === A ? 0 : r.pred === B ? 1 : -1;
    if (idx < 0) continue;
    weights[idx] += 1;
    counts[idx]++;
  }
  const totalW = weights[0] + weights[1];
  const pickIdx = totalW ? (weights[1] > weights[0] ? 1 : 0) : -1;
  const pick = pickIdx >= 0 ? mk.picks[pickIdx] : null;
  const pct = totalW ? Math.round((Math.max(weights[0], weights[1]) / totalW) * 1000) / 10 : 0;
  // 宽池票数多、比例天然更平滑，阈值随之下调；Top10 仍沿用 62 / 55
  const highAt = mk.widePool ? 58 : 62;
  const midAt = mk.widePool ? 54 : 55;
  const level = pool.length >= 5 ? (pct >= highAt ? 'high' : pct >= midAt ? 'mid' : 'low') : 'low';

  const allCounts = [0, 0];
  for (const r of ready) {
    const idx = r.pred === A ? 0 : r.pred === B ? 1 : -1;
    if (idx >= 0) allCounts[idx]++;
  }

  // 默认按评分取前三保留各自方向；attachFusion 拿到融合结论后会重排为「池内同向优先 + 反向对照」
  const withData = rows.filter((r) => r.n > 0);
  const top = (ready.length ? ready : withData).slice(0, 3);
  const top5 = ready.slice(0, 5);
  const top5Hit10 = top5.length ? top5.reduce((s, r) => s + r.hit10, 0) / (top5.length * 10) : 0;

  // —— 上游状态（逐玩法）——
  let siteLatest = null;
  for (const id of Object.keys(state.formulas)) {
    const preds = state.formulas[id].preds || {};
    for (const iss of Object.keys(preds)) {
      if (preds[iss].sum != null && (!siteLatest || issueNum(iss) > issueNum(siteLatest))) siteLatest = iss;
    }
  }
  const siteNext = state.siteNextIssue;
  let status = { code: 'unknown', text: '等待首次抓取', lag: 0 };
  if (latestIssue && siteNext) {
    const d = issueNum(siteNext) - issueNum(targetIssue);
    if (d === 0) status = { code: 'aligned', text: '已对齐 · 站点已发布 ' + siteNext + ' 期预测', lag: 0 };
    else if (d < 0) status = { code: 'lag', text: '上游滞后 ' + (-d) + ' 期 · 站点仅到 ' + siteNext + ' 期（本地下期 ' + targetIssue + '）', lag: -d };
    else status = { code: 'ahead', text: '本地开奖数据待补全 · 站点已到 ' + siteNext + ' 期', lag: d };
  }

  const reasons = [];
  if (pick) {
    const poolTxt = mk.widePool ? '全部 ' + pool.length + ' 个算法' : 'Top ' + pool.length + ' 个算法';
    reasons.push(poolTxt + '中 ' + Math.max(counts[0], counts[1]) + ' 个下期看「' + pick + '」');
    reasons.push('全部 ' + ready.length + ' 个已发布预测：' + A + ' ' + allCounts[0] + ' · ' + B + ' ' + allCounts[1]);
    if (mk.widePool) reasons.push('单双个体优势很薄，宽池投票比只看 Top10 更稳（评分仅作轻权重）');
  }
  if (ready[0] && pick && ready[0].pred && ready[0].pred !== pick) {
    reasons.push('评分第一的「' + ready[0].name + '」看「' + ready[0].pred + '」，与共识相反');
  }
  if (top5.length) reasons.push('Top5 实测近 10 命中率 ' + Math.round(top5Hit10 * 100) + '%');
  if (status.code === 'lag') reasons.push(status.text);
  if (status.code === 'ahead') reasons.push(status.text);
  if (qcMismatch === 0 && qcChecked > 0) reasons.push('站点对错与本地复算一致（' + qcChecked + ' 个节点）');

  return {
    key: mk.key,
    label: mk.label,
    picks: mk.picks,
    targetIssue,
    latestIssue,
    siteNextIssue: siteNext,
    siteLatestIssue: siteLatest,
    status,
    coverage: {
      formulas: rows.length,
      ready: ready.length,
      totalNodes,
      verified: qcChecked,
      mismatch: qcMismatch,
      unknown: qcUnknown,
    },
    consensus: {
      pick, pct, level,
      scope: mk.widePool ? 'all' : 'top10',
      labels: mk.picks,
      weights: [Math.round(weights[0] * 100) / 100, Math.round(weights[1] * 100) / 100],
      counts,
      pool: pool.length,
      ready: ready.length,
      allCounts,
    },
    schemes: top.map(schemeOf),
    reasons,
    formulas: rows,
  };
}

/* ---------------- 组合算法 → 双组推荐 ---------------- */
function evalComboFormula(f, drawMap) {
  const preds = f.preds || {};
  const evals = [];
  for (const issue of Object.keys(preds)) {
    const p = preds[issue];
    if (!p || !p.p) continue;
    const cp = dabai.parseCombo(p.p);
    if (!cp) continue; // 只统计四象预测
    const draw = drawMap.get(issue);
    const sum = draw ? draw.sum : (p.sum != null ? p.sum : null);
    const hit = dabai.judge(cp.combo, sum);
    if (hit == null) continue;
    evals.push({ issue, pred: cp.combo, bs: cp.bs, oe: cp.oe, hit, sum, time: draw ? draw.time : null });
  }
  evals.sort((a, b) => issueNum(b.issue) - issueNum(a.issue));
  const n = evals.length;
  const recent = evals.slice(0, 12).reverse();
  const hit10 = evals.slice(0, 10).filter((e) => e.hit).length;
  const hit20 = evals.slice(0, 20).filter((e) => e.hit).length;
  const hitN20 = Math.min(20, n) || 1;
  let streak = { dir: null, len: 0 };
  if (n) {
    const first = evals[0].hit;
    let len = 0;
    for (const e of evals) { if (e.hit === first) len++; else break; }
    streak = { dir: first ? 'hit' : 'miss', len };
  }
  const acc = Number(f.acc) || 0;
  let score = 0.5 * (hit10 / 10) + 0.3 * (hit20 / hitN20) + 0.2 * (acc / 100);
  if (streak.dir === 'hit' && streak.len >= 2) score += Math.min(0.06, 0.02 * streak.len);
  if (streak.dir === 'miss' && streak.len >= 2) score -= Math.min(0.10, 0.03 * streak.len);
  if (n < 10) score *= 0.9;
  score = Math.max(0, Math.min(1, score));
  return { n, recent, hit10, hit20, hitN20, streak, acc, score: Math.round(score * 1000) / 10 };
}

/**
 * 双组推荐：用站点 type=1 组合算法下期的「大小 + 单双」两维预测做加权，
 * 计算四象支持度，再穷举 6 种两组覆盖方案，取支持度最高的一组（不是准确率）。
 */
function computeDual(drawMap, latestIssue, targetIssue) {
  const state = activeMarketState('combo');
  const rows = [];
  for (const id of Object.keys(state.formulas)) {
    const f = state.formulas[id];
    const stats = evalComboFormula(f, drawMap);
    const tp = targetIssue && f.preds && f.preds[targetIssue] ? f.preds[targetIssue].p : null;
    const next = dabai.parseCombo(tp);
    rows.push({
      id,
      name: f.name || id,
      acc: stats.acc,
      score: stats.score,
      n: stats.n,
      hit10: stats.hit10,
      hit20: stats.hit20,
      streak: stats.streak,
      recent: stats.recent,
      pred: next ? next.combo : null,
      bs: next ? next.bs : null,
      oe: next ? next.oe : null,
      status: next ? 'ready' : 'wait',
    });
  }
  rows.sort((a, b) => (b.status === 'ready') - (a.status === 'ready') || b.score - a.score);

  const ready = rows.filter((r) => r.status === 'ready');
  const exact = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  const allBs = { 大: 0, 小: 0 };
  const allOe = { 单: 0, 双: 0 };
  ready.forEach((r) => {
    exact[r.pred]++;
    allBs[r.bs]++;
    allOe[r.oe]++;
  });

  // —— 方向边：单双 / 大小 各自市场按「近 60 期表现」实时选前 50% 算法，再混入组合算法 30% 边际票 ——
  // 旧口径用组合算法穷举覆盖 + 0.25 次幂微调，结果恒为结构对角；
  // 新口径先独立估方向，只有「强共识 + 共识未转冷」时才允许双组离开结构底。
  // 池子不再固定：每期用截至上期的滚动 60 期命中排序，前一半算法等权投票（含 Laplace +1、
  // 不足 5 个时保底），避免长期被少数已失效算法拖住；102 帧 walk-forward 55.9% vs 全池 52.9%。
  const T = issueNum(latestIssue);
  let a = null;
  try {
    if (T) {
      const act = activeMarkets();
      const ctx = dirEdge.prepare({
        oe: act.oe, bs: act.bs, combo: act.combo, kill: act.kill,
      }, drawMap);
      a = dirEdge.analyze(ctx, T);
    }
  } catch (e) { console.error('[dual] 方向边：' + e.message); }

  const model = a
    ? a.model
    : dirEdge.comboModel({ oe: '单', bs: '大', effOe: 0.5, effBs: 0.5 }, null);
  const best = model.best;
  const pOe = a ? a.pOe : 0.5;
  const pBs = a ? a.pBs : 0.5;
  const pctOe = Math.round(pOe * 1000) / 10;
  const pctBs = Math.round(pBs * 1000) / 10;
  const oePick = a ? a.oePick : (allOe.单 >= allOe.双 ? '单' : '双');
  const bsPick = a ? a.bsPick : (allBs.大 >= allBs.小 ? '大' : '小');
  const confidence = model.coverage;
  const structural = model.structural;
  const level = confidence >= 55.2 ? 'high' : confidence >= 53.2 ? 'mid' : 'low';
  const pct100 = (v) => (v == null ? null : Math.round(v * 1000) / 10);

  // 代表方案：优先选与推荐组合一致的组合算法，其余按评分补位展示
  const top = ready.find((r) => best && best.cells.includes(r.pred)) || ready[0] || rows[0] || null;
  const order = top ? [top].concat(rows.filter((r) => r !== top)) : rows;
  const schemes = order.slice(0, 3).map((r) => ({
    id: r.id,
    name: r.name,
    pred: r.pred,
    score: r.score,
    hit10: r.hit10,
    streak: r.streak,
    acc: r.acc,
    n: r.n,
    recent: r.recent,
  }));

  const siteNext = state.siteNextIssue;
  let status = { code: 'unknown', text: '等待组合算法抓取', lag: 0 };
  if (latestIssue && siteNext) {
    const d = issueNum(siteNext) - issueNum(targetIssue);
    if (d === 0) status = { code: 'aligned', text: '已对齐 · 组合算法已发布 ' + siteNext + ' 期', lag: 0 };
    else if (d < 0) status = { code: 'lag', text: '上游滞后 ' + (-d) + ' 期 · 组合算法仅到 ' + siteNext + ' 期', lag: -d };
    else status = { code: 'ahead', text: '本地开奖待补 · 组合算法已到 ' + siteNext + ' 期', lag: d };
  }

  const reasons = [];
  reasons.push('结构底：大双 / 小单各 26.9%、大单 / 小双各 23.1% →「大双+小单」理论覆盖 53.8%');
  if (a) {
    reasons.push('实时选优（每期按近 ' + dirEdge.PERF_WIN + ' 期命中取前 50%）· 单双池 ' + a.pools.oe +
      ' / 大小池 ' + a.pools.bs + ' / 组合边际 ' + a.pools.combo + '：' +
      '单 ' + pctOe + '% · 双 ' + pct100(1 - pOe) + '%；' +
      '大 ' + pctBs + '% · 小 ' + pct100(1 - pBs) + '%');
    if (a.topAcc) {
      reasons.push('入选算法近 ' + dirEdge.PERF_WIN + ' 期最佳：单双 ' + (a.topAcc.oe ? pct100(a.topAcc.oe) + '%' : '样本不足') +
        ' · 大小 ' + (a.topAcc.bs ? pct100(a.topAcc.bs) + '%' : '样本不足'));
    }
    reasons.push('近 ' + a.trail.n + ' 期方向共识命中：单双 ' + (a.trail.oe == null ? '样本不足' : pct100(a.trail.oe) + '%') +
      ' · 大小 ' + (a.trail.bs == null ? '样本不足' : pct100(a.trail.bs) + '%'));
    if (a.gate.oe) {
      reasons.push('单双方向边成立（共识 ' + pctOe + '%、滚动 ' +
        (a.trail.oe == null ? '样本不足' : pct100(a.trail.oe) + '%') + '）→ 双组切为' +
        model.best.cover + '，预估覆盖 ' + confidence + '%');
    } else if (Math.abs(pOe - 0.5) >= dirEdge.OE_MARGIN) {
      reasons.push('单双共识 ' + pctOe + '% 已达幅度，但近 ' + a.trail.n + ' 期共识仅 ' +
        (a.trail.oe == null ? '—' : pct100(a.trail.oe) + '%') + '（偏冷）→ 单双维持不倾斜');
    } else {
      reasons.push('单双共识 ' + pctOe + '% 未达 ' + Math.round(dirEdge.OE_MARGIN * 100) +
        'pp 翻组幅度 → 单双不倾斜');
    }
    if (a.gate.bs) {
      reasons.push('大小强共识 ' + pctBs + '%（滚动 ' +
        (a.trail.bs == null ? '样本不足' : pct100(a.trail.bs) + '%') +
        '）按回摆反向覆盖「' + a.bsPick + '」，置信度 ' + pct100(dirEdge.BS_REV_EFF) + '%');
    } else if (Math.abs(pBs - 0.5) >= dirEdge.BS_REV_MARGIN) {
      reasons.push('大小共识 ' + pctBs + '% 已达幅度，但滚动仅 ' +
        (a.trail.bs == null ? '—' : pct100(a.trail.bs) + '%') + '（偏冷）→ 大小维持结构底');
    }
    if (a.kill) {
      reasons.push('杀组：' + a.kill.pool + ' 个算法投杀（近 ' + dirEdge.KILL_WIN + ' 期杀组命中 ' +
        a.kill.acc + '%）· 最高「' + a.kill.cell + '」占 ' + a.kill.share + '%' +
        (a.kill.applied
          ? ' ≥ ' + Math.round(dirEdge.KILL_GATE * 100) + '% → 下调该格后验（仅影响覆盖估值，不改变方向边）'
          : ' → 未达 ' + Math.round(dirEdge.KILL_GATE * 100) + '% 闸门，不干预'));
    } else {
      reasons.push('杀组：暂无已结算的上游杀组投票，本期不介入');
    }
    if (a.dyn && a.dyn.side) {
      reasons.push('动态双组：单双共识幅度 ' + a.dyn.mOe + 'pp / 大小 ' + a.dyn.mBs +
        'pp → 跟随更集中的' + (a.dyn.side === 'oe' ? '单双' : '大小') + '「' + a.dyn.pick + '」，覆盖 ' +
        a.dyn.cells.join(' + '));
    } else {
      reasons.push('动态双组：单双 ' + a.dyn.mOe + 'pp / 大小 ' + a.dyn.mBs + 'pp 幅度接近，保持四象最优');
    }
  } else {
    reasons.push('本地尚无开奖或上游未发布预测，直接按结构底推荐');
  }
  reasons.push('推荐 ' + best.pick + '：' + best.cover + '，预估覆盖 ' + confidence +
    '%（两组理论基准 ' + structural + '%' +
    (a && a.dyn && a.dyn.side === 'oe' ? ' · 跟随单双方向' : a && a.dyn && a.dyn.side === 'bs' ? ' · 跟随大小方向' : ' · 结构对角') + '）');
  if (ready.length) {
    reasons.push('全部 ' + ready.length + ' 个已发布组合：大单 ' + exact.大单 + ' · 大双 ' + exact.大双 +
      ' · 小单 ' + exact.小单 + ' · 小双 ' + exact.小双);
  }
  if (status.code === 'lag' || status.code === 'ahead') reasons.push(status.text);

  return {
    key: 'dg',
    label: '双组',
    picks: COMBO_KEYS,
    targetIssue,
    latestIssue,
    siteNextIssue: siteNext,
    status,
    coverage: { formulas: rows.length, ready: ready.length },
    votes: {
      bs: {
        keys: ['大', '小'],
        weights: a ? [a.votes.bs.大, a.votes.bs.小] : [allBs.大, allBs.小],
        counts: [allBs.大, allBs.小],
        pct: [pctBs, pct100(1 - pBs)],
      },
      oe: {
        keys: ['单', '双'],
        weights: a ? [a.votes.oe.单, a.votes.oe.双] : [allOe.单, allOe.双],
        counts: [allOe.单, allOe.双],
        pct: [pctOe, pct100(1 - pOe)],
      },
    },
    combos: model.combos.map((c) => ({
      key: c.key,
      bs: c.bs,
      oe: c.oe,
      pct: c.pct,
      count: exact[c.key] || 0,
      selected: !!(best && best.cells.includes(c.key)),
    })),
    pairs: model.pairs.map((p) => ({ ...p, selected: !!(best && p.pick === best.pick) })),
    consensus: {
      pick: best.pick,
      pct: confidence,
      level,
      structural,
      mode: ready.length ? (model.mode === 'diag' ? 'diag' : 'edge') : 'base',
      model: model.mode,
      dyn: a ? a.dyn : null,
      labels: COMBO_KEYS,
      counts: [exact.大单, exact.大双, exact.小单, exact.小双],
      pool: a ? a.pools.oe + a.pools.bs + a.pools.combo : 0,
      ready: ready.length,
      allCounts: [exact.大单, exact.大双, exact.小单, exact.小双],
      kill: a ? a.kill : null,
      edge: a ? {
        dir: { oe: pctOe, bs: pctBs, oePick, bsPick, bsRawPick: a.bsRawPick },
        trail: { n: a.trail.n, oe: pct100(a.trail.oe), bs: pct100(a.trail.bs) },
        gate: a.gate,
        eff: { oe: pct100(a.eff.oe), bs: pct100(a.eff.bs) },
        mode: model.mode,
        select: {
          win: dirEdge.PERF_WIN,
          frac: 50,
          pools: a.pools,
          top: {
            oe: a.topAcc && a.topAcc.oe ? pct100(a.topAcc.oe) : null,
            bs: a.topAcc && a.topAcc.bs ? pct100(a.topAcc.bs) : null,
          },
        },
      } : null,
    },
    schemes,
    top: top ? { id: top.id, name: top.name, pred: top.pred, score: top.score } : null,
    reasons,
    formulas: rows,
  };
}

/**
 * 第一层：面板主推荐改用规律分析的「组合拆分融合」结论。
 * 组合算法四格拆单双/大小 → 全池形态簇一票制（不按个体命中率/连错增删算法）→ 原生单双平票改判，
 * 本地 727 帧单双约 56.5%、大小约 51.7%（直接多数票仅 53% 上下），差异与旧率排序口径在抽样区间内。
 * 原生宽池与内置四路仅作同向/分歧旁证，不参与否决（第三层）。
 * 回测只在规律分析跑过、btCache 命中时附带，不阻塞面板。
 */
const FUSE_MODE_TEXT = {
  cluster: '形态簇一票制',
  fuse: '原生单双多数改判',
  top3: '前三多数票',
  wide: '宽池多数票',
};

function attachFusion(markets, fusion, bi) {
  for (const key of ['oe', 'bs']) {
    const mk = markets[key];
    const rec = fusion && fusion.recommend && fusion.recommend[key];
    if (!mk || !rec) continue;
    const pick = rec.pred || null;
    const nativePick = mk.consensus ? mk.consensus.pick : null;
    const builtinPick = bi && bi.consensus && bi.consensus[key] ? bi.consensus[key].pick : null;
    const support = [];
    if (nativePick) {
      support.push({
        key: 'native',
        name: '原生宽池',
        pick: nativePick,
        pct: mk.consensus ? mk.consensus.pct : null,
        agree: nativePick === pick,
      });
    }
    if (builtinPick) {
      support.push({ key: 'builtin', name: '内置四路', pick: builtinPick, agree: builtinPick === pick });
    }
    const agree = support.filter((s) => s.agree).length;
    mk.fusion = {
      pick,
      mode: rec.mode || null,
      modeText: FUSE_MODE_TEXT[rec.mode] || '组合拆分',
      counts: rec.counts || null,
      rawCounts: rec.rawCounts || null,
      baseCounts: rec.baseCounts || null,
      pool: rec.pool || 0,
      gate: rec.gate || null,
      cluster: rec.cluster || null,
      fuse: rec.fuse || null,
      watch: rec.watch || null,
      backtest: rec.backtest || null,
      support,
      agree,
      level: pick ? (rec.watch ? 'watch' : agree >= 2 ? 'high' : agree === 1 ? 'mid' : 'low') : 'wait',
    };

    // 方案卡：同向（最可能方向）优先 + 一张反向对照；显示池内同向占比
    if (pick && Array.isArray(mk.formulas) && mk.formulas.length) {
      const readyRows = mk.formulas.filter((r) => r.status === 'ready' && r.pred);
      if (readyRows.length) {
        const raw = rec.rawCounts || {};
        let rawTotal = 0;
        for (const k of Object.keys(raw)) rawTotal += raw[k] || 0;
        const cardOf = (r) => Object.assign(schemeOf(r), {
          support: rawTotal && raw[r.pred] != null ? Math.round((raw[r.pred] / rawTotal) * 1000) / 10 : null,
        });
        const byScore = (a, b) => b.score - a.score;
        const agreeRows = readyRows.filter((r) => r.pred === pick).sort(byScore);
        const dissentRows = readyRows.filter((r) => r.pred !== pick).sort(byScore);
        const cards = agreeRows.slice(0, 2);
        if (cards.length < 3) cards.push(...dissentRows.slice(0, 3 - cards.length));
        if (cards.length) mk.schemes = cards.map(cardOf);
      }
    }

    // 推荐理由：融合结论 + 池口径/簇/改判 + 三轨一致性 + walk-forward 复核
    const rs = [];
    const watch = rec.watch || null;
    if (watch) {
      const wbt = rec.backtest;
      rs.push('本期参考方向「' + pick + '」：大小簇票差 ≤' + watch.margin +
        '，方向接近对半，标记观望（不入账、不落模拟注）' +
        (wbt && wbt.watch ? '；历史同类 ' + wbt.watch + ' 帧仅 ' + (wbt.watchRate == null ? '—' : wbt.watchRate + '%') + ' 命中' : ''));
    } else {
      rs.push(pick
        ? '推荐「' + pick + '」：组合拆分 · ' + mk.fusion.modeText + (rec.pool ? '（全池 ' + rec.pool + ' 个算法）' : '')
        : '组合拆分算法尚未发布下期预测，暂无可融合方向');
    }
    if (rec.pool) {
      rs.push('全池入池：不按个体命中率/连错剔除，乱错多期也照常投票');
    }
    if (rec.cluster) {
      rs.push('形态簇去重：' + rec.cluster.n + ' 个簇，合并 ' + rec.cluster.merged + ' 个同型算法' +
        (rec.cluster.changed ? '，改判为「' + pick + '」' : ''));
    }
    if (rec.fuse && rec.fuse.applied) {
      rs.push('簇票差 ' + (rec.fuse.margin == null ? '—' : rec.fuse.margin) + ' ≤1，改由原生单双全池多数票定方向（' + (rec.fuse.pick || '—') + '）');
    }
    for (const s of support) {
      rs.push(s.agree
        ? s.name + '同向「' + s.pick + '」' + (s.pct != null ? '（一致度 ' + s.pct + '%）' : '')
        : s.name + '看「' + s.pick + '」，与融合相反（仅旁证，不否决）');
    }
    const bt = rec.backtest;
    if (bt && bt.frames) {
      rs.push('walk-forward 复核：融合 ' + (bt.rule == null ? '—' : bt.rule + '%') + '（有效下注 ' + bt.frames + ' 帧），对照基线 ' +
        (bt.base == null ? '—' : bt.base + '%') +
        (bt.watch ? '；另有 ' + bt.watch + ' 帧观望' + (bt.watchRate == null ? '' : '（' + bt.watchRate + '%）') : ''));
    }
    mk.reasons = rs.concat(mk.reasons || []).slice(0, 9);
  }
}

/** 影子记录里只保留可复核的参考口径，不回写回测/统计等展示字段 */
function killExDetail(kx) {
  if (!kx) return null;
  return {
    rule: kx.rule,
    pool: kx.pool,
    total: kx.total,
    counts: kx.counts,
    excluded: kx.excluded,
    complement: kx.complement,
    posterior: kx.posterior,
    refOe: kx.refOe,
    refBs: kx.refBs,
  };
}

/** 参考方向（单双/大小）的缩小明细：方向概率 + 同一后验 */
function killDirDetail(kx, ref) {
  return {
    rule: kx.rule,
    p: ref.p,
    posterior: kx.posterior,
    excluded: kx.excluded,
    complement: kx.complement,
  };
}

/** 杀组三条影子赛道：补集双组 + 单双/大小参考方向 */
function killExExtra(kx) {
  if (!kx) return null;
  const extra = {
    kill_ex: { pick: kx.complement.join('+'), detail: killExDetail(kx) },
  };
  if (kx.refOe && kx.refOe.pick) {
    extra.kill_oe = { pick: kx.refOe.pick, detail: killDirDetail(kx, kx.refOe) };
  }
  if (kx.refBs && kx.refBs.pick) {
    extra.kill_bs = { pick: kx.refBs.pick, detail: killDirDetail(kx, kx.refBs) };
  }
  return extra;
}

/**
 * 全源融合的源快照：9 条影子赛道取本期刚入账的候选，上游三轨取规律融合结论。
 * 只要目标期尚未开奖，上游/影子翻向时下一次 rhythmPayload 会刷新快照。
 */
function buildFusionSources(out, targetIssue) {
  const list = [];
  for (const key of shadowLab.TRACK_KEYS) {
    const meta = fusionLab.SOURCE_META[key];
    if (!meta) continue;
    let row = null;
    try { row = shadowLab.recent(key, 1)[0] || null; } catch (e) { row = null; }
    if (!row || String(row.issue) !== String(targetIssue) || row.settled || !row.pick) continue;
    const detail = row.detail || {};
    let p = null;
    let cells = null;
    if (meta.kind === 'combo') {
      cells = String(row.pick).split('+').filter(Boolean);
      if (cells.length !== 2) continue;
    } else {
      p = typeof detail.p === 'number' ? detail.p / 100 : (typeof detail.pct === 'number' ? detail.pct / 100 : 0.5);
      // 同型复核的 detail.p 是「单 / 大」一侧概率，需翻到所选方向
      if (meta.group === 'review') {
        if (meta.kind === 'oe') p = row.pick === '单' ? p : 1 - p;
        else if (meta.kind === 'bs') p = row.pick === '大' ? p : 1 - p;
      }
    }
    const hr = fusionLab.historyRate('shadow', key, 60);
    list.push({
      key,
      name: meta.name,
      sub: meta.sub,
      group: meta.group,
      kind: meta.kind,
      pick: row.pick,
      p,
      cells,
      watch: false,
      acc: Math.round(hr.rate * 1000) / 10,
      n: hr.n,
      weight: Math.round(fusionLab.weightFrom(hr.rate, hr.n) * 100) / 100,
    });
  }
  const rec = out && out.recommend;
  if (rec) {
    for (const dim of fusionLab.DIMS) {
      const r = rec[dim];
      const meta = fusionLab.SOURCE_META['up_' + dim];
      if (!r || !meta) continue;
      let pick = null;
      let p = 0.5;
      let cells = null;
      let watch = false;
      if (dim === 'dg') {
        cells = Array.isArray(r.cells) ? r.cells.slice() : (r.pick ? String(r.pick).split('+') : null);
        if (!cells || cells.length !== 2) continue;
        pick = cells.join('+');
      } else {
        if (!r.pred) continue;
        pick = r.pred;
        const counts = r.counts || {};
        let max = 0;
        let total = 0;
        for (const k of Object.keys(counts)) {
          const v = Number(counts[k]) || 0;
          total += v;
          if (v > max) max = v;
        }
        p = total ? Math.max(0.5, max / total) : 0.5;
        watch = !!r.watch;
      }
      const hr = fusionLab.historyRate('rhythm', dim, 60);
      list.push({
        key: 'up_' + dim,
        name: meta.name,
        sub: meta.sub,
        group: meta.group,
        kind: meta.kind,
        pick,
        p,
        cells,
        watch,
        acc: Math.round(hr.rate * 1000) / 10,
        n: hr.n,
        weight: Math.round(fusionLab.weightFrom(hr.rate, hr.n) * 100) / 100,
      });
    }
  }
  return list;
}

function compute() {
  const draws = store.sortedDraws();
  const drawMap = new Map();
  draws.forEach((d) => drawMap.set(d.issue, d));
  const latest = draws[0] || null;
  const latestIssue = latest ? latest.issue : null;
  const targetIssue = latestIssue ? String(Number(latestIssue) + 1) : null;

  const markets = {};
  for (const m of MARKETS) markets[m.key] = computeMarket(m, drawMap, latestIssue, targetIssue);

  const dual = computeDual(drawMap, latestIssue, targetIssue);

  // 节奏独立账本 __rhythm：只做往期结算，推荐入账在 rhythmPayload 分析时写入
  try { rhythmLog.settle(drawMap); } catch (e) { console.error('[rhythm-log] ' + e.message); }
  // 全源融合账本：面板刷新时只复核往期，目标期快照在 rhythmPayload 分析时写入
  try { fusionLab.settle(drawMap); } catch (e) { console.error('[fusion] ' + e.message); }

  let bi = null;
  try {
    const asc = draws.slice().reverse();
    bi = builtin.payload(asc, dual, 10);
    if (bi) bi.projection = projectionPayload();
  } catch (e) { console.error('[builtin] ' + e.message); }

  // 第一层：组合拆分融合结论接进面板主推荐（backtest:'cached' 只复用规律分析已算结果）
  let fusion = null;
  try {
    fusion = upstreamRhythm.analyze(activeMarkets(), drawMap, latestIssue, targetIssue, { backtest: 'cached' });
    attachFusion(markets, fusion, bi);
  } catch (e) { console.error('[fusion] ' + e.message); }
  // 面板展示即入账：融合推荐同步写入 __rhythm（与规律分析同账本，开奖前刷新为最后快照）
  if (fusion) { try { rhythmLog.sync(fusion, drawMap); } catch (e) { console.error('[rhythm-log] ' + e.message); } }
  // 方案卡账本：面板三张卡的算法名/方向逐期入账，开奖后逐卡复核
  try {
    const settledCards = schemeLog.sync(markets, targetIssue, drawMap);
    if (settledCards && settledCards.length) console.log('[scheme-log] 复核 ' + settledCards.length + ' 张方案卡');
  } catch (e) { console.error('[scheme-log] ' + e.message); }
  // 算法活跃度：最近 20 期入卡次数（含本期刚写入的快照），与卡片记录同口径
  try {
    for (const key of ['oe', 'bs']) {
      const mk = markets[key];
      if (!mk || !Array.isArray(mk.schemes) || !mk.schemes.length) continue;
      const act = schemeLog.activity(key, 20);
      for (const c of mk.schemes) {
        const k = c.id == null ? 'n:' + (c.name || '') : String(c.id);
        c.activity = act.issues ? { n: act.counts.get(k) || 0, of: act.issues } : null;
      }
    }
  } catch (e) { console.error('[scheme-activity] ' + e.message); }
  // 杀组排除双组：0 权重参考，同时写入影子实验室（不参与正式推荐/账本/模拟注）
  let killEx = null;
  if (fusion && fusion.killExclusion) {
    killEx = fusion.killExclusion;
    try {
      shadowLab.syncExtra(drawMap, targetIssue, killExExtra(killEx));
    } catch (e) { console.error('[shadow] ' + e.message); }
    try {
      killEx.shadow = {
        dg: shadowLab.summaryOf('kill_ex'),
        oe: shadowLab.summaryOf('kill_oe'),
        bs: shadowLab.summaryOf('kill_bs'),
      };
    } catch (e) { /* 影子统计失败不影响主链路 */ }
  }
  // 本站预测账本同一口径：记录面板最终展示的融合推荐（双组仍记双组推荐），并复核往期
  try {
    const settled = ledger.sync(Object.assign({}, markets, { dg: dual }), drawMap);
    if (settled && settled.length) alerts.checkSettled(settled);
  } catch (e) { console.error('[predictions] ' + e.message); }
  try { dual.history = ledger.recent('dg', 10); } catch (e) { dual.history = []; }
  try { dual.summary = ledger.summaryOf('dg'); } catch (e) { dual.summary = null; }

  // 模拟投注：结算往期 + 用内置共识 / 上游推荐为下期落注（规律分析赛道在 rhythmPayload 中落注）；
  // 连中王赛道按内置算法库每期连中最高者落注（algo 载荷按期缓存，命中缓存时开销可忽略）
  try {
    let algoCtx = null;
    try { algoCtx = algoLab.payload(draws.slice().reverse()); } catch (e) { console.error('[algo] ' + e.message); }
    simBet.sync(drawMap, targetIssue, {
      builtin: bi && bi.consensus ? bi.consensus : null,
      upstream: {
        oe: markets.oe && markets.oe.consensus,
        bs: markets.bs && markets.bs.consensus,
        dg: dual && dual.consensus,
      },
    }, algoCtx ? { algo: algoCtx } : null);
  } catch (e) { console.error('[sim] ' + e.message); }

  return {
    ok: true,
    updated: fmtTime(data.updated),
    updatedTs: data.updated || 0,
    elapsed: data.elapsed,
    targetIssue,
    latestIssue,
    markets,
    dual,
    builtin: bi,
    killExclusion: killEx,
    serverTime: store.nowStr(),
    error: lastError && Date.now() - lastError.at < 120000 ? lastError.msg : null,
  };
}

function fmtTime(ts) {
  if (!ts) return null;
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function payload() {
  const latest = store.sortedDraws()[0];
  const nexts = ALL_MARKETS.map((m) => (data.markets[m.key] && data.markets[m.key].siteNextIssue) || '').join(',');
  const key = (data.updated || 0) + '|' + (latest ? latest.issue : '') + '|' + nexts + '|' + algosSignature();
  if (cache.payload && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.payload;
  const p = compute();
  cache = { key, at: Date.now(), payload: p };
  return p;
}

function predictions(limit) {
  return ledger.payload(limit);
}

/** 内置方案独立接口（前端记录弹框 / 后台刷新用） */
function builtinPayload(limit) {
  const asc = store.sortedDraws().slice().reverse();
  let dual = null;
  try { dual = payload().dual; } catch (e) { /* 上游共识不可用时仅展示内置 */ }
  const p = builtin.payload(asc, dual, limit || 20);
  p.projection = projectionPayload();
  return p;
}

/**
 * 上游算法规律：逐算法统计命中节奏（几期中几、连中/连错峰值），
 * 按滚动表现给出方向方案与组合双组；推荐写入独立账本 __rhythm 并复核往期。
 */
function rhythmPayload() {
  const draws = store.sortedDraws();
  const drawMap = new Map();
  draws.forEach((d) => drawMap.set(d.issue, d));
  const latest = draws[0] || null;
  const latestIssue = latest ? latest.issue : null;
  const targetIssue = latestIssue ? String(Number(latestIssue) + 1) : null;
  const key = (data.updated || 0) + '|' + (latestIssue || '') + '|' + targetIssue + '|' + algosSignature();
  if (rhythmCache.payload && rhythmCache.key === key && Date.now() - rhythmCache.at < CACHE_MS) {
    return rhythmCache.payload;
  }
  const out = upstreamRhythm.analyze(activeMarkets(), drawMap, latestIssue, targetIssue);
  out.updated = fmtTime(data.updated);
  try {
    const settled = rhythmLog.sync(out, drawMap);
    if (settled && settled.length) console.log('[rhythm-log] 复核 ' + settled.length + ' 条节奏推荐');
  } catch (e) { console.error('[rhythm-log] ' + e.message); }
  // 方案卡只做往期复核；本期快照由 compute() 在拿到三张卡后写入
  try { schemeLog.settle(drawMap); } catch (e) { console.error('[scheme-log] ' + e.message); }
  try { out.ledger = rhythmLog.payload(); } catch (e) { out.ledger = null; }
  // 影子实验室：本地候选赛道 0 权重入账与复核，不参与任何推荐；
  // 杀组排除双组 / 单双·大小参考方向的候选来自上面融合链路（不能只由开奖序列推出）
  const killExtra = killExExtra(out.killExclusion);
  try {
    const settledShadow = shadowLab.sync(drawMap, draws.slice().reverse(), latestIssue, targetIssue, killExtra);
    if (settledShadow && settledShadow.length) console.log('[shadow] 复核 ' + settledShadow.length + ' 条影子记录');
  } catch (e) { console.error('[shadow] ' + e.message); }
  try { out.shadow = shadowLab.payload(); } catch (e) { out.shadow = null; }
  // 内置算法库 100 路：只做 walk-forward 榜单展示（0 权重），每次开奖后整体重算
  try { out.algo = algoLab.payload(draws.slice().reverse()); } catch (e) { console.error('[algo] ' + e.message); out.algo = null; }
  // 全源融合：9 条影子赛道 + 上游三轨，本期快照入账并复核往期（0 权重观测）
  try {
    const sources = buildFusionSources(out, targetIssue);
    const fr = fusionLab.sync(drawMap, targetIssue, sources);
    if (fr && fr.settled && fr.settled.length) console.log('[fusion] 复核 ' + fr.settled.length + ' 期融合推荐');
  } catch (e) { console.error('[fusion] ' + e.message); }
  try { out.fusion = fusionLab.payload(targetIssue); } catch (e) { out.fusion = null; }
  // 模拟投注：规律分析 / 影子 / 融合 / 方案卡赛道落注（须在上面各账本记完本期快照之后），
  // 再为全部监测会话记录观察行或真注（连错 N 期触发、中奖即停）
  try {
    simBet.sync(drawMap, targetIssue, { rhythm: out.recommend }, { algo: out.algo });
    const fp = payload();
    simBet.syncMonitors(targetIssue, {
      formulas: activeMarkets(),
      algo: out.algo,
      sources: {
        builtin: fp.builtin && fp.builtin.consensus,
        rhythm: out.recommend,
        upstream: {
          oe: fp.markets && fp.markets.oe && fp.markets.oe.consensus,
          bs: fp.markets && fp.markets.bs && fp.markets.bs.consensus,
          dg: fp.dual && fp.dual.consensus,
        },
      },
    });
  } catch (e) { console.error('[sim] ' + e.message); }
  rhythmCache = { key, at: Date.now(), payload: out };
  return out;
}

/** 影子实验室：候选赛道统计（0 权重，不参与任何推荐） */
function shadowPayload() {
  const out = shadowLab.payload();
  try { out.algo = algoLab.payload(store.sortedDraws().slice().reverse()); } catch (e) { out.algo = null; }
  return out;
}

/** 影子实验室：单赛道分页明细 */
function shadowHistory(q) {
  const out = shadowLab.history(q);
  out.ok = true;
  return out;
}

/** 内置算法库 100 路：walk-forward 榜单（0 权重展示，不写库） */
function algoPayload() {
  return algoLab.payload(store.sortedDraws().slice().reverse());
}

/** 全源融合：本期推荐 + 12 源快照 + 三维统计（0 权重观测） */
function fusionPayload() {
  const p = rhythmPayload();
  if (p && p.fusion) return p.fusion;
  const latest = store.sortedDraws()[0];
  const targetIssue = latest ? String(Number(latest.issue) + 1) : null;
  return fusionLab.payload(targetIssue);
}

/** 全源融合：分页历史 + 三维统计 */
function fusionHistory(q) {
  const out = fusionLab.history(q);
  out.ok = true;
  return out;
}

function clearFusion() {
  return fusionLab.clearLogs();
}

/**
 * 节奏独立账本的前台历史页：按玩法分页返回已入账推荐与复核结果。
 * 仅在已结算记录上补开奖号码，未开奖保持待定。
 */
function rhythmHistory(q) {
  const out = rhythmLog.history(q);
  out.ok = true;
  out.updated = fmtTime(data.updated);
  try {
    const draws = store.getStore().draws || {};
    for (const r of out.rows) {
      if (!r.settled) continue;
      const draw = draws[r.issue];
      if (draw) {
        r.nums = Array.isArray(draw.num) ? draw.num.slice(0, 3) : null;
        r.combo = draw.combo || null;
      }
    }
  } catch (e) { /* ignore */ }
  return out;
}

/** 方案卡账本：按玩法分页返回每期三卡的算法名、方向与复核结果 */
function schemeHistory(q) {
  const out = schemeLog.history(q);
  out.updated = fmtTime(data.updated);
  // 算法活跃度：最近 20 期（含待开奖本期）该算法被选进三张卡的次数
  try {
    const act = schemeLog.activity(out.market, 20);
    for (const r of out.rows) {
      for (const c of r.cards || []) {
        const k = c.id == null ? 'n:' + (c.name || '') : String(c.id);
        c.activity = act.issues ? { n: act.counts.get(k) || 0, of: act.issues } : null;
      }
    }
  } catch (e) { /* 活跃度失败不影响记录展示 */ }
  try {
    const draws = store.getStore().draws || {};
    for (const r of out.rows) {
      if (!r.settled) continue;
      const draw = draws[r.issue];
      if (draw) {
        r.nums = Array.isArray(draw.num) ? draw.num.slice(0, 3) : null;
        r.combo = draw.combo || null;
      }
    }
  } catch (e) { /* ignore */ }
  return out;
}

/** 清理节奏账本后清掉节奏分析缓存，避免前台继续显示旧统计 */
function resetRhythmCache() {
  rhythmCache = { key: '', at: 0, payload: null };
}

/**
 * 未来 5–10 期推演：读取全部上游算法的历史与当前票型，生成一条推演记录并留存。
 * 只传 horizon = 手动生成（覆盖未结算记录）；不传 = 展示，缺省期数时自动补一条 8 期记录。
 */
function projectionPayload(horizon) {
  const hIn = Number(horizon);
  const h = Math.min(projection.H_MAX, Math.max(projection.H_MIN,
    hIn || projection.H_DEFAULT));
  const out = {
    ok: true,
    model: projection.MODEL,
    horizon: h,
    baseIssue: null,
    targetIssue: null,
    ready: 0,
    pool: { oe: 0, bs: 0, combo: 0 },
    current: null,
    runs: [],
    summary: null,
    created: false,
    frozen: false,
  };
  try {
    const draws = store.sortedDraws();
    const drawMap = new Map();
    draws.forEach((d) => drawMap.set(d.issue, d));
    ledger.settleProjections(drawMap);
    const asc = draws.slice().reverse();
    const snap = projection.snapshot(asc, activeMarkets());
    out.baseIssue = snap.baseIssue;
    out.targetIssue = snap.targetIssue;
    out.ready = snap.ready;
    out.pool = snap.pools;
    out.pattern = snap.pattern
      ? {
        k: snap.pattern.k,
        matches: snap.pattern.matches,
        low: !!(snap.pattern.low && (snap.pattern.low.bs || snap.pattern.low.oe || snap.pattern.low.combo)),
        bs: { pick: snap.pattern.bs.pick, prob: snap.pattern.bs.prob, pct: snap.pattern.bs.pct },
        oe: { pick: snap.pattern.oe.pick, prob: snap.pattern.oe.prob, pct: snap.pattern.oe.pct },
        pair: snap.pattern.pair,
        coverage: snap.pattern.coverage,
      }
      : null;
    if (snap.baseIssue && snap.ready > 0) {
      const existing = ledger.getProjection(snap.baseIssue, h);
      const manual = hIn > 0;
      const stale = existing && existing.model !== projection.MODEL;
      if ((manual || !existing || stale) && (!existing || !existing.frozen)) {
        const run = projection.buildRun(snap, h, manual ? 'manual' : 'auto');
        if (run) {
          ledger.saveProjection(run);
          out.created = true;
        }
      }
      out.current = ledger.getProjection(snap.baseIssue, h);
      if (out.current && out.current.frozen) out.frozen = true;
    }
    out.runs = ledger.listProjections(30);
    out.summary = ledger.projectionSummary();
  } catch (e) {
    console.error('[projection] ' + e.message);
    out.error = e.message;
  }
  return out;
}

function builtinAdmin(q) {
  const asc = store.sortedDraws().slice().reverse();
  const p = builtin.adminPage(asc, q || {});
  p.projection = projectionPayload();
  return p;
}

function clearBuiltin() {
  return builtin.clear();
}

function clearProjections() {
  return ledger.clearProjections();
}

/**
 * 对错趋势矩阵：按玩法输出最近 N 期（有预测且有开奖）各算法的逐期命中序列，
 * 仅用于「对/错趋势比对」，不返回正确率口径。含本站共识记录行。
 */
function trends(marketKey = 'oe', limit = 30) {
  const mk = MARKET_BY_KEY[marketKey] || MARKETS[0];
  const draws = store.sortedDraws();
  const drawMap = new Map();
  draws.forEach((d) => drawMap.set(d.issue, d));
  const latest = draws[0] || null;
  const latestIssue = latest ? latest.issue : null;
  const targetIssue = latestIssue ? String(Number(latestIssue) + 1) : null;
  const state = activeMarketState(mk.key);

  // 选出「有算法预测」且「本地已开奖」的期号
  const issueSet = new Set();
  for (const id of Object.keys(state.formulas)) {
    const preds = state.formulas[id].preds || {};
    for (const issue of Object.keys(preds)) {
      if (preds[issue] && preds[issue].p && drawMap.has(issue)) issueSet.add(issue);
    }
  }
  const max = Math.max(5, Math.min(60, Number(limit) || 30));
  const picked = Array.from(issueSet)
    .sort((a, b) => issueNum(b) - issueNum(a))
    .slice(0, max)
    .reverse();

  const issues = picked.map((issue) => {
    const d = drawMap.get(issue);
    const actual = mk.key === 'oe' ? (d.sum % 2 ? '单' : '双') : (d.sum >= 14 ? '大' : '小');
    return { issue, sum: d.sum, actual, time: d.time };
  });

  // 复用排行计算：评分排序 + 当前连中/连错（趋势状态）
  const base = computeMarket(mk, drawMap, latestIssue, targetIssue);
  const rows = base.formulas.map((r, idx) => {
    const f = state.formulas[r.id] || {};
    const preds = f.preds || {};
    const hits = picked.map((issue) => {
      const p = preds[issue];
      if (!p || !p.p) return null;
      const hit = dabai.judge(p.p, drawMap.get(issue).sum);
      return hit == null ? null : (hit ? 1 : 0);
    });
    return {
      id: r.id,
      rank: idx + 1,
      name: r.name,
      pred: r.pred,
      streak: r.streak,
      score: r.score,
      n: r.n,
      hits,
      preds: picked.map((issue) => (preds[issue] && preds[issue].p) || null),
    };
  });

  // 本站共识记录作为单独一行，便于和算法趋势对比
  let ledgerRow = null;
  try {
    const lp = ledger.payload(200);
    const recs = (lp.markets[mk.key] && lp.markets[mk.key].records) || [];
    const byIssue = new Map();
    recs.forEach((r) => { if (r.settled && r.hit != null) byIssue.set(r.issue, r); });
    if (byIssue.size) {
      const hits = picked.map((issue) => {
        const rec = byIssue.get(issue);
        return rec ? (rec.hit ? 1 : 0) : null;
      });
      if (hits.some((h) => h != null)) {
        ledgerRow = {
          id: '__ledger',
          rank: 0,
          name: '本站共识记录',
          pred: base.consensus.pick,
          streak: null,
          score: null,
          n: byIssue.size,
          synthetic: true,
          hits,
          preds: picked.map((issue) => (byIssue.get(issue) ? byIssue.get(issue).pick : null)),
        };
      }
    }
  } catch (e) { /* 忽略账本异常，不影响算法趋势 */ }

  return {
    ok: true,
    market: mk.key,
    label: mk.label,
    picks: mk.picks,
    updated: fmtTime(data.updated),
    latestIssue,
    targetIssue,
    status: base.status,
    issues,
    rows: ledgerRow ? [ledgerRow].concat(rows) : rows,
  };
}

function hasData() {
  return ALL_MARKETS.some((m) => Object.keys(data.markets[m.key].formulas).length > 0);
}
function info() {
  const markets = {};
  ALL_MARKETS.forEach((m) => {
    const s = data.markets[m.key];
    markets[m.key] = { formulas: Object.keys(s.formulas).length, siteNextIssue: s.siteNextIssue, elapsed: s.elapsed };
  });
  return { updated: data.updated || null, markets, elapsed: data.elapsed, error: lastError };
}

/** 模拟投注：算法源目录 / 创建监测（带上游实时算法名与开关过滤） */
function simCatalog() {
  return simBet.sourceCatalog({ formulas: activeMarkets() });
}
function simCreateMonitor(body) {
  return simBet.createMonitor(body || {}, { formulas: activeMarkets() });
}
function simCreateMonitors(sources, body) {
  return simBet.createMonitors(sources, body || {}, { formulas: activeMarkets() });
}

module.exports = {
  load, save, refresh, maybeRefresh, payload, predictions, builtinPayload, builtinAdmin, clearBuiltin,
  rhythmPayload,
  rhythmHistory,
  schemeHistory,
  shadowPayload,
  shadowHistory,
  algoPayload,
  fusionPayload,
  fusionHistory,
  clearFusion,
  resetRhythmCache,
  projectionPayload, clearProjections,
  trends, hasData, info, MARKETS, DATA_FILE: FILE,
  // 算法开关目录（后台设置页使用）
  algoCatalog,
  // 模拟投注监测
  simCatalog, simCreateMonitor, simCreateMonitors,
  // 供离线校验/单测调用，不参与运行时逻辑
  computeDual, computeMarket,
};
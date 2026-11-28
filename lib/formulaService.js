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

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'formulas.json');
const MAX_PREDS = 600;          // 每个算法保留的预测节点上限
const BG_REFRESH_MS = 210 * 1000;
const CACHE_MS = 15000;

const MARKETS = [
  // 单双算法个体优势很小（逐期实测多在 49%–53%），评分前十的筛选反而放大噪声；
  // 114 期 walk-forward 显示宽池（全部已发布算法）比 Top10 高约 4–5pp，故单双走宽池。
  { key: 'oe', label: '单双', listType: 3, picks: ['单', '双'], widePool: true },
  { key: 'bs', label: '大小', listType: 2, picks: ['大', '小'] },
];
// 组合算法（type=1）：每个算法同时给出「大小 + 单双」两维预测，用于生成双组推荐
const COMBO = { key: 'combo', label: '组合', listType: 1 };
const ALL_MARKETS = MARKETS.concat([COMBO]);
const MARKET_BY_KEY = {};
ALL_MARKETS.forEach((m) => { MARKET_BY_KEY[m.key] = m; });

const COMBO_KEYS = ['大单', '大双', '小单', '小双'];
// 双组候选（与用户示例顺序一致，平分时按此顺序取优）
const COMBO_PAIRS = [
  ['大单', '大双'], ['大单', '小双'], ['大单', '小单'],
  ['大双', '小双'], ['大双', '小单'], ['小双', '小单'],
];

function emptyMarket() {
  return { listAt: 0, elapsed: null, siteNextIssue: null, formulas: {} };
}

function freshData() {
  const markets = {};
  ALL_MARKETS.forEach((m) => { markets[m.key] = emptyMarket(); });
  return { version: 2, updated: 0, markets };
}

let data = freshData();
let lastFetchAt = 0;
let lastLatestIssue = null;
let refreshing = null;
let lastError = null;
let cache = { key: '', at: 0, payload: null };

/* ---------------- 持久化 ---------------- */
function load() {
  ledger.load();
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
    // 上游发布新一期预测后立即生成并留存一条未来推演（无人访问也会写入）
    try { projectionPayload(); } catch (e) { /* 推演失败不影响抓取主流程 */ }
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

function computeMarket(mk, drawMap, latestIssue, targetIssue) {
  const state = data.markets[mk.key] || emptyMarket();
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
    let score = 0.5 * (hit10 / 10) + 0.3 * (hit20 / hitN20) + 0.2 * (acc / 100);
    if (streak.dir === 'hit' && streak.len >= 2) score += Math.min(0.06, 0.02 * streak.len);
    if (streak.dir === 'miss' && streak.len >= 2) score -= Math.min(0.10, 0.03 * streak.len);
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
      streak,
      recent,
    });
  }

  rows.sort((a, b) => (b.status === 'ready') - (a.status === 'ready') || b.score - a.score);

  // —— 共识：样本 ≥10 的已发布算法按评分加权 ——
  // 单双用宽池（全部算法）降低个体噪声；大小保留评分 Top10（站内正确率在该玩法上仍有筛选力）
  const ready = rows.filter((r) => r.status === 'ready');
  const eligible = ready.filter((r) => r.n >= 10);
  const pool = mk.widePool ? eligible : eligible.slice(0, 10);
  const weights = [0, 0], counts = [0, 0];
  for (const r of pool) {
    const idx = r.pred === A ? 0 : r.pred === B ? 1 : -1;
    if (idx < 0) continue;
    weights[idx] += 0.1 + r.score / 100;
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

  // 方案卡与共识同向：只在推荐方向上取最优算法，避免主卡与推荐相左
  const schemePool = pick && level !== 'low' ? ready.filter((r) => r.pred === pick) : ready;
  const withData = rows.filter((r) => r.n > 0);
  const top = (schemePool.length >= 3 ? schemePool : (ready.length ? ready : withData)).slice(0, 3);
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
    schemes: top.map((r) => ({
      id: r.id, name: r.name, pred: r.pred, score: r.score,
      hit10: r.hit10, rate10: r.rate10, rate20: r.rate20, streak: r.streak, acc: r.acc, n: r.n,
      bestHit: r.bestHit, bestMiss: r.bestMiss,
      recent: r.recent,
    })),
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

function sharePct(a, b) {
  return b ? Math.round((a / b) * 1000) / 10 : 0;
}

/**
 * 双组推荐：用站点 type=1 组合算法下期的「大小 + 单双」两维预测做加权，
 * 计算四象支持度，再穷举 6 种两组覆盖方案，取支持度最高的一组（不是准确率）。
 */
function computeDual(drawMap, latestIssue, targetIssue) {
  const state = data.markets.combo || emptyMarket();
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
  let pool = ready.filter((r) => r.n >= 10).slice(0, 10);
  if (!pool.length) pool = ready.slice(0, 10);

  // 双维加权票：每个算法的权重 = 0.1 + 评分
  const bsW = { 大: 0, 小: 0 };
  const oeW = { 单: 0, 双: 0 };
  for (const r of pool) {
    const w = 0.1 + r.score / 100;
    bsW[r.bs] += w;
    oeW[r.oe] += w;
  }
  // 拉普拉斯平滑：每维加 1 个中性先验，避免“全票一边倒 → 100%”的过度自信
  const bsAdj = { 大: bsW.大 + 1, 小: bsW.小 + 1 };
  const oeAdj = { 单: oeW.单 + 1, 双: oeW.双 + 1 };
  const bsAdjTotal = bsAdj.大 + bsAdj.小;
  const oeAdjTotal = oeAdj.单 + oeAdj.双;

  // 上游倾向：份额先向 50% 收缩，仅作为结构底上的轻微倾斜
  let pBs = bsAdj.大 / bsAdjTotal;
  let pOe = oeAdj.单 / oeAdjTotal;
  pBs = Math.min(0.65, Math.max(0.35, 0.5 + (pBs - 0.5) * 0.75));
  pOe = Math.min(0.65, Math.max(0.35, 0.5 + (pOe - 0.5) * 0.75));
  const bsPickNow = pBs >= 0.5 ? '大' : '小';
  const oePickNow = pOe >= 0.5 ? '单' : '双';

  // 结构底：和值分布决定四象天然不等概率——大双 / 小单 各 26.9%，大单 / 小双 各 23.1%。
  // 因此纯按「P(大小)×P(单双)」取最高两组，长期只会得到约 50%；
  // 以结构底为锚才能稳定覆盖到「大双+小单」这条 53.8% 的对角线。
  const BASE = builtin.COMBO_BASE || { 大单: 0.231, 大双: 0.269, 小单: 0.269, 小双: 0.231 };
  // 近 120 期四象频率（含拉普拉斯先验）仅占 5%，做极轻微修正
  const jf = { 大单: 1, 大双: 1, 小单: 1, 小双: 1 };
  let jn = 0;
  for (const d of drawMap.values()) {
    if (jn >= 120) break;
    if (d && jf[d.combo] != null) { jf[d.combo]++; jn++; }
  }
  const jt = 4 + jn;

  // 倾斜幅度用 0.25 次幂压缩：上游再一致也只小幅偏移，不会把结构底带偏
  const oddsBs = Math.pow(pBs / (1 - pBs), 0.25);
  const oddsOe = Math.pow(pOe / (1 - pOe), 0.25);
  const q = {};
  for (const key of COMBO_KEYS) {
    const tilt = BASE[key] *
      (key[0] === bsPickNow ? oddsBs : 1) *
      (key[1] === oePickNow ? oddsOe : 1);
    q[key] = 0.95 * tilt + 0.05 * (jf[key] / jt);
  }
  const qTotal = COMBO_KEYS.reduce((sum, k) => sum + q[k], 0) || 1;
  COMBO_KEYS.forEach((k) => { q[k] /= qTotal; });

  const comboPct = {};
  COMBO_KEYS.forEach((key) => {
    comboPct[key] = Math.round(q[key] * 1000) / 10;
  });

  const exact = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  const allBs = { 大: 0, 小: 0 };
  const allOe = { 单: 0, 双: 0 };
  ready.forEach((r) => {
    exact[r.pred]++;
    allBs[r.bs]++;
    allOe[r.oe]++;
  });

  const pairs = COMBO_PAIRS.map((cells) => {
    const pct = Math.round((q[cells[0]] + q[cells[1]]) * 1000) / 10;
    const cover = cells[0][0] === cells[1][0]
      ? '覆盖「' + cells[0][0] + '」'
      : cells[0][1] === cells[1][1] ? '覆盖「' + cells[0][1] + '」' : '对角两组';
    return { pick: cells[0] + '+' + cells[1], cells, pct, cover };
  });
  pairs.sort((a, b) => b.pct - a.pct); // 稳定排序：平分时保持示例顺序
  // 结构底不依赖上游，上游未发布时也能给出高覆盖对角
  const best = pairs[0];
  const confidence = Math.round((q[best.cells[0]] + q[best.cells[1]]) * 1000) / 10;
  const structural = Math.round((BASE[best.cells[0]] + BASE[best.cells[1]]) * 1000) / 10;
  const level = confidence >= 55.2 ? 'high' : confidence >= 53.2 ? 'mid' : 'low';

  // 首选算法：优先取「预测落在推荐双组内」的高分算法
  const top = ready.find((r) => best && best.cells.includes(r.pred)) || ready[0] || null;
  const schemes = (top ? [top].concat(ready.filter((r) => r !== top)) : ready).slice(0, 3).map((r) => ({
    id: r.id, name: r.name, pred: r.pred, score: r.score,
    hit10: r.hit10, streak: r.streak, acc: r.acc, n: r.n,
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
  if (ready.length) {
    reasons.push('Top ' + pool.length + ' 组合算法上游票型：大 ' + sharePct(bsAdj.大, bsAdjTotal) + '% · 小 ' +
      sharePct(bsAdj.小, bsAdjTotal) + '%；单 ' + sharePct(oeAdj.单, oeAdjTotal) + '% · 双 ' +
      sharePct(oeAdj.双, oeAdjTotal) + '%（平滑后）');
    reasons.push('上游倾向 ' + bsPickNow + ' × ' + oePickNow + '，按 0.25 次幂折算为轻微倾斜');
  } else {
    reasons.push('上游组合算法尚未发布下期预测，直接按结构底推荐');
  }
  reasons.push('推荐 ' + best.pick + '：' + best.cover + '，预估覆盖 ' + confidence + '%（结构底 ' + structural + '% + 上游/近期微调）');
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
        weights: [Math.round(bsW.大 * 100) / 100, Math.round(bsW.小 * 100) / 100],
        counts: [allBs.大, allBs.小],
        pct: [sharePct(bsAdj.大, bsAdjTotal), sharePct(bsAdj.小, bsAdjTotal)],
      },
      oe: {
        keys: ['单', '双'],
        weights: [Math.round(oeW.单 * 100) / 100, Math.round(oeW.双 * 100) / 100],
        counts: [allOe.单, allOe.双],
        pct: [sharePct(oeAdj.单, oeAdjTotal), sharePct(oeAdj.双, oeAdjTotal)],
      },
    },
    combos: COMBO_KEYS.map((key) => ({
      key,
      bs: key[0],
      oe: key[1],
      pct: comboPct[key],
      count: exact[key],
      selected: !!(best && best.cells.includes(key)),
    })),
    pairs: pairs.map((p) => ({ ...p, selected: !!(best && p.pick === best.pick) })),
    consensus: {
      // 推荐始终有值：结构底不依赖上游；level / pct 表示两组的模型预估覆盖
      pick: best.pick,
      pct: confidence,
      level,
      structural,
      mode: ready.length ? 'tilt' : 'base',
      labels: COMBO_KEYS,
      counts: [exact.大单, exact.大双, exact.小单, exact.小双],
      pool: pool.length,
      ready: ready.length,
      allCounts: [exact.大单, exact.大双, exact.小单, exact.小双],
    },
    schemes,
    top: top ? { id: top.id, name: top.name, pred: top.pred, score: top.score } : null,
    reasons,
    formulas: rows,
  };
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

  // 记录本期赛前共识快照（含双组），并复核已开奖往期
  try {
    const settled = ledger.sync(Object.assign({}, markets, { dg: dual }), drawMap);
    if (settled && settled.length) alerts.checkSettled(settled);
  } catch (e) { console.error('[predictions] ' + e.message); }
  try { dual.history = ledger.recent('dg', 10); } catch (e) { dual.history = []; }
  try { dual.summary = ledger.summaryOf('dg'); } catch (e) { dual.summary = null; }

  let bi = null;
  try {
    const asc = draws.slice().reverse();
    bi = builtin.payload(asc, dual, 10);
    if (bi) bi.projection = projectionPayload();
  } catch (e) { console.error('[builtin] ' + e.message); }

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
  const key = (data.updated || 0) + '|' + (latest ? latest.issue : '') + '|' + nexts;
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
    const snap = projection.snapshot(asc, data.markets);
    out.baseIssue = snap.baseIssue;
    out.targetIssue = snap.targetIssue;
    out.ready = snap.ready;
    out.pool = snap.pools;
    if (snap.baseIssue && snap.ready > 0) {
      const existing = ledger.getProjection(snap.baseIssue, h);
      const manual = hIn > 0;
      if ((manual || !existing) && (!existing || !existing.frozen)) {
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
  const state = data.markets[mk.key] || emptyMarket();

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

module.exports = {
  load, save, refresh, maybeRefresh, payload, predictions, builtinPayload, builtinAdmin, clearBuiltin,
  projectionPayload, clearProjections,
  trends, hasData, info, MARKETS, DATA_FILE: FILE,
  // 供离线校验/单测调用，不参与运行时逻辑
  computeDual, computeMarket,
};
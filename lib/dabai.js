'use strict';
/**
 * 大白算法测试平台（dabaisf.com:666）抓取与解析
 *   - 列表页：index.php?s=formulaList&sort=lz&type=3&mode=1（单双 · 免费 · 连中排序）
 *             index.php?s=formulaList&sort=lz&type=2&mode=1（大小 · 免费 · 连中排序）
 *             index.php?s=formulaList&sort=lz&type=1&mode=1（组合 · 免费 · 连中排序）
 *   - 详情页：index.php?s=yuce&id=XXXX（近 20 期预测节点 + 下期预测）
 *   零第三方依赖：仅使用全局 fetch + 正则解析
 *
 * 已知字段语义：
 *   「对错」列  = 没中 / 刷新 / 单双·大小·组合（命中时展示玩法名或组合）
 *                组合算法另有「大小」「单双」= 仅命中其中一维（半中）
 *   「预测」列  = 单 / 双（type=3）、大 / 小（type=2）、两个徽标如「大 单」（type=1）
 *   「开奖」列  = "6 + 3 + 2 = 11"，末位即和值
 *   「特码」列  = 外部彩种字段，与本站玩法无关，忽略
 */

const BASE = process.env.DABAI_BASE || 'http://www.dabaisf.com:666/';
const LIST_PATHS = {
  oe: 'index.php?s=formulaList&sort=lz&type=3&mode=1',
  bs: 'index.php?s=formulaList&sort=lz&type=2&mode=1',
  combo: 'index.php?s=formulaList&sort=lz&type=1&mode=1',
  kill: 'index.php?s=formulaList&sort=lz&type=4&mode=1',
};
const LIST_PATH = LIST_PATHS.oe;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(s) {
  return decodeEntities(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

async function fetchHtml(path, timeout = 15000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(BASE + path, {
        signal: AbortSignal.timeout(timeout),
        headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml' },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw new Error('抓取失败 ' + path + '：' + (lastErr && lastErr.message || 'unknown'));
}

/** 解析列表页 → 算法基础信息 */
function parseList(html) {
  const rows = [];
  const trs = html.match(/<tr>[\s\S]*?<\/tr>/g) || [];
  for (const tr of trs) {
    const th = /<th[^>]*>([\s\S]*?)<\/th>/.exec(tr);
    const idm = /s=yuce&(?:amp;)?id=(\d+)/.exec(tr);
    if (!th || !idm) continue;
    const tds = [];
    const re = /<td[^>]*>([\s\S]*?)<\/td>/g;
    let m;
    while ((m = re.exec(tr))) tds.push(m[1]);
    if (tds.length < 5) continue;

    const name = stripTags(th[1]);
    const typeText = stripTags(tds[0]);
    const accText = stripTags(tds[1]);
    const curText = stripTags(tds[2]);
    const bestHit = parseInt((stripTags(tds[4]).match(/\d+/) || [0])[0], 10) || 0;
    const bestMiss = parseInt((stripTags(tds[5] || '').match(/\d+/) || [0])[0], 10) || 0;
    const cur = /连(中|错)\s*[:：]?\s*(\d+)/.exec(curText);

    rows.push({
      id: idm[1],
      name,
      typeText,
      acc: parseInt((accText.match(/\d+/) || [0])[0], 10) || 0,
      curDir: cur ? (cur[1] === '中' ? 'hit' : 'miss') : null,
      curLen: cur ? Number(cur[2]) : 0,
      bestHit,
      bestMiss,
    });
  }
  return rows;
}

/** 规整预测文本：去空白、统一组合写法（如「大 单」→「大单」） */
function normalizePred(pred) {
  return String(pred == null ? '' : pred).replace(/\s+/g, '').trim();
}

/** 解析组合预测 → { bs:'大'|'小', oe:'单'|'双', combo }，非四象返回 null */
function parseCombo(pred) {
  const p = normalizePred(pred);
  const m = /^([大小])([单双])$/.exec(p);
  if (m) return { bs: m[1], oe: m[2], combo: m[1] + m[2] };
  const r = /^([单双])([大小])$/.exec(p);
  if (r) return { bs: r[2], oe: r[1], combo: r[2] + r[1] };
  return null;
}

/** 解析杀组预测（如「杀小双」）→ 被杀的单元格（大单/大双/小单/小双），非杀组返回 null */
function parseKill(pred) {
  const p = normalizePred(pred);
  const m = /^杀?([大小])([单双])$/.exec(p);
  if (m) return m[1] + m[2];
  const r = /^杀?([单双])([大小])$/.exec(p);
  if (r) return r[2] + r[1];
  return null;
}

/** 杀组命中判定：被杀的四象当期未出现即命中；返回 true/false，无法判定返回 null */
function judgeKill(pred, sum) {
  const cell = parseKill(pred);
  if (!cell || sum === null || sum === undefined) return null;
  return actualCombo(sum) !== cell;
}

/** 解析详情页 → { name, acc, bestHit, bestMiss, nodes[] } */
function parseDetail(html, listType = 3) {
  const nameM = /<h3[^>]*>([\s\S]*?)<\/h3>/.exec(html);
  const accM = /正确率<\/div>\s*<div[^>]*>\s*(\d+)%/.exec(html);
  const bestHitM = /最高连中<\/div>\s*<div[^>]*>\s*(\d+)/.exec(html);
  const bestMissM = /最高连错<\/div>\s*<div[^>]*>\s*(\d+)/.exec(html);

  const nodes = [];
  const trs = html.match(/<tr>[\s\S]*?<\/tr>/g) || [];
  for (const tr of trs) {
    const tds = [];
    const re = /<td[^>]*>([\s\S]*?)<\/td>/g;
    let m;
    while ((m = re.exec(tr))) tds.push(m[1]);
    if (tds.length < 6) continue;

    const issue = stripTags(tds[0]);
    if (!/^\d{5,}$/.test(issue)) continue; // 跳过表头等异常行
    const time = stripTags(tds[1]);
    const drawText = stripTags(tds[2]);
    const pred = normalizePred(stripTags(tds[4]));
    const verdictText = stripTags(tds[5]);
    const sumM = /=\s*(\d+)\s*$/.exec(drawText);
    const sum = sumM ? Number(sumM[1]) : null;
    let verdict = null;
    if (verdictText === '没中') verdict = 'miss';
    else if (verdictText && /刷新/.test(verdictText)) verdict = null;
    else if (listType === 1) {
      // 组合算法：组合=双维全中；大小/单双=只中一维
      if (verdictText === '组合') verdict = 'hit';
      else if (verdictText === '大小' || verdictText === '单双') verdict = 'partial';
      else if (verdictText) verdict = 'hit';
    } else if (listType === 4) {
      // 杀组算法：「杀组」=被杀四象未出现（命中）；其余非空文本按未命中处理
      verdict = verdictText === '杀组' ? 'hit' : 'miss';
    } else if (verdictText) verdict = 'hit';

    if (!pred || pred === '-' || /刷新/.test(pred)) continue;
    nodes.push({ issue, time, drawText, sum, pred, verdict });
  }

  return {
    name: nameM ? stripTags(nameM[1]) : '',
    acc: accM ? Number(accM[1]) : null,
    bestHit: bestHitM ? Number(bestHitM[1]) : null,
    bestMiss: bestMissM ? Number(bestMissM[1]) : null,
    nodes,
  };
}

/** 按小数并发拉取详情页 */
async function fetchDetails(ids, concurrency = 6, listType = 3) {
  const out = new Map();
  let idx = 0;
  async function worker() {
    while (idx < ids.length) {
      const id = ids[idx++];
      try {
        const html = await fetchHtml('index.php?s=yuce&id=' + id);
        out.set(id, parseDetail(html, listType));
      } catch (e) {
        out.set(id, { error: e.message });
      }
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, ids.length); i++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

/** 入口：抓取指定玩法（3=单双，2=大小，1=组合，4=杀组）的免费算法集 */
async function fetchFormulaSet(listType = 3) {
  const t0 = Date.now();
  const path = listType === 2 ? LIST_PATHS.bs : listType === 1 ? LIST_PATHS.combo
    : listType === 4 ? LIST_PATHS.kill : LIST_PATHS.oe;
  const listHtml = await fetchHtml(path);
  const list = parseList(listHtml);
  if (!list.length) throw new Error('列表页解析为空，页面结构可能已变化（type=' + listType + '）');
  const details = await fetchDetails(list.map((f) => f.id), 6, listType);
  return { list, details, elapsed: ((Date.now() - t0) / 1000).toFixed(1), fetchedAt: Date.now() };
}

/** 单条预测对错判定（支持 单/双/大/小/组合） */
function judge(pred, sum) {
  if (sum === null || sum === undefined) return null;
  const p = normalizePred(pred);
  let ok = true;
  if (p.includes('单')) ok = ok && sum % 2 === 1;
  if (p.includes('双')) ok = ok && sum % 2 === 0;
  if (p.includes('大')) ok = ok && sum >= 14;
  if (p.includes('小')) ok = ok && sum <= 13;
  if (ok && !/[单双大小]/.test(p)) return null;
  return ok;
}

/** 双组（如「大单+大双」）判定：任一组命中即算命中 */
function judgePair(pick, sum) {
  if (sum === null || sum === undefined) return null;
  const parts = normalizePred(pick).split(/[+＋/、,，]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  let any = false;
  for (const part of parts) {
    const hit = judge(part, sum);
    if (hit === true) { any = true; break; }
    if (hit == null) return null;
  }
  return any;
}

/** 开奖四象：大单 / 大双 / 小单 / 小双 */
function actualCombo(sum) {
  if (sum === null || sum === undefined) return null;
  return (sum >= 14 ? '大' : '小') + (sum % 2 ? '单' : '双');
}

module.exports = {
  BASE, LIST_PATH, LIST_PATHS, fetchHtml, parseList, parseDetail, fetchFormulaSet,
  normalizePred, parseCombo, parseKill, judge, judgeKill, judgePair, actualCombo,
};
'use strict';
/**
 * 本地数据仓库（JSON 文件持久化，带原子写入与并发互斥）
 */
const fs = require('fs');
const path = require('path');
const { latestInfo, drawPage, siteTimeInfo } = require('./upstream');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'draws.json');
const KEEP_DAYS = 40;

let store = { name: '加拿大PC28', updated: 0, latest: null, draws: {} };
let chain = Promise.resolve();

/* ---------------- 基础 ---------------- */
function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function parseTime(str) {
  if (!str) return 0;
  const t = Date.parse(str.replace(' ', 'T'));
  return isNaN(t) ? 0 : t;
}

function nowStr() { return siteTimeInfo(); }

function dayStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function load() {
  ensureDir();
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.draws && typeof parsed.draws === 'object') {
      store = {
        name: parsed.name || '加拿大PC28',
        updated: parsed.updated || 0,
        latest: parsed.latest || null,
        draws: parsed.draws,
      };
    }
  } catch (e) {
    // 文件不存在或损坏：保持空仓库
  }
  return store;
}

function save() {
  ensureDir();
  store.updated = Math.floor(Date.now() / 1000);
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

function getStore() { return store; }

function recordCount() { return Object.keys(store.draws).length; }

/* ---------------- 记录规整 ---------------- */
function classifyShape(n) {
  const [a, b, c] = n;
  if (a === b && b === c) return '豹子';
  const s = n.slice().sort((x, y) => x - y);
  if (s[0] + 1 === s[1] && s[1] + 1 === s[2]) return '顺子';
  if (a === b || b === c || a === c) return '对子';
  return '普通';
}

function normalizeDraw(d) {
  const nums = (d.num || []).map((v) => parseInt(v, 10));
  if (nums.length !== 3 || nums.some((n) => isNaN(n))) return null;
  const sum = nums[0] + nums[1] + nums[2];
  const big = sum >= 14;
  const odd = sum % 2 === 1;
  return {
    issue: String(d.issue),
    time: String(d.time || ''),
    num: nums,
    sum,
    big,
    odd,
    combo: (big ? '大' : '小') + (odd ? '单' : '双'),
    shape: classifyShape(nums),
    tail: sum % 10,
    color: d.result ? Number(d.result.ballColor ?? -1) : -1,
  };
}

function mergeList(list) {
  let added = 0;
  const cutoff = Date.now() + 5000;
  for (const d of list || []) {
    if (!d || !d.issue || !d.num || !d.time) continue;
    const rec = normalizeDraw(d);
    if (!rec) continue;
    if (parseTime(rec.time) > cutoff) continue; // 只收录已开奖记录
    if (!store.draws[rec.issue]) {
      store.draws[rec.issue] = rec;
      added++;
    }
  }
  return added;
}

/* ---------------- 同步 ---------------- */
function enqueue(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function doSyncRecent(info) {
  const infoData = info || await latestInfo();
  if (infoData.name) store.name = infoData.name;
  const page = await drawPage(1, 60);
  let added = mergeList(page.list);

  const issue = String(infoData.issue);
  if (!store.draws[issue] && infoData.num && infoData.time) {
    const rec = normalizeDraw({
      issue: infoData.issue,
      num: infoData.num,
      time: infoData.time,
      result: infoData.result,
    });
    if (rec && parseTime(rec.time) <= Date.now() + 5000) {
      store.draws[rec.issue] = rec;
      added++;
    }
  }

  store.latest = {
    issue,
    nextissue: String(infoData.nextissue || ''),
    time: infoData.time || '',
    next: infoData.next || '',
    count: Number(infoData.count || 0),
    t: Number(infoData.t || 0),
    server_now: siteTimeInfo(),
    syncedAt: Date.now(),
  };
  if (added > 0) save();
  return added;
}

async function doSyncDate(date) {
  let total = 0;
  let page = 1;
  const limit = 361;
  for (let guard = 0; guard < 6; guard++) {
    const data = await drawPage(page, limit, date);
    const list = data.list || [];
    total += mergeList(list);
    const count = Number(data.count || 0);
    if (count > 0 && page * limit >= count) break;
    if (list.length < limit) break;
    page++;
  }
  return total;
}

function prune() {
  pruneDays(KEEP_DAYS);
}

/** 保留最近 days 天的开奖（白天按 date 字符串比较） */
function pruneDays(days) {
  const d = Math.max(1, Math.min(365, parseInt(days, 10) || KEEP_DAYS));
  const cut = dayStr(-d);
  for (const issue of Object.keys(store.draws)) {
    if (store.draws[issue].time.slice(0, 10) < cut) delete store.draws[issue];
  }
}

function syncRecent(info) {
  return enqueue(async () => doSyncRecent(info));
}

function syncDate(date) {
  return enqueue(async () => {
    const n = await doSyncDate(date);
    save();
    return n;
  });
}

function backfill(days = 2) {
  return enqueue(async () => {
    const t0 = Date.now();
    let added = 0;
    added += await doSyncDate(dayStr(0));
    for (let i = 1; i <= days; i++) {
      added += await doSyncDate(dayStr(-i));
      await new Promise((r) => setTimeout(r, 120));
    }
    try { added += await doSyncRecent(); } catch (e) { /* 列表已够用 */ }
    prune();
    save();
    return { added, total: recordCount(), elapsed: ((Date.now() - t0) / 1000).toFixed(2), days: days + 1 };
  });
}

/* ---------------- 查询 ---------------- */
function sortedDraws() {
  const list = Object.values(store.draws);
  list.sort((a, b) => parseTime(b.time) - parseTime(a.time) || (b.issue > a.issue ? 1 : -1));
  return list;
}

function todayDraws(list) {
  const today = dayStr(0);
  const out = [];
  for (const d of list) {
    if (d.time.slice(0, 10) === today) out.push(d);
    else if (out.length) break;
  }
  return out;
}

function lastSyncStr() {
  const s = store;
  const fromLatest = s.latest && s.latest.syncedAt ? s.latest.syncedAt : 0;
  const ts = Math.max(fromLatest, (s.updated || 0) * 1000);
  if (!ts) return null;
  return new Date(ts).toLocaleString('sv-SE').replace('T', ' ');
}

module.exports = {
  load, save, getStore, recordCount, normalizeDraw,
  syncRecent, syncDate, backfill, prune, pruneDays, sortedDraws, todayDraws,
  nowStr, dayStr, parseTime, lastSyncStr,
};
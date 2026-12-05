'use strict';
/**
 * 后台管理聚合服务：概览、数据库、服务器、备份、同步
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const appDb = require('./appDb');
const auth = require('./auth');
const settings = require('./settings');
const market = require('./market');
const store = require('./store');
const predictionLog = require('./predictionLog');
const rhythmLog = require('./rhythmLog');
const schemeLog = require('./schemeLog');
const shadowLab = require('./shadowLab');
const fusionLab = require('./fusionLab');

const DATA_DIR = path.join(__dirname, '..', 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const DRAW_FILE = path.join(DATA_DIR, 'draws.json');
const FORMULA_FILE = path.join(DATA_DIR, 'formulas.json');

function fileSize(p) {
  try { return fs.statSync(p).size; } catch (e) { return 0; }
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function dirSize(dir) {
  let total = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile()) total += fileSize(p);
      else if (e.isDirectory()) total += dirSize(p);
    }
  } catch (e) { /* ignore */ }
  return total;
}

/* ---------------- 概览 ---------------- */
function overview() {
  const db = appDb.getDb();
  const predStats = predictionLog.adminStats();
  const rhythmStats = rhythmLog.adminStats();
  const audit = db.prepare('SELECT * FROM audit ORDER BY at DESC LIMIT 12').all();
  return {
    ok: true,
    market: market.state(),
    users: auth.userStats(),
    codes: auth.codeStats(),
    predictions: predStats,
    rhythm: rhythmStats,
    draws: {
      total: store.recordCount(),
      today: store.todayDraws(store.sortedDraws()).length,
      lastSync: store.lastSyncStr(),
      coverage: (() => {
        const all = store.sortedDraws();
        if (!all.length) return { days: 0, from: null, to: null };
        const days = new Set(all.map((d) => d.time.slice(0, 10)));
        return { days: days.size, from: all[all.length - 1].time, to: all[0].time };
      })(),
    },
    storage: {
      appDb: appDb.dbSize(),
      drawDb: predictionLog.dbSize(),
      drawsJson: fileSize(DRAW_FILE),
      formulasJson: fileSize(FORMULA_FILE),
      total: dirSize(DATA_DIR),
    },
    server: {
      uptime: Math.round(process.uptime()),
      startedAt: Date.now() - Math.round(process.uptime() * 1000),
      node: process.version,
      memoryRss: process.memoryUsage().rss,
    },
    settings: settings.payload().settings,
    audit: audit.map((a) => ({
      at: a.at, actor: a.actor, action: a.action, target: a.target, detail: a.detail, ip: a.ip,
    })),
    now: Date.now(),
  };
}

/* ---------------- 预测日志 ---------------- */
function predictions(q) {
  const r = predictionLog.adminPage(q);
  return Object.assign({ ok: true }, r);
}

function clearPredictions(payload, actor, req) {
  const marketKey = String(payload.market || 'all');
  if (payload.confirm !== 'CLEAR') throw new Error('请二次确认（确认口令：CLEAR）');
  const n = predictionLog.clearLogs(marketKey === 'all' ? '' : marketKey);
  auth.audit(actor, 'predictions.clear', marketKey, '清理 ' + n + ' 条', req);
  return { ok: true, cleared: n };
}

/* ---------------- 节奏独立账本 __rhythm ---------------- */
function rhythm(q) {
  const r = rhythmLog.adminPage(q);
  return Object.assign({ ok: true }, r);
}

function clearRhythm(payload, actor, req) {
  const marketKey = String(payload.market || 'all');
  if (payload.confirm !== 'CLEAR') throw new Error('请二次确认（确认口令：CLEAR）');
  const n = rhythmLog.clearLogs(marketKey === 'all' ? '' : marketKey);
  auth.audit(actor, 'rhythm.clear', marketKey, '清理 ' + n + ' 条', req);
  return { ok: true, cleared: n };
}

/* ---------------- 方案卡账本 scheme_log ---------------- */
function clearScheme(payload, actor, req) {
  const marketKey = String(payload.market || 'all');
  if (payload.confirm !== 'CLEAR') throw new Error('请二次确认（确认口令：CLEAR）');
  const n = schemeLog.clearLogs(marketKey === 'all' ? '' : marketKey);
  auth.audit(actor, 'scheme.clear', marketKey, '清理 ' + n + ' 条', req);
  return { ok: true, cleared: n };
}

/* ---------------- 影子实验室 ---------------- */
function clearShadow(payload, actor, req) {
  const track = String(payload.track || 'all');
  if (payload.confirm !== 'CLEAR') throw new Error('请二次确认（确认口令：CLEAR）');
  const n = shadowLab.clearLogs(track === 'all' ? '' : track);
  auth.audit(actor, 'shadow.clear', track, '清理 ' + n + ' 条', req);
  return { ok: true, cleared: n };
}

/* ---------------- 全源融合账本 fusion_log ---------------- */
function clearFusion(payload, actor, req) {
  if (!payload || payload.confirm !== 'CLEAR') throw new Error('请二次确认（确认口令：CLEAR）');
  const n = fusionLab.clearLogs();
  auth.audit(actor, 'fusion.clear', 'fusion', '清理 ' + n + ' 条', req);
  return { ok: true, cleared: n };
}

/* ---------------- 数据库 ---------------- */
function dbInfo() {
  const app = appDb.getDb();
  const count = (sql) => { try { return Number(app.prepare(sql).get().n) || 0; } catch (e) { return 0; } };
  const appTables = [
    { key: 'users', name: 'users', label: '用户', rows: count('SELECT COUNT(*) AS n FROM users'), action: '清理', hint: '仅保留当前登录的管理员账号，其余用户与其会话一并删除' },
    { key: 'sessions', name: 'sessions', label: '登录会话', rows: count('SELECT COUNT(*) AS n FROM sessions'), action: '清理', hint: '保留当前登录会话，其他设备/账号全部退出登录' },
    { key: 'codes', name: 'codes', label: '授权码', rows: count('SELECT COUNT(*) AS n FROM codes'), action: '清理', hint: '删除全部授权码；已注册用户不受影响' },
    { key: 'audit', name: 'audit', label: '审计日志', rows: count('SELECT COUNT(*) AS n FROM audit'), action: '清理', hint: '清空历史审计；本次清理操作会保留一条记录' },
    { key: 'settings', name: 'settings', label: '平台设置', rows: count('SELECT COUNT(*) AS n FROM settings'), action: '重置', hint: '删除全部设置项，恢复为系统默认值' },
  ];
  const predStats = predictionLog.adminStats();
  const streakRows = predictionLog.streakCount();
  const files = [
    { name: 'data/app.db', label: '平台数据库（用户/授权码/设置）', exists: fs.existsSync(appDb.DB_FILE), size: appDb.dbSize() },
    { name: 'data/predictions.db', label: '预测记录账本', exists: fs.existsSync(predictionLog.DATA_FILE), size: predictionLog.dbSize() },
    { name: 'data/draws.json', label: '开奖数据仓库', exists: fs.existsSync(DRAW_FILE), size: fileSize(DRAW_FILE) },
    { name: 'data/formulas.json', label: '算法缓存', exists: fs.existsSync(FORMULA_FILE), size: fileSize(FORMULA_FILE) },
  ];
  return {
    ok: true,
    appTables,
    predictionTables: [
      { key: 'predictions', name: 'predictions', label: '预测记录', rows: predStats.total, action: '清空', hint: '删除全部玩法的赛前预测记录，并重置最高连中/连错' },
      { name: 'predictions · 待开奖', label: '待复核', rows: predStats.pending, protected: true, hint: '未开奖记录随预测记录一起清理' },
      { name: 'streaks', label: '最高连中/连错', rows: streakRows, protected: true, hint: '由预测记录自动计算，清空预测时一并重置' },
    ],
    predictionStats: predStats,
    files,
    backups: listBackups(),
    dataDir: DATA_DIR,
  };
}

/**
 * 单表清理：后台数据库管理里每张表单独清空。
 * 危险表做保护：用户表保留当前登录管理员，会话表保留当前会话；
 * 设置表清空后回到默认值；审计表清空后会补记本次操作。
 */
function clearTable(payload, actor, req) {
  if (String(payload.confirm || '') !== 'CLEAR') {
    throw new Error('请二次确认（确认口令：CLEAR）');
  }
  const table = String(payload.table || '').trim();
  const app = appDb.getDb();
  let cleared = 0;
  let note = '';

  switch (table) {
    case 'users': {
      if (actor) {
        cleared = Number(app.prepare('DELETE FROM users WHERE username <> ?').run(actor).changes) || 0;
        note = '已保留当前登录管理员 ' + actor;
      } else {
        cleared = Number(app.prepare("DELETE FROM users WHERE role <> 'admin'").run().changes) || 0;
        note = '已保留管理员账号';
      }
      app.prepare('DELETE FROM sessions WHERE user_id NOT IN (SELECT id FROM users)').run();
      break;
    }
    case 'sessions': {
      const token = auth.sessionTokenOf(req);
      if (token) {
        const hash = crypto.createHash('sha256').update(token).digest('hex');
        cleared = Number(app.prepare('DELETE FROM sessions WHERE token_hash <> ?').run(hash).changes) || 0;
        note = '已保留当前登录会话';
      } else {
        cleared = Number(app.prepare('DELETE FROM sessions').run().changes) || 0;
      }
      break;
    }
    case 'codes': {
      cleared = Number(app.prepare('DELETE FROM codes').run().changes) || 0;
      note = '已注册用户不受影响';
      break;
    }
    case 'audit': {
      cleared = Number(app.prepare('DELETE FROM audit').run().changes) || 0;
      note = '本次清理会保留一条审计记录';
      break;
    }
    case 'settings': {
      cleared = Number(app.prepare('DELETE FROM settings').run().changes) || 0;
      settings.invalidate();
      note = '设置已恢复为系统默认值';
      break;
    }
    case 'predictions': {
      cleared = predictionLog.clearLogs('');
      note = '预测记录与最高连中/连错已重置';
      break;
    }
    default:
      throw new Error('不支持清理该数据表：' + (table || '未指定'));
  }

  try { app.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch (e) { /* ignore */ }
  auth.audit(actor, 'db.clear_table', table, '清理 ' + cleared + ' 条' + (note ? ' · ' + note : ''), req);
  return { ok: true, table, cleared, note };
}

function listBackups() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) return [];
    const out = [];
    for (const name of fs.readdirSync(BACKUP_DIR)) {
      const full = path.join(BACKUP_DIR, name);
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (st.isDirectory()) {
        let size = 0;
        try {
          for (const f of fs.readdirSync(full)) size += fileSize(path.join(full, f));
        } catch (e) { /* ignore */ }
        out.push({ name, size, at: st.mtimeMs });
      } else if (/\.(tar\.gz|zip|json|db)$/.test(name)) {
        out.push({ name, size: st.size, at: st.mtimeMs });
      }
    }
    return out.sort((a, b) => b.at - a.at).slice(0, 30);
  } catch (e) { return []; }
}

/** 备份：将 data 下的核心文件复制到 data/backups/时间戳/ */
function backup(actor, req) {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  try { predictionLog.save(); } catch (e) { /* ignore */ }
  try { appDb.getDb().exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
  const stamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dir = path.join(BACKUP_DIR, 'snap-' + stamp);
  fs.mkdirSync(dir, { recursive: true });
  const copied = [];
  for (const f of [appDb.DB_FILE, predictionLog.DATA_FILE, DRAW_FILE, FORMULA_FILE]) {
    if (fs.existsSync(f)) {
      const dest = path.join(dir, path.basename(f));
      fs.copyFileSync(f, dest);
      copied.push({ name: path.basename(f), size: fileSize(dest) });
    }
  }
  auth.audit(actor, 'db.backup', 'data', path.basename(dir), req);
  return { ok: true, dir: path.basename(dir), files: copied, size: dirSize(dir) };
}

function vacuum(actor, req) {
  let app = 0;
  let pred = 0;
  try { app = appDb.vacuum(); } catch (e) { /* ignore */ }
  try { pred = predictionLog.vacuum(); } catch (e) { /* ignore */ }
  auth.audit(actor, 'db.vacuum', 'data', 'app=' + app + ',pred=' + pred, req);
  return { ok: true, appDb: app, predictionDb: pred };
}

function pruneDraws(days, actor, req) {
  const d = Math.max(1, Math.min(365, parseInt(days, 10) || 40));
  const before = store.recordCount();
  store.pruneDays(d);
  store.save();
  const after = store.recordCount();
  auth.audit(actor, 'db.prune', 'draws', '保留 ' + d + ' 天，删除 ' + (before - after) + ' 条', req);
  return { ok: true, before, after, removed: before - after, days: d };
}

/* ---------------- 同步 ---------------- */
function runSync(payload, actor, req) {
  const st = market.state();
  if (st.closed) {
    throw new Error('当前处于休市窗口（' + st.start + '–' + st.end + '），已停止上游拉取；如需采集请等待 ' + st.end + ' 后自动恢复，或先在平台设置中调整休市窗口');
  }
  const days = Math.min(30, Math.max(0, parseInt(payload.days || '0', 10) || 0));
  const t0 = Date.now();
  if (days > 0) {
    return store.backfill(days).then((r) => {
      auth.audit(actor, 'sync.backfill', 'draws', '回补 ' + days + ' 天，新增 ' + r.added, req);
      return {
        ok: true, days, added: r.added, total: r.total,
        elapsed: ((Date.now() - t0) / 1000).toFixed(2), market: st,
      };
    });
  }
  return (async () => {
    let added = 0;
    added += await store.syncRecent();
    added += await store.syncDate(store.dayStr(0));
    auth.audit(actor, 'sync.recent', 'draws', '新增 ' + added, req);
    return {
      ok: true, days: 0, added, total: store.recordCount(),
      elapsed: ((Date.now() - t0) / 1000).toFixed(2), market: st,
    };
  })();
}

/* ---------------- 服务器 ---------------- */
function diskInfo() {
  try {
    const s = fs.statfsSync ? fs.statfsSync(DATA_DIR) : null;
    if (!s) return null;
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return {
      path: DATA_DIR,
      total, free, used: total - free,
      totalText: fmtBytes(total), freeText: fmtBytes(free), usedText: fmtBytes(total - free),
      usedPct: total ? Math.round(((total - free) / total) * 100) : 0,
    };
  } catch (e) { return null; }
}

function serverInfo() {
  const mem = process.memoryUsage();
  const cpus = os.cpus();
  return {
    ok: true,
    host: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: process.arch,
    node: process.version,
    pid: process.pid,
    cwd: process.cwd(),
    timezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return 'UTC+8'; } })(),
    startedAt: Date.now() - Math.round(process.uptime() * 1000),
    uptime: Math.round(process.uptime()),
    cpu: {
      model: cpus[0] ? cpus[0].model : '—',
      cores: cpus.length,
      load1: os.loadavg()[0],
      load5: os.loadavg()[1],
      load15: os.loadavg()[2],
    },
    memory: {
      rss: mem.rss, heapTotal: mem.heapTotal, heapUsed: mem.heapUsed, external: mem.external,
      sysTotal: os.totalmem(), sysFree: os.freemem(),
      rssText: fmtBytes(mem.rss), sysTotalText: fmtBytes(os.totalmem()), sysFreeText: fmtBytes(os.freemem()),
    },
    disk: diskInfo(),
    data: {
      dir: DATA_DIR,
      size: dirSize(DATA_DIR),
      sizeText: fmtBytes(dirSize(DATA_DIR)),
      backups: listBackups().length,
    },
    service: {
      drawSync: settings.get('draw_sync_enabled'),
      drawInterval: settings.get('draw_sync_interval'),
      formulaSync: settings.get('formula_sync_enabled'),
      formulaInterval: settings.get('formula_refresh_interval'),
      requireLogin: settings.get('require_login'),
      maintenance: settings.get('maintenance'),
      market: market.state(),
    },
  };
}

module.exports = {
  overview, predictions, clearPredictions, rhythm, clearRhythm, clearScheme, clearShadow, clearFusion, dbInfo, clearTable, backup, vacuum, pruneDraws,
  runSync, serverInfo, listBackups, fmtBytes,
};
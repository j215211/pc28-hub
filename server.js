'use strict';
/**
 * 52·开奖数据中枢 —— Node.js 后端
 *   数据采集：52开奖网（keno28）公开接口
 *   能力：实时采集 / 历史回补 / 统计分析 API / CSV 导出 / 静态页面
 *   平台：账号登录 · 授权码注册 · 后台管理 · 休市窗口
 *   零第三方依赖（Node >= 22.13，使用内置 node:sqlite；Node 16 不支持）
 *
 * 用法：
 *   npm start                     启动（默认 http://localhost:3000）
 *   PORT=8080 node server.js      指定端口
 *   node server.js --backfill=14  回补 14 天并启动
 *   node server.js --sync-only    仅同步一次后退出
 */
const NODE_VER = process.versions.node.split('.').map(Number);
// node:sqlite 免 flag 的最低版本：22.13+ / 23.4+ / 24+
const SQLITE_READY = NODE_VER[0] >= 24 ||
  (NODE_VER[0] === 22 && NODE_VER[1] >= 13) ||
  (NODE_VER[0] === 23 && NODE_VER[1] >= 4);
if (!SQLITE_READY) {
  console.error('');
  console.error('  [启动失败] 当前 Node.js 版本：' + process.versions.node);
  console.error('  本项目使用内置 node:sqlite，需要 Node.js >= 22.13（推荐 24 LTS）。');
  console.error('  宝塔内置 Node 16 无法运行，请安装独立 Node 22/24 后再启动：');
  console.error('  CentOS 7（glibc 2.17）可用 unofficial glibc-217 版本：');
  console.error('  https://unofficial-builds.nodejs.org/download/release/v22.23.5/');
  console.error('');
  process.exit(1);
}

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const upstream = require('./lib/upstream');
const store = require('./lib/store');
const analyze = require('./lib/analyze');
const formulas = require('./lib/formulaService');
const predictionLog = require('./lib/predictionLog');
const rhythmLog = require('./lib/rhythmLog');
const fusionLab = require('./lib/fusionLab');
const simBet = require('./lib/simBet');
const settings = require('./lib/settings');
const market = require('./lib/market');
const auth = require('./lib/auth');
const admin = require('./lib/adminService');
const alerts = require('./lib/alerts');
const mailer = require('./lib/mailer');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const LOTTERY_ID = upstream.LOTTERY_ID;

/* ---------------- 数据装配 ---------------- */
function coverageInfo(draws) {
  if (!draws.length) return { from: null, to: null, days: 0, total: 0 };
  const days = new Set(draws.map((d) => d.time.slice(0, 10)));
  return {
    from: draws[draws.length - 1].time,
    to: draws[0].time,
    days: days.size,
    total: draws.length,
  };
}

function siteMeta() {
  const s = settings.all();
  return {
    name: s.site_name,
    sub: s.site_sub,
    notice: s.notice,
    noticeEnabled: !!s.notice_enabled,
    requireLogin: !!s.require_login,
    maintain: !!s.maintenance,
    maintainMsg: s.maintenance_msg,
  };
}

function publicSettings() {
  const s = settings.all();
  return {
    drawSyncEnabled: !!s.draw_sync_enabled,
    drawSyncInterval: s.draw_sync_interval,
    drawScratch: !!s.draw_scratch_enabled,
    formulaSyncEnabled: !!s.formula_sync_enabled,
    formulaRefreshInterval: s.formula_refresh_interval,
    marketCloseEnabled: !!s.market_close_enabled,
    marketCloseStart: s.market_close_start,
    marketCloseEnd: s.market_close_end,
    // 大屏卡片显隐开关：前端每轮概览按此动态布局
    cards: {
      builtin: !!s.card_builtin,
      projection: !!s.card_projection,
      trend: !!s.card_trend,
      structure: !!s.card_structure,
      distribution: !!s.card_distribution,
      digit: !!s.card_digit,
      hour: !!s.card_hour,
      formula_detail: !!s.card_formula_detail,
      draw_history: !!s.card_draw_history,
    },
  };
}

function overviewPayload() {
  const all = store.sortedDraws();
  const tDraws = store.todayDraws(all);
  const s = store.getStore();

  const stats = {
    today: analyze.analyzeWindow(tDraws),
    w50: analyze.analyzeWindow(analyze.windowDraws(all, 50)),
    w100: analyze.analyzeWindow(analyze.windowDraws(all, 100)),
    w500: analyze.analyzeWindow(analyze.windowDraws(all, 500)),
    all: analyze.analyzeWindow(all),
  };
  const w500 = analyze.windowDraws(all, 500);

  return {
    ok: true,
    meta: {
      lottery: {
        id: LOTTERY_ID,
        name: s.name || '加拿大PC28',
        code: 'keno28',
        interval: '210s',
        rule: '和值 ≥14 为大，≤13 为小；单双按和值奇偶判定',
      },
      site: siteMeta(),
      market: market.state(),
      settings: publicSettings(),
      latestInfo: s.latest,
      serverTime: store.nowStr(),
      serverTs: Date.now(),
      lastSync: store.lastSyncStr(),
      coverage: coverageInfo(all),
      source: '52开奖网 · keno28 公开数据接口',
    },
    latest: all[0] || null,
    recent: all.slice(0, 16),
    stats,
    charts: {
      trend: analyze.trendSeries(all, 120),
      sumDist: stats.w500.sumDist,
      digitFreq: stats.w500.digitFreq,
      digitOmit: stats.w500.digitOmit,
      combo: stats.w500.combo,
      shape: stats.w500.shape,
      hour: analyze.hourProfile(w500),
    },
    compare: analyze.dayCompare(all, store.dayStr(0), store.dayStr(-1)),
  };
}

function historyPayload(q) {
  const all = store.sortedDraws();
  const page = Math.max(1, parseInt(q.get('page') || '1', 10) || 1);
  const limit = Math.min(100, Math.max(10, parseInt(q.get('limit') || '20', 10) || 20));
  const kw = (q.get('q') || '').trim();
  const size = q.get('size') || 'all';
  const parity = q.get('parity') || 'all';
  const combo = q.get('combo') || 'all';
  const date = (q.get('date') || '').trim();

  const rows = all.filter((d) => {
    if (kw && d.issue.indexOf(kw) === -1) return false;
    if (size === 'big' && !d.big) return false;
    if (size === 'small' && d.big) return false;
    if (parity === 'odd' && !d.odd) return false;
    if (parity === 'even' && d.odd) return false;
    if (combo !== 'all' && d.combo !== combo) return false;
    if (date && d.time.slice(0, 10) !== date) return false;
    return true;
  });

  const agg = analyze.analyzeWindow(rows);
  return {
    ok: true,
    page,
    limit,
    total: rows.length,
    pages: Math.max(1, Math.ceil(rows.length / limit)),
    rows: rows.slice((page - 1) * limit, page * limit),
    agg: { count: agg.count, bigPct: agg.bigPct, oddPct: agg.oddPct, avgSum: agg.avgSum },
    serverTime: store.nowStr(),
  };
}

let lastKick = 0;
function kickSync() {
  if (market.isClosed()) return;
  if (!settings.get('draw_sync_enabled')) return;
  const now = Date.now();
  if (now - lastKick < 8000) return;
  lastKick = now;
  store.syncRecent().catch((e) => console.error('[sync] ' + e.message));
}

function livePayload() {
  const s = store.getStore();
  const latest = store.sortedDraws()[0] || null;
  const info = s.latest || {};
  const total = store.recordCount();
  const mst = market.state();

  // 到达开奖时间但数据尚未刷新 → 后台补抓（休市窗口内不拉取）
  const nextTs = store.parseTime(info.next);
  if (!mst.closed && nextTs && Date.now() > nextTs + 3000) kickSync();

  const today = store.dayStr(0);
  let todayCount = 0;
  const draws = store.sortedDraws();
  for (const d of draws) {
    if (d.time.slice(0, 10) === today) todayCount++;
    else break;
  }

  return {
    ok: true,
    latest,
    latestIssue: latest ? latest.issue : null,
    nextissue: info.nextissue || null,
    nextTime: info.next || null,
    issueTime: info.time || null,
    todayCount,
    total,
    market: mst,
    serverTime: store.nowStr(),
    serverTs: Date.now(),
  };
}

function csvExport(q) {
  const all = store.sortedDraws();
  const kw = (q.get('q') || '').trim();
  const size = q.get('size') || 'all';
  const parity = q.get('parity') || 'all';
  const start = q.get('start') || '';
  const end = q.get('end') || '';

  const esc = (v) => {
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = ['期号,开奖时间,号码,和值,大小,单双,组合,形态,尾数'];
  for (const d of all) {
    const day = d.time.slice(0, 10);
    if (start && day < start) continue;
    if (end && day > end) continue;
    if (kw && d.issue.indexOf(kw) === -1) continue;
    if (size === 'big' && !d.big) continue;
    if (size === 'small' && d.big) continue;
    if (parity === 'odd' && !d.odd) continue;
    if (parity === 'even' && d.odd) continue;
    lines.push([
      d.issue, d.time, d.num.join(','), d.sum,
      d.big ? '大' : '小', d.odd ? '单' : '双',
      d.combo, d.shape, d.tail,
    ].map(esc).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

/* ---------------- HTTP 基础 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
}

function sendJSON(res, code, data, extra) {
  const body = JSON.stringify(data);
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  }, extra || {});
  res.writeHead(code, headers);
  res.end(body);
}

function redirect(res, to, cookie) {
  const headers = { Location: to, 'Cache-Control': 'no-store' };
  if (cookie) headers['Set-Cookie'] = cookie;
  res.writeHead(302, headers);
  res.end();
}

function safeNext(n) {
  const s = String(n || '');
  return s.charAt(0) === '/' && s.charAt(1) !== '/' ? s : '/';
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求数据格式错误')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = decodeURIComponent(rel.split('?')[0]);
  const filePath = path.normalize(path.join(ROOT, rel));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403); return res.end('Forbidden');
  }

  const base = path.basename(filePath);
  if (base.startsWith('.') || base.endsWith('.log') || rel.startsWith('/data/') || rel.startsWith('/lib/') ||
      base === 'server.js' || base === 'package.json') {
    res.writeHead(404); return res.end('Not found');
  }

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(filePath).toLowerCase();
    const isAsset = rel.startsWith('/assets/');
    securityHeaders(res);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': isAsset ? 'public, max-age=300' : 'no-cache',
      'Content-Length': st.size,
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ---------------- 鉴权接口 ---------------- */
async function handleAuth(req, res, p, u) {
  const method = req.method;

  if (p === '/api/status' && method === 'GET') {
    const user = auth.userFromReq(req);
    const s = settings.all();
    return sendJSON(res, 200, {
      ok: true,
      site: '52开奖数据中枢',
      siteName: s.site_name,
      siteSub: s.site_sub,
      notice: s.notice,
      noticeEnabled: !!s.notice_enabled,
      hasUsers: auth.countUsers() > 0,
      requireLogin: !!s.require_login,
      allowRegister: !!s.allow_register,
      maintenance: !!s.maintenance,
      maintenanceMsg: s.maintenance_msg,
      market: market.state(),
      draws: { total: store.recordCount(), lastSync: store.lastSyncStr() },
      users: auth.countUsers(),
      user: auth.publicUser(user),
    });
  }

  if (p === '/api/auth/setup' && method === 'POST') {
    const body = await readBody(req);
    const u2 = auth.setupAdmin(body.username, body.password, req);
    const sess = auth.login(body.username, body.password, req);
    return sendJSON(res, 200, {
      ok: true, user: sess.user, msg: '管理员已创建',
    }, { 'Set-Cookie': sess.cookie });
  }

  if (p === '/api/auth/login' && method === 'POST') {
    const body = await readBody(req);
    const r = auth.login(body.username, body.password, req);
    return sendJSON(res, 200, { ok: true, user: r.user, expiresAt: r.expiresAt }, { 'Set-Cookie': r.cookie });
  }

  if (p === '/api/auth/logout' && method === 'POST') {
    const r = auth.logout(req);
    return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': r.cookie });
  }

  if (p === '/api/auth/register' && method === 'POST') {
    if (!settings.get('allow_register')) return sendJSON(res, 403, { ok: false, msg: '当前未开放注册，请联系管理员获取授权码' });
    const body = await readBody(req);
    const u2 = auth.register(body, req);
    return sendJSON(res, 200, { ok: true, user: u2, msg: '注册成功，请登录' });
  }

  if (p === '/api/auth/me' && method === 'GET') {
    const user = auth.userFromReq(req);
    return sendJSON(res, 200, {
      ok: true, user: auth.publicUser(user),
      permissions: user ? { admin: user.role === 'admin' } : { admin: false },
    });
  }

  if (p === '/api/auth/password' && method === 'POST') {
    const user = auth.userFromReq(req);
    if (!user) return sendJSON(res, 401, { ok: false, msg: '请先登录' });
    const body = await readBody(req);
    if (!auth.verifyPassword(body.oldPassword, user.pass_hash)) return sendJSON(res, 400, { ok: false, msg: '原密码不正确' });
    const s = String(body.newPassword || '');
    if (s.length < 6 || s.length > 64) return sendJSON(res, 400, { ok: false, msg: '新密码长度需为 6–64 位' });
    const appDb = require('./lib/appDb');
    appDb.getDb().prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(auth.hashPassword(s), user.id);
    auth.audit(user.username, 'auth.password', 'user:' + user.id, '修改本人密码', req);
    return sendJSON(res, 200, { ok: true, msg: '密码已更新' });
  }

  return sendJSON(res, 404, { ok: false, msg: 'unknown auth action' });
}

/* ---------------- 管理接口 ---------------- */
function adminUserOf(req) {
  const u = auth.userFromReq(req);
  return u && u.role === 'admin' ? u : null;
}

async function handleAdmin(req, res, p, u) {
  const user = adminUserOf(req);
  if (!user) return sendJSON(res, 403, { ok: false, msg: '需要管理员权限' });
  const actor = user.username;
  const q = u.searchParams;
  const method = req.method;

  if (p === '/api/admin/overview' && method === 'GET') {
    return sendJSON(res, 200, admin.overview());
  }
  if (p === '/api/admin/users' && method === 'GET') {
    return sendJSON(res, 200, Object.assign({ ok: true }, auth.listUsers({
      q: q.get('q') || '', status: q.get('status') || 'all', role: q.get('role') || 'all',
      page: q.get('page'), limit: q.get('limit'),
    })));
  }
  if (p === '/api/admin/user' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, user: auth.userDetail(q.get('id')) });
  }
  if (p === '/api/admin/user/create' && method === 'POST') {
    const body = await readBody(req);
    return sendJSON(res, 200, { ok: true, user: auth.createUserByAdmin(body, actor, req) });
  }
  if (p === '/api/admin/user/update' && method === 'POST') {
    const body = await readBody(req);
    return sendJSON(res, 200, { ok: true, user: auth.updateUser(body.id, body.patch || body, actor, user.id, req) });
  }
  if (p === '/api/admin/user/password' && method === 'POST') {
    const body = await readBody(req);
    auth.resetPassword(body.id, body.password, actor, req);
    return sendJSON(res, 200, { ok: true, msg: '密码已重置，该用户需重新登录' });
  }
  if (p === '/api/admin/user/delete' && method === 'POST') {
    const body = await readBody(req);
    auth.deleteUser(body.id, actor, user.id, req);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/admin/codes' && method === 'GET') {
    return sendJSON(res, 200, Object.assign({ ok: true }, auth.listCodes({
      q: q.get('q') || '', status: q.get('status') || 'all', page: q.get('page'), limit: q.get('limit'),
    })));
  }
  if (p === '/api/admin/codes/create' && method === 'POST') {
    const body = await readBody(req);
    const codes = auth.createCodes(body, actor, req);
    return sendJSON(res, 200, { ok: true, codes, msg: '已生成 ' + codes.length + ' 个授权码' });
  }
  if (p === '/api/admin/codes/update' && method === 'POST') {
    const body = await readBody(req);
    auth.updateCode(body.id, body.patch || body, actor, req);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/admin/codes/delete' && method === 'POST') {
    const body = await readBody(req);
    auth.deleteCode(body.id, actor, req);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/admin/predictions' && method === 'GET') {
    return sendJSON(res, 200, admin.predictions({
      market: q.get('market') || 'all', result: q.get('result') || 'all',
      q: q.get('q') || '', page: q.get('page'), limit: q.get('limit'),
      group: q.get('group') || '',
    }));
  }
  if (p === '/api/admin/predictions/clear' && method === 'POST') {
    const body = await readBody(req);
    return sendJSON(res, 200, admin.clearPredictions(body, actor, req));
  }
  if (p === '/api/admin/rhythm' && method === 'GET') {
    return sendJSON(res, 200, admin.rhythm({
      market: q.get('market') || 'all', result: q.get('result') || 'all',
      q: q.get('q') || '', page: q.get('page'), limit: q.get('limit'),
    }));
  }
  if (p === '/api/admin/rhythm/clear' && method === 'POST') {
    const body = await readBody(req);
    const r = admin.clearRhythm(body, actor, req);
    formulas.resetRhythmCache();
    return sendJSON(res, 200, r);
  }
  if (p === '/api/admin/shadow/clear' && method === 'POST') {
    const body = await readBody(req);
    const r = admin.clearShadow(body, actor, req);
    formulas.resetRhythmCache();
    return sendJSON(res, 200, r);
  }
  if (p === '/api/admin/shadow/fusion/clear' && method === 'POST') {
    const body = await readBody(req);
    const r = admin.clearFusion(body, actor, req);
    formulas.resetRhythmCache();
    return sendJSON(res, 200, r);
  }
  if (p === '/api/admin/scheme/clear' && method === 'POST') {
    const body = await readBody(req);
    const r = admin.clearScheme(body, actor, req);
    return sendJSON(res, 200, r);
  }
  if (p === '/api/admin/builtin' && method === 'GET') {
    return sendJSON(res, 200, formulas.builtinAdmin({
      limit: q.get('limit'), offset: q.get('offset'),
    }));
  }
  if (p === '/api/admin/builtin/clear' && method === 'POST') {
    const body = await readBody(req);
    if (String(body.confirm || '') !== 'CLEAR') throw new Error('请二次确认（确认口令：CLEAR）');
    const n = formulas.clearBuiltin();
    auth.audit(actor, 'builtin.clear', 'builtin', '清理 ' + n + ' 条', req);
    return sendJSON(res, 200, { ok: true, cleared: n });
  }
  if (p === '/api/admin/builtin/projection/clear' && method === 'POST') {
    const body = await readBody(req);
    if (String(body.confirm || '') !== 'CLEAR') throw new Error('请二次确认（确认口令：CLEAR）');
    const n = formulas.clearProjections();
    auth.audit(actor, 'projection.clear', 'projection', '清理 ' + n + ' 条推演', req);
    return sendJSON(res, 200, { ok: true, cleared: n });
  }
  if (p === '/api/admin/settings' && method === 'GET') {
    const pl = settings.payload();
    pl.mailTemplateDefault = mailer.DEFAULT_TEMPLATE;
    try { pl.algos = formulas.algoCatalog(); } catch (e) { pl.algos = null; }
    try {
      pl.sim = {
        lanes: simBet.laneCatalog(),
        stats: simBet.adminStats(),
        recent: simBet.adminRecent(12),
      };
    } catch (e) { pl.sim = null; }
    return sendJSON(res, 200, pl);
  }
  if (p === '/api/admin/settings' && method === 'POST') {
    const body = await readBody(req);
    const r = settings.update(body.settings || body, actor);
    return sendJSON(res, 200, Object.assign({ ok: true, msg: '设置已保存' }, r));
  }
  if (p === '/api/admin/sim' && method === 'GET') {
    return sendJSON(res, 200, {
      ok: true,
      stats: simBet.adminStats(),
      recent: simBet.adminRecent(20),
      summary: simBet.adminSummary(),
      lanes: simBet.laneCatalog(),
      config: simBet.config(),
    });
  }
  if (p === '/api/admin/sim/bets' && method === 'GET') {
    const session = parseInt(u.searchParams.get('session') || '0', 10) || 0;
    return sendJSON(res, 200, Object.assign({ ok: true }, simBet.historyBets({
      session, page: 1, limit: parseInt(u.searchParams.get('limit') || '50', 10) || 50,
    })));
  }
  if (p === '/api/admin/sim/clear' && method === 'POST') {
    const body = await readBody(req);
    if (!body || String(body.confirm || '').toUpperCase() !== 'CLEAR') {
      return sendJSON(res, 400, { ok: false, msg: '请输入 CLEAR 确认清空' });
    }
    const r = simBet.clearAll();
    auth.audit(actor, 'sim.clear', 'sim', '清空注单 ' + r.bets + ' 条 / 会话 ' + r.sessions + ' 条', req);
    return sendJSON(res, 200, Object.assign({ ok: true, msg: '模拟投注数据已清空' }, r));
  }
  if (p === '/api/admin/mail/status' && method === 'GET') {
    return sendJSON(res, 200, alerts.status());
  }
  if (p === '/api/admin/mail/preview' && method === 'POST') {
    const body = await readBody(req);
    return sendJSON(res, 200, alerts.preview(body.template));
  }
  if (p === '/api/admin/mail/test' && method === 'POST') {
    const body = await readBody(req);
    const r = await alerts.sendTest(String(body.to || '').trim());
    return sendJSON(res, 200, { ok: true, to: r.to, msg: '测试邮件已发送' });
  }
  if (p === '/api/admin/db' && method === 'GET') {
    return sendJSON(res, 200, admin.dbInfo());
  }
  if (p === '/api/admin/db/backup' && method === 'POST') {
    return sendJSON(res, 200, admin.backup(actor, req));
  }
  if (p === '/api/admin/db/vacuum' && method === 'POST') {
    return sendJSON(res, 200, admin.vacuum(actor, req));
  }
  if (p === '/api/admin/db/prune' && method === 'POST') {
    const body = await readBody(req);
    return sendJSON(res, 200, admin.pruneDraws(body.days, actor, req));
  }
  if (p === '/api/admin/db/table/clear' && method === 'POST') {
    const body = await readBody(req);
    return sendJSON(res, 200, admin.clearTable(body, actor, req));
  }
  if (p === '/api/admin/server' && method === 'GET') {
    return sendJSON(res, 200, admin.serverInfo());
  }
  if (p === '/api/admin/sync' && method === 'POST') {
    const body = await readBody(req);
    return sendJSON(res, 200, await admin.runSync(body, actor, req));
  }
  if (p === '/api/admin/formulas/refresh' && method === 'POST') {
    if (market.isClosed()) return sendJSON(res, 409, { ok: false, msg: '休市窗口内已停止上游拉取', market: market.state() });
    const pl = await formulas.refresh();
    auth.audit(actor, 'formulas.refresh', 'formulas', '', req);
    return sendJSON(res, 200, pl);
  }
  if (p === '/api/admin/audit' && method === 'GET') {
    return sendJSON(res, 200, Object.assign({ ok: true }, auth.listAudit({
      q: q.get('q') || '', page: q.get('page'), limit: q.get('limit'),
    })));
  }
  if (p === '/api/admin/export/predictions' && method === 'GET') {
    const mk = q.get('market') || 'all';
    const result = q.get('result') || 'all';
    const rows = [];
    let page = 1;
    for (; page <= 60; page++) {
      const r = predictionLog.adminPage({ market: mk, result, page, limit: 100 });
      rows.push.apply(rows, r.rows);
      if (page >= r.pages) break;
    }
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const head = ['玩法', '期号', '记录时间', '赛前预测', '一致度%', '开奖和值', '实际结果', '命中', '复核时间'];
    const lines = [head.join(',')];
    for (const r of rows) {
      lines.push([
        r.marketName, r.issue, r.at, r.pick, r.pct == null ? '' : r.pct,
        r.sum == null ? '' : r.sum, r.actual || '',
        r.hit == null ? '待开奖' : (r.hit ? '命中' : '未中'),
        r.settledAt ? new Date(r.settledAt + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) : '',
      ].map(esc).join(','));
    }
    const body = '\uFEFF' + lines.join('\r\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="predictions-' + Date.now() + '.csv"',
      'Cache-Control': 'no-store',
    });
    auth.audit(actor, 'predictions.export', mk, '导出 ' + rows.length + ' 条', req);
    return res.end(body);
  }

  return sendJSON(res, 404, { ok: false, msg: 'unknown admin action' });
}

/* ---------------- 路由 ---------------- */
async function route(req, res) {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = u.pathname;
  securityHeaders(res);

  const user = auth.userFromReq(req);
  const st = settings.all();

  /* ---- 鉴权 / 状态 ---- */
  if (p.startsWith('/api/auth/') || p === '/api/status') {
    try {
      return await handleAuth(req, res, p, u);
    } catch (e) {
      console.error('[auth] ' + e.message);
      return sendJSON(res, 400, { ok: false, msg: e.message });
    }
  }

  /* ---- 管理 ---- */
  if (p.startsWith('/api/admin/')) {
    try {
      return await handleAdmin(req, res, p, u);
    } catch (e) {
      console.error('[admin] ' + e.message);
      return sendJSON(res, 400, { ok: false, msg: e.message });
    }
  }

  /* ---- 公共 API ---- */
  if (p.startsWith('/api/')) {
    if (p !== '/api/health') {
      if (st.maintenance && !(user && user.role === 'admin')) {
        return sendJSON(res, 503, { ok: false, maintenance: true, msg: st.maintenance_msg || '系统维护中' });
      }
      if (st.require_login && !user) {
        return sendJSON(res, 401, { ok: false, needLogin: true, msg: '请先登录后查看数据' });
      }
    }

    const action = p.slice(5);
    try {
      switch (action) {
        case 'overview': {
          const mst = market.state();
          const canPull = !mst.closed && settings.get('draw_sync_enabled');
          if (store.recordCount() < 10 && canPull) {
            try { await store.backfill(2); } catch (e) { console.error('[bootstrap] ' + e.message); }
          } else if (canPull) {
            const iv = Math.max(60, Number(settings.get('draw_sync_interval')) * 2);
            if (Date.now() / 1000 - store.getStore().updated > iv) {
              try { await store.syncRecent(); } catch (e) { /* 使用缓存 */ }
            }
          }
          return sendJSON(res, 200, overviewPayload());
        }
        case 'history':
          return sendJSON(res, 200, historyPayload(u.searchParams));

        case 'live':
          return sendJSON(res, 200, livePayload());

        case 'formulas': {
          const mst = market.state();
          if (!mst.closed && settings.get('formula_sync_enabled')) {
            const latest = store.sortedDraws()[0];
            formulas.maybeRefresh(latest ? latest.issue : null);
          }
          const pl = formulas.payload();
          pl.market = mst;
          return sendJSON(res, 200, pl);
        }

        case 'formulas/sync': {
          const mst = market.state();
          if (mst.closed) {
            return sendJSON(res, 409, {
              ok: false, msg: '当前处于休市窗口（' + mst.start + '–' + mst.end + '），已停止上游拉取',
              market: mst,
            });
          }
          const pl = await formulas.refresh();
          const ahead = pl.markets && Object.keys(pl.markets).some((k) => {
            const s2 = pl.markets[k] && pl.markets[k].status;
            return s2 && s2.code === 'ahead';
          });
          if (ahead) kickSync();
          pl.market = market.state();
          return sendJSON(res, 200, pl);
        }

        case 'predictions':
          return sendJSON(res, 200, formulas.predictions(120));

        case 'builtin': {
          const lim = Math.max(6, Math.min(40, parseInt(u.searchParams.get('limit') || '10', 10) || 10));
          return sendJSON(res, 200, formulas.builtinPayload(lim));
        }

        case 'builtin/projection': {
          if (req.method === 'POST') {
            const body = await readBody(req);
            return sendJSON(res, 200, formulas.projectionPayload(body.horizon));
          }
          const hz = parseInt(u.searchParams.get('horizon') || '', 10) || 0;
          return sendJSON(res, 200, formulas.projectionPayload(hz || undefined));
        }

        case 'trends': {
          const mk = u.searchParams.get('market') === 'bs' ? 'bs' : 'oe';
          const limit = Math.max(5, Math.min(60, parseInt(u.searchParams.get('limit') || '30', 10) || 30));
          return sendJSON(res, 200, formulas.trends(mk, limit));
        }

        case 'rhythm':
          return sendJSON(res, 200, formulas.rhythmPayload());

        case 'rhythm/history': {
          const mk = u.searchParams.get('market') || 'oe';
          const pg = parseInt(u.searchParams.get('page') || '1', 10) || 1;
          const lim = parseInt(u.searchParams.get('limit') || '20', 10) || 20;
          return sendJSON(res, 200, formulas.rhythmHistory({
            market: mk, page: pg, limit: lim,
            result: u.searchParams.get('result') || '',
          }));
        }

        case 'scheme/history': {
          const mk = u.searchParams.get('market') === 'bs' ? 'bs' : 'oe';
          const pg = parseInt(u.searchParams.get('page') || '1', 10) || 1;
          const lim = parseInt(u.searchParams.get('limit') || '15', 10) || 15;
          return sendJSON(res, 200, formulas.schemeHistory({ market: mk, page: pg, limit: lim }));
        }

        case 'shadow':
          return sendJSON(res, 200, formulas.shadowPayload());

        case 'algo':
          return sendJSON(res, 200, formulas.algoPayload());

        case 'shadow/fusion':
          return sendJSON(res, 200, formulas.fusionPayload());

        case 'shadow/fusion/history': {
          const pg = parseInt(u.searchParams.get('page') || '1', 10) || 1;
          const lim = parseInt(u.searchParams.get('limit') || '20', 10) || 20;
          return sendJSON(res, 200, formulas.fusionHistory({
            page: pg, limit: lim,
            result: u.searchParams.get('result') || '',
          }));
        }

        case 'shadow/history': {
          const tr = u.searchParams.get('track') || 'review_oe';
          const pg = parseInt(u.searchParams.get('page') || '1', 10) || 1;
          const lim = parseInt(u.searchParams.get('limit') || '20', 10) || 20;
          return sendJSON(res, 200, formulas.shadowHistory({
            track: tr, page: pg, limit: lim,
            result: u.searchParams.get('result') || '',
          }));
        }

        case 'sim':
          return sendJSON(res, 200, simBet.payload());

        case 'sim/history':
          return sendJSON(res, 200, Object.assign({ ok: true }, simBet.historyBets({
            lane: u.searchParams.get('lane') || 'all',
            kind: u.searchParams.get('kind') || '',
            result: u.searchParams.get('result') || '',
            session: parseInt(u.searchParams.get('session') || '0', 10) || 0,
            page: parseInt(u.searchParams.get('page') || '1', 10) || 1,
            limit: parseInt(u.searchParams.get('limit') || '20', 10) || 20,
          })));

        case 'sim/sessions':
          return sendJSON(res, 200, Object.assign({ ok: true }, simBet.historySessions({
            lane: u.searchParams.get('lane') || 'all',
            kind: u.searchParams.get('kind') || '',
            status: u.searchParams.get('status') || '',
            page: parseInt(u.searchParams.get('page') || '1', 10) || 1,
            limit: parseInt(u.searchParams.get('limit') || '20', 10) || 20,
          })));

        case 'sim/catalog':
          return sendJSON(res, 200, formulas.simCatalog());

        case 'sim/monitor': {
          if (req.method !== 'POST') return sendJSON(res, 405, { ok: false, msg: '需 POST' });
          const body = await readBody(req);
          // 批量创建：sources 数组一次开启多个监测（已在监测中的逐个跳过）
          if (body && Array.isArray(body.sources) && body.sources.length) {
            const r = formulas.simCreateMonitors(body.sources, body);
            const n = r.created.length;
            const sk = r.skipped.length;
            return sendJSON(res, 200, {
              ok: true,
              msg: n
                ? ('已开启 ' + n + ' 个监测' + (sk ? '，跳过 ' + sk + ' 个（已在监测中或无效源）' : ''))
                : (sk ? '所选算法均已在监测中或无效' : '无有效算法源'),
              result: r,
            });
          }
          const s = formulas.simCreateMonitor(body || {});
          return sendJSON(res, 200, { ok: true, msg: '监测已开启', session: s });
        }

        case 'sim/monitor/stop': {
          if (req.method !== 'POST') return sendJSON(res, 405, { ok: false, msg: '需 POST' });
          const body = await readBody(req);
          // 批量停止：ids 数组一次停止多个监测（兼容单个 id/lane 老调用）
          const ids = body && Array.isArray(body.ids) && body.ids.length
            ? body.ids
            : [(body && (body.id || body.lane)) || ''];
          const r = simBet.stopMonitors(ids);
          return sendJSON(res, 200, {
            ok: true,
            msg: '已停止 ' + r.stopped.length + ' 个监测' +
              (r.failed.length ? '，' + r.failed.length + ' 个无进行中会话' : ''),
            result: r,
          });
        }

        case 'sync': {
          const mst = market.state();
          if (mst.closed) {
            return sendJSON(res, 409, {
              ok: false, msg: '当前处于休市窗口（' + mst.start + '–' + mst.end + '），已停止上游拉取',
              market: mst,
            });
          }
          const days = Math.min(30, Math.max(0, parseInt(u.searchParams.get('days') || '0', 10) || 0));
          const t0 = Date.now();
          let added = 0;
          if (days > 0) {
            const r = await store.backfill(days);
            added = r.added;
          } else {
            added += await store.syncRecent();
            added += await store.syncDate(store.dayStr(0));
          }
          return sendJSON(res, 200, {
            ok: true, added, total: store.recordCount(),
            elapsed: ((Date.now() - t0) / 1000).toFixed(2), time: store.nowStr(),
            market: market.state(),
          });
        }

        case 'export': {
          const csv = csvExport(u.searchParams);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="pc28-draws-' + Date.now() + '.csv"',
            'Cache-Control': 'no-store',
          });
          return res.end(csv);
        }

        case 'health':
          return sendJSON(res, 200, {
            ok: true, total: store.recordCount(), uptime: Math.round(process.uptime()),
            users: auth.countUsers(), lastSync: store.lastSyncStr(), now: store.nowStr(),
            market: market.state(), formulas: formulas.info(),
          });

        default:
          return sendJSON(res, 404, { ok: false, msg: 'unknown action' });
      }
    } catch (e) {
      console.error('[api:' + action + '] ' + e.message);
      return sendJSON(res, 500, { ok: false, msg: e.message });
    }
  }

  /* ---- 页面守卫 ---- */
  const page = p === '/' ? '/index.html' : p;
  const next = safeNext(u.searchParams.get('next') || p);
  const isAdmin = user && user.role === 'admin';

  if (page === '/login.html') {
    if (user) return redirect(res, next);
    return serveStatic(req, res, page);
  }
  if (page === '/register.html') {
    if (user) return redirect(res, '/');
    if (st.maintenance) return redirect(res, '/maintenance.html');
    return serveStatic(req, res, page);
  }
  if (page === '/maintenance.html') {
    if (!st.maintenance || isAdmin) return redirect(res, '/');
    return serveStatic(req, res, page);
  }
  if (page === '/admin.html') {
    if (!user) return redirect(res, '/login.html?next=' + encodeURIComponent('/admin.html'));
    if (!isAdmin) return redirect(res, '/');
    return serveStatic(req, res, page);
  }
  if (page === '/index.html') {
    if (st.maintenance && !isAdmin) return redirect(res, '/maintenance.html');
    if (st.require_login && !user) return redirect(res, '/login.html?next=' + encodeURIComponent(u.pathname + u.search));
    return serveStatic(req, res, page);
  }

  return serveStatic(req, res, p);
}

/* ---------------- 调度 ---------------- */
let lastDrawTick = 0;
let lastFormulaTick = 0;

function schedulerTick() {
  try {
    const mst = market.state();
    if (mst.closed) return;
    const now = Date.now();
    const st = settings.all();

    if (st.draw_sync_enabled) {
      const iv = Math.max(10, Number(st.draw_sync_interval) || 30) * 1000;
      if (now - lastDrawTick >= iv) {
        lastDrawTick = now;
        store.syncRecent().catch((e) => console.error('[tick] ' + e.message));
      }
    }

    if (st.formula_sync_enabled) {
      const fi = Math.max(30, Number(st.formula_refresh_interval) || 210) * 1000;
      if (now - lastFormulaTick >= fi) {
        lastFormulaTick = now;
        const latest = store.sortedDraws()[0];
        formulas.maybeRefresh(latest ? latest.issue : null);
      }
    }
  } catch (e) {
    console.error('[scheduler] ' + e.message);
  }
}

function startServer() {
  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) sendJSON(res, 500, { ok: false, msg: 'internal error' });
      else res.end();
    });
  });
  server.listen(PORT, HOST, () => {
    console.log('┌──────────────────────────────────────────────┐');
    console.log('│  52·开奖数据中枢  Node.js 服务已启动          │');
    console.log('│  http://localhost:' + String(PORT).padEnd(26) + '│');
    console.log('│  数据源：52开奖网 keno28（每 3.5 分钟一期）   │');
    console.log('└──────────────────────────────────────────────┘');
    console.log('  数据仓库：' + store.recordCount() + ' 期 · 最近同步 ' + store.lastSyncStr());
    console.log('  平台账号：' + auth.countUsers() + ' 个 · 管理员 ' + auth.countAdmins() + ' 个');
    const mst = market.state();
    console.log('  休市窗口：' + (mst.enabled ? mst.start + ' – ' + mst.end + (mst.closed ? '（当前休市）' : '') : '未启用'));
  });

  const timer = setInterval(schedulerTick, 5000);
  timer.unref && timer.unref();

  const purge = setInterval(() => {
    auth.purgeSessions();
  }, 10 * 60 * 1000);
  purge.unref && purge.unref();

  process.on('SIGINT', () => {
    console.log('\n正在退出，保存数据…');
    try { store.save(); } catch (e) { /* ignore */ }
    try { predictionLog.save(); } catch (e) { /* ignore */ }
    process.exit(0);
  });
  return server;
}

async function main() {
  store.load();
  formulas.load();
  predictionLog.load();
  rhythmLog.load();
  fusionLab.load();
  simBet.load();
  auth.purgeSessions();

  const args = process.argv.slice(2);
  const backfillArg = args.find((a) => a.startsWith('--backfill'));
  const syncOnly = args.includes('--sync-only');
  const exitAfter = args.includes('--exit') || syncOnly;

  if (auth.countUsers() === 0) {
    console.log('[init] 尚未初始化管理员，请打开 /login.html 创建首个管理员账号');
  }

  if (!market.isClosed()) {
    if (store.recordCount() < 10) {
      console.log('[init] 数据仓库为空，自动回补近 2 天…');
      try { await store.backfill(2); } catch (e) { console.error('[init] ' + e.message); }
    }
  } else {
    console.log('[init] 当前处于休市窗口，跳过启动回补，仅使用本地缓存');
  }

  if (backfillArg) {
    const n = Math.min(30, parseInt(backfillArg.split('=')[1] || '7', 10) || 7);
    if (market.isClosed()) {
      console.log('[backfill] 当前处于休市窗口，已跳过上游回补');
    } else {
      console.log('[backfill] 开始回补 ' + n + ' 天…');
      const r = await store.backfill(n);
      console.log('[backfill] 新增 ' + r.added + ' 条，共 ' + r.total + ' 条，耗时 ' + r.elapsed + 's');
    }
  }

  if (syncOnly) {
    if (market.isClosed()) {
      console.log('[sync] 当前处于休市窗口，已跳过');
    } else {
      const n = await store.syncRecent();
      console.log('[sync] 新增 ' + n + ' 条，共 ' + store.recordCount() + ' 条');
    }
  }

  if (exitAfter) return;

  startServer();
  if (!market.isClosed()) {
    if (settings.get('draw_sync_enabled')) store.syncRecent().catch((e) => console.error('[boot] ' + e.message));
    if (settings.get('formula_sync_enabled')) {
      formulas.maybeRefresh(store.sortedDraws()[0] ? store.sortedDraws()[0].issue : null);
    }
  }
}

// 全局兜底：未捕获异常 / 未处理 Promise 拒绝只记录不退出（单次抓取超时、网络抖动等不应杀死长驻服务）
process.on('uncaughtException', (err) => {
  console.error('[guard] uncaughtException ' + new Date().toISOString() + ' ' + (err && err.stack ? err.stack : err));
  try { store.save(); } catch (e) { /* ignore */ }
  try { predictionLog.save(); } catch (e) { /* ignore */ }
});
process.on('unhandledRejection', (reason) => {
  console.error('[guard] unhandledRejection ' + new Date().toISOString() + ' ' + (reason && reason.stack ? reason.stack : reason));
});

main().catch((e) => {
  console.error('启动失败：' + e.message);
  process.exit(1);
});
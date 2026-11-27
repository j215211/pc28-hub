'use strict';
/**
 * 账号体系：scrypt 密码、Cookie 会话、授权码注册、登录限流、审计
 */
const crypto = require('crypto');
const appDb = require('./appDb');
const settings = require('./settings');

const SESSION_DAYS = 7;
const COOKIE_NAME = 'pc28_sid';
const MAX_FAILS = 6;
const FAIL_WINDOW = 10 * 60 * 1000;
const BLOCK_MS = 5 * 60 * 1000;

/* ---------------- 密码 ---------------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 64);
  return 's1$' + salt.toString('hex') + '$' + hash.toString('hex');
}

function verifyPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 's1') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expect = Buffer.from(parts[2], 'hex');
    const got = crypto.scryptSync(String(pw), salt, expect.length);
    return got.length === expect.length && crypto.timingSafeEqual(got, expect);
  } catch (e) {
    return false;
  }
}

/* ---------------- Cookie / 会话 ---------------- */
function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    if (!k) return;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { out[k] = part.slice(i + 1).trim(); }
  });
  return out;
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function clientIp(req) {
  const xf = req && req.headers && req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return (req && req.socket && req.socket.remoteAddress) || '';
}

function userAgent(req) {
  return String((req && req.headers && req.headers['user-agent']) || '').slice(0, 200);
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    status: u.status,
    email: u.email || '',
    note: u.note || '',
    codeUsed: u.code_used || '',
    createdAt: u.created_at || 0,
    lastLoginAt: u.last_login_at || 0,
    lastLoginIp: u.last_login_ip || '',
  };
}

function createSession(userId, req) {
  const db = appDb.getDb();
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const exp = now + SESSION_DAYS * 24 * 3600 * 1000;
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ip, ua) VALUES (?,?,?,?,?,?)'
  ).run(sha256(token), userId, now, exp, clientIp(req), userAgent(req));
  const cookie = COOKIE_NAME + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESSION_DAYS * 86400;
  return { token, exp, cookie };
}

function clearCookie() {
  return COOKIE_NAME + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}

function userFromReq(req) {
  const cookies = parseCookies(req && req.headers && req.headers.cookie);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const db = appDb.getDb();
  const row = db.prepare(
    'SELECT s.id AS sid, s.expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id ' +
    'WHERE s.token_hash = ?'
  ).get(sha256(token));
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.sid);
    return null;
  }
  if (row.status !== 'active') return null;
  return row;
}

function sessionTokenOf(req) {
  const cookies = parseCookies(req && req.headers && req.headers.cookie);
  return cookies[COOKIE_NAME] || null;
}

function destroySession(req) {
  const token = sessionTokenOf(req);
  if (!token) return false;
  appDb.getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  return true;
}

function purgeSessions() {
  try {
    appDb.getDb().prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  } catch (e) { /* ignore */ }
}

function sessionCount(userId) {
  return Number(appDb.getDb().prepare(
    'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at >= ?'
  ).get(userId, Date.now()).n) || 0;
}

/* ---------------- 审计 ---------------- */
function audit(actor, action, target, detail, req) {
  try {
    appDb.getDb().prepare(
      'INSERT INTO audit (at, actor, action, target, detail, ip) VALUES (?,?,?,?,?,?)'
    ).run(Date.now(), String(actor || 'system'), action, String(target || ''), String(detail || ''), clientIp(req));
  } catch (e) { /* ignore */ }
}

function listAudit(q = {}) {
  const db = appDb.getDb();
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(100, Math.max(10, parseInt(q.limit || '20', 10) || 20));
  const kw = String(q.q || '').trim();
  const where = [];
  const args = [];
  if (kw) {
    where.push('(actor LIKE ? OR action LIKE ? OR target LIKE ? OR detail LIKE ?)');
    for (let i = 0; i < 4; i++) args.push('%' + kw + '%');
  }
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM audit' + w).get(...args).n) || 0;
  const rows = db.prepare('SELECT * FROM audit' + w + ' ORDER BY at DESC LIMIT ? OFFSET ?')
    .all(...args, limit, (page - 1) * limit);
  return { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)), rows };
}

/* ---------------- 登录限流 ---------------- */
const fails = new Map(); // ip -> { n, first, until }

function checkLimit(ip) {
  const r = fails.get(ip);
  if (!r) return 0;
  const now = Date.now();
  if (r.until && r.until > now) return Math.ceil((r.until - now) / 1000);
  if (now - r.first > FAIL_WINDOW) { fails.delete(ip); return 0; }
  return 0;
}

function noteFail(ip) {
  const now = Date.now();
  let r = fails.get(ip);
  if (!r || now - r.first > FAIL_WINDOW) r = { n: 0, first: now, until: 0 };
  r.n++;
  if (r.n >= MAX_FAILS) r.until = now + BLOCK_MS;
  fails.set(ip, r);
}

function noteOk(ip) { fails.delete(ip); }

/* ---------------- 用户 ---------------- */
function countUsers() {
  return Number(appDb.getDb().prepare('SELECT COUNT(*) AS n FROM users').get().n) || 0;
}

function countAdmins() {
  return Number(appDb.getDb().prepare(
    "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'"
  ).get().n) || 0;
}

function validUsername(name) {
  const s = String(name || '').trim();
  if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(s)) {
    throw new Error('用户名需为 3–20 位中文、字母、数字或下划线');
  }
  return s;
}

function validPassword(pw) {
  const s = String(pw || '');
  if (s.length < 6 || s.length > 64) throw new Error('密码长度需为 6–64 位');
  return s;
}

function findUserByName(name) {
  return appDb.getDb().prepare('SELECT * FROM users WHERE username = ?').get(String(name || '').trim());
}

function findUserById(id) {
  return appDb.getDb().prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
}

function insertUser(username, password, opts = {}) {
  const now = Date.now();
  try {
    const info = appDb.getDb().prepare(
      'INSERT INTO users (username, pass_hash, role, status, email, note, code_used, created_at) values (?,?,?,?,?,?,?,?)'
    ).run(
      username, hashPassword(password),
      opts.role === 'admin' ? 'admin' : 'user',
      opts.status === 'disabled' ? 'disabled' : 'active',
      String(opts.email || '').slice(0, 120),
      String(opts.note || '').slice(0, 200),
      String(opts.codeUsed || ''),
      now
    );
    return findUserById(info.lastInsertRowid);
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new Error('用户名已存在');
    throw e;
  }
}

/** 首次启动：创建管理员（仅在用户表为空时允许） */
function setupAdmin(username, password, req) {
  if (countUsers() > 0) throw new Error('系统已完成初始化，请直接登录');
  const name = validUsername(username);
  const pw = validPassword(password);
  const u = insertUser(name, pw, { role: 'admin', note: '初始管理员' });
  audit(name, 'auth.setup', 'user:' + u.id, '创建初始管理员', req);
  return u;
}

function login(username, password, req) {
  const ip = clientIp(req);
  const wait = checkLimit(ip);
  if (wait > 0) throw new Error('尝试次数过多，请 ' + wait + ' 秒后再试');
  const u = findUserByName(username);
  if (!u || !verifyPassword(password, u.pass_hash)) {
    noteFail(ip);
    throw new Error('用户名或密码错误');
  }
  if (u.status !== 'active') throw new Error('该账号已被停用，请联系管理员');
  noteOk(ip);
  const db = appDb.getDb();
  db.prepare('UPDATE users SET last_login_at = ?, last_login_ip = ? WHERE id = ?')
    .run(Date.now(), ip, u.id);
  const sess = createSession(u.id, req);
  audit(u.username, 'auth.login', 'user:' + u.id, '', req);
  return { user: publicUser(findUserById(u.id)), cookie: sess.cookie, expiresAt: sess.exp };
}

function logout(req) {
  const token = sessionTokenOf(req);
  const u = userFromReq(req);
  destroySession(req);
  if (u) audit(u.username, 'auth.logout', 'user:' + u.id, '', req);
  return { cookie: clearCookie(), had: !!(token && u) };
}

/* ---------------- 授权码 ---------------- */
const CODE_AB = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizePrefix(v) {
  const p = String(v == null ? '' : v).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{2,12}$/.test(p) ? p : '';
}

function randomCode(prefix) {
  const seg = () => {
    let s = '';
    const b = crypto.randomBytes(4);
    for (let i = 0; i < 4; i++) s += CODE_AB[b[i] % CODE_AB.length];
    return s;
  };
  return (normalizePrefix(prefix) || 'PC28') + '-' + seg() + '-' + seg();
}

function createCodes(opts, actor, req) {
  const db = appDb.getDb();
  const count = Math.min(50, Math.max(1, parseInt(opts.count || '1', 10) || 1));
  const maxUses = Math.min(999, Math.max(1, parseInt(opts.maxUses || '1', 10) || 1));
  const days = Math.max(0, Math.min(3650, parseInt(opts.days || '0', 10) || 0));
  const note = String(opts.note || '').slice(0, 100);
  const prefix = normalizePrefix(opts.prefix) || normalizePrefix(settings.get('code_prefix')) || 'PC28';
  const expiresAt = days > 0 ? Date.now() + days * 86400 * 1000 : 0;
  const now = Date.now();
  const ins = db.prepare(
    'INSERT OR IGNORE INTO codes (code, note, max_uses, used, expires_at, active, created_at, created_by) ' +
    'VALUES (?,?,?,0,?,1,?,?)'
  );
  const out = [];
  let tries = 0;
  while (out.length < count && tries < count * 8) {
    tries++;
    const code = randomCode(prefix);
    const r = ins.run(code, note, maxUses, expiresAt, now, actor || 'system');
    if (r.changes) out.push(code);
  }
  audit(actor || 'system', 'codes.create', 'codes', '生成 ' + out.length + ' 个，' + maxUses + ' 次/个' + (days ? '，' + days + ' 天有效' : ''), req);
  return out;
}

function listCodes(q = {}) {
  const db = appDb.getDb();
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(100, Math.max(10, parseInt(q.limit || '20', 10) || 20));
  const kw = String(q.q || '').trim();
  const st = q.status || 'all';
  const where = [];
  const args = [];
  if (kw) { where.push('(code LIKE ? OR note LIKE ?)'); args.push('%' + kw + '%', '%' + kw + '%'); }
  const now = Date.now();
  if (st === 'active') where.push('active = 1 AND (expires_at = 0 OR expires_at > ' + now + ') AND used < max_uses');
  else if (st === 'used') where.push('(used >= max_uses OR (expires_at > 0 AND expires_at <= ' + now + '))');
  else if (st === 'disabled') where.push('active = 0');
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM codes' + w).get(...args).n) || 0;
  const rows = db.prepare('SELECT * FROM codes' + w + ' ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(...args, limit, (page - 1) * limit);
  return {
    page, limit, total, pages: Math.max(1, Math.ceil(total / limit)),
    now,
    rows: rows.map((r) => ({
      id: r.id, code: r.code, note: r.note, maxUses: r.max_uses, used: r.used,
      expiresAt: r.expires_at, active: !!r.active, createdAt: r.created_at,
      createdBy: r.created_by, lastUsedAt: r.last_used_at,
      status: !r.active ? 'disabled'
        : (r.expires_at && r.expires_at <= now) ? 'expired'
          : r.used >= r.max_uses ? 'exhausted' : 'active',
    })),
  };
}

function updateCode(id, patch, actor, req) {
  const db = appDb.getDb();
  const r = db.prepare('SELECT * FROM codes WHERE id = ?').get(Number(id));
  if (!r) throw new Error('授权码不存在');
  const sets = [];
  const args = [];
  if ('active' in patch) { sets.push('active = ?'); args.push(patch.active ? 1 : 0); }
  if ('note' in patch) { sets.push('note = ?'); args.push(String(patch.note || '').slice(0, 100)); }
  if ('maxUses' in patch) {
    const m = Math.min(999, Math.max(1, parseInt(patch.maxUses, 10) || 1));
    if (m < r.used) throw new Error('已使用 ' + r.used + ' 次，上限不能低于已用次数');
    sets.push('max_uses = ?'); args.push(m);
  }
  if ('expiresAt' in patch) {
    const ts = Number(patch.expiresAt) || 0;
    sets.push('expires_at = ?'); args.push(ts > 0 ? ts : 0);
  }
  if (!sets.length) throw new Error('没有可更新的字段');
  args.push(Number(id));
  db.prepare('UPDATE codes SET ' + sets.join(', ') + ' WHERE id = ?').run(...args);
  audit(actor, 'codes.update', 'code:' + r.code, JSON.stringify(patch), req);
  return true;
}

function deleteCode(id, actor, req) {
  const db = appDb.getDb();
  const r = db.prepare('SELECT * FROM codes WHERE id = ?').get(Number(id));
  if (!r) throw new Error('授权码不存在');
  db.prepare('DELETE FROM codes WHERE id = ?').run(Number(id));
  audit(actor, 'codes.delete', 'code:' + r.code, '', req);
  return true;
}

function codeStats() {
  const db = appDb.getDb();
  const now = Date.now();
  const t = db.prepare(
    'SELECT COUNT(*) AS total, SUM(CASE WHEN active = 1 AND (expires_at = 0 OR expires_at > ?) AND used < max_uses THEN 1 ELSE 0 END) AS usable ' +
    'FROM codes'
  ).get(now);
  return { total: Number(t.total) || 0, usable: Number(t.usable) || 0 };
}

/* ---------------- 注册 ---------------- */
function register(data, req) {
  const username = validUsername(data.username);
  const password = validPassword(data.password);
  const codeTxt = String(data.code || '').trim().toUpperCase();
  if (!codeTxt) throw new Error('请填写授权码');
  const db = appDb.getDb();
  if (findUserByName(username)) throw new Error('用户名已存在');
  const code = db.prepare('SELECT * FROM codes WHERE code = ?').get(codeTxt);
  if (!code) throw new Error('授权码无效');
  if (!code.active) throw new Error('授权码已被停用');
  if (code.expires_at && Number(code.expires_at) < Date.now()) throw new Error('授权码已过期');
  if (Number(code.used) >= Number(code.max_uses)) throw new Error('授权码使用次数已用尽');

  const now = Date.now();
  db.exec('BEGIN');
  try {
    const r = db.prepare(
      'UPDATE codes SET used = used + 1, last_used_at = ? WHERE id = ? AND active = 1 AND used < max_uses ' +
      'AND (expires_at = 0 OR expires_at > ?)'
    ).run(now, code.id, now);
    if (!r.changes) throw new Error('授权码已被使用，请更换');
    const u = insertUser(username, password, {
      role: 'user',
      status: 'active',
      email: data.email,
      note: data.note,
      codeUsed: codeTxt,
    });
    db.exec('COMMIT');
    audit(username, 'auth.register', 'user:' + u.id, '授权码 ' + codeTxt, req);
    return publicUser(u);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/* ---------------- 用户管理 ---------------- */
function listUsers(q = {}) {
  const db = appDb.getDb();
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(100, Math.max(10, parseInt(q.limit || '20', 10) || 20));
  const kw = String(q.q || '').trim();
  const status = q.status || 'all';
  const role = q.role || 'all';
  const where = [];
  const args = [];
  if (kw) { where.push('(username LIKE ? OR email LIKE ? OR note LIKE ?)'); args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
  if (status !== 'all') { where.push('status = ?'); args.push(status); }
  if (role !== 'all') { where.push('role = ?'); args.push(role); }
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM users' + w).get(...args).n) || 0;
  const rows = db.prepare('SELECT * FROM users' + w + ' ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(...args, limit, (page - 1) * limit);
  const now = Date.now();
  return {
    page, limit, total, pages: Math.max(1, Math.ceil(total / limit)), rows: rows.map((u) => {
      const o = publicUser(u);
      o.sessionCount = Number(db.prepare(
        'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at >= ?'
      ).get(u.id, now).n) || 0;
      return o;
    }),
  };
}

function userDetail(id) {
  const db = appDb.getDb();
  const u = findUserById(id);
  if (!u) throw new Error('用户不存在');
  const out = publicUser(u);
  out.sessions = db.prepare(
    'SELECT id, created_at, expires_at, ip, ua FROM sessions WHERE user_id = ? AND expires_at >= ? ORDER BY created_at DESC'
  ).all(u.id, Date.now()).map((s) => ({
    id: s.id, createdAt: s.created_at, expiresAt: s.expires_at, ip: s.ip, ua: s.ua,
  }));
  out.audits = db.prepare('SELECT * FROM audit WHERE target = ? ORDER BY at DESC LIMIT 20')
    .all('user:' + u.id);
  return out;
}

function createUserByAdmin(data, actor, req) {
  const username = validUsername(data.username);
  const password = validPassword(data.password);
  const u = insertUser(username, password, {
    role: data.role === 'admin' ? 'admin' : 'user',
    status: data.status === 'disabled' ? 'disabled' : 'active',
    email: data.email,
    note: data.note || '管理员创建',
    codeUsed: '',
  });
  audit(actor, 'users.create', 'user:' + u.id, username, req);
  return publicUser(u);
}

function updateUser(id, patch, actor, actorId, req) {
  const db = appDb.getDb();
  const u = findUserById(id);
  if (!u) throw new Error('用户不存在');
  const self = Number(u.id) === Number(actorId);
  const sets = [];
  const args = [];

  if ('status' in patch) {
    const st = patch.status === 'disabled' ? 'disabled' : 'active';
    if (self && st !== 'active') throw new Error('不能停用自己的账号');
    if (u.role === 'admin' && st !== 'active' && countAdmins() <= 1) throw new Error('至少保留一个启用的管理员');
    sets.push('status = ?'); args.push(st);
    if (st === 'disabled') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  }
  if ('role' in patch) {
    const role = patch.role === 'admin' ? 'admin' : 'user';
    if (self && role !== 'admin') throw new Error('不能取消自己的管理员权限');
    if (u.role === 'admin' && role !== 'admin' && countAdmins() <= 1) throw new Error('至少保留一个启用的管理员');
    sets.push('role = ?'); args.push(role);
  }
  if ('email' in patch) { sets.push('email = ?'); args.push(String(patch.email || '').slice(0, 120)); }
  if ('note' in patch) { sets.push('note = ?'); args.push(String(patch.note || '').slice(0, 200)); }
  if (!sets.length) throw new Error('没有可更新的字段');
  args.push(Number(id));
  db.prepare('UPDATE users SET ' + sets.join(', ') + ' WHERE id = ?').run(...args);
  audit(actor, 'users.update', 'user:' + u.id, JSON.stringify(patch), req);
  return publicUser(findUserById(id));
}

function resetPassword(id, pw, actor, req) {
  const u = findUserById(id);
  if (!u) throw new Error('用户不存在');
  const password = validPassword(pw);
  appDb.getDb().prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), u.id);
  appDb.getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  audit(actor, 'users.reset_password', 'user:' + u.id, u.username, req);
  return true;
}

function deleteUser(id, actor, actorId, req) {
  const db = appDb.getDb();
  const u = findUserById(id);
  if (!u) throw new Error('用户不存在');
  if (Number(u.id) === Number(actorId)) throw new Error('不能删除自己的账号');
  if (u.role === 'admin' && countAdmins() <= 1) throw new Error('至少保留一个启用的管理员');
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  audit(actor, 'users.delete', 'user:' + u.id, u.username, req);
  return true;
}

function userStats() {
  const db = appDb.getDb();
  const t = db.prepare(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active, " +
    "SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admins FROM users"
  ).get();
  return {
    total: Number(t.total) || 0,
    active: Number(t.active) || 0,
    admins: Number(t.admins) || 0,
    sessions: Number(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at >= ?').get(Date.now()).n) || 0,
  };
}

module.exports = {
  COOKIE_NAME, hashPassword, verifyPassword, parseCookies, clientIp,
  publicUser, userFromReq, sessionTokenOf, createSession, destroySession, clearCookie,
  purgeSessions, sessionCount, audit, listAudit,
  countUsers, countAdmins, setupAdmin, login, logout, register,
  randomCode, normalizePrefix, createCodes, listCodes, updateCode, deleteCode, codeStats,
  listUsers, userDetail, createUserByAdmin, updateUser, resetPassword, deleteUser, userStats,
  findUserByName,
};
'use strict';
/**
 * 平台数据库（Node 内置 SQLite：data/app.db）
 *   users     用户（角色 / 状态 / 授权码来源）
 *   sessions  登录会话（仅保存 token 的 sha256）
 *   codes     注册授权码（次数 / 有效期 / 启用状态）
 *   audit     操作审计
 *   settings  平台设置（键值）
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'app.db');

let db = null;

function nowSec() { return Math.floor(Date.now() / 1000); }

function getDb() {
  if (db) return db;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');

  db.exec(
    'CREATE TABLE IF NOT EXISTS users (' +
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  username TEXT NOT NULL UNIQUE COLLATE NOCASE,' +
    '  pass_hash TEXT NOT NULL,' +
    "  role TEXT NOT NULL DEFAULT 'user'," +
    "  status TEXT NOT NULL DEFAULT 'active'," +
    "  email TEXT DEFAULT ''," +
    "  note TEXT DEFAULT ''," +
    "  code_used TEXT DEFAULT ''," +
    '  created_at INTEGER NOT NULL,' +
    '  last_login_at INTEGER DEFAULT 0,' +
    "  last_login_ip TEXT DEFAULT ''" +
    ')'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS sessions (' +
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  token_hash TEXT NOT NULL UNIQUE,' +
    '  user_id INTEGER NOT NULL,' +
    '  created_at INTEGER NOT NULL,' +
    '  expires_at INTEGER NOT NULL,' +
    "  ip TEXT DEFAULT ''," +
    "  ua TEXT DEFAULT ''" +
    ')'
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_sess_user ON sessions (user_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sess_exp ON sessions (expires_at)');
  db.exec(
    'CREATE TABLE IF NOT EXISTS codes (' +
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  code TEXT NOT NULL UNIQUE,' +
    "  note TEXT DEFAULT ''," +
    '  max_uses INTEGER NOT NULL DEFAULT 1,' +
    '  used INTEGER NOT NULL DEFAULT 0,' +
    '  expires_at INTEGER NOT NULL DEFAULT 0,' +
    '  active INTEGER NOT NULL DEFAULT 1,' +
    '  created_at INTEGER NOT NULL,' +
    "  created_by TEXT DEFAULT ''," +
    '  last_used_at INTEGER DEFAULT 0' +
    ')'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS audit (' +
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    '  at INTEGER NOT NULL,' +
    "  actor TEXT DEFAULT ''," +
    '  action TEXT NOT NULL,' +
    "  target TEXT DEFAULT ''," +
    "  detail TEXT DEFAULT ''," +
    "  ip TEXT DEFAULT ''" +
    ')'
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_at ON audit (at)');
  db.exec(
    'CREATE TABLE IF NOT EXISTS settings (' +
    '  key TEXT PRIMARY KEY,' +
    '  value TEXT NOT NULL,' +
    '  updated_at INTEGER NOT NULL' +
    ')'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS meta (' +
    '  key TEXT PRIMARY KEY,' +
    '  value TEXT' +
    ')'
  );
  return db;
}

function metaGet(key) {
  const r = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return r ? r.value : null;
}

function metaSet(key, value) {
  getDb().prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (e) { return 0; }
}

/** app.db 及 WAL/SHM 物理大小 */
function dbSize() {
  return fileSize(DB_FILE) + fileSize(DB_FILE + '-wal') + fileSize(DB_FILE + '-shm');
}

function vacuum() {
  getDb().exec('VACUUM');
  return dbSize();
}

module.exports = {
  getDb, nowSec, metaGet, metaSet, dbSize, vacuum, DB_FILE, DATA_DIR,
};
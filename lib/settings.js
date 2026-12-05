'use strict';
/**
 * 平台设置：默认值 + 类型校验 + 短缓存
 */
const appDb = require('./appDb');

const DEFAULTS = {
  site_name: '52·开奖数据中枢',
  site_sub: 'KENO28 · 加拿大PC28 · 实时分析终端',
  notice: '',
  notice_enabled: false,

  require_login: true,        // 大屏是否需要登录后访问
  allow_register: true,       // 是否开放授权码注册
  maintenance: false,         // 维护模式：非管理员仅可登录页
  maintenance_msg: '系统维护中，预计稍后恢复，请耐心等待。',

  market_close_enabled: true, // 每日休市窗口
  market_close_start: '18:58',
  market_close_end: '19:33',

  draw_sync_enabled: true,        // 开奖数据自动采集
  draw_sync_interval: 30,         // 秒
  draw_scratch_enabled: true,     // 最新开奖刮奖图层（开奖弹框同步遮盖号码）
  formula_sync_enabled: true,     // 算法数据自动刷新
  formula_refresh_interval: 210,  // 秒

  code_prefix: 'PC28',            // 授权码前缀（2–12 位大写字母/数字）

  /* 邮件提醒：连错达到阈值时发送 */
  mail_enabled: false,
  mail_threshold_oe: 5,           // 单双连错阈值，0 = 关闭该玩法提醒
  mail_threshold_bs: 5,           // 大小连错阈值
  mail_threshold_dg: 3,           // 双组连错阈值

  smtp_host: '',
  smtp_port: 465,
  smtp_secure: true,              // true = 465 直连 TLS；false = 25/587 STARTTLS
  smtp_user: '',
  smtp_pass: '',
  smtp_from: '',
  mail_to: '',                    // 多个收件人用逗号 / 分号分隔
  mail_subject: '【{{siteName}}】{{marketLabel}}连错 {{streak}} 期提醒',
  mail_template: '',              // 留空使用内置标准模板

  /* 大屏卡片开关：关闭后前台隐藏对应卡片并自动重排布局 */
  card_builtin: true,             // 内置共识
  card_projection: true,          // 未来推演
  card_trend: true,               // 和值走势
  card_structure: true,           // 结构占比
  card_distribution: true,        // 和值分布
  card_digit: true,               // 号码冷热
  card_hour: true,                // 时段画像
  card_formula_detail: true,      // 算法实测明细
  card_draw_history: true,        // 开奖明细

  /* 上游算法开关：JSON { oe:[id], bs:[id], combo:[id], kill:[id] }，列入即停用 */
  algo_disabled: '',

  /* 模拟积分投注（纯模拟，不涉及真实资金） */
  sim_enabled: true,
  sim_start_points: 10000,        // 每轮会话初始积分
  sim_stake_mode: 'loss',         // flat 固定 / loss 连错加倍 / balance 权益百分比 / conf 推荐强度
  sim_base_stake: 100,            // 基础注额
  sim_loss_mult: 2,               // 连错加倍倍数
  sim_max_mult: 8,                // 最大加倍倍数
  sim_stake_pct: 2,               // 权益百分比下注：单注占权益 %
  sim_conf_span: 20,              // 推荐强度下注：每高 1% 增加 1/span 注额
  sim_min_stake: 20,
  sim_max_stake: 2000,
  sim_max_pct: 25,                // 单注不超过权益的 %
  sim_odds_oe: 2,                 // 单双正常赔率
  sim_odds_bs: 2,                 // 大小正常赔率
  sim_mid_odds: 1.6,              // 和值 13/14 时单双/大小命中的赔率（未中仍输注）
  sim_odds_dg: 1.88,              // 旧版双组整注赔率（仅历史注单展示用）
  sim_odds_dg_a: 4.2,             // 双组格赔率：大单 / 小双
  sim_odds_dg_b: 4.6,             // 双组格赔率：大双 / 小单
  sim_dg_push: true,              // 和值 13/14 时双组回本（不输不赢）
  sim_take_profit: 1000,          // 每轮止盈（相对初始积分），0 = 关闭
  sim_stop_loss: 800,             // 每轮止损，0 = 关闭
  sim_max_rounds: 100,            // 每轮最大结算注数，0 = 不限
  sim_auto_next: true,            // 会话结束后自动开启下一轮
  sim_lanes: 'bi_dg,rh_dg,up_dg', // 参与的赛道（算法来源 × 玩法）

  /* 算法监测：连输 N 期后开始下注，中奖即停，继续监测 */
  sim_monitor_trigger: 3,         // 触发下注所需连错期数
  sim_monitor_direction: 'follow',// follow 跟投 / opposite 反买
  sim_monitor_stake_mode: 'loss', // 监测会话默认下注策略
};

const TYPES = {
  site_name: 'string',
  site_sub: 'string',
  notice: 'string',
  notice_enabled: 'bool',
  require_login: 'bool',
  allow_register: 'bool',
  maintenance: 'bool',
  maintenance_msg: 'string',
  market_close_enabled: 'bool',
  market_close_start: 'time',
  market_close_end: 'time',
  draw_sync_enabled: 'bool',
  draw_sync_interval: 'int',
  draw_scratch_enabled: 'bool',
  formula_sync_enabled: 'bool',
  formula_refresh_interval: 'int',
  code_prefix: 'code',

  mail_enabled: 'bool',
  mail_threshold_oe: 'int',
  mail_threshold_bs: 'int',
  mail_threshold_dg: 'int',
  smtp_host: 'string',
  smtp_port: 'int',
  smtp_secure: 'bool',
  smtp_user: 'string',
  smtp_pass: 'string',
  smtp_from: 'string',
  mail_to: 'string',
  mail_subject: 'string',
  mail_template: 'string',

  card_builtin: 'bool',
  card_projection: 'bool',
  card_trend: 'bool',
  card_structure: 'bool',
  card_distribution: 'bool',
  card_digit: 'bool',
  card_hour: 'bool',
  card_formula_detail: 'bool',
  card_draw_history: 'bool',
  algo_disabled: 'json',

  sim_enabled: 'bool',
  sim_start_points: 'int',
  sim_stake_mode: 'sim_mode',
  sim_base_stake: 'int',
  sim_loss_mult: 'decimal',
  sim_max_mult: 'int',
  sim_stake_pct: 'decimal',
  sim_conf_span: 'int',
  sim_min_stake: 'int',
  sim_max_stake: 'int',
  sim_max_pct: 'int',
  sim_odds_oe: 'decimal',
  sim_odds_bs: 'decimal',
  sim_mid_odds: 'decimal',
  sim_odds_dg: 'decimal',
  sim_odds_dg_a: 'decimal',
  sim_odds_dg_b: 'decimal',
  sim_dg_push: 'bool',
  sim_take_profit: 'int',
  sim_stop_loss: 'int',
  sim_max_rounds: 'int',
  sim_auto_next: 'bool',
  sim_lanes: 'string',
  sim_monitor_trigger: 'int',
  sim_monitor_direction: 'sim_dir',
  sim_monitor_stake_mode: 'sim_mode',
};

const LIMITS = {
  site_name: [1, 40],
  site_sub: [0, 80],
  notice: [0, 500],
  maintenance_msg: [0, 500],
  draw_sync_interval: [10, 600],
  formula_refresh_interval: [30, 3600],
  code_prefix: [2, 12],

  mail_threshold_oe: [0, 50],
  mail_threshold_bs: [0, 50],
  mail_threshold_dg: [0, 50],
  smtp_host: [0, 120],
  smtp_port: [1, 65535],
  smtp_user: [0, 120],
  smtp_pass: [0, 200],
  smtp_from: [0, 200],
  mail_to: [0, 500],
  mail_subject: [0, 200],
  mail_template: [0, 20000],
  algo_disabled: [0, 20000],

  sim_start_points: [100, 10000000],
  sim_base_stake: [1, 1000000],
  sim_loss_mult: [1, 10],
  sim_max_mult: [1, 100],
  sim_stake_pct: [1, 50],
  sim_conf_span: [5, 100],
  sim_min_stake: [1, 100000],
  sim_max_stake: [1, 1000000],
  sim_max_pct: [1, 100],
  sim_odds_oe: [1.01, 10],
  sim_odds_bs: [1.01, 10],
  sim_mid_odds: [1, 10],
  sim_odds_dg: [1.01, 10],
  sim_odds_dg_a: [1.01, 20],
  sim_odds_dg_b: [1.01, 20],
  sim_take_profit: [0, 10000000],
  sim_stop_loss: [0, 10000000],
  sim_max_rounds: [0, 10000],
  sim_lanes: [0, 2000],
  sim_monitor_trigger: [1, 50],
};

const SIM_MODES = ['flat', 'loss', 'balance', 'conf'];
const SIM_DIRS = ['follow', 'opposite', 'adaptive'];

const SECRET_KEYS = new Set(['smtp_pass']);

let cache = null;
let cacheAt = 0;
const CACHE_MS = 3000;

function coerce(key, raw) {
  const t = TYPES[key];
  if (!t) throw new Error('未知设置项：' + key);
  if (t === 'bool') {
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  }
  if (t === 'int') {
    const n = Math.round(Number(raw));
    const lim = LIMITS[key] || [-Infinity, Infinity];
    if (!Number.isFinite(n) || n < lim[0] || n > lim[1]) {
      throw new Error('设置 ' + key + ' 需为 ' + lim[0] + ' ~ ' + lim[1] + ' 的数字');
    }
    return n;
  }
  const s = String(raw == null ? '' : raw).trim();
  if (t === 'decimal') {
    const n = Number(s);
    const lim = LIMITS[key] || [-Infinity, Infinity];
    if (!Number.isFinite(n) || n < lim[0] || n > lim[1]) {
      throw new Error('设置 ' + key + ' 需为 ' + lim[0] + ' ~ ' + lim[1] + ' 的数字');
    }
    return Math.round(n * 100) / 100;
  }
  if (t === 'sim_mode') {
    if (SIM_MODES.indexOf(s) < 0) throw new Error('下注策略需为 ' + SIM_MODES.join(' / '));
    return s;
  }
  if (t === 'sim_dir') {
    if (SIM_DIRS.indexOf(s) < 0) throw new Error('监测方向需为 ' + SIM_DIRS.join(' / '));
    return s;
  }
  if (t === 'time') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new Error('时间格式应为 HH:MM（如 18:58）');
    return s;
  }
  if (t === 'code') {
    const p = s.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^[A-Z0-9]{2,12}$/.test(p)) throw new Error('授权码前缀需为 2–12 位字母或数字');
    return p;
  }
  if (t === 'json') {
    if (!s) return '';
    let v;
    try { v = JSON.parse(s); } catch (e) { throw new Error('设置 ' + key + ' 需为合法 JSON'); }
    if (v == null || typeof v !== 'object' || Array.isArray(v)) {
      throw new Error('设置 ' + key + ' 需为 JSON 对象');
    }
    const out = {};
    for (const k of ['oe', 'bs', 'combo', 'kill']) {
      const arr = Array.isArray(v[k]) ? v[k] : [];
      const ids = Array.from(new Set(arr.map((x) => String(x).trim()).filter(Boolean)));
      if (ids.length) out[k] = ids;
    }
    const txt = JSON.stringify(out);
    if (txt.length > 20000) throw new Error('设置 ' + key + ' 超出长度上限');
    return txt;
  }
  const lim = LIMITS[key];
  if (lim && (s.length < lim[0] || s.length > lim[1])) {
    throw new Error('设置 ' + key + ' 长度需为 ' + lim[0] + ' ~ ' + lim[1] + ' 字符');
  }
  return s;
}

function readAll() {
  const db = appDb.getDb();
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const raw = {};
  for (const r of rows) raw[r.key] = r.value;
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    const t = TYPES[key];
    if (!(key in raw)) { out[key] = DEFAULTS[key]; continue; }
    try {
      out[key] = t === 'bool' ? raw[key] === '1'
        : (t === 'int' || t === 'decimal') ? Number(raw[key])
          : String(raw[key]);
    } catch (e) {
      out[key] = DEFAULTS[key];
    }
  }
  return out;
}

function all(force) {
  const now = Date.now();
  if (!force && cache && now - cacheAt < CACHE_MS) return cache;
  cache = readAll();
  cacheAt = now;
  return cache;
}

function get(key, force) {
  return all(force)[key];
}

/** 批量更新，全部校验通过才写库；返回变更键 */
function update(patch, actor) {
  const db = appDb.getDb();
  const clean = {};
  for (const key of Object.keys(patch || {})) {
    if (!(key in DEFAULTS)) continue;
    // 密钥留空 = 保持原值，避免前端回显后误清空
    if (SECRET_KEYS.has(key) && String(patch[key] == null ? '' : patch[key]).trim() === '') continue;
    clean[key] = coerce(key, patch[key]);
  }
  if (!Object.keys(clean).length) throw new Error('没有可保存的设置项');
  const now = appDb.nowSec();
  const up = db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  );
  db.exec('BEGIN');
  try {
    for (const key of Object.keys(clean)) {
      const v = typeof clean[key] === 'boolean' ? (clean[key] ? '1' : '0') : String(clean[key]);
      up.run(key, v, now);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  cache = null; cacheAt = 0;
  const changed = Object.keys(clean);
  if (actor) {
    db.prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)')
      .run(now, actor, 'settings.update', 'platform', changed.join(','));
  }
  return Object.assign({ changed }, publicSettings());
}

/** 前端可安全拿到的设置：密钥只返回是否已设置 */
function publicSettings() {
  const s = Object.assign({}, all(true));
  const secrets = {};
  for (const key of SECRET_KEYS) {
    secrets[key + '_set'] = !!String(s[key] || '');
    s[key] = '';
  }
  return { settings: s, secrets };
}

function payload() {
  const p = publicSettings();
  return { ok: true, defaults: DEFAULTS, settings: p.settings, secrets: p.secrets };
}

module.exports = { DEFAULTS, TYPES, all, get, update, payload, invalidate: () => { cache = null; cacheAt = 0; } };
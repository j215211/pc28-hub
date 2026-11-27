'use strict';
/**
 * 连错邮件提醒
 *   - 每次开奖复核后检查单双 / 大小 / 双组的「当前连错」是否刚好达到阈值 X
 *   - 只在该期恰好触发一次，并写入 meta 去重；发送结果写审计日志
 *   - 邮件内容由后台模板渲染，失败不影响主流程
 */
const settings = require('./settings');
const mailer = require('./mailer');
const ledger = require('./predictionLog');
const auth = require('./auth');
const store = require('./store');

const MARKETS = {
  oe: { label: '单双', thresholdKey: 'mail_threshold_oe' },
  bs: { label: '大小', thresholdKey: 'mail_threshold_bs' },
  dg: { label: '双组', thresholdKey: 'mail_threshold_dg' },
};

let queue = [];
let sending = false;

function metaGet(key) {
  try {
    const r = ledger.getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return r ? String(r.value) : '';
  } catch (e) { return ''; }
}

function metaSet(key, value) {
  try {
    ledger.getDb().prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, String(value));
  } catch (e) { /* ignore */ }
}

function nowText() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function getRow(key, issue) {
  try {
    return ledger.getDb().prepare('SELECT * FROM predictions WHERE market = ? AND issue = ?').get(key, issue);
  } catch (e) { return null; }
}

function recentRows(key, limit) {
  try {
    const rows = ledger.getDb().prepare(
      'SELECT * FROM predictions WHERE market = ? AND settled = 1 ' +
      'ORDER BY CAST(issue AS INTEGER) DESC LIMIT ?'
    ).all(key, limit || 8);
    return rows.map((r) => ({
      issue: String(r.issue),
      pick: r.pick,
      actual: r.actual,
      sum: r.sum,
      hit: r.hit === 1,
    }));
  } catch (e) { return []; }
}

function cfgOf(s) {
  return {
    host: s.smtp_host,
    port: s.smtp_port,
    secure: !!s.smtp_secure,
    user: s.smtp_user,
    pass: s.smtp_pass,
    from: s.smtp_from || s.smtp_user,
    to: s.mail_to,
    replyTo: s.smtp_from || s.smtp_user,
  };
}

function varsFor(key, summary, row, s) {
  const mk = MARKETS[key];
  return {
    siteName: s.site_name || '开奖数据中枢',
    marketLabel: mk.label,
    marketKey: key,
    streak: summary && summary.streak ? summary.streak.len : '',
    threshold: s[mk.thresholdKey],
    issue: row.issue,
    targetIssue: row.issue,
    pick: row.pick || '—',
    actual: row.actual || '—',
    sum: row.sum == null ? '—' : row.sum,
    hitRate: summary && summary.hitRate != null ? summary.hitRate + '%' : '—',
    bestMiss: summary ? summary.bestMiss : 0,
    time: nowText(),
    rows: mailer.rowsHtml(recentRows(key, 8)),
  };
}

async function sendTrigger(key, summary, row, s) {
  const mk = MARKETS[key];
  const vars = varsFor(key, summary, row, s);
  const subject = mailer.render(s.mail_subject || '【{{siteName}}】{{marketLabel}}连错 {{streak}} 期提醒', vars)
    .replace(/<[^>]+>/g, '').slice(0, 180);
  const html = mailer.render(s.mail_template, vars);
  const cfg = cfgOf(s);
  cfg.subject = subject;
  cfg.html = html;
  return mailer.send(cfg);
}

function flush() {
  if (sending) return;
  const job = queue.shift();
  if (!job) return;
  sending = true;
  Promise.resolve()
    .then(job)
    .catch((e) => console.error('[mail] ' + e.message))
    .finally(() => {
      sending = false;
      if (queue.length) setImmediate(flush);
    });
}

function audit(action, detail) {
  try { auth.audit('system', action, 'mail', detail); } catch (e) { /* ignore */ }
}

function checkSettled(settled) {
  if (!settled || !settled.length) return;
  let s;
  try { s = settings.all(true); } catch (e) { return; }
  if (!s.mail_enabled) return;

  const touched = new Set(settled.map((r) => r.market));
  for (const key of Object.keys(MARKETS)) {
    if (!touched.has(key)) continue;
    const mk = MARKETS[key];
    const threshold = Number(s[mk.thresholdKey]) || 0;
    const flagKey = 'mail_streak_' + key;
    const missRows = settled.filter((r) => r.market === key && !r.hit)
      .sort((a, b) => Number(b.issue) - Number(a.issue));
    const hitNow = settled.some((r) => r.market === key && r.hit);

    // 命中即结束本轮连错，下一次连错可再次提醒
    if (hitNow) { metaSet(flagKey, '0'); continue; }
    if (threshold <= 0 || !missRows.length) continue;
    if (metaGet(flagKey) === '1') continue;

    let summary;
    try { summary = ledger.summaryOf(key); } catch (e) { continue; }
    if (!summary || !summary.streak || summary.streak.dir !== 'miss') continue;
    if (summary.streak.len < threshold) continue;

    // 发送失败后最多每 10 分钟重试一次，避免开奖周期内反复连接
    const tryAt = Number(metaGet('mail_try_' + key)) || 0;
    if (Date.now() - tryAt < 10 * 60 * 1000) continue;
    metaSet('mail_try_' + key, String(Date.now()));

    const triggerRow = missRows[0];
    // 以主表最新记录为准，避免与手工清理后的状态错位
    const row = getRow(key, triggerRow.issue) || triggerRow;
    const tip = mk.label + ' 连错 ' + summary.streak.len + ' 期 @ ' + triggerRow.issue;
    metaSet('mail_alert_' + key + '_at', String(Date.now()));

    queue.push(async () => {
      try {
        const r = await sendTrigger(key, summary, {
          issue: String(row.issue),
          pick: row.pick,
          actual: row.actual,
          sum: row.sum,
        }, s);
        metaSet(flagKey, '1');
        const msg = tip + ' → ' + (r.to || []).join(', ');
        metaSet('mail_last', JSON.stringify({ at: Date.now(), ok: true, market: key, issue: triggerRow.issue, to: r.to || [], msg }));
        audit('mail.alert', msg);
        console.log('[mail] 已发送提醒：' + msg);
      } catch (e) {
        metaSet('mail_last', JSON.stringify({ at: Date.now(), ok: false, market: key, issue: triggerRow.issue, msg: e.message }));
        audit('mail.alert_fail', tip + ' → ' + e.message);
        console.error('[mail] 提醒发送失败：' + tip + ' · ' + e.message);
      }
    });
    setImmediate(flush);
  }
}

async function sendTest(extraTo) {
  const s = settings.all(true);
  const cfg = cfgOf(s);
  if (extraTo) cfg.to = extraTo;
  if (!cfg.host) throw new Error('请先保存 SMTP 服务器地址');
  if (!mailer.splitAddrs(cfg.to).length) throw new Error('请先保存收件人邮箱');
  const vars = mailer.sampleVars();
  vars.siteName = s.site_name || vars.siteName;
  vars.time = nowText();
  vars.rows = mailer.rowsHtml(recentRows('dg', 6));
  cfg.subject = mailer.render(s.mail_subject || '【{{siteName}}】{{marketLabel}}连错 {{streak}} 期提醒', vars)
    .replace(/<[^>]+>/g, '').slice(0, 180);
  cfg.html = mailer.render(s.mail_template, vars);
  const r = await mailer.send(cfg);
  metaSet('mail_last', JSON.stringify({ at: Date.now(), ok: true, market: 'test', issue: '', to: r.to || [], msg: '测试邮件' }));
  audit('mail.test', '测试邮件 → ' + (r.to || []).join(', '));
  return r;
}

function preview(template) {
  return { ok: true, html: mailer.previewHtml(template) };
}

function status() {
  const s = settings.all(true);
  let last = null;
  try { last = JSON.parse(metaGet('mail_last') || 'null'); } catch (e) { last = null; }
  return {
    ok: true,
    enabled: !!s.mail_enabled,
    thresholds: {
      oe: Number(s.mail_threshold_oe) || 0,
      bs: Number(s.mail_threshold_bs) || 0,
      dg: Number(s.mail_threshold_dg) || 0,
    },
    configured: !!String(s.smtp_host || '').trim() && mailer.splitAddrs(s.mail_to).length > 0,
    hasPass: !!String(s.smtp_pass || ''),
    last,
  };
}

module.exports = { checkSettled, sendTest, preview, status, MARKETS };
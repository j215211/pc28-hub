'use strict';
/**
 * 极简 SMTP 邮件发送（零第三方依赖）
 *   - 465 直连 TLS；25 / 587 可选 STARTTLS
 *   - AUTH LOGIN / AUTH PLAIN
 *   - HTML + 纯文本双格式，内联样式，适配邮箱客户端
 *   - 模板占位符：{{key}} 自动 HTML 转义；{{{key}}} 原样输出（用于预生成表格）
 */
const net = require('net');
const tls = require('tls');
const os = require('os');
const crypto = require('crypto');

const TIMEOUT_MS = 18000;

/* ---------------- 模板 ---------------- */
const DEFAULT_TEMPLATE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{siteName}} · 连错提醒</title>
</head>
<body style="margin:0;padding:0;background:#eef3f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans SC','Microsoft YaHei',Arial,sans-serif;color:#1f2d3d;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef3f9;padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 12px 32px rgba(31,45,61,.10);">
        <tr>
          <td style="background:linear-gradient(135deg,#0f2b4d 0%,#124a73 58%,#0d7a86 100%);padding:26px 28px;">
            <div style="font-size:11px;letter-spacing:2.4px;color:#8fd8e3;font-weight:700;">{{siteName}} · SYSTEM ALERT</div>
            <div style="margin-top:8px;font-size:24px;line-height:1.3;font-weight:800;color:#ffffff;">{{marketLabel}}连错 {{streak}} 期提醒</div>
            <div style="margin-top:8px;font-size:12.5px;color:#c9e6ef;">触发阈值 X = {{threshold}} · 第 {{issue}} 期开奖复核后触发</div>
          </td>
        </tr>
        <tr>
          <td style="padding:24px 28px 8px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td width="33.33%" style="padding:0 6px 0 0;">
                  <div style="background:#f4f8fc;border:1px solid #e2ecf6;border-radius:12px;padding:14px 12px;">
                    <div style="font-size:11px;color:#7b8ea6;letter-spacing:1px;">当前连错</div>
                    <div style="margin-top:6px;font-size:26px;font-weight:800;color:#d64545;">{{streak}}<span style="font-size:12px;color:#7b8ea6;font-weight:600;"> 期</span></div>
                  </div>
                </td>
                <td width="33.33%" style="padding:0 3px;">
                  <div style="background:#f4f8fc;border:1px solid #e2ecf6;border-radius:12px;padding:14px 12px;">
                    <div style="font-size:11px;color:#7b8ea6;letter-spacing:1px;">本期预测</div>
                    <div style="margin-top:6px;font-size:22px;font-weight:800;color:#124a73;">{{pick}}</div>
                  </div>
                </td>
                <td width="33.33%" style="padding:0 0 0 6px;">
                  <div style="background:#f4f8fc;border:1px solid #e2ecf6;border-radius:12px;padding:14px 12px;">
                    <div style="font-size:11px;color:#7b8ea6;letter-spacing:1px;">累计命中率</div>
                    <div style="margin-top:6px;font-size:22px;font-weight:800;color:#0d7a86;">{{hitRate}}</div>
                  </div>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:14px 28px 0;">
            <div style="font-size:13px;line-height:1.85;color:#40566f;">
              第 <b style="color:#124a73;">{{issue}}</b> 期开奖和值 <b>{{sum}}</b>（{{actual}}），本站{{marketLabel}}预测
              <b style="color:#d64545;">{{pick}}</b> 未命中，当前已连续 <b style="color:#d64545;">{{streak}}</b> 期未中。
              建议结合近况谨慎参考，必要时暂停并观察。
            </div>
          </td>
        </tr>
        <tr>
          <td style="padding:20px 28px 4px;">
            <div style="font-size:12px;font-weight:700;color:#124a73;letter-spacing:1.2px;margin-bottom:8px;">近期记录 · RECENT</div>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:12.5px;">
              <tr style="background:#f4f8fc;color:#7b8ea6;">
                <th align="left" style="padding:9px 10px;border-bottom:1px solid #e2ecf6;">期号</th>
                <th align="left" style="padding:9px 10px;border-bottom:1px solid #e2ecf6;">预测</th>
                <th align="left" style="padding:9px 10px;border-bottom:1px solid #e2ecf6;">开奖</th>
                <th align="right" style="padding:9px 10px;border-bottom:1px solid #e2ecf6;">结果</th>
              </tr>
              {{{rows}}}
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:18px 28px 24px;">
            <div style="border-top:1px dashed #dbe7f3;padding-top:14px;font-size:11.5px;line-height:1.8;color:#8a9bb0;">
              发送时间：{{time}} · 触发玩法：{{marketLabel}}（{{marketKey}}）<br>
              本邮件由 {{siteName}} 自动发送，仅作数据研究提醒，不构成任何投注建议。请勿直接回复。
            </div>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function render(template, vars) {
  const src = String(template == null || template === '' ? DEFAULT_TEMPLATE : template);
  return src
    .replace(/\{\{\{\s*([a-zA-Z0-9_]+)\s*\}\}\}/g, (m, key) => (
      Object.prototype.hasOwnProperty.call(vars || {}, key) ? String(vars[key] == null ? '' : vars[key]) : ''
    ))
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, key) => (
      Object.prototype.hasOwnProperty.call(vars || {}, key) ? escapeHtml(vars[key]) : ''
    ));
}

function textOf(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(tr|div|p|h1|h2|h3|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

function rowsHtml(rows) {
  if (!rows || !rows.length) {
    return '<tr><td colspan="4" style="padding:12px 10px;color:#8a9bb0;text-align:center;">暂无记录</td></tr>';
  }
  return rows.map((r) => {
    const hit = r.hit === true;
    return '<tr>' +
      '<td style="padding:9px 10px;border-bottom:1px solid #edf3f9;font-family:ui-monospace,Consolas,monospace;color:#40566f;">' + escapeHtml(r.issue) + '</td>' +
      '<td style="padding:9px 10px;border-bottom:1px solid #edf3f9;color:#124a73;font-weight:700;">' + escapeHtml(r.pick || '—') + '</td>' +
      '<td style="padding:9px 10px;border-bottom:1px solid #edf3f9;color:#40566f;">' + escapeHtml(r.actual || '—') + (r.sum == null ? '' : ' · ' + escapeHtml(r.sum)) + '</td>' +
      '<td align="right" style="padding:9px 10px;border-bottom:1px solid #edf3f9;font-weight:700;color:' + (hit ? '#1a9f6a' : '#d64545') + ';">' + (hit ? '命中' : '未中') + '</td>' +
      '</tr>';
  }).join('');
}

function sampleRows() {
  return [
    { issue: '3511701', pick: '大双+小双', actual: '小双', sum: 12, hit: false },
    { issue: '3511700', pick: '大双+小双', actual: '大双', sum: 18, hit: true },
    { issue: '3511699', pick: '大单+小单', actual: '大单', sum: 21, hit: true },
    { issue: '3511698', pick: '大双+小双', actual: '小单', sum: 9, hit: false },
    { issue: '3511697', pick: '大双+小双', actual: '小双', sum: 10, hit: true },
  ];
}

function sampleVars() {
  return {
    siteName: '52·开奖数据中枢',
    marketLabel: '双组',
    marketKey: 'dg',
    streak: '3',
    threshold: '3',
    issue: '3511701',
    targetIssue: '3511702',
    pick: '大双+小双',
    actual: '小单',
    sum: '9',
    hitRate: '58.6%',
    time: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19),
    rows: rowsHtml(sampleRows()),
  };
}

function previewHtml(customTemplate, extra) {
  const vars = Object.assign(sampleVars(), extra || {});
  if (!vars.rows) vars.rows = rowsHtml(sampleRows());
  return render(customTemplate, vars);
}

/* ---------------- SMTP ---------------- */
function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function wrap76(s) { return String(s).replace(/(.{1,76})/g, '$1\r\n'); }
function addrOf(v) {
  const s = String(v || '').trim();
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim();
}
function splitAddrs(v) {
  return String(v || '').split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
}

function message({ from, to, subject, html, text, replyTo }) {
  const domain = (addrOf(from).split('@')[1] || os.hostname() || 'localhost').replace(/[^\w.-]/g, '');
  const boundary = 'pc28_' + crypto.randomBytes(12).toString('hex');
  const msgId = '<' + Date.now().toString(36) + '.' + crypto.randomBytes(6).toString('hex') + '@' + domain + '>';
  const date = new Date().toUTCString();
  const headers = [
    'Date: ' + date,
    'From: ' + from,
    'To: ' + to.join(', '),
    'Subject: =?UTF-8?B?' + b64(subject || '系统提醒') + '?=',
    'Message-ID: ' + msgId,
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
  ];
  if (replyTo) headers.push('Reply-To: ' + replyTo);
  const body =
    '\r\n--' + boundary + '\r\n' +
    'Content-Type: text/plain; charset=UTF-8\r\n' +
    'Content-Transfer-Encoding: base64\r\n\r\n' +
    wrap76(b64(text || textOf(html))) + '\r\n' +
    '\r\n--' + boundary + '\r\n' +
    'Content-Type: text/html; charset=UTF-8\r\n' +
    'Content-Transfer-Encoding: base64\r\n\r\n' +
    wrap76(b64(html)) + '\r\n' +
    '--' + boundary + '--\r\n';
  return headers.join('\r\n') + '\r\n' + body;
}

class SmtpSession {
  constructor(socket, host) {
    this.host = host;
    this.buf = '';
    this.lines = [];
    this.waiters = [];
    this.errors = [];
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    this.buf = '';
    this.lines = [];
    socket.setTimeout(TIMEOUT_MS);
    socket.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, '');
        this.buf = this.buf.slice(idx + 1);
        this.lines.push(line);
      }
      this.pump();
    });
    socket.on('timeout', () => this.fail(new Error('SMTP 连接超时')));
    socket.on('error', (e) => this.fail(e));
    socket.on('close', () => {
      if (!this.closed) this.fail(new Error('SMTP 连接已关闭'));
    });
  }

  fail(err) {
    this.closed = true;
    while (this.waiters.length) {
      const w = this.waiters.shift();
      w.reject(err);
    }
  }

  pump() {
    while (this.waiters.length && this.lines.length) {
      const idx = this.lines.findIndex((l) => /^\d{3} /.test(l));
      if (idx < 0) return;
      const part = this.lines.splice(0, idx + 1);
      const code = Number(part[part.length - 1].slice(0, 3));
      this.waiters.shift().resolve({ code, lines: part, text: part.join('\n') });
    }
  }

  read() {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.pump();
    });
  }

  async cmd(line, expect) {
    if (line != null) this.socket.write(line + '\r\n');
    const r = await this.read();
    if (expect != null && !expect.includes(r.code)) {
      throw new Error('SMTP 返回 ' + r.code + '：' + r.text.split('\n').slice(-1)[0]);
    }
    return r;
  }

  async upgrade() {
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('error');
    plain.removeAllListeners('timeout');
    plain.removeAllListeners('close');
    await new Promise((resolve, reject) => {
      const secure = tls.connect({ socket: plain, servername: this.host }, () => {
        secure.removeListener('error', reject);
        resolve(secure);
      });
      secure.once('error', reject);
    }).then((secure) => {
      this.attach(secure);
      return secure;
    });
  }

  close() {
    this.closed = true;
    try { this.socket.write('QUIT\r\n'); } catch (e) { /* ignore */ }
    setTimeout(() => { try { this.socket.destroy(); } catch (e) { /* ignore */ } }, 200).unref?.();
  }
}

function openSocket(host, port, secure) {
  return new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    const sock = secure
      ? tls.connect({ host, port, servername: host }, () => {
        sock.removeListener('error', onError);
        resolve(sock);
      })
      : net.connect({ host, port }, () => {
        sock.removeListener('error', onError);
        resolve(sock);
      });
    sock.setTimeout(TIMEOUT_MS);
    sock.once('error', onError);
    sock.once('timeout', () => reject(new Error('连接 ' + host + ':' + port + ' 超时')));
  });
}

async function send(cfg) {
  const host = String(cfg.host || '').trim();
  const port = Number(cfg.port) || (cfg.secure ? 465 : 587);
  const secure = !!cfg.secure;
  const user = String(cfg.user || '').trim();
  const pass = String(cfg.pass || '');
  const from = String(cfg.from || '').trim() || (user || 'no-reply@localhost');
  const recips = splitAddrs(cfg.to);
  if (!host) throw new Error('未配置 SMTP 服务器地址');
  if (!recips.length) throw new Error('未配置收件人');
  if (!addrOf(from) || addrOf(from).indexOf('@') < 0) throw new Error('发件人地址无效');

  const socket = await openSocket(host, port, secure);
  const s = new SmtpSession(socket, host);
  const greeting = await s.read();
  if (greeting.code !== 220) throw new Error('SMTP 拒绝连接：' + greeting.text);

  const ehloName = os.hostname().replace(/[^\w.-]/g, '') || 'localhost';
  let ehlo = await s.cmd('EHLO ' + ehloName, [250]);
  const caps = ehlo.text.toUpperCase();
  if (!secure && /STARTTLS/.test(caps)) {
    await s.cmd('STARTTLS', [220]);
    await s.upgrade();
    ehlo = await s.cmd('EHLO ' + ehloName, [250]);
  }

  if (user) {
    const capText = ehlo.text.toUpperCase();
    const authLine = (capText.match(/AUTH[ =]([^\n]+)/) || [])[1] || '';
    if (/PLAIN/.test(authLine) && !/LOGIN/.test(authLine)) {
      await s.cmd('AUTH PLAIN ' + b64('\u0000' + user + '\u0000' + pass), [235]);
    } else {
      await s.cmd('AUTH LOGIN', [334]);
      await s.cmd(b64(user), [334]);
      await s.cmd(b64(pass), [235]);
    }
  }

  await s.cmd('MAIL FROM:<' + addrOf(from) + '>', [250]);
  for (const r of recips) {
    await s.cmd('RCPT TO:<' + addrOf(r) + '>', [250, 251]);
  }
  await s.cmd('DATA', [354]);
  const raw = message({
    from,
    to: recips,
    subject: cfg.subject,
    html: cfg.html,
    text: cfg.text,
    replyTo: cfg.replyTo,
  });
  const data = raw.replace(/\r\n\./g, '\r\n..');
  s.socket.write(data + (data.endsWith('\r\n') ? '' : '\r\n') + '.\r\n');
  const done = await s.read();
  if (done.code !== 250) throw new Error('邮件发送失败：' + done.text);
  s.close();
  return { ok: true, to: recips, response: done.text.split('\n').slice(-1)[0] };
}

module.exports = {
  DEFAULT_TEMPLATE,
  render,
  previewHtml,
  sampleVars,
  rowsHtml,
  textOf,
  send,
  splitAddrs,
};
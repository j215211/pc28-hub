'use strict';
/**
 * 休市窗口（默认每日 18:58 – 19:33，可在后台设置）
 * 窗口内停止一切上游拉取；时间按北京时间（UTC+8）计算。
 */
const settings = require('./settings');

const OFFSET = 8 * 3600 * 1000;

function parts(ts) {
  const d = new Date(ts + OFFSET);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  return {
    y, m, day,
    sec: d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds(),
    dayStart: Date.UTC(y, m, day) - OFFSET,
  };
}

function parseHM(s, fallback) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s || ''));
  if (!m) return fallback;
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

function fmt(ts) {
  if (!ts) return null;
  const d = new Date(ts + OFFSET);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' +
    p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}

function state(ts) {
  const now = typeof ts === 'number' ? ts : Date.now();
  const s = settings.all();
  const startTxt = s.market_close_start || '18:58';
  const endTxt = s.market_close_end || '19:33';
  const startSec = parseHM(startTxt, 18 * 3600 + 58 * 60);
  const endSec = parseHM(endTxt, 19 * 3600 + 33 * 60);
  const p = parts(now);
  const enabled = !!s.market_close_enabled && startSec !== endSec;

  let closed = false;
  let resumeAt = 0;
  let nextStart = 0;

  if (enabled) {
    const todayStart = p.dayStart;
    const tomorrowStart = todayStart + 24 * 3600 * 1000;
    if (startSec < endSec) {
      if (p.sec < startSec) {
        nextStart = todayStart + startSec * 1000;
      } else if (p.sec < endSec) {
        closed = true;
        resumeAt = todayStart + endSec * 1000;
        nextStart = tomorrowStart + startSec * 1000;
      } else {
        nextStart = tomorrowStart + startSec * 1000;
      }
    } else {
      // 跨零点窗口
      if (p.sec >= startSec) {
        closed = true;
        resumeAt = tomorrowStart + endSec * 1000;
        nextStart = tomorrowStart + startSec * 1000;
      } else if (p.sec < endSec) {
        closed = true;
        resumeAt = todayStart + endSec * 1000;
        nextStart = todayStart + startSec * 1000;
      } else {
        nextStart = todayStart + startSec * 1000;
      }
    }
  }

  return {
    enabled,
    closed,
    start: startTxt,
    end: endTxt,
    now,
    nowText: fmt(now),
    resumeAt: closed ? resumeAt : 0,
    resumeText: closed ? fmt(resumeAt) : null,
    nextStart: closed ? 0 : nextStart,
    nextStartText: !closed && nextStart ? fmt(nextStart) : null,
    remainSec: closed ? Math.max(0, Math.ceil((resumeAt - now) / 1000)) : 0,
    nextInSec: !closed && nextStart ? Math.max(0, Math.ceil((nextStart - now) / 1000)) : 0,
    label: closed ? '休市' : '采集中',
    hint: closed
      ? '休市中 · ' + endTxt + ' 恢复采集'
      : (enabled ? '每日 ' + startTxt + ' – ' + endTxt + ' 休市' : '未启用休市'),
    settings: {
      enabled: !!s.market_close_enabled,
      start: startTxt,
      end: endTxt,
    },
  };
}

function isClosed() {
  return state().closed;
}

module.exports = { state, isClosed, fmt };
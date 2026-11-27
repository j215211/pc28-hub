'use strict';
/**
 * 上游数据通道 —— 52开奖网（521kj.app）公开接口
 * 优先接口域名直连；被拦截时降级为「IP 直连 + Host 头」。
 */
const https = require('https');
const dns = require('dns');

const API_BASE = 'https://jideoe88l.dgugjg0.com/api';
const LOTTERY_ID = '10301';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Referer: 'https://521kj.app/pc/',
  Accept: 'application/json, text/plain, */*',
  'Accept-Encoding': 'gzip, deflate',
};

let ipCache = null;
function resolveIp() {
  if (ipCache) return Promise.resolve(ipCache);
  return new Promise((resolve) => {
    dns.lookup('jideoe88l.dgugjg0.com', { family: 4 }, (err, ip) => {
      ipCache = err ? null : ip;
      resolve(ipCache);
    });
  });
}

function httpsGetRaw(ip, path) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: ip,
      port: 443,
      path,
      method: 'GET',
      headers: Object.assign({ Host: 'jideoe88l.dgugjg0.com' }, HEADERS),
      rejectUnauthorized: false,
      servername: undefined, // 不发送 SNI，规避域名拦截
      timeout: 15000,
    }, (res) => {
      if (res.statusCode >= 400) {
        res.resume();
        return reject(new Error('http-' + res.statusCode));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function getJSON(relPath, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const path = relPath + (qs ? '?' + qs : '');

  // 1) 域名直连
  try {
    const res = await fetch(API_BASE + path, {
      headers: HEADERS,
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return await res.json();
    throw new Error('http-' + res.status);
  } catch (e1) {
    // 2) IP + Host 直连
    const ip = await resolveIp();
    if (!ip) throw new Error('上游不可达：' + e1.message);
    const body = await httpsGetRaw(ip, '/api' + path);
    return JSON.parse(body);
  }
}

function siteTimeInfo() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** 最新一期信息 */
async function latestInfo() {
  const r = await getJSON('/lottery/getDrawInfo', { id: LOTTERY_ID });
  if (!r || r.code !== 0 || !r.data || !r.data.issue) throw new Error('getDrawInfo 返回异常');
  return r.data;
}

/** 分页开奖列表 */
async function drawPage(page = 1, limit = 60, date = '') {
  const params = { id: LOTTERY_ID, page, limit };
  if (date) params.date = date;
  const r = await getJSON('/lottery/getDrawData', params);
  if (!r || r.code !== 0 || !r.data || !Array.isArray(r.data.list)) throw new Error('getDrawData 返回异常');
  return r.data;
}

module.exports = { latestInfo, drawPage, siteTimeInfo, LOTTERY_ID };
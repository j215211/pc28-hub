'use strict';
/**
 * 统计分析：输入数组均为「新 → 旧」排序
 */

function windowDraws(draws, n) {
  return n > 0 ? draws.slice(0, n) : draws;
}

function currentStreak(draws, key) {
  if (!draws.length) return 0;
  const first = !!draws[0][key];
  let len = 0;
  for (const d of draws) {
    if (!!d[key] !== first) break;
    len++;
  }
  return first ? len : -len;
}

function longestStreak(draws, key) {
  let best = 0, bestDir = true, cur = 0, curDir = null;
  const asc = draws.slice().reverse();
  for (const d of asc) {
    const v = !!d[key];
    if (curDir === null || v === curDir) { curDir = v; cur++; }
    else { curDir = v; cur = 1; }
    if (cur > best) { best = cur; bestDir = v; }
  }
  return { dir: bestDir ? (key === 'big' ? '大' : '单') : (key === 'big' ? '小' : '双'), len: best };
}

function digitOmission(draws) {
  const omit = new Array(10).fill(null);
  let left = 10;
  for (let i = 0; i < draws.length; i++) {
    for (const n of draws[i].num) {
      if (omit[n] === null) { omit[n] = i; left--; }
    }
    if (left === 0) break;
  }
  const len = draws.length;
  return omit.map((v) => (v === null ? len : v));
}

function analyzeWindow(draws) {
  const n = draws.length;
  const sumDist = new Array(28).fill(0);
  const digitFreq = new Array(10).fill(0);
  const combo = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  const shape = { 豹子: 0, 顺子: 0, 对子: 0, 普通: 0 };
  let big = 0, odd = 0, sumTotal = 0;

  for (const d of draws) {
    sumDist[d.sum]++;
    digitFreq[d.num[0]]++;
    digitFreq[d.num[1]]++;
    digitFreq[d.num[2]]++;
    combo[d.combo] = (combo[d.combo] || 0) + 1;
    shape[d.shape] = (shape[d.shape] || 0) + 1;
    if (d.big) big++;
    if (d.odd) odd++;
    sumTotal += d.sum;
  }

  const pct = (v) => (n ? Math.round((v * 1000) / n) / 10 : 0);
  return {
    count: n,
    big,
    small: n - big,
    bigPct: pct(big),
    odd,
    even: n - odd,
    oddPct: pct(odd),
    avgSum: n ? Math.round((sumTotal / n) * 100) / 100 : 0,
    combo,
    shape,
    sumDist,
    digitFreq,
    digitOmit: digitOmission(draws),
    streakBig: currentStreak(draws, 'big'),
    streakOdd: currentStreak(draws, 'odd'),
    maxStreakBig: longestStreak(draws, 'big'),
    maxStreakOdd: longestStreak(draws, 'odd'),
  };
}

function trendSeries(draws, n = 120) {
  const win = draws.slice(0, n).reverse();
  const out = { issues: [], sums: [], big: [], odd: [], time: [], num: [], combo: [] };
  for (const d of win) {
    out.issues.push(d.issue);
    out.sums.push(d.sum);
    out.big.push(d.big ? 1 : 0);
    out.odd.push(d.odd ? 1 : 0);
    out.time.push(d.time.slice(11, 16));
    out.num.push(d.num);
    out.combo.push(d.combo);
  }
  return out;
}

function hourProfile(draws) {
  const buckets = Array.from({ length: 24 }, () => ({ n: 0, sum: 0, big: 0, odd: 0 }));
  for (const d of draws) {
    const h = parseInt(d.time.slice(11, 13), 10);
    if (isNaN(h) || h < 0 || h > 23) continue;
    const b = buckets[h];
    b.n++;
    b.sum += d.sum;
    if (d.big) b.big++;
    if (d.odd) b.odd++;
  }
  return buckets.map((v, h) => ({
    hour: h,
    count: v.n,
    avgSum: v.n ? Math.round((v.sum / v.n) * 10) / 10 : null,
    bigPct: v.n ? Math.round((v.big * 1000) / v.n) / 10 : null,
    oddPct: v.n ? Math.round((v.odd * 1000) / v.n) / 10 : null,
  }));
}

function dayCompare(draws, today, yesterday) {
  const t = [], y = [];
  for (const d of draws) {
    const day = d.time.slice(0, 10);
    if (day === today) t.push(d);
    else if (day === yesterday) y.push(d);
  }
  const pack = (list) => {
    const n = list.length;
    let big = 0, odd = 0, sum = 0;
    for (const d of list) { if (d.big) big++; if (d.odd) odd++; sum += d.sum; }
    return {
      count: n,
      bigPct: n ? Math.round((big * 1000) / n) / 10 : null,
      oddPct: n ? Math.round((odd * 1000) / n) / 10 : null,
      avgSum: n ? Math.round((sum / n) * 100) / 100 : null,
      lastIssue: n ? list[0].issue : null, // 新→旧，首条即最新
    };
  };
  return { today: pack(t), yesterday: pack(y) };
}

module.exports = { windowDraws, analyzeWindow, trendSeries, hourProfile, dayCompare };
/* ============================================================
   52·开奖数据中枢 — 前端逻辑
   ============================================================ */
(function () {
  'use strict';

  const API = '/api';
  const DRAW_INTERVAL = 210; // 秒

  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.prototype.slice.call((el || document).querySelectorAll(s));

  const state = {
    overview: null,
    live: null,
    offset: 0,            // 服务器时间 - 本地时间
    target: 0,            // 下期开奖时间戳
    interval: DRAW_INTERVAL,
    auto: true,
    busy: false,
    lastIssue: null,
    hist: { page: 1, limit: 20, q: '', size: 'all', parity: 'all' },
    charts: {},
    histRowsKey: '',
    panelSig: '',
    pollTimer: null,
    tickTimer: null,
    market: null,
    user: null,
    resumeAt: 0,
    resumeKick: 0,
    formula: { data: null, tab: 'top', market: 'oe', timer: null, loading: false },
    pred: { data: null, market: 'oe', loading: false },
    builtin: { data: null, loading: false, projHorizon: 8, projRunId: null, projBusy: false },
    trend: { data: null, market: 'oe', range: 30, sel: [], loading: false, timer: null },
    rhythm: { data: null, market: 'oe', loading: false, timer: null, sort: { key: '', dir: 'desc' }, shadowOpen: false, algoMkt: 'all', algoSort: 'rate', history: { open: false, page: 0, total: 0, loading: false, rows: [], error: '', clearing: false, armed: false, clearTimer: null }, schemeHist: { open: false, name: '', page: 0, total: 0, loading: false, rows: [], summary: null, error: '', clearing: false, armed: false, clearTimer: null }, shadowHist: { open: false, track: 'review_oe', name: '', sub: '', baseline: '', page: 0, total: 0, loading: false, rows: [], error: '', clearing: false, armed: false, clearTimer: null } },
    fusion: { data: null, loading: false, timer: null, history: { open: false, result: 'all', page: 0, total: 0, rows: [], loading: false, error: '', clearing: false, armed: false, clearTimer: null } },
    scratch: { enabled: null, issue: '', layer: null, modalLayer: null },
    sim: {
      data: null, loading: false, timer: null,
      checked: [],
      history: { open: false, tab: 'sessions', lane: 'all', kind: 'all', result: 'all', status: 'all', session: 0, sessionName: '', sessionSeq: 0, laneLabel: '', page: 0, total: 0, rows: [], loading: false, error: '' },
      mon: { open: false, loading: false, catalog: null, q: '', picked: {}, creating: false, error: '' },
    },
  };

  /* ---------------- 工具 ---------------- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtInt = (n) => (n === null || n === undefined || isNaN(n)) ? '--' : Number(n).toLocaleString('zh-CN');

  function parseSiteTime(str) {
    if (!str) return 0;
    const t = Date.parse(str.replace(' ', 'T') + '+08:00');
    return isNaN(t) ? 0 : t;
  }

  function serverNow() { return Date.now() + state.offset; }

  /** 单期周期：优先用「下期时间 - 本期时间」推算，默认 210 秒 */
  function calcInterval(info) {
    if (!info) return DRAW_INTERVAL;
    const next = parseSiteTime(info.next), cur = parseSiteTime(info.time);
    if (next && cur && next > cur) {
      const d = Math.round((next - cur) / 1000);
      if (d >= 60 && d <= 900) return d;
    }
    return DRAW_INTERVAL;
  }

  function clipTime(str, withDate) {
    if (!str) return '——';
    const t = str.replace(/-/g, '/');
    return withDate === false ? t.slice(11, 19) : t.slice(5, 19);
  }

  function splitTime(str) {
    if (!str) return { date: '', clock: '——' };
    const t = String(str).replace(/-/g, '/');
    return { date: t.slice(5, 10), clock: t.slice(11, 19) };
  }

  function toast(msg, type) {
    const stack = $('#toastStack');
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' error' : '');
    el.innerHTML = '<i class="t-dot"></i><span></span>';
    el.lastElementChild.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 320);
    }, 3600);
  }

  function progress(on) {
    const bar = $('#progressStrip');
    if (on) {
      bar.classList.add('on');
      bar.style.width = '18%';
      setTimeout(() => { if (bar.classList.contains('on')) bar.style.width = '64%'; }, 260);
    } else {
      bar.style.width = '100%';
      setTimeout(() => {
        bar.classList.remove('on');
        bar.style.width = '0';
      }, 340);
    }
  }

  async function api(params, opts) {
    const query = Object.assign({}, params);
    const action = query.action;
    delete query.action;
    const qs = new URLSearchParams(query).toString();
    const init = { cache: 'no-store' };
    if (opts && opts.method) init.method = opts.method;
    if (opts && opts.body !== undefined) {
      init.method = init.method || 'POST';
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(API + '/' + action + (qs ? '?' + qs : ''), init);
    if (res.status === 401) {
      location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search);
      throw new Error('登录状态已失效');
    }
    if (res.status === 503) {
      let m = null;
      try { m = await res.json(); } catch (e) {}
      if (m && m.maintenance) { location.href = '/maintenance.html'; throw new Error('系统维护中'); }
    }
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const j = await res.json(); if (j && j.msg) msg = j.msg; } catch (e) {}
      throw new Error(msg);
    }
    const json = await res.json();
    if (json && json.ok === false) throw new Error(json.msg || '接口异常');
    return json;
  }

  /* ---------------- 休市 / 公告 / 账号 ---------------- */
  function closedSpanSec(m) {
    const st = (m.settings && m.settings.start) || m.start || '18:58';
    const en = (m.settings && m.settings.end) || m.end || '19:33';
    const parse = (t) => {
      const p = String(t).split(':').map(Number);
      return (p[0] || 0) * 3600 + (p[1] || 0) * 60;
    };
    let d = parse(en) - parse(st);
    if (d <= 0) d += 86400;
    return d;
  }

  function applyMarket(m) {
    if (!m) return;
    state.market = m;
    const strip = $('#marketStrip');
    if (strip) {
      strip.hidden = !m.closed;
      if (m.closed) {
        const end = m.end || (m.settings && m.settings.end) || '--:--';
        const sub = $('#msSub');
        if (sub) sub.textContent = ' · ' + end + ' 自动恢复';
      }
    }
    document.body.classList.toggle('market-closed', !!m.closed);
    const btn = $('#btnRefresh');
    if (btn) {
      btn.disabled = !!m.closed;
      btn.title = m.closed ? ('休市期间暂停上游拉取，' + (m.end || '') + ' 后恢复') : '立即同步上游数据';
    }
    const fp = $('#fpSync');
    if (fp) {
      fp.disabled = !!m.closed;
      fp.title = m.closed ? '休市期间算法数据暂停更新' : '刷新算法数据';
    }
    const lb = $('#liveBadge');
    if (lb) {
      lb.innerHTML = m.closed ? '<i class="dot dot-amber"></i>休市' : '<i class="dot dot-live"></i>LIVE';
      lb.classList.toggle('is-closed', !!m.closed);
    }
    tickCountdown();
  }

  function applySite(site) {
    if (!site) return;
    const strip = $('#noticeStrip');
    if (strip) {
      const txt = String(site.notice || '').trim();
      if (site.noticeEnabled && txt) {
        strip.hidden = false;
        $('#noticeText').textContent = txt;
      } else {
        strip.hidden = true;
      }
    }
    if (site.name) {
      document.title = site.name + ' | 加拿大PC28 实时分析终端';
      const h1 = document.querySelector('.brand-text h1');
      if (h1) h1.innerHTML = String(site.name).split('·').map(escHtml).join('<span class="brand-accent">·</span>');
    }
    if (site.sub) {
      const p = document.querySelector('.brand-text p');
      if (p) p.textContent = site.sub;
    }
  }

  /* ---------------- 数据加载 ---------------- */
  async function loadOverview(silent) {
    if (!silent) progress(true);
    try {
      const data = await api({ action: 'overview' });
      state.overview = data;
      state.offset = data.meta.serverTs - Date.now();
      const info = data.meta.latestInfo || {};
      state.target = parseSiteTime(info.next);
      state.interval = calcInterval(info);
      if (data.latest) state.lastIssue = String(data.latest.issue);
      renderAll(data);
      return data;
    } catch (e) {
      toast('概览加载失败：' + e.message, 'error');
      throw e;
    } finally {
      if (!silent) progress(false);
    }
  }

  async function loadHistory(page, opts) {
    opts = opts || {};
    const h = state.hist;
    if (page) h.page = page;
    try {
      const data = await api({
        action: 'history', page: h.page, limit: h.limit,
        q: h.q, size: h.size, parity: h.parity,
      });
      renderTable(data, opts);
      return data;
    } catch (e) {
      toast('明细加载失败：' + e.message, 'error');
      throw e;
    }
  }

  /* ---------------- 渲染：首屏 ---------------- */
  function renderAll(d) {
    applySite(d.meta.site);
    applyMarket(d.meta.market);
    applyPanels(d.meta.settings);
    renderLatest(d.latest, d);
    renderCountdownMeta(d.meta);
    renderInsights(d);
    renderCharts(d.charts, d.stats);
    $('#coverageChip').innerHTML = '<i class="dot dot-blue"></i>历史覆盖 ' +
      (d.meta.coverage.days || 0) + ' 天 / ' + fmtInt(d.meta.coverage.total) + ' 期';
    $('#lastSync').textContent = clipTime(d.meta.lastSync);
    $('#footSync').textContent = '最近同步 ' + clipTime(d.meta.lastSync, true);
  }

  /* ---------------- 渲染：后台卡片开关 → 前端显隐与重排 ---------------- */
  function applyPanels(settings) {
    const cards = (settings && settings.cards) || {};
    const on = (k) => (cards[k] === undefined ? true : !!cards[k]);
    const toggle = (el, show) => { if (el) el.hidden = !show; };

    const builtin = on('builtin');
    const projection = on('projection');
    const biPanel = $('#biPanel');
    toggle(document.querySelector('#biPanel .bi-head'), builtin);
    toggle(document.querySelector('#biPanel .bi-body'), builtin);
    toggle($('#biProj'), projection);
    toggle(biPanel, builtin || projection);
    if (biPanel) biPanel.classList.toggle('bi-solo-proj', projection && !builtin);

    const applyRow = (row, list) => {
      if (!row) return;
      let n = 0;
      list.forEach(([k, el]) => {
        if (!el) return;
        const show = on(k);
        el.hidden = !show;
        if (show) n++;
      });
      row.dataset.count = String(n);
      row.hidden = n === 0;
      return n;
    };
    const rowA = [['trend', $('#chartTrendPanel')], ['structure', $('#chartDonutPanel')]];
    const rowB = [['distribution', $('#chartSumPanel')], ['digit', $('#chartDigitPanel')], ['hour', $('#chartHourPanel')]];
    applyRow($('#chartRowA'), rowA);
    applyRow($('#chartRowB'), rowB);
    toggle($('#formulaTablePanel'), on('formula_detail'));
    toggle($('#drawHistoryPanel'), on('draw_history'));

    applyScratchSetting(settings ? settings.drawScratch : true);

    const sig = [builtin, projection]
      .concat(rowA.map(([k]) => on(k)))
      .concat(rowB.map(([k]) => on(k)))
      .concat([on('formula_detail'), on('draw_history')])
      .map((v) => (v ? 1 : 0)).join('');
    if (sig !== state.panelSig) {
      state.panelSig = sig;
      requestAnimationFrame(() => {
        Object.keys(state.charts).forEach((k) => {
          const ch = state.charts[k];
          if (ch && ch.getDom() && ch.getDom().offsetParent !== null) ch.resize();
        });
      });
    }
  }

  /* ---------------- 开奖刮奖图层 ---------------- */
  /**
   * 在 layer 上挂一块可刮开画布：边拖边擦，擦到哪里露出哪里的号码；
   * 只有点「直接显示」才整层淡出。返回控制器 { reveal(), reset(), done(), destroy() }。
   */
  function scratchSetup(layer, label) {
    if (!layer) return null;
    if (layer.__sc) layer.__sc.destroy();
    const canvas = layer.querySelector('canvas');
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    let dpr = 1, w = 0, h = 0, drawing = false, done = false, last = null;
    layer.hidden = false;
    layer.classList.remove('is-revealed');

    function paint() {
      const rect = layer.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      w = rect.width;
      h = rect.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, '#24405f');
      g.addColorStop(.5, '#15283e');
      g.addColorStop(1, '#0b1828');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      // 斜纹
      ctx.save();
      ctx.strokeStyle = 'rgba(126, 176, 240, .09)';
      ctx.lineWidth = 1;
      for (let x = -h; x < w + h; x += 14) {
        ctx.beginPath();
        ctx.moveTo(x, h);
        ctx.lineTo(x + h, 0);
        ctx.stroke();
      }
      ctx.restore();
      // 颗粒
      ctx.fillStyle = 'rgba(190, 220, 255, .08)';
      for (let i = 0; i < 80; i++) ctx.fillRect(Math.random() * w, Math.random() * h, 1.3, 1.3);
      // 文案
      const cx = w / 2, cy = h / 2;
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(216, 236, 255, .92)';
      ctx.font = '600 13px "Noto Sans SC", "PingFang SC", system-ui, sans-serif';
      ctx.fillText(label || '刮开开奖结果', cx, cy - 2);
      ctx.fillStyle = 'rgba(126, 162, 205, .88)';
      ctx.font = '10px "Noto Sans SC", "PingFang SC", system-ui, sans-serif';
      ctx.fillText('按住拖动刮开 · 新一期自动覆盖', cx, cy + 18);
    }

    function erase(e) {
      const rect = canvas.getBoundingClientRect();
      const p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const r = Math.max(16, Math.min(w, h) * 0.16);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000';
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
      if (last) {
        ctx.strokeStyle = 'rgba(0, 0, 0, 1)';
        ctx.lineWidth = r * 2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
      last = p;
    }

    function finish() {
      if (done) return;
      done = true;
      layer.classList.add('is-revealed');
      setTimeout(() => { if (done) layer.hidden = true; }, 340);
    }

    function onDown(e) {
      if (done) return;
      drawing = true;
      last = null;
      if (canvas.setPointerCapture) {
        try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      }
      erase(e);
      e.preventDefault();
    }
    function onMove(e) {
      if (!drawing || done) return;
      erase(e);
      e.preventDefault();
    }
    function onUp() {
      if (!drawing) return;
      drawing = false;
      last = null;
    }
    const onSkip = (e) => { e.preventDefault(); e.stopPropagation(); finish(); };

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    const skip = layer.querySelector('.sc-skip');
    if (skip) skip.addEventListener('click', onSkip);
    const ro = ('ResizeObserver' in window) ? new ResizeObserver(() => { if (!done) paint(); }) : null;
    if (ro) ro.observe(layer);

    paint();

    const sc = {
      reveal: finish,
      done: () => done,
      reset() {
        done = false;
        drawing = false;
        last = null;
        layer.classList.remove('is-revealed');
        layer.hidden = false;
        paint();
      },
      destroy() {
        if (ro) ro.disconnect();
        canvas.removeEventListener('pointerdown', onDown);
        canvas.removeEventListener('pointermove', onMove);
        canvas.removeEventListener('pointerup', onUp);
        canvas.removeEventListener('pointercancel', onUp);
        if (skip) skip.removeEventListener('click', onSkip);
        layer.__sc = null;
        layer.hidden = true;
      },
    };
    layer.__sc = sc;
    return sc;
  }

  function applyScratchSetting(on) {
    const en = on !== false;
    const prev = state.scratch.enabled;
    state.scratch.enabled = en;
    const rev = $('#drawModalReveal');
    if (rev) rev.hidden = !en;
    if (!en) {
      if (state.scratch.layer) { state.scratch.layer.destroy(); state.scratch.layer = null; }
      if (state.scratch.modalLayer) { state.scratch.modalLayer.destroy(); state.scratch.modalLayer = null; }
      const layer = $('#latestScratch');
      if (layer) layer.hidden = true;
      const ml = $('#drawModalScratch');
      if (ml) ml.hidden = true;
    } else if (prev === false) {
      // 重新开启：让最新一期重新盖住
      state.scratch.issue = '';
      const ml = $('#drawModalScratch');
      if (ml) ml.hidden = true;
    }
  }

  function syncLatestScratch(latest) {
    const layer = $('#latestScratch');
    if (!layer) return;
    if (!state.scratch.enabled) { layer.hidden = true; return; }
    const issue = String(latest.issue);
    if (state.scratch.issue !== issue || !layer.__sc) {
      state.scratch.issue = issue;
      state.scratch.layer = scratchSetup(layer, '刮开本期开奖号码');
    }
  }

  function renderLatest(latest, d) {
    if (!latest) return;
    const panel = $('#drawPanel');
    panel.classList.remove('updating');
    void panel.offsetWidth;
    panel.classList.add('updating');

    $('#latestIssue').textContent = '第 ' + latest.issue + ' 期';
    $('#latestTime').textContent = clipTime(latest.time, true);

    const balls = $$('#balls .ball');
    latest.num.forEach((n, i) => {
      if (balls[i]) { balls[i].textContent = n; }
    });

    $('#latestSum').textContent = latest.sum;
    $('#latestSumSub').textContent = (latest.big ? '大区（14-27）' : '小区（0-13）') + ' · 尾数 ' + latest.tail;

    $('#resultTags').innerHTML =
      '<span class="tag ' + (latest.big ? 'tag-big' : 'tag-small') + '">' + (latest.big ? '大' : '小') + '</span>' +
      '<span class="tag ' + (latest.odd ? 'tag-odd' : 'tag-even') + '">' + (latest.odd ? '单' : '双') + '</span>';

    $('#latestCombo').textContent = latest.combo;
    $('#latestShape').textContent = latest.shape;
    $('#latestTail').textContent = latest.tail;
    if (d && d.stats && d.stats.today) $('#todayCount').textContent = d.stats.today.count + ' 期';
    if (d) $('#totalCount').textContent = fmtInt(d.meta.coverage.total);
    syncLatestScratch(latest);
  }

  function renderCountdownMeta(meta) {
    const info = meta.latestInfo || {};
    $('#nextIssue').textContent = '第 ' + (info.nextissue || '——') + ' 期';
    $('#cdIssue').textContent = info.issue ? ('#' + info.issue) : '——';
    $('#cdTime').textContent = clipTime(info.time, false);
    $('#nextIssue').title = '下期开奖时间 ' + (info.next || '');
    tickCountdown();
  }

  function tickCountdown() {
    const el = $('#countdown');
    if (!el) return;
    const panel = document.querySelector('.countdown-panel');
    const mk = state.market;
    if (mk && mk.closed) {
      const remain = Math.max(0, Math.ceil(((mk.resumeAt || 0) - serverNow()) / 1000));
      const mm = Math.floor(remain / 60), ss = remain % 60;
      const txt = remain > 0 ? pad2(mm) + ':' + pad2(ss) : '恢复中';
      if (el.textContent !== txt) el.textContent = txt;
      el.classList.remove('warn', 'hot', 'is-drawing');
      el.classList.add('is-closed');
      if (panel) { panel.classList.add('is-closed'); panel.classList.remove('is-drawing'); }
      const lbl = $('#ringLabel');
      if (lbl) lbl.textContent = remain > 0 ? '休市 · 距恢复采集' : '即将恢复采集';
      const nextEl = $('#nextIssue');
      if (nextEl) {
        const end = mk.end || (mk.settings && mk.settings.end) || '';
        nextEl.textContent = end ? end + ' 恢复采集' : '等待恢复采集';
      }
      const ring = $('#ringBar');
      if (ring) {
        const C = 2 * Math.PI * 86;
        const total = closedSpanSec(mk) || 2100;
        const p = Math.min(1, Math.max(0, 1 - remain / total));
        ring.style.strokeDasharray = C.toFixed(2);
        ring.style.strokeDashoffset = (C * (1 - p)).toFixed(2);
      }
      const msCount = $('#msCount');
      if (msCount) msCount.textContent = remain > 0 ? pad2(Math.floor(remain / 60)) + ':' + pad2(remain % 60) : '恢复中';
      if (remain <= 0 && state.auto && !state.busy) {
        const now = Date.now();
        if (now - state.resumeKick > 10000) {
          state.resumeKick = now;
          pollLive().then(() => loadOverview(true)).catch(() => {});
        }
      }
      return;
    }
    el.classList.remove('is-closed');
    if (panel) panel.classList.remove('is-closed');
    if (!state.target) {
      el.textContent = '--:--';
      el.classList.remove('warn', 'hot', 'is-drawing');
      if (panel) panel.classList.remove('is-drawing');
      const lbl = $('#ringLabel');
      if (lbl) lbl.textContent = '距下期开奖';
      return;
    }
    const remain = Math.max(0, Math.ceil((state.target - serverNow()) / 1000));
    const drawing = remain <= 0;
    if (panel) panel.classList.toggle('is-drawing', drawing);
    el.classList.toggle('is-drawing', drawing);
    const ringLabel = $('#ringLabel');
    if (ringLabel) ringLabel.textContent = drawing ? '正在开奖 · 等待结果' : '距下期开奖';

    if (drawing) {
      if (el.textContent !== '开奖中') el.textContent = '开奖中';
    } else {
      const mm = Math.floor(remain / 60), ss = remain % 60;
      const txt = pad2(mm) + ':' + pad2(ss);
      if (el.textContent !== txt) el.textContent = txt;
    }
    el.classList.toggle('warn', !drawing && remain <= 60 && remain > 15);
    el.classList.toggle('hot', !drawing && remain <= 15);
    const ring = $('#ringBar');
    const C = 2 * Math.PI * 86;
    const p = Math.min(1, Math.max(0, remain / state.interval));
    ring.style.strokeDasharray = C.toFixed(2);
    ring.style.strokeDashoffset = (C * (1 - p)).toFixed(2);
    $('#liveBadge').style.opacity = remain > 0 ? '1' : '.4';

    // 到点未更新：自动补一次同步（5 秒节流）
    if (remain === 0 && state.auto && !state.busy) {
      const now = Date.now();
      if (!state.zeroAt || now - state.zeroAt > 5000) {
        state.zeroAt = now;
        pollLive();
      }
    }
  }

  /* ---------------- 渲染：洞察 ---------------- */
  function renderInsights(d) {
    const w = d.stats.w100, c = d.charts, cmp = d.compare;
    const bias = w.bigPct >= 50 ? '大' : '小';
    const biasVal = Math.abs(w.bigPct - 50);
    const oddBias = w.oddPct >= 50 ? '单' : '双';
    const sumDist = c.sumDist || [];
    let peak = 0, peakN = 0;
    sumDist.forEach((n, i) => { if (n > peakN) { peakN = n; peak = i; } });
    const digitFreq = c.digitFreq || [];
    let hotD = 0, hotN = 0;
    digitFreq.forEach((n, i) => { if (n > hotN) { hotN = n; hotD = i; } });
    const omit = c.digitOmit || [];
    let coldD = 0, coldN = -1;
    omit.forEach((n, i) => { if (n > coldN) { coldN = n; coldD = i; } });

    const t = cmp.today, y = cmp.yesterday;
    const cmpTxt = (t.avgSum !== null && y.avgSum !== null)
      ? '今日平均和值 <b class="hl">' + t.avgSum + '</b> 对比昨日 <b>' + y.avgSum + '</b>'
      : '今日已收录 <b>' + t.count + '</b> 期';

    const items = [
      ['01', '近 100 期 <span class="hl-' + (bias === '大' ? 'red' : 'cyan') + '">' + bias + '</span> 占 <b>' + w.bigPct + '%</b>，' +
        (biasVal < 2 ? '接近理论均衡' : '偏离均衡 <b class="hl">' + biasVal.toFixed(1) + '</b> 个百分点') +
        '；单双方面 <span class="hl">' + oddBias + '</span> 占 <b>' + w.oddPct + '%</b>。'],
      ['02', '当前连开：大小 <b class="hl">' + (w.streakBig > 0 ? '大 ×' + w.streakBig : '小 ×' + Math.abs(w.streakBig)) +
        '</b>，单双 <b class="hl">' + (w.streakOdd > 0 ? '单 ×' + w.streakOdd : '双 ×' + Math.abs(w.streakOdd)) +
        '</b>；近 100 期最长连为 <b>' + w.maxStreakBig.dir + ' × ' + w.maxStreakBig.len + '</b>。'],
      ['03', '近 500 期和值峰值出现在 <b class="hl">' + peak + '</b>（<b>' + peakN + '</b> 次），覆盖期数 <b>' + d.meta.coverage.total +
        '</b>；' + cmpTxt + '。'],
      ['04', '号码 0-9 冷热：<b class="hl">' + hotD + '</b> 最热（' + hotN + ' 次）；<b class="hl">' + coldD +
        '</b> 当前遗漏 <b>' + coldN + '</b> 期，为最大遗漏值。'],
    ];
    $('#insights').innerHTML = items.map(it =>
      '<div class="insight"><span class="ic">' + it[0] + '</span><div>' + it[1] + '</div></div>'
    ).join('');
  }

  /* ---------------- 渲染：图表 ---------------- */
  const COLORS = {
    text: '#7e92af', line: 'rgba(88,158,255,.14)', grid: 'rgba(88,158,255,.08)',
    big: '#ff5f7e', small: '#2ee6d6', odd: '#f4c46a', even: '#4c8dff', blue: '#4c8dff',
  };

  function ec(id) {
    const dom = document.getElementById(id);
    if (!dom || dom.offsetParent === null) return null; // 卡片被后台隐藏时不初始化，避免 0 尺寸画布
    if (!state.charts[id]) {
      state.charts[id] = echarts.init(dom, null, { renderer: 'canvas' });
    }
    return state.charts[id];
  }

  const axisCommon = {
    axisLine: { lineStyle: { color: 'rgba(88,158,255,.22)' } },
    axisTick: { show: false },
    axisLabel: { color: COLORS.text, fontSize: 10 },
    splitLine: { lineStyle: { color: COLORS.grid, type: 'dashed' } },
  };

  function tooltipBase(extra) {
    return Object.assign({
      backgroundColor: 'rgba(8,18,34,.96)',
      borderColor: 'rgba(88,158,255,.35)',
      borderWidth: 1,
      padding: [9, 12],
      textStyle: { color: '#dbe9fb', fontSize: 12 },
      extraCssText: 'box-shadow:0 12px 32px -10px rgba(0,0,0,.9);border-radius:8px;',
    }, extra || {});
  }

  function renderCharts(charts, stats) {
    renderTrend(charts.trend);
    renderDonut(stats.w500);
    renderSumDist(charts.sumDist, stats.w500);
    renderDigits(charts.digitFreq, charts.digitOmit);
    renderHour(charts.hour);
    renderCombo(charts.combo, stats.w500.count);
  }

  function renderTrend(t) {
    const chart = ec('chartTrend');
    if (!chart) return;
    const xs = t.issues.map(i => String(i).slice(-4));
    const points = t.sums.map((v, i) => ({
      value: [i, v],
      itemStyle: { color: t.big[i] ? COLORS.big : COLORS.small },
    }));
    chart.setOption({
      animationDuration: 600,
      grid: { left: 38, right: 16, top: 26, bottom: 26 },
      tooltip: tooltipBase({
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: 'rgba(46,230,214,.35)' } },
        formatter: function (ps) {
          const p = ps[0];
          if (!p) return '';
          const i = p.dataIndex;
          return '<b>第 ' + t.issues[i] + ' 期</b><br/>' +
            '号码 <b style="color:#8fd0ff">' + t.num[i].join(' · ') + '</b><br/>' +
            '和值 <b>' + t.sums[i] + '</b> · ' + t.combo[i] + '<br/>' +
            '<span style="color:#7e92af">' + t.time[i] + '</span>';
        },
      }),
      xAxis: Object.assign({}, axisCommon, {
        type: 'category', data: xs, boundaryGap: false,
        axisLabel: { color: COLORS.text, fontSize: 10, interval: Math.ceil(xs.length / 10) },
        splitLine: { show: false },
      }),
      yAxis: Object.assign({}, axisCommon, {
        type: 'value', min: 0, max: 27, interval: 9,
      }),
      series: [
        {
          name: '和值',
          type: 'line',
          smooth: 0.18,
          symbol: 'none',
          lineStyle: { width: 1.6, color: 'rgba(76,141,255,.75)' },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(76,141,255,.28)' },
              { offset: 1, color: 'rgba(76,141,255,0)' },
            ]),
          },
          data: t.sums,
          markLine: {
            silent: true, symbol: 'none',
            lineStyle: { color: 'rgba(244,196,106,.55)', type: 'dashed', width: 1 },
            label: { formatter: '13.5', color: '#c9a25a', fontSize: 10, position: 'end' },
            data: [{ yAxis: 13.5 }],
          },
          z: 2,
        },
        {
          name: '点位', type: 'scatter', data: points,
          symbolSize: 5.5,
          itemStyle: { shadowBlur: 8, shadowColor: 'rgba(0,0,0,.6)' },
          z: 3,
        },
      ],
    }, true);
  }

  function renderDonut(w) {
    const chart = ec('chartDonut');
    if (!chart) return;
    const base = {
      type: 'pie', radius: ['64%', '86%'], avoidLabelOverlap: true,
      label: { show: false }, labelLine: { show: false },
      itemStyle: { borderColor: 'rgba(6,13,26,.9)', borderWidth: 3 },
      emphasis: { scale: true, scaleSize: 4 },
    };
    chart.setOption({
      animationDuration: 700,
      tooltip: tooltipBase({ trigger: 'item', formatter: '{b}：{c} 期（{d}%）' }),
      series: [
        Object.assign({}, base, {
          name: '大小', center: ['25%', '50%'],
          data: [
            { value: w.big, name: '大', itemStyle: { color: COLORS.big } },
            { value: w.small, name: '小', itemStyle: { color: COLORS.small } },
          ],
        }),
        Object.assign({}, base, {
          name: '单双', center: ['75%', '50%'],
          data: [
            { value: w.odd, name: '单', itemStyle: { color: COLORS.odd } },
            { value: w.even, name: '双', itemStyle: { color: COLORS.even } },
          ],
        }),
      ],
    }, true);

    // DOM 中心标签，避免画布文字模糊
    const dcSize = $('#dcSize'), dcParity = $('#dcParity');
    if (dcSize) {
      dcSize.querySelector('b').textContent = '大 ' + w.bigPct + '%';
      dcSize.querySelector('span').textContent = '小 ' + (100 - w.bigPct).toFixed(1) + '%';
    }
    if (dcParity) {
      dcParity.querySelector('b').textContent = '单 ' + w.oddPct + '%';
      dcParity.querySelector('span').textContent = '双 ' + (100 - w.oddPct).toFixed(1) + '%';
    }
  }

  function renderSumDist(dist, w) {
    const chart = ec('chartSum');
    if (!chart) return;
    let peak = 0, peakN = 0;
    dist.forEach((n, i) => { if (n > peakN) { peakN = n; peak = i; } });
    const tag = $('#sumPeakTag');
    if (tag) tag.textContent = '峰值 ' + peak + '（' + peakN + ' 次）';

    chart.setOption({
      animationDuration: 600,
      grid: { left: 34, right: 14, top: 26, bottom: 24 },
      tooltip: tooltipBase({ trigger: 'axis', formatter: function (ps) {
        const i = ps[0].dataIndex;
        return '和值 <b>' + i + '</b> · ' + dist[i] + ' 次' +
          '<br/><span style="color:#7e92af">占比 ' + (w.count ? (dist[i] * 100 / w.count).toFixed(1) : 0) + '%</span>';
      }}),
      xAxis: Object.assign({}, axisCommon, {
        type: 'category', data: dist.map((_, i) => i),
        axisLabel: { color: COLORS.text, fontSize: 9, interval: 1 },
        splitLine: { show: false },
      }),
      yAxis: Object.assign({}, axisCommon, { type: 'value', name: '', minInterval: 1 }),
      series: [{
        type: 'bar',
        data: dist.map((n, i) => ({
          value: n,
          itemStyle: {
            borderRadius: [3, 3, 0, 0],
            color: i <= 13
              ? new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: '#2ee6d6' }, { offset: 1, color: 'rgba(31,120,150,.18)' }])
              : new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: '#ff7d95' }, { offset: 1, color: 'rgba(150,40,60,.18)' }]),
          },
        })),
        barWidth: '62%',
        markLine: {
          silent: true, symbol: 'none',
          lineStyle: { color: 'rgba(244,196,106,.4)', type: 'dashed' },
          data: [{ xAxis: 13.5 }],
        },
      }],
    }, true);
  }

  function renderDigits(freq, omit) {
    const chart = ec('chartDigit');
    if (!chart) return;
    chart.setOption({
      animationDuration: 600,
      grid: { left: 36, right: 40, top: 26, bottom: 22 },
      tooltip: tooltipBase({ trigger: 'axis' , formatter: function (ps) {
        const i = ps[0].dataIndex;
        return '数字 <b>' + i + '</b><br/>出现 <b>' + freq[i] + '</b> 次<br/>当前遗漏 <b>' + omit[i] + '</b> 期';
      }}),
      legend: { show: false },
      xAxis: Object.assign({}, axisCommon, {
        type: 'category', data: freq.map((_, i) => i),
        axisLabel: { color: '#a9c2e0', fontSize: 11 },
        splitLine: { show: false },
      }),
      yAxis: [
        Object.assign({}, axisCommon, { type: 'value', name: '次数', nameTextStyle: { color: COLORS.text, fontSize: 9 } }),
        Object.assign({}, axisCommon, { type: 'value', name: '遗漏', nameTextStyle: { color: COLORS.text, fontSize: 9 }, splitLine: { show: false } }),
      ],
      series: [
        {
          name: '出现次数', type: 'bar', data: freq, barWidth: '52%',
          itemStyle: {
            borderRadius: [4, 4, 0, 0],
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(76,141,255,.95)' },
              { offset: 1, color: 'rgba(76,141,255,.12)' },
            ]),
          },
          label: { show: true, position: 'top', color: '#9fb9d9', fontSize: 9, fontFamily: 'Bahnschrift' },
        },
        {
          name: '遗漏', type: 'line', yAxisIndex: 1, data: omit,
          smooth: 0.3, symbol: 'circle', symbolSize: 5,
          lineStyle: { color: COLORS.odd, width: 1.6, type: 'dashed' },
          itemStyle: { color: COLORS.odd, shadowBlur: 6, shadowColor: 'rgba(244,196,106,.7)' },
        },
      ],
    }, true);
  }

  function renderHour(hour) {
    const chart = ec('chartHour');
    if (!chart) return;
    const hours = hour.map(h => pad2(h.hour) + ':00');
    chart.setOption({
      animationDuration: 600,
      grid: { left: 36, right: 34, top: 26, bottom: 22 },
      tooltip: tooltipBase({ trigger: 'axis', formatter: function (ps) {
        const i = ps[0].dataIndex, h = hour[i];
        if (!h.count) return h.hour + ':00 · 无数据';
        return '<b>' + pad2(h.hour) + ':00</b> 时段（' + h.count + ' 期）<br/>' +
          '平均和值 <b>' + h.avgSum + '</b><br/>大占比 <b>' + h.bigPct + '%</b> · 单占比 <b>' + h.oddPct + '%</b>';
      }}),
      xAxis: Object.assign({}, axisCommon, {
        type: 'category', data: hours, splitLine: { show: false },
        axisLabel: { color: COLORS.text, fontSize: 9, interval: 3 },
      }),
      yAxis: [
        Object.assign({}, axisCommon, { type: 'value', min: 8, max: 20, splitLine: { show: false }, axisLabel: { show: false } }),
        Object.assign({}, axisCommon, { type: 'value', min: 0, max: 60, splitLine: { show: false }, axisLabel: { show: false } }),
      ],
      series: [
        {
          type: 'bar', yAxisIndex: 1, data: hour.map(h => h.count),
          barWidth: '46%',
          itemStyle: { color: 'rgba(76,141,255,.16)', borderRadius: [2, 2, 0, 0] },
        },
        {
          type: 'line', data: hour.map(h => h.avgSum),
          smooth: 0.25, symbol: 'none',
          lineStyle: { color: COLORS.small, width: 2, shadowBlur: 10, shadowColor: 'rgba(46,230,214,.5)' },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(46,230,214,.22)' },
              { offset: 1, color: 'rgba(46,230,214,0)' },
            ]),
          },
          markLine: {
            silent: true, symbol: 'none',
            lineStyle: { color: 'rgba(244,196,106,.4)', type: 'dashed' },
            label: { show: false },
            data: [{ yAxis: 13.5 }],
          },
        },
      ],
    }, true);
  }

  function renderCombo(combo, total) {
    const keys = ['大单', '大双', '小单', '小双'];
    const els = $$('#comboGrid .combo-item');
    const max = Math.max.apply(null, keys.map(k => combo[k] || 0)) || 1;
    els.forEach((el, i) => {
      const k = keys[i], n = combo[k] || 0;
      el.querySelector('span').textContent = k;
      el.querySelector('b').textContent = n + ' 次';
      el.querySelector('b').title = total ? ((n * 100 / total).toFixed(1) + '%') : '';
      el.querySelector('i').style.width = (n / max * 100) + '%';
    });
  }

  /* ---------------- 渲染：表格 ---------------- */
  function renderTable(data, opts) {
    const tbody = $('#tableBody');
    const key = data.page + '|' + data.total + '|' + state.hist.q + '|' + state.hist.size + '|' + state.hist.parity;
    const isNewPage = key !== state.histRowsKey;

    if (!data.rows.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-row">没有匹配的开奖记录</td></tr>';
    } else {
      tbody.innerHTML = data.rows.map(r => `
        <tr data-issue="${r.issue}" class="${(state.lastIssue === String(r.issue) && opts && opts.flash) ? 'flash' : ''}">
          <td class="td-issue">${r.issue}</td>
          <td class="td-time"><span class="t-date">${splitTime(r.time).date}</span><span class="t-clock">${splitTime(r.time).clock}</span></td>
          <td><span class="mini-balls">${r.num.map(n => `<span class="mini-ball">${n}</span>`).join('')}</span></td>
          <td class="td-sum"><b>${r.sum}</b></td>
          <td><span class="chip ${r.big ? 'chip-big' : 'chip-small'}">${r.big ? '大' : '小'}</span></td>
          <td><span class="chip ${r.odd ? 'chip-odd' : 'chip-even'}">${r.odd ? '单' : '双'}</span></td>
          <td><span class="chip chip-shape">${r.combo}</span></td>
          <td><span class="chip chip-shape">${r.shape}</span></td>
          <td><span class="chip chip-num">${r.tail}</span></td>
        </tr>`).join('') + '</tr>';
    }
    state.histRowsKey = key;

    const a = data.agg;
    $('#tableAgg').innerHTML = '共 <b>' + fmtInt(data.total) + '</b> 条 · 筛选区间 大 <b>' + a.bigPct + '%</b> · 单 <b>' +
      a.oddPct + '%</b> · 平均和值 <b>' + a.avgSum + '</b>';

    renderPager(data);
    if (isNewPage && opts && opts.scroll) {
      $('.table-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function renderPager(data) {
    const box = $('#pager');
    const total = data.pages, cur = data.page;
    const items = [];
    items.push(`<span class="pg ${cur <= 1 ? 'disabled' : ''}" data-page="${cur - 1}">‹</span>`);

    const pages = [];
    if (total <= 7) {
      for (let i = 1; i <= total; i++) pages.push(i);
    } else {
      pages.push(1);
      let start = Math.max(2, cur - 1), end = Math.min(total - 1, cur + 1);
      if (cur <= 3) { start = 2; end = 4; }
      if (cur >= total - 2) { start = total - 3; end = total - 1; }
      if (start > 2) pages.push('…');
      for (let i = start; i <= end; i++) pages.push(i);
      if (end < total - 1) pages.push('…');
      pages.push(total);
    }
    pages.forEach(p => {
      if (p === '…') items.push('<span class="pg gap">…</span>');
      else items.push(`<span class="pg ${p === cur ? 'active' : ''}" data-page="${p}">${p}</span>`);
    });
    items.push(`<span class="pg ${cur >= total ? 'disabled' : ''}" data-page="${cur + 1}">›</span>`);
    box.innerHTML = items.join('');
  }

  /* ---------------- 最优预测方案 ---------------- */
  const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  function fpPickClass(p) {
    if (p && p.indexOf('+') >= 0) return 'duo';
    if (p && /^[大小][单双]$/.test(p)) return 'combo';
    return p === '单' ? 'odd'
      : p === '双' ? 'even'
      : p === '大' ? 'big'
      : p === '小' ? 'small' : '';
  }

  function fpStabCls(s) {
    return s === '稳' ? 'is-wen' : s === '成串' ? 'is-chuan' : 'is-qi';
  }

  // 本站预测账本的口径标记：融合链路 / 双组 / 旧记录
  const REC_MODE_TEXT = {
    cluster: '形态簇',
    fuse: '双轨融合',
    top3: '前三多数',
    wide: '宽池多数',
    dual: '组合双组',
    dyn: '方向动态',
    fallback: '宽池回退',
    legacy: '旧口径',
  };

  // 三轨同向/分歧：组合拆分为主，原生宽池与内置四路只作旁证（第三层，不否决）
  function renderFpTracks(mk, d, f, isSize) {
    const el = $('#fpTracks');
    if (!el) return;
    const items = [];
    if (f) {
      items.push({ name: '组合拆分', pick: f.pick, note: f.watch ? '观望' : (f.modeText || '融合'), main: true, state: f.pick ? 'ok' : 'idle' });
      (f.support || []).forEach((s) => {
        items.push({
          name: s.key === 'native' ? (isSize ? '原生大小' : '原生单双') : '内置四路',
          pick: s.pick,
          note: s.pct != null ? s.pct + '%' : '旁证',
          state: s.agree ? 'ok' : 'off',
        });
      });
    } else {
      const c = mk.consensus || {};
      items.push({ name: '原生宽池', pick: c.pick, note: (c.pct || 0) + '%', main: true, state: c.pick ? 'ok' : 'idle' });
      const bp = d && d.builtin && d.builtin.consensus && d.builtin.consensus[mk.key];
      items.push({ name: '内置四路', pick: bp ? bp.pick : null, note: '旁证', state: bp ? 'ok' : 'idle' });
    }
    el.innerHTML = items.map((it) => (
      '<span class="fp-track is-' + it.state + (it.main ? ' is-main' : '') + '">' +
      '<i>' + escHtml(it.name) + '</i>' +
      '<b class="' + fpPickClass(it.pick) + '">' + escHtml(it.pick || '—') + '</b>' +
      '<em>' + escHtml(it.note) + '</em></span>'
    )).join('');
  }

  // 杀组排除双组：0 权重参考。排除=全池连中/连错状态标定后四格后验最低的两格，
  // 补集=影子双组，重融合参考方向由同一后验边缘化，绝不改写正式推荐。
  function renderKillEx(d, market) {
    const box = $('#fpKill');
    if (!box) return;
    const kx = d && d.killExclusion;
    if (!kx || !kx.excluded || !kx.complement) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const isSize = market === 'bs';
    const chip = (c, cls) => '<b class="fk-cell ' + cls + ' ' + fpPickClass(c) + '">' + escHtml(c) + '</b>';
    const bt = kx.backtest || null;
    const sh = kx.shadow || null;
    const fmt = (v) => (v == null ? '—' : v + '%');
    // 参考方向打平时标注「平」，避免把 50.0% 当成有方向
    const pTxt = (r) => (r.p == null ? '—' : r.p <= 50.1 ? '50%·平' : r.p + '%');
    const refs = [
      { key: 'oe', label: '单双', v: kx.refOe, active: !isSize },
      { key: 'bs', label: '大小', v: kx.refBs, active: isSize },
    ].filter((r) => r.v && r.v.pick);
    const btParts = [];
    if (bt) {
      btParts.push('walk-forward ' + bt.frames + ' 帧：排除 ' + fmt(bt.excluded) +
        ' / 补集 ' + fmt(bt.complement) +
        (bt.base != null ? '（结构基率 ' + fmt(bt.base) + '）' : '') +
        (bt.pair != null ? ' · 正式双组 ' + bt.pair + '%' : ''));
      if (bt.oe != null || bt.bs != null) {
        btParts.push('参考方向 单双 ' + fmt(bt.oe) + ' / 大小 ' + fmt(bt.bs));
      }
    }
    const cal = kx.cal;
    if (cal && cal.hit && cal.hit.rate != null && cal.miss && cal.miss.rate != null) {
      btParts.push('状态杀中率 连中 ' + cal.hit.rate + '% · 连错 ' + cal.miss.rate + '%（结构期望≈75%）');
    }
    const shParts = [];
    if (sh && (sh.dg || sh.oe || sh.bs)) {
      const cnt = (s) => s ? (s.settled || 0) + '/' + (s.total || 0) +
        (s.hitRate == null ? '' : '（' + s.hitRate + '%）') : '—';
      shParts.push('影子复核 双组 ' + cnt(sh.dg) + ' · 单双 ' + cnt(sh.oe) + ' · 大小 ' + cnt(sh.bs));
      const pending = (sh.dg ? sh.dg.pending || 0 : 0) + (sh.oe ? sh.oe.pending || 0 : 0) + (sh.bs ? sh.bs.pending || 0 : 0);
      if (pending) shParts.push('待开奖 ' + pending + ' 条');
    }
    box.hidden = false;
    box.innerHTML =
      '<div class="fk-head"><span>杀组排除双组</span><em>0 权重 · 影子复核 · 不参与正式推荐</em></div>' +
      '<div class="fk-lines">' +
        '<div class="fk-line"><span class="fk-k">排除</span>' +
          '<span class="fk-cells">' + kx.excluded.map((c) => chip(c, 'is-ex')).join('') + '</span>' +
          '<span class="fk-note">状态标定后验最低两格 · 池 ' + kx.pool +
          (kx.total ? '/' + kx.total : '') +
          (kx.dropped
            ? (kx.fallback ? ' · 连错≥4 过多，回退全池' : ' · 剔除连错≥4 的 ' + kx.dropped + ' 个')
            : '') +
          '</span></div>' +
        '<div class="fk-line"><span class="fk-k">补集</span>' +
          '<span class="fk-cells">' + kx.complement.map((c) => chip(c, 'is-comp')).join('') + '</span>' +
          '<span class="fk-note">影子双组</span></div>' +
        '<div class="fk-line fk-ref"><span class="fk-k">杀组参考</span>' +
          '<span class="fk-cells">' + refs.map((r) => (
            '<b class="fk-dir ' + fpPickClass(r.v.pick) + (r.active ? ' is-active' : '') + '" ' +
            'title="' + escHtml(r.label + ' 参考方向') + '">' + escHtml(r.v.pick) +
            '<i>' + escHtml(pTxt(r.v)) + '</i></b>'
          )).join('') + '</span>' +
          '<span class="fk-note">杀组后验边缘化</span></div>' +
      '</div>' +
      (btParts.length || shParts.length
        ? '<div class="fk-meta">' +
          btParts.map((t) => '<span>' + escHtml(t) + '</span>').join('') +
          shParts.map((t) => '<span>' + escHtml(t) + '</span>').join('') +
          '</div>'
        : '');
  }

  function fpStrip(recent) {
    if (!recent || !recent.length) return '<span class="fp-strip"></span>';
    return '<span class="fp-strip">' + recent.map((r, i) => {
      const title = escHtml(r.issue + ' · ' + (r.hit ? '中' : '错'));
      return '<i class="' + (r.hit ? 'hit' : 'miss') + (i === recent.length - 1 ? ' latest' : '') + '" title="' + title + '"></i>';
    }).join('') + '</span>';
  }

  // 三张方案卡共享的「近期节点」对照矩阵：以第一张卡的期号为时间轴，逐列对照各算法预测与对错
  function schemeMatrixHtml(schemes) {
    const list = (schemes || []).filter((s) => s && (s.recent || []).length);
    if (!list.length) return '';
    const rows = (list[0].recent || []).slice(-5).reverse();
    const head = list.map((s, i) => '<span class="fsm-algo" title="' + escHtml(s.name) + '"><i>0' + (i + 1) + '</i><span class="fsm-name">' + escHtml(s.name) + '</span></span>').join('');
    const body = rows.map((n) => {
      const cells = list.map((s) => {
        const m = (s.recent || []).find((r) => String(r.issue) === String(n.issue));
        if (!m) return '<span class="fsm-cell is-empty">—</span>';
        return '<span class="fsm-cell" title="' + escHtml('第 ' + m.issue + ' 期 · 看' + m.pred + (m.sum == null ? '' : ' · 和值 ' + m.sum)) + '">' +
          '<b class="' + fpPickClass(m.pred) + '">' + escHtml(m.pred) + '</b>' +
          '<em class="' + (m.hit ? 'hit' : 'miss') + '">' + (m.hit ? '中' : '错') + '</em></span>';
      }).join('');
      return '<div class="fsm-row"><span class="fsm-issue"><b>' + escHtml(String(n.issue).slice(-4)) + '</b><i>和 ' + (n.sum == null ? '—' : n.sum) + '</i></span>' + cells + '</div>';
    }).join('');
    return '<div class="fsm"><div class="fsm-head"><span class="fsm-corner">近期节点 · 逐期对照</span>' + head + '</div>' + body + '</div>';
  }

  function fpSetStatus(kind, text) {
    const el = $('#fpStatus');
    if (!el) return;
    el.className = 'fp-status is-' + kind;
    el.innerHTML = '<i class="dot"></i><span></span>';
    el.lastElementChild.textContent = text;
  }

  async function loadFormulas(force) {
    const f = state.formula;
    if (f.loading) return f.data;
    f.loading = true;
    fpSetStatus('loading', force ? '正在抓取算法…' : '更新中…');
    try {
      const data = await api({ action: force ? 'formulas/sync' : 'formulas' });
      f.data = data;
      renderFormula(data);
      const mk = data.markets && data.markets[f.market];
      if (force) toast('算法已刷新：' + (mk && mk.status && mk.status.text || '完成'));
      return data;
    } catch (e) {
      const has = !!f.data;
      fpSetStatus('err', has ? '算法同步失败 · 显示上次结果' : '算法同步失败');
      if (!has && $('#fpBody')) {
        $('#fpBody').innerHTML = '<tr><td colspan="10" class="fp-empty">算法数据加载失败：' + escHtml(e.message) + '</td></tr>';
      }
      if (force) toast('算法刷新失败：' + e.message, 'error');
      return null;
    } finally {
      f.loading = false;
    }
  }

  function renderFormula(d) {
    if (!d) return;
    const market = state.formula.market === 'bs' ? 'bs' : 'oe';
    const isSize = market === 'bs';
    const mk = (d.markets && d.markets[market]) || {};
    const c = mk.consensus || {};
    const st = mk.status || {};
    const labels = c.labels || (isSize ? ['大', '小'] : ['单', '双']);
    // —— 主推荐：融合优先（组合拆分 + 形态簇 + 原生单双改判）——
    // 原生宽池等权本地约 50%，组合拆分融合 399 帧 57.9%；融合有方向就展示融合方向，
    // 原生宽池 / 内置四路只做同向旁证（第三层：不参与否决）。
    const f = mk.fusion || null;
    const fUse = f && f.pick ? f : null; // 融合尚未给出方向时退回原生宽池口径
    const watch = !!(fUse && fUse.watch); // 大小簇票打平：只给参考方向，不当作推荐下注
    const fv = fUse && fUse.counts ? fUse.counts : null;
    // 票型与进度条同口径：有融合就用融合票（簇一票 / 原生前三），不再混用原生宽池票数
    const counts = fv
      ? [Number(fv[labels[0]]) || 0, Number(fv[labels[1]]) || 0]
      : (c.counts || [0, 0]);
    $('#fpIssue').textContent = mk.targetIssue || d.targetIssue || '——';
    $('#fpSub').textContent = 'DABAI FORMULA RANKING · ' + (isSize ? '大小' : '单双') + '免费算法 · 逐期实测复核';
    $('#fpSub2').textContent = 'FORMULA VERIFICATION · ' + (isSize ? '大小' : '单双') + '免费算法 · 评分排序';

    const kind = st.code === 'aligned' ? 'ok' : st.code === 'lag' ? 'lag' : st.code === 'ahead' ? 'err' : 'loading';
    const mkErr = d.error && !(mk.coverage && mk.coverage.formulas);
    fpSetStatus(kind, mkErr ? ('同步异常：' + d.error) : (st.text || '等待数据'));

    // —— 玩法切换 ——
    $$('.fp-market button').forEach((b) => b.classList.toggle('active', b.dataset.market === market));
    $('#fpHero').classList.toggle('is-size', isSize);

    const noReady = !(c.ready > 0);
    const low = !noReady && (c.level === 'low' || !c.pick);
    const pick = fUse ? fUse.pick : (noReady || low ? null : c.pick);
    const heroWait = !pick;
    $('#fpHero').classList.toggle('is-wait', heroWait);
    $('#fpHero').classList.toggle('is-watch', watch);
    const pickEl = $('#fpPick');
    pickEl.className = 'fp-pick' + (heroWait ? ' split' : watch ? ' watch' : ' ' + fpPickClass(pick));
    pickEl.textContent = heroWait ? '等待' : watch ? '观望' : pick;

    const lv = $('#fpLevel');
    const lvKind = watch ? 'mid' : fUse
      ? (fUse.agree >= 2 ? 'high' : fUse.agree === 1 ? 'mid' : 'low')
      : (heroWait ? 'low' : (c.level || 'low'));
    lv.className = 'fp-level ' + lvKind;
    lv.textContent = watch ? '分歧观望' : fUse
      ? (fUse.agree >= 2 ? '三轨一致' : fUse.agree === 1 ? '两轨一致' : '单轨建议')
      : heroWait ? '待发布' : c.level === 'high' ? '高一致' : c.level === 'mid' ? '一般' : '分歧';

    const pool = c.pool || 0;
    const poolLabel = c.scope === 'all' ? '全部 ' + pool + ' 个算法' : 'Top ' + pool + ' 个算法';
    if ($('#fpPoolLabel')) $('#fpPoolLabel').textContent = watch ? '组合拆分 · 参考方向' : f ? '融合推荐 · 组合拆分' : (c.scope === 'all' ? '宽池共识' : 'TOP 10 共识');
    if (!pick) {
      $('#fpPickSub').textContent = '站点尚未发布第 ' + (mk.targetIssue || d.targetIssue || '——') + ' 期预测，通常在开奖前 1–2 分钟更新';
    } else if (fUse) {
      const fc = fUse.counts || {};
      const cntTxt = labels[0] + ' ' + (fc[labels[0]] || 0) + ' · ' + labels[1] + ' ' + (fc[labels[1]] || 0);
      if (watch) {
        const wbt = fUse.backtest;
        $('#fpPickSub').textContent = '簇票差 ' + (fUse.watch.margin == null ? '—' : fUse.watch.margin) + ' 票接近打平（' + cntTxt +
          '）· 参考方向「' + pick + '」· 本期标记观望，不入账、不落模拟注' +
          (wbt && wbt.watch ? '；历史同类 ' + wbt.watch + ' 帧仅 ' + (wbt.watchRate == null ? '—' : wbt.watchRate + '%') + ' 命中' : '');
      } else {
        $('#fpPickSub').textContent = '组合拆分 · ' + (fUse.modeText || '融合') +
          ' · 池 ' + (fUse.pool || 0) + ' 个算法（' + cntTxt + '）' +
          (fUse.agree >= 2 ? ' · 原生宽池与内置四路同向' : fUse.agree === 1 ? ' · 一路旁证同向' : ' · 旁证均不同向，仅按融合方向');
      }
    } else {
      $('#fpPickSub').textContent = poolLabel + '中 ' + Math.max(counts[0] || 0, counts[1] || 0) + ' 个下期看「' + c.pick + '」';
    }
    renderFpTracks(mk, d, fUse, isSize);
    renderKillEx(d, market);
    $('#fpLabelA').textContent = labels[0];
    $('#fpLabelB').textContent = labels[1];
    $('#fpOddN').textContent = counts[0] || 0;
    $('#fpEvenN').textContent = counts[1] || 0;
    const ct = (counts[0] || 0) + (counts[1] || 0);
    const cPct = ct ? Math.round((Math.max(counts[0] || 0, counts[1] || 0) / ct) * 1000) / 10 : (c.pct || 0);
    const pctLabel = $('#fpPctLabel');
    if (pctLabel) pctLabel.textContent = watch ? '参考方向占比' : fUse ? '融合一致度' : '宽池一致度';
    $('#fpPct').textContent = pick ? cPct + '%' : '--';

    // 进度条与上面票数同源：融合帧用融合票，避免和副标题的融合票型打架
    const w = fUse ? counts : (c.weights || [0, 0]);
    const tw = (w[0] || 0) + (w[1] || 0);
    const leftW = !pick ? 50 : tw ? (w[0] / tw) * 100 : 50;
    $('#fpMeterOdd').style.width = leftW + '%';
    $('#fpMeterEven').style.width = (100 - leftW) + '%';

    const reasons = mk.reasons || [];
    $('#fpReasons').innerHTML = reasons.map((r) => '<li>' + escHtml(r) + '</li>').join('');
    $('#fpSchemesLabel').textContent = !pick ? '全池算法 · 下期预测待发布'
      : watch ? '池内同向优先 · 反向对照 · 参考「' + pick + '」'
      : '池内同向优先 · 反向对照 · 推荐「' + pick + '」';

    // —— Top3 方案卡 ——
    const box = $('#fpSchemes');
    const schemes = mk.schemes || [];
    if (!schemes.length) {
      box.innerHTML = '<article class="fp-scheme"><div class="fs-head"><span class="fs-name">暂无可评估算法</span></div><div class="fs-pick-label">等待站点发布预测</div></article>';
    } else {
      box.innerHTML = schemes.map((s, i) => {
        const streakTxt = s.streak && s.streak.len
          ? (s.streak.dir === 'hit' ? '连中 ' : '连错 ') + s.streak.len
          : '—';
        const streakCls = s.streak && s.streak.dir === 'miss' ? 'miss' : 'hit';
        const n10 = Math.min(10, s.n || 10) || 10;
        const ci = s.ciLo != null && s.ciHi != null ? s.ciLo + '–' + s.ciHi + '%' : '—';
        const devTxt = s.dev == null ? '' : (s.dev > 0 ? '+' : '') + s.dev + 'pp';
        const devCls = s.dev > 0 ? 'up' : s.dev < 0 ? 'down' : '';
        const opp = !!(pick && s.pred && s.pred !== pick);
        return '<article class="fp-scheme' + (i === 0 ? ' rank-1' : '') + '">' +
          '<div class="fs-head"><span class="fs-rank">0' + (i + 1) + '</span>' +
          '<span class="fs-name" title="' + escHtml(s.name) + '">' + escHtml(s.name) + '</span>' +
          (opp ? '<span class="fs-opp" title="该算法下期看「' + escHtml(s.pred) + '」，与' + (watch ? '参考方向' : '融合推荐') + '「' + escHtml(pick) + '」相反">反向</span>' : '') +
          (s.stab ? '<span class="fs-stab ' + fpStabCls(s.stab) + '" title="按近 30 节点 5 期块错数离散度与连错≥3 成串率划分">' + escHtml(s.stab) + '</span>' : '') +
          '<span class="fs-score">' + s.score.toFixed(1) + '</span>' +
          (s.support != null ? '<span class="fs-sup" title="全池算法中投该方向的占比（不按个体命中率筛选）">池内 ' + s.support + '%</span>' : '') +
          (s.activity && s.activity.of ? '<span class="fs-sup is-act" title="最近 ' + s.activity.of + ' 期里该算法被选进方案卡 ' + s.activity.n + ' 次（数据来自卡片账本，可逐期核对）">入卡 ' + s.activity.n + '/' + s.activity.of + '</span>' : '') + '</div>' +
          '<div class="fs-pick-row"><span class="fs-pick ' + fpPickClass(s.pred) + '">' + escHtml(s.pred || '—') + '</span>' +
          '<div class="fs-pick-side"><span class="fs-pick-label">下期预测<b>' + (s.pred ? '第 ' + escHtml(mk.targetIssue || d.targetIssue || '—') + ' 期' : '待站点发布') + '</b></span>' +
          '<div class="fs-strip-row"><span>近 10 期</span>' + fpStrip((s.recent || []).slice(-10)) +
          '<b>' + s.hit10 + '/' + n10 + '</b></div></div></div>' +
          '<div class="fs-metrics">' +
          '<div><i>近 20' + (devTxt ? ' <em class="fs-dev ' + devCls + '" title="近 20 命中率相对长期（最多 400 节点）命中率的偏差">' + devTxt + '</em>' : '') + '</i><b>' + (s.rate20 || 0) + '%</b></div>' +
          '<div><i>当前连续</i><b class="' + streakCls + '">' + streakTxt + '</b></div>' +
          '<div title="近 20 命中率的 Wilson 95% 置信区间，越窄说明样本越可靠"><i>置信区间</i><b>' + ci + '</b></div>' +
          '</div>' +
          '<div class="fs-risk"><span class="fs-risk-k">错期形态</span>' +
          '<span class="fs-risk-v">离散 ' + (s.disp == null ? '—' : s.disp) + '</span>' +
          '<span class="fs-risk-v">连错≥3 占 ' + (s.burst == null ? '—' : Math.round(s.burst * 100) + '%') + '</span>' +
          '<span class="fs-risk-v">站内 ' + (s.acc || 0) + '%</span></div>' +
          '<div class="fs-foot"><span>最高连中 <b>' + (s.bestHit || 0) + '</b> · 连错 <b>' + (s.bestMiss || 0) + '</b></span>' +
          '<a class="fp-link" href="http://www.dabaisf.com:666/index.php?s=yuce&id=' + encodeURIComponent(s.id) + '" target="_blank" rel="noopener nofollow">明细</a></div>' +
          '</article>';
      }).join('');
    }
    const matrix = $('#fpSchemeMatrix');
    if (matrix) matrix.innerHTML = schemes.length ? schemeMatrixHtml(schemes) : '';

    $('#fpAllN').textContent = (mk.formulas || []).length;
    renderFormulaTable(mk, d);
    renderDualCombos(d.dual);
    if (d.builtin) renderBuiltin(d.builtin);
    else if (!state.builtin.data) loadBuiltin(true);
  }

  function formulaRows(mk) {
    const all = mk.formulas || [];
    const tab = state.formula.tab;
    if (tab === 'watch') {
      return all.filter((r) => r.streak && r.streak.dir === 'miss' && r.streak.len >= 2)
        .sort((a, b) => b.streak.len - a.streak.len || a.score - b.score);
    }
    if (tab === 'top') return all.slice(0, 10);
    return all;
  }

  function renderFormulaTable(mk, d) {
    const rows = formulaRows(mk);
    const body = $('#fpBody');
    const cov = mk.coverage || {};
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="10" class="fp-empty">' +
        (state.formula.tab === 'watch' ? '当前没有连续错误 ≥2 期的算法' : '暂无算法数据') + '</td></tr>';
    } else {
      body.innerHTML = rows.map((r, i) => {
        const rank = state.formula.tab === 'top' ? String(i + 1).padStart(2, '0') : String(i + 1);
        const streak = r.streak && r.streak.len
          ? '<span class="fp-streak ' + r.streak.dir + '">' + (r.streak.dir === 'hit' ? '连中 ' : '连错 ') + r.streak.len + '</span>'
          : '<span class="fp-wait">—</span>';
        const pred = r.pred
          ? '<span class="fp-pred ' + fpPickClass(r.pred) + '">' + escHtml(r.pred) + '</span>'
          : '<span class="fp-wait">待发布</span>';
        const n10 = Math.min(10, r.n || 0) || 10;
        const scoreCls = r.score >= 55 ? 'hi' : r.score >= 42 ? 'mid' : 'lo';
        const name = escHtml(r.name);
        const devTxt = r.dev == null ? '' : (r.dev > 0 ? '+' : '') + r.dev + 'pp';
        const devCls = r.dev > 0 ? 'up' : r.dev < 0 ? 'down' : '';
        const ciTxt = r.ciLo != null && r.ciHi != null ? ' · 95% CI ' + r.ciLo + '–' + r.ciHi + '%' : '';
        return '<tr class="' + (state.formula.tab === 'watch' ? 'is-warn' : '') + '">' +
          '<td class="fp-rank">' + rank + '</td>' +
          '<td><span class="fp-name" title="' + name + '">' + name + '</span><span class="fp-id">#' + escHtml(r.id) + '</span></td>' +
          '<td>' + pred + '</td>' +
          '<td>' + fpStrip((r.recent || []).slice(-10)) + '<span class="fp-strip-n">' + r.hit10 + '/' + n10 + '</span></td>' +
          '<td title="近 20：' + r.hit20 + '/' + Math.min(20, r.n || 0) + ciTxt + '">' + r.rate20 + '%' +
          (devTxt ? '<span class="fp-dev ' + devCls + '" title="近 20 相对长期命中率偏差">' + devTxt + '</span>' : '') + '</td>' +
          '<td>' + streak + '</td>' +
          '<td>' + (r.acc || 0) + '%</td>' +
          '<td><span class="fp-score ' + scoreCls + '">' + r.score.toFixed(1) + '</span>' +
          (r.stab ? '<i class="fp-stab ' + fpStabCls(r.stab) + '">' + escHtml(r.stab) + '</i>' : '') + '</td>' +
          '<td class="fp-best"><span class="b-hit">' + (r.bestHit || 0) + '</span> / <span class="b-miss">' + (r.bestMiss || 0) + '</span></td>' +
          '<td><a class="fp-link" href="http://www.dabaisf.com:666/index.php?s=yuce&id=' + encodeURIComponent(r.id) + '" target="_blank" rel="noopener nofollow">查看</a></td>' +
          '</tr>';
      }).join('');
    }
    $('#fpUpdated').textContent = '算法更新 ' + ((d && d.updated) || '—') +
      ' · ' + (mk.label || '') + '已核对 ' + (cov.verified || 0) + ' 个历史节点' +
      (cov.mismatch ? ' · 不一致 ' + cov.mismatch : '') +
      (d && d.error ? ' · 同步异常：' + d.error : '') +
      ' · 来源：大白算法测试平台';
    $$('#fpTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.formula.tab));
  }

  /* ---------------- 双组：已发布组合统计 ---------------- */
  function dgBsCls(bs) { return bs === '大' ? 'dg-bs-big' : 'dg-bs-small'; }
  function dgOeCls(oe) { return oe === '单' ? 'dg-oe-odd' : 'dg-oe-even'; }

  function dgCell(key, cls) {
    return '<span class="dg-cell ' + dgBsCls(key[0]) + ' ' + dgOeCls(key[1]) + (cls ? ' ' + cls : '') + '">' +
      '<b>' + escHtml(key[0]) + '</b><b>' + escHtml(key[1]) + '</b></span>';
  }

  function renderDualCombos(du) {
    const box = $('#fpCombos');
    if (!box) return;
    const combos = (du && du.combos) || [];
    const counts = {};
    combos.forEach((c) => { counts[c.key] = c.count || 0; });
    const total = (du && du.coverage && du.coverage.ready) ||
      combos.reduce((s, c) => s + (c.count || 0), 0);
    if (!total) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<span>全部 ' + total + ' 个已发布组合：</span><i>' +
      ['大单', '大双', '小单', '小双'].map((k) => k + ' ' + (counts[k] || 0)).join(' · ') + '</i>';
  }

  /* ---------------- 内置共识 ---------------- */
  function biSetStatus(kind, text) {
    const el = $('#biStatus');
    if (!el) return;
    el.className = 'fp-status is-' + kind;
    el.innerHTML = '<i class="dot"></i><span></span>';
    el.lastElementChild.textContent = text;
  }

  function biCompareText(bi) {
    const cp = bi && bi.compare;
    if (!cp) return '上游双组暂未发布，仅展示内置共识';
    const up = cp.upstream || '—';
    const state = cp.state === 'same' ? '与上游一致' : cp.state === 'overlap' ? '与上游 1 组重叠' : '与上游存在分歧';
    return '上游 ' + up + ' · ' + state;
  }

  function biStreakText(s) {
    if (!s || !s.dir || !s.len) return '—';
    return (s.dir === 'hit' ? '连中 ' : '连错 ') + s.len + ' 期';
  }

  function renderBuiltin(bi) {
    if (!bi) return;
    state.builtin.data = bi;
    const c = bi.consensus || {};
    const dg = c.dg || {};
    const s = bi.summary || {};
    const ready = !!dg.pick;
    biSetStatus('ok', '共识已更新');
    $('#biIssue').textContent = bi.targetIssue || '——';
    const lv = $('#biLevel');
    lv.className = 'fp-level ' + (ready ? (dg.level || 'low') : 'low');
    lv.textContent = ready ? (dg.level === 'high' ? '高共识' : dg.level === 'mid' ? '一般' : '分歧') : '待计算';
    if (ready && dg.cells) {
      $('#biPair').innerHTML = dgCell(dg.cells[0], 'is-pick') +
        '<span class="dg-plus">+</span>' + dgCell(dg.cells[1], 'is-pick');
    } else {
      $('#biPair').innerHTML = '<span class="dg-cell is-wait">—</span><span class="dg-plus">+</span>' +
        '<span class="dg-cell is-wait">—</span>';
    }
    const cmp = $('#biCompare');
    cmp.textContent = biCompareText(bi);
    cmp.className = 'bi-compare' + (bi.compare && bi.compare.state ? ' is-' + bi.compare.state : '');

    const tr = bi.trend || {};
    const oeM = c.oe || {};
    const bsM = c.bs || {};
    const dimText = (m) => (m.pick
      ? m.pick + ' ' + (m.pct == null ? '—' : m.pct + '%') +
        (m.tilt >= 0.5 ? ' · 倾斜 ' + m.tilt + 'pp' : '')
      : '—');
    // 大小 / 单双 与双组并列展示：优先取综合融合结果，缺失时回退共识
    const dimsBox = $('#biDims');
    if (dimsBox) {
      const fz = bi.fusion || {};
      const tile = (label, m, fzM, kind) => {
        const src = fzM && fzM.pick ? fzM : m;
        if (!src || !src.pick) {
          return '<span class="bi-dim-tile is-wait"><i>' + label + '</i><b>—</b></span>';
        }
        return '<span class="bi-dim-tile"><i>' + label + '</i>' +
          '<b class="is-' + kind + '">' + escHtml(src.pick) + '</b>' +
          '<em>' + (src.pct == null ? '—' : escHtml(String(src.pct)) + '%') + '</em></span>';
      };
      dimsBox.innerHTML = tile('大小', bsM, fz.bs, 'bs') + tile('单双', oeM, fz.oe, 'oe');
    }
    const trendTip = tr.oe && tr.bs
      ? '单双连' + (tr.oe.len || 0) + '期 · 同长延续 ' + tr.oe.cond + '% · 近120延续 ' + tr.oe.persist + '%' +
        (oeM.trail == null ? '' : ' · 滚动 ' + oeM.trail + '%') + ' / ' +
        '大小连' + (tr.bs.len || 0) + '期 · 同长延续 ' + tr.bs.cond + '% · 近120延续 ' + tr.bs.persist + '%' +
        (bsM.trail == null ? '' : ' · 滚动 ' + bsM.trail + '%') +
        (bsM.tilt >= 0.5 ? ' · 大小概率倾斜 ' + bsM.tilt + 'pp（校准 0.5）' : '')
      : '';
    $('#biStats').innerHTML = [
      ['预估覆盖', ready ? dg.pct + '%' : '—'],
      ['覆盖范围', dg.cover || '—'],
      ['走势模式', tr.mode || '—', trendTip],
      ['大小倾向', dimText(bsM)],
      ['单双倾向', dimText(oeM)],
      ['近 30 期', s.recentHitRate == null ? '—' : s.recentHitRate + '%'],
      ['当前连势', biStreakText(s.streak)],
      ['最高连中', (s.bestHit || 0) + ' 期'],
      ['证据路数', ((bi.matchers || []).length || 4) + ' 路'],
    ].map(([k, v, tip]) => '<div class="bi-stat"' + (tip ? ' title="' + escHtml(tip) + '"' : '') +
      '><i>' + k + '</i><b>' + escHtml(String(v)) + '</b></div>').join('');

    const patBox = $('#biPattern');
    if (patBox) {
      const pat = bi.pattern;
      if (pat) {
        const low = pat.low && (pat.low.bs || pat.low.oe || pat.low.combo);
        patBox.innerHTML = '<b>同型趋势</b>' +
          '<span>近 <i>' + pat.k.bs + '</i> 期大小 / <i>' + pat.k.oe + '</i> 期单双 / <i>' + pat.k.combo + '</i> 期四象</span>' +
          '<span>匹配历史 <i>' + pat.matches.bs + ' / ' + pat.matches.oe + ' / ' + pat.matches.combo + '</i> 次' +
          (low ? '（样本偏少）' : '') + '</span>' +
          '<span>→ 大小 <i>' + pat.bs.pick + ' ' + pat.bs.pct + '%</i> · 单双 <i>' + pat.oe.pick + ' ' + pat.oe.pct + '%</i>' +
          ' · 同型参考 <i>' + pat.pair + ' ' + pat.coverage + '%</i></span>' +
          '<em>按 ' + (dg.edge && dg.edge.patternWeight != null ? dg.edge.patternWeight : 8) +
          ' 票并入方向共识；同型单独取组 1800 期 52.6%，与对角持平，只作形态旁证</em>';
      } else {
        patBox.innerHTML = '<b>同型趋势</b><span>历史样本不足（需 ≥80 期），暂不参与</span>';
      }
    }

    const cellBox = $('#biCells');
    if (cellBox) {
      const cells = (dg.combos || []).slice().sort((a, b) => b.pct - a.pct);
      cellBox.innerHTML = cells.length
        ? '<b>四象后验</b>' +
          cells.map((x) => '<span>' + x.key + ' <i>' + x.pct + '%</i></span>').join('') +
          '<span>→ 前二 <i>' + escHtml((dg.pick || '—') + ' ' + (dg.pct == null ? '—' : dg.pct + '%')) + '</i></span>' +
          '<em>方向票按 0.5 校准后取概率前二，对角不是回退项：概率被其他组合超过时自动换组。' +
          '1800 帧 walk-forward：四路融合 53.0%，与恒对角 53.0% 持平（证据弱时几乎不换组）</em>'
        : '';
    }

    const slotBox = $('#biSlot');
    if (slotBox) {
      const ts = bi.timeSlot;
      if (!ts) {
        slotBox.innerHTML = '<b>同时间 5 期</b><span>历史不足，暂不参与</span>';
      } else if (ts.low || ts.n < 3) {
        slotBox.innerHTML = '<b>同时间 5 期</b><span>同一时刻样本仅 <i>' + ts.n +
          '</i> 期（维护缺口），暂不参与融合</span>';
      } else {
        const r = ts.samples || [];
        const bsN = r.filter((x) => x.bs === '大').length;
        const oeN = r.filter((x) => x.oe === '单').length;
        slotBox.innerHTML = '<b>同时间 5 期</b>' +
          '<span>近 <i>' + ts.n + '</i> 天 <i>' + escHtml(ts.target) + '</i> 同刻开奖' +
          (ts.samples && ts.samples.length
            ? '（' + ts.samples.map((x) => escHtml(x.combo)).join('、') + '）' : '') + '</span>' +
          '<span>大 <i>' + bsN + '/' + ts.n + '</i> · 单 <i>' + oeN + '/' + ts.n + '</i>' +
          ' → 大小 <i>' + ts.bs.pick + ' ' + ts.bs.pct + '%</i> · 单双 <i>' + ts.oe.pick + ' ' + ts.oe.pct + '%</i></span>' +
          '<span>同时间参考 <i>' + escHtml(ts.pair) + ' ' + ts.pairs[0].pct + '%</i></span>' +
          '<em>按 ' + (ts.applied ? ts.applied.weight : 5) + ' 票、向 50% 收缩 ' +
          (ts.applied ? ts.applied.cal : 0.5) +
          ' 后并入方向共识；单独取组约 49%，低于对角，只作时间维度旁证</em>';
      }
    }

    const sumBox = $('#biSum');
    if (sumBox) {
      const sm = bi.sum;
      if (!sm) {
        sumBox.innerHTML = '<b>和值后继</b><span>历史样本不足（需 ≥120 期），暂不参与</span>';
      } else {
        const rc = sm.recent || [];
        sumBox.innerHTML = '<b>和值后继</b>' +
          '<span>本期和值 <i>' + sm.sum + '</i> → 历史同和值 <i>' + sm.n + '</i> 次' +
          (sm.low ? '（样本偏少，半权参与）' : '') + '</span>' +
          '<span>后继分布 大单 <i>' + sm.counts['大单'] + '</i> · 大双 <i>' + sm.counts['大双'] +
          '</i> · 小单 <i>' + sm.counts['小单'] + '</i> · 小双 <i>' + sm.counts['小双'] + '</i></span>' +
          '<span>→ 大小 <i>' + sm.bs.pick + ' ' + sm.bs.pct + '%</i> · 单双 <i>' + sm.oe.pick + ' ' + sm.oe.pct + '%</i>' +
          ' · 同和值参考 <i>' + escHtml(sm.pair) + ' ' + sm.coverage + '%</i></span>' +
          (rc.length ? '<em>最近同和值 → 下期：' + rc.slice(0, 4).map((x) =>
            escHtml(x.prev) + '→' + escHtml(x.issue) + ' ' + escHtml(x.combo)).join(' · ') + '</em>' : '') +
          '<em>按 8 票并入方向共识；1800 期单独取组 52.9%，与对角持平</em>';
      }
    }

    const simBox = $('#biSim');
    if (simBox) {
      const si = bi.sim;
      if (!si) {
        simBox.innerHTML = '<b>相似段</b><span>历史样本不足（需 ≥160 期），暂不参与</span>';
      } else {
        const ms = si.matches || [];
        simBox.innerHTML = '<b>相似段</b>' +
          '<span>近 <i>' + si.win + '</i> 期和值序列 → 历史最相似 <i>' + si.topk + '</i> 段，各取后 <i>' + si.follow + '</i> 期' +
          (si.low ? '（匹配段偏少，半权参与）' : '') + '</span>' +
          '<span>四象加权 大单 <i>' + si.counts['大单'] + '</i> · 大双 <i>' + si.counts['大双'] +
          '</i> · 小单 <i>' + si.counts['小单'] + '</i> · 小双 <i>' + si.counts['小双'] + '</i></span>' +
          '<span>→ 大小 <i>' + si.bs.pick + ' ' + si.bs.pct + '%</i> · 单双 <i>' + si.oe.pick + ' ' + si.oe.pct + '%</i>' +
          ' · 相似段参考 <i>' + escHtml(si.pair) + ' ' + si.coverage + '%</i></span>' +
          (ms.length ? '<em>最相似 3 段：' + ms.slice(0, 3).map((m) =>
            escHtml(m.at) + '（均差 ' + m.avg + '）→ ' + (m.next || []).map((x) => escHtml(x.combo)).join('、')).join(' · ') + '</em>' : '') +
          '<em>按 8 票并入方向共识；1800 期单独取组 52.8%，与对角持平</em>';
      }
    }

    const fuseBox = $('#biFusion');
    if (fuseBox) {
      const f = bi.fusion;
      // 各路证据的「选中方向 + 该方向概率」；prob 为 0..1，取两侧较大值
      const side = (m, up) => {
        if (!m || m.prob == null || !m.pick) return '—';
        const c = (m.pick === up ? m.prob : 1 - m.prob) * 100;
        return escHtml(m.pick + ' ' + (Math.round(c * 10) / 10) + '%');
      };
      const w = (f && f.weights) || {};
      const has = (k) => !!(f && f.oe && f.oe[k]);
      if (!f || !f.dg || !f.dg.pick) {
        fuseBox.innerHTML = '<b>综合动态融合</b><span>等待方向证据与四象后验…</span>';
      } else {
        const row = (label, key, weight, extra) => '<span>' + label + ' ' +
          (has(key) ? side(f.oe[key], '单') + ' / ' + side(f.bs[key], '大') : '—') +
          '（' + (weight || 0) + ' 票' + (extra || '') + '）</span>';
        fuseBox.innerHTML = '<b>综合动态融合</b>' +
          row('同型趋势', 'pattern', w.pattern) +
          row('同时间 5 期', 'slot', w.slot, '，收缩 0.5') +
          row('和值后继', 'sum', w.sum) +
          row('相似段', 'sim', w.sim) +
          '<span>→ 大小 <i>' + f.bs.pick + ' ' + f.bs.pct + '%</i> · 单双 <i>' + f.oe.pick + ' ' + f.oe.pct + '%</i>' +
          ' · 双组 <i>' + escHtml((f.dg.pick || '—') + ' ' + (f.dg.pct == null ? '—' : f.dg.pct + '%')) + '</i></span>' +
          '<em>四路每期按最新数据重算（中性底 8 票 50%），方向按 ' + f.cal + ' 校准后取四象后验前二；最终 oe / bs / dg 写入 predictions.db（__fuse 与 __all），开奖后自动复核</em>';
      }
    }

    const hist = bi.recent || [];
    $('#biHistNote').textContent = '开奖后复核' + (s.total ? ' · 已复核 ' + s.total + ' 期' : '');
    $('#biHist').innerHTML = hist.length ? hist.slice(0, 12).map((h) => {
      const mk = h.markets || {};
      const bs = (mk.bs || {}).pick || '—';
      const oe = (mk.oe || {}).pick || '—';
      const cls = h.settled ? (h.hit ? 'hit' : 'miss') : 'wait';
      const mark = h.settled ? (h.hit ? '✓' : '✗') : '待';
      const title = h.issue + ' 期 · 双组 ' + (h.pick || '—') + ' · 大小 ' + bs + ' · 单双 ' + oe +
        (h.settled ? ' · 开奖 ' + (h.actual || '') + '（和 ' + h.sum + '）' : ' · 待开奖');
      return '<span class="dg-hist-chip ' + cls + '" title="' + escHtml(title) + '">' +
        '<i>' + String(h.issue).slice(-3) + '</i><b>' + escHtml((h.pick || '—') + ' ' + bs + '/' + oe) + '</b><em>' + mark + '</em></span>';
    }).join('') : '<span class="dg-hist-empty">首期共识将在开奖后复核</span>';

    renderProjection(bi.projection);
  }

  async function loadBuiltin(silent) {
    const b = state.builtin;
    if (b.loading) return b.data;
    b.loading = true;
    if (!b.data) biSetStatus('loading', '正在计算…');
    try {
      const d = await api({ action: 'builtin', limit: 30 });
      renderBuiltin(d);
      return d;
    } catch (e) {
      biSetStatus('err', '计算失败');
      if (!silent) toast('内置共识加载失败：' + e.message, 'error');
      return null;
    } finally {
      b.loading = false;
    }
  }

  /* ---------------- 未来推演 ---------------- */
  const projClock = (ts) => {
    if (!ts) return '—';
    const d = new Date(Number(ts) + 8 * 3600 * 1000);
    return isNaN(d.getTime()) ? '—' : d.toISOString().slice(11, 19);
  };
  const dirCls = (v) => (v === '单' ? 'c-odd' : v === '双' ? 'c-even' : v === '大' ? 'c-big' : 'c-small');

  function projViewRun(p) {
    const b = state.builtin;
    const runs = (p && p.runs) || [];
    if (b.projRunId) {
      const hit = runs.find((r) => r.id === b.projRunId);
      if (hit) return hit;
    }
    const same = runs.find((r) => r.baseIssue === (p && p.baseIssue) && r.horizon === b.projHorizon);
    if (same) return same;
    if (p && p.current && p.current.horizon === b.projHorizon) return p.current;
    if (p && p.current) return p.current;
    return runs[0] || null;
  }

  function renderProjection(p) {
    if (!p) {
      const d = state.builtin.data;
      p = d && d.projection;
    }
    const box = $('#biProj');
    if (!box) return;
    const b = state.builtin;
    $$('#bpHorizon button').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.h) === b.projHorizon);
    });
    const run = projViewRun(p || {});
    const rows = (run && run.items) || [];
    if (run && rows.length) {
      $('#bpRange').textContent = rows[0].issue + ' – ' + rows[rows.length - 1].issue + ' · ' + run.horizon + ' 期';
    } else {
      $('#bpRange').textContent = '—';
    }
    const body = $('#bpBody');
    if (!rows.length) {
      const msg = p && p.ready > 0
        ? '该期数尚无记录，点击「重新推演」生成并留存'
        : '等待上游发布下期预测（通常在开奖前 1–2 分钟）';
      body.innerHTML = '<tr><td colspan="7" class="bp-empty">' + escHtml(msg) + '</td></tr>';
    } else {
      body.innerHTML = rows.map((it, idx) => {
        const res = it.settled
          ? (it.hit ? '<span class="hit">中</span>' : '<span class="miss">错</span>')
          : '<span class="wait">待开奖</span>';
        const lean = it.oe + ' ' + it.oePct + '% · ' + it.bs + ' ' + it.bsPct + '%';
        const altTxt = it.model && it.model !== 'diag' ? '对角 大双+小单' : '备 大单+小双';
        return '<tr' + (idx === 0 ? ' class="is-next"' : '') + '>' +
          '<td class="bp-issue">' + escHtml(it.issue) + '<i>' + (it.h === 1 ? '首期' : '+' + it.h) + '</i></td>' +
          '<td class="bp-pair">' + escHtml(it.pair) + '<em>' + escHtml(altTxt) + '</em></td>' +
          '<td class="bp-cov">' + (it.coverage == null ? '—' : it.coverage + '%') + '</td>' +
          '<td class="' + dirCls(it.oe) + '">' + escHtml(it.oe) + '</td>' +
          '<td class="' + dirCls(it.bs) + '">' + escHtml(it.bs) + '</td>' +
          '<td class="bp-lean">' + escHtml(lean) + '</td>' +
          '<td class="bp-res">' + res + '</td></tr>';
      }).join('');
    }

    const s = (p && p.summary) || {};
    const parts = [];
    parts.push('模型 ' + ((p && p.model) || 'proj-v3'));
    if (p && p.pattern) {
      parts.push('同型匹配 ' + p.pattern.matches.bs + '/' + p.pattern.matches.oe + '/' + p.pattern.matches.combo +
        ' 次 → 参考 ' + p.pattern.pair + ' ' + p.pattern.coverage + '%');
    }
    if (run) parts.push('生成于 ' + projClock(run.createdAt));
    if (run) parts.push(run.frozen ? '已结算冻结' : '未结算前可重新推演');
    if (run && run.settledCount) {
      parts.push('本轮 ' + run.settledCount + '/' + rows.length + ' 期已复核 · 双组 ' + run.hitPair +
        ' · 单双 ' + run.hitOe + ' · 大小 ' + run.hitBs);
    }
    if (s.runs) {
      parts.push('累计 ' + s.runs + ' 条记录 / ' + (s.settled || 0) + ' 期复核' +
        (s.pairRate == null ? '' : ' · 双组 ' + s.pairRate + '% · 单双 ' + s.oeRate + '% · 大小 ' + s.bsRate + '%'));
    }
    if (p && !p.ready) parts.push('上游尚未发布，暂无法生成');
    $('#bpFoot').textContent = parts.join(' · ') +
      '。首期按方向边（每期近 60 期表现选前 50% 算法 · 单双顺向 / 大小回摆）并混入同型趋势，' +
      '第 2 期起方向与同型影响按 0.65 衰减，倾斜不足自动回落结构对角（大双+小单 53.8%）。';

    const chips = ((p && p.runs) || []).slice(0, 12).map((r) => {
      const active = run && run.id === r.id ? ' active' : '';
      const rate = r.settledCount ? r.hitPair + '/' + r.settledCount : '待';
      const cls = r.settledCount && r.hitPair === 0 ? ' miss' : '';
      return '<span class="bp-run' + active + '" data-id="' + r.id + '" data-h="' + r.horizon + '"' +
        ' title="' + escHtml('基准 ' + r.baseIssue + ' · ' + r.horizon + ' 期 · 双组 ' + r.hitPair + '/' + r.settledCount +
          ' · 单双 ' + r.hitOe + ' · 大小 ' + r.hitBs) + '">' +
        '<b>' + String(r.baseIssue).slice(-3) + '</b>·' + r.horizon + '期 <span class="' + cls.trim() + '">' + rate + '</span></span>';
    }).join('');
    $('#bpRuns').innerHTML = chips;
  }

  async function generateProjection(horizon) {
    const b = state.builtin;
    if (b.projBusy) return;
    const h = Number(horizon) || b.projHorizon || 8;
    b.projHorizon = h;
    b.projBusy = true;
    const btn = $('#bpGen');
    const old = btn ? btn.textContent : '';
    if (btn) btn.textContent = '推演中…';
    try {
      const p = await api({ action: 'builtin/projection' }, { method: 'POST', body: { horizon: h } });
      if (b.data) b.data.projection = p;
      b.projRunId = null;
      renderProjection(p);
      if (p.frozen) toast('该期推演已结算冻结，展示原记录');
      else if (p.ready === 0) toast('上游尚未发布下期预测，稍后再试');
      else if (p.created) toast(h + ' 期推演已生成并存档');
      return p;
    } catch (e) {
      toast('推演生成失败：' + e.message, 'error');
      return null;
    } finally {
      b.projBusy = false;
      if (btn) btn.textContent = old || '重新推演';
    }
  }


  /* ---------------- 预测记录弹框 ---------------- */
  function fmtRecTime(s) {
    if (!s) return '—';
    return String(s).slice(5);
  }

  let predLoadTick = null;

  function predLoadingHTML() {
    const row = '<div class="pred-skel-row">' +
      '<span class="skel"></span><span class="skel"></span><span class="skel"></span>' +
      '<span class="skel"></span><span class="skel"></span></div>';
    return '<div class="pred-loading">' +
      '<div class="pred-load-head"><span class="pred-spin"></span><b>正在拉取预测记录</b>' +
      '<em id="predElapsed">0.0s</em></div>' +
      '<div class="pred-progress"><span></span></div>' +
      row.repeat(5) +
      '<div class="pred-load-stage" id="predLoadStage">连接预测账本…</div>' +
      '</div>';
  }

  function stopPredLoading() {
    if (predLoadTick) clearInterval(predLoadTick);
    predLoadTick = null;
  }

  function startPredLoading() {
    stopPredLoading();
    const start = Date.now();
    predLoadTick = setInterval(() => {
      const ms = Date.now() - start;
      const el = document.getElementById('predElapsed');
      if (el) el.textContent = (ms / 1000).toFixed(1) + 's';
      const stage = document.getElementById('predLoadStage');
      if (!stage) return;
      stage.textContent = ms < 700 ? '连接预测账本…'
        : ms < 1800 ? '读取最近记录与复核状态…'
          : ms < 3500 ? '汇总命中、连中与连错数据…'
            : '服务器响应较慢，仍在拉取…';
    }, 120);
  }

  function setPredCopyEnabled(on) {
    const btn = $('#predCopy');
    if (btn) btn.disabled = !on;
  }

  async function loadPredictions(silent) {
    const p = state.pred;
    if (p.loading) return;
    p.loading = true;
    const modal = document.getElementById('predModal');
    if (modal) modal.classList.add('is-loading');
    setPredCopyEnabled(false);
    if (!silent) {
      $('#predList').innerHTML = predLoadingHTML();
      startPredLoading();
    }
    try {
      p.data = await api({ action: 'predictions' });
      stopPredLoading();
      renderPredictions();
    } catch (e) {
      stopPredLoading();
      if (!silent) $('#predList').innerHTML = '<div class="pred-empty">加载失败：' + escHtml(e.message) + '</div>';
    } finally {
      if (modal) modal.classList.remove('is-loading');
      p.loading = false;
      setPredCopyEnabled(!!p.data);
    }
  }

  /** 把最近 N 期合并成可复制的纯文本（期号 / 单双 / 大小 / 双组 / 双组结果） */
  function predCopyText(limit) {
    const n = Math.max(1, Math.min(30, Number(limit) || 10));
    if (state.pred.market === 'bi') {
      const bi = state.builtin.data;
      if (!bi || !(bi.recent || []).length) return '';
      return (bi.recent || []).slice(0, n).map((h) => {
        const mk = h.markets || {};
        const bs = (mk.bs || {}).pick || '—';
        const oe = (mk.oe || {}).pick || '—';
        const res = h.settled
          ? '和值' + h.sum + ' ' + (h.actual || '') + '  ' + (h.hit ? '中' : '错')
          : '等待开奖';
        return h.issue + '期   大小 ' + bs + '   单双 ' + oe + '   双组 ' + (h.pick || '—') + '   ' + res;
      }).join('\n');
    }
    const d = state.pred.data;
    if (!d || !d.markets) return '';
    const map = new Map();
    for (const key of ['oe', 'bs', 'dg']) {
      const recs = (d.markets[key] && d.markets[key].records) || [];
      for (const r of recs) {
        if (!r || r.issue == null) continue;
        const issue = String(r.issue);
        let g = map.get(issue);
        if (!g) { g = { issue, recs: {} }; map.set(issue, g); }
        g.recs[key] = r;
      }
    }
    const rows = Array.from(map.values())
      .sort((a, b) => Number(b.issue) - Number(a.issue))
      .slice(0, n);
    if (!rows.length) return '';
    return rows.map((g) => {
      const oe = g.recs.oe || {};
      const bs = g.recs.bs || {};
      const dg = g.recs.dg || {};
      const pick = (r) => (r && r.pick ? String(r.pick) : '—');
      const main = dg.pick ? dg : (oe.pick ? oe : bs);
      let res = '—';
      if (main && main.pick) {
        res = !main.settled ? '等待开奖' : (main.hit ? '中' : '错');
      }
      const base = g.issue + '期   ' + pick(oe) + '   ' + pick(bs) + '   ' + pick(dg);
      if (!main || !main.pick || !main.settled) return base + '   ' + res;
      let nums = null;
      for (const r of [main, dg, oe, bs]) {
        if (r && Array.isArray(r.nums) && r.nums.length === 3) { nums = r.nums; break; }
      }
      const sum = main.sum == null ? null : Number(main.sum);
      const combo = main.combo || (sum == null ? '' : (sum >= 14 ? '大' : '小') + (sum % 2 ? '单' : '双'));
      const draw = nums && sum != null
        ? nums.join(' + ') + ' =' + sum + (combo ? ' ' + combo : '')
        : sum != null ? '和值' + sum + (combo ? ' ' + combo : '') : '—';
      return base + '   ' + draw + '  ' + res;
    }).join('\n');
  }

  function legacyCopyText(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { ta.setSelectionRange(0, ta.value.length); } catch (e) { /* ignore */ }
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (e) { /* 回退到 execCommand */ }
    }
    return legacyCopyText(text);
  }

  async function copyRecentPredictions() {
    if (state.pred.loading || state.builtin.loading) { toast('记录正在拉取，请稍候'); return; }
    if (state.pred.market === 'bi') {
      if (!state.builtin.data) await loadBuiltin(true);
    } else if (!state.pred.data) {
      await loadPredictions(true);
    }
    const text = predCopyText(10);
    if (!text) { toast('暂无可复制的预测记录'); return; }
    const ok = await copyText(text);
    toast(ok ? '已复制最近 10 期' + (state.pred.market === 'bi' ? '内置共识' : ' · 结果按双组判定') : '复制失败，请长按记录手动选择');
  }

  function renderBuiltinModal() {
    const modal = document.getElementById('predModal');
    if (modal) { modal.classList.toggle('is-bi', true); modal.classList.toggle('is-dual', false); }
    $$('#predTabs button').forEach((b) => b.classList.toggle('active', b.dataset.mkt === 'bi'));
    setPredCopyEnabled(false);
    const bi = state.builtin.data;
    if (!bi) {
      $('#predStats').innerHTML = '';
      renderPredRuns(null);
      $('#predListHead').innerHTML = '<span>期号</span><span>双组</span><span>大小</span><span>单双</span><span>开奖</span><span>结果</span>';
      $('#predList').innerHTML = '<div class="pred-empty">正在计算内置共识…</div>';
      if (!state.builtin.loading) loadBuiltin(true).then(() => { if (state.pred.market === 'bi') renderBuiltinModal(); });
      return;
    }
    const s = bi.summary || {};
    const c = bi.consensus || {};
    const dg = c.dg || {};
    const tr = bi.trend || {};
    const oeM = c.oe || {};
    const bsM = c.bs || {};
    const fz = bi.fusion || {};
    const dimText = (m, f) => {
      const src = (f && f.pick) ? f : m;
      return src && src.pick ? src.pick + ' ' + (src.pct == null ? '—' : src.pct + '%') : '—';
    };
    setPredCopyEnabled((bi.recent || []).length > 0);
    $('#predListHead').innerHTML = '<span>期号</span><span>双组</span><span>大小</span><span>单双</span><span>开奖</span><span>结果</span>';
    $('#predNote').textContent = '内置共识只读取本地开奖记录，由四路历史匹配（同型趋势 / 同时间 5 期 / 和值后继 / 相似段）共同给出方向，按 0.5 校准形成四象后验并取前二，不预设对角。这里只保留本站逐期赛前快照与开奖后复核：大小 / 单双 / 双组分别判定，不记录三方算法，不做事后补录。';
    const stats = [
      ['共识双组', dg.pick || '—'],
      ['预估覆盖', dg.pct == null ? '--' : dg.pct + '%'],
      ['覆盖', dg.cover || '—'],
      ['走势', tr.mode || '—'],
      ['大小 / 单双', dimText(bsM, fz.bs) + ' · ' + dimText(oeM, fz.oe)],
      ['近 30 期', s.recentHitRate == null ? '--' : s.recentHitRate + '%'],
      ['当前连势', biStreakText(s.streak)],
      ['最高连中', (s.bestHit || 0) + ' 期'],
      ['最高连错', (s.bestMiss || 0) + ' 期'],
      ['已复核', (s.total || 0) + ' 期'],
    ];
    $('#predStats').innerHTML = stats.map(([k, v]) =>
      '<div class="ps"><i>' + k + '</i><b>' + escHtml(String(v)) + '</b></div>').join('');
    renderPredRuns(null);

    const hist = bi.recent || [];
    if (!hist.length) {
      $('#predList').innerHTML = '<div class="pred-empty">暂无内置共识记录，下期开奖后开始复核</div>';
      return;
    }
    const cell = (m) => {
      if (!m || !m.pick) return '<span class="bi-cell is-wait">—</span>';
      const badge = m.settled
        ? (m.hit ? '<em class="hit">✓</em>' : '<em class="miss">✗</em>')
        : '<em class="wait">待</em>';
      return '<span class="bi-cell"><b>' + escHtml(m.pick) + '</b>' +
        (m.pct == null ? '' : '<i>' + escHtml(String(m.pct)) + '%</i>') + badge + '</span>';
    };
    $('#predList').innerHTML = hist.map((h) => {
      const mk = h.markets || {};
      const res = h.settled
        ? (h.hit ? '<span class="badge-hit">中</span>' : '<span class="badge-miss">错</span>')
        : '<span class="badge-wait">待开奖</span>';
      const act = h.settled
        ? escHtml(h.actual || '—') + (h.sum == null ? '' : ' <i>' + h.sum + '</i>')
        : '—';
      return '<div class="pred-row bi-ledger-row">' +
        '<span class="bi-issue">' + escHtml(h.issue) + '</span>' +
        '<span class="bi-dg">' + cell(mk.dg) + '</span>' +
        '<span class="bi-bs">' + cell(mk.bs) + '</span>' +
        '<span class="bi-oe">' + cell(mk.oe) + '</span>' +
        '<span class="bi-act">' + act + '</span>' +
        '<span class="bi-res">' + res + '</span>' +
        '</div>';
    }).join('');
  }

  /** 预测账本弹框的连长分布（复用规律分析账本的 chip 样式） */
  function renderPredRuns(s) {
    const box = $('#predRuns');
    if (!box) return;
    const runs = s && s.runs;
    if (!runs || (!runs.hit.length && !runs.miss.length)) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML =
      '<div class="rl-runs-head"><span>连长分布</span><i>自入账以来 · 只计 2 连及以上</i></div>' +
      rhythmRunRow('连中', 'is-hit', runs.hit) +
      rhythmRunRow('连错', 'is-miss', runs.miss);
  }

  function renderPredictions() {
    if (state.pred.market === 'bi') { renderBuiltinModal(); return; }
    const p = state.pred;
    const d = p.data;
    const isDual = p.market === 'dg';
    const modal = document.getElementById('predModal');
    if (modal) { modal.classList.toggle('is-dual', isDual); modal.classList.toggle('is-bi', false); }
    if (!d) {
      setPredCopyEnabled(false);
      $$('#predTabs button').forEach((b) => b.classList.toggle('active', b.dataset.mkt === p.market));
      $('#predStats').innerHTML = '';
      renderPredRuns(null);
      $('#predListHead').innerHTML = '<span>期号</span><span>记录时间</span><span>' +
        (isDual ? '推荐双组' : '融合推荐') + '</span><span>实际</span><span>结果</span>';
      $('#predList').innerHTML = '<div class="pred-empty">正在加载' +
        (isDual ? '双组' : p.market === 'bs' ? '大小' : '单双') + '预测记录…</div>';
      return;
    }
    const hasAny = ['oe', 'bs', 'dg'].some((k) => (((d.markets || {})[k] || {}).records || []).length > 0);
    setPredCopyEnabled(hasAny);
    const meta = isDual ? { label: '双组', pickHead: '推荐双组' }
      : p.market === 'bs' ? { label: '大小', pickHead: '融合推荐' } : { label: '单双', pickHead: '融合推荐' };
    $$('#predTabs button').forEach((b) => b.classList.toggle('active', b.dataset.mkt === p.market));
    const mk = (d.markets && d.markets[p.market]) || {};
    const s = mk.summary || {};
    const recs = mk.records || [];

    $('#predListHead').innerHTML = '<span>期号</span><span>记录时间</span><span>' + meta.pickHead +
      '</span><span>实际</span><span>结果</span>';
    $('#predNote').textContent = isDual
      ? '双组 = 四象中选两组，开奖落在任一组即命中；账本只记录本站赛前的最终双组推荐，不记录三方算法，也不做事后补录。'
      : '开奖前记录本站当期推荐（组合拆分 + 全池形态簇一票制，不按个体命中率或连错剔除；单双簇票打平时由原生单双全池多数改判。原生宽池与内置四路仅作同向旁证），即面板最终展示方向；开奖后用本地数据复核，只记录本站预测，不做事后补录。标「旧口径」的行为升级前记录的原生宽池共识。';

    const stats = [
      ['已记录', s.total || 0],
      ['已结算', s.settled || 0],
      [isDual ? '覆盖命中' : '命中率', s.hitRate == null ? '--' : s.hitRate + '%'],
      [isDual ? '近30组' : '近30期', s.recentHitRate == null ? '--' : s.recentHitRate + '%'],
      ['当前连续', s.streak && s.streak.len ? (s.streak.dir === 'hit' ? '连中 ' : '连错 ') + s.streak.len : '—'],
      ['最高连中', s.bestHit || 0],
      ['最高连错', s.bestMiss || 0],
      ['待开奖', s.pending || 0],
    ];
    $('#predStats').innerHTML = stats.map(([k, v]) =>
      '<div class="ps"><i>' + k + '</i><b>' + escHtml(String(v)) + '</b></div>').join('');
    renderPredRuns(s);

    if (!recs.length) {
      $('#predList').innerHTML = '<div class="pred-empty">' + meta.label +
        '尚无预测记录 · 站点发布下期预测后自动记录（通常在开奖前 1–2 分钟）</div>';
      return;
    }

    $('#predList').innerHTML = recs.map((r) => {
      const modeTxt = r.mode ? (REC_MODE_TEXT[r.mode] || r.mode) : '';
      const modeTag = modeTxt
        ? '<i class="pr-mode is-' + escHtml(r.mode) + '">' + escHtml(modeTxt) + '</i>' : '';
      let pick;
      if (isDual && r.pick) {
        const cells = String(r.pick).split('+');
        pick = '<span class="pr-pick duo">' + cells.map((x) =>
          '<b class="' + dgBsCls(x[0]) + ' ' + dgOeCls(x[1]) + '">' + escHtml(x) + '</b>').join('<i>+</i>') + '</span>' +
          (r.pct != null ? '<i class="pr-pct">' + r.pct + '%</i>' : '') + modeTag;
      } else {
        pick = r.pick
          ? '<span class="pr-pick ' + fpPickClass(r.pick) + '">' + escHtml(r.pick) + '</span>' +
            (r.pct != null ? '<i class="pr-pct">' + r.pct + '%</i>' : '') + modeTag
          : '<span class="pr-pick">—</span>';
      }
      const actual = r.settled
        ? '<span class="pr-actual">' + (isDual
          ? '<b class="pr-combo">' + escHtml(r.actual || '—') + '</b> · '
          : '') + '和 ' + r.sum + (isDual ? '' : ' · ' + escHtml(r.actual || '—')) + '</span>'
        : '<span class="pr-actual dim">待开奖</span>';
      const res = r.settled
        ? (r.hit ? '<span class="pr-res hit">中</span>' : '<span class="pr-res miss">错</span>')
        : '<span class="pr-res wait">待定</span>';
      return '<div class="pred-row' + (isDual ? ' is-dual' : '') + '">' +
        '<span class="pr-issue">' + escHtml(r.issue) + '</span>' +
        '<span class="pr-time">' + escHtml(fmtRecTime(r.at)) + '</span>' +
        '<span class="pr-pick-cell">' + pick + '</span>' +
        actual + res +
        '</div>';
    }).join('');
  }

  let predTimer = null;

  function openPredModal(market) {
    const m = document.getElementById('predModal');
    if (!m) return;
    const mk = market || state.formula.market;
    state.pred.market = mk === 'bs' || mk === 'dg' || mk === 'bi' ? mk : 'oe';
    m.hidden = false;
    m.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-modal-open');
    requestAnimationFrame(() => m.classList.add('show'));
    setTimeout(() => m.classList.add('show'), 40);
    if (state.pred.market === 'bi') {
      renderBuiltinModal();
      loadBuiltin();
    } else {
      loadPredictions();
    }
    if (predTimer) clearInterval(predTimer);
    predTimer = setInterval(() => {
      if (m.hidden) return;
      if (state.pred.market === 'bi') loadBuiltin(true);
      else loadPredictions(true);
    }, 15000);
  }

  function closePredModal() {
    const m = document.getElementById('predModal');
    if (!m) return;
    m.classList.remove('show');
    m.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('is-modal-open');
    if (predTimer) { clearInterval(predTimer); predTimer = null; }
    stopPredLoading();
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 220);
  }

  /* ---------------- 对错趋势比对 ---------------- */
  async function loadTrends(silent) {
    const t = state.trend;
    if (t.loading) return;
    t.loading = true;
    if (!silent) {
      $('#trendTable').innerHTML = '<tbody><tr><td class="t-empty">正在读取趋势…</td></tr></tbody>';
      $('#trendCompare').innerHTML = '';
    }
    try {
      t.data = await api({ action: 'trends', market: t.market, limit: t.range });
      const algos = (t.data.rows || []).filter((r) => !r.synthetic).slice(0, 2).map((r) => r.id);
      const ids = new Set((t.data.rows || []).map((r) => r.id));
      t.sel = t.sel.filter((id) => ids.has(id));
      if (!t.sel.length) t.sel = algos.slice(0, 2);
      renderTrends(silent);
    } catch (e) {
      $('#trendTable').innerHTML = '<tbody><tr><td class="t-empty">加载失败：' + escHtml(e.message) + '</td></tr></tbody>';
      $('#trendCompare').innerHTML = '<div class="tc-empty">趋势加载失败，请稍后刷新。</div>';
    } finally {
      t.loading = false;
    }
  }

  function renderTrends(keepScroll) {
    const t = state.trend;
    const d = t.data;
    if (!d) return;
    $$('#trendTabs button').forEach((b) => b.classList.toggle('active', b.dataset.mkt === t.market));
    $$('#trendRange button').forEach((b) => b.classList.toggle('active', +b.dataset.range === t.range));
    const issues = d.issues || [];
    const rows = d.rows || [];
    $('#trendTitle').textContent = (d.label || '') + ' · 对错趋势比对';

    const sc = $('#trendScroll');
    const prevLeft = sc ? sc.scrollLeft : 0;
    const prevTop = sc ? sc.scrollTop : 0;

    if (!issues.length) {
      $('#trendTable').innerHTML = '<tbody><tr><td class="t-empty">暂无足够的已开奖预测节点（等待算法刷新）</td></tr></tbody>';
      $('#trendHint').textContent = '共 0 期';
      $('#trendCompare').innerHTML = '<div class="tc-empty">暂无可对比数据。</div>';
      return;
    }

    const head = '<thead><tr><th class="tt-name">算法 / 连势</th>' + issues.map((x, i) => {
      const tail = String(x.issue).slice(-3);
      const tip = x.issue + ' 期 · 和值 ' + x.sum + ' → ' + x.actual;
      return '<th class="tt-issue' + (i === issues.length - 1 ? ' latest' : '') +
        '" title="' + escHtml(tip) + '"><b>' + tail + '</b><i>' + escHtml(x.actual) + '</i></th>';
    }).join('') + '</tr></thead>';

    const body = rows.map((r) => {
      const selCls = t.sel.includes(r.id) ? ' sel' : '';
      const rank = r.synthetic
        ? '<span class="tr-rank led">本站</span>'
        : '<span class="tr-rank">' + pad2(r.rank) + '</span>';
      const st = r.streak && r.streak.len
        ? '<span class="tr-streak ' + (r.streak.dir === 'hit' ? 'hit' : 'miss') + '">连' +
          (r.streak.dir === 'hit' ? '中' : '错') + ' ' + r.streak.len + '</span>'
        : '';
      const cells = issues.map((x, i) => {
        const h = r.hits[i];
        const cls = h === 1 ? 'h' : h === 0 ? 'm' : 'n';
        const pr = r.preds[i] || '—';
        const res = h === 1 ? '命中' : h === 0 ? '未中' : '无数据';
        const tip = x.issue + ' 期 · 预测 ' + pr + ' · 开奖和 ' + x.sum + '（' + x.actual + '）· ' + res;
        return '<td><span class="tc ' + cls + '" title="' + escHtml(tip) + '"></span></td>';
      }).join('');
      return '<tr class="trend-row' + (r.synthetic ? ' ledger' : '') + selCls + '" data-id="' + escHtml(r.id) + '">' +
        '<td class="tt-name" title="点击选择对比">' + rank +
        '<span class="tr-name">' + escHtml(r.name) + '</span>' + st + '</td>' + cells + '</tr>';
    }).join('');

    $('#trendTable').innerHTML = head + '<tbody>' + body + '</tbody>';
    renderTrendCompare();
    updateTrendHint();
    if (sc) {
      if (keepScroll) {
        sc.scrollLeft = prevLeft;
        sc.scrollTop = prevTop;
      } else {
        sc.scrollLeft = sc.scrollWidth;
      }
    }
  }

  function renderTrendCompare() {
    const t = state.trend;
    const d = t.data;
    if (!d) return;
    const rows = d.rows || [];
    const issues = d.issues || [];
    const [a, b] = t.sel.map((id) => rows.find((r) => r.id === id));
    const box = $('#trendCompare');
    if (!a || !b) {
      box.innerHTML = '<div class="tc-empty">选择两个算法（点击左侧算法名）即可对比它们的对错轨迹。</div>';
      return;
    }
    let sameHit = 0, sameMiss = 0, aHitB = 0, aMissB = 0, common = 0;
    const diffs = [];
    issues.forEach((x, i) => {
      const ha = a.hits[i];
      const hb = b.hits[i];
      if (ha == null || hb == null) return;
      common++;
      if (ha === 1 && hb === 1) sameHit++;
      else if (ha === 0 && hb === 0) sameMiss++;
      else if (ha === 1 && hb === 0) { aHitB++; diffs.push({ x, aHit: true }); }
      else { aMissB++; diffs.push({ x, aHit: false }); }
    });
    const chips = diffs.slice(-10).reverse().map((o) => {
      const tail = String(o.x.issue).slice(-3);
      const who = o.aHit ? a.name : b.name;
      const tip = o.x.issue + ' 期 · ' + a.name + (o.aHit ? ' 命中' : ' 未中') + ' / ' +
        b.name + (o.aHit ? ' 未中' : ' 命中') + ' · 和 ' + o.x.sum + '（' + o.x.actual + '）';
      return '<span class="tc-chip" title="' + escHtml(tip) + '">' + tail + ' ' + escHtml(who) + '✓</span>';
    }).join('');
    box.innerHTML =
      '<div class="tc-head"><b>' + escHtml(a.name) + '</b><span class="tc-vs">vs</span><b>' + escHtml(b.name) +
      '</b><span class="tc-common">共同样本 ' + common + ' 期</span></div>' +
      '<div class="tc-grid">' +
      '<div class="tc-cell hit"><i>两算法同对</i><b>' + sameHit + '</b></div>' +
      '<div class="tc-cell miss"><i>两算法同错</i><b>' + sameMiss + '</b></div>' +
      '<div class="tc-cell"><i>' + escHtml(a.name) + ' 对 · ' + escHtml(b.name) + ' 错</i><b>' + aHitB + '</b></div>' +
      '<div class="tc-cell"><i>' + escHtml(a.name) + ' 错 · ' + escHtml(b.name) + ' 对</i><b>' + aMissB + '</b></div>' +
      '</div>' +
      (diffs.length
        ? '<div class="tc-diff"><span>最近分歧：</span>' + chips + '</div>'
        : '<div class="tc-diff">两算法在共同样本内对错完全一致。</div>');
  }

  function updateTrendHint() {
    const t = state.trend;
    const rows = (t.data && t.data.rows) || [];
    const names = t.sel.map((sid) => (rows.find((r) => r.id === sid) || {}).name).filter(Boolean);
    $('#trendHint').textContent = names.length === 2
      ? '对比：' + names[0] + ' vs ' + names[1]
      : '共 ' + ((t.data && t.data.issues) || []).length + ' 期 · 点击算法名选择对比（最多 2 个）';
  }

  function selectTrendRow(id) {
    const t = state.trend;
    const i = t.sel.indexOf(id);
    if (i >= 0) t.sel.splice(i, 1);
    else {
      t.sel.push(id);
      if (t.sel.length > 2) t.sel.shift();
    }
    $$('#trendTable tr[data-id]').forEach((tr) => {
      tr.classList.toggle('sel', t.sel.includes(tr.dataset.id));
    });
    renderTrendCompare();
    updateTrendHint();
  }

  function openTrendModal() {
    const m = $('#trendModal');
    if (!m) return;
    state.trend.market = state.formula.market;
    state.trend.sel = [];
    m.hidden = false;
    m.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-modal-open');
    requestAnimationFrame(() => m.classList.add('show'));
    setTimeout(() => m.classList.add('show'), 40);
    loadTrends();
    if (state.trend.timer) clearInterval(state.trend.timer);
    state.trend.timer = setInterval(() => { if (!m.hidden) loadTrends(true); }, 30000);
  }

  function closeTrendModal() {
    const m = $('#trendModal');
    if (!m) return;
    m.classList.remove('show');
    m.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('is-modal-open');
    if (state.trend.timer) { clearInterval(state.trend.timer); state.trend.timer = null; }
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 220);
  }

  /* ---------------- 算法规律分析 ---------------- */
  const RHYTHM_MODE = {
    top3: '节奏前三多数票',
    wide: '全池多数票',
    cluster: '形态簇投票',
    fuse: '双轨融合',
    tilt: '强票倾斜',
    dyn: '方向动态',
    base: '结构底',
  };
  const RHYTHM_NAME = { oe: '单双', bs: '大小', combo: '组合 · 双组' };

  async function loadRhythm(silent) {
    const r = state.rhythm;
    if (r.loading) return;
    r.loading = true;
    if (!silent) {
      $('#rhythmCards').innerHTML = '<div class="rhythm-skel"></div><div class="rhythm-skel"></div><div class="rhythm-skel"></div>';
      $('#rhythmTable').innerHTML = '<tbody><tr><td class="t-empty">正在分析算法命中节奏…</td></tr></tbody>';
      $('#rhythmSummary').hidden = true;
      $('#rhythmFoot').innerHTML = '';
      $('#rhythmVotes').hidden = true;
    }
    try {
      r.data = await api({ action: 'rhythm' });
      renderRhythm();
    } catch (e) {
      $('#rhythmTable').innerHTML = '<tbody><tr><td class="t-empty">加载失败：' + escHtml(e.message) + '</td></tr></tbody>';
      $('#rhythmFoot').innerHTML = '';
      const noteEl = $('#rhythmNote');
      if (noteEl) noteEl.textContent = '算法规律加载失败，请稍后刷新。';
    } finally {
      r.loading = false;
    }
  }

  function rhythmBtText(bt, baseLabel, cell) {
    if (!bt) return '';
    const v = (x) => (x == null ? '—' : x + '%');
    let s = '本地 ' + bt.frames + ' 帧 · 本规则 ' + v(bt.rule) + ' · ' + baseLabel + ' ' + v(bt.base);
    if (cell != null) s += ' · 最高票单格 ' + v(bt.cell);
    return s;
  }

  function rhythmCardHtml(o) {
    const cls = 'rhythm-card' + (o.wait ? ' is-wait' : '') + (o.watch ? ' is-watch' : '') + (o.pair ? ' is-pair' : '');
    return '<article class="' + cls + '">' +
      '<div class="rc-label">' + o.label + '</div>' +
      '<div class="rc-main"><b class="rc-pick">' + o.main + '</b>' +
        (o.badge ? '<span class="rc-badge">' + o.badge + '</span>' : '') + '</div>' +
      '<div class="rc-sub">' + o.sub + '</div>' +
      (o.bt ? '<div class="rc-bt">' + o.bt + '</div>' : '') +
      '</article>';
  }

  /** 方向卡片副标题：簇投票时给出簇数/最大簇/纠正结果，否则给出原多数票口径 */
  function rhythmDirSub(x, poolLabel) {
    const cnt = x.counts || {};
    const cntTxt = Object.keys(cnt).map((k) => k + ' ' + cnt[k]).join(' · ');
    let sub;
    if (x.cluster) {
      const c = x.cluster;
      sub = '全池 ' + x.pool + ' 个算法 · 形态簇 ' + c.n + ' 个（合并 ' + c.merged + ' 个同型算法）· 簇票 ' + cntTxt +
        (c.changed ? ' · 已纠正多数票 ' + escHtml(c.base) + '→' + escHtml(x.pred) : ' · 与多数票一致');
    } else {
      sub = poolLabel + ' ' + x.pool + ' 个算法：' + cntTxt;
    }
    return sub;
  }

  /** 单双融合副句：原生单双全池多数票、是否触发改判 */
  function rhythmFuseText(x) {
    const f = x && x.fuse;
    if (!f) return '';
    const cnt = f.counts || {};
    const cntTxt = Object.keys(cnt).map((k) => k + ' ' + cnt[k]).join(' · ');
    let state;
    if (f.rolledBack) {
      state = '改判已回滚（770 帧净负），仅 0 权重参考';
    } else if (f.applied) {
      state = f.changed && x.cluster
        ? '打平改判 ' + escHtml(x.cluster.base) + '→' + escHtml(x.pred)
        : '打平且与簇票一致';
    } else {
      state = f.margin == null ? '无簇票，未触发' : '簇票差 ' + f.margin + ' 票，未触发';
    }
    return ' · 原生单双全池 ' + (f.pick ? escHtml(f.pick) : '待发布') +
      (cntTxt ? '（' + cntTxt + '）' : '') + ' · ' + state;
  }

  function renderRhythmCards(d) {
    const oe = d.recommend && d.recommend.oe;
    const bs = d.recommend && d.recommend.bs;
    const dg = d.recommend && d.recommend.dg;
    const list = [];

    if (oe) {
      const ready = !!oe.pred;
      list.push(rhythmCardHtml({
        label: '最优单双 · ' + RHYTHM_MODE[oe.mode],
        main: ready ? escHtml(oe.pred) : '待发布',
        wait: !ready,
        sub: ready ? rhythmDirSub(oe, '全池') + rhythmFuseText(oe) : '上游尚未发布下期预测',
        bt: rhythmBtText(oe.backtest, '全池'),
      }));
    }
    if (bs) {
      const ready = !!bs.pred;
      const watch = !!bs.watch;
      const wbt = bs.backtest;
      list.push(rhythmCardHtml({
        label: '最优大小 · ' + RHYTHM_MODE[bs.mode],
        main: ready ? (watch ? '观望' : escHtml(bs.pred)) : '待发布',
        wait: !ready,
        watch,
        sub: ready
          ? (watch
              ? '簇票差 ' + (bs.watch.margin == null ? '—' : bs.watch.margin) + ' 接近打平 · 参考方向「' + escHtml(bs.pred) + '」· 本期不入账、不落模拟注' +
                (wbt && wbt.watch ? ' · 历史同类 ' + wbt.watch + ' 帧 ' + (wbt.watchRate == null ? '—' : wbt.watchRate + '%') : '') +
                rhythmDirSub(bs, '全池')
              : rhythmDirSub(bs, '全池'))
          : '上游尚未发布下期预测',
        bt: rhythmBtText(bs.backtest, '单算法最佳'),
      }));
    }
    if (dg) {
      const votes = dg.votes || {};
      const voteTxt = Object.keys(votes).filter((k) => votes[k]).map((k) => k + ' ' + votes[k]).join(' · ');
      const f = dg.fuse || {};
      const dyn = dg.dyn;
      let sub;
      if (dyn && dyn.side) {
        const sideName = dyn.side === 'oe' ? '单双' : '大小';
        const other = dyn.side === 'oe'
          ? (dyn.sBs != null ? '（大小 ' + dyn.sBs + '%）' : '')
          : (dyn.sOe != null ? '（单双 ' + dyn.sOe + '%）' : '');
        sub = '跟随更强方向：' + sideName + '簇票集中 ' + dyn.share + '%' + other +
          ' → 覆盖「' + escHtml(dyn.pick) + '」边 · 两组基准 ' + dg.base + '%';
      } else {
        sub = '两侧方向幅度接近 → 保持结构底 · 两组基准 ' + dg.base + '%';
      }
      if (f.reason === 'dir') {
        sub += ' · 方向格 ' + escHtml(f.dirCell) + ' 覆盖（' +
          (f.baseCells || []).map(escHtml).join('+') + '→' + (f.cells || []).map(escHtml).join('+') + '）';
      } else if (f.reason === 'kill' && f.killPartner) {
        sub += ' · 杀组换搭档 ' + escHtml(f.killPartner.from) + '→' + escHtml(f.killPartner.to);
      } else if (dg.dirCell && !(dyn && dyn.side)) {
        sub += ' · 方向组 ' + escHtml(dg.dirCell) + (dg.aligned ? ' 已在推荐内' : ' 不在推荐内');
      }
      if (f.kill && f.kill.cell) {
        sub += ' · 杀组共识 杀 ' + escHtml(f.kill.cell) + ' ' + f.kill.share + '%（' +
          f.kill.pool + ' 个 · 近40期杀中 ' + f.kill.acc + '%，仅挑搭档不否决方向）';
      }
      list.push(rhythmCardHtml({
        label: '推荐双组',
        main: (dg.cells || []).map(escHtml).join('<span class="rc-plus">+</span>'),
        pair: true,
        badge: RHYTHM_MODE[dg.mode] || '',
        sub: sub + (voteTxt ? ' · 组合票型参考 ' + voteTxt : ''),
        bt: rhythmBtText(dg.backtest, '恒对角', true),
      }));
    }
    $('#rhythmCards').innerHTML = list.join('');
  }

  function rhythmIssueShort(issue) {
    const s = String(issue || '');
    return s.length > 4 ? s.slice(-4) : s;
  }

  /** 连长分布行：2 连起，逐档显示出现次数（空档也保留，便于看尾部） */
  function rhythmRunRow(label, cls, list) {
    if (!list || !list.length) {
      return '<div class="rl-run-row"><span class="rl-run-tag ' + cls + '">' + label + '</span>' +
        '<span class="rl-run-empty">暂无 2 连及以上</span></div>';
    }
    const chips = list.map((r) =>
      '<span class="rl-run-chip ' + cls + (r.n ? '' : ' is-zero') + '" title="恰好' + label +
      r.len + '期：' + r.n + ' 次">' + r.len + '连<b>' + r.n + '次</b></span>'
    ).join('');
    return '<div class="rl-run-row"><span class="rl-run-tag ' + cls + '">' + label + '</span>' +
      '<div class="rl-run-chips">' + chips + '</div></div>';
  }

  function renderRhythmRuns(s) {
    const box = $('#rlRuns');
    if (!box) return;
    const runs = s && s.runs;
    if (!runs || (!runs.hit.length && !runs.miss.length)) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML =
      '<div class="rl-runs-head"><span>连长分布</span><i>自入账以来 · 只计 2 连及以上</i></div>' +
      rhythmRunRow('连中', 'is-hit', runs.hit) +
      rhythmRunRow('连错', 'is-miss', runs.miss);
  }

  function renderRhythmLedger(d) {
    const box = $('#rhythmLedger');
    if (!box) return;
    const key = state.rhythm.market === 'combo' ? 'dg' : state.rhythm.market;
    const led = d.ledger && d.ledger.markets && d.ledger.markets[key];
    if (!led || !led.summary) {
      box.hidden = true;
      return;
    }
    const s = led.summary;
    box.hidden = false;
    const cardsBtn = $('#rlCardsBtn');
    if (cardsBtn) cardsBtn.hidden = key === 'dg';
    $('#rlDim').textContent = s.name || '';
    $('#rlRate').textContent = s.hitRate == null ? '—' : s.hitRate + '%';
    $('#rlSub').textContent = s.settled
      ? '已复核 ' + s.settled + ' 期 · 命中 ' + s.hits + ' 期 · 待开奖 ' + s.pending + ' 期'
      : '推荐已入账，等待开奖复核';
    $('#rlRecent').textContent = s.recentHitRate == null ? '—' : s.recentHitRate + '%';
    $('#rlRecentSub').textContent = s.recent ? s.recentHits + ' / ' + s.recent + ' 期' : '暂无复核';
    const streak = s.streak || {};
    $('#rlStreak').textContent = streak.dir && streak.len
      ? (streak.dir === 'hit' ? '连中 ' : '连错 ') + streak.len
      : '—';
    $('#rlBestHit').textContent = String(s.bestHit || 0);
    $('#rlBestHitSub').textContent = s.bestHitIssue ? '期号 ' + rhythmIssueShort(s.bestHitIssue) : '暂无';
    $('#rlBestMiss').textContent = String(s.bestMiss || 0);
    $('#rlBestMissSub').textContent = s.bestMissIssue ? '期号 ' + rhythmIssueShort(s.bestMissIssue) : '暂无';
    renderRhythmRuns(s);
    const chips = (led.recent || []).map((rec) => {
      const cls = rec.settled ? (rec.hit ? 'is-hit' : 'is-miss') : 'is-pend';
      const mark = rec.settled ? (rec.hit ? '中' : '错') : '待';
      const title = rec.issue + ' · ' + rec.pick + (rec.settled && rec.actual ? ' → ' + rec.actual : '');
      return '<span class="rl-chip ' + cls + '" title="' + escHtml(title) + '">' +
        '<i>' + rhythmIssueShort(rec.issue) + '</i><b>' + escHtml(rec.pick) + '</b>' + mark + '</span>';
    }).join('');
    $('#rlChips').innerHTML = chips || '<span class="rt-wait">本期推荐入账后显示</span>';
  }

  /** 影子赛道命中率相对基线的着色：>= +3pp 高亮，<= -3pp 压低 */
  function shadowRateCls(rate, baseline) {
    const b = parseFloat(String(baseline || '').replace('%', ''));
    if (rate == null || !isFinite(b)) return '';
    if (rate >= b + 3) return ' is-up';
    if (rate <= b - 3) return ' is-down';
    return '';
  }

  function shadowCardHtml(t) {
    const rate = t.hitRate == null ? '—' : t.hitRate + '%';
    const streak = t.streak || {};
    const streakTxt = streak.dir && streak.len ? (streak.dir === 'hit' ? '连中 ' : '连错 ') + streak.len : '—';
    const recentTxt = t.recentHitRate == null ? '近 30 期 —' : '近 30 期 ' + t.recentHitRate + '%（' + t.recentHits + '/' + t.recent + '）';
    const chips = (t.chips || []).map((rec) => {
      const cls = rec.settled ? (rec.hit ? 'is-hit' : 'is-miss') : 'is-pend';
      const mark = rec.settled ? (rec.hit ? '中' : '错') : '待';
      const title = rec.issue + ' · ' + rec.pick + (rec.settled && rec.actual ? ' → ' + rec.actual : '');
      return '<span class="sh-chip ' + cls + '" title="' + escHtml(title) + '">' +
        '<i>' + rhythmIssueShort(rec.issue) + '</i><b>' + escHtml(rec.pick) + '</b>' + mark + '</span>';
    }).join('');
    return '<article class="sh-card" data-track="' + t.key + '">' +
      '<div class="sh-card-head">' +
        '<div class="sh-name"><b>' + escHtml(t.name) + '</b><span>' + escHtml(t.sub || '') + '</span></div>' +
        '<div class="sh-rate' + shadowRateCls(t.hitRate, t.baseline) + '"><b>' + rate + '</b><i>命中率</i></div>' +
      '</div>' +
      '<div class="sh-meta">' +
        '<span>已复核 <b>' + (t.settled || 0) + '</b> 期</span>' +
        '<span>命中 <b>' + (t.hits || 0) + '</b> 期</span>' +
        '<span>待开奖 <b>' + (t.pending || 0) + '</b></span>' +
        '<span>基线 ' + escHtml(t.baseline || '—') + '</span>' +
      '</div>' +
      '<div class="sh-trend"><span>' + recentTxt + '</span><span>当前 ' + streakTxt + '</span></div>' +
      '<div class="sh-chips">' + (chips || '<span class="rt-wait">本期候选入账后显示</span>') + '</div>' +
      '<div class="sh-foot"><span class="sh-flag">0 权重</span>' +
        '<button type="button" class="sh-more" data-track="' + t.key + '">明细 ›</button></div>' +
      '</article>';
  }

  function renderShadowLab(d) {
    const box = $('#shadowLab');
    if (!box) return;
    const sh = d && d.shadow;
    if (!sh || !sh.groups || !sh.groups.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    $('#shUpdated').textContent = sh.updated ? '更新 ' + sh.updated : '—';
    $('#shGroups').innerHTML = sh.groups.map((g) =>
      '<section class="sh-group">' +
        '<div class="sh-group-head"><span>' + escHtml(g.name) + '</span><i>' + g.tracks.length + ' 条候选口径</i></div>' +
        '<div class="sh-cards">' + g.tracks.map(shadowCardHtml).join('') + '</div>' +
      '</section>'
    ).join('');
    renderAlgoLab(d);
  }

  /* ---------------- 内置算法库 100 路榜单 ---------------- */
  const ALGO_MKT = { oe: '单双', bs: '大小', dg: '双组' };
  const ALGO_BASE = { oe: 50, bs: 50, dg: 53.3 };

  function algoRateCls(rate, mkt) {
    if (rate == null) return '';
    const b = ALGO_BASE[mkt] || 50;
    if (rate >= b + 3) return 'is-up';
    if (rate <= b - 3) return 'is-down';
    return '';
  }

  function algoTrailHtml(trail) {
    if (!Array.isArray(trail) || !trail.length) return '<span class="algo-sub">—</span>';
    return '<span class="algo-trail" title="最近 ' + trail.length + ' 期（左旧右新）">' +
      trail.map((h) => '<i class="' + (h ? 'is-hit' : 'is-miss') + '"></i>').join('') + '</span>';
  }

  function algoStreakVal(r) {
    const s = r.streak || {};
    if (!s.dir || !s.len) return 0;
    return s.dir === 'hit' ? s.len : -s.len;
  }

  function algoRowHtml(r, rank) {
    const rate = r.recentRate == null ? '—' : r.recentRate + '%';
    const total = r.hitRate == null ? '—' : r.hitRate + '%';
    const st = r.streak || {};
    const stTxt = st.dir && st.len ? (st.dir === 'hit' ? '连中 ' + st.len : '连错 ' + st.len) : '—';
    const stCls = st.dir === 'hit' ? 'sh-stk is-hit' : st.dir === 'miss' ? 'sh-stk is-miss' : 'sh-stk is-none';
    return '<tr' + (rank <= 3 ? ' class="is-top"' : '') + '>' +
      '<td class="algo-rank">' + rank + '</td>' +
      '<td class="algo-name" title="' + escHtml(r.name + ' · ' + r.mech) + '"><b>' + escHtml(r.name) + '</b><i>' + escHtml(r.mech) + '</i></td>' +
      '<td><span class="algo-mkt is-' + r.market + '">' + ALGO_MKT[r.market] + '</span></td>' +
      '<td><span class="algo-pick' + (r.market === 'dg' ? ' is-pair' : '') + '">' + escHtml(r.pick || '—') + '</span></td>' +
      '<td><span class="' + stCls + '">' + stTxt + '</span></td>' +
      '<td class="algo-rate ' + algoRateCls(r.recentRate, r.market) + '" title="近 ' + RECENT_HINT + ' 期命中 ' + (r.recentHits || 0) + '/' + (r.recent || 0) + '">' + rate + '</td>' +
      '<td class="algo-rate ' + algoRateCls(r.hitRate, r.market) + '" title="回测命中 ' + (r.hits || 0) + '/' + (r.settled || 0) + '">' + total + '</td>' +
      '<td class="algo-sub">' + (r.bestHit || 0) + ' / ' + (r.bestMiss || 0) + '</td>' +
      '<td>' + algoTrailHtml(r.trail) + '</td>' +
      '<td class="algo-sub">' + (r.settled || 0) + '</td>' +
      '</tr>';
  }

  const RECENT_HINT = 30;

  function renderAlgoLab(d) {
    const box = $('#algoLab');
    if (!box) return;
    const a = d && d.algo;
    if (!a || !Array.isArray(a.algorithms) || !a.algorithms.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const mkt = state.rhythm.algoMkt || 'all';
    const sort = state.rhythm.algoSort || 'rate';
    $$('.algo-tab').forEach((b) => b.classList.toggle('is-on', b.dataset.mkt === mkt));
    $$('.algo-sort-btn').forEach((b) => b.classList.toggle('is-on', b.dataset.sort === sort));

    $('#algoMeta').textContent = a.count + ' 路 · 近 ' + a.frames + ' 帧 walk-forward · 下期 ' +
      (a.targetIssue || '—') + ' · 0 权重 · 每次开奖后重算';

    const ms = a.markets || {};
    const stat = [];
    stat.push('<span class="algo-stat">共 <b>' + a.count + '</b> 路 · 回测 <b>' + a.frames + '</b> 帧 · <b>' + a.elapsed + 'ms</b></span>');
    for (const k of ['oe', 'bs', 'dg']) {
      if (!ms[k]) continue;
      stat.push('<span class="algo-stat">' + ALGO_MKT[k] + ' <b>' + ms[k].count + '</b> 路 · 近30均 <b>' +
        (ms[k].avgRecent == null ? '—' : ms[k].avgRecent + '%') + '</b>' +
        (ms[k].best ? ' · 榜首 <b>' + escHtml(ms[k].best.name) + '</b> ' + (ms[k].best.rate == null ? '—' : ms[k].best.rate + '%') : '') +
        '</span>');
    }
    const dist = (a.dgDist || []).slice(0, 5);
    if (dist.length) {
      stat.push('<span class="algo-stat">双组候选 <b>' + (a.dgDist || []).length + '</b> 种 <em>' +
        dist.map((x) => escHtml(x.pick) + ' ' + x.n).join(' · ') + ((a.dgDist || []).length > dist.length ? ' 等' : '') +
        '</em></span>');
    }
    $('#algoStats').innerHTML = stat.join('');

    let rows = a.algorithms.slice();
    if (mkt !== 'all') rows = rows.filter((r) => r.market === mkt);
    rows.sort((x, y) => {
      if (sort === 'streak') {
        const sx = algoStreakVal(x);
        const sy = algoStreakVal(y);
        if (sy !== sx) return sy - sx;
      }
      return (y.recentRate || 0) - (x.recentRate || 0) ||
        (y.hitRate || 0) - (x.hitRate || 0) ||
        algoStreakVal(y) - algoStreakVal(x) ||
        (x.id < y.id ? -1 : 1);
    });

    const head = '<thead><tr>' +
      '<th>#</th><th class="algo-name">算法 / 机制</th><th>玩法</th><th>下期</th>' +
      '<th>当前连势</th><th>近30期</th><th>近240期</th><th>峰连/错</th><th>近12期</th><th>样本</th>' +
      '</tr></thead>';
    const body = rows.length
      ? rows.map((r, i) => algoRowHtml(r, i + 1)).join('')
      : '<tr><td colspan="10" class="t-empty">该玩法暂无算法</td></tr>';
    $('#algoTable').innerHTML = head + '<tbody>' + body + '</tbody>';
  }


  function renderRhythmVotes(d, mk) {
    const box = $('#rhythmVotes');
    if (state.rhythm.market !== 'combo' || !d.recommend || !d.recommend.dg) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const p = d.recommend.dg;
    const votes = p.votes || {};
    const pool = p.pool || 0;
    const cells = ['大单', '大双', '小单', '小双'];
    const fuse = p.fuse || {};
    const kill = fuse.kill || null;
    const killCell = kill && kill.cell ? kill.cell : null;
    const dyn = p.dyn;
    const dynTxt = dyn && dyn.side
      ? '方向动态：' + (dyn.side === 'oe' ? '单双' : '大小') + ' ' + dyn.share + '% → 覆盖「' + dyn.pick + '」'
      : '两侧方向幅度接近 → 保持结构底';
    box.hidden = false;
    box.innerHTML = '<div class="rv-head"><span>组合算法下期票型（参考）</span>' +
      '<b>' + dynTxt + '</b></div>' +
      (kill ? '<div class="rv-kill">杀组共识：杀 <b>' + escHtml(killCell) + '</b> ' + kill.share +
        '% · 池 ' + kill.pool + ' · 近 40 期杀中 ' + kill.acc + '% · 仅用于搭档选择' +
        (fuse.reason === 'kill' && fuse.killPartner
          ? ' · 搭档 ' + escHtml(fuse.killPartner.from) + '→' + escHtml(fuse.killPartner.to)
          : '') + '</div>' : '') +
      '<div class="rv-grid">' + cells.map((c) => {
        const v = votes[c] || 0;
        const w = pool ? Math.round((v / pool) * 100) : 0;
        const pick = (p.cells || []).includes(c) ? ' is-pick' : '';
        const killed = c === killCell ? ' is-kill' : '';
        return '<div class="rv-cell' + pick + killed + '">' +
          '<div class="rv-top"><span>' + c + '</span><b>' + v + '</b></div>' +
          '<div class="rv-bar"><span style="width:' + w + '%"></span></div></div>';
      }).join('') + '</div>';
  }

  // 状态语义权重：越热越靠前（降序 = 升温 → 样本少）
  const RHYTHM_STATE_RANK = { '升温': 5, '偏热': 4, '稳定': 3, '偏冷': 2, '降温': 1, '样本少': 0 };
  const RHYTHM_STATE_ORDER = ['升温', '偏热', '稳定', '偏冷', '降温', '样本少'];
  const RHYTHM_VOTE_KEYS = { oe: ['单', '双'], bs: ['大', '小'], combo: ['大单', '大双', '小单', '小双'] };

  function rhythmStateCls(state) {
    if (state === '升温' || state === '偏热') return 'is-hot';
    if (state === '降温' || state === '偏冷') return 'is-cold';
    return state === '稳定' ? 'is-steady' : 'is-low';
  }

  /** 统计条：状态分布（升温/偏热…）+ 下期票型（全体 / 升温偏热子集） */
  function renderRhythmSummary(d, mk) {
    const box = $('#rhythmSummary');
    if (!box) return;
    const rows = (mk && mk.rows) || [];
    if (!rows.length) { box.hidden = true; return; }
    box.hidden = false;

    const counts = {};
    const fpCounts = {};
    rows.forEach((x) => {
      counts[x.state] = (counts[x.state] || 0) + 1;
      if (x.errType) fpCounts[x.errType] = (fpCounts[x.errType] || 0) + 1;
    });
    const stateChips = RHYTHM_STATE_ORDER.map((s) => {
      const n = counts[s] || 0;
      return '<span class="rs-chip' + (n ? '' : ' is-zero') + '">' +
        '<span class="rt-state ' + rhythmStateCls(s) + '">' + s + '</span><b>' + n + '</b></span>';
    }).join('');
    const fpChips = ['零星', '交替', '成串'].map((t) => {
      const n = fpCounts[t] || 0;
      const cls = t === '成串' ? 'is-streak' : t === '零星' ? 'is-even' : 'is-mixed';
      return '<span class="rs-chip' + (n ? '' : ' is-zero') + '">' +
        '<span class="fp-type ' + cls + '">' + t + '</span><b>' + n + '</b></span>';
    }).join('');
    $('#rsStates').innerHTML = stateChips +
      '<span class="rs-sep" title="近 120 期 10 期块错数的离散度：成串=错期扎堆，零星=差错均匀">指纹</span>' + fpChips;

    const keys = RHYTHM_VOTE_KEYS[mk.key] || [];
    const tally = (filter) => {
      const t = {};
      keys.forEach((k) => { t[k] = 0; });
      let n = 0;
      rows.forEach((x) => {
        if (!x.ready || !filter(x) || t[x.pred] == null) return;
        t[x.pred]++;
        n++;
      });
      return { t, n };
    };
    const all = tally(() => true);
    const hot = tally((x) => x.state === '升温' || x.state === '偏热');
    const cells = (t) => keys.map((k) => k + ' <b>' + t[k] + '</b>').join(' · ');
    const votes = $('#rsVotes');
    if (!keys.length) { votes.hidden = true; return; }
    votes.hidden = false;
    votes.innerHTML =
      (all.n
        ? '<span class="rsv">全体已发布 <b>' + all.n + '</b> 个：' + cells(all.t) + '</span>'
        : '<span class="rsv">全体：待上游发布下期</span>') +
      (hot.n
        ? '<span class="rsv is-hot">升温 / 偏热 <b>' + hot.n + '</b> 个：' + cells(hot.t) + '</span>'
        : '<span class="rsv is-hot">升温 / 偏热：暂无已发布样本</span>');
  }

  // 各可排序列的取值；null 恒排末尾，不随升降序翻转
  const RHYTHM_SORT_VAL = {
    score: (x) => (x.score == null ? null : x.score),
    recover: (x) => (x.recover == null ? null : x.recover),
    // 指纹按离散度排：成串（>1.35）→ 交替 → 零星（<0.65），与徽标顺序一致
    finger: (x) => (x.disp == null ? null : x.disp),
    // 连势带符号：连中为正、连错为负
    streak: (x) => (x.streak && x.streak.len
      ? (x.streak.dir === 'hit' ? x.streak.len : -x.streak.len)
      : null),
  };

  function rhythmSortRows(rows) {
    const sort = state.rhythm.sort || { key: '', dir: 'desc' };
    const key = sort.key;
    if (key !== 'state' && !RHYTHM_SORT_VAL[key]) return rows;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return rows.slice().sort((a, b) => {
      if (key === 'state') {
        const ar = RHYTHM_STATE_RANK[a.state] == null ? -1 : RHYTHM_STATE_RANK[a.state];
        const br = RHYTHM_STATE_RANK[b.state] == null ? -1 : RHYTHM_STATE_RANK[b.state];
        if (ar !== br) return (ar - br) * dir;
      } else {
        const av = RHYTHM_SORT_VAL[key](a);
        const bv = RHYTHM_SORT_VAL[key](b);
        if (av == null || bv == null) {
          if (av == null && bv == null) return (b.n || 0) - (a.n || 0);
          return av == null ? 1 : -1;
        }
        if (av !== bv) return (av - bv) * dir;
      }
      return (b.n || 0) - (a.n || 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
  }

  function rhythmSortHead(key, label, title) {
    const sort = state.rhythm.sort || {};
    const on = sort.key === key;
    const aria = on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
    const arrow = on ? (sort.dir === 'asc' ? '↑' : '↓') : '↕';
    return '<th aria-sort="' + aria + '"' + (title ? ' title="' + title + '"' : '') +
      '><button type="button" class="rt-sort' + (on ? ' is-on' : '') +
      '" data-sort="' + key + '" title="点击切换升/降序' + (title ? ' · ' + title : '') + '">' + label +
      '<span class="rt-arrow' + (on ? ' is-on' : '') + '">' + arrow + '</span></button></th>';
  }

  function renderRhythmTable(d, mk) {
    const rows = (mk && mk.rows) || [];
    if (!rows.length) {
      $('#rhythmTable').innerHTML = '<tbody><tr><td class="t-empty">暂无足够的已复核节点（等待算法刷新）</td></tr></tbody>';
      return;
    }
    // 有下期预测的排在前面；掉出上游榜单的（active=false）沉底并标「已掉榜」
    const sorted = rhythmSortRows(rows);
    const list = sorted.filter((x) => x.ready).concat(sorted.filter((x) => !x.ready));
    const head = '<thead><tr>' +
      '<th class="rt-name">算法 / 样本</th>' + rhythmSortHead('state', '状态') + rhythmSortHead('score', '评分') +
      '<th>近10 <span class="rt-th-sub">中/错</span></th>' +
      '<th>近20 <span class="rt-th-sub">中/错</span></th>' +
      '<th>近30 <span class="rt-th-sub">中/错</span></th>' +
      '<th title="最近 50 个 10 期窗口的平均中/错数">常态/10期</th>' +
      rhythmSortHead('recover', '错后回补', '按错后回补率排序；副值为平均连错长度') +
      rhythmSortHead('finger', '节奏指纹', '按错律离散度排序：成串 → 交替 → 零星') +
      rhythmSortHead('streak', '当前连势', '按连势排序：连中为正、连错为负') +
      '<th>峰值中/错</th><th>下期</th></tr></thead>';
    const body = list.map((x, i) => {
      const stateCls = rhythmStateCls(x.state);
      const scoreCls = x.score == null ? '' : x.score >= 55 ? 'is-good' : x.score < 48 ? 'is-bad' : '';
      const winCell = (hits, rate, win) => x.n < win
        ? '<td class="rt-num is-empty">—</td>'
        : '<td class="rt-num" title="中 ' + hits + ' / 错 ' + (win - hits) + '"><b>' + hits + '/' + (win - hits) +
          '</b><i>' + (rate == null ? '—' : rate + '%') + '</i></td>';
      const avgMiss = x.avg10 == null ? null : Math.round((10 - x.avg10) * 10) / 10;
      const avgCell = '<td class="rt-avg" title="每 10 期平均中 ' +
        (x.avg10 == null ? '—' : x.avg10) + ' / 错 ' + (avgMiss == null ? '—' : avgMiss) + '">' +
        (x.avg10 == null ? '—' : x.avg10 + '<i> / 错' + avgMiss + '</i>') + '</td>';
      const recCell = x.recover == null
        ? '<td class="rt-rec"><span class="rt-wait">—</span></td>'
        : '<td class="rt-rec" title="错后回补 ' + x.recover + '%（' + x.recoverN + ' 次）· 平均连错 ' +
            (x.avgRun && x.avgRun.miss != null ? x.avgRun.miss : '—') + '"><b>' + x.recover +
            '%</b><i>均连错' + (x.avgRun && x.avgRun.miss != null ? x.avgRun.miss : '—') + '</i></td>';
      const fpCls = x.errType === '成串' ? 'is-streak' : x.errType === '零星' ? 'is-even' : 'is-mixed';
      const fpTip = x.errType == null
        ? '样本不足 30 期，暂无法判断错律指纹'
        : '近120期（不足按现有样本）10期块错数：' + (x.blocks || []).join(' · ') +
          ' · 离散度 ' + x.disp + '（≈1 随机，>1.35 成串，<0.65 零星）' +
          ' · 当前' + (x.curMiss ? '连错 ' + x.curMiss + '，超过自身 ' + x.missPct + '% 的连错' : '连中 ' + (x.curHit || 0)) +
          (x.recRel == null ? '' : ' · 回补差 ' + (x.recRel > 0 ? '+' : '') + x.recRel + 'pp');
      const fpCell = x.errType == null
        ? '<td class="rt-fp"><span class="rt-wait">—</span></td>'
        : '<td class="rt-fp" title="' + escHtml(fpTip) + '">' +
            '<span class="fp-type ' + fpCls + '">' + x.errType + '</span>' +
            '<i>' + (x.curMiss ? '分位 ' + x.missPct + '%' : '离散 ' + x.disp) + '</i></td>';
      const streak = x.streak && x.streak.len
        ? '<span class="rs-streak ' + (x.streak.dir === 'hit' ? 'hit' : 'miss') + '">连' +
          (x.streak.dir === 'hit' ? '中' : '错') + ' ' + x.streak.len + '</span>'
        : '<span class="rt-wait">—</span>';
      const pred = x.ready
        ? '<span class="rt-pred">' + escHtml(x.pred) + '</span>'
        : x.active === false
          ? '<span class="rt-dropped" title="已掉出上游免费榜前 50，详情页停更，历史样本保留">已掉榜</span>'
          : '<span class="rt-wait">待发布</span>';
      return '<tr class="rhythm-row' + (x.low ? ' is-low' : '') +
        (x.ready || x.active !== false ? '' : ' is-dropped') + '" title="' + escHtml(x.rhythm) + '">' +
        '<td class="rt-name"><span class="rt-rank">' + pad2(i + 1) + '</span>' +
          '<span class="rt-algo">' + escHtml(x.name) + '</span>' +
          '<span class="rt-n">' + x.n + ' 期</span></td>' +
        '<td><span class="rt-state ' + stateCls + '">' + x.state + '</span></td>' +
        '<td class="rt-score ' + scoreCls + '">' + (x.score == null ? '—' : x.score) + '</td>' +
        winCell(x.hit10, x.rate10, 10) +
        winCell(x.hit20, x.rate20, 20) +
        winCell(x.hit30, x.rate30, 30) +
        avgCell +
        recCell +
        fpCell +
        '<td>' + streak + '</td>' +
        '<td class="rt-peak"><b>' + x.peak.hit + '</b><i>/</i><b class="is-miss">' + x.peak.miss + '</b></td>' +
        '<td>' + pred + '</td>' +
        '</tr>';
    }).join('');
    $('#rhythmTable').innerHTML = head + '<tbody>' + body + '</tbody>';
  }

  function renderRhythmFoot(d, mk) {
    const r = state.rhythm;
    const bt = d.backtest || {};
    const parts = [];
    const split = r.market === 'oe' ? '单双' : r.market === 'bs' ? '大小' : '';
    parts.push('上游组合算法 ' + mk.counts.total + ' 个' + (split ? '（拆分' + split + '）' : '') +
      (mk.counts.active != null ? ' · 在榜 ' + mk.counts.active + ' 个' : '') +
      ' · 已发布下期 ' + mk.counts.ready + ' 个' +
      (mk.counts.dropped ? ' · 历史掉榜 ' + mk.counts.dropped + ' 个' : '') +
      ' · 可复核 ' + mk.counts.verified + ' 个' +
      (mk.siteNextIssue ? ' · 上游已到 ' + mk.siteNextIssue + ' 期' : ''));
    const tr = d.tracks || {};
    if (r.market === 'oe' && tr.nativeOe) {
      parts.push('融合赛道：上游原生单双 ' + tr.nativeOe.ready + ' / ' + tr.nativeOe.total + ' 个已发布' +
        (tr.nativeOe.rate != null ? ' · 平均近 60 期命中 ' + tr.nativeOe.rate + '%' : '') +
        ' · 仅在三票打平时参与改判');
    }
    if (r.market === 'combo' && tr.kill) {
      parts.push('融合赛道：杀组 ' + tr.kill.ready + ' 个已发布 · 取 ' + tr.kill.pool +
        ' 个等权共识 · 近 40 期杀中 ' + tr.kill.acc + '% · 最高票 杀 ' +
        escHtml(tr.kill.top.cell) + ' ' + tr.kill.top.share + '%');
    }
    if (r.market === 'oe' && bt.oe) {
      parts.push('本地 walk-forward ' + bt.oe.frames + ' 帧：融合（原生单双前三改判）' + bt.oe.fuse +
        '% · 形态簇 ' + bt.oe.cluster + '% · 节奏前三 ' + bt.oe.top3 + '% · 全池多数 ' + bt.oe.wide +
        '% · 单算法最佳 ' + bt.oe.best + '%');
    } else if (r.market === 'bs' && bt.bs) {
      parts.push('本地 walk-forward 有效下注 ' + bt.bs.frames + ' 帧：形态簇 ' + bt.bs.cluster +
        '% · 全池多数票 ' + bt.bs.wide + '% · 单算法最佳 ' + bt.bs.best + '% · 前三多数 ' + bt.bs.top3 + '%' +
        (bt.bs.watch ? '；另有 ' + bt.bs.watch + ' 帧簇票打平观望（' + (bt.bs.watchRate == null ? '—' : bt.bs.watchRate + '%') + '）' : ''));
    } else if (r.market === 'combo' && bt.combo) {
      parts.push('本地 walk-forward ' + bt.combo.frames + ' 帧：融合（方向格 + 杀组挑搭档）' + bt.combo.fuse +
        '% · 动态双组 ' + bt.combo.pair + '% · 恒对角 ' + bt.combo.diag + '% · 最高票单格 ' + bt.combo.cell + '%');
      const dg = d.recommend && d.recommend.dg;
      if (dg) {
        const dyn = dg.dyn;
        let struct;
        if (dyn && dyn.side) {
          const pairTxt = dyn.side === 'oe'
            ? '单双 ' + dyn.share + '% / 大小 ' + (dyn.sBs == null ? '—' : dyn.sBs + '%')
            : '大小 ' + dyn.share + '% / 单双 ' + (dyn.sOe == null ? '—' : dyn.sOe + '%');
          struct = '动态双组跟随' + (dyn.side === 'oe' ? '单双' : '大小') + '方向「' + dyn.pick + '」（' +
            pairTxt + '），覆盖 ' + (dg.cells || []).join(' + ');
        } else {
          struct = '两侧方向幅度接近，保持结构底「大双 + 小单」';
        }
        const f = dg.fuse || {};
        const fm = f.reason === 'dir'
          ? '；融合方向格 ' + escHtml(f.dirCell) + '，改为 ' + (dg.cells || []).join(' + ')
          : f.reason === 'kill' && f.killPartner
            ? '；杀组换搭档 ' + escHtml(f.killPartner.from) + '→' + escHtml(f.killPartner.to)
            : '';
        parts.push('当前 ' + struct + fm);
      }
    }
    $('#rhythmFoot').innerHTML = parts.map((p) => '<p>' + p + '</p>').join('');
    const noteEl = $('#rhythmNote');
    if (noteEl) noteEl.textContent = (d.notes || []).join(' ');
  }

  function rhythmHistKey() {
    return state.rhythm.market === 'combo' ? 'dg' : state.rhythm.market;
  }

  function rhythmHistRow(rec) {
    const pair = rhythmHistKey() === 'dg';
    const nums = Array.isArray(rec.nums) && rec.nums.length
      ? '<i>(' + rec.nums.join(' ') + ')</i>'
      : '';
    const actual = rec.settled
      ? escHtml(rec.actual || '—') + nums
      : '<span class="rt-wait">待开奖</span>';
    const res = rec.settled
      ? (rec.hit ? '<span class="rh-res is-hit">命中</span>' : '<span class="rh-res is-miss">未中</span>')
      : '<span class="rh-res is-pend">待复核</span>';
    return '<tr>' +
      '<td class="rh-c-issue"><span class="rh-issue">' + escHtml(rec.issue) + '</span></td>' +
      '<td class="rh-c-time"><span class="rh-time">' + escHtml(rec.at || '—') + '</span></td>' +
      '<td><span class="rh-pick' + (pair ? ' is-pair' : '') + '">' + escHtml(rec.pick) + '</span></td>' +
      '<td class="rh-sum">' + (rec.sum == null ? '—' : rec.sum) + '</td>' +
      '<td class="rh-c-act"><span class="rh-act">' + actual + '</span></td>' +
      '<td>' + res + '</td>' +
      '</tr>';
  }

  function renderRhythmHistory() {
    const h = state.rhythm.history;
    const table = $('#rhHistoryTable');
    if (!table) return;
    const name = RHYTHM_NAME[state.rhythm.market] || '';
    $('#rhHistoryTitle').textContent = '历史记录 · ' + name;
    $('#rhHistoryCount').textContent = h.error
      ? '加载失败'
      : (h.total ? '已加载 ' + h.rows.length + ' / ' + h.total + ' 期' : '暂无记录');
    const head = '<thead><tr>' +
      '<th class="rh-c-issue">期号</th><th class="rh-c-time">记录时间</th>' +
      '<th>推荐</th><th>和值</th><th class="rh-c-act">实际</th><th>结果</th></tr></thead>';
    let body;
    if (h.loading && !h.rows.length) {
      body = '<tbody><tr><td colspan="6" class="t-empty">正在读取历史记录…</td></tr></tbody>';
    } else if (h.error) {
      body = '<tbody><tr><td colspan="6" class="t-empty">加载失败：' + escHtml(h.error) + '</td></tr></tbody>';
    } else if (!h.rows.length) {
      body = '<tbody><tr><td colspan="6" class="t-empty">暂无历史记录，本期推荐入账后自动累积</td></tr></tbody>';
    } else {
      body = '<tbody>' + h.rows.map(rhythmHistRow).join('') + '</tbody>';
    }
    table.innerHTML = head + body;
    const more = $('#rhHistoryMore');
    const done = h.rows.length >= h.total;
    more.disabled = h.loading || done;
    more.textContent = done ? '已全部加载' : (h.loading ? '加载中…' : '加载更多');
    const clearBtn = $('#rhHistoryClear');
    if (clearBtn) {
      clearBtn.hidden = !(state.user && state.user.role === 'admin');
      clearBtn.disabled = h.loading || h.clearing || !h.total;
      clearBtn.classList.toggle('is-armed', !!h.armed);
      clearBtn.textContent = h.clearing ? '清空中…' : (h.armed ? '再点确认' : '清空历史');
    }
  }

  async function loadRhythmHistory(reset) {
    const h = state.rhythm.history;
    if (h.loading) return;
    if (reset) {
      h.page = 0;
      h.total = 0;
      h.rows = [];
    }
    h.error = '';
    h.loading = true;
    renderRhythmHistory();
    try {
      const d = await api({ action: 'rhythm/history', market: rhythmHistKey(), page: h.page + 1, limit: 20 });
      h.page = d.page || (h.page + 1);
      h.total = d.total || 0;
      h.rows = reset ? (d.rows || []) : h.rows.concat(d.rows || []);
    } catch (e) {
      h.error = e.message;
    } finally {
      h.loading = false;
      renderRhythmHistory();
    }
  }

  /** 管理员清空当前玩法的节奏历史；两次点击确认，避免误触 */
  async function clearRhythmHistory() {
    const h = state.rhythm.history;
    if (!state.user || state.user.role !== 'admin' || h.loading || h.clearing) return;
    if (!h.armed) {
      h.armed = true;
      renderRhythmHistory();
      if (h.clearTimer) clearTimeout(h.clearTimer);
      h.clearTimer = setTimeout(() => {
        h.armed = false;
        h.clearTimer = null;
        renderRhythmHistory();
      }, 4000);
      toast('再次点击「再点确认」清空当前玩法的历史记录');
      return;
    }
    if (h.clearTimer) { clearTimeout(h.clearTimer); h.clearTimer = null; }
    h.armed = false;
    h.clearing = true;
    renderRhythmHistory();
    try {
      const res = await fetch('/api/admin/rhythm/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ market: rhythmHistKey(), confirm: 'CLEAR' }),
      });
      let d = null;
      try { d = await res.json(); } catch (e) { /* ignore */ }
      if (!res.ok || !d || d.ok === false) {
        throw new Error((d && d.msg) || ('HTTP ' + res.status));
      }
      h.page = 0;
      h.total = 0;
      h.rows = [];
      toast('已清空 ' + (d.cleared || 0) + ' 条历史记录，本期推荐会继续自动入账');
      // 清掉服务端节奏缓存并重载，让账本统计同步归零
      await loadRhythm(true);
    } catch (e) {
      toast('清空失败：' + e.message, 'error');
    } finally {
      h.clearing = false;
      loadRhythmHistory(true);
    }
  }

  function setRhythmHistory(open) {
    const h = state.rhythm.history;
    if (h.open === open) return;
    h.open = open;
    if (open) {
      const sh = state.rhythm.shadowHist;
      sh.open = false;
      sh.armed = false;
      if (sh.clearTimer) { clearTimeout(sh.clearTimer); sh.clearTimer = null; }
      const sc = state.rhythm.schemeHist;
      sc.open = false;
      sc.armed = false;
      if (sc.clearTimer) { clearTimeout(sc.clearTimer); sc.clearTimer = null; }
    }
    renderRhythm();
    resetRhythmScroll();
    if (open) loadRhythmHistory(true);
  }

  /* ---------------- 方案卡记录（每期三卡的算法名 / 方向 / 复核） ---------------- */
  function schemeHistKey() {
    return state.rhythm.market === 'bs' ? 'bs' : 'oe';
  }

  function schemeCardChip(c) {
    const res = c.settled
      ? (c.hit ? '<u class="sc-hit">中</u>' : '<u class="sc-miss">错</u>')
      : '<u class="sc-pend">待</u>';
    const st = c.streak && c.streak.dir && c.streak.len > 0
      ? '<s class="sc-stk ' + (c.streak.dir === 'hit' ? 'is-hit' : 'is-miss') + '">' +
        (c.streak.dir === 'hit' ? '连中' : '连错') + c.streak.len + '</s>'
      : '';
    const act = c.activity && c.activity.of
      ? '<s class="sc-act" title="最近 ' + c.activity.of + ' 期里该算法被选进方案卡 ' +
        c.activity.n + ' 次（数据来自本账本，可逐期核对）">入卡' + c.activity.n + '/' + c.activity.of + '</s>'
      : '';
    const streakTxt = c.streak && c.streak.dir && c.streak.len
      ? ' · 预测时' + (c.streak.dir === 'hit' ? '连中 ' : '连错 ') + c.streak.len + ' 期'
      : '';
    const actTxt = c.activity && c.activity.of
      ? ' · 近 ' + c.activity.of + ' 期入卡 ' + c.activity.n + ' 次' : '';
    const title = '第 ' + c.rank + ' 张 · ' + (c.name || '—') + ' 看 ' + c.pred + streakTxt + actTxt +
      (c.support == null ? '' : ' · 池内 ' + c.support + '%') +
      (c.agree === false ? ' · 与融合方向相反' : '') +
      (c.link ? ' · 点击查看算法详情' : '');
    const inner = '<i>' + c.rank + '</i><b>' + escHtml(c.name || '—') + '</b>' +
      '<em class="' + fpPickClass(c.pred) + '">' + escHtml(c.pred) + '</em>' + st + act + res;
    const cls = 'sc-card' + (c.agree === false ? ' is-opp' : '');
    return c.link
      ? '<a class="' + cls + '" href="' + escHtml(c.link) + '" target="_blank" rel="noopener" title="' + escHtml(title) + '">' + inner + '</a>'
      : '<span class="' + cls + '" title="' + escHtml(title) + '">' + inner + '</span>';
  }

  function renderSchemeHistory() {
    const h = state.rhythm.schemeHist;
    const table = $('#scHistoryTable');
    if (!table) return;
    $('#scHistoryTitle').textContent = '卡片记录 · ' + (h.name || RHYTHM_NAME[state.rhythm.market] || '');
    const sm = h.summary;
    const stat = sm && sm.settled
      ? ' · 卡片命中 ' + (sm.hitRate == null ? '—' : sm.hitRate + '%') + '（' + sm.hits + '/' + sm.settled + '）'
      : '';
    $('#scHistoryCount').textContent = h.error
      ? '加载失败'
      : (h.total ? '已加载 ' + h.rows.length + ' / ' + h.total + ' 期' + stat : '暂无记录');
    const st = $('#scStats');
    if (st) {
      if (sm && sm.settled) {
        st.hidden = false;
        const rk = (sm.ranks || []).map((r) => '<span class="sc-stat"><i>第' + r.rank + '张</i><b>' +
          (r.rate == null ? '—' : r.rate + '%') + '</b><em>' + r.hits + '/' + r.n + '</em></span>').join('');
        const ag = '<span class="sc-stat is-agree"><i>同向</i><b>' +
          (sm.agree && sm.agree.rate != null ? sm.agree.rate + '%' : '—') + '</b><em>' +
          (sm.agree ? sm.agree.hits + '/' + sm.agree.n : '0/0') + '</em></span>' +
          '<span class="sc-stat is-dissent"><i>反向</i><b>' +
          (sm.dissent && sm.dissent.rate != null ? sm.dissent.rate + '%' : '—') + '</b><em>' +
          (sm.dissent ? sm.dissent.hits + '/' + sm.dissent.n : '0/0') + '</em></span>';
        st.innerHTML = rk + ag;
      } else {
        st.hidden = true;
        st.innerHTML = '';
      }
    }
    const head = '<thead><tr>' +
      '<th class="rh-c-issue">期号</th><th>三张卡（算法 · 方向 · 结果）</th>' +
      '<th>融合方向</th><th class="rh-sum">和值</th><th>命中</th></tr></thead>';
    let body;
    if (h.loading && !h.rows.length) {
      body = '<tbody><tr><td colspan="5" class="t-empty">正在读取卡片记录…</td></tr></tbody>';
    } else if (h.error) {
      body = '<tbody><tr><td colspan="5" class="t-empty">加载失败：' + escHtml(h.error) + '</td></tr></tbody>';
    } else if (!h.rows.length) {
      body = '<tbody><tr><td colspan="5" class="t-empty">暂无卡片记录，面板展示三卡后自动入账</td></tr></tbody>';
    } else {
      body = '<tbody>' + h.rows.map((rec) => {
        const cards = (rec.cards || []).map(schemeCardChip).join('');
        const fusion = rec.fusionPick
          ? '<span class="rh-pick">' + escHtml(rec.fusionPick) + '</span>'
          : '<span class="rt-wait">—</span>';
        const nums = Array.isArray(rec.nums) && rec.nums.length ? ' <i>(' + rec.nums.join(' ') + ')</i>' : '';
        const sumTxt = rec.settled
          ? (rec.sum == null ? '—' : rec.sum) + (rec.actual ? ' · ' + escHtml(rec.actual) : '') + nums
          : '<span class="rt-wait">待开奖</span>';
        let res;
        if (!rec.settled) res = '<span class="rh-res is-pend">待复核</span>';
        else res = '<span class="rh-res ' + (rec.hits ? 'is-hit' : 'is-miss') + '">' + rec.hits + ' / ' + rec.cards.length + '</span>';
        return '<tr>' +
          '<td class="rh-c-issue"><span class="rh-issue">' + escHtml(rec.issue) + '</span></td>' +
          '<td><div class="sc-cards">' + (cards || '<span class="rt-wait">—</span>') + '</div></td>' +
          '<td>' + fusion + '</td>' +
          '<td class="rh-sum">' + sumTxt + '</td>' +
          '<td>' + res + '</td>' +
          '</tr>';
      }).join('') + '</tbody>';
    }
    table.innerHTML = head + body;
    const more = $('#scHistoryMore');
    const done = h.rows.length >= h.total;
    more.disabled = h.loading || done;
    more.textContent = done ? '已全部加载' : (h.loading ? '加载中…' : '加载更多');
    const clearBtn = $('#scHistoryClear');
    if (clearBtn) {
      clearBtn.hidden = !(state.user && state.user.role === 'admin');
      clearBtn.disabled = h.loading || h.clearing || !h.total;
      clearBtn.classList.toggle('is-armed', !!h.armed);
      clearBtn.textContent = h.clearing ? '清空中…' : (h.armed ? '再点确认' : '清空卡片');
    }
  }

  async function loadSchemeHistory(reset) {
    const h = state.rhythm.schemeHist;
    if (h.loading) return;
    if (reset) {
      h.page = 0;
      h.total = 0;
      h.rows = [];
      h.summary = null;
    }
    h.error = '';
    h.loading = true;
    renderSchemeHistory();
    try {
      const d = await api({ action: 'scheme/history', market: schemeHistKey(), page: h.page + 1, limit: 15 });
      h.page = d.page || (h.page + 1);
      h.total = d.total || 0;
      h.name = d.name || h.name;
      h.summary = d.summary || h.summary;
      h.rows = reset ? (d.rows || []) : h.rows.concat(d.rows || []);
    } catch (e) {
      h.error = e.message;
    } finally {
      h.loading = false;
      renderSchemeHistory();
    }
  }

  /** 管理员清空当前玩法的卡片记录；两次点击确认 */
  async function clearSchemeHistory() {
    const h = state.rhythm.schemeHist;
    if (!state.user || state.user.role !== 'admin' || h.loading || h.clearing) return;
    if (!h.armed) {
      h.armed = true;
      renderSchemeHistory();
      if (h.clearTimer) clearTimeout(h.clearTimer);
      h.clearTimer = setTimeout(() => {
        h.armed = false;
        h.clearTimer = null;
        renderSchemeHistory();
      }, 4000);
      toast('再次点击「再点确认」清空当前玩法的卡片记录');
      return;
    }
    if (h.clearTimer) { clearTimeout(h.clearTimer); h.clearTimer = null; }
    h.armed = false;
    h.clearing = true;
    renderSchemeHistory();
    try {
      const res = await fetch('/api/admin/scheme/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ market: schemeHistKey(), confirm: 'CLEAR' }),
      });
      let d = null;
      try { d = await res.json(); } catch (e) { /* ignore */ }
      if (!res.ok || !d || d.ok === false) {
        throw new Error((d && d.msg) || ('HTTP ' + res.status));
      }
      h.page = 0;
      h.total = 0;
      h.rows = [];
      h.summary = null;
      toast('已清空 ' + (d.cleared || 0) + ' 条卡片记录，本期三卡会继续自动入账');
    } catch (e) {
      toast('清空失败：' + e.message, 'error');
    } finally {
      h.clearing = false;
      loadSchemeHistory(true);
    }
  }

  function setSchemeHistory(open) {
    const h = state.rhythm.schemeHist;
    if (h.open === open) return;
    h.open = open;
    if (!open) {
      h.armed = false;
      if (h.clearTimer) { clearTimeout(h.clearTimer); h.clearTimer = null; }
    }
    if (open) {
      for (const other of [state.rhythm.history, state.rhythm.shadowHist]) {
        other.open = false;
        other.armed = false;
        if (other.clearTimer) { clearTimeout(other.clearTimer); other.clearTimer = null; }
      }
      state.rhythm.shadowOpen = false;
    }
    renderRhythm();
    resetRhythmScroll();
    if (open) loadSchemeHistory(true);
  }

  function shadowStk(rec) {
    const s = rec.streak || null;
    if (!s || !s.dir || !s.len) return '<span class="sh-stk is-none">—</span>';
    const hit = s.dir === 'hit';
    const title = rec.settled
      ? '截至该期开奖后的连续' + (hit ? '命中' : '未中') + '次数'
      : '预测时的当前连续' + (hit ? '命中' : '未中') + '次数';
    return '<span class="sh-stk ' + (hit ? 'is-hit' : 'is-miss') + '" title="' + title + '">' +
      (hit ? '连中' : '连错') + s.len + '</span>';
  }

  function shadowHistRow(rec) {
    const actual = rec.settled
      ? escHtml(rec.actual || '—')
      : '<span class="rt-wait">待开奖</span>';
    const res = rec.settled
      ? (rec.hit ? '<span class="rh-res is-hit">命中</span>' : '<span class="rh-res is-miss">未中</span>')
      : '<span class="rh-res is-pend">待复核</span>';
    return '<tr>' +
      '<td class="rh-c-issue"><span class="rh-issue">' + escHtml(rec.issue) + '</span></td>' +
      '<td class="rh-c-time"><span class="rh-time">' + escHtml(rec.at || '—') + '</span></td>' +
      '<td><span class="rh-pick">' + escHtml(rec.pick) + '</span></td>' +
      '<td class="rh-sum">' + (rec.sum == null ? '—' : rec.sum) + '</td>' +
      '<td class="rh-c-act"><span class="rh-act">' + actual + '</span></td>' +
      '<td>' + res + '</td>' +
      '<td class="sh-c-stk">' + shadowStk(rec) + '</td>' +
      '</tr>';
  }

  function renderShadowHistory() {
    const h = state.rhythm.shadowHist;
    const table = $('#shHistoryTable');
    if (!table) return;
    const back = $('#shHistoryBack');
    if (back) back.textContent = state.rhythm.shadowOpen ? '‹ 返回影子' : '‹ 返回分析';
    $('#shHistoryTitle').textContent = '影子明细 · ' + (h.name || '') + (h.sub ? ' · ' + h.sub : '');
    $('#shHistoryCount').textContent = h.error
      ? '加载失败'
      : (h.total
        ? '已加载 ' + h.rows.length + ' / ' + h.total + ' 期' + (h.baseline ? ' · 基线 ' + h.baseline : '')
        : '暂无记录');
    const head = '<thead><tr>' +
      '<th class="rh-c-issue">期号</th><th class="rh-c-time">记录时间</th>' +
      '<th>候选</th><th>和值</th><th class="rh-c-act">实际</th><th>结果</th>' +
      '<th class="sh-c-stk">连势</th></tr></thead>';
    let body;
    if (h.loading && !h.rows.length) {
      body = '<tbody><tr><td colspan="7" class="t-empty">正在读取影子记录…</td></tr></tbody>';
    } else if (h.error) {
      body = '<tbody><tr><td colspan="7" class="t-empty">加载失败：' + escHtml(h.error) + '</td></tr></tbody>';
    } else if (!h.rows.length) {
      body = '<tbody><tr><td colspan="7" class="t-empty">暂无影子记录，本期候选入账后自动累积</td></tr></tbody>';
    } else {
      body = '<tbody>' + h.rows.map(shadowHistRow).join('') + '</tbody>';
    }
    table.innerHTML = head + body;
    const more = $('#shHistoryMore');
    const done = h.rows.length >= h.total;
    more.disabled = h.loading || done;
    more.textContent = done ? '已全部加载' : (h.loading ? '加载中…' : '加载更多');
    const clearBtn = $('#shHistoryClear');
    if (clearBtn) {
      clearBtn.hidden = !(state.user && state.user.role === 'admin');
      clearBtn.disabled = h.loading || h.clearing || !h.total;
      clearBtn.classList.toggle('is-armed', !!h.armed);
      clearBtn.textContent = h.clearing ? '清空中…' : (h.armed ? '再点确认' : '清空赛道');
    }
  }

  async function loadShadowHistory(reset) {
    const h = state.rhythm.shadowHist;
    if (h.loading) return;
    if (reset) {
      h.page = 0;
      h.total = 0;
      h.rows = [];
    }
    h.error = '';
    h.loading = true;
    renderShadowHistory();
    try {
      const d = await api({ action: 'shadow/history', track: h.track, page: h.page + 1, limit: 20 });
      h.page = d.page || (h.page + 1);
      h.total = d.total || 0;
      h.name = d.name || h.name;
      h.sub = d.sub || '';
      h.baseline = d.baseline || '';
      h.rows = reset ? (d.rows || []) : h.rows.concat(d.rows || []);
    } catch (e) {
      h.error = e.message;
    } finally {
      h.loading = false;
      renderShadowHistory();
    }
  }

  /** 管理员清空当前影子赛道；两次点击确认，避免误触 */
  async function clearShadowHistory() {
    const h = state.rhythm.shadowHist;
    if (!state.user || state.user.role !== 'admin' || h.loading || h.clearing) return;
    if (!h.armed) {
      h.armed = true;
      renderShadowHistory();
      if (h.clearTimer) clearTimeout(h.clearTimer);
      h.clearTimer = setTimeout(() => {
        h.armed = false;
        h.clearTimer = null;
        renderShadowHistory();
      }, 4000);
      toast('再次点击「再点确认」清空当前影子赛道的历史记录');
      return;
    }
    if (h.clearTimer) { clearTimeout(h.clearTimer); h.clearTimer = null; }
    h.armed = false;
    h.clearing = true;
    renderShadowHistory();
    try {
      const res = await fetch('/api/admin/shadow/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ track: h.track, confirm: 'CLEAR' }),
      });
      let d = null;
      try { d = await res.json(); } catch (e) { /* ignore */ }
      if (!res.ok || !d || d.ok === false) {
        throw new Error((d && d.msg) || ('HTTP ' + res.status));
      }
      h.page = 0;
      h.total = 0;
      h.rows = [];
      toast('已清空影子赛道 ' + (d.cleared || 0) + ' 条记录，本期候选会继续自动入账');
      await loadRhythm(true);
    } catch (e) {
      toast('清空失败：' + e.message, 'error');
    } finally {
      h.clearing = false;
      loadShadowHistory(true);
    }
  }

  function setShadowHistory(open, track) {
    const h = state.rhythm.shadowHist;
    if (track) h.track = track;
    if (h.open === open && !track) return;
    h.open = open;
    if (!open) {
      h.armed = false;
      if (h.clearTimer) { clearTimeout(h.clearTimer); h.clearTimer = null; }
    } else {
      const rh = state.rhythm.history;
      const sc = state.rhythm.schemeHist;
      for (const other of [rh, sc]) {
        other.open = false;
        other.armed = false;
        if (other.clearTimer) { clearTimeout(other.clearTimer); other.clearTimer = null; }
      }
    }
    renderRhythm();
    resetRhythmScroll();
    if (open) loadShadowHistory(true);
  }

  /** 进入/退出影子实验室整页视图（不占主分析版面） */
  function setShadowOpen(open) {
    const r = state.rhythm;
    r.shadowOpen = !!open;
    if (open) {
      const rh = r.history;
      rh.open = false;
      rh.armed = false;
      if (rh.clearTimer) { clearTimeout(rh.clearTimer); rh.clearTimer = null; }
      const sh = r.shadowHist;
      sh.open = false;
      sh.armed = false;
      if (sh.clearTimer) { clearTimeout(sh.clearTimer); sh.clearTimer = null; }
      const sc = r.schemeHist;
      sc.open = false;
      sc.armed = false;
      if (sc.clearTimer) { clearTimeout(sc.clearTimer); sc.clearTimer = null; }
    }
    renderRhythm();
    resetRhythmScroll();
    if (open && !r.data) loadRhythm();
  }

  /* ---------------- 全源融合推荐 ---------------- */
  const FU_DIM_LABEL = { oe: '单双 · 结论', bs: '大小 · 结论', dg: '双组 · 结论' };
  const FU_ST_DIM = { oe: '单', bs: '大', dg: '组' };

  function fuStreakText(st) {
    if (!st || !st.dir || !st.len) return '—';
    return (st.dir === 'hit' ? '连中 ' : '连错 ') + st.len;
  }

  function fuStreakChip(st) {
    if (!st || !st.dir || !st.len) return '<span class="fu-verdict-chip is-pend">无连势</span>';
    return '<span class="fu-verdict-chip ' + (st.dir === 'hit' ? 'is-hit' : 'is-miss') + '">' + fuStreakText(st) + '</span>';
  }

  function fuCardHtml(dim, latest) {
    const detail = (latest && latest.detail) || {};
    const picks = (latest && latest.picks) || {};
    const dd = detail[dim] || null;
    const pick = picks[dim] || '';
    const conf = dd && dd.pct != null ? dd.pct + '%' : '—';
    const cells = dim === 'dg'
      ? ((dd && dd.cells) || String(pick).split('+').filter(Boolean))
      : [];
    const pickHtml = dim === 'dg'
      ? cells.map(escHtml).join('<em>+</em>')
      : escHtml(pick || '—');
    let distHtml = '';
    if (dim === 'oe' || dim === 'bs') {
      const order = dim === 'oe' ? ['单', '双'] : ['大', '小'];
      const dist = (dd && dd.dist) || {};
      distHtml = '<div class="fu-dist">' + order.map((c) =>
        '<div class="fu-dist-cell' + (c === pick ? ' is-pick' : '') + '">' +
          '<span>' + c + '</span><b>' + (dist[c] == null ? '—' : dist[c] + '%') + '</b></div>'
      ).join('') + '</div>';
    } else {
      const dist = (dd && dd.dist) || [];
      distHtml = '<div class="fu-dist">' + dist.map((x) =>
        '<div class="fu-dist-cell' + (cells.indexOf(x.cell) >= 0 ? ' is-pick' : '') + '">' +
          '<span>' + escHtml(x.cell) + '</span><b>' + x.pct + '%</b></div>'
      ).join('') + '</div>';
    }
    let foot;
    if (latest && latest.settled) {
      const hit = latest.hits && latest.hits[dim];
      foot = '<span class="fu-verdict-chip ' + (hit ? 'is-hit' : 'is-miss') + '">' + (hit ? '符合' : '不符') + '</span>' +
        fuStreakChip(latest.streak && latest.streak[dim]);
    } else {
      foot = '<span class="fu-verdict-chip is-pend">待开奖</span>' +
        '<span class="fu-foot-dim">预测时 ' + fuStreakText(latest && latest.streak && latest.streak[dim]) + '</span>';
    }
    return '<article class="fu-card' + (dim === 'dg' ? ' is-pair' : '') + '">' +
      '<div class="fu-card-head"><span>' + FU_DIM_LABEL[dim] + '</span><b class="fu-conf">' + conf + '</b></div>' +
      '<div class="fu-pick">' + pickHtml + '</div>' +
      distHtml +
      '<div class="fu-card-foot">' + foot + '</div>' +
      '</article>';
  }

  function fuKpiHtml(s) {
    const pct = (v) => (v == null ? '—' : v + '%');
    return '<div class="fu-kpi">' +
      '<div class="fu-kpi-head"><span>' + escHtml(s.name) + ' · 符合率</span><b>' + pct(s.hitRate) + '</b></div>' +
      '<div class="fu-kpi-grid">' +
        '<div><span>已复核</span><i>' + (s.settled || 0) + ' 期</i></div>' +
        '<div><span>近 30 期</span><i>' + pct(s.recentHitRate) + '</i></div>' +
        '<div><span>当前连势</span><i>' + fuStreakText(s.streak) + '</i></div>' +
        '<div><span>最长连中</span><i>' + (s.bestHit || 0) + ' 期</i></div>' +
        '<div><span>最长连错</span><i>' + (s.bestMiss || 0) + ' 期</i></div>' +
        '<div><span>待开奖</span><i>' + (s.pending || 0) + ' 期</i></div>' +
      '</div></div>';
  }

  function fuRecentChip(r) {
    let cls = 'is-pend';
    let mark = '待';
    if (r.settled) {
      const sc = r.score == null ? 0 : r.score;
      cls = sc === 3 ? 'is-hit' : sc === 0 ? 'is-miss' : 'is-part';
      mark = sc + '/3';
    }
    const p = r.picks || {};
    const title = r.issue + ' · ' + (p.oe || '—') + ' / ' + (p.bs || '—') + ' / ' + (p.dg || '—') +
      (r.settled && r.actual ? ' → ' + r.actual : '');
    return '<span class="fu-chip ' + cls + '" title="' + escHtml(title) + '"><i>' +
      rhythmIssueShort(r.issue) + '</i>' + mark + '</span>';
  }

  function fuSrcPick(s) {
    if (s.kind === 'combo') {
      const cells = Array.isArray(s.cells) ? s.cells : String(s.pick || '').split('+');
      return cells.filter(Boolean).map((c) => '<b>' + escHtml(c) + '</b>').join('');
    }
    return '<b>' + escHtml(s.pick || '—') + '</b>' + (s.watch ? '<span class="fu-watch">观望</span>' : '');
  }

  function fuSrcAgree(s) {
    const ag = s.agree || {};
    if (s.kind === 'oe' || s.kind === 'bs') {
      const ok = !!ag[s.kind];
      return '<span class="fu-agree ' + (ok ? 'is-ok' : 'is-bad') + '">' + (ok ? '✓ 同向' : '✗ 反向') + '</span>';
    }
    const n = Number(ag.dg) || 0;
    return '<span class="fu-agree ' + (n >= 2 ? 'is-ok' : n === 1 ? 'is-mid' : 'is-bad') + '">' + n + ' / 2 格</span>';
  }

  function fuSourcesHtml(latest, groups) {
    const srcs = (latest && latest.detail && latest.detail.sources) || [];
    const byKey = {};
    srcs.forEach((s) => { byKey[s.key] = s; });
    const head = '<div class="fu-src-head"><span>来源</span><span>本期选择</span>' +
      '<span>置信</span><span>权重</span><span>近 60 期</span><span>对齐</span></div>';
    const rows = (groups || []).map((g) => {
      const list = (g.sources || []).map((meta) => {
        const s = byKey[meta.key] || {
          key: meta.key, kind: meta.kind, pick: '', cells: null, p: null, weight: null, acc: null, n: 0, agree: null,
        };
        const conf = s.kind === 'combo' ? '两格' : (s.p == null ? '—' : (Math.round(s.p * 1000) / 10) + '%');
        const accTxt = s.acc == null ? '—' : (s.acc + '%' + (s.n ? ' · ' + s.n : ''));
        return '<div class="fu-src-row" data-src="' + meta.key + '">' +
          '<div class="fu-src-name"><b>' + escHtml(meta.name) + '</b><span>' + escHtml(meta.sub || '') + '</span></div>' +
          '<div class="fu-src-pick">' + fuSrcPick(s) + '</div>' +
          '<div class="fu-src-conf">' + conf + '</div>' +
          '<div class="fu-src-w">' + (s.weight == null ? '—' : '×' + s.weight) + '</div>' +
          '<div class="fu-src-acc">' + accTxt + '</div>' +
          '<div class="fu-src-ag">' + (s.agree ? fuSrcAgree(s) : '<span class="fu-agree">—</span>') + '</div>' +
          '</div>';
      }).join('');
      return '<section class="fu-src-group"><div class="fu-src-group-head"><span>' +
        escHtml(g.name) + '</span><i>' + (g.sources || []).length + ' 条口径</i></div>' + list + '</section>';
    }).join('');
    return head + rows;
  }

  function fuHistRow(r) {
    const p = r.picks || {};
    const actual = r.settled ? escHtml(r.actual || '—') : '<span class="rt-wait">待开奖</span>';
    let res;
    if (!r.settled) res = '<span class="rh-res is-pend">待复核</span>';
    else if (r.score === 3) res = '<span class="rh-res is-hit">符合 3/3</span>';
    else res = '<span class="rh-res is-miss">符合 ' + (r.score || 0) + '/3</span>';
    const st = ['oe', 'bs', 'dg'].map((dim) => {
      const s = r.streak && r.streak[dim];
      if (!s || !s.dir || !s.len) return '';
      return '<span class="sh-stk ' + (s.dir === 'hit' ? 'is-hit' : 'is-miss') + '">' +
        FU_ST_DIM[dim] + ' ' + (s.dir === 'hit' ? '连中' : '连错') + s.len + '</span>';
    }).join(' ');
    return '<tr>' +
      '<td><span class="rh-issue">' + escHtml(r.issue) + '</span></td>' +
      '<td class="rh-c-time"><span class="rh-time">' + escHtml(r.at || '—') + '</span></td>' +
      '<td><span class="fu-td-pick">' + escHtml(p.oe || '—') + '</span></td>' +
      '<td><span class="fu-td-pick">' + escHtml(p.bs || '—') + '</span></td>' +
      '<td><span class="fu-td-pair">' + escHtml(p.dg || '—') + '</span></td>' +
      '<td class="rh-sum">' + (r.sum == null ? '—' : r.sum) + '</td>' +
      '<td class="rh-c-act"><span class="rh-act">' + actual + '</span></td>' +
      '<td>' + res + '</td>' +
      '<td class="fu-c-stk">' + (st || '<span class="rt-wait">—</span>') + '</td>' +
      '</tr>';
  }

  function renderFusionHistory() {
    const h = state.fusion.history;
    const table = $('#fuHistTable');
    if (!table) return;
    $('#fuHistCount').textContent = h.error
      ? '加载失败'
      : (h.total ? '已加载 ' + h.rows.length + ' / ' + h.total + ' 期' : '暂无记录');
    $$('#fuHistTabs button').forEach((b) => b.classList.toggle('active', b.dataset.result === h.result));
    const head = '<thead><tr><th>期号</th><th class="rh-c-time">记录时间</th>' +
      '<th>单双</th><th>大小</th><th>双组</th><th>和值</th>' +
      '<th class="rh-c-act">实际</th><th>符合</th><th class="fu-c-stk">连势</th></tr></thead>';
    let body;
    if (h.loading && !h.rows.length) {
      body = '<tbody><tr><td colspan="9" class="t-empty">正在读取融合记录…</td></tr></tbody>';
    } else if (h.error) {
      body = '<tbody><tr><td colspan="9" class="t-empty">加载失败：' + escHtml(h.error) + '</td></tr></tbody>';
    } else if (!h.rows.length) {
      body = '<tbody><tr><td colspan="9" class="t-empty">暂无融合记录，本期候选入账后自动累积</td></tr></tbody>';
    } else {
      body = '<tbody>' + h.rows.map(fuHistRow).join('') + '</tbody>';
    }
    table.innerHTML = head + body;
    const more = $('#fuHistMore');
    const done = h.rows.length >= h.total;
    more.disabled = h.loading || done;
    more.textContent = done ? '已全部加载' : (h.loading ? '加载中…' : '加载更多');
    const clearBtn = $('#fuHistClear');
    if (clearBtn) {
      clearBtn.hidden = !(state.user && state.user.role === 'admin');
      clearBtn.disabled = h.loading || h.clearing || !h.total;
      clearBtn.classList.toggle('is-armed', !!h.armed);
      clearBtn.textContent = h.clearing ? '清空中…' : (h.armed ? '再点确认' : '清空记录');
    }
  }

  async function loadFusionHistory(reset) {
    const h = state.fusion.history;
    if (h.loading) return;
    if (reset) {
      h.page = 0;
      h.total = 0;
      h.rows = [];
    }
    h.error = '';
    h.loading = true;
    renderFusionHistory();
    try {
      const q = { action: 'shadow/fusion/history', page: h.page + 1, limit: 20 };
      if (h.result && h.result !== 'all') q.result = h.result;
      const d = await api(q);
      h.page = d.page || (h.page + 1);
      h.total = d.total || 0;
      h.rows = reset ? (d.rows || []) : h.rows.concat(d.rows || []);
    } catch (e) {
      h.error = e.message;
    } finally {
      h.loading = false;
      renderFusionHistory();
    }
  }

  function setFusionHistory(open) {
    const f = state.fusion;
    const h = f.history;
    h.open = !!open;
    if (!open) {
      h.armed = false;
      if (h.clearTimer) { clearTimeout(h.clearTimer); h.clearTimer = null; }
    }
    const body = $('#fuBody');
    if (body) body.scrollTop = 0;
    renderFusion();
    if (open) loadFusionHistory(true);
  }

  /** 管理员清空融合账本；两次点击确认，避免误触 */
  async function clearFusionHistory() {
    const h = state.fusion.history;
    if (!state.user || state.user.role !== 'admin' || h.loading || h.clearing) return;
    if (!h.armed) {
      h.armed = true;
      renderFusionHistory();
      if (h.clearTimer) clearTimeout(h.clearTimer);
      h.clearTimer = setTimeout(() => {
        h.armed = false;
        h.clearTimer = null;
        renderFusionHistory();
      }, 4000);
      toast('再次点击「再点确认」清空融合账本');
      return;
    }
    if (h.clearTimer) { clearTimeout(h.clearTimer); h.clearTimer = null; }
    h.armed = false;
    h.clearing = true;
    renderFusionHistory();
    try {
      const res = await fetch('/api/admin/shadow/fusion/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'CLEAR' }),
      });
      let d = null;
      try { d = await res.json(); } catch (e) { /* ignore */ }
      if (!res.ok || !d || d.ok === false) {
        throw new Error((d && d.msg) || ('HTTP ' + res.status));
      }
      h.page = 0;
      h.total = 0;
      h.rows = [];
      toast('已清空融合账本 ' + (d.cleared || 0) + ' 条记录，本期会继续自动入账');
      await loadFusion(true);
    } catch (e) {
      toast('清空失败：' + e.message, 'error');
    } finally {
      h.clearing = false;
      loadFusionHistory(true);
    }
  }

  function renderFusion() {
    const f = state.fusion;
    const d = f.data;
    const hist = !!f.history.open;
    const setHidden = (sel, val) => { const el = $(sel); if (el) el.hidden = val; };
    setHidden('#fuHistory', !hist);
    ['#fuVerdict', '#fuKpis', '#fuRecent', '#fuSources', '#fuNote', '.fu-bar'].forEach((sel) => setHidden(sel, hist));
    if (hist) {
      renderFusionHistory();
      return;
    }
    if (!d) return;
    $('#fuTarget').textContent = d.targetIssue || '——';
    $('#fuUpdated').textContent = d.updated ? '更新 ' + d.updated : '—';
    const latest = d.latest;
    $('#fuVerdict').innerHTML = latest
      ? ['oe', 'bs', 'dg'].map((dim) => fuCardHtml(dim, latest)).join('')
      : '<div class="fu-empty">本期融合候选入账后显示</div>';
    $('#fuKpis').innerHTML = ['oe', 'bs', 'dg'].map((dim) =>
      (d.summary && d.summary[dim]) ? fuKpiHtml(d.summary[dim]) : '').join('');
    $('#fuRecent').innerHTML = (d.recent || []).length
      ? d.recent.map(fuRecentChip).join('')
      : '<span class="rt-wait">暂无融合记录，本期候选入账后累积</span>';
    $('#fuSources').innerHTML = fuSourcesHtml(latest, d.groups);
    $('#fuNote').textContent = d.method
      ? '方法：' + d.method.label + '（' + d.method.weight + '）。' + d.method.desc + ' 回测：' + d.method.backtest
      : '';
  }

  async function loadFusion(silent) {
    const f = state.fusion;
    if (f.loading) return;
    f.loading = true;
    if (!silent || !f.data) {
      $('#fuVerdict').innerHTML = '<div class="fu-empty">正在融合 9 条影子赛道与上游三轨…</div>';
      $('#fuKpis').innerHTML = '';
      $('#fuRecent').innerHTML = '<span class="rt-wait">融合中…</span>';
      $('#fuSources').innerHTML = '';
      $('#fuNote').textContent = '正在汇总近 60 期命中率加权后的四格分布…';
    }
    try {
      f.data = await api({ action: 'shadow/fusion' });
      renderFusion();
    } catch (e) {
      $('#fuVerdict').innerHTML = '<div class="fu-empty">加载失败：' + escHtml(e.message) + '</div>';
      $('#fuNote').textContent = '';
    } finally {
      f.loading = false;
    }
  }

  function openFusionModal() {
    const m = $('#fusionModal');
    if (!m) return;
    const f = state.fusion;
    f.history = { open: false, result: 'all', page: 0, total: 0, rows: [], loading: false, error: '', clearing: false, armed: false, clearTimer: null };
    m.hidden = false;
    m.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-modal-open');
    requestAnimationFrame(() => m.classList.add('show'));
    setTimeout(() => m.classList.add('show'), 40);
    renderFusion();
    loadFusion();
    if (f.timer) clearInterval(f.timer);
    f.timer = setInterval(() => { if (!m.hidden && !f.history.open) loadFusion(true); }, 30000);
  }

  function closeFusionModal() {
    const m = $('#fusionModal');
    if (!m) return;
    m.classList.remove('show');
    m.setAttribute('aria-hidden', 'true');
    const f = state.fusion;
    if (f.timer) { clearInterval(f.timer); f.timer = null; }
    const rh = $('#rhythmModal');
    if (!rh || rh.hidden) document.body.classList.remove('is-modal-open');
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 220);
  }

  function resetRhythmScroll() {
    const b = $('#rhythmBody');
    if (b) b.scrollTop = 0;
  }

  function renderRhythm() {
    const r = state.rhythm;
    const d = r.data;
    const hist = r.history.open;
    const shHist = !!r.shadowHist.open;
    const shOpen = !!r.shadowOpen;
    const scHist = !!r.schemeHist.open;
    const hideMain = hist || shHist || shOpen || scHist;
    if (d) $('#rhythmTarget').textContent = d.targetIssue || '——';
    $$('#rhythmTabs button').forEach((b) => b.classList.toggle('active', b.dataset.mkt === r.market));
    $('#rhythmTabs').hidden = shOpen;
    $('#rhythmHistory').hidden = !hist;
    $('#schemeHistory').hidden = !scHist;
    $('#shadowHistory').hidden = !shHist;
    $('#shadowLab').hidden = true;
    $('#rhythmCards').hidden = hideMain;
    $('#rhythmSummary').hidden = hideMain;
    $('#rhythmVotes').hidden = hideMain;
    $('#rhythmScroll').hidden = hideMain;
    $('#rhythmFoot').hidden = hideMain;
    if (hist) {
      if (d) renderRhythmLedger(d);
      renderRhythmHistory();
      return;
    }
    if (scHist) {
      $('#rhythmLedger').hidden = true;
      renderSchemeHistory();
      return;
    }
    if (shHist) {
      $('#rhythmLedger').hidden = true;
      renderShadowHistory();
      return;
    }
    if (shOpen) {
      $('#rhythmLedger').hidden = true;
      if (d) renderShadowLab(d);
      return;
    }
    if (!d) return;
    const mk = d.markets && d.markets[r.market];
    if (!mk) {
      $('#rhythmCards').innerHTML = '';
      $('#rhythmSummary').hidden = true;
      $('#rhythmVotes').hidden = true;
      $('#rhythmLedger').hidden = true;
      $('#shadowLab').hidden = true;
      $('#rhythmTable').innerHTML = '<tbody><tr><td class="t-empty">该玩法暂无可分析数据</td></tr></tbody>';
      $('#rhythmFoot').innerHTML = '';
      return;
    }
    renderRhythmCards(d);
    renderRhythmLedger(d);
    renderRhythmSummary(d, mk);
    renderRhythmVotes(d, mk);
    renderRhythmTable(d, mk);
    renderRhythmFoot(d, mk);
  }

  function openRhythmModal(mkt) {
    const m = $('#rhythmModal');
    if (!m) return;
    if (mkt) state.rhythm.market = mkt;
    state.rhythm.shadowOpen = false;
    state.rhythm.history = { open: false, page: 0, total: 0, loading: false, rows: [], error: '' };
    state.rhythm.schemeHist = { open: false, name: '', page: 0, total: 0, loading: false, rows: [], summary: null, error: '', clearing: false, armed: false, clearTimer: null };
    state.rhythm.shadowHist = { open: false, track: 'review_oe', name: '', sub: '', baseline: '', page: 0, total: 0, loading: false, rows: [], error: '', clearing: false, armed: false, clearTimer: null };
    m.hidden = false;
    m.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-modal-open');
    requestAnimationFrame(() => m.classList.add('show'));
    setTimeout(() => m.classList.add('show'), 40);
    resetRhythmScroll();
    loadRhythm();
    if (state.rhythm.timer) clearInterval(state.rhythm.timer);
    state.rhythm.timer = setInterval(() => { if (!m.hidden) loadRhythm(true); }, 30000);
  }

  function closeRhythmModal() {
    const m = $('#rhythmModal');
    if (!m) return;
    m.classList.remove('show');
    m.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('is-modal-open');
    if (state.rhythm.timer) { clearInterval(state.rhythm.timer); state.rhythm.timer = null; }
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 220);
  }

  /* ---------------- 模拟积分投注 ---------------- */
  function simSigned(n) {
    const v = Number(n) || 0;
    return (v > 0 ? '+' : v < 0 ? '-' : '') + fmtInt(Math.abs(v));
  }

  function simPickHtml(pick, pair) {
    if (!pick) return '<span class="sl-wait">等待推荐</span>';
    if (!pair) return escHtml(pick);
    return String(pick).split('+').map(escHtml).join('<span class="sl-plus">+</span>');
  }

  const SIM_MKT = { oe: '单双', bs: '大小', dg: '双组' };

  /** 赔率展示：双组待结算显示两格赔率；旧回本注单显示「回本」；双组 13/14 已结算显示单边回本/双失；双组未中显示 — */
  function simOddsText(p) {
    if (!p) return '';
    if (p.push) return '回本';
    if (p.market === 'dg' && p.status === 'pending') {
      const co = p.cellOdds || {};
      const vals = (p.cells || []).map((x) => co[x]).filter((v) => v != null);
      return vals.length ? '@' + vals.map((v) => Number(v).toFixed(1)).join('/') : '';
    }
    if (p.market === 'dg' && p.status === 'settled' && (p.sum === 13 || p.sum === 14)) {
      const actualCell = p.sum === 13 ? '小单' : '大双';
      const side = (p.cells || []).indexOf(actualCell) >= 0;
      return side ? '单边回本·扣半' : '13/14 双失';
    }
    const o = Number(p.odds);
    if (!(o > 0)) return p.status === 'pending' ? '' : '—';
    return '@' + o.toFixed(2);
  }

  /** 监测卡：勾选框 + 阶段徽标 + 触发进度 + 最近 8 期轨迹 + 停止按钮 */
  function simMonCardHtml(m, checkedIds) {
    const betting = m.phase === 'bet';
    const checked = (checkedIds || []).indexOf(m.id) >= 0;
    const profit = Number(m.profit) || 0;
    const cls = profit > 0 ? 'is-up' : profit < 0 ? 'is-down' : '';
    const p = m.pending;
    const trig = Math.max(1, Number(m.triggerN) || 1);
    const miss = Math.min(Number(m.missStreak) || 0, trig);
    const dotsN = Math.min(trig, 12);
    let progress;
    if (betting) {
      progress = '<span class="sm-prog is-bet">真注中 · 连错 ' + (m.betLossStreak || 0) +
        (m.stakeMode === 'loss' ? ' ×' + (Math.round(Number(m.nextMult) * 100) / 100) : '') + '</span>';
    } else {
      let dots = '';
      for (let i = 0; i < dotsN; i++) dots += '<i class="sm-dot' + (i < miss ? ' on' : '') + '"></i>';
      progress = '<span class="sm-prog">' + dots + '<em>连错 ' + miss + '/' + trig + '</em></span>';
    }
    const trail = (m.trail || []).map((b) => {
      let k = 'q';
      let t = '待结算';
      if (b.status === 'settled') {
        if (Number(b.stake) === 0) { k = b.hit ? 'wh' : 'wm'; t = b.hit ? '观察·中' : '观察·错'; }
        else if (b.push) { k = 'p'; t = '回本'; }
        else if (b.market === 'dg' && (b.sum === 13 || b.sum === 14)) {
          const cell = b.sum === 13 ? '小单' : '大双';
          const side = (b.cells || []).indexOf(cell) >= 0;
          k = 'm'; t = side ? '未中·单边回本' : '未中·双失';
        }
        else if (b.hit) { k = 'h'; t = '命中'; }
        else { k = 'm'; t = '未中'; }
      }
      return '<i class="sm-trail ' + k + '" title="#' + escHtml(b.issue) + ' ' + t + '"></i>';
    }).join('');
    const stakeTxt = p ? (Number(p.stake) > 0 ? fmtInt(p.stake) + ' 分' : '观察 0 分') : '—';
    const srcTxt = p && p.srcPick && p.srcPick !== p.pick ? '<span class="sm-src">源 ' + escHtml(p.srcPick) + '</span>' : '';
    const rec = m.rounds + ' 注 · ' + m.wins + ' 中 ' + m.losses + ' 错' + (m.pushes ? ' ' + m.pushes + ' 回' : '');
    return '<article class="sm-card' + (betting ? ' is-bet' : '') + (checked ? ' is-checked' : '') + '">' +
      '<div class="sm-head">' +
        '<div class="sm-head-l">' +
          '<label class="sm-check" title="选择此监测"><input type="checkbox" data-mon-check="' + m.id + '"' + (checked ? ' checked' : '') + '></label>' +
          '<div class="sl-title"><b>' + escHtml(m.label || m.laneName) + '</b><span class="sl-dim">' + escHtml(m.marketName || SIM_MKT[m.market] || '') + '</span></div>' +
        '</div>' +
        '<span class="sm-phase' + (betting ? ' is-bet' : '') + '">' + escHtml(m.phaseName || (betting ? '下注中' : '监测中')) + '</span>' +
      '</div>' +
      '<div class="sm-progress">' + progress + '</div>' +
      '<div class="sl-balance">' +
        '<b>' + fmtInt(m.balance) + '</b>' +
        '<span class="sl-profit ' + cls + '">' + simSigned(profit) + '</span>' +
      '</div>' +
      '<div class="sl-bet">' +
        '<span class="sl-pick' + (m.market === 'dg' ? ' is-pair' : '') + '">' + simPickHtml(p && p.pick, m.market === 'dg') + '</span>' +
        '<span class="sl-stake">' + stakeTxt + '</span>' +
        '<span class="sl-odds">' + simOddsText(p) + '</span>' +
        srcTxt +
      '</div>' +
      (trail ? '<div class="sm-trail-row" title="最近 8 期轨迹">' + trail + '</div>' : '') +
      '<div class="sl-foot">' +
        '<span>' + rec + '</span>' +
        '<span>' + escHtml(m.directionName || '跟投') + ' · ' + escHtml(m.modeName || '连错加倍') + '</span>' +
      '</div>' +
      '<div class="sm-foot">' +
        '<span class="sl-seq">' + (p ? ('#' + p.issue) : '待落注') + ' · 第 ' + m.seq + ' 轮</span>' +
        '<span class="sm-foot-acts">' +
          '<button type="button" class="sm-bets" data-mon-bets="' + escHtml(m.lane) + '" data-mon-label="' + escHtml(m.label || m.laneName) + '">记录</button>' +
          '<button type="button" class="sm-stop" data-mon-stop="' + m.id + '">停止</button>' +
        '</span>' +
      '</div>' +
    '</article>';
  }

  function simBetResult(r) {
    const stake = Number(r && r.stake);
    const hit = r && r.hit;
    if (stake === 0) {
      if (hit === true) return '<span class="sim-res is-watch">观察·中</span>';
      if (hit === false) return '<span class="sim-res is-watch">观察·错</span>';
      return '<span class="sim-res is-pend">观察中</span>';
    }
    if (r && r.status === 'pending') return '<span class="sim-res is-pend">待结算</span>';
    if (r && r.push) return '<span class="sim-res is-push">回本</span>';
    if (r && r.market === 'dg' && (r.sum === 13 || r.sum === 14)) {
      const actualCell = r.sum === 13 ? '小单' : '大双';
      const side = (r.cells || []).indexOf(actualCell) >= 0;
      return side
        ? '<span class="sim-res is-miss">未中 · 单边回本</span>'
        : '<span class="sim-res is-miss">未中</span>';
    }
    if (hit === true) return '<span class="sim-res is-hit">命中</span>';
    if (hit === false) return '<span class="sim-res is-miss">未中</span>';
    return '<span class="sim-res is-pend">待结算</span>';
  }

  function renderSimRecent(d) {
    const body = $('#simRecentTable tbody');
    if (!body) return;
    const rows = d.recent || [];
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="8" class="sim-empty">等待首注结算…</td></tr>';
      return;
    }
    body.innerHTML = rows.map((r) => {
      const cls = r.profit > 0 ? 'is-up' : r.profit < 0 ? 'is-down' : '';
      return '<tr>' +
        '<td class="sim-c-issue">' + escHtml(r.issue) + '</td>' +
        '<td class="sim-c-lane">' + escHtml(r.laneName) + '</td>' +
        '<td><span class="sl-pick' + (r.market === 'dg' ? ' is-pair' : ' is-one') + '">' + simPickHtml(r.pick, r.market === 'dg') + '</span></td>' +
        '<td>' + fmtInt(r.stake) + '</td>' +
        '<td>' + simOddsText(r) + '</td>' +
        '<td>' + simBetResult(r) + '</td>' +
        '<td class="' + cls + '">' + simSigned(r.profit) + '</td>' +
        '<td>' + (r.balanceAfter == null ? '—' : fmtInt(r.balanceAfter)) + '</td>' +
      '</tr>';
    }).join('');
  }

  /** 本期投注分布条：单双 / 大小按方向金额，双组半注计两格；无注额时显示空条 */
  function simStakeStripHtml(dist) {
    if (!dist) return '';
    const byPick = dist.byPick || {};
    const byMarket = dist.byMarket || {};
    const row = (label, aKey, bKey, aCls, bCls) => {
      const a = Number(byPick[aKey]) || 0;
      const b = Number(byPick[bKey]) || 0;
      const sum = a + b;
      const pa = sum ? Math.round((a / sum) * 100) : 50;
      const pb = 100 - pa;
      return '<div class="ss-row">' +
        '<span class="ss-lab">' + label + '</span>' +
        '<div class="ss-bar">' +
          (sum === 0
            ? '<i class="ss-zero"></i>'
            : ((a > 0 ? '<i class="ss-seg ' + aCls + '" style="width:' + pa + '%"></i>' : '') +
               (b > 0 ? '<i class="ss-seg ' + bCls + '" style="width:' + pb + '%"></i>' : ''))) +
        '</div>' +
        '<span class="ss-val"><b class="' + aCls + '">' + aKey + ' ' + fmtInt(a) + '</b><b class="' + bCls + '">' + bKey + ' ' + fmtInt(b) + '</b></span>' +
      '</div>';
    };
    let html = '<span class="ss-tag">本期投注 <b>#' + escHtml(dist.issue || '——') + '</b></span>' +
      row('单双', '单', '双', 'ss-oe', 'ss-oe2') +
      row('大小', '大', '小', 'ss-bs', 'ss-bs2');
    if (Number(byMarket.dg) > 0) {
      html += '<div class="ss-row"><span class="ss-lab">双组</span>' +
        '<div class="ss-bar"><i class="ss-seg ss-g" style="width:100%"></i></div>' +
        '<span class="ss-val"><b class="ss-g">两格各半 · ' + fmtInt(Number(byMarket.dg)) + ' 分</b></span></div>';
    }
    html += '<span class="ss-total">共 <b>' + fmtInt(Number(dist.total) || 0) + '</b> 分 · ' + (Number(dist.bets) || 0) + ' 注</span>';
    return html;
  }

  function renderSim(d) {
    const panel = $('#simPanel');
    if (!panel) return;
    const on = !!(d && d.enabled);
    panel.hidden = !on;
    if (!on) return;
    $('#simIssue').textContent = d.targetIssue || '——';
    const st = $('#simStatus');
    if (st) {
      const has = (d.monitors || []).length > 0;
      st.className = 'fp-status ' + (has ? 'is-ok' : 'is-lag');
      st.innerHTML = '<i class="dot"></i><span></span>';
      st.lastElementChild.textContent = has ? ('运行中 · 监测 ' + d.monitors.length + ' 路') : '尚未创建算法监测';
    }
    // 算法监测区
    const mons = d.monitors || [];
    const monBox = $('#simMonitors');
    if (monBox) {
      monBox.hidden = !mons.length;
      if (mons.length) {
        // 勾选状态与当前监测对齐（已停止/续轮的 id 自动剔除）
        state.sim.checked = (state.sim.checked || []).filter((id) => mons.some((m) => m.id === id));
        const grid = $('#simMonGrid');
        if (grid) grid.innerHTML = mons.map((m) => simMonCardHtml(m, state.sim.checked)).join('');
        const tm = (d.totals && d.totals.monitor) || {};
        const note = $('#simMonNote');
        if (note) {
          const prof = Number(tm.profit) || 0;
          note.innerHTML =
            '<i class="mon-chip">' + mons.length + ' 路</i>' +
            '<i class="mon-chip' + (tm.betting ? ' is-hot' : '') + '">下注中 ' + (tm.betting || 0) + '</i>' +
            '<i class="mon-chip ' + (prof > 0 ? 'is-up' : prof < 0 ? 'is-down' : '') + '">盈亏 ' + simSigned(prof) + '</i>';
        }
        // 本期投注分布条（每期大小/单双各下注金额）
        const strip = $('#simStakeStrip');
        if (strip) {
          strip.hidden = false;
          strip.innerHTML = simStakeStripHtml(d.totals && d.totals.pendingStake);
        }
        // 批量选择 / 停止栏
        const bar = $('#simBatchBar');
        if (bar) {
          bar.hidden = false;
          const allSel = $('#simCheckAll');
          if (allSel) allSel.checked = state.sim.checked.length > 0 && state.sim.checked.length === mons.length;
          const cnt = $('#simBatchCount');
          if (cnt) cnt.textContent = '已选 ' + state.sim.checked.length + ' / ' + mons.length + ' 路';
          const stopBtn = $('#simBatchStop');
          if (stopBtn) stopBtn.disabled = !state.sim.checked.length;
        }
      } else {
        state.sim.checked = [];
        const grid = $('#simMonGrid');
        if (grid) grid.innerHTML = '';
        const strip = $('#simStakeStrip');
        if (strip) strip.hidden = true;
        const bar = $('#simBatchBar');
        if (bar) bar.hidden = true;
      }
    }
    renderSimRecent(d);
    const note = $('#simRecentNote');
    if (note && d.updated) note.textContent = '按结算倒序 · 更新 ' + d.updated;
    const sel = $('#simLaneSel');
    if (sel && d.catalog && sel.options.length !== d.catalog.length + 1) {
      const cur = sel.value || 'all';
      sel.innerHTML = '<option value="all">全部赛道</option>' +
        d.catalog.map((l) => '<option value="' + escHtml(l.key) + '">' + escHtml(l.label) + '</option>').join('');
      sel.value = Array.prototype.some.call(sel.options, (o) => o.value === cur) ? cur : 'all';
    }
  }

  async function loadSim(silent) {
    const s = state.sim;
    if (s.loading) { s.again = true; return; }
    s.loading = true;
    try {
      const d = await api({ action: 'sim' });
      s.data = d;
      renderSim(d);
    } catch (e) {
      if (!silent) {
        const st = $('#simStatus');
        if (st) {
          st.className = 'fp-status is-err';
          st.innerHTML = '<i class="dot"></i><span></span>';
          st.lastElementChild.textContent = '模拟数据加载失败';
        }
      }
    } finally {
      s.loading = false;
      if (s.again) {
        s.again = false;
        loadSim(silent);
      }
    }
  }

  /* ---- 模拟投注历史弹框 ---- */
  function simHistHead(tab) {
    if (tab === 'bets') {
      return '<thead><tr><th>期号</th><th>时间</th><th>赛道</th><th>阶段</th><th>投注</th><th>积分</th><th>赔率</th>' +
        '<th>开奖</th><th>实际</th><th>结果</th><th>盈亏</th><th>余额</th></tr></thead>';
    }
    return '<thead><tr><th>轮次</th><th>赛道</th><th>开始</th><th>结束</th><th>积分起→止</th><th>盈亏</th>' +
      '<th>峰值</th><th>回撤</th><th>注数</th><th>结束原因</th><th>操作</th></tr></thead>';
  }

  function simHistSessionRow(r) {
    const cls = r.profit > 0 ? 'is-up' : r.profit < 0 ? 'is-down' : '';
    const end = r.status === 'active'
      ? (r.kind === 'monitor'
        ? '<span class="sim-res ' + (r.phase === 'bet' ? 'is-run' : 'is-watch') + '">' + escHtml(r.phaseName || '监测中') + '</span>'
        : '<span class="sim-res is-run">进行中</span>')
      : '<span class="sim-res is-end">' + escHtml(r.endName || '已结束') + '</span>';
    const sessName = r.laneName + (r.seq ? ' 第 ' + r.seq + ' 轮' : '');
    return '<tr>' +
      '<td class="sim-c-issue">第 ' + r.seq + ' 轮</td>' +
      '<td class="sim-c-lane">' + escHtml(r.laneName) + '</td>' +
      '<td>' + escHtml(r.startedAt || '—') + '</td>' +
      '<td>' + escHtml(r.endedAt || '—') + '</td>' +
      '<td class="sim-c-num">' + fmtInt(r.startPoints) + ' → ' + fmtInt(r.balance) + '</td>' +
      '<td class="' + cls + '">' + simSigned(r.profit) + '</td>' +
      '<td class="' + cls + '">' + simSigned(r.peakProfit) + '</td>' +
      '<td>' + (r.maxDrawdown ? '-' + fmtInt(r.maxDrawdown) : '0') + '</td>' +
      '<td>' + r.rounds + ' 注 <i class="sim-dim">(' + r.wins + ' 中' + (r.pushes ? ' ' + r.pushes + ' 回' : '') + ')</i></td>' +
      '<td>' + end + '</td>' +
      '<td><button type="button" class="sim-sess-link" data-id="' + r.id + '" data-name="' + escHtml(sessName) + '" data-seq="' + r.seq + '">明细</button></td>' +
    '</tr>';
  }

  function simHistBetRow(r) {
    const cls = r.profit > 0 ? 'is-up' : r.profit < 0 ? 'is-down' : '';
    const phase = Number(r.stake) === 0
      ? '<span class="sim-dim">观察</span>'
      : (r.phase === 'monitor' ? '<span class="sim-dim">监测</span>' : '真注');
    const src = r.srcPick && r.srcPick !== r.pick ? '<i class="sim-dim"> 源 ' + escHtml(r.srcPick) + '</i>' : '';
    return '<tr>' +
      '<td class="sim-c-issue">' + escHtml(r.issue) + '</td>' +
      '<td>' + escHtml(r.at || '—') + '</td>' +
      '<td class="sim-c-lane">' + escHtml(r.laneName) + '</td>' +
      '<td>' + phase + '</td>' +
      '<td><span class="sl-pick' + (r.market === 'dg' ? ' is-pair' : ' is-one') + '">' + simPickHtml(r.pick, r.market === 'dg') + '</span>' + src + '</td>' +
      '<td>' + fmtInt(r.stake) + '</td>' +
      '<td>' + simOddsText(r) + '</td>' +
      '<td>' + (r.sum == null ? '—' : r.sum) + '</td>' +
      '<td>' + escHtml(r.actual || '—') + '</td>' +
      '<td>' + simBetResult(r) + '</td>' +
      '<td class="' + cls + '">' + (r.profit == null ? '—' : simSigned(r.profit)) + '</td>' +
      '<td>' + (r.balanceAfter == null ? '—' : fmtInt(r.balanceAfter)) + '</td>' +
    '</tr>';
  }

  function renderSimHistory() {
    const h = state.sim.history;
    const table = $('#simHistTable');
    if (!table) return;
    $$('#simTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === h.tab));
    const isBets = h.tab === 'bets';
    const cols = isBets ? 12 : 11;
    const kindSel = $('#simKindSel');
    if (kindSel && kindSel.value !== h.kind) kindSel.value = h.kind;
    const laneSel = $('#simLaneSel');
    if (laneSel) {
      if (h.lane.indexOf('mon_') === 0 && !Array.prototype.some.call(laneSel.options, (o) => o.value === h.lane)) {
        laneSel.insertAdjacentHTML('beforeend', '<option value="' + escHtml(h.lane) + '">' + escHtml(h.laneLabel ? '监测 · ' + h.laneLabel : '监测赛道') + '</option>');
      }
      if (laneSel.value !== h.lane) laneSel.value = h.lane;
    }
    const resSel = $('#simResultSel');
    if (resSel) {
      resSel.disabled = !isBets;
      if (resSel.value !== h.result) resSel.value = h.result;
    }
    const statusSel = $('#simStatusSel');
    if (statusSel) {
      statusSel.disabled = isBets;
      if (statusSel.value !== h.status) statusSel.value = h.status;
    }
    const chip = $('#simSessChip');
    if (chip) {
      const on = isBets && h.session > 0;
      chip.hidden = !on;
      if (on) $('#simSessChipLabel').textContent = h.sessionName + ' 的注单';
    }
    $('#simHistoryNote').textContent = isBets
      ? '投注明细按结算倒序（待结算置顶）：观察 = 监测期 0 注额记录；双组和值 13/14 = 中的单边退还半注、未中单边扣半注（双边未中扣全注）；单双/大小 13/14 命中按 1.6 赔付；回本筛选 = 历史全额退还注单。不做事后补录。'
      : '会话记录：同一赛道每轮会话一行（含已结束轮），同名多行是不同轮次；点行尾「明细」直接看该会话的注单。';
    const simTitle = $('#simTitle');
    if (simTitle) {
      simTitle.textContent = isBets && h.lane.indexOf('mon_') === 0
        ? (h.laneLabel ? '监测 · ' + h.laneLabel : '算法监测') + ' · 下注记录'
        : (isBets && h.kind === 'monitor') ? '算法监测 · 下注记录' : '模拟投注记录';
    }
    $('#simHistCount').textContent = h.error
      ? '加载失败'
      : (h.total ? '已加载 ' + h.rows.length + ' / ' + h.total + ' 条' : '暂无记录');
    let body;
    if (h.loading && !h.rows.length) {
      body = '<tbody><tr><td colspan="' + cols + '" class="sim-empty">正在读取记录…</td></tr></tbody>';
    } else if (h.error) {
      body = '<tbody><tr><td colspan="' + cols + '" class="sim-empty">加载失败：' + escHtml(h.error) + '</td></tr></tbody>';
    } else if (!h.rows.length) {
      body = '<tbody><tr><td colspan="' + cols + '" class="sim-empty">' +
        (isBets ? '暂无投注记录，首注落定后自动累积' : '暂无会话记录，赛道开赛后自动生成') + '</td></tr></tbody>';
    } else {
      body = '<tbody>' + h.rows.map(isBets ? simHistBetRow : simHistSessionRow).join('') + '</tbody>';
    }
    table.innerHTML = simHistHead(h.tab) + body;
    const more = $('#simHistMore');
    const done = h.rows.length >= h.total;
    more.disabled = h.loading || done;
    more.textContent = done ? '已全部加载' : (h.loading ? '加载中…' : '加载更多');
  }

  async function loadSimHistory(reset) {
    const h = state.sim.history;
    if (h.loading) return;
    if (reset) { h.page = 0; h.total = 0; h.rows = []; }
    h.error = '';
    h.loading = true;
    renderSimHistory();
    try {
      const isBets = h.tab === 'bets';
      const action = isBets ? 'sim/history' : 'sim/sessions';
      const params = { action, lane: h.lane, kind: h.kind, page: h.page + 1, limit: 20 };
      if (isBets) params.result = h.result;
      if (isBets && h.session > 0) params.session = h.session;
      if (!isBets) params.status = h.status;
      const d = await api(params);
      h.page = d.page || (h.page + 1);
      h.total = d.total || 0;
      h.rows = reset ? (d.rows || []) : h.rows.concat(d.rows || []);
    } catch (e) {
      h.error = e.message;
    } finally {
      h.loading = false;
      renderSimHistory();
    }
  }

  function openSimHistory(tab, preset) {
    const m = $('#simModal');
    if (!m) return;
    const h = state.sim.history;
    if (tab) h.tab = tab;
    if (preset) {
      if (preset.kind !== undefined) h.kind = preset.kind;
      if (preset.lane !== undefined) h.lane = preset.lane;
      if (preset.laneLabel !== undefined) h.laneLabel = preset.laneLabel;
      if (preset.result !== undefined) h.result = preset.result;
      if (preset.session !== undefined) { h.session = preset.session; h.sessionName = ''; h.sessionSeq = 0; }
    }
    h.page = 0; h.total = 0; h.rows = []; h.error = '';
    m.hidden = false;
    m.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-modal-open');
    requestAnimationFrame(() => m.classList.add('show'));
    setTimeout(() => m.classList.add('show'), 40);
    renderSimHistory();
    loadSimHistory(true);
  }

  function closeSimHistory() {
    const m = $('#simModal');
    if (!m) return;
    m.classList.remove('show');
    m.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('is-modal-open');
    state.sim.history.open = false;
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 220);
  }

  /* ---- 新建算法监测弹框 ---- */
  function findCatalogItem(cat, key) {
    if (!cat || !cat.groups) return null;
    for (const g of cat.groups) {
      const it = (g.items || []).find((x) => x.key === key);
      if (it) return it;
    }
    return null;
  }

  /** 搜索过滤后的目录项（全选/清空与渲染共用同一口径） */
  function monFilteredItems(cat, q) {
    const out = [];
    if (!cat || !cat.groups) return out;
    cat.groups.forEach((g) => {
      (g.items || []).forEach((it) => {
        if (!q ||
          String(it.label).toLowerCase().indexOf(q) >= 0 ||
          String(it.sub || '').toLowerCase().indexOf(q) >= 0 ||
          String(it.key).toLowerCase().indexOf(q) >= 0) out.push(it);
      });
    });
    return out;
  }

  function renderMonGroups() {
    const box = $('#simMonGroups');
    if (!box) return;
    const mon = state.sim.mon;
    if (mon.loading && !mon.catalog) {
      box.innerHTML = '<div class="sim-empty">正在读取算法目录…</div>';
      return;
    }
    if (mon.error && !mon.catalog) {
      box.innerHTML = '<div class="sim-empty">目录加载失败：' + escHtml(mon.error) + '</div>';
      return;
    }
    const cat = mon.catalog;
    if (!cat || !cat.groups || !cat.groups.length) {
      box.innerHTML = '<div class="sim-empty">算法目录为空</div>';
      return;
    }
    const q = mon.q.trim().toLowerCase();
    let html = '';
    let shown = 0;
    cat.groups.forEach((g) => {
      const items = (g.items || []).filter((it) => !q ||
        String(it.label).toLowerCase().indexOf(q) >= 0 ||
        String(it.sub || '').toLowerCase().indexOf(q) >= 0 ||
        String(it.key).toLowerCase().indexOf(q) >= 0);
      if (!items.length) return;
      shown += items.length;
      html += '<div class="smg-group">' +
        '<div class="smg-head">' + escHtml(g.name) + '<i>' + items.length + '</i></div>' +
        '<div class="smg-items">' + items.map((it) =>
          '<button type="button" class="smg-item' + (mon.picked[it.key] ? ' active' : '') + '" data-key="' + escHtml(it.key) + '" title="' + escHtml(it.sub || '') + '">' +
            '<b>' + escHtml(it.label) + '</b><i>' + escHtml(SIM_MKT[it.market] || it.market) + '</i>' +
          '</button>').join('') +
        '</div></div>';
    });
    box.innerHTML = shown ? html : '<div class="sim-empty">没有匹配「' + escHtml(mon.q) + '」的算法源</div>';
  }

  function renderMonForm() {
    const mon = state.sim.mon;
    const sel = $('#simMonSelected');
    const btn = $('#simMonCreate');
    const keys = Object.keys(mon.picked).filter((k) => findCatalogItem(mon.catalog, k));
    if (sel) {
      if (keys.length) {
        const names = keys.slice(0, 3).map((k) => {
          const it = findCatalogItem(mon.catalog, k);
          return it ? it.label : k;
        });
        sel.innerHTML = '<b>已选 ' + keys.length + ' 个算法源</b><span class="sl-dim">' +
          escHtml(names.join('、') + (keys.length > 3 ? ' 等' : '')) + '</span>';
      } else {
        sel.innerHTML = '<span class="sl-wait">在左侧点选算法源（可多选，一键开启多个监测）</span>';
      }
    }
    if (btn) {
      btn.disabled = !keys.length || mon.creating;
      btn.textContent = mon.creating ? '创建中…' : (keys.length > 1 ? '开启 ' + keys.length + ' 个监测' : '开启监测');
    }
  }

  async function loadMonCatalog() {
    const mon = state.sim.mon;
    if (mon.loading) return;
    mon.loading = true;
    mon.error = '';
    renderMonGroups();
    try {
      mon.catalog = await api({ action: 'sim/catalog' });
    } catch (e) {
      mon.error = e.message;
    } finally {
      mon.loading = false;
      renderMonGroups();
    }
  }

  function openMonModal() {
    const m = $('#simMonModal');
    if (!m) return;
    const mon = state.sim.mon;
    mon.open = true;
    mon.picked = {};
    mon.q = '';
    const search = $('#simMonSearch');
    if (search) search.value = '';
    const c = state.sim.data && state.sim.data.config;
    const mc = (c && c.monitor) || {};
    const trig = $('#simMonTrigger');
    if (trig) trig.value = mc.trigger || 3;
    const dir = $('#simMonDirection');
    if (dir) dir.value = mc.direction || 'follow';
    const mode = $('#simMonMode');
    if (mode) mode.value = mc.stakeMode || 'loss';
    syncMonDirectionUI();
    renderMonForm();
    m.hidden = false;
    m.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-modal-open');
    requestAnimationFrame(() => m.classList.add('show'));
    setTimeout(() => m.classList.add('show'), 40);
    if (!mon.catalog) loadMonCatalog();
    else renderMonGroups();
  }

  function closeMonModal() {
    const m = $('#simMonModal');
    if (!m) return;
    m.classList.remove('show');
    m.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('is-modal-open');
    state.sim.mon.open = false;
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 220);
  }

  /** 中跟错反每期真注，无连错触发期 → 隐藏触发期数字段 */
  function syncMonDirectionUI() {
    const dir = $('#simMonDirection');
    const wrap = $('#simMonTriggerWrap');
    if (wrap) wrap.hidden = (dir && dir.value) === 'adaptive';
    const hint = $('#simMonHint');
    if (hint) {
      hint.textContent = (dir && dir.value) === 'adaptive'
        ? '中跟错反：每期都真注。上期源预测中→下期跟投同源方向；上期源预测错→下期反买翻转方向。首注跟投；双组 13/14 回本按未中→反。'
        : '跟投/反买：监测期 0 注额记录源预测对错，连错达到期数后下一期开始真注，中奖即停并回到监测。双组反买自动取补集两格。止盈 / 止损 / 轮数上限后自动开新一轮（手动停止不续）。';
    }
  }

  async function createMonitorSession() {
    const mon = state.sim.mon;
    if (mon.creating) return;
    const keys = Object.keys(mon.picked).filter((k) => findCatalogItem(mon.catalog, k));
    if (!keys.length) return;
    const trigEl = $('#simMonTrigger');
    const dirEl = $('#simMonDirection');
    const modeEl = $('#simMonMode');
    const triggerN = Math.max(1, Math.min(50, parseInt(trigEl && trigEl.value, 10) || 3));
    const direction = (dirEl && dirEl.value) || 'follow';
    const stakeMode = (modeEl && modeEl.value) || 'loss';
    mon.creating = true;
    renderMonForm();
    try {
      const d = await api({ action: 'sim/monitor' }, {
        body: { sources: keys, triggerN, direction, stakeMode },
      });
      const r = (d && d.result) || {};
      const created = (r.created || []).length;
      const skipped = (r.skipped || []).length;
      if (created) {
        toast('已开启 ' + created + ' 个监测' + (skipped ? '，跳过 ' + skipped + ' 个（已在监测中或无效源）' : ''));
        closeMonModal();
        loadSim(true);
      } else {
        toast(skipped ? '所选算法均已在监测中或无效' : '无有效算法源', 'error');
      }
    } catch (e) {
      toast(e.message || '创建监测失败', 'error');
    } finally {
      mon.creating = false;
      renderMonForm();
    }
  }

  async function stopMonitorSession(id) {
    try {
      const d = await api({ action: 'sim/monitor/stop' }, { body: { id } });
      toast(d.msg || '监测已停止');
      state.sim.checked = (state.sim.checked || []).filter((x) => x !== Number(id));
      loadSim(true);
    } catch (e) {
      toast(e.message || '停止监测失败', 'error');
    }
  }

  /** 批量停止所选监测（ids 数组），完成后清空勾选 */
  async function stopMonitorSessions(ids) {
    if (!ids || !ids.length) return;
    try {
      const d = await api({ action: 'sim/monitor/stop' }, { body: { ids } });
      toast(d.msg || '监测已停止');
      state.sim.checked = [];
      loadSim(true);
    } catch (e) {
      toast(e.message || '停止监测失败', 'error');
    }
  }

  /* ---------------- 新一期开奖弹框 ---------------- */
  function showDrawModal(latest) {
    if (!latest || !latest.num) return;
    const m = $('#drawModal');
    if (!m) return;
    $('#drawModalSub').textContent = 'NEW DRAW · 第 ' + latest.issue + ' 期';
    $('#dmIssue').textContent = '第 ' + latest.issue + ' 期';
    $('#dmTime').textContent = clipTime(latest.time, true);
    const balls = $$('#dmBalls .ball');
    latest.num.forEach((n, i) => { if (balls[i]) balls[i].textContent = n; });
    $('#dmSum').textContent = latest.sum;
    $('#dmSumSub').textContent = (latest.big ? '大区（14-27）' : '小区（0-13）') + ' · 尾数 ' + latest.tail;
    $('#dmTags').innerHTML =
      '<span class="tag ' + (latest.big ? 'tag-big' : 'tag-small') + '">' + (latest.big ? '大' : '小') + '</span>' +
      '<span class="tag ' + (latest.odd ? 'tag-odd' : 'tag-even') + '">' + (latest.odd ? '单' : '双') + '</span>';

    m.hidden = false;
    m.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-modal-open');
    requestAnimationFrame(() => m.classList.add('show'));
    setTimeout(() => { if (!m.hidden) m.classList.add('show'); }, 30);

    const rev = $('#drawModalReveal');
    if (rev) rev.hidden = !state.scratch.enabled;
    const layer = $('#drawModalScratch');
    if (state.scratch.modalLayer) { state.scratch.modalLayer.destroy(); state.scratch.modalLayer = null; }
    if (state.scratch.enabled && layer) {
      layer.hidden = false;
      requestAnimationFrame(() => {
        if (!m.hidden) state.scratch.modalLayer = scratchSetup(layer, '刮开本期开奖号码');
      });
    } else if (layer) {
      layer.hidden = true;
    }
  }

  function closeDrawModal() {
    const m = $('#drawModal');
    if (!m) return;
    m.classList.remove('show');
    m.setAttribute('aria-hidden', 'true');
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 220);
    if (state.scratch.modalLayer) { state.scratch.modalLayer.destroy(); state.scratch.modalLayer = null; }
    const others = $$('.pred-modal-mask').some((x) => x !== m && !x.hidden && x.classList.contains('show'));
    if (!others) document.body.classList.remove('is-modal-open');
  }

  /* ---------------- 账号入口 ---------------- */
  async function loadUser() {
    try {
      const d = await fetch('/api/auth/me', { cache: 'no-store' }).then((r) => r.json());
      if (!d || !d.user) {
        location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search);
        return;
      }
      state.user = d.user;
      const name = d.user.username || '账号';
      if ($('#userAva')) $('#userAva').textContent = name.slice(0, 1).toUpperCase();
      if ($('#userName')) $('#userName').textContent = name;
      if ($('#userPopName')) $('#userPopName').textContent = name;
      if ($('#userPopRole')) $('#userPopRole').textContent = (d.user.role === 'admin' ? '管理员' : '普通用户') + ' · ID ' + d.user.id;
      if ($('#userAdmin')) $('#userAdmin').hidden = d.user.role !== 'admin';
      if (state.rhythm.history.open) renderRhythmHistory();
    } catch (e) { /* 页面守卫已处理，静默 */ }
  }

  function toggleUserPop(force) {
    const pop = $('#userPop'), btn = $('#userBtn'), menu = $('#userMenu');
    if (!pop) return;
    const show = force != null ? !!force : pop.hidden;
    pop.hidden = !show;
    if (btn) btn.setAttribute('aria-expanded', show ? 'true' : 'false');
    if (menu) menu.classList.toggle('open', show);
  }

  /* ---------------- 轮询 / 新期检测 ---------------- */
  async function pollLive() {
    if (state.busy) return;
    state.busy = true;
    try {
      const live = await api({ action: 'live' });
      if (live.serverTs) state.offset = live.serverTs - Date.now();
      if (live.market) applyMarket(live.market);
      if (live.nextTime) state.target = parseSiteTime(live.nextTime);
      state.interval = calcInterval({ next: live.nextTime, time: live.issueTime });
      if (live.todayCount !== undefined && $('#todayCount')) $('#todayCount').textContent = live.todayCount + ' 期';
      if (live.total !== undefined) $('#totalCount').textContent = fmtInt(live.total);

      const newIssue = live.latestIssue && state.lastIssue && String(live.latestIssue) !== String(state.lastIssue);
      if (newIssue) {
        state.lastIssue = String(live.latestIssue);
        await loadOverview(true);
        showDrawModal(live.latest || (state.overview && state.overview.latest));
        await loadHistory(1, { flash: true });
        loadFormulas(false);
        loadSim(true);
        setTimeout(() => loadFormulas(false), 9000);
      } else if (live.latestIssue) {
        state.lastIssue = String(live.latestIssue);
      }
      tickCountdown();
      if (live.latestIssue && $('#cdIssue')) {
        $('#cdIssue').textContent = '#' + live.latestIssue;
      }
      if (live.issueTime && $('#cdTime')) $('#cdTime').textContent = clipTime(live.issueTime, false);
      if (live.nextissue && !(state.market && state.market.closed)) $('#nextIssue').textContent = '第 ' + live.nextissue + ' 期';
    } catch (e) {
      // 静默失败：网络抖动时不打扰，下个周期重试
    } finally {
      state.busy = false;
    }
  }

  function schedulePoll() {
    clearInterval(state.pollTimer);
    clearInterval(state.formula.timer);
    clearInterval(state.sim.timer);
    if (state.auto) {
      state.pollTimer = setInterval(() => {
        if (document.hidden) return;
        pollLive();
      }, 5000);
      state.formula.timer = setInterval(() => {
        if (document.hidden) return;
        loadFormulas(false);
      }, 30000);
      state.sim.timer = setInterval(() => {
        if (document.hidden) return;
        loadSim(true);
      }, 30000);
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    // 每秒倒计时
    state.tickTimer = setInterval(() => {
      state.offset += 0; // 本地时钟漂移忽略
      tickCountdown();
      const t = new Date(serverNow());
      $('#clock').textContent = pad2(t.getHours()) + ':' + pad2(t.getMinutes()) + ':' + pad2(t.getSeconds());
    }, 1000);

    $('#autoToggle').addEventListener('change', function () {
      state.auto = this.checked;
      schedulePoll();
      toast(state.auto ? '已开启自动刷新（5 秒）' : '已暂停自动刷新');
      if (state.auto) pollLive();
    });

    // 账号菜单
    const userBtn = $('#userBtn');
    if (userBtn) {
      userBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleUserPop();
      });
    }
    const userLogout = $('#userLogout');
    if (userLogout) {
      userLogout.addEventListener('click', async function () {
        try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
        location.href = '/login.html';
      });
    }
    document.addEventListener('click', function (e) {
      const menu = $('#userMenu');
      if (menu && !menu.contains(e.target)) toggleUserPop(false);
    });

    $('#btnRefresh').addEventListener('click', async function () {
      const btn = this;
      btn.classList.add('busy');
      progress(true);
      try {
        const r = await api({ action: 'sync' });
        await loadOverview(true);
        await loadHistory(1);
        await loadFormulas(true);
        // 重新校准倒计时目标
        const info = state.overview.meta.latestInfo || {};
        state.target = parseSiteTime(info.next);
        toast('同步完成：新增 ' + r.added + ' 条，共 ' + fmtInt(r.total) + ' 条');
      } catch (e) {
        toast('同步失败：' + e.message, 'error');
      } finally {
        btn.classList.remove('busy');
        progress(false);
      }
    });

    // 筛选
    let debTimer = null;
    const syncExportLink = () => {
      const h = state.hist;
      const a = $('.table-tools a[download]');
      if (a) a.href = API + '/export?q=' + encodeURIComponent(h.q) + '&size=' + h.size + '&parity=' + h.parity;
    };
    $('#filterIssue').addEventListener('input', function () {
      const v = this.value.trim();
      clearTimeout(debTimer);
      debTimer = setTimeout(() => {
        state.hist.q = v;
        syncExportLink();
        loadHistory(1);
      }, 320);
    });
    $('#filterSize').addEventListener('change', function () {
      state.hist.size = this.value;
      syncExportLink();
      loadHistory(1);
    });
    $('#filterParity').addEventListener('change', function () {
      state.hist.parity = this.value;
      syncExportLink();
      loadHistory(1);
    });

    // 分页
    $('#pager').addEventListener('click', function (e) {
      const el = e.target.closest('.pg');
      if (!el || el.classList.contains('disabled') || el.classList.contains('gap')) return;
      const p = parseInt(el.dataset.page, 10);
      if (p && p !== state.hist.page) loadHistory(p, { scroll: true });
    });

    // 窗口缩放 / 标签页切换
    let rz = null;
    window.addEventListener('resize', function () {
      clearTimeout(rz);
      rz = setTimeout(() => {
        Object.keys(state.charts).forEach((k) => {
          const ch = state.charts[k];
          if (ch && ch.getDom() && ch.getDom().offsetParent !== null) ch.resize();
        });
      }, 160);
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.auto) {
        pollLive();
        loadFormulas(false);
      }
    });

    // 预测记录弹框
    const logBtn = $('#fpLogBtn');
    if (logBtn) logBtn.addEventListener('click', () => openPredModal());
    const biOpenBtn = $('#biOpenBtn');
    if (biOpenBtn) biOpenBtn.addEventListener('click', () => openPredModal('bi'));
    const bpGenBtn = $('#bpGen');
    if (bpGenBtn) bpGenBtn.addEventListener('click', () => generateProjection(state.builtin.projHorizon));
    const bpHZ = $('#bpHorizon');
    if (bpHZ) bpHZ.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-h]');
      if (!btn) return;
      const h = Number(btn.dataset.h) || 8;
      state.builtin.projHorizon = h;
      state.builtin.projRunId = null;
      renderProjection();
      const p = state.builtin.data && state.builtin.data.projection;
      const exist = p && (p.runs || []).find((r) => r.baseIssue === p.baseIssue && r.horizon === h);
      if (!exist && p && p.ready > 0) generateProjection(h);
    });
    const bpRunsEl = $('#bpRuns');
    if (bpRunsEl) bpRunsEl.addEventListener('click', (e) => {
      const chip = e.target.closest('.bp-run');
      if (!chip) return;
      state.builtin.projRunId = Number(chip.dataset.id);
      state.builtin.projHorizon = Number(chip.dataset.h) || state.builtin.projHorizon;
      renderProjection();
    });
    $('#predClose').addEventListener('click', closePredModal);
    $('#predRefresh').addEventListener('click', () => {
      if (state.pred.market === 'bi') loadBuiltin();
      else loadPredictions();
    });
    $('#predCopy').addEventListener('click', copyRecentPredictions);
    $('#predModal').addEventListener('click', function (e) {
      if (e.target === e.currentTarget) closePredModal();
    });
    $('#predTabs').addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-mkt]');
      if (!btn) return;
      state.pred.market = btn.dataset.mkt;
      if (state.pred.market === 'bi') { renderPredictions(); return; }
      if (!state.pred.data) loadPredictions();
      else renderPredictions();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      toggleUserPop(false);
      if (!$('#predModal').hidden) closePredModal();
      if (!$('#trendModal').hidden) closeTrendModal();
      const fusionModalEsc = $('#fusionModal');
      if (fusionModalEsc && !fusionModalEsc.hidden) { closeFusionModal(); return; }
      const rhythmModal = $('#rhythmModal');
      if (rhythmModal && !rhythmModal.hidden) closeRhythmModal();
      const simMonEsc = $('#simMonModal');
      if (simMonEsc && !simMonEsc.hidden) { closeMonModal(); return; }
      const simModalEl = $('#simModal');
      if (simModalEl && !simModalEl.hidden) closeSimHistory();
      const drawModalEsc = $('#drawModal');
      if (drawModalEsc && !drawModalEsc.hidden) closeDrawModal();
    });

    // 对错趋势比对弹框
    const trendBtn = $('#fpTrendBtn');
    if (trendBtn) trendBtn.addEventListener('click', openTrendModal);
    $('#trendClose').addEventListener('click', closeTrendModal);
    $('#trendRefresh').addEventListener('click', () => loadTrends());
    $('#trendModal').addEventListener('click', function (e) {
      if (e.target === e.currentTarget) closeTrendModal();
    });
    $('#trendTabs').addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-mkt]');
      if (!btn || state.trend.market === btn.dataset.mkt) return;
      state.trend.market = btn.dataset.mkt;
      state.trend.sel = [];
      loadTrends();
    });
    $('#trendRange').addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-range]');
      if (!btn) return;
      const range = Number(btn.dataset.range) || 30;
      if (state.trend.range === range) return;
      state.trend.range = range;
      loadTrends();
    });
    $('#trendTable').addEventListener('click', function (e) {
      const nameCell = e.target.closest('td.tt-name');
      if (!nameCell) return;
      const tr = nameCell.closest('tr[data-id]');
      if (tr) selectTrendRow(tr.dataset.id);
    });

    // 算法规律分析弹框
    const rhythmBtn = $('#rhythmBtn');
    if (rhythmBtn) rhythmBtn.addEventListener('click', () => openRhythmModal(state.formula.market));
    $('#rhythmClose').addEventListener('click', closeRhythmModal);
    $('#rhythmRefresh').addEventListener('click', () => loadRhythm());
    const rhythmShadowBtn = $('#rhythmShadowBtn');
    if (rhythmShadowBtn) rhythmShadowBtn.addEventListener('click', () => {
      const r = state.rhythm;
      setShadowOpen(r.shadowOpen && !r.shadowHist.open ? false : true);
    });
    $('#rhythmModal').addEventListener('click', function (e) {
      if (e.target === e.currentTarget) closeRhythmModal();
    });
    $('#rhythmTabs').addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-mkt]');
      if (!btn || state.rhythm.market === btn.dataset.mkt) return;
      state.rhythm.market = btn.dataset.mkt;
      if (state.rhythm.schemeHist.open && btn.dataset.mkt === 'combo') {
        setSchemeHistory(false);
        return;
      }
      renderRhythm();
      if (state.rhythm.history.open) loadRhythmHistory(true);
      if (state.rhythm.schemeHist.open) loadSchemeHistory(true);
    });
    const rhythmTableEl = $('#rhythmTable');
    if (rhythmTableEl) rhythmTableEl.addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-sort]');
      if (!btn) return;
      const key = btn.dataset.sort;
      const sort = state.rhythm.sort;
      if (sort.key === key) sort.dir = sort.dir === 'desc' ? 'asc' : 'desc';
      else { sort.key = key; sort.dir = 'desc'; }
      const d = state.rhythm.data;
      const mk = d && d.markets && d.markets[state.rhythm.market];
      if (d && mk) renderRhythmTable(d, mk);
    });
    const rlMoreBtn = $('#rlMoreBtn');
    if (rlMoreBtn) rlMoreBtn.addEventListener('click', () => setRhythmHistory(true));
    const rlCardsBtn = $('#rlCardsBtn');
    if (rlCardsBtn) rlCardsBtn.addEventListener('click', () => setSchemeHistory(true));
    const scBack = $('#scHistoryBack');
    if (scBack) scBack.addEventListener('click', () => setSchemeHistory(false));
    const scMore = $('#scHistoryMore');
    if (scMore) scMore.addEventListener('click', () => loadSchemeHistory(false));
    const scClear = $('#scHistoryClear');
    if (scClear) scClear.addEventListener('click', clearSchemeHistory);
    const fpSchemeLogBtn = $('#fpSchemeLogBtn');
    if (fpSchemeLogBtn) fpSchemeLogBtn.addEventListener('click', () => {
      openRhythmModal(state.formula.market);
      setSchemeHistory(true);
    });
    const rhBack = $('#rhHistoryBack');
    if (rhBack) rhBack.addEventListener('click', () => setRhythmHistory(false));
    const rhMore = $('#rhHistoryMore');
    if (rhMore) rhMore.addEventListener('click', () => loadRhythmHistory(false));
    const rhClear = $('#rhHistoryClear');
    if (rhClear) rhClear.addEventListener('click', clearRhythmHistory);
    const shadowLabEl = $('#shadowLab');
    if (shadowLabEl) shadowLabEl.addEventListener('click', function (e) {
      const tab = e.target.closest('.algo-tab');
      if (tab) {
        state.rhythm.algoMkt = tab.dataset.mkt || 'all';
        renderAlgoLab(state.rhythm.data || {});
        return;
      }
      const sortBtn = e.target.closest('.algo-sort-btn');
      if (sortBtn) {
        state.rhythm.algoSort = sortBtn.dataset.sort || 'rate';
        renderAlgoLab(state.rhythm.data || {});
        return;
      }
      const btn = e.target.closest('.sh-more');
      if (!btn) return;
      setShadowHistory(true, btn.dataset.track);
    });
    const shBack = $('#shHistoryBack');
    if (shBack) shBack.addEventListener('click', () => setShadowHistory(false));
    const shadowBack = $('#shBack');
    if (shadowBack) shadowBack.addEventListener('click', () => setShadowOpen(false));
    const shMore = $('#shHistoryMore');
    if (shMore) shMore.addEventListener('click', () => loadShadowHistory(false));
    const shClear = $('#shHistoryClear');
    if (shClear) shClear.addEventListener('click', clearShadowHistory);

    // 全源融合推荐弹框
    const fuOpenBtn = $('#rhythmFusionBtn');
    if (fuOpenBtn) fuOpenBtn.addEventListener('click', openFusionModal);
    const shFusionBtn = $('#shFusionBtn');
    if (shFusionBtn) shFusionBtn.addEventListener('click', openFusionModal);
    const fuCloseBtn = $('#fuClose');
    if (fuCloseBtn) fuCloseBtn.addEventListener('click', closeFusionModal);
    const fuRefreshBtn = $('#fuRefresh');
    if (fuRefreshBtn) fuRefreshBtn.addEventListener('click', () => loadFusion());
    const fuModal = $('#fusionModal');
    if (fuModal) {
      fuModal.addEventListener('click', (e) => { if (e.target === fuModal) closeFusionModal(); });
    }
    const fuHistOpen = $('#fuHistOpen');
    if (fuHistOpen) fuHistOpen.addEventListener('click', () => setFusionHistory(true));
    const fuHistBack = $('#fuHistBack');
    if (fuHistBack) fuHistBack.addEventListener('click', () => setFusionHistory(false));
    const fuHistMore = $('#fuHistMore');
    if (fuHistMore) fuHistMore.addEventListener('click', () => loadFusionHistory(false));
    const fuHistClear = $('#fuHistClear');
    if (fuHistClear) fuHistClear.addEventListener('click', clearFusionHistory);
    const fuHistTabs = $('#fuHistTabs');
    if (fuHistTabs) {
      fuHistTabs.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-result]');
        if (!btn || state.fusion.history.result === btn.dataset.result) return;
        state.fusion.history.result = btn.dataset.result;
        state.fusion.history.page = 0;
        state.fusion.history.total = 0;
        state.fusion.history.rows = [];
        renderFusionHistory();
        loadFusionHistory(true);
      });
    }

    // 模拟投注：历史弹框
    const simHistBtn = $('#simHistoryBtn');
    if (simHistBtn) simHistBtn.addEventListener('click', () => openSimHistory('sessions'));
    // 算法监测区「下注记录」→ 直接打开监测注单（投注明细 + 类型=算法监测）
    const simMonBetsBtn = $('#simMonBetsBtn');
    if (simMonBetsBtn) simMonBetsBtn.addEventListener('click', () => openSimHistory('bets', { kind: 'monitor', lane: 'all', result: 'all', session: 0 }));
    const simCloseBtn = $('#simClose');
    if (simCloseBtn) simCloseBtn.addEventListener('click', closeSimHistory);
    const simModal = $('#simModal');
    if (simModal) {
      simModal.addEventListener('click', (e) => { if (e.target === simModal) closeSimHistory(); });
    }
    const simRefreshBtn = $('#simRefresh');
    if (simRefreshBtn) simRefreshBtn.addEventListener('click', () => {
      loadSim(true);
      loadSimHistory(true);
    });
    const simTabs = $('#simTabs');
    if (simTabs) {
      simTabs.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-tab]');
        if (!btn || state.sim.history.tab === btn.dataset.tab) return;
        state.sim.history.tab = btn.dataset.tab;
        state.sim.history.page = 0;
        state.sim.history.total = 0;
        state.sim.history.rows = [];
        renderSimHistory();
        loadSimHistory(true);
      });
    }
    // 会话行「明细」→ 下钻该会话注单（重置赛道/类型/结果过滤）
    const simHistTable = $('#simHistTable');
    if (simHistTable) {
      simHistTable.addEventListener('click', (e) => {
        const btn = e.target.closest('.sim-sess-link');
        if (!btn) return;
        const h = state.sim.history;
        h.session = parseInt(btn.dataset.id || '0', 10) || 0;
        h.sessionName = btn.dataset.name || '';
        h.sessionSeq = parseInt(btn.dataset.seq || '0', 10) || 0;
        h.tab = 'bets';
        h.lane = 'all'; h.kind = 'all'; h.result = 'all';
        h.page = 0; h.total = 0; h.rows = [];
        renderSimHistory();
        loadSimHistory(true);
      });
    }
    const simSessClear = $('#simSessChipClear');
    if (simSessClear) {
      simSessClear.addEventListener('click', () => {
        const h = state.sim.history;
        h.session = 0; h.sessionName = ''; h.sessionSeq = 0;
        loadSimHistory(true);
      });
    }
    const simLaneSel = $('#simLaneSel');
    if (simLaneSel) {
      simLaneSel.addEventListener('change', () => {
        const h = state.sim.history;
        h.lane = simLaneSel.value || 'all';
        h.laneLabel = '';
        loadSimHistory(true);
      });
    }
    const simHistMore = $('#simHistMore');
    if (simHistMore) simHistMore.addEventListener('click', () => loadSimHistory(false));
    const simKindSel = $('#simKindSel');
    if (simKindSel) simKindSel.addEventListener('change', () => {
      const h = state.sim.history;
      h.kind = simKindSel.value || 'all';
      if (h.kind === 'lane' && h.lane.indexOf('mon_') === 0) { h.lane = 'all'; h.laneLabel = ''; }
      loadSimHistory(true);
    });
    const simResultSel = $('#simResultSel');
    if (simResultSel) simResultSel.addEventListener('change', () => {
      state.sim.history.result = simResultSel.value || 'all';
      loadSimHistory(true);
    });
    const simStatusSel = $('#simStatusSel');
    if (simStatusSel) simStatusSel.addEventListener('change', () => {
      state.sim.history.status = simStatusSel.value || 'all';
      loadSimHistory(true);
    });

    // 模拟投注：监测卡勾选 / 停止 / 记录
    const simMonGrid = $('#simMonGrid');
    if (simMonGrid) simMonGrid.addEventListener('click', (e) => {
      const chk = e.target.closest('[data-mon-check]');
      if (chk) {
        const id = Number(chk.dataset.monCheck) || 0;
        const set = state.sim.checked || (state.sim.checked = []);
        const i = set.indexOf(id);
        if (chk.checked) { if (i < 0) set.push(id); }
        else if (i >= 0) set.splice(i, 1);
        renderSim(state.sim.data);
        return;
      }
      const stopBtn = e.target.closest('[data-mon-stop]');
      if (stopBtn) stopMonitorSession(stopBtn.dataset.monStop);
      const betsBtn = e.target.closest('[data-mon-bets]');
      if (betsBtn) openSimHistory('bets', { lane: betsBtn.dataset.monBets || 'all', laneLabel: betsBtn.dataset.monLabel || '', kind: 'all', result: 'all', session: 0 });
    });

    // 批量选择 / 停止栏
    const simCheckAll = $('#simCheckAll');
    if (simCheckAll) simCheckAll.addEventListener('change', () => {
      const mons = (state.sim.data && state.sim.data.monitors) || [];
      state.sim.checked = simCheckAll.checked ? mons.map((m) => m.id) : [];
      renderSim(state.sim.data);
    });
    const simBatchStop = $('#simBatchStop');
    if (simBatchStop) simBatchStop.addEventListener('click', () => stopMonitorSessions((state.sim.checked || []).slice()));

    // 新建算法监测弹框
    const simMonBtn = $('#simMonBtn');
    if (simMonBtn) simMonBtn.addEventListener('click', openMonModal);
    const simMonClose = $('#simMonClose');
    if (simMonClose) simMonClose.addEventListener('click', closeMonModal);
    const simMonModal = $('#simMonModal');
    if (simMonModal) simMonModal.addEventListener('click', (e) => { if (e.target === simMonModal) closeMonModal(); });
    const simMonSearch = $('#simMonSearch');
    if (simMonSearch) simMonSearch.addEventListener('input', () => {
      state.sim.mon.q = simMonSearch.value || '';
      renderMonGroups();
    });
    const simMonGroups = $('#simMonGroups');
    if (simMonGroups) simMonGroups.addEventListener('click', (e) => {
      const btn = e.target.closest('.smg-item');
      if (!btn) return;
      const mon = state.sim.mon;
      const key = btn.dataset.key;
      if (mon.picked[key]) delete mon.picked[key];
      else mon.picked[key] = true;
      renderMonGroups();
      renderMonForm();
    });
    // 目录全选（按当前搜索过滤后的可见项）/ 清空
    const simMonAll = $('#simMonAll');
    if (simMonAll) simMonAll.addEventListener('click', () => {
      const mon = state.sim.mon;
      monFilteredItems(mon.catalog, mon.q.trim().toLowerCase()).forEach((it) => { mon.picked[it.key] = true; });
      renderMonGroups();
      renderMonForm();
    });
    const simMonNone = $('#simMonNone');
    if (simMonNone) simMonNone.addEventListener('click', () => {
      state.sim.mon.picked = {};
      renderMonGroups();
      renderMonForm();
    });
    const simMonCreate = $('#simMonCreate');
    if (simMonCreate) simMonCreate.addEventListener('click', createMonitorSession);
    const simMonDirection = $('#simMonDirection');
    if (simMonDirection) simMonDirection.addEventListener('change', syncMonDirectionUI);

    // 新一期开奖弹框
    const drawCloseBtn = $('#drawModalClose');
    if (drawCloseBtn) drawCloseBtn.addEventListener('click', closeDrawModal);
    const drawModalEl = $('#drawModal');
    if (drawModalEl) drawModalEl.addEventListener('click', (e) => { if (e.target === drawModalEl) closeDrawModal(); });
    const drawRevealBtn = $('#drawModalReveal');
    if (drawRevealBtn) drawRevealBtn.addEventListener('click', () => {
      if (state.scratch.modalLayer) state.scratch.modalLayer.reveal();
    });

    // 算法方案：手动刷新 / 切换榜单
    $('#fpSync').addEventListener('click', async function () {
      const btn = this;
      if (state.formula.loading) return;
      btn.classList.add('busy');
      const old = btn.textContent;
      btn.textContent = '同步中…';
      try { await loadFormulas(true); } finally {
        btn.textContent = old;
        btn.classList.remove('busy');
      }
    });

    $('#fpTabs').addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-tab]');
      if (!btn || !state.formula.data) return;
      state.formula.tab = btn.dataset.tab;
      const d = state.formula.data;
      const mk = d.markets && d.markets[state.formula.market];
      if (mk) renderFormulaTable(mk, d);
    });

    // 玩法切换（单双 / 大小）：顶部与明细面板联动
    function bindMarketSwitch(id) {
      const box = document.getElementById(id);
      if (!box) return;
      box.addEventListener('click', function (e) {
        const btn = e.target.closest('button[data-market]');
        if (!btn || btn.dataset.market === state.formula.market) return;
        state.formula.market = btn.dataset.market;
        if (state.formula.data) renderFormula(state.formula.data);
      });
    }
    bindMarketSwitch('fpMarket');
    bindMarketSwitch('fpMarket2');
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    bind();
    const mk = new URLSearchParams(location.search).get('market');
    if (mk === 'bs' || mk === 'oe') state.formula.market = mk;
    try {
      await loadUser();
      await loadOverview();
      await loadHistory(1);
      loadFormulas(false);
      loadSim(true);
      pollLive();
      schedulePoll();
    } catch (e) {
      $('#tableBody').innerHTML = '<tr><td colspan="9" class="empty-row">数据加载失败：请确认 Node 服务已启动（npm start），并通过 http://localhost:3000 访问</td></tr>';
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
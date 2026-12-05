/* ============================================================
   52·开奖数据中枢 — 后台管理控制台
   ============================================================ */
(function () {
  'use strict';

  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.prototype.slice.call((el || document).querySelectorAll(s));
  const pad2 = (n) => String(n).padStart(2, '0');

  const TABS = {
    overview: { title: '概览', tag: 'DASHBOARD' },
    users: { title: '用户管理', tag: 'USERS' },
    codes: { title: '授权码', tag: 'INVITE CODES' },
    logs: { title: '预测日志', tag: 'PREDICTION LEDGER' },
    builtin: { title: '内置共识', tag: 'LOCAL MATCHERS' },
    sim: { title: '模拟投注', tag: 'PAPER TRADING' },
    algos: { title: '显示与算法', tag: 'CARDS & ALGORITHMS' },
    mail: { title: '邮件提醒', tag: 'MAIL ALERTS' },
    settings: { title: '平台设置', tag: 'PLATFORM SETTINGS' },
    sync: { title: '数据同步', tag: 'DATA PIPELINE' },
    db: { title: '数据库', tag: 'DATABASE' },
    server: { title: '服务器信息', tag: 'SERVER' },
  };

  const ACTION_LABELS = {
    'auth.login': '登录',
    'auth.logout': '退出登录',
    'auth.setup': '初始化管理员',
    'auth.register': '注册账号',
    'auth.password': '修改密码',
    'settings.update': '修改平台设置',
    'users.create': '创建用户',
    'users.update': '更新用户',
    'users.reset_password': '重置密码',
    'users.delete': '删除用户',
    'codes.create': '生成授权码',
    'codes.update': '更新授权码',
    'codes.delete': '删除授权码',
    'db.backup': '数据库备份',
    'db.vacuum': '数据库压缩',
    'db.prune': '清理开奖数据',
    'sync.recent': '手动同步',
    'sync.backfill': '历史回补',
    'predictions.clear': '清空预测记录',
    'builtin.clear': '清空内置共识记录',
    'predictions.export': '导出预测记录',
    'formulas.refresh': '刷新算法数据',
    'mail.alert': '连错邮件提醒',
    'mail.alert_fail': '连错邮件失败',
    'mail.test': '发送测试邮件',
    'sim.clear': '清空模拟投注数据',
  };

  const state = {
    me: null,
    tab: 'overview',
    market: null,
    offset: 0,
    resumeFired: false,
    ticker: null,
    refreshTimer: null,
    users: { page: 1, limit: 20, q: '', status: 'all', role: 'all' },
    codes: { page: 1, limit: 20, q: '', status: 'all' },
    logs: { page: 1, limit: 25, market: 'all', result: 'all', q: '' },
    rhythmLog: { page: 1, limit: 20 },
    builtin: { page: 1, limit: 20 },
    simAdmin: { lanes: null, stats: null, summary: null, recent: [], sessLane: '' },
    settings: null,
    algos: null,
    syncLog: [],
    prompt: null,
    lastSyncAt: 0,
  };

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  /* ---------------- 基础 ---------------- */
  function toast(msg, type) {
    const stack = $('#toastStack');
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' error' : '');
    el.innerHTML = '<i class="t-dot"></i><span></span>';
    el.lastElementChild.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 3600);
  }

  function fmtDT(ts, withSec) {
    const n = Number(ts) || 0;
    if (!n) return '—';
    const iso = new Date(n + 8 * 3600 * 1000).toISOString();
    return withSec ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 16).replace('T', ' ');
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
    return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function fmtDur(sec) {
    const s = Math.max(0, Math.ceil(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h > 0 ? h + ':' + pad2(m) + ':' + pad2(ss) : pad2(m) + ':' + pad2(ss);
  }

  function fmtUptime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + ' 天 ' + h + ' 小时';
    if (h > 0) return h + ' 小时 ' + m + ' 分';
    return m + ' 分 ' + (s % 60) + ' 秒';
  }

  function clockText(ts) {
    const iso = new Date(ts + 8 * 3600 * 1000).toISOString();
    return iso.slice(5, 10) + ' ' + iso.slice(11, 19);
  }

  function num(n) {
    return (n === null || n === undefined || isNaN(n)) ? '—' : Number(n).toLocaleString('zh-CN');
  }

  async function parseRes(res) {
    if (res.status === 401) {
      location.href = '/login.html?next=' + encodeURIComponent('/admin.html');
      throw new Error('登录已失效');
    }
    let j = null;
    try { j = await res.json(); } catch (e) { /* ignore */ }
    if (res.status === 403) {
      toast((j && j.msg) || '需要管理员权限', 'error');
      setTimeout(() => { location.href = '/'; }, 800);
      throw new Error((j && j.msg) || '需要管理员权限');
    }
    if (!res.ok || !j || j.ok === false) {
      throw new Error((j && j.msg) || ('请求失败（HTTP ' + res.status + '）'));
    }
    return j;
  }

  async function apiGet(action, params) {
    const qs = params ? new URLSearchParams(params).toString() : '';
    const res = await fetch('/api/admin/' + action + (qs ? '?' + qs : ''), { cache: 'no-store' });
    return parseRes(res);
  }

  async function apiPost(action, body) {
    const res = await fetch('/api/admin/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      cache: 'no-store',
    });
    return parseRes(res);
  }

  /* ---------------- 弹框 ---------------- */
  function openModal(id) {
    const m = document.getElementById(id);
    if (!m) return;
    m.hidden = false;
    requestAnimationFrame(() => m.classList.add('show'));
    document.body.style.overflow = 'hidden';
  }

  function closeModal(id) {
    const m = document.getElementById(id);
    if (!m) return;
    m.classList.remove('show');
    document.body.style.overflow = '';
    setTimeout(() => { if (!m.classList.contains('show')) m.hidden = true; }, 200);
    if (id === 'confirmModal' && state.confirmResolve) {
      const r = state.confirmResolve; state.confirmResolve = null; r(false);
    }
    if (id === 'promptModal' && state.promptResolve) {
      const r = state.promptResolve; state.promptResolve = null; r(null);
    }
  }

  function askConfirm(o) {
    o = o || {};
    $('#confirmTitle').textContent = o.title || '确认操作';
    $('#confirmSub').textContent = o.sub || 'CONFIRM';
    $('#confirmMsg').textContent = o.msg || '';
    $('#confirmOk').textContent = o.okText || '确认';
    const wrap = $('#confirmPhraseWrap');
    if (o.word) {
      wrap.hidden = false;
      $('#confirmPhraseWord').textContent = o.word;
      $('#confirmPhrase').value = '';
    } else {
      wrap.hidden = true;
    }
    openModal('confirmModal');
    setTimeout(() => {
      if (o.word) $('#confirmPhrase').focus();
      else $('#confirmOk').focus();
    }, 80);
    return new Promise((resolve) => { state.confirmResolve = resolve; });
  }

  function askPrompt(o) {
    o = o || {};
    $('#promptTitle').textContent = o.title || '输入';
    $('#promptSub').textContent = o.sub || 'INPUT';
    $('#promptLabel').textContent = o.label || '值';
    $('#promptHint').textContent = o.hint || '';
    const input = $('#promptInput');
    input.type = o.type || 'text';
    input.value = o.value || '';
    input.placeholder = o.placeholder || '';
    openModal('promptModal');
    setTimeout(() => input.focus(), 80);
    return new Promise((resolve) => { state.promptResolve = resolve; });
  }

  /* ---------------- 分页 ---------------- */
  function renderPager(el, page, pages, onGo) {
    if (!el) return;
    if (!pages || pages <= 1) { el.innerHTML = '<span class="pg-info">第 1 / 1 页</span>'; return; }
    const parts = [];
    parts.push('<button type="button" class="pg" data-page="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>‹</button>');
    const start = Math.max(1, page - 2);
    const end = Math.min(pages, start + 4);
    if (start > 1) {
      parts.push('<button type="button" class="pg" data-page="1">1</button>');
      if (start > 2) parts.push('<span class="pg gap">…</span>');
    }
    for (let i = start; i <= end; i++) {
      parts.push('<button type="button" class="pg' + (i === page ? ' active' : '') + '" data-page="' + i + '">' + i + '</button>');
    }
    if (end < pages) {
      if (end < pages - 1) parts.push('<span class="pg gap">…</span>');
      parts.push('<button type="button" class="pg" data-page="' + pages + '">' + pages + '</button>');
    }
    parts.push('<button type="button" class="pg" data-page="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>›</button>');
    parts.push('<span class="pg-info">第 ' + page + ' / ' + pages + ' 页</span>');
    el.innerHTML = parts.join('');
    $$('.pg[data-page]', el).forEach((b) => {
      b.addEventListener('click', () => {
        const p = Number(b.dataset.page);
        if (p && p !== page) onGo(p);
      });
    });
  }

  /* ---------------- 市场状态 ---------------- */
  function paintMarket(pref, m) {
    if (!m) return;
    const stateEl = $('#' + pref + 'MarketState');
    const badge = $('#' + pref + 'MarketBadge');
    const card = $('#' + pref + 'MarketCard');
    const startId = pref === 'ov' ? 'ovCloseStart' : 'syncStart';
    const endId = pref === 'ov' ? 'ovCloseEnd' : 'syncEnd';
    const nextId = pref === 'ov' ? 'ovNextClose' : 'syncNext';

    if (stateEl) {
      stateEl.textContent = m.closed ? '休市' : '采集中';
      stateEl.className = 'market-state ' + (m.closed ? 'is-closed' : 'is-open');
    }
    if (badge) {
      badge.className = 'badge ' + (m.closed ? 'b-amber' : 'b-green');
      const t = $('#' + pref + 'MarketBadgeText');
      if (t) t.textContent = m.closed ? '休市' : '采集中';
    }
    if (card) card.classList.toggle('is-closed', !!m.closed);
    const hint = $('#' + pref + 'MarketHint');
    if (hint) {
      hint.textContent = m.closed
        ? '休市中，' + m.end + ' 自动恢复上游采集；期间所有接口拒绝拉取。'
        : (m.enabled ? '采集正常 · 每日 ' + m.start + '–' + m.end + ' 休市' : '未启用休市窗口，全天采集');
    }
    if ($('#' + startId)) $('#' + startId).textContent = m.start || '--:--';
    if ($('#' + endId)) $('#' + endId).textContent = m.end || '--:--';
    if ($('#' + nextId)) {
      $('#' + nextId).textContent = m.closed
        ? (m.resumeText ? m.resumeText.slice(5, 16) : '—')
        : (m.nextStartText ? m.nextStartText.slice(5, 16) : '—');
      $('#' + nextId).title = m.closed ? ('恢复：' + (m.resumeText || '')) : ('下次休市：' + (m.nextStartText || ''));
    }
    const nextLabel = $(pref === 'ov' ? '#ovNextLabel' : '#syncNextLabel');
    if (nextLabel) nextLabel.textContent = m.closed ? '恢复采集时间' : '下一次休市';
    if (pref === 'ov' && $('#ovMarketClock')) $('#ovMarketClock').textContent = clockText(Date.now() + state.offset);

    // 顶部 / 侧栏
    const top = $('#topMarket');
    if (top) {
      top.className = 'badge ' + (m.closed ? 'b-amber' : 'b-green');
      $('#topMarketText').textContent = m.closed ? '休市 · ' + m.end + ' 恢复' : '采集正常';
    }
    const side = $('#sideMarket');
    if (side) {
      side.classList.toggle('is-closed', !!m.closed);
      $('#sideMarketText').textContent = m.closed ? '休市 · ' + m.end + ' 恢复' : '采集正常';
    }
    const gate = $('#syncGateNote');
    if (gate) {
      gate.textContent = m.closed
        ? '当前休市：立即同步、历史回补、算法刷新均被拒绝，大屏同步按钮同样不可用。'
        : '休市窗口内所有接口都会拒绝拉取上游数据，' + m.start + ' 起自动停止。';
    }
    const setNow = $('#setMarketNow');
    if (setNow) {
      setNow.className = 'badge ' + (m.closed ? 'b-amber' : 'b-green');
      setNow.textContent = m.closed ? '当前休市' : '当前采集正常';
    }
    const setHint = $('#setMarketHint');
    if (setHint) {
      setHint.textContent = m.closed
        ? '当前处于休市窗口，预计 ' + (m.resumeText || m.end) + ' 恢复采集。'
        : (m.enabled ? '下一次休市：' + (m.nextStartText || ('每日 ' + m.start)) + '；大屏将同步展示休市状态。' : '未启用休市，全天持续采集。');
    }
  }

  async function loadMarketState() {
    try {
      const d = await apiGet('overview');
      state.market = d.market;
      state.offset = d.market.now - Date.now();
      paintMarket('ov', d.market);
      paintMarket('sync', d.market);
      updateRemain();
    } catch (e) { /* 静默 */ }
  }

  function updateRemain() {
    const m = state.market;
    if (!m) return;
    const now = Date.now() + state.offset;
    let remain = 0;
    let label = '—';
    if (m.closed) {
      remain = Math.max(0, Math.ceil((m.resumeAt - now) / 1000));
      label = '距恢复采集';
    } else if (m.nextStart) {
      remain = Math.max(0, Math.ceil((m.nextStart - now) / 1000));
      label = '距下一次休市';
    }
    ['ov', 'sync'].forEach((pref) => {
      const el = $('#' + pref + 'MarketRemain');
      const lb = $('#' + pref + 'MarketRemainLabel');
      if (el) el.textContent = remain > 0 ? fmtDur(remain) : (m.closed ? '即将恢复' : '--:--');
      if (lb) lb.textContent = label;
    });
    if ($('#ovMarketClock')) $('#ovMarketClock').textContent = clockText(now);
    if (m.closed && remain <= 0 && !state.resumeFired) {
      state.resumeFired = true;
      setTimeout(() => {
        state.resumeFired = false;
        loadOverview(true);
      }, 4000);
    }
    if (!m.closed) state.resumeFired = false;
  }

  /* ---------------- 概览 ---------------- */
  const FILE_META = {
    appDb: { label: '平台数据库', desc: 'data/app.db · 用户 / 授权码 / 设置' },
    drawDb: { label: '预测记录账本', desc: 'data/predictions.db · 本站预测快照' },
    drawsJson: { label: '开奖数据仓库', desc: 'data/draws.json · 全量开奖记录' },
    formulasJson: { label: '算法缓存', desc: 'data/formulas.json · 三方算法榜单' },
  };

  function fileRow(label, desc, size, exists) {
    return '<div class="file-item">' +
      '<span class="f-icon"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 4h9l4 4v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z"/><path d="M14 4v4h4"/></svg></span>' +
      '<div class="f-main"><b>' + esc(label) + '</b><span>' + esc(desc) + '</span></div>' +
      '<span class="f-size' + (exists === false ? ' f-miss' : '') + '">' + (exists === false ? '缺失' : fmtBytes(size)) + '</span>' +
      '</div>';
  }

  function renderAudit(el, rows) {
    if (!el) return;
    if (!rows || !rows.length) { el.innerHTML = '<div class="a-empty">暂无操作记录</div>'; return; }
    el.innerHTML = rows.map((a) => {
      const label = ACTION_LABELS[a.action] || a.action;
      const detail = [a.target, a.detail].filter(Boolean).join(' · ');
      return '<div class="audit-item">' +
        '<span class="a-dot"></span>' +
        '<div class="a-main"><b>' + esc(a.actor || 'system') + ' · ' + esc(label) + '</b>' +
        '<span>' + esc(detail || '—') + (a.ip ? ' · ' + esc(a.ip) : '') + '</span></div>' +
        '<span class="a-time">' + fmtDT(a.at, true).slice(5) + '</span>' +
        '</div>';
    }).join('');
  }

  async function loadOverview(silent) {
    try {
      const d = await apiGet('overview');
      state.market = d.market;
      state.offset = d.market.now - Date.now();
      paintMarket('ov', d.market);
      paintMarket('sync', d.market);

      $('#ovUsers').textContent = num(d.users.total);
      $('#ovUsersSub').textContent = '启用 ' + num(d.users.active) + ' · 管理员 ' + num(d.users.admins) + ' · 会话 ' + num(d.users.sessions);
      $('#ovCodes').textContent = num(d.codes.usable);
      $('#ovCodesSub').textContent = '累计生成 ' + num(d.codes.total) + ' 个';
      const pr = d.predictions;
      $('#ovHitRate').textContent = pr.hitRate == null ? '—' : pr.hitRate + '%';
      $('#ovPredSub').textContent = '已复核 ' + num(pr.settled) + ' · 命中 ' + num(pr.hits) + ' · 待开奖 ' + num(pr.pending);
      $('#ovDraws').textContent = num(d.draws.total);
      $('#ovDrawsSub').textContent = '今日 ' + num(d.draws.today) + ' 期 · 覆盖 ' + num(d.draws.coverage.days) + ' 天';

      $('#ovUptime').textContent = fmtUptime(d.server.uptime);
      $('#ovLastSync').textContent = d.draws.lastSync ? d.draws.lastSync.slice(5, 19) : '—';
      $('#ovCoverage').textContent = d.draws.coverage.days + ' 天';

      const files = d.storage;
      $('#ovFiles').innerHTML =
        fileRow(FILE_META.appDb.label, FILE_META.appDb.desc, files.appDb, true) +
        fileRow(FILE_META.drawDb.label, FILE_META.drawDb.desc, files.drawDb, true) +
        fileRow(FILE_META.drawsJson.label, FILE_META.drawsJson.desc, files.drawsJson, true) +
        fileRow(FILE_META.formulasJson.label, FILE_META.formulasJson.desc, files.formulasJson, true);

      renderAudit($('#ovAudit'), d.audit);
      $('#ovAuditCount').textContent = '近 ' + d.audit.length + ' 条';
      $('#navUserCount').textContent = num(d.users.total);
      updateRemain();
      state.lastSyncAt = Date.now();
      return d;
    } catch (e) {
      if (!silent) toast('概览加载失败：' + e.message, 'error');
    }
  }

  /* ---------------- 用户 ---------------- */
  function statusBadge(u) {
    return u.status === 'active'
      ? '<span class="badge b-green">启用</span>'
      : '<span class="badge b-red">停用</span>';
  }

  function roleBadge(u) {
    return u.role === 'admin'
      ? '<span class="badge b-blue">管理员</span>'
      : '<span class="badge b-gray">普通用户</span>';
  }

  async function loadUsers() {
    const q = state.users;
    try {
      const d = await apiGet('users', {
        q: q.q, status: q.status, role: q.role, page: q.page, limit: q.limit,
      });
      const body = $('#userBody');
      if (!d.rows.length) {
        body.innerHTML = '<tr><td colspan="7" class="empty-row">没有匹配的用户</td></tr>';
      } else {
        body.innerHTML = d.rows.map((u) => {
          const initial = (u.username || '?').slice(0, 1).toUpperCase();
          const self = state.me && state.me.id === u.id;
          return '<tr>' +
            '<td><div class="user-cell"><span class="u-avatar">' + esc(initial) + '</span>' +
            '<div class="u-name"><b>' + esc(u.username) + (self ? ' <span class="badge b-blue" style="font-size:9px">我</span>' : '') + '</b>' +
            '<span>ID ' + u.id + (u.codeUsed ? ' · 授权码 ' + esc(u.codeUsed) : '') + '</span></div></div></td>' +
            '<td>' + roleBadge(u) + '</td>' +
            '<td>' + statusBadge(u) + '</td>' +
            '<td class="num">' + u.sessionCount + '</td>' +
            '<td class="mono muted">' + fmtDT(u.createdAt) + '</td>' +
            '<td class="mono muted">' + (u.lastLoginAt ? fmtDT(u.lastLoginAt) : '从未登录') + '</td>' +
            '<td><div class="row-actions">' +
            '<button type="button" data-act="detail" data-id="' + u.id + '">详情</button>' +
            (self ? '' : '<button type="button" data-act="toggle" data-id="' + u.id + '" data-status="' + u.status + '">' + (u.status === 'active' ? '停用' : '启用') + '</button>') +
            '<button type="button" data-act="reset" data-id="' + u.id + '" data-name="' + esc(u.username) + '">' + (self ? '改密' : '密码') + '</button>' +
            (self ? '' : '<button type="button" class="danger" data-act="delete" data-id="' + u.id + '" data-name="' + esc(u.username) + '">删除</button>') +
            '</div></td></tr>';
        }).join('');
      }
      renderPager($('#userPager'), d.page, d.pages, (p) => { q.page = p; loadUsers(); });
      $('#navUserCount').textContent = num(d.total);
    } catch (e) {
      toast('用户列表加载失败：' + e.message, 'error');
    }
  }

  async function openUserDetail(id) {
    try {
      const d = await apiGet('user', { id });
      const u = d.user;
      $('#userModalTitle').textContent = u.username;
      $('#userModalSub').textContent = 'USER DETAIL · ID ' + u.id;
      const sessions = (u.sessions || []).length
        ? u.sessions.map((s) => '<tr><td class="mono">' + fmtDT(s.createdAt, true) + '</td>' +
          '<td class="mono">' + fmtDT(s.expiresAt, true) + '</td>' +
          '<td class="mono muted">' + esc(s.ip || '—') + '</td>' +
          '<td class="muted" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(s.ua) + '">' + esc((s.ua || '—').slice(0, 46)) + '</td></tr>').join('')
        : '<tr><td colspan="4" class="empty-row">暂无活跃会话</td></tr>';
      const audits = (u.audits || []).length
        ? u.audits.map((a) => '<div class="audit-item"><span class="a-dot"></span><div class="a-main"><b>' +
          esc(ACTION_LABELS[a.action] || a.action) + '</b><span>' + esc(a.detail || a.target || '—') + (a.ip ? ' · ' + esc(a.ip) : '') +
          '</span></div><span class="a-time">' + fmtDT(a.at, true).slice(5) + '</span></div>').join('')
        : '<div class="a-empty">暂无记录</div>';

      const isSelf = state.me && state.me.id === u.id;
      $('#userModalBody').innerHTML =
        '<div class="kv-grid">' +
        '<div class="kv"><span>用户名</span><b>' + esc(u.username) + '</b></div>' +
        '<div class="kv"><span>角色</span><b>' + (u.role === 'admin' ? '管理员' : '普通用户') + '</b></div>' +
        '<div class="kv"><span>状态</span><b>' + (u.status === 'active' ? '启用' : '停用') + '</b></div>' +
        '<div class="kv"><span>邮箱</span><b>' + esc(u.email || '—') + '</b></div>' +
        '<div class="kv"><span>注册时间</span><b class="mono">' + fmtDT(u.createdAt, true) + '</b></div>' +
        '<div class="kv"><span>最近登录</span><b class="mono">' + (u.lastLoginAt ? fmtDT(u.lastLoginAt, true) : '从未登录') + '</b></div>' +
        '<div class="kv"><span>最近登录 IP</span><b class="mono">' + esc(u.lastLoginIp || '—') + '</b></div>' +
        '<div class="kv"><span>授权码</span><b class="mono">' + esc(u.codeUsed || '—') + '</b></div>' +
        '<div class="kv"><span>备注</span><b>' + esc(u.note || '—') + '</b></div>' +
        '</div>' +
        '<div class="acard-head mt"><div><h3 style="font-size:13px">活跃会话</h3><p>ACTIVE SESSIONS</p></div>' +
        '<div class="head-side">' +
        (isSelf ? '' : '<button type="button" class="abtn abtn-line abtn-sm" data-uact="toggle" data-id="' + u.id + '" data-status="' + u.status + '">' + (u.status === 'active' ? '停用账号' : '启用账号') + '</button>') +
        '<button type="button" class="abtn abtn-line abtn-sm" data-uact="reset" data-id="' + u.id + '" data-name="' + esc(u.username) + '">' + (isSelf ? '修改我的密码' : '重置密码') + '</button>' +
        (isSelf ? '' : '<button type="button" class="abtn abtn-danger abtn-sm" data-uact="delete" data-id="' + u.id + '" data-name="' + esc(u.username) + '">删除账号</button>') + '</div></div>' +
        '<div class="table-scroll"><table class="a-table" style="min-width:520px"><thead><tr><th>登录时间</th><th>到期时间</th><th>IP</th><th>设备</th></tr></thead><tbody>' + sessions + '</tbody></table></div>' +
        '<div class="acard-head mt"><div><h3 style="font-size:13px">操作记录</h3><p>AUDIT</p></div></div>' +
        '<div class="audit-list">' + audits + '</div>';

      openModal('userModal');
    } catch (e) {
      toast('用户详情加载失败：' + e.message, 'error');
    }
  }

  async function toggleUser(id, status) {
    const disable = status === 'active';
    if (disable) {
      const ok = await askConfirm({
        title: '停用账号',
        msg: '停用后该用户的所有会话立即失效，且无法再登录。确定继续？',
        okText: '停用',
      });
      if (!ok) return;
    }
    try {
      await apiPost('user/update', { id, patch: { status: disable ? 'disabled' : 'active' } });
      toast(disable ? '账号已停用' : '账号已启用');
      loadUsers();
      if (!$('#userModal').hidden) openUserDetail(id);
      loadOverview(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function resetUserPassword(id, name) {
    const self = state.me && Number(state.me.id) === Number(id);
    const pw = await askPrompt({
      title: (self ? '修改我的密码 · ' : '重置密码 · ') + name,
      sub: self ? 'CHANGE MY PASSWORD' : 'RESET PASSWORD',
      label: '新密码（至少 6 位）',
      placeholder: '例如 Abc123456',
      hint: self ? '修改成功后当前登录会话将失效，需要重新登录。' : '重置后该用户的所有登录会话将失效。',
    });
    if (pw == null) return;
    if (String(pw).length < 6) return toast('密码至少 6 位', 'error');
    try {
      await apiPost('user/password', { id, password: pw });
      toast('密码已重置');
      loadOverview(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function deleteUser(id, name) {
    const ok = await askConfirm({
      title: '删除用户',
      msg: '将永久删除账号「' + name + '」及其会话，操作不可恢复。',
      okText: '删除',
      word: 'DELETE',
    });
    if (!ok) return;
    try {
      await apiPost('user/delete', { id });
      toast('用户已删除');
      closeModal('userModal');
      loadUsers();
      loadOverview(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /* ---------------- 授权码 ---------------- */
  function codeStatusBadge(st) {
    const map = {
      active: ['b-green', '可用'],
      exhausted: ['b-gray', '已用尽'],
      expired: ['b-amber', '已过期'],
      disabled: ['b-red', '已停用'],
    };
    const v = map[st] || ['b-gray', st];
    return '<span class="badge ' + v[0] + '">' + v[1] + '</span>';
  }

  async function loadCodes() {
    const q = state.codes;
    try {
      const d = await apiGet('codes', { q: q.q, status: q.status, page: q.page, limit: q.limit });
      const body = $('#codeBody');
      if (!d.rows.length) {
        body.innerHTML = '<tr><td colspan="6" class="empty-row">暂无授权码</td></tr>';
      } else {
        body.innerHTML = d.rows.map((c) => {
          const exp = c.expiresAt ? fmtDT(c.expiresAt) : '永久';
          return '<tr>' +
            '<td><span class="chip-code" data-copy="' + esc(c.code) + '" title="点击复制">' + esc(c.code) + '</span></td>' +
            '<td>' + codeStatusBadge(c.status) + '</td>' +
            '<td class="num">' + c.used + ' / ' + c.maxUses + '</td>' +
            '<td class="mono muted">' + exp + '</td>' +
            '<td class="muted">' + esc(c.note || '—') + '</td>' +
            '<td><div class="row-actions">' +
            '<button type="button" data-cact="copy" data-code="' + esc(c.code) + '">复制</button>' +
            '<button type="button" data-cact="toggle" data-id="' + c.id + '" data-active="' + (c.active ? 1 : 0) + '">' + (c.active ? '停用' : '启用') + '</button>' +
            '<button type="button" class="danger" data-cact="delete" data-id="' + c.id + '" data-code="' + esc(c.code) + '">删除</button>' +
            '</div></td></tr>';
        }).join('');
      }
      $('#codeUsable').textContent = '共 ' + d.total + ' 个';
      renderPager($('#codePager'), d.page, d.pages, (p) => { q.page = p; loadCodes(); });
    } catch (e) {
      toast('授权码加载失败：' + e.message, 'error');
    }
  }

  function copyText(text) {
    const done = () => toast('已复制：' + text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* ignore */ }
    ta.remove();
    done();
  }

  async function toggleCode(id, active) {
    try {
      await apiPost('codes/update', { id, patch: { active: !active } });
      toast(active ? '授权码已停用' : '授权码已启用');
      loadCodes();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function deleteCode(id, code) {
    const ok = await askConfirm({
      title: '删除授权码',
      msg: '确定删除授权码 ' + code + '？已使用该码注册的账号不受影响。',
      okText: '删除',
    });
    if (!ok) return;
    try {
      await apiPost('codes/delete', { id });
      toast('授权码已删除');
      loadCodes();
      loadOverview(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /* ---------------- 预测日志 ---------------- */
  function renderLogStats(stats) {
    if (!stats) return;
    const set = (id, rateId, key) => {
      const m = stats.markets[key] || {};
      const rateEl = $('#' + rateId);
      const subEl = $('#' + id);
      if (rateEl) rateEl.textContent = m.hitRate == null ? '—' : m.hitRate + '%';
      if (subEl) subEl.textContent = '复核 ' + (m.settled || 0) + ' · 命中 ' + (m.hits || 0) +
        ' · 待开奖 ' + (m.pending || 0) + ' · 最高连中 ' + (m.bestHit || 0) + ' / 连错 ' + (m.bestMiss || 0);
    };
    set('logOeSub', 'logOeRate', 'oe');
    set('logBsSub', 'logBsRate', 'bs');
    set('logDgSub', 'logDgRate', 'dg');
    $('#logAllRate').textContent = stats.hitRate == null ? '—' : stats.hitRate + '%';
    $('#logAllSub').textContent = '共 ' + num(stats.total) + ' · 已复核 ' + num(stats.settled) +
      ' · 最高连中 ' + num(stats.bestHit || 0) + ' / 连错 ' + num(stats.bestMiss || 0);
  }

  function logMarketCell(rec) {
    if (!rec) return '<span class="muted">—</span>';
    const badge = rec.settled
      ? (rec.hit ? '<span class="badge b-green">中</span>' : '<span class="badge b-red">错</span>')
      : '<span class="badge b-amber">待</span>';
    const extra = rec.pct == null ? '' : '<i class="lg-pct">' + rec.pct + '%</i>';
    return '<div class="lg-cell"><b title="' + esc(rec.actual || rec.pick || '') + '">' +
      esc(rec.pick || '—') + '</b>' + badge + extra + '</div>';
  }

  async function loadLogs() {
    const q = state.logs;
    try {
      const d = await apiGet('predictions', {
        market: q.market, result: q.result, q: q.q, page: q.page, limit: q.limit, group: '1',
      });
      renderLogStats(d.stats);
      const body = $('#logBody');
      if (!d.rows.length) {
        body.innerHTML = '<tr><td colspan="8" class="empty-row">没有匹配的预测记录</td></tr>';
      } else {
        body.innerHTML = d.rows.map((r) => {
          const mk = r.markets || {};
          const badges = [];
          if (r.hits) badges.push('<span class="badge b-green">中 ' + r.hits + '</span>');
          const miss = Math.max(0, (r.settledCount || 0) - (r.hits || 0));
          if (miss) badges.push('<span class="badge b-red">错 ' + miss + '</span>');
          if (r.pendingCount) badges.push('<span class="badge b-amber">待 ' + r.pendingCount + '</span>');
          return '<tr>' +
            '<td class="mono">' + esc(r.issue) + '</td>' +
            '<td class="mono muted">' + esc(r.at) + '</td>' +
            '<td>' + logMarketCell(mk.oe) + '</td>' +
            '<td>' + logMarketCell(mk.bs) + '</td>' +
            '<td>' + logMarketCell(mk.dg) + '</td>' +
            '<td class="num">' + (r.sum == null ? '—' : r.sum) + '</td>' +
            '<td>' + (badges.join(' ') || '<span class="muted">—</span>') + '</td>' +
            '<td class="mono muted">' + (r.settledAt ? fmtDT(r.settledAt) : '—') + '</td>' +
            '</tr>';
        }).join('');
      }
      renderPager($('#logPager'), d.page, d.pages, (p) => { q.page = p; loadLogs(); });
      $('#logExport').href = '/api/admin/export/predictions?market=' + encodeURIComponent(q.market) + '&result=' + encodeURIComponent(q.result);
    } catch (e) {
      toast('预测日志加载失败：' + e.message, 'error');
    }
  }

  async function clearLogs() {
    const ok = await askConfirm({
      title: '清空预测记录',
      msg: '将删除账本中的预测记录（' + (state.logs.market === 'all' ? '全部玩法' : '当前玩法') + '），操作不可恢复。开奖数据不受影响。',
      okText: '清空',
      word: 'CLEAR',
    });
    if (!ok) return;
    try {
      const r = await apiPost('predictions/clear', { market: state.logs.market, confirm: 'CLEAR' });
      toast('已清理 ' + r.cleared + ' 条记录');
      loadLogs();
      loadOverview(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /* ---------------- 节奏独立账本 __rhythm ---------------- */
  async function loadRhythmLedger() {
    const q = state.rhythmLog;
    try {
      const d = await apiGet('rhythm', { page: q.page, limit: q.limit });
      const s = d.stats || {};
      const m = s.markets || {};
      const recent = ['oe', 'bs', 'dg'].reduce((acc, k) => {
        const x = m[k] || {};
        acc.hits += Number(x.recentHits) || 0;
        acc.total += Number(x.recent) || 0;
        return acc;
      }, { hits: 0, total: 0 });
      $('#rhythmAllRate').textContent = '累计 ' + (s.hitRate == null ? '—' : s.hitRate + '%');
      $('#rhythmAllRecent').textContent = '近30 ' +
        (recent.total ? Math.round((recent.hits / recent.total) * 1000) / 10 + '%' : '—');
      $('#rhythmAllBest').textContent = '最长连中 ' + (s.bestHit || 0) + ' / 连错 ' + (s.bestMiss || 0);
      const body = $('#rhythmBody');
      if (!d.rows.length) {
        body.innerHTML = '<tr><td colspan="8" class="empty-row">尚无节奏推荐记录（打开大屏「规律分析」后自动入账）</td></tr>';
      } else {
        body.innerHTML = d.rows.map((r) => {
          const mk = r.markets || {};
          const badges = [];
          if (r.hits) badges.push('<span class="badge b-green">中 ' + r.hits + '</span>');
          const miss = Math.max(0, (r.settledCount || 0) - (r.hits || 0));
          if (miss) badges.push('<span class="badge b-red">错 ' + miss + '</span>');
          if (r.pendingCount) badges.push('<span class="badge b-amber">待 ' + r.pendingCount + '</span>');
          return '<tr>' +
            '<td class="mono">' + esc(r.issue) + '</td>' +
            '<td class="mono muted">' + esc(r.at || '—') + '</td>' +
            '<td>' + logMarketCell(mk.oe) + '</td>' +
            '<td>' + logMarketCell(mk.bs) + '</td>' +
            '<td>' + logMarketCell(mk.dg) + '</td>' +
            '<td class="num">' + (r.sum == null ? '—' : r.sum) + '</td>' +
            '<td>' + (badges.join(' ') || '<span class="muted">—</span>') + '</td>' +
            '<td class="mono muted">' + (r.settledAt ? fmtDT(r.settledAt) : '—') + '</td>' +
            '</tr>';
        }).join('');
      }
      renderPager($('#rhythmPager'), d.page, d.pages, (p) => { q.page = p; loadRhythmLedger(); });
    } catch (e) {
      toast('节奏账本加载失败：' + e.message, 'error');
    }
  }

  async function clearRhythmLedger() {
    const ok = await askConfirm({
      title: '清空节奏账本',
      msg: '将删除独立账本 __rhythm 中的全部推荐与连势记录（不影响本站共识账本与开奖数据），操作不可恢复。',
      okText: '清空',
      word: 'CLEAR',
    });
    if (!ok) return;
    try {
      const r = await apiPost('rhythm/clear', { market: 'all', confirm: 'CLEAR' });
      toast('已清理 ' + r.cleared + ' 条节奏记录');
      loadRhythmLedger();
      loadOverview(true);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /* ---------------- 内置共识 ---------------- */

  async function loadBuiltin() {
    const q = state.builtin;
    try {
      const d = await apiGet('builtin', { limit: q.limit, offset: (q.page - 1) * q.limit });
      const s = d.stats || {};
      $('#biHitRate').textContent = s.hitRate == null ? '—' : s.hitRate + '%';
      $('#biHitSub').textContent = '已复核 ' + num(s.total) + ' · 命中 ' + num(s.hits) + ' · 实盘 ' + num(s.live);
      $('#biRecentRate').textContent = s.recentHitRate == null ? '—' : s.recentHitRate + '%';
      $('#biRecentSub').textContent = '近 ' + num(s.recent) + ' 期共识';
      const st = s.streak || {};
      $('#biStreak').textContent = st.dir && st.len ? (st.dir === 'hit' ? '连中 ' : '连错 ') + st.len : '—';
      $('#biStreakSub').textContent = st.dir === 'miss' && st.len
        ? '已连续 ' + st.len + ' 期未中，注意风险' : '按赛前共识复核';
      $('#biBest').textContent = (s.bestHit || 0) + ' / ' + (s.bestMiss || 0);
      $('#biBestSub').textContent = '回测 ' + num(s.backtest) + ' · 实盘 ' + num(s.live);
      $('#biTargetIssue').textContent = d.targetIssue || '—';
      $('#biPool').textContent = '证据 ' + num((d.matchers || []).length || 4) + ' 路';
      const trend = d.trend || {};
      const trendEl = $('#biTrend');
      if (trendEl) {
        const oe = trend.oe || {};
        const bs = trend.bs || {};
        trendEl.textContent = '走势 ' + (trend.mode || '—');
        trendEl.title = '单双连' + (oe.len || 0) + '期 · 同长延续 ' + (oe.cond == null ? '—' : oe.cond + '%') +
          ' · 近120延续 ' + (oe.persist == null ? '—' : oe.persist + '%') +
          ' / 大小连' + (bs.len || 0) + '期 · 同长延续 ' + (bs.cond == null ? '—' : bs.cond + '%') +
          ' · 近120延续 ' + (bs.persist == null ? '—' : bs.persist + '%');
      }

      const body = $('#biMatcherBody');
      const pat = d.pattern || null;
      const ts = d.timeSlot || null;
      const sm = d.sum || null;
      const si = d.sim || null;
      const fz = d.fusion || {};
      const w = fz.weights || {};
      const lowTag = (low) => (low ? ' <span class="badge b-amber">样本少</span>' : '');
      const dirCell = (m) => (m && m.pick
        ? '<span class="mono"><b>' + esc(m.pick) + '</b> <em class="muted">' + (m.pct == null ? '—' : m.pct + '%') + '</em></span>'
        : '<span class="mono muted">—</span>');
      const mk = (name, weight, scope, sample, bsM, oeM, pair, cov, low) => '<tr>' +
        '<td><b>' + esc(name) + '</b>' + (weight > 0 ? ' <span class="badge b-gray">' + weight + ' 票</span>' : '') + '</td>' +
        '<td class="muted">' + esc(scope) + '</td>' +
        '<td class="num">' + (sample == null ? '—' : num(sample)) + lowTag(low) + '</td>' +
        '<td>' + dirCell(bsM) + '</td>' +
        '<td>' + dirCell(oeM) + '</td>' +
        '<td class="mono">' + (pair ? esc(pair) : '—') + '</td>' +
        '<td class="num">' + (cov == null ? '—' : cov + '%') + '</td>' +
        '</tr>';
      const rows = [];
      rows.push(mk('同型趋势', w.pattern || 0,
        pat ? '近 ' + pat.k.bs + '/' + pat.k.oe + '/' + pat.k.combo + ' 期序列同型' : '历史不足 80 期',
        pat ? pat.matches.bs + '/' + pat.matches.oe + '/' + pat.matches.combo : null,
        pat && pat.bs, pat && pat.oe, pat && pat.pair, pat && pat.coverage,
        pat && pat.low && (pat.low.oe || pat.low.bs || pat.low.combo)));
      rows.push(mk('同时间', w.slot || 0,
        ts ? '近 ' + ts.n + ' 天同一时刻 ±15 分钟' : '历史不足',
        ts ? ts.n : null,
        ts && ts.bs, ts && ts.oe, ts && ts.pair, ts && ts.pairs && ts.pairs[0] && ts.pairs[0].pct,
        ts && ts.low));
      rows.push(mk('和值后继', w.sum || 0,
        sm ? '本期和值 ' + sm.sum + ' → 历史同和值后继' : '历史不足 120 期',
        sm ? sm.n : null,
        sm && sm.bs, sm && sm.oe, sm && sm.pair, sm && sm.coverage,
        sm && sm.low));
      rows.push(mk('相似段', w.sim || 0,
        si ? '近 ' + si.win + ' 期 → 最相似 ' + si.topk + ' 段 × 后 ' + si.follow + ' 期' : '历史不足 160 期',
        si ? si.matches.length : null,
        si && si.bs, si && si.oe, si && si.pair, si && si.coverage,
        si && si.low));
      if (fz.dg && fz.dg.pick) {
        rows.push(mk('融合输出', 0,
          '中性底 ' + (w.base || 0) + ' 票 + 四路，校准 ' + (fz.cal == null ? 0.5 : fz.cal),
          null, fz.bs, fz.oe, fz.dg.pick, fz.dg.pct, false).replace('<tr>', '<tr class="is-strong">'));
      }
      body.innerHTML = rows.join('');

      const rbody = $('#biRecBody');
      const recs = d.records || [];
      if (!recs.length) {
        rbody.innerHTML = '<tr><td colspan="8" class="empty-row">暂无内置共识记录</td></tr>';
      } else {
        const mkCell = (x) => {
          if (!x || !x.pick) return '<td class="mono muted">—</td>';
          const badge = x.settled
            ? (x.hit ? '<span class="badge b-green">中</span>' : '<span class="badge b-red">错</span>')
            : '<span class="badge b-amber">待</span>';
          return '<td class="mono"><b>' + esc(x.pick) + '</b>' +
            ' <em class="muted">' + (x.pct == null ? '—' : x.pct + '%') + '</em> ' + badge + '</td>';
        };
        rbody.innerHTML = recs.map((r) => {
          const m = r.markets || {};
          return '<tr>' +
            '<td class="mono">' + esc(r.issue) + '</td>' +
            mkCell(m.bs) + mkCell(m.oe) + mkCell(m.dg) +
            '<td class="num">' + (r.sum == null ? '—' : r.sum) + '</td>' +
            '<td class="mono">' + esc(r.actual || '—') + '</td>' +
            '<td>' + (r.backtest ? '<span class="badge b-gray">回测</span>' : '<span class="badge b-blue">实盘</span>') + '</td>' +
            '<td class="mono muted">' + (r.settledAt ? fmtDT(r.settledAt) : '—') + '</td>' +
            '</tr>';
        }).join('');
      }
      renderPager($('#biPager'), q.page, Math.max(1, Math.ceil((d.total || 0) / q.limit)), (p) => {
        q.page = p; loadBuiltin();
      });
      renderProjectionAdmin(d.projection);
    } catch (e) {
      toast('内置共识加载失败：' + e.message, 'error');
    }
  }

  /* ---------------- 未来推演（后台） ---------------- */
  const pjOpen = new Set();
  let pjCache = null;

  function pjPct(hit, settled) {
    return settled ? Math.round((hit / settled) * 1000) / 10 + '%' : '—';
  }

  function pjResult(it) {
    if (!it || !it.settled) return '<span class="badge b-amber">待</span>';
    return it.hit ? '<span class="badge b-green">中</span>' : '<span class="badge b-red">错</span>';
  }

  function pjDetailRows(items) {
    if (!items || !items.length) return '<tr><td colspan="8" class="empty-row">无推演条目</td></tr>';
    return items.map((it) => '<tr>' +
      '<td class="mono">' + esc(it.issue) + (it.h === 1 ? ' <span class="badge b-blue">当期</span>' : '') + '</td>' +
      '<td class="mono"><b>' + esc(it.pair || '—') + '</b></td>' +
      '<td class="num muted">' + (it.coverage == null ? '—' : it.coverage + '%') + '</td>' +
      '<td class="mono">' + esc(it.oe || '—') + ' <em class="muted">' + (it.oePct == null ? '' : it.oePct + '%') + '</em></td>' +
      '<td class="mono">' + esc(it.bs || '—') + ' <em class="muted">' + (it.bsPct == null ? '' : it.bsPct + '%') + '</em></td>' +
      '<td class="num">' + (it.sum == null ? '—' : it.sum) + '</td>' +
      '<td class="mono">' + esc(it.actual || '—') + '</td>' +
      '<td>' + pjResult(it) + '</td>' +
      '</tr>').join('');
  }

  function renderProjectionAdmin(p) {
    const body = $('#pjBody');
    if (!body) return;
    pjCache = p || {};
    const s = pjCache.summary || {};
    const sumEl = $('#pjSummary');
    if (sumEl) {
      sumEl.textContent = '推演 ' + num(s.runs || 0) + ' 条 · 已复核 ' + num(s.settled || 0);
      if (s.settled) {
        sumEl.title = '双组 ' + s.pairRate + '% · 单双 ' + s.oeRate + '% · 大小 ' + s.bsRate + '%';
      }
    }
    const runs = pjCache.runs || [];
    if (!runs.length) {
      body.innerHTML = '<tr><td colspan="9" class="empty-row">暂无推演记录；上游发布下期预测后自动生成</td></tr>';
      return;
    }
    const html = [];
    runs.forEach((r) => {
      const settled = r.settledCount || 0;
      const horizon = r.horizon || 0;
      const open = pjOpen.has(r.id);
      const badge = !settled
        ? '<span class="badge b-amber">待复核</span>'
        : (settled >= horizon ? '<span class="badge b-green">已完成</span>' : '<span class="badge b-blue">复核中</span>');
      html.push('<tr class="pj-row">' +
        '<td class="mono muted">' + fmtDT(r.createdAt) + '</td>' +
        '<td class="mono">' + esc(r.targetIssue) + ' – ' + esc(String(Number(r.baseIssue) + horizon)) + '</td>' +
        '<td class="num">' + horizon + ' 期</td>' +
        '<td class="num muted">' + settled + ' / ' + horizon + '</td>' +
        '<td class="num">' + pjPct(r.hitPair || 0, settled) + '</td>' +
        '<td class="num">' + pjPct(r.hitOe || 0, settled) + '</td>' +
        '<td class="num">' + pjPct(r.hitBs || 0, settled) + '</td>' +
        '<td>' + badge + '</td>' +
        '<td><button type="button" class="abtn abtn-line abtn-sm" data-pj="' + r.id + '">' + (open ? '收起' : '展开') + '</button></td>' +
        '</tr>');
      if (open) {
        html.push('<tr class="pj-detail-row"><td colspan="9"><div class="pj-detail">' +
          '<div class="pj-detail-head">推演基线 <b>' + esc(r.baseIssue) + '</b> 期 · 模型 ' + esc(r.model || '—') +
          ' · 来源 ' + esc(r.source || '—') + ' · 写入 ' + fmtDT(r.updatedAt, true) + '</div>' +
          '<table class="a-table pj-detail-table"><thead><tr>' +
          '<th>期号</th><th>双组</th><th>覆盖</th><th>单双</th><th>大小</th><th>和值</th><th>实际</th><th>结果</th>' +
          '</tr></thead><tbody>' + pjDetailRows(r.items) + '</tbody></table></div></td></tr>');
      }
    });
    body.innerHTML = html.join('');
  }

  async function clearProjectionLogs() {
    const ok = await askConfirm({
      title: '清空未来推演记录',
      msg: '将删除全部推演记录，操作不可恢复。下一条推演会在上游发布新一期预测后自动重新生成。',
      okText: '清空',
      word: 'CLEAR',
    });
    if (!ok) return;
    try {
      const r = await apiPost('builtin/projection/clear', { confirm: 'CLEAR' });
      toast('已清理 ' + r.cleared + ' 条推演记录');
      pjOpen.clear();
      loadBuiltin();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function clearBuiltinLogs() {
    const ok = await askConfirm({
      title: '清空内置共识记录',
      msg: '将删除内置共识的全部历史记录（大小 / 单双 / 双组），下次刷新会重新写入最近 30 期回测。操作不可恢复。',
      okText: '清空',
      word: 'CLEAR',
    });
    if (!ok) return;
    try {
      const r = await apiPost('builtin/clear', { confirm: 'CLEAR' });
      toast('已清理 ' + r.cleared + ' 条内置记录');
      state.builtin.page = 1;
      loadBuiltin();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /* ---------------- 模拟投注 ---------------- */
  const SIM_END_LABELS = { take_profit: '止盈', stop_loss: '止损', rounds: '轮数上限', bust: '爆仓', manual: '手动结束' };

  function simSigned(n) {
    const v = Number(n) || 0;
    return (v > 0 ? '+' : v < 0 ? '-' : '') + num(Math.abs(v));
  }

  function renderSimStats(st) {
    st = st || {};
    const setText = (id, txt) => { const el = $('#' + id); if (el) el.textContent = txt; };
    setText('simStatBets', num(st.settled || 0) + ' 注');
    setText('simStatPending', num(st.pending || 0));
    setText('simStatHit', st.hitRate == null ? '—' : st.hitRate + '%');
    setText('simStatWins', num(st.wins || 0));
    setText('simStatProfit', simSigned(st.profit || 0));
    setText('simStatStaked', num(st.staked || 0));
    setText('simStatSessions', num(st.sessions || 0));
    setText('simStatActive', num(st.activeSessions || 0));
    setText('simStatMonitors', num(st.activeMonitors || 0));
    setText('simStatBetting', num(st.bettingMonitors || 0));
  }

  /** 最近会话汇总条 + 轮数详情（按赛道聚合全部轮次，口径同后端 adminSummary） */
  function renderSimSummary(s) {
    s = s || {};
    const t = s.totals || {};
    const profitEl = $('#simSumProfit');
    if (profitEl) {
      profitEl.textContent = simSigned(t.profit || 0);
      profitEl.classList.toggle('is-pos', (t.profit || 0) > 0);
      profitEl.classList.toggle('is-neg', (t.profit || 0) < 0);
    }
    const setText = (id, txt) => { const el = $('#' + id); if (el) el.textContent = txt; };
    setText('simSumRounds', num(t.rounds || 0));
    setText('simSumActive', num(t.active || 0));
    setText('simSumEnded', num(t.ended || 0));
    setText('simSumBets', num(t.bets || 0));
    setText('simSumHit', (t.decided ? num(t.wins || 0) + ' 中 / ' + num(t.decided || 0) : '—') + (t.hitRate == null ? '' : ' · ' + t.hitRate + '%'));
    setText('simSumPush', num(t.pushes || 0));

    const body = $('#simLaneDetailBody');
    if (!body) return;
    const rows = s.lanes || [];
    if (!rows.length) { body.innerHTML = '<tr><td colspan="8" class="empty-row">暂无轮次数据</td></tr>'; return; }
    body.innerHTML = rows.map((r) => {
      const cls = r.profit > 0 ? 'sim-pos' : r.profit < 0 ? 'sim-neg' : '';
      const filtered = state.simAdmin.sessLane === r.lane;
      const recent = r.active > 0
        ? '<span class="badge b-green">进行中</span>'
        : '<span class="badge b-gray">第 ' + r.maxSeq + ' 轮</span>';
      return '<tr class="sld-row' + (filtered ? ' is-filtered' : '') + '" data-sim-lane="' + esc(r.lane) + '" title="点击筛选该赛道会话">' +
        '<td>' + esc(r.name) + (r.kind === 'monitor' ? ' <span class="badge b-blue">监测</span>' : '') + '</td>' +
        '<td class="mono">' + num(r.rounds) + '</td>' +
        '<td class="mono">' + num(r.active) + '</td>' +
        '<td class="mono ' + cls + '">' + simSigned(r.profit) + '</td>' +
        '<td class="mono">' + num(r.bets) + '</td>' +
        '<td class="mono">' + num(r.wins) + ' / ' + num(r.decided - r.wins) + ' / ' + num(r.pushes) + '</td>' +
        '<td class="mono">' + (r.hitRate == null ? '—' : r.hitRate + '%') + '</td>' +
        '<td>' + recent + '</td>' +
      '</tr>';
    }).join('');
  }

  function renderSimSessions(rows) {
    const body = $('#simSessBody');
    if (!body) return;
    const lane = state.simAdmin.sessLane;
    const list = lane ? (rows || []).filter((r) => r.lane === lane) : rows;
    if (!list || !list.length) {
      body.innerHTML = '<tr><td colspan="11" class="empty-row">' + (lane ? '该赛道暂无会话记录' : '暂无会话记录，赛道开赛后自动生成') + '</td></tr>';
      return;
    }
    body.innerHTML = list.map((r) => {
      const cls = r.profit > 0 ? 'sim-pos' : r.profit < 0 ? 'sim-neg' : '';
      const end = r.status === 'active'
        ? (r.kind === 'monitor'
          ? '<span class="badge ' + (r.phase === 'bet' ? 'b-amber' : 'b-blue') + '">' + esc(r.phaseName || '监测中') + '</span>'
          : '<span class="badge b-green">进行中</span>')
        : '<span class="badge b-gray">' + esc(SIM_END_LABELS[r.endReason] || r.endName || '已结束') + '</span>';
      return '<tr>' +
        '<td class="mono">第 ' + r.seq + ' 轮</td>' +
        '<td>' + esc(r.laneName) + '</td>' +
        '<td class="mono">' + num(r.startPoints) + ' → ' + num(r.balance) + '</td>' +
        '<td class="mono ' + cls + '">' + simSigned(r.profit) + '</td>' +
        '<td class="mono ' + cls + '">' + simSigned(r.peakProfit) + '</td>' +
        '<td class="mono">' + (r.maxDrawdown ? '-' + num(r.maxDrawdown) : '0') + '</td>' +
        '<td class="mono">' + num(r.rounds) + ' 注 · ' + num(r.wins) + ' 中</td>' +
        '<td>' + end + '</td>' +
        '<td class="mono">' + esc(r.startedAt || '—') + '</td>' +
        '<td class="mono">' + esc(r.endedAt || '—') + '</td>' +
        '<td><button type="button" class="abtn abtn-line abtn-sm" data-sim-bets="' + r.id + '" data-name="' + esc(r.laneName) + '">明细</button></td>' +
      '</tr>';
    }).join('');
  }

  /** 轮次下注明细弹框：该会话全部注单（含 0 注额观察行） */
  function simResBadge(b) {
    if (Number(b.stake) === 0) {
      if (b.hit === true) return '<span class="badge b-blue">观察·中</span>';
      if (b.hit === false) return '<span class="badge b-gray">观察·错</span>';
      return '<span class="badge b-blue">观察中</span>';
    }
    if (b.push) return '<span class="badge b-gray">回本</span>';
    if (b.hit === true) return '<span class="badge b-green">命中</span>';
    if (b.hit === false && b.market === 'dg' && (b.sum === 13 || b.sum === 14)) {
      const actualCell = b.sum === 13 ? '小单' : '大双';
      const side = (b.cells || []).indexOf(actualCell) >= 0;
      return side ? '<span class="badge b-amber">未中·单边回本</span>' : '<span class="badge b-red">未中·双失</span>';
    }
    if (b.hit === false) return '<span class="badge b-red">未中</span>';
    return '<span class="badge b-amber">待结算</span>';
  }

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

  async function openSimBets(id, name) {
    if (!id) return;
    $('#simBetsTitle').textContent = (name || '轮次') + ' · 下注明细';
    const body = $('#simBetsBody');
    body.innerHTML = '<tr><td colspan="8" class="empty-row">加载中…</td></tr>';
    openModal('simBetsModal');
    try {
      const d = await apiGet('sim/bets', { session: id });
      const rows = d.rows || [];
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="8" class="empty-row">该轮次暂无注单（尚未开奖或已裁剪）</td></tr>';
        return;
      }
      body.innerHTML = rows.map((b) => {
        const cls = b.profit == null ? '' : b.profit > 0 ? 'sim-pos' : b.profit < 0 ? 'sim-neg' : '';
        const pick = b.market === 'dg'
          ? esc(b.pick || '—')
          : '<b>' + esc(b.pick || '—') + '</b>' + (b.cells && b.cells.length ? ' <span class="muted">' + esc(b.cells.join('+')) + '</span>' : '');
        return '<tr>' +
          '<td class="mono">' + esc(b.issue) + '</td>' +
          '<td>' + pick + (Number(b.stake) === 0 ? ' <span class="badge b-blue">观察</span>' : '') + '</td>' +
          '<td class="mono">' + num(b.stake) + (b.mult != null && b.mult > 1 ? ' <span class="muted">×' + b.mult + '</span>' : '') + '</td>' +
          '<td class="mono">' + esc(simOddsText(b)) + '</td>' +
          '<td>' + simResBadge(b) + '</td>' +
          '<td class="mono ' + cls + '">' + (b.profit == null ? '—' : simSigned(b.profit)) + '</td>' +
          '<td class="mono">' + (b.balanceAfter == null ? '—' : num(b.balanceAfter)) + '</td>' +
          '<td class="mono">' + esc(b.at || '—') + '</td>' +
        '</tr>';
      }).join('');
    } catch (e) {
      body.innerHTML = '<tr><td colspan="8" class="empty-row">加载失败：' + esc(e.message) + '</td></tr>';
    }
  }

  async function loadSimAdmin() {
    try {
      const d = await apiGet('sim');
      state.simAdmin.stats = d.stats || null;
      state.simAdmin.lanes = d.lanes || [];
      state.simAdmin.summary = d.summary || null;
      state.simAdmin.recent = d.recent || [];
      renderSimStats(d.stats);
      renderSimSummary(d.summary);
      renderSimSessions(state.simAdmin.recent);
    } catch (e) {
      toast('模拟投注数据加载失败：' + e.message, 'error');
    }
  }

  async function clearSimData() {
    const ok = await askConfirm({
      title: '清空模拟投注数据',
      msg: '将删除全部模拟会话与注单，积分从下一期重新开始累计。操作不可恢复。',
      okText: '清空',
      word: 'CLEAR',
    });
    if (!ok) return;
    try {
      const r = await apiPost('sim/clear', { confirm: 'CLEAR' });
      toast('已清理注单 ' + r.bets + ' 条 / 会话 ' + r.sessions + ' 条');
      loadSimAdmin();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /* ---------------- 设置 ---------------- */
  function fillSettings(settings, secrets) {
    state.settings = settings;
    if (secrets) state.secrets = secrets;
    $$('[data-key]').forEach((el) => {
      const key = el.dataset.key;
      if (!(key in settings)) return;
      if (el.type === 'checkbox') el.checked = !!settings[key];
      else el.value = settings[key] == null ? '' : settings[key];
    });
    if (state.algos) renderAlgoList(settings.algo_disabled);
    updateSwitchBadges();
    const cp = $('#codePrefix');
    if (cp) cp.placeholder = '默认 ' + (settings.code_prefix || 'PC28');
    const pass = $('#set-smtp_pass');
    if (pass) {
      pass.value = '';
      const set = !!(state.secrets && state.secrets.smtp_pass_set);
      pass.placeholder = set ? '已设置 · 留空保持不变' : '请输入 SMTP 密码或授权码';
    }
  }

  /* ---------------- 大屏卡片 / 算法开关 ---------------- */
  const ALGO_GROUPS = [
    { key: 'oe', label: '单双算法' },
    { key: 'bs', label: '大小算法' },
    { key: 'combo', label: '组合算法' },
    { key: 'kill', label: '杀组算法' },
  ];

  function parseAlgoDisabled(txt) {
    const out = { oe: [], bs: [], combo: [], kill: [] };
    if (!txt) return out;
    try {
      const j = JSON.parse(txt);
      for (const k of Object.keys(out)) {
        if (Array.isArray(j[k])) out[k] = j[k].map(String);
      }
    } catch (e) { /* 配置损坏时全部视为启用 */ }
    return out;
  }

  function collectAlgoDisabled() {
    const out = {};
    $$('#algoList input[data-algo]').forEach((el) => {
      if (el.checked) return;
      const key = el.dataset.algo;
      const i = key.indexOf(':');
      const mk = key.slice(0, i);
      (out[mk] = out[mk] || []).push(key.slice(i + 1));
    });
    return out;
  }

  function renderAlgoList(disabledTxt) {
    const box = $('#algoList');
    if (!box) return;
    const cat = state.algos;
    if (!cat) { box.innerHTML = '<div class="algo-empty">算法目录加载中…</div>'; return; }
    const off = parseAlgoDisabled(disabledTxt);
    let html = '';
    for (const g of ALGO_GROUPS) {
      const group = cat[g.key] || { items: [] };
      const items = group.items || [];
      const offSet = new Set(off[g.key] || []);
      const offN = items.filter((it) => offSet.has(String(it.id))).length;
      html += '<div class="algo-group" data-market="' + g.key + '">' +
        '<div class="algo-group-head">' +
          '<div><b>' + esc(g.label) + '</b><span class="ag-meta">共 ' + items.length + ' 个 · 已停用 <i data-off="' + g.key + '">' + offN + '</i></span></div>' +
          '<div class="algo-group-acts">' +
            '<button type="button" class="abtn abtn-line abtn-sm" data-algo-all="' + g.key + '">全开</button>' +
            '<button type="button" class="abtn abtn-line abtn-sm" data-algo-none="' + g.key + '">全停</button>' +
          '</div>' +
        '</div>' +
        '<div class="algo-items">' +
          (items.length ? items.map((it) => {
            const on = !offSet.has(String(it.id));
            return '<label class="algo-item' + (on ? '' : ' is-off') + '" data-algo-item="' + g.key + ':' + esc(it.id) + '">' +
              '<input type="checkbox" data-algo="' + g.key + ':' + esc(it.id) + '"' + (on ? ' checked' : '') + '>' +
              '<span class="ai-name" title="' + esc(it.name) + '">' + esc(it.name) + '</span>' +
              '<span class="ai-id">#' + esc(it.id) + ' · ' + (Number(it.preds) || 0) + ' 期</span>' +
            '</label>';
          }).join('') : '<div class="algo-empty">暂无算法数据（需先抓取上游）</div>') +
        '</div>' +
      '</div>';
    }
    box.innerHTML = html;
    applyAlgoFilter();
    updateSwitchBadges();
  }

  function applyAlgoFilter() {
    const box = $('#algoList');
    if (!box) return;
    const q = String(($('#algoSearch') && $('#algoSearch').value) || '').trim().toLowerCase();
    $$('.algo-item', box).forEach((el) => {
      el.hidden = !!q && !el.textContent.toLowerCase().includes(q);
    });
  }

  function updateSwitchBadges() {
    const cards = $$('[data-key^="card_"]');
    const on = cards.filter((el) => el.checked).length;
    const cardBadge = $('#cardOnBadge');
    if (cardBadge) cardBadge.textContent = '已开启 ' + on + ' / ' + cards.length;
    const offN = $$('#algoList input[data-algo]').filter((el) => !el.checked).length;
    const allN = $$('#algoList input[data-algo]').length;
    const algoBadge = $('#algoOffBadge');
    if (algoBadge) algoBadge.textContent = allN ? '已停用 ' + offN + ' / ' + allN : '—';
    const hint = $('#algoHint');
    if (hint) hint.textContent = allN ? '共 ' + allN + ' 个算法，勾选为启用' : '—';
  }

  function syncAlgoGroupBadges() {
    for (const g of ALGO_GROUPS) {
      const box = $('#algoList [data-off="' + g.key + '"]');
      if (!box) continue;
      const items = $$('#algoList .algo-item input[data-algo^="' + g.key + ':"]');
      box.textContent = items.filter((el) => !el.checked).length;
    }
  }

  async function loadSettings() {
    try {
      const d = await apiGet('settings');
      state.mailDefaultTpl = d.mailTemplateDefault || '';
      if (d.algos) state.algos = d.algos;
      fillSettings(d.settings, d.secrets);
      const tpl = $('#set-mail_template');
      if (tpl && !tpl.value && state.mailDefaultTpl) {
        // 数据库未存模板时，用内置标准模板填充编辑器，便于直接修改与预览
        tpl.value = state.mailDefaultTpl;
      }
      if (state.market) paintMarket('ov', state.market);
      return d;
    } catch (e) {
      toast('设置加载失败：' + e.message, 'error');
    }
  }

  function collectSettings() {
    const out = {};
    $$('[data-key]').forEach((el) => {
      const key = el.dataset.key;
      if (el.type === 'checkbox') out[key] = el.checked;
      else if (el.type === 'number') out[key] = el.value === '' ? 0 : Number(el.value);
      else out[key] = el.value;
    });
    // 算法开关：仅在算法列表已渲染时提交，避免未加载该页签时误清空停用名单
    if ($('#algoList') && $('#algoList').querySelector('input[data-algo]')) {
      out.algo_disabled = JSON.stringify(collectAlgoDisabled());
    }
    // 密码留空表示保持原值
    if (out.smtp_pass === '') delete out.smtp_pass;
    return out;
  }

  async function saveSettings(e, opts) {
    if (e && e.preventDefault) e.preventDefault();
    opts = opts || {};
    const btn = opts.btn || $('#settingsSaveBtn');
    if (btn) { btn.classList.add('is-loading'); btn.disabled = true; }
    try {
      const payload = collectSettings();
      const d = await apiPost('settings', { settings: payload });
      fillSettings(d.settings, d.secrets);
      state.lastSyncAt = Date.now();
      const hint = opts.hint || $('#setSavedHint');
      if (hint) hint.textContent = '已保存于 ' + clockText(Date.now()) + '，设置已立即生效。';
      toast(opts.toastMsg || '设置已保存');
      loadOverview(true);
      return d;
    } catch (err) {
      toast('保存失败：' + err.message, 'error');
      throw err;
    } finally {
      if (btn) { btn.classList.remove('is-loading'); btn.disabled = false; }
    }
  }

  /* ---------------- 邮件提醒 ---------------- */
  async function loadMailStatus() {
    try {
      const st = await apiGet('mail/status');
      const badge = $('#mailStatusBadge');
      const text = $('#mailStatusText');
      if (badge && text) {
        const ok = st.enabled && st.configured;
        badge.className = 'badge ' + (ok ? 'b-green' : 'b-amber');
        text.textContent = st.enabled ? (st.configured ? '已启用' : '待配置 SMTP') : '已关闭';
      }
      const hint = $('#mailLastHint');
      if (hint) {
        if (!st.last) hint.textContent = '尚未发送过提醒。';
        else {
          const when = fmtDT(st.last.at, true);
          const mark = st.last.ok ? '成功' : '失败';
          hint.textContent = '最近发送：' + when + ' · ' + mark + ' · ' + (st.last.msg || '');
        }
      }
    } catch (e) { /* 静默 */ }
  }

  async function previewMail() {
    const btn = $('#mailPreviewBtn');
    const frame = $('#mailPreviewFrame');
    const stateEl = $('#mailPreviewState');
    if (btn) btn.classList.add('is-loading');
    try {
      const tpl = $('#set-mail_template') ? $('#set-mail_template').value : '';
      const d = await apiPost('mail/preview', { template: tpl });
      if (frame) frame.srcdoc = d.html;
      if (stateEl) stateEl.textContent = '预览已更新';
      const wrap = $('.mail-preview-wrap');
      if (wrap) wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (e) {
      toast('预览失败：' + e.message, 'error');
    } finally {
      if (btn) btn.classList.remove('is-loading');
    }
  }

  async function testMail() {
    const btn = $('#mailTestBtn');
    if (btn) { btn.classList.add('is-loading'); btn.disabled = true; }
    try {
      const to = $('#set-mail_to') ? $('#set-mail_to').value.trim() : '';
      await saveSettings(null, { btn: null, hint: $('#mailSavedHint'), toastMsg: '邮件设置已保存' });
      const d = await apiPost('mail/test', { to });
      toast('测试邮件已发送：' + (d.to || []).join(', '));
      loadMailStatus();
    } catch (e) {
      toast('测试发送失败：' + e.message, 'error');
    } finally {
      if (btn) { btn.classList.remove('is-loading'); btn.disabled = false; }
    }
  }

  async function saveMailSettings() {
    const btn = $('#mailSaveBtn');
    try {
      await saveSettings(null, { btn, hint: $('#mailSavedHint'), toastMsg: '邮件设置已保存' });
      loadMailStatus();
    } catch (e) { /* toast 已提示 */ }
  }

  /* ---------------- 同步 ---------------- */
  function renderSyncLog() {
    const el = $('#syncLog');
    if (!state.syncLog.length) {
      el.innerHTML = '<div class="muted">暂无操作记录</div>';
      return;
    }
    el.innerHTML = state.syncLog.map((l) => '<div><span class="t">' + clockText(l.at) + '</span><span class="' +
      (l.ok ? 'ok' : 'err') + '">' + (l.ok ? '✓ ' : '✗ ') + esc(l.msg) + '</span></div>').join('');
  }

  function pushSyncLog(ok, msg) {
    state.syncLog.unshift({ at: Date.now(), ok, msg });
    if (state.syncLog.length > 50) state.syncLog.pop();
    renderSyncLog();
  }

  async function loadSyncInfo(silent) {
    try {
      const d = await apiGet('overview');
      state.market = d.market;
      state.offset = d.market.now - Date.now();
      paintMarket('sync', d.market);
      paintMarket('ov', d.market);
      const s = d.settings;
      $('#syncDrawState').innerHTML = s.draw_sync_enabled ? '<span class="badge b-green">自动</span>' : '<span class="badge b-gray">已关闭</span>';
      $('#syncDrawInterval').textContent = s.draw_sync_interval + ' 秒';
      $('#syncFormulaState').innerHTML = s.formula_sync_enabled ? '<span class="badge b-green">自动</span>' : '<span class="badge b-gray">已关闭</span>';
      $('#syncFormulaInterval').textContent = s.formula_refresh_interval + ' 秒';
      $('#syncCoverage').textContent = d.draws.coverage.days + ' 天 / ' + num(d.draws.total) + ' 期';
      $('#syncLast').textContent = d.draws.lastSync ? d.draws.lastSync.slice(5, 19) : '—';
      updateRemain();
      return d;
    } catch (e) {
      if (!silent) toast('同步信息加载失败：' + e.message, 'error');
    }
  }

  function syncDisabledHint() {
    const m = state.market;
    if (m && m.closed) {
      toast('当前休市中（' + m.start + '–' + m.end + '），已停止上游拉取', 'error');
      return true;
    }
    return false;
  }

  async function syncNow() {
    if (syncDisabledHint()) return;
    const btn = $('#syncNowBtn');
    btn.classList.add('is-loading');
    try {
      const r = await apiPost('sync', {});
      const msg = '同步完成：新增 ' + r.added + ' 条，共 ' + num(r.total) + ' 条，耗时 ' + r.elapsed + 's';
      toast(msg);
      pushSyncLog(true, msg);
      loadSyncInfo(true);
      loadOverview(true);
    } catch (e) {
      pushSyncLog(false, e.message);
      toast(e.message, 'error');
    } finally {
      btn.classList.remove('is-loading');
    }
  }

  async function syncBackfill() {
    if (syncDisabledHint()) return;
    const days = Math.max(1, Math.min(30, Number($('#syncDays').value) || 3));
    const btn = $('#syncBackfillBtn');
    btn.classList.add('is-loading');
    try {
      const r = await apiPost('sync', { days });
      const msg = '回补 ' + days + ' 天完成：新增 ' + r.added + ' 条，共 ' + num(r.total) + ' 条';
      toast(msg);
      pushSyncLog(true, msg);
      loadSyncInfo(true);
      loadOverview(true);
    } catch (e) {
      pushSyncLog(false, e.message);
      toast(e.message, 'error');
    } finally {
      btn.classList.remove('is-loading');
    }
  }

  async function syncFormulas() {
    if (syncDisabledHint()) return;
    const btn = $('#syncFormulaBtn');
    btn.classList.add('is-loading');
    try {
      await apiPost('formulas/refresh', {});
      const msg = '算法数据已刷新（开奖同步可能稍后自动触发）';
      toast(msg);
      pushSyncLog(true, msg);
      loadSyncInfo(true);
    } catch (e) {
      pushSyncLog(false, e.message);
      toast(e.message, 'error');
    } finally {
      btn.classList.remove('is-loading');
    }
  }

  /* ---------------- 数据库 ---------------- */
  function tableRow(t) {
    const hint = t.hint ? '<div class="db-tbl-hint">' + esc(t.hint) + '</div>' : '';
    const op = t.action && t.key
      ? '<button type="button" class="abtn abtn-danger abtn-sm" data-db-clear="' + esc(t.key) +
        '" data-db-label="' + esc(t.label) + '" data-db-hint="' + esc(t.hint || '') + '">' +
        esc(t.action) + '</button>'
      : '<span class="muted">—</span>';
    return '<tr><td><div class="db-tbl-name">' + esc(t.label) +
      ' <span class="muted mono">' + esc(t.name) + '</span>' + hint + '</div></td>' +
      '<td class="num ta-right">' + num(t.rows) + '</td>' +
      '<td class="ta-right">' + op + '</td></tr>';
  }

  async function loadDb() {
    try {
      const d = await apiGet('db');
      $('#dbFiles').innerHTML = d.files.map((f) =>
        fileRow(f.label, f.name, f.size, f.exists)).join('');
      const rows = []
        .concat(d.appTables.map(tableRow))
        .concat(d.predictionTables.map(tableRow));
      $('#dbTables').innerHTML = rows.join('') || '<tr><td colspan="3" class="empty-row">暂无数据表</td></tr>';
      $('#dbBackupCount').textContent = '共 ' + d.backups.length + ' 份';
      $('#dbBackups').innerHTML = d.backups.length
        ? d.backups.map((b) => '<tr><td class="mono">' + esc(b.name) + '</td><td class="mono muted">' + fmtDT(b.at, true) + '</td><td class="num ta-right">' + fmtBytes(b.size) + '</td></tr>').join('')
        : '<tr><td colspan="3" class="empty-row">暂无备份</td></tr>';
    } catch (e) {
      toast('数据库信息加载失败：' + e.message, 'error');
    }
  }

  async function dbBackup() {
    const btn = $('#dbBackupBtn');
    btn.classList.add('is-loading');
    try {
      const r = await apiPost('db/backup', {});
      toast('备份完成：' + r.dir + '（' + fmtBytes(r.size) + '）');
      loadDb();
    } catch (e) {
      toast('备份失败：' + e.message, 'error');
    } finally {
      btn.classList.remove('is-loading');
    }
  }

  async function dbVacuum() {
    const ok = await askConfirm({
      title: '压缩数据库',
      msg: '将对平台库与预测库执行 VACUUM，可能短暂锁定数据库，建议低峰期操作。',
      okText: '开始压缩',
    });
    if (!ok) return;
    const btn = $('#dbVacuumBtn');
    btn.classList.add('is-loading');
    try {
      const r = await apiPost('db/vacuum', {});
      toast('压缩完成：平台库 ' + fmtBytes(r.appDb) + ' · 预测库 ' + fmtBytes(r.predictionDb));
      loadDb();
    } catch (e) {
      toast('压缩失败：' + e.message, 'error');
    } finally {
      btn.classList.remove('is-loading');
    }
  }

  async function dbPrune() {
    const days = Math.max(1, Math.min(365, Number($('#dbPruneDays').value) || 40));
    const ok = await askConfirm({
      title: '清理开奖数据',
      msg: '将删除 ' + days + ' 天之前的开奖记录，操作不可恢复。预测账本不受影响。',
      okText: '清理',
      word: 'PRUNE',
    });
    if (!ok) return;
    try {
      const r = await apiPost('db/prune', { days });
      toast('清理完成：删除 ' + r.removed + ' 条，剩余 ' + r.after + ' 条');
      loadDb();
      loadOverview(true);
    } catch (e) {
      toast('清理失败：' + e.message, 'error');
    }
  }

  async function dbClearTable(btn) {
    const table = btn.dataset.dbClear;
    const label = btn.dataset.dbLabel || table;
    const hint = btn.dataset.dbHint || '';
    const ok = await askConfirm({
      title: '清理数据表',
      sub: 'TABLE · ' + String(table).toUpperCase(),
      msg: '将清空「' + label + '」：' + hint + '。此操作不可恢复，建议先在数据库文件处备份。',
      okText: '确认清理',
      word: 'CLEAR',
    });
    if (!ok) return;
    btn.classList.add('is-loading');
    try {
      const r = await apiPost('db/table/clear', { table, confirm: 'CLEAR' });
      toast('已清理 ' + label + ' ' + num(r.cleared) + ' 条' + (r.note ? ' · ' + r.note : ''));
      loadDb();
      loadOverview(true);
      if (table === 'settings') loadSettings();
    } catch (e) {
      toast('清理失败：' + e.message, 'error');
    } finally {
      btn.classList.remove('is-loading');
    }
  }

  /* ---------------- 服务器 ---------------- */
  async function loadServer(silent) {
    try {
      const d = await apiGet('server');
      const kv = [
        ['主机名', d.host], ['操作系统', d.platform + ' ' + d.release], ['架构', d.arch],
        ['Node', d.node], ['时区', d.timezone], ['进程 PID', d.pid],
      ];
      $('#serverKv').innerHTML = kv.map((x) =>
        '<div class="kv"><span>' + x[0] + '</span><b class="mono">' + esc(x[1]) + '</b></div>').join('');

      const detail = [
        ['启动时间', fmtDT(d.startedAt, true)], ['运行时长', fmtUptime(d.uptime)],
        ['CPU 型号', d.cpu.model], ['工作目录', d.cwd], ['数据目录', d.data.dir],
        ['数据占用', d.data.sizeText || fmtBytes(d.data.size)], ['备份数量', d.data.backups + ' 份'],
        ['磁盘路径', d.disk ? d.disk.path : '—'], ['磁盘可用', d.disk ? d.disk.freeText : '—'],
        ['磁盘总量', d.disk ? d.disk.totalText : '—'],
      ];
      $('#serverDetail').innerHTML = detail.map((x) =>
        '<div class="kv"><span>' + x[0] + '</span><b class="mono">' + esc(x[1]) + '</b></div>').join('');

      $('#srvRss').textContent = d.memory.rssText;
      $('#srvRssBar').style.width = Math.min(100, (d.memory.rss / d.memory.sysTotal) * 100).toFixed(1) + '%';
      const memUsed = d.memory.sysTotal - d.memory.sysFree;
      const memPct = d.memory.sysTotal ? Math.round((memUsed / d.memory.sysTotal) * 100) : 0;
      $('#srvMem').textContent = fmtBytes(memUsed) + ' / ' + d.memory.sysTotalText + '（' + memPct + '%）';
      $('#srvMemBar').style.width = memPct + '%';
      if (d.disk) {
        $('#srvDisk').textContent = d.disk.usedText + ' / ' + d.disk.totalText + '（' + d.disk.usedPct + '%）';
        $('#srvDiskBar').style.width = d.disk.usedPct + '%';
        $('#srvDiskMeter').className = 'meter' + (d.disk.usedPct >= 90 ? ' danger' : d.disk.usedPct >= 75 ? ' warn' : '');
      }
      $('#srvCores').textContent = d.cpu.cores + ' 核';
      $('#srvLoad').textContent = [d.cpu.load1, d.cpu.load5, d.cpu.load15].map((n) => Number(n).toFixed(2)).join(' / ');
      $('#srvDataSize').textContent = d.data.sizeText || fmtBytes(d.data.size);

      $('#srvDrawSync').innerHTML = d.service.drawSync ? '<span class="badge b-green">自动 · ' + d.service.drawInterval + 's</span>' : '<span class="badge b-gray">已关闭</span>';
      $('#srvFormulaSync').innerHTML = d.service.formulaSync ? '<span class="badge b-green">自动 · ' + d.service.formulaInterval + 's</span>' : '<span class="badge b-gray">已关闭</span>';
      $('#srvRequireLogin').innerHTML = d.service.requireLogin ? '<span class="badge b-green">已开启</span>' : '<span class="badge b-amber">已关闭</span>';
    } catch (e) {
      if (!silent) toast('服务器信息加载失败：' + e.message, 'error');
    }
  }

  /* ---------------- Tab ---------------- */
  function switchTab(tab) {
    if (!TABS[tab]) tab = 'overview';
    state.tab = tab;
    $$('.as-nav button[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.tab-panel').forEach((p) => p.classList.toggle('is-active', p.dataset.panel === tab));
    $('#tabTitle').textContent = TABS[tab].title;
    $('#tabTag').textContent = TABS[tab].tag;
    document.title = TABS[tab].title + ' | 后台管理 · 52中枢';
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
    document.body.classList.remove('side-open');

    if (tab === 'overview') loadOverview();
    else if (tab === 'users') loadUsers();
    else if (tab === 'codes') loadCodes();
    else if (tab === 'logs') { loadLogs(); loadRhythmLedger(); }
    else if (tab === 'builtin') loadBuiltin();
    else if (tab === 'sim') { loadSettings(); loadSimAdmin(); }
    else if (tab === 'algos') loadSettings();
    else if (tab === 'mail') { loadSettings().then(() => { loadMailStatus(); if ($('#mailPreviewState')) $('#mailPreviewState').textContent = '尚未预览'; }); }
    else if (tab === 'settings') { loadSettings(); }
    else if (tab === 'sync') loadSyncInfo();
    else if (tab === 'db') loadDb();
    else if (tab === 'server') loadServer();
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    $$('.as-nav button[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    $$('[data-goto]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.goto)));

    $('#sideToggle').addEventListener('click', () => document.body.classList.add('side-open'));
    $('#sideMask').addEventListener('click', () => document.body.classList.remove('side-open'));

    $('#logoutBtn').addEventListener('click', async () => {
      try {
        await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      } catch (e) { /* ignore */ }
      location.href = '/login.html';
    });

    $('#topRefresh').addEventListener('click', () => switchTab(state.tab));
    $('#ovSyncBtn').addEventListener('click', syncNow);
    $('#ovBackupBtn').addEventListener('click', dbBackup);

    // 用户
    $('#userSearch').addEventListener('input', debounce(function () {
      state.users.q = this.value.trim();
      state.users.page = 1;
      loadUsers();
    }, 300));
    $('#userStatus').addEventListener('change', function () {
      state.users.status = this.value; state.users.page = 1; loadUsers();
    });
    $('#userRole').addEventListener('change', function () {
      state.users.role = this.value; state.users.page = 1; loadUsers();
    });
    $('#userRefresh').addEventListener('click', loadUsers);
    $('#userCreateBtn').addEventListener('click', () => {
      $('#createUserForm').reset();
      openModal('createUserModal');
      setTimeout(() => $('#cuUsername').focus(), 80);
    });
    $('#createUserForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#cuSubmit');
      btn.classList.add('is-loading');
      try {
        await apiPost('user/create', {
          username: $('#cuUsername').value.trim(),
          password: $('#cuPassword').value,
          role: $('#cuRole').value,
          status: $('#cuStatus').value,
          email: $('#cuEmail').value.trim(),
          note: $('#cuNote').value.trim(),
        });
        toast('用户已创建');
        closeModal('createUserModal');
        loadUsers();
        loadOverview(true);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.classList.remove('is-loading');
      }
    });
    $('#userBody').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const id = Number(b.dataset.id);
      const act = b.dataset.act;
      if (act === 'detail') openUserDetail(id);
      else if (act === 'toggle') toggleUser(id, b.dataset.status);
      else if (act === 'reset') resetUserPassword(id, b.dataset.name);
      else if (act === 'delete') deleteUser(id, b.dataset.name);
    });
    $('#userModalBody').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-uact]');
      if (!b) return;
      const id = Number(b.dataset.id);
      const act = b.dataset.uact;
      if (act === 'toggle') toggleUser(id, b.dataset.status);
      else if (act === 'reset') resetUserPassword(id, b.dataset.name);
      else if (act === 'delete') deleteUser(id, b.dataset.name);
    });

    // 授权码
    const codePrefix = $('#codePrefix');
    if (codePrefix) codePrefix.addEventListener('input', () => {
      const pos = codePrefix.selectionStart;
      codePrefix.value = codePrefix.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      codePrefix.setSelectionRange(pos, pos);
    });
    $('#codeForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#codeGenBtn');
      const prefix = codePrefix ? codePrefix.value.trim() : '';
      if (prefix && !/^[A-Z0-9]{2,12}$/.test(prefix)) {
        toast('授权码前缀需为 2–12 位字母或数字', 'error');
        return;
      }
      btn.classList.add('is-loading');
      try {
        const d = await apiPost('codes/create', {
          prefix,
          count: Number($('#codeCount').value),
          maxUses: Number($('#codeUses').value),
          days: Number($('#codeDays').value),
          note: $('#codeNote').value.trim(),
        });
        toast(d.msg || '生成成功');
        const box = $('#codeResult');
        box.hidden = false;
        $('#codeResultList').innerHTML = d.codes.map((c) =>
          '<div class="file-item"><span class="chip-code" data-copy="' + esc(c) + '">' + esc(c) + '</span>' +
          '<span class="spacer" style="flex:1"></span>' +
          '<button type="button" class="abtn abtn-line abtn-sm" data-copy="' + esc(c) + '">复制</button></div>').join('');
        state.lastCodes = d.codes;
        loadCodes();
        loadOverview(true);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.classList.remove('is-loading');
      }
    });
    $('#codeCopyAll').addEventListener('click', () => {
      if (state.lastCodes && state.lastCodes.length) copyText(state.lastCodes.join('\n'));
    });
    $('#codeSearch').addEventListener('input', debounce(function () {
      state.codes.q = this.value.trim();
      state.codes.page = 1;
      loadCodes();
    }, 300));
    $('#codeStatus').addEventListener('change', function () {
      state.codes.status = this.value; state.codes.page = 1; loadCodes();
    });
    $('#codeRefresh').addEventListener('click', loadCodes);
    $('#codeBody').addEventListener('click', (e) => {
      const copyEl = e.target.closest('[data-copy]');
      if (copyEl) { copyText(copyEl.dataset.copy); return; }
      const b = e.target.closest('button[data-cact]');
      if (!b) return;
      if (b.dataset.cact === 'copy') copyText(b.dataset.code);
      else if (b.dataset.cact === 'toggle') toggleCode(Number(b.dataset.id), b.dataset.active === '1');
      else if (b.dataset.cact === 'delete') deleteCode(Number(b.dataset.id), b.dataset.code);
    });
    $('#codeResultList').addEventListener('click', (e) => {
      const el = e.target.closest('[data-copy]');
      if (el) copyText(el.dataset.copy);
    });

    // 日志
    $('#logMarket').addEventListener('change', function () {
      state.logs.market = this.value; state.logs.page = 1; loadLogs();
    });
    $('#logResult').addEventListener('change', function () {
      state.logs.result = this.value; state.logs.page = 1; loadLogs();
    });
    $('#logSearch').addEventListener('input', debounce(function () {
      state.logs.q = this.value.trim();
      state.logs.page = 1;
      loadLogs();
    }, 300));
    $('#logRefresh').addEventListener('click', loadLogs);
    $('#biRefresh').addEventListener('click', loadBuiltin);
    $('#biClearBtn').addEventListener('click', clearBuiltinLogs);
    $('#pjRefresh').addEventListener('click', loadBuiltin);
    $('#pjClearBtn').addEventListener('click', clearProjectionLogs);
    $('#pjBody').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pj]');
      if (!btn) return;
      const id = Number(btn.dataset.pj);
      if (pjOpen.has(id)) pjOpen.delete(id); else pjOpen.add(id);
      if (pjCache) renderProjectionAdmin(pjCache);
    });
    $('#logClearBtn').addEventListener('click', clearLogs);
    $('#rhythmRefreshBtn').addEventListener('click', () => { state.rhythmLog.page = 1; loadRhythmLedger(); });
    $('#rhythmClearBtn').addEventListener('click', clearRhythmLedger);

    // 设置
    $('#settingsForm').addEventListener('submit', saveSettings);

    // 显示与算法
    if ($('#algosSaveBtn')) {
      $('#algosSaveBtn').addEventListener('click', async () => {
        const cards = $$('[data-key^="card_"]');
        if (cards.length && cards.every((el) => !el.checked)) {
          const ok = await askConfirm({
            title: '全部卡片已关闭',
            sub: 'ALL CARDS OFF',
            msg: '保存后大屏将只保留顶部 KPI 概览与上游算法面板，确定继续？',
            okText: '仍然保存',
          });
          if (!ok) return;
        }
        saveSettings(null, { btn: $('#algosSaveBtn'), hint: $('#algosSavedHint'), toastMsg: '显示与算法已保存' });
      });
    }
    $$('[data-card-all], [data-card-none]').forEach((btn) => btn.addEventListener('click', () => {
      const on = btn.hasAttribute('data-card-all');
      $$('[data-key^="card_"]').forEach((el) => { el.checked = on; });
      updateSwitchBadges();
    }));
    if ($('#algoList')) {
      $('#algoList').addEventListener('change', (e) => {
        const input = e.target.closest('input[data-algo]');
        if (!input) return;
        const item = input.closest('.algo-item');
        if (item) item.classList.toggle('is-off', !input.checked);
        syncAlgoGroupBadges();
        updateSwitchBadges();
      });
      $('#algoList').addEventListener('click', (e) => {
        const allBtn = e.target.closest('[data-algo-all]');
        const noneBtn = e.target.closest('[data-algo-none]');
        const btn = allBtn || noneBtn;
        if (!btn) return;
        const mk = allBtn ? allBtn.dataset.algoAll : noneBtn.dataset.algoNone;
        const on = !!allBtn;
        $$('#algoList input[data-algo^="' + mk + ':"]').forEach((el) => {
          el.checked = on;
          const item = el.closest('.algo-item');
          if (item) item.classList.toggle('is-off', !on);
        });
        syncAlgoGroupBadges();
        updateSwitchBadges();
      });
    }
    if ($('#algoSearch')) $('#algoSearch').addEventListener('input', applyAlgoFilter);
    $$('[data-key^="card_"]').forEach((el) => el.addEventListener('change', updateSwitchBadges));

    // 模拟投注
    if ($('#simSaveBtn')) {
      $('#simSaveBtn').addEventListener('click', () => {
        saveSettings(null, { btn: $('#simSaveBtn'), hint: $('#simSavedHint'), toastMsg: '模拟投注设置已保存' });
      });
    }
    if ($('#simAdminRefresh')) $('#simAdminRefresh').addEventListener('click', loadSimAdmin);
    if ($('#simClearBtn')) $('#simClearBtn').addEventListener('click', clearSimData);
    if ($('#simSessBody')) {
      $('#simSessBody').addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-sim-bets]');
        if (btn) openSimBets(Number(btn.dataset.simBets) || 0, btn.dataset.name);
      });
    }
    if ($('#simLaneDetailBody')) {
      $('#simLaneDetailBody').addEventListener('click', (e) => {
        const tr = e.target.closest('tr.sld-row[data-sim-lane]');
        if (!tr) return;
        const lane = tr.dataset.simLane;
        state.simAdmin.sessLane = state.simAdmin.sessLane === lane ? '' : lane;
        $$('#simLaneDetailBody tr.sld-row').forEach((el) => el.classList.toggle('is-filtered', el.dataset.simLane === state.simAdmin.sessLane));
        renderSimSessions(state.simAdmin.recent || []);
      });
    }
    if ($('#simLaneFilterClear')) {
      $('#simLaneFilterClear').addEventListener('click', () => {
        state.simAdmin.sessLane = '';
        $$('#simLaneDetailBody tr.sld-row').forEach((el) => el.classList.remove('is-filtered'));
        renderSimSessions(state.simAdmin.recent || []);
      });
    }
    // 规则说明折叠
    if ($('#simRuleToggle')) {
      $('#simRuleToggle').addEventListener('click', () => {
        const body = $('#simRuleBody');
        if (!body) return;
        const on = body.hidden;
        body.hidden = !on;
        $('#simRuleToggle').textContent = on ? '收起' : '规则详情';
      });
    }
    // 模拟投注子页签切换
    if ($('#simTabNav')) {
      $('#simTabNav').addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-simtab]');
        if (!btn) return;
        const key = btn.dataset.simtab;
        $$('#simTabNav .sim-tab-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
        $$('.tab-panel[data-panel=sim] [data-simtab-panel]').forEach((p) => {
          const on = p.dataset.simtabPanel === key;
          p.hidden = !on;
          p.classList.toggle('is-active', on);
        });
      });
    }

    // 邮件提醒
    if ($('#mailSaveBtn')) $('#mailSaveBtn').addEventListener('click', saveMailSettings);
    if ($('#mailPreviewBtn')) $('#mailPreviewBtn').addEventListener('click', previewMail);
    if ($('#mailTestBtn')) $('#mailTestBtn').addEventListener('click', testMail);
    if ($('#mailResetTpl')) $('#mailResetTpl').addEventListener('click', async () => {
      const ok = await askConfirm({
        title: '恢复内置模板',
        msg: '将编辑器内容替换为系统内置的标准美化模板。',
        okText: '恢复',
      });
      if (!ok) return;
      const el = $('#set-mail_template');
      if (el) el.value = state.mailDefaultTpl || '';
      toast('已恢复内置模板，保存后生效');
    });

    // 同步
    $('#syncNowBtn').addEventListener('click', syncNow);
    $('#syncBackfillBtn').addEventListener('click', syncBackfill);
    $('#syncFormulaBtn').addEventListener('click', syncFormulas);
    $('#syncLogClear').addEventListener('click', () => { state.syncLog = []; renderSyncLog(); });

    // 数据库
    $('#dbRefresh').addEventListener('click', loadDb);
    $('#dbTables').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-db-clear]');
      if (btn) dbClearTable(btn);
    });
    $('#dbBackupBtn').addEventListener('click', dbBackup);
    $('#dbVacuumBtn').addEventListener('click', dbVacuum);
    $('#dbPruneBtn').addEventListener('click', dbPrune);

    // 服务器
    $('#serverRefresh').addEventListener('click', () => loadServer());

    // 弹框关闭
    $$('[data-close]').forEach((b) => b.addEventListener('click', () => closeModal(b.dataset.close)));
    $$('.amodal-mask').forEach((m) => m.addEventListener('click', (e) => {
      if (e.target === m) closeModal(m.id);
    }));
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const open = $$('.amodal-mask').filter((m) => !m.hidden);
      if (open.length) closeModal(open[open.length - 1].id);
    });

    $('#confirmOk').addEventListener('click', () => {
      const wrap = $('#confirmPhraseWrap');
      if (!wrap.hidden) {
        const word = $('#confirmPhraseWord').textContent;
        if ($('#confirmPhrase').value.trim() !== word) {
          toast('确认口令不正确', 'error');
          return;
        }
      }
      const r = state.confirmResolve; state.confirmResolve = null;
      closeModal('confirmModal');
      if (r) r(true);
    });
    $('#confirmCancel').addEventListener('click', () => closeModal('confirmModal'));

    $('#promptOk').addEventListener('click', () => {
      const v = $('#promptInput').value;
      const r = state.promptResolve; state.promptResolve = null;
      closeModal('promptModal');
      if (r) r(v);
    });
    $('#promptCancel').addEventListener('click', () => closeModal('promptModal'));
    $('#promptInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('#promptOk').click(); }
    });

    window.addEventListener('hashchange', () => {
      const tab = (location.hash || '').replace('#', '');
      if (TABS[tab] && tab !== state.tab) switchTab(tab);
    });
  }

  let debounceTimer = null;
  function debounce(fn, ms) {
    return function () {
      const args = arguments;
      const self = this;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => fn.apply(self, args), ms);
    };
  }

  /* ---------------- 启动 ---------------- */
  function startTimers() {
    if (state.ticker) clearInterval(state.ticker);
    state.ticker = setInterval(updateRemain, 1000);
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    state.refreshTimer = setInterval(() => {
      if (document.hidden) return;
      if (state.tab === 'overview') loadOverview(true);
      else if (state.tab === 'server') loadServer(true);
      else if (state.tab === 'sync') loadSyncInfo(true);
      else if (state.tab === 'sim') loadSimAdmin();
    }, 30000);
  }

  async function boot() {
    bind();
    try {
      const me = await fetch('/api/auth/me', { cache: 'no-store' }).then((r) => r.json());
      if (!me || !me.user) { location.replace('/login.html?next=%2Fadmin.html'); return; }
      if (me.user.role !== 'admin') { location.replace('/'); return; }
      state.me = me.user;
      $('#userName').textContent = me.user.username;
      $('#userRole').textContent = '管理员 · ID ' + me.user.id;
      $('#userAvatar').textContent = (me.user.username || 'A').slice(0, 1).toUpperCase();
    } catch (e) {
      location.replace('/login.html?next=%2Fadmin.html');
      return;
    }
    renderSyncLog();
    apiGet('settings').then((d) => { if (d.algos) state.algos = d.algos; fillSettings(d.settings, d.secrets); }).catch(() => {});
    const tab = (location.hash || '').replace('#', '');
    const target = TABS[tab] ? tab : 'overview';
    switchTab(target);
    if (target !== 'overview') loadMarketState();
    startTimers();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
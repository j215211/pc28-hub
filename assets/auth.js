/* ============================================================
   登录 / 注册 / 维护页 — 交互逻辑
   ============================================================ */
(function () {
  'use strict';

  const $ = (s, el) => (el || document).querySelector(s);
  const pad2 = (n) => String(n).padStart(2, '0');

  const page = document.body.dataset.page || 'login';
  const params = new URLSearchParams(location.search);
  const nextUrl = (() => {
    const n = params.get('next') || '';
    return n.charAt(0) === '/' && n.charAt(1) !== '/' ? n : '';
  })();

  let status = null;

  function toast(msg, type) {
    const stack = $('#toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' error' : '');
    el.innerHTML = '<i class="t-dot"></i><span></span>';
    el.lastElementChild.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 3400);
  }

  function alertBox(msg, type) {
    const el = $('#authAlert');
    if (!el) return;
    if (!msg) { el.className = 'aalert'; el.textContent = ''; return; }
    el.className = 'aalert ' + (type || 'info') + ' show';
    el.textContent = msg;
  }

  async function post(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      cache: 'no-store',
    });
    let j = null;
    try { j = await res.json(); } catch (e) { /* ignore */ }
    if (!res.ok || (j && j.ok === false)) {
      throw new Error((j && j.msg) || ('请求失败（HTTP ' + res.status + '）'));
    }
    return j || { ok: true };
  }

  async function loadStatus() {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (!res.ok) throw new Error('服务器响应异常（HTTP ' + res.status + '）');
    return res.json();
  }

  /* 登录/注册/维护页展示的站点文案统一脱敏，避免出现敏感词 */
  const SENSITIVE = [
    [/开奖数据中枢/g, '数据中枢'],
    [/开奖数据/g, '数据'],
    [/开奖/g, '数据'],
    [/预测/g, '分析'],
    [/KENO\s*28/gi, 'DATA'],
    [/PC\s*28/gi, 'DATA'],
    [/加拿大/g, ''],
    [/彩票/g, '数据'],
    [/博彩/g, ''],
    [/投注|下注/g, ''],
    [/赔率|返奖/g, ''],
    [/休市/g, '暂停采集'],
  ];

  function cleanText(v) {
    let s = String(v == null ? '' : v);
    for (const rule of SENSITIVE) s = s.replace(rule[0], rule[1]);
    return s.replace(/\s{2,}/g, ' ').trim();
  }

  function marketText(m) {
    if (!m) return '—';
    return m.closed ? '暂停采集 · ' + m.end + ' 恢复' : '采集中';
  }

  function fillAside(st) {
    const mk = $('#asMarket');
    if (mk && st.market) {
      mk.textContent = marketText(st.market);
      mk.classList.toggle('is-closed', !!st.market.closed);
      mk.title = cleanText(st.market.hint || '');
    }
    const dr = $('#asDraws');
    if (dr && st.draws) dr.textContent = Number(st.draws.total || 0).toLocaleString('zh-CN') + ' 条';
    const sy = $('#asSync');
    if (sy && st.draws) {
      const v = st.draws.lastSync || '';
      sy.textContent = v ? v.slice(5, 16) : '—';
      if (v) sy.title = v;
    }
    const rg = $('#asReg');
    if (rg) rg.textContent = st.allowRegister ? '开放中' : '已关闭';

    if (page === 'login' || page === 'register') {
      const name = cleanText(st.siteName) || '52·数据中枢';
      document.title = (page === 'login' ? '登录' : '注册') + ' | ' + name;
    }

    const notice = cleanText(st.notice);
    if (st.noticeEnabled && notice && $('#authAlert') && $('#authAlert').className.indexOf('show') < 0) {
      alertBox('公告：' + notice, 'info');
    }
  }

  function bindToggles() {
    document.querySelectorAll('[data-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.toggle);
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
      });
    });
  }

  function setLoading(btn, on, text) {
    if (!btn) return;
    btn.classList.toggle('is-loading', !!on);
    btn.disabled = !!on;
    if (text) btn.textContent = text;
  }

  /* ---------------- 登录 / 首次初始化 ---------------- */
  function initLogin(st) {
    const form = $('#authForm');
    if (!form) return;
    const btn = $('#submitBtn');
    const firstRun = !st.hasUsers;
    const setupMode = firstRun;

    if (setupMode) {
      $('#authTag').textContent = 'FIRST RUN';
      $('#authTitle').textContent = '创建管理员';
      $('#authSub').textContent = '系统首次启动，请设置管理员账号后进入后台';
      $('#firstNote').classList.add('show');
      $('#confirmField').hidden = false;
      $('#setupHint').hidden = false;
      $('#password').setAttribute('autocomplete', 'new-password');
      btn.textContent = '创建管理员并登录';
      const links = $('#authLinks');
      if (links) links.hidden = true;
      document.title = '初始化 | ' + (cleanText(st.siteName) || '52·数据中枢');
    } else {
      if (st.maintenance) alertBox('系统维护中：' + (st.maintenanceMsg || ''), 'warn');
      else if (params.get('registered')) alertBox('注册成功，请使用新账号登录。', 'ok');
      else if (nextUrl) alertBox('请先登录后继续访问。', 'info');
      const links = $('#authLinks');
      if (links && !st.allowRegister) links.hidden = true;
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      alertBox('');
      const username = $('#username').value.trim();
      const password = $('#password').value;
      if (!username || !password) return alertBox('请输入用户名和密码', 'error');

      if (setupMode) {
        const pw2 = $('#password2').value;
        if (password.length < 6) return alertBox('管理员密码至少 6 位', 'error');
        if (password !== pw2) return alertBox('两次输入的密码不一致', 'error');
      }

      setLoading(btn, true);
      try {
        if (setupMode) {
          await post('/api/auth/setup', { username, password });
          toast('管理员已创建，正在进入后台');
          setTimeout(() => { location.href = '/admin.html'; }, 500);
        } else {
          const r = await post('/api/auth/login', { username, password });
          toast('欢迎回来，' + r.user.username);
          const to = nextUrl || '/';
          setTimeout(() => { location.href = to; }, 260);
        }
      } catch (err) {
        alertBox(err.message, 'error');
        setLoading(btn, false, setupMode ? '创建管理员并登录' : '登录');
      }
    });
  }

  /* ---------------- 注册 ---------------- */
  function initRegister(st) {
    const form = $('#registerForm');
    if (!form) return;
    const btn = $('#submitBtn');

    if (!st.hasUsers) {
      location.replace('/login.html');
      return;
    }
    if (!st.allowRegister) {
      alertBox('当前未开放注册。请联系管理员获取授权码，或等待管理员开启注册通道。', 'warn');
      form.hidden = true;
      return;
    }
    if (st.maintenance) {
      alertBox('系统维护中，注册暂时不可用。', 'warn');
      form.hidden = true;
      return;
    }

    const codeEl = $('#code');
    codeEl.addEventListener('input', () => {
      const pos = codeEl.selectionStart;
      codeEl.value = codeEl.value.toUpperCase().replace(/[^A-Z0-9-]/g, '');
      codeEl.setSelectionRange(pos, pos);
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      alertBox('');
      const code = codeEl.value.trim().toUpperCase();
      const username = $('#username').value.trim();
      const password = $('#password').value;
      const pw2 = $('#password2').value;
      const email = $('#email').value.trim();

      if (!code) return alertBox('请填写授权码', 'error');
      if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) return alertBox('用户名需为 3–20 位中文、字母、数字或下划线', 'error');
      if (password.length < 6) return alertBox('密码至少 6 位', 'error');
      if (password !== pw2) return alertBox('两次输入的密码不一致', 'error');

      setLoading(btn, true);
      try {
        await post('/api/auth/register', { code, username, password, email });
        alertBox('注册成功，即将前往登录页…', 'ok');
        toast('注册成功');
        setTimeout(() => { location.href = '/login.html?registered=1'; }, 1100);
      } catch (err) {
        alertBox(err.message, 'error');
        setLoading(btn, false, '注册账号');
      }
    });
  }

  /* ---------------- 维护页 ---------------- */
  function initMaintenance(st) {
    const box = $('#mtMsg');
    if (box) box.textContent = cleanText(st.maintenanceMsg) || '系统维护中，预计稍后恢复。';
    const act = $('#mtAction');
    if (act) {
      if (st.user && st.user.role === 'admin') {
        act.href = '/admin.html';
        act.textContent = '进入后台管理';
      } else {
        act.href = '/login.html?next=/';
        act.textContent = '管理员登录';
      }
    }
    const reset = $('#mtReset');
    if (reset) reset.textContent = st.market && st.market.closed
      ? '暂停采集中 · ' + st.market.end + ' 恢复上游采集'
      : '上游采集进行中';

    setInterval(async () => {
      try {
        const s2 = await loadStatus();
        if (!s2.maintenance) location.reload();
      } catch (e) { /* ignore */ }
    }, 20000);
  }

  async function init() {
    bindToggles();
    try {
      status = await loadStatus();
      fillAside(status);
      if (page === 'login') initLogin(status);
      else if (page === 'register') initRegister(status);
      else if (page === 'maintenance') initMaintenance(status);
    } catch (e) {
      alertBox('无法连接服务器：' + e.message + '。请确认 Node 服务已启动。', 'error');
      const btn = $('#submitBtn');
      if (btn) btn.disabled = true;
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
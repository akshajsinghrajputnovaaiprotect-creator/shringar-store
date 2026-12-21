/* Gopal Ghar customer layer: Google/email login, order history,
   app install, order notifications and the payment success celebration. */
(function () {
  'use strict';

  var SB_URL = 'https://tfwuljybxahryblyerak.supabase.co';
  var SB_KEY = 'sb_publishable_0pNpo70GSMFj8pS8rhxtCA_AqlIhGmZ';
  var VAPID_PUBLIC = 'BAc8wdYq3bR2Q-cgT1MMgI-1t4WTg7yTq7Q38QDJ2lxv9IBARy39_cDnHZwu-1ti6i9P7pyx7S991WrkR4XoWIM';
  var SESSION_KEY = 'gg_session_v2';
  var STATUS_KEY = 'gg_order_status_v1';

  var ORIG = {
    showResult: window.showResult,
    startPolling: window.startPolling,
    openCheckout: window.openCheckout,
    placeOrder: window.placeOrder,
    goHome: window.goHome,
    renderFoot: window.renderFoot
  };

  var session = null;
  var providers = { google: false, email: true };
  var authMode = 'login';
  var authAfter = 'account';
  var authBusy = false;
  var deferredPrompt = null;
  var myOrders = [];
  var ordersTimer = null;
  var resultTimer = null;
  var focusOrderId = '';
  var successOpen = false;
  var notifOn = false;
  var notifBusy = false;

  function qs(sel, root) { return (root || document).querySelector(sel); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function money(n, force2) {
    if (typeof window.money === 'function') return window.money(n, force2);
    n = Number(n) || 0;
    return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: force2 ? 2 : 0, maximumFractionDigits: 2 });
  }
  function toast(msg) { if (typeof window.toast === 'function') window.toast(msg); }
  function fmtDate(t) {
    var d = new Date(t);
    if (isNaN(d)) return '';
    return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function initials(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'GG';
    return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }

  function parseJson(text) { try { return text ? JSON.parse(text) : null; } catch (e) { return text; } }
  async function readRes(res) {
    var text = await res.text();
    var data = parseJson(text);
    if (!res.ok) {
      var msg = (data && (data.msg || data.message || data.error_description || data.error || data.hint)) || ('Error ' + res.status);
      var err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }
  async function authReq(path, body, method) {
    var res = await fetch(SB_URL + path, {
      method: method || 'POST',
      headers: { apikey: SB_KEY, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return readRes(res);
  }

  function normalizeUser(u) {
    if (!u) return null;
    var meta = u.user_metadata || {};
    var name = String(meta.full_name || meta.name || '').trim();
    if (!name && u.email) name = u.email.split('@')[0];
    return {
      id: u.id,
      email: u.email || '',
      name: name || 'Customer',
      avatar: meta.avatar_url || meta.picture || ''
    };
  }
  function setSession(d) {
    if (!d || !d.access_token) return false;
    var exp = Number(d.expires_in) || 3600;
    session = {
      access_token: d.access_token,
      refresh_token: d.refresh_token || (session && session.refresh_token) || '',
      expires_at: Date.now() + exp * 1000,
      user: normalizeUser(d.user) || (session && session.user) || null
    };
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e) {}
    return true;
  }
  function clearSession() {
    session = null;
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
    updateAuthUI();
  }
  async function refreshSession() {
    if (!session || !session.refresh_token) return false;
    try {
      var d = await authReq('/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh_token });
      return setSession(d);
    } catch (e) {
      clearSession();
      return false;
    }
  }
  async function ensureSession() {
    if (!session) return;
    if (session.expires_at && session.expires_at < Date.now() + 60000) await refreshSession();
  }

  async function ggApi(path, opts) {
    opts = opts || {};
    if (session) await ensureSession();
    async function run(useAuth) {
      var headers = Object.assign({ apikey: SB_KEY, 'Content-Type': 'application/json' }, opts.headers || {});
      if (useAuth && session && session.access_token) headers.Authorization = 'Bearer ' + session.access_token;
      return fetch(SB_URL + path, Object.assign({}, opts, { headers: headers }));
    }
    var res = await run(!!session);
    if (res.status === 401 && session) {
      var ok = await refreshSession();
      res = await run(ok);
      if (!ok) { clearSession(); res = await run(false); }
    }
    return readRes(res);
  }
  function ggRpc(fn, body) {
    return ggApi('/rest/v1/rpc/' + fn, { method: 'POST', body: JSON.stringify(body) });
  }

  async function fetchProviders() {
    try {
      var r = await fetch(SB_URL + '/auth/v1/settings', { headers: { apikey: SB_KEY } });
      var d = await r.json();
      if (d && d.external) {
        providers.google = !!d.external.google;
        providers.email = d.external.email !== false;
      }
    } catch (e) {}
  }

  async function restoreSession() {
    try {
      var saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (saved && saved.access_token) session = saved;
    } catch (e) {}

    var hp = new URLSearchParams((location.hash || '').replace(/^#/, ''));
    if (hp.get('access_token')) {
      setSession({
        access_token: hp.get('access_token'),
        refresh_token: hp.get('refresh_token'),
        expires_in: hp.get('expires_in')
      });
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    } else if (hp.get('error')) {
      toast('Login nahi hua: ' + (hp.get('error_description') || hp.get('error')));
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    }

    if (!session) { updateAuthUI(); return; }
    if (!session.expires_at || session.expires_at < Date.now() + 60000) {
      if (!(await refreshSession())) { updateAuthUI(); return; }
    }
    try {
      var r = await fetch(SB_URL + '/auth/v1/user', {
        headers: { apikey: SB_KEY, Authorization: 'Bearer ' + session.access_token }
      });
      if (r.ok) {
        var u = await r.json();
        session.user = normalizeUser(u);
        try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e) {}
      } else if (r.status === 401) {
        if (await refreshSession()) return restoreSession();
        clearSession();
      }
    } catch (e) {}
    updateAuthUI();
  }

  /* ---------- auth UI ---------- */
  function googleIcon() {
    return '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.3-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.1-4 5.5l6.2 5.2C37.1 39.2 44 34 44 24c0-1.2-.1-2.3-.4-3.5z"/></svg>';
  }

  function authFormHTML(context, title, sub) {
    var signup = authMode === 'signup';
    return '<div class="gg-authbox" data-context="' + context + '">' +
      (title ? '<div class="gg-auth-head"><div class="gg-seal">🪔</div><h2>' + esc(title) + '</h2>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div>' : '') +
      '<button type="button" class="gg-google" onclick="GG.googleAuth(\'' + context + '\')">' + googleIcon() + '<span>Sign in with Google</span></button>' +
      '<p class="gg-google-hint">' + (providers.google ? 'Google account se seedha login karo' : 'Google login one-time setup ke baad chalega. Abhi email se login karo.') + '</p>' +
      '<div class="gg-or">ya email se</div>' +
      '<form onsubmit="GG.submitAuth(event,\'' + context + '\')" novalidate>' +
      (signup ? '<label class="lbl" for="ggName">Aapka naam</label><input id="ggName" autocomplete="name" placeholder="Naam" value="">' : '') +
      '<label class="lbl" for="ggEmail">Email</label><input id="ggEmail" type="email" autocomplete="email" placeholder="aap@email.com">' +
      '<label class="lbl" for="ggPass">Password</label><input id="ggPass" type="password" autocomplete="' + (signup ? 'new-password' : 'current-password') + '" placeholder="' + (signup ? 'Kam se kam 6 letter' : 'Password') + '">' +
      '<button class="btn primary wide" type="submit" id="ggAuthBtnSubmit">' + (signup ? 'Account banao' : 'Login karo') + '</button>' +
      '<div id="ggAuthMsg" class="gg-auth-msg"></div>' +
      '</form>' +
      '<div class="gg-auth-switch">' + (signup ? 'Pehle se account hai?' : 'Naya customer ho?') +
      ' <button type="button" onclick="GG.setAuthMode(\'' + (signup ? 'login' : 'signup') + '\',\'' + context + '\')">' + (signup ? 'Login karo' : 'Account banao') + '</button></div>' +
      '<div class="gg-auth-note"><span>🔒</span><span>Login se aapke orders, order history aur payment notification aapke account se jud jaate hain. Password kisi ke saath share mat karo.</span></div>' +
      '</div>';
  }

  function renderAuthSheet() {
    var sh = qs('#sheet');
    if (!sh) return;
    sh.innerHTML = '<div class="sheet-head"><h2>Mera account</h2><button class="icon-btn" onclick="closeSheet()" aria-label="Band karo">✕</button></div>' +
      authFormHTML('sheet', authMode === 'signup' ? 'Naya account banao' : 'Welcome wapas', 'Order history aur payment update ke liye login karo.');
    if (typeof window.openSheet === 'function') window.openSheet();
    authAfter = 'account';
  }
  function renderCheckoutAuth() {
    stopResultPoll();
    stopOrdersPoll();
    var v = qs('#view-checkout');
    if (!v) return;
    v.innerHTML = '<div class="panel"><button class="link" onclick="goHome()">← Shopping par wapas</button>' +
      '<div class="gg-gate"><div class="gg-seal">🔐</div><h2>Order ke liye login karo</h2><p>Login ke baad order aapke account me judega. Order history aur payment confirm hone ka notification milega.</p></div>' +
      authFormHTML('checkout') + '</div>';
    if (typeof window.show === 'function') window.show('checkout');
    authAfter = 'checkout';
  }
  function renderOrdersAuth() {
    var v = qs('#view-track');
    if (!v) return;
    v.innerHTML = '<div class="panel"><button class="link" onclick="goHome()">← Shopping par wapas</button>' +
      '<div class="gg-gate"><div class="gg-seal">🧾</div><h2>Mere orders</h2><p>Apne saare orders aur payment status dekhne ke liye login karo.</p></div>' +
      authFormHTML('orders') +
      '<div class="gg-divider">ya sirf order code se dekho</div>' +
      '<label class="lbl" for="tr-id">Order code</label><input id="tr-id" placeholder="GG261220-5738" autocapitalize="characters">' +
      '<button class="btn wide" onclick="lookupOrder()">Status dekho</button><div id="tr-out" class="status" hidden></div></div>';
    if (typeof window.show === 'function') window.show('track');
    authAfter = 'orders';
  }
  function setAuthMode(mode, context) {
    authMode = mode === 'signup' ? 'signup' : 'login';
    if (context === 'checkout') renderCheckoutAuth();
    else if (context === 'orders') renderOrdersAuth();
    else renderAuthSheet();
  }
  function authError(message) {
    var el = qs('#ggAuthMsg');
    if (el) el.innerHTML = '<div class="err">' + esc(message) + '</div>';
  }
  function authInfo(message) {
    var el = qs('#ggAuthMsg');
    if (el) el.innerHTML = '<div class="info">' + esc(message) + '</div>';
  }
  async function finishLogin(d) {
    if (!setSession(d)) { authError('Login response adhura tha. Dobara koshish karo.'); return; }
    updateAuthUI();
    if (typeof window.closeSheet === 'function') window.closeSheet();
    toast('Login ho gaya ✓');
    await afterLogin();
  }
  async function afterLogin() {
    var dest = 'account';
    try { dest = localStorage.getItem('gg_after_login') || authAfter || 'account'; localStorage.removeItem('gg_after_login'); } catch (e) {}
    if (dest === 'checkout') openCheckout();
    else if (dest === 'orders') openOrders(focusOrderId);
    else openAccount();
  }
  async function submitAuth(e, context) {
    if (e) e.preventDefault();
    if (authBusy) return;
    authBusy = true;
    var emailEl = qs('#ggEmail'), passEl = qs('#ggPass'), nameEl = qs('#ggName');
    var email = (emailEl && emailEl.value || '').trim().toLowerCase();
    var pass = passEl && passEl.value || '';
    var name = (nameEl && nameEl.value || '').trim();
    if (!email || email.indexOf('@') < 1) { authBusy = false; return authError('Sahi email daalo.'); }
    if (pass.length < 6) { authBusy = false; return authError('Password kam se kam 6 letter ka rakho.'); }
    if (authMode === 'signup' && name.length < 2) { authBusy = false; return authError('Apna naam likho.'); }
    var btn = qs('#ggAuthBtnSubmit');
    if (btn) { btn.disabled = true; btn.textContent = authMode === 'signup' ? 'Account ban raha hai...' : 'Login ho raha hai...'; }
    try {
      var d;
      if (authMode === 'signup') {
        d = await authReq('/auth/v1/signup', { email: email, password: pass, data: { full_name: name } });
      } else {
        d = await authReq('/auth/v1/token?grant_type=password', { email: email, password: pass });
      }
      if (d && d.access_token) { await finishLogin(d); }
      else if (d && d.session && d.session.access_token) { await finishLogin(d.session); }
      else { authInfo('Account ban gaya. Email me aaya link kholo, phir login karo.'); }
    } catch (err) {
      authError(friendAuthError(err.message || String(err)));
    }
    authBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = authMode === 'signup' ? 'Account banao' : 'Login karo'; }
  }
  function friendAuthError(m) {
    m = String(m || '');
    if (/invalid login credentials/i.test(m)) return 'Email ya password galat hai.';
    if (/already registered|already exists/i.test(m)) return 'Ye email pehle se registered hai. Login karo.';
    if (/rate limit|too many/i.test(m)) return 'Bahut zyada koshish ho gayi. Thodi der baad try karo.';
    if (/password/i.test(m)) return 'Password kam se kam 6 letter ka rakho.';
    return m || 'Login nahi hua. Dobara try karo.';
  }
  function googleAuth(context) {
    authAfter = context === 'checkout' ? 'checkout' : (context === 'orders' ? 'orders' : 'account');
    try { localStorage.setItem('gg_after_login', authAfter); } catch (e) {}
    if (!providers.google) {
      authError('Google login abhi setup nahi hua. Abhi email se login karo. Google button setup ke baad apne aap chalega.');
      toast('Google login setup baaki hai. Email se login karo.');
      return;
    }
    var redirect = location.origin + '/';
    location.href = SB_URL + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(redirect) + '&scopes=email%20profile';
  }

  function updateAuthUI() {
    var b = qs('#ggAuthBtn');
    if (!b) return;
    if (session && session.user) {
      b.classList.add('signed');
      b.title = session.user.name + ' · Account';
      b.setAttribute('aria-label', 'Mera account');
      if (session.user.avatar) {
        b.innerHTML = '<img class="gg-avatar" src="' + esc(session.user.avatar) + '" alt="" referrerpolicy="no-referrer">';
      } else {
        b.innerHTML = '<span class="gg-avatar-txt">' + esc(initials(session.user.name)) + '</span>';
      }
    } else {
      b.classList.remove('signed');
      b.title = 'Login';
      b.setAttribute('aria-label', 'Login');
      b.textContent = '👤';
    }
    updateInstallUI();
  }

  /* ---------- account ---------- */
  function openAccount() {
    if (!session) { renderAuthSheet(); return; }
    var u = session.user || {};
    var sh = qs('#sheet');
    if (!sh) return;
    sh.innerHTML = '<div class="sheet-head"><h2>Mera account</h2><button class="icon-btn" onclick="closeSheet()" aria-label="Band karo">✕</button></div>' +
      '<div class="gg-userline"><div class="gg-uava">' + (u.avatar ? '<img class="gg-avatar" src="' + esc(u.avatar) + '" alt="" referrerpolicy="no-referrer">' : esc(initials(u.name))) + '</div>' +
      '<div><b>' + esc(u.name) + '</b><small>' + esc(u.email) + '</small></div></div>' +
      '<div class="gg-account-links">' +
      '<button class="btn" onclick="GG.openOrders()">🧾 <span>Mere orders<small>Order history aur payment status</small></span></button>' +
      '<button class="btn" onclick="GG.install()">📲 <span>App install karo<small>Home screen par app jaisa khulega</small></span></button>' +
      '<button class="btn' + (notifOn ? ' green' : '') + '" onclick="GG.notify()">🔔 <span>' + (notifOn ? 'Notification on hai ✓' : 'Notification on karo') + '<small>Website band ho tab bhi order update milegi</small></span></button>' +
      '<a class="btn" target="_blank" rel="noopener" href="' + esc(typeof window.waLink === 'function' ? window.waLink('Namaste Gopal Ghar, mujhe apne order ke baare me baat karni hai.') : '#') + '">💬 <span>WhatsApp par baat karo<small>Koi sawal ya madad chahiye</small></span></a>' +
      '</div>' +
      '<div class="gg-status-line"><span>Notification</span><span class="' + (notifOn ? 'gg-ok' : 'gg-off') + '">' + (notifOn ? 'On ✓' : (typeof Notification !== 'undefined' && Notification.permission === 'denied' ? 'Browser me band hai' : 'Off')) + '</span></div>' +
      '<button class="btn red wide" onclick="GG.logout()">Logout</button>';
    if (typeof window.openSheet === 'function') window.openSheet();
    refreshNotifState();
  }
  async function logout() {
    if (!session) { updateAuthUI(); return; }
    var endpoint = await getSubscriptionEndpoint();
    if (endpoint) {
      try {
        await ggApi('/rest/v1/push_subscriptions?user_id=eq.' + encodeURIComponent(session.user.id) + '&endpoint=eq.' + encodeURIComponent(endpoint), { method: 'DELETE' });
      } catch (e) {}
    }
    try {
      await fetch(SB_URL + '/auth/v1/logout', { method: 'POST', headers: { apikey: SB_KEY, Authorization: 'Bearer ' + session.access_token } });
    } catch (e) {}
    clearSession();
    notifOn = false;
    if (typeof window.closeSheet === 'function') window.closeSheet();
    toast('Logout ho gaya');
    if (!qs('#view-track').hidden) renderOrdersAuth();
    if (!qs('#view-checkout').hidden) renderCheckoutAuth();
    updateInstallUI();
  }

  /* ---------- install + notifications ---------- */
  function isStandalone() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  }
  function isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream; }
  function installCardHTML() {
    return '<section class="gg-install glass" id="ggInstallCard">' +
      '<div class="gg-install-ic">📲</div>' +
      '<div class="gg-install-txt"><b>Gopal Ghar app install karo</b><span id="ggInstallSub">Order update ka notification paane ke liye install karo. Website band ho tab bhi khabar milegi.</span></div>' +
      '<div class="gg-install-act"><button class="btn primary small" id="ggInstallBtn" onclick="GG.install()">Install karo</button>' +
      '<button class="btn small" id="ggNotifBtn" onclick="GG.notify()">🔔 Notification</button></div></section>';
  }
  function injectInstallCard() {
    if (qs('#ggInstallCard')) return;
    var hero = qs('.hero');
    if (hero) hero.insertAdjacentHTML('afterend', installCardHTML());
  }
  function updateInstallUI() {
    var card = qs('#ggInstallCard');
    if (!card) return;
    var ib = qs('#ggInstallBtn');
    var nb = qs('#ggNotifBtn');
    var sub = qs('#ggInstallSub');
    if (isStandalone()) {
      if (ib) { ib.textContent = 'App installed ✓'; ib.disabled = true; }
      if (sub) sub.textContent = 'App install ho gaya. Ab notification on karo — website band hone par bhi order update milegi.';
    } else {
      if (ib) { ib.textContent = 'Install karo'; ib.disabled = false; }
      if (sub) sub.textContent = 'Order update ka notification paane ke liye install karo. Website band ho tab bhi khabar milegi.';
    }
    if (nb) {
      if (notifOn) { nb.textContent = '🔔 On ✓'; nb.classList.add('gg-install-on'); }
      else {
        nb.textContent = (typeof Notification !== 'undefined' && Notification.permission === 'denied') ? '🔔 Band hai' : '🔔 Notification';
        nb.classList.remove('gg-install-on');
      }
    }
  }
  function setupInstall() {
    injectInstallCard();
    updateInstallUI();
    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredPrompt = e;
      updateInstallUI();
    });
    window.addEventListener('appinstalled', function () {
      deferredPrompt = null;
      updateInstallUI();
      toast('App install ho gaya ✓ Ab notification on karo.');
      setTimeout(function () { openInstallGuide(true); }, 700);
    });
  }
  async function install() {
    if (isStandalone()) { notify(); return; }
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try {
        var choice = await deferredPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') toast('Install shuru ho gaya...');
      } catch (e) {}
      deferredPrompt = null;
      updateInstallUI();
      return;
    }
    openInstallGuide(false);
  }
  function openInstallGuide(afterInstall) {
    var sh = qs('#sheet');
    if (!sh) return;
    var ios = isIOS();
    sh.innerHTML = '<div class="sheet-head"><h2>' + (afterInstall ? 'App install ho gaya' : 'App install karo') + '</h2><button class="icon-btn" onclick="closeSheet()" aria-label="Band karo">✕</button></div>' +
      '<p class="small" style="margin-top:0">App install karne se Gopal Ghar home screen par khulega. Iske baad notification on karo — website ya app band ho tab bhi order ki update milegi.</p>' +
      '<ol class="gg-install-steps">' +
      (ios
        ? '<li><span>1</span><div><b>Safari me Share dabao</b><small>Neeche ya upar wala Share button.</small></div></li>' +
          '<li><span>2</span><div><b>Add to Home Screen chuno</b><small>List me neeche scroll karo.</small></div></li>' +
          '<li><span>3</span><div><b>Add dabao</b><small>Home screen par Gopal Ghar app aa jayega.</small></div></li>'
        : '<li><span>1</span><div><b>Browser ka menu kholo</b><small>Chrome me upar right ke 3 dots.</small></div></li>' +
          '<li><span>2</span><div><b>Install app / Add to Home screen chuno</b><small>Naam milta hai to usi ko dabao.</small></div></li>' +
          '<li><span>3</span><div><b>Install dabao</b><small>Home screen par Gopal Ghar app aa jayega.</small></div></li>') +
      '</ol>' +
      '<button class="btn primary wide" onclick="GG.closeThenNotify()">🔔 Notification on karo</button>' +
      '<p class="small" style="text-align:center">iPhone par notification ke liye pehle Home Screen par install karna zaroori hai.</p>';
    if (typeof window.openSheet === 'function') window.openSheet();
  }
  function closeThenNotify() {
    if (typeof window.closeSheet === 'function') window.closeSheet();
    setTimeout(function () { notify(); }, 180);
  }
  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js').catch(function () {});
    navigator.serviceWorker.addEventListener('message', function (e) {
      var d = e.data || {};
      if (d.type !== 'gg-push') return;
      try { window.__ggLastPush = d; } catch (err) {}
      toast(d.title || 'Order update aa gayi');
      if (!qs('#view-track').hidden) refreshMyOrders(true);
    });
  }
  function urlB64ToU8(base64) {
    var pad = '='.repeat((4 - base64.length % 4) % 4);
    var b64 = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(b64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  async function getSubscriptionEndpoint() {
    try {
      if (!('serviceWorker' in navigator)) return '';
      var reg = await navigator.serviceWorker.getRegistration('/sw.js');
      if (!reg) return '';
      var sub = await reg.pushManager.getSubscription();
      return sub ? sub.endpoint : '';
    } catch (e) { return ''; }
  }
  async function refreshNotifState() {
    if (!('Notification' in window) || Notification.permission !== 'granted') {
      notifOn = false;
      updateInstallUI();
      return;
    }
    try {
      var ep = await getSubscriptionEndpoint();
      notifOn = !!ep;
    } catch (e) { notifOn = false; }
    updateInstallUI();
  }
  async function notify() {
    if (notifBusy) return;
    if (!session) { toast('Pehle login karo.'); renderAuthSheet(); return; }
    if (isIOS() && !isStandalone()) { openInstallGuide(false); return; }
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      toast('Is browser me notification support nahi hai. Chrome ya install kiya hua app use karo.');
      return;
    }
    if (Notification.permission === 'denied') {
      toast('Notification band hai. Browser settings me Gopal Ghar ke liye allow karo.');
      return;
    }
    notifBusy = true;
    try {
      if (Notification.permission !== 'granted') {
        var perm = await Notification.requestPermission();
        if (perm !== 'granted') { toast('Notification permission nahi mili.'); return; }
      }
      registerSW();
      var reg = await navigator.serviceWorker.ready;
      var sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToU8(VAPID_PUBLIC) });
      }
      var json = sub.toJSON();
      await ggApi('/rest/v1/push_subscriptions?on_conflict=user_id,endpoint', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          user_id: session.user.id,
          endpoint: json.endpoint,
          p256dh: json.keys && json.keys.p256dh,
          auth: json.keys && json.keys.auth,
          user_agent: navigator.userAgent,
          updated_at: new Date().toISOString()
        })
      });
      notifOn = true;
      updateInstallUI();
      toast('Notification on ho gaya ✓');
      if (typeof window.closeSheet === 'function') window.closeSheet();
    } catch (err) {
      toast('Notification on nahi hua: ' + (err.message || err));
    }
    notifBusy = false;
    refreshNotifState();
  }

  /* ---------- order history ---------- */
  function stopOrdersPoll() { if (ordersTimer) { clearInterval(ordersTimer); ordersTimer = null; } }
  function stopResultPoll() { if (resultTimer) { clearInterval(resultTimer); resultTimer = null; } }
  function statusMap() {
    try { return JSON.parse(localStorage.getItem(STATUS_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function markSeen(oid, status) {
    if (!oid) return;
    var m = statusMap();
    m[oid] = status;
    try { localStorage.setItem(STATUS_KEY, JSON.stringify(m)); } catch (e) {}
  }
  function successSeen(oid) {
    try { return localStorage.getItem('gg_success_' + oid) === '1'; } catch (e) { return false; }
  }
  function markSuccessSeen(oid) {
    try { localStorage.setItem('gg_success_' + oid, '1'); } catch (e) {}
  }

  async function openOrders(focus) {
    stopResultPoll();
    stopOrdersPoll();
    if (typeof window.closeSheet === 'function') window.closeSheet();
    if (focus) focusOrderId = focus;
    if (!session) { renderOrdersAuth(); return; }
    var v = qs('#view-track');
    if (!v) return;
    v.innerHTML = '<div class="panel"><button class="link" onclick="goHome()">← Shopping par wapas</button>' +
      '<div class="gg-orders-top"><h2>Mere orders</h2><button class="btn small" onclick="GG.refreshOrders()">🔄 Refresh</button></div>' +
      '<div id="ggOrdersOut"><div class="gg-empty-orders"><div class="big">⏳</div><p>Orders load ho rahe hain...</p></div></div>' +
      '<div class="gg-pay-note">🔔 Order confirm, ship ya deliver hone par notification milegi — app/website band ho tab bhi. Install + notification on rakho.</div></div>';
    if (typeof window.show === 'function') window.show('track');
    await refreshMyOrders(false);
    ordersTimer = setInterval(function () {
      if (!document.hidden && !qs('#view-track').hidden) refreshMyOrders(true);
    }, 15000);
  }
  async function refreshMyOrders(silent) {
    if (!session) { renderOrdersAuth(); return; }
    try {
      var rows = await ggApi('/rest/v1/orders?select=order_id,status,customer,items,total,pay_amount,payment_mode,utr,created_at&user_id=eq.' + encodeURIComponent(session.user.id) + '&order=created_at.desc&limit=50');
      myOrders = Array.isArray(rows) ? rows : [];
      var celebrate = null;
      var seen = statusMap();
      for (var i = 0; i < myOrders.length; i++) {
        var o = myOrders[i];
        if (o.status === 'Confirmed' && !successSeen(o.order_id) && (seen[o.order_id] === 'Pending' || focusOrderId === o.order_id)) {
          celebrate = o;
          break;
        }
      }
      renderMyOrders();
      myOrders.forEach(function (o) { markSeen(o.order_id, o.status); });
      if (celebrate) setTimeout(function () { showPaymentSuccess(celebrate); }, 450);
    } catch (err) {
      if (!silent) {
        var out = qs('#ggOrdersOut');
        if (out) out.innerHTML = '<div class="err">Orders load nahi hue: ' + esc(err.message) + '</div><button class="btn wide" onclick="GG.refreshOrders()">Dobara try karo</button>';
      }
    }
  }
  function orderCardHTML(o) {
    var items = Array.isArray(o.items) ? o.items : [];
    var status = String(o.status || '');
    var cls = status === 'Confirmed' || status === 'Shipped' || status === 'Delivered' ? 'ok' : (status === 'Cancelled' ? 'bad' : 'wait');
    var msg = {
      Pending: 'Payment ka intezaar hai. UPI se pay karke UTR bhejo.',
      Confirmed: 'Payment mil gayi. Order confirm ho gaya ✓',
      Shipped: 'Order bhej diya gaya hai 🚚',
      Delivered: 'Order deliver ho gaya ✅',
      Cancelled: 'Ye order cancel ho gaya hai.'
    }[status] || status;
    var phone = (o.customer && o.customer.phone || '').replace(/\D/g, '');
    var waText = 'Namaste Gopal Ghar, mera order ' + o.order_id + ' hai. Status: ' + status + '.';
    var canPay = status === 'Pending' && o.payment_mode === 'UPI';
    return '<div class="gg-order-card' + (focusOrderId === o.order_id ? ' focus' : '') + '" id="ggOrder-' + esc(o.order_id) + '">' +
      '<div class="gg-order-head"><div><b>' + esc(o.order_id) + '</b><span class="gg-order-date">' + esc(fmtDate(o.created_at)) + ' · ' + esc(o.payment_mode || '') + '</span></div>' +
      '<span class="pill ' + esc(status) + '">' + esc(status) + '</span></div>' +
      '<ul class="gg-order-items">' + items.map(function (it) {
        return '<li><span>' + esc(it.name) + (it.size ? ' (' + esc(it.size) + ')' : '') + ' × ' + (Number(it.qty) || 1) + '</span><span>' + money(Number(it.price) * (Number(it.qty) || 1)) + '</span></li>';
      }).join('') + '</ul>' +
      '<div class="gg-order-meta"><span>Total: <b>' + money(o.total) + '</b></span>' +
      (o.payment_mode === 'UPI' && o.pay_amount != null ? '<span>Bheja: <b>' + money(o.pay_amount, true) + '</b></span>' : '') +
      (o.utr ? '<span>UTR: ' + esc(o.utr) + '</span>' : '') + '</div>' +
      '<div class="gg-order-msg ' + cls + '">' + esc(msg) + '</div>' +
      '<div class="gg-order-actions">' +
      (canPay ? '<button class="btn primary small" onclick="GG.resumePayment(\'' + esc(o.order_id) + '\')">💳 Payment karo</button>' : '') +
      '<button class="btn small" onclick="GG.copyOrder(\'' + esc(o.order_id) + '\')">Code copy</button>' +
      (phone ? '<a class="btn small" target="_blank" rel="noopener" href="https://wa.me/' + (phone.length === 10 ? '91' : '') + phone + '?text=' + encodeURIComponent(waText) + '">💬 Madad</a>' : '') +
      '</div></div>';
  }
  function renderMyOrders() {
    var out = qs('#ggOrdersOut');
    if (!out) return;
    if (!myOrders.length) {
      out.innerHTML = '<div class="gg-empty-orders"><div class="big">🪔</div><p>Abhi koi order nahi hai.<br>Pehla shringar chuno aur order karo.</p><button class="btn primary" onclick="goHome()">Shopping karo</button></div>';
      return;
    }
    var found = focusOrderId && myOrders.some(function (o) { return o.order_id === focusOrderId; });
    out.innerHTML = (focusOrderId && !found ? '<div class="notice">Ye order aapke is account se juda nahi hai. Neeche order code se status dekh sakte ho.</div>' : '') +
      myOrders.map(orderCardHTML).join('') +
      '<p class="small" style="text-align:center;margin-top:6px">Order update ke liye notification on rakho.</p>';
    if (focusOrderId) {
      var el = qs('#ggOrder-' + focusOrderId);
      if (el) setTimeout(function () { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 120);
    }
  }
  function resumePayment(orderId) {
    var o = myOrders.find(function (x) { return x.order_id === orderId; });
    if (!o) { toast('Order nahi mila. Refresh karo.'); return; }
    if (typeof window.closeSheet === 'function') window.closeSheet();
    var c = o.customer || {};
    currentOrder = {
      order_id: o.order_id,
      pay_amount: Number(o.pay_amount || o.total || 0),
      total: Number(o.total || 0),
      mode: o.payment_mode || 'UPI',
      name: c.name || '',
      phone: c.phone || '',
      address: c.address || '',
      pincode: c.pincode || '',
      items: o.items || []
    };
    if (typeof window.showResult === 'function') window.showResult();
  }
  function copyOrder(orderId) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(orderId).then(function () { toast('Order code copy ho gaya'); }, function () { prompt('Copy karo:', orderId); });
    } else { prompt('Copy karo:', orderId); }
  }

  /* ---------- payment steps + success ---------- */
  function stepsHTML(o) {
    var upi = o.mode === 'UPI';
    return '<div class="gg-steps">' +
      '<div class="gg-step done"><span>✓</span><b>Order</b><small>Ban gaya</small></div>' +
      '<div class="gg-step ' + (upi ? 'active' : '') + '"><span>' + (upi ? '2' : '✓') + '</span><b>' + (upi ? 'Payment' : 'Delivery') + '</b><small>' + (upi ? 'UPI' : 'COD') + '</small></div>' +
      '<div class="gg-step"><span>3</span><b>' + (upi ? 'Confirm' : 'Cash') + '</b><small>' + (upi ? 'Auto' : 'Samman par') + '</small></div></div>';
  }
  function paymentNoteHTML(o) {
    if (o.mode !== 'UPI') return '<div class="gg-pay-note">Order mil gaya. Samman par cash dena. Order update notification ke liye install + notification on rakho.</div>';
    return '<div class="gg-pay-note">🔔 Payment confirm hote hi full screen celebration aayega. Page band ho jaye to bhi notification milegi — app install karke notification on karo. UTR bhejna zaroori nahi, SMS se bhi auto-confirm hota hai.</div>';
  }
  function paymentHelpHTML(o) {
    var text = 'Namaste Gopal Ghar, mera order ' + o.order_id + ' hai. Payment ' + money(o.pay_amount, true) + ' UPI se kiya hai, par status confirm nahi hua.';
    return '<div class="gg-pay-help"><a class="btn" target="_blank" rel="noopener" href="' + esc(typeof window.waLink === 'function' ? window.waLink(text) : '#') + '">💬 Payment ho gaya, confirm nahi hua?</a></div>';
  }
  function showResult() {
    if (typeof ORIG.showResult === 'function') ORIG.showResult();
    if (!currentOrder) return;
    var panel = qs('#view-result .panel');
    if (!panel) return;
    panel.insertAdjacentHTML('afterbegin', stepsHTML(currentOrder));
    var oid = panel.querySelector('.oid');
    if (oid) oid.insertAdjacentHTML('afterend', '<div class="gg-code-row"><button class="btn" onclick="GG.copyOrder(\'' + esc(currentOrder.order_id) + '\')">Order code copy</button></div>');
    var paybox = panel.querySelector('.paybox');
    if (paybox) {
      paybox.insertAdjacentHTML('beforeend', paymentNoteHTML(currentOrder));
      var utr = qs('#utr');
      if (utr) { utr.maxLength = 30; utr.placeholder = 'UTR / Ref number (6-30)'; }
      paybox.insertAdjacentHTML('beforeend', paymentHelpHTML(currentOrder));
    }
    markSeen(currentOrder.order_id, 'Pending');
  }
  function startPolling(oid) {
    stopResultPoll();
    var tries = 0;
    async function check() {
      if (!currentOrder || currentOrder.order_id !== oid) return;
      tries++;
      try {
        var st = await ggRpc('order_status', { oid: oid });
        if (st === 'Confirmed') {
          stopResultPoll();
          if (typeof window.setPayStatus === 'function') window.setPayStatus('Confirmed', 'Payment mil gayi! Order confirm ho gaya 🎉');
          markSeen(oid, 'Confirmed');
          showPaymentSuccess(currentOrder);
        } else if (st === 'Shipped' || st === 'Delivered' || st === 'Cancelled') {
          stopResultPoll();
          if (typeof window.setPayStatus === 'function') window.setPayStatus(st, st === 'Cancelled' ? 'Ye order cancel ho gaya hai.' : 'Status update: ' + st);
          markSeen(oid, st);
        } else if (tries > 1 && tries % 2 === 0) {
          if (typeof window.setPayStatus === 'function') window.setPayStatus('Pending', 'Payment check ho raha hai... automatic confirm hoga. Page band kar sakte ho.');
        }
      } catch (e) {}
      if (tries > 400) {
        stopResultPoll();
        if (typeof window.setPayStatus === 'function') window.setPayStatus('Pending', 'Payment check ruk gaya. Orders me status dekho.');
      }
    }
    check();
    resultTimer = setInterval(check, 4000);
  }

  function showPaymentSuccess(order) {
    if (!order || !order.order_id || successOpen) return;
    if (successSeen(order.order_id)) return;
    markSuccessSeen(order.order_id);
    successOpen = true;
    var colors = ['#f6c76f', '#f8d18c', '#e09a3c', '#ff9b6a', '#7fe0a8', '#ffe9c7'];
    var pieces = '';
    for (var i = 0; i < 64; i++) {
      var left = (Math.random() * 100).toFixed(2);
      var delay = (Math.random() * 1.1).toFixed(2);
      var dur = (2.2 + Math.random() * 2.2).toFixed(2);
      var dx = (Math.random() * 180 - 90).toFixed(0);
      var rot = (Math.random() * 900 - 300).toFixed(0);
      var w = (4 + Math.random() * 5).toFixed(0);
      var h = (7 + Math.random() * 8).toFixed(0);
      pieces += '<i style="left:' + left + '%;background:' + colors[i % colors.length] + ';width:' + w + 'px;height:' + h + 'px;animation-duration:' + dur + 's;animation-delay:' + delay + 's;--dx:' + dx + 'px;--rot:' + rot + 'deg"></i>';
    }
    var overlay = document.createElement('div');
    overlay.className = 'ps-overlay';
    overlay.id = 'ggPaySuccess';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = '<div class="ps-confetti">' + pieces + '</div>' +
      '<div class="ps-glow"></div>' +
      '<div class="ps-card"><button class="ps-close" onclick="GG.closePaySuccess()" aria-label="Band karo">✕</button>' +
      '<div class="ps-check"><svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="29"></circle><path d="M18 33.5 27.5 43 46 22"></path></svg></div>' +
      '<div class="ps-kicker">🪔 Gopal Ghar</div>' +
      '<h2 class="ps-title">Payment Successful</h2>' +
      '<p class="ps-sub">Aapka payment mil gaya. Order confirm ho gaya hai.</p>' +
      '<div class="ps-amount">' + money(order.pay_amount || order.total, true) + '<small>Paid</small></div>' +
      '<div class="ps-order">Order <b>' + esc(order.order_id) + '</b></div>' +
      '<button class="btn primary" onclick="GG.closePaySuccess();GG.openOrders(\'' + esc(order.order_id) + '\')">Mera order dekho</button>' +
      '<button class="btn" onclick="GG.closePaySuccess();goHome()">Aur shopping karo</button>' +
      '<p class="ps-note">Order ki agli update notification par milegi. App install + notification on rakho.</p></div>';
    document.body.appendChild(overlay);
    document.body.style.overflow = 'hidden';
    requestAnimationFrame(function () { requestAnimationFrame(function () { overlay.classList.add('show'); }); });
    var onKey = function (e) { if (e.key === 'Escape') { closePaySuccess(); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);
    refreshMyOrders(true);
  }
  function closePaySuccess() {
    var o = qs('#ggPaySuccess');
    if (!o) { successOpen = false; document.body.style.overflow = ''; return; }
    o.classList.remove('show');
    setTimeout(function () { if (o.parentNode) o.parentNode.removeChild(o); successOpen = false; document.body.style.overflow = ''; }, 380);
  }

  /* ---------- checkout + order ---------- */
  function loginStripHTML() {
    var u = session.user || {};
    return '<div class="gg-login-strip"><span>✓ ' + esc(u.name || u.email) + ' se login ho</span><button type="button" onclick="GG.logout()">Badlo</button></div>';
  }
  function openCheckout() {
    stopResultPoll();
    stopOrdersPoll();
    if (!session) { renderCheckoutAuth(); return; }
    if (typeof ORIG.openCheckout === 'function') ORIG.openCheckout();
    var panel = qs('#view-checkout .panel');
    if (!panel) return;
    panel.insertAdjacentHTML('afterbegin', loginStripHTML());
    try {
      var saved = JSON.parse(localStorage.getItem('gg_customer') || 'null');
      if (saved) {
        var n = qs('#co-name'), p = qs('#co-phone'), a = qs('#co-address'), pin = qs('#co-pin');
        if (n && !n.value) n.value = saved.name || '';
        if (p && !p.value) p.value = saved.phone || '';
        if (a && !a.value) a.value = saved.address || '';
        if (pin && !pin.value) pin.value = saved.pincode || '';
        if (typeof window.updateEstimate === 'function') window.updateEstimate();
      }
    } catch (e) {}
  }
  async function placeOrder(e) {
    if (e) e.preventDefault();
    if (!session) { renderCheckoutAuth(); toast('Pehle login karo.'); return; }
    var name = (qs('#co-name') && qs('#co-name').value || '').trim();
    var phone = (qs('#co-phone') && qs('#co-phone').value || '').replace(/\D/g, '');
    var address = (qs('#co-address') && qs('#co-address').value || '').trim();
    var pincode = (qs('#co-pin') && qs('#co-pin').value || '').trim();
    var modeEl = qs('input[name=pmode]:checked');
    if (name.length < 2) return toast('Apna naam likho.');
    if (!/^[6-9]\d{9}$/.test(phone)) return toast('10 digit ka sahi mobile number likho.');
    if (address.length < 10) return toast('Poora address likho.');
    if (!/^\d{6}$/.test(pincode)) return toast('6 digit ka sahi pincode likho.');
    if (!modeEl) return toast('Payment tarika chuno.');
    var mode = modeEl.value;
    var btn = qs('#orderBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Order ban raha hai...'; }
    try {
      var lines = window.cartLines ? window.cartLines() : [];
      var itms = lines.map(function (l) { return { id: l.p.id, size: l.c.size || '', qty: l.c.qty }; });
      var res = await ggRpc('place_order', { cust: { name: name, phone: phone, address: address, pincode: pincode }, itms: itms, mode: mode });
      currentOrder = {
        order_id: res.order_id,
        pay_amount: Number(res.pay_amount),
        total: Number(res.total),
        mode: mode,
        name: name,
        phone: phone,
        address: address,
        pincode: pincode,
        items: itms
      };
      cart = [];
      if (window.saveCart) window.saveCart();
      try { localStorage.setItem('gg_customer', JSON.stringify({ name: name, phone: phone, address: address, pincode: pincode })); } catch (e) {}
      markSeen(res.order_id, 'Pending');
      showResult();
    } catch (err) {
      toast('Order nahi bana: ' + err.message);
      if (btn) { btn.disabled = false; btn.textContent = 'Order karo'; }
    }
  }

  /* ---------- footer ---------- */
  function renderFoot() {
    var s = (typeof settings !== 'undefined' && settings) || {};
    var foot = qs('#foot');
    if (!foot) return;
    var wa = typeof window.waLink === 'function' ? window.waLink('Namaste, mujhe Gopal Ghar ke shringar ke baare me janna hai.') : '#';
    foot.innerHTML = 'Sawal ho to WhatsApp karo: <a href="' + esc(wa) + '" target="_blank" rel="noopener">' + esc(s.whatsapp || '') + '</a><br>' +
      esc(s.store_name || 'Gopal Ghar') + ' · Haath se bana shringar · Made with 🪔';
    var f = qs('#waFloat');
    if (f && window.waNum && window.waNum()) { f.href = wa; f.hidden = false; }
  }
  function goHome() {
    stopResultPoll();
    stopOrdersPoll();
    if (typeof ORIG.goHome === 'function') ORIG.goHome();
  }
  function openTrack() { openOrders(); }

  async function waitForSettings() {
    for (var i = 0; i < 50; i++) {
      if (typeof settings !== 'undefined' && settings) return;
      await sleep(100);
    }
  }

  async function init() {
    await fetchProviders();
    await restoreSession();
    registerSW();
    setupInstall();
    updateAuthUI();
    refreshNotifState();
    await waitForSettings();
    if (typeof renderFoot === 'function') renderFoot();
    injectInstallCard();
    updateInstallUI();
    var params = new URLSearchParams(location.search);
    var oid = (params.get('order') || '').trim();
    if (oid) focusOrderId = oid;
    var after = '';
    try { after = localStorage.getItem('gg_after_login') || ''; } catch (e) {}
    if (oid && session) openOrders(oid);
    else if (oid && !session) { authAfter = 'orders'; renderAuthSheet(); }
    else if (after && session) { authAfter = after; await afterLogin(); }
    else if (after && !session) { authAfter = after; }
  }

  window.api = ggApi;
  window.showResult = showResult;
  window.startPolling = startPolling;
  window.openCheckout = openCheckout;
  window.placeOrder = placeOrder;
  window.openAccount = openAccount;
  window.openOrders = openOrders;
  window.openTrack = openTrack;
  window.goHome = goHome;
  window.renderFoot = renderFoot;
  window.GG = {
    googleAuth: googleAuth,
    submitAuth: submitAuth,
    setAuthMode: setAuthMode,
    install: install,
    notify: notify,
    closeThenNotify: closeThenNotify,
    logout: logout,
    openOrders: openOrders,
    openAccount: openAccount,
    refreshOrders: function () { refreshMyOrders(false); },
    resumePayment: resumePayment,
    copyOrder: copyOrder,
    closePaySuccess: closePaySuccess,
    showPaySuccess: showPaymentSuccess
  };

  init();
})();

/* =====================================================================
   Mess Portal · Supabase live sync
   ---------------------------------------------------------------------
   Loaded AFTER the main app script. It does not change how the app works:
   it wraps save() / login() / create() / refreshPending() so that

     • every change a phone makes is uploaded to Supabase (a few moments later)
     • every phone checks Supabase every few seconds and downloads changes
     • if two phones change data at the same time, both changes are merged
     • if the internet is off, the app keeps working and syncs when back online

   Settings live in config.js. If config.js has no key, the app simply keeps
   working in the old "this phone only" mode.
   ===================================================================== */
(function () {
  'use strict';

  var CFG = window.MESS_CONFIG || {};
  var API_URL = String(CFG.supabaseUrl || '').trim().replace(/\/+$/, '');
  var API_KEY = String(CFG.supabaseKey || '').trim();
  var ENABLED = !!(API_URL && API_KEY && !/PASTE|YOUR/i.test(API_KEY + API_URL));
  var POLL_MS = Math.max(2, Number(CFG.pollSeconds) || 4) * 1000;
  var BASE_STORE = 'mess_sync_base_v1';

  /* ------------------------------ small helpers ------------------------------ */
  function clone(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }
  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function deepEq(a, b) {
    if (a === b) return true;
    if (a === undefined || b === undefined || a === null || b === null) return false;
    if (typeof a !== typeof b || typeof a !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    var i;
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      for (i = 0; i < a.length; i++) if (!deepEq(a[i], b[i])) return false;
      return true;
    }
    var ka = Object.keys(a).filter(function (k) { return a[k] !== undefined; });
    var kb = Object.keys(b).filter(function (k) { return b[k] !== undefined; });
    if (ka.length !== kb.length) return false;
    for (i = 0; i < ka.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(b, ka[i])) return false;
      if (!deepEq(a[ka[i]], b[ka[i]])) return false;
    }
    return true;
  }
  function bn() { try { return window.LANG === 'bn'; } catch (e) { return false; } }

  /* ------------------------------ 3-way merge ------------------------------
     base   = what this phone last got from the cloud
     local  = what this phone has now
     remote = what the cloud has now
     Result keeps everyone's changes. If both changed the very same value,
     this phone's value wins.                                               */
  function idKeyOf(arr) {
    if (!arr.length) return null;
    var found = null;
    ['id', 'uid'].some(function (k) {
      var ok = arr.every(function (x) { return isObj(x) && (typeof x[k] === 'string' || typeof x[k] === 'number'); });
      if (ok) { found = k; return true; }
      return false;
    });
    return found;
  }
  function uniqueIds(arr, k) {
    var seen = Object.create(null);
    for (var i = 0; i < arr.length; i++) {
      var id = String(arr[i][k]);
      if (seen[id]) return false;
      seen[id] = 1;
    }
    return true;
  }
  function mergeById(b, l, r, k) {
    function map(a) { var m = Object.create(null); a.forEach(function (x) { m[String(x[k])] = x; }); return m; }
    var bm = map(b), lm = map(l), rm = map(r), out = [], seen = Object.create(null);
    function take(id) {
      id = String(id);
      if (seen[id]) return;
      seen[id] = 1;
      var bi = bm[id], li = lm[id], ri = rm[id], val;
      if (li !== undefined && ri !== undefined) val = merge(bi, li, ri);
      else if (li !== undefined) val = (bi === undefined) ? clone(li) : (deepEq(li, bi) ? undefined : clone(li));
      else if (ri !== undefined) val = (bi === undefined) ? clone(ri) : (deepEq(ri, bi) ? undefined : clone(ri));
      if (val !== undefined) out.push(val);
    }
    r.forEach(function (x) { take(x[k]); });
    l.forEach(function (x) { take(x[k]); });
    return out;
  }
  function merge(b, l, r) {
    if (deepEq(l, b)) return clone(r);
    if (deepEq(r, b) || deepEq(l, r)) return clone(l);
    if (isObj(l) && isObj(r)) {
      var bb = isObj(b) ? b : {}, out = {}, keys = Object.create(null);
      Object.keys(l).concat(Object.keys(r), Object.keys(bb)).forEach(function (k) { keys[k] = 1; });
      Object.keys(keys).forEach(function (k) {
        if (k === '__proto__') return;
        var val = merge(bb[k], l[k], r[k]);
        if (val !== undefined) out[k] = val;
      });
      return out;
    }
    if (Array.isArray(l) && Array.isArray(r)) {
      var ba = Array.isArray(b) ? b : [];
      var k = idKeyOf(l.concat(r));
      if (k && uniqueIds(l, k) && uniqueIds(r, k) && (!ba.length || (idKeyOf(ba) === k && uniqueIds(ba, k)))) {
        return mergeById(ba, l, r, k);
      }
      if (l.length === r.length && l.length === ba.length && l.length && l.every(isObj) && r.every(isObj) && ba.every(isObj)) {
        return l.map(function (x, i) { return merge(ba[i], x, r[i]); });
      }
      return clone(l);
    }
    return clone(l);
  }

  /* ------------------------------ saved "last synced" copy ------------------------------ */
  var BASE = {};
  try { BASE = JSON.parse(localStorage.getItem(BASE_STORE) || '{}') || {}; } catch (e) { BASE = {}; }
  function persistBase() { try { localStorage.setItem(BASE_STORE, JSON.stringify(BASE)); } catch (e) {} }

  /* ------------------------------ status badge ------------------------------ */
  var badge = null, state = 'syncing', lastOk = 0;
  var TXT = {
    ok: ['Synced', 'সিঙ্ক হয়েছে'],
    syncing: ['Syncing…', 'সিঙ্ক হচ্ছে…'],
    offline: ['Offline – will sync later', 'অফলাইন – পরে সিঙ্ক হবে'],
    error: ['Sync problem – check setup', 'সিঙ্ক সমস্যা – সেটআপ দেখুন'],
    off: ['Not connected to Supabase', 'Supabase যুক্ত নেই']
  };
  function setState(s, detail) {
    state = s;
    if (s === 'ok') lastOk = Date.now();
    if (!badge) return;
    badge.setAttribute('data-s', s);
    var label = (TXT[s] || TXT.ok)[bn() ? 1 : 0];
    badge.querySelector('span').textContent = label;
    badge.title = (detail ? detail + '\n' : '') + (lastOk ? 'Last sync: ' + new Date(lastOk).toLocaleTimeString() : '');
  }
  function buildBadge() {
    var st = document.createElement('style');
    st.textContent =
      '#sync-badge{position:fixed;left:max(10px,env(safe-area-inset-left,0px));bottom:max(10px,env(safe-area-inset-bottom,0px));z-index:40;' +
      'display:inline-flex;align-items:center;gap:7px;padding:5px 12px 5px 10px;border-radius:999px;font:600 12px/1.3 inherit;font-family:inherit;' +
      'background:var(--card,#fff);color:var(--mute,#555);border:1px solid var(--line,#ddd);box-shadow:0 4px 14px rgba(0,0,0,.12);cursor:pointer;opacity:.94;user-select:none;-webkit-user-select:none}' +
      '#sync-badge i{width:9px;height:9px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.2);flex:none}' +
      '#sync-badge[data-s="syncing"] i{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.25)}' +
      '#sync-badge[data-s="offline"] i,#sync-badge[data-s="off"] i{background:#94a3b8;box-shadow:0 0 0 3px rgba(148,163,184,.25)}' +
      '#sync-badge[data-s="error"] i{background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.25)}' +
      '@media print{#sync-badge{display:none!important}}';
    document.head.appendChild(st);
    badge = document.createElement('div');
    badge.id = 'sync-badge';
    badge.setAttribute('role', 'status');
    badge.innerHTML = '<i></i><span></span>';
    badge.addEventListener('click', function () { tick(true); });
    document.body.appendChild(badge);
    setState(ENABLED ? 'syncing' : 'off');
  }

  /* ------------------------------ talking to Supabase ------------------------------ */
  async function rpc(fn, args) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var to = setTimeout(function () { if (ctrl) ctrl.abort(); }, 12000);
    try {
      var headers = { 'Content-Type': 'application/json', 'apikey': API_KEY };
      if (/^eyJ/.test(API_KEY)) headers['Authorization'] = 'Bearer ' + API_KEY;
      var res = await fetch(API_URL + '/rest/v1/rpc/' + fn, {
        method: 'POST', headers: headers, body: JSON.stringify(args), signal: ctrl ? ctrl.signal : undefined
      });
      var text = await res.text();
      if (!res.ok) {
        var e = new Error('HTTP ' + res.status + ' ' + text.slice(0, 240));
        e.http = res.status;
        throw e;
      }
      return text ? JSON.parse(text) : null;
    } finally { clearTimeout(to); }
  }
  function fail(e) {
    var http = e && e.http;
    setState(http && http !== 408 && http !== 429 && http < 500 ? 'error' : 'offline', e && e.message);
    try { console.warn('[sync]', e && e.message ? e.message : e); } catch (x) {}
  }

  var origSave = window.save;       // saves to this phone only
  var uiDirty = false;

  function adopt(mid, res) {
    DB[mid] = clone(res.data);
    BASE[mid] = { v: res.version, d: clone(res.data) };
    origSave();
    persistBase();
    uiDirty = true;
  }

  /* download one mess (if the cloud has a newer copy) */
  async function pull(mid) {
    if (!ENABLED || !mid) return 'off';
    var b = BASE[mid];
    var res = await rpc('get_mess', { p_mess_id: mid, p_known_version: b ? b.v : null });
    if (!res) return 'none';
    if (res.unchanged) return 'same';
    if (!b || !DB[mid]) {
      adopt(mid, res);
    } else {
      var merged = merge(b.d, DB[mid], res.data);
      DB[mid] = merged;
      BASE[mid] = { v: res.version, d: clone(res.data) };
      origSave();
      persistBase();
      uiDirty = true;
      if (!deepEq(merged, res.data)) schedulePush(200);
    }
    return 'changed';
  }

  /* upload one mess */
  async function pushMess(mid) {
    for (var i = 0; i < 6; i++) {
      if (!DB[mid] || typeof DB[mid] !== 'object') return true;
      var b = BASE[mid];
      if (b && deepEq(DB[mid], b.d)) return true;
      if (!b) {
        // never synced on this phone: if the cloud already has it, use the cloud copy
        var g = await rpc('get_mess', { p_mess_id: mid });
        if (g && g.data) { adopt(mid, g); continue; }
      }
      var sent = clone(DB[mid]);
      var res = await rpc('save_mess', { p_mess_id: mid, p_data: sent, p_base_version: b ? b.v : 0 });
      if (res && res.ok) {
        BASE[mid] = { v: res.version, d: sent };
        persistBase();
        return true;
      }
      if (res && res.data) {
        // someone else saved first: merge their changes with mine and try again
        DB[mid] = b ? merge(b.d, DB[mid], res.data) : clone(res.data);
        BASE[mid] = { v: res.version, d: clone(res.data) };
        origSave();
        persistBase();
        uiDirty = true;
        continue;
      }
      return false;
    }
    return false;
  }

  var pushTimer = null, pushing = false, pushAgain = false;
  function schedulePush(ms) {
    if (!ENABLED) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushAll, ms == null ? 600 : ms);
  }
  function dirtyIds() {
    return Object.keys(DB || {}).filter(function (k) {
      return DB[k] && typeof DB[k] === 'object' && !(BASE[k] && deepEq(DB[k], BASE[k].d));
    });
  }
  async function pushAll() {
    if (!ENABLED) return;
    if (pushing) { pushAgain = true; return; }
    pushing = true;
    try {
      var ids = dirtyIds();
      if (ids.length) {
        setState('syncing');
        var allOk = true;
        for (var i = 0; i < ids.length; i++) { if (!(await pushMess(ids[i]))) allOk = false; }
        if (allOk) setState('ok');
        else { setState('error', 'The cloud did not accept the save'); clearTimeout(pushTimer); pushTimer = setTimeout(pushAll, 10000); }
      }
    } catch (e) {
      fail(e);
      pushAgain = false;
      clearTimeout(pushTimer);
      pushTimer = setTimeout(pushAll, 8000);
    } finally {
      pushing = false;
    }
    if (pushAgain) { pushAgain = false; schedulePush(300); }
    refreshUI();
  }

  /* ------------------------------ keep the screen fresh ------------------------------ */
  function userBusy() {
    var a = document.activeElement;
    if (a && a !== document.body && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest && a.closest('#app')) return true;
    if (document.querySelector('#app .ov')) return true;
    var fields = document.querySelectorAll('#app input:not([type=file]):not([type=button]), #app textarea');
    for (var i = 0; i < fields.length; i++) {
      if (fields[i].value !== fields[i].defaultValue) return true;   // typed but not saved yet
    }
    return false;
  }
  function afterRemoteChange() {
    try {
      // my account was removed by the admin -> back to login
      if (S.mid && S.uid && DB[S.mid]) {
        var still = (DB[S.mid].members || []).some(function (x) { return x && x.uid === S.uid; });
        if (!still) { logout(); return true; }
      }
      // waiting for approval: move on automatically once approved
      if (S.pend && S.screen === 'pending_lock' && DB[S.pend.mid]) {
        var p = S.pend;
        var approved = (DB[p.mid].members || []).some(function (x) {
          return x && (x.uid === p.uid || (p.email && normEmail(x.email) === normEmail(p.email)));
        });
        if (approved) { window.refreshPending(); return true; }
      }
    } catch (e) {}
    return false;
  }
  function refreshUI() {
    if (!uiDirty) return;
    if (!S.mid && !S.pend) { uiDirty = false; return; }
    if (userBusy()) return;
    uiDirty = false;
    if (afterRemoteChange()) return;
    try { render(); } catch (e) {}
  }

  /* ------------------------------ polling ------------------------------ */
  var ticking = false;
  async function tick(force) {
    if (!ENABLED || ticking) return;
    if (document.hidden && !force) return;
    ticking = true;
    try {
      var want = Object.create(null);
      if (S.mid) want[S.mid] = 1;
      if (S.pend && S.pend.mid) want[S.pend.mid] = 1;
      if (S.verify && S.verify.mid) want[S.verify.mid] = 1;
      var ids = Object.keys(want);
      for (var i = 0; i < ids.length; i++) await pull(ids[i]);
      if (window.__publishEjs) window.__publishEjs();
      if (state !== 'syncing' || !dirtyIds().length) setState('ok');
    } catch (e) { fail(e); }
    ticking = false;
    if (dirtyIds().length) schedulePush(100);
    refreshUI();
  }

  /* ------------------------------ hook into the app (no edits to its code) ------------------------------ */
  if (ENABLED) {
    window.save = function () {
      var r = origSave.apply(this, arguments);
      schedulePush(600);
      return r;
    };

    var origLogin = window.login;
    window.login = async function () {
      try { var mid = v('mid'); if (mid) { setState('syncing'); await pull(mid); setState('ok'); } } catch (e) { fail(e); }
      return origLogin.apply(this, arguments);
    };

    var origCreate = window.create;
    window.create = async function () {
      var id = v('mi');
      if (id) {
        try { setState('syncing'); await pull(id); setState('ok'); }
        catch (e) {
          fail(e);
          return err(bn() ? 'নতুন মেস খুলতে ইন্টারনেট দরকার। সংযোগ দেখে আবার চেষ্টা করুন।' : 'An internet connection is needed to create a new mess. Please check it and try again.');
        }
      }
      return origCreate.apply(this, arguments);
    };

    var origRefreshPending = window.refreshPending;
    window.refreshPending = async function () {
      try { if (S.pend) await pull(S.pend.mid); } catch (e) { fail(e); }
      return origRefreshPending.apply(this, arguments);
    };

    document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(true); });
    window.addEventListener('online', function () { tick(true); schedulePush(100); });
    window.addEventListener('focus', function () { tick(true); });
    // when the user finishes typing / closes a pop-up, show any waiting updates
    document.addEventListener('focusout', function () { setTimeout(refreshUI, 400); });
    document.addEventListener('click', function () { setTimeout(refreshUI, 400); });
  }

  /* ------------------------------ EmailJS settings ------------------------------
     Order of use:  1) this phone's own saved settings
                    2) settings written in config.js   (best: set once for everybody)
                    3) settings the admin typed in the app, shared through the mess data */
  (function () {
    var origGetCfg = window.getEmailJsCfg;
    if (typeof origGetCfg !== 'function') return;
    function cfgOk(c) { return !!(c && c.publicKey && c.serviceId && c.templateId); }
    function clean(c) { return { publicKey: String(c.publicKey).trim(), serviceId: String(c.serviceId).trim(), templateId: String(c.templateId).trim() }; }
    function sharedCfgMid() { return (S.verify && S.verify.mid) || S.mid || (S.pend && S.pend.mid) || null; }
    window.getEmailJsCfg = function () {
      var c = origGetCfg.apply(this, arguments);
      if (cfgOk(c)) return c;
      if (cfgOk(CFG.emailjs)) return clean(CFG.emailjs);
      var mid = sharedCfgMid(), sh = mid && DB[mid] && DB[mid].ejs;
      if (cfgOk(sh)) return clean(sh);
      return c;
    };
    if (!ENABLED) return;   // sharing through the cloud only makes sense with Supabase
    var origSaveCfg = window.saveEmailJsCfg;
    window.saveEmailJsCfg = function () {
      var mid = sharedCfgMid();
      var r = origSaveCfg.apply(this, arguments);
      try {
        var raw = JSON.parse(localStorage.getItem('mess_emailjs_cfg') || 'null');
        if (mid && DB[mid] && cfgOk(raw) && !deepEq(DB[mid].ejs, raw)) { DB[mid].ejs = clean(raw); save(); }
      } catch (e) {}
      return r;
    };
    var origClearCfg = window.clearEmailJsCfg;
    window.clearEmailJsCfg = function () {
      var mid = sharedCfgMid();
      try { if (mid && DB[mid] && DB[mid].ejs) { delete DB[mid].ejs; save(); } } catch (e) {}
      return origClearCfg.apply(this, arguments);
    };
    // an admin who already set EmailJS up on this phone: share it with the mess once
    window.__publishEjs = function () {
      try {
        if (!S.mid || !DB[S.mid] || DB[S.mid].ejs) return;
        var raw = JSON.parse(localStorage.getItem('mess_emailjs_cfg') || 'null');
        if (cfgOk(raw)) { DB[S.mid].ejs = clean(raw); save(); }
      } catch (e) {}
    };
  })();

  function start() {
    buildBadge();
    if (!ENABLED) { return; }
    setInterval(tick, POLL_MS);
    schedulePush(300);   // uploads anything this phone has that the cloud does not
    tick(true);
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);

  window.MessSync = { enabled: ENABLED, pull: pull, pushAll: pushAll, tick: tick, merge: merge, deepEq: deepEq, base: BASE };
})();

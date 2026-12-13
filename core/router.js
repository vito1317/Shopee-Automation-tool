/*
 * core/router.js — 全擴充共用的路由表與模組路由器（SatRoutes、SatRouter）
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * SatRoutes.<ID> : RegExp（比對 location.pathname；所有 id 段都是 ([^/?#]+)）
 *   QUEUE SCAN_OLD SCAN_NEW CO_DETAIL DROPOFF NDD_LIST NDD_DETAIL NDD_OLD FBS_LIST FBS_DETAIL BOXTO_LIST BOXTO_SCAN
 *   SC_LIST STORAGE STORAGE_VIEW OVERVIEW SHIFT PRINTER_CONF KIOSK KIOSK_HOME
 * SatRoutes.match(pathname) → string[]   符合的路由 id
 *
 * SatRouter.register({id, match(url), enabled(settings), enter(ctx), leave?(ctx), onSettings?(changes, ctx),
 *                     onRoute?(url, ctx), api?:[pathKey]})
 *     id 用 '<group>.<module>'（例如 'packing.pause'）。url 是 URL 物件。
 *     active = match(url) && enabled(settings) && !停用 && !(暫停中且不在 except)
 *     false→true 呼叫 enter；true→false 呼叫 leave（ctx 內登記的東西全部自動清掉）。
 *     仍然 active 但 href 改變時呼叫 onRoute(url, ctx)（沒提供就不做事）。
 *     api：active 期間要訂閱的 API 路徑（只訂閱；要處理事件請用 ctx.onApi）。
 * ctx（每次 enter 都是新的）：
 *     id, url（目前 URL）, settings（唯讀快照，getter）, signal（AbortSignal，leave 時 abort）
 *     interval(fn, ms) / timeout(fn, ms) → id      on(target, type, fn, opts) → off
 *     onApi(pathKey, fn) → off（SatBridge.on 的包裝）   onDom(fn) → off（共用 MutationObserver，rAF＋最少 150ms 節流）
 *     el(node) → node（leave 時 remove）            raf(fn) → id      cleanup(fn)（leave 時呼叫）
 *     requireSelectors([sel], {timeoutMs=8000}) → Promise<boolean>   等不到就停用這個模組（console 只警告一次）
 *     warnOnce(tag, ...args)
 * SatRouter.refresh()                    重新評估（換頁、設定變更時會自動呼叫）
 * SatRouter.suspendAll(reason, {except:[ids]}) / resumeAll()   暫停期間 SatSpeech 只接受 owner 'system'
 * SatRouter.isSuspended() → boolean
 * SatRouter.settings() → 目前設定快照（凍結）   SatRouter.ready() → Promise（第一次載入設定並評估完成）
 * SatRouter.activeIds() → string[]      SatRouter.isActive(id) → boolean
 * SatRouter.setBusy(owner, bool) / isBusy() → boolean   批次工作旗標（例如列印、多店掃描）
 *
 * 換頁偵測：page/bridge.js 送的 'sat-locationchange'、popstate、1000ms 保底輪詢；同一個 href 100ms 內只處理一次。
 * 每次呼叫 enter／leave／onDom／onSettings／onRoute 都包 try/catch，例外只 console.warn 一次，不影響其他模組。
 * 路由器在 document.body 出現後才開始評估（K14）。
 */
(function (root) {
  'use strict';
  if (root.SatRouter) return;
  const doc = root.document;

  const ID = '([^/?#]+)';
  const SatRoutes = {
    QUEUE: /^\/queueing-management\/queueing-task\/?$/,
    SCAN_OLD: new RegExp('^/outbound-management/self-collection-outbound/(start-outbound/' + ID + '|create-outbound-task)/?$'),
    SCAN_NEW: new RegExp('^/outbound-management-new/self-collection-outbound/(start-outbound/' + ID + '|create-outbound-task)/?$'),
    CO_DETAIL: new RegExp('^/outbound-management/self-collection-outbound/detail/' + ID + '/?$'),
    DROPOFF: new RegExp('^/inbound-management/receive-task/(detail|create)/' + ID + '/?$'),
    NDD_LIST: /^\/outbound-management\/pack-to\/?$/,
    NDD_DETAIL: new RegExp('^/outbound-management-new/pack-to/detail/' + ID + '/?$'),
    NDD_OLD: new RegExp('^/outbound-management/pack-to/detail/' + ID + '/?$'),
    FBS_LIST: /^\/outbound-management\/pack-seller-to(\/list)?\/?$/,
    FBS_DETAIL: new RegExp('^/outbound-management/pack-seller-to/detail/' + ID + '/?$'),
    BOXTO_LIST: /^\/outbound-management\/pack-drop-off-to\/?$/,
    BOXTO_SCAN: /^\/outbound-management\/pack-drop-off-to\/scan-to-new\/?$/,
    SC_LIST: /^\/order-management\/(self-collection|return-self-collection)\/?$/,
    STORAGE: /^\/inventory-management\/storage-list\/?$/,
    STORAGE_VIEW: /^\/inventory-management\/storage-list\/view\/?$/,
    OVERVIEW: /^\/report-center\/point-overview\/?$/,
    SHIFT: /^\/finance-management\/shift-amount-collected\/?$/,
    PRINTER_CONF: /^\/printer-management\/printer-config\/?$/,
    KIOSK: /^\/(queueing-management\/check-in-homepage(\/|$)|outbound-management\/self-collection-check-in(\/|$))/,
    KIOSK_HOME: /^\/queueing-management\/check-in-homepage\/?$/,
  };
  Object.defineProperty(SatRoutes, 'match', {
    value: (pathname) => Object.keys(SatRoutes).filter((k) => SatRoutes[k] instanceof RegExp && SatRoutes[k].test(pathname)),
    enumerable: false,
  });
  Object.freeze(SatRoutes);

  // ---------- 狀態 ----------
  const modules = []; // {def, active, ctx, disabled, warned:Set, apiOffs}
  let settings = null;
  let started = false;
  let suspended = null; // {reason, except:Set}
  let lastHref = null;
  let lastHrefAt = 0;
  const busy = new Set();
  let readyResolve;
  const readyP = new Promise((r) => (readyResolve = r));

  function warnOnce(m, tag, args) {
    const k = String(tag);
    if (m.warned.has(k)) return;
    m.warned.add(k);
    if (root.console) root.console.warn.apply(root.console, ['[SatRouter] ' + m.def.id + ' ' + k].concat(args || []));
  }
  function guard(m, phase, fn) {
    try {
      return fn();
    } catch (e) {
      warnOnce(m, phase + ' 發生例外', [e]);
      return undefined;
    }
  }

  // ---------- 共用 DOM observer ----------
  const domHandlers = new Set(); // {m, fn}
  let mo = null;
  let domPending = false;
  let lastDomRun = 0;
  let domTimer = null;
  function runDom() {
    domPending = false;
    lastDomRun = Date.now();
    Array.from(domHandlers).forEach((h) => {
      if (h.m.active) guard(h.m, 'onDom', () => h.fn());
    });
  }
  function scheduleDom() {
    if (domPending) return;
    domPending = true;
    const wait = Math.max(0, 150 - (Date.now() - lastDomRun));
    clearTimeout(domTimer);
    domTimer = setTimeout(() => {
      if (typeof root.requestAnimationFrame === 'function') root.requestAnimationFrame(runDom);
      else runDom();
    }, wait);
  }
  function syncObserver() {
    if (domHandlers.size && !mo && doc && doc.body && root.MutationObserver) {
      mo = new root.MutationObserver(scheduleDom);
      mo.observe(doc.body, { childList: true, subtree: true });
    } else if (!domHandlers.size && mo) {
      mo.disconnect();
      mo = null;
    }
  }

  // ---------- ctx ----------
  function makeCtx(m, url) {
    const intervals = new Set();
    const timeouts = new Set();
    const rafs = new Set();
    const offs = [];
    const els = new Set();
    const ac = typeof AbortController === 'function' ? new AbortController() : { signal: { aborted: false, addEventListener() {}, removeEventListener() {} }, abort() {} };
    let alive = true;
    const ctx = {
      id: m.def.id,
      url,
      get settings() {
        return settings;
      },
      signal: ac.signal,
      get alive() {
        return alive;
      },
      interval(fn, ms) {
        const id = setInterval(() => alive && guard(m, 'interval', fn), ms);
        intervals.add(id);
        return id;
      },
      timeout(fn, ms) {
        const id = setTimeout(() => {
          timeouts.delete(id);
          if (alive) guard(m, 'timeout', fn);
        }, ms);
        timeouts.add(id);
        return id;
      },
      raf(fn) {
        if (typeof root.requestAnimationFrame !== 'function') return ctx.timeout(fn, 16);
        const id = root.requestAnimationFrame((t) => {
          rafs.delete(id);
          if (alive) guard(m, 'raf', () => fn(t));
        });
        rafs.add(id);
        return id;
      },
      on(target, type, fn, opts) {
        if (!target || !target.addEventListener) return () => {};
        const h = function (e) {
          if (alive) return guard(m, 'on:' + type, () => fn.call(this, e));
        };
        target.addEventListener(type, h, opts);
        let done = false;
        const off = () => {
          if (done) return;
          done = true;
          target.removeEventListener(type, h, opts);
        };
        offs.push(off);
        return off;
      },
      onApi(pathKey, fn) {
        if (!root.SatBridge) return () => {};
        const off = root.SatBridge.on(pathKey, (evt) => alive && guard(m, 'onApi', () => fn(evt)));
        offs.push(off);
        return off;
      },
      onDom(fn) {
        const h = { m, fn };
        domHandlers.add(h);
        syncObserver();
        const off = () => {
          domHandlers.delete(h);
          syncObserver();
        };
        offs.push(off);
        return off;
      },
      el(node) {
        if (node) els.add(node);
        return node;
      },
      cleanup(fn) {
        offs.push(() => guard(m, 'cleanup', fn));
      },
      warnOnce(tag, ...args) {
        warnOnce(m, tag, args);
      },
      requireSelectors(sels, opts) {
        const timeoutMs = (opts && opts.timeoutMs) || 8000;
        const ok = () => sels.every((s) => doc.querySelector(s));
        return new Promise((resolve) => {
          if (ok()) return resolve(true);
          let off = null;
          const t = ctx.timeout(() => {
            if (off) off();
            if (ok()) return resolve(true);
            warnOnce(m, '必要選擇器不存在，停用此模組', [sels.filter((s) => !doc.querySelector(s))]);
            m.disabled = true;
            resolve(false);
            Promise.resolve().then(evaluate);
          }, timeoutMs);
          off = ctx.onDom(() => {
            if (ok()) {
              clearTimeout(t);
              timeouts.delete(t);
              off();
              resolve(true);
            }
          });
        });
      },
      // 內部：leave 時呼叫
      _dispose() {
        alive = false;
        intervals.forEach((id) => clearInterval(id));
        timeouts.forEach((id) => clearTimeout(id));
        if (typeof root.cancelAnimationFrame === 'function') rafs.forEach((id) => root.cancelAnimationFrame(id));
        intervals.clear();
        timeouts.clear();
        rafs.clear();
        offs.splice(0).forEach((off) => {
          try {
            off();
          } catch (_) {
            /* 忽略 */
          }
        });
        els.forEach((n) => {
          try {
            if (n && n.remove) n.remove();
          } catch (_) {
            /* 忽略 */
          }
        });
        els.clear();
        try {
          ac.abort();
        } catch (_) {
          /* 忽略 */
        }
      },
      _counts() {
        return { intervals: intervals.size, timeouts: timeouts.size, rafs: rafs.size, offs: offs.length, els: els.size };
      },
    };
    return ctx;
  }

  // ---------- 評估 ----------
  function currentUrl() {
    try {
      return new URL(root.location.href);
    } catch (_) {
      return null;
    }
  }
  function shouldBeActive(m, url) {
    if (m.disabled || !settings || !url) return false;
    if (suspended && !suspended.except.has(m.def.id)) return false;
    const match = guard(m, 'match', () => !!m.def.match(url));
    if (!match) return false;
    return !!guard(m, 'enabled', () => !!m.def.enabled(settings));
  }
  function enter(m, url) {
    m.active = true;
    m.ctx = makeCtx(m, url);
    m.href = url.href;
    m.apiOffs = (m.def.api || []).map((p) => (root.SatBridge ? root.SatBridge.subscribe(p) : () => {}));
    guard(m, 'enter', () => m.def.enter && m.def.enter(m.ctx));
  }
  function leave(m) {
    const ctx = m.ctx;
    m.active = false;
    if (ctx) guard(m, 'leave', () => m.def.leave && m.def.leave(ctx));
    (m.apiOffs || []).forEach((off) => off());
    m.apiOffs = [];
    if (ctx) ctx._dispose();
    m.ctx = null;
    syncObserver();
  }
  let evaluating = false;
  let again = false;
  function evaluate() {
    if (!started) return;
    if (evaluating) {
      again = true;
      return;
    }
    evaluating = true;
    try {
      do {
        again = false;
        const url = currentUrl();
        modules.forEach((m) => {
          const want = shouldBeActive(m, url);
          if (m.active && !want) leave(m);
          else if (!m.active && want) enter(m, url);
          else if (m.active && want && url && m.href !== url.href) {
            m.href = url.href;
            m.ctx.url = url;
            if (m.def.onRoute) guard(m, 'onRoute', () => m.def.onRoute(url, m.ctx));
          }
        });
      } while (again);
    } finally {
      evaluating = false;
    }
  }

  function onLocation() {
    const href = String(root.location && root.location.href);
    const t = Date.now();
    if (href === lastHref && t - lastHrefAt < 100) return;
    if (href === lastHref) return; // href 沒變不需要重算（設定變更另外觸發）
    lastHref = href;
    lastHrefAt = t;
    evaluate();
  }

  function onSettingsChanged(changes, snap) {
    settings = snap;
    modules.forEach((m) => {
      if (m.active && m.def.onSettings) guard(m, 'onSettings', () => m.def.onSettings(changes, m.ctx));
    });
    evaluate();
  }

  function waitBody() {
    return new Promise((resolve) => {
      if (!doc || doc.body) return resolve();
      const done = () => {
        if (doc.body) {
          if (mo2) mo2.disconnect();
          doc.removeEventListener('DOMContentLoaded', done);
          resolve();
        }
      };
      let mo2 = null;
      if (root.MutationObserver && doc.documentElement) {
        mo2 = new root.MutationObserver(done);
        mo2.observe(doc.documentElement, { childList: true });
      }
      doc.addEventListener('DOMContentLoaded', done);
    });
  }

  async function start() {
    if (started) return;
    try {
      if (root.SatSettings) {
        settings = Object.freeze(await root.SatSettings.load());
        root.SatSettings.onChange(onSettingsChanged);
      } else {
        settings = Object.freeze({});
      }
    } catch (e) {
      if (root.console) root.console.warn('[SatRouter] 讀取設定失敗，使用預設值', e);
      settings = Object.freeze(root.SatSettings ? root.SatSettings.defaults() : {});
    }
    await waitBody();
    started = true;
    lastHref = String(root.location && root.location.href);
    lastHrefAt = Date.now();
    if (doc) doc.addEventListener('sat-locationchange', onLocation);
    root.addEventListener && root.addEventListener('popstate', onLocation);
    const poll = setInterval(onLocation, 1000); // 保底輪詢
    if (poll && typeof poll.unref === 'function') poll.unref(); // node 測試不要卡住行程
    evaluate();
    readyResolve();
  }

  const SatRouter = {
    register(def) {
      if (!def || !def.id || typeof def.match !== 'function' || typeof def.enabled !== 'function' || typeof def.enter !== 'function') {
        throw new Error('SatRouter.register：需要 id、match、enabled、enter');
      }
      if (modules.some((m) => m.def.id === def.id)) throw new Error('SatRouter.register：id 重複 ' + def.id);
      modules.push({ def, active: false, ctx: null, disabled: false, warned: new Set(), apiOffs: [], href: null });
      if (started) evaluate();
    },
    refresh() {
      evaluate();
    },
    suspendAll(reason, opts) {
      suspended = { reason: String(reason || ''), except: new Set((opts && opts.except) || []) };
      if (root.SatSpeech) root.SatSpeech.setSuspended(true);
      evaluate();
    },
    resumeAll() {
      suspended = null;
      if (root.SatSpeech) root.SatSpeech.setSuspended(false);
      evaluate();
    },
    isSuspended: () => !!suspended,
    settings: () => settings,
    ready: () => readyP,
    activeIds: () => modules.filter((m) => m.active).map((m) => m.def.id),
    isActive: (id) => modules.some((m) => m.def.id === id && m.active),
    setBusy(owner, v) {
      if (v) busy.add(String(owner));
      else busy.delete(String(owner));
    },
    isBusy: () => busy.size > 0,
    /** 測試用 */
    _debug: () => ({ modules: modules.map((m) => ({ id: m.def.id, active: m.active, disabled: m.disabled, counts: m.ctx ? m.ctx._counts() : null })), domHandlers: domHandlers.size, observing: !!mo }),
    _start: start,
  };

  root.SatRoutes = SatRoutes;
  root.SatRouter = Object.freeze(SatRouter);
  // 自動啟動（測試環境可設 globalThis.__SAT_NO_AUTOSTART = true，自己呼叫 _start）
  if (!root.__SAT_NO_AUTOSTART) start();
})(typeof globalThis !== 'undefined' ? globalThis : this);

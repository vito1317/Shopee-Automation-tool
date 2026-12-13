/*
 * core/dom.js — 輸入框與 DOM 工具（SatDom）
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * SatDom.field(name, root=document) → HTMLInputElement|null
 *     SPX React 表單把欄位名稱放在 wrapper 的 data-name：`[data-name="x"] input, input[data-name="x"]`
 * SatDom.setValue(input, v, {change=false}) → boolean
 *     用原生 value setter（React 才收得到），再送冒泡的 input 事件（change:true 時多送 change）
 * SatDom.pressEnter(input) → boolean            依序送 keydown／keypress／keyup（Enter，keyCode 13），回傳 keydown 是否沒被 preventDefault
 * SatDom.focus(el)                              程式 focus，並在 WeakSet 記錄 300ms
 * SatDom.isProgrammaticFocus(el) → boolean      300ms 內由 SatDom.focus 觸發的 focus
 * SatDom.recentTrustedIntent(el, ms=300) → boolean
 *     最近 ms 內：el（或它的子孫）上有可信任的 pointerdown，或有可信任的 Tab keydown（P5）
 * SatDom.lastTrusted() → {pointer:{target,t}|null, tab:{t}|null}
 * SatDom.isVisible(el) → boolean
 * SatDom.visibleModal(root=document) → Element|null
 *     `.ssc-react-modal-content, .ssc-dialog, .ssc-message-box, [role=dialog]` 中可見的最後一個（不含我們自己的 sat- 元素）
 * SatDom.waitFor(fn, {timeoutMs=5000, ctx, signal, intervalMs=200}) → Promise<值|null>
 *     fn() 回傳 truthy 就 resolve 那個值；逾時、ctx 離開或 signal 中止 → null。DOM 變動時也會立刻重算。
 * SatDom.text(el) → string                      trim 後壓縮空白
 * SatDom.watchToast({type:'success'|'error'|'any', pattern?, timeoutMs?, onMatch?, signal?, ctx?}) → {promise, stop}
 *     觀察新出現的 `.ssc-react-message`、`.ssc-message`（排除 #extension-custom-message 與 sat- 元素）。
 *     沒給 onMatch：第一則符合就 resolve {el, text, type}，逾時 resolve null。
 *     有給 onMatch：每則符合都呼叫，直到 stop()／signal／ctx 離開。
 * SatDom.toastType(el) → 'success'|'error'|'warning'|'info'
 */
(function (root) {
  'use strict';
  if (root.SatDom) return;
  const doc = root.document;

  function cssEscape(s) {
    if (root.CSS && typeof root.CSS.escape === 'function') return root.CSS.escape(s);
    return String(s).replace(/["\\\]\[]/g, '\\$&');
  }

  function field(name, scope) {
    const r = scope || doc;
    if (!r || !r.querySelector) return null;
    const n = cssEscape(name);
    return r.querySelector('[data-name="' + n + '"] input, input[data-name="' + n + '"]');
  }

  function setValue(input, v, opts) {
    if (!input) return false;
    const proto =
      root.HTMLTextAreaElement && input instanceof root.HTMLTextAreaElement
        ? root.HTMLTextAreaElement.prototype
        : root.HTMLInputElement && input instanceof root.HTMLInputElement
          ? root.HTMLInputElement.prototype
          : Object.getPrototypeOf(input);
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(input, String(v));
    else input.value = String(v);
    input.dispatchEvent(new root.Event('input', { bubbles: true }));
    if (opts && opts.change) input.dispatchEvent(new root.Event('change', { bubbles: true }));
    return true;
  }

  function keyEvent(type) {
    // keyCode／which 放進 init：頁面環境（SPX 的 listener）看到的是同一個原生事件，defineProperty 只對本 world 有效
    const e = new root.KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, charCode: type === 'keypress' ? 13 : 0, bubbles: true, cancelable: true });
    if (e.keyCode !== 13) try {
      Object.defineProperty(e, 'keyCode', { get: () => 13 });
      Object.defineProperty(e, 'which', { get: () => 13 });
    } catch (_) {
      /* 忽略 */
    }
    return e;
  }
  function pressEnter(input) {
    if (!input) return false;
    const ok = input.dispatchEvent(keyEvent('keydown'));
    input.dispatchEvent(keyEvent('keypress'));
    input.dispatchEvent(keyEvent('keyup'));
    return ok;
  }

  const progFocus = new WeakMap(); // el → 到期時間
  function focus(el) {
    if (!el || typeof el.focus !== 'function') return;
    progFocus.set(el, Date.now() + 300);
    try {
      el.focus();
    } catch (_) {
      /* 忽略 */
    }
  }
  function isProgrammaticFocus(el) {
    const t = el && progFocus.get(el);
    return !!t && Date.now() <= t;
  }

  // ---- 可信任的使用者意圖（P5） ----
  let lastPointer = null;
  let lastTab = null;
  if (doc && doc.addEventListener) {
    doc.addEventListener(
      'pointerdown',
      (e) => {
        if (e.isTrusted) lastPointer = { target: e.target, t: Date.now() };
      },
      true
    );
    doc.addEventListener(
      'keydown',
      (e) => {
        if (e.isTrusted && e.key === 'Tab') lastTab = { t: Date.now() };
      },
      true
    );
  }
  function recentTrustedIntent(el, ms) {
    const win = typeof ms === 'number' ? ms : 300;
    const t = Date.now();
    if (lastTab && t - lastTab.t <= win) return true;
    if (lastPointer && t - lastPointer.t <= win && el) {
      const tg = lastPointer.target;
      if (tg === el || (el.contains && tg && el.contains(tg)) || (tg && tg.contains && tg.contains(el))) return true;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    try {
      if (el.getClientRects().length === 0) return false;
      const cs = root.getComputedStyle ? root.getComputedStyle(el) : null;
      if (cs && (cs.visibility === 'hidden' || cs.display === 'none')) return false;
    } catch (_) {
      return false;
    }
    return true;
  }

  function isOurs(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const id = n.id || '';
      if (id === 'extension-custom-message' || id.indexOf('sat-') === 0) return true;
      if (n.classList && Array.prototype.some.call(n.classList, (c) => c.indexOf('sat-') === 0)) return true;
    }
    return false;
  }

  const MODAL_SEL = '.ssc-react-modal-content, .ssc-dialog, .ssc-message-box, [role=dialog]';
  function visibleModal(scope) {
    const r = scope || doc;
    if (!r) return null;
    const all = Array.from(r.querySelectorAll(MODAL_SEL)).filter((el) => !isOurs(el) && isVisible(el));
    return all.length ? all[all.length - 1] : null;
  }

  function text(el) {
    return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function onBody(cb) {
    if (doc.body) return cb(doc.body);
    const mo = new root.MutationObserver(() => {
      if (doc.body) {
        mo.disconnect();
        cb(doc.body);
      }
    });
    mo.observe(doc.documentElement, { childList: true });
  }

  function waitFor(fn, opts) {
    opts = opts || {};
    const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 5000;
    const intervalMs = opts.intervalMs || 200;
    const signal = opts.signal || (opts.ctx && opts.ctx.signal);
    return new Promise((resolve) => {
      let done = false;
      let mo = null;
      let iv = null;
      let to = null;
      const finish = (v) => {
        if (done) return;
        done = true;
        if (mo) mo.disconnect();
        clearInterval(iv);
        clearTimeout(to);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(v);
      };
      const onAbort = () => finish(null);
      const check = () => {
        let v;
        try {
          v = fn();
        } catch (_) {
          v = null;
        }
        if (v) finish(v);
      };
      if (signal) {
        if (signal.aborted) return finish(null);
        signal.addEventListener('abort', onAbort, { once: true });
      }
      check();
      if (done) return;
      iv = setInterval(check, intervalMs);
      to = setTimeout(() => finish(null), timeoutMs);
      if (doc && root.MutationObserver) {
        mo = new root.MutationObserver(check);
        mo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      }
    });
  }

  function toastType(el) {
    const cls = (n) => (n && typeof n.className === 'string' ? n.className : (n && n.getAttribute && n.getAttribute('class')) || '');
    const all = [cls(el)].concat(Array.from(el.querySelectorAll('[class]')).map(cls)).join(' ').toLowerCase();
    if (/success/.test(all)) return 'success';
    if (/error|fail|danger/.test(all)) return 'error';
    if (/warn/.test(all)) return 'warning';
    return 'info';
  }

  const TOAST_SEL = '.ssc-react-message, .ssc-message';
  function watchToast(opts) {
    opts = opts || {};
    const type = opts.type || 'any';
    const pattern = opts.pattern;
    const signal = opts.signal || (opts.ctx && opts.ctx.signal);
    const seen = new WeakMap(); // el → 已處理過的文字
    let mo = null;
    let to = null;
    let stopped = false;
    let resolveFn;
    const promise = new Promise((r) => (resolveFn = r));
    function stop(v) {
      if (stopped) return;
      stopped = true;
      if (mo) mo.disconnect();
      clearTimeout(to);
      resolveFn(v === undefined ? null : v);
    }
    function scan() {
      if (stopped) return;
      const els = Array.from(doc.querySelectorAll(TOAST_SEL)).filter((el) => !isOurs(el));
      for (const el of els) {
        // 巢狀時只看最外層
        if (el.parentElement && el.parentElement.closest && el.parentElement.closest(TOAST_SEL)) continue;
        const t = text(el);
        if (!t || seen.get(el) === t) continue;
        seen.set(el, t);
        const tt = toastType(el);
        if (type !== 'any' && tt !== type) continue;
        if (pattern && !pattern.test(t)) continue;
        const hit = { el, text: t, type: tt };
        if (typeof opts.onMatch === 'function') {
          try {
            opts.onMatch(hit);
          } catch (e) {
            if (root.console) root.console.warn('[SatDom] watchToast 回呼例外', e);
          }
        } else {
          stop(hit);
          return;
        }
      }
    }
    // 已經在畫面上的訊息當作「看過了」，只觀察之後出現或文字改變的
    Array.from(doc.querySelectorAll(TOAST_SEL)).forEach((el) => seen.set(el, text(el)));
    if (signal) {
      if (signal.aborted) stop(null);
      else signal.addEventListener('abort', () => stop(null), { once: true });
    }
    if (!stopped) {
      mo = new root.MutationObserver(scan);
      onBody((b) => !stopped && mo.observe(b, { childList: true, subtree: true, characterData: true }));
      if (typeof opts.timeoutMs === 'number') to = setTimeout(() => stop(null), opts.timeoutMs);
    }
    return { promise, stop: () => stop(null) };
  }

  root.SatDom = Object.freeze({
    field,
    setValue,
    pressEnter,
    focus,
    isProgrammaticFocus,
    recentTrustedIntent,
    lastTrusted: () => ({ pointer: lastPointer, tab: lastTab }),
    isVisible,
    visibleModal,
    waitFor,
    text,
    watchToast,
    toastType,
    isOurs,
    MODAL_SEL,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

/*
 * core/toast.js — Toast 與共用 UI（SatToast、SatUI）
 *
 * 規則：只動自己的元素（#extension-custom-message、#sat-*、.sat-*），絕不改寫或隱藏 SPX 的 .ssc-message。
 *       所有文字都用 textContent；樣式在 content.css。
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * SatToast.show(text, type='info'|'success'|'error', {ms=2500}) → HTMLElement
 *     建立或沿用 #extension-custom-message，用 hidden 屬性切換顯示。
 * SatToast.hide()
 *
 * SatUI.confirm({title, body, options:[{key:'1', label, value, primary}], timeoutMs, timeoutValue, cancelValue=null,
 *                ignoreKeysMs=800, kind='default'|'kiosk'|<字串>}) → Promise<value>
 *     - 數字鍵（含數字鍵盤）選對應 key 的選項；Enter 選 primary；Esc 回 cancelValue；點按鈕也可以。
 *     - 開啟後 ignoreKeysMs 內的按鍵一律吞掉（避免掃描槍的 Enter 直接選到）。
 *     - 同時只開一個：開新的會先把舊的以 cancelValue 關掉。
 *     - kind 只影響 class（.sat-confirm--<kind>）與層級（kiosk 用 --sat-z-lock）。
 *     - body 可以是字串、字串陣列（每項一段）或 Node。
 *     - 回傳的 Promise 另外帶 .close(value) 可以從外部關閉。
 * SatUI.closeConfirm(value?)     關閉目前的確認框（回 value，省略則回 cancelValue）
 * SatUI.isConfirmOpen() → boolean
 * SatUI.fab(id, label, onClick, {order=0, title}) → HTMLButtonElement   右下角往上堆疊（#sat-fab-<id>），會避開 #rb-bar
 * SatUI.removeFab(id)
 * SatUI.toolbar(anchor, id) → HTMLElement      在 anchor 後面插入 div.sat-toolbar#sat-toolbar-<id>（已存在就沿用）
 * SatUI.focusRing(el, ms=0) → remove()         在 el 加上 .sat-focus-ring 外框；ms>0 時自動移除
 * SatUI.beep(kind='ime'|'bell'|'ok'|'error') → Promise<boolean>
 *     WebAudio 產生音效；被自動播放政策擋住時，等下一次使用者操作（pointerdown／keydown）再補播。
 * SatUI.escapeHtml(s) → string
 */
(function (root) {
  'use strict';
  if (root.SatToast && root.SatUI) return;
  const doc = root.document;

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function mk(tag, cls, txt) {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (txt != null) el.textContent = String(txt);
    return el;
  }
  function host() {
    return doc.body || doc.documentElement;
  }

  // ---------- Toast ----------
  let toastTimer = null;
  function show(text, type, opts) {
    const t = type === 'success' || type === 'error' ? type : 'info';
    const ms = opts && typeof opts.ms === 'number' ? opts.ms : 2500;
    let box = doc.getElementById('extension-custom-message');
    if (!box) {
      box = doc.createElement('div');
      box.id = 'extension-custom-message';
      box.setAttribute('role', 'status');
      host().appendChild(box);
    }
    box.className = 'sat-toast sat-toast--' + t;
    const icon = mk('span', 'sat-toast__icon', t === 'success' ? '✓' : t === 'error' ? '!' : 'i');
    icon.setAttribute('aria-hidden', 'true');
    box.replaceChildren(icon, mk('span', 'sat-toast__text', text));
    box.hidden = false;
    clearTimeout(toastTimer);
    if (ms > 0) toastTimer = setTimeout(() => (box.hidden = true), ms);
    return box;
  }
  function hide() {
    const box = doc.getElementById('extension-custom-message');
    if (box) box.hidden = true;
    clearTimeout(toastTimer);
  }

  // ---------- Confirm ----------
  let openConfirm = null; // {overlay, finish, cancelValue}
  function digitOf(e) {
    const m = /^(?:Digit|Numpad)(\d)$/.exec(e.code || '');
    if (m) return m[1];
    return /^\d$/.test(e.key || '') ? e.key : null;
  }
  function confirm(cfg) {
    cfg = cfg || {};
    if (openConfirm) openConfirm.finish(openConfirm.cancelValue);
    const options = Array.isArray(cfg.options) && cfg.options.length ? cfg.options : [{ key: '1', label: '確定', value: true, primary: true }, { key: '2', label: '取消', value: false }];
    const cancelValue = cfg.cancelValue === undefined ? null : cfg.cancelValue;
    const ignoreKeysMs = typeof cfg.ignoreKeysMs === 'number' ? cfg.ignoreKeysMs : 800;
    const kind = String(cfg.kind || 'default').replace(/[^a-z0-9_-]/gi, '');
    const openedAt = Date.now();
    let resolveFn;
    const p = new Promise((r) => (resolveFn = r));

    const overlay = mk('div', 'sat-confirm-overlay sat-confirm--' + kind);
    overlay.id = 'sat-confirm';
    const box = mk('div', 'sat-confirm');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    if (cfg.title) box.appendChild(mk('div', 'sat-confirm__title', cfg.title));
    const body = mk('div', 'sat-confirm__body');
    const b = cfg.body;
    if (b && typeof b === 'object' && b.nodeType) body.appendChild(b);
    else (Array.isArray(b) ? b : b != null ? [b] : []).forEach((line) => body.appendChild(mk('p', 'sat-confirm__line', line)));
    box.appendChild(body);
    const btns = mk('div', 'sat-confirm__buttons');
    options.forEach((o) => {
      const btn = mk('button', 'sat-confirm__btn' + (o.primary ? ' sat-confirm__btn--primary' : ''));
      btn.type = 'button';
      btn.dataset.key = String(o.key);
      btn.appendChild(mk('span', 'sat-confirm__key', o.key));
      btn.appendChild(mk('span', 'sat-confirm__label', o.label));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        finish(o.value);
      });
      btns.appendChild(btn);
    });
    box.appendChild(btns);
    if (typeof cfg.timeoutMs === 'number' && cfg.timeoutMs > 0) {
      const cd = mk('div', 'sat-confirm__countdown');
      box.appendChild(cd);
      const tick = () => {
        const left = Math.max(0, Math.ceil((openedAt + cfg.timeoutMs - Date.now()) / 1000));
        cd.textContent = left + ' 秒後自動' + (cfg.timeoutLabel || '取消');
      };
      tick();
      var cdTimer = setInterval(tick, 500);
      var toTimer = setTimeout(() => finish(cfg.timeoutValue === undefined ? cancelValue : cfg.timeoutValue), cfg.timeoutMs);
    }
    overlay.appendChild(box);

    function onKey(e) {
      if (!openConfirm || openConfirm.overlay !== overlay) return;
      // 開著時所有按鍵都由我們處理，不讓 SPX 收到
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.type !== 'keydown') {
        e.preventDefault();
        return;
      }
      if (Date.now() - openedAt < ignoreKeysMs) {
        e.preventDefault();
        return;
      }
      const d = digitOf(e);
      if (d !== null) {
        const o = options.find((x) => String(x.key) === d);
        e.preventDefault();
        if (o) finish(o.value);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(cancelValue);
        return;
      }
      if (e.key === 'Enter' || e.key === 'NumpadEnter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        const o = options.find((x) => x.primary);
        if (o) finish(o.value);
        return;
      }
      if (e.key !== 'Tab') e.preventDefault();
    }
    function finish(v) {
      if (!openConfirm || openConfirm.overlay !== overlay) return;
      openConfirm = null;
      clearInterval(cdTimer);
      clearTimeout(toTimer);
      root.removeEventListener('keydown', onKey, true);
      root.removeEventListener('keypress', onKey, true);
      root.removeEventListener('keyup', onKey, true);
      overlay.remove();
      resolveFn(v);
    }
    openConfirm = { overlay, finish, cancelValue };
    root.addEventListener('keydown', onKey, true);
    root.addEventListener('keypress', onKey, true);
    root.addEventListener('keyup', onKey, true);
    host().appendChild(overlay);
    const primary = btns.querySelector('.sat-confirm__btn--primary') || btns.firstChild;
    if (primary && primary.focus) {
      try {
        primary.focus({ preventScroll: true });
      } catch (_) {
        /* 忽略 */
      }
    }
    p.close = (v) => finish(v === undefined ? cancelValue : v);
    return p;
  }
  function closeConfirm(v) {
    if (openConfirm) openConfirm.finish(v === undefined ? openConfirm.cancelValue : v);
  }

  // ---------- FAB ----------
  function fabStack() {
    let s = doc.getElementById('sat-fab-stack');
    if (!s) {
      s = mk('div', 'sat-fab-stack');
      s.id = 'sat-fab-stack';
      host().appendChild(s);
    }
    positionStack(s);
    return s;
  }
  function positionStack(s) {
    const rb = doc.getElementById('rb-bar');
    let bottom = 16;
    if (rb && rb.getClientRects().length) {
      const r = rb.getBoundingClientRect();
      const vh = root.innerHeight || 0;
      if (r.bottom > vh - 80) bottom = Math.max(16, vh - r.top + 8);
    }
    s.style.bottom = bottom + 'px';
  }
  function fab(id, label, onClick, opts) {
    const safe = String(id).replace(/[^a-z0-9_-]/gi, '-');
    const s = fabStack();
    let btn = doc.getElementById('sat-fab-' + safe);
    if (!btn) {
      btn = mk('button', 'sat-fab');
      btn.type = 'button';
      btn.id = 'sat-fab-' + safe;
      btn.addEventListener('click', (e) => {
        if (typeof btn.__satClick === 'function') btn.__satClick(e);
      });
    }
    btn.textContent = String(label);
    if (opts && opts.title) btn.title = String(opts.title);
    btn.__satClick = onClick;
    btn.dataset.order = String((opts && opts.order) || 0);
    // 依 order 排：order 小的在最下面（column-reverse）
    const items = Array.from(s.children).filter((c) => c !== btn);
    items.push(btn);
    items.sort((a, b) => Number(a.dataset.order) - Number(b.dataset.order));
    items.forEach((c) => s.appendChild(c));
    return btn;
  }
  function removeFab(id) {
    const btn = doc.getElementById('sat-fab-' + String(id).replace(/[^a-z0-9_-]/gi, '-'));
    if (btn) btn.remove();
    const s = doc.getElementById('sat-fab-stack');
    if (s && !s.children.length) s.remove();
  }

  // ---------- 工具列與外框 ----------
  function toolbar(anchor, id) {
    const safe = String(id).replace(/[^a-z0-9_-]/gi, '-');
    let bar = doc.getElementById('sat-toolbar-' + safe);
    if (bar) return bar;
    bar = mk('div', 'sat-toolbar');
    bar.id = 'sat-toolbar-' + safe;
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(bar, anchor.nextSibling);
    else host().appendChild(bar);
    return bar;
  }
  function focusRing(el, ms) {
    if (!el || !el.classList) return () => {};
    el.classList.add('sat-focus-ring');
    let t = null;
    const remove = () => {
      clearTimeout(t);
      el.classList.remove('sat-focus-ring');
    };
    if (typeof ms === 'number' && ms > 0) t = setTimeout(remove, ms);
    return remove;
  }

  // ---------- 音效 ----------
  const PATTERNS = {
    ime: [[880, 0, 0.12], [880, 0.2, 0.12]],
    bell: [[1046, 0, 0.25], [1318, 0.3, 0.25], [1568, 0.6, 0.4]],
    ok: [[988, 0, 0.12]],
    error: [[330, 0, 0.2], [262, 0.25, 0.3]],
  };
  let actx = null;
  let pendingBeeps = [];
  let unlockHooked = false;
  function hookUnlock() {
    if (unlockHooked || !doc) return;
    unlockHooked = true;
    const replay = (e) => {
      if (!e.isTrusted || !pendingBeeps.length) return;
      const list = pendingBeeps;
      pendingBeeps = [];
      list.forEach((k) => beep(k));
    };
    doc.addEventListener('pointerdown', replay, true);
    doc.addEventListener('keydown', replay, true);
  }
  function play(kind) {
    const C = root.AudioContext || root.webkitAudioContext;
    if (!C) return false;
    if (!actx) actx = new C();
    const t0 = actx.currentTime + 0.02;
    (PATTERNS[kind] || PATTERNS.ok).forEach(([f, at, dur]) => {
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.frequency.value = f;
      o.type = 'sine';
      g.gain.setValueAtTime(0.0001, t0 + at);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
      o.connect(g).connect(actx.destination);
      o.start(t0 + at);
      o.stop(t0 + at + dur + 0.05);
    });
    return true;
  }
  async function beep(kind) {
    hookUnlock();
    try {
      const C = root.AudioContext || root.webkitAudioContext;
      if (!C) return false;
      if (!actx) actx = new C();
      if (actx.state === 'suspended') {
        try {
          await Promise.race([actx.resume(), new Promise((r) => setTimeout(r, 300))]);
        } catch (_) {
          /* 忽略 */
        }
      }
      if (actx.state !== 'running') {
        if (pendingBeeps.length < 3) pendingBeeps.push(kind || 'ok');
        return false;
      }
      return play(kind || 'ok');
    } catch (_) {
      return false;
    }
  }

  root.SatToast = Object.freeze({ show, hide });
  root.SatUI = Object.freeze({ confirm, closeConfirm, isConfirmOpen: () => !!openConfirm, fab, removeFab, toolbar, focusRing, beep, escapeHtml });
})(typeof globalThis !== 'undefined' ? globalThis : this);

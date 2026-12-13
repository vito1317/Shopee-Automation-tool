/*
 * features/lists.js — 清單列印與資訊（U4-lists）
 *
 * 功能（全部只對 SPX 發 GET；列印走 SatPrint：Turtle html_str 或瀏覽器列印）：
 *   lists.pageList       取件查詢／退貨取件：列印本頁清單（#sat-print-page-list）       featurePrintPageList
 *   lists.overdueSc      取件查詢頁：列印逾期清單（#sat-print-overdue）                 featurePrintOverdueList
 *   lists.overdueStorage 儲位頁：列印逾期清單（#sat-print-overdue）                     featurePrintOverdueList
 *   lists.cabinetStorage 儲位頁：全部櫃位清單（#sat-print-all-cabinets）＋子儲位列「清單」 featurePrintCabinetList
 *   lists.cabinetView    子儲位檢視頁：列印本櫃清單／本區逾期清單（fab，L-M1）          featurePrintCabinetList
 *   lists.missedScan     儲位頁：漏刷檢查（#sat-missed-scan）                           featureMissedScanCheck
 *   lists.subLabelStorage 儲位頁：子儲位列「列印貼紙」                                    featureSubAreaLabels
 *   lists.subLabelView   子儲位檢視頁：本櫃全部貼紙（fab）                               featureSubAreaLabels
 *   lists.overviewCard   門市即時資訊：盤點資訊卡（#sat-overview-card）                 featurePointOverviewCard
 *   lists.tableSort      取件查詢：表頭排序                                               featureTableSort
 *
 * 規則：
 *   - 清單內容（含姓名）只留在本分頁記憶體，不寫進 storage。sessionStorage 只存貼紙列印時間戳（sat-sublabel-<id>）。
 *   - 不呼叫 SPX 原生列印 API（inventory/overview/area/print、order/print、collection_failed/order/list/print）。
 *   - 自建元素一律 sat- 前綴，文字一律 textContent，列印 HTML 一律先跳脫。
 *   - 不用 data-v-* 或雜湊 class 當選擇器。
 */
(function (root) {
  'use strict';
  if (!root.SatRouter || !root.SatListsLogic) return;
  const doc = root.document;
  const L = root.SatListsLogic;
  const R = root.SatRoutes;

  // ---------- 時間參數（測試可用 globalThis.__SAT_LISTS_TIMING 覆寫，enter 時讀取） ----------
  const TIMING_DEFAULT = { overviewHookWaitMs: 12000, overviewPollMs: 10000, overviewBackoffMs: 60000, placeFabAfterMs: 3000, gapMs: 150 };
  const timing = () => Object.assign({}, TIMING_DEFAULT, root.__SAT_LISTS_TIMING || {});

  const P = {
    COLLECTION: '/point/order/collection/list',
    RETURN_COLLECTION: '/point/order/return_collection/list',
    ADMIN_COLLECTION: '/admin/order/collection/list',
    ADMIN_RETURN_COLLECTION: '/admin/order/return_collection/list',
    AREA_LIST: '/point/inventory/overview/area/list',
    SUB_AREA_LIST: '/point/inventory/overview/sub_area/list',
    ORDER_LIST: '/point/inventory/overview/order/list',
    AREA_DROPDOWN: '/point/storage/area/dropdown/list',
    SUBAREA_DROPDOWN: '/point/storage/area/subarea/dropdown/list',
    OVERVIEW: '/point/dop/overview/total',
    ADMIN_OVERVIEW: '/admin/dropoff/dop/overview/total',
    CF_ORDER_LIST: '/point/inventory/collection_failed/order/list',
    PRINTER_CONF: '/point/print/printer_conf/get',
  };
  let client = null;
  function api() {
    if (!client) client = root.SatApi.client({ moduleId: 'lists.data', get: Object.values(P), post: [] });
    return client;
  }

  // ---------- 小工具 ----------
  const isOn = (s, k) => !!(root.SatSettings && root.SatSettings.isOn(s, k));
  const cur = () => (root.SatRouter.settings && root.SatRouter.settings()) || {};
  function mk(tag, cls, text) {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    return el;
  }
  const txt = (el) => (root.SatDom ? root.SatDom.text(el) : String((el && el.textContent) || '').replace(/\s+/g, ' ').trim());
  // 可見：getClientRects().length>0，且不是 visibility:hidden（固定欄的隱藏副本）
  const visible = (el) => (root.SatDom ? root.SatDom.isVisible(el) : !!(el && el.getClientRects && el.getClientRects().length > 0));
  function toast(text, type, ms) {
    if (root.SatToast) root.SatToast.show(text, type || 'info', ms ? { ms } : undefined);
  }
  const spoken = new Map();
  function say(text, dedupeMs) {
    if (!root.SatSpeech) return;
    const now = Date.now();
    const last = spoken.get(text) || 0;
    if (dedupeMs && now - last < dedupeMs) return;
    spoken.set(text, now);
    root.SatSpeech.say(text, { owner: 'lists', key: 'lists|' + text });
  }
  const sleep = (ms, signal) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
    });
  function linkedAbort(ctx) {
    const ac = new AbortController();
    if (ctx && ctx.signal) {
      if (ctx.signal.aborted) ac.abort();
      else ctx.signal.addEventListener('abort', () => ac.abort(), { once: true });
    }
    return ac;
  }
  function authMessage(r) {
    return r && (r.status === 401 || r.status === 403) ? '登入逾時，請重新整理' : '';
  }
  function failText(r) {
    return authMessage(r) || (r && r.message) || '讀取失敗' + (r && r.retcode != null ? '（' + r.retcode + '）' : '');
  }

  // 同時最多 2 個請求、每個請求開始之間至少間隔 150ms（批次查詢用）
  function makeGate(concurrency, gapMs) {
    let active = 0;
    let lastStart = 0;
    const waiters = [];
    const pump = () => {
      while (active < concurrency && waiters.length) {
        active++;
        const w = waiters.shift();
        const wait = Math.max(0, lastStart + gapMs - Date.now());
        lastStart = Date.now() + wait;
        setTimeout(w, wait);
      }
    };
    return function run(fn) {
      return new Promise((resolve, reject) => {
        waiters.push(() => {
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
              active--;
              pump();
            });
        });
        pump();
      });
    };
  }

  function get(path, query, signal, gate) {
    const call = () => (signal && signal.aborted ? Promise.resolve({ ok: false, retcode: -1, message: 'aborted', status: 0 }) : api().get(path, query, { signal }));
    return gate ? gate(call) : call();
  }
  function getAll(path, query, signal, gate, onPage) {
    return L.fetchAllPages(
      (pageno, count) =>
        get(path, Object.assign({}, query, { pageno, count }), signal, gate).then((r) => ({
          ok: r.ok,
          list: (r.data && r.data.list) || [],
          total: r.data && typeof r.data.total === 'number' ? r.data.total : null,
          retcode: r.retcode,
          message: r.message,
          status: r.status,
        })),
      { count: L.PAGE_COUNT, maxPages: L.MAX_PAGES, signal, onPage }
    );
  }

  // ---------- 對話框（自己的 modal，沿用 content.css 的 .sat-confirm 樣式） ----------
  let openDlg = null;
  function closeDialog(v) {
    if (openDlg) openDlg.finish(v === undefined ? null : v);
  }
  function dialog(cfg) {
    closeDialog(null);
    const overlay = mk('div', 'sat-confirm-overlay sat-lists-overlay');
    overlay.id = 'sat-lists-dialog';
    const box = mk('div', 'sat-confirm sat-lists-dialog');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.style.maxWidth = 'min(94vw, 680px)';
    box.style.maxHeight = '86vh';
    box.style.overflow = 'auto';
    if (cfg.title) box.appendChild(mk('div', 'sat-confirm__title', cfg.title));
    const body = mk('div', 'sat-confirm__body');
    (cfg.body || []).forEach((b) => {
      if (b == null) return;
      body.appendChild(typeof b === 'object' && b.nodeType ? b : mk('p', 'sat-confirm__line', b));
    });
    box.appendChild(body);
    const btns = mk('div', 'sat-confirm__buttons');
    let resolveFn;
    const p = new Promise((r) => (resolveFn = r));
    const state = {
      overlay,
      finish(v) {
        if (openDlg !== state) return;
        openDlg = null;
        overlay.remove();
        resolveFn(v);
      },
    };
    (cfg.buttons || [{ label: '關閉', value: null }]).forEach((o) => {
      const b = mk('button', 'sat-confirm__btn' + (o.primary ? ' sat-confirm__btn--primary' : ''), o.label);
      b.type = 'button';
      if (o.id) b.id = o.id;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof o.onClick === 'function') return o.onClick(b);
        state.finish(typeof o.value === 'function' ? o.value() : o.value);
      });
      btns.appendChild(b);
    });
    box.appendChild(btns);
    overlay.appendChild(box);
    // 對話框裡的按鍵不往外傳，避免 SPX 的掃描槍監聽收到
    overlay.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        state.finish(null);
      }
    });
    overlay.addEventListener('click', (e) => e.stopPropagation());
    openDlg = state;
    (doc.body || doc.documentElement).appendChild(overlay);
    const primary = btns.querySelector('.sat-confirm__btn--primary') || btns.firstChild;
    if (primary && primary.focus) {
      try {
        primary.focus({ preventScroll: true });
      } catch (_) {
        /* 忽略 */
      }
    }
    p.box = box;
    p.close = (v) => state.finish(v);
    return p;
  }
  function warnLine(text) {
    const el = mk('p', 'sat-confirm__line sat-lists-warn', text);
    el.style.color = '#a16207';
    el.style.background = '#fef9c3';
    el.style.padding = '2px 6px';
    el.style.borderRadius = '4px';
    return el;
  }
  function previewTable(rows, cols, max) {
    const wrap = mk('div', 'sat-lists-preview');
    wrap.style.fontSize = '13px';
    wrap.style.margin = '6px 0';
    const t = mk('table');
    t.style.borderCollapse = 'collapse';
    t.style.width = '100%';
    const hr = mk('tr');
    cols.forEach((c) => {
      const th = mk('th', null, c.label);
      th.style.textAlign = 'left';
      th.style.borderBottom = '1px solid #cbd5e1';
      th.style.padding = '2px 4px';
      hr.appendChild(th);
    });
    t.appendChild(hr);
    rows.slice(0, max == null ? 5 : max).forEach((r) => {
      const tr = mk('tr');
      cols.forEach((c) => {
        const td = mk('td', null, r[c.key] == null || r[c.key] === '' ? '—' : r[c.key]);
        td.style.padding = '2px 4px';
        tr.appendChild(td);
      });
      t.appendChild(tr);
    });
    wrap.appendChild(t);
    return wrap;
  }
  function radioGroup(name, options, value) {
    const wrap = mk('div', 'sat-lists-radios');
    wrap.style.margin = '6px 0';
    options.forEach((o) => {
      const lab = mk('label');
      lab.style.marginRight = '12px';
      const r = mk('input');
      r.type = 'radio';
      r.name = 'sat-' + name;
      r.value = o.value;
      r.checked = o.value === value;
      lab.appendChild(r);
      lab.appendChild(doc.createTextNode(' ' + o.label));
      wrap.appendChild(lab);
    });
    wrap.value = () => {
      const c = wrap.querySelector('input:checked');
      return c ? c.value : value;
    };
    return wrap;
  }

  // 列印選項：印表機、列印方式、測試 HTML 列印（只讀 printer_conf，不寫）
  function printOptions(kind) {
    const wrap = mk('div', 'sat-lists-printopts');
    wrap.style.margin = '8px 0';
    wrap.style.fontSize = '13px';
    const s = (root.SatSettings && root.SatSettings.current && root.SatSettings.current()) || cur();
    const devKey = kind === 'label100' ? 'printLabelDevice' : 'printListDevice';
    const row1 = mk('div');
    row1.appendChild(mk('span', null, '印表機：'));
    const sel = mk('select', 'sat-lists-printer');
    const addOpt = (v, label) => {
      if (Array.from(sel.options).some((o) => o.value === v)) return;
      const o = mk('option', null, label);
      o.value = v;
      sel.appendChild(o);
    };
    addOpt('', 'Turtle 預設印表機');
    if (s[devKey]) addOpt(s[devKey], s[devKey]);
    sel.value = s[devKey] || '';
    sel.addEventListener('change', () => root.SatSettings && root.SatSettings.set(devKey, sel.value));
    row1.appendChild(sel);
    wrap.appendChild(row1);
    // 非同步補上 Turtle 的印表機清單與 SPX printer_conf 的對應（只讀）
    Promise.resolve()
      .then(async () => {
        const conf = {};
        try {
          const r = await api().get(P.PRINTER_CONF, undefined, { timeoutMs: 5000 });
          ((r.ok && r.data && r.data.list) || []).forEach((p) => {
            if (p && p.printer_name) conf[p.printer_name] = (conf[p.printer_name] ? conf[p.printer_name] + '、' : '') + (p.template_unique_key || '');
          });
        } catch (_) {
          /* 忽略 */
        }
        const list = root.SatPrint ? await root.SatPrint.printers() : [];
        list.forEach((n) => addOpt(n, n + (conf[n] ? '（' + conf[n] + '）' : '')));
        Object.keys(conf).forEach((n) => addOpt(n, n + '（' + conf[n] + '）'));
        sel.value = s[devKey] || '';
      })
      .catch(() => {});
    const row2 = mk('div');
    row2.style.marginTop = '4px';
    row2.appendChild(mk('span', null, '列印方式：'));
    const msel = mk('select', 'sat-lists-method');
    [
      ['auto', '自動（測試成功走 Turtle）'],
      ['turtle', 'Turtle'],
      ['browser', '瀏覽器列印'],
    ].forEach(([v, l]) => {
      const o = mk('option', null, l);
      o.value = v;
      msel.appendChild(o);
    });
    msel.value = s.printMethod || 'auto';
    msel.addEventListener('change', () => root.SatSettings && root.SatSettings.set('printMethod', msel.value));
    row2.appendChild(msel);
    const probeState = mk('span', 'sat-lists-probe');
    probeState.style.marginLeft = '8px';
    const showProbe = () => {
      const cs = (root.SatSettings && root.SatSettings.current && root.SatSettings.current()) || {};
      const st = (cs.printHtmlProbe && cs.printHtmlProbe[kind] && cs.printHtmlProbe[kind].status) || 'unknown';
      probeState.textContent = 'HTML 列印測試：' + ({ ok: '成功', fail: '失敗', unknown: '未測試' }[st] || st);
    };
    showProbe();
    const tb = mk('button', 'sat-btn sat-lists-probe-btn', '測試 HTML 列印');
    tb.type = 'button';
    tb.style.marginLeft = '8px';
    tb.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!root.SatPrint) return;
      tb.disabled = true;
      try {
        await root.SatPrint.probe(kind);
      } finally {
        tb.disabled = false;
        showProbe();
      }
    });
    row2.appendChild(tb);
    row2.appendChild(probeState);
    wrap.appendChild(row2);
    return wrap;
  }

  // ---------- 進度面板 ----------
  function progressPanel(ctx, title) {
    const ac = linkedAbort(ctx);
    let el = doc.getElementById('sat-lists-progress');
    if (el) el.remove();
    el = mk('div', 'sat-lists-progress');
    el.id = 'sat-lists-progress';
    el.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:var(--sat-z-panel,9000);background:#fff;color:#222;border:1px solid #ee4d2d;border-radius:8px;padding:8px 12px;font:14px/1.4 var(--sat-font,sans-serif);box-shadow:0 2px 8px rgba(0,0,0,.2);display:flex;gap:10px;align-items:center';
    const label = mk('span', 'sat-lists-progress__text', title);
    const stop = mk('button', 'sat-btn sat-lists-stop', '停止');
    stop.type = 'button';
    stop.addEventListener('click', (e) => {
      e.stopPropagation();
      ac.abort();
      label.textContent = '已停止';
    });
    el.appendChild(label);
    el.appendChild(stop);
    (doc.body || doc.documentElement).appendChild(el);
    if (ctx) ctx.el(el);
    return {
      signal: ac.signal,
      set: (t) => (label.textContent = String(t)),
      done: () => el.remove(),
    };
  }

  // ---------- 列印 ----------
  async function doPrint(ctx, cfg) {
    const panel = cfg.panel || progressPanel(ctx, cfg.title + '：列印中…');
    const unit = cfg.kind === 'label100' ? '張' : '頁';
    try {
      let pages = cfg.pages;
      let doneBefore = 0;
      for (;;) {
        const r = await root.SatPrint.job({
          kind: cfg.kind,
          title: cfg.title,
          pages,
          signal: panel.signal,
          onProgress: (done, total) => panel.set(cfg.title + ' ' + (doneBefore + done) + '/' + (doneBefore + total) + ' ' + unit),
        });
        if (r.ok) return Object.assign({}, r, { printed: doneBefore + r.printed });
        if (r.error === 'busy') {
          toast('已有列印工作進行中，請稍候', 'error');
          return r;
        }
        if (r.error === 'aborted' || r.error === 'cancelled') {
          toast(r.error === 'aborted' ? '列印已停止' : '已取消列印', 'info');
          return r;
        }
        // Turtle 中途失敗：停下來，詢問重試剩下的或改用瀏覽器
        if (r.method === 'turtle' && r.printed > 0 && r.printed < pages.length && root.SatUI) {
          const ans = await root.SatUI.confirm({
            title: '列印中斷',
            body: ['已印 ' + (doneBefore + r.printed) + ' ' + unit + '，Turtle 回報：' + (r.error || '錯誤'), '要怎麼處理剩下的 ' + (pages.length - r.printed) + ' ' + unit + '？'],
            options: [
              { key: '1', label: '重試剩下的', value: 'retry', primary: true },
              { key: '2', label: '改用瀏覽器列印', value: 'browser' },
              { key: '3', label: '取消', value: 'cancel' },
            ],
            cancelValue: 'cancel',
          });
          doneBefore += r.printed;
          pages = pages.slice(r.printed);
          if (ans === 'retry') continue;
          if (ans === 'browser') {
            const html = root.SatPrint.buildDocument({ kind: cfg.kind, title: cfg.title, bodies: pages.map((p) => (typeof p === 'string' ? p : p.html)) });
            const b = await root.SatPrint.browser({ html, title: cfg.title });
            if (b.ok) return { ok: true, method: 'browser', printed: doneBefore + pages.length };
          }
        }
        toast('列印失敗：' + (r.error || '未知錯誤'), 'error', 4000);
        say(cfg.failSpeech || '列印失敗，請檢查列印程式', 10000);
        return r;
      }
    } finally {
      if (!cfg.panel) panel.done();
    }
  }

  // ---------- 插入按鈕 ----------
  // 儲位頁：.action-wrapper 第一個子 div 的最後一顆按鈕後面（L7）；沒有子 div → .sat-toolbar；沒有 wrapper → fab
  function storageSlot() {
    const wrap = doc.querySelector('.action-wrapper');
    if (!wrap) return null;
    const div = Array.from(wrap.children).find((c) => c.tagName === 'DIV' && !c.classList.contains('sat-toolbar'));
    if (div) {
      return {
        insert(btn) {
          if (btn.parentNode === div) return;
          const kids = Array.from(div.children).filter((c) => c !== btn && (c.tagName === 'BUTTON' || c.querySelector('button')));
          const last = kids[kids.length - 1];
          if (last) last.after(btn);
          else div.appendChild(btn);
        },
      };
    }
    return {
      insert(btn) {
        const bar = root.SatUI.toolbar(wrap, 'lists');
        if (btn.parentNode !== bar) bar.appendChild(btn);
      },
    };
  }
  // 取件查詢頁：.batch-actions-btn 所在 dropdown 根元素前面；沒有 → .content-container 第一個子元素前面；都沒有 → fab
  function scSlot() {
    const exp = doc.querySelector('.batch-actions-btn');
    if (exp) {
      const anchor = exp.closest('.s-dropdown, .ssc-dropdown') || exp;
      return {
        insert(btn) {
          if (btn.nextElementSibling === anchor || (btn.parentNode === anchor.parentNode && btn.compareDocumentPosition(anchor) & 4)) return;
          anchor.parentNode.insertBefore(btn, anchor);
        },
      };
    }
    const cc = doc.querySelector('.content-container');
    if (cc) {
      return {
        insert(btn) {
          let bar = doc.getElementById('sat-sc-actions');
          if (!bar || bar.parentNode !== cc) {
            if (bar) bar.remove();
            bar = mk('div', 'sat-toolbar');
            bar.id = 'sat-sc-actions';
            cc.insertBefore(bar, cc.firstElementChild);
          }
          if (btn.parentNode !== bar) bar.appendChild(btn);
        },
      };
    }
    return null;
  }
  function removeIfEmpty(id) {
    const el = doc.getElementById(id);
    if (el && !el.children.length) el.remove();
  }
  function actionButton(ctx, opts) {
    const slotFn = opts.scope === 'sc' ? scSlot : storageSlot;
    const btn = ctx.el(mk('button', 'sat-btn sat-lists-btn', opts.label));
    btn.type = 'button';
    btn.id = opts.id;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      opts.onClick(btn);
    });
    let fab = null;
    let allowFab = false;
    function place() {
      const slot = slotFn();
      if (slot) {
        if (fab) {
          root.SatUI.removeFab(opts.id);
          fab = null;
        }
        slot.insert(btn);
        return;
      }
      if (btn.isConnected) btn.remove();
      if (allowFab && !fab && root.SatUI) fab = root.SatUI.fab(opts.id, opts.label, () => opts.onClick(fab), { order: opts.order || 0 });
    }
    place();
    ctx.onDom(place);
    ctx.timeout(() => {
      allowFab = true;
      place();
    }, timing().placeFabAfterMs);
    ctx.cleanup(() => {
      if (fab) root.SatUI.removeFab(opts.id);
      setTimeout(() => {
        removeIfEmpty('sat-toolbar-lists');
        removeIfEmpty('sat-sc-actions');
      }, 0);
    });
    return {
      btn,
      current: () => (fab && fab.isConnected ? fab : btn),
      setLabel(t) {
        btn.textContent = t;
        if (fab) fab.textContent = t;
      },
    };
  }
  function viewFab(ctx, id, label, onClick, order) {
    const b = root.SatUI.fab(id, label, () => onClick(b), { order: order || 0 });
    ctx.cleanup(() => root.SatUI.removeFab(id));
    return b;
  }
  // 同一個功能同時只跑一個工作；按鈕在執行期間 disabled
  function guarded(fn) {
    let running = false;
    return async function (btn, ...args) {
      if (running) return;
      running = true;
      if (btn) btn.disabled = true;
      try {
        await fn(btn, ...args);
      } catch (e) {
        if (root.console) root.console.warn('[lists]', e);
        toast('發生錯誤：' + ((e && e.message) || e), 'error');
      } finally {
        running = false;
        if (btn) btn.disabled = false;
      }
    };
  }

  // ---------- SSC 表格 ----------
  function findSscTable() {
    const roots = Array.from(doc.querySelectorAll('.ssc-table')).filter((t) => t.querySelector('thead') && t.querySelector('tbody'));
    const rootEl = roots.find(visible) || roots[0];
    if (!rootEl) return null;
    const bodies = Array.from(rootEl.querySelectorAll('tbody'));
    const width = (tb) => Math.max(0, ...Array.from(tb.rows || tb.querySelectorAll('tr')).map((r) => r.cells.length));
    let main = bodies[0];
    bodies.forEach((b) => {
      if (width(b) > width(main)) main = b;
    });
    const heads = Array.from(rootEl.querySelectorAll('thead tr'));
    let head = heads[0];
    heads.forEach((h) => {
      if (h.cells.length > (head ? head.cells.length : 0)) head = h;
    });
    return { root: rootEl, bodies, main, head };
  }
  function bodyRows(tbody) {
    return Array.from(tbody.children).filter((r) => r.tagName === 'TR');
  }
  function readDomRows() {
    const t = findSscTable();
    if (!t || !t.main) return { rows: [], original: [], found: false };
    const headerTexts = t.head ? Array.from(t.head.cells).flatMap((c) => Array(Math.max(1, c.colSpan || 1)).fill(txt(c))) : [];
    const map = L.mapHeaderColumns(headerTexts);
    const trs = bodyRows(t.main).filter((r) => r.cells.length);
    const rows = trs.map((tr) => L.rowFromCells(Array.from(tr.cells).map(txt), map)).filter((r) => r.shipment_id || r.storage_id);
    // 表頭排序時，用 data-sat-idx 還原 SPX 原本的順序（驗證 hook 資料用）
    const withIdx = trs.map((tr, i) => ({ tr, i, idx: tr.dataset.satIdx != null ? Number(tr.dataset.satIdx) : i }));
    const original = withIdx
      .slice()
      .sort((a, b) => a.idx - b.idx)
      .map((x) => L.rowFromCells(Array.from(x.tr.cells).map(txt), map))
      .filter((r) => r.shipment_id || r.storage_id);
    return { rows, original, found: true };
  }
  const norm = (s) => String(s || '').trim().toUpperCase();

  // ==================================================================
  // LI1 取件查詢：列印本頁清單
  // ==================================================================
  const SC_PATHS = [P.COLLECTION, P.RETURN_COLLECTION, P.ADMIN_COLLECTION, P.ADMIN_RETURN_COLLECTION];
  const PAGE_COLS = [
    { key: 'storage_id', label: '櫃位' },
    { key: 'ship5', label: '末五碼' },
    { key: 'p3', label: '末三碼' },
    { key: 'name', label: '姓名' },
  ];
  function pageListRows(lastEvt) {
    const isReturn = /return-self-collection/.test(root.location.pathname);
    const dom = readDomRows();
    let src = 'dom';
    let rows = dom.rows;
    const evt = lastEvt && (/return_collection/.test(lastEvt.path) === isReturn ? lastEvt : null);
    const evRows = evt && evt.data && Array.isArray(evt.data.list) ? evt.data.list : null;
    if (evRows && evRows.length) {
      // 驗證：畫面第一列（排序前的原始順序）的運單號要和 hook 的第一筆相同；畫面有表格但沒有列 → 以畫面為準（0 筆）
      const first = dom.original[0];
      if (!dom.found || (first && (!first.shipment_id || norm(first.shipment_id) === norm(evRows[0].shipment_id)))) {
        src = 'hook';
        rows = evRows.map((r) => ({ shipment_id: r.shipment_id || '', storage_id: r.storage_id || '', recipient_name: r.recipient_name || '', phone_last3: r.phone_last3 != null ? r.phone_last3 : L.last3(r.recipient_phone) }));
      }
    }
    const screenIds = dom.rows.map((r) => r.shipment_id);
    let pageNo = evt && evt.query && evt.query.pageno ? String(evt.query.pageno) : '';
    if (!pageNo || src === 'dom') {
      const act = doc.querySelector('.ssc-pagination [class*="active"]');
      const n = act && /\d+/.exec(txt(act));
      if (n) pageNo = n[0];
    }
    return { src, rows, screenIds, isReturn, pageNo: pageNo || '1' };
  }
  function registerPageList() {
    root.SatRouter.register({
      id: 'lists.pageList',
      match: (u) => R.SC_LIST.test(u.pathname),
      enabled: (s) => isOn(s, 'featurePrintPageList'),
      api: SC_PATHS,
      enter(ctx) {
        let lastEvt = null;
        SC_PATHS.forEach((p) =>
          ctx.onApi(p, (evt) => {
            if (evt.phase === 'end' && evt.source !== 'ext' && evt.retcode === 0 && evt.data) lastEvt = evt;
          })
        );
        const run = guarded(async () => {
          const got = pageListRows(lastEvt);
          if (!got.rows.length) return toast('本頁沒有包裹', 'info');
          const title = (got.isReturn ? '退貨取件清單' : '取件清單') + '（第 ' + got.pageNo + ' 頁）';
          const mapRow = (r) => ({ storage_id: r.storage_id || '', ship5: L.last5(r.shipment_id), p3: r.phone_last3 || '', name: r.recipient_name || '' });
          const sortSel = radioGroup('page-sort', [
            { value: 'storage', label: '依櫃位' },
            { value: 'screen', label: '依畫面順序' },
          ], 'storage');
          const ans = await dialog({
            title: '列印本頁清單',
            body: ['共 ' + got.rows.length + ' 筆（資料來源：' + (got.src === 'hook' ? 'SPX 回應' : '畫面表格') + '）', sortSel, previewTable(L.sortByStorage(got.rows).map(mapRow), PAGE_COLS, 5), printOptions('list53')],
            buttons: [
              { label: '列印', value: () => sortSel.value(), primary: true, id: 'sat-lists-do-print' },
              { label: '取消', value: null },
            ],
          });
          if (!ans) return;
          const ordered = ans === 'screen' ? L.orderByScreen(got.rows, got.screenIds) : L.sortByStorage(got.rows);
          const pages = L.buildListPages({ title, columns: PAGE_COLS, rows: ordered.map(mapRow) });
          const r = await doPrint(ctx, { kind: 'list53', title, pages });
          if (r.ok) toast('已送出列印：' + title, 'success');
        });
        actionButton(ctx, { id: 'sat-print-page-list', label: '列印本頁清單', scope: 'sc', onClick: (b) => run(b), order: 10 });
      },
    });
  }

  // ==================================================================
  // LI2 逾期清單
  // ==================================================================
  const OVERDUE_COLS = [
    { key: 'storage_id', label: '櫃位' },
    { key: 'ship5', label: '末五碼' },
    { key: 'p3', label: '末三碼' },
    { key: 'name', label: '姓名' },
    { key: 'days', label: '天' },
    { key: 'kindLabel', label: '類' },
  ];
  async function runOverdue(ctx) {
    const s = cur();
    const win = L.overdueWindow(Date.now(), s.overdueWindowDays || 90);
    const panel = progressPanel(ctx, '逾期 讀取中…');
    root.SatRouter.setBusy('lists', true);
    try {
      const prog = (label) => (pageno, n, total) => panel.set('逾期（' + label + '）' + n + (total != null ? '/' + total : '') + '…');
      const buyer = await getAll(P.COLLECTION, Object.assign({ status: L.BUYER_FAILED_STATUS }, win), panel.signal, null, prog('買家'));
      if (panel.signal.aborted) return toast('已停止', 'info');
      const ret = await getAll(P.RETURN_COLLECTION, Object.assign({ status: L.RETURN_FAILED_STATUS }, win), panel.signal, null, prog('退貨'));
      if (panel.signal.aborted) return toast('已停止', 'info');
      const auth = authMessage(buyer) || authMessage(ret);
      if (auth) return toast(auth, 'error', 4000);
      if (!buyer.ok && !ret.ok) return toast('逾期清單讀取失敗：' + failText(buyer), 'error', 4000);
      let bRows = buyer.ok ? buyer.list : [];
      let rRows = ret.ok ? ret.list : [];
      if (!buyer.ok || !ret.ok) {
        const failed = !buyer.ok ? buyer : ret;
        const yes = await root.SatUI.confirm({
          title: '逾期清單',
          body: [(!buyer.ok ? '買家逾期' : '退貨逾期') + '讀取失敗：' + failText(failed), '只印成功的部分？'],
          options: [
            { key: '1', label: '只印成功的部分', value: true, primary: true },
            { key: '2', label: '取消', value: false },
          ],
          cancelValue: false,
        });
        if (!yes) return;
      }
      const merged = L.mergeOverdue(bRows, rRows);
      if (!merged.length) return toast('目前沒有逾期包裹', 'info');
      // 跟 SPX 統計交叉檢查（L1）
      let warn = '';
      if (buyer.ok && ret.ok) {
        const ov = await get(P.OVERVIEW, undefined, panel.signal);
        if (ov.ok) warn = L.overdueMismatch({ buyer: bRows.length, ret: rRows.length }, ov.data).text;
      }
      panel.done();
      if (merged.length > 50) say('逾期清單共 ' + merged.length + ' 件');
      const now = Date.now();
      const rows = merged.map((r) => ({
        storage_id: r.storage_id || '',
        ship5: L.last5(r.shipment_id),
        p3: L.last3(r.recipient_phone) || r.phone_last3 || '',
        name: r.recipient_name || '',
        days: (() => {
          const d = L.overdueDays(r.collect_time, now);
          return d == null ? '' : String(d);
        })(),
        kindLabel: r.kind === 'return' ? '退' : '買',
      }));
      const nb = merged.filter((r) => r.kind === 'buyer').length;
      const ans = await dialog({
        title: '逾期清單',
        body: ['買家 ' + nb + ' 筆、退貨 ' + (merged.length - nb) + ' 筆（近 ' + (s.overdueWindowDays || 90) + ' 天進店）', warn ? warnLine(warn) : null, previewTable(rows, OVERDUE_COLS, 5), printOptions('list53')],
        buttons: [
          { label: '列印', value: true, primary: true, id: 'sat-lists-do-print' },
          { label: '取消', value: null },
        ],
      });
      if (!ans) return;
      const pages = L.buildListPages({ title: '逾期清單', subtitle: '買家 ' + nb + '／退貨 ' + (merged.length - nb), columns: OVERDUE_COLS, rows });
      const r = await doPrint(ctx, { kind: 'list53', title: '逾期清單', pages });
      if (r.ok) toast('逾期清單已送出列印', 'success');
    } finally {
      panel.done();
      root.SatRouter.setBusy('lists', false);
    }
  }
  function registerOverdue() {
    [
      { id: 'lists.overdueSc', re: R.SC_LIST, scope: 'sc' },
      { id: 'lists.overdueStorage', re: R.STORAGE, scope: 'storage' },
    ].forEach((d) =>
      root.SatRouter.register({
        id: d.id,
        match: (u) => d.re.test(u.pathname),
        enabled: (s) => isOn(s, 'featurePrintOverdueList'),
        enter(ctx) {
          const run = guarded(() => runOverdue(ctx));
          actionButton(ctx, { id: 'sat-print-overdue', label: '列印逾期清單', scope: d.scope, onClick: (b) => run(b), order: 20 });
        },
      })
    );
  }

  // ==================================================================
  // 子儲位：解析與列表資料
  // ==================================================================
  async function resolveSubArea(target, signal) {
    const dd = await get(P.AREA_DROPDOWN, { count: 26, area_number: target.areaNumber, pageno: 1 }, signal);
    const areaDropdown = (dd.ok && dd.data && dd.data.list) || [];
    const area = areaDropdown.find((a) => a && String(a.area_number) === String(target.areaNumber));
    let subAreaList = [];
    if (area) {
      const sl = await get(P.SUB_AREA_LIST, { area_id: area.id, count: 100 }, signal);
      subAreaList = (sl.ok && sl.data && sl.data.list) || [];
    }
    let hit = L.resolveSubArea(target, { areaDropdown, subAreaList });
    if (hit) return hit;
    const sd = await get(P.SUBAREA_DROPDOWN, Object.assign({ storage_id: target.storageId, count: 100, pageno: 1 }, area ? { area_id: area.id } : {}), signal);
    hit = L.resolveSubArea(target, { areaDropdown, subAreaList, subAreaDropdown: (sd.ok && sd.data && sd.data.list) || [] });
    return hit;
  }
  async function listSubAreas(signal, gate, onArea) {
    const areas = await getAll(P.AREA_LIST, {}, signal, gate);
    if (!areas.ok) return { ok: false, res: areas };
    const subs = [];
    const fails = [];
    await Promise.all(
      areas.list.map((a) =>
        get(P.SUB_AREA_LIST, { area_id: a.id, count: 100 }, signal, gate).then((r) => {
          if (onArea) onArea(a);
          if (!r.ok) return fails.push(a.area_number);
          ((r.data && r.data.list) || []).forEach((x) => subs.push(Object.assign({ area_id: a.id }, x)));
        })
      )
    );
    return { ok: true, subs: L.sortByStorage(subs), fails, areas: areas.list };
  }
  function fetchOrders(subAreaId, extra, signal, gate) {
    return getAll(P.ORDER_LIST, Object.assign({ sub_area_id: subAreaId }, extra || {}), signal, gate);
  }
  const CAB_COLS = [
    { key: 'ship5', label: '末五碼' },
    { key: 'name', label: '姓名' },
    { key: 'p3', label: '末三碼' },
    { key: 'put', label: '上架' },
  ];
  const CAB_COLS_HD = [
    { key: 'ship5', label: '末五碼' },
    { key: 'put', label: '上架' },
  ];
  function cabRow(r) {
    const t = L.toEpochMs(r.put_away_time);
    return { ship5: L.last5(r.shipment_id), name: r.recipient_name || '', p3: L.last3(r.recipient_phone), put: t ? L.ymd(t).slice(5) + ' ' + L.hms(t).slice(0, 5) : '', _t: t || 0, _id: r.shipment_id || '' };
  }
  function cabinetPages(storageId, orders, sort) {
    const hd = String(storageId).startsWith('HD-');
    let rows = orders.map(cabRow);
    rows = rows
      .map((r, i) => ({ r, i }))
      .sort((a, b) => (sort === 'last5' ? a.r.ship5.localeCompare(b.r.ship5) : a.r._t - b.r._t) || a.i - b.i)
      .map((x) => x.r);
    return L.buildListPages({ title: '櫃位 ' + storageId + '（' + rows.length + ' 件）', columns: hd ? CAB_COLS_HD : CAB_COLS, rows });
  }

  // 單櫃清單
  async function runCabinet(ctx, target) {
    const panel = progressPanel(ctx, '櫃位 ' + (target.storage_id || '') + ' 讀取中…');
    try {
      const res = target.collectionFailed
        ? await getAll(P.CF_ORDER_LIST, { area_id: target.area_id }, panel.signal)
        : await fetchOrders(target.sub_area_id, null, panel.signal);
      if (panel.signal.aborted) return toast('已停止', 'info');
      if (!res.ok) return toast('讀取失敗：' + failText(res), 'error', 4000);
      panel.done();
      if (!res.list.length) return toast((target.storage_id || '此櫃') + ' 沒有包裹', 'info');
      const label = target.collectionFailed ? '逾期 ' + (target.area_number || target.storage_id || '') : '櫃位 ' + target.storage_id;
      const sortSel = radioGroup('cab-sort', [
        { value: 'put', label: '上架時間（舊→新）' },
        { value: 'last5', label: '末五碼' },
      ], 'put');
      const ans = await dialog({
        title: '列印' + label + '清單',
        body: [label + ' 共 ' + res.list.length + ' 件', sortSel, previewTable(res.list.map(cabRow), CAB_COLS, 5), printOptions('list53')],
        buttons: [
          { label: '列印', value: () => sortSel.value(), primary: true, id: 'sat-lists-do-print' },
          { label: '取消', value: null },
        ],
      });
      if (!ans) return;
      let pages = cabinetPages(target.storage_id || target.area_number || '', res.list, ans);
      if (target.collectionFailed) pages = L.buildListPages({ title: label + '（' + res.list.length + ' 件）', columns: CAB_COLS, rows: res.list.map(cabRow) });
      const r = await doPrint(ctx, { kind: 'list53', title: label, pages });
      if (r.ok) toast(label + ' 清單已送出列印', 'success');
    } finally {
      panel.done();
    }
  }

  // 展開表（.expand-table）的子儲位列：只處理含「Print QR Code」連結的表（L2）
  const QR_RE = /QR\s*Code|QR\s*碼|QRCode|二維碼/i;
  const LINKS = 'a, button, .ssc-link';
  function ownLink(el) {
    return !!(el.closest && el.closest('[class*="sat-"]'));
  }
  function isDisabledEl(el) {
    if (!el) return false;
    return !!(el.disabled || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true' || /(^|[\s_-])(is-)?disabled\b/i.test(el.className || '') || (el.closest && el.closest('[disabled], .is-disabled')));
  }
  function expandRows() {
    const out = [];
    const seen = new Set();
    Array.from(doc.querySelectorAll('.expand-table')).forEach((tbl, ti) => {
      const links = Array.from(tbl.querySelectorAll(LINKS)).filter((a) => !ownLink(a));
      if (!links.some((a) => QR_RE.test(txt(a)))) return;
      Array.from(tbl.querySelectorAll('tr')).forEach((tr, ri) => {
        const tds = Array.from(tr.children).filter((c) => c.tagName === 'TD');
        if (!tds.length) return;
        let info = null;
        for (const td of tds) {
          info = L.parseStorageText(txt(td));
          if (info) break;
        }
        // Action 格：含 2 個以上連結的 td；重複的（固定欄）取可見的那一格
        const actionTds = tds.filter((td) => Array.from(td.querySelectorAll(LINKS)).filter((a) => !ownLink(a)).length >= 2);
        const action = actionTds.find(visible);
        if (!action) return;
        const key = info ? info.storageId : 't' + ti + 'r' + ri;
        if (seen.has(key)) return;
        seen.add(key);
        const qr = Array.from(action.querySelectorAll(LINKS)).find((a) => !ownLink(a) && QR_RE.test(txt(a)));
        out.push({ tr, action, info, disabled: isDisabledEl(qr) });
      });
    });
    return out;
  }
  function ensureRowLinks(cls, label, onClick) {
    expandRows().forEach((row) => {
      if (row.disabled || !row.info) return; // L4：disabled 的 Print QR Code 列略過
      if (row.action.querySelector('.' + cls)) return;
      const a = mk('a', 'sat-row-link ' + cls, label);
      a.setAttribute('role', 'button');
      a.tabIndex = 0;
      a.style.marginLeft = '8px';
      a.style.cursor = 'pointer';
      a.style.color = '#ee4d2d';
      a.dataset.satStorage = row.info.storageId;
      const info = row.info;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick(a, info);
      });
      row.action.appendChild(a);
    });
  }
  function removeRowLinks(cls) {
    Array.from(doc.querySelectorAll('.' + cls)).forEach((a) => a.remove());
  }
  function specialSubAreas() {
    return expandRows()
      .filter((r) => r.disabled && r.info)
      .map((r) => r.info.storageId);
  }

  // 全部櫃位清單
  async function runAllCabinets(ctx) {
    const panel = progressPanel(ctx, '讀取儲區…');
    const gate = makeGate(2, timing().gapMs);
    root.SatRouter.setBusy('lists', true);
    try {
      const sa = await listSubAreas(panel.signal, gate);
      if (panel.signal.aborted) return toast('已停止', 'info');
      if (!sa.ok) return toast('儲區讀取失敗：' + failText(sa.res), 'error', 4000);
      const targets = sa.subs.filter((x) => !L.isHdSubArea(x) && Number(x.total_orders) > 0);
      if (!targets.length) return toast('沒有需要列印的櫃位', 'info');
      panel.done();
      const special = new Set(specialSubAreas());
      const list = mk('div', 'sat-lists-cablist');
      list.style.cssText = 'max-height:40vh;overflow:auto;border:1px solid #e2e8f0;border-radius:6px;padding:4px 8px;margin:6px 0;font-size:13px;columns:3';
      targets.forEach((x) => {
        const lab = mk('label');
        lab.style.display = 'block';
        const cb = mk('input');
        cb.type = 'checkbox';
        cb.value = x.storage_id;
        cb.checked = !special.has(x.storage_id);
        lab.appendChild(cb);
        lab.appendChild(doc.createTextNode(' ' + x.storage_id + '（' + x.total_orders + '）' + (special.has(x.storage_id) ? ' 特殊' : '')));
        list.appendChild(lab);
      });
      const totalN = targets.reduce((a, x) => a + (Number(x.total_orders) || 0), 0);
      const ans = await dialog({
        title: '列印全部櫃位清單',
        body: [
          '將列印 ' + targets.length + ' 櫃、共 ' + totalN + ' 件（已略過 HD 與 0 件的櫃）',
          sa.fails.length ? warnLine('以下儲區讀取失敗：' + sa.fails.join('、')) : null,
          special.size ? warnLine('無法判斷的特殊子儲位（例如 UU）已取消勾選：' + Array.from(special).join('、')) : '無法判斷的特殊子儲位（例如 UU）請取消勾選。',
          list,
          printOptions('list53'),
        ],
        buttons: [
          { label: '開始', value: () => Array.from(list.querySelectorAll('input:checked')).map((c) => c.value), primary: true, id: 'sat-lists-do-print' },
          { label: '取消', value: null },
        ],
      });
      if (!ans || !ans.length) return;
      const chosen = targets.filter((x) => ans.includes(x.storage_id));
      const run = progressPanel(ctx, '櫃位 0/' + chosen.length);
      const got = new Map();
      const failed = [];
      const pool = await L.runPool(
        chosen,
        async (x) => {
          const r = await fetchOrders(x.id, null, run.signal, gate);
          if (!r.ok) throw new Error(failText(r));
          got.set(x.storage_id, r.list);
          return r.list.length;
        },
        { concurrency: 2, gapMs: 0, signal: run.signal, onDone: (done, total, x, res) => (res.ok ? run.set(x.storage_id + ' ' + done + '/' + total + ' 櫃') : failed.push(x.storage_id)) }
      );
      if (pool.aborted || run.signal.aborted) {
        run.done();
        return toast('已停止，不列印', 'info');
      }
      const pages = [];
      chosen.forEach((x) => {
        const orders = got.get(x.storage_id);
        if (orders && orders.length) pages.push(...cabinetPages(x.storage_id, orders, 'put'));
      });
      if (!pages.length) {
        run.done();
        return toast('沒有讀到任何包裹' + (failed.length ? '（失敗：' + failed.join('、') + '）' : ''), 'error', 4000);
      }
      const r = await doPrint(ctx, { kind: 'list53', title: '全部櫃位清單', pages, panel: run });
      run.done();
      if (failed.length) toast('以下櫃位讀取失敗，未列印：' + failed.join('、'), 'error', 6000);
      if (r.ok) {
        toast('全部櫃位清單已送出列印', 'success');
        say('全部櫃位清單列印完成');
      }
    } finally {
      panel.done();
      root.SatRouter.setBusy('lists', false);
    }
  }

  function viewTarget() {
    const q = new URLSearchParams(root.location.search);
    if (q.get('area_id') || q.get('area_number')) return { collectionFailed: true, area_id: q.get('area_id'), area_number: q.get('area_number') || '', storage_id: q.get('area_number') || '' };
    if (!q.get('id')) return null;
    return { sub_area_id: q.get('id'), storage_id: q.get('storage_id') || '' };
  }

  function registerCabinet() {
    root.SatRouter.register({
      id: 'lists.cabinetStorage',
      match: (u) => R.STORAGE.test(u.pathname),
      enabled: (s) => isOn(s, 'featurePrintCabinetList'),
      enter(ctx) {
        const runAll = guarded(() => runAllCabinets(ctx));
        actionButton(ctx, { id: 'sat-print-all-cabinets', label: '列印全部櫃位清單', scope: 'storage', onClick: (b) => runAll(b), order: 30 });
        const runOne = guarded(async (a, info) => {
          const hit = await resolveSubArea(info, ctx.signal);
          if (!hit) return toast('找不到子儲位 ' + info.storageId, 'error');
          await runCabinet(ctx, { sub_area_id: hit.sub_area_id, storage_id: hit.storage_id || info.storageId });
        });
        const ensure = () => ensureRowLinks('sat-cab-list', '清單', (a, info) => runOne(a, info));
        ensure();
        ctx.onDom(ensure);
        ctx.cleanup(() => removeRowLinks('sat-cab-list'));
      },
    });
    root.SatRouter.register({
      id: 'lists.cabinetView',
      match: (u) => R.STORAGE_VIEW.test(u.pathname),
      enabled: (s) => isOn(s, 'featurePrintCabinetList'),
      enter(ctx) {
        const t0 = viewTarget();
        if (!t0) return;
        const run = guarded(() => {
          const t = viewTarget();
          return t ? runCabinet(ctx, t) : undefined;
        });
        viewFab(ctx, 'sat-print-cabinet', t0.collectionFailed ? '列印本區逾期清單' : '列印本櫃清單', (b) => run(b), 10);
      },
      onRoute(url, ctx) {
        const t = viewTarget();
        const b = doc.getElementById('sat-fab-sat-print-cabinet');
        if (b && t) b.textContent = t.collectionFailed ? '列印本區逾期清單' : '列印本櫃清單';
      },
    });
  }

  // ==================================================================
  // LI4 漏刷檢查
  // ==================================================================
  const MISSED_COLS = [
    { key: 'storage_id', label: '櫃位' },
    { key: 'ship5', label: '末五碼' },
    { key: 'name', label: '姓名' },
    { key: 'put', label: '上架' },
  ];
  function storageLocal() {
    const c = root.chrome;
    return c && c.storage && c.storage.local ? c.storage.local : null;
  }
  function localGet(key) {
    const a = storageLocal();
    if (!a) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      try {
        const r = a.get(key, (d) => resolve(d && d[key]));
        if (r && typeof r.then === 'function') r.then((d) => resolve(d && d[key]), () => resolve(undefined));
      } catch (_) {
        resolve(undefined);
      }
    });
  }
  function localSet(obj) {
    const a = storageLocal();
    if (!a) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        const r = a.set(obj, () => resolve());
        if (r && typeof r.then === 'function') r.then(resolve, resolve);
      } catch (_) {
        resolve();
      }
    });
  }
  async function copyText(text) {
    try {
      if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
        await root.navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      /* 改用 execCommand */
    }
    try {
      const ta = mk('textarea', 'sat-lists-copy');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      (doc.body || doc.documentElement).appendChild(ta);
      ta.select();
      const ok = doc.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }
  function missedRow(r) {
    const t = L.toEpochMs(r.put_away_time);
    return { storage_id: r.storage_id || '', ship5: L.last5(r.shipment_id), name: r.recipient_name || '', put: t ? L.ymdhm(t) : '時間不明', shipment_id: r.shipment_id || '' };
  }
  let lastMissed = null; // 只在記憶體；離開頁面清掉
  async function runMissedScan(ctx) {
    const s = cur();
    const base0 = L.missedScanBaseline(Date.now(), s.missedScanWeekday);
    const date = mk('input', 'sat-lists-baseline');
    date.type = 'date';
    date.value = L.ymd(base0);
    const lab = mk('label', 'sat-confirm__line');
    lab.appendChild(doc.createTextNode('盤點基準日（這天 00:00 之前上架、之後沒再刷的件）：'));
    lab.appendChild(date);
    const ans = await dialog({
      title: '漏刷檢查',
      body: [lab, '會逐櫃查詢（略過 HD 與 0 件的櫃），過程中可以停止。'],
      buttons: [
        { label: '開始檢查', value: () => date.value || L.ymd(base0), primary: true, id: 'sat-missed-start' },
        { label: '取消', value: null },
      ],
    });
    if (!ans) return;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ans);
    const baseline = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : base0;
    const panel = progressPanel(ctx, '漏刷檢查：讀取儲區…');
    const gate = makeGate(2, timing().gapMs);
    root.SatRouter.setBusy('lists', true);
    try {
      const sa = await listSubAreas(panel.signal, gate);
      if (panel.signal.aborted) return toast('已停止', 'info');
      if (!sa.ok) return toast('儲區讀取失敗：' + failText(sa.res), 'error', 4000);
      const targets = sa.subs.filter((x) => !L.isHdSubArea(x) && Number(x.total_orders) > 0);
      const all = [];
      const failed = [];
      const pool = await L.runPool(
        targets,
        async (x) => {
          const r = await fetchOrders(x.id, { put_away_time_end: Math.floor(baseline / 1000) - 1 }, panel.signal, gate);
          if (!r.ok) throw new Error(failText(r));
          r.list.forEach((o) => all.push(Object.assign({}, o, { storage_id: o.storage_id || x.storage_id })));
        },
        { concurrency: 2, gapMs: 0, signal: panel.signal, onDone: (done, total, x, res) => (res.ok ? panel.set('漏刷檢查 ' + x.storage_id + ' ' + done + '/' + total + ' 櫃') : failed.push(x.storage_id)) }
      );
      if (pool.aborted || panel.signal.aborted) return toast('已停止', 'info');
      panel.done();
      // 前端再篩一次，以免 API 忽略 put_away_time_end
      const res = L.filterMissed(all, baseline);
      lastMissed = res;
      const n = res.missed.length;
      say(n ? '漏刷檢查完成，共 ' + n + ' 件未刷' : '漏刷檢查完成，沒有漏刷');
      const missedRows = res.missed.map(missedRow);
      const unknownRows = res.unknown.map(missedRow);
      const body = [n ? '基準 ' + L.ymd(baseline) + ' 00:00，共 ' + n + ' 件可能漏刷' : '沒有漏刷（基準 ' + L.ymd(baseline) + ' 00:00）'];
      if (failed.length) body.push(warnLine('以下櫃位讀取失敗：' + failed.join('、')));
      if (n) body.push(previewTable(missedRows, MISSED_COLS, 200));
      if (unknownRows.length) {
        body.push('上架時間不明 ' + unknownRows.length + ' 件：');
        body.push(previewTable(unknownRows, MISSED_COLS, 200));
      }
      if (n || unknownRows.length) body.push(printOptions('list53'));
      const rowsForPrint = missedRows.concat(unknownRows);
      for (;;) {
        const act = await dialog({
          title: '漏刷檢查結果',
          body,
          buttons: rowsForPrint.length
            ? [
                { label: '列印', value: 'print', primary: true, id: 'sat-missed-print' },
                { label: '複製運單號', value: 'copy', id: 'sat-missed-copy' },
                { label: '關閉', value: null },
              ]
            : [{ label: '關閉', value: null, primary: true }],
        });
        if (act === 'copy') {
          const ok = await copyText(rowsForPrint.map((r) => r.shipment_id).filter(Boolean).join('\n'));
          toast(ok ? '已複製 ' + rowsForPrint.length + ' 筆運單號' : '複製失敗', ok ? 'success' : 'error');
          continue;
        }
        if (act === 'print') {
          const pages = L.buildListPages({ title: '漏刷清單（基準 ' + L.ymd(baseline) + '）', columns: MISSED_COLS, rows: rowsForPrint });
          const r = await doPrint(ctx, { kind: 'list53', title: '漏刷清單', pages });
          if (r.ok) toast('漏刷清單已送出列印', 'success');
        }
        break;
      }
    } finally {
      panel.done();
      root.SatRouter.setBusy('lists', false);
    }
  }
  function registerMissedScan() {
    root.SatRouter.register({
      id: 'lists.missedScan',
      match: (u) => R.STORAGE.test(u.pathname),
      enabled: (s) => isOn(s, 'featureMissedScanCheck'),
      enter(ctx) {
        const run = guarded(() => runMissedScan(ctx));
        const ab = actionButton(ctx, { id: 'sat-missed-scan', label: '漏刷檢查', scope: 'storage', onClick: (b) => run(b), order: 40 });
        const emphasize = () => {
          const today = L.isInventoryDay(Date.now(), ctx.settings.missedScanWeekday);
          [ab.btn, ab.current()].forEach((b) => b && b.classList && b.classList.toggle('sat-btn--primary', today));
          if (ab.btn) ab.btn.dataset.satToday = today ? '1' : '0';
          return today;
        };
        const hint = async () => {
          if (!emphasize()) return;
          const d = L.ymd(Date.now());
          if ((await localGet('missedScanHintDate')) === d || !ctx.alive) return;
          await localSet({ missedScanHintDate: d });
          toast('今天是盤點日，盤點完可按「漏刷檢查」', 'info', 5000);
        };
        hint();
        ctx.onDom(emphasize);
        ctx.cleanup(() => (lastMissed = null));
      },
      onSettings(changes, ctx) {
        if (changes && changes.missedScanWeekday) {
          const b = doc.getElementById('sat-missed-scan');
          const today = L.isInventoryDay(Date.now(), ctx.settings.missedScanWeekday);
          if (b) {
            b.classList.toggle('sat-btn--primary', today);
            b.dataset.satToday = today ? '1' : '0';
          }
        }
      },
    });
  }

  // ==================================================================
  // LI5 子儲位 100mm 貼紙
  // ==================================================================
  function sessionGet(k) {
    try {
      return root.sessionStorage.getItem(k);
    } catch (_) {
      return null;
    }
  }
  function sessionSet(k, v) {
    try {
      root.sessionStorage.setItem(k, v);
    } catch (_) {
      /* 忽略 */
    }
  }
  const ask = (title, body, yes) =>
    root.SatUI.confirm({
      title,
      body,
      options: [
        { key: '1', label: yes || '確定', value: true, primary: true },
        { key: '2', label: '取消', value: false },
      ],
      cancelValue: false,
    });
  async function runSubLabels(ctx, target) {
    const storageId = target.storage_id || '';
    const panel = progressPanel(ctx, '貼紙 ' + storageId + ' 讀取中…');
    try {
      const res = await fetchOrders(target.sub_area_id, null, panel.signal);
      if (panel.signal.aborted) return toast('已停止', 'info');
      if (!res.ok) return toast('讀取失敗：' + failText(res), 'error', 4000);
      panel.done();
      const n = res.list.length;
      if (!n) return toast(storageId + ' 沒有包裹', 'info');
      // 第一層確認一定會跳（照報告原意）
      // 用自己的對話框，才能同時放 100mm 的印表機與「測試 HTML 列印」（貼紙版面單獨探測）
      const first = await dialog({
        title: '列印子儲位貼紙',
        body: ['禁止大量列印，請依角鋼為主。', '確定要列印 ' + storageId + ' 共 ' + n + ' 張貼紙嗎？', printOptions('label100')],
        buttons: [
          { label: '列印', value: true, primary: true, id: 'sat-sublabel-confirm' },
          { label: '取消', value: null, id: 'sat-sublabel-cancel' },
        ],
      });
      if (!first) return;
      if (n > L.SUB_LABEL_SOFT_MAX && !(await ask('再次確認', '超過 ' + L.SUB_LABEL_SOFT_MAX + ' 張，確定？（共 ' + n + ' 張）', '確定列印'))) return;
      const key = 'sat-sublabel-' + target.sub_area_id;
      const mins = L.subLabelRemind(sessionGet(key), Date.now());
      if (mins != null && !(await ask('重複列印提醒', storageId + ' 在 ' + mins + ' 分鐘前已列印過，仍要再印？', '仍要列印'))) return;
      const pages = res.list.map((r) => L.buildLabelHtml(r, storageId));
      const r = await doPrint(ctx, { kind: 'label100', title: '貼紙 ' + storageId, pages, failSpeech: '貼紙列印失敗' });
      if (r.ok) {
        sessionSet(key, String(Date.now()));
        toast('貼紙已送出列印：' + storageId + ' 共 ' + n + ' 張', 'success');
        say('貼紙列印完成，共 ' + n + ' 張');
      }
    } finally {
      panel.done();
    }
  }
  function registerSubLabels() {
    // 同一分頁的貼紙工作共用一把鎖（展開列與檢視頁）
    let labelLock = false;
    const locked = (fn) => async (...a) => {
      if (labelLock || (root.SatPrint && root.SatPrint.isBusy())) return toast('已有列印工作進行中，請稍候', 'error');
      labelLock = true;
      try {
        await fn(...a);
      } finally {
        labelLock = false;
      }
    };
    root.SatRouter.register({
      id: 'lists.subLabelStorage',
      match: (u) => R.STORAGE.test(u.pathname),
      enabled: (s) => isOn(s, 'featureSubAreaLabels'),
      enter(ctx) {
        const run = locked(
          guarded(async (a, info) => {
            const hit = await resolveSubArea(info, ctx.signal);
            if (!hit) return toast('找不到子儲位 ' + info.storageId, 'error');
            await runSubLabels(ctx, { sub_area_id: hit.sub_area_id, storage_id: hit.storage_id || info.storageId });
          })
        );
        const ensure = () => ensureRowLinks('sat-sub-label', '列印貼紙', (a, info) => run(a, info));
        ensure();
        ctx.onDom(ensure);
        ctx.cleanup(() => removeRowLinks('sat-sub-label'));
      },
    });
    root.SatRouter.register({
      id: 'lists.subLabelView',
      match: (u) => R.STORAGE_VIEW.test(u.pathname),
      enabled: (s) => isOn(s, 'featureSubAreaLabels'),
      enter(ctx) {
        const t0 = viewTarget();
        if (!t0 || t0.collectionFailed) return;
        const run = locked(
          guarded(() => {
            const t = viewTarget();
            return t && !t.collectionFailed ? runSubLabels(ctx, t) : undefined;
          })
        );
        viewFab(ctx, 'sat-sub-label-all', '本櫃全部貼紙', (b) => run(b), 20);
      },
    });
  }

  // ==================================================================
  // LI6 盤點資訊卡
  // ==================================================================
  function buildCard() {
    const card = mk('div', 'sat-overview-card');
    card.id = 'sat-overview-card';
    card.style.cssText = 'margin:0 0 12px 0;padding:12px 16px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;font:14px/1.5 var(--sat-font,sans-serif);color:#222';
    const head = mk('div', 'sat-overview-card__head');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;gap:12px';
    const title = mk('div', 'sat-overview-card__title', '盤點資訊');
    title.style.fontWeight = '700';
    const total = mk('div', 'sat-overview-card__total', '在店總數 —');
    total.style.cssText = 'font-size:20px;font-weight:700';
    const upd = mk('div', 'sat-overview-card__updated', '');
    upd.style.cssText = 'font-size:12px;color:#64748b';
    head.appendChild(title);
    head.appendChild(total);
    head.appendChild(upd);
    const items = mk('div', 'sat-overview-card__items');
    items.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px';
    const aux = mk('div', 'sat-overview-card__aux');
    aux.style.cssText = 'display:flex;flex-wrap:wrap;gap:12px;margin-top:6px;font-size:12px;color:#64748b';
    const err = mk('div', 'sat-overview-card__error', '');
    err.style.cssText = 'margin-top:6px;color:#b91c1c;font-size:13px';
    err.hidden = true;
    card.appendChild(head);
    card.appendChild(items);
    card.appendChild(aux);
    card.appendChild(err);
    return {
      card,
      render(data) {
        const sum = L.overviewSummary(data);
        total.textContent = '在店總數 ' + sum.totalDisplay;
        items.textContent = '';
        sum.items.forEach((it) => {
          const b = mk('div', 'sat-overview-card__item' + (it.red ? ' sat-overview-card__item--red' : ''));
          b.dataset.key = it.key;
          b.style.cssText = 'padding:6px 10px;border-radius:6px;min-width:96px;' + (it.red ? 'background:#fee2e2;color:#991b1b' : 'background:#f1f5f9');
          b.appendChild(mk('div', 'sat-overview-card__label', it.label)).style.fontSize = '12px';
          b.appendChild(mk('div', 'sat-overview-card__value', it.display)).style.cssText = 'font-size:18px;font-weight:700';
          items.appendChild(b);
        });
        aux.textContent = '';
        sum.aux.forEach((it) => {
          const a = mk('span', 'sat-overview-card__auxitem', it.label + ' ' + it.display);
          a.dataset.key = it.key;
          aux.appendChild(a);
        });
        upd.textContent = '更新於 ' + L.hms(Date.now());
        err.hidden = true;
        card.hidden = false;
      },
      error(msg) {
        err.textContent = '無法取得（' + (msg || '未知錯誤') + '）';
        err.hidden = false;
        card.hidden = false;
      },
      hide() {
        card.hidden = true;
      },
    };
  }
  function registerOverviewCard() {
    root.SatRouter.register({
      id: 'lists.overviewCard',
      match: (u) => R.OVERVIEW.test(u.pathname),
      enabled: (s) => isOn(s, 'featurePointOverviewCard'),
      api: [P.OVERVIEW, P.ADMIN_OVERVIEW],
      enter(ctx) {
        const T = timing();
        const ui = buildCard();
        ctx.el(ui.card);
        const place = () => {
          const host = doc.querySelector('.point-overview');
          if (!host) return;
          if (ui.card.parentNode === host && host.firstElementChild === ui.card) return;
          host.insertBefore(ui.card, host.firstElementChild);
        };
        place();
        ctx.onDom(place);
        let hookSeen = false;
        let pollTimer = null;
        let path = P.OVERVIEW;
        let everOk = false;
        [P.OVERVIEW, P.ADMIN_OVERVIEW].forEach((p) =>
          ctx.onApi(p, (evt) => {
            if (evt.phase !== 'end' || evt.source === 'ext') return;
            if (evt.retcode === 0 && evt.data) {
              hookSeen = true;
              everOk = true;
              if (pollTimer) {
                clearTimeout(pollTimer);
                pollTimer = null;
              }
              ui.render(evt.data);
            }
          })
        );
        const schedule = (ms) => {
          if (pollTimer) clearTimeout(pollTimer);
          pollTimer = ctx.timeout(poll, ms);
        };
        async function poll() {
          pollTimer = null;
          if (hookSeen || !ctx.alive) return;
          if (doc.hidden) return schedule(T.overviewPollMs); // 分頁在背景時暫停
          let r = await get(path, undefined, ctx.signal);
          if (!ctx.alive || hookSeen) return;
          if (!r.ok && path === P.OVERVIEW && !everOk) {
            const r2 = await get(P.ADMIN_OVERVIEW, undefined, ctx.signal);
            if (!ctx.alive || hookSeen) return;
            if (r2.ok) {
              path = P.ADMIN_OVERVIEW;
              r = r2;
            } else {
              ui.hide();
              return schedule(T.overviewBackoffMs);
            }
          }
          if (r.ok && r.data) {
            everOk = true;
            ui.render(r.data);
            return schedule(T.overviewPollMs);
          }
          ui.error(failText(r));
          schedule(T.overviewBackoffMs);
        }
        ctx.timeout(() => {
          if (!hookSeen) poll();
        }, T.overviewHookWaitMs);
        ctx.on(doc, 'visibilitychange', () => {
          if (!doc.hidden && !hookSeen && pollTimer == null && everOk) poll();
        });
      },
    });
  }

  // ==================================================================
  // LI7 取件查詢表頭排序
  // ==================================================================
  function registerTableSort() {
    root.SatRouter.register({
      id: 'lists.tableSort',
      match: (u) => R.SC_LIST.test(u.pathname),
      enabled: (s) => isOn(s, 'featureTableSort'),
      enter(ctx) {
        let st = null; // {root, th, col, dir}
        const clearInd = (rootEl) => Array.from((rootEl || doc).querySelectorAll('.sat-sort-ind')).forEach((x) => x.remove());
        function restore() {
          if (!st) return;
          const t = findSscTable();
          if (t) {
            t.bodies.forEach((tb) => {
              const rows = bodyRows(tb);
              if (rows.every((r) => r.dataset.satIdx != null)) rows.sort((a, b) => Number(a.dataset.satIdx) - Number(b.dataset.satIdx)).forEach((r) => tb.appendChild(r));
            });
            clearInd(t.root);
          }
          st = null;
        }
        function sortBy(th) {
          const t = findSscTable();
          if (!t || !t.root.contains(th) || !t.main) return;
          if (!txt(th)) return; // 勾選欄、Action 欄
          const tr = th.parentElement;
          const cells = Array.from(tr.cells);
          const col = L.expandHeaderIndex(cells.map((c) => ({ colspan: c.colSpan })), cells.indexOf(th));
          const mainRows = bodyRows(t.main);
          if (mainRows.length < 2) return;
          if (!mainRows.every((r) => r.cells.length > col)) return;
          const counts = t.bodies.map((b) => bodyRows(b).length);
          if (counts.some((c) => c !== mainRows.length)) {
            toast('表格結構不一致，無法排序', 'error');
            return;
          }
          // 第一次處理時記住原始順序
          t.bodies.forEach((b) =>
            bodyRows(b).forEach((r, i) => {
              if (r.dataset.satIdx == null) r.dataset.satIdx = String(i);
            })
          );
          let dir = 'asc';
          if (st && st.th === th) dir = st.dir === 'asc' ? 'desc' : st.dir === 'desc' ? null : 'asc';
          if (!dir) return restore();
          const byIdx = (b) => bodyRows(b).sort((x, y) => Number(x.dataset.satIdx) - Number(y.dataset.satIdx));
          const orig = byIdx(t.main);
          const order = L.sortOrder(orig.map((r) => txt(r.cells[col])), dir);
          t.bodies.forEach((b) => {
            const rows = byIdx(b);
            order.forEach((i) => b.appendChild(rows[i]));
          });
          clearInd(t.root);
          const ind = mk('span', 'sat-sort-ind', dir === 'asc' ? '▲' : '▼');
          ind.style.marginLeft = '4px';
          th.appendChild(ind);
          st = { root: t.root, th, col, dir };
        }
        ctx.on(
          doc,
          'click',
          (e) => {
            const target = e.target;
            if (!target || !target.closest) return;
            if (target.closest('[id^="sat-"], [class*="sat-"]') && !target.closest('.sat-sort-ind')) return;
            const th = target.closest('.ssc-table thead th');
            if (th) return sortBy(th);
            // 換頁、換分頁籤、搜尋前先同步還原，避免 Vue 錯位
            if (st && target.closest('.ssc-pagination, .ssc-tabs-bar, form, button')) restore();
          },
          true
        );
        ctx.onDom(() => {
          if (!st) return;
          const t = findSscTable();
          if (!t || !t.main || !t.root.contains(st.th) || bodyRows(t.main).some((r) => r.dataset.satIdx == null)) {
            // 資料已刷新：清掉排序狀態和指示符號
            clearInd(t ? t.root : doc);
            st = null;
          }
        });
        ctx.cleanup(() => {
          restore();
          clearInd(doc);
        });
      },
    });
  }

  registerPageList();
  registerOverdue();
  registerCabinet();
  registerMissedScan();
  registerSubLabels();
  registerOverviewCard();
  registerTableSort();

  // 測試用（不含任何清單內容）
  root.SatListsDebug = Object.freeze({ lastMissedCount: () => (lastMissed ? lastMissed.missed.length : null) });
})(typeof globalThis !== 'undefined' ? globalThis : this);

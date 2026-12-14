/*
 * features/lists.js — 清單列印與資訊（U4-lists）
 *
 * 功能（全部只對 SPX 發 GET；列印走 SatPrint：Turtle html_str 或瀏覽器列印）：
 *   lists.pageList       取件查詢／退貨取件：「列印頁面包裹清單」（#sat-print-page-list，工具列下拉選單右邊）  featurePrintPageList
 *   lists.overdueSc      取件查詢頁：「列印逾期包裹清單」（#sat-print-overdue）                        featurePrintOverdueList
 *   lists.overdueStorage 儲位頁「逾期」分頁：「列印逾期包裹清單」（#sat-print-overdue）                 featurePrintOverdueList
 *   lists.cabinetStorage 儲位頁「門市即時資訊」分頁：全部櫃位清單（#sat-print-all-cabinets）＋子儲位列「清單」 featurePrintCabinetList
 *   lists.cabinetView    子儲位檢視頁：「列印該櫃所有包裹清單」（.pro-filter-btn-wrapper；找不到 → fab）   featurePrintCabinetList
 *   lists.missedScan     儲位頁「門市即時資訊」分頁：「檢查漏刷包裹（僅週X盤點用）」橘色按鈕＋整頁結果畫面 featureMissedScanCheck
 *   lists.subLabelStorage 儲位頁：子儲位列橘色「全印」（印過變藍色「重印」）                             featureSubAreaLabels
 *   lists.subLabelView   子儲位檢視頁：「本櫃全部貼紙」（.pro-filter-btn-wrapper；找不到 → fab）          featureSubAreaLabels
 *   lists.overviewCard   門市即時資訊：盤點資訊卡（#sat-overview-card，.info-grid-cards 第 4 欄）           featurePointOverviewCard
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

  // ---------- 樣式（SPX 原生 ssc-button／訊息框的外觀；:where() 零權重，SPX 自己的 .ssc-button 樣式優先） ----------
  const LISTS_CSS =
    ':where(.sat-lists-btn,.sat-lists-dlgbtn){box-sizing:border-box;height:32px;padding:0 16px;border:1px solid #d8dce3;border-radius:4px;background:#fff;color:#303844;font:14px/30px var(--sat-font,sans-serif);cursor:pointer;white-space:nowrap}' +
    ':where(.sat-lists-btn){margin-left:16px}' +
    ':where(.sat-lists-btn,.sat-lists-dlgbtn):disabled{opacity:.5;cursor:default}' +
    ':where(.sat-lists-dlgbtn.ssc-btn-type-primary){background:#ee4d2d;border-color:#ee4d2d;color:#fff}' +
    '.sat-lists-dialog .sat-lists-dlgbtn+.sat-lists-dlgbtn{margin-left:10px}' +
    '.sat-lists-big{height:80px;font-size:18px;font-weight:bold;margin-left:20px}';
  function ensureStyle() {
    if (doc.getElementById('sat-lists-style')) return;
    const st = mk('style');
    st.id = 'sat-lists-style';
    st.textContent = LISTS_CSS;
    (doc.head || doc.documentElement).appendChild(st);
  }
  const CLOSE_PATH = 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z';
  const CHECK_PATH = 'M8 1a7 7 0 110 14A7 7 0 018 1zm3.15 4.93L7.1 9.98 4.85 7.73a.5.5 0 10-.7.71l2.6 2.6c.19.2.5.2.7 0l4.4-4.4a.5.5 0 00-.7-.71z';
  function svgIcon(d, size, color, viewBox) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', viewBox || '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', color || 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const p = doc.createElementNS(NS, 'path');
    p.setAttribute('fill-rule', 'evenodd');
    p.setAttribute('d', d);
    svg.appendChild(p);
    return svg;
  }

  // ---------- 對話框（SPX 訊息框外觀：400px、標題 20px、右上角 ×、按鈕靠右「主要在前、取消在後」） ----------
  let openDlg = null;
  function closeDialog(v) {
    if (openDlg) openDlg.finish(v === undefined ? null : v);
  }
  function dialog(cfg) {
    closeDialog(null);
    ensureStyle();
    const overlay = mk('div', 'sat-confirm-overlay sat-lists-overlay');
    overlay.id = 'sat-lists-dialog';
    overlay.style.background = 'rgba(0,0,0,.35)';
    const box = mk('div', 'sat-lists-dialog');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.style.cssText =
      'position:relative;box-sizing:border-box;width:' + (cfg.width || '400px') + ';max-width:94vw;max-height:88vh;display:flex;flex-direction:column;background:#fff;border-radius:4px;box-shadow:0 1px 8px 0 rgba(0,0,0,.12);color:#303844;font:14px/20px var(--sat-font,sans-serif);word-break:break-word';
    const head = mk('div', 'sat-lists-dialog__header');
    head.style.cssText = 'position:relative;padding:24px;line-height:24px;flex:none';
    const title = mk('div', 'sat-confirm__title sat-lists-dialog__title', cfg.title || '');
    title.style.cssText = 'width:calc(100% - 32px);font-size:20px;font-weight:500;color:#303844;margin:0';
    head.appendChild(title);
    const x = mk('button', 'sat-lists-dialog__close');
    x.type = 'button';
    x.setAttribute('aria-label', '關閉');
    x.style.cssText = 'position:absolute;top:50%;right:16px;transform:translateY(-50%);display:flex;align-items:center;justify-content:center;width:32px;height:32px;border:0;border-radius:16px;background:transparent;color:#959ba4;cursor:pointer;padding:0';
    x.appendChild(svgIcon(CLOSE_PATH, 24));
    head.appendChild(x);
    box.appendChild(head);
    const body = mk('div', 'sat-confirm__body sat-lists-dialog__body');
    body.style.cssText = 'position:relative;padding:0 24px;overflow:auto;flex:1 1 auto';
    (cfg.body || []).forEach((b) => {
      if (b == null) return;
      const n = typeof b === 'object' && b.nodeType ? b : mk('p', 'sat-confirm__line', b);
      if (!n.style.margin) n.style.margin = '0 0 4px';
      body.appendChild(n);
    });
    box.appendChild(body);
    const btns = mk('div', 'sat-confirm__buttons sat-lists-dialog__footer');
    btns.style.cssText = 'display:flex;justify-content:flex-end;align-items:center;padding:24px;margin:0;flex:none';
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
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      state.finish(null);
    });
    (cfg.buttons || [{ label: '關閉', value: null }]).forEach((o) => {
      const b = mk('button', 'ssc-button sat-lists-dlgbtn' + (o.primary ? ' ssc-btn-type-primary sat-lists-dlgbtn--primary' : ''), o.label);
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
    const primary = btns.querySelector('.sat-lists-dlgbtn--primary') || btns.firstChild;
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
    const tb = mk('button', 'ssc-button sat-lists-dlgbtn sat-lists-probe-btn', '測試 HTML 列印');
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
    ensureStyle();
    el = mk('div', 'sat-lists-progress');
    el.id = 'sat-lists-progress';
    // SPX 頂端訊息（ssc-message）的樣子：置中白底、綠色勾勾
    el.style.cssText = 'position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:var(--sat-z-modal,100000);background:#fff;color:#303844;border-radius:4px;padding:10px 16px;font:14px/20px var(--sat-font,sans-serif);box-shadow:0 4px 16px rgba(0,0,0,.12);display:flex;gap:8px;align-items:center;max-width:80vw';
    el.appendChild(svgIcon(CHECK_PATH, 18, '#1ea05c', '0 0 16 16'));
    const label = mk('span', 'sat-lists-progress__text', title);
    const stop = mk('button', 'ssc-button sat-lists-dlgbtn sat-lists-stop', '停止');
    stop.style.marginLeft = '8px';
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
  // 取件查詢頁／儲位逾期頁：跟原插件一樣放在工具列下拉選單（.ssc-pro-table-tool-btn-wrap > span > .ssc-dropdown，
  // 或 .batch-actions-btn 所在的 dropdown）的右邊；按鈕集中在我們自己的 #sat-sc-inline，依 order 排序。
  // 都沒有 → .content-container 第一個子元素前面的 .sat-toolbar；再沒有 → fab
  function dropdownAnchor() {
    const dd = doc.querySelector('.ssc-pro-table-tool-btn-wrap > span > .ssc-dropdown');
    if (dd) return dd;
    const exp = doc.querySelector('.batch-actions-btn');
    return exp ? exp.closest('.s-dropdown, .ssc-dropdown') || exp : null;
  }
  function sortByOrder(box) {
    const kids = Array.from(box.children);
    const sorted = kids.slice().sort((x, y) => Number(x.dataset.satOrder || 0) - Number(y.dataset.satOrder || 0));
    if (sorted.some((k, i) => k !== kids[i])) sorted.forEach((k) => box.appendChild(k));
  }
  function scSlot() {
    const anchor = dropdownAnchor();
    if (anchor && anchor.parentNode) {
      return {
        insert(btn) {
          let box = doc.getElementById('sat-sc-inline');
          if (!box) {
            box = mk('span', 'sat-sc-inline');
            box.id = 'sat-sc-inline';
            box.style.cssText = 'display:inline-flex;align-items:center;vertical-align:middle';
          }
          if (box.previousElementSibling !== anchor) anchor.after(box);
          if (btn.parentNode !== box) {
            box.appendChild(btn);
            sortByOrder(box);
          }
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
          if (btn.parentNode !== bar) {
            bar.appendChild(btn);
            sortByOrder(bar);
          }
        },
      };
    }
    return null;
  }
  // 儲位逾期分頁：先找工具列下拉選單（原插件的位置），找不到再用儲位頁的 .action-wrapper
  function failedSlot() {
    return dropdownAnchor() ? scSlot() : storageSlot();
  }
  // 子儲位檢視頁：.pro-filter-btn-wrapper（搜尋／重設按鈕那一排）最後面；沒有 → fab
  function viewSlot() {
    const wrap = doc.querySelector('.pro-filter-btn-wrapper');
    if (!wrap) return null;
    return {
      insert(btn) {
        if (btn.parentNode !== wrap) {
          wrap.appendChild(btn);
          const ours = Array.from(wrap.children).filter((c) => c.dataset && c.dataset.satOrder != null);
          ours.sort((x, y) => Number(x.dataset.satOrder) - Number(y.dataset.satOrder)).forEach((c) => wrap.appendChild(c));
        }
      },
    };
  }
  // 儲位頁目前的分頁：'overview'（門市即時資訊）／'failed'（逾期）／'other'；判斷不出來 → null（全部按鈕都顯示）
  function storageTab() {
    const key = new URLSearchParams(root.location.search).get('tabKey');
    if (key) return /^Collection_Failed$/i.test(key) ? 'failed' : /^Overview$/i.test(key) ? 'overview' : 'other';
    const f = doc.querySelector('.tabs-container .ssc-tabs-tab-focused, .ssc-tabs-tab-focused');
    const t = f ? txt(f) : '';
    if (!t) return null;
    if (/逾期|Collection Failed/i.test(t)) return 'failed';
    if (/門市即時資訊|Overview/i.test(t)) return 'overview';
    return 'other';
  }
  const onTab = (want) => () => {
    const t = storageTab();
    return t == null || t === want;
  };
  function removeIfEmpty(id) {
    const el = doc.getElementById(id);
    if (el && !el.children.length) el.remove();
  }
  function actionButton(ctx, opts) {
    ensureStyle();
    const slotFn = { sc: scSlot, failed: failedSlot, view: viewSlot }[opts.scope] || storageSlot;
    const btn = ctx.el(mk('button', 'ssc-button sat-lists-btn', opts.label));
    btn.type = 'button';
    btn.id = opts.id;
    btn.dataset.satOrder = String(opts.order || 0);
    if (opts.title) btn.title = opts.title;
    if (opts.style) btn.style.cssText = opts.style;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      opts.onClick(btn);
    });
    let fab = null;
    let allowFab = false;
    function place() {
      if (opts.when && !opts.when()) {
        if (fab) {
          root.SatUI.removeFab(opts.id);
          fab = null;
        }
        if (btn.isConnected) btn.remove();
        return;
      }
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
        removeIfEmpty('sat-sc-inline');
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
  // 欄位順序跟原插件的「包裹清單」一樣：末五碼、櫃位、末三碼、姓名
  const PAGE_COLS = [
    { key: 'ship5', label: '末五碼' },
    { key: 'storage_id', label: '櫃位' },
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
          const title = (got.isReturn ? '賣家取件包裹清單' : '包裹清單') + '（第 ' + got.pageNo + ' 頁）';
          const mapRow = (r) => ({ storage_id: r.storage_id || '', ship5: L.last5(r.shipment_id), p3: r.phone_last3 || '', name: r.recipient_name || '' });
          const sortSel = radioGroup('page-sort', [
            { value: 'storage', label: '依櫃位' },
            { value: 'screen', label: '依畫面順序' },
          ], 'storage');
          const ans = await dialog({
            title: '列印頁面包裹清單',
            width: '520px',
            body: ['確認印出本頁面所有包裹清單嗎？', '本頁共 ' + got.rows.length + ' 件（資料來源：' + (got.src === 'hook' ? 'SPX 回應' : '畫面表格') + '）', sortSel, previewTable(L.sortByStorage(got.rows).map(mapRow), PAGE_COLS, 5), printOptions('list53')],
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
        actionButton(ctx, { id: 'sat-print-page-list', label: '列印頁面包裹清單', title: '列印本頁面所有包裹清單', scope: 'sc', onClick: (b) => run(b), order: 10 });
      },
    });
  }

  // ==================================================================
  // LI2 逾期清單
  // ==================================================================
  // 欄位順序跟原插件的逾期清單一樣：末五碼、姓名、末三碼、儲位；最後保留我們原本就有的「天」「類」
  const OVERDUE_COLS = [
    { key: 'ship5', label: '末五碼' },
    { key: 'name', label: '姓名' },
    { key: 'p3', label: '末三碼' },
    { key: 'storage_id', label: '儲位' },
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
        title: '共有 ' + merged.length + ' 件逾期',
        width: '520px',
        body: [
          '確認印出所有逾期包裹清單嗎？',
          '目前待退回包裹共 ' + merged.length + ' 件（買家 ' + nb + '／退貨 ' + (merged.length - nb) + '，近 ' + (s.overdueWindowDays || 90) + ' 天進店）',
          warn ? warnLine(warn) : null,
          previewTable(rows, OVERDUE_COLS, 5),
          printOptions('list53'),
        ],
        buttons: [
          { label: '列印', value: true, primary: true, id: 'sat-lists-do-print' },
          { label: '取消', value: null },
        ],
      });
      if (!ans) return;
      const ptitle = '逾期待退回包裹清單';
      const pages = L.buildListPages({ title: ptitle, subtitle: '共 ' + merged.length + ' 件（買家 ' + nb + '／退貨 ' + (merged.length - nb) + '）', columns: OVERDUE_COLS, rows });
      const r = await doPrint(ctx, { kind: 'list53', title: '逾期待退回包裹，共' + merged.length + '件', pages });
      if (r.ok) toast('逾期待退回包裹清單已送出列印', 'success');
    } finally {
      panel.done();
      root.SatRouter.setBusy('lists', false);
    }
  }
  function registerOverdue() {
    [
      { id: 'lists.overdueSc', re: R.SC_LIST, scope: 'sc' },
      // 儲位頁：原插件只在「逾期」分頁顯示
      { id: 'lists.overdueStorage', re: R.STORAGE, scope: 'failed', when: onTab('failed') },
    ].forEach((d) =>
      root.SatRouter.register({
        id: d.id,
        match: (u) => d.re.test(u.pathname),
        enabled: (s) => isOn(s, 'featurePrintOverdueList'),
        enter(ctx) {
          const run = guarded(() => runOverdue(ctx));
          actionButton(ctx, { id: 'sat-print-overdue', label: '列印逾期包裹清單', title: '列印所有逾期的包裹清單', scope: d.scope, when: d.when, onClick: (b) => run(b), order: 20 });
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
  // look：可選 {label(info), style(info), title} — 子儲位貼紙用原插件的橘色「全印」按鈕，印過變藍色「重印」
  function ensureRowLinks(cls, label, onClick, look) {
    expandRows().forEach((row) => {
      if (row.disabled || !row.info) return; // L4：disabled 的 Print QR Code 列略過
      if (row.action.querySelector('.' + cls)) return;
      const a = mk(look ? 'button' : 'a', 'sat-row-link ' + cls, look ? look.label(row.info) : label);
      a.setAttribute('role', 'button');
      a.tabIndex = 0;
      if (look) {
        a.type = 'button';
        a.style.cssText = look.style(row.info);
        if (look.title) a.title = look.title;
      } else {
        a.style.marginLeft = '8px';
        a.style.cursor = 'pointer';
        a.style.color = '#ee4d2d';
      }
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

  let cabinetViewBtn = null;
  function registerCabinet() {
    root.SatRouter.register({
      id: 'lists.cabinetStorage',
      match: (u) => R.STORAGE.test(u.pathname),
      enabled: (s) => isOn(s, 'featurePrintCabinetList'),
      enter(ctx) {
        const runAll = guarded(() => runAllCabinets(ctx));
        actionButton(ctx, { id: 'sat-print-all-cabinets', label: '列印全部櫃位清單', title: '逐櫃列印所有櫃位的包裹清單', scope: 'storage', when: onTab('overview'), onClick: (b) => runAll(b), order: 30 });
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
        // 原插件的位置與文字：搜尋列按鈕那排（.pro-filter-btn-wrapper）的「列印該櫃所有包裹清單」
        const label = (t) => (t.collectionFailed ? '列印本區逾期包裹清單' : '列印該櫃所有包裹清單');
        const ab = actionButton(ctx, { id: 'sat-print-cabinet', label: label(t0), title: '列印這一櫃的所有包裹清單', scope: 'view', onClick: (b) => run(b), order: 10 });
        ctx.cleanup(() => (cabinetViewBtn = null));
        cabinetViewBtn = { ab, label };
      },
      onRoute() {
        const t = viewTarget();
        if (cabinetViewBtn && t) cabinetViewBtn.ab.setLabel(cabinetViewBtn.label(t));
      },
    });
  }

  // ==================================================================
  // LI4 漏刷檢查
  // ==================================================================
  // 列印欄位跟原插件的漏刷清單一樣：末五碼、櫃位、末三碼、姓名
  const MISSED_COLS = [
    { key: 'ship5', label: '末五碼' },
    { key: 'storage_id', label: '櫃位' },
    { key: 'p3', label: '末三碼' },
    { key: 'name', label: '姓名' },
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
    return { storage_id: r.storage_id || '', ship5: L.last5(r.shipment_id), p3: L.last3(r.recipient_phone) || r.phone_last3 || '', name: r.recipient_name || '', put: t ? L.ymdhm(t) : '時間不明', shipment_id: r.shipment_id || '' };
  }
  const weekdayName = (w) => '日一二三四五六'.charAt(((Math.floor(Number(w)) % 7) + 7) % 7) || '二';
  const missedLabel = (s) => '檢查漏刷包裹（僅週' + weekdayName(s && s.missedScanWeekday != null ? s.missedScanWeekday : 2) + '盤點用）';

  // 原插件的漏刷畫面：整頁白底「未過刷包裹資料如下」，上方兩條進度訊息，右下角三顆大按鈕
  function missedScreen(ctx) {
    ensureStyle();
    const ac = linkedAbort(ctx);
    const old = doc.getElementById('sat-missed-screen');
    if (old) old.remove();
    const ov = mk('div', 'sat-missed-screen');
    ov.id = 'sat-missed-screen';
    ov.style.cssText = 'position:fixed;inset:0;z-index:var(--sat-z-modal,100000);background:rgba(0,0,0,.2);font:14px/1.5 var(--sat-font,sans-serif);color:#303844';
    const panel = mk('div', 'sat-missed-screen__panel');
    panel.style.cssText = 'position:absolute;top:.6rem;bottom:.2rem;left:.2rem;right:.2rem;box-sizing:border-box;background:#fff;border-radius:5px;padding:124px 30px 120px;overflow:auto;display:flex;flex-direction:column;align-items:center';
    const h1 = mk('h1', 'sat-missed-screen__title', '未過刷包裹資料如下');
    h1.style.cssText = 'margin:0 0 10px;font-size:28px;font-weight:bold';
    const h3 = mk('h3', 'sat-missed-screen__sub', '櫃位 - 包裹編號 - 姓名 - 號碼');
    h3.style.cssText = 'margin:0 0 8px;font-size:18px;font-weight:bold';
    const list = mk('div', 'sat-missed-screen__list');
    list.style.cssText = 'display:flex;flex-direction:column;align-items:center;font-size:16px';
    panel.appendChild(h1);
    panel.appendChild(h3);
    panel.appendChild(list);
    ov.appendChild(panel);
    const pill = (top) => {
      const el = mk('div', 'sat-missed-screen__msg');
      el.style.cssText = 'position:fixed;top:' + top + 'px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:6px;background:#fff;border-radius:4px;padding:10px 16px;box-shadow:0 4px 16px rgba(0,0,0,.15);font-size:14px;white-space:nowrap';
      return el;
    };
    const msg1 = pill(24);
    msg1.appendChild(svgIcon(CHECK_PATH, 18, '#1ea05c', '0 0 16 16'));
    const msg1Text = mk('span', null, '正在檢查漏刷包裹資料中…（請勿切換或關閉視窗，過程約 3–5 分鐘）');
    msg1.appendChild(msg1Text);
    const msg2 = pill(74);
    msg2.textContent = '準備中…即將開始檢查…';
    ov.appendChild(msg1);
    ov.appendChild(msg2);
    const bar = mk('div', 'sat-missed-screen__buttons');
    bar.style.cssText = 'position:fixed;right:.5rem;bottom:.5rem;display:flex;align-items:center';
    const big = (label, primary, width, id) => {
      const b = mk('button', 'ssc-button sat-lists-dlgbtn sat-lists-big' + (primary ? ' ssc-btn-type-primary' : ''), label);
      b.type = 'button';
      b.id = id;
      b.style.width = width + 'px';
      bar.appendChild(b);
      return b;
    };
    const printBtn = big('列印未過刷包裹清單', true, 240, 'sat-missed-print');
    const copyBtn = big('複製運單號', false, 160, 'sat-missed-copy');
    const closeBtn = big('關閉畫面（請確認記下後再關閉）', false, 300, 'sat-missed-close');
    const cancelBtn = big('取消檢查', false, 200, 'sat-missed-cancel');
    [printBtn, copyBtn, closeBtn].forEach((b) => (b.disabled = true));
    ov.appendChild(bar);
    ov.addEventListener('keydown', (e) => e.stopPropagation());
    ov.addEventListener('click', (e) => e.stopPropagation());
    (doc.body || doc.documentElement).appendChild(ov);
    if (ctx) ctx.el(ov);
    const close = () => ov.remove();
    cancelBtn.addEventListener('click', () => {
      ac.abort();
      msg2.textContent = '流程已中止！';
      setTimeout(close, 500);
    });
    closeBtn.addEventListener('click', close);
    function rowEl(r) {
      const d = mk('div', 'sat-missed-screen__row');
      d.style.cssText = 'display:flex;justify-content:center;align-items:center;margin-top:5px';
      [r.storage_id || '—', r.shipment_id || r.ship5 || '—', r.name || '—', r.p3 || '—'].forEach((v, i) => {
        const sp = mk('span', null, v);
        if (i) sp.style.marginLeft = '10px';
        d.appendChild(sp);
      });
      if (r.put === '時間不明') {
        const sp = mk('span', null, '（上架時間不明）');
        sp.style.cssText = 'margin-left:10px;color:#a16207';
        d.appendChild(sp);
      }
      return d;
    }
    return {
      signal: ac.signal,
      el: ov,
      progress: (t) => (msg2.textContent = String(t)),
      add: (rows) => rows.forEach((r) => list.appendChild(rowEl(r))),
      replace(rows, note) {
        list.textContent = '';
        if (note) {
          const n = mk('div', 'sat-missed-screen__note', note);
          n.style.cssText = 'margin:4px 0 8px;padding:2px 8px;border-radius:4px;background:#fef9c3;color:#a16207';
          list.appendChild(n);
        }
        rows.forEach((r) => list.appendChild(rowEl(r)));
        if (!rows.length) {
          const e = mk('div', null, '沒有漏刷的包裹');
          e.style.cssText = 'margin-top:16px;color:#1ea05c;font-size:18px';
          list.appendChild(e);
        }
      },
      finish(text, hasRows) {
        msg1Text.textContent = text;
        msg2.style.display = 'none';
        cancelBtn.disabled = true;
        closeBtn.disabled = false;
        printBtn.disabled = !hasRows;
        copyBtn.disabled = !hasRows;
      },
      printBtn,
      copyBtn,
      close,
    };
  }

  let lastMissed = null; // 只在記憶體；離開頁面清掉
  async function runMissedScan(ctx, ab) {
    const s = cur();
    const base0 = L.missedScanBaseline(Date.now(), s.missedScanWeekday);
    const date = mk('input', 'sat-lists-baseline');
    date.type = 'date';
    date.value = L.ymd(base0);
    date.style.marginLeft = '6px';
    const lab = mk('label', 'sat-confirm__line');
    lab.appendChild(doc.createTextNode('盤點基準日（這天 00:00 之前上架、之後沒再刷的件）：'));
    lab.appendChild(date);
    const ans = await dialog({
      title: '檢查漏刷包裹',
      width: '480px',
      body: ['幫你檢查所有可能漏刷的包裹資料並顯示，過程需一定時間請勿操作。', lab, '會逐櫃查詢（略過 HD 與 0 件的櫃），過程中可以取消。'],
      buttons: [
        { label: '開始檢查', value: () => date.value || L.ymd(base0), primary: true, id: 'sat-missed-start' },
        { label: '取消', value: null },
      ],
    });
    if (!ans) return;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ans);
    const baseline = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : base0;
    const scr = missedScreen(ctx);
    const gate = makeGate(2, timing().gapMs);
    if (ab) ab.setLabel('正在檢查中…（需等候 3–5 分鐘）');
    root.SatRouter.setBusy('lists', true);
    try {
      const sa = await listSubAreas(scr.signal, gate);
      if (scr.signal.aborted) return toast('已停止', 'info');
      if (!sa.ok) {
        scr.close();
        return toast('儲區讀取失敗：' + failText(sa.res), 'error', 4000);
      }
      const targets = sa.subs.filter((x) => !L.isHdSubArea(x) && Number(x.total_orders) > 0);
      const all = [];
      const failed = [];
      const pool = await L.runPool(
        targets,
        async (x) => {
          scr.progress('正在檢查 ' + x.storage_id + ' 儲位…');
          const r = await fetchOrders(x.id, { put_away_time_end: Math.floor(baseline / 1000) - 1 }, scr.signal, gate);
          if (!r.ok) throw new Error(failText(r));
          const rows = r.list.map((o) => Object.assign({}, o, { storage_id: o.storage_id || x.storage_id }));
          rows.forEach((o) => all.push(o));
          scr.add(L.filterMissed(rows, baseline).missed.map(missedRow));
        },
        { concurrency: 2, gapMs: 0, signal: scr.signal, onDone: (done, total, x, res) => (res.ok ? scr.progress('已檢查 ' + x.storage_id + '（' + done + '/' + total + ' 櫃）') : failed.push(x.storage_id)) }
      );
      if (pool.aborted || scr.signal.aborted) return toast('已停止', 'info');
      // 前端再篩一次，以免 API 忽略 put_away_time_end
      const res = L.filterMissed(all, baseline);
      lastMissed = res;
      const n = res.missed.length;
      say(n ? '漏刷檢查完成，共 ' + n + ' 件未刷' : '漏刷檢查完成，沒有漏刷');
      const rowsForPrint = res.missed.map(missedRow).concat(res.unknown.map(missedRow));
      scr.replace(rowsForPrint, failed.length ? '以下櫃位讀取失敗，未檢查：' + failed.join('、') : '');
      scr.finish(n ? '檢查完成！以下為漏刷的全部包裹（基準 ' + L.ymd(baseline) + ' 00:00，共 ' + n + ' 件）' : '檢查完成！沒有漏刷（基準 ' + L.ymd(baseline) + ' 00:00）', rowsForPrint.length > 0);
      scr.copyBtn.addEventListener('click', async () => {
        const ok = await copyText(rowsForPrint.map((r) => r.shipment_id).filter(Boolean).join('\n'));
        toast(ok ? '已複製 ' + rowsForPrint.length + ' 筆運單號' : '複製失敗', ok ? 'success' : 'error');
      });
      scr.printBtn.addEventListener('click', async () => {
        scr.printBtn.disabled = true;
        scr.printBtn.textContent = '處理中…請稍後';
        try {
          const pages = L.buildListPages({ title: '漏刷清單', subtitle: '基準 ' + L.ymd(baseline) + ' 00:00，共 ' + rowsForPrint.length + ' 件', columns: MISSED_COLS, rows: rowsForPrint });
          const r = await doPrint(ctx, { kind: 'list53', title: '漏刷清單', pages });
          if (r.ok) toast('漏刷清單已送出列印', 'success');
        } finally {
          scr.printBtn.disabled = false;
          scr.printBtn.textContent = '再次列印未過刷包裹清單';
        }
      });
    } finally {
      root.SatRouter.setBusy('lists', false);
      if (ab) ab.setLabel(lastMissed ? '再次' + missedLabel(cur()) : missedLabel(cur()));
    }
  }
  function registerMissedScan() {
    root.SatRouter.register({
      id: 'lists.missedScan',
      match: (u) => R.STORAGE.test(u.pathname),
      enabled: (s) => isOn(s, 'featureMissedScanCheck'),
      enter(ctx) {
        let ab = null;
        const run = guarded(() => runMissedScan(ctx, ab));
        // 原插件的外觀：橘底白字，非盤點日半透明（仍可按，可以自己選基準日）
        ab = actionButton(ctx, {
          id: 'sat-missed-scan',
          label: missedLabel(ctx.settings),
          title: '幫你檢查所有可能漏刷的包裹資料並顯示，過程需一定時間請勿操作',
          style: 'color:#fff;background:#e79b0a;border-color:#e79b0a',
          scope: 'storage',
          when: onTab('overview'),
          onClick: (b) => run(b),
          order: 40,
        });
        const emphasize = () => {
          const today = L.isInventoryDay(Date.now(), ctx.settings.missedScanWeekday);
          [ab.btn, ab.current()].forEach((b) => b && b.style && (b.style.opacity = today ? '' : '0.5'));
          if (ab.btn) ab.btn.dataset.satToday = today ? '1' : '0';
          return today;
        };
        const hint = async () => {
          if (!emphasize()) return;
          const d = L.ymd(Date.now());
          if ((await localGet('missedScanHintDate')) === d || !ctx.alive) return;
          await localSet({ missedScanHintDate: d });
          toast('今天是盤點日，盤點完可按「檢查漏刷包裹」', 'info', 5000);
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
            b.style.opacity = today ? '' : '0.5';
            b.dataset.satToday = today ? '1' : '0';
            if (!b.disabled) b.textContent = missedLabel(ctx.settings);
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
  // 本分頁印過貼紙的櫃位（只存櫃位編號，不含包裹資料）
  const printedLabels = new Set();
  const LABEL_BG = '#e46729';
  const LABEL_REPRINT_BG = '#3274f7';
  const LABEL_LOOK = {
    title: '將此櫃位的貼紙全部列印',
    label: (info) => (printedLabels.has(info.storageId) ? '重印' : '全印'),
    style: (info) => 'margin-left:8px;padding:4px 10px;border:0;border-radius:4px;color:#fff;cursor:pointer;font-size:13px;background:' + (printedLabels.has(info.storageId) ? LABEL_REPRINT_BG : LABEL_BG),
  };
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
        title: '禁止大量列印，請依角鋼為主',
        width: '480px',
        body: ['貼紙不可黏貼於 WH（特選商品）上，是否已了解？', '確定要列印 ' + storageId + ' 共 ' + n + ' 張貼紙嗎？', printOptions('label100')],
        buttons: [
          { label: '我同意', value: true, primary: true, id: 'sat-sublabel-confirm' },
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
        printedLabels.add(storageId);
        Array.from(doc.querySelectorAll('.sat-sub-label')).forEach((b) => {
          if (b.dataset.satStorage === storageId) {
            b.textContent = '重印';
            b.style.background = LABEL_REPRINT_BG;
          }
        });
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
        const ensure = () => ensureRowLinks('sat-sub-label', '全印', (a, info) => run(a, info), LABEL_LOOK);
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
        actionButton(ctx, { id: 'sat-sub-label-all', label: '本櫃全部貼紙', title: '將此櫃位的貼紙全部列印', scope: 'view', onClick: (b) => run(b), order: 20 });
      },
    });
  }

  // ==================================================================
  // LI6 盤點資訊卡
  // ==================================================================
  // 原插件的「盤點資訊」卡：跟 SPX 原生資訊卡同樣式，放在 .info-grid-cards 第 4 欄
  const OV_GROUPS = [
    { title: '取件', keys: ['ready_for_collection_count', 'collection_failed_count'] },
    { title: '賣家取件包裹', keys: ['return_ready_for_collection_count', 'return_collection_failed_count'] },
  ];
  function buildCard() {
    const card = mk('div', 'sat-overview-card');
    card.id = 'sat-overview-card';
    card.style.cssText = 'box-sizing:border-box;width:100%;display:flex;flex-direction:column;align-items:flex-start;align-self:stretch;border-radius:4px;border:1px solid #ecf0f4;background:#fff;color:#303844;font:14px/16px var(--sat-font,sans-serif)';
    const wrap = mk('div', 'sat-overview-card__wrap');
    wrap.style.cssText = 'box-sizing:border-box;display:flex;padding:16px;flex-direction:column;align-items:flex-start;gap:16px;align-self:stretch';
    const head = mk('div', 'sat-overview-card__head');
    head.style.cssText = 'display:flex;padding-bottom:16px;flex-direction:column;align-items:flex-start;gap:8px;align-self:stretch;border-bottom:1px solid #ecf0f4';
    const titleRow = mk('div');
    titleRow.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;align-self:stretch;gap:8px';
    const title = mk('span', 'sat-overview-card__title', '盤點資訊');
    title.style.cssText = 'font-size:14px;font-weight:500;line-height:16px';
    const upd = mk('span', 'sat-overview-card__updated', '');
    upd.style.cssText = 'font-size:12px;color:#959ba4';
    titleRow.appendChild(title);
    titleRow.appendChild(upd);
    const totalRow = mk('div');
    totalRow.style.cssText = 'display:flex;align-items:baseline;gap:4px';
    const totalLabel = mk('span', null, '包裹在店數');
    totalLabel.style.cssText = 'color:#959ba4;font-size:14px;line-height:16px';
    const total = mk('span', 'sat-overview-card__total', '—');
    total.style.cssText = 'color:#ee4d2d;font-size:22px;font-weight:500;line-height:24px';
    totalRow.appendChild(totalLabel);
    totalRow.appendChild(total);
    head.appendChild(titleRow);
    head.appendChild(totalRow);
    const items = mk('div', 'sat-overview-card__items');
    items.style.cssText = 'display:flex;flex-direction:column;gap:16px;align-self:stretch';
    const err = mk('div', 'sat-overview-card__error', '');
    err.style.cssText = 'color:#b91c1c;font-size:13px;line-height:18px';
    err.hidden = true;
    wrap.appendChild(head);
    wrap.appendChild(items);
    wrap.appendChild(err);
    card.appendChild(wrap);
    return {
      card,
      render(data) {
        const sum = L.overviewSummary(data);
        total.textContent = sum.totalDisplay;
        const byKey = {};
        sum.items.forEach((it) => (byKey[it.key] = it));
        items.textContent = '';
        OV_GROUPS.forEach((g, gi) => {
          const list = mk('div', 'sat-overview-card__group');
          list.style.cssText = 'display:flex;flex-direction:column;align-items:flex-start;align-self:stretch';
          const gt = mk('span', 'sat-overview-card__group-title', g.title);
          gt.style.cssText = 'display:block;margin-bottom:16px;font-size:14px;font-weight:500';
          list.appendChild(gt);
          g.keys.forEach((k) => {
            const it = byKey[k];
            if (!it) return;
            const row = mk('div', 'sat-overview-card__item' + (it.red ? ' sat-overview-card__item--red' : ''));
            row.dataset.key = it.key;
            row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;align-self:stretch;margin-bottom:16px';
            const lab = mk('span', 'sat-overview-card__label', it.label);
            lab.style.color = '#959ba4';
            const val = mk('span', 'sat-overview-card__value', it.display);
            val.style.cssText = 'font-size:14px;font-weight:500;line-height:16px' + (it.red && it.value ? ';color:#ee4d2d' : '');
            row.appendChild(lab);
            row.appendChild(val);
            list.appendChild(row);
          });
          items.appendChild(list);
          if (gi < OV_GROUPS.length - 1) {
            const hr = mk('div', 'sat-overview-card__line');
            hr.style.cssText = 'width:100%;height:1px;margin-top:-8px;background:#ecf0f4';
            items.appendChild(hr);
          }
        });
        upd.textContent = '更新於 ' + L.hms(Date.now()).slice(0, 5);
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
  // SPX 原生資訊卡裡「逾期未取待退回包裹」「賣家取件失敗」那兩列加淡紅底（原插件的提示）；離開時還原
  const OV_HL_RE = /逾期未取待退回包裹|賣家取件失敗/;
  function highlightNativeMetrics(marked) {
    Array.from(doc.querySelectorAll('.metrics-list > div, .metrics-list > .metrics-item')).forEach((el) => {
      if (marked.has(el) || el.closest('#sat-overview-card')) return;
      if (!OV_HL_RE.test(txt(el))) return;
      marked.set(el, { bg: el.style.background, br: el.style.borderRadius });
      el.style.background = '#ffedea';
      el.style.borderRadius = '5px';
    });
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
        const marked = new Map();
        let grid = null;
        let gridOrig = null;
        const place = () => {
          highlightNativeMetrics(marked);
          const cards = doc.querySelector('.info-grid-cards');
          if (cards) {
            if (grid !== cards) {
              if (grid) grid.style.gridTemplateColumns = gridOrig;
              grid = cards;
              gridOrig = cards.style.gridTemplateColumns;
              cards.style.gridTemplateColumns = 'repeat(4, 1fr)';
            }
            ui.card.style.margin = '0';
            if (ui.card.parentNode !== cards || cards.lastElementChild !== ui.card) cards.appendChild(ui.card);
            return;
          }
          const host = doc.querySelector('.point-overview');
          if (!host) return;
          ui.card.style.margin = '0 0 12px 0';
          if (ui.card.parentNode === host && host.firstElementChild === ui.card) return;
          host.insertBefore(ui.card, host.firstElementChild);
        };
        place();
        ctx.onDom(place);
        ctx.cleanup(() => {
          if (grid) grid.style.gridTemplateColumns = gridOrig;
          marked.forEach((v, el) => {
            el.style.background = v.bg;
            el.style.borderRadius = v.br;
          });
          marked.clear();
        });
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

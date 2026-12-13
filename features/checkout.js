/*
 * features/checkout.js — 結帳／叫號（CO1～CO10）。只在頂層做 SatRouter.register，所有判斷交給 SatCheckoutLogic。
 *
 * 模組（id → 路由／開關）：
 *   checkout.data         QUEUE、SCAN_OLD、SCAN_NEW、CO_DETAIL、DROPOFF；任一結帳功能開著   API 觀察（佇列、任務、完成訊號、上膛）
 *   checkout.queue        QUEUE；featureQueueingEnabled                                       叫號狀態機（CO1）
 *   checkout.cancelExec   QUEUE；featureQueueingCancelHelper                                  取消報到的佇列端（CO2）
 *   checkout.cancelBtn    SCAN_OLD／SCAN_NEW／DROPOFF＋from_queueing_task；featureQueueingCancelHelper   取消報到鈕（CO2）
 *   checkout.auto         SCAN_OLD／SCAN_NEW；featureCheckoutEnabled（checkoutMode）           結帳模式＋收款視窗（CO3）
 *   checkout.hotkeys      SCAN_OLD／SCAN_NEW；featureCheckoutHotkeys                           數字鍵盤＋清除全部（CO4）
 *   checkout.ime          SCAN_OLD／SCAN_NEW；featureCheckoutImeWarn                           中文輸入法警告（CO5）
 *   checkout.largeFont    SCAN_OLD／SCAN_NEW；featureCheckoutLargeFont                         放大＋電話只顯示末三碼（CO7）
 *   checkout.queueLast3   QUEUE；featureQueueLast3                                             佇列末三碼放大（CO8）
 *   checkout.packageAge   SCAN_OLD／SCAN_NEW／CO_DETAIL；featurePackageAgeEnabled              包裹日期（CO9）
 *   checkout.receipt      CO_DETAIL；featureCheckoutReceipt                                    收據快捷列印（CO10）
 * 播報句（CO6）不是路由模組：content.js 呼叫 SatCheckout.buildCallScriptItem()。
 *
 * ── 對外 API（globalThis.SatCheckout）────────────────────────────
 * buildCallScriptItem({peek}?) → {text, key, owner:'checkout', lastThree, replacesLastThree} | null
 *     只在 SCAN_OLD／SCAN_NEW、featureTTSCallScriptEnabled 開著時有值；每個任務只回傳一次（peek:true 不記錄）。
 *     驗證狀態還是 unknown 時，前 2 秒回 null（下一輪再問）。replacesLastThree 為 true 時，content.js 不要再排單獨的「末三碼」。
 *     開著「請出示證件並簽名」（featureTTSIdSignEnabled＋featureTTSLocationEnabled）時，句子不再提證件，避免唸兩次。
 * markCallScriptSpoken(key) / resetCallScript()
 * state() → 除錯用快照（不含個資）
 *
 * 寫入 SPX 的方式只有「按 SPX 自己的按鈕」：Start Outbound、Cancel（確認框由店員按）、Next、Complete、Remove、Print Receipt。
 * 擴充自己不發任何 POST；唯一的 GET 是包裹日期的 outbound_task/order/list（SatApi 白名單）。
 * 自建元素一律 sat- 前綴，文字一律 textContent。sessionStorage：sat.queue、sat.cancel（不含姓名、完整電話）。
 */
(function (root) {
  'use strict';
  const R = root.SatRouter;
  const L = root.SatCheckoutLogic;
  if (!R || !L || !root.document) return;
  const doc = root.document;

  // ---------- 小工具 ----------
  const hooks = {
    now: () => Date.now(),
    // 整頁換頁的唯一出口（測試可以替換）
    assign: (url) => root.location.assign(url),
    // 倒數一格的毫秒數（正式環境 1 秒；測試可以調快）
    tickMs: 1000,
  };
  const now = () => hooks.now();
  const isOn = (s, k) => !!(s && root.SatSettings && root.SatSettings.isOn(s, k));
  const Dom = () => root.SatDom;
  const text = (el) => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
  const visible = (el) => {
    if (!el) return false;
    if (Dom()) return Dom().isVisible(el);
    return !!(el.isConnected && el.getClientRects && el.getClientRects().length);
  };
  const modalOpen = () => (Dom() ? Dom().visibleModal() : null);
  const toast = (msg, type, ms) => root.SatToast && root.SatToast.show(msg, type || 'info', { ms: ms || 3000 });
  const reader = () => root.SpxCheckoutReader || null;
  const route = () => L.routeId(root.location.pathname);
  const isScan = (r) => r === 'SCAN_OLD' || r === 'SCAN_NEW';
  const hasQueueFlag = (url) => {
    try {
      return new URL(String(url || root.location.href)).searchParams.has('from_queueing_task');
    } catch (_) {
      return false;
    }
  };
  function isDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return true;
    return /(^|\s)(is-)?disabled(\s|$)|[-_]disabled(\s|$)/.test(String(btn.className || ''));
  }
  const QUEUE_PATH = '/queueing-management/queueing-task';
  const P = {
    QUEUE_LIST: '/sp-api/point/queue/task/list',
    CALL: '/sp-api/point/queue/task/call',
    CANCEL: '/sp-api/point/queue/task/cancel',
    DETAIL_V2: '/sp-api/point/collection/outbound_task/detail/v2',
    ORDER_LIST: '/sp-api/point/collection/outbound_task/order/list',
    SCAN: '/sp-api/point/collection/outbound_task/scan',
    REMOVE: '/sp-api/point/collection/outbound_task/remove',
    REMOVE_ROS: '/sp-api/point/collection/outbound_task/remove_for_ros',
    CREATE: '/sp-api/point/collection/outbound_task/create_and_outbounding',
    RECEIPT: '/sp-api/point/collection/outbound_task/receipt/print',
  };
  const ok = (evt) => evt && evt.phase === 'end' && evt.retcode === 0;
  const fromSpx = (evt) => evt && (evt.source === 'xhr' || evt.source === 'fetch');

  // ---------- sessionStorage ----------
  function readJSON(key) {
    try {
      return JSON.parse(root.sessionStorage.getItem(key) || 'null');
    } catch (_) {
      return null;
    }
  }
  function writeJSON(key, v) {
    try {
      if (v === null || v === undefined) root.sessionStorage.removeItem(key);
      else root.sessionStorage.setItem(key, JSON.stringify(v));
    } catch (_) {
      /* 無痕或配額：忽略 */
    }
  }
  const Q = {
    get: () => readJSON('sat.queue') || {},
    set: (s) => writeJSON('sat.queue', s),
    update(fn) {
      const s = fn(Q.get());
      Q.set(s);
      return s;
    },
  };
  const Cancel = {
    get: () => readJSON('sat.cancel'),
    set: (c) => writeJSON('sat.cancel', c),
    clear: () => writeJSON('sat.cancel', null),
  };

  // ---------- 本頁記憶體（不寫進 storage） ----------
  const store = {
    queueList: null, // {tab, list:[{id,queue_num,queue_task_status,task_type,task_id,phone_last3,name_hash}], total, at}
    task: newTask(''),
    orders: new Map(), // normId(outbound_task_id) → {rows, at}
  };
  function newTask(key) {
    return { key, queuingNum: '', hasVerified: null, backgroundPaying: false, scanned: 0, createdId: '', lastScanAt: 0 };
  }
  function taskKeyOf(r) {
    return r.route ? r.route + ':' + L.normId(r.taskId || (r.create ? 'create' : '')) : '';
  }
  function currentTaskId() {
    const r = route();
    return r.taskId || store.task.createdId || '';
  }

  // 模組之間的小型事件匯流排（同一個檔案內）
  const bus = new Map();
  function on(type, fn) {
    if (!bus.has(type)) bus.set(type, new Set());
    bus.get(type).add(fn);
    return () => bus.get(type) && bus.get(type).delete(fn);
  }
  function fire(type, payload) {
    const set = bus.get(type);
    if (set) Array.from(set).forEach((fn) => {
      try {
        fn(payload);
      } catch (e) {
        if (root.console) root.console.warn('[SatCheckout] ' + type, e);
      }
    });
  }

  // ---------- 表格工具（佇列／刷件頁） ----------
  const ROW_SEL = '.ssc-table-body tr, .ssc-table-row-normal, [class*="table-row"]';
  const CELL_SEL = 'td, [class*="table-cell"]';
  const inFixed = (el, stop) => {
    for (let n = el.parentElement; n && n !== stop; n = n.parentElement) if (/fixed/.test(String(n.className || ''))) return true;
    return false;
  };
  function leafRows(scope, sel) {
    const all = Array.from(scope.querySelectorAll(sel || ROW_SEL)).filter((r) => r.querySelector(CELL_SEL));
    return all.filter((r) => !all.some((o) => o !== r && r.contains(o)));
  }
  function cellsOf(row) {
    return Array.from(row.querySelectorAll(CELL_SEL)).filter((c) => !Array.from(row.querySelectorAll(CELL_SEL)).some((o) => o !== c && c.contains(o)));
  }
  const sameNum = (a, b) => {
    const x = L.normId(a);
    const y = L.normId(b);
    if (!x || !y) return false;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) === Number(y);
    return x === y;
  };
  // 佇列表格：回傳 {main:[row], fixed:[[row]]}；main 是不在固定欄複製表裡的列
  function queueTable() {
    const scope = doc.querySelector('.content-container') || doc.body;
    if (!scope) return { main: [], fixed: [], scope: null };
    const rows = leafRows(scope);
    const main = rows.filter((r) => !inFixed(r, scope));
    const groups = new Map();
    rows.filter((r) => inFixed(r, scope)).forEach((r) => {
      let n = r.parentElement;
      while (n && n !== scope && !/fixed/.test(String(n.className || ''))) n = n.parentElement;
      if (!groups.has(n)) groups.set(n, []);
      groups.get(n).push(r);
    });
    return { main, fixed: Array.from(groups.values()), scope };
  }
  function rowIndexByQueueNum(main, queueNum) {
    return main.findIndex((r) => {
      const c = cellsOf(r)[0];
      return c && sameNum(text(c), queueNum);
    });
  }
  const CANCEL_RE = /Cancel|取消/i;
  function visibleButtons(row) {
    return Array.from(row.querySelectorAll('.ssc-btn-type-text, button')).filter((b) => visible(b));
  }
  function pickButton(row, kind) {
    const btns = visibleButtons(row);
    if (kind === 'cancel') return btns.find((b) => CANCEL_RE.test(text(b))) || null;
    return btns.find((b) => b.matches('.ssc-btn-type-text') && !CANCEL_RE.test(text(b))) || null;
  }
  // 依報到號找出那一列的按鈕；固定欄複製表時改到同一個 index 的可見列找（LC-C1）
  function findQueueButton(queueNum, kind) {
    const t = queueTable();
    const i = rowIndexByQueueNum(t.main, queueNum);
    if (i < 0) return null;
    const own = pickButton(t.main[i], kind);
    if (own) return own;
    for (const g of t.fixed) {
      if (g[i]) {
        const b = pickButton(g[i], kind);
        if (b) return b;
      }
    }
    return null;
  }

  // ---------- 刷件頁轉接器 ----------
  const OldPage = {
    next() {
      const els = Array.from(doc.querySelectorAll('.task-operation')).filter(visible);
      return els.find((e) => /^(Next|下一步)$/i.test(text(e))) || els.find((e) => !/Collect|收款|Receipt|收據|列印/i.test(text(e))) || null;
    },
    rows(sel) {
      const box = doc.querySelector(sel);
      if (!box) return null;
      return leafRows(box, 'tbody tr, .ssc-table-row, [class*="table-row"]').filter((r) => !inFixed(r, box) && !/empty/i.test(String(r.className || '')) && !r.querySelector('[class*="empty"]') && visible(r));
    },
    pending() {
      const r = OldPage.rows('.bottom-left');
      return r ? r.length : null;
    },
    outRows() {
      return OldPage.rows('.bottom-right') || [];
    },
    scanned() {
      return OldPage.outRows().length;
    },
  };
  const NewPage = {
    // C10：Next 鈕在 index_actions__ 區塊裡，而且同一區塊含 index_paymentInfoContainer
    next() {
      for (const box of doc.querySelectorAll('[class*="index_actions__"]')) {
        if (!box.querySelector('[class*="index_paymentInfoContainer"]')) continue;
        const b = Array.from(box.querySelectorAll('button')).find((x) => /^(Next|下一步)$/i.test(text(x)) && visible(x));
        if (b) return b;
      }
      return null;
    },
    pending: () => null, // 新版待取件數的 DOM 沒驗證過（LC-C5）
    outRows: () => [],
    scanned: () => store.task.scanned,
  };
  const pageFor = (r) => (r === 'SCAN_NEW' ? NewPage : OldPage);
  function outCount() {
    const r = route().route;
    return r === 'SCAN_OLD' ? OldPage.outRows().length : 0;
  }

  // ---------- 共用工具列 #sat-checkout-bar ----------
  function bar() {
    let b = doc.getElementById('sat-checkout-bar');
    if (!b) {
      b = doc.createElement('div');
      b.id = 'sat-checkout-bar';
      b.className = 'sat-toolbar sat-checkout-bar';
      b.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9000;display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;background:rgba(255,255,255,.92);padding:6px 8px;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.2);';
      (doc.body || doc.documentElement).appendChild(b);
    }
    return b;
  }
  function barButton(id, label, onClick, order) {
    const b = bar();
    let btn = doc.getElementById(id);
    if (!btn) {
      btn = doc.createElement('button');
      btn.type = 'button';
      btn.id = id;
      btn.className = 'sat-btn';
      btn.dataset.order = String(order || 0);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!btn.disabled && typeof btn.__satClick === 'function') btn.__satClick(e);
      });
      const items = Array.from(b.children).concat(btn).sort((x, y) => Number(x.dataset.order) - Number(y.dataset.order));
      items.forEach((c) => b.appendChild(c));
    }
    btn.textContent = label;
    btn.__satClick = onClick;
    return btn;
  }
  function removeBarButton(id) {
    const btn = doc.getElementById(id);
    if (btn) btn.remove();
    const b = doc.getElementById('sat-checkout-bar');
    if (b && !b.children.length) b.remove();
  }
  function injectStyle(id, css) {
    let s = doc.getElementById(id);
    if (!s) {
      s = doc.createElement('style');
      s.id = id;
      s.textContent = css;
      (doc.head || doc.documentElement).appendChild(s);
    }
    return s;
  }

  // =====================================================================
  // checkout.data：API 觀察（所有結帳模組共用的資料，以及叫號上膛）
  // =====================================================================
  const DATA_FEATURES = ['featureQueueingEnabled', 'featureQueueingCancelHelper', 'featureQueueLast3', 'featureTTSCallScriptEnabled', 'featureCheckoutEnabled', 'featureCheckoutHotkeys', 'featurePackageAgeEnabled'];
  const callReq = new Map(); // bridge evt.id → queue_task_id（start／end 用 id 配對）
  let detailToastArm = 0;

  function onQueueList(evt) {
    if (!ok(evt) || !evt.data) return;
    const q = evt.query || {};
    store.queueList = {
      tab: q.queue_task_tab_type === undefined ? '' : String(q.queue_task_tab_type),
      list: Array.isArray(evt.data.list) ? evt.data.list : [],
      total: Number(evt.data.total) || 0,
      at: now(),
    };
    fire('queue-list', store.queueList);
  }
  function onCall(evt) {
    if (evt.phase === 'start') {
      if (evt.req && evt.req.queue_task_id !== undefined) callReq.set(evt.id, evt.req.queue_task_id);
      return;
    }
    if (evt.phase !== 'end') return;
    const qid = callReq.get(evt.id);
    callReq.delete(evt.id);
    if (evt.retcode !== 0) {
      queueUi.callInFlightUntil = 0; // 叫號失敗：解除封鎖，下一輪可以再判斷
      return;
    }
    // 叫號成功：SPX 馬上會跳頁；再給一段寬限，期間不再自動叫下一位
    if (queueUi.callInFlightUntil) queueUi.callInFlightUntil = now() + CALL_GRACE_MS;
    const list = (store.queueList && store.queueList.list) || [];
    const row = list.find((r) => qid !== undefined && L.normId(r.id) === L.normId(qid)) || null;
    const qn = evt.data && evt.data.queue_num !== undefined ? evt.data.queue_num : row && row.queue_num;
    // 任何叫號（含店員手動）都記成「上一位」（去重用）
    Q.update((s) =>
      Object.assign(s, {
        lastCalled: { queue_num: qn, name_hash: row ? row.name_hash || '' : '', phone_last3: row ? row.phone_last3 || '' : '', at: now() },
        lastCallTask: { queue_task_id: qid === undefined ? '' : qid, queue_num: qn, task_id: row ? row.task_id : null, at: now() },
      })
    );
    fire('queue-call', { queue_task_id: qid, queue_num: qn });
  }
  function onComplete(evt, ctx) {
    if (!ok(evt) || !fromSpx(evt)) return;
    if (!isOn(ctx.settings, 'featureQueueingAfterCheckoutOnly')) return;
    Q.update((s) => L.arm(s, now()));
  }
  function onDropoffComplete(evt, ctx) {
    if (!ok(evt) || !fromSpx(evt)) return;
    if (!isOn(ctx.settings, 'featureQueueingAfterCheckoutOnly')) return;
    if (L.ignoreDropoffComplete(Q.get(), now())) return; // C2：剛按 Start Drop-off 時 SPX 會關掉別櫃的寄件任務
    Q.update((s) => L.arm(s, now()));
  }
  function onTaskRoute(ctx) {
    const r = route();
    const key = taskKeyOf(r);
    if (key !== store.task.key) {
      const prev = store.task;
      store.task = newTask(key);
      // 建立頁拿到 id 後換到 start-outbound/<id>：延續同一個任務
      if (prev.createdId && L.normId(prev.createdId) === L.normId(r.taskId)) {
        Object.assign(store.task, prev, { key });
      }
    }
    // C-M1：結帳完成後落在 DETAIL、而且網址沒有 from_queueing_task → 提醒回佇列
    if (r.route === 'CO_DETAIL' && !hasQueueFlag() && isOn(ctx.settings, 'featureQueueingAfterCheckoutOnly')) {
      const st = Q.get();
      if (L.queuePhase(st, now(), { afterCheckoutOnly: true }) === 'ARMED' && detailToastArm !== st.armedAt) {
        detailToastArm = st.armedAt;
        toast('列印收據後請回佇列');
      }
    }
  }
  // QUEUE：店員按寄件列的 Start Drop-off → 記下時間（之後 5 秒的 receive_task/complete 不算上膛）
  function watchDropoffClick(e) {
    if (route().route !== 'QUEUE') return;
    const btn = e.target && e.target.closest && e.target.closest('.ssc-btn-type-text, button');
    if (!btn || CANCEL_RE.test(text(btn))) return;
    const row = btn.closest(ROW_SEL);
    if (!row) return;
    const t = queueTable();
    let i = t.main.indexOf(row);
    if (i < 0) t.fixed.forEach((g) => (i = i >= 0 ? i : g.indexOf(row)));
    const first = i >= 0 && t.main[i] ? cellsOf(t.main[i])[0] : null;
    const list = (store.queueList && store.queueList.list) || [];
    const hit = first ? list.find((r) => sameNum(r.queue_num, text(first))) : null;
    if (hit && Number(hit.task_type) !== 2) Q.update((s) => Object.assign(s, { dropoffStartAt: now() }));
  }

  R.register({
    id: 'checkout.data',
    match: (url) => !!L.routeId(url.pathname).route,
    enabled: (s) => DATA_FEATURES.some((k) => isOn(s, k)),
    enter(ctx) {
      onTaskRoute(ctx);
      ctx.onApi(P.QUEUE_LIST, onQueueList);
      ctx.onApi(P.CALL, onCall);
      ctx.onApi(P.CANCEL, (evt) => fire(evt.phase === 'start' ? 'queue-cancel-start' : 'queue-cancel', evt));
      L.COMPLETE_PATHS.forEach((p) => ctx.onApi(p, (evt) => onComplete(evt, ctx)));
      ctx.onApi(L.DROPOFF_COMPLETE_PATH, (evt) => onDropoffComplete(evt, ctx));
      ctx.onApi(P.RECEIPT, (evt) => {
        if (ok(evt) && fromSpx(evt) && route().route === 'CO_DETAIL') Q.update((s) => L.extendArm(s, now()));
      });
      ctx.onApi(P.DETAIL_V2, (evt) => {
        if (!ok(evt) || !evt.data) return;
        const d = evt.data;
        if (d.queuing_num !== undefined && d.queuing_num !== null) store.task.queuingNum = String(d.queuing_num);
        if (d.has_verified !== undefined) store.task.hasVerified = !!d.has_verified;
        store.task.backgroundPaying = !!(d.payment_info && d.payment_info.background_paying);
        fire('task');
      });
      ctx.onApi(P.ORDER_LIST, (evt) => {
        if (!ok(evt)) return;
        const q = evt.query || {};
        const d = evt.data;
        const rows = Array.isArray(d) ? d : d && Array.isArray(d.list) ? d.list : [];
        if (q.outbound_task_id !== undefined) store.orders.set(L.normId(q.outbound_task_id), { rows, at: now() });
      });
      ctx.onApi(P.SCAN, (evt) => {
        if (!ok(evt)) return;
        store.task.scanned++;
        store.task.lastScanAt = now();
        fire('scan');
      });
      ctx.onApi(P.CREATE, (evt) => {
        if (!ok(evt)) return;
        if (evt.data && evt.data.outbound_task_id !== undefined) store.task.createdId = String(evt.data.outbound_task_id);
        store.task.scanned++;
        store.task.lastScanAt = now();
        fire('scan');
        fire('task');
      });
      [P.REMOVE, P.REMOVE_ROS].forEach((p) =>
        ctx.onApi(p, (evt) => {
          if (!ok(evt)) return;
          store.task.scanned = Math.max(0, store.task.scanned - 1);
          fire('remove-ok', evt);
        })
      );
      ctx.on(doc, 'click', watchDropoffClick, true);
    },
    onRoute(url, ctx) {
      onTaskRoute(ctx);
    },
  });

  // =====================================================================
  // checkout.queue：叫號狀態機（CO1）
  // =====================================================================
  // callInFlightUntil：自動按下 Start Outbound 之後，到離開佇列頁（或 queue/task/call 回應＋寬限）之前不再自動叫號，
  // 避免 SPX 自己輪詢的 list 在跳頁前回來時（剛叫的人已是 InProcess）又叫到下一位
  const CALL_INFLIGHT_MS = 10000;
  const CALL_GRACE_MS = 3000;
  const queueUi = { guard: null, holdUntil: 0, callInFlightUntil: 0, focusedKey: '', focusedAt: 0, dropoffWarned: '', enteredAt: 0 };
  function showGuard(ctx, left) {
    const scope = doc.querySelector('.content-container');
    let g = queueUi.guard;
    if (!g || !g.isConnected) {
      g = ctx.el(doc.createElement('div'));
      g.id = 'sat-queue-guard';
      g.className = 'sat-queue-guard';
      g.style.cssText = 'position:fixed;z-index:9000;background:rgba(255,255,255,.55);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;font:20px/1.4 "Microsoft JhengHei","PingFang TC",sans-serif;color:#b45309;cursor:not-allowed;';
      const msg = doc.createElement('div');
      msg.className = 'sat-queue-guard__text';
      const stop = doc.createElement('button');
      stop.type = 'button';
      stop.className = 'sat-btn sat-queue-guard__stop';
      stop.textContent = '停止（Esc）';
      stop.addEventListener('click', (e) => {
        e.stopPropagation();
        stopWindow(ctx, '已停止自動叫號');
      });
      g.appendChild(msg);
      g.appendChild(stop);
      // 遮罩攔下所有指標事件，避免店員在自動叫號的瞬間誤按
      ['pointerdown', 'mousedown', 'click'].forEach((t) =>
        g.addEventListener(t, (e) => {
          if (e.target !== stop) {
            e.preventDefault();
            e.stopPropagation();
          }
        })
      );
      (doc.body || doc.documentElement).appendChild(g);
      queueUi.guard = g;
    }
    const r = scope ? scope.getBoundingClientRect() : { left: 0, top: 0, width: root.innerWidth || 800, height: root.innerHeight || 600 };
    Object.assign(g.style, { left: r.left + 'px', top: r.top + 'px', width: Math.max(200, r.width) + 'px', height: Math.max(120, r.height) + 'px' });
    g.firstChild.textContent = left === null ? '叫號中…' : '自動叫號中…（' + left + ' 秒）';
  }
  function hideGuard(force) {
    if (!force && now() < queueUi.holdUntil) return;
    if (queueUi.guard) queueUi.guard.remove();
    queueUi.guard = null;
  }
  function stopWindow(ctx, msg) {
    const win = L.clampWindow(ctx.settings && ctx.settings.queueingWindowSec);
    Q.update((s) => L.pause(s, now(), win * 1000, 'user'));
    queueUi.holdUntil = 0;
    hideGuard(true);
    if (msg) toast(msg);
  }
  function queueBlocked() {
    if (doc.hidden) return true;
    if (modalOpen()) return true;
    if (root.SatUI && root.SatUI.isConfirmOpen()) return true;
    const ae = doc.activeElement;
    return !!(ae && ae.tagName === 'INPUT' && ae.closest && ae.closest('.tool-container'));
  }
  function queueTick(ctx) {
    const t = now();
    const s = ctx.settings;
    const afterOnly = isOn(s, 'featureQueueingAfterCheckoutOnly');
    let st = Q.get();
    if (Cancel.get()) return hideGuard(true); // 取消報到進行中：完全不叫號
    let phase = L.queuePhase(st, t, { afterCheckoutOnly: afterOnly });
    if (phase === 'ARMED') {
      // SPX 收到 complete 的回應後會先換頁，觀察橋接的完成事件可能晚一步才到：人已經在佇列頁，就從現在開時間窗
      st = L.arriveQueue(st, t, s.queueingWindowSec);
      Q.set(st);
      phase = L.queuePhase(st, t, { afterCheckoutOnly: afterOnly });
    }
    if (phase === 'PAUSED') return hideGuard(true);
    if (phase !== 'WINDOW' && phase !== 'ALWAYS') {
      if (st.windowEndsAt) Q.set(L.endWindow(st));
      return hideGuard(false);
    }
    if (phase === 'WINDOW') showGuard(ctx, L.windowLeftSec(st, t));
    if (t < queueUi.callInFlightUntil) return; // 剛自動叫過號，等 SPX 跳頁
    const ql = store.queueList;
    if (!ql) return;
    if (ql.at < queueUi.enteredAt) return; // 進佇列頁之前的舊資料不算
    if (queueBlocked()) return;
    const pick = L.pickNext(ql.list, st.lastCalled, { tab: ql.tab });
    if (pick.action === 'none') return;
    if (pick.action === 'duplicate') {
      if (!st.dupWarnedAt) {
        Q.set(Object.assign(st, { dupWarnedAt: t }));
        toast('叫號資訊重複（' + pick.row.queue_num + ' 號）', 'error');
      }
      return;
    }
    const btn = findQueueButton(pick.row.queue_num, 'start');
    if (!btn) return; // DOM 跟 API 還沒一致，下一輪再看
    if (pick.action === 'dropoff') {
      // C2：寄件列絕不自動點（Start Drop-off 可能關掉別櫃的寄件任務），只聚焦
      const k = L.normId(pick.row.queue_num) + '|' + (st.windowStartAt || 'always');
      if (queueUi.dropoffWarned !== k) {
        queueUi.dropoffWarned = k;
        if (Dom()) Dom().focus(btn);
        else btn.focus();
        toast('下一位是寄件，請手動按 Start Drop-off');
      }
      if (phase === 'WINDOW') Q.set(L.endWindow(st));
      return hideGuard(true);
    }
    // call
    if (isOn(s, 'featureQueueingAction')) {
      Q.set(Object.assign(L.endWindow(st), { lastCalled: { queue_num: pick.row.queue_num, name_hash: pick.row.name_hash || '', phone_last3: pick.row.phone_last3 || '', at: t } }));
      queueUi.holdUntil = t + 1500; // 點下去之後再擋 1.5 秒，等 SPX 跳頁
      queueUi.callInFlightUntil = t + CALL_INFLIGHT_MS;
      showGuard(ctx, null);
      ctx.timeout(() => hideGuard(true), 1600);
      btn.click();
    } else {
      // 只移焦點：不記成「上一位」（店員真的按了，觀察到 queue/task/call 才記）
      const k = L.normId(pick.row.queue_num);
      if (queueUi.focusedKey === k && t - queueUi.focusedAt < 10000) return;
      queueUi.focusedKey = k;
      queueUi.focusedAt = t;
      if (phase === 'WINDOW') Q.set(L.endWindow(st));
      hideGuard(true);
      if (Dom()) Dom().focus(btn);
      else btn.focus();
      if (root.SatUI) root.SatUI.focusRing(btn, 3000);
      toast('請按 Enter 叫 ' + pick.row.queue_num + ' 號');
    }
  }
  R.register({
    id: 'checkout.queue',
    match: (url) => L.routeId(url.pathname).route === 'QUEUE',
    enabled: (s) => isOn(s, 'featureQueueingEnabled'),
    enter(ctx) {
      if (isOn(ctx.settings, 'featureQueueingAfterCheckoutOnly')) {
        Q.update((s) => L.arriveQueue(s, now(), ctx.settings.queueingWindowSec)); // 時間窗從抵達佇列頁才開始算
      }
      queueUi.holdUntil = 0;
      queueUi.callInFlightUntil = 0;
      queueUi.enteredAt = now();
      ctx.interval(() => queueTick(ctx), 500);
      ctx.cleanup(on('queue-list', () => queueTick(ctx)));
      ctx.on(
        root,
        'keydown',
        (e) => {
          if (e.key === 'Escape' && queueUi.guard && queueUi.guard.isConnected) {
            e.preventDefault();
            e.stopPropagation();
            stopWindow(ctx, '已停止自動叫號');
          }
        },
        true
      );
      queueTick(ctx);
    },
    leave() {
      // 離開佇列頁就回到 IDLE（一次完成最多叫一位）
      Q.update((s) => (Cancel.get() ? s : L.endWindow(s)));
      queueUi.holdUntil = 0;
      queueUi.callInFlightUntil = 0;
      hideGuard(true);
    },
  });

  // =====================================================================
  // checkout.cancelBtn／checkout.cancelExec：取消報到小幫手（CO2）
  // =====================================================================
  let navMonitor = null;
  function failCancel(msg) {
    Cancel.clear();
    Q.update((s) => L.unpause(s));
    if (navMonitor) {
      clearInterval(navMonitor);
      navMonitor = null;
    }
    if (msg) toast(msg, 'error');
  }
  // C4：先用 SPA 換頁；SPX 的離頁確認出現時等店員處理；完全沒對話框、1 秒後路由還沒變才整頁換頁
  function navigateToQueue(startedAt, anchor) {
    const t0 = now();
    let sawDialog = false;
    let goneAt = 0;
    try {
      root.history.pushState({}, '', QUEUE_PATH);
      root.dispatchEvent(new root.PopStateEvent('popstate', { state: {} }));
    } catch (_) {
      /* 交給下面的備援 */
    }
    if (navMonitor) clearInterval(navMonitor);
    navMonitor = setInterval(() => {
      const c = Cancel.get();
      const stop = () => {
        clearInterval(navMonitor);
        navMonitor = null;
      };
      if (!c || c.startedAt !== startedAt) return stop();
      const onQueue = route().route === 'QUEUE';
      const arrived = onQueue && (!anchor || !anchor.isConnected);
      if (now() > c.expiresAt) {
        stop();
        if (!arrived) failCancel('取消報到逾時，請手動確認');
        return;
      }
      if (modalOpen()) {
        sawDialog = true;
        goneAt = 0;
        return;
      }
      if (arrived) return stop(); // 佇列端（checkout.cancelExec）接手
      if (sawDialog) {
        if (!goneAt) goneAt = now();
        if (now() - goneAt > 400 && !onQueue) {
          stop();
          failCancel('已留在本頁，取消報到已中止');
        }
        return;
      }
      if (now() - t0 >= 1000) {
        stop();
        hooks.assign(QUEUE_PATH);
      }
    }, 100);
  }
  function cancelContext() {
    const r = route();
    const st = Q.get();
    const lct = st.lastCallTask && now() - (st.lastCallTask.at || 0) < 3 * 3600 * 1000 ? st.lastCallTask : null;
    if (r.create) {
      // C-M3：建立頁還沒有 task_id，用報到號＋本分頁記下的 queue_task_id；沒有就不顯示
      if (!lct || lct.queue_task_id === '' || lct.queue_task_id === undefined) return null;
      return { task_id: '', queue_num: lct.queue_num, queue_task_id: lct.queue_task_id };
    }
    if (!r.taskId) return null;
    const qn = store.task.queuingNum || (reader() && reader().readQueueNumber ? reader().readQueueNumber(doc) : '') || (lct && L.normId(lct.task_id) === L.normId(r.taskId) ? lct.queue_num : '');
    return { task_id: r.taskId, queue_num: qn, queue_task_id: lct && L.normId(lct.task_id) === L.normId(r.taskId) ? lct.queue_task_id : '' };
  }
  function startCancel() {
    if (outCount() > 0 || store.task.scanned > 0) {
      toast('請先移除已刷包裹（可用「清除全部」）再取消報到', 'error');
      return;
    }
    const info = cancelContext();
    if (!info) return toast('找不到這位客人的報到資料，請手動到佇列取消', 'error');
    const t = now();
    const c = Object.assign(info, { startedAt: t, expiresAt: t + L.CANCEL_TTL_MS });
    Cancel.set(c);
    Q.update((s) => L.pause(s, t, L.CANCEL_TTL_MS, 'cancel'));
    const r = route();
    const anchor = (isScan(r.route) ? pageFor(r.route).next() : null) || doc.querySelector('.bottom-right, .content-container, [class*="index_actions"], .ssc-table');
    navigateToQueue(t, anchor);
  }
  R.register({
    id: 'checkout.cancelBtn',
    match: (url) => {
      const r = L.routeId(url.pathname).route;
      return (isScan(r) || r === 'DROPOFF') && url.searchParams.has('from_queueing_task');
    },
    enabled: (s) => isOn(s, 'featureQueueingCancelHelper'),
    enter(ctx) {
      syncCancelBtn();
      ctx.cleanup(on('task', syncCancelBtn));
      ctx.cleanup(() => removeBarButton('sat-cancel-checkin'));
    },
    onRoute() {
      syncCancelBtn();
    },
  });
  function syncCancelBtn() {
    if (cancelContext()) barButton('sat-cancel-checkin', '取消報到', startCancel, 20);
    else removeBarButton('sat-cancel-checkin');
  }

  function cancelTick(ctx) {
    const c = Cancel.get();
    if (!c) return;
    const t = now();
    if (t > c.expiresAt) return failCancel('找不到報到或已取消，請手動確認');
    if (c.clickedAt) {
      // 已經按了 SPX 的 Cancel：確認框由店員按，我們只等結果
      const m = modalOpen();
      if (m) {
        if (!c.sawModal) Cancel.set(Object.assign(c, { sawModal: true, modalGoneAt: 0 }));
        else if (c.modalGoneAt) Cancel.set(Object.assign(c, { modalGoneAt: 0 }));
        return;
      }
      if (c.sawModal && !c.requested) {
        if (!c.modalGoneAt) return Cancel.set(Object.assign(c, { modalGoneAt: t }));
        if (t - c.modalGoneAt > 1500) failCancel('已取消操作，恢復叫號');
      }
      return;
    }
    const ql = store.queueList;
    if (!ql || ql.tab !== '1' || ql.at < c.startedAt) return; // C-M2：只在處理中分頁動作；要換頁之後的新資料
    if (queueBlocked()) return;
    const row = L.matchCancelRow(ql.list, { taskId: c.task_id, queueNum: c.queue_num, queueTaskId: c.queue_task_id });
    if (!row) {
      if (ql.total > ql.list.length) {
        failCancel(null);
        toast('請在佇列中手動找到 ' + (c.queue_num || '') + ' 號取消', 'error'); // C-M5：不翻頁
      } else {
        failCancel('找不到報到或已取消，請手動確認');
      }
      return;
    }
    const btn = findQueueButton(row.queue_num, 'cancel');
    if (!btn) return;
    Cancel.set(Object.assign(c, { clickedAt: t, queue_task_id: row.id, queue_num: row.queue_num }));
    btn.click(); // SPX 會跳自己的確認框，我們不代按
  }
  R.register({
    id: 'checkout.cancelExec',
    match: (url) => L.routeId(url.pathname).route === 'QUEUE',
    enabled: (s) => isOn(s, 'featureQueueingCancelHelper'),
    enter(ctx) {
      ctx.interval(() => cancelTick(ctx), 300);
      ctx.cleanup(on('queue-list', () => cancelTick(ctx)));
      ctx.cleanup(
        on('queue-cancel-start', (evt) => {
          const c = Cancel.get();
          if (c && evt.req && L.normId(evt.req.queue_task_id) === L.normId(c.queue_task_id)) Cancel.set(Object.assign(c, { requested: true }));
        })
      );
      ctx.cleanup(
        on('queue-cancel', (evt) => {
          const c = Cancel.get();
          if (!c || !c.clickedAt) return;
          if (!ok(evt)) return failCancel('取消報到失敗，請手動確認');
          Cancel.clear();
          toast('已取消 ' + (c.queue_num || '') + ' 號報到', 'success');
          const recall = isOn(ctx.settings, 'queueingRecallAfterCancel') && isOn(ctx.settings, 'featureQueueingEnabled');
          Q.update((s) => (recall ? L.openWindow(L.unpause(s), now(), ctx.settings.queueingWindowSec) : L.endWindow(L.unpause(s))));
        })
      );
      cancelTick(ctx);
    },
  });

  // =====================================================================
  // checkout.auto：結帳模式（CO3）＋收款視窗
  // =====================================================================
  function paymentModal() {
    return Array.from(doc.querySelectorAll('.ssc-dialog')).find((d) => visible(d) && d.querySelector('.total-collection-content')) || null;
  }
  function paymentAllowed() {
    return route().route === 'SCAN_OLD' || L.NEW_PAYMENT_VERIFIED;
  }
  function cashInputOf(modal) {
    const rd = reader();
    const item = rd && rd.findFieldByLabel ? rd.findFieldByLabel(modal, /實收|收取|cash received/i) : null;
    return item ? item.querySelector('input') : null;
  }
  function modalTotal(modal) {
    const el = modal.querySelector('.total-collection-content');
    return el ? L.parseAmount(text(el)) : null;
  }
  function badge(id, anchor, label) {
    let b = doc.getElementById(id);
    if (!b) {
      b = doc.createElement('span');
      b.id = id;
      b.className = 'sat-countdown';
      b.style.cssText = 'display:inline-block;margin-left:10px;padding:2px 8px;border-radius:10px;background:#fef3c7;color:#92400e;font:14px/1.6 sans-serif;vertical-align:middle;';
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(b, anchor.nextSibling);
      else (doc.body || doc.documentElement).appendChild(b);
    }
    b.textContent = label;
    return b;
  }
  R.register({
    id: 'checkout.auto',
    match: (url) => isScan(L.routeId(url.pathname).route),
    enabled: (s) => isOn(s, 'featureCheckoutEnabled'),
    enter(ctx) {
      const st = { stable: 0, acted: '', cd: null, pay: { modal: null, focused: false, cd: null, lastInputAt: 0, value: null } };
      const mode = () => (ctx.settings && ctx.settings.checkoutMode) || 'focus';
      const secs = () => L.clampCountdown(ctx.settings && ctx.settings.checkoutCountdownSec);
      function cancelCd(markActed) {
        if (!st.cd) return;
        clearInterval(st.cd.timer);
        if (st.cd.badge) st.cd.badge.remove();
        if (markActed) st.acted = st.cd.key; // 店員按鍵取消後，同一個狀態不再自動開始
        st.cd = null;
      }
      function cancelPayCd() {
        if (!st.pay.cd) return;
        clearInterval(st.pay.cd.timer);
        if (st.pay.cd.badge) st.pay.cd.badge.remove();
        st.pay.cd = null;
      }
      function snapshot() {
        const r = route();
        const page = pageFor(r.route);
        const btn = page.next();
        if (!btn) return null;
        const scanned = page.scanned();
        const args = { pending: page.pending(), scanned, nextDisabled: isDisabled(btn), modal: !!modalOpen() };
        const complete = r.route === 'SCAN_OLD' ? L.scanCompleteOld(args) : L.scanCompleteNew(args);
        const rd = reader();
        const status = rd && rd.readVerification ? rd.readVerification(doc) : 'unknown';
        const total = rd && rd.readScanTotal ? rd.readScanTotal(doc) : null;
        return { btn, complete, status, total, key: L.actedKey(currentTaskId() || 'create', scanned) + '|' + status };
      }
      function handlePayment(modal) {
        if (!paymentAllowed()) return; // SCAN_NEW：LC-C4 驗證前不碰收款視窗
        if (st.pay.modal !== modal) {
          cancelPayCd();
          st.pay = { modal, focused: false, cd: null, lastInputAt: 0, value: null };
        }
        const done = Array.from(modal.querySelectorAll('button')).find((b) => /^(Complete|完成)$/i.test(text(b)) && visible(b));
        if (!done) return; // SPM（QR）付款沒有確認鈕：整個收款視窗不動作
        const input = cashInputOf(modal);
        if (!input) return;
        const m = mode();
        if (m !== 'countdown') {
          if (!st.pay.focused) {
            st.pay.focused = true;
            if (Dom()) Dom().focus(input);
            else input.focus();
          }
          return;
        }
        if (st.pay.value !== input.value) {
          st.pay.value = input.value;
          st.pay.lastInputAt = now();
          cancelPayCd(); // 實收被改掉就重新倒數
        }
        const total = modalTotal(modal);
        if (st.pay.cd) return;
        if (!L.cashReady({ cash: input.value, total, sinceInputMs: now() - st.pay.lastInputAt })) return;
        let left = secs();
        const cd = { left, badge: ctx.el(badge('sat-pay-countdown', done, left + ' 秒後自動完成')) };
        cd.timer = setInterval(() => {
          if (!ctx.alive || st.pay.cd !== cd) return clearInterval(cd.timer);
          cd.left--;
          if (cd.left > 0) {
            cd.badge.textContent = cd.left + ' 秒後自動完成';
            return;
          }
          cancelPayCd();
          if (visible(modal) && visible(done) && L.cashReady({ cash: input.value, total: modalTotal(modal), sinceInputMs: 9999 })) done.click();
        }, hooks.tickMs > 0 ? hooks.tickMs : 1000);
        st.pay.cd = cd;
      }
      function check() {
        const pm = paymentModal();
        if (pm) {
          cancelCd(false);
          handlePayment(pm);
          return;
        }
        if (st.pay.modal) {
          cancelPayCd();
          st.pay.modal = null;
        }
        const snap = snapshot();
        if (!snap || !snap.complete) {
          st.stable = 0;
          cancelCd(false);
          return;
        }
        if (++st.stable < 2) return; // 連續兩次（600ms）都成立才算刷完
        const action = L.decide(snap.status, snap.total, mode());
        if (st.cd) {
          if (st.cd.key !== snap.key || action !== 'countdown') cancelCd(false);
          return;
        }
        if (st.acted === snap.key || action === 'none') return;
        if (action === 'click') {
          st.acted = snap.key;
          snap.btn.click();
        } else if (action === 'focus' || action === 'focus-verify') {
          st.acted = snap.key;
          if (Dom()) Dom().focus(snap.btn);
          else snap.btn.focus();
          if (root.SatUI) root.SatUI.focusRing(snap.btn, 2000);
          if (action === 'focus-verify') toast('請核對證件');
        } else if (action === 'countdown') {
          const cd = { key: snap.key, left: secs() };
          cd.badge = ctx.el(badge('sat-countdown', snap.btn, cd.left + ' 秒後自動下一步（Esc 取消）'));
          cd.timer = setInterval(() => {
            if (!ctx.alive || st.cd !== cd) return clearInterval(cd.timer);
            cd.left--;
            if (cd.left > 0) {
              cd.badge.textContent = cd.left + ' 秒後自動下一步（Esc 取消）';
              return;
            }
            cancelCd(false);
            const again = snapshot();
            st.acted = cd.key;
            if (again && again.complete && again.key === cd.key && L.decide(again.status, again.total, mode()) === 'countdown') again.btn.click();
          }, hooks.tickMs > 0 ? hooks.tickMs : 1000);
          st.cd = cd;
        }
      }
      ctx.interval(check, 300);
      ctx.cleanup(on('scan', () => cancelCd(false)));
      const userAct = (e) => {
        if (e.isTrusted) cancelCd(true);
      };
      ctx.on(doc, 'keydown', userAct, true);
      ctx.on(doc, 'pointerdown', userAct, true);
      ctx.cleanup(() => {
        cancelCd(false);
        cancelPayCd();
      });
    },
  });

  // =====================================================================
  // checkout.hotkeys：數字鍵盤快捷鍵＋清除全部（CO4）
  // =====================================================================
  let clearing = false;
  function clearAllAllowed() {
    return route().route === 'SCAN_OLD' || L.NEW_CLEAR_ALL_VERIFIED; // SCAN_NEW：LC-C5 驗證前關閉
  }
  function removeButtonFor(rows, i) {
    const row = rows[i];
    const find = (r) => Array.from(r.querySelectorAll('button, .ssc-btn-type-text, a')).find((b) => /Remove|移除/i.test(text(b)) && visible(b));
    let b = find(row);
    if (b) return b;
    const box = doc.querySelector('.bottom-right');
    if (!box) return null;
    // 固定欄複製表：同一個 index 的列
    for (const f of box.querySelectorAll('[class*="fixed"]')) {
      const fr = leafRows(f, 'tbody tr, .ssc-table-row, [class*="table-row"]').filter(visible);
      if (fr[i] && (b = find(fr[i]))) return b;
    }
    return null;
  }
  async function clearAll(ctx) {
    if (clearing || !clearAllAllowed()) return;
    const rows = OldPage.outRows();
    if (!rows.length) return toast('沒有已刷的包裹');
    if (store.task.backgroundPaying) return toast('付款進行中，請先取消線上付款', 'error');
    const yes = await root.SatUI.confirm({
      title: '清除全部',
      body: '確定把已刷的 ' + rows.length + ' 件全部移除？',
      options: [
        { key: '1', label: '全部移除', value: true, primary: true },
        { key: '2', label: '取消', value: false },
      ],
      cancelValue: false,
    });
    if (!yes || !ctx.alive) return;
    clearing = true;
    try {
      for (let guard = 0; guard < 200 && ctx.alive; guard++) {
        if (modalOpen()) {
          // 開始前或兩件之間就有 SPX 對話框：等店員處理完
          const gone = await Dom().waitFor(() => !modalOpen(), { timeoutMs: 120000, ctx });
          if (!gone) break;
        }
        const list = OldPage.outRows();
        if (!list.length) {
          toast('已全部移除', 'success');
          break;
        }
        const i = list.length - 1; // 從最後一列往前
        const row = list[i];
        const btn = removeButtonFor(list, i);
        if (!btn) {
          toast('找不到移除鈕，已停止', 'error');
          break;
        }
        const before = list.length;
        btn.click();
        // C11：前一列從 DOM 消失（或列數減一）之後，才點下一列
        const step = () => Dom().waitFor(() => (modalOpen() ? 'modal' : !row.isConnected || OldPage.outRows().length < before ? 'gone' : null), { timeoutMs: 5000, ctx, intervalMs: 100 });
        let res = await step();
        while (res === 'modal' && ctx.alive) {
          // SPX 自己的確認框（例如 ROS 照片的 Cancel Order Outbound）：停在這裡等店員按，按完再看這一列有沒有真的移除
          const closed = await Dom().waitFor(() => !modalOpen(), { timeoutMs: 120000, ctx });
          if (!closed) break;
          res = await step();
        }
        if (res !== 'gone') {
          toast(res === 'modal' ? '清除全部已停止' : '這一列沒有移除（逾時或已取消），清除全部已停止', 'error');
          break;
        }
      }
    } finally {
      clearing = false;
    }
  }
  function inputOf(el) {
    return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el : null;
  }
  R.register({
    id: 'checkout.hotkeys',
    match: (url) => isScan(L.routeId(url.pathname).route),
    enabled: (s) => isOn(s, 'featureCheckoutHotkeys'),
    enter(ctx) {
      const syncBtn = () => {
        if (!clearAllAllowed()) return removeBarButton('sat-clear-all');
        const b = barButton('sat-clear-all', '清除全部', () => clearAll(ctx), 10);
        b.disabled = OldPage.outRows().length === 0 || clearing;
      };
      syncBtn();
      ctx.onDom(syncBtn);
      ctx.interval(syncBtn, 1000);
      ctx.cleanup(() => removeBarButton('sat-clear-all'));
      ctx.on(
        root,
        'keydown',
        (e) => {
          if (!/^Numpad/.test(e.code || '') || (root.SatUI && root.SatUI.isConfirmOpen())) return;
          const r = route();
          const ae = inputOf(doc.activeElement);
          const pm = paymentModal();
          const cashInput = pm && paymentAllowed() ? cashInputOf(pm) : null;
          const action = L.hotkeyAction(e.code, {
            route: r.route,
            inInput: !!ae,
            inCashInput: !!(cashInput && ae === cashInput),
            modal: !!modalOpen(),
            clearAllAllowed: clearAllAllowed(),
            packageAge: isOn(ctx.settings, 'featurePackageAgeEnabled'),
          });
          if (!action) return;
          e.preventDefault(); // 不讓字元打進輸入框
          e.stopPropagation();
          if (action === 'next') {
            const btn = pageFor(r.route).next(); // 店員自己按的：不套用 decide()
            if (btn && !isDisabled(btn)) btn.click();
          } else if (action === 'clear-all') {
            clearAll(ctx);
          } else if (action === 'clear-input') {
            if (Dom()) Dom().setValue(ae, '');
          } else if (action === 'fill-cash') {
            const total = modalTotal(pm);
            if (total !== null && Dom()) Dom().setValue(cashInput, L.formatAmount(total));
          } else if (action === 'package-age') {
            fire('package-age-open');
          }
        },
        true
      );
    },
  });

  // =====================================================================
  // checkout.ime：中文輸入法警告（CO5）
  // =====================================================================
  R.register({
    id: 'checkout.ime',
    match: (url) => isScan(L.routeId(url.pathname).route),
    enabled: (s) => isOn(s, 'featureCheckoutImeWarn'),
    enter(ctx) {
      let last = 0;
      ctx.on(
        doc,
        'keydown',
        (e) => {
          if (!L.isImeKey(e) || !inputOf(e.target)) return;
          if (now() - last < 3000) return;
          last = now();
          if (root.SatUI) root.SatUI.beep('ime');
          toast('偵測到中文輸入法，請切換成英數（Shift）', 'error');
        },
        true
      );
    },
  });

  // =====================================================================
  // checkout.largeFont：結帳畫面放大＋電話只顯示末三碼（CO7）
  // =====================================================================
  const LARGE_CSS = [
    'html.sat-co-large .top-left .info .info-item .content{font-size:32px!important;font-weight:700!important;line-height:1.3!important}',
    'html.sat-co-large .payment-info .content{font-size:40px!important;font-weight:700!important;line-height:1.2!important}',
    'html.sat-co-large .total-collection-content{font-size:48px!important;font-weight:700!important;line-height:1.2!important}',
    'html.sat-co-large .ssc-dialog input{font-size:28px!important;height:48px!important}',
    'html.sat-co-large .sat-co-change,html.sat-co-large .sat-co-change *{font-size:36px!important;color:#d0011b!important;font-weight:700!important}',
    'html.sat-co-large [class*="index_paymentInfoValue"]{font-size:40px!important;font-weight:700!important}',
    'html.sat-co-large [class*="index_proForm"] [class*="form-item-control"]{font-size:28px!important}',
    // 原本的遮罩電話只做視覺隱藏（不刪），checkout-reader 還要讀它
    'html.sat-co-large .sensitive-component,html.sat-co-large [class*="index_sensitiveContainer"]{position:absolute!important;opacity:0!important;pointer-events:none!important}',
    'html.sat-co-large .sat-last3{font-size:32px;font-weight:700;color:#d0011b;margin-left:4px}',
  ].join('\n');
  R.register({
    id: 'checkout.largeFont',
    match: (url) => isScan(L.routeId(url.pathname).route),
    enabled: (s) => isOn(s, 'featureCheckoutLargeFont'),
    enter(ctx) {
      ctx.el(injectStyle('sat-co-large-css', LARGE_CSS));
      doc.documentElement.classList.add('sat-co-large');
      const apply = () => {
        doc.querySelectorAll('.sensitive-component, [class*="index_sensitiveContainer"]').forEach((el) => {
          const d = text(el).replace(/\D/g, '');
          if (d.length < 3) return;
          const want = '電話後三碼：' + d.slice(-3);
          let span = el.nextElementSibling;
          if (!span || !span.classList.contains('sat-last3')) {
            span = doc.createElement('span');
            span.className = 'sat-last3';
            el.parentNode.insertBefore(span, el.nextSibling);
          }
          if (span.textContent !== want) span.textContent = want;
        });
        const pm = paymentModal();
        const rd = reader();
        if (pm && rd && rd.findFieldByLabel) {
          const ch = rd.findFieldByLabel(pm, /找零|change/i);
          if (ch && !ch.classList.contains('sat-co-change')) ch.classList.add('sat-co-change');
        }
      };
      apply();
      ctx.onDom(apply);
      ctx.cleanup(() => {
        doc.documentElement.classList.remove('sat-co-large');
        doc.querySelectorAll('.sat-last3').forEach((n) => n.remove());
        doc.querySelectorAll('.sat-co-change').forEach((n) => n.classList.remove('sat-co-change'));
      });
    },
  });

  // =====================================================================
  // checkout.queueLast3：佇列末三碼放大（CO8，資料來自 bridge 的 phone_last3）
  // =====================================================================
  R.register({
    id: 'checkout.queueLast3',
    match: (url) => L.routeId(url.pathname).route === 'QUEUE',
    enabled: (s) => isOn(s, 'featureQueueLast3'),
    enter(ctx) {
      ctx.el(injectStyle('sat-q-last3-css', '.sat-q-last3{display:inline-block;font-size:26px;font-weight:700;color:#d0011b;margin-right:6px;line-height:1.2}\n.sat-q-num{font-size:22px!important;font-weight:700!important}'));
      const apply = () => {
        const ql = store.queueList;
        if (!ql || ql.tab !== '1') return;
        const t = queueTable();
        if (!t.scope || !t.main.length) return;
        const headers = Array.from(t.scope.querySelectorAll('th, [class*="header-cell"]')).filter((h) => !inFixed(h, t.scope));
        const hdrRow = headers.length ? headers[0].parentElement : null;
        const hcells = hdrRow ? Array.from(hdrRow.children) : [];
        const idx = hcells.findIndex((h) => /Customer\s*Phone|電話|手機/i.test(text(h)));
        t.main.forEach((row) => {
          const cells = cellsOf(row);
          if (!cells.length) return;
          const hit = ql.list.find((r) => sameNum(r.queue_num, text(cells[0])));
          if (!cells[0].classList.contains('sat-q-num')) cells[0].classList.add('sat-q-num');
          if (!hit || !hit.phone_last3 || idx < 0 || !cells[idx]) return;
          const cell = cells[idx];
          let span = cell.querySelector('.sat-q-last3');
          if (!span) {
            span = doc.createElement('span');
            span.className = 'sat-q-last3';
            cell.insertBefore(span, cell.firstChild);
          }
          if (span.textContent !== hit.phone_last3) span.textContent = hit.phone_last3;
        });
      };
      apply();
      ctx.onDom(apply);
      ctx.cleanup(on('queue-list', apply));
      ctx.cleanup(() => {
        doc.querySelectorAll('.sat-q-last3').forEach((n) => n.remove());
        doc.querySelectorAll('.sat-q-num').forEach((n) => n.classList.remove('sat-q-num'));
      });
    },
  });

  // =====================================================================
  // checkout.packageAge：包裹日期（CO9）
  // =====================================================================
  const PA_CSS = [
    '#sat-package-age-modal{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font:15px/1.5 "Microsoft JhengHei","PingFang TC",sans-serif}',
    '#sat-package-age-modal .sat-pa-box{background:#fff;color:#222;border-radius:12px;padding:16px 20px;max-width:min(94vw,900px);max-height:86vh;overflow:auto;box-shadow:0 12px 40px rgba(0,0,0,.3)}',
    '#sat-package-age-modal table{border-collapse:collapse;width:100%}',
    '#sat-package-age-modal th,#sat-package-age-modal td{border-bottom:1px solid #e5e7eb;padding:4px 10px;text-align:left;white-space:nowrap}',
    '#sat-package-age-modal tr.sat-pa-overdue td{background:#fee2e2}',
    '#sat-package-age-modal .sat-pa-title{font-weight:700;font-size:1.15em;margin-bottom:8px}',
    '#sat-package-age-modal .sat-pa-foot{text-align:right;margin-top:10px}',
  ].join('\n');
  let paClient = null;
  function client() {
    if (!paClient && root.SatApi) paClient = root.SatApi.client({ moduleId: 'checkout.packageAge', get: [P.ORDER_LIST], post: [] });
    return paClient;
  }
  function closePA() {
    const m = doc.getElementById('sat-package-age-modal');
    if (m) m.remove();
  }
  function renderPA(ctx, rows, errMsg) {
    closePA();
    injectStyle('sat-package-age-css', PA_CSS);
    const ov = ctx.el(doc.createElement('div'));
    ov.id = 'sat-package-age-modal';
    const box = doc.createElement('div');
    box.className = 'sat-pa-box';
    box.setAttribute('role', 'dialog');
    const title = doc.createElement('div');
    title.className = 'sat-pa-title';
    title.textContent = '包裹日期';
    box.appendChild(title);
    if (errMsg) {
      const p = doc.createElement('p');
      p.className = 'sat-pa-error';
      p.textContent = '查詢失敗：' + errMsg;
      box.appendChild(p);
    } else {
      const items = L.packageAge(rows, now());
      const table = doc.createElement('table');
      const head = doc.createElement('tr');
      ['櫃位', '單號末 5 碼', '代收金額', '到店時間', '到店第幾天', '最晚取貨日'].forEach((h) => {
        const th = doc.createElement('th');
        th.textContent = h;
        head.appendChild(th);
      });
      table.appendChild(head);
      items.forEach((it) => {
        const tr = doc.createElement('tr');
        if (it.overdue) tr.className = 'sat-pa-overdue';
        [it.storage, it.tail5, it.cod, it.inbound, it.day, it.collectBy].forEach((v) => {
          const td = doc.createElement('td');
          td.textContent = String(v);
          tr.appendChild(td);
        });
        table.appendChild(tr);
      });
      if (!items.length) {
        const p = doc.createElement('p');
        p.textContent = '沒有包裹資料';
        box.appendChild(p);
      } else box.appendChild(table);
    }
    const foot = doc.createElement('div');
    foot.className = 'sat-pa-foot';
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'sat-btn';
    close.textContent = '關閉（Esc）';
    close.addEventListener('click', closePA);
    foot.appendChild(close);
    box.appendChild(foot);
    ov.appendChild(box);
    ov.addEventListener('click', (e) => {
      if (e.target === ov) closePA();
    });
    (doc.body || doc.documentElement).appendChild(ov);
  }
  async function openPA(ctx) {
    const id = currentTaskId();
    if (!id) return toast('請先刷第一件');
    const cached = store.orders.get(L.normId(id));
    if (cached && now() - cached.at < 30000) return renderPA(ctx, cached.rows); // SPX 自己打過：直接用快取
    const c = client();
    if (!c) return;
    const res = await c.get(P.ORDER_LIST, { outbound_task_id: id, sort_name: 'storage_id' });
    if (!ctx.alive) return;
    if (!res.ok) return renderPA(ctx, [], res.message || '錯誤 ' + res.retcode);
    const d = res.data;
    const rows = Array.isArray(d) ? d : d && Array.isArray(d.list) ? d.list : [];
    store.orders.set(L.normId(id), { rows, at: now() });
    renderPA(ctx, rows);
  }
  R.register({
    id: 'checkout.packageAge',
    match: (url) => {
      const r = L.routeId(url.pathname).route;
      return isScan(r) || r === 'CO_DETAIL';
    },
    enabled: (s) => isOn(s, 'featurePackageAgeEnabled'),
    api: [P.ORDER_LIST],
    enter(ctx) {
      const sync = () => {
        const b = barButton('sat-package-age-btn', '包裹日期', () => openPA(ctx), 30);
        const has = !!currentTaskId();
        b.disabled = !has;
        b.title = has ? '' : '請先刷第一件';
      };
      sync();
      ctx.interval(sync, 1000);
      ctx.cleanup(on('task', sync));
      ctx.cleanup(on('package-age-open', () => isScan(route().route) && openPA(ctx)));
      ctx.on(
        root,
        'keydown',
        (e) => {
          if (e.key === 'Escape' && doc.getElementById('sat-package-age-modal')) {
            e.preventDefault();
            e.stopPropagation();
            closePA();
          }
        },
        true
      );
      ctx.cleanup(() => {
        removeBarButton('sat-package-age-btn');
        closePA();
      });
    },
  });

  // =====================================================================
  // checkout.receipt：收據快捷列印（CO10）。只加外框，不自動聚焦（C-M6）；Numpad* 才按 SPX 的鈕
  // =====================================================================
  R.register({
    id: 'checkout.receipt',
    match: (url) => L.routeId(url.pathname).route === 'CO_DETAIL',
    enabled: (s) => isOn(s, 'featureCheckoutReceipt'),
    enter(ctx) {
      let ringed = null;
      let unring = null;
      let toasted = false;
      const findBtn = () => Array.from(doc.querySelectorAll('.task-operation')).find((b) => visible(b) && /Print\s*Receipt|列印收據|收據/i.test(text(b)) && !isDisabled(b)) || null;
      const sync = () => {
        const b = findBtn();
        if (b === ringed) return;
        if (unring) unring();
        unring = null;
        ringed = b;
        if (b && root.SatUI) {
          unring = root.SatUI.focusRing(b);
          if (!toasted) {
            toasted = true;
            toast('按 Numpad* 列印收據');
          }
        }
      };
      sync();
      ctx.onDom(sync);
      ctx.interval(sync, 1000);
      ctx.on(
        root,
        'keydown',
        (e) => {
          if (e.code !== 'NumpadMultiply' || (root.SatUI && root.SatUI.isConfirmOpen()) || modalOpen()) return;
          const b = findBtn();
          if (!b) return;
          e.preventDefault();
          e.stopPropagation();
          b.click(); // 之後 SPX 會不會跳「鼓勵電子收據」確認框，完全照 SPX；我們不代按
        },
        true
      );
      ctx.cleanup(() => unring && unring());
    },
  });

  // =====================================================================
  // 播報句（CO6）：給 content.js 用
  // =====================================================================
  const callState = { key: '', firstAt: 0, spoken: new Set() };
  function buildCallScriptItem(opts) {
    const s = R.settings();
    if (!isOn(s, 'featureTTSCallScriptEnabled')) return null;
    const r = route();
    if (!isScan(r.route)) return null; // DETAIL 不唸
    const rd = reader();
    if (!rd) return null;
    const key = L.callScriptKey(r.taskId || store.task.createdId || 'create');
    if (callState.spoken.has(key)) return null;
    if (callState.key !== key) {
      callState.key = key;
      callState.firstAt = now();
    }
    const status = rd.readVerification ? rd.readVerification(doc) : 'unknown';
    if (status === 'unknown' && now() - callState.firstAt < 2000) return null; // 等驗證狀態最多 2 秒
    const queueNum = store.task.queuingNum || (rd.readQueueNumber ? rd.readQueueNumber(doc) : '');
    const last3 = ((rd.readLastThree ? rd.readLastThree(doc) : rd.read(doc).lastThree) || [])[0] || '';
    const total = rd.readScanTotal ? rd.readScanTotal(doc) : null;
    const omitIdHint = s.featureTTSIdSignEnabled !== false && !!s.featureTTSLocationEnabled;
    const t = L.buildCallScript({ queueNum, lastThree: last3, status, total, omitIdHint });
    if (!t) return null;
    if (!(opts && opts.peek)) callState.spoken.add(key);
    return { text: t, key, owner: 'checkout', lastThree: last3, replacesLastThree: !!last3 };
  }

  root.SatCheckout = Object.freeze({
    buildCallScriptItem,
    markCallScriptSpoken: (key) => callState.spoken.add(String(key)),
    resetCallScript: () => {
      callState.spoken.clear();
      callState.key = '';
      callState.firstAt = 0;
    },
    state: () => ({
      queue: Q.get(),
      cancel: Cancel.get(),
      queueList: store.queueList ? { tab: store.queueList.tab, total: store.queueList.total, n: store.queueList.list.length, at: store.queueList.at } : null,
      task: Object.assign({}, store.task),
      clearing,
    }),
    _hooks: hooks,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

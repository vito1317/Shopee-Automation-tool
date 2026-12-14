/*
 * features/packing.js — 裝箱群組（U2-packing）的接線：只在頂層呼叫 SatRouter.register(...)
 * 決策邏輯都在 features/packing-logic.js（SatPackingLogic）。
 *
 * 模組（SatRouter id）：
 *   packing.tracker    NDD／FBS 詳細頁的共用狀態（件數 N、請求中、已刷清單、修復事件）。其他模組只讀它。
 *   packing.pause      NDD 停頓播報（featurePackPauseTTS）＋失敗即時播報＋完成句
 *   packing.pauseFbs   FBS 停頓播報（featurePackPauseFbs）
 *   packing.pauseBoxTo 標準配送 Scan TO 停頓播報（featurePackPauseBoxTo）
 *   packing.pending    待裝件數 P 的被動接收（ndd／hd list）與列表頁 DOM 備援（P7）
 *   packing.flow       裝箱模式 box9999／smart／manual、裸箱自動選「不綁定」（featureNakedBoxAutoProceed）、
 *                      「掃碼偵測」單一輸入框（packScanBoxEnabled）、「裝物流箱／裝裸箱」切換鈕（manual）
 *   packing.autopack   自動切換包裝（featureNextDayAutoPackType）
 *   packing.next       自動開始下一筆（featureNextDayAutoStartEnabled）＋列表頁掃描即開始（featureNextDayScanToStart）
 *   packing.oldNotice  舊版 Vue NDD 詳細頁只顯示提示（P13）
 *   packing.reminder   NDD／店到宅未打包提醒橫幅＋響鈴（featureNddReminderEnabled）
 *   packing.toCreate   建立 TO 對話框按 Enter 送出（featureTOCreateEnterSubmit）
 *
 * 安全規則：
 *   - 絕不送出含裸箱碼（BOX9…）的請求：裸箱碼一律先清空輸入框，再按 SPX 自己的完成鈕。
 *   - 完成、Proceed、Create Pack、Confirm and Print 一律是按 SPX 自己的按鈕。
 *   - 擴充直接送出的 POST 只有 transport/update、container_task/update（mode=create 且 N=0）。
 *   - 文字一律 textContent；自建元素一律 sat- 前綴；不用 data-v-* 或雜湊 class。
 *
 * 畫面樣式對齊 SPX Point 多功能插件 1.3.8（作者同意合併）：掃碼偵測列（128px 標籤＋240px 輸入框）、
 * 「裝物流箱／裝裸箱」主色按鈕、置中紅色未打包提醒框。對方的提示音是 Shopee 伺服器上的 mp3、
 * 示意 GIF 是 Shopee 標籤／蝦皮店到店櫃體圖，都不引用；改用 SatUI.beep 與純 CSS 的箱子動畫。
 *
 * 測試掛點：globalThis.__satPacking（只讀狀態，給 e2e 檢查用）
 */
(function (root) {
  'use strict';
  const R = root.SatRouter;
  const L = root.SatPackingLogic;
  if (!R || !L || !root.SatSettings || !root.SatBridge || !root.SatApi) return;
  if (root.__satPackingLoaded) return;
  root.__satPackingLoaded = true;

  const S = root.SatSettings;
  const D = root.SatDom;
  const B = root.SatBridge;
  const SP = root.SatSpeech;
  const T = root.SatToast;
  const UI = root.SatUI;
  const RT = root.SatRoutes;
  const doc = root.document;

  const SP_ = (p) => '/sp-api/point/sorting/' + p;
  const PATH = {
    detail: SP_('transport/detail'),
    add: SP_('transport/order/add'),
    remove: SP_('transport/order/remove'),
    list: SP_('transport/order/list'),
    complete: SP_('transport/complete'),
    label: SP_('transport/label/print'),
    packList: SP_('transport/pack/list'),
    update: SP_('transport/update'),
    ctDetail: SP_('container_task/detail'),
    ctAdd: SP_('container_task/package_free_to/add'),
    ctRemove: SP_('container_task/package_free_to/remove'),
    ctList: SP_('container_task/package_free_to/list'),
    ctComplete: SP_('container_task/complete'),
    ctUpdate: SP_('container_task/update'),
    ctLabel: SP_('container_task/label/print'),
    boxCheck: SP_('box_to/transport/check'),
    boxScan: SP_('box_to/transport/scan'),
    boxCreateScan: SP_('box_to/transport/create_and_scan'),
    nddList: '/sp-api/point/dop/ndd_order/list',
    hdList: '/sp-api/point/dropoff/hd_order/list',
    apollo: '/sp-api/apollo/get',
    fbsPending: '/sp-api/point/sorting/package_free_to/pending/list',
  };
  const api = root.SatApi.client({
    moduleId: 'packing.core',
    get: [PATH.nddList, PATH.hdList, PATH.detail, PATH.fbsPending],
    post: [PATH.update, PATH.ctUpdate],
  });

  // bridge 的 end 事件不一定帶 req：用 start 事件的 id 補回（onAny 比路徑訂閱者先收到）
  const startReq = new Map();
  B.onAny((e) => {
    if (!e || !e.id) return;
    if (e.phase === 'start') {
      startReq.set(e.id, { req: e.req, query: e.query });
      if (startReq.size > 200) startReq.delete(startReq.keys().next().value);
    } else if (e.phase === 'end') {
      const st = startReq.get(e.id);
      if (st) {
        if (e.req == null) e.req = st.req;
        if (e.query == null || !Object.keys(e.query).length) e.query = st.query;
        startReq.delete(e.id);
      }
    }
  });
  const isOn = (s, k) => !!(s && S.isOn(s, k));
  const now = () => Date.now();
  const say = (text, o) => (SP ? SP.say(text, Object.assign({ owner: 'pack' }, o || {})) : Promise.resolve('unsupported'));
  const toast = (text, type, ms) => T && T.show(text, type || 'info', { ms: ms || 3500 });
  const isPageEvt = (e) => e && (e.source === 'xhr' || e.source === 'fetch');
  const okEvt = (e) => e && e.phase === 'end' && Number(e.retcode) === 0 && (!e.status || (e.status >= 200 && e.status < 300));

  // ---------- 小工具 ----------
  const ss = {
    get(k) {
      try {
        const v = root.sessionStorage.getItem(k);
        return v ? JSON.parse(v) : null;
      } catch (_) {
        return null;
      }
    },
    set(k, v) {
      try {
        if (v == null) root.sessionStorage.removeItem(k);
        else root.sessionStorage.setItem(k, JSON.stringify(v));
      } catch (_) {
        /* 忽略 */
      }
    },
  };
  function lget(key) {
    return new Promise((resolve) => {
      try {
        root.chrome.storage.local.get([key], (o) => resolve((o && o[key]) || null));
      } catch (_) {
        resolve(null);
      }
    });
  }
  function lset(obj) {
    return new Promise((resolve) => {
      try {
        root.chrome.storage.local.set(obj, () => resolve(true));
      } catch (_) {
        resolve(false);
      }
    });
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function toastOnce(key, text) {
    if (ss.get(key)) return;
    ss.set(key, 1);
    toast(text, 'info', 6000);
  }
  function txt(el) {
    return D ? D.text(el) : String((el && el.textContent) || '').trim();
  }
  // 自建元素的樣式（全部以 #sat- 開頭，不動 SPX 的 class）
  const PACK_CSS = [
    '#sat-pack-scan{display:flex;align-items:center;margin:0 0 8px;font:14px/1.5 var(--sat-font,sans-serif)}',
    '#sat-pack-scan .sat-pack-scan__label{flex:0 0 auto;width:128px;box-sizing:content-box;padding-right:12px;text-align:right;white-space:nowrap;color:#595959}',
    '#sat-pack-scan .sat-pack-scan__input{box-sizing:border-box;width:240px;height:32px;padding:0 10px;border:1px solid #e5e5e5;border-radius:4px;background:#fff;color:#333;font:inherit;outline:none;transition:border-color .2s,box-shadow .2s}',
    '#sat-pack-scan .sat-pack-scan__input:hover{border-color:#ee4d2d}',
    '#sat-pack-scan .sat-pack-scan__input:focus{border-color:#ee4d2d;box-shadow:0 0 0 2px rgba(238,77,45,.2)}',
    '#sat-pack-scan .sat-pack-scan__input::placeholder{color:#bfbfbf}',
    '#sat-pack-scan.sat-pack-scan--err .sat-pack-scan__input{border-color:#f32345;box-shadow:0 0 0 2px rgba(243,35,69,.25)}',
    // 取代對方 pack.gif 的純 CSS 小動畫：箱子＋掃描紅線（輸入框有焦點時才動）
    '#sat-pack-scan .sat-pack-scan__anim{position:relative;flex:0 0 26px;width:26px;height:22px;margin-left:10px;opacity:.35;transition:opacity .2s}',
    '#sat-pack-scan .sat-pack-scan__box{position:absolute;left:2px;right:2px;bottom:0;height:15px;border-radius:2px;background:#d9a35b;box-shadow:inset 0 -2px 0 #b97d35}',
    '#sat-pack-scan .sat-pack-scan__box::before{content:"";position:absolute;left:50%;top:0;bottom:0;width:5px;margin-left:-2.5px;background:#8c8c8c}',
    '#sat-pack-scan .sat-pack-scan__lid{position:absolute;left:0;right:0;top:3px;height:4px;border-radius:2px;background:#c98d43}',
    '#sat-pack-scan .sat-pack-scan__beam{position:absolute;left:-2px;right:-2px;top:6px;height:2px;background:#f32345;box-shadow:0 0 4px #f32345;opacity:0}',
    '#sat-pack-scan:focus-within .sat-pack-scan__anim{opacity:1}',
    '#sat-pack-scan:focus-within .sat-pack-scan__beam{animation:sat-pack-beam 1.2s ease-in-out infinite}',
    '@keyframes sat-pack-beam{0%{top:6px;opacity:0}15%{opacity:1}85%{opacity:1}100%{top:21px;opacity:0}}',
    '@media (prefers-reduced-motion:reduce){#sat-pack-scan:focus-within .sat-pack-scan__beam{animation:none;opacity:1;top:13px}}',
    '#sat-pack-mode-toggle{display:inline-flex;align-items:center;height:32px;margin-left:5px;padding:0 16px;border:1px solid #ee4d2d;border-radius:4px;background:#ee4d2d;color:#fff;font:14px/1 var(--sat-font,sans-serif);cursor:pointer;vertical-align:middle}',
    '#sat-pack-mode-toggle:hover{background:#f05d40;border-color:#f05d40}',
    '#sat-pack-mode-toggle[aria-pressed="true"]{background:#d0011b;border-color:#d0011b}',
    '#sat-ndd-banner{position:fixed;top:0;left:50%;right:auto;transform:translateX(-50%);width:350px;max-width:96vw;box-sizing:border-box;z-index:2147480000;padding:8px 12px;border-radius:4px;background:red;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;font:bold 24px/1.4 var(--sat-font,sans-serif);text-align:center;box-shadow:0 4px 16px rgba(0,0,0,.25)}',
    '#sat-ndd-banner .sat-ndd-banner__text{display:flex;flex-direction:column;align-items:center;cursor:pointer}',
    '#sat-ndd-banner .sat-ndd-banner__sub{font-size:18px}',
    '#sat-ndd-banner .sat-ndd-banner__note{font-size:13px;font-weight:normal;opacity:.9}',
    '#sat-ndd-banner .sat-ndd-banner__btns{display:flex;gap:8px;align-items:center;margin-top:2px}',
    '#sat-ndd-banner .sat-ndd-banner__close{width:50px;border:0;background:red;color:#fff;font:bold 24px/1 var(--sat-font,sans-serif);cursor:pointer;padding:0}',
    '#sat-ndd-banner .sat-ndd-banner__ex{border:1px solid #fff;border-radius:4px;background:transparent;color:#fff;font:13px/1.4 var(--sat-font,sans-serif);padding:1px 8px;cursor:pointer}',
    '#sat-ndd-banner .sat-ndd-banner__list{align-self:stretch;max-height:40vh;overflow:auto;margin-top:6px;padding:6px;border-radius:4px;background:#fff;color:#222;font:14px/1.5 var(--sat-font,sans-serif);text-align:left}',
    '#sat-ndd-banner .sat-ndd-banner__list label{display:block}',
    '#sat-ndd-banner .sat-ndd-banner__add{margin-top:4px}',
    '#sat-ndd-banner{touch-action:none}',
    '#sat-ndd-banner.is-dragging{cursor:grabbing;opacity:.9;user-select:none}',
    '#sat-ndd-banner .sat-ndd-banner__grip{position:absolute;top:2px;left:6px;font-size:16px;line-height:1;opacity:.8;cursor:grab;user-select:none}',
  ].join('\n');
  function ensurePackCss() {
    if (doc.getElementById('sat-packing-css')) return;
    const st = doc.createElement('style');
    st.id = 'sat-packing-css';
    st.textContent = PACK_CSS;
    (doc.head || doc.documentElement).appendChild(st);
  }
  function visible(el) {
    return D ? D.isVisible(el) : !!el;
  }
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    const c = typeof el.className === 'string' ? el.className : '';
    return /(^|\s|-)disabled(\s|$)/.test(c);
  }
  function routeId(url) {
    const p = url.pathname;
    if (RT.NDD_DETAIL.test(p)) return { kind: 'ndd', page: 'detail', id: decodeURIComponent(RT.NDD_DETAIL.exec(p)[1]) };
    if (RT.FBS_DETAIL.test(p)) return { kind: 'fbs', page: 'detail', id: decodeURIComponent(RT.FBS_DETAIL.exec(p)[1]) };
    if (RT.NDD_LIST.test(p)) return { kind: 'ndd', page: 'list', id: null };
    if (RT.FBS_LIST.test(p)) return { kind: 'fbs', page: 'list', id: null };
    if (RT.NDD_OLD.test(p)) return { kind: 'ndd', page: 'old', id: decodeURIComponent(RT.NDD_OLD.exec(p)[1]) };
    return null;
  }
  const curUrl = () => new URL(root.location.href);
  const state = { reminder: null }; // 測試掛點用

  // 輸入框（§0.3：data-name 優先，備援找 label；絕不用 .ssc-react-input-input 的索引）
  function formItemByLabel(re) {
    const items = doc.querySelectorAll('.ssc-react-form-item, [class*="form-item"]');
    for (const it of items) {
      const lab = it.querySelector('label, [class*="label"]');
      if (lab && re.test(txt(lab))) {
        const inp = it.querySelector('input');
        if (inp) return inp;
      }
    }
    return null;
  }
  function rfidInput() {
    return D.field('rfid') || formItemByLabel(/^RFID$/i);
  }
  function orderInput(kind) {
    const f = D.field(kind === 'fbs' ? 'to_number' : 'order_no');
    if (f) return f;
    const rf = rfidInput();
    if (!rf) return null;
    const form = rf.closest('form') || rf.closest('[class*="form"]');
    if (!form) return null;
    return Array.from(form.querySelectorAll('input')).find((i) => i !== rf && i.type !== 'hidden' && !D.isOurs(i) && !i.closest('[class*="select"]')) || null;
  }
  function completeButton() {
    const cont = doc.querySelector('[class*="index_totalParcelContainer"]');
    const scopes = [];
    if (cont && cont.previousElementSibling) scopes.push(cont.previousElementSibling);
    scopes.push(doc);
    for (const sc of scopes) {
      const btns = Array.from(sc.querySelectorAll('button')).filter((b) => !D.isOurs(b) && L.COMPLETE_TEXT_RE.test(txt(b)));
      const prim = btns.find((b) => /primary/.test(b.className || '')) || btns[0];
      if (prim) return prim;
    }
    return null;
  }
  function readDomN() {
    const el = doc.querySelector('[class*="index_totalParcelValue"]');
    if (!el) return null;
    const t = txt(el);
    if (t === '-' || t === '') return 0;
    const n = parseInt(t.replace(/[^\d]/g, ''), 10);
    return isFinite(n) ? n : null;
  }
  function noRfidModal() {
    const ms = Array.from(doc.querySelectorAll('.ssc-react-modal-content, .ssc-react-modal, [role=dialog]')).filter((m) => !D.isOurs(m) && visible(m));
    return ms.find((m) => L.isNoRfidModalText(txt(m))) || null;
  }
  function anyModalOpen() {
    return !!D.visibleModal();
  }

  // ================================================================
  // 共用狀態：NDD／FBS 詳細頁追蹤器
  // ================================================================
  const TK = {
    active: false,
    kind: 'ndd',
    to: '',
    apiN: null,
    domN: null,
    override: null,
    scanned: new Set(),
    inflight: new Map(),
    repairing: false,
    repairs: new Map(), // 進行中的 1501010 修復：repair id → { sid, t }
    recentRepairEnd: null, // 最近一次修復結束：{ sid, t }（擋掉晚到的 1501010 end）
    awaitRepair: null,
    dirty: false,
    operated: false,
    lastActivity: 0,
    toType: null,
    dest: '',
    spokenDest: false,
    toPackId: null,
    completed: false,
    nakedTo: '',
    lastAddStartAt: 0,
    lastEnter: null,
    listeners: new Set(),
    N() {
      return L.resolveN({ apiN: this.apiN, domN: this.domN, override: this.override }).N;
    },
    pending() {
      return this.inflight.size + (this.repairing ? 1 : 0) + (this.awaitRepair ? 1 : 0);
    },
    created() {
      if (this.completed) return false;
      if (completeButton()) return true;
      const o = orderInput(this.kind);
      return !!(o && !o.disabled);
    },
    emit(type, payload) {
      Array.from(this.listeners).forEach((fn) => {
        try {
          fn(type, payload || {});
        } catch (e) {
          if (root.console) root.console.warn('[packing] listener', e);
        }
      });
    },
    reset(kind, id) {
      Object.assign(this, { kind, to: L.normId(id), apiN: null, domN: null, override: null, repairing: false, awaitRepair: null, dirty: false, operated: false, lastActivity: now(), toType: null, dest: '', spokenDest: false, toPackId: null, completed: false, nakedTo: '', lastAddStartAt: 0, lastEnter: null });
      this.scanned = new Set();
      this.inflight = new Map();
      this.repairs = new Map();
      this.recentRepairEnd = null;
    },
    touch() {
      this.lastActivity = now();
    },
  };
  function sameTo(v) {
    return v == null || v === '' || L.normId(v) === TK.to;
  }

  function trackerEnter(ctx) {
    const r = routeId(ctx.url);
    TK.active = true;
    TK.reset(r.kind, r.id);
    const s = () => ctx.settings;
    // 裸箱碼不會被 interceptor 修復（也不會有 repair 事件）：1501010 直接當失敗，不等 5 秒
    const isNakedId = (sid) => !!sid && (/^BOX9{6,}$/i.test(sid) || L.compileRe(s().nakedBoxPattern, '^BOX9{6,}$').test(sid));
    const watch = (path, fn) =>
      ctx.onApi(path, (e) => {
        if (isPageEvt(e)) {
          if (e.phase === 'start') {
            TK.inflight.set(e.id, now());
            if (path === PATH.add || path === PATH.ctAdd) TK.lastAddStartAt = now();
          } else if (e.phase === 'end') TK.inflight.delete(e.id);
        }
        TK.touch();
        if (e.phase === 'end') fn(e);
      });

    if (TK.kind === 'ndd') {
      watch(PATH.detail, (e) => {
        const d = e.data;
        if (!okEvt(e) || !d || !sameTo(d.to_number)) return;
        if (typeof d.total_quantity === 'number') TK.apiN = d.total_quantity;
        if (d.to_type != null) TK.toType = Number(d.to_type);
        if (d.dest_station_name) TK.dest = String(d.dest_station_name);
        if (d.to_pack_id != null) TK.toPackId = Number(d.to_pack_id);
        // P4：我們自己重放的 detail 優先於 DOM，直到 SPX 自己下次抓 detail
        if (isPageEvt(e)) TK.override = null;
        else if (TK.override && typeof d.total_quantity === 'number') TK.override = { n: d.total_quantity };
        TK.emit('detail', d);
      });
      watch(PATH.add, (e) => {
        const sid = L.normId(e.req && e.req.shipment_id);
        TK.operated = true;
        if (okEvt(e)) {
          if (sid) TK.scanned.add(sid);
          TK.dirty = true;
          TK.emit('added', { shipment_id: sid });
          return;
        }
        const rc = Number(e.retcode);
        if (rc === 1501010 && isOn(s(), 'featureNextDayAutoScanEnabled') && !isNakedId(sid)) {
          // XHR：interceptor 的 repair-start 會比這個 end 早到；修復已在跑（或剛結束）就交給 repair-end 播報
          if (TK.repairing) return;
          const re = TK.recentRepairEnd;
          if (re && now() - re.t < 3000 && (!sid || !re.sid || re.sid === sid)) return;
          TK.awaitRepair = { until: now() + 5000, retcode: rc, message: e.message || '' };
          return;
        }
        TK.dirty = true;
        TK.emit('failure', { retcode: rc, message: e.message || '', shipment_id: sid });
      });
      watch(PATH.remove, (e) => {
        if (!okEvt(e)) return;
        const sid = L.normId(e.req && e.req.shipment_id);
        if (TK.override) TK.override = { n: Math.max(0, TK.override.n - 1) };
        if (typeof TK.apiN === 'number') TK.apiN = Math.max(0, TK.apiN - 1);
        if (sid) TK.scanned.delete(sid);
        TK.dirty = true;
        TK.operated = true;
        TK.emit('removed', { shipment_id: sid });
      });
      watch(PATH.list, (e) => {
        if (!okEvt(e) || !e.data) return;
        const q = e.query || e.req || {};
        if (!sameTo(q.to_number)) return;
        if (q.pageno != null && Number(q.pageno) !== 1) return;
        (e.data.list || []).forEach((r) => r && r.shipment_id && TK.scanned.add(L.normId(r.shipment_id)));
        if (typeof e.data.total === 'number' && !TK.override) TK.apiN = e.data.total;
      });
      watch(PATH.complete, (e) => {
        if (!okEvt(e) || !sameTo(e.req && e.req.to_number)) return;
        TK.completed = true;
        TK.emit('complete', { kind: 'ndd', N: TK.N(), naked: TK.nakedTo === TK.to, to: TK.to });
      });
      [PATH.label, PATH.packList, PATH.update].forEach((p) => watch(p, () => {}));
    } else {
      watch(PATH.ctDetail, (e) => {
        const d = e.data;
        if (!okEvt(e) || !d || !sameTo(d.ct_number)) return;
        if (d.to_pack_id != null) TK.toPackId = Number(d.to_pack_id);
        if (typeof d.total === 'number') TK.apiN = d.total;
      });
      watch(PATH.ctList, (e) => {
        if (!okEvt(e) || !e.data) return;
        const q = e.query || e.req || {};
        if (!sameTo(q.ct_number)) return;
        if (typeof e.data.total === 'number') TK.apiN = e.data.total;
        (e.data.list || []).forEach((r) => r && r.to_number && TK.scanned.add(L.normId(r.to_number)));
      });
      watch(PATH.ctAdd, (e) => {
        TK.operated = true;
        TK.dirty = true;
        const sid = L.normId(e.req && e.req.to_number);
        if (okEvt(e)) {
          TK.apiN = (TK.apiN || 0) + 1;
          if (sid) TK.scanned.add(sid);
          TK.emit('added', { shipment_id: sid });
        } else TK.emit('failure', { retcode: Number(e.retcode), message: e.message || '' });
      });
      watch(PATH.ctRemove, (e) => {
        if (!okEvt(e)) return;
        TK.apiN = Math.max(0, (TK.apiN || 0) - 1);
        const sid = L.normId(e.req && e.req.to_number);
        if (sid) TK.scanned.delete(sid);
        TK.dirty = true;
        TK.operated = true;
      });
      watch(PATH.ctComplete, (e) => {
        if (!okEvt(e) || !sameTo(e.req && e.req.ct_number)) return;
        TK.completed = true;
        TK.emit('complete', { kind: 'fbs', N: TK.N(), naked: TK.nakedTo === TK.to, to: TK.to });
      });
      [PATH.ctLabel, PATH.ctUpdate].forEach((p) => watch(p, () => {}));
    }

    // interceptor 的無效訂單修復事件（repair-start／repair-end，source:'ext'）
    const offAny = B.onAny((e) => {
      if (!ctx.alive || !e || (e.phase !== 'repair-start' && e.phase !== 'repair-end')) return;
      if (TK.kind !== 'ndd') return;
      if (e.path && e.path !== PATH.add) return; // 只認 order/add 的修復（TO 自動刷取另有路徑）
      TK.touch();
      const rid = e.id || 'repair';
      if (e.phase === 'repair-start') {
        TK.repairs.set(rid, { sid: L.normId((e.data || {}).shipment_id), t: now() });
        TK.repairing = true;
        TK.awaitRepair = null;
        return;
      }
      TK.repairs.delete(rid);
      TK.repairing = TK.repairs.size > 0;
      TK.awaitRepair = null;
      TK.recentRepairEnd = { sid: L.normId((e.data || {}).shipment_id), t: now() };
      const d = e.data || {};
      TK.operated = true;
      TK.dirty = true;
      if (d.ok) {
        const sid = L.normId(d.shipment_id);
        if (sid) TK.scanned.add(sid);
        TK.override = { n: TK.N() + 1 };
        TK.emit('repaired', { shipment_id: sid });
        // P4：照 SPX 上一次的 query 重放一次唯讀 GET（回應會經過上面的 detail 監聽器更新 N）
        const q = B.lastQuery(PATH.detail) || { to_number: TK.to };
        api.get(PATH.detail, q, { timeoutMs: 8000 });
      } else {
        TK.emit('failure', { retcode: Number(d.retcode) || 1501010, message: d.message || '' });
      }
    });
    ctx.cleanup(offAny);

    // 店員的輸入（可信任 keydown）＝活動
    ctx.on(
      doc,
      'keydown',
      (e) => {
        if (!e.isTrusted) return;
        const t = e.target;
        const ord = orderInput(TK.kind);
        const rf = rfidInput();
        if (t !== ord && t !== rf) return;
        TK.touch();
        TK.operated = true;
        TK.emit('typing', {});
        if (e.key === 'Enter' && t === ord) {
          TK.lastEnter = { t: now(), value: L.normId(t.value) };
          TK.emit('enter', TK.lastEnter);
        }
      },
      true
    );

    // SPX 的第一次 detail 可能比我們的訂閱早：1.5 秒內沒看到就自己做一次唯讀 GET
    ctx.timeout(() => {
      if (TK.kind === 'ndd' && TK.apiN === null && TK.to) api.get(PATH.detail, { to_number: TK.to }, { timeoutMs: 8000 });
    }, 1500);
    ctx.interval(() => {
      const t = now();
      if (TK.kind === 'ndd') {
        const dn = readDomN();
        if (dn !== TK.domN) {
          TK.domN = dn;
          TK.touch();
        }
      }
      TK.inflight.forEach((at, id) => t - at > 20000 && TK.inflight.delete(id));
      // 安全網：修復 20 秒還沒有 repair-end（例如頁面環境出錯）就當失敗，避免 pending 永遠卡住
      TK.repairs.forEach((r, id) => {
        if (t - r.t <= 20000) return;
        TK.repairs.delete(id);
        TK.repairing = TK.repairs.size > 0;
        TK.dirty = true;
        TK.emit('failure', { retcode: 1501010, message: '', shipment_id: r.sid });
      });
      if (TK.awaitRepair && t > TK.awaitRepair.until) {
        const a = TK.awaitRepair;
        TK.awaitRepair = null;
        TK.dirty = true;
        TK.emit('failure', { retcode: a.retcode, message: a.message });
      }
    }, 500);
  }

  R.register({
    id: 'packing.tracker',
    match: (u) => RT.NDD_DETAIL.test(u.pathname) || RT.FBS_DETAIL.test(u.pathname),
    enabled: (s) => isOn(s, 'featurePackPauseTTS') || isOn(s, 'featureNextDayEnabled'),
    enter: trackerEnter,
    onRoute(url, ctx) {
      const r = routeId(url);
      if (r && (L.normId(r.id) !== TK.to || r.kind !== TK.kind)) TK.reset(r.kind, r.id);
    },
    leave() {
      TK.active = false;
      TK.listeners.clear();
    },
  });

  // ================================================================
  // 待裝件數 P（NddPendingStore）：被動接收＋節流主動查詢，所有分頁共用 chrome.storage.local.nddPendingCache
  // ================================================================
  const Pending = {
    KEY: 'nddPendingCache',
    async read() {
      return (await lget(this.KEY)) || {};
    },
    async write(patch) {
      const c = await this.read();
      const out = Object.assign({}, c, patch);
      if (patch.failAt) out.failAt = Object.assign({}, c.failAt || {}, patch.failAt);
      await lset({ [this.KEY]: out });
      return out;
    },
    record(kind, total, source) {
      if (typeof total !== 'number' || !isFinite(total)) return Promise.resolve();
      const fa = {};
      fa[kind] = 0;
      return this.write({ [kind]: { P: total, ts: now(), source }, failAt: fa });
    },
    inflightP: {},
    fetch(kind) {
      // 同一分頁同時只有一個查詢（其他呼叫共用同一個 Promise）
      if (!this.inflightP[kind]) this.inflightP[kind] = this._fetch(kind).finally(() => (this.inflightP[kind] = null));
      return this.inflightP[kind];
    },
    async _fetch(kind) {
      const t = now();
      await this.write({ inflightUntil: t + 6000, lastFetchAt: t });
      const r = await api.get(kind === 'hd' ? PATH.hdList : PATH.nddList, kind === 'hd' ? { query_scene: 1 } : {}, { timeoutMs: 8000 });
      if (r.ok && r.data && typeof r.data.total === 'number') {
        await this.write({ [kind]: { P: r.data.total, ts: now(), source: 'api' }, inflightUntil: 0 });
        return r.data.total;
      }
      const fa = {};
      fa[kind] = now();
      await this.write({ [kind]: null, inflightUntil: 0, failAt: fa });
      return null;
    },
    // 停頓播報用：最多等 maxWaitMs；拿不到就用舊值（超過 10 分鐘就不唸 P）
    async get(kind, o) {
      o = o || {};
      const refreshSec = o.refreshSec || 60;
      const maxWait = typeof o.maxWaitMs === 'number' ? o.maxWaitMs : 1500;
      if (this.inflightP[kind]) {
        const v0 = await Promise.race([this.inflightP[kind], sleep(maxWait).then(() => undefined)]);
        if (v0 !== undefined) return v0;
      }
      const c = await this.read();
      const t = now();
      const st = L.pendingFromCache(c, t, kind, { refreshSec });
      if (st.fresh) return st.P;
      if (this.inflightP[kind]) {
        const v1 = await Promise.race([this.inflightP[kind], sleep(maxWait).then(() => undefined)]);
        return v1 !== undefined ? v1 : st.P;
      }
      const throttled = (typeof c.lastFetchAt === 'number' && t - c.lastFetchAt < refreshSec * 1000) || (typeof c.inflightUntil === 'number' && c.inflightUntil > t);
      if (!st.needRefresh || throttled) {
        if (c.inflightUntil > t) {
          // 別的分頁正在查：等一下看看
          const until = t + maxWait;
          while (now() < until) {
            await sleep(200);
            const c2 = await this.read();
            const s2 = L.pendingFromCache(c2, now(), kind, { refreshSec });
            if (s2.fresh) return s2.P;
          }
        }
        return st.P;
      }
      const p = this.fetch(kind);
      const v = await Promise.race([p, sleep(maxWait).then(() => undefined)]);
      if (v !== undefined) return v;
      return st.P;
    },
    async forceRefresh(kind) {
      const c = await this.read();
      if (!L.canForceRefresh(c, now())) return;
      if (c.inflightUntil > now()) return;
      await this.fetch(kind);
    },
    async allDoneSaid(kind) {
      const c = await this.read();
      return !!(c.allDoneSaid && c.allDoneSaid[kind] === L.dayKey(now()));
    },
    async markAllDone(kind) {
      const c = await this.read();
      const a = Object.assign({}, c.allDoneSaid || {});
      a[kind] = L.dayKey(now());
      await this.write({ allDoneSaid: a });
    },
  };

  R.register({
    id: 'packing.pending',
    match: (u) => !RT.KIOSK.test(u.pathname) && root.top === root,
    enabled: (s) => isOn(s, 'featurePackPauseNddPending') || isOn(s, 'featureNddReminderEnabled'),
    enter(ctx) {
      const passive = (kind) => (e) => {
        if (!okEvt(e) || !e.data || typeof e.data.total !== 'number') return;
        const q = e.query || {};
        if (q.pageno != null && Number(q.pageno) !== 1) return;
        Pending.record(kind, e.data.total, isPageEvt(e) ? 'spx' : 'ext');
      };
      ctx.onApi(PATH.nddList, passive('ndd'));
      ctx.onApi(PATH.hdList, passive('hd'));
      if (RT.NDD_LIST.test(ctx.url.pathname)) domFallback(ctx);
    },
    onRoute(url, ctx) {
      if (RT.NDD_LIST.test(url.pathname)) domFallback(ctx);
    },
  });
  // P7：API 沒抓到時才看列表頁的 .pending-ndd-wrapper；標題要像 NDD，或帶 warning 類 class
  function domFallback(ctx) {
    ctx.timeout(async () => {
      if (!RT.NDD_LIST.test(location.pathname)) return;
      const c = await Pending.read();
      const st = L.pendingFromCache(c, now(), 'ndd', { refreshSec: ctx.settings.nddPendingRefreshSec });
      if (st.fresh) return;
      for (const w of doc.querySelectorAll('.pending-ndd-wrapper')) {
        const cnt = w.querySelector('.ndd-count');
        if (!cnt) continue;
        const title = txt(w).replace(txt(cnt), '');
        const warning = !!w.querySelector('[class*="warning"]') || /warning/.test(w.className || '');
        if (!L.pendingWrapperAccept({ title, warning })) continue;
        const n = parseInt(txt(cnt).replace(/[^\d]/g, ''), 10);
        if (isFinite(n)) Pending.record('ndd', n, 'dom');
        return;
      }
    }, 3000);
  }

  // ================================================================
  // 停頓播報（NDD／FBS）
  // ================================================================
  function pauseEnter(kindWanted) {
    return function (ctx) {
      if (TK.kind !== kindWanted) return;
      let speaking = false;
      let pauseLive = false;
      const listener = (type, p) => {
        const s = ctx.settings;
        if (type === 'typing') {
          if (pauseLive && SP) SP.cancelOwner('pack', { keepCurrent: false });
          return;
        }
        if (type === 'failure') {
          if (!isOn(s, 'featurePackFailureTTS')) return;
          const fr = L.failureReason(p.retcode, p.message, { dup: false, autoScan: false });
          if (!fr.speak) return;
          say(L.buildFailureSentence(fr.reason, TK.N(), TK.kind), { key: 'pack-fail|' + now(), priority: 2 });
          return;
        }
        if (type === 'complete') {
          say(L.buildCompleteSentence(p.N, { naked: p.naked, kind: p.kind }), { key: 'pack-done|' + p.to, priority: 3, ttlMs: 30000 });
          if (p.kind === 'ndd' && isOn(s, 'featurePackPauseNddPending')) Pending.forceRefresh(TK.toType === 5 ? 'hd' : 'ndd');
          return;
        }
        if (type === 'enter' && TK.kind === 'ndd') frontendErrorWatch(ctx, p);
      };
      TK.listeners.add(listener);
      ctx.cleanup(() => TK.listeners.delete(listener));

      ctx.interval(async () => {
        if (speaking) return;
        const s = ctx.settings;
        const t = now();
        const st = L.shouldSpeak(
          {
            lastActivity: TK.lastActivity,
            pauseMs: (s.packPauseSec || 3) * 1000,
            pending: TK.pending(),
            dirty: TK.dirty,
            modalOpen: anyModalOpen(),
            created: TK.created(),
            toType: TK.toType,
            operated: TK.operated,
            visible: doc.visibilityState !== 'hidden',
            completed: TK.completed,
          },
          t
        );
        if (!st.ok) return;
        speaking = true;
        TK.dirty = false;
        const startedAct = TK.lastActivity;
        try {
          const N = TK.N();
          const kind = TK.kind === 'fbs' ? 'fbs' : Number(TK.toType) === 5 ? 'hd' : 'ndd';
          const pendingOn = kind !== 'fbs' && isOn(s, 'featurePackPauseNddPending');
          let P = null;
          let allDoneSaid = false;
          if (pendingOn && N > 0) {
            P = await Pending.get(kind, { refreshSec: s.nddPendingRefreshSec, maxWaitMs: 1500 });
            if (P === 0) allDoneSaid = await Pending.allDoneSaid(kind);
          }
          if (!ctx.alive) return;
          if (TK.lastActivity !== startedAct) {
            TK.dirty = true; // 查詢期間店員又動了：下次再唸
            return;
          }
          const out = L.buildPauseSentence({ to: TK.to, N, kind, P, pendingOn, sayDest: isOn(s, 'packPauseSayDest'), dest: TK.dest, firstSpeak: !TK.spokenDest, allDoneSaid });
          if (out.destSpoken) TK.spokenDest = true;
          if (out.allDone) Pending.markAllDone(kind);
          pauseLive = true;
          say(out.text, { key: 'pack-pause|' + TK.to + '|' + t }).then(() => (pauseLive = false));
        } finally {
          speaking = false;
        }
      }, 500);
    };
  }
  // P12：order_no 按 Enter 後 300ms 內沒有 order/add start，而且 800ms 內出現錯誤 toast → 唸出來
  function frontendErrorWatch(ctx, ev) {
    const dup = TK.scanned.has(ev.value);
    const w = D.watchToast({ type: 'error', timeoutMs: 800, ctx });
    w.promise.then((hit) => {
      if (!hit || !ctx.alive) return;
      if (TK.lastAddStartAt >= ev.t) return; // 有打 API：失敗由 API 結果處理
      if (now() - ev.t < 300) {
        // 太快：等滿 300ms 確認沒有 order/add
        return sleep(300 - (now() - ev.t)).then(() => (TK.lastAddStartAt >= ev.t ? null : speakFrontend(ctx, hit, dup)));
      }
      speakFrontend(ctx, hit, dup);
    });
  }
  function speakFrontend(ctx, hit, dup) {
    TK.dirty = true;
    if (!isOn(ctx.settings, 'featurePackFailureTTS')) return;
    const fr = L.failureReason(null, hit.text, { dup, frontend: true });
    say(L.buildFailureSentence(fr.reason, TK.N(), TK.kind), { key: 'pack-fail|' + now(), priority: 2 });
  }

  R.register({
    id: 'packing.pause',
    match: (u) => RT.NDD_DETAIL.test(u.pathname),
    enabled: (s) => isOn(s, 'featurePackPauseTTS'),
    enter: pauseEnter('ndd'),
  });
  R.register({
    id: 'packing.pauseFbs',
    match: (u) => RT.FBS_DETAIL.test(u.pathname),
    enabled: (s) => isOn(s, 'featurePackPauseFbs'),
    enter: pauseEnter('fbs'),
  });

  // ---------- 標準配送 Scan TO（P11） ----------
  R.register({
    id: 'packing.pauseBoxTo',
    match: (u) => RT.BOXTO_SCAN.test(u.pathname),
    enabled: (s) => isOn(s, 'featurePackPauseBoxTo'),
    enter(ctx) {
      const st = { set: new Set(), inflight: new Map(), dirty: false, operated: false, lastActivity: now() };
      let speaking = false;
      const domN = () => {
        const el = doc.querySelector('.list-wrapper .list-info .right') || doc.querySelector('.list-info .right');
        if (!el) return null;
        const n = parseInt(txt(el).replace(/[^\d]/g, ''), 10);
        return isFinite(n) ? n : null;
      };
      [PATH.boxCheck, PATH.boxScan, PATH.boxCreateScan].forEach((p) =>
        ctx.onApi(p, (e) => {
          if (isPageEvt(e)) {
            if (e.phase === 'start') st.inflight.set(e.id, now());
            else if (e.phase === 'end') st.inflight.delete(e.id);
          }
          st.lastActivity = now();
          if (e.phase !== 'end') return;
          st.operated = true;
          st.dirty = true;
          if (okEvt(e)) {
            const to = L.normId((e.data && e.data.to_number) || (e.req && e.req.to_number));
            if (p !== PATH.boxCheck && to) st.set.add(to);
          } else if (isOn(ctx.settings, 'featurePackFailureTTS')) {
            say(L.boxToFailureSentence(e.message), { key: 'boxto-fail|' + now(), priority: 2 });
          }
        })
      );
      ctx.on(
        doc,
        'keydown',
        (e) => {
          if (!e.isTrusted || !e.target || !e.target.closest || !e.target.closest('.form-wrapper')) return;
          if (e.target.tagName !== 'INPUT') return;
          st.lastActivity = now();
          st.operated = true;
        },
        true
      );
      ctx.interval(() => {
        if (speaking) return;
        const t = now();
        st.inflight.forEach((at, id) => t - at > 20000 && st.inflight.delete(id));
        const ok = L.shouldSpeak({ lastActivity: st.lastActivity, pauseMs: (ctx.settings.packPauseSec || 3) * 1000, pending: st.inflight.size, dirty: st.dirty, modalOpen: anyModalOpen(), created: true, operated: st.operated, visible: doc.visibilityState !== 'hidden' }, t);
        if (!ok.ok) return;
        st.dirty = false;
        const dn = domN();
        const N = dn != null ? dn : st.set.size;
        speaking = true;
        say(L.buildPauseSentence({ kind: 'boxto', N }).text, { key: 'boxto-pause|' + t }).finally(() => (speaking = false));
      }, 500);
    },
  });

  // ================================================================
  // 裝箱模式（box9999／smart／manual）＋裸箱自動選「不綁定」
  // ================================================================
  function flowEnter(ctx) {
    const F = { armedUntil: 0, lockTo: '', lockUntil: 0, lastNoRfidSeen: 0, handled: new WeakSet(), manualWant: false, busy: false };
    const s = () => ctx.settings;
    const mode = () => (s().nextDayPackMode || 'box9999');
    const nakedRe = () => L.compileRe(s().nakedBoxPattern, '^BOX9{6,}$');
    const rfidRe = () => L.compileRe(s().rfidPattern, '^BOX[0-9A-Z]{6,}$');
    const stop = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
    };
    const sayEmpty = () => {
      if (UI) UI.beep('error');
      say('還沒有包裹，不能結箱', { key: 'pack-empty', priority: 2 });
    };

    function checkModal() {
      const m = noRfidModal();
      if (!m) return;
      F.lastNoRfidSeen = now();
      if (now() > F.armedUntil || F.handled.has(m)) return;
      const btns = Array.from(m.querySelectorAll('button'));
      const idx = L.pickProceedButton(btns.map((b) => ({ text: txt(b), danger: /danger/.test(b.className || '') })));
      if (idx < 0) return;
      F.handled.add(m);
      F.armedUntil = 0;
      btns[idx].click();
    }
    ctx.onDom(checkModal);
    ctx.interval(checkModal, 250);

    async function nakedComplete(reason) {
      if (F.busy) return;
      F.busy = true;
      try {
        // 掃描槍常常緊接在最後一件後面刷裸箱碼：最多等 3 秒讓 order/add 結束
        if (TK.pending() > 0) await D.waitFor(() => TK.pending() === 0, { timeoutMs: 3000, ctx, intervalMs: 100 });
        if (!ctx.alive) return;
        const t = now();
        const chk = L.canAutoComplete({ created: TK.created(), toType: TK.toType, pending: TK.pending(), modalOpen: anyModalOpen(), N: TK.N(), lockTo: F.lockTo, lockUntil: F.lockUntil, now: t, to: TK.to });
        if (!chk.ok) {
          if (chk.why === 'empty') sayEmpty();
          else if (chk.why !== 'locked') toast('無法自動結箱（' + chk.why + '），請看畫面', 'error');
          return;
        }
        F.lockTo = TK.to;
        F.lockUntil = t + L.COMPLETE_LOCK_MS;
        TK.nakedTo = TK.to;
        const rf = rfidInput();
        if (rf && rf.value) D.setValue(rf, ''); // 絕不送假的 RFID
        F.armedUntil = isOn(s(), 'featureNakedBoxAutoProceed') ? t + L.AUTO_PROCEED_MS : 0;
        await sleep(0);
        const btn = completeButton();
        if (btn && !isDisabled(btn)) btn.click();
        else if (rf && !rf.disabled) D.pressEnter(rf);
        else {
          toast('找不到完成鈕，請手動完成', 'error');
          return;
        }
        [0, 60, 200, 500].forEach((ms) => ctx.timeout(checkModal, ms));
        void reason;
      } finally {
        F.busy = false;
      }
    }

    // 刷入攔截（capture，比 SPX 的 React root 早）
    ctx.on(
      doc,
      'keydown',
      (e) => {
        if (!e.isTrusted) return;
        const t = e.target;
        const ord = orderInput(TK.kind);
        const rf = rfidInput();
        if (t === rf && (e.key === 'Enter' || e.key === 'Tab')) {
          if (!nakedRe().test(L.normId(rf.value))) return;
          stop(e);
          D.setValue(rf, '');
          if (TK.N() > 0) nakedComplete('rfid-field');
          else sayEmpty();
          return;
        }
        if (t !== ord || e.key !== 'Enter') return;
        const c = L.classifyScan(ord.value, scanOpts());
        if (c.kind === 'pass' || c.kind === 'empty') return;
        stop(e);
        D.setValue(ord, '');
        routeSpecial(c);
      },
      true
    );
    function scanOpts() {
      return { nakedRe: nakedRe(), rfidRe: rfidRe(), N: TK.N(), scannedSet: TK.scanned, mode: mode(), field: TK.kind };
    }
    // 裸箱碼／RFID／重複刷第一件：一律走我們自己的安全流程（絕不把裸箱碼送進 SPX）
    function routeSpecial(c) {
      const rf = rfidInput();
      if (c.kind === 'naked' || c.kind === 'repeat-single') nakedComplete(c.kind);
      else if (c.kind === 'naked-empty' || c.kind === 'rfid-empty') sayEmpty();
      else if (c.kind === 'rfid') {
        if (!rf || rf.disabled) return sayEmpty();
        D.setValue(rf, c.value);
        setTimeout(() => D.pressEnter(rf), 0); // SPX 原本「RFID 欄按 Enter 就完成並帶 rfid」
      }
    }

    // ---------- 「掃碼偵測」單一輸入框（packScanBoxEnabled；對齊 SPX Point 的 all_pack_input） ----------
    function scanBoxWanted(row) {
      if (!isOn(s(), 'packScanBoxEnabled') || !TK.active || TK.completed) return false;
      return !!row || TK.created(); // 出現後就留著，避免請求中輸入框暫時 disabled 造成閃爍
    }
    function flashErr(row) {
      if (!row) return;
      row.classList.add('sat-pack-scan--err');
      ctx.timeout(() => row.classList.remove('sat-pack-scan--err'), 900);
    }
    function refocusBox(inp, ms) {
      ctx.timeout(() => {
        if (!inp.isConnected || anyModalOpen()) return;
        const a = doc.activeElement;
        if (a && a !== inp && a !== doc.body && a !== doc.documentElement && a !== orderInput(TK.kind) && a !== rfidInput()) return;
        D.focus(inp);
      }, ms);
    }
    function scanFromBox(row, inp, raw) {
      TK.touch();
      TK.operated = true;
      TK.emit('typing', {});
      const c = L.scanBoxRoute(raw, scanOpts());
      if (c.kind === 'empty') return;
      if (c.kind !== 'pass') {
        if (c.kind === 'naked-empty' || c.kind === 'rfid-empty') flashErr(row);
        routeSpecial(c);
        refocusBox(inp, 300);
        return;
      }
      const ord = orderInput(TK.kind);
      if (!ord || ord.disabled) {
        flashErr(row);
        if (UI) UI.beep('error');
        toast('現在不能刷入包裹，請看畫面', 'error');
        return;
      }
      // 交給 SPX 自己的包裹欄：填值＋Enter（跟店員手刷一樣，由 SPX 送出 order/add）
      D.setValue(ord, c.value);
      TK.lastEnter = { t: now(), value: c.value };
      TK.emit('enter', TK.lastEnter);
      D.pressEnter(ord);
      refocusBox(inp, 300);
    }
    function renderScanBox() {
      let row = doc.getElementById('sat-pack-scan');
      if (!scanBoxWanted(row)) {
        if (row) row.remove();
        return;
      }
      if (row && row.isConnected) return;
      const ord = orderInput(TK.kind);
      const anchor = doc.querySelector('.ssc-react-form-item[data-name="to_pack_id"]') || (ord && ord.closest('.ssc-react-form-item, [class*="form-item"]'));
      if (!anchor || !anchor.parentElement) return;
      ensurePackCss();
      row = doc.createElement('div');
      row.id = 'sat-pack-scan';
      const lab = doc.createElement('label');
      lab.className = 'sat-pack-scan__label';
      lab.htmlFor = 'sat-pack-scan-input';
      lab.textContent = '掃碼偵測';
      const inp = doc.createElement('input');
      inp.id = 'sat-pack-scan-input';
      inp.className = 'sat-pack-scan__input';
      inp.type = 'text';
      inp.autocomplete = 'off';
      inp.spellcheck = false;
      inp.placeholder = '直接刷入包裹跟RFID完成裝箱';
      const anim = doc.createElement('span');
      anim.className = 'sat-pack-scan__anim';
      anim.setAttribute('aria-hidden', 'true');
      ['sat-pack-scan__box', 'sat-pack-scan__lid', 'sat-pack-scan__beam'].forEach((c) => {
        const x = doc.createElement('span');
        x.className = c;
        anim.appendChild(x);
      });
      row.append(lab, inp, anim);
      inp.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.isComposing || !e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        const v = inp.value;
        inp.value = '';
        scanFromBox(row, inp, v);
      });
      // 對方的 pack_to_focue_blur：焦點掉到空白處時 1 秒後拉回（點到別的欄位／按鈕就不搶）
      inp.addEventListener('blur', (e) => {
        if (e.relatedTarget && e.relatedTarget !== doc.body) return;
        refocusBox(inp, 1000);
      });
      anchor.parentElement.insertBefore(row, anchor);
      ctx.el(row);
      D.focus(inp);
    }
    ctx.onDom(renderScanBox);
    ctx.interval(renderScanBox, 1000);
    renderScanBox();

    // P6：店員手動按完成、RFID 空白 → 只有開了獨立開關（box9999）才自動 Proceed
    ctx.on(
      doc,
      'click',
      (e) => {
        if (!e.isTrusted) return;
        const b = e.target && e.target.closest && e.target.closest('button');
        if (!b || !L.COMPLETE_TEXT_RE.test(txt(b))) return;
        const rf = rfidInput();
        // RFID 欄裡是裸箱碼（沒有 Enter 後綴的掃描槍／手打）：不論模式都攔下，絕不讓 SPX 把它當 rfid 送出
        if (rf && rf.value && nakedRe().test(L.normId(rf.value))) {
          stop(e);
          D.setValue(rf, '');
          if (TK.N() > 0) nakedComplete('complete-click');
          else sayEmpty();
          return;
        }
        if (mode() !== 'box9999' || !isOn(s(), 'nextDayManualCompleteAutoProceed')) return;
        if (rf && rf.value) return;
        F.armedUntil = now() + L.AUTO_PROCEED_MS;
        TK.nakedTo = TK.to;
      },
      true
    );

    // P5：舊行為「點 RFID 欄就裸箱完成」，只認可信任的 pointerdown／Tab
    ctx.on(
      doc,
      'focusin',
      (e) => {
        const rf = rfidInput();
        if (!rf || e.target !== rf || TK.kind !== 'ndd') return;
        if (mode() !== 'box9999' || !isOn(s(), 'nextDayPackLegacyFocus')) return;
        if (D.isProgrammaticFocus(rf) || !D.recentTrustedIntent(rf, 300)) return;
        if (now() - F.lastNoRfidSeen < 3000) return;
        if (TK.N() <= 0) return;
        nakedComplete('legacy-focus');
      },
      true
    );

    // manual：切換鈕＋裸箱狀態下加件成功、N 變成 1 就自動完成
    const listener = (type) => {
      if (type === 'added' && mode() === 'manual' && s().featureOneItemPerBoxEnabled) F.manualWant = true;
    };
    TK.listeners.add(listener);
    ctx.cleanup(() => TK.listeners.delete(listener));
    ctx.interval(() => {
      if (!F.manualWant || TK.pending() > 0) return;
      if (TK.N() === 1) {
        F.manualWant = false;
        nakedComplete('manual');
      } else if (TK.N() > 1) F.manualWant = false;
    }, 200);

    // 「裝物流箱／裝裸箱」切換鈕（對齊 SPX Point 的 Switch_boxing_mode：按鈕文字＝目前模式，放在詳細頁標題旁）
    function renderToggle() {
      const title = doc.querySelector('.ssc-react-detail-area-title');
      const bc = doc.querySelector('.ssc-breadcrumb');
      let btn = doc.getElementById('sat-pack-mode-toggle');
      if (mode() !== 'manual' || TK.kind !== 'ndd' || !(title || bc)) {
        if (btn) btn.remove();
        return;
      }
      if (!btn) {
        ensurePackCss();
        btn = doc.createElement('button');
        btn.type = 'button';
        btn.id = 'sat-pack-mode-toggle';
        btn.className = 'sat-pack-mode-toggle';
        btn.addEventListener('click', () => S.set('featureOneItemPerBoxEnabled', !ctx.settings.featureOneItemPerBoxEnabled));
        if (title) title.appendChild(btn);
        else bc.insertAdjacentElement('afterend', btn);
        ctx.el(btn);
      }
      const naked = !!s().featureOneItemPerBoxEnabled;
      const label = naked ? '裝裸箱' : '裝物流箱';
      if (btn.textContent !== label) btn.textContent = label;
      btn.title = naked ? '點我切換[裝物流箱]模式（一般物流箱，刷 RFID 結箱）' : '點我切換[裝裸箱]模式（一件一箱，刷一件就自動結箱）';
      btn.setAttribute('aria-pressed', naked ? 'true' : 'false');
    }
    ctx.onDom(renderToggle);
    renderToggle();
    flowCtx = { ctx, renderToggle, renderScanBox };
  }
  let flowCtx = null;
  R.register({
    id: 'packing.flow',
    match: (u) => RT.NDD_DETAIL.test(u.pathname) || RT.FBS_DETAIL.test(u.pathname),
    enabled: (s) => isOn(s, 'featureNextDayEnabled'),
    enter: flowEnter,
    onSettings() {
      if (flowCtx) {
        flowCtx.renderToggle();
        flowCtx.renderScanBox();
      }
    },
    leave() {
      flowCtx = null;
    },
  });

  // ================================================================
  // 自動切換包裝（P8）
  // ================================================================
  let lastPackList = null;
  function triedSet() {
    return new Set(ss.get('sat.autopack.tried') || []);
  }
  function writePrevPackType(s) {
    const id = Number(s.nextDayAutoPackId) || 0;
    if (!id) return;
    try {
      root.localStorage.setItem('previous_pack_type', JSON.stringify({ to_pack_id: id, to_pack_name: String(s.nextDayAutoPackName || '') }));
    } catch (_) {
      /* 忽略 */
    }
  }
  function packSelectEnabled() {
    const w = doc.querySelector('[data-name="to_pack_id"]');
    if (!w) return false;
    const c = w.querySelector('select, input, [class*="select"]');
    if (!c) return false;
    if (isDisabled(c) || w.querySelector('[disabled], [class*="disabled"]')) return false;
    return true;
  }
  function autopackEnter(ctx) {
    ctx.onApi(PATH.packList, (e) => {
      if (okEvt(e) && e.data && Array.isArray(e.data.list)) {
        lastPackList = e.data.list.map((p) => ({ id: Number(p.id), pack_name: String(p.pack_name || ''), pack_status: Number(p.pack_status) }));
        renderPicker(ctx);
      }
    });
    ctx.on(
      doc,
      'click',
      (e) => {
        if (!RT.NDD_LIST.test(location.pathname)) return;
        const b = e.target && e.target.closest && e.target.closest('button');
        if (b && L.CREATE_PACK_RE.test(txt(b))) writePrevPackType(ctx.settings);
      },
      true
    );
    autopackRoute(ctx);
    ctx.onDom(() => renderPicker(ctx));
    ctx.interval(() => remedy(ctx), 500);
  }
  function autopackRoute(ctx) {
    const r = routeId(curUrl());
    if (r && r.page === 'list' && r.kind === 'ndd') writePrevPackType(ctx.settings);
  }
  function renderPicker(ctx) {
    const r = routeId(curUrl());
    let el = doc.getElementById('sat-autopack-picker');
    if (!r || r.page !== 'detail' || !lastPackList) {
      if (el) el.remove();
      return;
    }
    const bc = doc.querySelector('.ssc-breadcrumb');
    if (!bc) return;
    const s = ctx.settings;
    const idKey = r.kind === 'fbs' ? 'fbsAutoPackId' : 'nextDayAutoPackId';
    const nameKey = r.kind === 'fbs' ? 'fbsAutoPackName' : 'nextDayAutoPackName';
    const avail = lastPackList.filter((p) => p.pack_status === 1);
    const sig = JSON.stringify(avail) + '|' + s[idKey];
    if (el && el.dataset.sig === sig) return;
    if (!el) {
      el = doc.createElement('span');
      el.id = 'sat-autopack-picker';
      el.className = 'sat-toolbar sat-autopack';
      bc.insertAdjacentElement('afterend', el);
      ctx.el(el);
    }
    el.dataset.sig = sig;
    const lab = doc.createElement('span');
    lab.textContent = '指定包裝：';
    const sel = doc.createElement('select');
    sel.className = 'sat-autopack__select';
    const sug = L.suggestPack(avail);
    const cur = Number(s[idKey]) || 0;
    avail.forEach((p) => {
      const o = doc.createElement('option');
      o.value = String(p.id);
      o.textContent = p.pack_name + (sug && sug.id === p.id ? '（建議）' : '') + (cur === p.id ? '（目前設定）' : '');
      sel.appendChild(o);
    });
    const pre = avail.some((p) => p.id === cur) ? cur : sug ? sug.id : avail[0] && avail[0].id;
    if (pre != null) sel.value = String(pre);
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'sat-btn sat-autopack__set';
    btn.textContent = '設定';
    btn.addEventListener('click', async () => {
      const id = Number(sel.value) || 0;
      const p = avail.find((x) => x.id === id);
      if (!p) return;
      const res = await S.setMany({ [idKey]: id, [nameKey]: p.pack_name });
      toast(res && res.ok !== false ? '已設定指定包裝：' + p.pack_name : '設定失敗', res && res.ok !== false ? 'success' : 'error');
    });
    el.replaceChildren(lab, sel, btn);
  }
  let remedyBusy = false;
  async function remedy(ctx) {
    if (remedyBusy || !TK.active) return;
    const url = curUrl();
    const r = routeId(url);
    if (!r || r.page !== 'detail' || L.normId(r.id) !== TK.to) return;
    const s = ctx.settings;
    const target = Number(r.kind === 'fbs' ? s.fbsAutoPackId : s.nextDayAutoPackId) || 0;
    if (!target || TK.apiN === null) return;
    const tried = triedSet();
    const dec = L.autoPackDecision({
      hasCreateMode: url.searchParams.get('mode') === 'create',
      selectEnabled: packSelectEnabled(),
      N: TK.N(),
      currentPackId: TK.toPackId,
      targetId: target,
      tried: tried.has(TK.to),
      packList: lastPackList,
      toType: TK.toType,
    });
    if (!dec.go) return;
    remedyBusy = true;
    tried.add(TK.to);
    ss.set('sat.autopack.tried', Array.from(tried).slice(-50));
    try {
      const res =
        r.kind === 'fbs'
          ? await api.post(PATH.ctUpdate, { ct_number: TK.to, to_pack_id: target })
          : await api.post(PATH.update, { to_number: TK.to, to_pack_id: target, to_pack_name: dec.packName });
      if (res.ok) {
        if (r.kind === 'ndd') {
          try {
            root.localStorage.setItem('previous_pack_type', JSON.stringify({ to_pack_id: target, to_pack_name: dec.packName }));
          } catch (_) {
            /* 忽略 */
          }
        }
        // 直接呼叫不會更新 React 狀態：N==0，重新載入不會丟資料
        root.location.reload();
      } else {
        say('切換包裝失敗', { key: 'pack-autopack-fail', priority: 2 });
      }
    } finally {
      remedyBusy = false;
    }
  }
  R.register({
    id: 'packing.autopack',
    match: (u) => RT.NDD_LIST.test(u.pathname) || RT.NDD_DETAIL.test(u.pathname) || RT.FBS_DETAIL.test(u.pathname),
    enabled: (s) => isOn(s, 'featureNextDayAutoPackType'),
    enter: autopackEnter,
    onRoute(url, ctx) {
      autopackRoute(ctx);
      renderPicker(ctx);
    },
  });

  // ================================================================
  // 下一筆流程 NextPackController（P1／P2／P3）
  // ================================================================
  const NP_KEY = 'sat.packNext';
  const LIST_PATH = { ndd: '/outbound-management/pack-to', fbs: '/outbound-management/pack-seller-to/list' };
  const NP = {
    arm: null,
    armPath: '',
    packListAt: 0,
    apolloAt: 0,
    lastCreateClickAt: 0,
    keys: [],
    runToken: 0,
    load() {
      const st = ss.get(NP_KEY);
      if (st && now() - st.since > 20000) {
        ss.set(NP_KEY, null);
        return null;
      }
      return st;
    },
    save(st) {
      ss.set(NP_KEY, st);
    },
  };
  function findCreateButton() {
    const pref = Array.from(doc.querySelectorAll('.ssc-pro-table-tool-btn-wrap button'));
    const all = pref.concat(Array.from(doc.querySelectorAll('button')));
    return (
      all.find((b) => {
        if (D.isOurs(b) || !visible(b) || isDisabled(b)) return false;
        if (!L.CREATE_PACK_RE.test(txt(b))) return false;
        const cls = b.className || '';
        if (/loading/.test(cls) || b.querySelector('[class*="loading"]')) return false;
        return true;
      }) || null
    );
  }
  function nextEnter(ctx) {
    NP.arm = null;
    const s = () => ctx.settings;
    // 只算「回列表之後才送出」的請求：用 start 的時間記下，end 時回填（舊頁面還沒回來的請求不算）
    const startedAt = new Map();
    const stamp = (e) => {
      if (e.phase === 'start') startedAt.set(e.id, now());
      const t0 = startedAt.get(e.id);
      if (e.phase === 'end') startedAt.delete(e.id);
      return t0 || 0;
    };
    ctx.onApi(PATH.packList, (e) => {
      const t0 = stamp(e);
      if (e.phase === 'end') NP.packListAt = t0;
    });
    ctx.onApi(PATH.apollo, (e) => {
      const t0 = stamp(e);
      if (e.phase !== 'end') return;
      const k = (e.query && e.query.key) || (e.req && e.req.key);
      if (k && k !== 'app_conf.pack_to_scan_page_revamp') return;
      NP.apolloAt = t0;
      ss.set('sat.packNext.apolloSeen', 1);
    });
    const onComplete = (kind) => (e) => {
      if (!okEvt(e) || !isOn(s(), 'featureNextDayAutoStartEnabled')) return;
      const r = routeId(curUrl());
      if (!r || r.page !== 'detail' || r.kind !== kind) return;
      const reqTo = e.req && (kind === 'fbs' ? e.req.ct_number : e.req.to_number);
      if (reqTo && L.normId(reqTo) !== L.normId(r.id)) return;
      NP.arm = L.nextPackArm(null, { to: r.id, kind, now: now() });
      NP.armPath = location.pathname;
    };
    ctx.onApi(PATH.complete, onComplete('ndd'));
    ctx.onApi(PATH.ctComplete, onComplete('fbs'));
    const curArmCtx = () => {
      const r = routeId(curUrl());
      return r && r.page === 'detail' ? { to: r.id, kind: r.kind, now: now() } : null;
    };
    const fire = (kind) => {
      if (kind === 'ndd' && isOn(s(), 'featureNextDayNDDModeEnabled')) doc.dispatchEvent(new CustomEvent('ndd-complete-task'));
      requestStart(ctx, 'auto', kind, null);
    };
    // 主要訊號：成功 toast（.ssc-react-message 帶成功圖示，文字符合 print success／列印成功）
    D.watchToast({
      type: 'success',
      pattern: L.PRINT_SUCCESS_RE,
      ctx,
      onMatch: () => {
        const c = curArmCtx();
        if (!c) return;
        const res = L.nextPackConsume(NP.arm, Object.assign({ signal: 'toast' }, c));
        if (!res.fire) return;
        NP.arm = res.arm;
        fire(c.kind);
      },
    });
    // 錯誤 toast 一律記時間（bridge 的 end 事件可能比 SPX 顯示 toast 晚到）
    let lastErrToastAt = 0;
    D.watchToast({ type: 'error', ctx, onMatch: () => (lastErrToastAt = now()) });
    // 備援：label/print 成功，而且 2.5 秒內沒有錯誤 toast（沒上膛一律不理會）
    const onLabel = (kind) => (e) => {
      if (!okEvt(e)) return;
      const c = curArmCtx();
      if (!c || c.kind !== kind) return;
      const res = L.nextPackConsume(NP.arm, Object.assign({ signal: 'label' }, c));
      if (!res.wait) return;
      const tl = now();
      ctx.timeout(() => {
        const c2 = curArmCtx();
        if (!c2) return;
        const hit = lastErrToastAt >= tl - 800;
        const r2 = L.nextPackConsume(NP.arm, Object.assign({ signal: 'label', waited: true, errorToast: !!hit }, c2));
        if (!r2.fire) return;
        NP.arm = r2.arm;
        fire(c2.kind);
      }, res.wait);
    };
    ctx.onApi(PATH.label, onLabel('ndd'));
    ctx.onApi(PATH.ctLabel, onLabel('fbs'));

    // 觸發 B：列表頁掃描即開始（焦點不在輸入框，300ms 內 ≥6 字元＋Enter）
    ctx.on(
      doc,
      'keydown',
      (e) => {
        if (!e.isTrusted || !RT.NDD_LIST.test(location.pathname) || !isOn(s(), 'featureNextDayScanToStart')) return;
        const a = doc.activeElement;
        if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable)) {
          NP.keys = [];
          return;
        }
        if (e.key === 'Enter') {
          NP.keys.push({ key: 'Enter', t: now() });
          const res = L.isScannerBurst(NP.keys.slice(-60));
          NP.keys = [];
          if (!res.burst) return;
          e.preventDefault();
          let carry = null;
          if (isOn(s(), 'nextDayScanToStartCarry')) {
            const c = L.classifyScan(res.value, { nakedRe: L.compileRe(s().nakedBoxPattern, '^BOX9{6,}$'), rfidRe: L.compileRe(s().rfidPattern, '^BOX[0-9A-Z]{6,}$'), N: 0, mode: 'smart' });
            if (c.kind === 'pass') carry = c.value;
          }
          if (requestStart(ctx, 'scan', 'ndd', carry)) say('開始裝箱', { key: 'pack-start', priority: 1 });
        } else if (e.key && e.key.length === 1) {
          NP.keys.push({ key: e.key, t: now() });
          if (NP.keys.length > 80) NP.keys.splice(0, 40);
        }
      },
      true
    );
    nextRoute(ctx, curUrl());
  }
  function requestStart(ctx, source, kind, carry) {
    const st = NP.load();
    if (st && st.state !== 'idle' && now() - st.since < 5000) return false; // startLock
    NP.save({ state: 'returning', kind, since: now(), source, carry: carry || null });
    const r = routeId(curUrl());
    if (r && r.page === 'list' && r.kind === kind) {
      nextRoute(ctx, curUrl());
      return true;
    }
    const menu = doc.querySelector('.submenu-item.ssc-menu-item-selected') || doc.querySelector('.ssc-menu-item-selected');
    if (menu) menu.click();
    ctx.timeout(() => {
      const r2 = routeId(curUrl());
      const st2 = NP.load();
      if (st2 && st2.state === 'returning' && !(r2 && r2.page === 'list' && r2.kind === kind)) root.location.assign(LIST_PATH[kind]);
    }, menu ? 1500 : 0);
    return true;
  }
  function nextRoute(ctx, url) {
    const r = routeId(url);
    if (NP.arm && location.pathname !== NP.armPath) NP.arm = null; // 離開詳細頁就失效
    const st = NP.load();
    if (!r) return;
    if (r.page === 'old') {
      if (st && st.state === 'creating') NP.save(null);
      toastOnce('sat.pack.oldNotice', '此門市使用舊版裝箱頁，自動流程不支援');
      return;
    }
    if (!st) return;
    if (r.page === 'list' && st.state === 'returning' && st.kind === r.kind) runCreate(ctx, r.kind);
    else if (r.page === 'detail' && st.state === 'creating') {
      NP.save(null);
      if (st.carry && r.kind === 'ndd') carryIn(ctx, st.carry);
    }
  }
  async function runCreate(ctx, kind) {
    const token = ++NP.runToken;
    const arrivedAt = now() - 800; // 1 秒保底輪詢才偵測到換頁時，列表頁的請求可能已經先送出
    const apolloSeen = !!ss.get('sat.packNext.apolloSeen');
    await Promise.all([
      D.waitFor(() => NP.packListAt >= arrivedAt, { timeoutMs: 3000, ctx, intervalMs: 50 }),
      apolloSeen ? D.waitFor(() => NP.apolloAt >= arrivedAt, { timeoutMs: 3000, ctx, intervalMs: 50 }) : Promise.resolve(true),
    ]);
    await sleep(400);
    if (!ctx.alive || token !== NP.runToken) return;
    const btn = await D.waitFor(findCreateButton, { timeoutMs: 3000, ctx, intervalMs: 100 });
    if (!ctx.alive || token !== NP.runToken) return;
    const st = NP.load();
    if (!st || st.state !== 'returning') return;
    if (!btn) {
      NP.save(null);
      toast('找不到「Create Pack」按鈕，請手動開始', 'error');
      return;
    }
    const last = Math.max(NP.lastCreateClickAt, Number(ss.get('sat.packNext.lastClick')) || 0);
    if (now() - last < 3000) return; // 列表頁 3 秒內只按一次
    NP.lastCreateClickAt = now();
    ss.set('sat.packNext.lastClick', NP.lastCreateClickAt);
    NP.save(Object.assign({}, st, { state: 'creating', since: now() }));
    btn.click();
  }
  async function carryIn(ctx, value) {
    const inp = await D.waitFor(() => {
      const i = orderInput('ndd');
      return i && !i.disabled ? i : null;
    }, { timeoutMs: 8000, ctx });
    if (!inp || !ctx.alive) return;
    D.setValue(inp, value);
    D.pressEnter(inp);
  }
  R.register({
    id: 'packing.next',
    match: (u) => ['NDD_DETAIL', 'NDD_LIST', 'NDD_OLD', 'FBS_DETAIL', 'FBS_LIST'].some((k) => RT[k].test(u.pathname)),
    enabled: (s) => isOn(s, 'featureNextDayAutoStartEnabled') || isOn(s, 'featureNextDayScanToStart'),
    enter: nextEnter,
    onRoute(url, ctx) {
      nextRoute(ctx, url);
    },
    leave() {
      NP.arm = null;
    },
  });

  // ---------- 舊版 Vue NDD 詳細頁（P13） ----------
  R.register({
    id: 'packing.oldNotice',
    match: (u) => RT.NDD_OLD.test(u.pathname),
    enabled: (s) => isOn(s, 'featureNextDayEnabled') || isOn(s, 'featurePackPauseTTS'),
    enter() {
      toastOnce('sat.pack.oldNotice', '此門市使用舊版裝箱頁，裝箱自動化與停頓播報不支援');
    },
  });

  // ================================================================
  // NDD／店到宅未打包提醒（§5、P14）
  // ================================================================
  const REM_KEY = 'nddReminderCache';
  const BELL_KEY = 'nddBellDone';
  async function fetchAllRows(kind) {
    const path = kind === 'hd' ? PATH.hdList : PATH.nddList;
    const base = kind === 'hd' ? { query_scene: 1 } : {};
    const r = await api.get(path, base, { timeoutMs: 10000 });
    if (!r.ok || !r.data) return null;
    const total = Number(r.data.total) || 0;
    const pick = (x) => ({ shipment_id: L.normId(x.shipment_id), inbound_time: x.inbound_time });
    let rows = (r.data.list || []).filter((x) => x && x.shipment_id).map(pick);
    if (rows.length < total) {
      // 先用 SPX 原參數；不夠才分頁（count 上限未驗證：以實際回的筆數為準繼續翻頁，最多 10 頁）
      const seen = new Map();
      for (let pageno = 1; pageno <= 10; pageno++) {
        const pr = await api.get(path, Object.assign({}, base, { pageno, count: 100 }), { timeoutMs: 10000 });
        if (!pr.ok || !pr.data) break;
        const list = (pr.data.list || []).filter((x) => x && x.shipment_id);
        list.forEach((x) => seen.set(L.normId(x.shipment_id), pick(x)));
        if (!list.length || seen.size >= total) break;
      }
      if (seen.size) rows = Array.from(seen.values());
    }
    return { total, rows };
  }
  async function claim(key, field, ttlMs) {
    const token = Math.random().toString(36).slice(2);
    const cur = (await lget(key)) || {};
    if (cur[field] && cur[field].until > now()) return false;
    await lset({ [key]: Object.assign({}, cur, { [field]: { until: now() + ttlMs, token } }) });
    await sleep(60 + Math.floor(Math.random() * 40));
    const again = (await lget(key)) || {};
    return !!(again[field] && again[field].token === token);
  }
  async function reminderData(s) {
    const t = now();
    const today = L.dayKey(t);
    const pollMs = (Number(s.nddReminderPollSec) || 300) * 1000;
    const wantHd = isOn(s, 'featureNddReminderHd');
    let c = (await lget(REM_KEY)) || {};
    if (c.day === today && typeof c.ts === 'number' && t - c.ts < pollMs) return c;
    // 待裝快取顯示 0 而且夠新 → 不顯示、不發請求
    const pc = await Pending.read();
    const zero = (k) => {
      const st = L.pendingFromCache(pc, t, k, { refreshSec: Number(s.nddReminderPollSec) || 300 });
      return st.fresh && st.P === 0;
    };
    if (zero('ndd') && (!wantHd || zero('hd'))) {
      c = { day: today, ts: t, ndd: { total: 0, rows: [] }, hd: wantHd ? { total: 0, rows: [] } : null };
      await lset({ [REM_KEY]: c });
      return c;
    }
    if (!(await claim(REM_KEY, 'lock', 15000))) {
      // 別的分頁在查：等它寫回
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        const c2 = (await lget(REM_KEY)) || {};
        if (c2.day === today && typeof c2.ts === 'number' && now() - c2.ts < pollMs) return c2;
      }
      return c.day === today ? c : null;
    }
    const ndd = await fetchAllRows('ndd');
    const hd = wantHd ? await fetchAllRows('hd') : null;
    if (ndd) Pending.record('ndd', ndd.total, 'ext');
    if (hd) Pending.record('hd', hd.total, 'ext');
    const out = { day: today, ts: now(), ndd, hd, lock: null };
    await lset({ [REM_KEY]: out });
    return out;
  }
  function reminderEnter(ctx) {
    let running = false;
    let expanded = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await reminderTick(ctx, () => expanded, (v) => (expanded = v));
      } finally {
        running = false;
      }
    };
    ctx.interval(tick, 15000);
    ctx.cleanup(() => {
      const b = doc.getElementById('sat-ndd-banner');
      if (b) b.remove();
    });
    reminderRerender = tick;
    tick();
  }
  let reminderRerender = null;
  async function reminderTick(ctx, getExpanded, setExpanded) {
    const s = ctx.settings;
    const t = now();
    const today = L.dayKey(t);
    if (!L.inWindow(t, s.nddReminderStart, s.nddReminderEnd)) {
      const b = doc.getElementById('sat-ndd-banner');
      if (b) b.remove();
      return; // 時間窗外完全不輪詢
    }
    // 排除清單隔天自動清空
    const pr = L.pruneExcludeList(s.nddExcludeList, today);
    if (pr.changed) await S.set('nddExcludeList', pr.list);
    const data = await reminderData(s);
    if (!ctx.alive || !data) return;
    const cutoffMs = L.cutoffMsFor(t, s.nddCutoffTime);
    const ex = pr.list;
    const nddRows = data.ndd ? L.reminderFilter(data.ndd.rows, { excludeList: ex, cutoffMs }) : [];
    const hdOn = isOn(s, 'featureNddReminderHd') && !!data.hd;
    const hdRows = hdOn ? L.reminderFilter(data.hd.rows, { excludeList: ex, cutoffMs }) : [];
    const X = nddRows.length;
    const Y = hdRows.length;
    renderBanner(ctx, { X, Y, hdOn, cutoff: s.nddCutoffTime, end: s.nddReminderEnd, rows: nddRows.concat(hdRows), expanded: getExpanded(), setExpanded });
    if (X + Y > 0) await ringBells(s, X, Y, hdOn, today, t);
    // 測試掛點
    state.reminder = { X, Y, hdOn };
  }
  async function ringBells(s, X, Y, hdOn, today, t) {
    const times = L.parseTimes(s.nddReminderBellTimes);
    const cur = (await lget(BELL_KEY)) || {};
    const done = cur.date === today ? cur.times || [] : [];
    const due = L.dueBells(t, times, done);
    for (const time of due) {
      const token = Math.random().toString(36).slice(2);
      const c1 = (await lget(BELL_KEY)) || {};
      const base = c1.date === today ? c1 : { date: today, times: [], claims: {} };
      if ((base.times || []).includes(time)) continue;
      const claims = Object.assign({}, base.claims || {});
      if (claims[time]) continue;
      claims[time] = token;
      await lset({ [BELL_KEY]: { date: today, times: (base.times || []).concat([time]), claims } });
      await sleep(80 + Math.floor(Math.random() * 40));
      const c2 = (await lget(BELL_KEY)) || {};
      if (!(c2.claims && c2.claims[time] === token)) continue; // 先寫入的分頁負責響
      if (UI) UI.beep('bell');
      const text = hdOn ? '還有 ' + X + ' 件隔日、' + Y + ' 件店到宅還沒打包' : '還有 ' + X + ' 件隔日還沒打包';
      if (SP) SP.say(text, { owner: 'ndd-reminder', priority: -1, key: 'ndd-bell|' + today + '|' + time, ttlMs: 60000 });
    }
  }
  function fmtTime(t) {
    const ms = L.inboundMs(t);
    if (ms === null) return '';
    const d = new Date(ms);
    const p = (n) => (n < 10 ? '0' : '') + n;
    return p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  // ---- 提醒框可拖曳：位置存 chrome.storage.local（所有分頁共用）----
  const BANNER_POS_KEY = 'nddBannerPos';
  function placeBanner(b, pos) {
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') {
      b.style.left = ''; b.style.top = ''; b.style.transform = '';
      return;
    }
    const w = b.offsetWidth || 350, h = b.offsetHeight || 100;
    const x = Math.min(Math.max(0, pos.x), Math.max(0, root.innerWidth - w));
    const y = Math.min(Math.max(0, pos.y), Math.max(0, root.innerHeight - 40));
    b.style.left = x + 'px'; b.style.top = y + 'px'; b.style.transform = 'none';
    void h;
  }
  function makeBannerDraggable(b) {
    lget(BANNER_POS_KEY).then((pos) => placeBanner(b, pos)).catch(() => {});
    let drag = null;
    let justDragged = false;
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, input, label, a, .sat-ndd-banner__list')) return;
      const r = b.getBoundingClientRect();
      drag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false, id: e.pointerId };
    });
    b.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      if (!drag.moved) { drag.moved = true; b.classList.add('is-dragging'); try { b.setPointerCapture(e.pointerId); } catch (_) {} }
      placeBanner(b, { x: drag.ox + dx, y: drag.oy + dy });
    });
    const end = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      if (drag.moved) {
        justDragged = true;
        setTimeout(() => (justDragged = false), 0);
        b.classList.remove('is-dragging');
        lset({ [BANNER_POS_KEY]: { x: parseFloat(b.style.left) || 0, y: parseFloat(b.style.top) || 0 } });
      }
      drag = null;
    };
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
    // 拖完放開不要觸發「前往裝箱頁」
    b.addEventListener('click', (e) => { if (justDragged) { e.stopPropagation(); e.preventDefault(); } }, true);
    // 視窗縮小時拉回畫面內
    root.addEventListener('resize', () => { if (b.isConnected && b.style.transform === 'none') placeBanner(b, { x: parseFloat(b.style.left), y: parseFloat(b.style.top) }); });
  }
  function renderBanner(ctx, o) {
    let b = doc.getElementById('sat-ndd-banner');
    const hide = ss.get('sat.nddBannerHide');
    const hidden = hide && now() < hide.until && o.X <= hide.x && o.Y <= hide.y;
    if (o.X + o.Y === 0 || hidden) {
      if (b) b.remove();
      return;
    }
    const sig = JSON.stringify([o.X, o.Y, o.hdOn, o.cutoff, o.end, o.expanded, o.rows.length]);
    if (b && b.dataset.sig === sig) return;
    if (!b) {
      ensurePackCss();
      b = doc.createElement('div');
      b.id = 'sat-ndd-banner';
      b.className = 'sat-ndd-banner';
      b.setAttribute('role', 'alert');
      b.title = '請盡速打包 NDD（點文字前往裝箱頁；按住拖曳可移動，雙擊左上角 ⠿ 回到原位）';
      (doc.body || doc.documentElement).appendChild(b);
      makeBannerDraggable(b);
    }
    b.dataset.sig = sig;
    // 版面對齊 SPX Point 的 Reminder_packing_status：置中紅框、一行一個數字、底下一行時限
    const text = doc.createElement('div');
    text.className = 'sat-ndd-banner__text';
    const line = (t, cls) => {
      const sp = doc.createElement('span');
      if (cls) sp.className = cls;
      sp.textContent = t;
      return sp;
    };
    text.appendChild(line('NDD 共 ' + o.X + ' 個未打包'));
    if (o.hdOn) text.appendChild(line('店到家宅配共 ' + o.Y + ' 個未包'));
    text.appendChild(line(o.end ? '請於 ' + o.end + ' 前打包完成' : '請於指定時間內打包完成', 'sat-ndd-banner__sub'));
    text.appendChild(line('（統計 ' + o.cutoff + ' 前進店的包裹）', 'sat-ndd-banner__note'));
    text.addEventListener('click', () => {
      if (RT.NDD_LIST.test(location.pathname)) root.scrollTo(0, 0);
      else root.location.assign('/outbound-management/pack-to');
    });
    const exBtn = doc.createElement('button');
    exBtn.type = 'button';
    exBtn.className = 'sat-btn sat-ndd-banner__ex';
    exBtn.textContent = o.expanded ? '收起' : '排除…';
    exBtn.addEventListener('click', () => {
      o.setExpanded(!o.expanded);
      if (reminderRerender) reminderRerender();
    });
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'sat-btn sat-ndd-banner__close';
    close.setAttribute('aria-label', '隱藏 15 分鐘');
    close.textContent = '×';
    close.addEventListener('click', () => {
      ss.set('sat.nddBannerHide', { until: now() + 15 * 60000, x: o.X, y: o.Y });
      b.remove();
    });
    const btns = doc.createElement('div');
    btns.className = 'sat-ndd-banner__btns';
    btns.append(exBtn, close);
    const kids = [text, btns];
    if (o.expanded) {
      const box = doc.createElement('div');
      box.className = 'sat-ndd-banner__list';
      o.rows.slice(0, 300).forEach((r) => {
        const lab = doc.createElement('label');
        const cb = doc.createElement('input');
        cb.type = 'checkbox';
        cb.value = r.shipment_id;
        const sp = doc.createElement('span');
        sp.textContent = ' ' + r.shipment_id + '　' + fmtTime(r.inbound_time);
        lab.append(cb, sp);
        box.appendChild(lab);
      });
      const add = doc.createElement('button');
      add.type = 'button';
      add.className = 'sat-btn sat-ndd-banner__add';
      add.textContent = '加入排除';
      add.addEventListener('click', async () => {
        const picked = Array.from(box.querySelectorAll('input[type=checkbox]:checked')).map((x) => x.value);
        if (!picked.length) return;
        const today = L.dayKey(now());
        const cur = L.pruneExcludeList(ctx.settings.nddExcludeList, today).list;
        const have = new Set(cur.map((e) => e.shipment_id));
        const next = cur.concat(picked.filter((id) => !have.has(id)).map((id) => ({ shipment_id: id, addedDate: today })));
        await S.set('nddExcludeList', next);
        o.setExpanded(false);
        setTimeout(() => reminderRerender && reminderRerender(), 50);
      });
      box.appendChild(add);
      kids.push(box);
    }
    const grip = doc.createElement('span');
    grip.className = 'sat-ndd-banner__grip';
    grip.textContent = '⠿';
    grip.title = '按住拖曳移動；雙擊回到原位';
    grip.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      lset({ [BANNER_POS_KEY]: null });
      placeBanner(b, null);
    });
    kids.unshift(grip);
    b.replaceChildren.apply(b, kids);
  }
  R.register({
    id: 'packing.reminder',
    match: (u) => !RT.KIOSK.test(u.pathname) && root.top === root,
    enabled: (s) => isOn(s, 'featureNddReminderEnabled'),
    enter: reminderEnter,
    onSettings(changes, ctx) {
      if (reminderRerender) reminderRerender();
    },
    leave() {
      reminderRerender = null;
    },
  });

  // ================================================================
  // 頁首顯示 NDD／FBS 還有幾個要包（featureHeaderPackCount）
  // 多個分頁共用 chrome.storage.local 快取，2 分鐘查一次；只讀，不改任何資料
  // ================================================================
  const HDR_KEY = 'headerPackCount';
  const HDR_POLL_MS = 120000;
  async function headerCountTotal(path, base) {
    // count：NDD 有 total 只要 1 筆；FBS 沒把握有 total，拿整頁 300 筆來數
    const r = await api.get(path, Object.assign({ pageno: 1, count: 1 }, base || {}), { timeoutMs: 10000 });
    if (!r.ok || !r.data) return null;
    const total = Number(r.data.total);
    if (Number.isFinite(total)) return total;
    return Array.isArray(r.data.list) ? r.data.list.length : null;
  }
  async function headerCounts(force) {
    const c = (await lget(HDR_KEY)) || {};
    if (!force && typeof c.ts === 'number' && now() - c.ts < HDR_POLL_MS) return c;
    if (!(await claim(HDR_KEY, 'lock', 15000))) {
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        const c2 = (await lget(HDR_KEY)) || {};
        if (typeof c2.ts === 'number' && now() - c2.ts < HDR_POLL_MS) return c2;
      }
      return c;
    }
    const [ndd, fbs] = await Promise.all([headerCountTotal(PATH.nddList), headerCountTotal(PATH.fbsPending, { count: 300 })]);
    const out = { ts: now(), ndd: ndd == null ? c.ndd : ndd, fbs: fbs == null ? c.fbs : fbs, lock: null };
    await lset({ [HDR_KEY]: out });
    return out;
  }
  // 位置：null＝放在麵包屑旁；{x,y}＝使用者拖到的位置（固定在畫面上，所有分頁共用）
  const HDR_POS_KEY = 'headerPackPos';
  let hdrPos = null;
  let hdrPosLoaded = false;
  function hdrClamp(chip, pos) {
    const w = chip.offsetWidth || 220, h = chip.offsetHeight || 30;
    return { x: Math.min(Math.max(0, pos.x), Math.max(0, root.innerWidth - w)), y: Math.min(Math.max(0, pos.y), Math.max(0, root.innerHeight - h)) };
  }
  function hdrMakeDraggable(chip) {
    let drag = null;
    let justDragged = false;
    chip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const r = chip.getBoundingClientRect();
      drag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false, id: e.pointerId };
    });
    chip.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        try { chip.setPointerCapture(e.pointerId); } catch (_) {}
        chip.style.cursor = 'grabbing';
      }
      hdrPos = hdrClamp(chip, { x: drag.ox + dx, y: drag.oy + dy });
      hdrPlace(chip);
    });
    const end = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      if (drag.moved) {
        justDragged = true;
        setTimeout(() => (justDragged = false), 0);
        chip.style.cursor = '';
        lset({ [HDR_POS_KEY]: hdrPos });
      }
      drag = null;
    };
    chip.addEventListener('pointerup', end);
    chip.addEventListener('pointercancel', end);
    // 拖完放開不要當成點連結
    chip.addEventListener('click', (e) => { if (justDragged) { e.preventDefault(); e.stopPropagation(); } }, true);
    chip.addEventListener('dragstart', (e) => e.preventDefault());
  }
  function hdrPlace(chip) {
    const bc = doc.querySelector('.ssc-breadcrumb');
    if (hdrPos) {
      chip.style.position = 'fixed';
      chip.style.left = hdrPos.x + 'px';
      chip.style.top = hdrPos.y + 'px';
      chip.style.transform = '';
      chip.style.zIndex = '2147480000';
      chip.style.marginLeft = '0';
      chip.style.padding = '4px 6px';
      chip.style.borderRadius = '999px';
      chip.style.background = 'rgba(255,255,255,.95)';
      chip.style.boxShadow = '0 4px 14px rgba(0,0,0,.18)';
      if (chip.parentElement !== doc.body) (doc.body || doc.documentElement).appendChild(chip);
      return;
    }
    chip.style.padding = ''; chip.style.background = ''; chip.style.boxShadow = ''; chip.style.borderRadius = '';
    if (bc && bc.parentElement) {
      if (chip.previousElementSibling !== bc) bc.after(chip);
      chip.style.position = ''; chip.style.left = ''; chip.style.top = ''; chip.style.transform = ''; chip.style.zIndex = '';
      chip.style.marginLeft = '18px';
    } else {
      // 找不到麵包屑：固定在畫面上方中間
      chip.style.position = 'fixed'; chip.style.top = '14px'; chip.style.left = '50%';
      chip.style.transform = 'translateX(-50%)'; chip.style.zIndex = '2000'; chip.style.marginLeft = '0';
      if (!chip.isConnected) (doc.body || doc.documentElement).appendChild(chip);
    }
  }
  function renderHeaderCount(c) {
    let chip = doc.getElementById('sat-hdr-pack');
    if (!chip) {
      chip = doc.createElement('div');
      chip.id = 'sat-hdr-pack';
      chip.title = '按住拖曳可移動；雙擊 ⠿ 放回頁首';
      chip.style.cssText = 'display:inline-flex;gap:8px;align-items:center;vertical-align:middle;font:700 14px system-ui,"Noto Sans TC",sans-serif;white-space:nowrap;touch-action:none;user-select:none';
      hdrMakeDraggable(chip);
      if (!hdrPosLoaded) {
        hdrPosLoaded = true;
        lget(HDR_POS_KEY).then((p) => {
          hdrPos = p && typeof p.x === 'number' ? p : null;
          const ch = doc.getElementById('sat-hdr-pack');
          if (ch) { if (hdrPos) hdrPos = hdrClamp(ch, hdrPos); hdrPlace(ch); }
        }).catch(() => {});
      }
    }
    hdrPlace(chip);
    const sig = JSON.stringify([c.ndd, c.fbs]);
    if (chip.dataset.sig === sig) return;
    chip.dataset.sig = sig;
    const grip = doc.createElement('span');
    grip.textContent = '⠿';
    grip.title = '按住拖曳移動；雙擊放回頁首';
    grip.style.cssText = 'cursor:grab;color:#94a3b8;font-size:16px;padding:0 2px';
    grip.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      hdrPos = null;
      lset({ [HDR_POS_KEY]: null });
      hdrPlace(chip);
    });
    const pill = (label, n, href) => {
      const a = doc.createElement('a');
      a.href = href;
      a.draggable = false;
      const has = typeof n === 'number' && n > 0;
      a.textContent = label + ' 待包 ' + (typeof n === 'number' ? n : '–');
      a.title = '點一下前往' + label + '裝箱頁；按住拖曳可移動';
      a.style.cssText = 'padding:4px 12px;border-radius:999px;text-decoration:none;' + (has ? 'background:#ee4d2d;color:#fff' : 'background:#f1f5f9;color:#64748b');
      return a;
    };
    chip.replaceChildren(grip, pill('NDD', c.ndd, '/outbound-management/pack-to'), pill('FBS', c.fbs, '/outbound-management/pack-seller-to/list'));
  }
  R.register({
    id: 'packing.headerCount',
    match: (u) => !RT.KIOSK.test(u.pathname) && root.top === root,
    enabled: (s) => isOn(s, 'featureHeaderPackCount'),
    enter(ctx) {
      let running = false;
      let last = null;
      const tick = async (force) => {
        if (running) return;
        running = true;
        try {
          const c = await headerCounts(force === true);
          if (!ctx.alive) return;
          last = c;
          renderHeaderCount(c);
        } finally {
          running = false;
        }
      };
      ctx.interval(tick, 15000);
      // SPX 換頁會重畫麵包屑：每秒確認一下位置還在（不發請求）
      ctx.interval(() => { if (last) renderHeaderCount(last); }, 1000);
      ctx.on(root, 'resize', () => { const ch = doc.getElementById('sat-hdr-pack'); if (ch && hdrPos) { hdrPos = hdrClamp(ch, hdrPos); hdrPlace(ch); } });
      // 裝箱完成後馬上更新
      ctx.onApi(PATH.complete, () => setTimeout(() => tick(true), 1500));
      ctx.onApi(PATH.ctComplete, () => setTimeout(() => tick(true), 1500));
      ctx.cleanup(() => {
        const chip = doc.getElementById('sat-hdr-pack');
        if (chip) chip.remove();
      });
      tick();
    },
  });

  // ================================================================
  // 建立 TO 對話框按 Enter 送出（§6.3）
  // ================================================================
  R.register({
    id: 'packing.toCreate',
    match: (u) => RT.BOXTO_LIST.test(u.pathname),
    enabled: (s) => isOn(s, 'featureTOCreateEnterSubmit'),
    enter(ctx) {
      let lastAt = 0;
      ctx.on(
        doc,
        'keydown',
        (e) => {
          if (!e.isTrusted || e.key !== 'Enter' || !e.target || e.target.tagName !== 'INPUT') return;
          const dlg = e.target.closest('.ssc-dialog, [role=dialog], .ssc-react-modal-content');
          if (!dlg) return;
          const titleEl = dlg.querySelector('.ssc-dialog-title, .ssc-dialog-header, [class*="title"]');
          const title = txt(titleEl || dlg);
          if (!(/Create TO \(Print Label\)/i.test(title) || (/列印/.test(title) && /TO/.test(title)))) return;
          const item = e.target.closest('.ssc-form-item, [class*="form-item"]');
          const lab = item && item.querySelector('label, [class*="label"]');
          const isCount = (lab && /Number of TOs|數量|張數/i.test(txt(lab))) || /to_count/.test(e.target.name || e.target.getAttribute('data-name') || '');
          if (!isCount) return;
          const dec = L.toCreateEnterDecision(e.target.value, ctx.settings.toCreateEnterMaxCount);
          e.preventDefault();
          e.stopPropagation();
          if (dec.speak) {
            say(dec.speak, { key: 'to-create-many', priority: 2 });
            toast(dec.speak, 'error');
            return;
          }
          if (!dec.submit || now() - lastAt < 1500) return;
          const btn = Array.from(dlg.querySelectorAll('button')).find((b) => /Confirm and Print|確認並列印|列印/.test(txt(b)) && !isDisabled(b));
          if (!btn) return;
          lastAt = now();
          btn.click();
        },
        true
      );
    },
  });

  // 測試掛點（只讀）
  root.__satPacking = Object.freeze({
    tracker: () => ({ kind: TK.kind, to: TK.to, N: TK.N(), apiN: TK.apiN, domN: TK.domN, override: TK.override, pending: TK.pending(), dirty: TK.dirty, operated: TK.operated, toType: TK.toType, completed: TK.completed, scanned: Array.from(TK.scanned) }),
    next: () => ({ arm: NP.arm, st: ss.get(NP_KEY) }),
    reminder: () => state.reminder,
    pending: Pending,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

/*
 * features/optional.js — 選用功能（U6）：投庫單、印表機對應精靈、多店面板（實驗性）
 * 只用 core 的 API（SatRouter、SatRoutes、SatSettings、SatApi、SatBridge、SatSpeech、SatToast、SatUI、SatDom、SatPrint）
 * 與 features/optional-logic.js（SatOptionalLogic）。頂層只做 SatRouter.register。
 *
 * 模組：
 *   optional.depositSlip          /finance-management/shift-amount-collected   featureShiftDepositSlip
 *   optional.printerWizard        /printer-management/printer-config           featurePrinterMapping
 *   optional.multiStore           任何 SPX 頁                                    featureMultiStoreDashboard
 *   optional.multiStoreRecovery   任何 SPX 頁（永遠啟用；只在有中斷紀錄時動作，負責切回原門市）
 *
 * 寫入 SPX 的只有：POST current_user/change_point（多店面板，使用者確認後）、POST point/print/printer_conf/save（精靈，使用者按確認寫入後）。
 * 絕不呼叫 shift/amount/reset；絕不讀寫 localStorage.labelTypeCodeDeviceMap；SPX 自己跳出的對話框一律不代按。
 * 所有文字用 textContent；自建元素一律 sat- 前綴；樣式只寫 #sat-*／.sat-opt-*（動態注入 <style id="sat-optional-css">）。
 */
(function (root) {
  'use strict';
  if (!root.SatRouter || !root.SatOptionalLogic || !root.document) return;
  const L = root.SatOptionalLogic;
  const doc = root.document;
  const Routes = root.SatRoutes || {};

  // ---------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------
  const PROPS = ['id', 'type', 'value', 'checked', 'disabled', 'title', 'placeholder', 'htmlFor', 'selected', 'name', 'min', 'max', 'step', 'inputMode', 'tabIndex'];
  function h(tag, props) {
    const el = doc.createElement(tag);
    const p = props || {};
    Object.keys(p).forEach((k) => {
      const v = p[k];
      if (v === undefined || v === null) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'style') el.style.cssText = v;
      else if (k === 'dataset') Object.keys(v).forEach((d) => (el.dataset[d] = String(v[d])));
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (PROPS.includes(k)) el[k] = v;
      else el.setAttribute(k, String(v));
    });
    for (let i = 2; i < arguments.length; i++) appendKids(el, arguments[i]);
    return el;
  }
  function appendKids(el, kid) {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) return kid.forEach((k) => appendKids(el, k));
    el.appendChild(typeof kid === 'string' || typeof kid === 'number' ? doc.createTextNode(String(kid)) : kid);
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function isOn(s, key) {
    return !!(root.SatSettings && root.SatSettings.isOn(s, key));
  }
  function toast(text, type, ms) {
    if (root.SatToast) root.SatToast.show(text, type || 'info', { ms: ms || 3000 });
  }
  function say(text, priority) {
    if (!root.SatSpeech) return Promise.resolve('unsupported');
    return root.SatSpeech.say(text, { owner: 'system', priority: priority || 0, key: 'optional|' + text, ttlMs: 30000 });
  }
  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        const c = root.chrome && root.chrome.storage && root.chrome.storage.local;
        if (!c) return resolve({});
        let done = false;
        const fin = (d) => {
          if (!done) {
            done = true;
            resolve(d || {});
          }
        };
        const r = c.get(keys, fin);
        if (r && typeof r.then === 'function') r.then(fin, () => fin({}));
      } catch (_) {
        resolve({});
      }
    });
  }
  function storageSet(obj) {
    return new Promise((resolve) => {
      try {
        const c = root.chrome && root.chrome.storage && root.chrome.storage.local;
        if (!c) return resolve(false);
        let done = false;
        const fin = () => {
          if (!done) {
            done = true;
            resolve(true);
          }
        };
        const r = c.set(obj, fin);
        if (r && typeof r.then === 'function') r.then(fin, fin);
      } catch (_) {
        resolve(false);
      }
    });
  }
  function client(cfg) {
    try {
      return root.SatApi ? root.SatApi.client(cfg) : null;
    } catch (e) {
      if (root.console) root.console.warn('[sat optional] 建立 API client 失敗', e);
      return null;
    }
  }
  function reloadPage() {
    try {
      root.location.reload();
    } catch (_) {
      /* 忽略 */
    }
  }

  const CSS = [
    '.sat-opt-overlay{position:fixed;inset:0;z-index:var(--sat-z-modal,100000);background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font:14px/1.5 var(--sat-font,sans-serif);color:#222}',
    '.sat-opt-modal{background:#fff;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.3);padding:18px 22px;max-width:min(96vw,980px);max-height:92vh;overflow:auto;min-width:360px}',
    '.sat-opt-title{font-size:18px;font-weight:700;margin:0 0 8px}',
    '.sat-opt-hint{font-size:12px;color:#64748b;margin:2px 0 8px}',
    '.sat-opt-warn{background:#fef3c7;border:1px solid #f59e0b;border-radius:6px;padding:6px 10px;margin:6px 0}',
    '.sat-opt-error{background:#fee2e2;border:1px solid #dc2626;border-radius:6px;padding:6px 10px;margin:6px 0;color:#991b1b}',
    '.sat-opt-big{font-size:16px;font-weight:700;color:#b91c1c;margin:8px 0}',
    '.sat-opt-cols{display:flex;gap:18px;align-items:flex-start;flex-wrap:wrap}',
    '.sat-opt-form{flex:1 1 320px;display:grid;grid-template-columns:max-content 1fr;gap:6px 10px;align-items:center}',
    '.sat-opt-form input,.sat-opt-form select,.sat-opt-modal select,.sat-opt-modal input[type=text]{font:inherit;padding:3px 6px;border:1px solid #cbd5e1;border-radius:4px;min-width:0}',
    '.sat-opt-denoms{grid-column:1/-1;display:grid;grid-template-columns:repeat(4,max-content 70px);gap:4px 8px;align-items:center}',
    '.sat-opt-buttons{display:flex;gap:10px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap}',
    '.sat-opt-modal>.sat-opt-buttons{position:sticky;bottom:-18px;background:#fff;padding:8px 0 4px;margin-bottom:-4px}',
    '.sat-opt-table{border-collapse:collapse;width:100%;margin:6px 0}',
    '.sat-opt-table th,.sat-opt-table td{border:1px solid #e2e8f0;padding:4px 8px;text-align:left;vertical-align:middle}',
    '.sat-opt-table th{background:#f8fafc}',
    '.sat-opt-table th.sat-opt-sortable{cursor:pointer}',
    '.sat-opt-sub{font-weight:700;background:#f1f5f9}',
    '.sat-opt-missing{background:#fef9c3;color:#854d0e}',
    '#sat-deposit-preview{flex:0 0 auto;border:1px dashed #94a3b8;padding:8px;background:#fafafa;max-width:340px}',
    '.sat-slip{width:300px;font-size:13px}.sat-slip-pending{border:1px dashed #000;text-align:center;font-weight:700;margin-bottom:6px}',
    '.sat-slip-title{font-size:18px;font-weight:700;text-align:center;margin:2px 0 6px}.sat-slip-row{display:flex;gap:8px;margin:3px 0}.sat-slip-cell{flex:1}',
    '.sat-slip-big .sat-slip-value{font-size:17px;font-weight:700}.sat-slip-denoms{width:100%;border-collapse:collapse;margin:4px 0}',
    '.sat-slip-denoms td,.sat-slip-denoms th{border:1px solid #000;padding:1px 4px;text-align:right}.sat-slip-diff{color:#dc2626;font-weight:700}',
    '.sat-slip-sign-line{border-bottom:1px solid #000;height:18px}.sat-slip-footer{font-size:11px;text-align:right;margin-top:4px}',
    '#sat-multistore-panel{position:fixed;right:16px;bottom:64px;z-index:var(--sat-z-panel,9000);background:#fff;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.25);padding:12px 14px;max-width:min(92vw,720px);max-height:70vh;overflow:auto;font:13px/1.5 var(--sat-font,sans-serif);color:#222}',
    '#sat-multistore-lock{position:fixed;inset:0;z-index:var(--sat-z-lock,2147483000);background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;font:16px/1.6 var(--sat-font,sans-serif)}',
    '#sat-multistore-lock .sat-opt-lockbox{background:#fff;border-radius:12px;padding:24px 32px;min-width:360px;max-width:90vw;text-align:center}',
    '#sat-multistore-lock.sat-opt-failed .sat-opt-lockbox{background:#fee2e2;border:3px solid #dc2626;color:#7f1d1d}',
    '#sat-printer-wizard-bar{margin:0 0 10px}',
    // 投庫單對話框：版面對齊 SPX Point 多功能插件的「列印投庫單」視窗（白底圓角 20px、18px 字、標籤靠右、班別膠囊切換）
    '#sat-deposit-dialog{background:rgba(87,87,87,.6)}',
    '#sat-deposit-dialog .sat-opt-modal{border-radius:20px;padding:20px 24px;font-size:18px;min-width:420px}',
    '#sat-deposit-dialog .sat-opt-title{font-size:20px;text-align:center}',
    '#sat-deposit-dialog .sat-opt-form{grid-template-columns:110px 1fr;gap:10px 10px}',
    '#sat-deposit-dialog .sat-opt-form>label{text-align:right;white-space:nowrap}',
    '#sat-deposit-dialog .sat-opt-form input:not([type=checkbox]),#sat-deposit-dialog .sat-opt-form select{height:32px;box-sizing:border-box;padding:0 6px;border:1px solid #7d8083;border-radius:4px;font-size:16px}',
    '#sat-deposit-dialog .sat-opt-form input:disabled{border-color:#ecf0f4;background:#f5f5f5;cursor:no-drop}',
    '#sat-deposit-dialog .sat-opt-denoms{grid-template-columns:repeat(4,max-content 64px);font-size:15px}',
    '#sat-deposit-dialog .sat-dep-pills{display:inline-flex;align-items:center;justify-self:start;height:40px;border-radius:30px;background:#ededed}',
    '#sat-deposit-dialog .sat-dep-pill{height:40px;padding:0 20px;border:0;border-radius:20px;background:transparent;color:#000;font:16px/1 inherit;font-family:inherit;cursor:pointer;transition:background .3s,color .3s}',
    '#sat-deposit-dialog .sat-dep-pill[aria-pressed=true]{background:#409eff;color:#fff}',
    '#sat-deposit-dialog .sat-dep-note{grid-column:2;margin-top:-6px;color:red;font-size:12px;font-weight:500}',
    '#sat-deposit-dialog .sat-opt-buttons .sat-btn{height:36px;padding:0 14px;font-size:16px}',
    '#sat-deposit-dialog #sat-deposit-print{background:#ee4d2d;border-color:#ee4d2d;color:#fff}',
  ].join('\n');
  function ensureStyle() {
    if (doc.getElementById('sat-optional-css')) return;
    const st = h('style', { id: 'sat-optional-css' });
    st.textContent = CSS;
    (doc.head || doc.documentElement).appendChild(st);
  }

  function makeOverlay(id, labelText) {
    ensureStyle();
    const modal = h('div', { class: 'sat-opt-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': labelText || '' });
    const overlay = h('div', { id, class: 'sat-opt-overlay' }, modal);
    (doc.body || doc.documentElement).appendChild(overlay);
    return { overlay, modal };
  }

  // =====================================================================
  // 投庫單（optional.depositSlip）
  // =====================================================================
  const SHIFT_DETAIL = '/sp-api/point/shift/amount/latest/reset/detail';
  const SHIFT_RESET = '/sp-api/point/shift/amount/reset'; // 只被動觀察，絕不呼叫
  const CASH_LIST = '/sp-api/point/dropoff/fee/shipping_fee/drop_off/cash/list';
  const RESET_KEY = 'sat-last-shift-reset';
  const DEPOSIT_TIMEOUT = 8000;
  let depositApi = null;

  async function fetchDepositData(ctx) {
    if (!depositApi) depositApi = client({ moduleId: 'optional.depositSlip', get: ['/current_user', SHIFT_DETAIL, CASH_LIST] });
    const s = ctx.settings;
    const out = { now: Date.now(), settings: s, currentUser: null, shift: null, shiftError: '', cashList: null };
    if (!depositApi) {
      out.shiftError = 'no-api';
      return out;
    }
    const tpl = L.normalizeTemplate(s.depositSlipTemplate);
    const wantCash = tpl.fields.some((f) => f.source === 'cash_list.today.total_amount' && !(f.optional && f.enabled === false));
    const [cu, sh, cash] = await Promise.all([
      depositApi.get('/current_user', {}, { timeoutMs: DEPOSIT_TIMEOUT, signal: ctx.signal }),
      depositApi.get(SHIFT_DETAIL, {}, { timeoutMs: DEPOSIT_TIMEOUT, signal: ctx.signal }),
      wantCash ? depositApi.get(CASH_LIST, L.metricQuery(L.METRICS.dropoffCashToday, out.now), { timeoutMs: DEPOSIT_TIMEOUT, signal: ctx.signal }) : Promise.resolve(null),
    ]);
    if (cu && cu.ok && cu.data) out.currentUser = cu.data;
    if (sh && sh.ok && sh.data) out.shift = sh.data;
    else out.shiftError = sh ? (sh.message === 'timeout' ? '逾時' : sh.message || 'retcode ' + sh.retcode) : 'error';
    if (cash && cash.ok && cash.data) out.cashList = cash.data;
    return out;
  }

  function readResetRecord() {
    try {
      return JSON.parse(root.sessionStorage.getItem(RESET_KEY) || 'null');
    } catch (_) {
      return null;
    }
  }

  function slipModelToDom(model) {
    const box = h('div', { class: 'sat-slip' });
    if (model.pending) box.appendChild(h('div', { class: 'sat-slip-pending', text: model.banner }));
    model.blocks.forEach((b) => {
      if (b.type === 'title') box.appendChild(h('div', { class: 'sat-slip-title', text: b.text }));
      else if (b.type === 'text') box.appendChild(h('div', { class: 'sat-slip-text', text: b.text }));
      else if (b.type === 'footer') box.appendChild(h('div', { class: 'sat-slip-footer', text: b.text }));
      else if (b.type === 'row') {
        box.appendChild(
          h(
            'div',
            { class: 'sat-slip-row' },
            b.cells.map((c) => h('div', { class: 'sat-slip-cell' + (c.big ? ' sat-slip-big' : ''), dataset: { field: c.key } }, h('span', { class: 'sat-slip-label', text: c.label + '：' }), h('span', { class: 'sat-slip-value', text: c.value })))
          )
        );
      } else if (b.type === 'denomTable') {
        const tb = h('tbody');
        b.rows.forEach((r) => tb.appendChild(h('tr', null, h('td', { text: L.formatAmount(r.value) }), h('td', { text: r.count ? String(r.count) : '' }), b.showSubtotal ? h('td', { text: r.count ? L.formatAmount(r.subtotal) : '' }) : null)));
        box.appendChild(
          h(
            'table',
            { class: 'sat-slip-denoms' },
            h('thead', null, h('tr', null, h('th', { text: b.label }), h('th', { text: '張／枚' }), b.showSubtotal ? h('th', { text: '小計' }) : null)),
            tb,
            h('tfoot', null, h('tr', null, h('td', { text: '合計' }), h('td'), b.showSubtotal ? h('td', { class: 'sat-slip-total', text: L.formatAmount(b.total) }) : null))
          )
        );
        if (b.diff) box.appendChild(h('div', { class: 'sat-slip-diff', id: 'sat-deposit-diff', text: '差額 NT$ ' + L.formatAmount(b.diff) }));
      } else if (b.type === 'signature') {
        box.appendChild(h('div', { class: 'sat-slip-sign' }, b.fields.map((f) => h('div', { class: 'sat-slip-sign-cell' }, h('span', { class: 'sat-slip-label', text: f.label + '：' }), h('span', { class: 'sat-slip-value', text: f.value }), h('div', { class: 'sat-slip-sign-line' })))));
      }
    });
    return box;
  }

  async function printSlip(ctx, template, values) {
    const s = root.SatSettings && root.SatSettings.current ? root.SatSettings.current() || ctx.settings : ctx.settings;
    const copies = Math.max(1, Math.min(3, Number(s.depositSlipCopies) || 1));
    const printedAt = L.ymdhm(Date.now());
    const P = root.SatPrint;
    if (!P) return { ok: false, error: 'no-print' };
    const method = s.printMethod || 'auto';
    const probeOk = ((s.printHtmlProbe || {}).list53 || {}).status === 'ok';
    const wantTurtle = method === 'turtle' || (method === 'auto' && probeOk);
    if (wantTurtle && (await P.health())) {
      const one = L.slipDocument(template, values, { copies: 1, printedAt });
      const r = await P.html({ html: one.html, widthMm: one.widthMm, heightMm: one.heightMm, device: s.depositSlipDevice || '', copies, kind: 'depositSlip' });
      if (r.ok) return { ok: true, method: 'turtle' };
      // Turtle 回錯誤 → 改用瀏覽器列印
    }
    const all = L.slipDocument(template, values, { copies, printedAt });
    const b = await P.browser({ html: all.html, title: '投庫單' });
    return b.ok ? { ok: true, method: 'browser' } : { ok: false, error: b.error || 'failed' };
  }

  function openDepositDialog(ctx, st) {
    if (st.dialog && st.dialog.isConnected) return;
    const { overlay, modal } = makeOverlay('sat-deposit-dialog', '列印投庫單');
    st.dialog = ctx.el(overlay);
    modal.appendChild(h('div', { class: 'sat-opt-title', text: '列印投庫單' }));
    modal.appendChild(h('div', { class: 'sat-opt-hint', text: '建議流程：先印投庫單，再按 SPX 的「重設」。' }));
    const loading = h('div', { text: '讀取系統金額中…' });
    modal.appendChild(loading);
    const close = () => {
      if (st.dialog) st.dialog.remove();
      st.dialog = null;
    };
    ctx.on(overlay, 'keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    });
    fetchDepositData(ctx).then((data) => {
      if (ctx.signal.aborted || !overlay.isConnected) return;
      st.data = data;
      loading.remove();
      buildDepositForm(ctx, st, modal, data, close);
    });
  }

  function buildDepositForm(ctx, st, modal, data, close) {
    const s = ctx.settings;
    const template = L.normalizeTemplate(s.depositSlipTemplate);
    const values = L.defaultValues(template, data);
    const warns = h('div', { id: 'sat-deposit-warn' });
    if (data.shiftError) {
      values.amount = '';
      warns.appendChild(h('div', { class: 'sat-opt-warn', text: '無法取得系統金額，請手動填寫。' }));
    } else if (data.shift && !L.parseAmount(data.shift.amount_before_reset).ok) {
      values.amount = '0';
      warns.appendChild(h('div', { class: 'sat-opt-warn', text: '系統金額格式不正確，已當作 0，請確認。' }));
    }
    if (template._fallback) warns.appendChild(h('div', { class: 'sat-opt-warn', text: '自訂版型格式不正確，改用內建暫定版型。' }));
    modal.appendChild(warns);

    // 剛重設前金額（10 分鐘內、同門市、目前金額為 0）
    const recent = L.pickRecentReset(readResetRecord(), { nowMs: Date.now(), pointId: data.currentUser ? data.currentUser.current_point_id : null, currentAmount: values.amount === '' ? undefined : values.amount });

    const form = h('div', { class: 'sat-opt-form' });
    const preview = h('div', { id: 'sat-deposit-preview' });
    const errBox = h('div', { id: 'sat-deposit-errors' });
    const inputs = {};
    function refresh() {
      preview.textContent = '';
      preview.appendChild(slipModelToDom(L.buildSlipModel(template, values, { now: Date.now() })));
    }
    template.fields.forEach((f) => {
      if (f.optional && f.enabled === false) return;
      if (f.type === 'denoms') {
        const grid = h('div', { class: 'sat-opt-denoms' });
        f.values.forEach((v) => {
          const inp = h('input', { id: 'sat-deposit-d-' + v, type: 'number', min: '0', step: '1', inputMode: 'numeric', 'aria-label': v + ' 元張數' });
          inp.addEventListener('input', () => {
            values[f.key][v] = inp.value;
            refresh();
          });
          grid.appendChild(h('label', { htmlFor: 'sat-deposit-d-' + v, text: L.formatAmount(v) + ' ×' }));
          grid.appendChild(inp);
        });
        form.appendChild(h('div', { style: 'grid-column:1/-1;font-weight:700', text: f.label }));
        form.appendChild(grid);
        return;
      }
      const id = 'sat-deposit-f-' + f.key;
      let ctl;
      if (f.type === 'select') {
        ctl = h('select', { id }, h('option', { value: '', text: '請選擇' }), L.fieldOptions(f, s).map((o) => h('option', { value: o, text: o })));
      } else {
        ctl = h('input', { id, type: f.type === 'date' ? 'date' : 'text', inputMode: f.type === 'amount' ? 'numeric' : undefined });
      }
      ctl.value = values[f.key] == null ? '' : String(values[f.key]);
      if (f.editable === false) ctl.disabled = true;
      ctl.addEventListener(f.type === 'select' ? 'change' : 'input', () => {
        values[f.key] = ctl.value;
        refresh();
      });
      inputs[f.key] = ctl;
      form.appendChild(h('label', { htmlFor: id, text: f.label + (f.required ? ' *' : '') + '：' }));
      // 班別：選項不多時改成膠囊切換（底下的 select 保留並同步，驗證與取值不變）
      const opts = f.type === 'select' && f.key === 'shift' ? L.fieldOptions(f, s) : [];
      if (opts.length >= 2 && opts.length <= 4 && f.editable !== false) {
        const pills = h('div', { class: 'sat-dep-pills', role: 'group', 'aria-label': f.label });
        const paint = () => Array.from(pills.children).forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === ctl.value ? 'true' : 'false'));
        opts.forEach((o) =>
          pills.appendChild(
            h('button', {
              type: 'button',
              class: 'sat-dep-pill',
              dataset: { v: o },
              text: o,
              onclick: () => {
                ctl.value = o;
                ctl.dispatchEvent(new root.Event('change', { bubbles: true }));
                paint();
              },
            })
          )
        );
        ctl.addEventListener('change', paint);
        ctl.style.display = 'none';
        form.appendChild(h('div', { style: 'display:contents' }, pills, ctl));
        paint();
      } else form.appendChild(ctl);
      if (f.key === 'amount') {
        form.appendChild(h('span'));
        form.appendChild(h('span', { class: 'sat-dep-note', text: '*請確認物流金額無誤再列印' }));
      }
    });
    if (recent !== null && inputs.amount) {
      const btn = h('button', { type: 'button', class: 'sat-btn', id: 'sat-deposit-use-reset', text: '剛重設前金額：NT$ ' + L.formatAmount(recent) + '（使用這個）' });
      btn.addEventListener('click', () => {
        inputs.amount.value = String(recent);
        values.amount = String(recent);
        refresh();
      });
      form.appendChild(h('span'));
      form.appendChild(btn);
    }
    modal.appendChild(h('div', { class: 'sat-opt-cols' }, form, preview));
    modal.appendChild(errBox);
    const printBtn = h('button', { type: 'button', class: 'sat-btn sat-btn--primary', id: 'sat-deposit-print', text: '列印' });
    const cancelBtn = h('button', { type: 'button', class: 'sat-btn', id: 'sat-deposit-cancel', text: '取消', onclick: close });
    modal.appendChild(h('div', { class: 'sat-opt-buttons' }, cancelBtn, printBtn));
    refresh();

    printBtn.addEventListener('click', async () => {
      errBox.textContent = '';
      const errs = L.validateSlip(template, values);
      if (errs.length) {
        errs.forEach((e) => errBox.appendChild(h('div', { class: 'sat-opt-error', text: e })));
        return;
      }
      const hist = (await storageGet(['depositSlipHistory'])).depositSlipHistory;
      if (L.findDuplicate(hist, values.date, values.shift) && root.SatUI) {
        const again = await root.SatUI.confirm({
          title: '重複列印',
          body: '「' + values.date + '」的「' + values.shift + '」已經印過一次，要再印嗎？',
          options: [
            { key: '1', label: '再印一次', value: true, primary: true },
            { key: '2', label: '取消', value: false },
          ],
          cancelValue: false,
        });
        if (!again || ctx.signal.aborted) return;
      }
      printBtn.disabled = true;
      let r;
      try {
        r = await printSlip(ctx, template, values);
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
      if (ctx.signal.aborted) return;
      printBtn.disabled = false;
      if (r.ok) {
        const a = L.parseAmount(values.amount);
        // 不含人名
        await storageSet({ depositSlipHistory: L.historyAdd(hist, { date: values.date, shift: values.shift, amount: a.ok ? a.value : 0, printedAt: Date.now() }, 30) });
        toast('投庫單已送出列印', 'success');
        close();
      } else {
        toast('投庫單列印失敗：' + (r.error || ''), 'error');
        say('投庫單列印失敗');
      }
    });
    if (inputs.shift) {
      const pill = inputs.shift.style.display === 'none' && inputs.shift.parentElement && inputs.shift.parentElement.querySelector('.sat-dep-pill[aria-pressed=true], .sat-dep-pill');
      (pill || inputs.shift).focus();
    }
  }

  root.SatRouter.register({
    id: 'optional.depositSlip',
    match: (url) => !!(Routes.SHIFT && Routes.SHIFT.test(url.pathname)),
    enabled: (s) => isOn(s, 'featureShiftDepositSlip'),
    enter(ctx) {
      ensureStyle();
      const st = { dialog: null, data: null, bar: null, reqs: new Map() };
      // 進頁先抓一次（按按鈕時會再抓一次確保最新）
      fetchDepositData(ctx).then((d) => (st.data = d));
      const open = () => openDepositDialog(ctx, st);
      const makeBar = () => h('div', { id: 'sat-deposit-slip-bar', class: 'sat-toolbar' }, h('button', { type: 'button', class: 'sat-btn sat-btn--primary', id: 'sat-deposit-open', text: '列印投庫單', onclick: open }));
      let usingFab = false;
      function place() {
        if (ctx.signal.aborted || usingFab) return;
        if (st.bar && st.bar.isConnected) return;
        const info = doc.querySelector('section.amount-info');
        if (!info || !info.parentElement) return false;
        const parent = info.parentElement;
        const anchor = parent.querySelector('.latest-reset-info');
        st.bar = ctx.el(makeBar());
        if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(st.bar, anchor.nextSibling);
        else parent.appendChild(st.bar);
        return true;
      }
      const wait = root.SatDom ? root.SatDom.waitFor(() => doc.querySelector('section.amount-info'), { timeoutMs: 8000, ctx }) : Promise.resolve(doc.querySelector('section.amount-info'));
      wait.then((info) => {
        if (ctx.signal.aborted) return;
        if (info) {
          place();
          ctx.onDom(place); // Vue 重繪時補回
        } else if (root.SatUI) {
          usingFab = true;
          root.SatUI.fab('deposit-slip', '列印投庫單', open, { order: 30 });
          ctx.cleanup(() => root.SatUI.removeFab('deposit-slip'));
        }
      });
      // 被動觀察 SPX 自己的「重設金額」：start 帶 req，end 帶 retcode
      ctx.onApi(SHIFT_RESET, (evt) => {
        if (!evt || evt.source === 'ext') return;
        if (evt.phase === 'start') {
          st.reqs.set(evt.id, evt.req || null);
          if (st.reqs.size > 20) st.reqs.delete(st.reqs.keys().next().value);
          return;
        }
        if (evt.phase !== 'end') return;
        const req = st.reqs.get(evt.id);
        st.reqs.delete(evt.id);
        if (evt.retcode !== 0 || !req || req.amount_before_reset == null) return;
        const pointId = st.data && st.data.currentUser ? st.data.currentUser.current_point_id : null;
        try {
          root.sessionStorage.setItem(RESET_KEY, JSON.stringify({ amount: String(req.amount_before_reset), resetAt: Date.now(), pointId }));
        } catch (_) {
          /* 忽略 */
        }
      });
    },
  });

  // =====================================================================
  // 印表機對應精靈（optional.printerWizard）
  // =====================================================================
  const CONF_GET = '/sp-api/point/print/printer_conf/get';
  const CONF_SAVE = '/sp-api/point/print/printer_conf/save';
  const TYPES_GET = '/sp-api/print/printer_conf/get_template_type';
  const ROLES = [
    { id: 'label', label: '標籤機' },
    { id: 'receipt', label: '熱感收據機' },
    { id: 'a4', label: '一般印表機' },
  ];
  const STATUS_ZH = { add: '新增', change: '變更', remove: '移除' };
  let wizardApi = null;

  function openWizard(ctx, wst) {
    if (wst.el && wst.el.isConnected) return;
    if (!wizardApi) wizardApi = client({ moduleId: 'optional.printerWizard', get: [CONF_GET, TYPES_GET], post: [CONF_SAVE] });
    const { overlay, modal } = makeOverlay('sat-printer-wizard', '印表機對應精靈');
    wst.el = ctx.el(overlay);
    const S = { step: 0, busy: false, submitted: false, done: false, msg: '', msgType: 'warn', initial: [], current: [], types: [], printers: [], online: false, roles: {}, preset: {}, choices: {}, deletions: new Set(), error: '' };
    wst.state = S;
    const close = () => {
      if (S.busy) return;
      overlay.remove();
      wst.el = null;
    };
    ctx.on(overlay, 'keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    });

    function setMsg(text, type) {
      S.msg = text || '';
      S.msgType = type || 'warn';
    }
    function rows() {
      return L.buildWizardRows(S.types, S.current, S.preset);
    }
    function changes() {
      const curMap = L.confMap(S.current);
      const out = {};
      Object.keys(S.choices).forEach((k) => {
        const c = S.choices[k];
        if (!c || !c.dirty) return;
        const v = L.resolveChoice(c.value, S.roles);
        if (v && v !== curMap[k]) out[k] = v;
      });
      return out;
    }
    function btn(id, text, onclick, primary, disabled) {
      return h('button', { type: 'button', id, class: 'sat-btn' + (primary ? ' sat-btn--primary' : ''), text, onclick, disabled: !!disabled });
    }
    function printerControl(id, value, onChange, extraOptions, keepLabel) {
      if (!S.online) {
        const inp = h('input', { id, type: 'text', placeholder: keepLabel || '印表機名稱' });
        inp.value = value && !String(value).startsWith('__') ? value : '';
        inp.addEventListener('input', () => onChange(inp.value.trim() ? inp.value.trim() : '__keep'));
        return inp;
      }
      const sel = h('select', { id });
      if (keepLabel) sel.appendChild(h('option', { value: '__keep', text: keepLabel }));
      else sel.appendChild(h('option', { value: '', text: '（不指定）' }));
      const names = S.printers.slice();
      (extraOptions || []).forEach((o) => sel.appendChild(h('option', { value: o.value, text: o.text })));
      names.forEach((p) => sel.appendChild(h('option', { value: p, text: p })));
      if (value && !Array.from(sel.options).some((o) => o.value === value)) sel.appendChild(h('option', { value, text: value + '（此電腦找不到）' }));
      sel.value = value || (keepLabel ? '__keep' : '');
      sel.addEventListener('change', () => onChange(sel.value));
      return sel;
    }

    function render() {
      modal.textContent = '';
      modal.appendChild(h('div', { class: 'sat-opt-title', text: '印表機對應精靈' }));
      if (S.error) {
        modal.appendChild(h('div', { class: 'sat-opt-error', id: 'sat-pw-error', text: S.error }));
        modal.appendChild(h('div', { class: 'sat-opt-buttons' }, btn('sat-pw-close', '關閉', close)));
        return;
      }
      if (!S.online) modal.appendChild(h('div', { class: 'sat-opt-warn', id: 'sat-pw-offline', text: 'Turtle 未啟動，無法確認印表機名稱是否存在；請手動輸入印表機名稱。' }));
      if (S.msg) modal.appendChild(h('div', { class: S.msgType === 'error' ? 'sat-opt-error' : 'sat-opt-warn', id: 'sat-pw-msg', text: S.msg }));
      if (S.step === 1) renderRoles();
      else if (S.step === 2) renderTypes();
      else if (S.step === 3) renderDiff();
      else if (S.step === 4) renderDone();
    }

    function renderRoles() {
      modal.appendChild(h('div', { class: 'sat-opt-hint', text: '步驟一：指定三種角色各是哪台印表機（可略過）。下一步可以把類型直接「套用角色」。' }));
      const tbl = h('table', { class: 'sat-opt-table' });
      ROLES.forEach((r) => {
        const ctl = printerControl('sat-pw-role-' + r.id, S.roles[r.id] || '', (v) => (S.roles[r.id] = v === '__keep' ? '' : v));
        const test = btn('sat-pw-test-' + r.id, '測試列印', async () => {
          const name = S.roles[r.id];
          if (!name || !root.SatPrint) return toast('請先選擇印表機', 'error');
          const t = new Date();
          const body = '<div style="font-size:14px">' + L.esc('測試列印 ' + name + ' ' + L.ymdhm(t.getTime())) + '</div>';
          const html = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' + body + '</body></html>';
          const res = await root.SatPrint.html({ html, widthMm: 80, heightMm: 40, device: name, copies: 1, kind: 'test' });
          toast(res.ok ? '已送出測試頁' : '測試列印失敗：' + (res.message || res.retcode), res.ok ? 'success' : 'error');
        });
        tbl.appendChild(h('tr', null, h('th', { text: r.label }), h('td', null, ctl), h('td', null, S.online ? test : null)));
      });
      modal.appendChild(tbl);
      modal.appendChild(h('div', { class: 'sat-opt-buttons' }, btn('sat-pw-close', '關閉', close), btn('sat-pw-next', '下一步', () => ((S.step = 2), setMsg(''), render()), true)));
    }

    function renderTypes() {
      modal.appendChild(h('div', { class: 'sat-opt-hint', text: '步驟二：逐一指定列印類型的印表機。只有你改過的列才會寫入；既有設定預設全部保留。' }));
      const all = rows();
      const presetRows = all.filter((r) => typeof S.preset[r.key] === 'string' && S.preset[r.key] && S.preset[r.key] !== r.current);
      if (presetRows.length) {
        modal.appendChild(
          h('div', { class: 'sat-opt-buttons', style: 'justify-content:flex-start;margin-top:0' }, btn('sat-pw-apply-preset', '套用這台電腦上次的選擇（' + presetRows.length + ' 列）', () => {
            presetRows.forEach((r) => (S.choices[r.key] = { value: S.preset[r.key], dirty: true }));
            render();
          }))
        );
      }
      const tbl = h('table', { class: 'sat-opt-table', id: 'sat-pw-types' }, h('thead', null, h('tr', null, h('th', { text: '列印類型' }), h('th', { text: '目前' }), h('th', { text: '變更為' }), h('th', { text: '刪除' }))));
      const tb = h('tbody');
      let orphanHeader = false;
      const roleOpts = ROLES.filter((r) => S.roles[r.id]).map((r) => ({ value: '__role:' + r.id, text: '套用角色：' + r.label + '（' + S.roles[r.id] + '）' }));
      all.forEach((r, i) => {
        if (!r.inTypes && !orphanHeader) {
          orphanHeader = true;
          tb.appendChild(h('tr', { class: 'sat-opt-sub' }, h('td', { colspan: '4', text: '其他既有設定（目前類型清單沒有，預設保留）' })));
        }
        const c = S.choices[r.key];
        const keepLabel = '不變更（目前：' + (r.current || '未設定') + '）';
        const ctl = printerControl('sat-pw-type-' + i, c ? c.value : '__keep', (v) => (S.choices[r.key] = { value: v, dirty: true }), roleOpts, keepLabel);
        ctl.dataset.key = r.key;
        let del = null;
        if (r.current !== null) {
          del = h('input', { type: 'checkbox', id: 'sat-pw-del-' + i, checked: S.deletions.has(r.key), title: '刪除此列' });
          del.dataset.key = r.key;
          del.addEventListener('change', () => (del.checked ? S.deletions.add(r.key) : S.deletions.delete(r.key)));
        }
        const hint = typeof S.preset[r.key] === 'string' && S.preset[r.key] && S.preset[r.key] !== r.current ? h('div', { class: 'sat-opt-hint', text: '上次選擇：' + S.preset[r.key] }) : null;
        tb.appendChild(h('tr', { dataset: { key: r.key } }, h('td', { text: r.display }), h('td', { text: r.current || '—' }), h('td', null, ctl, hint), h('td', null, del ? h('label', null, del, ' 刪除此列') : null)));
      });
      tbl.appendChild(tb);
      modal.appendChild(tbl);
      modal.appendChild(h('div', { class: 'sat-opt-buttons' }, btn('sat-pw-back', '上一步', () => ((S.step = 1), setMsg(''), render())), btn('sat-pw-next', '下一步：檢查差異', () => ((S.step = 3), setMsg(''), render()), true)));
    }

    function renderDiff() {
      const ch = changes();
      const diff = L.diffPrinterConf(S.current, ch, { deletions: Array.from(S.deletions), types: S.types, printers: S.online ? S.printers : null, turtleOnline: S.online });
      modal.appendChild(h('div', { class: 'sat-opt-hint', text: '步驟三：確認差異。' }));
      modal.appendChild(h('div', { class: 'sat-opt-big', text: '這會修改整間店所有電腦的印表機設定。' }));
      modal.appendChild(h('div', { class: 'sat-opt-hint', text: '印表機名稱是每台電腦自己的名稱；店裡若有多台電腦且印表機名稱不同，寫入後其他電腦可能印不出來。' }));
      if (!diff.length) {
        modal.appendChild(h('div', { id: 'sat-pw-nochange', text: '沒有任何變更。' }));
      } else {
        const tb = h('tbody');
        diff.forEach((d) =>
          tb.appendChild(
            h(
              'tr',
              { class: d.missingPrinter ? 'sat-opt-missing' : '', dataset: { key: d.key, status: d.status } },
              h('td', { text: d.display }),
              h('td', { text: d.before || '—' }),
              h('td', { text: d.after || '—' }),
              h('td', null, STATUS_ZH[d.status], d.missingPrinter ? h('div', { class: 'sat-pw-warn', text: '此電腦找不到這台印表機' }) : null)
            )
          )
        );
        modal.appendChild(h('table', { class: 'sat-opt-table', id: 'sat-pw-diff' }, h('thead', null, h('tr', null, h('th', { text: '類型' }), h('th', { text: '目前' }), h('th', { text: '變更後' }), h('th', { text: '狀態' }))), tb));
      }
      const write = btn('sat-pw-write', S.busy ? '寫入中…' : '確認寫入', () => doWrite(), true, !diff.length || S.busy || S.submitted);
      modal.appendChild(h('div', { class: 'sat-opt-buttons' }, btn('sat-pw-back', '上一步', () => ((S.step = 2), setMsg(''), render()), false, S.busy || S.submitted), btn('sat-pw-close', '關閉', close, false, S.busy), write));
    }

    function renderDone() {
      modal.appendChild(h('div', { id: 'sat-pw-done', text: '印表機設定已更新。' }));
      modal.appendChild(h('div', { class: 'sat-opt-big', text: '請按「重新整理」讓 SPX 套用新設定（否則離開本頁時 SPX 可能把舊值存回去）。' }));
      modal.appendChild(h('div', { class: 'sat-opt-buttons' }, btn('sat-pw-close', '關閉', close), btn('sat-pw-reload', '重新整理', reloadPage, true)));
    }

    async function doWrite() {
      if (S.busy || S.submitted || !wizardApi) return;
      const ch = changes();
      const dels = Array.from(S.deletions).filter((k) => k in L.confMap(S.current));
      if (!Object.keys(ch).length && !dels.length) return;
      S.busy = true;
      setMsg('');
      render();
      try {
        // 1. 樂觀鎖：寫入前重讀，跟開精靈時讀到的比較
        const latest = await wizardApi.get(CONF_GET, {}, { signal: ctx.signal });
        if (ctx.signal.aborted) return;
        if (!latest.ok) {
          setMsg('無法重新讀取目前設定，沒有寫入：' + (latest.message || latest.retcode), 'error');
          return;
        }
        const latestList = L.normalizeConfList(latest.data && latest.data.list);
        if (L.confFingerprint(latestList) !== L.confFingerprint(S.current)) {
          S.current = latestList;
          setMsg('設定剛被別人改過，沒有寫入；已用最新設定重新計算差異，請再確認一次。', 'warn');
          return;
        }
        // 2. 組 body：以最新設定為底，只套用明確的變更與刪除
        const list = L.buildSaveList(latestList, ch, dels, S.types.map((t) => t.template_unique_key));
        S.submitted = true; // 同一個精靈實例只送出一次
        const r = await wizardApi.post(CONF_SAVE, { list }, { signal: ctx.signal });
        if (ctx.signal.aborted) return;
        if (!r.ok) {
          setMsg('寫入失敗：' + (r.message || 'retcode ' + r.retcode) + '（沒有更動任何本機設定）', 'error');
          return;
        }
        // 3. 寫後重讀驗證
        const after = await wizardApi.get(CONF_GET, {}, { signal: ctx.signal });
        const afterList = L.normalizeConfList(after.ok && after.data ? after.data.list : []);
        const v = after.ok ? L.verifySaved(afterList, ch, dels) : { ok: false, mismatches: ['（無法重讀）'] };
        doc.dispatchEvent(new root.CustomEvent('sat-printer-conf-changed'));
        if (!v.ok) {
          setMsg('已送出，但重新讀取後有項目和預期不同：' + v.mismatches.join('、') + '。請到 SPX 設定頁確認。', 'error');
          S.step = 4;
          return;
        }
        if (root.SatSettings) {
          await root.SatSettings.set('printerMappingPreset', Object.assign({}, S.preset, ch));
          await root.SatSettings.set('printerMappingRoles', Object.assign({ label: '', receipt: '', a4: '' }, S.roles));
        }
        toast('印表機設定已更新', 'success');
        S.step = 4;
        // 35 分鐘後回讀一次：被其他程式改回就提示（只提示，不自動改回）
        const fp = L.confFingerprint(afterList);
        ctx.timeout(async () => {
          const again = await wizardApi.get(CONF_GET, {}, { signal: ctx.signal });
          if (again.ok && L.confFingerprint(again.data && again.data.list) !== fp) toast('有其他程式改了印表機設定，請確認。', 'error', 8000);
        }, 35 * 60 * 1000);
      } finally {
        S.busy = false;
        if (!ctx.signal.aborted && overlay.isConnected) render();
      }
    }

    modal.appendChild(h('div', { text: '讀取設定中…' }));
    Promise.all([
      wizardApi ? wizardApi.get(CONF_GET, {}, { signal: ctx.signal }) : Promise.resolve({ ok: false, message: 'no-api' }),
      wizardApi ? wizardApi.get(TYPES_GET, {}, { signal: ctx.signal }) : Promise.resolve({ ok: false, message: 'no-api' }),
      root.SatPrint ? root.SatPrint.health() : Promise.resolve(false),
    ]).then(async ([conf, types, online]) => {
      if (ctx.signal.aborted || !overlay.isConnected) return;
      if (!conf.ok || !types.ok) {
        S.error = '無法讀取 SPX 的印表機設定：' + ((!conf.ok ? conf.message : types.message) || 'error');
        return render();
      }
      S.initial = L.normalizeConfList(conf.data && conf.data.list);
      S.current = S.initial.slice();
      S.types = (types.data && Array.isArray(types.data.list) ? types.data.list : []).filter((t) => t && t.template_unique_key);
      S.online = !!online;
      S.printers = online && root.SatPrint ? await root.SatPrint.printers() : [];
      const s = ctx.settings;
      S.roles = Object.assign({ label: '', receipt: '', a4: '' }, s.printerMappingRoles || {});
      S.preset = s.printerMappingPreset && typeof s.printerMappingPreset === 'object' ? s.printerMappingPreset : {};
      S.step = 1;
      render();
    });
  }

  root.SatRouter.register({
    id: 'optional.printerWizard',
    match: (url) => !!(Routes.PRINTER_CONF && Routes.PRINTER_CONF.test(url.pathname)),
    enabled: (s) => isOn(s, 'featurePrinterMapping'),
    enter(ctx) {
      ensureStyle();
      const wst = { el: null, state: null, bar: null };
      const open = () => openWizard(ctx, wst);
      let usingFab = false;
      function place() {
        if (ctx.signal.aborted || usingFab || (wst.bar && wst.bar.isConnected)) return;
        const wrap = doc.querySelector('.printer-config-wrapper');
        if (!wrap) return;
        wst.bar = ctx.el(
          h('div', { id: 'sat-printer-wizard-bar', class: 'sat-toolbar' }, h('span', { text: '用精靈一次設定「列印類型 → 印表機」，寫入前會先顯示差異。' }), h('button', { type: 'button', class: 'sat-btn sat-btn--primary', id: 'sat-printer-wizard-open', text: '印表機對應精靈', onclick: open }))
        );
        wrap.insertBefore(wst.bar, wrap.firstChild);
      }
      const wait = root.SatDom ? root.SatDom.waitFor(() => doc.querySelector('.printer-config-wrapper'), { timeoutMs: 8000, ctx }) : Promise.resolve(doc.querySelector('.printer-config-wrapper'));
      wait.then((wrap) => {
        if (ctx.signal.aborted) return;
        if (wrap) {
          place();
          ctx.onDom(place);
        } else if (root.SatUI) {
          usingFab = true;
          root.SatUI.fab('printer-wizard', '印表機對應精靈', open, { order: 40 });
          ctx.cleanup(() => root.SatUI.removeFab('printer-wizard'));
        }
      });
      if (root.location.hash === '#sat-printer-wizard') open();
    },
    onRoute(url, ctx) {
      void ctx;
      if (url.hash === '#sat-printer-wizard') {
        const btn = doc.getElementById('sat-printer-wizard-open') || doc.getElementById('sat-fab-printer-wizard');
        if (btn) btn.click();
      }
    },
  });

  // =====================================================================
  // 多店面板（optional.multiStore）＋ 崩潰復原（optional.multiStoreRecovery）
  // 鎖定層與掃描狀態由這裡的控制器自己持有，不放進 ctx（suspendAll 期間也不會被清掉）。
  // =====================================================================
  const CU = '/sp-api/current_user';
  const LIST_POINT = '/sp-api/current_user/list_point';
  const CHANGE_POINT = '/sp-api/current_user/change_point';
  const EXCEPT = ['optional.multiStore', 'optional.multiStoreRecovery'];
  const ADMIN_POINT_TYPES = []; // 管理點的 point_type 數值待現場確認（LC-O2）
  const MS = { running: false, abort: false, lock: null, msApi: null, recApi: null, recoveryChecked: false, heartbeat: null, deferTimer: null };

  function msApi() {
    if (!MS.msApi) {
      MS.msApi = client({
        moduleId: 'optional.multiStore',
        get: [CU, LIST_POINT].concat(Object.keys(L.METRICS).map((k) => L.METRICS[k].path)),
        post: [CHANGE_POINT],
      });
    }
    return MS.msApi;
  }
  function recApi() {
    if (!MS.recApi) MS.recApi = client({ moduleId: 'optional.multiStoreRecovery', get: [CU], post: [CHANGE_POINT] });
    return MS.recApi;
  }
  function blockUnload(e) {
    e.preventDefault();
    e.returnValue = '';
    return '';
  }
  function tabCount() {
    return new Promise((resolve) => {
      let done = false;
      const fin = (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      setTimeout(() => fin(null), 3000);
      try {
        const rt = root.chrome && root.chrome.runtime;
        if (!rt || !rt.sendMessage) return fin(null);
        rt.sendMessage({ type: 'spx:tabCount', action: 'spx:tabCount' }, (resp) => {
          void (rt.lastError && rt.lastError.message);
          if (typeof resp === 'number') return fin({ count: resp, tabId: null });
          if (resp && Number.isInteger(resp.count)) return fin({ count: resp.count, tabId: resp.tabId == null ? null : resp.tabId });
          if (resp && Number.isInteger(resp.tabCount)) return fin({ count: resp.tabCount, tabId: resp.tabId == null ? null : resp.tabId });
          fin(null);
        });
      } catch (_) {
        fin(null);
      }
    });
  }

  // ---------- heartbeat：讓其他分頁知道掃描還在進行 ----------
  // sessionStorage 每個分頁各自一份、同分頁 reload 後仍在 → 用來判斷「中斷紀錄是不是本分頁留下的」
  const MS_OWNER_KEY = 'sat-multistore-owner';
  function sessionGet(k) {
    try {
      return root.sessionStorage ? root.sessionStorage.getItem(k) : null;
    } catch (_) {
      return null;
    }
  }
  function sessionSet(k, v) {
    try {
      if (root.sessionStorage) root.sessionStorage.setItem(k, v);
    } catch (_) {}
  }
  function startHeartbeat(recBase) {
    stopHeartbeatSync();
    const hb = { timer: null, pending: Promise.resolve(), stopped: false, lastAt: Date.now() };
    // 一律用記憶體裡的紀錄整筆覆寫（只在掃描中），不讀回 storage
    hb.beat = () => {
      if (hb.stopped) return;
      hb.lastAt = Date.now();
      hb.pending = hb.pending.then(() => (hb.stopped ? null : storageSet({ multiStoreSweep: Object.assign({}, recBase, { heartbeatAt: Date.now() }) }))).catch(() => {});
    };
    hb.timer = setInterval(hb.beat, L.HEARTBEAT_MS);
    MS.heartbeat = hb;
  }
  // 掃描每一步（API 回來時）也順便更新：背景分頁的 setInterval 可能被瀏覽器節流
  function beat() {
    const hb = MS.heartbeat;
    if (hb && Date.now() - hb.lastAt >= 1000) hb.beat();
  }
  function stopHeartbeatSync() {
    const hb = MS.heartbeat;
    if (!hb) return null;
    hb.stopped = true;
    clearInterval(hb.timer);
    MS.heartbeat = null;
    return hb;
  }
  async function stopHeartbeat() {
    const hb = stopHeartbeatSync();
    if (hb) await hb.pending;
  }

  // ---------- 鎖定層 ----------
  function showLock(title) {
    ensureStyle();
    hideLock();
    const progress = h('div', { id: 'sat-ms-progress', text: '' });
    const abortBtn = h('button', { type: 'button', class: 'sat-btn', id: 'sat-ms-abort', text: '中止' });
    abortBtn.addEventListener('click', () => {
      MS.abort = true;
      abortBtn.disabled = true;
      abortBtn.textContent = '中止中…';
      say('已中止，正在切回原門市');
    });
    const titleEl = h('div', { id: 'sat-ms-lock-title', style: 'font-size:20px;font-weight:700;margin-bottom:8px', text: title });
    const extra = h('div', { id: 'sat-ms-lock-extra' });
    const box = h('div', { class: 'sat-opt-lockbox' }, titleEl, progress, extra, h('div', { class: 'sat-opt-buttons', style: 'justify-content:center' }, abortBtn));
    const lock = h('div', { id: 'sat-multistore-lock', class: 'sat-lock', role: 'alertdialog', 'aria-live': 'assertive' }, box);
    // 鎖定期間吞掉頁面上的按鍵（只有我們的按鈕可以操作）
    const stopKeys = (e) => {
      if (!lock.isConnected) return;
      if (lock.contains(e.target)) return;
      e.stopPropagation();
      e.preventDefault();
    };
    doc.addEventListener('keydown', stopKeys, true);
    (doc.body || doc.documentElement).appendChild(lock);
    MS.lock = { el: lock, titleEl, progress, extra, abortBtn, stopKeys };
    return MS.lock;
  }
  function setLockProgress(text) {
    if (MS.lock) MS.lock.progress.textContent = text;
  }
  function hideLock() {
    if (!MS.lock) return;
    doc.removeEventListener('keydown', MS.lock.stopKeys, true);
    MS.lock.el.remove();
    MS.lock = null;
  }
  function lockFailed(originName) {
    if (!MS.lock) showLock('');
    const L2 = MS.lock;
    L2.el.classList.add('sat-opt-failed');
    L2.titleEl.textContent = '未能切回原門市「' + originName + '」';
    L2.progress.textContent = '請用 SPX 右上角的門市選單手動切回「' + originName + '」，切回後再按下面的按鈕重新整理。';
    L2.abortBtn.remove();
    L2.extra.textContent = '';
    L2.extra.appendChild(h('div', { class: 'sat-opt-buttons', style: 'justify-content:center' }, h('button', { type: 'button', class: 'sat-btn sat-btn--primary', id: 'sat-ms-failed-reload', text: '我已手動切回，重新整理', onclick: reloadPage })));
  }

  // ---------- 切回原門市（重試 3 次：1s、2s、4s） ----------
  async function restoreOrigin(api, originId, timeoutMs) {
    const ok = (v) => v && v.ok && v.data && L.toPointId(v.data.current_point_id) === originId;
    const pre = await api.get(CU, {}, { timeoutMs });
    if (ok(pre)) return true; // 還在原門市（例如還沒切換就中止），不必再送 change_point
    for (let attempt = 0; attempt <= L.RESTORE_BACKOFF_MS.length; attempt++) {
      if (attempt > 0) await sleep(L.RESTORE_BACKOFF_MS[attempt - 1]);
      await api.post(CHANGE_POINT, { point_id: originId }, { timeoutMs });
      const v = await api.get(CU, {}, { timeoutMs });
      if (ok(v)) return true;
    }
    return false;
  }

  async function finishRestore(api, o) {
    setLockProgress('正在切回「' + o.originName + '」…');
    let ok = false;
    try {
      ok = await restoreOrigin(api, o.originId, o.timeoutMs);
    } catch (_) {
      ok = false;
    }
    const rec = (await storageGet(['multiStoreSweep'])).multiStoreSweep || {};
    root.removeEventListener('beforeunload', blockUnload);
    if (root.SatRouter) root.SatRouter.setBusy('multistore', false);
    if (ok) {
      const patch = { multiStoreSweep: Object.assign({}, rec, { originId: o.originId, originName: o.originName, state: 'restored', finishedAt: Date.now() }) };
      if (o.rows) patch.multiStoreLastResult = { at: Date.now(), aborted: !!o.aborted, reason: o.reason || '', rows: L.sanitizeRows(o.rows) };
      await storageSet(patch);
      MS.running = false;
      if (o.speakDone) {
        await Promise.race([say(o.aborted ? '已切回原門市' : '多店查詢完成，已切回原門市'), sleep(3000)]);
      }
      if (o.reload === false) {
        hideLock();
        if (root.SatRouter) root.SatRouter.resumeAll();
      } else {
        setLockProgress('已切回「' + o.originName + '」，重新整理中…');
        reloadPage();
      }
      return true;
    }
    await storageSet({ multiStoreSweep: Object.assign({}, rec, { originId: o.originId, originName: o.originName, state: 'restore_failed', finishedAt: Date.now() }) });
    MS.running = false;
    lockFailed(o.originName);
    say('注意，門市沒有切回，請手動切換', 10);
    return false;
  }

  async function runSweep(o) {
    const api = msApi();
    if (!api || MS.running) return;
    MS.running = true;
    MS.abort = false;
    const s = o.settings;
    const delayMs = Math.max(2, Number(s.multiStoreDelaySec) || 3) * 1000;
    const timeoutMs = Math.max(5, Number(s.multiStoreRequestTimeoutSec) || 15) * 1000;
    const defs = L.metricDefs(s.multiStoreMetrics);
    const run = { reason: '', lastChangeAt: 0 };
    // 崩潰復原紀錄：一定在第一次 change_point 之前寫入
    const sweepId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const recBase = { originId: o.originId, originName: o.originName, startedAt: Date.now(), tabId: o.tabId == null ? null : o.tabId, sweepId, state: 'running' };
    sessionSet(MS_OWNER_KEY, sweepId);
    await storageSet({ multiStoreSweep: Object.assign({}, recBase, { heartbeatAt: Date.now() }) });
    startHeartbeat(recBase);
    root.SatRouter.setBusy('multistore', true);
    root.SatRouter.suspendAll('multistore', { except: EXCEPT });
    showLock('多店查詢中，請勿操作');
    root.addEventListener('beforeunload', blockUnload);
    const rows = [];
    const total = o.targets.length + 1;

    // 收到 2104016：自己切換後 3 秒內 → 等 1 秒重試一次；其他情況立即中止
    async function guarded(fn) {
      let r = await fn();
      if (r && r.retcode === L.POINT_CHANGED) {
        if (L.on2104016Policy({ msSinceChange: run.lastChangeAt ? Date.now() - run.lastChangeAt : Infinity, retried: false }) === 'retry') {
          await sleep(1000);
          r = await fn();
          if (r && r.retcode === L.POINT_CHANGED) return { abort: true, r };
          return { abort: false, r };
        }
        return { abort: true, r };
      }
      return { abort: false, r };
    }
    async function collect(pointId, name) {
      const row = { pointId, name, metrics: {}, error: '' };
      const errs = [];
      for (const def of defs) {
        if (MS.abort) break;
        const g = await guarded(() => api.get(def.path, L.metricQuery(def, Date.now()), { timeoutMs }));
        beat();
        if (g.abort) {
          run.reason = 'point-changed';
          errs.push('門市被切換（2104016），已中止');
          break;
        }
        if (g.r.ok) row.metrics[def.id] = L.metricValue(def.id, g.r.data);
        else {
          row.metrics[def.id] = null;
          errs.push(def.label + '失敗');
        }
      }
      row.error = errs.join('；');
      return row;
    }
    async function waitDelay(ms) {
      const end = Date.now() + ms;
      while (Date.now() < end && !MS.abort) await sleep(Math.min(100, end - Date.now()));
    }

    try {
      setLockProgress('第 1/' + total + ' 間：' + o.originName);
      rows.push(await collect(o.originId, o.originName));
      for (let i = 0; i < o.targets.length; i++) {
        if (MS.abort || run.reason) break;
        await waitDelay(delayMs); // 節流：店與店之間至少 multiStoreDelaySec
        if (MS.abort) break;
        const tgt = o.targets[i];
        setLockProgress('第 ' + (i + 2) + '/' + total + ' 間：' + tgt.name);
        const cp = await api.post(CHANGE_POINT, { point_id: tgt.pointId }, { timeoutMs });
        run.lastChangeAt = Date.now();
        beat();
        if (!cp.ok) {
          if (cp.retcode === L.POINT_CHANGED) {
            run.reason = 'point-changed';
            rows.push({ pointId: tgt.pointId, name: tgt.name, metrics: {}, error: '門市被切換（2104016），已中止' });
            break;
          }
          rows.push({ pointId: tgt.pointId, name: tgt.name, metrics: {}, error: '切換失敗（' + (cp.message || cp.retcode) + '）' });
          continue; // 不重試，跳下一間
        }
        const g = await guarded(() => api.get(CU, {}, { timeoutMs }));
        if (g.abort) {
          run.reason = 'point-changed';
          rows.push({ pointId: tgt.pointId, name: tgt.name, metrics: {}, error: '門市被切換（2104016），已中止' });
          break;
        }
        const cur = g.r.ok && g.r.data ? L.toPointId(g.r.data.current_point_id) : null;
        if (cur !== tgt.pointId) {
          run.reason = g.r.ok ? 'mismatch' : 'verify-failed';
          rows.push({ pointId: tgt.pointId, name: tgt.name, metrics: {}, error: g.r.ok ? '切換後驗證不符，已中止' : '無法驗證目前門市，已中止' });
          break;
        }
        rows.push(await collect(tgt.pointId, tgt.name));
      }
    } catch (e) {
      run.reason = run.reason || 'error';
      if (root.console) root.console.warn('[sat optional] 多店查詢例外', e);
    } finally {
      const aborted = MS.abort || !!run.reason;
      if (run.reason && !MS.abort) say('已中止，正在切回原門市');
      await stopHeartbeat(); // 先停 heartbeat，避免之後又把紀錄寫回 running
      await finishRestore(api, { originId: o.originId, originName: o.originName, timeoutMs, rows, aborted, reason: MS.abort ? 'user' : run.reason, speakDone: true });
    }
  }

  function confirmSweep(o) {
    return new Promise((resolve) => {
      const { overlay, modal } = makeOverlay('sat-multistore-confirm', '多店查詢確認');
      const boxes = [];
      modal.appendChild(h('div', { class: 'sat-opt-title', text: '多店查詢（實驗性）' }));
      const list = h('div', { style: 'max-height:240px;overflow:auto;margin:6px 0' });
      o.targets.forEach((t, i) => {
        const cb = h('input', { type: 'checkbox', id: 'sat-ms-store-' + i, checked: true });
        cb.dataset.pointId = String(t.pointId);
        boxes.push({ cb, t });
        list.appendChild(h('div', null, h('label', { htmlFor: 'sat-ms-store-' + i }, cb, ' ' + t.name)));
      });
      modal.appendChild(h('div', { text: '原門市：' + o.originName + '（會先查原門市）' }));
      modal.appendChild(list);
      if (o.truncated) modal.appendChild(h('div', { class: 'sat-opt-hint', text: '門市超過上限，只列出前 ' + o.targets.length + ' 間。' }));
      const est = h('div', { id: 'sat-ms-estimate' });
      const updateEst = () => (est.textContent = '預估時間：約 ' + L.estimateSeconds(boxes.filter((b) => b.cb.checked).length + 1, o.delaySec) + ' 秒');
      boxes.forEach((b) => b.cb.addEventListener('change', updateEst));
      updateEst();
      modal.appendChild(est);
      modal.appendChild(h('div', { class: 'sat-opt-warn', text: '執行期間會暫時切換登入門市，請勿在其他電腦用同一個帳號操作。' }));
      modal.appendChild(h('div', { class: 'sat-opt-warn', text: '完成後會自動切回「' + o.originName + '」並重新整理本頁。' }));
      const finish = (v) => {
        overlay.remove();
        resolve(v);
      };
      const cancel = h('button', { type: 'button', class: 'sat-btn', id: 'sat-ms-confirm-cancel', text: '取消', onclick: () => finish(null) });
      const start = h('button', {
        type: 'button',
        class: 'sat-btn sat-btn--primary',
        id: 'sat-ms-confirm-start',
        text: '開始',
        onclick: () => {
          const sel = boxes.filter((b) => b.cb.checked).map((b) => b.t);
          finish(sel.length ? sel : null);
        },
      });
      overlay.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          finish(null);
        }
      });
      modal.appendChild(h('div', { class: 'sat-opt-buttons' }, start, cancel));
      cancel.focus(); // 預設焦點在「取消」
    });
  }

  async function startFlow(ctx) {
    if (MS.running || doc.getElementById('sat-multistore-confirm')) return;
    const api = msApi();
    if (!api) return;
    const s = ctx.settings;
    const timeoutMs = Math.max(5, Number(s.multiStoreRequestTimeoutSec) || 15) * 1000;
    // 1. 目前門市
    const cu = await api.get(CU, {}, { timeoutMs });
    const originId = cu.ok && cu.data ? L.toPointId(cu.data.current_point_id) : null;
    if (!originId) return toast('無法取得目前門市，沒有執行。', 'error');
    const originName = String(cu.data.current_point_name || '#' + originId);
    // 2. 門市清單
    const lp = await api.get(LIST_POINT, {}, { timeoutMs: Math.max(timeoutMs, 30000) });
    if (!lp.ok) return toast('無法取得門市清單，沒有執行。', 'error');
    const plan = L.sweepPlan(lp.data && lp.data.point_list, { originId, maxStores: s.multiStoreMaxStores, adminTypes: ADMIN_POINT_TYPES });
    if (!plan.targets.length) return toast('沒有其他可以查詢的門市。', 'info');
    // 3. 只能開一個 SPX 分頁
    const tc = await tabCount();
    if (!tc) return toast('無法確認 SPX 分頁數，沒有執行。', 'error');
    if (tc.count > 1) return toast('請先關閉其他 SPX 分頁（共 ' + tc.count + ' 個）', 'error', 5000);
    // 4. 我們自己的批次工作
    if ((root.SatRouter.isBusy && root.SatRouter.isBusy()) || (root.SatPrint && root.SatPrint.isBusy && root.SatPrint.isBusy())) return toast('目前有批次工作正在執行，請完成後再試。', 'error');
    // 5. 確認
    const sel = await confirmSweep({ originName, targets: plan.targets, truncated: plan.truncated, delaySec: s.multiStoreDelaySec });
    if (!sel || ctx.signal.aborted) return;
    closePanel();
    await runSweep({ originId, originName, targets: sel, settings: s, tabId: tc.tabId });
  }

  let panelState = { sortCol: null, sortDir: 'asc' };
  function closePanel() {
    const p = doc.getElementById('sat-multistore-panel');
    if (p) p.remove();
  }
  async function openPanel(ctx) {
    ensureStyle();
    closePanel();
    const data = await storageGet(['multiStoreLastResult']);
    const res = data.multiStoreLastResult;
    const defs = L.metricDefs(ctx.settings.multiStoreMetrics);
    const panel = ctx.el(h('div', { id: 'sat-multistore-panel', role: 'dialog', 'aria-label': '多店面板' }));
    (doc.body || doc.documentElement).appendChild(panel);
    function render() {
      panel.textContent = '';
      panel.appendChild(h('div', { class: 'sat-opt-title', text: '多店面板（實驗性）' }));
      if (!res || !Array.isArray(res.rows) || !res.rows.length) {
        panel.appendChild(h('div', { id: 'sat-ms-empty', text: '尚無資料。按「開始查詢」會逐店切換讀取，最後自動切回原門市。' }));
      } else {
        panel.appendChild(h('div', { class: 'sat-opt-hint', id: 'sat-ms-time', text: '資料時間：' + L.ymdhm(res.at) + (res.aborted ? '（已中止，資料不完整）' : '') }));
        const cols = [{ id: 'name', label: '門市' }].concat(defs.map((d) => ({ id: d.id, label: d.label + (d.unverified ? '（待驗證）' : '') })), [{ id: 'error', label: '狀態' }]);
        const thead = h(
          'tr',
          null,
          cols.map((c) => {
            const th = h('th', { class: 'sat-opt-sortable', text: c.label + (panelState.sortCol === c.id ? (panelState.sortDir === 'asc' ? ' ▲' : ' ▼') : ''), dataset: { col: c.id } });
            th.addEventListener('click', () => {
              panelState = { sortCol: c.id, sortDir: panelState.sortCol === c.id && panelState.sortDir === 'asc' ? 'desc' : 'asc' };
              render();
            });
            return th;
          })
        );
        const rows = panelState.sortCol ? L.sortRows(res.rows, panelState.sortCol, panelState.sortDir) : res.rows;
        const tb = h('tbody');
        rows.forEach((r) =>
          tb.appendChild(
            h(
              'tr',
              { dataset: { pointId: r.pointId } },
              cols.map((c) => {
                if (c.id === 'name') return h('td', { text: r.name });
                if (c.id === 'error') return h('td', { text: r.error || '成功' });
                const v = r.metrics ? r.metrics[c.id] : null;
                return h('td', { text: typeof v === 'number' ? L.formatAmount(v) : '—' });
              })
            )
          )
        );
        panel.appendChild(h('table', { class: 'sat-opt-table', id: 'sat-ms-table' }, h('thead', null, thead), tb));
      }
      panel.appendChild(
        h(
          'div',
          { class: 'sat-opt-buttons' },
          h('button', { type: 'button', class: 'sat-btn', id: 'sat-ms-close', text: '關閉', onclick: closePanel }),
          h('button', { type: 'button', class: 'sat-btn sat-btn--primary', id: 'sat-ms-start', text: '開始查詢', onclick: () => startFlow(ctx) })
        )
      );
    }
    render();
  }

  root.SatRouter.register({
    id: 'optional.multiStore',
    match: () => true,
    enabled: (s) => isOn(s, 'featureMultiStoreDashboard'),
    enter(ctx) {
      ensureStyle();
      const api = msApi();
      if (!api) return;
      const s = ctx.settings;
      api.get(LIST_POINT, {}, { timeoutMs: Math.max(30000, (Number(s.multiStoreRequestTimeoutSec) || 15) * 1000), signal: ctx.signal }).then(async (lp) => {
        if (ctx.signal.aborted || !lp.ok) return;
        if (!L.shouldShowButton(lp.data && lp.data.point_list, { adminTypes: ADMIN_POINT_TYPES })) return;
        if (root.SatUI) {
          root.SatUI.fab('multistore', '多店面板', () => openPanel(ctx), { order: 90, title: '多店面板（實驗性）' });
          ctx.cleanup(() => root.SatUI.removeFab('multistore'));
        }
        // reload 回來後自動顯示剛查完的結果（一次）
        const d = await storageGet(['multiStoreSweep', 'multiStoreLastResult']);
        const rec = d.multiStoreSweep;
        const res = d.multiStoreLastResult;
        if (!ctx.signal.aborted && rec && rec.state === 'restored' && !rec.shownAt && res && Date.now() - Number(res.at) < 5 * 60 * 1000) {
          await storageSet({ multiStoreSweep: Object.assign({}, rec, { shownAt: Date.now() }) });
          openPanel(ctx);
        }
      });
    },
    leave() {
      closePanel();
    },
  });

  // 崩潰復原：每次載入檢查一次中斷紀錄（30 分鐘內自動切回；超過只提示）
  // 若紀錄的 heartbeat 還新鮮、又不是本分頁留下的 → 另一個分頁正在掃描，不動紀錄，之後每 3 秒再看一次
  async function recoveryCheck(notifiedDefer) {
    MS.deferTimer = null;
    const rec = (await storageGet(['multiStoreSweep'])).multiStoreSweep;
    const sessionOwner = sessionGet(MS_OWNER_KEY);
    let ownTabId = null;
    // 只有 sessionStorage 對得上時才需要問 background 本分頁的 tabId（排除「複製分頁」連 sessionStorage 一起複製）
    if (rec && rec.sweepId && sessionOwner && String(sessionOwner) === String(rec.sweepId) && rec.tabId != null) {
      const tc = await tabCount();
      ownTabId = tc && tc.tabId != null ? tc.tabId : null;
    }
    const decision = L.recoveryDecision(rec, Date.now(), { running: MS.running, sessionOwner, ownTabId });
    if (decision === 'none') return;
    if (decision === 'defer') {
      if (!notifiedDefer) toast('另一個分頁正在進行多店查詢，本分頁暫不動作。', 'info', 6000);
      MS.deferTimer = setTimeout(() => recoveryCheck(true).catch(() => {}), 3000);
      return;
    }
    const originId = L.toPointId(rec.originId);
    const originName = String(rec.originName || '#' + originId);
    if (decision === 'notify') {
      await storageSet({ multiStoreSweep: Object.assign({}, rec, { state: 'stale_notified' }) });
      toast('上次多店查詢中斷超過 30 分鐘，沒有自動切回；請確認目前門市是否為「' + originName + '」。', 'error', 10000);
      return;
    }
    const api = recApi();
    if (!api || MS.running) return;
    MS.running = true;
    root.SatRouter.setBusy('multistore', true);
    root.SatRouter.suspendAll('multistore-recovery', { except: EXCEPT });
    showLock('上次多店查詢中斷，正在切回「' + originName + '」');
    if (MS.lock) MS.lock.abortBtn.remove();
    const timeoutMs = Math.max(5, Number((root.SatRouter.settings() || {}).multiStoreRequestTimeoutSec) || 15) * 1000;
    // 已經在原門市 → 只更新紀錄，不 reload；不在 → 切回並 reload
    const cur = await api.get(CU, {}, { timeoutMs });
    const already = cur.ok && cur.data && L.toPointId(cur.data.current_point_id) === originId;
    await finishRestore(api, { originId, originName, timeoutMs, rows: null, aborted: true, reason: 'recovery', speakDone: false, reload: !already });
    if (already) toast('上次多店查詢中斷，已確認目前在原門市「' + originName + '」。', 'success', 5000);
  }

  root.SatRouter.register({
    id: 'optional.multiStoreRecovery',
    match: () => true,
    enabled: () => true,
    enter() {
      if (MS.recoveryChecked) return;
      MS.recoveryChecked = true;
      recoveryCheck(false).catch((e) => root.console && root.console.warn('[sat optional] 多店復原檢查失敗', e));
    },
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

/*
 * features/optional-logic.js — 選用功能（投庫單、印表機對應精靈、多店面板）的純函式
 * UMD：瀏覽器 globalThis.SatOptionalLogic；node module.exports。沒有 DOM、沒有 chrome。
 *
 * ── 投庫單 ────────────────────────────────────────────────────────
 * BUILTIN_TEMPLATE                       內建暫定版型（layout.status = 'pending'）
 * SOURCE_WHITELIST / PLACEHOLDERS        版型 source、{佔位符} 的白名單
 * normalizeTemplate(t) → template        不合法 → 內建版型（附 _fallback:true）
 * parseShifts(text) → string[]
 * parseAmount(v) → {value:int, ok:boolean, empty:boolean}
 * formatAmount(n) → '12,345'
 * denomTotal(counts, values) → {rows:[{value,count,subtotal}], total}
 * resolveSource(source, data) → string   data = {now, currentUser, shift, cashList, settings}
 * defaultValues(template, data) → {fieldKey: value}
 * fillPlaceholders(text, vars) → string  只替換白名單佔位符，不執行運算式
 * buildSlipModel(template, values, {printedAt}) → {status, pending, title, blocks:[...]}
 * renderSlip(template, values, opts) → HTML 字串（所有文字都跳脫）
 * slipDocument(template, values, opts) → {html, widthMm, heightMm}（完整列印文件）
 * validateSlip(template, values) → string[]（錯誤訊息）
 * historyAdd(history, entry, max=30) / findDuplicate(history, date, shift)
 * pickRecentReset(record, {nowMs, pointId, currentAmount, windowMs=600000}) → number|null
 *
 * ── 印表機對應精靈 ────────────────────────────────────────────────
 * normalizeConfList(list) → [{template_unique_key, printer_name}]
 * confFingerprint(list) → string（依 key 排序後 JSON，樂觀鎖用）
 * buildWizardRows(types, current, preset) → [{key, display, current, inTypes, suggested}]
 * resolveChoice(choice, roles) → string|null（null＝不變更）
 * diffPrinterConf(current, changes, {deletions, types, printers, turtleOnline}) → [{key, display, before, after, status, missingPrinter}]
 * buildSaveList(latest, changes, deletions, typeOrder) → list（保留既有順序、預設不刪除、去重、丟空白 key）
 * verifySaved(list, changes, deletions) → {ok, mismatches:[key]}
 *   註：本檔與 features/optional.js 從不讀寫 localStorage.labelTypeCodeDeviceMap。
 *
 * ── 多店面板 ──────────────────────────────────────────────────────
 * POINT_CHANGED = 2104016
 * isAdminPoint(p, adminTypes) → boolean
 * sweepPlan(pointList, {originId, maxStores, adminTypes}) → {targets, eligible, skippedAdmin, truncated, originFound}
 * shouldShowButton(pointList, {adminTypes}) → boolean（扣掉管理點後 > 1 間）
 * estimateSeconds(n, delaySec) → 秒
 * on2104016Policy({msSinceChange, retried}) → 'retry'|'abort'
 * recoveryAction(record, nowMs) → 'restore'|'notify'|'none'
 * recoveryDecision(record, nowMs, {running, sessionOwner, ownTabId}) → 'restore'|'notify'|'defer'|'none'
 *   heartbeatAt 在 HEARTBEAT_STALE_MS 內、且紀錄不是本分頁留下的 → 'defer'（另一個分頁還在掃描）
 * HEARTBEAT_MS = 2500、HEARTBEAT_STALE_MS = 10000
 * RESTORE_BACKOFF_MS = [1000, 2000, 4000]
 * METRICS / metricDefs(ids) / metricValue(id, data)
 * sanitizeRows(rows) → 只留店名、數字、錯誤字串
 * sortRows(rows, col, dir) → 新陣列
 */
(function (root, factory) {
  const api = factory();
  root.SatOptionalLogic = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------- 共用 ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function deepFreeze(o) {
    if (o && typeof o === 'object') {
      Object.values(o).forEach(deepFreeze);
      Object.freeze(o);
    }
    return o;
  }
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const pad2 = (n) => String(n).padStart(2, '0');
  function ymd(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function ymdhm(ms) {
    const d = new Date(ms);
    return ymd(ms) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

  // =====================================================================
  // 投庫單
  // =====================================================================
  const BUILTIN_TEMPLATE = deepFreeze({
    version: 1,
    name: '暫定通用版型（待提供紙本格式）',
    paper: { widthMm: 80, heightMm: null, marginMm: 3, orientation: 1 },
    fontPx: 14,
    copies: 1,
    fields: [
      { key: 'storeName', label: '門市', source: 'current_user.current_point_name', editable: true },
      { key: 'date', label: '日期', source: 'today', type: 'date', editable: true },
      { key: 'shift', label: '班別', type: 'select', optionsFrom: 'setting.depositSlipShifts', required: true },
      { key: 'amount', label: '物流金額', source: 'shift.amount_before_reset', type: 'amount', editable: true },
      { key: 'dropoffCash', label: '寄件運費現金', source: 'cash_list.today.total_amount', type: 'amount', optional: true, enabled: false },
      { key: 'denoms', label: '現金明細', type: 'denoms', values: [1000, 500, 200, 100, 50, 10, 5, 1] },
      { key: 'staff', label: '交班人', type: 'text', editable: true },
      { key: 'receiver', label: '收款人', type: 'text', editable: true },
      { key: 'note', label: '備註', type: 'text', editable: true },
    ],
    layout: {
      status: 'pending',
      blocks: [
        { type: 'title', text: '投庫單' },
        { type: 'row', cells: [{ field: 'storeName' }, { field: 'date' }] },
        { type: 'row', cells: [{ field: 'shift' }] },
        { type: 'row', cells: [{ field: 'amount', big: true }] },
        { type: 'denomTable', field: 'denoms', showSubtotal: true, showDiffAgainst: 'amount' },
        { type: 'row', cells: [{ field: 'note' }] },
        { type: 'signature', fields: ['staff', 'receiver'] },
        { type: 'footer', text: '列印時間 {printedAt}' },
      ],
    },
  });

  const SOURCE_WHITELIST = Object.freeze([
    'today',
    'now',
    'current_user.current_point_name',
    'shift.amount_before_reset',
    'shift.latest_reset_time',
    'shift.most_recent_transaction_time',
    'cash_list.today.total_amount',
  ]);
  const PLACEHOLDERS = Object.freeze(['printedAt', 'date', 'shift', 'storeName']);
  const FIELD_TYPES = ['text', 'date', 'select', 'amount', 'denoms'];
  const BLOCK_TYPES = ['title', 'row', 'denomTable', 'signature', 'footer', 'text'];
  const PENDING_BANNER = '暫定版型';

  function isAllowedSource(src) {
    if (typeof src !== 'string') return false;
    if (SOURCE_WHITELIST.includes(src)) return true;
    return /^setting\.[A-Za-z][A-Za-z0-9]*$/.test(src);
  }

  function normalizeTemplate(t) {
    const fallback = () => Object.assign(clone(BUILTIN_TEMPLATE), { _fallback: !!t });
    if (!isObj(t)) return fallback();
    if (!Array.isArray(t.fields) || !t.fields.length || !isObj(t.layout) || !Array.isArray(t.layout.blocks)) return fallback();
    const out = { version: Number(t.version) || 1, name: String(t.name || '自訂版型'), paper: {}, fontPx: 14, copies: 1, fields: [], layout: { status: 'pending', blocks: [] } };
    const p = isObj(t.paper) ? t.paper : {};
    const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Number(v))) : d);
    out.paper.widthMm = num(p.widthMm, 40, 210, 80);
    out.paper.heightMm = p.heightMm == null ? null : num(p.heightMm, 30, 600, null);
    out.paper.marginMm = num(p.marginMm, 0, 20, 3);
    out.paper.orientation = p.orientation === 2 ? 2 : 1;
    out.fontPx = num(t.fontPx, 8, 32, 14);
    out.copies = Math.round(num(t.copies, 1, 3, 1));
    const seen = new Set();
    t.fields.forEach((f) => {
      if (!isObj(f) || typeof f.key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(f.key) || seen.has(f.key)) return;
      seen.add(f.key);
      const nf = { key: f.key, label: String(f.label == null ? f.key : f.label), type: FIELD_TYPES.includes(f.type) ? f.type : 'text' };
      if (f.source !== undefined) nf.source = isAllowedSource(f.source) ? f.source : '';
      if (typeof f.optionsFrom === 'string') nf.optionsFrom = /^setting\.[A-Za-z][A-Za-z0-9]*$/.test(f.optionsFrom) ? f.optionsFrom : '';
      if (Array.isArray(f.options)) nf.options = f.options.map(String);
      if (nf.type === 'denoms') nf.values = (Array.isArray(f.values) ? f.values : BUILTIN_TEMPLATE.fields[5].values).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      ['editable', 'required', 'optional'].forEach((k) => f[k] !== undefined && (nf[k] = !!f[k]));
      if (f.enabled !== undefined) nf.enabled = !!f.enabled;
      out.fields.push(nf);
    });
    if (!out.fields.length) return fallback();
    out.layout.status = t.layout.status === 'ready' ? 'ready' : 'pending';
    t.layout.blocks.forEach((b) => {
      if (!isObj(b) || !BLOCK_TYPES.includes(b.type)) return;
      const nb = { type: b.type };
      if (b.text !== undefined) nb.text = String(b.text);
      if (b.field !== undefined) nb.field = String(b.field);
      if (Array.isArray(b.cells)) nb.cells = b.cells.filter(isObj).map((c) => ({ field: String(c.field || ''), big: !!c.big }));
      if (Array.isArray(b.fields)) nb.fields = b.fields.map(String);
      if (b.showSubtotal !== undefined) nb.showSubtotal = !!b.showSubtotal;
      if (b.showDiffAgainst !== undefined) nb.showDiffAgainst = String(b.showDiffAgainst);
      out.layout.blocks.push(nb);
    });
    return out;
  }

  function parseShifts(text) {
    return String(text == null ? '' : text)
      .split(/[,，、\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
  }

  function parseAmount(v) {
    if (v === null || v === undefined) return { value: 0, ok: true, empty: true };
    if (typeof v === 'number') return Number.isFinite(v) ? { value: Math.round(v), ok: true, empty: false } : { value: 0, ok: false, empty: false };
    const s = String(v).replace(/[,\s，]/g, '').replace(/^NT\$/i, '').replace(/^\$/, '');
    if (s === '') return { value: 0, ok: true, empty: true };
    if (!/^-?\d+(\.\d+)?$/.test(s)) return { value: 0, ok: false, empty: false };
    return { value: Math.round(Number(s)), ok: true, empty: false };
  }

  function formatAmount(n) {
    const v = Math.round(Number(n) || 0);
    const neg = v < 0;
    const s = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (neg ? '-' : '') + s;
  }

  function denomTotal(counts, values) {
    const vals = (Array.isArray(values) ? values : BUILTIN_TEMPLATE.fields[5].values).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    const c = isObj(counts) ? counts : {};
    let total = 0;
    const rows = vals.map((value) => {
      const raw = c[value] !== undefined ? c[value] : c[String(value)];
      const n = Math.max(0, Math.floor(Number(raw) || 0));
      const subtotal = n * value;
      total += subtotal;
      return { value, count: n, subtotal };
    });
    return { rows, total };
  }

  function resolveSource(source, data) {
    data = data || {};
    if (!isAllowedSource(source)) return '';
    const now = Number(data.now) || Date.now();
    const cu = isObj(data.currentUser) ? data.currentUser : {};
    const sh = isObj(data.shift) ? data.shift : {};
    switch (source) {
      case 'today':
        return ymd(now);
      case 'now':
        return ymdhm(now);
      case 'current_user.current_point_name':
        return cu.current_point_name == null ? '' : String(cu.current_point_name);
      case 'shift.amount_before_reset': {
        if (sh.amount_before_reset == null) return '';
        const a = parseAmount(sh.amount_before_reset);
        return a.ok && !a.empty ? String(a.value) : a.empty ? '0' : '';
      }
      case 'shift.latest_reset_time':
      case 'shift.most_recent_transaction_time': {
        const k = source.slice(6);
        const sec = Number(sh[k]);
        return sec > 0 ? ymdhm(sec * 1000) : '';
      }
      case 'cash_list.today.total_amount': {
        const list = data.cashList && Array.isArray(data.cashList.list) ? data.cashList.list : [];
        const today = ymd(now);
        const hit = list.find((r) => r && Number(r.account_date) > 0 && ymd(Number(r.account_date) * 1000) === today);
        if (!hit) return '';
        const a = parseAmount(hit.total_amount);
        return a.ok && !a.empty ? String(a.value) : '';
      }
      default: {
        // setting.<key>
        const key = source.slice(8);
        const s = isObj(data.settings) ? data.settings : {};
        const v = s[key];
        return v == null || typeof v === 'object' ? '' : String(v);
      }
    }
  }

  function fieldOptions(field, settings) {
    if (Array.isArray(field.options)) return field.options.slice();
    if (field.optionsFrom) {
      const v = resolveSource(field.optionsFrom, { settings });
      return parseShifts(v);
    }
    return [];
  }

  function defaultValues(template, data) {
    const t = normalizeTemplate(template);
    const out = {};
    t.fields.forEach((f) => {
      if (f.type === 'denoms') out[f.key] = {};
      else if (f.source) out[f.key] = resolveSource(f.source, data);
      else out[f.key] = '';
    });
    return out;
  }

  function fillPlaceholders(text, vars) {
    const v = isObj(vars) ? vars : {};
    return String(text == null ? '' : text).replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => {
      if (!PLACEHOLDERS.includes(name)) return m;
      const x = Object.prototype.hasOwnProperty.call(v, name) ? v[name] : '';
      return x == null ? '' : String(x);
    });
  }

  function fieldText(field, value) {
    if (!field) return '';
    if (field.type === 'amount') {
      const a = parseAmount(value);
      return a.ok && !a.empty ? 'NT$ ' + formatAmount(a.value) : '';
    }
    return value == null ? '' : String(value);
  }

  function isFieldEnabled(f) {
    return !(f.optional && f.enabled === false);
  }

  function buildSlipModel(template, values, opts) {
    const t = normalizeTemplate(template);
    const vals = isObj(values) ? values : {};
    opts = opts || {};
    const byKey = {};
    t.fields.forEach((f) => (byKey[f.key] = f));
    const printedAt = opts.printedAt || ymdhm(Number(opts.now) || Date.now());
    const vars = { printedAt, date: vals.date || '', shift: vals.shift || '', storeName: vals.storeName || '' };
    const blocks = [];
    t.layout.blocks.forEach((b) => {
      if (b.type === 'title' || b.type === 'footer' || b.type === 'text') {
        blocks.push({ type: b.type, text: fillPlaceholders(b.text || '', vars) });
      } else if (b.type === 'row') {
        const cells = (b.cells || [])
          .map((c) => byKey[c.field])
          .filter((f) => f && f.type !== 'denoms' && isFieldEnabled(f))
          .map((f) => ({ key: f.key, label: f.label, value: fieldText(f, vals[f.key]), big: !!(b.cells.find((c) => c.field === f.key) || {}).big }));
        if (cells.length) blocks.push({ type: 'row', cells });
      } else if (b.type === 'denomTable') {
        const f = byKey[b.field];
        if (!f || f.type !== 'denoms') return;
        const dt = denomTotal(vals[f.key], f.values);
        const blk = { type: 'denomTable', label: f.label, rows: dt.rows, total: dt.total, showSubtotal: b.showSubtotal !== false, diff: null };
        const against = b.showDiffAgainst && byKey[b.showDiffAgainst];
        if (against) {
          const a = parseAmount(vals[against.key]);
          if (a.ok && !a.empty) blk.diff = dt.total - a.value;
        }
        blocks.push(blk);
      } else if (b.type === 'signature') {
        const labels = (b.fields || []).map((k) => byKey[k]).filter(Boolean).map((f) => ({ key: f.key, label: f.label, value: vals[f.key] == null ? '' : String(vals[f.key]) }));
        if (labels.length) blocks.push({ type: 'signature', fields: labels });
      }
    });
    // 選用欄位：開啟時（enabled:true）但版面沒排到 → 附在最後一列
    t.fields.forEach((f) => {
      if (f.optional && f.enabled === true && f.type !== 'denoms' && !t.layout.blocks.some((b) => (b.cells || []).some((c) => c.field === f.key))) {
        blocks.push({ type: 'row', cells: [{ key: f.key, label: f.label, value: fieldText(f, vals[f.key]), big: false }] });
      }
    });
    return { status: t.layout.status, pending: t.layout.status !== 'ready', banner: t.layout.status !== 'ready' ? PENDING_BANNER : '', paper: t.paper, fontPx: t.fontPx, blocks };
  }

  function renderSlip(template, values, opts) {
    const m = buildSlipModel(template, values, opts);
    const h = [];
    h.push('<div class="slip">');
    if (m.pending) h.push('<div class="slip-pending">' + esc(m.banner) + '</div>');
    m.blocks.forEach((b) => {
      if (b.type === 'title') h.push('<div class="slip-title">' + esc(b.text) + '</div>');
      else if (b.type === 'text') h.push('<div class="slip-text">' + esc(b.text) + '</div>');
      else if (b.type === 'footer') h.push('<div class="slip-footer">' + esc(b.text) + '</div>');
      else if (b.type === 'row') {
        h.push('<div class="slip-row">');
        b.cells.forEach((c) => h.push('<div class="slip-cell' + (c.big ? ' slip-big' : '') + '"><span class="slip-label">' + esc(c.label) + '：</span><span class="slip-value">' + esc(c.value) + '</span></div>'));
        h.push('</div>');
      } else if (b.type === 'denomTable') {
        h.push('<table class="slip-denoms"><thead><tr><th>' + esc(b.label) + '</th><th>張／枚</th>' + (b.showSubtotal ? '<th>小計</th>' : '') + '</tr></thead><tbody>');
        b.rows.forEach((r) => h.push('<tr><td>' + esc(formatAmount(r.value)) + '</td><td>' + esc(r.count || '') + '</td>' + (b.showSubtotal ? '<td>' + esc(r.count ? formatAmount(r.subtotal) : '') + '</td>' : '') + '</tr>'));
        h.push('</tbody><tfoot><tr><td>合計</td><td></td>' + (b.showSubtotal ? '<td>' + esc(formatAmount(b.total)) + '</td>' : '') + '</tr></tfoot></table>');
        if (b.diff) h.push('<div class="slip-diff">差額 NT$ ' + esc(formatAmount(b.diff)) + '</div>');
      } else if (b.type === 'signature') {
        h.push('<div class="slip-sign">');
        b.fields.forEach((f) => h.push('<div class="slip-sign-cell"><span class="slip-label">' + esc(f.label) + '：</span><span class="slip-value">' + esc(f.value) + '</span><div class="slip-sign-line"></div></div>'));
        h.push('</div>');
      }
    });
    h.push('</div>');
    return h.join('');
  }

  function estimateSlipHeightMm(model) {
    let mm = (model.paper && model.paper.marginMm ? model.paper.marginMm : 3) * 2;
    if (model.pending) mm += 7;
    model.blocks.forEach((b) => {
      if (b.type === 'title') mm += 10;
      else if (b.type === 'row') mm += b.cells.some((c) => c.big) ? 10 : 7;
      else if (b.type === 'denomTable') mm += 6 * (b.rows.length + 2) + (b.diff ? 7 : 0);
      else if (b.type === 'signature') mm += 14 * b.fields.length;
      else mm += 6;
    });
    return Math.ceil(Math.max(40, Math.min(600, mm)));
  }

  function slipDocument(template, values, opts) {
    opts = opts || {};
    const m = buildSlipModel(template, values, opts);
    const widthMm = m.paper.widthMm || 80;
    const heightMm = m.paper.heightMm || estimateSlipHeightMm(m);
    const copies = Math.max(1, Math.min(3, Math.round(Number(opts.copies) || 1)));
    const body = renderSlip(template, values, opts);
    const fp = Number(m.fontPx) || 14;
    const css =
      '@page{size:' + widthMm + 'mm ' + heightMm + 'mm;margin:0}' +
      'html,body{margin:0;padding:0}' +
      'body{font-family:"Microsoft JhengHei","PingFang TC","Noto Sans TC",sans-serif;font-size:' + fp + 'px;color:#000}' +
      '.slip{box-sizing:border-box;width:' + widthMm + 'mm;padding:' + (m.paper.marginMm || 3) + 'mm;page-break-after:always}' +
      '.slip:last-child{page-break-after:auto}' +
      '.slip-pending{border:1px dashed #000;text-align:center;font-weight:bold;margin-bottom:2mm}' +
      '.slip-title{font-size:1.5em;font-weight:bold;text-align:center;margin:1mm 0 2mm}' +
      '.slip-row{display:flex;gap:3mm;margin:1mm 0}.slip-cell{flex:1}.slip-big .slip-value{font-size:1.4em;font-weight:bold}' +
      '.slip-denoms{width:100%;border-collapse:collapse;margin:2mm 0}.slip-denoms td,.slip-denoms th{border:1px solid #000;padding:0.5mm 1mm;text-align:right}' +
      '.slip-diff{font-weight:bold}.slip-sign{margin-top:3mm}.slip-sign-cell{margin:2mm 0}.slip-sign-line{border-bottom:1px solid #000;height:8mm}' +
      '.slip-footer{margin-top:2mm;font-size:0.8em;text-align:right}';
    const pages = [];
    for (let i = 0; i < copies; i++) pages.push(body);
    const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>投庫單</title><style>' + css + '</style></head><body>' + pages.join('') + '</body></html>';
    return { html, body, widthMm, heightMm, copies, model: m };
  }

  function validateSlip(template, values) {
    const t = normalizeTemplate(template);
    const v = isObj(values) ? values : {};
    const errs = [];
    t.fields.forEach((f) => {
      if (f.required && !String(v[f.key] == null ? '' : v[f.key]).trim()) errs.push('請選擇／填寫「' + f.label + '」');
      if (f.type === 'amount' && v[f.key] !== undefined && v[f.key] !== '' && !parseAmount(v[f.key]).ok) errs.push('「' + f.label + '」不是數字');
    });
    return errs;
  }

  function historyAdd(history, entry, max) {
    const list = Array.isArray(history) ? history.filter(isObj) : [];
    const e = { date: String(entry.date || ''), shift: String(entry.shift || ''), amount: Number(entry.amount) || 0, printedAt: Number(entry.printedAt) || Date.now() };
    return list.concat([e]).slice(-(max || 30));
  }
  function findDuplicate(history, date, shift) {
    const list = Array.isArray(history) ? history : [];
    return list.find((h) => h && h.date === date && h.shift === shift) || null;
  }

  function pickRecentReset(record, o) {
    o = o || {};
    if (!isObj(record)) return null;
    const win = o.windowMs || 10 * 60 * 1000;
    const now = Number(o.nowMs) || Date.now();
    if (!(Number(record.resetAt) > 0) || now - Number(record.resetAt) > win || now < Number(record.resetAt) - 60000) return null;
    if (o.pointId != null && record.pointId != null && String(o.pointId) !== String(record.pointId)) return null;
    if (o.currentAmount !== undefined) {
      const c = parseAmount(o.currentAmount);
      if (c.ok && !c.empty && c.value !== 0) return null;
    }
    const a = parseAmount(record.amount);
    return a.ok && !a.empty && a.value > 0 ? a.value : null;
  }

  // =====================================================================
  // 印表機對應精靈
  // =====================================================================
  function normalizeConfList(list) {
    return (Array.isArray(list) ? list : [])
      .filter(isObj)
      .map((r) => ({ template_unique_key: String(r.template_unique_key == null ? '' : r.template_unique_key), printer_name: String(r.printer_name == null ? '' : r.printer_name) }));
  }
  function confFingerprint(list) {
    const l = normalizeConfList(list)
      .map((r) => [r.template_unique_key, r.printer_name])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    return JSON.stringify(l);
  }
  function confMap(list) {
    const m = {};
    normalizeConfList(list).forEach((r) => {
      if (r.template_unique_key && !(r.template_unique_key in m)) m[r.template_unique_key] = r.printer_name;
    });
    return m;
  }

  function buildWizardRows(types, current, preset) {
    const cur = confMap(current);
    const pre = isObj(preset) ? preset : {};
    const rows = [];
    const seen = new Set();
    (Array.isArray(types) ? types : []).forEach((t) => {
      if (!isObj(t)) return;
      const key = String(t.template_unique_key || '');
      if (!key || seen.has(key)) return;
      seen.add(key);
      const c = key in cur ? cur[key] : null;
      rows.push({ key, display: String(t.template_display || key), current: c, inTypes: true, suggested: typeof pre[key] === 'string' && pre[key] ? pre[key] : c });
    });
    normalizeConfList(current).forEach((r) => {
      const key = r.template_unique_key;
      if (!key || seen.has(key)) return;
      seen.add(key);
      rows.push({ key, display: key, current: r.printer_name, inTypes: false, suggested: r.printer_name });
    });
    return rows;
  }

  function resolveChoice(choice, roles) {
    if (choice == null || choice === '' || choice === '__keep') return null;
    const s = String(choice);
    if (s.startsWith('__role:')) {
      const r = isObj(roles) ? roles[s.slice(7)] : '';
      return typeof r === 'string' && r.trim() ? r.trim() : null;
    }
    return s.trim() || null;
  }

  function diffPrinterConf(current, changes, opts) {
    opts = opts || {};
    const cur = confMap(current);
    const ch = isObj(changes) ? changes : {};
    const del = new Set(Array.isArray(opts.deletions) ? opts.deletions : []);
    const disp = {};
    (Array.isArray(opts.types) ? opts.types : []).forEach((t) => isObj(t) && t.template_unique_key && (disp[t.template_unique_key] = String(t.template_display || t.template_unique_key)));
    const printers = Array.isArray(opts.printers) ? opts.printers : null;
    const rows = [];
    const order = [];
    normalizeConfList(current).forEach((r) => r.template_unique_key && !order.includes(r.template_unique_key) && order.push(r.template_unique_key));
    Object.keys(ch).forEach((k) => !order.includes(k) && order.push(k));
    del.forEach((k) => !order.includes(k) && order.push(k));
    order.forEach((key) => {
      const before = key in cur ? cur[key] : null;
      if (del.has(key)) {
        if (before !== null) rows.push({ key, display: disp[key] || key, before, after: null, status: 'remove', missingPrinter: false });
        return;
      }
      if (!(key in ch)) return;
      const after = ch[key] == null ? null : String(ch[key]).trim();
      if (!after || after === before) return;
      const missing = opts.turtleOnline === false || (printers ? !printers.includes(after) : false);
      rows.push({ key, display: disp[key] || key, before, after, status: before === null ? 'add' : 'change', missingPrinter: missing });
    });
    return rows;
  }

  function buildSaveList(latest, changes, deletions, typeOrder) {
    const ch = isObj(changes) ? changes : {};
    const del = new Set(Array.isArray(deletions) ? deletions : []);
    const out = [];
    const seen = new Set();
    normalizeConfList(latest).forEach((r) => {
      const key = r.template_unique_key.trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      if (del.has(key)) return;
      const v = key in ch && ch[key] != null && String(ch[key]).trim() ? String(ch[key]).trim() : r.printer_name;
      out.push({ template_unique_key: key, printer_name: v });
    });
    const order = (Array.isArray(typeOrder) ? typeOrder : []).map(String);
    const extra = Object.keys(ch).filter((k) => !seen.has(k) && !del.has(k) && k.trim() && ch[k] != null && String(ch[k]).trim());
    extra.sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
    });
    extra.forEach((k) => {
      seen.add(k);
      out.push({ template_unique_key: k, printer_name: String(ch[k]).trim() });
    });
    return out;
  }

  function verifySaved(list, changes, deletions) {
    const m = confMap(list);
    const mism = [];
    Object.keys(isObj(changes) ? changes : {}).forEach((k) => {
      const want = changes[k] == null ? null : String(changes[k]).trim();
      if (want && m[k] !== want) mism.push(k);
    });
    (Array.isArray(deletions) ? deletions : []).forEach((k) => k in m && mism.push(k));
    return { ok: mism.length === 0, mismatches: mism };
  }

  // =====================================================================
  // 多店面板
  // =====================================================================
  const POINT_CHANGED = 2104016;
  const RESTORE_BACKOFF_MS = Object.freeze([1000, 2000, 4000]);
  const RECOVERY_WINDOW_MS = 30 * 60 * 1000;
  const OWN_CHANGE_GRACE_MS = 3000;
  const HEARTBEAT_MS = 2500; // 掃描中的分頁每 2.5 秒更新一次 heartbeatAt
  const HEARTBEAT_STALE_MS = 10000; // 超過 10 秒沒更新 → 視為掃描分頁已經不在

  function toPointId(v) {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  function isAdminPoint(p, adminTypes) {
    if (!isObj(p)) return true;
    const types = Array.isArray(adminTypes) ? adminTypes.map(String) : [];
    if (p.point_type != null && types.includes(String(p.point_type))) return true;
    if (p.is_admin === true || p.is_admin_point === true) return true;
    // point_type 的管理點數值待現場確認（LC-O2）；名稱明顯是管理點的也排除（排除較多是安全的方向）
    return /管理點|管理中心|\badmin\b/i.test(String(p.point_name || ''));
  }
  function eligiblePoints(pointList, adminTypes) {
    const seen = new Set();
    const out = [];
    let skippedAdmin = 0;
    (Array.isArray(pointList) ? pointList : []).forEach((p) => {
      const id = toPointId(p && p.point_id);
      if (!id || seen.has(id)) return;
      if (isAdminPoint(p, adminTypes)) {
        skippedAdmin++;
        return;
      }
      seen.add(id);
      out.push({ pointId: id, name: String(p.point_name == null ? '#' + id : p.point_name) });
    });
    return { list: out, skippedAdmin };
  }
  function sweepPlan(pointList, o) {
    o = o || {};
    const originId = toPointId(o.originId);
    const max = Math.max(2, Math.min(50, Math.round(Number(o.maxStores) || 20)));
    const el = eligiblePoints(pointList, o.adminTypes);
    const others = el.list.filter((p) => p.pointId !== originId);
    const room = max - 1; // 最多幾間店（含原門市）
    return {
      targets: others.slice(0, room),
      eligible: el.list.length,
      skippedAdmin: el.skippedAdmin,
      truncated: others.length > room,
      originFound: el.list.some((p) => p.pointId === originId),
    };
  }
  function shouldShowButton(pointList, o) {
    return eligiblePoints(pointList, (o || {}).adminTypes).list.length > 1;
  }
  function estimateSeconds(n, delaySec) {
    return Math.max(0, Math.round(Number(n) || 0)) * ((Number(delaySec) || 0) + 2);
  }
  function on2104016Policy(o) {
    o = o || {};
    const ms = Number(o.msSinceChange);
    return Number.isFinite(ms) && ms >= 0 && ms < OWN_CHANGE_GRACE_MS && !o.retried ? 'retry' : 'abort';
  }
  function recoveryAction(record, nowMs) {
    if (!isObj(record) || record.state !== 'running' || !toPointId(record.originId)) return 'none';
    const age = (Number(nowMs) || Date.now()) - Number(record.startedAt || 0);
    return age >= 0 && age <= RECOVERY_WINDOW_MS ? 'restore' : 'notify';
  }
  // 崩潰復原前先確認：掃描是不是還在別的分頁進行中
  //   running      本 content script 自己正在掃描／復原 → 'none'
  //   sessionOwner 本分頁 sessionStorage 記下的 sweepId（同分頁 reload 後仍在）
  //   ownTabId     background 回報的本分頁 tabId（拿不到時為 null）
  function recoveryDecision(record, nowMs, o) {
    o = o || {};
    const action = recoveryAction(record, nowMs);
    if (action === 'none' || o.running) return 'none';
    const now = Number(nowMs) || Date.now();
    const sameTab =
      !!o.sessionOwner &&
      !!record.sweepId &&
      String(o.sessionOwner) === String(record.sweepId) &&
      (record.tabId == null || o.ownTabId == null || record.tabId === o.ownTabId);
    // 同一個分頁重新載入：原本的掃描一定已經不在了（頁面已換新）
    if (sameTab) return action;
    const hb = Number(record.heartbeatAt);
    if (Number.isFinite(hb) && hb > 0) {
      const age = now - hb;
      if (age >= -HEARTBEAT_STALE_MS && age <= HEARTBEAT_STALE_MS) return 'defer';
    }
    return action;
  }

  // 指標 registry（全部 GET、唯讀；count=1 只取總數）
  const METRICS = deepFreeze({
    nddPending: { id: 'nddPending', label: '隔日未打包', path: '/sp-api/point/dop/ndd_order/list', query: { pageno: 1, count: 1 }, field: 'total', unverified: true },
    hdPending: { id: 'hdPending', label: '店到宅待包', path: '/sp-api/point/dropoff/hd_order/list', query: { pageno: 1, count: 1, query_scene: 1 }, field: 'total', unverified: true },
    shiftAmount: { id: 'shiftAmount', label: '本班收款', path: '/sp-api/point/shift/amount/latest/reset/detail', query: {}, field: 'amount_before_reset' },
    dropoffCashToday: { id: 'dropoffCashToday', label: '今日寄件運費現金', path: '/sp-api/point/dropoff/fee/shipping_fee/drop_off/cash/list', query: { pageno: 1, count: 10 }, field: 'list0.total_amount', dateRange: true },
  });
  function metricDefs(ids) {
    const list = Array.isArray(ids) && ids.length ? ids : ['nddPending', 'hdPending', 'shiftAmount'];
    const out = [];
    list.forEach((id) => METRICS[id] && !out.includes(METRICS[id]) && out.push(METRICS[id]));
    return out.length ? out : [METRICS.nddPending, METRICS.hdPending, METRICS.shiftAmount];
  }
  function metricQuery(def, nowMs) {
    const q = Object.assign({}, def.query);
    if (def.dateRange) {
      const d = new Date(Number(nowMs) || Date.now());
      const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
      q.account_date_range = start + ',' + (start + 86399);
    }
    return q;
  }
  function metricValue(id, data) {
    const def = METRICS[id];
    if (!def || !isObj(data)) return null;
    let raw;
    if (def.field === 'list0.total_amount') raw = Array.isArray(data.list) && data.list[0] ? data.list[0].total_amount : 0;
    else raw = data[def.field];
    const a = parseAmount(raw);
    return a.ok ? a.value : null;
  }
  function sanitizeRows(rows) {
    return (Array.isArray(rows) ? rows : []).filter(isObj).map((r) => {
      const metrics = {};
      Object.keys(isObj(r.metrics) ? r.metrics : {}).forEach((k) => {
        if (!METRICS[k]) return;
        const v = r.metrics[k];
        metrics[k] = typeof v === 'number' && Number.isFinite(v) ? v : null;
      });
      return { pointId: toPointId(r.pointId), name: String(r.name == null ? '' : r.name).slice(0, 60), metrics, error: r.error ? String(r.error).slice(0, 80) : '' };
    });
  }
  function sortRows(rows, col, dir) {
    const d = dir === 'desc' ? -1 : 1;
    const get = (r) => (col === 'name' ? r.name : col === 'error' ? r.error : r.metrics ? r.metrics[col] : null);
    return (Array.isArray(rows) ? rows.slice() : []).sort((a, b) => {
      const va = get(a);
      const vb = get(b);
      const na = va == null || va === '';
      const nb = vb == null || vb === '';
      if (na && nb) return 0;
      if (na) return 1; // 空值永遠在最後
      if (nb) return -1;
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * d;
      return String(va).localeCompare(String(vb), 'zh-Hant') * d;
    });
  }

  return {
    esc,
    // 投庫單
    BUILTIN_TEMPLATE,
    SOURCE_WHITELIST,
    PLACEHOLDERS,
    PENDING_BANNER,
    isAllowedSource,
    normalizeTemplate,
    parseShifts,
    parseAmount,
    formatAmount,
    denomTotal,
    resolveSource,
    fieldOptions,
    defaultValues,
    fillPlaceholders,
    buildSlipModel,
    renderSlip,
    estimateSlipHeightMm,
    slipDocument,
    validateSlip,
    historyAdd,
    findDuplicate,
    pickRecentReset,
    ymd,
    ymdhm,
    // 印表機精靈
    normalizeConfList,
    confFingerprint,
    confMap,
    buildWizardRows,
    resolveChoice,
    diffPrinterConf,
    buildSaveList,
    verifySaved,
    // 多店面板
    POINT_CHANGED,
    RESTORE_BACKOFF_MS,
    RECOVERY_WINDOW_MS,
    OWN_CHANGE_GRACE_MS,
    toPointId,
    isAdminPoint,
    eligiblePoints,
    sweepPlan,
    shouldShowButton,
    estimateSeconds,
    on2104016Policy,
    recoveryAction,
    recoveryDecision,
    HEARTBEAT_MS,
    HEARTBEAT_STALE_MS,
    METRICS,
    metricDefs,
    metricQuery,
    metricValue,
    sanitizeRows,
    sortRows,
  };
});

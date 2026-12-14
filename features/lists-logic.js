/*
 * features/lists-logic.js — 清單列印與資訊（U4-lists）的純函式
 * 不碰 DOM、不碰 chrome；node 可以直接 require。所有決策邏輯都放在這裡，features/lists.js 只負責接線。
 *
 * ── 公開 API（globalThis.SatListsLogic；node：module.exports）────────────────
 * 常數：ROWS_PER_PAGE=40、PAGE_COUNT=50、MAX_PAGES=200、SUB_LABEL_SOFT_MAX=60、SUB_LABEL_REMIND_MS=600000、
 *       BUYER_FAILED_STATUS=7、RETURN_FAILED_STATUS=15、OVERVIEW_KEYS（盤點資訊卡四項＋輔助三項）
 * esc(s)                                 HTML 跳脫
 * last3(phone) → '123'|''                只取字串裡最後 3 個數字（遮罩過的 09******123 也可以）
 * last5(shipmentId) → string             運單末五碼
 * toEpochMs(t) → number|null             秒或毫秒（>1e12 視為毫秒）；0、空值、非數字 → null
 * startOfDay(ms) / endOfDay(ms)          本地時間 00:00:00.000 ／ 23:59:59.000
 * ymd(ms) / hms(ms) / ymdhm(ms)          'YYYY-MM-DD' ／ 'HH:MM:SS' ／ 'YYYY-MM-DD HH:MM'
 * naturalStorageCompare(a, b)            櫃位自然排序（A-2 在 A-10 前面；空值排最後）
 * sortByStorage(rows, key='storage_id')  回傳新陣列（穩定排序）
 * overdueDays(collectTime, now) → int|null   floor((今天00:00 − collect_time 當天00:00)／1天)
 * overdueWindow(now, days) → {inbound_time_start, inbound_time_end}（秒；L1）
 * missedScanBaseline(now, weekday) → ms   最近一次盤點日的 00:00（今天就是盤點日 → 今天）
 * isInventoryDay(now, weekday) → boolean
 * list53Pages(rows, perPage=40) → rows[][]
 * buildListPages({title, columns:[{key,label,width?}], rows, printedAt, perPage, subtitle}) → [{html, rows}]
 *     每頁表頭：清單名稱、列印時間、頁碼 p/N；最後一頁頁尾「共 N 筆」。所有字串都跳脫。
 * buildLabelHtml(row, storageId) → string       100×50mm 貼紙內容（不印條碼）
 * detectType(values) → 'date'|'number'|'text'   一欄 80% 以上符合某型別才用那個型別（空值不計）
 * isEmptyCell(v) → boolean                      空字串、'-'、'—'
 * compareCells(a, b, type) → number            空值一律排最後（不論升降冪，由 sortOrder 處理）
 * sortOrder(values, dir:'asc'|'desc') → index[] 穩定排序；空值永遠在最後
 * expandHeaderIndex(cells:[{colspan}], targetIdx) → 展開 colspan 後的欄位索引
 * mapHeaderColumns(headerTexts) → {shipment, storage, name, phone}（索引或 -1）
 * isShipmentId(s) / isStorageId(s)
 * rowFromCells(cells:string[], map) → {shipment_id, storage_id, recipient_name, phone_last3}
 * parseStorageText('A - 01') → {areaNumber, subAreaNumber, storageId}|null
 * isHdSubArea(row) → boolean                    area_number==='HD' 或 storage_id 以 'HD-' 開頭（L4）
 * resolveSubArea(target, {areaDropdown, subAreaList, subAreaDropdown}) → {area_id, sub_area_id, storage_id, via}|null（L3）
 * shouldStopPaging({listLen, count, accumulated, total, pageno, maxPages}) → boolean（L-M2）
 * fetchAllPages(getPage(pageno) → Promise<{ok, list, total, retcode, message, status}>, {count, maxPages, signal, onPage})
 *     → Promise<{ok, list, total, pages, error?, retcode?, message?, status?}>
 * runPool(items, worker(item, i) → Promise, {concurrency=2, gapMs=150, signal, onDone(done,total,item,result)})
 *     → Promise<{results:[{ok, value|error}], aborted}>
 * mergeOverdue(buyerRows, returnRows) → rows（依 shipment_id 去重、標上 kind 'buyer'|'return'、依櫃位排序，沒櫃位的最後）
 * overdueMismatch({buyer, ret}, overviewData) → {mismatch, fetched, spx, text}
 * overviewSummary(data) → {items:[{key,label,value,display,red}], aux:[...], total, totalDisplay}
 * filterMissed(rows, baselineMs) → {missed, unknown}
 * subLabelRemind(lastTs, now) → minutes|null    10 分鐘內印過 → 回傳幾分鐘前
 * orderByScreen(rows, screenIds) → rows         依畫面上的運單順序重排（找不到的放最後，維持原順序）
 */
(function (root, factory) {
  const api = factory();
  root.SatListsLogic = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ROWS_PER_PAGE = 40;
  const PAGE_COUNT = 50;
  const MAX_PAGES = 200;
  const SUB_LABEL_SOFT_MAX = 60;
  const SUB_LABEL_REMIND_MS = 10 * 60 * 1000;
  const BUYER_FAILED_STATUS = 7;
  const RETURN_FAILED_STATUS = 15;
  const DAY = 86400000;

  const OVERVIEW_KEYS = Object.freeze([
    // 文字跟 SPX 門市即時資訊（與原插件的盤點資訊卡）一致
    { key: 'ready_for_collection_count', label: '等待買家取件包裹數量', red: false, sum: true },
    { key: 'return_ready_for_collection_count', label: '等待賣家取件包裹數量', red: false, sum: true },
    { key: 'collection_failed_count', label: '逾期未取待退回包裹', red: true, sum: true },
    { key: 'return_collection_failed_count', label: '賣家取件失敗', red: true, sum: true },
    { key: 'collection_on_hold_count', label: '暫留', red: false, sum: false },
    { key: 'collection_inbound_count', label: '今日進店', red: false, sum: false },
    { key: 'total_pending_collection_count', label: '待處理', red: false, sum: false },
  ]);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function last3(phone) {
    const d = String(phone == null ? '' : phone).replace(/\D/g, '');
    return d.length >= 3 ? d.slice(-3) : '';
  }
  function last5(id) {
    const s = String(id == null ? '' : id).trim();
    return s.length > 5 ? s.slice(-5) : s;
  }
  function toEpochMs(t) {
    if (t == null || t === '') return null;
    let n = typeof t === 'number' ? t : Number(t);
    if (!isFinite(n)) {
      const p = Date.parse(String(t).replace(/\//g, '-').replace(' ', 'T'));
      return isFinite(p) ? p : null;
    }
    if (n <= 0) return null;
    return n > 1e12 ? n : n * 1000;
  }
  function startOfDay(ms) {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  function endOfDay(ms) {
    const d = new Date(ms);
    d.setHours(23, 59, 59, 0);
    return d.getTime();
  }
  const p2 = (n) => String(n).padStart(2, '0');
  function ymd(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  }
  function hms(ms) {
    const d = new Date(ms);
    return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
  }
  function ymdhm(ms) {
    const d = new Date(ms);
    return ymd(ms) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }

  // ---------- 櫃位自然排序 ----------
  function tokenize(s) {
    return String(s).toUpperCase().match(/\d+|[^\d]+/g) || [];
  }
  function naturalStorageCompare(a, b) {
    const ea = a == null || String(a).trim() === '' || isEmptyCell(a);
    const eb = b == null || String(b).trim() === '' || isEmptyCell(b);
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
    const ta = tokenize(String(a).trim());
    const tb = tokenize(String(b).trim());
    for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
      const x = ta[i];
      const y = tb[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      const nx = /^\d+$/.test(x);
      const ny = /^\d+$/.test(y);
      if (nx && ny) {
        const d = Number(x) - Number(y);
        if (d) return d;
        if (x.length !== y.length) return x.length - y.length;
      } else if (x !== y) {
        if (nx !== ny) return nx ? -1 : 1;
        return x < y ? -1 : 1;
      }
    }
    return 0;
  }
  function sortByStorage(rows, key) {
    const k = key || 'storage_id';
    return (rows || [])
      .map((r, i) => ({ r, i }))
      .sort((x, y) => naturalStorageCompare(x.r && x.r[k], y.r && y.r[k]) || x.i - y.i)
      .map((x) => x.r);
  }

  // ---------- 日期 ----------
  function overdueDays(collectTime, now) {
    const ms = toEpochMs(collectTime);
    if (ms == null) return null;
    const diff = Math.round((startOfDay(now) - startOfDay(ms)) / DAY);
    return Math.max(0, Math.floor(diff));
  }
  function overdueWindow(now, days) {
    const n = Math.max(1, Math.floor(Number(days) || 90));
    const d = new Date(now);
    d.setDate(d.getDate() - n);
    d.setHours(0, 0, 0, 0);
    return { inbound_time_start: Math.floor(d.getTime() / 1000), inbound_time_end: Math.floor(endOfDay(now) / 1000) };
  }
  function missedScanBaseline(now, weekday) {
    const w = ((Math.floor(Number(weekday)) % 7) + 7) % 7;
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    const back = (d.getDay() - w + 7) % 7;
    d.setDate(d.getDate() - back);
    return d.getTime();
  }
  function isInventoryDay(now, weekday) {
    return new Date(now).getDay() === ((Math.floor(Number(weekday)) % 7) + 7) % 7;
  }

  // ---------- 53mm 清單 ----------
  function list53Pages(rows, perPage) {
    const per = Math.max(1, perPage || ROWS_PER_PAGE);
    const arr = Array.isArray(rows) ? rows : [];
    const out = [];
    for (let i = 0; i < arr.length; i += per) out.push(arr.slice(i, i + per));
    return out;
  }
  function cellText(v) {
    return v == null || v === '' ? '—' : String(v);
  }
  function buildListPages(cfg) {
    const rows = Array.isArray(cfg.rows) ? cfg.rows : [];
    const cols = cfg.columns || [];
    const pages = list53Pages(rows, cfg.perPage);
    const total = rows.length;
    const at = cfg.printedAt == null ? Date.now() : cfg.printedAt;
    const head = '<tr>' + cols.map((c) => '<th' + (c.width ? ' style="width:' + esc(c.width) + '"' : '') + '>' + esc(c.label) + '</th>').join('') + '</tr>';
    return pages.map((pr, pi) => {
      const body = pr.map((r) => '<tr>' + cols.map((c) => '<td>' + esc(cellText(r[c.key])) + '</td>').join('') + '</tr>').join('');
      const html =
        '<div style="font-size:11pt;font-weight:bold">' + esc(cfg.title || '清單') + '</div>' +
        (cfg.subtitle ? '<div style="font-size:8pt">' + esc(cfg.subtitle) + '</div>' : '') +
        '<div style="font-size:7pt">' + esc(ymd(at) + ' ' + hms(at)) + '　' + esc(pi + 1 + '/' + pages.length) + '</div>' +
        '<table style="font-size:8pt"><thead>' + head + '</thead><tbody>' + body + '</tbody></table>' +
        (pi === pages.length - 1 ? '<div style="font-size:8pt;margin-top:1mm">共 ' + esc(total) + ' 筆</div>' : '');
      return { html, rows: pr.length };
    });
  }
  function buildLabelHtml(row, storageId) {
    const r = row || {};
    const put = toEpochMs(r.put_away_time);
    return (
      '<div style="display:flex;justify-content:space-between;font-size:28pt;font-weight:bold;line-height:1.1">' +
      '<span>' + esc(storageId || r.storage_id || '—') + '</span><span>' + esc(last5(r.shipment_id) || '—') + '</span></div>' +
      '<div style="font-size:10pt;margin-top:2mm">' + esc(r.shipment_id || '') + '</div>' +
      '<div style="font-size:10pt;margin-top:2mm;display:flex;gap:4mm">' +
      '<span>' + esc(cellText(r.recipient_name)) + '</span>' +
      '<span>' + esc(cellText(r.phone_last3 != null ? r.phone_last3 : last3(r.recipient_phone))) + '</span>' +
      '<span>' + esc(put ? ymd(put) : '—') + '</span></div>'
    );
  }

  // ---------- 表頭排序 ----------
  const DATE_RE = /^\d{4}[-/]\d{2}[-/]\d{2}( \d{2}:\d{2}(:\d{2})?)?$/;
  function isEmptyCell(v) {
    const s = String(v == null ? '' : v).trim();
    return s === '' || s === '-' || s === '—';
  }
  function numOf(v) {
    const s = String(v).trim().replace(/[$,\s元]/g, '');
    if (!/^[-+]?\d+(\.\d+)?$/.test(s)) return null;
    return Number(s);
  }
  function dateOf(v) {
    const s = String(v).trim();
    if (!DATE_RE.test(s)) return null;
    const t = Date.parse(s.replace(/\//g, '-').replace(' ', 'T'));
    return isFinite(t) ? t : null;
  }
  function detectType(values) {
    const vs = (values || []).filter((v) => !isEmptyCell(v));
    if (!vs.length) return 'text';
    const dates = vs.filter((v) => dateOf(v) != null).length;
    if (dates / vs.length >= 0.8) return 'date';
    const nums = vs.filter((v) => numOf(v) != null).length;
    if (nums / vs.length >= 0.8) return 'number';
    return 'text';
  }
  function compareCells(a, b, type) {
    const ea = isEmptyCell(a);
    const eb = isEmptyCell(b);
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
    if (type === 'date' || type === 'number') {
      const f = type === 'date' ? dateOf : numOf;
      const x = f(a);
      const y = f(b);
      if (x != null && y != null) return x - y;
      if (x == null && y == null) return String(a).localeCompare(String(b), 'zh-Hant-TW', { numeric: true });
      return x == null ? 1 : -1; // 不符合型別的值排在後面
    }
    return String(a).trim().localeCompare(String(b).trim(), 'zh-Hant-TW', { numeric: true });
  }
  function sortOrder(values, dir) {
    const type = detectType(values);
    const sign = dir === 'desc' ? -1 : 1;
    return (values || [])
      .map((v, i) => ({ v, i, e: isEmptyCell(v) }))
      .sort((x, y) => {
        if (x.e || y.e) return x.e === y.e ? x.i - y.i : x.e ? 1 : -1;
        return sign * compareCells(x.v, y.v, type) || x.i - y.i;
      })
      .map((x) => x.i);
  }
  function expandHeaderIndex(cells, targetIdx) {
    let idx = 0;
    for (let i = 0; i < targetIdx && i < cells.length; i++) idx += Math.max(1, Number(cells[i] && cells[i].colspan) || 1);
    return idx;
  }

  // ---------- DOM 備援的欄位判斷 ----------
  const SHIP_RE = /^(TW|SPX)[0-9A-Z]{8,}$/;
  const STORAGE_RE = /^[A-Z0-9]{1,4}-[0-9A-Z]{1,4}$/;
  function isShipmentId(s) {
    return SHIP_RE.test(String(s || '').trim().toUpperCase());
  }
  function isStorageId(s) {
    return STORAGE_RE.test(String(s || '').trim().toUpperCase().replace(/\s*-\s*/, '-'));
  }
  function mapHeaderColumns(texts) {
    const map = { shipment: -1, storage: -1, name: -1, phone: -1 };
    (texts || []).forEach((t, i) => {
      const s = String(t || '');
      if (map.storage < 0 && /儲位|櫃位|Storage/i.test(s)) map.storage = i;
      else if (map.phone < 0 && /電話|手機|Phone/i.test(s)) map.phone = i;
      else if (map.name < 0 && /姓名|收件人|Name/i.test(s)) map.name = i;
      else if (map.shipment < 0 && /運單|單號|Tracking/i.test(s)) map.shipment = i;
    });
    return map;
  }
  function rowFromCells(cells, map) {
    const c = (cells || []).map((x) => String(x == null ? '' : x).trim());
    const m = map || { shipment: -1, storage: -1, name: -1, phone: -1 };
    let ship = m.shipment >= 0 ? c[m.shipment] : '';
    if (!isShipmentId(ship)) ship = c.find(isShipmentId) || ship || '';
    let storage = m.storage >= 0 ? c[m.storage] : '';
    if (!isStorageId(storage)) storage = c.find(isStorageId) || (isEmptyCell(storage) ? '' : storage) || '';
    return {
      shipment_id: ship,
      storage_id: storage.replace(/\s*-\s*/, '-'),
      recipient_name: m.name >= 0 ? c[m.name] || '' : '',
      phone_last3: m.phone >= 0 ? last3(c[m.phone]) : '',
    };
  }

  // ---------- 子儲位 ----------
  function parseStorageText(s) {
    const m = /^\s*([A-Za-z0-9]{1,8})\s*-\s*([A-Za-z0-9]{1,8})\s*$/.exec(String(s || ''));
    if (!m) return null;
    return { areaNumber: m[1], subAreaNumber: m[2], storageId: m[1] + '-' + m[2] };
  }
  function isHdSubArea(row) {
    if (!row) return false;
    return String(row.area_number || '') === 'HD' || String(row.storage_id || '').startsWith('HD-');
  }
  function resolveSubArea(target, src) {
    const t = target || {};
    const s = src || {};
    const areaNumber = String(t.areaNumber || '');
    const subNumber = String(t.subAreaNumber || '');
    const storageId = String(t.storageId || (areaNumber && subNumber ? areaNumber + '-' + subNumber : ''));
    const area = (s.areaDropdown || []).find((a) => a && String(a.area_number) === areaNumber);
    const areaId = area ? area.id : t.areaId != null ? t.areaId : null;
    const hit = (s.subAreaList || []).find((r) => r && String(r.area_number) === areaNumber && String(r.sub_area_number) === subNumber);
    if (hit && hit.id != null) return { area_id: areaId, sub_area_id: hit.id, storage_id: hit.storage_id || storageId, via: 'sub_area_list' };
    // 最後手段：子儲位下拉，storage_id 完全相等，不過濾 Available
    const dd = (s.subAreaDropdown || []).find((r) => r && String(r.storage_id) === storageId);
    if (dd && dd.id != null) return { area_id: areaId, sub_area_id: dd.id, storage_id: dd.storage_id, via: 'subarea_dropdown' };
    return null;
  }

  // ---------- 分頁抓取 ----------
  function shouldStopPaging(o) {
    const maxPages = o.maxPages || MAX_PAGES;
    if (o.listLen < o.count) return true;
    if (typeof o.total === 'number' && o.total >= 0 && o.accumulated >= o.total) return true;
    if (o.pageno >= maxPages) return true;
    return false;
  }
  async function fetchAllPages(getPage, opts) {
    const o = opts || {};
    const count = o.count || PAGE_COUNT;
    const maxPages = o.maxPages || MAX_PAGES;
    const list = [];
    let total = null;
    for (let pageno = 1; pageno <= maxPages; pageno++) {
      if (o.signal && o.signal.aborted) return { ok: false, list, total, pages: pageno - 1, error: 'aborted' };
      const r = (await getPage(pageno, count)) || {};
      if (!r.ok) return { ok: false, list, total, pages: pageno - 1, error: 'request', retcode: r.retcode, message: r.message, status: r.status };
      const items = Array.isArray(r.list) ? r.list : [];
      if (typeof r.total === 'number') total = r.total;
      list.push(...items);
      if (typeof o.onPage === 'function') o.onPage(pageno, list.length, total);
      if (shouldStopPaging({ listLen: items.length, count, accumulated: list.length, total, pageno, maxPages })) return { ok: true, list, total, pages: pageno };
    }
    return { ok: true, list, total, pages: maxPages };
  }
  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (!ms) return resolve();
      const t = setTimeout(resolve, ms);
      if (signal && signal.addEventListener) signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
    });
  }
  async function runPool(items, worker, opts) {
    const o = opts || {};
    const conc = Math.max(1, o.concurrency || 2);
    const gap = o.gapMs == null ? 150 : o.gapMs;
    const arr = items || [];
    const results = new Array(arr.length);
    let next = 0;
    let done = 0;
    let lastStart = 0;
    let aborted = false;
    async function lane() {
      for (;;) {
        if (o.signal && o.signal.aborted) {
          aborted = true;
          return;
        }
        const i = next++;
        if (i >= arr.length) return;
        // 每個請求之間至少間隔 gap ms（全部 lane 共用）
        const wait = lastStart + gap - Date.now();
        lastStart = Math.max(Date.now(), lastStart + gap);
        if (wait > 0) await sleep(wait, o.signal);
        if (o.signal && o.signal.aborted) {
          aborted = true;
          results[i] = { ok: false, error: 'aborted' };
          return;
        }
        try {
          results[i] = { ok: true, value: await worker(arr[i], i) };
        } catch (e) {
          results[i] = { ok: false, error: String((e && e.message) || e) };
        }
        done++;
        if (typeof o.onDone === 'function') o.onDone(done, arr.length, arr[i], results[i]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(conc, arr.length) }, lane));
    return { results, aborted: aborted || !!(o.signal && o.signal.aborted) };
  }

  // ---------- 逾期 ----------
  function mergeOverdue(buyerRows, returnRows) {
    const seen = new Set();
    const out = [];
    const add = (rows, kind) =>
      (rows || []).forEach((r) => {
        if (!r) return;
        const id = String(r.shipment_id || '').trim().toUpperCase();
        if (id && seen.has(id)) return;
        if (id) seen.add(id);
        out.push(Object.assign({}, r, { kind }));
      });
    add(buyerRows, 'buyer');
    add(returnRows, 'return');
    return sortByStorage(out, 'storage_id');
  }
  function overdueMismatch(counts, data) {
    const c = counts || {};
    const d = data || {};
    const fetched = (Number(c.buyer) || 0) + (Number(c.ret) || 0);
    const hasB = typeof d.collection_failed_count === 'number';
    const hasR = typeof d.return_collection_failed_count === 'number';
    if (!hasB && !hasR) return { mismatch: false, fetched, spx: null, text: '' };
    const spx = (hasB ? d.collection_failed_count : 0) + (hasR ? d.return_collection_failed_count : 0);
    const mismatch = (hasB && d.collection_failed_count !== (Number(c.buyer) || 0)) || (hasR && d.return_collection_failed_count !== (Number(c.ret) || 0));
    return { mismatch, fetched, spx, text: mismatch ? '筆數與 SPX 統計不同（' + fetched + '／' + spx + '）' : '' };
  }

  // ---------- 盤點資訊卡 ----------
  function overviewSummary(data) {
    const d = data || {};
    let total = 0;
    let any = false;
    const items = [];
    const aux = [];
    OVERVIEW_KEYS.forEach((k) => {
      const v = d[k.key];
      const ok = typeof v === 'number' && isFinite(v);
      const it = { key: k.key, label: k.label, value: ok ? v : null, display: ok ? String(v) : '—', red: k.red };
      if (k.sum) {
        items.push(it);
        if (ok) {
          total += v;
          any = true;
        }
      } else aux.push(it);
    });
    return { items, aux, total: any ? total : null, totalDisplay: any ? String(total) : '—' };
  }

  // ---------- 漏刷 ----------
  function filterMissed(rows, baselineMs) {
    const missed = [];
    const unknown = [];
    (rows || []).forEach((r) => {
      const t = toEpochMs(r && r.put_away_time);
      if (t == null) unknown.push(r);
      else if (t < baselineMs) missed.push(r);
    });
    return { missed: sortByStorage(missed), unknown: sortByStorage(unknown) };
  }

  function subLabelRemind(lastTs, now) {
    const t = Number(lastTs);
    if (!t || !isFinite(t)) return null;
    const diff = now - t;
    if (diff < 0 || diff >= SUB_LABEL_REMIND_MS) return null;
    return Math.floor(diff / 60000);
  }
  function orderByScreen(rows, screenIds) {
    const pos = new Map();
    (screenIds || []).forEach((id, i) => {
      const k = String(id || '').trim().toUpperCase();
      if (k && !pos.has(k)) pos.set(k, i);
    });
    return (rows || [])
      .map((r, i) => ({ r, i, p: pos.has(String((r && r.shipment_id) || '').trim().toUpperCase()) ? pos.get(String(r.shipment_id).trim().toUpperCase()) : Infinity }))
      .sort((a, b) => (a.p === b.p ? a.i - b.i : a.p - b.p))
      .map((x) => x.r);
  }

  return Object.freeze({
    ROWS_PER_PAGE,
    PAGE_COUNT,
    MAX_PAGES,
    SUB_LABEL_SOFT_MAX,
    SUB_LABEL_REMIND_MS,
    BUYER_FAILED_STATUS,
    RETURN_FAILED_STATUS,
    OVERVIEW_KEYS,
    esc,
    last3,
    last5,
    toEpochMs,
    startOfDay,
    endOfDay,
    ymd,
    hms,
    ymdhm,
    naturalStorageCompare,
    sortByStorage,
    overdueDays,
    overdueWindow,
    missedScanBaseline,
    isInventoryDay,
    list53Pages,
    buildListPages,
    buildLabelHtml,
    detectType,
    isEmptyCell,
    compareCells,
    sortOrder,
    expandHeaderIndex,
    mapHeaderColumns,
    isShipmentId,
    isStorageId,
    rowFromCells,
    parseStorageText,
    isHdSubArea,
    resolveSubArea,
    shouldStopPaging,
    fetchAllPages,
    runPool,
    mergeOverdue,
    overdueMismatch,
    overviewSummary,
    filterMissed,
    subLabelRemind,
    orderByScreen,
  });
});

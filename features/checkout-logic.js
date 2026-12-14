/*
 * features/checkout-logic.js — 結帳／叫號的純函式（SatCheckoutLogic）
 * 沒有 DOM、沒有 chrome；node 可以直接 require。所有決策都放在這裡，features/checkout.js 只負責接 DOM。
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * 常數：
 *   NEW_PAYMENT_VERIFIED=false      新版 React 刷件頁的收款自動化（LC-C4 通過前關閉）
 *   NEW_CLEAR_ALL_VERIFIED=false    新版 React 刷件頁的清除全部（LC-C5 通過前關閉）
 *   ARM_MS=120000                   結帳完成後，多久內抵達佇列頁才開時間窗
 *   RECEIPT_EXTEND_MS=60000         DETAIL 列印收據成功時延長上膛
 *   DROPOFF_IGNORE_MS=5000          按 Start Drop-off 之後這段時間的 receive_task/complete 不算上膛
 *   CANCEL_TTL_MS=20000             取消報到流程的有效時間
 *   COMPLETE_PATHS / DROPOFF_COMPLETE_PATH   上膛訊號的完整路徑（精確比對，complete_and_print 不算）
 * normId(x) → 'ABC123'（trim＋大寫；null／undefined → ''）
 * routeId(pathname) → {route:'QUEUE'|'SCAN_OLD'|'SCAN_NEW'|'CO_DETAIL'|'DROPOFF'|null, taskId, create, dropoffMode}
 * parseAmount(raw) → number|null    '-'／'－'／'—' 回 0（C-M7）；沒有數字回 null
 * formatAmount(n) → string
 * phoneLast3(raw) → '123'|''         去掉非數字取末三碼
 * pickNext(list, lastCalled, {tab}) → {action:'call'|'dropoff'|'duplicate'|'none', row?, reason?}
 *     只看 tab 1；照順序找第一筆 Created（queue_task_status===1）；
 *     那一筆 task_type!==2（寄件）→ 'dropoff'（只聚焦，不點）；跟 lastCalled 的 queue_num＋name_hash＋phone_last3 都一樣 → 'duplicate'
 * sameCustomer(row, last) → boolean
 * queue 狀態機（state 是 sessionStorage['sat.queue'] 的物件，函式都回傳新物件）：
 *   arm(state, now) / extendArm(state, now) / arriveQueue(state, now, windowSec) / endWindow(state)
 *   pause(state, now, ms, reason) / unpause(state) / queuePhase(state, now, {afterCheckoutOnly}) → 'PAUSED'|'WINDOW'|'ARMED'|'IDLE'|'ALWAYS'
 *   ignoreDropoffComplete(state, now) → boolean
 *   windowLeftSec(state, now) → int
 * decide(status, total, mode) → 'click'|'countdown'|'focus'|'focus-verify'|'none'
 * buildCallScript({queueNum, lastThree, status, total, pendingCod, withSlip=true, withSign=true}) → string（沒有號碼也沒有末三碼 → ''）
 *     句型照 SPX Point 多功能插件 1.3.8（見 callScriptInfo 上方註解）
 * callScriptInfo(同上) → {text, coversRecycle, coversIdSign, cash}   coversX：句子已包含號碼單／證件簽名提醒，content.js 不要再唸
 * callNeedsCash(status, total, pendingCod) → boolean
 * callScriptKey(taskId) → 'call|<id>'
 * packageAge(rows, now) → [{storage, tail5, cod, inbound, day, collectBy, overdue}]（依櫃位自然排序）
 * taipeiDay(ms) → 整數日序；formatTaipei(ms) → 'YYYY-MM-DD HH:mm'
 * clampCountdown(v) → 20–60（預設 20）；clampWindow(v) → 5–60（預設 10）
 * migrateCheckoutMode(raw) → patch（舊 featureCheckoutAction===true → immediate，否則 focus；已遷移回 {}）
 * scanCompleteOld({pending, scanned, nextDisabled, modal}) / scanCompleteNew({...}) → boolean
 * actedKey(taskId, scanned) → string
 * cashReady({cash, total, sinceInputMs}) → boolean（實收 ≥ 應收，而且輸入停下 900ms）
 * matchCancelRow(list, {taskId, queueNum, queueTaskId}) → row|null（C3、C-M3）
 * isImeKey(e) → boolean
 * hotkeyAction(code, {route, inInput, inCashInput, modal, receipt, packageAge, clearAllAllowed}) → 動作名稱|null
 * hintForStatus 等內部函式不對外保證。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  root.SatCheckoutLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 可自訂的播報文字（core/tts-texts.js）；沒載入時用預設
  const TT = (k, v, d) => { const s = (typeof globalThis !== 'undefined' ? globalThis : {}).SatTTS; return s ? s.t(k, v) : d; };

  const NEW_PAYMENT_VERIFIED = false;
  const NEW_CLEAR_ALL_VERIFIED = false;
  const ARM_MS = 120000;
  const RECEIPT_EXTEND_MS = 60000;
  const DROPOFF_IGNORE_MS = 5000;
  const CANCEL_TTL_MS = 20000;
  const COMPLETE_PATHS = Object.freeze(['/sp-api/point/collection/outbound_task/complete', '/sp-api/point/collection/outbound_task/complete/v2']);
  const DROPOFF_COMPLETE_PATH = '/sp-api/point/dop/receive_task/complete';

  // 跟 core/router.js 的 SatRoutes 相同（這裡另存一份，node 測試不需要載入 router）
  const ID = '([^/?#]+)';
  const R = {
    QUEUE: /^\/queueing-management\/queueing-task\/?$/,
    SCAN_OLD: new RegExp('^/outbound-management/self-collection-outbound/(?:start-outbound/' + ID + '|(create-outbound-task))/?$'),
    SCAN_NEW: new RegExp('^/outbound-management-new/self-collection-outbound/(?:start-outbound/' + ID + '|(create-outbound-task))/?$'),
    CO_DETAIL: new RegExp('^/outbound-management/self-collection-outbound/detail/' + ID + '/?$'),
    DROPOFF: new RegExp('^/inbound-management/receive-task/(detail|create)/' + ID + '/?$'),
  };

  function normId(x) {
    return x === null || x === undefined ? '' : String(x).trim().toUpperCase();
  }

  function routeId(pathname) {
    const p = String(pathname || '');
    let m;
    if (R.QUEUE.test(p)) return { route: 'QUEUE', taskId: '', create: false, dropoffMode: '' };
    if ((m = R.SCAN_OLD.exec(p))) return { route: 'SCAN_OLD', taskId: m[1] ? decodeSafe(m[1]) : '', create: !!m[2], dropoffMode: '' };
    if ((m = R.SCAN_NEW.exec(p))) return { route: 'SCAN_NEW', taskId: m[1] ? decodeSafe(m[1]) : '', create: !!m[2], dropoffMode: '' };
    if ((m = R.CO_DETAIL.exec(p))) return { route: 'CO_DETAIL', taskId: decodeSafe(m[1]), create: false, dropoffMode: '' };
    if ((m = R.DROPOFF.exec(p))) return { route: 'DROPOFF', taskId: decodeSafe(m[2]), create: m[1] === 'create', dropoffMode: m[1] };
    return { route: null, taskId: '', create: false, dropoffMode: '' };
  }
  function decodeSafe(s) {
    try {
      return decodeURIComponent(s);
    } catch (_) {
      return s;
    }
  }

  function parseAmount(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    const s = String(raw === null || raw === undefined ? '' : raw).trim();
    if (/^[-－—–]+$/.test(s)) return 0; // SPX 沒有金額時顯示「-」
    const m = s.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!m) return null;
    const n = Number(m[0]);
    return Number.isFinite(n) ? n : null;
  }

  function formatAmount(n) {
    return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
  }

  function phoneLast3(raw) {
    const d = String(raw === null || raw === undefined ? '' : raw).replace(/\D/g, '');
    return d.length >= 3 ? d.slice(-3) : '';
  }

  // ---------- 叫號 ----------
  function sameCustomer(row, last) {
    if (!row || !last) return false;
    return (
      normId(row.queue_num) === normId(last.queue_num) &&
      String(row.name_hash || '') === String(last.name_hash || '') &&
      String(row.phone_last3 || '') === String(last.phone_last3 || '')
    );
  }

  function pickNext(list, lastCalled, opts) {
    const tab = opts && opts.tab;
    if (String(tab) !== '1') return { action: 'none', reason: 'tab' };
    if (!Array.isArray(list) || !list.length) return { action: 'none', reason: 'empty' };
    const row = list.find((r) => r && Number(r.queue_task_status) === 1);
    if (!row) return { action: 'none', reason: 'no-created' };
    if (Number(row.task_type) !== 2) return { action: 'dropoff', row };
    if (sameCustomer(row, lastCalled)) return { action: 'duplicate', row };
    return { action: 'call', row };
  }

  // ---------- 佇列狀態機 ----------
  function S(state) {
    return Object.assign({ armedAt: 0, arriveDeadline: 0, windowStartAt: 0, windowEndsAt: 0, lastCalled: null, pausedUntil: 0, pausedReason: '', dropoffStartAt: 0, dupWarnedAt: 0 }, state || {});
  }
  function arm(state, now) {
    return Object.assign(S(state), { armedAt: now, arriveDeadline: now + ARM_MS });
  }
  function extendArm(state, now) {
    const s = S(state);
    if (!s.arriveDeadline || s.arriveDeadline < now) return s; // 沒上膛（或已過期）就不延長
    s.arriveDeadline = Math.max(s.arriveDeadline, now + RECEIPT_EXTEND_MS);
    return s;
  }
  function arriveQueue(state, now, windowSec) {
    const s = S(state);
    if (s.arriveDeadline && now <= s.arriveDeadline) {
      s.windowStartAt = now;
      s.windowEndsAt = now + clampWindow(windowSec) * 1000;
      s.dupWarnedAt = 0;
    }
    s.armedAt = 0;
    s.arriveDeadline = 0;
    return s;
  }
  function openWindow(state, now, windowSec) {
    const s = S(state);
    s.windowStartAt = now;
    s.windowEndsAt = now + clampWindow(windowSec) * 1000;
    s.dupWarnedAt = 0;
    return s;
  }
  function endWindow(state) {
    return Object.assign(S(state), { windowStartAt: 0, windowEndsAt: 0, dupWarnedAt: 0 });
  }
  function pause(state, now, ms, reason) {
    return Object.assign(endWindow(state), { pausedUntil: now + ms, pausedReason: String(reason || '') });
  }
  function unpause(state) {
    return Object.assign(S(state), { pausedUntil: 0, pausedReason: '' });
  }
  function queuePhase(state, now, opts) {
    const s = S(state);
    if (s.pausedUntil && now < s.pausedUntil) return 'PAUSED';
    if (opts && opts.afterCheckoutOnly === false) return 'ALWAYS';
    if (s.windowEndsAt && now <= s.windowEndsAt) return 'WINDOW';
    if (s.arriveDeadline && now <= s.arriveDeadline) return 'ARMED';
    return 'IDLE';
  }
  function ignoreDropoffComplete(state, now) {
    const s = S(state);
    return !!s.dropoffStartAt && now >= s.dropoffStartAt && now - s.dropoffStartAt <= DROPOFF_IGNORE_MS;
  }
  function windowLeftSec(state, now) {
    const s = S(state);
    return s.windowEndsAt ? Math.max(0, Math.ceil((s.windowEndsAt - now) / 1000)) : 0;
  }

  // ---------- 結帳模式 ----------
  function decide(status, total, mode) {
    const m = mode === 'immediate' ? 'click' : mode === 'countdown' ? 'countdown' : 'focus';
    const amt = typeof total === 'number' && Number.isFinite(total) ? total : null;
    switch (status) {
      case 'not-required':
        return m;
      case 'verified':
        return amt !== null && amt > 0 ? m : 'focus'; // 0 元交件：讓店員自己看一眼
      case 'need-verify-id':
        return 'focus-verify';
      default:
        return 'none';
    }
  }

  // ---------- 播報句 ----------
  function hintForStatus(status, total, omitIdHint) {
    const cash = typeof total === 'number' && total > 0;
    if (status === 'verified') return '已完成驗證';
    if (status === 'need-verify-id') {
      if (omitIdHint) return cash ? '請備妥現金' : ''; // 證件交給「請出示證件並簽名」那一句
      return cash ? '請備妥證件與現金' : '請出示證件或取件驗證碼';
    }
    if (status === 'not-required') return cash ? '請備妥現金' : '';
    return '';
  }
  // 叫號資訊（照 SPX Point 多功能插件 1.3.8 的 Number_calling_voice 句型）：
  //   不須驗證：「12號，末三碼 1 2 3，請至櫃台確認您的包裹姓名並備妥您的現金。號碼單請幫我丟至旁邊的回收盒，謝謝您的配合」
  //   已驗證　：同上，有代收金額才加「並備妥您的現金」
  //   要看證件：「…請至櫃台確認您的包裹姓名並備妥您的實體身份證件（及現金）。號碼單請簽名後交給門市人員，謝謝您的配合」
  // 現金判斷：不須驗證（貨到付款才免驗證）一律要現金，除非 total 明確是 0 而且 pendingCod 也明確是 false；
  // 其他狀態看 total > 0 或待取包裹裡有代收金額（pendingCod）。
  function callNeedsCash(status, total, pendingCod) {
    const amt = typeof total === 'number' && Number.isFinite(total) ? total : null;
    if (amt !== null && amt > 0) return true;
    if (pendingCod === true) return true;
    if (status === 'not-required') return !(amt === 0 && pendingCod === false);
    return false;
  }
  function callScriptInfo(o) {
    o = o || {};
    const num = o.queueNum === null || o.queueNum === undefined ? '' : String(o.queueNum).trim();
    const last3 = /^\d{3}$/.test(String(o.lastThree || '')) ? String(o.lastThree) : '';
    const empty = { text: '', coversRecycle: false, coversIdSign: false, cash: false };
    if (!num && !last3) return empty;
    const head = [num ? num + '號' : '', last3 ? '末三碼 ' + last3.split('').join(' ') : ''].filter(Boolean).join('，');
    const cash = callNeedsCash(o.status, o.total, o.pendingCod);
    const withSlip = o.withSlip !== false;
    const withSign = o.withSign !== false;
    let body;
    let tail = '';
    let coversRecycle = false;
    let coversIdSign = false;
    if (o.status === 'need-verify-id') {
      body = cash
        ? TT('call.idCash', { 頭: head }, head + '，請至櫃台確認您的包裹姓名並備妥您的實體身份證件及現金')
        : TT('call.id', { 頭: head }, head + '，請至櫃台確認您的包裹姓名並備妥您的實體身份證件');
      if (withSign || withSlip) {
        tail = TT('call.tailSign', {}, '號碼單請簽名後交給門市人員，謝謝您的配合');
        coversRecycle = true; // 號碼單交給門市人員，不再另外提醒丟回收籃
        coversIdSign = true;
      }
    } else {
      body = cash
        ? TT('call.cash', { 頭: head }, head + '，請至櫃台確認您的包裹姓名並備妥您的現金')
        : TT('call.plain', { 頭: head }, head + '，請至櫃台確認您的包裹姓名');
      if (withSlip) {
        tail = TT('call.tailRecycle', {}, '號碼單請幫我丟至旁邊的回收盒，謝謝您的配合');
        coversRecycle = true;
      }
    }
    return { text: body + (tail ? '。' + tail : ''), coversRecycle, coversIdSign, cash };
  }
  function buildCallScript(o) {
    return callScriptInfo(o).text;
  }
  function callScriptKey(taskId) {
    return 'call|' + normId(taskId);
  }

  // ---------- 包裹日期 ----------
  const TZ_MS = 8 * 3600 * 1000; // 台灣沒有日光節約
  const toMs = (t) => {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e12 ? n * 1000 : n;
  };
  function taipeiDay(ms) {
    return Math.floor((ms + TZ_MS) / 86400000);
  }
  const pad = (n) => (n < 10 ? '0' : '') + n;
  function formatTaipei(ms, withTime) {
    const d = new Date(ms + TZ_MS);
    const s = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
    return withTime === false ? s : s + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  }
  function collectByDay(v) {
    if (v === null || v === undefined || v === '' || v === 0) return null;
    if (typeof v === 'number' || /^\d+$/.test(String(v))) {
      const ms = toMs(v);
      return ms === null ? null : taipeiDay(ms);
    }
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(String(v));
    return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : null;
  }
  function naturalCompare(a, b) {
    return String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });
  }
  function packageAge(rows, now) {
    const today = taipeiDay(now);
    const out = (Array.isArray(rows) ? rows : []).map((r) => {
      r = r || {};
      const inMs = toMs(r.inbound_time);
      const cDay = collectByDay(r.collect_by_date);
      const sid = String(r.shipment_id || '');
      const cod = r.payment_info && r.payment_info.cod_amount !== undefined ? parseAmount(r.payment_info.cod_amount) : null;
      return {
        storage: String(r.storage_id || '-'),
        tail5: sid ? sid.slice(-5) : '-',
        cod: cod === null ? '-' : formatAmount(cod),
        inbound: inMs === null ? '-' : formatTaipei(inMs),
        day: inMs === null ? '-' : String(today - taipeiDay(inMs) + 1),
        // cDay 是台北日序，換回字串時直接用 UTC 日期
        collectBy: cDay === null ? '-' : new Date(cDay * 86400000).toISOString().slice(0, 10),
        overdue: cDay !== null && cDay <= today,
      };
    });
    return out.sort((a, b) => naturalCompare(a.storage, b.storage));
  }

  // ---------- 其他 ----------
  function clampInt(v, min, max, def) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n)));
  }
  function clampCountdown(v) {
    return clampInt(v, 20, 60, 20);
  }
  function clampWindow(v) {
    return clampInt(v, 5, 60, 10);
  }
  function migrateCheckoutMode(raw) {
    raw = raw || {};
    if (raw.checkoutModeMigrated === true) return {};
    return { checkoutMode: raw.featureCheckoutAction === true ? 'immediate' : 'focus', checkoutModeMigrated: true };
  }
  function scanCompleteOld(o) {
    o = o || {};
    return o.pending === 0 && o.scanned >= 1 && !o.nextDisabled && !o.modal;
  }
  function scanCompleteNew(o) {
    o = o || {};
    // 新版待取件數的 DOM 沒驗證過：pending 未知（null）時只看 Next 可按＋已刷 ≥ 1
    return (o.pending === null || o.pending === undefined || o.pending === 0) && o.scanned >= 1 && !o.nextDisabled && !o.modal;
  }
  function actedKey(taskId, scanned) {
    return normId(taskId) + '#' + (Number(scanned) || 0);
  }
  function cashReady(o) {
    o = o || {};
    const cash = parseAmount(o.cash);
    return typeof o.total === 'number' && o.total > 0 && cash !== null && cash >= o.total && (o.sinceInputMs || 0) >= 900;
  }
  function matchCancelRow(list, want) {
    if (!Array.isArray(list) || !want) return null;
    const tid = normId(want.taskId);
    if (tid) {
      const r = list.find((x) => x && normId(x.task_id) === tid);
      if (r) return r;
    }
    // 建立頁：task_id 可能還是 null，改用報到號＋本分頁記下的 queue_task_id（C-M3）
    if (want.queueTaskId !== undefined && want.queueTaskId !== null && want.queueTaskId !== '') {
      const qid = normId(want.queueTaskId);
      const qn = normId(want.queueNum);
      const r = list.find((x) => x && normId(x.id) === qid && (!qn || normId(x.queue_num) === qn));
      if (r) return r;
    }
    return null;
  }
  function isImeKey(e) {
    return !!e && (e.isComposing === true || e.keyCode === 229);
  }
  function hotkeyAction(code, o) {
    o = o || {};
    const scan = o.route === 'SCAN_OLD' || o.route === 'SCAN_NEW';
    switch (code) {
      case 'NumpadAdd':
        return scan && !o.modal ? 'next' : null;
      case 'NumpadSubtract':
        return scan && !o.modal && o.clearAllAllowed ? 'clear-all' : null;
      case 'NumpadDivide':
        return o.inInput ? 'clear-input' : null;
      case 'NumpadDecimal':
        return o.inCashInput ? 'fill-cash' : null;
      case 'NumpadMultiply':
        // C7：DETAIL 只負責收據；包裹日期只在刷件頁
        if (o.route === 'CO_DETAIL') return o.receipt ? 'receipt' : null;
        return scan && o.packageAge ? 'package-age' : null;
      default:
        return null;
    }
  }

  return Object.freeze({
    NEW_PAYMENT_VERIFIED,
    NEW_CLEAR_ALL_VERIFIED,
    ARM_MS,
    RECEIPT_EXTEND_MS,
    DROPOFF_IGNORE_MS,
    CANCEL_TTL_MS,
    COMPLETE_PATHS,
    DROPOFF_COMPLETE_PATH,
    normId,
    routeId,
    parseAmount,
    formatAmount,
    phoneLast3,
    sameCustomer,
    pickNext,
    arm,
    extendArm,
    arriveQueue,
    openWindow,
    endWindow,
    pause,
    unpause,
    queuePhase,
    ignoreDropoffComplete,
    windowLeftSec,
    decide,
    hintForStatus,
    buildCallScript,
    callScriptInfo,
    callNeedsCash,
    callScriptKey,
    packageAge,
    taipeiDay,
    formatTaipei,
    naturalCompare,
    clampCountdown,
    clampWindow,
    migrateCheckoutMode,
    scanCompleteOld,
    scanCompleteNew,
    actedKey,
    cashReady,
    matchCancelRow,
    isImeKey,
    hotkeyAction,
  });
});

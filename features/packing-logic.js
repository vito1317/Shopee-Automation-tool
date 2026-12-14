/*
 * features/packing-logic.js — 裝箱群組（U2-packing）的純邏輯（SatPackingLogic）
 * 沒有 DOM、沒有 chrome；node 可以直接 require。所有決策都放在這裡，features/packing.js 只負責接線。
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * 常數：PENDING_QUERY_MINIMAL=false（count=1 省流量版本要先通過 LC-P8）、ARM_MS=90000、LABEL_FALLBACK_MS=2500、
 *       PENDING_MAX_AGE_MS=600000、PENDING_FAIL_RETRY_MS=120000、FORCE_REFRESH_MIN_MS=10000、AUTO_PROCEED_MS=3000、
 *       COMPLETE_LOCK_MS=3000、NO_RFID_RE、ADD_RFID_RE、COMPLETE_TEXT_RE、CREATE_PACK_RE、PRINT_SUCCESS_RE
 * normId(s) → string                        trim().toUpperCase()
 * tail4(to) → 'A 3 F 9'                     TO 末 4 碼逐字
 * compileRe(pattern, fallback) → RegExp     不分大小寫；樣式錯誤時用 fallback
 * classifyScan(value, {nakedRe, rfidRe, N, scannedSet, mode, field}) → {kind, value}
 *     kind：'naked'（裸箱碼且 N>0）'naked-empty'（裸箱碼但 N==0）'rfid' 'rfid-empty' 'repeat-single' 'pass' 'empty'
 * failureReason(retcode, message, {dup, autoScan, frontend}) → {speak:boolean, wait?:true, reason:string}
 * frontendErrorReason(toastText) → string    P12 的前端錯誤對照
 * buildPauseSentence({to, N, kind:'ndd'|'hd'|'fbs'|'boxto', P, pendingOn, sayDest, dest, firstSpeak, allDoneSaid})
 *     → {text, allDone:boolean, destSpoken:boolean}
 * buildFailureSentence(reason, N, kind) / buildCompleteSentence(N, {naked, kind})
 * shouldSpeak(st, now) → {ok, why}
 *     st = {lastActivity, pauseMs, pending, dirty, modalOpen, created, toType, operated, visible, completed}
 * resolveN({apiN, domN, override}) → {N, source:'override'|'dom'|'api'|'none'}
 * pendingFromCache(cache, now, kind, {refreshSec}) → {P:number|null, fresh, usable, needRefresh}
 * canForceRefresh(cache, now)
 * nextPackArm(arm|null, {to, kind, now}) → arm   /  nextPackConsume(arm, {signal:'toast'|'label', to, kind, now, errorToast}) → {fire, arm, wait?}
 * nextPackValid(arm, {to, kind, now}) → boolean
 * isScannerBurst(keys:[{key, t}], {minChars=6, windowMs=300}) → {burst, value}
 * inboundMs(t) / inboundBeforeCutoff(t, cutoffMs)
 * cutoffMsFor(dateMs, 'HH:MM') → 當天這個時間的毫秒
 * reminderFilter(list, {excludeList, cutoffMs}) → list
 * pruneExcludeList(list, today) → {list, changed}
 * parseTimes('19:15,19:45') → ['19:15','19:45']  /  minutesOf('HH:MM')
 * inWindow(nowMs, start, end) → boolean
 * dueBells(nowMs, times, doneTimes, {graceMin=5}) → [time]
 * dayKey(ms) → 'YYYY-MM-DD'（本機時間）
 * canAutoComplete(st) → {ok, why}  st = {created, toType, pending, modalOpen, N, lockUntil, now, to, lockTo}
 * isNoRfidModalText(t) / pickProceedButton(buttons:[{text, danger}]) → index|-1
 * toCreateEnterDecision(count, max) → {submit, speak?}
 * autoPackDecision({hasCreateMode, selectEnabled, N, currentPackId, targetId, tried, packList, toType}) → {go, why, packName}
 * pendingWrapperAccept({title, warning}) → boolean    P7
 * suggestPack(packList) → {id, name}|null             id 32 只標「建議」
 * boxToFailureSentence(message)
 * scanBoxRoute(value, {nakedRe, rfidRe, N, scannedSet, mode, field}) → {kind, value}
 *     「掃碼偵測」單一輸入框用：同 classifyScan，但任何模式下 RFID 樣式的 BOX 碼都導向 RFID 欄（'rfid'／'rfid-empty'）
 * 播報用語對齊 SPX Point 多功能插件：完成「完成裝箱，共 N 件」、裸箱「裸箱已裝箱完成，共 N 件」、失敗「錯誤：原因，目前 N 件」
 */
(function (root, factory) {
  const api = factory();
  root.SatPackingLogic = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 可自訂的播報文字（core/tts-texts.js）；沒載入時用預設
  const TT = (k, v, d) => { const s = (typeof globalThis !== 'undefined' ? globalThis : {}).SatTTS; return s ? s.t(k, v) : d; };

  const ARM_MS = 90000;
  const LABEL_FALLBACK_MS = 2500;
  const PENDING_MAX_AGE_MS = 10 * 60 * 1000;
  const PENDING_FAIL_RETRY_MS = 120000;
  const FORCE_REFRESH_MIN_MS = 10000;
  const AUTO_PROCEED_MS = 3000;
  const COMPLETE_LOCK_MS = 3000;
  const NO_RFID_RE = /TO does not have RFID tag|物流箱未綁定\s*RFID/i;
  const ADD_RFID_RE = /Add RFID|綁定\s*RFID/i;
  const COMPLETE_TEXT_RE = /^(Complete|完成)$/;
  const CREATE_PACK_RE = /^(Create Pack|建立裝箱|開始裝箱)$/i;
  const PRINT_SUCCESS_RE = /print success|列印成功/i;

  function normId(s) {
    return String(s == null ? '' : s).trim().toUpperCase();
  }
  function tail4(to) {
    return normId(to).slice(-4).split('').join(' ');
  }
  function compileRe(pattern, fallback) {
    try {
      if (typeof pattern === 'string' && pattern) return new RegExp(pattern, 'i');
    } catch (_) {
      /* 樣式錯誤 → 用預設 */
    }
    return new RegExp(fallback, 'i');
  }

  // ---------- 刷入值的分類（smart／manual／box9999 共用） ----------
  function classifyScan(value, o) {
    o = o || {};
    const v = normId(value);
    if (!v) return { kind: 'empty', value: v };
    const N = Number(o.N) || 0;
    const naked = o.nakedRe || compileRe(null, '^BOX9{6,}$');
    if (naked.test(v)) return { kind: N > 0 ? 'naked' : 'naked-empty', value: v };
    const mode = o.mode || 'box9999';
    if (mode === 'smart' || mode === 'manual') {
      const rfid = o.rfidRe || compileRe(null, '^BOX[0-9A-Z]{6,}$');
      if (rfid.test(v)) return { kind: N > 0 ? 'rfid' : 'rfid-empty', value: v };
    }
    if (mode === 'smart' && o.field !== 'fbs' && N === 1 && o.scannedSet && o.scannedSet.size === 1 && o.scannedSet.has(v)) {
      return { kind: 'repeat-single', value: v };
    }
    return { kind: 'pass', value: v };
  }

  // ---------- 失敗原因（P10、P12、P4） ----------
  function shortMessage(message) {
    const m = String(message == null ? '' : message).replace(/\s+/g, ' ').trim();
    if (!m) return '';
    // 英文（或沒有中日韓字元）就省略原因
    if (!/[㐀-鿿]/.test(m)) return '';
    return m.slice(0, 20);
  }
  function failureReason(retcode, message, ctx) {
    ctx = ctx || {};
    if (ctx.dup) return { speak: true, reason: '這件已經刷過' };
    const rc = Number(retcode);
    if (rc === 1501010 && ctx.autoScan) return { speak: false, wait: true, reason: '' };
    if (rc === 1501027) return { speak: true, reason: '分揀計畫不符，請看畫面確認' };
    if (rc === 1501040 || rc === 1501041) return { speak: true, reason: '需要重新貼標，請看畫面' };
    if (ctx.frontend) return { speak: true, reason: frontendErrorReason(message) };
    return { speak: true, reason: shortMessage(message) };
  }
  function frontendErrorReason(text) {
    const t = String(text == null ? '' : text);
    if (/Please select TO Pack/i.test(t)) return '請先選包裝';
    if (/valid Scan Tracking Number/i.test(t)) return '單號格式不對';
    if (/Order exists already|already exist/i.test(t)) return '這件已經刷過';
    return '請看畫面';
  }

  // ---------- 句子 ----------
  function buildPauseSentence(o) {
    o = o || {};
    const N = Math.max(0, Number(o.N) || 0);
    const kind = o.kind || 'ndd';
    let head = '';
    let destSpoken = false;
    if (o.sayDest && o.firstSpeak && o.dest && (kind === 'ndd' || kind === 'hd')) {
      head = '目的地 ' + String(o.dest).trim() + '，';
      destSpoken = true;
    }
    if (kind === 'boxto') return { text: '已刷 ' + N + ' 個 TO', allDone: false, destSpoken: false };
    if (kind === 'fbs') return { text: '箱子 ' + tail4(o.to) + '，已裝 ' + N + ' 張 TO', allDone: false, destSpoken: false };
    if (N === 0) return { text: head + '箱子 ' + tail4(o.to) + '，還沒有包裹', allDone: false, destSpoken };
    let text = head + '箱子 ' + tail4(o.to) + '，已裝 ' + N + ' 件';
    let allDone = false;
    const P = o.P;
    if (o.pendingOn && typeof P === 'number' && isFinite(P) && P >= 0) {
      const label = kind === 'hd' ? '店到宅' : '隔日';
      if (P > 0) text += '，' + label + '還有 ' + P + ' 件待裝';
      else if (!o.allDoneSaid) {
        text += '，' + label + '已全部裝完';
        allDone = true;
      }
    }
    return { text, allDone, destSpoken };
  }
  function buildFailureSentence(reason, N, kind) {
    if (kind === 'boxto') return boxToFailureSentence(reason);
    const r = String(reason || '').trim();
    const why = r || '刷件失敗';
    const count = Math.max(0, Number(N) || 0);
    return TT('pack.error', { 原因: why, 件數: count }, '錯誤：' + why + '，目前 ' + count + ' 件');
  }
  function boxToFailureSentence(message) {
    const m = String(message == null ? '' : message).replace(/\s+/g, ' ').trim().slice(0, 20);
    return '刷 TO 失敗' + (m ? '，' + m : '');
  }
  function buildCompleteSentence(N, o) {
    o = o || {};
    const n = Math.max(0, Number(N) || 0);
    if (o.kind === 'fbs') return '完成裝箱，共 ' + n + ' 張';
    return o.naked
      ? TT('pack.naked', { 件數: n }, '裸箱已裝箱完成，共 ' + n + ' 件')
      : TT('pack.done', { 件數: n }, '完成裝箱，共 ' + n + ' 件');
  }

  // 「掃碼偵測」輸入框：包裹單號與物流箱 RFID 刷在同一格（SPX Point 的 all_pack_input）
  function scanBoxRoute(value, o) {
    o = o || {};
    const c = classifyScan(value, o);
    if (c.kind !== 'pass') return c;
    const rfid = o.rfidRe || compileRe(null, '^BOX[0-9A-Z]{6,}$');
    if (rfid.test(c.value)) return { kind: (Number(o.N) || 0) > 0 ? 'rfid' : 'rfid-empty', value: c.value };
    return c;
  }

  // ---------- 停頓判斷 ----------
  function shouldSpeak(st, now) {
    st = st || {};
    if (st.completed) return { ok: false, why: 'completed' };
    if (!st.dirty) return { ok: false, why: 'not-dirty' };
    if (!st.operated) return { ok: false, why: 'not-operated' };
    if ((st.pending || 0) > 0) return { ok: false, why: 'pending' };
    if (st.modalOpen) return { ok: false, why: 'modal' };
    if (st.created === false) return { ok: false, why: 'not-created' };
    if (Number(st.toType) === 6) return { ok: false, why: 'pre-sorting' };
    if (st.visible === false) return { ok: false, why: 'hidden' };
    if (now - (st.lastActivity || 0) < (st.pauseMs || 3000)) return { ok: false, why: 'not-paused' };
    return { ok: true, why: '' };
  }

  // override 有效時優先；否則 DOM 和 API 不一致時以 DOM 為準
  function resolveN(o) {
    o = o || {};
    if (o.override && typeof o.override.n === 'number') return { N: Math.max(0, o.override.n), source: 'override' };
    const api = typeof o.apiN === 'number' && isFinite(o.apiN) ? o.apiN : null;
    const dom = typeof o.domN === 'number' && isFinite(o.domN) ? o.domN : null;
    if (dom !== null && dom !== api) return { N: dom, source: 'dom' };
    if (api !== null) return { N: api, source: 'api' };
    return { N: 0, source: 'none' };
  }

  // ---------- 待裝件數 P ----------
  function pendingFromCache(cache, now, kind, o) {
    const refreshMs = Math.max(30, Number(o && o.refreshSec) || 60) * 1000;
    const e = cache && cache[kind];
    const failAt = cache && cache.failAt && cache.failAt[kind];
    const failBlock = typeof failAt === 'number' && now - failAt < PENDING_FAIL_RETRY_MS;
    if (!e || typeof e.P !== 'number' || typeof e.ts !== 'number') return { P: null, fresh: false, usable: false, needRefresh: !failBlock };
    const age = now - e.ts;
    const fresh = age >= 0 && age < refreshMs;
    const usable = age >= 0 && age < PENDING_MAX_AGE_MS;
    return { P: usable ? e.P : null, fresh, usable, needRefresh: !fresh && !failBlock };
  }
  function canForceRefresh(cache, now) {
    const t = cache && cache.lastFetchAt;
    return !(typeof t === 'number' && now - t < FORCE_REFRESH_MIN_MS);
  }

  // ---------- 自動開始下一筆（P1／P3） ----------
  function nextPackArm(_prev, o) {
    return { to: normId(o.to), kind: o.kind || 'ndd', until: o.now + ARM_MS, used: false, armedAt: o.now };
  }
  function nextPackValid(arm, o) {
    if (!arm || arm.used) return false;
    if (o.now > arm.until) return false;
    if (o.kind && arm.kind !== o.kind) return false;
    if (o.to != null && normId(o.to) !== arm.to) return false;
    return true;
  }
  // signal：'toast'（成功 toast，主要）／'label'（label/print 成功，備援：要 2.5 秒內沒有錯誤 toast）
  function nextPackConsume(arm, o) {
    if (!nextPackValid(arm, o)) return { fire: false, arm };
    if (o.signal === 'label') {
      if (o.errorToast) return { fire: false, arm };
      if (!o.waited) return { fire: false, arm, wait: LABEL_FALLBACK_MS };
    } else if (o.signal !== 'toast') {
      return { fire: false, arm };
    }
    return { fire: true, arm: Object.assign({}, arm, { used: true }) };
  }

  // ---------- 掃描槍判斷 ----------
  function isScannerBurst(keys, o) {
    const minChars = (o && o.minChars) || 6;
    const windowMs = (o && o.windowMs) || 300;
    if (!Array.isArray(keys) || !keys.length) return { burst: false, value: '' };
    const last = keys[keys.length - 1];
    if (!last || last.key !== 'Enter') return { burst: false, value: '' };
    const chars = [];
    for (let i = keys.length - 2; i >= 0; i--) {
      const k = keys[i];
      if (!k || typeof k.key !== 'string' || k.key.length !== 1) break;
      if (last.t - k.t > windowMs) break;
      chars.unshift(k.key);
    }
    const value = chars.join('');
    return { burst: chars.length >= minChars, value };
  }

  // ---------- 提醒 ----------
  function inboundMs(t) {
    const n = Number(t);
    if (!isFinite(n) || n <= 0) return null;
    return n < 1e12 ? n * 1000 : n;
  }
  function inboundBeforeCutoff(t, cutoffMs) {
    const ms = inboundMs(t);
    return ms !== null && ms < cutoffMs;
  }
  function minutesOf(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }
  function cutoffMsFor(dateMs, hhmm) {
    const d = new Date(dateMs);
    const mins = minutesOf(hhmm);
    d.setHours(0, 0, 0, 0);
    return d.getTime() + (mins === null ? 0 : mins) * 60000;
  }
  function dayKey(ms) {
    const d = new Date(ms);
    const p = (n) => (n < 10 ? '0' : '') + n;
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function reminderFilter(list, o) {
    o = o || {};
    const ex = new Set((Array.isArray(o.excludeList) ? o.excludeList : []).map((e) => normId(e && typeof e === 'object' ? e.shipment_id : e)));
    return (Array.isArray(list) ? list : []).filter((r) => r && r.shipment_id && !ex.has(normId(r.shipment_id)) && inboundBeforeCutoff(r.inbound_time, o.cutoffMs));
  }
  function pruneExcludeList(list, today) {
    const arr = Array.isArray(list) ? list : [];
    const out = arr.filter((e) => e && typeof e === 'object' && e.shipment_id && e.addedDate === today);
    return { list: out, changed: out.length !== arr.length };
  }
  function parseTimes(text) {
    return String(text || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter((s) => minutesOf(s) !== null)
      .map((s) => {
        const m = minutesOf(s);
        const p = (n) => (n < 10 ? '0' : '') + n;
        return p(Math.floor(m / 60)) + ':' + p(m % 60);
      });
  }
  function nowMinutes(nowMs) {
    const d = new Date(nowMs);
    return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  }
  function inWindow(nowMs, start, end) {
    const s = minutesOf(start);
    const e = minutesOf(end);
    if (s === null || e === null) return false;
    const n = nowMinutes(nowMs);
    if (s <= e) return n >= s && n < e;
    return n >= s || n < e; // 跨午夜
  }
  function dueBells(nowMs, times, doneTimes, o) {
    const grace = (o && o.graceMin) || 5;
    const done = new Set(Array.isArray(doneTimes) ? doneTimes : []);
    const n = nowMinutes(nowMs);
    return (Array.isArray(times) ? times : []).filter((t) => {
      const m = minutesOf(t);
      return m !== null && !done.has(t) && n >= m && n < m + grace;
    });
  }

  // ---------- 自動完成的防護 ----------
  function canAutoComplete(st) {
    st = st || {};
    if (st.created === false) return { ok: false, why: 'not-created' };
    if (Number(st.toType) === 6) return { ok: false, why: 'pre-sorting' };
    if ((st.pending || 0) > 0) return { ok: false, why: 'pending' };
    if (st.modalOpen) return { ok: false, why: 'modal' };
    if (!(Number(st.N) > 0)) return { ok: false, why: 'empty' };
    if (st.lockTo && normId(st.lockTo) === normId(st.to) && st.now < (st.lockUntil || 0)) return { ok: false, why: 'locked' };
    return { ok: true, why: '' };
  }
  function isNoRfidModalText(t) {
    return NO_RFID_RE.test(String(t || ''));
  }
  function pickProceedButton(buttons) {
    if (!Array.isArray(buttons)) return -1;
    for (let i = 0; i < buttons.length; i++) {
      const b = buttons[i] || {};
      const txt = String(b.text || '').trim();
      if (!txt || b.danger || ADD_RFID_RE.test(txt)) continue;
      if (/cancel|取消/i.test(txt)) continue;
      return i;
    }
    return -1;
  }

  // ---------- 建立 TO 按 Enter ----------
  function toCreateEnterDecision(count, max) {
    const n = parseInt(String(count == null ? '' : count).trim(), 10);
    const m = Math.max(1, Number(max) || 5);
    if (!isFinite(n) || n < 1) return { submit: false };
    if (n > m) return { submit: false, speak: '數量較多，請用滑鼠確認' };
    return { submit: true };
  }

  // ---------- 自動切換包裝（P8） ----------
  function autoPackDecision(o) {
    o = o || {};
    const target = Number(o.targetId) || 0;
    if (!target) return { go: false, why: 'no-target' };
    if (!o.hasCreateMode) return { go: false, why: 'no-create-mode' };
    if (o.tried) return { go: false, why: 'tried' };
    if (Number(o.toType) === 6) return { go: false, why: 'pre-sorting' };
    if (!o.selectEnabled) return { go: false, why: 'select-disabled' };
    if (Number(o.N) !== 0) return { go: false, why: 'not-empty' };
    if (o.currentPackId == null) return { go: false, why: 'unknown-current' };
    if (Number(o.currentPackId) === target) return { go: false, why: 'same' };
    const hit = (Array.isArray(o.packList) ? o.packList : []).find((p) => p && Number(p.id) === target);
    if (!hit) return { go: false, why: 'not-in-list' };
    if (Number(hit.pack_status) !== 1) return { go: false, why: 'unavailable' };
    return { go: true, why: '', packName: String(hit.pack_name || '') };
  }
  function suggestPack(list) {
    const hit = (Array.isArray(list) ? list : []).find((p) => p && Number(p.id) === 32 && Number(p.pack_status) === 1);
    return hit ? { id: 32, name: String(hit.pack_name || '') } : null;
  }

  // ---------- 待裝 DOM 備援（P7） ----------
  function pendingWrapperAccept(o) {
    o = o || {};
    if (/Pending Pack NDD Order|隔日|NDD/i.test(String(o.title || ''))) return true;
    return !!o.warning;
  }

  return Object.freeze({
    PENDING_QUERY_MINIMAL: false,
    ARM_MS,
    LABEL_FALLBACK_MS,
    PENDING_MAX_AGE_MS,
    PENDING_FAIL_RETRY_MS,
    FORCE_REFRESH_MIN_MS,
    AUTO_PROCEED_MS,
    COMPLETE_LOCK_MS,
    NO_RFID_RE,
    ADD_RFID_RE,
    COMPLETE_TEXT_RE,
    CREATE_PACK_RE,
    PRINT_SUCCESS_RE,
    normId,
    tail4,
    compileRe,
    classifyScan,
    failureReason,
    frontendErrorReason,
    buildPauseSentence,
    buildFailureSentence,
    buildCompleteSentence,
    boxToFailureSentence,
    scanBoxRoute,
    shouldSpeak,
    resolveN,
    pendingFromCache,
    canForceRefresh,
    nextPackArm,
    nextPackValid,
    nextPackConsume,
    isScannerBurst,
    inboundMs,
    inboundBeforeCutoff,
    minutesOf,
    cutoffMsFor,
    dayKey,
    reminderFilter,
    pruneExcludeList,
    parseTimes,
    inWindow,
    dueBells,
    canAutoComplete,
    isNoRfidModalText,
    pickProceedButton,
    toCreateEnterDecision,
    autoPackDecision,
    suggestPack,
    pendingWrapperAccept,
  });
});

/*
 * features/kiosk-logic.js — 報到機群組的純邏輯（不碰 DOM、不碰 chrome.*，node 可直接 require）
 *
 * ── 公開 API（globalThis.SatKioskLogic）──────────────────────────
 * codeToAction(code) → {type:'digit', digit} | {type:'delete'} | {type:'enter'} | null
 *     只看 KeyboardEvent.code（注音輸入法 keyCode 229／key 'Process'、NumLock 關閉時 key 變 'End' 都不影響）
 * new ShadowBuffer({dedupeMs=400}) — 09 影子緩衝（K8）
 *     .record({type:'mouseup'|'touchend', target, t, action:'digit'|'delete', digit}) → boolean（這次有沒有算進去）
 *         去重規則：只有「同一個元素、touchend 之後 dedupeMs 內的 mouseup」才去重；兩個 mouseup 或兩個 touchend 一律不去重。
 *     .sync(filled) → 依 DOM 的已填格數校正（0 → 清空；比緩衝少 → 截短；比緩衝多 → 未知數字補 '?'）
 *     .digits → string[]（複本）   .length   .clear()   .startsWith09() → boolean
 * needsIdConfirm({rows, checked, verified, cardCount}) → boolean   （K2）
 *     rows：觀察橋接的 check_phone rows[]（只含 payment_flag 等），checked：被勾選卡片的索引陣列，
 *     cardCount：畫面上的卡片數（跟 rows 長度不同時視為判斷不出來）。
 *     「被勾選的卡片裡有 payment_flag===1（Non COD）而且沒有驗證過」才回 true；判斷不出來一律 false。
 * keyRoute(state) → {route, swallow, replay}   （K11 的順序）
 *     state = {repeat, modifier, ownInput, action, timeoutVisible, modalOpen, modalVisible, locked, composing}
 *     route：'pass'（不處理，交給頁面）| 'ignore'（吞掉）| 'timeout'（先按逾時框 Proceed Input）| 'modal'（交給我們的模態框）
 *            | 'ime-hint'（輸入法組字中而且對應不到）| 'keyboard'（對應到螢幕鍵盤）
 *     replay：route 'timeout' 時，按掉逾時框之後要不要把這顆鍵照常處理（只有數字／刪除，而且我們的模態框沒開）
 * enterGuard(pageShownAt, keyAt, now, {minMs=1500}) → boolean   （K3）
 *     包裹頁出現後 minMs 內不理 Enter，而且 keydown 必須發生在包裹頁出現之後。
 * parseAmount(text) → number|null   去掉非數字（保留小數點）後轉數字；轉不出來回 null
 * parseCount(text) → number|null   取第一串數字當件數
 * partialAllowed(count) → boolean    件數 > 1（或讀不到）才顯示「非全領」
 * confirmSig({amount, needId}) → string   包裹頁一進來確認過的內容；變了就要重新確認
 * planQuestions({amount, needId, fromEnter}) → ('cash'|'id'|'plain')[]
 *     金額 > 0 → 'cash'；需要證件 → 'id'；兩者都沒有：fromEnter（實體 Enter）→ ['plain']（K3：一定先確認），否則 []（不攔）
 * successSentence({cash, id}) → string   取號成功句
 * autoDismissDecision({enabled, lastKeyAt, now, graceSec, count, max=2}) → boolean
 * closingDecision({state, now, overrideUntil, onHome, onKioskRoute, lastActivityAt, closedAt, idleMs=60000, deferMaxMs=120000})
 *     → 'hide' | 'show' | 'defer'
 * closingSpeech({state, done:Set|string[], dateKey}) → [{event, key, text}]   這次要播的打烊語音（已播過的不再播）
 * countdownText(ms) → "MM:SS"
 * dateKey(Date|ms) → "YYYY-MM-DD"（本機時區）
 * iconKeyFromHref(href) → 'collection'|'buyerReverse'|'dropoff'|'selfDropoff'|null
 * normalizeHomeTexts(obj) → {title, notice, collection:{name,describe}, buyerReverse:{…}, dropoff:{…}, selfDropoff:{…}}
 *     每欄 trim、最多 60 字；空字串代表保留 SPX 原文。
 * clampText(s, max) → string
 * TEXT：所有播報句與模態框文字
 */
(function (root, factory) {
  const api = factory();
  root.SatKioskLogic = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 可自訂的播報文字（core/tts-texts.js）；沒載入時用預設
  const TT = (k, v, d) => { const s = (typeof globalThis !== 'undefined' ? globalThis : {}).SatTTS; return s ? s.t(k, v) : d; };

  // ---------- 按鍵對應 ----------
  function codeToAction(code) {
    const c = String(code || '');
    let m = /^Digit(\d)$/.exec(c) || /^Numpad(\d)$/.exec(c);
    if (m) return { type: 'digit', digit: m[1] };
    if (c === 'Backspace' || c === 'Delete' || c === 'NumpadSubtract') return { type: 'delete' };
    if (c === 'Enter' || c === 'NumpadEnter') return { type: 'enter' };
    return null;
  }

  // ---------- 09 影子緩衝 ----------
  class ShadowBuffer {
    constructor(opts) {
      this.dedupeMs = (opts && opts.dedupeMs) || 400;
      this._d = [];
      this._lastTouch = null; // {target, t}
    }
    get digits() {
      return this._d.slice();
    }
    get length() {
      return this._d.length;
    }
    clear() {
      this._d = [];
      this._lastTouch = null;
    }
    record(ev) {
      if (!ev) return false;
      const t = typeof ev.t === 'number' ? ev.t : Date.now();
      if (ev.type === 'mouseup' && this._lastTouch && this._lastTouch.target === ev.target && t - this._lastTouch.t >= 0 && t - this._lastTouch.t <= this.dedupeMs) {
        // 同一次觸控補發的 mouseup：只算一次，並消耗掉這筆 touchend
        this._lastTouch = null;
        return false;
      }
      if (ev.type === 'touchend') this._lastTouch = { target: ev.target, t };
      else this._lastTouch = null;
      if (ev.action === 'delete') {
        this._d.pop();
        return true;
      }
      if (ev.action === 'digit' && /^\d$/.test(String(ev.digit))) {
        this._d.push(String(ev.digit));
        return true;
      }
      return false;
    }
    sync(filled) {
      const n = Math.max(0, Math.floor(Number(filled) || 0));
      if (n === 0) this._d = [];
      else if (this._d.length > n) this._d = this._d.slice(0, n);
      else while (this._d.length < n) this._d.unshift('?');
      return this._d.length;
    }
    startsWith09() {
      return this._d[0] === '0' && this._d[1] === '9';
    }
  }

  // ---------- 證件判斷（K2） ----------
  function needsIdConfirm(o) {
    const opt = o || {};
    if (opt.verified) return false;
    const rows = opt.rows;
    if (!Array.isArray(rows) || !rows.length) return false;
    if (typeof opt.cardCount === 'number' && opt.cardCount !== rows.length) return false;
    const checked = Array.isArray(opt.checked) ? opt.checked : [];
    if (!checked.length) return false;
    return checked.some((i) => Number.isInteger(i) && i >= 0 && i < rows.length && rows[i] && rows[i].payment_flag === 1);
  }

  // ---------- 按鍵路由（K11） ----------
  function keyRoute(s) {
    const st = s || {};
    if (st.modifier) return { route: 'pass', swallow: false, replay: false };
    if (st.ownInput) return { route: 'pass', swallow: false, replay: false };
    // 1. 逾時框可見：先按 Proceed Input
    if (st.timeoutVisible) {
      if (!st.action) return { route: 'pass', swallow: false, replay: false };
      if (st.repeat) return { route: 'ignore', swallow: true, replay: false };
      const replay = !st.modalOpen && (st.action.type === 'digit' || st.action.type === 'delete');
      return { route: 'timeout', swallow: true, replay };
    }
    // 2. 我們的模態框開著而且可見：交給模態框
    if (st.modalOpen && st.modalVisible) return { route: 'modal', swallow: false, replay: false };
    if (!st.action) {
      if (st.composing) return { route: 'ime-hint', swallow: false, replay: false };
      return { route: 'pass', swallow: false, replay: false };
    }
    if (st.repeat) return { route: 'ignore', swallow: true, replay: false };
    // 3. 剛按過確認、還在等步驟切換（K1）：丟掉 Enter 和數字
    if (st.locked && (st.action.type === 'enter' || st.action.type === 'digit')) return { route: 'ignore', swallow: true, replay: false };
    // 4. 對應到螢幕鍵盤
    return { route: 'keyboard', swallow: true, replay: false };
  }

  // ---------- Enter 防誤觸（K3） ----------
  function enterGuard(pageShownAt, keyAt, now, opts) {
    const minMs = (opts && opts.minMs) || 1500;
    if (typeof pageShownAt !== 'number' || !isFinite(pageShownAt) || pageShownAt <= 0) return false;
    if (typeof keyAt !== 'number' || keyAt < pageShownAt) return false;
    const n = typeof now === 'number' ? now : keyAt;
    return keyAt - pageShownAt >= minMs && n - pageShownAt >= minMs;
  }

  // ---------- 金額與確認流程 ----------
  function parseAmount(text) {
    if (text == null) return null;
    const s = String(text).replace(/[^\d.]/g, '');
    if (!s || !/\d/.test(s)) return null;
    const v = parseFloat(s);
    return isFinite(v) ? v : null;
  }
  // 包裹數量（「送達門市包裹數量」欄）：只取整數；轉不出來回 null
  function parseCount(text) {
    if (text == null) return null;
    const m = /\d+/.exec(String(text));
    if (!m) return null;
    const n = parseInt(m[0], 10);
    return isFinite(n) && n >= 0 ? n : null;
  }
  // 「非全領」只在多件包裹時出現（件數讀不到時保守地顯示）
  function partialAllowed(count) {
    return count == null || count > 1;
  }
  // 確認過的內容簽章：金額或是否需要證件變了就要重新確認
  function confirmSig(info) {
    const o = info || {};
    return (typeof o.amount === 'number' ? String(o.amount) : '-') + '|' + (o.needId ? 'id' : '');
  }
  function planQuestions(o) {
    const opt = o || {};
    const out = [];
    if (typeof opt.amount === 'number' && opt.amount > 0) out.push('cash');
    if (opt.needId) out.push('id');
    if (!out.length && opt.fromEnter) out.push('plain');
    return out;
  }

  const TEXT = Object.freeze({
    imeHint: '請切換為英文輸入法',
    // 09 重打詢問（SPX Point 樣式：黑色半透明全螢幕、白色大字、藍／紅大按鈕）
    g09Title: '已有09開頭，無需重複輸入',
    g09Body: '請問是否要幫你清除',
    g09Clear: '清除09開頭',
    g09Keep: '保留09開頭',
    g09Reminder: '*已自動帶入09開頭，無須重複輸入',
    g09Cleared: '請輸入 09 後面的 8 位數字',
    g09NotFound: '查不到包裹。提醒您，09 已預先輸入，請只輸入後面 8 碼',
    verifyTitle: '您有0元包裹，請選擇驗證身分方式',
    verifyPin: '蝦皮驗證碼',
    verifyPinDesc: '無需出示證件即可取貨',
    verifyId: '實體身分證件',
    verifyIdDesc: '不接受拍照的證件照',
    verifyIdOff: '本店未開放',
    verifyCancel: '取消取件',
    verifyCancelDesc: '沒有驗證碼及身分證件',
    get verifySayWithId() { return TT('kiosk.verifyWithId', {}, '您有0元包裹，請選擇驗證身分方式。按 1 蝦皮驗證碼，按 2 實體身分證件，按 3 取消取件。'); },
    get verifySayNoId() { return TT('kiosk.verifyNoId', {}, '您有0元包裹，請輸入蝦皮驗證碼。按 1 蝦皮驗證碼，按 3 取消取件。'); },
    get verifyPinChosen() { return TT('kiosk.pinChosen', {}, '請輸入驗證碼來驗證身份，若無驗證碼請點選右下方按鈕操作'); },
    pinScreenTitle: '請輸入取件驗證碼(輸入驗證碼無須出示身分證件)',
    pinScreenIdBtn: '改用實體身分證件驗證身分 ▶',
    pinScreenCancel: '無攜帶證件，取消取件 ▶',
    get verifyIdChosen() { return TT('kiosk.idChosen', {}, '請到櫃台出示收件人的身分證件'); },
    get pinWrong() { return TT('kiosk.pinWrong', {}, '驗證碼錯誤，請再輸入一次'); },
    get pinFailed() { return TT('kiosk.pinFailed', {}, '驗證失敗，請再試一次或洽櫃台'); },
    reopen: '改用其他方式',
    // 現金／證件確認（SPX Point 樣式）
    cashTitle: '請確認身上現金是否足夠？',
    cashBody: (amt, count) => (count ? '共' + count + '件包裹，' : '') + '總付款金額$' + amt + '元',
    cashSay: (amt, partialOk) => TT('kiosk.cash', { 金額: amt }, '請備好足夠現金。總付款金額 ' + amt + ' 元，請確認身上現金是否足夠。') + '按 1 足夠，按 2 不足' + (partialOk ? '，按 3 非全領。' : '。'),
    cashOk: '足夠',
    cashNo: '不足',
    cashPartial: '非全領',
    cashNoTitle: '請備足現金再進行報到',
    get cashNoSay() { return TT('kiosk.cashNo', {}, '請備足您的現金再進行報到'); },
    backHomeLabel: '回首頁',
    partialLines: ['請列印後至櫃檯告知', '要取貨的包裹金額即可'],
    partialThanks: '謝謝您的配合',
    partialOk: '已了解',
    partialBackLabel: '跳轉包裹資訊',
    get cashPartialSay() { return TT('kiosk.cashPartial', {}, '請列印後至櫃檯告知要領取的包裹金額'); },
    idTitle: '請確認是否有攜帶實體證件？',
    idSay: (withCash) => (withCash
      ? TT('kiosk.idCash', {}, '請備好足夠現金及實體身分證件。請確認是否有攜帶實體證件？')
      : TT('kiosk.id', {}, '請備好實體身分證件。請確認是否有攜帶實體證件？')) + '按 1 有攜帶，按 2 未帶。',
    idOk: '有攜帶',
    idNo: '未帶',
    idNoTitle: '請備足證件再進行報到',
    get idNoSay() { return TT('kiosk.idNo', {}, '請備足您的證件再進行報到'); },
    get parcelSayPlain() { return TT('kiosk.parcelPlain', {}, '請確認包裹資訊無誤後在按下列印'); },
    infoAmountLabel: '總共需付款金額：',
    infoCountLabel: '送達門市包裹數量：',
    holdHint: '請勿連續點擊，耐心等候！',
    plainTitle: '要取號嗎？',
    plainBody: '按 1 取號，按 2 取消',
    plainSay: '按 1 取號，按 2 取消。',
    plainOk: '取號',
    plainNo: '取消',
    successCash: '請拿取號碼單，並備妥現金等候叫號',
    successId: '請拿取號碼單，並備妥證件等候叫號',
    successPlain: '請拿取號碼單等候叫號',
    hours: (range) => '營業時間 ' + range,
    countdown: (mmss) => '距離打烊還有 ' + mmss + '，請盡快完成報到',
    paused: '（店員暫停打烊畫面中）',
    reopenAt: (hhmm) => '將於 ' + hhmm + ' 開始營業',
    sayWarn: (n) => TT('kiosk.closeWarn', { 分鐘: n }, '本店將於 ' + n + ' 分鐘後打烊，請盡快完成報到'),
    get sayFive() { return TT('kiosk.closeFive', {}, '本店將於 5 分鐘後打烊'); },
    get sayClosed() { return TT('kiosk.closed', {}, '本店已打烊，謝謝光臨'); },
  });

  function successSentence(o) {
    const opt = o || {};
    if (opt.cash) return TEXT.successCash;
    if (opt.id) return TEXT.successId;
    return TEXT.successPlain;
  }

  // ---------- 逾時框自動繼續 ----------
  function autoDismissDecision(o) {
    const opt = o || {};
    if (!opt.enabled) return false;
    const max = typeof opt.max === 'number' ? opt.max : 2;
    if ((opt.count || 0) >= max) return false;
    if (typeof opt.lastKeyAt !== 'number' || opt.lastKeyAt <= 0) return false; // 完全閒置時絕對不自動按掉
    const grace = Math.max(0, Number(opt.graceSec) || 0) * 1000;
    return opt.now - opt.lastKeyAt < grace;
  }

  // ---------- 打烊遮罩 ----------
  function closingDecision(o) {
    const opt = o || {};
    const st = opt.state;
    if (!st || st.open) return 'hide';
    if (typeof opt.overrideUntil === 'number' && opt.overrideUntil > opt.now) return 'hide';
    if (opt.onHome || !opt.onKioskRoute) return 'show';
    const idleMs = typeof opt.idleMs === 'number' ? opt.idleMs : 60000;
    if (!opt.lastActivityAt || opt.now - opt.lastActivityAt >= idleMs) return 'show';
    const deferMaxMs = typeof opt.deferMaxMs === 'number' ? opt.deferMaxMs : 120000;
    if (typeof opt.closedAt === 'number' && opt.now - opt.closedAt >= deferMaxMs) return 'show';
    return 'defer';
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }
  function countdownText(ms) {
    const s = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
  }
  function dateKey(d) {
    const x = d instanceof Date ? d : new Date(typeof d === 'number' ? d : Date.now());
    return x.getFullYear() + '-' + pad2(x.getMonth() + 1) + '-' + pad2(x.getDate());
  }

  function closingSpeech(o) {
    const opt = o || {};
    const st = opt.state;
    const done = opt.done instanceof Set ? opt.done : new Set(opt.done || []);
    const dk = opt.dateKey || dateKey(Date.now());
    const out = [];
    if (!st || st.allDay) return out;
    const add = (event, text) => {
      const key = dk + '|' + event;
      if (!done.has(key)) out.push({ event, key, text });
    };
    if (st.open && st.warn) {
      const n = Math.max(1, Math.ceil(st.msToClose / 60000));
      if (n <= 5) add('five', TEXT.sayFive);
      else add('warn', TEXT.sayWarn(n));
    } else if (!st.open) {
      add('closed', TEXT.sayClosed);
    }
    return out;
  }

  // ---------- 首頁文案 ----------
  const ICON_KEYS = {
    'collection-check-in': 'collection',
    'buyer-reverse-drop-off': 'buyerReverse',
    'drop-off-check-in': 'dropoff',
    'self-drop-off-guide-line': 'selfDropoff',
  };
  function iconKeyFromHref(href) {
    const m = /#icon-([a-z0-9-]+)\s*$/i.exec(String(href || ''));
    return m && ICON_KEYS[m[1]] ? ICON_KEYS[m[1]] : null;
  }
  function clampText(s, max) {
    const str = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
    return Array.from(str).slice(0, max || 60).join('');
  }
  function normalizeHomeTexts(obj) {
    const o = obj && typeof obj === 'object' ? obj : {};
    const card = (c) => ({ name: clampText(c && c.name, 60), describe: clampText(c && c.describe, 60) });
    return {
      title: clampText(o.title, 60),
      notice: clampText(o.notice, 60),
      collection: card(o.collection),
      buyerReverse: card(o.buyerReverse),
      dropoff: card(o.dropoff),
      selfDropoff: card(o.selfDropoff),
    };
  }

  return Object.freeze({
    codeToAction,
    ShadowBuffer,
    needsIdConfirm,
    keyRoute,
    enterGuard,
    parseAmount,
    parseCount,
    partialAllowed,
    confirmSig,
    planQuestions,
    successSentence,
    autoDismissDecision,
    closingDecision,
    closingSpeech,
    countdownText,
    dateKey,
    iconKeyFromHref,
    normalizeHomeTexts,
    clampText,
    TEXT,
  });
});

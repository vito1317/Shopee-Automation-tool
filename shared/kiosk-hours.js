/*
 * shared/kiosk-hours.js — 報到機營業時間的純函式（content script 與 background 共用）
 * 環境：content script（isolated）、background（importScripts）、node（require）。不碰 window／document。
 *
 * ── 公開 API（globalThis.SatKioskHours）───────────────────────────
 * parseHHMM(s) → 分鐘數（0–1439）| null           "HH:MM"，HH 00–23、MM 00–59；其他一律 null
 * formatHHMM(min) → "HH:MM"
 * kioskState(now, openStr, closeStr, warnMin) → {
 *     open:boolean,        現在是否營業中
 *     msToClose:number|null 距離下一次打烊的毫秒數（24 小時營業時為 null）
 *     msToOpen:number|null  距離下一次開店的毫秒數（營業中時為 0；24 小時營業時為 null）
 *     warn:boolean,        營業中而且 0 < msToClose ≤ warnMin 分鐘（warnMin=0 表示不倒數）
 *     allDay:boolean,      open === close，視為 24 小時營業、永遠不打烊
 *     overnight:boolean,   close < open，跨夜營業（例如 07:00–02:00）
 *     openTime, closeTime  實際採用的 "HH:MM"（格式不合法時已換成預設值）
 *     nextOpenAt, nextCloseAt  epoch ms（24 小時營業時為 null）
 *     warnings:string[]    格式不合法時的說明（呼叫端自行決定要不要 console.warn）
 *   }
 *   now 可以是 Date 或 epoch ms；一律用本機時區計算。
 * nextOccurrence(now, hhmm) → epoch ms   下一次（嚴格晚於 now）到達 HH:MM 的時間；格式不合法回 null
 * rangeText(openStr, closeStr) → "11:30–22:30"
 * DEFAULT_OPEN = '11:30'、DEFAULT_CLOSE = '22:30'
 */
(function (root, factory) {
  const api = factory();
  root.SatKioskHours = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_OPEN = '11:30';
  const DEFAULT_CLOSE = '22:30';
  const MIN = 60000;

  function parseHHMM(s) {
    if (typeof s !== 'string') return null;
    const m = /^(\d{2}):(\d{2})$/.exec(s.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const mm = Number(m[2]);
    if (h > 23 || mm > 59) return null;
    return h * 60 + mm;
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }
  function formatHHMM(min) {
    const v = ((Math.floor(Number(min)) % 1440) + 1440) % 1440;
    return pad2(Math.floor(v / 60)) + ':' + pad2(v % 60);
  }

  function toDate(now) {
    if (now instanceof Date) return new Date(now.getTime());
    if (typeof now === 'number' && isFinite(now)) return new Date(now);
    return new Date();
  }

  // 當天（本機時區）的 HH:MM 時刻；用 setHours 讓 DST 也正確
  function atMinutes(base, min) {
    const d = new Date(base.getTime());
    d.setHours(Math.floor(min / 60), min % 60, 0, 0);
    return d.getTime();
  }

  function nextOccurrence(now, hhmm) {
    const min = typeof hhmm === 'number' ? hhmm : parseHHMM(hhmm);
    if (min == null) return null;
    const d = toDate(now);
    let t = atMinutes(d, min);
    if (t <= d.getTime()) {
      const tomorrow = new Date(d.getTime());
      tomorrow.setDate(tomorrow.getDate() + 1);
      t = atMinutes(tomorrow, min);
    }
    return t;
  }

  function kioskState(now, openStr, closeStr, warnMin) {
    const warnings = [];
    let openMin = parseHHMM(openStr);
    let closeMin = parseHHMM(closeStr);
    if (openMin == null) {
      warnings.push('開店時間格式不合法：' + String(openStr) + '，改用 ' + DEFAULT_OPEN);
      openMin = parseHHMM(DEFAULT_OPEN);
    }
    if (closeMin == null) {
      warnings.push('打烊時間格式不合法：' + String(closeStr) + '，改用 ' + DEFAULT_CLOSE);
      closeMin = parseHHMM(DEFAULT_CLOSE);
    }
    let w = Number(warnMin);
    if (!isFinite(w) || w < 0) w = 0;
    const d = toDate(now);
    const t = d.getTime();
    const base = {
      openTime: formatHHMM(openMin),
      closeTime: formatHHMM(closeMin),
      allDay: openMin === closeMin,
      overnight: closeMin < openMin,
      warnings,
    };
    if (base.allDay) {
      return Object.assign(base, { open: true, msToClose: null, msToOpen: null, warn: false, nextOpenAt: null, nextCloseAt: null });
    }
    const nextOpenAt = nextOccurrence(d, openMin);
    const nextCloseAt = nextOccurrence(d, closeMin);
    // 下一個事件是打烊 → 現在營業中；下一個事件是開店 → 現在打烊中（一般與跨夜營業都適用）
    // 剛好等於打烊時刻時，nextOccurrence 會跳到明天，open 由下面的比較決定。
    const todayOpen = atMinutes(d, openMin);
    const todayClose = atMinutes(d, closeMin);
    let open;
    if (!base.overnight) open = t >= todayOpen && t < todayClose;
    else open = t >= todayOpen || t < todayClose;
    const msToClose = nextCloseAt - t;
    const msToOpen = open ? 0 : nextOpenAt - t;
    const warn = open && w > 0 && msToClose > 0 && msToClose <= w * MIN;
    return Object.assign(base, { open, msToClose, msToOpen, warn, nextOpenAt, nextCloseAt });
  }

  function rangeText(openStr, closeStr) {
    const o = parseHHMM(openStr);
    const c = parseHHMM(closeStr);
    return formatHHMM(o == null ? parseHHMM(DEFAULT_OPEN) : o) + '–' + formatHHMM(c == null ? parseHHMM(DEFAULT_CLOSE) : c);
  }

  return Object.freeze({ parseHHMM, formatHHMM, kioskState, nextOccurrence, rangeText, DEFAULT_OPEN, DEFAULT_CLOSE });
});

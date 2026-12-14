/*
 * core/tts-texts.js — 可自訂的播報文字（globalThis.SatTTS）
 * 環境：content script、設定頁、node（require）。
 *
 * 優先順序：這台電腦自訂（chrome.storage.local.ttsTexts）＞ 門市後台（v3，chrome.storage.local.ttsTextsStore）＞ 預設。
 * （放 local 不放 sync：30 句 × 200 字會超過 sync 單項 8KB 的上限）
 * 範本用 {變數}，例如「本店將於 {分鐘} 分鐘後打烊」。空字串＝沒自訂。
 *
 * SatTTS.CATALOG            [{key, group, label, def, vars:[...]}]
 * SatTTS.t(key, vars)       → 實際要唸的句子
 * SatTTS.fill(tpl, vars)    → 把 {變數} 換掉
 * SatTTS.overrides()        → {local, store}
 */
(function (root, factory) {
  const api = factory(root);
  root.SatTTS = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const CATALOG = [
    // ---- 結帳叫號 ----
    { key: 'call.plain', group: '結帳叫號', label: '叫號（不用現金、不用證件）', def: '{頭}，請至櫃台確認您的包裹姓名', vars: ['頭'] },
    { key: 'call.cash', group: '結帳叫號', label: '叫號（要付現金）', def: '{頭}，請至櫃台確認您的包裹姓名並備妥您的現金', vars: ['頭'] },
    { key: 'call.id', group: '結帳叫號', label: '叫號（要看證件）', def: '{頭}，請至櫃台確認您的包裹姓名並備妥您的實體身份證件', vars: ['頭'] },
    { key: 'call.idCash', group: '結帳叫號', label: '叫號（要看證件＋現金）', def: '{頭}，請至櫃台確認您的包裹姓名並備妥您的實體身份證件及現金', vars: ['頭'] },
    { key: 'call.tailRecycle', group: '結帳叫號', label: '叫號句尾：號碼單丟回收盒', def: '號碼單請幫我丟至旁邊的回收盒，謝謝您的配合', vars: [] },
    { key: 'call.tailSign', group: '結帳叫號', label: '叫號句尾：號碼單簽名交給門市', def: '號碼單請簽名後交給門市人員，謝謝您的配合', vars: [] },
    { key: 'checkout.total', group: '結帳叫號', label: '總金額', def: '總金額 {金額} 元', vars: ['金額'] },
    { key: 'checkout.change', group: '結帳叫號', label: '找零', def: '找 {金額} 元', vars: ['金額'] },
    { key: 'checkout.recycle', group: '結帳叫號', label: '號碼單提醒（單獨播）', def: '號碼單請放入回收籃', vars: [] },
    { key: 'checkout.idSign', group: '結帳叫號', label: '證件簽名提醒（單獨播）', def: '請出示證件並簽名', vars: [] },
    // ---- 報到機 ----
    { key: 'kiosk.verifyWithId', group: '報到機', label: '選驗證方式（可用證件）', def: '您有0元包裹，請選擇驗證身分方式。按 1 蝦皮驗證碼，按 2 實體身分證件，按 3 取消取件。', vars: [] },
    { key: 'kiosk.verifyNoId', group: '報到機', label: '選驗證方式（只能驗證碼）', def: '您有0元包裹，請輸入蝦皮驗證碼。按 1 蝦皮驗證碼，按 3 取消取件。', vars: [] },
    { key: 'kiosk.pinChosen', group: '報到機', label: '選了驗證碼', def: '請輸入驗證碼來驗證身份，若無驗證碼請點選右下方按鈕操作', vars: [] },
    { key: 'kiosk.idChosen', group: '報到機', label: '選了實體證件', def: '請到櫃台出示收件人的身分證件', vars: [] },
    { key: 'kiosk.pinWrong', group: '報到機', label: '驗證碼錯誤', def: '驗證碼錯誤，請再輸入一次', vars: [] },
    { key: 'kiosk.pinFailed', group: '報到機', label: '驗證失敗', def: '驗證失敗，請再試一次或洽櫃台', vars: [] },
    { key: 'kiosk.cash', group: '報到機', label: '現金確認（後面會自動加按鍵提示）', def: '請備好足夠現金。總付款金額 {金額} 元，請確認身上現金是否足夠。', vars: ['金額'] },
    { key: 'kiosk.cashNo', group: '報到機', label: '現金不足', def: '請備足您的現金再進行報到', vars: [] },
    { key: 'kiosk.cashPartial', group: '報到機', label: '非全領', def: '請列印後至櫃檯告知要領取的包裹金額', vars: [] },
    { key: 'kiosk.id', group: '報到機', label: '證件確認（後面會自動加按鍵提示）', def: '請備好實體身分證件。請確認是否有攜帶實體證件？', vars: [] },
    { key: 'kiosk.idCash', group: '報到機', label: '證件＋現金確認（後面會自動加按鍵提示）', def: '請備好足夠現金及實體身分證件。請確認是否有攜帶實體證件？', vars: [] },
    { key: 'kiosk.idNo', group: '報到機', label: '沒帶證件', def: '請備足您的證件再進行報到', vars: [] },
    { key: 'kiosk.parcelPlain', group: '報到機', label: '不用付款也不用證件', def: '請確認包裹資訊無誤後在按下列印', vars: [] },
    { key: 'kiosk.closeWarn', group: '報到機', label: '打烊前提醒', def: '本店將於 {分鐘} 分鐘後打烊，請盡快完成報到', vars: ['分鐘'] },
    { key: 'kiosk.closeFive', group: '報到機', label: '打烊前 5 分鐘', def: '本店將於 5 分鐘後打烊', vars: [] },
    { key: 'kiosk.closed', group: '報到機', label: '已打烊', def: '本店已打烊，謝謝光臨', vars: [] },
    // ---- 裝箱 ----
    { key: 'pack.done', group: '裝箱', label: '完成裝箱', def: '完成裝箱，共 {件數} 件', vars: ['件數'] },
    { key: 'pack.naked', group: '裝箱', label: '裸箱完成', def: '裸箱已裝箱完成，共 {件數} 件', vars: ['件數'] },
    { key: 'pack.error', group: '裝箱', label: '刷件失敗', def: '錯誤：{原因}，目前 {件數} 件', vars: ['原因', '件數'] },
  ];
  const BY_KEY = {};
  CATALOG.forEach((c) => { BY_KEY[c.key] = c; });

  const MAX_LEN = 200;
  let local = {};
  let store = {};

  function clean(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    Object.keys(obj).forEach((k) => {
      if (!BY_KEY[k]) return;
      const v = String(obj[k] == null ? '' : obj[k]).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, MAX_LEN);
      if (v) out[k] = v;
    });
    return out;
  }

  function fill(tpl, vars) {
    const v = vars || {};
    return String(tpl).replace(/\{([^{}]{1,10})\}/g, (m, name) => (Object.prototype.hasOwnProperty.call(v, name) ? String(v[name]) : m));
  }

  function template(key) {
    return local[key] || store[key] || (BY_KEY[key] ? BY_KEY[key].def : '');
  }

  function t(key, vars) {
    return fill(template(key), vars);
  }

  // ---- 從 chrome.storage 載入並跟著變動 ----
  try {
    const c = root.chrome;
    if (c && c.storage) {
      if (c.storage.local) {
        c.storage.local.get(['ttsTexts', 'ttsTextsStore'], (d) => {
          local = clean(d && d.ttsTexts);
          store = clean(d && d.ttsTextsStore);
        });
      }
      if (c.storage.onChanged) {
        c.storage.onChanged.addListener((ch, area) => {
          if (area === 'local' && ch.ttsTexts) local = clean(ch.ttsTexts.newValue);
          if (area === 'local' && ch.ttsTextsStore) store = clean(ch.ttsTextsStore.newValue);
        });
      }
    }
  } catch (e) {
    /* 擴充功能重新載入中 */
  }

  return {
    CATALOG,
    MAX_LEN,
    t,
    fill,
    clean,
    template,
    overrides: () => ({ local: Object.assign({}, local), store: Object.assign({}, store) }),
  };
});

/*
 * core/settings.js — 設定表（唯一的預設值來源）與讀寫工具
 * 環境：content script（isolated）、popup、options、background（importScripts）、node（require）。
 * 不碰 window／document。
 *
 * ── 公開 API（其他單元只能用這些）────────────────────────────────
 * globalThis.SAT_SETTINGS : { [key]: Meta }   設定表本體（凍結）
 *   Meta = { type:'bool'|'int'|'number'|'time'|'text'|'select'|'json',
 *            default, storage:'sync'|'local', group, parent, min?, max?, step?, options?,
 *            resetAtMidnight:boolean, popup:{card, order, advanced?, hidden?, readonly?, options?, header?, kioskChild?},
 *            label_zh, unit }
 * globalThis.SatSettings :
 *   defaults() → object                       全部 key 的預設值（深拷貝）
 *   keys(storage?) → string[]                 全部 key，或只列 'sync'／'local' 的
 *   meta(key) → Meta|undefined
 *   load() → Promise<object>                  {...defaults, ...sync, ...local}（值會經過 clamp；local 只讀 storage:'local' 的 key）
 *                                             同時套用 migrate()，並把 patch 寫回 storage（冪等）
 *   current() → object|null                   最近一次 load／onChange 後的快照（凍結）；尚未 load 時為 null
 *   set(key, value) → Promise<{ok, key, value, error?}>   驗證＋clamp 後寫到對應 storage；未知 key 回 ok:false
 *   setMany(obj) → Promise<{ok, values, errors}>
 *   clamp(key, v) → 合法值                    型別轉換；int/number 依 min/max/step；time 要 HH:MM；select 要在 options；不合法回 default
 *   validate(key, v) → {ok, value, error?}    跟 clamp 相同，但會回報是否被修正
 *   onChange(fn) → unsubscribe                fn(changes, snapshot)；changes = {key:{oldValue,newValue}}（newValue 已 clamp）
 *   midnightKeys() → string[]                 resetAtMidnight===true 的 key（＝舊 FEATURE_KEYS ＋ featureMultiStoreDashboard）
 *   migrate(rawSyncData) → patch object       只有一條規則：checkoutMode（見下方）；已遷移過回 {}
 *   isOn(s, key) → boolean                    開關判斷：
 *                                               一般功能：s.masterEnabled && !s.kioskModeEnabled && 整條 parent 鏈都是 true
 *                                               報到機功能（group:'kiosk'）：s.kioskModeEnabled && 整條 parent 鏈都是 true（不看 master）
 *   ancestors(key) → string[]                 parent 鏈（由近到遠）
 */
(function (root, factory) {
  const api = factory(root);
  root.SAT_SETTINGS = api.SAT_SETTINGS;
  root.SatSettings = api.SatSettings;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  // 內容就是 FINAL.md §2.3 的表（FINAL.json settings），
  // 另外加上 v6.35–v6.37 新增的三個播報子項（預設開，不在午夜重設）。
  const TABLE = {
    masterEnabled: {"type": "bool", "default": false, "storage": "sync", "group": null, "parent": null, "resetAtMidnight": true, "popup": {"card": "header", "order": 10, "header": true}, "label_zh": "總開關", "unit": "existing"},
    kioskModeEnabled: {"type": "bool", "default": false, "storage": "sync", "group": null, "parent": null, "resetAtMidnight": false, "popup": {"card": "header", "order": 20, "header": true}, "label_zh": "報到機/寄件機模式", "unit": "existing"},
    featureQueueingEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": null, "resetAtMidnight": true, "popup": {"card": "automation", "order": 10}, "label_zh": "自動叫號", "unit": "existing"},
    featureQueueingAction: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": "featureQueueingEnabled", "resetAtMidnight": true, "popup": {"card": "automation", "order": 20}, "label_zh": "自動點擊（關＝只移焦點）", "unit": "existing"},
    featureCheckoutEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": null, "resetAtMidnight": true, "popup": {"card": "automation", "order": 30}, "label_zh": "自動下一步", "unit": "existing"},
    featureCheckoutAction: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": "featureCheckoutEnabled", "resetAtMidnight": true, "popup": {"card": "automation", "order": 40, "hidden": true}, "label_zh": "（舊）自動點擊，只用於遷移到 checkoutMode", "unit": "existing"},
    featureTTSEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": null, "resetAtMidnight": true, "popup": {"card": "assistance", "order": 10}, "label_zh": "自動播報", "unit": "existing"},
    featureTTSLocationEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "resetAtMidnight": true, "popup": {"card": "assistance", "order": 20}, "label_zh": "播報櫃位", "unit": "existing"},
    featureTTSAmountEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "resetAtMidnight": true, "popup": {"card": "assistance", "order": 30}, "label_zh": "播報金額", "unit": "existing"},
    featureTTSAppearanceEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "resetAtMidnight": true, "popup": {"card": "assistance", "order": 40}, "label_zh": "播報包裹外觀", "unit": "existing"},
    featureTTSCabinetCountEnabled: {"type": "bool", "default": true, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "resetAtMidnight": false, "popup": {"card": "assistance", "order": 50}, "label_zh": "櫃位件數（例：櫃位 B3 兩件）", "unit": "existing"},
    featureTTSRecycleSlipEnabled: {"type": "bool", "default": true, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "resetAtMidnight": false, "popup": {"card": "assistance", "order": 60}, "label_zh": "提醒號碼單放入回收籃", "unit": "existing"},
    featureTTSIdSignEnabled: {"type": "bool", "default": true, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "resetAtMidnight": false, "popup": {"card": "assistance", "order": 70}, "label_zh": "需驗證時提醒出示證件並簽名", "unit": "existing"},
    featureNextDayEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": null, "resetAtMidnight": true, "popup": {"card": "packing", "order": 10}, "label_zh": "自動完成隔日", "unit": "existing"},
    featureNextDayAutoStartEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": true, "popup": {"card": "packing", "order": 20}, "label_zh": "自動開始下一筆（NDD＋FBS）", "unit": "existing"},
    featureOneItemPerBoxEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": true, "popup": {"card": "packing", "order": 30}, "label_zh": "一件一箱（manual 模式的裸箱狀態）", "unit": "existing"},
    featureNextDayAutoScanEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": null, "resetAtMidnight": true, "popup": {"card": "packing", "order": 40}, "label_zh": "裝箱時自動刷取隔日寄件", "unit": "existing"},
    featureNextDayNDDModeEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayAutoScanEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 50}, "label_zh": "NDD 模式", "unit": "existing"},
    featureToAutoScanEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": null, "resetAtMidnight": true, "popup": {"card": "packing", "order": 60}, "label_zh": "TO 單列印時自動刷取", "unit": "existing"},
    featureFileScanEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": null, "resetAtMidnight": true, "popup": {"card": "assistance", "order": 80}, "label_zh": "自動刷入電子檔", "unit": "existing"},
    featureReceiptBatchEnabled: {"type": "bool", "default": true, "storage": "sync", "group": "assistance", "parent": null, "resetAtMidnight": false, "popup": {"card": "assistance", "order": 90}, "label_zh": "賣家寄件收據批次列印", "unit": "existing"},
    ttsRate: {"type": "number", "default": 0.9, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "min": 0.7, "max": 1.3, "step": 0.1, "resetAtMidnight": false, "popup": {"card": "assistance", "order": 100, "advanced": true}, "label_zh": "語音速度", "unit": "U1-core"},
    featurePackPauseTTS: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": null, "resetAtMidnight": false, "popup": {"card": "packing", "order": 70}, "label_zh": "裝箱停頓播報", "unit": "U2-packing"},
    packPauseSec: {"type": "int", "default": 3, "storage": "sync", "group": "packing", "parent": "featurePackPauseTTS", "min": 2, "max": 10, "resetAtMidnight": false, "popup": {"card": "packing", "order": 80}, "label_zh": "停頓幾秒後播報", "unit": "U2-packing"},
    featurePackPauseNddPending: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": "featurePackPauseTTS", "resetAtMidnight": false, "popup": {"card": "packing", "order": 90}, "label_zh": "一併播報隔日（或店到宅）待裝件數", "unit": "U2-packing"},
    packPauseSayDest: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featurePackPauseTTS", "resetAtMidnight": false, "popup": {"card": "packing", "order": 100}, "label_zh": "每箱第一次播報加唸目的地", "unit": "U2-packing"},
    featurePackFailureTTS: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": "featurePackPauseTTS", "resetAtMidnight": false, "popup": {"card": "packing", "order": 110}, "label_zh": "刷件失敗立即播報原因", "unit": "U2-packing"},
    featurePackPauseBoxTo: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": "featurePackPauseTTS", "resetAtMidnight": false, "popup": {"card": "packing", "order": 120}, "label_zh": "標準配送 Scan TO 頁也播報", "unit": "U2-packing"},
    featurePackPauseFbs: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": "featurePackPauseTTS", "resetAtMidnight": false, "popup": {"card": "packing", "order": 130}, "label_zh": "FBS 裝箱也播報", "unit": "U2-packing"},
    nddPendingRefreshSec: {"type": "int", "default": 60, "storage": "sync", "group": "packing", "parent": "featurePackPauseTTS", "min": 30, "max": 600, "resetAtMidnight": false, "popup": {"card": "packing", "order": 140, "advanced": true}, "label_zh": "主動查詢待裝件數的最短間隔（秒）", "unit": "U2-packing"},
    nextDayPackMode: {"type": "select", "default": "box9999", "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "options": ["box9999", "smart", "manual"], "resetAtMidnight": false, "popup": {"card": "packing", "order": 150}, "label_zh": "裝箱模式", "unit": "U2-packing"},
    nextDayPackLegacyFocus: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 160}, "label_zh": "點 RFID 欄即裸箱完成（舊行為，只在 box9999）", "unit": "U2-packing"},
    featureNakedBoxAutoProceed: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 170}, "label_zh": "刷裸箱碼自動選「不綁定」", "unit": "U2-packing"},
    nextDayManualCompleteAutoProceed: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 180}, "label_zh": "手動按完成且 RFID 空白時也自動 Proceed（舊行為，只在 box9999）", "unit": "U2-packing"},
    nakedBoxPattern: {"type": "text", "default": "^BOX9{6,}$", "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 190, "advanced": true}, "label_zh": "裸箱碼樣式（regex，不分大小寫）", "unit": "U2-packing"},
    rfidPattern: {"type": "text", "default": "^BOX[0-9A-Z]{6,}$", "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 200, "advanced": true}, "label_zh": "物流箱 RFID 樣式（regex，先排除裸箱碼）", "unit": "U2-packing"},
    featureNextDayAutoPackType: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 210}, "label_zh": "自動切換包裝類型", "unit": "U2-packing"},
    nextDayAutoPackId: {"type": "int", "default": 0, "storage": "sync", "group": "packing", "parent": "featureNextDayAutoPackType", "min": 0, "max": 999999, "resetAtMidnight": false, "popup": {"card": "packing", "order": 220, "hidden": true}, "label_zh": "NDD 指定包裝 id（在頁面上設定）", "unit": "U2-packing"},
    nextDayAutoPackName: {"type": "text", "default": "", "storage": "sync", "group": "packing", "parent": "featureNextDayAutoPackType", "resetAtMidnight": false, "popup": {"card": "packing", "order": 230, "readonly": true}, "label_zh": "NDD 指定包裝名稱（popup 只顯示）", "unit": "U2-packing"},
    fbsAutoPackId: {"type": "int", "default": 0, "storage": "sync", "group": "packing", "parent": "featureNextDayAutoPackType", "min": 0, "max": 999999, "resetAtMidnight": false, "popup": {"card": "packing", "order": 240, "hidden": true}, "label_zh": "FBS 指定包裝 id（在頁面上設定）", "unit": "U2-packing"},
    fbsAutoPackName: {"type": "text", "default": "", "storage": "sync", "group": "packing", "parent": "featureNextDayAutoPackType", "resetAtMidnight": false, "popup": {"card": "packing", "order": 250, "readonly": true}, "label_zh": "FBS 指定包裝名稱（popup 只顯示）", "unit": "U2-packing"},
    featureNextDayScanToStart: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 260}, "label_zh": "列表頁掃描即開始裝箱", "unit": "U2-packing"},
    nextDayScanToStartCarry: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayScanToStart", "resetAtMidnight": false, "popup": {"card": "packing", "order": 270}, "label_zh": "開箱的那一刷帶入新箱包裹欄", "unit": "U2-packing"},
    featureNddReminderEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": null, "resetAtMidnight": false, "popup": {"card": "packing", "order": 280}, "label_zh": "NDD／店到宅未打包提醒", "unit": "U2-packing"},
    nddReminderStart: {"type": "time", "default": "18:55", "storage": "sync", "group": "packing", "parent": "featureNddReminderEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 290}, "label_zh": "開始顯示", "unit": "U2-packing"},
    nddCutoffTime: {"type": "time", "default": "19:00", "storage": "sync", "group": "packing", "parent": "featureNddReminderEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 300}, "label_zh": "截止（只算這時間前進店的件）", "unit": "U2-packing"},
    nddReminderEnd: {"type": "time", "default": "21:00", "storage": "sync", "group": "packing", "parent": "featureNddReminderEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 310}, "label_zh": "結束顯示", "unit": "U2-packing"},
    nddReminderBellTimes: {"type": "text", "default": "19:15,19:45", "storage": "sync", "group": "packing", "parent": "featureNddReminderEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 320}, "label_zh": "響鈴時間（逗號分隔 HH:MM）", "unit": "U2-packing"},
    featureNddReminderHd: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": "featureNddReminderEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 330}, "label_zh": "也算店到宅", "unit": "U2-packing"},
    nddReminderPollSec: {"type": "int", "default": 300, "storage": "sync", "group": "packing", "parent": "featureNddReminderEnabled", "min": 120, "max": 1800, "resetAtMidnight": false, "popup": {"card": "packing", "order": 340, "advanced": true}, "label_zh": "輪詢間隔（秒）", "unit": "U2-packing"},
    nddExcludeList: {"type": "json", "default": [], "storage": "local", "group": "packing", "parent": "featureNddReminderEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 350, "options": true, "hidden": true}, "label_zh": "本機排除清單（隔天自動清空，在橫幅或 options 頁管理）", "unit": "U2-packing"},
    featureTOCreateEnterSubmit: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": null, "resetAtMidnight": false, "popup": {"card": "packing", "order": 360}, "label_zh": "建立 TO 對話框按 Enter 送出", "unit": "U2-packing"},
    toCreateEnterMaxCount: {"type": "int", "default": 5, "storage": "sync", "group": "packing", "parent": "featureTOCreateEnterSubmit", "min": 1, "max": 50, "resetAtMidnight": false, "popup": {"card": "packing", "order": 370}, "label_zh": "Enter 送出的張數上限", "unit": "U2-packing"},
    featureQueueingAfterCheckoutOnly: {"type": "bool", "default": true, "storage": "sync", "group": "automation", "parent": "featureQueueingEnabled", "resetAtMidnight": false, "popup": {"card": "automation", "order": 50}, "label_zh": "只在結帳完成後叫號", "unit": "U3-checkout"},
    queueingWindowSec: {"type": "int", "default": 10, "storage": "sync", "group": "automation", "parent": "featureQueueingAfterCheckoutOnly", "min": 5, "max": 60, "resetAtMidnight": false, "popup": {"card": "automation", "order": 60}, "label_zh": "叫號時間窗（秒）", "unit": "U3-checkout"},
    featureQueueingCancelHelper: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": null, "resetAtMidnight": false, "popup": {"card": "automation", "order": 70}, "label_zh": "取消報到小幫手", "unit": "U3-checkout"},
    queueingRecallAfterCancel: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": "featureQueueingCancelHelper", "resetAtMidnight": false, "popup": {"card": "automation", "order": 80}, "label_zh": "取消後接著自動叫號", "unit": "U3-checkout"},
    checkoutMode: {"type": "select", "default": "focus", "storage": "sync", "group": "automation", "parent": "featureCheckoutEnabled", "options": ["immediate", "countdown", "focus"], "resetAtMidnight": false, "popup": {"card": "automation", "order": 90}, "label_zh": "模式（立即／倒數／只聚焦；舊設定會遷移）", "unit": "U3-checkout"},
    checkoutCountdownSec: {"type": "int", "default": 20, "storage": "sync", "group": "automation", "parent": "featureCheckoutEnabled", "min": 20, "max": 60, "resetAtMidnight": false, "popup": {"card": "automation", "order": 100}, "label_zh": "倒數秒數（只在倒數模式）", "unit": "U3-checkout"},
    checkoutModeMigrated: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": null, "resetAtMidnight": false, "popup": {"card": "automation", "order": 110, "hidden": true}, "label_zh": "（內部）已遷移", "unit": "U3-checkout"},
    featureCheckoutHotkeys: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": null, "resetAtMidnight": false, "popup": {"card": "automation", "order": 120}, "label_zh": "數字鍵盤快捷鍵＋清除全部", "unit": "U3-checkout"},
    featureCheckoutImeWarn: {"type": "bool", "default": false, "storage": "sync", "group": "automation", "parent": null, "resetAtMidnight": false, "popup": {"card": "automation", "order": 130}, "label_zh": "中文輸入法警告", "unit": "U3-checkout"},
    featureTTSCallScriptEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": "featureTTSEnabled", "resetAtMidnight": false, "popup": {"card": "assistance", "order": 110}, "label_zh": "播報句（報到號＋末三碼＋提示）", "unit": "U3-checkout"},
    featureCheckoutLargeFont: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": null, "resetAtMidnight": false, "popup": {"card": "assistance", "order": 120}, "label_zh": "結帳畫面放大＋電話只顯示末三碼", "unit": "U3-checkout"},
    featureQueueLast3: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": null, "resetAtMidnight": false, "popup": {"card": "assistance", "order": 130}, "label_zh": "佇列末三碼放大", "unit": "U3-checkout"},
    featurePackageAgeEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": null, "resetAtMidnight": false, "popup": {"card": "assistance", "order": 140}, "label_zh": "包裹日期", "unit": "U3-checkout"},
    featureCheckoutReceipt: {"type": "bool", "default": false, "storage": "sync", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 10}, "label_zh": "收據快捷列印（結帳詳細頁）", "unit": "U3-checkout"},
    featurePrintListsEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 20}, "label_zh": "清單列印", "unit": "U4-lists"},
    featurePrintPageList: {"type": "bool", "default": true, "storage": "sync", "group": "printing", "parent": "featurePrintListsEnabled", "resetAtMidnight": false, "popup": {"card": "printing", "order": 30}, "label_zh": "取件查詢：列印本頁清單", "unit": "U4-lists"},
    featurePrintOverdueList: {"type": "bool", "default": true, "storage": "sync", "group": "printing", "parent": "featurePrintListsEnabled", "resetAtMidnight": false, "popup": {"card": "printing", "order": 40}, "label_zh": "逾期清單", "unit": "U4-lists"},
    overdueWindowDays: {"type": "int", "default": 90, "storage": "sync", "group": "printing", "parent": "featurePrintOverdueList", "min": 30, "max": 365, "resetAtMidnight": false, "popup": {"card": "printing", "order": 50, "advanced": true}, "label_zh": "逾期查詢回溯天數", "unit": "U4-lists"},
    featurePrintCabinetList: {"type": "bool", "default": true, "storage": "sync", "group": "printing", "parent": "featurePrintListsEnabled", "resetAtMidnight": false, "popup": {"card": "printing", "order": 60}, "label_zh": "單櫃清單／全部櫃位清單", "unit": "U4-lists"},
    featureMissedScanCheck: {"type": "bool", "default": true, "storage": "sync", "group": "printing", "parent": "featurePrintListsEnabled", "resetAtMidnight": false, "popup": {"card": "printing", "order": 70}, "label_zh": "漏刷檢查", "unit": "U4-lists"},
    missedScanWeekday: {"type": "select", "default": 2, "storage": "sync", "group": "printing", "parent": "featureMissedScanCheck", "options": [0, 1, 2, 3, 4, 5, 6], "resetAtMidnight": false, "popup": {"card": "printing", "order": 80}, "label_zh": "盤點日（0＝日…6＝六）", "unit": "U4-lists"},
    featureSubAreaLabels: {"type": "bool", "default": true, "storage": "sync", "group": "printing", "parent": "featurePrintListsEnabled", "resetAtMidnight": false, "popup": {"card": "printing", "order": 90}, "label_zh": "子儲位 100mm 貼紙", "unit": "U4-lists"},
    printMethod: {"type": "select", "default": "auto", "storage": "local", "group": "printing", "parent": null, "options": ["auto", "turtle", "browser"], "resetAtMidnight": false, "popup": {"card": "printing", "order": 100, "hidden": true}, "label_zh": "列印方式（在列印對話框設定）", "unit": "U1-core"},
    printHtmlProbe: {"type": "json", "default": {"list53": {"status": "unknown", "ts": 0}, "label100": {"status": "unknown", "ts": 0}}, "storage": "local", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 110, "hidden": true}, "label_zh": "html_str 探測結果（分版面）", "unit": "U1-core"},
    printListDevice: {"type": "text", "default": "", "storage": "local", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 120, "hidden": true}, "label_zh": "53mm 清單印表機", "unit": "U1-core"},
    printLabelDevice: {"type": "text", "default": "", "storage": "local", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 130, "hidden": true}, "label_zh": "100mm 貼紙印表機", "unit": "U1-core"},
    featurePointOverviewCard: {"type": "bool", "default": false, "storage": "sync", "group": "insight", "parent": null, "resetAtMidnight": false, "popup": {"card": "insight", "order": 10}, "label_zh": "盤點資訊卡", "unit": "U4-lists"},
    featureTableSort: {"type": "bool", "default": false, "storage": "sync", "group": "insight", "parent": null, "resetAtMidnight": false, "popup": {"card": "insight", "order": 20}, "label_zh": "取件查詢表頭排序", "unit": "U4-lists"},
    kioskKeyboardBridge: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 10, "kioskChild": true}, "label_zh": "實體鍵盤對應螢幕鍵盤", "unit": "U5-kiosk"},
    kioskAutoDismissTimeout: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskKeyboardBridge", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 20, "kioskChild": true}, "label_zh": "打字中自動按掉逾時框（最多 2 次）", "unit": "U5-kiosk"},
    kioskActivityGraceSec: {"type": "int", "default": 15, "storage": "sync", "group": "kiosk", "parent": "kioskKeyboardBridge", "min": 5, "max": 30, "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 30, "advanced": true, "kioskChild": true}, "label_zh": "活動寬限秒數", "unit": "U5-kiosk"},
    kioskPhone09Guard: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 40, "kioskChild": true}, "label_zh": "重打 09 詢問", "unit": "U5-kiosk"},
    kioskVerifyChooser: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 50, "kioskChild": true}, "label_zh": "驗證方式三選一", "unit": "U5-kiosk"},
    kioskCashConfirm: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 60, "kioskChild": true}, "label_zh": "取號前確認現金／證件", "unit": "U5-kiosk"},
    kioskConfirmTimeoutSec: {"type": "int", "default": 20, "storage": "sync", "group": "kiosk", "parent": "kioskCashConfirm", "min": 10, "max": 35, "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 70, "advanced": true, "kioskChild": true}, "label_zh": "確認框逾時（秒，逾時＝取消）", "unit": "U5-kiosk"},
    kioskClosingNotice: {"type": "bool", "default": true, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 80, "kioskChild": true}, "label_zh": "營業時間／打烊倒數／打烊遮罩", "unit": "U5-kiosk"},
    kioskOpenTime: {"type": "time", "default": "11:30", "storage": "sync", "group": "kiosk", "parent": "kioskClosingNotice", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 90, "kioskChild": true}, "label_zh": "開店時間", "unit": "U5-kiosk"},
    kioskCloseTime: {"type": "time", "default": "22:30", "storage": "sync", "group": "kiosk", "parent": "kioskClosingNotice", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 100, "kioskChild": true}, "label_zh": "打烊時間", "unit": "U5-kiosk"},
    kioskClosingWarnMin: {"type": "int", "default": 30, "storage": "sync", "group": "kiosk", "parent": "kioskClosingNotice", "min": 0, "max": 120, "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 110, "kioskChild": true}, "label_zh": "打烊前幾分鐘倒數（0＝不倒數）", "unit": "U5-kiosk"},
    kioskClosedText: {"type": "text", "default": "已打烊，謝謝光臨", "storage": "sync", "group": "kiosk", "parent": "kioskClosingNotice", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 120, "kioskChild": true}, "label_zh": "打烊遮罩文字（最多 40 字）", "unit": "U5-kiosk"},
    kioskOverlayScope: {"type": "select", "default": "all", "storage": "sync", "group": "kiosk", "parent": "kioskClosingNotice", "options": ["all", "kiosk"], "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 130, "kioskChild": true}, "label_zh": "遮罩範圍（all＝所有 SPX 分頁，維持現狀；kiosk＝只遮報到機頁）", "unit": "U5-kiosk"},
    kioskOverrideUntil: {"type": "int", "default": 0, "storage": "local", "group": "kiosk", "parent": "kioskClosingNotice", "min": 0, "max": 8640000000000000, "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 140, "hidden": true, "kioskChild": true}, "label_zh": "暫停打烊畫面到（epoch ms，由按鈕寫入）", "unit": "U5-kiosk"},
    kioskHomeTextsEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 150, "kioskChild": true}, "label_zh": "首頁文案自訂", "unit": "U5-kiosk"},
    kioskHomeTexts: {"type": "json", "default": {}, "storage": "sync", "group": "kiosk", "parent": "kioskHomeTextsEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 160, "options": true, "hidden": true, "kioskChild": true}, "label_zh": "首頁文案內容（options 頁編輯，每欄最多 60 字）", "unit": "U5-kiosk"},
    kioskTTSEnabled: {"type": "bool", "default": true, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 170, "kioskChild": true}, "label_zh": "報到機語音", "unit": "U5-kiosk"},
    kioskTTSRate: {"type": "number", "default": 1, "storage": "sync", "group": "kiosk", "parent": "kioskTTSEnabled", "min": 0.7, "max": 1.3, "step": 0.1, "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 180, "advanced": true, "kioskChild": true}, "label_zh": "報到機語速", "unit": "U5-kiosk"},
    featureShiftDepositSlip: {"type": "bool", "default": false, "storage": "sync", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 140}, "label_zh": "投庫單", "unit": "U6-optional"},
    depositSlipShifts: {"type": "text", "default": "早班,午班,晚班", "storage": "sync", "group": "printing", "parent": "featureShiftDepositSlip", "resetAtMidnight": false, "popup": {"card": "printing", "order": 150}, "label_zh": "班別清單", "unit": "U6-optional"},
    depositSlipCopies: {"type": "int", "default": 1, "storage": "sync", "group": "printing", "parent": "featureShiftDepositSlip", "min": 1, "max": 3, "resetAtMidnight": false, "popup": {"card": "printing", "order": 160}, "label_zh": "份數", "unit": "U6-optional"},
    depositSlipDevice: {"type": "text", "default": "", "storage": "local", "group": "printing", "parent": "featureShiftDepositSlip", "resetAtMidnight": false, "popup": {"card": "printing", "order": 170, "hidden": true}, "label_zh": "投庫單印表機（本機）", "unit": "U6-optional"},
    depositSlipTemplate: {"type": "json", "default": null, "storage": "local", "group": "printing", "parent": "featureShiftDepositSlip", "resetAtMidnight": false, "popup": {"card": "printing", "order": 180, "options": true, "hidden": true}, "label_zh": "投庫單版型（null＝內建暫定版型；options 頁編輯）", "unit": "U6-optional"},
    featurePrinterMapping: {"type": "bool", "default": false, "storage": "sync", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 190}, "label_zh": "印表機對應精靈", "unit": "U6-optional"},
    printerMappingPreset: {"type": "json", "default": {}, "storage": "local", "group": "printing", "parent": "featurePrinterMapping", "resetAtMidnight": false, "popup": {"card": "printing", "order": 200, "hidden": true}, "label_zh": "這台電腦上次的對應選擇", "unit": "U6-optional"},
    printerMappingRoles: {"type": "json", "default": {"label": "", "receipt": "", "a4": ""}, "storage": "local", "group": "printing", "parent": "featurePrinterMapping", "resetAtMidnight": false, "popup": {"card": "printing", "order": 210, "hidden": true}, "label_zh": "三個角色對應的印表機", "unit": "U6-optional"},
    featureMultiStoreDashboard: {"type": "bool", "default": false, "storage": "sync", "group": "insight", "parent": null, "resetAtMidnight": true, "popup": {"card": "insight", "order": 30}, "label_zh": "多店面板（實驗性）", "unit": "U6-optional"},
    multiStoreDelaySec: {"type": "int", "default": 3, "storage": "sync", "group": "insight", "parent": "featureMultiStoreDashboard", "min": 2, "max": 30, "resetAtMidnight": false, "popup": {"card": "insight", "order": 40}, "label_zh": "店與店間隔（秒）", "unit": "U6-optional"},
    multiStoreMaxStores: {"type": "int", "default": 20, "storage": "sync", "group": "insight", "parent": "featureMultiStoreDashboard", "min": 2, "max": 50, "resetAtMidnight": false, "popup": {"card": "insight", "order": 50}, "label_zh": "最多幾間店", "unit": "U6-optional"},
    multiStoreRequestTimeoutSec: {"type": "int", "default": 15, "storage": "sync", "group": "insight", "parent": "featureMultiStoreDashboard", "min": 5, "max": 60, "resetAtMidnight": false, "popup": {"card": "insight", "order": 60}, "label_zh": "單一請求逾時（秒）", "unit": "U6-optional"},
    multiStoreMetrics: {"type": "json", "default": ["nddPending", "hdPending", "shiftAmount"], "storage": "local", "group": "insight", "parent": "featureMultiStoreDashboard", "resetAtMidnight": false, "popup": {"card": "insight", "order": 70, "options": true, "hidden": true}, "label_zh": "要查的指標", "unit": "U6-optional"},
    // v6.37–v6.42 新增（v3 連線相關），popup 照設定表產生
    featurePdaRelayEnabled: {"type": "bool", "default": true, "storage": "sync", "group": "assistance", "parent": null, "resetAtMidnight": false, "popup": {"card": "assistance", "order": 150}, "label_zh": "PDA 刷取／報到同步（需 v3 連線）", "unit": "v6.37"},
    featurePdaRelayItemsEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "assistance", "parent": "featurePdaRelayEnabled", "resetAtMidnight": false, "popup": {"card": "assistance", "order": 160}, "label_zh": "蝦皮特選：把畫面上的商品名稱顯示在 PDA", "unit": "v6.37"},
    featureBgPrintEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "printing", "parent": null, "resetAtMidnight": false, "popup": {"card": "printing", "order": 200}, "label_zh": "背景列印站（不用開列印站網頁，需 v3 連線＋Turtle；印表機在 v3「列印站」頁面設定）", "unit": "v6.38"},
    featureCheckinSelectEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 500, "kioskChild": true}, "label_zh": "讓客人勾選這次要拿哪幾件", "unit": "v6.39"},
    checkinSelectSkipSingle: {"type": "bool", "default": false, "storage": "sync", "group": "kiosk", "parent": "kioskModeEnabled", "resetAtMidnight": false, "popup": {"card": "kiosk", "order": 501, "kioskChild": true}, "label_zh": "勾選畫面：只有 1 件包裹時不顯示勾選畫面", "unit": "v6.44.8"},
    featureHeaderPackCount: {"type": "bool", "default": true, "storage": "sync", "group": "packing", "parent": null, "resetAtMidnight": false, "popup": {"card": "packing", "order": 90}, "label_zh": "頁首顯示 NDD／FBS 還有幾個要包", "unit": "v6.45"},
    packScanBoxEnabled: {"type": "bool", "default": false, "storage": "sync", "group": "packing", "parent": "featureNextDayEnabled", "resetAtMidnight": false, "popup": {"card": "packing", "order": 155}, "label_zh": "「掃碼偵測」輸入框（包裹與物流箱 RFID 同一格刷）", "unit": "U2-packing"},
  };

  const TYPES = ['bool', 'int', 'number', 'time', 'text', 'select', 'json'];
  const TIME_RE = /^\d{2}:\d{2}$/;

  function deepClone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }
  function deepFreeze(o) {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) {
      Object.freeze(o);
      Object.keys(o).forEach((k) => deepFreeze(o[k]));
    }
    return o;
  }

  Object.keys(TABLE).forEach((k) => {
    if (!TYPES.includes(TABLE[k].type)) throw new Error('SatSettings: 不支援的型別 ' + k);
  });
  const SAT_SETTINGS = deepFreeze(TABLE);
  const ALL_KEYS = Object.keys(SAT_SETTINGS);

  function meta(key) {
    return Object.prototype.hasOwnProperty.call(SAT_SETTINGS, key) ? SAT_SETTINGS[key] : undefined;
  }
  function keys(storage) {
    return storage ? ALL_KEYS.filter((k) => SAT_SETTINGS[k].storage === storage) : ALL_KEYS.slice();
  }
  function defaults() {
    const out = {};
    ALL_KEYS.forEach((k) => (out[k] = deepClone(SAT_SETTINGS[k].default)));
    return out;
  }

  function roundStep(n, m) {
    if (typeof m.step === 'number' && m.step > 0) {
      const base = typeof m.min === 'number' ? m.min : 0;
      n = base + Math.round((n - base) / m.step) * m.step;
      // 避免 0.1 這類浮點誤差（0.9000000001）
      const decimals = (String(m.step).split('.')[1] || '').length;
      n = Number(n.toFixed(decimals));
    }
    return n;
  }

  /** 回傳 {ok, value, error?}；ok=false 表示原值不合法、value 是修正後（或預設）值 */
  function validate(key, v) {
    const m = meta(key);
    if (!m) return { ok: false, value: undefined, error: 'unknown-key' };
    const def = deepClone(m.default);
    switch (m.type) {
      case 'bool': {
        if (typeof v === 'boolean') return { ok: true, value: v };
        if (v === 'true' || v === 1) return { ok: false, value: true, error: 'coerced' };
        if (v === 'false' || v === 0) return { ok: false, value: false, error: 'coerced' };
        return { ok: false, value: def, error: 'type' };
      }
      case 'int':
      case 'number': {
        let n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
        if (!Number.isFinite(n)) return { ok: false, value: def, error: 'type' };
        const orig = n;
        if (m.type === 'int') n = Math.round(n);
        else n = roundStep(n, m);
        if (typeof m.min === 'number' && n < m.min) n = m.min;
        if (typeof m.max === 'number' && n > m.max) n = m.max;
        return n === orig && typeof v === 'number' ? { ok: true, value: n } : { ok: false, value: n, error: 'clamped' };
      }
      case 'time': {
        if (typeof v === 'string' && TIME_RE.test(v)) {
          const [h, mi] = v.split(':').map(Number);
          if (h <= 23 && mi <= 59) return { ok: true, value: v };
        }
        return { ok: false, value: def, error: 'time' };
      }
      case 'text': {
        if (typeof v === 'string') return { ok: true, value: v };
        if (v === null || v === undefined) return { ok: false, value: def, error: 'type' };
        return { ok: false, value: String(v), error: 'coerced' };
      }
      case 'select': {
        const opts = m.options || [];
        if (opts.includes(v)) return { ok: true, value: v };
        // 數字選項（例如星期）允許字串 '2'，反之亦然
        const hit = opts.find((o) => String(o) === String(v));
        if (hit !== undefined) return { ok: false, value: hit, error: 'coerced' };
        return { ok: false, value: def, error: 'option' };
      }
      case 'json': {
        let val = v;
        if (typeof v === 'string') {
          try {
            val = JSON.parse(v);
          } catch (_) {
            return { ok: false, value: def, error: 'json' };
          }
        }
        if (val === undefined) return { ok: false, value: def, error: 'json' };
        // 預設是陣列／物件時，型態要一致（null 預設則允許任何 JSON 值）
        if (Array.isArray(m.default) && !Array.isArray(val)) return { ok: false, value: def, error: 'json-shape' };
        if (m.default && typeof m.default === 'object' && !Array.isArray(m.default) && (typeof val !== 'object' || val === null || Array.isArray(val)))
          return { ok: false, value: def, error: 'json-shape' };
        try {
          return { ok: typeof v !== 'string', value: JSON.parse(JSON.stringify(val)) };
        } catch (_) {
          return { ok: false, value: def, error: 'json' };
        }
      }
    }
    return { ok: false, value: def, error: 'type' };
  }

  function clamp(key, v) {
    return validate(key, v).value;
  }

  function midnightKeys() {
    return ALL_KEYS.filter((k) => SAT_SETTINGS[k].resetAtMidnight === true);
  }

  /** 只有一條規則：舊的 featureCheckoutAction===true → checkoutMode='immediate'，否則 'focus'；同時寫 checkoutModeMigrated=true */
  function migrate(data) {
    data = data || {};
    if (data.checkoutModeMigrated === true) return {};
    return { checkoutMode: data.featureCheckoutAction === true ? 'immediate' : 'focus', checkoutModeMigrated: true };
  }

  function ancestors(key) {
    const out = [];
    let m = meta(key);
    const seen = new Set([key]);
    while (m && m.parent && !seen.has(m.parent)) {
      out.push(m.parent);
      seen.add(m.parent);
      m = meta(m.parent);
    }
    return out;
  }

  function isOn(s, key) {
    if (!s) return false;
    const m = meta(key);
    if (!m) return false;
    const chain = [key].concat(ancestors(key));
    const kiosk = m.group === 'kiosk' || chain.includes('kioskModeEnabled');
    if (kiosk) return s.kioskModeEnabled === true && chain.every((k) => s[k] === true);
    if (key === 'masterEnabled') return s.masterEnabled === true;
    return s.masterEnabled === true && s.kioskModeEnabled !== true && chain.every((k) => s[k] === true);
  }

  // ---------- chrome.storage ----------
  function storageArea(name) {
    const c = root.chrome;
    return c && c.storage && c.storage[name] ? c.storage[name] : null;
  }
  function areaGet(name, ks) {
    const area = storageArea(name);
    if (!area || !ks.length) return Promise.resolve({});
    return new Promise((resolve) => {
      try {
        const r = area.get(ks, (data) => resolve(data || {}));
        if (r && typeof r.then === 'function') r.then((d) => resolve(d || {}), () => resolve({}));
      } catch (_) {
        resolve({});
      }
    });
  }
  function areaSet(name, obj) {
    const area = storageArea(name);
    if (!area) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const fin = (ok) => {
        if (!done) {
          done = true;
          resolve(ok);
        }
      };
      try {
        const r = area.set(obj, () => {
          const err = root.chrome && root.chrome.runtime && root.chrome.runtime.lastError;
          fin(!err);
        });
        if (r && typeof r.then === 'function') r.then(() => fin(true), () => fin(false));
      } catch (_) {
        fin(false);
      }
    });
  }

  let snapshot = null;
  function setSnapshot(obj) {
    snapshot = deepFreeze(Object.assign({}, obj));
    return snapshot;
  }
  function current() {
    return snapshot;
  }

  async function load() {
    const [sync, local] = await Promise.all([areaGet('sync', keys('sync')), areaGet('local', keys('local'))]);
    const out = defaults();
    keys('sync').forEach((k) => {
      if (sync[k] !== undefined) out[k] = clamp(k, sync[k]);
    });
    keys('local').forEach((k) => {
      if (local[k] !== undefined) out[k] = clamp(k, local[k]);
    });
    const patch = migrate(sync);
    if (Object.keys(patch).length) {
      Object.assign(out, patch);
      areaSet('sync', patch); // 冪等，不等待
    }
    setSnapshot(out);
    return Object.assign({}, out);
  }

  async function set(key, value) {
    const m = meta(key);
    if (!m) return { ok: false, key, value: undefined, error: 'unknown-key' };
    const r = validate(key, value);
    const ok = await areaSet(m.storage, { [key]: r.value });
    if (ok && snapshot) setSnapshot(Object.assign({}, snapshot, { [key]: r.value }));
    return ok ? { ok: true, key, value: r.value, adjusted: !r.ok } : { ok: false, key, value: r.value, error: 'storage' };
  }

  async function setMany(obj) {
    const byArea = { sync: {}, local: {} };
    const values = {};
    const errors = {};
    Object.keys(obj || {}).forEach((k) => {
      const m = meta(k);
      if (!m) {
        errors[k] = 'unknown-key';
        return;
      }
      const v = clamp(k, obj[k]);
      byArea[m.storage][k] = v;
      values[k] = v;
    });
    const res = await Promise.all(['sync', 'local'].map((a) => (Object.keys(byArea[a]).length ? areaSet(a, byArea[a]) : true)));
    if (snapshot) setSnapshot(Object.assign({}, snapshot, values));
    return { ok: res.every(Boolean) && !Object.keys(errors).length, values, errors };
  }

  const listeners = new Set();
  let hooked = false;
  function hookStorage() {
    if (hooked) return;
    const c = root.chrome;
    if (!c || !c.storage || !c.storage.onChanged) return;
    hooked = true;
    c.storage.onChanged.addListener((changes, areaName) => {
      const out = {};
      Object.keys(changes || {}).forEach((k) => {
        const m = meta(k);
        if (!m || m.storage !== areaName) return;
        const ch = changes[k];
        const nv = ch.newValue === undefined ? deepClone(m.default) : clamp(k, ch.newValue);
        const ov = ch.oldValue === undefined ? deepClone(m.default) : clamp(k, ch.oldValue);
        if (JSON.stringify(ov) === JSON.stringify(nv)) return; // 值實際沒變就不通知
        out[k] = { oldValue: ov, newValue: nv };
      });
      if (!Object.keys(out).length) return;
      const base = snapshot ? Object.assign({}, snapshot) : defaults();
      Object.keys(out).forEach((k) => (base[k] = out[k].newValue));
      const snap = setSnapshot(base);
      listeners.forEach((fn) => {
        try {
          fn(out, snap);
        } catch (e) {
          if (root.console) root.console.warn('[SatSettings] onChange 監聽發生例外', e);
        }
      });
    });
  }
  function onChange(fn) {
    hookStorage();
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  const SatSettings = Object.freeze({
    defaults,
    keys,
    meta,
    load,
    current,
    set,
    setMany,
    clamp,
    validate,
    onChange,
    midnightKeys,
    migrate,
    isOn,
    ancestors,
  });
  return { SAT_SETTINGS, SatSettings };
});

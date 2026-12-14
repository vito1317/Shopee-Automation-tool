/*
 * features/kiosk.js — 報到機群組（isolated world）
 *
 * 只看 kioskModeEnabled 與各子開關，不看 masterEnabled（kiosk 模式會強制關掉 master）。
 * 依賴：SatRouter／SatRoutes、SatSettings、SatBridge、SatSpeech、SatToast／SatUI、SatDom、SatKioskHours、SatKioskLogic。
 *
 * 模組（SatRouter id）：
 *   kiosk.flow      取件流程狀態（check_phone 的 payment_flag、verify_pin 結果、PIN 步驟怎麼離開），給 cash 用
 *   kiosk.keyboard  kioskKeyboardBridge：實體鍵盤 → 螢幕鍵盤（只送冒泡的 mouseup）、逾時框處理、確認後自鎖（K1）
 *   kiosk.phone09   kioskPhone09Guard：客人重打 09 時詢問（影子緩衝，K8）
 *   kiosk.verify    kioskVerifyChooser：PIN 步驟的驗證方式三選一（K4、K12、K17）
 *   kiosk.cash      kioskCashConfirm：包裹頁一出現先確認現金／證件（SPX Point 順序），沒確認就按列印時攔下（K2、K3、K6、K12）
 *   kiosk.home      kioskHomeTextsEnabled：首頁文案（K16）
 *   kiosk.closing   kioskClosingNotice：營業時間橫幅、打烊倒數、打烊遮罩 #kiosk-overlay（從 content.js 搬過來）
 *
 * 訊息（chrome.runtime.onMessage）：
 *   toggleKioskOverlay  測試打烊畫面（popup → background → 這裡），15 秒後自動關閉，再按一次也會關
 *   kioskRecheck        background 鬧鐘：重新計算（以 content 端計算為準）
 *   showKioskOverlay／hideKioskOverlay  舊版 background 相容：一律當作重新計算
 *
 * 規則：
 *   - 絕對沒有任何週期性送 mouseup 的迴圈。只有「真的有實體按鍵」或「客人操作我們的模態框」時才送。
 *   - 完全閒置時不阻止 SPX 逾時（上一位客人的號碼要靠 SPX 逾時清掉）。
 *   - 不呼叫任何 SPX API；取號（confirm_print）只會被「擋住」，放行一定是客人按了而且（需要時）確認過。
 *   - 自建元素一律 sat- 前綴（沿用的 #kiosk-overlay 例外），文字一律 textContent。
 *
 * 測試用：globalThis.SatKiosk._debug()；globalThis.__SAT_KIOSK_TUNING = {now(), requireMs, guard09Ms, testOverlayMs,
 *   closeDeferMaxMs, idleMs}（隔離世界的全域變數，頁面碰不到）。
 */
(function (root) {
  'use strict';
  if (root.SatKiosk) return;
  const doc = root.document;
  const L = root.SatKioskLogic;
  const H = root.SatKioskHours;
  if (!doc || !L || !H || !root.SatRouter || !root.SatRoutes) {
    if (root.console) root.console.warn('[kiosk] 缺少必要的 core／shared 檔案，報到機功能停用');
    return;
  }
  const TEXT = L.TEXT;
  const tune = () => root.__SAT_KIOSK_TUNING || {};
  // 打烊相關的時間可以在測試裡換掉；按鍵相關一律用真實時間
  const clock = () => (typeof tune().now === 'function' ? tune().now() : Date.now());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const API = {
    checkPhone: '/sp-api/point/collection/check_in/check_phone',
    verifyPin: '/sp-api/collection/order/verify_pin',
    confirmPrint: '/sp-api/point/collection/self_service/confirm_print',
    printExisted: '/sp-api/point/collection/check_in/print_existed_task',
    dropoffCheckPhone: '/sp-api/point/queue/dropoff/check_phone',
    apollo: '/sp-api/apollo/get',
  };

  // ---------- 路由 ----------
  const R = root.SatRoutes;
  const isKiosk = (p) => R.KIOSK.test(p) && !/\/locker-check-in(\/|$)/.test(p);
  const isHome = (p) => R.KIOSK_HOME.test(p);
  const isQueueCollection = (p) => /^\/queueing-management\/check-in-homepage\/collection\/?$/.test(p);
  const isSelfCollection = (p) => /^\/outbound-management\/self-collection-check-in\/?$/.test(p);
  const isCollection = (p) => isQueueCollection(p) || isSelfCollection(p);
  const isBuyerReverse = (p) => /^\/queueing-management\/check-in-homepage\/buyer-reverse\/?$/.test(p);
  const isDropoffCounter = (p) => /\/drop-off-at-counter(\/|$)/.test(p);
  // K5：drop-off-at-counter 沒有鍵盤，兩個鍵盤功能都排除
  const keyboardRoute = (p) => isKiosk(p) && !isHome(p) && !isDropoffCounter(p);
  const expectsKeyboard = (p) => isCollection(p) || isBuyerReverse(p);
  const pathname = () => String((root.location && root.location.pathname) || '');

  const isOn = (s, key) => !!(root.SatSettings && root.SatSettings.isOn(s, key));

  // ---------- DOM 工具 ----------
  function vis(el) {
    if (!el) return false;
    if (root.SatDom) return root.SatDom.isVisible(el);
    return el.getClientRects().length > 0 && root.getComputedStyle(el).visibility !== 'hidden';
  }
  function firstVisible(sel, scope) {
    const list = (scope || doc).querySelectorAll(sel);
    for (let i = 0; i < list.length; i++) if (vis(list[i])) return list[i];
    return null;
  }
  // 只送 mouseup，不送 touchend（SPX 兩個都聽，兩個都送會一鍵輸入兩位數字）
  const fireMouse = (el, type) => el && el.dispatchEvent(new root.MouseEvent(type, { bubbles: true, cancelable: true, view: root }));
  const fireMouseUp = (el) => fireMouse(el, 'mouseup');
  const fireMouseDown = (el) => fireMouse(el, 'mousedown');
  const fireClick = (el) => fireMouse(el, 'click'); // SVG 沒有 .click()

  const SEL = {
    panel: '.sp-keyboard-panel',
    phonePanel: '.sp-buyer-self-check-in-page .sp-keyboard-panel, .num-input.input-phone .sp-keyboard-panel',
    pinStep: '.sp-check-in-pin-verification',
    parcel: '.sp-parcel-collection',
    expired: '.check-in-expired-dialog',
    pinBack: '.sp-check-in-pin-left .sp-title-new-wrapper svg.sp-icon',
    phoneBack: '.sp-buyer-self-check-in-page .sp-title-new-wrapper svg.sp-icon',
    parcelBack: '.sp-parcel-collection .sub-header svg.sp-icon',
    idBtn: 'button.verify-with-id-card-btn',
    cards: '.sp-parcel-card-group > .sp-parcel-card',
    printBtn: '.sp-operation-panel button.print-btn, .sp-operation-panel button.print-btn-big, .sp-operation-panel button.print-btn-new',
    amount: '.sp-parcel-info .sp-parcel-info-row:first-child .sp-info-value',
  };

  // 跟視窗有交集才算在畫面上（SPX Point 會把 PIN 步驟留在 DOM 裡、移到 left:-9999px）
  function onScreen(el) {
    if (!vis(el)) return false;
    const r = el.getBoundingClientRect();
    const w = root.innerWidth || doc.documentElement.clientWidth || 0;
    const h = root.innerHeight || doc.documentElement.clientHeight || 0;
    return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < w && r.top < h;
  }
  // PIN 步驟：一定要真的在畫面上，而且包裹頁在畫面上時以包裹頁為準
  function pinEl() {
    const pc = firstVisible(SEL.parcel);
    if (pc && onScreen(pc)) return null;
    const list = doc.querySelectorAll(SEL.pinStep);
    for (let i = 0; i < list.length; i++) if (onScreen(list[i])) return list[i];
    return null;
  }
  const currentPanel = () => firstVisible(SEL.panel);
  const phonePanel = () => firstVisible(SEL.phonePanel);
  const parcelPage = () => firstVisible(SEL.parcel);
  const timeoutDialog = () => firstVisible(SEL.expired);
  function proceedButton(dialog) {
    if (!dialog) return null;
    return dialog.querySelector('.timeout-wrapper > button.ssc-button') || dialog.querySelector('.timeout-wrapper button.ssc-button');
  }
  function step() {
    const pc = parcelPage();
    if (pc) return pc.classList.contains('progress-bar-center') ? 'printing' : 'parcel';
    if (pinEl()) return 'pin';
    if (phonePanel()) return 'phone';
    return 'none';
  }
  function isPhonePanel(panel) {
    return !!(panel && !panel.closest('.input-pin') && (panel.closest('.sp-buyer-self-check-in-page') || panel.closest('.num-input.input-phone')));
  }
  function phoneScope(panel) {
    return (panel && (panel.closest('.num-input.input-phone') || panel.closest('.sp-buyer-self-check-in-page'))) || null;
  }
  function phoneFilled(panel) {
    const scope = phoneScope(panel || phonePanel());
    if (!scope) return 0;
    // 值在事件當下用 property 讀（Vue domProps 寫入，attribute 看不到）；可能是 '*'，只拿來算格數
    return Array.from(scope.querySelectorAll('input.sp-phone-input, input.sp-num-input')).filter((i) => String(i.value) !== '').length;
  }
  function prefixIs09(panel) {
    const scope = phoneScope(panel);
    if (!scope) return false;
    const parts = Array.from(scope.querySelectorAll('.sp-phone-prefix, .sp-num-prefix')).map((e) => String(e.textContent || '').trim());
    return parts.join('') === '09';
  }
  function findDigitKey(panel, d) {
    const keys = panel.querySelectorAll('.sp-digit-keyboard:not(.sp-digit-keyboard-empty)');
    for (let i = 0; i < keys.length; i++) if (String(keys[i].textContent || '').trim() === d) return keys[i];
    return null;
  }
  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return !el.readOnly && !el.disabled;
    if (tag === 'INPUT') return !el.readOnly && !el.disabled && !/^(button|checkbox|radio|submit|reset|range|color|file|image|hidden)$/i.test(el.type || '');
    return false;
  }
  function isOwnInput(el) {
    return !!(el && el.closest && el.closest('[id^="sat-"], [class*="sat-"]') && isEditable(el));
  }
  function swallow(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  // 每個模組自己的 DOM 監看（class／style 變動也要看，因為電話步驟是 v-show）；加 500ms 保底輪詢（只讀，不送任何事件）
  function watchDom(ctx, fn) {
    let pending = false;
    let last = 0;
    let alive = true;
    const run = () => {
      pending = false;
      last = Date.now();
      if (alive && ctx.alive !== false) fn();
    };
    const schedule = () => {
      if (pending) return;
      pending = true;
      const wait = Math.max(0, 100 - (Date.now() - last));
      ctx.timeout(() => (typeof root.requestAnimationFrame === 'function' ? root.requestAnimationFrame(run) : run()), wait);
    };
    let mo = null;
    if (root.MutationObserver && doc.body) {
      mo = new root.MutationObserver(schedule);
      mo.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    }
    const iv = ctx.interval(run, 500);
    const stop = () => {
      alive = false;
      if (mo) mo.disconnect();
      clearInterval(iv);
    };
    ctx.cleanup(stop);
    return stop;
  }

  function say(ctx, text, opts) {
    if (!text || !root.SatSpeech) return null;
    const s = ctx ? ctx.settings : root.SatRouter.settings();
    if (!isOn(s, 'kioskTTSEnabled')) return null;
    return root.SatSpeech.say(text, Object.assign({ owner: 'kiosk' }, opts || {}));
  }

  // ---------- 樣式（只插一次） ----------
  const STYLE = [
    '#kiosk-overlay{position:fixed;inset:0;width:100vw;height:100vh;background:rgba(0,0,0,.85);z-index:var(--sat-z-lock,2147483000);display:flex;justify-content:center;align-items:center;color:#fff;font-size:clamp(32px,6vw,64px);font-weight:bold;text-align:center;flex-direction:column;gap:.35em;animation:sat-kiosk-fade .5s ease-in-out}',
    '#kiosk-overlay p{margin:0}',
    '#kiosk-overlay .sat-kiosk-overlay__sub{font-size:1em;color:#fff;font-weight:bold}',
    '#kiosk-overlay .sat-kiosk-overlay__hours{font-size:.42em;color:#ddd;font-weight:normal;margin-top:.4em}',
    '#kiosk-overlay .sat-kiosk-overlay__art{width:3.2em;height:3.2em;margin-top:.3em}',
    '#kiosk-overlay .sat-kiosk-overlay__dots{width:80px;height:40px;display:flex;justify-content:space-around;align-items:center;margin-top:20px}',
    '#kiosk-overlay .sat-kiosk-overlay__dot{width:15px;height:15px;border-radius:50%;background:#fff;animation:sat-kiosk-pulse 1.4s ease-in-out infinite}',
    '@keyframes sat-kiosk-fade{from{opacity:0}to{opacity:1}}',
    '@keyframes sat-kiosk-pulse{0%,70%,100%{transform:scale(.6);opacity:.5}35%{transform:scale(1);opacity:1}}',
    // 底部置中的橘色梯形橫幅；倒數時往上長高、多一行警告
    '#sat-kiosk-hours{position:fixed;left:50%;bottom:0;transform:translateX(-50%);width:min(92vw,820px);padding:10px 90px 12px;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:4px;text-align:center;color:#fff;font-weight:bold;font-size:clamp(18px,2.6vw,28px);line-height:1.3;pointer-events:none;z-index:var(--sat-z-banner,9500);background:#ee4d2d;clip-path:polygon(70px 0,calc(100% - 70px) 0,100% 100%,0 100%);transition:padding .3s ease}',
    '#sat-kiosk-hours .sat-kiosk-hours__warn{display:none;font-size:1.08em}',
    '#sat-kiosk-hours.sat-kiosk-hours--warn{padding-top:18px}',
    '#sat-kiosk-hours.sat-kiosk-hours--warn .sat-kiosk-hours__warn{display:block;animation:sat-kiosk-blink 1.2s ease-in-out infinite}',
    '#sat-kiosk-hours.sat-kiosk-hours--paused{background:#64748b}',
    '@keyframes sat-kiosk-blink{0%,100%{opacity:1}50%{opacity:.55}}',
    '#sat-kiosk-home-notice{margin:8px 0 0;font-size:1.1em;color:#ee4d2d;font-weight:bold;text-align:center}',
    '#sat-kiosk-reopen{position:fixed;left:16px;bottom:16px;z-index:var(--sat-z-modal,100000);font-size:18px;padding:10px 18px;border-radius:10px;border:1px solid #cbd5e1;background:#fff;color:#0f172a}',
    '.sat-kiosk-modal--verify .sat-confirm__buttons{display:none}',
    // 驗證方式：白色全螢幕、三張彩色大卡片（藍＝驗證碼、橘＝證件、紅＝取消）
    '.sat-confirm-overlay.sat-kiosk-modal--verify{background:#fff}',
    '.sat-kiosk-modal--verify .sat-confirm{background:#fff;box-shadow:none;max-width:min(96vw,1200px);width:100%;padding:24px;text-align:center}',
    '.sat-kiosk-modal--verify .sat-confirm__title{font-size:clamp(30px,4.2vw,52px);color:#282828;font-weight:900;margin-bottom:28px}',
    '.sat-kiosk-modal--verify .sat-kiosk-cards{gap:clamp(12px,2vw,28px);flex-wrap:nowrap}',
    '.sat-kiosk-modal--verify .sat-kiosk-card{flex:1;max-width:340px;min-height:clamp(280px,40vh,420px);border:none;border-radius:10px;padding:clamp(28px,5vh,56px) 12px;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:space-between;box-shadow:0 6px 16px rgba(0,0,0,.14);transition:transform .15s}',
    '.sat-kiosk-modal--verify .sat-kiosk-card:active{transform:scale(.97)}',
    '.sat-kiosk-modal--verify .sat-kiosk-card[data-sat-choice=pin]{background:#1c71c8}',
    '.sat-kiosk-modal--verify .sat-kiosk-card[data-sat-choice=id]{background:#e0871a}',
    '.sat-kiosk-modal--verify .sat-kiosk-card[data-sat-choice=cancel]{background:#ed4d4d}',
    '.sat-kiosk-modal--verify .sat-kiosk-card svg{width:clamp(72px,10vw,110px);height:clamp(72px,10vw,110px);margin:0 auto;color:#fff;stroke:#fff}',
    '.sat-kiosk-modal--verify .sat-kiosk-card svg [stroke]{stroke:#fff}',
    '.sat-kiosk-modal--verify .sat-kiosk-card svg [fill]:not([fill=none]){fill:#fff}',
    '.sat-kiosk-modal--verify .sat-kiosk-card__name{font-size:clamp(26px,3.4vw,42px);font-weight:900;line-height:1.2}',
    '.sat-kiosk-modal--verify .sat-kiosk-card__key{background:rgba(255,255,255,.25);color:#fff;font-size:.7em;vertical-align:middle}',
    '.sat-kiosk-modal--verify .sat-kiosk-card__desc{font-size:clamp(15px,1.7vw,21px);font-weight:bold;color:#fff;margin-top:8px}',
    '.sat-kiosk-modal--verify .sat-kiosk-card--disabled{opacity:.35}',
    // ---- SPX Point 樣式的黑色全螢幕確認框（09 重打、現金／證件確認、不足、非全領） ----
    '.sat-confirm-overlay.sat-kiosk-modal--dark{background:rgba(0,0,0,.85)}',
    '.sat-kiosk-modal--dark .sat-confirm{background:transparent;box-shadow:none;border:none;max-width:96vw;width:100%;padding:24px;text-align:center;color:#fff;display:flex;flex-direction:column;align-items:center}',
    '.sat-kiosk-modal--dark .sat-confirm__title{font-size:clamp(34px,5.2vw,68px);font-weight:bold;color:#fff;line-height:1.35;margin:0 0 .25em}',
    '.sat-kiosk-modal--dark .sat-confirm__body{display:flex;flex-direction:column;align-items:center}',
    '.sat-kiosk-modal--dark .sat-confirm__line{font-size:clamp(28px,4.4vw,58px);font-weight:bold;color:#fff;line-height:1.35;margin:.1em 0}',
    '.sat-kiosk-modal--dark .sat-confirm__line:empty{display:none}',
    '.sat-kiosk-modal--dark .sat-confirm__buttons{justify-content:center;flex-wrap:nowrap;gap:clamp(20px,3vw,40px);padding:20px;margin-top:clamp(12px,2vh,24px)}',
    '.sat-kiosk-modal--dark .sat-confirm__btn{font-size:clamp(24px,3.3vw,42px);line-height:1.1;font-weight:bold;padding:clamp(28px,4.6vw,60px);border:none;border-radius:4px;background:#1485d0;color:#fff;box-shadow:0 6px 16px rgba(0,0,0,.25);cursor:pointer;display:inline-flex;align-items:center;gap:.4em;transition:transform .15s,opacity .2s}',
    '.sat-kiosk-modal--dark .sat-confirm__btn:active{transform:scale(.97)}',
    '.sat-kiosk-modal--dark .sat-confirm__key{background:rgba(255,255,255,.25);color:#fff;border:none;font-size:.6em;min-width:1.5em;padding:.1em .3em;border-radius:6px}',
    '.sat-kiosk-modal--dark .sat-kiosk-btn--blue{background:#1485d0}',
    '.sat-kiosk-modal--dark .sat-kiosk-btn--red{background:#fb4c4c}',
    '.sat-kiosk-modal--dark .sat-kiosk-btn--orange{background:#fb4d2a}',
    '.sat-kiosk-modal--dark .sat-kiosk-btn--hold{opacity:.5;cursor:not-allowed}',
    '.sat-kiosk-modal--dark .sat-confirm__countdown{color:rgba(255,255,255,.8);text-align:center;font-size:clamp(18px,2.2vw,30px);font-weight:bold;margin-top:8px}',
    '.sat-kiosk-modal--alert .sat-confirm__title{color:#ff2b2b}',
    '.sat-kiosk-modal--nobtn .sat-confirm__buttons{display:none}',
    '.sat-kiosk-modal--partial .sat-confirm__title{font-size:clamp(34px,5.2vw,68px)}',
    '.sat-kiosk-modal--partial .sat-confirm__line:last-child{font-size:clamp(20px,2.8vw,36px)}',
    // 電話鍵盤上方的紅字提醒（大小用 SPX 自己的 rem，跟原頁面一起縮放）
    '#sat-kiosk-09-reminder{color:red;font-weight:bold;padding:10px;font-size:.19rem;width:100%;box-sizing:border-box;display:flex;justify-content:flex-start}',
    // 包裹頁字級（SPX Point 的 Checkin_machine_CSS_style，只限包裹頁、只在 kiosk.cash 開著時）
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .header-title{padding:.16042rem .39146rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .ssc-alert-warning{padding-top:.2224rem !important;padding-bottom:.2224rem !important;padding-left:.33333rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .ssc-alert-warning-icon{top:.19542rem !important;left:.12667rem !important;width:.26667rem !important;height:.26667rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .ssc-alert-title{font-size:.25667rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .print-btn-big{font-size:.29917rem !important;line-height:.33917rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .sp-parcel-label{font-size:.22917rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .sp-info-value{font-size:.5rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .sp-tip-container{top:-.725rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .sp-info-panel{height:1.98rem !important;justify-content:space-around !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .sp-parcel-info{font-size:.35rem !important;line-height:.52rem !important}',
    'html.sat-kiosk-parcel-tweaks .sp-parcel-collection .sp-operation-panel{width:100% !important}',
    '#sat-kiosk-pin-cancel{position:fixed;right:16px;bottom:16px;z-index:var(--sat-z-modal,100000);font-size:20px;font-weight:bold;padding:14px 22px;border-radius:8px;border:none;background:#ff4747;color:#fff;cursor:pointer}',
    '.sat-kiosk-cards{display:flex;gap:16px;flex-wrap:wrap;justify-content:center;margin-top:12px}',
    '.sat-kiosk-card{flex:1 1 200px;max-width:260px;border:2px solid #e2e8f0;border-radius:14px;padding:18px 14px;text-align:center;cursor:pointer;background:#fff}',
    '.sat-kiosk-card svg{width:56px;height:56px;display:block;margin:0 auto 8px}',
    '.sat-kiosk-card__key{display:inline-block;min-width:1.6em;border-radius:6px;background:#ee4d2d;color:#fff;margin-right:6px}',
    '.sat-kiosk-card__name{font-size:1.1em;font-weight:bold}',
    '.sat-kiosk-card__desc{font-size:.75em;color:#475569;margin-top:6px}',
    '.sat-kiosk-card--disabled{opacity:.45;cursor:not-allowed}',
    '.sat-kiosk-card--disabled .sat-kiosk-card__key{background:#94a3b8}',
  ].join('\n');
  function ensureStyle() {
    if (doc.getElementById('sat-kiosk-style')) return;
    const st = doc.createElement('style');
    st.id = 'sat-kiosk-style';
    st.textContent = STYLE;
    (doc.head || doc.documentElement).appendChild(st);
  }

  // ---------- 模態框（SatUI.confirm，kind 'kiosk'；同時只開一個） ----------
  let modal = null; // {p, owner}
  // cfg 另外支援（SatUI 不認得、會忽略）：
  //   variant: 字串或陣列 → 多加 .sat-kiosk-modal--<variant>（例如 'dark'＝SPX Point 的黑色半透明全螢幕）
  //   options[].tone: 'blue'|'red'|'orange' → 按鈕顏色
  //   options[].holdMs: 開啟後這段時間內按鈕停用、標籤後面顯示倒數「(3)」，對應的數字鍵／Enter 也不理（SPX Point 的 Waiting_for_confirmation）
  function openKioskModal(ctx, owner, cfg) {
    ensureStyle();
    const openedStep = step();
    const href = String(root.location.href);
    const opts = Array.isArray(cfg.options) ? cfg.options : [];
    const openedAt = Date.now();
    const held = (o) => o && o.holdMs > 0 && Date.now() - openedAt < o.holdMs;
    // 每次有按鍵就對模態框送一次 mouseup，讓 SPX 的閒置計時器重設（K10）；這個監聽比 SatUI 的早登記，所以先執行
    const keyOff = ctx.on(root, 'keydown', (e) => {
      if (!modal || modal.p !== p) return;
      if (!e.repeat) {
        const ov = doc.getElementById('sat-confirm');
        if (ov) fireMouseUp(ov);
      }
      // 倒數中的選項：吞掉對應的數字鍵與 Enter（primary 倒數中時），不讓 SatUI 選到
      const a = L.codeToAction(e.code);
      let target = null;
      if (a && a.type === 'digit') target = opts.find((o) => String(o.key) === a.digit);
      else if (a && a.type === 'enter') target = opts.find((o) => o.primary);
      if (held(target)) swallow(e);
    }, true);
    const p = root.SatUI.confirm(Object.assign({ kind: 'kiosk', cancelValue: 'aborted', ignoreKeysMs: 800 }, cfg));
    modal = { p, owner };
    const ov = doc.getElementById('sat-confirm');
    let holdTimer = null;
    if (ov) {
      ov.classList.add('sat-kiosk-modal', 'sat-kiosk-modal--' + owner);
      [].concat(cfg.variant || []).forEach((v) => ov.classList.add('sat-kiosk-modal--' + v));
      const holds = [];
      opts.forEach((o) => {
        const btn = ov.querySelector('.sat-confirm__btn[data-key="' + String(o.key) + '"]');
        if (!btn) return;
        if (o.tone) btn.classList.add('sat-kiosk-btn--' + o.tone);
        if (o.holdMs > 0) {
          const lab = btn.querySelector('.sat-confirm__label');
          holds.push({ o, btn, lab, text: lab ? lab.textContent : '' });
        }
      });
      const paintHolds = () => {
        let any = false;
        holds.forEach((h) => {
          const left = Math.ceil((openedAt + h.o.holdMs - Date.now()) / 1000);
          const on = left > 0;
          any = any || on;
          h.btn.disabled = on;
          h.btn.classList.toggle('sat-kiosk-btn--hold', on);
          if (h.lab) {
            const t = on ? h.text + ' (' + left + ')' : h.text;
            if (h.lab.textContent !== t) h.lab.textContent = t;
          }
        });
        if (!any && holdTimer) {
          clearInterval(holdTimer);
          holdTimer = null;
        }
      };
      if (holds.length) {
        paintHolds();
        holdTimer = setInterval(paintHolds, 250);
      }
      fireMouseUp(ov); // 開模態框時送一次，讓 SPX 重設閒置計時（K10）
    }
    // K10：換路由、換步驟、逾時框出現、包裹頁消失 → 關掉，不做其他事
    const stopWatch = watchDom(ctx, () => {
      if (!modal || modal.p !== p) return;
      if (timeoutDialog() || step() !== openedStep || String(root.location.href) !== href) p.close('aborted');
    });
    const closeOnLeave = () => modal && modal.p === p && p.close('aborted');
    ctx.cleanup(closeOnLeave);
    const result = p.then((v) => {
      stopWatch();
      keyOff();
      if (holdTimer) clearInterval(holdTimer);
      if (modal && modal.p === p) modal = null;
      return v;
    });
    return { result, close: (v) => p.close(v) };
  }
  function closeModal(owner) {
    if (modal && (!owner || modal.owner === owner)) modal.p.close('aborted');
  }

  // 清空電話（返回後用）：對電話鍵盤的刪除鍵連送 mouseup
  async function clearPhone(times, gapMs) {
    for (let i = 0; i < (times || 8); i++) {
      const panel = phonePanel();
      const del = panel && panel.querySelector('.operation-panel .cancel-button');
      if (!del) return;
      fireMouseUp(del);
      await sleep(gapMs || 40);
    }
  }
  async function waitStepChange(ctx, prev, timeoutMs) {
    if (!root.SatDom) {
      await sleep(300);
      return step() !== prev;
    }
    return !!(await root.SatDom.waitFor(() => step() !== prev, { timeoutMs: timeoutMs || 1500, ctx, intervalMs: 50 }));
  }
  // 回首頁（排隊模式）或回電話步驟（自助模式），同時清空電話。最多返回 3 步。
  async function goHome(ctx) {
    const queue = isQueueCollection(pathname());
    for (let i = 0; i < 3; i++) {
      const st = step();
      let back = null;
      if (st === 'parcel' || st === 'printing') back = firstVisible(SEL.parcelBack);
      else if (st === 'pin') back = firstVisible(SEL.pinBack);
      if (!back) break;
      fireClick(back);
      await waitStepChange(ctx, st, 1500);
      if (ctx.alive === false) return;
    }
    if (step() === 'phone') {
      await clearPhone(8, 40);
      if (queue) {
        const b = firstVisible(SEL.phoneBack);
        if (b) fireClick(b);
      }
    }
  }

  // ======================================================================
  // kiosk.flow：取件流程狀態（被動觀察，只讀）
  // ======================================================================
  const flow = {
    rows: null,
    verifyResult: null, // 1 / 其他數字 / 'error'
    pinAction: null, // 'confirm' | 'id' | 'back'
    reset() {
      this.rows = null;
      this.verifyResult = null;
      this.pinAction = null;
    },
    get verified() {
      // 已驗證：verify_pin 回 result===1，或 PIN 步驟是按確認離開的（不是按證件鈕或返回）
      return this.verifyResult === 1 || this.pinAction === 'confirm';
    },
  };
  root.SatRouter.register({
    id: 'kiosk.flow',
    match: (url) => isCollection(url.pathname),
    enabled: (s) => isOn(s, 'kioskCashConfirm') || isOn(s, 'kioskVerifyChooser'),
    enter(ctx) {
      flow.reset();
      ctx.onApi(API.checkPhone, (evt) => {
        if (evt.phase !== 'end') return;
        flow.reset();
        flow.rows = evt.retcode === 0 && evt.data && Array.isArray(evt.data.rows) ? evt.data.rows : null;
      });
      ctx.onApi(API.verifyPin, (evt) => {
        if (evt.phase !== 'end') return;
        flow.verifyResult = evt.retcode === 0 ? (evt.data ? evt.data.result : null) : 'error';
      });
      const onPtr = (e) => {
        const t = e.target;
        if (!t || !t.closest) return;
        const pin = t.closest(SEL.pinStep);
        if (!pin) return;
        if (t.closest(SEL.idBtn)) flow.pinAction = 'id';
        else if (t.closest('svg.sp-icon') && t.closest('.sp-title-new-wrapper')) flow.pinAction = 'back';
        else if ((e.type === 'mouseup' || e.type === 'touchend') && t.closest('.operation-panel .confirm-button')) {
          const btn = t.closest('.confirm-button');
          if (!btn.classList.contains('disabled')) flow.pinAction = 'confirm';
        }
      };
      ['mouseup', 'touchend', 'click'].forEach((type) => ctx.on(doc, type, onPtr, true));
      let lastStep = step();
      watchDom(ctx, () => {
        const st = step();
        if (st === lastStep) return;
        if (st === 'phone') flow.pinAction = null;
        if (st === 'pin' && lastStep !== 'pin') flow.pinAction = null;
        lastStep = st;
      });
    },
  });

  // ======================================================================
  // kiosk.keyboard：實體鍵盤對應螢幕鍵盤（KI1）
  // ======================================================================
  const kb = { parcelShownAt: 0, lastPhysicalKeyAt: 0, autoCount: 0, lock: null };
  let cashRequest = null; // kiosk.cash 啟用時提供
  root.SatRouter.register({
    id: 'kiosk.keyboard',
    match: (url) => keyboardRoute(url.pathname),
    enabled: (s) => isOn(s, 'kioskKeyboardBridge'),
    api: [API.checkPhone, API.verifyPin, API.dropoffCheckPhone],
    enter(ctx) {
      kb.parcelShownAt = 0;
      kb.lastPhysicalKeyAt = 0;
      kb.autoCount = 0;
      kb.lock = null;
      let shownStep = step();
      let dialogWasVisible = false;
      let imeHintAt = 0;
      if (shownStep === 'parcel') kb.parcelShownAt = Date.now();
      if (expectsKeyboard(pathname())) ctx.requireSelectors([SEL.panel], { timeoutMs: tune().requireMs || 8000 });

      const updateStep = () => {
        const st = step();
        if (st !== shownStep) {
          if (st === 'parcel') kb.parcelShownAt = Date.now();
          if (st === 'phone' && shownStep !== 'phone') kb.autoCount = 0;
          shownStep = st;
        }
        return st;
      };
      // K1：解鎖條件——步驟真的換了、收到 check_phone／verify_pin 回應、或過了 2 秒
      const isLocked = () => {
        const lk = kb.lock;
        if (!lk) return false;
        if (Date.now() - lk.at >= 2000 || currentPanel() !== lk.panel || parcelPage()) {
          kb.lock = null;
          return false;
        }
        return true;
      };
      const unlock = (evt) => {
        if (evt.phase === 'end') kb.lock = null;
      };
      ctx.onApi(API.checkPhone, unlock);
      ctx.onApi(API.verifyPin, unlock);
      ctx.onApi(API.dropoffCheckPhone, unlock);

      function parcelAction(action, keyAt) {
        const page = parcelPage();
        if (!page) return false;
        if (action.type === 'digit') {
          const cards = Array.from(page.querySelectorAll(SEL.cards));
          if (cards.length <= 1) return true;
          const n = Number(action.digit);
          if (!n) return true;
          const avail = cards.filter((c) => !c.classList.contains('disabled'));
          const card = avail[n - 1];
          if (card) {
            fireMouseDown(card);
            fireMouseUp(card);
          }
          return true;
        }
        if (action.type === 'delete') return true;
        // Enter：只有 kioskCashConfirm 開著時才有作用，而且一定先確認（K3）
        if (!isOn(ctx.settings, 'kioskCashConfirm') || typeof cashRequest !== 'function') return false;
        if (page.querySelector('.sp-parcel-card.disabled')) return true; // 已有任務：要重印請客人自己觸控
        if (!L.enterGuard(kb.parcelShownAt, keyAt, Date.now())) return true;
        cashRequest({ fromEnter: true });
        return true;
      }

      function handleAction(action, keyAt) {
        const st = updateStep();
        if (st === 'parcel') return parcelAction(action, keyAt);
        if (st === 'printing') return true;
        const panel = currentPanel();
        if (!panel) return false;
        if (action.type === 'digit') {
          const key = findDigitKey(panel, action.digit);
          if (!key) return false;
          fireMouseUp(key);
          return true;
        }
        if (action.type === 'delete') {
          const del = panel.querySelector('.operation-panel .cancel-button');
          if (!del) return false;
          fireMouseUp(del);
          return true;
        }
        const ok = panel.querySelector('.operation-panel .confirm-button');
        if (!ok || ok.classList.contains('disabled')) return true; // 沒填滿：SPX 本來就不送，吞掉即可
        kb.lock = { at: Date.now(), panel };
        fireMouseUp(ok);
        return true;
      }

      ctx.on(root, 'keydown', (e) => {
        if (!e.isTrusted) return;
        const action = L.codeToAction(e.code);
        const keyAt = Date.now();
        const dialog = timeoutDialog();
        const ov = doc.getElementById('sat-confirm');
        const open = !!(root.SatUI && root.SatUI.isConfirmOpen());
        updateStep();
        const r = L.keyRoute({
          repeat: e.repeat,
          modifier: e.ctrlKey || e.metaKey || e.altKey,
          ownInput: isOwnInput(e.target) || isEditable(doc.activeElement),
          action,
          timeoutVisible: !!dialog,
          modalOpen: open,
          modalVisible: open && vis(ov),
          locked: isLocked(),
          composing: e.isComposing || e.keyCode === 229,
        });
        if (action && !r.swallow && r.route === 'pass') return;
        if (action) {
          kb.lastPhysicalKeyAt = keyAt;
          if (r.route !== 'timeout') kb.autoCount = 0;
        }
        switch (r.route) {
          case 'ime-hint':
            if (Date.now() - imeHintAt > 10000) {
              imeHintAt = Date.now();
              if (root.SatToast) root.SatToast.show(TEXT.imeHint, 'info', { ms: 3000 });
              say(ctx, TEXT.imeHint, { key: 'kiosk-ime' });
            }
            return;
          case 'modal':
          case 'pass':
            return;
          case 'ignore':
            swallow(e);
            return;
          case 'timeout': {
            swallow(e);
            const b = proceedButton(dialog);
            if (b) b.click();
            if (r.replay) ctx.timeout(() => handleAction(action, keyAt), 50);
            return;
          }
          case 'keyboard':
            if (handleAction(action, keyAt)) swallow(e);
            return;
          default:
        }
      }, true);

      // 逾時框：kioskAutoDismissTimeout 開著，而且最近 grace 秒內有實體按鍵 → 自動按 Proceed Input（連續最多 2 次）
      watchDom(ctx, () => {
        updateStep();
        const d = timeoutDialog();
        if (d && !dialogWasVisible) {
          const s = ctx.settings;
          const okAuto = L.autoDismissDecision({
            enabled: isOn(s, 'kioskAutoDismissTimeout'),
            lastKeyAt: kb.lastPhysicalKeyAt,
            now: Date.now(),
            graceSec: s.kioskActivityGraceSec,
            count: kb.autoCount,
          });
          if (okAuto) {
            const b = proceedButton(d);
            if (b) {
              kb.autoCount++;
              b.click();
            }
          }
        }
        dialogWasVisible = !!d && vis(d);
      });
    },
  });

  // ======================================================================
  // kiosk.phone09：客人重打 09 時詢問（KI2）
  // ======================================================================
  root.SatRouter.register({
    id: 'kiosk.phone09',
    match: (url) => keyboardRoute(url.pathname),
    enabled: (s) => isOn(s, 'kioskPhone09Guard'),
    api: [API.checkPhone],
    enter(ctx) {
      const buf = new L.ShadowBuffer({ dedupeMs: 400 });
      let asked = false;
      let asking = false;
      let snapshot = null; // 按確認當下的緩衝
      if (expectsKeyboard(pathname())) ctx.requireSelectors([SEL.panel], { timeoutMs: tune().requireMs || 8000 });

      const check = (panel) => {
        const filled = phoneFilled(panel);
        buf.sync(filled);
        if (filled === 0) asked = false;
        if (asked || asking) return;
        const d = buf.digits;
        if (d.length === 2 && d[0] === '0' && d[1] === '9') ask(panel);
      };
      async function ask(panel) {
        asked = true;
        asking = true;
        try {
          const m = openKioskModal(ctx, 'phone09', {
            title: TEXT.g09Title,
            body: TEXT.g09Body,
            variant: 'dark',
            options: [
              { key: '1', label: TEXT.g09Clear, value: 'clear', primary: true, tone: 'red' },
              { key: '2', label: TEXT.g09Keep, value: 'keep', tone: 'blue' },
            ],
            timeoutMs: tune().guard09Ms || 10000,
            timeoutValue: 'keep', // 逾時一律保留：不會刪除任何東西
            timeoutLabel: '保留',
          });
          const v = await m.result;
          if (v !== 'clear' || ctx.alive === false) return; // keep／aborted：保留，同一次輸入不再問
          const p = phonePanel() || panel;
          const del = p && p.querySelector('.operation-panel .cancel-button');
          if (del) {
            fireMouseUp(del);
            await sleep(60);
            fireMouseUp(del);
          }
          buf.clear();
          asked = false;
          say(ctx, TEXT.g09Cleared, { key: 'kiosk-09-cleared' });
        } finally {
          asking = false;
        }
      }
      const onPtr = (e) => {
        const t = e.target;
        if (!t || !t.closest) return;
        const panel = t.closest(SEL.panel);
        if (!panel || !isPhonePanel(panel) || !prefixIs09(panel)) return;
        const now = Date.now();
        const key = t.closest('.sp-digit-keyboard');
        if (key && panel.contains(key) && !key.classList.contains('sp-digit-keyboard-empty')) {
          const d = String(key.textContent || '').trim();
          if (!/^\d$/.test(d)) return;
          buf.record({ type: e.type, target: key, t: now, action: 'digit', digit: d });
        } else if (t.closest('.cancel-button')) {
          buf.record({ type: e.type, target: t.closest('.cancel-button'), t: now, action: 'delete' });
        } else if (t.closest('.confirm-button')) {
          snapshot = buf.digits;
          return;
        } else return;
        // SPX 的處理在目標上，比我們的 capture 晚；下一個 tick 再跟 DOM 已填格數比對
        ctx.timeout(() => check(panel), 0);
      };
      ctx.on(doc, 'mouseup', onPtr, true);
      ctx.on(doc, 'touchend', onPtr, true);
      // 電話鍵盤上方的紅字提醒「*已自動帶入09開頭，無須重複輸入」（只在前綴是 09 時）
      const removeReminder = () => {
        const r = doc.getElementById('sat-kiosk-09-reminder');
        if (r) r.remove();
      };
      const placeReminder = (panel) => {
        if (!panel || !prefixIs09(panel) || !panel.parentNode) return removeReminder();
        let r = doc.getElementById('sat-kiosk-09-reminder');
        if (!r) {
          r = doc.createElement('div');
          r.id = 'sat-kiosk-09-reminder';
          const t = doc.createElement('span');
          t.textContent = TEXT.g09Reminder;
          r.appendChild(t);
        }
        if (r.nextSibling !== panel) panel.parentNode.insertBefore(r, panel);
      };
      ctx.cleanup(removeReminder);
      // 回到首頁或電話被清空 → 重新啟用
      watchDom(ctx, () => {
        const p = phonePanel();
        if (p && isPhonePanel(p)) placeReminder(p);
        else removeReminder();
        if (!p) return;
        if (phoneFilled(p) === 0 && buf.length) buf.clear();
        if (phoneFilled(p) === 0 && !asking) asked = false;
      });
      // 選配：查無包裹而且這次開頭是 0、9 → 提醒
      ctx.onApi(API.checkPhone, (evt) => {
        if (evt.phase !== 'end') return;
        const notFound = (evt.retcode === 0 && evt.data && evt.data.empty === true) || evt.retcode === 2002012;
        if (notFound && snapshot && snapshot[0] === '0' && snapshot[1] === '9') say(ctx, TEXT.g09NotFound, { key: 'kiosk-09-notfound' });
        snapshot = null;
      });
    },
  });

  // ======================================================================
  // kiosk.verify：驗證方式三選一（KI3）
  // ======================================================================
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svgIcon(kind) {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 48 48');
    svg.setAttribute('aria-hidden', 'true');
    const shapes = {
      // 手機
      pin: [['rect', { x: 14, y: 4, width: 20, height: 40, rx: 4, fill: 'none', stroke: '#ee4d2d', 'stroke-width': 3 }], ['circle', { cx: 24, cy: 38, r: 2, fill: '#ee4d2d' }], ['path', { d: 'M18 16h12M18 22h12M18 28h8', stroke: '#ee4d2d', 'stroke-width': 2.5 }]],
      // 證件
      id: [['rect', { x: 4, y: 10, width: 40, height: 28, rx: 4, fill: 'none', stroke: '#2563eb', 'stroke-width': 3 }], ['circle', { cx: 16, cy: 22, r: 5, fill: 'none', stroke: '#2563eb', 'stroke-width': 2.5 }], ['path', { d: 'M8 33c2-5 14-5 16 0M28 18h12M28 24h12M28 30h8', stroke: '#2563eb', 'stroke-width': 2.5, fill: 'none' }]],
      // 返回
      back: [['path', { d: 'M20 12L8 24l12 12M9 24h31', stroke: '#475569', 'stroke-width': 3.5, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }]],
      // 取消（叉叉）
      x: [['path', { d: 'M12 12L36 36M36 12L12 36', stroke: '#475569', 'stroke-width': 5, fill: 'none', 'stroke-linecap': 'round' }]],
    };
    (shapes[kind] || []).forEach(([tag, attrs]) => {
      const n = doc.createElementNS(SVG_NS, tag);
      Object.keys(attrs).forEach((k) => n.setAttribute(k, String(attrs[k])));
      svg.appendChild(n);
    });
    return svg;
  }

  root.SatRouter.register({
    id: 'kiosk.verify',
    match: (url) => isCollection(url.pathname),
    enabled: (s) => isOn(s, 'kioskVerifyChooser'),
    api: [API.verifyPin, API.apollo],
    enter(ctx) {
      ensureStyle();
      let pinVisible = false;
      let chooser = null; // {m, withId}
      let firstOpenAt = 0;
      let lastErrSayAt = 0;
      let apolloShowId = null;
      const idButton = () => firstVisible(SEL.pinStep + ' ' + SEL.idBtn) || (doc.querySelector(SEL.pinStep) && doc.querySelector(SEL.pinStep).querySelector(SEL.idBtn));

      const removeReopen = () => {
        const b = doc.getElementById('sat-kiosk-reopen');
        if (b) b.remove();
      };
      const addReopen = () => {
        if (doc.getElementById('sat-kiosk-reopen')) return;
        const b = ctx.el(doc.createElement('button'));
        b.id = 'sat-kiosk-reopen';
        b.type = 'button';
        b.textContent = TEXT.reopen;
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          removeReopen();
          openChooser(true);
        });
        doc.body.appendChild(b);
      };

      function buildCards(withId, pick) {
        const wrap = doc.createElement('div');
        wrap.className = 'sat-kiosk-cards';
        const items = [
          { key: '1', value: 'pin', icon: 'pin', name: TEXT.verifyPin, desc: TEXT.verifyPinDesc, on: true },
          { key: '2', value: 'id', icon: 'id', name: TEXT.verifyId, desc: withId ? TEXT.verifyIdDesc : TEXT.verifyIdOff, on: withId },
          { key: '3', value: 'cancel', icon: 'x', name: TEXT.verifyCancel, desc: TEXT.verifyCancelDesc, on: true },
        ];
        items.forEach((it) => {
          const card = doc.createElement('div');
          card.className = 'sat-kiosk-card' + (it.on ? '' : ' sat-kiosk-card--disabled');
          card.dataset.satChoice = it.value;
          card.setAttribute('role', 'button');
          if (!it.on) card.setAttribute('aria-disabled', 'true');
          card.appendChild(svgIcon(it.icon));
          const name = doc.createElement('div');
          name.className = 'sat-kiosk-card__name';
          const k = doc.createElement('span');
          k.className = 'sat-kiosk-card__key';
          k.textContent = it.key;
          name.appendChild(k);
          name.appendChild(doc.createTextNode(it.name));
          const desc = doc.createElement('div');
          desc.className = 'sat-kiosk-card__desc';
          desc.textContent = it.desc;
          card.appendChild(name);
          card.appendChild(desc);
          if (it.on) {
            card.addEventListener('click', (e) => {
              e.stopPropagation();
              pick(it.value);
            });
          }
          wrap.appendChild(card);
        });
        return wrap;
      }

      // 客人還在勾選這次要拿的包裹：等勾選畫面關掉再出現，不要疊在一起
      let waitingPick = false;
      const picking = () => doc.documentElement && doc.documentElement.dataset.satPicking === '1';
      ctx.on(root, 'sat-pick-closed', () => {
        if (!waitingPick) return;
        waitingPick = false;
        if (ctx.alive !== false && pinEl()) openChooser(false);
      });
      ctx.on(root, 'sat-pick-opened', () => {
        // 驗證方式先出現、勾選畫面後到：先收起來，勾選完再開
        if (chooser) {
          waitingPick = true;
          chooser.m.close('deferred');
        }
      });

      async function openChooser(reopen, refresh) {
        if (chooser) return;
        if (picking()) { waitingPick = true; return; }
        const withId = !!idButton();
        const now = Date.now();
        if (!refresh) firstOpenAt = now;
        let mRef = null;
        const body = buildCards(withId, (v) => mRef && mRef.close(v));
        const options = [{ key: '1', label: TEXT.verifyPin, value: 'pin', primary: true }];
        if (withId) options.push({ key: '2', label: TEXT.verifyId, value: 'id' });
        options.push({ key: '3', label: TEXT.verifyCancel, value: 'cancel' });
        const m = openKioskModal(ctx, 'verify', {
          title: TEXT.verifyTitle,
          body,
          options,
          // 模態框開啟後 800ms 內忽略按鍵（重開時只補足剩下的時間）
          ignoreKeysMs: refresh ? Math.max(0, 800 - (now - firstOpenAt)) : 800,
        });
        mRef = m;
        chooser = { m, withId };
        // 兩種版本用不同的 key：證件鈕晚出現時要能重唸（同 key 2 秒內會被 SatSpeech 去重）
        say(ctx, withId ? TEXT.verifySayWithId : TEXT.verifySayNoId, { key: withId ? 'kiosk-verify-say-id' : 'kiosk-verify-say-noid' });
        const v = await m.result;
        chooser = null;
        if (ctx.alive === false) return;
        if (v === 'refresh') return openChooser(reopen, true);
        if (v === 'deferred') return;
        if (v === 'pin') {
          addReopen();
          decoratePinScreen();
          say(ctx, TEXT.verifyPinChosen, { key: 'kiosk-verify-pin' });
        } else if (v === 'id') {
          const b = idButton();
          if (b) {
            b.click();
            say(ctx, TEXT.verifyIdChosen, { key: 'kiosk-verify-id' });
          }
        } else if (v === 'cancel') {
          await cancelPickup();
        }
      }

      // 驗證碼頁：標題補上「無須出示身分證件」、證件鈕改字、右下角加「無攜帶證件，取消取件」
      function decoratePinScreen() {
        const pin = pinEl();
        if (!pin) return;
        pin.querySelectorAll('.sp-title-new').forEach((el) => {
          if (el.textContent.trim() === '請輸入取件驗證碼') el.textContent = TEXT.pinScreenTitle;
        });
        const idb = idButton();
        if (idb && idb.textContent.trim() !== TEXT.pinScreenIdBtn) idb.textContent = TEXT.pinScreenIdBtn;
        if (!doc.getElementById('sat-kiosk-pin-cancel')) {
          const b = ctx.el(doc.createElement('button'));
          b.id = 'sat-kiosk-pin-cancel';
          b.type = 'button';
          b.textContent = TEXT.pinScreenCancel;
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            removePinCancel();
            cancelPickup();
          });
          doc.body.appendChild(b);
        }
      }
      const removePinCancel = () => {
        const b = doc.getElementById('sat-kiosk-pin-cancel');
        if (b) b.remove();
      };

      async function cancelPickup() {
        {
          const back = firstVisible(SEL.pinBack);
          if (!back) return;
          fireClick(back);
          const ok = await waitStepChange(ctx, 'pin', 2000);
          if (!ok || ctx.alive === false || step() !== 'phone') return;
          await clearPhone(8, 40);
          if (isQueueCollection(pathname())) {
            const b = firstVisible(SEL.phoneBack);
            if (b) fireClick(b);
          }
        }
      }

      watchDom(ctx, () => {
        const pinNow = pinEl();
        if (pinNow && !pinVisible) {
          pinVisible = true;
          openChooser(false);
        } else if (!pinNow && pinVisible) {
          pinVisible = false;
          removeReopen();
          removePinCancel();
        }
        // K4／K12：證件鈕晚出現 → 啟用卡片 2，並重唸一次
        if (pinVisible && chooser && !chooser.withId && idButton()) chooser.m.close('refresh');
      });
      ctx.onApi(API.apollo, (evt) => {
        // 只記錄（除錯用）；卡片 2 是否可用一律以按鈕實際存在為準
        if (evt.phase === 'end' && evt.query && evt.query.key === 'app_conf.show_verify_with_id_card_btn' && evt.data) apolloShowId = String(evt.data.value) === 'true';
        verifyDbg.apolloShowId = apolloShowId;
      });
      // K17：只有 verify_pin 回 retcode 0 而且 result!==1 才唸「驗證碼錯誤」，其他失敗唸通用句；冷卻 5 秒
      ctx.onApi(API.verifyPin, (evt) => {
        if (evt.phase !== 'end') return;
        if (evt.retcode === 0 && evt.data && evt.data.result === 1) return;
        if (Date.now() - lastErrSayAt < 5000) return;
        lastErrSayAt = Date.now();
        say(ctx, evt.retcode === 0 ? TEXT.pinWrong : TEXT.pinFailed, { key: 'kiosk-pin-err' });
      });
      ctx.cleanup(removeReopen);
    },
  });

  // ======================================================================
  // kiosk.cash：取號前確認現金／證件（KI4）
  //   SPX Point 的步驟順序：包裹頁一出現就先問（黑色全螢幕、3 秒後才能按「足夠」），答完客人再自己按列印。
  //   安全網照舊：沒確認過（或金額／證件需求變了）就按列印 → 攔下來先問；實體 Enter 一律再問一次（K3）。
  // ======================================================================
  const verifyDbg = { apolloShowId: null };
  const cash = { bypassOnce: false, cooldownUntil: 0, swallowMouseUntil: 0, busy: false, lastPrintCtx: null, prints: 0, confirmed: null };
  const HOLD_MS = 3000;
  root.SatRouter.register({
    id: 'kiosk.cash',
    match: (url) => isCollection(url.pathname),
    enabled: (s) => isOn(s, 'kioskCashConfirm'),
    api: [API.confirmPrint, API.printExisted, API.checkPhone, API.verifyPin],
    enter(ctx) {
      ensureStyle();
      cash.bypassOnce = false;
      cash.cooldownUntil = 0;
      cash.swallowMouseUntil = 0;
      cash.busy = false;
      cash.lastPrintCtx = null;
      cash.confirmed = null; // {sig, partial, plan}：這次包裹頁已確認過的內容

      const printButton = () => {
        const page = parcelPage();
        return page ? page.querySelector(SEL.printBtn) || doc.querySelector(SEL.printBtn) : null;
      };
      // 事件掛在取號按鈕的父層 div 上
      const printParent = () => {
        const b = printButton();
        return b ? b.parentElement : null;
      };
      const hasExistingTask = () => !!(parcelPage() && parcelPage().querySelector('.sp-parcel-card.disabled'));
      const infoValues = () => {
        const page = parcelPage();
        return page ? Array.from(page.querySelectorAll('.sp-parcel-info .sp-info-value')) : [];
      };
      function gather() {
        const page = parcelPage();
        const cards = page ? Array.from(page.querySelectorAll(SEL.cards)) : [];
        const checked = [];
        cards.forEach((c, i) => c.classList.contains('checked') && checked.push(i));
        const amtEl = page && page.querySelector(SEL.amount);
        const amount = amtEl ? L.parseAmount(amtEl.textContent) : null;
        const needId = L.needsIdConfirm({ rows: flow.rows, checked, verified: flow.verified, cardCount: cards.length });
        const vals = infoValues();
        let count = vals[1] ? L.parseCount(vals[1].textContent) : null;
        if (count == null && checked.length) count = checked.length;
        return { amount, needId, count };
      }
      const isConfirmed = (info) => !!(cash.confirmed && (cash.confirmed.partial || cash.confirmed.sig === L.confirmSig(info)));

      // 包裹頁的兩個標籤改成 SPX Point 的字（離開時還原）
      function relabel() {
        const page = parcelPage();
        if (!page) return;
        const labels = page.querySelectorAll('.sp-parcel-info .sp-info-label');
        [TEXT.infoAmountLabel, TEXT.infoCountLabel].forEach((t, i) => {
          const el = labels[i];
          if (!el || el.textContent === t) return;
          if (el.dataset.satOrigLabel === undefined) el.dataset.satOrigLabel = el.textContent;
          el.textContent = t;
        });
      }
      function unlabel() {
        doc.querySelectorAll('[data-sat-orig-label]').forEach((el) => {
          el.textContent = el.dataset.satOrigLabel;
          delete el.dataset.satOrigLabel;
        });
      }
      doc.documentElement.classList.add('sat-kiosk-parcel-tweaks');
      ctx.cleanup(() => {
        doc.documentElement.classList.remove('sat-kiosk-parcel-tweaks');
        unlabel();
      });

      // K12：先重新查詢父層並確認 isConnected，再設旗標，在 try/finally 裡 dispatch
      function doPrint() {
        const parent = printParent();
        if (!parent || !parent.isConnected) return false;
        cash.bypassOnce = true;
        try {
          fireMouseUp(parent);
        } finally {
          cash.bypassOnce = false;
        }
        cash.cooldownUntil = Date.now() + 3000;
        return true;
      }
      function ask(q, info, plan) {
        const s = ctx.settings;
        const timeoutMs = Math.max(10, Math.min(35, Number(s.kioskConfirmTimeoutSec) || 20)) * 1000;
        const amt = info.amount != null ? String(Math.round(info.amount * 100) / 100) : '';
        let cfg;
        if (q === 'cash') {
          const partialOk = L.partialAllowed(info.count);
          const options = [
            { key: '1', label: TEXT.cashOk, value: 'ok', primary: true, tone: 'blue', holdMs: HOLD_MS },
            { key: '2', label: TEXT.cashNo, value: 'no', tone: 'red' },
          ];
          if (partialOk) options.push({ key: '3', label: TEXT.cashPartial, value: 'partial', tone: 'orange', holdMs: HOLD_MS });
          cfg = { title: TEXT.cashTitle, body: TEXT.cashBody(amt, info.count), options };
          say(ctx, TEXT.cashSay(amt, partialOk), { key: 'kiosk-cash-q' });
        } else if (q === 'id') {
          cfg = {
            title: TEXT.idTitle,
            body: '',
            options: [
              { key: '1', label: TEXT.idOk, value: 'ok', primary: true, tone: 'blue', holdMs: HOLD_MS },
              { key: '2', label: TEXT.idNo, value: 'no', tone: 'red' },
            ],
          };
          say(ctx, TEXT.idSay(plan.includes('cash')), { key: 'kiosk-id-q' });
        } else {
          cfg = {
            title: TEXT.plainTitle,
            body: TEXT.plainBody,
            options: [
              { key: '1', label: TEXT.plainOk, value: 'ok', primary: true, tone: 'blue' },
              { key: '2', label: TEXT.plainNo, value: 'no', tone: 'red' },
            ],
          };
          say(ctx, TEXT.plainSay, { key: 'kiosk-plain-q' });
        }
        cfg.variant = 'dark';
        // 逾時＝取消取號（絕不在逾時時自動取號）
        cfg.timeoutMs = timeoutMs;
        cfg.timeoutValue = 'timeout';
        cfg.timeoutLabel = '取消';
        return openKioskModal(ctx, 'cash', cfg).result;
      }
      // 「不足／未帶」：紅字提示，5 秒後回首頁（按 1／Enter 可以馬上回去）
      function showNotEnough(q) {
        say(ctx, q === 'id' ? TEXT.idNoSay : TEXT.cashNoSay, { key: 'kiosk-cash-no' });
        return openKioskModal(ctx, 'cash', {
          title: q === 'id' ? TEXT.idNoTitle : TEXT.cashNoTitle,
          body: '',
          variant: ['dark', 'alert', 'nobtn'],
          options: [{ key: '1', label: TEXT.backHomeLabel, value: 'home', primary: true }],
          timeoutMs: 5000,
          timeoutValue: 'home',
          timeoutLabel: TEXT.backHomeLabel,
        }).result;
      }
      // 「非全領」：請列印後至櫃檯告知；「已了解」3 秒後才能按，10 秒後自動回包裹資訊
      function showPartial() {
        say(ctx, TEXT.cashPartialSay, { key: 'kiosk-cash-partial' });
        return openKioskModal(ctx, 'cash', {
          title: TEXT.partialLines[0],
          body: [TEXT.partialLines[1], TEXT.partialThanks],
          variant: ['dark', 'partial'],
          options: [{ key: '1', label: TEXT.partialOk, value: 'ok', primary: true, tone: 'blue', holdMs: HOLD_MS }],
          timeoutMs: 10000,
          timeoutValue: 'ok',
          timeoutLabel: TEXT.partialBackLabel,
        }).result;
      }
      // mode：'arrival'（包裹頁一出現；答完不取號，讓客人自己按）| 'print'（客人按了列印被攔下；答完代按一次）
      async function runFlow(plan, info, mode, printCtx) {
        cash.busy = true;
        const href = String(root.location.href);
        const samePage = () => String(root.location.href) === href && step() === 'parcel';
        try {
          let partial = false;
          for (const q of plan) {
            const ans = await ask(q, info, plan);
            cash.cooldownUntil = Math.max(cash.cooldownUntil, Date.now() + 1500); // 做出選擇後 1.5 秒內不再接受取號
            if (ctx.alive === false || ans === 'aborted') return;
            if (ans === 'timeout') {
              // 逾時動作執行前，再確認一次頁面和步驟沒變（K10）
              if (samePage()) await goHome(ctx);
              return;
            }
            if (ans === 'no') {
              if (q === 'plain') return;
              const v = await showNotEnough(q);
              if (ctx.alive !== false && v === 'home' && samePage()) await goHome(ctx);
              return;
            }
            if (ans === 'partial') {
              partial = true;
              const v = await showPartial();
              if (ctx.alive === false || v === 'aborted') return;
            }
            if (ans !== 'ok' && ans !== 'partial') return;
          }
          if (!samePage()) return;
          if (mode === 'arrival') {
            cash.confirmed = { sig: L.confirmSig(info), partial, plan: plan.slice() };
            return;
          }
          cash.lastPrintCtx = printCtx || { cash: plan.includes('cash'), id: plan.includes('id') };
          doPrint();
        } finally {
          cash.busy = false;
        }
      }
      cashRequest = (o) => {
        if (!ctx.alive || cash.busy || Date.now() < cash.cooldownUntil || step() !== 'parcel') return;
        const info = gather();
        // 包裹頁一進來已確認過：實體 Enter 仍然要再按一次 1 才取號（K3）
        const done = isConfirmed(info);
        const plan = done ? ['plain'] : L.planQuestions({ amount: info.amount, needId: info.needId, fromEnter: !!(o && o.fromEnter) });
        const printCtx = done ? { cash: cash.confirmed.plan.includes('cash'), id: cash.confirmed.plan.includes('id') } : null;
        if (plan.length) runFlow(plan, info, 'print', printCtx);
      };
      ctx.cleanup(() => (cashRequest = null));

      // 包裹頁一出現就先問（勾選畫面開著時等它關掉；已有任務＝重印，不問）
      let parcelSeen = false;
      let arrivalTimer = null;
      let waitingPick = false;
      const picking = () => doc.documentElement && doc.documentElement.dataset.satPicking === '1';
      function arrival() {
        arrivalTimer = null;
        if (ctx.alive === false || step() !== 'parcel' || cash.busy || cash.confirmed) return;
        if (picking()) {
          waitingPick = true;
          return;
        }
        if (root.SatUI && root.SatUI.isConfirmOpen()) return;
        if (hasExistingTask()) return;
        const info = gather();
        if (info.amount == null) {
          arrivalTimer = ctx.timeout(arrival, 300); // 金額還沒畫出來
          return;
        }
        const plan = L.planQuestions({ amount: info.amount, needId: info.needId, fromEnter: false });
        if (!plan.length) {
          say(ctx, TEXT.parcelSayPlain, { key: 'kiosk-parcel-plain' });
          return;
        }
        runFlow(plan, info, 'arrival');
      }
      ctx.on(root, 'sat-pick-closed', () => {
        if (!waitingPick) return;
        waitingPick = false;
        if (!arrivalTimer) arrivalTimer = ctx.timeout(arrival, 400);
      });
      watchDom(ctx, () => {
        const on = step() === 'parcel';
        if (on) relabel();
        if (on && !parcelSeen) {
          parcelSeen = true;
          cash.confirmed = null;
          if (!arrivalTimer) arrivalTimer = ctx.timeout(arrival, 400);
        } else if (!on && parcelSeen && step() !== 'printing') {
          parcelSeen = false;
          cash.confirmed = null;
          waitingPick = false;
        }
      });

      const onPtr = (e) => {
        const parent = printParent();
        if (!parent || !e.target || !parent.contains(e.target)) return;
        if (cash.bypassOnce) return; // 我們自己送的那一次：放行（旗標由 doPrint 的 finally 重設）
        if (e.type === 'mouseup' && Date.now() < cash.swallowMouseUntil) return swallow(e);
        if (cash.busy || Date.now() < cash.cooldownUntil) return swallow(e);
        const btn = printButton();
        if (hasExistingTask() || (btn && (btn.disabled || btn.classList.contains('disabled')))) {
          cash.lastPrintCtx = { cash: false, id: false };
          return; // 重印或按鈕停用：放行，不攔
        }
        const info = gather();
        if (isConfirmed(info)) {
          // 包裹頁一進來已經確認過，而且金額／證件需求沒變：照 SPX 原生流程直接送出
          cash.lastPrintCtx = { cash: cash.confirmed.plan.includes('cash'), id: cash.confirmed.plan.includes('id') };
          return;
        }
        const plan = L.planQuestions({ amount: info.amount, needId: info.needId, fromEnter: false });
        if (!plan.length) {
          cash.lastPrintCtx = { cash: false, id: false };
          return; // 0 元而且不需要證件：照 SPX 原生流程直接送出
        }
        swallow(e);
        if (e.type === 'touchend') cash.swallowMouseUntil = Date.now() + 600; // 觸控後瀏覽器補發的 mouseup 也吞掉
        runFlow(plan, info, 'print');
      };
      ctx.on(doc, 'mouseup', onPtr, true);
      ctx.on(doc, 'touchend', onPtr, true);

      // K6／K13：confirm_print／print_existed_task 成功 → 播成功句（排隊、自助兩種模式都適用）
      const onPrinted = (evt) => {
        if (evt.phase !== 'end' || evt.retcode !== 0) return;
        cash.prints++;
        say(ctx, L.successSentence(cash.lastPrintCtx || {}), { key: 'kiosk-print-ok' });
        cash.lastPrintCtx = null;
      };
      ctx.onApi(API.confirmPrint, onPrinted);
      ctx.onApi(API.printExisted, onPrinted);
    },
  });

  // ======================================================================
  // kiosk.home：首頁文案（KI6）
  // ======================================================================
  root.SatRouter.register({
    id: 'kiosk.home',
    match: (url) => isHome(url.pathname),
    enabled: (s) => isOn(s, 'kioskHomeTextsEnabled'),
    enter(ctx) {
      ensureStyle();
      let mo = null;
      let observed = null;
      const landing = () => doc.querySelector('section.check-in-homepage-landing');
      function setText(el, v) {
        if (!el) return;
        const cur = el.textContent;
        if (!v) {
          if (el.dataset.satOrig !== undefined) {
            if (cur !== el.dataset.satOrig) el.textContent = el.dataset.satOrig;
            delete el.dataset.satOrig;
          }
          return;
        }
        // SPX 重新渲染（例如切換語言）寫入新的原文 → 更新保存的原文
        if (el.dataset.satOrig === undefined || (cur !== v && cur !== el.dataset.satOrig)) el.dataset.satOrig = cur;
        if (cur !== v) el.textContent = v;
      }
      function apply() {
        const sec = landing();
        if (!sec) return;
        const tx = L.normalizeHomeTexts(ctx.settings.kioskHomeTexts);
        const title = sec.querySelector(':scope > p.title') || sec.querySelector('p.title');
        setText(title, tx.title);
        let notice = doc.getElementById('sat-kiosk-home-notice');
        if (tx.notice && title) {
          if (!notice) {
            notice = doc.createElement('p');
            notice.id = 'sat-kiosk-home-notice';
          }
          if (notice.textContent !== tx.notice) notice.textContent = tx.notice;
          if (title.nextSibling !== notice) title.after(notice);
        } else if (notice) notice.remove();
        sec.querySelectorAll('.panel .box-item').forEach((card) => {
          const use = card.querySelector('use');
          const key = use ? L.iconKeyFromHref(use.getAttribute('xlink:href') || use.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || use.getAttribute('href')) : null;
          if (!key) return;
          setText(card.querySelector('.content .name'), tx[key].name);
          setText(card.querySelector('.content .describe'), tx[key].describe);
        });
        observe(sec);
      }
      function observe(sec) {
        if (observed === sec || !root.MutationObserver) return;
        if (mo) mo.disconnect();
        observed = sec;
        mo = new root.MutationObserver(() => ctx.raf(apply));
        mo.observe(sec, { characterData: true, childList: true, subtree: true });
      }
      function restore() {
        if (mo) mo.disconnect();
        mo = null;
        observed = null;
        doc.querySelectorAll('[data-sat-orig]').forEach((el) => {
          el.textContent = el.dataset.satOrig;
          delete el.dataset.satOrig;
        });
        const n = doc.getElementById('sat-kiosk-home-notice');
        if (n) n.remove();
      }
      ctx.requireSelectors(['section.check-in-homepage-landing'], { timeoutMs: tune().requireMs || 8000 }).then((ok) => ok && apply());
      ctx.onDom(apply); // landing 整個被換掉時重新套用
      ctx.cleanup(restore);
      this._apply = apply;
    },
    onSettings(changes, ctx) {
      if (changes.kioskHomeTexts && ctx.alive) {
        const sec = doc.querySelector('section.check-in-homepage-landing');
        if (sec) {
          // 重新套用：先還原再寫，避免殘留舊欄位
          sec.querySelectorAll('[data-sat-orig]').forEach((el) => {
            el.textContent = el.dataset.satOrig;
            delete el.dataset.satOrig;
          });
        }
        if (typeof this._apply === 'function') this._apply();
      }
    },
  });

  // ======================================================================
  // kiosk.closing：營業時間、打烊倒數、打烊遮罩（KI5；從 content.js 搬過來）
  // ======================================================================
  let overlayTestTimer = null;
  function removeKioskOverlay(onlyMode) {
    const ov = doc.getElementById('kiosk-overlay');
    if (!ov) return;
    if (onlyMode && ov.dataset.satMode !== onlyMode) return;
    ov.remove();
    if (ov.dataset.satMode === 'test') {
      clearTimeout(overlayTestTimer);
      overlayTestTimer = null;
    }
  }
  // 自己畫的「打烊吊牌」小圖（不用任何外部圖片）
  function closedArt() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 120 120');
    svg.setAttribute('class', 'sat-kiosk-overlay__art');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const e = doc.createElementNS(NS, tag);
      Object.keys(attrs).forEach((k) => e.setAttribute(k, attrs[k]));
      svg.appendChild(e);
      return e;
    };
    add('path', { d: 'M40 44 L60 14 L80 44', fill: 'none', stroke: '#fff', 'stroke-width': '4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    add('circle', { cx: '60', cy: '14', r: '5', fill: '#fff' });
    add('rect', { x: '14', y: '44', width: '92', height: '58', rx: '12', fill: '#ee4d2d', stroke: '#fff', 'stroke-width': '4' });
    const tx = add('text', { x: '60', y: '82', 'text-anchor': 'middle', 'font-size': '26', 'font-weight': '900', fill: '#fff', 'font-family': 'system-ui,sans-serif' });
    tx.textContent = 'CLOSED';
    tx.setAttribute('textLength', '76');
    tx.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    return svg;
  }
  function createKioskOverlay(mode, info) {
    ensureStyle();
    let ov = doc.getElementById('kiosk-overlay');
    const s = root.SatRouter.settings() || (root.SatSettings ? root.SatSettings.defaults() : {});
    const openT = H.parseHHMM(s.kioskOpenTime) == null ? H.DEFAULT_OPEN : s.kioskOpenTime;
    const closeT = H.parseHHMM(s.kioskCloseTime) == null ? H.DEFAULT_CLOSE : s.kioskCloseTime;
    // 打烊後：「今日營業到此結束／謝謝您的光臨」；開店前：「尚未開始營業／請依營業時間再度光臨」
    const st = info && info.state;
    let beforeOpen = false;
    if (st && !st.open && !st.allDay && st.nextCloseAt) {
      const lastClose = new Date(st.nextCloseAt - 86400000);
      beforeOpen = lastClose.toDateString() !== new Date(clock()).toDateString();
    }
    const custom = L.clampText(s.kioskClosedText, 40);
    const lines = beforeOpen
      ? ['尚未開始營業', '請依營業時間再度光臨']
      : (custom && custom !== '已打烊，謝謝光臨' ? [custom] : ['今日營業到此結束', '謝謝您的光臨']);
    const hoursLine = '營業時間：' + H.rangeText(openT, closeT).replace('–', '~');
    if (!ov) {
      ov = doc.createElement('div');
      ov.id = 'kiosk-overlay';
      (doc.body || doc.documentElement).appendChild(ov);
    }
    ov.dataset.satMode = mode;
    const sig = JSON.stringify([lines, hoursLine]);
    if (ov.dataset.satSig === sig) return ov;
    ov.dataset.satSig = sig;
    const nodes = lines.map((t, i) => {
      const p = doc.createElement('p');
      p.textContent = t;
      if (i > 0) p.className = 'sat-kiosk-overlay__sub';
      return p;
    });
    const hp = doc.createElement('p');
    hp.className = 'sat-kiosk-overlay__hours';
    hp.textContent = hoursLine;
    ov.replaceChildren(...nodes, closedArt(), hp);
    return ov;
  }
  // 測試打烊畫面：切換；15 秒後自動關閉
  function toggleTestOverlay() {
    const ov = doc.getElementById('kiosk-overlay');
    if (ov) {
      removeKioskOverlay();
      return false;
    }
    createKioskOverlay('test', null);
    clearTimeout(overlayTestTimer);
    overlayTestTimer = setTimeout(() => {
      overlayTestTimer = null;
      removeKioskOverlay('test');
      recheck();
    }, tune().testOverlayMs || 15000);
    return true;
  }

  const closing = { tick: null };
  function recheck() {
    if (typeof closing.tick === 'function') closing.tick();
  }
  const TTS_DONE_KEY = 'sat.kiosk.ttsDone';
  function ttsDone() {
    try {
      const v = JSON.parse(root.sessionStorage.getItem(TTS_DONE_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (_) {
      return [];
    }
  }
  function markTtsDone(key) {
    try {
      const list = ttsDone().filter((k) => k !== key);
      list.push(key);
      root.sessionStorage.setItem(TTS_DONE_KEY, JSON.stringify(list.slice(-20)));
    } catch (_) {
      /* 忽略 */
    }
  }

  root.SatRouter.register({
    id: 'kiosk.closing',
    // 範圍由 kioskOverlayScope 決定：all＝所有 SPX 分頁（維持現狀）；橫幅只在報到機首頁
    match: () => true,
    enabled: (s) => isOn(s, 'kioskClosingNotice'),
    enter(ctx) {
      ensureStyle();
      let timer = null;
      let lastActivityAt = 0;
      let warned = false;
      const mark = (e) => {
        if (e.isTrusted) lastActivityAt = Date.now();
      };
      ['pointerdown', 'touchstart', 'keydown'].forEach((t) => ctx.on(doc, t, mark, true));

      function renderBanner(warnText, hoursText, cls) {
        let b = doc.getElementById('sat-kiosk-hours');
        if (!b) {
          b = ctx.el(doc.createElement('div'));
          b.id = 'sat-kiosk-hours';
          b.setAttribute('role', 'status');
          const w = doc.createElement('div');
          w.className = 'sat-kiosk-hours__warn';
          const h = doc.createElement('div');
          h.className = 'sat-kiosk-hours__time';
          b.append(w, h);
          doc.body.appendChild(b);
        }
        const c = cls ? 'sat-kiosk-hours--' + cls : '';
        if (b.className !== c) b.className = c;
        const w = b.querySelector('.sat-kiosk-hours__warn');
        const h = b.querySelector('.sat-kiosk-hours__time');
        if (w.textContent !== warnText) w.textContent = warnText;
        if (h.textContent !== hoursText) h.textContent = hoursText;
      }
      const removeBanner = () => {
        const b = doc.getElementById('sat-kiosk-hours');
        if (b) b.remove();
      };

      function tick() {
        clearTimeout(timer);
        if (ctx.alive === false) return;
        const s = ctx.settings;
        const t = clock();
        const st = H.kioskState(t, s.kioskOpenTime, s.kioskCloseTime, s.kioskClosingWarnMin);
        if (st.warnings.length && !warned) {
          warned = true;
          if (root.console) root.console.warn('[kiosk] ' + st.warnings.join('；'));
        }
        const p = pathname();
        const onKiosk = isKiosk(p);
        const onHome = isHome(p) || (isSelfCollection(p) && step() === 'phone' && phoneFilled() === 0);
        const overrideUntil = Number(s.kioskOverrideUntil) || 0;
        const paused = overrideUntil > t;
        const range = H.rangeText(st.openTime, st.closeTime);
        // 橫幅：只在報到機首頁（跟 SPX Point 一樣掛在 check-in-homepage-landing 那頁）；
        // 電話／驗證碼／包裹／列印步驟都不顯示，避免蓋住 SPX 底部的「包裹數」與「下一步：列印取件報到單」
        if (isHome(p)) {
          const hoursText = '營業時間：' + range.replace('–', '~');
          if (paused) renderBanner('', hoursText + ' ' + TEXT.paused, 'paused');
          else if (!st.open) renderBanner('', hoursText, '');
          else if (st.warn) renderBanner('⚠️距離打烊時間剩餘' + Math.max(1, Math.ceil(st.msToClose / 60000)) + '分鐘⚠️', hoursText, 'warn');
          else renderBanner('', hoursText, '');
        } else removeBanner();
        // 遮罩
        const lastCloseAt = st.open || st.allDay ? null : st.nextCloseAt - 86400000;
        let decision;
        if (s.kioskOverlayScope === 'kiosk' && !onKiosk) decision = 'hide';
        else
          decision = L.closingDecision({
            state: st,
            now: t,
            overrideUntil,
            onHome,
            onKioskRoute: onKiosk,
            lastActivityAt: lastActivityAt ? t - (Date.now() - lastActivityAt) : 0,
            closedAt: lastCloseAt,
            idleMs: tune().idleMs || 60000,
            deferMaxMs: tune().closeDeferMaxMs || 120000,
          });
        const cur = doc.getElementById('kiosk-overlay');
        if (decision === 'show') {
          if (!cur || cur.dataset.satMode !== 'test') createKioskOverlay('closed', { state: st });
        } else if (decision === 'hide') removeKioskOverlay('closed');
        // 語音（只在報到機頁；店員暫停中不播）
        if (onKiosk && !paused) {
          const items = L.closingSpeech({ state: st, done: ttsDone(), dateKey: L.dateKey(new Date(t)) });
          items.forEach((it) => {
            if (it.event === 'closed' && decision !== 'show') return; // 遮罩真的出現時才播
            markTtsDone(it.key);
            say(ctx, it.text, { key: 'kiosk-closing-' + it.event });
          });
        }
        // 一般每 30 秒；倒數或延後遮罩期間每秒
        const fast = (st.open && st.warn) || decision === 'defer' || (st.open && st.msToClose != null && st.msToClose <= 30000);
        timer = ctx.timeout(tick, fast ? 1000 : 30000);
      }
      closing.tick = tick;
      ctx.cleanup(() => {
        if (closing.tick === tick) closing.tick = null;
        removeBanner();
        removeKioskOverlay('closed');
      });
      tick();
    },
    onSettings(changes, ctx) {
      if (ctx.alive) recheck();
    },
    onRoute() {
      recheck();
    },
  });

  // ---------- 訊息（popup 測試鈕、background 鬧鐘） ----------
  function whenBody(fn) {
    if (doc.body) return fn();
    doc.addEventListener('DOMContentLoaded', () => fn(), { once: true });
  }
  try {
    if (root.chrome && root.chrome.runtime && root.chrome.runtime.onMessage) {
      root.chrome.runtime.onMessage.addListener((request) => {
        const a = request && request.action;
        if (a === 'toggleKioskOverlay') whenBody(toggleTestOverlay);
        else if (a === 'kioskRecheck' || a === 'showKioskOverlay' || a === 'hideKioskOverlay') whenBody(recheck);
      });
    }
  } catch (e) {
    if (root.console) root.console.warn('[kiosk] 無法註冊訊息監聽', e);
  }

  root.SatKiosk = Object.freeze({
    recheck,
    toggleTestOverlay,
    _debug: () => ({
      bypassOnce: cash.bypassOnce,
      cashBusy: cash.busy,
      prints: cash.prints,
      lock: !!kb.lock,
      autoCount: kb.autoCount,
      parcelShownAt: kb.parcelShownAt,
      flow: { rows: flow.rows, verifyResult: flow.verifyResult, pinAction: flow.pinAction, verified: flow.verified },
      modal: modal ? modal.owner : null,
      apolloShowId: verifyDbg.apolloShowId,
      step: step(),
    }),
    _closeModal: closeModal,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

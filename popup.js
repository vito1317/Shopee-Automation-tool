// popup.js — 設定列由 core/settings.js 的設定表（SAT_SETTINGS）產生；預設值也一律來自設定表。
// 舊的開關保留原本的 id（例如 featureTTSSwitch），新設定依 popup.card／order 產生到 [data-sat-render="<card>"]。
document.addEventListener('DOMContentLoaded', () => {
    const Settings = window.SatSettings;
    const TABLE = window.SAT_SETTINGS || {};

    // 舊版手寫開關的 id（保留，避免使用者習慣與既有測試失效）
    const LEGACY_IDS = {
        masterEnabled: 'masterSwitch',
        kioskModeEnabled: 'kioskModeSwitch',
        featureQueueingEnabled: 'featureQueueingSwitch',
        featureQueueingAction: 'featureQueueingActionSwitch',
        featureCheckoutEnabled: 'featureCheckoutSwitch',
        featureTTSEnabled: 'featureTTSSwitch',
        featureTTSLocationEnabled: 'featureTTSLocationSwitch',
        featureTTSAmountEnabled: 'featureTTSAmountSwitch',
        featureTTSAppearanceEnabled: 'featureTTSAppearanceSwitch',
        featureTTSCabinetCountEnabled: 'featureTTSCabinetCountSwitch',
        featureTTSRecycleSlipEnabled: 'featureTTSRecycleSlipSwitch',
        featureTTSIdSignEnabled: 'featureTTSIdSignSwitch',
        featureNextDayEnabled: 'featureNextDaySwitch',
        featureNextDayAutoStartEnabled: 'featureNextDayAutoStartSwitch',
        featureOneItemPerBoxEnabled: 'featureOneItemPerBoxSwitch',
        featureNextDayAutoScanEnabled: 'featureNextDayAutoScanSwitch',
        featureNextDayNDDModeEnabled: 'featureNextDayNDDModeSwitch',
        featureToAutoScanEnabled: 'featureToAutoScanSwitch',
        featureFileScanEnabled: 'featureFileScanSwitch',
        featureReceiptBatchEnabled: 'featureReceiptBatchSwitch'
    };
    // 沿用舊版 popup 的說明文字
    const LABELS = {
        featureTTSEnabled: 'TTS 語音播報',
        featureTTSLocationEnabled: '播報櫃位/末三碼',
        featureTTSAppearanceEnabled: '包裹外觀（AI 影像，本機分析）',
        featureTTSIdSignEnabled: '要看證件時提醒「請出示證件並簽名」',
        featureTTSRecycleSlipEnabled: '提醒「號碼單請放入回收籃」',
        featureFileScanEnabled: '自動刷取電子檔',
        featureNextDayAutoScanEnabled: '隔日自動刷件',
        featureNextDayNDDModeEnabled: '使用NDD模式',
        featureToAutoScanEnabled: 'TO單自動刷取'
    };
    const OPTION_LABELS = {
        checkoutMode: { immediate: '立即', countdown: '倒數', focus: '只聚焦' },
        nextDayPackMode: { box9999: '裸箱（BOX9999）', smart: '智慧（RFID 自動分流）', manual: '手動' },
        kioskOverlayScope: { all: '所有 SPX 分頁', kiosk: '只遮報到機頁' },
        missedScanWeekday: { 0: '星期日', 1: '星期一', 2: '星期二', 3: '星期三', 4: '星期四', 5: '星期五', 6: '星期六' }
    };
    const CARDS = ['kiosk', 'automation', 'assistance', 'packing', 'printing', 'insight'];
    const KIOSK_PAUSE_MS = 30 * 60 * 1000;
    const PRINTER_CONF_URL = 'https://sp.spx.shopee.tw/printer-management/printer-config#sat-printer-wizard';

    const controls = {}; // key → { el, meta }
    const otherFeaturesContainer = document.getElementById('other-features-container');
    const testKioskButton = document.getElementById('testKioskButton');
    const kioskStatus = document.getElementById('kioskStatus');

    function metaOf(key) {
        return Settings ? Settings.meta(key) : TABLE[key];
    }
    function popupOf(key) {
        const m = metaOf(key);
        return (m && m.popup && typeof m.popup === 'object') ? m.popup : {};
    }
    function ancestors(key) {
        return Settings ? Settings.ancestors(key) : [];
    }
    function isKioskKey(key) {
        const m = metaOf(key);
        return !!(m && (m.group === 'kiosk' || popupOf(key).kioskChild));
    }

    function saveState(key, value) {
        if (Settings) return Settings.set(key, value);
        chrome.storage.sync.set({ [key]: value });
        return Promise.resolve({ ok: true, value });
    }

    function getTodayString() {
        const today = new Date();
        return today.toISOString().split('T')[0];
    }

    function controlValue(key) {
        const c = controls[key];
        if (!c) return undefined;
        if (c.meta.type === 'bool') return !!c.el.checked;
        return c.value;
    }

    function setControlValue(key, value) {
        const c = controls[key];
        if (!c) return;
        c.value = value;
        const t = c.meta.type;
        if (t === 'bool') c.el.checked = !!value;
        else if (c.readonly) c.el.textContent = value ? String(value) : '（未設定）';
        else c.el.value = value == null ? '' : String(value);
    }

    function el(tag, attrs, text) {
        const node = document.createElement(tag);
        Object.keys(attrs || {}).forEach(k => {
            if (k === 'className') node.className = attrs[k];
            else node.setAttribute(k, attrs[k]);
        });
        if (text != null) node.textContent = text;
        return node;
    }

    // 一列設定：bool → 開關；int/number → 數字框；time → 時間；text → 文字；select → 下拉；readonly → 純文字
    function buildRow(key) {
        const m = metaOf(key);
        const p = popupOf(key);
        const depth = ancestors(key).filter(k => k !== 'kioskModeEnabled').length;
        const row = el('div', { className: 'setting' + (depth >= 1 ? ' sub-setting' : '') + (depth >= 2 ? ' sub-sub-setting' : ''), 'data-key': key });
        if (!m.parent && m.group) row.setAttribute('data-parent-group', m.group);
        if (m.parent) row.setAttribute('data-parent-key', m.parent);
        row.appendChild(el('span', { className: 'setting-label' }, LABELS[key] || m.label_zh || key));

        const id = LEGACY_IDS[key] || ('sat-' + key);
        let input;
        const c = { meta: m, value: m.default, readonly: !!p.readonly };
        if (p.readonly) {
            input = el('span', { className: 'sat-readonly', id });
        } else if (m.type === 'bool') {
            const sw = el('label', { className: 'switch' + (depth >= 1 ? ' small-switch' : '') });
            input = el('input', { type: 'checkbox', id });
            sw.appendChild(input);
            sw.appendChild(el('span', { className: 'slider round' }));
            row.appendChild(sw);
        } else if (m.type === 'select') {
            input = el('select', { id, className: 'sat-input' });
            (m.options || []).forEach(o => {
                const labels = OPTION_LABELS[key] || {};
                input.appendChild(el('option', { value: String(o) }, labels[o] != null ? labels[o] : String(o)));
            });
        } else if (m.type === 'int' || m.type === 'number') {
            input = el('input', { type: 'number', id, className: 'sat-input sat-input--num' });
            if (typeof m.min === 'number') input.setAttribute('min', String(m.min));
            if (typeof m.max === 'number') input.setAttribute('max', String(m.max));
            input.setAttribute('step', String(typeof m.step === 'number' ? m.step : (m.type === 'int' ? 1 : 0.1)));
        } else if (m.type === 'time') {
            input = el('input', { type: 'time', id, className: 'sat-input' });
        } else {
            input = el('input', { type: 'text', id, className: 'sat-input', spellcheck: 'false', autocomplete: 'off' });
        }
        if (m.type !== 'bool' || p.readonly) row.appendChild(input);
        input.setAttribute('data-key', key);
        c.el = input;
        c.row = row;
        controls[key] = c;
        return row;
    }

    // 依 card／order 產生；advanced 收進「進階」摺疊區；hidden、header 不產生
    function renderCards() {
        if (!Settings) return;
        CARDS.forEach(card => {
            const host = document.querySelector('[data-sat-render="' + card + '"]');
            if (!host) return;
            const keys = Settings.keys().filter(k => {
                const p = popupOf(k);
                return p.card === card && !p.hidden && !p.header;
            }).sort((a, b) => (popupOf(a).order || 0) - (popupOf(b).order || 0));
            let adv = null;
            keys.forEach(k => {
                const row = buildRow(k);
                if (popupOf(k).advanced) {
                    if (!adv) {
                        adv = el('details', { className: 'sat-advanced' });
                        adv.appendChild(el('summary', {}, '進階'));
                    }
                    adv.appendChild(row);
                } else {
                    host.appendChild(row);
                }
            });
            if (adv) host.appendChild(adv);
        });
        controls.masterEnabled = { el: document.getElementById('masterSwitch'), meta: metaOf('masterEnabled') };
        controls.kioskModeEnabled = { el: document.getElementById('kioskModeSwitch'), meta: metaOf('kioskModeEnabled') };
    }

    // 卡片總開關只切換舊版 popup 原本就會一起切換的那幾個開關（LEGACY_IDS 中有 group 的第一層開關）。
    // 新功能預設關閉且不會在午夜重置，不能被卡片總開關一次打開。
    function groupKeys(group) {
        return Object.keys(controls).filter(k => {
            const m = controls[k].meta;
            return m && m.group === group && !m.parent && m.type === 'bool' && !controls[k].readonly
                && Object.prototype.hasOwnProperty.call(LEGACY_IDS, k);
        });
    }

    // 沒有可切換開關的卡片（例如列印、資訊）隱藏卡片總開關，避免一次打開全部新功能
    function hideEmptyGroupToggles() {
        document.querySelectorAll('.feature-group-toggle').forEach(groupToggle => {
            if (groupKeys(groupToggle.dataset.group).length) return;
            groupToggle.disabled = true;
            const box = groupToggle.closest ? groupToggle.closest('.feature-card__toggle-container') : null;
            const target = box || groupToggle;
            target.hidden = true;
            if (target.style) target.style.display = 'none'; // CSS 的 display 會蓋過 hidden 屬性
        });
    }

    function chainOn(key) {
        return ancestors(key).every(a => (a === 'masterEnabled' || a === 'kioskModeEnabled') ? true : controlValue(a) === true);
    }

    function updateUI() {
        const kioskModeOn = !!controls.kioskModeEnabled.el.checked;
        const master = controls.masterEnabled.el;

        otherFeaturesContainer.style.display = kioskModeOn ? 'none' : '';
        master.disabled = kioskModeOn;
        if (kioskModeOn) master.checked = false;
        const masterOn = !!master.checked;

        document.getElementById('masterStatusText').textContent = masterOn ? '所有功能已啟用' : '所有功能已停用';

        Object.keys(controls).forEach(key => {
            if (key === 'masterEnabled' || key === 'kioskModeEnabled') return;
            const c = controls[key];
            if (!c.el) return;
            // 報到機子項：報到機模式關或上層關 → 停用；一般功能：報到機模式開、總開關關或上層關 → 停用
            const isDisabled = isKioskKey(key)
                ? (!kioskModeOn || !chainOn(key))
                : (kioskModeOn || !masterOn || !chainOn(key));
            if (c.row && c.row.classList) c.row.classList.toggle('disabled', isDisabled);
            c.el.disabled = isDisabled;
        });

        document.querySelectorAll('.feature-group-toggle').forEach(groupToggle => {
            const keys = groupKeys(groupToggle.dataset.group);
            groupToggle.checked = keys.some(k => controls[k].el.checked);
            groupToggle.disabled = !keys.length || kioskModeOn || !masterOn;
        });
    }

    function loadStatesAndInit() {
        const today = getTodayString();
        chrome.storage.local.get('lastAuthDate', ({ lastAuthDate }) => {
            const authIsValid = lastAuthDate === today;
            const apply = (data) => {
                Object.keys(controls).forEach(key => {
                    if (key === 'masterEnabled') return;
                    setControlValue(key, data[key]);
                });
                let masterState = !!data.masterEnabled;
                if (masterState && !authIsValid) {
                    masterState = false;
                    saveState('masterEnabled', false);
                }
                controls.masterEnabled.el.checked = masterState;
                updateUI();
            };
            // 未存過的 key 照設定表預設（SatSettings.load 會合併 defaults、sync、local 並 clamp）
            if (Settings) Settings.load().then(apply, () => apply(Settings.defaults()));
            else chrome.storage.sync.get(Object.keys(controls), apply);
        });
    }

    renderCards();
    hideEmptyGroupToggles();

    const version = (chrome.runtime && chrome.runtime.getManifest) ? chrome.runtime.getManifest().version : '';
    const versionEl = document.getElementById('satVersion');
    if (versionEl) versionEl.textContent = version ? 'v' + version : '';

    controls.masterEnabled.el.addEventListener('change', (event) => {
        const isTryingToEnable = event.target.checked;
        if (isTryingToEnable) {
            const today = getTodayString();
            chrome.storage.local.set({ lastAuthDate: today }, () => {
                saveState('masterEnabled', true);
                updateUI();
            });
        } else {
            saveState('masterEnabled', false);
            updateUI();
        }
    });

    function keyOfTarget(target) {
        if (!target) return null;
        const k = target.getAttribute ? target.getAttribute('data-key') : null;
        if (k && controls[k]) return k;
        return Object.keys(controls).find(key => controls[key].el === target) || null;
    }

    document.body.addEventListener('change', (event) => {
        const target = event.target;
        if (!target || target.id === 'masterSwitch') return;

        if (target.classList && target.classList.contains('feature-group-toggle')) {
            const isEnabled = target.checked;
            groupKeys(target.dataset.group).forEach(k => {
                if (controls[k].el.checked !== isEnabled) {
                    controls[k].el.checked = isEnabled;
                    saveState(k, isEnabled);
                }
            });
            updateUI();
            return;
        }

        const key = keyOfTarget(target);
        if (!key) return;
        const meta = controls[key].meta;
        if (meta.type === 'bool') {
            saveState(key, !!target.checked);
        } else {
            // 非 checkbox：先在畫面上 clamp，再驗證並存檔
            const clamped = Settings ? Settings.clamp(key, target.value) : target.value;
            setControlValue(key, clamped);
            saveState(key, clamped).then(r => { if (r && r.value !== undefined) setControlValue(key, r.value); });
        }
        updateUI();
    });

    document.body.addEventListener('click', (event) => {
        const header = event.target && event.target.closest ? event.target.closest('.feature-card__header') : null;
        if (header && !(event.target.closest && event.target.closest('.feature-card__toggle-container'))) {
            const body = header.closest('.feature-card').querySelector('.feature-card__body');
            if (body) {
                body.classList.toggle('collapsed');
            }
        }
    });

    function openTab(url) {
        if (chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url });
        else window.open(url, '_blank');
    }
    function extUrl(path) {
        return chrome.runtime.getURL ? chrome.runtime.getURL(path) : path;
    }

    testKioskButton.addEventListener('click', () => {
        chrome.runtime.sendMessage({ action: 'toggleTestOverlay' }, (response) => {
            if (chrome.runtime.lastError) {
                console.error('與背景腳本通訊失敗。');
                return;
            }
            if (!response || !response.success) {
                alert('測試失敗。請確認您已開啟至少一個蝦皮SPX作業分頁。');
            }
        });
    });

    const kioskPauseButton = document.getElementById('kioskPauseButton');
    if (kioskPauseButton) kioskPauseButton.addEventListener('click', () => {
        const until = Date.now() + KIOSK_PAUSE_MS;
        saveState('kioskOverrideUntil', until).then(() => {
            if (kioskStatus) {
                const d = new Date(until);
                kioskStatus.textContent = '打烊畫面暫停到 ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
            }
        });
    });
    const kioskHomeEditButton = document.getElementById('kioskHomeEditButton');
    if (kioskHomeEditButton) kioskHomeEditButton.addEventListener('click', () => openTab(extUrl('options.html#kiosk-home')));
    const depositTemplateButton = document.getElementById('depositTemplateButton');
    if (depositTemplateButton) depositTemplateButton.addEventListener('click', () => openTab(extUrl('options.html#deposit-slip')));
    const printerWizardButton = document.getElementById('printerWizardButton');
    if (printerWizardButton) printerWizardButton.addEventListener('click', () => openTab(PRINTER_CONF_URL));
    const openOptionsButton = document.getElementById('openOptionsButton');
    if (openOptionsButton) openOptionsButton.addEventListener('click', () => {
        if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
        else openTab(extUrl('options.html'));
    });

    // ---- v3 連線（網址與金鑰只存 chrome.storage.local，不同步、不寫 log）----
    const v3BaseUrlInput = document.getElementById('v3BaseUrlInput');
    const v3TokenInput = document.getElementById('v3TokenInput');
    const v3TestButton = document.getElementById('v3TestButton');
    const v3ClearButton = document.getElementById('v3ClearButton');
    const v3Status = document.getElementById('v3Status');
    const V3_TOKEN_SAVED_PLACEHOLDER = '已儲存（留空不變更）';
    const V3_ERRORS = {
        not_configured: '請先填入 v3 網址與連線金鑰',
        permission: '尚未允許連線到這個網址',
        unauthorized: '連線金鑰無效或已被刪除',
        rate_limited: '查詢太頻繁，請稍後再試',
        network: '連不到 v3，請確認網址',
        timeout: '連線逾時',
        bad_response: 'v3 回應格式不正確'
    };

    function showV3Status(message, kind) {
        v3Status.textContent = message;
        v3Status.className = 'v3-status' + (kind ? ' ' + kind : '');
    }

    function v3ErrorText(code) {
        if (V3_ERRORS[code]) return V3_ERRORS[code];
        if (/^http_\d+$/.test(code || '')) return 'v3 回應錯誤（HTTP ' + code.slice(5) + '）';
        return '連線失敗';
    }

    function normalizeV3Base(raw) {
        try {
            const u = new URL(String(raw || '').trim());
            if (u.protocol !== 'https:') return '';
            return (u.origin + u.pathname).replace(/\/+$/, '');
        } catch (e) {
            return '';
        }
    }

    function originOf(base) {
        try { return base ? new URL(base).origin : ''; } catch (e) { return ''; }
    }

    // 已存的網址（含金鑰時）；換到別的網域就不能沿用舊金鑰
    let savedV3 = { base: '', hasToken: false };

    function loadV3Settings() {
        chrome.storage.local.get(['v3BaseUrl', 'v3Token'], ({ v3BaseUrl, v3Token }) => {
            savedV3 = { base: v3BaseUrl || '', hasToken: !!v3Token };
            v3BaseUrlInput.value = v3BaseUrl || '';
            v3TokenInput.value = '';
            v3TokenInput.placeholder = v3Token ? V3_TOKEN_SAVED_PLACEHOLDER : 'spx_…';
        });
    }

    v3TestButton.addEventListener('click', () => {
        const base = normalizeV3Base(v3BaseUrlInput.value);
        if (!base) {
            showV3Status('請輸入 https:// 開頭的 v3 網址', 'error');
            return;
        }
        const values = { v3BaseUrl: base };
        const token = v3TokenInput.value.trim();
        if (token) values.v3Token = token;
        if (!token && savedV3.hasToken && originOf(savedV3.base) !== originOf(base)) {
            showV3Status('網址的網域已變更，請重新輸入連線金鑰', 'error');
            return;
        }
        // 以 storage 為準再檢查一次：網域不同又沒填新金鑰時刪掉舊金鑰，不把它送到新網址
        const saved = new Promise(resolve => chrome.storage.local.get(['v3BaseUrl'], ({ v3BaseUrl }) => {
            const dropOldToken = !token && originOf(v3BaseUrl) !== originOf(base);
            const write = () => chrome.storage.local.set(values, resolve);
            if (dropOldToken) chrome.storage.local.remove(['v3Token'], write);
            else write();
        }));
        savedV3 = { base, hasToken: !!token || (savedV3.hasToken && originOf(savedV3.base) === originOf(base)) };
        v3BaseUrlInput.value = base;
        v3TokenInput.value = '';
        if (token) v3TokenInput.placeholder = V3_TOKEN_SAVED_PLACEHOLDER;
        else if (!savedV3.hasToken) v3TokenInput.placeholder = 'spx_…';

        // 必須在點擊當下要求權限，Chrome 才會跳出授權視窗
        const origin = new URL(base).origin + '/*';
        v3TestButton.disabled = true;
        showV3Status('連線中…');
        chrome.permissions.request({ origins: [origin] }, (granted) => {
            if (chrome.runtime.lastError || !granted) {
                v3TestButton.disabled = false;
                showV3Status('未取得連線到 ' + new URL(base).host + ' 的權限', 'error');
                return;
            }
            saved.then(() => chrome.runtime.sendMessage({ type: 'v3:ping' }, (response) => {
                v3TestButton.disabled = false;
                if (chrome.runtime.lastError || !response) {
                    showV3Status('與背景程式通訊失敗', 'error');
                    return;
                }
                if (response.ok) {
                    showV3Status('已連線：' + (response.store || '（未命名門市）'), 'ok');
                } else {
                    showV3Status(v3ErrorText(response.error), 'error');
                }
            }));
        });
    });

    v3ClearButton.addEventListener('click', () => {
        chrome.storage.local.get('v3BaseUrl', ({ v3BaseUrl }) => {
            const base = normalizeV3Base(v3BaseUrl);
            // 一併收回當初給 v3 網址的連線權限
            if (base) chrome.permissions.remove({ origins: [new URL(base).origin + '/*'] }, () => void chrome.runtime.lastError);
        });
        savedV3 = { base: '', hasToken: false };
        chrome.storage.local.remove(['v3BaseUrl', 'v3Token'], () => {
            v3BaseUrlInput.value = '';
            v3TokenInput.value = '';
            v3TokenInput.placeholder = 'spx_…';
            showV3Status('已清除 v3 連線設定');
        });
    });


    loadV3Settings();
    loadStatesAndInit();
});

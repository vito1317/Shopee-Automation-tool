document.addEventListener('DOMContentLoaded', () => {
    const switches = {
        masterEnabled: { el: document.getElementById('masterSwitch') },
        kioskModeEnabled: { el: document.getElementById('kioskModeSwitch') },
        featureQueueingEnabled: { el: document.getElementById('featureQueueingSwitch'), group: 'automation' },
        featureQueueingAction: { el: document.getElementById('featureQueueingActionSwitch'), parent: '#featureQueueingSwitch' },
        featureCheckoutEnabled: { el: document.getElementById('featureCheckoutSwitch'), group: 'automation' },
        featureCheckoutAction: { el: document.getElementById('featureCheckoutActionSwitch'), parent: '#featureCheckoutSwitch' },
        featureTTSEnabled: { el: document.getElementById('featureTTSSwitch'), group: 'assistance' },
        featureTTSLocationEnabled: { el: document.getElementById('featureTTSLocationSwitch'), parent: '#featureTTSSwitch' },
        featureTTSAmountEnabled: { el: document.getElementById('featureTTSAmountSwitch'), parent: '#featureTTSSwitch' },
        // 新選項預設關閉（舊版沒有這個值時不要顯示成開啟）
        featureTTSAppearanceEnabled: { el: document.getElementById('featureTTSAppearanceSwitch'), parent: '#featureTTSSwitch', defaultOff: true },
        featureTTSCabinetCountEnabled: { el: document.getElementById('featureTTSCabinetCountSwitch'), parent: '#featureTTSSwitch' },
        featureTTSRecycleSlipEnabled: { el: document.getElementById('featureTTSRecycleSlipSwitch'), parent: '#featureTTSSwitch' },
        featureTTSIdSignEnabled: { el: document.getElementById('featureTTSIdSignSwitch'), parent: '#featureTTSSwitch' },
        featureNextDayEnabled: { el: document.getElementById('featureNextDaySwitch'), group: 'packing' },
        featureNextDayAutoStartEnabled: { el: document.getElementById('featureNextDayAutoStartSwitch'), parent: '#featureNextDaySwitch' },
        featureOneItemPerBoxEnabled: { el: document.getElementById('featureOneItemPerBoxSwitch'), parent: '#featureNextDaySwitch' },
        featureNextDayAutoScanEnabled: { el: document.getElementById('featureNextDayAutoScanSwitch'), group: 'packing' },
        featureNextDayNDDModeEnabled: { el: document.getElementById('featureNextDayNDDModeSwitch'), parent: '#featureNextDayAutoScanSwitch' },
        featureToAutoScanEnabled: { el: document.getElementById('featureToAutoScanSwitch'), group: 'packing' },
        featureFileScanEnabled: { el: document.getElementById('featureFileScanSwitch'), group: 'assistance' },
        featureReceiptBatchEnabled: { el: document.getElementById('featureReceiptBatchSwitch'), group: 'assistance' },
        featurePdaRelayEnabled: { el: document.getElementById('featurePdaRelaySwitch'), group: 'assistance' },
        featureCheckinSelectEnabled: { el: document.getElementById('featureCheckinSelectSwitch'), group: 'assistance', defaultOff: true },
        featureBgPrintEnabled: { el: document.getElementById('featureBgPrintSwitch'), group: 'assistance', defaultOff: true },
        featurePdaRelayItemsEnabled: { el: document.getElementById('featurePdaRelayItemsSwitch'), parent: '#featurePdaRelaySwitch', defaultOff: true }
    };
    const otherFeaturesContainer = document.getElementById('other-features-container');
    const testKioskButton = document.getElementById('testKioskButton');
    
    function saveState(key, value) {
        chrome.storage.sync.set({ [key]: value });
    }

    function getTodayString() {
        const today = new Date();
        return today.toISOString().split('T')[0];
    }

    function updateUI() {
        const kioskModeOn = switches.kioskModeEnabled.el.checked;
        const masterOn = switches.masterEnabled.el.checked;
        
        otherFeaturesContainer.style.display = kioskModeOn ? 'none' : '';
        switches.masterEnabled.el.disabled = kioskModeOn;
        if (kioskModeOn) switches.masterEnabled.el.checked = false;

        document.getElementById('masterStatusText').textContent = masterOn ? '所有功能已啟用' : '所有功能已停用';
        
        Object.entries(switches).forEach(([key, config]) => {
            if (!config.el || key === 'masterEnabled' || key === 'kioskModeEnabled') return;

            let parentSwitch = null;
            if (config.parent) parentSwitch = document.querySelector(config.parent);

            const isParentOn = parentSwitch ? parentSwitch.checked : true;
            const isDisabled = kioskModeOn || !masterOn || !isParentOn;
            
            const settingDiv = config.el.closest('.setting');
            if (settingDiv) settingDiv.classList.toggle('disabled', isDisabled);
            config.el.disabled = isDisabled;
        });

        document.querySelectorAll('.feature-group-toggle').forEach(groupToggle => {
            const group = groupToggle.dataset.group;
            const groupSwitches = Object.values(switches).filter(s => s.group === group);
            groupToggle.checked = groupSwitches.some(s => s.el.checked);
            groupToggle.disabled = kioskModeOn || !masterOn;
        });
    }

    function loadStatesAndInit() {
        const keys = Object.keys(switches);
        const today = getTodayString();

        chrome.storage.local.get('lastAuthDate', ({ lastAuthDate }) => {
            const authIsValid = lastAuthDate === today;
            chrome.storage.sync.get(keys, (data) => {
                let masterState = data.masterEnabled;

                if (masterState && !authIsValid) {
                    masterState = false;
                    saveState('masterEnabled', false);
                }
                
                keys.forEach(key => {
                    if (switches[key] && switches[key].el) {
                        const defaultValue = (key === 'masterEnabled' || switches[key].defaultOff) ? false : (data[key] === undefined);
                        switches[key].el.checked = data[key] === undefined ? defaultValue : data[key];
                    }
                });

                switches.masterEnabled.el.checked = masterState || false;
                updateUI();
            });
        });
    }

    switches.masterEnabled.el.addEventListener('change', (event) => {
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

    document.body.addEventListener('change', (event) => {
        const target = event.target;
        if (target.type !== 'checkbox' || target.id === 'masterSwitch') return;

        const key = Object.keys(switches).find(k => switches[k].el === target);
        if (key) {
            saveState(key, target.checked);
        }

        if (target.classList.contains('feature-group-toggle')) {
            const group = target.dataset.group;
            const isEnabled = target.checked;
            Object.entries(switches).forEach(([k, config]) => {
                if (config.group === group && config.el.checked !== isEnabled) {
                    config.el.checked = isEnabled;
                    saveState(k, isEnabled);
                }
            });
        }
        updateUI();
    });

    document.body.addEventListener('click', (event) => {
        const header = event.target.closest('.feature-card__header');
        if (header) {
            const body = header.closest('.feature-card').querySelector('.feature-card__body');
            if (body) {
                body.classList.toggle('collapsed');
            }
        }
    });
    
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
// 報到機勾選畫面預覽（假資料，不查蝦皮、不送 v3）
(function () {
    const btn = document.getElementById('previewCheckinSelectBtn');
    if (!btn) return;
    btn.addEventListener('click', () => {
        chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
            const tab = tabs && tabs[0];
            if (!tab || !/^https:\/\/sp\.spx\.shopee\.tw\//.test(tab.url || '')) {
                btn.textContent = '請先切到蝦皮分頁';
                return;
            }
            chrome.tabs.sendMessage(tab.id, { action: 'previewCheckinSelect' }, () => {
                btn.textContent = chrome.runtime.lastError ? '請重新整理蝦皮分頁' : '已顯示';
                setTimeout(() => { btn.textContent = '預覽'; }, 2500);
            });
        });
    });
})();

// 版本號直接讀 manifest，不用每次手動改
(function () {
    const el = document.getElementById('extVersion');
    if (el) el.textContent = 'v' + chrome.runtime.getManifest().version;
})();

// 背景列印：收據／標籤印表機（清單向本機 Turtle 取得）
(function () {
    const ids = ['bgPrintReceiptPrinter', 'bgPrintLabelPrinter'];
    const selects = ids.map(id => document.getElementById(id));
    if (selects.some(s => !s)) return;
    chrome.storage.local.get(ids, saved => {
        const fill = printers => {
            selects.forEach((sel, i) => {
                const keep = saved[ids[i]] || '';
                const names = [...new Set([...printers, keep].filter(Boolean))];
                sel.length = 1;
                names.forEach(n => sel.add(new Option(n, n)));
                sel.value = keep;
            });
        };
        fill([]);
        fetch('https://printproxy.wms.shopeemobile.com:21317/api/health', { cache: 'no-store' })
            .then(r => r.json())
            .then(j => fill(((j && j.data && j.data.printers) || []).map(p => (typeof p === 'string' ? p : (p && p.name) || '')).filter(Boolean)))
            .catch(() => {});
    });
    selects.forEach((sel, i) => sel.addEventListener('change', () => chrome.storage.local.set({ [ids[i]]: sel.value })));
})();

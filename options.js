// 插件設定頁：v3 連線（網址與金鑰只存 chrome.storage.local）
document.addEventListener('DOMContentLoaded', () => {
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
});

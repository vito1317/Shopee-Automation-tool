// PDA 刷取／報到同步（蝦皮「自取出庫」頁）
//
// 1. PDA 刷取：門市 PDA 掃到的包裹條碼經自家 v3 轉過來，這裡把它填進蝦皮的
//    「Scan Tracking Number / 掃描單號」欄並按 Enter，再把結果回報給 PDA。
// 2. 報到同步：把目前這位客人的包裹（物流單號、櫃位、是否已刷）回報給 v3，
//    PDA 上會依櫃位顯示、念出「B3 兩件 黑色塑膠袋」並逐件打勾。不送姓名、電話。
//
// 需要 popup 的「v3 連線」已設定，並開啟「PDA 刷取／報到同步」（預設開）。
(() => {
    'use strict';

    const CHECKOUT_URL = 'https://sp.spx.shopee.tw/outbound-management/self-collection-outbound/';
    const POLL_MS = 1500;
    const IDLE_POLL_MS = 30000; // 沒設定 v3 或連不上時放慢
    const SESSION_EVERY_MS = 2000;
    const SESSION_HEARTBEAT_MS = 10000;
    const WAIT_INPUT_MS = 15000; // 等 PIN 驗證完、掃描欄可輸入的最長時間

    let enabled = true;
    let master = true;
    let busy = false;
    const scanned = new Set(); // 這位客人已刷的單號（PDA 刷入或手動刷）
    let lastSession = { key: '', at: 0, active: false };

    const alive = () => {
        try {
            return !!chrome.runtime && !!chrome.runtime.id;
        } catch (e) {
            return false;
        }
    };

    function send(message) {
        return new Promise(resolve => {
            if (!alive()) return resolve({ ok: false, error: 'invalidated' });
            try {
                chrome.runtime.sendMessage(message, res => {
                    if (chrome.runtime.lastError) return resolve({ ok: false, error: 'runtime' });
                    resolve(res || { ok: false });
                });
            } catch (e) {
                resolve({ ok: false, error: 'invalidated' });
            }
        });
    }

    const onCheckoutPage = () => location.href.startsWith(CHECKOUT_URL);
    const active = () => enabled && master && onCheckoutPage() && !document.hidden;

    // ---------------- 找掃描單號欄 ----------------

    function scanItem() {
        const items = [...document.querySelectorAll('.task-info-item')];
        // PIN 那一欄底下有 .pin-tips；掃描單號欄的標籤是「Scan Tracking Number」（或中文翻譯）
        const labelled = items.find(el => !el.querySelector('.pin-tips') &&
            /tracking|單號|追蹤|物流|扫描|掃描/i.test((el.querySelector('label') || {}).textContent || ''));
        return labelled || items.filter(el => !el.querySelector('.pin-tips') && el.querySelector('input')).pop() || null;
    }

    function scanInput() {
        const item = scanItem();
        return item ? item.querySelector('input') : null;
    }

    function setValue(input, value) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function pressEnter(input) {
        for (const type of ['keydown', 'keyup']) {
            const ev = new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
            Object.defineProperty(ev, 'keyCode', { get: () => 13 });
            Object.defineProperty(ev, 'which', { get: () => 13 });
            input.dispatchEvent(ev);
        }
    }

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    async function enter(code) {
        const until = Date.now() + WAIT_INPUT_MS;
        let input = scanInput();
        while ((!input || input.disabled) && Date.now() < until) {
            await sleep(500);
            if (!onCheckoutPage()) break;
            input = scanInput();
        }
        if (!onCheckoutPage()) return { ok: false, message: '電腦不在蝦皮取件頁' };
        if (!input) return { ok: false, message: '電腦找不到掃描單號欄' };
        if (input.disabled) return { ok: false, message: '請先在電腦輸入驗證碼' };
        input.focus();
        setValue(input, code);
        await sleep(30);
        pressEnter(input);
        scanned.add(code);
        lastSession.at = 0; // 讓報到同步馬上更新打勾
        return { ok: true };
    }

    // ---------------- PDA 刷取輪詢 ----------------

    async function pollOnce() {
        if (!active() || busy) return POLL_MS;
        busy = true;
        try {
            const res = await send({ type: 'relay:take', after: 0 });
            if (!res.ok) return res.error === 'invalidated' ? -1 : IDLE_POLL_MS;
            for (const item of res.items || []) {
                const r = await enter(item.code);
                await send({ type: 'relay:ack', id: item.id, status: r.ok ? 'done' : 'failed', message: r.message || '' });
            }
            return POLL_MS;
        } finally {
            busy = false;
        }
    }

    async function pollLoop() {
        const next = await pollOnce().catch(() => IDLE_POLL_MS);
        if (next < 0) return; // 擴充功能已重新載入：這份舊程式停下
        setTimeout(pollLoop, next);
    }

    // ---------------- 報到同步 ----------------

    function taskKey(trackings) {
        // 用單號算一個短代碼（不含個資），換客人時會變
        let h = 0;
        for (const ch of [...trackings].sort().join('|')) h = (h * 31 + ch.charCodeAt(0)) | 0;
        return 'co:' + (h >>> 0).toString(36);
    }

    async function syncSession() {
        if (!alive()) return;
        const reader = window.SpxCheckoutReader;
        const parcels = active() && reader ? reader.readParcels(document) : [];
        const now = Date.now();

        if (!parcels.length) {
            if (lastSession.active) {
                lastSession = { key: '', at: now, active: false };
                scanned.clear();
                await send({ type: 'relay:session', active: false });
            }
            return;
        }
        const key = taskKey(parcels.map(p => p.trackingNo));
        if (key !== lastSession.key) scanned.clear(); // 換客人
        const payload = parcels.map(p => ({
            tracking: p.trackingNo,
            cabinet: p.cabinet || '',
            scanned: scanned.has(String(p.trackingNo).toUpperCase())
        }));
        const sig = key + ':' + payload.filter(p => p.scanned).length;
        if (sig === lastSession.sig && now - lastSession.at < SESSION_HEARTBEAT_MS) return;
        lastSession = { key, sig, at: now, active: true };
        await send({ type: 'relay:session', active: true, task: key, parcels: payload });
    }

    // 店員在電腦上手動刷的也算「已刷」
    document.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || !e.isTrusted) return;
        const input = scanInput();
        if (input && e.target === input && input.value.trim()) {
            scanned.add(input.value.trim().toUpperCase());
            lastSession.at = 0;
        }
    }, true);

    // ---------------- 設定 ----------------

    function loadSettings() {
        if (!alive()) return;
        chrome.storage.sync.get(['featurePdaRelayEnabled', 'masterEnabled'], data => {
            enabled = data.featurePdaRelayEnabled !== false;
            master = data.masterEnabled !== false;
        });
    }
    loadSettings();
    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'sync' && (changes.featurePdaRelayEnabled || changes.masterEnabled)) loadSettings();
        });
    } catch (e) {
        /* 擴充功能已重新載入 */
    }

    setTimeout(pollLoop, 2000);
    setInterval(() => { syncSession().catch(() => {}); }, SESSION_EVERY_MS);
})();

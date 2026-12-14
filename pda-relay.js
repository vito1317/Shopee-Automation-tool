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
    const POLL_MS = 100;          // 長輪詢：上一次回來就馬上再問（伺服器會掛著等）
    const RETRY_MS = 2000;        // 連線出錯時稍等再試
    const IDLE_POLL_MS = 30000;   // 沒設定 v3 時放慢
    const INACTIVE_MS = 1000;     // 不在取件頁時每秒看一次
    const HEARTBEAT_MS = 5000;    // 開著任何蝦皮頁面：每 5 秒告訴 PDA「電腦在線」
    let lastHeartbeat = 0;
    const SESSION_EVERY_MS = 700;
    const SESSION_HEARTBEAT_MS = 10000;
    const WAIT_INPUT_MS = 15000; // 等 PIN 驗證完、掃描欄可輸入的最長時間

    let enabled = true;
    let showItems = false; // 蝦皮特選商品名稱同步到 PDA（預設關）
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
    // 取件頁在背景分頁也照收（店員可能正看著寄件序列頁）
    const active = () => enabled && master && onCheckoutPage();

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

    // 畫面上的錯誤提示（訊息條／通知）文字
    const ERROR_SELECTOR = '.s-message--error, .s-message.is-error, .el-message--error, .s-notification--error, .ant-message-error, [role="alert"]';
    function messages() {
        return [...document.querySelectorAll(ERROR_SELECTOR)]
            .map(el => (el.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
    }
    async function waitError(before, ms) {
        const until = Date.now() + ms;
        while (Date.now() < until) {
            await sleep(150);
            const fresh = messages().find(t => !before.has(t));
            if (fresh) return fresh.slice(0, 60);
        }
        return '';
    }

    // ---- 客人在報到機勾選「這次不拿」的包裹：淡化、擋掃描 ----
    let pickup = { key: '', unselected: new Set(), selectedCod: null, count: 0 };
    const ROW_SEL = 'tr, .ssc-table-row, [class*="table-row"]';

    function sayNow(text) {
        try {
            speechSynthesis.cancel();
            const u = new SpeechSynthesisUtterance(text);
            u.lang = 'zh-TW';
            speechSynthesis.speak(u);
        } catch (e) {}
    }

    function paintSkipped() {
        if (!pickup.unselected.size) return;
        for (const row of document.querySelectorAll(ROW_SEL)) {
            if (row.querySelector(ROW_SEL)) continue; // 只處理最內層的列
            const t = (row.textContent || '').toUpperCase();
            const hit = [...pickup.unselected].some(code => t.includes(code));
            if (hit && !row.dataset.spxSkipped) {
                row.dataset.spxSkipped = '1';
                row.style.opacity = '0.35';
                row.style.textDecoration = 'line-through';
                const badge = document.createElement('span');
                badge.textContent = '客人這次不拿';
                badge.dataset.spxSkipBadge = '1';
                badge.style.cssText = 'display:inline-block;margin-left:6px;padding:2px 8px;border-radius:8px;background:#64748b;color:#fff;font-size:12px;font-weight:700;text-decoration:none;';
                const cell = row.querySelector('td, .td-content, [class*="table-cell"]') || row;
                cell.append(badge);
            }
        }
    }

    // ---- 解除限制：客人反悔要全拿，店員按一下就恢復（也通知 v3，PDA 與重新整理都不再擋） ----
    function unpaintSkipped() {
        for (const b of document.querySelectorAll('[data-spx-skip-badge]')) b.remove();
        for (const row of document.querySelectorAll('[data-spx-skipped]')) {
            delete row.dataset.spxSkipped;
            row.style.opacity = '';
            row.style.textDecoration = '';
        }
    }
    function releaseButton() {
        let btn = document.getElementById('sat-pickup-release');
        if (!pickup.unselected.size || !onCheckoutPage()) { if (btn) btn.remove(); return; }
        if (btn) return;
        btn = document.createElement('button');
        btn.id = 'sat-pickup-release';
        btn.type = 'button';
        btn.textContent = '解除限制（客人改成全拿）';
        btn.title = '客人反悔要全部領：取消報到機上的勾選，所有包裹都可以刷';
        btn.style.cssText = 'position:fixed;right:24px;bottom:24px;z-index:2147483000;padding:14px 22px;border:none;border-radius:12px;background:#ed4d4d;color:#fff;font:900 18px system-ui,"Noto Sans TC",sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.25);cursor:pointer';
        btn.addEventListener('click', releasePickup);
        (document.body || document.documentElement).append(btn);
    }
    async function releasePickup() {
        const n = pickup.unselected.size;
        if (!n) return;
        const UI = globalThis.SatUI;
        const body = '客人原本有 ' + n + ' 件這次不拿。解除後全部包裹都可以刷、PDA 也不再擋。';
        const ok = UI && UI.confirm
            ? await UI.confirm({ title: '確定解除限制？', body, options: [{ key: '1', label: '解除限制', value: true, primary: true }, { key: '2', label: '取消', value: false }], cancelValue: false })
            : window.confirm('確定解除限制？\n' + body);
        if (!ok) return;
        const trackings = [...pickup.unselected, ...lastTrackings];
        pickup.unselected = new Set();
        pickup.selectedCod = null;
        unpaintSkipped();
        releaseButton();
        const r = await send({ type: 'pickup:release', trackings: [...new Set(trackings)].slice(0, 60) });
        sayNow(r && r.ok ? '已解除限制，全部包裹都可以領' : '已解除這台電腦的限制，但通知伺服器失敗，PDA 可能還會擋');
    }
    let lastTrackings = [];

    // ---- 客人不取、等退回：只標註，不擋掃描。每列一顆「標記不取」／已標記顯示紅標＋「取消標記」 ----
    let refused = { key: '', set: new Set(), loaded: false };
    function innermostRows() {
        return [...document.querySelectorAll(ROW_SEL)].filter(row => !row.querySelector(ROW_SEL));
    }
    function paintRefused() {
        if (!refused.loaded || !onCheckoutPage()) return;
        for (const row of innermostRows()) {
            const text = (row.textContent || '').toUpperCase();
            const tn = lastTrackings.find(c => text.includes(c));
            if (!tn) continue;
            const on = refused.set.has(tn);
            let box = row.querySelector('[data-spx-refuse-box]');
            if (box && box.dataset.state === (on ? 'on' : 'off') && box.dataset.tn === tn) continue;
            if (box) box.remove();
            box = document.createElement('span');
            box.dataset.spxRefuseBox = '1';
            box.dataset.state = on ? 'on' : 'off';
            box.dataset.tn = tn;
            box.style.cssText = 'display:inline-flex;gap:6px;align-items:center;margin-left:8px;vertical-align:middle;text-decoration:none;';
            if (on) {
                const tag = document.createElement('span');
                tag.textContent = '不取・等退回';
                tag.style.cssText = 'padding:4px 10px;border-radius:8px;background:#b91c1c;color:#fff;font-size:14px;font-weight:900;';
                box.append(tag);
            }
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = on ? '✕ 取消標記' : '⚑ 客人不取（等退回）';
            btn.title = on ? '客人改口要拿：拿掉「不取・等退回」標記' : '客人說這件不取、要等退回（只標註，仍可領取）';
            btn.style.cssText = on
                ? 'padding:4px 10px;border-radius:8px;border:2px solid #b91c1c;color:#b91c1c;background:#fff;font-size:13px;font-weight:800;cursor:pointer;'
                : 'padding:5px 12px;border-radius:8px;border:none;color:#fff;background:#f97316;font-size:14px;font-weight:900;cursor:pointer;box-shadow:0 2px 6px rgba(249,115,22,.45);';
            btn.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); toggleRefused(tn); }, true);
            btn.addEventListener('mousedown', ev => ev.stopPropagation(), true);
            box.append(btn);
            const cell = row.querySelector('td, .td-content, [class*="table-cell"]') || row;
            cell.append(box);
        }
    }
    async function toggleRefused(tn) {
        const on = refused.set.has(tn);
        if (!on) {
            const UI = globalThis.SatUI;
            const ok = UI && UI.confirm
                ? await UI.confirm({ title: '標記「不取、等退回」？', body: '單號末四碼 ' + tn.slice(-4) + '。只是標註，之後客人要拿還是可以刷。', options: [{ key: '1', label: '標記不取', value: true, primary: true }, { key: '2', label: '取消', value: false }], cancelValue: false })
                : window.confirm('標記這件「不取、等退回」？');
            if (!ok) return;
            refused.set.add(tn);
        } else refused.set.delete(tn);
        paintRefused();
        const r = await send({ type: on ? 'refused:cancel' : 'refused:mark', tracking: tn, source: 'counter' });
        if (!r || !r.ok) sayNow('標記沒有存到伺服器，請確認 v3 連線');
    }
    async function refreshRefused(key, trackings) {
        if (key === refused.key) { paintRefused(); return; }
        refused = { key, set: new Set(), loaded: false };
        const r = await send({ type: 'refused:get', trackings });
        if (refused.key !== key) return;
        refused.loaded = true; // 查詢失敗也顯示「標記不取」按鈕
        if (r && r.ok && Array.isArray(r.refused)) refused.set = new Set(r.refused);
        paintRefused();
        if (refused.set.size) sayNow(`有 ${refused.set.size} 件之前標記客人不取、等退回`);
    }

    async function refreshPickup(key, trackings) {
        lastTrackings = trackings;
        if (key === pickup.key) { paintSkipped(); releaseButton(); return; }
        pickup = { key, unselected: new Set(), selectedCod: null, count: 0 };
        releaseButton();
        const r = await send({ type: 'pickup:get', trackings });
        const sel = r && r.ok && r.data && r.data.selection;
        if (!sel || pickup.key !== key) return;
        const here = new Set(trackings.map(t => String(t).toUpperCase()));
        pickup.unselected = new Set((sel.unselected || []).filter(t => here.has(t)));
        pickup.selectedCod = sel.selected_cod;
        pickup.count = trackings.length - pickup.unselected.size;
        if (pickup.unselected.size) {
            paintSkipped();
            releaseButton();
            const cod = Number(pickup.selectedCod);
            sayNow(`客人這次只拿 ${pickup.count} 件，另外 ${pickup.unselected.size} 件不拿` + (cod > 0 ? `，應付 ${cod} 元` : ''));
        }
    }

    // 店員手動刷到不拿的包裹：擋下來
    document.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || !pickup.unselected.size) return;
        const input = scanInput();
        if (!input || e.target !== input) return;
        const code = input.value.trim().toUpperCase();
        if (code && pickup.unselected.has(code)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            sayNow('客人這次不拿這件');
        }
    }, true);

    async function enter(code) {
        if (pickup.unselected.has(String(code).toUpperCase())) return { ok: false, message: '客人這次不拿這件' };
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
        const before = new Set(messages());
        setValue(input, code);
        await sleep(30);
        pressEnter(input);
        // 蝦皮刷錯會跳出錯誤訊息（例如不在這個出庫任務）：等一下看有沒有新的錯誤訊息
        const error = await waitError(before, 1200);
        if (error) return { ok: false, message: error };
        scanned.add(code);
        lastSession.at = 0; // 讓報到同步馬上更新打勾
        return { ok: true };
    }

    // ---------------- PDA 刷取輪詢 ----------------

    async function pollOnce() {
        if (busy) return INACTIVE_MS;
        if (!active()) {
            // 在寄件序列等其他蝦皮頁面：只回報在線（PDA 刷的條碼先留著，打開取件頁再刷入）
            if (enabled && master && Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
                lastHeartbeat = Date.now();
                const hb = await send({ type: 'relay:take', idle: true });
                if (!hb.ok && hb.error === 'invalidated') return -1;
            }
            return INACTIVE_MS;
        }
        busy = true;
        try {
            const res = await send({ type: 'relay:take', after: 0 });
            if (!res.ok) {
                if (res.error === 'invalidated') return -1;
                return res.error === 'not_configured' || res.error === 'permission' ? IDLE_POLL_MS : RETRY_MS;
            }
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
            // 客人結束：收起「解除限制」
            if (pickup.key) { pickup = { key: '', unselected: new Set(), selectedCod: null, count: 0 }; releaseButton(); }
            refused = { key: '', set: new Set(), loaded: false };
            if (lastSession.active) {
                lastSession = { key: '', at: now, active: false };
                scanned.clear();
                await send({ type: 'relay:session', active: false });
            }
            return;
        }
        const key = taskKey(parcels.map(p => p.trackingNo));
        if (key !== lastSession.key) scanned.clear(); // 換客人
        refreshPickup(key, parcels.map(p => String(p.trackingNo).toUpperCase())).catch(() => {});
        refreshRefused(key, parcels.map(p => String(p.trackingNo).toUpperCase())).catch(() => {});
        let items = new Map();
        if (showItems && typeof reader.readScsItems === 'function') {
            try { items = reader.readScsItems(document); } catch (e) { items = new Map(); }
        }
        const payload = parcels.map(p => ({
            tracking: p.trackingNo,
            cabinet: p.cabinet || '',
            scanned: scanned.has(String(p.trackingNo).toUpperCase()),
            photo: p.photoUrl || '',
            item: items.get(p.trackingNo) || ''
        }));
        let suffix = '';
        try { suffix = String((reader.read(document) || {}).lastThree || '').replace(/\D/g, '').slice(-3); } catch (e) { suffix = ''; }
        const sig = key + ':' + payload.filter(p => p.scanned).length + ':' + suffix;
        if (sig === lastSession.sig && now - lastSession.at < SESSION_HEARTBEAT_MS) return;
        lastSession = { key, sig, at: now, active: true };
        await send({ type: 'relay:session', active: true, task: key, parcels: payload, suffix });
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
        chrome.storage.sync.get(['featurePdaRelayEnabled', 'featurePdaRelayItemsEnabled', 'masterEnabled'], data => {
            enabled = data.featurePdaRelayEnabled !== false;
            showItems = data.featurePdaRelayItemsEnabled === true;
            master = data.masterEnabled !== false;
        });
    }
    loadSettings();
    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'sync' && (changes.featurePdaRelayEnabled || changes.featurePdaRelayItemsEnabled || changes.masterEnabled)) loadSettings();
        });
    } catch (e) {
        /* 擴充功能已重新載入 */
    }

    setTimeout(pollLoop, 2000);
    setInterval(() => { syncSession().catch(() => {}); }, SESSION_EVERY_MS);
})();

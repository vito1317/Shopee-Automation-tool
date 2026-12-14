// 報到機：客人輸入手機後，讓客人勾選這次要拿哪幾件。
// 1. interceptor.js 把蝦皮 check_phone 的回應交過來（只讀）
// 2. 用 pending_collection/list（蝦皮報到頁同款的唯讀查詢）取逐件物流單號與應付金額
// 3. 客人勾選 → 送到 v3，取件頁與 PDA 會淡化／擋掉沒勾的包裹
// 只顯示單號末四碼與金額；不顯示姓名、電話、商品。
(function () {
    'use strict';
    if (window.__spxCheckinSelect) return;
    window.__spxCheckinSelect = true;

    const AUTO_CLOSE_MS = 90000;
    const MAX_LOOKUPS = 10;
    let enabled = false;
    let overlay = null;
    let closeTimer = null;
    let lastPhoneKey = '';

    function loadSettings() {
        try {
            // 開關放在「報到機」卡片：報到機模式開著就算數（報到機功能不看總開關）
            chrome.storage.sync.get(['featureCheckinSelectEnabled', 'masterEnabled', 'kioskModeEnabled'], d => {
                enabled = d.featureCheckinSelectEnabled === true && (d.kioskModeEnabled === true || d.masterEnabled !== false);
            });
        } catch (e) { enabled = false; }
    }
    loadSettings();
    try {
        chrome.storage.onChanged.addListener((c, area) => {
            if (area === 'sync' && (c.featureCheckinSelectEnabled || c.masterEnabled || c.kioskModeEnabled)) loadSettings();
        });
    } catch (e) {}

    const digits = s => String(s || '').replace(/\D/g, '');

    async function pendingRows(coNum) {
        const qs = new URLSearchParams({ sample_co_num: coNum, sort_name: 'storage_id' });
        const res = await fetch('/sp-api/point/collection/order/pending_collection/list?' + qs, { credentials: 'include', cache: 'no-store' });
        if (!res.ok) return [];
        const j = await res.json();
        if (!j || j.retcode !== 0) return [];
        const d = j.data;
        return (Array.isArray(d) ? d : (d && Array.isArray(d.list) ? d.list : [])).filter(r => r && typeof r === 'object');
    }

    function amountOf(row) {
        const pi = row.payment_info || {};
        const n = Number(String(pi.cod_amount == null ? 0 : pi.cod_amount).replace(/,/g, ''));
        return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
    }

    // 每位收件人的包裹（以 co_num 對應；對不到時以手機末三碼過濾 sample 查詢結果）
    async function parcelsFor(recipient) {
        const coNums = [...new Set((recipient.check_in_order_list || []).map(o => String((o && o.co_num) || '')).filter(Boolean))];
        const suffix = digits(recipient.recipient_phone_suffix || recipient.recipient_phone).slice(-3);
        const seen = new Map();
        for (const co of coNums.slice(0, MAX_LOOKUPS)) {
            let rows = [];
            try { rows = await pendingRows(co); } catch (e) { rows = []; }
            const mine = rows.filter(r => coNums.includes(String(r.co_num || '')));
            const use = mine.length ? mine : rows.filter(r => suffix && digits(r.recipient_phone).slice(-3) === suffix);
            for (const r of use) {
                const tn = String(r.shipment_id || r.scan_tracking_number || '').toUpperCase().trim();
                if (tn && !seen.has(tn)) seen.set(tn, { tracking: tn, cod: amountOf(r), co: coNums.includes(String(r.co_num || '')) ? String(r.co_num) : '' });
            }
            if (seen.size && mine.length) continue;
        }
        const parcels = [...seen.values()];
        // 對不到 co_num（sample 查詢後備）時，全部算在第一張報到單上
        for (const p of parcels) if (!p.co) p.co = coNums[0] || '';
        parcels.coNums = coNums;
        return parcels;
    }

    function el(tag, attrs, children) {
        const e = document.createElement(tag);
        Object.assign(e, attrs || {});
        for (const c of children || []) e.append(c);
        return e;
    }

    // 其他插件或 SPX 也可能放全螢幕的東西（螢幕鍵盤、遮罩）；勾選畫面開著時一直保持在最上層
    let topObserver = null;
    function keepOnTop() {
        if (topObserver) topObserver.disconnect();
        const parent = overlay && overlay.parentNode;
        if (!parent) return;
        topObserver = new MutationObserver(() => {
            if (!overlay) { topObserver.disconnect(); topObserver = null; return; }
            if (!overlay.isConnected) { (document.body || document.documentElement).append(overlay); return; }
            if (overlay.parentNode.lastElementChild !== overlay) overlay.parentNode.append(overlay);
        });
        topObserver.observe(parent, { childList: true });
    }

    function close() {
        if (topObserver) { topObserver.disconnect(); topObserver = null; }
        clearTimeout(closeTimer);
        demo = false;
        const wasOpen = !!overlay;
        if (overlay) overlay.remove();
        overlay = null;
        // 讓報到機的「驗證方式」等勾選完才出現（同一個 isolated world，用 window 事件溝通）
        if (wasOpen) {
            try { delete document.documentElement.dataset.satPicking; } catch (e) {}
            try { window.dispatchEvent(new CustomEvent('sat-pick-closed')); } catch (e) {}
        }
    }

    let demo = false; // 預覽模式：假資料，不送出

    let currentGroups = [];

    // 讓蝦皮報到頁接下來的畫面只算勾選的件數與金額
    function filterSpxScreen(chosen) {
        const byCo = {};
        for (const g of currentGroups) {
            for (const co of g.parcels.coNums || []) byCo[co] = byCo[co] || { count: 0, amount: 0 };
            for (const p of g.parcels) {
                if (!p.co) continue;
                byCo[p.co] = byCo[p.co] || { count: 0, amount: 0 };
                if (chosen.has(p.tracking)) { byCo[p.co].count += 1; byCo[p.co].amount += p.cod; }
            }
        }
        try { window.dispatchEvent(new CustomEvent('spx-ext-checkin-filter', { detail: JSON.stringify({ byCo }) })); } catch (e) {}
    }
    window.addEventListener('spx-ext-checkin-filter-result', e => log('過濾結果', e.detail));

    // ---- 直接改包裹頁畫面上的件數／金額（SPX 重畫時再改回來，離開包裹頁就停）----
    let domPlan = null;
    let domTimer = null;
    const visibleEl = (el) => !!(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    function valueFor(scope, labelRe) {
        for (const el of scope.querySelectorAll('*')) {
            if (el.children.length) continue;
            if (!labelRe.test((el.textContent || '').trim())) continue;
            // 往上找到同一列，取列裡最後一個不是標籤的葉節點
            let row = el.parentElement;
            for (let i = 0; i < 3 && row; i++, row = row.parentElement) {
                const leaves = [...row.querySelectorAll('*')].filter(x => !x.children.length && x !== el && (x.textContent || '').trim() !== '' && !x.contains(el));
                if (leaves.length) return leaves[leaves.length - 1];
            }
        }
        return null;
    }
    function setText(el, text) {
        if (el && el.textContent !== text) el.textContent = text;
    }
    const money = (n) => '$' + Math.round(n).toLocaleString();
    function applyDomFilter() {
        if (!domPlan) return;
        const page = document.querySelector('.sp-parcel-collection');
        if (!page || !visibleEl(page)) { if (Date.now() > domPlan.until) stopDomFilter(); return; }
        domPlan.until = Date.now() + 5000;
        const cards = [...page.querySelectorAll('.sp-parcel-card-group > .sp-parcel-card, .sp-parcel-card')].filter((c, i, a) => a.indexOf(c) === i && !c.parentElement.closest('.sp-parcel-card'));
        let sumCount = 0, sumAmount = 0, anyChecked = false;
        cards.forEach((card, i) => {
            const g = domPlan.groups[i];
            if (!g) return;
            setText(valueFor(card, /^待取件包裹[:：]?$/), String(g.count));
            const amt = valueFor(card, /^貨到付款總金額[:：]?$/);
            if (amt && g.amount > 0) setText(amt, money(g.amount));
            if (card.classList.contains('checked') || cards.length === 1) {
                anyChecked = true; sumCount += g.count; sumAmount += g.amount;
            }
        });
        if (!anyChecked) return;
        // 底部合計（在卡片外面）
        const bottom = [...page.querySelectorAll('.sp-parcel-info, .sp-operation-panel')].find(visibleEl) || page;
        const cnt = valueFor(bottom, /^包裹[:：]?$/);
        if (cnt && !cnt.closest('.sp-parcel-card')) setText(cnt, String(sumCount));
        const tot = valueFor(bottom, /^貨到付款總金額[:：]?$/);
        if (tot && !tot.closest('.sp-parcel-card')) setText(tot, money(sumAmount));
    }
    function stopDomFilter() {
        clearInterval(domTimer); domTimer = null; domPlan = null;
    }
    function startDomFilter(chosen) {
        const groups = currentGroups.map(g => {
            const sel = g.parcels.filter(p => chosen.has(p.tracking));
            return { count: sel.length, amount: sel.reduce((s, p) => s + p.cod, 0) };
        });
        domPlan = { groups, until: Date.now() + 60000 };
        clearInterval(domTimer);
        applyDomFilter();
        domTimer = setInterval(applyDomFilter, 300);
        log('畫面過濾', groups.map(g => g.count).join('+'), '件');
    }

    function save(all, chosen) {
        if (demo) { log('預覽模式：不送出'); return; }
        if (all.some(p => !chosen.has(p.tracking))) { filterSpxScreen(chosen); startDomFilter(chosen); }
        else stopDomFilter();
        const selected = all.filter(p => chosen.has(p.tracking));
        const unselected = all.filter(p => !chosen.has(p.tracking));
        try {
            chrome.runtime.sendMessage({
                type: 'pickup:save',
                selected: selected.map(p => p.tracking),
                unselected: unselected.map(p => p.tracking),
                selectedCod: selected.reduce((s, p) => s + p.cod, 0)
            }, () => void chrome.runtime.lastError);
        } catch (e) {}
    }

    function show(groups) {
        close();
        const all = groups.flatMap(g => g.parcels);
        if (!all.length) return;
        const single = all.length === 1; // 只有一件：顯示確認畫面
        const chosen = new Set(all.map(p => p.tracking));
        const style = 'position:fixed;inset:0;z-index:2147483647;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;font-family:system-ui,"Noto Sans TC",sans-serif;';
        overlay = el('div', { style: { cssText: style } });
        overlay.style.cssText = style;
        const box = el('div');
        box.style.cssText = 'background:#fff;border-radius:24px;padding:28px;width:min(720px,94vw);max-height:90vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.35);';
        const title = el('div', { textContent: single ? '確認要領取這件包裹嗎？' : '這次要拿哪幾件？' });
        title.style.cssText = 'font-size:34px;font-weight:900;color:#0f172a;margin-bottom:6px;';
        const sub = el('div', { textContent: single ? '確認無誤請按「確認領取」。' : '取消勾選這次不拿的包裹，再按「確定」。全部都拿請按「全部都拿」。' });
        sub.style.cssText = 'font-size:18px;color:#475569;margin-bottom:18px;';
        box.append(title, sub);

        const summary = el('div');
        summary.style.cssText = 'font-size:22px;font-weight:800;color:#ee4d2d;margin:14px 0;';
        const confirmBtn = el('button', { type: 'button', textContent: '確定' });
        const refresh = () => {
            const sel = all.filter(p => chosen.has(p.tracking));
            const cod = sel.reduce((s, p) => s + p.cod, 0);
            summary.textContent = `已選 ${sel.length} / ${all.length} 件` + (cod ? `，應付 NT$${cod.toLocaleString()}` : '');
            confirmBtn.disabled = sel.length === 0;
            confirmBtn.style.opacity = sel.length ? '1' : '.4';
        };

        for (const p of all) {
            const cb = el('input', { type: 'checkbox', checked: true });
            cb.style.cssText = 'width:34px;height:34px;accent-color:#ee4d2d;flex:none;' + (single ? 'display:none;' : '');
            const label = el('label', {}, [
                cb,
                el('span', { textContent: '單號末四碼 ' + p.tracking.slice(-4) }),
                el('span', { textContent: p.cod ? `貨到付款 NT$${p.cod.toLocaleString()}` : '已付款' })
            ]);
            label.style.cssText = 'display:flex;align-items:center;gap:16px;padding:16px 18px;margin:8px 0;border:2px solid #e2e8f0;border-radius:16px;font-size:24px;font-weight:700;color:#0f172a;cursor:pointer;';
            label.lastChild.style.cssText = 'margin-left:auto;font-size:20px;color:#334155;';
            cb.addEventListener('change', () => {
                if (cb.checked) chosen.add(p.tracking); else chosen.delete(p.tracking);
                label.style.opacity = cb.checked ? '1' : '.45';
                refresh();
                bump();
            });
            box.append(label);
        }
        box.append(summary);

        const allBtn = el('button', { type: 'button', textContent: '全部都拿' });
        const btnCss = 'flex:1;font-size:26px;font-weight:900;padding:18px;border-radius:16px;border:none;cursor:pointer;';
        allBtn.style.cssText = btnCss + 'background:#f1f5f9;color:#0f172a;';
        confirmBtn.style.cssText = btnCss + 'background:#ee4d2d;color:#fff;';
        allBtn.addEventListener('click', () => { save(all, new Set(all.map(p => p.tracking))); close(); });
        confirmBtn.addEventListener('click', () => { if (chosen.size) { save(all, chosen); close(); } });
        if (single) {
            summary.style.display = 'none';
            confirmBtn.textContent = '確認領取';
        }
        const row = el('div', {}, single ? [confirmBtn] : [allBtn, confirmBtn]);
        row.style.cssText = 'display:flex;gap:14px;';
        box.append(row);
        overlay.append(box);
        (document.body || document.documentElement).append(overlay);
        try { document.documentElement.dataset.satPicking = '1'; } catch (e) {}
        try { window.dispatchEvent(new CustomEvent('sat-pick-opened')); } catch (e) {}
        keepOnTop();
        log('顯示勾選畫面', all.length, '件');
        refresh();
        // 客人走掉沒選：當作全部都拿
        const bump = () => {
            clearTimeout(closeTimer);
            closeTimer = setTimeout(() => { save(all, new Set(all.map(p => p.tracking))); close(); }, AUTO_CLOSE_MS);
        };
        bump();
    }

    // 排查用：只記數量，不記電話、姓名、單號
    const log = (...a) => { try { console.info('[報到選件]', ...a); } catch (e) {} };

    window.addEventListener('spx-ext-check-phone', async e => {
        if (!enabled) { log('收到報到資料，但「報到機：讓客人勾選」開關沒開'); return; }
        let j;
        try { j = JSON.parse(e.detail); } catch (err) { log('報到資料不是 JSON'); return; }
        if (!j || j.retcode !== 0 || !j.data) { log('蝦皮回應 retcode', j && j.retcode); return; }
        const list = Array.isArray(j.data.check_in_list) ? j.data.check_in_list : [];
        log('收件人數', list.length, '欄位', Object.keys(j.data).join(','));
        if (!list.length) return;
        const key = list.map(r => (r.check_in_order_list || []).map(o => o && o.co_num).join(',')).join('|');
        if (key === lastPhoneKey && overlay) return;
        lastPhoneKey = key;
        const groups = [];
        for (const r of list.slice(0, 5)) {
            try { groups.push({ parcels: await parcelsFor(r) }); } catch (err) {}
        }
        log('查到包裹數', groups.map(g => g.parcels.length).join('+'));
        currentGroups = groups;
        showAfterVerify(groups);
    });

    // 流程：輸入手機 → 驗證身分（驗證碼／證件）→ 進到包裹確認頁 → 這時才讓客人勾選。
    // 太早顯示的話，SPX 驗證完會重新載入包裹資料，把過濾過的件數／金額蓋回去。
    let pendingTimer = null;
    function showAfterVerify(groups) {
        clearInterval(pendingTimer);
        const started = Date.now();
        // 「真的在螢幕上」才算：其他插件會把驗證碼頁移到螢幕外（left:-9999px）而不是關掉
        const onScreen = (sel) => [...document.querySelectorAll(sel)].some(el => {
            if (!(el.offsetParent !== null || el.getClientRects().length > 0)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
        });
        log('等驗證身分完成、進到包裹頁再顯示');
        pendingTimer = setInterval(() => {
            if (Date.now() - started > 3 * 60 * 1000) { clearInterval(pendingTimer); log('等太久，取消勾選畫面'); return; }
            // 以包裹頁出現為準（驗證碼頁可能還留在頁面裡）
            if (onScreen('.sp-parcel-collection')) {
                clearInterval(pendingTimer);
                show(groups);
            }
        }, 300);
    }
    log('已載入，開關', enabled ? '開' : '（讀取中）');

    // 插件設定頁的「預覽」：用假包裹顯示勾選畫面（不查蝦皮、不送 v3）
    try {
        chrome.runtime.onMessage.addListener(msg => {
            if (!msg || msg.action !== 'previewCheckinSelect') return;
            show([{ parcels: [
                { tracking: 'TW0000000001234', cod: 350 },
                { tracking: 'TW0000000005678', cod: 0 },
                { tracking: 'SPXTW00000009012', cod: 129 }
            ] }]);
            demo = true;
        });
    } catch (e) {}
})();

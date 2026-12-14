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
    let kioskMode = false;
    let skipSingle = false;
    let settingsLoaded = false;
    let overlay = null;
    let closeTimer = null;
    let lastPhoneKey = '';

    function loadSettings() {
        try {
            // 開關放在「報到機」卡片：報到機模式開著就算數（報到機功能不看總開關）
            chrome.storage.sync.get(['featureCheckinSelectEnabled', 'masterEnabled', 'kioskModeEnabled', 'checkinSelectSkipSingle'], d => {
                enabled = d.featureCheckinSelectEnabled === true && (d.kioskModeEnabled === true || d.masterEnabled !== false);
                kioskMode = d.kioskModeEnabled === true;
                skipSingle = d.checkinSelectSkipSingle === true;
                settingsLoaded = true;
            });
        } catch (e) { enabled = false; }
    }
    loadSettings();
    try {
        chrome.storage.onChanged.addListener((c, area) => {
            if (area === 'sync' && (c.featureCheckinSelectEnabled || c.masterEnabled || c.kioskModeEnabled || c.checkinSelectSkipSingle)) loadSettings();
        });
    } catch (e) {}

    const digits = s => String(s || '').replace(/\D/g, '');

    // 查詢被蝦皮拒絕（HTTP 錯誤或 retcode≠0）＝這個帳號沒權限；記 6 小時，期間直接請櫃檯代查
    let lookupDenied = false;
    const DENIED_KEY = 'checkinLocalDeniedAt';
    function localDeniedRecently() {
        return new Promise(res => {
            try { chrome.storage.local.get(DENIED_KEY, d => { void chrome.runtime.lastError; res(Date.now() - Number((d && d[DENIED_KEY]) || 0) < 6 * 3600 * 1000); }); }
            catch (e) { res(false); }
        });
    }
    function markLocalDenied() {
        try { chrome.storage.local.set({ [DENIED_KEY]: Date.now() }); } catch (e) {}
    }

    async function pendingRows(coNum) {
        lookupDenied = false;
        const qs = new URLSearchParams({ sample_co_num: coNum, sort_name: 'storage_id' });
        const res = await fetch('/sp-api/point/collection/order/pending_collection/list?' + qs, { credentials: 'include', cache: 'no-store' });
        if (!res.ok) { lastLookupNote = '逐件查詢 HTTP ' + res.status; lookupDenied = res.status === 401 || res.status === 403; return []; }
        const j = await res.json();
        if (!j || j.retcode !== 0) { lookupDenied = true; lastLookupNote = '逐件查詢 retcode ' + (j && j.retcode) + (j && j.message ? '（' + String(j.message).slice(0, 40) + '）' : ''); return []; }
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
        lookupStats.co += coNums.length;
        if (!coNums.length && !lookupStats.orderKeys) {
            const o0 = (recipient.check_in_order_list || [])[0];
            lookupStats.orderKeys = o0 ? Object.keys(o0).slice(0, 12).join(',') : '（沒有 check_in_order_list）';
        }
        const suffix = digits(recipient.recipient_phone_suffix || recipient.recipient_phone).slice(-3);
        const seen = new Map();
        for (const co of coNums.slice(0, MAX_LOOKUPS)) {
            let rows = [];
            try { rows = await pendingRows(co); } catch (e) { rows = []; }
            if (lookupDenied) break;
            const mine = rows.filter(r => coNums.includes(String(r.co_num || '')));
            const bySuffix = rows.filter(r => suffix && digits(r.recipient_phone).slice(-3) === suffix);
            // sample_co_num 查的就是這位收件人的待取清單；對不到欄位時（報到機帳號回傳的欄位較少）整份採用
            const use = mine.length ? mine : (bySuffix.length ? bySuffix : rows);
            lookupStats.rows += rows.length; lookupStats.mine += mine.length; lookupStats.used += use.length;
            if (rows[0] && !lookupStats.keys) lookupStats.keys = Object.keys(rows[0]).slice(0, 12).join(',');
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

    function ensurePickStyle() {
        if (document.getElementById('sat-pick-style')) return;
        const s = document.createElement('style');
        s.id = 'sat-pick-style';
        s.textContent = [
            '#sat-pick-overlay{position:fixed;inset:0;z-index:2147483647;background:#fff;display:flex;align-items:center;justify-content:center;font-family:system-ui,"Noto Sans TC",sans-serif;animation:sat-pick-in .25s ease}',
            '@keyframes sat-pick-in{from{opacity:0}to{opacity:1}}',
            '#sat-pick-overlay .sat-pick__box{width:min(96vw,1200px);max-height:96vh;overflow:auto;padding:24px;text-align:center;box-sizing:border-box}',
            '#sat-pick-overlay .sat-pick__title{font-size:clamp(30px,4.2vw,52px);font-weight:900;color:#282828}',
            '#sat-pick-overlay .sat-pick__sub{font-size:clamp(16px,1.8vw,22px);font-weight:bold;color:#64748b;margin:10px 0 26px}',
            '#sat-pick-overlay .sat-pick__grid{display:flex;flex-wrap:wrap;justify-content:center;gap:clamp(12px,2vw,24px)}',
            '#sat-pick-overlay .sat-pick__card{position:relative;flex:0 1 260px;min-height:clamp(170px,26vh,240px);border-radius:10px;padding:22px 12px;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;cursor:pointer;user-select:none;background:#e2e8f0;color:#64748b;box-shadow:0 6px 16px rgba(0,0,0,.10);transition:transform .15s,background .15s}',
            '#sat-pick-overlay .sat-pick__card:active{transform:scale(.97)}',
            '#sat-pick-overlay .sat-pick__card.is-on{background:#1c71c8;color:#fff}',
            '#sat-pick-overlay .sat-pick__grid--many .sat-pick__card{flex-basis:220px;min-height:150px}',
            '#sat-pick-overlay .sat-pick__mark{position:absolute;top:10px;right:10px;width:38px;height:38px;border-radius:50%;border:3px solid currentColor;font-size:24px;font-weight:900;line-height:32px;box-sizing:border-box}',
            '#sat-pick-overlay .sat-pick__label{font-size:clamp(15px,1.6vw,20px);font-weight:bold}',
            '#sat-pick-overlay .sat-pick__code{font-size:clamp(40px,5vw,64px);font-weight:900;letter-spacing:.06em;line-height:1.1}',
            '#sat-pick-overlay .sat-pick__pay{font-size:clamp(16px,1.8vw,22px);font-weight:bold}',
            '#sat-pick-overlay .sat-pick__summary{font-size:clamp(20px,2.4vw,30px);font-weight:900;color:#ee4d2d;margin:24px 0 18px}',
            '#sat-pick-overlay .sat-pick__row{display:flex;gap:clamp(12px,2vw,24px);justify-content:center}',
            '#sat-pick-overlay .sat-pick__btn{flex:0 1 340px;font-size:clamp(24px,3vw,38px);font-weight:900;padding:22px 12px;border:none;border-radius:10px;color:#fff;cursor:pointer;box-shadow:0 6px 16px rgba(0,0,0,.14);font-family:inherit}',
            '#sat-pick-overlay .sat-pick__btn--all{background:#e0871a}',
            '#sat-pick-overlay .sat-pick__btn--ok{background:#ed4d4d}',
            '#sat-pick-overlay .sat-pick__btn:disabled{opacity:.35;cursor:not-allowed}',
            '#sat-pick-overlay .sat-pick__refuse{margin-top:8px;padding:6px 12px;border-radius:8px;border:2px solid currentColor;background:transparent;color:inherit;font-weight:bold;font-size:clamp(13px,1.3vw,16px);cursor:pointer;font-family:inherit}',
            '#sat-pick-overlay .sat-pick__tag{display:none;padding:3px 10px;border-radius:6px;background:#b91c1c;color:#fff;font-size:clamp(13px,1.3vw,16px);font-weight:900}',
            '#sat-pick-overlay .sat-pick__card.is-refused{outline:4px solid #b91c1c;outline-offset:-4px}',
            '#sat-pick-overlay .sat-pick__card.is-refused .sat-pick__tag{display:block}'
        ].join('');
        (document.head || document.documentElement).append(s);
    }

    function show(groups, isDemo) {
        close();
        const all = groups.flatMap(g => g.parcels);
        if (!all.length) return;
        const single = all.length === 1; // 只有一件：顯示確認畫面
        const chosen = new Set(all.map(p => p.tracking));
        // 樣式跟報到機「驗證三選一」一致：白色全螢幕、大標題、彩色大卡片
        ensurePickStyle();
        overlay = el('div');
        overlay.id = 'sat-pick-overlay';
        const box = el('div', { className: 'sat-pick__box' });
        const title = el('div', { className: 'sat-pick__title', textContent: single ? '確認要領取這件包裹嗎？' : '這次要拿哪幾件包裹？' });
        const sub = el('div', { className: 'sat-pick__sub', textContent: single ? '確認無誤請按「確認領取」' : '點包裹可以取消，這次不拿的請取消後按「確定」' });
        box.append(title, sub);

        const grid = el('div', { className: 'sat-pick__grid' + (all.length > 4 ? ' sat-pick__grid--many' : '') });
        const summary = el('div', { className: 'sat-pick__summary' });
        const confirmBtn = el('button', { type: 'button', className: 'sat-pick__btn sat-pick__btn--ok', textContent: '確定' });
        const refresh = () => {
            const sel = all.filter(p => chosen.has(p.tracking));
            const cod = sel.reduce((s, p) => s + p.cod, 0);
            summary.textContent = `已選 ${sel.length} / ${all.length} 件` + (cod ? `，應付 NT$${cod.toLocaleString()}` : '');
            confirmBtn.disabled = sel.length === 0;
        };

        for (const p of all) {
            const card = el('div', { className: 'sat-pick__card is-on' });
            card.setAttribute('role', 'checkbox');
            card.setAttribute('aria-checked', 'true');
            const mark = el('div', { className: 'sat-pick__mark', textContent: '✓' });
            const label = el('div', { className: 'sat-pick__label', textContent: '單號末四碼' });
            const code = el('div', { className: 'sat-pick__code', textContent: p.tracking.slice(-4) });
            const pay = el('div', { className: 'sat-pick__pay', textContent: p.cod ? `貨到付款 NT$${p.cod.toLocaleString()}` : '已付款' });
            // 「不取、等退回」只做標註：卡片標紅，仍然可以勾選領取
            const tag = el('div', { className: 'sat-pick__tag', textContent: '不取・等退回' });
            const refuseBtn = el('button', { type: 'button', className: 'sat-pick__refuse' });
            const paintRefused = () => {
                card.classList.toggle('is-refused', !!p.refused);
                refuseBtn.textContent = p.refused ? '取消「不取」標記' : '這件不取（等退回）';
            };
            refuseBtn.addEventListener('click', async ev => {
                ev.stopPropagation();
                bump();
                if (isDemo) { p.refused = !p.refused; paintRefused(); return; }
                if (!p.refused) {
                    // 勾選畫面永遠在最上層，彈窗會被蓋住：改成在按鈕上「再按一次確認」
                    if (refuseBtn.dataset.arm !== '1') {
                        refuseBtn.dataset.arm = '1';
                        refuseBtn.textContent = '再按一次確認不取';
                        refuseBtn.style.background = '#b91c1c';
                        refuseBtn.style.borderColor = '#b91c1c';
                        refuseBtn.style.color = '#fff';
                        clearTimeout(refuseBtn._t);
                        refuseBtn._t = setTimeout(() => { delete refuseBtn.dataset.arm; refuseBtn.style.cssText = ''; paintRefused(); }, 4000);
                        return;
                    }
                    clearTimeout(refuseBtn._t);
                    delete refuseBtn.dataset.arm;
                    refuseBtn.style.cssText = '';
                    p.refused = true;
                    // 這次先不勾（客人還是可以點回來）
                    if (chosen.has(p.tracking) && !single) card.click();
                    sendMsg({ type: 'refused:mark', tracking: p.tracking, source: 'kiosk' });
                } else {
                    p.refused = false;
                    sendMsg({ type: 'refused:cancel', tracking: p.tracking });
                }
                paintRefused();
            });
            paintRefused();
            card.append(tag, mark, label, code, pay, refuseBtn);
            if (!single) {
                card.addEventListener('click', () => {
                    if (chosen.has(p.tracking)) chosen.delete(p.tracking); else chosen.add(p.tracking);
                    const on = chosen.has(p.tracking);
                    card.classList.toggle('is-on', on);
                    card.setAttribute('aria-checked', String(on));
                    mark.textContent = on ? '✓' : '';
                    refresh();
                    bump();
                });
            }
            grid.append(card);
        }
        box.append(grid, summary);

        const allBtn = el('button', { type: 'button', className: 'sat-pick__btn sat-pick__btn--all', textContent: '全部都拿' });
        allBtn.addEventListener('click', () => { save(all, new Set(all.map(p => p.tracking))); close(); });
        confirmBtn.addEventListener('click', () => { if (chosen.size) { save(all, chosen); close(); } });
        if (single) {
            summary.style.display = 'none';
            confirmBtn.textContent = '確認領取';
        }
        const row = el('div', { className: 'sat-pick__row' }, single ? [confirmBtn] : [allBtn, confirmBtn]);
        box.append(row);
        overlay.append(box);
        (document.body || document.documentElement).append(overlay);
        try { document.documentElement.dataset.satPicking = '1'; } catch (e) {}
        if (!isDemo) stopLoading();
        try { window.dispatchEvent(new CustomEvent('sat-pick-opened')); } catch (e) {}
        keepOnTop();
        if (!isDemo) diag('已顯示勾選畫面（' + all.length + ' 件）');
        refresh();
        // 客人走掉沒選：當作全部都拿
        const bump = () => {
            clearTimeout(closeTimer);
            closeTimer = setTimeout(() => { save(all, new Set(all.map(p => p.tracking))); close(); }, AUTO_CLOSE_MS);
        };
        bump();
    }

    function sendMsg(m) {
        return new Promise(res => {
            try { chrome.runtime.sendMessage(m, x => { void chrome.runtime.lastError; res(x || { ok: false }); }); } catch (e) { res({ ok: false }); }
        });
    }
    // 之前標過「不取、等退回」的包裹：勾選畫面自動標出來（查不到就算了，不影響流程）
    async function markRefused(groups) {
        const all = groups.flatMap(g => g.parcels);
        if (!all.length) return;
        const r = await Promise.race([sendMsg({ type: 'refused:get', trackings: all.map(p => p.tracking) }), new Promise(res => setTimeout(() => res({ ok: false }), 4000))]);
        if (!r.ok || !Array.isArray(r.refused)) return;
        const set = new Set(r.refused);
        for (const p of all) if (set.has(p.tracking)) p.refused = true;
    }

    // ---- 查詢中：先把蝦皮包裹頁藏起來，蓋一層「讀取中」，免得客人先看到沒過濾的件數 ----
    let loadingTimer = null;
    let loadingUntil = 0;
    function ensureLoadingStyle() {
        if (document.getElementById('sat-pick-loading-style')) return;
        const s = document.createElement('style');
        s.id = 'sat-pick-loading-style';
        s.textContent = [
            'html[data-sat-pick-loading] .sp-parcel-collection{visibility:hidden!important}',
            '#sat-pick-loading{position:fixed;inset:0;z-index:2147483646;background:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:28px;font-family:system-ui,"Noto Sans TC",sans-serif}',
            '#sat-pick-loading .sat-pick-loading__spin{width:84px;height:84px;border-radius:50%;border:10px solid #e2e8f0;border-top-color:#ee4d2d;animation:sat-pick-spin .9s linear infinite}',
            '#sat-pick-loading .sat-pick-loading__text{font-size:clamp(28px,3.6vw,46px);font-weight:900;color:#282828}',
            '@keyframes sat-pick-spin{to{transform:rotate(360deg)}}'
        ].join('');
        (document.head || document.documentElement).append(s);
    }
    // maxMs：查詢中 30 秒；已查到、等客人驗證完時跟著等 3 分鐘
    function startLoading(maxMs) {
        ensureLoadingStyle();
        loadingUntil = Date.now() + (maxMs || 30000);
        try { document.documentElement.dataset.satPickLoading = '1'; } catch (e) {}
        clearInterval(loadingTimer);
        // 只有包裹頁真的出現時才蓋「讀取中」（驗證碼頁不擋）
        loadingTimer = setInterval(() => {
            if (Date.now() > loadingUntil) { stopLoading(); return; }
            const page = document.querySelector('.sp-parcel-collection');
            const want = !!page && page.getClientRects().length > 0 && !overlay;
            let cover = document.getElementById('sat-pick-loading');
            if (want && !cover) {
                cover = el('div', { id: 'sat-pick-loading' }, [
                    el('div', { className: 'sat-pick-loading__spin' }),
                    el('div', { className: 'sat-pick-loading__text', textContent: '正在讀取您的包裹，請稍候…' })
                ]);
                (document.body || document.documentElement).append(cover);
            } else if (!want && cover) cover.remove();
        }, 150);
    }
    function stopLoading() {
        clearInterval(loadingTimer); loadingTimer = null;
        try { delete document.documentElement.dataset.satPickLoading; } catch (e) {}
        const cover = document.getElementById('sat-pick-loading');
        if (cover) cover.remove();
    }

    // 排查用：只記數量，不記電話、姓名、單號
    const log = (...a) => { try { console.info('[報到選件]', ...a); } catch (e) {} };
    // 最後狀態存到本機，插件選單的報到機卡片會顯示（只有步驟和數量，沒有個資）
    function diag(text) {
        log(text);
        try { chrome.storage.local.set({ checkinSelectDiag: { text: String(text), at: Date.now() } }); } catch (e) {}
    }
    let lastLookupNote = '';
    let lookupStats = { co: 0, rows: 0, mine: 0, used: 0, keys: '', orderKeys: '' };

    window.addEventListener('spx-ext-check-phone', async e => {
        if (!enabled) { diag('收到報到資料，但「讓客人勾選」開關沒開（或報到機模式沒開）'); return; }
        let j;
        try { j = JSON.parse(e.detail); } catch (err) { log('報到資料不是 JSON'); return; }
        if (!j || j.retcode !== 0 || !j.data) { diag('蝦皮查手機回應 retcode ' + (j && j.retcode)); return; }
        const list = Array.isArray(j.data.check_in_list) ? j.data.check_in_list : [];
        log('收件人數', list.length, '欄位', Object.keys(j.data).join(','));
        if (!list.length) { diag('收到報到資料，但收件人數 0'); return; }
        const key = list.map(r => (r.check_in_order_list || []).map(o => o && o.co_num).join(',')).join('|');
        if (key === lastPhoneKey && overlay) return;
        lastPhoneKey = key;
        lookupStats = { co: 0, rows: 0, mine: 0, used: 0, keys: '', orderKeys: '' };
        lastLookupNote = '';
        startLoading();
        const groups = [];
        // 這台帳號之前查詢被拒（沒權限）：直接請櫃檯代查，不再白跑一輪
        const denied = await localDeniedRecently();
        if (!denied) {
            for (const r of list.slice(0, 5)) {
                try { groups.push({ parcels: await parcelsFor(r) }); } catch (err) {}
                if (lookupDenied) break;
            }
            if (lookupDenied) markLocalDenied();
        }
        log('查到包裹數', groups.map(g => g.parcels.length).join('+'));
        if (!groups.some(g => g.parcels.length)) {
            // 報到機帳號查不到：請同店的櫃檯電腦代查
            const viaCounter = await askCounter(list.slice(0, 5));
            if (viaCounter) {
                groups.length = 0;
                groups.push(...viaCounter);
            }
        }
        if (!groups.some(g => g.parcels.length)) {
            stopLoading();
            const s = lookupStats;
            diag('收到報到資料（' + list.length + ' 位收件人），但查不到逐件包裹：' + (lastLookupNote || '查詢結果是空的') +
                '｜報到單 ' + s.co + ' 張、查回 ' + s.rows + ' 筆、對到 ' + s.mine + ' 筆' +
                (s.orderKeys ? '｜報到單欄位：' + s.orderKeys : '') + (s.keys ? '｜包裹欄位：' + s.keys : ''));
            return;
        }
        await markRefused(groups);
        // 只有一件：沒什麼好選的（設定可關）
        if (skipSingle && groups.reduce((s, g) => s + g.parcels.length, 0) === 1) {
            stopLoading();
            diag('只有 1 件包裹，依設定不顯示勾選畫面');
            return;
        }
        currentGroups = groups;
        showAfterVerify(groups);
    });

    // 報到機：把報到單號交給 v3，等櫃檯電腦用它自己的蝦皮帳號查好傳回來（最多約 25 秒）
    async function askCounter(recipients) {
        const perRecipient = recipients.map(r => [...new Set((r.check_in_order_list || []).map(o => String((o && o.co_num) || '')).filter(Boolean))]);
        const coNums = [...new Set(perRecipient.flat())].slice(0, 10);
        if (!coNums.length) return null;
        diag('報到機查不到逐件包裹（' + (lastLookupNote || '查詢結果是空的') + '），請櫃檯電腦代查中…');
        let r;
        try {
            r = await new Promise(res => chrome.runtime.sendMessage({ type: 'lookup:ask', coNums }, x => { void chrome.runtime.lastError; res(x || { ok: false, error: 'no_response' }); }));
        } catch (e) { r = { ok: false, error: 'invalidated' }; }
        if (!r.ok) { lastLookupNote += '｜櫃檯代查失敗：' + r.error; return null; }
        if (r.status !== 'done' || !r.parcels.length) {
            const why = { unclaimed: '沒有櫃檯電腦回應（櫃檯要開著蝦皮分頁、報到機模式關閉、v3 已連線）', timeout: '櫃檯電腦逾時', failed: '櫃檯電腦也查不到：' + (r.error || ''), gone: '請求過期' }[r.status] || r.status;
            lastLookupNote += '｜櫃檯代查：' + why;
            return null;
        }
        return perRecipient.map((cos, i) => {
            const parcels = r.parcels.filter(p => cos.includes(p.co) || (!p.co && i === 0));
            for (const p of parcels) if (!p.co) p.co = cos[0] || '';
            parcels.coNums = cos;
            return { parcels };
        });
    }

    // 櫃檯代查用：不共用 lastLookupNote（同時查好幾張）
    async function counterQuery(co) {
        const qs = new URLSearchParams({ sample_co_num: co, sort_name: 'storage_id' });
        const res = await fetch('/sp-api/point/collection/order/pending_collection/list?' + qs, { credentials: 'include', cache: 'no-store' });
        if (!res.ok) return { co, rows: [], note: '櫃檯查詢 HTTP ' + res.status };
        const j = await res.json();
        if (!j || j.retcode !== 0) return { co, rows: [], note: '櫃檯查詢 retcode ' + (j && j.retcode) };
        const d = j.data;
        return { co, rows: (Array.isArray(d) ? d : (d && Array.isArray(d.list) ? d.list : [])).filter(x => x && typeof x === 'object'), note: '' };
    }

    // 櫃檯電腦（不是報到機模式）：幫報到機代查。同一台電腦只有一個蝦皮分頁負責（Web Locks）
    async function counterLoop() {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        for (;;) {
            if (!settingsLoaded || kioskMode) { await sleep(15000); continue; }
            let r;
            try {
                r = await new Promise(res => chrome.runtime.sendMessage({ type: 'lookup:claim' }, x => { void chrome.runtime.lastError; res(x || { ok: false, error: 'no_response' }); }));
            } catch (e) { return; } // 擴充功能重新載入：這份舊程式停下
            if (!r.ok) { await sleep(r.error === 'not_configured' || r.error === 'permission' || r.error === 'unauthorized' ? 60000 : 5000); continue; }
            if (!r.job) continue;
            const out = [];
            let error = null;
            try {
                // 幾張報到單同時查
                const results = await Promise.all(r.job.coNums.map(co => counterQuery(co).catch(() => ({ co, rows: [], note: '查詢錯誤' }))));
                for (const { co, rows, note } of results) {
                    if (!rows.length && note) { error = note; continue; }
                    const mine = rows.filter(x => String(x.co_num || '') === co);
                    for (const x of (mine.length ? mine : rows)) {
                        const tn = String(x.shipment_id || x.scan_tracking_number || '').toUpperCase().trim();
                        if (tn && !out.some(p => p.tracking === tn)) out.push({ tracking: tn, cod: amountOf(x), co });
                    }
                }
            } catch (e) { error = '查詢錯誤'; }
            log('幫報到機代查', r.job.coNums.length, '張報到單，', out.length, '件');
            try { chrome.runtime.sendMessage({ type: 'lookup:result', id: r.job.id, parcels: out, error: out.length ? null : (error || '查不到包裹') }, () => void chrome.runtime.lastError); } catch (e) { return; }
        }
    }
    if (window.top === window && navigator.locks) {
        setTimeout(() => {
            navigator.locks.request('sat-pickup-lookup-counter', () => counterLoop()).catch(() => {});
        }, 3000);
    }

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
        diag('查到 ' + groups.reduce((s, g) => s + g.parcels.length, 0) + ' 件，等驗證完成、進到包裹頁再顯示');
        startLoading(3 * 60 * 1000);
        pendingTimer = setInterval(() => {
            if (Date.now() - started > 3 * 60 * 1000) { clearInterval(pendingTimer); stopLoading(); diag('等了 3 分鐘都沒看到包裹頁（.sp-parcel-collection），取消勾選畫面'); return; }
            // 以包裹頁出現為準（驗證碼頁可能還留在頁面裡）
            if (onScreen('.sp-parcel-collection')) {
                clearInterval(pendingTimer);
                show(groups);
            }
        }, 300);
    }
    setTimeout(() => diag('已載入於 ' + location.pathname + '，開關' + (enabled ? '開' : '關')), 1500);

    // 插件設定頁的「預覽」：用假包裹顯示勾選畫面（不查蝦皮、不送 v3）
    try {
        chrome.runtime.onMessage.addListener(msg => {
            if (!msg || msg.action !== 'previewCheckinSelect') return;
            show([{ parcels: [
                { tracking: 'TW0000000001234', cod: 350 },
                { tracking: 'TW0000000005678', cod: 0 },
                { tracking: 'SPXTW00000009012', cod: 129 }
            ] }], true);
            demo = true;
        });
    } catch (e) {}
})();

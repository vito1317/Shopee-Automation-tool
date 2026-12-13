// 賣家寄件收據批次列印（v6.33.0）
// 在 SPX「賣家寄件」清單（/inbound-management/receive-task）每列加勾選框，勾選後一次列印紙本收據。
// 流程與原生詳細頁「列印收據 → 確認」相同：
//   1. POST /sp-api/point/dop/receive_task/e_receipt/print_multiple {receive_task_id, confirm_flag: 1}
//      → template_list [{ url, width, height, template_unique_key }]
//   2. GET  /sp-api/point/print/printer_conf/get → 依 template_unique_key 找門市設定的印表機
//   3. POST https://printproxy.wms.shopeemobile.com:21317/api/print（店裡電腦上的 Turtle 列印程式）
//      { file_path, device, width, height, repeat_times }
//   Turtle 沒啟動時，和原生一樣改為開啟 PDF。
(() => {
    'use strict';

    const LIST_PATH = '/inbound-management/receive-task';
    const TURTLE = 'https://printproxy.wms.shopeemobile.com:21317';
    // 彈出選單對「還沒存過」的開關一律顯示為開（popup.js：data[key] === undefined → true），
    // 這裡也照同樣慣例預設開啟，否則選單顯示開、功能卻沒啟動。
    const state = { masterEnabled: false, kioskModeEnabled: false, featureReceiptBatchEnabled: true };
    const selected = new Set(); // 跨頁保留勾選
    let printerMap = null;
    let busy = false;
    let turtleOnline = null;
    let log = [];
    let timer = null;

    // 印表機對應精靈存檔後，下次列印重新讀取門市設定
    document.addEventListener('sat-printer-conf-changed', () => { printerMap = null; });

    const enabled = () => state.masterEnabled && !state.kioskModeEnabled && state.featureReceiptBatchEnabled;
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const onListPage = () => location.pathname.replace(/\/$/, '') === LIST_PATH;

    // ---------- SPX / Turtle ----------
    function csrfToken() {
        const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
        return m ? decodeURIComponent(m[1]) : '';
    }

    async function spx(path, body) {
        const res = await fetch(path, {
            method: body ? 'POST' : 'GET',
            credentials: 'include',
            headers: body ? { 'Content-Type': 'application/json', 'X-CSRFToken': csrfToken() } : {},
            body: body ? JSON.stringify(body) : undefined,
        });
        const j = await res.json();
        if (j.retcode !== 0) throw new Error(j.message || `SPX 錯誤 ${j.retcode}`);
        return j.data || {};
    }

    async function loadPrinterMap() {
        if (printerMap) return printerMap;
        printerMap = {};
        try {
            const d = await spx('/sp-api/point/print/printer_conf/get');
            for (const p of d.list || []) {
                if (p.template_unique_key && p.printer_name) printerMap[p.template_unique_key] = p.printer_name;
            }
        } catch (e) {
            console.warn('[收據批次] 讀取印表機設定失敗，改用預設印表機', e);
        }
        return printerMap;
    }

    async function checkTurtle() {
        try {
            const ctl = new AbortController();
            const t = setTimeout(() => ctl.abort(), 3000);
            const j = await fetch(`${TURTLE}/api/health`, { signal: ctl.signal }).then((r) => r.json());
            clearTimeout(t);
            turtleOnline = j.retcode === 0;
        } catch (_) {
            turtleOnline = false;
        }
        render();
    }

    async function turtlePrint(t, device) {
        // Turtle /api/print 不帶頁數時預設 begin_page=end_page=1（只印第 1 頁）；
        // 0 代表不限頁數，整份 PDF 都印。其餘參數比照 SPX 原生呼叫明確帶上。
        const res = await fetch(`${TURTLE}/api/print`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                // SPX 回的是相對路徑（/sp-api/templatedownload/...）；Turtle 只收 http(s):// 開頭 → 補上網域
                file_path: new URL(t.url, location.origin).href,
                device,
                width: t.width,
                height: t.height,
                begin_page: 0,
                end_page: 0,
                scale: 100,
                orientation: 1,
                repeat_times: 1,
            }),
        });
        const j = await res.json();
        if (j.retcode !== 0) throw new Error(j.message || `Turtle 錯誤 ${j.retcode}`);
    }

    // ---------- 表格 ----------
    // SSC 表格：表頭與內容是兩張 table；每列第 0 欄原本是空白欄（放勾選框），第 1 欄任務編號，第 2 欄狀態
    function bodyRows() {
        return [...document.querySelectorAll('tr.ssc-table-row')].filter((tr) => tr.children.length > 3);
    }
    const taskIdOf = (tr) => (tr.children[1]?.textContent.match(/DRT[0-9A-Z]{6,24}/) || [])[0] || null;
    const isDone = (tr) => (tr.children[2]?.textContent || '').trim() === '完成';

    // 所有表頭（含往下捲時出現的固定表頭複本）第 0 欄的空白格
    function headerCells() {
        return [...document.querySelectorAll('thead tr')]
            .map((tr) => tr.children[0])
            .filter((th) => th && th.tagName === 'TH' && th.textContent.trim() === '');
    }

    function doneIdsOnPage() {
        return bodyRows().filter(isDone).map(taskIdOf).filter(Boolean);
    }

    function setPageSelected(on) {
        for (const id of doneIdsOnPage()) on ? selected.add(id) : selected.delete(id);
        inject();
    }

    function inject() {
        if (!enabled() || !onListPage()) return cleanup();

        for (const th of headerCells()) {
            if (th.querySelector('.rb-all')) continue;
            const all = document.createElement('input');
            all.type = 'checkbox';
            all.className = 'rb-all';
            all.title = '全選本頁已完成的任務';
            all.style.cssText = 'width:16px;height:16px;cursor:pointer';
            all.addEventListener('click', (e) => e.stopPropagation());
            all.addEventListener('change', () => setPageSelected(all.checked));
            th.appendChild(all);
        }

        let doneOnPage = 0;
        let checkedOnPage = 0;
        for (const tr of bodyRows()) {
            const id = taskIdOf(tr);
            if (!id) continue;
            const cell = tr.children[0];
            let cb = cell.querySelector('.rb-cb');
            if (!cb) {
                cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.className = 'rb-cb';
                cb.style.cssText = 'width:16px;height:16px;cursor:pointer';
                cb.addEventListener('click', (e) => e.stopPropagation());
                cb.addEventListener('change', () => {
                    cb.checked ? selected.add(cb.dataset.id) : selected.delete(cb.dataset.id);
                    render();
                });
                cell.appendChild(cb);
            }
            // 翻頁時 SPX 會重用同一列 DOM → 每次都重新綁定任務編號
            const done = isDone(tr);
            cb.dataset.id = id;
            cb.disabled = !done || busy;
            cb.checked = selected.has(id);
            cb.title = done ? '勾選以批次列印收據' : '任務尚未完成，沒有收據';
            if (done) doneOnPage++;
            if (done && cb.checked) checkedOnPage++;
        }
        const pageAllChecked = doneOnPage > 0 && checkedOnPage === doneOnPage;
        document.querySelectorAll('.rb-all').forEach((el) => {
            el.checked = pageAllChecked;
            el.disabled = busy || doneOnPage === 0;
        });
        render();
    }

    function cleanup() {
        document.querySelectorAll('.rb-cb, .rb-all').forEach((el) => el.remove());
        document.getElementById('rb-bar')?.remove();
    }

    // ---------- 操作列 ----------
    function render() {
        if (!enabled() || !onListPage() || !document.body) return; // document_start 時 body 可能還沒出現
        let bar = document.getElementById('rb-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'rb-bar';
            bar.style.cssText =
                'position:fixed;right:24px;bottom:24px;z-index:9999;width:320px;background:#fff;border:1px solid #e5e5e5;' +
                'border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.15);padding:12px 14px;font-size:13px;color:#333';
            document.body.appendChild(bar);
            checkTurtle();
        }
        const pageIds = doneIdsOnPage();
        const pageAll = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
        const turtle =
            turtleOnline === null ? '檢查中…' : turtleOnline ? '<span style="color:#15803d">✓ Turtle 在線</span>' : '<span style="color:#b45309">Turtle 未啟動（會改為開啟 PDF）</span>';
        const rows = log
            .slice(-6)
            .map((l) => `<div style="color:${l.ok ? '#15803d' : '#b91c1c'}">${l.ok ? '✓' : '✗'} ${esc(l.id)}${l.msg ? '：' + esc(l.msg) : ''}</div>`)
            .join('');
        bar.innerHTML = `
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
                <b style="font-size:14px">🖨️ 收據批次列印</b>
                <span style="margin-left:auto;font-size:12px">${turtle}</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px">
                <span>已選 <b>${selected.size}</b> 筆（可跨頁）</span>
                <button id="rb-page" style="margin-left:auto;border:1px solid #ddd;border-radius:6px;padding:2px 8px;background:#fff;cursor:pointer" ${busy || !pageIds.length ? 'disabled' : ''}>${pageAll ? '取消本頁' : '全選本頁'}</button>
                <button id="rb-clear" style="border:1px solid #ddd;border-radius:6px;padding:2px 8px;background:#fff;cursor:pointer" ${busy || !selected.size ? 'disabled' : ''}>清除</button>
            </div>
            <button id="rb-print" style="margin-top:8px;width:100%;border:0;border-radius:8px;padding:8px;font-weight:bold;color:#fff;cursor:pointer;background:${busy || !selected.size ? '#f3a68f' : '#ee4d2d'}" ${busy || !selected.size ? 'disabled' : ''}>
                ${busy ? '列印中…' : `列印勾選的收據（${selected.size}）`}
            </button>
            ${rows ? `<div style="margin-top:8px;max-height:120px;overflow:auto;font-size:12px">${rows}</div>` : ''}`;
        bar.querySelector('#rb-page').onclick = () => setPageSelected(!pageAll);
        bar.querySelector('#rb-clear').onclick = () => {
            selected.clear();
            inject();
        };
        bar.querySelector('#rb-print').onclick = printSelected;
    }

    async function printSelected() {
        if (busy || !selected.size) return;
        if (!confirm(`收據已會寄到用戶信箱。確定要列印 ${selected.size} 筆紙本收據？`)) return;
        busy = true;
        log = [];
        inject();
        await checkTurtle();
        const map = await loadPrinterMap();

        for (const id of [...selected]) {
            try {
                const d = await spx('/sp-api/point/dop/receive_task/e_receipt/print_multiple', { receive_task_id: id, confirm_flag: 1 });
                const templates = (d.template_list || []).filter((t) => t && t.url);
                if (!templates.length) throw new Error('SPX 沒有回傳收據');
                let opened = false;
                for (const t of templates) {
                    if (turtleOnline) {
                        await turtlePrint(t, map[t.template_unique_key] || '');
                    } else {
                        window.open(t.url, '_blank'); // 與原生相同的備援：開 PDF 手動列印
                        opened = true;
                    }
                }
                log.push({ id, ok: true, msg: opened ? '已開啟 PDF' : '' });
                selected.delete(id);
            } catch (e) {
                log.push({ id, ok: false, msg: e.message });
            }
            render();
        }
        busy = false;
        inject();
    }

    // ---------- 開關 ----------
    function apply() {
        clearInterval(timer);
        timer = null;
        if (enabled()) {
            timer = setInterval(inject, 1000); // SPX 是 SPA，翻頁/換頁時持續補上勾選框
            inject();
        } else {
            cleanup();
        }
    }

    chrome.storage.sync.get(Object.keys(state), (data) => {
        for (const k of Object.keys(state)) state[k] = data[k] ?? state[k];
        apply();
    });
    chrome.storage.onChanged.addListener((changes, ns) => {
        if (ns !== 'sync') return;
        let touched = false;
        for (const k of Object.keys(changes)) {
            if (k in state) {
                state[k] = changes[k].newValue;
                touched = true;
            }
        }
        if (touched) apply();
    });
})();

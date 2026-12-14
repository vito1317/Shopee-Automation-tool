// interceptor.js — 頁面環境（MAIN world，由 content.js 用 script 標籤注入）
// 負責：裝箱時遇到「無效訂單」(1501010) 的自動修復重刷、TO 單列印後自動刷取、NDD 模式的 task 完成。
// 規則：
//   - XHR send 一律同步（設定用快取，還沒收到設定時視為關閉）。
//   - 修復前後送出 sat-api 事件（phase repair-start／repair-end，source 'ext'），讓 content 端的播報知道結果。
//   - 自己的提示只用 #extension-custom-message，文字一律 textContent；不改寫 SPX 的訊息元素。
//   - 直接送出的 POST 都帶 X-CSRFToken；所有 API 都用相對路徑。
(function() {
    'use strict';
    if (window.__satInterceptorLoaded) return;
    window.__satInterceptorLoaded = true;

    const originalFetch = window.fetch;
    const originalXhrOpen = XMLHttpRequest.prototype.open;
    const originalXhrSend = XMLHttpRequest.prototype.send;

    const DEFAULT_STATES = {
        masterEnabled: false,
        featureNextDayAutoScanEnabled: false,
        featureToAutoScanEnabled: false,
        featureNextDayNDDModeEnabled: false,
        nakedBoxPattern: ''
    };
    let featureStates = Object.assign({}, DEFAULT_STATES);

    const INVALID_MSG_WINDOW_MS = 3000;
    let expectInvalidUntil = 0;

    function parseStates(raw) {
        if (!raw) return null;
        try {
            const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return obj && typeof obj === 'object' ? Object.assign({}, DEFAULT_STATES, obj) : null;
        } catch (e) {
            return null;
        }
    }

    // 同步讀取：content.js 會把設定寫在 <html data-extension-features>，並送 extension-settings-loaded
    function currentStates() {
        const fromDataset = parseStates(document.documentElement && document.documentElement.dataset.extensionFeatures);
        if (fromDataset) featureStates = fromDataset;
        return featureStates;
    }

    // 裸箱碼（BOX999…）不是訂單也不是 RFID：絕不拿去修復、重送或刷取
    const DEFAULT_NAKED_RE = /^BOX9{6,}$/i;
    let nakedCache = { src: null, re: null };
    function isNakedBox(id) {
        const v = String(id == null ? '' : id).trim().toUpperCase();
        if (!v) return false;
        if (DEFAULT_NAKED_RE.test(v)) return true;
        const src = currentStates().nakedBoxPattern;
        if (!src || typeof src !== 'string') return false;
        if (nakedCache.src !== src) {
            let re = null;
            try { re = new RegExp(src, 'i'); } catch (e) { re = null; }
            nakedCache = { src, re };
        }
        return !!(nakedCache.re && nakedCache.re.test(v));
    }

    document.addEventListener('extension-settings-loaded', (event) => {
        // 跨 world 的 CustomEvent，detail 是 JSON 字串
        const s = parseStates(event && event.detail);
        if (s) featureStates = s;
    });

    const ADD_ORDER_PATH = '/sp-api/point/sorting/transport/order/add';
    const PRINT_TO_PATH = '/sp-api/point/sorting/box_to/transport_group/print';
    const SCAN_TO_PATH = '/sp-api/point/sorting/box_to/transport/scan';

    const NDD_ADD_ORDER_PATH = '/sp-api/point/dop/seller_dropoff/ndd/order/add';
    const NDD_CREATE_TASK_PATH = '/sp-api/point/dop/seller_dropoff/ndd/task/create';
    const NDD_COMPLETE_TASK_PATH = '/sp-api/point/dop/seller_dropoff/ndd/task/complete';
    const DRT_CREATE_CHECK_PATH = '/sp-api/point/dop/receive_task/create_check?task_type=0';
    const DRT_CREATE_PATH = '/sp-api/point/dop/receive_task/create';
    const DRT_ADD_ORDER_PATH = '/sp-api/point/dop/receive_task/order/add';
    const DRT_COMPLETE_PATH = '/sp-api/point/dop/receive_task/complete';

    const INVALID_ORDER_RETCODE = 1501010;
    const SUCCESS_SOUND_URL = '/static/media/success-alert.c7545e0a.mp3';
    const FAILURE_SOUND_URL = '/static/media/failure-alert.3a69fd73.mp3';
    const RETRY_DELAY_MS = 100;

    const retryingShipmentIds = new Set();
    let messageTimeoutId = null;
    let repairSeq = 0;

    function pathOf(url) {
        try {
            return new URL(String(url), location.href).pathname.replace(/\/+$/, '');
        } catch (e) {
            return String(url || '');
        }
    }

    function csrfToken() {
        const m = /(?:^|;\s*)csrftoken=([^;]+)/.exec(document.cookie || '');
        return m ? decodeURIComponent(m[1]) : '';
    }

    // 擴充自己送出的 POST：一律帶 CSRF header 與 cookie
    function postJson(path, bodyText) {
        return originalFetch(path, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrfToken() },
            body: bodyText
        });
    }

    function emitRepair(phase, id, path, data) {
        try {
            document.dispatchEvent(new CustomEvent('sat-api', {
                detail: JSON.stringify({ id, phase, source: 'ext', method: 'POST', path, data: data || null, ts: Date.now() })
            }));
        } catch (e) {}
    }

    function shipmentIdOf(bodyText) {
        try {
            const b = JSON.parse(bodyText);
            return b && b.shipment_id ? String(b.shipment_id) : '';
        } catch (e) {
            return '';
        }
    }

    function retcodeOf(text) {
        try {
            const d = JSON.parse(text);
            return d && typeof d.retcode === 'number' ? d.retcode : null;
        } catch (e) {
            return null;
        }
    }

    // 修復流程包一層：前後各送一次 repair 事件
    async function repairWithEvents(bodyText) {
        const id = 'repair-' + (++repairSeq) + '-' + Date.now();
        const shipmentId = shipmentIdOf(bodyText);
        // 裸箱碼：不修復、不送 repair 事件（content 端照一般失敗處理）
        if (isNakedBox(shipmentId)) return { success: false };
        emitRepair('repair-start', id, ADD_ORDER_PATH, { shipment_id: shipmentId });
        let result = { success: false };
        try {
            result = await performFixAndRetry(bodyText);
        } catch (e) {
            result = { success: false };
        }
        const retcode = result.success ? (retcodeOf(result.responseText) ?? 0) : INVALID_ORDER_RETCODE;
        emitRepair('repair-end', id, ADD_ORDER_PATH, { ok: !!result.success, retcode, shipment_id: shipmentId });
        return result;
    }

    async function completeNDDTask() {
        try {
            const receiveTaskId = document.documentElement.dataset.nddReceiveTaskId;
            if (!receiveTaskId) return;
            const completeResponse = await postJson(NDD_COMPLETE_TASK_PATH, JSON.stringify({ receive_task_id: receiveTaskId, options: {} }));
            if (completeResponse.ok) {
                const completeData = await completeResponse.json();
                if (completeData.retcode === 0) {
                    document.documentElement.dataset.nddReceiveTaskId = '';
                }
            }
        } catch (error) {
            console.warn('NDD: task 完成時發生錯誤', error);
        }
    }

    document.addEventListener('ndd-complete-task', () => {
        completeNDDTask();
    });

    // 提示框：只用自己的 #extension-custom-message（樣式在 content.css），文字用 textContent
    function showCustomMessage(text, iconType) {
        if (messageTimeoutId) clearTimeout(messageTimeoutId);
        const type = iconType === 'error' ? 'error' : iconType === 'success' ? 'success' : 'info';
        let box = document.getElementById('extension-custom-message');
        if (!box) {
            box = document.createElement('div');
            box.id = 'extension-custom-message';
            box.setAttribute('role', 'status');
            (document.body || document.documentElement).appendChild(box);
        }
        box.className = 'sat-toast sat-toast--' + type;
        const icon = document.createElement('span');
        icon.className = 'sat-toast__icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = type === 'success' ? '✓' : type === 'error' ? '!' : 'i';
        const msg = document.createElement('span');
        msg.className = 'sat-toast__text';
        msg.textContent = String(text == null ? '' : text);
        box.replaceChildren(icon, msg);
        box.hidden = false;

        if (type === 'success') playSound(SUCCESS_SOUND_URL);
        else if (type === 'error') playSound(FAILURE_SOUND_URL);

        messageTimeoutId = setTimeout(() => {
            box.hidden = true;
        }, 2000);
    }

    function playSound(url) {
        try {
            const p = new Audio(url).play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (e) {}
    }

    // 修復期間 SPX 會跳出「無效訂單」：只在修復開始後 3 秒內、只看 SPX 的訊息元素、排除自己的提示
    const observer = new MutationObserver((mutationsList) => {
        if (Date.now() > expectInvalidUntil) return;
        for (const mutation of mutationsList) {
            for (const node of mutation.addedNodes) {
                if (node.nodeType !== 1 || !node.classList || node.id === 'extension-custom-message') continue;
                if (!node.classList.contains('ssc-message') && !node.classList.contains('ssc-react-message')) continue;
                if (!String(node.textContent || '').includes('無效訂單')) continue;
                node.style.display = 'none';
                showCustomMessage('正在嘗試刷件', 'success');
                expectInvalidUntil = 0;
                return;
            }
        }
    });
    // interceptor 會在頁面很早的時候注入，那時 <body> 可能還不存在：先等它出現再監看
    function observeBodyWhenReady() {
        if (document.body) {
            observer.observe(document.body, { childList: true, subtree: true });
        } else {
            document.addEventListener('DOMContentLoaded', observeBodyWhenReady, { once: true });
        }
    }
    observeBodyWhenReady();

    async function fetchValidDrtId() {
        try {
            const checkResponse = await originalFetch(DRT_CREATE_CHECK_PATH, { method: 'GET', credentials: 'include' });
            if (checkResponse.ok) {
                const checkData = await checkResponse.json();
                if (checkData.retcode === 0 && checkData.data) {
                    const taskId = checkData.data.receive_task_id || checkData.data.existed_task_id;
                    if (taskId) return taskId;
                }
            }
            const createResponse = await postJson(DRT_CREATE_PATH, JSON.stringify({ task_type: 0 }));
            if (createResponse.ok) {
                const createData = await createResponse.json();
                if (createData.retcode === 0 && createData.data && createData.data.task_id) {
                    return createData.data.task_id;
                }
            }
            return null;
        } catch (error) {
            return null;
        }
    }

    async function fetchValidNDDTaskId() {
        try {
            const createResponse = await postJson(NDD_CREATE_TASK_PATH, JSON.stringify({}));
            if (createResponse.ok) {
                const createData = await createResponse.json();
                if (createData.retcode === 0 && createData.data && createData.data.receive_task_id) {
                    return createData.data.receive_task_id;
                }
            }
            return null;
        } catch (error) {
            return null;
        }
    }

    async function performNDDFixAndRetry(originalBody, shipmentId) {
        try {
            const firstRetryResult = await performSingleNDDFixAttempt(originalBody, shipmentId);
            if (firstRetryResult.success) return firstRetryResult;
            await new Promise(resolve => setTimeout(resolve, 1000));
            showCustomMessage('第一次NDD修復失敗，正在進行第二次嘗試...', 'success');
            return await performSingleNDDFixAttempt(originalBody, shipmentId);
        } catch (error) {
            return { success: false };
        }
    }

    async function performSingleNDDFixAttempt(originalBody, shipmentId) {
        let receiveTaskId = document.documentElement.dataset.nddReceiveTaskId;
        if (!receiveTaskId || !receiveTaskId.trim()) {
            receiveTaskId = await fetchValidNDDTaskId();
            if (!receiveTaskId) return { success: false };
        }

        const addResponse = await postJson(NDD_ADD_ORDER_PATH, JSON.stringify({
            receive_task_id: receiveTaskId,
            shipment_id: shipmentId,
            scene: 'forward_dropoff'
        }));
        if (!addResponse.ok) return { success: false };

        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));

        const retryResponse = await postJson(ADD_ORDER_PATH, originalBody);
        if (!retryResponse.ok) return { success: false };
        const retryResponseText = await retryResponse.text();
        if (retcodeOf(retryResponseText) === INVALID_ORDER_RETCODE) return { success: false };
        setTimeout(() => {
            showCustomMessage('已自動刷件(NDD模式)', 'success');
        }, 50);
        document.documentElement.dataset.nddReceiveTaskId = receiveTaskId;
        return { success: true, responseText: retryResponseText, receiveTaskId };
    }

    async function performSingleFixAttempt(originalBody, shipmentId) {
        const receiveTaskId = await fetchValidDrtId();
        if (!receiveTaskId) return { success: false };

        const fixResponse = await postJson(DRT_ADD_ORDER_PATH, JSON.stringify({ order_id: shipmentId, receive_task_id: receiveTaskId }));
        if (!fixResponse.ok) return { success: false };

        const completeResponse = await postJson(DRT_COMPLETE_PATH, JSON.stringify({
            esf_flag: false,
            receive_task_id: receiveTaskId,
            operation_info: { operation_mode: 2, operation_device: 1 }
        }));
        if (!completeResponse.ok) return { success: false };

        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));

        const retryResponse = await postJson(ADD_ORDER_PATH, originalBody);
        if (!retryResponse.ok) return { success: false };
        const retryResponseText = await retryResponse.text();
        if (retcodeOf(retryResponseText) === INVALID_ORDER_RETCODE) return { success: false };
        setTimeout(() => {
            showCustomMessage('已自動刷件', 'success');
        }, 50);
        return { success: true, responseText: retryResponseText };
    }

    async function performToAutoScan(responseBody) {
        let toNumbers = [];
        try {
            const data = JSON.parse(responseBody);
            toNumbers = ((data && data.data && data.data.success_list) || []).map(item => item && item.to_number).filter(n => n && !isNakedBox(n));
        } catch (e) {
            return;
        }
        if (toNumbers.length === 0) return;
        showCustomMessage('列印成功，並自動刷取', 'success');
        for (const to_number of toNumbers) {
            const id = 'toscan-' + (++repairSeq) + '-' + Date.now();
            emitRepair('repair-start', id, SCAN_TO_PATH, { to_number });
            let ok = false;
            let retcode = -1;
            try {
                const r = await postJson(SCAN_TO_PATH, JSON.stringify({ to_number }));
                const text = r.ok ? await r.text() : '';
                retcode = retcodeOf(text);
                ok = r.ok && retcode === 0;
            } catch (e) {}
            emitRepair('repair-end', id, SCAN_TO_PATH, { ok, retcode, to_number });
        }
    }

    async function performFixAndRetry(originalBody) {
        const shipmentId = shipmentIdOf(originalBody);
        if (!shipmentId || isNakedBox(shipmentId) || retryingShipmentIds.has(shipmentId)) return { success: false };
        retryingShipmentIds.add(shipmentId);
        try {
            if (currentStates().featureNextDayNDDModeEnabled) {
                return await performNDDFixAndRetry(originalBody, shipmentId);
            }
            const firstRetryResult = await performSingleFixAttempt(originalBody, shipmentId);
            if (firstRetryResult.success) return firstRetryResult;
            await new Promise(resolve => setTimeout(resolve, 1000));
            showCustomMessage('第一次修復失敗，正在進行第二次嘗試...', 'success');
            return await performSingleFixAttempt(originalBody, shipmentId);
        } catch (error) {
            return { success: false };
        } finally {
            retryingShipmentIds.delete(shipmentId);
        }
    }

    XMLHttpRequest.prototype.open = function(method, url) {
        this._requestMethod = method;
        this._requestUrl = url;
        return originalXhrOpen.apply(this, arguments);
    };

    // 同步：不 await 任何東西，回傳值跟原本的 send 一樣
    XMLHttpRequest.prototype.send = function(body) {
        const localStates = currentStates();
        const method = String(this._requestMethod || '').toUpperCase();
        if (localStates.masterEnabled && this._requestUrl && method === 'POST') {
            const path = pathOf(this._requestUrl);
            if (localStates.featureNextDayAutoScanEnabled && path === ADD_ORDER_PATH) {
                const xhr = this;
                const originalOnReadyStateChange = this.onreadystatechange;
                // 已知問題（KI-1）：axios 用 onloadend 讀回應，這裡改寫的回應它讀不到；播報以 repair 事件為準
                this.onreadystatechange = async function() {
                    if (xhr.readyState === 4) {
                        try {
                            const responseData = JSON.parse(xhr.responseText);
                            if (responseData.retcode === INVALID_ORDER_RETCODE) {
                                expectInvalidUntil = Date.now() + INVALID_MSG_WINDOW_MS;
                                const retryResult = await repairWithEvents(typeof body === 'string' ? body : '');
                                if (retryResult.success) {
                                    Object.defineProperty(xhr, 'responseText', { value: retryResult.responseText, writable: true });
                                    Object.defineProperty(xhr, 'status', { value: 200, writable: true });
                                    Object.defineProperty(xhr, 'statusText', { value: 'OK', writable: true });
                                }
                            }
                        } catch (e) {}
                    }
                    if (originalOnReadyStateChange) {
                        originalOnReadyStateChange.apply(xhr, arguments);
                    }
                };
            }

            if (localStates.featureToAutoScanEnabled && path === PRINT_TO_PATH) {
                this.addEventListener('load', function() {
                    if (this.status === 200) performToAutoScan(this.responseText);
                });
            }
        }
        return originalXhrSend.apply(this, arguments);
    };

    window.fetch = async function(...args) {
        const [urlOrRequest, config] = args;
        const localStates = currentStates();
        const url = (typeof urlOrRequest === 'string' || urlOrRequest instanceof URL) ? String(urlOrRequest) : (urlOrRequest && urlOrRequest.url) || '';
        const method = String((config && config.method) || (urlOrRequest && urlOrRequest.method) || 'GET').toUpperCase();

        if (localStates.masterEnabled && method === 'POST') {
            const path = pathOf(url);
            if (localStates.featureNextDayAutoScanEnabled && path === ADD_ORDER_PATH) {
                try {
                    const request = new Request(urlOrRequest, config);
                    const requestClone = request.clone();
                    const response = await originalFetch(request);
                    const responseData = await response.clone().json();
                    if (responseData.retcode === INVALID_ORDER_RETCODE) {
                        expectInvalidUntil = Date.now() + INVALID_MSG_WINDOW_MS;
                        const retryResult = await repairWithEvents(await requestClone.text());
                        if (retryResult.success) {
                            return new Response(retryResult.responseText, { status: 200, statusText: 'OK', headers: response.headers });
                        }
                    }
                    return response;
                } catch (error) {
                    return originalFetch(urlOrRequest, config);
                }
            }

            if (localStates.featureToAutoScanEnabled && path === PRINT_TO_PATH) {
                const response = await originalFetch(urlOrRequest, config);
                if (response.ok) {
                    response.clone().text().then(performToAutoScan, () => {});
                }
                return response;
            }
        }
        return originalFetch(...args);
    };

    // ---- 報到機：把 check_phone 的回應（只讀）交給擴充功能，讓客人勾選這次要拿的包裹 ----
    const CHECK_PHONE_PART = '/collection/check_in/check_phone';
    let emitCheckPhone = function(text) {
        try { window.dispatchEvent(new CustomEvent('spx-ext-check-phone', { detail: String(text || '') })); } catch (e) {}
    };
    // 客人勾選後：把報到頁 Vuex 裡的 check_in_list 件數／金額改成只算勾選的（只影響畫面顯示；
    // 蝦皮的 confirm_print 只送收件人資訊，不送件數金額）
    function findCheckInList(root, coSet, depth) {
        if (!root || typeof root !== 'object' || depth > 6) return null;
        if (Array.isArray(root.check_in_list) && root.check_in_list.some(r => (r && r.check_in_order_list || []).some(o => coSet.has(String(o && o.co_num))))) {
            return root.check_in_list;
        }
        for (const k of Object.keys(root)) {
            const v = root[k];
            if (v && typeof v === 'object' && !(v instanceof Node)) {
                const hit = findCheckInList(v, coSet, depth + 1);
                if (hit) return hit;
            }
        }
        return null;
    }
    // 找 Vuex store：Vue 2（元素上的 __vue__）或 Vue 3（__vue_app__ 的 globalProperties.$store）
    function findStore() {
        for (const el of document.querySelectorAll('[data-v-app], #app, body > div')) {
            const app = el.__vue_app__;
            const s = app && app.config && app.config.globalProperties && app.config.globalProperties.$store;
            if (s) return s;
        }
        for (const el of document.querySelectorAll('body *')) {
            const vm = el.__vue__;
            if (vm && vm.$store) return vm.$store;
        }
        return null;
    }
    let filterPlan = null;
    let filterTimer = null;
    function applyFilter(report) {
        const plan = filterPlan;
        if (!plan) return;
        const coSet = new Set(Object.keys(plan.byCo));
        const store = findStore();
        const list = store && findCheckInList(store.state, coSet, 0);
        let patched = 0;
        if (list) {
            for (const r of list) {
                let rowCount = 0, rowAmount = 0, touched = false;
                for (const o of (r && r.check_in_order_list) || []) {
                    const v = plan.byCo[String(o && o.co_num)];
                    if (!v) continue;
                    touched = true;
                    if (typeof o.order_count === 'number' && o.order_count !== v.count) { o.order_count = v.count; patched++; }
                    if (typeof o.total_amount === 'number' && o.total_amount !== v.amount) { o.total_amount = v.amount; patched++; }
                    rowCount += v.count; rowAmount += v.amount;
                }
                // 收件人那一列如果也有合計，一起改
                if (touched && r) {
                    if (typeof r.order_count === 'number' && r.order_count !== rowCount) { r.order_count = rowCount; patched++; }
                    if (typeof r.total_amount === 'number' && r.total_amount !== rowAmount) { r.total_amount = rowAmount; patched++; }
                }
            }
        }
        if (report) {
            try { window.dispatchEvent(new CustomEvent('spx-ext-checkin-filter-result', { detail: JSON.stringify({ store: !!store, list: !!list, patched }) })); } catch (e) {}
        }
    }
    if (typeof window.addEventListener === 'function') window.addEventListener('spx-ext-checkin-filter', e => {
        let plan;
        try { plan = JSON.parse(e.detail); } catch (err) { return; }
        if (!plan || typeof plan.byCo !== 'object') return;
        filterPlan = plan;
        applyFilter(true);
        // SPX 之後可能重新載入資料把件數蓋回去：20 秒內持續套用
        clearInterval(filterTimer);
        const until = Date.now() + 20000;
        filterTimer = setInterval(() => {
            if (Date.now() > until) { clearInterval(filterTimer); filterPlan = null; return; }
            applyFilter(false);
        }, 400);
    });

    // 其他插件也可能改寫 XHR／fetch；如果它們蓋掉我們又沒有往下傳，就收不到 check_phone。
    // 所以每 2 秒檢查一次：我們的掛勾不在最外層就重新包一層（一律呼叫當時的版本，不會擋掉別人的）。
    function hookCheckinXhr() {
        if (typeof XMLHttpRequest !== 'function') return;
        const current = XMLHttpRequest.prototype.open;
        if (current && current.__satCheckin) return;
        const wrapped = function(method, url) {
            const u = typeof url === 'string' ? url : (url && url.href) || '';
            if (u.includes(CHECK_PHONE_PART) && !this.__satCheckinHooked) {
                this.__satCheckinHooked = true;
                this.addEventListener('load', function() {
                    if (this.status === 200) emitCheckPhone(this.responseText);
                });
            }
            return current.apply(this, arguments);
        };
        wrapped.__satCheckin = true;
        XMLHttpRequest.prototype.open = wrapped;
    }
    function hookCheckinFetch() {
        const current = window.fetch;
        if (typeof current !== 'function' || current.__satCheckin) return;
        const wrapped = function(urlOrRequest) {
            const p = current.apply(this, arguments);
            const url = typeof urlOrRequest === 'string' ? urlOrRequest : (urlOrRequest && urlOrRequest.url) || String(urlOrRequest || '');
            if (url.includes(CHECK_PHONE_PART)) {
                p.then(r => { if (r && r.ok) r.clone().text().then(emitCheckPhone).catch(() => {}); }).catch(() => {});
            }
            return p;
        };
        wrapped.__satCheckin = true;
        window.fetch = wrapped;
    }
    // 同一筆回應只交出一次（兩層掛勾都抓到時不重複）
    let lastCheckPhoneText = '';
    let lastCheckPhoneAt = 0;
    const emitOnce = emitCheckPhone;
    emitCheckPhone = function(text) {
        const now = Date.now();
        if (text === lastCheckPhoneText && now - lastCheckPhoneAt < 3000) return;
        lastCheckPhoneText = text;
        lastCheckPhoneAt = now;
        emitOnce(text);
    };
    hookCheckinXhr();
    hookCheckinFetch();
    setInterval(() => { hookCheckinXhr(); hookCheckinFetch(); }, 2000);
})();

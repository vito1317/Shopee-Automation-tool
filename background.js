const FEATURE_KEYS = [
    'masterEnabled',
    'featureFileScanEnabled',
    'featureQueueingEnabled',
    'featureQueueingAction',
    'featureNextDayEnabled',
    'featureNextDayAutoStartEnabled',
    'featureCheckoutEnabled',
    'featureCheckoutAction',
    'featureOneItemPerBoxEnabled',
    'featureTTSEnabled',
    'featureTTSLocationEnabled',
    'featureTTSAmountEnabled',
    'featureTTSAppearanceEnabled',
    'featureNextDayAutoScanEnabled',
    'featureToAutoScanEnabled'
];

const MIDNIGHT_ALARM = 'disableFeaturesAtMidnight';
const KIOSK_CLOSE_ALARM = 'kioskCloseAtNight';
const KIOSK_OPEN_ALARM = 'kioskOpenInMorning';

function disableAllFeatures() {
    const statesToSave = {};
    FEATURE_KEYS.forEach(key => {
        statesToSave[key] = false;
    });
    chrome.storage.sync.set(statesToSave);
}

function getScheduledTime(hour, minute) {
    const now = new Date();
    const time = new Date();
    time.setHours(hour, minute, 0, 0);
    if (now.getTime() > time.getTime()) {
        time.setDate(time.getDate() + 1);
    }
    return time.getTime();
}

function scheduleKioskAlarms(isKioskEnabled) {
    chrome.alarms.clear(KIOSK_CLOSE_ALARM);
    chrome.alarms.clear(KIOSK_OPEN_ALARM);

    if (isKioskEnabled) {
        chrome.alarms.create(KIOSK_CLOSE_ALARM, { when: getScheduledTime(22, 30), periodInMinutes: 24 * 60 });
        chrome.alarms.create(KIOSK_OPEN_ALARM, { when: getScheduledTime(11, 30), periodInMinutes: 24 * 60 });
    }
}

async function sendMessageToShopeeTabs(message) {
    try {
        const tabs = await chrome.tabs.query({ url: "https://sp.spx.shopee.tw/*" });
        if (!tabs || tabs.length === 0) {
            return false;
        }

        let sentCount = 0;
        for (const tab of tabs) {
            if (tab.id) {
                chrome.tabs.sendMessage(tab.id, message, (response) => {
                    if (chrome.runtime.lastError) { }
                });
                sentCount++;
            }
        }
        return sentCount > 0;
    } catch (error) {
        return false;
    }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === MIDNIGHT_ALARM) {
        disableAllFeatures();
    } else if (alarm.name === KIOSK_CLOSE_ALARM) {
        await sendMessageToShopeeTabs({ action: 'showKioskOverlay' });
    } else if (alarm.name === KIOSK_OPEN_ALARM) {
        await sendMessageToShopeeTabs({ action: 'hideKioskOverlay' });
    }
});

chrome.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'install') {
        const initialStates = {
            kioskModeEnabled: false,
        };
        FEATURE_KEYS.forEach(key => {
            initialStates[key] = false;
        });
        chrome.storage.sync.set(initialStates);
    }

    chrome.alarms.create(MIDNIGHT_ALARM, { when: getScheduledTime(0, 0), periodInMinutes: 24 * 60 });
    
    chrome.storage.sync.get('kioskModeEnabled', ({ kioskModeEnabled }) => {
        scheduleKioskAlarms(!!kioskModeEnabled);
    });
});

chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace === 'sync' && changes.kioskModeEnabled) {
        scheduleKioskAlarms(changes.kioskModeEnabled.newValue);
    }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'toggleTestOverlay') {
        (async () => {
            const success = await sendMessageToShopeeTabs({ action: 'toggleKioskOverlay' });
            sendResponse({ success: success });
        })();
        return true;
    } else if (request.action === 'checkKioskStatus') {
        chrome.storage.sync.get('kioskModeEnabled', ({ kioskModeEnabled }) => {
            if (kioskModeEnabled) {
                const now = new Date();
                const openTime = new Date();
                openTime.setHours(11, 30, 0, 0); 
                const closeTime = new Date();
                closeTime.setHours(22, 30, 0, 0);

                const isOpen = now >= openTime && now < closeTime;
                
                sendResponse({ show: !isOpen });
            } else {
                sendResponse({ show: false });
            }
        });
        return true;
    }
});

// ---- 包裹外觀：offscreen 文件在本機分析照片；v3 只用物流單號查店內拍照結果 ----
const OFFSCREEN_PATH = 'vision/offscreen.html';
const V3_FETCH_TIMEOUT_MS = 5000;
const V3_TRACKING_RE = /^[A-Z0-9]{8,30}$/;
const V3_PACKAGING = ['紙箱', '塑膠袋', '信封袋'];
const APPEARANCE_MESSAGE_TYPES = new Set(['vision:analyze', 'v3:lookup', 'v3:ping', 'relay:take', 'relay:ack', 'relay:session', 'pickup:save', 'pickup:get']);
let offscreenCreating = null;

function errorText(err) {
    return String((err && err.message) || err || 'error');
}

async function hasOffscreenDocument() {
    const url = chrome.runtime.getURL(OFFSCREEN_PATH);
    if (chrome.runtime.getContexts) {
        const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
        return contexts.length > 0;
    }
    const windows = await self.clients.matchAll();
    return windows.some(c => c.url === url);
}

async function ensureOffscreen() {
    if (!chrome.offscreen) throw new Error('此版本 Chrome 不支援 offscreen 文件');
    if (await hasOffscreenDocument()) return;
    if (!offscreenCreating) {
        offscreenCreating = chrome.offscreen.createDocument({
            url: OFFSCREEN_PATH,
            reasons: ['WORKERS'],
            justification: '在本機用 CNN 模型分析包裹照片的顏色與包裝'
        }).catch(err => {
            // 同時有另一個呼叫先建好了
            if (!/single offscreen|already/i.test(errorText(err))) throw err;
        }).finally(() => {
            offscreenCreating = null;
        });
    }
    await offscreenCreating;
}

async function sendToOffscreen(message) {
    await ensureOffscreen();
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const response = await chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
            if (response) return response;
        } catch (err) {
            // 文件剛建立、監聽器還沒掛上時重試一次
            if (attempt === 1 || !/Receiving end does not exist|Could not establish connection/i.test(errorText(err))) throw err;
        }
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    return { ok: false, error: 'offscreen 沒有回應' };
}

function handleVisionAnalyze(request) {
    const url = typeof request.url === 'string' ? request.url : '';
    const dataUrl = typeof request.dataUrl === 'string' ? request.dataUrl : '';
    if (!url && !dataUrl) return Promise.resolve({ ok: false, error: '沒有圖片' });
    return sendToOffscreen(url ? { type: 'vision:analyze', url } : { type: 'vision:analyze', dataUrl });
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

// 連線設定只放 chrome.storage.local（不同步、不寫 log）。
async function getV3Config() {
    const { v3BaseUrl, v3Token } = await chrome.storage.local.get(['v3BaseUrl', 'v3Token']);
    const base = normalizeV3Base(v3BaseUrl);
    if (!base || !v3Token) return null;
    return { base, token: String(v3Token), origin: new URL(base).origin };
}

async function v3Fetch(cfg, path, body, timeoutMs) {
    const granted = await chrome.permissions.contains({ origins: [cfg.origin + '/*'] });
    if (!granted) return { ok: false, error: 'permission' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || V3_FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(cfg.base + path, {
            method: body === undefined ? 'GET' : 'POST',
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: body === undefined
                ? { Authorization: 'Bearer ' + cfg.token, Accept: 'application/json' }
                : { Authorization: 'Bearer ' + cfg.token, Accept: 'application/json', 'Content-Type': 'application/json' },
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            signal: controller.signal
        });
        if (res.status === 401) return { ok: false, error: 'unauthorized' };
        if (res.status === 429) return { ok: false, error: 'rate_limited' };
        if (!res.ok) return { ok: false, error: 'http_' + res.status };
        try {
            return { ok: true, data: await res.json() };
        } catch (e) {
            return { ok: false, error: 'bad_response' };
        }
    } catch (err) {
        return { ok: false, error: err && err.name === 'AbortError' ? 'timeout' : 'network' };
    } finally {
        clearTimeout(timer);
    }
}

function cleanText(value, max) {
    return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function cleanLook(look) {
    if (!look || typeof look !== 'object') return null;
    const color = cleanText(look.color, 20);
    const packaging = V3_PACKAGING.includes(look.packaging) ? look.packaging : null;
    const phrase = cleanText(look.phrase, 30) || (color + (packaging || ''));
    if (!phrase) return null;
    const colorHex = /^#[0-9a-fA-F]{6}$/.test(look.color_hex || '') ? look.color_hex : null;
    return { phrase, color: color || null, color_hex: colorHex, packaging };
}

async function handleV3Lookup(request) {
    const tns = [...new Set((Array.isArray(request.tns) ? request.tns : [])
        .map(tn => String(tn || '').trim().toUpperCase())
        .filter(tn => V3_TRACKING_RE.test(tn)))];
    if (tns.length === 0) return { ok: true, looks: {} };
    const cfg = await getV3Config();
    if (!cfg) return { ok: false, error: 'not_configured' };

    const chunks = [];
    for (let i = 0; i < tns.length; i += 50) chunks.push(tns.slice(i, i + 50));
    const results = await Promise.all(chunks.map(chunk =>
        v3Fetch(cfg, '/api/ext/parcel-looks?tns=' + encodeURIComponent(chunk.join(',')))));
    const failed = results.find(r => !r.ok);
    if (failed) return failed;

    const looks = {};
    results.forEach(r => {
        const src = r.data && r.data.looks;
        if (!src || typeof src !== 'object') return;
        Object.entries(src).forEach(([tn, look]) => {
            const clean = cleanLook(look);
            if (clean) looks[String(tn).toUpperCase()] = clean;
        });
    });
    return { ok: true, looks };
}

async function handleV3Ping() {
    const cfg = await getV3Config();
    if (!cfg) return { ok: false, error: 'not_configured' };
    const r = await v3Fetch(cfg, '/api/ext/ping');
    if (!r.ok) return r;
    if (!r.data || r.data.ok !== true) return { ok: false, error: 'bad_response' };
    return { ok: true, store: cleanText(r.data.store, 60) };
}

// ---- PDA 刷取／報到同步（pda-relay.js 在蝦皮取件頁呼叫）：只送物流單號與櫃位，不送姓名電話 ----
const RELAY_CODE_RE = /^[A-Z0-9#-]{3,40}$/;

async function handleRelay(request) {
    const cfg = await getV3Config();
    if (!cfg) return { ok: false, error: 'not_configured' };
    const codes = list => (Array.isArray(list) ? list : []).slice(0, 60).map(c => String(c || '').toUpperCase()).filter(c => RELAY_CODE_RE.test(c));
    if (request.type === 'pickup:save') {
        const selected = codes(request.selected);
        if (!selected.length) return { ok: false, error: 'empty' };
        const cod = Number(request.selectedCod);
        return v3Fetch(cfg, '/api/ext/pickup-selection', {
            selected, unselected: codes(request.unselected),
            selected_cod: Number.isInteger(cod) && cod >= 0 ? cod : null
        });
    }
    if (request.type === 'pickup:get') {
        const t = codes(request.trackings);
        if (!t.length) return { ok: true, data: { selection: null } };
        return v3Fetch(cfg, '/api/ext/pickup-selection?' + t.map(c => 't[]=' + encodeURIComponent(c)).join('&'));
    }
    if (request.type === 'relay:take') {
        const after = Math.max(0, Math.floor(Number(request.after) || 0));
        // idle：不在取件頁，只回報在線。否則長輪詢：伺服器最多掛 12 秒，PDA 一送出就回來
        const r = request.idle
            ? await v3Fetch(cfg, '/api/ext/relay?idle=1')
            : await v3Fetch(cfg, '/api/ext/relay?wait=12&after=' + after, undefined, 16000);
        if (!r.ok) return r;
        const items = (Array.isArray(r.data && r.data.items) ? r.data.items : [])
            .filter(i => i && Number.isInteger(i.id) && typeof i.code === 'string' && RELAY_CODE_RE.test(i.code))
            .slice(0, 20)
            .map(i => ({ id: i.id, code: i.code }));
        return { ok: true, items };
    }
    if (request.type === 'relay:ack') {
        const id = Math.floor(Number(request.id));
        if (!(id > 0)) return { ok: false, error: 'bad_request' };
        const status = request.status === 'done' ? 'done' : 'failed';
        return v3Fetch(cfg, '/api/ext/relay/ack', { id, status, message: cleanText(request.message || '', 80) });
    }
    // relay:session
    const parcels = (Array.isArray(request.parcels) ? request.parcels : []).slice(0, 60)
        .map(p => ({
            tracking: String((p && p.tracking) || '').toUpperCase(),
            cabinet: String((p && p.cabinet) || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20),
            scanned: !!(p && p.scanned),
            photo: /^https:\/\/[^\s"'<>]{1,580}$/.test(String((p && p.photo) || '')) ? String(p.photo) : '',
            item: cleanText((p && p.item) || '', 80)
        }))
        .filter(p => RELAY_CODE_RE.test(p.tracking));
    const active = !!request.active && parcels.length > 0;
    const task = String(request.task || '').replace(/[^A-Za-z0-9:_#-]/g, '').slice(0, 64) || 'task';
    // 取件人電話末三碼（只送 3 位數字）
    const suffix = /^\d{3}$/.test(String(request.suffix || '')) ? String(request.suffix) : '';
    return v3Fetch(cfg, '/api/ext/relay/session', active ? { active: true, task, parcels, suffix } : { active: false });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || request.target === 'offscreen' || !APPEARANCE_MESSAGE_TYPES.has(request.type)) return false;
    if (!sender || sender.id !== chrome.runtime.id) return false;

    let task;
    if (request.type === 'vision:analyze') {
        task = handleVisionAnalyze(request);
    } else if (request.type === 'v3:lookup') {
        task = handleV3Lookup(request);
    } else if (request.type.startsWith('relay:') || request.type.startsWith('pickup:')) {
        if (!sender.tab) return false;
        task = handleRelay(request);
    } else {
        // 測試連線只給設定頁用
        if (sender.tab) return false;
        task = handleV3Ping();
    }
    task.then(sendResponse, err => sendResponse({ ok: false, error: errorText(err) }));
    return true;
});

// ---- 背景列印站：不用開 v3 列印站網頁，service worker 自己領列印工作交給本機 Turtle ----
const BG_PRINT_ALARM = 'bg-print-keepalive';
const TURTLE_BASE = 'https://printproxy.wms.shopeemobile.com:21317';
let bgPrintRunning = false;

async function turtleCall(path, body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(TURTLE_BASE + path, {
            method: body ? 'POST' : 'GET',
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
            credentials: 'omit',
            cache: 'no-store',
            signal: controller.signal
        });
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

async function turtleOnline() {
    try {
        const j = await turtleCall('/api/health', null, 3000);
        const printers = ((j && j.data && j.data.printers) || []).map(p => (typeof p === 'string' ? p : (p && p.name) || ''));
        return j && j.retcode === 0 ? { ok: true, printers } : { ok: false, printers: [] };
    } catch (e) {
        return { ok: false, printers: [] };
    }
}

async function bgPrintJob(job, localPrinters, v3Printers) {
    const p = (job && job.payload) || {};
    // 收據與 TO／CT 標籤各一台：優先用 v3 列印站頁面替這台設定的，其次插件設定頁，都沒選才用 SPX 印表機設定
    const { bgPrintReceiptPrinter, bgPrintLabelPrinter } = await chrome.storage.local.get(['bgPrintReceiptPrinter', 'bgPrintLabelPrinter']);
    const label = p.pdf_tools === 'xypython' || Number(p.width) > Number(p.height) || /^(TO|CT|箱單)/.test(String(job.title || ''));
    const fromV3 = (v3Printers && (label ? v3Printers.label : v3Printers.receipt)) || '';
    const chosen = fromV3 || (label ? bgPrintLabelPrinter : bgPrintReceiptPrinter);
    // 依序：這台選的印表機 → SPX 印表機設定；這台電腦沒有的一律跳過。都沒有就不印，避免印到另一台
    // 拿不到這台的印表機清單時，只信任這台自己選的印表機（SPX 設定可能是別台電腦的）
    const list = Array.isArray(localPrinters) ? localPrinters.filter(Boolean) : [];
    const usable = name => !!name && (list.length ? list.includes(name) : name === chosen);
    const device = [chosen, p.device].find(usable);
    if (!device) {
        return { ok: false, message: `這台背景列印站沒有設定${label ? 'TO／CT 標籤' : '收據'}印表機，請到 v3「列印站」頁面替這台選好後再重印` };
    }
    const copies = Number(p.copies) || 1;
    try {
        let j;
        if (job.kind === 'html') {
            j = await turtleCall('/api/v2/print_html', { html_str: String(p.html || ''), device, width: p.width, height: p.height, repeat_times: copies }, 60000);
        } else {
            if (!/^https:\/\//.test(String(p.url || ''))) return { ok: false, message: '列印檔網址不正確' };
            // 跟蝦皮網頁一樣：寬 > 高 的標籤（TO／CT 100×50）用 xypython 引擎，方向一律 1
            const pdfTools = p.pdf_tools === 'xypython' || Number(p.width) > Number(p.height) ? 'xypython' : 'sumatra';
            j = await turtleCall('/api/print', { file_path: p.url, device, width: p.width, height: p.height, begin_page: 0, end_page: 0, scale: 100, orientation: 1, pdf_tools: pdfTools, repeat_times: copies }, 60000);
        }
        const ok = !!j && j.retcode === 0;
        let message = (j && j.message) || (ok ? '' : 'Turtle 錯誤');
        if (!ok && /can ?not found device/i.test(message)) {
            message = `這台電腦找不到印表機「${device}」，請到 v3「列印站」頁面替這台選${label ? 'TO／CT 標籤' : '收據'}印表機後再重印`;
        }
        return { ok, message };
    } catch (e) {
        return { ok: false, message: e && e.name === 'AbortError' ? '列印逾時' : '連不到 Turtle 列印程式' };
    }
}

async function printStationTabOpen(cfg) {
    try {
        const tabs = await chrome.tabs.query({ url: cfg.origin + '/print-station*' });
        return tabs.length > 0;
    } catch (e) {
        return false;
    }
}

async function bgPrintStationName() {
    let { bgPrintStation } = await chrome.storage.local.get('bgPrintStation');
    if (!bgPrintStation) {
        bgPrintStation = '背景列印#' + Math.random().toString(36).slice(2, 6);
        await chrome.storage.local.set({ bgPrintStation });
    }
    return bgPrintStation;
}

async function bgPrintEnabled() {
    const { featureBgPrintEnabled } = await chrome.storage.sync.get('featureBgPrintEnabled');
    return featureBgPrintEnabled === true;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 一直跑到開關關掉或 service worker 被收掉；alarm 每 30 秒會把它叫回來。
// 每圈都會呼叫 chrome.storage（擴充 API），service worker 就不會因閒置被停掉。
async function bgPrintLoop() {
    if (bgPrintRunning) return;
    bgPrintRunning = true;
    let turtle = { ok: false, printers: [] };
    let turtleCheckedAt = 0;
    try {
        while (await bgPrintEnabled()) {
            const cfg = await getV3Config();
            if (!cfg) { await sleep(10000); continue; }
            if (!turtle.ok || Date.now() - turtleCheckedAt > 30000) {
                turtle = await turtleOnline();
                turtleCheckedAt = Date.now();
                await chrome.storage.local.set({ bgPrintStatus: { turtle: turtle.ok, at: Date.now() } });
            }
            // Turtle 沒開就不領，工作留在佇列
            if (!turtle.ok) { await sleep(5000); continue; }
            // 這台電腦已經開著 v3 列印站網頁：讓網頁印，背景暫停（避免同一台電腦出現兩個列印站）
            if (await printStationTabOpen(cfg)) { await sleep(5000); continue; }
            const station = await bgPrintStationName();
            // 回報這台的印表機清單，v3 列印站頁面才能替這台選印表機
            const r = await v3Fetch(cfg, '/api/ext/print/claim', { station, wait: 15, printers: turtle.printers.filter(Boolean).slice(0, 40) }, 20000);
            if (!r.ok) { await sleep(r.error === 'rate_limited' ? 10000 : 3000); continue; }
            const v3Printers = (r.data && r.data.printers) || {};
            for (const job of (r.data && r.data.jobs) || []) {
                const res = await bgPrintJob(job, turtle.printers, v3Printers);
                if (!res.ok) turtleCheckedAt = 0; // 失敗就重新檢查 Turtle
                await v3Fetch(cfg, '/api/ext/print/jobs/' + Number(job.id) + '/report', { station, ok: res.ok, error: res.ok ? null : String(res.message || '').slice(0, 250) });
            }
        }
    } finally {
        bgPrintRunning = false;
    }
}

async function bgPrintSchedule() {
    if (await bgPrintEnabled()) {
        chrome.alarms.create(BG_PRINT_ALARM, { periodInMinutes: 0.5 });
        bgPrintLoop();
    } else {
        chrome.alarms.clear(BG_PRINT_ALARM);
    }
}

chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === BG_PRINT_ALARM) bgPrintLoop();
});
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.featureBgPrintEnabled) bgPrintSchedule();
});
chrome.runtime.onStartup.addListener(bgPrintSchedule);
bgPrintSchedule();

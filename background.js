// background.js — 午夜重設、報到機營業時間鬧鐘、分頁數、瀏覽器列印備援頁、包裹外觀（offscreen／v3）
// 設定表（唯一的預設值來源）與營業時間計算跟 content script 共用。
if (typeof importScripts === 'function') {
    try {
        importScripts('core/settings.js', 'shared/kiosk-hours.js');
    } catch (e) {
        console.warn('[background] 無法載入共用模組', e);
    }
}

// 午夜重設的清單（＝舊版 FEATURE_KEYS ＋ featureMultiStoreDashboard），由設定表的 resetAtMidnight 產生
const FEATURE_KEYS = (self.SatSettings && typeof self.SatSettings.midnightKeys === 'function')
    ? self.SatSettings.midnightKeys()
    : ['masterEnabled'];

const MIDNIGHT_ALARM = 'disableFeaturesAtMidnight';
const KIOSK_CLOSE_ALARM = 'kioskCloseAtNight';
const KIOSK_OPEN_ALARM = 'kioskOpenInMorning';
const KIOSK_KEYS = ['kioskModeEnabled', 'kioskClosingNotice', 'kioskOpenTime', 'kioskCloseTime'];
const SPX_TAB_PATTERNS = ['https://sp.spx.shopee.tw/*'];

function settingDefault(key, fallback) {
    const meta = self.SatSettings && self.SatSettings.meta(key);
    return meta ? meta.default : fallback;
}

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

function syncGet(keys) {
    return new Promise(resolve => {
        try {
            const r = chrome.storage.sync.get(keys, data => resolve(data || {}));
            if (r && typeof r.then === 'function') r.then(d => resolve(d || {}), () => resolve({}));
        } catch (e) {
            resolve({});
        }
    });
}

// 報到機設定（未存過的 key 照設定表預設）
async function readKioskSettings() {
    const data = await syncGet(KIOSK_KEYS);
    const out = {};
    KIOSK_KEYS.forEach(k => {
        const v = data[k] === undefined ? settingDefault(k, undefined) : data[k];
        out[k] = self.SatSettings ? self.SatSettings.clamp(k, v) : v;
    });
    return out;
}

function nextAt(hhmm, fallback) {
    const H = self.SatKioskHours;
    const at = H ? H.nextOccurrence(Date.now(), hhmm) : null;
    if (at) return at;
    const [h, m] = String(fallback).split(':').map(Number);
    return getScheduledTime(h, m);
}

// 鬧鐘只負責「叫 content 端重新計算」；遮罩要不要顯示以 content 端（features/kiosk.js）計算為準
async function scheduleKioskAlarms() {
    await Promise.all([chrome.alarms.clear(KIOSK_CLOSE_ALARM), chrome.alarms.clear(KIOSK_OPEN_ALARM)].map(p => Promise.resolve(p).catch(() => {})));
    const s = await readKioskSettings();
    if (!s.kioskModeEnabled || !s.kioskClosingNotice) return;
    if (s.kioskOpenTime === s.kioskCloseTime) return; // 24 小時營業
    chrome.alarms.create(KIOSK_CLOSE_ALARM, { when: nextAt(s.kioskCloseTime, '22:30') });
    chrome.alarms.create(KIOSK_OPEN_ALARM, { when: nextAt(s.kioskOpenTime, '11:30') });
}

async function isKioskClosedNow() {
    const s = await readKioskSettings();
    if (!s.kioskModeEnabled || !s.kioskClosingNotice || !self.SatKioskHours) return false;
    const st = self.SatKioskHours.kioskState(Date.now(), s.kioskOpenTime, s.kioskCloseTime, 0);
    return !st.open;
}

async function sendMessageToShopeeTabs(message) {
    try {
        const tabs = await chrome.tabs.query({ url: SPX_TAB_PATTERNS });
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
    } else if (alarm.name === KIOSK_CLOSE_ALARM || alarm.name === KIOSK_OPEN_ALARM) {
        await sendMessageToShopeeTabs({ action: 'kioskRecheck' });
        // 時間可以設定，所以每次觸發後重新排下一次
        await scheduleKioskAlarms();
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
    scheduleKioskAlarms();
});

if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => { scheduleKioskAlarms(); });

chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace === 'sync' && KIOSK_KEYS.some(k => changes[k])) {
        scheduleKioskAlarms();
    }
});

function countSpxTabs(sender) {
    return chrome.tabs.query({ url: SPX_TAB_PATTERNS }).then(tabs => ({
        count: (tabs || []).length,
        tabId: sender && sender.tab && sender.tab.id != null ? sender.tab.id : null
    }));
}

function openPrintJob(msg) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const job = { html: String(msg.html || ''), title: String(msg.title || '列印'), ts: Date.now() };
    return Promise.resolve(chrome.storage.session.set({ ['satPrintJob:' + id]: job }))
        .then(() => chrome.tabs.create({ url: chrome.runtime.getURL('print.html#' + id) }))
        .then(() => ({ ok: true, id }));
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || request.target === 'offscreen') return false;
    // 只接受本擴充自己的頁面／content script
    if (sender && sender.id && chrome.runtime.id && sender.id !== chrome.runtime.id) return false;
    if (request.action === 'toggleTestOverlay') {
        (async () => {
            const success = await sendMessageToShopeeTabs({ action: 'toggleKioskOverlay' });
            sendResponse({ success: success });
        })();
        return true;
    } else if (request.action === 'checkKioskStatus') {
        isKioskClosedNow().then(show => sendResponse({ show }), () => sendResponse({ show: false }));
        return true;
    } else if (request.action === 'spx:tabCount' || request.type === 'spx:tabCount') {
        countSpxTabs(sender).then(sendResponse, () => sendResponse({ count: null, tabId: null }));
        return true;
    } else if (request.action === 'satPrintJob') {
        openPrintJob(request).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
        return true;
    }
    return false;
});

// ---- 包裹外觀：offscreen 文件在本機分析照片；v3 只用物流單號查店內拍照結果 ----
const OFFSCREEN_PATH = 'vision/offscreen.html';
const V3_FETCH_TIMEOUT_MS = 5000;
const V3_TRACKING_RE = /^[A-Z0-9]{8,30}$/;
const V3_PACKAGING = ['紙箱', '塑膠袋', '信封袋'];
const APPEARANCE_MESSAGE_TYPES = new Set(['vision:analyze', 'v3:lookup', 'v3:ping']);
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

async function v3Fetch(cfg, path) {
    const granted = await chrome.permissions.contains({ origins: [cfg.origin + '/*'] });
    if (!granted) return { ok: false, error: 'permission' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), V3_FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(cfg.base + path, {
            headers: { Authorization: 'Bearer ' + cfg.token, Accept: 'application/json' },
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

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || request.target === 'offscreen' || !APPEARANCE_MESSAGE_TYPES.has(request.type)) return false;
    if (!sender || sender.id !== chrome.runtime.id) return false;

    let task;
    if (request.type === 'vision:analyze') {
        task = handleVisionAnalyze(request);
    } else if (request.type === 'v3:lookup') {
        task = handleV3Lookup(request);
    } else {
        // 測試連線只給設定頁用
        if (sender.tab) return false;
        task = handleV3Ping();
    }
    task.then(sendResponse, err => sendResponse({ ok: false, error: errorText(err) }));
    return true;
});

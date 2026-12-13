// 包裹外觀分析（offscreen 文件）：照片只在這台電腦上分析，
// 顏色用影像處理、包裝用 MobileNetV2（onnxruntime-web WASM），不呼叫任何外部服務。
import * as ort from '../libs/ort/ort.wasm.bundle.min.mjs';
import { createAnalyzer } from './parcel-vision.js';

ort.env.wasm.numThreads = 1; // 單執行緒：不需要 SharedArrayBuffer / cross-origin isolation
// 用物件形式只指定 .wasm 位置：bundle 會用內建的載入程式。
// 若設成資料夾字串，ORT 會改去載入 libs/ort/ort-wasm-simd-threaded.mjs（本擴充功能沒有附）。
ort.env.wasm.wasmPaths = { wasm: chrome.runtime.getURL('libs/ort/ort-wasm-simd-threaded.wasm') };

const MODEL_URL = chrome.runtime.getURL('models/mobilenetv2-12-int8.onnx');
const CACHE_MAX = 200;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
// 只下載蝦皮自己的圖片網域（manifest host_permissions 內）
const ALLOWED_HOST_SUFFIXES = ['shopee.tw', 'susercontent.com', 'shopeemobile.com'];
const DATA_URL_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif|bmp);base64,/i;

let analyzer = null;
function getAnalyzer() {
    if (!analyzer) analyzer = createAnalyzer({ ort, modelUrl: MODEL_URL });
    return analyzer;
}

// 依網址快取結果（最多 CACHE_MAX 筆，最久沒用的先丟）
const cache = new Map();
function cacheGet(key) {
    if (!cache.has(key)) return null;
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
}
function cacheSet(key, value) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

// 一次只分析一張
let queue = Promise.resolve();
function enqueue(task) {
    const run = queue.then(() => task());
    queue = run.catch(() => {});
    return run;
}

function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
}

function cacheKey(msg) {
    return msg.url ? 'u:' + msg.url : 'd:' + msg.dataUrl.length + ':' + fnv1a(msg.dataUrl);
}

function isAllowedUrl(raw) {
    try {
        const u = new URL(raw);
        if (u.protocol !== 'https:') return false;
        const host = u.hostname.toLowerCase();
        return ALLOWED_HOST_SUFFIXES.some(s => host === s || host.endsWith('.' + s));
    } catch (e) {
        return false;
    }
}

async function loadBlob(msg) {
    if (msg.dataUrl) {
        if (!DATA_URL_RE.test(msg.dataUrl)) throw new Error('不支援的圖片格式');
        return (await fetch(msg.dataUrl)).blob();
    }
    if (!isAllowedUrl(msg.url)) throw new Error('不允許的圖片網址');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        // 擴充功能頁面對 host_permissions 內的網域不受 CORS 限制；照片和 SPX 頁面一樣帶登入 cookie 取得
        const res = await fetch(msg.url, { credentials: 'include', signal: controller.signal });
        if (!res.ok) throw new Error('圖片下載失敗 HTTP ' + res.status);
        const blob = await res.blob();
        if (/^(?:text\/|application\/json)/i.test(blob.type)) throw new Error('回應不是圖片');
        return blob;
    } finally {
        clearTimeout(timer);
    }
}

async function decode(blob) {
    if (!blob.size || blob.size > MAX_IMAGE_BYTES) throw new Error('圖片大小不合理');
    try {
        return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch (e) {
        return createImageBitmap(blob);
    }
}

async function analyzeMessage(msg) {
    const key = cacheKey(msg);
    const hit = cacheGet(key);
    if (hit) return { ok: true, result: hit, cached: true };

    const bitmap = await decode(await loadBlob(msg));
    try {
        const r = await getAnalyzer().analyze(bitmap);
        const result = {
            phrase: r.phrase || '',
            color: r.color ? r.color.name : null,
            colorHex: r.color ? r.color.hex : null,
            packaging: r.packaging ? r.packaging.label : null,
            packagingScore: r.packaging && typeof r.packaging.score === 'number' ? Math.round(r.packaging.score * 1000) / 1000 : 0,
            ms: Math.round(r.ms)
        };
        cacheSet(key, result);
        return { ok: true, result };
    } finally {
        if (bitmap && typeof bitmap.close === 'function') bitmap.close();
    }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return false;
    // 只接受擴充功能背景頁轉來的訊息（不接受分頁內的 content script 直接呼叫）
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
    if (msg.type !== 'vision:analyze') return false;
    if (typeof msg.url !== 'string' && typeof msg.dataUrl !== 'string') {
        sendResponse({ ok: false, error: '沒有圖片' });
        return false;
    }
    enqueue(() => analyzeMessage(msg)).then(sendResponse, err => {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
    });
    return true;
});

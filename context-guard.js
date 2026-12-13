// 插件重新載入（或更新）後，已開著的 SPX 分頁上還留著舊版程式。
// 舊程式一呼叫 chrome.* 就會丟「Extension context invalidated」，而且每次輪詢都報一次。
// 這裡在偵測到插件已失效時：停掉所有計時器、吞掉這類錯誤，讓舊程式安靜停下。
// 重新整理 SPX 分頁就會載入新版。
(() => {
    if (window.__satContextGuard) return;
    window.__satContextGuard = true;

    function alive() {
        try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
    }
    const isInvalidated = (err) => /Extension context invalidated/i.test(String((err && err.message) || err || ''));

    const nativeSetInterval = window.setInterval.bind(window);
    const nativeSetTimeout = window.setTimeout.bind(window);
    const nativeClearInterval = window.clearInterval.bind(window);

    window.setInterval = function (fn, ms, ...args) {
        if (typeof fn !== 'function') return nativeSetInterval(fn, ms, ...args);
        const id = nativeSetInterval(function () {
            if (!alive()) { nativeClearInterval(id); return; }
            try { return fn.apply(this, args); } catch (e) { if (!isInvalidated(e)) throw e; }
        }, ms);
        return id;
    };
    window.setTimeout = function (fn, ms, ...args) {
        if (typeof fn !== 'function') return nativeSetTimeout(fn, ms, ...args);
        return nativeSetTimeout(function () {
            if (!alive()) return;
            try { return fn.apply(this, args); } catch (e) { if (!isInvalidated(e)) throw e; }
        }, ms);
    };

    window.addEventListener('unhandledrejection', (event) => {
        if (isInvalidated(event.reason)) event.preventDefault();
    });
    window.addEventListener('error', (event) => {
        if (isInvalidated(event.error || event.message)) event.preventDefault();
    });
})();

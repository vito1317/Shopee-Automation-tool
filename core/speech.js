/*
 * core/speech.js — 全擴充共用的語音佇列（SatSpeech）
 *
 * 規則：任何地方都不能無條件呼叫 speechSynthesis.cancel()。
 *   只有「正在唸的是我們交出去的那一句、它屬於要取消的 owner、而且 speechSynthesis.pending===false」時才 cancel。
 *   別人（SPX 叫號、其他擴充）在說話時，每 250ms 檢查一次，最多等 8 秒，不 cancel 別人。
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * SatSpeech.say(text, {owner, key, priority=0, ttlMs=15000, transform, rate}) → Promise<'spoken'|'dropped'|'expired'|'cancelled'|'replaced'|'rejected'|'unsupported'>
 *     owner：'checkout'|'queue'|'pack'|'ndd-reminder'|'lists'|'kiosk'|'system'（必填）
 *     key：去重鍵；省略時用 owner+'|'+text。同 key 還在佇列 → 新的取代舊的（位置不變，舊的 resolve 'replaced'）；
 *          同 key 2 秒內剛唸過 → 丟棄（'dropped'）。
 *     priority：大的先唸；同 priority 先進先出。
 *     ttlMs：排隊超過這個時間才輪到 → 丟掉（'expired'）。
 *     transform(text) → string：交給 speechSynthesis 前的文字轉換（例如結帳的末三碼逐字）。
 *     rate：省略時用設定 ttsRate（owner 'kiosk' 用 kioskTTSRate）。
 * SatSpeech.replaceOwner(owner, items, opts) → Promise<string[]>
 *     先移除 owner 尚未開始唸的項目，再依序排入 items（字串或 {text, key, priority, ttlMs, transform, rate}）。
 * SatSpeech.cancelOwner(owner, {keepCurrent=true})   只移除 owner 的待唸項目；keepCurrent=false 時見上方 cancel 規則。
 * SatSpeech.isBusy(owner?) → boolean                 有 owner：該 owner 正在唸或有待唸；沒有 owner：佇列有任何東西或我們正在唸。
 * SatSpeech.onIdle(fn) → cancel                      一次性：我們的佇列清空、也沒有在唸時呼叫（現在已經閒置 → 下一個 tick 呼叫）。
 * SatSpeech.setSuspended(bool)                       SatRouter.suspendAll 使用：暫停期間只接受 owner 'system'，其他待唸項目丟掉。
 * SatSpeech.isSuspended() → boolean
 * SatSpeech.OWNERS                                   owner 清單
 *
 * 語言固定 zh-TW。每句交出後，onend／onerror 隔 300ms 才交下一句；看門狗 max(4000, 字數×450) ms。
 */
(function (root) {
  'use strict';
  if (root.SatSpeech) return;

  const OWNERS = Object.freeze(['checkout', 'queue', 'pack', 'ndd-reminder', 'lists', 'kiosk', 'system']);
  const GAP_MS = 300;
  const RECENT_MS = 2000;
  const OTHER_POLL_MS = 250;
  const OTHER_MAX_WAIT_MS = 8000;

  let queue = []; // {text, owner, key, priority, ttlMs, transform, rate, enqueuedAt, seq, resolve}
  let current = null; // {item, utter, watchdog, cancelled}
  let seq = 0;
  let suspended = false;
  let pumpTimer = null;
  let waitingOtherSince = 0;
  const recent = new Map(); // key → 唸完的時間
  let idleWaiters = [];

  function synth() {
    return root.speechSynthesis || null;
  }
  function now() {
    return Date.now();
  }
  function settingRate(owner) {
    let s = null;
    try {
      s = root.SatSettings && root.SatSettings.current ? root.SatSettings.current() : null;
    } catch (_) {
      s = null;
    }
    const v = owner === 'kiosk' ? s && s.kioskTTSRate : s && s.ttsRate;
    return typeof v === 'number' && isFinite(v) ? v : owner === 'kiosk' ? 1 : 0.9;
  }

  function isIdle() {
    return !current && queue.length === 0;
  }
  function checkIdle() {
    if (!isIdle() || !idleWaiters.length) return;
    const ws = idleWaiters;
    idleWaiters = [];
    ws.forEach((fn) => {
      try {
        fn();
      } catch (e) {
        if (root.console) root.console.warn('[SatSpeech] onIdle 回呼例外', e);
      }
    });
  }

  function schedulePump(ms) {
    if (pumpTimer) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      pump();
    }, ms || 0);
  }

  function pickNext() {
    const t = now();
    // 先丟掉過期的
    queue = queue.filter((it) => {
      if (t - it.enqueuedAt > it.ttlMs) {
        it.resolve('expired');
        return false;
      }
      return true;
    });
    if (!queue.length) return null;
    let best = 0;
    for (let i = 1; i < queue.length; i++) {
      const a = queue[i];
      const b = queue[best];
      if (a.priority > b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
    }
    return queue.splice(best, 1)[0];
  }

  function pump() {
    if (current) return;
    const ss = synth();
    if (!queue.length) {
      checkIdle();
      return;
    }
    if (!ss || typeof root.SpeechSynthesisUtterance !== 'function') {
      queue.splice(0).forEach((it) => it.resolve('unsupported'));
      checkIdle();
      return;
    }
    // 別人在說話：等，不 cancel
    if (ss.speaking || ss.pending) {
      if (!waitingOtherSince) waitingOtherSince = now();
      if (now() - waitingOtherSince < OTHER_MAX_WAIT_MS) {
        schedulePump(OTHER_POLL_MS);
        return;
      }
      // 最多等 8 秒，之後直接排入（speak 會排在別人後面，不打斷）
    }
    waitingOtherSince = 0;
    const item = pickNext();
    if (!item) {
      checkIdle();
      return;
    }
    let text = item.text;
    if (typeof item.transform === 'function') {
      try {
        text = String(item.transform(text));
      } catch (_) {
        text = item.text;
      }
    }
    const u = new root.SpeechSynthesisUtterance(text);
    u.lang = 'zh-TW';
    u.rate = typeof item.rate === 'number' && isFinite(item.rate) ? item.rate : settingRate(item.owner);
    const cur = { item, utter: u, watchdog: null, cancelled: false, finished: false };
    current = cur;
    const finish = (outcome) => {
      if (cur.finished) return;
      cur.finished = true;
      if (cur.watchdog) clearTimeout(cur.watchdog);
      if (current === cur) current = null;
      recent.set(item.key, now());
      item.resolve(cur.cancelled ? 'cancelled' : outcome);
      if (queue.length) schedulePump(GAP_MS);
      else checkIdle();
    };
    u.onend = () => finish('spoken');
    u.onerror = () => finish('spoken');
    // 看門狗：Chrome 偶爾不觸發 onend
    cur.watchdog = setTimeout(() => finish('spoken'), Math.max(4000, String(text).length * 450));
    try {
      ss.speak(u);
    } catch (_) {
      finish('spoken');
    }
  }

  function makeItem(text, opts) {
    opts = opts || {};
    const owner = opts.owner;
    return {
      text: String(text == null ? '' : text),
      owner,
      key: opts.key != null ? String(opts.key) : owner + '|' + String(text),
      priority: typeof opts.priority === 'number' ? opts.priority : 0,
      ttlMs: typeof opts.ttlMs === 'number' ? opts.ttlMs : 15000,
      transform: opts.transform,
      rate: opts.rate,
      enqueuedAt: now(),
      seq: ++seq,
      resolve: null,
    };
  }

  function enqueue(item) {
    return new Promise((resolve) => {
      item.resolve = resolve;
      if (!item.owner || OWNERS.indexOf(item.owner) < 0) {
        if (root.console) root.console.warn('[SatSpeech] 未知的 owner：' + item.owner);
        return resolve('rejected');
      }
      if (!item.text.trim()) return resolve('dropped');
      if (suspended && item.owner !== 'system') return resolve('rejected');
      const t = now();
      const last = recent.get(item.key);
      if (last && t - last < RECENT_MS) return resolve('dropped');
      if (current && current.item.key === item.key && !current.finished) return resolve('dropped');
      const idx = queue.findIndex((q) => q.key === item.key);
      if (idx >= 0) {
        const old = queue[idx];
        item.seq = old.seq; // 位置不變
        queue[idx] = item;
        old.resolve('replaced');
      } else {
        queue.push(item);
      }
      schedulePump(0);
    });
  }

  function say(text, opts) {
    return enqueue(makeItem(text, opts));
  }

  function removeQueued(owner, outcome) {
    queue = queue.filter((it) => {
      if (it.owner === owner) {
        it.resolve(outcome);
        return false;
      }
      return true;
    });
  }

  function replaceOwner(owner, items, opts) {
    removeQueued(owner, 'replaced');
    const ps = (items || []).map((it) => {
      const o = Object.assign({}, opts || {}, typeof it === 'object' && it ? it : {}, { owner });
      const text = typeof it === 'object' && it ? it.text : it;
      return enqueue(makeItem(text, o));
    });
    if (!ps.length) checkIdle();
    return Promise.all(ps);
  }

  function cancelOwner(owner, opts) {
    const keepCurrent = !opts || opts.keepCurrent !== false;
    removeQueued(owner, 'cancelled');
    const ss = synth();
    if (!keepCurrent && current && current.item.owner === owner && ss) {
      // 只有正在唸的是我們這一句、後面沒有別人排的，才可以 cancel
      if (ss.speaking && ss.pending === false) {
        current.cancelled = true;
        try {
          ss.cancel();
        } catch (_) {
          /* 忽略 */
        }
      }
    }
    if (isIdle()) checkIdle();
  }

  function isBusy(owner) {
    if (owner) return (!!current && current.item.owner === owner) || queue.some((q) => q.owner === owner);
    return !isIdle();
  }

  function onIdle(fn) {
    let active = true;
    const wrapped = () => {
      if (active) {
        active = false;
        fn();
      }
    };
    if (isIdle()) {
      setTimeout(() => {
        if (!active) return;
        if (isIdle()) wrapped();
        else idleWaiters.push(wrapped);
      }, 0);
    } else {
      idleWaiters.push(wrapped);
    }
    return () => {
      active = false;
      idleWaiters = idleWaiters.filter((w) => w !== wrapped);
    };
  }

  function setSuspended(v) {
    suspended = !!v;
    if (suspended) {
      queue = queue.filter((it) => {
        if (it.owner !== 'system') {
          it.resolve('cancelled');
          return false;
        }
        return true;
      });
      if (isIdle()) checkIdle();
    }
  }

  root.SatSpeech = Object.freeze({
    OWNERS,
    say,
    replaceOwner,
    cancelOwner,
    isBusy,
    onIdle,
    setSuspended,
    isSuspended: () => suspended,
    /** 測試用：目前狀態 */
    _state: () => ({ queued: queue.map((q) => ({ owner: q.owner, text: q.text, key: q.key, priority: q.priority })), current: current ? { owner: current.item.owner, text: current.item.text } : null }),
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

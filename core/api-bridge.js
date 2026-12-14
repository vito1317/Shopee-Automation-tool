/*
 * core/api-bridge.js — isolated world 端的 API 觀察（SatBridge）與擴充自己的 SPX 呼叫（SatApi）
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * pathKey：SPX API 的完整路徑，例如 '/sp-api/point/sorting/transport/complete'。
 *          也可以省略 '/sp-api' 前綴（'/point/sorting/...' 或 'point/sorting/...'），會自動補上。
 *          一律「完整路徑精確比對」（去掉 origin、query、結尾斜線），'complete_and_print' 不會等於 'complete'。
 *
 * SatBridge.normPath(p) → 正規化後的完整路徑
 * SatBridge.on(pathKey, fn(evt)) → unsubscribe
 *     evt = {id, phase:'start'|'end'|'repair-start'|'repair-end', source:'xhr'|'fetch'|'ext', method, path, query,
 *            req, status, retcode, message, data, ts}
 *     page 來源的 req／data 已經在頁面環境依 projector 剝掉個資（見 page/bridge.js）。
 *     source:'ext' 的 end 事件是 SatApi 自己的呼叫（data 是完整回應 data，只存在本分頁記憶體）或 interceptor 的修復事件。
 * SatBridge.onAny(fn) → unsubscribe        所有事件（除錯／測試用）
 * SatBridge.subscribe(pathKey) → unsubscribe 只訂閱不處理（例如只要 lastQuery）
 * SatBridge.lastQuery(pathKey) → object|null SPX（xhr／fetch）最近一次對這個路徑送出的 query（P4 重放用）
 * SatBridge.subscriptions() → string[]     目前送給 bridge 的訂閱清單
 * SatBridge.emit(evt)                      在本地分派一筆事件（不經過頁面）
 *
 * SatApi.client({moduleId, get:[pathKey], post:[pathKey]}) → {get(path, query?, opts?), post(path, body?, opts?)}
 *     - moduleId 用 '<group>.<module>'；group 必須是 packing／checkout／lists／kiosk／optional／core 之一，
 *       而且 get／post 必須是該 group 寫死白名單（UNIT_WHITELIST）的子集合，否則建立時直接 throw。
 *     - 呼叫不在這個 client 白名單的路徑：回傳 rejected Promise（程式錯誤，要大聲失敗）。
 *     - 其他情況一律 resolve {ok, retcode, message, data, status}，不丟例外：
 *         ok = HTTP 2xx 且 retcode===0；逾時／網路錯誤／JSON 解析失敗 → {ok:false, retcode:-1, status}
 *     - credentials:'include'；POST 帶 'Content-Type: application/json' 與 'X-CSRFToken'（csrftoken cookie）。
 *     - opts = {timeoutMs=15000, signal}
 *     - 每次呼叫結束都送一筆本地 source:'ext' 的 end 事件給 SatBridge 訂閱者。
 * SatApi.csrfToken() → string
 * SatApi.UNIT_WHITELIST                    各單元寫死的白名單（唯讀）
 */
(function (root) {
  'use strict';
  if (root.SatBridge && root.SatApi) return;

  function normPath(p) {
    let s = String(p == null ? '' : p).trim();
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = new URL(s).pathname;
    } catch (_) {
      /* 保持原字串 */
    }
    s = s.split('#')[0].split('?')[0];
    if (!s.startsWith('/')) s = '/' + s;
    if (!/^\/sp-api(\/|$)/.test(s)) s = '/sp-api' + s;
    if (s.length > 1) s = s.replace(/\/+$/, '');
    return s;
  }

  const doc = root.document;
  const handlers = new Map(); // path → Set<fn>
  const plainSubs = new Map(); // path → count
  const anyHandlers = new Set();
  const lastQueries = new Map();
  let publishQueued = false;
  let lastPublished = '[]';

  function subscriptions() {
    const set = new Set();
    handlers.forEach((s, p) => s.size && set.add(p));
    plainSubs.forEach((n, p) => n > 0 && set.add(p));
    return Array.from(set).sort();
  }
  function publish(force) {
    const list = JSON.stringify(subscriptions());
    if (!force && list === lastPublished) return;
    lastPublished = list;
    if (!doc) return;
    try {
      doc.dispatchEvent(new root.CustomEvent('sat-api-subscribe', { detail: list }));
    } catch (_) {
      /* 忽略 */
    }
  }
  function schedulePublish() {
    if (publishQueued) return;
    publishQueued = true;
    Promise.resolve().then(() => {
      publishQueued = false;
      publish(false);
    });
  }

  function dispatch(evt) {
    if (!evt || typeof evt !== 'object') return;
    const path = normPath(evt.path);
    evt.path = path;
    if (evt.phase === 'start' && (evt.source === 'xhr' || evt.source === 'fetch') && evt.query) lastQueries.set(path, evt.query);
    anyHandlers.forEach((fn) => safeCall(fn, evt, 'onAny'));
    const set = handlers.get(path);
    if (set) Array.from(set).forEach((fn) => safeCall(fn, evt, path));
  }
  const warned = new Set();
  function safeCall(fn, evt, tag) {
    try {
      fn(evt);
    } catch (e) {
      if (!warned.has(tag)) {
        warned.add(tag);
        if (root.console) root.console.warn('[SatBridge] 訂閱者發生例外（' + tag + '）', e);
      }
    }
  }

  if (doc && doc.addEventListener) {
    doc.addEventListener('sat-api', (e) => {
      let evt = null;
      try {
        evt = typeof e.detail === 'string' ? JSON.parse(e.detail) : null;
      } catch (_) {
        evt = null;
      }
      if (evt) dispatch(evt);
    });
    // bridge 比我們晚安裝時，重送一次訂閱
    doc.addEventListener('sat-bridge-hello', () => publish(true));
  }

  const SatBridge = {
    normPath,
    on(pathKey, fn) {
      const p = normPath(pathKey);
      if (!handlers.has(p)) handlers.set(p, new Set());
      handlers.get(p).add(fn);
      schedulePublish();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const s = handlers.get(p);
        if (s) {
          s.delete(fn);
          if (!s.size) handlers.delete(p);
        }
        schedulePublish();
      };
    },
    onAny(fn) {
      anyHandlers.add(fn);
      return () => anyHandlers.delete(fn);
    },
    subscribe(pathKey) {
      const p = normPath(pathKey);
      plainSubs.set(p, (plainSubs.get(p) || 0) + 1);
      schedulePublish();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const n = (plainSubs.get(p) || 1) - 1;
        if (n <= 0) plainSubs.delete(p);
        else plainSubs.set(p, n);
        schedulePublish();
      };
    },
    lastQuery(pathKey) {
      const q = lastQueries.get(normPath(pathKey));
      return q ? Object.assign({}, q) : null;
    },
    subscriptions,
    emit(evt) {
      dispatch(Object.assign({ ts: Date.now() }, evt));
    },
    /** 測試用：立刻送出訂閱（不等 microtask） */
    flush() {
      publish(true);
    },
  };

  // ---------- SatApi ----------
  const W = (arr) => Object.freeze(arr.map(normPath));
  const UNIT_WHITELIST = Object.freeze({
    packing: Object.freeze({
      get: W(['/point/dop/ndd_order/list', '/point/dropoff/hd_order/list', '/point/sorting/transport/detail', '/point/sorting/package_free_to/pending/list']),
      post: W(['/point/sorting/transport/update', '/point/sorting/container_task/update']),
    }),
    checkout: Object.freeze({ get: W(['/point/collection/outbound_task/order/list']), post: W([]) }),
    lists: Object.freeze({
      get: W([
        '/point/order/collection/list',
        '/point/order/return_collection/list',
        '/admin/order/collection/list',
        '/admin/order/return_collection/list',
        '/point/inventory/overview/area/list',
        '/point/inventory/overview/sub_area/list',
        '/point/inventory/overview/order/list',
        '/point/storage/area/dropdown/list',
        '/point/storage/area/subarea/dropdown/list',
        '/point/dop/overview/total',
        '/admin/dropoff/dop/overview/total',
        '/point/inventory/collection_failed/order/list',
        '/point/print/printer_conf/get',
      ]),
      post: W([]),
    }),
    kiosk: Object.freeze({ get: W([]), post: W([]) }),
    optional: Object.freeze({
      get: W([
        '/current_user',
        '/current_user/list_point',
        '/point/shift/amount/latest/reset/detail',
        '/point/dropoff/fee/shipping_fee/drop_off/cash/list',
        '/point/print/printer_conf/get',
        '/print/printer_conf/get_template_type',
        // 多店指標用的 GET（optional.md §3.5）
        '/point/dop/ndd_order/list',
        '/point/dropoff/hd_order/list',
      ]),
      post: W(['/current_user/change_point', '/point/print/printer_conf/save']),
    }),
    core: Object.freeze({ get: W(['/point/print/printer_conf/get']), post: W([]) }),
  });

  function csrfToken() {
    try {
      const m = String((doc && doc.cookie) || '').match(/(?:^|;\s*)csrftoken=([^;]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (_) {
      return '';
    }
  }

  function buildUrl(path, query) {
    const qs = [];
    if (query && typeof query === 'object') {
      Object.keys(query).forEach((k) => {
        const v = query[k];
        if (v === undefined || v === null) return;
        qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(Array.isArray(v) ? v.join(',') : String(v)));
      });
    }
    return path + (qs.length ? '?' + qs.join('&') : '');
  }

  let extSeq = 0;
  async function call(moduleId, method, path, payload, opts) {
    opts = opts || {};
    const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 15000;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    let timedOut = false;
    const onAbort = () => ctl && ctl.abort();
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    if (ctl) {
      timer = setTimeout(() => {
        timedOut = true;
        ctl.abort();
      }, timeoutMs);
    }
    const query = method === 'GET' ? payload || {} : {};
    const url = method === 'GET' ? buildUrl(path, payload) : path;
    const init = { method, credentials: 'include', headers: {} };
    if (ctl) init.signal = ctl.signal;
    if (method === 'POST') {
      init.headers['Content-Type'] = 'application/json';
      init.headers['X-CSRFToken'] = csrfToken();
      init.body = JSON.stringify(payload === undefined ? {} : payload);
    }
    let result;
    try {
      const res = await root.fetch(url, init);
      const status = res.status;
      let j = null;
      try {
        j = await res.json();
      } catch (_) {
        j = null;
      }
      if (!j || typeof j !== 'object') {
        result = { ok: false, retcode: -1, message: 'invalid-json', data: null, status };
      } else {
        const retcode = typeof j.retcode === 'number' ? j.retcode : -1;
        result = { ok: res.ok && retcode === 0, retcode, message: typeof j.message === 'string' ? j.message : '', data: j.data === undefined ? null : j.data, status };
      }
    } catch (e) {
      result = { ok: false, retcode: -1, message: timedOut ? 'timeout' : opts.signal && opts.signal.aborted ? 'aborted' : 'network', data: null, status: 0 };
    } finally {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    }
    try {
      dispatch({
        id: 'ext-' + ++extSeq,
        phase: 'end',
        source: 'ext',
        moduleId,
        method,
        path,
        query,
        req: method === 'POST' ? payload || null : query,
        status: result.status,
        retcode: result.retcode,
        message: result.message,
        data: result.data,
        ts: Date.now(),
      });
    } catch (_) {
      /* 忽略 */
    }
    return result;
  }

  function client(cfg) {
    cfg = cfg || {};
    const moduleId = String(cfg.moduleId || '');
    const group = moduleId.split('.')[0];
    const wl = UNIT_WHITELIST[group];
    if (!wl) throw new Error('SatApi: 未知的單元 ' + moduleId);
    const gets = (cfg.get || []).map(normPath);
    const posts = (cfg.post || []).map(normPath);
    gets.forEach((p) => {
      if (!wl.get.includes(p)) throw new Error('SatApi: ' + group + ' 不能 GET ' + p);
    });
    posts.forEach((p) => {
      if (!wl.post.includes(p)) throw new Error('SatApi: ' + group + ' 不能 POST ' + p);
    });
    const G = new Set(gets);
    const PS = new Set(posts);
    return Object.freeze({
      get(path, query, opts) {
        const p = normPath(path);
        if (!G.has(p)) return Promise.reject(new Error('SatApi: 不在白名單的 GET ' + p));
        return call(moduleId, 'GET', p, query || {}, opts);
      },
      post(path, body, opts) {
        const p = normPath(path);
        if (!PS.has(p)) return Promise.reject(new Error('SatApi: 不在白名單的 POST ' + p));
        return call(moduleId, 'POST', p, body, opts);
      },
    });
  }

  root.SatBridge = Object.freeze(SatBridge);
  root.SatApi = Object.freeze({ client, csrfToken, UNIT_WHITELIST, normPath });
})(typeof globalThis !== 'undefined' ? globalThis : this);

/*
 * page/bridge.js — API 觀察橋接（頁面環境 MAIN world，document_start 載入）
 *
 * 只「觀察」SPX 自己發出的 XHR／fetch，不改寫任何請求或回應：
 *   - XHR：open 記下 method／url；send 同步呼叫原本的 send（回傳值照原樣），
 *          用 addEventListener('loadend') 讀回應。不覆寫任何 on* 屬性（axios 用 onloadend）。
 *   - fetch：送 start → 呼叫原本的 fetch → 拿到 response 後立刻 clone，在 microtask 讀 text 再送 end。
 *            頁面拿到的是原本的 response 物件。
 *   - history.pushState／replaceState：呼叫原函式後送 `sat-locationchange`。
 *
 * ── 事件合約（isolated ↔ page 一律用 CustomEvent，detail 是 JSON 字串）──
 *   isolated → page：
 *     'sat-api-subscribe'  detail = JSON.stringify(['/sp-api/point/...', ...])   目前要觀察的完整路徑（整份取代）
 *   page → isolated：
 *     'sat-bridge-hello'   detail = JSON.stringify({version})                     bridge 安裝完成（isolated 收到後重送訂閱）
 *     'sat-locationchange' detail = JSON.stringify({href})
 *     'sat-api'            detail = JSON.stringify({id, phase:'start'|'end', source:'xhr'|'fetch', method, path, query,
 *                                                   req, status, retcode, message, data, ts})
 *        - path：去掉 origin、query、結尾斜線後的完整路徑（例如 /sp-api/point/sorting/transport/complete）
 *        - 只有「在 projector 表上」而且「有被訂閱」的路徑才會送；沒有任何訂閱時完全不讀 body。
 *        - req／data 只放 projector 輸出的欄位（個資在這裡就剝掉），JSON 超過 32KB 時改放 {truncated:true,total}。
 *        - interceptor.js 自己送的 'repair-start'／'repair-end'（source:'ext'）也走同一個事件名稱，由 isolated 端分派。
 *
 * node 測試：module.exports = { PROJECTORS, project, normPath, fnv1a32, last3, install }
 */
(function () {
  'use strict';

  const MAX_JSON = 32 * 1024;

  // ---------- 小工具 ----------
  function normPath(u) {
    let p = String(u == null ? '' : u);
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) p = new URL(p).pathname;
    } catch (_) {
      /* 保持原字串 */
    }
    p = p.split('#')[0].split('?')[0];
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p;
  }
  function parseQuery(u) {
    const out = {};
    try {
      const q = String(u).split('#')[0].split('?')[1];
      if (!q) return out;
      new URLSearchParams(q).forEach((v, k) => (out[k] = v));
    } catch (_) {
      /* 忽略 */
    }
    return out;
  }
  function last3(phone) {
    const d = String(phone == null ? '' : phone).replace(/\D/g, '');
    return d ? d.slice(-3) : '';
  }
  // FNV-1a 32 位元；只用來去重，不可逆推姓名
  function fnv1a32(s) {
    s = String(s == null ? '' : s);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  function pick(o, keys) {
    const out = {};
    if (!o || typeof o !== 'object') return out;
    keys.forEach((k) => {
      if (o[k] !== undefined) out[k] = o[k];
    });
    return out;
  }
  function pickList(list, fn) {
    return Array.isArray(list) ? list.map((r) => (r && typeof r === 'object' ? fn(r) : null)).filter(Boolean) : undefined;
  }
  function normShipment(v) {
    return typeof v === 'string' ? v.trim().toUpperCase() : v;
  }
  function numericFields(o) {
    const out = {};
    if (!o || typeof o !== 'object') return out;
    Object.keys(o).forEach((k) => {
      if (typeof o[k] === 'number') out[k] = o[k];
    });
    return out;
  }
  const Q = (query) => query; // GET：req 就是 query

  // ---------- projector 表（FINAL.md §3.3） ----------
  // 每項 { req(body, query) → object|null, data(data, envelope) → object|null }
  // 沒列在 data 裡的欄位一律丟掉（姓名、電話、sender_* 都不會出頁面環境）。
  const P = {};
  function def(paths, spec) {
    paths.forEach((p) => (P['/sp-api' + p] = spec));
  }

  // ---- packing ----
  def(['/point/sorting/transport/detail'], {
    req: (b, q) => Q(q),
    data: (d) => pick(d, ['to_number', 'total_quantity', 'to_status', 'to_type', 'ndd_flag', 'dest_station_name', 'to_pack_id', 'to_pack_name']),
  });
  def(['/point/sorting/transport/order/add'], {
    req: (b) =>
      Object.assign(pick(b, ['to_number', 'ignore_sorting_plan_check_when_to_not_empty', 'force_skip_label_validation']), b && b.shipment_id !== undefined ? { shipment_id: normShipment(b.shipment_id) } : {}),
    data: () => null,
  });
  def(['/point/sorting/transport/order/remove'], {
    req: (b) => Object.assign(pick(b, ['to_number']), b && b.shipment_id !== undefined ? { shipment_id: normShipment(b.shipment_id) } : {}),
    data: () => null,
  });
  def(['/point/sorting/transport/order/list'], {
    req: (b, q) => Q(q),
    data: (d) => ({ total: d && d.total, list: pickList(d && d.list, (r) => ({ shipment_id: normShipment(r.shipment_id) })) }),
  });
  def(['/point/sorting/transport/complete'], {
    req: (b) => ({ to_number: b && b.to_number, rfid_present: !!(b && b.rfid) }),
    data: () => null,
  });
  def(['/point/sorting/transport/label/print'], { req: (b, q) => Q(q), data: () => null });
  def(['/point/sorting/transport/pack/list'], {
    req: () => null,
    data: (d) => ({ list: pickList(d && d.list, (r) => pick(r, ['id', 'pack_name', 'pack_status'])) }),
  });
  def(['/point/sorting/transport/update', '/point/sorting/transport/create'], {
    req: (b) => pick(b, ['to_number', 'to_pack_id']),
    data: (d) => pick(d, ['to_number']),
  });
  def(
    ['detail', 'package_free_to/add', 'package_free_to/remove', 'package_free_to/list', 'complete', 'update', 'label/print', 'create'].map((s) => '/point/sorting/container_task/' + s),
    {
      req: (b, q) => Object.assign({}, q && Object.keys(q).length ? pick(q, ['ct_number', 'to_number', 'to_pack_id']) : {}, pick(b, ['ct_number', 'to_number', 'to_pack_id'])),
      data: (d) => Object.assign(pick(d, ['ct_number', 'ct_status', 'to_pack_id', 'total']), d && Array.isArray(d.list) ? { list: pickList(d.list, (r) => pick(r, ['to_number'])) } : {}),
    }
  );
  def(['check', 'scan', 'create_and_scan'].map((s) => '/point/sorting/box_to/transport/' + s), {
    req: (b) => pick(b, ['to_number']),
    data: (d) => pick(d, ['to_number', 'dest_station_name']),
  });
  def(['/point/dop/ndd_order/list', '/point/dropoff/hd_order/list'], {
    req: (b, q) => Q(q),
    data: (d) => ({
      total: d && d.total,
      count: d && d.count,
      list: pickList(d && d.list, (r) => pick(r, ['shipment_id', 'inbound_time', 'order_status', 'order_tags'])),
    }),
  });
  def(['/apollo/get'], {
    req: (b, q) => pick(q, ['key']),
    data: (d, env) => {
      const key = env && env.query && env.query.key;
      if (key === 'app_conf.pack_to_scan_page_revamp' || key === 'app_conf.show_verify_with_id_card_btn') {
        return { value: d && typeof d === 'object' && 'value' in d ? d.value : d };
      }
      return null;
    },
  });

  // ---- checkout／queue ----
  def(['/point/queue/task/list'], {
    req: (b, q) => Q(q),
    data: (d) => ({
      total: d && d.total,
      list: pickList(d && d.list, (r) =>
        Object.assign(pick(r, ['id', 'queue_num', 'queue_task_status', 'task_type', 'task_id']), {
          phone_last3: last3(r.customer_phone != null ? r.customer_phone : r.customer_phone_suffix),
          name_hash: r.customer_name != null ? fnv1a32(r.customer_name) : '',
        })
      ),
    }),
  });
  def(['/point/queue/task/call'], {
    req: (b) => pick(b, ['queue_task_id']),
    data: (d) => pick(d, ['queue_num', 'queue_task_type', 'cod_parcel_flag', 'non_cod_parcel_flag']),
  });
  def(['/point/queue/task/cancel'], { req: (b) => pick(b, ['queue_task_id']), data: () => null });
  def(['/point/collection/outbound_task/detail/v2'], {
    req: (b, q) => Q(q),
    data: (d) =>
      Object.assign(pick(d, ['queuing_num', 'has_verified']), d && d.payment_info ? { payment_info: pick(d.payment_info, ['payment_method', 'background_paying']) } : {}),
  });
  def(['/point/collection/outbound_task/order/list'], {
    req: (b, q) => Q(q),
    data: (d) => {
      const rows = Array.isArray(d) ? d : d && Array.isArray(d.list) ? d.list : [];
      return {
        total: d && d.total,
        list: pickList(rows, (r) =>
          Object.assign(pick(r, ['shipment_id', 'storage_id', 'inbound_time', 'outbound_status', 'display_status', 'collect_by_date']), r.payment_info ? { payment_info: pick(r.payment_info, ['cod_amount']) } : {})
        ),
      };
    },
  });
  def(['scan', 'remove', 'remove_for_ros', 'create_and_outbounding'].map((s) => '/point/collection/outbound_task/' + s), {
    req: (b) => pick(b, ['outbound_task_id']),
    data: (d) => pick(d, ['outbound_task_id']),
  });
  def(['/point/collection/outbound_task/complete', '/point/collection/outbound_task/complete/v2'], {
    req: (b) => Object.assign(pick(b, ['outbound_task_id']), { co_num_list_len: b && Array.isArray(b.co_num_list) ? b.co_num_list.length : 0 }),
    data: (d) => pick(d, ['outbound_task_id']),
  });
  def(['/point/dop/receive_task/complete'], { req: () => null, data: () => null });
  def(['/point/collection/outbound_task/receipt/print'], {
    req: (b) => pick(b, ['confirm_flag']),
    data: (d) => pick(d, ['print_count']),
  });

  // ---- lists ----
  def(['/point/order/collection/list', '/point/order/return_collection/list', '/admin/order/collection/list', '/admin/order/return_collection/list'], {
    req: (b, q) => Q(q),
    data: (d) => ({
      total: d && d.total,
      list: pickList(d && d.list, (r) =>
        Object.assign(pick(r, ['shipment_id', 'storage_id', 'recipient_name', 'status', 'inbound_time', 'collect_time']), { phone_last3: last3(r.recipient_phone) })
      ),
    }),
  });
  def(['/point/dop/overview/total', '/admin/dropoff/dop/overview/total'], { req: () => null, data: (d) => numericFields(d) });

  // ---- kiosk ----
  def(['/point/collection/check_in/check_phone'], {
    req: () => null,
    data: (d) => {
      const list = d && Array.isArray(d.check_in_list) ? d.check_in_list : [];
      return {
        empty: list.length === 0,
        need_verify_pin: d ? d.need_verify_pin : undefined,
        task_existed: d ? d.task_existed : undefined,
        rows: list.map((r) => pick(r, ['payment_flag', 'is_mix_check_in_info', 'order_count', 'total_amount'])),
      };
    },
  });
  def(['/collection/order/verify_pin'], { req: () => null, data: (d) => pick(d, ['result']) });
  def(['/point/collection/self_service/confirm_print', '/point/collection/check_in/print_existed_task'], { req: () => null, data: () => null });
  def(['/point/queue/dropoff/check_phone'], {
    req: () => null,
    data: (d) => {
      const list = d && (d.check_in_list || d.list);
      return { empty: !Array.isArray(list) || list.length === 0 };
    },
  });

  // ---- optional ----
  def(['/point/shift/amount/latest/reset/detail'], { req: () => null, data: (d) => pick(d, ['amount_before_reset', 'latest_reset_time']) });
  def(['/point/shift/amount/reset'], { req: (b) => pick(b, ['amount_before_reset']), data: () => null });

  const PROJECTORS = P;

  function capped(obj) {
    if (obj == null) return obj === undefined ? null : obj;
    let s;
    try {
      s = JSON.stringify(obj);
    } catch (_) {
      return null;
    }
    if (s.length > MAX_JSON) return { truncated: true, total: obj && typeof obj === 'object' ? obj.total : undefined };
    return obj;
  }

  /** 純函式：依 projector 把請求／回應轉成可以送出頁面環境的形狀 */
  function project(path, phase, input) {
    const spec = PROJECTORS[path];
    if (!spec) return null;
    const query = input.query || {};
    if (phase === 'start') {
      let req = null;
      try {
        req = spec.req ? spec.req(input.body || null, query) : null;
      } catch (_) {
        req = null;
      }
      return { req: capped(req) };
    }
    const env = input.envelope;
    let data = null;
    let retcode = null;
    let message = null;
    if (env && typeof env === 'object') {
      retcode = typeof env.retcode === 'number' ? env.retcode : null;
      message = typeof env.message === 'string' ? env.message.slice(0, 300) : null;
      try {
        data = spec.data ? spec.data(env.data, { query }) : null;
      } catch (_) {
        data = null;
      }
    }
    return { retcode, message, data: capped(data) };
  }

  // ---------- 安裝 hook ----------
  function install(win) {
    if (!win || win.__satBridgeInstalled) return false;
    win.__satBridgeInstalled = true;
    const doc = win.document;
    let subscribed = new Set();
    let seq = 0;

    function emit(type, obj) {
      try {
        doc.dispatchEvent(new win.CustomEvent(type, { detail: JSON.stringify(obj) }));
      } catch (_) {
        /* 不影響頁面 */
      }
    }
    function tracked(path) {
      return subscribed.size > 0 && subscribed.has(path) && Object.prototype.hasOwnProperty.call(PROJECTORS, path);
    }
    function parseBody(body) {
      if (typeof body !== 'string') return null;
      try {
        return JSON.parse(body);
      } catch (_) {
        return null;
      }
    }
    function parseEnvelope(text) {
      if (text && typeof text === 'object') return text;
      if (typeof text !== 'string' || !text) return null;
      try {
        return JSON.parse(text);
      } catch (_) {
        return null;
      }
    }
    function sendStart(rec) {
      const pr = project(rec.path, 'start', { body: rec.body, query: rec.query }) || {};
      emit('sat-api', { id: rec.id, phase: 'start', source: rec.source, method: rec.method, path: rec.path, query: rec.query, req: pr.req, ts: Date.now() });
    }
    function sendEnd(rec, status, envelope) {
      const pr = project(rec.path, 'end', { query: rec.query, envelope }) || {};
      emit('sat-api', {
        id: rec.id,
        phase: 'end',
        source: rec.source,
        method: rec.method,
        path: rec.path,
        query: rec.query,
        status,
        retcode: pr.retcode === undefined ? null : pr.retcode,
        message: pr.message === undefined ? null : pr.message,
        data: pr.data === undefined ? null : pr.data,
        ts: Date.now(),
      });
    }

    doc.addEventListener('sat-api-subscribe', (e) => {
      try {
        const arr = JSON.parse(e.detail);
        subscribed = new Set(Array.isArray(arr) ? arr.map(normPath) : []);
      } catch (_) {
        /* 格式錯誤就不改 */
      }
    });

    // ---- XHR ----
    const XHR = win.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      const META = new WeakMap();
      XHR.prototype.open = function (method, url) {
        try {
          META.set(this, { method: String(method || 'GET').toUpperCase(), url: String(url) });
        } catch (_) {
          /* 忽略 */
        }
        return origOpen.apply(this, arguments);
      };
      XHR.prototype.send = function (body) {
        try {
          const m = META.get(this);
          if (m) {
            const path = normPath(m.url);
            if (tracked(path)) {
              const rec = { id: ++seq, source: 'xhr', method: m.method, path, query: parseQuery(m.url), body: parseBody(body) };
              sendStart(rec);
              const xhr = this;
              xhr.addEventListener('loadend', function onEnd() {
                xhr.removeEventListener('loadend', onEnd);
                let envelope = null;
                try {
                  const rt = xhr.responseType;
                  if (rt === '' || rt === 'text') envelope = parseEnvelope(xhr.responseText);
                  else if (rt === 'json') envelope = parseEnvelope(xhr.response);
                } catch (_) {
                  envelope = null;
                }
                let status = 0;
                try {
                  status = xhr.status;
                } catch (_) {
                  /* 忽略 */
                }
                sendEnd(rec, status, envelope);
              });
            }
          }
        } catch (_) {
          /* 觀察失敗也不能影響送出 */
        }
        return origSend.apply(this, arguments);
      };
    }

    // ---- fetch ----
    const origFetch = win.fetch;
    if (typeof origFetch === 'function') {
      win.fetch = function (input, init) {
        let rec = null;
        try {
          const url = typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : String(input);
          const path = normPath(url);
          if (tracked(path)) {
            const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
            rec = { id: ++seq, source: 'fetch', method, path, query: parseQuery(url), body: parseBody(init && init.body) };
            sendStart(rec);
          }
        } catch (_) {
          rec = null;
        }
        const p = origFetch.apply(this, arguments);
        if (rec && p && typeof p.then === 'function') {
          p.then(
            (resp) => {
              let clone = null;
              try {
                clone = resp.clone();
              } catch (_) {
                clone = null;
              }
              const status = resp && typeof resp.status === 'number' ? resp.status : 0;
              Promise.resolve().then(() => {
                if (!clone) return sendEnd(rec, status, null);
                clone.text().then(
                  (t) => sendEnd(rec, status, parseEnvelope(t)),
                  () => sendEnd(rec, status, null)
                );
              });
            },
            () => sendEnd(rec, 0, null)
          );
        }
        return p;
      };
    }

    // ---- history ----
    const H = win.history;
    if (H) {
      ['pushState', 'replaceState'].forEach((name) => {
        const orig = H[name];
        if (typeof orig !== 'function') return;
        H[name] = function () {
          const r = orig.apply(this, arguments);
          emit('sat-locationchange', { href: String(win.location && win.location.href) });
          return r;
        };
      });
    }

    emit('sat-bridge-hello', { version: 1 });
    return true;
  }

  const api = { PROJECTORS, project, normPath, parseQuery, fnv1a32, last3, install };
  // 只有在 node（沒有 window）時才匯出；頁面上即使有人定義了全域 module 也照常安裝
  if (typeof window === 'undefined' && typeof module === 'object' && module && module.exports) {
    module.exports = api;
  } else if (typeof window !== 'undefined') {
    install(window);
  }
})();

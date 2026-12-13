/*
 * core/print.js — 本機列印核心（SatPrint）
 *
 * Turtle（店內電腦上的列印程式）：https://printproxy.wms.shopeemobile.com:21317
 *   送出方式跟 SPX 一樣：POST api/print，Content-Type: application/x-www-form-urlencoded，body 是 JSON 字串（避開 preflight）。
 *   寬大於高時加 pdf_tools:'xypython'（跟 SPX printLabel 一樣）。
 *   只有 manifest version_name==='dev' 時，才能用 chrome.storage.local.devTurtleBase 覆寫（給 127.0.0.1 mock 用）。
 * 備援順序：Turtle html_str（該版面探測結果是 ok）→ 隱藏 iframe srcdoc ＋ print() → 擴充頁 print.html（background 的 satPrintJob）。
 * 不用任何外部 PDF 服務；不把 blob:／chrome-extension:// 網址交給 Turtle。
 *
 * ── 公開 API ─────────────────────────────────────────────────────
 * SatPrint.LIST_ROWS_PER_PAGE = 40
 * SatPrint.esc(s) → string                         HTML 跳脫
 * SatPrint.list53Height(rows) → mm                 ceil(14 + rows×5.5)
 * SatPrint.paginate(rows, perPage=40) → rows[][]
 * SatPrint.layout(kind, rows?) → {widthMm, heightMm} list53：53×list53Height(rows)；label100：100×50
 * SatPrint.buildDocument({kind, title, bodies:[html片段]}) → 完整 HTML（@page、系統字型、不含 script／外部資源）
 *     bodies 的內容由呼叫端負責跳脫（請用 SatPrint.esc）。
 * SatPrint.turtleBase() → Promise<string>
 * SatPrint.health() → Promise<boolean>              GET api/health，3 秒逾時，retcode===0
 * SatPrint.printers() → Promise<string[]>           GET api/printer_list → data.printers（字串或 {name}）
 * SatPrint.printerFor(templateKey) → Promise<string> SPX printer_conf/get 的 printer_name（每頁快取；'sat-printer-conf-changed' 清掉）
 * SatPrint.pdf({url, width, height, device, copies=1}) → Promise<{ok, retcode, message}>   file_path 模式
 * SatPrint.html({html, widthMm, heightMm, device, copies=1, kind}) → Promise<{ok, retcode, message}>  html_str 模式
 * SatPrint.browser({html, title, mode:'auto'|'iframe'|'tab'}) → Promise<{ok, method:'iframe'|'tab', error?}>
 * SatPrint.job({kind:'list53'|'label100', title, pages, copies=1, signal, onProgress, fallback:'ask'|'auto'|'never', confirmOver=300})
 *     → Promise<{ok, method:'turtle'|'browser'|null, printed, total, error?}>
 *     pages：每頁一個 HTML 片段字串，或 {html, rows}（list53 用 rows 算高度；字串時以 <tr 的數量估算）。
 *     同時只能跑一個（busy → {ok:false, error:'busy'}）；signal 中止 → error:'aborted'；
 *     筆數（rows 合計，label100 為張數）超過 confirmOver 時先用 SatUI.confirm 再確認一次。
 *     方式：printMethod 'turtle' → Turtle；'browser' → 瀏覽器；'auto' → printHtmlProbe[kind].status==='ok' 才走 Turtle。
 *     Turtle 離線或回錯誤時：fallback 'ask'（預設）用 SatUI.confirm 詢問改用瀏覽器；'auto' 直接改用；'never' 回錯誤。
 * SatPrint.probe(kind) → Promise<'ok'|'fail'|'cancelled'>   送一張測試頁，再問「有印出測試頁嗎？」，結果寫進 printHtmlProbe
 * SatPrint.setProbe(kind, status) → Promise
 * SatPrint.isBusy() → boolean
 * 設定（chrome.storage.local）：printMethod、printHtmlProbe、printListDevice、printLabelDevice（由 SatSettings 管理）
 */
(function (root) {
  'use strict';
  if (root.SatPrint) return;
  const doc = root.document;

  const PROD_TURTLE = 'https://printproxy.wms.shopeemobile.com:21317';
  const LIST_ROWS_PER_PAGE = 40;
  const FONT = '"Microsoft JhengHei","PingFang TC","Noto Sans TC",sans-serif';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function list53Height(rows) {
    const n = Math.max(0, Number(rows) || 0);
    return Math.ceil(14 + n * 5.5);
  }
  function paginate(rows, perPage) {
    const per = Math.max(1, perPage || LIST_ROWS_PER_PAGE);
    const out = [];
    const arr = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < arr.length; i += per) out.push(arr.slice(i, i + per));
    return out.length ? out : [[]];
  }
  function layout(kind, rows) {
    if (kind === 'label100') return { widthMm: 100, heightMm: 50 };
    return { widthMm: 53, heightMm: list53Height(rows) };
  }
  function countRows(page) {
    if (page && typeof page === 'object' && typeof page.rows === 'number') return page.rows;
    const html = typeof page === 'string' ? page : (page && page.html) || '';
    return (html.match(/<tr[\s>]/gi) || []).length;
  }
  function pageHtml(page) {
    return typeof page === 'string' ? page : (page && page.html) || '';
  }
  function stripUnsafe(html) {
    // 我們自己產生的片段本來就不含 script；這裡再保險一次
    return String(html)
      .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
      .replace(/<(iframe|object|embed|link|meta|base)\b[^>]*>/gi, '')
      .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  }
  function buildDocument(cfg) {
    const kind = cfg.kind === 'label100' ? 'label100' : 'list53';
    const size = kind === 'label100' ? '100mm 50mm' : '53mm auto';
    const width = kind === 'label100' ? '100mm' : '53mm';
    const bodies = (cfg.bodies || []).map((b) => '<section class="sat-print-page">' + stripUnsafe(b) + '</section>').join('\n');
    return (
      '<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><title>' +
      esc(cfg.title || '列印') +
      '</title><style>' +
      '@page{size:' + size + ';margin:0}' +
      'html,body{margin:0;padding:0;background:#fff;color:#000}' +
      'body{font-family:' + FONT + ';font-size:9pt;width:' + width + '}' +
      '.sat-print-page{box-sizing:border-box;width:' + width + ';padding:2mm;page-break-after:always;break-after:page}' +
      '.sat-print-page:last-child{page-break-after:auto;break-after:auto}' +
      'table{width:100%;border-collapse:collapse}td,th{padding:0.5mm 0.5mm;text-align:left;vertical-align:top}' +
      '</style></head><body>' +
      bodies +
      '</body></html>'
    );
  }

  // ---------- 設定 ----------
  function cur() {
    try {
      return (root.SatSettings && root.SatSettings.current && root.SatSettings.current()) || (root.SatSettings ? root.SatSettings.defaults() : {});
    } catch (_) {
      return {};
    }
  }
  function storageLocalGet(key) {
    const c = root.chrome;
    if (!c || !c.storage || !c.storage.local) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      try {
        const r = c.storage.local.get(key, (d) => resolve(d && d[key]));
        if (r && typeof r.then === 'function') r.then((d) => resolve(d && d[key]), () => resolve(undefined));
      } catch (_) {
        resolve(undefined);
      }
    });
  }
  async function turtleBase() {
    try {
      const mf = root.chrome && root.chrome.runtime && root.chrome.runtime.getManifest ? root.chrome.runtime.getManifest() : null;
      if (mf && mf.version_name === 'dev') {
        const b = await storageLocalGet('devTurtleBase');
        if (typeof b === 'string' && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(b.replace(/\/+$/, ''))) return b.replace(/\/+$/, '');
      }
    } catch (_) {
      /* 用正式位址 */
    }
    return PROD_TURTLE;
  }

  async function turtleFetch(path, init, timeoutMs) {
    const base = await turtleBase();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs || 15000);
    try {
      const res = await root.fetch(base + '/' + path, Object.assign({}, init, { signal: ctl.signal }));
      const j = await res.json();
      return j && typeof j === 'object' ? j : { retcode: -1, message: 'invalid-json' };
    } catch (e) {
      return { retcode: -1, message: 'offline' };
    } finally {
      clearTimeout(t);
    }
  }
  async function health() {
    const j = await turtleFetch('api/health', { method: 'GET' }, 3000);
    return j.retcode === 0;
  }
  async function printers() {
    const j = await turtleFetch('api/printer_list', { method: 'GET' }, 5000);
    const list = j && j.data && Array.isArray(j.data.printers) ? j.data.printers : [];
    return list.map((p) => (typeof p === 'string' ? p : p && (p.name || p.printer_name || p.device) ? String(p.name || p.printer_name || p.device) : '')).filter(Boolean);
  }
  function postTurtle(payload, timeoutMs) {
    return turtleFetch('api/print', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: JSON.stringify(payload) }, timeoutMs || 30000).then((j) => ({
      ok: j.retcode === 0,
      retcode: typeof j.retcode === 'number' ? j.retcode : -1,
      message: typeof j.message === 'string' ? j.message : '',
    }));
  }
  function basePayload(width, height, device, copies) {
    const p = {
      orientation: 1,
      printer_mode: 'common_mode',
      width,
      height,
      scale: 100,
      begin_page: 0,
      end_page: 0,
      left_offset: 0,
      top_offset: 0,
      repeat_times: Math.max(1, Math.min(10, Number(copies) || 1)),
    };
    if (device) p.device = String(device);
    if (Number(width) > Number(height)) p.pdf_tools = 'xypython';
    return p;
  }
  function pdf(cfg) {
    let url = String(cfg.url || '');
    try {
      url = new URL(url, root.location && root.location.origin).href;
    } catch (_) {
      /* 保持原值 */
    }
    if (!/^https?:\/\//.test(url)) return Promise.resolve({ ok: false, retcode: -1, message: 'bad-url' });
    return postTurtle(Object.assign({ html_str: '', file_path: url }, basePayload(cfg.width || 100, cfg.height || 50, cfg.device, cfg.copies)));
  }
  function html(cfg) {
    return postTurtle(Object.assign({ html_str: String(cfg.html || ''), file_path: '' }, basePayload(cfg.widthMm, cfg.heightMm, cfg.device, cfg.copies)));
  }

  // ---------- printer_conf ----------
  let confCache = null;
  let apiClient = null;
  if (doc && doc.addEventListener) doc.addEventListener('sat-printer-conf-changed', () => (confCache = null));
  async function printerFor(templateKey) {
    if (!confCache) {
      confCache = (async () => {
        const map = {};
        try {
          if (!apiClient && root.SatApi) apiClient = root.SatApi.client({ moduleId: 'core.print', get: ['/point/print/printer_conf/get'] });
          const r = apiClient ? await apiClient.get('/point/print/printer_conf/get') : null;
          ((r && r.ok && r.data && r.data.list) || []).forEach((p) => {
            if (p && p.template_unique_key && p.printer_name) map[p.template_unique_key] = p.printer_name;
          });
        } catch (_) {
          /* 讀不到就用預設印表機 */
        }
        return map;
      })();
    }
    const map = await confCache;
    return map[templateKey] || '';
  }

  // ---------- 瀏覽器列印 ----------
  function browserIframe(htmlStr) {
    return new Promise((resolve) => {
      let frame;
      try {
        frame = doc.createElement('iframe');
        frame.id = 'sat-print-frame';
        frame.setAttribute('aria-hidden', 'true');
        frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
        let settled = false;
        const done = (r) => {
          if (settled) return;
          settled = true;
          setTimeout(() => frame && frame.remove(), 1000);
          resolve(r);
        };
        frame.addEventListener('load', () => {
          try {
            const w = frame.contentWindow;
            if (!w || typeof w.print !== 'function') return done({ ok: false, error: 'no-window' });
            w.focus();
            w.print();
            done({ ok: true, method: 'iframe' });
          } catch (e) {
            done({ ok: false, error: String((e && e.message) || e) });
          }
        });
        setTimeout(() => done({ ok: false, error: 'load-timeout' }), 5000);
        frame.srcdoc = htmlStr;
        (doc.body || doc.documentElement).appendChild(frame);
      } catch (e) {
        if (frame) frame.remove();
        resolve({ ok: false, error: String((e && e.message) || e) });
      }
    });
  }
  function browserTab(htmlStr, title) {
    return new Promise((resolve) => {
      try {
        const rt = root.chrome && root.chrome.runtime;
        if (!rt || !rt.sendMessage) return resolve({ ok: false, error: 'no-runtime' });
        rt.sendMessage({ action: 'satPrintJob', html: htmlStr, title: String(title || '列印') }, (resp) => {
          const err = rt.lastError;
          resolve(err || (resp && resp.ok === false) ? { ok: false, error: (err && err.message) || (resp && resp.error) || 'failed' } : { ok: true, method: 'tab' });
        });
      } catch (e) {
        resolve({ ok: false, error: String((e && e.message) || e) });
      }
    });
  }
  async function browser(cfg) {
    const mode = cfg.mode || 'auto';
    const h = String(cfg.html || '');
    if (mode !== 'tab') {
      const r = await browserIframe(h);
      if (r.ok || mode === 'iframe') return r;
    }
    return browserTab(h, cfg.title);
  }

  // ---------- 探測紀錄 ----------
  function probeOf(kind) {
    const p = cur().printHtmlProbe || {};
    return (p[kind] && p[kind].status) || 'unknown';
  }
  async function setProbe(kind, status) {
    const p = Object.assign({}, cur().printHtmlProbe || {});
    p[kind] = { status, ts: Date.now() };
    if (root.SatSettings) await root.SatSettings.set('printHtmlProbe', p);
  }
  function deviceFor(kind) {
    const s = cur();
    return kind === 'label100' ? s.printLabelDevice || '' : s.printListDevice || '';
  }

  async function probe(kind) {
    kind = kind === 'label100' ? 'label100' : 'list53';
    const t = new Date();
    const hh = (n) => String(n).padStart(2, '0');
    const body = '<div style="font-size:11pt;font-weight:bold">蝦皮自動化工具 列印測試</div><div>' + esc(hh(t.getHours()) + ':' + hh(t.getMinutes()) + ':' + hh(t.getSeconds())) + '</div>';
    const lay = layout(kind, 2);
    const r = await html({ html: buildDocument({ kind, title: '列印測試', bodies: [body] }), widthMm: lay.widthMm, heightMm: lay.heightMm, device: deviceFor(kind), kind });
    if (!r.ok) {
      await setProbe(kind, 'fail');
      if (root.SatToast) root.SatToast.show('測試列印失敗：' + (r.message || r.retcode), 'error');
      return 'fail';
    }
    if (!root.SatUI) return 'cancelled';
    const ans = await root.SatUI.confirm({
      title: '列印測試',
      body: '有印出測試頁嗎？',
      options: [
        { key: '1', label: '有', value: 'ok', primary: true },
        { key: '2', label: '沒有', value: 'fail' },
      ],
      cancelValue: 'cancelled',
    });
    if (ans === 'ok' || ans === 'fail') await setProbe(kind, ans);
    return ans;
  }

  // ---------- job ----------
  let busy = false;
  async function job(cfg) {
    cfg = cfg || {};
    const kind = cfg.kind === 'label100' ? 'label100' : 'list53';
    const pages = Array.isArray(cfg.pages) ? cfg.pages : [];
    const total = pages.length;
    if (busy) return { ok: false, method: null, printed: 0, total, error: 'busy' };
    if (!total) return { ok: false, method: null, printed: 0, total, error: 'empty' };
    busy = true;
    if (root.SatRouter && root.SatRouter.setBusy) root.SatRouter.setBusy('print', true);
    const signal = cfg.signal;
    const progress = (done) => {
      if (typeof cfg.onProgress === 'function') {
        try {
          cfg.onProgress(done, total);
        } catch (_) {
          /* 忽略 */
        }
      }
    };
    try {
      const units = kind === 'label100' ? total : pages.reduce((a, p) => a + countRows(p), 0);
      const over = typeof cfg.confirmOver === 'number' ? cfg.confirmOver : 300;
      if (units > over && root.SatUI) {
        const go = await root.SatUI.confirm({
          title: '確認列印',
          body: '共 ' + units + (kind === 'label100' ? ' 張' : ' 筆') + '，確定要列印嗎？',
          options: [
            { key: '1', label: '列印', value: true, primary: true },
            { key: '2', label: '取消', value: false },
          ],
          cancelValue: false,
        });
        if (!go) return { ok: false, method: null, printed: 0, total, error: 'cancelled' };
      }
      if (signal && signal.aborted) return { ok: false, method: null, printed: 0, total, error: 'aborted' };

      const s = cur();
      const method = s.printMethod === 'turtle' ? 'turtle' : s.printMethod === 'browser' ? 'browser' : probeOf(kind) === 'ok' ? 'turtle' : 'browser';
      const fallback = cfg.fallback || 'ask';
      const toBrowser = async (printed) => {
        const r = await browser({ html: buildDocument({ kind, title: cfg.title, bodies: pages.map(pageHtml) }), title: cfg.title });
        if (r.ok) progress(total);
        return { ok: r.ok, method: 'browser', printed: r.ok ? total : printed, total, error: r.ok ? undefined : r.error };
      };
      const askFallback = async (reason, printed) => {
        if (fallback === 'never') return { ok: false, method: 'turtle', printed, total, error: reason };
        if (fallback === 'ask' && root.SatUI) {
          const yes = await root.SatUI.confirm({
            title: 'Turtle 無法列印',
            body: [reason === 'offline' ? 'Turtle 列印程式沒有回應。' : 'Turtle 回報錯誤：' + reason, '要改用瀏覽器列印嗎？'],
            options: [
              { key: '1', label: '改用瀏覽器列印', value: true, primary: true },
              { key: '2', label: '取消', value: false },
            ],
            cancelValue: false,
          });
          if (!yes) return { ok: false, method: 'turtle', printed, total, error: reason };
        }
        if (root.SatToast) root.SatToast.show('改用瀏覽器列印', 'info');
        return toBrowser(printed);
      };

      if (method === 'browser') {
        if (s.printMethod !== 'browser' && probeOf(kind) === 'unknown' && root.SatToast) {
          root.SatToast.show('尚未測試 Turtle HTML 列印，這次先用瀏覽器列印', 'info', { ms: 4000 });
        }
        return await toBrowser(0);
      }

      if (!(await health())) return await askFallback('offline', 0);
      const device = deviceFor(kind);
      let printed = 0;
      for (const page of pages) {
        if (signal && signal.aborted) return { ok: false, method: 'turtle', printed, total, error: 'aborted' };
        const lay = layout(kind, countRows(page));
        const r = await html({ html: buildDocument({ kind, title: cfg.title, bodies: [pageHtml(page)] }), widthMm: lay.widthMm, heightMm: lay.heightMm, device, copies: cfg.copies, kind });
        if (!r.ok) {
          if (printed === 0) return await askFallback(r.message || String(r.retcode), 0);
          return { ok: false, method: 'turtle', printed, total, error: r.message || String(r.retcode) };
        }
        printed++;
        progress(printed);
      }
      return { ok: true, method: 'turtle', printed, total };
    } finally {
      busy = false;
      if (root.SatRouter && root.SatRouter.setBusy) root.SatRouter.setBusy('print', false);
    }
  }

  root.SatPrint = Object.freeze({
    LIST_ROWS_PER_PAGE,
    PROD_TURTLE,
    esc,
    list53Height,
    paginate,
    layout,
    buildDocument,
    turtleBase,
    health,
    printers,
    printerFor,
    pdf,
    html,
    browser,
    job,
    probe,
    setProbe,
    isBusy: () => busy,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

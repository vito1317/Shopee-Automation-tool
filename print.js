/*
 * print.js — 擴充頁 print.html 的瀏覽器列印備援（SatPrint.browser 的最後一層）
 *
 * 流程：content 送 {action:'satPrintJob', html, title} → background 把內容存進
 *   chrome.storage.session['satPrintJob:<id>'] = {html, title, ts}，再開 print.html#<id>（background handler 由 U7 加）。
 * 本頁讀出內容 → 用 DOMParser 解析（不執行任何 script，並移除 script／事件屬性）→ 搬進本頁 → window.print()
 *   → 刪掉 session 資料 → 關閉分頁。
 */
(function () {
  'use strict';
  const statusEl = document.getElementById('sat-print-status');
  const rootEl = document.getElementById('sat-print-root');
  const setStatus = (t) => (statusEl.textContent = t);

  // 純函式：把 HTML 字串轉成安全的節點
  function sanitizeInto(htmlStr, targetDoc, target) {
    const parsed = new DOMParser().parseFromString(String(htmlStr || ''), 'text/html');
    parsed.querySelectorAll('script, iframe, object, embed, link, meta, base').forEach((n) => n.remove());
    parsed.querySelectorAll('*').forEach((el) => {
      Array.from(el.attributes).forEach((a) => {
        if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
      });
    });
    parsed.head.querySelectorAll('style').forEach((st) => {
      const s = targetDoc.createElement('style');
      s.textContent = st.textContent;
      targetDoc.head.appendChild(s);
    });
    Array.from(parsed.body.childNodes).forEach((n) => target.appendChild(targetDoc.importNode(n, true)));
    return parsed.title || '';
  }

  async function main() {
    const id = decodeURIComponent((location.hash || '').slice(1));
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return setStatus('找不到列印內容');
    const key = 'satPrintJob:' + id;
    let job = null;
    try {
      const got = await chrome.storage.session.get(key);
      job = got && got[key];
    } catch (e) {
      job = null;
    }
    if (!job || typeof job.html !== 'string') return setStatus('找不到列印內容（可能已經印過）');
    const title = sanitizeInto(job.html, document, rootEl);
    document.title = job.title || title || '列印';
    setStatus('');
    const finish = async () => {
      try {
        await chrome.storage.session.remove(key);
      } catch (_) {
        /* 忽略 */
      }
      setTimeout(() => window.close(), 300);
    };
    window.addEventListener('afterprint', finish, { once: true });
    // 等字型與版面穩定再印
    setTimeout(() => {
      try {
        window.print();
      } catch (_) {
        finish();
      }
    }, 300);
  }

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) main();
  else setStatus('找不到列印內容');
})();

// 設定頁：播報文字（這台電腦自訂，存 chrome.storage.local.ttsTexts）
document.addEventListener('DOMContentLoaded', () => {
    const T = globalThis.SatTTS;
    const form = document.getElementById('ttsForm');
    if (!T || !form) return;
    const msgEl = document.getElementById('ttsMsg');
    const SAMPLE = { 頭: '12號，末三碼 1 2 3', 金額: '350', 分鐘: '10', 件數: '8', 原因: '重複刷件' };
    const msg = (text, kind) => { msgEl.textContent = text; msgEl.className = 'msg' + (kind ? ' ' + kind : ''); };
    const el = (tag, attrs, text) => {
        const n = document.createElement(tag);
        Object.entries(attrs || {}).forEach(([k, v]) => n.setAttribute(k, v));
        if (text != null) n.textContent = text;
        return n;
    };

    function render(local, store) {
        form.replaceChildren();
        let group = '';
        for (const c of T.CATALOG) {
            if (c.group !== group) {
                group = c.group;
                form.appendChild(el('div', { class: 'tts-group' }, group));
            }
            const row = el('div', { class: 'tts-row' });
            const label = el('label', { for: 'tts-' + c.key }, c.label);
            if (c.vars.length) label.appendChild(el('small', {}, '可用：' + c.vars.map(v => '{' + v + '}').join(' ')));
            if (store[c.key]) label.appendChild(el('small', {}, '後台：' + store[c.key]));
            const input = el('input', { type: 'text', id: 'tts-' + c.key, 'data-key': c.key, maxlength: String(T.MAX_LEN), placeholder: store[c.key] || c.def });
            input.value = local[c.key] || '';
            const play = el('button', { type: 'button' }, '試聽');
            play.addEventListener('click', () => {
                const tpl = input.value.trim() || store[c.key] || c.def;
                if (!window.speechSynthesis) return;
                speechSynthesis.cancel();
                const u = new SpeechSynthesisUtterance(T.fill(tpl, SAMPLE));
                u.lang = 'zh-TW';
                speechSynthesis.speak(u);
            });
            row.append(label, input, play);
            form.appendChild(row);
        }
    }

    function load() {
        chrome.storage.local.get(['ttsTexts', 'ttsTextsStore'], (d) => render(T.clean(d.ttsTexts), T.clean(d.ttsTextsStore)));
    }

    document.getElementById('ttsSave').addEventListener('click', () => {
        const out = {};
        form.querySelectorAll('input[data-key]').forEach((i) => { out[i.getAttribute('data-key')] = i.value; });
        const clean = T.clean(out);
        chrome.storage.local.set({ ttsTexts: clean }, () => {
            msg(chrome.runtime.lastError ? '儲存失敗' : '已儲存（' + Object.keys(clean).length + ' 句自訂），已開啟的 SPX 分頁立即套用', chrome.runtime.lastError ? 'error' : 'ok');
        });
    });
    document.getElementById('ttsReset').addEventListener('click', () => {
        if (!confirm('清空這台電腦自訂的播報文字？')) return;
        chrome.storage.local.remove('ttsTexts', () => { load(); msg('已清空，改用門市後台／預設', 'ok'); });
    });
    chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.ttsTextsStore) load(); });
    load();
});

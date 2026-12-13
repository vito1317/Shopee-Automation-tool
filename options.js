// options.js — 進階設定頁：報到機首頁文案、投庫單版型（JSON＋即時預覽）、多店面板指標、未打包提醒排除清單、裝箱條碼樣式。
// 讀寫一律透過 core/settings.js（SatSettings）；畫面文字一律用 textContent。
(function () {
    'use strict';
    const S = window.SatSettings;
    const KL = window.SatKioskLogic;
    const OL = window.SatOptionalLogic;
    if (!S) return;

    const $ = (id) => document.getElementById(id);
    function msg(id, text, kind) {
        const el = $(id);
        if (!el) return;
        el.textContent = text || '';
        el.className = 'msg' + (kind ? ' ' + kind : '');
    }
    function mk(tag, attrs, text) {
        const node = document.createElement(tag);
        Object.keys(attrs || {}).forEach((k) => node.setAttribute(k, attrs[k]));
        if (text != null) node.textContent = text;
        return node;
    }

    let current = S.defaults();

    // ---------- 報到機首頁文案 ----------
    const HOME_FIELDS = [
        ['title', '頁面標題'],
        ['notice', '公告'],
        ['collection.name', '取件：名稱'],
        ['collection.describe', '取件：說明'],
        ['buyerReverse.name', '買家退貨：名稱'],
        ['buyerReverse.describe', '買家退貨：說明'],
        ['dropoff.name', '寄件：名稱'],
        ['dropoff.describe', '寄件：說明'],
        ['selfDropoff.name', '自助寄件：名稱'],
        ['selfDropoff.describe', '自助寄件：說明'],
    ];
    function getPath(obj, path) {
        return path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
    }
    function setPath(obj, path, value) {
        const parts = path.split('.');
        let o = obj;
        parts.slice(0, -1).forEach((k) => {
            if (!o[k] || typeof o[k] !== 'object') o[k] = {};
            o = o[k];
        });
        o[parts[parts.length - 1]] = value;
    }
    function normalizeHome(obj) {
        return KL && KL.normalizeHomeTexts ? KL.normalizeHomeTexts(obj) : (obj || {});
    }
    function renderHomeForm() {
        const form = $('kioskHomeForm');
        form.replaceChildren();
        const texts = normalizeHome(current.kioskHomeTexts);
        HOME_FIELDS.forEach(([path, label]) => {
            const id = 'home-' + path.replace('.', '-');
            form.appendChild(mk('label', { for: id }, label));
            const input = mk('input', { type: 'text', id, maxlength: '60', 'data-path': path, placeholder: '（保留 SPX 原文）' });
            input.value = getPath(texts, path) || '';
            form.appendChild(input);
        });
    }
    function collectHome() {
        const out = {};
        document.querySelectorAll('#kioskHomeForm input[data-path]').forEach((input) => setPath(out, input.getAttribute('data-path'), input.value));
        return normalizeHome(out);
    }
    $('kioskHomeSave').addEventListener('click', async () => {
        const r = await S.set('kioskHomeTexts', collectHome());
        msg('kioskHomeMsg', r.ok ? '已儲存首頁文案' : '儲存失敗', r.ok ? 'ok' : 'error');
    });
    $('kioskHomeReset').addEventListener('click', async () => {
        const r = await S.set('kioskHomeTexts', {});
        current.kioskHomeTexts = {};
        renderHomeForm();
        msg('kioskHomeMsg', r.ok ? '已清空，報到機首頁改回 SPX 原文' : '儲存失敗', r.ok ? 'ok' : 'error');
    });

    // ---------- 投庫單版型 ----------
    const SAMPLE = {
        now: new Date(2026, 0, 1, 21, 30),
        currentUser: { point_name: '測試門市A', point_id: 'TEST-POINT' },
        shift: '晚班',
        cashList: [],
        settings: {},
    };
    function parseTemplateText() {
        const raw = $('slipTemplate').value.trim();
        if (!raw) return { ok: true, value: null };
        try {
            return { ok: true, value: JSON.parse(raw) };
        } catch (e) {
            return { ok: false, error: 'JSON 格式錯誤：' + e.message };
        }
    }
    function renderPreview() {
        const frame = $('slipPreview');
        if (!OL) return;
        const p = parseTemplateText();
        if (!p.ok) {
            msg('slipMsg', p.error, 'error');
            return;
        }
        let html = '';
        try {
            const tpl = p.value == null ? OL.BUILTIN_TEMPLATE : p.value;
            const norm = OL.normalizeTemplate(tpl);
            const values = OL.defaultValues(norm, SAMPLE);
            const doc = OL.slipDocument(norm, values, { printedAt: SAMPLE.now });
            html = doc.html;
            msg('slipMsg', norm._fallback ? '版型不合法，預覽與列印都會改用內建版型' : (p.value == null ? '目前使用內建版型' : '版型可用'), norm._fallback ? 'error' : 'ok');
        } catch (e) {
            msg('slipMsg', '預覽失敗：' + e.message, 'error');
        }
        // 預覽在沒有腳本權限的 sandbox iframe 裡；renderSlip 已跳脫所有文字
        frame.srcdoc = html;
    }
    let previewTimer = null;
    $('slipTemplate').addEventListener('input', () => {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(renderPreview, 300);
    });
    $('slipSave').addEventListener('click', async () => {
        const p = parseTemplateText();
        if (!p.ok) return msg('slipMsg', p.error, 'error');
        if (p.value != null && OL && OL.normalizeTemplate(p.value)._fallback) {
            return msg('slipMsg', '版型不合法，沒有儲存（請對照內建版型的欄位）', 'error');
        }
        const r = await S.set('depositSlipTemplate', p.value);
        msg('slipMsg', r.ok ? (p.value == null ? '已改用內建版型' : '已儲存版型') : '儲存失敗', r.ok ? 'ok' : 'error');
    });
    $('slipBuiltin').addEventListener('click', () => {
        if (!OL) return;
        $('slipTemplate').value = JSON.stringify(OL.BUILTIN_TEMPLATE, null, 2);
        renderPreview();
    });
    $('slipClear').addEventListener('click', async () => {
        $('slipTemplate').value = '';
        const r = await S.set('depositSlipTemplate', null);
        renderPreview();
        msg('slipMsg', r.ok ? '已清除，改用內建版型' : '儲存失敗', r.ok ? 'ok' : 'error');
    });

    // ---------- 多店面板指標 ----------
    function renderMetrics() {
        const host = $('metricList');
        host.replaceChildren();
        if (!OL || !OL.METRICS) return;
        const picked = new Set(Array.isArray(current.multiStoreMetrics) ? current.multiStoreMetrics : []);
        Object.keys(OL.METRICS).forEach((id) => {
            const def = OL.METRICS[id];
            const row = mk('label', { class: 'metric' });
            const cb = mk('input', { type: 'checkbox', value: id });
            cb.checked = picked.has(id);
            cb.addEventListener('change', async () => {
                const list = Array.from(host.querySelectorAll('input[type=checkbox]:checked')).map((x) => x.value);
                const r = await S.set('multiStoreMetrics', list);
                msg('metricMsg', r.ok ? '已儲存（' + list.length + ' 項）' : '儲存失敗', r.ok ? 'ok' : 'error');
            });
            row.appendChild(cb);
            row.appendChild(mk('span', {}, def.label + (def.unverified ? '（未經現場驗證）' : '')));
            host.appendChild(row);
        });
    }

    // ---------- 未打包提醒排除清單 ----------
    function todayKey() {
        const d = new Date();
        const p = (n) => (n < 10 ? '0' : '') + n;
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    }
    function renderExclude() {
        const ul = $('excludeList');
        ul.replaceChildren();
        const list = (Array.isArray(current.nddExcludeList) ? current.nddExcludeList : []).filter((e) => e && e.shipment_id && e.addedDate === todayKey());
        if (!list.length) {
            ul.appendChild(mk('li', {}, '（目前沒有排除的件）'));
            return;
        }
        list.forEach((e) => ul.appendChild(mk('li', {}, String(e.shipment_id))));
    }
    $('excludeClear').addEventListener('click', async () => {
        const r = await S.set('nddExcludeList', []);
        current.nddExcludeList = [];
        renderExclude();
        msg('excludeMsg', r.ok ? '已清空' : '儲存失敗', r.ok ? 'ok' : 'error');
    });

    // ---------- 裝箱條碼樣式 ----------
    function checkPattern(src) {
        try {
            new RegExp(src, 'i');
            return null;
        } catch (e) {
            return e.message;
        }
    }
    function renderPatterns() {
        $('nakedBoxPattern').value = current.nakedBoxPattern;
        $('rfidPattern').value = current.rfidPattern;
    }
    $('patternSave').addEventListener('click', async () => {
        const naked = $('nakedBoxPattern').value.trim();
        const rfid = $('rfidPattern').value.trim();
        const errs = [];
        if (!naked) errs.push('裸箱碼樣式不能空白');
        else if (checkPattern(naked)) errs.push('裸箱碼樣式錯誤：' + checkPattern(naked));
        if (!rfid) errs.push('RFID 樣式不能空白');
        else if (checkPattern(rfid)) errs.push('RFID 樣式錯誤：' + checkPattern(rfid));
        if (errs.length) return msg('patternMsg', errs.join('\n'), 'error');
        const r = await S.setMany({ nakedBoxPattern: naked, rfidPattern: rfid });
        msg('patternMsg', r.ok ? '已儲存樣式' : '儲存失敗', r.ok ? 'ok' : 'error');
    });
    $('patternReset').addEventListener('click', async () => {
        const d = S.defaults();
        const r = await S.setMany({ nakedBoxPattern: d.nakedBoxPattern, rfidPattern: d.rfidPattern });
        current.nakedBoxPattern = d.nakedBoxPattern;
        current.rfidPattern = d.rfidPattern;
        renderPatterns();
        msg('patternMsg', r.ok ? '已恢復預設' : '儲存失敗', r.ok ? 'ok' : 'error');
    });

    // ---------- 初始化 ----------
    const versionEl = $('satVersion');
    try {
        if (versionEl && chrome.runtime && chrome.runtime.getManifest) versionEl.textContent = 'v' + chrome.runtime.getManifest().version;
    } catch (_) {}

    S.load().then((s) => {
        current = s;
        renderHomeForm();
        $('slipTemplate').value = s.depositSlipTemplate == null ? '' : JSON.stringify(s.depositSlipTemplate, null, 2);
        renderPreview();
        renderMetrics();
        renderExclude();
        renderPatterns();
        if (location.hash) {
            const target = document.getElementById(location.hash.slice(1));
            if (target && target.scrollIntoView) target.scrollIntoView();
        }
    });
    S.onChange((changes, snap) => {
        current = Object.assign({}, current, snap);
        if (changes.nddExcludeList) renderExclude();
        if (changes.multiStoreMetrics) renderMetrics();
    });
})();

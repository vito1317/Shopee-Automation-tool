// 買家取件結帳頁：讀出要播報的櫃位、手機末三碼、總金額、找零。
//
// 不使用 Vue 的 data-v-xxxxxxxx 屬性：那是 SPX 每次改版都會重新產生的雜湊，
// 一改版選擇器就全部失效。這裡只用三種不會隨改版變動的線索：
//   1. SPX 手寫的 class 名稱（total-collection-content、cash-change、cash-received、sensitive-component）
//   2. 畫面上的欄位標籤文字（找零、實收、手機…），class 名稱也找不到時才用
//   3. 內容格式（櫃位 A-01、金額數字、手機末三碼）
(function () {
    const CABINET_RE = /^[A-Za-z]-\d{2}$/;

    function text(el) {
        return (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
    }

    // 從 "NT$1,234"、"TWD 120"、"$ 45.00" 之類的字串取出數字；沒有數字回傳 null。
    function parseAmount(raw) {
        const m = String(raw || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
        if (!m) return null;
        const n = Number(m[0]);
        return Number.isFinite(n) ? n : null;
    }

    function formatAmount(n) {
        return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
    }

    function isVisible(el) {
        return !!(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    }

    // 表單欄位（s-form-item）的標籤與內容。class 名稱用「包含」比對，元件庫前綴換了也找得到。
    function fieldLabel(item) {
        return text(item.querySelector('label, [class*="form-item-label"]'));
    }

    function fieldValue(item) {
        const content = item.querySelector('[class*="form-item-content"]');
        if (content) return text(content);
        const all = text(item);
        const label = fieldLabel(item);
        return label && all.startsWith(label) ? all.slice(label.length).trim() : all;
    }

    // 找出標籤文字符合 pattern 的表單欄位（class 名稱失效時的後備）。
    function findFieldByLabel(root, pattern) {
        const labels = root.querySelectorAll('label, [class*="form-item-label"]');
        for (const label of labels) {
            if (!pattern.test(text(label))) continue;
            const item = label.closest('[class*="form-item"]:not([class*="form-item-label"])') || label.parentElement;
            if (item) return item;
        }
        return null;
    }

    // 櫃位：表格儲存格裡格式為 A-01 的文字。
    function readCabinets(root) {
        const found = [];
        root.querySelectorAll('.td-content, td, [class*="table-cell"]').forEach(el => {
            const t = text(el);
            if (CABINET_RE.test(t) && !found.includes(t)) found.push(t);
        });
        return found;
    }

    // 手機末三碼：SPX 的遮罩元件（sensitive-component）；找不到時改找標籤為「手機／電話」的資訊欄。
    function readLastThree(root) {
        const sources = [...root.querySelectorAll('.sensitive-component')];
        if (sources.length === 0) {
            root.querySelectorAll('.info-item').forEach(item => {
                const label = text(item.querySelector('.label'));
                if (/手機|電話|phone/i.test(label)) {
                    const content = item.querySelector('.content');
                    if (content) sources.push(content);
                }
            });
        }
        const found = [];
        sources.forEach(el => {
            const digits = text(el).replace(/\D/g, '');
            if (digits.length >= 3) {
                const lastThree = digits.slice(-3);
                if (!found.includes(lastThree)) found.push(lastThree);
            }
        });
        return found;
    }

    // 總金額：收款視窗頂端的大字金額（class 為 total-collection-content，內容可能帶幣別符號）。
    function readTotal(root) {
        for (const el of root.querySelectorAll('.total-collection-content')) {
            if (!isVisible(el)) continue;
            const n = parseAmount(text(el));
            if (n !== null && n >= 0) return n;
        }
        return null;
    }

    // 收款視窗中「實收現金」輸入框目前的值（空字串代表店員還沒輸入）。
    function readCashInput(root) {
        const item = root.querySelector('.cash-received') || findFieldByLabel(root, /實收|收取|cash received/i);
        const input = item && item.querySelector('input');
        return input ? input.value.trim() : '';
    }

    // 找零：收款視窗的 cash-change 欄位。只有店員已輸入實收金額、且找零不是負數時才回傳。
    function readChange(root) {
        if (readCashInput(root) === '') return null;
        const item = root.querySelector('.cash-change') || findFieldByLabel(root, /找零|change/i);
        if (!item || !isVisible(item)) return null;
        const n = parseAmount(fieldValue(item));
        return n !== null && n >= 0 ? n : null;
    }

    function read(root) {
        root = root || document;
        return {
            cabinets: readCabinets(root),
            lastThree: readLastThree(root),
            total: readTotal(root),
            cashInput: readCashInput(root),
            change: readChange(root),
        };
    }

    window.SpxCheckoutReader = { read, parseAmount, formatAmount };
})();

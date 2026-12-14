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
            // 標籤本身的 class 也可能含 form-item（例如 xx-form-item__label），從父層開始找，避免拿到標籤自己
            const up = label.parentElement;
            const item = (up && up.closest('[class*="form-item"]:not([class*="label"])')) || up;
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

    // 手機末三碼：SPX 的遮罩元件（舊版 Vue 的 sensitive-component、新版 React 的 index_sensitiveContainer__雜湊，
    // 後者只用「包含」比對，不寫死雜湊）；找不到時改找標籤為「手機／電話」的資訊欄。
    function readLastThree(root) {
        const sources = [...root.querySelectorAll('.sensitive-component, [class*="index_sensitiveContainer"]')];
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
    // 注意：在 SPX 收款視窗（chunk 5666）裡，cash-received／cash-change 是 Vue 的 key，不是 class，
    // 所以 .cash-received／.cash-change 在這個視窗一定找不到，實際上靠的是下面的標籤後備。這不是 bug。
    function readCashInput(root) {
        const item = root.querySelector('.cash-received') || findFieldByLabel(root, /實收|收取|收款金額|收到|顧客支付|客人付|cash received/i);
        let input = item && item.querySelector('input');
        if (!input) {
            // 標籤對不到時：在找零欄位所在的收款視窗裡，找唯一一個可以輸入的金額欄
            const change = changeItem(root);
            const anchor = change || [...root.querySelectorAll('.total-collection-content')].find(isVisible);
            const box = anchor && (anchor.closest('form, [role="dialog"], [class*="modal"], [class*="dialog"], [class*="drawer"]') || anchor.parentElement);
            if (box) {
                const editable = [...box.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')]
                    .filter(el => !el.disabled && !el.readOnly && !(change && change.contains(el)) && isVisible(el));
                if (editable.length === 1) input = editable[0];
            }
        }
        return input ? input.value.trim() : '';
    }

    function changeItem(root) {
        return root.querySelector('.cash-change') || findFieldByLabel(root, /找零|^\s*change\b/i);
    }

    // 找零：收款視窗的 cash-change 欄位。店員已輸入實收金額，或找零已經大於 0 時才回傳（避免還沒收錢就唸「找 0 元」）。
    function readChange(root) {
        const cash = readCashInput(root);
        const item = changeItem(root);
        if (item && isVisible(item)) {
            // SPX 的找零是 disabled 的 <input value>，textContent 是空的 → 先讀 input 的值
            const input = item.querySelector('input');
            const raw = input && input.value.trim() !== '' ? input.value : fieldValue(item);
            const n = parseAmount(raw);
            if (n !== null && n >= 0 && (cash !== '' || n > 0)) return n;
            return null;
        }
        // 沒有找零欄位：用實收減總金額自己算
        const paid = parseAmount(cash), total = readTotal(root);
        if (cash !== '' && paid !== null && total !== null && paid >= total) return paid - total;
        return null;
    }

    // 身分驗證狀態：SPX 在結帳頁寫成 class「id-verification--狀態」。
    // need-verify-id = 有非貨到付款（零元）包裹且沒有輸入驗證碼，要看證件。
    function readIdVerification(root) {
        const el = root.querySelector('[class*="id-verification--"]');
        if (!el) return null;
        const m = String(el.className).match(/id-verification--([a-z-]+)/);
        return m ? m[1] : null;
    }

    // 驗證狀態（新舊兩版）：回傳 'not-required'｜'verified'｜'need-verify-id'｜'unknown'。
    // 舊版 Vue：class「id-verification--狀態」；新版 React：class 含 identity…VerificationStatus（雜湊後綴不比對）。
    const NEW_VERIFICATION = [
        ['identityNeedVerifyIdVerificationStatus', 'need-verify-id'],
        ['identityVerifiedVerificationStatus', 'verified'],
        ['identityNotRequiredVerificationStatus', 'not-required'],
    ];
    function readVerification(root) {
        root = root || document;
        const old = readIdVerification(root);
        if (old) return ['not-required', 'verified', 'need-verify-id'].includes(old) ? old : 'unknown';
        for (const [needle, status] of NEW_VERIFICATION) {
            if (root.querySelector('[class*="' + needle + '"]')) return status;
        }
        return 'unknown';
    }

    // 報到號：舊版 .top-left .title、新版 class 含 index_title 的標題，只取「Queuing Number／報到」標籤後面的號碼。
    // 只有自助模式才會顯示，拿不到回傳 ''。
    const QUEUE_LABEL_RE = /(?:Queuing\s*Number|報到(?:號碼|號)?)\s*[:：]?\s*#?\s*([A-Za-z]?\d+)/i;
    function readQueueNumber(root) {
        root = root || document;
        const candidates = [...root.querySelectorAll('.top-left .title, [class*="index_title"]')];
        for (const el of candidates) {
            const m = text(el).match(QUEUE_LABEL_RE);
            if (m) return m[1];
        }
        return '';
    }

    // 刷件頁的應收總額（Total Collection）：舊版 .payment-info 第二格、新版 index_paymentInfoValue 第二格；
    // 都找不到時用收款視窗的大字金額。SPX 沒有金額時顯示「-」，視為 0。
    function amountOrDash(raw) {
        const t = String(raw || '').trim();
        if (/^[-－—–]+$/.test(t)) return 0;
        return parseAmount(t);
    }
    function readScanTotal(root) {
        root = root || document;
        const groups = [
            [...root.querySelectorAll('.payment-info .content')],
            [...root.querySelectorAll('[class*="index_paymentInfoValue"]')],
        ];
        for (const cells of groups) {
            if (cells.length >= 2) {
                const n = amountOrDash(text(cells[1]));
                if (n !== null) return n;
            }
        }
        return readTotal(root);
    }

    function read(root) {
        root = root || document;
        return {
            cabinets: readCabinets(root),
            lastThree: readLastThree(root),
            total: readTotal(root),
            cashInput: readCashInput(root),
            change: readChange(root),
            idVerification: readIdVerification(root),
        };
    }

    // ---- 每列包裹：物流單號、櫃位、包裹照片（給外觀播報用） ----
    const ROW_SELECTOR = 'tr, .ssc-table-row, [class*="table-row"]';
    const CELL_SELECTOR = 'td, .td-content, [class*="table-cell"]';
    const TRACKING_RE = /\b(?:SPX)?TW[0-9A-Z]{8,20}\b/;
    const TRACKING_FALLBACK_RE = /\b[A-Z]{2}[0-9A-Z]{9,20}\b/;
    const MIN_PHOTO_PX = 40;

    function rowCells(row) {
        const cells = [...row.querySelectorAll(CELL_SELECTOR)];
        return cells.length ? cells : [row];
    }

    // 後備格式要求至少 4 個數字，避免把一般英文大寫字誤認成單號。
    function findTracking(cells) {
        for (const cell of cells) {
            const m = text(cell).match(TRACKING_RE);
            if (m) return m[0];
        }
        for (const cell of cells) {
            const m = text(cell).match(TRACKING_FALLBACK_RE);
            if (m && (m[0].match(/\d/g) || []).length >= 4) return m[0];
        }
        return '';
    }

    function findCabinet(cells) {
        for (const cell of cells) {
            const t = text(cell);
            if (CABINET_RE.test(t)) return t;
        }
        return '';
    }

    // 只取真的包裹照片：略過 svg、小的 data: 佔位圖、檔名看起來是預設圖／載入中的圖。
    const PLACEHOLDER_RE = /placeholder|default|fallback|loading|no[-_]?(?:photo|image|img|pic)|empty|blank|broken|error/i;

    function usableSrc(raw, base) {
        raw = String(raw || '').trim();
        if (!raw) return '';
        if (/^data:/i.test(raw)) {
            return /^data:image\/(?:jpe?g|png|webp)/i.test(raw) && raw.length > 2000 ? raw : '';
        }
        try {
            const url = new URL(raw, base || undefined);
            if (!/^(?:https?|blob):$/.test(url.protocol)) return '';
            if (url.protocol !== 'blob:') {
                if (/\.(?:svg|gif)$/i.test(url.pathname)) return '';
                if (PLACEHOLDER_RE.test(url.pathname)) return '';
            }
            return url.href;
        } catch (e) {
            return '';
        }
    }

    // 已載入完成的圖：natural 尺寸要夠大（壞圖 natural 為 0）。
    // 延遲載入（src 是佔位圖、data-src 是真網址）：顯示尺寸夠大才用 data-src。
    // 還在載入中的圖先不用，下一輪輪詢再看。
    function photoSrc(img) {
        const base = img.ownerDocument && img.ownerDocument.baseURI;
        const nw = img.naturalWidth || 0;
        const nh = img.naturalHeight || 0;
        const src = usableSrc(img.currentSrc, base) || usableSrc(img.getAttribute('src'), base);
        if (src) {
            if (img.complete === false) return '';
            return nw >= MIN_PHOTO_PX && nh >= MIN_PHOTO_PX ? src : '';
        }
        const lazy = usableSrc(img.getAttribute('data-src'), base);
        if (!lazy) return '';
        const r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
        return r && r.width >= MIN_PHOTO_PX && r.height >= MIN_PHOTO_PX ? lazy : '';
    }

    // 「包裹照片」欄：用表頭文字找欄位順序，只看該欄的圖，避免抓到商品縮圖或狀態圖示。
    const PHOTO_HEADER_RE = /包裹照片|parcel\s*photo/i;
    const HEADER_CELL_SELECTOR = 'th, [class*="header-cell"], [class*="table-header"]';

    function isCell(el) {
        if (!el || !el.tagName) return false;
        if (el.tagName === 'TD' || el.tagName === 'TH') return true;
        return /table-cell|header-cell/.test(String(el.className || ''));
    }

    function directCells(el) {
        return [...(el.children || [])].filter(isCell);
    }

    // 從列往上找最近一個含「包裹照片」表頭的容器，回傳該欄的順序；找不到回傳 -1。
    function photoColumnIndex(row) {
        for (let node = row.parentNode; node && node.querySelectorAll; node = node.parentNode) {
            for (const header of node.querySelectorAll(HEADER_CELL_SELECTOR)) {
                if (!isCell(header) || !PHOTO_HEADER_RE.test(text(header))) continue;
                const index = directCells(header.parentNode).indexOf(header);
                if (index >= 0) return index;
            }
        }
        return -1;
    }

    function findPhoto(row) {
        const index = photoColumnIndex(row);
        if (index < 0) return '';
        const cell = directCells(row)[index];
        if (!cell) return '';
        for (const img of cell.querySelectorAll('img')) {
            const src = photoSrc(img);
            if (src) return src;
        }
        return '';
    }

    // ---- 蝦皮特選（SCS）包裹：畫面上已顯示的商品名稱（只讀畫面文字，不點「顯示」、不呼叫 API） ----
    const ITEM_HEADER_RE = /商品|品名|內容物|item|product|sku/i;
    const SCS_RE = /蝦皮特選|特選|\bSCS\b/i;

    function columnIndex(row, re) {
        for (let node = row.parentNode; node && node.querySelectorAll; node = node.parentNode) {
            for (const header of node.querySelectorAll(HEADER_CELL_SELECTOR)) {
                if (!isCell(header) || !re.test(text(header))) continue;
                const index = directCells(header.parentNode).indexOf(header);
                if (index >= 0) return index;
            }
        }
        return -1;
    }

    // 回傳 Map(物流單號 → 商品名稱)，只含列上看得出是蝦皮特選、且商品欄有文字（不是遮罩）的包裹。
    function readScsItems(root) {
        root = root || document;
        const out = new Map();
        for (const row of root.querySelectorAll(ROW_SELECTOR)) {
            const cells = rowCells(row);
            const tracking = findTracking(cells);
            if (!tracking || out.has(tracking) || !SCS_RE.test(text(row))) continue;
            const index = columnIndex(row, ITEM_HEADER_RE);
            const cell = index >= 0 ? directCells(row)[index] : null;
            const item = cell ? text(cell) : '';
            // 遮罩（***）或空白就不送
            if (item && !/^[*＊•·\s-]+$/.test(item)) out.set(tracking, item.slice(0, 80));
        }
        return out;
    }

    // 回傳 [{trackingNo, cabinet, photoUrl}]。外層容器若也符合列的選擇器，
    // 只要它裡面還有其他帶單號的列就略過，避免整張表被當成一列。同一單號只留一筆（欄位互補）。
    function readParcels(root) {
        root = root || document;
        const rows = [...root.querySelectorAll(ROW_SELECTOR)];
        const tracking = new Map();
        rows.forEach(row => tracking.set(row, findTracking(rowCells(row))));
        const withTracking = rows.filter(row => tracking.get(row));

        const byTracking = new Map();
        withTracking.forEach(row => {
            if (withTracking.some(other => other !== row && row.contains(other))) return;
            const cells = rowCells(row);
            const trackingNo = tracking.get(row);
            const cabinet = findCabinet(cells);
            const photoUrl = findPhoto(row);
            const prev = byTracking.get(trackingNo);
            if (prev) {
                if (!prev.cabinet) prev.cabinet = cabinet;
                if (!prev.photoUrl) prev.photoUrl = photoUrl;
            } else {
                byTracking.set(trackingNo, { trackingNo, cabinet, photoUrl });
            }
        });
        return [...byTracking.values()];
    }

    // 每個櫃位有幾件包裹：以物流單號去重（同一件包裹出現在多列只算一次）。
    // 讀不到物流單號時，改數有幾列的櫃位欄是這個櫃位。
    function countByCabinet(root) {
        root = root || document;
        const counts = {};
        const parcels = readParcels(root).filter(p => p.cabinet);
        if (parcels.length > 0) {
            parcels.forEach(p => { counts[p.cabinet] = (counts[p.cabinet] || 0) + 1; });
            return counts;
        }
        const rows = [...root.querySelectorAll(ROW_SELECTOR)]
            .filter((row, _, all) => !all.some(other => other !== row && row.contains(other)));
        rows.forEach(row => {
            const cabinet = findCabinet(rowCells(row));
            if (cabinet) counts[cabinet] = (counts[cabinet] || 0) + 1;
        });
        return counts;
    }

    // read() 的輸出欄位維持不變（content.js 依賴）；新的讀取函式另外匯出。
    window.SpxCheckoutReader = {
        read, readParcels, readScsItems, countByCabinet, parseAmount, formatAmount,
        readLastThree, readIdVerification, readVerification, readQueueNumber, readScanTotal, findFieldByLabel,
    };
})();

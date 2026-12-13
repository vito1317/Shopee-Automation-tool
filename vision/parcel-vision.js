// parcel-vision.js — 包裹外觀辨識（本機端，無外部依賴）
// 顏色：傳統影像處理（CIELAB + 背景模型 + k-means）
// 包裝：MobileNetV2 int8 ONNX，經 onnxruntime-web（由呼叫端傳入 ort）在本機推論
// 照片不會送到任何第三方服務。

export const VERSION = '1.0.0';

// ---------------------------------------------------------------------------
// 色彩轉換
// ---------------------------------------------------------------------------

const SRGB_TO_LINEAR = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    t[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return t;
})();

// D65 白點
const XN = 0.95047;
const YN = 1.0;
const ZN = 1.08883;
const EPS = 216 / 24389;
const KAPPA = 24389 / 27;

function labF(t) {
  return t > EPS ? Math.cbrt(t) : (KAPPA * t + 16) / 116;
}

/** sRGB (0-255) -> CIELAB D65，回傳 [L, a, b] */
export function srgbToLab(r, g, b) {
  const rl = SRGB_TO_LINEAR[clampByte(r)];
  const gl = SRGB_TO_LINEAR[clampByte(g)];
  const bl = SRGB_TO_LINEAR[clampByte(b)];
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / XN;
  const y = (0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl) / YN;
  const z = (0.0193339 * rl + 0.119192 * gl + 0.9503041 * bl) / ZN;
  const fx = labF(x);
  const fy = labF(y);
  const fz = labF(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIELAB D65 -> sRGB (0-255，已截斷) */
export function labToSrgb(lab) {
  const [L, a, b] = lab;
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (f) => (f * f * f > EPS ? f * f * f : (116 * f - 16) / KAPPA);
  const x = inv(fx) * XN;
  const y = (L > KAPPA * EPS ? fy * fy * fy : L / KAPPA) * YN;
  const z = inv(fz) * ZN;
  const rl = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const gl = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const bl = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  const enc = (c) => {
    const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(c, 0), 1 / 2.4) - 0.055;
    return clampByte(Math.round(v * 255));
  };
  return [enc(rl), enc(gl), enc(bl)];
}

export function labToHex(lab) {
  return '#' + labToSrgb(lab).map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** ΔE76（Lab 歐氏距離） */
export function deltaE(lab1, lab2) {
  const dl = lab1[0] - lab2[0];
  const da = lab1[1] - lab2[1];
  const db = lab1[2] - lab2[2];
  return Math.sqrt(dl * dl + da * da + db * db);
}

/** Lab -> LCh，h 為 0-360 度 */
export function labToLch(lab) {
  const C = Math.hypot(lab[1], lab[2]);
  let h = (Math.atan2(lab[2], lab[1]) * 180) / Math.PI;
  if (h < 0) h += 360;
  return [lab[0], C, h];
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

// ---------------------------------------------------------------------------
// 顏色命名（繁體中文）
// ---------------------------------------------------------------------------

/**
 * Lab -> 中文顏色名稱（字串）。
 * 黑/白/灰、牛皮紙色/咖啡色、紅橘黃綠藍綠藍紫、粉紅；深/淺前綴最多一個。
 */
export function colorName(lab) {
  const [L, C, h] = labToLch(lab);

  // 極暗：黑色（高彩度的深色如深藍仍保留色相）
  if (L < 22 && (C < 25 || L < 10)) return '黑色';

  // 無彩色（高亮度時容許些微偏色，例如米白）
  if (C < 10 || (C < 14 && L > 80)) {
    if (L > 82) return '白色';
    if (L > 60) return '淺灰色';
    if (L > 35) return '灰色';
    return '深灰色';
  }

  // 棕色系：牛皮紙 / 咖啡（米色、淺牛皮紙也歸牛皮紙色）
  if (h >= 30 && h <= 88 && C >= 12 && C <= 50 && L >= 30 && L <= 84) {
    return L >= 50 ? '牛皮紙色' : '咖啡色';
  }

  // 粉紅：偏紅或洋紅色相、亮且不太飽和；或亮的桃紅
  const pinkHue = h >= 330 || h < 25;
  if (pinkHue && ((L > 65 && C < 45) || (L > 55 && (h >= 340 || h < 15)))) {
    return '粉紅色';
  }

  let base;
  if (h >= 345 || h < 50) base = '紅';
  else if (h < 85) base = '橘';
  else if (h < 110) base = '黃';
  else if (h < 165) base = '綠';
  else if (h < 225) base = '藍綠';
  else if (h < 312) base = '藍';
  else base = '紫';

  let prefix = '';
  if (L < 35) prefix = '深';
  else if (L > 78 && C < 60) prefix = '淺';
  return prefix + base + '色';
}

// ---------------------------------------------------------------------------
// 決定性 k-means（kmeans++ 初始化，固定種子）
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toFlat(points, dim) {
  if (ArrayBuffer.isView(points)) return points;
  const out = new Float64Array(points.length * dim);
  for (let i = 0; i < points.length; i++) {
    for (let d = 0; d < dim; d++) out[i * dim + d] = points[i][d];
  }
  return out;
}

/**
 * 決定性 k-means。
 * points：扁平 TypedArray（長度 n*dim）或 number[][]。
 * 回傳 { centers: number[][], counts: number[], assignments: Int32Array, iterations }，
 * 依 counts 由大到小排序；同樣輸入永遠得到同樣結果。
 */
export function kmeans(points, k, { dim = 3, maxIter = 30, seed = 1 } = {}) {
  const flat = toFlat(points, dim);
  const n = Math.floor(flat.length / dim);
  if (n === 0 || k <= 0) {
    return { centers: [], counts: [], assignments: new Int32Array(0), iterations: 0 };
  }
  const rand = mulberry32(seed);
  const centers = [];
  const pick = (i) => Array.from(flat.subarray(i * dim, i * dim + dim));

  // kmeans++ 初始化
  centers.push(pick(Math.floor(rand() * n)));
  const d2 = new Float64Array(n);
  for (let i = 0; i < n; i++) d2[i] = sqDist(flat, i, centers[0], dim);
  while (centers.length < Math.min(k, n)) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += d2[i];
    if (sum <= 1e-12) break; // 其餘點都與現有中心重合
    let r = rand() * sum;
    let idx = n - 1;
    for (let i = 0; i < n; i++) {
      r -= d2[i];
      if (r <= 0) {
        idx = i;
        break;
      }
    }
    const c = pick(idx);
    centers.push(c);
    for (let i = 0; i < n; i++) {
      const dd = sqDist(flat, i, c, dim);
      if (dd < d2[i]) d2[i] = dd;
    }
  }

  const kk = centers.length;
  const assign = new Int32Array(n).fill(-1);
  const sums = new Float64Array(kk * dim);
  const counts = new Int32Array(kk);
  let iter = 0;
  for (; iter < maxIter; iter++) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < kk; c++) {
        const dd = sqDist(flat, i, centers[c], dim);
        if (dd < bestD) {
          bestD = dd;
          best = c;
        }
      }
      if (assign[i] !== best) {
        assign[i] = best;
        changed++;
      }
    }
    sums.fill(0);
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const c = assign[i];
      counts[c]++;
      for (let d = 0; d < dim; d++) sums[c * dim + d] += flat[i * dim + d];
    }
    for (let c = 0; c < kk; c++) {
      if (counts[c] === 0) continue; // 空群保留舊中心
      for (let d = 0; d < dim; d++) centers[c][d] = sums[c * dim + d] / counts[c];
    }
    if (changed === 0) break;
  }

  // 依數量排序（同數量時依原順序，保持決定性），移除空群
  const order = [];
  for (let c = 0; c < kk; c++) if (counts[c] > 0) order.push(c);
  order.sort((x, y) => counts[y] - counts[x] || x - y);
  const remap = new Int32Array(kk).fill(-1);
  order.forEach((c, i) => (remap[c] = i));
  const outAssign = new Int32Array(n);
  for (let i = 0; i < n; i++) outAssign[i] = remap[assign[i]];
  return {
    centers: order.map((c) => centers[c].slice()),
    counts: order.map((c) => counts[c]),
    assignments: outAssign,
    iterations: iter + 1,
  };
}

function sqDist(flat, i, c, dim) {
  let s = 0;
  const o = i * dim;
  for (let d = 0; d < dim; d++) {
    const v = flat[o + d] - c[d];
    s += v * v;
  }
  return s;
}

// ---------------------------------------------------------------------------
// 影像工具（純 JS）
// ---------------------------------------------------------------------------

function isImageDataLike(x) {
  return (
    x != null &&
    typeof x === 'object' &&
    Number.isFinite(x.width) &&
    Number.isFinite(x.height) &&
    x.data != null &&
    typeof x.data.length === 'number' &&
    x.data.length >= x.width * x.height * 4
  );
}

/** 區塊平均縮圖（alpha 加權），最長邊 <= maxSide；已夠小則原樣回傳 */
export function downscaleImageData(img, maxSide) {
  const { width: W, height: H, data } = img;
  const longest = Math.max(W, H);
  if (!maxSide || longest <= maxSide) return img;
  const s = maxSide / longest;
  const w = Math.max(1, Math.round(W * s));
  const h = Math.max(1, Math.round(H * s));
  const out = new Uint8ClampedArray(w * h * 4);
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * H) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * H) / h));
    for (let tx = 0; tx < w; tx++) {
      const x0 = Math.floor((tx * W) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * W) / w));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * W + x0) * 4;
        for (let x = x0; x < x1; x++, p += 4) {
          const a = data[p + 3];
          sr += data[p] * a;
          sg += data[p + 1] * a;
          sb += data[p + 2] * a;
          sa += a;
          cnt++;
        }
      }
      const o = (ty * w + tx) * 4;
      if (sa > 0) {
        out[o] = sr / sa;
        out[o + 1] = sg / sa;
        out[o + 2] = sb / sa;
      }
      out[o + 3] = sa / cnt;
    }
  }
  return { width: w, height: h, data: out };
}

// ---------------------------------------------------------------------------
// 主色分析
// ---------------------------------------------------------------------------

export const COLOR_DEFAULTS = Object.freeze({
  maxSide: 120,
  borderFrac: 0.1, // 外圈 10% 視為背景取樣
  centerFrac: 0.75, // 中央 75% 找前景
  fallbackFrac: 0.5, // 前景太少時改用中央 50%
  bgDeltaE: 18, // 與背景中心 ΔE 大於此值才算前景
  minFgFrac: 0.12,
  minBgClusterShare: 0.08, // 外圈中佔比太小的群（例如包裹角落）不當背景
  kBg: 3,
  kFg: 4,
  secondaryMinShare: 0.25,
  alphaMin: 128,
  seed: 20240613,
});

function roundLab(lab) {
  return lab.map((v) => Math.round(v * 10) / 10);
}

/**
 * 主色分析。
 * 回傳 { primary, secondary, foregroundShare, fallback, clusters }
 * primary / secondary：{ name, hex, lab:[L,a,b], share }（share 為佔前景比例）；
 * 無有效像素時 primary 為 null。
 */
export function dominantColors(imageData, options = {}) {
  if (!isImageDataLike(imageData)) throw new TypeError('dominantColors: 需要 {width,height,data} 影像');
  const o = { ...COLOR_DEFAULTS, ...options };
  const img = downscaleImageData(imageData, o.maxSide);
  const { width: w, height: h, data } = img;
  const n = w * h;

  const lab = new Float32Array(n * 3);
  const valid = new Uint8Array(n);
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    if (data[p + 3] < o.alphaMin) continue;
    const L = srgbToLab(data[p], data[p + 1], data[p + 2]);
    lab[i * 3] = L[0];
    lab[i * 3 + 1] = L[1];
    lab[i * 3 + 2] = L[2];
    valid[i] = 1;
    validCount++;
  }
  const empty = { primary: null, secondary: null, foregroundShare: 0, fallback: false, clusters: [] };
  if (validCount === 0) return empty;

  // 背景模型：外圈像素
  const bx = Math.max(1, Math.round(w * o.borderFrac));
  const by = Math.max(1, Math.round(h * o.borderFrac));
  const border = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= bx && x < w - bx && y >= by && y < h - by) continue;
      const i = y * w + x;
      if (valid[i]) border.push(i);
    }
  }
  let bgCenters = [];
  if (border.length) {
    const pts = gather(lab, border);
    const km = kmeans(pts, o.kBg, { seed: o.seed });
    bgCenters = km.centers.filter((_, c) => km.counts[c] / border.length >= o.minBgClusterShare);
  }

  // 中央區域前景
  const region = (frac) => {
    const mx = (w * (1 - frac)) / 2;
    const my = (h * (1 - frac)) / 2;
    let x0 = Math.floor(mx);
    let x1 = Math.ceil(w - mx);
    let y0 = Math.floor(my);
    let y1 = Math.ceil(h - my);
    if (x1 <= x0) [x0, x1] = [0, w];
    if (y1 <= y0) [y0, y1] = [0, h];
    return { x0, x1, y0, y1 };
  };
  const c75 = region(o.centerFrac);
  const fg = [];
  let centralValid = 0;
  const bgThr2 = o.bgDeltaE * o.bgDeltaE;
  for (let y = c75.y0; y < c75.y1; y++) {
    for (let x = c75.x0; x < c75.x1; x++) {
      const i = y * w + x;
      if (!valid[i]) continue;
      centralValid++;
      let minD = Infinity;
      for (const c of bgCenters) {
        const dl = lab[i * 3] - c[0];
        const da = lab[i * 3 + 1] - c[1];
        const db = lab[i * 3 + 2] - c[2];
        const d = dl * dl + da * da + db * db;
        if (d < minD) minD = d;
      }
      if (minD > bgThr2) fg.push(i);
    }
  }
  const foregroundShare = centralValid ? fg.length / centralValid : 0;

  let fgIdx = fg;
  let fallback = false;
  if (centralValid === 0 || foregroundShare < o.minFgFrac) {
    fallback = true;
    const c50 = region(o.fallbackFrac);
    fgIdx = [];
    for (let y = c50.y0; y < c50.y1; y++) {
      for (let x = c50.x0; x < c50.x1; x++) {
        const i = y * w + x;
        if (valid[i]) fgIdx.push(i);
      }
    }
    if (!fgIdx.length) {
      for (let i = 0; i < n; i++) if (valid[i]) fgIdx.push(i);
    }
  }

  const km = kmeans(gather(lab, fgIdx), o.kFg, { seed: o.seed + 1 });
  const total = fgIdx.length;
  const clusters = km.centers.map((c, j) => ({
    name: colorName(c),
    hex: labToHex(c),
    lab: roundLab(c),
    share: km.counts[j] / total,
  }));

  // 同名群合併：主色 = 佔比最大的顏色名稱，代表色取該名稱中最大的群
  const groups = [];
  const byName = new Map();
  for (const c of clusters) {
    let g = byName.get(c.name);
    if (!g) {
      g = { name: c.name, hex: c.hex, lab: c.lab, share: 0 };
      byName.set(c.name, g);
      groups.push(g);
    }
    g.share += c.share;
  }
  groups.sort((a, b) => b.share - a.share);
  for (const g of groups) g.share = Math.round(g.share * 1000) / 1000;

  const primary = groups[0] || null;
  const secondary = groups[1] && groups[1].share >= o.secondaryMinShare ? groups[1] : null;
  return {
    primary,
    secondary,
    foregroundShare: Math.round(foregroundShare * 1000) / 1000,
    fallback,
    clusters,
  };
}

function gather(lab, idx) {
  const out = new Float32Array(idx.length * 3);
  for (let j = 0; j < idx.length; j++) {
    const i = idx[j] * 3;
    out[j * 3] = lab[i];
    out[j * 3 + 1] = lab[i + 1];
    out[j * 3 + 2] = lab[i + 2];
  }
  return out;
}

// ---------------------------------------------------------------------------
// 包裝分類（MobileNetV2 / ImageNet）
// ---------------------------------------------------------------------------

export const PACKAGING_GROUPS = Object.freeze({
  紙箱: Object.freeze([478, 519, 709]), // carton, crate, pencil box
  塑膠袋: Object.freeze([728, 692, 636, 414, 748, 790, 700, 999]), // plastic bag, packet, mailbag, backpack, purse, shopping basket, paper towel, toilet tissue
  信封袋: Object.freeze([549, 446, 921, 917]), // envelope, binder, book jacket, comic book
});

export const PACKAGING_MIN_PROB = 0.15;
export const INPUT_SIZE = 224;
const RESIZE_SHORT = 256;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/** 數值穩定的 softmax，回傳 Float32Array */
export function softmax(logits) {
  const n = logits.length;
  let max = -Infinity;
  for (let i = 0; i < n; i++) if (logits[i] > max) max = logits[i];
  const out = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const e = Math.exp(logits[i] - max);
    out[i] = e;
    sum += e;
  }
  for (let i = 0; i < n; i++) out[i] /= sum;
  return out;
}

/** 把 1000 類機率加總成包裝群組；回傳 { label, score, groups } */
export function groupPackaging(probs, minProb = PACKAGING_MIN_PROB) {
  const groups = {};
  let label = null;
  let score = 0;
  for (const [name, idx] of Object.entries(PACKAGING_GROUPS)) {
    let s = 0;
    for (const i of idx) s += probs[i] || 0;
    groups[name] = s;
    if (s > score) {
      score = s;
      label = name;
    }
  }
  if (score < minProb) label = null;
  return { label, score, groups };
}

/** 前 k 名 [{index, prob}]，機率由大到小 */
export function topK(probs, k = 5) {
  const idx = [];
  for (let i = 0; i < probs.length; i++) {
    if (idx.length < k) {
      idx.push(i);
      idx.sort((a, b) => probs[b] - probs[a]);
    } else if (probs[i] > probs[idx[k - 1]]) {
      idx[k - 1] = i;
      idx.sort((a, b) => probs[b] - probs[a]);
    }
  }
  return idx.map((i) => ({ index: i, prob: probs[i] }));
}

/**
 * 前處理：短邊縮放到 256（雙線性）→ 中央裁切 224 → RGB 正規化 → NCHW Float32Array(3*224*224)。
 * 透明像素先合成在白底上。
 */
export function preprocessToTensorData(imageData, size = INPUT_SIZE, resizeShort = RESIZE_SHORT) {
  if (!isImageDataLike(imageData)) throw new TypeError('preprocessToTensorData: 需要 {width,height,data} 影像');
  const { width: W, height: H, data } = imageData;
  const scale = resizeShort / Math.min(W, H);
  const RW = Math.max(size, Math.round(W * scale));
  const RH = Math.max(size, Math.round(H * scale));
  const offX = Math.floor((RW - size) / 2);
  const offY = Math.floor((RH - size) / 2);
  const sx = W / RW;
  const sy = H / RH;
  const plane = size * size;
  const out = new Float32Array(3 * plane);

  const px = (x, y, ch) => {
    const p = (y * W + x) * 4;
    const a = data[p + 3] / 255;
    return data[p + ch] * a + 255 * (1 - a);
  };

  for (let oy = 0; oy < size; oy++) {
    let fy = (oy + offY + 0.5) * sy - 0.5;
    if (fy < 0) fy = 0;
    if (fy > H - 1) fy = H - 1;
    const y0 = Math.floor(fy);
    const y1 = Math.min(H - 1, y0 + 1);
    const wy = fy - y0;
    for (let ox = 0; ox < size; ox++) {
      let fx = (ox + offX + 0.5) * sx - 0.5;
      if (fx < 0) fx = 0;
      if (fx > W - 1) fx = W - 1;
      const x0 = Math.floor(fx);
      const x1 = Math.min(W - 1, x0 + 1);
      const wx = fx - x0;
      const o = oy * size + ox;
      for (let ch = 0; ch < 3; ch++) {
        const top = px(x0, y0, ch) * (1 - wx) + px(x1, y0, ch) * wx;
        const bot = px(x0, y1, ch) * (1 - wx) + px(x1, y1, ch) * wx;
        const v = (top * (1 - wy) + bot * wy) / 255;
        out[ch * plane + o] = (v - MEAN[ch]) / STD[ch];
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// TTS 短語
// ---------------------------------------------------------------------------

export const MAX_PHRASE_CHARS = 12;

function nameOf(c) {
  if (!c) return '';
  return typeof c === 'string' ? c : c.name || '';
}

/**
 * 組出 TTS 用的外觀描述：
 *  黑色 + 塑膠袋 → 黑色塑膠袋；牛皮紙色 + 紙箱 → 牛皮紙箱；未知包裝 → 黑色包裹；
 *  副色佔比 >= 0.35 → 白底藍色塑膠袋。顏色與包裝都未知時回傳空字串。
 */
export function buildPhrase(primary, secondary, packagingLabel, { secondaryMinShare = 0.35 } = {}) {
  const p = nameOf(primary);
  const pkg = packagingLabel || '';
  if (!p) return pkg;
  const noun = pkg || '包裹';

  const single = p === '牛皮紙色' && noun === '紙箱' ? '牛皮紙箱' : p + noun;

  const s = nameOf(secondary);
  const sShare = secondary && typeof secondary === 'object' ? Number(secondary.share) : NaN;
  if (s && s !== p && sShare >= secondaryMinShare) {
    const base = p.endsWith('色') ? p.slice(0, -1) : p;
    const two = base + '底' + s + noun;
    if ([...two].length <= MAX_PHRASE_CHARS) return two;
  }
  return single;
}

// ---------------------------------------------------------------------------
// 瀏覽器影像來源 → ImageData（Node 中可安全 import）
// ---------------------------------------------------------------------------

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  if (typeof document !== 'undefined' && document.createElement) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  throw new Error('imageDataFromSource: 此環境沒有 OffscreenCanvas 或 document');
}

async function blobToDrawable(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      return { src: await createImageBitmap(blob, { imageOrientation: 'from-image' }), close: true };
    } catch (_) {
      return { src: await createImageBitmap(blob), close: true };
    }
  }
  if (typeof Image !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      if (img.decode) await img.decode();
      else await new Promise((res, rej) => ((img.onload = res), (img.onerror = rej)));
      return { src: img, close: false };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  throw new Error('imageDataFromSource: 此環境無法解碼 Blob');
}

/**
 * ImageBitmap | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas | HTMLVideoElement | Blob | ImageData
 * → ImageData（最長邊 <= maxSide）。
 * 跨網域且未授權 CORS 的圖片會讓 canvas 被污染，此時丟出 err.code === 'TAINTED'。
 */
export async function imageDataFromSource(source, maxSide = 512) {
  if (source == null) throw new TypeError('imageDataFromSource: source 為空');
  if (isImageDataLike(source)) return maxSide ? downscaleImageData(source, maxSide) : source;

  let src = source;
  let closeAfter = false;
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    const d = await blobToDrawable(source);
    src = d.src;
    closeAfter = d.close;
  } else if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
    if (!source.complete || !source.naturalWidth) {
      if (source.decode) await source.decode();
      else await new Promise((res, rej) => ((source.onload = res), (source.onerror = rej)));
    }
  }

  try {
    const w = src.naturalWidth || src.videoWidth || src.width;
    const h = src.naturalHeight || src.videoHeight || src.height;
    if (!w || !h) throw new Error('imageDataFromSource: 影像尺寸為 0');
    const s = maxSide ? Math.min(1, maxSide / Math.max(w, h)) : 1;
    const tw = Math.max(1, Math.round(w * s));
    const th = Math.max(1, Math.round(h * s));
    const canvas = makeCanvas(tw, th);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('imageDataFromSource: 無法取得 2D context');
    ctx.drawImage(src, 0, 0, tw, th);
    try {
      return ctx.getImageData(0, 0, tw, th);
    } catch (e) {
      const err = new Error('imageDataFromSource: canvas 被跨網域圖片污染，無法讀取像素');
      err.code = 'TAINTED';
      err.cause = e;
      throw err;
    }
  } finally {
    if (closeAfter && src && typeof src.close === 'function') src.close();
  }
}

// ---------------------------------------------------------------------------
// 分析器（延遲載入模型，只建立一次 session）
// ---------------------------------------------------------------------------

function now() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

/**
 * createAnalyzer({ ort, modelUrl, executionProviders = ['wasm'], sessionOptions, minPackagingProb, colorOptions, maxSide })
 *  ort：onnxruntime-web 模組（呼叫端自行 import 並設定 env.wasm.wasmPaths / numThreads）
 *  modelUrl：模型網址字串，或 ArrayBuffer / Uint8Array（也可用 model 參數）
 */
export function createAnalyzer({
  ort,
  modelUrl,
  model,
  executionProviders = ['wasm'],
  sessionOptions = {},
  minPackagingProb = PACKAGING_MIN_PROB,
  colorOptions = {},
  maxSide = 512,
} = {}) {
  if (!ort || !ort.InferenceSession || !ort.Tensor) throw new TypeError('createAnalyzer: 需要傳入 ort（onnxruntime-web）');
  const modelSource = model ?? modelUrl;
  if (modelSource == null) throw new TypeError('createAnalyzer: 需要 modelUrl');

  let sessionPromise = null;
  function getSession() {
    if (!sessionPromise) {
      const src = modelSource instanceof ArrayBuffer ? new Uint8Array(modelSource) : modelSource;
      sessionPromise = ort.InferenceSession.create(src, {
        executionProviders,
        graphOptimizationLevel: 'all',
        ...sessionOptions,
      }).catch((e) => {
        sessionPromise = null; // 失敗後允許重試
        throw e;
      });
    }
    return sessionPromise;
  }

  async function classifyPackaging(imageData) {
    const session = await getSession();
    const t0 = now();
    const input = preprocessToTensorData(imageData);
    const tensor = new ort.Tensor('float32', input, [1, 3, INPUT_SIZE, INPUT_SIZE]);
    const inName = session.inputNames[0];
    const outName = session.outputNames[0];
    const result = await session.run({ [inName]: tensor });
    const logits = result[outName].data;
    const probs = softmax(logits);
    const g = groupPackaging(probs, minPackagingProb);
    const ms = now() - t0;
    if (typeof tensor.dispose === 'function') tensor.dispose();
    return { label: g.label, score: g.score, top5: topK(probs, 5), groups: g.groups, probs, ms };
  }

  async function analyze(source) {
    const t0 = now();
    const img = await imageDataFromSource(source, maxSide);
    const colors = dominantColors(img, colorOptions);
    let packaging;
    try {
      const { probs, ...rest } = await classifyPackaging(img); // 不回傳 1000 類機率，方便序列化
      packaging = rest;
    } catch (e) {
      packaging = { label: null, score: 0, top5: [], groups: {}, error: String((e && e.message) || e) };
    }
    const phrase = buildPhrase(colors.primary, colors.secondary, packaging.label);
    return {
      color: colors.primary,
      secondary: colors.secondary,
      packaging,
      phrase,
      ms: now() - t0,
      fallback: colors.fallback,
      foregroundShare: colors.foregroundShare,
    };
  }

  return {
    load: getSession,
    classifyPackaging,
    analyze,
  };
}

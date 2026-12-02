const setupCard = document.getElementById("setup-card");
const setupForm = document.getElementById("setup-form");
const checkerCard = document.getElementById("checker-card");
const form = document.getElementById("check-form");
const savedIdBar = document.getElementById("saved-id-bar");
const savedIdValue = document.getElementById("saved-id-value");
const changeIdBtn = document.getElementById("change-id-btn");
const idInput = document.getElementById("user-id");
const idError = document.getElementById("id-error");
const photoInput = document.getElementById("photo-input");
const photoError = document.getElementById("photo-error");
const dropzone = document.getElementById("dropzone");
const fileNameEl = document.getElementById("file-name");
const enhanceToggle = document.getElementById("enhance-toggle");
const previewWrap = document.getElementById("preview-wrap");
const previewImg = document.getElementById("preview-img");
const previewMeta = document.getElementById("preview-meta");
const clearPhotoBtn = document.getElementById("clear-photo");
const submitBtn = document.getElementById("submit-btn");
const statusText = document.getElementById("status-text");
const resultSection = document.getElementById("result-section");

let selectedFile = null;
let previewObjectUrl = null;
let idTouched = false;
let ocrWorkersPromise = null;
let cachedPreprocess = null; // { file, enhance, canvas, ctx, width, height }
let cachedBoardScan = null; // { file, enhance, promise }

function ordinal(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return String(n);
  const mod100 = num % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${num}th`;
  switch (num % 10) {
    case 1:
      return `${num}st`;
    case 2:
      return `${num}nd`;
    case 3:
      return `${num}rd`;
    default:
      return `${num}th`;
  }
}

function setStatus(msg) {
  if (!msg) {
    statusText.hidden = true;
    statusText.textContent = "";
    return;
  }
  statusText.hidden = false;
  statusText.textContent = msg;
}

function setFieldError(input, errorEl, message) {
  if (message) {
    input.setAttribute("aria-invalid", "true");
    errorEl.textContent = message;
    errorEl.hidden = false;
  } else {
    input.removeAttribute("aria-invalid");
    errorEl.textContent = "";
    errorEl.hidden = true;
  }
}

function validateId() {
  const val = idInput.value.trim();
  if (!val) {
    setFieldError(idInput, idError, "Please enter your numeric ID.");
    return false;
  }
  if (!/^\d{2,8}$/.test(val)) {
    setFieldError(idInput, idError, "ID must be 2 to 8 digits (numbers only).");
    return false;
  }
  setFieldError(idInput, idError, "");
  return true;
}

function validatePhoto() {
  if (!selectedFile) {
    setFieldError(photoInput, photoError, "Please select or drop a photo first.");
    return false;
  }
  if (!selectedFile.type.startsWith("image/")) {
    setFieldError(photoInput, photoError, "File must be an image (JPG, PNG, or WebP).");
    return false;
  }
  setFieldError(photoInput, photoError, "");
  return true;
}

/**
 * 1st-99th percentile contrast stretch + mild 3x3 unsharp-mask sharpening
 * to improve readability of small IDs under glare or low-contrast angles.
 */
function enhanceImageData(ctx, width, height) {
  const imgData = ctx.getImageData(0, 0, width, height);
  const src = imgData.data;
  const out = new Uint8ClampedArray(src.length);

  const hist = new Uint32Array(256);
  for (let i = 0; i < src.length; i += 4) {
    const lum = (src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29) >> 8;
    hist[lum]++;
  }
  const totalPixels = width * height;
  const lowTarget = totalPixels * 0.01;
  const highTarget = totalPixels * 0.99;

  let acc = 0;
  let minLum = 0;
  let maxLum = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= lowTarget) {
      minLum = i;
      break;
    }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc >= totalPixels - highTarget) {
      maxLum = i;
      break;
    }
  }

  const range = Math.max(32, maxLum - minLum);
  const scale = 255 / range;

  const stretched = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    stretched[i] = Math.min(255, Math.max(0, (src[i] - minLum) * scale));
    stretched[i + 1] = Math.min(255, Math.max(0, (src[i + 1] - minLum) * scale));
    stretched[i + 2] = Math.min(255, Math.max(0, (src[i + 2] - minLum) * scale));
    stretched[i + 3] = src[i + 3];
  }

  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * stride + x * 4;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        out[idx] = stretched[idx];
        out[idx + 1] = stretched[idx + 1];
        out[idx + 2] = stretched[idx + 2];
        out[idx + 3] = 255;
        continue;
      }
      for (let c = 0; c < 3; c++) {
        const center = stretched[idx + c] * 2;
        const neighbors =
          (stretched[idx - 4 + c] +
            stretched[idx + 4 + c] +
            stretched[idx - stride + c] +
            stretched[idx + stride + c]) *
          0.25;
        out[idx + c] = Math.min(255, Math.max(0, center - neighbors));
      }
      out[idx + 3] = 255;
    }
  }

  imgData.data.set(out);
  ctx.putImageData(imgData, 0, 0);
}

/**
 * Estimates the TV screen tilt angle (in degrees, within [-10, +10]) by
 * maximizing vertical row-projection sharpness on a tiny 280px-wide thumbnail.
 */
function detectTiltAngleDeg(srcCanvas) {
  const thumbW = Math.min(280, srcCanvas.width);
  const scale = thumbW / srcCanvas.width;
  const thumbH = Math.max(40, Math.round(srcCanvas.height * scale));

  const tCanvas = document.createElement("canvas");
  tCanvas.width = thumbW;
  tCanvas.height = thumbH;
  const tCtx = tCanvas.getContext("2d", { willReadFrequently: true });
  tCtx.drawImage(srcCanvas, 0, 0, thumbW, thumbH);

  const data = tCtx.getImageData(0, 0, thumbW, thumbH).data;
  const lum = new Float32Array(thumbW * thumbH);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    lum[p] = data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
  }

  // Focus on the central 70% vertically and 80% horizontally to ignore outer wall margins
  const x0 = Math.floor(thumbW * 0.1);
  const x1 = Math.ceil(thumbW * 0.9);
  const y0 = Math.floor(thumbH * 0.15);
  const y1 = Math.ceil(thumbH * 0.85);
  const halfW = thumbW / 2;

  const scoreAngle = (deg) => {
    const slope = Math.tan((deg * Math.PI) / 180);
    const proj = new Float32Array(thumbH);
    const counts = new Uint16Array(thumbH);

    for (let y = y0; y < y1; y++) {
      const row = y * thumbW;
      for (let x = x0; x < x1; x++) {
        const yShift = Math.round(y - (x - halfW) * slope);
        if (yShift >= 0 && yShift < thumbH) {
          proj[yShift] += lum[row + x];
          counts[yShift]++;
        }
      }
    }

    let energy = 0;
    let prev = null;
    for (let y = y0; y < y1; y++) {
      if (counts[y] < (x1 - x0) * 0.5) continue;
      const mean = proj[y] / counts[y];
      if (prev !== null) {
        const d = mean - prev;
        energy += d * d;
      }
      prev = mean;
    }
    return energy;
  };

  let bestDeg = 0;
  let bestScore = -1;
  for (let deg = -10; deg <= 10; deg += 0.5) {
    const s = scoreAngle(deg);
    if (s > bestScore) {
      bestScore = s;
      bestDeg = deg;
    }
  }

  // Fine pass around coarse winner
  const coarseBest = bestDeg;
  for (let deg = coarseBest - 0.6; deg <= coarseBest + 0.6; deg += 0.15) {
    const s = scoreAngle(deg);
    if (s > bestScore) {
      bestScore = s;
      bestDeg = deg;
    }
  }

  return bestDeg;
}

async function preprocessPhoto(file, enhance) {
  if (
    cachedPreprocess &&
    cachedPreprocess.file === file &&
    cachedPreprocess.enhance === enhance
  ) {
    return {
      canvas: cachedPreprocess.canvas,
      ctx: cachedPreprocess.ctx,
      width: cachedPreprocess.width,
      height: cachedPreprocess.height,
    };
  }

  const bitmap = await createImageBitmap(file);
  const maxDim = 1600;
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  const rawCanvas = document.createElement("canvas");
  rawCanvas.width = width;
  rawCanvas.height = height;
  const rawCtx = rawCanvas.getContext("2d", { willReadFrequently: true });

  if (enhance && "filter" in rawCtx) {
    // GPU-accelerated contrast & clarity boost (<20ms)
    rawCtx.filter = "contrast(1.15) brightness(1.01)";
    rawCtx.drawImage(bitmap, 0, 0, width, height);
    rawCtx.filter = "none";
  } else {
    rawCtx.drawImage(bitmap, 0, 0, width, height);
    if (enhance) {
      enhanceImageData(rawCtx, width, height);
    }
  }
  bitmap.close();

  // Auto-level tilted photos so studio headers & columns align horizontally
  let canvas = rawCanvas;
  let ctx = rawCtx;
  if (enhance) {
    const tiltDeg = detectTiltAngleDeg(rawCanvas);
    if (Math.abs(tiltDeg) >= 0.4) {
      const levelCanvas = document.createElement("canvas");
      levelCanvas.width = width;
      levelCanvas.height = height;
      const levelCtx = levelCanvas.getContext("2d", { willReadFrequently: true });
      levelCtx.fillStyle = "#0b1120";
      levelCtx.fillRect(0, 0, width, height);
      levelCtx.translate(width / 2, height / 2);
      levelCtx.rotate((-tiltDeg * Math.PI) / 180);
      levelCtx.drawImage(rawCanvas, -width / 2, -height / 2);
      levelCtx.setTransform(1, 0, 0, 1, 0, 0);
      canvas = levelCanvas;
      ctx = levelCtx;
    }
  }

  cachedPreprocess = { file, enhance, canvas, ctx, width, height };
  return { canvas, ctx, width, height };
}

async function showCanvasPreview(canvas) {
  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.9)
  );
  if (previewObjectUrl) {
    URL.revokeObjectURL(previewObjectUrl);
  }
  previewObjectUrl = URL.createObjectURL(blob);
  previewImg.src = previewObjectUrl;
  const kb = Math.round(blob.size / 1024);
  previewMeta.textContent = `(${canvas.width}×${canvas.height}, ${kb} KB)`;
  previewWrap.hidden = false;
}

async function updatePreview() {
  if (!selectedFile) return;
  try {
    const { canvas } = await preprocessPhoto(selectedFile, enhanceToggle.checked);
    await showCanvasPreview(canvas);
    // Start scanning the board in the background while the user types their ID
    getOrScanBoard(selectedFile, enhanceToggle.checked, canvas).catch(() => {});
  } catch {
    if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
    previewObjectUrl = URL.createObjectURL(selectedFile);
    previewImg.src = previewObjectUrl;
    previewMeta.textContent = "";
    previewWrap.hidden = false;
  }
}

function handleFileSelection(file) {
  if (!file) return;
  selectedFile = file;
  cachedPreprocess = null;
  cachedBoardScan = null;
  fileNameEl.textContent = file.name;
  validatePhoto();
  submitBtn.hidden = false;
  // Auto-run check immediately upon upload when an ID is saved
  runCheck();
}

function clearPhoto() {
  selectedFile = null;
  cachedPreprocess = null;
  cachedBoardScan = null;
  submitBtn.hidden = true;
  photoInput.value = "";
  fileNameEl.textContent = "Choose a photo or drag it here";
  previewWrap.hidden = true;
  resultSection.hidden = true;
  if (previewObjectUrl) {
    URL.revokeObjectURL(previewObjectUrl);
    previewObjectUrl = null;
  }
  previewImg.removeAttribute("src");
  setFieldError(photoInput, photoError, "");
}

function getOcrWorkers() {
  if (ocrWorkersPromise) return ocrWorkersPromise;
  ocrWorkersPromise = (async () => {
    if (!window.Tesseract) {
      throw new Error("OCR engine failed to load. Check your internet connection and reload.");
    }
    const opts = {
      langPath: "https://tessdata.projectnaptha.com/4.0.0",
      logger: () => {},
    };
    const count = Math.min(4, Math.max(2, navigator.hardwareConcurrency || 2));
    return Promise.all(
      Array.from({ length: count }, () => window.Tesseract.createWorker("eng", 1, opts))
    );
  })();
  return ocrWorkersPromise;
}

// Pre-warm both fast OCR workers in the background so they are ready before submit
window.addEventListener("load", () => {
  setTimeout(() => {
    getOcrWorkers().catch(() => {
      ocrWorkersPromise = null;
    });
  }, 250);
});

/**
 * Removes blue-screen color cast (using R+G luminance) and applies O(1)
 * Integral-Image Division Normalization to flatten shadows and glare gradients
 * on photographed displays.
 */
function normalizeDisplayStripForOcr(ctx, width, height) {
  const imgData = ctx.getImageData(0, 0, width, height);
  const src = imgData.data;
  const total = width * height;
  const gray = new Float32Array(total);

  // 1. Blue-cast removal: R+G weighting ignores heavy blue display tint
  for (let i = 0, p = 0; i < src.length; i += 4, p++) {
    gray[p] = src[i] * 0.45 + src[i + 1] * 0.55;
  }

  // 2. Build 2D Integral Image (Summed-Area Table) for O(1) local mean
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));
  for (let y = 1; y <= height; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * width;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 1; x <= width; x++) {
      rowSum += gray[srcRow + (x - 1)];
      integral[dstRow + x] = integral[prevRow + x] + rowSum;
    }
  }

  // 3. Division normalization: use a cell-sized radius (~0.8% of width) so dark headers don't pull down localMean
  const radius = Math.max(8, Math.round(width * 0.008));
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    const row0 = y0 * stride;
    const row1 = (y1 + 1) * stride;

    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[row1 + (x1 + 1)] -
        integral[row0 + (x1 + 1)] -
        integral[row1 + x0] +
        integral[row0 + x0];
      const localMean = sum / area;

      const p = y * width + x;
      const normalized = localMean > 15 ? (gray[p] / localMean) * 215 : gray[p];
      const v = Math.min(255, Math.max(0, Math.round(normalized)));
      const idx = p * 4;
      src[idx] = v;
      src[idx + 1] = v;
      src[idx + 2] = v;
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

/**
 * Scans both halves of the board in parallel and returns all recognized IDs
 * with their bounding boxes. Cached per (file, enhance) so background pre-scan
 * and repeat lookups are instantaneous.
 */
function getOrScanBoard(file, enhance, canvas) {
  if (
    cachedBoardScan &&
    cachedBoardScan.file === file &&
    cachedBoardScan.enhance === enhance
  ) {
    return cachedBoardScan.promise;
  }

  const promise = (async () => {
    const workers = await getOcrWorkers();
    const { width, height } = canvas;
    const stripWidth = Math.round(width * 0.54);
    const offsets = [0, width - stripWidth];
    const isLowRes = width < 1150 || height < 750;
    const fastUpscale = isLowRes ? 2.0 : width >= 1400 ? 1.05 : 1.35;
    const fallbackUpscale = isLowRes ? 3.0 : 2.1;

    const scanRegion = async (worker, sx, sy, regWidth, regHeight, upscale, useNormalize = false) => {
      await worker.setParameters({
        tessedit_char_whitelist: "0123456789",
        tessedit_pageseg_mode: "11",
      });

      // Clamp tile dimensions to 4096px max per side so 10x upscale never exceeds browser canvas limits
      const safeScale = Math.min(upscale, 4096 / Math.max(regWidth, regHeight));
      const stripCanvas = document.createElement("canvas");
      stripCanvas.width = Math.max(1, Math.round(regWidth * safeScale));
      stripCanvas.height = Math.max(1, Math.round(regHeight * safeScale));
      const stripCtx = stripCanvas.getContext("2d", { willReadFrequently: true });
      stripCtx.imageSmoothingEnabled = true;
      stripCtx.imageSmoothingQuality = "high";
      stripCtx.drawImage(
        canvas,
        sx,
        sy,
        regWidth,
        regHeight,
        0,
        0,
        stripCanvas.width,
        stripCanvas.height
      );

      if (useNormalize) {
        normalizeDisplayStripForOcr(stripCtx, stripCanvas.width, stripCanvas.height);
      }

      const { data } = await worker.recognize(stripCanvas);
      const words = data?.words || [];
      const items = [];
      for (const w of words) {
        const cleaned = (w.text || "").replace(/\D/g, "");
        if (cleaned.length < 3) continue;
        const x0 = sx + w.bbox.x0 / safeScale;
        const y0 = sy + w.bbox.y0 / safeScale;
        const x1 = sx + w.bbox.x1 / safeScale;
        const y1 = sy + w.bbox.y1 / safeScale;
        items.push({
          id: cleaned,
          x0,
          y0,
          x1,
          y1,
          cx: (x0 + x1) / 2,
          cy: (y0 + y1) / 2,
          boxW: x1 - x0,
          boxH: y1 - y0,
        });
      }
      return items;
    };

    const [leftWords, rightWords] = await Promise.all([
      scanRegion(workers[0], offsets[0], 0, stripWidth, height, fastUpscale, false),
      scanRegion(workers[1], offsets[1], 0, stripWidth, height, fastUpscale, false),
    ]);

    return { leftWords, rightWords, scanRegion, workers, width, height, fallbackUpscale };
  })();

  cachedBoardScan = { file, enhance, promise };
  return promise;
}

async function findTargetIdBox(file, enhance, canvas, targetId) {
  setStatus(`Scanning board for ID ${targetId}…`);
  const board = await getOrScanBoard(file, enhance, canvas);

  for (const halfWords of [board.leftWords, board.rightWords]) {
    const match = halfWords.find((w) => w.id === targetId);
    if (match) return { box: match, halfWords, fuzzyFrom: null };
  }

  // Fallback 1: 4 vertical strips (30% width) scanned in parallel across available workers
  setStatus(`Retrying focused scan (${board.fallbackUpscale}x) for ID ${targetId}…`);
  const narrowW = Math.round(board.width * 0.3);
  const stepX = Math.round((board.width - narrowW) / 3);
  const stripStarts = [0, stepX, stepX * 2, board.width - narrowW];
  const fallbackWords = [];
  const nWorkers = board.workers.length;

  for (let i = 0; i < stripStarts.length; i += nWorkers) {
    const batch = stripStarts.slice(i, i + nWorkers);
    const batchResults = await Promise.all(
      batch.map((sx, idx) =>
        board.scanRegion(board.workers[idx], sx, 0, narrowW, board.height, board.fallbackUpscale, false)
      )
    );
    for (const halfWords of batchResults) {
      fallbackWords.push(halfWords);
      const match = halfWords.find((w) => w.id === targetId);
      if (match) return { box: match, halfWords, fuzzyFrom: null };
    }
  }

  // Fallback 2: Deep tile scan up to 10x upscale (4x2 overlapping tiles, clean grayscale)
  const tileW = Math.round(board.width * 0.3);
  const tileH = Math.round(board.height * 0.56);
  const tileXs = [0, stepX, stepX * 2, board.width - tileW];
  const tileYs = [0, board.height - tileH];
  const deepTiles = [];
  for (const ty of tileYs) {
    for (const tx of tileXs) {
      deepTiles.push({ tx, ty });
    }
  }

  for (let i = 0; i < deepTiles.length; i += nWorkers) {
    const batch = deepTiles.slice(i, i + nWorkers);
    setStatus(`Deep-upscaling tiles (up to 10x, ${Math.min(i + nWorkers, deepTiles.length)}/${deepTiles.length}) for ID ${targetId}…`);
    const batchResults = await Promise.all(
      batch.map((t, idx) =>
        board.scanRegion(board.workers[idx], t.tx, t.ty, tileW, tileH, 10, false)
      )
    );
    for (const halfWords of batchResults) {
      fallbackWords.push(halfWords);
      const match = halfWords.find((w) => w.id === targetId);
      if (match) return { box: match, halfWords, fuzzyFrom: null };
    }
  }

  // Last resort: allow 1-digit OCR confusion (same length, dist === 1)
  for (const halfWords of [...fallbackWords, board.leftWords, board.rightWords]) {
    const fuzzy = halfWords.find(
      (w) => w.id.length === targetId.length && levenshtein(w.id, targetId) === 1
    );
    if (fuzzy) {
      return {
        box: { ...fuzzy, id: targetId },
        halfWords,
        fuzzyFrom: fuzzy.id,
      };
    }
  }

  return null;
}

/**
 * Classifies a row's 75th-percentile background color as:
 * 'light' (ID cell), 'header' (dark blue/red studio header), or 'dark' (border/empty).
 */
function classifyPixel(r, g, b, cellLum = 170) {
  const lum = (r * 77 + g * 150 + b * 29) >> 8;
  const maxC = Math.max(r, g, b);

  // Light ID cell (white, light grey, light blue, yellow/orange highlight)
  if (lum >= cellLum * 0.72 || (maxC > 150 && r > 110 && g > 110)) {
    return "light";
  }
  // Studio header (royal blue, warm-light dark slate-navy, or red NCNS ENG)
  if (lum >= 20 || (b >= r + 15 && b >= 40) || (r >= b + 20 && r >= 60)) {
    return "header";
  }
  // Black TV bezel / deep shadow
  return "dark";
}

function measureCellLuminance(ctx, width, height, box) {
  const halfSpan = Math.max(18, Math.round(box.boxW * 1.1));
  const xStart = Math.max(0, Math.round(box.cx - halfSpan));
  const xEnd = Math.min(width - 1, Math.round(box.cx + halfSpan));
  const spanW = Math.max(1, xEnd - xStart + 1);
  const y = Math.min(height - 1, Math.max(0, Math.round(box.cy)));
  const row = ctx.getImageData(xStart, y, spanW, 1).data;
  const lums = new Array(spanW);
  for (let x = 0; x < spanW; x++) {
    const p = x * 4;
    lums[x] = (row[p] * 77 + row[p + 1] * 150 + row[p + 2] * 29) >> 8;
  }
  lums.sort((a, b) => a - b);
  return Math.max(110, lums[Math.min(spanW - 1, Math.floor(spanW * 0.8))]);
}

function sampleRowProfile(ctx, width, height, cx, halfSpan, cellLum, boxW) {
  const xStart = Math.max(0, Math.round(cx - halfSpan));
  const xEnd = Math.min(width - 1, Math.round(cx + halfSpan));
  const spanW = Math.max(1, xEnd - xStart + 1);
  const imgData = ctx.getImageData(xStart, 0, spanW, height).data;

  // Exclude the centered digit region so dark ink on IDs doesn't look like a header
  const centerLocal = Math.round(cx) - xStart;
  const skipHalf = Math.max(4, Math.floor(boxW * 0.45));
  const edgeIndices = [];
  for (let x = 0; x < spanW; x++) {
    if (Math.abs(x - centerLocal) >= skipHalf) {
      edgeIndices.push(x);
    }
  }
  const activeIndices = edgeIndices.length >= 4 ? edgeIndices : Array.from({ length: spanW }, (_, i) => i);

  const profile = new Array(height);
  const samples = new Array(activeIndices.length);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * spanW * 4;
    for (let i = 0; i < activeIndices.length; i++) {
      const idx = rowOffset + activeIndices[i] * 4;
      const r = imgData[idx];
      const g = imgData[idx + 1];
      const b = imgData[idx + 2];
      samples[i] = { r, g, b, lum: r * 0.3 + g * 0.59 + b * 0.11 };
    }
    samples.sort((a, b) => a.lum - b.lum);
    const pick = samples[Math.floor(samples.length * 0.2)];
    profile[y] = classifyPixel(pick.r, pick.g, pick.b, cellLum);
  }
  return profile;
}

/**
 * Uses the vertical color profile around (cx, cy) to find the studio header
 * above targetId, the bottom of the studio block, and the row boundaries.
 */
function segmentStudioColumn(ctx, width, height, box, cellLum) {
  const halfSpan = Math.max(22, Math.round(box.boxW * 1.25));
  const profile = sampleRowProfile(ctx, width, height, box.cx, halfSpan, cellLum, box.boxW);
  // We know [box.y0 .. box.y1] is the target ID's own light cell
  for (let py = Math.max(0, Math.floor(box.y0)); py <= Math.min(height - 1, Math.ceil(box.y1)); py++) {
    profile[py] = "light";
  }
  const estRowH = Math.max(14, Math.round(box.boxH * 1.95));

  // Walk up from cy until we enter a contiguous 'header' band (or hit the TV bezel)
  let y = Math.round(box.cy);
  let studioTopY = 0;
  let headerBottomY = null;
  let headerTopY = null;
  let upDarkRun = 0;

  while (y > 0) {
    if (profile[y] === "header") {
      let run = 0;
      let k = y;
      while (k > 0 && profile[k] === "header") {
        run++;
        k--;
      }
      if (run >= Math.max(4, Math.round(estRowH * 0.35))) {
        headerBottomY = y;
        headerTopY = k + 1;
        studioTopY = y + 1;
        break;
      }
      upDarkRun = 0;
      y = k;
    } else if (profile[y] === "dark") {
      upDarkRun++;
      if (upDarkRun >= Math.round(estRowH * 0.6)) {
        studioTopY = y + upDarkRun;
        break;
      }
      y--;
    } else {
      upDarkRun = 0;
      y--;
    }
  }

  // Walk down from cy until we hit the next 'header' band or sustained 'dark' background
  let studioBottomY = height - 1;
  y = Math.round(box.cy);
  let darkRun = 0;
  while (y < height) {
    if (profile[y] === "header") {
      let run = 0;
      let k = y;
      while (k < height && profile[k] === "header") {
        run++;
        k++;
      }
      if (run >= Math.max(4, Math.round(estRowH * 0.35))) {
        studioBottomY = y - 1;
        break;
      }
      y = k;
      darkRun = 0;
    } else if (profile[y] === "dark") {
      darkRun++;
      if (darkRun >= Math.round(estRowH * 0.7)) {
        studioBottomY = y - darkRun;
        break;
      }
      y++;
    } else {
      darkRun = 0;
      y++;
    }
  }

  studioTopY = Math.min(studioTopY, Math.max(0, Math.floor(box.y0) - 3));
  studioBottomY = Math.max(studioBottomY, Math.min(height - 1, Math.ceil(box.y1) + 3));

  // Segment light cells between studioTopY and studioBottomY into rows
  const rows = [];
  let inCell = false;
  let cellStart = studioTopY;
  for (let py = studioTopY; py <= studioBottomY; py++) {
    if (profile[py] === "light") {
      if (!inCell) {
        inCell = true;
        cellStart = py;
      }
    } else if (inCell) {
      if (py - cellStart >= Math.round(estRowH * 0.45)) {
        rows.push({ y0: cellStart, y1: py - 1 });
      }
      inCell = false;
    }
  }
  if (inCell && studioBottomY - cellStart >= Math.round(estRowH * 0.45)) {
    rows.push({ y0: cellStart, y1: studioBottomY });
  }

  // If cells merged because borders were faint, split long spans by estRowH
  const finalRows = [];
  for (const r of rows) {
    const h = r.y1 - r.y0 + 1;
    if (h > estRowH * 1.55) {
      const count = Math.max(1, Math.round(h / estRowH));
      const step = h / count;
      for (let i = 0; i < count; i++) {
        finalRows.push({
          y0: Math.round(r.y0 + i * step),
          y1: Math.round(r.y0 + (i + 1) * step) - 1,
        });
      }
    } else {
      finalRows.push(r);
    }
  }

  let position = finalRows.findIndex(
    (r) => box.cy >= r.y0 - 3 && box.cy <= r.y1 + 3
  );
  if (position === -1 && finalRows.length > 0) {
    // Nearest row center fallback
    let bestDist = Infinity;
    finalRows.forEach((r, idx) => {
      const mid = (r.y0 + r.y1) / 2;
      const d = Math.abs(mid - box.cy);
      if (d < bestDist) {
        bestDist = d;
        position = idx;
      }
    });
  }

  return {
    headerBox:
      headerTopY !== null ? { y0: headerTopY, y1: headerBottomY } : null,
    studioTopY,
    studioBottomY,
    rows: finalRows,
    position: position !== -1 ? position + 1 : null,
    totalPeople: finalRows.length || null,
  };
}

/**
 * Detects the left and right pixel bounds of the column containing box.cx
 * by scanning horizontally across the studio header (or ID cell).
 */
function detectColumnBounds(ctx, width, box, headerBox, cellLum) {
  const maxHalf = Math.round(width / 16);
  const y0 = headerBox ? Math.max(0, headerBox.y0 + 1) : Math.max(0, Math.round(box.cy - 2));
  const y1 = headerBox ? Math.max(y0, headerBox.y1 - 1) : Math.round(box.cy + 2);
  const sampleH = y1 - y0 + 1;

  const xStart = Math.max(0, Math.round(box.cx - maxHalf));
  const xEnd = Math.min(width - 1, Math.round(box.cx + maxHalf));
  const spanW = xEnd - xStart + 1;
  const block = ctx.getImageData(xStart, y0, spanW, sampleH).data;
  const centerIdx = Math.round(box.cx) - xStart;

  const targetType = headerBox ? "header" : "light";
  const isColAt = (ix) => {
    let matches = 0;
    for (let sy = 0; sy < sampleH; sy++) {
      const p = (sy * spanW + ix) * 4;
      if (classifyPixel(block[p], block[p + 1], block[p + 2], cellLum) === targetType) {
        matches++;
      }
    }
    return matches >= Math.max(1, Math.floor(sampleH * 0.35));
  };

  let left = xStart;
  for (let i = centerIdx - 1; i >= 0; i--) {
    if (!isColAt(i)) {
      left = xStart + i + 1;
      break;
    }
  }

  let right = xEnd;
  for (let i = centerIdx + 1; i < spanW; i++) {
    if (!isColAt(i)) {
      right = xStart + i - 1;
      break;
    }
  }

  const minW = Math.round(box.boxW * 2.2);
  const maxW = Math.round(width / 10);
  if (right - left < minW) {
    left = Math.max(0, Math.round(box.cx - minW / 2));
    right = Math.min(width - 1, Math.round(box.cx + minW / 2));
  } else if (right - left > maxW) {
    left = Math.max(0, Math.round(box.cx - maxW / 2));
    right = Math.min(width - 1, Math.round(box.cx + maxW / 2));
  }

  return { left, right, colWidth: right - left + 1 };
}

const KNOWN_STUDIOS = [
  "ROOBET(CHECK CORP B)",
  "S1 ROOBET(CHECK CORP B)",
  "S33 SUB DUTCH",
  "S11 DEDICATED",
  "ONE(ENG)",
  "R14/35 VIP DELUXE",
  "S14 DEDICATED",
  "POKER",
  "AMERICAN RW",
  "RWA26",
  "RWA24",
  "A42RW",
  "RW14.2",
  "RWA17",
  "A81",
  "A27 STAKE RW",
  "LEO VEGAS A19",
  "A26 SUB KOR UNIF",
  "A39/A38HR DEDICATED",
  "S23/24 VIP",
  "A40VIP DEDICATED",
  "TOP CARD SUB A15",
  "A42 DEDICATED",
  "A40HR",
  "A62/A63/A64 BETSSON",
  "A77 BETSSON+A50",
  "A73 CASHOUT HR+A72.2 DEDICATED",
  "STUDIO A79.1 HR DEDICATED",
  "A85",
  "FLUTTER 4TH FLOOR",
  "A55 FLUTTER BJ",
  "A78+A57 ROMANIAN",
  "A74FLT",
  "A55-GENERIC",
  "ROMANIAN S4",
  "NCNS ENG",
  "S9 ENGLISH",
  "S2 CO GENERIC BJ",
  "S41 ENTAIN BJ",
  "GP TO PRIVE",
  "GP TO GSH",
  "NO STUDIO",
  "TR ENG",
  "PART-TIME ENG A2",
  "A34 GENERIC BJ",
  "A12 GENERIC BJ",
  "S23.4 GENERIC BJ",
  "S52",
  "A37SP GENERIC BJ",
  "A47 GENERIC BJ",
  "A52 GENERIC BJ",
  "A67/A68 CASH OUT GENE",
  "A67/A68 CASH OUT GENERIC BJ",
  "A72.1 CO GENERIC BJ",
  "A76",
  "STUDIO A79.2 GENERIC BJ",
  "A80 GENERIC BJ",
  "S30",
  "A38SP GENERIC BJ",
  "S27",
  "A39SP GENERIC BJ",
  "S24HR",
  "A41SP GENERIC BJ",
  "A42CL GENERIC BJ",
  "A82",
  "S11 GENERIC",
  "RUSSIAN CO",
  "GREEK A11.2",
  "A20 DUTCH A20.1",
  "A33 TURKISH",
  "ITALIAN",
  "GERMAN A21",
  "SPANISH A20.2",
  "A71 SEOTDA",
  "SWEDISH",
];

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[m][n];
}

function matchKnownStudio(candidate) {
  if (!candidate || candidate === "UNKNOWN STUDIO") return candidate;
  if (KNOWN_STUDIOS.includes(candidate)) return candidate;

  const candTokens = candidate.split(/\s+/).filter((t) => t.length >= 3);
  let best = null;
  let bestScore = 0;
  for (const known of KNOWN_STUDIOS) {
    const maxLen = Math.max(candidate.length, known.length);
    const dist = levenshtein(candidate, known);
    let sim = 1 - dist / maxLen;

    // Boost when a distinctive studio token (like NCNS, FLUTTER, BETSSON, RWA26) matches
    const knownTokens = known.split(/[\s/+()-]+/).filter((t) => t.length >= 3);
    for (const ct of candTokens) {
      if (knownTokens.includes(ct) && ct !== "GENERIC" && ct !== "DEDICATED") {
        sim += 0.25;
        break;
      }
    }

    if (sim > bestScore) {
      bestScore = sim;
      best = known;
    }
  }

  return best && bestScore >= 0.55 ? best : candidate;
}

function normalizeStudioName(raw) {
  if (!raw) return "UNKNOWN STUDIO";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "UNKNOWN STUDIO";
  // Fix common OCR digit/letter confusions in studio codes like A85 (ABS), A55 (ASS), S30 (S3O)
  const digitMap = { B: "8", S: "5", O: "0", I: "1", Z: "2" };
  const parts = cleaned.split(" ").map((token, idx) => {
    if (idx <= 1 && /^([ASR])(\d{2})1(\d{2})$/.test(token)) {
      return token.replace(/^([ASR])(\d{2})1(\d{2})$/, "$1$2/$3");
    }
    if (idx <= 1 && /^[AS][0-9BSOIZ]{1,3}$/.test(token) && token !== "AS" && token !== "SO") {
      return token[0] + token.slice(1).replace(/[BSOIZ]/g, (ch) => digitMap[ch] || ch);
    }
    return token;
  });
  const resolved = matchKnownStudio(parts.join(" "));
  // If not a known studio and contains fewer than 2 letters (e.g. glare-garbled "1"), mark unreadable
  if (!KNOWN_STUDIOS.includes(resolved) && (resolved.match(/[A-Z]/g) || []).length < 2) {
    return "unreadable (glare)";
  }
  return resolved;
}

/**
 * Measures the actual top/bottom y-coordinates at the left and right sides of the
 * detected studio header tile so angled/warped headers are wrapped and leveled accurately.
 */
function measureHeaderQuad(ctx, width, height, headerBox, colBounds, cellLum) {
  if (!headerBox) return null;
  const midY = Math.round((headerBox.y0 + headerBox.y1) / 2);
  const maxStep = Math.max(12, Math.round((headerBox.y1 - headerBox.y0) * 1.8));
  const leftX = Math.max(0, Math.min(width - 1, colBounds.left + 4));
  const rightX = Math.max(leftX + 1, Math.min(width - 1, colBounds.right - 4));

  const findEdgeAtX = (x) => {
    const sy0 = Math.max(0, midY - maxStep);
    const sy1 = Math.min(height - 1, midY + maxStep);
    const spanH = sy1 - sy0 + 1;
    const col = ctx.getImageData(x, sy0, 1, spanH).data;
    const center = midY - sy0;

    // Locate the header band near midY (allow +/- 4px shift from perspective tilt)
    let seed = center;
    const isHdr = (idx) => {
      const p = idx * 4;
      return classifyPixel(col[p], col[p + 1], col[p + 2], cellLum) === "header";
    };
    if (!isHdr(seed)) {
      for (let d = 1; d <= maxStep; d++) {
        if (center - d >= 0 && isHdr(center - d)) {
          seed = center - d;
          break;
        }
        if (center + d < spanH && isHdr(center + d)) {
          seed = center + d;
          break;
        }
      }
    }
    if (!isHdr(seed)) {
      return { y0: headerBox.y0, y1: headerBox.y1 };
    }

    let top = seed;
    while (top > 0 && isHdr(top - 1)) top--;
    let bot = seed;
    while (bot < spanH - 1 && isHdr(bot + 1)) bot++;
    return { y0: sy0 + top, y1: sy0 + bot };
  };

  const L = findEdgeAtX(leftX);
  const R = findEdgeAtX(rightX);
  return {
    left: colBounds.left,
    right: colBounds.right,
    yTopL: L.y0,
    yBotL: L.y1,
    yTopR: R.y0,
    yBotR: R.y1,
  };
}

/**
 * Crops the detected studio header directly from the board canvas, unshears any
 * tilt/warp using its left/right edges, and upscales 3x for crisp inline display.
 */
function cropStudioHeaderDataUrl(canvas, headerQuad) {
  if (!headerQuad) return null;
  const { left, right, yTopL, yBotL, yTopR, yBotR } = headerQuad;
  const sw = Math.max(10, right - left + 1);
  const hL = Math.max(6, yBotL - yTopL + 1);
  const hR = Math.max(6, yBotR - yTopR + 1);
  const sh = Math.round((hL + hR) / 2);

  const upscale = 3;
  const outW = sw * upscale;
  const outH = sh * upscale;
  const hCanvas = document.createElement("canvas");
  hCanvas.width = outW;
  hCanvas.height = outH;
  const hCtx = hCanvas.getContext("2d");
  hCtx.imageSmoothingEnabled = true;
  hCtx.imageSmoothingQuality = "high";

  // Map (left, yTopL) -> (0, 0) and (right, yTopR) -> (outW, 0) via affine shear
  const midL = (yTopL + yBotL) / 2;
  const midR = (yTopR + yBotR) / 2;
  const slope = (midR - midL) / sw;
  const srcMinY = Math.max(0, Math.floor(Math.min(yTopL, yTopR) - 2));
  const srcMaxY = Math.min(canvas.height - 1, Math.ceil(Math.max(yBotL, yBotR) + 2));
  const srcH = Math.max(1, srcMaxY - srcMinY + 1);

  hCtx.save();
  hCtx.transform(upscale, -slope * upscale, 0, upscale, 0, -(yTopL - srcMinY) * upscale);
  hCtx.drawImage(canvas, left, srcMinY, sw, srcH, 0, 0, sw, srcH);
  hCtx.restore();

  return hCanvas.toDataURL("image/png");
}

/**
 * Crops the studio header, inverts white-on-dark to black-on-white,
 * upscales 3x, and reads the studio name.
 */
async function readStudioHeaderName(canvas, headerBox, colBounds, worker) {
  if (!headerBox) return "UNKNOWN STUDIO";
  // Crop exact headerBox height and inset 2px horizontally from column dividers
  const sx = Math.max(0, colBounds.left + 2);
  const sw = Math.max(10, colBounds.colWidth - 4);
  const sy = Math.max(0, headerBox.y0);
  const sh = Math.max(6, Math.min(canvas.height - sy, headerBox.y1 - headerBox.y0 + 1));

  const upscale = 4;
  const pad = 20;
  const hCanvas = document.createElement("canvas");
  hCanvas.width = sw * upscale + pad * 2;
  hCanvas.height = sh * upscale + pad * 2;
  const hCtx = hCanvas.getContext("2d", { willReadFrequently: true });
  hCtx.fillStyle = "#ffffff";
  hCtx.fillRect(0, 0, hCanvas.width, hCanvas.height);
  hCtx.imageSmoothingEnabled = true;
  hCtx.imageSmoothingQuality = "high";
  hCtx.drawImage(canvas, sx, sy, sw, sh, pad, pad, sw * upscale, sh * upscale);

  // Smoothly invert white-on-dark header text into dark-on-white background
  const img = hCtx.getImageData(pad, pad, sw * upscale, sh * upscale);
  const d = img.data;
  const invLums = new Uint8Array(d.length / 4);
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const inv = 255 - ((d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8);
    invLums[p] = inv;
    hist[inv]++;
  }
  const total = invLums.length;
  let acc = 0;
  let minL = 0;
  let maxL = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= total * 0.03) {
      minL = i;
      break;
    }
  }
  acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= total * 0.85) {
      maxL = i;
      break;
    }
  }
  const span = Math.max(20, maxL - minL);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const v = Math.min(255, Math.max(0, Math.round(((invLums[p] - minL) * 255) / span)));
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
  }
  hCtx.putImageData(img, pad, pad);

  await worker.setParameters({
    tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 /+().-",
    tessedit_pageseg_mode: "7",
  });

  let { data } = await worker.recognize(hCanvas);
  let text = (data?.text || "").replace(/\s+/g, " ").trim();

  if (!text || text.length <= 2) {
    await worker.setParameters({
      tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 /+().-",
      tessedit_pageseg_mode: "8",
    });
    ({ data } = await worker.recognize(hCanvas));
    const alt = (data?.text || "").replace(/\s+/g, " ").trim();
    if (alt.length > text.length) text = alt;
  }

  if (!text) {
    await worker.setParameters({
      tessedit_char_whitelist: "",
      tessedit_pageseg_mode: "6",
    });
    ({ data } = await worker.recognize(hCanvas));
    text = (data?.text || "").replace(/\s+/g, " ").trim();
  }

  return normalizeStudioName(text);
}

/**
 * Reads all numeric IDs in the single studio column crop in one pass (PSM 6),
 * returning them in top-to-bottom order.
 */
async function readStudioColumnIds(canvas, studioTopY, studioBottomY, colBounds, targetId, worker) {
  const sx = Math.max(0, colBounds.left + 4);
  const sw = Math.max(10, colBounds.colWidth - 8);
  const sy = Math.max(0, studioTopY);
  const sh = Math.max(10, studioBottomY - studioTopY + 1);

  const upscale = 3;
  const pad = 16;
  const cCanvas = document.createElement("canvas");
  cCanvas.width = sw * upscale + pad * 2;
  cCanvas.height = sh * upscale + pad * 2;
  const cCtx = cCanvas.getContext("2d", { willReadFrequently: true });
  cCtx.fillStyle = "#ffffff";
  cCtx.fillRect(0, 0, cCanvas.width, cCanvas.height);
  cCtx.imageSmoothingEnabled = true;
  cCtx.imageSmoothingQuality = "high";
  cCtx.drawImage(canvas, sx, sy, sw, sh, pad, pad, sw * upscale, sh * upscale);

  // Convert to grayscale so yellow vs light-blue cell backgrounds read uniformly
  const cImg = cCtx.getImageData(pad, pad, sw * upscale, sh * upscale);
  const cd = cImg.data;
  for (let i = 0; i < cd.length; i += 4) {
    const lum = (cd[i] * 77 + cd[i + 1] * 150 + cd[i + 2] * 29) >> 8;
    cd[i] = lum;
    cd[i + 1] = lum;
    cd[i + 2] = lum;
  }
  cCtx.putImageData(cImg, pad, pad);

  await worker.setParameters({
    tessedit_char_whitelist: "0123456789",
    tessedit_pageseg_mode: "6",
  });

  let { data } = await worker.recognize(cCanvas);
  let rawLines = data?.lines || [];
  let items = [];
  for (const line of rawLines) {
    const digits = (line.text || "").replace(/\D/g, "");
    if (digits.length >= 3) {
      const cy = sy + ((line.bbox.y0 + line.bbox.y1) / 2 - pad) / upscale;
      items.push({ id: digits, cy });
    }
  }

  // Fallback to sparse-text mode (PSM 11) if PSM 6 missed lines due to borders
  if (items.length <= 1) {
    await worker.setParameters({
      tessedit_char_whitelist: "0123456789",
      tessedit_pageseg_mode: "11",
    });
    ({ data } = await worker.recognize(cCanvas));
    const words = data?.words || [];
    items = [];
    for (const w of words) {
      const digits = (w.text || "").replace(/\D/g, "");
      if (digits.length >= 3) {
        const cy = sy + ((w.bbox.y0 + w.bbox.y1) / 2 - pad) / upscale;
        items.push({ id: digits, cy });
      }
    }
    items.sort((a, b) => a.cy - b.cy);
  }

  return items;
}

function drawMatchOverlay(canvas, box, headerQuad) {
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext("2d");
  ctx.drawImage(canvas, 0, 0);

  if (headerQuad) {
    ctx.strokeStyle = "#3b82f6";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(headerQuad.left, headerQuad.yTopL);
    ctx.lineTo(headerQuad.right, headerQuad.yTopR);
    ctx.lineTo(headerQuad.right, headerQuad.yBotR);
    ctx.lineTo(headerQuad.left, headerQuad.yBotL);
    ctx.closePath();
    ctx.stroke();
  }

  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = 4;
  ctx.strokeRect(box.x0 - 6, box.y0 - 4, box.boxW + 12, box.boxH + 8);
  return out;
}

function renderResult(type, headline, metaText, ids = [], targetId = "", studioCropUrl = null) {
  resultSection.innerHTML = "";
  resultSection.hidden = false;

  const banner = document.createElement("div");
  banner.className = `result-banner is-${type}`;

  const h = document.createElement("p");
  h.className = "result-headline";
  if (studioCropUrl && typeof headline === "object") {
    h.append(document.createTextNode("You're on "));
    const img = document.createElement("img");
    img.className = "studio-crop";
    img.src = studioCropUrl;
    img.alt = "Detected studio header";
    h.append(img);
    h.append(
      document.createTextNode(
        ` ${headline.pos} in order out of ${headline.total} people`
      )
    );
  } else {
    h.textContent = typeof headline === "string" ? headline : headline.fallback;
  }
  banner.appendChild(h);

  if (metaText) {
    const meta = document.createElement("p");
    meta.className = "result-meta";
    meta.textContent = metaText;
    banner.appendChild(meta);
  }

  resultSection.appendChild(banner);

  if (ids.length > 0) {
    const roster = document.createElement("div");
    roster.className = "roster";

    const title = document.createElement("p");
    title.className = "roster-title";
    title.textContent = "Order in this studio (top to bottom):";
    roster.appendChild(title);

    const list = document.createElement("ol");
    list.className = "roster-list";
    ids.forEach((id, idx) => {
      const li = document.createElement("li");
      li.className = `roster-item${id === targetId ? " is-target" : ""}`;
      li.textContent = `${idx + 1}. ${id}`;
      list.appendChild(li);
    });
    roster.appendChild(list);
    resultSection.appendChild(roster);
  }
}

const SAVED_ID_KEY = "studiocheck_saved_id";
let savedId = "";

function showSetupMode(prefill = "") {
  setupCard.hidden = false;
  checkerCard.hidden = true;
  resultSection.hidden = true;
  if (prefill) idInput.value = prefill;
  idInput.focus();
  idInput.select();
}

function showCheckerMode(id) {
  savedId = id;
  idInput.value = id;
  savedIdValue.textContent = id;
  setupCard.hidden = true;
  checkerCard.hidden = false;
}

try {
  const stored = localStorage.getItem(SAVED_ID_KEY) || "";
  if (/^\d{2,8}$/.test(stored)) {
    showCheckerMode(stored);
  } else {
    showSetupMode();
  }
} catch {
  showSetupMode();
}

changeIdBtn.addEventListener("click", () => {
  showSetupMode(savedId);
});

setupForm.addEventListener("submit", (e) => {
  e.preventDefault();
  idTouched = true;
  if (!validateId()) {
    idInput.focus();
    return;
  }
  const id = idInput.value.trim();
  try {
    localStorage.setItem(SAVED_ID_KEY, id);
  } catch {
    // Ignore storage errors
  }
  showCheckerMode(id);
});

idInput.addEventListener("blur", () => {
  idTouched = true;
  validateId();
});

idInput.addEventListener("input", () => {
  if (idTouched || idInput.getAttribute("aria-invalid") === "true") {
    validateId();
  }
});

photoInput.addEventListener("change", () => {
  const file = photoInput.files?.[0];
  if (file) handleFileSelection(file);
});

enhanceToggle.addEventListener("change", () => {
  if (selectedFile) updatePreview();
});

clearPhotoBtn.addEventListener("click", clearPhoto);

["dragenter", "dragover"].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add("is-dragover");
  });
});

["dragleave", "drop"].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove("is-dragover");
  });
});

dropzone.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) handleFileSelection(file);
});

async function runCheck() {
  if (!savedId || !/^\d{2,8}$/.test(savedId)) {
    showSetupMode();
    return;
  }
  if (!validatePhoto()) {
    photoInput.focus();
    return;
  }

  const targetId = savedId;
  submitBtn.disabled = true;
  submitBtn.querySelector(".btn-text").textContent = "Analyzing photo…";

  try {
    setStatus("Enhancing photo…");
    const { canvas, ctx, width, height } = await preprocessPhoto(
      selectedFile,
      enhanceToggle.checked
    );
    await showCanvasPreview(canvas);

    setStatus("Loading local OCR engine…");
    const workers = await getOcrWorkers();

    const scanHit = await findTargetIdBox(
      selectedFile,
      enhanceToggle.checked,
      canvas,
      targetId
    );
    if (!scanHit) {
      setStatus("");
      renderResult(
        "warn",
        `ID ${targetId} was not found on this photo.`,
        "Try keeping enhancement enabled or taking a straighter, closer shot of the screen."
      );
      return;
    }

    const { box, halfWords, fuzzyFrom } = scanHit;
    setStatus("Reading studio & order…");
    const cellLum = measureCellLuminance(ctx, width, height, box);
    const seg = segmentStudioColumn(ctx, width, height, box, cellLum);
    const colBounds = detectColumnBounds(ctx, width, box, seg.headerBox, cellLum);

    // Filter already-recognized IDs from this half to the studio column bounds
    const colHalfW = Math.max(colBounds.colWidth * 0.48, box.boxW * 0.9);
    const fromScan = halfWords
      .filter(
        (w) =>
          Math.abs(w.cx - box.cx) <= colHalfW &&
          w.cy >= seg.studioTopY - 2 &&
          w.cy <= seg.studioBottomY + 2
      )
      .sort((a, b) => a.cy - b.cy);

    // Deduplicate any split fragments on the same row
    const dedupedScan = [];
    for (const item of fromScan) {
      const prev = dedupedScan[dedupedScan.length - 1];
      if (prev && Math.abs(item.cy - prev.cy) < Math.max(6, box.boxH * 0.8)) {
        if (item.id === targetId || item.id.length > prev.id.length) {
          dedupedScan[dedupedScan.length - 1] = item;
        }
      } else {
        dedupedScan.push(item);
      }
    }

    const headerQuad = measureHeaderQuad(ctx, width, height, seg.headerBox, colBounds, cellLum);
    const studioCropUrl = cropStudioHeaderDataUrl(canvas, headerQuad);

    const columnItems =
      dedupedScan.length >= 2
        ? dedupedScan
        : await readStudioColumnIds(
            canvas,
            seg.studioTopY,
            seg.studioBottomY,
            colBounds,
            targetId,
            workers[1]
          );

    const annotatedCanvas = drawMatchOverlay(canvas, box, headerQuad);
    await showCanvasPreview(annotatedCanvas);

    // Match targetId by exact string or by closest vertical center (cy) in columnItems
    const rawItems = [...columnItems];
    if (!rawItems.some((item) => item.id === targetId)) {
      let bestIdx = -1;
      let bestDist = Infinity;
      rawItems.forEach((item, idx) => {
        const d = Math.abs(item.cy - box.cy);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = idx;
        }
      });
      const estLineH = Math.max(10, box.boxH * 1.4);
      if (bestIdx !== -1 && bestDist <= estLineH) {
        rawItems[bestIdx] = { ...rawItems[bestIdx], id: targetId };
      } else {
        const insertIdx = rawItems.findIndex((item) => item.cy > box.cy);
        const entry = { id: targetId, cy: box.cy };
        if (insertIdx === -1) rawItems.push(entry);
        else rawItems.splice(insertIdx, 0, entry);
      }
    }

    // Estimate row spacing from consecutive OCR items and fill any glare-obscured gaps
    let rowH = Math.max(12, box.boxH * 1.95);
    if (rawItems.length >= 2) {
      const diffs = [];
      for (let i = 1; i < rawItems.length; i++) {
        const d = rawItems[i].cy - rawItems[i - 1].cy;
        if (d >= box.boxH * 1.1 && d <= box.boxH * 3.5) {
          diffs.push(d);
        }
      }
      if (diffs.length > 0) {
        diffs.sort((a, b) => a - b);
        rowH = diffs[Math.floor(diffs.length / 2)];
      }
    }

    const finalIds = [];
    if (rawItems.length > 0) {
      // Missing rows above the first OCR item (e.g. obscured by glare)
      const topGap = rawItems[0].cy - seg.studioTopY;
      const missingTop = Math.max(0, Math.round((topGap - rowH * 0.5) / rowH));
      for (let m = 0; m < missingTop; m++) finalIds.push("(unclear)");

      for (let i = 0; i < rawItems.length; i++) {
        if (i > 0) {
          const gap = rawItems[i].cy - rawItems[i - 1].cy;
          const missingMid = Math.max(0, Math.round(gap / rowH) - 1);
          for (let m = 0; m < missingMid; m++) finalIds.push("(unclear)");
        }
        finalIds.push(rawItems[i].id);
      }

      // Missing rows below the last OCR item
      const botGap = seg.studioBottomY - rawItems[rawItems.length - 1].cy;
      const missingBot = Math.max(0, Math.round((botGap - rowH * 0.5) / rowH));
      for (let m = 0; m < missingBot; m++) finalIds.push("(unclear)");
    } else {
      finalIds.push(targetId);
    }

    const exactIdx = finalIds.indexOf(targetId);
    const total = (finalIds.length >= 2 ? finalIds.length : seg.totalPeople) || "?";
    const posNum = exactIdx !== -1 ? exactIdx + 1 : seg.position;
    const pos = posNum ? ordinal(posNum) : "?";
    const headline = {
      total,
      pos,
      fallback: `You're on (header not detected) ${pos} in order out of ${total} people`,
    };

    const metaMsg = fuzzyFrom
      ? `Closest OCR match ("${fuzzyFrom}" → ${targetId}) due to low-res/glare — verify the green box on the preview.`
      : "Processed locally in your browser (blue = studio header, green = your ID).";

    renderResult(
      "success",
      headline,
      metaMsg,
      finalIds,
      targetId,
      studioCropUrl
    );
  } catch (err) {
    renderResult(
      "error",
      "Could not process the photo locally.",
      err instanceof Error ? err.message : ""
    );
  } finally {
    setStatus("");
    submitBtn.disabled = false;
    submitBtn.querySelector(".btn-text").textContent = "Re-check Photo";
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  runCheck();
});

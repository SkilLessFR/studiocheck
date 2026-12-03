const setupCard = document.getElementById("setup-card");
const setupForm = document.getElementById("setup-form");
const checkerCard = document.getElementById("checker-card");
const form = document.getElementById("check-form");
const savedIdValue = document.getElementById("saved-id-value");
const changeIdBtn = document.getElementById("change-id-btn");
const idInput = document.getElementById("user-id");
const idError = document.getElementById("id-error");
const uploadFieldWrap = document.getElementById("upload-field-wrap");
const photoInput = document.getElementById("photo-input");
const photoError = document.getElementById("photo-error");
const dropzone = document.getElementById("dropzone");
const fileNameEl = document.getElementById("file-name");
const previewWrap = document.getElementById("preview-wrap");
const previewImg = document.getElementById("preview-img");
const previewMeta = document.getElementById("preview-meta");
const clearPhotoBtn = document.getElementById("clear-photo");
const submitBtn = document.getElementById("submit-btn");
const statusText = document.getElementById("status-text");
const resultSection = document.getElementById("result-section");

const SAVED_ID_KEY = "studiocheck_saved_id";

let savedId = "";
let selectedFile = null;
let previewObjectUrl = null;
let idTouched = false;
let ocrWorkersPromise = null;
let cachedPreprocess = null; // { file, canvas, ctx, width, height }
let cachedScanAll = null; // { file, allStripsPromise }
let workersBusyPromise = Promise.resolve();
let activeScanId = 0;

const IS_MOBILE =
  /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "") ||
  (navigator.maxTouchPoints > 1 && window.innerWidth <= 1024);

function releaseCanvas(c) {
  if (!c) return;
  c.width = 0;
  c.height = 0;
}

// The OCR canvas is deliberately capped (see preprocessPhoto) for speed and iOS memory.
// Everything the user *sees* (preview, annotated image, studio crop) is built from a
// separate full-resolution copy. iOS Safari's hard canvas limit is ~16.7M pixels.
const MAX_DISPLAY_PIXELS = 16000000;

function releasePreprocess(pp) {
  if (!pp) return;
  releaseCanvas(pp.canvas);
  if (pp.source && pp.source !== pp.canvas) {
    if (typeof pp.source.close === "function") pp.source.close();
    else releaseCanvas(pp.source);
  }
}

function formatBytes(bytes) {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.round(bytes / 1024)} KB`;
}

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
 * Fallback CPU contrast stretch + mild 3x3 sharpen if CanvasRenderingContext2D.filter is unavailable.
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
  let acc = 0;
  let minLum = 0;
  let maxLum = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= totalPixels * 0.01) {
      minLum = i;
      break;
    }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc >= totalPixels * 0.01) {
      maxLum = i;
      break;
    }
  }

  const scale = 255 / Math.max(32, maxLum - minLum);
  const stretched = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    stretched[i] = Math.min(255, Math.max(0, (src[i] - minLum) * scale));
    stretched[i + 1] = Math.min(255, Math.max(0, (src[i + 1] - minLum) * scale));
    stretched[i + 2] = Math.min(255, Math.max(0, (src[i + 2] - minLum) * scale));
    stretched[i + 3] = 255;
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

async function preprocessPhoto(file) {
  if (cachedPreprocess && cachedPreprocess.file === file) {
    return cachedPreprocess;
  }

  const bitmap = await createImageBitmap(file);
  const srcW = bitmap.width;
  const srcH = bitmap.height;
  // OCR working size only. The displayed image uses the full-resolution copy below.
  const maxDim = IS_MOBILE ? 1400 : 1600;
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  if ("filter" in ctx) {
    ctx.filter = "contrast(1.15) brightness(1.01)";
    ctx.drawImage(bitmap, 0, 0, width, height);
    ctx.filter = "none";
  } else {
    ctx.drawImage(bitmap, 0, 0, width, height);
    enhanceImageData(ctx, width, height);
  }

  // Full-resolution, unfiltered copy for preview / annotated image / studio crop.
  let source = bitmap;
  let sourceW = srcW;
  let sourceH = srcH;
  if (srcW * srcH > MAX_DISPLAY_PIXELS) {
    const s = Math.sqrt(MAX_DISPLAY_PIXELS / (srcW * srcH));
    sourceW = Math.max(1, Math.round(srcW * s));
    sourceH = Math.max(1, Math.round(srcH * s));
    const big = document.createElement("canvas");
    big.width = sourceW;
    big.height = sourceH;
    const bctx = big.getContext("2d");
    bctx.imageSmoothingQuality = "high";
    bctx.drawImage(bitmap, 0, 0, sourceW, sourceH);
    bitmap.close();
    source = big;
  }

  cachedPreprocess = {
    file,
    canvas,
    ctx,
    width,
    height,
    source,
    sourceW,
    sourceH,
    k: sourceW / width, // full-res pixels per OCR pixel
    origW: srcW,
    origH: srcH,
  };
  return cachedPreprocess;
}

function setPreview(url, metaText) {
  if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
  previewObjectUrl = url;
  previewImg.src = url;
  previewMeta.textContent = metaText;
  previewWrap.hidden = false;
}

// Shows the untouched original file (no re-encoding, no downscaling).
function showOriginalPreview(pp) {
  setPreview(
    URL.createObjectURL(pp.file),
    `(${pp.origW}×${pp.origH}, ${formatBytes(pp.file.size)})`
  );
}

function showCanvasPreview(canvas, releaseAfter = false, quality = 0.95) {
  const w = canvas.width;
  const h = canvas.height;
  canvas.toBlob(
    (blob) => {
      if (releaseAfter) releaseCanvas(canvas);
      if (!blob) return;
      setPreview(URL.createObjectURL(blob), `(${w}×${h}, ${formatBytes(blob.size)})`);
    },
    "image/jpeg",
    quality
  );
}

function handleFileSelection(file) {
  if (!file) return;
  selectedFile = file;
  cachedPreprocess = null;
  cachedScanAll = null;
  fileNameEl.textContent = file.name;
  validatePhoto();
  uploadFieldWrap.hidden = true;
  submitBtn.hidden = false;
  runCheck();
}

function clearPhoto() {
  activeScanId++;
  selectedFile = null;
  releasePreprocess(cachedPreprocess);
  cachedPreprocess = null;
  cachedScanAll = null;
  uploadFieldWrap.hidden = false;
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

/**
 * Boots up to 4 parallel Tesseract.js workers configured once at init for pure
 * numeric recognition (no English dictionary DAWG overhead).
 */
function getOcrWorkers() {
  if (ocrWorkersPromise) return ocrWorkersPromise;
  ocrWorkersPromise = (async () => {
    if (!window.Tesseract) {
      throw new Error("OCR engine failed to load. Check your internet connection and reload.");
    }
    const opts = {
      langPath: "https://tessdata.projectnaptha.com/4.0.0_fast",
      logger: () => {},
    };
    const initConfig = {
      load_system_dawg: "0",
      load_freq_dawg: "0",
    };
    // Cap at 2 workers on mobile (iOS Safari crashes with 4 WASM workers due to RAM limits)
    const maxWorkers = IS_MOBILE ? 2 : 3;
    const count = Math.min(maxWorkers, Math.max(1, navigator.hardwareConcurrency || 2));
    const workers = await Promise.all(
      Array.from({ length: count }, () =>
        window.Tesseract.createWorker("eng", 1, opts, initConfig)
      )
    );
    await Promise.all(
      workers.map((w) =>
        w.setParameters({
          tessedit_char_whitelist: "0123456789",
          tessedit_pageseg_mode: "11",
        })
      )
    );
    return workers;
  })();
  return ocrWorkersPromise;
}

// Pre-warm OCR workers & register Service Worker for offline/instant repeat loads
window.addEventListener("load", () => {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  setTimeout(() => {
    getOcrWorkers().catch(() => {
      ocrWorkersPromise = null;
    });
  }, 200);
});

function detectBlueCast(ctx, width, height) {
  const x0 = Math.floor(width * 0.2);
  const y0 = Math.floor(height * 0.2);
  const sw = Math.max(1, Math.floor(width * 0.6));
  const sh = Math.max(1, Math.floor(height * 0.6));
  const data = ctx.getImageData(x0, y0, sw, sh).data;
  let rSum = 0;
  let bSum = 0;
  let n = 0;
  for (let y = 0; y < sh; y += 8) {
    const row = y * sw * 4;
    for (let x = 0; x < sw; x += 8) {
      const idx = row + x * 4;
      rSum += data[idx];
      bSum += data[idx + 2];
      n++;
    }
  }
  return n > 0 && bSum / n - rSum / n > 20;
}

async function scanRegion(canvas, worker, sx, sy, regWidth, regHeight, upscale, blueFilter = false) {
  const maxTileSide = IS_MOBILE ? 1800 : 2200;
  const safeScale = Math.min(upscale, maxTileSide / Math.max(regWidth, regHeight));
  const stripCanvas = document.createElement("canvas");
  stripCanvas.width = Math.max(1, Math.round(regWidth * safeScale));
  stripCanvas.height = Math.max(1, Math.round(regHeight * safeScale));
  const stripCtx = stripCanvas.getContext("2d", { willReadFrequently: blueFilter });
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

  if (blueFilter) {
    // Drop heavy blue-channel cast and contrast-stretch to pure grayscale
    const imgData = stripCtx.getImageData(0, 0, stripCanvas.width, stripCanvas.height);
    const d = imgData.data;
    const total = stripCanvas.width * stripCanvas.height;
    const gray = new Uint8Array(total);
    const hist = new Uint32Array(256);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const lum = Math.round(d[i] * 0.45 + d[i + 1] * 0.55);
      gray[p] = lum;
      hist[lum]++;
    }
    let acc = 0;
    let minL = 0;
    let maxL = 255;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= total * 0.02) {
        minL = i;
        break;
      }
    }
    acc = 0;
    for (let i = 255; i >= 0; i--) {
      acc += hist[i];
      if (acc >= total * 0.02) {
        maxL = i;
        break;
      }
    }
    const sc = 255 / Math.max(30, maxL - minL);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const v = Math.min(255, Math.max(0, Math.round((gray[p] - minL) * sc)));
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v;
    }
    stripCtx.putImageData(imgData, 0, 0);
  }

  try {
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
  } finally {
    // Free canvas backing store immediately to prevent iOS Safari WebKit OOM crashes
    releaseCanvas(stripCanvas);
  }
}

/**
 * Runs a batch of worker tasks in parallel and resolves as soon as the FIRST
 * worker finds targetId, without waiting for slower workers in the batch.
 */
function raceBatchForTarget(tasks, targetId) {
  return new Promise((resolve) => {
    let remaining = tasks.length;
    let settled = false;
    const allResults = new Array(tasks.length);

    tasks.forEach((taskPromise, idx) => {
      taskPromise
        .then((words) => {
          allResults[idx] = words;
          if (!settled) {
            const match = words.find((w) => w.id === targetId);
            if (match) {
              settled = true;
              resolve({ match, halfWords: words, workerIdx: idx, allDone: Promise.all(tasks) });
              return;
            }
          }
        })
        .catch(() => {
          allResults[idx] = [];
        })
        .finally(() => {
          remaining--;
          if (remaining === 0 && !settled) {
            settled = true;
            resolve({ match: null, allResults });
          }
        });
    });
  });
}

async function findTargetIdBox(file, canvas, targetId) {
  // Wait for any previous early-exit background workers to finish before reusing them
  await workersBusyPromise.catch(() => {});

  const workers = await getOcrWorkers();
  const nWorkers = workers.length;
  const { width, height } = canvas;
  const isLowRes = width < 1150 || height < 750;
  const fastUpscale = isLowRes ? 2.0 : width >= 1400 ? 1.1 : 1.35;
  const fallbackUpscale = isLowRes ? 2.8 : 2.1;

  // Check cached strips first (instant repeat checks on the same photo)
  if (cachedScanAll && cachedScanAll.file === file) {
    const cachedStrips = await cachedScanAll.allStripsPromise;
    for (const halfWords of cachedStrips) {
      const match = halfWords.find((w) => w.id === targetId);
      if (match) return { box: match, halfWords, idleWorker: workers[0] };
    }
  }

  // Pass 1 (Fast): split across available workers & return on first match
  setStatus(`Scanning board for ID ${targetId}…`);
  const stripW = Math.round(width * (nWorkers >= 3 ? 0.38 : 0.54));
  const stepX = nWorkers > 1 ? Math.round((width - stripW) / (nWorkers - 1)) : 0;
  const fastTasks = workers.map((worker, idx) => {
    const sx = idx === nWorkers - 1 ? width - stripW : idx * stepX;
    return scanRegion(canvas, worker, sx, 0, stripW, height, fastUpscale);
  });

  const allFastPromise = Promise.all(fastTasks).catch(() => []);
  workersBusyPromise = allFastPromise;
  cachedScanAll = { file, allStripsPromise: allFastPromise };

  const fastRace = await raceBatchForTarget(fastTasks, targetId);
  if (fastRace.match) {
    return {
      box: fastRace.match,
      halfWords: fastRace.halfWords,
      idleWorker: workers[fastRace.workerIdx],
    };
  }

  // Pass 2 (Focused): 3x2 overlapping tiles (true ~2.8x inside 1800px cap) + auto blue-cast filter
  const useBlue = detectBlueCast(canvas.getContext("2d"), width, height);
  const fTileW = Math.round(width * 0.38);
  const fTileH = Math.round(height * 0.56);
  const fStepX = Math.round((width - fTileW) / 2);
  const fXs = [0, fStepX, width - fTileW];
  const fYs = [0, height - fTileH];
  const focusedTiles = [];
  for (const ty of fYs) {
    for (const tx of fXs) {
      focusedTiles.push({ tx, ty });
    }
  }

  for (let i = 0; i < focusedTiles.length; i += nWorkers) {
    await workersBusyPromise.catch(() => {});
    const batch = focusedTiles.slice(i, i + nWorkers);
    setStatus(
      `Focused scan (${Math.min(i + nWorkers, focusedTiles.length)}/${focusedTiles.length}) for ID ${targetId}…`
    );
    const tasks = batch.map((t, idx) =>
      scanRegion(canvas, workers[idx], t.tx, t.ty, fTileW, fTileH, 2.8, useBlue)
    );
    workersBusyPromise = Promise.all(tasks).catch(() => []);
    const hit = await raceBatchForTarget(tasks, targetId);
    if (hit.match) {
      return {
        box: hit.match,
        halfWords: hit.halfWords,
        idleWorker: workers[hit.workerIdx],
      };
    }
  }

  // Pass 3 (Deep): 4x2 overlapping tiles without blue-filter (rescues bright yellow cells on blue screens)
  const tileW = Math.round(width * 0.3);
  const tileH = Math.round(height * 0.56);
  const narrowStep = Math.round((width - tileW) / 3);
  const tileXs = [0, narrowStep, narrowStep * 2, width - tileW];
  const tileYs = [0, height - tileH];
  const deepTiles = [];
  for (const ty of tileYs) {
    for (const tx of tileXs) {
      deepTiles.push({ tx, ty });
    }
  }

  for (let i = 0; i < deepTiles.length; i += nWorkers) {
    await workersBusyPromise.catch(() => {});
    const batch = deepTiles.slice(i, i + nWorkers);
    setStatus(
      `Deep-scanning tiles (${Math.min(i + nWorkers, deepTiles.length)}/${deepTiles.length}) for ID ${targetId}…`
    );
    const tasks = batch.map((t, idx) =>
      scanRegion(canvas, workers[idx], t.tx, t.ty, tileW, tileH, 4, false)
    );
    workersBusyPromise = Promise.all(tasks).catch(() => []);
    const hit = await raceBatchForTarget(tasks, targetId);
    if (hit.match) {
      return {
        box: hit.match,
        halfWords: hit.halfWords,
        idleWorker: workers[hit.workerIdx],
      };
    }
  }

  return null;
}

function classifyPixel(r, g, b, cellLum = 170) {
  const lum = (r * 77 + g * 150 + b * 29) >> 8;
  const maxC = Math.max(r, g, b);

  if (lum >= cellLum * 0.72 || (maxC > 150 && r > 110 && g > 110)) {
    return "light";
  }
  if (lum >= 20 || (b >= r + 15 && b >= 40) || (r >= b + 20 && r >= 60)) {
    return "header";
  }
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

  const centerLocal = Math.round(cx) - xStart;
  const skipHalf = Math.max(4, Math.floor(boxW * 0.45));
  const edgeIndices = [];
  for (let x = 0; x < spanW; x++) {
    if (Math.abs(x - centerLocal) >= skipHalf) {
      edgeIndices.push(x);
    }
  }
  const activeIndices =
    edgeIndices.length >= 4 ? edgeIndices : Array.from({ length: spanW }, (_, i) => i);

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

function segmentStudioColumn(ctx, width, height, box, cellLum) {
  const halfSpan = Math.max(22, Math.round(box.boxW * 1.25));
  const profile = sampleRowProfile(ctx, width, height, box.cx, halfSpan, cellLum, box.boxW);
  for (let py = Math.max(0, Math.floor(box.y0)); py <= Math.min(height - 1, Math.ceil(box.y1)); py++) {
    profile[py] = "light";
  }
  const estRowH = Math.max(14, Math.round(box.boxH * 1.95));
  const minHdrRun = Math.max(4, Math.round(estRowH * 0.35));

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
      if (run >= minHdrRun) {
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
      if (run >= minHdrRun) {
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

  let position = finalRows.findIndex((r) => box.cy >= r.y0 - 3 && box.cy <= r.y1 + 3);
  if (position === -1 && finalRows.length > 0) {
    let bestDist = Infinity;
    finalRows.forEach((r, idx) => {
      const d = Math.abs((r.y0 + r.y1) / 2 - box.cy);
      if (d < bestDist) {
        bestDist = d;
        position = idx;
      }
    });
  }

  return {
    headerBox: headerTopY !== null ? { y0: headerTopY, y1: headerBottomY } : null,
    studioTopY,
    studioBottomY,
    position: position !== -1 ? position + 1 : null,
    totalPeople: finalRows.length || null,
  };
}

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

/**
 * Walks left and right from (box.cx, headerBox) while tracking the header's moving
 * top/bottom edges so slanted or perspective-warped headers are followed accurately
 * across the full column width without drifting out of a flat horizontal band.
 */
function traceHeaderQuad(ctx, width, height, box, headerBox, cellLum) {
  if (!headerBox) return null;
  const maxHalf = Math.round(width / 10);
  const startX = Math.max(0, Math.min(width - 1, Math.round(box.cx)));
  const estH = Math.max(8, headerBox.y1 - headerBox.y0 + 1);
  const maxDriftY = Math.max(24, Math.round(estH * 2.5));

  const bandY0 = Math.max(0, headerBox.y0 - maxDriftY);
  const bandY1 = Math.min(height - 1, headerBox.y1 + maxDriftY);
  const bandH = bandY1 - bandY0 + 1;
  const bandX0 = Math.max(0, startX - maxHalf);
  const bandX1 = Math.min(width - 1, startX + maxHalf);
  const bandW = bandX1 - bandX0 + 1;
  const data = ctx.getImageData(bandX0, bandY0, bandW, bandH).data;

  const isHdr = (lx, ly) => {
    const p = (ly * bandW + lx) * 4;
    return classifyPixel(data[p], data[p + 1], data[p + 2], cellLum) === "header";
  };

  // Measure header [top, bot] at local x around previous [prevTop, prevBot]
  // Uses outermost header pixels so white text inside the bar doesn't break the span.
  const probeCol = (lx, prevTop, prevBot) => {
    const searchTop = Math.max(0, prevTop - 3);
    const searchBot = Math.min(bandH - 1, prevBot + 3);
    let first = -1;
    let last = -1;
    let hdrCount = 0;
    for (let ly = searchTop; ly <= searchBot; ly++) {
      if (isHdr(lx, ly)) {
        if (first === -1) first = ly;
        last = ly;
        hdrCount++;
      }
    }
    const span = last - first + 1;
    const expectedMin = Math.max(4, Math.floor(estH * 0.4));
    if (first === -1 || span < expectedMin || hdrCount < Math.max(3, Math.floor(estH * 0.25))) {
      return null;
    }
    // Reject sudden height explosion if column bled vertically into a dark empty region
    if (span > estH * 1.85) {
      return null;
    }
    return { top: first, bot: last };
  };

  const centerLX = startX - bandX0;
  const initTop = headerBox.y0 - bandY0;
  const initBot = headerBox.y1 - bandY0;

  const samples = [{ x: startX, top: headerBox.y0, bot: headerBox.y1 }];

  // Walk left following the slanted header contour
  let curTop = initTop;
  let curBot = initBot;
  let leftX = startX;
  let missRun = 0;
  for (let lx = centerLX - 1; lx >= 0; lx--) {
    const hit = probeCol(lx, curTop, curBot);
    if (hit) {
      curTop = hit.top;
      curBot = hit.bot;
      leftX = bandX0 + lx;
      missRun = 0;
      samples.push({ x: leftX, top: bandY0 + curTop, bot: bandY0 + curBot });
    } else {
      missRun++;
      if (missRun >= 3) break;
    }
  }

  // Walk right following the slanted header contour
  curTop = initTop;
  curBot = initBot;
  let rightX = startX;
  missRun = 0;
  for (let lx = centerLX + 1; lx < bandW; lx++) {
    const hit = probeCol(lx, curTop, curBot);
    if (hit) {
      curTop = hit.top;
      curBot = hit.bot;
      rightX = bandX0 + lx;
      missRun = 0;
      samples.push({ x: rightX, top: bandY0 + curTop, bot: bandY0 + curBot });
    } else {
      missRun++;
      if (missRun >= 3) break;
    }
  }

  // Sanity clamp width to column range
  const minW = Math.round(box.boxW * 2.2);
  const maxW = Math.round(width / 9.5);
  if (rightX - leftX < minW) {
    leftX = Math.max(0, Math.round(startX - minW / 2));
    rightX = Math.min(width - 1, Math.round(startX + minW / 2));
  } else if (rightX - leftX > maxW) {
    leftX = Math.max(0, Math.round(startX - maxW / 2));
    rightX = Math.min(width - 1, Math.round(startX + maxW / 2));
  }

  // Fit robust linear top & bottom edges using ordinary least squares on inner 80% of samples
  samples.sort((a, b) => a.x - b.x);
  const trim = Math.floor(samples.length * 0.1);
  const core = samples.length >= 10 ? samples.slice(trim, samples.length - trim) : samples;

  const fitLine = (pts, key) => {
    if (pts.length < 2) {
      const y = pts[0] ? pts[0][key] : key === "top" ? headerBox.y0 : headerBox.y1;
      return () => y;
    }
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (const p of pts) {
      sx += p.x;
      sy += p[key];
      sxx += p.x * p.x;
      sxy += p.x * p[key];
    }
    const n = pts.length;
    const denom = n * sxx - sx * sx;
    if (Math.abs(denom) < 1e-6) {
      const avgY = sy / n;
      return () => avgY;
    }
    const m = (n * sxy - sx * sy) / denom;
    const b = (sy - m * sx) / n;
    return (x) => m * x + b;
  };

  const topAt = fitLine(core, "top");
  const botAt = fitLine(core, "bot");

  const clampY = (y) => Math.max(0, Math.min(height - 1, Math.round(y)));
  return {
    left: leftX,
    right: rightX,
    colWidth: rightX - leftX + 1,
    yTopL: clampY(topAt(leftX)),
    yBotL: clampY(botAt(leftX)),
    yTopR: clampY(topAt(rightX)),
    yBotR: clampY(botAt(rightX)),
  };
}

/**
 * Unwarps both tilt and perspective trapezoid taper slice-by-slice into a
 * perfectly level, rectangular 3x upscaled studio header screenshot.
 */
function cropStudioHeaderDataUrl(pp, headerQuad) {
  if (!headerQuad) return null;
  const { source, height: ocrH, k } = pp;
  const { left, right, yTopL, yBotL, yTopR, yBotR } = headerQuad;
  const sw = Math.max(10, right - left + 1);
  const hL = Math.max(6, yBotL - yTopL + 1);
  const hR = Math.max(6, yBotR - yTopR + 1);
  const sh = Math.round((hL + hR) / 2);

  // Sample from the full-resolution image; output at native resolution (min 3x of OCR size).
  const upscale = Math.min(Math.max(3, k), 2400 / sw);
  const outW = Math.max(1, Math.round(sw * upscale));
  const outH = Math.max(1, Math.round(sh * upscale));
  const hCanvas = document.createElement("canvas");
  hCanvas.width = outW;
  hCanvas.height = outH;
  const hCtx = hCanvas.getContext("2d");
  hCtx.imageSmoothingEnabled = true;
  hCtx.imageSmoothingQuality = "high";

  for (let i = 0; i < sw; i++) {
    const t = sw > 1 ? i / (sw - 1) : 0;
    const y0 = Math.max(0, yTopL + t * (yTopR - yTopL) - 1);
    const y1 = Math.min(ocrH, yBotL + t * (yBotR - yBotL) + 1);
    const sliceH = Math.max(1, y1 - y0);
    hCtx.drawImage(
      source,
      (left + i) * k,
      y0 * k,
      1.5 * k,
      sliceH * k,
      i * upscale,
      0,
      upscale + 0.5,
      outH
    );
  }

  const dataUrl = hCanvas.toDataURL("image/png");
  releaseCanvas(hCanvas);
  return dataUrl;
}

async function readStudioColumnIds(canvas, studioTopY, studioBottomY, colBounds, worker) {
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

  const cImg = cCtx.getImageData(pad, pad, sw * upscale, sh * upscale);
  const cd = cImg.data;
  for (let i = 0; i < cd.length; i += 4) {
    const lum = (cd[i] * 77 + cd[i + 1] * 150 + cd[i + 2] * 29) >> 8;
    cd[i] = lum;
    cd[i + 1] = lum;
    cd[i + 2] = lum;
  }
  cCtx.putImageData(cImg, pad, pad);

  try {
    await worker.setParameters({ tessedit_pageseg_mode: "6" });
    let { data } = await worker.recognize(cCanvas);
    let items = [];
    for (const line of data?.lines || []) {
      const digits = (line.text || "").replace(/\D/g, "");
      if (digits.length >= 3) {
        const cy = sy + ((line.bbox.y0 + line.bbox.y1) / 2 - pad) / upscale;
        items.push({ id: digits, cy });
      }
    }

    await worker.setParameters({ tessedit_pageseg_mode: "11" });
    if (items.length <= 1) {
      ({ data } = await worker.recognize(cCanvas));
      items = [];
      for (const w of data?.words || []) {
        const digits = (w.text || "").replace(/\D/g, "");
        if (digits.length >= 3) {
          const cy = sy + ((w.bbox.y0 + w.bbox.y1) / 2 - pad) / upscale;
          items.push({ id: digits, cy });
        }
      }
      items.sort((a, b) => a.cy - b.cy);
    }

    return items;
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: "11" }).catch(() => {});
    releaseCanvas(cCanvas);
  }
}

function drawMatchOverlay(pp, box, headerQuad) {
  const { source, sourceW, sourceH, k } = pp;
  const out = document.createElement("canvas");
  out.width = sourceW;
  out.height = sourceH;
  const ctx = out.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, sourceW, sourceH);

  // Detection coordinates are in OCR-canvas pixels; scale them to the full-res image.
  ctx.lineWidth = Math.max(3, 4 * k);
  if (headerQuad) {
    ctx.strokeStyle = "#3b82f6";
    ctx.beginPath();
    ctx.moveTo(headerQuad.left * k, headerQuad.yTopL * k);
    ctx.lineTo(headerQuad.right * k, headerQuad.yTopR * k);
    ctx.lineTo(headerQuad.right * k, headerQuad.yBotR * k);
    ctx.lineTo(headerQuad.left * k, headerQuad.yBotL * k);
    ctx.closePath();
    ctx.stroke();
  }

  ctx.strokeStyle = "#10b981";
  ctx.strokeRect(
    (box.x0 - 6) * k,
    (box.y0 - 4) * k,
    (box.boxW + 12) * k,
    (box.boxH + 8) * k
  );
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

  resultSection.scrollIntoView({ behavior: "smooth", block: "start" });
}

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

document.addEventListener("paste", (e) => {
  if (checkerCard.hidden) return;
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        handleFileSelection(file);
        return;
      }
    }
  }
});

// Tap the preview to open it full-screen at native quality (pinch to zoom)
const lightbox = document.createElement("div");
lightbox.className = "lightbox";
lightbox.hidden = true;
const lightboxImg = document.createElement("img");
lightboxImg.alt = "Full-size preview";
lightbox.appendChild(lightboxImg);
document.body.appendChild(lightbox);

function closeLightbox() {
  lightbox.hidden = true;
  lightboxImg.removeAttribute("src");
}

previewImg.addEventListener("click", () => {
  if (!previewImg.getAttribute("src")) return;
  lightboxImg.src = previewImg.src;
  lightbox.hidden = false;
});
lightbox.addEventListener("click", closeLightbox);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !lightbox.hidden) closeLightbox();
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

  const scanId = ++activeScanId;
  const targetId = savedId;
  submitBtn.disabled = true;
  submitBtn.querySelector(".btn-text").textContent = "Analyzing photo…";

  try {
    setStatus("Preparing photo…");
    const pp = await preprocessPhoto(selectedFile);
    const { canvas, ctx, width, height } = pp;
    if (scanId !== activeScanId) return;

    // Show the original, full-quality file right away (no re-encoding)
    showOriginalPreview(pp);

    setStatus("Loading local OCR engine…");
    const scanHit = await findTargetIdBox(selectedFile, canvas, targetId);
    if (scanId !== activeScanId) return;

    if (!scanHit) {
      setStatus("");
      renderResult(
        "warn",
        `ID ${targetId} was not found on this photo.`,
        "Try taking a straighter, closer shot of the screen."
      );
      return;
    }

    const { box, halfWords, idleWorker } = scanHit;
    setStatus("Reading studio & order…");
    const cellLum = measureCellLuminance(ctx, width, height, box);
    const seg = segmentStudioColumn(ctx, width, height, box, cellLum);
    const headerQuad = traceHeaderQuad(ctx, width, height, box, seg.headerBox, cellLum);
    const colBounds = headerQuad
      ? { left: headerQuad.left, right: headerQuad.right, colWidth: headerQuad.colWidth }
      : detectColumnBounds(ctx, width, box, seg.headerBox, cellLum);

    const colHalfW = Math.max(colBounds.colWidth * 0.48, box.boxW * 0.9);
    const fromScan = halfWords
      .filter(
        (w) =>
          Math.abs(w.cx - box.cx) <= colHalfW &&
          w.cy >= seg.studioTopY - 2 &&
          w.cy <= seg.studioBottomY + 2
      )
      .sort((a, b) => a.cy - b.cy);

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

    const studioCropUrl = cropStudioHeaderDataUrl(pp, headerQuad);

    const columnItems =
      dedupedScan.length >= 2
        ? dedupedScan
        : await readStudioColumnIds(
            canvas,
            seg.studioTopY,
            seg.studioBottomY,
            colBounds,
            idleWorker
          );

    if (scanId !== activeScanId) return;

    const annotatedCanvas = drawMatchOverlay(pp, box, headerQuad);
    showCanvasPreview(annotatedCanvas, true, 0.95);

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
      const topGap = rawItems[0].cy - seg.studioTopY;
      const missingTop = Math.max(0, Math.round((topGap - rowH * 0.7) / rowH));
      for (let m = 0; m < missingTop; m++) finalIds.push("(unclear)");

      for (let i = 0; i < rawItems.length; i++) {
        if (i > 0) {
          const gap = rawItems[i].cy - rawItems[i - 1].cy;
          const missingMid = Math.max(0, Math.round(gap / rowH) - 1);
          for (let m = 0; m < missingMid; m++) finalIds.push("(unclear)");
        }
        finalIds.push(rawItems[i].id);
      }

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

    renderResult(
      "success",
      headline,
      "Blue = studio header · Green = your ID",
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
    if (scanId === activeScanId) {
      setStatus("");
      submitBtn.disabled = false;
      submitBtn.querySelector(".btn-text").textContent = "Re-check Photo";
    }
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  runCheck();
});

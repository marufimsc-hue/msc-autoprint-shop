/**
 * Passport Studio & A4 Sheet Composer
 * Pure client-side engine with zero backend dependencies:
 * - Accurate AI portrait background removal using Google MediaPipe Selfie Segmenter
 *   (loaded lazily via jsDelivr CDN, with smart edge-seeded fallback if offline)
 * - Solid background color fill (White, Sky Blue, Blue, Royal Blue, Grey, Red, Custom)
 * - Lighting adjustments (Brightness, Contrast, Warmth, Saturation)
 * - One-tap Auto Enhance (histogram luminance lift, contrast stretch & white balance)
 * - Exact physical Portrait A4 composition:
 *     * Passport Size Photo: 1.2" x 1.5" (30.48mm x 38.1mm), 6 photos per row (6 to 36)
 *     * ID Card: Front (top) + Back (bottom) centered cleanly with crisp border frames
 */
(function (global) {
  'use strict';

  const MEDIAPIPE_BUNDLE_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.17/vision_bundle.mjs';
  const MEDIAPIPE_WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.17/wasm';
  const SELFIE_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite';

  let segmenterPromise = null;

  async function loadImageSegmenter(onStatus) {
    if (segmenterPromise) return segmenterPromise;
    segmenterPromise = (async () => {
      if (onStatus) onStatus('Loading AI background remover...');
      const mod = await import(MEDIAPIPE_BUNDLE_URL);
      const { FilesetResolver, ImageSegmenter } = mod;
      const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
      return await ImageSegmenter.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: SELFIE_MODEL_URL,
          delegate: 'CPU'
        },
        runningMode: 'IMAGE',
        outputCategoryMask: false,
        outputConfidenceMasks: true
      });
    })().catch(err => {
      segmenterPromise = null;
      throw err;
    });
    return segmenterPromise;
  }

  /**
   * Bilinear sample of a 1D float mask array [w * h] at fractional coords (x, y).
   */
  function sampleMask(mask, mw, mh, x, y) {
    const cx = Math.max(0, Math.min(mw - 1, x));
    const cy = Math.max(0, Math.min(mh - 1, y));
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(mw - 1, x0 + 1);
    const y1 = Math.min(mh - 1, y0 + 1);
    const fx = cx - x0;
    const fy = cy - y0;
    const v00 = mask[y0 * mw + x0];
    const v10 = mask[y0 * mw + x1];
    const v01 = mask[y1 * mw + x0];
    const v11 = mask[y1 * mw + x1];
    return (
      v00 * (1 - fx) * (1 - fy) +
      v10 * fx * (1 - fy) +
      v01 * (1 - fx) * fy +
      v11 * fx * fy
    );
  }

  /**
   * Smooth soft-threshold feathering for natural hair/shoulder cutouts.
   */
  function smoothstep(edge0, edge1, x) {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0 || 1e-6)));
    return t * t * (3 - 2 * t);
  }

  /**
   * Offline fallback: edge-seeded background remover using border color distance.
   * Works when user has no internet / CDN is blocked.
   */
  function fallbackEdgeBackgroundMask(sourceCanvas) {
    const maxDim = 256;
    const scale = Math.min(1, maxDim / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(32, Math.round(sourceCanvas.width * scale));
    const h = Math.max(32, Math.round(sourceCanvas.height * scale));
    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    // Sample average background color from outer top & side borders
    let sr = 0, sg = 0, sb = 0, cnt = 0;
    const samplePx = (x, y) => {
      const idx = (y * w + x) * 4;
      sr += data[idx]; sg += data[idx + 1]; sb += data[idx + 2]; cnt++;
    };
    for (let x = 0; x < w; x += 2) {
      samplePx(x, 1);
      samplePx(x, 3);
    }
    for (let y = 0; y < Math.round(h * 0.65); y += 2) {
      samplePx(1, y);
      samplePx(w - 2, y);
    }
    const br = sr / cnt, bg = sg / cnt, bb = sb / cnt;

    const visited = new Uint8Array(w * h);
    const isBg = new Uint8Array(w * h);
    const queue = [];
    const distSq = (x, y) => {
      const i = (y * w + x) * 4;
      const dr = data[i] - br, dg = data[i + 1] - bg, db = data[i + 2] - bb;
      return dr * dr + dg * dg + db * db;
    };
    const tolSq = 48 * 48;

    const pushIfSeed = (x, y) => {
      const p = y * w + x;
      if (visited[p]) return;
      if (distSq(x, y) < tolSq * 1.6) {
        visited[p] = 1;
        isBg[p] = 1;
        queue.push(p);
      }
    };

    for (let x = 0; x < w; x++) pushIfSeed(x, 0);
    for (let y = 0; y < h; y++) {
      pushIfSeed(0, y);
      pushIfSeed(w - 1, y);
    }

    // Flood fill connected background region
    let head = 0;
    while (head < queue.length) {
      const p = queue[head++];
      const x = p % w;
      const y = (p - x) / w;
      const i0 = p * 4;
      const r0 = data[i0], g0 = data[i0 + 1], b0 = data[i0 + 2];

      const neighbors = [
        [x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]
      ];
      for (const [nx, ny] of neighbors) {
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const np = ny * w + nx;
        if (visited[np]) continue;
        // Protect core face center from over-removal
        const cx = (nx / w - 0.5) / 0.24;
        const cy = (ny / h - 0.42) / 0.28;
        if (cx * cx + cy * cy < 0.72) continue;

        const ni = np * 4;
        const dBase = distSq(nx, ny);
        const dr = data[ni] - r0, dg = data[ni + 1] - g0, db = data[ni + 2] - b0;
        const dStep = dr * dr + dg * dg + db * db;
        if (dBase < tolSq * 1.9 || dStep < 14 * 14) {
          visited[np] = 1;
          isBg[np] = 1;
          queue.push(np);
        }
      }
    }

    // Build feathered foreground float mask (1 = person, 0 = background)
    const mask = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) mask[i] = isBg[i] ? 0 : 1;
    // One box-blur pass for smooth edges
    const smooth = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) sum += mask[(y + dy) * w + (x + dx)];
        }
        smooth[y * w + x] = sum / 9;
      }
    }
    return { mask: smooth, width: w, height: h, engine: 'fallback' };
  }

  /**
   * Remove portrait background and return a smooth foreground float mask.
   * Returned mask values: 1.0 = person (keep), 0.0 = background (replace with color).
   */
  async function removeBackground(sourceCanvas, onStatus) {
    try {
      const seg = await loadImageSegmenter(onStatus);
      if (onStatus) onStatus('Detecting person & edges accurately...');

      const result = seg.segment(sourceCanvas);
      const confList = result.confidenceMasks;
      if (!confList || !confList.length) {
        throw new Error('Empty AI mask');
      }
      const maskObj = confList[0];
      const mw = maskObj.width;
      const mh = maskObj.height;
      const raw = maskObj.getAsFloat32Array();
      const mask = new Float32Array(raw.length);
      mask.set(raw);

      // Verify polarity: center of passport photo is ALWAYS the person, top corners are USUALLY background
      const cornerSamples = [
        mask[2 * mw + 2],
        mask[2 * mw + (mw - 3)],
        mask[Math.round(mh * 0.1) * mw + 2],
        mask[Math.round(mh * 0.1) * mw + (mw - 3)]
      ];
      const cornerAvg = cornerSamples.reduce((a, b) => a + b, 0) / cornerSamples.length;
      const centerAvg = (
        mask[Math.round(mh * 0.45) * mw + Math.round(mw * 0.5)] +
        mask[Math.round(mh * 0.55) * mw + Math.round(mw * 0.5)] +
        mask[Math.round(mh * 0.4) * mw + Math.round(mw * 0.45)] +
        mask[Math.round(mh * 0.4) * mw + Math.round(mw * 0.55)]
      ) / 4;

      // If corners look higher than center, invert so 1.0 is ALWAYS the person
      if (cornerAvg > centerAvg) {
        for (let i = 0; i < mask.length; i++) mask[i] = 1 - mask[i];
      }

      if (typeof maskObj.close === 'function') maskObj.close();
      return { mask, width: mw, height: mh, engine: 'mediapipe' };
    } catch (err) {
      console.warn('MediaPipe BG removal unavailable, using edge fallback:', err);
      if (onStatus) onStatus('Offline mode: using smart edge remover...');
      return fallbackEdgeBackgroundMask(sourceCanvas);
    }
  }

  /**
   * Analyze photo histogram & color balance and return optimal studio adjustments.
   */
  function computeAutoAdjust(canvas) {
    const sw = Math.min(200, canvas.width);
    const sh = Math.round((canvas.height / canvas.width) * sw);
    const tmp = document.createElement('canvas');
    tmp.width = sw;
    tmp.height = sh;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(canvas, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;

    const hist = new Uint32Array(256);
    let sumR = 0, sumG = 0, sumB = 0;
    const totalPx = sw * sh;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const lum = Math.min(255, Math.max(0, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
      hist[lum]++;
      sumR += r; sumG += g; sumB += b;
    }

    // Find 5th and 95th percentile luminance
    let cum = 0, p5 = 0, p50 = 128, p95 = 255;
    for (let i = 0; i < 256; i++) {
      cum += hist[i];
      if (cum <= totalPx * 0.05) p5 = i;
      if (cum <= totalPx * 0.50) p50 = i;
      if (cum <= totalPx * 0.95) p95 = i;
    }

    // Target clean, well-lit face brightness (~145 median luminance for printing!)
    const brightness = Math.max(-20, Math.min(34, Math.round((145 - p50) * 0.55)));
    const spread = Math.max(40, p95 - p5);
    const contrast = Math.max(-10, Math.min(28, Math.round(((195 - spread) / 195) * 32)));

    // Gentle warmth / white-balance nudge against overly bluish or overly yellow photos
    const avgR = sumR / totalPx;
    const avgB = sumB / totalPx;
    const warmth = Math.max(-14, Math.min(14, Math.round((avgB - avgR) * 0.18)));

    // Mild vibrancy boost so glossy photo prints pop naturally
    const saturation = 10;

    return { brightness, contrast, warmth, saturation };
  }

  function hexToRgb(hex) {
    const clean = String(hex || '#FFFFFF').replace('#', '').trim();
    const full = clean.length === 3
      ? clean.split('').map(c => c + c).join('')
      : clean.padEnd(6, 'F').slice(0, 6);
    const num = parseInt(full, 16);
    if (Number.isNaN(num)) return [255, 255, 255];
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }

  /**
   * Render final processed passport photo onto a fresh crisp canvas.
   */
  function renderProcessedPhoto(opts) {
    const {
      sourceCanvas,
      bgRemoved = false,
      alphaMask = null,
      maskW = 0,
      maskH = 0,
      bgColor = '#FFFFFF',
      edgeSmooth = 22, // 0..45 (controls soft feathering around hair)
      brightness = 0,  // -50..50
      contrast = 0,    // -50..50
      warmth = 0,      // -50..50
      saturation = 0   // -50..50
    } = opts;

    const w = sourceCanvas.width;
    const h = sourceCanvas.height;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    ctx.drawImage(sourceCanvas, 0, 0);

    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;

    const [bgR, bgG, bgB] = hexToRgb(bgColor);
    const useMask = Boolean(bgRemoved && alphaMask && maskW > 0 && maskH > 0);
    const featherHalf = 0.08 + (Math.max(0, Math.min(45, edgeSmooth)) / 100);
    const e0 = Math.max(0.05, 0.50 - featherHalf);
    const e1 = Math.min(0.95, 0.50 + featherHalf);

    // Precompute color math factors
    const bOff = brightness * 1.9;
    const cVal = contrast * 1.6;
    const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
    const satFactor = 1 + (saturation / 100) * 1.1;
    const warmR = warmth * 0.65;
    const warmB = -warmth * 0.65;

    for (let y = 0; y < h; y++) {
      const my = useMask ? (y / h) * (maskH - 1) : 0;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let r = d[i];
        let g = d[i + 1];
        let b = d[i + 2];

        // 1. Lighting, contrast, warmth, saturation applied to subject first
        if (brightness !== 0 || contrast !== 0 || warmth !== 0 || saturation !== 0) {
          r += bOff + warmR;
          g += bOff;
          b += bOff + warmB;

          r = cFactor * (r - 128) + 128;
          g = cFactor * (g - 128) + 128;
          b = cFactor * (b - 128) + 128;

          if (saturation !== 0) {
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            r = lum + (r - lum) * satFactor;
            g = lum + (g - lum) * satFactor;
            b = lum + (b - lum) * satFactor;
          }
        }

        r = r < 0 ? 0 : (r > 255 ? 255 : r);
        g = g < 0 ? 0 : (g > 255 ? 255 : g);
        b = b < 0 ? 0 : (b > 255 ? 255 : b);

        // 2. Alpha blend subject onto crisp solid background color (BG stays exact chosen color!)
        if (useMask) {
          const mx = (x / w) * (maskW - 1);
          const conf = sampleMask(alphaMask, maskW, maskH, mx, my);
          const alpha = smoothstep(e0, e1, conf);
          const inv = 1 - alpha;
          r = r * alpha + bgR * inv;
          g = g * alpha + bgG * inv;
          b = b * alpha + bgB * inv;
        }

        d[i] = r;
        d[i + 1] = g;
        d[i + 2] = b;
        d[i + 3] = 255;
      }
    }

    ctx.putImageData(imgData, 0, 0);
    return out;
  }

  /**
   * Compose exact physical Portrait A4 sheet (210mm x 297mm @ 240 DPI = 1984 x 2806 px)
   * Passport photo size: 1.2" x 1.5" (30.48mm x 38.10mm), 6 photos per row!
   * Supports 1 to 6 sets -> 6, 12, 18, 24, 30, 36 photos on ONE sheet with zero wasted paper.
   */
  function composePassportA4Sheet(photoCanvas, sets = 1, previewMode = false) {
    const dpi = previewMode ? 96 : 240;
    const mmToPx = mm => Math.round((mm / 25.4) * dpi);

    const sheetW = mmToPx(210);
    const sheetH = mmToPx(297);
    const photoW = mmToPx(30.48); // 1.2 inch
    const photoH = mmToPx(38.10); // 1.5 inch
    const cols = 6;
    const gapX = mmToPx(2.5);
    const gapY = mmToPx(3.5);
    const rowW = cols * photoW + (cols - 1) * gapX;
    const startX = Math.round((sheetW - rowW) / 2); // ~7.3mm safe left/right margin
    const startY = mmToPx(8); // 8mm safe top margin

    const safeSets = Math.max(1, Math.min(6, Math.round(Number(sets) || 1)));

    const canvas = document.createElement('canvas');
    canvas.width = sheetW;
    canvas.height = sheetH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, sheetW, sheetH);

    // Draw photos row by row from top to bottom
    for (let r = 0; r < safeSets; r++) {
      const y = startY + r * (photoH + gapY);
      for (let c = 0; c < cols; c++) {
        const x = startX + c * (photoW + gapX);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(photoCanvas, x, y, photoW, photoH);

        // Thin clean cut guide border around each passport photo
        ctx.strokeStyle = previewMode ? '#94a3b8' : '#cbd5e1';
        ctx.lineWidth = Math.max(1, Math.round(dpi / 200));
        ctx.strokeRect(x, y, photoW, photoH);
      }
    }

    // In preview ONLY, faintly mark the empty remaining sheet space so customers see why +6 saves paper!
    if (previewMode && safeSets < 6) {
      const usedBottom = startY + safeSets * photoH + (safeSets - 1) * gapY + mmToPx(6);
      if (usedBottom < sheetH - mmToPx(30)) {
        const availSets = 6 - safeSets;
        ctx.save();
        ctx.strokeStyle = '#e2e8f0';
        ctx.setLineDash([6, 6]);
        ctx.lineWidth = 1.5;
        ctx.strokeRect(startX, usedBottom, rowW, sheetH - usedBottom - mmToPx(12));
        ctx.setLineDash([]);
        ctx.fillStyle = '#94a3b8';
        ctx.font = `600 ${Math.round(dpi * 0.14)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const midY = (usedBottom + (sheetH - mmToPx(12))) / 2;
        ctx.fillText(`Space for +${availSets * 6} more photos`, sheetW / 2, midY - 8);
        ctx.font = `500 ${Math.round(dpi * 0.11)}px sans-serif`;
        ctx.fillText('Tap "+ Add 6 More" below to use full paper', sheetW / 2, midY + 12);
        ctx.restore();
      }
    }

    return canvas;
  }

  /**
   * Compose ID Card Front + Back on exact physical Portrait A4 sheet (210mm x 297mm).
   * Preserves crisp card aspect ratio with clean thin scissor borders.
   */
  function composeIdCardA4Sheet(frontCanvas, backCanvas, previewMode = false) {
    const dpi = previewMode ? 96 : 240;
    const mmToPx = mm => Math.round((mm / 25.4) * dpi);

    const sheetW = mmToPx(210);
    const sheetH = mmToPx(297);

    // Slightly generous standard Xerox ID card box (~105mm max width, 68mm max height) for crystal clarity
    // Keeps exact cropped aspect ratio inside the box!
    const maxCardW = mmToPx(110);
    const maxCardH = mmToPx(72);

    const canvas = document.createElement('canvas');
    canvas.width = sheetW;
    canvas.height = sheetH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, sheetW, sheetH);

    function drawCard(cardCanvas, centerY, label) {
      if (!cardCanvas) {
        if (previewMode) {
          const bw = mmToPx(92), bh = mmToPx(58);
          const bx = Math.round((sheetW - bw) / 2);
          const by = Math.round(centerY - bh / 2);
          ctx.save();
          ctx.strokeStyle = '#cbd5e1';
          ctx.setLineDash([6, 6]);
          ctx.lineWidth = 2;
          ctx.strokeRect(bx, by, bw, bh);
          ctx.setLineDash([]);
          ctx.fillStyle = '#94a3b8';
          ctx.font = `600 ${Math.round(dpi * 0.14)}px sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, sheetW / 2, centerY);
          ctx.restore();
        }
        return;
      }

      const ratio = Math.min(maxCardW / cardCanvas.width, maxCardH / cardCanvas.height);
      const dw = Math.round(cardCanvas.width * ratio);
      const dh = Math.round(cardCanvas.height * ratio);
      const dx = Math.round((sheetW - dw) / 2);
      const dy = Math.round(centerY - dh / 2);

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cardCanvas, dx, dy, dw, dh);

      // Subtle clean outline border around each card
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = Math.max(1, Math.round(dpi / 180));
      ctx.strokeRect(dx, dy, dw, dh);
    }

    if (frontCanvas && backCanvas) {
      drawCard(frontCanvas, mmToPx(86), 'Front Side');
      drawCard(backCanvas, mmToPx(182), 'Back Side');
    } else if (frontCanvas) {
      drawCard(frontCanvas, mmToPx(96), 'Front Side');
      drawCard(null, mmToPx(190), 'Back Side (Optional)');
    } else if (backCanvas) {
      drawCard(null, mmToPx(96), 'Front Side (Optional)');
      drawCard(backCanvas, mmToPx(190), 'Back Side');
    } else {
      drawCard(null, mmToPx(96), 'Front Side');
      drawCard(null, mmToPx(190), 'Back Side');
    }

    return canvas;
  }

  function canvasToJpegBlob(canvas, quality = 0.92) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        blob => (blob ? resolve(blob) : reject(new Error('Canvas export failed'))),
        'image/jpeg',
        quality
      );
    });
  }

  global.PassportStudio = {
    removeBackground,
    computeAutoAdjust,
    renderProcessedPhoto,
    composePassportA4Sheet,
    composeIdCardA4Sheet,
    canvasToJpegBlob
  };
})(window);

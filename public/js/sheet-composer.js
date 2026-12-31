/**
 * A4 Print-Ready Sheet Composer (300 DPI HTML5 Canvas).
 * Zero external dependencies — composes crisp print-ready A4 JPEG sheets directly in the browser:
 *
 * 1. ID Card Front & Back Sheet (A4 Portrait: 2480 × 3508 px @ 300 DPI)
 *    - Standard CR80 ID Card physical size: 3.37 in × 2.125 in (85.6 × 54 mm) -> 1011 × 638 px
 *    - Supports Top & Bottom (Vertical) or Side by Side (Horizontal)
 *
 * 2. Passport Size Photo Sheet (A4 Portrait: 2480 × 3508 px @ 300 DPI)
 *    - Exact physical size: 1.2 in × 1.5 in -> 360 × 450 px @ 300 DPI
 *    - Zero distortion (object-fit cover preserves exact 1.2:1.5 aspect ratio)
 *    - Clean grid with safe margins & subtle cutting borders (up to 30 photos on 1 A4 page!)
 */
(function (global) {
  'use strict';

  const DPI = 300;
  const A4_W = 2480; // 8.267 in @ 300 DPI
  const A4_H = 3508; // 11.693 in @ 300 DPI

  // Standard CR80 ID Card dimensions in inches (85.60 × 53.98 mm)
  const ID_W_IN = 3.37;
  const ID_H_IN = 2.125;

  // Exact Passport Photo dimensions requested by shop (1.2 × 1.5 inches)
  const PASSPORT_W_IN = 1.2;
  const PASSPORT_H_IN = 1.5;
  const PASSPORT_ASPECT = PASSPORT_W_IN / PASSPORT_H_IN; // 0.8 (4:5)

  function loadImg(src) {
    return new Promise((resolve, reject) => {
      if (!src) return resolve(null);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to load image for A4 sheet composition'));
      img.src = src;
    });
  }

  /**
   * Draw an image into target box preserving aspect ratio (cover = fill & center-crop, contain = fit inside).
   */
  function drawImageFitted(ctx, img, x, y, w, h, mode = 'contain') {
    const imgRatio = img.naturalWidth / img.naturalHeight;
    const boxRatio = w / h;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();

    if (mode === 'cover') {
      let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
      if (imgRatio > boxRatio) {
        sw = img.naturalHeight * boxRatio;
        sx = (img.naturalWidth - sw) / 2;
      } else {
        sh = img.naturalWidth / boxRatio;
        sy = (img.naturalHeight - sh) / 2;
      }
      ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
    } else {
      let dw = w, dh = h;
      if (imgRatio > boxRatio) {
        dh = w / imgRatio;
      } else {
        dw = h * imgRatio;
      }
      const dx = x + (w - dw) / 2;
      const dy = y + (h - dh) / 2;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x, y, w, h);
      ctx.drawImage(img, dx, dy, dw, dh);
    }
    ctx.restore();
  }

  function renderIdCardToCanvas(canvas, { frontImg, backImg, layout = 'vertical', showBorder = true, scaleFactor = 1.0 }) {
    canvas.width = A4_W;
    canvas.height = A4_H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, A4_W, A4_H);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // Determine card slot size (respect portrait/landscape orientation safely)
    const isHorizontal = layout === 'horizontal';
    const baseW = Math.round(ID_W_IN * DPI * scaleFactor);
    const baseH = Math.round(ID_H_IN * DPI * scaleFactor);
    const maxSafeW = isHorizontal ? Math.floor((A4_W - 220 - 110) / 2) : A4_W - 260;
    const cardW = Math.min(baseW, maxSafeW);
    const cardH = Math.round((cardW / baseW) * baseH);
    const gap = isHorizontal ? Math.round(0.38 * DPI) : Math.round(0.45 * DPI);

    const drawCardSlot = (img, x, y, label) => {
      if (img) {
        // Keep exact card aspect without distorting portrait cards if user rotated
        const fitMode = (img.naturalHeight > img.naturalWidth * 1.15) ? 'contain' : 'cover';
        drawImageFitted(ctx, img, x, y, cardW, cardH, fitMode);
      } else {
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(x, y, cardW, cardH);
        ctx.fillStyle = '#94a3b8';
        ctx.font = 'bold 44px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + cardW / 2, y + cardH / 2);
      }
      if (showBorder) {
        ctx.strokeStyle = '#64748b';
        ctx.lineWidth = 3;
        ctx.strokeRect(x, y, cardW, cardH);
      }
    };

    const hasBoth = Boolean(frontImg && backImg);
    if (isHorizontal && hasBoth) {
      const totalW = cardW * 2 + gap;
      const startX = Math.round((A4_W - totalW) / 2);
      const startY = Math.round(0.95 * DPI); // Upper area of A4 so paper stays neat
      drawCardSlot(frontImg, startX, startY, 'FRONT');
      drawCardSlot(backImg, startX + cardW + gap, startY, 'BACK');
    } else if (isHorizontal && !hasBoth) {
      const startX = Math.round((A4_W - cardW) / 2);
      const startY = Math.round(0.95 * DPI);
      drawCardSlot(frontImg || backImg, startX, startY, frontImg ? 'FRONT' : 'BACK');
    } else if (hasBoth) {
      const startX = Math.round((A4_W - cardW) / 2);
      const startY = Math.round(0.95 * DPI);
      drawCardSlot(frontImg, startX, startY, 'FRONT');
      drawCardSlot(backImg, startX, startY + cardH + gap, 'BACK');
    } else {
      const startX = Math.round((A4_W - cardW) / 2);
      const startY = Math.round(0.95 * DPI);
      drawCardSlot(frontImg || backImg, startX, startY, frontImg ? 'FRONT' : 'BACK');
    }
  }

  function getPassportGrid(count) {
    const safeCount = Math.max(1, Math.min(30, parseInt(count, 10) || 8));
    // Clean, balanced grids that fit comfortably within safe A4 margins (max 5 cols × 6 rows)
    const presetCols = {
      1: 1, 2: 2, 3: 3, 4: 4,
      5: 5, 6: 3, 8: 4, 9: 3,
      10: 5, 12: 4, 15: 5, 16: 4,
      18: 5, 20: 5, 24: 5, 25: 5, 30: 5
    };
    const cols = presetCols[safeCount] || Math.min(5, safeCount);
    const rows = Math.ceil(safeCount / cols);
    return { count: safeCount, cols, rows };
  }

  function renderPassportToCanvas(canvas, { photoImg, count = 8, showBorder = true }) {
    canvas.width = A4_W;
    canvas.height = A4_H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, A4_W, A4_H);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const photoW = Math.round(PASSPORT_W_IN * DPI); // 360 px exactly (1.2 in)
    const photoH = Math.round(PASSPORT_H_IN * DPI); // 450 px exactly (1.5 in)
    const gapX = Math.round(0.16 * DPI); // 48 px gap
    const gapY = Math.round(0.16 * DPI); // 48 px gap

    const grid = getPassportGrid(count);
    const rowWidth = grid.cols * photoW + (grid.cols - 1) * gapX;
    const startX = Math.round((A4_W - rowWidth) / 2);
    const startY = Math.round(0.45 * DPI); // Top-aligned with safe margin so remaining sheet can be reused

    let drawn = 0;
    for (let r = 0; r < grid.rows; r++) {
      const remaining = grid.count - drawn;
      const itemsInRow = Math.min(grid.cols, remaining);
      for (let c = 0; c < itemsInRow; c++) {
        const x = startX + c * (photoW + gapX);
        const y = startY + r * (photoH + gapY);

        if (photoImg) {
          drawImageFitted(ctx, photoImg, x, y, photoW, photoH, 'cover');
        } else {
          ctx.fillStyle = '#f1f5f9';
          ctx.fillRect(x, y, photoW, photoH);
          ctx.fillStyle = '#94a3b8';
          ctx.font = 'bold 28px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('1.2 × 1.5"', x + photoW / 2, y + photoH / 2);
        }

        if (showBorder) {
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = 2;
          ctx.strokeRect(x, y, photoW, photoH);
        }
        drawn++;
      }
    }
  }

  function canvasToJpegBlob(canvas, quality = 0.93) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        blob => (blob ? resolve(blob) : reject(new Error('Failed to generate A4 sheet'))),
        'image/jpeg',
        quality
      );
    });
  }

  global.SheetComposer = {
    DPI,
    A4_W,
    A4_H,
    ID_ASPECT: ID_W_IN / ID_H_IN,       // ~1.5859 (CR80 standard)
    PASSPORT_W_IN,
    PASSPORT_H_IN,
    PASSPORT_ASPECT,                     // 0.8 exactly (1.2 / 1.5)
    loadImg,
    getPassportGrid,
    renderIdCardToCanvas,
    renderPassportToCanvas,
    canvasToJpegBlob
  };
})(window);

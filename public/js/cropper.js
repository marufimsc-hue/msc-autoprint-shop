/**
 * Touch-friendly HTML5 Canvas Document Cropper & Rotator.
 * Supports:
 * - Freehand rectangle crop (A4 / ID Card)
 * - 4-Corner freehand perspective crop (straighten tilted ID Card photos!)
 * - Strictly locked aspect ratio crop (Passport 1.2 : 1.5 with face oval guide)
 * - 90-degree Left/Right rotation & high-res JPEG/Canvas export
 */
(function (global) {
  'use strict';

  class DocCropper {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.sourceImg = null;
      this.rotation = 0; // 0, 90, 180, 270
      this.aspectRatio = null; // null = free, or width/height (e.g. 1.2/1.5 = 0.8)
      this.cropMode = 'rect'; // 'rect' | 'quad'
      this.showFaceGuide = false;

      // Rectangle crop in normalized [0..1] coordinates of rotated image
      this.crop = { x: 0.03, y: 0.03, w: 0.94, h: 0.94 };
      // 4-Corner perspective quad in normalized [0..1] coordinates: [NW, NE, SE, SW]
      this.quad = [
        { x: 0.08, y: 0.08 },
        { x: 0.92, y: 0.08 },
        { x: 0.92, y: 0.92 },
        { x: 0.08, y: 0.92 }
      ];

      this.imgRect = { x: 0, y: 0, w: 0, h: 0 };
      this.dragState = null;
      this.dragMoved = false;
      this.dragStartSnap = null;

      // Auto-adjustment enhancement state & Undo history stack
      this.enhance = { active: false, brightness: 0, contrast: 0, warmth: 0, saturation: 0 };
      this.history = [];
      this.onHistoryChange = null;
      this._cachedCanvas = null;
      this._cachedKey = '';

      this._bindEvents();
    }

    _snapshot() {
      return {
        rotation: this.rotation,
        crop: { ...this.crop },
        quad: this.quad.map(q => ({ ...q })),
        cropMode: this.cropMode,
        aspectRatio: this.aspectRatio,
        enhance: { ...this.enhance }
      };
    }

    _pushHistory(snap = null) {
      const entry = snap || this._snapshot();
      this.history.push(entry);
      if (this.history.length > 30) this.history.shift();
      this._emitHistory();
    }

    _emitHistory() {
      if (typeof this.onHistoryChange === 'function') {
        this.onHistoryChange({
          canUndo: this.history.length > 0,
          count: this.history.length,
          enhanceActive: Boolean(this.enhance && this.enhance.active),
          cropMode: this.cropMode,
          aspectRatio: this.aspectRatio
        });
      }
    }

    canUndo() {
      return this.history.length > 0;
    }

    undo() {
      if (!this.history.length) return false;
      const prev = this.history.pop();
      this.rotation = prev.rotation;
      this.crop = { ...prev.crop };
      this.quad = prev.quad.map(q => ({ ...q }));
      this.cropMode = prev.cropMode;
      this.aspectRatio = prev.aspectRatio;
      this.enhance = { ...prev.enhance };
      this._invalidateCache();
      this.render();
      this._emitHistory();
      return true;
    }

    _invalidateCache() {
      this._cachedCanvas = null;
      this._cachedKey = '';
    }

    _getCacheKey() {
      const e = this.enhance;
      return `${this.rotation}|${e.active ? 1 : 0}|${e.brightness}|${e.contrast}|${e.warmth}|${e.saturation}`;
    }

    loadImage(src) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          this.sourceImg = img;
          this.rotation = 0;
          this.enhance = { active: false, brightness: 0, contrast: 0, warmth: 0, saturation: 0 };
          this.history = [];
          this._invalidateCache();
          this.resetCrop(false);
          this.render();
          this._emitHistory();
          resolve();
        };
        img.onerror = () => reject(new Error('Could not load image into editor'));
        img.src = src;
      });
    }

    getRotatedSize() {
      if (!this.sourceImg) return { w: 1, h: 1 };
      const swap = this.rotation === 90 || this.rotation === 270;
      return {
        w: swap ? this.sourceImg.naturalHeight : this.sourceImg.naturalWidth,
        h: swap ? this.sourceImg.naturalWidth : this.sourceImg.naturalHeight
      };
    }

    setCropMode(mode, recordHistory = true) {
      const next = mode === 'quad' ? 'quad' : 'rect';
      if (recordHistory && next !== this.cropMode) this._pushHistory();
      this.cropMode = next;
      if (this.cropMode === 'quad') {
        this.aspectRatio = null;
        // Initialize quad from current rect if user switched from rect
        const c = this.crop;
        this.quad = [
          { x: c.x, y: c.y },
          { x: c.x + c.w, y: c.y },
          { x: c.x + c.w, y: c.y + c.h },
          { x: c.x, y: c.y + c.h }
        ];
      }
      this.render();
      this._emitHistory();
    }

    rotate(deltaDeg) {
      this._pushHistory();
      this.rotation = (this.rotation + deltaDeg + 360) % 360;
      this._invalidateCache();
      this.resetCrop(false);
      this.render();
      this._emitHistory();
    }

    resetCrop(recordHistory = true) {
      if (recordHistory && this.sourceImg) {
        this._pushHistory();
      }
      if (recordHistory) {
        this.enhance = { active: false, brightness: 0, contrast: 0, warmth: 0, saturation: 0 };
        this._invalidateCache();
      }
      if (this.cropMode === 'quad') {
        this.quad = [
          { x: 0.06, y: 0.06 },
          { x: 0.94, y: 0.06 },
          { x: 0.94, y: 0.94 },
          { x: 0.06, y: 0.94 }
        ];
        this.render();
        this._emitHistory();
        return;
      }
      this.crop = { x: 0.02, y: 0.02, w: 0.96, h: 0.96 };
      if (this.aspectRatio) {
        this.applyAspect(this.aspectRatio);
      } else {
        this.render();
      }
      this._emitHistory();
    }

    setAspect(ratio) {
      const next = ratio || null;
      if (next !== this.aspectRatio) this._pushHistory();
      this.aspectRatio = next;
      if (this.aspectRatio) {
        this.cropMode = 'rect';
        this.applyAspect(this.aspectRatio);
      }
      this.render();
      this._emitHistory();
    }

    /**
     * Auto-adjust brightness, contrast, white balance, and vibrancy for crisp print output.
     * Samples the active crop region so surrounding desk/background doesn't skew exposure.
     */
    autoAdjust() {
      if (!this.sourceImg) return false;
      this._pushHistory();

      if (this.enhance.active) {
        this.enhance = { active: false, brightness: 0, contrast: 0, warmth: 0, saturation: 0 };
        this._invalidateCache();
        this.render();
        this._emitHistory();
        return false;
      }

      const { rotCanvas, rotSz } = this._renderRotatedSource(false);
      let bx, by, bw, bh;
      if (this.cropMode === 'quad') {
        const xs = this.quad.map(p => p.x);
        const ys = this.quad.map(p => p.y);
        bx = Math.max(0, Math.floor(Math.min(...xs) * rotSz.w));
        by = Math.max(0, Math.floor(Math.min(...ys) * rotSz.h));
        bw = Math.max(16, Math.min(rotSz.w - bx, Math.ceil((Math.max(...xs) - Math.min(...xs)) * rotSz.w)));
        bh = Math.max(16, Math.min(rotSz.h - by, Math.ceil((Math.max(...ys) - Math.min(...ys)) * rotSz.h)));
      } else {
        bx = Math.max(0, Math.floor(this.crop.x * rotSz.w));
        by = Math.max(0, Math.floor(this.crop.y * rotSz.h));
        bw = Math.max(16, Math.min(rotSz.w - bx, Math.ceil(this.crop.w * rotSz.w)));
        bh = Math.max(16, Math.min(rotSz.h - by, Math.ceil(this.crop.h * rotSz.h)));
      }

      const sw = Math.min(240, bw);
      const sh = Math.max(16, Math.round((bh / bw) * sw));
      const tmp = document.createElement('canvas');
      tmp.width = sw;
      tmp.height = sh;
      const tctx = tmp.getContext('2d');
      tctx.drawImage(rotCanvas, bx, by, bw, bh, 0, 0, sw, sh);
      const data = tctx.getImageData(0, 0, sw, sh).data;

      const hist = new Uint32Array(256);
      let sumR = 0, sumG = 0, sumB = 0;
      const total = sw * sh;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const lum = Math.min(255, Math.max(0, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
        hist[lum]++;
        sumR += r; sumG += g; sumB += b;
      }

      let cum = 0, p5 = 0, p50 = 128, p95 = 255;
      for (let i = 0; i < 256; i++) {
        cum += hist[i];
        if (cum <= total * 0.05) p5 = i;
        if (cum <= total * 0.50) p50 = i;
        if (cum <= total * 0.95) p95 = i;
      }

      const brightness = Math.max(-18, Math.min(34, Math.round((154 - p50) * 0.45)));
      const spread = Math.max(45, p95 - p5);
      const contrast = Math.max(4, Math.min(30, Math.round(((210 - spread) / 210) * 34) + 6));
      const avgR = sumR / total;
      const avgB = sumB / total;
      const warmth = Math.max(-14, Math.min(14, Math.round((avgB - avgR) * 0.16)));
      const saturation = 6;

      this.enhance = { active: true, brightness, contrast, warmth, saturation };
      this._invalidateCache();
      this.render();
      this._emitHistory();
      return true;
    }

    applyAspect(ratio) {
      const sz = this.getRotatedSize();
      const imgRatio = sz.w / sz.h;
      let w = 0.86;
      let h = (w * imgRatio) / ratio;
      if (h > 0.9) {
        h = 0.9;
        w = (h * ratio) / imgRatio;
      }
      if (w > 0.94) {
        w = 0.94;
        h = (w * imgRatio) / ratio;
      }
      this.crop = {
        x: (1 - w) / 2,
        y: (1 - h) / 2,
        w: Math.max(0.1, Math.min(1, w)),
        h: Math.max(0.1, Math.min(1, h))
      };
      this.render();
    }

    resizeCanvas() {
      const parent = this.canvas.parentElement;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = parent ? Math.max(260, parent.clientWidth) : 340;
      const cssH = Math.min(460, Math.max(280, Math.round(window.innerHeight * 0.48)));
      if (this.canvas.width !== Math.round(cssW * dpr) || this.canvas.height !== Math.round(cssH * dpr)) {
        this.canvas.width = Math.round(cssW * dpr);
        this.canvas.height = Math.round(cssH * dpr);
        this.canvas.style.width = cssW + 'px';
        this.canvas.style.height = cssH + 'px';
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { cssW, cssH };
    }

    render() {
      const { cssW, cssH } = this.resizeCanvas();
      const ctx = this.ctx;
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, cssW, cssH);

      if (!this.sourceImg) return;

      const pad = 22;
      const availW = cssW - pad * 2;
      const availH = cssH - pad * 2;
      const rotSz = this.getRotatedSize();
      const scale = Math.min(availW / rotSz.w, availH / rotSz.h);
      const drawW = rotSz.w * scale;
      const drawH = rotSz.h * scale;
      const ox = (cssW - drawW) / 2;
      const oy = (cssH - drawH) / 2;
      this.imgRect = { x: ox, y: oy, w: drawW, h: drawH };

      // Draw rotated (and optionally auto-adjusted) source image using cached canvas
      const key = this._getCacheKey();
      if (!this._cachedCanvas || this._cachedKey !== key) {
        this._cachedCanvas = this._renderPreviewSource(1200);
        this._cachedKey = key;
      }
      ctx.drawImage(this._cachedCanvas, ox, oy, drawW, drawH);

      if (this.cropMode === 'quad') {
        this._renderQuadOverlay(ctx, ox, oy, drawW, drawH);
      } else {
        this._renderRectOverlay(ctx, ox, oy, drawW, drawH);
      }
    }

    _renderQuadOverlay(ctx, ox, oy, drawW, drawH) {
      const pts = this.quad.map(p => ({ x: ox + p.x * drawW, y: oy + p.y * drawH }));

      // Darken everything outside the polygon using evenodd fill
      ctx.save();
      ctx.fillStyle = 'rgba(15, 23, 42, 0.62)';
      ctx.beginPath();
      ctx.rect(ox, oy, drawW, drawH);
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.lineTo(pts[2].x, pts[2].y);
      ctx.lineTo(pts[3].x, pts[3].y);
      ctx.closePath();
      ctx.fill('evenodd');
      ctx.restore();

      // Polygon border
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.lineTo(pts[2].x, pts[2].y);
      ctx.lineTo(pts[3].x, pts[3].y);
      ctx.closePath();
      ctx.stroke();

      // Faint cross guide lines inside quad
      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1;
      for (const t of [0.333, 0.666]) {
        const lx1 = pts[0].x + (pts[1].x - pts[0].x) * t;
        const ly1 = pts[0].y + (pts[1].y - pts[0].y) * t;
        const lx2 = pts[3].x + (pts[2].x - pts[3].x) * t;
        const ly2 = pts[3].y + (pts[2].y - pts[3].y) * t;
        ctx.beginPath(); ctx.moveTo(lx1, ly1); ctx.lineTo(lx2, ly2); ctx.stroke();

        const hx1 = pts[0].x + (pts[3].x - pts[0].x) * t;
        const hy1 = pts[0].y + (pts[3].y - pts[0].y) * t;
        const hx2 = pts[1].x + (pts[2].x - pts[1].x) * t;
        const hy2 = pts[1].y + (pts[2].y - pts[1].y) * t;
        ctx.beginPath(); ctx.moveTo(hx1, hy1); ctx.lineTo(hx2, hy2); ctx.stroke();
      }

      // Draggable circular corner knobs
      const labels = ['1', '2', '3', '4'];
      pts.forEach((p, idx) => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
        ctx.fillStyle = '#0ea5e9';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(labels[idx], p.x, p.y + 0.5);
      });
    }

    _renderRectOverlay(ctx, ox, oy, drawW, drawH) {
      const cx = ox + this.crop.x * drawW;
      const cy = oy + this.crop.y * drawH;
      const cw = this.crop.w * drawW;
      const ch = this.crop.h * drawH;

      // Darken outer region
      ctx.fillStyle = 'rgba(15, 23, 42, 0.62)';
      ctx.fillRect(ox, oy, drawW, cy - oy);
      ctx.fillRect(ox, cy + ch, drawW, oy + drawH - (cy + ch));
      ctx.fillRect(ox, cy, cx - ox, ch);
      ctx.fillRect(cx + cw, cy, ox + drawW - (cx + cw), ch);

      // Crop border
      ctx.strokeStyle = this.showFaceGuide ? '#10b981' : '#3b82f6';
      ctx.lineWidth = 2.5;
      ctx.strokeRect(cx, cy, cw, ch);

      // Rule of thirds guide lines
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.30)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx + cw / 3, cy);
      ctx.lineTo(cx + cw / 3, cy + ch);
      ctx.moveTo(cx + (2 * cw) / 3, cy);
      ctx.lineTo(cx + (2 * cw) / 3, cy + ch);
      ctx.moveTo(cx, cy + ch / 3);
      ctx.lineTo(cx + cw, cy + ch / 3);
      ctx.moveTo(cx, cy + (2 * ch) / 3);
      ctx.lineTo(cx + cw, cy + (2 * ch) / 3);
      ctx.stroke();

      // Studio Face/Head alignment oval guide for Passport Photos
      if (this.showFaceGuide) {
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([6, 5]);
        // Head oval
        const rx = cw * 0.28;
        const ry = ch * 0.27;
        const headCx = cx + cw * 0.5;
        const headCy = cy + ch * 0.41;
        ctx.beginPath();
        ctx.ellipse(headCx, headCy, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();

        // Subtle shoulder guide arc
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
        ctx.beginPath();
        ctx.moveTo(cx + cw * 0.1, cy + ch * 0.96);
        ctx.quadraticCurveTo(headCx, cy + ch * 0.64, cx + cw * 0.9, cy + ch * 0.96);
        ctx.stroke();

        // Ratio badge inside top-left
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(16, 185, 129, 0.9)';
        ctx.fillRect(cx + 6, cy + 6, 74, 20);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('1.2 × 1.5', cx + 43, cy + 16);
        ctx.restore();
      }

      // Corner L-handles
      const handles = [
        [cx, cy, 1, 1],
        [cx + cw, cy, -1, 1],
        [cx, cy + ch, 1, -1],
        [cx + cw, cy + ch, -1, -1]
      ];
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.lineCap = 'square';
      const arm = 18;
      for (const [hx, hy, dx, dy] of handles) {
        ctx.beginPath();
        ctx.moveTo(hx, hy + dy * arm);
        ctx.lineTo(hx, hy);
        ctx.lineTo(hx + dx * arm, hy);
        ctx.stroke();
      }
    }

    _getPointer(e) {
      const rect = this.canvas.getBoundingClientRect();
      const pt = e.touches && e.touches[0] ? e.touches[0] : e;
      return {
        x: pt.clientX - rect.left,
        y: pt.clientY - rect.top
      };
    }

    _hitTest(px, py) {
      const r = this.imgRect;
      if (this.cropMode === 'quad') {
        const tol = 30;
        for (let i = 0; i < 4; i++) {
          const hx = r.x + this.quad[i].x * r.w;
          const hy = r.y + this.quad[i].y * r.h;
          if (Math.hypot(px - hx, py - hy) < tol) return `q${i}`;
        }
        return null;
      }

      const cx = r.x + this.crop.x * r.w;
      const cy = r.y + this.crop.y * r.h;
      const cw = this.crop.w * r.w;
      const ch = this.crop.h * r.h;
      const tol = 28;

      if (Math.hypot(px - cx, py - cy) < tol) return 'nw';
      if (Math.hypot(px - (cx + cw), py - cy) < tol) return 'ne';
      if (Math.hypot(px - cx, py - (cy + ch)) < tol) return 'sw';
      if (Math.hypot(px - (cx + cw), py - (cy + ch)) < tol) return 'se';
      if (px >= cx && px <= cx + cw && py >= cy && py <= cy + ch) return 'move';
      return null;
    }

    _onDown = (e) => {
      if (!this.sourceImg) return;
      const p = this._getPointer(e);
      const mode = this._hitTest(p.x, p.y);
      if (!mode) return;
      e.preventDefault();
      this.dragMoved = false;
      this.dragStartSnap = this._snapshot();
      this.dragState = {
        mode,
        startX: p.x,
        startY: p.y,
        orig: { ...this.crop },
        origQuad: this.quad.map(q => ({ ...q }))
      };
    };

    _onMove = (e) => {
      if (!this.dragState || !this.sourceImg) return;
      e.preventDefault();
      const p = this._getPointer(e);
      if (Math.hypot(p.x - this.dragState.startX, p.y - this.dragState.startY) > 2) {
        this.dragMoved = true;
      }
      const r = this.imgRect;
      const dx = (p.x - this.dragState.startX) / r.w;
      const dy = (p.y - this.dragState.startY) / r.h;

      if (this.dragState.mode.startsWith('q')) {
        const idx = parseInt(this.dragState.mode.slice(1), 10);
        const oq = this.dragState.origQuad[idx];
        this.quad[idx] = {
          x: Math.max(0, Math.min(1, oq.x + dx)),
          y: Math.max(0, Math.min(1, oq.y + dy))
        };
        this.render();
        return;
      }

      const o = this.dragState.orig;
      const minSz = 0.08;
      let { x, y, w, h } = o;

      if (this.dragState.mode === 'move') {
        x = Math.max(0, Math.min(1 - w, o.x + dx));
        y = Math.max(0, Math.min(1 - h, o.y + dy));
      } else if (this.aspectRatio) {
        // Strictly lock aspect ratio when preset is active (e.g., Passport 1.2 : 1.5)
        const rotSz = this.getRotatedSize();
        const imgRatio = rotSz.w / rotSz.h;
        const k = imgRatio / this.aspectRatio; // h = w * k
        const mode = this.dragState.mode;
        const anchorX = mode.includes('w') ? o.x + o.w : o.x;
        const anchorY = mode.includes('n') ? o.y + o.h : o.y;

        const maxWByX = mode.includes('w') ? anchorX : 1 - anchorX;
        const maxHByY = mode.includes('n') ? anchorY : 1 - anchorY;
        const maxW = Math.min(maxWByX, maxHByY / k);

        const targetW = mode.includes('w') ? o.w - dx : o.w + dx;
        const targetH = mode.includes('n') ? o.h - dy : o.h + dy;
        let newW = Math.abs(dx) >= Math.abs(dy) ? targetW : targetH / k;
        newW = Math.max(minSz, Math.min(maxW, newW));
        const newH = newW * k;

        if (newH < minSz) {
          w = Math.min(maxW, minSz / k);
          h = w * k;
        } else {
          w = newW;
          h = newH;
        }

        x = mode.includes('w') ? anchorX - w : anchorX;
        y = mode.includes('n') ? anchorY - h : anchorY;
      } else {
        // Freehand rectangle resize
        let left = o.x;
        let top = o.y;
        let right = o.x + o.w;
        let bottom = o.y + o.h;

        if (this.dragState.mode.includes('w')) left = Math.max(0, Math.min(right - minSz, o.x + dx));
        if (this.dragState.mode.includes('e')) right = Math.min(1, Math.max(left + minSz, o.x + o.w + dx));
        if (this.dragState.mode.includes('n')) top = Math.max(0, Math.min(bottom - minSz, o.y + dy));
        if (this.dragState.mode.includes('s')) bottom = Math.min(1, Math.max(top + minSz, o.y + o.h + dy));

        x = left;
        y = top;
        w = right - left;
        h = bottom - top;
      }

      this.crop = { x, y, w, h };
      this.render();
    };

    _onUp = () => {
      if (this.dragState && this.dragMoved && this.dragStartSnap) {
        this._pushHistory(this.dragStartSnap);
      }
      this.dragState = null;
      this.dragMoved = false;
      this.dragStartSnap = null;
    };

    _bindEvents() {
      this.canvas.addEventListener('mousedown', this._onDown);
      window.addEventListener('mousemove', this._onMove);
      window.addEventListener('mouseup', this._onUp);

      this.canvas.addEventListener('touchstart', this._onDown, { passive: false });
      window.addEventListener('touchmove', this._onMove, { passive: false });
      window.addEventListener('touchend', this._onUp);
      window.addEventListener('resize', () => {
        if (this.sourceImg) this.render();
      });
    }

    _applyEnhanceToCanvas(canvas) {
      const e = this.enhance;
      if (!e || !e.active) return canvas;
      const w = canvas.width;
      const h = canvas.height;
      const ctx = canvas.getContext('2d');
      const imgData = ctx.getImageData(0, 0, w, h);
      const d = imgData.data;

      const bOff = e.brightness * 1.85;
      const cVal = e.contrast * 1.55;
      const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
      const satFactor = 1 + (e.saturation / 100) * 1.1;
      const warmR = e.warmth * 0.65;
      const warmB = -e.warmth * 0.65;

      for (let i = 0; i < d.length; i += 4) {
        let r = d[i] + bOff + warmR;
        let g = d[i + 1] + bOff;
        let b = d[i + 2] + bOff + warmB;

        r = cFactor * (r - 128) + 128;
        g = cFactor * (g - 128) + 128;
        b = cFactor * (b - 128) + 128;

        if (e.saturation !== 0) {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          r = lum + (r - lum) * satFactor;
          g = lum + (g - lum) * satFactor;
          b = lum + (b - lum) * satFactor;
        }

        d[i] = r < 0 ? 0 : (r > 255 ? 255 : r);
        d[i + 1] = g < 0 ? 0 : (g > 255 ? 255 : g);
        d[i + 2] = b < 0 ? 0 : (b > 255 ? 255 : b);
        d[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
      return canvas;
    }

    _renderPreviewSource(maxDim = 1200) {
      const rotSz = this.getRotatedSize();
      const scale = Math.min(1, maxDim / Math.max(rotSz.w, rotSz.h));
      const w = Math.max(10, Math.round(rotSz.w * scale));
      const h = Math.max(10, Math.round(rotSz.h * scale));
      const rotCanvas = document.createElement('canvas');
      rotCanvas.width = w;
      rotCanvas.height = h;
      const rctx = rotCanvas.getContext('2d');
      rctx.fillStyle = '#ffffff';
      rctx.fillRect(0, 0, w, h);
      rctx.save();
      rctx.translate(w / 2, h / 2);
      rctx.rotate((this.rotation * Math.PI) / 180);
      if (this.rotation === 90 || this.rotation === 270) {
        rctx.drawImage(this.sourceImg, -h / 2, -w / 2, h, w);
      } else {
        rctx.drawImage(this.sourceImg, -w / 2, -h / 2, w, h);
      }
      rctx.restore();
      if (this.enhance && this.enhance.active) {
        this._applyEnhanceToCanvas(rotCanvas);
      }
      return rotCanvas;
    }

    _renderRotatedSource(applyEnhance = true) {
      const rotSz = this.getRotatedSize();
      const rotCanvas = document.createElement('canvas');
      rotCanvas.width = rotSz.w;
      rotCanvas.height = rotSz.h;
      const rctx = rotCanvas.getContext('2d');
      rctx.fillStyle = '#ffffff';
      rctx.fillRect(0, 0, rotSz.w, rotSz.h);
      rctx.save();
      rctx.translate(rotSz.w / 2, rotSz.h / 2);
      rctx.rotate((this.rotation * Math.PI) / 180);
      rctx.drawImage(this.sourceImg, -this.sourceImg.naturalWidth / 2, -this.sourceImg.naturalHeight / 2);
      rctx.restore();
      if (applyEnhance && this.enhance && this.enhance.active) {
        this._applyEnhanceToCanvas(rotCanvas);
      }
      return { rotCanvas, rotSz };
    }

    /**
     * Solve 8x8 linear system (Gaussian elimination) for projective homography.
     * Maps unit rectangle destination (0,0)-(w,0)-(w,h)-(0,h) -> source quad [p0,p1,p2,p3].
     */
    _computeHomography(dstPts, srcPts) {
      const A = [];
      const b = [];
      for (let i = 0; i < 4; i++) {
        const dx = dstPts[i].x, dy = dstPts[i].y;
        const sx = srcPts[i].x, sy = srcPts[i].y;
        A.push([dx, dy, 1, 0, 0, 0, -sx * dx, -sx * dy]);
        b.push(sx);
        A.push([0, 0, 0, dx, dy, 1, -sy * dx, -sy * dy]);
        b.push(sy);
      }
      // Gaussian elimination with partial pivoting
      const n = 8;
      for (let i = 0; i < n; i++) {
        let maxRow = i;
        for (let k = i + 1; k < n; k++) {
          if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
        }
        [A[i], A[maxRow]] = [A[maxRow], A[i]];
        [b[i], b[maxRow]] = [b[maxRow], b[i]];
        const pivot = A[i][i] || 1e-12;
        for (let k = i + 1; k < n; k++) {
          const factor = A[k][i] / pivot;
          for (let j = i; j < n; j++) A[k][j] -= factor * A[i][j];
          b[k] -= factor * b[i];
        }
      }
      const x = new Array(n).fill(0);
      for (let i = n - 1; i >= 0; i--) {
        let sum = b[i];
        for (let j = i + 1; j < n; j++) sum -= A[i][j] * x[j];
        x[i] = sum / (A[i][i] || 1e-12);
      }
      return x; // [h0, h1, h2, h3, h4, h5, h6, h7], h8 = 1
    }

    /**
     * Render cropped & rotated image to a crisp Canvas.
     */
    exportCanvas(maxDim = 2400) {
      if (!this.sourceImg) throw new Error('No image loaded');
      const { rotCanvas, rotSz } = this._renderRotatedSource();

      if (this.cropMode === 'quad') {
        const srcPts = this.quad.map(p => ({ x: p.x * rotSz.w, y: p.y * rotSz.h }));
        const topW = Math.hypot(srcPts[1].x - srcPts[0].x, srcPts[1].y - srcPts[0].y);
        const botW = Math.hypot(srcPts[2].x - srcPts[3].x, srcPts[2].y - srcPts[3].y);
        const leftH = Math.hypot(srcPts[3].x - srcPts[0].x, srcPts[3].y - srcPts[0].y);
        const rightH = Math.hypot(srcPts[2].x - srcPts[1].x, srcPts[2].y - srcPts[1].y);

        let outW = Math.max(40, Math.round((topW + botW) / 2));
        let outH = Math.max(40, Math.round((leftH + rightH) / 2));
        const maxSide = Math.min(maxDim, 1800);
        if (Math.max(outW, outH) > maxSide) {
          const s = maxSide / Math.max(outW, outH);
          outW = Math.round(outW * s);
          outH = Math.round(outH * s);
        }

        const dstPts = [
          { x: 0, y: 0 },
          { x: outW, y: 0 },
          { x: outW, y: outH },
          { x: 0, y: outH }
        ];
        const H = this._computeHomography(dstPts, srcPts);

        const srcCtx = rotCanvas.getContext('2d');
        const srcImgData = srcCtx.getImageData(0, 0, rotSz.w, rotSz.h);
        const sData = srcImgData.data;

        const outCanvas = document.createElement('canvas');
        outCanvas.width = outW;
        outCanvas.height = outH;
        const octx = outCanvas.getContext('2d');
        const outImgData = octx.createImageData(outW, outH);
        const dData = outImgData.data;

        const sw = rotSz.w, sh = rotSz.h;
        for (let y = 0; y < outH; y++) {
          for (let x = 0; x < outW; x++) {
            const denom = H[6] * x + H[7] * y + 1;
            const sx = (H[0] * x + H[1] * y + H[2]) / denom;
            const sy = (H[3] * x + H[4] * y + H[5]) / denom;
            const dIdx = (y * outW + x) * 4;

            if (sx >= 0 && sx < sw - 1 && sy >= 0 && sy < sh - 1) {
              // Bilinear interpolation for razor-sharp text on ID cards
              const x0 = sx | 0, y0 = sy | 0;
              const fx = sx - x0, fy = sy - y0;
              const i00 = (y0 * sw + x0) * 4;
              const i10 = i00 + 4;
              const i01 = i00 + sw * 4;
              const i11 = i01 + 4;
              const w00 = (1 - fx) * (1 - fy);
              const w10 = fx * (1 - fy);
              const w01 = (1 - fx) * fy;
              const w11 = fx * fy;
              dData[dIdx] = sData[i00] * w00 + sData[i10] * w10 + sData[i01] * w01 + sData[i11] * w11;
              dData[dIdx + 1] = sData[i00 + 1] * w00 + sData[i10 + 1] * w10 + sData[i01 + 1] * w01 + sData[i11 + 1] * w11;
              dData[dIdx + 2] = sData[i00 + 2] * w00 + sData[i10 + 2] * w10 + sData[i01 + 2] * w01 + sData[i11 + 2] * w11;
              dData[dIdx + 3] = 255;
            } else {
              dData[dIdx] = 255;
              dData[dIdx + 1] = 255;
              dData[dIdx + 2] = 255;
              dData[dIdx + 3] = 255;
            }
          }
        }
        octx.putImageData(outImgData, 0, 0);
        return outCanvas;
      }

      // Standard rectangular crop
      const sx = Math.max(0, Math.round(this.crop.x * rotSz.w));
      const sy = Math.max(0, Math.round(this.crop.y * rotSz.h));
      const sw = Math.max(10, Math.min(rotSz.w - sx, Math.round(this.crop.w * rotSz.w)));
      const sh = Math.max(10, Math.min(rotSz.h - sy, Math.round(this.crop.h * rotSz.h)));

      let outW = sw;
      let outH = sh;
      if (Math.max(outW, outH) > maxDim) {
        const scale = maxDim / Math.max(outW, outH);
        outW = Math.round(outW * scale);
        outH = Math.round(outH * scale);
      }

      const outCanvas = document.createElement('canvas');
      outCanvas.width = outW;
      outCanvas.height = outH;
      const octx = outCanvas.getContext('2d');
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, outW, outH);
      octx.drawImage(rotCanvas, sx, sy, sw, sh, 0, 0, outW, outH);
      return outCanvas;
    }

    /**
     * Render the cropped & rotated full-resolution image to a JPEG Blob.
     */
    exportBlob(maxDim = 2400, quality = 0.92) {
      return new Promise((resolve, reject) => {
        try {
          const outCanvas = this.exportCanvas(maxDim);
          outCanvas.toBlob(
            blob => {
              if (!blob) return reject(new Error('Failed to export cropped image'));
              resolve(blob);
            },
            'image/jpeg',
            quality
          );
        } catch (err) {
          reject(err);
        }
      });
    }
  }

  global.DocCropper = DocCropper;
})(window);

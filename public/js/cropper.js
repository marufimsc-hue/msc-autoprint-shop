/**
 * Touch-friendly HTML5 Canvas Document Cropper & Rotator.
 * Supports mouse & phone touch gestures, drag corners to resize, drag center to move,
 * 90-degree Left/Right rotation, aspect ratio presets (Free, A4, ID Card, Passport),
 * strict aspect-ratio locking (zero distortion for 1.2×1.5" Passport photos!),
 * subtle head/shoulders alignment guide in Passport mode,
 * and high-resolution JPEG export ready for silent Windows printing.
 */
(function (global) {
  'use strict';

  class DocCropper {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.sourceImg = null;
      this.rotation = 0; // 0, 90, 180, 270
      this.aspectRatio = null; // null = free, or width/height in actual image pixels
      this.lockAspect = false; // true = never allow freehand distortion
      this.guideType = null; // 'passport' | 'id' | null
      // Crop rect in normalized [0..1] coordinates of rotated image
      this.crop = { x: 0.03, y: 0.03, w: 0.94, h: 0.94 };
      // Display transform cache
      this.imgRect = { x: 0, y: 0, w: 0, h: 0 };
      this.dragState = null;

      this._bindEvents();
    }

    loadImage(src, opts = {}) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          this.sourceImg = img;
          this.rotation = 0;
          if (opts.aspectRatio !== undefined) {
            this.aspectRatio = opts.aspectRatio || null;
          }
          if (opts.lockAspect !== undefined) {
            this.lockAspect = Boolean(opts.lockAspect);
          }
          if (opts.guideType !== undefined) {
            this.guideType = opts.guideType || null;
          }
          this.resetCrop();
          this.render();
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

    rotate(deltaDeg) {
      this.rotation = (this.rotation + deltaDeg + 360) % 360;
      this.resetCrop();
      this.render();
    }

    resetCrop() {
      if (this.aspectRatio) {
        this.applyAspect(this.aspectRatio);
      } else {
        this.crop = { x: 0, y: 0, w: 1, h: 1 };
        this.render();
      }
    }

    setAspect(ratio, opts = {}) {
      this.aspectRatio = ratio || null;
      if (opts.lockAspect !== undefined) this.lockAspect = Boolean(opts.lockAspect);
      if (opts.guideType !== undefined) this.guideType = opts.guideType || null;
      if (this.aspectRatio) {
        this.applyAspect(this.aspectRatio);
      } else {
        this.render();
      }
    }

    applyAspect(ratio) {
      const sz = this.getRotatedSize();
      const imgRatio = sz.w / sz.h;
      const fill = 0.92;
      let w = fill;
      let h = (w * imgRatio) / ratio;
      if (h > fill) {
        h = fill;
        w = (h * ratio) / imgRatio;
      }
      w = Math.max(0.05, Math.min(1, w));
      h = Math.max(0.05, Math.min(1, h));
      this.crop = {
        x: (1 - w) / 2,
        y: (1 - h) / 2,
        w,
        h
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

      const pad = 20;
      const availW = cssW - pad * 2;
      const availH = cssH - pad * 2;
      const rotSz = this.getRotatedSize();
      const scale = Math.min(availW / rotSz.w, availH / rotSz.h);
      const drawW = rotSz.w * scale;
      const drawH = rotSz.h * scale;
      const ox = (cssW - drawW) / 2;
      const oy = (cssH - drawH) / 2;
      this.imgRect = { x: ox, y: oy, w: drawW, h: drawH };

      // Draw rotated source image
      ctx.save();
      ctx.translate(ox + drawW / 2, oy + drawH / 2);
      ctx.rotate((this.rotation * Math.PI) / 180);
      if (this.rotation === 90 || this.rotation === 270) {
        ctx.drawImage(this.sourceImg, -drawH / 2, -drawW / 2, drawH, drawW);
      } else {
        ctx.drawImage(this.sourceImg, -drawW / 2, -drawH / 2, drawW, drawH);
      }
      ctx.restore();

      // Crop rectangle in screen pixels
      const cx = ox + this.crop.x * drawW;
      const cy = oy + this.crop.y * drawH;
      const cw = this.crop.w * drawW;
      const ch = this.crop.h * drawH;

      // Darken outer region
      ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
      ctx.fillRect(ox, oy, drawW, Math.max(0, cy - oy));
      ctx.fillRect(ox, cy + ch, drawW, Math.max(0, oy + drawH - (cy + ch)));
      ctx.fillRect(ox, cy, Math.max(0, cx - ox), ch);
      ctx.fillRect(cx + cw, cy, Math.max(0, ox + drawW - (cx + cw)), ch);

      // Crop border (amber/green highlight when strictly locked so user sees lock clearly)
      ctx.strokeStyle = this.guideType === 'passport' ? '#10b981' : '#3b82f6';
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

      // Passport head & shoulders guide overlay
      if (this.guideType === 'passport') {
        ctx.save();
        ctx.strokeStyle = 'rgba(16, 185, 129, 0.85)';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 4]);
        // Center vertical symmetry line
        ctx.beginPath();
        ctx.moveTo(cx + cw / 2, cy + ch * 0.08);
        ctx.lineTo(cx + cw / 2, cy + ch * 0.92);
        ctx.stroke();
        // Face oval guide
        ctx.beginPath();
        ctx.ellipse(cx + cw / 2, cy + ch * 0.42, cw * 0.27, ch * 0.26, 0, 0, Math.PI * 2);
        ctx.stroke();
        // Shoulder guideline
        ctx.beginPath();
        ctx.moveTo(cx + cw * 0.12, cy + ch * 0.84);
        ctx.quadraticCurveTo(cx + cw / 2, cy + ch * 0.69, cx + cw * 0.88, cy + ch * 0.84);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }

      // Corner L-handles (large and crisp for touch!)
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
      const cx = r.x + this.crop.x * r.w;
      const cy = r.y + this.crop.y * r.h;
      const cw = this.crop.w * r.w;
      const ch = this.crop.h * r.h;
      const tol = 30;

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
      this.dragState = {
        mode,
        startX: p.x,
        startY: p.y,
        orig: { ...this.crop }
      };
    };

    _onMove = (e) => {
      if (!this.dragState || !this.sourceImg) return;
      e.preventDefault();
      const p = this._getPointer(e);
      const r = this.imgRect;
      const dx = (p.x - this.dragState.startX) / r.w;
      const dy = (p.y - this.dragState.startY) / r.h;
      const o = this.dragState.orig;
      const minSz = 0.08;
      const mode = this.dragState.mode;

      if (mode === 'move') {
        this.crop = {
          x: Math.max(0, Math.min(1 - o.w, o.x + dx)),
          y: Math.max(0, Math.min(1 - o.h, o.y + dy)),
          w: o.w,
          h: o.h
        };
        this.render();
        return;
      }

      if (this.aspectRatio) {
        // Strict mathematically exact corner-anchored aspect-ratio resize!
        // Zero stretching or out-of-bounds clamping distortion possible.
        const rotSz = this.getRotatedSize();
        const imgRatio = rotSz.w / rotSz.h;
        // Relationship in normalized coordinates: (w / h) = aspectRatio / imgRatio
        const normRatio = this.aspectRatio / imgRatio;

        const isWest = mode.includes('w');
        const isNorth = mode.includes('n');
        const anchorX = isWest ? o.x + o.w : o.x;
        const anchorY = isNorth ? o.y + o.h : o.y;

        // Maximum width/height allowed inside [0..1] from anchor corner
        const maxAvailW = isWest ? anchorX : 1 - anchorX;
        const maxAvailH = isNorth ? anchorY : 1 - anchorY;
        const maxW = Math.min(maxAvailW, maxAvailH * normRatio);
        const minW = Math.max(minSz, minSz * normRatio);

        // Drive size from whichever axis moved further
        const rawW = isWest ? (o.x + o.w) - (o.x + dx) : (o.x + o.w + dx) - o.x;
        const rawH = isNorth ? (o.y + o.h) - (o.y + dy) : (o.y + o.h + dy) - o.y;
        const drivenByW = Math.abs(rawW - o.w) >= Math.abs((rawH - o.h) * normRatio);
        let newW = drivenByW ? rawW : rawH * normRatio;
        newW = Math.max(Math.min(minW, maxW), Math.min(maxW, newW));
        const newH = newW / normRatio;

        const newX = isWest ? anchorX - newW : anchorX;
        const newY = isNorth ? anchorY - newH : anchorY;

        this.crop = { x: newX, y: newY, w: newW, h: newH };
        this.render();
        return;
      }

      // Freehand crop
      let left = o.x;
      let top = o.y;
      let right = o.x + o.w;
      let bottom = o.y + o.h;

      if (mode.includes('w')) left = Math.max(0, Math.min(right - minSz, o.x + dx));
      if (mode.includes('e')) right = Math.min(1, Math.max(left + minSz, o.x + o.w + dx));
      if (mode.includes('n')) top = Math.max(0, Math.min(bottom - minSz, o.y + dy));
      if (mode.includes('s')) bottom = Math.min(1, Math.max(top + minSz, o.y + o.h + dy));

      this.crop = { x: left, y: top, w: right - left, h: bottom - top };
      this.render();
    };

    _onUp = () => {
      this.dragState = null;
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

    /**
     * Render the cropped & rotated full-resolution image to a JPEG Blob.
     * Pass exactSize = { width, height } (e.g. { width: 720, height: 900 } for Passport 1.2×1.5")
     * for razor-sharp exact-ratio output.
     */
    exportBlob(maxDim = 2400, quality = 0.92, exactSize = null) {
      return new Promise((resolve, reject) => {
        if (!this.sourceImg) return reject(new Error('No image loaded'));

        // Step 1: full rotated image onto offscreen canvas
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

        // Step 2: slice crop rectangle
        const sx = Math.max(0, Math.round(this.crop.x * rotSz.w));
        const sy = Math.max(0, Math.round(this.crop.y * rotSz.h));
        const sw = Math.max(10, Math.min(rotSz.w - sx, Math.round(this.crop.w * rotSz.w)));
        const sh = Math.max(10, Math.min(rotSz.h - sy, Math.round(this.crop.h * rotSz.h)));

        let outW = sw;
        let outH = sh;
        if (exactSize && exactSize.width && exactSize.height) {
          outW = Math.round(exactSize.width);
          outH = Math.round(exactSize.height);
        } else if (Math.max(outW, outH) > maxDim) {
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
        octx.imageSmoothingEnabled = true;
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(rotCanvas, sx, sy, sw, sh, 0, 0, outW, outH);

        outCanvas.toBlob(
          blob => {
            if (!blob) return reject(new Error('Failed to export cropped image'));
            resolve(blob);
          },
          'image/jpeg',
          quality
        );
      });
    }
  }

  global.DocCropper = DocCropper;
})(window);

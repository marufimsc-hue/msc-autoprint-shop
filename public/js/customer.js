(function () {
  'use strict';

  const state = {
    config: null,
    job: null,
    accessToken: '',
    currentStep: 1,
    serviceType: null, // null | 'a4' | 'id_card' | 'passport'
    selectedMode: 'bw',
    copies: 1,
    editingPageId: null,
    cropContext: 'a4', // 'a4' | 'id_front' | 'id_back' | 'passport'
    cropper: null,
    sse: null,
    pollTimer: null,
    currentUpiUrl: '',
    pageOriginals: new Map(), // pageId -> { blob, isBw }
    pageUndoStacks: new Map(), // pageId -> Blob[]

    // ID Card state
    idCard: {
      frontRawUrl: null,
      frontCanvas: null,
      frontHistory: [],
      backRawUrl: null,
      backCanvas: null,
      backHistory: []
    },

    // Passport Photo Studio state
    passport: {
      rawUrl: null,
      croppedCanvas: null,
      processedCanvas: null,
      sets: 1, // 1..6 -> 6, 12, 18, 24, 30, 36 photos on portrait A4
      bgRemoved: false,
      alphaMask: null,
      maskW: 0,
      maskH: 0,
      bgEngine: '',
      bgColor: '#FFFFFF',
      edgeSmooth: 22,
      brightness: 0,
      contrast: 0,
      warmth: 0,
      saturation: 0,
      autoEnhanced: false
    }
  };

  const $ = id => document.getElementById(id);

  function showToast(msg, duration = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), duration);
  }

  function showError(msg) {
    const el = $('globalNotice');
    if (!msg) {
      el.classList.add('hidden');
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function fmtMoney(val) {
    const sym = (state.config && state.config.currencySymbol) || '₹';
    const num = Number(val) || 0;
    return `${sym}${Number.isInteger(num) ? num : num.toFixed(2)}`;
  }

  function getPassportSetRate() {
    if (!state.config || state.config.ratePassportPerSet === undefined) return 20;
    return Number(state.config.ratePassportPerSet);
  }

  function getPassport12Rate() {
    if (!state.config || state.config.ratePassportSet12 === undefined) return 30;
    return Number(state.config.ratePassportSet12);
  }

  function getPassportSheetPrice(sets) {
    return sets >= 2 ? getPassport12Rate() : getPassportSetRate();
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (state.accessToken) headers['X-Job-Token'] = state.accessToken;
    const res = await fetch(window.apiUrl(url), { ...opts, headers });
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid server response' }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // Navigation & Service Picker
  // -------------------------------------------------------------------------
  function goToStep(step) {
    state.currentStep = step;
    showError('');
    for (let i = 1; i <= 4; i++) {
      $('step-' + i).classList.toggle('hidden', i !== step);
      const pill = $('pill-' + i);
      pill.classList.toggle('active', i === step);
      pill.classList.toggle('done', i < step);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function selectService(type) {
    state.serviceType = type; // null | 'a4' | 'id_card' | 'passport'
    showError('');
    $('servicePickerView').classList.toggle('hidden', Boolean(type));
    $('panelA4').classList.toggle('hidden', type !== 'a4');
    $('panelIdCard').classList.toggle('hidden', type !== 'id_card');
    $('panelPassport').classList.toggle('hidden', type !== 'passport');

    if (type === 'id_card') {
      renderIdSheetPreview();
    } else if (type === 'passport') {
      if (state.passport.croppedCanvas) {
        renderPassportAll();
      }
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // -------------------------------------------------------------------------
  // Initialization
  // -------------------------------------------------------------------------
  async function loadConfig() {
    const data = await api('/api/config');
    state.config = data.config;
    $('shopName').textContent = state.config.shopName;
    $('shopTagline').textContent = state.config.shopTagline;
    document.title = `${state.config.shopName} — Auto Print`;

    state.selectedMode = state.config.defaultColorMode === 'color' ? 'color' : 'bw';
    state.copies = Number(state.config.defaultCopies) || 1;
    $('copiesInput').value = state.copies;
    $('copiesInput').max = state.config.maxCopies || 100;
    $('copiesHint').textContent = `Max ${state.config.maxCopies || 100} copies per order`;

    // Update top-level price tags
    if ($('tagA4Price')) $('tagA4Price').textContent = `From ${fmtMoney(state.config.rateBW)}`;
    if ($('tagPassportPrice')) $('tagPassportPrice').textContent = `${fmtMoney(getPassportSetRate())} / 6`;

    renderPrinters();
    updatePassportQtyUI();
    updatePricingUI();
  }

  async function ensureDraftJob() {
    if (state.job && (state.job.status === 'draft' || state.job.status === 'awaiting_payment')) {
      return state.job;
    }
    const data = await api('/api/jobs', { method: 'POST' });
    state.job = data.job;
    state.accessToken = data.accessToken;
    return state.job;
  }

  function renderPrinters() {
    const sel = $('printerSelect');
    sel.innerHTML = '';
    const printers = state.config.printers || [];
    for (const p of printers) {
      const opt = document.createElement('option');
      opt.value = p.name;
      opt.textContent = p.label + (p.supportsColor === false ? ' (B&W Only)' : '');
      opt.dataset.color = p.supportsColor === false ? '0' : '1';
      if (p.name === state.config.defaultPrinter) opt.selected = true;
      sel.appendChild(opt);
    }
    const locked = !state.config.allowCustomerPrinterSelect;
    sel.disabled = locked;
    $('printerHint').textContent = locked
      ? 'Default shop printer is locked by admin.'
      : 'Pre-selected with the shop’s default printer. You may switch if needed.';
    enforcePrinterColorSupport();
  }

  function enforcePrinterColorSupport() {
    const sel = $('printerSelect');
    const selectedOpt = sel.options[sel.selectedIndex];
    const supportsColor = !selectedOpt || selectedOpt.dataset.color !== '0';
    if (state.serviceType === 'passport') {
      state.selectedMode = 'color';
    } else {
      $('modeColor').classList.toggle('disabled', !supportsColor);
      if (!supportsColor && state.selectedMode === 'color') {
        state.selectedMode = 'bw';
        showToast('Selected printer supports Black & White only.');
      }
    }
    updateModeCards();
    updatePricingUI();
  }

  function updateModeCards() {
    $('modeBW').classList.toggle('selected', state.selectedMode === 'bw');
    $('modeColor').classList.toggle('selected', state.selectedMode === 'color');
  }

  function getTotalPages() {
    if (state.serviceType === 'id_card' || state.serviceType === 'passport') return 1;
    if (!state.job || !state.job.pages) return 0;
    return state.job.pages.reduce((sum, p) => sum + (p.pageCount || 1), 0);
  }

  function configureStep2ForService() {
    const svc = state.serviceType || 'a4';
    const isPassport = svc === 'passport';
    const isId = svc === 'id_card';

    $('step2TypeBadge').className = isPassport ? 'badge badge-purple' : (isId ? 'badge badge-cyan' : 'badge badge-blue');
    $('step2TypeBadge').textContent = isPassport
      ? 'Passport Photo (Photo Paper)'
      : (isId ? 'ID Card (1 A4)' : 'A4 Document');

    $('passportStep2Notice').classList.toggle('hidden', !isPassport);
    $('colorModeField').classList.toggle('hidden', isPassport);
    $('copiesFieldLabel').textContent = isPassport ? 'Number of A4 Photo Sheets' : 'Number of Copies';
    $('sumService').textContent = isPassport
      ? `Passport Photo (${state.passport.sets * 6} photos / sheet)`
      : (isId ? 'ID Card (Front & Back on A4)' : 'A4 Document');

    if (isPassport) {
      state.selectedMode = 'color';
      // Ensure a color-capable printer is selected if available
      const sel = $('printerSelect');
      if (sel.options[sel.selectedIndex] && sel.options[sel.selectedIndex].dataset.color === '0') {
        for (let i = 0; i < sel.options.length; i++) {
          if (sel.options[i].dataset.color !== '0') {
            sel.selectedIndex = i;
            break;
          }
        }
      }
    }
    updateModeCards();
    updatePricingUI();
  }

  function updatePricingUI() {
    if (!state.config) return;
    const isPassport = state.serviceType === 'passport';
    const copies = Math.max(1, parseInt($('copiesInput').value, 10) || 1);

    if (isPassport) {
      const sets = state.passport.sets;
      const sheetPrice = getPassportSheetPrice(sets);
      const total = Math.round(sheetPrice * copies * 100) / 100;
      const disc = Math.max(0, getPassportSetRate() * 2 - getPassport12Rate());
      $('sumPagesLabel').textContent = 'Photos per Sheet';
      $('sumPages').textContent = `${sets * 6} photos (${sets} row${sets === 1 ? '' : 's'})`;
      $('sumCopies').textContent = copies;
      $('sumMode').textContent = 'Color • Photo Paper';
      $('sumRate').textContent = sets >= 2
        ? `${fmtMoney(sheetPrice)} / 12 photos (${fmtMoney(disc)} OFF!)`
        : `${fmtMoney(sheetPrice)} / 6 photos`;
      $('sumTotal').textContent = fmtMoney(total);
      return;
    }

    const unitLabel = state.config.billingUnit === 'per_copy' ? 'copy' : 'page';
    $('priceBWLabel').textContent = `${fmtMoney(state.config.rateBW)} / ${unitLabel}`;
    $('priceColorLabel').textContent = `${fmtMoney(state.config.rateColor)} / ${unitLabel}`;

    const pages = Math.max(1, getTotalPages());
    const rate = state.selectedMode === 'color' ? Number(state.config.rateColor) : Number(state.config.rateBW);
    const units = state.config.billingUnit === 'per_copy' ? copies : pages * copies;
    const total = Math.round(units * rate * 100) / 100;

    $('sumPagesLabel').textContent = 'Total Pages';
    $('sumPages').textContent = pages;
    $('sumCopies').textContent = copies;
    $('sumMode').textContent = state.selectedMode === 'color' ? 'Color Print' : 'Black & White';
    $('sumRate').textContent = `${fmtMoney(rate)} / ${unitLabel}`;
    $('sumTotal').textContent = fmtMoney(total);
  }

  // -------------------------------------------------------------------------
  // Shared Helpers for Image Loading & Conversion
  // -------------------------------------------------------------------------
  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Could not read image file'));
      reader.readAsDataURL(file);
    });
  }

  function convertImageFileToJpeg(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        c.toBlob(b => (b ? resolve(b) : reject(new Error('Image conversion failed'))), 'image/jpeg', 0.92);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not read image file'));
      };
      img.src = url;
    });
  }

  async function replaceJobPagesWithBlob(blob, fileName) {
    await ensureDraftJob();
    // Clear any previously uploaded pages on this draft job so switching services stays clean
    const existing = [...(state.job.pages || [])];
    for (const pg of existing) {
      const res = await api(`/api/jobs/${state.job.id}/files/${pg.id}`, { method: 'DELETE' });
      state.job = res.job;
    }
    const res = await api(`/api/jobs/${state.job.id}/files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'image/jpeg',
        'X-File-Name': encodeURIComponent(fileName),
        'X-Page-Count': '1'
      },
      body: blob
    });
    state.job = res.job;
  }

  // -------------------------------------------------------------------------
  // PDF.js Lazy Loader & Page-1 Renderer (Real preview + strictly Page 1!)
  // -------------------------------------------------------------------------
  let pdfJsPromise = null;
  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (pdfJsPromise) return pdfJsPromise;
    pdfJsPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      s.async = true;
      s.onload = () => {
        if (!window.pdfjsLib) {
          pdfJsPromise = null;
          return reject(new Error('PDF preview library failed to initialize'));
        }
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        resolve(window.pdfjsLib);
      };
      s.onerror = () => {
        pdfJsPromise = null;
        reject(new Error('Could not load PDF preview library'));
      };
      document.head.appendChild(s);
    });
    return pdfJsPromise;
  }

  async function renderPdfFirstPageToJpeg(file, maxSide = 2100) {
    const pdfjs = await loadPdfJs();
    const buf = await file.arrayBuffer();
    const pdfDoc = await pdfjs.getDocument({ data: buf }).promise;
    const totalPages = pdfDoc.numPages || 1;
    const page = await pdfDoc.getPage(1);

    const baseViewport = page.getViewport({ scale: 1 });
    const longest = Math.max(baseViewport.width, baseViewport.height) || 1;
    const scale = Math.min(3.2, Math.max(1.5, maxSide / longest));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error('PDF page render failed'))), 'image/jpeg', 0.93);
    });
    return { blob, totalPages };
  }

  // -------------------------------------------------------------------------
  // OPTION 1: A4 Document Upload, List, Remove, Crop & Rotate
  // -------------------------------------------------------------------------
  function renderFiles() {
    const list = $('fileList');
    list.innerHTML = '';
    const pages = (state.job && state.job.pages) || [];
    $('btnToStep2').disabled = pages.length === 0;

    for (const p of pages) {
      const card = document.createElement('div');
      card.className = 'file-card';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'file-thumb-wrap';

      if (p.type === 'pdf') {
        const frame = document.createElement('iframe');
        frame.src = window.apiUrl(p.previewUrl) + '#page=1&toolbar=0&navpanes=0&scrollbar=0';
        frame.title = p.name;
        frame.style.cssText = 'width:100%;height:100%;border:none;background:#fff;';
        thumbWrap.appendChild(frame);
      } else {
        const img = document.createElement('img');
        img.src = window.apiUrl(p.previewUrl) + '&v=' + Date.now();
        img.alt = p.name;
        img.addEventListener('click', () => openA4Cropper(p));
        img.style.cursor = 'pointer';
        thumbWrap.appendChild(img);
      }

      const body = document.createElement('div');
      body.className = 'file-body';

      const name = document.createElement('div');
      name.className = 'file-name';
      name.textContent = p.name;
      name.title = p.name;

      const meta = document.createElement('div');
      meta.className = 'file-meta';
      if (p.type === 'pdf') {
        meta.textContent = 'PDF • Only Page 1 will print (1 page)';
      } else if (/Page 1\)\.jpg$/i.test(p.name)) {
        meta.textContent = 'PDF Page 1 Preview • Tap Crop / Rotate to adjust';
      } else {
        meta.textContent = 'Tap Crop / Rotate to adjust';
      }

      body.appendChild(name);
      body.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'file-actions';

      if (p.type === 'image') {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn btn-outline btn-sm';
        editBtn.textContent = 'Crop / Rotate';
        editBtn.addEventListener('click', () => openA4Cropper(p));
        actions.appendChild(editBtn);

        const autoBtn = document.createElement('button');
        autoBtn.type = 'button';
        autoBtn.className = 'btn btn-outline btn-sm';
        autoBtn.textContent = '✨ Auto Adjust';
        autoBtn.addEventListener('click', () => quickAutoAdjustA4Page(p, autoBtn));
        actions.appendChild(autoBtn);

        const stack = state.pageUndoStacks.get(p.id) || [];
        if (stack.length > 0) {
          const undoBtn = document.createElement('button');
          undoBtn.type = 'button';
          undoBtn.className = 'btn btn-outline btn-sm';
          undoBtn.textContent = '↩ Undo';
          undoBtn.addEventListener('click', () => undoA4Page(p.id, undoBtn));
          actions.appendChild(undoBtn);
        }
      } else {
        const openBtn = document.createElement('a');
        openBtn.href = window.apiUrl(p.previewUrl);
        openBtn.target = '_blank';
        openBtn.className = 'btn btn-outline btn-sm';
        openBtn.textContent = 'View PDF';
        actions.appendChild(openBtn);
      }

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-soft-danger btn-sm';
      rmBtn.textContent = 'Remove';
      rmBtn.addEventListener('click', () => removeFile(p.id));
      actions.appendChild(rmBtn);

      body.appendChild(actions);
      card.appendChild(thumbWrap);
      card.appendChild(body);
      list.appendChild(card);
    }
  }

  async function handleFilesSelected(fileListObj) {
    const files = Array.from(fileListObj || []);
    if (!files.length) return;
    showError('');

    try {
      await ensureDraftJob();
      const prog = $('uploadProgress');
      prog.classList.remove('hidden');

      let lastUploadedImage = null;
      let multiPagePdfNotice = '';

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        prog.textContent = `Uploading ${i + 1} of ${files.length}: ${file.name}...`;

        let mime = file.type;
        let payloadBlob = file;
        let uploadName = file.name;
        const isPdf = mime === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

        if (isPdf) {
          // Render Page 1 to crisp high-res JPEG so BOTH preview & strictly-Page-1 printing work on every device/printer!
          prog.textContent = `Preparing Page 1 preview for ${file.name}...`;
          try {
            const { blob, totalPages } = await renderPdfFirstPageToJpeg(file);
            payloadBlob = blob;
            mime = 'image/jpeg';
            uploadName = file.name.replace(/\.pdf$/i, '') + ' (Page 1).jpg';
            if (totalPages > 1) {
              multiPagePdfNotice = `"${file.name}" has ${totalPages} pages — only Page 1 will be printed!`;
            }
          } catch (pdfErr) {
            console.warn('PDF.js render unavailable, falling back to raw PDF (Page 1 only):', pdfErr);
            payloadBlob = file;
            mime = 'application/pdf';
          }
        } else if (mime === 'image/webp' || file.name.toLowerCase().endsWith('.webp')) {
          payloadBlob = await convertImageFileToJpeg(file);
          mime = 'image/jpeg';
          uploadName = file.name.replace(/\.webp$/i, '.jpg');
        }

        const beforeIds = new Set((state.job.pages || []).map(x => x.id));
        const res = await api(`/api/jobs/${state.job.id}/files`, {
          method: 'POST',
          headers: {
            'Content-Type': mime || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(uploadName),
            'X-Page-Count': '1'
          },
          body: payloadBlob
        });
        state.job = res.job;
        const added = state.job.pages.find(x => !beforeIds.has(x.id));
        if (!isPdf && added && added.type === 'image') lastUploadedImage = added;
      }

      prog.classList.add('hidden');
      renderFiles();
      updatePricingUI();
      if (multiPagePdfNotice) {
        showToast(multiPagePdfNotice, 4500);
      } else {
        showToast(`${files.length} file${files.length === 1 ? '' : 's'} uploaded!`);
      }

      if (files.length === 1 && lastUploadedImage) {
        openA4Cropper(lastUploadedImage);
      }
    } catch (err) {
      $('uploadProgress').classList.add('hidden');
      showError(err.message);
    }
  }

  async function removeFile(fileId) {
    if (!state.job) return;
    try {
      const res = await api(`/api/jobs/${state.job.id}/files/${fileId}`, { method: 'DELETE' });
      state.job = res.job;
      state.pageUndoStacks.delete(fileId);
      renderFiles();
      updatePricingUI();
      showToast('Document removed');
    } catch (err) {
      showError(err.message);
    }
  }

  function pushPageUndo(pageId, blob) {
    if (!pageId || !blob) return;
    const stack = state.pageUndoStacks.get(pageId) || [];
    stack.push(blob);
    if (stack.length > 10) stack.shift();
    state.pageUndoStacks.set(pageId, stack);
  }

  async function quickAutoAdjustA4Page(page, btn) {
    if (!state.job || !page || !window.PassportStudio) return;
    const origLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Adjusting...';
    try {
      const resp = await fetch(window.apiUrl(page.previewUrl) + '&v=' + Date.now());
      if (!resp.ok) throw new Error('Could not load document image');
      const prevBlob = await resp.blob();

      const img = await new Promise((resolve, reject) => {
        const u = URL.createObjectURL(prevBlob);
        const el = new Image();
        el.onload = () => { URL.revokeObjectURL(u); resolve(el); };
        el.onerror = () => { URL.revokeObjectURL(u); reject(new Error('Image decode failed')); };
        el.src = u;
      });
      const srcCanvas = document.createElement('canvas');
      srcCanvas.width = img.naturalWidth;
      srcCanvas.height = img.naturalHeight;
      const sctx = srcCanvas.getContext('2d');
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, srcCanvas.width, srcCanvas.height);
      sctx.drawImage(img, 0, 0);

      const rec = window.PassportStudio.computeAutoAdjust(srcCanvas);
      const enhanced = window.PassportStudio.renderProcessedPhoto({
        sourceCanvas: srcCanvas,
        bgRemoved: false,
        brightness: Math.max(-18, Math.min(34, rec.brightness)),
        contrast: Math.max(4, Math.min(30, rec.contrast + 4)),
        warmth: Math.max(-14, Math.min(14, rec.warmth)),
        saturation: 6
      });
      const newBlob = await window.PassportStudio.canvasToJpegBlob(enhanced, 0.92);
      pushPageUndo(page.id, prevBlob);

      const res = await api(`/api/jobs/${state.job.id}/files/${page.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
        body: newBlob
      });
      state.job = res.job;
      state.pageOriginals.delete(page.id);
      renderFiles();
      showToast('Auto-Adjustment applied! Tap Undo to revert.');
    } catch (err) {
      showError(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  async function undoA4Page(pageId, btn) {
    if (!state.job) return;
    const stack = state.pageUndoStacks.get(pageId) || [];
    if (!stack.length) return;
    const prevBlob = stack.pop();
    btn.disabled = true;
    btn.textContent = 'Undoing...';
    try {
      const res = await api(`/api/jobs/${state.job.id}/files/${pageId}`, {
        method: 'PUT',
        headers: { 'Content-Type': prevBlob.type || 'image/jpeg' },
        body: prevBlob
      });
      state.job = res.job;
      state.pageOriginals.delete(pageId);
      renderFiles();
      showToast('Reverted previous edit!');
    } catch (err) {
      stack.push(prevBlob);
      showError(err.message);
    }
  }

  // -------------------------------------------------------------------------
  // OPTION 2: ID Card Front & Back + Freehand / 4-Corner Crop
  // -------------------------------------------------------------------------
  async function handleIdSideFile(side, file) {
    if (!file) return;
    showError('');
    try {
      const dataUrl = await readFileAsDataUrl(file);
      if (side === 'front') state.idCard.frontRawUrl = dataUrl;
      else state.idCard.backRawUrl = dataUrl;
      openIdCropper(side);
    } catch (err) {
      showError(err.message);
    }
  }

  function updateIdSlotUI(side) {
    const isFront = side === 'front';
    const canvas = isFront ? state.idCard.frontCanvas : state.idCard.backCanvas;
    const history = isFront ? state.idCard.frontHistory : state.idCard.backHistory;
    const slot = $(isFront ? 'idSlotFront' : 'idSlotBack');
    const img = $(isFront ? 'idFrontImg' : 'idBackImg');
    const empty = $(isFront ? 'idFrontEmpty' : 'idBackEmpty');
    const editRow = $(isFront ? 'idFrontEditRow' : 'idBackEditRow');
    const undoBtn = $(isFront ? 'btnIdFrontUndo' : 'btnIdBackUndo');

    if (canvas) {
      img.src = canvas.toDataURL('image/jpeg', 0.85);
      img.classList.remove('hidden');
      empty.classList.add('hidden');
      editRow.classList.remove('hidden');
      slot.classList.add('has-file');
    } else {
      img.src = '';
      img.classList.add('hidden');
      empty.classList.remove('hidden');
      editRow.classList.add('hidden');
      slot.classList.remove('has-file');
    }

    if (undoBtn) {
      undoBtn.classList.toggle('hidden', !history || history.length === 0);
    }

    $('btnIdContinue').disabled = !(state.idCard.frontCanvas || state.idCard.backCanvas);
    renderIdSheetPreview();
  }

  function cloneCanvas(src) {
    if (!src) return null;
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
  }

  function pushIdHistory(side, canvas) {
    if (!canvas) return;
    const hist = side === 'front' ? state.idCard.frontHistory : state.idCard.backHistory;
    hist.push(cloneCanvas(canvas));
    if (hist.length > 10) hist.shift();
  }

  function autoAdjustIdSide(side) {
    const isFront = side === 'front';
    const cur = isFront ? state.idCard.frontCanvas : state.idCard.backCanvas;
    if (!cur || !window.PassportStudio) return;
    pushIdHistory(side, cur);
    const rec = window.PassportStudio.computeAutoAdjust(cur);
    const enhanced = window.PassportStudio.renderProcessedPhoto({
      sourceCanvas: cur,
      bgRemoved: false,
      brightness: Math.max(-18, Math.min(34, rec.brightness)),
      contrast: Math.max(4, Math.min(30, rec.contrast + 4)),
      warmth: Math.max(-14, Math.min(14, rec.warmth)),
      saturation: 6
    });
    if (isFront) state.idCard.frontCanvas = enhanced;
    else state.idCard.backCanvas = enhanced;
    updateIdSlotUI(side);
    showToast(`ID Card ${isFront ? 'Front' : 'Back'} auto-adjusted! Tap Undo to revert.`);
  }

  function undoIdSide(side) {
    const isFront = side === 'front';
    const hist = isFront ? state.idCard.frontHistory : state.idCard.backHistory;
    if (!hist || !hist.length) return;
    const prev = hist.pop();
    if (isFront) state.idCard.frontCanvas = prev;
    else state.idCard.backCanvas = prev;
    updateIdSlotUI(side);
    showToast(`ID Card ${isFront ? 'Front' : 'Back'} edit undone!`);
  }

  function renderIdSheetPreview() {
    const previewCanvas = $('idSheetPreviewCanvas');
    if (!previewCanvas || !window.PassportStudio) return;
    const composed = window.PassportStudio.composeIdCardA4Sheet(
      state.idCard.frontCanvas,
      state.idCard.backCanvas,
      true
    );
    previewCanvas.width = composed.width;
    previewCanvas.height = composed.height;
    previewCanvas.getContext('2d').drawImage(composed, 0, 0);
  }

  async function continueFromIdCard() {
    if (!state.idCard.frontCanvas && !state.idCard.backCanvas) {
      return showError('Please upload Front or Back side of your ID Card.');
    }
    const btn = $('btnIdContinue');
    const prog = $('idUploadProgress');
    btn.disabled = true;
    prog.classList.remove('hidden');
    showError('');
    try {
      const sheetCanvas = window.PassportStudio.composeIdCardA4Sheet(
        state.idCard.frontCanvas,
        state.idCard.backCanvas,
        false
      );
      const blob = await window.PassportStudio.canvasToJpegBlob(sheetCanvas, 0.92);
      await replaceJobPagesWithBlob(blob, 'ID_Card_A4.jpg');
      prog.classList.add('hidden');
      configureStep2ForService();
      goToStep(2);
    } catch (err) {
      prog.classList.add('hidden');
      showError(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // OPTION 3: Passport Size Photo Studio (1.2 x 1.5 Fixed + 4 Optional Tools)
  // -------------------------------------------------------------------------
  async function handlePassportFile(file) {
    if (!file) return;
    showError('');
    try {
      const dataUrl = await readFileAsDataUrl(file);
      state.passport.rawUrl = dataUrl;
      openPassportCropper();
    } catch (err) {
      showError(err.message);
    }
  }

  function resetPassportEnhancements() {
    state.passport.bgRemoved = false;
    state.passport.alphaMask = null;
    state.passport.maskW = 0;
    state.passport.maskH = 0;
    state.passport.bgEngine = '';
    state.passport.bgColor = '#FFFFFF';
    state.passport.edgeSmooth = 22;
    state.passport.brightness = 0;
    state.passport.contrast = 0;
    state.passport.warmth = 0;
    state.passport.saturation = 0;
    state.passport.autoEnhanced = false;
    syncPassportControlInputs();
  }

  function syncPassportControlInputs() {
    $('slEdgeSmooth').value = state.passport.edgeSmooth;
    $('valEdgeSmooth').textContent = state.passport.edgeSmooth;
    $('slBrightness').value = state.passport.brightness;
    $('valBrightness').textContent = state.passport.brightness;
    $('slContrast').value = state.passport.contrast;
    $('valContrast').textContent = state.passport.contrast;
    $('slWarmth').value = state.passport.warmth;
    $('valWarmth').textContent = state.passport.warmth;
    $('slSaturation').value = state.passport.saturation;
    $('valSaturation').textContent = state.passport.saturation;

    $('edgeSmoothRow').classList.toggle('hidden', !state.passport.bgRemoved);
    $('btnUndoBg').style.display = state.passport.bgRemoved ? 'inline-flex' : 'none';
    $('btnRemoveBg').textContent = state.passport.bgRemoved ? 'Re-Remove Background (AI)' : 'Remove Background (AI)';
    $('btnAutoAdjust').classList.toggle('btn-primary', state.passport.autoEnhanced);
    $('btnAutoAdjust').classList.toggle('btn-outline', !state.passport.autoEnhanced);
    $('btnAutoAdjust').textContent = state.passport.autoEnhanced ? 'Auto Adjust: ON' : 'Auto Adjust';

    document.querySelectorAll('#bgSwatches .bg-swatch').forEach(sw => {
      sw.classList.toggle('active', sw.dataset.color.toUpperCase() === state.passport.bgColor.toUpperCase());
    });
    $('bgCustomColor').value = state.passport.bgColor;
  }

  function renderPassportAll() {
    if (!state.passport.croppedCanvas || !window.PassportStudio) return;
    const p = state.passport;
    const processed = window.PassportStudio.renderProcessedPhoto({
      sourceCanvas: p.croppedCanvas,
      bgRemoved: p.bgRemoved,
      alphaMask: p.alphaMask,
      maskW: p.maskW,
      maskH: p.maskH,
      bgColor: p.bgColor,
      edgeSmooth: p.edgeSmooth,
      brightness: p.brightness,
      contrast: p.contrast,
      warmth: p.warmth,
      saturation: p.saturation
    });
    p.processedCanvas = processed;

    // Single preview
    const singleEl = $('passportPhotoPreview');
    singleEl.width = processed.width;
    singleEl.height = processed.height;
    singleEl.getContext('2d').drawImage(processed, 0, 0);

    // Live Portrait A4 Sheet preview
    const sheet = window.PassportStudio.composePassportA4Sheet(processed, p.sets, true);
    const sheetEl = $('passportSheetPreviewCanvas');
    sheetEl.width = sheet.width;
    sheetEl.height = sheet.height;
    sheetEl.getContext('2d').drawImage(sheet, 0, 0);

    updatePassportQtyUI();
  }

  function updatePassportQtyUI() {
    const sets = state.passport.sets;
    const totalPhotos = sets * 6;
    const price = getPassportSheetPrice(sets);
    const rate6 = getPassportSetRate();
    const rate12 = getPassport12Rate();
    const disc = Math.max(0, rate6 * 2 - rate12);
    if ($('passCountLabel')) $('passCountLabel').textContent = `${totalPhotos} Photos`;
    if ($('passRowsLabel')) {
      $('passRowsLabel').textContent = sets >= 2
        ? '2 Rows (Max 12 Photos)'
        : '1 Row on A4 (Max 12)';
    }
    if ($('passTotalPrice')) $('passTotalPrice').textContent = fmtMoney(price);
    if ($('passDiscountNote')) {
      if (sets >= 2 && disc > 0) {
        $('passDiscountNote').textContent = `${fmtMoney(disc)} Discount Applied! (was ${fmtMoney(rate6 * 2)})`;
      } else if (disc > 0) {
        $('passDiscountNote').textContent = `Tap + for 12 photos at ${fmtMoney(rate12)} (${fmtMoney(disc)} OFF)`;
      } else {
        $('passDiscountNote').textContent = '';
      }
    }
    if ($('btnPassMinus')) $('btnPassMinus').disabled = sets <= 1;
    if ($('btnPassPlus')) $('btnPassPlus').disabled = sets >= 2;
  }

  async function runBackgroundRemoval() {
    if (!state.passport.croppedCanvas) return;
    const btn = $('btnRemoveBg');
    const note = $('bgStatusNote');
    btn.disabled = true;
    btn.textContent = 'Removing...';
    note.className = 'notice notice-info';
    note.textContent = 'Loading AI background remover...';
    note.classList.remove('hidden');

    try {
      const res = await window.PassportStudio.removeBackground(
        state.passport.croppedCanvas,
        msg => { note.textContent = msg; }
      );
      state.passport.alphaMask = res.mask;
      state.passport.maskW = res.width;
      state.passport.maskH = res.height;
      state.passport.bgRemoved = true;
      state.passport.bgEngine = res.engine;

      if (res.engine === 'mediapipe') {
        note.className = 'notice notice-success';
        note.textContent = 'Background removed accurately! Pick a background color below.';
      } else {
        note.className = 'notice notice-warning';
        note.textContent = 'Offline mode: used edge remover. Works best on plain walls.';
      }
      syncPassportControlInputs();
      renderPassportAll();
    } catch (err) {
      note.className = 'notice notice-danger';
      note.textContent = 'Could not remove background: ' + err.message;
    } finally {
      btn.disabled = false;
      syncPassportControlInputs();
    }
  }

  function toggleAutoAdjust() {
    if (!state.passport.croppedCanvas) return;
    if (state.passport.autoEnhanced) {
      state.passport.autoEnhanced = false;
      state.passport.brightness = 0;
      state.passport.contrast = 0;
      state.passport.warmth = 0;
      state.passport.saturation = 0;
      showToast('Auto Adjust turned off');
    } else {
      const rec = window.PassportStudio.computeAutoAdjust(state.passport.croppedCanvas);
      state.passport.brightness = rec.brightness;
      state.passport.contrast = rec.contrast;
      state.passport.warmth = rec.warmth;
      state.passport.saturation = rec.saturation;
      state.passport.autoEnhanced = true;
      showToast('Studio Auto Adjust applied!');
    }
    syncPassportControlInputs();
    renderPassportAll();
  }

  async function continueFromPassport() {
    if (!state.passport.processedCanvas) {
      return showError('Please upload and crop your passport photo first.');
    }
    const btn = $('btnPassportContinue');
    const prog = $('passUploadProgress');
    btn.disabled = true;
    prog.classList.remove('hidden');
    showError('');
    try {
      const sheetCanvas = window.PassportStudio.composePassportA4Sheet(
        state.passport.processedCanvas,
        state.passport.sets,
        false
      );
      const blob = await window.PassportStudio.canvasToJpegBlob(sheetCanvas, 0.94);
      const fname = `Passport_${state.passport.sets * 6}_Photos_A4.jpg`;
      await replaceJobPagesWithBlob(blob, fname);
      prog.classList.add('hidden');
      configureStep2ForService();
      goToStep(2);
    } catch (err) {
      prog.classList.add('hidden');
      showError(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // Shared Smart Crop & Rotate Modal
  // -------------------------------------------------------------------------
  function ensureCropper() {
    if (!state.cropper) {
      state.cropper = new window.DocCropper($('cropCanvas'));
      state.cropper.onHistoryChange = info => {
        const undoBtn = $('btnCropUndo');
        if (undoBtn) undoBtn.disabled = !info.canUndo;
        const autoBtn = $('btnCropAutoAdjust');
        if (autoBtn) {
          autoBtn.classList.toggle('btn-primary', info.enhanceActive);
          autoBtn.classList.toggle('btn-outline', !info.enhanceActive);
          autoBtn.textContent = info.enhanceActive ? '✨ Auto Adjust: ON' : '✨ Auto Adjust';
        }
        if (state.cropContext === 'a4') {
          document.querySelectorAll('#aspectChips .chip').forEach(ch => {
            const want = ch.dataset.aspect ? parseFloat(ch.dataset.aspect) : null;
            ch.classList.toggle('active', (!want && !info.aspectRatio) || (want && info.aspectRatio && Math.abs(want - info.aspectRatio) < 0.01));
          });
        } else if (state.cropContext === 'id_front' || state.cropContext === 'id_back') {
          document.querySelectorAll('#idCropModeChips .chip').forEach(ch => {
            ch.classList.toggle('active', ch.dataset.cropMode === info.cropMode);
          });
        }
      };
    }
    return state.cropper;
  }

  function setupCropModalUI(context) {
    state.cropContext = context;
    const isA4 = context === 'a4';
    const isId = context === 'id_front' || context === 'id_back';
    const isPass = context === 'passport';

    $('aspectChips').classList.toggle('hidden', !isA4);
    $('idCropModeChips').classList.toggle('hidden', !isId);
    $('passportRatioBadge').classList.toggle('hidden', !isPass);
    if ($('btnCropAutoAdjust')) $('btnCropAutoAdjust').classList.toggle('hidden', isPass);
    if ($('btnCropUndo')) $('btnCropUndo').disabled = true;

    if (isA4) {
      $('cropModalTitle').textContent = 'Crop & Rotate A4 Document';
      $('cropModalSub').textContent = 'Drag corners to crop extra borders, or rotate to fix orientation.';
      $('btnApplyCrop').textContent = 'Apply Crop & Save';
    } else if (isId) {
      const sideLabel = context === 'id_front' ? 'Front Side' : 'Back Side';
      $('cropModalTitle').textContent = `Crop ID Card — ${sideLabel}`;
      $('cropModalSub').textContent = 'Freehand crop! Use "4-Corner Straighten" if the card photo is tilted.';
      $('btnApplyCrop').textContent = `Save ${sideLabel}`;
    } else if (isPass) {
      $('cropModalTitle').textContent = 'Crop Passport Photo (1.2 × 1.5)';
      $('cropModalSub').textContent = 'Fixed 1.2 : 1.5 ratio — align face inside the oval guide.';
      $('btnApplyCrop').textContent = 'Use This Photo (Arrange 6 on A4)';
    }
  }

  async function openA4Cropper(page) {
    state.editingPageId = page.id;
    setupCropModalUI('a4');
    $('cropModal').classList.remove('hidden');
    const c = ensureCropper();
    c.showFaceGuide = false;
    c.cropMode = 'rect';
    c.aspectRatio = null;
    document.querySelectorAll('#aspectChips .chip').forEach(ch => ch.classList.toggle('active', !ch.dataset.aspect));
    try {
      await c.loadImage(window.apiUrl(page.previewUrl) + '&v=' + Date.now());
    } catch (err) {
      closeCropper();
      showError(err.message);
    }
  }

  async function openIdCropper(side) {
    const rawUrl = side === 'front' ? state.idCard.frontRawUrl : state.idCard.backRawUrl;
    if (!rawUrl) return;
    setupCropModalUI(side === 'front' ? 'id_front' : 'id_back');
    $('cropModal').classList.remove('hidden');
    const c = ensureCropper();
    c.showFaceGuide = false;
    c.cropMode = 'rect';
    c.aspectRatio = null;
    document.querySelectorAll('#idCropModeChips .chip').forEach(ch => {
      ch.classList.toggle('active', ch.dataset.cropMode === 'rect');
    });
    try {
      await c.loadImage(rawUrl);
    } catch (err) {
      closeCropper();
      showError(err.message);
    }
  }

  async function openPassportCropper() {
    if (!state.passport.rawUrl) return;
    setupCropModalUI('passport');
    $('cropModal').classList.remove('hidden');
    const c = ensureCropper();
    c.showFaceGuide = true;
    c.cropMode = 'rect';
    c.aspectRatio = 1.2 / 1.5; // EXACT 1.2 : 1.5 = 0.8 locked ratio!
    try {
      await c.loadImage(state.passport.rawUrl);
    } catch (err) {
      closeCropper();
      showError(err.message);
    }
  }

  function closeCropper() {
    $('cropModal').classList.add('hidden');
    state.editingPageId = null;
  }

  async function applyCropAndSave() {
    const c = state.cropper;
    if (!c) return;
    const btn = $('btnApplyCrop');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Processing...';
    try {
      if (state.cropContext === 'a4') {
        if (!state.editingPageId || !state.job) return;
        const page = (state.job.pages || []).find(p => p.id === state.editingPageId);
        if (page) {
          try {
            const prevResp = await fetch(window.apiUrl(page.previewUrl) + '&v=' + Date.now());
            if (prevResp.ok) pushPageUndo(page.id, await prevResp.blob());
          } catch (_) {}
        }
        const blob = await c.exportBlob(2400, 0.92);
        const res = await api(`/api/jobs/${state.job.id}/files/${state.editingPageId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'image/jpeg' },
          body: blob
        });
        state.job = res.job;
        state.pageOriginals.delete(state.editingPageId);
        closeCropper();
        renderFiles();
        showToast('Crop & adjustment saved!');
      } else if (state.cropContext === 'id_front' || state.cropContext === 'id_back') {
        const cropped = c.exportCanvas(1600);
        if (state.cropContext === 'id_front') {
          if (state.idCard.frontCanvas) pushIdHistory('front', state.idCard.frontCanvas);
          state.idCard.frontCanvas = cropped;
          updateIdSlotUI('front');
        } else {
          if (state.idCard.backCanvas) pushIdHistory('back', state.idCard.backCanvas);
          state.idCard.backCanvas = cropped;
          updateIdSlotUI('back');
        }
        closeCropper();
        showToast('ID Card side saved!');
      } else if (state.cropContext === 'passport') {
        // Export crisp 600x750+ (exact 1.2:1.5) passport portrait canvas
        const cropped = c.exportCanvas(900);
        // Normalize exact 1.2 : 1.5 dimensions so there's zero rounding drift
        const targetW = 720;
        const targetH = 900;
        const norm = document.createElement('canvas');
        norm.width = targetW;
        norm.height = targetH;
        const nctx = norm.getContext('2d');
        nctx.fillStyle = '#ffffff';
        nctx.fillRect(0, 0, targetW, targetH);
        nctx.imageSmoothingEnabled = true;
        nctx.imageSmoothingQuality = 'high';
        nctx.drawImage(cropped, 0, 0, targetW, targetH);

        state.passport.croppedCanvas = norm;
        resetPassportEnhancements();
        $('passportDropzone').classList.add('hidden');
        $('passportStudioArea').classList.remove('hidden');
        $('bgStatusNote').classList.add('hidden');
        closeCropper();
        renderPassportAll();
        showToast('6 Passport photos arranged on Portrait A4!');
      }
    } catch (err) {
      showError(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  // -------------------------------------------------------------------------
  // Step 2 -> Step 3 (Save print settings & show payment QR)
  // -------------------------------------------------------------------------
  async function convertBlobToGrayscaleJpeg(srcBlob) {
    const url = URL.createObjectURL(srcBlob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Could not decode image for B&W conversion'));
        el.src = url;
      });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, c.width, c.height);
      const d = imgData.data;
      // True luminance grayscale with gentle Xerox contrast lift for crisp B&W output
      for (let i = 0; i < d.length; i += 4) {
        let g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        g = (g - 128) * 1.12 + 128;
        g = g < 0 ? 0 : (g > 255 ? 255 : g);
        d[i] = g;
        d[i + 1] = g;
        d[i + 2] = g;
        d[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
      return await new Promise((resolve, reject) => {
        c.toBlob(b => (b ? resolve(b) : reject(new Error('Grayscale export failed'))), 'image/jpeg', 0.93);
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function syncPagesColorModeForPrint(colorMode) {
    if (!state.job || !Array.isArray(state.job.pages)) return;
    const wantBw = colorMode === 'bw' && state.serviceType !== 'passport';
    for (const p of state.job.pages) {
      if (p.type !== 'image') continue;
      let rec = state.pageOriginals.get(p.id);
      if (wantBw) {
        if (!rec) {
          const resp = await fetch(window.apiUrl(p.previewUrl) + '&v=' + Date.now());
          if (!resp.ok) continue;
          const origBlob = await resp.blob();
          rec = { blob: origBlob, isBw: false, size: p.size };
          state.pageOriginals.set(p.id, rec);
        }
        if (!rec.isBw) {
          const bwBlob = await convertBlobToGrayscaleJpeg(rec.blob);
          const up = await api(`/api/jobs/${state.job.id}/files/${p.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'image/jpeg' },
            body: bwBlob
          });
          state.job = up.job;
          rec.isBw = true;
        }
      } else if (rec && rec.isBw && rec.blob) {
        // Customer switched back from B&W -> Color: restore original color image!
        const up = await api(`/api/jobs/${state.job.id}/files/${p.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': rec.blob.type || 'image/jpeg' },
          body: rec.blob
        });
        state.job = up.job;
        rec.isBw = false;
      }
    }
  }

  async function proceedToPayment() {
    if (!state.job || !state.job.pages.length) {
      return showError('Please upload at least one document.');
    }
    const copies = Math.max(1, Math.min(state.config.maxCopies || 100, parseInt($('copiesInput').value, 10) || 1));
    $('copiesInput').value = copies;

    const btn = $('btnToStep3');
    btn.disabled = true;
    const effectiveMode = state.serviceType === 'passport' ? 'color' : state.selectedMode;
    btn.textContent = effectiveMode === 'bw' ? 'Preparing B&W Print...' : 'Preparing...';
    try {
      // Ensure true Grayscale pixels when B&W is chosen (guarantees B&W even on fallback Windows printers!)
      await syncPagesColorModeForPrint(effectiveMode);

      const payload = {
        jobType: state.serviceType || 'a4',
        printer: $('printerSelect').value,
        colorMode: effectiveMode,
        copies,
        customerNote: $('customerNote').value.trim()
      };
      if (state.serviceType === 'passport') {
        payload.passportSets = state.passport.sets;
      }

      const res = await api(`/api/jobs/${state.job.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      state.job = res.job;
      renderPaymentStep();
      goToStep(3);
    } catch (err) {
      showError(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Proceed to Payment →';
    }
  }

  function renderPaymentStep() {
    const j = state.job;
    const cfg = state.config;
    $('payJobNumber').textContent = j.jobNumber;
    $('payPrinter').textContent = j.printer;
    if (j.jobType === 'passport') {
      $('payDetails').textContent = `Passport Photo (${j.photoCount || 6} photos) • Photo Paper • ${j.copies} sheet${j.copies === 1 ? '' : 's'}`;
    } else if (j.jobType === 'id_card') {
      const modeLabel = j.colorMode === 'color' ? 'Color' : 'B&W';
      $('payDetails').textContent = `ID Card • ${modeLabel} • ${j.copies} cop${j.copies === 1 ? 'y' : 'ies'}`;
    } else {
      const modeLabel = j.colorMode === 'color' ? 'Color' : 'Black & White';
      $('payDetails').textContent = `${modeLabel} • ${j.pageCount} pg × ${j.copies} cop${j.copies === 1 ? 'y' : 'ies'}`;
    }
    $('payTotal').textContent = fmtMoney(j.totalAmount);
    $('testPayAmount').textContent = fmtMoney(j.totalAmount);
    if ($('cashPayAmount')) $('cashPayAmount').textContent = fmtMoney(j.totalAmount);
    if ($('manualPayAmount')) $('manualPayAmount').textContent = fmtMoney(j.totalAmount);

    const notice = $('controlModeNotice');
    if (j.jobType === 'passport') {
      notice.className = 'notice notice-info';
      notice.innerHTML = '📷 <strong>Passport Size Photo:</strong> Admin will be alerted to place <strong>Glossy Photo Paper</strong> in the printer before printing.';
    } else if (j.requiresApproval) {
      notice.className = 'notice notice-warning';
      notice.textContent = 'Admin Approval Control is ON: After payment, the shop counter will quickly approve and release your print.';
    } else {
      notice.className = 'notice notice-success';
      notice.textContent = 'Auto-Print is ON: Your document will print automatically right after payment confirmation!';
    }

    const ppEnabled = Boolean(cfg.phonepeEnabled);
    const ppSection = $('phonepeSection');
    if (ppSection) {
      ppSection.classList.toggle('hidden', !ppEnabled);
      if (ppEnabled) {
        $('phonepePayAmount').textContent = fmtMoney(j.totalAmount);
        $('phonepeModeHint').textContent = cfg.phonepeEnv === 'production'
          ? 'Instant bank verification • No manual UTR needed'
          : 'PhonePe Sandbox (Test) mode active';
      }
    }

    if ($('upiSection')) $('upiSection').classList.add('hidden');
    const hasUpi = Boolean(cfg.upiId && cfg.upiId.trim());
    if ($('upiAppLaunchBlock')) $('upiAppLaunchBlock').classList.toggle('hidden', !hasUpi);
    if ($('upiIdRow')) $('upiIdRow').classList.toggle('hidden', !hasUpi);
    if ($('upiQrBlock')) $('upiQrBlock').classList.toggle('hidden', !hasUpi);
    if (hasUpi) {
      $('upiMissingNotice').classList.add('hidden');
      const pa = encodeURIComponent(cfg.upiId.trim());
      const pn = encodeURIComponent((cfg.upiPayeeName || cfg.shopName || 'Print Shop').slice(0, 40));
      const upiQuery = `pa=${pa}&pn=${pn}&cu=INR`;
      const upiUrl = `upi://pay?${upiQuery}`;
      state.currentUpiUrl = upiUrl;

      // Wire 1-tap same-phone UPI app launchers (no 2nd phone needed!)
      if ($('upiDeepLink')) $('upiDeepLink').href = upiUrl;
      if ($('linkPhonePe')) $('linkPhonePe').href = `phonepe://pay?${upiQuery}`;
      if ($('linkGPay')) $('linkGPay').href = `tez://upi/pay?${upiQuery}`;
      if ($('linkPaytm')) $('linkPaytm').href = `paytmmp://pay?${upiQuery}`;
      if ($('linkBhim')) $('linkBhim').href = `bhim://pay?${upiQuery}`;

      $('upiIdPill').textContent = `UPI ID: ${cfg.upiId.trim()}`;
      $('utrLabel').textContent = cfg.requireUtrForUpi
        ? 'UTR / Transaction Reference (Required for Online)'
        : 'UTR / Transaction Reference (Optional)';
      window.OfflineQR.renderToElement($('upiQrFrame'), upiUrl, 190);
    } else if (ppEnabled) {
      $('upiMissingNotice').classList.add('hidden');
    } else {
      state.currentUpiUrl = '';
      $('upiMissingNotice').classList.remove('hidden');
    }

    $('testModeBox').classList.toggle('hidden', !cfg.testMode);
  }

  async function startPhonePePayment() {
    if (!state.job) return;
    const btn = $('btnPhonePePay');
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = 'Opening PhonePe...';
    showError('');
    try {
      const res = await api(`/api/jobs/${state.job.id}/phonepe/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnBaseUrl: window.location.origin })
      });
      if (!res.redirectUrl) throw new Error('PhonePe did not return a payment page URL.');
      window.location.href = res.redirectUrl;
    } catch (err) {
      showError(err.message);
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }

  async function checkPhonePeReturn() {
    const params = new URLSearchParams(window.location.search);
    const jobId = params.get('jobId');
    const tok = params.get('t');
    const isPp = params.get('pp') === '1';
    if (!jobId || !tok || !isPp) return false;

    state.accessToken = tok;
    goToStep(4);
    $('statusTitle').textContent = 'Verifying PhonePe Payment...';
    $('statusMessage').textContent = 'Confirming your payment directly with PhonePe. Your print will start automatically!';

    try {
      const data = await api(`/api/jobs/${jobId}/phonepe/verify`, { method: 'POST' });
      state.job = data.job;
      renderStatus(state.job);
      subscribeJobStatus(state.job.id);
      if (window.history && window.history.replaceState) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
      if (data.state === 'PENDING' && state.job.paymentStatus !== 'paid') {
        let tries = 0;
        const retry = setInterval(async () => {
          tries++;
          try {
            const r = await api(`/api/jobs/${jobId}/phonepe/verify`, { method: 'POST' });
            state.job = r.job;
            renderStatus(state.job);
            if (r.state !== 'PENDING' || state.job.paymentStatus === 'paid' || tries >= 12) {
              clearInterval(retry);
            }
          } catch (_) {
            if (tries >= 12) clearInterval(retry);
          }
        }, 3000);
      }
      return true;
    } catch (err) {
      showError('Payment check error: ' + err.message);
      return false;
    }
  }

  function downloadUpiQrImage() {
    if (!state.currentUpiUrl || !state.job || !state.config) return showToast('QR code is not ready yet.');
    const qrCanvas = document.createElement('canvas');
    window.OfflineQR.renderToCanvas(qrCanvas, state.currentUpiUrl, 420, 4);
    const pad = 28, headerH = 56, footerH = 68;
    const out = document.createElement('canvas');
    out.width = qrCanvas.width + pad * 2;
    out.height = qrCanvas.height + headerH + footerH;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(state.config.shopName || 'Auto Print', out.width / 2, 34);
    ctx.drawImage(qrCanvas, pad, headerH);
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText(`Pay ${fmtMoney(state.job.totalAmount)}  •  ${state.job.jobNumber}`, out.width / 2, headerH + qrCanvas.height + 28);
    ctx.fillStyle = '#475569';
    ctx.font = '15px sans-serif';
    ctx.fillText(`UPI: ${state.config.upiId || ''}`, out.width / 2, headerH + qrCanvas.height + 54);
    const link = document.createElement('a');
    link.download = `QR-${state.job.jobNumber}.png`;
    link.href = out.toDataURL('image/png');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('QR saved! Open PhonePe/GPay → Scan from Gallery.');
  }

  function copyUpiId() {
    const upi = (state.config && state.config.upiId || '').trim();
    if (!upi) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(upi).then(() => showToast('UPI ID copied: ' + upi)).catch(() => showToast('UPI ID: ' + upi));
    } else {
      showToast('UPI ID: ' + upi);
    }
  }

  async function submitPayment(method) {
    const utrRef = $('utrInput').value.trim();
    const btn = method === 'test'
      ? $('btnTestPay')
      : (method === 'cash' ? $('btnCashPay') : $('btnConfirmUpiPaid'));
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Submitting...';
    showError('');
    try {
      const res = await api(`/api/jobs/${state.job.id}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, utrRef })
      });
      state.job = res.job;
      goToStep(4);
      renderStatus(state.job);
      subscribeJobStatus(state.job.id);
    } catch (err) {
      showError(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  // -------------------------------------------------------------------------
  // Step 4: Live Job Status
  // -------------------------------------------------------------------------
  function renderStatus(j) {
    $('statusJobBadge').textContent = j.jobNumber;
    $('stPrinter').textContent = j.printer;
    $('stMode').textContent = j.jobType === 'passport'
      ? 'Passport Photo (Color • Photo Paper)'
      : (j.colorMode === 'color' ? 'Color Print' : 'Black & White');
    $('stPagesCopies').textContent = j.jobType === 'passport'
      ? `${j.photoCount || 6} photos × ${j.copies} sheet${j.copies === 1 ? '' : 's'}`
      : `${j.pageCount} page(s) × ${j.copies} cop${j.copies === 1 ? 'y' : 'ies'}`;
    $('stAmount').textContent = fmtMoney(j.totalAmount);
    $('stPayStatus').textContent = (j.paymentStatus || 'unpaid').replace(/_/g, ' ').toUpperCase();

    if ($('cashCodeBox') && $('cashCodeText')) {
      const showCashCode = j.paymentMethod === 'cash' && j.cashCode && j.status === 'awaiting_approval';
      $('cashCodeBox').classList.toggle('hidden', !showCashCode);
      if (showCashCode) $('cashCodeText').textContent = `CASH-${j.cashCode}`;
    }

    const showPayNow = j.status === 'approved_pay_now';
    if ($('approvedPayNowBox')) {
      $('approvedPayNowBox').classList.toggle('hidden', !showPayNow);
      if (showPayNow) {
        if ($('apnAmount')) $('apnAmount').textContent = fmtMoney(j.totalAmount);
        if ($('apnUpiPill') && state.config && state.config.upiId) {
          $('apnUpiPill').textContent = `UPI ID: ${state.config.upiId.trim()}`;
        }
      }
    }

    const circle = $('statusCircle');
    const spinner = $('statusSpinner');
    const glyph = $('statusGlyph');
    const title = $('statusTitle');
    const msg = $('statusMessage');

    circle.className = 'status-circle';
    spinner.classList.add('hidden');
    glyph.classList.add('hidden');

    switch (j.status) {
      case 'approved_pay_now':
        circle.classList.add('waiting');
        glyph.classList.remove('hidden');
        glyph.textContent = '₹';
        title.textContent = 'Approved! Pay to Auto-Print';
        msg.textContent = j.printMessage || 'Shopkeeper approved your document. Open your UPI app below, pay, and tap "I Have Paid" to print automatically!';
        break;
      case 'awaiting_approval':
        circle.classList.add('waiting');
        spinner.classList.remove('hidden');
        title.textContent = 'Waiting for Shop Approval';
        msg.textContent = j.printMessage || 'Your payment was submitted. The shop admin will approve and start printing shortly.';
        break;
      case 'awaiting_payment_verify':
        circle.classList.add('waiting');
        spinner.classList.remove('hidden');
        title.textContent = 'Verifying Payment...';
        msg.textContent = j.printMessage || 'Please wait a moment while your UPI payment is confirmed.';
        break;
      case 'queued_for_agent':
        circle.classList.add('printing');
        spinner.classList.remove('hidden');
        title.textContent = 'Queued for Auto-Print';
        msg.textContent = j.printMessage || 'Your print job is queued and will start printing automatically.';
        break;
      case 'printing':
        circle.classList.add('printing');
        spinner.classList.remove('hidden');
        title.textContent = 'Printing Your Document...';
        msg.textContent = j.printMessage || `Sending to ${j.printer}. Please collect your pages from the printer tray!`;
        break;
      case 'printed':
        circle.classList.add('printed');
        glyph.classList.remove('hidden');
        glyph.textContent = '✓';
        title.textContent = 'Printed Successfully!';
        msg.textContent = j.printMessage || 'Your document has been printed. Please collect it from the counter/printer.';
        cleanupSubscription();
        break;
      case 'denied':
        circle.classList.add('error');
        glyph.classList.remove('hidden');
        glyph.textContent = '✕';
        title.textContent = 'Print Request Denied';
        msg.textContent = j.denyReason || 'Please contact the shop counter for assistance.';
        cleanupSubscription();
        break;
      case 'print_failed':
        circle.classList.add('error');
        glyph.classList.remove('hidden');
        glyph.textContent = '!';
        title.textContent = 'Printer Error';
        msg.textContent = j.printMessage || 'Could not print automatically. Please notify the shop counter with your Job ID.';
        break;
      default:
        circle.classList.add('waiting');
        spinner.classList.remove('hidden');
        title.textContent = 'Order Received';
        msg.textContent = j.printMessage || '';
    }
  }

  function cleanupSubscription() {
    if (state.sse) { state.sse.close(); state.sse = null; }
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  function subscribeJobStatus(jobId) {
    cleanupSubscription();
    if (typeof EventSource !== 'undefined') {
      const es = new EventSource(window.apiUrl(`/api/jobs/${jobId}/events?t=${encodeURIComponent(state.accessToken)}`));
      state.sse = es;
      es.addEventListener('job_update', ev => {
        try {
          state.job = JSON.parse(ev.data);
          renderStatus(state.job);
        } catch (_) {}
      });
    }
    state.pollTimer = setInterval(async () => {
      try {
        const res = await api(`/api/jobs/${jobId}`);
        state.job = res.job;
        renderStatus(state.job);
      } catch (_) {}
    }, 4000);
  }

  function resetForNewPrint() {
    cleanupSubscription();
    state.job = null;
    state.accessToken = '';
    state.pageOriginals.clear();
    state.pageUndoStacks.clear();
    $('fileList').innerHTML = '';
    $('btnToStep2').disabled = true;
    $('customerNote').value = '';
    $('utrInput').value = '';
    $('copiesInput').value = state.config ? (state.config.defaultCopies || 1) : 1;
    state.selectedMode = state.config && state.config.defaultColorMode === 'color' ? 'color' : 'bw';

    // Reset ID Card
    state.idCard = { frontRawUrl: null, frontCanvas: null, frontHistory: [], backRawUrl: null, backCanvas: null, backHistory: [] };
    updateIdSlotUI('front');
    updateIdSlotUI('back');

    // Reset Passport Photo
    state.passport.rawUrl = null;
    state.passport.croppedCanvas = null;
    state.passport.processedCanvas = null;
    state.passport.sets = 1;
    resetPassportEnhancements();
    $('passportDropzone').classList.remove('hidden');
    $('passportStudioArea').classList.add('hidden');
    $('bgStatusNote').classList.add('hidden');

    selectService(null);
    updateModeCards();
    updatePricingUI();
    goToStep(1);
    loadConfig().catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Event Binding
  // -------------------------------------------------------------------------
  function bindEvents() {
    // 3 Top-Level Service Buttons
    $('btnChooseA4').addEventListener('click', () => selectService('a4'));
    $('btnChooseIdCard').addEventListener('click', () => selectService('id_card'));
    $('btnChoosePassport').addEventListener('click', () => selectService('passport'));

    $('btnBackToServicesFromA4').addEventListener('click', () => selectService(null));
    $('btnBackToServicesFromId').addEventListener('click', () => selectService(null));
    $('btnBackToServicesFromPass').addEventListener('click', () => selectService(null));

    // --- Option 1: A4 Document ---
    $('btnPickFiles').addEventListener('click', () => $('fileInput').click());
    $('btnTakePhoto').addEventListener('click', () => $('cameraInput').click());
    $('fileInput').addEventListener('change', e => { handleFilesSelected(e.target.files); e.target.value = ''; });
    $('cameraInput').addEventListener('change', e => { handleFilesSelected(e.target.files); e.target.value = ''; });

    const dz = $('dropzone');
    dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('dragover'); handleFilesSelected(e.dataTransfer.files); });

    $('btnToStep2').addEventListener('click', () => {
      configureStep2ForService();
      goToStep(2);
    });

    // --- Option 2: ID Card ---
    $('btnIdFrontUpload').addEventListener('click', () => $('idFrontFileInput').click());
    $('btnIdFrontCam').addEventListener('click', () => $('idFrontCamInput').click());
    $('idFrontFileInput').addEventListener('change', e => { handleIdSideFile('front', e.target.files[0]); e.target.value = ''; });
    $('idFrontCamInput').addEventListener('change', e => { handleIdSideFile('front', e.target.files[0]); e.target.value = ''; });
    $('btnIdFrontCrop').addEventListener('click', () => openIdCropper('front'));
    if ($('btnIdFrontAuto')) $('btnIdFrontAuto').addEventListener('click', () => autoAdjustIdSide('front'));
    if ($('btnIdFrontUndo')) $('btnIdFrontUndo').addEventListener('click', () => undoIdSide('front'));
    $('idFrontPreviewWrap').addEventListener('click', () => {
      if (state.idCard.frontRawUrl) openIdCropper('front');
      else $('idFrontFileInput').click();
    });
    $('btnIdFrontRemove').addEventListener('click', () => {
      state.idCard.frontRawUrl = null;
      state.idCard.frontCanvas = null;
      state.idCard.frontHistory = [];
      updateIdSlotUI('front');
    });

    $('btnIdBackUpload').addEventListener('click', () => $('idBackFileInput').click());
    $('btnIdBackCam').addEventListener('click', () => $('idBackCamInput').click());
    $('idBackFileInput').addEventListener('change', e => { handleIdSideFile('back', e.target.files[0]); e.target.value = ''; });
    $('idBackCamInput').addEventListener('change', e => { handleIdSideFile('back', e.target.files[0]); e.target.value = ''; });
    $('btnIdBackCrop').addEventListener('click', () => openIdCropper('back'));
    if ($('btnIdBackAuto')) $('btnIdBackAuto').addEventListener('click', () => autoAdjustIdSide('back'));
    if ($('btnIdBackUndo')) $('btnIdBackUndo').addEventListener('click', () => undoIdSide('back'));
    $('idBackPreviewWrap').addEventListener('click', () => {
      if (state.idCard.backRawUrl) openIdCropper('back');
      else $('idBackFileInput').click();
    });
    $('btnIdBackRemove').addEventListener('click', () => {
      state.idCard.backRawUrl = null;
      state.idCard.backCanvas = null;
      state.idCard.backHistory = [];
      updateIdSlotUI('back');
    });

    $('btnIdContinue').addEventListener('click', continueFromIdCard);

    // --- Option 3: Passport Size Photo ---
    $('btnPassportUpload').addEventListener('click', () => $('passportFileInput').click());
    $('btnPassportCam').addEventListener('click', () => $('passportCamInput').click());
    $('passportFileInput').addEventListener('change', e => { handlePassportFile(e.target.files[0]); e.target.value = ''; });
    $('passportCamInput').addEventListener('change', e => { handlePassportFile(e.target.files[0]); e.target.value = ''; });
    $('btnPassportRecrop').addEventListener('click', openPassportCropper);
    $('btnPassportReplace').addEventListener('click', () => $('passportFileInput').click());

    $('btnRemoveBg').addEventListener('click', runBackgroundRemoval);
    $('btnUndoBg').addEventListener('click', () => {
      state.passport.bgRemoved = false;
      $('bgStatusNote').classList.add('hidden');
      syncPassportControlInputs();
      renderPassportAll();
      showToast('Original background restored');
    });
    $('btnAutoAdjust').addEventListener('click', toggleAutoAdjust);

    document.querySelectorAll('#bgSwatches .bg-swatch').forEach(sw => {
      sw.addEventListener('click', async () => {
        state.passport.bgColor = sw.dataset.color;
        syncPassportControlInputs();
        if (!state.passport.bgRemoved) {
          await runBackgroundRemoval();
          return;
        }
        renderPassportAll();
      });
    });
    $('bgCustomColor').addEventListener('change', async e => {
      state.passport.bgColor = e.target.value;
      syncPassportControlInputs();
      if (!state.passport.bgRemoved) {
        await runBackgroundRemoval();
        return;
      }
      renderPassportAll();
    });
    $('bgCustomColor').addEventListener('input', e => {
      state.passport.bgColor = e.target.value;
      syncPassportControlInputs();
      if (state.passport.bgRemoved) renderPassportAll();
    });

    const bindSlider = (sliderId, valId, prop) => {
      $(sliderId).addEventListener('input', e => {
        const v = parseInt(e.target.value, 10) || 0;
        state.passport[prop] = v;
        $(valId).textContent = v;
        if (prop !== 'edgeSmooth') state.passport.autoEnhanced = false;
        renderPassportAll();
      });
    };
    bindSlider('slEdgeSmooth', 'valEdgeSmooth', 'edgeSmooth');
    bindSlider('slBrightness', 'valBrightness', 'brightness');
    bindSlider('slContrast', 'valContrast', 'contrast');
    bindSlider('slWarmth', 'valWarmth', 'warmth');
    bindSlider('slSaturation', 'valSaturation', 'saturation');

    $('btnResetLighting').addEventListener('click', () => {
      state.passport.brightness = 0;
      state.passport.contrast = 0;
      state.passport.warmth = 0;
      state.passport.saturation = 0;
      state.passport.autoEnhanced = false;
      syncPassportControlInputs();
      renderPassportAll();
      showToast('Lighting reset');
    });

    $('btnPassPlus').addEventListener('click', () => {
      if (state.passport.sets < 2) {
        state.passport.sets = 2;
        renderPassportAll();
        const disc = Math.max(0, getPassportSetRate() * 2 - getPassport12Rate());
        showToast(disc > 0
          ? `12 photos set — ${fmtMoney(disc)} discount applied (${fmtMoney(getPassport12Rate())})!`
          : '12 photos set on A4 (max reached)!');
      }
    });
    $('btnPassMinus').addEventListener('click', () => {
      if (state.passport.sets > 1) {
        state.passport.sets--;
        renderPassportAll();
      }
    });

    $('btnPassportContinue').addEventListener('click', continueFromPassport);

    // --- Step 2 & 3 ---
    $('btnBackTo1').addEventListener('click', () => goToStep(1));
    $('btnBackTo2').addEventListener('click', () => goToStep(2));
    $('btnToStep3').addEventListener('click', proceedToPayment);
    $('printerSelect').addEventListener('change', enforcePrinterColorSupport);

    ['modeBW', 'modeColor'].forEach(id => {
      const el = $(id);
      el.addEventListener('click', () => {
        if (el.classList.contains('disabled')) return;
        state.selectedMode = el.dataset.mode;
        updateModeCards();
        updatePricingUI();
      });
    });

    $('copiesMinus').addEventListener('click', () => {
      const v = Math.max(1, (parseInt($('copiesInput').value, 10) || 1) - 1);
      $('copiesInput').value = v;
      updatePricingUI();
    });
    $('copiesPlus').addEventListener('click', () => {
      const max = (state.config && state.config.maxCopies) || 100;
      const v = Math.min(max, (parseInt($('copiesInput').value, 10) || 1) + 1);
      $('copiesInput').value = v;
      updatePricingUI();
    });
    $('copiesInput').addEventListener('input', updatePricingUI);

    if ($('btnChooseUpiApps')) {
      $('btnChooseUpiApps').addEventListener('click', () => {
        if ($('upiSection')) {
          $('upiSection').classList.remove('hidden');
          $('upiSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        const hasUpi = Boolean(state.config && state.config.upiId && state.config.upiId.trim());
        if (!hasUpi && $('upiMissingNotice')) {
          $('upiMissingNotice').classList.remove('hidden');
        }
      });
    }
    if ($('btnSaveQr')) $('btnSaveQr').addEventListener('click', downloadUpiQrImage);
    if ($('btnCopyUpiId')) $('btnCopyUpiId').addEventListener('click', copyUpiId);
    if ($('btnCashPay')) {
      $('btnCashPay').addEventListener('click', () => {
        if (!window.confirm(`Pay ${fmtMoney(state.job ? state.job.totalAmount : 0)} in Cash at counter? Printing will start only after Admin approves.`)) return;
        submitPayment('cash');
      });
    }
    if ($('btnPhonePePay')) $('btnPhonePePay').addEventListener('click', startPhonePePayment);
    if ($('btnApprovedPaidPrint')) {
      $('btnApprovedPaidPrint').addEventListener('click', async () => {
        if (!state.job) return;
        const btn = $('btnApprovedPaidPrint');
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Starting Print...';
        showError('');
        try {
          const res = await api(`/api/jobs/${state.job.id}/pay`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'upi', utrRef: '' })
          });
          state.job = res.job;
          renderStatus(state.job);
          subscribeJobStatus(state.job.id);
        } catch (err) {
          showError(err.message);
          btn.disabled = false;
          btn.textContent = orig;
        }
      });
    }
    if ($('btnConfirmUpiPaid')) $('btnConfirmUpiPaid').addEventListener('click', () => submitPayment('upi'));
    $('btnTestPay').addEventListener('click', () => submitPayment('test'));
    $('btnNewPrint').addEventListener('click', resetForNewPrint);

    // --- Shared Crop Modal ---
    $('btnCloseCrop').addEventListener('click', closeCropper);
    $('btnCancelCrop2').addEventListener('click', closeCropper);
    $('btnRotateLeft').addEventListener('click', () => state.cropper && state.cropper.rotate(-90));
    $('btnRotateRight').addEventListener('click', () => state.cropper && state.cropper.rotate(90));
    if ($('btnCropAutoAdjust')) {
      $('btnCropAutoAdjust').addEventListener('click', () => {
        if (!state.cropper) return;
        const active = state.cropper.autoAdjust();
        showToast(active ? 'Auto-Adjustment applied! Tap Undo to revert.' : 'Auto-Adjustment turned off');
      });
    }
    if ($('btnCropUndo')) {
      $('btnCropUndo').addEventListener('click', () => {
        if (state.cropper && state.cropper.undo()) {
          showToast('Last change undone');
        }
      });
    }
    $('btnResetCrop').addEventListener('click', () => state.cropper && state.cropper.resetCrop());
    $('btnApplyCrop').addEventListener('click', applyCropAndSave);

    document.querySelectorAll('#aspectChips .chip').forEach(chip => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('#aspectChips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        const ratio = chip.dataset.aspect ? parseFloat(chip.dataset.aspect) : null;
        if (state.cropper) state.cropper.setAspect(ratio);
      });
    });

    document.querySelectorAll('#idCropModeChips .chip').forEach(chip => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('#idCropModeChips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        if (state.cropper) state.cropper.setCropMode(chip.dataset.cropMode);
      });
    });
  }

  bindEvents();
  loadConfig()
    .then(() => checkPhonePeReturn())
    .catch(err => showError('Could not connect to print server: ' + err.message));
})();

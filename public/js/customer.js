(function () {
  'use strict';

  const state = {
    config: null,
    job: null,
    accessToken: '',
    currentStep: 1,
    serviceType: 'a4', // 'a4' | 'id_card' | 'passport'
    selectedMode: 'bw',
    copies: 1,
    editingPageId: null,
    editingTarget: 'a4_page', // 'a4_page' | 'id_front' | 'id_back' | 'passport'
    cropper: null,
    sse: null,
    pollTimer: null,
    currentUpiUrl: '',
    // Local working images for ID Card & Passport A4 composition
    idCard: {
      frontRawUrl: '',
      frontUrl: '',
      frontImg: null,
      backRawUrl: '',
      backUrl: '',
      backImg: null,
      layout: 'vertical', // 'vertical' | 'horizontal'
      showBorder: true
    },
    passport: {
      rawUrl: '',
      url: '',
      img: null,
      count: 8,
      showBorder: true
    }
  };

  // Shortcuts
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
  }

  function fmtMoney(val) {
    const sym = (state.config && state.config.currencySymbol) || '₹';
    const num = Number(val) || 0;
    return `${sym}${Number.isInteger(num) ? num : num.toFixed(2)}`;
  }

  function formatBytes(b) {
    if (!b) return '';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(0) + ' KB';
    return (b / 1024 / 1024).toFixed(1) + ' MB';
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
  // Navigation & Steps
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

    renderPrinters();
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
    $('modeColor').classList.toggle('disabled', !supportsColor);
    if (!supportsColor && state.selectedMode === 'color') {
      state.selectedMode = 'bw';
      showToast('Selected printer supports Black & White only.');
    }
    updateModeCards();
    updatePricingUI();
  }

  function updateModeCards() {
    $('modeBW').classList.toggle('selected', state.selectedMode === 'bw');
    $('modeColor').classList.toggle('selected', state.selectedMode === 'color');
  }

  function getTotalPages() {
    if (state.serviceType === 'id_card' || state.serviceType === 'passport') {
      return 1; // Always composed onto 1 print-ready A4 sheet
    }
    if (!state.job || !state.job.pages) return 0;
    return state.job.pages.reduce((sum, p) => sum + (p.pageCount || 1), 0);
  }

  function updateStep2ButtonState() {
    let ready = false;
    if (state.serviceType === 'a4') {
      ready = Boolean(state.job && state.job.pages && state.job.pages.length > 0);
    } else if (state.serviceType === 'id_card') {
      ready = Boolean(state.idCard.frontImg || state.idCard.backImg);
    } else if (state.serviceType === 'passport') {
      ready = Boolean(state.passport.img);
    }
    $('btnToStep2').disabled = !ready;
  }

  function selectServiceType(type) {
    if (!['a4', 'id_card', 'passport'].includes(type)) return;
    state.serviceType = type;
    showError('');

    ['svcA4', 'svcIdCard', 'svcPassport'].forEach(id => {
      const el = $(id);
      if (el) el.classList.toggle('selected', el.dataset.service === type);
    });

    $('workspaceA4').classList.toggle('hidden', type !== 'a4');
    $('workspaceIdCard').classList.toggle('hidden', type !== 'id_card');
    $('workspacePassport').classList.toggle('hidden', type !== 'passport');

    if (type === 'id_card') {
      renderIdCardPreview();
    } else if (type === 'passport') {
      // Passport photos are almost always printed in Color — auto-switch if supported
      if (!$('modeColor').classList.contains('disabled')) {
        state.selectedMode = 'color';
        updateModeCards();
      }
      renderPassportPreview();
    }

    updateStep2ButtonState();
    updatePricingUI();
  }

  function renderIdCardPreview() {
    const c = $('idCardPreviewCanvas');
    if (!c || !window.SheetComposer) return;
    window.SheetComposer.renderIdCardToCanvas(c, {
      frontImg: state.idCard.frontImg,
      backImg: state.idCard.backImg,
      layout: state.idCard.layout,
      showBorder: state.idCard.showBorder
    });
  }

  function renderPassportPreview() {
    const c = $('passportPreviewCanvas');
    if (!c || !window.SheetComposer) return;
    window.SheetComposer.renderPassportToCanvas(c, {
      photoImg: state.passport.img,
      count: state.passport.count,
      showBorder: state.passport.showBorder
    });
    const lbl = $('passportPreviewLabel');
    if (lbl) {
      lbl.textContent = `Live A4 Sheet Preview (${state.passport.count} Photos • 1.2 × 1.5 in each)`;
    }
  }

  function updateIdSlotUI(side) {
    const isFront = side === 'front';
    const url = isFront ? state.idCard.frontUrl : state.idCard.backUrl;
    const slot = $(isFront ? 'idFrontSlot' : 'idBackSlot');
    const prev = $(isFront ? 'idFrontPreview' : 'idBackPreview');
    const acts = $(isFront ? 'idFrontActions' : 'idBackActions');
    slot.classList.toggle('has-file', Boolean(url));
    acts.classList.toggle('hidden', !url);
    prev.innerHTML = '';
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = isFront ? 'ID Front' : 'ID Back';
      img.style.cursor = 'pointer';
      img.addEventListener('click', () => openSlotCropper(isFront ? 'id_front' : 'id_back'));
      prev.appendChild(img);
    } else {
      prev.textContent = 'No image uploaded';
    }
    renderIdCardPreview();
    updateStep2ButtonState();
  }

  function updatePassportUI() {
    const url = state.passport.url;
    const slot = $('passportSlot');
    const prev = $('passportPreview');
    const acts = $('passportActions');
    slot.classList.toggle('has-file', Boolean(url));
    acts.classList.toggle('hidden', !url);
    prev.innerHTML = '';
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = 'Passport Photo';
      img.style.cursor = 'pointer';
      img.addEventListener('click', () => openSlotCropper('passport'));
      prev.appendChild(img);
    } else {
      prev.innerHTML = '1.2 × 1.5 in<br/>No photo';
    }
    renderPassportPreview();
    updateStep2ButtonState();
  }

  async function handleSlotFilePicked(target, file) {
    if (!file) return;
    showError('');
    try {
      let url = '';
      if (file.type === 'image/webp' || file.name.toLowerCase().endsWith('.webp')) {
        const jpgBlob = await convertImageFileToJpeg(file);
        url = URL.createObjectURL(jpgBlob);
      } else {
        url = URL.createObjectURL(file);
      }
      const img = await window.SheetComposer.loadImg(url);
      if (target === 'id_front') {
        if (state.idCard.frontRawUrl) URL.revokeObjectURL(state.idCard.frontRawUrl);
        if (state.idCard.frontUrl && state.idCard.frontUrl !== state.idCard.frontRawUrl) URL.revokeObjectURL(state.idCard.frontUrl);
        state.idCard.frontRawUrl = url;
        state.idCard.frontUrl = url;
        state.idCard.frontImg = img;
        updateIdSlotUI('front');
        openSlotCropper('id_front');
      } else if (target === 'id_back') {
        if (state.idCard.backRawUrl) URL.revokeObjectURL(state.idCard.backRawUrl);
        if (state.idCard.backUrl && state.idCard.backUrl !== state.idCard.backRawUrl) URL.revokeObjectURL(state.idCard.backUrl);
        state.idCard.backRawUrl = url;
        state.idCard.backUrl = url;
        state.idCard.backImg = img;
        updateIdSlotUI('back');
        openSlotCropper('id_back');
      } else if (target === 'passport') {
        if (state.passport.rawUrl) URL.revokeObjectURL(state.passport.rawUrl);
        if (state.passport.url && state.passport.url !== state.passport.rawUrl) URL.revokeObjectURL(state.passport.url);
        state.passport.rawUrl = url;
        state.passport.url = url;
        state.passport.img = img;
        updatePassportUI();
        // Auto-open strictly locked 1.2 × 1.5 in cropper right away!
        openSlotCropper('passport');
      }
    } catch (err) {
      showError(err.message);
    }
  }

  function removeSlotFile(target) {
    if (target === 'id_front') {
      if (state.idCard.frontRawUrl) URL.revokeObjectURL(state.idCard.frontRawUrl);
      if (state.idCard.frontUrl && state.idCard.frontUrl !== state.idCard.frontRawUrl) URL.revokeObjectURL(state.idCard.frontUrl);
      state.idCard.frontRawUrl = '';
      state.idCard.frontUrl = '';
      state.idCard.frontImg = null;
      updateIdSlotUI('front');
    } else if (target === 'id_back') {
      if (state.idCard.backRawUrl) URL.revokeObjectURL(state.idCard.backRawUrl);
      if (state.idCard.backUrl && state.idCard.backUrl !== state.idCard.backRawUrl) URL.revokeObjectURL(state.idCard.backUrl);
      state.idCard.backRawUrl = '';
      state.idCard.backUrl = '';
      state.idCard.backImg = null;
      updateIdSlotUI('back');
    } else if (target === 'passport') {
      if (state.passport.rawUrl) URL.revokeObjectURL(state.passport.rawUrl);
      if (state.passport.url && state.passport.url !== state.passport.rawUrl) URL.revokeObjectURL(state.passport.url);
      state.passport.rawUrl = '';
      state.passport.url = '';
      state.passport.img = null;
      updatePassportUI();
    }
  }

  async function uploadComposedSheetAndProceed() {
    const prog = $('composeProgress');
    const btn = $('btnToStep2');
    btn.disabled = true;
    prog.classList.remove('hidden');
    prog.textContent = state.serviceType === 'passport'
      ? `Generating ${state.passport.count} Passport Photos (1.2 × 1.5 in) on A4...`
      : 'Generating ID Card A4 Print Sheet...';
    showError('');

    try {
      await ensureDraftJob();

      // Clear any previous pages in this draft job so switching layouts replaces cleanly
      const oldPages = (state.job.pages || []).slice();
      for (const old of oldPages) {
        const dRes = await api(`/api/jobs/${state.job.id}/files/${old.id}`, { method: 'DELETE' });
        state.job = dRes.job;
      }

      const offCanvas = document.createElement('canvas');
      let fileName = 'document_a4.jpg';
      if (state.serviceType === 'id_card') {
        window.SheetComposer.renderIdCardToCanvas(offCanvas, {
          frontImg: state.idCard.frontImg,
          backImg: state.idCard.backImg,
          layout: state.idCard.layout,
          showBorder: state.idCard.showBorder
        });
        fileName = `id_card_${state.idCard.layout}_a4.jpg`;
      } else if (state.serviceType === 'passport') {
        window.SheetComposer.renderPassportToCanvas(offCanvas, {
          photoImg: state.passport.img,
          count: state.passport.count,
          showBorder: state.passport.showBorder
        });
        fileName = `passport_1.2x1.5_${state.passport.count}_a4.jpg`;
      }

      const blob = await window.SheetComposer.canvasToJpegBlob(offCanvas, 0.93);
      const upRes = await api(`/api/jobs/${state.job.id}/files`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/jpeg',
          'X-File-Name': encodeURIComponent(fileName),
          'X-Page-Count': '1'
        },
        body: blob
      });
      state.job = upRes.job;
      prog.classList.add('hidden');
      updatePricingUI();
      goToStep(2);
    } catch (err) {
      prog.classList.add('hidden');
      showError(err.message);
    } finally {
      updateStep2ButtonState();
    }
  }

  function updatePricingUI() {
    if (!state.config) return;
    const unitLabel = state.config.billingUnit === 'per_copy' ? 'copy' : 'page';
    $('priceBWLabel').textContent = `${fmtMoney(state.config.rateBW)} / ${unitLabel}`;
    $('priceColorLabel').textContent = `${fmtMoney(state.config.rateColor)} / ${unitLabel}`;

    const pages = Math.max(1, getTotalPages());
    const copies = Math.max(1, parseInt($('copiesInput').value, 10) || 1);
    const rate = state.selectedMode === 'color' ? Number(state.config.rateColor) : Number(state.config.rateBW);
    const units = state.config.billingUnit === 'per_copy' ? copies : pages * copies;
    const total = Math.round(units * rate * 100) / 100;

    $('sumPages').textContent = pages;
    $('sumCopies').textContent = copies;
    $('sumMode').textContent = state.selectedMode === 'color' ? 'Color Print' : 'Black & White';
    $('sumRate').textContent = `${fmtMoney(rate)} / ${unitLabel}`;
    $('sumTotal').textContent = fmtMoney(total);
  }

  // -------------------------------------------------------------------------
  // Step 1: File Upload, List, Remove, Crop & Rotate
  // -------------------------------------------------------------------------
  function renderFiles() {
    const list = $('fileList');
    list.innerHTML = '';
    const pages = (state.job && state.job.pages) || [];
    updateStep2ButtonState();

    for (const p of pages) {
      const card = document.createElement('div');
      card.className = 'file-card';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'file-thumb-wrap';

      if (p.type === 'pdf') {
        const pdfDiv = document.createElement('div');
        pdfDiv.className = 'pdf-badge';
        pdfDiv.innerHTML = `<div class="pdf-badge-label">PDF</div><div style="font-size:0.78rem;color:#334155;font-weight:700;">${p.pageCount} page${p.pageCount === 1 ? '' : 's'}</div>`;
        thumbWrap.appendChild(pdfDiv);
      } else {
        const img = document.createElement('img');
        img.src = window.apiUrl(p.previewUrl) + '&v=' + Date.now();
        img.alt = p.name;
        img.addEventListener('click', () => openCropper(p));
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
      meta.textContent = p.type === 'pdf'
        ? `PDF Document • ${p.pageCount} page(s)`
        : 'Tap Crop / Rotate to adjust';

      body.appendChild(name);
      body.appendChild(meta);

      // PDF page count adjuster
      if (p.type === 'pdf') {
        const pcWrap = document.createElement('div');
        pcWrap.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:0.78rem;font-weight:700;';
        pcWrap.innerHTML = `<span>Pages:</span>`;
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.min = '1';
        inp.max = '200';
        inp.value = String(p.pageCount || 1);
        inp.className = 'input';
        inp.style.cssText = 'width:68px;padding:4px 8px;font-size:0.84rem;';
        inp.addEventListener('change', async () => {
          const val = Math.max(1, Math.min(200, parseInt(inp.value, 10) || 1));
          inp.value = String(val);
          try {
            const res = await api(`/api/jobs/${state.job.id}/files/${p.id}/pages`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pageCount: val })
            });
            state.job = res.job;
            renderFiles();
            updatePricingUI();
            showToast('Page count updated');
          } catch (err) {
            showError(err.message);
          }
        });
        pcWrap.appendChild(inp);
        body.appendChild(pcWrap);
      }

      const actions = document.createElement('div');
      actions.className = 'file-actions';

      if (p.type === 'image') {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn btn-outline btn-sm';
        editBtn.textContent = 'Crop / Rotate';
        editBtn.addEventListener('click', () => openCropper(p));
        actions.appendChild(editBtn);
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

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        prog.textContent = `Uploading ${i + 1} of ${files.length}: ${file.name}...`;

        let mime = file.type;
        let payloadBlob = file;
        let uploadName = file.name;

        // Convert WebP images cleanly to JPEG immediately so Windows GDI+ prints directly
        if (mime === 'image/webp' || file.name.toLowerCase().endsWith('.webp')) {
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
        if (added && added.type === 'image') lastUploadedImage = added;
      }

      prog.classList.add('hidden');
      renderFiles();
      updatePricingUI();
      showToast(`${files.length} file${files.length === 1 ? '' : 's'} uploaded!`);

      // Auto-open crop & rotate editor when customer uploads a single photo
      if (files.length === 1 && lastUploadedImage) {
        openCropper(lastUploadedImage);
      }
    } catch (err) {
      $('uploadProgress').classList.add('hidden');
      showError(err.message);
    }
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

  async function removeFile(fileId) {
    if (!state.job) return;
    try {
      const res = await api(`/api/jobs/${state.job.id}/files/${fileId}`, { method: 'DELETE' });
      state.job = res.job;
      renderFiles();
      updatePricingUI();
      showToast('Document removed');
    } catch (err) {
      showError(err.message);
    }
  }

  // -------------------------------------------------------------------------
  // Crop & Rotate Modal (A4 Document, ID Card Front/Back, Locked Passport)
  // -------------------------------------------------------------------------
  function configureCropModalUI(target) {
    const chipsWrap = $('aspectChips');
    const lockBadge = $('cropLockBadge');
    const titleEl = $('cropModalTitle');
    if (target === 'passport') {
      // Strictly locked 1.2 × 1.5 in — NO freehand chips allowed!
      titleEl.textContent = 'Crop Passport Photo (1.2 × 1.5 in)';
      chipsWrap.classList.add('hidden');
      lockBadge.classList.remove('hidden');
    } else if (target === 'id_front' || target === 'id_back') {
      titleEl.textContent = target === 'id_front' ? 'Crop ID Card — Front Side' : 'Crop ID Card — Back Side';
      chipsWrap.classList.remove('hidden');
      lockBadge.classList.add('hidden');
      document.querySelectorAll('#aspectChips .chip').forEach(c => {
        c.classList.toggle('active', c.dataset.aspect === '1.586');
      });
    } else {
      titleEl.textContent = 'Crop & Rotate Document';
      chipsWrap.classList.remove('hidden');
      lockBadge.classList.add('hidden');
      document.querySelectorAll('#aspectChips .chip').forEach(c => {
        c.classList.toggle('active', !c.dataset.aspect);
      });
    }
  }

  async function openCropper(page) {
    state.editingTarget = 'a4_page';
    state.editingPageId = page.id;
    $('cropModal').classList.remove('hidden');
    if (!state.cropper) {
      state.cropper = new window.DocCropper($('cropCanvas'));
    }
    configureCropModalUI('a4_page');
    try {
      await state.cropper.loadImage(window.apiUrl(page.previewUrl) + '&v=' + Date.now(), {
        aspectRatio: null,
        lockAspect: false,
        guideType: null
      });
    } catch (err) {
      closeCropper();
      showError(err.message);
    }
  }

  async function openSlotCropper(target) {
    const srcUrl = target === 'id_front'
      ? state.idCard.frontRawUrl
      : (target === 'id_back' ? state.idCard.backRawUrl : state.passport.rawUrl);
    if (!srcUrl) return;

    state.editingTarget = target;
    state.editingPageId = null;
    $('cropModal').classList.remove('hidden');
    if (!state.cropper) {
      state.cropper = new window.DocCropper($('cropCanvas'));
    }
    configureCropModalUI(target);

    try {
      if (target === 'passport') {
        await state.cropper.loadImage(srcUrl, {
          aspectRatio: window.SheetComposer.PASSPORT_ASPECT, // Exactly 1.2 / 1.5 = 0.8
          lockAspect: true,
          guideType: 'passport'
        });
      } else {
        await state.cropper.loadImage(srcUrl, {
          aspectRatio: window.SheetComposer.ID_ASPECT, // ~1.586 CR80 standard
          lockAspect: false,
          guideType: 'id'
        });
      }
    } catch (err) {
      closeCropper();
      showError(err.message);
    }
  }

  function closeCropper() {
    $('cropModal').classList.add('hidden');
    state.editingPageId = null;
    state.editingTarget = 'a4_page';
  }

  async function applyCropAndSave() {
    if (!state.cropper) return;
    const btn = $('btnApplyCrop');
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
      if (state.editingTarget === 'passport') {
        // Export exact 1.2 : 1.5 ratio at crisp 720 × 900 px (600 DPI equivalent)
        const blob = await state.cropper.exportBlob(900, 0.94, { width: 720, height: 900 });
        const url = URL.createObjectURL(blob);
        const img = await window.SheetComposer.loadImg(url);
        if (state.passport.url && state.passport.url !== state.passport.rawUrl) {
          URL.revokeObjectURL(state.passport.url);
        }
        state.passport.url = url;
        state.passport.img = img;
        closeCropper();
        updatePassportUI();
        showToast('Passport crop saved (1.2 × 1.5 in locked)!');
      } else if (state.editingTarget === 'id_front' || state.editingTarget === 'id_back') {
        const isFront = state.editingTarget === 'id_front';
        const blob = await state.cropper.exportBlob(1600, 0.93);
        const url = URL.createObjectURL(blob);
        const img = await window.SheetComposer.loadImg(url);
        const oldUrl = isFront ? state.idCard.frontUrl : state.idCard.backUrl;
        const rawUrl = isFront ? state.idCard.frontRawUrl : state.idCard.backRawUrl;
        if (oldUrl && oldUrl !== rawUrl) URL.revokeObjectURL(oldUrl);
        if (isFront) {
          state.idCard.frontUrl = url;
          state.idCard.frontImg = img;
          closeCropper();
          updateIdSlotUI('front');
        } else {
          state.idCard.backUrl = url;
          state.idCard.backImg = img;
          closeCropper();
          updateIdSlotUI('back');
        }
        showToast(`ID Card ${isFront ? 'Front' : 'Back'} saved!`);
      } else {
        if (!state.editingPageId || !state.job) return;
        const blob = await state.cropper.exportBlob(2400, 0.92);
        const res = await api(`/api/jobs/${state.job.id}/files/${state.editingPageId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'image/jpeg' },
          body: blob
        });
        state.job = res.job;
        closeCropper();
        renderFiles();
        showToast('Crop & rotation saved!');
      }
    } catch (err) {
      showError(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Apply Crop & Save';
    }
  }

  // -------------------------------------------------------------------------
  // Step 2 -> Step 3 (Save print settings & show payment QR)
  // -------------------------------------------------------------------------
  async function proceedToPayment() {
    if (!state.job || !state.job.pages.length) {
      return showError('Please upload at least one document.');
    }
    const copies = Math.max(1, Math.min(state.config.maxCopies || 100, parseInt($('copiesInput').value, 10) || 1));
    $('copiesInput').value = copies;

    const btn = $('btnToStep3');
    btn.disabled = true;
    btn.textContent = 'Preparing...';
    try {
      const layoutMeta = state.serviceType === 'id_card'
        ? { layout: state.idCard.layout, hasFront: Boolean(state.idCard.frontImg), hasBack: Boolean(state.idCard.backImg) }
        : (state.serviceType === 'passport'
          ? { sizeIn: '1.2x1.5', count: state.passport.count }
          : null);
      const res = await api(`/api/jobs/${state.job.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          printer: $('printerSelect').value,
          colorMode: state.selectedMode,
          copies,
          customerNote: $('customerNote').value.trim(),
          serviceType: state.serviceType,
          layoutMeta
        })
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
    const modeLabel = j.colorMode === 'color' ? 'Color' : 'Black & White';
    $('payDetails').textContent = `${modeLabel} • ${j.pageCount} pg × ${j.copies} cop${j.copies === 1 ? 'y' : 'ies'}`;
    $('payTotal').textContent = fmtMoney(j.totalAmount);
    $('testPayAmount').textContent = fmtMoney(j.totalAmount);
    if ($('cashPayAmount')) $('cashPayAmount').textContent = fmtMoney(j.totalAmount);
    if ($('manualPayAmount')) $('manualPayAmount').textContent = fmtMoney(j.totalAmount);

    const notice = $('controlModeNotice');
    if (j.requiresApproval) {
      notice.className = 'notice notice-warning';
      notice.textContent = 'Admin Approval Control is ON: After payment, the shop counter will quickly approve and release your print.';
    } else {
      notice.className = 'notice notice-success';
      notice.textContent = 'Auto-Print is ON: Your document will print automatically right after payment confirmation!';
    }

    // PhonePe Business PG v2 (Instant Auto-Verify)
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

    // UPI QR (prepared hidden behind button "A. Scan QR")
    if ($('upiSection')) $('upiSection').classList.add('hidden');
    if (!ppEnabled && cfg.upiId && cfg.upiId.trim()) {
      $('upiMissingNotice').classList.add('hidden');
      const pa = encodeURIComponent(cfg.upiId.trim());
      const pn = encodeURIComponent((cfg.upiPayeeName || cfg.shopName || 'Print Shop').slice(0, 40));
      const am = Number(j.totalAmount).toFixed(2);
      // Build UPI app links WITHOUT pre-filled &am= so customer types amount manually in the chosen app
      const upiQuery = `pa=${pa}&pn=${pn}&cu=INR`;
      const upiUrl = `upi://pay?${upiQuery}`;
      state.currentUpiUrl = upiUrl;

      if ($('upiDeepLink')) $('upiDeepLink').href = upiUrl;
      if ($('linkPhonePe')) $('linkPhonePe').href = `phonepe://pay?${upiQuery}`;
      if ($('linkGPay')) $('linkGPay').href = `tez://upi/pay?${upiQuery}`;
      if ($('linkPaytm')) $('linkPaytm').href = `paytmmp://pay?${upiQuery}`;
      if ($('linkBhim')) $('linkBhim').href = `bhim://pay?${upiQuery}`;
      $('upiIdPill').textContent = `UPI ID: ${cfg.upiId.trim()}`;
      $('utrLabel').textContent = cfg.requireUtrForUpi
        ? 'UTR / Transaction Reference (Required for Online)'
        : 'UTR / Transaction Reference (Optional)';
      window.OfflineQR.renderToElement($('upiQrFrame'), upiUrl, 210);
    } else if (ppEnabled) {
      $('upiMissingNotice').classList.add('hidden');
    } else {
      $('upiMissingNotice').classList.remove('hidden');
    }

    // Test Mode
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
      if (!res.redirectUrl) {
        throw new Error('PhonePe did not return a payment page URL.');
      }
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

      // Clean query string so refreshing won't re-trigger verify unnecessarily
      if (window.history && window.history.replaceState) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }

      // If still PENDING (bank processing), retry verification a few times in background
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
    if (!state.currentUpiUrl || !state.job || !state.config) {
      return showToast('QR code is not ready yet.');
    }
    const qrCanvas = document.createElement('canvas');
    window.OfflineQR.renderToCanvas(qrCanvas, state.currentUpiUrl, 420, 4);

    const pad = 28;
    const headerH = 56;
    const footerH = 68;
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

    ctx.fillStyle = '#0f172a';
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
      navigator.clipboard.writeText(upi).then(() => showToast('UPI ID copied: ' + upi)).catch(() => {
        showToast('UPI ID: ' + upi);
      });
    } else {
      showToast('UPI ID: ' + upi);
    }
  }

  // -------------------------------------------------------------------------
  // Live Camera QR Scanner (reads shop counter UPI QR using BarcodeDetector)
  // -------------------------------------------------------------------------
  let scannerStream = null;
  let scannerRaf = null;

  async function openQrScanner() {
    $('scannerModal').classList.remove('hidden');
    $('scannerResult').classList.add('hidden');
    $('btnScannerConfirmPaid').classList.add('hidden');
    $('scannerStatus').className = 'notice notice-info';
    $('scannerStatus').textContent = 'Starting camera... Point at the shop counter QR code.';

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('scannerStatus').className = 'notice notice-warning';
      $('scannerStatus').textContent = 'Camera access is not available in this browser. Please use "Save QR Image" and scan from PhonePe/GPay gallery.';
      return;
    }

    try {
      scannerStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false
      });
      const video = $('scannerVideo');
      video.srcObject = scannerStream;
      await video.play();

      if (!('BarcodeDetector' in window)) {
        $('scannerStatus').className = 'notice notice-warning';
        $('scannerStatus').textContent = 'Auto QR reading is not supported in this browser. Please scan the shop QR directly in PhonePe/GPay, then tap "I Have Paid".';
        $('btnScannerConfirmPaid').classList.remove('hidden');
        return;
      }

      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      $('scannerStatus').textContent = 'Camera active! Hold steady over the shop QR code.';

      const scanLoop = async () => {
        if (!scannerStream) return;
        try {
          const codes = await detector.detect(video);
          if (codes && codes.length > 0) {
            const raw = String(codes[0].rawValue || '').trim();
            stopQrScannerStream();
            let display = `QR Scanned: ${raw.slice(0, 80)}`;
            if (/^upi:\/\/pay/i.test(raw)) {
              try {
                const u = new URL(raw);
                const pa = u.searchParams.get('pa') || '';
                const pn = u.searchParams.get('pn') || 'Merchant';
                display = `Verified Merchant QR: ${pn} (${pa}). Now pay ${fmtMoney(state.job.totalAmount)} in PhonePe/GPay/Paytm, then tap "I Have Paid — Submit" below.`;
              } catch (_) {}
            }
            $('scannerStatus').className = 'notice notice-success';
            $('scannerStatus').textContent = 'QR code scanned successfully!';
            $('scannerResult').textContent = display;
            $('scannerResult').classList.remove('hidden');
            $('btnScannerConfirmPaid').classList.remove('hidden');
            return;
          }
        } catch (_) {}
        scannerRaf = requestAnimationFrame(scanLoop);
      };
      scannerRaf = requestAnimationFrame(scanLoop);
    } catch (err) {
      $('scannerStatus').className = 'notice notice-danger';
      $('scannerStatus').textContent = 'Could not open camera: ' + err.message;
    }
  }

  function stopQrScannerStream() {
    if (scannerRaf) {
      cancelAnimationFrame(scannerRaf);
      scannerRaf = null;
    }
    if (scannerStream) {
      scannerStream.getTracks().forEach(t => t.stop());
      scannerStream = null;
    }
    const video = $('scannerVideo');
    if (video) video.srcObject = null;
  }

  function closeQrScanner() {
    stopQrScannerStream();
    $('scannerModal').classList.add('hidden');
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
  // Step 4: Live Job Status (SSE + polling backup)
  // -------------------------------------------------------------------------
  function renderStatus(j) {
    $('statusJobBadge').textContent = j.jobNumber;
    $('stPrinter').textContent = j.printer;
    $('stMode').textContent = j.colorMode === 'color' ? 'Color Print' : 'Black & White';
    $('stPagesCopies').textContent = `${j.pageCount} page(s) × ${j.copies} cop${j.copies === 1 ? 'y' : 'ies'}`;
    $('stAmount').textContent = fmtMoney(j.totalAmount);
    $('stPayStatus').textContent = (j.paymentStatus || 'unpaid').replace(/_/g, ' ').toUpperCase();

    if ($('cashCodeBox') && $('cashCodeText')) {
      const showCashCode = j.paymentMethod === 'cash' && j.cashCode && j.status === 'awaiting_approval';
      $('cashCodeBox').classList.toggle('hidden', !showCashCode);
      if (showCashCode) {
        $('cashCodeText').textContent = `CASH-${j.cashCode}`;
      }
    }

    // Show clean Counter QR scan instructions ONLY after shopkeeper clicks Approve -> Ask Payment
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
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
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
    // Backup polling every 4s in case proxy buffers SSE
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
    $('fileList').innerHTML = '';
    removeSlotFile('id_front');
    removeSlotFile('id_back');
    removeSlotFile('passport');
    state.serviceType = 'a4';
    $('customerNote').value = '';
    $('utrInput').value = '';
    $('copiesInput').value = state.config ? (state.config.defaultCopies || 1) : 1;
    state.selectedMode = state.config && state.config.defaultColorMode === 'color' ? 'color' : 'bw';
    updateModeCards();
    selectServiceType('a4');
    updatePricingUI();
    goToStep(1);
    loadConfig().catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Event Binding
  // -------------------------------------------------------------------------
  function bindEvents() {
    // 3 Service Mode selector cards
    ['svcA4', 'svcIdCard', 'svcPassport'].forEach(id => {
      const el = $(id);
      if (el) el.addEventListener('click', () => selectServiceType(el.dataset.service));
    });

    // ID Card Front & Back slots
    $('btnIdFrontPick').addEventListener('click', () => $('idFrontInput').click());
    $('btnIdFrontCam').addEventListener('click', () => $('idFrontCamInput').click());
    $('btnIdBackPick').addEventListener('click', () => $('idBackInput').click());
    $('btnIdBackCam').addEventListener('click', () => $('idBackCamInput').click());
    $('idFrontInput').addEventListener('change', e => { handleSlotFilePicked('id_front', e.target.files[0]); e.target.value = ''; });
    $('idFrontCamInput').addEventListener('change', e => { handleSlotFilePicked('id_front', e.target.files[0]); e.target.value = ''; });
    $('idBackInput').addEventListener('change', e => { handleSlotFilePicked('id_back', e.target.files[0]); e.target.value = ''; });
    $('idBackCamInput').addEventListener('change', e => { handleSlotFilePicked('id_back', e.target.files[0]); e.target.value = ''; });
    $('btnIdFrontCrop').addEventListener('click', () => openSlotCropper('id_front'));
    $('btnIdBackCrop').addEventListener('click', () => openSlotCropper('id_back'));
    $('btnIdFrontRemove').addEventListener('click', () => removeSlotFile('id_front'));
    $('btnIdBackRemove').addEventListener('click', () => removeSlotFile('id_back'));

    ['btnIdLayoutVertical', 'btnIdLayoutHorizontal'].forEach(id => {
      const el = $(id);
      el.addEventListener('click', () => {
        state.idCard.layout = el.dataset.layout;
        $('btnIdLayoutVertical').classList.toggle('active', state.idCard.layout === 'vertical');
        $('btnIdLayoutHorizontal').classList.toggle('active', state.idCard.layout === 'horizontal');
        renderIdCardPreview();
      });
    });
    $('chkIdBorder').addEventListener('change', e => {
      state.idCard.showBorder = e.target.checked;
      renderIdCardPreview();
    });

    // Passport Photo slot (strictly locked 1.2 × 1.5 in)
    $('btnPassportPick').addEventListener('click', () => $('passportInput').click());
    $('btnPassportCam').addEventListener('click', () => $('passportCamInput').click());
    $('passportInput').addEventListener('change', e => { handleSlotFilePicked('passport', e.target.files[0]); e.target.value = ''; });
    $('passportCamInput').addEventListener('change', e => { handleSlotFilePicked('passport', e.target.files[0]); e.target.value = ''; });
    $('btnPassportCrop').addEventListener('click', () => openSlotCropper('passport'));
    $('btnPassportRemove').addEventListener('click', () => removeSlotFile('passport'));

    document.querySelectorAll('#passportCountChips .count-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('#passportCountChips .count-chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        state.passport.count = parseInt(chip.dataset.count, 10) || 8;
        renderPassportPreview();
      });
    });
    $('chkPassportBorder').addEventListener('change', e => {
      state.passport.showBorder = e.target.checked;
      renderPassportPreview();
    });

    $('btnPickFiles').addEventListener('click', () => $('fileInput').click());
    $('btnTakePhoto').addEventListener('click', () => $('cameraInput').click());

    $('fileInput').addEventListener('change', e => {
      handleFilesSelected(e.target.files);
      e.target.value = '';
    });
    $('cameraInput').addEventListener('change', e => {
      handleFilesSelected(e.target.files);
      e.target.value = '';
    });

    const dz = $('dropzone');
    dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', e => {
      e.preventDefault();
      dz.classList.remove('dragover');
      handleFilesSelected(e.dataTransfer.files);
    });

    $('btnToStep2').addEventListener('click', () => {
      if (state.serviceType === 'id_card' || state.serviceType === 'passport') {
        uploadComposedSheetAndProceed();
      } else {
        updatePricingUI();
        goToStep(2);
      }
    });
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
        if ($('upiSection') && state.config && state.config.upiId) {
          $('upiSection').classList.remove('hidden');
          $('upiSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else if ($('upiMissingNotice')) {
          $('upiMissingNotice').classList.remove('hidden');
        }
      });
    }
    if ($('btnSaveQr')) $('btnSaveQr').addEventListener('click', downloadUpiQrImage);
    if ($('btnCopyUpiId')) $('btnCopyUpiId').addEventListener('click', copyUpiId);
    if ($('btnCashPay')) {
      $('btnCashPay').addEventListener('click', () => {
        if (!window.confirm(`Pay ${fmtMoney(state.job ? state.job.totalAmount : 0)} in Cash at counter? Printing will start only after Admin approves.`)) {
          return;
        }
        submitPayment('cash');
      });
    }
    if ($('btnPhonePePay')) {
      $('btnPhonePePay').addEventListener('click', startPhonePePayment);
    }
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

    // Crop modal
    $('btnCloseCrop').addEventListener('click', closeCropper);
    $('btnCancelCrop2').addEventListener('click', closeCropper);
    $('btnRotateLeft').addEventListener('click', () => state.cropper && state.cropper.rotate(-90));
    $('btnRotateRight').addEventListener('click', () => state.cropper && state.cropper.rotate(90));
    $('btnResetCrop').addEventListener('click', () => state.cropper && state.cropper.resetCrop());
    $('btnApplyCrop').addEventListener('click', applyCropAndSave);

    document.querySelectorAll('#aspectChips .chip').forEach(chip => {
      chip.addEventListener('click', () => {
        if (state.editingTarget === 'passport') return; // Strictly locked in passport mode!
        document.querySelectorAll('#aspectChips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        const ratio = chip.dataset.aspect ? parseFloat(chip.dataset.aspect) : null;
        if (state.cropper) state.cropper.setAspect(ratio, { lockAspect: Boolean(ratio) });
      });
    });
  }

  bindEvents();
  loadConfig()
    .then(() => checkPhonePeReturn())
    .catch(err => showError('Could not connect to print server: ' + err.message));
})();

(function () {
  'use strict';

  const state = {
    config: null,
    job: null,
    accessToken: '',
    currentStep: 1,
    selectedMode: 'bw',
    copies: 1,
    editingPageId: null,
    cropper: null,
    sse: null,
    pollTimer: null,
    currentUpiUrl: ''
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
    if (!state.job || !state.job.pages) return 0;
    return state.job.pages.reduce((sum, p) => sum + (p.pageCount || 1), 0);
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
    $('btnToStep2').disabled = pages.length === 0;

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
  // Crop & Rotate Modal
  // -------------------------------------------------------------------------
  async function openCropper(page) {
    state.editingPageId = page.id;
    $('cropModal').classList.remove('hidden');
    if (!state.cropper) {
      state.cropper = new window.DocCropper($('cropCanvas'));
    }
    // Reset active aspect chip to Free
    document.querySelectorAll('#aspectChips .chip').forEach(c => c.classList.toggle('active', !c.dataset.aspect));
    state.cropper.aspectRatio = null;
    try {
      await state.cropper.loadImage(window.apiUrl(page.previewUrl) + '&v=' + Date.now());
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
    if (!state.cropper || !state.editingPageId || !state.job) return;
    const btn = $('btnApplyCrop');
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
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
      const res = await api(`/api/jobs/${state.job.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          printer: $('printerSelect').value,
          colorMode: state.selectedMode,
          copies,
          customerNote: $('customerNote').value.trim()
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

    // Show manual UPI app buttons ONLY after shopkeeper clicks Approve -> Ask Payment
    const showPayNow = j.status === 'approved_pay_now';
    if ($('approvedPayNowBox')) {
      $('approvedPayNowBox').classList.toggle('hidden', !showPayNow);
      if (showPayNow && state.config && state.config.upiId) {
        const pa = encodeURIComponent(state.config.upiId.trim());
        const pn = encodeURIComponent((state.config.upiPayeeName || state.config.shopName || 'Print Shop').slice(0, 40));
        const q = `pa=${pa}&pn=${pn}&cu=INR`;
        $('apnAmount').textContent = fmtMoney(j.totalAmount);
        $('apnAllApps').href = `upi://pay?${q}`;
        $('apnPhonePe').href = `phonepe://pay?${q}`;
        $('apnGPay').href = `tez://upi/pay?${q}`;
        $('apnPaytm').href = `paytmmp://pay?${q}`;
        $('apnBhim').href = `bhim://pay?${q}`;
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
    $('btnToStep2').disabled = true;
    $('customerNote').value = '';
    $('utrInput').value = '';
    $('copiesInput').value = state.config ? (state.config.defaultCopies || 1) : 1;
    state.selectedMode = state.config && state.config.defaultColorMode === 'color' ? 'color' : 'bw';
    updateModeCards();
    updatePricingUI();
    goToStep(1);
    loadConfig().catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Event Binding
  // -------------------------------------------------------------------------
  function bindEvents() {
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
      updatePricingUI();
      goToStep(2);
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
        document.querySelectorAll('#aspectChips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        const ratio = chip.dataset.aspect ? parseFloat(chip.dataset.aspect) : null;
        if (state.cropper) state.cropper.setAspect(ratio);
      });
    });
  }

  bindEvents();
  loadConfig()
    .then(() => checkPhonePeReturn())
    .catch(err => showError('Could not connect to print server: ' + err.message));
})();

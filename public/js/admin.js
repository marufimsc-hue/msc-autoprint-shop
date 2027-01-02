(function () {
  'use strict';

  const state = {
    settings: null,
    jobs: [],
    stats: { totalToday: 0, printedToday: 0, pendingApproval: 0, revenueToday: 0 },
    filter: 'all',
    printersDraft: [],
    sse: null,
    knownPendingIds: new Set()
  };

  const $ = id => document.getElementById(id);

  function showToast(msg, duration = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), duration);
  }

  function showAdminError(msg) {
    const el = $('adminNotice');
    if (!msg) { el.classList.add('hidden'); return; }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function fmtMoney(v) {
    const sym = (state.settings && state.settings.currencySymbol) || '₹';
    const n = Number(v) || 0;
    return `${sym}${Number.isInteger(n) ? n : n.toFixed(2)}`;
  }

  function playAlertBeep(isPhotoPaper = false) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const tone = (freq, start, dur) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = isPhotoPaper ? 'triangle' : 'sine';
        osc.frequency.value = freq;
        gain.gain.value = 0.09;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + start);
        osc.stop(ctx.currentTime + start + dur);
      };
      if (isPhotoPaper) {
        // Distinct double-chime for Passport Photo (Photo Paper reminder!)
        tone(988, 0, 0.14);
        tone(1319, 0.18, 0.2);
      } else {
        tone(880, 0, 0.16);
      }
    } catch (_) {}
  }

  const ADMIN_TOKEN_KEY = 'autoprint_admin_token';

  function getAdminToken() {
    try { return sessionStorage.getItem(ADMIN_TOKEN_KEY) || ''; } catch (_) { return ''; }
  }
  function setAdminToken(tok) {
    try {
      if (tok) sessionStorage.setItem(ADMIN_TOKEN_KEY, tok);
      else sessionStorage.removeItem(ADMIN_TOKEN_KEY);
    } catch (_) {}
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    const tok = getAdminToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const res = await fetch(window.apiUrl(url), {
      ...opts,
      headers,
      credentials: 'include'
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid server response' }));
    if (res.status === 401 && url !== '/api/admin/login') {
      setAdminToken('');
      showLoginView();
      throw new Error(data.error || 'Session expired');
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // Views & Auth
  // -------------------------------------------------------------------------
  function showLoginView() {
    if (state.sse) { state.sse.close(); state.sse = null; }
    $('dashboardView').classList.add('hidden');
    $('loginView').classList.remove('hidden');
  }

  function showDashboardView() {
    $('loginView').classList.add('hidden');
    $('dashboardView').classList.remove('hidden');
  }

  async function checkSession() {
    try {
      const data = await api('/api/admin/settings');
      state.settings = data.settings;
      state.stats = data.stats || state.stats;
      showDashboardView();
      populateSettingsForm();
      renderControlBar();
      renderStats();
      renderShopQr();
      await loadJobs();
      connectSse();
    } catch (_) {
      showLoginView();
    }
  }

  async function handleLogin(e) {
    e.preventDefault();
    const errEl = $('loginError');
    errEl.classList.add('hidden');
    try {
      const data = await api('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: $('pinInput').value })
      });
      $('pinInput').value = '';
      if (data.token) setAdminToken(data.token);
      state.settings = data.settings;
      state.stats = data.stats || state.stats;
      showDashboardView();
      populateSettingsForm();
      renderControlBar();
      renderStats();
      renderShopQr();
      await loadJobs();
      connectSse();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  }

  async function handleLogout() {
    const tok = getAdminToken();
    const headers = tok ? { Authorization: `Bearer ${tok}` } : {};
    await fetch(window.apiUrl('/api/admin/logout'), { method: 'POST', headers, credentials: 'include' }).catch(() => {});
    setAdminToken('');
    showLoginView();
  }

  // -------------------------------------------------------------------------
  // Master ON/OFF Control Bar (Req 8 & 9)
  // -------------------------------------------------------------------------
  function renderControlBar() {
    const enabled = Boolean(state.settings && state.settings.approvalControlEnabled);
    const bar = $('masterControlBar');
    bar.classList.toggle('control-on', enabled);
    bar.classList.toggle('control-off', !enabled);
    $('masterControlToggle').checked = enabled;
    $('controlSwitchText').textContent = enabled ? 'ON' : 'OFF';
    const badge = $('controlBadge');
    if (enabled) {
      badge.className = 'badge badge-amber';
      badge.textContent = 'ON — Manual Approval';
      $('controlDesc').innerHTML = 'Paid jobs wait in your queue until you click <strong>Allow &amp; Print</strong> or <strong>Deny</strong>.';
    } else {
      badge.className = 'badge badge-green';
      badge.textContent = 'OFF — Auto-Print Active';
      $('controlDesc').innerHTML = 'Confirmed paid jobs are sent <strong>automatically to the printer</strong> without waiting for manual approval.';
    }
  }

  async function toggleMasterControl() {
    const desired = $('masterControlToggle').checked;
    try {
      const res = await api('/api/admin/toggle-control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: desired })
      });
      state.settings.approvalControlEnabled = res.approvalControlEnabled;
      renderControlBar();
      showToast(res.approvalControlEnabled
        ? 'Approval Control turned ON (Manual Allow/Deny)'
        : 'Approval Control turned OFF (Auto-Print Enabled)');
    } catch (err) {
      renderControlBar();
      showAdminError(err.message);
    }
  }

  // -------------------------------------------------------------------------
  // Stats & Live SSE
  // -------------------------------------------------------------------------
  function computeStatsFromJobs() {
    const today = new Date().toISOString().slice(0, 10);
    let pending = 0, totalToday = 0, printedToday = 0, revenueToday = 0;
    for (const j of state.jobs) {
      if (['awaiting_approval', 'awaiting_payment_verify'].includes(j.status)) pending++;
      if (String(j.createdAt || '').startsWith(today)) {
        totalToday++;
        if (['printed', 'printing', 'queued_for_agent'].includes(j.status)) {
          if (j.status === 'printed') printedToday++;
          revenueToday += Number(j.totalAmount) || 0;
        }
      }
    }
    state.stats = {
      pendingApproval: pending,
      totalToday,
      printedToday,
      revenueToday: Math.round(revenueToday * 100) / 100
    };
  }

  function renderStats() {
    $('statPending').textContent = state.stats.pendingApproval || 0;
    $('statToday').textContent = state.stats.totalToday || 0;
    $('statPrinted').textContent = state.stats.printedToday || 0;
    $('statRevenue').textContent = fmtMoney(state.stats.revenueToday || 0);
  }

  function connectSse() {
    if (state.sse) state.sse.close();
    if (typeof EventSource === 'undefined') return;
    const tok = getAdminToken();
    const ssePath = tok
      ? `/api/admin/events?admin_token=${encodeURIComponent(tok)}`
      : '/api/admin/events';
    const es = new EventSource(window.apiUrl(ssePath), { withCredentials: true });
    state.sse = es;

    es.addEventListener('connected', () => {
      $('adminConnectionState').textContent = 'Live queue connected';
    });
    es.onerror = () => {
      $('adminConnectionState').textContent = 'Reconnecting live queue...';
    };
    es.addEventListener('job_update', ev => {
      try {
        const updated = JSON.parse(ev.data);
        const idx = state.jobs.findIndex(j => j.id === updated.id);
        if (idx === -1) state.jobs.unshift(updated);
        else state.jobs[idx] = updated;

        const isPending = ['awaiting_approval', 'awaiting_payment_verify'].includes(updated.status);
        if (isPending && !state.knownPendingIds.has(updated.id)) {
          state.knownPendingIds.add(updated.id);
          const isPhoto = Boolean(updated.requiresPhotoPaper || updated.jobType === 'passport');
          playAlertBeep(isPhoto);
          showToast(
            isPhoto
              ? `📷 PHOTO PAPER JOB: ${updated.jobNumber} (${updated.photoCount || 6} Passport Photos)`
              : `New print request: ${updated.jobNumber}`,
            isPhoto ? 5500 : 3500
          );
        }
        computeStatsFromJobs();
        renderStats();
        renderJobs();
      } catch (_) {}
    });
    es.addEventListener('job_deleted', ev => {
      try {
        const { id } = JSON.parse(ev.data);
        state.jobs = state.jobs.filter(j => j.id !== id);
        computeStatsFromJobs();
        renderStats();
        renderJobs();
      } catch (_) {}
    });
    es.addEventListener('settings_update', ev => {
      try {
        const patch = JSON.parse(ev.data);
        if (state.settings) {
          const prevPrintersJson = JSON.stringify(state.settings.printers || []);
          Object.assign(state.settings, patch);
          const nextPrintersJson = JSON.stringify(state.settings.printers || []);
          if (Array.isArray(patch.printers) && nextPrintersJson !== prevPrintersJson) {
            const editingPrinter = document.activeElement && $('printersEditor') && $('printersEditor').contains(document.activeElement);
            if (!editingPrinter) {
              state.printersDraft = patch.printers.map(p => ({ ...p }));
              renderPrintersEditor();
            }
          }
          if (patch.agentStatus) {
            renderAgentStatus(patch.agentStatus);
          }
        }
        renderControlBar();
      } catch (_) {}
    });
  }

  // -------------------------------------------------------------------------
  // Jobs Queue
  // -------------------------------------------------------------------------
  async function loadJobs() {
    const data = await api('/api/admin/jobs');
    state.jobs = data.jobs || [];
    state.stats = data.stats || state.stats;
    state.knownPendingIds = new Set(
      state.jobs
        .filter(j => ['awaiting_approval', 'awaiting_payment_verify'].includes(j.status))
        .map(j => j.id)
    );
    renderStats();
    renderJobs();
  }

  function statusBadgeHtml(status) {
    switch (status) {
      case 'approved_pay_now': return '<span class="badge badge-blue">Approved — Waiting Payment</span>';
      case 'awaiting_approval': return '<span class="badge badge-amber">Needs Approval</span>';
      case 'awaiting_payment_verify': return '<span class="badge badge-amber">Verify UPI Payment</span>';
      case 'awaiting_payment': return '<span class="badge badge-gray">Awaiting Payment</span>';
      case 'queued_for_agent': return '<span class="badge badge-blue">Queued (Agent)</span>';
      case 'printing': return '<span class="badge badge-blue">Printing...</span>';
      case 'printed': return '<span class="badge badge-green">Printed</span>';
      case 'print_failed': return '<span class="badge badge-red">Print Failed</span>';
      case 'denied': return '<span class="badge badge-red">Denied</span>';
      default: return `<span class="badge badge-gray">${status}</span>`;
    }
  }

  function filteredJobs() {
    return state.jobs.filter(j => {
      if (state.filter === 'pending') return ['awaiting_approval', 'awaiting_payment_verify'].includes(j.status);
      if (state.filter === 'passport') return Boolean(j.requiresPhotoPaper || j.jobType === 'passport');
      if (state.filter === 'printed') return j.status === 'printed';
      if (state.filter === 'failed') return ['denied', 'print_failed'].includes(j.status);
      return true;
    });
  }

  function renderPhotoPaperBanner() {
    const banner = $('photoPaperAlertBanner');
    if (!banner) return;
    const activePhotoJobs = state.jobs.filter(j =>
      (j.requiresPhotoPaper || j.jobType === 'passport') &&
      ['awaiting_approval', 'awaiting_payment_verify', 'approved_pay_now', 'queued_for_agent', 'printing'].includes(j.status)
    );
    banner.classList.toggle('hidden', activePhotoJobs.length === 0);
    if (activePhotoJobs.length > 0) {
      const nums = activePhotoJobs.slice(0, 3).map(j => `${j.jobNumber} (${j.photoCount || 6} photos)`).join(', ');
      $('photoPaperAlertText').textContent =
        `PHOTO PAPER REQUIRED: ${activePhotoJobs.length} Passport Photo job(s) waiting — ${nums}. Put Glossy Photo Paper in the printer!`;
    }
  }

  function jobTypeBadgeHtml(j) {
    if (j.requiresPhotoPaper || j.jobType === 'passport') {
      return `<span class="photo-paper-ribbon">📷 PHOTO PAPER • ${j.photoCount || 6} PASSPORT PHOTOS</span>`;
    }
    if (j.jobType === 'id_card') {
      return '<span class="badge badge-cyan">🪪 ID Card (A4)</span>';
    }
    return '<span class="badge badge-gray">📄 A4 Document</span>';
  }

  function renderJobs() {
    renderPhotoPaperBanner();
    const list = $('jobsList');
    const items = filteredJobs();
    list.innerHTML = '';
    $('jobsEmpty').classList.toggle('hidden', items.length > 0);

    for (const j of items) {
      const isPhotoJob = Boolean(j.requiresPhotoPaper || j.jobType === 'passport');
      const needsAction = ['awaiting_approval', 'awaiting_payment_verify'].includes(j.status);
      const card = document.createElement('div');
      card.className = 'job-item' + (isPhotoJob ? ' photo-paper-job' : (needsAction ? ' needs-action' : ''));

      // Thumbnail
      const thumb = document.createElement('div');
      thumb.className = 'job-thumb';
      const firstPage = (j.pages || [])[0];
      if (firstPage && firstPage.type === 'image') {
        const img = document.createElement('img');
        img.src = window.apiUrl(firstPage.previewUrl);
        img.alt = firstPage.name;
        thumb.appendChild(img);
      } else if (firstPage && firstPage.type === 'pdf') {
        thumb.innerHTML = `<div style="text-align:center;color:#b91c1c;font-weight:900;">PDF<div style="font-size:0.7rem;color:#475569;">${j.pageCount} pg</div></div>`;
      } else {
        thumb.innerHTML = '<span style="font-size:0.75rem;color:#94a3b8;">No file</span>';
      }
      if (firstPage) {
        thumb.addEventListener('click', () => openPreview(j));
      }

      // Details
      const details = document.createElement('div');
      const created = j.createdAt ? new Date(j.createdAt).toLocaleString() : '';
      const modeStr = j.colorMode === 'color' ? 'Color' : 'B&W';
      const payLabel = (j.paymentMethod || 'none').toUpperCase() + (j.utrRef ? ` • UTR: ${escapeHtml(j.utrRef)}` : '');

      details.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong style="font-size:1.02rem;">${escapeHtml(j.jobNumber)}</strong>
          ${jobTypeBadgeHtml(j)}
          ${statusBadgeHtml(j.status)}
          <span style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(created)}</span>
        </div>
        ${isPhotoJob ? `<div style="margin-top:6px;padding:7px 10px;border-radius:8px;background:#fae8ff;border:1px solid #d8b4fe;color:#6b21a8;font-size:0.82rem;font-weight:800;">⚠️ Load Glossy Photo Paper (A4 Portrait) in <strong>${escapeHtml(j.printer)}</strong> before printing!</div>` : ''}
        <div class="job-meta-grid">
          <span>Printer: <strong>${escapeHtml(j.printer)}</strong></span>
          <span>Mode: <strong>${isPhotoJob ? 'Color (Photo Paper)' : modeStr}</strong></span>
          <span>${isPhotoJob ? `Photos: <strong>${j.photoCount || 6} × ${j.copies} sheet(s)</strong>` : `Pages × Copies: <strong>${j.pageCount} × ${j.copies}</strong>`}</span>
          <span>Amount: <strong style="color:var(--primary-dark);">${fmtMoney(j.totalAmount)}</strong></span>
          <span>Payment: <strong>${escapeHtml(j.paymentStatus)} (${payLabel})</strong></span>
        </div>
        ${j.customerNote ? `<div style="font-size:0.82rem;margin-top:6px;background:var(--surface-alt);padding:6px 10px;border-radius:8px;">Note: ${escapeHtml(j.customerNote)}</div>` : ''}
        ${j.printError ? `<div style="font-size:0.82rem;margin-top:6px;color:var(--danger);font-weight:600;">Error: ${escapeHtml(j.printError)}</div>` : ''}
        ${j.denyReason ? `<div style="font-size:0.82rem;margin-top:6px;color:var(--danger);font-weight:600;">Denied: ${escapeHtml(j.denyReason)}</div>` : ''}
      `;

      // Actions
      const actions = document.createElement('div');
      actions.className = 'job-actions';

      if (['awaiting_approval', 'awaiting_payment_verify'].includes(j.status)) {
        const payReqBtn = document.createElement('button');
        payReqBtn.type = 'button';
        payReqBtn.className = 'btn btn-primary btn-sm';
        payReqBtn.textContent = 'Approve → Ask Payment';
        payReqBtn.addEventListener('click', () => approveForPayment(j.id, payReqBtn));
        actions.appendChild(payReqBtn);
      }

      if (['awaiting_approval', 'awaiting_payment_verify', 'approved_pay_now', 'print_failed', 'denied'].includes(j.status)) {
        const allowBtn = document.createElement('button');
        allowBtn.type = 'button';
        allowBtn.className = 'btn btn-success btn-sm';
        allowBtn.textContent = j.status === 'print_failed' ? 'Retry Print' : 'Allow & Print';
        allowBtn.addEventListener('click', () => approveJob(j.id, allowBtn));
        actions.appendChild(allowBtn);
      }

      if (needsAction) {
        const denyBtn = document.createElement('button');
        denyBtn.type = 'button';
        denyBtn.className = 'btn btn-danger btn-sm';
        denyBtn.textContent = 'Deny';
        denyBtn.addEventListener('click', () => denyJob(j.id));
        actions.appendChild(denyBtn);
      }

      if (j.status === 'printed') {
        const reprintBtn = document.createElement('button');
        reprintBtn.type = 'button';
        reprintBtn.className = 'btn btn-outline btn-sm';
        reprintBtn.textContent = 'Reprint';
        reprintBtn.addEventListener('click', () => reprintJob(j.id));
        actions.appendChild(reprintBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-soft-danger btn-sm';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', () => deleteJob(j.id, j.jobNumber));
      actions.appendChild(delBtn);

      card.appendChild(thumb);
      card.appendChild(details);
      card.appendChild(actions);
      list.appendChild(card);
    }
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function approveForPayment(id, btn) {
    btn.disabled = true;
    btn.textContent = 'Unlocking...';
    showAdminError('');
    try {
      await api(`/api/jobs/${id}/approve-for-payment`, { method: 'POST' });
      showToast('Approved! Customer now sees UPI app payment button.');
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
      btn.disabled = false;
      btn.textContent = 'Approve → Ask Payment';
    }
  }

  async function approveJob(id, btn) {
    const job = state.jobs.find(x => x.id === id);
    if (job && (job.requiresPhotoPaper || job.jobType === 'passport')) {
      const ok = window.confirm(`📷 PHOTO PAPER CHECK!\n\nThis is a Passport Size Photo job (${job.photoCount || 6} photos).\nIs Glossy A4 Photo Paper loaded in "${job.printer}"?\n\nClick OK to start printing.`);
      if (!ok) return;
    }
    btn.disabled = true;
    btn.textContent = 'Printing...';
    showAdminError('');
    try {
      await api(`/api/jobs/${id}/approve`, { method: 'POST' });
      showToast('Approved & sent to printer!');
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
      btn.disabled = false;
      btn.textContent = 'Allow & Print';
    }
  }

  async function denyJob(id) {
    const reason = window.prompt('Optional reason for denying this print job:', 'Payment not received / invalid document');
    if (reason === null) return;
    try {
      await api(`/api/jobs/${id}/deny`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason })
      });
      showToast('Job denied.');
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
    }
  }

  async function reprintJob(id) {
    const job = state.jobs.find(x => x.id === id);
    if (job && (job.requiresPhotoPaper || job.jobType === 'passport')) {
      const ok = window.confirm(`📷 PHOTO PAPER CHECK!\n\nReprinting ${job.jobNumber} (${job.photoCount || 6} Passport Photos).\nIs Glossy A4 Photo Paper loaded in "${job.printer}"?`);
      if (!ok) return;
    }
    try {
      await api(`/api/jobs/${id}/reprint`, { method: 'POST' });
      showToast('Reprint sent to printer!');
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
    }
  }

  async function deleteJob(id, num) {
    if (!window.confirm(`Delete job ${num} and its uploaded files?`)) return;
    try {
      await api(`/api/jobs/${id}`, { method: 'DELETE' });
      showToast(`Deleted ${num}`);
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
    }
  }

  function openPreview(job) {
    $('previewTitle').textContent = `${job.jobNumber} — ${job.pages.length} file(s)`;
    const body = $('previewBody');
    body.innerHTML = '';
    for (const p of job.pages || []) {
      const cap = document.createElement('div');
      cap.style.cssText = 'color:#cbd5e1;font-size:0.82rem;margin:8px 0 4px;font-weight:700;';
      cap.textContent = `${p.name} (${p.pageCount || 1} page${(p.pageCount || 1) === 1 ? '' : 's'})`;
      body.appendChild(cap);
      if (p.type === 'pdf') {
        const frame = document.createElement('iframe');
        frame.src = window.apiUrl(p.previewUrl) + '#page=1';
        frame.style.cssText = 'width:100%;height:56vh;border:none;border-radius:8px;background:#fff;margin-bottom:8px;display:block;';
        body.appendChild(frame);
        const link = document.createElement('a');
        link.href = window.apiUrl(p.previewUrl);
        link.target = '_blank';
        link.className = 'btn btn-primary btn-sm';
        link.textContent = 'Open PDF in New Tab';
        body.appendChild(link);
      } else {
        const img = document.createElement('img');
        img.src = window.apiUrl(p.previewUrl);
        img.style.cssText = 'max-width:100%;max-height:62vh;border-radius:8px;background:#fff;';
        body.appendChild(img);
      }
    }
    $('previewModal').classList.remove('hidden');
  }

  // -------------------------------------------------------------------------
  // Settings Forms
  // -------------------------------------------------------------------------
  function populateSettingsForm() {
    const s = state.settings;
    if (!s) return;
    $('adminShopTitle').textContent = `${s.shopName} — Admin`;
    $('s_shopName').value = s.shopName || '';
    $('s_shopTagline').value = s.shopTagline || '';
    $('s_rateBW').value = s.rateBW ?? 5;
    $('s_rateColor').value = s.rateColor ?? 10;
    if ($('s_ratePassportPerSet')) $('s_ratePassportPerSet').value = s.ratePassportPerSet ?? 20;
    if ($('s_ratePassportSet12')) $('s_ratePassportSet12').value = s.ratePassportSet12 ?? 30;
    $('s_currencySymbol').value = s.currencySymbol || '₹';
    $('s_billingUnit').value = s.billingUnit || 'per_page';
    $('s_defaultColorMode').value = s.defaultColorMode || 'bw';
    $('s_defaultCopies').value = s.defaultCopies ?? 1;
    $('s_maxCopies').value = s.maxCopies ?? 100;
    $('s_publicBaseUrl').value = s.publicBaseUrl || '';

    $('s_allowCustomerPrinterSelect').checked = Boolean(s.allowCustomerPrinterSelect);
    state.printersDraft = (s.printers || []).map(p => ({ ...p }));
    renderAgentStatus(s.agentStatus);
    renderPrintersEditor();

    $('s_upiId').value = s.upiId || '';
    $('s_upiPayeeName').value = s.upiPayeeName || '';
    $('s_testMode').checked = Boolean(s.testMode);
    $('s_requireUtrForUpi').checked = Boolean(s.requireUtrForUpi);
    $('s_printMode').value = s.printMode || 'local_windows';
    $('s_autoDeleteFilesHours').value = s.autoDeleteFilesHours ?? 24;
    $('s_agentKey').value = s.agentKey || '';

    const fb = s.firebase || {};
    $('s_fbEnabled').checked = Boolean(fb.enabled);
    $('s_fbProjectId').value = fb.projectId || '';
    $('s_fbDatabaseId').value = fb.databaseId || '(default)';
    $('s_fbApiKey').value = fb.apiKey || '';
    renderFirebaseStatus(s.firebaseStatus);

    const pp = s.phonepe || {};
    if ($('s_ppEnabled')) {
      $('s_ppEnabled').checked = Boolean(pp.enabled);
      $('s_ppEnv').value = pp.env === 'production' ? 'production' : 'sandbox';
      $('s_ppClientId').value = pp.clientId || '';
      $('s_ppClientVersion').value = pp.clientVersion || '1';
      $('s_ppClientSecret').value = '';
      $('ppSecretHint').textContent = pp.hasClientSecret ? '(Saved)' : '';
      $('s_ppWebhookUser').value = pp.webhookUsername || '';
      $('s_ppWebhookPass').value = '';
      $('ppWebhookHint').textContent = pp.hasWebhookPassword ? '(Saved)' : '';
      const apiBase = (window.APP_CONFIG && window.APP_CONFIG.API_BASE) || window.location.origin;
      $('ppWebhookUrl').textContent = `${apiBase}/api/payments/phonepe/webhook`;
      renderPhonePeStatus(s.phonepeStatus);
    }
  }

  function renderPhonePeStatus(st) {
    const badge = $('ppStatusBadge');
    const meta = $('ppMetaInfo');
    if (!badge || !meta) return;
    if (!st || !st.configured) {
      badge.className = 'badge badge-gray';
      badge.textContent = st && st.enabled ? 'Missing Credentials' : 'Disabled';
      if (st && st.lastError) {
        meta.className = 'notice notice-danger';
        meta.textContent = `Last Error: ${st.lastError}`;
        meta.classList.remove('hidden');
      } else {
        meta.classList.add('hidden');
      }
      return;
    }
    const envLabel = st.env === 'production' ? 'LIVE' : 'SANDBOX';
    badge.className = st.lastError ? 'badge badge-amber' : 'badge badge-green';
    badge.textContent = st.lastError ? `Check Auth (${envLabel})` : `Active (${envLabel})`;
    const parts = [`Mode: ${st.env}`];
    parts.push(`Webhook: ${st.webhookConfigured ? 'Secured' : 'Not set'}`);
    if (st.lastSuccessAt) parts.push(`Last OK: ${new Date(st.lastSuccessAt).toLocaleString()}`);
    if (st.lastError) parts.push(`Last Error: ${st.lastError}`);
    meta.className = st.lastError ? 'notice notice-danger' : 'notice notice-success';
    meta.textContent = parts.join(' • ');
    meta.classList.remove('hidden');
  }

  function renderFirebaseStatus(st) {
    const badge = $('fbStatusBadge');
    const meta = $('fbMetaInfo');
    if (!badge || !meta) return;
    if (!st || !st.configured) {
      badge.className = 'badge badge-gray';
      badge.textContent = st && st.enabled ? 'Missing Credentials' : 'Disabled / Local Only';
      if (st && st.lastError) {
        meta.className = 'notice notice-danger';
        meta.textContent = `Last Error: ${st.lastError}`;
        meta.classList.remove('hidden');
      } else {
        meta.classList.add('hidden');
      }
      return;
    }
    const modeLabel = st.authMode === 'service_account' ? 'Service Account (Secure)' : 'Web API Key';
    badge.className = st.lastError ? 'badge badge-amber' : 'badge badge-green';
    badge.textContent = st.lastError ? `Check Connection (${modeLabel})` : `Connected (${modeLabel})`;
    const parts = [`Project: ${st.projectId}`];
    if (st.lastSyncAt) parts.push(`Last Sync: ${new Date(st.lastSyncAt).toLocaleString()}`);
    if (st.lastError) parts.push(`Last Error: ${st.lastError}`);
    meta.className = st.lastError ? 'notice notice-danger' : 'notice notice-success';
    meta.textContent = parts.join(' • ');
    meta.classList.remove('hidden');
  }

  function renderAgentStatus(st) {
    const badge = $('agentStatusBadge');
    if (!badge) return;
    if (state.settings && state.settings.printMode === 'local_windows' && state.settings.windowsAvailable) {
      badge.className = 'badge badge-green';
      badge.textContent = 'Local Windows Printing';
      return;
    }
    if (state.settings && state.settings.printMode === 'demo_only') {
      badge.className = 'badge badge-amber';
      badge.textContent = 'Demo Mode (No Physical Print)';
      return;
    }
    if (st && st.online) {
      const host = st.host ? ` • ${st.host}` : '';
      const count = st.printersCount ? ` (${st.printersCount} printers)` : '';
      badge.className = 'badge badge-green';
      badge.textContent = `Print Agent Online${count}${host}`;
    } else {
      badge.className = 'badge badge-red';
      badge.textContent = st && st.lastSeenAt
        ? 'Print Agent Offline'
        : 'Print Agent Not Connected';
    }
  }

  function renderPrintersEditor() {
    const container = $('printersEditor');
    container.innerHTML = '';

    // Default printer dropdown
    const defSel = $('s_defaultPrinter');
    defSel.innerHTML = '';
    const activePrinters = state.printersDraft.filter(p => p.enabled !== false && p.name.trim());
    for (const p of activePrinters) {
      const opt = document.createElement('option');
      opt.value = p.name;
      opt.textContent = p.label || p.name;
      if (p.name === state.settings.defaultPrinter) opt.selected = true;
      defSel.appendChild(opt);
    }

    if (state.printersDraft.length === 0) {
      container.innerHTML = '<div class="notice notice-info">No printers added yet. Click <strong>Detect Windows Printers</strong> or <strong>+ Add Printer</strong>.</div>';
      return;
    }

    state.printersDraft.forEach((p, idx) => {
      const row = document.createElement('div');
      row.className = 'printer-row';

      const nameIn = document.createElement('input');
      nameIn.className = 'input';
      nameIn.placeholder = 'Windows Printer Name';
      nameIn.value = p.name || '';
      nameIn.addEventListener('input', () => {
        p.name = nameIn.value;
        refreshDefaultDropdownOnly();
      });

      const labelIn = document.createElement('input');
      labelIn.className = 'input';
      labelIn.placeholder = 'Customer Display Name';
      labelIn.value = p.label || '';
      labelIn.addEventListener('input', () => {
        p.label = labelIn.value;
        refreshDefaultDropdownOnly();
      });

      const colorLbl = document.createElement('label');
      colorLbl.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-size:0.8rem;font-weight:700;cursor:pointer;';
      const colorChk = document.createElement('input');
      colorChk.type = 'checkbox';
      colorChk.checked = p.supportsColor !== false;
      colorChk.addEventListener('change', () => { p.supportsColor = colorChk.checked; });
      colorLbl.append(colorChk, 'Color');

      const enLbl = document.createElement('label');
      enLbl.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-size:0.8rem;font-weight:700;cursor:pointer;';
      const enChk = document.createElement('input');
      enChk.type = 'checkbox';
      enChk.checked = p.enabled !== false;
      enChk.addEventListener('change', () => {
        p.enabled = enChk.checked;
        refreshDefaultDropdownOnly();
      });
      enLbl.append(enChk, 'Enabled');

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-soft-danger btn-sm';
      delBtn.textContent = 'Remove';
      delBtn.addEventListener('click', () => {
        state.printersDraft.splice(idx, 1);
        renderPrintersEditor();
      });

      row.append(nameIn, labelIn, colorLbl, enLbl, delBtn);
      container.appendChild(row);
    });
  }

  function refreshDefaultDropdownOnly() {
    const defSel = $('s_defaultPrinter');
    const current = defSel.value || state.settings.defaultPrinter;
    defSel.innerHTML = '';
    for (const p of state.printersDraft.filter(x => x.enabled !== false && x.name.trim())) {
      const opt = document.createElement('option');
      opt.value = p.name;
      opt.textContent = p.label || p.name;
      if (p.name === current) opt.selected = true;
      defSel.appendChild(opt);
    }
  }

  async function saveSettingsPatch(patch, successMsg) {
    showAdminError('');
    try {
      const data = await api('/api/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      });
      state.settings = data.settings;
      populateSettingsForm();
      renderControlBar();
      renderStats();
      renderShopQr();
      showToast(successMsg || 'Settings saved!');
    } catch (err) {
      showAdminError(err.message);
    }
  }

  function renderShopQr() {
    const isSplitCloud = Boolean(window.APP_CONFIG && window.APP_CONFIG.API_BASE);
    const url = isSplitCloud
      ? `${window.location.origin}/`
      : ((state.settings && state.settings.baseUrl) ? `${state.settings.baseUrl}/` : `${window.location.origin}/`);
    $('qrUrlText').textContent = url;
    window.OfflineQR.renderToElement($('adminQrFrame'), url, 240);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------
  function bindEvents() {
    $('loginForm').addEventListener('submit', handleLogin);
    $('btnLogout').addEventListener('click', handleLogout);
    $('masterControlToggle').addEventListener('change', toggleMasterControl);

    // Tabs
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const target = btn.dataset.tab;
        ['queue', 'rates', 'printers', 'payment', 'firebase', 'qr'].forEach(t => {
          $('tab-' + t).classList.toggle('hidden', t !== target);
        });
        if (target === 'qr') renderShopQr();
      });
    });

    // Queue filters
    document.querySelectorAll('#queueFilters .chip').forEach(ch => {
      ch.addEventListener('click', () => {
        document.querySelectorAll('#queueFilters .chip').forEach(c => c.classList.remove('active'));
        ch.classList.add('active');
        state.filter = ch.dataset.filter;
        renderJobs();
      });
    });

    $('btnRefreshJobs').addEventListener('click', () => loadJobs().catch(e => showAdminError(e.message)));

    if ($('btnFilterPhotoJobs')) {
      $('btnFilterPhotoJobs').addEventListener('click', () => {
        document.querySelectorAll('#queueFilters .chip').forEach(c => {
          c.classList.toggle('active', c.dataset.filter === 'passport');
        });
        state.filter = 'passport';
        renderJobs();
      });
    }

    // Save Rates & Shop Info
    $('btnSaveRates').addEventListener('click', () => saveSettingsPatch({
      shopName: $('s_shopName').value,
      shopTagline: $('s_shopTagline').value,
      rateBW: parseFloat($('s_rateBW').value),
      rateColor: parseFloat($('s_rateColor').value),
      ratePassportPerSet: parseFloat($('s_ratePassportPerSet').value),
      ratePassportSet12: parseFloat($('s_ratePassportSet12').value),
      currencySymbol: $('s_currencySymbol').value,
      billingUnit: $('s_billingUnit').value,
      defaultColorMode: $('s_defaultColorMode').value,
      defaultCopies: parseInt($('s_defaultCopies').value, 10),
      maxCopies: parseInt($('s_maxCopies').value, 10),
      publicBaseUrl: $('s_publicBaseUrl').value
    }, 'Rates & default settings saved!'));

    // Printers
    $('btnAddPrinter').addEventListener('click', () => {
      state.printersDraft.push({ name: '', label: '', supportsColor: true, enabled: true });
      renderPrintersEditor();
    });
    $('btnRefreshPrinters').addEventListener('click', async () => {
      try {
        const res = await api('/api/admin/printers/refresh', { method: 'POST' });
        state.settings = res.settings;
        populateSettingsForm();
        if (!res.supported) {
          showToast('Windows printer detection is only available when running on Windows.');
        } else {
          showToast(`Detected ${(res.discovered || []).length} printer(s)!`);
        }
      } catch (err) {
        showAdminError(err.message);
      }
    });
    $('btnSavePrinters').addEventListener('click', () => saveSettingsPatch({
      printers: state.printersDraft,
      defaultPrinter: $('s_defaultPrinter').value,
      allowCustomerPrinterSelect: $('s_allowCustomerPrinterSelect').checked
    }, 'Printer settings saved!'));

    // Payment & Control
    $('btnSavePayment').addEventListener('click', () => {
      const newPin = $('s_newPin').value.trim();
      if (newPin && newPin.length < 4) {
        return showAdminError('New Admin PIN must be at least 4 characters.');
      }
      saveSettingsPatch({
        upiId: $('s_upiId').value,
        upiPayeeName: $('s_upiPayeeName').value,
        testMode: $('s_testMode').checked,
        requireUtrForUpi: $('s_requireUtrForUpi').checked,
        printMode: $('s_printMode').value,
        autoDeleteFilesHours: parseInt($('s_autoDeleteFilesHours').value, 10),
        ...(newPin ? { newPin } : {})
      }, newPin ? 'Settings & new Admin PIN saved!' : 'Payment & control settings saved!');
      $('s_newPin').value = '';
    });

    $('btnCopyAgentKey').addEventListener('click', () => {
      navigator.clipboard?.writeText($('s_agentKey').value);
      showToast('Agent key copied!');
    });
    $('btnRegenAgentKey').addEventListener('click', async () => {
      if (!window.confirm('Regenerate Agent Key? Any running print-agent.js must be updated.')) return;
      try {
        const res = await api('/api/admin/regenerate-agent-key', { method: 'POST' });
        $('s_agentKey').value = res.agentKey;
        state.settings.agentKey = res.agentKey;
        showToast('New Agent Key generated!');
      } catch (err) {
        showAdminError(err.message);
      }
    });

    // PhonePe Business PG v2 Settings
    $('btnSavePhonePe').addEventListener('click', () => {
      const ppPatch = {
        enabled: $('s_ppEnabled').checked,
        env: $('s_ppEnv').value,
        clientId: $('s_ppClientId').value.trim(),
        clientVersion: $('s_ppClientVersion').value.trim() || '1',
        webhookUsername: $('s_ppWebhookUser').value.trim()
      };
      const sec = $('s_ppClientSecret').value.trim();
      const wp = $('s_ppWebhookPass').value.trim();
      if (sec) ppPatch.clientSecret = sec;
      if (wp) ppPatch.webhookPassword = wp;
      saveSettingsPatch({ phonepe: ppPatch }, 'PhonePe Business settings saved!');
    });

    $('btnTestPhonePe').addEventListener('click', async () => {
      const btn = $('btnTestPhonePe');
      btn.disabled = true;
      btn.textContent = 'Testing...';
      showAdminError('');
      try {
        const res = await api('/api/admin/phonepe/test', { method: 'POST' });
        renderPhonePeStatus(res.phonepeStatus);
        showToast(`PhonePe ${res.result.env.toUpperCase()} auth verified!`);
      } catch (err) {
        showAdminError(`PhonePe test failed: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Test PhonePe Connection';
      }
    });

    // Firebase Settings
    $('btnSaveFirebase').addEventListener('click', () => saveSettingsPatch({
      firebase: {
        enabled: $('s_fbEnabled').checked,
        projectId: $('s_fbProjectId').value.trim(),
        databaseId: $('s_fbDatabaseId').value.trim() || '(default)',
        apiKey: $('s_fbApiKey').value.trim()
      }
    }, 'Firebase settings saved!'));

    $('btnTestFirebase').addEventListener('click', async () => {
      const btn = $('btnTestFirebase');
      btn.disabled = true;
      btn.textContent = 'Testing...';
      showAdminError('');
      try {
        const res = await api('/api/admin/firebase/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: $('s_fbProjectId').value.trim(),
            databaseId: $('s_fbDatabaseId').value.trim() || '(default)',
            apiKey: $('s_fbApiKey').value.trim()
          })
        });
        if (res.firebaseStatus && res.firebaseStatus.configured) {
          renderFirebaseStatus(res.firebaseStatus);
        } else {
          const meta = $('fbMetaInfo');
          meta.className = 'notice notice-success';
          meta.textContent = `Test succeeded (${res.result.projectId} / ${res.result.authMode})! Click "Save Firebase Settings" and enable the switch to turn on sync.`;
          meta.classList.remove('hidden');
        }
        showToast(`Firestore connected (${res.result.authMode})!`);
      } catch (err) {
        showAdminError(`Firebase test failed: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Test Connection';
      }
    });

    $('btnSyncFirebaseNow').addEventListener('click', async () => {
      const btn = $('btnSyncFirebaseNow');
      btn.disabled = true;
      btn.textContent = 'Syncing...';
      showAdminError('');
      try {
        const res = await api('/api/admin/firebase/sync', { method: 'POST' });
        renderFirebaseStatus(res.firebaseStatus);
        showToast(`Synced settings & ${res.jobsSynced} job(s) to Firestore!`);
      } catch (err) {
        showAdminError(`Firebase sync failed: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Sync All Now';
      }
    });

    // QR Copy
    $('btnCopyQrUrl').addEventListener('click', () => {
      navigator.clipboard?.writeText($('qrUrlText').textContent);
      showToast('Upload URL copied!');
    });

    // Preview Modal
    $('btnClosePreview').addEventListener('click', () => $('previewModal').classList.add('hidden'));
    $('previewModal').addEventListener('click', e => {
      if (e.target === $('previewModal')) $('previewModal').classList.add('hidden');
    });
  }

  bindEvents();
  checkSession();
})();

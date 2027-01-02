(function () {
  'use strict';

  const state = {
    settings: null,
    jobs: [],
    stats: { totalToday: 0, printedToday: 0, pendingApproval: 0, revenueToday: 0 },
    filter: 'all',
    searchQuery: '',
    paperDrafts: new Map(), // jobId -> { paperType, printQuality }
    printersDraft: [],
    sse: null,
    knownPendingIds: new Set(),
    pv: null // Active print preview & editor studio state
  };

  const PAPER_TYPE_LABELS = {
    plain: 'Plain A4 Paper',
    photo_glossy: 'Glossy Photo Paper',
    photo_matte: 'Matte Photo Paper',
    photo_heavy: 'Premium / Heavy Photo Paper'
  };

  function getPaperLabel(code) {
    return PAPER_TYPE_LABELS[code] || 'Plain A4 Paper';
  }

  function getJobPaperSelection(j) {
    if (state.paperDrafts.has(j.id)) return state.paperDrafts.get(j.id);
    const isPhoto = Boolean(j.requiresPhotoPaper || j.jobType === 'passport');
    return {
      paperType: j.paperType || (isPhoto ? 'photo_glossy' : 'plain'),
      printQuality: j.printQuality || (isPhoto ? 'high' : 'standard')
    };
  }

  function setJobPaperSelection(jobId, patch) {
    const j = state.jobs.find(x => x.id === jobId);
    const cur = j ? getJobPaperSelection(j) : { paperType: 'plain', printQuality: 'standard' };
    const next = { ...cur, ...patch };
    state.paperDrafts.set(jobId, next);
    return next;
  }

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
    const q = String(state.searchQuery || '').trim().toLowerCase();
    return state.jobs.filter(j => {
      if (state.filter === 'pending' && !['awaiting_approval', 'awaiting_payment_verify'].includes(j.status)) return false;
      if (state.filter === 'passport' && !(j.requiresPhotoPaper || j.jobType === 'passport')) return false;
      if (state.filter === 'printed' && j.status !== 'printed') return false;
      if (state.filter === 'failed' && !['denied', 'print_failed'].includes(j.status)) return false;

      if (q) {
        const hay = [
          j.jobNumber || '',
          j.cashCode ? `CASH-${j.cashCode}` : '',
          j.cashCode || '',
          j.utrRef || '',
          j.customerNote || ''
        ].join(' ').toLowerCase();
        return hay.includes(q);
      }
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
        `PHOTO PAPER REQUIRED: ${activePhotoJobs.length} Passport Photo job(s) waiting — ${nums}. Select Photo Paper & approve when loaded!`;
    }
  }

  function jobTypeBadgeHtml(j) {
    if (j.requiresPhotoPaper || j.jobType === 'passport') {
      const sel = getJobPaperSelection(j);
      return `<span class="photo-paper-ribbon">📷 ${escapeHtml(getPaperLabel(sel.paperType))} • ${j.photoCount || 6} PHOTOS</span>`;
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
    const q = String(state.searchQuery || '').trim();
    const countBadge = $('queueSearchCount');
    if (countBadge) {
      countBadge.classList.toggle('hidden', !q);
      if (q) countBadge.textContent = `${items.length} found`;
    }
    if ($('btnClearQueueSearch')) {
      $('btnClearQueueSearch').classList.toggle('hidden', !q);
    }

    list.innerHTML = '';
    const emptyEl = $('jobsEmpty');
    emptyEl.classList.toggle('hidden', items.length > 0);
    if (items.length === 0 && q) {
      emptyEl.innerHTML = `No print job matching <strong>"${escapeHtml(q)}"</strong>${state.filter !== 'all' ? ' in this filter.' : '.'} ` +
        `<div style="margin-top:10px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">` +
        (state.filter !== 'all' ? `<button type="button" class="btn btn-primary btn-sm" id="btnSearchAllJobs">Search All Jobs</button>` : '') +
        `<button type="button" class="btn btn-outline btn-sm" id="btnEmptyClearSearch">Clear Search</button></div>`;
      const allBtn = $('btnSearchAllJobs');
      if (allBtn) {
        allBtn.addEventListener('click', () => {
          state.filter = 'all';
          document.querySelectorAll('#queueFilters .chip').forEach(c => c.classList.toggle('active', c.dataset.filter === 'all'));
          renderJobs();
        });
      }
      const clrBtn = $('btnEmptyClearSearch');
      if (clrBtn) {
        clrBtn.addEventListener('click', () => {
          state.searchQuery = '';
          if ($('queueSearchInput')) $('queueSearchInput').value = '';
          renderJobs();
        });
      }
      return;
    }
    if (items.length === 0) {
      emptyEl.textContent = 'No print jobs in this view yet. Share your QR code so customers can upload documents!';
      return;
    }

    for (const j of items) {
      const isPhotoJob = Boolean(j.requiresPhotoPaper || j.jobType === 'passport');
      const paperSel = getJobPaperSelection(j);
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
        thumb.title = 'Click to open full-size Print Preview & Editor';
        thumb.addEventListener('click', () => openPreview(j));
      }

      // Details
      const details = document.createElement('div');
      const created = j.createdAt ? new Date(j.createdAt).toLocaleString() : '';
      const modeStr = j.colorMode === 'color' ? 'Color' : 'B&W';
      const payLabel = (j.paymentMethod || 'none').toUpperCase() + (j.utrRef ? ` • UTR: ${escapeHtml(j.utrRef)}` : '');
      const marginInfo = typeof j.marginMm === 'number' ? `${j.marginMm} mm` : ((j.exactA4 || j.jobType === 'passport' || j.jobType === 'id_card') ? '0 mm (Full)' : '9 mm (Auto)');

      details.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong style="font-size:1.05rem;letter-spacing:0.01em;">${escapeHtml(j.jobNumber)}</strong>
          ${jobTypeBadgeHtml(j)}
          ${statusBadgeHtml(j.status)}
          <span style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(created)}</span>
        </div>
        <div class="job-meta-grid">
          <span>Printer: <strong>${escapeHtml(j.printer)}</strong></span>
          <span>Mode: <strong>${isPhotoJob ? 'Color (Photo)' : modeStr}</strong></span>
          <span>Paper: <strong>${escapeHtml(getPaperLabel(paperSel.paperType))}</strong></span>
          <span>Margin: <strong>${escapeHtml(marginInfo)}</strong></span>
          <span>${isPhotoJob ? `Photos: <strong>${j.photoCount || 6} × ${j.copies} sheet(s)</strong>` : `Pages × Copies: <strong>${j.pageCount} × ${j.copies}</strong>`}</span>
          <span>Amount: <strong style="color:var(--primary-dark);">${fmtMoney(j.totalAmount)}</strong></span>
          <span>Payment: <strong>${escapeHtml(j.paymentStatus)} (${payLabel})</strong></span>
        </div>
        ${j.customerNote ? `<div style="font-size:0.82rem;margin-top:6px;background:var(--surface-alt);padding:6px 10px;border-radius:8px;">Note: ${escapeHtml(j.customerNote)}</div>` : ''}
        ${j.printError ? `<div style="font-size:0.82rem;margin-top:6px;color:var(--danger);font-weight:600;">Error: ${escapeHtml(j.printError)}</div>` : ''}
        ${j.denyReason ? `<div style="font-size:0.82rem;margin-top:6px;color:var(--danger);font-weight:600;">Denied: ${escapeHtml(j.denyReason)}</div>` : ''}
      `;

      // Inline Photo Paper Selector for Passport Photo Jobs (Requirement 3!)
      if (isPhotoJob) {
        const pBox = document.createElement('div');
        pBox.className = 'passport-paper-box';

        const lbl = document.createElement('label');
        lbl.textContent = '📷 Select Photo Paper:';

        const selPaper = document.createElement('select');
        selPaper.setAttribute('aria-label', 'Select Photo Paper Type');
        [
          ['photo_glossy', 'Glossy Photo Paper'],
          ['photo_matte', 'Matte Photo Paper'],
          ['photo_heavy', 'Premium / Heavy Photo Paper'],
          ['plain', 'Plain A4 Paper']
        ].forEach(([val, text]) => {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = text;
          if (paperSel.paperType === val) opt.selected = true;
          selPaper.appendChild(opt);
        });
        selPaper.addEventListener('change', () => {
          const nextQ = selPaper.value === 'plain' ? 'standard' : 'high';
          setJobPaperSelection(j.id, { paperType: selPaper.value, printQuality: nextQ });
          selQual.value = nextQ;
          const rib = card.querySelector('.photo-paper-ribbon');
          if (rib) rib.textContent = `📷 ${getPaperLabel(selPaper.value)} • ${j.photoCount || 6} PHOTOS`;
          api(`/api/jobs/${j.id}/admin-update`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paperType: selPaper.value, printQuality: nextQ })
          }).catch(() => {});
          showToast(`Selected ${getPaperLabel(selPaper.value)} for ${j.jobNumber}`);
        });

        const selQual = document.createElement('select');
        selQual.style.minWidth = '126px';
        selQual.setAttribute('aria-label', 'Print Quality');
        [['high', 'High (Photo)'], ['standard', 'Standard']].forEach(([val, text]) => {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = text;
          if (paperSel.printQuality === val) opt.selected = true;
          selQual.appendChild(opt);
        });
        selQual.addEventListener('change', () => {
          setJobPaperSelection(j.id, { printQuality: selQual.value });
          api(`/api/jobs/${j.id}/admin-update`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ printQuality: selQual.value })
          }).catch(() => {});
        });

        pBox.append(lbl, selPaper, selQual);
        details.appendChild(pBox);
      }

      // Actions
      const actions = document.createElement('div');
      actions.className = 'job-actions';

      if (firstPage) {
        const pvBtn = document.createElement('button');
        pvBtn.type = 'button';
        pvBtn.className = 'btn btn-outline btn-sm';
        pvBtn.textContent = '🔍 Preview / Edit';
        pvBtn.addEventListener('click', () => openPreview(j));
        actions.appendChild(pvBtn);
      }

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
        allowBtn.textContent = j.status === 'print_failed'
          ? 'Retry Print'
          : (isPhotoJob ? 'Approve Photo Print' : 'Allow & Print');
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
    const job = state.jobs.find(x => x.id === id);
    const paperSel = job ? getJobPaperSelection(job) : null;
    btn.disabled = true;
    btn.textContent = 'Unlocking...';
    showAdminError('');
    try {
      await api(`/api/jobs/${id}/approve-for-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(paperSel || {})
      });
      showToast('Approved! Customer now sees UPI app payment button.');
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
      btn.disabled = false;
      btn.textContent = 'Approve → Ask Payment';
    }
  }

  async function approveJob(id, btn, overrides = null) {
    const job = state.jobs.find(x => x.id === id);
    const paperSel = overrides || (job ? getJobPaperSelection(job) : { paperType: 'plain', printQuality: 'standard' });
    if (job && (job.requiresPhotoPaper || job.jobType === 'passport') && !overrides) {
      const pLabel = getPaperLabel(paperSel.paperType);
      const ok = window.confirm(
        `📷 PHOTO PAPER CHECK!\n\nJob: ${job.jobNumber} (${job.photoCount || 6} Passport Photos)\nSelected Paper: ${pLabel} (${paperSel.printQuality === 'high' ? 'High Quality' : 'Standard'})\nPrinter: ${job.printer}\n\nIs "${pLabel}" loaded? Click OK to approve & print.`
      );
      if (!ok) return;
    }
    const origText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Printing...';
    }
    showAdminError('');
    try {
      await api(`/api/jobs/${id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(paperSel)
      });
      showToast(`Approved & sent to printer (${getPaperLabel(paperSel.paperType)})!`);
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
      if (btn) {
        btn.disabled = false;
        btn.textContent = origText || 'Allow & Print';
      }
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

  async function reprintJob(id, overrides = null) {
    const job = state.jobs.find(x => x.id === id);
    const paperSel = overrides || (job ? getJobPaperSelection(job) : { paperType: 'plain', printQuality: 'standard' });
    if (job && (job.requiresPhotoPaper || job.jobType === 'passport') && !overrides) {
      const pLabel = getPaperLabel(paperSel.paperType);
      const ok = window.confirm(
        `📷 PHOTO PAPER CHECK!\n\nReprinting ${job.jobNumber} (${job.photoCount || 6} Passport Photos)\nSelected Paper: ${pLabel}\nPrinter: ${job.printer}\n\nProceed?`
      );
      if (!ok) return;
    }
    try {
      await api(`/api/jobs/${id}/reprint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(paperSel)
      });
      showToast(`Reprint sent (${getPaperLabel(paperSel.paperType)})!`);
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
    }
  }

  async function deleteJob(id, num) {
    if (!window.confirm(`Delete job ${num} and its uploaded files?`)) return;
    try {
      await api(`/api/jobs/${id}`, { method: 'DELETE' });
      state.paperDrafts.delete(id);
      showToast(`Deleted ${num}`);
      await loadJobs();
    } catch (err) {
      showAdminError(err.message);
    }
  }

  // -------------------------------------------------------------------------
  // Full-Screen Actual-Size Print Preview & Editor Studio (Requirement 4!)
  // -------------------------------------------------------------------------
  const A4_PX_W = 794;  // 210mm @ 96 DPI (exact physical 1:1 on standard screens)
  const A4_PX_H = 1123; // 297mm @ 96 DPI
  const MM_TO_PX = 96 / 25.4;

  function clonePvCanvas(src) {
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
  }

  function computeAutoAdjustLevels(canvas) {
    const sw = Math.min(240, canvas.width);
    const sh = Math.max(16, Math.round((canvas.height / canvas.width) * sw));
    const tmp = document.createElement('canvas');
    tmp.width = sw;
    tmp.height = sh;
    tmp.getContext('2d').drawImage(canvas, 0, 0, sw, sh);
    const d = tmp.getContext('2d').getImageData(0, 0, sw, sh).data;
    const hist = new Uint32Array(256);
    const total = sw * sh;
    for (let i = 0; i < d.length; i += 4) {
      const lum = Math.min(255, Math.max(0, Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])));
      hist[lum]++;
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
    return { brightness, contrast };
  }

  function applyToneToCanvas(srcCanvas, brightness, contrast) {
    if (!brightness && !contrast) return srcCanvas;
    const c = clonePvCanvas(srcCanvas);
    const ctx = c.getContext('2d');
    const imgData = ctx.getImageData(0, 0, c.width, c.height);
    const d = imgData.data;
    const bOff = brightness * 1.85;
    const cVal = contrast * 1.55;
    const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
    for (let i = 0; i < d.length; i += 4) {
      let r = cFactor * ((d[i] + bOff) - 128) + 128;
      let g = cFactor * ((d[i + 1] + bOff) - 128) + 128;
      let b = cFactor * ((d[i + 2] + bOff) - 128) + 128;
      d[i] = r < 0 ? 0 : (r > 255 ? 255 : r);
      d[i + 1] = g < 0 ? 0 : (g > 255 ? 255 : g);
      d[i + 2] = b < 0 ? 0 : (b > 255 ? 255 : b);
      d[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
    return c;
  }

  function pushPvUndo() {
    const pv = state.pv;
    if (!pv || !pv.workingCanvas) return;
    pv.undoStack.push({
      canvas: clonePvCanvas(pv.workingCanvas),
      brightness: pv.brightness,
      contrast: pv.contrast,
      scalePct: pv.scalePct,
      dirty: pv.dirty
    });
    if (pv.undoStack.length > 20) pv.undoStack.shift();
    syncPvButtons();
  }

  function syncPvButtons() {
    const pv = state.pv;
    if (!pv) return;
    const isImg = pv.page && pv.page.type === 'image';
    $('pvImageToolsBox').classList.toggle('hidden', !isImg);
    $('btnPvUndo').disabled = !pv.undoStack.length;
    $('btnPvSaveImage').disabled = !pv.dirty || !isImg;
    $('pvDirtyBadge').classList.toggle('hidden', !pv.dirty);
    $('pvBrightness').value = pv.brightness;
    $('pvValBrightness').textContent = pv.brightness;
    $('pvContrast').value = pv.contrast;
    $('pvValContrast').textContent = pv.contrast;
    $('pvScale').value = pv.scalePct;
    $('pvValScale').textContent = `${pv.scalePct}%`;
    $('pvMarginMm').value = pv.marginMm;
    $('pvMarginVal').textContent = `${pv.marginMm} mm`;
    $('pvCropActions').classList.toggle('hidden', !pv.cropMode);
    $('btnPvCropToggle').classList.toggle('btn-primary', pv.cropMode);
    $('btnPvCropToggle').classList.toggle('btn-outline', !pv.cropMode);
  }

  function populatePvPrinterSelect(selectedPrinter) {
    const sel = $('pvPrinter');
    sel.innerHTML = '';
    const printers = (state.settings && state.settings.printers) || [];
    const seen = new Set();
    for (const p of printers.filter(x => x && x.enabled !== false && x.name)) {
      const opt = document.createElement('option');
      opt.value = p.name;
      opt.textContent = p.label || p.name;
      if (p.name === selectedPrinter) opt.selected = true;
      sel.appendChild(opt);
      seen.add(p.name);
    }
    if (selectedPrinter && !seen.has(selectedPrinter)) {
      const opt = document.createElement('option');
      opt.value = selectedPrinter;
      opt.textContent = selectedPrinter;
      opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function getPvOrientation() {
    const pv = state.pv;
    if (!pv) return 'portrait';
    const isExact = Boolean(pv.job.exactA4 || pv.job.jobType === 'passport' || pv.job.jobType === 'id_card');
    if (isExact) return 'portrait';
    if (pv.workingCanvas && pv.workingCanvas.width > pv.workingCanvas.height) return 'landscape';
    return 'portrait';
  }

  function getPvSheetBaseSize() {
    return getPvOrientation() === 'landscape'
      ? { w: A4_PX_H, h: A4_PX_W }
      : { w: A4_PX_W, h: A4_PX_H };
  }

  function applyPvZoomLayout() {
    const pv = state.pv;
    if (!pv) return;
    const base = getPvSheetBaseSize();
    const stage = $('previewStage');
    const availW = Math.max(240, stage.clientWidth - 44);
    const availH = Math.max(240, stage.clientHeight - 58);

    let zoom = pv.zoom;
    if (pv.zoomMode === 'fit') {
      zoom = Math.min(availW / base.w, availH / base.h);
      pv.zoom = zoom;
    } else if (pv.zoomMode === 'actual') {
      zoom = 1;
      pv.zoom = 1;
    }

    const dispW = Math.round(base.w * zoom);
    const dispH = Math.round(base.h * zoom);
    const frame = $('pvSheetFrame');
    frame.style.width = `${dispW}px`;
    frame.style.height = `${dispH}px`;

    const pct = Math.round(zoom * 100);
    $('pvZoomReadout').textContent = pv.zoomMode === 'fit' ? `Fit (${pct}%)` : `${pct}%`;
    $('btnPvFit').classList.toggle('active', pv.zoomMode === 'fit');
    $('btnPvActual').classList.toggle('active', pv.zoomMode === 'actual');

    const orientLabel = getPvOrientation() === 'landscape' ? 'Landscape 297 × 210 mm' : 'Portrait 210 × 297 mm';
    $('previewSizeLabel').textContent = orientLabel;
    $('pvSheetCaption').textContent = `A4 ${orientLabel} • ${pv.zoomMode === 'actual' ? 'Actual Size 1:1 (96 DPI)' : `${pct}% view`} • Dashed blue = ${pv.marginMm} mm margin`;

    // Position margin guide box in exact scaled pixels
    const guide = $('pvMarginGuide');
    const mPx = pv.marginMm * MM_TO_PX * zoom;
    guide.style.left = `${mPx}px`;
    guide.style.top = `${mPx}px`;
    guide.style.right = `${mPx}px`;
    guide.style.bottom = `${mPx}px`;
    guide.classList.toggle('hidden', pv.page && pv.page.type === 'pdf');
  }

  function renderPvCanvas() {
    const pv = state.pv;
    if (!pv || !pv.page || pv.page.type !== 'image' || !pv.workingCanvas) return;
    const base = getPvSheetBaseSize();
    const canvas = $('pvCanvas');
    // Render sheet canvas crisp at 1:1 A4 logical pixels (794x1123 or 1123x794)
    if (canvas.width !== base.w || canvas.height !== base.h) {
      canvas.width = base.w;
      canvas.height = base.h;
    }
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, base.w, base.h);

    const toned = applyToneToCanvas(pv.workingCanvas, pv.brightness, pv.contrast);
    const mPx = Math.max(0, pv.marginMm * MM_TO_PX);
    const availW = Math.max(20, base.w - mPx * 2);
    const availH = Math.max(20, base.h - mPx * 2);
    const fitRatio = Math.min(availW / toned.width, availH / toned.height);
    const drawRatio = fitRatio * (pv.scalePct / 100);
    const dw = toned.width * drawRatio;
    const dh = toned.height * drawRatio;
    const dx = mPx + (availW - dw) / 2;
    const dy = mPx + (availH - dh) / 2;
    pv.imgBox = { x: dx, y: dy, w: dw, h: dh };

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(toned, dx, dy, dw, dh);

    if (pv.cropMode) {
      const c = pv.crop;
      const cx = dx + c.x * dw;
      const cy = dy + c.y * dh;
      const cw = c.w * dw;
      const ch = c.h * dh;

      ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
      ctx.fillRect(dx, dy, dw, cy - dy);
      ctx.fillRect(dx, cy + ch, dw, dy + dh - (cy + ch));
      ctx.fillRect(dx, cy, cx - dx, ch);
      ctx.fillRect(cx + cw, cy, dx + dw - (cx + cw), ch);

      ctx.strokeStyle = '#0ea5e9';
      ctx.lineWidth = 3;
      ctx.strokeRect(cx, cy, cw, ch);

      const corners = [
        [cx, cy], [cx + cw, cy], [cx, cy + ch], [cx + cw, cy + ch]
      ];
      ctx.fillStyle = '#0ea5e9';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.5;
      for (const [hx, hy] of corners) {
        ctx.beginPath();
        ctx.arc(hx, hy, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    applyPvZoomLayout();
  }

  function pvGetCanvasPoint(e) {
    const canvas = $('pvCanvas');
    const rect = canvas.getBoundingClientRect();
    const pt = e.touches && e.touches[0] ? e.touches[0] : e;
    return {
      x: ((pt.clientX - rect.left) / rect.width) * canvas.width,
      y: ((pt.clientY - rect.top) / rect.height) * canvas.height
    };
  }

  function bindPvCropPointerEvents() {
    const canvas = $('pvCanvas');
    const onDown = e => {
      const pv = state.pv;
      if (!pv || !pv.cropMode || !pv.imgBox) return;
      const p = pvGetCanvasPoint(e);
      const b = pv.imgBox;
      const cx = b.x + pv.crop.x * b.w;
      const cy = b.y + pv.crop.y * b.h;
      const cw = pv.crop.w * b.w;
      const ch = pv.crop.h * b.h;
      const tol = 28;
      let mode = null;
      if (Math.hypot(p.x - cx, p.y - cy) < tol) mode = 'nw';
      else if (Math.hypot(p.x - (cx + cw), p.y - cy) < tol) mode = 'ne';
      else if (Math.hypot(p.x - cx, p.y - (cy + ch)) < tol) mode = 'sw';
      else if (Math.hypot(p.x - (cx + cw), p.y - (cy + ch)) < tol) mode = 'se';
      else if (p.x >= cx && p.x <= cx + cw && p.y >= cy && p.y <= cy + ch) mode = 'move';
      if (!mode) return;
      e.preventDefault();
      pv.drag = { mode, startX: p.x, startY: p.y, orig: { ...pv.crop } };
    };
    const onMove = e => {
      const pv = state.pv;
      if (!pv || !pv.drag || !pv.imgBox) return;
      e.preventDefault();
      const p = pvGetCanvasPoint(e);
      const b = pv.imgBox;
      const dx = (p.x - pv.drag.startX) / b.w;
      const dy = (p.y - pv.drag.startY) / b.h;
      const o = pv.drag.orig;
      const minSz = 0.08;
      let l = o.x, t = o.y, r = o.x + o.w, bt = o.y + o.h;
      if (pv.drag.mode === 'move') {
        const nx = Math.max(0, Math.min(1 - o.w, o.x + dx));
        const ny = Math.max(0, Math.min(1 - o.h, o.y + dy));
        pv.crop = { x: nx, y: ny, w: o.w, h: o.h };
      } else {
        if (pv.drag.mode.includes('w')) l = Math.max(0, Math.min(r - minSz, o.x + dx));
        if (pv.drag.mode.includes('e')) r = Math.min(1, Math.max(l + minSz, o.x + o.w + dx));
        if (pv.drag.mode.includes('n')) t = Math.max(0, Math.min(bt - minSz, o.y + dy));
        if (pv.drag.mode.includes('s')) bt = Math.min(1, Math.max(t + minSz, o.y + o.h + dy));
        pv.crop = { x: l, y: t, w: r - l, h: bt - t };
      }
      renderPvCanvas();
    };
    const onUp = () => {
      if (state.pv) state.pv.drag = null;
    };
    canvas.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    canvas.addEventListener('touchstart', onDown, { passive: false });
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', onUp);
  }

  async function loadPvPage(pageIdx) {
    const pv = state.pv;
    if (!pv) return;
    const pages = pv.job.pages || [];
    const page = pages[pageIdx];
    if (!page) return;
    pv.pageIdx = pageIdx;
    pv.page = page;
    pv.undoStack = [];
    pv.cropMode = false;
    pv.crop = { x: 0.04, y: 0.04, w: 0.92, h: 0.92 };
    pv.brightness = 0;
    pv.contrast = 0;
    pv.scalePct = 100;
    pv.dirty = false;

    // Highlight active page tab
    document.querySelectorAll('#pvPagesStrip .chip').forEach((ch, idx) => {
      ch.classList.toggle('active', idx === pageIdx);
    });

    const pdfBox = $('pvPdfContainer');
    const canvas = $('pvCanvas');

    if (page.type === 'pdf') {
      canvas.classList.add('hidden');
      pdfBox.classList.remove('hidden');
      const fullUrl = window.apiUrl(page.previewUrl);
      pdfBox.innerHTML = `<iframe src="${escapeHtml(fullUrl)}#page=1"></iframe>` +
        `<div style="padding:8px;background:#0f172a;text-align:center;">` +
        `<a href="${escapeHtml(fullUrl)}" target="_blank" class="btn btn-primary btn-sm">Open PDF in New Tab</a></div>`;
      syncPvButtons();
      applyPvZoomLayout();
      return;
    }

    pdfBox.classList.add('hidden');
    pdfBox.innerHTML = '';
    canvas.classList.remove('hidden');

    const imgUrl = window.apiUrl(page.previewUrl) + `&pv=${Date.now()}`;
    await new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0);
        pv.origCanvas = clonePvCanvas(c);
        pv.workingCanvas = c;
        resolve();
      };
      img.onerror = () => reject(new Error('Could not load image for preview'));
      img.src = imgUrl;
    });

    syncPvButtons();
    renderPvCanvas();
  }

  async function openPreview(job) {
    const isPhoto = Boolean(job.requiresPhotoPaper || job.jobType === 'passport');
    const isExact = Boolean(job.exactA4 || job.jobType === 'passport' || job.jobType === 'id_card');
    const paperSel = getJobPaperSelection(job);
    const defaultMargin = typeof job.marginMm === 'number' ? job.marginMm : (isExact ? 0 : 9);

    state.pv = {
      job,
      pageIdx: 0,
      page: (job.pages || [])[0] || null,
      origCanvas: null,
      workingCanvas: null,
      undoStack: [],
      brightness: 0,
      contrast: 0,
      scalePct: 100,
      marginMm: defaultMargin,
      zoomMode: 'fit',
      zoom: 1,
      cropMode: false,
      crop: { x: 0.04, y: 0.04, w: 0.92, h: 0.92 },
      imgBox: null,
      drag: null,
      dirty: false
    };

    $('previewTitle').textContent = `${job.jobNumber} — Print Preview & Editor`;
    const typeBadge = $('previewTypeBadge');
    if (isPhoto) {
      typeBadge.className = 'badge badge-purple';
      typeBadge.textContent = `Passport (${job.photoCount || 6} Photos)`;
    } else if (job.jobType === 'id_card') {
      typeBadge.className = 'badge badge-cyan';
      typeBadge.textContent = 'ID Card (A4)';
    } else {
      typeBadge.className = 'badge badge-blue';
      typeBadge.textContent = 'A4 Document';
    }

    populatePvPrinterSelect(job.printer);
    $('pvPaperType').value = paperSel.paperType;
    $('pvQuality').value = paperSel.printQuality;
    $('pvColorMode').value = job.colorMode === 'color' ? 'color' : 'bw';
    $('pvCopies').value = job.copies || 1;
    $('btnPvSaveAndPrint').textContent = job.status === 'printed'
      ? 'Save & Reprint'
      : (isPhoto ? 'Save & Approve Photo Print' : 'Save & Allow Print');

    // Multi-page strip
    const strip = $('pvPagesStrip');
    const pages = job.pages || [];
    strip.innerHTML = '';
    strip.classList.toggle('hidden', pages.length <= 1);
    pages.forEach((p, idx) => {
      const ch = document.createElement('button');
      ch.type = 'button';
      ch.className = 'chip' + (idx === 0 ? ' active' : '');
      ch.textContent = `Page ${idx + 1}: ${p.name.slice(0, 22)}`;
      ch.addEventListener('click', () => loadPvPage(idx).catch(e => showAdminError(e.message)));
      strip.appendChild(ch);
    });

    $('previewModal').classList.remove('hidden');
    syncPvButtons();
    applyPvZoomLayout();
    try {
      await loadPvPage(0);
    } catch (err) {
      showAdminError(err.message);
    }
  }

  function closePreview() {
    $('previewModal').classList.add('hidden');
    state.pv = null;
  }

  async function savePvImageEdits() {
    const pv = state.pv;
    if (!pv || !pv.page || pv.page.type !== 'image' || !pv.workingCanvas) return false;
    let exportCanvas = applyToneToCanvas(pv.workingCanvas, pv.brightness, pv.contrast);
    if (pv.scalePct !== 100) {
      // Bake content scale relative to white frame of matching aspect ratio
      const w = exportCanvas.width;
      const h = exportCanvas.height;
      const framed = document.createElement('canvas');
      framed.width = w;
      framed.height = h;
      const fctx = framed.getContext('2d');
      fctx.fillStyle = '#FFFFFF';
      fctx.fillRect(0, 0, w, h);
      const s = pv.scalePct / 100;
      const dw = w * s;
      const dh = h * s;
      fctx.imageSmoothingEnabled = true;
      fctx.imageSmoothingQuality = 'high';
      fctx.drawImage(exportCanvas, (w - dw) / 2, (h - dh) / 2, dw, dh);
      exportCanvas = framed;
    }

    const blob = await new Promise((resolve, reject) => {
      exportCanvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not export edited image'))), 'image/jpeg', 0.93);
    });

    const res = await api(`/api/jobs/${pv.job.id}/files/${pv.page.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob
    });
    pv.job = res.job;
    pv.page = (res.job.pages || []).find(p => p.id === pv.page.id) || pv.page;
    pv.workingCanvas = clonePvCanvas(exportCanvas);
    pv.origCanvas = clonePvCanvas(exportCanvas);
    pv.brightness = 0;
    pv.contrast = 0;
    pv.scalePct = 100;
    pv.dirty = false;
    pv.undoStack = [];
    syncPvButtons();
    renderPvCanvas();

    const jIdx = state.jobs.findIndex(x => x.id === res.job.id);
    if (jIdx !== -1) state.jobs[jIdx] = res.job;
    renderJobs();
    return true;
  }

  function getPvSettingsPayload() {
    const pv = state.pv;
    if (!pv) return {};
    return {
      printer: $('pvPrinter').value,
      paperType: $('pvPaperType').value,
      printQuality: $('pvQuality').value,
      colorMode: $('pvColorMode').value,
      copies: Math.max(1, parseInt($('pvCopies').value, 10) || 1),
      marginMm: Number($('pvMarginMm').value)
    };
  }

  async function savePvSettingsOnly() {
    const pv = state.pv;
    if (!pv) return;
    const payload = getPvSettingsPayload();
    setJobPaperSelection(pv.job.id, { paperType: payload.paperType, printQuality: payload.printQuality });
    const res = await api(`/api/jobs/${pv.job.id}/admin-update`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    pv.job = res.job;
    const jIdx = state.jobs.findIndex(x => x.id === res.job.id);
    if (jIdx !== -1) state.jobs[jIdx] = res.job;
    renderJobs();
    showToast('Print & paper settings saved!');
  }

  async function savePvAndPrint() {
    const pv = state.pv;
    if (!pv) return;
    const btn = $('btnPvSaveAndPrint');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving & Sending...';
    showAdminError('');
    try {
      if (pv.dirty && pv.page && pv.page.type === 'image') {
        await savePvImageEdits();
      }
      const payload = getPvSettingsPayload();
      setJobPaperSelection(pv.job.id, { paperType: payload.paperType, printQuality: payload.printQuality });
      const jobId = pv.job.id;
      const isReprint = pv.job.status === 'printed';
      closePreview();
      if (isReprint) {
        await reprintJob(jobId, payload);
      } else {
        await approveJob(jobId, null, payload);
      }
    } catch (err) {
      showAdminError(err.message);
      btn.disabled = false;
      btn.textContent = orig;
    }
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

    // Token Number Search
    if ($('queueSearchInput')) {
      $('queueSearchInput').addEventListener('input', e => {
        state.searchQuery = e.target.value;
        renderJobs();
      });
    }
    if ($('btnClearQueueSearch')) {
      $('btnClearQueueSearch').addEventListener('click', () => {
        state.searchQuery = '';
        if ($('queueSearchInput')) {
          $('queueSearchInput').value = '';
          $('queueSearchInput').focus();
        }
        renderJobs();
      });
    }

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
          showToast('Cloud server runs on Linux. Run SETUP-AUTOSTART.bat on your shop Windows PC to connect printers.', 5000);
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

    // Full-Screen Print Preview & Editor Studio
    $('btnClosePreview').addEventListener('click', closePreview);
    $('previewModal').addEventListener('click', e => {
      if (e.target === $('previewModal')) closePreview();
    });
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && state.pv) closePreview();
    });
    window.addEventListener('resize', () => {
      if (state.pv && state.pv.zoomMode === 'fit') applyPvZoomLayout();
    });

    $('btnPvFit').addEventListener('click', () => {
      if (!state.pv) return;
      state.pv.zoomMode = 'fit';
      applyPvZoomLayout();
    });
    $('btnPvActual').addEventListener('click', () => {
      if (!state.pv) return;
      state.pv.zoomMode = 'actual';
      applyPvZoomLayout();
    });
    $('btnPvZoomIn').addEventListener('click', () => {
      if (!state.pv) return;
      state.pv.zoomMode = 'custom';
      state.pv.zoom = Math.min(2.2, Math.round((state.pv.zoom + 0.15) * 100) / 100);
      applyPvZoomLayout();
    });
    $('btnPvZoomOut').addEventListener('click', () => {
      if (!state.pv) return;
      state.pv.zoomMode = 'custom';
      state.pv.zoom = Math.max(0.3, Math.round((state.pv.zoom - 0.15) * 100) / 100);
      applyPvZoomLayout();
    });

    const rotatePv = delta => {
      const pv = state.pv;
      if (!pv || !pv.workingCanvas) return;
      pushPvUndo();
      const src = pv.workingCanvas;
      const out = document.createElement('canvas');
      out.width = src.height;
      out.height = src.width;
      const ctx = out.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.translate(out.width / 2, out.height / 2);
      ctx.rotate((delta * Math.PI) / 180);
      ctx.drawImage(src, -src.width / 2, -src.height / 2);
      pv.workingCanvas = out;
      pv.dirty = true;
      syncPvButtons();
      renderPvCanvas();
    };
    $('btnPvRotLeft').addEventListener('click', () => rotatePv(-90));
    $('btnPvRotRight').addEventListener('click', () => rotatePv(90));

    $('btnPvCropToggle').addEventListener('click', () => {
      if (!state.pv) return;
      state.pv.cropMode = !state.pv.cropMode;
      state.pv.crop = { x: 0.04, y: 0.04, w: 0.92, h: 0.92 };
      syncPvButtons();
      renderPvCanvas();
    });
    $('btnPvCancelCrop').addEventListener('click', () => {
      if (!state.pv) return;
      state.pv.cropMode = false;
      syncPvButtons();
      renderPvCanvas();
    });
    $('btnPvApplyCrop').addEventListener('click', () => {
      const pv = state.pv;
      if (!pv || !pv.workingCanvas) return;
      pushPvUndo();
      const src = pv.workingCanvas;
      const sx = Math.round(pv.crop.x * src.width);
      const sy = Math.round(pv.crop.y * src.height);
      const sw = Math.max(20, Math.min(src.width - sx, Math.round(pv.crop.w * src.width)));
      const sh = Math.max(20, Math.min(src.height - sy, Math.round(pv.crop.h * src.height)));
      const out = document.createElement('canvas');
      out.width = sw;
      out.height = sh;
      out.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
      pv.workingCanvas = out;
      pv.cropMode = false;
      pv.dirty = true;
      syncPvButtons();
      renderPvCanvas();
      showToast('Crop applied — click Save Image Edits or Save & Allow Print.');
    });

    $('btnPvAutoAdjust').addEventListener('click', () => {
      const pv = state.pv;
      if (!pv || !pv.workingCanvas) return;
      pushPvUndo();
      const rec = computeAutoAdjustLevels(pv.workingCanvas);
      pv.brightness = rec.brightness;
      pv.contrast = rec.contrast;
      pv.dirty = true;
      syncPvButtons();
      renderPvCanvas();
      showToast('Auto-Adjustment applied!');
    });

    $('btnPvUndo').addEventListener('click', () => {
      const pv = state.pv;
      if (!pv || !pv.undoStack.length) return;
      const prev = pv.undoStack.pop();
      pv.workingCanvas = prev.canvas;
      pv.brightness = prev.brightness;
      pv.contrast = prev.contrast;
      pv.scalePct = prev.scalePct;
      pv.dirty = prev.dirty;
      pv.cropMode = false;
      syncPvButtons();
      renderPvCanvas();
      showToast('Last preview edit undone');
    });

    $('btnPvReset').addEventListener('click', () => {
      const pv = state.pv;
      if (!pv || !pv.origCanvas) return;
      pushPvUndo();
      pv.workingCanvas = clonePvCanvas(pv.origCanvas);
      pv.brightness = 0;
      pv.contrast = 0;
      pv.scalePct = 100;
      pv.cropMode = false;
      pv.dirty = false;
      syncPvButtons();
      renderPvCanvas();
      showToast('Preview reset to original');
    });

    $('pvBrightness').addEventListener('input', e => {
      if (!state.pv) return;
      state.pv.brightness = parseInt(e.target.value, 10) || 0;
      state.pv.dirty = true;
      syncPvButtons();
      renderPvCanvas();
    });
    $('pvContrast').addEventListener('input', e => {
      if (!state.pv) return;
      state.pv.contrast = parseInt(e.target.value, 10) || 0;
      state.pv.dirty = true;
      syncPvButtons();
      renderPvCanvas();
    });
    $('pvScale').addEventListener('input', e => {
      if (!state.pv) return;
      state.pv.scalePct = parseInt(e.target.value, 10) || 100;
      state.pv.dirty = true;
      syncPvButtons();
      renderPvCanvas();
    });

    $('pvMarginMm').addEventListener('input', e => {
      if (!state.pv) return;
      state.pv.marginMm = parseInt(e.target.value, 10) || 0;
      syncPvButtons();
      renderPvCanvas();
    });
    document.querySelectorAll('[data-pv-margin]').forEach(ch => {
      ch.addEventListener('click', () => {
        if (!state.pv) return;
        state.pv.marginMm = parseInt(ch.dataset.pvMargin, 10) || 0;
        syncPvButtons();
        renderPvCanvas();
      });
    });

    $('pvPaperType').addEventListener('change', () => {
      if ($('pvPaperType').value !== 'plain') {
        $('pvQuality').value = 'high';
      }
    });

    $('btnPvSaveImage').addEventListener('click', async () => {
      const btn = $('btnPvSaveImage');
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        await savePvImageEdits();
        showToast('Edited document saved!');
      } catch (err) {
        showAdminError(err.message);
      } finally {
        btn.textContent = 'Save Image Edits';
        syncPvButtons();
      }
    });
    $('btnPvSaveSettings').addEventListener('click', () => savePvSettingsOnly().catch(e => showAdminError(e.message)));
    $('btnPvSaveAndPrint').addEventListener('click', savePvAndPrint);

    bindPvCropPointerEvents();
  }

  bindEvents();
  checkSession();
})();

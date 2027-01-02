'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFile } = require('child_process');
const firestore = require('./lib/firestore-sync');
const phonepe = require('./lib/phonepe');

// ---------------------------------------------------------------------------
// Configuration & Paths
// ---------------------------------------------------------------------------
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const PRINT_SCRIPT = path.join(ROOT_DIR, 'scripts', 'print-windows.ps1');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB per file
const MAX_PAGES_PER_JOB = 20;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 8;

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Security Helpers (Password hashing & sessions)
// ---------------------------------------------------------------------------
function hashPin(pin, existingSalt) {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPin(pin, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, originalHex] = stored.split(':');
  const testHex = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  const a = Buffer.from(originalHex, 'hex');
  const b = Buffer.from(testHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const sessions = new Map(); // token -> { expiresAt }
const loginAttempts = new Map(); // ip -> { count, resetAt }

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function isAdminAuthenticated(req, urlObj) {
  const cookies = parseCookies(req);
  let token = cookies.admin_session;
  const auth = req.headers.authorization || '';
  if (!token && auth.startsWith('Bearer ')) {
    token = auth.slice(7).trim();
  }
  if (!token && urlObj && urlObj.searchParams) {
    token = String(urlObj.searchParams.get('admin_token') || '').trim();
  }
  if (!token) return false;
  const sess = sessions.get(token);
  if (!sess) return false;
  if (Date.now() > sess.expiresAt) {
    sessions.delete(token);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// CORS Helper (for Netlify Frontend -> Render Backend cross-origin requests)
// ---------------------------------------------------------------------------
function getAllowedOrigins() {
  const list = new Set();
  const envOrigins = String(process.env.ALLOWED_ORIGINS || '').split(',');
  for (const raw of envOrigins) {
    const clean = raw.trim().replace(/\/+$/, '');
    if (clean) list.add(clean);
  }
  if (settings && settings.publicBaseUrl) {
    const pub = String(settings.publicBaseUrl).trim().replace(/\/+$/, '');
    if (pub) list.add(pub);
  }
  return list;
}

function applyCorsHeaders(req, res) {
  const origin = String(req.headers.origin || '').trim().replace(/\/+$/, '');
  if (!origin) return;
  const allowed = getAllowedOrigins();
  const isWildcard = allowed.has('*');
  const isLocalDev = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  if (isWildcard || allowed.has(origin) || isLocalDev) {
    res.setHeader('Access-Control-Allow-Origin', isWildcard && !origin ? '*' : origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Job-Token, X-Agent-Key, X-File-Name, X-Page-Count');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type');
    res.setHeader('Vary', 'Origin');
  }
}

function isAgentAuthenticated(req) {
  const provided = String(req.headers['x-agent-key'] || '').trim();
  if (!provided || !settings.agentKey) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(settings.agentKey);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------------------
// Network & Environment Helpers
// ---------------------------------------------------------------------------
function getLanIp() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(nets)) {
    for (const iface of nets[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        candidates.push(iface.address);
      }
    }
  }
  // Prefer typical LAN ranges
  const preferred = candidates.find(ip =>
    ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
  return preferred || candidates[0] || 'localhost';
}

function getDetectedBaseUrl(req) {
  if (settings.publicBaseUrl && settings.publicBaseUrl.trim()) {
    return settings.publicBaseUrl.trim().replace(/\/+$/, '');
  }
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '');
  }
  const hostHeader = req && req.headers && req.headers.host;
  if (hostHeader && !hostHeader.startsWith('localhost') && !hostHeader.startsWith('127.0.0.1')) {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return `${proto}://${hostHeader}`;
  }
  return `http://${getLanIp()}:${PORT}`;
}

function isWindows() {
  return process.platform === 'win32';
}

function defaultPrintMode() {
  if (process.env.PRINT_MODE) return process.env.PRINT_MODE;
  return isWindows() ? 'local_windows' : 'print_agent';
}

// ---------------------------------------------------------------------------
// Persistent Settings & Jobs Store
// ---------------------------------------------------------------------------
function getDefaultSettings() {
  const initialPin = process.env.INITIAL_ADMIN_PIN || '1234';
  return {
    shopName: 'QuickPrint Xerox & Digital',
    shopTagline: 'Scan • Upload • Crop • Pay • Auto Print',
    currencySymbol: '₹',
    publicBaseUrl: '',
    // Pricing
    rateBW: 5,
    rateColor: 10,
    ratePassportPerSet: 20, // Price for 6 passport-size photos on portrait A4
    ratePassportSet12: 30,  // Discounted price for 12 (6+6) passport-size photos (₹10 discount)
    billingUnit: 'per_page', // 'per_page' (pages * copies * rate) or 'per_copy' (copies * rate)
    defaultColorMode: 'bw', // 'bw' | 'color'
    defaultCopies: 1,
    maxCopies: 100,
    // Printers
    defaultPrinter: '',
    allowCustomerPrinterSelect: true,
    printers: [], // [{ name, label, supportsColor, enabled }]
    // Payment (UPI)
    upiId: '',
    upiPayeeName: 'QuickPrint Shop',
    testMode: true,
    requireUtrForUpi: false,
    // Print Control (Requirements 8 & 9)
    approvalControlEnabled: true, // Master ON/OFF toggle: true = wait for Admin Allow/Deny, false = auto-print immediately
    printMode: defaultPrintMode(), // 'local_windows' | 'print_agent' | 'demo_only'
    autoDeleteFilesHours: 24,
    // Security
    adminPinHash: hashPin(initialPin),
    agentKey: String(process.env.AGENT_KEY || '').trim() || crypto.randomBytes(18).toString('hex'),
    // Cloud Firestore Sync
    firebase: {
      enabled: process.env.FIREBASE_ENABLED !== 'false',
      projectId: process.env.FIREBASE_PROJECT_ID || 'msc-management-85448',
      apiKey: process.env.FIREBASE_API_KEY || '',
      databaseId: process.env.FIREBASE_DATABASE_ID || '(default)'
    },
    // PhonePe Business PG v2 (Automatic Online Verification + Auto-Print)
    phonepe: {
      enabled: process.env.PHONEPE_ENABLED === 'true',
      env: process.env.PHONEPE_ENV === 'production' ? 'production' : 'sandbox',
      clientId: process.env.PHONEPE_CLIENT_ID || '',
      clientSecret: process.env.PHONEPE_CLIENT_SECRET || '',
      clientVersion: process.env.PHONEPE_CLIENT_VERSION || '1',
      webhookUsername: process.env.PHONEPE_WEBHOOK_USERNAME || '',
      webhookPassword: process.env.PHONEPE_WEBHOOK_PASSWORD || ''
    },
    updatedAt: new Date().toISOString()
  };
}

function writeJsonAtomic(filePath, data) {
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function loadSettings() {
  const defaults = getDefaultSettings();
  if (!fs.existsSync(SETTINGS_FILE)) {
    writeJsonAtomic(SETTINGS_FILE, defaults);
    return defaults;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const merged = { ...defaults, ...raw };
    if (process.env.AGENT_KEY && String(process.env.AGENT_KEY).trim()) {
      merged.agentKey = String(process.env.AGENT_KEY).trim();
    }
    return merged;
  } catch (err) {
    console.error('Failed to read settings.json, restoring defaults:', err.message);
    writeJsonAtomic(SETTINGS_FILE, defaults);
    return defaults;
  }
}

function loadJobs() {
  if (!fs.existsSync(JOBS_FILE)) {
    writeJsonAtomic(JOBS_FILE, []);
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch (err) {
    console.error('Failed to read jobs.json, starting empty:', err.message);
    return [];
  }
}

let settings = loadSettings();
let jobs = loadJobs();
const fbDisabledByEnv = String(process.env.DISABLE_FIREBASE_SYNC || '').toLowerCase() === 'true';
firestore.configure(fbDisabledByEnv ? { enabled: false } : (settings.firebase || {}));
phonepe.configure(settings.phonepe || {});

function saveSettings() {
  settings.updatedAt = new Date().toISOString();
  writeJsonAtomic(SETTINGS_FILE, settings);
  firestore.saveSettings(settings).catch(() => {});
}

function saveJobs() {
  writeJsonAtomic(JOBS_FILE, jobs);
}

function syncJobToCloud(job) {
  if (job) {
    firestore.upsertJob(job).catch(() => {});
  }
}

function extractPhonePeUtr(payload) {
  try {
    const details = Array.isArray(payload && payload.paymentDetails) ? payload.paymentDetails : [];
    const first = details[0] || {};
    const rail = first.rail || {};
    return String(rail.utr || first.transactionId || payload.transactionId || payload.orderId || '').slice(0, 64);
  } catch (_) {
    return '';
  }
}

function finalizePhonePePaidJob(job, { orderId = '', utrRef = '' } = {}) {
  // Idempotent guard: webhook + return poll must never double-print the same job
  if (job.paymentStatus === 'paid') return;

  job.paymentStatus = 'paid';
  job.paymentMethod = 'phonepe';
  job.paidAt = new Date().toISOString();
  job.requiresApproval = Boolean(settings.approvalControlEnabled);
  if (orderId) job.phonepeOrderId = orderId;
  if (utrRef) job.utrRef = utrRef;

  if (settings.approvalControlEnabled) {
    job.status = 'awaiting_approval';
    job.printMessage = 'PhonePe payment verified! Waiting for Admin approval to print.';
    saveJobs();
    broadcastJob(job);
  } else {
    job.printMessage = 'PhonePe payment verified! Sending document to printer automatically...';
    saveJobs();
    broadcastJob(job);
    dispatchJobPrint(job);
  }
}

function nextJobNumber() {
  const maxNum = jobs.reduce((max, j) => {
    const m = String(j.jobNumber || '').match(/(\d+)$/);
    const n = m ? parseInt(m[1], 10) : 0;
    return n > max ? n : max;
  }, 1000);
  return `PRT-${maxNum + 1}`;
}

function calculateAmount(pageCount, copies, colorMode) {
  const rate = colorMode === 'color' ? Number(settings.rateColor) : Number(settings.rateBW);
  const safeCopies = Math.max(1, parseInt(copies, 10) || 1);
  const safePages = Math.max(1, parseInt(pageCount, 10) || 1);
  const billableUnits = settings.billingUnit === 'per_copy' ? safeCopies : safePages * safeCopies;
  const total = Math.round(billableUnits * rate * 100) / 100;
  return { rate, safeCopies, safePages, billableUnits, total };
}

const agentState = {
  lastSeenAt: null,
  lastSyncAt: null,
  printersCount: 0,
  host: ''
};

function isPlaceholderPrinter(name) {
  const n = String(name || '').trim();
  return !n || /^(default\s*printer|default\s*shop\s*printer|default)$/i.test(n);
}

function isVirtualPrinter(name) {
  return /^(Fax|OneNote|Microsoft XPS|Microsoft Print to PDF|Master PDF Editor|AnyDesk Printer)/i.test(String(name || '').trim());
}

function getAgentStatus() {
  const online = Boolean(agentState.lastSeenAt && (Date.now() - new Date(agentState.lastSeenAt).getTime()) < 20000);
  return {
    online,
    lastSeenAt: agentState.lastSeenAt,
    lastSyncAt: agentState.lastSyncAt,
    printersCount: agentState.printersCount,
    host: agentState.host
  };
}

function getEnabledPrinters() {
  const list = Array.isArray(settings.printers)
    ? settings.printers.filter(p => p && p.enabled !== false && !isPlaceholderPrinter(p.name))
    : [];
  if (list.length > 0) return list;
  return [{ name: 'Default Printer', label: 'Default Shop Printer', supportsColor: true, enabled: true }];
}

function resolveDefaultPrinterName() {
  const enabled = getEnabledPrinters();
  if (settings.defaultPrinter && !isPlaceholderPrinter(settings.defaultPrinter) && enabled.some(p => p.name === settings.defaultPrinter)) {
    return settings.defaultPrinter;
  }
  const physical = enabled.find(p => !isPlaceholderPrinter(p.name) && !isVirtualPrinter(p.name));
  if (physical) return physical.name;
  return enabled[0].name;
}

function publicSettings(req) {
  const enabledPrinters = getEnabledPrinters();
  return {
    shopName: settings.shopName,
    shopTagline: settings.shopTagline,
    currencySymbol: settings.currencySymbol,
    baseUrl: getDetectedBaseUrl(req),
    rateBW: Number(settings.rateBW),
    rateColor: Number(settings.rateColor),
    ratePassportPerSet: Number(settings.ratePassportPerSet ?? 20),
    ratePassportSet12: Number(settings.ratePassportSet12 ?? 30),
    billingUnit: settings.billingUnit,
    defaultColorMode: settings.defaultColorMode,
    defaultCopies: Number(settings.defaultCopies) || 1,
    maxCopies: Number(settings.maxCopies) || 100,
    defaultPrinter: resolveDefaultPrinterName(),
    allowCustomerPrinterSelect: Boolean(settings.allowCustomerPrinterSelect),
    printers: enabledPrinters.map(p => ({
      name: p.name,
      label: p.label || p.name,
      supportsColor: p.supportsColor !== false
    })),
    upiId: settings.upiId || '',
    upiPayeeName: settings.upiPayeeName || settings.shopName,
    testMode: Boolean(settings.testMode),
    requireUtrForUpi: Boolean(settings.requireUtrForUpi),
    phonepeEnabled: phonepe.isConfigured(),
    phonepeEnv: (settings.phonepe && settings.phonepe.env) || 'sandbox',
    approvalControlEnabled: Boolean(settings.approvalControlEnabled),
    printMode: settings.printMode
  };
}

function adminSettingsView(req) {
  const { adminPinHash, phonepe: ppRaw, ...safe } = settings;
  const pp = ppRaw || {};
  return {
    ...safe,
    firebase: {
      enabled: Boolean(settings.firebase && settings.firebase.enabled),
      projectId: (settings.firebase && settings.firebase.projectId) || '',
      apiKey: (settings.firebase && settings.firebase.apiKey) || '',
      databaseId: (settings.firebase && settings.firebase.databaseId) || '(default)'
    },
    firebaseStatus: firestore.getStatus(),
    phonepe: {
      enabled: Boolean(pp.enabled),
      env: pp.env === 'production' ? 'production' : 'sandbox',
      clientId: pp.clientId || '',
      clientVersion: pp.clientVersion || '1',
      hasClientSecret: Boolean(pp.clientSecret || process.env.PHONEPE_CLIENT_SECRET),
      webhookUsername: pp.webhookUsername || '',
      hasWebhookPassword: Boolean(pp.webhookPassword || process.env.PHONEPE_WEBHOOK_PASSWORD)
    },
    phonepeStatus: phonepe.getStatus(),
    agentStatus: getAgentStatus(),
    baseUrl: getDetectedBaseUrl(req),
    lanIp: getLanIp(),
    port: PORT,
    platform: process.platform,
    windowsAvailable: isWindows()
  };
}

function sanitizeJobForCustomer(job) {
  return {
    id: job.id,
    jobNumber: job.jobNumber,
    jobType: job.jobType || 'a4', // 'a4' | 'id_card' | 'passport'
    photoCount: Number(job.photoCount) || 0,
    passportSets: Number(job.passportSets) || 0,
    requiresPhotoPaper: Boolean(job.requiresPhotoPaper || job.jobType === 'passport'),
    paperType: job.paperType || ((job.requiresPhotoPaper || job.jobType === 'passport') ? 'photo_glossy' : 'plain'),
    printQuality: job.printQuality || ((job.requiresPhotoPaper || job.jobType === 'passport') ? 'high' : 'standard'),
    marginMm: (typeof job.marginMm === 'number' && job.marginMm >= 0) ? job.marginMm : null,
    exactA4: Boolean(job.exactA4 || job.jobType === 'passport' || job.jobType === 'id_card'),
    status: job.status,
    paymentStatus: job.paymentStatus,
    paymentMethod: job.paymentMethod,
    phonepeMerchantOrderId: job.phonepeMerchantOrderId || '',
    utrRef: job.utrRef || '',
    cashCode: job.cashCode || '',
    printer: job.printer,
    colorMode: job.colorMode,
    copies: job.copies,
    pageCount: job.pageCount,
    ratePerUnit: job.ratePerUnit,
    billingUnit: job.billingUnit,
    totalAmount: job.totalAmount,
    currencySymbol: job.currencySymbol,
    denyReason: job.denyReason || '',
    printMessage: job.printMessage || '',
    requiresApproval: job.requiresApproval,
    createdAt: job.createdAt,
    paidAt: job.paidAt || null,
    printedAt: job.printedAt || null,
    pages: (job.pages || []).map(p => ({
      id: p.id,
      name: p.name,
      type: p.type,
      pageCount: p.pageCount || 1,
      updatedAt: p.updatedAt || null,
      previewUrl: `/api/jobs/${job.id}/files/${p.id}?t=${encodeURIComponent(job.accessToken)}${p.updatedAt ? `&v=${encodeURIComponent(p.updatedAt)}` : ''}`
    }))
  };
}

function sanitizeJobForAdmin(job) {
  return {
    ...sanitizeJobForCustomer(job),
    customerNote: job.customerNote || '',
    approvedAt: job.approvedAt || null,
    deniedAt: job.deniedAt || null,
    printError: job.printError || '',
    attempts: job.attempts || 0,
    pages: (job.pages || []).map(p => ({
      id: p.id,
      name: p.name,
      type: p.type,
      mime: p.mime,
      size: p.size,
      pageCount: p.pageCount || 1,
      updatedAt: p.updatedAt || null,
      previewUrl: `/api/jobs/${job.id}/files/${p.id}?t=${encodeURIComponent(job.accessToken)}${p.updatedAt ? `&v=${encodeURIComponent(p.updatedAt)}` : ''}`
    }))
  };
}

// ---------------------------------------------------------------------------
// Server-Sent Events (SSE) for Real-Time Updates
// ---------------------------------------------------------------------------
const adminClients = new Set(); // res
const jobClients = new Map(); // jobId -> Set<res>

function sendSse(res, event, payload) {
  try {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch (_) {
    // Client disconnected
  }
}

function broadcastAdmin(event, payload) {
  for (const res of adminClients) {
    sendSse(res, event, payload);
  }
}

function broadcastJob(job) {
  syncJobToCloud(job);
  const safeCustomer = sanitizeJobForCustomer(job);
  const subs = jobClients.get(job.id);
  if (subs) {
    for (const res of subs) {
      sendSse(res, 'job_update', safeCustomer);
    }
  }
  broadcastAdmin('job_update', sanitizeJobForAdmin(job));
}

function broadcastSettings() {
  broadcastAdmin('settings_update', {
    approvalControlEnabled: settings.approvalControlEnabled,
    testMode: settings.testMode,
    rateBW: settings.rateBW,
    rateColor: settings.rateColor,
    ratePassportPerSet: Number(settings.ratePassportPerSet ?? 20),
    ratePassportSet12: Number(settings.ratePassportSet12 ?? 30),
    defaultPrinter: resolveDefaultPrinterName(),
    printers: settings.printers,
    agentStatus: getAgentStatus()
  });
}

// Heartbeat so proxies don't close SSE connections
setInterval(() => {
  for (const res of adminClients) {
    try { res.write(': ping\n\n'); } catch (_) {}
  }
  for (const subs of jobClients.values()) {
    for (const res of subs) {
      try { res.write(': ping\n\n'); } catch (_) {}
    }
  }
}, 25000).unref();

// ---------------------------------------------------------------------------
// Windows Local Printer Bridge
// ---------------------------------------------------------------------------
function runPowerShellJson(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PRINT_SCRIPT, ...args],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        const text = String(stdout || '').trim();
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch (_) {
          // Not JSON
        }
        if (error) {
          return reject(new Error((parsed && parsed.error) || stderr.trim() || error.message));
        }
        resolve(parsed || { ok: true, raw: text });
      }
    );
  });
}

async function discoverWindowsPrinters() {
  if (!isWindows() || !fs.existsSync(PRINT_SCRIPT)) {
    return { supported: false, printers: [] };
  }
  const result = await runPowerShellJson(['-Action', 'list'], 60000);
  const printers = Array.isArray(result.printers) ? result.printers : [];
  return { supported: true, printers };
}

function syncPrintersFromDiscovery(discovered) {
  if (!discovered || !discovered.length) return;
  const existingMap = new Map(
    (settings.printers || [])
      .filter(p => p && !isPlaceholderPrinter(p.name))
      .map(p => [p.name, p])
  );
  const merged = [];
  for (const p of discovered) {
    if (!p || isPlaceholderPrinter(p.name)) continue;
    if (existingMap.has(p.name)) {
      merged.push(existingMap.get(p.name));
      existingMap.delete(p.name);
    } else {
      merged.push({
        name: p.name,
        label: p.name,
        supportsColor: p.supportsColor !== false,
        enabled: true
      });
    }
  }
  for (const remaining of existingMap.values()) {
    merged.push(remaining);
  }
  settings.printers = merged;
  const enabledMerged = merged.filter(p => p.enabled !== false && !isPlaceholderPrinter(p.name));
  if (
    !settings.defaultPrinter ||
    isPlaceholderPrinter(settings.defaultPrinter) ||
    !enabledMerged.some(p => p.name === settings.defaultPrinter)
  ) {
    const defaultPhysical = discovered.find(p => p && p.isDefault && !isVirtualPrinter(p.name) && enabledMerged.some(e => e.name === p.name));
    const firstPhysical = enabledMerged.find(p => !isVirtualPrinter(p.name));
    const anyDefault = discovered.find(p => p && p.isDefault && enabledMerged.some(e => e.name === p.name));
    const preferred = defaultPhysical || firstPhysical || anyDefault || enabledMerged[0];
    if (preferred) settings.defaultPrinter = preferred.name;
  }
  saveSettings();

  // Repair active/queued/failed jobs that still hold the fake "Default Printer" placeholder
  const resolvedDefault = resolveDefaultPrinterName();
  if (!isPlaceholderPrinter(resolvedDefault)) {
    let jobsChanged = false;
    for (const j of jobs) {
      if (isPlaceholderPrinter(j.printer) && !['printed', 'cancelled', 'denied'].includes(j.status)) {
        j.printer = resolvedDefault;
        jobsChanged = true;
        broadcastJob(j);
      }
    }
    if (jobsChanged) saveJobs();
  }
  broadcastSettings();
}

async function dispatchJobPrint(job) {
  const resolvedDefault = resolveDefaultPrinterName();
  if (isPlaceholderPrinter(job.printer) && !isPlaceholderPrinter(resolvedDefault)) {
    job.printer = resolvedDefault;
  }
  job.attempts = (job.attempts || 0) + 1;
  job.status = 'printing';
  job.printError = '';
  job.printMessage = 'Sending document to printer...';
  saveJobs();
  broadcastJob(job);

  // Mode 1: Demo only
  if (settings.printMode === 'demo_only') {
    setTimeout(() => {
      job.status = 'printed';
      job.printedAt = new Date().toISOString();
      job.printMessage = `Demo print completed on "${job.printer}" (${job.copies} copies, ${job.colorMode === 'color' ? 'Color' : 'B&W'}).`;
      saveJobs();
      broadcastJob(job);
    }, 1200);
    return;
  }

  // Mode 2: Cloud / Print Agent (queue for external print-agent.js running on shop PC)
  if (settings.printMode === 'print_agent' || !isWindows()) {
    job.status = 'queued_for_agent';
    job.printMessage = 'Queued for Shop Print Agent. Printing will start automatically.';
    saveJobs();
    broadcastJob(job);
    return;
  }

  // Mode 3: Direct local Windows printing
  try {
    const errors = [];
    for (const page of job.pages) {
      const filePath = path.join(UPLOADS_DIR, page.storedName);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Uploaded file missing: ${page.name}`);
      }
      const psArgs = [
        '-Action', 'print',
        '-FilePath', filePath,
        '-PrinterName', job.printer,
        '-Copies', String(job.copies),
        '-ColorMode', job.colorMode === 'color' ? 'color' : 'bw'
      ];
      if (job.exactA4 || job.jobType === 'passport' || job.jobType === 'id_card') {
        psArgs.push('-ExactA4');
      }
      if (job.paperType) {
        psArgs.push('-PaperType', String(job.paperType));
      }
      if (job.printQuality) {
        psArgs.push('-PrintQuality', String(job.printQuality));
      }
      if (typeof job.marginMm === 'number' && job.marginMm >= 0) {
        psArgs.push('-MarginMm', String(job.marginMm));
      }
      if (page.type === 'pdf') {
        psArgs.push('-FirstPageOnly');
      }
      const res = await runPowerShellJson(psArgs, 60000);
      if (!res || !res.ok) {
        errors.push((res && res.error) || `Failed to print ${page.name}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(errors.join('; '));
    }
    const paperLabel = job.paperType && job.paperType !== 'plain' ? `, ${job.paperType.replace(/_/g, ' ')}` : '';
    job.status = 'printed';
    job.printedAt = new Date().toISOString();
    job.printMessage = `Printed successfully on "${job.printer}" (${job.copies} ${job.copies === 1 ? 'copy' : 'copies'}, ${job.colorMode === 'color' ? 'Color' : 'B&W'}${paperLabel}).`;
  } catch (err) {
    job.status = 'print_failed';
    job.printError = err.message;
    job.printMessage = `Print failed: ${err.message}`;
  }
  saveJobs();
  broadcastJob(job);
}

// ---------------------------------------------------------------------------
// Automatic Cleanup of Old Uploaded Files
// ---------------------------------------------------------------------------
function cleanupOldFiles() {
  const hours = Number(settings.autoDeleteFilesHours) || 24;
  if (hours <= 0) return;
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  let changed = false;
  for (const job of jobs) {
    if (!['printed', 'denied', 'cancelled'].includes(job.status)) continue;
    const t = new Date(job.printedAt || job.deniedAt || job.createdAt).getTime();
    if (t < cutoff && !job.filesCleaned) {
      for (const page of job.pages || []) {
        const fp = path.join(UPLOADS_DIR, page.storedName);
        if (fs.existsSync(fp)) {
          try { fs.unlinkSync(fp); } catch (_) {}
        }
      }
      job.filesCleaned = true;
      changed = true;
    }
  }
  if (changed) saveJobs();
}
setInterval(cleanupOldFiles, 60 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

function readRawBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limitBytes) {
        req.destroy();
        reject(new Error(`Payload too large (max ${Math.round(limitBytes / 1024 / 1024)} MB)`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, limitBytes = 2 * 1024 * 1024) {
  const buf = await readRawBody(req, limitBytes);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (_) {
    throw new Error('Invalid JSON request body');
  }
}

function serveStaticFile(res, filePath) {
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(PUBLIC_DIR))) {
    return sendError(res, 403, 'Forbidden');
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return sendError(res, 404, 'Not found');
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ['.html', '.js', '.css'].includes(ext) ? 'no-store' : 'public, max-age=300'
  });
  fs.createReadStream(resolved).pipe(res);
}

function safeExtFromMime(mime, filename) {
  const map = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'application/pdf': '.pdf'
  };
  if (map[mime]) return map[mime];
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.pdf'].includes(ext)) return ext;
  return '';
}

function cleanDisplayName(name) {
  return String(name || 'document')
    .replace(/[\r\n\t\\/:"*?<>|]+/g, '_')
    .slice(0, 80);
}

function buildContentDisposition(name) {
  const cleaned = cleanDisplayName(name);
  const ascii = cleaned
    .replace(/[^\x20-\x7E]+/g, '_')
    .replace(/["\\;]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'document';
  const encoded = encodeURIComponent(cleaned).replace(/['()]/g, escape).replace(/\*/g, '%2A');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function getJobStats() {
  const todayStr = new Date().toISOString().slice(0, 10);
  let totalToday = 0;
  let printedToday = 0;
  let pendingApproval = 0;
  let revenueToday = 0;
  for (const j of jobs) {
    if (['awaiting_approval', 'awaiting_payment_verify'].includes(j.status)) {
      pendingApproval++;
    }
    if (String(j.createdAt || '').startsWith(todayStr)) {
      totalToday++;
      if (j.status === 'printed' || j.status === 'printing' || j.status === 'queued_for_agent') {
        printedToday += j.status === 'printed' ? 1 : 0;
        revenueToday += Number(j.totalAmount) || 0;
      }
    }
  }
  return {
    totalJobs: jobs.length,
    totalToday,
    printedToday,
    pendingApproval,
    revenueToday: Math.round(revenueToday * 100) / 100
  };
}

// ---------------------------------------------------------------------------
// API Route Handler
// ---------------------------------------------------------------------------
async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method;

  // --- Public Config ---
  if (method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, { ok: true, config: publicSettings(req) });
  }

  // --- Health check ---
  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, uptime: process.uptime(), printMode: settings.printMode, phonepeConfigured: phonepe.isConfigured() });
  }

  // --- PhonePe PG v2 Webhook (Public, verified via SHA256(username:password)) ---
  if (method === 'POST' && pathname === '/api/payments/phonepe/webhook') {
    const verification = phonepe.verifyWebhookAuth(req.headers.authorization || '');
    if (!verification.configured) {
      return sendError(res, 503, 'PhonePe webhook credentials not configured on server');
    }
    if (!verification.valid) {
      return sendError(res, 401, 'Invalid PhonePe webhook authorization header');
    }
    const body = await readJsonBody(req);
    const event = String(body.event || '');
    const payload = body.payload || {};
    const merchantOrderId = String(payload.merchantOrderId || '').trim();
    const state = String(payload.state || '').toUpperCase();

    if (merchantOrderId) {
      const job = jobs.find(j => j.phonepeMerchantOrderId === merchantOrderId);
      if (job) {
        if (state === 'COMPLETED' || event === 'checkout.order.completed') {
          const expectedPaisa = Math.round(Number(job.totalAmount) * 100);
          const paidPaisa = Number(payload.amount || expectedPaisa);
          if (paidPaisa >= expectedPaisa) {
            const utr = extractPhonePeUtr(payload);
            finalizePhonePePaidJob(job, {
              orderId: payload.orderId || job.phonepeOrderId || '',
              utrRef: utr
            });
          } else {
            job.printMessage = `Payment amount mismatch (expected ₹${job.totalAmount}). Contact counter.`;
            saveJobs();
            broadcastJob(job);
          }
        } else if (state === 'FAILED' || event === 'checkout.order.failed') {
          if (job.paymentStatus !== 'paid') {
            job.paymentStatus = 'failed';
            job.printMessage = 'PhonePe payment failed or was cancelled. Please try again.';
            saveJobs();
            broadcastJob(job);
          }
        }
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  // --- Create a draft print job ---
  if (method === 'POST' && pathname === '/api/jobs') {
    const id = crypto.randomBytes(12).toString('hex');
    const jobNumber = nextJobNumber();
    const accessToken = crypto.randomBytes(16).toString('hex');
    const job = {
      id,
      jobNumber,
      accessToken,
      jobType: 'a4', // 'a4' | 'id_card' | 'passport'
      photoCount: 0,
      passportSets: 0,
      requiresPhotoPaper: false,
      exactA4: false,
      status: 'draft', // draft | awaiting_payment | awaiting_payment_verify | awaiting_approval | queued_for_agent | printing | printed | print_failed | denied | cancelled
      paymentStatus: 'unpaid', // unpaid | pending_verification | paid
      paymentMethod: '',
      utrRef: '',
      printer: resolveDefaultPrinterName(),
      colorMode: settings.defaultColorMode === 'color' ? 'color' : 'bw',
      copies: Number(settings.defaultCopies) || 1,
      pageCount: 0,
      ratePerUnit: settings.defaultColorMode === 'color' ? Number(settings.rateColor) : Number(settings.rateBW),
      billingUnit: settings.billingUnit,
      totalAmount: 0,
      currencySymbol: settings.currencySymbol,
      requiresApproval: Boolean(settings.approvalControlEnabled),
      pages: [],
      createdAt: new Date().toISOString()
    };
    jobs.unshift(job);
    if (jobs.length > 500) jobs = jobs.slice(0, 500);
    saveJobs();
    return sendJson(res, 201, {
      ok: true,
      job: sanitizeJobForCustomer(job),
      accessToken
    });
  }

  // Match /api/jobs/:id/...
  const jobMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)(?:\/(.*))?$/);
  if (jobMatch) {
    const jobId = jobMatch[1];
    const sub = jobMatch[2] || '';
    const job = jobs.find(j => j.id === jobId);
    if (!job) return sendError(res, 404, 'Print job not found');

    const tokenParam = String(urlObj.searchParams.get('t') || req.headers['x-job-token'] || '');
    const isAdmin = isAdminAuthenticated(req, urlObj);
    const isAgent = isAgentAuthenticated(req);
    const isOwner = Boolean(tokenParam && tokenParam === job.accessToken);
    if (!isAdmin && !isAgent && !isOwner) {
      return sendError(res, 403, 'Unauthorized access to this job');
    }

    // GET /api/jobs/:id
    if (method === 'GET' && sub === '') {
      return sendJson(res, 200, {
        ok: true,
        job: isAdmin ? sanitizeJobForAdmin(job) : sanitizeJobForCustomer(job)
      });
    }

    // GET /api/jobs/:id/events (SSE for customer live status)
    if (method === 'GET' && sub === 'events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      if (!jobClients.has(job.id)) jobClients.set(job.id, new Set());
      jobClients.get(job.id).add(res);
      sendSse(res, 'job_update', sanitizeJobForCustomer(job));
      req.on('close', () => {
        const set = jobClients.get(job.id);
        if (set) {
          set.delete(res);
          if (set.size === 0) jobClients.delete(job.id);
        }
      });
      return;
    }

    // POST /api/jobs/:id/files (raw binary upload — no multipart parser needed!)
    if (method === 'POST' && sub === 'files') {
      if (job.status !== 'draft' && job.status !== 'awaiting_payment') {
        return sendError(res, 400, 'Cannot modify files after payment');
      }
      if (job.pages.length >= MAX_PAGES_PER_JOB) {
        return sendError(res, 400, `Maximum ${MAX_PAGES_PER_JOB} files per job`);
      }
      const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const origName = cleanDisplayName(decodeURIComponent(String(req.headers['x-file-name'] || 'document')));
      const declaredPages = Math.max(1, Math.min(200, parseInt(req.headers['x-page-count'] || '1', 10) || 1));
      const ext = safeExtFromMime(mime, origName);
      if (!ext) {
        return sendError(res, 400, 'Unsupported file type. Allowed: JPG, PNG, WebP, PDF');
      }
      const buf = await readRawBody(req, MAX_UPLOAD_BYTES);
      if (!buf.length) return sendError(res, 400, 'Empty file');

      const pageId = crypto.randomBytes(8).toString('hex');
      const storedName = `${job.id}_${pageId}${ext}`;
      fs.writeFileSync(path.join(UPLOADS_DIR, storedName), buf);

      job.pages.push({
        id: pageId,
        name: origName,
        storedName,
        type: ext === '.pdf' ? 'pdf' : 'image',
        mime: ext === '.pdf' ? 'application/pdf' : (mime || 'image/jpeg'),
        size: buf.length,
        pageCount: 1 // Multi-page PDFs strictly print & bill Page 1 only
      });
      job.pageCount = job.pages.reduce((sum, p) => sum + (p.pageCount || 1), 0);
      const calc = calculateAmount(job.pageCount, job.copies, job.colorMode);
      job.ratePerUnit = calc.rate;
      job.totalAmount = calc.total;
      saveJobs();
      return sendJson(res, 201, { ok: true, job: sanitizeJobForCustomer(job) });
    }

    // PUT /api/jobs/:id/files/:fileId (replace file after crop/rotate)
    const fileMatch = sub.match(/^files\/([a-f0-9]+)$/);
    if (fileMatch) {
      const fileId = fileMatch[1];
      const pageIdx = job.pages.findIndex(p => p.id === fileId);
      if (pageIdx === -1) return sendError(res, 404, 'File not found');
      const page = job.pages[pageIdx];

      if (method === 'GET') {
        const filePath = path.join(UPLOADS_DIR, page.storedName);
        if (!fs.existsSync(filePath)) return sendError(res, 404, 'File no longer available');
        res.writeHead(200, {
          'Content-Type': page.mime || 'application/octet-stream',
          'Cache-Control': 'private, max-age=300',
          'Content-Disposition': buildContentDisposition(page.name)
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      if (method === 'DELETE') {
        if (job.status !== 'draft' && job.status !== 'awaiting_payment') {
          return sendError(res, 400, 'Cannot remove files after payment');
        }
        const fp = path.join(UPLOADS_DIR, page.storedName);
        if (fs.existsSync(fp)) {
          try { fs.unlinkSync(fp); } catch (_) {}
        }
        job.pages.splice(pageIdx, 1);
        job.pageCount = job.pages.reduce((sum, p) => sum + (p.pageCount || 1), 0);
        const calc = calculateAmount(job.pageCount, job.copies, job.colorMode);
        job.ratePerUnit = calc.rate;
        job.totalAmount = calc.total;
        saveJobs();
        return sendJson(res, 200, { ok: true, job: sanitizeJobForCustomer(job) });
      }

      if (method === 'PUT') {
        if (!isAdmin && job.status !== 'draft' && job.status !== 'awaiting_payment') {
          return sendError(res, 400, 'Cannot edit files after payment');
        }
        const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const ext = safeExtFromMime(mime, page.name);
        if (!ext || ext === '.pdf') {
          return sendError(res, 400, 'Only cropped/rotated image updates are accepted here');
        }
        const buf = await readRawBody(req, MAX_UPLOAD_BYTES);
        if (!buf.length) return sendError(res, 400, 'Empty file');
        const oldPath = path.join(UPLOADS_DIR, page.storedName);
        const newStored = `${job.id}_${page.id}_${Date.now()}${ext}`;
        fs.writeFileSync(path.join(UPLOADS_DIR, newStored), buf);
        if (fs.existsSync(oldPath)) {
          try { fs.unlinkSync(oldPath); } catch (_) {}
        }
        page.storedName = newStored;
        page.mime = mime || 'image/jpeg';
        page.size = buf.length;
        page.updatedAt = String(Date.now());
        saveJobs();
        broadcastJob(job);
        return sendJson(res, 200, { ok: true, job: isAdmin ? sanitizeJobForAdmin(job) : sanitizeJobForCustomer(job) });
      }
    }

    // PATCH /api/jobs/:id/files/:fileId/pages (update PDF page count)
    const filePagesMatch = sub.match(/^files\/([a-f0-9]+)\/pages$/);
    if (method === 'PATCH' && filePagesMatch) {
      if (job.status !== 'draft' && job.status !== 'awaiting_payment') {
        return sendError(res, 400, 'Cannot edit page count after payment');
      }
      const page = job.pages.find(p => p.id === filePagesMatch[1]);
      if (!page) return sendError(res, 404, 'File not found');
      const body = await readJsonBody(req);
      page.pageCount = page.type === 'pdf'
        ? 1
        : Math.max(1, Math.min(200, parseInt(body.pageCount, 10) || 1));
      job.pageCount = job.pages.reduce((sum, p) => sum + (p.pageCount || 1), 0);
      const calc = calculateAmount(job.pageCount, job.copies, job.colorMode);
      job.ratePerUnit = calc.rate;
      job.totalAmount = calc.total;
      saveJobs();
      return sendJson(res, 200, { ok: true, job: sanitizeJobForCustomer(job) });
    }

    // PATCH /api/jobs/:id/settings (printer, colorMode, copies)
    if (method === 'PATCH' && sub === 'settings') {
      if (job.status !== 'draft' && job.status !== 'awaiting_payment') {
        return sendError(res, 400, 'Cannot change print settings after payment');
      }
      if (!job.pages.length) {
        return sendError(res, 400, 'Please upload at least one document first');
      }
      const body = await readJsonBody(req);
      const enabledPrinters = getEnabledPrinters();

      const allowedTypes = ['a4', 'id_card', 'passport'];
      const jobType = allowedTypes.includes(body.jobType) ? body.jobType : (job.jobType || 'a4');
      job.jobType = jobType;
      job.requiresPhotoPaper = jobType === 'passport';
      job.paperType = jobType === 'passport' ? 'photo_glossy' : 'plain';
      job.printQuality = jobType === 'passport' ? 'high' : 'standard';
      job.exactA4 = jobType === 'passport' || jobType === 'id_card';

      if (settings.allowCustomerPrinterSelect && body.printer) {
        const match = enabledPrinters.find(p => p.name === body.printer);
        if (!match) return sendError(res, 400, 'Selected printer is not available');
        job.printer = match.name;
      } else {
        job.printer = resolveDefaultPrinterName();
      }

      const selectedPrinterObj = enabledPrinters.find(p => p.name === job.printer);
      let colorMode = jobType === 'passport' ? 'color' : (body.colorMode === 'color' ? 'color' : 'bw');
      if (colorMode === 'color' && selectedPrinterObj && selectedPrinterObj.supportsColor === false) {
        return sendError(res, 400, 'Selected printer only supports Black & White printing');
      }

      const maxCopies = Number(settings.maxCopies) || 100;
      const copies = Math.max(1, Math.min(maxCopies, parseInt(body.copies, 10) || 1));
      job.colorMode = colorMode;
      job.copies = copies;
      job.pageCount = job.pages.reduce((sum, p) => sum + (p.pageCount || 1), 0);

      if (jobType === 'passport') {
        // Maximum 2 sets (6 + 6 = 12 photos) on Portrait A4
        const sets = Math.max(1, Math.min(2, parseInt(body.passportSets, 10) || 1));
        const rate6 = Number(settings.ratePassportPerSet ?? 20);
        const rate12 = Number(settings.ratePassportSet12 ?? 30);
        const sheetPrice = sets >= 2 ? rate12 : rate6;
        job.passportSets = sets;
        job.photoCount = sets * 6;
        job.ratePerUnit = sheetPrice;
        job.billingUnit = sets >= 2 ? 'per_set_12' : 'per_set_6';
        job.totalAmount = Math.round(sheetPrice * copies * 100) / 100;
      } else {
        job.passportSets = 0;
        job.photoCount = 0;
        const calc = calculateAmount(job.pageCount, job.copies, job.colorMode);
        job.ratePerUnit = calc.rate;
        job.billingUnit = settings.billingUnit;
        job.totalAmount = calc.total;
      }

      job.currencySymbol = settings.currencySymbol;
      job.customerNote = String(body.customerNote || '').slice(0, 200);
      job.status = 'awaiting_payment';
      job.requiresApproval = Boolean(settings.approvalControlEnabled);
      saveJobs();
      return sendJson(res, 200, { ok: true, job: sanitizeJobForCustomer(job) });
    }

    // POST /api/jobs/:id/phonepe/create (Create PhonePe PG v2 checkout order)
    if (method === 'POST' && sub === 'phonepe/create') {
      if (!phonepe.isConfigured()) {
        return sendError(res, 400, 'PhonePe Business Payment Gateway is not enabled yet.');
      }
      if (job.status !== 'awaiting_payment') {
        return sendError(res, 400, `Job cannot be paid in status: ${job.status}`);
      }
      if (!job.pages.length) {
        return sendError(res, 400, 'No documents attached to this job');
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const originBase = String(body.returnBaseUrl || '').trim().replace(/\/+$/, '');
      const safeBase = /^https?:\/\//i.test(originBase) ? originBase : getDetectedBaseUrl(req);
      const merchantOrderId = `${job.jobNumber.replace(/[^A-Za-z0-9]/g, '')}_${crypto.randomBytes(4).toString('hex')}`.slice(0, 38);
      const redirectUrl = `${safeBase}/?jobId=${encodeURIComponent(job.id)}&t=${encodeURIComponent(job.accessToken)}&pp=1`;

      const order = await phonepe.createPayment({
        merchantOrderId,
        amountRupees: job.totalAmount,
        redirectUrl,
        expireAfterSeconds: 900,
        metaInfo: {
          udf1: job.jobNumber,
          udf2: job.id
        }
      });

      job.paymentMethod = 'phonepe';
      job.paymentStatus = 'pending_phonepe';
      job.phonepeMerchantOrderId = merchantOrderId;
      job.phonepeOrderId = order.orderId || '';
      job.printMessage = 'Waiting for PhonePe payment completion...';
      saveJobs();
      broadcastJob(job);

      return sendJson(res, 200, {
        ok: true,
        merchantOrderId,
        orderId: order.orderId,
        redirectUrl: order.redirectUrl,
        expireAt: order.expireAt
      });
    }

    // POST /api/jobs/:id/phonepe/verify (Server-side status check & auto-print)
    if (method === 'POST' && sub === 'phonepe/verify') {
      if (!job.phonepeMerchantOrderId) {
        return sendError(res, 400, 'No PhonePe payment order found for this job');
      }
      if (job.paymentStatus === 'paid') {
        return sendJson(res, 200, { ok: true, state: 'COMPLETED', job: sanitizeJobForCustomer(job) });
      }
      const statusData = await phonepe.getOrderStatus(job.phonepeMerchantOrderId, true);
      const state = String(statusData.state || '').toUpperCase();
      if (state === 'COMPLETED') {
        const expectedPaisa = Math.round(Number(job.totalAmount) * 100);
        const paidPaisa = Number(statusData.amount || expectedPaisa);
        if (paidPaisa < expectedPaisa) {
          return sendError(res, 400, 'Paid amount is less than the print total.');
        }
        finalizePhonePePaidJob(job, {
          orderId: statusData.orderId || job.phonepeOrderId || '',
          utrRef: extractPhonePeUtr(statusData)
        });
      } else if (state === 'FAILED') {
        job.paymentStatus = 'failed';
        job.printMessage = 'PhonePe payment failed or expired. Please try again.';
        saveJobs();
        broadcastJob(job);
      }
      return sendJson(res, 200, { ok: true, state, job: sanitizeJobForCustomer(job) });
    }

    // POST /api/jobs/:id/pay (Test Mode instant pay, Approved-Pay-Now auto-print, Cash, OR UPI QR)
    if (method === 'POST' && sub === 'pay') {
      if (job.status !== 'awaiting_payment' && job.status !== 'approved_pay_now') {
        return sendError(res, 400, `Job cannot be paid in status: ${job.status}`);
      }
      if (!job.pages.length) {
        return sendError(res, 400, 'No documents attached to this job');
      }
      const body = await readJsonBody(req);
      const rawMethod = String(body.method || 'upi').toLowerCase();
      const methodType = rawMethod === 'test' ? 'test' : (rawMethod === 'cash' ? 'cash' : 'upi');

      if (methodType === 'test' && !settings.testMode) {
        return sendError(res, 403, 'Test mode payments are currently disabled by admin');
      }

      const utrRef = String(body.utrRef || '').trim().slice(0, 64);
      const isCashRef = methodType === 'cash' || (methodType === 'upi' && /^(cash|کیس|کیش)$/i.test(utrRef));

      if (methodType === 'upi' && settings.requireUtrForUpi && !isCashRef && job.status !== 'approved_pay_now' && utrRef.length < 6) {
        return sendError(res, 400, 'Please enter a valid UPI UTR number or choose Cash Payment');
      }

      // If Admin already approved this document specifically for payment -> payment confirmation triggers AUTO-PRINT immediately!
      if (job.status === 'approved_pay_now' && methodType === 'upi' && !isCashRef) {
        job.paymentMethod = 'upi';
        job.paymentStatus = 'paid';
        job.utrRef = utrRef;
        job.paidAt = new Date().toISOString();
        job.printMessage = 'Approved & payment confirmed! Printing automatically...';
        saveJobs();
        broadcastJob(job);
        await dispatchJobPrint(job);
        return sendJson(res, 200, { ok: true, job: sanitizeJobForCustomer(job) });
      }

      // Generate a unique 4-digit counter verification code for secure Cash orders
      const cashCode = isCashRef ? String(crypto.randomInt(1000, 10000)) : '';
      job.paymentMethod = isCashRef ? 'cash' : methodType;
      job.utrRef = isCashRef ? `CASH-${cashCode}` : utrRef;
      job.cashCode = cashCode;
      job.paidAt = new Date().toISOString();
      job.requiresApproval = Boolean(settings.approvalControlEnabled);

      if (methodType === 'test') {
        job.paymentStatus = 'paid';
        if (settings.approvalControlEnabled) {
          job.status = 'awaiting_approval';
          job.printMessage = 'Payment confirmed (Test Mode). Waiting for Admin approval to print.';
          saveJobs();
          broadcastJob(job);
        } else {
          saveJobs();
          broadcastJob(job);
          // Auto-print immediately!
          dispatchJobPrint(job);
        }
      } else if (isCashRef) {
        // Secured Cash payment flow — requires showing Cash Code at counter + Admin Allow & Print
        job.paymentStatus = 'pending_verification';
        job.status = 'awaiting_approval';
        job.printMessage = `Cash Order! Show Code CASH-${cashCode} and pay at the counter. Printing starts only after Admin approves.`;
        saveJobs();
        broadcastJob(job);
      } else {
        // Real UPI QR flow — always waits for Admin verification & approval
        job.paymentStatus = 'pending_verification';
        if (settings.approvalControlEnabled) {
          job.status = 'awaiting_approval';
          job.printMessage = 'UPI payment submitted. Waiting for Admin verification & print approval.';
        } else {
          job.status = 'awaiting_payment_verify';
          job.printMessage = 'UPI payment submitted. Waiting for quick shop confirmation before printing.';
        }
        saveJobs();
        broadcastJob(job);
      }

      return sendJson(res, 200, { ok: true, job: sanitizeJobForCustomer(job) });
    }

    // --- Admin-only Job Actions ---
    const applyAdminJobOverrides = body => {
      if (!body || typeof body !== 'object') return;
      const allowedPapers = ['plain', 'photo_glossy', 'photo_matte', 'photo_heavy'];
      if (allowedPapers.includes(body.paperType)) {
        job.paperType = body.paperType;
        job.requiresPhotoPaper = body.paperType !== 'plain' || job.jobType === 'passport';
        if (body.paperType !== 'plain' && !body.printQuality) {
          job.printQuality = 'high';
        }
      }
      if (body.printQuality === 'high' || body.printQuality === 'standard') {
        job.printQuality = body.printQuality;
      }
      if (typeof body.printer === 'string' && body.printer.trim() && !isPlaceholderPrinter(body.printer)) {
        job.printer = body.printer.trim().slice(0, 120);
      }
      if (body.colorMode === 'bw' || body.colorMode === 'color') {
        job.colorMode = body.colorMode;
      }
      if (body.copies !== undefined) {
        const c = parseInt(body.copies, 10);
        if (Number.isFinite(c) && c >= 1) job.copies = Math.min(500, c);
      }
      if (body.marginMm !== undefined) {
        if (body.marginMm === null || body.marginMm === '') {
          job.marginMm = null;
        } else {
          const m = Number(body.marginMm);
          if (Number.isFinite(m) && m >= 0 && m <= 40) job.marginMm = m;
        }
      }
    };

    if (sub === 'admin-update' && method === 'PATCH') {
      if (!isAdmin) return sendError(res, 401, 'Admin login required');
      const body = await readJsonBody(req).catch(() => ({}));
      applyAdminJobOverrides(body);
      saveJobs();
      broadcastJob(job);
      return sendJson(res, 200, { ok: true, job: sanitizeJobForAdmin(job) });
    }

    if (sub === 'approve-for-payment' && method === 'POST') {
      if (!isAdmin) return sendError(res, 401, 'Admin login required');
      if (!['awaiting_approval', 'awaiting_payment_verify', 'awaiting_payment', 'denied'].includes(job.status)) {
        return sendError(res, 400, `Cannot unlock payment in status: ${job.status}`);
      }
      const body = await readJsonBody(req).catch(() => ({}));
      applyAdminJobOverrides(body);
      job.status = 'approved_pay_now';
      job.paymentStatus = 'awaiting_payment';
      job.approvedAt = new Date().toISOString();
      job.denyReason = '';
      job.printMessage = 'Approved by shop! Please open your UPI app, scan/pay, then tap "I Have Paid" to auto-print.';
      saveJobs();
      broadcastJob(job);
      return sendJson(res, 200, { ok: true, job: sanitizeJobForAdmin(job) });
    }

    if (sub === 'approve' && method === 'POST') {
      if (!isAdmin) return sendError(res, 401, 'Admin login required');
      if (!['awaiting_approval', 'awaiting_payment_verify', 'approved_pay_now', 'print_failed', 'denied'].includes(job.status)) {
        return sendError(res, 400, `Cannot approve job in status: ${job.status}`);
      }
      const body = await readJsonBody(req).catch(() => ({}));
      applyAdminJobOverrides(body);
      job.paymentStatus = 'paid';
      job.approvedAt = new Date().toISOString();
      job.denyReason = '';
      saveJobs();
      broadcastJob(job);
      await dispatchJobPrint(job);
      return sendJson(res, 200, { ok: true, job: sanitizeJobForAdmin(job) });
    }

    if (sub === 'deny' && method === 'POST') {
      if (!isAdmin) return sendError(res, 401, 'Admin login required');
      const body = await readJsonBody(req);
      job.status = 'denied';
      job.deniedAt = new Date().toISOString();
      job.denyReason = String(body.reason || 'Denied by shop admin').slice(0, 200);
      job.printMessage = job.denyReason;
      saveJobs();
      broadcastJob(job);
      return sendJson(res, 200, { ok: true, job: sanitizeJobForAdmin(job) });
    }

    if (sub === 'reprint' && method === 'POST') {
      if (!isAdmin) return sendError(res, 401, 'Admin login required');
      const body = await readJsonBody(req).catch(() => ({}));
      applyAdminJobOverrides(body);
      await dispatchJobPrint(job);
      return sendJson(res, 200, { ok: true, job: sanitizeJobForAdmin(job) });
    }

    if (sub === '' && method === 'DELETE') {
      if (!isAdmin) return sendError(res, 401, 'Admin login required');
      for (const page of job.pages || []) {
        const fp = path.join(UPLOADS_DIR, page.storedName);
        if (fs.existsSync(fp)) {
          try { fs.unlinkSync(fp); } catch (_) {}
        }
      }
      jobs = jobs.filter(j => j.id !== job.id);
      saveJobs();
      firestore.deleteJob(job.id).catch(() => {});
      broadcastAdmin('job_deleted', { id: job.id });
      return sendJson(res, 200, { ok: true });
    }
  }

  // --- Admin Authentication ---
  if (method === 'POST' && pathname === '/api/admin/login') {
    const ip = getClientIp(req);
    const now = Date.now();
    const rec = loginAttempts.get(ip) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    if (now > rec.resetAt) {
      rec.count = 0;
      rec.resetAt = now + LOGIN_WINDOW_MS;
    }
    if (rec.count >= MAX_LOGIN_ATTEMPTS) {
      return sendError(res, 429, 'Too many failed attempts. Please wait 5 minutes.');
    }

    const body = await readJsonBody(req);
    if (!verifyPin(body.pin || '', settings.adminPinHash)) {
      rec.count++;
      loginAttempts.set(ip, rec);
      return sendError(res, 401, 'Incorrect Admin PIN');
    }

    loginAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { expiresAt: now + SESSION_TTL_MS });
    const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https');
    const cookieAttrs = isHttps
      ? `HttpOnly; SameSite=None; Secure; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`
      : `HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
    return sendJson(
      res,
      200,
      { ok: true, token, settings: adminSettingsView(req), stats: getJobStats() },
      { 'Set-Cookie': `admin_session=${token}; ${cookieAttrs}` }
    );
  }

  if (method === 'POST' && pathname === '/api/admin/logout') {
    const cookies = parseCookies(req);
    if (cookies.admin_session) sessions.delete(cookies.admin_session);
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) sessions.delete(auth.slice(7).trim());
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': 'admin_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' }
    );
  }

  // --- Protected Admin Endpoints ---
  if (pathname.startsWith('/api/admin/')) {
    if (!isAdminAuthenticated(req, urlObj)) {
      return sendError(res, 401, 'Admin login required');
    }

    if (method === 'GET' && pathname === '/api/admin/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      adminClients.add(res);
      sendSse(res, 'connected', { ok: true, stats: getJobStats() });
      req.on('close', () => adminClients.delete(res));
      return;
    }

    if (method === 'GET' && pathname === '/api/admin/jobs') {
      const visible = jobs
        .filter(j => j.status !== 'draft' || j.pages.length > 0)
        .slice(0, 150)
        .map(sanitizeJobForAdmin);
      return sendJson(res, 200, { ok: true, jobs: visible, stats: getJobStats() });
    }

    if (method === 'GET' && pathname === '/api/admin/settings') {
      return sendJson(res, 200, { ok: true, settings: adminSettingsView(req), stats: getJobStats() });
    }

    if (method === 'PUT' && pathname === '/api/admin/settings') {
      const body = await readJsonBody(req);
      const str = (v, max = 120) => String(v ?? '').trim().slice(0, max);
      const num = (v, min, max, fallback) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
      };

      if (body.shopName !== undefined) settings.shopName = str(body.shopName, 80) || settings.shopName;
      if (body.shopTagline !== undefined) settings.shopTagline = str(body.shopTagline, 120);
      if (body.currencySymbol !== undefined) settings.currencySymbol = str(body.currencySymbol, 6) || '₹';
      if (body.publicBaseUrl !== undefined) settings.publicBaseUrl = str(body.publicBaseUrl, 200).replace(/\/+$/, '');

      if (body.rateBW !== undefined) settings.rateBW = num(body.rateBW, 0, 10000, settings.rateBW);
      if (body.rateColor !== undefined) settings.rateColor = num(body.rateColor, 0, 10000, settings.rateColor);
      if (body.ratePassportPerSet !== undefined) settings.ratePassportPerSet = num(body.ratePassportPerSet, 0, 10000, settings.ratePassportPerSet ?? 20);
      if (body.ratePassportSet12 !== undefined) settings.ratePassportSet12 = num(body.ratePassportSet12, 0, 10000, settings.ratePassportSet12 ?? 30);
      if (body.billingUnit === 'per_page' || body.billingUnit === 'per_copy') {
        settings.billingUnit = body.billingUnit;
      }
      if (body.defaultColorMode === 'bw' || body.defaultColorMode === 'color') {
        settings.defaultColorMode = body.defaultColorMode;
      }
      if (body.defaultCopies !== undefined) settings.defaultCopies = Math.round(num(body.defaultCopies, 1, 500, 1));
      if (body.maxCopies !== undefined) settings.maxCopies = Math.round(num(body.maxCopies, 1, 1000, 100));

      if (Array.isArray(body.printers)) {
        settings.printers = body.printers
          .filter(p => p && String(p.name || '').trim() && !isPlaceholderPrinter(p.name))
          .map(p => ({
            name: str(p.name, 120),
            label: str(p.label || p.name, 120),
            supportsColor: p.supportsColor !== false,
            enabled: p.enabled !== false
          }));
      }
      if (body.defaultPrinter !== undefined) settings.defaultPrinter = str(body.defaultPrinter, 120);
      if (body.allowCustomerPrinterSelect !== undefined) {
        settings.allowCustomerPrinterSelect = Boolean(body.allowCustomerPrinterSelect);
      }

      if (body.upiId !== undefined) settings.upiId = str(body.upiId, 100);
      if (body.upiPayeeName !== undefined) settings.upiPayeeName = str(body.upiPayeeName, 80);
      if (body.testMode !== undefined) settings.testMode = Boolean(body.testMode);
      if (body.requireUtrForUpi !== undefined) settings.requireUtrForUpi = Boolean(body.requireUtrForUpi);

      if (body.approvalControlEnabled !== undefined) {
        settings.approvalControlEnabled = Boolean(body.approvalControlEnabled);
      }
      if (['local_windows', 'print_agent', 'demo_only'].includes(body.printMode)) {
        settings.printMode = body.printMode;
      }
      if (body.autoDeleteFilesHours !== undefined) {
        settings.autoDeleteFilesHours = Math.round(num(body.autoDeleteFilesHours, 0, 720, 24));
      }

      if (body.firebase && typeof body.firebase === 'object') {
        const curFb = settings.firebase || {};
        settings.firebase = {
          enabled: body.firebase.enabled !== undefined ? Boolean(body.firebase.enabled) : Boolean(curFb.enabled),
          projectId: body.firebase.projectId !== undefined ? str(body.firebase.projectId, 120) : (curFb.projectId || ''),
          apiKey: body.firebase.apiKey !== undefined ? str(body.firebase.apiKey, 160) : (curFb.apiKey || ''),
          databaseId: body.firebase.databaseId !== undefined ? (str(body.firebase.databaseId, 80) || '(default)') : (curFb.databaseId || '(default)')
        };
        firestore.configure(settings.firebase);
      }

      if (body.phonepe && typeof body.phonepe === 'object') {
        const curPp = settings.phonepe || {};
        const nextPp = {
          enabled: body.phonepe.enabled !== undefined ? Boolean(body.phonepe.enabled) : Boolean(curPp.enabled),
          env: body.phonepe.env === 'production' ? 'production' : (body.phonepe.env === 'sandbox' ? 'sandbox' : (curPp.env || 'sandbox')),
          clientId: body.phonepe.clientId !== undefined ? str(body.phonepe.clientId, 160) : (curPp.clientId || ''),
          clientVersion: body.phonepe.clientVersion !== undefined ? (str(body.phonepe.clientVersion, 20) || '1') : (curPp.clientVersion || '1'),
          clientSecret: curPp.clientSecret || '',
          webhookUsername: body.phonepe.webhookUsername !== undefined ? str(body.phonepe.webhookUsername, 120) : (curPp.webhookUsername || ''),
          webhookPassword: curPp.webhookPassword || ''
        };
        if (body.phonepe.clientSecret && String(body.phonepe.clientSecret).trim()) {
          nextPp.clientSecret = str(body.phonepe.clientSecret, 256);
        }
        if (body.phonepe.webhookPassword && String(body.phonepe.webhookPassword).trim()) {
          nextPp.webhookPassword = str(body.phonepe.webhookPassword, 256);
        }
        settings.phonepe = nextPp;
        phonepe.configure(settings.phonepe);
      }

      if (body.newPin && String(body.newPin).trim().length >= 4) {
        settings.adminPinHash = hashPin(String(body.newPin).trim());
      }

      saveSettings();
      broadcastSettings();
      return sendJson(res, 200, { ok: true, settings: adminSettingsView(req) });
    }

    if (method === 'POST' && pathname === '/api/admin/phonepe/test') {
      try {
        const result = await phonepe.testAuth();
        return sendJson(res, 200, { ok: true, result, phonepeStatus: phonepe.getStatus() });
      } catch (err) {
        return sendError(res, 400, err.message);
      }
    }

    if (method === 'POST' && pathname === '/api/admin/firebase/test') {
      try {
        const body = await readJsonBody(req);
        if (body && (body.projectId || body.apiKey)) {
          firestore.configure({
            enabled: true,
            projectId: body.projectId || (settings.firebase && settings.firebase.projectId) || '',
            apiKey: body.apiKey !== undefined ? body.apiKey : (settings.firebase && settings.firebase.apiKey) || '',
            databaseId: body.databaseId || (settings.firebase && settings.firebase.databaseId) || '(default)'
          });
        }
        const result = await firestore.testConnection();
        // Restore configured state from saved settings
        firestore.configure(settings.firebase || {});
        return sendJson(res, 200, {
          ok: true,
          result,
          firebaseStatus: firestore.getStatus()
        });
      } catch (err) {
        firestore.configure(settings.firebase || {});
        return sendError(res, 400, err.message);
      }
    }

    if (method === 'POST' && pathname === '/api/admin/firebase/sync') {
      if (!firestore.isConfigured()) {
        return sendError(res, 400, 'Firebase is not enabled or configured yet. Save Project ID and API Key (or Service Account) first.');
      }
      const settingsOk = await firestore.saveSettings(settings);
      let jobsSynced = 0;
      const syncable = jobs.filter(j => j.status !== 'draft').slice(0, 100);
      for (const j of syncable) {
        if (await firestore.upsertJob(j)) jobsSynced++;
      }
      return sendJson(res, 200, {
        ok: true,
        settingsSynced: settingsOk,
        jobsSynced,
        firebaseStatus: firestore.getStatus()
      });
    }

    // Quick master ON/OFF toggle for Print Approval Control (Req 8 & 9)
    if (method === 'POST' && pathname === '/api/admin/toggle-control') {
      const body = await readJsonBody(req);
      settings.approvalControlEnabled = typeof body.enabled === 'boolean'
        ? body.enabled
        : !settings.approvalControlEnabled;
      saveSettings();
      broadcastSettings();
      return sendJson(res, 200, {
        ok: true,
        approvalControlEnabled: settings.approvalControlEnabled
      });
    }

    if (method === 'POST' && pathname === '/api/admin/regenerate-agent-key') {
      settings.agentKey = crypto.randomBytes(18).toString('hex');
      saveSettings();
      return sendJson(res, 200, { ok: true, agentKey: settings.agentKey });
    }

    if (method === 'POST' && pathname === '/api/admin/printers/refresh') {
      try {
        const discovered = await discoverWindowsPrinters();
        if (discovered.supported && discovered.printers.length > 0) {
          syncPrintersFromDiscovery(discovered.printers);
        }
        return sendJson(res, 200, {
          ok: true,
          supported: discovered.supported,
          discovered: discovered.printers,
          settings: adminSettingsView(req)
        });
      } catch (err) {
        return sendError(res, 500, `Printer discovery failed: ${err.message}`);
      }
    }
  }

  // --- Cloud Print Agent Endpoints (for online hosting) ---
  if (pathname.startsWith('/api/agent/')) {
    if (!isAgentAuthenticated(req)) {
      return sendError(res, 401, 'Invalid agent key');
    }

    const wasOnline = getAgentStatus().online;
    agentState.lastSeenAt = new Date().toISOString();

    if (method === 'GET' && pathname === '/api/agent/next') {
      if (!wasOnline) broadcastSettings();
      const hasRealPrinters = Array.isArray(settings.printers) && settings.printers.some(p => p && p.enabled !== false && !isPlaceholderPrinter(p.name));
      const job = jobs.find(j => j.status === 'queued_for_agent');
      if (!job) return sendJson(res, 200, { ok: true, job: null, needsPrinterSync: !hasRealPrinters });
      const resolvedDefault = resolveDefaultPrinterName();
      if (isPlaceholderPrinter(job.printer) && !isPlaceholderPrinter(resolvedDefault)) {
        job.printer = resolvedDefault;
      }
      job.status = 'printing';
      job.printMessage = 'Picked up by Shop Print Agent...';
      saveJobs();
      broadcastJob(job);
      return sendJson(res, 200, { ok: true, job: sanitizeJobForAdmin(job), needsPrinterSync: !hasRealPrinters });
    }

    if (method === 'POST' && pathname === '/api/agent/printers') {
      const body = await readJsonBody(req);
      if (Array.isArray(body.printers) && body.printers.length > 0) {
        agentState.lastSyncAt = new Date().toISOString();
        agentState.printersCount = body.printers.length;
        if (body.host) agentState.host = String(body.host).trim().slice(0, 80);
        syncPrintersFromDiscovery(body.printers);
      } else if (!wasOnline) {
        broadcastSettings();
      }
      return sendJson(res, 200, { ok: true });
    }

    const agentReportMatch = pathname.match(/^\/api\/agent\/jobs\/([a-f0-9]+)\/report$/);
    if (method === 'POST' && agentReportMatch) {
      const job = jobs.find(j => j.id === agentReportMatch[1]);
      if (!job) return sendError(res, 404, 'Job not found');
      const body = await readJsonBody(req);
      if (body.printer && !isPlaceholderPrinter(body.printer)) {
        job.printer = String(body.printer).trim().slice(0, 120);
      }
      if (body.ok) {
        job.status = 'printed';
        job.printedAt = new Date().toISOString();
        job.printError = '';
        job.printMessage = body.message || `Printed on "${job.printer}"`;
      } else {
        job.status = 'print_failed';
        job.printError = String(body.error || 'Unknown printer error').slice(0, 300);
        job.printMessage = `Print failed: ${job.printError}`;
      }
      saveJobs();
      broadcastJob(job);
      return sendJson(res, 200, { ok: true });
    }
  }

  return sendError(res, 404, 'API endpoint not found');
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    if (pathname.startsWith('/api/')) {
      return await handleApi(req, res, urlObj);
    }

    // Friendly page routes
    if (pathname === '/' || pathname === '/upload') {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }
    if (pathname === '/admin') {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'admin.html'));
    }
    if (pathname === '/qr') {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'qr.html'));
    }

    return serveStaticFile(res, path.join(PUBLIC_DIR, pathname));
  } catch (err) {
    console.error('Server error:', err);
    if (!res.headersSent) {
      sendError(res, 500, err.message || 'Internal server error');
    }
  }
});

// Start HTTP server immediately; discover Windows printers in background
function startup() {
  server.listen(PORT, HOST, () => {
    const lanIp = getLanIp();
    console.log('=====================================================');
    console.log(`  ${settings.shopName} — Auto-Print Server`);
    console.log('=====================================================');
    console.log(`  Customer Upload : http://${lanIp}:${PORT}/`);
    console.log(`  Shop QR Poster  : http://${lanIp}:${PORT}/qr`);
    console.log(`  Admin Panel     : http://${lanIp}:${PORT}/admin`);
    console.log(`  Local Admin     : http://localhost:${PORT}/admin`);
    console.log(`  Print Mode      : ${settings.printMode}`);
    console.log(`  Control Toggle  : ${settings.approvalControlEnabled ? 'ON (Manual Approval)' : 'OFF (Auto-Print)'}`);
    console.log(`  PhonePe PG v2   : ${phonepe.isConfigured() ? `ON (${phonepe.getStatus().env})` : 'OFF (not configured)'}`);
    console.log(`  Firebase Sync   : ${firestore.isConfigured() ? `ON (${firestore.getStatus().projectId} / ${firestore.getStatus().authMode})` : 'OFF (local JSON only)'}`);
    console.log(`  Default PIN     : 1234 (change it in Admin Settings)`);
    console.log('=====================================================');

    if (firestore.isConfigured()) {
      firestore.loadSettings()
        .then(remote => {
          if (remote && remote.updatedAt && (!settings.updatedAt || remote.updatedAt > settings.updatedAt)) {
            const localFb = settings.firebase;
            const localPin = settings.adminPinHash;
            const localAgent = settings.agentKey;
            const localPhonePe = settings.phonepe;
            settings = {
              ...settings,
              ...remote,
              firebase: localFb,
              phonepe: {
                ...(localPhonePe || {}),
                ...(remote.phonepe || {}),
                clientSecret: (remote.phonepe && remote.phonepe.clientSecret) || (localPhonePe && localPhonePe.clientSecret) || '',
                webhookPassword: (remote.phonepe && remote.phonepe.webhookPassword) || (localPhonePe && localPhonePe.webhookPassword) || ''
              },
              adminPinHash: remote.adminPinHash || localPin,
              agentKey: (process.env.AGENT_KEY && String(process.env.AGENT_KEY).trim()) || remote.agentKey || localAgent
            };
            phonepe.configure(settings.phonepe || {});
            writeJsonAtomic(SETTINGS_FILE, settings);
            console.log('  [Firestore] Pulled newer shop settings from cloud.');
          }
        })
        .catch(() => {});
    }

    if (isWindows() && fs.existsSync(PRINT_SCRIPT) && (!settings.printers || settings.printers.length === 0)) {
      console.log('  Discovering installed Windows printers in background...');
      discoverWindowsPrinters()
        .then(discovered => {
          if (discovered.printers.length > 0) {
            syncPrintersFromDiscovery(discovered.printers);
            console.log(`  Detected ${discovered.printers.length} printer(s). Default: ${settings.defaultPrinter}`);
          }
        })
        .catch(err => {
          console.warn('  Printer auto-discovery skipped:', err.message);
        });
    }
  });
}

startup();

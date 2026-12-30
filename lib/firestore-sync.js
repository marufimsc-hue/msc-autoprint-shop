'use strict';

/**
 * Zero-dependency Cloud Firestore integration using Node.js built-in https + crypto.
 *
 * Supports two authentication modes:
 *   1. Service Account (Recommended for production with locked rules):
 *      Set FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_JSON,
 *      or save the JSON file at data/firebase-service-account.json.
 *   2. Web API Key + Project ID (Quick setup with temporary rules):
 *      Configure projectId & apiKey via Admin Panel -> Firebase or env vars.
 *      Note: In Web API Key mode (no Service Account), secrets like adminPinHash
 *      and agentKey are NOT written to Firestore for security.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_SA_PATH = path.join(__dirname, '..', 'data', 'firebase-service-account.json');

let state = {
  enabled: false,
  projectId: '',
  apiKey: '',
  databaseId: '(default)',
  serviceAccount: null,
  accessToken: '',
  tokenExpiresAt: 0,
  lastSyncAt: null,
  lastError: ''
};

// ---------------------------------------------------------------------------
// Config Loading
// ---------------------------------------------------------------------------
function loadServiceAccountFromSource() {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (inline && inline.trim()) {
    try {
      const parsed = JSON.parse(inline);
      if (parsed.client_email && parsed.private_key) return parsed;
    } catch (err) {
      state.lastError = `Invalid FIREBASE_SERVICE_ACCOUNT_JSON: ${err.message}`;
    }
  }
  const envPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || '';
  const candidates = [envPath, DEFAULT_SA_PATH].filter(Boolean);
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (parsed.client_email && parsed.private_key) return parsed;
      }
    } catch (err) {
      state.lastError = `Failed to read service account (${fp}): ${err.message}`;
    }
  }
  return null;
}

function configure(cfg = {}) {
  const sa = loadServiceAccountFromSource();
  state.serviceAccount = sa;
  state.projectId = String(cfg.projectId || process.env.FIREBASE_PROJECT_ID || (sa && sa.project_id) || '').trim();
  state.apiKey = String(cfg.apiKey || process.env.FIREBASE_API_KEY || '').trim();
  state.databaseId = String(cfg.databaseId || process.env.FIREBASE_DATABASE_ID || '(default)').trim() || '(default)';
  state.enabled = Boolean(
    cfg.enabled !== undefined
      ? cfg.enabled
      : (process.env.FIREBASE_ENABLED === 'true' || Boolean(state.projectId && (sa || state.apiKey)))
  );
  // Reset cached token when config changes
  state.accessToken = '';
  state.tokenExpiresAt = 0;
  return getStatus();
}

function isConfigured() {
  return Boolean(state.enabled && state.projectId && (state.serviceAccount || state.apiKey));
}

function getAuthMode() {
  if (state.serviceAccount) return 'service_account';
  if (state.apiKey) return 'api_key';
  return 'none';
}

function getStatus() {
  return {
    enabled: state.enabled,
    configured: isConfigured(),
    projectId: state.projectId,
    databaseId: state.databaseId,
    hasApiKey: Boolean(state.apiKey),
    hasServiceAccount: Boolean(state.serviceAccount),
    authMode: getAuthMode(),
    lastSyncAt: state.lastSyncAt,
    lastError: state.lastError
  };
}

// ---------------------------------------------------------------------------
// HTTPS Helper
// ---------------------------------------------------------------------------
function httpsJson(method, urlStr, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const headers = {
      Accept: 'application/json',
      ...extraHeaders
    };
    if (payload !== null) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = https.request(
      {
        method,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        headers,
        timeout: 12000
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : {}; } catch (_) {}
          if (res.statusCode === 404) {
            return resolve({ notFound: true, status: 404, data: json });
          }
          if (res.statusCode >= 400) {
            const msg = (json && json.error && (json.error.message || json.error_description)) || text || `HTTP ${res.statusCode}`;
            return reject(new Error(`Firestore HTTP ${res.statusCode}: ${msg}`));
          }
          resolve({ notFound: false, status: res.statusCode, data: json || {} });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Firestore request timed out')));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Service Account OAuth2 Token Exchange (RS256 JWT via built-in crypto)
// ---------------------------------------------------------------------------
function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getBearerToken() {
  if (!state.serviceAccount) return '';
  const now = Math.floor(Date.now() / 1000);
  if (state.accessToken && now < state.tokenExpiresAt - 120) {
    return state.accessToken;
  }

  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(JSON.stringify({
    iss: state.serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: state.serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(state.serviceAccount.private_key, 'base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const assertion = `${signingInput}.${signature}`;
  const form = `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`;
  const res = await httpsJson(
    'POST',
    state.serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
    form,
    { 'Content-Type': 'application/x-www-form-urlencoded' }
  );
  if (!res.data || !res.data.access_token) {
    throw new Error('Could not obtain Google OAuth2 access token');
  }
  state.accessToken = res.data.access_token;
  state.tokenExpiresAt = now + (Number(res.data.expires_in) || 3600);
  return state.accessToken;
}

// ---------------------------------------------------------------------------
// Firestore Value Serialization
// ---------------------------------------------------------------------------
function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { doubleValue: 0 };
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return String(v.stringValue);
  if ('timestampValue' in v) return String(v.timestampValue);
  if ('arrayValue' in v) {
    return Array.isArray(v.arrayValue.values) ? v.arrayValue.values.map(fromFirestoreValue) : [];
  }
  if ('mapValue' in v) {
    return fromFirestoreFields(v.mapValue.fields || {});
  }
  return null;
}

function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function fromFirestoreFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Document Helpers
// ---------------------------------------------------------------------------
async function firestoreRequest(method, docPath, body = null, queryParams = {}) {
  if (!state.projectId) throw new Error('Firebase projectId is missing');
  const db = encodeURIComponent(state.databaseId || '(default)');
  const safePath = docPath ? `/${docPath.split('/').map(encodeURIComponent).join('/')}` : '';
  const url = new URL(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(state.projectId)}/databases/${db}/documents${safePath}`);
  for (const [k, v] of Object.entries(queryParams)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  const headers = {};
  if (state.serviceAccount) {
    const token = await getBearerToken();
    headers.Authorization = `Bearer ${token}`;
  } else if (state.apiKey) {
    url.searchParams.set('key', state.apiKey);
  } else {
    throw new Error('Configure either a Firebase Service Account or Web API Key');
  }

  const res = await httpsJson(method, url.toString(), body, headers);
  state.lastSyncAt = new Date().toISOString();
  state.lastError = '';
  return res;
}

function recordError(err) {
  state.lastError = err ? err.message : 'Unknown Firestore error';
  return state.lastError;
}

// ---------------------------------------------------------------------------
// Public API (Settings, Jobs, Health Test)
// ---------------------------------------------------------------------------
async function testConnection() {
  if (!state.projectId) {
    throw new Error('Please enter your Firebase Project ID first.');
  }
  if (!state.serviceAccount && !state.apiKey) {
    throw new Error('Please enter your Firebase Web API Key (or provide a Service Account JSON file).');
  }
  const now = new Date().toISOString();
  try {
    await firestoreRequest('PATCH', '_health/server_ping', {
      fields: toFirestoreFields({
        ok: true,
        pingAt: now,
        authMode: getAuthMode()
      })
    });
    const read = await firestoreRequest('GET', '_health/server_ping');
    return {
      ok: true,
      projectId: state.projectId,
      authMode: getAuthMode(),
      verifiedAt: now,
      doc: read.data && read.data.fields ? fromFirestoreFields(read.data.fields) : null
    };
  } catch (err) {
    recordError(err);
    throw err;
  }
}

async function loadSettings() {
  if (!isConfigured()) return null;
  try {
    const res = await firestoreRequest('GET', 'shop_config/default');
    if (res.notFound || !res.data || !res.data.fields) return null;
    return fromFirestoreFields(res.data.fields);
  } catch (err) {
    recordError(err);
    console.warn('[Firestore] Failed to load settings:', err.message);
    return null;
  }
}

async function saveSettings(settingsObj) {
  if (!isConfigured()) return false;
  try {
    const copy = { ...settingsObj };
    // Never write local secrets to Firestore unless using authenticated Service Account
    if (!state.serviceAccount) {
      delete copy.adminPinHash;
      delete copy.agentKey;
    }
    // Avoid nesting firebase credentials back into Firestore doc
    if (copy.firebase && typeof copy.firebase === 'object') {
      copy.firebase = {
        enabled: Boolean(copy.firebase.enabled),
        projectId: String(copy.firebase.projectId || ''),
        databaseId: String(copy.firebase.databaseId || '(default)')
      };
    }
    // Never write PhonePe API secrets or webhook passwords to Firestore
    if (copy.phonepe && typeof copy.phonepe === 'object') {
      copy.phonepe = {
        enabled: Boolean(copy.phonepe.enabled),
        env: copy.phonepe.env === 'production' ? 'production' : 'sandbox',
        clientId: String(copy.phonepe.clientId || ''),
        clientVersion: String(copy.phonepe.clientVersion || '1'),
        webhookUsername: String(copy.phonepe.webhookUsername || '')
      };
    }
    await firestoreRequest('PATCH', 'shop_config/default', {
      fields: toFirestoreFields(copy)
    });
    return true;
  } catch (err) {
    recordError(err);
    console.warn('[Firestore] Failed to save settings:', err.message);
    return false;
  }
}

function sanitizeJobForCloud(job) {
  const copy = { ...job };
  // Keep accessToken private when not using Service Account
  if (!state.serviceAccount) {
    delete copy.accessToken;
  }
  return copy;
}

async function upsertJob(job) {
  if (!isConfigured() || !job || !job.id) return false;
  try {
    await firestoreRequest('PATCH', `print_jobs/${job.id}`, {
      fields: toFirestoreFields(sanitizeJobForCloud(job))
    });
    return true;
  } catch (err) {
    recordError(err);
    console.warn(`[Firestore] Failed to sync job ${job.jobNumber || job.id}:`, err.message);
    return false;
  }
}

async function deleteJob(jobId) {
  if (!isConfigured() || !jobId) return false;
  try {
    await firestoreRequest('DELETE', `print_jobs/${jobId}`);
    return true;
  } catch (err) {
    recordError(err);
    console.warn(`[Firestore] Failed to delete job ${jobId}:`, err.message);
    return false;
  }
}

async function loadJobs(pageSize = 150) {
  if (!isConfigured()) return null;
  try {
    const res = await firestoreRequest('GET', 'print_jobs', null, { pageSize });
    if (!res.data || !Array.isArray(res.data.documents)) return [];
    const items = res.data.documents
      .map(doc => (doc && doc.fields ? fromFirestoreFields(doc.fields) : null))
      .filter(Boolean);
    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items;
  } catch (err) {
    recordError(err);
    console.warn('[Firestore] Failed to load jobs:', err.message);
    return null;
  }
}

module.exports = {
  configure,
  isConfigured,
  getStatus,
  testConnection,
  loadSettings,
  saveSettings,
  loadJobs,
  upsertJob,
  deleteJob
};

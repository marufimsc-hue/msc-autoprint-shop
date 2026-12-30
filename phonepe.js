'use strict';

const https = require('https');
const crypto = require('crypto');

/**
 * Zero-dependency PhonePe Business Payment Gateway (PG v2 / Standard Checkout)
 *
 * Supports:
 * - OAuth2 token generation & automatic caching (O-Bearer)
 * - Creating payment orders (POST /checkout/v2/pay)
 * - Checking order status server-side (GET /checkout/v2/order/{merchantOrderId}/status)
 * - Verifying webhook Authorization header: SHA256(username:password)
 * - Safe Sandbox (UAT) & Production switching
 */

const ENDPOINTS = {
  sandbox: {
    authUrl: 'https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token',
    payUrl: 'https://api-preprod.phonepe.com/apis/pg-sandbox/checkout/v2/pay',
    statusBaseUrl: 'https://api-preprod.phonepe.com/apis/pg-sandbox/checkout/v2/order'
  },
  production: {
    authUrl: 'https://api.phonepe.com/apis/identity-manager/v1/oauth/token',
    payUrl: 'https://api.phonepe.com/apis/pg/checkout/v2/pay',
    statusBaseUrl: 'https://api.phonepe.com/apis/pg/checkout/v2/order'
  }
};

let config = {
  enabled: false,
  env: 'sandbox', // 'sandbox' | 'production'
  clientId: '',
  clientSecret: '',
  clientVersion: '1',
  webhookUsername: '',
  webhookPassword: ''
};

let tokenCache = {
  accessToken: '',
  expiresAtMs: 0,
  env: '',
  clientId: ''
};

let lastError = '';
let lastSuccessAt = null;

function configure(raw = {}) {
  const env = (String(raw.env || process.env.PHONEPE_ENV || 'sandbox').toLowerCase() === 'production')
    ? 'production'
    : 'sandbox';
  const next = {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : process.env.PHONEPE_ENABLED === 'true',
    env,
    clientId: String(raw.clientId || process.env.PHONEPE_CLIENT_ID || '').trim(),
    clientSecret: String(raw.clientSecret || process.env.PHONEPE_CLIENT_SECRET || '').trim(),
    clientVersion: String(raw.clientVersion || process.env.PHONEPE_CLIENT_VERSION || '1').trim() || '1',
    webhookUsername: String(raw.webhookUsername || process.env.PHONEPE_WEBHOOK_USERNAME || '').trim(),
    webhookPassword: String(raw.webhookPassword || process.env.PHONEPE_WEBHOOK_PASSWORD || '').trim()
  };

  if (next.env !== tokenCache.env || next.clientId !== tokenCache.clientId || next.clientSecret !== config.clientSecret) {
    tokenCache = { accessToken: '', expiresAtMs: 0, env: '', clientId: '' };
  }
  config = next;
}

function isConfigured() {
  return Boolean(config.enabled && config.clientId && config.clientSecret);
}

function hasCredentials() {
  return Boolean(config.clientId && config.clientSecret);
}

function getStatus() {
  return {
    enabled: config.enabled,
    env: config.env,
    configured: isConfigured(),
    hasCredentials: hasCredentials(),
    webhookConfigured: Boolean(config.webhookUsername && config.webhookPassword),
    lastError,
    lastSuccessAt
  };
}

function httpRequest(urlStr, { method = 'GET', headers = {}, body = '' } = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method,
        headers: {
          ...headers,
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {})
        },
        timeout: timeoutMs
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (_) {}
          resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('PhonePe API request timed out'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getAccessToken(forceRefresh = false) {
  if (!hasCredentials()) {
    throw new Error('PhonePe Client ID and Client Secret are not configured.');
  }
  const now = Date.now();
  if (
    !forceRefresh &&
    tokenCache.accessToken &&
    tokenCache.env === config.env &&
    tokenCache.clientId === config.clientId &&
    now < tokenCache.expiresAtMs - 60000
  ) {
    return tokenCache.accessToken;
  }

  const ep = ENDPOINTS[config.env];
  const form = new URLSearchParams({
    client_id: config.clientId,
    client_version: config.clientVersion,
    client_secret: config.clientSecret,
    grant_type: 'client_credentials'
  }).toString();

  const res = await httpRequest(ep.authUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form
  });

  if (res.status < 200 || res.status >= 300 || !res.json || !res.json.access_token) {
    const msg = (res.json && (res.json.message || res.json.error_description || res.json.error)) || res.text || `HTTP ${res.status}`;
    lastError = `Auth failed: ${msg}`;
    throw new Error(lastError);
  }

  const expiresAtRaw = Number(res.json.expires_at);
  // PhonePe returns expires_at in epoch seconds; handle ms defensively
  const expiresAtMs = expiresAtRaw
    ? (expiresAtRaw > 1e12 ? expiresAtRaw : expiresAtRaw * 1000)
    : now + 30 * 60 * 1000;

  tokenCache = {
    accessToken: res.json.access_token,
    expiresAtMs,
    env: config.env,
    clientId: config.clientId
  };
  lastError = '';
  lastSuccessAt = new Date().toISOString();
  return tokenCache.accessToken;
}

async function createPayment({ merchantOrderId, amountRupees, redirectUrl, expireAfterSeconds = 900, metaInfo = {} }) {
  if (!isConfigured()) {
    throw new Error('PhonePe Business PG is not enabled or configured.');
  }
  const amountPaisa = Math.round(Number(amountRupees) * 100);
  if (!Number.isFinite(amountPaisa) || amountPaisa < 100) {
    throw new Error('Minimum online payment amount is ₹1.00 (100 paisa).');
  }

  const token = await getAccessToken();
  const ep = ENDPOINTS[config.env];
  const payload = {
    merchantOrderId: String(merchantOrderId),
    amount: amountPaisa,
    expireAfter: Math.max(300, Math.min(3600, Number(expireAfterSeconds) || 900)),
    metaInfo,
    paymentFlow: {
      type: 'PG_CHECKOUT',
      redirectUrl: String(redirectUrl),
      paymentModeConfig: {
        enabledPaymentModes: [
          { type: 'UPI_INTENT' },
          { type: 'UPI_COLLECT' },
          { type: 'UPI_QR' }
        ]
      }
    }
  };

  let res = await httpRequest(ep.payUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `O-Bearer ${token}`
    },
    body: JSON.stringify(payload)
  });

  // Fallback without paymentModeConfig if merchant profile restricts explicit mode list
  if (res.status === 400 && res.text && /paymentModeConfig/i.test(res.text)) {
    delete payload.paymentFlow.paymentModeConfig;
    res = await httpRequest(ep.payUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `O-Bearer ${token}`
      },
      body: JSON.stringify(payload)
    });
  }

  if (res.status < 200 || res.status >= 300 || !res.json || !res.json.redirectUrl) {
    const msg = (res.json && (res.json.message || res.json.error || res.json.code)) || res.text || `HTTP ${res.status}`;
    lastError = `Order create failed: ${msg}`;
    throw new Error(lastError);
  }

  lastError = '';
  lastSuccessAt = new Date().toISOString();
  return {
    orderId: res.json.orderId || '',
    state: res.json.state || 'PENDING',
    redirectUrl: res.json.redirectUrl,
    expireAt: res.json.expireAt || null
  };
}

async function getOrderStatus(merchantOrderId, details = true) {
  if (!hasCredentials()) {
    throw new Error('PhonePe Client ID and Client Secret are not configured.');
  }
  const token = await getAccessToken();
  const ep = ENDPOINTS[config.env];
  const url = `${ep.statusBaseUrl}/${encodeURIComponent(String(merchantOrderId))}/status?details=${details ? 'true' : 'false'}`;

  const res = await httpRequest(url, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `O-Bearer ${token}`
    }
  });

  if (res.status < 200 || res.status >= 300 || !res.json) {
    const msg = (res.json && (res.json.message || res.json.error || res.json.code)) || res.text || `HTTP ${res.status}`;
    lastError = `Status check failed: ${msg}`;
    throw new Error(lastError);
  }

  lastError = '';
  lastSuccessAt = new Date().toISOString();
  return res.json;
}

/**
 * Verifies PhonePe PG v2 webhook Authorization header.
 * PhonePe computes SHA256("<username>:<password>") in lowercase hex.
 */
function verifyWebhookAuth(authHeader) {
  if (!config.webhookUsername || !config.webhookPassword) {
    return { configured: false, valid: false };
  }
  const incoming = String(authHeader || '').trim().replace(/^SHA256\s+/i, '').toLowerCase();
  if (!incoming) return { configured: true, valid: false };

  const expected = crypto
    .createHash('sha256')
    .update(`${config.webhookUsername}:${config.webhookPassword}`)
    .digest('hex')
    .toLowerCase();

  const a = Buffer.from(incoming, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return { configured: true, valid: false };
  return { configured: true, valid: crypto.timingSafeEqual(a, b) };
}

async function testAuth() {
  const token = await getAccessToken(true);
  return {
    ok: true,
    env: config.env,
    tokenReceived: Boolean(token),
    expiresAt: tokenCache.expiresAtMs ? new Date(tokenCache.expiresAtMs).toISOString() : null
  };
}

module.exports = {
  configure,
  isConfigured,
  hasCredentials,
  getStatus,
  createPayment,
  getOrderStatus,
  verifyWebhookAuth,
  testAuth
};

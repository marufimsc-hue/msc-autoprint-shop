/**
 * Frontend API Base Configuration
 *
 * - Local Shop PC / LAN mode (http://localhost:3000 or 192.168.x.x):
 *   Automatically uses same-origin ('').
 * - Netlify Frontend + Render Backend mode:
 *   Set RENDER_API_URL below to your live Render backend URL, e.g.:
 *   'https://your-autoprint-api.onrender.com'
 *   (No trailing slash!)
 */
(function (global) {
  'use strict';

  const RENDER_API_URL = 'https://autoprint-backend-qf2h.onrender.com';

  function isLocalHost(host) {
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  }

  // Optional override via ?api=https://... query param (useful for quick testing)
  let queryOverride = '';
  try {
    const params = new URLSearchParams(global.location.search);
    const qApi = params.get('api');
    if (qApi && /^https?:\/\//i.test(qApi)) {
      queryOverride = qApi.replace(/\/+$/, '');
      localStorage.setItem('autoprint_api_base', queryOverride);
    }
  } catch (_) {}

  let storedOverride = '';
  try {
    storedOverride = localStorage.getItem('autoprint_api_base') || '';
  } catch (_) {}

  const configuredBase = queryOverride || (isLocalHost(global.location.hostname) ? '' : (RENDER_API_URL || storedOverride));
  const API_BASE = String(configuredBase || '').trim().replace(/\/+$/, '');

  global.APP_CONFIG = { API_BASE };
  global.apiUrl = function (path) {
    if (!path) return API_BASE || '';
    if (/^https?:\/\//i.test(path)) return path;
    const normalized = path.startsWith('/') ? path : '/' + path;
    return API_BASE ? `${API_BASE}${normalized}` : normalized;
  };
})(window);

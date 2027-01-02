'use strict';

/**
 * Standalone Shop Print Agent (Zero npm dependencies!)
 *
 * Run this script on your Windows shop PC when your server.js web app is hosted online
 * (Render, Railway, VPS, etc.). It polls for approved print jobs, downloads the cropped
 * document, and silently prints it to your local Epson/Brother/Windows printers.
 *
 * Usage:
 *   set SERVER_URL=https://your-app.onrender.com
 *   set AGENT_KEY=your-agent-key-from-admin-panel
 *   node print-agent.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

const SERVER_URL = (process.env.SERVER_URL || 'http://localhost:3000').trim().replace(/\/+$/, '');
const AGENT_KEY = (process.env.AGENT_KEY || '').trim();
const POLL_INTERVAL_MS = Math.max(1500, parseInt(process.env.POLL_INTERVAL_MS || '3000', 10));
const PRINT_SCRIPT = path.join(__dirname, 'scripts', 'print-windows.ps1');
const TEMP_DIR = path.join(os.tmpdir(), 'autoprint-agent');

let localPrinters = [];

function isPlaceholderPrinter(name) {
  const n = String(name || '').trim();
  return !n || /^(default\s*printer|default\s*shop\s*printer|default)$/i.test(n);
}

function isVirtualPrinter(name) {
  return /^(Fax|OneNote|Microsoft XPS|Microsoft Print to PDF|Master PDF Editor|AnyDesk Printer)/i.test(String(name || '').trim());
}

function resolveLocalPrinterName(requested) {
  const req = String(requested || '').trim();
  if (!isPlaceholderPrinter(req) && localPrinters.length > 0) {
    const exact = localPrinters.find(p => p.name.toLowerCase() === req.toLowerCase());
    if (exact) return exact.name;
  }
  if (!isPlaceholderPrinter(req) && localPrinters.length === 0) {
    return req;
  }
  const winDefaultPhysical = localPrinters.find(p => p.isDefault && !isVirtualPrinter(p.name));
  const firstPhysical = localPrinters.find(p => !isVirtualPrinter(p.name));
  const winDefault = localPrinters.find(p => p.isDefault);
  const picked = winDefaultPhysical || firstPhysical || winDefault || localPrinters[0];
  return picked ? picked.name : '';
}

fs.mkdirSync(TEMP_DIR, { recursive: true });

if (!AGENT_KEY) {
  console.error('ERROR: Please set AGENT_KEY environment variable (copy it from Admin Panel -> Settings).');
  process.exit(1);
}

function request(method, urlStr, body = null, isBinary = false) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const client = parsed.protocol === 'https:' ? https : http;
    const payload = body ? JSON.stringify(body) : null;
    const headers = {
      'X-Agent-Key': AGENT_KEY
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = client.request(
      {
        method,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        headers,
        timeout: 30000
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (isBinary) {
            if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}: ${buf.toString()}`));
            return resolve(buf);
          }
          try {
            const json = JSON.parse(buf.toString('utf8') || '{}');
            if (res.statusCode >= 400) {
              return reject(new Error(json.error || `HTTP ${res.statusCode}`));
            }
            resolve(json);
          } catch (err) {
            reject(new Error(`Invalid response (${res.statusCode}): ${err.message}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function runPowerShell(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PRINT_SCRIPT, ...args],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        const text = String(stdout || '').trim();
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch (_) {}
        if (error) {
          return reject(new Error((parsed && parsed.error) || stderr.trim() || error.message));
        }
        resolve(parsed || { ok: true });
      }
    );
  });
}

function formatErr(err) {
  if (!err) return 'Unknown error';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map(e => e.message || e.code || String(e)).join('; ');
  }
  return err.code || String(err);
}

async function syncPrinters() {
  try {
    const res = await runPowerShell(['-Action', 'list'], 60000);
    if (res && Array.isArray(res.printers) && res.printers.length > 0) {
      localPrinters = res.printers;
      await request('POST', `${SERVER_URL}/api/agent/printers`, {
        printers: res.printers,
        host: os.hostname()
      });
      const names = res.printers.map(p => p.name + (p.isDefault ? ' [Default]' : '')).join(', ');
      console.log(`[Agent] Synced ${res.printers.length} local printer(s) with server: ${names}`);
    }
  } catch (err) {
    const msg = formatErr(err);
    console.warn('[Agent] Printer sync failed:', msg);
    if (/invalid agent key/i.test(msg)) {
      console.warn('[Agent] HINT: Copy the exact Agent Key from Admin Panel -> Payment & Control.');
    }
  }
}

async function processJob(job) {
  const targetPrinter = resolveLocalPrinterName(job.printer);
  if (targetPrinter && targetPrinter !== job.printer) {
    console.log(`[Agent] Mapping "${job.printer || '(empty)'}" -> "${targetPrinter}"`);
  }
  if (job.requiresPhotoPaper || job.jobType === 'passport') {
    console.log('****************************************************************');
    console.log(`*** PHOTO PAPER REQUIRED! Load Glossy Photo Paper in printer ***`);
    console.log(`*** Job ${job.jobNumber}: ${job.photoCount || 6} Passport Photos (Color A4) ***`);
    console.log('****************************************************************');
  }
  console.log(`[Agent] Printing job ${job.jobNumber} (${job.jobType || 'a4'}) -> "${targetPrinter || 'Windows Default'}" (${job.copies} copies, ${job.colorMode})`);
  const tempFiles = [];
  let actualPrinter = targetPrinter || job.printer;
  try {
    for (const page of job.pages || []) {
      const fileUrl = `${SERVER_URL}${page.previewUrl}`;
      const data = await request('GET', fileUrl, null, true);
      const ext = path.extname(page.name || '').toLowerCase() || (page.type === 'pdf' ? '.pdf' : '.jpg');
      const tmpPath = path.join(TEMP_DIR, `${job.id}_${page.id}${ext}`);
      fs.writeFileSync(tmpPath, data);
      tempFiles.push(tmpPath);

      const psArgs = [
        '-Action', 'print',
        '-FilePath', tmpPath,
        '-PrinterName', targetPrinter || '',
        '-Copies', String(job.copies),
        '-ColorMode', job.colorMode === 'color' ? 'color' : 'bw'
      ];
      if (job.exactA4 || job.jobType === 'passport' || job.jobType === 'id_card') {
        psArgs.push('-ExactA4');
      }
      if (page.type === 'pdf' || ext === '.pdf') {
        psArgs.push('-FirstPageOnly');
      }
      const res = await runPowerShell(psArgs);
      if (!res || !res.ok) {
        throw new Error((res && res.error) || `Failed to print ${page.name}`);
      }
      if (res.printer) actualPrinter = res.printer;
    }

    await request('POST', `${SERVER_URL}/api/agent/jobs/${job.id}/report`, {
      ok: true,
      printer: actualPrinter,
      message: `Printed on "${actualPrinter}" (${job.copies} ${job.copies === 1 ? 'copy' : 'copies'}, ${job.colorMode === 'color' ? 'Color' : 'B&W'}).`
    });
    console.log(`[Agent] Job ${job.jobNumber} printed successfully on "${actualPrinter}".`);
  } catch (err) {
    const msg = formatErr(err);
    console.error(`[Agent] Job ${job.jobNumber} failed:`, msg);
    try {
      await request('POST', `${SERVER_URL}/api/agent/jobs/${job.id}/report`, {
        ok: false,
        printer: actualPrinter,
        error: msg
      });
    } catch (_) {}
  } finally {
    for (const fp of tempFiles) {
      try { fs.unlinkSync(fp); } catch (_) {}
    }
  }
}

let busy = false;
async function pollLoop() {
  if (busy) return;
  busy = true;
  try {
    const res = await request('GET', `${SERVER_URL}/api/agent/next`);
    if (res && res.job) {
      await processJob(res.job);
    }
  } catch (err) {
    console.warn(`[Agent] Poll warning: ${formatErr(err)}`);
  } finally {
    busy = false;
  }
}

async function main() {
  console.log('===============================================');
  console.log('  QuickPrint Windows Print Agent Started');
  console.log(`  Server: ${SERVER_URL}`);
  console.log(`  Poll  : every ${POLL_INTERVAL_MS}ms`);
  console.log('===============================================');
  await syncPrinters();
  setInterval(pollLoop, POLL_INTERVAL_MS);
  setInterval(syncPrinters, 5 * 60 * 1000);
}

main();

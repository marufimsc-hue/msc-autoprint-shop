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

const AGENT_CONFIG_FILE = path.join(__dirname, 'agent-config.json');

function loadSavedAgentConfig() {
  try {
    if (fs.existsSync(AGENT_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(AGENT_CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
      return raw && typeof raw === 'object' ? raw : {};
    }
  } catch (err) {
    console.warn('[Agent] Could not read agent-config.json:', err.message);
  }
  return {};
}

function normalizeServerUrl(rawUrl) {
  let clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  clean = clean.replace(/\/(admin|qr|upload)$/i, '');
  return clean || 'http://localhost:3000';
}

const savedCfg = loadSavedAgentConfig();
const SERVER_URL = normalizeServerUrl(process.env.SERVER_URL || savedCfg.serverUrl || 'http://localhost:3000');
const AGENT_KEY = String(process.env.AGENT_KEY || savedCfg.agentKey || '').trim();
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

function getLocalPrintScriptPath() {
  try {
    const localCopy = path.join(TEMP_DIR, 'print-windows.ps1');
    fs.copyFileSync(PRINT_SCRIPT, localCopy);
    return localCopy;
  } catch (_) {
    return PRINT_SCRIPT;
  }
}

function findSumatraPdfLocal() {
  const candidates = [
    'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
    'C:\\Program Files (x86)\\SumatraPDF\\SumatraPDF.exe',
    path.join(process.env.LOCALAPPDATA || '', 'SumatraPDF', 'SumatraPDF.exe')
  ];
  return candidates.find(p => p && fs.existsSync(p)) || '';
}

function printPdfDirectWithSumatra(filePath, printerName, copies, colorMode, firstPageOnly) {
  const sumatra = findSumatraPdfLocal();
  if (!sumatra) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const colorFlag = colorMode === 'color' ? 'color' : 'monochrome';
    const settings = firstPageOnly
      ? `1-1,${copies}x,${colorFlag},paper=A4,fit`
      : `${copies}x,${colorFlag},paper=A4,fit`;
    const args = ['-print-to', printerName, '-print-settings', settings, '-silent', filePath];
    execFile(sumatra, args, { timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(`SumatraPDF failed: ${String(stderr || stdout || err.message).trim()}`));
      }
      resolve({ ok: true, method: 'sumatra_direct', printer: printerName, copies, color: colorMode === 'color' });
    });
  });
}

function runPowerShellOnce(exe, args, resultFile, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const text = String(stdout || '').trim();
        const errText = String(stderr || '').trim();
        let parsed = null;
        let fileText = '';

        try {
          if (resultFile && fs.existsSync(resultFile)) {
            fileText = fs.readFileSync(resultFile, 'utf8').replace(/^\uFEFF/, '').trim();
            parsed = fileText ? JSON.parse(fileText) : null;
          }
        } catch (_) {}

        if (!parsed && text) {
          try { parsed = JSON.parse(text); } catch (_) {}
        }

        try {
          if (resultFile && fs.existsSync(resultFile)) fs.unlinkSync(resultFile);
        } catch (_) {}

        if (parsed && parsed.ok === true) {
          return resolve(parsed);
        }
        if (parsed && parsed.ok === false) {
          return reject(new Error(parsed.error || 'Print script reported failure'));
        }
        if (error) {
          return reject(new Error(errText || text || fileText || error.message));
        }
        const diag = `stdout="${text.slice(0, 120)}" stderr="${errText.slice(0, 120)}" file="${fileText.slice(0, 120)}"`;
        reject(new Error(`Empty or invalid response from print-windows.ps1 (${diag})`));
      }
    );
  });
}

function buildInlinePrintImageScript(opts) {
  const escPs = s => String(s).replace(/'/g, "''");
  const useColor = opts.colorMode === 'color' ? '$true' : '$false';
  const useExactA4 = opts.exactA4 ? '$true' : '$false';
  const paperType = escPs(opts.paperType || 'plain');
  const printQuality = escPs(opts.printQuality || 'standard');
  const marginMm = (opts.marginMm !== undefined && opts.marginMm !== null && opts.marginMm !== '')
    ? Number(opts.marginMm)
    : -1;
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing',
    `$file = '${escPs(opts.filePath)}'`,
    `$printer = '${escPs(opts.printerName)}'`,
    `$copies = ${Math.max(1, Math.min(500, parseInt(opts.copies, 10) || 1))}`,
    `$useColor = ${useColor}`,
    `$exactA4 = ${useExactA4}`,
    `$paperType = '${paperType}'`,
    `$printQuality = '${printQuality}'`,
    `$marginMm = ${Number.isFinite(marginMm) ? marginMm : -1}`,
    `$rf = '${escPs(opts.resultFile)}'`,
    'try {',
    '  $img = [System.Drawing.Image]::FromFile($file)',
    '  try {',
    '    $doc = New-Object System.Drawing.Printing.PrintDocument',
    '    $doc.PrinterSettings.PrinterName = $printer',
    '    if (-not $doc.PrinterSettings.IsValid) { throw ("Invalid printer: " + $printer) }',
    '    $doc.PrinterSettings.Copies = [int16]$copies',
    '    $doc.DefaultPageSettings.Color = $useColor',
    '    $doc.OriginAtMargins = $false',
    '    foreach ($ps in $doc.PrinterSettings.PaperSizes) { if ($ps.Kind -eq [System.Drawing.Printing.PaperKind]::A4) { try { $doc.DefaultPageSettings.PaperSize = $ps } catch {}; break } }',
    '    if ($exactA4) { $doc.DefaultPageSettings.Landscape = $false } else { $doc.DefaultPageSettings.Landscape = ($img.Width -gt $img.Height) }',
    '    $isPhoto = $paperType -in @("photo_glossy", "photo_matte", "photo_heavy")',
    '    if ($isPhoto -or $printQuality -eq "high") { try { foreach ($res in $doc.PrinterSettings.PrinterResolutions) { if ($res.Kind -eq [System.Drawing.Printing.PrinterResolutionKind]::High) { $doc.DefaultPageSettings.PrinterResolution = $res; break } } } catch {} }',
    '    if ($isPhoto) { try { foreach ($src in $doc.PrinterSettings.PaperSources) { if ($src.SourceName -match "Photo|Glossy|Rear") { $doc.DefaultPageSettings.PaperSource = $src; break } } } catch {} }',
    '    $effMm = if ($marginMm -ge 0) { $marginMm } elseif ($exactA4) { 0.0 } else { 9.0 }',
    '    $targetM = [Math]::Max(0.0, ($effMm / 25.4) * 100.0)',
    '    $mInt = [int][Math]::Round($targetM)',
    '    $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins($mInt, $mInt, $mInt, $mInt)',
    '    $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController',
    '    $doc.add_PrintPage({ param($s, $e)',
    '      $hx = [double]$e.PageSettings.HardMarginX; $hy = [double]$e.PageSettings.HardMarginY',
    '      $pw = [double]$e.PageBounds.Width; $ph = [double]$e.PageBounds.Height',
    '      $cw = [double]$e.Graphics.VisibleClipBounds.Width; $ch = [double]$e.Graphics.VisibleClipBounds.Height',
    '      if ($cw -le 0 -or $cw -gt $pw) { $cw = [Math]::Max(100.0, $pw - 2.0 * $hx) }',
    '      if ($ch -le 0 -or $ch -gt $ph) { $ch = [Math]::Max(100.0, $ph - 2.0 * $hy) }',
    '      $rh = [Math]::Max(0.0, $pw - $hx - $cw); $bh = [Math]::Max(0.0, $ph - $hy - $ch)',
    '      $lp = [Math]::Max($hx, $targetM); $tp = [Math]::Max($hy, $targetM); $rp = [Math]::Max($rh, $targetM); $bp = [Math]::Max($bh, $targetM)',
    '      $aw = [Math]::Max(50.0, $pw - $lp - $rp); $ah = [Math]::Max(50.0, $ph - $tp - $bp)',
    '      $r = [Math]::Min($aw / [double]$img.Width, $ah / [double]$img.Height)',
    '      $w = [double]$img.Width * $r; $h = [double]$img.Height * $r',
    '      $x = ($lp - $hx) + ($aw - $w) / 2.0; $y = ($tp - $hy) + ($ah - $h) / 2.0',
    '      if ($x -lt 0) { $x = 0 }; if ($y -lt 0) { $y = 0 }',
    '      if ($x + $w -gt $cw) { $w = $cw - $x }; if ($y + $h -gt $ch) { $h = $ch - $y }',
    '      $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '      $e.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
    '      $e.Graphics.DrawImage($img, [float]$x, [float]$y, [float]$w, [float]$h)',
    '      $e.HasMorePages = $false',
    '    })',
    '    $doc.Print()',
    '  } finally { $img.Dispose() }',
    '  $j = (@{ ok = $true; method = "gdi_encoded"; printer = $printer; copies = $copies; color = $useColor; paperType = $paperType } | ConvertTo-Json -Compress)',
    '  [IO.File]::WriteAllText($rf, $j, (New-Object System.Text.UTF8Encoding $false))',
    '  [Console]::Out.WriteLine($j)',
    '} catch {',
    '  $j = (@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)',
    '  try { [IO.File]::WriteAllText($rf, $j, (New-Object System.Text.UTF8Encoding $false)) } catch {}',
    '  try { [Console]::Out.WriteLine($j) } catch {}',
    '  exit 1',
    '}'
  ].join('\r\n');
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : '';
}

function printSingleImageFallback(filePath, printerName) {
  return new Promise((resolve, reject) => {
    const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const rundll = path.join(sys32, 'rundll32.exe');
    const shimgvw = path.join(sys32, 'shimgvw.dll');
    const msPaint = path.join(sys32, 'mspaint.exe');

    // Preferred fallback: native Windows Photo Viewer print handler (built into Windows 10/11, zero PowerShell!)
    if (fs.existsSync(rundll) && fs.existsSync(shimgvw)) {
      let done = false;
      const finish = err => { if (!done) { done = true; err ? reject(err) : resolve('shimgvw_fallback'); } };
      const child = execFile(
        rundll,
        [`${shimgvw},ImageView_PrintTo`, filePath, printerName],
        { timeout: 30000, windowsHide: true },
        err => {
          if (err && !err.killed) return finish(new Error(`shimgvw failed: ${err.message}`));
          finish();
        }
      );
      setTimeout(() => { try { child.kill(); } catch (_) {} finish(); }, 7000);
      return;
    }

    // Secondary fallback: classic mspaint /pt
    if (fs.existsSync(msPaint)) {
      let done = false;
      const finish = err => { if (!done) { done = true; err ? reject(err) : resolve('mspaint_fallback'); } };
      const child = execFile(msPaint, ['/pt', filePath, printerName], { timeout: 30000, windowsHide: true }, err => {
        if (err && !err.killed) return finish(new Error(`mspaint failed: ${err.message}`));
        finish();
      });
      setTimeout(() => { try { child.kill(); } catch (_) {} finish(); }, 8000);
      return;
    }

    reject(new Error('No fallback image print handler available on this PC.'));
  });
}

async function printImageWithWindowsFallback(filePath, printerName, copies = 1) {
  const safeCopies = Math.max(1, Math.min(50, parseInt(copies, 10) || 1));
  console.log(`[Agent] PowerShell returned empty output - printing ${safeCopies} copy(ies) via Windows Photo Viewer -> "${printerName}"`);
  let method = 'shimgvw_fallback';
  for (let i = 0; i < safeCopies; i++) {
    method = await printSingleImageFallback(filePath, printerName);
    if (i < safeCopies - 1) {
      await new Promise(r => setTimeout(r, 1200));
    }
  }
  return method;
}

function printPdfWithShellFallback() {
  return Promise.reject(new Error('PDF printing needs SumatraPDF installed on this PC (PowerShell returned empty output).'));
}

async function runPowerShell(args, timeoutMs = 60000) {
  const action = getArgValue(args, '-Action');
  const filePath = getArgValue(args, '-FilePath');
  const printerName = getArgValue(args, '-PrinterName');
  const copies = parseInt(getArgValue(args, '-Copies') || '1', 10) || 1;
  const colorMode = getArgValue(args, '-ColorMode') || 'bw';
  const exactA4 = args.includes('-ExactA4');
  const firstPageOnly = args.includes('-FirstPageOnly');
  const paperType = getArgValue(args, '-PaperType') || 'plain';
  const printQuality = getArgValue(args, '-PrintQuality') || 'standard';
  const marginMmRaw = getArgValue(args, '-MarginMm');
  const marginMm = marginMmRaw !== '' ? Number(marginMmRaw) : -1;
  const ext = path.extname(filePath || '').toLowerCase();

  // Fast direct SumatraPDF path for PDFs (no PowerShell needed at all!)
  if (action === 'print' && ext === '.pdf' && printerName) {
    const sumatraRes = await printPdfDirectWithSumatra(filePath, printerName, copies, colorMode, firstPageOnly);
    if (sumatraRes) return sumatraRes;
  }

  const scriptToRun = getLocalPrintScriptPath();
  const exe = 'powershell.exe';
  const resultFile = path.join(TEMP_DIR, `ps_res_${Date.now()}_${Math.floor(Math.random() * 100000)}.json`);

  // Attempt 1: print-windows.ps1 with dedicated -ResultFile
  try {
    return await runPowerShellOnce(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptToRun, ...args, '-ResultFile', resultFile],
      resultFile,
      timeoutMs
    );
  } catch (err1) {
    // Attempt 2: for image printing, bypass -File completely with Base64 -EncodedCommand + result file
    if (action === 'print' && ['.png', '.jpg', '.jpeg', '.bmp'].includes(ext) && printerName) {
      const rf2 = path.join(TEMP_DIR, `ps_enc_${Date.now()}_${Math.floor(Math.random() * 100000)}.json`);
      const inline = buildInlinePrintImageScript({ filePath, printerName, copies, colorMode, exactA4, paperType, printQuality, marginMm, resultFile: rf2 });
      const b64 = Buffer.from(inline, 'utf16le').toString('base64');
      try {
        return await runPowerShellOnce(
          exe,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
          rf2,
          timeoutMs
        );
      } catch (err2) {
        // Attempt 3: native Windows Photo Viewer / mspaint (works even when PowerShell is completely blocked!)
        if (/Empty or invalid response/i.test(err2.message) || /Empty or invalid response/i.test(err1.message)) {
          const method = await printImageWithWindowsFallback(filePath, printerName, copies);
          return { ok: true, method, printer: printerName, copies, color: colorMode === 'color' };
        }
        throw err2;
      }
    }
    if (action === 'print' && ext === '.pdf') {
      await printPdfWithShellFallback(filePath);
    }
    throw err1;
  }
}

function formatErr(err) {
  if (!err) return 'Unknown error';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map(e => e.message || e.code || String(e)).join('; ');
  }
  return err.code || String(err);
}

function detectPrintersViaRegistry() {
  const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const exe = fs.existsSync(regExe) ? regExe : 'reg.exe';
  const runReg = args => new Promise(resolve => {
    execFile(exe, args, { timeout: 15000, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : String(stdout || ''));
    });
  });

  return (async () => {
    let defaultName = '';
    const defOut = await runReg(['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', '/v', 'Device']);
    const defMatch = defOut.match(/Device\s+REG_SZ\s+([^,\r\n]+)/i);
    if (defMatch) defaultName = defMatch[1].trim();

    const names = [];
    const seen = new Set();
    const addName = raw => {
      const n = String(raw || '').trim();
      if (!n || seen.has(n.toLowerCase())) return;
      seen.add(n.toLowerCase());
      names.push(n);
    };

    const devOut = await runReg(['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Devices']);
    for (const line of devOut.split(/\r?\n/)) {
      const m = line.match(/^\s+(.+?)\s+REG_SZ\s+/i);
      if (m) addName(m[1]);
    }

    if (names.length === 0) {
      const base = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Print\\Printers\\';
      const lmOut = await runReg(['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Print\\Printers']);
      for (const line of lmOut.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.toLowerCase().startsWith(base.toLowerCase())) {
          const rest = trimmed.slice(base.length);
          if (rest && !rest.includes('\\')) addName(rest);
        }
      }
    }

    return names.map(name => ({
      name,
      supportsColor: !/^(Fax|OneNote|Microsoft XPS)/i.test(name),
      isDefault: Boolean(defaultName && name.toLowerCase() === defaultName.toLowerCase())
    }));
  })();
}

async function syncPrinters() {
  try {
    let printers = await detectPrintersViaRegistry();
    if (!printers.length) {
      const res = await runPowerShell(['-Action', 'list'], 60000);
      if (res && Array.isArray(res.printers)) printers = res.printers;
    }
    if (printers.length > 0) {
      localPrinters = printers;
      await request('POST', `${SERVER_URL}/api/agent/printers`, {
        printers,
        host: os.hostname()
      });
      const names = printers.map(p => p.name + (p.isDefault ? ' [Default]' : '')).join(', ');
      console.log(`[Agent] Synced ${printers.length} local printer(s) with server: ${names}`);
    } else {
      console.warn('[Agent] No local printers detected.');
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
      if (job.paperType) {
        psArgs.push('-PaperType', String(job.paperType));
      }
      if (job.printQuality) {
        psArgs.push('-PrintQuality', String(job.printQuality));
      }
      if (typeof job.marginMm === 'number' && job.marginMm >= 0) {
        psArgs.push('-MarginMm', String(job.marginMm));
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

    const paperLabel = job.paperType && job.paperType !== 'plain' ? `, ${job.paperType.replace(/_/g, ' ')}` : '';
    await request('POST', `${SERVER_URL}/api/agent/jobs/${job.id}/report`, {
      ok: true,
      printer: actualPrinter,
      message: `Printed on "${actualPrinter}" (${job.copies} ${job.copies === 1 ? 'copy' : 'copies'}, ${job.colorMode === 'color' ? 'Color' : 'B&W'}${paperLabel}).`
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
    if (res && res.needsPrinterSync) {
      await syncPrinters();
    }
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

/**
 * Minimal, standards-compliant, 100% offline QR Code generator (ISO/IEC 18004).
 * Supports Byte mode (UTF-8), Error Correction Level M, Versions 1–10 (up to 213 bytes).
 * Renders crisp SVG or HTML5 Canvas output for Shop QR Poster & UPI Payment QR codes.
 */
(function (global) {
  'use strict';

  // GF(256) exp/log tables using primitive polynomial 0x11D (285)
  const EXP = new Array(256);
  const LOG = new Array(256);
  for (let i = 0; i < 8; i++) EXP[i] = 1 << i;
  for (let i = 8; i < 256; i++) {
    EXP[i] = EXP[i - 4] ^ EXP[i - 5] ^ EXP[i - 6] ^ EXP[i - 8];
  }
  for (let i = 0; i < 255; i++) LOG[EXP[i]] = i;

  function glog(n) {
    if (n < 1) throw new Error('glog(' + n + ')');
    return LOG[n];
  }
  function gexp(n) {
    while (n < 0) n += 255;
    while (n >= 256) n -= 255;
    return EXP[n];
  }

  function Poly(num, shift) {
    let offset = 0;
    while (offset < num.length && num[offset] === 0) offset++;
    this.num = new Array(num.length - offset + (shift || 0));
    for (let i = 0; i < num.length - offset; i++) this.num[i] = num[i + offset];
    for (let i = num.length - offset; i < this.num.length; i++) this.num[i] = 0;
  }
  Poly.prototype.get = function (i) { return this.num[i]; };
  Poly.prototype.len = function () { return this.num.length; };
  Poly.prototype.mul = function (e) {
    const num = new Array(this.len() + e.len() - 1).fill(0);
    for (let i = 0; i < this.len(); i++) {
      for (let j = 0; j < e.len(); j++) {
        num[i + j] ^= gexp(glog(this.get(i)) + glog(e.get(j)));
      }
    }
    return new Poly(num, 0);
  };
  Poly.prototype.mod = function (e) {
    if (this.len() - e.len() < 0) return this;
    const ratio = glog(this.get(0)) - glog(e.get(0));
    const num = this.num.slice();
    for (let i = 0; i < e.len(); i++) {
      num[i] ^= gexp(glog(e.get(i)) + ratio);
    }
    return new Poly(num, 0).mod(e);
  };

  function getErrorCorrectPolynomial(ecLen) {
    let a = new Poly([1], 0);
    for (let i = 0; i < ecLen; i++) {
      a = a.mul(new Poly([1, gexp(i)], 0));
    }
    return a;
  }

  // Exact RS block specs for Error Correction Level M (index 1..10):
  // Each entry: array of [count, totalCount, dataCount]
  const RS_BLOCKS_M = [
    null,
    [[1, 26, 16]],                           // v1  (max 14 bytes)
    [[1, 44, 28]],                           // v2  (max 26 bytes)
    [[1, 70, 44]],                           // v3  (max 42 bytes)
    [[2, 50, 32]],                           // v4  (max 62 bytes)
    [[2, 67, 43]],                           // v5  (max 84 bytes)
    [[4, 43, 27]],                           // v6  (max 106 bytes)
    [[4, 49, 31]],                           // v7  (max 122 bytes)
    [[2, 60, 38], [2, 61, 39]],              // v8  (max 152 bytes)
    [[3, 58, 36], [2, 59, 37]],              // v9  (max 180 bytes)
    [[4, 69, 43], [1, 70, 44]]               // v10 (max 213 bytes)
  ];

  // Alignment pattern positions per version (ISO 18004 Table E.1)
  const PATTERN_POS = [
    null,
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50]
  ];

  const G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;
  const G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;
  const G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);

  function getBchDigit(data) {
    let digit = 0;
    while (data !== 0) {
      digit++;
      data >>>= 1;
    }
    return digit;
  }

  function getBchTypeInfo(data) {
    let d = data << 10;
    while (getBchDigit(d) - getBchDigit(G15) >= 0) {
      d ^= G15 << (getBchDigit(d) - getBchDigit(G15));
    }
    return ((data << 10) | d) ^ G15_MASK;
  }

  function getBchTypeNumber(data) {
    let d = data << 12;
    while (getBchDigit(d) - getBchDigit(G18) >= 0) {
      d ^= G18 << (getBchDigit(d) - getBchDigit(G18));
    }
    return (data << 12) | d;
  }

  function getRsBlocks(version) {
    const spec = RS_BLOCKS_M[version];
    const blocks = [];
    for (let i = 0; i < spec.length; i++) {
      const [count, totalCount, dataCount] = spec[i];
      for (let j = 0; j < count; j++) {
        blocks.push({ totalCount, dataCount });
      }
    }
    return blocks;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(str));
    }
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }

  function BitBuffer() {
    this.buffer = [];
    this.length = 0;
  }
  BitBuffer.prototype.put = function (num, length) {
    for (let i = 0; i < length; i++) {
      const bit = ((num >>> (length - i - 1)) & 1) === 1;
      const bufIdx = Math.floor(this.length / 8);
      if (this.buffer.length <= bufIdx) this.buffer.push(0);
      if (bit) this.buffer[bufIdx] |= (0x80 >>> (this.length % 8));
      this.length++;
    }
  };

  function chooseVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const blocks = getRsBlocks(v);
      const totalDataBytes = blocks.reduce((s, b) => s + b.dataCount, 0);
      const lenBits = v < 10 ? 8 : 16;
      const headerBits = 4 + lenBits;
      if (headerBits + byteLen * 8 <= totalDataBytes * 8) {
        return v;
      }
    }
    throw new Error('QR data too long (max 213 UTF-8 bytes)');
  }

  function createBytes(bytes, version) {
    const rsBlocks = getRsBlocks(version);
    const totalDataCount = rsBlocks.reduce((s, b) => s + b.dataCount, 0);
    const bb = new BitBuffer();

    // Byte mode indicator: 0100
    bb.put(4, 4);
    bb.put(bytes.length, version < 10 ? 8 : 16);
    for (let i = 0; i < bytes.length; i++) bb.put(bytes[i], 8);

    if (bb.length > totalDataCount * 8) {
      throw new Error('Code length overflow');
    }
    if (bb.length + 4 <= totalDataCount * 8) bb.put(0, 4);
    while (bb.length % 8 !== 0) bb.put(0, 1);

    let padIdx = 0;
    while (bb.length < totalDataCount * 8) {
      bb.put(padIdx % 2 === 0 ? 0xEC : 0x11, 8);
      padIdx++;
    }

    let offset = 0;
    let maxDc = 0;
    let maxEc = 0;
    const dcData = [];
    const ecData = [];

    for (let r = 0; r < rsBlocks.length; r++) {
      const dcCount = rsBlocks[r].dataCount;
      const ecCount = rsBlocks[r].totalCount - dcCount;
      maxDc = Math.max(maxDc, dcCount);
      maxEc = Math.max(maxEc, ecCount);

      const dc = new Array(dcCount);
      for (let i = 0; i < dcCount; i++) dc[i] = 0xff & bb.buffer[i + offset];
      offset += dcCount;
      dcData.push(dc);

      const rsPoly = getErrorCorrectPolynomial(ecCount);
      const rawPoly = new Poly(dc, rsPoly.len() - 1);
      const modPoly = rawPoly.mod(rsPoly);
      const ec = new Array(rsPoly.len() - 1);
      for (let i = 0; i < ec.length; i++) {
        const modIdx = i + modPoly.len() - ec.length;
        ec[i] = modIdx >= 0 ? modPoly.get(modIdx) : 0;
      }
      ecData.push(ec);
    }

    const totalCodeCount = rsBlocks.reduce((s, b) => s + b.totalCount, 0);
    const data = new Array(totalCodeCount);
    let idx = 0;
    for (let i = 0; i < maxDc; i++) {
      for (let r = 0; r < rsBlocks.length; r++) {
        if (i < dcData[r].length) data[idx++] = dcData[r][i];
      }
    }
    for (let i = 0; i < maxEc; i++) {
      for (let r = 0; r < rsBlocks.length; r++) {
        if (i < ecData[r].length) data[idx++] = ecData[r][i];
      }
    }
    return data;
  }

  function getMaskBit(maskPattern, i, j) {
    switch (maskPattern) {
      case 0: return (i + j) % 2 === 0;
      case 1: return i % 2 === 0;
      case 2: return j % 3 === 0;
      case 3: return (i + j) % 3 === 0;
      case 4: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0;
      case 5: return ((i * j) % 2) + ((i * j) % 3) === 0;
      case 6: return (((i * j) % 2) + ((i * j) % 3)) % 2 === 0;
      case 7: return (((i * j) % 3) + ((i + j) % 2)) % 2 === 0;
      default: return false;
    }
  }

  function buildMatrix(version, data, maskPattern) {
    const count = version * 4 + 17;
    const modules = Array.from({ length: count }, () => new Array(count).fill(null));

    function setupProbe(row, col) {
      for (let r = -1; r <= 7; r++) {
        if (row + r <= -1 || count <= row + r) continue;
        for (let c = -1; c <= 7; c++) {
          if (col + c <= -1 || count <= col + c) continue;
          const dark = (0 <= r && r <= 6 && (c === 0 || c === 6)) ||
                       (0 <= c && c <= 6 && (r === 0 || r === 6)) ||
                       (2 <= r && r <= 4 && 2 <= c && c <= 4);
          modules[row + r][col + c] = dark;
        }
      }
    }

    setupProbe(0, 0);
    setupProbe(count - 7, 0);
    setupProbe(0, count - 7);

    // Alignment patterns
    const pos = PATTERN_POS[version];
    for (let i = 0; i < pos.length; i++) {
      for (let j = 0; j < pos.length; j++) {
        const row = pos[i];
        const col = pos[j];
        if (modules[row][col] !== null) continue;
        for (let r = -2; r <= 2; r++) {
          for (let c = -2; c <= 2; c++) {
            modules[row + r][col + c] =
              r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0);
          }
        }
      }
    }

    // Timing patterns
    for (let r = 8; r < count - 8; r++) {
      if (modules[r][6] === null) modules[r][6] = r % 2 === 0;
    }
    for (let c = 8; c < count - 8; c++) {
      if (modules[6][c] === null) modules[6][c] = c % 2 === 0;
    }

    // Format info (EC Level M = 00)
    const formatBits = getBchTypeInfo((0 << 3) | maskPattern);
    for (let i = 0; i < 15; i++) {
      const mod = ((formatBits >> i) & 1) === 1;
      if (i < 6) modules[i][8] = mod;
      else if (i < 8) modules[i + 1][8] = mod;
      else modules[count - 15 + i][8] = mod;

      if (i < 8) modules[8][count - i - 1] = mod;
      else if (i < 9) modules[8][15 - i - 1 + 1] = mod;
      else modules[8][15 - i - 1] = mod;
    }
    // Dark module
    modules[count - 8][8] = true;

    // Version info for v >= 7
    if (version >= 7) {
      const bits = getBchTypeNumber(version);
      for (let i = 0; i < 18; i++) {
        const mod = ((bits >> i) & 1) === 1;
        modules[Math.floor(i / 3)][(i % 3) + count - 8 - 3] = mod;
        modules[(i % 3) + count - 8 - 3][Math.floor(i / 3)] = mod;
      }
    }

    // Map data bits in zigzag order
    let inc = -1;
    let row = count - 1;
    let bitIndex = 7;
    let byteIndex = 0;

    for (let col = count - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      while (true) {
        for (let c = 0; c < 2; c++) {
          if (modules[row][col - c] === null) {
            let dark = false;
            if (byteIndex < data.length) {
              dark = ((data[byteIndex] >>> bitIndex) & 1) === 1;
            }
            if (getMaskBit(maskPattern, row, col - c)) dark = !dark;
            modules[row][col - c] = dark;
            bitIndex--;
            if (bitIndex === -1) {
              byteIndex++;
              bitIndex = 7;
            }
          }
        }
        row += inc;
        if (row < 0 || count <= row) {
          row -= inc;
          inc = -inc;
          break;
        }
      }
    }

    return modules;
  }

  function lostPoint(modules) {
    const count = modules.length;
    let lost = 0;

    // Rule 1: adjacent same-color modules
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) {
        let sameCount = 0;
        const dark = modules[row][col];
        for (let r = -1; r <= 1; r++) {
          if (row + r < 0 || count <= row + r) continue;
          for (let c = -1; c <= 1; c++) {
            if (col + c < 0 || count <= col + c) continue;
            if (r === 0 && c === 0) continue;
            if (dark === modules[row + r][col + c]) sameCount++;
          }
        }
        if (sameCount > 5) lost += 3 + sameCount - 5;
      }
    }

    // Rule 2: 2x2 blocks
    for (let row = 0; row < count - 1; row++) {
      for (let col = 0; col < count - 1; col++) {
        let cnt = 0;
        if (modules[row][col]) cnt++;
        if (modules[row + 1][col]) cnt++;
        if (modules[row][col + 1]) cnt++;
        if (modules[row + 1][col + 1]) cnt++;
        if (cnt === 0 || cnt === 4) lost += 3;
      }
    }

    // Rule 3: finder-like patterns
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count - 6; col++) {
        if (modules[row][col] && !modules[row][col + 1] && modules[row][col + 2] &&
            modules[row][col + 3] && modules[row][col + 4] && !modules[row][col + 5] &&
            modules[row][col + 6]) {
          lost += 40;
        }
      }
    }
    for (let col = 0; col < count; col++) {
      for (let row = 0; row < count - 6; row++) {
        if (modules[row][col] && !modules[row + 1][col] && modules[row + 2][col] &&
            modules[row + 3][col] && modules[row + 4][col] && !modules[row + 5][col] &&
            modules[row + 6][col]) {
          lost += 40;
        }
      }
    }

    // Rule 4: dark/light ratio
    let darkCount = 0;
    for (let col = 0; col < count; col++) {
      for (let row = 0; row < count; row++) {
        if (modules[row][col]) darkCount++;
      }
    }
    const ratio = Math.abs((100 * darkCount) / count / count - 50) / 5;
    lost += ratio * 10;
    return lost;
  }

  function generateMatrix(text) {
    const bytes = utf8Bytes(String(text || ''));
    const version = chooseVersion(bytes.length);
    const data = createBytes(bytes, version);

    let minLost = Infinity;
    let bestMatrix = null;
    for (let mask = 0; mask < 8; mask++) {
      const m = buildMatrix(version, data, mask);
      const p = lostPoint(m);
      if (p < minLost) {
        minLost = p;
        bestMatrix = m;
      }
    }
    return bestMatrix;
  }

  function toSVG(text, size = 240, quietZone = 4, darkColor = '#0f172a', lightColor = '#ffffff') {
    const m = generateMatrix(text);
    const n = m.length;
    const total = n + quietZone * 2;
    let rects = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (m[r][c]) {
          rects += `<rect x="${c + quietZone}" y="${r + quietZone}" width="1" height="1"/>`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${total}" height="${total}" fill="${lightColor}"/><g fill="${darkColor}">${rects}</g></svg>`;
  }

  function renderToElement(el, text, size = 240) {
    if (!el) return;
    el.innerHTML = toSVG(text, size);
  }

  function renderToCanvas(canvas, text, size = 260, quietZone = 4) {
    if (!canvas) return;
    const m = generateMatrix(text);
    const n = m.length;
    const total = n + quietZone * 2;
    const scale = Math.max(2, Math.floor(size / total));
    const dim = total * scale;
    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = '#0f172a';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (m[r][c]) {
          ctx.fillRect((c + quietZone) * scale, (r + quietZone) * scale, scale, scale);
        }
      }
    }
  }

  global.OfflineQR = {
    generateMatrix,
    toSVG,
    renderToElement,
    renderToCanvas
  };
})(window);

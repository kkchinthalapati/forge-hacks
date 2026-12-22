// Zero-dependency pure TypeScript QR Code SVG generator (ISO/IEC 18004).
// Supports byte-mode encoding for Versions 1–6, ECC levels L and M, full mask
// selection with ISO penalty scoring, and dark-on-white SVG output with quiet zone.

export type QrErrorCorrectionLevel = 'L' | 'M';

export interface QrMatrix {
  version: number;
  size: number;
  ecLevel: QrErrorCorrectionLevel;
  mask: number;
  modules: boolean[][];
}

interface VersionSpec {
  version: number;
  size: number;
  totalDataCodewords: number;
  ecCodewordsPerBlock: number;
  numBlocks: number;
  dataCodewordsPerBlock: number;
  alignmentCenters: number[];
  remainderBits: number;
}

// ISO/IEC 18004 Tables 7, 9 & Appendix E for Versions 1–6 (all blocks equal size).
const VERSION_SPECS: Record<QrErrorCorrectionLevel, VersionSpec[]> = {
  L: [
    { version: 1, size: 21, totalDataCodewords: 19, ecCodewordsPerBlock: 7, numBlocks: 1, dataCodewordsPerBlock: 19, alignmentCenters: [], remainderBits: 0 },
    { version: 2, size: 25, totalDataCodewords: 34, ecCodewordsPerBlock: 10, numBlocks: 1, dataCodewordsPerBlock: 34, alignmentCenters: [6, 18], remainderBits: 7 },
    { version: 3, size: 29, totalDataCodewords: 55, ecCodewordsPerBlock: 15, numBlocks: 1, dataCodewordsPerBlock: 55, alignmentCenters: [6, 22], remainderBits: 7 },
    { version: 4, size: 33, totalDataCodewords: 80, ecCodewordsPerBlock: 20, numBlocks: 1, dataCodewordsPerBlock: 80, alignmentCenters: [6, 26], remainderBits: 7 },
    { version: 5, size: 37, totalDataCodewords: 108, ecCodewordsPerBlock: 26, numBlocks: 1, dataCodewordsPerBlock: 108, alignmentCenters: [6, 30], remainderBits: 7 },
    { version: 6, size: 41, totalDataCodewords: 136, ecCodewordsPerBlock: 18, numBlocks: 2, dataCodewordsPerBlock: 68, alignmentCenters: [6, 34], remainderBits: 7 },
  ],
  M: [
    { version: 1, size: 21, totalDataCodewords: 16, ecCodewordsPerBlock: 10, numBlocks: 1, dataCodewordsPerBlock: 16, alignmentCenters: [], remainderBits: 0 },
    { version: 2, size: 25, totalDataCodewords: 28, ecCodewordsPerBlock: 16, numBlocks: 1, dataCodewordsPerBlock: 28, alignmentCenters: [6, 18], remainderBits: 7 },
    { version: 3, size: 29, totalDataCodewords: 44, ecCodewordsPerBlock: 26, numBlocks: 1, dataCodewordsPerBlock: 44, alignmentCenters: [6, 22], remainderBits: 7 },
    { version: 4, size: 33, totalDataCodewords: 64, ecCodewordsPerBlock: 18, numBlocks: 2, dataCodewordsPerBlock: 32, alignmentCenters: [6, 26], remainderBits: 7 },
    { version: 5, size: 37, totalDataCodewords: 86, ecCodewordsPerBlock: 24, numBlocks: 2, dataCodewordsPerBlock: 43, alignmentCenters: [6, 30], remainderBits: 7 },
    { version: 6, size: 41, totalDataCodewords: 108, ecCodewordsPerBlock: 16, numBlocks: 4, dataCodewordsPerBlock: 27, alignmentCenters: [6, 34], remainderBits: 7 },
  ],
};

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const buf = new Uint8Array(data.length + ecCount);
  buf.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = buf[i]!;
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j++) {
      buf[i + j]! ^= gfMul(gen[j]!, coef);
    }
  }
  return buf.slice(data.length);
}

/**
 * Computes the 15-bit ISO/IEC 18004 format information word for an ECC level and mask (0–7).
 * Exported for mathematical verification in tests.
 */
export function computeFormatBits(ecLevel: QrErrorCorrectionLevel, mask: number): number {
  const ecBits = ecLevel === 'L' ? 0b01 : 0b00;
  const data = (ecBits << 3) | (mask & 0b111);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function selectSpec(byteLength: number, ecLevel: QrErrorCorrectionLevel): { spec: VersionSpec; ecLevel: QrErrorCorrectionLevel } {
  // Byte mode header is 4-bit mode (0100) + 8-bit length = 12 bits -> overhead 2 bytes incl. terminator
  const fits = (spec: VersionSpec) => byteLength + 2 <= spec.totalDataCodewords;
  for (const spec of VERSION_SPECS[ecLevel]) {
    if (fits(spec)) return { spec, ecLevel };
  }
  // If caller asked for M and payload fits in V6-L (up to 134 bytes), step down cleanly.
  if (ecLevel === 'M') {
    for (const spec of VERSION_SPECS.L) {
      if (fits(spec)) return { spec, ecLevel: 'L' };
    }
  }
  throw new RangeError(`QR payload too large for Versions 1–6 (${byteLength} bytes; max 134 bytes at ECC L)`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  // Mode indicator: byte mode = 0100
  pushBits(0b0100, 4);
  // Character count indicator (8 bits for Versions 1–9)
  pushBits(bytes.length, 8);
  // Data bytes
  for (const b of bytes) pushBits(b, 8);

  const totalBits = spec.totalDataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const terminator = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(spec.totalDataCodewords);
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | bits[i * 8 + b]!;
    }
    codewords[i] = byte;
  }

  // Pad codewords: 0xEC, 0x11 alternating
  let idx = bits.length / 8;
  let padToggle = 0;
  while (idx < spec.totalDataCodewords) {
    codewords[idx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return codewords;
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.numBlocks; b++) {
    const start = b * spec.dataCodewordsPerBlock;
    const block = data.slice(start, start + spec.dataCodewordsPerBlock);
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, spec.ecCodewordsPerBlock));
  }

  const out: number[] = [];
  for (let i = 0; i < spec.dataCodewordsPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) {
      out.push(dataBlocks[b]![i]!);
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) {
      out.push(ecBlocks[b]![i]!);
    }
  }
  return Uint8Array.from(out);
}

function buildBaseGrid(spec: VersionSpec): { modules: boolean[][]; reserved: boolean[][] } {
  const n = spec.size;
  const modules = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const reserved = Array.from({ length: n }, () => Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    modules[r]![c] = dark;
    reserved[r]![c] = true;
  };

  // Finder patterns (7x7) + 1-module white separator
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(top + dr, left + dc, onBorder || inCenter);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Alignment patterns (5x5), skipping overlaps with finder patterns
  const centers = spec.alignmentCenters;
  for (const cr of centers) {
    for (const cc of centers) {
      if (reserved[cr]![cc]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist === 2 || dist === 0);
        }
      }
    }
  }

  // Dark module (always at row 4*version + 9, col 8)
  setFunc(4 * spec.version + 9, 8, true);

  // Reserve format info cells (values written after mask selection)
  for (let i = 0; i <= 8; i++) {
    if (!reserved[8]![i]) setFunc(8, i, false);
    if (!reserved[i]![8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(n - 1 - i, 8, false);
  }

  return { modules, reserved };
}

function placeDataBits(modules: boolean[][], reserved: boolean[][], codewords: Uint8Array): void {
  const n = modules.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1; // Skip vertical timing pattern column
    for (let i = 0; i < n; i++) {
      const row = upward ? n - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (reserved[row]![c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >> 3]!;
          dark = ((byte >> (7 - (bitIndex & 7))) & 1) === 1;
        }
        modules[row]![c] = dark;
        bitIndex += 1;
      }
    }
    upward = !upward;
  }
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function writeFormatInfo(modules: boolean[][], ecLevel: QrErrorCorrectionLevel, mask: number): void {
  const n = modules.length;
  const bits = computeFormatBits(ecLevel, mask);
  const bit = (i: number) => ((bits >> i) & 1) === 1;

  // Copy 1: around top-left finder
  const coords1: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = coords1[i]!;
    modules[r]![c] = bit(14 - i);
  }

  // Copy 2: bottom-left & top-right
  for (let i = 0; i < 7; i++) {
    modules[n - 1 - i]![8] = bit(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    modules[8]![n - 8 + i] = bit(7 - i);
  }
}

function penaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0;

  // Rule 1: 5+ consecutive same-color modules in row or column
  const scoreLine = (getter: (i: number) => boolean) => {
    let runColor = getter(0);
    let runLen = 1;
    for (let i = 1; i < n; i++) {
      const val = getter(i);
      if (val === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  };
  for (let r = 0; r < n; r++) scoreLine((c) => modules[r]![c]!);
  for (let c = 0; c < n; c++) scoreLine((r) => modules[r]![c]!);

  // Rule 2: 2x2 solid blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r]![c];
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const p1 = [true, false, true, true, true, false, true, false, false, false, false];
  const p2 = [false, false, false, false, true, false, true, true, true, false, true];
  const matchPat = (getter: (i: number) => boolean, start: number, pat: boolean[]) => {
    for (let k = 0; k < pat.length; k++) {
      if (getter(start + k) !== pat[k]) return false;
    }
    return true;
  };
  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      if (matchPat((i) => modules[r]![i]!, c, p1) || matchPat((i) => modules[r]![i]!, c, p2)) score += 40;
    }
  }
  for (let c = 0; c < n; c++) {
    for (let r = 0; r <= n - 11; r++) {
      if (matchPat((i) => modules[i]![c]!, r, p1) || matchPat((i) => modules[i]![c]!, r, p2)) score += 40;
    }
  }

  // Rule 4: balance of dark vs light modules
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r]![c]) darkCount += 1;
    }
  }
  const pct = (darkCount * 100) / (n * n);
  const prev5 = Math.floor(pct / 5) * 5;
  const next5 = prev5 + 5;
  score += Math.min(Math.abs(prev5 - 50), Math.abs(next5 - 50)) * 2;

  return score;
}

export function encodeQrMatrix(text: string, preferredEcLevel: QrErrorCorrectionLevel = 'M'): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const { spec, ecLevel } = selectSpec(bytes.length, preferredEcLevel);
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const stream = interleaveCodewords(dataCodewords, spec);
  const { modules: base, reserved } = buildBaseGrid(spec);
  placeDataBits(base, reserved, stream);

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules = base;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (reserved[r]![c] ? val : maskBit(mask, r, c) ? !val : val)),
    );
    writeFormatInfo(candidate, ecLevel, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size: spec.size,
    ecLevel,
    mask: bestMask,
    modules: bestModules,
  };
}

export interface QrSvgOptions {
  ecLevel?: QrErrorCorrectionLevel;
  quietZone?: number;
  sizePx?: number;
  darkColor?: string;
  lightColor?: string;
}

export function generateQrSvg(text: string, options: QrSvgOptions = {}): string {
  const matrix = encodeQrMatrix(text, options.ecLevel ?? 'M');
  const quiet = Math.max(4, options.quietZone ?? 4);
  const total = matrix.size + quiet * 2;
  const sizePx = Math.max(120, options.sizePx ?? 240);
  const dark = options.darkColor ?? '#000000';
  const light = options.lightColor ?? '#ffffff';

  const parts: string[] = [];
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.modules[r]!;
    let c = 0;
    while (c < matrix.size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < matrix.size && row[c]) c += 1;
      parts.push(`M${start + quiet},${r + quiet}h${c - start}v1h-${c - start}z`);
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" role="img" aria-label="QR invite code">`,
    `<rect width="${total}" height="${total}" fill="${light}"/>`,
    `<path d="${parts.join('')}" fill="${dark}"/>`,
    `</svg>`,
  ].join('');
}

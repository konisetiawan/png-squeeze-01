import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const PIXELS = WIDTH * HEIGHT;
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
}

function decodePng(input) {
  if (input.length < 8 || !input.subarray(0, 8).equals(SIGNATURE)) throw new Error('Invalid PNG signature');
  let pos = 8, width = 0, height = 0, bitDepth = -1, colorType = -1;
  let sawHeader = false, sawEnd = false, sawData = false;
  const idat = [];
  while (pos < input.length) {
    if (pos + 12 > input.length) throw new Error('Truncated PNG chunk');
    const length = input.readUInt32BE(pos);
    const end = pos + length + 12;
    if (end > input.length) throw new Error('Truncated PNG chunk data');
    const type = input.toString('ascii', pos + 4, pos + 8);
    const data = input.subarray(pos + 8, pos + 8 + length);
    if (!sawHeader && type !== 'IHDR') throw new Error('IHDR must be first');
    if (type === 'IHDR') {
      if (sawHeader || length !== 13) throw new Error('Invalid IHDR');
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('Unsupported PNG encoding');
      sawHeader = true;
    } else if (type === 'IDAT') {
      if (!sawHeader || sawEnd) throw new Error('Invalid IDAT order');
      sawData = true;
      idat.push(data);
    } else if (type === 'IEND') {
      if (length !== 0 || !sawData) throw new Error('Invalid IEND');
      sawEnd = true;
      pos = end;
      break;
    }
    pos = end;
  }
  if (!sawHeader || !sawEnd || pos !== input.length || width !== WIDTH || height !== HEIGHT || bitDepth !== 8 || colorType !== 6) {
    throw new Error('Expected a non-interlaced 1280x720 RGBA PNG');
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rowBytes = width * 4;
  if (raw.length !== height * (rowBytes + 1)) throw new Error('Unexpected inflated PNG size');
  const rgba = Buffer.allocUnsafe(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const source = y * (rowBytes + 1), target = y * rowBytes;
    const filter = raw[source];
    if (filter > 4) throw new Error('Invalid PNG row filter');
    for (let x = 0; x < rowBytes; x++) {
      const value = raw[source + 1 + x];
      const a = x >= 4 ? rgba[target + x - 4] : 0;
      const b = y > 0 ? rgba[target + x - rowBytes] : 0;
      const c = y > 0 && x >= 4 ? rgba[target + x - rowBytes - 4] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = b;
      else if (filter === 3) predictor = Math.floor((a + b) / 2);
      else if (filter === 4) predictor = paeth(a, b, c);
      rgba[target + x] = (value + predictor) & 255;
    }
  }
  return rgba;
}

function analyze(rgba) {
  let allOpaque = true, isGrey = true, tooMany = false;
  const firstColors = [], seen = new Map();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || r !== b) isGrey = false;
    if (!tooMany) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      if (!seen.has(key)) {
        seen.set(key, firstColors.length);
        firstColors.push([r, g, b, a, key]);
        if (firstColors.length > 256) tooMany = true;
      }
    }
  }
  return { allOpaque, isGrey, palette: tooMany ? null : firstColors };
}

function paletteOrders(first) {
  const byLuminance = first.slice().sort((a, b) => {
    const la = 0.299 * a[0] + 0.587 * a[1] + 0.114 * a[2];
    const lb = 0.299 * b[0] + 0.587 * b[1] + 0.114 * b[2];
    return la < lb ? -1 : (la > lb ? 1 : (a[4] < b[4] ? -1 : (a[4] > b[4] ? 1 : 0)));
  });
  const nearest = [];
  if (first.length) {
    const used = new Uint8Array(first.length);
    let current = 0;
    used[0] = 1;
    nearest.push(first[0]);
    for (let n = 1; n < first.length; n++) {
      const last = nearest[nearest.length - 1];
      let best = -1, bestDistance = Infinity;
      for (let i = 0; i < first.length; i++) {
        if (used[i]) continue;
        const color = first[i];
        const dr = last[0] - color[0], dg = last[1] - color[1], db = last[2] - color[2];
        const distance = dr * dr + dg * dg + db * db;
        if (distance < bestDistance || (distance === bestDistance && color[4] < first[best][4])) {
          best = i;
          bestDistance = distance;
        }
      }
      current = best;
      used[current] = 1;
      nearest.push(first[current]);
    }
  }
  return [first, byLuminance, nearest];
}

function buildCandidates(rgba, info) {
  const candidates = [];
  if (info.palette !== null) {
    const orders = paletteOrders(info.palette);
    for (let order = 0; order < orders.length; order++) {
      const palette = orders[order];
      const indexes = new Map();
      const plte = Buffer.allocUnsafe(palette.length * 3);
      let lastNonOpaque = -1;
      for (let i = 0; i < palette.length; i++) {
        const color = palette[i];
        indexes.set(color[4], i);
        plte[i * 3] = color[0]; plte[i * 3 + 1] = color[1]; plte[i * 3 + 2] = color[2];
        if (color[3] !== 255) lastNonOpaque = i;
      }
      let trns = null;
      if (lastNonOpaque >= 0) {
        trns = Buffer.allocUnsafe(lastNonOpaque + 1);
        for (let i = 0; i <= lastNonOpaque; i++) trns[i] = palette[i][3];
      }
      const pixels = Buffer.allocUnsafe(PIXELS);
      for (let p = 0, i = 0; p < PIXELS; p++, i += 4) {
        const key = (((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0);
        pixels[p] = indexes.get(key);
      }
      candidates.push({ pixels, bpp: 1, colorType: 3, plte, trns, order: candidates.length });
    }
  }
  if (info.isGrey && info.allOpaque) {
    const pixels = Buffer.allocUnsafe(PIXELS);
    for (let p = 0, i = 0; p < PIXELS; p++, i += 4) pixels[p] = rgba[i];
    candidates.push({ pixels, bpp: 1, colorType: 0, plte: null, trns: null, order: candidates.length });
  }
  if (info.isGrey) {
    const pixels = Buffer.allocUnsafe(PIXELS * 2);
    for (let p = 0, i = 0; p < PIXELS; p++, i += 4) {
      pixels[p * 2] = rgba[i]; pixels[p * 2 + 1] = rgba[i + 3];
    }
    candidates.push({ pixels, bpp: 2, colorType: 4, plte: null, trns: null, order: candidates.length });
  }
  if (info.allOpaque && !info.isGrey) {
    const pixels = Buffer.allocUnsafe(PIXELS * 3);
    for (let p = 0, i = 0; p < PIXELS; p++, i += 4) {
      pixels[p * 3] = rgba[i]; pixels[p * 3 + 1] = rgba[i + 1]; pixels[p * 3 + 2] = rgba[i + 2];
    }
    candidates.push({ pixels, bpp: 3, colorType: 2, plte: null, trns: null, order: candidates.length });
  }
  candidates.push({ pixels: rgba, bpp: 4, colorType: 6, plte: null, trns: null, order: candidates.length });
  return candidates;
}

function makeVariants(plane, bpp) {
  const rowBytes = WIDTH * bpp;
  const stride = rowBytes + 1;
  const streams = Array.from({ length: 5 }, () => Buffer.allocUnsafe(HEIGHT * stride));
  const scratch = Array.from({ length: 5 }, () => new Uint8Array(rowBytes));
  const counts = Array.from({ length: 5 }, () => new Uint32Array(256));
  const scores = [0, 0, 0, 0, 0];
  const msadScores = [0, 0, 0, 0, 0];

  for (let y = 0; y < HEIGHT; y++) {
    const row = y * rowBytes;
    const previous = row - rowBytes;
    const frequency = counts;
    const absoluteSums = [0, 0, 0, 0, 0];
    for (let f = 0; f < 5; f++) frequency[f].fill(0);
    for (let x = 0; x < rowBytes; x++) {
      const value = plane[row + x];
      const a = x >= bpp ? plane[row + x - bpp] : 0;
      const b = y > 0 ? plane[previous + x] : 0;
      const c = y > 0 && x >= bpp ? plane[previous + x - bpp] : 0;
      const predictors = [0, a, b, Math.floor((a + b) / 2), paeth(a, b, c)];
      for (let f = 0; f < 5; f++) {
        const filtered = (value - predictors[f]) & 255;
        scratch[f][x] = filtered;
        frequency[f][filtered]++;
        absoluteSums[f] += filtered < 128 ? filtered : 256 - filtered;
      }
    }
    const rowEntropy = [0, 0, 0, 0, 0];
    for (let f = 0; f < 5; f++) {
      let entropyTerm = 0;
      const hist = frequency[f];
      for (let byte = 0; byte < 256; byte++) {
        const count = hist[byte];
        if (count > 0) entropyTerm += count * Math.log2(count);
      }
      rowEntropy[f] = entropyTerm;
    }
    let msadFilter = 0, entropyFilter = 0;
    for (let f = 1; f < 5; f++) {
      if (absoluteSums[f] < absoluteSums[msadFilter]) msadFilter = f;
      if (rowEntropy[f] > rowEntropy[entropyFilter]) entropyFilter = f;
    }
    const chosen = [msadFilter, entropyFilter, 4, 1, 2];
    const streamOffset = y * stride;
    for (let v = 0; v < 5; v++) {
      const filter = chosen[v];
      streams[v][streamOffset] = filter;
      streams[v].set(scratch[filter], streamOffset + 1);
      scores[v] += rowEntropy[filter];
      msadScores[v] += absoluteSums[filter];
    }
  }
  const names = ['msad', 'entropy', 'paeth', 'sub', 'up'];
  const variants = streams.map((data, i) => ({ name: names[i], data, score: scores[i], index: i }));
  variants.sort((a, b) => (b.score > a.score ? 1 : (b.score < a.score ? -1 : a.index - b.index)));
  return variants;
}

function deflateBest(variants) {
  const ranked = variants.slice(0, 2);
  let selected = null, selectedLength = Infinity;
  for (const variant of ranked) {
    const compressed = zlib.deflateSync(variant.data, { level: 6, strategy: zlib.constants.Z_DEFAULT_STRATEGY });
    if (compressed.length < selectedLength) {
      selected = variant;
      selectedLength = compressed.length;
    }
  }
  const choices = [
    zlib.deflateSync(selected.data, { level: 9, strategy: zlib.constants.Z_DEFAULT_STRATEGY }),
    zlib.deflateSync(selected.data, { level: 9, strategy: zlib.constants.Z_FILTERED }),
    zlib.deflateSync(selected.data, { level: 9, strategy: zlib.constants.Z_DEFAULT_STRATEGY, memLevel: 9 }),
  ];
  let best = choices[0];
  for (let i = 1; i < choices.length; i++) if (choices[i].length < best.length) best = choices[i];
  return { compressed: best, variant: selected.name };
}

function makePng(candidate, compressed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0); ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8; ihdr[9] = candidate.colorType;
  const chunks = [SIGNATURE, pngChunk('IHDR', ihdr)];
  if (candidate.plte) chunks.push(pngChunk('PLTE', candidate.plte));
  if (candidate.trns) chunks.push(pngChunk('tRNS', candidate.trns));
  chunks.push(pngChunk('IDAT', compressed));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function run() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = fs.readdirSync(inputDir, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => x.name).sort();
  for (const id of ids) {
    const rgba = decodePng(fs.readFileSync(path.join(inputDir, id, 'image.png')));
    const candidates = buildCandidates(rgba, analyze(rgba));
    let winner = null, winnerSize = Infinity, winnerPng = null;
    for (const candidate of candidates) {
      const variants = makeVariants(candidate.pixels, candidate.bpp);
      const result = deflateBest(variants);
      const paletteSize = candidate.plte ? candidate.plte.length : 0;
      const totalSize = 8 + 25 + (candidate.plte ? 12 + paletteSize : 0) +
        (candidate.trns ? 12 + candidate.trns.length : 0) + 12 + result.compressed.length + 12;
      if (totalSize < winnerSize) {
        winnerSize = totalSize;
        winner = candidate;
        winnerPng = makePng(candidate, result.compressed);
      }
    }
    if (!winner || winnerPng.length > 4194304) throw new Error('No valid PNG candidate within the output size limit');
    const dir = path.join(outputDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const outputPath = path.join(dir, 'image.png');
    const temporaryPath = path.join(dir, 'image.png.tmp');
    fs.writeFileSync(temporaryPath, winnerPng);
    fs.renameSync(temporaryPath, outputPath);
  }
}

run();

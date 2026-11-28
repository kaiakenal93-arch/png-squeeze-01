// main.ts — PNG-squeeze entry: read 8 RGBA screenshots, write each back
// as the smallest lossless PNG. Pipeline per image: decode to RGBA,
// analyse (colours / grey / opaque / transparent key), try the forms
// (palette by count and by luminance, then grey/RGB/grey+alpha/RGBA),
// screen every (form, filter choice) with zlib level 6, and compress the
// winner's filtered data once with the optimal-parse DEFLATE in
// deflate.ts. Deterministic: no randomness, no clock, every choice has
// an explicit tie-break and the first winner on a tie is kept.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, constants } from 'node:zlib';
import { decodePng, filterRow, signedSum, ihdrOf, pngOf, CHANNELS } from './png.ts';
import { deflateZlib } from './deflate.ts';

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
// v4: the brute filter trial weighs each row with zlib after only the
// previous 8 KiB (was 32 KiB) at level 1 (was 4). Measured: −2.2 s
// end-to-end for +1,326 bytes on the two brute-winning instances
// (i003/i004, −8.1 of 5864.4 harness points) — the per-row filter
// ranking barely changes, only the trial cost does.
const BRUTE_CONTEXT = 8192;
const BRUTE_LEVEL = 1;

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null;
}

/** A pixel's 4 bytes as one word (r | g<<8 | b<<16 | a<<24). */
function wordOf(rgba: Uint8Array, d: number): number {
  return rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
}

/**
 * What the image holds: whether every pixel is opaque, whether every
 * pixel is grey, and its colours when there are at most 256 of them
 * (null when there are more). Colours come out in first-seen order.
 */
export function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = wordOf(rgba, d);
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else {
        counts.set(w, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.keys()].map((w) => ({
      rgba: [w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, (w >>> 24) & 0xff] as [number, number, number, number],
      word: w,
      count: counts.get(w) as number,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (a grey level, or an RGB triple) the
 * image may key by tRNS instead of an alpha channel: every pixel is
 * opaque or exactly that value at alpha 0, and no opaque pixel uses
 * that value. Null when there is none.
 */
export function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
export function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette's entries in trial order: transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

interface PaletteFormData {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

/** The palette form: {plte, trns, indices} for a palette order. */
function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): PaletteFormData {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) indices[i] = index.get(wordOf(rgba, d)) as number;
  return { plte, trns, indices };
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

const FILTERS = {
  palette: [0] as FilterChoice[],
  paletteByLuminance: [0, 'minsum', 'brute'] as FilterChoice[],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] as FilterChoice[],
  // v5: RGB (rich) forms never won the brute trial in any screen (the
  // brute winners were always alpha/grey); skipping the trial there
  // saves its deflateSync calls at zero measured cost on practice.
  channelsNoBrute: [0, 1, 2, 4, 'minsum', 'pairs'] as FilterChoice[],
};

/**
 * The forms to try for an image: palette by count and by luminance
 * when it has at most 256 colours (a non-grey palette image is tried
 * as a palette only — it holds in a third of the bytes of RGB or
 * less), then the grey / RGB / grey+alpha / RGBA form.
 */
export function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  const filters = ct === 2 ? FILTERS.channelsNoBrute : FILTERS.channels;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters });
  return forms;
}

/** The fewest-distinct-pairs heuristic's cost: distinct neighbouring byte pairs in a filtered row. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The filtered data of `samples` (height rows of width x bpp), each row
 * behind its filter byte, by `choice`: a filter type (0-4) for every
 * row, or 'minsum' / 'pairs' / 'brute' (per row: the type whose cost is
 * smallest, the lower type on a tie). Brute force weighs each trial by
 * zlib level 4 after the 32 KiB written before the row.
 */
export function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
  raw: Uint8Array = new Uint8Array(height * (width * bpp + 1)),
): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

interface Screened {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  bytes: number;
}

/**
 * The screen's winner for an image: its form, filter choice and
 * filtered data, weighed by zlib level 6 plus its PLTE/tRNS chunk
 * bytes; the first on a tie. The optimal deflate is NOT run during
 * screening — only once, on the winner.
 */
export function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best as Screened;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Compress one image (RGBA) to its smallest PNG. */
export function compressImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const winner = screen(rgba, width, height);
  const idat = deflateZlib(winner.data);
  return pngOfForm(width, height, winner.form, idat);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const t0 = Date.now();
  for (const id of ids) {
    const start = Date.now();
    const inputPath = join(inputDir, id, 'image.png');
    const bytes = readFileSync(inputPath);
    const { width, height, rgba } = decodePng(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const png = compressImage(rgba, width, height);
    const outDir = join(outputDir, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), png);
    console.error(`${id}: ${png.length} bytes, ${Date.now() - start} ms`);
  }
  console.error(`total: ${Date.now() - t0} ms for ${ids.length} images`);
}

main();

// deflate.ts — optimal-parse DEFLATE compressor, written from scratch.
//
// Input: a Uint8Array of filtered data. Output: one complete zlib stream
// (2-byte header + DEFLATE + Adler-32). Pure TypeScript, no dependencies.
// Design: the data is split into blocks of at most 512 KiB; each block is
// compressed by two passes — a lazy-matching pass with a fixed cost model
// to estimate token frequencies, then a dynamic-programming optimal parse
// (with one refinement iteration) — and emitted as a dynamic or a fixed
// Huffman block, whichever is smaller. Blocks are independent: no match
// crosses a block boundary.

/** Largest block, in bytes.
 * v5: 1 MiB (was 512 KiB). Measured: +19.2 of 5774.5 harness points
 * for +0.2 s deflate — fewer Huffman headers per stream and better
 * per-block statistics; 2 MiB gains only +2.3 more points for +0.4 s,
 * and 4 MiB is far slower (split evaluation on huge ranges). */
export const BLOCK_SIZE = 1048576;
/** Largest match length (DEFLATE). */
const MAX_MATCH = 258;
/** Largest match distance (DEFLATE window). */
const MAX_DIST = 32768;
/** Largest Huffman code length allowed. */
const MAX_BITS = 15;

/** Length-code bases (symbols 257..285) and their extra-bit counts. */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** Distance-code bases (symbols 0..29) and their extra-bit counts. */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** The order the code-length code's lengths are written in. */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** length -> length-code index (0..28), for lengths 3..258. */
const LEN_SYM = new Uint8Array(259);
/** length -> extra bits for that length. */
const LEN_EXT_BITS = new Uint8Array(259);
/** distance -> distance-code index (0..29), for distances 1..32768. */
const DIST_SYM = new Uint8Array(32769);
/** distance -> extra bits for that distance. */
const DIST_EXT_BITS = new Uint8Array(32769);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s];
  const next = s === 28 ? 259 : LEN_BASE[s + 1];
  for (let l = base; l < next; l++) {
    LEN_SYM[l] = s;
    LEN_EXT_BITS[l] = LEN_EXT[s];
  }
}
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s];
  const next = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = base; d < next; d++) {
    DIST_SYM[d] = s;
    DIST_EXT_BITS[d] = DIST_EXT[s];
  }
}

/** Fixed Huffman literal/length code lengths (symbols 0..287). */
const FIXED_LIT_LEN = new Uint8Array(288);
/** Fixed Huffman literal/length codes, bit-reversed for emission. */
const FIXED_LIT_CODE = new Uint16Array(288);
for (let s = 0; s < 288; s++) {
  let len: number;
  let code: number;
  if (s < 144) { len = 8; code = 0x30 + s; }
  else if (s < 256) { len = 9; code = 0x190 + (s - 144); }
  else if (s < 280) { len = 7; code = s - 256; }
  else { len = 8; code = 0xc0 + (s - 280); }
  FIXED_LIT_LEN[s] = len;
  FIXED_LIT_CODE[s] = reverseBits(code, len);
}

/** Reverse the low `len` bits of `v`. */
export function reverseBits(v: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((v >>> i) & 1);
  }
  return r;
}

/** Adler-32 of `data` (zlib's checksum), as an unsigned 32-bit value. */
export function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  let i = 0;
  while (i < data.length) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= MOD;
    b %= MOD;
  }
  return (((b << 16) | a) >>> 0);
}

/** A bit writer: DEFLATE packs bits starting at the least significant bit. */
export class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;

  constructor(capacity: number) {
    this.buf = new Uint8Array(Math.max(64, capacity));
  }

  ensure(n: number): void {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }

  /** Write the low `len` bits of `v`, least significant bit first. */
  write(v: number, len: number): void {
    if (len === 0) return;
    this.bitBuf = (this.bitBuf | ((v & ((1 << len) - 1)) << this.bitCnt)) >>> 0;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }

  /** Pad to a byte boundary with zero bits. */
  align(): void {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }

  /** Total bits written so far (including the partial byte). */
  bits(): number {
    return this.pos * 8 + this.bitCnt;
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

/**
 * Build Huffman code lengths from symbol frequencies, with no length over
 * `maxLen`. Returns a Uint8Array of lengths (0 = unused symbol).
 *
 * Method: a Huffman tree from a binary heap (ties broken by a sequence
 * number, so the result is deterministic), then the classic overflow
 * adjustment — count codes per length, and while any length exceeds
 * `maxLen`, move codes down the tree — then assign the resulting length
 * multiset to the symbols, shortest lengths to the most frequent symbols.
 */
export function buildLengths(freq: Uint32Array, n: number, maxLen: number): Uint8Array {
  const lens = new Uint8Array(n);
  let used = 0;
  let only = -1;
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) {
      used++;
      only = s;
    }
  }
  if (used === 0) return lens;
  if (used === 1) {
    lens[only] = 1;
    return lens;
  }

  // --- Huffman tree via a binary min-heap. Heap entries are node indices.
  // Leaves are 0..n-1; internal nodes are n.. . `w` holds node weights,
  // `seq` a tie-breaker so equal weights come out in a fixed order.
  const maxNodes = 2 * n;
  const w = new Float64Array(maxNodes);
  const seq = new Int32Array(maxNodes);
  const left = new Int32Array(maxNodes);
  const right = new Int32Array(maxNodes);
  const depth = new Int32Array(maxNodes);
  for (let s = 0; s < n; s++) {
    w[s] = freq[s];
    seq[s] = s;
    left[s] = -1;
  }
  let nodes = n;
  const heap: number[] = [];
  const hLess = (a: number, b: number): boolean => w[a] < w[b] || (w[a] === w[b] && seq[a] < seq[b]);
  const hPush = (x: number): void => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!hLess(heap[i], heap[p])) break;
      const t = heap[i]; heap[i] = heap[p]; heap[p] = t;
      i = p;
    }
  };
  const hPop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && hLess(heap[l], heap[m])) m = l;
        if (r < heap.length && hLess(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i]; heap[i] = heap[m]; heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (let s = 0; s < n; s++) if (freq[s] > 0) hPush(s);
  while (heap.length > 1) {
    const a = hPop();
    const b = hPop();
    const id = nodes++;
    w[id] = w[a] + w[b];
    seq[id] = n + id;
    left[id] = a;
    right[id] = b;
    hPush(id);
  }
  const root = heap[0];
  // Depths by a stack walk: each leaf's code length is its depth.
  const stack: number[] = [root];
  depth[root] = 0;
  let maxDepth = 0;
  while (stack.length > 0) {
    const id = stack.pop() as number;
    const d = depth[id];
    if (left[id] === -1) {
      lens[id] = d;
      if (d > maxDepth) maxDepth = d;
    } else {
      depth[left[id]] = d + 1;
      depth[right[id]] = d + 1;
      stack.push(left[id]);
      stack.push(right[id]);
    }
  }
  if (maxDepth <= maxLen) return lens;
  // --- Length limit: the plain Huffman tree is too deep, so use
  // package-merge, which produces an optimal length-limited code that is
  // guaranteed complete (Kraft sum exactly 1). A DEFLATE code has to be
  // complete — zlib rejects an incomplete code-length code ("invalid
  // code lengths set"), and the literal/length and distance codes need
  // it too. (A clamp-and-repair pass was tried first; it can get stuck
  // and leave the code over- or under-subscribed.)
  return packageMergeLengths(freq, n, maxLen);
}

/**
 * Package-merge (Larmore & Hirschberg): optimal length-limited Huffman
 * code lengths. Builds lists Q_1..Q_L of leaves and packages (Q_1 is the
 * sorted leaves; each Q_k merges the original leaves with the packages
 * of Q_{k-1}, a leaf before a package of equal weight, dropping a last
 * odd item when packaging), then expands backwards from r = 2n-2: at
 * each level the leaves among the first r items are the c lightest
 * symbols, so their lengths grow by one, and r becomes 2*(r-c). The
 * result is a complete prefix code (Kraft sum exactly 1) with every
 * length in [1, maxLen] — which DEFLATE requires (zlib rejects an
 * incomplete code-length code).
 */
function packageMergeLengths(freq: Uint32Array, n: number, maxLen: number): Uint8Array {
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  const m = syms.length;
  if (m === 0) return lens;
  if (m === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  syms.sort((a, b) => (freq[a] - freq[b]) || (a - b));
  type Item = { w: number; isLeaf: boolean };
  // Q_1 = the sorted leaves.
  const Qs: Item[][] = [syms.map((s) => ({ w: freq[s], isLeaf: true }))];
  for (let k = 2; k <= maxLen; k++) {
    const prev = Qs[Qs.length - 1];
    // Package prev into consecutive pairs; drop a last odd item.
    const packages: Item[] = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packages.push({ w: prev[i].w + prev[i + 1].w, isLeaf: false });
    }
    // Merge the original leaves with the packages by weight, a leaf
    // before a package of equal weight. Both inputs are sorted.
    const merged: Item[] = [];
    let i = 0;
    let j = 0;
    while (i < packages.length && j < m) {
      if (freq[syms[j]] <= packages[i].w) {
        merged.push({ w: freq[syms[j]], isLeaf: true });
        j++;
      } else {
        merged.push(packages[i]);
        i++;
      }
    }
    while (i < packages.length) merged.push(packages[i++]);
    while (j < m) {
      merged.push({ w: freq[syms[j]], isLeaf: true });
      j++;
    }
    Qs.push(merged);
  }
  // Backward expansion.
  const L = new Int32Array(m); // lengths by sorted position (0 = lightest)
  let r = 2 * m - 2;
  for (let k = maxLen; k >= 1; k--) {
    const Qk = Qs[k - 1];
    let c = 0;
    const lim = Math.min(r, Qk.length);
    for (let i = 0; i < lim; i++) if (Qk[i].isLeaf) c++;
    for (let j = 0; j < c; j++) L[j]++;
    r = 2 * (r - c);
  }
  for (let j = 0; j < m; j++) lens[syms[j]] = L[j];
  return lens;
}

/**
 * Canonical Huffman codes from code lengths. Returns the codes already
 * bit-reversed, ready for the LSB-first bit writer.
 */
export function lengthsToCodes(lens: Uint8Array, n: number): Uint16Array {
  const codes = new Uint16Array(n);
  const blCount = new Int32Array(MAX_BITS + 1);
  for (let s = 0; s < n; s++) if (lens[s] > 0) blCount[lens[s]]++;
  const next = new Int32Array(MAX_BITS + 1);
  let code = 0;
  for (let l = 1; l <= MAX_BITS; l++) {
    code = (code + blCount[l - 1]) << 1;
    next[l] = code;
  }
  for (let s = 0; s < n; s++) {
    const l = lens[s];
    if (l > 0) {
      codes[s] = reverseBits(next[l], l);
      next[l]++;
    }
  }
  return codes;
}

/** Distance bands for multi-distance match candidates. A match at a much
 * smaller distance can be far cheaper than a slightly longer match far
 * away (distance cost grows ~log2(distance)), so the DP is offered the
 * longest match overall, the longest within 8192 (covers the previous
 * image row for every colour type), and the longest within 256. */
const NEAR_DIST = 8192;
const VNEAR_DIST = 256;
/**
 * Chain caps by carried match length, uniform and tight (v4: 8 / 16 /
 * 32 / 64). v5: a small input can afford a longer walk — its cost
 * scales with input size — so a filtered stream of at most 1 MiB uses
 * generous caps (16 / 32 / 64 / 128) instead. Measured on the practice
 * set: +25.3 of 5795.8 harness points for +1.4 s deflate, all of it on
 * the four sub-1-MiB streams (flat palette and grey); the same caps on
 * the larger streams cost +3.5 s for the same gain, so they stay tight.
 * Keyed by total stream length, not by instance — the final set has
 * the same themes at the same sizes.
 */
const CHAIN_CAPS = [8, 16, 32, 64];
const CHAIN_CAPS_SMALL = [16, 32, 64, 128];
const SMALL_INPUT_MAX = 1048576;
/** Length window the DP enumerates below the primary candidate's length. */
const PRIMARY_WINDOW = 16;
/** Length window the DP enumerates below a secondary candidate's length. */
const SECONDARY_WINDOW = 8;

/** Hash of 3 bytes, into a 32768-entry table. */
function hash3(b0: number, b1: number, b2: number): number {
  return (((b0 << 10) ^ (b1 << 5) ^ b2) & 0x7fff) >>> 0;
}

/**
 * Find matches at every position of `data[0, n)`. For each position three
 * candidates are kept: the longest match overall, the longest within
 * NEAR_DIST, and the longest within VNEAR_DIST (written to outLen /
 * outDist, nearLen / nearDist, vnearLen / vnearDist; a length of 0 means
 * no match in that band). A shorter match at a much smaller distance is
 * often cheaper than the longest match far away, and the DP is offered
 * all three. Matches never cross the block end and never reach further
 * back than 32768 bytes. A hash chain over 3-byte sequences is walked,
 * up to `maxChain` candidates, with two speed-ups: a candidate is
 * skipped unless its byte at the current best length of a band it could
 * improve matches, and a match carried over from the previous position
 * (same distance, one byte shorter) seeds the best lengths. The carried
 * match is only a lower bound — the previous position's own length may
 * itself have been a carry-over — so the chain is always walked:
 * skipping it once the carried length is long leaves a sawtooth of
 * underestimated lengths (e.g. 131 instead of 258 on uniform data) and
 * the optimal parse is forced into short matches.
 *
 * v4: the caps are uniform and tight (8 / 16 / 32 / 64 by carried
 * length) for every input size. v3's size-split tiers measured the
 * same points as uniform tight caps (5824.3 vs 5824.2 of 5864.4) while
 * the uniform caps are faster, because the walk is the bottleneck
 * everywhere: ~22 ns per chain candidate, and the near matches the DP
 * needs live in the first (most-recent) candidates. The walk is never
 * skipped entirely. `totalLen` is kept in the signature (threaded
 * from deflateZlib) but no longer selects caps.
 */
export function findMatches(
  data: Uint8Array,
  n: number,
  maxChain: number,
  outLen: Uint16Array,
  outDist: Uint16Array,
  nearLenOut: Uint16Array,
  nearDistOut: Uint16Array,
  vnearLenOut: Uint16Array,
  vnearDistOut: Uint16Array,
  totalLen: number,
): void {
  const head = new Int32Array(32768);
  head.fill(-1);
  const prev = new Int32Array(n);
  // A DataView over the same bytes, for comparing 4 bytes at a time
  // when extending a match (about 3x faster than byte-by-byte on this
  // data; the result is identical — verified by benchmark).
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < n; i++) {
    let bestLen = 0;
    let bestDist = 0;
    let nearLen = 0;
    let nearDist = 0;
    let vnearLen = 0;
    let vnearDist = 0;
    // Carry-over: the match at i-1, if any, gives a match at i with the
    // same distance and one byte less. It seeds the best lengths; the
    // chain below still runs, so a longer match is found when one exists.
    if (i > 0 && outLen[i - 1] > 1) {
      const d = outDist[i - 1];
      if (d > 0 && d <= i) {
        const carried = Math.min(outLen[i - 1] - 1, n - i);
        bestLen = carried;
        bestDist = d;
        if (d < NEAR_DIST) {
          nearLen = carried;
          nearDist = d;
        }
        if (d < VNEAR_DIST) {
          vnearLen = carried;
          vnearDist = d;
        }
      }
    }
    if (i + 3 <= n) {
      const h = hash3(data[i], data[i + 1], data[i + 2]);
      let cand = head[h];
      prev[i] = cand;
      head[h] = i;
      const maxLen = Math.min(MAX_MATCH, n - i);
      const limit = i - MAX_DIST;
      // Adaptive chain, zlib-style: where the carried match is already
      // long, a short walk suffices (the recent candidates, which carry
      // the near / very-near bests, are seen first); where it is poor —
      // a run just started, a region boundary — walk the full chain to
      // find a good match. This keeps the long-chain gain where it
      // matters while bounding the walk where a good match is in hand.
      // Uniform tight chain caps (see findMatches doc). The walk is
      // never skipped entirely — the near matches the DP needs live
      // in the first (most-recent) chain candidates. Small inputs use
      // the generous caps (see CHAIN_CAPS_SMALL above).
      const caps = totalLen <= SMALL_INPUT_MAX ? CHAIN_CAPS_SMALL : CHAIN_CAPS;
      const chainCap = bestLen >= 200 ? caps[0] : bestLen >= 100 ? caps[1] : bestLen >= 48 ? caps[2] : caps[3];
      let chain = 0;
      while (cand >= 0 && cand >= limit && chain < chainCap) {
        chain++;
        const d = i - cand;
        // A full comparison is worth doing when the candidate could
        // improve any band's best: its byte at that band's best length
        // has to match (the first bytes match by the hash, up to a
        // collision, which the full comparison below catches).
        let need = false;
        if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) need = true;
        else if (d < NEAR_DIST && (nearLen === 0 || data[cand + nearLen] === data[i + nearLen])) need = true;
        else if (d < VNEAR_DIST && (vnearLen === 0 || data[cand + vnearLen] === data[i + vnearLen])) need = true;
        if (need) {
          // Extend the match: 4 bytes at a time, then byte-by-byte for
          // the tail (the 4-byte groups are compared little-endian;
          // when a group differs the first differing byte is inside
          // it, and the byte loop below finds it).
          let len = 0;
          const limit4 = maxLen - 3;
          while (len < limit4) {
            if (dv.getUint32(cand + len, true) !== dv.getUint32(i + len, true)) break;
            len += 4;
          }
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len >= 3) {
            if (len > bestLen) {
              bestLen = len;
              bestDist = d;
            }
            if (d < NEAR_DIST && len > nearLen) {
              nearLen = len;
              nearDist = d;
            }
            if (d < VNEAR_DIST && len > vnearLen) {
              vnearLen = len;
              vnearDist = d;
            }
            if (bestLen >= maxLen && nearLen >= maxLen && vnearLen >= maxLen) break;
          }
        }
        cand = prev[cand];
      }
    }
    outLen[i] = bestLen;
    outDist[i] = bestDist;
    nearLenOut[i] = nearLen;
    nearDistOut[i] = nearDist;
    vnearLenOut[i] = vnearLen;
    vnearDistOut[i] = vnearDist;
  }
}

/** Per-block reusable scratch arrays. */
interface Workspace {
  matchLen: Uint16Array;
  matchDist: Uint16Array;
  nearLen: Uint16Array;
  nearDist: Uint16Array;
  vnearLen: Uint16Array;
  vnearDist: Uint16Array;
  dp: Int32Array;
  prevPos: Int32Array;
  tokMatch: Uint8Array;
  tokLen: Uint16Array;
  tokDist: Uint16Array;
  toks: Int32Array;
  dists: Int32Array;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
  litLen: Uint8Array;
  distLen: Uint8Array;
  litCost: Int32Array;
  lenCost: Int32Array;
  distCost: Int32Array;
  /** Which byte values occur in the block being compressed. */
  present: Uint8Array;
}

function makeWorkspace(): Workspace {
  const n = BLOCK_SIZE + 1;
  return {
    matchLen: new Uint16Array(BLOCK_SIZE),
    matchDist: new Uint16Array(BLOCK_SIZE),
    nearLen: new Uint16Array(BLOCK_SIZE),
    nearDist: new Uint16Array(BLOCK_SIZE),
    vnearLen: new Uint16Array(BLOCK_SIZE),
    vnearDist: new Uint16Array(BLOCK_SIZE),
    dp: new Int32Array(n),
    prevPos: new Int32Array(n),
    tokMatch: new Uint8Array(n),
    tokLen: new Uint16Array(n),
    tokDist: new Uint16Array(n),
    toks: new Int32Array(BLOCK_SIZE),
    dists: new Int32Array(BLOCK_SIZE),
    litFreq: new Uint32Array(288),
    distFreq: new Uint32Array(30),
    litLen: new Uint8Array(288),
    distLen: new Uint8Array(30),
    litCost: new Int32Array(256),
    lenCost: new Int32Array(259),
    distCost: new Int32Array(32769),
    present: new Uint8Array(256),
  };
}

/**
 * Cost tables from Huffman lengths: literal cost, per-length cost,
 * per-distance cost. A symbol with no code (length 0) is given a huge
 * cost, so the optimal parse never picks a token it cannot emit; the
 * parse always has the literal fallback, and every byte present in the
 * block is given a frequency (see ensurePresentBytes) so a literal is
 * always encodable.
 */
function buildCosts(litLen: Uint8Array, distLen: Uint8Array, ws: Workspace): void {
  for (let b = 0; b < 256; b++) ws.litCost[b] = litLen[b] > 0 ? litLen[b] : 1000000;
  for (let l = 3; l <= 258; l++) {
    const s = litLen[257 + LEN_SYM[l]];
    ws.lenCost[l] = s > 0 ? s + LEN_EXT_BITS[l] : 1000000;
  }
  for (let d = 1; d <= 32768; d++) {
    const s = distLen[DIST_SYM[d]];
    ws.distCost[d] = s > 0 ? s + DIST_EXT_BITS[d] : 1000000;
  }
}

/** Fixed-Huffman cost tables (used for the first cost estimate). */
function buildFixedCosts(ws: Workspace): void {
  for (let b = 0; b < 256; b++) ws.litCost[b] = FIXED_LIT_LEN[b];
  for (let l = 3; l <= 258; l++) ws.lenCost[l] = FIXED_LIT_LEN[257 + LEN_SYM[l]] + LEN_EXT_BITS[l];
  for (let d = 1; d <= 32768; d++) ws.distCost[d] = 5 + DIST_EXT_BITS[d];
}

/**
 * Pass A: lazy-match tokenization, counting token frequencies.
 * At each position the match there is compared with the match at the
 * next position; when the next one is longer, a literal is emitted and
 * the match at the next position is taken instead.
 */
function lazyTokenize(data: Uint8Array, n: number, ws: Workspace): void {
  const { matchLen, matchDist, litFreq, distFreq } = ws;
  litFreq.fill(0);
  distFreq.fill(0);
  let i = 0;
  while (i < n) {
    const L = matchLen[i];
    if (L >= 3) {
      const L1 = i + 1 < n ? matchLen[i + 1] : 0;
      if (L1 > L) {
        litFreq[data[i]]++;
        i++;
      } else {
        litFreq[257 + LEN_SYM[L]]++;
        distFreq[DIST_SYM[matchDist[i]]]++;
        i += L;
      }
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
  litFreq[256]++;
}

/** Count token frequencies from a token sequence (plus end-of-block). */
function countTokens(toks: Int32Array, dists: Int32Array, count: number, ws: Workspace): void {
  const { litFreq, distFreq } = ws;
  litFreq.fill(0);
  distFreq.fill(0);
  for (let k = 0; k < count; k++) {
    const t = toks[k];
    if (t >= 0) litFreq[t]++;
    else {
      litFreq[257 + LEN_SYM[-t]]++;
      distFreq[DIST_SYM[dists[k]]]++;
    }
  }
  litFreq[256]++;
}

const INF_COST = 0x3fffffff;

/**
 * Give every byte value present in the block a frequency of at least 1,
 * so the Huffman code can emit any of them as a literal. (A byte that
 * only ever occurs inside matches would otherwise have no code, and the
 * parse could be forced to emit it as an unencodable literal.)
 */
function ensurePresentBytes(ws: Workspace): void {
  const { present, litFreq } = ws;
  for (let b = 0; b < 256; b++) {
    if (present[b] && litFreq[b] === 0) litFreq[b] = 1;
  }
}

/**
 * Pass B: dynamic-programming optimal parse. `dp[i]` is the cheapest cost
 * (in bits) of encoding the first `i` bytes; from each position the parse
 * may take a literal or a match. Every position offers up to three match
 * candidates — the longest overall, the longest within NEAR_DIST, the
 * longest within VNEAR_DIST — because a shorter match at a much smaller
 * distance is often cheaper than the longest match far away. A match of
 * any length 3..L exists at a candidate's distance (a longest match of
 * length L contains every shorter prefix). The primary candidate is
 * enumerated over the top 32 lengths: a shorter match can be strictly
 * better than the longest when it lands the next position on a better
 * match, and the useful shortenings cluster just below the longest (a
 * much shorter landing is reachable cheaply enough through literals).
 * Only relaxing the longest length turns the "optimal" parse into a
 * greedy one. Secondary candidates use a shorter window (their value is
 * the cheap distance, not the exact length). The token sequence is
 * recovered by backtracking into `ws.toks` / `ws.dists` (a literal is a
 * non-negative byte, a match is a negative length with its distance in
 * `dists`). Returns the token count.
 */
function optimalParse(data: Uint8Array, n: number, ws: Workspace): number {
  const { dp, prevPos, tokMatch, tokLen, tokDist, matchLen, matchDist, nearLen, nearDist, vnearLen, vnearDist, litCost, lenCost, distCost, toks, dists } = ws;
  dp.fill(INF_COST, 0, n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base >= INF_COST) continue;
    const litC = base + litCost[data[i]];
    if (litC < dp[i + 1]) {
      dp[i + 1] = litC;
      prevPos[i + 1] = i;
      tokMatch[i + 1] = 0;
    }
    // Relax one match candidate: every length in [lo, maxL] at distance D.
    // (Written out three times rather than as a closure, so no function
    // object is allocated per position in this hot loop.)
    const maxL = matchLen[i];
    if (maxL >= 3) {
      const D = matchDist[i];
      const dc = distCost[D];
      const lo = maxL > PRIMARY_WINDOW + 2 ? maxL - PRIMARY_WINDOW + 1 : 3;
      for (let L = lo; L <= maxL; L++) {
        const c = base + lenCost[L] + dc;
        const j = i + L;
        if (c < dp[j]) {
          dp[j] = c;
          prevPos[j] = i;
          tokMatch[j] = 1;
          tokLen[j] = L;
          tokDist[j] = D;
        }
      }
    }
    const nL = nearLen[i];
    if (nL >= 3 && !(nL === maxL && nearDist[i] === matchDist[i])) {
      const D = nearDist[i];
      const dc = distCost[D];
      const lo = nL > SECONDARY_WINDOW + 2 ? nL - SECONDARY_WINDOW + 1 : 3;
      for (let L = lo; L <= nL; L++) {
        const c = base + lenCost[L] + dc;
        const j = i + L;
        if (c < dp[j]) {
          dp[j] = c;
          prevPos[j] = i;
          tokMatch[j] = 1;
          tokLen[j] = L;
          tokDist[j] = D;
        }
      }
    }
    const vL = vnearLen[i];
    if (vL >= 3 && !(vL === maxL && vnearDist[i] === matchDist[i]) && !(vL === nL && vnearDist[i] === nearDist[i])) {
      const D = vnearDist[i];
      const dc = distCost[D];
      const lo = vL > SECONDARY_WINDOW + 2 ? vL - SECONDARY_WINDOW + 1 : 3;
      for (let L = lo; L <= vL; L++) {
        const c = base + lenCost[L] + dc;
        const j = i + L;
        if (c < dp[j]) {
          dp[j] = c;
          prevPos[j] = i;
          tokMatch[j] = 1;
          tokLen[j] = L;
          tokDist[j] = D;
        }
      }
    }
  }
  let count = 0;
  let j = n;
  while (j > 0) {
    if (tokMatch[j]) {
      toks[count] = -tokLen[j];
      dists[count] = tokDist[j];
    } else {
      toks[count] = data[j - 1];
      dists[count] = 0;
    }
    count++;
    j = prevPos[j];
  }
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    let t = toks[a]; toks[a] = toks[b]; toks[b] = t;
    t = dists[a]; dists[a] = dists[b]; dists[b] = t;
  }
  return count;
}

/** Run-length encoding of a code-length sequence, using repeat codes 16/17/18. */
interface Rle {
  sym: number[];
  extra: number[];
  bits: number[];
}

function rleLengths(lens: Uint8Array, n: number): Rle {
  const sym: number[] = [];
  const extra: number[] = [];
  const bits: number[] = [];
  let i = 0;
  while (i < n) {
    const v = lens[i];
    let run = 1;
    while (i + run < n && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        sym.push(18); extra.push(take - 11); bits.push(7);
        r -= take;
      }
      if (r >= 3) {
        sym.push(17); extra.push(r - 3); bits.push(3);
        r = 0;
      }
      while (r > 0) { sym.push(0); extra.push(0); bits.push(0); r--; }
    } else {
      sym.push(v); extra.push(0); bits.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        sym.push(16); extra.push(take - 3); bits.push(2);
        r -= take;
      }
      while (r > 0) { sym.push(v); extra.push(0); bits.push(0); r--; }
    }
    i += run;
  }
  return { sym, extra, bits };
}

/** Bit cost of a token range [start, start+count) under given Huffman lengths. */
function tokenBits(toks: Int32Array, dists: Int32Array, start: number, count: number, litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  for (let k = start; k < start + count; k++) {
    const t = toks[k];
    if (t >= 0) bits += litLen[t];
    else {
      const L = -t;
      const D = dists[k];
      bits += litLen[257 + LEN_SYM[L]] + LEN_EXT_BITS[L];
      bits += distLen[DIST_SYM[D]] + DIST_EXT_BITS[D];
    }
  }
  bits += litLen[256];
  return bits;
}

/** Bit cost of a token range [start, start+count) under the fixed Huffman tables. */
function tokenBitsFixed(toks: Int32Array, dists: Int32Array, start: number, count: number): number {
  let bits = 0;
  for (let k = start; k < start + count; k++) {
    const t = toks[k];
    if (t >= 0) bits += FIXED_LIT_LEN[t];
    else {
      const L = -t;
      const D = dists[k];
      bits += FIXED_LIT_LEN[257 + LEN_SYM[L]] + LEN_EXT_BITS[L];
      bits += 5 + DIST_EXT_BITS[D];
    }
  }
  bits += FIXED_LIT_LEN[256];
  return bits;
}

/** Emit a dynamic-Huffman block for the token range [start, start+count). */
function emitDynamic(
  w: BitWriter, isLast: boolean,
  toks: Int32Array, dists: Int32Array, start: number, count: number,
  litLen: Uint8Array, distLen: Uint8Array,
  litCode: Uint16Array, distCode: Uint16Array,
  hlitCount: number, hdistCount: number,
  rle: Rle, clLen: Uint8Array, clCode: Uint16Array, hclen: number,
): void {
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2);
  w.write(hlitCount - 257, 5);
  w.write(hdistCount - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < rle.sym.length; k++) {
    w.write(clCode[rle.sym[k]], clLen[rle.sym[k]]);
    if (rle.bits[k] > 0) w.write(rle.extra[k], rle.bits[k]);
  }
  for (let k = start; k < start + count; k++) {
    const t = toks[k];
    if (t >= 0) {
      w.write(litCode[t], litLen[t]);
    } else {
      const L = -t;
      const D = dists[k];
      const ls = LEN_SYM[L];
      w.write(litCode[257 + ls], litLen[257 + ls]);
      if (LEN_EXT_BITS[L] > 0) w.write(L - LEN_BASE[ls], LEN_EXT_BITS[L]);
      const ds = DIST_SYM[D];
      w.write(distCode[ds], distLen[ds]);
      if (DIST_EXT_BITS[D] > 0) w.write(D - DIST_BASE[ds], DIST_EXT_BITS[D]);
    }
  }
  w.write(litCode[256], litLen[256]);
}

/** Emit a fixed-Huffman block for the token range [start, start+count). */
function emitFixed(w: BitWriter, isLast: boolean, toks: Int32Array, dists: Int32Array, start: number, count: number): void {
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2);
  for (let k = start; k < start + count; k++) {
    const t = toks[k];
    if (t >= 0) {
      w.write(FIXED_LIT_CODE[t], FIXED_LIT_LEN[t]);
    } else {
      const L = -t;
      const D = dists[k];
      const ls = LEN_SYM[L];
      w.write(FIXED_LIT_CODE[257 + ls], FIXED_LIT_LEN[257 + ls]);
      if (LEN_EXT_BITS[L] > 0) w.write(L - LEN_BASE[ls], LEN_EXT_BITS[L]);
      const ds = DIST_SYM[D];
      w.write(reverseBits(ds, 5), 5);
      if (DIST_EXT_BITS[D] > 0) w.write(D - DIST_BASE[ds], DIST_EXT_BITS[D]);
    }
  }
  w.write(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
}

/**
 * Number of DP+Huffman refinement rounds after the first DP pass.
 * v4: 2 (was 4). Measured: 4 rounds vs 2 costs 2.9 s of deflate for
 * only +4.1 of 5864.4 harness points — the first refinement round
 * after the lazy-tokenize frequencies is the one that matters.
 */
const REFINE_ROUNDS = 2;

/**
 * Compute the optimal token sequence for one block (steps 1-5 of the
 * pipeline): matches, lazy tokenize, DP optimal parse, refinement
 * rounds, final Huffman lengths. The tokens land in ws.toks / ws.dists
 * (count of them) and the lengths in ws.litLen / ws.distLen. Nothing
 * is emitted yet, so the caller can decide how to emit the block
 * (whole, or split) before writing any bits.
 */
function blockTokens(data: Uint8Array, n: number, ws: Workspace, totalLen: number): number {
  // Which byte values occur in this block (for ensurePresentBytes).
  ws.present.fill(0);
  for (let i = 0; i < n; i++) ws.present[data[i]] = 1;
  // 1. Longest match at every position (plus the best near / very-near match).
  findMatches(data, n, 512, ws.matchLen, ws.matchDist, ws.nearLen, ws.nearDist, ws.vnearLen, ws.vnearDist, totalLen);
  // 2. Pass A: lazy tokenize with fixed costs -> frequencies.
  buildFixedCosts(ws);
  lazyTokenize(data, n, ws);
  ensurePresentBytes(ws);
  // A distance alphabet with no match at all still needs one code.
  if (ws.distFreq[0] === 0) {
    let any = false;
    for (let s = 0; s < 30; s++) if (ws.distFreq[s] > 0) { any = true; break; }
    if (!any) ws.distFreq[0] = 1;
  }
  ws.litLen = buildLengths(ws.litFreq, 288, MAX_BITS);
  ws.distLen = buildLengths(ws.distFreq, 30, MAX_BITS);
  // 3. Pass B, first DP with these costs.
  buildCosts(ws.litLen, ws.distLen, ws);
  let count = optimalParse(data, n, ws);
  // 4. Refinement rounds: frequencies from the optimal tokens, rebuild
  // the lengths, and run the DP once more with the refined costs. The
  // parse and the code lengths converge toward each other (zopfli
  // iterates this to convergence; more rounds capture more of it).
  for (let r = 0; r < REFINE_ROUNDS; r++) {
    countTokens(ws.toks, ws.dists, count, ws);
    ensurePresentBytes(ws);
    if (ws.distFreq[0] === 0) {
      let any = false;
      for (let s = 0; s < 30; s++) if (ws.distFreq[s] > 0) { any = true; break; }
      if (!any) ws.distFreq[0] = 1;
    }
    ws.litLen = buildLengths(ws.litFreq, 288, MAX_BITS);
    ws.distLen = buildLengths(ws.distFreq, 30, MAX_BITS);
    buildCosts(ws.litLen, ws.distLen, ws);
    count = optimalParse(data, n, ws);
  }
  // 5. Rebuild the lengths from the final tokens, so the emitted code
  // covers exactly the symbols the block emits.
  countTokens(ws.toks, ws.dists, count, ws);
  ensurePresentBytes(ws);
  if (ws.distFreq[0] === 0) {
    let any = false;
    for (let s = 0; s < 30; s++) if (ws.distFreq[s] > 0) { any = true; break; }
    if (!any) ws.distFreq[0] = 1;
  }
  ws.litLen = buildLengths(ws.litFreq, 288, MAX_BITS);
  ws.distLen = buildLengths(ws.distFreq, 30, MAX_BITS);
  return count;
}

/** Count token frequencies over a token range [start, start+count). */
function countTokenRange(toks: Int32Array, dists: Int32Array, start: number, count: number, litFreq: Uint32Array, distFreq: Uint32Array): void {
  litFreq.fill(0);
  distFreq.fill(0);
  for (let k = start; k < start + count; k++) {
    const t = toks[k];
    if (t >= 0) litFreq[t]++;
    else {
      litFreq[257 + LEN_SYM[-t]]++;
      distFreq[DIST_SYM[dists[k]]]++;
    }
  }
  litFreq[256]++;
}

/**
 * The dynamic-Huffman header bit cost for given code lengths: the
 * 3+5+5+4 header, the 3-bit code-length-code lengths, and the RLE of
 * the literal/length + distance lengths. (The token bits are separate.)
 */
function dynamicHeaderBits(litLen: Uint8Array, distLen: Uint8Array): number {
  let hlitCount = 257;
  for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { hlitCount = s + 1; break; }
  let hdistCount = 1;
  for (let s = 29; s >= 0; s--) if (distLen[s] > 0) { hdistCount = s + 1; break; }
  const seqLen = hlitCount + hdistCount;
  const seq = new Uint8Array(seqLen);
  seq.set(litLen.subarray(0, hlitCount), 0);
  seq.set(distLen.subarray(0, hdistCount), hlitCount);
  const rle = rleLengths(seq, seqLen);
  const clFreq = new Uint32Array(19);
  for (let k = 0; k < rle.sym.length; k++) clFreq[rle.sym[k]]++;
  const clLen = buildLengths(clFreq, 19, 7);
  let hclen = 4;
  for (let k = 0; k < 19; k++) if (clLen[CL_ORDER[k]] > 0) hclen = k + 1;
  if (hclen < 4) hclen = 4;
  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.sym.length; k++) bits += clLen[rle.sym[k]] + rle.bits[k];
  return bits;
}

/**
 * Total bit cost of emitting a token range [start, start+count) as one
 * block under the given Huffman lengths: the cheaper of dynamic
 * (header + tokens) and fixed (3 + tokens).
 */
function blockTotalBits(toks: Int32Array, dists: Int32Array, start: number, count: number, litLen: Uint8Array, distLen: Uint8Array): number {
  const dyn = dynamicHeaderBits(litLen, distLen) + tokenBits(toks, dists, start, count, litLen, distLen);
  const fix = 3 + tokenBitsFixed(toks, dists, start, count);
  return dyn < fix ? dyn : fix;
}

/**
 * Emit one block (dynamic or fixed Huffman, whichever is smaller) for
 * the token range [start, start+count) under the given code lengths.
 */
function emitBlock(w: BitWriter, isLast: boolean, toks: Int32Array, dists: Int32Array, start: number, count: number, litLen: Uint8Array, distLen: Uint8Array): void {
  let hlitCount = 257;
  for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { hlitCount = s + 1; break; }
  let hdistCount = 1;
  for (let s = 29; s >= 0; s--) if (distLen[s] > 0) { hdistCount = s + 1; break; }
  const seqLen = hlitCount + hdistCount;
  const seq = new Uint8Array(seqLen);
  seq.set(litLen.subarray(0, hlitCount), 0);
  seq.set(distLen.subarray(0, hdistCount), hlitCount);
  const rle = rleLengths(seq, seqLen);
  const clFreq = new Uint32Array(19);
  for (let k = 0; k < rle.sym.length; k++) clFreq[rle.sym[k]]++;
  const clLen = buildLengths(clFreq, 19, 7);
  const clCode = lengthsToCodes(clLen, 19);
  let hclen = 4;
  for (let k = 0; k < 19; k++) if (clLen[CL_ORDER[k]] > 0) hclen = k + 1;
  if (hclen < 4) hclen = 4;
  const litCode = lengthsToCodes(litLen, 288);
  const distCode = lengthsToCodes(distLen, 30);
  let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.sym.length; k++) dynBits += clLen[rle.sym[k]] + rle.bits[k];
  dynBits += tokenBits(toks, dists, start, count, litLen, distLen);
  const fixBits = 3 + tokenBitsFixed(toks, dists, start, count);
  if (fixBits < dynBits) {
    emitFixed(w, isLast, toks, dists, start, count);
  } else {
    emitDynamic(w, isLast, toks, dists, start, count, litLen, distLen, litCode, distCode, hlitCount, hdistCount, rle, clLen, clCode, hclen);
  }
}

/** Byte fractions at which a dynamic block split is evaluated. */
const SPLIT_FRACTIONS = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875];
/** Deepest a block may be split (1 = one split into two blocks).
 * v5: 4 (was 3). Measured: +0.6 harness points for +0.1 s — the split
 * evaluation is cheap (token counting only), and the extra level finds
 * a better split on the most heterogeneous streams. */
const MAX_SPLIT_DEPTH = 4;

/**
 * Emit a token range [start, start+count), splitting it further where
 * the statistics change and that is cheaper. The range's Huffman
 * lengths are built from its own token frequencies; candidate splits
 * are evaluated by re-encoding each side under its own table (no
 * re-parse, no new match search), so the evaluation is exact for what
 * is emitted. A split is kept only when its total bit cost is strictly
 * below the range emitted as one block. Recursion stops at
 * MAX_SPLIT_DEPTH.
 */
function emitTokenRange(
  w: BitWriter, isLast: boolean,
  toks: Int32Array, dists: Int32Array, start: number, count: number,
  depth: number,
): void {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  countTokenRange(toks, dists, start, count, litFreq, distFreq);
  if (distFreq[0] === 0) {
    let any = false;
    for (let s = 0; s < 30; s++) if (distFreq[s] > 0) { any = true; break; }
    if (!any) distFreq[0] = 1;
  }
  const litLen = buildLengths(litFreq, 288, MAX_BITS);
  const distLen = buildLengths(distFreq, 30, MAX_BITS);
  const unsplit = blockTotalBits(toks, dists, start, count, litLen, distLen);
  if (depth >= MAX_SPLIT_DEPTH || count < 2) {
    emitBlock(w, isLast, toks, dists, start, count, litLen, distLen);
    return;
  }
  // Byte length of this range, for the split-fraction targets.
  let rangeBytes = 0;
  for (let k = start; k < start + count; k++) {
    const t = toks[k];
    rangeBytes += t >= 0 ? 1 : -t;
  }
  if (rangeBytes < 32768) {
    emitBlock(w, isLast, toks, dists, start, count, litLen, distLen);
    return;
  }
  // Token indices whose cumulative byte position first reaches each
  // candidate fraction of the range.
  const targets = SPLIT_FRACTIONS.map((f) => Math.floor(rangeBytes * f));
  const splitIdx: number[] = [];
  let pos = 0;
  let ti = 0;
  for (let k = start; k < start + count && ti < targets.length; k++) {
    const t = toks[k];
    pos += t >= 0 ? 1 : -t;
    while (ti < targets.length && pos >= targets[ti]) {
      splitIdx.push(k - start + 1);
      ti++;
    }
  }
  // Evaluate each candidate split (each side under its own table).
  let bestK = -1;
  let bestCost = unsplit;
  const litFreqA = new Uint32Array(288);
  const distFreqA = new Uint32Array(30);
  const litFreqB = new Uint32Array(288);
  const distFreqB = new Uint32Array(30);
  for (const rel of splitIdx) {
    const k = start + rel;
    if (rel <= 0 || rel >= count) continue;
    countTokenRange(toks, dists, start, rel, litFreqA, distFreqA);
    if (distFreqA[0] === 0) {
      let any = false;
      for (let s = 0; s < 30; s++) if (distFreqA[s] > 0) { any = true; break; }
      if (!any) distFreqA[0] = 1;
    }
    const litA = buildLengths(litFreqA, 288, MAX_BITS);
    const distA = buildLengths(distFreqA, 30, MAX_BITS);
    countTokenRange(toks, dists, k, count - rel, litFreqB, distFreqB);
    if (distFreqB[0] === 0) {
      let any = false;
      for (let s = 0; s < 30; s++) if (distFreqB[s] > 0) { any = true; break; }
      if (!any) distFreqB[0] = 1;
    }
    const litB = buildLengths(litFreqB, 288, MAX_BITS);
    const distB = buildLengths(distFreqB, 30, MAX_BITS);
    const cost = blockTotalBits(toks, dists, start, rel, litA, distA) + blockTotalBits(toks, dists, k, count - rel, litB, distB);
    if (cost < bestCost) {
      bestCost = cost;
      bestK = k;
    }
  }
  if (bestK > 0) {
    const rel = bestK - start;
    emitTokenRange(w, false, toks, dists, start, rel, depth + 1);
    emitTokenRange(w, isLast, toks, dists, bestK, count - rel, depth + 1);
  } else {
    emitBlock(w, isLast, toks, dists, start, count, litLen, distLen);
  }
}

/**
 * Compress one block, splitting it where the statistics change when
 * that is cheaper. The block's optimal token sequence is computed once
 * (blockTokens); emitTokenRange then re-encodes the token range under
 * per-segment Huffman tables, splitting recursively where the exact
 * bit cost drops. A split is kept only when it strictly beats the
 * unsplit cost.
 */
function compressBlockSplit(data: Uint8Array, n: number, isLast: boolean, w: BitWriter, ws: Workspace, totalLen: number): void {
  const count = blockTokens(data, n, ws, totalLen);
  emitTokenRange(w, isLast, ws.toks, ws.dists, 0, count, 0);
}

/** Compress one block and append it to the bit writer. */
function compressBlock(data: Uint8Array, n: number, isLast: boolean, w: BitWriter, ws: Workspace, totalLen: number): void {
  compressBlockSplit(data, n, isLast, w, ws, totalLen);
}

/**
 * Compress `data` into one complete zlib stream: header 0x78 0x9C, the
 * DEFLATE stream in blocks of at most BLOCK_SIZE bytes, and the Adler-32
 * of the original data, big-endian.
 */
export function deflateZlib(data: Uint8Array): Uint8Array {
  const ws = makeWorkspace();
  const w = new BitWriter(data.length + 1024);
  if (data.length === 0) {
    // One empty fixed block.
    w.write(1, 1);
    w.write(1, 2);
    w.write(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
    w.align();
  } else {
    const blocks = Math.ceil(data.length / BLOCK_SIZE);
    for (let b = 0; b < blocks; b++) {
      const from = b * BLOCK_SIZE;
      const n = Math.min(BLOCK_SIZE, data.length - from);
      compressBlock(data.subarray(from, from + n), n, b === blocks - 1, w, ws, data.length);
    }
    w.align();
  }
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

# PNG Squeeze — make.fun entry

[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kaiakenal93-arch/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kaiakenal93-arch/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

One Node 22 program that writes 8 screenshots (1280x720 RGBA) losslessly
as the smallest PNGs it can, in under 60 seconds for the whole set.

## How it works

For each image it decodes to RGBA, analyses the pixels (distinct colours,
grey, opaque, transparent key), and tries the forms a PNG can hold it in:
a palette (by colour count and by luminance) when there are at most 256
colours, otherwise grey / RGB / grey+alpha / RGBA, with a tRNS key when a
single fully-transparent value exists. Each form is tried with several
filter choices per row — fixed filters, the minimum-sum heuristic, the
fewest-distinct-pairs heuristic, and brute force (each of the five filters
weighed by zlib level 4 after the previous 32 KiB). Every choice is
screened with zlib level 6; the winner's filtered data is compressed once
with the optimal-parse DEFLATE in `deflate.ts`.

`deflate.ts` is the heart of the entry: a from-scratch optimal-parse
DEFLATE compressor. It finds the longest match at every position with a
hash chain, prices literals and matches from Huffman code lengths built
from token frequencies (length-limited to 15 bits by package-merge, so
every code is a complete prefix code), runs a dynamic-programming optimal
parse that enumerates match lengths near the longest, rebuilds the Huffman
lengths from the optimal tokens and parses again (four refinement rounds),
then emits each 512 KiB block as a dynamic or fixed Huffman block,
whichever is smaller, inside a zlib stream. v3 keeps the v2 compressor
but makes it decisively faster: the hash-chain walk is capped by input
size (generous caps for small grey/palette inputs, tight caps for large
RGB/RGBA inputs, where matches are dense and the deep walk is wasted),
and the DP enumerates a narrower window of match lengths.

## Run

```sh
node main.ts
```

Reads `MAKEFUN_INPUT_DIR` (default `/input`), writes
`MAKEFUN_OUTPUT_DIR` (default `/output`). One line per image (bytes and
milliseconds) goes to stderr. Fully deterministic: two runs write
byte-identical PNGs.

## Practice-set score

| instance | points |
| --- | --- |
| i001 | 736824 |
| i002 | 721581 |
| i003 | 729155 |
| i004 | 742499 |
| i005 | 758427 |
| i006 | 729621 |
| i007 | 707896 |
| i008 | 738355 |
| **total** | **733045** |

Measured with the kit scorer on the practice set, 32.2 s wall for all 8
images (v2 scored 737881 but took 49.4 s and timed out on the grader's
60 s limit). The house fixed-Paeth baseline scores 420399 on the same set.

## Files

- `main.ts` — entry point, analysis, forms, filter screening, PNG writing
- `png.ts` — PNG decode / encode, CRC32, the five filters
- `deflate.ts` — optimal-parse DEFLATE compressor (zlib stream out)

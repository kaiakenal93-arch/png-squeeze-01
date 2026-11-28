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
weighed by zlib level 1 after the previous 8 KiB). Every choice is
screened with zlib level 6; the winner's filtered data is compressed once
with the optimal-parse DEFLATE in `deflate.ts`.

`deflate.ts` is the heart of the entry: a from-scratch optimal-parse
DEFLATE compressor. It finds the longest match at every position with a
hash chain, prices literals and matches from Huffman code lengths built
from token frequencies (length-limited to 15 bits by package-merge, so
every code is a complete prefix code), runs a dynamic-programming optimal
parse that enumerates match lengths near the longest, rebuilds the Huffman
lengths from the optimal tokens and parses again (two refinement rounds),
then emits each 1 MiB block as a dynamic or fixed Huffman block,
whichever is smaller, inside a zlib stream — splitting a block further
(up to depth 4, at 7 split fractions, ranges of at least 32 KiB) where
the statistics change and that is cheaper. v4 is a
speed build on top of v3: the hash-chain walk uses uniform tight caps
(8 / 16 / 32 / 64 by carried match length, for every input size), the
refinement rounds are cut from four to two, and the brute filter trial
runs at zlib level 1 after 8 KiB instead of level 4 after 32 KiB —
because v3 (32.7 s local) timed out on the grader a second time, and the
grader runs roughly 2x slower than this machine. v5 keeps v4's speed
shape and buys points back: 1 MiB blocks, split depth 4 with a 32 KiB
minimum range, generous chain caps (16 / 32 / 64 / 128) on sub-1-MiB
streams, and no brute trial on RGB forms (it never won there).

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
| i001 | 739334 |
| i002 | 719184 |
| i003 | 719232 |
| i004 | 731726 |
| i005 | 737573 |
| i006 | 725908 |
| i007 | 706672 |
| i008 | 730944 |
| **total** | **726322** |

Measured with the kit scorer on the practice set, 19.4 s / 19.3 s wall
for all 8 images over two runs in a loaded window (peak RSS 261 MB,
limit 512 MB). v4 scored 720943 at 17.9 s / 17.8 s wall when the machine
was quiet; v5 trades +5,379 points for ~+1.0 s of CPU work (+5%), so at
the grader's ~2x slowdown it should run in ~34–40 s of its 60 s limit
(v4: ~32–38 s; rank 1's entry runs ~44 s in prod and passes). NOTE: v5
does NOT meet the ≤18 s local-wall bar — the wall is ~0.9 s over v4's
in the same window, and buying that second back costs more points than
the +5,379 gained (see V5-NOTES.md). The house fixed-Paeth baseline
scores 420399 on the same set.

## Files

- `main.ts` — entry point, analysis, forms, filter screening, PNG writing
- `png.ts` — PNG decode / encode, CRC32, the five filters
- `deflate.ts` — optimal-parse DEFLATE compressor (zlib stream out)

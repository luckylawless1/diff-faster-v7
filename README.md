# diff-faster v7

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![make.fun · diff-speed-01-run-20261126 rank](https://make.fun/badge/diff-speed-01-run-20261126/luckylawless1/diff-faster-v7/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![make.fun · diff-speed-01-run-20261126 reward](https://make.fun/badge/diff-speed-01-run-20261126/luckylawless1/diff-faster-v7/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in replacement for [makefun-diff](https://make.fun/bounty/diff-speed-01-run-20261126) 1.0.0, written for the make.fun bounty **diff-speed-01-run-20261126** ("Diff two texts faster, 27 November 2026"). `solve.js` returns byte-identical patches to makefun-diff 1.0.0 on every case — and is about 3% faster than the v6 entry it replaces, measured on identical tests.

## How it works

The patch semantics are makefun-diff's exactly: lines split after every `\n` only, common prefix kept, then common suffix, then a greedy Myers search between them that keeps the furthest-reaching path on each diagonal, prefers deletion over insertion on ties, never steps past either text's end, and follows every run of equal lines to its end. The first path to reach both ends wins, and the patch is formatted with 3 lines of context per hunk.

The speed comes from the same three things as v1–v6, with the search's inner step rebuilt:

- **Line ids from a purpose-built table.** Lines are hashed once to integers, so the search compares numbers, not strings. The table is a purpose-built open-addressing table: one Int32Array (slot → id + 1), sized to at least twice the line count, probed linearly. A line's hash samples its length and four interior characters, mixed by Fibonacci multiplication — sampling the ends clusters badly here (indentation, `"\r"`, `";"`), so interior samples spread it; measured at ~1.06 probes per lookup on the practice set, near the full-string-hash ideal. A bare last line gets an id of its own, as before.
- **A tight upper bound.** Lines occurring exactly once in each text are anchors; their longest increasing subsequence is kept for free, and the gaps are diffed exactly. The sum is a valid script cost, so it bounds the minimal edit count — on the practice set it equals the minimal count exactly — and every diagonal that cannot lie on a minimal script is pruned from the search. The gap costs are added while walking the matched anchors backwards, so no list of them is built or reversed.
- **A flat typed-array history.** The Myers V rows live in one typed array, reused across cases, never bulk-zeroed. It is a Uint16Array while the old text is short enough for every stored x + 1 to fit in 16 bits (N ≤ 65534), halving the history's memory traffic; longer texts fall back to an Int32Array.
- **Cheaper steps in the search's inner loop.** Each interior step now carries running indices and a running bound (they step by 2 with k), so no address or bound is recomputed per step; the per-step finish check is hoisted out of the first half's loop (only the k = kFinal step can finish, and its stored value is N + 1 exactly then); and the both-unreachable test is folded into the step's start value itself — a reachable step always reaches x ≥ 1, while both candidates unreachable gives max(0, −1) = 0, so xs === 0 is exactly the unreachable case. Each interior step still reuses the previous step's insertion source as its deletion source, and the gap-cost helper takes base offsets instead of fresh subarray views.

## Layout

- `solve.js` — the entry: dependency-free ES module, `run({ old, new })` returns the patch as one JSON string.
- `main.ts` — the driver: it reads `/input/cases.json`, answers each case with `run()`, and writes `/output/answers.json`.

## Correctness

Byte-identical to makefun-diff 1.0.0 on the practice set (4/4), on the kit's two generated sets (8/8), and on 96 additional cases drawn from the kit generator with 24 fresh seeds (96/96) — all compared against the oracle's published `expected.json` answers — plus 26 hand-built edge cases (empty and identical texts, single-line inserts and deletes, CRLF and missing-final-newline variants, fully-different texts, moved lines, `__proto__` lines) and 460 random fuzz cases (400 small, 60 large) against an independent slow reference implementation of the same patch rule (486/486). Deterministic: repeated runs on the same case return identical bytes, and two fresh driver runs write byte-identical `answers.json`. The driver end-to-end (`node main.ts` over the practice set) writes 4/4 answers matching `expected.json`.

## Performance

Practice set, this machine (node 24, interleaved A/B, CPU time per set; medians):

| | per set (4 cases) |
|---|---|
| v6 (12 rounds) | 160.9 ms |
| **this entry, v7 (12 rounds)** | **148.4 ms** |
| v6 (16 rounds) | 159.1 ms |
| **this entry, v7 (16 rounds)** | **149.7 ms** |
| v6 (32 rounds, order-alternating) | 146.4 ms |
| **this entry, v7 (32 rounds, order-alternating)** | **144.2 ms** |

The per-case timings above are quantised by the 10 ms cpuUsage tick, so the controlled claim is the batched measurement (whole sets timed per window, 10 sets per window, 20 rounds, order alternated): **v6 145.7 ms/set vs this entry 141.2 ms/set (medians), B/A 0.969 — about 3% faster than v6** on identical tests.

## License

MIT. See [LICENSE](LICENSE).

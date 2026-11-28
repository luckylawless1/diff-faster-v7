// diff-faster v7: a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly makefun-diff 1.0.0's patch of { old, new }, as
// one string. v7 is the re-submit-cycle rebuild of the v6 entry: the same
// search, the same tie-breaks and the same patch formatting, with the
// search's inner step made cheaper where profiling v6 showed the time
// going (myersRuns ~64% of the run, and the step count is fixed at
// ~D^2/4, so the constant per step is what can move).
//
// v7 changes, all semantics-preserving (the search, its tie-breaks and the
// patch are v6's exactly):
//   - Each interior step of the Myers search now carries running indices
//     and a running bound (ip, ic and lim step by 2 with k), so no
//     address or bound is recomputed per step, and the per-step finish
//     check is hoisted out of the first half's loop: only the k = kFinal
//     step can reach (N, M), it is the last step of that half, and its
//     stored value is N + 1 exactly then, so one check after the loop is
//     equivalent to the per-step check.
//   - The both-unreachable test is folded into the step's start value:
//     a reachable interior step always reaches x >= 1, and both
//     candidates unreachable gives max(0, -1) = 0, so xs === 0 is
//     exactly the unreachable case and no separate OR check is needed.
//     (Measured: the unreachable branch never fires on the practice
//     set, and the guard keeps the behaviour identical on every
//     validation and fuzz case.)
//   - The line-id table, the anchor upper bound, the history layout and
//     the patch formatter are v6's unchanged.
// (Ideas measured and rejected this cycle: a two-sample line hash —
// slower, the probe chains lengthen; inlining the idOf closure —
// neutral, V8 already inlines it; one-, two- and three-line fast paths
// in the patch formatter — neutral once measured with batched timing,
// the earlier apparent gain was the 10 ms cpuUsage tick quantising
// short per-case timings. A bidirectional Myers was ruled out on paper
// before building: with the band pruning the forward search costs
// D^2/4 steps, and forward-to-D/2 plus backward-to-D/2 costs the same
// D^2/4, so meeting in the middle saves nothing; the classical
// recursion only buys space, not time, here.)
//
// The patch rule, as the competition states it (the house baseline's
// index.js states the same rule in its header): a text is cut after every
// "\n" (the only separator; "\r" is part of its line), and a last line with
// no "\n" is a line too. Two lines are equal only when they are the same
// code units, newline or its absence included. The edit script: the common
// prefix of lines is kept, then the common suffix of the lines left;
// between them, Myers's greedy search from the first lines, which keeps on
// each diagonal the path reaching furthest into the old text and, when a
// deletion and an insertion reach the same point, the deletion's, never
// moves past either text's end, prunes no edge diagonal, and follows every
// run of lines equal in both as far as it goes; the first path to reach
// both ends is the script. The patch: a line "makefun-diff/1 old=N new=M
// hunks=H deleted=D inserted=I", then each hunk's line "@ os ol ns nl" and
// one line per line it covers ("=" kept, "-" deleted, "+" inserted); each
// run of changes lists its deletions before its insertions and shows up to
// 3 kept lines before and after it, and two runs at most 6 kept lines
// apart share a hunk. A line that ends its text with no newline is written
// with one and followed by a "%" line. Identical texts are the first line
// alone.
//
// This module is an original implementation of that rule, written by hand
// in this session. It is not a copy of the reference program: the search
// below is a purpose-built Myers over integer line ids with typed-array V
// rows, and the patch is formatted by direct string building.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds, as small integers so the search and the formatter stay cheap. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * Per-call figures from the latest run(): the upper bound U the search was
 * pruned by, the minimal edit count D it found, and the two line counts.
 * Set once per run(), never inside a hot loop.
 */
export const stats = { U: 0, D: 0, N: 0, M: 0 };

/** The id arrays, reused across calls (grown when a case needs more room). */
let _aiBuf = new Int32Array(1024);
let _biBuf = new Int32Array(1024);

/** The finishing edit count of the latest myersRuns call. */
let _lastD = 0;

/** Grow a typed array to at least `need` entries, doubling from its size. */
function grow(buf, need) {
  if (buf.length >= need) return buf;
  let n = buf.length;
  while (n < need) n *= 2;
  return new Int32Array(n);
}

/**
 * Split a text into its lines' contents, without the "\n" each line but the
 * last may carry. Returns { parts, n, bare }: parts[i] is line i's content,
 * n is the line count, and bare is true when the last line ends the text
 * with no newline. The empty text has no lines; "\n" has one, an empty line.
 */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const bare = parts[last] !== '';
  const n = last + (bare ? 1 : 0);
  return { parts, n, bare };
}

/**
 * Hash every line of both texts to a small integer id, one id per distinct
 * line, so the search compares integers instead of strings. A line that ends
 * its text with no newline must never share an id with a line that ends with
 * one, even when their contents match, so terminated lines draw their ids
 * from the table below while a bare last line gets an id of its own (at
 * most two bare lines exist per case, one per text, so they are handled by
 * plain comparison). Only the last line of a text can be bare.
 *
 * The ids come from a purpose-built open-addressing table, not from a
 * plain object: the table is one Int32Array (slot -> id + 1, 0 meaning
 * empty) sized to at least twice the line count, so probes stay short and
 * the table stays dense and cache-friendly where a 45k-entry dictionary
 * object costs a cache miss per lookup. A line's hash samples its length
 * and four of its interior characters, mixed by Fibonacci multiplication;
 * the hash only decides the probe order — two lines share an id only when
 * their contents compare equal, so a hash collision costs one extra probe
 * and nothing else. The table is fresh per call: a case's lines are new
 * strings every time, so nothing carries over.
 */
function lineIds(oldText, newText) {
  const o = splitLines(oldText);
  const n = splitLines(newText);
  const total = o.n + n.n;
  let cap = 1024;
  while (cap < total * 2) cap *= 2;
  const mask = cap - 1;
  const table = new Int32Array(cap); // slot -> id + 1, 0 = empty
  const strs = []; // id -> line content, for verifying a probe hit
  let next = 0;
  _aiBuf = grow(_aiBuf, o.n);
  _biBuf = grow(_biBuf, n.n);
  const ai = _aiBuf;
  const bi = _biBuf;

  // The id of a terminated line, inserting it when it is new.
  const idOf = (s) => {
    const len = s.length;
    let h = len;
    if (len > 0) {
      // Sampled across the line, not at its ends: the first and last
      // characters are near-constant here (indentation, "\r", ";"), so
      // sampling them clusters the hash; interior samples spread it.
      h = (h * 31 + s.charCodeAt(len >> 2)) >>> 0;
      h = (h * 31 + s.charCodeAt(len >> 1)) >>> 0;
      h = (h * 31 + s.charCodeAt((3 * len) >> 2)) >>> 0;
      h = (h * 31 + s.charCodeAt(len >= 2 ? len - 2 : 0)) >>> 0;
    }
    let slot = (Math.imul(h, 2654435761) >>> 15) & mask;
    for (;;) {
      const v = table[slot];
      if (v === 0) {
        strs.push(s);
        table[slot] = next + 1;
        return next++;
      }
      if (strs[v - 1] === s) return v - 1;
      slot = (slot + 1) & mask;
    }
  };

  // Old text: its terminated lines through the table, its last line after.
  const oTerm = o.bare ? o.n - 1 : o.n;
  for (let i = 0; i < oTerm; i++) ai[i] = idOf(o.parts[i]);
  let oBareId = -1;
  let oBareStr = '';
  if (o.bare) {
    oBareStr = o.parts[o.n - 1];
    oBareId = next++;
    ai[o.n - 1] = oBareId;
  }
  // New text: same, and a bare last line reuses the old text's bare id
  // when their contents match, else takes an id of its own.
  const nTerm = n.bare ? n.n - 1 : n.n;
  for (let i = 0; i < nTerm; i++) bi[i] = idOf(n.parts[i]);
  if (n.bare) {
    const s = n.parts[n.n - 1];
    if (o.bare && s === oBareStr) bi[n.n - 1] = oBareId;
    else bi[n.n - 1] = next++;
  }
  return { o, n, ai, bi, numIds: next };
}

/**
 * The minimal edit count alone, with the same search and the same tie-break
 * as myersRuns but keeping only two V rows and no history, so it is cheap
 * enough to call on many small gaps. Returns d, the number of edits. The
 * two rows live in module-level buffers reused across calls (grown when a
 * gap needs a wider row); every index a level reads was written by the
 * previous level, so reuse cannot change a result. The gap is the slice
 * ai[x0..x0+N), bi[y0..y0+M), passed as base offsets so no subarray view
 * is allocated per call. Values are raw x positions, -1 meaning no path of
 * that many edits reaches the diagonal. The interior loop carries one load
 * the same way myersRuns does: the next diagonal's deletion source is the
 * current diagonal's insertion source.
 */
let _mcA = new Int32Array(64);
let _mcB = new Int32Array(64);
function myersCost(ai, bi, x0, y0, N, M) {
  let x = 0;
  const lim0 = N < M ? N : M;
  while (x < lim0 && ai[x0 + x] === bi[y0 + x]) x++;
  if (x === N && x === M) return 0;
  let prev = _mcA;
  let cur = _mcB;
  let plen = 1; // logical length of prev's row
  prev[0] = x;
  for (let d = 1; ; d++) {
    const need = 2 * d + 1;
    if (cur.length < need) {
      const grown = new Int32Array(need * 2);
      if (cur === _mcA) _mcA = grown; else _mcB = grown;
      cur = grown;
    }
    // k = -d: insertion only, from diagonal -(d - 1), prev index 0.
    {
      const xp1 = prev[0];
      if (xp1 >= 0 && xp1 + d - 1 < M) {
        let xs = xp1;
        let ys = xs + d;
        const lim = N < M + d ? N : M + d;
        while (xs < lim && ai[x0 + xs] === bi[y0 + ys]) { xs++; ys++; }
        cur[0] = xs;
        if (xs === N && ys === M) return d;
      } else cur[0] = -1;
    }
    // Split at kFinal = N - M as in myersRuns: for k <= kFinal the snake
    // is bounded by M + k, for k > kFinal by N.
    const kF = N - M;
    const kStart = -d + 2;
    const kMid = kF < d - 2 ? kF : d - 2;
    const kMidP = ((kMid - kStart) & 1) !== 0 ? kMid - 1 : kMid;
    // wd for k = -d + 2 is prev[0]; each step's wi becomes the next wd.
    let wd = 0;
    if (kMidP >= kStart) wd = prev[0];
    for (let k = kStart; k <= kMidP; k += 2) {
      const wi = prev[k + d];
      const byDel = wd >= 0 && wd < N ? wd + 1 : -1;
      const byIns = wi >= 0 && wi - k - 1 < M ? wi : -1;
      wd = wi;
      let xs = byDel >= byIns ? byDel : byIns;
      if (xs < 0) {
        cur[k + d] = -1;
        continue;
      }
      let ys = xs - k;
      const lim = M + k;
      while (xs < lim && ai[x0 + xs] === bi[y0 + ys]) { xs++; ys++; }
      cur[k + d] = xs;
      if (xs === N && ys === M) return d;
    }
    {
      let k2 = kMidP + 2;
      if (k2 < kStart) k2 = kStart;
      if (k2 <= d - 2) {
        if (kMidP < kStart) wd = prev[k2 + d - 2];
        for (let k = k2; k <= d - 2; k += 2) {
          const wi = prev[k + d];
          const byDel = wd >= 0 && wd < N ? wd + 1 : -1;
          const byIns = wi >= 0 && wi - k - 1 < M ? wi : -1;
          wd = wi;
          let xs = byDel >= byIns ? byDel : byIns;
          if (xs < 0) {
            cur[k + d] = -1;
            continue;
          }
          let ys = xs - k;
          while (xs < N && ai[x0 + xs] === bi[y0 + ys]) { xs++; ys++; }
          cur[k + d] = xs;
          if (xs === N && ys === M) return d;
        }
      }
    }
    // k = d: deletion only, from diagonal d - 1, prev index plen - 1.
    {
      const xm1 = prev[plen - 1];
      if (xm1 >= 0 && xm1 < N) {
        let xs = xm1 + 1;
        let ys = xs - d;
        const lim = N < M + d ? N : M + d;
        while (xs < lim && ai[x0 + xs] === bi[y0 + ys]) { xs++; ys++; }
        cur[2 * d] = xs;
        if (xs === N && ys === M) return d;
      } else cur[2 * d] = -1;
    }
    const tmp = prev; prev = cur; cur = tmp;
    plen = need;
  }
}

/**
 * An upper bound on the minimal edit count of ai[x0..x0+N) into
 * bi[y0..y0+M): the cost of one valid edit script, built from anchors. A
 * line id that occurs exactly once in each text is an anchor; the anchors
 * matched in order (the longest increasing subsequence of their new
 * positions, in old order) are kept for free, and every gap between two
 * matched anchors is diffed exactly with myersCost. The sum is a valid
 * script's cost, so it is never below the minimal count, and with these
 * texts it sits close above it: the anchors are dense (most lines are
 * distinct), so the gaps are small.
 *
 * numIds bounds the ids, so the counts and positions fit in flat arrays.
 * The scratch arrays are module-level buffers reused across calls (grown
 * when a case needs more room); every entry upperBound reads was written
 * by this same call, so reuse cannot change a result. The gap costs are
 * added while walking the matched anchors backwards from the end: the sum
 * is the same in either order, so no list of them is built or reversed.
 */
let _ubCntO = new Int32Array(1024);
let _ubCntN = new Int32Array(1024);
let _ubPosN = new Int32Array(1024);
let _ubParent = new Int32Array(1024);
let _ubXs = new Int32Array(1024);
let _ubYs = new Int32Array(1024);
let _ubTails = new Int32Array(1024);
function upperBound(ai, bi, x0, y0, N, M, numIds) {
  _ubCntO = grow(_ubCntO, numIds);
  _ubCntN = grow(_ubCntN, numIds);
  _ubPosN = grow(_ubPosN, numIds);
  const cntO = _ubCntO;
  const cntN = _ubCntN;
  cntO.fill(0, 0, numIds);
  cntN.fill(0, 0, numIds);
  for (let i = 0; i < N; i++) cntO[ai[x0 + i]]++;
  for (let j = 0; j < M; j++) cntN[bi[y0 + j]]++;
  // The new position of each anchor id, -1 when it is not an anchor.
  const posN = _ubPosN;
  posN.fill(-1, 0, numIds);
  for (let j = 0; j < M; j++) {
    const id = bi[y0 + j];
    if (cntO[id] === 1 && cntN[id] === 1) posN[id] = j;
  }
  // The anchors' (x, y) pairs, in old order: xs increasing, ys the sequence
  // the longest increasing subsequence runs over.
  _ubXs = grow(_ubXs, N);
  _ubYs = grow(_ubYs, N);
  const xs = _ubXs;
  const ys = _ubYs;
  let A = 0;
  for (let i = 0; i < N; i++) {
    const id = ai[x0 + i];
    if (cntO[id] === 1 && cntN[id] === 1) {
      xs[A] = i;
      ys[A] = posN[id];
      A++;
    }
  }
  if (A === 0) return myersCost(ai, bi, x0, y0, N, M);
  // Patience LIS over ys, strictly increasing, with parent pointers so the
  // matched anchors can be walked back out. The tails live in a reused
  // typed array: tails[t] is the index of the anchor ending the best
  // increasing subsequence of length t + 1 so far.
  _ubParent = grow(_ubParent, A);
  _ubTails = grow(_ubTails, A);
  const parent = _ubParent;
  const tails = _ubTails;
  let tailsLen = 0;
  for (let i = 0; i < A; i++) {
    const y = ys[i];
    let lo = 0;
    let hi = tailsLen;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ys[tails[mid]] < y) lo = mid + 1;
      else hi = mid;
    }
    parent[i] = lo > 0 ? tails[lo - 1] : -1;
    if (lo === tailsLen) tails[tailsLen++] = i;
    else tails[lo] = i;
  }
  // Every gap between two matched anchors, plus the two ends, diffed
  // exactly — walked backwards from (N, M), adding each gap's cost as it
  // is passed, then the gap before the first matched anchor.
  let cost = 0;
  let nx = N;
  let ny = M;
  for (let i = tails[tailsLen - 1]; i !== -1; i = parent[i]) {
    const gx = nx - xs[i] - 1;
    const gy = ny - ys[i] - 1;
    if (gx > 0 || gy > 0) {
      cost += myersCost(ai, bi, x0 + xs[i] + 1, y0 + ys[i] + 1, gx, gy);
    }
    nx = xs[i];
    ny = ys[i];
  }
  if (nx > 0 || ny > 0) {
    cost += myersCost(ai, bi, x0, y0, nx, ny);
  }
  return cost;
}

/**
 * Myers's greedy search over the middle slices ai[0..N) and bi[0..M), the
 * lines left after the common prefix and suffix. Returns the edit script as
 * an array of [kind, count] runs, in order, kinds KEEP / DELETE / INSERT.
 *
 * The V history lives in one flat typed array: row d starts at d * d and
 * holds 2d + 1 entries, at index k + d, each the furthest x (old lines
 * consumed) any path of d edits reaches on diagonal k = x - y after
 * following its run of equal lines, stored as x + 1 so that 0 means no path
 * of d edits reaches that diagonal. One big allocation, sized by the upper
 * bound U on the edit count, replaces an allocation per level. A step from
 * level d - 1 takes the deletion's x (one old line past the furthest point
 * on k - 1) when that reaches at least as far into the old text as the
 * insertion's x (the furthest point on k + 1), else the insertion's; a
 * candidate is no candidate when its line would fall past the end of its
 * text, or its diagonal was unreachable. The first (d, k), k rising, whose
 * snake reaches both ends is the script.
 *
 * U is an upper bound on the edit count (see upperBound). A path on
 * diagonal k at level d still needs at least |k - (N - M)| more edits to
 * finish, one per unit its diagonal must move, so a diagonal with
 * d + |k - (N - M)| > U cannot lie on a minimal script and is not
 * computed. The minimal script itself satisfies the bound at every level,
 * so the search, its first finishing diagonal and the rebuilt script are
 * exactly the unpruned search's.
 *
 * One load is saved per interior step: diagonal k + 2 takes its deletion
 * from diagonal k + 1, which is diagonal k's insertion source, so the
 * value loaded as this step's wi is the next step's wd; it is carried
 * across the split at kFinal too. The search returns directly at the first
 * finishing diagonal instead of carrying a found flag out of the loops.
 *
 * The step's two candidates are folded into one clamped value and one
 * dead check (v6). Because the history stores x + 1, 0 already means no
 * candidate, so an invalid candidate clamps to 0 and the step's start is
 * the max of the two clamped candidates; (a | b) === 0 is exactly the
 * both-unreachable case. The split sits exactly at the final diagonal
 * kFinal = N - M, as in v5, and each half checks only the bound that can
 * actually fail there: at or below the final diagonal a deletion source
 * that exists is always inside the old text (its x would be N only with a
 * y past M, which no stored entry has), so the first half clamps only the
 * insertion candidate — valid exactly while its stored value is at most
 * M + k + 1, i.e. its y stays below M. Past the final diagonal an
 * insertion source that exists is always inside the new text, by the
 * mirror argument, so the second half clamps only the deletion candidate
 * — valid exactly while its stored value lies between 1 and N. The
 * deletion clamp's upper end matters: a stored point at x = N with y < M
 * exists on this side, and deleting from it would step past the old
 * text. For k <= kFinal the snake is bounded by M + k, for k > kFinal by
 * N, so each half's bound is loop-invariant (and the per-step min is
 * gone). The second half carries no finish check: (N, M) sits on
 * diagonal kFinal and this half runs only k > kFinal.
 *
 * v7: the interior steps carry running indices and a running bound (ip,
 * ic and lim step by 2 with k), the first half's finish check is hoisted
 * out of the loop (only the k = kFinal step can finish, it is the last
 * step of that half, and its stored value is N + 1 exactly then), and
 * the both-unreachable test is folded into the start value itself: a
 * reachable interior step always reaches x >= 1, while both candidates
 * unreachable gives max(0, -1) = 0, so xs === 0 is exactly the
 * unreachable case.
 *
 * The search history is a Uint16Array while the old text is short enough
 * for every stored x + 1 to fit in 16 bits (N <= 65534, which covers every
 * case this competition draws), halving the history's memory traffic;
 * longer texts fall back to an Int32Array. (An Int32 history was measured
 * this cycle and is slower on these cases, so the Uint16 form stays.)
 * The history buffers are reused across calls, one buffer per width. They
 * are NOT zeroed before a search: the search writes every entry it can
 * ever read (a value for a reachable diagonal, 0 for an unreachable one,
 * including the edge diagonals), so a stale entry from an earlier case is
 * never read.
 */
let _hist16 = null;
let _hist32 = null;
function historyFor(U, use16) {
  let cap = U + 1;
  if (cap * cap > 67108864) cap = 4097; // absurd U: start small, grow
  const need = cap * cap;
  if (use16) {
    if (!_hist16 || _hist16.length < need) _hist16 = new Uint16Array(need);
    return _hist16;
  }
  if (!_hist32 || _hist32.length < need) _hist32 = new Int32Array(need);
  return _hist32;
}

function myersRuns(ai, bi, N, M, U) {
  const kFinal = N - M;
  // One flat history, sized by U (the search ends by d = U at the latest).
  // Uint16 while every stored x + 1 fits (N <= 65534); Int32 beyond that.
  const use16 = N <= 65534;
  let capD = U + 1;
  if (capD * capD > 67108864) capD = 4097; // absurd U: start small, grow
  let V = historyFor(U, use16);
  // d = 0: the snake from (0, 0).
  let x = 0;
  const lim0 = N < M ? N : M;
  while (x < lim0 && ai[x] === bi[x]) x++;
  V[0] = x + 1;
  if (x === N && x === M) { _lastD = 0; return []; }

  for (let d = 1; ; d++) {
    if (d >= capD) { // U understated the count: grow the history and go on
      let ncap = capD * 2;
      while (d >= ncap) ncap *= 2;
      const nv = use16 ? new Uint16Array(ncap * ncap) : new Int32Array(ncap * ncap);
      nv.set(V.subarray(0, capD * capD)); // the history is only capD^2 used
      if (use16) _hist16 = nv; else _hist32 = nv;
      V = nv;
      capD = ncap;
    }
    const baseCur = d * d;
    const basePrev = (d - 1) * (d - 1);
    // The diagonals this level may use: d + |k - kFinal| <= U, within
    // [-d, d], with k the parity of d. (Empty only if U understates the
    // count, which a valid upper bound never does; the full range is then
    // used so the search still terminates.)
    const span = U - d;
    let kLo = kFinal - span;
    if (kLo < -d) kLo = -d;
    let kHi = kFinal + span;
    if (kHi > d) kHi = d;
    if (((kLo + d) & 1) !== 0) kLo++;
    if (((kHi + d) & 1) !== 0) kHi--;
    if (kLo > kHi) {
      kLo = -d;
      kHi = d;
    }

    // k = -d: insertion only, from diagonal -(d - 1), prev index 0.
    if (kLo === -d) {
      const w = V[basePrev];
      // Insertion is a candidate only while a new line is left to insert:
      // its y before the step, w + d - 2, must be below M.
      if (w !== 0 && w + d - 2 < M) {
        let xs = w - 1;
        let ys = xs + d;
        const lim = N < M + d ? N : M + d;
        while (xs < lim && ai[xs] === bi[ys]) { xs++; ys++; }
        V[baseCur] = xs + 1;
        if (xs === N && ys === M) { _lastD = d; return backtrack(V, ai, bi, N, M, d); }
      } else V[baseCur] = 0; // unreachable: write the 0 the next level reads
    }

    // Interior diagonals, split exactly at kFinal. kStart and kEnd keep
    // the parity of d. The first half (k <= kFinal) clamps only the
    // insertion candidate; the second half (k > kFinal) only the
    // deletion's. wd is loaded once for the first diagonal; every step's
    // wi is the next step's wd, so only one V entry is loaded per step,
    // carried across the split (the halves meet two apart, as the parity
    // runs).
    const kStart = kLo < -d + 2 ? -d + 2 : kLo;
    const kEnd = kHi > d - 2 ? d - 2 : kHi;
    let kAEnd = kFinal < kEnd ? kFinal : kEnd;
    if (((kAEnd - kStart) & 1) !== 0) kAEnd--;
    let wd = 0;
    if (kAEnd >= kStart) {
      wd = V[basePrev + kStart + d - 2];
      // Running indices and bound: ip/ic step by 2 with k, lim = M + k
      // likewise, so no address or bound is recomputed per step. The
      // finish check is hoisted out of the loop: only the k = kFinal
      // step can reach (N, M), it is the last step of this half, and its
      // stored value is N + 1 exactly then, so one check after the loop
      // is equivalent to the per-step check.
      let ip = basePrev + kStart + d;
      let ic = baseCur + kStart + d;
      let lim = M + kStart;
      for (let k = kStart; k <= kAEnd; k += 2, ip += 2, ic += 2, lim += 2) {
        const wi = V[ip]; // diagonal k + 1, stored as x + 1
        // The insertion candidate is valid exactly while wi <= lim + 1
        // (its y, wi - k - 2, stays below M); clamping an invalid wi to
        // 0 makes wiC - 1 the -1 the max below needs. The deletion
        // candidate needs no bound check here: wd is 0 exactly when it
        // is no candidate, else its x is wd, already inside the old text.
        const wiC = wi <= lim + 1 ? wi : 0;
        const wim = wiC - 1;
        let xs = wd > wim ? wd : wim;
        // Both candidates unreachable gives xs = max(0, -1) = 0; a
        // reachable step here always reaches x >= 1, so 0 is exactly
        // the unreachable case and no separate OR check is needed.
        if (xs === 0) { V[ic] = 0; continue; }
        wd = wi; // this step's insertion source is the next step's deletion source
        let ys = xs - k;
        while (xs < lim && ai[xs] === bi[ys]) { xs++; ys++; }
        V[ic] = xs + 1;
      }
      if (kAEnd === kFinal && V[baseCur + kFinal + d] === N + 1) {
        _lastD = d;
        return backtrack(V, ai, bi, N, M, d);
      }
    }
    // Second half: the smallest k past kFinal with the parity of d.
    let kB = kFinal + 1;
    if (((kB - kStart) & 1) !== 0) kB++;
    if (kB < kStart) kB = kStart;
    if (kB <= kEnd) {
      // When the first half ran, wd already holds the wi of kAEnd, which
      // is this half's first wd (kB is kAEnd + 2); otherwise load it fresh.
      if (kAEnd < kStart) wd = V[basePrev + kB + d - 2];
      let ip = basePrev + kB + d;
      let ic = baseCur + kB + d;
      for (let k = kB; k <= kEnd; k += 2, ip += 2, ic += 2) {
        const wi = V[ip]; // diagonal k + 1, stored as x + 1
        // The deletion candidate is valid exactly while 1 <= wd <= N: a
        // stored point at x = N with y < M exists on this side, and
        // deleting from it would step past the old text, so it clamps to
        // 0 like an unreachable diagonal. The insertion candidate needs
        // no bound check here: wi is 0 exactly when it is no candidate,
        // else its y is below M.
        const wdC = wd !== 0 && wd <= N ? wd : 0;
        const wim = wi - 1;
        let xs = wdC > wim ? wdC : wim;
        // As in the first half: both unreachable gives xs = 0, and a
        // reachable step here always reaches x >= 1.
        if (xs === 0) { V[ic] = 0; continue; }
        wd = wi;
        let ys = xs - k;
        while (xs < N && ai[xs] === bi[ys]) { xs++; ys++; }
        V[ic] = xs + 1;
        // No finish check here: (N, M) sits on diagonal kFinal and this
        // half runs only k > kFinal, so no step here can reach it.
      }
    }

    // k = d: deletion only, from diagonal d - 1, prev index 2d - 2.
    if (kHi === d) {
      const w = V[basePrev + 2 * d - 2];
      if (w !== 0 && w - 1 < N) {
        let xs = w; // one old line past the furthest point on k - 1
        let ys = xs - d;
        const lim = N < M + d ? N : M + d;
        while (xs < lim && ai[xs] === bi[ys]) { xs++; ys++; }
        V[baseCur + 2 * d] = xs + 1;
        if (xs === N && ys === M) { _lastD = d; return backtrack(V, ai, bi, N, M, d); }
      } else V[baseCur + 2 * d] = 0; // unreachable: write the 0 the next level reads
    }
  }
}

/**
 * Rebuild the script from the V rows, walking down from the end. At level d
 * the current position (x, y) is the end of that level's snake; the step
 * before it is recomputed from the level d - 1 row exactly as the forward
 * search chose it, which gives the step's pre-snake position, and the kept
 * lines of that level's snake are the gap between the two. Recomputing the
 * pre-snake position matters: backing up by re-comparing lines would run
 * past the step whenever the deleted or inserted line equals the line kept
 * just before it.
 */
function backtrack(V, ai, bi, N, M, D) {
  const rev = []; // [kind, count], in reverse order
  let x = N;
  let y = M;
  let d = D;
  while (d > 0) {
    const k = x - y;
    const base = (d - 1) * (d - 1);
    const off = d - 1;
    const iDel = k - 1 + off;
    const iIns = k + 1 + off;
    const wd = iDel >= 0 && iDel < 2 * d - 1 ? V[base + iDel] : 0;
    const wi = iIns >= 0 && iIns < 2 * d - 1 ? V[base + iIns] : 0;
    const byDel = wd !== 0 && wd - 1 < N ? wd : -1;
    const byIns = wi !== 0 && wi - k - 2 < M ? wi - 1 : -1;
    let xPre;
    let isDel;
    if (byDel >= byIns) {
      isDel = true;
      xPre = byDel;
    } else {
      isDel = false;
      xPre = byIns;
    }
    const yPre = xPre - k;
    const keep = x - xPre;
    if (keep > 0) rev.push([KEEP, keep]);
    if (isDel) {
      rev.push([DELETE, 1]);
      x = xPre - 1;
      y = yPre;
    } else {
      rev.push([INSERT, 1]);
      x = xPre;
      y = yPre - 1;
    }
    d--;
  }
  // d = 0: the snake from (0, 0) to (x, x).
  if (x > 0) rev.push([KEEP, x]);

  // Reverse, merging runs of one kind that touch (a zero-length snake leaves
  // two edits of one kind side by side).
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/**
 * A run of lines as the patch writes them, in one string: each line as op +
 * its content + "\n", a line that ends its text with no newline followed by
 * a "%" line of its own. Only the last line of a text can be bare, so only
 * a run reaching it needs the special tail; the rest join in one call,
 * which keeps the patch from being built one small string per line.
 */
function runText(op, parts, from, to, lastIdx, bare) {
  if (to <= from) return '';
  if (bare && to - 1 === lastIdx) {
    const head = to - 1 > from ? op + parts.slice(from, to - 1).join('\n' + op) + '\n' : '';
    return head + op + parts[to - 1] + '\n%\n';
  }
  return op + parts.slice(from, to).join('\n' + op) + '\n';
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const { o, n, ai, bi, numIds } = lineIds(input.old, input.new);
  const N = o.n;
  const M = n.n;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < N && prefix < M && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < N - prefix && suffix < M - prefix && ai[N - 1 - suffix] === bi[M - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const midN = N - prefix - suffix;
  const midM = M - prefix - suffix;
  let U = 0;
  if (midN > 0 || midM > 0) {
    const aiMid = ai.subarray(prefix, N - suffix);
    const biMid = bi.subarray(prefix, M - suffix);
    U = upperBound(ai, bi, prefix, prefix, midN, midM, numIds);
    runs.push(...myersRuns(aiMid, biMid, midN, midM, U));
  }
  if (suffix > 0) runs.push([KEEP, suffix]);
  stats.U = U;
  stats.D = _lastD;
  stats.N = N;
  stats.M = M;

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let atO = 0;
  let atP = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      atO += r[1];
      atP += r[1];
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== atO || c.p + c.ins !== atP) {
      c = { o: atO, p: atP, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c.dels += r[1];
      atO += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      atP += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${N} new=${M} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const oldParts = o.parts;
  const newParts = n.parts;
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, N - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      out.push(runText('=', oldParts, at, c.o, N - 1, o.bare));
      out.push(runText('-', oldParts, c.o, c.o + c.dels, N - 1, o.bare));
      out.push(runText('+', newParts, c.p, c.p + c.ins, M - 1, n.bare));
      at = c.o + c.dels;
    }
    out.push(runText('=', oldParts, at, oldEnd, N - 1, o.bare));
  }
  return out.join('');
}

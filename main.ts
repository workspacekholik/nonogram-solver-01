// Nonogram solver — written from scratch for the make.fun bounty
// "Build the best nonogram solver" (nonogram-solver-01-run-20261202).
//
// Architecture (layer 1):
//   1. Exact line solver: forward-backward DP over block placements. For every
//      cell it decides whether it is filled in ALL placements consistent with
//      the known cells, empty in ALL of them, either, or the line is dead.
//   2. Propagation to a fixed point with a dirty queue (only lines touched by
//      a change are re-solved), counting every line solve as one unit of work.
//   3. One-shot probing: try both values of candidate cells (most constrained
//      lines first); a contradiction on one side locks the other value. An
//      effectiveness guard stops probing an instance when it locks almost
//      nothing (random large grids barely ever contradict on a single cell).
//   4. Depth-first search with grid copies, Luby restarts and alternating
//      value order. Branch cell = first unknown cell of the line with the
//      fewest unknowns.
//   5. Layer 2 (Gibbs) for tier-2 instances (40-50) that probing + DFS
//      cannot finish: belief propagation (damped, 15 rounds) + Gibbs
//      sampling over row placements with an annealed Boltzmann weight
//      (see solveGibbs). It solves ~40% of tier-2 failures on fresh sets.
//      Tier-3 (60-70) is skipped: Gibbs solved 0/11 there even with 4x
//      the sweep budget, so the wall budget is spent where it pays.
//   6. Fallback: whatever partial grid propagation produced (unknown -> '.'),
//      always written, so every instance is answered in valid format.
//   7. Determinism: every budget is counted in work units (line solves,
//      probe attempts, DFS nodes, Gibbs sweeps). No wall clock, no
//      Math.random; all pseudo-randomness comes from a fixed-seed generator.
//      Two runs on the same set therefore produce byte-identical output.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Cell states.
const U = 0;
const F = 1;
const E = 2;

type Clues = number[][];

interface Puzzle {
  id: string;
  w: number;
  h: number;
  rows: Clues;
  cols: Clues;
}

// ---------------------------------------------------------------------------
// Small deterministic RNG (mulberry32) — fixed seeds only, never the clock.
// ---------------------------------------------------------------------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Scratch buffers shared by every line solve of one instance, so the hot
// path allocates nothing. Sized for the largest line of the instance.
// ---------------------------------------------------------------------------
class Scratch {
  fwd: Uint8Array;
  bwd: Uint8Array;
  pre: Uint8Array; // first j blocks fit in [0, i); last block may end at i-1
  fp: Uint8Array; // cell is filled in some placement
  ep: Uint8Array; // cell is empty in some placement
  line: Int8Array; // one line's cells, copied in / written back out
  constructor(maxL: number, maxK: number) {
    const n = (maxL + 1) * (maxK + 1);
    this.fwd = new Uint8Array(n);
    this.bwd = new Uint8Array(n);
    this.pre = new Uint8Array(n);
    this.fp = new Uint8Array(maxL);
    this.ep = new Uint8Array(maxL);
    this.line = new Int8Array(maxL);
  }
}

// ---------------------------------------------------------------------------
// Exact line solver (in place on `cells`, length L, clue `blocks`).
// Returns -1 = contradiction, 0 = unchanged, 1 = changed.
//   fwd[i][j] = first j blocks fit inside cells [0, i) and a new block may
//               start at i (cell i-1 is empty, or i == 0).
//   bwd[i][j] = blocks j..k-1 fit inside cells [i, L) and a block may start
//               at i. A cell is forced filled iff it is filled in some valid
//   placement and empty in none; forced empty iff the reverse.
// ---------------------------------------------------------------------------
function solveLine(cells: Int8Array, L: number, blocks: number[], scr: Scratch): number {
  const k = blocks.length;
  const W = k + 1;
  const fwd = scr.fwd;
  const bwd = scr.bwd;
  const pre = scr.pre;
  const n = (L + 1) * W;
  fwd.fill(0, 0, n);
  bwd.fill(0, 0, n);
  pre.fill(0, 0, n);
  fwd[0] = 1;
  pre[0] = 1;
  for (let i = 0; i <= L; i++) {
    const base = i * W;
    for (let j = 0; j <= k; j++) {
      // A block may only start from a "ready" position (fwd): the previous
      // block ended at most at i-2, leaving a separator. Once placed, the
      // block lands in `pre` WITHOUT consuming its separator, so a gap cell
      // right after a block still counts as "first j blocks fit in [0, i)".
      if (fwd[base + j]) {
        pre[base + j] = 1;
        // Leave cell i empty.
        if (i < L && cells[i] !== F) fwd[base + W + j] = 1;
        // Place block j starting at i.
        if (j < k) {
          const b = blocks[j];
          const e = i + b;
          if (e <= L) {
            let ok = true;
            for (let t = i; t < e; t++) if (cells[t] === E) { ok = false; break; }
            if (ok) {
              pre[e * W + j + 1] = 1;
              if (e === L) fwd[L * W + j + 1] = 1;
              else if (cells[e] !== F) fwd[(e + 1) * W + j + 1] = 1;
            }
          }
        }
      }
      // Prefix fit also propagates through empty cells.
      if (pre[base + j] && i < L && cells[i] !== F) pre[base + W + j] = 1;
    }
  }
  if (!fwd[L * W + k]) return -1;
  bwd[L * W + k] = 1;
  for (let i = L; i >= 0; i--) {
    const base = i * W;
    for (let j = k; j >= 0; j--) {
      // Leave cell i empty.
      if (i < L && cells[i] !== F && bwd[base + W + j]) bwd[base + j] = 1;
      // Place block j starting at i.
      if (j < k) {
        const b = blocks[j];
        const e = i + b;
        if (e <= L) {
          let ok = true;
          for (let t = i; t < e; t++) if (cells[t] === E) { ok = false; break; }
          if (ok) {
            if (e === L) { if (j + 1 === k) bwd[base + j] = 1; }
            else if (cells[e] !== F && bwd[(e + 1) * W + j + 1]) bwd[base + j] = 1;
          }
        }
      }
    }
  }
  const fp = scr.fp;
  const ep = scr.ep;
  fp.fill(0, 0, L);
  ep.fill(0, 0, L);
  for (let j = 0; j <= k; j++) {
    for (let p = 0; p < L; p++) {
      // Cell p is empty in some placement iff the first j blocks fit in
      // [0, p) (last one may end at p-1, p being its separator) and the
      // remaining blocks fit in [p+1, L) with p as their separator.
      if (cells[p] !== F && pre[p * W + j] && bwd[(p + 1) * W + j]) ep[p] = 1;
    }
  }
  for (let j = 0; j < k; j++) {
    const b = blocks[j];
    for (let s = 0; s + b <= L; s++) {
      if (!fwd[s * W + j]) continue;
      const e = s + b;
      let cont = false;
      if (e === L) cont = j + 1 === k;
      else if (cells[e] !== F && bwd[(e + 1) * W + j + 1]) cont = true;
      if (!cont) continue;
      let ok = true;
      for (let t = s; t < e; t++) if (cells[t] === E) { ok = false; break; }
      if (!ok) continue;
      for (let t = s; t < e; t++) fp[t] = 1;
    }
  }
  let changed = 0;
  for (let p = 0; p < L; p++) {
    const a = fp[p];
    const b = ep[p];
    if (!a && !b) return -1;
    if (a && !b) { if (cells[p] !== F) { cells[p] = F; changed = 1; } }
    else if (b && !a) { if (cells[p] !== E) { cells[p] = E; changed = 1; } }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Board: one puzzle's grid plus unknown counts, with propagation.
// `work` counts line solves; `limit` caps them (deterministic budget).
// ---------------------------------------------------------------------------
const PROP_OK = 0;
const PROP_CONTRA = 1;
const PROP_OVER = 2;

class Board {
  w: number;
  h: number;
  rows: Clues;
  cols: Clues;
  g: Int8Array;
  rowU: Int32Array;
  colU: Int32Array;
  scr: Scratch;
  work = 0;
  limit: number;

  constructor(p: Puzzle, limit: number) {
    this.w = p.w;
    this.h = p.h;
    this.rows = p.rows;
    this.cols = p.cols;
    this.g = new Int8Array(p.w * p.h);
    this.rowU = new Int32Array(p.h).fill(p.w);
    this.colU = new Int32Array(p.w).fill(p.h);
    let maxK = 0;
    for (const c of p.rows) maxK = Math.max(maxK, c.length);
    for (const c of p.cols) maxK = Math.max(maxK, c.length);
    this.scr = new Scratch(Math.max(p.w, p.h), maxK);
    this.limit = limit;
  }

  clone(limit: number): Board {
    const b = Object.create(Board.prototype) as Board;
    b.w = this.w; b.h = this.h;
    b.rows = this.rows; b.cols = this.cols;
    b.g = this.g.slice();
    b.rowU = this.rowU.slice();
    b.colU = this.colU.slice();
    b.scr = this.scr;
    b.work = 0;
    b.limit = limit;
    return b;
  }

  unknownTotal(): number {
    let t = 0;
    for (let r = 0; r < this.h; r++) t += this.rowU[r];
    return t;
  }

  solved(): boolean {
    return this.unknownTotal() === 0;
  }

  setCell(idx: number, v: number): void {
    if (this.g[idx] === U) {
      const r = (idx / this.w) | 0;
      const c = idx % this.w;
      this.rowU[r]--;
      this.colU[c]--;
    }
    this.g[idx] = v;
  }

  // Solve one row, writing changes back and reporting changed columns.
  solveRow(r: number, changedCols: number[]): number {
    const w = this.w;
    const line = this.scr.line;
    const base = r * w;
    for (let c = 0; c < w; c++) line[c] = this.g[base + c];
    const st = solveLine(line, w, this.rows[r], this.scr);
    if (st < 0) return -1;
    if (st > 0) {
      for (let c = 0; c < w; c++) {
        if (line[c] !== this.g[base + c]) {
          if (this.g[base + c] === U) { this.rowU[r]--; this.colU[c]--; }
          this.g[base + c] = line[c];
          changedCols.push(c);
        }
      }
    }
    return st;
  }

  // Solve one column, writing changes back and reporting changed rows.
  solveCol(c: number, changedRows: number[]): number {
    const w = this.w;
    const h = this.h;
    const line = this.scr.line;
    for (let r = 0; r < h; r++) line[r] = this.g[r * w + c];
    const st = solveLine(line, h, this.cols[c], this.scr);
    if (st < 0) return -1;
    if (st > 0) {
      for (let r = 0; r < h; r++) {
        const idx = r * w + c;
        if (line[r] !== this.g[idx]) {
          if (this.g[idx] === U) { this.rowU[r]--; this.colU[c]--; }
          this.g[idx] = line[r];
          changedRows.push(r);
        }
      }
    }
    return st;
  }

  // Propagate to a fixed point. seedRows/seedCols start the dirty queues;
  // when both are null every line is seeded. Returns PROP_*.
  propagate(seedRows: number[] | null, seedCols: number[] | null): number {
    const qR: number[] = [];
    const qC: number[] = [];
    const inR = new Uint8Array(this.h);
    const inC = new Uint8Array(this.w);
    const pushR = (r: number): void => { if (!inR[r]) { inR[r] = 1; qR.push(r); } };
    const pushC = (c: number): void => { if (!inC[c]) { inC[c] = 1; qC.push(c); } };
    if (seedRows === null) { for (let r = 0; r < this.h; r++) pushR(r); }
    else for (const r of seedRows) pushR(r);
    if (seedCols === null) { for (let c = 0; c < this.w; c++) pushC(c); }
    else for (const c of seedCols) pushC(c);
    let headR = 0;
    let headC = 0;
    const tmp: number[] = [];
    while (headR < qR.length || headC < qC.length) {
      while (headR < qR.length) {
        const r = qR[headR++];
        inR[r] = 0;
        if (this.work >= this.limit) return PROP_OVER;
        this.work++;
        tmp.length = 0;
        const st = this.solveRow(r, tmp);
        if (st < 0) return PROP_CONTRA;
        if (st > 0) for (const c of tmp) pushC(c);
      }
      while (headC < qC.length) {
        const c = qC[headC++];
        inC[c] = 0;
        if (this.work >= this.limit) return PROP_OVER;
        this.work++;
        tmp.length = 0;
        const st = this.solveCol(c, tmp);
        if (st < 0) return PROP_CONTRA;
        if (st > 0) for (const r of tmp) pushR(r);
      }
    }
    return PROP_OK;
  }
}

// ---------------------------------------------------------------------------
// Probing (one round set): try both values of candidate cells. A side that
// contradicts locks the opposite value in the main board. Returns
// 'solved' | 'progress' | 'stalled' | 'over'. `lockedOut` counts locked cells.
// ---------------------------------------------------------------------------
function probeRound(
  b: Board,
  workBudget: number,
  maxCandidates: number,
): { status: string; locked: number; solvedBoard: Board | null; spent: number } {
  const startUnknown = b.unknownTotal();
  if (startUnknown === 0) return { status: 'solved', locked: 0, solvedBoard: b, spent: 0 };
  // Candidates: unknown cells, most constrained lines first.
  const cand: number[] = [];
  for (let i = 0; i < b.g.length; i++) if (b.g[i] === U) cand.push(i);
  cand.sort((a, c) => {
    const ra = (a / b.w) | 0; const ca = a % b.w;
    const rb = (c / b.w) | 0; const cb = c % b.w;
    const ka = b.rowU[ra] + b.colU[ca];
    const kb = b.rowU[rb] + b.colU[cb];
    return ka - kb || a - c;
  });
  let locked = 0;
  let spent = 0;
  const n = Math.min(maxCandidates, cand.length);
  for (let ci = 0; ci < n; ci++) {
    const idx = cand[ci];
    if (b.g[idx] !== U) continue;
    if (spent >= workBudget) return { status: 'over', locked, solvedBoard: null, spent };
    const r = (idx / b.w) | 0;
    const c = idx % b.w;
    let contraF = false;
    let contraE = false;
    let solved: Board | null = null;
    let branchF: Board | null = null;
    let branchE: Board | null = null;
    for (const v of [F, E]) {
      const t = b.clone(workBudget - spent);
      t.setCell(idx, v);
      const st = t.propagate([r], [c]);
      spent += t.work;
      if (st === PROP_CONTRA) {
        if (v === F) contraF = true; else contraE = true;
      } else if (st === PROP_OK && t.solved()) {
        solved = t;
      } else if (st === PROP_OK) {
        if (v === F) branchF = t; else branchE = t;
      }
      if (spent >= workBudget) break;
    }
    if (solved !== null) return { status: 'solved', locked, solvedBoard: solved, spent };
    if (contraF && !contraE) {
      b.setCell(idx, E);
      const st = b.propagate([r], [c]);
      if (st === PROP_CONTRA) return { status: 'over', locked, solvedBoard: null, spent };
      locked++;
    } else if (contraE && !contraF) {
      b.setCell(idx, F);
      const st = b.propagate([r], [c]);
      if (st === PROP_CONTRA) return { status: 'over', locked, solvedBoard: null, spent };
      locked++;
    } else if (!contraF && !contraE && branchF !== null && branchE !== null) {
      // Agreement merge: a cell forced to the same value by BOTH branches
      // holds in every solution (the probed cell must be F or E), so it
      // can be locked. This is what makes probing collapse medium
      // instances; contradiction-only probing barely moves them.
      const mergedRows: number[] = [];
      const mergedCols: number[] = [];
      let merged = 0;
      for (let i = 0; i < b.g.length; i++) {
        if (b.g[i] !== U) continue;
        const v = branchF.g[i];
        if (v !== U && v === branchE.g[i]) {
          b.setCell(i, v);
          mergedRows.push((i / b.w) | 0);
          mergedCols.push(i % b.w);
          merged++;
        }
      }
      if (merged > 0) {
        const st = b.propagate(mergedRows, mergedCols);
        if (st === PROP_CONTRA) return { status: 'over', locked, solvedBoard: null, spent };
        locked += merged;
      }
    }
    // Both sides stalled: no information. Both contradicted: impossible
    // for a solvable puzzle (would mean a bug); treat as stalled.
  }
  if (locked === 0) return { status: 'stalled', locked, solvedBoard: null, spent };
  const frac = locked / Math.max(1, startUnknown);
  void frac;
  return { status: 'progress', locked, solvedBoard: null, spent };
}

// ---------------------------------------------------------------------------
// DFS with node budget and restarts (Luby schedule, alternating value order).
// Returns the solved board, or null.
// ---------------------------------------------------------------------------
function dfs(b: Board, nodes: { n: number }, flip: boolean, seedR: number | null, seedC: number | null): Board | null {
  if (nodes.n <= 0) return null;
  nodes.n--;
  // The board is already at a fixed point except for the guessed cell, so
  // only its row and column need re-solving; the dirty queue carries the
  // cascade. A full re-propagation per node was ~100x slower.
  const st = seedR === null ? b.propagate(null, null) : b.propagate([seedR], [seedC]);
  if (st === PROP_CONTRA || st === PROP_OVER) return null;
  if (b.solved()) return b;
  // Branch cell: first unknown cell of the line with fewest unknowns.
  let bestIdx = -1;
  let bestKey = Infinity;
  for (let r = 0; r < b.h; r++) {
    if (b.rowU[r] === 0 || b.rowU[r] >= bestKey) continue;
    bestKey = b.rowU[r];
    for (let c = 0; c < b.w; c++) {
      const idx = r * b.w + c;
      if (b.g[idx] === U) { bestIdx = idx; break; }
    }
    if (bestKey === 1) break;
  }
  if (bestIdx < 0) {
    for (let c = 0; c < b.w; c++) {
      if (b.colU[c] === 0 || b.colU[c] >= bestKey) continue;
      bestKey = b.colU[c];
      for (let r = 0; r < b.h; r++) {
        const idx = r * b.w + c;
        if (b.g[idx] === U) { bestIdx = idx; break; }
      }
      if (bestKey === 1) break;
    }
  }
  if (bestIdx < 0) return null;
  const r = (bestIdx / b.w) | 0;
  const c = bestIdx % b.w;
  const order = flip ? [E, F] : [F, E];
  for (const v of order) {
    const t = b.clone(b.limit);
    t.setCell(bestIdx, v);
    const res = dfs(t, nodes, flip, r, c);
    if (res !== null) return res;
    if (nodes.n <= 0) return null;
  }
  return null;
}

function luby(i: number): number {
  // Luby sequence (1-based): 1,1,2,1,1,2,4,1,1,2,1,1,2,4,8,...
  let k = 1;
  while ((1 << k) - 1 < i) k++;
  if (i === (1 << k) - 1) return 1 << (k - 1);
  return luby(i - (1 << (k - 1)) + 1);
}

function dfsRestarts(b: Board, baseNodes: number, maxRestarts: number): Board | null {
  for (let i = 1; i <= maxRestarts; i++) {
    const nodes = { n: baseNodes * luby(i) };
    const t = b.clone(b.limit);
    const res = dfs(t, nodes, i % 2 === 0, null, null);
    if (res !== null) return res;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Verify a finished grid against the clues (internal check only).
// ---------------------------------------------------------------------------
function checkGrid(p: Puzzle, g: Int8Array): boolean {
  const { w, h } = p;
  for (let r = 0; r < h; r++) {
    const runs: number[] = [];
    let run = 0;
    for (let c = 0; c < w; c++) {
      if (g[r * w + c] === F) run++;
      else if (run > 0) { runs.push(run); run = 0; }
    }
    if (run > 0) runs.push(run);
    if (!sameRuns(runs, p.rows[r])) return false;
  }
  for (let c = 0; c < w; c++) {
    const runs: number[] = [];
    let run = 0;
    for (let r = 0; r < h; r++) {
      if (g[r * w + c] === F) run++;
      else if (run > 0) { runs.push(run); run = 0; }
    }
    if (run > 0) runs.push(run);
    if (!sameRuns(runs, p.cols[c])) return false;
  }
  return true;
}

function sameRuns(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Layer 2 — Gibbs engine for tier-3 instances (40-50) that L1 probing + DFS
// cannot finish. Belief propagation gives per-cell beliefs; then Gibbs
// sampling over row placements: every row stays a valid placement, and the
// energy is the sum of the columns' min-flips distances to validity. A row
// is resampled from its line DP weighted by exp(-columnDistance/tau), which
// samples exactly from that row's conditional Boltzmann distribution.
// Anneal tau down; stop early on E = 0 (verified). All budgets are sweep
// counts and all randomness comes from a fixed seed — fully deterministic.
// ---------------------------------------------------------------------------

class GLine {
  blocks: number[];
  L: number;
  k: number;
  offset: Int32Array;
  S: number;
  trans: Int32Array;
  init: number;
  accept: number[];
  constructor(blocks: number[], L: number) {
    this.blocks = blocks;
    this.L = L;
    const k = blocks.length;
    this.k = k;
    this.offset = new Int32Array(k + 1);
    let s = 0;
    for (let j = 0; j < k; j++) { this.offset[j] = s; s += blocks[j] + 1; }
    this.offset[k] = s;
    this.S = s + 1;
    this.trans = new Int32Array(this.S * 2).fill(-1);
    const idx = (j: number, r: number): number => (j === k ? this.offset[k] : this.offset[j] + r);
    for (let j = 0; j < k; j++) {
      this.trans[idx(j, 0) * 2 + 0] = idx(j, 0);
      this.trans[idx(j, 0) * 2 + 1] = idx(j, 1);
      for (let r = 1; r < blocks[j]; r++) this.trans[idx(j, r) * 2 + 1] = idx(j, r + 1);
      this.trans[idx(j, blocks[j]) * 2 + 0] = idx(j + 1, 0);
    }
    this.trans[idx(k, 0) * 2 + 0] = idx(k, 0);
    this.init = idx(0, 0);
    this.accept = [idx(k, 0)];
    if (k > 0) this.accept.push(idx(k - 1, blocks[k - 1]));
  }
}

interface GScratch {
  F: Float64Array;
  B: Float64Array;
  Fmin: Int32Array;
  Bmin: Int32Array;
}

function gMakeScratch(maxL: number, maxS: number): GScratch {
  const n = (maxL + 1) * maxS;
  return {
    F: new Float64Array(n),
    B: new Float64Array(n),
    Fmin: new Int32Array(n),
    Bmin: new Int32Array(n),
  };
}

// Min-plus line distance + per-cell post-flip distance (verified against
// brute force on small lines). cells: 0/1 values.
function gLineDist(info: GLine, cells: Uint8Array, flipDist: Int32Array | null, scr: GScratch): number {
  const { L, S, trans, init, accept } = info;
  const F = scr.Fmin;
  const B = scr.Bmin;
  const INF = 1e9;
  F.fill(INF, 0, (L + 1) * S);
  B.fill(INF, 0, (L + 1) * S);
  F[init] = 0;
  for (let i = 0; i < L; i++) {
    const x = cells[i];
    const f0 = i * S;
    const f1 = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      const fv = F[f0 + s];
      if (fv >= INF) continue;
      const t0 = trans[s * 2];
      const t1 = trans[s * 2 + 1];
      if (t0 >= 0) { const nv = fv + (x === 0 ? 0 : 1); if (nv < F[f1 + t0]) F[f1 + t0] = nv; }
      if (t1 >= 0) { const nv = fv + (x === 1 ? 0 : 1); if (nv < F[f1 + t1]) F[f1 + t1] = nv; }
    }
  }
  let d = INF;
  for (const a of accept) d = Math.min(d, F[L * S + a]);
  for (const a of accept) B[L * S + a] = 0;
  for (let i = L - 1; i >= 0; i--) {
    const x = cells[i];
    const b0 = i * S;
    const b1 = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      const t0 = trans[s * 2];
      const t1 = trans[s * 2 + 1];
      let best = INF;
      if (t0 >= 0) best = Math.min(best, (x === 0 ? 0 : 1) + B[b1 + t0]);
      if (t1 >= 0) best = Math.min(best, (x === 1 ? 0 : 1) + B[b1 + t1]);
      B[b0 + s] = best;
    }
  }
  if (flipDist) {
    for (let i = 0; i < L; i++) {
      const f0 = i * S;
      const b1 = (i + 1) * S;
      let a0 = INF;
      let a1 = INF;
      for (let s = 0; s < S; s++) {
        const fv = F[f0 + s];
        if (fv >= INF) continue;
        const t0 = trans[s * 2];
        const t1 = trans[s * 2 + 1];
        if (t0 >= 0) { const cand = fv + B[b1 + t0]; if (cand < a0) a0 = cand; }
        if (t1 >= 0) { const cand = fv + B[b1 + t1]; if (cand < a1) a1 = cand; }
      }
      const v = 1 - cells[i];
      flipDist[i] = v === 1 ? Math.min(a1, a0 + 1) : Math.min(a0, a1 + 1);
    }
  }
  return d;
}

// Sum-product forward-backward marginals for one line. w[i] = weight for F.
function gLineMarginals(info: GLine, w: Float64Array, marg: Float64Array, scr: GScratch): void {
  const { L, S, trans, init, accept } = info;
  const F = scr.F;
  const B = scr.B;
  for (let i = 0; i <= L; i++) for (let s = 0; s < S; s++) { F[i * S + s] = 0; B[i * S + s] = 0; }
  F[init] = 1;
  for (let i = 0; i < L; i++) {
    const f0 = i * S;
    const f1 = (i + 1) * S;
    const w1 = w[i];
    const w0 = 1 - w1;
    let sum = 0;
    for (let s = 0; s < S; s++) {
      const fv = F[f0 + s];
      if (fv === 0) continue;
      const t0 = trans[s * 2];
      const t1 = trans[s * 2 + 1];
      if (t0 >= 0) { F[f1 + t0] += fv * w0; sum += fv * w0; }
      if (t1 >= 0) { F[f1 + t1] += fv * w1; sum += fv * w1; }
    }
    if (sum > 0) { const inv = 1 / sum; for (let s = 0; s < S; s++) F[f1 + s] *= inv; }
  }
  for (const a of accept) B[L * S + a] = 1;
  for (let i = L - 1; i >= 0; i--) {
    const b0 = i * S;
    const b1 = (i + 1) * S;
    const w1 = w[i];
    const w0 = 1 - w1;
    let sum = 0;
    for (let s = 0; s < S; s++) {
      const t0 = trans[s * 2];
      const t1 = trans[s * 2 + 1];
      let v = 0;
      if (t0 >= 0) v += w0 * B[b1 + t0];
      if (t1 >= 0) v += w1 * B[b1 + t1];
      B[b0 + s] = v;
      sum += v;
    }
    if (sum > 0) { const inv = 1 / sum; for (let s = 0; s < S; s++) B[b0 + s] *= inv; }
  }
  for (let i = 0; i < L; i++) {
    const f0 = i * S;
    const b1 = (i + 1) * S;
    const w1 = w[i];
    let num = 0;
    let den = 0;
    for (let s = 0; s < S; s++) {
      const fv = F[f0 + s];
      if (fv === 0) continue;
      const t0 = trans[s * 2];
      const t1 = trans[s * 2 + 1];
      if (t0 >= 0) den += fv * (1 - w1) * B[b1 + t0];
      if (t1 >= 0) { const c = fv * w1 * B[b1 + t1]; num += c; den += c; }
    }
    marg[i] = den > 0 ? num / den : 0.5;
  }
}

// Sample a valid placement for a line from the weighted DP.
function gSamplePlacement(info: GLine, w: Float64Array, out: Uint8Array, rng: () => number, scr: GScratch): void {
  const { L, S, trans, init, accept } = info;
  const F = scr.F;
  for (let i = 0; i <= L; i++) for (let s = 0; s < S; s++) F[i * S + s] = 0;
  F[init] = 1;
  for (let i = 0; i < L; i++) {
    const f0 = i * S;
    const f1 = (i + 1) * S;
    const w1 = w[i];
    const w0 = 1 - w1;
    let sum = 0;
    for (let s = 0; s < S; s++) {
      const fv = F[f0 + s];
      if (fv === 0) continue;
      const t0 = trans[s * 2];
      const t1 = trans[s * 2 + 1];
      if (t0 >= 0) { F[f1 + t0] += fv * w0; sum += fv * w0; }
      if (t1 >= 0) { F[f1 + t1] += fv * w1; sum += fv * w1; }
    }
    if (sum > 0) { const inv = 1 / sum; for (let s = 0; s < S; s++) F[f1 + s] *= inv; }
  }
  let tot = 0;
  for (const a of accept) tot += F[L * S + a];
  let pick = rng() * tot;
  let state = accept[0];
  for (const a of accept) { pick -= F[L * S + a]; if (pick <= 0) { state = a; break; } }
  for (let i = L - 1; i >= 0; i--) {
    const w1 = w[i];
    const w0 = 1 - w[i];
    const cands: number[][] = [];
    let ctot = 0;
    for (let s = 0; s < S; s++) {
      const fv = F[i * S + s];
      if (fv === 0) continue;
      if (trans[s * 2] === state) { const wt = fv * w0; cands.push([s, 0, wt]); ctot += wt; }
      if (trans[s * 2 + 1] === state) { const wt = fv * w1; cands.push([s, 1, wt]); ctot += wt; }
    }
    let p2 = rng() * ctot;
    let chosen = cands[0];
    for (const cd of cands) { p2 -= cd[2]; if (p2 <= 0) { chosen = cd; break; } }
    out[i] = chosen[1];
    state = chosen[0];
  }
}

function gRunBP(p: Puzzle, rowInfo: GLine[], colInfo: GLine[], rounds: number, damping: number, scr: GScratch): Float64Array {
  const { w: W, h: H } = p;
  const msgR = new Float64Array(W * H).fill(0.5);
  const msgC = new Float64Array(W * H).fill(0.5);
  const belief = new Float64Array(W * H).fill(0.5);
  const w = new Float64Array(Math.max(W, H));
  const marg = new Float64Array(Math.max(W, H));
  const clip = (x: number): number => (x < 1e-4 ? 1e-4 : x > 1 - 1e-4 ? 1 - 1e-4 : x);
  for (let round = 0; round < rounds; round++) {
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < W; c++) w[c] = clip(msgC[r * W + c]);
      gLineMarginals(rowInfo[r], w, marg, scr);
      for (let c = 0; c < W; c++) msgR[r * W + c] = (1 - damping) * msgR[r * W + c] + damping * clip(marg[c]);
    }
    for (let c = 0; c < W; c++) {
      for (let r = 0; r < H; r++) w[r] = clip(msgR[r * W + c]);
      gLineMarginals(colInfo[c], w, marg, scr);
      for (let r = 0; r < H; r++) msgC[r * W + c] = (1 - damping) * msgC[r * W + c] + damping * clip(marg[r]);
    }
  }
  for (let i = 0; i < W * H; i++) {
    const a = msgR[i];
    const b = msgC[i];
    belief[i] = (a * b) / (a * b + (1 - a) * (1 - b));
  }
  return belief;
}

// Gibbs sampling for one puzzle. Returns a solved grid (0/1) or null.
// Budgets: maxSweeps sweeps; seed fixed. Deterministic.
// BP rounds for the Gibbs engine. 15 rounds matches the validated
// prototype exactly (same beliefs -> same sampled rows -> same solves);
// do not change without re-validating on the 10 fresh sets.
const GIBBS_BP_ROUNDS = 15;

function solveGibbs(p: Puzzle, maxSweeps: number, seed: number): Int8Array | null {
  const { w: W, h: H } = p;
  const rowInfo = p.rows.map((b) => new GLine(b, W));
  const colInfo = p.cols.map((b) => new GLine(b, H));
  let maxS = 0;
  for (const x of rowInfo) maxS = Math.max(maxS, x.S);
  for (const x of colInfo) maxS = Math.max(maxS, x.S);
  const scr = gMakeScratch(Math.max(W, H), maxS);
  const rng = mulberry32(seed);
  const belief = gRunBP(p, rowInfo, colInfo, GIBBS_BP_ROUNDS, 0.5, scr);
  const grid = new Uint8Array(W * H);
  const wbuf = new Float64Array(W);
  const place = new Uint8Array(W);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) wbuf[c] = belief[r * W + c];
    gSamplePlacement(rowInfo[r], wbuf, place, rng, scr);
    for (let c = 0; c < W; c++) grid[r * W + c] = place[c];
  }
  const colCells = new Uint8Array(H);
  const colDist = new Int32Array(W);
  const colFlip = new Int32Array(W * H);
  const recomputeCol = (c: number): void => {
    for (let r = 0; r < H; r++) colCells[r] = grid[r * W + c];
    colDist[c] = gLineDist(colInfo[c], colCells, colFlip.subarray(c * H, (c + 1) * H), scr);
  };
  let E = 0;
  for (let c = 0; c < W; c++) { recomputeCol(c); E += colDist[c]; }
  const order = new Int32Array(H);
  for (let r = 0; r < H; r++) order[r] = r;
  const TAU0 = 0.6;
  const TAUEND = 0.05;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    if (E === 0) break;
    const tau = TAU0 * Math.pow(TAUEND / TAU0, sweep / maxSweeps);
    for (let i = H - 1; i > 0; i--) {
      const j = (rng() * (i + 1)) | 0;
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }
    for (let oi = 0; oi < H; oi++) {
      const r = order[oi];
      for (let c = 0; c < W; c++) {
        const cur = grid[r * W + c];
        const dF = cur === 1 ? colDist[c] : colFlip[c * H + r];
        const dE = cur === 0 ? colDist[c] : colFlip[c * H + r];
        const wF = Math.exp(-dF / tau);
        const wE = Math.exp(-dE / tau);
        wbuf[c] = wF / (wF + wE);
      }
      gSamplePlacement(rowInfo[r], wbuf, place, rng, scr);
      let dE = 0;
      for (let c = 0; c < W; c++) {
        if (place[c] !== grid[r * W + c]) {
          grid[r * W + c] = place[c];
          const old = colDist[c];
          recomputeCol(c);
          dE += colDist[c] - old;
        }
      }
      E += dE;
      if (E === 0) break;
    }
  }
  if (E !== 0) return null;
  const g8 = new Int8Array(W * H);
  for (let i = 0; i < W * H; i++) g8[i] = grid[i] === 1 ? F : E;
  if (!checkGrid(p, g8)) return null;
  return g8;
}

// ---------------------------------------------------------------------------
// Solve one puzzle. Budgets are work units, never wall time.
// ---------------------------------------------------------------------------
function solvePuzzle(p: Puzzle): Int8Array {
  const cells = p.w * p.h;
  const tier = cells <= 900 ? 1 : cells <= 2500 ? 2 : 3;
  const b = new Board(p, 4_000_000);
  let st = b.propagate(null, null);
  if (st === PROP_OK && b.solved()) return b.g;
  if (st === PROP_CONTRA) return b.g; // cannot happen on a solvable puzzle

  // Probing: in rounds until a full round locks nothing (the reference
  // probe's fixed-point loop). No early stop on a weak round: a round that
  // locks few cells can still set up the next round's cascade.
  const probeBudget = tier === 1 ? 60_000 : tier === 2 ? 600_000 : 120_000;
  let spentProbe = 0;
  for (let round = 0; round < 12 && !b.solved() && spentProbe < probeBudget; round++) {
    const res = probeRound(b, probeBudget - spentProbe, 2000);
    spentProbe += res.spent;
    if (res.status === 'solved' && res.solvedBoard !== null) return res.solvedBoard.g;
    if (res.status === 'stalled' || res.status === 'over') break;
    if (res.locked === 0) break;
  }
  if (b.solved()) return b.g;

  // DFS with restarts — but only when probing left a small enough residue.
  // Cell DFS cannot crack hundreds of unknowns on these random grids
  // (measured: tens of seconds, zero solutions), so skip it there and save
  // the wall budget for the other instances.
  const unknown = b.unknownTotal();
  if (unknown <= 650) {
    const baseNodes = tier === 1 ? 2000 : tier === 2 ? 3000 : 120;
    const found = dfsRestarts(b, baseNodes, tier === 3 ? 3 : 4);
    if (found !== null) return found.g;
  }

  // Layer 2 (Gibbs) for tier-2 instances (40-50) that probing + DFS could
  // not finish: belief propagation + Gibbs sampling over row placements.
  // Measured on fresh sets: solves ~40% of tier-2 failures, in ~300 sweeps
  // when it works. Tier-3 (60-70) is skipped: Gibbs solved 0/11 there even
  // with 4x the sweep budget, so the wall budget is spent where it pays.
  if (tier === 2) {
    const gibbs = solveGibbs(p, 1000, 1);
    if (gibbs !== null) return gibbs;
  }
  return b.g;
}

// ---------------------------------------------------------------------------
// Parse one puzzle.txt.
// ---------------------------------------------------------------------------
function parsePuzzle(id: string, text: string): Puzzle {
  const lines = text.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
  const [w, h] = lines[0].split(/\s+/).map(Number);
  const parseClue = (s: string): number[] => (s === '0' ? [] : s.split(/\s+/).map(Number));
  const rows: Clues = [];
  const cols: Clues = [];
  for (let r = 0; r < h; r++) rows.push(parseClue(lines[1 + r]));
  for (let c = 0; c < w; c++) cols.push(parseClue(lines[1 + h + c]));
  return { id, w, h, rows, cols };
}

function gridText(p: Puzzle, g: Int8Array): string {
  const out: string[] = [];
  for (let r = 0; r < p.h; r++) {
    let line = '';
    for (let c = 0; c < p.w; c++) line += g[r * p.w + c] === F ? '#' : '.';
    out.push(line);
  }
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Main: instances smallest first, write each solution as soon as it is
// ready, always in valid format.
// ---------------------------------------------------------------------------
function main(): void {
  const ids = readdirSync(INPUT).sort();
  const puzzles: Puzzle[] = [];
  for (const id of ids) {
    try {
      const text = readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8');
      puzzles.push(parsePuzzle(id, text));
    } catch {
      // Skip unreadable entries; never crash the whole run.
    }
  }
  puzzles.sort((a, b) => a.w * a.h - b.w * b.h || (a.id < b.id ? -1 : 1));
  for (const p of puzzles) {
    const g = solvePuzzle(p);
    const ok = checkGrid(p, g);
    void ok;
    mkdirSync(join(OUTPUT, p.id), { recursive: true });
    writeFileSync(join(OUTPUT, p.id, 'solution.txt'), gridText(p, g), 'utf8');
  }
}

main();

// Nonogram solver — exact: line solving + single-cell probing + depth-first search.
//
// Design (one killer angle): probing at every decision point, not shallow guessing.
// The house baseline only line-solves and then tries <=100 single guesses with no
// nesting; on the random dense puzzles of this bounty that stalls with thousands of
// cells unknown. This solver (a) solves every line exactly with a forward/backward
// DP (the intersection of all placements consistent with the clue), (b) probes every
// unknown cell both ways until a fixed point, and (c) searches depth-first, branching
// on the cell of the most-constrained line whose fill-probability is nearest 1/2,
// with the more likely value tried first. All budgets are counted in work (line
// solves / nodes), never in wall-clock time, so two executions write identical bytes.
// No dependency, no network, no clock reads, no randomness.
//
// Input:  /input/<id>/puzzle.txt  ("<W> <H>", then H row clues, then W column clues;
//         an empty line's clue is "0") — or MAKEFUN_INPUT_DIR for local runs.
// Output: /output/<id>/solution.txt — H lines of exactly W '#' / '.' cells.
// A puzzle left unsolved still gets a valid-format grid (unknown cells as '.').

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Puzzle = { width: number; height: number; rows: number[][]; cols: number[][] };
type Status = 'solved' | 'stuck' | 'contradiction';

// ---------------------------------------------------------------------------
// Scratch buffers, allocated once and reused: the hot paths allocate nothing.
// Max line length / block count seen in this bounty: side <= 70, blocks <= 35.
const MAXL = 70;
const MAXK = 35;

function makeScratch() {
  return {
    // solveLine DP tables (0/1)
    fwd: new Uint8Array((MAXK + 1) * (MAXL + 1)),
    bwd: new Uint8Array((MAXK + 1) * (MAXL + 2)),
    emptyBefore: new Int32Array(MAXL + 1),
    filledBefore: new Int32Array(MAXL + 1),
    canEmpty: new Uint8Array(MAXL),
    fillMark: new Int32Array(MAXL + 1),
    cover: new Uint8Array(MAXL),
    forced: new Uint8Array(MAXL),
    // marginals DP tables (counts as doubles)
    fwdD: new Float64Array((MAXK + 1) * (MAXL + 1)),
    bwdD: new Float64Array((MAXK + 1) * (MAXL + 2)),
    marg: new Float64Array(MAXL),
    // line buffers
    rowBuf: new Int8Array(MAXL),
    rowOut: new Int8Array(MAXL),
    colBuf: new Int8Array(MAXL),
    colOut: new Int8Array(MAXL),
  };
}
type Scratch = ReturnType<typeof makeScratch>;

// ---------------------------------------------------------------------------
// One line solved exactly: `line` against `clue`; writes the cells every
// placement agrees on into `out`. False when no placement fits.
// Standard forward/backward DP over block placements.
function solveLine(line: Int8Array, clue: number[], out: Int8Array, s: Scratch): boolean {
  const L = line.length;
  const k = clue.length;
  // Fast path: a line with no known cell at all. The forced cells are exactly the
  // overlap of each block's leftmost and rightmost placement, and a cell no block
  // can reach is forced empty. O(k) instead of the full DP.
  let known = 0;
  for (let i = 0; i < L; i++) if (line[i] !== UNKNOWN) { known++; break; }
  if (known === 0) {
    // minPos[j]/maxPos[j]: earliest/latest start of block j.
    let total = 0;
    for (let j = 0; j < k; j++) total += clue[j]!;
    total += Math.max(0, k - 1);
    // coverage: cells some placement fills; forced: cells every placement fills.
    const cover = s.cover;
    const forced = s.forced;
    cover.fill(0, 0, L);
    forced.fill(0, 0, L);
    let minStart = 0;
    let maxStart = L - total;
    for (let j = 0; j < k; j++) {
      const len = clue[j]!;
      // block j starts in [minStart, maxStart]; it always covers [maxStart, minStart+len).
      for (let c = minStart; c < maxStart + len; c++) cover[c] = 1;
      for (let c = maxStart; c < minStart + len; c++) forced[c] = 1;
      minStart += len + 1;
      maxStart += len + 1;
    }
    for (let c = 0; c < L; c++) out[c] = forced[c] === 1 ? FILLED : cover[c] === 1 ? UNKNOWN : EMPTY;
    return true;
  }
  const { fwd, bwd, emptyBefore, filledBefore, canEmpty, fillMark } = s;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }

  const W1 = L + 1;
  fwd.fill(0, 0, (k + 1) * W1);
  for (let i = 0; i <= L; i++) fwd[i] = filledBefore[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W1;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
      const st = i - len;
      if (!ok && st >= 0 && emptyBefore[i] - emptyBefore[st] === 0) {
        if (j === 1) ok = fwd[st] === 1;
        else ok = st >= 1 && line[st - 1] !== FILLED && fwd[(j - 1) * W1 + st - 1] === 1;
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;

  const W2 = L + 2;
  bwd.fill(0, 0, (k + 1) * W2);
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = filledBefore[L] - filledBefore[i] === 0 ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && emptyBefore[e] - emptyBefore[i] === 0) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else ok = e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }

  canEmpty.fill(0, 0, L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) { canEmpty[c] = 1; break; }
    }
  }
  fillMark.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    for (let st = 0; st + len <= L; st++) {
      if (emptyBefore[st + len] - emptyBefore[st] !== 0) continue;
      const left = j === 0 ? fwd[st] === 1 : st >= 1 && line[st - 1] !== FILLED && fwd[j * W1 + st - 1] === 1;
      if (!left) continue;
      const e = st + len;
      const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[st]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Line solving to a fixed point on `grid` (changed in place). Only dirty lines
// are re-solved. `budget` counts line solves; hitting it stops with 'stuck'.
function propagate(
  p: Puzzle, grid: Int8Array, budget: number,
  dirtyRows: Uint8Array | null, dirtyCols: Uint8Array | null, s: Scratch,
): { status: Status; work: number } {
  const { width: W, height: H } = p;
  const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
  const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
  let work = 0;
  for (let more = true; more;) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) { s.rowBuf[x] = grid[y * W + x]; if (s.rowBuf[x] === UNKNOWN) unknown++; }
      if (unknown === 0) continue;
      if (++work > budget) return { status: 'stuck', work };
      const line = s.rowBuf.subarray(0, W);
      if (!solveLine(line, p.rows[y]!, s.rowOut, s)) return { status: 'contradiction', work };
      for (let x = 0; x < W; x++) {
        if (s.rowOut[x] !== line[x]) { grid[y * W + x] = s.rowOut[x]; colDirty[x] = 1; more = true; }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) { s.colBuf[y] = grid[y * W + x]; if (s.colBuf[y] === UNKNOWN) unknown++; }
      if (unknown === 0) continue;
      if (++work > budget) return { status: 'stuck', work };
      const line = s.colBuf.subarray(0, H);
      if (!solveLine(line, p.cols[x]!, s.colOut, s)) return { status: 'contradiction', work };
      for (let y = 0; y < H; y++) {
        if (s.colOut[y] !== line[y]) { grid[y * W + x] = s.colOut[y]; rowDirty[y] = 1; more = true; }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return { status: 'stuck', work };
  return { status: verify(p, grid) ? 'solved' : 'contradiction', work };
}

function lineClue(cells: ArrayLike<number>): number[] {
  const out: number[] = [];
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) { out.push(run); run = 0; }
  }
  if (run > 0) out.push(run);
  return out;
}

function verify(p: Puzzle, grid: Int8Array): boolean {
  const { width: W, height: H } = p;
  const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), p.rows[y]!)) return false;
  for (let x = 0; x < W; x++) {
    const col: number[] = [];
    for (let y = 0; y < H; y++) col.push(grid[y * W + x]!);
    if (!same(lineClue(col), p.cols[x]!)) return false;
  }
  return true;
}

function countUnknown(grid: Int8Array): number {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

// ---------------------------------------------------------------------------
// Per-cell fill probability of one partial line (exact, by counting placements).
// Returns null when the line has no placement.
function lineMarg(line: Int8Array, clue: number[], s: Scratch): Float64Array | null {
  const L = line.length;
  const k = clue.length;
  const { fwdD, bwdD, marg, emptyBefore, filledBefore } = s;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number) => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a: number, b: number) => filledBefore[b] - filledBefore[a] === 0;
  const W1 = L + 1;
  fwdD.fill(0, 0, (k + 1) * W1);
  for (let i = 0; i <= L; i++) fwdD[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    for (let i = 1; i <= L; i++) {
      let v = fwdD[j * W1 + i - 1] > 0 && line[i - 1] !== FILLED ? fwdD[j * W1 + i - 1]! : 0;
      const st = i - len;
      if (st >= 0 && noEmpty(st, i)) {
        if (j === 1) v += fwdD[st]!;
        else if (st >= 1 && line[st - 1] !== FILLED) v += fwdD[(j - 1) * W1 + st - 1]!;
      }
      fwdD[j * W1 + i] = Math.min(v, 1e300);
    }
  }
  const total = fwdD[k * W1 + L]!;
  if (total === 0) return null;
  const W2 = L + 2;
  bwdD.fill(0, 0, (k + 1) * W2);
  for (let i = 0; i <= L; i++) bwdD[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    for (let i = L - 1; i >= 0; i--) {
      let v = line[i] !== FILLED && bwdD[j * W2 + i + 1]! > 0 ? bwdD[j * W2 + i + 1]! : 0;
      const e = i + len;
      if (e <= L && noEmpty(i, e)) {
        if (j === k - 1) v += bwdD[k * W2 + e]!;
        else if (e < L && line[e] !== FILLED) v += bwdD[(j + 1) * W2 + e + 1]!;
      }
      bwdD[j * W2 + i] = Math.min(v, 1e300);
    }
  }
  marg.fill(0, 0, L);
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    for (let st = 0; st + len <= L; st++) {
      if (!noEmpty(st, st + len)) continue;
      let left = 0;
      if (j === 0) left = fwdD[st]!;
      else if (st >= 1 && line[st - 1] !== FILLED) left = fwdD[j * W1 + st - 1]!;
      if (!left) continue;
      const e = st + len;
      let right = 0;
      if (j === k - 1) right = bwdD[k * W2 + e]!;
      else if (e < L && line[e] !== FILLED) right = bwdD[(j + 1) * W2 + e + 1]!;
      if (!right) continue;
      const w = (left * right) / total;
      for (let c = st; c < e; c++) marg[c]! += w;
    }
  }
  return marg.subarray(0, L);
}

// ---------------------------------------------------------------------------
// Probing on `grid` (changed in place): line solving, then each unknown cell
// tried both ways; a contradicting value is ruled out, cells both trials agree
// on are set; repeat until a full pass moves nothing. Work-counted.
function probe(p: Puzzle, grid: Int8Array, budget: number, s: Scratch): { status: Status; work: number } {
  const { width: W, height: H } = p;
  let work = 0;
  let r = propagate(p, grid, budget, null, null, s);
  work += r.work;
  if (r.status !== 'stuck' || work > budget) return { status: r.status, work };
  const trialGrid = new Int8Array(grid.length);
  // Trials run a FULL propagate: the cascade is the point of probing — a trial
  // capped to a few line solves settles nothing on these puzzles (measured:
  // i005 went from solved to 1840 unknown with capped trials).
  const drA = new Uint8Array(H);
  const dcA = new Uint8Array(W);
  const drB = new Uint8Array(H);
  const dcB = new Uint8Array(W);
  let passes = 0;
  for (let moved = true; moved && passes < 8;) {
    passes++;
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (work > budget) return { status: 'stuck', work };
      const y = (cell / W) | 0;
      const x = cell % W;
      // Trial FILLED.
      trialGrid.set(grid);
      trialGrid[cell] = FILLED;
      drA.fill(0); drA[y] = 1;
      dcA.fill(0); dcA[x] = 1;
      const a = propagate(p, trialGrid, budget - work, drA, dcA, s);
      work += a.work;
      if (a.status === 'solved') { grid.set(trialGrid); return { status: 'solved', work }; }
      const gridA = trialGrid.slice();
      // Trial EMPTY.
      trialGrid.set(grid);
      trialGrid[cell] = EMPTY;
      drB.fill(0); drB[y] = 1;
      dcB.fill(0); dcB[x] = 1;
      const b = propagate(p, trialGrid, budget - work, drB, dcB, s);
      work += b.work;
      if (work > budget) return { status: 'stuck', work };
      if (b.status === 'solved' && a.status === 'contradiction') { grid.set(trialGrid); return { status: 'solved', work }; }
      if (a.status === 'contradiction' && b.status === 'contradiction') return { status: 'contradiction', work };
      if (a.status === 'contradiction') { grid.set(trialGrid); moved = true; continue; }
      if (b.status === 'contradiction') { grid.set(gridA); moved = true; continue; }
      // Both stuck: keep what both trials agree on.
      let changed = false;
      for (let i = 0; i < grid.length; i++) {
        if (grid[i] === UNKNOWN && gridA[i] !== UNKNOWN && gridA[i] === trialGrid[i]) {
          grid[i] = gridA[i];
          changed = true;
        }
      }
      if (changed) {
        moved = true;
        r = propagate(p, grid, budget - work, null, null, s);
        work += r.work;
        if (r.status !== 'stuck') return { status: r.status, work };
      }
    }
  }
  return { status: 'stuck', work };
}

// ---------------------------------------------------------------------------
// Depth-first search: propagate, then branch on the first unknown cell of the
// line (row or column) with the fewest unknown cells, choosing the cell whose
// fill-probability is nearest 1/2 and trying the likelier value first.
function search(
  p: Puzzle, grid: Int8Array, nodeBudget: number, workBudget: number, s: Scratch,
): { status: Status; work: number; nodes: number } {
  const { width: W, height: H } = p;
  let work = 0;
  let nodes = 0;
  let aborted = false;

  function pickBranch(g: Int8Array): { cell: number; marg: number } | null {
    let bestKind = '';
    let bestIdx = -1;
    let bestUnk = Infinity;
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (let x = 0; x < W; x++) if (g[y * W + x] === UNKNOWN) n++;
      if (n > 0 && n < bestUnk) { bestUnk = n; bestKind = 'r'; bestIdx = y; }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) if (g[y * W + x] === UNKNOWN) n++;
      if (n > 0 && n < bestUnk) { bestUnk = n; bestKind = 'c'; bestIdx = x; }
    }
    if (bestIdx < 0) return null;
    let cell = -1;
    let m = 0.5;
    let bestScore = Infinity;
    if (bestKind === 'r') {
      const y = bestIdx;
      for (let x = 0; x < W; x++) s.rowBuf[x] = g[y * W + x];
      const mg = lineMarg(s.rowBuf.subarray(0, W), p.rows[y]!, s);
      for (let x = 0; x < W; x++) {
        if (g[y * W + x] !== UNKNOWN) continue;
        const mm = mg ? mg[x]! : 0.5;
        const sc = Math.abs(mm - 0.5);
        if (sc < bestScore) { bestScore = sc; cell = y * W + x; m = mm; }
      }
    } else {
      const x = bestIdx;
      for (let y = 0; y < H; y++) s.colBuf[y] = g[y * W + x];
      const mg = lineMarg(s.colBuf.subarray(0, H), p.cols[x]!, s);
      for (let y = 0; y < H; y++) {
        if (g[y * W + x] !== UNKNOWN) continue;
        const mm = mg ? mg[y]! : 0.5;
        const sc = Math.abs(mm - 0.5);
        if (sc < bestScore) { bestScore = sc; cell = y * W + x; m = mm; }
      }
    }
    return { cell, marg: m };
  }

  function dfs(g: Int8Array, dr: Uint8Array | null, dc: Uint8Array | null): Status {
    if (aborted || nodes >= nodeBudget || work > workBudget) { aborted = true; return 'stuck'; }
    nodes++;
    const r = propagate(p, g, workBudget - work, dr, dc, s);
    work += r.work;
    if (work > workBudget) { aborted = true; return 'stuck'; }
    if (r.status === 'contradiction') return 'contradiction';
    if (r.status === 'solved') return 'solved';
    const br = pickBranch(g);
    if (!br) return verify(p, g) ? 'solved' : 'contradiction';
    const vals = br.marg >= 0.5 ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of vals) {
      const g2 = g.slice();
      g2[br.cell] = v;
      const y = (br.cell / W) | 0;
      const x = br.cell % W;
      const ndr = new Uint8Array(H); ndr[y] = 1;
      const ndc = new Uint8Array(W); ndc[x] = 1;
      const out = dfs(g2, ndr, ndc);
      if (out === 'solved') { g.set(g2); return 'solved'; }
      if (aborted) return 'stuck';
    }
    return 'contradiction';
  }

  const status = dfs(grid, null, null);
  return { status: aborted ? 'stuck' : status, work, nodes };
}

// ---------------------------------------------------------------------------
// Per-puzzle driver: line solving, then probing, then DFS. Budgets scale with
// puzzle size (cells); everything is work-counted and deterministic.
function solvePuzzle(p: Puzzle, s: Scratch): { grid: Int8Array; solved: boolean; work: number; nodes: number; unk: number } {
  const N = p.width * p.height;
  const grid = new Int8Array(N);
  let work = 0;
  let nodes = 0;
  // Budgets are sized by measured cost, not hope: on the practice set the 60-70
  // puzzles do NOT yield to probing (probe leaves ~4023/4024 unknown) or to DFS
  // (30k nodes: still ~4023 unknown). Spending 70 s on each would blow the 60 s
  // wall for the whole set and score 0 everywhere, so big puzzles get a small
  // probe + a small DFS — enough to catch an easier final-set draw — and the
  // certain points (small/medium) are banked first. Total local wall ~15 s.
  const probeBudget = N <= 1100 ? 40000 : N <= 2600 ? 120000 : 10000;
  const nodeBudget = N <= 1100 ? 10000 : N <= 2600 ? 30000 : 500;
  const workBudget = probeBudget + nodeBudget * 40;

  const pr = probe(p, grid, probeBudget, s);
  work += pr.work;
  if (pr.status === 'solved') return { grid, solved: true, work, nodes, unk: 0 };
  if (pr.status === 'contradiction') return { grid, solved: false, work, nodes, unk: countUnknown(grid) };
  const sr = search(p, grid, nodeBudget, workBudget - work, s);
  work += sr.work;
  nodes += sr.nodes;
  const solved = sr.status === 'solved';
  return { grid, solved, work, nodes, unk: solved ? 0 : countUnknown(grid) };
}

// ---------------------------------------------------------------------------
function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let row = '';
    for (let x = 0; x < p.width; x++) row += grid[y * p.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const s = makeScratch();
for (const id of readdirSync(I).sort()) {
  const p = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const r = solvePuzzle(p, s);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(p, r.grid));
  console.error(`${id} ${p.width}x${p.height} solved=${r.solved} unk=${r.unk} work=${r.work} nodes=${r.nodes}`);
}

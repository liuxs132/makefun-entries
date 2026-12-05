// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026"
// (nonogram-solver-01-run-20261202). Node 22, standard library only, no network,
// no clock, no randomness: every choice is made in a fixed order and every search
// is bounded by counted work, so two runs write byte-identical output.
//
// Method
// ------
// 1. Exact line solving. For one line (a row or a column) against its clue, a
//    forward pass records, for every prefix of the line and every count of blocks
//    placed, whether those blocks fit there; a backward pass does the same from
//    the right. A cell is forced filled when every consistent placement covers it
//    with a block, forced empty when no consistent placement covers it, and left
//    unknown when both are possible. A line with no consistent placement is a
//    contradiction. This settles every cell line solving alone can settle.
// 2. Propagation. Lines are re-solved until a full pass over rows and columns
//    changes nothing; a cell settled in one direction wakes the lines crossing it.
// 3. Probing. When propagation stalls, try every unknown cell filled and
//    empty, each trial propagated from just that cell's row and column. A
//    value that contradicts is ruled out (the other trial's settled grid is
//    kept whole); cells both trials agree on are settled; this repeats until
//    a full pass moves nothing. Only then, search: branch on the unsolved
//    line with the fewest placements (counted exactly by a capped dynamic
//    program, ties broken by most unknown cells, then rows before columns,
//    then lowest index), trying each placement in lexicographic order of its
//    block starts, recursing into propagation and probing. If even the
//    fewest-placement line has more placements than the enumeration cap,
//    branch on a single cell instead (filled first, then empty). The first
//    complete grid found wins; any grid satisfying every clue scores full
//    points, planted or not.
// 4. Budgets. Work is counted in line solves and search nodes, per puzzle and
//    across the whole set. A puzzle that exhausts its budget is answered with
//    its propagated partial grid (unknown cells empty): a valid answer in the
//    stated format, worth no points, that keeps the run inside the wall.
//
// Input:  $MAKEFUN_INPUT_DIR/<id>/puzzle.txt (default /input), one puzzle per
//         directory, "<width> <height>", then one clue line per row and one per
//         column; an empty clue is written "0".
// Output: $MAKEFUN_OUTPUT_DIR/<id>/solution.txt (default /output), one line per
//         row of '#' (filled) and '.' (empty).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Work budgets, counted in line solves and search nodes — never the clock.
// The practice set shows the split clearly: puzzles up to about 2,500 cells
// give way to probing (the 40-to-50 tier needs under 75,000 line solves),
// while the 60-to-70 tier resists even millions of line solves of probing
// and branching (the kit's own reference search fails there at 3,000,000), so
// the big tier gets only a short trial and the wall is spent where it pays.
const SMALL_PUZZLE_WORK_BUDGET = 300000;
const BIG_PUZZLE_WORK_BUDGET = 80000;
const BIG_PUZZLE_CELLS = 2500;
const MAX_TOTAL_LINE_SOLVES = 500000;
const MAX_NODES_PER_PUZZLE = 100000;
// A branch line with more placements than this is not enumerated; branch on a
// single cell of it instead.
const ENUM_CAP = 4096;
// Probing runs only at search depths up to this one: a probe pass costs a
// trial per unknown cell, so deeper nodes branch on propagation alone.
const PROBE_MAX_DEPTH = 0;
// Placement counts above this are all just "many".
const COUNT_CAP = 100000;

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (line: string): number[] => {
    const t = line.trim();
    return t === '0' || t === '' ? [] : t.split(/\s+/).map(Number);
  };
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

/** Scratch arrays for one line solve, sized once per puzzle. */
interface LineWorkspace {
  w: number;
  emptyPref: Int32Array;
  filledPref: Int32Array;
  pre: Uint8Array;
  suf: Uint8Array;
  canEmpty: Uint8Array;
  canFill: Uint8Array;
  fillMark: Int32Array;
  cnt: Float64Array;
}

function makeLineWorkspace(maxLen: number, maxBlocks: number): LineWorkspace {
  const w = maxLen + 1;
  return {
    w,
    emptyPref: new Int32Array(maxLen + 1),
    filledPref: new Int32Array(maxLen + 1),
    pre: new Uint8Array((maxBlocks + 1) * w),
    suf: new Uint8Array((maxBlocks + 1) * w),
    canEmpty: new Uint8Array(maxLen),
    canFill: new Uint8Array(maxLen),
    fillMark: new Int32Array(maxLen + 1),
    cnt: new Float64Array((maxBlocks + 1) * w),
  };
}

/**
 * Solve one line exactly: write into `out` every cell all placements consistent
 * with `line` and `clue` agree on (FILLED, EMPTY, or UNKNOWN when they disagree).
 * Answers false when no placement fits (contradiction). Known cells are kept.
 */
function solveLine(ws: LineWorkspace, line: Int8Array, clue: number[], out: Int8Array): boolean {
  const n = line.length;
  const k = clue.length;
  const w = ws.w;
  const { emptyPref, filledPref, pre, suf, canEmpty, canFill } = ws;
  for (let i = 0; i < n; i++) {
    emptyPref[i + 1] = emptyPref[i] + (line[i] === EMPTY ? 1 : 0);
    filledPref[i + 1] = filledPref[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyPref[b] - emptyPref[a] === 0;
  const noFilled = (a: number, b: number): boolean => filledPref[b] - filledPref[a] === 0;

  // pre[j * w + i]: the first j blocks fit in cells [0, i).
  pre.fill(0, 0, (k + 1) * w);
  for (let i = 0; i <= n; i++) pre[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * w;
    const prev = (j - 1) * w;
    for (let i = 1; i <= n; i++) {
      let ok = 0;
      // Cell i-1 is a gap after the first j blocks.
      if (pre[base + i - 1] === 1 && line[i - 1] !== FILLED) ok = 1;
      // Or block j-1 ends exactly at i.
      if (ok === 0) {
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) {
            if (pre[s] === 1) ok = 1;
          } else if (s >= 1 && line[s - 1] !== FILLED && pre[prev + s - 1] === 1) {
            ok = 1;
          }
        }
      }
      pre[base + i] = ok;
    }
  }
  if (pre[k * w + n] !== 1) return false;

  // suf[j * w + i]: blocks j..k-1 fit in cells [i, n).
  suf.fill(0, 0, (k + 1) * w);
  for (let i = 0; i <= n; i++) suf[k * w + i] = noFilled(i, n) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * w;
    const next = (j + 1) * w;
    for (let i = n - 1; i >= 0; i--) {
      let ok = 0;
      // Cell i is a gap before block j.
      if (line[i] !== FILLED && suf[base + i + 1] === 1) ok = 1;
      // Or block j starts exactly at i.
      if (ok === 0) {
        const e = i + len;
        if (e <= n && noEmpty(i, e)) {
          if (j === k - 1) {
            if (suf[k * w + e] === 1) ok = 1;
          } else if (e < n && line[e] !== FILLED && suf[next + e + 1] === 1) {
            ok = 1;
          }
        }
      }
      suf[base + i] = ok;
    }
  }

  // A cell can be empty when j blocks fit before it and the rest fit after it.
  canEmpty.fill(0, 0, n);
  for (let c = 0; c < n; c++) {
    for (let j = 0; j <= k; j++) {
      if (pre[j * w + c] === 1 && suf[j * w + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // A cell can be filled when some block placement covers it. Mark each valid
  // placement's span in a difference array instead of painting every cell.
  const { fillMark } = ws;
  fillMark.fill(0, 0, n + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= n; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left =
        j === 0 ? pre[s] === 1 : s >= 1 && line[s - 1] !== FILLED && pre[j * w + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right =
        j === k - 1
          ? suf[k * w + e] === 1
          : e < n && line[e] !== FILLED && suf[(j + 1) * w + e + 1] === 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  {
    let run = 0;
    for (let c = 0; c < n; c++) {
      run += fillMark[c];
      canFill[c] = run > 0 ? 1 : 0;
    }
  }

  for (let c = 0; c < n; c++) {
    if (line[c] === FILLED) {
      out[c] = FILLED;
      continue;
    }
    if (line[c] === EMPTY) {
      out[c] = EMPTY;
      continue;
    }
    const f = canFill[c] === 1;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

/** The number of placements of `clue` consistent with `line`, capped at cap + 1. */
function countPlacements(ws: LineWorkspace, line: Int8Array, clue: number[], cap: number): number {
  const n = line.length;
  const k = clue.length;
  const w = ws.w;
  const { emptyPref, filledPref, cnt } = ws;
  for (let i = 0; i < n; i++) {
    emptyPref[i + 1] = emptyPref[i] + (line[i] === EMPTY ? 1 : 0);
    filledPref[i + 1] = filledPref[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyPref[b] - emptyPref[a] === 0;
  const noFilled = (a: number, b: number): boolean => filledPref[b] - filledPref[a] === 0;
  const limit = cap + 1;
  cnt.fill(0, 0, (k + 1) * w);
  for (let i = 0; i <= n; i++) cnt[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * w;
    const prev = (j - 1) * w;
    for (let i = 1; i <= n; i++) {
      let total = 0;
      // Cell i-1 is a gap after the first j blocks.
      if (line[i - 1] !== FILLED) total += cnt[base + i - 1];
      // Or block j-1 ends exactly at i.
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        if (j === 1) {
          total += cnt[s];
        } else if (s >= 1 && line[s - 1] !== FILLED) {
          total += cnt[prev + s - 1];
        }
      }
      cnt[base + i] = total > limit ? limit : total;
    }
  }
  return cnt[k * w + n];
}

/**
 * Call `fn` with the block starts of every placement of `clue` consistent with
 * `line`, in lexicographic order of starts. Stops early when `fn` answers false.
 */
function forEachPlacement(
  line: Int8Array,
  clue: number[],
  fn: (starts: number[]) => boolean,
): void {
  const n = line.length;
  const k = clue.length;
  const filledPref = new Int32Array(n + 1);
  const emptyPref = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    filledPref[i + 1] = filledPref[i] + (line[i] === FILLED ? 1 : 0);
    emptyPref[i + 1] = emptyPref[i] + (line[i] === EMPTY ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyPref[b] - emptyPref[a] === 0;
  const noFilled = (a: number, b: number): boolean => filledPref[b] - filledPref[a] === 0;
  // sufMin[j]: the least cells blocks j..k-1 need (lengths plus one gap each).
  const sufMin = new Array<number>(k + 1).fill(0);
  for (let j = k - 1; j >= 0; j--) {
    sufMin[j] = sufMin[j + 1] + clue[j] + (j < k - 1 ? 1 : 0);
  }
  const starts = new Array<number>(k).fill(0);
  const rec = (j: number, prevEnd: number): boolean => {
    if (j === k) {
      if (!noFilled(prevEnd, n)) return true;
      return fn(starts.slice());
    }
    const len = clue[j];
    const minStart = j === 0 ? 0 : prevEnd + 1;
    const maxStart = n - sufMin[j];
    for (let s = minStart; s <= maxStart; s++) {
      if (!noEmpty(s, s + len)) continue;
      if (!noFilled(prevEnd, s)) continue;
      starts[j] = s;
      if (!rec(j + 1, s + len)) return false;
    }
    return true;
  };
  rec(0, 0);
}

/** Whether a fully known grid satisfies every clue. */
function verifyClues(puzzle: Puzzle, grid: Int8Array): boolean {
  const { width: W, height: H, rows, cols } = puzzle;
  const same = (a: number[], b: number[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  const lineClue = (cells: ArrayLike<number>): number[] => {
    const out: number[] = [];
    let run = 0;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] === FILLED) run++;
      else if (run > 0) {
        out.push(run);
        run = 0;
      }
    }
    if (run > 0) out.push(run);
    return out;
  };
  for (let y = 0; y < H; y++) {
    if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  const col = new Array<number>(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!same(lineClue(col), cols[x])) return false;
  }
  return true;
}

interface SearchCtx {
  puzzle: Puzzle;
  ws: LineWorkspace;
  work: number;
  workBudget: number;
  nodes: number;
  nodeBudget: number;
  dead: boolean;
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
  rowUnknown: Int32Array;
  colUnknown: Int32Array;
  unknown: number;
  rowBuf: Int8Array;
  rowOut: Int8Array;
  colBuf: Int8Array;
  colOut: Int8Array;
}

/**
 * Line solving to a fixed point on `grid` (changed in place).
 * When `initRows`/`initCols` are given, only those lines start dirty: the grid
 * is assumed already at a fixed point except for them (a trial that changed
 * one cell marks just that cell's row and column). Otherwise every line starts
 * dirty. 'solved' | 'stuck' | 'contradiction' | 'budget'.
 */
function propagate(
  ctx: SearchCtx,
  grid: Int8Array,
  initRows?: Uint8Array | null,
  initCols?: Uint8Array | null,
): string {
  const { puzzle } = ctx;
  const W = puzzle.width;
  const H = puzzle.height;
  const { rowDirty, colDirty, rowUnknown, colUnknown } = ctx;
  if (initRows && initCols) {
    rowDirty.set(initRows);
    colDirty.set(initCols);
  } else {
    rowDirty.fill(1);
    colDirty.fill(1);
  }
  let unknown = 0;
  for (let y = 0; y < H; y++) {
    let n = 0;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
    rowUnknown[y] = n;
    unknown += n;
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
    colUnknown[x] = n;
  }
  ctx.unknown = unknown;

  for (;;) {
    let changed = false;
    for (let y = 0; y < H; y++) {
      if (rowDirty[y] === 0) continue;
      rowDirty[y] = 0;
      if (++ctx.work > ctx.workBudget) {
        ctx.dead = true;
        return 'budget';
      }
      for (let x = 0; x < W; x++) ctx.rowBuf[x] = grid[y * W + x];
      if (!solveLine(ctx.ws, ctx.rowBuf, puzzle.rows[y], ctx.rowOut)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (ctx.rowOut[x] !== ctx.rowBuf[x]) {
          grid[y * W + x] = ctx.rowOut[x];
          colDirty[x] = 1;
          if (ctx.rowOut[x] !== UNKNOWN) {
            ctx.unknown--;
            rowUnknown[y]--;
            colUnknown[x]--;
          }
          changed = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (colDirty[x] === 0) continue;
      colDirty[x] = 0;
      if (++ctx.work > ctx.workBudget) {
        ctx.dead = true;
        return 'budget';
      }
      for (let y = 0; y < H; y++) ctx.colBuf[y] = grid[y * W + x];
      if (!solveLine(ctx.ws, ctx.colBuf, puzzle.cols[x], ctx.colOut)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (ctx.colOut[y] !== ctx.colBuf[y]) {
          grid[y * W + x] = ctx.colOut[y];
          rowDirty[y] = 1;
          if (ctx.colOut[y] !== UNKNOWN) {
            ctx.unknown--;
            rowUnknown[y]--;
            colUnknown[x]--;
          }
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  if (ctx.unknown === 0) return verifyClues(puzzle, grid) ? 'solved' : 'contradiction';
  return 'stuck';
}

/**
 * Probing on `grid` (changed in place), after propagation has stalled: try
 * every unknown cell filled and empty, each trial propagated from just that
 * cell's row and column. A value that contradicts is ruled out (the other
 * trial's settled grid is kept whole); cells both trials agree on are settled;
 * a trial that solves the puzzle ends it. Runs until a full pass over the
 * unknown cells moves nothing. 'solved' | 'stuck' | 'contradiction' | 'budget'.
 */
function probe(ctx: SearchCtx, grid: Int8Array): string {
  const W = ctx.puzzle.width;
  const H = ctx.puzzle.height;
  const dirtyRows = new Uint8Array(H);
  const dirtyCols = new Uint8Array(W);
  for (;;) {
    let moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (ctx.dead) return 'budget';
      if (grid[cell] !== UNKNOWN) continue;
      const y = (cell / W) | 0;
      const x = cell % W;
      dirtyRows.fill(0);
      dirtyCols.fill(0);
      dirtyRows[y] = 1;
      dirtyCols[x] = 1;
      const gF = grid.slice();
      gF[cell] = FILLED;
      const sF = propagate(ctx, gF, dirtyRows, dirtyCols);
      if (sF === 'solved') {
        grid.set(gF);
        return 'solved';
      }
      if (sF === 'budget') return 'budget';
      const gE = grid.slice();
      gE[cell] = EMPTY;
      const sE = propagate(ctx, gE, dirtyRows, dirtyCols);
      if (sE === 'solved') {
        grid.set(gE);
        return 'solved';
      }
      if (sE === 'budget') return 'budget';
      if (sF === 'contradiction' && sE === 'contradiction') return 'contradiction';
      dirtyRows.fill(0);
      dirtyCols.fill(0);
      let cellMoved = false;
      if (sF === 'contradiction') {
        // FILLED contradicts: keep the whole EMPTY trial's settled grid.
        grid.set(gE);
        dirtyRows[y] = 1;
        dirtyCols[x] = 1;
        cellMoved = true;
      } else if (sE === 'contradiction') {
        // EMPTY contradicts: keep the whole FILLED trial's settled grid.
        grid.set(gF);
        dirtyRows[y] = 1;
        dirtyCols[x] = 1;
        cellMoved = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && gF[i] !== UNKNOWN && gF[i] === gE[i]) {
            grid[i] = gF[i];
            dirtyRows[(i / W) | 0] = 1;
            dirtyCols[i % W] = 1;
            cellMoved = true;
          }
        }
      }
      if (cellMoved) {
        moved = true;
        const s = propagate(ctx, grid, dirtyRows, dirtyCols);
        if (s === 'solved') return 'solved';
        if (s === 'contradiction') return 'contradiction';
        if (s === 'budget') return 'budget';
      }
    }
    if (!moved) return 'stuck';
  }
}

interface Branch {
  isRow: boolean;
  index: number;
  line: Int8Array;
  clue: number[];
  placements: number;
  unknowns: number;
}

/** The unsolved line with the fewest placements; its first unknown cell too. */
function chooseBranch(ctx: SearchCtx, grid: Int8Array): Branch | null {
  const { puzzle } = ctx;
  const W = puzzle.width;
  const H = puzzle.height;
  let best: Branch | null = null;
  const consider = (isRow: boolean, index: number, line: Int8Array, clue: number[], unknowns: number): void => {
    if (unknowns === 0) return;
    if (++ctx.work > ctx.workBudget) {
      ctx.dead = true;
      return;
    }
    const placements = countPlacements(ctx.ws, line, clue, COUNT_CAP);
    if (placements < 2) return; // one placement would already have been forced
    if (
      best === null ||
      placements < best.placements ||
      (placements === best.placements && unknowns > best.unknowns)
    ) {
      best = { isRow, index, line: line.slice(), clue, placements, unknowns };
    }
  };
  for (let y = 0; y < H && !ctx.dead; y++) {
    for (let x = 0; x < W; x++) ctx.rowBuf[x] = grid[y * W + x];
    consider(true, y, ctx.rowBuf, puzzle.rows[y], ctx.rowUnknown[y]);
  }
  for (let x = 0; x < W && !ctx.dead; x++) {
    for (let y = 0; y < H; y++) ctx.colBuf[y] = grid[y * W + x];
    consider(false, x, ctx.colBuf, puzzle.cols[x], ctx.colUnknown[x]);
  }
  return best;
}

function applyPlacement(grid: Int8Array, branch: Branch, starts: number[], width: number): void {
  const { isRow, index, clue } = branch;
  const n = branch.line.length;
  const placed = new Int8Array(n).fill(EMPTY);
  for (let j = 0; j < clue.length; j++) {
    for (let c = starts[j]; c < starts[j] + clue[j]; c++) placed[c] = FILLED;
  }
  if (isRow) {
    for (let x = 0; x < n; x++) grid[index * width + x] = placed[x];
  } else {
    for (let y = 0; y < n; y++) grid[y * width + index] = placed[y];
  }
}

function search(ctx: SearchCtx, grid: Int8Array, depth: number): Int8Array | null {
  if (ctx.dead) return null;
  let status = propagate(ctx, grid);
  if (status === 'solved') return grid;
  if (status !== 'stuck') return null;
  // Probing is the expensive step (a trial per unknown cell), so it runs only
  // near the root; deeper nodes branch cheaply on propagation alone.
  if (depth <= PROBE_MAX_DEPTH) {
    status = probe(ctx, grid);
    if (status === 'solved') return grid;
    if (status !== 'stuck') return null;
  }
  if (++ctx.nodes > ctx.nodeBudget) {
    ctx.dead = true;
    return null;
  }
  const branch = chooseBranch(ctx, grid);
  if (branch === null || ctx.dead) return null;
  const W = ctx.puzzle.width;
  if (branch.placements <= ENUM_CAP) {
    let found: Int8Array | null = null;
    forEachPlacement(branch.line, branch.clue, (starts) => {
      if (found !== null || ctx.dead) return false;
      const g = grid.slice();
      applyPlacement(g, branch, starts, W);
      const r = search(ctx, g, depth + 1);
      if (r !== null) {
        found = r;
        return false;
      }
      return true;
    });
    return found;
  }
  // Too many placements to enumerate: branch on the line's first unknown cell.
  const n = branch.line.length;
  let cell = -1;
  for (let c = 0; c < n; c++) {
    if (branch.line[c] === UNKNOWN) {
      cell = c;
      break;
    }
  }
  if (cell < 0) return null;
  const pos = branch.isRow ? branch.index * W + cell : cell * W + branch.index;
  for (const v of [FILLED, EMPTY]) {
    if (ctx.dead) return null;
    const g = grid.slice();
    g[pos] = v;
    const r = search(ctx, g, depth + 1);
    if (r !== null) return r;
  }
  return null;
}

let totalWork = 0;

function solvePuzzle(puzzle: Puzzle): { grid: Int8Array; work: number; nodes: number; solved: boolean } {
  const W = puzzle.width;
  const H = puzzle.height;
  const maxLen = Math.max(W, H);
  const maxBlocks = Math.max(
    ...puzzle.rows.map((c) => c.length),
    ...puzzle.cols.map((c) => c.length),
  );
  const ws = makeLineWorkspace(maxLen, maxBlocks);
  const ctx: SearchCtx = {
    puzzle,
    ws,
    work: 0,
    workBudget: Math.min(
      W * H <= BIG_PUZZLE_CELLS ? SMALL_PUZZLE_WORK_BUDGET : BIG_PUZZLE_WORK_BUDGET,
      MAX_TOTAL_LINE_SOLVES - totalWork,
    ),
    nodes: 0,
    nodeBudget: MAX_NODES_PER_PUZZLE,
    dead: false,
    rowDirty: new Uint8Array(H),
    colDirty: new Uint8Array(W),
    rowUnknown: new Int32Array(H),
    colUnknown: new Int32Array(W),
    unknown: 0,
    rowBuf: new Int8Array(W),
    rowOut: new Int8Array(W),
    colBuf: new Int8Array(H),
    colOut: new Int8Array(H),
  };
  const grid = new Int8Array(W * H);
  const solved = search(ctx, grid, 0);
  totalWork += ctx.work;
  return { grid: solved ?? grid, work: ctx.work, nodes: ctx.nodes, solved: solved !== null };
}

function gridText(puzzle: Puzzle, grid: Int8Array): string {
  const rows: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let line = '';
    for (let x = 0; x < puzzle.width; x++) {
      line += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    rows.push(line);
  }
  return rows.join('\n') + '\n';
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8'));
  const { grid } = solvePuzzle(puzzle);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), gridText(puzzle, grid));
}

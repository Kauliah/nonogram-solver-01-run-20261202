// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
//
// Strategy, in three layers, all deterministic and budgeted by counted work
// (line solves), never by the wall clock, so two runs agree byte for byte:
//
//   1. Exact line solving: every row and column is solved exactly with a
//      forward/backward dynamic program over its block placements; the cells
//      every consistent placement agrees on are fixed, and the process runs
//      to a fixed point over dirty lines only.
//   2. Full probing: each unknown cell is tried both ways with propagation;
//      a value that contradicts is ruled out, and the cells both trials
//      agree on are kept. Passes repeat until nothing moves.
//   3. Depth-first search: branch on the first unknown cell of the most
//      constrained line (fewest unknowns), trying the value a placement
//      count votes for first, with full probing at every node (probing is
//      the pruner: it is what cracks the harder medium puzzles).
//
// Instances are answered smallest first so the easy ones always finish, and
// each gets a work budget sized to its tier; whatever is left unsolved when
// its budget ends is answered with a best-guess grid built from placement
// votes, so every instance is always answered in the stated format.
//
// Input:  /input/<id>/puzzle.txt  ("W H", then H row clues, then W column
//         clues; an empty clue line is "0").
// Output: /output/<id>/solution.txt, one '#' / '.' row per line.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budgets, counted in line solves. The whole set is answered in one
// run with one 60-second wall budget; these caps keep the slowest set far
// inside it. The 60-70 tier is capped low on purpose: on the practice set
// and on two generated sets those puzzles resist propagation (line solving
// plus full probing settles ~3 of ~4,000 cells) and the reference search
// does not solve them in 5,000,000 line solves either, so extra work there
// buys nothing but wall time.
const WORK_SMALL = 60000; // at most 30 cells a side
const WORK_MEDIUM = 1200000; // at most 50 cells a side: hard ones need ~1M
const WORK_LARGE = 150000; // 60-70 cells a side: unsolved at 3M, so cap low
const WORK_GLOBAL = 3200000; // hard cap across the whole set
const WORK_MIN_LEFTOVER = 20000; // never start an instance with less than this
const MAX_PROBE_PASSES = 4; // probing passes per settle call
// Probing runs at EVERY search depth, not just the shallow nodes: the
// kit's own reference search probes at every node, and that is what cracks
// the harder medium puzzles (a 48x48 that resists shallow probing solves
// in ~500k line solves once every node probes). Probing is the pruner.
const MAX_PROBE_DEPTH = 1000000;
const COUNT_CAP = 1000000000; // placement counts are capped; ratios stay exact enough

// ---------------------------------------------------------------------------
// Puzzle input
// ---------------------------------------------------------------------------

function parsePuzzle(text) {
  const lines = text.split('\n');
  const [width, height] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (line) => {
    const t = (line ?? '').trim();
    if (t === '' || t === '0') return [];
    return t.split(/\s+/).map(Number);
  };
  const rows = [];
  const cols = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]));
  return { width, height, rows, cols };
}

function gridText(puzzle, grid) {
  const { width, height } = puzzle;
  const out = new Array(height);
  for (let y = 0; y < height; y++) {
    let row = '';
    for (let x = 0; x < width; x++) row += grid[y * width + x] === FILLED ? '#' : '.';
    out[y] = row;
  }
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Exact line solving
// ---------------------------------------------------------------------------
//
// A line is an array of UNKNOWN / FILLED / EMPTY cells against a clue (the
// block lengths). Two reachability tables decide every cell:
//   fwd[j][i]: blocks 0..j-1 fit inside cells [0, i)
//   bwd[j][i]: blocks j..k-1 fit inside cells [i, L)
// A cell can be empty when some split j has fwd[j][i] and bwd[j][i+1]; it can
// be filled when some block j has a start s covering it with its left and
// right neighbours fitting. Cells that can be only one way are fixed; a cell
// that can be neither way means no placement fits at all.

function solveLine(cells, clue, out) {
  const L = cells.length;
  const k = clue.length;
  const W = L + 1;
  // Prefix counts of EMPTY / FILLED, for O(1) "no empty in [a,b)" tests.
  const emptyBefore = new Int32Array(W);
  const filledBefore = new Int32Array(W);
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (cells[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (cells[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;

  const fwd = new Uint8Array((k + 1) * W);
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= L; i++) {
      let ok = 0;
      // Cell i-1 stays empty; the first j blocks still fit before it.
      if (cells[i - 1] !== FILLED && fwd[base + i - 1]) ok = 1;
      // Block j-1 ends exactly at i.
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        if (j === 1) ok = fwd[s] ? 1 : 0;
        else if (s >= 1 && cells[s - 1] !== FILLED && fwd[prev + s - 1]) ok = 1;
      }
      fwd[base + i] = ok;
    }
  }
  if (!fwd[k * W + L]) return false;

  const bwd = new Uint8Array((k + 1) * W);
  for (let i = 0; i <= L; i++) bwd[k * W + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W;
    const next = (j + 1) * W;
    for (let i = L - 1; i >= 0; i--) {
      let ok = 0;
      // Cell i stays empty; the remaining blocks still fit after it.
      if (cells[i] !== FILLED && bwd[base + i + 1]) ok = 1;
      // Block j starts exactly at i.
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) ok = bwd[k * W + e] ? 1 : 0;
        else if (e < L && cells[e] !== FILLED && bwd[next + e + 1]) ok = 1;
      }
      bwd[base + i] = ok;
    }
  }

  const canEmpty = new Uint8Array(L);
  for (let c = 0; c < L; c++) {
    if (cells[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W + c] && bwd[j * W + c + 1]) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // Difference array over the cells each valid block placement covers.
  const cover = new Int32Array(L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && cells[s - 1] !== FILLED && fwd[j * W + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1 ? bwd[k * W + e] === 1 : e < L && cells[e] !== FILLED && bwd[(j + 1) * W + e + 1] === 1;
      if (!right) continue;
      cover[s]++;
      cover[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += cover[c];
    const canFill = run > 0;
    const canBeEmpty = canEmpty[c] === 1;
    if (!canFill && !canBeEmpty) return false;
    out[c] = canFill && canBeEmpty ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

// Placement votes: for each cell, the share of consistent placements that
// fill it (0 = certainly empty, 1 = certainly filled). Counting uses the
// same recurrences as solveLine but adds placements instead of booleans,
// with counts capped so the arithmetic stays exact enough for a vote.
function lineVotes(cells, clue) {
  const L = cells.length;
  const k = clue.length;
  const W = L + 1;
  const emptyBefore = new Int32Array(W);
  const filledBefore = new Int32Array(W);
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (cells[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (cells[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
  const cap = (n) => (n > COUNT_CAP ? COUNT_CAP : n);

  const fwd = new Float64Array((k + 1) * W);
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= L; i++) {
      let n = 0;
      if (cells[i - 1] !== FILLED) n += fwd[base + i - 1];
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        if (j === 1) n += fwd[s];
        else if (s >= 1 && cells[s - 1] !== FILLED) n += fwd[prev + s - 1];
      }
      fwd[base + i] = cap(n);
    }
  }
  const bwd = new Float64Array((k + 1) * W);
  for (let i = 0; i <= L; i++) bwd[k * W + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W;
    const next = (j + 1) * W;
    for (let i = L - 1; i >= 0; i--) {
      let n = 0;
      if (cells[i] !== FILLED) n += bwd[base + i + 1];
      const e = i + len;
      if (e <= L && noEmpty(i, e)) {
        if (j === k - 1) n += bwd[k * W + e];
        else if (e < L && cells[e] !== FILLED) n += bwd[next + e + 1];
      }
      bwd[base + i] = cap(n);
    }
  }

  const votes = new Float64Array(L);
  for (let c = 0; c < L; c++) {
    let fill = 0;
    let empty = 0;
    if (cells[c] !== FILLED) {
      for (let j = 0; j <= k; j++) empty += fwd[j * W + c] * bwd[j * W + c + 1];
    }
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = c - len + 1; s <= c; s++) {
        if (s < 0 || s + len > L || !noEmpty(s, s + len)) continue;
        const left = j === 0 ? fwd[s] : s >= 1 && cells[s - 1] !== FILLED ? fwd[j * W + s - 1] : 0;
        if (!left) continue;
        const e = s + len;
        const right = j === k - 1 ? bwd[k * W + e] : e < L && cells[e] !== FILLED ? bwd[(j + 1) * W + e + 1] : 0;
        if (!right) continue;
        fill += left * right;
      }
    }
    const total = fill + empty;
    votes[c] = total > 0 ? fill / total : 0.5;
  }
  return votes;
}

// ---------------------------------------------------------------------------
// Propagation, probing, search
// ---------------------------------------------------------------------------

// One puzzle's solving state: the grid, the dirty lines, the work spent,
// and a cache of line results keyed by clue + known cells (the same line
// state recurs across probing trials, so the cache pays for itself).
class Solver {
  constructor(puzzle, budget) {
    this.p = puzzle;
    this.budget = budget;
    this.work = 0;
    this.exhausted = false;
    this.grid = new Int8Array(puzzle.width * puzzle.height);
    this.cache = new Map();
    this.rowBuf = new Int8Array(puzzle.width);
    this.rowOut = new Int8Array(puzzle.width);
    this.colBuf = new Int8Array(puzzle.height);
    this.colOut = new Int8Array(puzzle.height);
  }

  // Solve one line against its clue, using the cache; returns the deduced
  // line in `out`, or false on contradiction. Counts one unit of work.
  solveCached(cells, clue, out) {
    let key = clue.join(',') + '|';
    for (let i = 0; i < cells.length; i++) key += cells[i];
    const hit = this.cache.get(key);
    if (hit !== undefined) {
      if (hit === null) return false;
      out.set(hit);
      return true;
    }
    if (this.cache.size > 200000) this.cache.clear();
    const ok = solveLine(cells, clue, out);
    this.cache.set(key, ok ? out.slice() : null);
    return ok;
  }

  // Line solving to a fixed point, dirty lines only. `dirtyRows` /
  // `dirtyCols` start the pass (all lines when omitted). Returns
  // 'solved' | 'stuck' | 'contradiction'.
  propagate(grid, dirtyRows, dirtyCols) {
    const { width: W, height: H, rows, cols } = this.p;
    const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
    const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
    for (let more = true; more; ) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        let unknown = 0;
        for (let x = 0; x < W; x++) {
          this.rowBuf[x] = grid[y * W + x];
          if (this.rowBuf[x] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.budget) {
          this.exhausted = true;
          return 'stuck';
        }
        if (!this.solveCached(this.rowBuf, rows[y], this.rowOut)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== this.rowBuf[x]) {
            grid[y * W + x] = this.rowOut[x];
            colDirty[x] = 1;
            more = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        let unknown = 0;
        for (let y = 0; y < H; y++) {
          this.colBuf[y] = grid[y * W + x];
          if (this.colBuf[y] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.budget) {
          this.exhausted = true;
          return 'stuck';
        }
        if (!this.solveCached(this.colBuf, cols[x], this.colOut)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== this.colBuf[y]) {
            grid[y * W + x] = this.colOut[y];
            rowDirty[y] = 1;
            more = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  verify(grid) {
    const { width: W, height: H, rows, cols } = this.p;
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    for (let y = 0; y < H; y++) {
      if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
    }
    for (let x = 0; x < W; x++) {
      const col = new Int8Array(H);
      for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
      if (!same(lineClue(col), cols[x])) return false;
    }
    return true;
  }

  // One probing trial: set `cell` to `value` on a copy and propagate from
  // that cell's row and column only. Returns the trial grid + status.
  trial(grid, cell, value) {
    const { width: W, height: H } = this.p;
    const g = grid.slice();
    g[cell] = value;
    const dr = new Uint8Array(H);
    const dc = new Uint8Array(W);
    dr[(cell / W) | 0] = 1;
    dc[cell % W] = 1;
    const status = this.propagate(g, dr, dc);
    return { grid: g, status };
  }

  // Full probing on `grid` until a pass moves nothing. Returns 'solved' |
  // 'stuck' | 'contradiction'. Cells are probed most-constrained first
  // (fewest unknowns in their row or column), ties broken by cell index.
  probe(grid) {
    const { width: W, height: H } = this.p;
    let status = this.propagate(grid);
    if (status !== 'stuck') return status;
    for (let pass = 0; pass < MAX_PROBE_PASSES; pass++) {
      // Count unknowns per line, then order the unknown cells.
      const rowN = new Int32Array(H);
      const colN = new Int32Array(W);
      const cells = [];
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (grid[y * W + x] === UNKNOWN) {
            rowN[y]++;
            colN[x]++;
            cells.push(y * W + x);
          }
        }
      }
      if (cells.length === 0) return this.verify(grid) ? 'solved' : 'contradiction';
      cells.sort((a, b) => {
        const ka = Math.min(rowN[(a / W) | 0], colN[a % W]);
        const kb = Math.min(rowN[(b / W) | 0], colN[b % W]);
        return ka !== kb ? ka - kb : a - b;
      });
      let moved = false;
      for (const cell of cells) {
        if (grid[cell] !== UNKNOWN) continue;
        if (this.exhausted) return 'stuck';
        const a = this.trial(grid, cell, FILLED);
        if (a.status === 'solved') {
          grid.set(a.grid);
          return 'solved';
        }
        const b = this.trial(grid, cell, EMPTY);
        if (this.exhausted) return 'stuck';
        if (b.status === 'solved' && a.status === 'contradiction') {
          grid.set(b.grid);
          return 'solved';
        }
        if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
        if (a.status === 'contradiction') {
          grid.set(b.grid);
          moved = true;
        } else if (b.status === 'contradiction') {
          grid.set(a.grid);
          moved = true;
        } else {
          // Both trials agree on a cell: that cell is forced either way.
          let changed = false;
          for (let i = 0; i < grid.length; i++) {
            if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
              grid[i] = a.grid[i];
              changed = true;
            }
          }
          if (changed) moved = true;
        }
      }
      if (!moved) return 'stuck';
      status = this.propagate(grid);
      if (status !== 'stuck') return status;
      if (this.exhausted) return 'stuck';
    }
    return 'stuck';
  }

  // Settle one node: propagation, plus probing at shallow depths.
  settle(grid, depth) {
    if (depth <= MAX_PROBE_DEPTH) return this.probe(grid);
    return this.propagate(grid);
  }

  // The unknown cell to branch on: the first unknown cell of the line with
  // the fewest unknown cells (rows and columns both considered).
  branchCell(grid) {
    const { width: W, height: H } = this.p;
    let best = -1;
    let bestCount = Infinity;
    for (let y = 0; y < H; y++) {
      let n = 0;
      let first = -1;
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      let first = -1;
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    return best;
  }

  // Depth-first search for one solution. Returns the solved grid or null.
  search(grid, depth) {
    if (this.exhausted) return null;
    const status = this.settle(grid, depth);
    if (this.exhausted || status === 'contradiction') return null;
    if (status === 'solved') return grid;
    const cell = this.branchCell(grid);
    if (cell < 0) return null;
    // Try the value the placement votes favour first.
    const { width: W } = this.p;
    const y = (cell / W) | 0;
    const x = cell % W;
    const rowCells = new Int8Array(W);
    for (let i = 0; i < W; i++) rowCells[i] = grid[y * W + i];
    const vote = lineVotes(rowCells, this.p.rows[y])[x];
    const order = vote >= 0.5 ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const g = grid.slice();
      g[cell] = v;
      const found = this.search(g, depth + 1);
      if (found !== null) return found;
      if (this.exhausted) return null;
    }
    return null;
  }

  // Best-guess completion of an unsolved grid: every unknown cell takes
  // the value its row's placement votes favour (ties go empty). The grid
  // stays in the stated format either way.
  completeByVotes(grid) {
    const { width: W, height: H, rows } = this.p;
    const out = grid.slice();
    for (let y = 0; y < H; y++) {
      const rowCells = new Int8Array(W);
      for (let x = 0; x < W; x++) rowCells[x] = out[y * W + x];
      const votes = lineVotes(rowCells, rows[y]);
      for (let x = 0; x < W; x++) {
        if (out[y * W + x] === UNKNOWN) out[y * W + x] = votes[x] > 0.5 ? FILLED : EMPTY;
      }
    }
    return out;
  }
}

function lineClue(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

// ---------------------------------------------------------------------------
// One whole set
// ---------------------------------------------------------------------------

function budgetFor(puzzle, remainingGlobal) {
  const side = Math.max(puzzle.width, puzzle.height);
  let b = side <= 30 ? WORK_SMALL : side <= 50 ? WORK_MEDIUM : WORK_LARGE;
  b = Math.min(b, remainingGlobal);
  return Math.max(b, Math.min(WORK_MIN_LEFTOVER, remainingGlobal));
}

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  const jobs = ids.map((id) => {
    const puzzle = parsePuzzle(readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8'));
    return { id, puzzle, cells: puzzle.width * puzzle.height };
  });
  // Smallest first: the easy instances always finish, the large ones get
  // whatever work is left.
  jobs.sort((a, b) => a.cells - b.cells || (a.id < b.id ? -1 : 1));

  let spentGlobal = 0;
  const debug = process.env.MAKEFUN_DEBUG === '1';
  for (const job of jobs) {
    const remaining = WORK_GLOBAL - spentGlobal;
    const budget = budgetFor(job.puzzle, remaining);
    const solver = new Solver(job.puzzle, budget);
    const found = solver.search(solver.grid, 0);
    spentGlobal += solver.work;
    if (debug) {
      console.error(
        `${job.id} ${job.puzzle.width}x${job.puzzle.height} ${found ? 'SOLVED' : 'unsolved'} work=${solver.work}/${budget} exhausted=${solver.exhausted}`,
      );
    }
    const answer = found !== null ? found : solver.completeByVotes(solver.grid);
    mkdirSync(join(outputDir, job.id), { recursive: true });
    writeFileSync(join(outputDir, job.id, 'solution.txt'), gridText(job.puzzle, answer));
  }
}

main();

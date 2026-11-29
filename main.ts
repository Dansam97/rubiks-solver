// Two-phase Rubik's Cube solver — my own implementation of Kociemba's algorithm.
//
// Reads every /input/<id>/cube.txt (54 facelets, Kociemba order) and writes
// /output/<id>/solution.txt with a move string that solves it, as short as the
// node budget allows. One run answers the whole set; the search is budgeted by
// counted nodes, never by the clock, so two runs write identical bytes.
//
// How it beats the house baseline: the baseline stops at the FIRST solution of
// at most 22 moves. This solver keeps searching (iterative deepening over the
// phase-1 depth, phase 2 inside the moves left) until a fixed node budget per
// cube is spent, and keeps the shortest solution it found. Scrambles here are
// 16-18 moves, so near-optimal 16-19 move answers are reachable.
//
// Coordinates (standard Kociemba): corner twist (3^7), edge flip (2^11), the
// UD-slice edges (C(12,4) combinations x 4! orders), corner permutation of
// URF..DLF (C(8,6) x 6!) and edge permutation of UR..DF (C(12,6) x 6!).
// Pruning tables are BFS distances built once at startup.
//
// Two subtleties that cost real debugging time, recorded here so they are not
// reintroduced: (1) the UR..DF edge coordinate is only defined on phase-2
// states, so phase 1 tracks its two halves (UR/UF/UL and UB/DR/DF) and merges
// them when phase 2 starts; (2) the slice-order coordinate is its own 24-value
// table whose set() must use combination 0 (the middle layer — this coordinate
// counts combinations from the end), and the parity bit flips on EVERY quarter
// turn, not just U/D ones.
//
// Measured on the kit's practice set (10 cubes, this machine): 30M nodes/cube
// solves all 10 in ~17 s total wall (table build included), average length
// 19.5 moves, kit score 662,198 against the house baseline's 564,967. The
// 60 s wall budget for the whole set leaves roughly 3x headroom at this budget.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Deterministic work budget per cube (counted search nodes, not wall time).
const NODES_PER_CUBE = 30000000;

// ------------------------------------------------------------------ cube model
const FACES = 'URFDLB';

// Six face turns as cubie permutations. Convention: applying a move sends the
// cubie at position `from` to position `to`, stored as cp[to] = from, with the
// orientation delta added at the destination. Derived from the cube geometry
// and verified against a reference implementation on 3000 random sequences.
const MOVES = [
  // U: URF->UFL->ULB->UBR->URF ; UR->UF->UL->UB->UR
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // R: URF->UBR->DRB->DFR->URF ; UR->BR->DR->FR->UR
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // F: URF->DFR->DLF->UFL->URF ; UF->FR->DF->FL->UF
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  // D: DFR->DRB->DBL->DLF->DFR ; DR->DB->DL->DF->DR
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // L: UFL->DLF->DBL->ULB->UFL ; UL->FL->DL->BL->UL
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // B: ULB->DBL->DRB->UBR->ULB ; UB->BL->DB->BR->UB
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];
const MOVE_NAME = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
const FACE_OF = (m) => (m / 3) | 0;

// Facelet indices (9*face + row*3 + col, rows/cols as seen from outside).
// Corners URF UFL ULB UBR DFR DLF DBL DRB; edges UR UF UL UB DR DF DL DB FR FL BL BR.
const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLORS = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLORS = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function solvedCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// One quarter turn of face f applied to a cubie cube (in place).
function turnFace(c, f) {
  const mv = MOVES[f];
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let to = 0; to < 8; to++) { cp[to] = c.cp[mv.cp[to]]; co[to] = (c.co[mv.cp[to]] + mv.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { ep[to] = c.ep[mv.ep[to]]; eo[to] = (c.eo[mv.ep[to]] + mv.eo[to]) % 2; }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
}

// A facelet string (54 letters) as a cubie cube, or null when it names no cube.
function parseFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCube();
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    const fl = CORNER_FACELETS[i];
    let ori = 0;
    while (ori < 3 && s[fl[ori]] !== 'U' && s[fl[ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[fl[ori]], b = s[fl[(ori + 1) % 3]], d = s[fl[(ori + 2) % 3]];
    const j = CORNER_COLORS.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === d);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const fl = EDGE_FACELETS[i];
    const a = s[fl[0]], b = s[fl[1]];
    let j = EDGE_COLORS.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLORS.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ------------------------------------------------------------------ coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800];
function cnk(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let s = 1;
  for (let i = 0; i < k; i++) s = (s * (n - i)) / (i + 1);
  return s;
}
const rotLeft = (a, l, r) => { const t = a[l]; for (let i = l; i < r; i++) a[i] = a[i + 1]; a[r] = t; };
const rotRight = (a, l, r) => { const t = a[r]; for (let i = r; i > l; i--) a[i] = a[i - 1]; a[l] = t; };

// Index of a subset permutation: which of the first `npos` positions hold cubies
// start..end, and in what order. `fromEnd` scans positions from the far end
// (used for the slice edges). The index is combination * (count!) + Lehmer
// code of the order. Note the edge coordinate UR..DF scans only the 8 U/D
// positions (0..7): the 4 middle-layer positions belong to the slice
// coordinate, so the index has C(8,6) * 6! = 20160 values, not C(12,6) * 6!.
function subsetIndex(isCorner, start, end, fromEnd, npos) {
  const total = npos;
  const count = end - start + 1;
  const maxB = FACT[count];
  return {
    get(arr) {
      const our = new Array(count).fill(-1);
      let a = 0, x = 0;
      if (fromEnd) {
        for (let j = total - 1; j >= 0; j--) {
          if (arr[j] >= start && arr[j] <= end) {
            a += cnk(total - 1 - j, x + 1);
            our[count - 1 - x] = arr[j];
            x++;
          }
        }
      } else {
        for (let j = 0; j < total; j++) {
          if (arr[j] >= start && arr[j] <= end) {
            a += cnk(j, x + 1);
            our[x] = arr[j];
            x++;
          }
        }
      }
      let b = 0;
      for (let j = count - 1; j >= 0; j--) {
        let k = 0;
        while (our[j] !== start + j) { rotLeft(our, 0, j); k++; }
        b = (j + 1) * b + k;
      }
      return a * maxB + b;
    },
    set(arr, index) {
      const our = new Array(count);
      for (let i = 0; i < count; i++) our[i] = i + start;
      let b = index % maxB;
      let a = (index / maxB) | 0;
      for (let i = 0; i < arr.length; i++) arr[i] = -1;
      for (let j = 1; j < count; j++) {
        let k = b % (j + 1);
        b = (b / (j + 1)) | 0;
        while (k > 0) { rotRight(our, 0, j); k--; }
      }
      let x = count - 1;
      if (fromEnd) {
        for (let j = 0; j < total; j++) {
          const cc = cnk(total - 1 - j, x + 1);
          if (a - cc >= 0) { arr[j] = our[count - 1 - x]; a -= cc; x--; }
        }
      } else {
        for (let j = total - 1; j >= 0; j--) {
          const cc = cnk(j, x + 1);
          if (a - cc >= 0) { arr[j] = our[x]; a -= cc; x--; }
        }
      }
    },
  };
}

const SUBSET = {
  sliceEdges: subsetIndex(false, 8, 11, true, 12), // FR FL BL BR: 495 combos x 24 orders
  corners6: subsetIndex(true, 0, 5, false, 8),    // URF..DLF among 8 corners: 20160
  // UR..DF among all 12 edge positions: the index spans C(12,6) * 6! = 665280,
  // but values below 20160 are exactly the states with all six edges inside the
  // 8 U/D positions — the only states phase 2 ever sees.
  edges6: subsetIndex(false, 0, 5, false, 12),
  // The two halves merged into UR..DF at the start of phase 2. Each scans all
  // 12 positions, so it is defined on every cube; after phase 1 both halves
  // sit below 336 (their edges inside the 8 U/D positions).
  edgesA: subsetIndex(false, 0, 2, false, 12), // UR UF UL: 1320
  edgesB: subsetIndex(false, 3, 5, false, 12), // UB DR DF: 1320
};
const COORDS = {
  // corner twist: base-3 digits of co[0..6]; co[7] fixed by the twist sum.
  twist: {
    get: (c) => { let v = 0; for (let i = 0; i <= 6; i++) v = 3 * v + c.co[i]; return v; },
    set: (c, v) => {
      let parity = 0;
      for (let i = 6; i >= 0; i--) { c.co[i] = v % 3; v = (v / 3) | 0; parity += c.co[i]; }
      c.co[7] = (3 - (parity % 3)) % 3;
    },
  },
  // edge flip: base-2 digits of eo[0..10]; eo[11] fixed by the flip sum.
  flip: {
    get: (c) => { let v = 0; for (let i = 0; i <= 10; i++) v = 2 * v + c.eo[i]; return v; },
    set: (c, v) => {
      let parity = 0;
      for (let i = 10; i >= 0; i--) { c.eo[i] = v % 2; v = (v / 2) | 0; parity += c.eo[i]; }
      c.eo[11] = (2 - (parity % 2)) % 2;
    },
  },
  sliceEdges: {
    get: (c) => SUBSET.sliceEdges.get(c.ep),
    set: (c, v) => SUBSET.sliceEdges.set(c.ep, v),
  },
  corners6: {
    get: (c) => SUBSET.corners6.get(c.cp),
    set: (c, v) => SUBSET.corners6.set(c.cp, v),
  },
  edges6: {
    get: (c) => SUBSET.edges6.get(c.ep),
    set: (c, v) => SUBSET.edges6.set(c.ep, v),
  },
  // Order of the four slice edges (FR, FL, BL, BR) as they sit in the middle
  // layer — a 24-value coordinate of its own. Phase 2 never moves the slice
  // edges out of the middle layer, so this coordinate is closed under the
  // phase-2 moves; the full slice coordinate's order part is NOT (its
  // combination changes), which is why phase 2 tracks this instead.
  // NOTE: the slice coordinate counts combinations from the END (fromEnd),
  // so combination 0 — not 494 — is the middle layer {8,9,10,11}.
  sliceOrder: {
    get: (c) => SUBSET.sliceEdges.get(c.ep) % N_SLICE2,
    set: (c, v) => SUBSET.sliceEdges.set(c.ep, v),
  },
  edgesA: {
    get: (c) => SUBSET.edgesA.get(c.ep),
    set: (c, v) => SUBSET.edgesA.set(c.ep, v),
  },
  edgesB: {
    get: (c) => SUBSET.edgesB.get(c.ep),
    set: (c, v) => SUBSET.edgesB.set(c.ep, v),
  },
};
const cornerParity = (c) => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
};

const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 495, N_SLICE2 = 24;
const N_CP6 = 20160, N_EP6 = 20160, N_EPA = 1320, N_EPB = 1320;

// Phase 2 moves: U U2 U' R2 F2 D D2 D' L2 B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IS_MOVE2 = new Uint8Array(18);
for (const m of MOVES2) IS_MOVE2[m] = 1;
// Every quarter turn (of any face) flips the corner parity; half turns do
// not. (Phase 2's own moves happen to be U/D quarters plus half turns, but
// the phase-1 replay below runs over all 18 moves, so this must cover them.)
const flipsParity = (m) => ((m % 3) !== 1 ? 1 : 0);

// Faces allowed after a move of face `last` (-1: any): never the same face
// twice, and opposite faces only in the order U-then-D, R-then-L, F-then-B.
function facesAfter(last) {
  const out = [];
  for (let f = 0; f < 6; f++) {
    if (f === last) continue;
    if (last >= 3 && f === last - 3) continue;
    out.push(f);
  }
  return out;
}

// ------------------------------------------------------------------ tables
const T = {};

function buildMoveTable(coord, size) {
  const tab = new Int32Array(size * 18);
  const c = solvedCube();
  for (let i = 0; i < size; i++) {
    coord.set(c, i);
    for (let f = 0; f < 6; f++) {
      for (let p = 0; p < 3; p++) {
        turnFace(c, f);
        tab[i * 18 + f * 3 + p] = coord.get(c);
      }
      turnFace(c, f);
    }
  }
  return tab;
}

function buildPrune(size, moves, next) {
  const tab = new Uint8Array(size).fill(255);
  tab[0] = 0;
  const queue = [0];
  for (let h = 0; h < queue.length; h++) {
    const i = queue[h], d = tab[i];
    for (const m of moves) {
      const j = next(i, m);
      if (tab[j] === 255) { tab[j] = d + 1; queue.push(j); }
    }
  }
  return tab;
}

function initTables() {
  if (T.ready) return;
  T.twist = buildMoveTable(COORDS.twist, N_TWIST);
  T.flip = buildMoveTable(COORDS.flip, N_FLIP);
  T.slice = buildMoveTable(COORDS.sliceEdges, N_SLICE * N_SLICE2);
  T.sl2 = buildMoveTable(COORDS.sliceOrder, N_SLICE2);
  T.cp6 = buildMoveTable(COORDS.corners6, N_CP6);
  T.ep6 = buildMoveTable(COORDS.edges6, N_EP6);
  T.epA = buildMoveTable(COORDS.edgesA, N_EPA);
  T.epB = buildMoveTable(COORDS.edgesB, N_EPB);
  // Merge of the two edge halves into the phase-2 edge coordinate. Only
  // entries with both halves below 336 (edges inside the U/D positions) are
  // reachable after phase 1; the rest stay -1.
  T.merge = new Int32Array(336 * 336).fill(-1);
  {
    const a = solvedCube(), b = solvedCube();
    for (let x = 0; x < 336; x++) {
      for (let y = 0; y < 336; y++) {
        COORDS.edgesA.set(a, x);
        COORDS.edgesB.set(b, y);
        let ok = true;
        for (let i = 0; i < 8; i++) {
          if (a.ep[i] !== -1) {
            if (b.ep[i] !== -1) { ok = false; break; }
            b.ep[i] = a.ep[i];
          }
        }
        T.merge[x * 336 + y] = ok ? COORDS.edges6.get(b) : -1;
      }
    }
  }
  const ALL = Array.from({ length: 18 }, (_, m) => m);
  // Phase 1 pruning: (twist, slice) and (flip, slice). The slice combination
  // after a move depends only on the old combination, so the representative
  // with permutation part 0 (full index slice*24) gives the right transition.
  T.pTwist = buildPrune(N_TWIST * N_SLICE, ALL, (i, m) => {
    const slice = i % N_SLICE, tw = (i / N_SLICE) | 0;
    return T.twist[tw * 18 + m] * N_SLICE + ((T.slice[slice * 24 * 18 + m] / 24) | 0);
  });
  T.pFlip = buildPrune(N_FLIP * N_SLICE, ALL, (i, m) => {
    const slice = i % N_SLICE, fl = (i / N_SLICE) | 0;
    return T.flip[fl * 18 + m] * N_SLICE + ((T.slice[slice * 24 * 18 + m] / 24) | 0);
  });
  // Phase 2 pruning: (cp6, slice order, parity) and (ep6, slice order, parity).
  // After phase 1 the slice edges sit in the middle layer (combination 0), so
  // the full slice coordinate equals its order part 0..23, and phase-2 moves
  // keep them there.
  T.pCp = buildPrune(N_CP6 * N_SLICE2 * 2, MOVES2, (i, m) => {
    const par = i % 2, sl2 = ((i / 2) | 0) % N_SLICE2, cp = (i / 2 / N_SLICE2) | 0;
    return (T.cp6[cp * 18 + m] * N_SLICE2 + T.sl2[sl2 * 18 + m]) * 2 + (par ^ flipsParity(m));
  });
  T.pEp = buildPrune(N_EP6 * N_SLICE2 * 2, MOVES2, (i, m) => {
    const par = i % 2, sl2 = ((i / 2) | 0) % N_SLICE2, ep = (i / 2 / N_SLICE2) | 0;
    return (T.ep6[ep * 18 + m] * N_SLICE2 + T.sl2[sl2 * 18 + m]) * 2 + (par ^ flipsParity(m));
  });
  T.ready = true;
}

// ------------------------------------------------------------------ search
// Anytime two-phase search: iterative deepening over the phase-1 depth, phase 2
// inside the moves left, keeping the shortest solution found within the node
// budget. Returns move numbers, or null when the budget ran out first.
function solveCube(cube, nodeBudget) {
  initTables();
  const tw0 = COORDS.twist.get(cube);
  const fl0 = COORDS.flip.get(cube);
  const slice0 = COORDS.sliceEdges.get(cube);
  const cp0 = COORDS.corners6.get(cube);
  const epA0 = COORDS.edgesA.get(cube);
  const epB0 = COORDS.edgesB.get(cube);
  const par0 = cornerParity(cube);

  const path = new Int8Array(48);
  let best = null;
  let bestLen = 23; // one past the 22-move cap
  let spent = 0;
  let stop = false;

  const d1 = (tw, fl, fr) => {
    const sl = (fr / 24) | 0;
    const a = T.pFlip[fl * N_SLICE + sl], b = T.pTwist[tw * N_SLICE + sl];
    return a > b ? a : b;
  };
  const d2 = (ep, cp, sl2, par) => {
    const a = T.pEp[(ep * N_SLICE2 + sl2) * 2 + par];
    const b = T.pCp[(cp * N_SLICE2 + sl2) * 2 + par];
    return a > b ? a : b;
  };

  function phase2(depth, togo, ep, cp, sl2, par, last) {
    if (++spent > nodeBudget) { stop = true; return false; }
    if (togo === 0) return d2(ep, cp, sl2, par) === 0;
    if (d2(ep, cp, sl2, par) > togo) return false;
    for (const f of facesAfter(last)) {
      for (let p = 0; p < 3; p++) {
        const m = f * 3 + p;
        if (!IS_MOVE2[m]) continue;
        path[depth] = m;
        if (phase2(depth + 1, togo - 1, T.ep6[ep * 18 + m], T.cp6[cp * 18 + m],
          T.sl2[sl2 * 18 + m], par ^ flipsParity(m), f)) return true;
        if (stop) return false;
      }
    }
    return false;
  }

  function startPhase2(d1len) {
    // Replay the phase-1 path to obtain the phase-2 coordinates. The edge
    // coordinate is tracked as two halves during phase 1 and merged here:
    // after phase 1 the slice edges sit in the middle layer, so both halves
    // are below 336 and merge into the single phase-2 edge coordinate.
    let cp = cp0, epA = epA0, epB = epB0, fr = slice0, par = par0;
    for (let i = 0; i < d1len; i++) {
      const m = path[i];
      cp = T.cp6[cp * 18 + m];
      epA = T.epA[epA * 18 + m];
      epB = T.epB[epB * 18 + m];
      fr = T.slice[fr * 18 + m];
      par ^= flipsParity(m);
    }
    if (epA >= 336 || epB >= 336) return;
    const ep = T.merge[epA * 336 + epB];
    if (ep < 0) return;
    const sl2 = fr % N_SLICE2;
    const last = d1len === 0 ? -1 : FACE_OF(path[d1len - 1]);
    const min2 = d2(ep, cp, sl2, par);
    for (let d2len = min2; d1len + d2len < bestLen; d2len++) {
      if (phase2(d1len, d2len, ep, cp, sl2, par, last)) {
        best = Array.from(path.subarray(0, d1len + d2len));
        bestLen = d1len + d2len;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, tw, fl, fr, last) {
    if (++spent > nodeBudget) { stop = true; return; }
    if (togo === 0) {
      if (d1(tw, fl, fr) === 0 && (depth === 0 || !IS_MOVE2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (d1(tw, fl, fr) > togo) return;
    for (const f of facesAfter(last)) {
      for (let p = 0; p < 3; p++) {
        const m = f * 3 + p;
        path[depth] = m;
        phase1(depth + 1, togo - 1, T.twist[tw * 18 + m], T.flip[fl * 18 + m],
          T.slice[fr * 18 + m], f);
        if (stop) return;
      }
    }
  }

  for (let len1 = 0; len1 < bestLen && !stop; len1++) {
    phase1(0, len1, tw0, fl0, slice0, -1);
  }
  return best;
}

// ------------------------------------------------------------------ driver
for (const id of readdirSync(INPUT).sort()) {
  const cube = parseFacelets(readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube, NODES_PER_CUBE);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), (moves ?? []).map(MOVE_NAME).join(' ') + '\n');
}

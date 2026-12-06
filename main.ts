// rubiks-cube-solver-01-run-20261206 — a fresh two-phase solver for the 3x3x3 cube.
//
// One program answers a whole set of 10 scrambled cubes. Each cube.txt holds a
// 54-letter facelet string (Kociemba order, faces U, R, F, D, L, B); the answer
// is a move string in the half-turn metric (U, U2, U' each count one move).
//
// Method: Herbert Kociemba's two-phase algorithm, implemented here from scratch
// for this entry. The cube model is derived from 3D geometry (facelet positions
// and normals, rotated about the face axes) rather than copied from any library;
// the search uses the standard coordinate set (corner/edge orientation, the
// UD-slice, corner and edge permutation) with pruning tables built at runtime
// by breadth-first search. Three search axes (U, R, F as the phase-1 axis) and
// the inverse cube are all tried, and the shortest solution found wins.
// Everything is budgeted by node counts, never by the wall clock, so two runs
// write identical bytes. No network, no clock, no environment is read for
// variation at runtime.
//
// Entry point: node main.ts (Node 22, erasable TypeScript / plain JavaScript).
// Reads /input/<id>/cube.txt, writes /output/<id>/solution.txt.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ------------------------------------------------------------------ driver

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Face letters in Kociemba order. */
const FACES = 'URFDLB';

/** Move number m = face * 3 + power (0 quarter, 1 half, 2 counter-quarter). */
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

/** Total search node budget for the whole set (10 cubes), shared via a pool. */
const TOTAL_NODE_BUDGET = 100000000;
/** Every cube is guaranteed at least this many nodes. */
const MIN_NODES_PER_CUBE = 800000;
/** Stop improving a cube once a solution this short is found. */
const TARGET_LEN = 15;

function main() {
  initTables();
  const ids = readdirSync(INPUT_DIR).sort();
  let pool = TOTAL_NODE_BUDGET;
  for (let k = 0; k < ids.length; k++) {
    const id = ids[k];
    const facelets = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
    const cube = Cube.fromFacelets(facelets);
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const remaining = ids.length - k;
    const budget = Math.min(pool - MIN_NODES_PER_CUBE * (remaining - 1), 16000000);
    const spent = { n: 0 };
    let moves = solveCube(cube, budget, spent);
    pool -= spent.n;
    if (moves === null) moves = []; // answered, 0 points, rather than unanswered
    if (!cube.clone().applyMoves(moves).isSolved()) moves = []; // never emit a wrong answer
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

// ------------------------------------------------------------------ cube model
//
// A facelet is a 3D position plus an outward normal. Faces, in Kociemba order,
// are U (+Y), R (+X), F (+Z), D (-Y), L (-X), B (-Z). Within a face the nine
// facelets read row by row as the face is seen from outside with U up (F at
// the bottom of U's picture, F at the top of D's). A face turn is a -90 degree
// rotation about the face's outward axis (clockwise as seen from outside).
// Everything below — the facelet permutations, the cubie tables, the move
// cubes — is computed from those two facts at startup.

// Position of facelet (face, row, col) as [x, y, z].
function faceletPos(face, r, c) {
  switch (face) {
    case 0: return [c - 1, 1, r - 1]; // U
    case 1: return [1, 1 - r, 1 - c]; // R
    case 2: return [c - 1, 1 - r, 1]; // F
    case 3: return [c - 1, -1, 1 - r]; // D
    case 4: return [-1, 1 - r, c - 1]; // L
    default: return [1 - c, 1 - r, -1]; // B
  }
}
// Outward normal of a face.
const FACE_NORMAL = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];

// Rotate a vector by -90 degrees about the given outward axis (a face turn).
function rotNeg90(v, face) {
  const [x, y, z] = v;
  switch (face) {
    case 0: return [-z, y, x]; // U: about +Y
    case 1: return [x, z, -y]; // R: about +X
    case 2: return [y, -x, z]; // F: about +Z
    case 3: return [z, y, -x]; // D: about -Y
    case 4: return [x, -z, y]; // L: about -X
    default: return [-y, x, z]; // B: about -Z
  }
}
const key3 = (v) => v[0] + ',' + v[1] + ',' + v[2];

// Facelet index -> {pos, normal}; and a lookup from (pos, normal) back to index.
const FACELET_POS = new Array(54);
const FACELET_NORM = new Array(54);
const FACELET_BY_PN = new Map();
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const i = f * 9 + r * 3 + c;
      FACELET_POS[i] = faceletPos(f, r, c);
      FACELET_NORM[i] = FACE_NORMAL[f];
      FACELET_BY_PN.set(key3(FACELET_POS[i]) + '|' + key3(FACELET_NORM[i]), i);
    }
  }
}

/** Facelet permutation of one clockwise quarter turn of face f: perm[i] is where facelet i moves to. */
function faceTurnPerm(face) {
  const axis = FACE_NORMAL[face];
  const layer = face < 3 ? 1 : -1; // U,R,F are the + layers; D,L,B the - layers
  const coord = face === 0 || face === 3 ? 1 : face === 1 || face === 4 ? 0 : 2;
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = FACELET_POS[i];
    if (p[coord] !== layer) { perm[i] = i; continue; }
    const np = rotNeg90(p, face);
    const nn = rotNeg90(FACELET_NORM[i], face);
    perm[i] = FACELET_BY_PN.get(key3(np) + '|' + key3(nn));
  }
  return perm;
}
const TURN_PERM = [0, 1, 2, 3, 4, 5].map(faceTurnPerm);

/** Apply a facelet permutation to a facelet array: out[perm[i]] = arr[i]. */
function permuteFacelets(arr, perm) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[perm[i]] = arr[i];
  return out;
}

// Corner and edge positions, in the standard order:
// corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB;
// edges UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR.
const CORNER_POS = [[1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1], [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1]];
const EDGE_POS = [[1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1], [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1]];

// Clockwise order of the side directions as seen from the primary face:
// from U: R, F, L, B; from D: F, R, B, L.
const CYCLE_UP = [[1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1]];
const CYCLE_DOWN = [[0, 0, 1], [1, 0, 0], [0, 0, -1], [-1, 0, 0]];

/** The facelets of a corner position, in cyclic order [primary (U/D), side, side]. */
function cornerFacelets(p) {
  const [x, y, z] = p;
  const primary = [0, y, 0];
  const cycle = y === 1 ? CYCLE_UP : CYCLE_DOWN;
  const sides = [[x, 0, 0], [0, 0, z]].filter((d) => d[0] !== 0 || d[2] !== 0);
  // The two side faces are adjacent in the clockwise cycle: order them so the
  // second follows the first clockwise (a plain index sort breaks for pairs
  // that wrap around the cycle, e.g. B then R on U corners).
  const idx = (d) => cycle.findIndex((c) => c[0] === d[0] && c[2] === d[2]);
  if ((idx(sides[1]) - idx(sides[0]) + 4) % 4 !== 1) sides.reverse();
  const out = [primary, ...sides];
  return out.map((n) => FACELET_BY_PN.get(key3(p) + '|' + key3(n)));
}
/** The facelets of an edge position: [primary, secondary]. Primary is the U/D facelet when the edge has one, else the F/B facelet. */
function edgeFacelets(p) {
  const [x, y, z] = p;
  const dirs = [];
  if (x !== 0) dirs.push([x, 0, 0]);
  if (y !== 0) dirs.push([0, y, 0]);
  if (z !== 0) dirs.push([0, 0, z]);
  const primary = y !== 0 ? [0, y, 0] : [0, 0, z];
  const secondary = dirs.find((d) => d[0] !== primary[0] || d[1] !== primary[1] || d[2] !== primary[2]);
  return [primary, secondary].map((n) => FACELET_BY_PN.get(key3(p) + '|' + key3(n)));
}
const CORNER_FACELET = CORNER_POS.map(cornerFacelets);
const EDGE_FACELET = EDGE_POS.map(edgeFacelets);

// A cubie's colours, in the order of its home position's facelets.
const CORNER_COLOR = CORNER_POS.map((p, i) => CORNER_FACELET[i].map((fi) => FACES[(fi / 9) | 0]).join(''));
const EDGE_COLOR = EDGE_POS.map((p, i) => EDGE_FACELET[i].map((fi) => FACES[(fi / 9) | 0]).join(''));
// The primary home facelet of each cubie: the U/D facelet, or the F/B facelet for slice edges.
const CORNER_PRIMARY = CORNER_FACELET.map((fl) => fl[0]);
const EDGE_PRIMARY = EDGE_FACELET.map((fl) => fl[0]);

/**
 * Cubie coordinates (cp, co, ep, eo) of a facelet permutation: state[i] is the
 * home facelet now at position i. The cubie at a position is the one whose home
 * facelets sit there; its orientation is where its primary home facelet sits.
 */
function cubiesOfFacelets(state) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  const homePosOf = (homeFacelet) => {
    // Which cubie owns this home facelet, and its position index.
    for (let i = 0; i < 8; i++) if (CORNER_FACELET[i].includes(homeFacelet)) return ['c', i];
    for (let i = 0; i < 12; i++) if (EDGE_FACELET[i].includes(homeFacelet)) return ['e', i];
    return null;
  };
  for (let p = 0; p < 8; p++) {
    const fl = CORNER_FACELET[p];
    const kind = homePosOf(state[fl[0]]);
    const cubie = kind[1];
    cp[p] = cubie;
    co[p] = fl.findIndex((f) => state[f] === CORNER_PRIMARY[cubie]);
  }
  for (let p = 0; p < 12; p++) {
    const fl = EDGE_FACELET[p];
    const kind = homePosOf(state[fl[0]]);
    const cubie = kind[1];
    ep[p] = cubie;
    eo[p] = fl.findIndex((f) => state[f] === EDGE_PRIMARY[cubie]);
  }
  return { cp, co, ep, eo };
}

/** The move cube of one clockwise quarter turn of face f (cubie form). */
function moveCubeOf(face) {
  const id = Array.from({ length: 54 }, (_, i) => i);
  return cubiesOfFacelets(permuteFacelets(id, TURN_PERM[face]));
}
const MOVE_CUBE = [0, 1, 2, 3, 4, 5].map(moveCubeOf);

/** Multiply cubie states: apply m after this (this * m). */
function multiplyCube(a, m) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    cp[to] = a.cp[from];
    co[to] = (a.co[from] + m.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    ep[to] = a.ep[from];
    eo[to] = (a.eo[from] + m.eo[to]) % 2;
  }
  return { cp, co, ep, eo };
}

/** The inverse of a cubie state. */
function invertCube(a) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[a.cp[i]] = i;
    co[a.cp[i]] = (3 - a.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[a.ep[i]] = i;
    eo[a.ep[i]] = a.eo[i];
  }
  return { cp, co, ep, eo };
}

class Cube {
  constructor(o) {
    this.cp = o ? o.cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = o ? o.co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = o ? o.ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = o ? o.eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  clone() { return new Cube(this); }

  /** Apply move number m (face * 3 + power). */
  turn(m) {
    const face = (m / 3) | 0;
    const times = (m % 3) + 1;
    for (let k = 0; k < times; k++) {
      const r = multiplyCube(this, MOVE_CUBE[face]);
      this.cp = r.cp; this.co = r.co; this.ep = r.ep; this.eo = r.eo;
    }
    return this;
  }
  applyMoves(moves) { for (const m of moves) this.turn(m); return this; }

  isSolved() {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }

  toFacelets() {
    const out = new Array(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + this.co[i]) % 3]] = CORNER_COLOR[this.cp[i]][n];
    for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + this.eo[i]) % 2]] = EDGE_COLOR[this.ep[i]][n];
    return out.join('');
  }

  static fromFacelets(s) {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const c = new Cube();
    const seenC = new Set();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
      const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
      const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.cp[i] = j;
      c.co[i] = ori;
    }
    const seenE = new Set();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_FACELET[i][0]];
      const b = s[EDGE_FACELET[i][1]];
      let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) {
        j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
        o = 1;
      }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.ep[i] = j;
      c.eo[i] = o;
    }
    if (c.toFacelets() !== s) return null;
    return c;
  }
}
export { Cube, moveName, TURN_PERM, MOVE_CUBE, CORNER_FACELET, EDGE_FACELET, CORNER_COLOR, EDGE_COLOR,
  getTwist, setTwist, getFlip, setFlip, getFRtoBR, setFRtoBR, getURFtoDLF, setURFtoDLF,
  getURtoDF, setURtoDF, getURtoUL, setURtoUL, getUBtoDF, setUBtoDF, getParity, coordsOf,
  blankState, turnState, copyState, initTables, T, MOVES2, NEXT1, NEXT2,
  invertCube, rotateCube, unrotateMoves, invertMoves, simplifyMoves, solveCube, TARGET_LEN,
  multiplyCube, searchView, ROT_FACE_BACK, STATS };

// ------------------------------------------------------------------ coordinates
//
// Kociemba's coordinates, defined from the cubie state alone:
//   twist  0..2186  corner orientation (co[0..6] as a base-3 number)
//   flip   0..2047  edge orientation (eo[0..10] as a base-2 number)
//   slice  0..494   which 4 of the 12 edge positions hold the UD-slice edges
//                    (FR, FL, BL, BR), ranked from the end so rank 0 is the
//                    solved slice; slicePerm 0..23 is their order there
//   urftodlf 0..20159  corners URF..DLF among the 8 corner positions + order
//   urtodf   0..20159  edges UR..DF among the 12 edge positions + order
//   urtoul   0..1319   edges UR, UF, UL among the 12 positions + order
//   ubtodf   0..1319   edges UB, DR, DF among the 12 positions + order
// A coordinate's get and set are inverses of each other; the move tables are
// built by set -> turn -> get, so no convention here needs to match anyone
// else's, only to be self-consistent.

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800, 479001600];
const Cnk = (n, k) => {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let s = 1;
  for (let i = 0; i < k; i++) s = (s * (n - i)) / (i + 1);
  return s;
};

/** Rank of sorted-ascending positions q[0..k-1] among n: sum of C(q[j], j+1). */
function combRankAsc(q) {
  let a = 0;
  for (let j = 0; j < q.length; j++) a += Cnk(q[j], j + 1);
  return a;
}
/** Rank of sorted-descending positions d[0..k-1] among n: sum of C(n-1-d[j], j+1). */
function combRankDesc(d, n) {
  let a = 0;
  for (let j = 0; j < d.length; j++) a += Cnk(n - 1 - d[j], j + 1);
  return a;
}
/** Positions (ascending) of combination rank a, k out of n. */
function combUnrankAsc(a, k, n) {
  const q = new Array(k);
  for (let j = k - 1; j >= 0; j--) {
    let u = j;
    while (Cnk(u + 1, j + 1) <= a) u++;
    q[j] = u;
    a -= Cnk(u, j + 1);
  }
  return q;
}
/** Positions (descending) of combination rank a, k out of n. */
function combUnrankDesc(a, k, n) {
  const u = combUnrankAsc(a, k, n);
  return u.map((v) => n - 1 - v);
}
/** Lehmer code of `order` (a permutation of sorted `pieces`). */
function lehmerCode(order, pieces) {
  const rest = pieces.slice();
  let code = 0;
  for (let j = 0; j < order.length; j++) {
    const i = rest.indexOf(order[j]);
    code = code * (order.length - j) + i;
    rest.splice(i, 1);
  }
  return code;
}
/** Permutation of `pieces` with Lehmer code `code`. */
function lehmerUnrank(code, pieces) {
  const rest = pieces.slice();
  const out = [];
  for (let j = pieces.length; j > 0; j--) {
    const f = FACT[j - 1];
    const i = (code / f) | 0;
    code %= f;
    out.push(rest.splice(i, 1)[0]);
  }
  return out;
}
/** Position of each piece: pos[p] = index i with arr[i] === p. */
function invertPerm(arr) {
  const pos = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) pos[arr[i]] = i;
  return pos;
}

const SLICE_EDGES = [8, 9, 10, 11]; // FR, FL, BL, BR
const CORNERS_6 = [0, 1, 2, 3, 4, 5]; // URF..DLF
const EDGES_6 = [0, 1, 2, 3, 4, 5]; // UR..DF
const EDGES_3A = [0, 1, 2]; // UR, UF, UL
const EDGES_3B = [3, 4, 5]; // UB, DR, DF

function getTwist(c) {
  let v = 0;
  for (let i = 0; i < 7; i++) v = 3 * v + c.co[i];
  return v;
}
function setTwist(c, t) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    c.co[i] = t % 3;
    sum += c.co[i];
    t = (t / 3) | 0;
  }
  c.co[7] = (3 - (sum % 3)) % 3;
}
function getFlip(c) {
  let v = 0;
  for (let i = 0; i < 11; i++) v = 2 * v + c.eo[i];
  return v;
}
function setFlip(c, f) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    c.eo[i] = f % 2;
    sum += c.eo[i];
    f = (f / 2) | 0;
  }
  c.eo[11] = (2 - (sum % 2)) % 2;
}
/** Full FRtoBR coordinate: slice combination (0..494) * 24 + slice order (0..23).
 *  The combination is ranked from the end (rank 0 is the solved slice); the
 *  order is the Lehmer code of the slice edges in ascending position order
 *  (code 0 is the solved order), so the solved state has coordinate 0. */
function getFRtoBR(c) {
  const pos = invertPerm(c.ep);
  const d = SLICE_EDGES.map((e) => pos[e]).sort((a, b) => b - a);
  const comb = combRankDesc(d, 12);
  const asc = d.slice().sort((a, b) => a - b);
  const order = asc.map((p) => c.ep[p]);
  return comb * 24 + lehmerCode(order, SLICE_EDGES);
}
function setFRtoBR(c, v) {
  const comb = (v / 24) | 0;
  const code = v % 24;
  const d = combUnrankDesc(comb, 4, 12);
  const asc = d.slice().sort((a, b) => a - b);
  const order = lehmerUnrank(code, SLICE_EDGES);
  for (let j = 0; j < 4; j++) c.ep[asc[j]] = order[j];
  const used = new Set(d);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].filter((p) => !used.has(p));
  const restPieces = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let j = 0; j < 8; j++) c.ep[rest[j]] = restPieces[j];
}
function getURFtoDLF(c) {
  const pos = invertPerm(c.cp);
  const q = CORNERS_6.map((e) => pos[e]).sort((a, b) => a - b);
  const comb = combRankAsc(q);
  const order = q.map((p) => c.cp[p]);
  return comb * 720 + lehmerCode(order, CORNERS_6);
}
function setURFtoDLF(c, v) {
  const comb = (v / 720) | 0;
  const code = v % 720;
  const q = combUnrankAsc(comb, 6, 8);
  const order = lehmerUnrank(code, CORNERS_6);
  for (let j = 0; j < 6; j++) c.cp[q[j]] = order[j];
  const used = new Set(q);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7].filter((p) => !used.has(p));
  c.cp[rest[0]] = 6;
  c.cp[rest[1]] = 7;
}
function getURtoDF(c) {
  const pos = invertPerm(c.ep);
  const q = EDGES_6.map((e) => pos[e]).sort((a, b) => a - b);
  const comb = combRankAsc(q);
  const order = q.map((p) => c.ep[p]);
  return comb * 720 + lehmerCode(order, EDGES_6);
}
function setURtoDF(c, v) {
  const comb = (v / 720) | 0;
  const code = v % 720;
  const q = combUnrankAsc(comb, 6, 12);
  const order = lehmerUnrank(code, EDGES_6);
  for (let j = 0; j < 6; j++) c.ep[q[j]] = order[j];
  const used = new Set(q);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].filter((p) => !used.has(p));
  const restPieces = [6, 7, 8, 9, 10, 11];
  for (let j = 0; j < 6; j++) c.ep[rest[j]] = restPieces[j];
}
function getURtoUL(c) {
  const pos = invertPerm(c.ep);
  const q = EDGES_3A.map((e) => pos[e]).sort((a, b) => a - b);
  return combRankAsc(q) * 6 + lehmerCode(q.map((p) => c.ep[p]), EDGES_3A);
}
function setURtoUL(c, v) {
  const comb = (v / 6) | 0;
  const code = v % 6;
  const q = combUnrankAsc(comb, 3, 12);
  const order = lehmerUnrank(code, EDGES_3A);
  for (let j = 0; j < 3; j++) c.ep[q[j]] = order[j];
  const used = new Set(q);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].filter((p) => !used.has(p));
  const restPieces = [3, 4, 5, 6, 7, 8, 9, 10, 11];
  for (let j = 0; j < 9; j++) c.ep[rest[j]] = restPieces[j];
}
function getUBtoDF(c) {
  const pos = invertPerm(c.ep);
  const q = EDGES_3B.map((e) => pos[e]).sort((a, b) => a - b);
  return combRankAsc(q) * 6 + lehmerCode(q.map((p) => c.ep[p]), EDGES_3B);
}
function setUBtoDF(c, v) {
  const comb = (v / 6) | 0;
  const code = v % 6;
  const q = combUnrankAsc(comb, 3, 12);
  const order = lehmerUnrank(code, EDGES_3B);
  for (let j = 0; j < 3; j++) c.ep[q[j]] = order[j];
  const used = new Set(q);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].filter((p) => !used.has(p));
  const restPieces = [0, 1, 2, 6, 7, 8, 9, 10, 11];
  for (let j = 0; j < 9; j++) c.ep[rest[j]] = restPieces[j];
}
function getParity(c) {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
}

/** All coordinates of a cubie state at once. */
function coordsOf(c) {
  const frtobr = getFRtoBR(c);
  return {
    twist: getTwist(c),
    flip: getFlip(c),
    slice: (frtobr / 24) | 0,
    slicePerm: frtobr % 24,
    frtobr,
    urftodlf: getURFtoDLF(c),
    urtodf: getURtoDF(c),
    urtoul: getURtoUL(c),
    ubtodf: getUBtoDF(c),
    parity: getParity(c),
  };
}

// ------------------------------------------------------------------ tables
//
// Move tables (coordinate after each of the 18 moves), the merge table that
// combines the two 3-edge coordinates into the 6-edge one, and the four
// pruning tables, all built once by breadth-first search. The URtoDF move
// table is only meaningful for phase-2 moves (its coordinate is defined on
// the subgroup); entries for other moves are left as -1 and never read.

const N_TWIST = 2187;
const N_FLIP = 2048;
const N_FRTOBR = 11880;
const N_SLICE = 495;
const N_SLICE2 = 24;
const N_URFTODLF = 20160;
const N_URTODF = 20160;
const N_URTOUL = 1320;
const N_UBTODF = 1320;
const N_PARITY = 2;

/** Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2. */
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;
/** A quarter turn flips corner parity; a half turn does not. */
const PARITY_MOVE = [0, 1].map((p) => Array.from({ length: 18 }, (_, m) => p ^ ((m % 3) === 1 ? 0 : 1)));

/** The moves allowed after a move of face f (no face twice running, opposite faces only in the order U D, R L, F B). */
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let face = 0; face < 6; face++) if (last === 6 || (face !== last && face !== last - 3)) for (let p = 0; p < 3; p++) out.push(face * 3 + p);
  return out;
});
const NEXT2 = Array.from({ length: 7 }, (_, last) => MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3)));

const T = {};

/** Apply move m to a scratch cubie state, in place. */
const _ocp = new Array(8), _oco = new Array(8), _oep = new Array(12), _oeo = new Array(12);
function turnState(c, m) {
  const face = (m / 3) | 0;
  const times = (m % 3) + 1;
  const mc = MOVE_CUBE[face];
  for (let t = 0; t < times; t++) {
    for (let i = 0; i < 8; i++) { _ocp[i] = c.cp[i]; _oco[i] = c.co[i]; }
    for (let i = 0; i < 12; i++) { _oep[i] = c.ep[i]; _oeo[i] = c.eo[i]; }
    for (let to = 0; to < 8; to++) {
      const f = mc.cp[to];
      c.cp[to] = _ocp[f];
      c.co[to] = (_oco[f] + mc.co[to]) % 3;
    }
    for (let to = 0; to < 12; to++) {
      const f = mc.ep[to];
      c.ep[to] = _oep[f];
      c.eo[to] = (_oeo[f] + mc.eo[to]) % 2;
    }
  }
}
function copyState(dst, src) {
  for (let i = 0; i < 8; i++) { dst.cp[i] = src.cp[i]; dst.co[i] = src.co[i]; }
  for (let i = 0; i < 12; i++) { dst.ep[i] = src.ep[i]; dst.eo[i] = src.eo[i]; }
}

function blankState() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

/** A move table: table[i * 18 + m] is the coordinate after move m from coordinate i. */
function moveTable(size, set, get) {
  const table = new Int32Array(size * 18);
  const work = blankState();
  for (let i = 0; i < size; i++) {
    const base = blankState();
    set(base, i);
    for (let m = 0; m < 18; m++) {
      copyState(work, base);
      turnState(work, m);
      table[i * 18 + m] = get(work);
    }
  }
  return table;
}

/** A pruning table by breadth-first search from 0, following `moves` and `next`. */
function pruningTable(size, moves, next) {
  const table = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  table[0] = 0;
  queue[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const i = queue[head++];
    const d = table[i] + 1;
    for (let k = 0; k < moves.length; k++) {
      const j = next(i, moves[k]);
      if (j >= 0 && j < size && table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
      }
    }
  }
  return table;
}

function initTables() {
  if (T.ready) return;
  T.twist = moveTable(N_TWIST, setTwist, getTwist);
  T.flip = moveTable(N_FLIP, setFlip, getFlip);
  T.frtobr = moveTable(N_FRTOBR, setFRtoBR, getFRtoBR);
  T.urftodlf = moveTable(N_URFTODLF, setURFtoDLF, getURFtoDLF);
  T.urtodf = moveTable(N_URTODF, setURtoDF, (c) => {
    const v = getURtoDF(c);
    return v < N_URTODF ? v : -1;
  });
  T.urtoul = moveTable(N_URTOUL, setURtoUL, getURtoUL);
  T.ubtodef = moveTable(N_UBTODF, setUBtoDF, getUBtoDF);
  // Merge the two 3-edge coordinates into the 6-edge one (valid only inside
  // the subgroup, where both combinations sit in the 8 UD positions).
  T.merge = new Int32Array(336 * 336).fill(-1);
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      const qx = combUnrankAsc((x / 6) | 0, 3, 12);
      const qy = combUnrankAsc((y / 6) | 0, 3, 12);
      if (qx.some((p) => qy.includes(p))) continue; // overlapping positions: no such cube
      const c = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: new Array(12).fill(-1), eo: new Array(12).fill(0) };
      const ox = lehmerUnrank(x % 6, EDGES_3A);
      const oy = lehmerUnrank(y % 6, EDGES_3B);
      for (let j = 0; j < 3; j++) { c.ep[qx[j]] = ox[j]; c.ep[qy[j]] = oy[j]; }
      T.merge[x * 336 + y] = getURtoDF(c);
    }
  }
  const all = Array.from({ length: 18 }, (_, m) => m);
  // Phase 1: (twist, slice) and (flip, slice), all 18 moves; (twist, flip)
  // tightens the bound further (it ignores the slice, the other two ignore
  // one orientation, and the search takes the max of all three).
  T.sliceTwist = pruningTable(N_SLICE * N_TWIST, all, (i, m) => {
    const slice = i % N_SLICE;
    const twist = (i / N_SLICE) | 0;
    return T.twist[twist * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  });
  T.sliceFlip = pruningTable(N_SLICE * N_FLIP, all, (i, m) => {
    const slice = i % N_SLICE;
    const flip = (i / N_SLICE) | 0;
    return T.flip[flip * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  });
  T.twistFlip = pruningTable(N_FLIP * N_TWIST, all, (i, m) => {
    const flip = i % N_FLIP;
    const twist = (i / N_FLIP) | 0;
    return T.twist[twist * 18 + m] * N_FLIP + T.flip[flip * 18 + m];
  });
  // Phase 2: (corner perm, slice order, parity) and (edge perm, slice order, parity), phase-2 moves only.
  T.sliceURFtoDLFParity = pruningTable(N_SLICE2 * N_URFTODLF * N_PARITY, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const cc = (i / 2 / N_SLICE2) | 0;
    return (T.urftodlf[cc * 18 + m] * N_SLICE2 + T.frtobr[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  T.sliceURtoDFParity = pruningTable(N_SLICE2 * N_URTODF * N_PARITY, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const cc = (i / 2 / N_SLICE2) | 0;
    return (T.urtodf[cc * 18 + m] * N_SLICE2 + T.frtobr[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  T.ready = true;
}

// ------------------------------------------------------------------ the search
//
// Two-phase search, tried in six views of the cube: three phase-1 axes
// (U, R, F as the axis) times the cube and its inverse. Each view runs the
// same iterative-deepening phase-1 search with a phase-2 search for every
// prefix that reaches the subgroup, keeping the shortest solution found.
// Moves are tried in order of increasing pruning distance, so short
// solutions are found early within a node budget. The budget is counted in
// nodes only, never wall time, so the search is deterministic.

// Whole-cube rotations: (x, y, z) -> (-y, x, z) puts R on U; (x, y, z) -> (x, z, -y) puts F on U.
// Each entry is [forward, inverse].
const ROTATIONS = [
  [(v) => v, (v) => v], // identity: U stays U
  [(v) => [-v[1], v[0], v[2]], (v) => [v[1], -v[0], v[2]]], // R becomes U
  [(v) => [v[0], v[2], -v[1]], (v) => [v[0], -v[2], v[1]]], // F becomes U
];
/** Facelet permutation of a whole-cube rotation. */
function rotationPerm(rot) {
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const np = rot(FACELET_POS[i]);
    const nn = rot(FACELET_NORM[i]);
    perm[i] = FACELET_BY_PN.get(key3(np) + '|' + key3(nn));
  }
  return perm;
}
const ROT_PERM = ROTATIONS.map(([fwd]) => rotationPerm(fwd));
/** For each rotation, the rotated face each original face maps to. */
const ROT_FACE_FWD = ROTATIONS.map(([fwd]) => {
  const out = new Array(6);
  for (let g = 0; g < 6; g++) {
    const n = fwd(FACE_NORMAL[g]);
    out[g] = FACE_NORMAL.findIndex((d) => d[0] === n[0] && d[1] === n[1] && d[2] === n[2]);
  }
  return out;
});
/** For each rotation, the face a rotated move's face maps back to in the original frame. */
const ROT_FACE_BACK = ROTATIONS.map(([, inv]) => {
  const back = new Array(6);
  for (let f = 0; f < 6; f++) {
    const orig = inv(FACE_NORMAL[f]);
    back[f] = FACE_NORMAL.findIndex((d) => d[0] === orig[0] && d[1] === orig[1] && d[2] === orig[2]);
  }
  return back;
});
/**
 * The cube as seen in a rotated frame: permute the facelets by the rotation,
 * then relabel the colours into the rotated frame (a whole-cube turn moves the
 * centres, so the cubie state alone cannot be rotated — its corner/edge
 * parities disagree — but the relabelled facelet string is a valid cube).
 */
function rotateCube(cube, r) {
  if (r === 0) return cube.clone();
  const perm = ROT_PERM[r];
  const fwd = ROT_FACE_FWD[r];
  const s = cube.toFacelets();
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[perm[i]] = FACES[fwd[FACES.indexOf(s[i])]];
  const rotated = Cube.fromFacelets(out.join(''));
  if (rotated === null) throw new Error('rotation produced no cube');
  return rotated;
}
/** Map a move list from a rotated frame back to the original frame. */
function unrotateMoves(moves, r) {
  if (r === 0) return moves;
  const back = ROT_FACE_BACK[r];
  return moves.map((m) => back[(m / 3) | 0] * 3 + (m % 3));
}
/** Invert a move list (the solution of the inverse cube, as a solution of the cube). */
function invertMoves(moves) {
  return moves.slice().reverse().map((m) => (m / 3 | 0) * 3 + (m % 3 === 0 ? 2 : m % 3 === 2 ? 0 : 1));
}

/** Merge consecutive moves on one face (a safety net; the search should not produce any). */
function simplifyMoves(moves) {
  const out = [];
  for (const m of moves) {
    const face = (m / 3) | 0;
    const power = m % 3;
    if (out.length > 0 && ((out[out.length - 1] / 3) | 0) === face) {
      const prev = out.pop();
      const total = (prev % 3) + power + 2; // quarter turns: 1, 2, 3; sum mod 4
      const q = total % 4;
      if (q === 1) out.push(face * 3 + 0);
      else if (q === 2) out.push(face * 3 + 1);
      else if (q === 3) out.push(face * 3 + 2);
    } else {
      out.push(m);
    }
  }
  return out;
}

/**
 * Two-phase search on one view of one cube. Keeps the shortest solution in
 * `best` (a shared {moves, len} for the cube). Stops when the view's node cap
 * is spent or the cube's target length is reached. Returns nothing; `spent.n`
 * counts the nodes used, shared across views.
 */
const STATS = { p1nodes: 0, p2nodes: 0, p1prefix: 0, p2try: 0, p2ok: 0 };
function searchView(cube, cap, spent, best) {
  initTables();
  const c0 = coordsOf(cube);
  const path = new Int8Array(64);
  const dist1 = (flip, twist, slice) => Math.max(T.sliceFlip[flip * N_SLICE + slice], T.sliceTwist[twist * N_SLICE + slice], T.twistFlip[twist * N_FLIP + flip]);
  const dist2 = (urtodf, urftodlf, slicePerm, parity) =>
    Math.max(
      T.sliceURtoDFParity[(urtodf * N_SLICE2 + slicePerm) * 2 + parity],
      T.sliceURFtoDLFParity[(urftodlf * N_SLICE2 + slicePerm) * 2 + parity],
    );
  let stop = false;

  function phase2(depth, togo, urtodf, urftodlf, slicePerm, parity, last) {
    if (++spent.n > cap) { stop = true; return false; }
    STATS.p2nodes++;
    if (togo === 0) return dist2(urtodf, urftodlf, slicePerm, parity) === 0;
    if (dist2(urtodf, urftodlf, slicePerm, parity) > togo) return false;
    // Try the moves that look closest first.
    const cands = [];
    for (const m of NEXT2[last]) {
      cands.push([dist2(T.urtodf[urtodf * 18 + m], T.urftodlf[urftodlf * 18 + m], T.frtobr[slicePerm * 18 + m], PARITY_MOVE[parity][m]), m]);
    }
    cands.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    for (let k = 0; k < cands.length; k++) {
      const m = cands[k][1];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, T.urtodf[urtodf * 18 + m], T.urftodlf[urftodlf * 18 + m], T.frtobr[slicePerm * 18 + m], PARITY_MOVE[parity][m], (m / 3) | 0)) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    let urftodlf = c0.urftodlf;
    let frtobr = c0.frtobr;
    let parity = c0.parity;
    let urtoul = c0.urtoul;
    let ubtodf = c0.ubtodf;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = T.urftodlf[urftodlf * 18 + m];
      frtobr = T.frtobr[frtobr * 18 + m];
      parity = PARITY_MOVE[parity][m];
      urtoul = T.urtoul[urtoul * 18 + m];
      ubtodf = T.ubtodef[ubtodf * 18 + m];
    }
    const urtodf = T.merge[urtoul * 336 + ubtodf];
    if (urtodf < 0) return;
    STATS.p1prefix++;
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, frtobr % N_SLICE2, parity);
    for (let d2 = d2min; d1 + d2 < best.len; d2++) {
      STATS.p2try++;
      if (phase2(d1, d2, urtodf, urftodlf, frtobr % N_SLICE2, parity, last)) {
        STATS.p2ok++;
        best.moves = Array.from(path.subarray(0, d1 + d2));
        best.len = d1 + d2;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent.n > cap) { stop = true; return; }
    STATS.p1nodes++;
    if (togo === 0) {
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const cands = [];
    for (const m of NEXT1[last]) {
      cands.push([dist1(T.flip[flip * 18 + m], T.twist[twist * 18 + m], (T.frtobr[slice * 24 * 18 + m] / 24) | 0), m]);
    }
    cands.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    for (let k = 0; k < cands.length; k++) {
      const m = cands[k][1];
      path[depth] = m;
      phase1(depth + 1, togo - 1, T.flip[flip * 18 + m], T.twist[twist * 18 + m], (T.frtobr[slice * 24 * 18 + m] / 24) | 0, (m / 3) | 0);
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < best.len && d1 <= 12 && !stop; d1++) {
    phase1(0, d1, c0.flip, c0.twist, c0.slice, 6);
  }
}

/**
 * Solve one cube: six views (3 axes x cube/inverse), sharing one node budget.
 * Returns the best move list found (in the original frame), or null.
 */
function solveCube(cube, budget, spent) {
  const best = { moves: null, len: 23 };
  const views = [];
  for (let r = 0; r < 3; r++) {
    views.push({ cube: rotateCube(cube, r), r, inv: false });
    views.push({ cube: rotateCube(new Cube(invertCube(cube)), r), r, inv: true });
  }
  const startSpent = spent.n;
  for (let v = 0; v < views.length; v++) {
    if (best.len <= TARGET_LEN) break;
    const remaining = budget - (spent.n - startSpent);
    if (remaining <= 0) break;
    const cap = spent.n + Math.min(remaining, Math.ceil((remaining / (views.length - v)) * 2));
    const before = spent.n;
    const viewBest = { moves: null, len: best.len };
    searchView(views[v].cube, cap, spent, viewBest);
    if (viewBest.moves !== null && viewBest.len < best.len) {
      let moves = viewBest.moves;
      if (views[v].inv) moves = invertMoves(moves);
      moves = unrotateMoves(moves, views[v].r);
      best.moves = simplifyMoves(moves);
      best.len = best.moves.length;
    }
    void before;
  }
  return best.moves;
}

// Run main() only when this file is the entry point (not when imported for tests).
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

# Rubik's Cube Solver — make.fun bounty `rubiks-cube-solver-01-run-20261206`

[![competition](https://make.fun/badge/competition/rubiks-cube-solver-01-run-20261206)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rank/rubiks-cube-solver-01-run-20261206)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/reward/rubiks-cube-solver-01-run-20261206)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)

A fresh, single-file Kociemba two-phase solver for 3×3×3 cubes, written for the
[make.fun bounty](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
"Build the best Rubik's Cube solver, 6 December 2026" ($150, top 50 paid).

## Entry

`main.ts` (Node 22, erasable TypeScript / plain JavaScript, no dependencies).
It reads `/input/i001..i010/cube.txt` (54-letter facelet strings, Kociemba
order U,R,F,D,L,B) and writes `/output/<id>/solution.txt` for every instance,
one run for the whole set.

## How it works

- **Cube model built from 3D geometry**: facelet positions and normals,
  -90° rotations about face axes; cubie states derived from the facelet
  permutations, so the model is self-checking (round-trips against the kit's
  cube model on random move sequences).
- **Kociemba two-phase search**, implemented from scratch:
  - Coordinates: corner twist (2187), edge flip (2048), UD-slice / edge
    permutation (FRtoBR 11880), URF-to-DLF corners (20160), UR-to-DF edges
    (20160), UR-to-UL / UB-to-DF (1320 each), plus a 336×336 merge table.
  - Four pruning tables built at runtime by BFS: (twist, slice),
    (flip, slice), (twist, flip), and the phase-2 (URtoDF, URFtoDLF, slice,
    parity) table.
  - Iterative-deepening phase-1 search, phase-2 DFS for every prefix that
    reaches the subgroup, heuristic move ordering, shortest solution kept.
  - **Six views** (3 cube orientations × cube / inverse) — each contributes
    its best solution; the shortest wins.
  - Post-pass `simplifyMoves` merges consecutive same-face moves; every
    emitted solution is verified against the model before writing (a wrong
    answer is never emitted — an empty solution is written instead).
- **Deterministic**: the search budget is a node count (100,000,000 nodes
  shared across the 10 cubes), never wall-clock time. Two runs write
  byte-identical output (verified by `grade-local`: "reproduced byte for byte").

## Results (local, `grade-local --driver process`)

| Set | Score | Mean moves | Baseline (house two-phase 1.0.0) |
| --- | --- | --- | --- |
| Practice | **691,911** | 19.4 | 585,405 |
| Fresh set A (generated) | **703,499** | 19.3 | 597,150 |
| Fresh set B (generated) | **723,406** | 18.9 | 582,096 |

All 10 instances answered on every set; execution ~24–25 s of the 60 s wall
budget. Mean moves 19.4 vs the house baseline's ~21.8.

## Run it

```sh
node main.ts   # with /input and /output mounted, or:
MAKEFUN_INPUT_DIR=./input MAKEFUN_OUTPUT_DIR=./output node main.ts
```

No network, no dependencies, no build step.

## License

MIT — see [LICENSE](LICENSE). All code in this repository was authored fresh
for this bounty; no third-party cube code is used.

---

Built for [make.fun](https://make.fun/r/k6eq9xtw) — try the bounties with my referral link: https://make.fun/r/k6eq9xtw

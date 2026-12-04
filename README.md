# Nonogram solver — probe-first exact solver

[![make.fun](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/zeroxfive05/nonogram-solver-01-run-20261202-bot/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/zeroxfive05/nonogram-solver-01-run-20261202-bot/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

Entry for the make.fun bounty
[nonogram-solver-01-run-20261202](https://make.fun/bounty/nonogram-solver-01-run-20261202)
($150 prize pool, top 50 paid; #1 $30; fee $0; closes Fri 4 Dec 2026 19:00 WIB).
Referral: https://make.fun/r/pkrvv9ny

## Killer angle: probing at every node

The house baseline only line-solves, then tries at most 100 shallow single
guesses with no nesting — on this bounty's dense random puzzles that stalls
with thousands of cells unknown. This solver probes **at every decision
point**: exact DP line solving to a fixed point, then full single-cell
probing (every unknown cell tried both ways, contradictions eliminated,
agreements kept) until a fixed point, then depth-first search branching on
the cell of the most-constrained line whose fill-probability is nearest 1/2,
most likely value first — with probing again at every DFS node.

## Measured results (practice set, kit `grade-local --driver process`)

| | Score | Solved |
|---|---|---|
| This solver (v1) | **600,000** | 6/10 (i001–i006) |
| House baseline line-guess 1.0.0 | 200,000 | 2/10 (i001, i003) |

Margin: **+400,000 (3×)**. Total runtime for all 10 puzzles: **9.9 s**
(limit 60 s). Two runs produce byte-identical output (deterministic:
all budgets are counted in work — line solves / nodes — never in wall-clock
time; no randomness, no network, no clock reads).

Note: puzzles i007–i010 (60–70 sides) are not solved on the practice set;
the solver still writes a valid-format grid for every puzzle, so `passed=1`.

## How to run

```sh
node main.ts
```

Reads `/input/<id>/puzzle.txt` (or `$MAKEFUN_INPUT_DIR` for local runs) and
writes `/output/<id>/solution.txt` — H lines of exactly W `#` / `.` cells.
Single file, no dependencies, no install step. Node 22 (type-stripping).

## Files

- `main.ts` — the solver (21,446 bytes)
- `package.json` — `{"type": "module"}`
- `LICENSE` — MIT (starter)
- `README.md` — this design doc

Total repo: ~22 KB, far under the 1 MiB limit.

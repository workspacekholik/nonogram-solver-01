# Nonogram Solver — make.fun bounty entry

[![competition](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/workspacekholik/nonogram-solver-01/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/workspacekholik/nonogram-solver-01/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A from-scratch nonogram solver in a single `main.ts` (Node 22, no dependencies),
built for the [Build the best nonogram solver](https://make.fun/bounty/nonogram-solver-01-run-20261202)
bounty.

## How it works

1. **Exact line solving** — forward–backward DP over block placements decides,
   for every cell of a row/column, whether it is filled in all consistent
   placements, empty in all of them, or still open.
2. **Propagation** to a fixed point with a dirty queue, so only lines touched
   by a change are re-solved.
3. **Probing** — try both values of candidate cells (most constrained lines
   first); a contradiction on one side locks the other value, and cells
   forced the same way by both branches are locked. Rounds repeat to a
   fixed point.
4. **DFS with Luby restarts** and alternating value order, only when
   probing leaves ≤ 650 unknowns (cell DFS cannot crack hundreds of
   unknowns on random grids, so the budget is saved instead).
5. **Fallback** — a partial grid is always written, so all 10 instances are
   answered in valid format.

A row-wise beam search over column states (guided by belief propagation)
was prototyped and measured for the large (60–70) instances, but it did
not survive validation: uniform row sampling extends to the next row only
~1% of the time, and even BP-weighted sampling (which raises row 0→1 to
~90–100%) collapses at row 1→2 (0% in 180 chains), because BP's ~24%
wrong beliefs compound. It is therefore NOT shipped; the large instances
fall back to the partial grid. See `BUILD_NOTES.md` for the full evidence.

All budgets are counted in work units (line solves, probe attempts, DFS
nodes, beam expansions) — never the wall clock — so two runs on the same set
produce byte-identical output. See `BUILD_NOTES.md` for design decisions and
measured verification results.

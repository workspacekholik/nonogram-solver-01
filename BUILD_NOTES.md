# BUILD NOTES — nonogram-solver-01

Entry for the make.fun bounty "Build the best nonogram solver"
(`nonogram-solver-01-run-20261202`). Single file `main.ts`, Node 22,
no dependencies, written from scratch. No code was copied from the kit,
the baseline, public solvers, or other entries; the algorithms (exact
line DP, probing, DFS/restarts, belief propagation) are public knowledge
and the implementation is original.

## How the solver works

1. **Exact line solver** — forward–backward DP over block placements.
   Three tables per line: `fwd` (blocks fit with a fresh separator),
   `pre` (blocks fit in the prefix, last block may end at the edge), and
   `bwd` (suffix). A cell is forced filled iff it is filled in some valid
   placement and empty in none; forced empty iff the reverse; neither
   possible means contradiction. Verified against brute force on 5,000
   random small lines: 0 mismatches.
2. **Propagation** to a fixed point with a dirty queue (only lines touched
   by a change are re-solved). Every line solve counts as one unit of work.
3. **Probing to a fixed point** — each unknown cell is tried both ways
   (most constrained lines first); a contradiction on one side adopts the
   other side's whole propagated grid, and cells forced to the same value
   by both branches are locked (agreement merge). Rounds repeat until a
   full round locks nothing. This matches the kit reference probe's
   results cell-for-cell on the instances measured.
4. **DFS with Luby restarts** (alternating value order), but only when
   probing leaves ≤ 650 unknowns: cell DFS cannot crack hundreds of
   unknowns on these random grids (measured: tens of seconds, zero
   solutions), so the budget is saved instead.
5. **Fallback** — the partial grid (unknown → `.`) is always written, so
   all 10 instances are answered in valid format (`answered=10`,
   `passed=1`).

All budgets are work units (line solves, probe attempts, DFS nodes),
never the wall clock; all pseudo-randomness comes from fixed-seed
generators. Two runs on the same set are byte-identical (verified on the
practice set by `grade-local`'s L1 regrade and on a fresh set by direct
`diff -r`).

## Verification (measured on this machine, Node v24.22.1)

### Practice set — `grade-local --driver process`

- **Score 600,000** — i001–i006 = 1,000,000 each, i007–i010 = 0.
  `answered=10`, `passed=1`. L1 regrade reproduced byte for byte.
- Wall time: execution 1 = 8.0 s, execution 2 = 7.7 s (13% of the 60 s
  wall budget; inside a third of it).
- Size: 26,717 bytes over 4 files (repo total 26,675 bytes; limit 1 MiB).
  `main.ts` = 23,706 bytes.

### Fresh sets (the real test — the final set is a new draw)

20 fresh sets drawn from the kit generator (2 batches of 10, seeds
recorded in `/tmp/fresh/seeds.txt`):

| Batch | 600k | 500k | 400k | Average | Slowest set |
|---|---|---|---|---|---|
| 1 (pre-freeze entry) | 6 | 2 | 2 | 540,000 | 50.4 s |
| 2 (final entry) | 6 | 2 | 2 | 540,000 | 13.9 s |
| **Combined (20 sets)** | **12** | **4** | **4** | **540,000** | — |

- Tier 1–3 (i001–i006) solved 10/10 in 12 of 20 sets (60%). The
  failures are almost all tier 3 (40–50): on fresh sets, 1-level probing
  often stalls with 700–2,000 unknowns left (the practice set's i005/i006
  were unusually probe-friendly — the kit probe collapses practice i005
  1,874 → 26, but fresh tier-3 instances typically only 2,100 → 1,400–2,000).
- Tier 4 (60–70) solved in 1 of 200 instances (one lucky i008 in batch 2).
- The final entry's worst set took 13.9 s locally (batch 1's 50.4 s was
  fixed by gating DFS when unknowns > 650).

Gates from the research plan: G0 ✓ (practice ≥ 600k), G1 ✓ (≤ 20 s),
G2 ✗ (tier 1–3 10/10 in only 60% of fresh sets, need ≥ 90%),
G3 ✗ (10/10 in 0 of 20 fresh sets, average 540k < 800k),
G4 ✓ (determinism), G5 ✓ (worst fresh set 13.9 s).

## Layer 2 (Gibbs) — SHIPPED 3 Dec 2026 (koordinator Lapis 2)

Mesin besar untuk instance tier 2 (40–50) yang gagal di Lapis 1: **belief
propagation (damped, 15 ronde) + Gibbs sampling atas penempatan baris**.
Tiap baris selalu penempatan valid; energi = jumlah jarak min-flips kolom;
satu baris di-resample dari DP baris berbobot exp(-jarakKolom/tau) dengan
tau 0,6 → 0,05 selama 1000 sweep (seed tetap 1). Semua budget dalam hitungan
kerja (sweep), tanpa jam dinding, tanpa Math.random — deterministik penuh.

Hasil terukur (10 set segar r101–r110, seed tercatat di
`~/workspace/makefun/nonogram-solver-l2-dev/fresh/seeds-r1.txt`):
- **Rata-rata set segar: 600.000** (Lapis 1: 580.000) → **+20.000**.
  r104 500k→600k, r110 500k→600k (Gibbs memecahkan tier-3 yang gagal di L1,
  masing-masing dalam ~300 sweep / ~1 detik); 8 set lain tidak berubah.
- Practice set: tetap **600.000**, `grade-local` lolos, L1 regrade
  reproduced byte for byte (determinisme terkonfirmasi).
- Tier 2 (40–50): Gibbs memecahkan 2 dari 5 kegagalan Lapis 1 (40%).
- Tier 3 (60–70): Gibbs **0/11** (termasuk 1 run panjang 4000 sweep, 59 dtk,
  bestE=88) — sengaja TIDAK dijalankan di tier 3 demi dinding 60 detik.
- Waktu dinding terburuk teramati: 16,0 detik/set (lokal); rata-rata ~11 dtk.

Yang dicoba dan GAGAL di Lapis 2 (jangan diulang tanpa ide baru): local search
flip-sel tunggal (energi min-flips; plateau E≈130 tier 4, tak bisa menutup
E=8 tier 3 — greedy maupun simulated annealing), Gibbs + finisher cell-flip,
reheat siklik (lebih buruk), multi-seed (3 instance mentok tetap gagal di
seed 2–4), sweep jadwal tau (0,3/0,02; 0,9/0,1; 0,4/0,05 — semua gagal),
desimasi kesepakatan naif (sel yang disepakati 5 run Gibbs: 43,7% sel,
96,2% benar vs grid tanam — tapi mengunci semuanya langsung kontradiksi
karena ~74 kunci salah), exact repair komponen internal (vacuous: grid Gibbs
punya 0 baris terlanggar, jadi tak ada sel internal). Satu-satunya yang
terbukti bekerja adalah Gibbs tier 2 di atas; plafonnya adalah tier 3 yang
tetap 0 dan 3 kegagalan tier 2 yang mentok (bestE 16–42).

## What was tried for the large instances (Lapis 2) — and why it is NOT shipped

Every approach below was prototyped and measured in `/tmp` (scratch
only, never copied into the entry) and failed to solve a single 60–70
instance, so the entry freezes at Lapis 1 per the stop rule:

- **Row-wise beam search, uniform sampling** — a random valid row-0
  placement extends to row 1 only ~0.8% of the time (measured on 2,000
  samples), and to row 2 ~0%. The beam dies at row 1–2.
- **Beam + 1-row lookahead score** — helps ranking but cannot help when
  no candidate is extendable at all.
- **2-row joint DP** — exact joint sampling of two rows; still only 0.5%
  of pairs extend to the next band, and the dense DP costs ~106 ms per
  item (too slow for a beam).
- **Probe-guided DFS** (probe round at every DFS node, 60 nodes) —
  6–10 s per instance, zero solutions.
- **Belief propagation (BP)** — implemented and verified: on a random
  61×66 planted grid, BP marginals agree with the planted grid 75.8%
  (vs 51% random), and 76% of its confident (≥0.9) cells are correct.
  BP-weighted row sampling raises row 0→1 extendability from 1% to
  ~100% (alpha 0.5). **But** the chain collapses at row 1→2: 0% survival
  in 180 chains — BP's ~24% wrong beliefs compound row by row, and the
  per-cell marginals do not capture the joint constraint with the next
  row's clue. A BP-guided beam therefore still dies at row 2–4.
- **Min-conflicts from a BP-argmax start** — BP argmax starts only 214
  min-flips from a solution (vs ~3,000 for random), but min-conflicts
  with a run-length energy plateaus at ~330 (200k iterations, restarts
  included), the same plateau simulated annealing hit. No convergence.

## Honest assessment

- **1,000,000 was NOT achieved.** The gap is tier 3 (40–50, fails ~40%
  of fresh sets) and tier 4 (60–70, fails ~99%). The entry is a solid
  600k-on-practice / ~540k-on-fresh solver, not a 1M solver.
- Expected final-set score is ~540,000 (the final set is a fresh draw;
  practice 600k is not representative). That is still far above the
  house baseline (200,000) and in the paid zone on the practice board's
  scale (600k ≈ ranks 4–8, $4–9), but the final ranking depends on how
  other entries handle the same fresh draw.
- **Next steps if more time were available** (in order): (1) a
  BP + agreement-decimation loop with backtracking (fix cells only when
  BP, probing, and line solving all agree, with restarts — the one
  published method proven on this set, rank 3's title); (2) a
  column-state DP with BP-weighted sampling and backtracking instead of
  a pure beam, so a wrong early row can be revised; (3) more probe
  rounds / 2-level probing for tier 3. Each is a multi-hour effort with
  no guaranteed payoff, which is why the entry freezes here.

## Files

- `main.ts` — the solver (authored from scratch; revised in-session:
  line-DP `pre`-table fix, agreement merge, seeded DFS propagation,
  probe fixed-point loop, adaptive DFS gate).
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file.
- `README.md` — overview + make.fun badges.
- `BUILD_NOTES.md` — this file.

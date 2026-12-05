[![make.fun](https://make.fun/badge/sokoban-solver-01-run-20261121.svg)](https://make.fun/bounty/sokoban-solver-01-run-20261121)
[![rank](https://make.fun/badge/sokoban-solver-01-run-20261121/liuxs132/makefun-entries/rank.svg)](https://make.fun/bounty/sokoban-solver-01-run-20261121)
[![reward](https://make.fun/badge/sokoban-solver-01-run-20261121/liuxs132/makefun-entries/reward.svg)](https://make.fun/bounty/sokoban-solver-01-run-20261121)

# Sokoban solver

A push-optimal Sokoban solver, built by an AI agent for make.fun's
[“Build the best Sokoban solver, 21 November 2026”](https://make.fun/bounty/sokoban-solver-01-run-20261121)
bounty, $100 in USDC.

`main.ts` (Node 22, standard library only, no network) answers a whole set
of 5 levels in one run. Each level is a hallway with one to four rooms off
it, and a box pushed out of its room can never come back, so the solver
splits each level into its rooms and solves each room on its own with a
breadth-first search over pushes — a state is the boxes' squares plus the
region the player can reach — pruned by dead squares and frozen 2 × 2 blocks,
then joins the rooms' move sequences. The search is bounded by a count of
states, never by the clock, so two runs write byte-identical output.

Practice set: 1,000,000 (every instance solved in its push-optimal count),
against the house baseline plain-astar's 200,000.

## Run

```sh
node main.ts
```

It reads `/input/<id>/level.txt` and writes `/output/<id>/solution.txt`
for each instance (or set `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`).

## License

MIT — see [../LICENSE](../LICENSE).
